/**
 * What a **real gateway** permits, against the **packaged portal** (issue #285).
 *
 * Every other suite in this repository asks Nexus whether it believes a
 * decision was applied. These ask Ferrum Edge, by sending requests to the
 * listener a client uses and checking whether they reached the deterministic
 * upstream. Deployment protocol tests additionally compare complete owner
 * snapshots; authenticated traffic remains the proof of application.
 *
 * The stack is the one an operator deploys: the production container image,
 * PostgreSQL, a pinned Edge release, real SMTP. Nothing is stubbed, and the
 * portal has no idea it is under test.
 *
 * Run it with `./e2e/run.sh`; see `e2e/README.md`.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  API_SPEC_NOT_FOUND,
  CONSUMER_NOT_FOUND,
  EDGE_MAX_PAGE_SIZE,
  PLUGIN_CONFIG_NOT_FOUND,
  PROXY_NOT_FOUND,
  SPEC_PARSE_FAILED,
  SPEC_VALIDATION_FAILED,
} from '../../server/src/ferrum-admin/edge-vocabulary.js';
import {
  BACKEND_PATH_PREFIX,
  BACKEND_PATH_PREFIX_REFUSAL,
  CONSUMER_KEYS,
  EDGE_MAX_ACL_GROUPS,
  PLUGIN_CONFIG_ALLOWED_KEYS,
  PLUGIN_CONFIG_KEYS,
  PROMETHEUS_METRICS_SCHEMA_UNSUPPORTED,
  PROMETHEUS_METRICS_UNSUPPORTED_KEYS,
  PROXY_HTTP_METHODS,
  PROXY_KEYS,
} from '../../server/src/test/edge-rules.js';
import { MAX_ACL_GROUPS_PER_CONSUMER } from '../../shared/src/constants.js';
import { PROVIDER_PLUGINS } from '../../shared/src/plugins.js';

import {
  authHeadersFor,
  grantAccess,
  headersFromCatalogSecurity,
  issueCredential,
  publishApi,
  recursiveSpecFor,
  UPSTREAM_URL,
  type IssuedCredential,
  type PublishedApi,
} from './fixtures.js';
import {
  bufferedResponse,
  ADMIN_PASSWORD,
  GATEWAY_URL,
  adminSession,
  callGateway,
  clearMail,
  portal,
  portalRaw,
  reachedUpstream,
  registerVerifiedUser,
  signIn,
  waitFor,
  waitForStack,
  type Session,
} from './harness.js';

const run = promisify(execFile);

function callGatewayUpgrade(
  path: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(path, GATEWAY_URL),
      {
        method: 'GET',
        headers: {
          ...headers,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ statusCode: response.statusCode, body }));
        response.on('error', reject);
      },
    );
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('Expected the gateway to refuse the WebSocket upgrade'));
    });
    request.on('error', reject);
    request.end();
  });
}

/** Unique per run, so a re-run against a warm stack does not collide. */
const RUN = Date.now().toString(36);

/** Compare complete secret-bearing evidence without printing it on an assertion failure. */
function evidenceDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Compose service control, for the restart and restore cases. */
const COMPOSE = (process.env.E2E_COMPOSE ?? 'docker compose').split(' ');

async function compose(...args: string[]): Promise<void> {
  const [command, ...prefix] = COMPOSE;
  if (!command) throw new Error('E2E_COMPOSE is empty');
  await run(command, [...prefix, ...args], {
    cwd: process.env.E2E_PROJECT_DIR ?? process.cwd(),
    env: process.env,
  });
}

/** `compose(...)`, returning what the command wrote to standard output. */
async function composeOutput(...args: string[]): Promise<string> {
  const [command, ...prefix] = COMPOSE;
  if (!command) throw new Error('E2E_COMPOSE is empty');
  const { stdout } = await run(command, [...prefix, ...args], {
    cwd: process.env.E2E_PROJECT_DIR ?? process.cwd(),
    env: process.env,
  });
  return stdout;
}

/** Run one command inside the PostgreSQL service, as its superuser over the local socket. */
async function inPostgres(...command: string[]): Promise<void> {
  await compose('exec', '-T', 'postgres', ...command);
}

/**
 * Run a shell script against the gateway's data volume (`/data`) and the
 * backup volume (`/backup`), in a one-off copy of the init container: Edge's
 * own image is distroless and has no shell to do it with.
 */
async function onGatewayVolume(script: string): Promise<void> {
  const oneOff = ['run', '--rm', '-T', '--no-deps', '--entrypoint', 'sh', 'ferrum-edge-init'];
  await compose(...oneOff, '-c', script);
}

/** The slice of a portal list response the restore case reads. */
interface Listed {
  items: { id: string; status: string }[];
}

describe('packaged Nexus against a real Ferrum Edge', { concurrency: false }, () => {
  let provider: Session;
  let outsider: Session;
  let clients = 0;

  /**
   * A fresh verified client per case.
   *
   * Not an optimisation dodge: Edge caps a consumer at two live credentials of
   * each type, so a suite that issued one per case from a single account would
   * be exhausting a real gateway limit rather than testing anything. A portal
   * has many clients; the suite has many clients.
   */
  async function newClient(): Promise<Session> {
    clients += 1;
    return registerVerifiedUser(`client-${RUN}-${clients}@example.test`, 'client');
  }

  before(async () => {
    await waitForStack();
    await clearMail();

    // The operator account `prepare.ts` bootstrapped, which also turned email
    // verification on. Signing in rather than bootstrapping is what lets this
    // suite and the browser journey share one stack: only the *first*
    // registration becomes `super_admin`, so they cannot each claim it.
    provider = await adminSession();
    assert.equal(provider.role, 'super_admin', 'the stack was not prepared — run ./e2e/run.sh');

    // Every other account goes through the real registration and verification
    // flow, mail included.
    outsider = await registerVerifiedUser(`outsider-${RUN}@example.test`, 'client');
  });

  after(async () => {
    await clearMail();
  });

  for (const level of ['docs_only', 'routes'] as const) {
    it(`${level}: converts through released deployment authority and preserves issued access`, async () => {
      const api = await publishApi(provider, {
        name: 'Conditional deployment acceptance',
        slug: `deployment-${level}-${RUN}`,
        authPlugin: 'key_auth',
        enforcement: level,
      });
      const client = await newClient();
      await grantAccess(client, provider, api.id);
      const credential = await issueCredential(client, 'keyauth');
      const headers = authHeadersFor(credential, 'keyauth');
      const beforeResponse = await gatewayAdmin('GET', '/deployment-snapshot');
      assert.equal(beforeResponse.status, 200);
      assert.equal(beforeResponse.headers.get('cache-control'), 'no-store');
      const before = (await beforeResponse.json()) as {
        profile: string;
        namespace_etag: string;
        evidence: { resources: unknown[] };
        api_specs: { id: string; spec_content: unknown }[];
        api_spec_contents: { id: string; spec_content_base64: string }[];
      };
      assert.equal(before.profile, 'deployment-v1');
      assert.equal(beforeResponse.headers.get('etag'), before.namespace_etag);
      assert.equal(before.evidence.resources.length, 8);
      // Edge v0.9.13 (admin-deployment-snapshot v2): digest-only spec evidence,
      // with one base64 copy of each stored document outside it.
      assert.deepEqual(
        before.api_spec_contents.map((entry) => entry.id),
        before.api_specs.map((spec) => spec.id),
      );
      for (const spec of before.api_specs) {
        assert.ok(!Array.isArray(spec.spec_content), 'spec bytes appear only as a digest');
      }
      const consumers = before.evidence.resources[1] as {
        username: string;
        credentials: { keyauth?: { key: string }[] };
      }[];
      const consumer = consumers.find((row) => row.username === credential.consumerUsername);
      assert.ok(consumer?.credentials.keyauth?.some((row) => row.key === credential.secret.key));
      const stored = await portal<{ api: { ferrum_proxy_id: string } }>(
        'GET',
        `/api/apis/${api.id}`,
        { session: provider },
      );
      const converted = await portal<{
        api: { ferrum_proxy_id: string; gateway_state: string; spec_enforcement: string };
      }>('PATCH', `/api/apis/${api.id}`, {
        session: provider,
        body: { spec_enforcement: level === 'routes' ? 'docs_only' : 'routes' },
      });
      assert.equal(converted.api.ferrum_proxy_id, stored.api.ferrum_proxy_id);
      assert.equal(converted.api.gateway_state, 'deployed');
      const afterResponse = await gatewayAdmin('GET', '/deployment-snapshot');
      assert.equal(afterResponse.status, 200);
      const after = (await afterResponse.json()) as typeof before;
      for (const index of [1, 2, 4, 6]) {
        assert.equal(
          evidenceDigest(after.evidence.resources[index]),
          evidenceDigest(before.evidence.resources[index]),
        );
      }
      const served = await callGateway(`${api.listen_path}/invoices`, { headers });
      assert.equal(served.status, 200);
      assert.ok(reachedUpstream(served));
      const unauthenticated = await callGateway(`${api.listen_path}/invoices`);
      assert.equal(unauthenticated.status, 401);
      assert.equal(reachedUpstream(unauthenticated), false);
      if (converted.api.spec_enforcement === 'routes') {
        const unknown = await callGateway(`${api.listen_path}/not-in-the-spec`, { headers });
        assert.equal(unknown.status, 400);
        assert.equal(reachedUpstream(unknown), false);
      }
    });
  }

  it('refuses a stale original token and invalid conditional modes on the actual owner', async () => {
    const api = await publishApi(provider, {
      name: 'Original authority acceptance',
      slug: `deployment-stale-${RUN}`,
      authPlugin: 'key_auth',
    });
    const client = await newClient();
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const stored = await portal<{ api: { ferrum_proxy_id: string } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider },
    );
    const original = await gatewayAdmin('GET', '/deployment-snapshot');
    assert.equal(original.status, 200);
    const token = original.headers.get('etag');
    assert.ok(token);
    await original.arrayBuffer();
    const unrelated = await newClient();
    await issueCredential(unrelated, 'keyauth');
    const path = `/proxies/${stored.api.ferrum_proxy_id}`;
    const stale = await gatewayAdmin(
      'DELETE',
      `${path}?conditional=true&cleanup_orphaned_upstream=false`,
      undefined,
      { 'if-match': token },
    );
    assert.equal(stale.status, 412);
    const refused = (await stale.json()) as {
      durable: string;
      live: string;
      recovery_cleanup_authorized: boolean;
    };
    assert.equal(refused.durable, 'not_committed');
    assert.equal(refused.live, 'unconfirmed');
    assert.equal(refused.recovery_cleanup_authorized, false);
    for (const query of [
      'conditional=true&conditional=true&cleanup_orphaned_upstream=false',
      'conditional=true&cleanup_orphaned_upstream=false&apply=async',
      'conditional=true&cleanup_orphaned_upstream=true',
    ]) {
      const invalid = await gatewayAdmin('DELETE', `${path}?${query}`, undefined, {
        'if-match': token,
      });
      assert.equal(invalid.status, 400);
      await invalid.arrayBuffer();
    }
    const served = await callGateway(`${api.listen_path}/invoices`, {
      headers: authHeadersFor(credential, 'keyauth'),
    });
    assert.equal(served.status, 200);
    assert.ok(reachedUpstream(served));
  });

  it('replays operator validator fields after a real catalog commit refusal', async () => {
    const api = await publishApi(provider, {
      name: 'Conditional rollback acceptance',
      slug: `deployment-rollback-${RUN}`,
      authPlugin: 'key_auth',
      enforcement: 'routes',
    });
    const client = await newClient();
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const stored = await portal<{ api: { ferrum_proxy_id: string; gateway_state: string } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider },
    );
    const response = await gatewayAdmin('GET', '/deployment-snapshot');
    assert.equal(response.status, 200);
    const original = (await response.json()) as {
      plugin_configs: { id: string; proxy_id: string; plugin_name: string; config: object }[];
    };
    const validator = original.plugin_configs.find(
      (plugin) =>
        plugin.proxy_id === stored.api.ferrum_proxy_id &&
        plugin.plugin_name === 'openapi_validator',
    );
    assert.ok(validator);
    // Edge v0.9.19 requires every plugin-config replace to name the proxies it
    // expects to reference the config.
    const expected = `expected_proxy_ids=${encodeURIComponent(stored.api.ferrum_proxy_id)}`;
    const operator = await gatewayAdmin('PUT', `/plugins/config/${validator.id}?${expected}`, {
      plugin_name: 'openapi_validator',
      scope: 'proxy',
      proxy_id: stored.api.ferrum_proxy_id,
      enabled: true,
      labels: { operator: 'preserve' },
      priority_override: 2_900,
      config: { ...validator.config, request_content_types: ['application/problem+json'] },
    });
    assert.equal(operator.status, 200);
    await operator.arrayBuffer();
    const beforeResponse = await gatewayAdmin('GET', '/deployment-snapshot');
    assert.equal(beforeResponse.status, 200);
    const before = (await beforeResponse.json()) as {
      evidence: { resources: unknown[] };
      plugin_configs: { id: string; labels: Record<string, string> }[];
    };
    const beforeValidator = before.plugin_configs.find((plugin) => plugin.id === validator.id);
    assert.ok(beforeValidator);
    assert.equal(beforeValidator.labels.operator, 'preserve');
    await inPostgres(
      'psql',
      '-U',
      'nexus',
      '-d',
      'nexus',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `CREATE SEQUENCE deployment_commit_refusal_seen;
      CREATE FUNCTION deployment_commit_refusal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id = '${api.id}' AND NEW.spec_enforcement <> OLD.spec_enforcement
      THEN PERFORM nextval('deployment_commit_refusal_seen');
      RAISE EXCEPTION 'acceptance conversion commit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER deployment_commit_refusal BEFORE UPDATE ON apis
      FOR EACH ROW EXECUTE FUNCTION deployment_commit_refusal();`,
    );
    try {
      const failed = await portalRaw('PATCH', `/api/apis/${api.id}`, {
        session: provider,
        body: { spec_enforcement: 'docs_only' },
      });
      assert.equal(failed.status, 500);
      await failed.arrayBuffer();
      await inPostgres(
        'psql',
        '-U',
        'nexus',
        '-d',
        'nexus',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `DO $$ BEGIN IF NOT (SELECT is_called FROM deployment_commit_refusal_seen)
        THEN RAISE EXCEPTION 'catalog refusal trigger was not reached'; END IF; END $$;`,
      );
    } finally {
      await inPostgres(
        'psql',
        '-U',
        'nexus',
        '-d',
        'nexus',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'DROP TRIGGER deployment_commit_refusal ON apis; ' +
          'DROP FUNCTION deployment_commit_refusal(); ' +
          'DROP SEQUENCE deployment_commit_refusal_seen;',
      );
    }
    const afterResponse = await gatewayAdmin('GET', '/deployment-snapshot');
    assert.equal(afterResponse.status, 200);
    const after = (await afterResponse.json()) as {
      evidence: { resources: unknown[] };
      plugin_configs: {
        id: string;
        labels: Record<string, string>;
        priority_override: number;
        config: { request_content_types: unknown };
      }[];
    };
    for (const index of [1, 2, 4, 6]) {
      assert.equal(
        evidenceDigest(after.evidence.resources[index]),
        evidenceDigest(before.evidence.resources[index]),
      );
    }
    const replayed = after.plugin_configs.find((plugin) => plugin.id === validator.id);
    assert.ok(replayed);
    assert.deepEqual(replayed.labels, beforeValidator.labels);
    assert.equal(replayed.labels.operator, 'preserve');
    assert.equal(replayed.priority_override, 2_900);
    assert.deepEqual(replayed.config.request_content_types, ['application/problem+json']);
    const catalog = await portal<{
      api: { gateway_state: string; ferrum_proxy_id: string; spec_enforcement: string };
    }>('GET', `/api/apis/${api.id}`, { session: provider });
    assert.equal(catalog.api.gateway_state, 'deployed');
    assert.equal(catalog.api.ferrum_proxy_id, stored.api.ferrum_proxy_id);
    assert.equal(catalog.api.spec_enforcement, 'routes');
    const served = await callGateway(`${api.listen_path}/invoices`, {
      headers: authHeadersFor(credential, 'keyauth'),
    });
    assert.equal(served.status, 200);
    assert.ok(reachedUpstream(served));
  });

  /* ── The authentication matrix ────────────────────────────────────────── */

  for (const flavour of [
    // `forwardsCredential` is observed behaviour, pinned rather than wished
    // for. Edge hides the API key and the basic-auth header from the backend;
    // it forwards the bearer token, because a backend commonly wants the
    // claims. That asymmetry is worth knowing about — a provider's upstream
    // does see its clients' live JWTs — so the suite states it rather than
    // asserting a uniform rule that is not true.
    //
    // Edge v0.9.19 added `jwt_auth` `hide_credentials`, but it defaults to
    // `false` and Nexus sends `{}`, so the token is still forwarded.
    // `docs/api.md`, `docs/security.md` §5 and the client and provider guides
    // document the difference; if Nexus starts setting the option, move them
    // with this flag.
    { plugin: 'key_auth', credential: 'keyauth', forwardsCredential: false },
    { plugin: 'basic_auth', credential: 'basicauth', forwardsCredential: false },
    { plugin: 'jwt_auth', credential: 'jwt', forwardsCredential: true },
  ] as const) {
    it(`denies then allows a ${flavour.plugin} API at the real gateway`, async () => {
      const client = await newClient();
      const api = await publishApi(provider, {
        name: `E2E ${flavour.plugin} ${RUN}`,
        slug: `e2e-${flavour.plugin.replace('_', '-')}-${RUN}`,
        authPlugin: flavour.plugin,
      });
      await waitFor(`${api.listen_path} to be served`, async () => {
        const response = await callGateway(`${api.listen_path}/invoices`);
        return response.status !== 404;
      });

      // Unauthenticated: the gateway refuses before the backend is involved.
      const anonymous = await callGateway(`${api.listen_path}/invoices`);
      assert.equal(anonymous.status, 401, 'an unauthenticated call is refused');
      assert.equal(reachedUpstream(anonymous), false, 'and never reaches the backend');

      await grantAccess(client, provider, api.id);
      const credential = await issueCredential(client, flavour.credential);

      const approved = await callGateway(`${api.listen_path}/invoices`, {
        headers: authHeadersFor(credential, flavour.credential),
      });
      // Read once: a `Response` body is a stream, and passing `await
      // response.text()` as an assertion message consumes it before the
      // assertion that needs it can parse it.
      const approvedBody = await approved.text();
      assert.equal(approved.status, 200, approvedBody);
      assert.ok(reachedUpstream(approved), 'an approved call reaches the real upstream');

      // The catalog document declares the credential this gateway checks, so a
      // client that takes its auth from the document (Anvil's importer, a code
      // generator) sends a request the real gateway accepts.
      const catalogSpec = await portal<{ raw_spec: string }>(
        'GET',
        `/api/catalog/${encodeURIComponent(api.slug)}/spec`,
        { session: client },
      );
      const documented = await callGateway(`${api.listen_path}/invoices`, {
        headers: headersFromCatalogSecurity(
          JSON.parse(catalogSpec.raw_spec),
          '/invoices',
          'get',
          authHeadersFor(credential, flavour.credential),
        ),
      });
      assert.equal(documented.status, 200, 'the documented scheme authenticates');
      assert.ok(reachedUpstream(documented));

      // What the backend was actually given. The API key and the basic-auth
      // header are stripped at the gateway; the bearer token is not. Pinning
      // both halves is the point: a change in either direction is a change to
      // what a provider's upstream can see of its clients' credentials.
      const echoed = JSON.parse(approvedBody) as { headers: Record<string, string> };
      const names = new Set(Object.keys(echoed.headers).map((name) => name.toLowerCase()));
      assert.ok(!names.has('x-api-key'), 'the API key never reaches the backend');
      assert.equal(
        names.has('authorization'),
        flavour.forwardsCredential,
        flavour.forwardsCredential
          ? 'a bearer token is forwarded to the backend: Nexus leaves jwt_auth hide_credentials off'
          : 'the Authorization header is stripped at the gateway',
      );

      // Edge v0.9.15 sends `X-Consumer-Username` only for a mapped Consumer and
      // an external identity as `X-Authenticated-Identity`. Every Nexus caller
      // is a mapped Consumer, so the backend keeps the username and never sees
      // the external-identity header.
      assert.equal(echoed.headers['x-consumer-username'], credential.consumerUsername);
      assert.ok(
        !names.has('x-authenticated-identity'),
        'a mapped Consumer is never sent as an external identity',
      );
    });
  }

  /* ── Enforcement modes ────────────────────────────────────────────────── */

  it('serves only the declared operations of a `routes` API', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E routes ${RUN}`,
      slug: `e2e-routes-${RUN}`,
      authPlugin: 'key_auth',
      enforcement: 'routes',
      paths: ['/invoices'],
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');

    await waitFor(`${api.listen_path} to be served`, async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    const declared = await callGateway(`${api.listen_path}/invoices`, { headers });
    assert.equal(declared.status, 200);
    assert.ok(reachedUpstream(declared));

    // The generated validator is what makes this different from `docs_only`.
    const undeclared = await callGateway(`${api.listen_path}/not-in-the-document`, { headers });
    assert.ok(undeclared.status >= 400, `expected a refusal, got ${undeclared.status}`);
    assert.equal(reachedUpstream(undeclared), false, 'an undeclared path never reaches upstream');

    const websocket = await callGatewayUpgrade(`${api.listen_path}/invoices`, headers);
    assert.equal(websocket.statusCode, 403);
    assert.equal(websocket.body, '{"error":"Request protocol not permitted on this route"}');
  });

  it('serves only the declared operations of a `routes` API with a recursive schema', async () => {
    // Issue #856: the gateway refused the whole document with
    // `SchemaReferenceCycle` though `routes` validates no schema.
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E routes tree ${RUN}`,
      slug: `e2e-routes-tree-${RUN}`,
      authPlugin: 'key_auth',
      enforcement: 'routes',
      spec: recursiveSpecFor(['/invoices']),
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');

    await waitFor(`${api.listen_path} to be served`, async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });
    const undeclared = await callGateway(`${api.listen_path}/not-in-the-document`, { headers });
    assert.ok(undeclared.status >= 400, `expected a refusal, got ${undeclared.status}`);
    assert.equal(reachedUpstream(undeclared), false, 'an undeclared path never reaches upstream');

    // The catalog keeps the whole document, recursion included.
    const catalog = await portal<{ raw_spec: string }>(
      'GET',
      `/api/catalog/e2e-routes-tree-${RUN}/spec`,
      { session: client },
    );
    assert.ok(catalog.raw_spec.includes('children'), 'the catalog document keeps its schemas');
  });

  it('forwards an undeclared path on a `docs_only` API', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E docs only ${RUN}`,
      slug: `e2e-docsonly-${RUN}`,
      authPlugin: 'key_auth',
      paths: ['/invoices'],
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    await waitFor(`${api.listen_path} to be served`, async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    // `docs_only` means the document is catalog metadata: the proxy forwards
    // whatever it is given. Asserting it keeps the two modes honestly distinct.
    const undeclared = await callGateway(`${api.listen_path}/anything`, { headers });
    assert.equal(undeclared.status, 200);
    assert.ok(reachedUpstream(undeclared));
  });

  /* ── The provider plugin palette, written to a real gateway ──────────── */

  /**
   * One config per palette plugin that sets every key its descriptor offers.
   * A key the gateway no longer accepts is then refused here, against the
   * Edge this suite runs: the pinned release in CI, and Edge `main` in the
   * Edge main drift workflow (ferrum-contracts#76). Before #731 the palette
   * still wrote `ip_restriction.mode`, which Edge v0.9.21 refuses (#727).
   */
  const PALETTE_CONFIGS: Readonly<Record<string, Record<string, unknown>>> = {
    security_headers: {
      content_type_options: true,
      frame_options: 'DENY',
      referrer_policy: 'no-referrer',
      hsts: false,
      content_security_policy: "default-src 'none'",
      permissions_policy: 'geolocation=()',
    },
    request_size_limiting: { max_bytes: 1_048_576 },
    response_size_limiting: { max_bytes: 8_388_608 },
    ip_restriction: { allow: ['192.0.2.0/24', '2001:db8::1'], deny: ['192.0.2.7'] },
    bot_detection: {
      blocked_patterns: ['e2e-scraper'],
      allow_list: ['e2e-partner-sdk'],
      allow_missing_user_agent: true,
      custom_response_code: 403,
    },
    correlation_id: { header_name: 'x-e2e-correlation-id', echo_downstream: true },
    compression: {
      algorithms: ['gzip', 'br'],
      min_content_length: 256,
      content_types: ['application/json'],
    },
    request_deduplication: {
      header_name: 'Idempotency-Key',
      ttl_seconds: 300,
      applicable_methods: ['POST', 'PUT'],
      enforce_required: false,
    },
    request_termination: { status_code: 503, message: 'Service unavailable' },
  };

  it('saves every palette key into the gateway and replays the stored rows', async () => {
    // The table covers the palette exactly, each config every descriptor key.
    assert.deepEqual(
      Object.keys(PALETTE_CONFIGS).sort(),
      PROVIDER_PLUGINS.map((plugin) => plugin.name).sort(),
    );
    for (const plugin of PROVIDER_PLUGINS) {
      assert.deepEqual(
        Object.keys(PALETTE_CONFIGS[plugin.name] ?? {}).sort(),
        plugin.fields.map((field) => field.key).sort(),
        `${plugin.name}: the acceptance config must set every palette key`,
      );
    }

    const api = await publishApi(provider, {
      name: `E2E palette ${RUN}`,
      slug: `e2e-palette-${RUN}`,
      authPlugin: 'key_auth',
    });
    const stored = await portal<{ api: { ferrum_proxy_id: string } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider },
    );
    const proxyId = stored.api.ferrum_proxy_id;

    type GatewayConfig = { enabled: boolean; config: Record<string, unknown> };
    type StoredPlugins = { plugins: { plugin_name: string; config: Record<string, unknown> }[] };
    async function gatewayConfigs(): Promise<Map<string, GatewayConfig>> {
      const query = `proxy_id=${encodeURIComponent(proxyId)}&limit=100`;
      const response = await gatewayAdmin('GET', `/plugins/config?${query}`);
      assert.equal(response.status, 200, await response.clone().text());
      const body = (await response.json()) as {
        data: ({ plugin_name: string } & GatewayConfig)[];
      };
      return new Map(body.data.map((entry) => [entry.plugin_name, entry]));
    }

    for (const [name, config] of Object.entries(PALETTE_CONFIGS)) {
      // A save the gateway refuses comes back as a portal error, not 200.
      await portal('PUT', `/api/apis/${api.id}/plugins/${name}`, {
        session: provider,
        body: { enabled: true, config },
      });
    }
    let live = await gatewayConfigs();
    for (const [name, config] of Object.entries(PALETTE_CONFIGS)) {
      const entry = live.get(name);
      assert.ok(entry, `${name} is not on the gateway`);
      assert.equal(entry.enabled, true, name);
      // Edge may normalize a value (a header name's case); the key must stay.
      for (const key of Object.keys(config)) {
        assert.ok(
          Object.hasOwn(entry.config, key),
          `${name}.${key} is missing from the gateway's config`,
        );
      }
    }

    // Replay the stored rows: switching each plugin off rewrites it from what
    // Nexus stored, which is how a retained config reaches a newer gateway.
    for (const name of Object.keys(PALETTE_CONFIGS)) {
      const listed = await portal<StoredPlugins>('GET', `/api/apis/${api.id}/plugins`, {
        session: provider,
      });
      const row = listed.plugins.find((plugin) => plugin.plugin_name === name);
      assert.ok(row, `${name} is not stored by Nexus`);
      await portal('PUT', `/api/apis/${api.id}/plugins/${name}`, {
        session: provider,
        body: { enabled: false, config: row.config },
      });
    }
    live = await gatewayConfigs();
    for (const name of Object.keys(PALETTE_CONFIGS)) {
      assert.equal(live.get(name)?.enabled, false, `${name} was not replayed as disabled`);
    }

    for (const name of Object.keys(PALETTE_CONFIGS)) {
      await portal('DELETE', `/api/apis/${api.id}/plugins/${name}`, { session: provider });
    }
    live = await gatewayConfigs();
    for (const name of Object.keys(PALETTE_CONFIGS)) {
      assert.equal(live.has(name), false, `${name} is still on the gateway`);
    }
  });

  it('refuses a conversion over a palette config carrying a key the portal does not write', async () => {
    // Edge accepts any key on a disabled config, so a config edited by hand
    // (or one a newer Edge retired a key from) can sit on a serving API. The
    // conversion must refuse before recording anything, naming the plugin,
    // and the API must keep serving.
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E undeclared key ${RUN}`,
      slug: `e2e-undeclared-key-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    const allow = ['203.0.113.0/24'];
    await portal('PUT', `/api/apis/${api.id}/plugins/ip_restriction`, {
      session: provider,
      body: { enabled: false, config: { allow } },
    });
    const stored = await portal<{ api: { ferrum_proxy_id: string } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider },
    );
    const proxyId = stored.api.ferrum_proxy_id;
    const listed = await gatewayAdmin(
      'GET',
      `/plugins/config?proxy_id=${encodeURIComponent(proxyId)}&limit=100`,
    );
    assert.equal(listed.status, 200);
    const configs = (await listed.json()) as {
      data: { id: string; plugin_name: string; enabled: boolean; config: object }[];
    };
    const restriction = configs.data.find((entry) => entry.plugin_name === 'ip_restriction');
    assert.ok(restriction, 'the disabled ip_restriction is on the gateway');
    const expected = `expected_proxy_ids=${encodeURIComponent(proxyId)}`;
    const edited = await gatewayAdmin('PUT', `/plugins/config/${restriction.id}?${expected}`, {
      plugin_name: 'ip_restriction',
      scope: 'proxy',
      proxy_id: proxyId,
      enabled: false,
      config: { allow, mode: 'allow_first' },
    });
    assert.equal(edited.status, 200, await edited.text());

    const refused = await portal<{
      error: { code: string; details: { kind: string; plugin_name: string; keys: string[] } };
    }>('PATCH', `/api/apis/${api.id}`, {
      session: provider,
      body: { spec_enforcement: 'routes' },
      expect: 409,
    });
    assert.equal(refused.error.code, 'CONFLICT');
    assert.equal(refused.error.details.kind, 'palette_config_undeclared_keys');
    assert.equal(refused.error.details.plugin_name, 'ip_restriction');
    assert.deepEqual(refused.error.details.keys, ['mode']);
    const after = await portal<{ api: { gateway_state: string; spec_enforcement: string } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider },
    );
    assert.equal(after.api.gateway_state, 'deployed', 'the serving API is not marked for repair');
    assert.equal(after.api.spec_enforcement, 'docs_only');
    await waitFor(`${api.listen_path} to keep serving`, async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    // Saving the plugin again writes exactly its declared keys; then it converts.
    await portal('PUT', `/api/apis/${api.id}/plugins/ip_restriction`, {
      session: provider,
      body: { enabled: false, config: { allow } },
    });
    await portal('PATCH', `/api/apis/${api.id}`, {
      session: provider,
      body: { spec_enforcement: 'routes' },
    });
  });

  /* ── Agent tools, through the same consumer authorization ────────────── */

  interface ToolResult {
    isError?: boolean;
    structuredContent?: { method: string; path: string; body: string; routeServed: number };
    tools?: { name: string; description: string; annotations: { readOnlyHint: boolean } }[];
  }

  interface UpstreamSnapshot {
    total: number;
    byRoute: Record<string, number>;
    overflow: boolean;
  }

  let upstreamObserver: { api: PublishedApi; headers: Record<string, string> } | undefined;

  /** Read the real fixture through a separate approved REST API, never Edge's Admin API. */
  async function upstreamSnapshot(): Promise<UpstreamSnapshot> {
    if (!upstreamObserver) {
      const client = await newClient();
      const api = await publishApi(provider, {
        name: 'Upstream request observations',
        slug: `e2e-upstream-observer-${RUN}`,
        authPlugin: 'key_auth',
        enforcement: 'routes',
        paths: ['/__e2e/requests'],
      });
      await grantAccess(client, provider, api.id);
      const credential = await issueCredential(client, 'keyauth');
      const headers = authHeadersFor(credential, 'keyauth');
      await waitFor('the upstream snapshot route to be served', async () => {
        const response = await callGateway(`${api.listen_path}/__e2e/requests`, { headers });
        await response.text();
        return response.status === 200 && reachedUpstream(response);
      });
      upstreamObserver = { api, headers };
    }
    const { api, headers } = upstreamObserver;
    const response = await callGateway(`${api.listen_path}/__e2e/requests`, { headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.ok(reachedUpstream(response));
    const snapshot = JSON.parse(text) as UpstreamSnapshot;
    assert.equal(snapshot.overflow, false, 'the bounded fixture must retain every observed route');
    assert.ok(Number.isSafeInteger(snapshot.total) && snapshot.total >= 0);
    const counts = Object.values(snapshot.byRoute);
    assert.ok(counts.every((count) => Number.isSafeInteger(count) && count > 0));
    assert.equal(
      counts.reduce((total, count) => total + count, 0),
      snapshot.total,
      'the full per-route snapshot must account for every request, including duplicates',
    );
    return snapshot;
  }

  function withUpstreamCalls(
    before: UpstreamSnapshot,
    route: string,
    count: number,
  ): UpstreamSnapshot {
    return {
      ...before,
      total: before.total + count,
      byRoute: { ...before.byRoute, [route]: (before.byRoute[route] ?? 0) + count },
    };
  }

  // The default at the pinned Edge release (`release/compatibility.env`); this
  // client supports that version.
  const MCP_PROTOCOL_VERSION = '2025-11-25';

  async function rpc(
    api: PublishedApi,
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Response> {
    return callGateway(`${api.listen_path}/mcp`, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  }

  async function result<T = ToolResult>(response: Response): Promise<T> {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const body = JSON.parse(text) as { jsonrpc: string; id: number; result?: T; error?: unknown };
    assert.equal(body.jsonrpc, '2.0', text);
    assert.equal(body.id, 1, text);
    assert.equal(body.error, undefined, text);
    assert.ok(body.result, text);
    return body.result;
  }

  /** The released bridge reports a tool-policy denial as an HTTP 200 RPC error. */
  async function assertToolPolicyDenied(response: Response): Promise<void> {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(JSON.parse(text), {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, message: 'MCP tool call denied by gateway policy' },
    });
    assert.equal(reachedUpstream(response), false);
  }

  async function negotiatedHeaders(
    response: Response,
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    const initialized = await result<{ protocolVersion: string }>(response);
    assert.equal(
      initialized.protocolVersion,
      MCP_PROTOCOL_VERSION,
      'initialize must negotiate a version supported by this client',
    );
    const session = response.headers.get('mcp-session-id');
    assert.ok(session, 'initialize must issue a downstream session');
    return {
      ...headers,
      'mcp-session-id': session,
      'mcp-protocol-version': initialized.protocolVersion,
    };
  }

  const agentSelections = [
    { path: '/invoices', method: 'GET', name: 'list_invoices', description: 'List invoices' },
  ];

  async function publishAgentApi(
    slug: string,
    authPlugin: string,
    visibility = 'public',
  ): Promise<PublishedApi> {
    const response = await portal<{ api: PublishedApi }>('POST', '/api/apis', {
      session: provider,
      body: {
        name: 'Agent acceptance',
        slug,
        auth_plugin: authPlugin,
        visibility,
        requestable: true,
        spec_enforcement: 'routes',
        agents: { operations: agentSelections },
        spec: JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Agent acceptance', version: '1' },
          servers: [{ url: UPSTREAM_URL }],
          // Provider-supplied extensions cannot select tools or replace grants.
          'x-ferrum-mcp': { endpoint: { path: '/escape' } },
          'x-ferrum-plugins': [
            { plugin_name: 'mcp_gateway', config: { policy: { default_action: 'allow' } } },
          ],
          paths: {
            '/invoices': {
              get: { responses: { '200': { description: 'OK' } } },
              post: {
                'x-ferrum-mcp': { expose: true },
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { memo: { type: 'string' } },
                        required: ['memo'],
                      },
                    },
                  },
                },
                responses: { '200': { description: 'OK' } },
              },
            },
            '/invoices/{id}': {
              parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
              delete: {
                'x-ferrum-mcp': true,
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        }),
      },
    });
    return response.api;
  }

  it('previews proposed manifests in the packaged image without fetching or disclosing references', async () => {
    // Telemetry endpoints aimed at the observed fixture, whatever scheme they
    // use: the fixture's effective port is written explicitly, so switching
    // the scheme of an override without a port (`http://upstream`, port 80)
    // cannot move the attempt to a port nobody observes. `localhost` stands
    // in for a loopback-literal override where a named host is needed.
    const fixture = new URL(UPSTREAM_URL);
    const fixturePort = fixture.port || (fixture.protocol === 'https:' ? '443' : '80');
    const telemetryEndpoint = (scheme: 'http:' | 'https:', named = false): string => {
      const loopback = fixture.hostname === '[::1]' || fixture.hostname.startsWith('127.');
      const host = named && loopback ? 'localhost' : fixture.hostname;
      return `${scheme}//${host}:${fixturePort}/manifest-must-not-fetch`;
    };
    const before = await upstreamSnapshot();
    const manifest = {
      schema: 'ferrum.service_manifest',
      schema_version: '1.0',
      service: { name: 'preview-acceptance', description: 'redacted description' },
      api: { public_path: '/preview', openapi: '/nonexistent/secret-openapi.json' },
      upstream: {
        host: 'secret-upstream.internal',
        port: 8443,
        scheme: 'https',
        gateway_client_cert_path: '/nonexistent/secret-client.pem',
        gateway_client_key_path: '/nonexistent/secret-client.key',
        server_ca_path: '/nonexistent/secret-ca.pem',
      },
      // `https://`: the preview refuses a cleartext exporter to a host that is
      // not a loopback IP literal, as Ferrum Edge drops one (#740). A TLS
      // attempt at the plain-HTTP upstream still shows in its snapshot, as a
      // `CLIENT_ERROR` observation.
      gateway: {
        namespace: 'nexus',
        otel_endpoint: telemetryEndpoint('https:'),
      },
    };
    const response = await portalRaw('POST', '/api/service-manifests/preview', {
      session: provider,
      body: { namespace: 'nexus', manifest },
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal((JSON.parse(text) as { preview_only: boolean }).preview_only, true);
    assert.equal(text.includes('[REDACTED]'), true);
    for (const secret of [
      'secret-',
      'nonexistent',
      'redacted description',
      'manifest-must-not-fetch',
    ]) {
      assert.equal(text.includes(secret), false, secret);
    }
    const foreign = await portalRaw('POST', '/api/service-manifests/preview', {
      session: provider,
      body: { namespace: 'foreign', manifest },
    });
    assert.equal(foreign.status, 403);
    const invalid = await portalRaw('POST', '/api/service-manifests/preview', {
      session: provider,
      body: { namespace: 'nexus', manifest: { ...manifest, auth: null } },
    });
    assert.equal(invalid.status, 400);
    // A cleartext exporter to the upstream by name is refused, and the refusal
    // fetches nothing either: the snapshot below would count a plain HTTP
    // request to it. A loopback-literal override (`E2E_UPSTREAM_URL`) is
    // spelled `localhost`, which reaches the same fixture and does not qualify.
    const cleartext = await portalRaw('POST', '/api/service-manifests/preview', {
      session: provider,
      body: {
        namespace: 'nexus',
        manifest: {
          ...manifest,
          gateway: {
            namespace: 'nexus',
            otel_endpoint: telemetryEndpoint('http:', true),
          },
        },
      },
    });
    assert.equal(cleartext.status, 400);
    assert.deepEqual(await upstreamSnapshot(), before, 'preview performs no upstream request');
  });

  const createTool = {
    path: '/invoices',
    method: 'POST',
    name: 'create_invoice',
    description: 'Create invoice',
  };

  async function initializeAgent(
    api: PublishedApi,
    headers: Record<string, string>,
  ): Promise<Record<string, string>> {
    let response: Response | undefined;
    await waitFor('the MCP endpoint policy to initialize', async () => {
      const answer = await rpc(api, headers, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'subset-acceptance', version: '1' },
      });
      if (answer.status !== 200) return false;
      // Read the body inside the bounded attempt; it is parsed after the wait.
      response = await bufferedResponse(answer);
      return true;
    });
    assert.ok(response);
    return negotiatedHeaders(response, headers);
  }

  async function grantToolSubset(
    client: Session,
    api: PublishedApi,
    applicationId?: string,
  ): Promise<void> {
    const id = api.agents?.operations.find((tool) => tool.name === 'list_invoices')?.id;
    assert.ok(id);
    const request = await portal<{ access_request: { id: string } }>(
      'POST',
      '/api/access-requests',
      {
        session: client,
        body: {
          api_id: api.id,
          application_id: applicationId,
          justification: 'Read tool only',
          requested_tools: [id],
        },
      },
    );
    await portal('POST', `/api/access-requests/${request.access_request.id}/approve`, {
      session: provider,
      body: {},
      expect: 200,
    });
  }

  for (const flavour of [
    { plugin: 'key_auth', credential: 'keyauth', application: false },
    { plugin: 'key_auth', credential: 'keyauth', application: true },
    { plugin: 'basic_auth', credential: 'basicauth', application: false },
    { plugin: 'basic_auth', credential: 'basicauth', application: true },
    { plugin: 'jwt_auth', credential: 'jwt', application: false },
    { plugin: 'jwt_auth', credential: 'jwt', application: true },
  ] as const) {
    it(`enforces provider-narrowed subsets with ${flavour.credential} ${flavour.application ? 'application' : 'account'} credentials`, async () => {
      const client = await newClient();
      let api = await publishAgentApi(
        `e2e-subsets-${flavour.credential}-${flavour.application ? 'app' : 'user'}-${RUN}`,
        flavour.plugin,
      );
      api = (
        await portal<{ api: PublishedApi }>('PATCH', `/api/apis/${api.id}`, {
          session: provider,
          body: { agents: { operations: [...agentSelections, createTool] } },
        })
      ).api;
      const readId = api.agents?.operations.find((tool) => tool.name === 'list_invoices')?.id;
      const createId = api.agents?.operations.find((tool) => tool.name === 'create_invoice')?.id;
      assert.ok(readId && createId);
      const application = flavour.application
        ? await portal<{ application: { id: string } }>('POST', '/api/applications', {
            session: client,
            body: { name: 'Subset agent app' },
          })
        : null;
      const applicationId = application?.application.id;
      const credential = await issueCredential(client, flavour.credential, applicationId);
      const headers = authHeadersFor(credential, flavour.credential);
      const request = await portal<{
        access_request: { id: string; requested_tools: string[] };
      }>('POST', '/api/access-requests', {
        session: client,
        body: {
          api_id: api.id,
          application_id: applicationId,
          justification: 'Use two published tools',
          requested_tools: [readId, createId],
        },
      });
      assert.deepEqual(request.access_request.requested_tools, [readId, createId]);
      const broadened = await portalRaw(
        'POST',
        `/api/access-requests/${request.access_request.id}/approve`,
        { session: provider, body: { approved_tools: null } },
      );
      assert.equal(broadened.status, 400);
      if (flavour.credential === 'keyauth') {
        await inPostgres(
          'psql',
          '-U',
          'nexus',
          '-d',
          'nexus',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          `
          CREATE FUNCTION subset_grant_failure() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.api_id = '${api.id}' THEN RAISE EXCEPTION 'acceptance grant failure'; END IF; RETURN NEW; END $$;
          CREATE TRIGGER subset_grant_failure BEFORE INSERT ON grants FOR EACH ROW EXECUTE FUNCTION subset_grant_failure();
        `,
        );
        try {
          const failed = await portalRaw(
            'POST',
            `/api/access-requests/${request.access_request.id}/approve`,
            { session: provider, body: { approved_tools: [readId] } },
          );
          assert.equal(failed.status, 500, await failed.text());
        } finally {
          await inPostgres(
            'psql',
            '-U',
            'nexus',
            '-d',
            'nexus',
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            'DROP TRIGGER subset_grant_failure ON grants; DROP FUNCTION subset_grant_failure();',
          );
        }
        const beforeRollback = await upstreamSnapshot();
        const rolledBack = await rpc(api, headers, 'tools/call', {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        });
        assert.equal(rolledBack.status, 403, await rolledBack.text());
        assert.equal(reachedUpstream(rolledBack), false);
        assert.deepEqual(await upstreamSnapshot(), beforeRollback);
      }
      const approval = await portal<{ grant: { id: string; approved_tools: string[] } }>(
        'POST',
        `/api/access-requests/${request.access_request.id}/approve`,
        { session: provider, body: { approved_tools: [readId] }, expect: 200 },
      );
      assert.deepEqual(approval.grant.approved_tools, [readId]);
      const sessionHeaders = await initializeAgent(api, headers);
      const list = await result(await rpc(api, sessionHeaders, 'tools/list'));
      assert.deepEqual(
        list.tools?.map((tool) => tool.name),
        [`${api.slug}.list_invoices`],
      );
      const beforeDenied = await upstreamSnapshot();
      const denied = await rpc(api, sessionHeaders, 'tools/call', {
        name: `${api.slug}.create_invoice`,
        arguments: { body: { memo: 'subset must deny' } },
      });
      await assertToolPolicyDenied(denied);
      assert.deepEqual(
        await upstreamSnapshot(),
        beforeDenied,
        'REST approval cannot bypass the MCP subset',
      );
      const called = await result(
        await rpc(api, sessionHeaders, 'tools/call', {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        }),
      );
      assert.equal(called.isError, false);
      assert.equal(called.structuredContent?.method, 'GET');
      assert.equal(called.structuredContent?.path, '/invoices');
      assert.deepEqual(
        await upstreamSnapshot(),
        withUpstreamCalls(beforeDenied, 'GET /invoices', 1),
        'the approved tool dispatches exactly one read',
      );
      if (applicationId) {
        const account = authHeadersFor(
          await issueCredential(client, flavour.credential),
          flavour.credential,
        );
        const beforeAccount = await upstreamSnapshot();
        for (const method of ['tools/list', 'tools/call']) {
          const refused = await rpc(api, account, method, {
            name: `${api.slug}.list_invoices`,
            arguments: {},
          });
          assert.equal(refused.status, 403, await refused.text());
          assert.equal(reachedUpstream(refused), false);
        }
        assert.deepEqual(await upstreamSnapshot(), beforeAccount);
      }
      const rest = await callGateway(`${api.listen_path}/invoices`, { headers });
      assert.equal(rest.status, 200);
      assert.ok(reachedUpstream(rest));
      await rest.text();
      await portal('PATCH', `/api/users/${client.userId}`, {
        session: provider,
        body: { status: 'disabled' },
      });
      const beforeDisabled = await upstreamSnapshot();
      for (const method of ['tools/list', 'tools/call']) {
        const refused = await rpc(api, sessionHeaders, method, {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        });
        assert.equal(refused.status, 401, await refused.text());
        assert.equal(reachedUpstream(refused), false);
      }
      assert.deepEqual(await upstreamSnapshot(), beforeDisabled);
      await portal('PATCH', `/api/users/${client.userId}`, {
        session: provider,
        body: { status: 'active' },
      });
      const beforeRetired = await upstreamSnapshot();
      const retired = await rpc(api, sessionHeaders, 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      });
      assert.equal(retired.status, 401, await retired.text());
      assert.equal(reachedUpstream(retired), false);
      assert.deepEqual(await upstreamSnapshot(), beforeRetired);
      const replacement = authHeadersFor(
        await issueCredential(
          await signIn(client.email, ADMIN_PASSWORD),
          flavour.credential,
          applicationId,
        ),
        flavour.credential,
      );
      const restoredSession = await initializeAgent(api, replacement);
      const restoredList = await result(await rpc(api, restoredSession, 'tools/list'));
      assert.deepEqual(
        restoredList.tools?.map((tool) => tool.name),
        [`${api.slug}.list_invoices`],
      );
      const beforeRestoredDenied = await upstreamSnapshot();
      await assertToolPolicyDenied(
        await rpc(api, restoredSession, 'tools/call', {
          name: `${api.slug}.create_invoice`,
          arguments: { body: { memo: 're-enable must retain the subset' } },
        }),
      );
      assert.deepEqual(await upstreamSnapshot(), beforeRestoredDenied);
      const restoredCall = await result(
        await rpc(api, restoredSession, 'tools/call', {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        }),
      );
      assert.equal(restoredCall.isError, false);
      assert.equal(restoredCall.structuredContent?.method, 'GET');
      assert.equal(restoredCall.structuredContent?.path, '/invoices');
      assert.deepEqual(
        await upstreamSnapshot(),
        withUpstreamCalls(beforeRestoredDenied, 'GET /invoices', 1),
        'the replacement credential dispatches exactly one approved read after re-enable',
      );
      await portal('POST', `/api/grants/${approval.grant.id}/revoke`, {
        session: provider,
        body: {},
        expect: 200,
      });
      const beforeRevoke = await upstreamSnapshot();
      for (const method of ['tools/list', 'tools/call']) {
        const response = await rpc(api, restoredSession, method, {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        });
        assert.equal(response.status, 403, await response.text());
        assert.equal(reachedUpstream(response), false);
      }
      assert.deepEqual(await upstreamSnapshot(), beforeRevoke);
    });
  }

  it('keeps empty and omitted subsets distinct; changes, disabling and re-enabling cannot revive old exposure IDs', async () => {
    let api = await publishAgentApi(`e2e-subset-lifecycle-${RUN}`, 'key_auth');
    const selected = await newClient();
    const empty = await newClient();
    const all = await newClient();
    const id = api.agents?.operations[0]?.id;
    assert.ok(id);
    for (const [client, subset] of [
      [selected, [id]],
      [empty, []],
      [all, null],
    ] as const) {
      const request = await portal<{ access_request: { id: string } }>(
        'POST',
        '/api/access-requests',
        {
          session: client,
          body: {
            api_id: api.id,
            justification: 'Lifecycle acceptance',
            ...(subset !== null ? { requested_tools: subset } : {}),
          },
        },
      );
      await portal('POST', `/api/access-requests/${request.access_request.id}/approve`, {
        session: provider,
        body: {},
        expect: 200,
      });
    }
    const selectedHeaders = authHeadersFor(await issueCredential(selected, 'keyauth'), 'keyauth');
    const emptyHeaders = authHeadersFor(await issueCredential(empty, 'keyauth'), 'keyauth');
    const allHeaders = authHeadersFor(await issueCredential(all, 'keyauth'), 'keyauth');
    const selectedSession = await initializeAgent(api, selectedHeaders);
    const emptySession = await initializeAgent(api, emptyHeaders);
    const allSession = await initializeAgent(api, allHeaders);
    async function names(headers: Record<string, string>): Promise<string[]> {
      const { 'mcp-session-id': _session, 'mcp-protocol-version': _version, ...auth } = headers;
      const fresh = await initializeAgent(api, auth);
      const listed = await result(await rpc(api, fresh, 'tools/list'));
      assert.ok(listed.tools, 'discovery returns an explicit tool array, even when empty');
      return listed.tools.map((tool) => tool.name);
    }
    assert.deepEqual(await names(selectedSession), [`${api.slug}.list_invoices`]);
    assert.deepEqual(await names(emptySession), []);
    const beforeEmpty = await upstreamSnapshot();
    const emptyCall = await rpc(api, emptySession, 'tools/call', {
      name: `${api.slug}.list_invoices`,
      arguments: {},
    });
    await assertToolPolicyDenied(emptyCall);
    assert.deepEqual(await upstreamSnapshot(), beforeEmpty);
    const emptyRest = await callGateway(`${api.listen_path}/invoices`, { headers: emptyHeaders });
    assert.equal(emptyRest.status, 200);
    assert.ok(reachedUpstream(emptyRest));
    await emptyRest.text();

    // A real database refusal after the Edge write must restore the previous bridge policy.
    await inPostgres(
      'psql',
      '-U',
      'nexus',
      '-d',
      'nexus',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `
      CREATE FUNCTION subset_policy_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id = '${api.id}' THEN RAISE EXCEPTION 'acceptance policy persistence failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER subset_policy_failure BEFORE UPDATE ON apis FOR EACH ROW EXECUTE FUNCTION subset_policy_failure();
    `,
    );
    try {
      const failed = await portalRaw('PATCH', `/api/apis/${api.id}`, {
        session: provider,
        body: { agents: { operations: [{ ...agentSelections[0], name: 'renamed' }] } },
      });
      assert.equal(failed.status, 500, await failed.text());
    } finally {
      await inPostgres(
        'psql',
        '-U',
        'nexus',
        '-d',
        'nexus',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        'DROP TRIGGER subset_policy_failure ON apis; DROP FUNCTION subset_policy_failure();',
      );
    }
    await waitFor('failed publishing to restore the old subset policy', async () =>
      (await names(selectedSession)).includes(`${api.slug}.list_invoices`),
    );
    const restored = await result(
      await rpc(api, await initializeAgent(api, selectedHeaders), 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      }),
    );
    assert.equal(restored.isError, false);

    for (const name of ['renamed', 'list_invoices']) {
      api = (
        await portal<{ api: PublishedApi }>('PATCH', `/api/apis/${api.id}`, {
          session: provider,
          body: { agents: { operations: [{ ...agentSelections[0], name }, createTool] } },
        })
      ).api;
      assert.notEqual(api.agents?.operations[0]?.id, id);
      await waitFor(
        'renamed tools to fail closed for the old subset',
        async () => (await names(selectedSession)).length === 0,
      );
      assert.deepEqual(await names(emptySession), []);
      assert.deepEqual(
        (await names(allSession)).sort(),
        [`${api.slug}.${name}`, `${api.slug}.create_invoice`].sort(),
      );
      const beforeStale = await upstreamSnapshot();
      const stale = await rpc(api, await initializeAgent(api, selectedHeaders), 'tools/call', {
        name: `${api.slug}.${name}`,
        arguments: {},
      });
      await assertToolPolicyDenied(stale);
      assert.deepEqual(await upstreamSnapshot(), beforeStale);
    }
    const currentId = api.agents?.operations[0]?.id;
    assert.ok(currentId);
    // Exposure ids follow the tool's definition hash, not the document bytes,
    // so a subset approved on the current exposure carries across a revision
    // that changes only info.version.
    const carried = await newClient();
    const carriedRequest = await portal<{ access_request: { id: string } }>(
      'POST',
      '/api/access-requests',
      {
        session: carried,
        body: { api_id: api.id, justification: 'Carried subset', requested_tools: [currentId] },
      },
    );
    await portal('POST', `/api/access-requests/${carriedRequest.access_request.id}/approve`, {
      session: provider,
      body: {},
      expect: 200,
    });
    const carriedHeaders = authHeadersFor(await issueCredential(carried, 'keyauth'), 'keyauth');
    assert.deepEqual(await names(carriedHeaders), [`${api.slug}.list_invoices`]);
    const spec = await portal<{ raw_spec: string }>('GET', `/api/apis/${api.id}/spec`, {
      session: provider,
    });
    const changed = JSON.parse(spec.raw_spec) as { info: { version: string } };
    changed.info.version = '2';
    await portal('PUT', `/api/apis/${api.id}/spec`, {
      session: provider,
      body: { spec: JSON.stringify(changed) },
    });
    const updated = await portal<{ api: PublishedApi }>('GET', `/api/apis/${api.id}`, {
      session: provider,
    });
    assert.equal(updated.api.agents?.operations[0]?.id, currentId);
    assert.deepEqual(await names(carriedHeaders), [`${api.slug}.list_invoices`]);
    // The rename above already pruned the old id from this subset.
    assert.deepEqual(await names(selectedSession), []);
    assert.deepEqual(
      (await names(allSession)).sort(),
      [`${api.slug}.list_invoices`, `${api.slug}.create_invoice`].sort(),
    );
    const beforeSpecDenied = await upstreamSnapshot();
    await assertToolPolicyDenied(
      await rpc(api, await initializeAgent(api, selectedHeaders), 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      }),
    );
    assert.deepEqual(await upstreamSnapshot(), beforeSpecDenied);
    await portal('PATCH', `/api/apis/${api.id}`, { session: provider, body: { agents: null } });
    const disabledRest = await callGateway(`${api.listen_path}/invoices`, {
      headers: selectedHeaders,
    });
    assert.equal(disabledRest.status, 200);
    assert.ok(reachedUpstream(disabledRest));
    await disabledRest.text();
    api = (
      await portal<{ api: PublishedApi }>('PATCH', `/api/apis/${api.id}`, {
        session: provider,
        body: { agents: { operations: agentSelections } },
      })
    ).api;
    const enabledSelected = await initializeAgent(api, selectedHeaders);
    const enabledAll = await initializeAgent(api, allHeaders);
    assert.deepEqual(await names(enabledSelected), []);
    assert.deepEqual(await names(enabledAll), [`${api.slug}.list_invoices`]);
    const beforeEnabled = await upstreamSnapshot();
    await assertToolPolicyDenied(
      await rpc(api, enabledSelected, 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      }),
    );
    assert.deepEqual(await upstreamSnapshot(), beforeEnabled);
    const enabledCall = await result(
      await rpc(api, enabledAll, 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      }),
    );
    assert.equal(enabledCall.isError, false);
    assert.equal(enabledCall.structuredContent?.method, 'GET');
    assert.equal(enabledCall.structuredContent?.path, '/invoices');
    assert.deepEqual(
      await upstreamSnapshot(),
      withUpstreamCalls(beforeEnabled, 'GET /invoices', 1),
    );
    await portal('DELETE', `/api/apis/${api.id}`, { session: provider });
    const beforeDeleted = await upstreamSnapshot();
    const deleted = await rpc(api, enabledAll, 'tools/call', {
      name: `${api.slug}.list_invoices`,
      arguments: {},
    });
    assert.ok(deleted.status >= 400);
    assert.equal(reachedUpstream(deleted), false);
    await deleted.text();
    assert.deepEqual(await upstreamSnapshot(), beforeDeleted);
  });

  for (const flavour of [
    { plugin: 'key_auth', credential: 'keyauth', visibility: 'public', application: false },
    { plugin: 'basic_auth', credential: 'basicauth', visibility: 'private', application: false },
    { plugin: 'jwt_auth', credential: 'jwt', visibility: 'public', application: false },
    { plugin: 'key_auth', credential: 'keyauth', visibility: 'public', application: true },
  ] as const) {
    it(`grants and revokes MCP with ${flavour.credential} ${flavour.application ? 'application' : 'account'} credentials`, async () => {
      const client = await newClient();
      const api = await publishAgentApi(
        `e2e-agents-${flavour.credential}-${flavour.application ? 'app' : 'user'}-${RUN}`,
        flavour.plugin,
        flavour.visibility,
      );
      const application = flavour.application
        ? await portal<{ application: { id: string } }>('POST', '/api/applications', {
            session: client,
            body: { name: 'Agent acceptance app' },
          })
        : null;
      const applicationId = application?.application.id;
      const credential = await issueCredential(client, flavour.credential, applicationId);
      const headers = authHeadersFor(credential, flavour.credential);
      const beforeUnapproved = await upstreamSnapshot();
      await waitFor('the unapproved MCP endpoint to refuse access', async () => {
        return (await rpc(api, headers, 'tools/list')).status === 403;
      });
      for (const method of ['initialize', 'tools/list', 'tools/call']) {
        const refused = await rpc(api, headers, method, { name: `${api.slug}.list_invoices` });
        assert.equal(refused.status, 403);
        assert.equal(reachedUpstream(refused), false);
        assert.equal((await refused.text()).includes('list_invoices'), false);
      }
      assert.deepEqual(
        await upstreamSnapshot(),
        beforeUnapproved,
        'unapproved initialization, discovery and calls never dispatch to any upstream route',
      );
      if (flavour.visibility === 'private') {
        await portal('POST', `/api/apis/${api.id}/viewers`, {
          session: provider,
          body: { user_id: client.userId },
        });
      }
      const { grantId } = await grantAccess(client, provider, api.id, applicationId);
      let initialized: Response | undefined;
      await waitFor('the approved MCP endpoint to initialize', async () => {
        const answer = await rpc(api, headers, 'initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'nexus-acceptance', version: '1' },
        });
        if (answer.status !== 200) return false;
        initialized = await bufferedResponse(answer);
        return true;
      });
      assert.ok(initialized);
      const sessionHeaders = await negotiatedHeaders(initialized, headers);
      // An older initialize request negotiates the preferred version. Reusing
      // the requested version afterwards was the failing fixture's mistake.
      const fallback = await rpc(api, headers, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'nexus-negotiation', version: '1' },
      });
      const fallbackHeaders = await negotiatedHeaders(fallback, headers);
      await result(await rpc(api, fallbackHeaders, 'tools/list'));
      const listed = await result(await rpc(api, sessionHeaders, 'tools/list'));
      assert.deepEqual(
        listed.tools?.map((tool) => tool.name),
        [`${api.slug}.list_invoices`],
      );
      assert.equal(listed.tools?.[0]?.description, `[${api.slug}] List invoices`);
      assert.equal(listed.tools?.[0]?.annotations.readOnlyHint, true);
      const called = await result(
        await rpc(api, sessionHeaders, 'tools/call', {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        }),
      );
      assert.equal(called.isError, false);
      assert.equal(called.structuredContent?.method, 'GET');
      assert.equal(called.structuredContent?.path, '/invoices');
      const upstreamCount = called.structuredContent?.routeServed;
      assert.ok(upstreamCount !== undefined && Number.isSafeInteger(upstreamCount));
      const beforeUnsupported = await upstreamSnapshot();
      for (const version of ['2025-03-26', '2099-01-01']) {
        for (const method of ['tools/list', 'tools/call']) {
          const unsupported = await rpc(
            api,
            { ...sessionHeaders, 'mcp-protocol-version': version },
            method,
            { name: `${api.slug}.list_invoices`, arguments: {} },
          );
          const text = await unsupported.text();
          assert.equal(unsupported.status, 400, text);
          assert.deepEqual(JSON.parse(text), {
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32600, message: 'Unsupported MCP protocol version' },
          });
          assert.equal(reachedUpstream(unsupported), false);
        }
      }
      assert.deepEqual(
        await upstreamSnapshot(),
        beforeUnsupported,
        'unsupported versions never dispatch to any upstream route',
      );
      if (applicationId) {
        const accountCredential = await issueCredential(client, flavour.credential);
        const beforeAccount = await upstreamSnapshot();
        const unapprovedAccount = await rpc(
          api,
          authHeadersFor(accountCredential, flavour.credential),
          'tools/list',
        );
        assert.equal(
          unapprovedAccount.status,
          403,
          'application grants must not reach the account',
        );
        assert.equal(reachedUpstream(unapprovedAccount), false);
        await unapprovedAccount.text();
        assert.deepEqual(await upstreamSnapshot(), beforeAccount);
      }

      const beforeDestructive = await upstreamSnapshot();
      const denied = await rpc(api, sessionHeaders, 'tools/call', {
        name: `${api.slug}.delete_invoice`,
        arguments: { id: '123' },
      });
      assert.equal(denied.status, 403, await denied.text());
      assert.equal(reachedUpstream(denied), false);
      assert.deepEqual(
        await upstreamSnapshot(),
        beforeDestructive,
        'an unselected destructive tool never dispatches to any upstream route',
      );
      const rest = await callGateway(`${api.listen_path}/invoices`, { headers });
      assert.equal(rest.status, 200);
      assert.ok(reachedUpstream(rest), 'enabling MCP preserves the REST call path');
      const restBody = (await rest.json()) as { routeServed: number };
      assert.equal(
        restBody.routeServed,
        upstreamCount + 1,
        'unsupported-version calls never execute upstream',
      );
      const beforeUnknownPaths = await upstreamSnapshot();
      for (const path of ['/undeclared', '/mcp/child']) {
        const refused = await callGateway(`${api.listen_path}${path}`, { headers });
        assert.ok(refused.status >= 400);
        assert.equal(reachedUpstream(refused), false);
        await refused.text();
      }
      assert.deepEqual(await upstreamSnapshot(), beforeUnknownPaths);

      // Retain both the credential and session: authorization must be checked
      // anew on the next call, rather than relying on token/session retirement.
      await portal('POST', `/api/grants/${grantId}/revoke`, {
        session: provider,
        body: {},
        expect: 200,
      });
      const beforeRevoked = await upstreamSnapshot();
      for (const method of ['tools/list', 'tools/call']) {
        const revoked = await rpc(api, sessionHeaders, method, {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        });
        assert.equal(revoked.status, 403, await revoked.text());
        assert.equal(reachedUpstream(revoked), false);
      }
      assert.deepEqual(
        await upstreamSnapshot(),
        beforeRevoked,
        'revoked discovery and calls never dispatch to any upstream route',
      );
    });
  }

  it('requires destructive opt-in and enforces argument shielding and per-consumer budgets', async () => {
    const client = await newClient();
    const api = await publishAgentApi(`e2e-agent-governance-${RUN}`, 'key_auth');
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    const invalidPolicy = await portalRaw('PATCH', `/api/apis/${api.id}`, {
      session: provider,
      body: {
        agents: { operations: agentSelections, allowed_groups: ['everyone'] },
      },
    });
    assert.equal(invalidPolicy.status, 400);
    for (const plugin of ['ai_tool_governor', 'ai_transcript_audit']) {
      const editable = await portalRaw('PUT', `/api/apis/${api.id}/plugins/${plugin}`, {
        session: provider,
        body: { enabled: true, config: { default_action: 'allow', endpoint_url: UPSTREAM_URL } },
      });
      assert.equal(editable.status, plugin === 'ai_tool_governor' ? 400 : 404);
    }
    await portal('PATCH', `/api/apis/${api.id}`, {
      session: provider,
      body: {
        agents: {
          operations: [
            ...agentSelections,
            {
              path: '/invoices',
              method: 'POST',
              name: 'create_invoice',
              description: 'Create invoice',
            },
            {
              path: '/invoices/{id}',
              method: 'DELETE',
              name: 'delete_invoice',
              description: 'Delete invoice',
            },
          ],
        },
      },
    });
    let initialized: Response | undefined;
    await waitFor('the updated agent policy to initialize', async () => {
      const answer = await rpc(api, headers, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nexus-governance', version: '1' },
      });
      if (answer.status !== 200) return false;
      initialized = await bufferedResponse(answer);
      return true;
    });
    assert.ok(initialized);
    const scoped = await negotiatedHeaders(initialized, headers);
    const tools = await result(await rpc(api, scoped, 'tools/list'));
    assert.deepEqual(
      new Set(tools.tools?.map((tool) => tool.name)),
      new Set([
        `${api.slug}.list_invoices`,
        `${api.slug}.create_invoice`,
        `${api.slug}.delete_invoice`,
      ]),
    );
    assert.equal(
      tools.tools?.find((tool) => tool.name.endsWith('.delete_invoice'))?.annotations.readOnlyHint,
      false,
    );
    const beforeDelete = await upstreamSnapshot();
    const deleted = await result(
      await rpc(api, scoped, 'tools/call', {
        name: `${api.slug}.delete_invoice`,
        arguments: { id: '123' },
      }),
    );
    assert.equal(deleted.structuredContent?.method, 'DELETE');
    assert.equal(deleted.structuredContent?.path, '/invoices/123');
    assert.equal(deleted.isError, false);
    assert.deepEqual(
      await upstreamSnapshot(),
      withUpstreamCalls(beforeDelete, 'DELETE /invoices/123', 1),
      'explicit destructive opt-in dispatches exactly one DELETE',
    );
    const beforeShielded = await upstreamSnapshot();
    const shielded = await rpc(api, scoped, 'tools/call', {
      name: `${api.slug}.create_invoice`,
      arguments: { body: { memo: 'SSN 123-45-6789' } },
    });
    assert.equal(shielded.status, 400, await shielded.text());
    assert.equal(reachedUpstream(shielded), false);
    assert.deepEqual(
      await upstreamSnapshot(),
      beforeShielded,
      'shielded arguments never dispatch to any upstream route',
    );
    const beforeInvalid = await upstreamSnapshot();
    const invalid = await rpc(api, scoped, 'tools/call', {
      name: `${api.slug}.delete_invoice`,
      arguments: { id: '../escape' },
    });
    const invalidBody = await invalid.text();
    assert.ok(invalid.status >= 400 || invalidBody.includes('error'), invalidBody);
    assert.equal(reachedUpstream(invalid), false);
    assert.deepEqual(await upstreamSnapshot(), beforeInvalid);
    const beforeMalformed = await upstreamSnapshot();
    const malformed = await callGateway(`${api.listen_path}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: 'not-json',
    });
    assert.ok(malformed.status >= 400);
    assert.equal(reachedUpstream(malformed), false);
    await malformed.text();
    assert.deepEqual(await upstreamSnapshot(), beforeMalformed);

    // A fresh identity gives a fresh budget. Discovery never spends tool calls.
    const budgetClient = await newClient();
    await grantToolSubset(budgetClient, api);
    const budgetCredential = await issueCredential(budgetClient, 'keyauth');
    const budgetHeaders = authHeadersFor(budgetCredential, 'keyauth');
    const secondCredential = await issueCredential(budgetClient, 'keyauth');
    assert.notEqual(secondCredential.id, budgetCredential.id);
    assert.equal(secondCredential.consumerUsername, budgetCredential.consumerUsername);
    assert.equal(budgetCredential.consumerUsername, `nexus-user-${budgetClient.userId}`);
    const secondHeaders = authHeadersFor(secondCredential, 'keyauth');
    const { application } = await portal<{ application: { id: string } }>(
      'POST',
      '/api/applications',
      { session: budgetClient, body: { name: 'Independent agent budget' } },
    );
    await grantToolSubset(budgetClient, api, application.id);
    const applicationCredential = await issueCredential(budgetClient, 'keyauth', application.id);
    assert.equal(applicationCredential.consumerUsername, `nexus-app-${application.id}`);
    assert.notEqual(applicationCredential.consumerUsername, budgetCredential.consumerUsername);
    const applicationHeaders = authHeadersFor(applicationCredential, 'keyauth');
    // Arrange every grant and credential before spending the budget. No policy
    // replacement, restart or credential rotation may reset it during the proof.
    const beforeSessions = await upstreamSnapshot();
    const init = await rpc(api, budgetHeaders, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nexus-budget', version: '1' },
    });
    const budgetScoped = await negotiatedHeaders(init, budgetHeaders);
    const secondInit = await rpc(api, secondHeaders, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nexus-budget-second-credential', version: '1' },
    });
    const secondScoped = await negotiatedHeaders(secondInit, secondHeaders);
    const applicationInit = await rpc(api, applicationHeaders, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nexus-budget-application', version: '1' },
    });
    const applicationScoped = await negotiatedHeaders(applicationInit, applicationHeaders);
    assert.deepEqual(await upstreamSnapshot(), beforeSessions);
    const beforeBudget = await callGateway(`${api.listen_path}/invoices`, {
      headers: budgetHeaders,
    });
    assert.equal(beforeBudget.status, 200);
    assert.ok(reachedUpstream(beforeBudget));
    const baseline = (await beforeBudget.json()) as { routeServed: number };
    assert.ok(Number.isSafeInteger(baseline.routeServed));
    const budgetTools = await result(await rpc(api, budgetScoped, 'tools/list'));
    const beforeDiscovery = await upstreamSnapshot();
    for (let count = 0; count < 61; count += 1) {
      await result(await rpc(api, budgetScoped, 'tools/list'));
    }
    assert.deepEqual(
      await upstreamSnapshot(),
      beforeDiscovery,
      'discovery never dispatches to any upstream route',
    );
    const budgetStarted = Date.now();
    for (let count = 0; count < 60; count += 1) {
      const called = await result(
        await rpc(api, budgetScoped, 'tools/call', {
          name: `${api.slug}.list_invoices`,
          arguments: {},
        }),
      );
      assert.equal(called.isError, false);
      assert.equal(called.structuredContent?.method, 'GET');
      assert.equal(called.structuredContent?.path, '/invoices');
      assert.equal(called.structuredContent?.routeServed, baseline.routeServed + count + 1);
    }
    const exhausted = await upstreamSnapshot();
    assert.deepEqual(exhausted, withUpstreamCalls(beforeDiscovery, 'GET /invoices', 60));
    // Reinitializing must not reset a consumer's exhausted budget.
    const reinitialized = await rpc(api, budgetHeaders, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'nexus-budget-new-session', version: '1' },
    });
    const renewedBudget = await negotiatedHeaders(reinitialized, budgetHeaders);
    for (const limitedHeaders of [budgetScoped, budgetScoped, renewedBudget, secondScoped]) {
      const limited = await rpc(api, limitedHeaders, 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      });
      const text = await limited.text();
      // MCP application errors use HTTP 200. The exact error-only envelope
      // excludes a tool result, including a disguised successful response.
      assert.equal(limited.status, 200, text);
      assert.deepEqual(JSON.parse(text), {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32015, message: 'MCP tool-call rate limit exceeded' },
      });
      assert.equal(reachedUpstream(limited), false);
      assert.deepEqual(
        await upstreamSnapshot(),
        exhausted,
        'quota denials never dispatch, including a second credential for the same account',
      );
    }
    const stillDiscoverable = await result(await rpc(api, renewedBudget, 'tools/list'));
    assert.ok(stillDiscoverable.tools);
    assert.ok(budgetTools.tools);
    assert.deepEqual(
      [...stillDiscoverable.tools].sort((left, right) => left.name.localeCompare(right.name)),
      [...budgetTools.tools].sort((left, right) => left.name.localeCompare(right.name)),
    );
    const secondDiscoverable = await result(await rpc(api, secondScoped, 'tools/list'));
    assert.ok(secondDiscoverable.tools);
    assert.deepEqual(
      [...secondDiscoverable.tools].sort((left, right) => left.name.localeCompare(right.name)),
      [...budgetTools.tools].sort((left, right) => left.name.localeCompare(right.name)),
    );
    assert.deepEqual(await upstreamSnapshot(), exhausted);
    const rest = await callGateway(`${api.listen_path}/invoices`, { headers: budgetHeaders });
    assert.equal(rest.status, 200, 'the MCP-only budget must not consume REST requests');
    assert.ok(reachedUpstream(rest));
    const afterBudget = (await rest.json()) as { routeServed: number };
    assert.equal(
      afterBudget.routeServed,
      baseline.routeServed + 61,
      'only the 60 admitted tool calls and this REST probe execute; denials and discovery do not',
    );
    const beforeApplication = await upstreamSnapshot();
    assert.deepEqual(beforeApplication, withUpstreamCalls(exhausted, 'GET /invoices', 1));
    const independent = await result(
      await rpc(api, applicationScoped, 'tools/call', {
        name: `${api.slug}.list_invoices`,
        arguments: {},
      }),
    );
    assert.equal(
      independent.isError,
      false,
      'an approved application of the exhausted account retains its own consumer budget',
    );
    assert.equal(independent.structuredContent?.method, 'GET');
    assert.equal(independent.structuredContent?.path, '/invoices');
    assert.equal(independent.structuredContent?.routeServed, baseline.routeServed + 62);
    assert.deepEqual(
      await upstreamSnapshot(),
      withUpstreamCalls(beforeApplication, 'GET /invoices', 1),
      'the same-account application dispatches exactly one admitted tool call',
    );
    assert.ok(
      Date.now() - budgetStarted < 60_000,
      'the credential and application boundary proof must finish within the 60-second window',
    );
    const audit = await portal<{ items: { action: string }[] }>(
      'GET',
      `/api/admin/audit-logs?target_id=${api.id}`,
      { session: provider },
    );
    assert.ok(audit.items.some((row) => row.action === 'api.agents_update_start'));
    assert.ok(audit.items.some((row) => row.action === 'api.update'));
  });

  /* ── Revocation and rotation, at the gateway ──────────────────────────── */

  it('stops an approved client the moment access is revoked', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E revoke ${RUN}`,
      slug: `e2e-revoke-${RUN}`,
      authPlugin: 'key_auth',
    });
    const { grantId } = await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');

    await waitFor('the approved call to succeed', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    await portal('POST', `/api/grants/${grantId}/revoke`, {
      session: provider,
      body: { reason: 'End-to-end revocation' },
      expect: 200,
    });

    await waitFor('the gateway to refuse the revoked client', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 403;
    });

    // The credential still authenticates — it is the *authorization* that went.
    // Conflating the two is how a portal ends up revoking the wrong thing.
    const refused = await callGateway(`${api.listen_path}/invoices`, { headers });
    assert.equal(refused.status, 403);
    assert.equal(reachedUpstream(refused), false);
  });

  it('stops a client that gives up its own access, and keeps its other APIs', async () => {
    const client = await newClient();
    const dropped = await publishApi(provider, {
      name: `E2E relinquish ${RUN}`,
      slug: `e2e-relinquish-${RUN}`,
      authPlugin: 'key_auth',
    });
    const kept = await publishApi(provider, {
      name: `E2E relinquish kept ${RUN}`,
      slug: `e2e-relinquish-kept-${RUN}`,
      authPlugin: 'key_auth',
    });
    const { grantId } = await grantAccess(client, provider, dropped.id);
    await grantAccess(client, provider, kept.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');

    for (const api of [dropped, kept]) {
      await waitFor(`the approved call to ${api.slug} to succeed`, async () => {
        const response = await callGateway(`${api.listen_path}/invoices`, { headers });
        return response.status === 200;
      });
    }

    // Nobody but the holder may give a grant up: not even the API's owner.
    await portal('POST', `/api/grants/${grantId}/relinquish`, {
      session: provider,
      body: {},
      expect: 404,
    });
    await portal('POST', `/api/grants/${grantId}/relinquish`, {
      session: client,
      body: {},
      expect: 200,
    });

    await waitFor('the gateway to refuse the relinquished API', async () => {
      const response = await callGateway(`${dropped.listen_path}/invoices`, { headers });
      return response.status === 403;
    });
    const refused = await callGateway(`${dropped.listen_path}/invoices`, { headers });
    assert.equal(refused.status, 403);
    assert.equal(reachedUpstream(refused), false);

    // Only that one grant went: the same credential still reaches the other API.
    const still = await callGateway(`${kept.listen_path}/invoices`, { headers });
    assert.equal(still.status, 200);
    assert.equal(reachedUpstream(still), true);
  });

  it('rotation: the replacement works and the retired credential stops working', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E rotate ${RUN}`,
      slug: `e2e-rotate-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(client, provider, api.id);
    const original = await issueCredential(client, 'keyauth');
    const originalHeaders = authHeadersFor(original, 'keyauth');
    await waitFor('the first credential to work', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, {
        headers: originalHeaders,
      });
      return response.status === 200;
    });

    const rotated = await portal<{
      credential: { id: string };
      consumer_username: string;
      secret: Record<string, string>;
    }>('POST', `/api/credentials/${original.id}/rotate`, {
      session: client,
      body: {},
      expect: 200,
    });
    const replacement: IssuedCredential = {
      id: rotated.credential.id,
      consumerUsername: rotated.consumer_username,
      secret: rotated.secret,
    };

    // Append-then-delete: the new key works immediately…
    await waitFor('the replacement credential to work', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, {
        headers: authHeadersFor(replacement, 'keyauth'),
      });
      return response.status === 200;
    });
    const withNew = await callGateway(`${api.listen_path}/invoices`, {
      headers: authHeadersFor(replacement, 'keyauth'),
    });
    assert.ok(reachedUpstream(withNew));

    // …and the retired one is gone from the gateway, which is the documented
    // end state of a rotation rather than an overlap that never closes.
    await waitFor('the retired credential to stop working', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, {
        headers: originalHeaders,
      });
      return response.status === 401;
    });
  });

  it('refuses a credential delete conditioned on a stale consumer tag (ferrum-edge#7393)', async () => {
    // Nexus conditions every revoke and rotation delete on the consumer tag of
    // the read it decided from and has no fallback without it. This checks the
    // gateway half on the real Edge: a tag that changed since the read is
    // refused with `412`, and nothing is deleted.
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E stale tag ${RUN}`,
      slug: `e2e-stale-tag-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(client, provider, api.id);
    const first = await portal<{
      credential: { id: string; ferrum_consumer_id: string };
      consumer_username: string;
      secret: Record<string, string>;
    }>('POST', '/api/credentials', { session: client, body: { credential_type: 'keyauth' } });
    const consumerId = first.credential.ferrum_consumer_id;
    const consumerPath = `/consumers/${encodeURIComponent(consumerId)}`;

    const read = await gatewayAdmin('GET', consumerPath);
    assert.equal(read.status, 200);
    const staleTag = read.headers.get('etag');
    assert.ok(staleTag, 'the consumer read carries its row tag');

    // Another write changes the consumer after that read.
    const second = await issueCredential(client, 'keyauth');
    const keys: IssuedCredential[] = [
      { id: first.credential.id, consumerUsername: first.consumer_username, secret: first.secret },
      second,
    ];
    const fresh = await gatewayAdmin('GET', consumerPath);
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.headers.get('etag'), staleTag, 'the append changed the consumer tag');

    const refused = await gatewayAdmin(
      'DELETE',
      `${consumerPath}/credentials/keyauth/0`,
      undefined,
      { 'if-match': staleTag },
    );
    assert.equal(refused.status, 412, await refused.text());

    const afterRefusal = await gatewayAdmin('GET', consumerPath);
    assert.equal(afterRefusal.status, 200);
    const stored = (await afterRefusal.json()) as { credentials?: { keyauth?: unknown[] } };
    assert.equal(stored.credentials?.keyauth?.length, 2, 'nothing was deleted');
    for (const key of keys) {
      await waitFor('each credential to keep working after the refused delete', async () => {
        const response = await callGateway(`${api.listen_path}/invoices`, {
          headers: authHeadersFor(key, 'keyauth'),
        });
        return response.status === 200;
      });
    }
  });

  /* ── CORS, from the browser's point of view ───────────────────────────── */

  it('answers a browser preflight with the configured policy', async () => {
    const origin = 'https://app.example.test';
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E cors ${RUN}`,
      slug: `e2e-cors-${RUN}`,
      authPlugin: 'key_auth',
      cors: { allowed_origins: [origin], allow_credentials: false },
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    await waitFor('the CORS API to be served', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, {
        headers: authHeadersFor(credential, 'keyauth'),
      });
      return response.status === 200;
    });

    const preflight = await callGateway(`${api.listen_path}/invoices`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-api-key',
      },
    });
    assert.ok(preflight.status < 400, `preflight answered ${preflight.status}`);
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      origin,
      'the gateway answers the preflight itself, before authentication',
    );

    const disallowed = await callGateway(`${api.listen_path}/invoices`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://somewhere-else.example.test',
        'access-control-request-method': 'GET',
      },
    });
    assert.notEqual(
      disallowed.headers.get('access-control-allow-origin'),
      'https://somewhere-else.example.test',
      'an origin outside the policy is not echoed back',
    );
  });

  /* ── Restarts ─────────────────────────────────────────────────────────── */

  it('keeps serving an approved client across a restart of both services', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E restart ${RUN}`,
      slug: `e2e-restart-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    await waitFor('the call to succeed before the restart', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    await compose('restart', 'ferrum-edge', 'nexus');
    await waitForStack();

    // Persisted state, not in-memory state: the gateway rebuilt its runtime
    // from its own database and the portal reconnected to the same Postgres.
    await waitFor('the call to succeed after the restart', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });
    const after = await callGateway(`${api.listen_path}/invoices`, { headers });
    assert.ok(reachedUpstream(after));

    const listed = await portal<{ items: { id: string }[] }>('GET', '/api/apis?limit=100', {
      session: provider,
      expect: 200,
    });
    assert.ok(
      listed.items.some((item) => item.id === api.id),
      'and the catalog survived it',
    );
  });

  /* ── Restoring a deployment the gateway lost (issue #284) ─────────────── */

  it('restores an API whose proxy an operator deleted, and refuses to lie when it cannot', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E restore ${RUN}`,
      slug: `e2e-restore-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    await waitFor('the call to succeed before the proxy is deleted', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });

    // An Admin API call that is the *destructive* step
    // being simulated: an operator deleting one proxy and nothing else. The
    // consumer, its ACL group and its credential all stay.
    const stored = await portal<{ api: { ferrum_proxy_id: string | null } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider, expect: 200 },
    );
    const proxyId = stored.api.ferrum_proxy_id;
    assert.ok(proxyId, 'the API has a proxy to delete');
    await deleteProxyOnGateway(proxyId);

    await waitFor('the public path to stop being served', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 404;
    });

    // The portal notices, and says so rather than reporting a clean run.
    await portal('POST', '/api/admin/gateway/reconcile', {
      session: provider,
      body: {},
      expect: 200,
    });
    const repaired = await portal<{ report: { awaiting_restore: number } }>(
      'POST',
      '/api/admin/gateway/repair',
      { session: provider, body: { all: true, reason: 'e2e' }, expect: 200 },
    );
    assert.ok(repaired.report !== undefined);
    const flagged = await portal<{ api: { gateway_state: string } }>('GET', `/api/apis/${api.id}`, {
      session: provider,
      expect: 200,
    });
    assert.equal(flagged.api.gateway_state, 'repair_required');

    const restored = await portal<{ api: { gateway_state: string }; proxy_id: string }>(
      'POST',
      `/api/apis/${api.id}/restore-gateway`,
      { session: provider, body: {}, expect: 200 },
    );
    assert.equal(restored.api.gateway_state, 'deployed');
    assert.notEqual(restored.proxy_id, proxyId, 'a new proxy was built');

    // The existing client, with the credential it already had, at the same
    // address. That is what "non-destructive" has to mean.
    await waitFor('the original credential to work again', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });
    const back = await callGateway(`${api.listen_path}/invoices`, { headers });
    assert.ok(reachedUpstream(back));

    // And an unapproved account is still refused — restoration is not amnesty.
    const outsiderCredential = await issueCredential(outsider, 'keyauth');
    const denied = await callGateway(`${api.listen_path}/invoices`, {
      headers: authHeadersFor(outsiderCredential, 'keyauth'),
    });
    assert.equal(denied.status, 403);
    assert.equal(reachedUpstream(denied), false);

    // A second restore has nothing to do and says so, rather than building a
    // duplicate proxy beside the live one.
    const again = await portalRaw('POST', `/api/apis/${api.id}/restore-gateway`, {
      session: provider,
      body: {},
    });
    assert.equal(again.status, 409, await again.text());
  });

  /* ── Backup and restore of the Nexus/Edge pair (issue #286) ───────────── */

  it('restores Nexus and Edge from one backup: access still works, revocation still holds', async () => {
    // Inside the PostgreSQL container, which outlives both database drops.
    const dump = '/tmp/e2e-backup.dump';
    const kept = await newClient();
    const former = await newClient();
    const api = await publishApi(provider, {
      name: `E2E backup ${RUN}`,
      slug: `e2e-backup-${RUN}`,
      authPlugin: 'key_auth',
    });
    await grantAccess(kept, provider, api.id);
    const keptCredential = await issueCredential(kept, 'keyauth');
    const { grantId } = await grantAccess(former, provider, api.id);
    const formerCredential = await issueCredential(former, 'keyauth');
    const keptHeaders = authHeadersFor(keptCredential, 'keyauth');
    const formerHeaders = authHeadersFor(formerCredential, 'keyauth');

    await waitFor('the approved client to be served before the backup', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers: keptHeaders });
      return response.status === 200;
    });
    await portal('POST', `/api/grants/${grantId}/revoke`, {
      session: provider,
      body: { reason: 'Revoked before the backup' },
      expect: 200,
    });
    await waitFor('the revoked client to be refused before the backup', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers: formerHeaders });
      return response.status === 403;
    });

    // The backup, in the runbook's order (docs/operations.md §5): stop Nexus
    // first so it cannot write to Edge after Edge's copy is taken, then Edge,
    // then copy both stores while nothing writes to either. The two copies are
    // one point in time only because both writers are stopped.
    await compose('stop', 'nexus');
    await compose('stop', 'ferrum-edge');
    await inPostgres('pg_dump', '-U', 'nexus', '--format=custom', `--file=${dump}`, 'nexus');
    await onGatewayVolume(
      'rm -rf /backup/edge && mkdir -p /backup/edge && cp -a /data/. /backup/edge/',
    );

    // The disaster: both stores lost.
    await inPostgres('sh', '-c', 'dropdb -U nexus --force nexus && createdb -U nexus nexus');
    await onGatewayVolume('rm -rf /data/* /data/.[!.]*');

    // The restore: both stores back from the same backup, then Edge before
    // Nexus, with every secret unchanged. Nexus checks the restored database's
    // schema on boot, which must find it current and change nothing.
    await inPostgres('pg_restore', '-U', 'nexus', '-d', 'nexus', '--exit-on-error', dump);
    await onGatewayVolume('cp -a /backup/edge/. /data/ && chown -R 65532:65532 /data');
    await compose('start', 'ferrum-edge');
    await compose('start', 'nexus');
    await waitForStack();

    // An authenticated request through the restored pair, with the credential
    // issued before the backup — show-once material the restore could only
    // keep because Edge's own copy of it came back.
    await waitFor('the restored gateway to serve the approved client', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers: keptHeaders });
      return response.status === 200;
    });
    const served = await callGateway(`${api.listen_path}/invoices`, { headers: keptHeaders });
    assert.equal(served.status, 200);
    assert.ok(reachedUpstream(served), 'the restored pair reaches the real upstream');

    // Revocation survived: the credential still authenticates, the grant is
    // still gone, and the request never reaches the backend.
    const refused = await callGateway(`${api.listen_path}/invoices`, { headers: formerHeaders });
    assert.equal(refused.status, 403);
    assert.equal(reachedUpstream(refused), false);

    // And the portal agrees with the gateway. The sessions below were issued
    // before the backup; they still resolve only because NEXUS_SECRET_KEY did
    // not change.
    const grants = await portal<Listed>('GET', '/api/grants', { session: former, expect: 200 });
    assert.equal(grants.items.find((grant) => grant.id === grantId)?.status, 'revoked');
    const issued = await portal<Listed>('GET', '/api/credentials', { session: kept, expect: 200 });
    assert.equal(issued.items.find((item) => item.id === keptCredential.id)?.status, 'active');
  });

  /* ── Edge's own backup and restore under the portal (Ferrum 1.0) ──────── */

  // Edge's documented recovery path on its own: `GET /backup`, a fresh Edge
  // database, `POST /restore?confirm=true` of that artifact unchanged. Every
  // Edge id the portal recorded must resolve again and a published API keep
  // serving, with no portal repair. The Edge Main Drift workflow runs this
  // too, so a backup section or restore check Edge adds on `main` meets the
  // resources Nexus writes before a release ships it.
  it('keeps every recorded Edge id resolving across an Edge backup and restore', async () => {
    const client = await newClient();
    const api = await publishApi(provider, {
      name: `E2E edge restore ${RUN}`,
      slug: `e2e-edge-restore-${RUN}`,
      authPlugin: 'key_auth',
      enforcement: 'routes',
    });
    await grantAccess(client, provider, api.id);
    const credential = await issueCredential(client, 'keyauth');
    const headers = authHeadersFor(credential, 'keyauth');
    await waitFor('the approved client to be served before the backup', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });
    const stored = await portal<{ api: { ferrum_proxy_id: string | null } }>(
      'GET',
      `/api/apis/${api.id}`,
      { session: provider, expect: 200 },
    );
    const proxyId = stored.api.ferrum_proxy_id;
    assert.ok(proxyId, 'the API has a gateway proxy');
    const before = await reconcile(provider);
    const registryBefore = await namespaceRecord();
    assert.equal(
      typeof registryBefore.description,
      'string',
      'the portal registered its namespace with a description',
    );

    // Nothing writes to Edge between the export and the restore. Every Edge
    // id the portal records, and Edge's whole inventory, are read now.
    await compose('stop', 'nexus');
    const recorded = await recordedEdgeIds();
    const inventoryBefore = await gatewayInventory();
    assert.ok(inventoryBefore.proxies.includes(proxyId));
    for (const kind of RECORDED_KINDS) {
      const live = recorded[kind].filter((id) => inventoryBefore[kind].includes(id));
      assert.ok(live.length > 0, `the portal records live Edge ${kind}`);
    }
    const exported = await gatewayAdmin('GET', '/backup');
    assert.equal(exported.status, 200, 'Edge exports its configuration');
    const backup = (await exported.json()) as Record<string, unknown>;

    // A fresh Edge database.
    await compose('stop', 'ferrum-edge');
    await onGatewayVolume('rm -rf /data/* /data/.[!.]*');
    await compose('start', 'ferrum-edge');
    await waitFor('the fresh gateway’s Admin API', async () => {
      const response = await gatewayAdmin('GET', '/proxies?limit=1');
      await response.body?.cancel();
      return response.status === 200;
    });
    const missing = await gatewayAdmin('GET', `/proxies/${encodeURIComponent(proxyId)}`);
    await missing.body?.cancel();
    assert.equal(missing.status, 404, 'the gateway starts from an empty database');

    const restored = await gatewayAdmin('POST', '/restore?confirm=true', backup);
    assert.equal(restored.status, 200, await restored.text());

    // Checked before Nexus starts, so nothing the portal does at startup (it
    // creates a missing metrics config, for one) can fill a gap.
    const inventoryAfter = await gatewayInventory();
    for (const kind of RECORDED_KINDS) {
      const lost = recorded[kind].filter(
        (id) => inventoryBefore[kind].includes(id) && !inventoryAfter[kind].includes(id),
      );
      assert.deepEqual(lost, [], `recorded Edge ${kind} that no longer resolve`);
    }
    assert.deepEqual(inventoryAfter, inventoryBefore, 'Edge restores every id it exported');

    // Edge v1.4.0 backups carry the `namespace_registry` section
    // (ferrum-edge#7539), so the namespace description comes back verbatim on
    // restore into a fresh database.
    assert.ok(
      Object.hasOwn(backup, 'namespace_registry'),
      'Edge v1.4.0 backup must carry namespace_registry',
    );
    const registryAfter = await namespaceRecord();
    assert.equal(registryAfter.description, registryBefore.description);

    await compose('start', 'nexus');
    await waitForStack();
    const after = await reconcile(provider);
    assert.equal(after.error, null);
    assert.deepEqual(after.consumers, before.consumers);
    assert.deepEqual(after.proxies, before.proxies);
    assert.deepEqual(after.orphaned_consumers, before.orphaned_consumers);
    assert.deepEqual(after.orphaned_proxies, before.orphaned_proxies);

    // The published API keeps serving the credential issued before the backup.
    await waitFor('the restored gateway to serve the approved client', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, { headers });
      return response.status === 200;
    });
    const served = await callGateway(`${api.listen_path}/invoices`, { headers });
    assert.equal(served.status, 200);
    assert.ok(reachedUpstream(served), 'the restored gateway reaches the real upstream');

    // And the portal writes to the restored consumer through its recorded id.
    const next = await issueCredential(client, 'keyauth');
    await waitFor('a credential issued after the restore to be served', async () => {
      const response = await callGateway(`${api.listen_path}/invoices`, {
        headers: authHeadersFor(next, 'keyauth'),
      });
      return response.status === 200;
    });
  });

  /* ── Edge rules Nexus and the mock gateway copy (Ferrum 1.0) ──────────── */

  // The client (`server/src/ferrum-admin/edge-vocabulary.ts`) and the mock
  // gateway the unit suite runs against (`server/src/test/edge-rules.ts`) copy
  // Edge rules. These cases hold each copy to the gateway under test: the
  // pinned release here, and Edge `main` in the Edge Main Drift workflow.

  it('copied rules: the page-size cap and the messages the client matches', async () => {
    const page = await gatewayAdmin('GET', `/proxies?limit=${EDGE_MAX_PAGE_SIZE + 1}`);
    assert.equal(page.status, 200);
    const listed = (await page.json()) as { pagination?: { limit?: unknown } };
    assert.equal(listed.pagination?.limit, EDGE_MAX_PAGE_SIZE, 'Edge clamps limit to its cap');

    const absent = `nexus-parity-missing-${RUN}`;
    for (const [path, message] of [
      [`/consumers/${absent}`, CONSUMER_NOT_FOUND],
      [`/proxies/${absent}`, PROXY_NOT_FOUND],
      [`/plugins/config/${absent}`, PLUGIN_CONFIG_NOT_FOUND],
      [`/api-specs/${absent}`, API_SPEC_NOT_FOUND],
    ] as const) {
      const response = await gatewayAdmin('GET', path);
      assert.equal(response.status, 404, path);
      const body = (await adminBody(response)) as { error?: unknown };
      assert.equal(body.error, message, path);
    }

    // Edge refuses `If-Match` on mutating routes that do not evaluate it before
    // dispatch; the empty body would be refused anyway, so nothing is written.
    const IF_MATCH_UNSUPPORTED = 'If-Match is only supported on';
    const ifMatch = { 'if-match': '"nexus-parity"' };
    const conditional = await gatewayAdmin('POST', '/proxies', {}, ifMatch);
    assert.equal(conditional.status, 400);
    const refusal = (await adminBody(conditional)) as { error?: unknown };
    assert.ok(
      typeof refusal.error === 'string' && refusal.error.startsWith(IF_MATCH_UNSUPPORTED),
      `unexpected If-Match refusal: ${JSON.stringify(refusal)}`,
    );

    // A document without `x-ferrum-proxy` cannot be extracted.
    const unparsed = await gatewayAdmin('POST', '/api-specs', {
      openapi: '3.1.0',
      info: { title: 'Nexus parity', version: '1' },
      paths: {},
    });
    const unparsedBody = (await adminBody(unparsed)) as { error?: unknown };
    assert.equal(unparsed.status, 400, JSON.stringify(unparsedBody));
    assert.equal(unparsedBody.error, SPEC_PARSE_FAILED);

    // One whose plugin config Edge refuses fails validation.
    const invalid = await gatewayAdmin('POST', '/api-specs', {
      openapi: '3.1.0',
      info: { title: 'Nexus parity', version: '1' },
      paths: {},
      'x-ferrum-proxy': parityProxy('spec'),
      'x-ferrum-plugins': [{ plugin_name: 'ip_restriction', config: {} }],
    });
    const invalidBody = (await adminBody(invalid)) as { id?: unknown; error?: unknown };
    if (invalid.status < 300 && typeof invalidBody.id === 'string') {
      await gatewayAdmin('DELETE', `/api-specs/${encodeURIComponent(invalidBody.id)}`);
    }
    assert.equal(invalid.status, 422, JSON.stringify(invalidBody));
    assert.equal(invalidBody.error, SPEC_VALIDATION_FAILED);
  });

  it('copied rules: the closed proxy, consumer and plugin-config envelopes', async () => {
    for (const [path, keys] of [
      ['/proxies', PROXY_KEYS],
      ['/consumers', CONSUMER_KEYS],
      ['/plugins/config', PLUGIN_CONFIG_KEYS],
    ] as const) {
      // The envelope is closed, and Edge's refusal lists every field its
      // deserializer declares (serde's `expected one of`), which is the
      // inventory the mock's set must equal in both directions.
      const closed = await gatewayAdmin('POST', path, { [PARITY_PROBE_KEY]: null });
      const closedText = messagesOf(await adminBody(closed));
      assert.equal(closed.status, 400, `${path}: ${closedText}`);
      assert.match(closedText, UNKNOWN_FIELD, `${path} refuses an unknown field`);
      const declared = declaredFields(closedText);
      assert.deepEqual(
        { missingFromMock: declared.filter((field) => !keys.has(field)) },
        { missingFromMock: [] },
        `${path}: fields Edge accepts that the mock refuses (${closedText})`,
      );
      assert.deepEqual(
        { notOnEdge: [...keys].filter((field) => !declared.includes(field)).sort() },
        { notOnEdge: [] },
        `${path}: fields the mock accepts that Edge refuses (${closedText})`,
      );
    }
  });

  it('copied rules: proxy admission and the consumer ACL-group cap', async () => {
    const probeProxy = parityProxy('methods');
    try {
      await expectRefused('/proxies', { ...parityProxy('empty'), allowed_methods: [] });
      await expectRefused('/proxies', { ...parityProxy('brew'), allowed_methods: ['BREW'] });
      await expectRefused('/proxies', {
        ...parityProxy('dot'),
        listen_path: `/nexus-parity-dot-${RUN}/../escape`,
      });
      await expectRefused('/proxies', {
        ...parityProxy('semicolon'),
        listen_path: `/nexus-parity-semicolon-${RUN};v=1`,
      });
      for (const [label, backendPath] of [
        ['query', '/base?key=value'],
        ['fragment', '/base#part'],
        ['space', '/a b'],
        ['next-line', '/a\u0085b'],
      ] as const) {
        assert.doesNotMatch(backendPath, BACKEND_PATH_PREFIX);
        const text = await expectRefused('/proxies', {
          ...parityProxy(label),
          backend_path: backendPath,
        });
        assert.ok(text.includes(`Invalid proxy fields: ${BACKEND_PATH_PREFIX_REFUSAL}`), text);
      }
      const created = await gatewayAdmin('POST', '/proxies', {
        ...probeProxy,
        allowed_methods: [...PROXY_HTTP_METHODS],
        backend_path: '/a%20b/v1',
      });
      assert.equal(created.status, 201, messagesOf(await adminBody(created)));
    } finally {
      await gatewayAdmin('DELETE', `/proxies/${encodeURIComponent(probeProxy.id)}`);
    }

    assert.equal(EDGE_MAX_ACL_GROUPS, MAX_ACL_GROUPS_PER_CONSUMER);
    const consumer = (count: number) => ({
      id: `nexus-parity-${RUN}`,
      username: `nexus-parity-${RUN}`,
      acl_groups: Array.from({ length: count }, (_unused, index) => `nexus-parity-${index}`),
    });
    try {
      await expectRefused('/consumers', consumer(EDGE_MAX_ACL_GROUPS + 1));
      const atCap = await gatewayAdmin('POST', '/consumers', consumer(EDGE_MAX_ACL_GROUPS));
      assert.equal(atCap.status, 201, messagesOf(await adminBody(atCap)));
    } finally {
      await gatewayAdmin('DELETE', `/consumers/${encodeURIComponent(`nexus-parity-${RUN}`)}`);
    }
  });

  it('copied rules: every closed plugin key list the mock enforces', async () => {
    // Every key the mock accepts must still be one Edge accepts on an enabled
    // config, and the list must stay closed. Edge names each unknown key; the
    // probe key always is one, so no config is ever created.
    const probeProxy = parityProxy('plugins');
    const proxy = await gatewayAdmin('POST', '/proxies', probeProxy);
    assert.equal(proxy.status, 201, messagesOf(await adminBody(proxy)));
    // Edge admits one enabled global `prometheus_metrics` and refuses a second
    // before reading its config. The portal creates one at startup
    // (`ensureMetricsConfig`), so the probe is a replace of that config, which
    // the probe key makes Edge refuse too. `PUT` and `DELETE` of a plugin
    // config need `expected_proxy_ids`: a global config expects none.
    const listed = await gatewayAdmin('GET', `/plugins/config?limit=${EDGE_MAX_PAGE_SIZE}`);
    assert.equal(listed.status, 200);
    const configs = ((await listed.json()) as { data: EdgePluginRow[] }).data;
    const metricsOwner = configs.find(
      (row) => row.plugin_name === 'prometheus_metrics' && row.enabled && row.scope === 'global',
    );
    // One enabled config of `pluginName` carrying `config`, refused or removed.
    const probe = async (pluginName: string, config: Record<string, unknown>) => {
      const global = pluginName === 'prometheus_metrics';
      const replace = global && metricsOwner !== undefined;
      const target = replace ? `/${encodeURIComponent(metricsOwner.id)}?expected_proxy_ids=` : '';
      const response = await gatewayAdmin(replace ? 'PUT' : 'POST', `/plugins/config${target}`, {
        plugin_name: pluginName,
        scope: global ? 'global' : 'proxy',
        ...(global ? {} : { proxy_id: probeProxy.id }),
        enabled: true,
        config,
      });
      const body = await adminBody(response);
      const id = (body as { id?: unknown }).id;
      if (response.status < 300 && !replace && typeof id === 'string') {
        const expected = global ? '' : encodeURIComponent(probeProxy.id);
        await gatewayAdmin(
          'DELETE',
          `/plugins/config/${encodeURIComponent(id)}?expected_proxy_ids=${expected}`,
        );
      }
      return { status: response.status, text: messagesOf(body) };
    };
    const problems: string[] = [];
    try {
      for (const [pluginName, keys] of Object.entries(PLUGIN_CONFIG_ALLOWED_KEYS)) {
        // Not `null`: `cors` refuses a null value before it reaches the next
        // key. Edge checks the keys before it reads any value.
        const { status, text } = await probe(pluginName, {
          ...Object.fromEntries(keys.map((key) => [key, 'nexus-parity'])),
          [PARITY_PROBE_KEY]: 'nexus-parity',
        });
        if (status !== 400 || unknownKeysNamed(text).join() !== PARITY_PROBE_KEY) {
          problems.push(`${pluginName} (${status}): ${text}`);
        }
      }
      // The schema options Edge's metrics list names but refuses. `schema_ref`
      // takes the transaction-log schema path, which answers before the
      // plugin's own refusal, so only its status is compared.
      for (const key of PROMETHEUS_METRICS_UNSUPPORTED_KEYS) {
        const { status, text } = await probe('prometheus_metrics', { [key]: 'nexus-parity' });
        const expected = key === 'schema' ? PROMETHEUS_METRICS_SCHEMA_UNSUPPORTED : '';
        if (status !== 400 || !text.includes(expected) || unknownKeysNamed(text).length > 0) {
          problems.push(`prometheus_metrics \`${key}\` (${status}): ${text}`);
        }
      }
      // Every plugin is checked before failing, so one run reports them all.
      assert.deepEqual(problems, [], 'Edge refuses only what the mock refuses');
    } finally {
      await gatewayAdmin('DELETE', `/proxies/${encodeURIComponent(probeProxy.id)}`);
    }
  });
});

/**
 * Call Edge's Admin API as an operator.
 *
 * It mints its own admin token from the shared secret rather than borrowing
 * one from the portal, because the portal is the thing under test and must not
 * be asked to help break itself.
 */
async function gatewayAdmin(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  document?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const { createHmac, randomUUID } = await import('node:crypto');
  const secret = process.env.FERRUM_ADMIN_JWT_SECRET;
  const issuer = process.env.FERRUM_ADMIN_JWT_ISSUER ?? 'ferrum-edge';
  const namespace = process.env.FERRUM_NAMESPACE ?? 'nexus';
  const adminUrl = process.env.E2E_ADMIN_URL ?? 'http://127.0.0.1:9000';
  if (!secret) throw new Error('FERRUM_ADMIN_JWT_SECRET is required for owner protocol acceptance');

  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  // Every claim Edge requires of an admin token: the role, the namespace it
  // authorizes, and the standard registered set. A token missing `ns`, `nbf`
  // or `jti` authenticates as nobody.
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: 'e2e-operator',
    role: 'admin',
    ns: namespace,
    iss: issuer,
    iat: now,
    nbf: now,
    exp: now + 300,
    jti: randomUUID(),
  })}`;
  const token = `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;

  return fetch(`${adminUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'X-Ferrum-Namespace': namespace,
      ...(document === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(document === undefined ? {} : { body: JSON.stringify(document) }),
  });
}

/**
 * Delete one proxy through Edge's Admin API — the operator action the restore
 * case exists to recover from.
 */
async function deleteProxyOnGateway(proxyId: string): Promise<void> {
  const response = await gatewayAdmin('DELETE', `/proxies/${encodeURIComponent(proxyId)}`);
  if (response.status >= 400 && response.status !== 404) {
    throw new Error(`Deleting proxy ${proxyId} answered ${response.status}`);
  }
}

/** A field no Edge resource or plugin declares, sorted after every real one. */
const PARITY_PROBE_KEY = 'zz_nexus_parity_probe';

/** Edge's refusal of a field its closed deserializer does not declare. */
const UNKNOWN_FIELD = /unknown field/i;

/**
 * The fields serde's unknown-field refusal says the deserializer declares:
 * `` unknown field `x`, expected one of `a`, `b` `` (or `` expected `a` or `b` ``).
 * Edge keeps field names in this diagnostic (`src/util/deserialization.rs`).
 */
function declaredFields(message: string): string[] {
  const line = message.split('\n').find((entry) => UNKNOWN_FIELD.test(entry)) ?? '';
  const at = line.indexOf(', expected ');
  if (at === -1) return [];
  return [...line.slice(at).matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '').sort();
}

/** A minimal HTTP proxy for the copied-rule cases, on its own listen path. */
function parityProxy(label: string): {
  id: string;
  listen_path: string;
  backend_scheme: string;
  backend_host: string;
  backend_port: number;
} {
  const upstream = new URL(UPSTREAM_URL);
  // `URL` leaves `port` empty for the scheme's default, written or not.
  const defaultPort = upstream.protocol === 'https:' ? 443 : 80;
  return {
    id: `nexus-parity-${label}-${RUN}`,
    listen_path: `/nexus-parity-${label}-${RUN}`,
    backend_scheme: upstream.protocol.replace(':', ''),
    backend_host: upstream.hostname,
    backend_port: upstream.port === '' ? defaultPort : Number(upstream.port),
  };
}

/** An Admin API response body, parsed when it is JSON. */
async function adminBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Every string in an Edge error body, so a check reads `error` and `errors` alike. */
function messagesOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(messagesOf).join('\n');
  if (value !== null && typeof value === 'object') {
    return Object.values(value).map(messagesOf).join('\n');
  }
  return '';
}

/**
 * The keys an Edge plugin refusal names as unknown, once each:
 * `reject_unknown_keys` lists each as `"config.<key>"`, and `cors` names its
 * first as `"<key>"`.
 */
function unknownKeysNamed(message: string): string[] {
  const names = new Set<string>();
  for (const line of message.split('\n')) {
    const at = line.indexOf('unknown configuration key');
    if (at === -1) continue;
    for (const match of line.slice(at).matchAll(/"([^"]+)"/g)) {
      const quoted = match[1] ?? '';
      names.add(quoted.slice(quoted.lastIndexOf('.') + 1));
    }
  }
  return [...names];
}

/** Assert Edge refuses `document`, removing it again if it was created after all. */
async function expectRefused(
  path: string,
  document: { id: string; [field: string]: unknown },
): Promise<string> {
  const response = await gatewayAdmin('POST', path, document);
  const text = messagesOf(await adminBody(response));
  if (response.status < 300) {
    await gatewayAdmin('DELETE', `${path}/${encodeURIComponent(document.id)}`);
  }
  assert.equal(response.status, 400, `${path} accepted ${JSON.stringify(document)}: ${text}`);
  return text;
}

/** Edge's list routes for each resource kind, with each route's page cap. */
const INVENTORY_ROUTES = {
  proxies: ['/proxies', EDGE_MAX_PAGE_SIZE],
  consumers: ['/consumers', EDGE_MAX_PAGE_SIZE],
  plugin_configs: ['/plugins/config', EDGE_MAX_PAGE_SIZE],
  upstreams: ['/upstreams', EDGE_MAX_PAGE_SIZE],
  // `GET /api-specs` pages by at most 200.
  api_specs: ['/api-specs', 200],
} as const;

type InventoryKind = keyof typeof INVENTORY_ROUTES;

/** The Edge resource kinds the portal records ids of. */
const RECORDED_KINDS = ['proxies', 'consumers', 'plugin_configs'] as const;

type RecordedKind = (typeof RECORDED_KINDS)[number];

/** Every resource id Edge holds in the namespace, by kind, sorted. */
async function gatewayInventory(): Promise<Record<InventoryKind, string[]>> {
  const inventory: Partial<Record<InventoryKind, string[]>> = {};
  for (const kind of Object.keys(INVENTORY_ROUTES) as InventoryKind[]) {
    const [path, limit] = INVENTORY_ROUTES[kind];
    const ids: string[] = [];
    for (let offset = 0; ; offset += limit) {
      const response = await gatewayAdmin('GET', `${path}?limit=${limit}&offset=${offset}`);
      assert.equal(response.status, 200, `${path} answered ${response.status}`);
      const page = (await response.json()) as { data?: { id: string }[]; items?: { id: string }[] };
      const rows = page.data ?? page.items ?? [];
      ids.push(...rows.map((row) => row.id));
      if (rows.length < limit) break;
    }
    inventory[kind] = ids.sort();
  }
  return inventory as Record<InventoryKind, string[]>;
}

/**
 * Every Edge id the portal's database records for this namespace: API
 * proxies, account and application consumers, and the plugin configs it owns
 * (first-class and palette). Read from PostgreSQL directly, so the portal is
 * not asked to vouch for itself.
 */
async function recordedEdgeIds(): Promise<Record<RecordedKind, string[]>> {
  const namespace = process.env.FERRUM_NAMESPACE ?? 'nexus';
  assert.match(namespace, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  const sql = [
    `SELECT 'proxies', ferrum_proxy_id FROM apis`,
    `WHERE namespace = '${namespace}' AND ferrum_proxy_id IS NOT NULL`,
    `UNION SELECT 'consumers', ferrum_consumer_id FROM consumers`,
    `WHERE namespace = '${namespace}'`,
    `UNION SELECT 'consumers', ferrum_consumer_id FROM gateway_identities`,
    `WHERE namespace = '${namespace}' AND ferrum_consumer_id IS NOT NULL`,
    `UNION SELECT 'plugin_configs', p.ferrum_plugin_config_id FROM api_plugins p`,
    `JOIN apis a ON a.id = p.api_id`,
    `WHERE a.namespace = '${namespace}' AND p.ferrum_plugin_config_id IS NOT NULL`,
    `UNION SELECT 'plugin_configs', g.ferrum_plugin_config_id FROM api_gateway_plugins g`,
    `JOIN apis a ON a.id = g.api_id`,
    `WHERE a.namespace = '${namespace}' AND g.ferrum_plugin_config_id IS NOT NULL`,
  ].join(' ');
  const output = await composeOutput(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'nexus',
    '-d',
    'nexus',
    '-At',
    '-F',
    '\t',
    '-c',
    sql,
  );
  const recorded: Record<RecordedKind, string[]> = {
    proxies: [],
    consumers: [],
    plugin_configs: [],
  };
  for (const line of output.split('\n')) {
    const [kind, id] = line.split('\t');
    if (id && (RECORDED_KINDS as readonly string[]).includes(kind ?? '')) {
      recorded[kind as RecordedKind].push(id);
    }
  }
  return recorded;
}

/** Edge's registry record for this namespace. */
async function namespaceRecord(): Promise<{ description?: unknown }> {
  const namespace = process.env.FERRUM_NAMESPACE ?? 'nexus';
  const response = await gatewayAdmin('GET', `/namespaces/${encodeURIComponent(namespace)}`);
  const body = await adminBody(response);
  assert.equal(response.status, 200, messagesOf(body));
  return body as { description?: unknown };
}

/** The fields of an Edge plugin config the copied-rule cases read. */
interface EdgePluginRow {
  id: string;
  plugin_name: string;
  enabled: boolean;
  scope: string;
}

/** The slice of a reconciliation report the Edge restore case compares. */
interface ReconcileReport {
  error: string | null;
  consumers: unknown;
  proxies: unknown;
  orphaned_consumers: { ferrum_consumer_id: string }[];
  orphaned_proxies: { ferrum_proxy_id: string }[];
}

/** Run one reconciliation pass as `session`, with its orphan lists in a stable order. */
async function reconcile(session: Session): Promise<ReconcileReport> {
  const report = await portal<ReconcileReport>('POST', '/api/admin/gateway/reconcile', {
    session,
    body: {},
    expect: 200,
  });
  const consumers = report.orphaned_consumers;
  consumers.sort((a, b) => a.ferrum_consumer_id.localeCompare(b.ferrum_consumer_id));
  report.orphaned_proxies.sort((a, b) => a.ferrum_proxy_id.localeCompare(b.ferrum_proxy_id));
  return report;
}
