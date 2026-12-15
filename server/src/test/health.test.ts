import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { ApiErrorBody, AppHealth, EdgeHealth } from '@ferrum-nexus/shared';

import { attestedControlPlanePolicy } from './edge-egress-attestation-fixtures.js';
import { publicEgressPolicy } from './mock-ferrum-edge.js';
import type { DataPlaneEgressAttestation } from '../ferrum-admin/egress-policy.js';
import type { NexusError } from '../lib/errors.js';
import { ADMIN_CREDENTIALS_REJECTED, NEXUS_VERSION, OPAQUE_ERROR } from '../routes/health.js';
import { buildTestApp, type TestApp, type TestSession } from './helpers.js';

const HEALTHCHECK_TIMEOUT = /HEALTHCHECK[^\n]*--timeout=(\d+)s/;
const NOT_EVERY_CONNECTED_DATA = /not every connected data plane attests public-only egress/;
const CONNECTED_TOO_RECENTLY = /connected too recently/;
const CONNECTED_IMPLAUSIBLE = /connected_at is implausible/;
const EXPECTED_DATA_PLANES_UNSET = /NEXUS_EXPECTED_DATA_PLANES is not set/;
const FEWER_DISTINCT_DATA_PLANES =
  /fewer distinct data planes \(node_id\) are connected to the control plane than NEXUS_EXPECTED_DATA_PLANES/;
const UNSUPPORTED_EGRESS_SCHEMA = /backend egress policy schema this portal does not read/;
const ADMIN_JWT_SECRET = /FERRUM_ADMIN_JWT_SECRET/;

describe('health probe deadline', () => {
  it('bounds a hung version lookup and preserves normal admin deadlines', async (t) => {
    const gateway = createHttpServer((request, response) => {
      if (request.url === '/backend-egress-policy') {
        response.setHeader('cache-control', 'no-store');
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(publicEgressPolicy()));
        return;
      }
      if (request.url !== '/health') return;
      void delay(700).then(() => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ status: 'ok', ready: true }));
      });
    });
    t.after(async () => {
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const address = gateway.address();
    assert.ok(address && typeof address !== 'string');
    const harness = await buildTestApp({
      env: {
        FERRUM_ADMIN_URL: `http://127.0.0.1:${address.port}`,
        FERRUM_ADMIN_TIMEOUT_MS: '60000',
        NEXUS_HEALTH_PROBE_TIMEOUT_MS: '1000',
      },
    });
    t.after(() => harness.close());
    const started = Date.now();
    const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
    const elapsed = Date.now() - started;
    assert.equal(response.statusCode, 200);
    assert.equal(response.json<AppHealth>().edge.status, 'ok');
    assert.equal(response.json<AppHealth>().edge.edge_version, null);
    assert.ok(elapsed < 1_500, `${elapsed} ms`);
    // A shorter probe deadline must not change the separate Admin API health call.
    assert.equal((await harness.edgeClient.probe(100)).reachable, false);
    assert.equal((await harness.edgeClient.health()).ready, true);
  });

  for (const adminTimeout of ['5000', '60000']) {
    it(`bounds a TCP black hole with a ${adminTimeout} ms admin timeout`, async (t) => {
      const sockets = new Set<Socket>();
      const gateway = createServer((socket) => {
        sockets.add(socket);
        socket.on('data', () => undefined);
        socket.on('close', () => sockets.delete(socket));
      });
      t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
      });
      await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
      const address = gateway.address();
      assert.ok(address && typeof address !== 'string');
      const harness = await buildTestApp({
        env: {
          FERRUM_ADMIN_URL: `http://127.0.0.1:${address.port}`,
          FERRUM_ADMIN_TIMEOUT_MS: adminTimeout,
        },
      });
      t.after(() => harness.close());
      const started = Date.now();
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      const elapsed = Date.now() - started;
      assert.equal(response.statusCode, 200);
      assert.equal(response.json<AppHealth>().status, 'degraded');
      assert.equal(response.json<AppHealth>().edge.status, 'down');
      assert.ok(elapsed >= harness.config.healthProbeTimeoutMs - 50);
      // Allow CI scheduling overhead; the old 5 s / 60 s deadline fails this bound.
      assert.ok(elapsed < harness.config.healthProbeTimeoutMs + 1_000, `${elapsed} ms`);
      const dockerfile = await readFile(
        new URL('../../../docker/Dockerfile', import.meta.url),
        'utf8',
      );
      const timeout = HEALTHCHECK_TIMEOUT.exec(dockerfile);
      assert.ok(timeout);
      assert.ok(5_000 < Number(timeout[1]) * 1_000, 'maximum probe budget needs headroom');
    });
  }
});

describe('database probe deadline', () => {
  // ferrum-nexus#816: a database that stops answering without closing its
  // connections used to hold `/api/health` open until the caller gave up.
  for (const cacheMs of ['0', '5000']) {
    it(
      `answers 503 at the probe deadline while the database hangs (cache ${cacheMs} ms)`,
      { timeout: 10_000 },
      async (t) => {
        const harness = await buildTestApp({
          env: { NEXUS_HEALTH_PROBE_TIMEOUT_MS: '200', NEXUS_HEALTH_CACHE_MS: cacheMs },
        });
        t.after(() => harness.close());
        const original = harness.store.healthCheck.bind(harness.store);
        let calls = 0;
        let answer: (() => void) | undefined;
        harness.store.healthCheck = () => {
          calls += 1;
          return new Promise((resolve) => {
            answer = () => resolve({ ok: true, latencyMs: 1, error: null });
          });
        };
        t.after(() => {
          harness.store.healthCheck = original;
          answer?.();
        });

        const started = Date.now();
        const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
        const elapsed = Date.now() - started;
        assert.equal(response.statusCode, 503, response.body);
        const body = response.json<AppHealth>();
        assert.equal(body.status, 'down');
        assert.equal(body.database.status, 'down');
        assert.equal(body.database.error, OPAQUE_ERROR, 'the timeout text stays in the log');
        assert.ok(elapsed >= 150, `${elapsed} ms`);
        assert.ok(elapsed < 2_000, `${elapsed} ms`);

        if (cacheMs === '0') {
          // Later and concurrent probes wait on the same unanswered query
          // instead of taking another pool connection each.
          const again = await Promise.all(
            [1, 2, 3].map(() => harness.app.inject({ method: 'GET', url: '/api/health' })),
          );
          for (const response of again) assert.equal(response.statusCode, 503, response.body);
          assert.equal(calls, 1, 'the hung query is not re-issued');

          // A query unanswered for a minute is given up on: one connection that
          // stalled for good cannot pin the verdict at `down`.
          const now = performance.now();
          t.mock.method(performance, 'now', () => now + 61_000);
          const later = await harness.app.inject({ method: 'GET', url: '/api/health' });
          assert.equal(later.statusCode, 503, later.body);
          assert.equal(calls, 2, 'a fresh query replaces the abandoned one');
          t.mock.restoreAll();

          // Once it answers, the next probe asks afresh and sees a healthy database.
          harness.store.healthCheck = original;
          answer?.();
          await delay(0);
          const recovered = await harness.app.inject({ method: 'GET', url: '/api/health' });
          assert.notEqual(recovered.statusCode, 503, recovered.body);
          assert.equal(recovered.json<AppHealth>().database.status, 'ok');
        }
      },
    );
  }

  it('keeps the deadline when the wall clock steps back', { timeout: 10_000 }, async (t) => {
    const harness = await buildTestApp({
      env: { NEXUS_HEALTH_PROBE_TIMEOUT_MS: '200', NEXUS_HEALTH_CACHE_MS: '0' },
    });
    t.after(() => harness.close());
    const original = harness.store.healthCheck.bind(harness.store);
    t.after(() => {
      harness.store.healthCheck = original;
    });
    harness.store.healthCheck = () => new Promise<never>(() => {});
    assert.equal((await harness.app.inject({ method: 'GET', url: '/api/health' })).statusCode, 503);
    // An NTP correction moves the wall clock 30 s back while the query hangs.
    const now = Date.now();
    t.mock.method(Date, 'now', () => now - 30_000);
    const started = performance.now();
    const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 503, response.body);
    assert.ok(performance.now() - started < 150, 'the overdue query is not given more time');
  });

  it(
    'never reads a database slower than the deadline as healthy',
    { timeout: 10_000 },
    async (t) => {
      const harness = await buildTestApp({
        env: { NEXUS_HEALTH_PROBE_TIMEOUT_MS: '200', NEXUS_HEALTH_CACHE_MS: '0' },
      });
      t.after(() => harness.close());
      const original = harness.store.healthCheck.bind(harness.store);
      t.after(() => {
        harness.store.healthCheck = original;
      });
      let calls = 0;
      // Every query answers, but only after 500 ms: well past the deadline.
      harness.store.healthCheck = async () => {
        calls += 1;
        await delay(500);
        return { ok: true, latencyMs: 500, error: null };
      };
      const probe = async (): Promise<[number, number]> => {
        const started = Date.now();
        const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
        return [response.statusCode, Date.now() - started];
      };

      assert.equal((await probe())[0], 503);
      // A probe that joins the overdue query fails at once rather than giving
      // it a fresh deadline it might meet.
      const [joined, joinedMs] = await probe();
      assert.equal(joined, 503);
      assert.ok(joinedMs < 150, `${joinedMs} ms`);
      assert.equal(calls, 1);
      // Its late answer is not taken as healthy either, nor is the next query's.
      await delay(400);
      for (let index = 0; index < 2; index += 1) assert.equal((await probe())[0], 503);
    },
  );
});

describe('health endpoints', () => {
  let harness: TestApp;
  /** The first account registered on an empty portal is the super_admin. */
  let admin: TestSession;

  before(async () => {
    harness = await buildTestApp();
    admin = await harness.registerUser();
  });

  after(async () => {
    await harness.close();
  });

  it('reports ok when the database and the gateway are both up', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 200);

    const body = response.json<AppHealth>();
    assert.equal(body.status, 'ok');
    assert.equal(body.database.status, 'ok');
    assert.equal(body.database.driver, null, 'the driver is admin-only detail');
    assert.equal(body.database.error, null);
    assert.equal(body.edge.status, 'ok');
    assert.equal(body.edge.namespace, null, 'the namespace is admin-only detail');
    assert.equal(body.edge.namespace_routing.configured, null);
    assert.equal(body.edge.ready, true);
    assert.equal(body.edge.mode, null, 'gateway mode is admin-only detail');
    assert.equal(body.edge.admin_writes_enabled, null, 'admin-only detail');
    assert.equal(body.edge.edge_version, null, 'Ferrum Edge exposes no version endpoint');
    assert.equal(body.edge.public_egress_guaranteed, null, 'egress posture is admin-only detail');
    assert.equal('credentials' in body, false, 'no credential-maintenance block');
    assert.equal(body.version, null, 'the version is admin-only detail');
    assert.equal(body.uptime_seconds, null, 'uptime is admin-only detail');
    assert.ok(Date.parse(body.checked_at) > 0);
  });

  it('shows an administrator the deployment detail it withholds (#583)', async () => {
    const response = await harness.authed(admin, { method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 200);
    const body = response.json<AppHealth>();
    // The version is `server/package.json`'s, not a literal to bump by hand (#679).
    const manifest = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    assert.equal(NEXUS_VERSION, manifest.version);
    assert.equal(body.version, manifest.version);
    assert.ok(body.uptime_seconds !== null && body.uptime_seconds >= 0);
    assert.equal(body.database.driver, 'sqlite');
    assert.equal(body.edge.namespace, 'nexus');
    assert.equal(body.edge.namespace_routing.configured, 'nexus');

    const edgeOnly = await harness.authed(admin, { method: 'GET', url: '/api/health/edge' });
    assert.equal(edgeOnly.json<EdgeHealth>().namespace, 'nexus');
  });

  it('withholds the namespace from an anonymous /api/health/edge too', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(response.statusCode, 200);
    const body = response.json<EdgeHealth>();
    assert.equal(body.status, 'ok');
    assert.equal(body.namespace, null);
    assert.equal(body.namespace_routing.configured, null);
    assert.equal(body.edge_version, null);
  });

  it('needs no authentication', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 200);
  });

  it('reports only a coarse policy reason publicly and a bounded admin diagnostic', async (t) => {
    const portal = await buildTestApp();
    t.after(() => portal.close());
    const operator = await portal.registerUser();
    portal.edge.setBackendEgressPolicy({
      ...publicEgressPolicy(),
      secret_unknown_field: 'policy-secret-canary',
    });
    const anonymous = await portal.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(anonymous.statusCode, 200);
    assert.equal(anonymous.json<EdgeHealth>().status, 'degraded');
    // Anonymous callers learn only that the gateway is degraded, not why.
    assert.equal(anonymous.json<EdgeHealth>().reason, 'unspecified');
    assert.equal(anonymous.json<EdgeHealth>().public_egress_guaranteed, null);
    assert.equal(anonymous.json<EdgeHealth>().error, null);
    const detailed = await portal.authed(operator, { method: 'GET', url: '/api/health/edge' });
    assert.equal(detailed.statusCode, 200);
    assert.equal(detailed.json<EdgeHealth>().reason, 'backend_egress_unverified');
    assert.equal(detailed.json<EdgeHealth>().public_egress_guaranteed, false);
    assert.equal(
      detailed.json<EdgeHealth>().error,
      'Required backend egress policy could not be verified; check the configured pairing',
    );
    assert.ok(!detailed.body.includes('policy-secret-canary'));
    assert.ok(!anonymous.body.includes('policy-secret-canary'));
  });

  it('reports a public-only gateway as guaranteed under the private opt-out too (#822)', async (t) => {
    // docs/operations.md: the guarantee is the gateway's; the opt-out neither
    // creates it nor hides it.
    const optedOut = await buildTestApp({ env: { NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'true' } });
    t.after(() => optedOut.close());
    const admin = await optedOut.registerUser();
    const health = await optedOut.authed(admin, { method: 'GET', url: '/api/health/edge' });
    assert.equal(health.json<EdgeHealth>().status, 'ok');
    assert.equal(health.json<EdgeHealth>().public_egress_guaranteed, true);
    assert.deepEqual(await optedOut.edgeClient.assertBackendEgress(), {
      egress_profile: 'public-guaranteed',
      enforcement_scope: 'local-data-plane',
    });
  });

  it('grants the public egress guarantee only to a local public-only data plane', async (t) => {
    // A public-mode control plane only admits configuration; remote data planes
    // serve the traffic. Schema 2 reports it as not guaranteed, and without
    // data-plane attestation (Edge v0.9.13) nothing else can prove it.
    const controlPlane: Record<string, unknown> = {
      ...publicEgressPolicy(),
      enforcement_scope: 'admission-only',
      public_only_guaranteed: false,
    };
    const strict = await buildTestApp();
    t.after(() => strict.close());
    const strictAdmin = await strict.registerUser();
    const edgeHealth = (portal: TestApp, session: TestSession) =>
      portal.authed(session, { method: 'GET', url: '/api/health/edge' });
    const local = await edgeHealth(strict, strictAdmin);
    assert.equal(local.json<EdgeHealth>().status, 'ok');
    assert.equal(local.json<EdgeHealth>().public_egress_guaranteed, true);
    assert.deepEqual(await strict.edgeClient.assertBackendEgress(), {
      egress_profile: 'public-guaranteed',
      enforcement_scope: 'local-data-plane',
    });
    // Without data-plane attestation the public profile reads that pairing as
    // not guaranteed: degraded, and every backend write is refused.
    strict.edge.setBackendEgressPolicy(controlPlane);
    const refused = await edgeHealth(strict, strictAdmin);
    assert.equal(refused.json<EdgeHealth>().status, 'degraded');
    assert.equal(refused.json<EdgeHealth>().reason, 'backend_egress_unverified');
    assert.equal(refused.json<EdgeHealth>().public_egress_guaranteed, false);
    await assert.rejects(strict.edgeClient.assertBackendEgress());

    // The private opt-out admits the pairing for writes under its own audited
    // profile without reporting it as public-only.
    const optedOut = await buildTestApp({ env: { NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'true' } });
    t.after(() => optedOut.close());
    const optedOutAdmin = await optedOut.registerUser();
    optedOut.edge.setBackendEgressPolicy(controlPlane);
    const admitted = await edgeHealth(optedOut, optedOutAdmin);
    assert.equal(admitted.json<EdgeHealth>().status, 'ok');
    assert.equal(admitted.json<EdgeHealth>().public_egress_guaranteed, false);
    assert.deepEqual(await optedOut.edgeClient.assertBackendEgress(), {
      egress_profile: 'private-upstreams-opt-in',
      enforcement_scope: 'admission-only',
    });
  });

  it('grants a control plane the guarantee only from full data-plane attestation', async (t) => {
    const portal = await buildTestApp({ env: { NEXUS_EXPECTED_DATA_PLANES: '2' } });
    t.after(() => portal.close());
    const admin = await portal.registerUser();
    const edgeHealth = () => portal.authed(admin, { method: 'GET', url: '/api/health/edge' });
    portal.edge.setBackendEgressPolicy(
      attestedControlPlanePolicy([{ mode: 'public' }, { mode: 'public' }]),
    );
    const attested = await edgeHealth();
    assert.equal(attested.json<EdgeHealth>().status, 'ok');
    assert.equal(attested.json<EdgeHealth>().reason, null);
    assert.equal(attested.json<EdgeHealth>().error, null);
    assert.equal(attested.json<EdgeHealth>().public_egress_guaranteed, true);
    for (const reports of [[], [{ mode: 'public' }, null]] as const) {
      portal.edge.setBackendEgressPolicy(attestedControlPlanePolicy([...reports]));
      const unproven = await edgeHealth();
      assert.equal(unproven.json<EdgeHealth>().status, 'degraded');
      assert.equal(unproven.json<EdgeHealth>().reason, 'backend_egress_unverified');
      assert.equal(unproven.json<EdgeHealth>().public_egress_guaranteed, false);
      assert.match(unproven.json<EdgeHealth>().error ?? '', NOT_EVERY_CONNECTED_DATA);
    }
  });

  it('withholds the guarantee while a restarted data plane may count twice', async (t) => {
    const portal = await buildTestApp({ env: { NEXUS_EXPECTED_DATA_PLANES: '2' } });
    t.after(() => portal.close());
    const admin = await portal.registerUser();
    // One data plane's stale stream, and its restarted process under a new node_id.
    const restart = attestedControlPlanePolicy([{ mode: 'public' }, { mode: 'public' }]);
    const attestation = restart.data_plane_attestation as DataPlaneEgressAttestation;
    attestation.data_planes[1]!.connected_at = new Date().toISOString();
    portal.edge.setBackendEgressPolicy(restart);
    const response = await portal.authed(admin, { method: 'GET', url: '/api/health/edge' });
    const health = response.json<EdgeHealth>();
    assert.equal(health.status, 'degraded');
    assert.equal(health.reason, 'backend_egress_unverified');
    assert.equal(health.public_egress_guaranteed, false);
    assert.match(health.error ?? '', CONNECTED_TOO_RECENTLY);
    await assert.rejects(portal.edgeClient.assertBackendEgress(), CONNECTED_TOO_RECENTLY);
  });

  it('reads stream age against the control plane Date header, and waits without one', async (t) => {
    const fleet = attestedControlPlanePolicy([{ mode: 'public' }, { mode: 'public' }]);
    const cases: [string | null, RegExp][] = [
      // The gateway's clock an hour behind: streams ten minutes old are in its future.
      [new Date(Date.now() - 3_600_000).toUTCString(), CONNECTED_IMPLAUSIBLE],
      // Without a Date, only this process's own sightings can settle a data plane.
      [null, CONNECTED_TOO_RECENTLY],
    ];
    for (const [date, why] of cases) {
      const portal = await buildTestApp({ env: { NEXUS_EXPECTED_DATA_PLANES: '2' } });
      t.after(() => portal.close());
      const admin = await portal.registerUser();
      portal.edge.setBackendEgressPolicy(fleet);
      portal.edge.setBackendEgressPolicyDate(date);
      const response = await portal.authed(admin, { method: 'GET', url: '/api/health/edge' });
      const health = response.json<EdgeHealth>();
      assert.equal(health.status, 'degraded', String(date));
      assert.equal(health.reason, 'backend_egress_unverified', String(date));
      assert.equal(health.public_egress_guaranteed, false, String(date));
      assert.match(health.error ?? '', why, String(date));
      await assert.rejects(portal.edgeClient.assertBackendEgress(), why);
    }
  });

  it('tells an admin why the expected data-plane count withholds the guarantee', async (t) => {
    const fleet = attestedControlPlanePolicy([{ mode: 'public' }, { mode: 'public' }]);
    const cases: [string | undefined, RegExp | null][] = [
      [undefined, EXPECTED_DATA_PLANES_UNSET],
      ['3', FEWER_DISTINCT_DATA_PLANES],
      ['2', null],
      ['1', null],
    ];
    for (const [expected, why] of cases) {
      const portal = await buildTestApp({
        env: expected === undefined ? {} : { NEXUS_EXPECTED_DATA_PLANES: expected },
      });
      t.after(() => portal.close());
      const admin = await portal.registerUser();
      portal.edge.setBackendEgressPolicy(fleet);
      const response = await portal.authed(admin, { method: 'GET', url: '/api/health/edge' });
      const health = response.json<EdgeHealth>();
      assert.equal(health.public_egress_guaranteed, why === null, String(expected));
      if (why === null) {
        assert.equal(health.status, 'ok', String(expected));
        assert.equal(health.error, null, String(expected));
        await portal.edgeClient.assertBackendEgress();
        continue;
      }
      assert.equal(health.status, 'degraded', String(expected));
      assert.equal(health.reason, 'backend_egress_unverified', String(expected));
      assert.match(health.error ?? '', why, String(expected));
      await assert.rejects(portal.edgeClient.assertBackendEgress(), why);
      // Anonymous callers still learn nothing about the topology.
      const anonymous = await portal.app.inject({ method: 'GET', url: '/api/health/edge' });
      assert.equal(anonymous.json<EdgeHealth>().reason, 'unspecified');
      assert.equal(anonymous.json<EdgeHealth>().error, null);
    }
  });

  it('names rejected admin credentials, not the egress pairing, to admins (#841)', async (t) => {
    // Nexus and the gateway disagree on FERRUM_ADMIN_JWT_SECRET. Like Edge
    // v1.1.0, the gateway still answers `/health` (its minimal tier) and
    // refuses every Admin API call with 401, the egress-policy read included.
    const gateway = createHttpServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/health') {
        response.end(JSON.stringify({ status: 'ok', ready: true }));
        return;
      }
      response.statusCode = 401;
      response.end(JSON.stringify({ error: 'Invalid token signature' }));
    });
    t.after(async () => {
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const address = gateway.address();
    assert.ok(address && typeof address !== 'string');
    const portal = await buildTestApp({
      env: { FERRUM_ADMIN_URL: `http://127.0.0.1:${address.port}` },
    });
    t.after(() => portal.close());
    const operator = await portal.registerUser();
    const detailed = await portal.authed(operator, { method: 'GET', url: '/api/health/edge' });
    assert.equal(detailed.statusCode, 200, detailed.body);
    const health = detailed.json<EdgeHealth>();
    assert.equal(health.status, 'degraded');
    assert.equal(health.error, ADMIN_CREDENTIALS_REJECTED);
    assert.match(health.error ?? '', ADMIN_JWT_SECRET);
    const anonymous = await portal.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(anonymous.json<EdgeHealth>().reason, 'unspecified');
    assert.equal(anonymous.json<EdgeHealth>().error, null);
  });

  it('names an unsupported policy schema to admins and keeps refusing writes', async (t) => {
    const portal = await buildTestApp({
      env: { NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'true' },
    });
    t.after(() => portal.close());
    const operator = await portal.registerUser();
    // Edge v0.9.12 and earlier publish schema 1, whose guarantee meant less.
    portal.edge.setBackendEgressPolicy({ ...publicEgressPolicy(), schema_version: 1 });
    // The opt-out does not reach past an unreadable policy.
    await assert.rejects(portal.edgeClient.assertBackendEgress(), (error: NexusError) => {
      assert.equal(error.code, 'EDGE_PROTOCOL_ERROR');
      assert.equal(
        (error.details as { reason?: string }).reason,
        'unsupported_egress_policy_schema',
      );
      return true;
    });
    const detailed = await portal.authed(operator, { method: 'GET', url: '/api/health/edge' });
    assert.equal(detailed.json<EdgeHealth>().status, 'degraded');
    assert.equal(detailed.json<EdgeHealth>().reason, 'backend_egress_unverified');
    assert.match(detailed.json<EdgeHealth>().error ?? '', UNSUPPORTED_EGRESS_SCHEMA);
    const anonymous = await portal.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(anonymous.json<EdgeHealth>().reason, 'unspecified');
    assert.equal(anonymous.json<EdgeHealth>().error, null);
  });

  it('reports the gateway on its own endpoint', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(response.statusCode, 200);
    const body = response.json<EdgeHealth>();
    assert.equal(body.status, 'ok');
    assert.equal(body.error, null);
  });

  it('degrades — but does not fail — when the gateway is unreachable', async () => {
    await harness.edge.stop();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(
        response.statusCode,
        200,
        'an unreachable gateway must not 5xx the portal probe',
      );

      const body = response.json<AppHealth>();
      assert.equal(body.status, 'degraded');
      assert.equal(body.database.status, 'ok');
      assert.equal(body.edge.status, 'down');
      assert.equal(
        body.edge.error,
        OPAQUE_ERROR,
        'an anonymous caller is told the gateway is down, not where it lives',
      );

      const edgeOnly = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
      assert.equal(edgeOnly.statusCode, 200);
      assert.equal(edgeOnly.json<EdgeHealth>().status, 'down');
    } finally {
      await harness.edge.start();
    }
  });

  it('gives an admin the real gateway diagnostic', async () => {
    await harness.edge.stop();
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { cookie: admin.cookieHeader },
      });
      const body = response.json<AppHealth>();
      assert.equal(body.edge.status, 'down');
      assert.notEqual(
        body.edge.error,
        OPAQUE_ERROR,
        'an operator still needs the underlying probe failure',
      );
      assert.ok(body.edge.error);
    } finally {
      await harness.edge.start();
    }
  });

  it('reports a gateway that answered 503 as not_ready, not down', async () => {
    // Edge serves the *whole* health payload with a 503 while it is starting,
    // draining or unavailable. That is a reachable gateway, and treating it as
    // unreachable hid a recovering gateway behind a connectivity diagnostic.
    harness.edge.setHealth({
      status: 'starting',
      ready: false,
      mode: 'database',
      admin_writes_enabled: false,
    });
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(response.statusCode, 200, 'an unready gateway must not 5xx the portal probe');

      const body = response.json<AppHealth>();
      assert.equal(body.status, 'degraded');
      assert.equal(body.edge.status, 'not_ready');
      assert.equal(body.edge.ready, false);
      assert.equal(body.edge.mode, null);
      assert.equal(body.edge.admin_writes_enabled, null);
      assert.equal(body.edge.error, null, 'a 503 health payload is not a probe failure');

      const detailed = await harness.authed(admin, { method: 'GET', url: '/api/health' });
      assert.equal(detailed.statusCode, 200);
      assert.equal(detailed.json<AppHealth>().edge.mode, 'database');
      assert.equal(detailed.json<AppHealth>().edge.admin_writes_enabled, false);

      const edgeOnly = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
      assert.equal(edgeOnly.statusCode, 200);
      assert.equal(edgeOnly.json<EdgeHealth>().status, 'not_ready');
    } finally {
      harness.edge.setHealth({
        status: 'ok',
        ready: true,
        mode: 'database',
        admin_writes_enabled: true,
        database: { status: 'connected', type: 'sqlite' },
      });
    }
  });

  it('answers 503 when the database is down, and 200 while only the gateway is', async () => {
    const original = harness.store.healthCheck.bind(harness.store);
    harness.store.healthCheck = async () => ({ ok: false, latencyMs: 3, error: 'db is gone' });
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(
        response.statusCode,
        503,
        'container and load-balancer probes key on the status code, not the body',
      );
      assert.equal(response.json<AppHealth>().status, 'down');
    } finally {
      harness.store.healthCheck = original;
    }

    // A gateway outage alone must keep the portal in rotation.
    await harness.edge.stop();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json<AppHealth>().status, 'degraded');
    } finally {
      await harness.edge.start();
    }
  });

  it('never echoes the driver’s message to an anonymous caller', async () => {
    const original = harness.store.healthCheck.bind(harness.store);
    // What a real driver hands back, host and role name included.
    const leaky =
      'connect ECONNREFUSED 10.0.3.14:5432 — password authentication failed for user "nexus_app"';
    harness.store.healthCheck = async () => ({ ok: false, latencyMs: 4, error: leaky });

    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(response.statusCode, 503, 'a dead database fails the probe');

      const body = response.json<AppHealth>();
      assert.equal(body.status, 'down');
      assert.equal(body.database.status, 'down');
      assert.equal(body.database.error, 'unreachable');

      for (const secret of ['10.0.3.14', '5432', 'nexus_app', 'ECONNREFUSED', 'password']) {
        assert.ok(
          !response.body.includes(secret),
          `the public probe leaked ${secret}: ${response.body}`,
        );
      }
    } finally {
      harness.store.healthCheck = original;
    }
  });

  it('reports the gateway error when Edge answers with a failure', async () => {
    harness.edge.queueFailure(503, { error: 'database unavailable' }, '/health');
    const response = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json<EdgeHealth>().status, 'down');
  });
});

describe('health probe caching', () => {
  // GHSA-wqg6-cqxx-p952: both routes are unauthenticated, and every request
  // used to mint a fresh database query and a signed Admin API call. The cache
  // plus the shared in-flight promise is what bounds that to one probe per
  // window however hard the endpoint is hit.

  /** Edge health probes the mock actually served. */
  function edgeProbes(harness: TestApp): number {
    return harness.edge.callsTo('GET', '/health').length;
  }

  it('collapses 50 concurrent /api/health/edge requests into one gateway probe', async () => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '5000' } });
    try {
      harness.edge.reset();
      const responses = await Promise.all(
        Array.from({ length: 50 }, () =>
          harness.app.inject({ method: 'GET', url: '/api/health/edge' }),
        ),
      );
      for (const response of responses) {
        assert.equal(response.statusCode, 200);
        assert.equal(response.json<EdgeHealth>().status, 'ok');
      }
      assert.equal(edgeProbes(harness), 1, 'concurrent callers must share one probe');
      assert.equal(harness.edge.callsTo('GET', '/backend-egress-policy').length, 1);
    } finally {
      await harness.close();
    }
  });

  it('never uses a cached healthy policy to authorize a backend mutation', async (t) => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '5000' } });
    t.after(() => harness.close());
    const first = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(first.json<EdgeHealth>().status, 'ok');
    harness.edge.setBackendEgressPolicy(null);
    const cached = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
    assert.equal(cached.json<EdgeHealth>().status, 'ok', 'observation remains cached');
    await assert.rejects(
      harness.edgeClient.proxies.create({
        listen_path: '/nexus/stale-health',
        backend_host: 'example.test',
        backend_port: 80,
      }),
    );
    assert.equal(harness.edge.proxies.size, 0);
    assert.equal(harness.edge.callsTo('GET', '/backend-egress-policy').length, 2);
  });

  it('collapses a burst of /api/health the same way', async () => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '5000' } });
    try {
      harness.edge.reset();
      const responses = await Promise.all(
        Array.from({ length: 50 }, () => harness.app.inject({ method: 'GET', url: '/api/health' })),
      );
      for (const response of responses) assert.equal(response.statusCode, 200);
      assert.equal(edgeProbes(harness), 1, 'the root endpoint probes the gateway once too');

      // And a later sequential request inside the window adds nothing.
      await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(edgeProbes(harness), 1, 'a request inside the TTL is served from the cache');
    } finally {
      await harness.close();
    }
  });

  it('probes again once the TTL has passed', async () => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '80' } });
    try {
      harness.edge.reset();
      const first = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(edgeProbes(harness), 1);
      const checkedAt = first.json<AppHealth>().checked_at;

      await delay(120);
      const second = await harness.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(edgeProbes(harness), 2, 'the cache expires');
      assert.notEqual(
        second.json<AppHealth>().checked_at,
        checkedAt,
        'checked_at reports when the probe ran, not when the request arrived',
      );
    } finally {
      await harness.close();
    }
  });

  it('probes on every request when the cache is disabled', async () => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '0' } });
    try {
      harness.edge.reset();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
      }
      assert.equal(edgeProbes(harness), 3, 'NEXUS_HEALTH_CACHE_MS=0 keeps the old behaviour');
    } finally {
      await harness.close();
    }
  });

  it('keeps the admin-only detail rules on a cached probe', async () => {
    const harness = await buildTestApp({ env: { NEXUS_HEALTH_CACHE_MS: '5000' } });
    try {
      const admin = await harness.registerUser({ email: 'health-admin@example.test' });
      harness.edge.setHealth({
        status: 'starting',
        ready: false,
        mode: 'database',
        admin_writes_enabled: false,
      });
      harness.edge.reset();

      // The admin goes first, so the anonymous caller is answered from a cache
      // entry that was filled while an admin was looking at it.
      const detailed = await harness.authed(admin, { method: 'GET', url: '/api/health/edge' });
      assert.equal(detailed.json<EdgeHealth>().mode, 'database');

      const anonymous = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
      assert.equal(edgeProbes(harness), 1, 'both callers shared the probe');
      assert.equal(anonymous.json<EdgeHealth>().mode, null, 'the rendering is still per caller');
      assert.equal(anonymous.json<EdgeHealth>().admin_writes_enabled, null);
      assert.equal(anonymous.json<EdgeHealth>().status, 'not_ready');
    } finally {
      await harness.close();
    }
  });
});

describe('health rate limiting', () => {
  let harness: TestApp;

  before(async () => {
    // The limiter is forced off under NEXUS_ENV=test, so this app runs as a
    // development one with it explicitly on.
    harness = await buildTestApp({
      env: {
        NEXUS_ENV: 'development',
        NEXUS_RATE_LIMIT_ENABLED: 'true',
        NEXUS_HEALTH_CACHE_MS: '5000',
        NEXUS_LOG_LEVEL: 'silent',
      },
      deps: { startOutboxWorker: false },
    });
  });

  after(async () => {
    await harness.close();
  });

  it('answers 429 RATE_LIMITED once a client exceeds the health budget', async () => {
    const statuses: number[] = [];
    let limited: string | null = null;
    for (let attempt = 0; attempt < 130; attempt += 1) {
      const response = await harness.app.inject({ method: 'GET', url: '/api/health/edge' });
      statuses.push(response.statusCode);
      if (response.statusCode === 429 && limited === null) limited = response.body;
    }

    assert.equal(
      statuses.filter((status) => status === 200).length,
      120,
      `the limit is 120/minute: ${statuses.filter((status) => status === 200).length} passed`,
    );
    assert.ok(limited, 'the limiter must engage');
    assert.equal((JSON.parse(limited) as ApiErrorBody).error.code, 'RATE_LIMITED');
  });
});
