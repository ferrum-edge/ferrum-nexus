/**
 * The first-class plugin configs — auth, `access_control`, `rate_limiting`,
 * `cors` — are addressed by the id the portal recorded, never by plugin name.
 *
 * Edge lets a proxy carry several configs of one plugin name, and a gateway
 * operator is entitled to put a limiter, a CORS policy or an extra gate of
 * their own on a portal proxy. Every case here seeds exactly that — a config
 * Nexus never created, of the same name, associated so the gateway runs it —
 * and asserts it comes out of each API settings change **byte for byte** as it
 * went in, whether it is listed before or after the portal's own config.
 *
 * The last block covers APIs whose ownership record is absent: Nexus never
 * guesses ownership from plugin settings and requires a recorded config id
 * before replacing or deleting any config, refusing changes to `auth`,
 * `access_control`, or `cors` when unrecorded configs are live and leaving
 * unrecorded `rate_limiting` configs untouched beside a newly created one.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';

import {
  type ApiErrorBody,
  type PublishApiResponse,
  type UpdateApiResponse,
} from '@ferrum-nexus/shared';

import type { ApiGatewayPluginIds } from '../db/store.js';
import { readRecoveryJournal, writeRecoveryJournal } from '../publishing/recovery-storage.js';
import { SAMPLE_SPEC_YAML, buildTestApp, type TestApp, type TestSession } from './helpers.js';

/** An operator's own brake: one request a minute, per consumer. */
const OPERATOR_LIMIT = {
  limit_by: 'consumer',
  expose_headers: true,
  limits: [{ scope: 'default', window_seconds: 60, max_requests: 1 }],
};

describe('first-class plugin ownership', () => {
  let harness: TestApp;
  let provider: TestSession;
  let slugCounter = 0;

  before(async () => {
    harness = await buildTestApp();
    await harness.registerUser({ email: 'ownership-founder@example.test' });
    provider = await harness.registerUser({
      email: 'ownership-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  afterEach(() => {
    harness.edge.clearInjections();
  });

  /** Publish a fresh API and return its id and proxy id. */
  async function publish(
    overrides: Record<string, unknown> = {},
  ): Promise<{ id: string; proxyId: string }> {
    slugCounter += 1;
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: `Ownership ${String(slugCounter)}`,
        slug: `ownership-${String(slugCounter)}`,
        version: '1.0.0',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: false,
        visibility: 'public',
        ...overrides,
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    const api = response.json<PublishApiResponse>().api;
    return { id: api.id, proxyId: String(api.ferrum_proxy_id) };
  }

  /** `PATCH /api/apis/:id` as the owning provider. */
  async function patch(apiId: string, payload: Record<string, unknown>) {
    return harness.authed(provider, { method: 'PATCH', url: `/api/apis/${apiId}`, payload });
  }

  /** The proxy's association list, as plain config ids. */
  function associatedIds(proxyId: string): string[] {
    const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
    const plugins = Array.isArray(proxy?.plugins) ? proxy.plugins : [];
    return plugins.map((entry: { plugin_config_id: unknown }) => String(entry.plugin_config_id));
  }

  /** Config ids the gateway would actually execute for the proxy. */
  function effectiveIds(proxyId: string): string[] {
    return harness.edge.effectivePluginsForProxy(proxyId).map((plugin) => String(plugin.id));
  }

  /** The stored gateway config with this id, or `undefined`. */
  function stored(id: string): Record<string, unknown> | undefined {
    return harness.edge.pluginConfigs.get(`nexus/${id}`);
  }

  /** Every config of `name` on the proxy, in the order the gateway lists them. */
  function configsNamed(proxyId: string, name: string): Record<string, unknown>[] {
    return harness.edge.pluginsForProxy(proxyId).filter((plugin) => plugin.plugin_name === name);
  }

  /**
   * `api_gateway_plugins` for the API as a map: a recorded role maps to its
   * config id, or to `null` when the portal owns no config in it; an
   * unrecorded role is absent.
   */
  async function recordOf(apiId: string): Promise<ApiGatewayPluginIds> {
    const rows = await harness.store.apiGatewayPlugins.listByApi(apiId);
    return Object.fromEntries(rows.map((row) => [row.role, row.ferrum_plugin_config_id]));
  }

  /** The config ids the portal owns for the API — the record without its `null`s. */
  async function ownedIds(apiId: string): Promise<ApiGatewayPluginIds> {
    const record = await recordOf(apiId);
    return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
  }

  /** Every `unowned_same_name_configs` entry on this API's `api.update` rows. */
  async function unownedIn(apiId: string): Promise<unknown[]> {
    const entries: unknown[] = [];
    for (const row of await harness.auditRows('api.update')) {
      if (row.target_id !== apiId) continue;
      const unowned = row.details.unowned_same_name_configs;
      if (Array.isArray(unowned)) entries.push(...unowned);
    }
    return entries;
  }

  /** The `details` of this API's newest `api.update` row. */
  async function lastUpdate(apiId: string): Promise<Record<string, unknown>> {
    const row = (await harness.auditRows('api.update')).find((entry) => entry.target_id === apiId);
    assert.ok(row, 'expected an api.update row');
    return row.details;
  }

  /** Take a config off the proxy and out of the gateway, as an operator would. */
  function removeByHand(proxyId: string, id: string): void {
    harness.edge.pluginConfigs.delete(`nexus/${id}`);
    const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
    assert.ok(proxy, 'expected the published proxy');
    proxy.plugins = associatedIds(proxyId)
      .filter((value) => value !== id)
      .map((plugin_config_id) => ({ plugin_config_id }));
  }

  /** The `details` of a refusal. */
  function refusalDetails(body: string): Record<string, unknown> {
    const parsed = JSON.parse(body) as ApiErrorBody;
    return (parsed.error.details ?? {}) as Record<string, unknown>;
  }

  /**
   * A config of `name` on the proxy that an operator created by hand and
   * associated, so the gateway runs it. Returns a deep copy of it as seeded —
   * what it must still look like afterwards.
   */
  function seedOperatorConfig(
    proxyId: string,
    name: string,
    id: string,
    config: Record<string, unknown>,
  ): Record<string, unknown> {
    const seeded: Record<string, unknown> = {
      id,
      namespace: 'nexus',
      plugin_name: name,
      scope: 'proxy',
      proxy_id: proxyId,
      enabled: true,
      config,
      priority_override: 42,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    harness.edge.pluginConfigs.set(`nexus/${id}`, seeded);
    const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
    assert.ok(proxy, 'expected the published proxy');
    proxy.plugins = [...associatedIds(proxyId), id].map((plugin_config_id) => ({
      plugin_config_id,
    }));
    return structuredClone(seeded);
  }

  /** Assert the operator's config is exactly as seeded and still runs. */
  function assertUntouched(proxyId: string, snapshot: Record<string, unknown>): void {
    const id = String(snapshot.id);
    assert.deepEqual(stored(id), snapshot, 'the operator’s config is byte-for-byte unchanged');
    assert.ok(effectiveIds(proxyId).includes(id), 'and the gateway still runs it');
  }

  /* ── rate_limit ────────────────────────────────────────────────────────── */

  it('sets, changes and clears the quota beside an operator limiter listed first', async () => {
    const { id, proxyId } = await publish();
    const operator = seedOperatorConfig(proxyId, 'rate_limiting', 'op-limit-first', OPERATOR_LIMIT);

    const set = await patch(id, { rate_limit: { limit: 500, window_seconds: 60 } });
    assert.equal(set.statusCode, 200, set.body);
    assertUntouched(proxyId, operator);
    const owned = (await ownedIds(id)).rate_limit;
    assert.ok(owned, 'the portal records the limiter it created');
    assert.notEqual(owned, 'op-limit-first', 'and it is not the operator’s');
    assert.equal(String(configsNamed(proxyId, 'rate_limiting')[0]?.id), 'op-limit-first');
    assert.deepEqual((stored(owned)?.config as { limits?: unknown }).limits, [
      { scope: 'default', window_seconds: 60, max_requests: 500 },
    ]);
    assert.ok(effectiveIds(proxyId).includes(owned), 'the portal’s limiter runs too');

    const changed = await patch(id, { rate_limit: { limit: 800, window_seconds: 60 } });
    assert.equal(changed.statusCode, 200, changed.body);
    assertUntouched(proxyId, operator);
    assert.equal((await ownedIds(id)).rate_limit, owned, 'a change rewrites the same config');
    assert.deepEqual((stored(owned)?.config as { limits?: unknown }).limits, [
      { scope: 'default', window_seconds: 60, max_requests: 800 },
    ]);

    const cleared = await patch(id, { rate_limit: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json<UpdateApiResponse>().api.rate_limit, null);
    assertUntouched(proxyId, operator);
    assert.equal(stored(owned), undefined, 'only the portal’s limiter is deleted');
    assert.equal((await ownedIds(id)).rate_limit, undefined);
  });

  it('changes and clears its own quota beside an operator limiter listed after it', async () => {
    const { id, proxyId } = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
    const owned = (await ownedIds(id)).rate_limit;
    assert.ok(owned, 'publish records the limiter it created');
    const operator = seedOperatorConfig(proxyId, 'rate_limiting', 'op-limit-after', OPERATOR_LIMIT);
    assert.equal(String(configsNamed(proxyId, 'rate_limiting')[1]?.id), 'op-limit-after');

    const changed = await patch(id, { rate_limit: { limit: 500, window_seconds: 60 } });
    assert.equal(changed.statusCode, 200, changed.body);
    assertUntouched(proxyId, operator);
    assert.deepEqual((stored(owned)?.config as { limits?: unknown }).limits, [
      { scope: 'default', window_seconds: 60, max_requests: 500 },
    ]);

    const cleared = await patch(id, { rate_limit: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assertUntouched(proxyId, operator);
    assert.equal(stored(owned), undefined);
    assert.deepEqual(
      configsNamed(proxyId, 'rate_limiting').map((plugin) => String(plugin.id)),
      ['op-limit-after'],
    );
  });

  it('never adopts an operator limiter after its own was removed by hand', async () => {
    const { id, proxyId } = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
    const original = (await ownedIds(id)).rate_limit;
    assert.ok(original);
    // The operator deletes the portal's limiter and puts their own in.
    harness.edge.pluginConfigs.delete(`nexus/${original}`);
    const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
    assert.ok(proxy);
    proxy.plugins = associatedIds(proxyId)
      .filter((value) => value !== original)
      .map((plugin_config_id) => ({ plugin_config_id }));
    const operator = seedOperatorConfig(proxyId, 'rate_limiting', 'op-limit-alone', OPERATOR_LIMIT);

    // An unchanged replay repairs nothing it does not own.
    const replay = await patch(id, { rate_limit: { limit: 100, window_seconds: 60 } });
    assert.equal(replay.statusCode, 200, replay.body);
    assertUntouched(proxyId, operator);

    const changed = await patch(id, { rate_limit: { limit: 500, window_seconds: 60 } });
    assert.equal(changed.statusCode, 200, changed.body);
    assertUntouched(proxyId, operator);
    const fresh = (await ownedIds(id)).rate_limit;
    assert.ok(fresh);
    assert.notEqual(fresh, original);
    assert.notEqual(fresh, 'op-limit-alone');
    assert.ok(effectiveIds(proxyId).includes(fresh));
  });

  /* ── cors ─────────────────────────────────────────────────────────────── */

  it('sets and clears a CORS policy beside an operator CORS config', async () => {
    const { id, proxyId } = await publish();
    const operator = seedOperatorConfig(proxyId, 'cors', 'op-cors', {
      allowed_origins: ['https://ops.example.com'],
      allow_credentials: false,
      allowed_headers: ['Accept'],
      allowed_methods: ['GET'],
    });

    const set = await patch(id, {
      cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
    });
    assert.equal(set.statusCode, 200, set.body);
    assertUntouched(proxyId, operator);
    const owned = (await ownedIds(id)).cors;
    assert.ok(owned);
    assert.notEqual(owned, 'op-cors');
    assert.deepEqual((stored(owned)?.config as { allowed_origins?: unknown }).allowed_origins, [
      'https://app.example.com',
    ]);

    const cleared = await patch(id, { cors: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assertUntouched(proxyId, operator);
    assert.equal(stored(owned), undefined);
    assert.equal((await ownedIds(id)).cors, undefined);
  });

  /* ── access_control and the auth plugin ───────────────────────────────── */

  it('drops only its own ACL gate when requestable is switched off', async () => {
    const { id, proxyId } = await publish({ requestable: true });
    const owned = (await ownedIds(id)).access_control;
    assert.ok(owned);
    const operator = seedOperatorConfig(proxyId, 'access_control', 'op-acl', {
      allowed_groups: ['operators'],
    });

    const off = await patch(id, { requestable: false });
    assert.equal(off.statusCode, 200, off.body);
    assertUntouched(proxyId, operator);
    assert.equal(stored(owned), undefined);
    assert.equal((await ownedIds(id)).access_control, undefined);

    // Switched back on, the portal creates its own gate again rather than
    // treating the operator's as one.
    const on = await patch(id, { requestable: true });
    assert.equal(on.statusCode, 200, on.body);
    assertUntouched(proxyId, operator);
    const again = (await ownedIds(id)).access_control;
    assert.ok(again);
    assert.notEqual(again, 'op-acl');
    assert.ok(effectiveIds(proxyId).includes(again));
  });

  it('swaps out only its own auth plugin', async () => {
    const { id, proxyId } = await publish();
    const owned = (await ownedIds(id)).auth;
    assert.ok(owned);
    const operator = seedOperatorConfig(proxyId, 'key_auth', 'op-key-auth', {});

    const swapped = await patch(id, { auth_plugin: 'jwt_auth' });
    assert.equal(swapped.statusCode, 200, swapped.body);
    assertUntouched(proxyId, operator);
    assert.equal(stored(owned), undefined, 'the portal’s key_auth is gone');
    const replacement = (await ownedIds(id)).auth;
    assert.ok(replacement);
    assert.equal(stored(replacement)?.plugin_name, 'jwt_auth');
    assert.ok(effectiveIds(proxyId).includes(replacement));

    // The operator's key_auth still accepts key-auth credentials here, so the
    // swap reports it rather than claiming those credentials stopped working.
    assert.deepEqual(swapped.json<UpdateApiResponse>().outgoing_auth_configs_remaining, [
      'op-key-auth',
    ]);
    const update = await lastUpdate(id);
    assert.equal(update.existing_credentials_invalidated, false);
    assert.deepEqual(update.outgoing_auth_configs_remaining, ['op-key-auth']);
  });

  it('reports full invalidation only when no outgoing auth config is left', async () => {
    const { id } = await publish();
    const swapped = await patch(id, { auth_plugin: 'jwt_auth' });
    assert.equal(swapped.statusCode, 200, swapped.body);
    assert.equal('outgoing_auth_configs_remaining' in swapped.json<UpdateApiResponse>(), false);
    const update = await lastUpdate(id);
    assert.equal(update.existing_credentials_invalidated, true);
    assert.equal('outgoing_auth_configs_remaining' in update, false);
  });

  it('forgets an API’s record when the API is deleted', async () => {
    const { id } = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
    assert.ok((await ownedIds(id)).auth);
    const deleted = await harness.authed(provider, { method: 'DELETE', url: `/api/apis/${id}` });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.deepEqual(await harness.store.apiGatewayPlugins.listByApi(id), []);
  });

  /* ── Missing ownership records ────────────────────────────────────────── */

  describe('an API with no ownership record', () => {
    /** Remove all ownership rows for `apiId` to simulate an absent record. */
    async function forgetRecord(apiId: string): Promise<void> {
      await harness.store.apiGatewayPlugins.replace(apiId, {});
      assert.deepEqual(await harness.store.apiGatewayPlugins.listByApi(apiId), []);
    }

    it('never deletes an unrecorded auth config even when its settings match defaults', async () => {
      const { id, proxyId } = await publish();
      const portal = String(configsNamed(proxyId, 'key_auth')[0]?.id);
      await forgetRecord(id);
      removeByHand(proxyId, portal);
      const operator = seedOperatorConfig(proxyId, 'key_auth', 'op-default-key-auth', {});
      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;
      const deletesBefore = harness.edge.callsTo('DELETE', '/plugins/config').length;

      const refused = await patch(id, { auth_plugin: 'jwt_auth', confirm_access_disruption: true });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json<ApiErrorBody>().error.code, 'CONFLICT');
      const details = refusalDetails(refused.body);
      assert.deepEqual(details.plugin_names, ['key_auth']);
      assert.deepEqual(details.plugin_config_ids, ['op-default-key-auth']);
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
      assert.equal(harness.edge.callsTo('DELETE', '/plugins/config').length, deletesBefore);
      assert.deepEqual(configsNamed(proxyId, 'jwt_auth'), []);
      assertUntouched(proxyId, operator);
      assert.equal((await harness.store.apis.findById(id))?.auth_plugin, 'key_auth');
      assert.equal(
        (await harness.auditRows('api.update')).some((row) => row.target_id === id),
        false,
        'nothing is recorded as changed',
      );

      // Unrelated edits still succeed while leaving the auth role unrecorded.
      const renamed = await patch(id, { description: 'Renamed beside an unrecorded auth config' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal('auth' in (await recordOf(id)), false);
      assertUntouched(proxyId, operator);

      // When the unrecorded outgoing auth config is disabled, the swap is still
      // refused without claiming it would keep accepting credentials.
      const liveOp = stored('op-default-key-auth');
      assert.ok(liveOp);
      liveOp.enabled = false;
      const disabledRefused = await patch(id, { auth_plugin: 'jwt_auth' });
      assert.equal(disabledRefused.statusCode, 409, disabledRefused.body);
      assert.doesNotMatch(
        disabledRefused.json<ApiErrorBody>().error.message,
        /still accepting .* credentials/i,
      );

      // Once the operator removes the unrecorded config, the swap succeeds and
      // records the new jwt_auth config id.
      removeByHand(proxyId, 'op-default-key-auth');
      const swapped = await patch(id, { auth_plugin: 'jwt_auth' });
      assert.equal(swapped.statusCode, 200, swapped.body);
      const replacement = (await recordOf(id)).auth;
      assert.ok(replacement);
      assert.equal(stored(replacement)?.plugin_name, 'jwt_auth');
      assert.ok(effectiveIds(proxyId).includes(replacement));
    });

    it('recovers a retained conversion journal via restore-gateway using recorded ownership without guessing', async () => {
      // 1. Journal recorded by 1.0 (carrying ownership ids) recovers cleanly
      // even when api_gateway_plugins rows were removed afterward.
      const first = await publish();
      const firstAuthId = (await recordOf(first.id)).auth;
      assert.ok(firstAuthId);
      harness.edge.queueFailure(
        503,
        { error: 'snapshot_unavailable' },
        '/deployment-snapshot',
        'GET',
      );
      const failed = await patch(first.id, { spec_enforcement: 'routes' });
      assert.equal(failed.statusCode, 502, failed.body);
      assert.equal((await harness.store.apis.findById(first.id))?.gateway_state, 'repair_required');
      assert.ok(await harness.store.settings.get(`gateway_recovery:nexus:${first.id}`));

      await forgetRecord(first.id);
      assert.equal('auth' in (await recordOf(first.id)), false);

      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${first.id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal((await harness.store.apis.findById(first.id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${first.id}`), null);
      assert.equal((await recordOf(first.id)).auth, firstAuthId);

      // 2. Journal without `ownership` recovers cleanly when api_gateway_plugins
      // still holds the recorded ownership rows.
      const second = await publish();
      const secondAuthId = (await recordOf(second.id)).auth;
      assert.ok(secondAuthId);
      harness.edge.queueFailure(
        503,
        { error: 'snapshot_unavailable' },
        '/deployment-snapshot',
        'GET',
      );
      const failedSecond = await patch(second.id, { spec_enforcement: 'routes' });
      assert.equal(failedSecond.statusCode, 502, failedSecond.body);
      const secondJournalKey = `gateway_recovery:nexus:${second.id}`;
      const secondJournal = await readRecoveryJournal<Record<string, unknown>>(
        harness.store,
        harness.app.nexus.crypto,
        secondJournalKey,
      );
      assert.ok(secondJournal);
      delete secondJournal.ownership;
      await writeRecoveryJournal(
        harness.store,
        harness.app.nexus.crypto,
        secondJournalKey,
        secondJournal,
      );

      const restoredWithStored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${second.id}/restore-gateway`,
      });
      assert.equal(restoredWithStored.statusCode, 200, restoredWithStored.body);
      assert.equal((await harness.store.apis.findById(second.id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(secondJournalKey), null);
      assert.equal((await recordOf(second.id)).auth, secondAuthId);

      // 3. When BOTH api_gateway_plugins and journal `ownership` are absent,
      // restore-gateway never infers ownership from plugin settings.
      const third = await publish();
      const thirdAuthId = (await recordOf(third.id)).auth;
      assert.ok(thirdAuthId);
      const thirdAuthSnapshot = structuredClone(stored(thirdAuthId));
      assert.ok(thirdAuthSnapshot);
      harness.edge.queueFailure(
        503,
        { error: 'snapshot_unavailable' },
        '/deployment-snapshot',
        'GET',
      );
      const failedThird = await patch(third.id, { spec_enforcement: 'routes' });
      assert.equal(failedThird.statusCode, 502, failedThird.body);
      const thirdJournalKey = `gateway_recovery:nexus:${third.id}`;
      const thirdJournal = await readRecoveryJournal<Record<string, unknown>>(
        harness.store,
        harness.app.nexus.crypto,
        thirdJournalKey,
      );
      assert.ok(thirdJournal);
      delete thirdJournal.ownership;
      await writeRecoveryJournal(
        harness.store,
        harness.app.nexus.crypto,
        thirdJournalKey,
        thirdJournal,
      );

      await forgetRecord(third.id);
      const refusedUnrecorded = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${third.id}/restore-gateway`,
      });
      assert.equal(refusedUnrecorded.statusCode, 409, refusedUnrecorded.body);
      assert.equal((await harness.store.apis.findById(third.id))?.gateway_state, 'repair_required');
      assert.ok(await harness.store.settings.get(thirdJournalKey));
      assert.equal('auth' in (await recordOf(third.id)), false);
      assertUntouched(third.proxyId, thirdAuthSnapshot);

      // 4. Even with recorded ownership, a conditional auth config carrying an
      // execution trigger is never accepted as a matching deployment.
      const fourth = await publish();
      const fourthAuthId = (await recordOf(fourth.id)).auth;
      assert.ok(fourthAuthId);
      harness.edge.queueFailure(
        503,
        { error: 'snapshot_unavailable' },
        '/deployment-snapshot',
        'GET',
      );
      const failedFourth = await patch(fourth.id, { spec_enforcement: 'routes' });
      assert.equal(failedFourth.statusCode, 502, failedFourth.body);
      const liveTriggered = stored(fourthAuthId);
      assert.ok(liveTriggered);
      liveTriggered.trigger = { when: { match: { method: ['POST'] } } };

      const refusedTriggered = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${fourth.id}/restore-gateway`,
      });
      assert.equal(refusedTriggered.statusCode, 409, refusedTriggered.body);
      assert.equal(
        (await harness.store.apis.findById(fourth.id))?.gateway_state,
        'repair_required',
      );
      assert.ok(await harness.store.settings.get(`gateway_recovery:nexus:${fourth.id}`));
    });

    it('recovers a deleted proxy via staged rebuild when ownership rows are missing', async () => {
      const { id, proxyId } = await publish();
      const authId = (await recordOf(id)).auth;
      assert.ok(authId);

      // Fail forward routes creation after the original proxy is removed, and
      // fail the automatic rollback recreate so restore-gateway must run a
      // staged rebuild against the retained 1.0 journal.
      harness.edge.queueFailure(503, { error: 'spec_create_failed' }, '/api-specs', 'POST');
      harness.edge.queueFailure(503, { error: 'proxy_recreate_failed' }, '/proxies', 'POST');
      const failed = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(failed.statusCode, 502, failed.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'repair_required');
      assert.equal(harness.edge.proxies.has(`nexus/${proxyId}`), false);
      assert.ok(await harness.store.settings.get(`gateway_recovery:nexus:${id}`));

      await forgetRecord(id);
      assert.equal('auth' in (await recordOf(id)), false);
      const createsBefore = harness.edge.callsTo('POST', '/proxies').length;

      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      const body = restored.json<{ proxy_id: string }>();
      assert.equal(body.proxy_id, proxyId);
      assert.equal(harness.edge.callsTo('POST', '/proxies').length, createsBefore + 1);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      assert.equal(harness.edge.proxies.has(`nexus/${proxyId}`), true);
      assert.equal((await recordOf(id)).auth, authId);
    });

    it('reports recorded auth and required ACL drift during conversion via repair_required and audit alert', async () => {
      const assertPlainRepairConflict = async (
        apiId: string,
        response: Awaited<ReturnType<typeof patch>>,
        label: string,
      ) => {
        assert.equal(response.statusCode, 409, `${label}: ${response.body}`);
        const body = response.json<ApiErrorBody>();
        assert.equal(body.error.code, 'CONFLICT', label);
        assert.equal(body.error.details, undefined, `${label}: plain conflict has no details`);
        assert.equal(
          (await harness.store.apis.findById(apiId))?.gateway_state,
          'repair_required',
          label,
        );
        const audits = await harness.store.auditLogs.list({
          action: 'api.gateway_repair_required',
          target_id: apiId,
        });
        assert.ok(audits.total >= 1, `${label}: emits api.gateway_repair_required`);
      };

      // 1. Disabled recorded auth config transitions to repair_required with alert.
      const first = await publish();
      const authId = (await recordOf(first.id)).auth;
      assert.ok(authId);
      const liveAuth = stored(authId);
      assert.ok(liveAuth);
      liveAuth.enabled = false;
      await assertPlainRepairConflict(
        first.id,
        await patch(first.id, { spec_enforcement: 'routes' }),
        'disabled recorded auth',
      );

      // 2. Missing recorded access_control config on a requestable API transitions
      // to repair_required with alert.
      const second = await publish({ requestable: true });
      const aclId = (await recordOf(second.id)).access_control;
      assert.ok(aclId);
      removeByHand(second.proxyId, aclId);
      await assertPlainRepairConflict(
        second.id,
        await patch(second.id, { spec_enforcement: 'routes' }),
        'missing recorded ACL',
      );

      // 3. Simultaneous disabled ACL and disabled rate_limit must not let the
      // optional preflight suppress repair_required or its alert.
      const third = await publish({
        requestable: true,
        rate_limit: { limit: 100, window_seconds: 60 },
      });
      const thirdRecord = await recordOf(third.id);
      assert.ok(thirdRecord.access_control);
      assert.ok(thirdRecord.rate_limit);
      const thirdAcl = stored(thirdRecord.access_control);
      const thirdLimiter = stored(thirdRecord.rate_limit);
      assert.ok(thirdAcl);
      assert.ok(thirdLimiter);
      thirdAcl.enabled = false;
      thirdLimiter.enabled = false;
      await assertPlainRepairConflict(
        third.id,
        await patch(third.id, { spec_enforcement: 'routes' }),
        'disabled ACL + disabled limiter',
      );

      // 4. Enabled, associated ACL whose allowed_groups drifted beside a
      // disabled limiter must still enter repair_required with an alert.
      const fourth = await publish({
        requestable: true,
        rate_limit: { limit: 100, window_seconds: 60 },
      });
      const fourthRecord = await recordOf(fourth.id);
      assert.ok(fourthRecord.access_control);
      assert.ok(fourthRecord.rate_limit);
      const fourthAcl = stored(fourthRecord.access_control);
      const fourthLimiter = stored(fourthRecord.rate_limit);
      assert.ok(fourthAcl);
      assert.ok(fourthLimiter);
      fourthAcl.config = { allowed_groups: ['wrong-group'] };
      fourthLimiter.enabled = false;
      await assertPlainRepairConflict(
        fourth.id,
        await patch(fourth.id, { spec_enforcement: 'routes' }),
        'drifted ACL allowed_groups + disabled limiter',
      );

      // 5. Disabled recorded auth beside an unrecorded CORS config must not let
      // the optional CORS ownership check suppress repair_required or its alert.
      const fifth = await publish();
      const fifthRecord = await recordOf(fifth.id);
      assert.ok(fifthRecord.auth);
      const fifthAuth = stored(fifthRecord.auth);
      assert.ok(fifthAuth);
      fifthAuth.enabled = false;
      const { cors: _droppedCors, ...withoutCors } = fifthRecord;
      await harness.store.apiGatewayPlugins.replace(fifth.id, withoutCors);
      seedOperatorConfig(fifth.proxyId, 'cors', 'op-unrecorded-cors', {
        allowed_origins: ['https://example.test'],
        allow_credentials: false,
      });
      await assertPlainRepairConflict(
        fifth.id,
        await patch(fifth.id, { spec_enforcement: 'routes' }),
        'disabled auth + unrecorded CORS',
      );

      // 6. A combined conversion + CORS edit with disabled recorded auth and
      // unrecorded CORS must also report the gating drift via repair_required.
      const sixth = await publish();
      const sixthRecord = await recordOf(sixth.id);
      assert.ok(sixthRecord.auth);
      const sixthAuth = stored(sixthRecord.auth);
      assert.ok(sixthAuth);
      sixthAuth.enabled = false;
      const { cors: _droppedSixthCors, ...withoutSixthCors } = sixthRecord;
      await harness.store.apiGatewayPlugins.replace(sixth.id, withoutSixthCors);
      seedOperatorConfig(sixth.proxyId, 'cors', 'op-unrecorded-combined-cors', {
        allowed_origins: ['https://example.test'],
        allow_credentials: false,
      });
      await assertPlainRepairConflict(
        sixth.id,
        await patch(sixth.id, {
          spec_enforcement: 'routes',
          cors: { allowed_origins: ['https://app.example.test'], allow_credentials: false },
        }),
        'combined conversion + CORS edit with disabled auth + unrecorded CORS',
      );

      // 7. Disabled recorded auth beside a missing required ACL ownership row
      // (even in a combined conversion + requestable=false PATCH) must still
      // report the known auth drift via repair_required and alert.
      const seventh = await publish({ requestable: true });
      const seventhRecord = await recordOf(seventh.id);
      assert.ok(seventhRecord.auth);
      const seventhAuth = stored(seventhRecord.auth);
      assert.ok(seventhAuth);
      seventhAuth.enabled = false;
      const { access_control: _droppedAcl, ...withoutAcl } = seventhRecord;
      await harness.store.apiGatewayPlugins.replace(seventh.id, withoutAcl);
      await assertPlainRepairConflict(
        seventh.id,
        await patch(seventh.id, { spec_enforcement: 'routes', requestable: false }),
        'disabled recorded auth + unrecorded required ACL with requestable=false',
      );

      // 8. Disabled recorded required ACL beside a missing auth ownership row
      // must also report the known ACL drift via repair_required and alert.
      const eighth = await publish({ requestable: true });
      const eighthRecord = await recordOf(eighth.id);
      assert.ok(eighthRecord.access_control);
      const eighthAcl = stored(eighthRecord.access_control);
      assert.ok(eighthAcl);
      eighthAcl.enabled = false;
      const { auth: _droppedAuth, ...withoutAuth } = eighthRecord;
      await harness.store.apiGatewayPlugins.replace(eighth.id, withoutAuth);
      await assertPlainRepairConflict(
        eighth.id,
        await patch(eighth.id, { spec_enforcement: 'routes' }),
        'disabled recorded ACL + unrecorded auth',
      );

      // 9. Disabled auth config with a missing auth ownership row still reports
      // the ungated proxy via repair_required and alert rather than masking it
      // behind an ownership conflict.
      const ninth = await publish();
      const ninthAuthId = (await recordOf(ninth.id)).auth;
      assert.ok(ninthAuthId);
      const ninthAuth = stored(ninthAuthId);
      assert.ok(ninthAuth);
      ninthAuth.enabled = false;
      await forgetRecord(ninth.id);
      await assertPlainRepairConflict(
        ninth.id,
        await patch(ninth.id, { spec_enforcement: 'routes' }),
        'disabled unrecorded auth',
      );
    });

    it('preserves access-disruption confirmation precedence when conversion sees a missing proxy', async () => {
      const { id, proxyId } = await publish({ requestable: true });
      const consumer = await harness.registerUser({
        email: 'ownership-missing-proxy-consumer@example.test',
        role: 'client',
      });
      const requested = await harness.authed(consumer, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: id, justification: 'Need access before swap' },
      });
      assert.equal(requested.statusCode, 201, requested.body);
      const requestId = requested.json<{ access_request: { id: string } }>().access_request.id;
      const approved = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${requestId}/approve`,
      });
      assert.equal(approved.statusCode, 200, approved.body);
      const issued = await harness.authed(consumer, {
        method: 'POST',
        url: '/api/credentials',
        payload: { credential_type: 'keyauth' },
      });
      assert.equal(issued.statusCode, 201, issued.body);

      harness.edge.proxies.delete(`nexus/${proxyId}`);
      const response = await patch(id, {
        spec_enforcement: 'routes',
        auth_plugin: 'jwt_auth',
      });
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(
        response.json<ApiErrorBody>().error.code,
        'ACCESS_DISRUPTION_CONFIRMATION_REQUIRED',
      );

      // Concurrent proxy deletion right after listing an enabled unowned
      // outgoing auth config must also return ACCESS_DISRUPTION_CONFIRMATION_REQUIRED
      // rather than 404 NOT_FOUND.
      const second = await publish({ requestable: true });
      const secondReq = await harness.authed(consumer, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: second.id, justification: 'Need access before concurrent delete' },
      });
      assert.equal(secondReq.statusCode, 201, secondReq.body);
      const secondReqId = secondReq.json<{ access_request: { id: string } }>().access_request.id;
      const secondApproved = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${secondReqId}/approve`,
      });
      assert.equal(secondApproved.statusCode, 200, secondApproved.body);
      seedOperatorConfig(second.proxyId, 'key_auth', 'op-concurrent-delete-auth', {});

      const listByProxy = harness.edgeClient.pluginConfigs.listByProxy;
      let deletedOnRead = false;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        const result = await listByProxy(targetProxyId);
        if (targetProxyId === second.proxyId && !deletedOnRead) {
          deletedOnRead = true;
          harness.edge.proxies.delete(`nexus/${second.proxyId}`);
        }
        return result;
      };
      try {
        const concurrent = await patch(second.id, {
          spec_enforcement: 'routes',
          auth_plugin: 'jwt_auth',
        });
        assert.equal(concurrent.statusCode, 409, concurrent.body);
        assert.equal(
          concurrent.json<ApiErrorBody>().error.code,
          'ACCESS_DISRUPTION_CONFIRMATION_REQUIRED',
        );
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }

      // Confirmed auth-only swap under the same concurrent proxy deletion must
      // fail fast with 404 NOT_FOUND before any plugin create or repair alert.
      const third = await publish({ requestable: true });
      const thirdReq = await harness.authed(consumer, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: third.id, justification: 'Need access before confirmed delete' },
      });
      assert.equal(thirdReq.statusCode, 201, thirdReq.body);
      const thirdReqId = thirdReq.json<{ access_request: { id: string } }>().access_request.id;
      const thirdApproved = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${thirdReqId}/approve`,
      });
      assert.equal(thirdApproved.statusCode, 200, thirdApproved.body);
      seedOperatorConfig(third.proxyId, 'key_auth', 'op-confirmed-delete-auth', {});

      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;
      let deletedThirdOnRead = false;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        const result = await listByProxy(targetProxyId);
        if (targetProxyId === third.proxyId && !deletedThirdOnRead) {
          deletedThirdOnRead = true;
          harness.edge.proxies.delete(`nexus/${third.proxyId}`);
        }
        return result;
      };
      try {
        const confirmedMissing = await patch(third.id, {
          auth_plugin: 'jwt_auth',
          confirm_access_disruption: true,
        });
        assert.equal(confirmedMissing.statusCode, 404, confirmedMissing.body);
        assert.equal(confirmedMissing.json<ApiErrorBody>().error.code, 'NOT_FOUND');
        assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
        const repairAudits = await harness.store.auditLogs.list({
          action: 'api.gateway_repair_required',
          target_id: third.id,
        });
        assert.equal(repairAudits.total, 0);
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }

      // Same fail-fast 404 guarantee on an ordinary deployment with zero
      // unowned outgoing auth configs when the proxy vanishes concurrently.
      const fourth = await publish();
      const createsBeforeFourth = harness.edge.callsTo('POST', '/plugins/config').length;
      let deletedFourthOnRead = false;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        const result = await listByProxy(targetProxyId);
        if (targetProxyId === fourth.proxyId && !deletedFourthOnRead) {
          deletedFourthOnRead = true;
          harness.edge.proxies.delete(`nexus/${fourth.proxyId}`);
        }
        return result;
      };
      try {
        const ordinaryMissing = await patch(fourth.id, { auth_plugin: 'jwt_auth' });
        assert.equal(ordinaryMissing.statusCode, 404, ordinaryMissing.body);
        assert.equal(ordinaryMissing.json<ApiErrorBody>().error.code, 'NOT_FOUND');
        assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBeforeFourth);
        const fourthAudits = await harness.store.auditLogs.list({
          action: 'api.gateway_repair_required',
          target_id: fourth.id,
        });
        assert.equal(fourthAudits.total, 0);
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }

      // Even when the auth ownership row is missing, concurrent proxy deletion
      // after listing the outgoing auth config must still yield
      // ACCESS_DISRUPTION_CONFIRMATION_REQUIRED before confirmation and
      // 404 NOT_FOUND after confirmation, with no plugin create or repair alert.
      const fifth = await publish({ requestable: true });
      const fifthReq = await harness.authed(consumer, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: fifth.id, justification: 'Need access before unrecorded delete' },
      });
      assert.equal(fifthReq.statusCode, 201, fifthReq.body);
      const fifthReqId = fifthReq.json<{ access_request: { id: string } }>().access_request.id;
      const fifthApproved = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${fifthReqId}/approve`,
      });
      assert.equal(fifthApproved.statusCode, 200, fifthApproved.body);
      await forgetRecord(fifth.id);

      const savedFifthProxy = structuredClone(harness.edge.proxies.get(`nexus/${fifth.proxyId}`));
      assert.ok(savedFifthProxy);
      const createsBeforeFifth = harness.edge.callsTo('POST', '/plugins/config').length;
      const runWithConcurrentDelete = async (payload: Record<string, unknown>) => {
        harness.edge.proxies.set(`nexus/${fifth.proxyId}`, structuredClone(savedFifthProxy));
        let deleted = false;
        harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
          const result = await listByProxy(targetProxyId);
          if (targetProxyId === fifth.proxyId && !deleted) {
            deleted = true;
            harness.edge.proxies.delete(`nexus/${fifth.proxyId}`);
          }
          return result;
        };
        try {
          return await patch(fifth.id, payload);
        } finally {
          harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
        }
      };

      const unconfirmedUnrecorded = await runWithConcurrentDelete({ auth_plugin: 'jwt_auth' });
      assert.equal(unconfirmedUnrecorded.statusCode, 409, unconfirmedUnrecorded.body);
      assert.equal(
        unconfirmedUnrecorded.json<ApiErrorBody>().error.code,
        'ACCESS_DISRUPTION_CONFIRMATION_REQUIRED',
      );

      const confirmedUnrecorded = await runWithConcurrentDelete({
        auth_plugin: 'jwt_auth',
        confirm_access_disruption: true,
      });
      assert.equal(confirmedUnrecorded.statusCode, 404, confirmedUnrecorded.body);
      assert.equal(confirmedUnrecorded.json<ApiErrorBody>().error.code, 'NOT_FOUND');
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBeforeFifth);
      const fifthAudits = await harness.store.auditLogs.list({
        action: 'api.gateway_repair_required',
        target_id: fifth.id,
      });
      assert.equal(fifthAudits.total, 0);

      // Even if the proxy reappears after the first missing read caused the
      // ownership check to yield, the confirmed swap must still fail with
      // 404 NOT_FOUND rather than attaching a second auth config beside the
      // unrecorded one.
      harness.edge.proxies.set(`nexus/${fifth.proxyId}`, structuredClone(savedFifthProxy));
      const originalGetProxy = harness.edgeClient.proxies.get;
      let fakedOneMissingRead = false;
      harness.edgeClient.proxies.get = async (targetProxyId) => {
        if (targetProxyId === fifth.proxyId && !fakedOneMissingRead) {
          fakedOneMissingRead = true;
          return null;
        }
        return originalGetProxy(targetProxyId);
      };
      try {
        const reappeared = await patch(fifth.id, {
          auth_plugin: 'jwt_auth',
          confirm_access_disruption: true,
        });
        assert.equal(reappeared.statusCode, 404, reappeared.body);
        assert.equal(reappeared.json<ApiErrorBody>().error.code, 'NOT_FOUND');
        assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBeforeFifth);
        assert.equal(configsNamed(fifth.proxyId, 'jwt_auth').length, 0);
      } finally {
        harness.edgeClient.proxies.get = originalGetProxy;
      }
    });

    it('keeps a retained conversion recoverable after a catalog-only PATCH with missing ownership rows', async () => {
      // 1. Intact proxy with missing active rate_limit row: a description edit
      // during repair_required must not materialize `rate_limit: null`.
      const first = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
      const firstRecord = await recordOf(first.id);
      const nexusLimiterId = firstRecord.rate_limit;
      assert.ok(nexusLimiterId);
      harness.edge.queueFailure(
        503,
        { error: 'snapshot_unavailable' },
        '/deployment-snapshot',
        'GET',
      );
      const failedFirst = await patch(first.id, { spec_enforcement: 'routes' });
      assert.equal(failedFirst.statusCode, 502, failedFirst.body);
      const { rate_limit: _dropped, ...withoutRateLimit } = firstRecord;
      await harness.store.apiGatewayPlugins.replace(first.id, withoutRateLimit);

      const editedFirst = await patch(first.id, { description: 'Edited while awaiting repair' });
      assert.equal(editedFirst.statusCode, 200, editedFirst.body);
      assert.equal('rate_limit' in (await recordOf(first.id)), false);

      const restoredFirst = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${first.id}/restore-gateway`,
      });
      assert.equal(restoredFirst.statusCode, 200, restoredFirst.body);
      assert.equal((await harness.store.apis.findById(first.id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${first.id}`), null);
      assert.equal((await recordOf(first.id)).rate_limit, nexusLimiterId);

      // 2. Deleted proxy with missing auth row: a description edit during
      // repair_required must not materialize `auth: null` before staged rebuild.
      const second = await publish();
      const secondAuthId = (await recordOf(second.id)).auth;
      assert.ok(secondAuthId);
      harness.edge.queueFailure(503, { error: 'spec_create_failed' }, '/api-specs', 'POST');
      harness.edge.queueFailure(503, { error: 'proxy_recreate_failed' }, '/proxies', 'POST');
      const failedSecond = await patch(second.id, { spec_enforcement: 'routes' });
      assert.equal(failedSecond.statusCode, 502, failedSecond.body);
      assert.equal(harness.edge.proxies.has(`nexus/${second.proxyId}`), false);
      await forgetRecord(second.id);

      const editedSecond = await patch(second.id, { description: 'Edited while proxy is absent' });
      assert.equal(editedSecond.statusCode, 200, editedSecond.body);
      assert.equal('auth' in (await recordOf(second.id)), false);

      const restoredSecond = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${second.id}/restore-gateway`,
      });
      assert.equal(restoredSecond.statusCode, 200, restoredSecond.body);
      assert.equal((await harness.store.apis.findById(second.id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${second.id}`), null);
      assert.equal((await recordOf(second.id)).auth, secondAuthId);
    });

    it('keeps auth unrecorded and refuses switching into an unrecorded incoming auth config', async () => {
      const { id, proxyId } = await publish();
      const portal = String(configsNamed(proxyId, 'key_auth')[0]?.id);
      await forgetRecord(id);
      removeByHand(proxyId, portal);
      const operatorJwt = seedOperatorConfig(proxyId, 'jwt_auth', 'op-incoming-jwt', {});
      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;

      // An unrelated edit must not settle `auth: null` while an unrecorded auth
      // plugin of another flavour is live on the proxy.
      const renamed = await patch(id, { description: 'Renamed beside unrecorded jwt_auth' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal('auth' in (await recordOf(id)), false);
      assertUntouched(proxyId, operatorJwt);

      // Switching to jwt_auth is refused with 409 rather than duplicating it.
      const refused = await patch(id, { auth_plugin: 'jwt_auth' });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json<ApiErrorBody>().error.code, 'CONFLICT');
      const details = refusalDetails(refused.body);
      assert.deepEqual(details.plugin_names, ['jwt_auth']);
      assert.deepEqual(details.plugin_config_ids, ['op-incoming-jwt']);
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
      assert.equal(configsNamed(proxyId, 'jwt_auth').length, 1);
      assertUntouched(proxyId, operatorJwt);
      assert.equal((await harness.store.apis.findById(id))?.auth_plugin, 'key_auth');
    });

    it('refuses enforcement conversion with missing ownership rows without stranding the deployment', async () => {
      const { id, proxyId } = await publish();
      const portal = configsNamed(proxyId, 'key_auth')[0];
      assert.ok(portal);
      const portalSnapshot = structuredClone(portal);
      await forgetRecord(id);
      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;
      const deletesBefore = harness.edge.callsTo('DELETE', '/plugins/config').length;

      const refused = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json<ApiErrorBody>().error.code, 'CONFLICT');
      const details = refusalDetails(refused.body);
      assert.deepEqual(details.plugin_names, ['key_auth']);
      assert.deepEqual(details.plugin_config_ids, [String(portalSnapshot.id)]);

      const api = await harness.store.apis.findById(id);
      assert.equal(api?.gateway_state, 'deployed', 'healthy deployment stays deployed');
      assert.equal(api?.spec_enforcement, 'docs_only');
      assert.equal(api?.ferrum_proxy_id, proxyId);
      assert.equal(
        await harness.store.settings.get(`gateway_recovery:nexus:${id}`),
        null,
        'no recovery journal is written',
      );
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
      assert.equal(harness.edge.callsTo('DELETE', '/plugins/config').length, deletesBefore);
      assert.deepEqual(stored(String(portalSnapshot.id)), portalSnapshot);
    });

    it('refuses enforcement conversion when an active rate_limit has no live recorded config', async () => {
      const { id, proxyId } = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
      const limiter = configsNamed(proxyId, 'rate_limiting')[0];
      assert.ok(limiter);
      const limiterSnapshot = structuredClone(limiter);
      const existingRecord = await recordOf(id);
      const { rate_limit: _dropped, ...withoutRateLimit } = existingRecord;
      await harness.store.apiGatewayPlugins.replace(id, withoutRateLimit);
      assert.equal('rate_limit' in (await recordOf(id)), false);
      assert.ok((await recordOf(id)).auth, 'auth ownership row stays recorded');

      const assertRefusedCleanly = async (expectedIds?: string[]) => {
        const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;
        const deletesBefore = harness.edge.callsTo('DELETE', '/plugins/config').length;
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
        assert.equal(refused.json<ApiErrorBody>().error.code, 'CONFLICT');
        const details = refusalDetails(refused.body);
        assert.deepEqual(details.plugin_names, ['rate_limiting']);
        if (expectedIds) {
          assert.deepEqual(details.plugin_config_ids, expectedIds);
        } else {
          assert.equal('plugin_config_ids' in details, false);
        }
        const api = await harness.store.apis.findById(id);
        assert.equal(api?.gateway_state, 'deployed', 'healthy deployment stays deployed');
        assert.equal(api?.spec_enforcement, 'docs_only');
        assert.equal(api?.ferrum_proxy_id, proxyId);
        assert.equal(
          await harness.store.settings.get(`gateway_recovery:nexus:${id}`),
          null,
          'no recovery journal is written',
        );
        assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
        assert.equal(harness.edge.callsTo('DELETE', '/plugins/config').length, deletesBefore);
      };

      // 1. Immediate conversion with the row absent.
      await assertRefusedCleanly([String(limiterSnapshot.id)]);
      assert.deepEqual(stored(String(limiterSnapshot.id)), limiterSnapshot);

      // 2. After a metadata-only PATCH settles `rate_limit: null`.
      const metadata = await patch(id, { description: 'Only updating the description' });
      assert.equal(metadata.statusCode, 200, metadata.body);
      assert.equal((await recordOf(id)).rate_limit, null);
      await assertRefusedCleanly([String(limiterSnapshot.id)]);
      assert.deepEqual(stored(String(limiterSnapshot.id)), limiterSnapshot);

      // 3. After removing the unrecorded limiter from Edge.
      removeByHand(proxyId, String(limiterSnapshot.id));
      await assertRefusedCleanly();

      // Re-applying the quota in a separate PATCH creates a live recorded limiter,
      // unblocking conversion.
      const reapplied = await patch(id, { rate_limit: { limit: 101, window_seconds: 60 } });
      assert.equal(reapplied.statusCode, 200, reapplied.body);
      assert.ok((await recordOf(id)).rate_limit);
      const converted = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(converted.statusCode, 200, converted.body);
      assert.equal((await harness.store.apis.findById(id))?.spec_enforcement, 'routes');
    });

    it('refuses enforcement conversion cleanly when a recorded limiter is disabled or removed concurrently', async () => {
      const { id, proxyId } = await publish({
        requestable: true,
        rate_limit: { limit: 100, window_seconds: 60 },
      });
      const limiterId = (await recordOf(id)).rate_limit;
      assert.ok(limiterId);
      const limiter = stored(limiterId);
      assert.ok(limiter);

      // 1. Disabled recorded limiter: refused before journaling with actionable
      // re-enable advice, API stays deployed.
      limiter.enabled = false;
      const disabledRefused = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(disabledRefused.statusCode, 409, disabledRefused.body);
      assert.match(disabledRefused.json<ApiErrorBody>().error.message, /re-enable it in Edge/);
      assert.deepEqual(refusalDetails(disabledRefused.body).plugin_names, ['rate_limiting']);
      assert.deepEqual(refusalDetails(disabledRefused.body).plugin_config_ids, [limiterId]);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      // 2. Association-only detach between conversion's plugin list read and
      // its proxy read: because conversion reads the proxy after the plugin list,
      // the detached association is caught before journaling and the API stays deployed.
      limiter.enabled = true;
      const listByProxy = harness.edgeClient.pluginConfigs.listByProxy;
      let detachReads = 0;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        const result = await listByProxy(targetProxyId);
        detachReads += 1;
        if (detachReads === 2 && targetProxyId === proxyId) {
          const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
          assert.ok(proxy);
          proxy.plugins = associatedIds(proxyId)
            .filter((pluginId) => pluginId !== limiterId)
            .map((plugin_config_id) => ({ plugin_config_id }));
        }
        return result;
      };
      try {
        const detachedRefused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(detachedRefused.statusCode, 409, detachedRefused.body);
        assert.deepEqual(refusalDetails(detachedRefused.body).plugin_names, ['rate_limiting']);
        assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
        assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }

      // 3. Re-attach limiter, then test concurrent removal between update()'s
      // preflight and convertEnforcementLocked()'s read.
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.ok(proxy);
      proxy.plugins = [...associatedIds(proxyId), limiterId].map((plugin_config_id) => ({
        plugin_config_id,
      }));
      let removeReads = 0;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        removeReads += 1;
        if (removeReads === 2 && targetProxyId === proxyId) {
          removeByHand(proxyId, limiterId);
        }
        return listByProxy(targetProxyId);
      };
      try {
        const concurrentRefused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(concurrentRefused.statusCode, 409, concurrentRefused.body);
        assert.deepEqual(refusalDetails(concurrentRefused.body).plugin_names, ['rate_limiting']);
        assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
        assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }
    });

    it('refuses conversion + CORS enable when an operator attaches CORS before conversion reads', async () => {
      const { id, proxyId } = await publish();
      const existingRecord = await recordOf(id);
      const { cors: _dropped, ...withoutCors } = existingRecord;
      await harness.store.apiGatewayPlugins.replace(id, withoutCors);
      assert.equal('cors' in (await recordOf(id)), false);

      const listByProxy = harness.edgeClient.pluginConfigs.listByProxy;
      let reads = 0;
      let operatorCors: Record<string, unknown> | undefined;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        reads += 1;
        if (reads === 2 && targetProxyId === proxyId) {
          operatorCors = seedOperatorConfig(proxyId, 'cors', 'op-raced-cors', {
            allowed_origins: ['https://ops.example.com'],
            allow_credentials: false,
          });
        }
        return listByProxy(targetProxyId);
      };
      try {
        const refused = await patch(id, {
          spec_enforcement: 'routes',
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        });
        assert.equal(refused.statusCode, 409, refused.body);
        const details = refusalDetails(refused.body);
        assert.deepEqual(details.plugin_names, ['cors']);
        assert.deepEqual(details.plugin_config_ids, ['op-raced-cors']);
        assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
        assert.equal((await harness.store.apis.findById(id))?.spec_enforcement, 'docs_only');
        assert.equal((await harness.store.apis.findById(id))?.cors, null);
        assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
        assert.equal(configsNamed(proxyId, 'cors').length, 1);
        assert.ok(operatorCors);
        assertUntouched(proxyId, operatorCors);
      } finally {
        harness.edgeClient.pluginConfigs.listByProxy = listByProxy;
      }
    });

    it('refuses a CORS change beside any unrecorded CORS policy, even a matching one', async () => {
      const cors = { allowed_origins: ['https://app.example.com'], allow_credentials: false };
      const { id, proxyId } = await publish({ cors });
      const existing = configsNamed(proxyId, 'cors')[0];
      assert.ok(existing);
      const snapshot = structuredClone(existing);
      await forgetRecord(id);
      const writesBefore = harness.edge.callsTo('PUT', '/plugins/config').length;
      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;

      const refused = await patch(id, {
        cors: { allowed_origins: ['https://new.example.com'], allow_credentials: false },
      });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(refused.json<ApiErrorBody>().error.code, 'CONFLICT');
      const details = refusalDetails(refused.body);
      assert.deepEqual(details.plugin_names, ['cors']);
      assert.deepEqual(details.plugin_config_ids, [String(snapshot.id)]);
      assert.equal(harness.edge.callsTo('PUT', '/plugins/config').length, writesBefore);
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
      assert.deepEqual(stored(String(snapshot.id)), snapshot);
      assert.deepEqual((await harness.store.apis.findById(id))?.cors?.allowed_origins, [
        'https://app.example.com',
      ]);

      // Unrelated edits still go through and leave cors unrecorded.
      const renamed = await patch(id, { description: 'Renamed beside an unrecorded policy' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal('cors' in (await recordOf(id)), false);
      assert.deepEqual(stored(String(snapshot.id)), snapshot);
    });

    it('refuses to drop any unrecorded ACL gate, even one matching the API group', async () => {
      const { id, proxyId } = await publish({ requestable: true });
      const existing = configsNamed(proxyId, 'access_control')[0];
      assert.ok(existing);
      const snapshot = structuredClone(existing);
      await forgetRecord(id);

      const refused = await patch(id, { requestable: false });
      assert.equal(refused.statusCode, 409, refused.body);
      const details = refusalDetails(refused.body);
      assert.deepEqual(details.plugin_names, ['access_control']);
      assert.deepEqual(details.plugin_config_ids, [String(snapshot.id)]);
      assert.deepEqual(stored(String(snapshot.id)), snapshot);
      assert.ok(effectiveIds(proxyId).includes(String(snapshot.id)));
      assert.equal((await harness.store.apis.findById(id))?.requestable, true);
    });

    it('never mutates an unrecorded limiter even with matching quota, creating its own beside it', async () => {
      const { id, proxyId } = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
      const existing = configsNamed(proxyId, 'rate_limiting')[0];
      assert.ok(existing);
      const snapshot = structuredClone(existing);
      await forgetRecord(id);

      const changed = await patch(id, { rate_limit: { limit: 500, window_seconds: 60 } });
      assert.equal(changed.statusCode, 200, changed.body);
      assert.deepEqual(
        stored(String(snapshot.id)),
        snapshot,
        'the unrecorded limiter is untouched',
      );
      const owned = (await recordOf(id)).rate_limit;
      assert.ok(owned);
      assert.notEqual(owned, String(snapshot.id));
      assert.deepEqual((stored(owned)?.config as { limits?: unknown }).limits, [
        { scope: 'default', window_seconds: 60, max_requests: 500 },
      ]);
      assert.deepEqual(await unownedIn(id), [
        { plugin_name: 'rate_limiting', plugin_config_id: String(snapshot.id) },
      ]);
    });

    it('never adopts an operator limiter for a quota the API does not have', async () => {
      const { id, proxyId } = await publish();
      await forgetRecord(id);
      const operator = seedOperatorConfig(proxyId, 'rate_limiting', 'op-unset', OPERATOR_LIMIT);

      const set = await patch(id, { rate_limit: { limit: 500, window_seconds: 60 } });
      assert.equal(set.statusCode, 200, set.body);
      assertUntouched(proxyId, operator);
      const owned = (await ownedIds(id)).rate_limit;
      assert.ok(owned);
      assert.notEqual(owned, 'op-unset');
    });

    it('refuses enabling CORS or access control beside an unrecorded config and keeps the role unrecorded', async () => {
      const { id, proxyId } = await publish();
      await forgetRecord(id);
      const operatorCors = seedOperatorConfig(proxyId, 'cors', 'op-unrecorded-cors', {
        allowed_origins: ['https://ops.example.com'],
        allow_credentials: false,
      });
      const operatorAcl = seedOperatorConfig(proxyId, 'access_control', 'op-unrecorded-acl', {
        allowed_groups: ['operators'],
      });
      const createsBefore = harness.edge.callsTo('POST', '/plugins/config').length;

      // An unrelated edit leaves both unrecorded roles unrecorded rather than
      // settling them as `null`.
      const renamed = await patch(id, { description: 'Renamed beside unrecorded cors and acl' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      const record = await recordOf(id);
      assert.equal('cors' in record, false);
      assert.equal('access_control' in record, false);
      assertUntouched(proxyId, operatorCors);
      assertUntouched(proxyId, operatorAcl);

      // Enabling CORS or requestable still gets 409 CONFLICT and creates nothing.
      const refusedCors = await patch(id, {
        cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
      });
      assert.equal(refusedCors.statusCode, 409, refusedCors.body);
      assert.deepEqual(refusalDetails(refusedCors.body).plugin_names, ['cors']);
      assert.deepEqual(refusalDetails(refusedCors.body).plugin_config_ids, ['op-unrecorded-cors']);
      assert.equal(configsNamed(proxyId, 'cors').length, 1);
      assertUntouched(proxyId, operatorCors);

      const refusedAcl = await patch(id, { requestable: true });
      assert.equal(refusedAcl.statusCode, 409, refusedAcl.body);
      assert.deepEqual(refusalDetails(refusedAcl.body).plugin_names, ['access_control']);
      assert.deepEqual(refusalDetails(refusedAcl.body).plugin_config_ids, ['op-unrecorded-acl']);
      assert.equal(configsNamed(proxyId, 'access_control').length, 1);
      assertUntouched(proxyId, operatorAcl);
      assert.equal(harness.edge.callsTo('POST', '/plugins/config').length, createsBefore);
    });

    it('names an unrecorded operator limiter when settling an unused rate_limit role', async () => {
      const { id, proxyId } = await publish();
      await forgetRecord(id);
      seedOperatorConfig(proxyId, 'rate_limiting', 'op-unused-limiter', OPERATOR_LIMIT);

      const renamed = await patch(id, { description: 'Recorded beside an operator limiter' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.equal((await recordOf(id)).rate_limit, null);
      assert.deepEqual(await unownedIn(id), [
        { plugin_name: 'rate_limiting', plugin_config_id: 'op-unused-limiter' },
      ]);
    });

    it('records null when no same-name config exists, never adopting configs added later', async () => {
      const { id, proxyId } = await publish();
      const portal = String(configsNamed(proxyId, 'key_auth')[0]?.id);
      await forgetRecord(id);
      removeByHand(proxyId, portal);

      const renamed = await patch(id, { description: 'No auth config left' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assert.deepEqual(await recordOf(id), {
        auth: null,
        access_control: null,
        rate_limit: null,
        cors: null,
      });

      // An auth config that turns up later is not the portal's: the record says
      // the portal owns none.
      const operator = seedOperatorConfig(proxyId, 'key_auth', 'op-later-key-auth', {});
      const swapped = await patch(id, { auth_plugin: 'jwt_auth' });
      assert.equal(swapped.statusCode, 200, swapped.body);
      assertUntouched(proxyId, operator);
      const replacement = (await recordOf(id)).auth;
      assert.ok(replacement);
      assert.equal(stored(replacement)?.plugin_name, 'jwt_auth');
    });
  });
});
