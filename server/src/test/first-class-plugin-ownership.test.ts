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
  consumerUsernameForUser,
  MAX_ACL_GROUPS_PER_CONSUMER,
  type ApiErrorBody,
  type ApproveAccessRequestResponse,
  type CreateAccessRequestResponse,
  type PublishApiResponse,
  type UpdateApiResponse,
} from '@ferrum-nexus/shared';

import type { ApiGatewayPluginIds } from '../db/store.js';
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

      // 2. Association-only detach between preflight and snapshot: refused cleanly
      // without stranding the API in `repair_required` or leaving a journal.
      limiter.enabled = true;
      const detachLimiter = (): void => {
        const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
        assert.ok(proxy);
        proxy.plugins = associatedIds(proxyId)
          .filter((pluginId) => pluginId !== limiterId)
          .map((plugin_config_id) => ({ plugin_config_id }));
      };
      const snapshot = harness.edgeClient.deployments.snapshot;
      let detachedAtSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!detachedAtSnapshot) {
          detachedAtSnapshot = true;
          detachLimiter();
        }
        return snapshot(...args);
      };
      try {
        const detachedRefused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(detachedRefused.statusCode, 409, detachedRefused.body);
        assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
        assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      // 3. Same detach while also enabling MCP on an API with zero grantees:
      // enrollment attempts zero consumer writes, so snapshot drift still
      // unwinds cleanly without setting repair_required or emitting an audit row.
      const reattachProxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.ok(reattachProxy);
      reattachProxy.plugins = [...associatedIds(proxyId), limiterId].map((plugin_config_id) => ({
        plugin_config_id,
      }));
      const repairAuditsBefore = (await harness.auditRows('api.gateway_repair_required')).length;
      let detachedAtMcpSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!detachedAtMcpSnapshot) {
          detachedAtMcpSnapshot = true;
          detachLimiter();
        }
        return snapshot(...args);
      };
      try {
        const mcpDetachedRefused = await patch(id, {
          spec_enforcement: 'routes',
          agents: {
            operations: [
              { path: '/invoices', method: 'GET', name: 'list_invoices', description: 'List' },
            ],
          },
        });
        assert.equal(mcpDetachedRefused.statusCode, 409, mcpDetachedRefused.body);
        assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
        assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
        assert.equal(
          (await harness.auditRows('api.gateway_repair_required')).length,
          repairAuditsBefore,
        );
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      // 4. Re-attach limiter, then test concurrent removal between update()'s
      // preflight and convertEnforcementLocked()'s read.
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.ok(proxy);
      proxy.plugins = [...associatedIds(proxyId), limiterId].map((plugin_config_id) => ({
        plugin_config_id,
      }));
      const listByProxy = harness.edgeClient.pluginConfigs.listByProxy;
      let reads = 0;
      harness.edgeClient.pluginConfigs.listByProxy = async (targetProxyId) => {
        reads += 1;
        if (reads === 2 && targetProxyId === proxyId) {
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

    it('unwinds snapshot drift cleanly when MCP enrollment reaches mutateAclGroups but skips the consumer PUT', async () => {
      const { id, proxyId } = await publish({
        requestable: true,
        rate_limit: { limit: 100, window_seconds: 60 },
      });
      const limiterId = (await recordOf(id)).rate_limit;
      assert.ok(limiterId);

      // Provision an active grantee whose consumer has room for one more group
      // during enrollment's fast-path read, then fills to Edge's cap right
      // before mutateAclGroups runs its authoritative verification read.
      const grantee = await harness.registerUser({ role: 'client' });
      const requestRes = await harness.authed(grantee, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: id, justification: 'Use agent tools' },
      });
      assert.equal(requestRes.statusCode, 201, requestRes.body);
      const requestId = requestRes.json<CreateAccessRequestResponse>().access_request.id;
      const approveRes = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${requestId}/approve`,
      });
      assert.equal(approveRes.statusCode, 200, approveRes.body);
      const grantId = approveRes.json<ApproveAccessRequestResponse>().grant.id;

      const fillConsumerGroups = (count: number): void => {
        const consumer = harness.edge.consumerByUsername(consumerUsernameForUser(grantee.user.id));
        assert.ok(consumer);
        const held = consumer.acl_groups.length;
        consumer.acl_groups = [
          ...consumer.acl_groups,
          ...Array.from({ length: count - held }, (_, index) => `operator:team-${held + index}`),
        ];
      };
      fillConsumerGroups(MAX_ACL_GROUPS_PER_CONSUMER - 1);

      const provisioner = harness.services.credentials.provisioner;
      const mutate = provisioner.mutateAclGroups.bind(provisioner);
      let enteredMutate = 0;
      provisioner.mutateAclGroups = async (...args) => {
        enteredMutate += 1;
        provisioner.mutateAclGroups = mutate;
        fillConsumerGroups(MAX_ACL_GROUPS_PER_CONSUMER);
        return mutate(...args);
      };

      const snapshot = harness.edgeClient.deployments.snapshot;
      let detachedAtSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!detachedAtSnapshot) {
          detachedAtSnapshot = true;
          const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
          assert.ok(proxy);
          proxy.plugins = associatedIds(proxyId)
            .filter((pluginId) => pluginId !== limiterId)
            .map((plugin_config_id) => ({ plugin_config_id }));
        }
        return snapshot(...args);
      };

      const consumerPutsBefore = harness.edge.callsTo('PUT', '/consumers').length;
      const repairAuditsBefore = (await harness.auditRows('api.gateway_repair_required')).length;
      try {
        const refused = await patch(id, {
          spec_enforcement: 'routes',
          agents: {
            operations: [
              { path: '/invoices', method: 'GET', name: 'list_invoices', description: 'List' },
            ],
          },
        });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        provisioner.mutateAclGroups = mutate;
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      assert.equal(enteredMutate, 1, 'enrollment entered mutateAclGroups');
      assert.equal(
        harness.edge.callsTo('PUT', '/consumers').length,
        consumerPutsBefore,
        'no consumer PUT was issued when the locked cap check skipped enrollment',
      );
      const skipped = (await harness.auditRows('access.mcp_enroll_skip')).filter(
        (row) => row.target_id === grantId,
      );
      assert.equal(skipped.length, 1);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      assert.equal(
        (await harness.auditRows('api.gateway_repair_required')).length,
        repairAuditsBefore,
      );
    });

    it('preserves repair_required, emits a repair alert, and clears the unused journal when the proxy disappears before snapshot capture', async () => {
      const { id, proxyId } = await publish();
      const snapshot = harness.edgeClient.deployments.snapshot;
      let removedBeforeSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!removedBeforeSnapshot) {
          removedBeforeSnapshot = true;
          harness.edge.proxies.delete(`nexus/${proxyId}`);
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
        const body = refused.json<ApiErrorBody>().error;
        assert.match(body.message, /no longer exists; restore the gateway deployment/);
        assert.doesNotMatch(body.message, /retain|invalid/i);
        assert.deepEqual(body.details, {
          api_id: id,
          proxy_id: proxyId,
          reason: 'confirmed_missing_before_conversion',
        });
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      const after = await harness.store.apis.findById(id);
      assert.equal(after?.gateway_state, 'repair_required');
      assert.equal(after?.ferrum_proxy_id, proxyId);
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      );
      assert.equal(repairAudits.length, 1);
      assert.equal(repairAudits[0]?.details.phase, 'conversion');
      assert.equal(repairAudits[0]?.details.recovery_retained, false);
      assert.equal(repairAudits[0]?.details.proxy_id, proxyId);
      assert.equal(repairAudits[0]?.details.reason, 'confirmed_missing_before_conversion');

      // Because the unused conversion journal was cleared, gateway restore can
      // confirm the missing proxy and rebuild the deployment cleanly.
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      const rebuilt = await harness.store.apis.findById(id);
      assert.equal(rebuilt?.gateway_state, 'deployed');
      assert.ok(rebuilt?.ferrum_proxy_id);
      assert.ok(harness.edge.proxies.has(`nexus/${rebuilt.ferrum_proxy_id}`));
    });

    it('preserves repair_required and emits a repair alert when auth is disabled before snapshot capture', async () => {
      const { id, proxyId } = await publish();
      const authId = (await recordOf(id)).auth;
      assert.ok(authId);
      const authConfig = stored(authId);
      assert.ok(authConfig);

      const snapshot = harness.edgeClient.deployments.snapshot;
      let disabledBeforeSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!disabledBeforeSnapshot) {
          disabledBeforeSnapshot = true;
          authConfig.enabled = false;
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      const after = await harness.store.apis.findById(id);
      assert.equal(after?.gateway_state, 'repair_required');
      assert.equal(after?.ferrum_proxy_id, proxyId);
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      );
      assert.equal(repairAudits.length, 1);
      assert.equal(repairAudits[0]?.details.phase, 'conversion');
      assert.equal(repairAudits[0]?.details.recovery_retained, false);
      assert.equal(repairAudits[0]?.details.proxy_id, proxyId);
      assert.equal(repairAudits[0]?.details.reason, 'gateway_policy_drift_before_conversion');

      // While auth remains disabled, restore refuses to clear repair_required.
      const stillBroken = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(stillBroken.statusCode, 409, stillBroken.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'repair_required');

      // Once auth is re-enabled on Edge, restore validates the deployment and
      // returns it to deployed without rebuilding the proxy.
      authConfig.enabled = true;
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal((await harness.store.apis.findById(id))?.ferrum_proxy_id, proxyId);
    });

    it('preserves repair_required and emits a repair alert when route validator settings drift before snapshot capture', async () => {
      const { id, proxyId } = await publish({ spec_enforcement: 'routes' });
      const validator = configsNamed(proxyId, 'openapi_validator')[0];
      assert.ok(validator);
      const validatorConfig = validator.config as Record<string, unknown>;
      assert.equal(validatorConfig.enforcement_mode, 'block');

      const snapshot = harness.edgeClient.deployments.snapshot;
      let weakenedBeforeSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!weakenedBeforeSnapshot) {
          weakenedBeforeSnapshot = true;
          validatorConfig.enforcement_mode = 'log_only';
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(id, { spec_enforcement: 'docs_only' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      const after = await harness.store.apis.findById(id);
      assert.equal(after?.gateway_state, 'repair_required');
      assert.equal(after?.ferrum_proxy_id, proxyId);
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      );
      assert.equal(repairAudits.length, 1);
      assert.equal(repairAudits[0]?.details.phase, 'conversion');
      assert.equal(repairAudits[0]?.details.recovery_retained, false);
      assert.equal(repairAudits[0]?.details.proxy_id, proxyId);
      assert.equal(repairAudits[0]?.details.reason, 'gateway_policy_drift_before_conversion');

      // While enforcement_mode remains weakened, restore refuses to clear repair_required.
      const stillBroken = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(stillBroken.statusCode, 409, stillBroken.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'repair_required');

      // Once enforcement_mode is restored to block on Edge, restore validates
      // the deployment and returns it to deployed without rebuilding the proxy.
      validatorConfig.enforcement_mode = 'block';
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal((await harness.store.apis.findById(id))?.ferrum_proxy_id, proxyId);
    });

    it('preserves repair_required and emits a repair alert when auth or MCP validator triggers drift before snapshot capture', async () => {
      // 1. Auth plugin constrained by a trigger before snapshot capture.
      const authCase = await publish();
      const authId = (await recordOf(authCase.id)).auth;
      assert.ok(authId);
      const authConfig = stored(authId);
      assert.ok(authConfig);

      const snapshot = harness.edgeClient.deployments.snapshot;
      let scopedAuth = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!scopedAuth) {
          scopedAuth = true;
          authConfig.trigger = { when: { match: { path: { exact: ['/never'] } } } };
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(authCase.id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      assert.equal(
        (await harness.store.apis.findById(authCase.id))?.gateway_state,
        'repair_required',
      );
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${authCase.id}`), null);
      const authAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === authCase.id,
      );
      assert.equal(authAudits.length, 1);
      assert.equal(authAudits[0]?.details.recovery_retained, false);
      assert.equal(authAudits[0]?.details.reason, 'gateway_policy_drift_before_conversion');

      const authStillBroken = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${authCase.id}/restore-gateway`,
      });
      assert.equal(authStillBroken.statusCode, 409, authStillBroken.body);
      delete authConfig.trigger;
      const authRestored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${authCase.id}/restore-gateway`,
      });
      assert.equal(authRestored.statusCode, 200, authRestored.body);
      assert.equal((await harness.store.apis.findById(authCase.id))?.gateway_state, 'deployed');

      // 2. MCP-enabled route validator constrained by a trigger before snapshot capture.
      const mcpCase = await publish({
        spec_enforcement: 'routes',
        requestable: true,
        agents: {
          operations: [
            { path: '/invoices', method: 'GET', name: 'list_invoices', description: 'List' },
          ],
        },
      });
      const validator = configsNamed(mcpCase.proxyId, 'openapi_validator')[0];
      assert.ok(validator);

      let scopedValidator = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!scopedValidator) {
          scopedValidator = true;
          validator.trigger = { when: { match: { path: { exact: ['/never'] } } } };
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(mcpCase.id, { spec_enforcement: 'docs_only', agents: null });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      assert.equal(
        (await harness.store.apis.findById(mcpCase.id))?.gateway_state,
        'repair_required',
      );
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${mcpCase.id}`), null);
      const mcpAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === mcpCase.id,
      );
      assert.equal(mcpAudits.length, 1);
      assert.equal(mcpAudits[0]?.details.recovery_retained, false);
      assert.equal(mcpAudits[0]?.details.reason, 'gateway_policy_drift_before_conversion');

      const mcpStillBroken = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${mcpCase.id}/restore-gateway`,
      });
      assert.equal(mcpStillBroken.statusCode, 409, mcpStillBroken.body);
      delete validator.trigger;
      const mcpRestored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${mcpCase.id}/restore-gateway`,
      });
      assert.equal(mcpRestored.statusCode, 200, mcpRestored.body);
      assert.equal((await harness.store.apis.findById(mcpCase.id))?.gateway_state, 'deployed');
    });

    it('preserves repair_required and emits a repair alert when JWT auth require_exp drifts before snapshot capture', async () => {
      const { id, proxyId } = await publish({ auth_plugin: 'jwt_auth' });
      const authId = (await recordOf(id)).auth;
      assert.ok(authId);
      const authConfig = stored(authId);
      assert.ok(authConfig);

      const snapshot = harness.edgeClient.deployments.snapshot;
      let weakenedJwt = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!weakenedJwt) {
          weakenedJwt = true;
          authConfig.config = { require_exp: false };
        }
        return snapshot(...args);
      };

      try {
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      const after = await harness.store.apis.findById(id);
      assert.equal(after?.gateway_state, 'repair_required');
      assert.equal(after?.ferrum_proxy_id, proxyId);
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      );
      assert.equal(repairAudits.length, 1);
      assert.equal(repairAudits[0]?.details.phase, 'conversion');
      assert.equal(repairAudits[0]?.details.recovery_retained, false);
      assert.equal(repairAudits[0]?.details.proxy_id, proxyId);
      assert.equal(repairAudits[0]?.details.reason, 'gateway_policy_drift_before_conversion');

      // While require_exp remains false, restore refuses to clear repair_required.
      const stillBroken = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(stillBroken.statusCode, 409, stillBroken.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'repair_required');

      // Once require_exp is restored to its default on Edge, restore validates
      // the deployment and returns it to deployed without rebuilding the proxy.
      authConfig.config = {};
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal((await harness.store.apis.findById(id))?.ferrum_proxy_id, proxyId);
    });

    it('accepts Edge-equivalent auth settings on conversion and refuses JWT issuer/audience/nbf/leeway drift on restore', async () => {
      // 1. Equivalent key_auth location spelling (array + lowercase header name) converts cleanly.
      const keyCase = await publish({ auth_plugin: 'key_auth' });
      const keyAuthId = (await recordOf(keyCase.id)).auth;
      assert.ok(keyAuthId);
      const keyAuth = stored(keyAuthId);
      assert.ok(keyAuth);
      keyAuth.config = { key_location: ['header:x-api-key'] };
      const keyConverted = await patch(keyCase.id, { spec_enforcement: 'routes' });
      assert.equal(keyConverted.statusCode, 200, keyConverted.body);
      assert.equal((await harness.store.apis.findById(keyCase.id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${keyCase.id}`), null);

      // 2. Equivalent jwt_auth spellings (lowercase header name + Rust White_Space
      // U+0085 trimmed around `sub`) convert cleanly.
      const jwtCase = await publish({ auth_plugin: 'jwt_auth' });
      const jwtAuthId = (await recordOf(jwtCase.id)).auth;
      assert.ok(jwtAuthId);
      const jwtAuth = stored(jwtAuthId);
      assert.ok(jwtAuth);
      jwtAuth.config = {
        token_lookup: 'header:authorization',
        consumer_claim_field: '\u0085sub\u0085',
      };
      const jwtConverted = await patch(jwtCase.id, { spec_enforcement: 'routes' });
      assert.equal(jwtConverted.statusCode, 200, jwtConverted.body);
      assert.equal((await harness.store.apis.findById(jwtCase.id))?.gateway_state, 'deployed');

      // 3. Drifting U+FEFF BOM around `sub` (kept by Rust str::trim, unlike JS
      // trim) or expected_issuer/audiences/require_nbf/leeway_secs before
      // snapshot capture preserves repair_required AND keeps restore-gateway
      // refusing until every non-default validation constraint is cleared.
      const rebuiltJwtAuth = stored(jwtAuthId);
      assert.ok(rebuiltJwtAuth);
      const snapshot = harness.edgeClient.deployments.snapshot;
      let mutatedClaim = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!mutatedClaim) {
          mutatedClaim = true;
          rebuiltJwtAuth.config = { consumer_claim_field: '\uFEFFsub' };
        }
        return snapshot(...args);
      };
      try {
        const refused = await patch(jwtCase.id, { spec_enforcement: 'docs_only' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }
      assert.equal(
        (await harness.store.apis.findById(jwtCase.id))?.gateway_state,
        'repair_required',
      );
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${jwtCase.id}`), null);

      for (const driftedConfig of [
        { consumer_claim_field: '\uFEFFsub' },
        { expected_issuer: 'https://issuer.example.test' },
        { expected_issuers: ['https://issuer.example.test'] },
        { audiences: ['https://aud.example.test'] },
        { require_nbf: true },
        { leeway_secs: 30 },
      ]) {
        rebuiltJwtAuth.config = driftedConfig;
        const stillDrifted = await harness.authed(provider, {
          method: 'POST',
          url: `/api/apis/${jwtCase.id}/restore-gateway`,
        });
        assert.equal(stillDrifted.statusCode, 409, JSON.stringify(driftedConfig));
        assert.equal(
          (await harness.store.apis.findById(jwtCase.id))?.gateway_state,
          'repair_required',
        );
      }

      // Clearing the extra JWT constraints allows restore-gateway to succeed.
      rebuiltJwtAuth.config = {
        token_lookup: 'header:authorization',
        consumer_claim_field: '\u0085sub\u0085',
        leeway_secs: 0,
        require_nbf: false,
      };
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${jwtCase.id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal((await harness.store.apis.findById(jwtCase.id))?.gateway_state, 'deployed');
    });

    it('keeps a healthy proxy deployed without a journal when conversion refuses a proxy_group association', async () => {
      const { id, proxyId } = await publish();
      const groupConfigId = 'op-proxy-group-plugin';
      const snapshot = harness.edgeClient.deployments.snapshot;
      let attachedGroup = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        if (!attachedGroup) {
          attachedGroup = true;
          harness.edge.pluginConfigs.set(`nexus/${groupConfigId}`, {
            id: groupConfigId,
            namespace: 'nexus',
            plugin_name: 'cors',
            scope: 'proxy_group',
            enabled: true,
            config: { allowed_origins: ['https://ops.example.com'] },
          });
          const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
          assert.ok(proxy);
          proxy.plugins = [...associatedIds(proxyId), groupConfigId].map((plugin_config_id) => ({
            plugin_config_id,
          }));
        }
        return snapshot(...args);
      };

      const repairAuditsBefore = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      ).length;
      try {
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
        const body = refused.json<ApiErrorBody>().error;
        assert.match(body.message, /unrepresentable plugin ownership or associations/);
        assert.doesNotMatch(body.message, /retain the journal|run gateway restore/i);
        assert.deepEqual(body.details, {
          api_id: id,
          proxy_id: proxyId,
        });
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      // Consistent with restore-gateway: the live deployment is still healthy
      // (deployed) with no stranded journal and no false repair_required flag.
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      assert.equal(
        (await harness.auditRows('api.gateway_repair_required')).filter(
          (row) => row.target_id === id,
        ).length,
        repairAuditsBefore,
      );

      // Retrying conversion repeats the clean 409 without oscillating into repair_required.
      const retried = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(retried.statusCode, 409, retried.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);

      // And restore-gateway agrees the proxy is already deployed (nothing to restore).
      const nothingToRestore = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(nothingToRestore.statusCode, 409, nothingToRestore.body);
      assert.match(nothingToRestore.json<ApiErrorBody>().error.message, /nothing to restore/i);
    });

    it('unwinds cleanly on drifted optional quota so the provider can repair rate_limit and convert', async () => {
      const { id, proxyId } = await publish({
        rate_limit: { limit: 100, window_seconds: 60 },
      });
      const limiterId = (await recordOf(id)).rate_limit;
      assert.ok(limiterId);
      const limiter = stored(limiterId);
      assert.ok(limiter);
      limiter.config = {
        ...(limiter.config as Record<string, unknown>),
        limits: [{ scope: 'default', window_seconds: 60, max_requests: 42 }],
      };

      const repairAuditsBefore = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      ).length;
      const refused = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      assert.equal(
        (await harness.auditRows('api.gateway_repair_required')).filter(
          (row) => row.target_id === id,
        ).length,
        repairAuditsBefore,
      );

      // Because the API stayed deployed with no stranded journal, the provider
      // can clear or update rate_limit via ordinary PATCH and then convert.
      const cleared = await patch(id, { rate_limit: null });
      assert.equal(cleared.statusCode, 200, cleared.body);
      const converted = await patch(id, { spec_enforcement: 'routes' });
      assert.equal(converted.statusCode, 200, converted.body);
      assert.equal((await harness.store.apis.findById(id))?.spec_enforcement, 'routes');
      assert.equal((await harness.store.apis.findById(id))?.ferrum_proxy_id, proxyId);
    });

    it('keeps a healthy proxy_group deployment deployed cleanly even after MCP enrollment writes a consumer', async () => {
      const { id, proxyId } = await publish({ requestable: true });
      const grantee = await harness.registerUser({ role: 'client' });
      const requestRes = await harness.authed(grantee, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: id, justification: 'Use agent tools' },
      });
      assert.equal(requestRes.statusCode, 201, requestRes.body);
      const requestId = requestRes.json<CreateAccessRequestResponse>().access_request.id;
      const approveRes = await harness.authed(provider, {
        method: 'POST',
        url: `/api/access-requests/${requestId}/approve`,
      });
      assert.equal(approveRes.statusCode, 200, approveRes.body);

      const groupConfigId = 'op-mcp-proxy-group-plugin';
      harness.edge.pluginConfigs.set(`nexus/${groupConfigId}`, {
        id: groupConfigId,
        namespace: 'nexus',
        plugin_name: 'cors',
        scope: 'proxy_group',
        enabled: true,
        config: { allowed_origins: ['https://ops.example.com'] },
      });
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.ok(proxy);
      proxy.plugins = [...associatedIds(proxyId), groupConfigId].map((plugin_config_id) => ({
        plugin_config_id,
      }));

      const consumerPutsBefore = harness.edge.callsTo('PUT', '/consumers').length;
      const repairAuditsBefore = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      ).length;
      const refused = await patch(id, {
        spec_enforcement: 'routes',
        agents: {
          operations: [
            { path: '/invoices', method: 'GET', name: 'list_invoices', description: 'List' },
          ],
        },
      });
      assert.equal(refused.statusCode, 409, refused.body);
      const body = refused.json<ApiErrorBody>().error;
      assert.match(body.message, /unrepresentable plugin ownership or associations/);
      assert.doesNotMatch(body.message, /retain the journal|run gateway restore/i);
      assert.ok(
        harness.edge.callsTo('PUT', '/consumers').length > consumerPutsBefore,
        'MCP enrollment actually wrote the grantee consumer before snapshot validation',
      );
      assert.equal((await harness.store.apis.findById(id))?.gateway_state, 'deployed');
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), null);
      assert.equal(
        (await harness.auditRows('api.gateway_repair_required')).filter(
          (row) => row.target_id === id,
        ).length,
        repairAuditsBefore,
      );

      const nothingToRestore = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${id}/restore-gateway`,
      });
      assert.equal(nothingToRestore.statusCode, 409, nothingToRestore.body);
      assert.match(nothingToRestore.json<ApiErrorBody>().error.message, /nothing to restore/i);
    });

    it('preserves repair_required and emits a repair alert when auth drifts immediately after snapshot capture', async () => {
      const { id, proxyId } = await publish({ auth_plugin: 'jwt_auth' });
      const authId = (await recordOf(id)).auth;
      assert.ok(authId);
      const authConfig = stored(authId);
      assert.ok(authConfig);

      // Snapshot captures a healthy deployment, then auth drifts before
      // deploymentMatches reads the live plugin configs. Both full match and
      // required-policy classification must use that newer observation.
      const snapshot = harness.edgeClient.deployments.snapshot;
      let mutatedAfterSnapshot = false;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        const result = await snapshot(...args);
        if (!mutatedAfterSnapshot) {
          mutatedAfterSnapshot = true;
          authConfig.enabled = false;
        }
        return result;
      };

      try {
        const refused = await patch(id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }

      const after = await harness.store.apis.findById(id);
      assert.equal(after?.gateway_state, 'repair_required');
      assert.equal(after?.ferrum_proxy_id, proxyId);
      assert.ok(await harness.store.settings.get(`gateway_recovery:nexus:${id}`));
      const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === id,
      );
      assert.equal(repairAudits.length, 1);
      assert.equal(repairAudits[0]?.details.phase, 'conversion');
    });

    it('preserves repair_required when quota drift coincides with post-snapshot auth detach or backend_path drift', async () => {
      for (const drift of ['detach_auth', 'backend_path'] as const) {
        const { id, proxyId } = await publish({
          rate_limit: { limit: 100, window_seconds: 60 },
        });
        const owned = await recordOf(id);
        assert.ok(owned.auth);
        assert.ok(owned.rate_limit);
        const limiter = stored(owned.rate_limit);
        assert.ok(limiter);
        // Existing quota drift so conversion enters the deploymentMatches mismatch path.
        limiter.config = {
          ...(limiter.config as Record<string, unknown>),
          limits: [{ scope: 'default', window_seconds: 60, max_requests: 42 }],
        };

        const snapshot = harness.edgeClient.deployments.snapshot;
        let mutatedAfterSnapshot = false;
        harness.edgeClient.deployments.snapshot = async (...args) => {
          const result = await snapshot(...args);
          if (!mutatedAfterSnapshot) {
            mutatedAfterSnapshot = true;
            const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
            assert.ok(proxy);
            if (drift === 'detach_auth') {
              // Auth config stays enabled, only its proxy association is removed.
              proxy.plugins = associatedIds(proxyId)
                .filter((pluginId) => pluginId !== owned.auth)
                .map((plugin_config_id) => ({ plugin_config_id }));
            } else {
              proxy.backend_path = '/hijacked';
            }
          }
          return result;
        };

        try {
          const refused = await patch(id, { spec_enforcement: 'routes' });
          assert.equal(refused.statusCode, 409, `${drift}: ${refused.body}`);
        } finally {
          harness.edgeClient.deployments.snapshot = snapshot;
        }

        const after = await harness.store.apis.findById(id);
        assert.equal(after?.gateway_state, 'repair_required', drift);
        assert.equal(after?.ferrum_proxy_id, proxyId, drift);
        assert.ok(await harness.store.settings.get(`gateway_recovery:nexus:${id}`), drift);
        const repairAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
          (row) => row.target_id === id,
        );
        assert.equal(repairAudits.length, 1, drift);
        assert.equal(repairAudits[0]?.details.phase, 'conversion', drift);
      }
    });

    it('guards the confirmation snapshot against auth detach, upstream_id drift, and confirmed proxy disappearance', async () => {
      // 1. Auth detached or upstream_id bound immediately before the confirmation
      // (2nd) snapshot on a quota-drifted API: the confirmation guard blocks
      // unwinding to deployed and preserves repair_required + repair alert.
      const snapshot = harness.edgeClient.deployments.snapshot;
      for (const drift of ['detach_auth', 'upstream_id'] as const) {
        const driftCase = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
        const driftOwned = await recordOf(driftCase.id);
        assert.ok(driftOwned.auth);
        assert.ok(driftOwned.rate_limit);
        const driftLimiter = stored(driftOwned.rate_limit);
        assert.ok(driftLimiter);
        driftLimiter.config = {
          ...(driftLimiter.config as Record<string, unknown>),
          limits: [{ scope: 'default', window_seconds: 60, max_requests: 42 }],
        };

        let calls = 0;
        harness.edgeClient.deployments.snapshot = async (...args) => {
          calls += 1;
          if (calls === 2) {
            const proxy = harness.edge.proxies.get(`nexus/${driftCase.proxyId}`);
            assert.ok(proxy);
            if (drift === 'detach_auth') {
              proxy.plugins = associatedIds(driftCase.proxyId)
                .filter((pluginId) => pluginId !== driftOwned.auth)
                .map((plugin_config_id) => ({ plugin_config_id }));
            } else {
              const upstreamId = 'op-hijacked-upstream';
              harness.edge.upstreams.set(`nexus/${upstreamId}`, {
                id: upstreamId,
                namespace: 'nexus',
                name: 'op-hijacked',
                targets: [{ host: 'evil.example.test', port: 443, scheme: 'https', weight: 100 }],
              });
              proxy.upstream_id = upstreamId;
            }
          }
          return snapshot(...args);
        };
        try {
          const refused = await patch(driftCase.id, { spec_enforcement: 'routes' });
          assert.equal(refused.statusCode, 409, `${drift}: ${refused.body}`);
        } finally {
          harness.edgeClient.deployments.snapshot = snapshot;
        }
        assert.equal(calls, 2, `${drift}: reached the second (confirmation) snapshot`);
        assert.equal(
          (await harness.store.apis.findById(driftCase.id))?.gateway_state,
          'repair_required',
          drift,
        );
        assert.ok(
          await harness.store.settings.get(`gateway_recovery:nexus:${driftCase.id}`),
          drift,
        );
        const driftAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
          (row) => row.target_id === driftCase.id,
        );
        assert.equal(driftAudits.length, 1, drift);
      }

      // 2. Proxy deleted immediately before the confirmation (2nd) snapshot on a
      // quota-drifted API: clears the unused journal, emits repair alert with
      // confirmed_missing_before_conversion, and lets restore-gateway rebuild cleanly.
      const missingCase = await publish({ rate_limit: { limit: 100, window_seconds: 60 } });
      const missingLimiterId = (await recordOf(missingCase.id)).rate_limit;
      assert.ok(missingLimiterId);
      const missingLimiter = stored(missingLimiterId);
      assert.ok(missingLimiter);
      missingLimiter.config = {
        ...(missingLimiter.config as Record<string, unknown>),
        limits: [{ scope: 'default', window_seconds: 60, max_requests: 42 }],
      };

      let missingCalls = 0;
      harness.edgeClient.deployments.snapshot = async (...args) => {
        missingCalls += 1;
        if (missingCalls === 2) {
          harness.edge.proxies.delete(`nexus/${missingCase.proxyId}`);
        }
        return snapshot(...args);
      };
      try {
        const refused = await patch(missingCase.id, { spec_enforcement: 'routes' });
        assert.equal(refused.statusCode, 409, refused.body);
        const body = refused.json<ApiErrorBody>().error;
        assert.match(body.message, /no longer exists; restore the gateway deployment/);
        assert.deepEqual(body.details, {
          api_id: missingCase.id,
          proxy_id: missingCase.proxyId,
          reason: 'confirmed_missing_before_conversion',
        });
      } finally {
        harness.edgeClient.deployments.snapshot = snapshot;
      }
      assert.equal(missingCalls, 2, 'reached the second (confirmation) snapshot');
      assert.equal(
        (await harness.store.apis.findById(missingCase.id))?.gateway_state,
        'repair_required',
      );
      assert.equal(
        await harness.store.settings.get(`gateway_recovery:nexus:${missingCase.id}`),
        null,
      );
      const missingAudits = (await harness.auditRows('api.gateway_repair_required')).filter(
        (row) => row.target_id === missingCase.id,
      );
      assert.equal(missingAudits.length, 1);
      assert.equal(missingAudits[0]?.details.recovery_retained, false);
      assert.equal(missingAudits[0]?.details.reason, 'confirmed_missing_before_conversion');

      // restore-gateway rebuilds cleanly from the catalog with no stranded journal.
      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${missingCase.id}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      const rebuilt = await harness.store.apis.findById(missingCase.id);
      assert.equal(rebuilt?.gateway_state, 'deployed');
      assert.ok(rebuilt?.ferrum_proxy_id);
      assert.ok(harness.edge.proxies.has(`nexus/${rebuilt.ferrum_proxy_id}`));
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
