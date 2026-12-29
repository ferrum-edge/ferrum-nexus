/**
 * Retargeting Ferrum Edge — detection, health degradation and repair.
 *
 * The scenario behind issue #235, reproduced end to end: a portal with an
 * account, a grant, a credential and a published API, pointed at a gateway
 * that no longer holds any of the objects it created. Wiping the mock
 * gateway's stored resources is exactly what a fresh Edge on a new
 * `FERRUM_ADMIN_URL` looks like from the portal's side — the Admin API answers
 * perfectly, and every id the database holds `404`s.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import {
  aclGroupForApi,
  consumerUsernameForUser,
  MAX_PAGE_SIZE,
  type AppHealth,
  type EdgeHealth,
  type GatewayReconciliationReport,
  type PublishApiResponse,
  type RepairGatewayReferencesResponse,
} from '@ferrum-nexus/shared';

import { AuditAction } from '../audit/service.js';
import { canonicalConsumerLockKey } from '../credentials/consumers.js';
import type { ConsumerRecord, UserRecord } from '../db/store.js';
import { buildTestApp, SAMPLE_SPEC_YAML, type TestApp, type TestSession } from './helpers.js';

const NO_ORPHANED_GATEWAY_CONSUMER = /no orphaned gateway consumer/;

describe('gateway reference reconciliation', () => {
  let harness: TestApp;
  let superAdmin: TestSession;
  let admin: TestSession;
  let provider: TestSession;
  let client: TestSession;
  let apiId: string;
  let proxyId: string;

  before(async () => {
    harness = await buildTestApp();

    superAdmin = await harness.registerUser({ email: 'recon-super@example.test' });
    assert.equal(superAdmin.user.role, 'super_admin');

    const promoted = await harness.registerUser({
      email: 'recon-admin@example.test',
      role: 'provider',
    });
    const patch = await harness.authed(superAdmin, {
      method: 'PATCH',
      url: `/api/users/${promoted.user.id}`,
      payload: { role: 'admin' },
    });
    assert.equal(patch.statusCode, 200, patch.body);
    admin = await harness.loginUser('recon-admin@example.test');
    assert.equal(admin.user.role, 'admin');

    provider = await harness.registerUser({
      email: 'recon-provider@example.test',
      role: 'provider',
    });
    client = await harness.registerUser({ email: 'recon-client@example.test', role: 'client' });

    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: 'Retarget Billing',
        slug: 'retarget-billing',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
    assert.equal(published.statusCode, 201, published.body);
    apiId = published.json<PublishApiResponse>().api.id;
    const storedApi = await harness.store.apis.findById(apiId);
    assert.ok(storedApi, 'the published API has a row');
    assert.ok(storedApi.ferrum_proxy_id, 'the published API has a gateway proxy');
    proxyId = storedApi.ferrum_proxy_id;

    // A grant and a credential, so the repair has both a group to replay and a
    // credential row it has to give up on.
    const requested = await harness.authed(client, {
      method: 'POST',
      url: '/api/access-requests',
      payload: { api_id: apiId, justification: 'Integration access' },
    });
    assert.equal(requested.statusCode, 201, requested.body);
    const requestId = requested.json<{ access_request: { id: string } }>().access_request.id;
    const approved = await harness.authed(provider, {
      method: 'POST',
      url: `/api/access-requests/${requestId}/approve`,
      payload: {},
    });
    assert.equal(approved.statusCode, 200, approved.body);

    const issued = await harness.authed(client, {
      method: 'POST',
      url: '/api/credentials',
      payload: { credential_type: 'keyauth' },
    });
    assert.equal(issued.statusCode, 201, issued.body);
  });

  after(async () => {
    await harness.close();
  });

  /** Throw away every gateway resource, as a fresh Edge on a new URL would. */
  function rebuildGateway(): void {
    harness.edge.consumers.clear();
    harness.edge.proxies.clear();
    harness.edge.pluginConfigs.clear();
    harness.edge.apiSpecs.clear();
  }

  it('reports every stored reference as live against the gateway it built them on', async () => {
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'ok');
    assert.equal(report.error, null);
    assert.ok(report.consumers.checked >= 1, 'at least the client consumer was checked');
    assert.equal(report.consumers.orphaned, 0);
    assert.equal(report.proxies.checked, 1);
    assert.equal(report.proxies.orphaned, 0);
    assert.ok(report.consumers.complete && report.proxies.complete);

    const health = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    const body = health.json<AppHealth>();
    assert.equal(body.status, 'ok');
    assert.equal(body.edge.reconciliation.status, 'ok');
  });

  it('classifies both reference kinds as orphaned once the gateway is rebuilt', async () => {
    rebuildGateway();
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'orphaned');
    assert.equal(report.error, null);
    assert.equal(report.consumers.orphaned, report.consumers.checked);
    assert.equal(report.proxies.orphaned, 1);
    assert.deepEqual(report.orphaned_proxies, [
      { api_id: apiId, slug: 'retarget-billing', ferrum_proxy_id: proxyId },
    ]);
    const orphanedClient = report.orphaned_consumers.find(
      (orphan) => orphan.user_id === client.user.id,
    );
    assert.ok(orphanedClient, 'the client account’s consumer is reported orphaned');
    assert.equal(orphanedClient.ferrum_username, consumerUsernameForUser(client.user.id));
  });

  it('degrades health, and shows the counts only to an administrator', async () => {
    // `GET /api/health` is public, so the anonymous rendering must carry the
    // verdict — a monitor needs it — and none of the sizing.
    const anonymous = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(anonymous.statusCode, 200, 'degraded never answers 503');
    const anonymousBody = anonymous.json<AppHealth>();
    assert.equal(anonymousBody.status, 'degraded');
    assert.equal(anonymousBody.edge.status, 'ok', 'the Admin API itself is perfectly reachable');
    assert.equal(anonymousBody.edge.reconciliation.status, 'orphaned');
    assert.equal(anonymousBody.edge.reconciliation.orphaned_consumers, null);
    assert.equal(anonymousBody.edge.reconciliation.orphaned_proxies, null);
    assert.equal(anonymousBody.edge.reconciliation.complete, null);
    assert.ok(anonymousBody.edge.reconciliation.checked_at);

    const privileged = await harness.authed(admin, { method: 'GET', url: '/api/health/edge' });
    assert.equal(privileged.statusCode, 200);
    const edgeBody = privileged.json<EdgeHealth>();
    assert.equal(edgeBody.reconciliation.status, 'orphaned');
    assert.equal(edgeBody.reconciliation.orphaned_proxies, 1);
    assert.ok((edgeBody.reconciliation.orphaned_consumers ?? 0) >= 1);
    assert.equal(edgeBody.reconciliation.complete, true);
  });

  it('refuses the reconcile and repair endpoints below super_admin', async () => {
    const scanned = await harness.authed(admin, {
      method: 'POST',
      url: '/api/admin/gateway/reconcile',
      payload: {},
    });
    assert.equal(scanned.statusCode, 403, scanned.body);

    const repaired = await harness.authed(admin, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { all: true },
    });
    assert.equal(repaired.statusCode, 403, repaired.body);

    const asProvider = await harness.authed(provider, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { all: true },
    });
    assert.equal(asProvider.statusCode, 403, asProvider.body);

    // And nothing was repaired on the way to those refusals.
    assert.equal(
      harness.edge.consumerByUsername(consumerUsernameForUser(client.user.id)),
      undefined,
    );
  });

  it('reports a gateway it cannot read as unknown rather than as orphans', async () => {
    harness.edge.queueFailure(500, { error: 'boom' }, '/consumers', 'GET');
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'unknown');
    assert.ok(report.error);
    assert.deepEqual(report.orphaned_consumers, []);
    assert.deepEqual(report.orphaned_proxies, []);

    // An unreadable gateway is not a reason to rebuild every identity. The
    // repair takes its own fresh pass, so this arms a second refusal for it.
    harness.edge.queueFailure(500, { error: 'boom' }, '/consumers', 'GET');
    const refused = await harness.authed(superAdmin, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { all: true },
    });
    assert.equal(refused.statusCode, 502, refused.body);
    harness.edge.clearInjections();
  });

  it('records an on-demand pass in the audit log', async () => {
    const response = await harness.authed(superAdmin, {
      method: 'POST',
      url: '/api/admin/gateway/reconcile',
      payload: {},
    });
    assert.equal(response.statusCode, 200, response.body);
    const report = response.json<GatewayReconciliationReport>();
    assert.equal(report.status, 'orphaned');

    const rows = await harness.auditRows(AuditAction.GATEWAY_RECONCILE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.actor_user_id, superAdmin.user.id);
    assert.equal(rows[0]?.target_id, harness.config.edge.namespace);
    assert.equal((rows[0]?.details as { orphaned_proxies: number }).orphaned_proxies, 1);
  });

  it('recreates the consumer under the same identity and replays its approved access', async () => {
    const stale = await harness.store.consumers.findByUserAndNamespace(
      client.user.id,
      harness.config.edge.namespace,
    );
    assert.ok(stale);
    const nameKey = canonicalConsumerLockKey(harness.config.edge.namespace, stale.ferrum_username);
    const serialize = harness.edgeClient.serializePerKey.bind(harness.edgeClient);
    let nameLockHeld = false;
    let staleIdLockNested = false;
    harness.edgeClient.serializePerKey = (key, work) =>
      serialize(key, async () => {
        if (key === nameKey) nameLockHeld = true;
        if (key === stale.ferrum_consumer_id && nameLockHeld) staleIdLockNested = true;
        try {
          return await work();
        } finally {
          if (key === nameKey) nameLockHeld = false;
        }
      });

    const response = await harness
      .authed(superAdmin, {
        method: 'POST',
        url: '/api/admin/gateway/repair',
        payload: { all: true, reason: 'Edge 0.9.4 rebuild' },
      })
      .finally(() => {
        harness.edgeClient.serializePerKey = serialize;
      });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(staleIdLockNested, 'repair holds the name lock while taking the stale-id lock');
    const body = response.json<RepairGatewayReferencesResponse>();

    const repaired = body.consumers.find((entry) => entry.user_id === client.user.id);
    assert.ok(repaired, 'the client account was repaired');
    assert.equal(repaired.error, null);
    assert.equal(repaired.restored_groups, 1);
    assert.equal(repaired.credentials_requiring_reissue, 1);

    // Same username, same `custom_id`, and the approval is live again.
    const username = consumerUsernameForUser(client.user.id);
    const remote = harness.edge.consumerByUsername(username);
    assert.ok(remote, 'the gateway holds the consumer again');
    assert.equal(remote.custom_id, client.user.id);
    assert.deepEqual(remote.acl_groups, [aclGroupForApi(apiId)]);

    // The portal points at what the gateway actually holds.
    const mapping = await harness.store.consumers.findByUserAndNamespace(
      client.user.id,
      harness.config.edge.namespace,
    );
    assert.equal(mapping?.ferrum_consumer_id, remote.id);

    // Nothing was minted: the credential the account held is revoked, not
    // replaced, because its plaintext was shown once and is unrecoverable.
    assert.equal(remote.credentials.keyauth?.length ?? 0, 0);
    const credentials = await harness.store.credentials.list({ user_id: client.user.id });
    assert.equal(credentials.total, 1);
    assert.equal(credentials.items[0]?.status, 'revoked');

    const audited = await harness.auditRows(AuditAction.GATEWAY_CONSUMER_REPAIR);
    const row = audited.find((entry) => entry.target_id === client.user.id);
    assert.ok(row);
    assert.equal(row.actor_user_id, superAdmin.user.id);
    const details = row.details as {
      reason: string;
      restored_groups: number;
      revoked_credentials: number;
    };
    assert.equal(details.reason, 'Edge 0.9.4 rebuild');
    assert.equal(details.restored_groups, 1);
    assert.equal(details.revoked_credentials, 1);
  });

  it('clears the dead proxy id and flags the API for restoration', async () => {
    const flagged = await harness.store.apis.findById(apiId);
    assert.equal(flagged?.ferrum_proxy_id, null, 'the dead proxy id is gone');
    assert.equal(flagged?.status, 'published', 'the catalog entry itself is untouched');
    assert.equal(
      flagged?.gateway_state,
      'repair_required',
      'clearing the reference does not erase the unresolved deployment condition',
    );

    const rows = await harness.auditRows(AuditAction.API_GATEWAY_REPAIR_REQUIRED);
    const row = rows.find((entry) => entry.target_id === apiId);
    assert.ok(row, 'the republish requirement is recorded on the existing repair action');
    const details = row.details as { phase: string; proxy_id: string };
    assert.equal(details.phase, 'orphaned_proxy');
    assert.equal(details.proxy_id, proxyId);

    // The provider is told, through the ordinary notification channel.
    const notifications = await harness.store.notifications.list({
      user_id: provider.user.id,
    });
    assert.ok(
      notifications.items.some((entry) => entry.title === 'Gateway deployment missing'),
      'the API owner is told the deployment is gone',
    );
  });

  it('keeps reporting the API whose deployment the repair did not rebuild', async () => {
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.consumers.orphaned, 0);
    assert.equal(report.proxies.orphaned, 0, 'a cleared proxy id is no longer a reference at all');
    // The point of issue #284: the repair cleared the reference the scan used
    // to find, and the API still has no deployment. A clean verdict here would
    // be the portal reporting health it cannot see.
    assert.equal(report.awaiting_restore, 1);
    assert.equal(report.status, 'orphaned');

    const health = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.json<AppHealth>().status, 'degraded');
  });

  it('refuses a repair that names neither a target nor `all`', async () => {
    const response = await harness.authed(superAdmin, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { reason: 'nothing in particular' },
    });
    assert.equal(response.statusCode, 400, response.body);
  });

  it('says so plainly when a named account has no orphaned consumer', async () => {
    const response = await harness.authed(superAdmin, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { user_ids: [client.user.id] },
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json<RepairGatewayReferencesResponse>();
    assert.equal(body.consumers.length, 1);
    assert.equal(body.consumers[0]?.ferrum_consumer_id, null);
    assert.match(body.consumers[0]?.error ?? '', NO_ORPHANED_GATEWAY_CONSUMER);
  });
});

describe('gateway reference scan bounds', () => {
  const SAMPLE = 2;
  let harness: TestApp;
  let owner: TestSession;
  /** Rows each reference read returned, in call order. */
  let referenceReads: number[];
  let catalogReads: number;

  before(async () => {
    harness = await buildTestApp({ env: { NEXUS_GATEWAY_RECONCILE_SAMPLE: String(SAMPLE) } });
    owner = await harness.registerUser({ email: 'recon-bounds@example.test' });

    const { apis } = harness.store;
    const listReferences = apis.listProxyReferences;
    apis.listProxyReferences = async (options) => {
      const rows = await listReferences(options);
      referenceReads.push(rows.length);
      return rows;
    };
    const list = apis.list;
    apis.list = (...args) => {
      catalogReads += 1;
      return list(...args);
    };
  });

  after(async () => {
    await harness.close();
  });

  beforeEach(() => {
    referenceReads = [];
    catalogReads = 0;
  });

  /** An API row whose proxy, when it names one, the gateway does not hold. */
  async function seed(slug: string, proxyId: string | null, second: number, namespace?: string) {
    return harness.store.apis.create({
      name: slug,
      slug,
      owner_user_id: owner.user.id,
      ferrum_proxy_id: proxyId,
      namespace: namespace ?? harness.config.edge.namespace,
      version: '1.0.0',
      spec_format: 'openapi',
      requestable: true,
      auth_plugin: 'key_auth',
      status: 'published',
      visibility: 'public',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    });
  }

  it('reads nothing for APIs without a reference in this namespace', async () => {
    for (let index = 0; index < 4; index += 1) {
      await seed(`bounds-cleared-${index}`, null, 30 + index);
      await seed(`bounds-other-${index}`, `other-proxy-${index}`, 40 + index, 'another-namespace');
    }
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'ok');
    assert.deepEqual(report.proxies, { checked: 0, orphaned: 0, complete: true });
    assert.deepEqual(referenceReads, [0], 'no unrelated row left the database');
    assert.equal(catalogReads, 0, 'the catalog itself is never paged');
  });

  it('is complete at exactly the sample, and says so when one more exists', async () => {
    const oldest = await seed('bounds-a', 'bounds-proxy-a', 1);
    const middle = await seed('bounds-b', 'bounds-proxy-b', 2);
    const atSample = await harness.services.reconciliation.scan();
    assert.deepEqual(atSample.proxies, { checked: 2, orphaned: 2, complete: true });
    assert.deepEqual(
      atSample.orphaned_proxies.map((orphan) => orphan.api_id),
      [middle.id, oldest.id],
      'newest first',
    );

    const newest = await seed('bounds-c', 'bounds-proxy-c', 3);
    referenceReads = [];
    const past = await harness.services.reconciliation.scan();
    assert.deepEqual(past.proxies, { checked: 2, orphaned: 2, complete: false });
    assert.deepEqual(past.orphaned_proxies, [
      { api_id: newest.id, slug: 'bounds-c', ferrum_proxy_id: 'bounds-proxy-c' },
      { api_id: middle.id, slug: 'bounds-b', ferrum_proxy_id: 'bounds-proxy-b' },
    ]);
    assert.deepEqual(referenceReads, [SAMPLE + 1], 'one row past the sample, and no more');
    assert.equal(catalogReads, 0);
  });

  it('discards the findings when a later probe fails', async () => {
    // Newer than every other row here, so these two are the whole sample: the
    // first is found orphaned before the second one's probe fails.
    await seed('bounds-fails', 'bounds-proxy-fails', 100);
    await seed('bounds-orphan', 'bounds-proxy-orphan', 101);
    harness.edge.queueFailure(500, { error: 'boom' }, '/proxies/bounds-proxy-fails', 'GET');
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'unknown');
    assert.deepEqual(report.proxies, { checked: 0, orphaned: 0, complete: false });
    assert.deepEqual(report.orphaned_proxies, []);
  });
});

describe('gateway repair scan', () => {
  const SAMPLE = 2;
  let harness: TestApp;
  let owner: TestSession;

  // A portal per test: each one seeds every reference it needs itself.
  beforeEach(async () => {
    harness = await buildTestApp({ env: { NEXUS_GATEWAY_RECONCILE_SAMPLE: String(SAMPLE) } });
    owner = await harness.registerUser({ email: 'recon-repair@example.test' });
  });

  afterEach(async () => {
    await harness.close();
  });

  const createdAt = (second: number): string =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

  /** An account whose stored consumer the gateway does not hold. */
  async function seedAccount(name: string, second: number): Promise<ConsumerRecord> {
    const user = await harness.store.users.create({
      email: `recon-repair-${name}@example.test`,
      password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
      display_name: name,
      role: 'client',
      status: 'active',
      email_verified: true,
    });
    return harness.store.consumers.create({
      user_id: user.id,
      namespace: harness.config.edge.namespace,
      ferrum_consumer_id: `repair-consumer-${name}`,
      ferrum_username: consumerUsernameForUser(user.id),
      created_at: createdAt(second),
    });
  }

  /** An API row whose proxy, when it names one, the gateway does not hold. */
  async function seedApi(slug: string, proxyId: string | null, second: number) {
    return harness.store.apis.create({
      name: slug,
      slug,
      owner_user_id: owner.user.id,
      ferrum_proxy_id: proxyId,
      namespace: harness.config.edge.namespace,
      version: '1.0.0',
      spec_format: 'openapi',
      requestable: true,
      auth_plugin: 'key_auth',
      status: 'published',
      visibility: 'public',
      created_at: createdAt(second),
    });
  }

  async function repairActor(): Promise<UserRecord> {
    const actor = await harness.store.users.findById(owner.user.id);
    assert.ok(actor);
    return actor;
  }

  it('refuses on an unreadable gateway while an API awaits its restore', async () => {
    const account = await seedAccount('unreadable', 1);
    const api = await seedApi('repair-awaiting', null, 1);
    await harness.store.apis.update(api.id, { gateway_state: 'repair_required' });

    // The flagged API keeps the verdict `orphaned`, so the refusal has to come
    // from the pass having failed, not from its status.
    harness.edge.queueFailure(500, { error: 'boom' }, '/consumers', 'GET');
    const report = await harness.services.reconciliation.scan();
    assert.equal(report.status, 'orphaned');
    assert.equal(report.awaiting_restore, 1);
    assert.ok(report.error);

    const targets = [{ all: true }, { user_ids: [account.user_id] }, { api_ids: [api.id] }];
    for (const payload of targets) {
      harness.edge.queueFailure(500, { error: 'boom' }, '/consumers', 'GET');
      const refused = await harness.authed(owner, {
        method: 'POST',
        url: '/api/admin/gateway/repair',
        payload,
      });
      assert.equal(refused.statusCode, 502, refused.body);
      assert.equal(
        refused.json<{ error: { code: string } }>().error.code,
        'EDGE_UNAVAILABLE',
        refused.body,
      );
    }
  });

  it('repairs references past the sample, named or not', async () => {
    const oldest = await seedAccount('oldest', 1);
    const middle = await seedAccount('middle', 2);
    const newest = await seedAccount('newest', 3);
    for (const second of [1, 2, 3]) await seedApi(`repair-${second}`, `proxy-${second}`, second);

    // Named: the account is older than everything a sampled pass looks at.
    const named = await harness.authed(owner, {
      method: 'POST',
      url: '/api/admin/gateway/repair',
      payload: { user_ids: [oldest.user_id] },
    });
    assert.equal(named.statusCode, 200, named.body);
    const namedBody = named.json<RepairGatewayReferencesResponse>();
    assert.deepEqual(namedBody.report.consumers, { checked: 3, orphaned: 3, complete: true });
    assert.deepEqual(
      namedBody.consumers.map((entry) => [entry.user_id, entry.error]),
      [[oldest.user_id, null]],
    );
    assert.ok(harness.edge.consumerByUsername(oldest.ferrum_username));

    // `all`, asked for while a sampled pass is running: the repair does not
    // settle for that pass, which never sees the oldest references.
    const actor = await repairActor();
    const [sampled, repaired] = await Promise.all([
      harness.services.reconciliation.scan(),
      harness.services.reconciliation.repair(actor, { all: true }),
    ]);
    assert.deepEqual(sampled.consumers, { checked: 2, orphaned: 2, complete: false });
    assert.deepEqual(sampled.proxies, { checked: 2, orphaned: 2, complete: false });
    assert.deepEqual(repaired.report.consumers, { checked: 3, orphaned: 2, complete: true });
    assert.deepEqual(repaired.report.proxies, { checked: 3, orphaned: 3, complete: true });
    assert.deepEqual(
      repaired.consumers.map((entry) => [entry.user_id, entry.error]),
      [
        [newest.user_id, null],
        [middle.user_id, null],
      ],
    );
    assert.equal(repaired.apis.length, 3);
    assert.ok(repaired.apis.every((entry) => entry.flagged && entry.error === null));

    // The other way round, the sampled request gets the repair's full pass.
    const [rerun, joined] = await Promise.all([
      harness.services.reconciliation.repair(actor, { all: true }),
      harness.services.reconciliation.scan(),
    ]);
    assert.equal(joined, rerun.report);
    assert.deepEqual(joined.consumers, { checked: 3, orphaned: 0, complete: true });
  });

  it('reaches the oldest consumer when a checked one is deleted during the walk', async () => {
    // One reference more than a page holds, so the oldest is alone on the next.
    const oldest = await seedAccount('oldest', 0);
    let newest = oldest;
    for (let index = 1; index <= MAX_PAGE_SIZE; index += 1) {
      newest = await seedAccount(`later-${index}`, index);
    }

    const { consumers } = harness.edgeClient;
    const get = consumers.get;
    let deleted = false;
    consumers.get = async (id, options) => {
      if (!deleted) {
        // The first page is read and its first row is being checked.
        deleted = true;
        assert.equal(id, newest.ferrum_consumer_id);
        assert.equal(await harness.store.consumers.delete(newest.id), true);
      }
      return get(id, options);
    };
    let result: RepairGatewayReferencesResponse;
    try {
      result = await harness.services.reconciliation.repair(await repairActor(), {
        userIds: [oldest.user_id],
      });
    } finally {
      consumers.get = get;
    }

    const total = MAX_PAGE_SIZE + 1;
    assert.deepEqual(result.report.consumers, { checked: total, orphaned: total, complete: true });
    assert.deepEqual(
      result.consumers.map((entry) => [entry.user_id, entry.error]),
      [[oldest.user_id, null]],
    );
  });
});
