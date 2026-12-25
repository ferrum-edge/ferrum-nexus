import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import type { EdgeConfig } from '../config/index.js';
import { createMockFerrumEdge, type MockFerrumEdge } from '../test/mock-ferrum-edge.js';
import {
  createFerrumAdminClient,
  METRICS_CACHE_TTL_MS,
  METRICS_RESPONSE_MAX_BYTES,
  silentEdgeLogger,
  type EdgeLogger,
  type FerrumAdminClient,
} from './client.js';

const NO_REQUEST_METRICS_API = /no request metrics for this API/;
const NO_REQUEST_METRICS = /no request metrics/;
const REACHED = /reached/;
const DID_NOT_ALLOW_PORTAL = /did not allow this portal/;
const FERRUM_VERSION_OR_NAMESPACE_HINT = /FERRUM_|v0\.9|namespace-scoped/;
const NAMESPACE_SCOPED_ADMIN_TOKEN = /namespace-scoped admin token/;
const METRICS_TOKEN_MENTION = /FERRUM_METRICS_BEARER_TOKEN/;
const METRICS_TOKEN_MUST_EQUAL = /FERRUM_METRICS_BEARER_TOKEN must equal/;
const FLEET_READ_SECRET_MENTION = /FERRUM_ADMIN_FLEET_READ_JWT_SECRET/;

const SECRET = 'ferrum-admin-metrics-test-secret-0123456789';

let edge: MockFerrumEdge;
let client: FerrumAdminClient;

function configFor(url: string, overrides: Partial<EdgeConfig> = {}): EdgeConfig {
  return {
    adminUrl: url,
    jwtSecret: SECRET,
    jwtTtlSeconds: 60,
    jwtIssuer: 'ferrum-edge',
    jwtAudience: undefined,
    namespace: 'nexus',
    gatewayPublicUrl: undefined,
    rateLimit: { syncMode: 'local', redisUrl: undefined, redisTls: false },
    caFile: undefined,
    allowInsecureHttp: false,
    timeoutMs: 2_000,
    maxCredentialsPerType: 2,
    ...overrides,
  };
}

/**
 * A fresh client per test, because the metrics reads are memoised globally for
 * ten seconds and every test would otherwise inherit the previous one's cache.
 * The caching behaviour itself is asserted explicitly further down.
 */
function freshClient(): FerrumAdminClient {
  return createFerrumAdminClient(configFor(edge.url));
}

interface LoggedLine {
  fields: Record<string, unknown>;
  message: string;
}

/** An {@link EdgeLogger} that keeps its warnings and errors: what an operator sees. */
function recordingLogger(): EdgeLogger & { warnings: LoggedLine[]; errors: LoggedLine[] } {
  const warnings: LoggedLine[] = [];
  const errors: LoggedLine[] = [];
  return {
    warnings,
    errors,
    debug: () => undefined,
    warn: (fields, message) => warnings.push({ fields, message: message ?? '' }),
    error: (fields, message) => errors.push({ fields, message: message ?? '' }),
  };
}

/** The operator hint logged for a failed read of `path`. */
function hintFor(log: { warnings: LoggedLine[] }, path: string): string {
  return String(log.warnings.find((line) => line.fields.path === path)?.fields.hint);
}

describe('ferrum admin metrics', () => {
  before(async () => {
    edge = createMockFerrumEdge({ jwtSecret: SECRET, issuer: 'ferrum-edge' });
    await edge.start();
    client = createFerrumAdminClient(configFor(edge.url));
  });

  after(async () => {
    await client.close();
    await edge.stop();
  });

  afterEach(() => {
    edge.reset();
  });

  beforeEach(async () => {
    await client.ensureMetricsConfig();
  });

  describe('scrapeProxy', () => {
    it('sums a proxy’s counters by method and status', async () => {
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 1_200 });
      edge.recordRequests('proxy-a', { method: 'POST', status: 201, count: 40 });
      edge.recordRequests('proxy-a', { method: 'GET', status: 429, count: 18 });
      // Accumulates, exactly as Edge's counters do.
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 300 });

      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, true);
      assert.equal(metrics.requests.total, 1_558);
      assert.deepEqual(metrics.requests.byMethod, { GET: 1_518, POST: 40 });
      assert.deepEqual(metrics.requests.byStatus, { '200': 1_500, '201': 40, '429': 18 });
    });

    it('ignores other proxies and other namespaces', async () => {
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 5 });
      edge.recordRequests('proxy-b', { method: 'GET', status: 200, count: 900 });
      // Same proxy id, a different tenant on the same gateway.
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 700 }, 'other-tenant');

      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.requests.total, 5);
      assert.deepEqual(metrics.requests.byStatus, { '200': 5 });
    });

    it('reads the latency histogram as ascending cumulative buckets', async () => {
      edge.recordRequests('proxy-a', {
        method: 'GET',
        status: 200,
        count: 4,
        durations: [3, 20, 60, 4_000],
      });

      const { latency } = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(latency.count, 4);
      assert.equal(latency.sum, 4_083);
      assert.ok(latency.buckets.length > 1);
      // Sorted ascending, `+Inf` last, and monotonically non-decreasing.
      for (let index = 1; index < latency.buckets.length; index += 1) {
        const previous = latency.buckets[index - 1];
        const current = latency.buckets[index];
        assert.ok(current !== undefined && previous !== undefined);
        assert.ok(current.le > previous.le);
        assert.ok(current.count >= previous.count);
      }
      assert.equal(latency.buckets.at(-1)?.le, Number.POSITIVE_INFINITY);
      assert.equal(latency.buckets.at(-1)?.count, 4);
      assert.equal(latency.buckets.find((bucket) => bucket.le === 5)?.count, 1);
      assert.equal(latency.buckets.find((bucket) => bucket.le === 100)?.count, 3);
    });

    it('reports unavailable when only other proxies and unrelated families have samples', async () => {
      edge.recordRequests('proxy-b', { method: 'GET', status: 200, count: 3 });

      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, false);
      assert.match(metrics.reason ?? '', NO_REQUEST_METRICS_API);
      assert.equal(metrics.requests.total, 0);
      assert.deepEqual(metrics.latency.buckets, []);
    });

    it('distinguishes an explicit zero request series from missing measurements', async () => {
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 0 });
      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');
      assert.equal(metrics.available, true);
      assert.equal(metrics.requests.total, 0);
    });

    it('does not mistake headers and unrelated metrics for measured traffic', async () => {
      edge.pluginConfigs.clear();
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 96 });
      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');
      assert.equal(metrics.available, false);
      assert.match(metrics.reason ?? '', NO_REQUEST_METRICS);
    });

    it('ignores a matching proxy series in another namespace', async () => {
      edge.queueFailure(
        200,
        'ferrum_requests_total{proxy_id="proxy-a",namespace="other"} 42\n',
        '/metrics',
      );
      assert.equal((await freshClient().metrics.scrapeProxy('proxy-a')).available, false);
    });

    it('answers every proxy from one scrape, each with only its own series', async () => {
      edge.queueFailure(
        200,
        [
          'ferrum_other_total{proxy_id="proxy-a",namespace="nexus"} 9',
          'ferrum_requests_total{proxy_id="proxy-a",namespace="nexus",method="GET",status_code="200"} 5',
          'ferrum_requests_total{proxy_id="proxy-a",namespace="nexus",method="GET",status_code="200",error_class="x"} 2',
          'ferrum_requests_total{proxy_id="proxy-a",namespace="other",method="GET",status_code="200"} 700',
          'ferrum_requests_total{method="GET",status_code="200"} 900',
          'ferrum_requests_total{proxy_id="proxy-b",method="POST",status_code="500"} 3',
          'ferrum_request_duration_ms_bucket{proxy_id="proxy-a",namespace="nexus",le="+Inf"} 7',
          'ferrum_request_duration_ms_bucket{proxy_id="proxy-a",namespace="nexus",le="10"} 4',
          'ferrum_request_duration_ms_bucket{proxy_id="proxy-a",namespace="other",le="10"} 600',
          'ferrum_request_duration_ms_sum{proxy_id="proxy-a",namespace="nexus"} 80',
          'ferrum_request_duration_ms_count{proxy_id="proxy-a",namespace="nexus"} 7',
          'ferrum_request_duration_ms_count{proxy_id="proxy-c",namespace="nexus"} 4',
        ].join('\n'),
        '/metrics',
      );
      const { metrics } = freshClient();

      const a = await metrics.scrapeProxy('proxy-a');
      assert.deepEqual(a, {
        available: true,
        requests: { byMethod: { GET: 7 }, byStatus: { '200': 7 }, total: 7 },
        latency: {
          buckets: [
            { le: 10, count: 4 },
            { le: Number.POSITIVE_INFINITY, count: 7 },
          ],
          count: 7,
          sum: 80,
        },
      });
      // A series without a namespace label belongs to a single-namespace gateway.
      const b = await metrics.scrapeProxy('proxy-b');
      assert.deepEqual(b.requests, { byMethod: { POST: 3 }, byStatus: { '500': 3 }, total: 3 });
      // Latency alone, or nothing at all, is no request series: not unreadable data.
      for (const proxy of ['proxy-c', 'proxy-d']) {
        assert.equal((await metrics.scrapeProxy(proxy)).unavailableCode, 'no_series', proxy);
      }
      // A caller that changes its answer does not change the next one.
      a.requests.byStatus['200'] = 0;
      assert.equal((await metrics.scrapeProxy('proxy-a')).requests.byStatus['200'], 7);
      assert.equal(edge.callsTo('GET', '/metrics').length, 1);
    });

    it('serves the cached scrape until it expires, then the new one', async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { metrics } = freshClient();
      const total = async (): Promise<number> =>
        (await metrics.scrapeProxy('proxy-a')).requests.total;
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 1 });
      assert.equal(await total(), 1);
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 4 });
      t.mock.timers.tick(METRICS_CACHE_TTL_MS - 1);
      assert.equal(await total(), 1);
      t.mock.timers.tick(1);
      assert.equal(await total(), 5);
      assert.equal(edge.callsTo('GET', '/metrics').length, 2);
    });

    it('authenticates with the admin JWT like every other route', async () => {
      await freshClient().metrics.scrapeProxy('proxy-a');

      const [call] = edge.callsTo('GET', '/metrics');
      assert.equal(call?.claims?.role, 'admin');
    });

    it('returns an unavailable result when the gateway answers non-2xx', async () => {
      edge.queueFailure(503, { error: 'metrics disabled' }, '/metrics');

      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, false);
      assert.equal(metrics.requests.total, 0);
      assert.deepEqual(metrics.latency.buckets, []);
    });

    for (const status of [403, 404, 200]) {
      it(`logs the documented warning for a ${status} unusable scrape`, async () => {
        const log = recordingLogger();
        const logged = createFerrumAdminClient(configFor(edge.url), log);
        try {
          edge.queueFailure(status, '# TYPE ferrum_requests_total counter\n', '/metrics');
          assert.equal((await logged.metrics.scrapeProxy('proxy-a')).available, false);
          const messages = log.warnings.map((line) => line.message);
          assert.deepEqual(messages, ['Ferrum Edge request metrics could not be read']);
          assert.equal(log.warnings[0]?.fields.status, status);
          assert.equal(
            log.warnings[0]?.fields.detail,
            status === 200 ? 'no_parseable_samples' : null,
          );
        } finally {
          await logged.close();
        }
      });
    }

    it('returns an unavailable result when the gateway is unreachable', async () => {
      const offline = createFerrumAdminClient(configFor('http://127.0.0.1:1', { timeoutMs: 300 }));
      try {
        const metrics = await offline.metrics.scrapeProxy('proxy-a');
        assert.equal(metrics.available, false);
        assert.equal(metrics.requests.total, 0);
      } finally {
        await offline.close();
      }
    });

    it('coalesces concurrent scrapes and reuses the global result across proxies', async () => {
      edge.recordRequests('proxy-a', { method: 'GET', status: 200, count: 1 });
      const cached = freshClient();

      const [first, second] = await Promise.all([
        cached.metrics.scrapeProxy('proxy-a'),
        cached.metrics.scrapeProxy('proxy-a'),
      ]);

      assert.deepEqual(first, second);
      assert.equal(edge.callsTo('GET', '/metrics').length, 1);

      // Edge returns all proxies in one document, so another proxy reuses it.
      await cached.metrics.scrapeProxy('proxy-b');
      assert.equal(edge.callsTo('GET', '/metrics').length, 1);
    });

    it('rejects an oversized metrics response without buffering it indefinitely', async () => {
      // Sized off the constant, so raising the ceiling keeps this exercising
      // the bound rather than quietly becoming a test of a 2 MiB body that now
      // fits.
      edge.queueFailure(200, 'x'.repeat(METRICS_RESPONSE_MAX_BYTES + 1), '/metrics');

      const metrics = await freshClient().metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, false);
      // The gateway answered: an unusable body, not an unreachable gateway.
      assert.equal(metrics.unavailableCode, 'gateway_error');
      assert.doesNotMatch(metrics.reason ?? '', REACHED);
    });
  });

  describe('backendState', () => {
    it('returns the proxy’s circuit breaker and the gateway uptime', async () => {
      edge.setBackendState('proxy-a', { breaker: 'open' });
      edge.setBackendState('proxy-b', { breaker: 'closed' });

      const state = await freshClient().metrics.backendState('proxy-a');

      assert.equal(state.available, true);
      assert.equal(state.breakers.length, 1);
      assert.equal(state.breakers[0]?.state, 'open');
      assert.equal(state.breakers[0]?.proxy_id, 'proxy-a');
      assert.equal(state.uptimeSeconds, 3_600);
      assert.deepEqual(state.unhealthyTargets, []);
    });

    it('returns an unhealthy target with the time it started failing', async () => {
      edge.setBackendState('proxy-a', { breaker: 'closed', unhealthyTarget: '10.0.5.7:8080' });

      const state = await freshClient().metrics.backendState('proxy-a');

      assert.equal(state.unhealthyTargets.length, 1);
      assert.equal(state.unhealthyTargets[0]?.target, '10.0.5.7:8080');
      assert.equal(state.unhealthyTargets[0]?.type, 'passive');
      assert.equal(typeof state.unhealthyTargets[0]?.since_epoch_ms, 'number');
    });

    it('ignores another namespace’s entries for the same proxy id', async () => {
      edge.setBackendState('proxy-a', { breaker: 'open' }, 'other-tenant');

      const state = await freshClient().metrics.backendState('proxy-a');

      assert.equal(state.available, true);
      assert.deepEqual(state.breakers, []);
    });

    it('answers every proxy from one read, each with only its own entries', async () => {
      edge.queueFailure(
        200,
        {
          gateway: { uptime_seconds: 12 },
          circuit_breakers: [
            { proxy_id: 'proxy-a', namespace: 'nexus', target: 'one', state: 'closed' },
            { proxy_id: 'proxy-a', namespace: 'other', target: 'two', state: 'open' },
            { proxy_id: 'proxy-b', state: 'half_open' },
            { proxy_id: 'proxy-a', namespace: 'nexus', target: 'three', state: 'open' },
            { proxy_id: 'proxy-b' },
            null,
          ],
          health_check: {
            unhealthy_targets: [
              // Keyed by upstream only: not attributable to a proxy of that name.
              { upstream_id: 'proxy-a', namespace: 'nexus', target: '10.0.0.1:80' },
              { proxy_id: 'proxy-b', target: '10.0.0.2:80' },
              { proxy_id: 'proxy-b', namespace: 'other', target: '10.0.0.3:80' },
            ],
          },
        },
        '/admin/metrics',
      );
      const { metrics } = freshClient();

      const a = await metrics.backendState('proxy-a');
      assert.deepEqual(
        a.breakers.map((breaker) => breaker.target),
        ['one', 'three'],
      );
      assert.deepEqual(a.unhealthyTargets, []);
      assert.equal(a.uptimeSeconds, 12);
      a.breakers.length = 0;
      assert.equal((await metrics.backendState('proxy-a')).breakers.length, 2);

      const b = await metrics.backendState('proxy-b');
      assert.deepEqual(
        b.breakers.map((breaker) => breaker.state),
        ['half_open'],
      );
      assert.deepEqual(
        b.unhealthyTargets.map((target) => target.target),
        ['10.0.0.2:80'],
      );
      const none = await metrics.backendState('proxy-c');
      assert.deepEqual(none, {
        available: true,
        breakers: [],
        unhealthyTargets: [],
        uptimeSeconds: 12,
      });
      assert.equal(edge.callsTo('GET', '/admin/metrics').length, 1);
    });

    it('reports nothing rather than failing when the proxy has no breaker', async () => {
      const state = await freshClient().metrics.backendState('proxy-a');

      assert.equal(state.available, true);
      assert.deepEqual(state.breakers, []);
      assert.deepEqual(state.unhealthyTargets, []);
    });

    it('returns an unavailable result when the gateway errors', async () => {
      edge.queueFailure(500, { error: 'boom' }, '/admin/metrics');

      const state = await freshClient().metrics.backendState('proxy-a');

      assert.equal(state.available, false);
      assert.equal(state.uptimeSeconds, null);
    });

    it('returns an unavailable result when the gateway is unreachable', async () => {
      const offline = createFerrumAdminClient(configFor('http://127.0.0.1:1', { timeoutMs: 300 }));
      try {
        const state = await offline.metrics.backendState('proxy-a');
        assert.equal(state.available, false);
      } finally {
        await offline.close();
      }
    });

    it('coalesces concurrent reads and reuses the global result across proxies', async () => {
      edge.setBackendState('proxy-a', { breaker: 'closed' });
      const cached = freshClient();

      await Promise.all([
        cached.metrics.backendState('proxy-a'),
        cached.metrics.backendState('proxy-b'),
      ]);

      assert.equal(edge.callsTo('GET', '/admin/metrics').length, 1);
    });
  });
});

/**
 * Ferrum Edge v0.9.17 (ferrum-edge#6093) refuses an admin JWT carrying an `ns`
 * claim on every fleet-global route, `/metrics` and `/admin/metrics` among
 * them, and every token Nexus mints carries one. Each read has its own
 * optional credential; without it the refusal must read as unavailable with
 * its cause, never as zero traffic or "no circuit breakers".
 */
describe('ferrum admin metrics against a gateway that bounds ns-claim tokens', () => {
  const BEARER = 'ferrum-metrics-bearer-token-0123456789abcdef';
  const VIEWER = 'ferrum-admin-viewer-key-secret-0123456789abc';
  let bounded: MockFerrumEdge;

  function boundedClient(
    overrides: Partial<EdgeConfig> = {},
    logger: EdgeLogger = silentEdgeLogger,
  ): FerrumAdminClient {
    return createFerrumAdminClient(configFor(bounded.url, overrides), logger);
  }

  /** A provider reads the reason: no setting names, no gateway versions. */
  function assertGeneric(reason: string | undefined): void {
    assert.match(reason ?? '', DID_NOT_ALLOW_PORTAL);
    assert.doesNotMatch(reason ?? '', FERRUM_VERSION_OR_NAMESPACE_HINT);
  }

  before(async () => {
    bounded = createMockFerrumEdge({
      jwtSecret: SECRET,
      issuer: 'ferrum-edge',
      nsClaimBound: 'tenant',
      metricsBearerToken: BEARER,
      viewerSecret: VIEWER,
    });
    await bounded.start();
  });

  after(async () => {
    await bounded.stop();
  });

  beforeEach(async () => {
    bounded.reset();
    const setup = boundedClient();
    try {
      // A namespace-scoped write: the bound leaves it alone.
      await setup.ensureMetricsConfig();
    } finally {
      await setup.close();
    }
    bounded.recordRequests('proxy-a', { method: 'GET', status: 200, count: 7 });
    bounded.setBackendState('proxy-a', { breaker: 'open' });
  });

  it('says the scrape was refused, and why, when no metrics credential is configured', async () => {
    const log = recordingLogger();
    const client = boundedClient({}, log);
    try {
      const metrics = await client.metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, false);
      assert.equal(metrics.unavailableCode, 'refused');
      assertGeneric(metrics.reason);
      // The operator's detail goes to the log.
      assert.match(hintFor(log, '/metrics'), NAMESPACE_SCOPED_ADMIN_TOKEN);
      assert.match(hintFor(log, '/metrics'), METRICS_TOKEN_MENTION);
      assert.equal(metrics.requests.total, 0);
      const [call] = bounded.callsTo('GET', '/metrics');
      assert.equal(call?.claims?.ns, 'nexus');
    } finally {
      await client.close();
    }
  });

  it('scrapes with the gateway metrics bearer token instead of the admin JWT', async () => {
    const client = boundedClient({ metricsBearerToken: BEARER });
    try {
      const metrics = await client.metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, true);
      assert.equal(metrics.requests.total, 7);
      const calls = bounded.requests.filter((request) => request.path === '/metrics');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.credential, 'metrics_bearer');
      assert.equal(calls[0]?.claims, null, 'no admin JWT is sent alongside it');
    } finally {
      await client.close();
    }
  });

  it('names a metrics bearer token the gateway does not accept', async () => {
    const log = recordingLogger();
    const client = boundedClient({ metricsBearerToken: 'x'.repeat(48) }, log);
    try {
      const metrics = await client.metrics.scrapeProxy('proxy-a');

      assert.equal(metrics.available, false);
      assert.equal(metrics.unavailableCode, 'refused');
      assertGeneric(metrics.reason);
      assert.match(hintFor(log, '/metrics'), METRICS_TOKEN_MUST_EQUAL);
      assert.equal(log.warnings[0]?.fields.credential, 'metrics_bearer');
    } finally {
      await client.close();
    }
  });

  it('reads backend state as unavailable, not as no breakers, without a fleet key', async () => {
    const log = recordingLogger();
    const client = boundedClient({}, log);
    try {
      const state = await client.metrics.backendState('proxy-a');

      assert.equal(state.available, false);
      assertGeneric(state.reason);
      assert.match(hintFor(log, '/admin/metrics'), NAMESPACE_SCOPED_ADMIN_TOKEN);
      assert.deepEqual(state.breakers, []);
      assert.equal(state.uptimeSeconds, null);
    } finally {
      await client.close();
    }
  });

  it('reads backend state with a claim-less viewer token from the fleet-read key', async () => {
    const client = boundedClient({ fleetReadJwtSecret: VIEWER });
    try {
      const state = await client.metrics.backendState('proxy-a');

      assert.equal(state.available, true);
      assert.equal(state.breakers[0]?.state, 'open');
      const [call] = bounded.callsTo('GET', '/admin/metrics');
      assert.equal(call?.credential, 'viewer_key');
      assert.equal(call?.claims?.role, 'viewer');
      assert.equal(call?.claims?.ns, undefined, 'the fleet-read token carries no ns claim');
    } finally {
      await client.close();
    }
  });

  it('names a fleet-read key the gateway does not accept', async () => {
    const log = recordingLogger();
    const client = boundedClient({ fleetReadJwtSecret: 'y'.repeat(48) }, log);
    try {
      const state = await client.metrics.backendState('proxy-a');

      assert.equal(state.available, false);
      assertGeneric(state.reason);
      assert.match(hintFor(log, '/admin/metrics'), FLEET_READ_SECRET_MENTION);
    } finally {
      await client.close();
    }
  });

  it('logs a refused read once per change, not on every cache miss', async (t) => {
    const log = recordingLogger();
    const client = boundedClient({}, log);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      for (let read = 0; read < 3; read += 1) {
        await client.metrics.scrapeProxy('proxy-a');
        await client.metrics.backendState('proxy-a');
        t.mock.timers.tick(METRICS_CACHE_TTL_MS + 1);
      }

      const scrapes = bounded.requests.filter((request) => request.path === '/metrics');
      assert.equal(scrapes.length, 3, 'every read missed the cache');
      const logged = (path: string): number =>
        log.warnings.filter((line) => line.fields.path === path).length;
      assert.equal(logged('/metrics'), 1);
      assert.equal(logged('/admin/metrics'), 1);
      assert.deepEqual(log.errors, [], 'a refused read is not also logged as an error');
    } finally {
      await client.close();
    }
  });

  it('keeps every other call on the namespace-scoped admin token', async () => {
    const client = boundedClient({ metricsBearerToken: BEARER, fleetReadJwtSecret: VIEWER });
    try {
      // No `/version` on Edge; a bounded token gets `403` for the unknown path.
      assert.equal(await client.version(), null);
      // `GET /namespaces` is filtered to the claim; the registry write is allowed.
      await client.ensureNamespace();
      bounded.seedConsumer({ username: 'someone-else', namespace: 'other-tenant' });
      assert.deepEqual(await client.listNamespaces(), ['nexus']);
      for (const call of bounded.requests.filter(
        (request) => request.path === '/version' || request.path === '/namespaces',
      )) {
        assert.equal(call.claims?.ns, 'nexus');
        assert.equal(call.claims?.role, 'admin');
      }
    } finally {
      await client.close();
    }
  });
});
