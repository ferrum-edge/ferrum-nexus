import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import type { LightMyRequestResponse } from 'fastify';

import {
  aclGroupForApi,
  MAX_SPEC_BYTES,
  MAX_SPEC_DEPTH,
  MAX_API_SLUG_LENGTH,
  slugify,
  type ApiErrorBody,
  type CatalogDetailResponse,
  type CatalogListResponse,
  type CreateTestConsumerResponse,
  type GetApiResponse,
  type ListApisResponse,
  type PublishApiResponse,
  type RotateCredentialResponse,
  type UpdateApiResponse,
  type UpdateApiSpecResponse,
} from '@ferrum-nexus/shared';

import type { AuditLogRecord, NexusStore, TransactionOptions } from '../db/store.js';
import {
  SAMPLE_SPEC_JSON,
  SAMPLE_SPEC_YAML,
  buildTestApp,
  fakeUpstreamResolver,
  specWithServer,
  type TestApp,
  type TestSession,
} from './helpers.js';

import {
  mockBasicPasswordHash,
  mockCorsPreflight,
  mockWebsocketAllowed,
  publicEgressPolicy,
  type RecordedRequest,
} from './mock-ferrum-edge.js';

const TRAILING_BRACE = /}\s*$/;
const CATEGORY_CHILDREN = /Category[\s\S]*children/;
const SERVERS_0_URL_NESTING = /servers\[0\]\.url|nesting limit/;
const UNKNOWN_FIELD_UPSTREAM_URL = /unknown field upstream_url/;
const X_API_KEY = /X-API-Key/;
const AUTHORIZATION = /Authorization/;
const X_TENANT = /X-Tenant/;
const ALLOWED_ORIGINS_ORIGINS = /allowed_origins|origins/;
const FERRUM_BASIC_AUTH_HMAC = /FERRUM_BASIC_AUTH_HMAC_SECRET/;
const X_OPERATOR = /X-Operator/;
const X_PORTAL = /X-Portal/;
const SECURITY_HEADERS = /security_headers/;
const OPENAPI_VALIDATOR_REQUIRES_PROXY =
  /openapi_validator requires a proxy with an attached api_spec/;
const NEXUS_STAGE_INVOKE = /\/nexus\/stage-invoke$/;
const DELETE_API_ADMINISTRATOR = /Delete an API|administrator/;
const BILLING_V2_UPSTREAM = /billing\.example\.com:8443\/v2/;
/** `/nexus/.staging/<128 bits of hex>` — see `stagingListenPath`. */
const STAGING_PATH = /^\/nexus\/\.staging\/[0-9a-f]{32}$/;

const CORS_HEADERS = [
  'Accept',
  'Authorization',
  'Content-Type',
  'Origin',
  'X-Requested-With',
  'X-API-Key',
];
const CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

function errorCode(body: string): string {
  return (JSON.parse(body) as ApiErrorBody).error.code;
}

function validationIssues(body: string): { path: string; message: string }[] {
  const details = (JSON.parse(body) as ApiErrorBody).error.details;
  assert.ok(Array.isArray(details), body);
  return details as { path: string; message: string }[];
}

/**
 * Make the next `store.transaction(...)` reject, then put the real one back.
 *
 * Stands in for a database outage at the one seam that matters: by the time
 * publishing persists its rows the Edge objects are already live, so this is
 * what the compensation has to cover. `skip` lets that many transactions
 * through first — a spec revision that rewrites a live proxy commits its
 * `api.spec_revision_start` row in one of its own before the gateway moves.
 *
 * Returns an assertion that the injected failure actually fired, so a request
 * refused before it reached the store cannot pass for a rolled-back one.
 */
function failNextTransaction(
  harness: TestApp,
  message: string,
  restorations: (() => void)[],
  skip = 0,
): () => void {
  const real = harness.store.transaction.bind(harness.store);
  const restore = (): void => {
    harness.store.transaction = real;
  };
  restorations.push(restore);
  let remaining = skip;
  let triggered = false;
  harness.store.transaction = async <T>(
    fn: (tx: NexusStore) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> => {
    if (remaining > 0) {
      remaining -= 1;
      return real(fn, options);
    }
    triggered = true;
    restore();
    throw new Error(message);
  };
  return () => {
    assert.ok(triggered, 'the injected failure reached the intended transaction');
  };
}

/**
 * Gateway writes recorded since `offset`, an earlier `harness.edge.requests`
 * length: what a rollback test checks happened *before* the store failed, so
 * that the compensation it asserts had something live to undo.
 */
function edgeWritesSince(harness: TestApp, offset: number): RecordedRequest[] {
  return harness.edge.requests.slice(offset).filter((request) => request.method !== 'GET');
}

/** Whether a gateway write since `offset` carried `text` anywhere in its body. */
function edgeWroteSince(harness: TestApp, offset: number, text: string): boolean {
  return edgeWritesSince(harness, offset).some((request) =>
    JSON.stringify(request.body ?? null).includes(text),
  );
}

/** Own a one-shot catalog fault even when an earlier refusal makes it unreachable. */
function failNextApiUpdate(
  harness: TestApp,
  message: string,
  restorations: (() => void)[],
): () => void {
  const real = harness.store.apis.update.bind(harness.store.apis);
  const restore = (): void => {
    harness.store.apis.update = real;
  };
  restorations.push(restore);
  let triggered = false;
  harness.store.apis.update = async (...args) => {
    if (args[1].gateway_state === 'repair_required') return real(...args);
    triggered = true;
    restore();
    throw new Error(message);
  };
  return () => {
    assert.ok(triggered, 'the injected failure reached the intended catalog update');
  };
}

/**
 * The plugin names Edge would actually run for a proxy, sorted.
 *
 * This is the assertion that matters for issue #13: a proxy-scoped config with
 * the right `proxy_id` is inert until the proxy's own `plugins[]` names it, so
 * "the config exists" and "the gateway enforces it" are different claims.
 */
function effectiveNames(harness: TestApp, proxyId: string): string[] {
  return harness.edge
    .effectivePluginsForProxy(proxyId)
    .map((plugin) => String(plugin.plugin_name))
    .sort();
}

/** Plugin config ids in the proxy's association list, sorted. */
function associatedIds(harness: TestApp, proxyId: string): string[] {
  const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
  const plugins = Array.isArray(proxy?.plugins) ? proxy.plugins : [];
  return plugins
    .map((entry) => String((entry as { plugin_config_id: unknown }).plugin_config_id))
    .sort();
}

/**
 * Ids of the audit rows for an action that already exist.
 *
 * Rows accumulate across the whole file on one shared harness, and
 * `created_at` is only millisecond-precise — two rows written in the same
 * millisecond tie-break on a random uuid. Diffing ids is the only ordering-free
 * way to name the row a single request wrote.
 */
async function auditIds(harness: TestApp, action: string): Promise<Set<string>> {
  return new Set((await harness.auditRows(action)).map((entry) => entry.id));
}

/** The rows for an action that appeared since {@link auditIds} was taken. */
async function auditRowsSince(
  harness: TestApp,
  action: string,
  before: Set<string>,
): Promise<AuditLogRecord[]> {
  return (await harness.auditRows(action)).filter((entry) => !before.has(entry.id));
}

/** The proxy document the mock currently stores. */
function storedProxy(harness: TestApp, proxyId: string): Record<string, unknown> {
  const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
  assert.ok(proxy, `expected proxy ${proxyId} to exist`);
  return proxy;
}

/** Ids of every plugin config written for the proxy, sorted. */
function writtenIds(harness: TestApp, proxyId: string): string[] {
  return harness.edge
    .pluginsForProxy(proxyId)
    .map((plugin) => String(plugin.id))
    .sort();
}

/**
 * Put the fields an operator would set by hand onto the stored proxy.
 *
 * None of them are in Nexus's write shape, so they only survive if every proxy
 * write is a read-modify-write of the whole document.
 */
function enrichProxy(harness: TestApp, proxyId: string): void {
  const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
  assert.ok(proxy, 'expected the proxy to exist before enriching it');
  proxy.hosts = ['api.example.com', '*.partner.example.com'];
  proxy.backend_read_timeout_ms = 45_000;
  proxy.backend_tls_verify_server_cert = false;
  proxy.preserve_host_header = true;
}

/** Assert `enrichProxy`'s fields are still on the stored proxy. */
function assertEnrichmentSurvived(harness: TestApp, proxyId: string): void {
  const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
  assert.ok(proxy);
  assert.deepEqual(proxy.hosts, ['api.example.com', '*.partner.example.com']);
  assert.equal(proxy.backend_read_timeout_ms, 45_000);
  assert.equal(proxy.backend_tls_verify_server_cert, false);
  assert.equal(proxy.preserve_host_header, true);
}

/** Body of `POST /api/apis` with sensible defaults. */
function publishPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Billing API',
    slug: 'billing',
    version: '2.4.0',
    spec: SAMPLE_SPEC_YAML,
    auth_plugin: 'key_auth',
    requestable: true,
    visibility: 'public',
    ...overrides,
  };
}

describe('publishing', () => {
  let harness: TestApp;
  let founder: TestSession;
  let provider: TestSession;
  let otherProvider: TestSession;
  let client: TestSession;
  const restorations: (() => void)[] = [];

  before(async () => {
    harness = await buildTestApp();
    founder = await harness.registerUser({ email: 'founder@example.test' });
    provider = await harness.registerUser({ email: 'pub-provider@example.test', role: 'provider' });
    otherProvider = await harness.registerUser({
      email: 'pub-other@example.test',
      role: 'provider',
    });
    client = await harness.registerUser({ email: 'pub-client@example.test', role: 'client' });
  });

  after(async () => {
    await harness.close();
  });

  afterEach(() => {
    for (const restore of restorations.splice(0).reverse()) restore();
  });

  describe('publish', () => {
    beforeEach(() => {
      harness.edge.reset();
    });

    it('accepts the shared generated slug for long and accented names', async () => {
      for (const name of ['a'.repeat(MAX_API_SLUG_LENGTH + 1), 'Caféine API']) {
        const slug = slugify(name);
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ name, slug }),
        });
        assert.equal(response.statusCode, 201, response.body);
        assert.equal(response.json<PublishApiResponse>().api.slug, slug);
      }
    });

    it('normalizes a custom slug with the shared slug contract', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'Custom_Slug!' }),
      });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(response.json<PublishApiResponse>().api.slug, 'custom-slug');
    });

    it('refuses oversized derived URLs and excessive nesting before any gateway call', async () => {
      const deep = SAMPLE_SPEC_JSON.replace(
        TRAILING_BRACE,
        `,"x-deep":${'{"child":'.repeat(MAX_SPEC_DEPTH)}0${'}'.repeat(MAX_SPEC_DEPTH)}}`,
      );
      const expanded = JSON.parse(SAMPLE_SPEC_JSON) as Record<string, unknown>;
      expanded.servers = [
        {
          url: 'https://backend.example.com/{base}{base}',
          variables: { base: { default: 'x'.repeat(1_000) } },
        },
      ];
      const specs = [
        specWithServer(`https://backend.example.com/${'x'.repeat(3_000)}`),
        JSON.stringify(expanded),
        deep,
      ];
      const before = harness.edge.requests.length;
      for (const spec_enforcement of ['docs_only', 'routes']) {
        for (const spec of specs) {
          const response = await harness.authed(provider, {
            method: 'POST',
            url: '/api/apis',
            payload: publishPayload({ slug: 'bounded-spec', spec, spec_enforcement }),
          });
          assert.equal(response.statusCode, 400, response.body);
          assert.equal(errorCode(response.body), 'SPEC_INVALID');
          assert.match(response.body, SERVERS_0_URL_NESTING);
        }
      }
      assert.equal(harness.edge.requests.length, before);
    });

    it('publishes at the nesting boundary and converts the document to routes', async () => {
      const levels = MAX_SPEC_DEPTH - 1;
      const spec = SAMPLE_SPEC_JSON.replace(
        TRAILING_BRACE,
        `,"x-deep":${'{"child":'.repeat(levels)}0${'}'.repeat(levels)}}`,
      );
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'depth-boundary', spec }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const converted = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(converted.statusCode, 200, converted.body);
      assert.equal(converted.json<UpdateApiResponse>().api.spec_enforcement, 'routes');
    });

    it('returns actionable API-spec rejection details to the provider', async () => {
      harness.edge.queueFailure(
        422,
        {
          error: 'Spec parse failed',
          code: 'MalformedExtension',
          details: 'malformed x-ferrum-proxy: unknown field upstream_url',
        },
        '/api-specs',
        'POST',
      );
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'spec-rejected', spec_enforcement: 'routes' }),
      });
      assert.equal(response.statusCode, 400, response.body);
      const body = response.json<ApiErrorBody>();
      assert.equal(body.error.code, 'EDGE_REJECTED_SPEC');
      assert.match(body.error.message, UNKNOWN_FIELD_UPSTREAM_URL);
      assert.equal(
        (body.error.details as { gateway_code: string }).gateway_code,
        'MalformedExtension',
      );
      assert.equal(harness.edge.proxies.size, 0);
    });

    it('creates the proxy and every plugin with the exact Edge bodies', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'billing-exact',
          rate_limit: { limit: 120, window_seconds: 60 },
        }),
      });
      assert.equal(response.statusCode, 201);
      const body = response.json<PublishApiResponse>();

      assert.equal(body.api.slug, 'billing-exact');
      assert.equal(body.api.status, 'published');
      assert.equal(body.api.namespace, 'nexus');
      assert.equal(body.spec.parsed_title, 'Billing API');
      assert.equal(body.spec.parsed_version, '2.4.0');
      assert.equal(body.spec.is_current, true);

      // ── The proxy ───────────────────────────────────────────────────────
      const proxy = harness.edge.proxyByName('nexus-billing-exact');
      assert.ok(proxy, 'expected a proxy named nexus-billing-exact');
      assert.equal(proxy.listen_path, '/nexus/billing-exact');
      assert.equal(proxy.backend_scheme, 'https');
      assert.equal(proxy.backend_host, 'billing.example.com');
      assert.equal(proxy.backend_port, 8443);
      assert.equal(proxy.backend_path, '/v2');
      assert.equal(proxy.strip_listen_path, true);
      assert.equal(body.api.ferrum_proxy_id, proxy.id);

      const proxyId = String(proxy.id);
      const plugins = harness.edge.pluginsForProxy(proxyId);
      assert.equal(plugins.length, 3);

      // ── key_auth: `{}` takes Edge's documented defaults ──────────────────
      const auth = harness.edge.pluginForProxy(proxyId, 'key_auth');
      assert.ok(auth);
      assert.equal(auth.scope, 'proxy');
      assert.equal(auth.enabled, true);
      assert.deepEqual(auth.config, {});

      // ── access_control: groups, never usernames ─────────────────────────
      const acl = harness.edge.pluginForProxy(proxyId, 'access_control');
      assert.ok(acl);
      assert.deepEqual(acl.config, { allowed_groups: [aclGroupForApi(body.api.id)] });

      // ── rate_limiting: the custom window pair, per consumer ─────────────
      const limiter = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
      assert.ok(limiter);
      assert.deepEqual(limiter.config, {
        limit_by: 'consumer',
        expose_headers: true,
        limits: [{ scope: 'default', window_seconds: 60, max_requests: 120 }],
      });

      // ── …and every one of them associated, or none of them would run ────
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'rate_limiting',
      ]);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      // Every call carried the namespace header and an admin-role JWT.
      const writes = harness.edge.callsTo('POST', '/proxies');
      assert.equal(writes[0]?.namespace, 'nexus');
      assert.equal(writes[0]?.claims?.role, 'admin');
      // …and the proxy was *created* on a staging path, not this one. The
      // deterministic path is taken by the last write of the publish, once
      // every plugin above is associated — see the staged-cutover suite.
      assert.match(String((writes[0]?.body as Record<string, unknown>).listen_path), STAGING_PATH);

      const audit = await harness.auditRows('api.publish');
      const row = audit.find((entry) => entry.target_id === body.api.id);
      assert.ok(row);
      assert.equal(row.details.listen_path, '/nexus/billing-exact');
      assert.equal(row.details.spec_paths, 2);
    });

    it("sends basic_auth an empty config, taking Edge's hide_credentials default", async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'basic-api', auth_plugin: 'basic_auth' }),
      });
      assert.equal(response.statusCode, 201);
      const proxyId = String(harness.edge.proxyByName('nexus-basic-api')?.id);
      const plugin = harness.edge.pluginForProxy(proxyId, 'basic_auth');
      assert.ok(plugin);
      assert.deepEqual(plugin.config, {});
    });

    it('omits access_control entirely when the API is not requestable', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'open-api', requestable: false }),
      });
      assert.equal(response.statusCode, 201);
      const proxyId = String(harness.edge.proxyByName('nexus-open-api')?.id);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'access_control'), undefined);
      assert.equal(harness.edge.pluginsForProxy(proxyId).length, 1);
      assert.deepEqual(effectiveNames(harness, proxyId), ['key_auth']);
    });

    it('attaches a cors plugin with auth-aware preflight defaults', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-plugin',
          cors: {
            allowed_origins: ['https://app.example.com', 'https://admin.example.com'],
            allow_credentials: true,
          },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);

      const cors = harness.edge.pluginForProxy(proxyId, 'cors');
      assert.ok(cors, 'expected a cors plugin config on the proxy');
      assert.equal(cors.scope, 'proxy');
      assert.equal(cors.enabled, true);
      // The plugin explicitly allows the headers authentication needs.
      assert.deepEqual(cors.config, {
        allowed_origins: ['https://app.example.com', 'https://admin.example.com'],
        allow_credentials: true,
        allowed_methods: CORS_METHODS,
        allowed_headers: CORS_HEADERS,
      });

      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'cors', 'key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      const row = (await harness.auditRows('api.publish')).find(
        (entry) => entry.target_id === response.json<PublishApiResponse>().api.id,
      );
      assert.deepEqual(row?.details.cors, {
        allowed_origins: ['https://app.example.com', 'https://admin.example.com'],
        allow_credentials: true,
      });
    });

    it('writes the method allow-list, the timeouts and the circuit breaker onto the proxy', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'proxy-settings',
          allowed_methods: ['GET', 'POST', 'GET'],
          timeouts: { connect_ms: 1_500, read_ms: 20_000, write_ms: 25_000 },
          circuit_breaker: true,
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;

      // The row keeps the provider's list, deduplicated by the route.
      assert.deepEqual(api.allowed_methods, ['GET', 'POST']);
      assert.deepEqual(api.timeouts, { connect_ms: 1_500, read_ms: 20_000, write_ms: 25_000 });
      assert.equal(api.circuit_breaker, true);

      const proxy = storedProxy(harness, String(api.ferrum_proxy_id));
      assert.deepEqual(proxy.allowed_methods, ['GET', 'POST']);
      assert.equal(proxy.backend_connect_timeout_ms, 1_500);
      assert.equal(proxy.backend_read_timeout_ms, 20_000);
      assert.equal(proxy.backend_write_timeout_ms, 25_000);
      assert.deepEqual(proxy.circuit_breaker, {
        failure_threshold: 5,
        success_threshold: 3,
        timeout_seconds: 30,
        failure_status_codes: [500, 502, 503, 504],
        half_open_max_requests: 1,
        trip_on_connection_errors: true,
      });
      // No CORS policy, so the WS origin check stays off.
      assert.deepEqual(proxy.allowed_ws_origins, []);

      const row = (await harness.auditRows('api.publish')).find(
        (entry) => entry.target_id === api.id,
      );
      assert.deepEqual(row?.details.allowed_methods, ['GET', 'POST']);
      assert.equal(row?.details.circuit_breaker, true);
    });

    it('leaves the proxy on the gateway defaults when no advanced settings are sent', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'proxy-defaults' }),
      });
      assert.equal(response.statusCode, 201);
      const api = response.json<PublishApiResponse>().api;
      assert.equal(api.allowed_methods, null);
      assert.equal(api.timeouts, null);
      assert.equal(api.circuit_breaker, false);

      // Absent, not written: an omitted key on `POST /proxies` takes Edge's
      // serde default, and pinning a default the portal cannot express would
      // stop a gateway upgrade from changing it.
      const proxy = storedProxy(harness, String(api.ferrum_proxy_id));
      assert.equal(proxy.allowed_methods, undefined);
      assert.equal(proxy.backend_connect_timeout_ms, undefined);
      assert.equal(proxy.backend_read_timeout_ms, undefined);
      assert.equal(proxy.backend_write_timeout_ms, undefined);
      assert.equal(proxy.circuit_breaker, undefined);
    });

    it('adds OPTIONS to the gateway list when a CORS policy is set, but not to the row', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'preflight',
          allowed_methods: ['GET', 'POST'],
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;

      // Without this the browser preflight would be 405ed before the cors
      // plugin ever ran, and the policy would be dead on arrival.
      assert.deepEqual(storedProxy(harness, String(api.ferrum_proxy_id)).allowed_methods, [
        'GET',
        'POST',
        'OPTIONS',
      ]);
      assert.deepEqual(api.allowed_methods, ['GET', 'POST'], 'the row keeps the provider’s list');
    });

    it('mirrors exact CORS origins into allowed_ws_origins by default', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'ws-origins',
          cors: {
            allowed_origins: ['https://app.example.com', 'https://admin.example.com:8443'],
            allow_credentials: true,
          },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, [
        'https://app.example.com',
        'https://admin.example.com:8443',
      ]);
    });

    for (const authPlugin of ['key_auth', 'basic_auth', 'jwt_auth'] as const) {
      it(`allows ${authPlugin} browser headers and only the proxy's methods`, async () => {
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({
            slug: `cors-${authPlugin.replace('_', '-')}`,
            auth_plugin: authPlugin,
            allowed_methods: ['GET'],
            cors: {
              allowed_origins: ['https://app.example.com'],
              allowed_headers: ['X-Tenant'],
            },
          }),
        });
        assert.equal(response.statusCode, 201, response.body);
        const api = response.json<PublishApiResponse>().api;
        const proxyId = String(api.ferrum_proxy_id);
        const plugin = harness.edge.pluginForProxy(proxyId, 'cors');
        const preflight = mockCorsPreflight(plugin?.config as Record<string, unknown>);
        assert.match(
          preflight['access-control-allow-headers'] ?? '',
          authPlugin === 'key_auth' ? X_API_KEY : AUTHORIZATION,
        );
        assert.match(preflight['access-control-allow-headers'] ?? '', X_TENANT);
        assert.equal(preflight['access-control-allow-methods'], 'GET, OPTIONS');
        assert.equal(mockWebsocketAllowed(storedProxy(harness, proxyId)), false);
        assert.equal(
          mockWebsocketAllowed(storedProxy(harness, proxyId), 'https://app.example.com'),
          true,
        );

        // A method-only PATCH must also rebuild the CORS advertisement.
        const changed = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${api.id}`,
          payload: { allowed_methods: ['HEAD'] },
        });
        assert.equal(changed.statusCode, 200, changed.body);
        const updated = harness.edge.pluginForProxy(proxyId, 'cors');
        assert.equal(
          mockCorsPreflight(updated?.config as Record<string, unknown>)[
            'access-control-allow-methods'
          ],
          'HEAD, OPTIONS',
        );
      });
    }

    it('models native CORS defaults and absence independently of Nexus derivation', () => {
      assert.doesNotMatch(mockCorsPreflight({})['access-control-allow-headers'] ?? '', X_API_KEY);
      assert.equal(mockCorsPreflight({})['access-control-allow-methods'], CORS_METHODS.join(', '));
      assert.deepEqual(mockCorsPreflight(undefined), {});
    });

    it('defaults the WebSocket origin gate on and supports explicitly clearing it', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'ws-opt-in',
          cors: { allowed_origins: ['https://app.example.com'] },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      assert.equal(mockWebsocketAllowed(storedProxy(harness, proxyId)), false);
      assert.equal(
        mockWebsocketAllowed(storedProxy(harness, proxyId), 'https://evil.example.com'),
        false,
      );
      assert.equal(
        mockWebsocketAllowed(storedProxy(harness, proxyId), 'https://APP.example.com'),
        true,
      );
      for (const enforce of [false, true, false]) {
        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${api.id}`,
          payload: {
            cors: {
              allowed_origins: ['https://app.example.com'],
              enforce_websocket_origins: enforce,
            },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        const proxy = storedProxy(harness, proxyId);
        assert.equal(mockWebsocketAllowed(proxy), !enforce);
        assert.equal(mockWebsocketAllowed(proxy, 'https://evil.example.com'), !enforce);
        assert.equal(mockWebsocketAllowed(proxy, 'https://APP.example.com'), true);
      }
      const cleared = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${api.id}`,
        payload: { cors: null },
      });
      assert.equal(cleared.statusCode, 200, cleared.body);
      assert.equal(mockWebsocketAllowed(storedProxy(harness, proxyId)), true);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);
    });

    it('rejects invalid custom headers and wildcard WebSocket enforcement', async () => {
      for (const cors of [
        { allowed_origins: ['*'], enforce_websocket_origins: true },
        { allowed_origins: ['*.example.com'], enforce_websocket_origins: true },
        { allowed_origins: ['https://app.example.com'], allowed_headers: ['bad header'] },
        { allowed_origins: ['https://app.example.com'], enforce_websocket_origins: 'true' },
      ]) {
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ slug: 'invalid-cors', cors }),
        });
        assert.equal(response.statusCode, 400, response.body);
        assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
      }
    });

    it('rejects malformed CORS origins whether enforce_websocket_origins is true, false, or omitted', async () => {
      const malformedOrigins = [
        'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'ws://app.example.com',
        'wss://app.example.com',
        'https://app.example.com/',
        'https://app.example.com/v1',
        'https://app.example.com/a/..',
        'https://app.example.com?x=1',
        'https://app.example.com#frag',
        'https://user@app.example.com',
        'https://user:pass@app.example.com',
        'https://@app.example.com',
        'https://app.example.com:',
        'https://app.example.com:99999',
        'https://app.example.com:abc',
        'https://*.example.com',
        '*example.com',
        '*.127.0.0.1',
        `https://${'中'.repeat(200)}.cn`,
        `*.${'中'.repeat(200)}.cn`,
      ];
      for (const origin of malformedOrigins) {
        for (const enforce of [undefined, true, false] as const) {
          const cors =
            enforce === undefined
              ? { allowed_origins: [origin] }
              : { allowed_origins: [origin], enforce_websocket_origins: enforce };
          const response = await harness.authed(provider, {
            method: 'POST',
            url: '/api/apis',
            payload: publishPayload({ slug: 'malformed-cors-origin', cors }),
          });
          assert.equal(
            response.statusCode,
            400,
            `${origin} (enforce=${String(enforce)}): ${response.body}`,
          );
          assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
        }
      }
    });

    it('accepts wildcard subdomain CORS origins when enforce_websocket_origins is omitted or false', async () => {
      const created = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'ws-wildcard-sub',
          cors: {
            allowed_origins: ['https://app.example.com', '*.example.com'],
            allow_credentials: false,
          },
        }),
      });
      assert.equal(created.statusCode, 201, created.body);
      const api = created.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, [
        'https://app.example.com',
      ]);

      const patched = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${api.id}`,
        payload: {
          cors: {
            allowed_origins: ['*.example.com'],
            allow_credentials: false,
            enforce_websocket_origins: false,
          },
        },
      });
      assert.equal(patched.statusCode, 200, patched.body);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, []);

      const rejectedPatch = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${api.id}`,
        payload: {
          cors: {
            allowed_origins: ['https://app.example.com?x=1'],
            allow_credentials: false,
          },
        },
      });
      assert.equal(rejectedPatch.statusCode, 400, rejectedPatch.body);
      assert.equal(errorCode(rejectedPatch.body), 'VALIDATION_FAILED');
    });

    it('leaves the WS origin check off for a wildcard CORS policy', async () => {
      // `*` is not an origin the upgrade check could compare against, and an
      // API open to every browser origin gains nothing from a partial list.
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'ws-wildcard',
          cors: { allowed_origins: ['*'], allow_credentials: false },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, []);
    });

    it('rejects a method outside Edge’s enum and an out-of-range timeout', async () => {
      const bodies = [
        { allowed_methods: ['GET', 'FETCH'] },
        { allowed_methods: [] },
        { timeouts: { connect_ms: 1, read_ms: 1_000, write_ms: 1_000 } },
        { timeouts: { connect_ms: 1_000, read_ms: 1_000 } },
        { timeouts: { connect_ms: 1_000, read_ms: 400_000, write_ms: 1_000 } },
      ];
      for (const [index, overrides] of bodies.entries()) {
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ slug: `bad-settings-${index}`, ...overrides }),
        });
        assert.equal(response.statusCode, 400, JSON.stringify(overrides));
        assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
      }
    });

    it('records a null cors policy in the audit row when none was asked for', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'cors-audit-absent' }),
      });
      assert.equal(response.statusCode, 201);
      const apiId = response.json<PublishApiResponse>().api.id;
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);

      assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);
      const row = (await harness.auditRows('api.publish')).find(
        (entry) => entry.target_id === apiId,
      );
      assert.equal(row?.details.cors, null);
    });

    it('leaves no association behind when the publish is rolled back', async () => {
      // The association write is the last gateway call of a publish, so a store
      // failure after it is the case that would strand one.
      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(
        harness,
        'database is gone',
        restorations,
      );
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'assoc-rollback',
          rate_limit: { limit: 5, window_seconds: 60 },
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(response.statusCode, 500, response.body);
      assertTransactionFailed();
      const writes = edgeWritesSince(harness, before);
      assert.ok(
        writes.some((request) => request.method === 'POST' && request.path.includes('/proxies')),
        'the proxy was live before the store failed',
      );
      assert.ok(
        writes.some((request) => request.path.startsWith('/plugins/config')),
        'its plugin configs were written before the store failed',
      );

      assert.equal(harness.edge.proxyByName('nexus-assoc-rollback'), undefined);
      assert.equal(harness.edge.pluginConfigs.size, 0);
    });

    it('takes the upstream from the document when the provider supplies none', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'from-spec', spec: SAMPLE_SPEC_JSON }),
      });
      assert.equal(response.statusCode, 201);
      const proxy = harness.edge.proxyByName('nexus-from-spec');
      assert.equal(proxy?.backend_host, 'shipping.example.com');
      assert.equal(proxy?.backend_port, 443);
    });

    it('prefers an explicit upstream_url over the document', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'explicit-upstream',
          upstream_url: 'http://override.example.com:8080',
        }),
      });
      assert.equal(response.statusCode, 201);
      const proxy = harness.edge.proxyByName('nexus-explicit-upstream');
      assert.equal(proxy?.backend_host, 'override.example.com');
      assert.equal(proxy?.backend_port, 8080);
      assert.equal(proxy?.backend_scheme, 'http');
    });

    it('refuses a document with no absolute server and no upstream_url', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'no-upstream', spec: specWithServer('/v1') }),
      });
      assert.equal(response.statusCode, 400);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');
      assert.equal(harness.edge.proxyByName('nexus-no-upstream'), undefined);
    });

    it('rolls the proxy back when a plugin config is rejected', async () => {
      // The auth plugin is created immediately after the proxy; failing it
      // leaves the proxy as the only thing to undo.
      harness.edge.queueFailure(400, { error: 'key_auth: bad config' }, '/plugins/config');
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'rollback-me' }),
      });
      assert.equal(response.statusCode, 502);
      assert.equal(errorCode(response.body), 'EDGE_ERROR');

      assert.equal(
        harness.edge.proxyByName('nexus-rollback-me'),
        undefined,
        'the proxy created before the failing plugin must be deleted again',
      );
      assert.ok(harness.edge.callsTo('DELETE', '/proxies/').length >= 1);

      // Nothing was written on the Nexus side either, so the slug is free.
      const retry = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'rollback-me' }),
      });
      assert.equal(retry.statusCode, 201);
    });

    it('deletes the Edge objects when the Nexus rows cannot be written', async () => {
      // The rollback used to end before persistence began, so a store failure
      // here left a live proxy nothing in the portal knew about.
      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(
        harness,
        'database is gone',
        restorations,
      );

      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'orphan-guard',
          rate_limit: { limit: 5, window_seconds: 60 },
        }),
      });
      assert.equal(response.statusCode, 500, response.body);
      assertTransactionFailed();
      assert.ok(
        edgeWritesSince(harness, before).some(
          (request) => request.method === 'POST' && request.path.includes('/proxies'),
        ),
        'the proxy was live before the store failed',
      );

      assert.equal(
        harness.edge.proxyByName('nexus-orphan-guard'),
        undefined,
        'no live, untracked proxy may survive a failed publish',
      );
      assert.equal(harness.edge.pluginConfigs.size, 0, 'its plugin configs go with it');
      assert.equal(await harness.store.apis.findBySlug('orphan-guard'), null);

      // Both sides are clean, so republishing the same slug just works.
      const retry = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'orphan-guard' }),
      });
      assert.equal(retry.statusCode, 201);
    });

    it('rejects a slug that is already taken', async () => {
      await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'duplicate-slug' }),
      });
      const response = await harness.authed(otherProvider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ name: 'Another', slug: 'duplicate-slug' }),
      });
      assert.equal(response.statusCode, 409);
      assert.equal(errorCode(response.body), 'CONFLICT');
    });

    it('derives a slug from the name when none is given', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: { ...publishPayload(), name: 'Payments Gateway v3', slug: undefined },
      });
      assert.equal(response.statusCode, 201);
      assert.equal(response.json<PublishApiResponse>().api.slug, 'payments-gateway-v3');
    });

    it('refuses a private, loopback or internal upstream by default', async () => {
      for (const upstream_url of [
        'http://169.254.169.254/latest/meta-data',
        'http://10.20.30.40:5432',
        'http://host.docker.internal:8081',
        'http://[::1]:9000',
      ]) {
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ slug: 'ssrf', upstream_url }),
        });
        assert.equal(response.statusCode, 400, upstream_url);
        const body = response.json<ApiErrorBody>();
        assert.equal(body.error.code, 'SPEC_INVALID');
        assert.equal(
          (body.error.details as { reason?: string }).reason,
          'private_upstream',
          upstream_url,
        );
      }
      assert.equal(harness.edge.proxies.size, 0, 'nothing reached the gateway');
      assert.equal(await harness.store.apis.findBySlug('ssrf'), null);
    });

    it('applies the same policy to the document’s servers[0]', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'ssrf-spec',
          spec: specWithServer('http://192.168.1.10:8080'),
        }),
      });
      assert.equal(response.statusCode, 400);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');
      assert.equal(harness.edge.proxies.size, 0);
    });

    it('publishes to a private upstream when the deployment allows it', async () => {
      const permissive = await buildTestApp({ env: { NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'true' } });
      try {
        const owner = await permissive.registerUser({ email: 'lan-provider@example.test' });
        const response = await permissive.authed(owner, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({
            slug: 'lan',
            upstream_url: 'http://host.docker.internal:8081',
          }),
        });
        assert.equal(response.statusCode, 201, response.body);
        assert.equal(
          permissive.edge.proxyByName('nexus-lan')?.backend_host,
          'host.docker.internal',
        );
      } finally {
        await permissive.close();
      }
    });

    it('accepts the upstream URL a publish returned when it is sent back (#917)', async () => {
      const typed = (length: number): string => 'https://first.example.com/pay'.padEnd(length, 'a');
      const publish = (slug: string, length: number): Promise<LightMyRequestResponse> =>
        harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ slug, upstream_url: typed(length) }),
        });
      const patch = (id: string, upstreamUrl: string): Promise<LightMyRequestResponse> =>
        harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${id}`,
          payload: { upstream_url: upstreamUrl },
        });

      // `:443` is added, so 1,996 characters are recorded as exactly 2,000.
      const published = await publish('upstream-boundary', 1_996);
      assert.equal(published.statusCode, 201, published.body);
      const { api } = published.json<PublishApiResponse>();
      const returned = String(api.upstream_url);
      assert.equal(returned.length, 2_000);
      const resent = await patch(api.id, returned);
      assert.equal(resent.statusCode, 200, resent.body);
      assert.equal(resent.json<UpdateApiResponse>().api.upstream_url, returned);

      // Past that, POST and PATCH refuse it alike, before the gateway moves.
      for (const length of [1_997, 2_000]) {
        for (const response of [
          await publish(`upstream-over-${length}`, length),
          await patch(api.id, typed(length)),
        ]) {
          assert.equal(response.statusCode, 400, response.body);
          assert.equal(response.json<ApiErrorBody>().error.code, 'VALIDATION_FAILED');
        }
      }
    });

    it("records the normalized upstream taken from the document's servers[0]", async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'upstream-from-spec' }),
      });
      assert.equal(response.statusCode, 201);
      // The sample document's server is `https://billing.example.com:8443/v2`.
      assert.equal(
        response.json<PublishApiResponse>().api.upstream_url,
        'https://billing.example.com:8443/v2',
      );
    });

    it('publishes a default-expanded OpenAPI server to the gateway', async () => {
      const spec = JSON.parse(SAMPLE_SPEC_JSON) as Record<string, unknown>;
      spec.servers = [
        {
          url: 'https://{environment}.api.example.com/v1',
          variables: { environment: { default: 'prod' } },
        },
      ];
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'expanded-server', spec: JSON.stringify(spec) }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;
      assert.equal(api.upstream_url, 'https://prod.api.example.com:443/v1');
      assert.equal(
        storedProxy(harness, String(api.ferrum_proxy_id)).backend_host,
        'prod.api.example.com',
      );
    });

    it('records an explicit upstream_url in preference to the document', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'upstream-explicit',
          upstream_url: 'http://override.example.com:8080/base',
        }),
      });
      assert.equal(response.statusCode, 201);
      assert.equal(
        response.json<PublishApiResponse>().api.upstream_url,
        'http://override.example.com:8080/base',
      );
    });

    it('round-trips a CORS policy on the published API', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-published',
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: true },
        }),
      });
      assert.equal(response.statusCode, 201);
      assert.deepEqual(response.json<PublishApiResponse>().api.cors, {
        allowed_origins: ['https://app.example.com'],
        allow_credentials: true,
      });
    });

    it('accepts cors.origins as an alias and returns allowed_origins only', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-origins-alias',
          cors: { origins: ['https://app.example'] },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const cors = response.json<PublishApiResponse>().api.cors;
      assert.deepEqual(cors, {
        allowed_origins: ['https://app.example'],
        allow_credentials: false,
      });
      assert.equal(cors !== null && 'origins' in cors, false);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
        allowed_origins: ['https://app.example'],
        allow_credentials: false,
        allowed_methods: CORS_METHODS,
        allowed_headers: CORS_HEADERS,
      });
    });

    it('accepts matching cors.origins and cors.allowed_origins on publish', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-origins-agree',
          cors: {
            allowed_origins: ['https://app.example'],
            origins: ['https://app.example'],
          },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      assert.deepEqual(response.json<PublishApiResponse>().api.cors, {
        allowed_origins: ['https://app.example'],
        allow_credentials: false,
      });
    });

    it('rejects disagreeing cors.origins and cors.allowed_origins, naming both keys', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-origins-conflict',
          cors: {
            allowed_origins: ['https://app.example'],
            origins: ['https://other.example'],
          },
        }),
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
      const issues = validationIssues(response.body);
      const paths = issues.map((issue) => issue.path);
      assert.ok(paths.includes('cors.allowed_origins'), response.body);
      assert.ok(paths.includes('cors.origins'), response.body);
      assert.ok(
        issues.some(
          (issue) => issue.message.includes('allowed_origins') && issue.message.includes('origins'),
        ),
        response.body,
      );
    });

    it('defaults allow_credentials to false, and omitting cors means no policy', async () => {
      const withDefault = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-default',
          cors: { allowed_origins: ['https://app.example.com'] },
        }),
      });
      assert.equal(withDefault.statusCode, 201);
      assert.equal(withDefault.json<PublishApiResponse>().api.cors?.allow_credentials, false);

      const without = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'cors-absent' }),
      });
      assert.equal(without.statusCode, 201);
      assert.equal(without.json<PublishApiResponse>().api.cors, null);
    });

    it('rejects a CORS policy that is empty, oversized or not a list of origins', async () => {
      const bodies = [
        { allowed_origins: [], allow_credentials: false },
        {
          allowed_origins: Array.from(
            { length: 65 },
            (_, index) => `https://o${index}.example.com`,
          ),
          allow_credentials: false,
        },
        { allowed_origins: ['https://app.example.com', 42], allow_credentials: false },
        { allowed_origins: ['https://a.example.com https://b.example.com'] },
        { origins: [] },
        { allow_credentials: false },
      ];
      for (const [index, cors] of bodies.entries()) {
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({ slug: `cors-invalid-${index}`, cors }),
        });
        assert.equal(response.statusCode, 400, `body ${index} should not have been accepted`);
        assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
        assert.ok(
          validationIssues(response.body).some(
            (issue) =>
              issue.path.startsWith('cors.allowed_origins') ||
              issue.path.startsWith('cors.origins') ||
              ALLOWED_ORIGINS_ORIGINS.test(issue.message),
          ),
          response.body,
        );
      }
    });

    it('names allowed_origins and the origins alias when neither list is sent', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'cors-missing-origin-list',
          cors: { allow_credentials: true },
        }),
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
      const issues = validationIssues(response.body);
      assert.ok(
        issues.some(
          (issue) =>
            issue.path === 'cors.allowed_origins' &&
            issue.message.includes('allowed_origins') &&
            issue.message.includes('origins'),
        ),
        response.body,
      );
    });

    it("refuses a rate limit above Edge's ceiling instead of letting the gateway 400", async () => {
      const tooMany = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'limit-too-high',
          rate_limit: { limit: 1_000_001, window_seconds: 60 },
        }),
      });
      assert.equal(tooMany.statusCode, 400);
      assert.equal(errorCode(tooMany.body), 'VALIDATION_FAILED');

      const atCeiling = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'limit-at-ceiling',
          rate_limit: { limit: 1_000_000, window_seconds: 60 },
        }),
      });
      assert.equal(atCeiling.statusCode, 201);
      assert.equal(atCeiling.json<PublishApiResponse>().api.rate_limit?.limit, 1_000_000);
    });

    it('keeps clients out of the publishing routes entirely', async () => {
      const response = await harness.authed(client, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'client-cannot' }),
      });
      assert.equal(response.statusCode, 403);
      assert.equal(errorCode(response.body), 'FORBIDDEN');
    });

    it('hands the provider the gateway’s reason for a validation refusal', async () => {
      // Publishing a basic_auth API against a gateway with no
      // FERRUM_BASIC_AUTH_HMAC_SECRET is the canonical case: the provider can
      // do nothing about it until they can read why the plugin was refused.
      const gatewayText =
        'FERRUM_BASIC_AUTH_HMAC_SECRET must be set to accept basic_auth credentials';
      harness.edge.queueFailure(400, { error: gatewayText }, '/plugins/config', 'POST');

      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'basic-auth-refused', auth_plugin: 'basic_auth' }),
      });
      assert.equal(response.statusCode, 502);

      const body = JSON.parse(response.body) as ApiErrorBody;
      assert.equal(body.error.code, 'EDGE_ERROR');
      assert.match(body.error.message, FERRUM_BASIC_AUTH_HMAC);
      const details = body.error.details as { status: number; gateway_message: string };
      assert.equal(details.status, 400);
      assert.equal(details.gateway_message, gatewayText);

      // The proxy created before the failing plugin is still rolled back.
      assert.equal(harness.edge.proxyByName('nexus-basic-auth-refused'), undefined);
    });

    it('finds this API’s plugins on a gateway holding more than one page of them', async () => {
      // Edge clamps `limit` to 1000, so a single-page read silently truncated
      // on any busy gateway. The `proxy_id` filter keeps another proxy's
      // configs out of this API's pages, but a proxy holding more than 1000
      // configs still has to be paged.
      const noiseProxyId = 'pagination-noise-proxy';
      harness.edge.proxies.set(`nexus/${noiseProxyId}`, {
        id: noiseProxyId,
        namespace: 'nexus',
        listen_path: '/nexus/pagination-noise',
        plugins: [],
        backend_host: 'noise.internal',
        backend_port: 443,
      });
      for (let index = 0; index < 1_200; index += 1) {
        const id = `noise-${index}`;
        harness.edge.pluginConfigs.set(`nexus/${id}`, {
          id,
          namespace: 'nexus',
          plugin_name: 'key_auth',
          scope: 'proxy',
          proxy_id: noiseProxyId,
          enabled: true,
          config: {},
        });
      }

      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'paginated' }),
      });
      assert.equal(response.statusCode, 201);
      const proxyId = response.json<PublishApiResponse>().api.ferrum_proxy_id;
      assert.ok(proxyId);

      const listed = () =>
        harness.edge.requests.filter(
          (entry) => entry.method === 'GET' && entry.path === '/plugins/config',
        );
      const before = listed().length;
      const attached = await harness.edgeClient.pluginConfigs.listByProxy(proxyId);
      assert.deepEqual(
        attached.map((config) => config.plugin_name).sort(),
        ['access_control', 'key_auth'],
        'the filtered read finds this API’s configs behind 1200 of another proxy’s',
      );
      const reads = listed().slice(before);
      assert.deepEqual(
        reads.map((entry) => entry.query),
        [{ proxy_id: proxyId, limit: '1000', offset: '0' }],
        'the gateway filters, so one page covers this API',
      );
      assert.equal(
        (await harness.edgeClient.pluginConfigs.listByProxy(noiseProxyId)).length,
        1_200,
        'the scan must page past the 1000-row clamp instead of truncating',
      );
    });
  });

  describe('update', () => {
    let apiId: string;
    let proxyId: string;

    beforeEach(async () => {
      harness.edge.reset();
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: `upd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        }),
      });
      assert.equal(response.statusCode, 201);
      const body = response.json<PublishApiResponse>();
      apiId = body.api.id;
      proxyId = String(body.api.ferrum_proxy_id);
    });

    it('removes and re-adds the access_control plugin as requestable is toggled', async () => {
      assert.ok(harness.edge.pluginForProxy(proxyId, 'access_control'));

      const off = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { requestable: false },
      });
      assert.equal(off.statusCode, 200);
      assert.equal(off.json<UpdateApiResponse>().api.requestable, false);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'access_control'), undefined);

      const on = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { requestable: true },
      });
      assert.equal(on.statusCode, 200);
      const acl = harness.edge.pluginForProxy(proxyId, 'access_control');
      assert.deepEqual(acl?.config, { allowed_groups: [aclGroupForApi(apiId)] });
    });

    it('keeps the association list in step as requestable is toggled', async () => {
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { requestable: false },
      });
      assert.deepEqual(effectiveNames(harness, proxyId), ['key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { requestable: true },
      });
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    for (const [pluginName, settings] of [
      ['rate_limiting', { rate_limit: { limit: 10, window_seconds: 60 } }],
      ['cors', { cors: { allowed_origins: ['https://app.example.com'] } }],
    ] as const) {
      it(`repairs a missing ${pluginName} association on a first-class update`, async () => {
        const first = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: settings,
        });
        assert.equal(first.statusCode, 200, first.body);
        const id = String(harness.edge.pluginForProxy(proxyId, pluginName)!.id);
        const proxy = harness.edge.proxies.get(`nexus/${proxyId}`)!;
        proxy.plugins = associatedIds(harness, proxyId)
          .filter((value) => value !== id)
          .map((plugin_config_id) => ({ plugin_config_id }));
        const auditIdsBefore = await auditIds(harness, 'api.update');
        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: settings,
        });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(String(harness.edge.pluginForProxy(proxyId, pluginName)!.id), id);
        assert.ok(effectiveNames(harness, proxyId).includes(pluginName));
        // Repairing the association changed no Nexus field, but it did change
        // the gateway, so the caller still has to be named in the log.
        const added = await auditRowsSince(harness, 'api.update', auditIdsBefore);
        assert.equal(added.length, 1);
        assert.deepEqual(added[0]?.details, {
          changed_fields: [],
          gateway_reconciled: true,
          // A drift repair writes the gateway, so it records what admitted it.
          egress_profile: 'public-guaranteed',
          enforcement_scope: 'local-data-plane',
        });
      });
    }

    it('creates, rewrites and deletes the rate_limiting plugin', async () => {
      assert.equal(harness.edge.pluginForProxy(proxyId, 'rate_limiting'), undefined);

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: { limit: 10, window_seconds: 1 } },
      });
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
        limit_by: 'consumer',
        expose_headers: true,
        limits: [{ scope: 'default', window_seconds: 1, max_requests: 10 }],
      });

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: { limit: 500, window_seconds: 3600 } },
      });
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
        limit_by: 'consumer',
        expose_headers: true,
        limits: [{ scope: 'default', window_seconds: 3600, max_requests: 500 }],
      });
      // Rewritten in place rather than stacked up.
      assert.equal(
        harness.edge.pluginsForProxy(proxyId).filter((p) => p.plugin_name === 'rate_limiting')
          .length,
        1,
      );

      const cleared = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: null },
      });
      assert.equal(cleared.json<UpdateApiResponse>().api.rate_limit, null);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'rate_limiting'), undefined);
    });

    it('associates a new rate limit, keeps the id on a rewrite, and detaches on null', async () => {
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: { limit: 10, window_seconds: 1 } },
      });
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'rate_limiting',
      ]);
      const created = String(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.id);
      assert.ok(associatedIds(harness, proxyId).includes(created));

      // A rewrite keeps the config id, so the association must not change.
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: { limit: 500, window_seconds: 3600 } },
      });
      assert.equal(String(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.id), created);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { rate_limit: null },
      });
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.ok(!associatedIds(harness, proxyId).includes(created));
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('creates, rewrites and removes the cors plugin exactly as rate_limit does', async () => {
      assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);

      const added = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        },
      });
      assert.equal(added.statusCode, 200, added.body);
      assert.deepEqual(added.json<UpdateApiResponse>().api.cors, {
        allowed_origins: ['https://app.example.com'],
        allow_credentials: false,
      });
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
        allowed_origins: ['https://app.example.com'],
        allow_credentials: false,
        allowed_methods: CORS_METHODS,
        allowed_headers: CORS_HEADERS,
      });
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'cors', 'key_auth']);
      const corsId = String(harness.edge.pluginForProxy(proxyId, 'cors')?.id);
      assert.ok(associatedIds(harness, proxyId).includes(corsId));

      const rewritten = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: {
            allowed_origins: ['https://app.example.com', 'https://ops.example.com'],
            allow_credentials: true,
          },
        },
      });
      assert.equal(rewritten.statusCode, 200);
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
        allowed_origins: ['https://app.example.com', 'https://ops.example.com'],
        allow_credentials: true,
        allowed_methods: CORS_METHODS,
        allowed_headers: CORS_HEADERS,
      });
      // Rewritten in place: same id, same association, one config.
      assert.equal(String(harness.edge.pluginForProxy(proxyId, 'cors')?.id), corsId);
      assert.equal(
        harness.edge.pluginsForProxy(proxyId).filter((p) => p.plugin_name === 'cors').length,
        1,
      );

      const cleared = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { cors: null },
      });
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.json<UpdateApiResponse>().api.cors, null);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);
      assert.ok(!associatedIds(harness, proxyId).includes(corsId));
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('accepts cors.origins on PATCH and still returns allowed_origins only', async () => {
      const added = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { cors: { origins: ['https://app.example'] } },
      });
      assert.equal(added.statusCode, 200, added.body);
      const cors = added.json<UpdateApiResponse>().api.cors;
      assert.deepEqual(cors, {
        allowed_origins: ['https://app.example'],
        allow_credentials: false,
      });
      assert.equal(cors !== null && 'origins' in cors, false);
      assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
        allowed_origins: ['https://app.example'],
        allow_credentials: false,
        allowed_methods: CORS_METHODS,
        allowed_headers: CORS_HEADERS,
      });
    });

    it('rejects disagreeing CORS origin keys on PATCH, naming both', async () => {
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: {
            allowed_origins: ['https://app.example'],
            origins: ['https://other.example'],
          },
        },
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
      const issues = validationIssues(response.body);
      const paths = issues.map((issue) => issue.path);
      assert.ok(paths.includes('cors.allowed_origins'), response.body);
      assert.ok(paths.includes('cors.origins'), response.body);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);
    });

    it('leaves a canonical allowed_origins PATCH unchanged', async () => {
      const added = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        },
      });
      assert.equal(added.statusCode, 200, added.body);
      assert.deepEqual(added.json<UpdateApiResponse>().api.cors, {
        allowed_origins: ['https://app.example.com'],
        allow_credentials: false,
      });
    });

    /* ── Operator tuning on the two plugin-backed settings (issue #150) ── */

    describe('cors and rate_limit are reconciled on change, not on presence', () => {
      /**
       * Publish an API that already carries both settings, then tune the two
       * gateway configs the way an operator would.
       *
       * Published rather than PATCHed so the only `api.update` row in the
       * store belongs to the save under test.
       */
      async function tunedByOperator(): Promise<{ cors: string; limiter: string }> {
        const published = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: publishPayload({
            slug: `tuned-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            rate_limit: { limit: 100, window_seconds: 60 },
            cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
          }),
        });
        assert.equal(published.statusCode, 201, published.body);
        const body = published.json<PublishApiResponse>();
        apiId = body.api.id;
        proxyId = String(body.api.ferrum_proxy_id);

        const cors = harness.edge.pluginForProxy(proxyId, 'cors');
        const limiter = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
        assert.ok(cors);
        assert.ok(limiter);
        // Straight onto the stored resources, the way a hand-edit on the
        // gateway would land: keys the portal does not model at all.
        cors.config = {
          ...(cors.config as Record<string, unknown>),
          allowed_headers: ['x-tenant'],
          max_age: 600,
        };
        limiter.config = {
          ...(limiter.config as Record<string, unknown>),
          sync_mode: 'redis',
          redis_url: 'redis://limits.internal:6379',
        };
        return { cors: String(cors.id), limiter: String(limiter.id) };
      }

      it('leaves both gateway configs untouched when the SPA replays them', async () => {
        const ids = await tunedByOperator();
        const writesBefore = harness.edge.callsTo('PUT', '/plugins/config').length;

        // Exactly what the form submits when a provider fixes a typo.
        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: {
            description: 'A typo, fixed.',
            rate_limit: { limit: 100, window_seconds: 60 },
            cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);

        assert.equal(
          harness.edge.callsTo('PUT', '/plugins/config').length,
          writesBefore,
          'an unchanged setting must not rewrite its gateway config',
        );
        assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
          allowed_origins: ['https://app.example.com'],
          allow_credentials: false,
          allowed_headers: ['x-tenant'],
          max_age: 600,
          allowed_methods: CORS_METHODS,
        });
        assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
          limit_by: 'consumer',
          expose_headers: true,
          limits: [{ scope: 'default', window_seconds: 60, max_requests: 100 }],
          sync_mode: 'redis',
          redis_url: 'redis://limits.internal:6379',
        });
        assert.equal(String(harness.edge.pluginForProxy(proxyId, 'cors')?.id), ids.cors);
        assert.equal(
          String(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.id),
          ids.limiter,
        );

        // Filtered by target: audit rows accumulate across the whole file.
        const rows = (await harness.auditRows('api.update')).filter(
          (entry) => entry.target_id === apiId,
        );
        const row = rows[0];
        assert.ok(row);
        assert.deepEqual(
          (row.details as { changed_fields?: unknown }).changed_fields,
          ['description'],
          'the log must not name two fields that did not move',
        );
      });

      it('does not re-enable a config an operator switched off', async () => {
        await tunedByOperator();
        const limiter = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
        assert.ok(limiter);
        limiter.enabled = false;

        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: {
            description: 'Still just a typo.',
            rate_limit: { limit: 100, window_seconds: 60 },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.enabled, false);
      });

      it('keeps an operator’s switch-off and trigger through a genuine change', async () => {
        // Issue #328: the replay above never writes, but a real change does,
        // and a write that carried no resource-level options re-enabled the
        // config and dropped its trigger — turning a limiter the operator had
        // parked, or scoped to POSTs, back on for every request.
        const ids = await tunedByOperator();
        const trigger = { when: { match: { method: ['POST'] } } };
        const limiter = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
        const cors = harness.edge.pluginForProxy(proxyId, 'cors');
        assert.ok(limiter);
        assert.ok(cors);
        limiter.enabled = false;
        limiter.trigger = trigger;
        cors.enabled = false;

        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: {
            rate_limit: { limit: 500, window_seconds: 60 },
            cors: { allowed_origins: ['https://ops.example.com'], allow_credentials: false },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);

        const after = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
        assert.equal(String(after?.id), ids.limiter);
        assert.deepEqual(
          (after?.config as { limits?: unknown }).limits,
          [{ scope: 'default', window_seconds: 60, max_requests: 500 }],
          'the provider’s change still lands',
        );
        assert.equal(after?.enabled, false, 'the operator’s switch-off survives');
        assert.deepEqual(after?.trigger, trigger, 'and so does the operator’s trigger');
        const corsAfter = harness.edge.pluginForProxy(proxyId, 'cors');
        assert.deepEqual((corsAfter?.config as { allowed_origins?: unknown }).allowed_origins, [
          'https://ops.example.com',
        ]);
        assert.equal(corsAfter?.enabled, false);
      });

      it('drops the portal’s X-API-Key on a switch away from key_auth', async () => {
        // Issue #328: `X-API-Key` is a header the portal adds for `key_auth`
        // itself. Told only about the provider's own extras, the merge read it
        // as an operator's and carried it forever; a genuine operator header
        // must still ride along.
        await tunedByOperator();
        const cors = harness.edge.pluginForProxy(proxyId, 'cors');
        assert.ok(cors);
        cors.config = {
          ...(cors.config as Record<string, unknown>),
          allowed_headers: [...CORS_HEADERS, 'x-tenant'],
        };

        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { auth_plugin: 'basic_auth' },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(saved.json<UpdateApiResponse>().api.auth_plugin, 'basic_auth');

        const headers = (
          harness.edge.pluginForProxy(proxyId, 'cors')?.config as { allowed_headers?: string[] }
        ).allowed_headers;
        assert.deepEqual(headers, [
          ...CORS_HEADERS.filter((header) => header !== 'X-API-Key'),
          'x-tenant',
        ]);
      });

      it('applies a genuine change, audits it, and keeps the operator keys', async () => {
        await tunedByOperator();

        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: {
            rate_limit: { limit: 500, window_seconds: 60 },
            cors: { allowed_origins: ['https://ops.example.com'], allow_credentials: true },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        const api = saved.json<UpdateApiResponse>().api;
        assert.deepEqual(api.rate_limit, { limit: 500, window_seconds: 60 });
        assert.deepEqual(api.cors, {
          allowed_origins: ['https://ops.example.com'],
          allow_credentials: true,
        });

        // The portal's keys move; the operator's ride along (issue #150's
        // "merge into the live config rather than replace it").
        assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
          limit_by: 'consumer',
          expose_headers: true,
          limits: [{ scope: 'default', window_seconds: 60, max_requests: 500 }],
          sync_mode: 'redis',
          redis_url: 'redis://limits.internal:6379',
        });
        assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'cors')?.config, {
          allowed_origins: ['https://ops.example.com'],
          allow_credentials: true,
          allowed_headers: [...CORS_HEADERS, 'x-tenant'],
          max_age: 600,
          allowed_methods: CORS_METHODS,
        });

        const rows = (await harness.auditRows('api.update')).filter(
          (entry) => entry.target_id === apiId,
        );
        const row = rows[0];
        assert.ok(row);
        const changed = (row.details as { changed_fields?: string[] }).changed_fields ?? [];
        assert.ok(changed.includes('rate_limit'));
        assert.ok(changed.includes('cors'));
      });

      it('still removes both plugins on null', async () => {
        await tunedByOperator();

        const cleared = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { rate_limit: null, cors: null },
        });
        assert.equal(cleared.statusCode, 200, cleared.body);
        assert.equal(cleared.json<UpdateApiResponse>().api.rate_limit, null);
        assert.equal(cleared.json<UpdateApiResponse>().api.cors, null);
        assert.equal(harness.edge.pluginForProxy(proxyId, 'rate_limiting'), undefined);
        assert.equal(harness.edge.pluginForProxy(proxyId, 'cors'), undefined);
        assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      });

      it('carries an operator’s priority_override through a genuine change', async () => {
        await tunedByOperator();
        const limiter = harness.edge.pluginForProxy(proxyId, 'rate_limiting');
        const cors = harness.edge.pluginForProxy(proxyId, 'cors');
        assert.ok(limiter);
        assert.ok(cors);
        limiter.priority_override = 9_000;
        cors.priority_override = 120;

        const saved = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: {
            rate_limit: { limit: 500, window_seconds: 60 },
            cors: { allowed_origins: ['https://ops.example.com'], allow_credentials: true },
          },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(
          harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.priority_override,
          9_000,
        );
        assert.equal(harness.edge.pluginForProxy(proxyId, 'cors')?.priority_override, 120);
      });
    });

    it('applies the proxy settings and resets them to the gateway defaults on null', async () => {
      const applied = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          allowed_methods: ['GET', 'DELETE'],
          timeouts: { connect_ms: 800, read_ms: 9_000, write_ms: 11_000 },
          circuit_breaker: true,
        },
      });
      assert.equal(applied.statusCode, 200, applied.body);
      const updated = applied.json<UpdateApiResponse>().api;
      assert.deepEqual(updated.allowed_methods, ['GET', 'DELETE']);
      assert.deepEqual(updated.timeouts, { connect_ms: 800, read_ms: 9_000, write_ms: 11_000 });
      assert.equal(updated.circuit_breaker, true);

      const proxy = storedProxy(harness, proxyId);
      assert.deepEqual(proxy.allowed_methods, ['GET', 'DELETE']);
      assert.equal(proxy.backend_connect_timeout_ms, 800);
      assert.equal(proxy.backend_read_timeout_ms, 9_000);
      assert.equal(proxy.backend_write_timeout_ms, 11_000);
      assert.equal((proxy.circuit_breaker as Record<string, unknown>).failure_threshold, 5);

      const cleared = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { allowed_methods: null, timeouts: null, circuit_breaker: false },
      });
      assert.equal(cleared.statusCode, 200, cleared.body);
      assert.equal(cleared.json<UpdateApiResponse>().api.allowed_methods, null);
      assert.equal(cleared.json<UpdateApiResponse>().api.timeouts, null);

      // `PUT /proxies/{id}` echoes the document, so "back to the default" has
      // to be written as a value — omitting the key would keep 800 / 9000.
      const reset = storedProxy(harness, proxyId);
      assert.equal(reset.allowed_methods, null);
      assert.equal(reset.backend_connect_timeout_ms, 5_000);
      assert.equal(reset.backend_read_timeout_ms, 30_000);
      assert.equal(reset.backend_write_timeout_ms, 30_000);
      assert.equal(reset.circuit_breaker, null);
    });

    it('audits a database-equal PATCH that repairs drifted proxy settings', async () => {
      const settings = {
        allowed_methods: ['GET', 'DELETE'],
        timeouts: { connect_ms: 800, read_ms: 9_000, write_ms: 11_000 },
      };
      const applied = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: settings,
      });
      assert.equal(applied.statusCode, 200, applied.body);

      const proxy = storedProxy(harness, proxyId);
      proxy.allowed_methods = ['GET'];
      proxy.backend_connect_timeout_ms = 100;
      proxy.backend_read_timeout_ms = 200;
      proxy.backend_write_timeout_ms = 300;
      const auditIdsBefore = await auditIds(harness, 'api.update');

      const repaired = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: settings,
      });
      assert.equal(repaired.statusCode, 200, repaired.body);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_methods, ['GET', 'DELETE']);
      assert.equal(storedProxy(harness, proxyId).backend_connect_timeout_ms, 800);
      assert.equal(storedProxy(harness, proxyId).backend_read_timeout_ms, 9_000);
      assert.equal(storedProxy(harness, proxyId).backend_write_timeout_ms, 11_000);

      const added = await auditRowsSince(harness, 'api.update', auditIdsBefore);
      assert.equal(added.length, 1);
      assert.deepEqual(added[0]?.details, {
        changed_fields: [],
        gateway_reconciled: true,
        // A drift repair writes the gateway, so it records what admitted it.
        egress_profile: 'public-guaranteed',
        enforcement_scope: 'local-data-plane',
      });
    });

    it('writes nothing when a PATCH replays settings the proxy never carried', async () => {
      // Published without timeouts or a method list, so the proxy carries
      // neither field and the gateway is applying its own defaults. Replaying
      // the catalog's `null`s asks for exactly what is already running: an
      // absent field is the default, not drift, so there is no whole-resource
      // replace to make and no repair to bill to the audit trail.
      const before = storedProxy(harness, proxyId);
      assert.equal(before.allowed_methods, undefined);
      assert.equal(before.backend_connect_timeout_ms, undefined);
      const auditIdsBefore = await auditIds(harness, 'api.update');

      const replayed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { cors: null, allowed_methods: null, timeouts: null },
      });
      assert.equal(replayed.statusCode, 200, replayed.body);

      // A `PUT` would have written the defaults out as values — see the reset
      // above — so their continued absence is the proof that none was issued.
      const after = storedProxy(harness, proxyId);
      assert.equal(after.allowed_methods, undefined);
      assert.equal(after.backend_connect_timeout_ms, undefined);
      assert.equal(after.backend_read_timeout_ms, undefined);
      assert.equal(after.backend_write_timeout_ms, undefined);
      assert.deepEqual(await auditRowsSince(harness, 'api.update', auditIdsBefore), []);
    });

    it('does not overwrite an operator-tuned breaker when its boolean is replayed', async () => {
      const proxy = storedProxy(harness, proxyId);
      proxy.circuit_breaker = {
        failure_threshold: 99,
        timeout_seconds: 300,
        trip_on_connection_errors: true,
      };

      const putsBeforeDisabledReplay = harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length;
      const auditsBeforeDisabledReplay = (await harness.auditRows('api.update')).length;
      const disabledReplay = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { circuit_breaker: false },
      });
      assert.equal(disabledReplay.statusCode, 200, disabledReplay.body);
      assert.deepEqual(storedProxy(harness, proxyId).circuit_breaker, {
        failure_threshold: 99,
        timeout_seconds: 300,
        trip_on_connection_errors: true,
      });
      assert.equal(
        harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length,
        putsBeforeDisabledReplay,
      );
      assert.equal((await harness.auditRows('api.update')).length, auditsBeforeDisabledReplay);

      const enabled = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { circuit_breaker: true },
      });
      assert.equal(enabled.statusCode, 200, enabled.body);
      const tuned = storedProxy(harness, proxyId);
      tuned.circuit_breaker = {
        failure_threshold: 77,
        timeout_seconds: 240,
        trip_on_connection_errors: false,
      };

      const putsBeforeEnabledReplay = harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length;
      const auditsBeforeEnabledReplay = (await harness.auditRows('api.update')).length;
      const enabledReplay = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { circuit_breaker: true },
      });
      assert.equal(enabledReplay.statusCode, 200, enabledReplay.body);
      assert.deepEqual(storedProxy(harness, proxyId).circuit_breaker, {
        failure_threshold: 77,
        timeout_seconds: 240,
        trip_on_connection_errors: false,
      });
      assert.equal(
        harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length,
        putsBeforeEnabledReplay,
      );
      assert.equal((await harness.auditRows('api.update')).length, auditsBeforeEnabledReplay);
    });

    it('reconciles auth-only CORS changes and removes only portal-owned extra headers', async () => {
      const configured = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          auth_plugin: 'basic_auth',
          cors: {
            allowed_origins: ['https://app.example.com'],
            allowed_headers: ['X-Portal'],
          },
        },
      });
      assert.equal(configured.statusCode, 200, configured.body);
      const plugin = harness.edge.pluginForProxy(proxyId, 'cors');
      assert.ok(plugin);
      const settings = plugin.config as Record<string, unknown>;
      settings.allowed_headers = [...(settings.allowed_headers as string[]), 'X-Operator'];
      settings.max_age = 600;
      plugin.priority_override = 90;

      const changed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'key_auth' },
      });
      assert.equal(changed.statusCode, 200, changed.body);
      const authConfig = harness.edge.pluginForProxy(proxyId, 'cors')?.config;
      assert.match(
        mockCorsPreflight(authConfig as Record<string, unknown>)['access-control-allow-headers'] ??
          '',
        X_API_KEY,
      );

      const cleared = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: { allowed_origins: ['https://app.example.com'], allowed_headers: [] },
        },
      });
      assert.equal(cleared.statusCode, 200, cleared.body);
      const live = harness.edge.pluginForProxy(proxyId, 'cors');
      const headers = mockCorsPreflight(live?.config as Record<string, unknown>);
      assert.match(headers['access-control-allow-headers'] ?? '', X_OPERATOR);
      assert.doesNotMatch(headers['access-control-allow-headers'] ?? '', X_PORTAL);
      assert.equal((live?.config as Record<string, unknown>).max_age, 600);
      assert.equal(live?.priority_override, 90);
    });

    it('re-derives OPTIONS and the WS origins when CORS arrives later and leaves', async () => {
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { allowed_methods: ['GET'] },
      });
      assert.deepEqual(storedProxy(harness, proxyId).allowed_methods, ['GET']);
      // Publishing already wrote the (empty) WS allow-list, so the check is off.
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, []);

      // The provider adds CORS without touching the method list; the preflight
      // still has to survive the 405 check that runs before every plugin.
      const withCors = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: {
            allowed_origins: ['https://app.example.com'],
            allow_credentials: false,
            enforce_websocket_origins: true,
          },
        },
      });
      assert.equal(withCors.statusCode, 200, withCors.body);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_methods, ['GET', 'OPTIONS']);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, [
        'https://app.example.com',
      ]);
      assert.deepEqual(
        withCors.json<UpdateApiResponse>().api.allowed_methods,
        ['GET'],
        'the row still carries only what the provider chose',
      );

      const withoutCors = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { cors: null },
      });
      assert.equal(withoutCors.statusCode, 200);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_methods, ['GET']);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_ws_origins, []);
    });

    it('rolls the proxy settings back when a later step of the PATCH fails', async () => {
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          allowed_methods: ['GET'],
          timeouts: { connect_ms: 800, read_ms: 9_000, write_ms: 11_000 },
        },
      });

      // The settings write is the last gateway call of a PATCH, so the row
      // update is the step whose failure has to unwind it.
      const assertUpdateFailed = failNextApiUpdate(harness, 'database is gone', restorations);
      const failed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          allowed_methods: ['GET', 'POST', 'DELETE'],
          timeouts: { connect_ms: 250, read_ms: 500, write_ms: 750 },
          circuit_breaker: true,
        },
      });
      assertUpdateFailed();
      assert.notEqual(failed.statusCode, 200);

      const proxy = storedProxy(harness, proxyId);
      assert.deepEqual(proxy.allowed_methods, ['GET']);
      assert.equal(proxy.backend_connect_timeout_ms, 800);
      assert.equal(proxy.backend_read_timeout_ms, 9_000);
      assert.equal(proxy.backend_write_timeout_ms, 11_000);
      assert.equal(proxy.circuit_breaker, null, 'a breaker that was never there stays absent');
    });

    it('leaves operator-set proxy fields alone when the PATCH does not name them', async () => {
      enrichProxy(harness, proxyId);
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { allowed_methods: ['GET'], circuit_breaker: true },
      });
      assert.equal(response.statusCode, 200, response.body);
      // `backend_read_timeout_ms` is one of the enriched fields: a PATCH that
      // says nothing about timeouts must not reset it to Edge's default.
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(storedProxy(harness, proxyId).allowed_methods, ['GET']);
    });

    it('swaps the auth plugin and records that old credentials stop working', async () => {
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'jwt_auth' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json<UpdateApiResponse>().api.auth_plugin, 'jwt_auth');

      assert.equal(harness.edge.pluginForProxy(proxyId, 'key_auth'), undefined);
      assert.ok(harness.edge.pluginForProxy(proxyId, 'jwt_auth'));
      // The swap has to move the association too, or the gateway would run
      // neither the outgoing plugin nor its replacement.
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'jwt_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      const row = (await harness.auditRows('api.update')).find(
        (entry) => entry.target_id === apiId,
      );
      assert.ok(row);
      assert.equal(row.details.previous_auth_plugin, 'key_auth');
      assert.equal(row.details.previous_credential_type, 'keyauth');
      assert.equal(row.details.existing_credentials_invalidated, true);
    });

    it('never leaves the proxy without an auth plugin when the swap fails', async () => {
      // 1. The replacement cannot be attached. The incumbent must not have been
      //    removed in anticipation — that is the window in which the proxy
      //    fronts the upstream with no authentication at all.
      harness.edge.queueFailure(
        500,
        { error: 'edge rejected the plugin' },
        '/plugins/config',
        'POST',
      );
      const attachFails = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'jwt_auth' },
      });
      assert.notEqual(attachFails.statusCode, 200);
      assert.ok(harness.edge.pluginForProxy(proxyId, 'key_auth'), 'the original is still live');
      assert.equal(harness.edge.pluginForProxy(proxyId, 'jwt_auth'), undefined);
      assert.deepEqual(
        effectiveNames(harness, proxyId),
        ['access_control', 'key_auth'],
        'the gateway is still enforcing the incumbent, not merely storing it',
      );

      // 2. The replacement attaches but the incumbent cannot be removed. The
      //    new plugin is rolled back, leaving exactly the original.
      harness.edge.queueFailure(500, { error: 'edge is busy' }, '/plugins/config/', 'DELETE');
      const deleteFails = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'jwt_auth' },
      });
      assert.notEqual(deleteFails.statusCode, 200);
      assert.ok(harness.edge.pluginForProxy(proxyId, 'key_auth'), 'the original is still live');
      assert.equal(
        harness.edge.pluginForProxy(proxyId, 'jwt_auth'),
        undefined,
        'the half-attached replacement is compensated away',
      );
      assert.deepEqual(
        effectiveNames(harness, proxyId),
        ['access_control', 'key_auth'],
        'at no point does the proxy end up with no auth plugin the gateway runs',
      );
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      const api = await harness.store.apis.findById(apiId);
      assert.equal(api?.auth_plugin, 'key_auth', 'the portal still describes what Edge enforces');
    });

    it('restores the previous auth plugin when the Nexus row update fails', async () => {
      const assertUpdateFailed = failNextApiUpdate(harness, 'database is gone', restorations);

      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'jwt_auth' },
      });
      assertUpdateFailed();
      assert.notEqual(response.statusCode, 200);

      assert.ok(
        harness.edge.pluginForProxy(proxyId, 'key_auth'),
        'the plugin deleted mid-swap is put back',
      );
      assert.equal(harness.edge.pluginForProxy(proxyId, 'jwt_auth'), undefined);
      const authPlugins = harness.edge
        .pluginsForProxy(proxyId)
        .filter((plugin) => plugin.plugin_name === 'key_auth' || plugin.plugin_name === 'jwt_auth');
      assert.equal(authPlugins.length, 1, 'exactly one auth plugin, the original');
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));

      const api = await harness.store.apis.findById(apiId);
      assert.equal(api?.auth_plugin, 'key_auth');
    });

    it('repoints the proxy backend when a new upstream_url is supplied', async () => {
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'http://moved.example.com:9100/base' },
      });
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.equal(proxy?.backend_host, 'moved.example.com');
      assert.equal(proxy?.backend_port, 9100);
      assert.equal(proxy?.backend_path, '/base');
    });

    it('writes nothing when a PATCH replays the live upstream', async () => {
      const api = await harness.store.apis.findById(apiId);
      assert.ok(api?.upstream_url);
      const before = storedProxy(harness, proxyId);
      assert.equal(before.backend_host, 'billing.example.com');
      const putsBefore = harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length;
      const auditIdsBefore = await auditIds(harness, 'api.update');

      const replayed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: api.upstream_url },
      });
      assert.equal(replayed.statusCode, 200, replayed.body);

      // A matching live backend is not a move: no whole-resource replace, no
      // undo, and nothing to bill to the audit trail.
      assert.equal(harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length, putsBefore);
      assert.equal(storedProxy(harness, proxyId).backend_host, 'billing.example.com');
      assert.deepEqual(await auditRowsSince(harness, 'api.update', auditIdsBefore), []);
    });

    it('audits a database-equal PATCH that repairs a drifted upstream', async () => {
      const api = await harness.store.apis.findById(apiId);
      assert.ok(api?.upstream_url);
      const proxy = storedProxy(harness, proxyId);
      proxy.backend_host = 'elsewhere.example.com';
      proxy.backend_port = 9000;
      const auditIdsBefore = await auditIds(harness, 'api.update');

      const repaired = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: api.upstream_url },
      });
      assert.equal(repaired.statusCode, 200, repaired.body);
      assert.equal(storedProxy(harness, proxyId).backend_host, 'billing.example.com');
      assert.equal(storedProxy(harness, proxyId).backend_port, 8443);
      assert.equal(storedProxy(harness, proxyId).backend_scheme, 'https');
      assert.equal(storedProxy(harness, proxyId).backend_path, '/v2');

      const added = await auditRowsSince(harness, 'api.update', auditIdsBefore);
      assert.equal(added.length, 1);
      assert.deepEqual(added[0]?.details, {
        changed_fields: [],
        gateway_reconciled: true,
        // A drift repair writes the gateway, so it records what admitted it.
        egress_profile: 'public-guaranteed',
        enforcement_scope: 'local-data-plane',
      });
    });

    it('records the normalized upstream on the row and stamps it updated', async () => {
      const before = await harness.store.apis.findById(apiId);
      assert.ok(before);

      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'HTTP://Moved.Example.com/base/' },
      });
      assert.equal(response.statusCode, 200, response.body);
      const api = response.json<UpdateApiResponse>().api;

      // Canonical, not however the provider typed it: lowercased host, the
      // scheme's default port made explicit, no trailing slash.
      assert.equal(api.upstream_url, 'http://moved.example.com:80/base');
      assert.ok(
        new Date(api.updated_at).getTime() > new Date(before.updated_at).getTime(),
        'the row is stamped when the gateway moves',
      );
    });

    it('clears a stale backend_path when the new upstream has none', async () => {
      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'https://first.example.com:8443/v2' },
      });
      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_path, '/v2');

      await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'https://second.example.com:8443' },
      });
      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.equal(proxy?.backend_host, 'second.example.com');
      assert.equal(
        proxy?.backend_path,
        null,
        'a merge must not leave the previous host’s base path behind',
      );
    });

    it('preserves operator-set proxy fields and associations across a repoint', async () => {
      enrichProxy(harness, proxyId);
      const associatedBefore = associatedIds(harness, proxyId);
      assert.equal(associatedBefore.length, 2);

      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'https://moved.example.com:9443/v3' },
      });
      assert.equal(response.statusCode, 200, response.body);

      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.equal(proxy?.backend_host, 'moved.example.com');
      assert.equal(proxy?.backend_port, 9443);
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(associatedIds(harness, proxyId), associatedBefore);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
    });

    it('puts the backend back without dropping a later plugin change’s undo', async () => {
      enrichProxy(harness, proxyId);
      const assertUpdateFailed = failNextApiUpdate(harness, 'database is gone', restorations);

      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          upstream_url: 'https://moved.example.com:9443',
          rate_limit: { limit: 7, window_seconds: 60 },
        },
      });
      assertUpdateFailed();
      assert.notEqual(response.statusCode, 200);

      const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
      assert.equal(proxy?.backend_host, 'billing.example.com', 'the backend is rewound');
      assert.equal(proxy?.backend_path, '/v2');
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('refuses to repoint the proxy at a private upstream', async () => {
      const proxyBefore = harness.edge.proxies.get(`nexus/${proxyId}`);
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { upstream_url: 'http://10.0.0.5:9100' },
      });
      assert.equal(response.statusCode, 400);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');
      assert.deepEqual(harness.edge.proxies.get(`nexus/${proxyId}`), proxyBefore);
    });

    it('retires an API without touching the gateway, and hides it from the catalog', async () => {
      const before = harness.edge.pluginsForProxy(proxyId).length;
      const enforcedBefore = effectiveNames(harness, proxyId);
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { status: 'retired' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json<UpdateApiResponse>().api.status, 'retired');

      // The proxy and its plugins are deliberately left alone — both the
      // configs that exist and the ones the gateway actually runs.
      assert.ok(harness.edge.proxies.get(`nexus/${proxyId}`));
      assert.equal(harness.edge.pluginsForProxy(proxyId).length, before);
      assert.deepEqual(effectiveNames(harness, proxyId), enforcedBefore);

      const catalog = await harness.authed(client, { method: 'GET', url: '/api/catalog' });
      const slugs = catalog.json<CatalogListResponse>().items.map((api) => api.id);
      assert.ok(!slugs.includes(apiId), 'a retired API must not appear in a client catalog');

      const row = (await harness.auditRows('api.retire')).find((e) => e.target_id === apiId);
      assert.ok(row, 'retiring writes an api.retire audit row');
      assert.equal(row.details.gateway_untouched, true);
    });

    it('refuses an update from a provider who does not own the API', async () => {
      const response = await harness.authed(otherProvider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { description: 'not mine' },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(errorCode(response.body), 'FORBIDDEN');
    });

    it('lets an admin update somebody else’s API', async () => {
      const response = await harness.authed(founder, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { description: 'reviewed by the platform team' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(
        response.json<UpdateApiResponse>().api.description,
        'reviewed by the platform team',
      );
    });
  });

  describe('spec revisions', () => {
    it('stores a new current revision and follows the document’s server change', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-follow',
          spec: specWithServer('https://v1.example.com:8443'),
        }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host, 'v1.example.com');

      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: specWithServer('https://v2.example.com:8443', '3.0.0') },
      });
      assert.equal(response.statusCode, 200);
      const body = response.json<UpdateApiSpecResponse>();
      assert.equal(body.spec.is_current, true);
      assert.equal(body.spec.parsed_version, '3.0.0');
      assert.equal(body.api.version, '3.0.0');

      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host, 'v2.example.com');

      // The previous revision is retained but is no longer current.
      const specs = await harness.store.apiSpecs.list({ api_id: apiId });
      assert.equal(specs.total, 2);
      assert.equal(specs.items.filter((spec) => spec.is_current).length, 1);

      const row = (await harness.auditRows('api.spec_update')).find((e) => e.target_id === apiId);
      assert.equal(row?.details.backend_updated, true);
      assert.equal(
        body.api.upstream_url,
        'https://v2.example.com:8443',
        'the recorded upstream follows the gateway',
      );
    });

    it('preserves operator fields and plugin associations when the proxy follows a spec', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-follow-preserve',
          spec: specWithServer('https://v1.example.com:8443'),
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'cors', 'key_auth']);

      enrichProxy(harness, proxyId);
      const associatedBefore = associatedIds(harness, proxyId);

      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('https://v2.example.com:8443', '3.0.0') },
      });
      assert.equal(response.statusCode, 200, response.body);

      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host, 'v2.example.com');
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(associatedIds(harness, proxyId), associatedBefore);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'cors', 'key_auth']);
      assert.equal(
        response.json<UpdateApiSpecResponse>().api.upstream_url,
        'https://v2.example.com:8443',
      );
    });

    it('leaves an explicitly-pinned backend alone when the document moves', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-pinned',
          spec: specWithServer('https://v1.example.com:8443'),
          upstream_url: 'https://pinned.example.com:8443',
        }),
      });
      const api = published.json<PublishApiResponse>().api;

      await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('https://v2.example.com:8443') },
      });
      assert.equal(
        harness.edge.proxies.get(`nexus/${String(api.ferrum_proxy_id)}`)?.backend_host,
        'pinned.example.com',
      );
      assert.equal(
        (await harness.store.apis.findById(api.id))?.upstream_url,
        'https://pinned.example.com:8443',
        'a pinned backend keeps its recorded upstream when the document moves',
      );
    });

    it('refuses a revision that would move a following proxy to a private host', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-follow-private',
          spec: specWithServer('https://v1.example.com:8443'),
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);

      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('http://10.1.1.1:8443', '3.0.0') },
      });
      assert.equal(response.statusCode, 400);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');
      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host, 'v1.example.com');
      const specs = await harness.store.apiSpecs.list({ api_id: api.id });
      assert.equal(specs.items.length, 1, 'the rejected revision was not stored');
    });

    it('stores a revision with a private servers[0] when the backend is pinned', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-pinned-private',
          spec: specWithServer('https://v1.example.com:8443'),
          upstream_url: 'https://pinned.example.com:8443',
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;

      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('http://10.1.1.1:8443', '3.0.0') },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(
        harness.edge.proxies.get(`nexus/${String(api.ferrum_proxy_id)}`)?.backend_host,
        'pinned.example.com',
      );
    });

    it('rejects an invalid revision and keeps the previous one current', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'spec-reject' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;

      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: '{"swagger":"2.0","info":{"title":"x","version":"1"}}' },
      });
      assert.equal(response.statusCode, 400);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');

      const current = await harness.store.apiSpecs.findCurrentByApi(apiId);
      assert.equal(current?.parsed_version, '2.4.0');
    });

    it('keeps the previous revision current when the Edge backend move fails', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-edge-fails',
          spec: specWithServer('https://v1.example.com:8443'),
        }),
      });
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);

      // The revision used to become current *before* the proxy was repointed,
      // so this left version 2 in the catalog and version 1 on the gateway.
      harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT');
      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('https://v2.example.com:8443', '3.0.0') },
      });
      assert.notEqual(response.statusCode, 200);

      assert.equal(
        harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host,
        'v1.example.com',
        'the gateway never moved',
      );
      const specs = await harness.store.apiSpecs.list({ api_id: api.id });
      assert.equal(specs.total, 1, 'no revision was stored');
      assert.equal(specs.items[0]?.is_current, true);
      assert.equal((await harness.store.apis.findById(api.id))?.version, '2.4.0');
    });

    it('restores the previous backend when the new revision cannot be persisted', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'spec-store-fails',
          spec: specWithServer('https://v1.example.com:8443'),
        }),
      });
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);

      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(
        harness,
        'database is gone',
        restorations,
        1,
      );
      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: specWithServer('https://v2.example.com:8443', '3.0.0') },
      });
      assert.equal(response.statusCode, 500, response.body);
      assertTransactionFailed();
      assert.ok(
        edgeWroteSince(harness, before, 'v2.example.com'),
        'the backend was moved before the store failed',
      );

      assert.equal(
        harness.edge.proxies.get(`nexus/${proxyId}`)?.backend_host,
        'v1.example.com',
        'the backend that was moved for the failed revision is put back',
      );
      const specs = await harness.store.apiSpecs.list({ api_id: api.id });
      assert.equal(specs.total, 1);
      assert.equal(specs.items[0]?.parsed_version, '1.0.0');
      assert.equal(
        (await harness.store.apis.findById(api.id))?.upstream_url,
        'https://v1.example.com:8443',
        'the recorded upstream rolls back with the revision',
      );
    });
  });

  describe('deletion', () => {
    it('takes the proxy down before its plugin configs, and leaves nothing behind', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'teardown',
          rate_limit: { limit: 9, window_seconds: 60 },
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      assert.equal(harness.edge.pluginsForProxy(proxyId).length, 4);

      const response = await harness.authed(provider, {
        method: 'DELETE',
        url: `/api/apis/${api.id}`,
      });
      assert.equal(response.statusCode, 200, response.body);

      // Deleting a plugin config first would strip its association — Edge's
      // `DELETE /plugins/config/{id}` clears the junction rows rather than
      // refusing — and leave a live, unauthenticated proxy for the rest of the
      // teardown. So the proxy goes first and cascades the rest.
      const deletes = harness.edge.callsTo('DELETE', '/');
      const proxyAt = deletes.findIndex((call) => call.path === `/proxies/${proxyId}`);
      const firstConfigAt = deletes.findIndex((call) => call.path.startsWith('/plugins/config/'));
      assert.notEqual(proxyAt, -1, 'the proxy was deleted');
      if (firstConfigAt !== -1) {
        assert.ok(proxyAt < firstConfigAt, 'the proxy is deleted before any of its plugin configs');
      }

      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`), undefined);
      assert.equal(harness.edge.pluginsForProxy(proxyId).length, 0);
      assert.deepEqual(effectiveNames(harness, proxyId), []);
      assert.equal(await harness.store.apis.findById(api.id), null);
    });

    it('never issues a delete for an operator config on the proxy', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'teardown-operator' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      const owned = harness.edge.pluginsForProxy(proxyId).map((config) => String(config.id));
      assert.ok(owned.length > 0);
      const operatorId = 'operator-limiter';
      harness.edge.pluginConfigs.set(`nexus/${operatorId}`, {
        id: operatorId,
        namespace: 'nexus',
        plugin_name: 'rate_limiting',
        scope: 'proxy',
        proxy_id: proxyId,
        enabled: true,
        config: {},
      });

      const response = await harness.authed(provider, {
        method: 'DELETE',
        url: `/api/apis/${api.id}`,
      });
      assert.equal(response.statusCode, 200, response.body);

      const swept = harness.edge
        .callsTo('DELETE', '/plugins/config/')
        .map((call) => call.path.slice('/plugins/config/'.length));
      assert.ok(!swept.includes(operatorId), 'the operator config is never named in a delete');
      for (const id of owned) assert.ok(swept.includes(id), `the owned config ${id} is swept`);
    });
  });

  describe('test consumers', () => {
    it('revokes a test credential issued while an auth swap is saving its API row', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-swap-race' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const saveApi = harness.store.apis.update.bind(harness.store.apis);
      let interleaved = false;
      harness.store.apis.update = async (...args) => {
        if (!interleaved) {
          interleaved = true;
          const issued = await harness.authed(provider, {
            method: 'POST',
            url: `/api/apis/${apiId}/test-consumer`,
            payload: {},
          });
          assert.equal(issued.statusCode, 201, issued.body);
        }
        return saveApi(...args);
      };

      const swapped = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { auth_plugin: 'jwt_auth' },
      });
      harness.store.apis.update = saveApi;
      assert.equal(swapped.statusCode, 200, swapped.body);

      const registered = await harness.store.gatewayIdentities.findByUsername(
        'nexus',
        `nexus-test-${apiId}`,
      );
      assert.ok(registered?.ferrum_consumer_id);
      const rows = await harness.store.credentials.listByConsumer(registered.ferrum_consumer_id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'revoked');
    });

    it('retires the issued row when conflict revocation fails but consumer deletion succeeds', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-swap-revoke-failure' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const issue = harness.services.credentials.issueForConsumer.bind(
        harness.services.credentials,
      );
      const realRevoke = harness.services.credentials.revokeInvalidated.bind(
        harness.services.credentials,
      );
      let credentialId: string | null = null;
      let failFirstRevoke = true;
      harness.services.credentials.issueForConsumer = async (...args) => {
        const result = await issue(...args);
        credentialId = result.credential.id;
        const api = await harness.store.apis.findById(apiId);
        assert.ok(api);
        await harness.store.apis.update(apiId, { auth_plugin: 'basic_auth' });
        return result;
      };
      harness.services.credentials.revokeInvalidated = async (...args) => {
        if (failFirstRevoke) {
          failFirstRevoke = false;
          throw new Error('Edge refused credential removal');
        }
        return realRevoke(...args);
      };

      const response = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      harness.services.credentials.issueForConsumer = issue;
      harness.services.credentials.revokeInvalidated = realRevoke;
      assert.equal(response.statusCode, 409, response.body);
      assert.ok(credentialId);
      assert.equal((await harness.store.credentials.findById(credentialId))?.status, 'revoked');
      assert.equal(harness.edge.consumerByUsername(`nexus-test-${apiId}`), undefined);
      assert.ok(
        (await harness.auditRows('credential.revoke')).some(
          (row) => row.target_id === credentialId,
        ),
      );
    });

    it('creates a consumer in the API’s ACL group with a show-once credential', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;

      const response = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      assert.equal(response.statusCode, 201);
      const body = response.json<CreateTestConsumerResponse>();
      assert.equal(body.consumer_username, `nexus-test-${apiId}`);
      assert.equal(body.secret.type, 'keyauth');
      assert.ok(body.secret.key && body.secret.key.length > 20);
      assert.equal(body.credential.last4, body.secret.key.slice(-4));

      const stored = harness.edge.consumerByUsername(`nexus-test-${apiId}`);
      assert.ok(stored);
      assert.deepEqual(stored.acl_groups, [aclGroupForApi(apiId)]);
      assert.equal(stored.credentials.keyauth?.length, 1);
      assert.equal(stored.credentials.keyauth?.[0]?.key, body.secret.key);

      const row = (await harness.auditRows('test_consumer.create')).find(
        (entry) => entry.target_id === apiId,
      );
      assert.equal(row?.details.replaced, false);
    });

    it('replaces the previous test consumer rather than stacking credentials', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-replace', auth_plugin: 'basic_auth' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;

      const first = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      const firstBody = first.json<CreateTestConsumerResponse>();
      assert.equal(firstBody.secret.type, 'basicauth');
      // Basic auth is keyed on the *consumer* username — Edge has no
      // per-credential username field.
      assert.equal(firstBody.secret.username, `nexus-test-${apiId}`);
      assert.ok(firstBody.secret.password);

      const second = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      assert.equal(second.statusCode, 201);
      const secondBody = second.json<CreateTestConsumerResponse>();
      assert.notEqual(secondBody.secret.password, firstBody.secret.password);

      const stored = harness.edge.consumerByUsername(`nexus-test-${apiId}`);
      assert.equal(stored?.credentials.basicauth?.length, 1, 'the old consumer was replaced');
      assert.equal(
        stored?.credentials.basicauth?.[0]?.password_hash,
        mockBasicPasswordHash(secondBody.secret.password!),
      );

      const row = (await harness.auditRows('test_consumer.create')).find(
        (entry) => entry.target_id === apiId && entry.details.replaced === true,
      );
      assert.ok(row, 'the replacement is recorded as such');
    });

    it('rotates a test credential on the test consumer and says so', async () => {
      // Issue #329: the rotation response used to name the *account's*
      // consumer whatever the credential's own was, pointing the provider at
      // an identity the new secret does not live on.
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-rotate' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const created = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      assert.equal(created.statusCode, 201, created.body);
      const credential = created.json<CreateTestConsumerResponse>().credential;

      const rotated = await harness.authed(provider, {
        method: 'POST',
        url: `/api/credentials/${credential.id}/rotate`,
        payload: {},
      });
      assert.equal(rotated.statusCode, 200, rotated.body);
      const body = rotated.json<RotateCredentialResponse>();
      assert.equal(body.consumer_username, `nexus-test-${apiId}`);
      const stored = harness.edge.consumerByUsername(`nexus-test-${apiId}`);
      assert.deepEqual(
        stored?.credentials.keyauth?.map((entry) => entry.key),
        [body.secret.key],
      );
    });

    it('revokes the credential rows of the consumer it replaced', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-rows' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const username = `nexus-test-${apiId}`;

      await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      const firstConsumerId = harness.edge.consumerByUsername(username)?.id;
      assert.ok(firstConsumerId);

      const second = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      assert.equal(second.statusCode, 201);
      const secondBody = second.json<CreateTestConsumerResponse>();
      const secondConsumerId = harness.edge.consumerByUsername(username)?.id;
      assert.ok(secondConsumerId);
      assert.notEqual(secondConsumerId, firstConsumerId, 'the consumer really was replaced');

      // The deleted consumer's credential can never authenticate again, so its
      // row must not still read `active` on the provider's credentials page.
      const orphaned = await harness.store.credentials.listByConsumer(firstConsumerId);
      assert.equal(orphaned.length, 1);
      assert.equal(orphaned[0]?.status, 'revoked');

      const live = await harness.store.credentials.list({ status: 'active' }, { limit: 200 });
      const forThisApi = live.items.filter((row) =>
        [firstConsumerId, secondConsumerId].includes(row.ferrum_consumer_id),
      );
      assert.equal(forThisApi.length, 1, 'exactly one usable test credential exists');
      assert.equal(forThisApi[0]?.id, secondBody.credential.id);

      const row = (await harness.auditRows('test_consumer.create')).find(
        (entry) => entry.target_id === apiId && entry.details.replaced === true,
      );
      assert.equal(row?.details.revoked_credentials, 1);
    });

    it('refuses a test consumer on somebody else’s API', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'testcon-guard' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const response = await harness.authed(otherProvider, {
        method: 'POST',
        url: `/api/apis/${apiId}/test-consumer`,
        payload: {},
      });
      assert.equal(response.statusCode, 403);
    });
  });

  describe('listing and detail', () => {
    it('scopes a provider to their own APIs and lets an admin see all of them', async () => {
      harness.edge.reset();
      await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'mine-a' }),
      });
      await harness.authed(otherProvider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ name: 'Theirs', slug: 'theirs-a' }),
      });

      const own = await harness.authed(provider, { method: 'GET', url: '/api/apis' });
      const ownSlugs = own.json<ListApisResponse>().items.map((api) => api.slug);
      assert.ok(ownSlugs.includes('mine-a'));
      assert.ok(!ownSlugs.includes('theirs-a'));

      const all = await harness.authed(founder, { method: 'GET', url: '/api/apis' });
      const allSlugs = all.json<ListApisResponse>().items.map((api) => api.slug);
      assert.ok(allSlugs.includes('mine-a') && allSlugs.includes('theirs-a'));

      const adminMine = await harness.authed(founder, {
        method: 'GET',
        url: '/api/apis?mine=true',
      });
      assert.equal(adminMine.json<ListApisResponse>().total, 0);
    });

    it('reports request and grant counters on the detail endpoint', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'counters' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;

      await harness.authed(client, {
        method: 'POST',
        url: '/api/access-requests',
        payload: { api_id: apiId, justification: 'Integrating billing.' },
      });

      const response = await harness.authed(provider, { method: 'GET', url: `/api/apis/${apiId}` });
      assert.equal(response.statusCode, 200);
      const body = response.json<GetApiResponse>();
      assert.equal(body.stats.pending_requests, 1);
      assert.equal(body.stats.active_grants, 0);
      assert.equal(body.stats.total_requests, 1);
      assert.equal(body.spec?.parsed_title, 'Billing API');
    });
    it('returns the recorded upstream and CORS policy on the detail endpoint', async () => {
      harness.edge.reset();
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'detail-cors',
          upstream_url: 'http://override.example.com:8080/base',
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: true },
        }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;

      const response = await harness.authed(provider, { method: 'GET', url: `/api/apis/${apiId}` });
      assert.equal(response.statusCode, 200);
      const body = response.json<GetApiResponse>();
      assert.equal(body.api.upstream_url, 'http://override.example.com:8080/base');
      assert.deepEqual(body.api.cors, {
        allowed_origins: ['https://app.example.com'],
        allow_credentials: true,
      });
    });
  });
  /**
   * Issue #38: the uploaded document used to be catalog metadata only, so a
   * request to a path the spec never declared proxied straight through. Issue
   * #49: the fix attached a hand-built `openapi_validator`, which every real
   * gateway refuses — Edge generates that plugin from an imported document or
   * not at all. A `routes` API's proxy is therefore created by the spec
   * importer, and these tests assert the document Nexus submits rather than a
   * plugin body it composes.
   */
  describe('OpenAPI enforcement', () => {
    /** The document Nexus submitted to `POST`/`PUT /api-specs` for a proxy. */
    function submittedDocument(proxyId: string): Record<string, unknown> {
      const spec = harness.edge.apiSpecForProxy(proxyId);
      assert.ok(spec, `expected proxy ${proxyId} to be owned by an api_spec`);
      return spec.document;
    }

    /** The validator config the gateway generated for a proxy. */
    function validatorConfig(proxyId: string): Record<string, unknown> | undefined {
      return harness.edge.pluginForProxy(proxyId, 'openapi_validator')?.config as
        Record<string, unknown> | undefined;
    }

    /** `METHOD path_template` for every generated operation, sorted. */
    function operationLabels(proxyId: string): string[] {
      const operations = validatorConfig(proxyId)?.operations;
      assert.ok(Array.isArray(operations), 'expected an operations array');
      return operations
        .map((operation) => {
          const entry = operation as Record<string, unknown>;
          return `${String(entry.method)} ${String(entry.path_template)}`;
        })
        .sort();
    }

    beforeEach(() => {
      harness.edge.reset();
    });

    it('writes no validator and imports no spec in the default docs_only mode', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-default' }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;
      assert.equal(api.spec_enforcement, 'docs_only');

      const proxyId = String(api.ferrum_proxy_id);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(storedProxy(harness, proxyId).api_spec_id, undefined);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      assert.equal(harness.edge.callsTo('POST', '/api-specs').length, 0);
    });

    it('creates the proxy through the spec importer when routes is asked for', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-routes', spec_enforcement: 'routes' }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const api = response.json<PublishApiResponse>().api;
      assert.equal(api.spec_enforcement, 'routes');

      const proxyId = String(api.ferrum_proxy_id);
      // No `POST /proxies` at all: the proxy came out of the spec import, which
      // is the only way Edge will let the validator exist.
      assert.equal(harness.edge.callsTo('POST', '/proxies').length, 0);
      assert.equal(harness.edge.callsTo('POST', '/api-specs').length, 1);

      // The import lands on a staging path; the cutover `PUT /api-specs/{id}`
      // moves `x-ferrum-proxy.listen_path` onto the real one and regenerates the
      // matchers once the plugins are associated. Everything asserted below is the
      // document as it stands *after* that move.
      const imported = harness.edge.callsTo('POST', '/api-specs')[0]?.body as Record<
        string,
        unknown
      >;
      assert.match(
        String((imported['x-ferrum-proxy'] as Record<string, unknown>).listen_path),
        STAGING_PATH,
      );
      assert.deepEqual(imported.servers, [{ url: '/' }]);

      const document = submittedDocument(proxyId);
      // Edge adds the listen prefix independently of the server base. Keeping
      // the server base at root prevents an extra prefix on every operation.
      assert.deepEqual(document.servers, [{ url: '/' }]);
      assert.deepEqual(document['x-ferrum-validate'], {
        mode: 'block',
        request: { enabled: false },
        response: { enabled: false },
        fail_on_unknown_operation: true,
      });
      assert.deepEqual(document['x-ferrum-proxy'], {
        id: proxyId,
        name: 'nexus-enf-routes',
        labels: { 'provisioned-by': 'ferrum-nexus' },
        listen_path: '/nexus/enf-routes',
        backend_scheme: 'https',
        backend_host: 'billing.example.com',
        backend_port: 8443,
        backend_path: '/v2',
        strip_listen_path: true,
        allowed_ws_origins: [],
      });
      // The provider's own document rides through untouched.
      assert.deepEqual(Object.keys(document.paths as object), ['/invoices', '/invoices/{id}']);

      // What the gateway generated from it, listen path and all.
      assert.deepEqual(validatorConfig(proxyId), {
        enforcement_mode: 'block',
        validate_request: false,
        validate_response: false,
        fail_on_unknown_operation: true,
        operations: [
          {
            method: 'GET',
            path_template: '/nexus/enf-routes/invoices',
            // `-` is a metacharacter in Rust's regex crate, so `regex::escape`
            // escapes it — and so does Edge's own importer.
            path_regex: '^/nexus/enf\\-routes/invoices$',
          },
          {
            method: 'GET',
            path_template: '/nexus/enf-routes/invoices/{id}',
            path_regex: '^/nexus/enf\\-routes/invoices/[^/]+$',
          },
        ],
      });

      // The proxy carries the ownership stamp, and the generated validator is
      // associated alongside the plugins Nexus attached by hand.
      assert.ok(storedProxy(harness, proxyId).api_spec_id);
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'openapi_validator',
      ]);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('publishes and converts a document with a recursive schema at routes (#856)', async () => {
      // Valid OpenAPI: a category tree. Edge refuses to expand the cycle
      // even though `routes` validates no schema, so only the routes go.
      const tree = (version: string, extraPath = false): string =>
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Catalog Tree', version },
          servers: [{ url: 'https://billing.example.com:8443/v2' }],
          paths: {
            '/categories': {
              get: {
                responses: {
                  '200': {
                    description: 'The category tree',
                    content: {
                      'application/json': { schema: { $ref: '#/components/schemas/Category' } },
                    },
                  },
                },
              },
            },
            ...(extraPath
              ? {
                  '/categories/{id}': { delete: { responses: { '204': { description: 'Gone' } } } },
                }
              : {}),
          },
          components: {
            schemas: {
              Category: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  children: { type: 'array', items: { $ref: '#/components/schemas/Category' } },
                },
              },
            },
          },
        });

      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'tree-routes',
          spec: tree('1.0.0'),
          spec_enforcement: 'routes',
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      const submitted = submittedDocument(proxyId);
      assert.equal(submitted.components, undefined);
      assert.deepEqual(operationLabels(proxyId), ['GET /nexus/tree-routes/categories']);

      // The catalog still serves the whole document, recursion included.
      const catalog = await harness.authed(provider, {
        method: 'GET',
        url: '/api/catalog/tree-routes/spec',
      });
      assert.equal(catalog.statusCode, 200, catalog.body);
      assert.match(catalog.body, CATEGORY_CHILDREN);

      // A spec update regenerates the routes from the new revision.
      const updated = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: tree('1.1.0', true) },
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.deepEqual(operationLabels(proxyId), [
        'DELETE /nexus/tree-routes/categories/{id}',
        'GET /nexus/tree-routes/categories',
      ]);

      // Published at docs_only, the same document converts to routes.
      const docsOnly = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'tree-docs', spec: tree('1.0.0') }),
      });
      assert.equal(docsOnly.statusCode, 201, docsOnly.body);
      const converted = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${docsOnly.json<PublishApiResponse>().api.id}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(converted.statusCode, 200, converted.body);
      assert.equal(converted.json<UpdateApiResponse>().api.spec_enforcement, 'routes');
    });

    it('strips Ferrum extensions the provider wrote into their own document', async () => {
      // A document is input, not configuration. One shipping its own
      // `x-ferrum-proxy` would otherwise repoint the backend, and
      // `x-ferrum-consumers` — which Edge rejects outright — would fail the
      // upload for a reason no provider could act on.
      const hostile = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Hostile API', version: '1.0.0' },
        servers: [{ url: 'https://billing.example.com:8443/v2' }],
        'x-ferrum-proxy': { id: 'attacker-proxy', backend_host: 'evil.example.com' },
        'x-ferrum-consumers': [{ username: 'attacker' }],
        'x-ferrum-validate': { fail_on_unknown_operation: false },
        paths: { '/invoices': { get: { responses: { '200': { description: 'OK' } } } } },
      });
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'enf-hostile',
          spec: hostile,
          spec_enforcement: 'routes',
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);

      const document = submittedDocument(proxyId);
      assert.equal(document['x-ferrum-consumers'], undefined);
      assert.equal(
        (document['x-ferrum-proxy'] as Record<string, unknown>).backend_host,
        'billing.example.com',
      );
      assert.equal(
        (document['x-ferrum-validate'] as Record<string, unknown>).fail_on_unknown_operation,
        true,
      );
      assert.equal(storedProxy(harness, proxyId).backend_host, 'billing.example.com');
    });

    /**
     * A document that overrides `servers` below the root.
     *
     * OpenAPI resolves `servers` at three levels — root, Path Item, Operation —
     * and the nearest one wins, so each of these overrides used to survive the
     * root rewrite untouched.
     */
    function nestedServersSpec(version = '1.0.0'): string {
      return JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Billing API', version },
        servers: [{ url: 'https://billing.example.com:8443/v2' }],
        paths: {
          '/invoices': {
            servers: [{ url: '/other' }],
            get: { responses: { '200': { description: 'OK' } } },
            post: {
              servers: [{ url: 'https://writes.example.com/elsewhere' }],
              responses: { '201': { description: 'Created' } },
            },
          },
          '/payments': { get: { responses: { '200': { description: 'OK' } } } },
        },
      });
    }

    /** Every `servers` key anywhere under `paths`, as `<where>` labels. */
    function nestedServerSites(document: Record<string, unknown>): string[] {
      const sites: string[] = [];
      const paths = (document.paths ?? {}) as Record<string, Record<string, unknown>>;
      for (const [template, item] of Object.entries(paths)) {
        if ('servers' in item) sites.push(template);
        for (const [key, value] of Object.entries(item)) {
          if (value !== null && typeof value === 'object' && 'servers' in value) {
            sites.push(`${template}.${key}`);
          }
        }
      }
      return sites.sort();
    }

    it('strips path-level and operation-level servers before submitting', async () => {
      // A nested `servers` overrides the root base and Edge would build
      // `/nexus/enf-nested/other/invoices` — a matcher nothing arriving at
      // `/nexus/enf-nested/invoices` can hit, which
      // `fail_on_unknown_operation` turns into a `400` on a publish that
      // answered `201`.
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'enf-nested',
          spec: nestedServersSpec(),
          spec_enforcement: 'routes',
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);

      const document = submittedDocument(proxyId);
      assert.deepEqual(document.servers, [{ url: '/' }]);
      assert.deepEqual(nestedServerSites(document), []);
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-nested/invoices',
        'GET /nexus/enf-nested/payments',
        'POST /nexus/enf-nested/invoices',
      ]);
    });

    it('keeps a routes API serving when a revision introduces nested servers', async () => {
      // The worse entry point: a `PUT` on a live API, which answers `200` and
      // would otherwise take a working API to a total outage with nothing in
      // the portal indicating anything is wrong.
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-nested-rev', spec_enforcement: 'routes' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const revised = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: nestedServersSpec('2.0.0') },
      });
      assert.equal(revised.statusCode, 200, revised.body);
      assert.deepEqual(nestedServerSites(submittedDocument(proxyId)), []);
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-nested-rev/invoices',
        'GET /nexus/enf-nested-rev/payments',
        'POST /nexus/enf-nested-rev/invoices',
      ]);
    });

    it('leaves the provider revision itself untouched, nested servers included', async () => {
      // Only the copy submitted to Edge is rewritten. The stored revision is
      // what the catalog and the docs viewer show, and what a `docs_only` API
      // publishes — the provider's document, as they wrote it.
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'enf-nested-docs',
          spec: nestedServersSpec(),
          spec_enforcement: 'docs_only',
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      assert.equal(harness.edge.apiSpecForProxy(String(api.ferrum_proxy_id)), undefined);

      const stored = await harness.store.apiSpecs.findCurrentByApi(api.id);
      assert.ok(stored);
      const document = JSON.parse(stored.raw_spec) as Record<string, unknown>;
      assert.deepEqual(nestedServerSites(document), ['/invoices', '/invoices.post']);
    });

    it('declares no OPTIONS operations for an API with a CORS policy', async () => {
      // `cors` runs at priority 100 and `openapi_validator` at 2960, and
      // `preflight_continue` defaults to false, so the preflight is answered
      // and short-circuited long before the unknown-operation check. Synthetic
      // `OPTIONS` operations — and a method-wide bypass, which would also have
      // opened *undeclared* paths — are both unnecessary.
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'enf-cors',
          spec_enforcement: 'routes',
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-cors/invoices',
        'GET /nexus/enf-cors/invoices/{id}',
      ]);
      assert.equal('bypass' in (validatorConfig(proxyId) ?? {}), false);
      // The preflight still has to survive the method allow-list, which Edge
      // checks before any plugin runs.
      assert.ok(effectiveNames(harness, proxyId).includes('cors'));
    });

    it('refuses routes for a document that declares no operations', async () => {
      const empty = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Empty API', version: '1.0.0' },
        servers: [{ url: 'https://empty.example.com' }],
        paths: {},
      });
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-empty', spec: empty, spec_enforcement: 'routes' }),
      });
      // Edge would generate an empty operation table with
      // `fail_on_unknown_operation: true` — a proxy that rejects *every*
      // request. Refusing up front is the honest third option.
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(errorCode(response.body), 'SPEC_INVALID');
      assert.equal(harness.edge.proxyByName('nexus-enf-empty'), undefined);
      assert.equal(harness.edge.callsTo('POST', '/api-specs').length, 0);
    });

    it('rejects an enforcement level outside the enum', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-bogus', spec_enforcement: 'validate_bodies' }),
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(errorCode(response.body), 'VALIDATION_FAILED');
    });

    it('rebuilds the proxy under the same id when the level moves either way', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'enf-toggle',
          rate_limit: { limit: 100, window_seconds: 60 },
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      // Operator-set fields no part of Nexus's write shape: they only survive a
      // rebuild if the recreate echoes the whole proxy document.
      enrichProxy(harness, proxyId);
      const pluginIdsBefore = writtenIds(harness, proxyId);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);

      const on = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(on.statusCode, 200, on.body);
      assert.equal(on.json<UpdateApiResponse>().api.spec_enforcement, 'routes');
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-toggle/invoices',
        'GET /nexus/enf-toggle/invoices/{id}',
      ]);
      // Same proxy id, same hand-owned plugin config ids: everything holding
      // one of those still resolves after the rebuild.
      assert.ok(storedProxy(harness, proxyId).api_spec_id);
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(
        writtenIds(harness, proxyId)
          .filter((id) => pluginIdsBefore.includes(id))
          .sort(),
        pluginIdsBefore,
      );
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'openapi_validator',
        'rate_limiting',
      ]);

      const off = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'docs_only' },
      });
      assert.equal(off.statusCode, 200, off.body);
      assert.equal(off.json<UpdateApiResponse>().api.spec_enforcement, 'docs_only');
      // The spec, its stamp and the validator all go; everything else stays.
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(storedProxy(harness, proxyId).api_spec_id, undefined);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(writtenIds(harness, proxyId), pluginIdsBefore);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'rate_limiting',
      ]);
    });

    it('carries a palette plugin across a mode conversion', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-palette' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const added = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/plugins/security_headers`,
        payload: { enabled: true, config: {} },
      });
      assert.equal(added.statusCode, 200, added.body);
      const paletteId = String(harness.edge.pluginForProxy(proxyId, 'security_headers')?.id);

      const on = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(on.statusCode, 200, on.body);

      // The palette row is the portal's record of it; the gateway has to still
      // be running the same config, under the same id the row's lookup finds.
      assert.equal(String(harness.edge.pluginForProxy(proxyId, 'security_headers')?.id), paletteId);
      assert.ok(effectiveNames(harness, proxyId).includes('security_headers'));
      const listed = await harness.authed(provider, {
        method: 'GET',
        url: `/api/apis/${apiId}/plugins`,
      });
      assert.equal(listed.statusCode, 200, listed.body);
      assert.match(listed.body, SECURITY_HEADERS);
    });

    it("keeps an operator's hand-edit to the auth plugin across both conversions", async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-auth-edit', auth_plugin: 'basic_auth' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      // Nexus publishes `{}` and never sets `hide_credentials`; a legacy backend
      // that needs the Basic password is an operator's call, made on the gateway.
      const auth = harness.edge.pluginForProxy(proxyId, 'basic_auth');
      assert.ok(auth);
      auth.config = { hide_credentials: false };
      const authId = String(auth.id);

      for (const level of ['routes', 'docs_only'] as const) {
        const converted = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { spec_enforcement: level },
        });
        assert.equal(converted.statusCode, 200, converted.body);
        // A conversion deletes and recreates the proxy, which cascades its
        // plugin configs; the auth plugin must come back as it was on the
        // gateway, not as the `{}` the portal would publish.
        const rebuilt = harness.edge.pluginForProxy(proxyId, 'basic_auth');
        assert.equal(rebuilt?.id, authId, level);
        assert.deepEqual(rebuilt?.config, { hide_credentials: false }, level);
      }
    });

    it('leaves the spec untouched when a CORS change lands on a routes API', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-cors-patch', spec_enforcement: 'routes' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const specId = harness.edge.apiSpecForProxy(proxyId)?.id;
      const validatorId = String(harness.edge.pluginForProxy(proxyId, 'openapi_validator')?.id);
      // The publish already replaced the spec once, to cut the proxy over from
      // its staging path onto `/nexus/enf-cors-patch`.
      const specWrites = harness.edge.callsTo('PUT', '/api-specs').length;

      const added = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        },
      });
      assert.equal(added.statusCode, 200, added.body);

      // The operation table comes from the document alone now, so a CORS change
      // has nothing to regenerate — and re-importing the spec to discover that
      // would churn the validator for no reason.
      assert.equal(harness.edge.callsTo('PUT', '/api-specs').length, specWrites);
      assert.equal(harness.edge.apiSpecForProxy(proxyId)?.id, specId);
      assert.equal(
        String(harness.edge.pluginForProxy(proxyId, 'openapi_validator')?.id),
        validatorId,
      );
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-cors-patch/invoices',
        'GET /nexus/enf-cors-patch/invoices/{id}',
      ]);
      // `OPTIONS` still has to reach the `cors` plugin, which Edge checks on the
      // proxy before any plugin runs.
      assert.ok(
        (storedProxy(harness, proxyId).allowed_methods as string[] | null)?.includes('OPTIONS') ??
          true,
      );
    });

    it('leaves the validator alone when a CORS change lands on a docs_only API', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-cors-docs' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const patched = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: {
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        },
      });
      assert.equal(patched.statusCode, 200, patched.body);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
    });

    it('undoes the conversion when a later step of the PATCH fails', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-undo' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const before = associatedIds(harness, proxyId);

      const assertUpdateFailed = failNextApiUpdate(harness, 'store offline', restorations);
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assertUpdateFailed();
      assert.equal(response.statusCode, 500, response.body);

      // The rebuild has to be rolled back the same way the plugin attach used
      // to be: no spec, no validator, the same association list, and a row that
      // still says docs_only.
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);
      assert.deepEqual(associatedIds(harness, proxyId), before);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
      const reread = await harness.authed(provider, { method: 'GET', url: `/api/apis/${apiId}` });
      assert.equal(reread.json<GetApiResponse>().api.spec_enforcement, 'docs_only');
    });

    /**
     * Plugin config ids Nexus owns by hand, sorted.
     *
     * The spec-owned `openapi_validator` is left out because Edge regenerates
     * it — with a fresh id — every time a document is imported, so it is the
     * one config whose id is *not* expected to survive a rebuild.
     */
    function handOwnedIds(proxyId: string): string[] {
      return harness.edge
        .pluginsForProxy(proxyId)
        .filter((plugin) => plugin.plugin_name !== 'openapi_validator')
        .map((plugin) => String(plugin.id))
        .sort();
    }

    /**
     * Break one step of a `spec_enforcement` conversion and assert the API it
     * started from came back whole.
     *
     * The conversion deletes the live proxy before rebuilding it, so every one
     * of these failures used to end with no proxy at all: the portal still
     * described the API, the gateway served nothing, and retrying the same
     * PATCH answered `404` because the rebuild it wanted to undo was gone.
     *
     * @param from the mode the API is published in; the PATCH moves it to the other
     * @param inject queues the gateway failure, once the API exists
     */
    async function assertConversionRestores(
      slug: string,
      from: 'docs_only' | 'routes',
      inject: () => void,
    ): Promise<void> {
      const to = from === 'routes' ? 'docs_only' : 'routes';
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug, spec_enforcement: from }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const finalPath = `/nexus/${slug}`;
      // Operator-set fields, so the restore has to be the captured document and
      // not a body composed from the `apis` row.
      enrichProxy(harness, proxyId);
      const idsBefore = handOwnedIds(proxyId);
      const runningBefore = effectiveNames(harness, proxyId);

      inject();
      const failed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: to },
      });
      assert.equal(failed.statusCode, 502, failed.body);

      // One proxy, under the same id, back on the real path — and nothing
      // parked on a staging path.
      assert.equal(harness.edge.proxies.size, 1, 'no staging proxy was left behind');
      assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
      assert.equal(
        harness.edge.apiSpecForProxy(proxyId) !== undefined,
        from === 'routes',
        'the original enforcement mode is what the gateway holds',
      );
      assertEnrichmentSurvived(harness, proxyId);
      assert.deepEqual(handOwnedIds(proxyId), idsBefore, 'the hand-owned configs kept their ids');
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
      assert.deepEqual(effectiveNames(harness, proxyId), runningBefore);
      assert.ok(runningBefore.includes('key_auth'), 'the API is still authenticated');

      const reread = await harness.authed(provider, { method: 'GET', url: `/api/apis/${apiId}` });
      assert.equal(reread.json<GetApiResponse>().api.spec_enforcement, from);

      // And the same PATCH works once the gateway is healthy again.
      const retry = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: to },
      });
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json<UpdateApiResponse>().api.spec_enforcement, to);
      assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
      assert.equal(harness.edge.proxies.size, 1);
    }

    it('restores docs_only when the routes replacement cannot be created', async () => {
      await assertConversionRestores('enf-fail-create-routes', 'docs_only', () =>
        harness.edge.queueFailure(503, { error: 'unavailable' }, '/api-specs', 'POST'),
      );
    });

    it('restores docs_only when a plugin cannot be put back', async () => {
      await assertConversionRestores('enf-fail-plugin-routes', 'docs_only', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/plugins/config', 'POST'),
      );
    });

    it('restores docs_only when the second plugin cannot be put back', async () => {
      await assertConversionRestores('enf-fail-plugin2-routes', 'docs_only', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/plugins/config', 'POST', 1),
      );
    });

    it('restores docs_only when the association write fails', async () => {
      await assertConversionRestores('enf-fail-assoc-routes', 'docs_only', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT'),
      );
    });

    /**
     * The `routes` cutover is a conditional deployment-v1 `PUT /api-specs/{id}`,
     * and anything but a confirmed acknowledgement may still have landed. So
     * unlike the other failures above, the original is not replayed over it and
     * no fresh authority is fetched to retry it: the journal is kept, the API
     * says `repair_required`, and the real path stays closed.
     */
    it('retains the journal when the routes cutover is not confirmed', async () => {
      const slug = 'enf-fail-cutover-routes';
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const repairsBefore = await auditIds(harness, 'api.gateway_repair_required');
      const offset = harness.edge.requests.length;

      harness.edge.queueFailure(500, { error: 'spec rejected' }, '/api-specs/', 'PUT');
      const failed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(failed.statusCode, 502, failed.body);

      // Nothing follows the unconfirmed cutover but reads: no replay of the
      // original, no cleanup of the staged rebuild.
      const calls = harness.edge.requests.slice(offset);
      let cutover = -1;
      calls.forEach((call, index) => {
        if (call.method === 'PUT' && call.path.startsWith('/api-specs/')) cutover = index;
      });
      assert.ok(cutover >= 0, 'the conditional cutover was attempted');
      assert.equal(calls[cutover]?.query.conditional, 'true');
      assert.ok(calls.slice(cutover + 1).every((call) => call.method === 'GET'));

      // One proxy, under the same id, still parked on its staging path: the
      // real path answers 404 rather than open.
      assert.equal(harness.edge.proxies.size, 1);
      assert.match(String(storedProxy(harness, proxyId).listen_path), STAGING_PATH);
      assert.equal(harness.edge.proxyServing(`/nexus/${slug}`), undefined);
      assert.ok(effectiveNames(harness, proxyId).includes('key_auth'));

      const row = await harness.store.apis.findById(apiId);
      assert.equal(row?.gateway_state, 'repair_required');
      assert.equal(row?.spec_enforcement, 'docs_only');
      assert.equal(row?.ferrum_proxy_id, proxyId);
      const journal = await harness.store.settings.get(`gateway_recovery:nexus:${apiId}`);
      assert.equal(journal?.encrypted, true, 'the encrypted recovery journal is retained');
      const repairs = await auditRowsSince(harness, 'api.gateway_repair_required', repairsBefore);
      assert.equal(repairs.length, 1);
      assert.equal(repairs[0]?.target_id, apiId);
      assert.equal(repairs[0]?.details.phase, 'conversion');
      assert.equal(repairs[0]?.details.attempted_spec_enforcement, 'routes');
      assert.equal(repairs[0]?.details.recovery_retained, true);
    });

    it('restores routes when the docs_only replacement cannot be created', async () => {
      await assertConversionRestores('enf-fail-create-docs', 'routes', () =>
        harness.edge.queueFailure(503, { error: 'unavailable' }, '/proxies', 'POST'),
      );
    });

    it('restores routes when a plugin cannot be put back', async () => {
      await assertConversionRestores('enf-fail-plugin-docs', 'routes', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/plugins/config', 'POST'),
      );
    });

    it('restores routes when the association write fails', async () => {
      await assertConversionRestores('enf-fail-assoc-docs', 'routes', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT'),
      );
    });

    it('restores routes when the docs_only cutover fails', async () => {
      // The association is the first `PUT /proxies/{id}` of the rebuild and the
      // cutover the second, so the failure skips one to land on the cutover.
      await assertConversionRestores('enf-fail-cutover-docs', 'routes', () =>
        harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT', 1),
      );
    });

    it('records a repair state when the restoration fails as well', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-unrepairable' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const secret = 'rediss://redis-user:S3cret-Pass@cache.example.test:6380/7';
      const plugin = harness.edge.pluginForProxy(proxyId, 'key_auth');
      assert.ok(plugin);
      plugin.config = { redis_url: secret };
      const proxy = storedProxy(harness, proxyId);
      proxy.operator_secret = secret;

      // Both rebuilds fail: the conversion into `routes` and the restore back.
      harness.edge.queueFailure(503, { error: 'unavailable' }, '/api-specs', 'POST');
      harness.edge.queueFailure(503, { error: 'unavailable' }, '/proxies', 'POST');
      const failed = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assert.equal(failed.statusCode, 502, failed.body);

      // The audit row identifies what was lost without persisting the raw Edge
      // resources, which may contain infrastructure credentials.
      const row = (await harness.auditRows('api.gateway_repair_required')).find(
        (entry) => entry.target_id === apiId,
      );
      assert.ok(row, 'a repair-required audit row is recorded');
      assert.equal(row?.details.spec_enforcement, 'docs_only');
      assert.equal(row?.details.attempted_spec_enforcement, 'routes');
      assert.equal(row?.details.proxy_id, proxyId);
      assert.ok(Array.isArray(row?.details.plugin_names));
      assert.equal('proxy' in (row?.details ?? {}), false);
      assert.equal('plugin_configs' in (row?.details ?? {}), false);
      assert.equal(JSON.stringify(row?.details).includes(secret), false);
    });

    /**
     * A restore that starts while a conversion holds the proxy must not read
     * "no journal", wait, and then build a fresh proxy around the journal the
     * failed conversion retained (the conversion takes the API restore key
     * first, and every restore commit re-checks for a journal).
     */
    it('keeps a concurrent restore from building around a conversion journal', async () => {
      const slug = 'enf-restore-race';
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      // Both rebuilds fail, so the conversion retains its journal behind a
      // missing proxy.
      harness.edge.queueFailure(503, { error: 'unavailable' }, '/api-specs', 'POST');
      harness.edge.queueFailure(503, { error: 'unavailable' }, '/proxies', 'POST');

      // Park the PATCH on its first proxy read: it holds its keys and has not
      // yet written a journal.
      const proxies = harness.edgeClient.proxies;
      const get = proxies.get;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let parked: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => {
        parked = resolve;
      });
      let armed = true;
      proxies.get = async (...args) => {
        if (armed) {
          armed = false;
          parked();
          await gate;
        }
        return get(...args);
      };
      try {
        const patch = harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { spec_enforcement: 'routes' },
        });
        await reached;
        const restore = harness.authed(provider, {
          method: 'POST',
          url: `/api/apis/${apiId}/restore-gateway`,
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        release();
        assert.equal((await patch).statusCode, 502);
        await restore;
      } finally {
        proxies.get = get;
      }

      // Whatever the restore did, it did through the journal: no proxy under a
      // fresh id, the row still names the journaled proxy, and any completed
      // restore names it too.
      for (const proxy of harness.edge.proxies.values()) {
        assert.equal(String(proxy.id), proxyId, 'no proxy was built around the journal');
      }
      const row = await harness.store.apis.findById(apiId);
      assert.equal(row?.ferrum_proxy_id, proxyId);
      const journal = await harness.store.settings.get(`gateway_recovery:nexus:${apiId}`);
      const restores = (await harness.auditRows('api.gateway_restore')).filter(
        (entry) => entry.target_id === apiId,
      );
      assert.ok(journal !== null || restores.length === 1, 'the journal stays actionable');
      for (const entry of restores) assert.equal(entry.details.proxy_id, proxyId);
    });

    /**
     * Egress admission flips between the conversion's preflight and its
     * conditional teardown. The teardown is refused before anything is sent,
     * so no pending deployment operation is journaled for it: the original
     * proxy is untouched, and a restore clears the repair flag once the policy
     * is back instead of refusing forever on an "unconfirmed" mutation.
     */
    it('never journals a teardown that was refused before it was sent', async () => {
      const slug = 'enf-unsent-teardown';
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const deployments = harness.edgeClient.deployments;
      const snapshot = deployments.snapshot;
      let armed = true;
      deployments.snapshot = async (...args) => {
        const original = await snapshot(...args);
        if (armed) {
          armed = false;
          harness.edge.setBackendEgressPolicy({
            ...publicEgressPolicy(),
            enforcement_scope: 'admission-only',
            public_only_guaranteed: false,
          });
        }
        return original;
      };
      const offset = harness.edge.requests.length;
      try {
        const failed = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { spec_enforcement: 'routes' },
        });
        assert.notEqual(failed.statusCode, 200, failed.body);
      } finally {
        deployments.snapshot = snapshot;
        harness.edge.setBackendEgressPolicy(publicEgressPolicy());
      }
      assert.equal(armed, false, 'the policy flipped after the authority was captured');
      assert.ok(
        harness.edge.requests.slice(offset).every((call) => call.method !== 'DELETE'),
        'the conditional teardown was never sent',
      );
      assert.equal(String(harness.edge.proxyServing(`/nexus/${slug}`)?.id), proxyId);

      const restored = await harness.authed(provider, {
        method: 'POST',
        url: `/api/apis/${apiId}/restore-gateway`,
      });
      assert.equal(restored.statusCode, 200, restored.body);
      const row = await harness.store.apis.findById(apiId);
      assert.equal(row?.gateway_state, 'deployed');
      assert.equal(row?.ferrum_proxy_id, proxyId);
      assert.equal(await harness.store.settings.get(`gateway_recovery:nexus:${apiId}`), null);
    });

    it('regenerates the operation table when a new spec revision is published', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-spec', spec_enforcement: 'routes' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const specId = harness.edge.apiSpecForProxy(proxyId)?.id;
      const authId = String(harness.edge.pluginForProxy(proxyId, 'key_auth')?.id);
      enrichProxy(harness, proxyId);
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-spec/invoices',
        'GET /nexus/enf-spec/invoices/{id}',
      ]);

      const revision = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Billing API', version: '3.0.0' },
        servers: [{ url: 'https://billing.example.com:8443/v2' }],
        paths: {
          '/invoices': { get: { responses: { '200': { description: 'OK' } } } },
          '/payments': {
            get: { responses: { '200': { description: 'OK' } } },
            post: { responses: { '201': { description: 'Created' } } },
          },
        },
      });
      const updated = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: revision },
      });
      assert.equal(updated.statusCode, 200, updated.body);

      // The removed path is gone from the enforced surface and the new ones are
      // in it — a stale table would keep allowing `/invoices/{id}`.
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-spec/invoices',
        'GET /nexus/enf-spec/payments',
        'POST /nexus/enf-spec/payments',
      ]);
      assert.deepEqual(submittedDocument(proxyId).servers, [{ url: '/' }]);
      // The spec keeps its id; the validator it owns is regenerated, so that one
      // does not — and there is still exactly one of it.
      assert.equal(harness.edge.apiSpecForProxy(proxyId)?.id, specId);
      assert.equal(
        harness.edge
          .pluginsForProxy(proxyId)
          .filter((plugin) => plugin.plugin_name === 'openapi_validator').length,
        1,
      );
      // A replace re-inserts the proxy from `x-ferrum-proxy`, so everything on
      // it has to have been echoed back — including what an operator set.
      assertEnrichmentSurvived(harness, proxyId);
      // Hand-owned plugins are not the spec's to touch: the API is never
      // unauthenticated across the replace.
      assert.equal(String(harness.edge.pluginForProxy(proxyId, 'key_auth')?.id), authId);
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'openapi_validator',
      ]);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('moves the backend in the same write that regenerates the table', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-move', spec_enforcement: 'routes' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      // The publish already wrote the proxy once, to associate its plugins, and
      // replaced the spec once, to cut it over from its staging path.
      const proxyWrites = harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length;
      const specWrites = harness.edge.callsTo('PUT', '/api-specs').length;

      const updated = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: specWithServer('https://moved.example.com:9443/v3', '4.0.0') },
      });
      assert.equal(updated.statusCode, 200, updated.body);

      // One call, not a spec replace plus a proxy `PUT` the replace would then
      // undo — the replace re-inserts the proxy from `x-ferrum-proxy` anyway.
      assert.equal(harness.edge.callsTo('PUT', '/api-specs').length, specWrites + 1);
      assert.equal(harness.edge.callsTo('PUT', `/proxies/${proxyId}`).length, proxyWrites);
      const proxy = storedProxy(harness, proxyId);
      assert.equal(proxy.backend_host, 'moved.example.com');
      assert.equal(proxy.backend_port, 9443);
      assert.equal(proxy.backend_path, '/v3');
      assert.equal(
        (submittedDocument(proxyId)['x-ferrum-proxy'] as Record<string, unknown>).backend_host,
        'moved.example.com',
      );
    });

    it('writes no validator on a spec revision of a docs_only API', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-spec-docs' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const updated = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: specWithServer('https://billing.example.com:8443/v2', '3.0.0') },
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(harness.edge.pluginForProxy(proxyId, 'openapi_validator'), undefined);
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(harness.edge.callsTo('PUT', '/api-specs').length, 0);
    });

    it('restores the previous document when the revision cannot be persisted', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-spec-undo', spec_enforcement: 'routes' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(
        harness,
        'store offline',
        restorations,
        1,
      );
      const response = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: {
          spec: JSON.stringify({
            openapi: '3.1.0',
            info: { title: 'Billing API', version: '9.9.9' },
            servers: [{ url: 'https://elsewhere.example.com:9443/v9' }],
            paths: { '/payments': { get: { responses: { '200': { description: 'OK' } } } } },
          }),
        },
      });
      assert.equal(response.statusCode, 500, response.body);
      assertTransactionFailed();
      assert.ok(
        edgeWroteSince(harness, before, 'elsewhere.example.com'),
        'the new document reached the gateway before the store failed',
      );

      // The gateway moved first, so the compensation has to put the document
      // back: otherwise the proxy would enforce — and forward to — a revision
      // the catalog never adopted.
      assert.deepEqual(operationLabels(proxyId), [
        'GET /nexus/enf-spec-undo/invoices',
        'GET /nexus/enf-spec-undo/invoices/{id}',
      ]);
      assert.equal(storedProxy(harness, proxyId).backend_host, 'billing.example.com');
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'openapi_validator',
      ]);
    });

    it('takes the spec and its validator down with the API', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-delete', spec_enforcement: 'routes' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      assert.ok(harness.edge.pluginForProxy(proxyId, 'openapi_validator'));
      assert.ok(harness.edge.apiSpecForProxy(proxyId));

      const removed = await harness.authed(provider, {
        method: 'DELETE',
        url: `/api/apis/${apiId}`,
      });
      assert.equal(removed.statusCode, 200, removed.body);
      assert.equal(harness.edge.pluginsForProxy(proxyId).length, 0);
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(harness.edge.proxies.get(`nexus/${proxyId}`), undefined);
    });

    it('rolls the spec back when a later publish step fails', async () => {
      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(harness, 'store offline', restorations);
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-publish-undo', spec_enforcement: 'routes' }),
      });
      assert.equal(response.statusCode, 500, response.body);
      assertTransactionFailed();
      assert.ok(
        edgeWritesSince(harness, before).some(
          (request) => request.method === 'POST' && request.path.includes('/api-specs'),
        ),
        'the spec was imported before the store failed',
      );

      // Deleting the proxy cascades the spec and the validator it generated, so
      // a failed `routes` publish leaves nothing at all behind.
      assert.equal(harness.edge.proxyByName('nexus-enf-publish-undo'), undefined);
      assert.equal(harness.edge.apiSpecs.size, 0);
      assert.equal(harness.edge.pluginConfigs.size, 0);
    });

    it('refuses a hand-built openapi_validator on a proxy with no attached spec', async () => {
      // The regression guard for issue #49. Nexus no longer writes one, so this
      // drives the gateway surface directly: if the mock ever accepts an inline
      // operations table again, CI would go green on a shape every real gateway
      // rejects.
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'enf-admission' }),
      });
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);

      await assert.rejects(
        () =>
          harness.edgeClient.pluginConfigs.create({
            plugin_name: 'openapi_validator',
            scope: 'proxy',
            proxy_id: proxyId,
            enabled: true,
            config: {
              enforcement_mode: 'block',
              validate_request: false,
              validate_response: false,
              fail_on_unknown_operation: true,
              operations: [
                {
                  method: 'GET',
                  path_template: '/nexus/enf-admission/invoices',
                  path_regex: '^/nexus/enf\\-admission/invoices$',
                },
              ],
            },
          }),
        (error: unknown) => OPENAPI_VALIDATOR_REQUIRES_PROXY.test((error as Error).message),
      );
    });
  });

  /* ── The staged listen-path cutover ───────────────────────────────────
   *
   * GHSA-gxvf-jj3q-x4fc: Edge serves a proxy the instant it exists, and the
   * plugin configs attached afterwards are inert until the association write,
   * so `/<namespace>/<slug>` used to be live, open and unlimited for the
   * round trips in between. The fix is not an ordering change — Edge refuses a
   * plugin config for a proxy that does not exist, and `allowed_methods` must
   * be non-empty, so there is no deny-all proxy to create first. Instead every
   * proxy is built on an unguessable staging path and *moved* onto the real one
   * as the last gateway write.
   *
   * These tests assert that property directly against the transcript, and the
   * failure ones assert the thing that actually matters: the deterministic path
   * is never taken by a proxy that is not finished.
   */
  describe('staged listen-path cutover', () => {
    /** One recorded gateway write that put a proxy on a listen path. */
    interface PathWrite {
      /** Index in `harness.edge.requests`, so writes can be ordered. */
      at: number;
      /** `METHOD /path`, for readable assertion failures. */
      call: string;
      listenPath: string;
    }

    /**
     * Every recorded write that decides where a proxy is served, in order.
     *
     * Four calls can: `POST /proxies`, `PUT /proxies/{id}` (a whole-resource
     * replace, so the association write carries a listen path too), and both
     * `/api-specs` writes, which re-insert the proxy from `x-ferrum-proxy`.
     */
    function listenPathWrites(from = 0): PathWrite[] {
      const writes: PathWrite[] = [];
      harness.edge.requests.forEach((request, at) => {
        if (at < from) return;
        if (request.method !== 'POST' && request.method !== 'PUT') return;
        const body = request.body;
        if (typeof body !== 'object' || body === null) return;
        const fields = body as Record<string, unknown>;
        const proxy = request.path.startsWith('/api-specs') ? fields['x-ferrum-proxy'] : fields;
        if (typeof proxy !== 'object' || proxy === null) return;
        const listenPath = (proxy as Record<string, unknown>).listen_path;
        if (typeof listenPath !== 'string') return;
        writes.push({ at, call: `${request.method} ${request.path}`, listenPath });
      });
      return writes;
    }

    /**
     * Assert the staged sequence: exactly one write put a proxy on `finalPath`,
     * it was the **last** of the listen-path writes, and every earlier one was
     * on a staging path.
     *
     * @returns the cutover write, so a caller can check which call it was and
     * that nothing at all followed it.
     */
    function assertStagedCutover(finalPath: string, from = 0): PathWrite {
      const writes = listenPathWrites(from);
      assert.ok(writes.length >= 2, 'expected a staged create and a cutover');
      const onFinal = writes.filter((write) => write.listenPath === finalPath);
      assert.equal(onFinal.length, 1, `expected exactly one write onto ${finalPath}`);
      const cutover = onFinal[0] as PathWrite;
      assert.equal(
        cutover.at,
        (writes[writes.length - 1] as PathWrite).at,
        'the move onto the real path must be the last listen-path write',
      );
      for (const write of writes) {
        if (write.at === cutover.at) continue;
        assert.match(write.listenPath, STAGING_PATH, `${write.call} must be on a staging path`);
      }
      return cutover;
    }

    /** The cutover is the last mutation; exact custody/fitness reads follow it. */
    function assertConversionVerification(
      cutover: PathWrite,
      proxyId: string,
      rollback = false,
    ): void {
      const tail = harness.edge.requests.slice(cutover.at + 1);
      const expected = [
        `/proxies/${proxyId}`,
        '/plugins/config',
        `/api-specs/by-proxy/${proxyId}`,
        '/deployment-snapshot',
        ...(rollback
          ? [`/proxies/${proxyId}`, '/plugins/config', '/api-specs', '/plugins/config']
          : []),
      ];
      assert.deepEqual(
        tail.map((call) => `${call.method} ${call.path}`),
        expected.map((path) => `GET ${path}`),
        'only the complete staged custody and original deployment verification follow cutover',
      );
      for (const call of tail) {
        assert.equal(call.namespace, 'nexus');
        if (call.path === '/plugins/config' || call.path === '/api-specs') {
          assert.equal(call.query.proxy_id, proxyId);
        }
        if (call.path === '/deployment-snapshot') assert.deepEqual(call.query, {});
      }
      assert.equal(cutover.at + expected.length, harness.edge.requests.length - 1);
    }

    /** Indexes of every `POST /plugins/config` in the transcript. */
    function pluginCreateIndexes(from = 0): number[] {
      return harness.edge.requests
        .map((request, at) => ({ request, at }))
        .filter(
          ({ request, at }) =>
            at >= from && request.method === 'POST' && request.path === '/plugins/config',
        )
        .map(({ at }) => at);
    }

    beforeEach(() => {
      harness.edge.reset();
    });

    // docs/architecture.md, "Staged cutover": the publish write sequence. Edge
    // v1.2.0 lists a proxy-scoped config in the proxy's `plugins[]` when it is
    // created, so the association write finds nothing to add and is skipped; a
    // gateway that does not still gets it, before the cutover (#828).
    for (const associateOnCreate of [true, false]) {
      it(`makes exactly the documented writes when the gateway ${associateOnCreate ? 'associates on create' : 'does not associate on create'} (#828)`, async () => {
        harness.edge.setAssociateOnCreate(associateOnCreate);
        const association = associateOnCreate ? [] : ['PUT /proxies/{id}'];
        const plugins = ['POST /plugins/config', 'POST /plugins/config', 'POST /plugins/config'];
        const expected = {
          docs_only: ['POST /proxies', ...plugins, ...association, 'PUT /proxies/{id}'],
          routes: ['POST /api-specs', ...plugins, ...association, 'PUT /api-specs/{id}'],
        };
        for (const level of ['docs_only', 'routes'] as const) {
          const from = harness.edge.requests.length;
          const response = await harness.authed(provider, {
            method: 'POST',
            url: '/api/apis',
            payload: publishPayload({
              slug: `stage-table-${associateOnCreate ? 'a' : 'b'}-${level.replace('_', '-')}`,
              spec_enforcement: level,
              rate_limit: { limit: 60, window_seconds: 60 },
            }),
          });
          assert.equal(response.statusCode, 201, response.body);
          const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
          const writes = harness.edge.requests
            .slice(from)
            .filter((request) => request.method !== 'GET')
            .map((request) =>
              `${request.method} ${request.path}`
                .replace(proxyId, '{id}')
                .replace(/^PUT \/api-specs\/[^/]+$/, 'PUT /api-specs/{id}'),
            );
          assert.deepEqual(writes, expected[level], level);
          assert.equal(
            harness.edge
              .effectivePluginsForProxy(proxyId)
              .some((plugin) => plugin.plugin_name === 'rate_limiting'),
            true,
            `${level}: the rate limit runs`,
          );
        }
      });
    }

    it('publishes a docs_only API on a staging path and moves it last', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: 'stage-docs',
          rate_limit: { limit: 60, window_seconds: 60 },
          cors: { allowed_origins: ['https://app.example.com'], allow_credentials: false },
        }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      const finalPath = '/nexus/stage-docs';

      const writes = listenPathWrites();
      assert.equal(writes[0]?.call, 'POST /proxies');
      assert.match(String(writes[0]?.listenPath), STAGING_PATH);

      const cutover = assertStagedCutover(finalPath);
      assert.equal(cutover.call, `PUT /proxies/${proxyId}`);
      // Nothing at all followed it — not another proxy write, not a plugin.
      assert.equal(cutover.at, harness.edge.requests.length - 1);
      // Every plugin config was created while the proxy was still staged, and
      // so was the association write that made them run.
      for (const at of pluginCreateIndexes()) assert.ok(at < cutover.at);
      const association = writes.find(
        (write) => write.call === `PUT /proxies/${proxyId}` && write.at < cutover.at,
      );
      assert.ok(association, 'expected the association write to precede the cutover');

      // End state: the real path, fully gated, and the staging path gone.
      assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
      assert.equal(harness.edge.proxyServing(String(writes[0]?.listenPath)), undefined);
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'cors',
        'key_auth',
        'rate_limiting',
      ]);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    it('publishes a routes API on a staging path and moves it with the spec', async () => {
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-routes', spec_enforcement: 'routes' }),
      });
      assert.equal(response.statusCode, 201, response.body);
      const proxyId = String(response.json<PublishApiResponse>().api.ferrum_proxy_id);
      const finalPath = '/nexus/stage-routes';
      const specId = String(harness.edge.apiSpecForProxy(proxyId)?.id);

      const writes = listenPathWrites();
      assert.equal(writes[0]?.call, 'POST /api-specs');
      assert.match(String(writes[0]?.listenPath), STAGING_PATH);

      const cutover = assertStagedCutover(finalPath);
      assert.equal(cutover.call, `PUT /api-specs/${specId}`);
      assert.equal(cutover.at, harness.edge.requests.length - 1);
      for (const at of pluginCreateIndexes()) assert.ok(at < cutover.at);

      // The spec PUT regenerates the operation table beneath the new listen
      // prefix. The server base remains root through staging and cutover.
      const document = harness.edge.apiSpecForProxy(proxyId)?.document ?? {};
      assert.deepEqual(document.servers, [{ url: '/' }]);
      const operations = harness.edge.pluginForProxy(proxyId, 'openapi_validator')?.config as
        { operations?: { method: string; path_template: string }[] } | undefined;
      assert.deepEqual(
        (operations?.operations ?? []).map((entry) => `${entry.method} ${entry.path_template}`),
        ['GET /nexus/stage-routes/invoices', 'GET /nexus/stage-routes/invoices/{id}'],
      );
      assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
      assert.equal(harness.edge.proxyServing(String(writes[0]?.listenPath)), undefined);
      // The spec kept its id across the move, and the hand-owned plugins kept
      // their associations alongside the regenerated validator.
      assert.equal(harness.edge.callsTo('POST', '/api-specs').length, 1);
      assert.deepEqual(effectiveNames(harness, proxyId), [
        'access_control',
        'key_auth',
        'openapi_validator',
      ]);
      assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
    });

    /**
     * Every failure mode has the same acceptance criterion: whatever went
     * wrong, no proxy is left on the deterministic path, and the staging proxy
     * is gone too.
     */
    function assertNothingLeftBehind(slug: string): void {
      assert.equal(
        harness.edge.proxyServing(`/nexus/${slug}`),
        undefined,
        'the real listen path must not be served by anything',
      );
      assert.equal(harness.edge.proxyByName(`nexus-${slug}`), undefined);
      assert.equal(harness.edge.proxies.size, 0, 'the staging proxy must be deleted');
      assert.equal(harness.edge.apiSpecs.size, 0);
    }

    it('takes the real path for nothing when a plugin config is rejected', async () => {
      harness.edge.queueFailure(400, { error: 'key_auth: bad config' }, '/plugins/config', 'POST');
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-fail-plugin' }),
      });
      assert.equal(response.statusCode, 502, response.body);
      // The transcript never even names the real path: the publish died before
      // the cutover, so nothing was ever asked to serve it.
      assert.equal(
        listenPathWrites().filter((write) => write.listenPath === '/nexus/stage-fail-plugin')
          .length,
        0,
      );
      assertNothingLeftBehind('stage-fail-plugin');
    });

    it('takes the real path for nothing when the association write fails', async () => {
      // The association is the first `PUT /proxies/{id}` — there is no earlier
      // one — so a queued `PUT` failure lands on exactly it.
      harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT');
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-fail-assoc' }),
      });
      assert.equal(response.statusCode, 502, response.body);
      assert.equal(
        listenPathWrites().filter((write) => write.listenPath === '/nexus/stage-fail-assoc').length,
        0,
      );
      assertNothingLeftBehind('stage-fail-assoc');
    });

    it('takes the real path for nothing when the cutover itself is refused', async () => {
      // A real 409: Edge rejects a listen path another proxy already serves, and
      // the mock's uniqueness check — which excludes the proxy being written —
      // does the same. This is the one failure that happens *during* the write
      // that would have opened the path.
      harness.edge.proxies.set('nexus/squatter', {
        id: 'squatter',
        name: 'operator-owned',
        namespace: 'nexus',
        listen_path: '/nexus/stage-fail-cutover',
        plugins: [],
        backend_scheme: 'https',
        backend_host: 'elsewhere.example.com',
        backend_port: 443,
      });

      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-fail-cutover' }),
      });
      assert.equal(response.statusCode, 502, response.body);

      // The cutover was attempted and refused, so the path still belongs to the
      // proxy that already had it — and the staging proxy is gone.
      assert.equal(
        listenPathWrites().filter((write) => write.listenPath === '/nexus/stage-fail-cutover')
          .length,
        1,
      );
      assert.equal(String(harness.edge.proxyServing('/nexus/stage-fail-cutover')?.id), 'squatter');
      assert.equal(harness.edge.proxyByName('nexus-stage-fail-cutover'), undefined);
      assert.equal(harness.edge.proxies.size, 1);

      // And nothing landed on the Nexus side either, so the slug is still free.
      harness.edge.proxies.delete('nexus/squatter');
      const retry = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-fail-cutover' }),
      });
      assert.equal(retry.statusCode, 201, retry.body);
    });

    it('takes the real path for nothing when a routes cutover fails', async () => {
      harness.edge.queueFailure(500, { error: 'spec rejected' }, '/api-specs/', 'PUT');
      const response = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-fail-spec', spec_enforcement: 'routes' }),
      });
      assert.equal(response.statusCode, 502, response.body);
      assertNothingLeftBehind('stage-fail-spec');
    });

    it('stages the rebuild when the enforcement level moves in either direction', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-switch' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const finalPath = '/nexus/stage-switch';

      for (const level of ['routes', 'docs_only'] as const) {
        const from = harness.edge.requests.length;
        const patched = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${apiId}`,
          payload: { spec_enforcement: level },
        });
        assert.equal(patched.statusCode, 200, patched.body);

        // The conversion deletes and recreates the proxy; the recreate lands on
        // a fresh staging path, so the real one answers 404 for the whole
        // rebuild rather than answering *open*.
        const cutover = assertStagedCutover(finalPath, from);
        assertConversionVerification(cutover, proxyId);
        for (const at of pluginCreateIndexes(from)) assert.ok(at < cutover.at);
        assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
        assert.deepEqual(associatedIds(harness, proxyId), writtenIds(harness, proxyId));
      }

      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
    });

    it('stages the undo when a later step of the conversion PATCH fails', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-undo' }),
      });
      const apiId = published.json<PublishApiResponse>().api.id;
      const proxyId = String(published.json<PublishApiResponse>().api.ferrum_proxy_id);
      const finalPath = '/nexus/stage-undo';
      const before = associatedIds(harness, proxyId);

      const from = harness.edge.requests.length;
      const assertUpdateFailed = failNextApiUpdate(harness, 'store offline', restorations);
      const response = await harness.authed(provider, {
        method: 'PATCH',
        url: `/api/apis/${apiId}`,
        payload: { spec_enforcement: 'routes' },
      });
      assertUpdateFailed();
      assert.equal(response.statusCode, 500, response.body);

      // Two rebuilds — into `routes`, then back — and *both* of them staged.
      // The last mutation of the whole PATCH is the undo's cutover; custody
      // and original deployment verification follow without any further write.
      const writes = listenPathWrites(from);
      const onFinal = writes.filter((write) => write.listenPath === finalPath);
      assert.equal(onFinal.length, 2, 'each rebuild ends with one move onto the real path');
      assertConversionVerification(onFinal[1] as PathWrite, proxyId, true);
      for (const write of writes) {
        if (onFinal.some((entry) => entry.at === write.at)) continue;
        assert.match(write.listenPath, STAGING_PATH, `${write.call} must be on a staging path`);
      }

      // Back exactly where it started: docs_only, no spec, same associations.
      assert.equal(harness.edge.apiSpecForProxy(proxyId), undefined);
      assert.equal(String(harness.edge.proxyServing(finalPath)?.id), proxyId);
      assert.deepEqual(associatedIds(harness, proxyId), before);
      assert.deepEqual(effectiveNames(harness, proxyId), ['access_control', 'key_auth']);
    });

    it('shows the provider the real path, never the staging one', async () => {
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({ slug: 'stage-invoke' }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      assert.equal(api.listen_path, '/nexus/stage-invoke');
      // `invoke_url`, when the deployment has a gateway URL configured, is the
      // real path too — a staging path must never escape into the portal.
      if (api.invoke_url !== null) assert.match(api.invoke_url, NEXUS_STAGE_INVOKE);

      const detail = await harness.authed(provider, {
        method: 'GET',
        url: `/api/apis/${api.id}`,
      });
      assert.equal(detail.json<GetApiResponse>().api.listen_path, '/nexus/stage-invoke');

      const audit = await harness.auditRows('api.publish');
      const row = audit.find((entry) => entry.target_id === api.id);
      assert.equal(row?.details.listen_path, '/nexus/stage-invoke');
    });
  });
});

describe('publishing with Redis-synced rate limits', () => {
  let harness: TestApp;
  let provider: TestSession;

  before(async () => {
    harness = await buildTestApp({
      env: {
        FERRUM_RATE_LIMIT_SYNC_MODE: 'redis',
        FERRUM_RATE_LIMIT_REDIS_URL: 'redis://cache.example.com:6379/2',
        FERRUM_RATE_LIMIT_REDIS_TLS: 'true',
      },
    });
    await harness.registerUser({ email: 'sync-founder@example.test' });
    provider = await harness.registerUser({
      email: 'sync-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  it('stamps the endpoint onto the rate_limiting config, on publish and on PATCH', async () => {
    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({
        slug: 'synced',
        rate_limit: { limit: 100, window_seconds: 60 },
      }),
    });
    assert.equal(published.statusCode, 201, published.body);
    const api = published.json<PublishApiResponse>().api;
    const proxyId = String(api.ferrum_proxy_id);

    // The exact body Edge receives: without `sync_mode`/`redis_url` the
    // counters would be per gateway process, so N replicas would enforce N×
    // the provider's quota.
    assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
      limit_by: 'consumer',
      expose_headers: true,
      limits: [{ scope: 'default', window_seconds: 60, max_requests: 100 }],
      sync_mode: 'redis',
      redis_url: 'redis://cache.example.com:6379/2',
      redis_tls: true,
    });

    const patched = await harness.authed(provider, {
      method: 'PATCH',
      url: `/api/apis/${api.id}`,
      payload: { rate_limit: { limit: 5, window_seconds: 1 } },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.deepEqual(harness.edge.pluginForProxy(proxyId, 'rate_limiting')?.config, {
      limit_by: 'consumer',
      expose_headers: true,
      limits: [{ scope: 'default', window_seconds: 1, max_requests: 5 }],
      sync_mode: 'redis',
      redis_url: 'redis://cache.example.com:6379/2',
      redis_tls: true,
    });
  });
});

describe('routes enforcement at catalog invoke URLs (issue #249)', () => {
  const namespace = 'ferrum-audit-main';
  const origin = 'https://gateway.example.test';
  let harness: TestApp;
  let provider: TestSession;

  before(async () => {
    harness = await buildTestApp({
      env: { FERRUM_NAMESPACE: namespace, FERRUM_GATEWAY_PUBLIC_URL: `${origin}/` },
    });
    await harness.registerUser({ role: 'client' });
    provider = await harness.registerUser({ role: 'provider' });
  });

  after(async () => {
    await harness.close();
  });

  beforeEach(() => {
    harness.edge.reset();
  });

  /** Evaluate only routes admission from the effective generated plugin, not auth or HTTP I/O. */
  function assertAdmission(
    proxyId: string,
    invokeUrl: string,
    method: string,
    suffix: string,
    allowed: boolean,
  ): void {
    const listenPath = new URL(invokeUrl).pathname;
    assert.equal(harness.edge.proxyServing(listenPath, namespace)?.id, proxyId);
    const validator = harness.edge
      .effectivePluginsForProxy(proxyId, namespace)
      .find((plugin) => plugin.plugin_name === 'openapi_validator');
    if (!validator) {
      assert.equal(allowed, true, 'documentation-only mode leaves routes unrestricted');
      return;
    }
    const config = validator.config as Record<string, unknown>;
    assert.equal(config.enforcement_mode, 'block');
    assert.equal(config.fail_on_unknown_operation, true);
    assert.ok(Array.isArray(config.operations));
    const path = new URL(`${invokeUrl}${suffix}`).pathname;
    const matches = config.operations.some(
      (operation: Record<string, unknown>) =>
        operation.method === method && new RegExp(String(operation.path_regex)).test(path),
    );
    assert.equal(matches, allowed, `${method} ${path}`);
  }

  const cases = [
    { slug: 'audit-browser-publish', server: undefined, upstream: 'https://backend.example.test' },
    {
      slug: 'absolute-server-base',
      server: 'https://provider.example.test/private/v1/',
      upstream: 'https://backend.example.test/backend/v2/',
    },
    {
      slug: 'repeated-server-base',
      server: `/${namespace}/repeated-server-base`,
      upstream: 'https://backend.example.test/backend/v2/',
    },
  ];

  for (const entry of cases) {
    it(`keeps ${entry.slug} available through publish, conversion and revision`, async () => {
      const responses = { '200': { description: 'OK' } };
      const initial = {
        openapi: '3.1.0',
        info: { title: 'Invoke paths', version: '1.0.0' },
        ...(entry.server === undefined ? {} : { servers: [{ url: entry.server }] }),
        paths: {
          '/': { get: { responses } },
          '/health': { get: { responses } },
          '/echo': { post: { responses } },
          '/items/': { get: { responses } },
        },
      };
      const raw = JSON.stringify(initial, null, 2);
      const published = await harness.authed(provider, {
        method: 'POST',
        url: '/api/apis',
        payload: publishPayload({
          slug: entry.slug,
          spec: raw,
          spec_enforcement: 'routes',
          upstream_url: entry.upstream,
          timeouts: { connect_ms: 1_500, read_ms: 20_000, write_ms: 25_000 },
          rate_limit: { limit: 100, window_seconds: 60 },
        }),
      });
      assert.equal(published.statusCode, 201, published.body);
      const api = published.json<PublishApiResponse>().api;
      const proxyId = String(api.ferrum_proxy_id);
      const detail = await harness.authed(provider, {
        method: 'GET',
        url: `/api/catalog/${entry.slug}`,
      });
      assert.equal(detail.statusCode, 200, detail.body);
      const invokeUrl = detail.json<CatalogDetailResponse>().api.invoke_url;
      assert.equal(invokeUrl, `${origin}/${namespace}/${entry.slug}`);
      assert.ok(invokeUrl);
      const proxy = harness.edge.proxyServing(`/${namespace}/${entry.slug}`, namespace);
      assert.ok(proxy);
      proxy.preserve_host_header = true;
      proxy.backend_tls_verify_server_cert = false;
      const { api_spec_id: _specId, plugins: _plugins, ...runtime } = proxy;
      const handOwned = harness.edge
        .pluginsForProxy(proxyId, namespace)
        .filter((plugin) => plugin.plugin_name !== 'openapi_validator');

      const assertAvailable = (level: 'routes' | 'docs_only'): void => {
        const current = harness.edge.proxyServing(`/${namespace}/${entry.slug}`, namespace);
        assert.ok(current);
        for (const [field, value] of Object.entries(runtime)) {
          if (field === 'created_at' || field === 'updated_at') continue;
          assert.deepEqual(current[field], value, field);
        }
        assert.equal(current.backend_host, 'backend.example.test');
        assert.equal(
          current.backend_path ?? null,
          entry.server === undefined ? null : '/backend/v2',
        );
        for (const plugin of handOwned) {
          const carried = harness.edge.pluginConfigs.get(`${namespace}/${plugin.id}`);
          assert.equal(carried?.plugin_name, plugin.plugin_name);
          assert.equal(carried?.enabled, plugin.enabled);
          assert.deepEqual(carried?.config, plugin.config);
          assert.ok(
            harness.edge
              .effectivePluginsForProxy(proxyId, namespace)
              .some((effective) => effective.id === plugin.id),
          );
        }
        assert.equal(
          !!harness.edge.pluginForProxy(proxyId, 'openapi_validator', namespace),
          level === 'routes',
        );
        for (const [method, suffix] of [
          ['GET', ''],
          ['GET', '/health'],
          ['POST', '/echo'],
          ['GET', '/items/'],
        ] as const) {
          assertAdmission(proxyId, invokeUrl, method, suffix, true);
        }
        for (const [method, suffix] of [
          ['GET', '/'],
          ['GET', '/unknown'],
          ['DELETE', '/health'],
          ['GET', '/echo'],
          ['GET', '/items'],
          ['GET', `/${namespace}/${entry.slug}/health`],
          ['GET', '/backend/v2/health'],
        ] as const) {
          assertAdmission(proxyId, invokeUrl, method, suffix, level === 'docs_only');
        }
      };

      assertAvailable('routes');
      assert.equal((await harness.store.apiSpecs.findCurrentByApi(api.id))?.raw_spec, raw);
      for (const level of ['docs_only', 'routes'] as const) {
        const converted = await harness.authed(provider, {
          method: 'PATCH',
          url: `/api/apis/${api.id}`,
          payload: { spec_enforcement: level },
        });
        assert.equal(converted.statusCode, 200, converted.body);
        assertAvailable(level);
      }

      const referenced = {
        servers: [{ url: '/referenced-base' }],
        get: { responses },
        post: { servers: [{ url: '/referenced-operation' }], responses },
      };
      const revisedRaw = JSON.stringify({
        ...initial,
        info: { ...initial.info, version: '2.0.0' },
        paths: {
          ...initial.paths,
          '/health': { servers: [{ url: '/path-base' }], get: { responses } },
          '/echo': { post: { servers: [{ url: '/operation-base' }], responses } },
          '/shared': { $ref: '#/components/pathItems/Shared' },
          '/hook': { $ref: '#/webhooks/Shared' },
          '/alias': { $ref: '#/paths/~1health', servers: [{ url: '/sibling-base' }] },
        },
        components: { pathItems: { Shared: referenced } },
        webhooks: { Shared: referenced },
      });
      const revised = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${api.id}/spec`,
        payload: { spec: revisedRaw },
      });
      assert.equal(revised.statusCode, 200, revised.body);
      assertAvailable('routes');
      for (const suffix of ['/shared', '/hook']) {
        assertAdmission(proxyId, invokeUrl, 'GET', suffix, true);
        assertAdmission(proxyId, invokeUrl, 'POST', suffix, true);
        assertAdmission(proxyId, invokeUrl, 'DELETE', suffix, false);
      }
      assertAdmission(proxyId, invokeUrl, 'GET', '/alias', true);
      assertAdmission(proxyId, invokeUrl, 'GET', '/path-base/health', false);
      assertAdmission(proxyId, invokeUrl, 'POST', '/operation-base/echo', false);
      assert.equal((await harness.store.apiSpecs.findCurrentByApi(api.id))?.raw_spec, revisedRaw);
      assert.deepEqual(harness.edge.apiSpecForProxy(proxyId, namespace)?.document.servers, [
        { url: '/' },
      ]);
    });
  }
});

describe('publishing — an upstream name that resolves to a private address', () => {
  // GHSA-m4qx-h386-j5jp: the suffix denylist never sees `127.0.0.1.nip.io`, and
  // an attacker-controlled record can point anywhere. The policy resolves the
  // name, so all three places a backend reaches the gateway must refuse it.
  const REBIND = 'rebind.example.com';
  // A private address that is not the gateway's own host (the test harness's
  // mock Edge listens on 127.0.0.1), so this exercises the privacy refusal
  // rather than the gateway-origin loop guard.
  const REBIND_ADDRESS = '10.20.30.40';
  let harness: TestApp;
  let provider: TestSession;

  before(async () => {
    harness = await buildTestApp({
      deps: {
        upstreamResolver: fakeUpstreamResolver({
          [REBIND]: [{ address: REBIND_ADDRESS, family: 4 }],
        }),
      },
    });
    await harness.registerUser({ email: 'dns-founder@example.test' });
    provider = await harness.registerUser({
      email: 'dns-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  /** Assert a 400 `SPEC_INVALID` naming the resolved private address. */
  function assertRefused(response: { statusCode: number; body: string }): void {
    assert.equal(response.statusCode, 400, response.body);
    const body = JSON.parse(response.body) as ApiErrorBody;
    assert.equal(body.error.code, 'SPEC_INVALID');
    assert.deepEqual(body.error.details, {
      field: 'upstream_url',
      host: REBIND,
      reason: 'private_upstream',
      resolved: [REBIND_ADDRESS],
    });
  }

  it('refuses the publish and leaves the gateway untouched', async () => {
    harness.edge.reset();
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({ slug: 'dns-publish', upstream_url: `http://${REBIND}:9000` }),
    });
    assertRefused(response);
    assert.equal(harness.edge.proxies.size, 0, 'nothing reached the gateway');
    assert.equal(await harness.store.apis.findBySlug('dns-publish'), null);
  });

  it('refuses a PATCH that repoints the proxy at it', async () => {
    harness.edge.reset();
    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({
        slug: 'dns-patch',
        spec: specWithServer('https://good.example.com:8443'),
      }),
    });
    assert.equal(published.statusCode, 201, published.body);
    const api = published.json<PublishApiResponse>().api;
    const proxyKey = `nexus/${String(api.ferrum_proxy_id)}`;
    const before = harness.edge.proxies.get(proxyKey);

    const response = await harness.authed(provider, {
      method: 'PATCH',
      url: `/api/apis/${api.id}`,
      payload: { upstream_url: `http://${REBIND}:9000` },
    });
    assertRefused(response);
    assert.deepEqual(harness.edge.proxies.get(proxyKey), before, 'the backend did not move');
    assert.equal(
      (await harness.store.apis.findById(api.id))?.upstream_url,
      'https://good.example.com:8443',
    );
  });

  it('refuses a spec revision whose servers[0] moves the backend to it', async () => {
    harness.edge.reset();
    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({
        slug: 'dns-spec',
        spec: specWithServer('https://good.example.com:8443'),
      }),
    });
    assert.equal(published.statusCode, 201, published.body);
    const api = published.json<PublishApiResponse>().api;
    const proxyKey = `nexus/${String(api.ferrum_proxy_id)}`;
    const before = harness.edge.proxies.get(proxyKey);

    const response = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${api.id}/spec`,
      payload: { spec: specWithServer(`http://${REBIND}:9000`, '3.0.0') },
    });
    assertRefused(response);
    assert.deepEqual(harness.edge.proxies.get(proxyKey), before, 'the backend did not move');
  });

  it('still publishes a name that resolves publicly', async () => {
    harness.edge.reset();
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({ slug: 'dns-ok', upstream_url: 'http://elsewhere.example.com:80' }),
    });
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(harness.edge.proxyByName('nexus-dns-ok')?.backend_host, 'elsewhere.example.com');
  });
});
/* ── Abuse controls ───────────────────────────────────────────────────────
 *
 * GHSA-g32g-g9q4-q5wr: registration may be open, and every publishing mutation
 * cost several Ferrum Edge round trips and up to `MAX_SPEC_BYTES` of storage
 * with neither a per-account ceiling nor a request limit. Two controls, tested
 * separately because they bound different things: the quota bounds the *total*
 * an account may hold, the limiter bounds the *rate* at which it may ask.
 */

describe('per-owner API quota', () => {
  let harness: TestApp;
  let provider: TestSession;
  let admin: TestSession;

  before(async () => {
    // A deliberately tiny ceiling: the boundary is the whole point, and two is
    // the smallest number that distinguishes "at the limit" from "the first
    // one".
    harness = await buildTestApp({ env: { NEXUS_MAX_APIS_PER_OWNER: '2' } });
    admin = await harness.registerUser({ email: 'quota-founder@example.test' });
    provider = await harness.registerUser({
      email: 'quota-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  /** Publish one API for `session` and return the raw response. */
  async function publish(session: TestSession, slug: string): Promise<LightMyRequestResponse> {
    return harness.authed(session, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: `API ${slug}`,
        slug,
        version: '1.0.0',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
  }

  it('refuses the publish that would take an account past the limit', async () => {
    assert.equal((await publish(provider, 'quota-one')).statusCode, 201);
    assert.equal((await publish(provider, 'quota-two')).statusCode, 201);

    const proxiesBefore = harness.edge.proxies.size;
    const refused = await publish(provider, 'quota-three');
    assert.equal(refused.statusCode, 429, refused.body);

    const body = JSON.parse(refused.body) as ApiErrorBody;
    assert.equal(body.error.code, 'QUOTA_EXCEEDED');
    assert.deepEqual(body.error.details, {
      limit: 2,
      current: 2,
      setting: 'NEXUS_MAX_APIS_PER_OWNER',
    });
    // A provider has to be able to act on it without reading the source.
    assert.match(body.error.message, DELETE_API_ADMINISTRATOR);

    // Refused before the first gateway write, so there is nothing to roll back
    // and nothing half-created — not a proxy, not a plugin, not a slug.
    assert.equal(harness.edge.proxies.size, proxiesBefore);
    assert.equal(harness.edge.proxyByName('nexus-quota-three'), undefined);
    assert.equal(harness.edge.proxyServing('/nexus/quota-three'), undefined);
    assert.equal(await harness.store.apis.findBySlug('quota-three'), null);
  });

  it('frees a slot when an API is deleted', async () => {
    const listed = await harness.authed(provider, { method: 'GET', url: '/api/apis?mine=true' });
    const mine = listed.json<ListApisResponse>().items;
    assert.equal(mine.length, 2);

    const removed = await harness.authed(provider, {
      method: 'DELETE',
      url: `/api/apis/${mine[0]?.id}`,
    });
    assert.equal(removed.statusCode, 200, removed.body);

    const retry = await publish(provider, 'quota-four');
    assert.equal(retry.statusCode, 201, retry.body);
  });

  it('counts each owner separately, and does not exempt an admin', async () => {
    // The other account starts from zero even though the portal is at its
    // per-owner ceiling twice over.
    assert.equal((await publish(admin, 'quota-admin-one')).statusCode, 201);
    assert.equal((await publish(admin, 'quota-admin-two')).statusCode, 201);
    // …and then hits the same wall. An exemption is a bypass, and the case
    // worth defending against is an admin account that has been taken over.
    const refused = await publish(admin, 'quota-admin-three');
    assert.equal(refused.statusCode, 429, refused.body);
    assert.equal(errorCode(refused.body), 'QUOTA_EXCEEDED');
  });

  it('publishes without a ceiling when the limit is zero', async () => {
    const unlimited = await buildTestApp({ env: { NEXUS_MAX_APIS_PER_OWNER: '0' } });
    try {
      await unlimited.registerUser({ email: 'unlimited-founder@example.test' });
      const session = await unlimited.registerUser({
        email: 'unlimited-provider@example.test',
        role: 'provider',
      });
      for (const slug of ['zero-one', 'zero-two', 'zero-three']) {
        const response = await unlimited.authed(session, {
          method: 'POST',
          url: '/api/apis',
          payload: {
            name: `API ${slug}`,
            slug,
            version: '1.0.0',
            spec: SAMPLE_SPEC_YAML,
            auth_plugin: 'key_auth',
            requestable: false,
            visibility: 'public',
          },
        });
        assert.equal(response.statusCode, 201, response.body);
      }
      assert.equal(await unlimited.store.apis.count({ owner_user_id: session.user.id }), 3);
    } finally {
      await unlimited.close();
    }
  });

  it('does not let a burst from one account oversubscribe the limit', async () => {
    const burst = await buildTestApp({ env: { NEXUS_MAX_APIS_PER_OWNER: '2' } });
    try {
      await burst.registerUser({ email: 'burst-founder@example.test' });
      const session = await burst.registerUser({
        email: 'burst-provider@example.test',
        role: 'provider',
      });
      // Six at once. Without the per-owner lock every one of them reads a count
      // of zero before any of them writes a row, and all six succeed.
      const responses = await Promise.all(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((slug) =>
          burst.authed(session, {
            method: 'POST',
            url: '/api/apis',
            payload: {
              name: `Burst ${slug}`,
              slug: `burst-${slug}`,
              version: '1.0.0',
              spec: SAMPLE_SPEC_YAML,
              auth_plugin: 'key_auth',
              requestable: false,
              visibility: 'public',
            },
          }),
        ),
      );
      assert.equal(responses.filter((response) => response.statusCode === 201).length, 2);
      for (const response of responses.filter((entry) => entry.statusCode !== 201)) {
        assert.equal(response.statusCode, 429, response.body);
        assert.equal(errorCode(response.body), 'QUOTA_EXCEEDED');
      }
      assert.equal(await burst.store.apis.count({ owner_user_id: session.user.id }), 2);
      // And the gateway is not carrying proxies for the four that lost.
      assert.equal(burst.edge.proxies.size, 2);
    } finally {
      await burst.close();
    }
  });
});

/**
 * Whether a spec revision repoints the proxy.
 *
 * An API follows its document while its recorded `upstream_url` is still the
 * normalized `servers[0]` of the *previous* revision; anything else is a pin
 * the provider chose, and a document that moves must not overrule it. The
 * comparison is the whole normalized upstream — scheme, host, port and base
 * path — because a document that moves `/v2` to `/v3` on the same host moves
 * the backend just as surely as one that changes hosts.
 */
describe('spec upstream following', () => {
  let harness: TestApp;
  let provider: TestSession;
  const restorations: (() => void)[] = [];

  before(async () => {
    harness = await buildTestApp();
    await harness.registerUser({ email: 'follow-founder@example.test' });
    provider = await harness.registerUser({
      email: 'follow-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  afterEach(() => {
    for (const restore of restorations.splice(0).reverse()) restore();
  });

  /** The proxy's backend, in the same normalized form the `apis` row stores. */
  function gatewayBackend(proxyId: string): string {
    const proxy = harness.edge.proxies.get(`nexus/${proxyId}`);
    assert.ok(proxy, `expected proxy ${proxyId} to exist`);
    const path = proxy.backend_path ?? '';
    return `${String(proxy.backend_scheme)}://${String(proxy.backend_host)}:${String(
      proxy.backend_port,
    )}${String(path)}`;
  }

  async function publishFollowing(
    slug: string,
    enforcement: 'docs_only' | 'routes',
    server: string,
    pin?: string,
  ): Promise<{ apiId: string; proxyId: string }> {
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({
        slug,
        spec: specWithServer(server),
        spec_enforcement: enforcement,
        ...(pin === undefined ? {} : { upstream_url: pin }),
      }),
    });
    assert.equal(response.statusCode, 201, response.body);
    const api = response.json<PublishApiResponse>().api;
    return { apiId: api.id, proxyId: String(api.ferrum_proxy_id) };
  }

  async function revise(apiId: string, server: string, version = '2.0.0'): Promise<number> {
    const response = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec: specWithServer(server, version) },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.statusCode;
  }

  /** Publish at `from`, upload a revision at `to`, assert the backend moved. */
  async function assertMoves(
    slug: string,
    enforcement: 'docs_only' | 'routes',
    from: string,
    to: string,
    expected: string,
  ): Promise<void> {
    const { apiId, proxyId } = await publishFollowing(slug, enforcement, from);
    await revise(apiId, to);
    assert.equal(gatewayBackend(proxyId), expected, 'the gateway followed the document');
    assert.equal(
      (await harness.store.apis.findById(apiId))?.upstream_url,
      expected,
      'the recorded upstream followed the gateway',
    );
  }

  for (const enforcement of ['docs_only', 'routes'] as const) {
    it(`follows a base-path-only change in ${enforcement} mode`, async () => {
      await assertMoves(
        `follow-path-${enforcement}`,
        enforcement,
        'https://billing.example.com:8443/v2',
        'https://billing.example.com:8443/v3',
        'https://billing.example.com:8443/v3',
      );
    });

    it(`follows a scheme-only change in ${enforcement} mode`, async () => {
      await assertMoves(
        `follow-scheme-${enforcement}`,
        enforcement,
        'http://billing.example.com:8443/v2',
        'https://billing.example.com:8443/v2',
        'https://billing.example.com:8443/v2',
      );
    });

    it(`follows a host change in ${enforcement} mode`, async () => {
      await assertMoves(
        `follow-host-${enforcement}`,
        enforcement,
        'https://one.example.com:8443/v2',
        'https://two.example.com:8443/v2',
        'https://two.example.com:8443/v2',
      );
    });

    it(`follows a port change in ${enforcement} mode`, async () => {
      await assertMoves(
        `follow-port-${enforcement}`,
        enforcement,
        'https://billing.example.com:8443/v2',
        'https://billing.example.com:9443/v2',
        'https://billing.example.com:9443/v2',
      );
    });

    it(`leaves a same-host pin alone in ${enforcement} mode`, async () => {
      // The pin differs from the document only in its base path, which is
      // exactly the shape a host-and-port comparison mistook for "following".
      const { apiId, proxyId } = await publishFollowing(
        `follow-pinned-${enforcement}`,
        enforcement,
        'https://billing.example.com:8443/v2',
        'https://billing.example.com:8443/pinned',
      );
      assert.equal(gatewayBackend(proxyId), 'https://billing.example.com:8443/pinned');

      await revise(apiId, 'https://billing.example.com:8443/v3');
      assert.equal(
        gatewayBackend(proxyId),
        'https://billing.example.com:8443/pinned',
        'a pinned backend ignores the document',
      );
      assert.equal(
        (await harness.store.apis.findById(apiId))?.upstream_url,
        'https://billing.example.com:8443/pinned',
      );

      // And it stays pinned across a second revision, so the rule is a property
      // of the row rather than of one comparison.
      await revise(apiId, 'https://billing.example.com:8443/v4', '3.0.0');
      assert.equal(gatewayBackend(proxyId), 'https://billing.example.com:8443/pinned');
    });

    it(`keeps the gateway, the row and the document in step on rollback in ${enforcement} mode`, async () => {
      const slug = `follow-rollback-${enforcement}`;
      const { apiId, proxyId } = await publishFollowing(
        slug,
        enforcement,
        'https://billing.example.com:8443/v2',
      );

      const before = harness.edge.requests.length;
      const assertTransactionFailed = failNextTransaction(
        harness,
        'database is gone',
        restorations,
        1,
      );
      const failed = await harness.authed(provider, {
        method: 'PUT',
        url: `/api/apis/${apiId}/spec`,
        payload: { spec: specWithServer('https://billing.example.com:8443/v3', '2.0.0') },
      });
      assert.equal(failed.statusCode, 500, failed.body);
      assertTransactionFailed();
      assert.ok(
        edgeWroteSince(harness, before, '/v3'),
        'the backend followed the new document before the store failed',
      );

      assert.equal(gatewayBackend(proxyId), 'https://billing.example.com:8443/v2');
      assert.equal(
        (await harness.store.apis.findById(apiId))?.upstream_url,
        'https://billing.example.com:8443/v2',
      );
      const current = await harness.store.apiSpecs.findCurrentByApi(apiId);
      assert.match(String(current?.raw_spec), BILLING_V2_UPSTREAM);

      // The next revision still follows: the rollback did not pin anything.
      await revise(apiId, 'https://billing.example.com:8443/v3');
      assert.equal(gatewayBackend(proxyId), 'https://billing.example.com:8443/v3');
    });
  }
});

/**
 * The API-count quota bounds proxies and slugs; on its own it bounds no
 * storage, because every `PUT /api/apis/:id/spec` used to keep another
 * `MAX_SPEC_BYTES` document for ever. One API revised in a loop was therefore
 * an unbounded write path for a semi-trusted `provider` account.
 */
describe('bounded spec revision history', () => {
  let harness: TestApp;
  let provider: TestSession;

  before(async () => {
    // Two historical revisions plus the current one: the smallest limit that
    // still distinguishes "kept because it is recent" from "kept because it is
    // current".
    harness = await buildTestApp({ env: { NEXUS_SPEC_HISTORY_LIMIT: '2' } });
    await harness.registerUser({ email: 'history-founder@example.test' });
    provider = await harness.registerUser({
      email: 'history-provider@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  async function publish(slug: string): Promise<string> {
    const response = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: publishPayload({ slug, spec: specWithServer('https://v1.example.com:8443') }),
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<PublishApiResponse>().api.id;
  }

  async function revise(apiId: string, version: string): Promise<LightMyRequestResponse> {
    return harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec: specWithServer('https://v1.example.com:8443', version) },
    });
  }

  /** Every stored revision for an API: the current one, then history newest first. */
  async function revisions(
    apiId: string,
  ): Promise<{ version: string; current: boolean; seq: number }[]> {
    const page = await harness.store.apiSpecs.list({ api_id: apiId });
    return page.items.map((spec) => ({
      version: String(spec.parsed_version),
      current: spec.is_current,
      seq: spec.revision_seq,
    }));
  }

  it('keeps the newest N historical revisions and the current one', async () => {
    const apiId = await publish('history-bound');
    for (const version of ['2.0.0', '3.0.0', '4.0.0', '5.0.0']) {
      const response = await revise(apiId, version);
      assert.equal(response.statusCode, 200, response.body);
    }

    // `NEXUS_SPEC_HISTORY_LIMIT` historical revisions, plus the current one.
    // The `revision_seq` values are asserted too: five revisions published in
    // a row share a millisecond often enough that ordering by `created_at`
    // used to make this test flaky and delete the wrong rows (issue #270).
    assert.deepEqual(await revisions(apiId), [
      { version: '5.0.0', current: true, seq: 5 },
      { version: '4.0.0', current: false, seq: 4 },
      { version: '3.0.0', current: false, seq: 3 },
    ]);
  });

  it('never prunes the current revision, however many times it is replaced', async () => {
    const apiId = await publish('history-current');
    for (let round = 0; round < 6; round += 1) {
      assert.equal((await revise(apiId, `9.${round}.0`)).statusCode, 200);
      const stored = await revisions(apiId);
      assert.equal(stored.filter((spec) => spec.current).length, 1);
      assert.ok(stored.length <= 3, `expected at most 3 rows, found ${stored.length}`);
    }
    assert.equal((await revisions(apiId))[0]?.version, '9.5.0');
  });

  it('prunes nothing when the gateway write fails', async () => {
    const apiId = await publish('history-gateway-fails');
    for (const version of ['2.0.0', '3.0.0', '4.0.0']) {
      assert.equal((await revise(apiId, version)).statusCode, 200);
    }
    const before = await revisions(apiId);
    assert.equal(before.length, 3);

    harness.edge.queueFailure(500, { error: 'config_rejected' }, '/proxies/', 'PUT');
    const failed = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec: specWithServer('https://v2.example.com:8443', '5.0.0') },
    });
    assert.notEqual(failed.statusCode, 200);
    assert.deepEqual(await revisions(apiId), before, 'a refused revision prunes nothing');
  });

  it('takes every retained revision down with the API', async () => {
    const apiId = await publish('history-delete');
    for (const version of ['2.0.0', '3.0.0']) {
      assert.equal((await revise(apiId, version)).statusCode, 200);
    }
    assert.equal((await revisions(apiId)).length, 3);

    const removed = await harness.authed(provider, {
      method: 'DELETE',
      url: `/api/apis/${apiId}`,
    });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal((await revisions(apiId)).length, 0);
  });
});

describe('publishing rate limit', () => {
  let harness: TestApp;
  let first: TestSession;
  let second: TestSession;
  let revisionDiffUser: TestSession;

  before(async () => {
    // The limiter is forced off under `NEXUS_ENV=test`, so this app runs as a
    // development one with it explicitly on.
    harness = await buildTestApp({
      env: { NEXUS_ENV: 'development', NEXUS_RATE_LIMIT_ENABLED: 'true' },
      deps: { startOutboxWorker: false },
    });
    await harness.registerUser({ email: 'limit-founder@example.test' });
    first = await harness.registerUser({ email: 'limit-one@example.test', role: 'provider' });
    second = await harness.registerUser({ email: 'limit-two@example.test', role: 'provider' });
    revisionDiffUser = await harness.registerUser({
      email: 'limit-revision-diff@example.test',
      role: 'provider',
    });
  });

  after(async () => {
    await harness.close();
  });

  /**
   * A cheap mutating request on the limited scope.
   *
   * A `PATCH` of an API that does not exist is a `404` — it never reaches the
   * gateway or the store's write path — which is exactly what a test of the
   * *limiter* wants: the limiter runs before the handler, so the status
   * distinguishes "counted and allowed" from "counted and refused" without
   * publishing thirty APIs to get there.
   */
  async function patchMissing(session: TestSession): Promise<LightMyRequestResponse> {
    return harness.authed(session, {
      method: 'PATCH',
      url: '/api/apis/00000000-0000-4000-8000-000000000000',
      payload: { description: 'noop' },
    });
  }

  it('refuses the 31st mutation in a minute with RATE_LIMITED', async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 34; attempt += 1) {
      statuses.push((await patchMissing(first)).statusCode);
    }
    assert.equal(
      statuses.filter((status) => status === 404).length,
      30,
      `the limit is 30/minute: ${statuses.join(',')}`,
    );
    const refused = await patchMissing(first);
    assert.equal(refused.statusCode, 429);
    assert.equal(errorCode(refused.body), 'RATE_LIMITED');
  });

  it('gives each account its own bucket rather than keying on the address', async () => {
    // `first` is already over its limit from the test above, and both accounts
    // present the same 127.0.0.1 to `app.inject`. An IP-keyed limiter would
    // refuse this; a user-keyed one lets it through — which also proves the
    // session hook has run by the time the limiter reads `request.currentUser`.
    assert.equal((await patchMissing(first)).statusCode, 429);
    const other = await patchMissing(second);
    assert.equal(other.statusCode, 404, other.body);
  });

  it('rate limits revision diffs because they parse and compare two specifications', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    const url = `/api/apis/${missing}/revisions/${missing}/diff`;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await harness.authed(revisionDiffUser, { method: 'GET', url });
      assert.equal(response.statusCode, 404, response.body);
    }

    const refused = await harness.authed(revisionDiffUser, { method: 'GET', url });
    assert.equal(refused.statusCode, 429, refused.body);
    assert.equal(errorCode(refused.body), 'RATE_LIMITED');
  });

  it('limits usage reads per account, not per address (#680)', async () => {
    // Both accounts present the same 127.0.0.1 to `app.inject`, so an
    // IP-keyed limiter would refuse `second` once `revisionDiffUser` is spent.
    const url = '/api/apis/00000000-0000-4000-8000-000000000000/usage';
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const response = await harness.authed(revisionDiffUser, { method: 'GET', url });
      assert.equal(response.statusCode, 404, response.body);
    }
    const refused = await harness.authed(revisionDiffUser, { method: 'GET', url });
    assert.equal(refused.statusCode, 429, refused.body);
    assert.equal(errorCode(refused.body), 'RATE_LIMITED');

    const other = await harness.authed(second, { method: 'GET', url });
    assert.equal(other.statusCode, 404, other.body);
  });

  it('leaves the reads alone', async () => {
    // The provider's own list is cheap and the SPA polls it, so it remains
    // unlimited. Expensive revision diffs are the deliberate read-only exception.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await harness.authed(first, { method: 'GET', url: '/api/apis' });
      assert.equal(response.statusCode, 200, response.body);
    }
  });
});

/**
 * The 2 MiB document limit is a UTF-8 byte limit, refused with `SPEC_INVALID`
 * naming it (ferrum-nexus#812). The request schema used to carry a character
 * ceiling at the same constant, so an ASCII document one byte over got
 * `VALIDATION_FAILED` ("characters") instead.
 */
describe('the 2 MiB OpenAPI document limit', () => {
  let harness: TestApp;
  let provider: TestSession;
  let apiId: string;

  /** `SAMPLE_SPEC_YAML` padded with a trailing comment to exactly `bytes` UTF-8 bytes. */
  function asciiSpecOf(bytes: number): string {
    const head = `${SAMPLE_SPEC_YAML.trimEnd()}\n# `;
    const spec = head + 'x'.repeat(bytes - Buffer.byteLength(head, 'utf8'));
    assert.equal(Buffer.byteLength(spec, 'utf8'), bytes);
    assert.equal(spec.length, bytes, 'ASCII: one character per byte');
    return spec;
  }

  function assertSizeRefusal(response: LightMyRequestResponse, bytes: number): void {
    assert.equal(response.statusCode, 400, response.body);
    const body = response.json<ApiErrorBody>();
    assert.equal(body.error.code, 'SPEC_INVALID', response.body);
    assert.deepEqual(body.error.details, { bytes, limit: MAX_SPEC_BYTES });
  }

  before(async () => {
    harness = await buildTestApp();
    await harness.registerUser({ email: 'spec-size-founder@example.test' });
    provider = await harness.registerUser({
      email: 'spec-size-provider@example.test',
      role: 'provider',
    });
    const published = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: 'Spec size',
        slug: 'spec-size',
        spec: SAMPLE_SPEC_YAML,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
    assert.equal(published.statusCode, 201, published.body);
    apiId = published.json<PublishApiResponse>().api.id;
  });

  after(async () => {
    await harness.close();
  });

  it('refuses an ASCII document one byte over with SPEC_INVALID on publish, replace and diff', async () => {
    const over = MAX_SPEC_BYTES + 1;
    const spec = asciiSpecOf(over);

    const publish = await harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: 'Too big',
        slug: 'spec-size-over',
        spec,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
    assertSizeRefusal(publish, over);
    assert.equal(harness.edge.proxyByName('nexus-spec-size-over'), undefined);

    const replace = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec },
    });
    assertSizeRefusal(replace, over);

    const diff = await harness.authed(provider, {
      method: 'POST',
      url: `/api/apis/${apiId}/spec/diff`,
      payload: { spec },
    });
    assertSizeRefusal(diff, over);
  });

  it('refuses a multi-byte document under 2 MiB characters but over 2 MiB bytes the same way', async () => {
    const head = `${SAMPLE_SPEC_YAML.trimEnd()}\n# `;
    const spec = head + '\u00e9'.repeat(1_200_000);
    const bytes = Buffer.byteLength(spec, 'utf8');
    assert.ok(spec.length < MAX_SPEC_BYTES && bytes > MAX_SPEC_BYTES);
    const replace = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec },
    });
    assertSizeRefusal(replace, bytes);
  });
});
