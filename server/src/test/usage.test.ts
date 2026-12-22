import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { ApiErrorBody, ApiUsageResponse, PublishApiResponse } from '@ferrum-nexus/shared';

import { SAMPLE_SPEC_YAML, buildTestApp, type TestApp, type TestSession } from './helpers.js';
import { reconcileGateway } from '../ferrum-admin/reconcile.js';

const NO_TRAFFIC = /no traffic/i;
const NO_REQUEST_METRICS_API = /no request metrics for this API/;
const CIRCUIT_BREAKER_OPEN = /circuit breaker is open/i;
const UPSTREAM_TARGET = /10\.0\.5\.7:8080/;
const NO_CIRCUIT_BREAKER_CONFIGURED = /circuit breaking is off in this API's catalog settings/i;
const BREAKER_CONFIGURED_UNOBSERVED = /Circuit breaking is on in this API's catalog settings/;
const BREAKER_STATE_LATER = /when a request reaches the breaker/;
const COULD_NOT_REACHED = /could not be reached/;
const REQUEST_METRICS_UNAVAILABLE = /Request metrics are unavailable/;
const HTTP_503 = /HTTP 503/;
const HTTP_500 = /HTTP 500/;

function errorCode(body: string): string {
  return (JSON.parse(body) as ApiErrorBody).error.code;
}

describe('api usage', () => {
  let harness: TestApp;
  let founder: TestSession;
  let provider: TestSession;
  let otherProvider: TestSession;
  let client: TestSession;

  /** Publish an API as `provider` and return its Nexus id and Edge proxy id. */
  async function publishApi(
    slug: string,
    options: { circuitBreaker?: boolean } = {},
  ): Promise<{ apiId: string; proxyId: string }> {
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: 'Billing API',
        slug,
        version: '2.4.0',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
        ...(options.circuitBreaker === undefined
          ? {}
          : { circuit_breaker: options.circuitBreaker }),
      },
    });
    assert.equal(response.statusCode, 201);
    const body = response.json<PublishApiResponse>();
    assert.ok(body.api.ferrum_proxy_id, 'expected the publish to create a proxy');
    return { apiId: body.api.id, proxyId: body.api.ferrum_proxy_id };
  }

  async function usageFor(session: TestSession, apiId: string): Promise<ApiUsageResponse> {
    const response = await harness.authed(session, {
      method: 'GET',
      url: `/api/apis/${apiId}/usage`,
    });
    assert.equal(response.statusCode, 200);
    return response.json<ApiUsageResponse>();
  }

  beforeEach(async () => {
    harness = await buildTestApp();
    await reconcileGateway(harness.edgeClient, harness.services.audit, harness.app.log);
    founder = await harness.registerUser({ email: 'usage-founder@example.test' });
    provider = await harness.registerUser({
      email: 'usage-provider@example.test',
      role: 'provider',
    });
    otherProvider = await harness.registerUser({
      email: 'usage-other@example.test',
      role: 'provider',
    });
    client = await harness.registerUser({ email: 'usage-client@example.test', role: 'client' });
  });

  afterEach(async () => {
    await harness.close();
  });

  describe('counters', () => {
    it('gives the owner the gateway’s counts, classes and latency', async () => {
      const { apiId, proxyId } = await publishApi('usage-counts');

      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 1_200 });
      harness.edge.recordRequests(proxyId, { method: 'POST', status: 201, count: 40 });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 302, count: 1 });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 429, count: 18 });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 401, count: 5 });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 403, count: 2 });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 500, count: 7 });
      harness.edge.recordRequests(proxyId, {
        method: 'GET',
        status: 200,
        count: 0,
        durations: [2, 3, 4, 6, 7, 8, 9, 12, 15, 300],
      });
      harness.edge.setBackendState(proxyId, { breaker: 'closed' });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.available, true);
      assert.equal(usage.gateway_uptime_seconds, 3_600);
      assert.ok(Date.parse(usage.sampled_at) > 0);

      assert.equal(usage.requests.total, 1_273);
      assert.deepEqual(usage.requests.by_status_class, {
        '2xx': 1_240,
        '3xx': 1,
        '4xx': 25,
        '5xx': 7,
      });
      assert.equal(usage.requests.rate_limited, 18);
      assert.equal(usage.requests.unauthorized, 5);
      assert.equal(usage.requests.forbidden, 2);
      assert.deepEqual(usage.requests.by_method, { GET: 1_233, POST: 40 });
      assert.equal(usage.requests.by_status['200'], 1_200);

      // Interpolated inside the bucket the quantile lands in, exactly as
      // `histogram_quantile` does — see the fixed bucket ladder in the mock.
      assert.deepEqual(usage.latency_ms, { p50: 7.5, p95: 375, p99: 475 });

      assert.equal(usage.backend.status, 'healthy');
    });

    it('reports an explicit zero series as measured zero with no latency', async () => {
      const { apiId, proxyId } = await publishApi('usage-quiet');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 0 });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.available, true);
      assert.equal(usage.requests.total, 0);
      assert.equal(usage.latency_ms, null);
      assert.equal(usage.backend.status, 'unknown');
      assert.match(String(usage.backend.detail), NO_TRAFFIC);
    });

    it('reports missing plugin measurements as unavailable through the real scrape', async () => {
      const { apiId, proxyId } = await publishApi('usage-unmeasured');
      harness.edge.pluginConfigs.clear();
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 96 });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.available, false);
      assert.equal(usage.unavailable_code, 'no_series');
      assert.match(usage.unavailable_reason ?? '', NO_REQUEST_METRICS_API);
      assert.doesNotMatch(usage.backend.detail ?? '', NO_TRAFFIC);
    });

    it('does not count another API’s traffic', async () => {
      const mine = await publishApi('usage-mine');
      const theirs = await publishApi('usage-theirs');

      harness.edge.recordRequests(theirs.proxyId, { method: 'GET', status: 200, count: 5_000 });
      harness.edge.recordRequests(mine.proxyId, { method: 'GET', status: 200, count: 3 });

      const usage = await usageFor(provider, mine.apiId);

      assert.equal(usage.requests.total, 3);
    });
  });

  describe('backend state', () => {
    it('maps an open breaker to failing', async () => {
      const { apiId, proxyId } = await publishApi('usage-open');
      harness.edge.setBackendState(proxyId, { breaker: 'open' });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.backend.status, 'failing');
      assert.match(String(usage.backend.detail), CIRCUIT_BREAKER_OPEN);
      // Edge v1.2.0 names the backend a direct proxy's breaker guards.
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.ok(
        String(usage.backend.detail).includes(
          `for target ${String(proxy?.backend_host)}:${String(proxy?.backend_port)};`,
        ),
        String(usage.backend.detail),
      );
      // Only an ejected target carries a start time (provider guide, #813).
      assert.equal(usage.backend.since, undefined);
    });

    it('maps a half-open breaker to recovering', async () => {
      const { apiId, proxyId } = await publishApi('usage-half');
      harness.edge.setBackendState(proxyId, { breaker: 'half_open' });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.backend.status, 'recovering');
    });

    it('treats an ejected target as failing even behind a closed breaker', async () => {
      const { apiId, proxyId } = await publishApi('usage-ejected');
      harness.edge.setBackendState(proxyId, {
        breaker: 'closed',
        unhealthyTarget: '10.0.5.7:8080',
      });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.backend.status, 'failing');
      assert.match(String(usage.backend.detail), UPSTREAM_TARGET);
      assert.ok(usage.backend.since && Date.parse(usage.backend.since) > 0);
    });

    it('says why it is unknown when traffic exists but no breaker is configured', async () => {
      const { apiId, proxyId } = await publishApi('usage-nobreaker');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 12 });

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.backend.status, 'unknown');
      assert.match(String(usage.backend.detail), NO_CIRCUIT_BREAKER_CONFIGURED);
    });

    it('describes the catalog setting when the gateway lists no breaker', async () => {
      // Edge lists a breaker only once a request has instantiated it, so the
      // cumulative counters can show traffic an enabled breaker never saw.
      // Everything is seeded before the first read: the client caches scrapes.
      const cases = [
        { breaker: false, traffic: 0, expected: NO_CIRCUIT_BREAKER_CONFIGURED },
        { breaker: false, traffic: 12, expected: NO_CIRCUIT_BREAKER_CONFIGURED },
        { breaker: true, traffic: 0, expected: BREAKER_CONFIGURED_UNOBSERVED },
        { breaker: true, traffic: 12, expected: BREAKER_STATE_LATER },
      ];
      const published = [];
      for (const entry of cases) {
        const { apiId, proxyId } = await publishApi(`usage-cb-${entry.breaker}-${entry.traffic}`, {
          circuitBreaker: entry.breaker,
        });
        harness.edge.recordRequests(proxyId, {
          method: 'GET',
          status: 200,
          count: entry.traffic,
        });
        published.push({ ...entry, apiId });
      }
      for (const { breaker, traffic, expected, apiId } of published) {
        const usage = await usageFor(provider, apiId);

        const label = `breaker=${breaker} traffic=${traffic}`;
        assert.equal(usage.requests.total, traffic, label);
        assert.equal(usage.backend.status, 'unknown', label);
        assert.match(String(usage.backend.detail), expected, label);
        if (breaker) {
          assert.match(String(usage.backend.detail), BREAKER_CONFIGURED_UNOBSERVED, label);
          assert.doesNotMatch(String(usage.backend.detail), NO_CIRCUIT_BREAKER_CONFIGURED, label);
        } else {
          assert.doesNotMatch(String(usage.backend.detail), BREAKER_CONFIGURED_UNOBSERVED, label);
        }
        assert.equal(NO_TRAFFIC.test(String(usage.backend.detail)), traffic === 0, label);
      }
    });

    it('calls a breaker enabled on an active API configured but unobserved', async () => {
      const { apiId, proxyId } = await publishApi('usage-cb-enabled-later');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 12 });
      const enabled = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { circuit_breaker: true },
      });
      assert.equal(enabled.statusCode, 200, enabled.body);

      // The first refresh after enabling: 12 earlier requests, no breaker row.
      const usage = await usageFor(provider, apiId);
      assert.equal(usage.requests.total, 12);
      assert.equal(usage.backend.status, 'unknown');
      assert.match(String(usage.backend.detail), BREAKER_CONFIGURED_UNOBSERVED);
      assert.match(String(usage.backend.detail), BREAKER_STATE_LATER);
      assert.doesNotMatch(String(usage.backend.detail), NO_CIRCUIT_BREAKER_CONFIGURED);
    });

    it('keeps observed breaker states whatever the catalog says', async () => {
      const states = [
        ['open', 'failing'],
        ['half_open', 'recovering'],
        ['closed', 'healthy'],
      ] as const;
      const published = [];
      for (const [state, status] of states) {
        for (const circuitBreaker of [true, false]) {
          const { apiId, proxyId } = await publishApi(
            `usage-cb-observed-${state.replace('_', '-')}-${circuitBreaker}`,
            { circuitBreaker },
          );
          harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 3 });
          harness.edge.setBackendState(proxyId, { breaker: state });
          published.push({ apiId, state, status, circuitBreaker });
        }
      }
      for (const { apiId, state, status, circuitBreaker } of published) {
        const usage = await usageFor(provider, apiId);
        assert.equal(usage.backend.status, status, `${state} breaker=${circuitBreaker}`);
      }
    });
  });

  describe('gateway failures', () => {
    it('answers 200 with available:false when the gateway is unreachable', async () => {
      const { apiId, proxyId } = await publishApi('usage-offline');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 9 });

      await harness.edge.stop();
      try {
        const usage = await usageFor(provider, apiId);

        assert.equal(usage.available, false);
        assert.equal(usage.unavailable_code, 'unreachable');
        assert.equal(usage.requests.total, 0);
        assert.deepEqual(usage.requests.by_status, {});
        assert.equal(usage.latency_ms, null);
        // Nothing was read, which is not the same as nothing being reported.
        assert.equal(usage.backend.status, 'unavailable');
        assert.match(String(usage.backend.detail), COULD_NOT_REACHED);
        assert.equal(usage.gateway_uptime_seconds, undefined);
      } finally {
        await harness.edge.start();
      }
    });

    it('does not treat missing counters as zero traffic when backend state is readable', async () => {
      const { apiId, proxyId } = await publishApi('usage-partial-counters');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 42 });
      assert.equal((await usageFor(provider, apiId)).requests.total, 42);
      harness.edgeClient.metrics.scrapeProxy = async () => ({
        available: false,
        requests: { byMethod: {}, byStatus: {}, total: 0 },
        latency: { buckets: [], count: null, sum: null },
      });
      const usage = await usageFor(provider, apiId);
      assert.equal(usage.available, false);
      assert.equal(usage.requests.total, 0);
      assert.equal(usage.latency_ms, null);
      assert.equal(usage.gateway_uptime_seconds, 3_600);
      assert.equal(usage.backend.status, 'unknown');
      assert.match(String(usage.backend.detail), REQUEST_METRICS_UNAVAILABLE);
      assert.match(String(usage.backend.detail), NO_CIRCUIT_BREAKER_CONFIGURED);
      assert.doesNotMatch(String(usage.backend.detail), NO_TRAFFIC);
    });

    it('names a configured breaker when request metrics are unavailable', async () => {
      const { apiId, proxyId } = await publishApi('usage-partial-breaker', {
        circuitBreaker: true,
      });
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 42 });
      harness.edgeClient.metrics.scrapeProxy = async () => ({
        available: false,
        requests: { byMethod: {}, byStatus: {}, total: 0 },
        latency: { buckets: [], count: null, sum: null },
      });
      const usage = await usageFor(provider, apiId);
      assert.equal(usage.available, false);
      assert.equal(usage.backend.status, 'unknown');
      assert.match(String(usage.backend.detail), REQUEST_METRICS_UNAVAILABLE);
      assert.match(String(usage.backend.detail), BREAKER_CONFIGURED_UNOBSERVED);
      assert.doesNotMatch(String(usage.backend.detail), NO_TRAFFIC);
    });

    it('retains truthful counters when only the backend-state read fails', async () => {
      const { apiId, proxyId } = await publishApi('usage-partial-backend');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 42 });
      harness.edge.queueFailure(503, { error: 'unavailable' }, '/admin/metrics', 'GET');
      const usage = await usageFor(provider, apiId);
      assert.equal(usage.available, true);
      assert.equal(usage.unavailable_code, undefined);
      assert.equal(usage.requests.total, 42);
      assert.equal(usage.backend.status, 'unavailable');
      assert.match(String(usage.backend.detail), HTTP_503);
      assert.doesNotMatch(String(usage.backend.detail), NO_TRAFFIC);
    });

    it('answers 200 with available:false when the metrics endpoints error', async () => {
      const { apiId } = await publishApi('usage-erroring');
      // The two scrapes run concurrently and the mock hands a request the
      // *first* queued failure whose substring matches, and `/admin/metrics`
      // contains `/metrics` — so the narrower path is queued first to keep the
      // outcome independent of which request lands first.
      harness.edge.queueFailure(500, { error: 'boom' }, '/admin/metrics', 'GET');
      harness.edge.queueFailure(503, { error: 'metrics disabled' }, '/metrics', 'GET');

      const usage = await usageFor(provider, apiId);

      assert.equal(usage.available, false);
      assert.equal(usage.unavailable_code, 'gateway_error');
      assert.match(usage.unavailable_reason ?? '', HTTP_503);
      assert.equal(usage.requests.total, 0);
      assert.equal(usage.backend.status, 'unavailable');
      assert.match(String(usage.backend.detail), HTTP_500);
    });
  });

  describe('authorization', () => {
    it('lets an administrator read another provider’s API', async () => {
      const { apiId, proxyId } = await publishApi('usage-admin');
      harness.edge.recordRequests(proxyId, { method: 'GET', status: 200, count: 4 });

      const usage = await usageFor(founder, apiId);

      assert.equal(usage.requests.total, 4);
    });

    it('refuses another provider', async () => {
      const { apiId } = await publishApi('usage-forbidden');

      const response = await harness.authed(otherProvider, {
        method: 'GET',
        url: `/api/apis/${apiId}/usage`,
      });

      assert.equal(response.statusCode, 403);
      assert.equal(errorCode(response.body), 'FORBIDDEN');
    });

    it('refuses a client outright — the whole plugin is provider-only', async () => {
      const { apiId } = await publishApi('usage-client');

      const response = await harness.authed(client, {
        method: 'GET',
        url: `/api/apis/${apiId}/usage`,
      });

      assert.equal(response.statusCode, 403);
    });

    it('requires a session', async () => {
      const { apiId } = await publishApi('usage-anon');

      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/apis/${apiId}/usage`,
      });

      assert.equal(response.statusCode, 401);
    });

    it('404s for an API that does not exist', async () => {
      const response = await harness.authed(provider, {
        method: 'GET',
        url: '/api/apis/00000000-0000-4000-8000-000000000000/usage',
      });

      assert.equal(response.statusCode, 404);
      assert.equal(errorCode(response.body), 'NOT_FOUND');
    });
  });
});
