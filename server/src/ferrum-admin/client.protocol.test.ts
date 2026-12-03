import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';

import type { EdgeConfig } from '../config/index.js';
import { isNexusError } from '../lib/errors.js';
import { publicEgressPolicy } from '../test/mock-ferrum-edge.js';
import {
  ADMIN_RESPONSE_MAX_BYTES,
  createFerrumAdminClient,
  type FerrumAdminClient,
} from './client.js';
import type { EdgeDeploymentSnapshot } from './types.js';

const COULD_NOT_SCAN_ALL = /Could not scan all gateway plugin configs/;
const CANNOT_ESTABLISH_ORIGINAL_AUTHORITY = /cannot establish original authority/;
const APPLICATION_UNCONFIRMED = /application is unconfirmed/;

const ROW_TAG = '"' + 'a'.repeat(32) + '"';

const consumer = {
  id: 'consumer-1',
  namespace: 'nexus',
  username: 'alice',
  credentials: { keyauth: [{ key: '[REDACTED]' }] },
  acl_groups: ['approved'],
};
const proxy = { id: 'proxy-1', namespace: 'nexus', listen_path: '/billing', plugins: [] };
const plugin = {
  id: 'plugin-1',
  namespace: 'nexus',
  plugin_name: 'basic_auth',
  scope: 'proxy',
  proxy_id: 'proxy-1',
  enabled: true,
  config: null,
};

async function fixture(t: TestContext) {
  const reply: {
    status: number;
    body: string | Buffer;
    location: string;
    disconnect: boolean;
    headers: Record<string, string | string[]>;
    /** Overrides `body` with one computed from the request URL, e.g. to echo a page offset. */
    respond: ((url: URL) => string) | null;
    policyForDeployment: boolean;
  } = {
    status: 200,
    body: '',
    location: '/redirect-target',
    disconnect: false,
    headers: {},
    respond: null,
    policyForDeployment: false,
  };
  const requests: string[] = [];
  const ifMatches: (string | undefined)[] = [];
  const logs: unknown[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    ifMatches.push(req.headers['if-match']);
    req.resume();
    if (reply.policyForDeployment && req.url === '/backend-egress-policy') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(publicEgressPolicy()));
      return;
    }
    if (reply.disconnect) {
      req.on('end', () => req.socket.destroy());
      return;
    }
    res.writeHead(reply.status, {
      'content-type': 'application/json',
      location: reply.location,
      ...reply.headers,
    });
    res.end(
      reply.respond ? reply.respond(new URL(req.url ?? '/', 'http://edge.test')) : reply.body,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config: EdgeConfig = {
    adminUrl: `http://127.0.0.1:${address.port}`,
    jwtSecret: 'socket-test-admin-secret-0123456789abcdef',
    jwtTtlSeconds: 60,
    jwtIssuer: 'ferrum-edge',
    jwtAudience: undefined,
    namespace: 'nexus',
    gatewayPublicUrl: undefined,
    caFile: undefined,
    allowInsecureHttp: true,
    timeoutMs: 5_000,
    maxCredentialsPerType: 2,
    rateLimit: { syncMode: 'local', redisUrl: undefined, redisTls: false },
  };
  const client = createFerrumAdminClient(config, {
    debug: (obj) => logs.push(obj),
    warn: (obj) => logs.push(obj),
    error: (obj) => logs.push(obj),
  });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  return { client, reply, requests, logs, ifMatches };
}

function protocolFailure(error: unknown): boolean {
  assert.ok(isNexusError(error));
  assert.equal(error.code, 'EDGE_PROTOCOL_ERROR');
  assert.equal(error.statusCode, 502);
  assert.equal((error.details as { kind: string }).kind, 'protocol_error');
  return true;
}

describe('Edge response contracts over HTTP sockets', () => {
  it('requires strong tags and authoritative complete no-store reads', async (t) => {
    const { client, reply, logs } = await fixture(t);
    reply.body = JSON.stringify(publicEgressPolicy());
    const rejectedHeaders: Record<string, string>[] = [
      {},
      { 'cache-control': 'public, max-age=60' },
      { 'cache-control': 'no-store', age: '1' },
      { 'cache-control': 'no-store', 'x-data-source': 'cache' },
    ];
    for (const headers of rejectedHeaders) {
      reply.headers = headers;
      await assert.rejects(client.assertBackendEgress(), protocolFailure);
    }
    reply.headers = { 'cache-control': 'no-store' };
    await client.assertBackendEgress();
    const complete = {
      ...consumer,
      credentials: {
        keyauth: [{ key: 'verification-secret-canary', future: { retained: true } }],
        basicauth: [{ username: 'legacy', password_hash: 'hmac_sha256:' + 'b'.repeat(64) }],
        custom: [{ nested: ['hidden-secret-canary'] }],
      },
    };
    reply.body = JSON.stringify(complete);
    for (const etag of ['', '*', 'W/"weak"', '"a", "b"', 'unquoted']) {
      reply.headers = { 'cache-control': 'no-store', etag };
      await assert.rejects(client.consumers.verification('consumer-1'), protocolFailure);
    }
    reply.headers = { 'cache-control': 'no-store', etag: ROW_TAG };
    assert.deepEqual((await client.consumers.verification('consumer-1'))?.consumer, complete);
    reply.body = JSON.stringify(consumer);
    await assert.rejects(client.consumers.verification('consumer-1'), protocolFailure);
    for (const status of [400, 409, 422, 503]) {
      Object.assign(reply, {
        status,
        body: JSON.stringify({ error: 'verification-secret-canary' }),
      });
      await assert.rejects(client.consumers.verification('consumer-1'), (error: Error) => {
        assert.ok(!error.message.includes('verification-secret-canary'));
        assert.ok(!JSON.stringify(error).includes('verification-secret-canary'));
        return true;
      });
    }
    // Past Edge's conditional snapshot bound the read is a definite refusal.
    Object.assign(reply, {
      status: 507,
      body: JSON.stringify({ error: 'verification-secret-canary' }),
    });
    await assert.rejects(client.consumers.verification('consumer-1'), (error: unknown) => {
      assert.ok(isNexusError(error));
      assert.equal(error.code, 'EDGE_ERROR');
      assert.deepEqual(error.details, { status: 507, kind: 'namespace_snapshot_too_large' });
      assert.ok(!JSON.stringify(error).includes('verification-secret-canary'));
      return true;
    });
    assert.ok(!JSON.stringify(logs).includes('verification-secret-canary'));
    assert.ok(!JSON.stringify(logs).includes('hidden-secret-canary'));
  });

  it('keeps opaque row tags verbatim and refuses ambiguous preconditions', async (t) => {
    const { client, reply, requests, ifMatches } = await fixture(t);
    const complete = { ...consumer, credentials: { keyauth: [{ key: 'complete-key' }] } };
    for (const tag of ['"opaque-v1"', '"!#$%&()*+,-./:;<=>?@[\\]^_`{|}~"']) {
      reply.body = JSON.stringify(complete);
      reply.headers = { 'cache-control': 'no-store', etag: tag };
      const snapshot = await client.consumers.verification('consumer-1');
      assert.equal(snapshot?.etag, tag);
      reply.body = JSON.stringify(consumer);
      await client.consumers.replace(
        'consumer-1',
        { username: 'alice', credentials: snapshot!.consumer.credentials, acl_groups: [] },
        undefined,
        snapshot!.etag,
      );
      assert.equal(ifMatches.at(-1), tag, 'the original row token is sent unchanged');
    }
    for (const tag of [
      '',
      '*',
      'W/"weak"',
      '"a", "b"',
      'unquoted',
      '""',
      '"a b"',
      '"a\nb"',
      '"a\rb"',
      '"a\tb"',
      '"é"',
      '"a"\n',
    ]) {
      const offset = requests.length;
      await assert.rejects(
        client.consumers.replace('consumer-1', { username: 'alice' }, undefined, tag),
      );
      assert.equal(requests.length, offset);
    }
    reply.body = JSON.stringify(complete);
    reply.headers = { 'cache-control': 'no-store', etag: ['"same"', '"same"'] };
    await assert.rejects(client.consumers.verification('consumer-1'), protocolFailure);
  });

  it('verifies historical JSON shapes and reserves only exact known secret markers', async (t) => {
    const { client, reply } = await fixture(t);
    reply.headers = { 'cache-control': 'no-store', etag: '"opaque-history"' };
    const credentials = {
      keyauth: [{ key: 'prefix[REDACTED]suffix', metadata: '[REDACTED]' }],
      jwt: { secret: 'j'.repeat(32), algorithm: 'legacy' },
      hmac_auth: [],
      basicauth: { password_hash: 'hmac_sha256:' + 'a'.repeat(64), future: true },
      custom: { secret: '[REDACTED]', nested: ['[REDACTED]'] },
      empty_custom: [],
      old_custom: null,
    };
    reply.body = JSON.stringify({ ...consumer, credentials });
    assert.deepEqual(
      (await client.consumers.verification('consumer-1'))?.consumer.credentials,
      credentials,
    );
    for (const [type, value] of [
      ['keyauth', [{ key: '[REDACTED]' }]],
      ['jwt', { secret: '[REDACTED]' }],
      ['hmac_auth', [{ secret: '[REDACTED]' }]],
      ['basicauth', [{ password: 'plaintext-must-not-pass' }]],
    ] as const) {
      reply.body = JSON.stringify({ ...consumer, credentials: { [type]: value } });
      await assert.rejects(client.consumers.verification('consumer-1'), protocolFailure);
    }
  });

  const confirmedAbsenceReads: [string, (client: FerrumAdminClient) => Promise<unknown>][] = [
    ['a verified consumer', (client) => client.consumers.verification('consumer-1')],
    [
      'a confirmed consumer',
      (client) => client.consumers.get('consumer-1', { confirmedAbsence: true }),
    ],
  ];

  for (const [name, read] of confirmedAbsenceReads) {
    it(`reads ${name} as absent only from the Edge not-found answer`, async (t) => {
      const { client, reply, requests, logs } = await fixture(t);
      for (const body of [
        '',
        ' ',
        '<html>private-canary</html>',
        '{',
        'null',
        '[]',
        '{}',
        '"Consumer not found"',
        JSON.stringify({ error: 'Not found' }),
        JSON.stringify({ error: 'consumer not found' }),
        JSON.stringify({ error: 'Proxy not found' }),
        JSON.stringify({ detail: 'Consumer not found' }),
        JSON.stringify({
          message: 'Route GET:/consumers/consumer-1 not found',
          error: 'Not Found',
          statusCode: 404,
        }),
      ]) {
        Object.assign(reply, { status: 404, body });
        const before = requests.length;
        await assert.rejects(read(client), (error: unknown) => {
          assert.ok(protocolFailure(error) && isNexusError(error));
          assert.equal((error.details as { reason: string }).reason, 'unconfirmed_absence');
          return true;
        });
        assert.equal(requests.length, before + 1, 'no automatic retry');
      }
      assert.ok(!JSON.stringify(logs).includes('private-canary'));

      // The `error` value is the acknowledgement; a field Edge adds beside it
      // does not make a genuine absence unconfirmed.
      for (const body of [
        JSON.stringify({ error: 'Consumer not found' }),
        JSON.stringify({ error: 'Consumer not found', code: 'not_found' }),
      ]) {
        Object.assign(reply, { status: 404, body });
        assert.equal(await read(client), null);
      }
    });
  }

  // Each cleanup that counts a `404` as already done, with the `error` Edge's
  // admin handler answers that route with when the resource is missing.
  const confirmedAbsences: [string, string, (client: FerrumAdminClient) => Promise<unknown>][] = [
    ['proxy delete', 'Proxy not found', (client) => client.proxies.delete('proxy-1')],
    [
      'plugin config delete',
      'Plugin config not found',
      (client) => client.pluginConfigs.delete('plugin-1', undefined, []),
    ],
    ['API spec delete', 'API spec not found', (client) => client.apiSpecs.delete('spec-1')],
    [
      'confirmed proxy read',
      'Proxy not found',
      (client) => client.proxies.get('proxy-1', { confirmedAbsence: true }),
    ],
    [
      'confirmed plugin config read',
      'Plugin config not found',
      (client) => client.pluginConfigs.get('plugin-1', { confirmedAbsence: true }),
    ],
  ];

  it('sends expected_proxy_ids on plugin config replace and delete', async (t) => {
    const { client, reply, requests } = await fixture(t);
    reply.body = JSON.stringify(plugin);
    await client.pluginConfigs.replace(
      'plugin-1',
      {
        plugin_name: plugin.plugin_name,
        scope: 'proxy',
        proxy_id: 'proxy-1',
        enabled: plugin.enabled,
        config: plugin.config,
      },
      undefined,
      ['proxy-1'],
    );
    reply.status = 204;
    reply.body = '';
    await client.pluginConfigs.delete('plugin-1', undefined, []);
    assert.ok(
      requests.includes('PUT /plugins/config/plugin-1?expected_proxy_ids=proxy-1'),
      requests.join(' | '),
    );
    assert.ok(
      requests.includes('DELETE /plugins/config/plugin-1?expected_proxy_ids='),
      requests.join(' | '),
    );
  });

  for (const [name, expected, settle] of confirmedAbsences) {
    it(`counts a ${name} as absent only from the Edge not-found answer`, async (t) => {
      const { client, reply, requests, logs } = await fixture(t);
      for (const body of [
        '',
        ' ',
        '<html>private-canary</html>',
        '{',
        'null',
        '[]',
        '{}',
        JSON.stringify(expected),
        // Edge's own answer for a route it does not have.
        JSON.stringify({ error: 'Not Found' }),
        JSON.stringify({ error: expected.toLowerCase() }),
        JSON.stringify({ error: 'Consumer not found' }),
        JSON.stringify({ detail: expected }),
        JSON.stringify({
          message: 'Route DELETE:/proxies/proxy-1 not found',
          error: 'Not Found',
          statusCode: 404,
        }),
      ]) {
        Object.assign(reply, { status: 404, body });
        const before = requests.length;
        await assert.rejects(settle(client), (error: unknown) => {
          assert.ok(protocolFailure(error) && isNexusError(error));
          assert.equal((error.details as { reason: string }).reason, 'unconfirmed_absence');
          return true;
        });
        assert.equal(requests.length, before + 1, 'no automatic retry');
      }
      assert.ok(!JSON.stringify(logs).includes('private-canary'));

      for (const body of [
        JSON.stringify({ error: expected }),
        JSON.stringify({ error: expected, code: 'not_found' }),
      ]) {
        Object.assign(reply, { status: 404, body });
        assert.equal((await settle(client)) ?? null, null);
      }
    });
  }

  const resourceReads: [string, (client: FerrumAdminClient) => Promise<unknown>, unknown][] = [
    ['consumer', (client) => client.consumers.get('consumer-1'), consumer],
    ['proxy', (client) => client.proxies.get('proxy-1'), proxy],
    ['plugin', (client) => client.pluginConfigs.get('plugin-1'), plugin],
  ];

  for (const [name, read, valid] of resourceReads) {
    it(`${name}: only a 404 means absent; valid resources survive intact`, async (t) => {
      const { client, reply, requests, logs } = await fixture(t);
      for (const status of [201, 202, 204, 205, 206, 301, 302, 303, 304, 307, 308]) {
        for (const body of ['', JSON.stringify(valid)]) {
          Object.assign(reply, { status, body });
          const before = requests.length;
          await assert.rejects(() => read(client), protocolFailure);
          assert.equal(requests.length, before + 1, 'no redirect follow or automatic retry');
        }
      }
      for (const body of ['', ' ', '<html>private-canary</html>', '{', 'null', '[]', '{}', '42']) {
        Object.assign(reply, { status: 200, body });
        await assert.rejects(() => read(client), protocolFailure);
      }
      for (const body of ['', '<html>missing</html>', '{"error":"not found"}']) {
        Object.assign(reply, { status: 404, body });
        assert.equal(await read(client), null);
      }
      Object.assign(reply, { status: 200, body: JSON.stringify(valid) });
      assert.deepEqual(await read(client), valid);
      assert.ok(!requests.some((entry) => entry.includes('/redirect-target')));
      assert.ok(!JSON.stringify(logs).includes('private-canary'));
    });
  }

  it('requires complete proxy associations while preserving non-HTTP fields', async (t) => {
    const { client, reply } = await fixture(t);
    for (const plugins of [
      undefined,
      null,
      {},
      'not-an-array',
      [null],
      ['plugin-1'],
      [{}],
      [{ plugin_config_id: null }],
      [{ plugin_config_id: 1 }],
      [{ plugin_config_id: '' }],
      [{ plugin_config_id: 'plugin-1' }, {}],
    ]) {
      const incomplete = { ...proxy, plugins };
      reply.body = JSON.stringify(incomplete);
      await assert.rejects(() => client.proxies.get(proxy.id), protocolFailure);
      reply.body = JSON.stringify({
        data: [incomplete],
        pagination: { offset: 0, limit: 100, total: 1 },
      });
      await assert.rejects(() => client.proxies.list(), protocolFailure);
    }

    for (const plugins of [[], [{ plugin_config_id: 'plugin-1' }]]) {
      const streamProxy = {
        ...proxy,
        listen_path: null,
        backend_scheme: 'tcp',
        backend_host: 'stream.internal',
        backend_port: 9000,
        listen_port: 9001,
        plugins,
        operator_extension: { preserve: true },
      };
      reply.body = JSON.stringify(streamProxy);
      assert.deepEqual(await client.proxies.get(proxy.id), streamProxy);
    }
  });

  it('refuses malformed consumer fields rather than inferring missing credentials', async (t) => {
    const { client, reply } = await fixture(t);
    for (const overrides of [
      { id: null },
      { id: 'another-consumer' },
      { namespace: 1 },
      { namespace: 'another-namespace' },
      { username: null },
      { credentials: null },
      { credentials: [] },
      { credentials: { keyauth: 'not-an-array' } },
      { credentials: { keyauth: [null] } },
      { credentials: { keyauth: [{}] } },
      { acl_groups: null },
      { acl_groups: [1] },
    ]) {
      reply.body = JSON.stringify({ ...consumer, ...overrides });
      await assert.rejects(() => client.consumers.get('consumer-1'), protocolFailure);
    }
  });

  it('requires valid pages before nullable scans can conclude absence', async (t) => {
    const { client, reply } = await fixture(t);
    const scans = [
      () => client.pluginConfigs.listByProxy('missing'),
      () => client.apiSpecs.findByProxy('missing'),
      () => client.listNamespaces(),
    ];
    for (const scan of scans) {
      for (const body of ['null', '{}', '[]', '{"data":[]}', '{"items":[]}']) {
        reply.body = body;
        await assert.rejects(scan, protocolFailure);
      }
    }
    reply.body = JSON.stringify({ data: [], pagination: { offset: 0, limit: 1000, total: 0 } });
    assert.deepEqual(await client.pluginConfigs.listByProxy('missing'), []);
    assert.deepEqual(await client.listNamespaces(), []);
    reply.body = JSON.stringify({ items: [], offset: 0, limit: 1, total: 0 });
    assert.equal(await client.apiSpecs.findByProxy('missing'), null);
    reply.body = JSON.stringify({ items: [{}], offset: 0, limit: 1, total: 1 });
    await assert.rejects(() => client.apiSpecs.findByProxy('missing'), protocolFailure);
    const spec = { id: 'spec-1', proxy_id: 'proxy-1' };
    reply.body = JSON.stringify({ items: [spec], offset: 0, limit: 1, total: 1 });
    assert.deepEqual(await client.apiSpecs.findByProxy('proxy-1'), spec);
  });

  it('refuses a plugin-config listing the page cap cut short (#335)', async (t) => {
    const { client, reply, requests } = await fixture(t);
    // Every page full and a total no scan reaches: the walk stops at its page
    // cap with configs unread, which must not be reported as the whole list.
    const page = Array.from({ length: 1000 }, (_, index) => ({
      ...plugin,
      id: `plugin-${index}`,
      proxy_id: 'proxy-1',
    }));
    // Each page echoes the offset it was asked for, as Edge does; the client
    // refuses a page that answers a different one.
    let total = 1_000_000;
    reply.respond = (url) =>
      JSON.stringify({
        data: page,
        pagination: { offset: Number(url.searchParams.get('offset')), limit: 1000, total },
      });
    const before = requests.length;
    await assert.rejects(
      () => client.pluginConfigs.listByProxy('proxy-1'),
      (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'EDGE_ERROR');
        assert.match(error.message, COULD_NOT_SCAN_ALL);
        return true;
      },
    );
    assert.equal(requests.length - before, 50, 'the scan read up to its page cap');

    // The same page closing out the total is a complete answer.
    total = 1000;
    const attached = await client.pluginConfigs.listByProxy('proxy-1');
    assert.equal(attached.length, 1000);
    assert.equal(attached[0]?.id, 'plugin-0');
    assert.equal(attached.at(-1)?.id, 'plugin-999');
  });

  it('refuses off-filter plugin-config rows when querying by proxy_id', async (t) => {
    const { client, reply } = await fixture(t);
    for (const offFilter of [
      { ...plugin, id: 'plugin-other', proxy_id: 'another-proxy' },
      { ...plugin, id: 'plugin-global', scope: 'global', proxy_id: null },
    ]) {
      reply.body = JSON.stringify({
        data: [{ ...plugin, id: 'plugin-match', proxy_id: 'proxy-1' }, offFilter],
        pagination: { offset: 0, limit: 1000, total: 2 },
      });
      await assert.rejects(
        () => client.pluginConfigs.listByProxy('proxy-1'),
        (error: unknown) => {
          assert.ok(protocolFailure(error));
          assert.equal(
            (error as { details?: { reason?: string } }).details?.reason,
            'page_mismatch',
          );
          return true;
        },
      );
    }
  });

  it('pages one proxy’s configs through the gateway’s proxy_id filter', async (t) => {
    const { client, reply, requests } = await fixture(t);
    // Edge filters on `proxy_id` and totals the filtered set, so the
    // walk pages that set — 2,500 configs, three pages — not the namespace.
    const filtered = Array.from({ length: 2500 }, (_, index) => ({
      ...plugin,
      id: `plugin-${index}`,
      proxy_id: 'proxy/1 &x',
    }));
    reply.respond = (url) => {
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return JSON.stringify({
        data: filtered.slice(offset, offset + limit),
        pagination: { offset, limit, total: filtered.length },
      });
    };
    const before = requests.length;
    const attached = await client.pluginConfigs.listByProxy('proxy/1 &x');
    assert.equal(attached.length, 2500);
    assert.deepEqual(
      attached.map((config) => config.id),
      filtered.map((config) => config.id),
    );

    const sent = requests.slice(before).map((line) => {
      const url = new URL(line.slice(line.indexOf(' ') + 1), 'http://edge.test');
      assert.equal(url.pathname, '/plugins/config');
      return Object.fromEntries(url.searchParams);
    });
    assert.deepEqual(sent, [
      { proxy_id: 'proxy/1 &x', limit: '1000', offset: '0' },
      { proxy_id: 'proxy/1 &x', limit: '1000', offset: '1000' },
      { proxy_id: 'proxy/1 &x', limit: '1000', offset: '2000' },
    ]);
  });

  it('accepts 204 deletes and requires bodies for credential-index deletes', async (t) => {
    const { client, reply, requests } = await fixture(t);
    const deletes = [
      () => client.consumers.delete('consumer-1'),
      () => client.consumers.deleteCredentialType('consumer-1', 'keyauth'),
      () => client.proxies.delete('proxy-1'),
      () => client.pluginConfigs.delete('plugin-1', undefined, []),
      () => client.apiSpecs.delete('spec-1'),
    ];
    for (const remove of deletes) {
      Object.assign(reply, { status: 204, body: '' });
      await remove();
      for (const status of [200, 202, 302, 307]) {
        reply.status = status;
        const before = requests.length;
        await assert.rejects(remove, protocolFailure);
        assert.equal(requests.length, before + 1, 'an uncertain write is never replayed');
      }
    }
    Object.assign(reply, { status: 204, body: '' });
    await assert.rejects(
      () => client.consumers.deleteCredentialAt('consumer-1', 'keyauth', 0, undefined, '"tag-1"'),
      protocolFailure,
    );
    Object.assign(reply, { status: 200, body: JSON.stringify(consumer) });
    assert.deepEqual(
      await client.consumers.deleteCredentialAt('consumer-1', 'keyauth', 0, undefined, '"tag-1"'),
      consumer,
    );
    // Already gone is a completed delete, but only on Edge's own answer.
    for (const [remove, error] of [
      [() => client.proxies.delete('proxy-1'), 'Proxy not found'],
      [() => client.pluginConfigs.delete('plugin-1', undefined, []), 'Plugin config not found'],
      [() => client.apiSpecs.delete('spec-1'), 'API spec not found'],
    ] as const) {
      Object.assign(reply, { status: 404, body: JSON.stringify({ error }) });
      await remove();
    }
    Object.assign(reply, { status: 404, body: '' });
    await assert.rejects(
      () => client.consumers.delete('consumer-1'),
      (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'EDGE_ERROR');
        return true;
      },
    );
  });

  it('requires write acknowledgements and never replays uncertain writes', async (t) => {
    const { client, reply, requests } = await fixture(t);
    for (const [status, write] of [
      [201, () => client.consumers.create({ username: 'alice' })],
      [
        200,
        () => client.consumers.replace('consumer-1', { username: 'alice' }, undefined, ROW_TAG),
      ],
      [200, () => client.consumers.addCredential('consumer-1', 'keyauth', { key: 'test-key' })],
    ] as const) {
      for (const body of ['', 'null', '{', '<html>private-canary</html>', '{}']) {
        Object.assign(reply, { status, body });
        const before = requests.length;
        await assert.rejects(write, protocolFailure);
        assert.equal(requests.length, before + 1);
      }
      reply.body = JSON.stringify(consumer);
      assert.deepEqual(await write(), consumer);
    }
  });

  it('keeps liveness, optional version, health and namespace exceptions explicit', async (t) => {
    const { client, reply, requests } = await fixture(t);
    assert.equal(await client.live(), true, 'an empty 200 liveness acknowledgement is valid');
    reply.body = '{"status":"ok"}';
    assert.equal(await client.live(), true);
    Object.assign(reply, { status: 404, body: '' });
    assert.equal(await client.live(), false);
    assert.equal(await client.version(), null);
    reply.status = 405;
    assert.equal(await client.version(), null);
    // Edge v0.9.17 answers an unknown global path 403 to a token with an `ns` claim.
    Object.assign(reply, { status: 403, body: '{"error":"global route denied"}' });
    assert.equal(await client.version(), null);
    Object.assign(reply, { status: 200, body: 'null' });
    await assert.rejects(() => client.version(), protocolFailure);
    reply.body = '{"version":"1.0.0"}';
    assert.equal(await client.version(), '1.0.0');
    Object.assign(reply, { status: 503, body: '{"status":"draining","ready":false}' });
    assert.equal((await client.health()).ready, false);
    reply.body = '{"error":"private-canary"}';
    await assert.rejects(() => client.health(), protocolFailure);
    Object.assign(reply, { status: 302, body: '' });
    await assert.rejects(() => client.live(), protocolFailure);
    await assert.rejects(() => client.version(), protocolFailure);
    const before = requests.length;
    await client.ensureNamespace();
    assert.equal(requests.length, before + 1, 'failed namespace reads must not cause a create');
  });

  it('never replays a write whose socket closes after the request arrives', async (t) => {
    const { client, reply, requests } = await fixture(t);
    reply.disconnect = true;
    for (const write of [
      () => client.consumers.create({ username: 'alice' }),
      () => client.consumers.replace('consumer-1', { username: 'alice' }, undefined, ROW_TAG),
      () => client.consumers.delete('consumer-1'),
    ]) {
      const before = requests.length;
      await assert.rejects(write, (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'EDGE_UNAVAILABLE');
        return true;
      });
      assert.equal(requests.length, before + 1);
    }
  });

  it('reports malformed telemetry as unavailable', async (t) => {
    const { client, reply } = await fixture(t);
    reply.body = '{}';
    assert.equal((await client.metrics.backendState('proxy-1')).available, false);
  });

  it('rejects invalid UTF-8 credentials without exposure or replay', async (t) => {
    const { client, reply, requests, logs } = await fixture(t);
    const prefix = JSON.stringify(consumer).replace('[REDACTED]', 'private-canary');
    const position = prefix.indexOf('private-canary') + 'private-canary'.length;
    reply.body = Buffer.concat([
      Buffer.from(prefix.slice(0, position)),
      Buffer.from([0xff]),
      Buffer.from(prefix.slice(position)),
    ]);
    for (const operation of [
      () => client.consumers.get('consumer-1'),
      () => client.consumers.addCredential('consumer-1', 'keyauth', { key: 'request-canary' }),
    ]) {
      const before = requests.length;
      await assert.rejects(operation, (error: unknown) => {
        protocolFailure(error);
        assert.ok(isNexusError(error));
        assert.deepEqual(error.details, {
          status: 200,
          kind: 'protocol_error',
          reason: 'invalid_utf8',
        });
        assert.equal(error.cause, undefined, 'decoder exceptions must not escape');
        assert.ok(!JSON.stringify(error.toBody()).includes('canary'));
        return true;
      });
      assert.equal(requests.length, before + 1, 'no automatic replay after a bad acknowledgement');
    }
    assert.ok(!JSON.stringify(logs).includes('canary'));
  });

  it('preserves UTF-8 and JSON escapes, safe absence and text metrics compatibility', async (t) => {
    const { client, reply } = await fixture(t);
    const valid = { ...consumer, username: 'alice-\u00e9-\ud83d\udd11-\ufffd' };
    reply.body = Buffer.from(JSON.stringify(valid));
    assert.deepEqual(await client.consumers.get('consumer-1'), valid);
    reply.body = JSON.stringify(consumer).replace('alice', 'alice-\\ud800');
    assert.equal((await client.consumers.get('consumer-1'))?.username, 'alice-\ud800');

    reply.body = Buffer.from([0xff]);
    reply.status = 404;
    assert.equal(await client.consumers.get('consumer-1'), null);
    assert.equal(await client.live(), false);
    // Not Edge's own `Plugin config not found`, so not a completed delete.
    await assert.rejects(
      () => client.pluginConfigs.delete('plugin-1', undefined, []),
      protocolFailure,
    );
    reply.status = 405;
    assert.equal(await client.version(), null);

    reply.status = 200;
    reply.body = Buffer.concat([
      Buffer.from('# comment '),
      Buffer.from([0xff]),
      Buffer.from('\nferrum_requests_total{proxy_id="proxy-1",method="GET",status_code="200"} 3\n'),
    ]);
    const metrics = await client.metrics.scrapeProxy('proxy-1');
    assert.equal(metrics.available, true);
    assert.equal(metrics.requests.total, 3);

    reply.status = 503;
    reply.body = Buffer.concat([
      Buffer.from('{"status":"draining'),
      Buffer.from([0xff]),
      Buffer.from('","ready":false}'),
    ]);
    await assert.rejects(() => client.health(), protocolFailure);
  });

  it('bounds JSON buffering and emits only sanitized protocol diagnostics', async (t) => {
    const { client, reply, logs } = await fixture(t);
    reply.body = 'private-canary'.padEnd(ADMIN_RESPONSE_MAX_BYTES + 1, 'x');
    await assert.rejects(
      () => client.consumers.get('consumer-1'),
      (error: unknown) => {
        protocolFailure(error);
        assert.ok(isNexusError(error));
        assert.equal((error.details as { reason: string }).reason, 'response_too_large');
        assert.ok(!JSON.stringify(error.toBody()).includes('private-canary'));
        return true;
      },
    );
    assert.ok(!JSON.stringify(logs).includes('private-canary'));
  });
});

describe('released deployment authority over HTTP sockets', () => {
  function fixtureSnapshot(version: 'v1' | 'v2'): EdgeDeploymentSnapshot {
    const value = JSON.parse(
      readFileSync(
        new URL(
          `../../../contracts/ferrum-contracts/fixtures/admin-deployment-snapshot/${version}/valid/empty-sql.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    ) as EdgeDeploymentSnapshot;
    value.namespace = 'nexus';
    value.proxies = [{ ...proxy } as EdgeDeploymentSnapshot['proxies'][number]];
    value.evidence.resources = [value.proxies, [], [], [], [], [], null, 0];
    return value;
  }

  function original(): EdgeDeploymentSnapshot {
    return fixtureSnapshot('v2');
  }

  const tooLarge = {
    error: 'Namespace snapshot representation exceeds the 64 MiB conditional authority limit',
    live: 'unconfirmed',
    recovery_cleanup_authorized: false,
  };

  function tooLargeRefusal(error: unknown): boolean {
    assert.ok(isNexusError(error));
    assert.equal(error.code, 'CONFLICT');
    assert.deepEqual(error.details, { status: 507, kind: 'namespace_snapshot_too_large' });
    return true;
  }

  it('retains original evidence and sends one strong token with the exact DELETE query', async (t) => {
    const { client, reply, requests, ifMatches } = await fixture(t);
    const snapshot = original();
    snapshot.evidence.private_canary = { historical_credentials: ['secret-complete-original'] };
    reply.body = JSON.stringify(snapshot);
    reply.headers = { 'cache-control': 'no-store', etag: snapshot.namespace_etag };
    const captured = await client.deployments.snapshot();
    assert.deepEqual(captured, snapshot);
    reply.policyForDeployment = true;
    reply.body = JSON.stringify({
      profile: 'deployment-v1',
      id: 'proxy-1',
      durable: 'committed',
      live: 'applied',
      recovery_cleanup_authorized: true,
      future_owner_metadata: true,
    });
    reply.headers = { 'x-ferrum-config-cursor': '7:12' };
    await client.deployments.remove('proxy-1', captured);
    assert.deepEqual(requests, [
      'GET /deployment-snapshot',
      'GET /backend-egress-policy',
      'DELETE /proxies/proxy-1?conditional=true&cleanup_orphaned_upstream=false',
    ]);
    assert.deepEqual(ifMatches, [undefined, undefined, snapshot.namespace_etag]);
    assert.deepEqual(captured, snapshot, 'the original authority was not rewritten');
  });

  it('refuses mismatched, cached or incomplete snapshot authority without a mutation', async (t) => {
    const { client, reply, requests, logs } = await fixture(t);
    const snapshot = original();
    reply.body = JSON.stringify(snapshot);
    const headersToRefuse: Record<string, string>[] = [
      { 'cache-control': 'no-store', etag: ROW_TAG },
      { 'cache-control': 'no-store', etag: snapshot.namespace_etag, age: '1' },
    ];
    for (const headers of headersToRefuse) {
      reply.headers = headers;
      await assert.rejects(client.deployments.snapshot(), protocolFailure);
    }
    reply.headers = { 'cache-control': 'no-store', etag: snapshot.namespace_etag };
    reply.body = JSON.stringify({ ...snapshot, evidence: { secret: 'private-canary' } });
    await assert.rejects(client.deployments.snapshot(), CANNOT_ESTABLISH_ORIGINAL_AUTHORITY);
    assert.ok(requests.every((request) => request.startsWith('GET ')));
    assert.ok(!JSON.stringify(logs).includes('private-canary'));
  });

  for (const status of [200, 202, 204, 400, 409, 412, 501, 503]) {
    it(`${status}: never authorizes cleanup from an incomplete or refused acknowledgement`, async (t) => {
      const { client, reply, requests, logs } = await fixture(t);
      reply.policyForDeployment = true;
      reply.status = status;
      reply.body = JSON.stringify({
        error: 'private-canary',
        durable: status === 200 ? 'committed' : 'unknown',
        live: status === 200 ? 'not_applicable' : 'unconfirmed',
        recovery_cleanup_authorized: false,
      });
      await assert.rejects(client.deployments.remove('proxy-1', original()));
      assert.equal(requests.filter((request) => request.startsWith('DELETE ')).length, 1);
      assert.equal(requests.filter((request) => request === 'GET /deployment-snapshot').length, 0);
      assert.ok(!JSON.stringify(logs).includes('private-canary'));
    });
  }

  it('507: refuses a namespace past the snapshot bound as definite, without a retry', async (t) => {
    const { client, reply, requests } = await fixture(t);
    reply.policyForDeployment = true;
    reply.status = 507;
    for (const durable of ['not_started', 'not_committed']) {
      reply.body = JSON.stringify({ ...tooLarge, durable });
      await assert.rejects(client.deployments.remove('proxy-1', original()), tooLargeRefusal);
    }
    // A 507 that does not prove nothing was committed stays uncertain.
    reply.body = JSON.stringify({ ...tooLarge, durable: 'unknown' });
    await assert.rejects(client.deployments.remove('proxy-1', original()), (error: unknown) => {
      assert.ok(isNexusError(error));
      assert.equal(
        (error.details as { kind?: string }).kind,
        'deployment_acknowledgement_uncertain',
      );
      return true;
    });
    assert.equal(requests.filter((request) => request.startsWith('DELETE ')).length, 3);
    assert.equal(requests.filter((request) => request === 'GET /deployment-snapshot').length, 0);

    // The snapshot read itself issues no authority past the bound.
    reply.policyForDeployment = false;
    reply.body = JSON.stringify({ ...tooLarge, durable: 'not_started' });
    await assert.rejects(client.deployments.snapshot(), tooLargeRefusal);
  });

  it('503: tells a definite non-commit from an uncertain commit, without a retry', async (t) => {
    const { client, reply, requests } = await fixture(t);
    // Edge v0.9.14's store-failure body: the rolled-back transaction committed nothing.
    const storeFailure = JSON.parse(
      readFileSync(
        new URL(
          '../../../contracts/ferrum-contracts/fixtures/admin-deployment-mutation-acknowledgement/valid/store-failure-not-committed.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    reply.policyForDeployment = true;
    reply.status = 503;
    for (const durable of ['not_committed', 'not_started']) {
      reply.body = JSON.stringify({ ...storeFailure, durable });
      await assert.rejects(client.deployments.remove('proxy-1', original()), (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'EDGE_ERROR');
        assert.deepEqual(error.details, { status: 503, kind: 'deployment_not_committed' });
        return true;
      });
    }
    // Only a failed commit or its acknowledgement is uncertain, as is any body
    // that is not an acknowledgement at all.
    for (const body of [
      { ...storeFailure, durable: 'unknown' },
      { ...storeFailure, recovery_cleanup_authorized: true },
      { error: 'Service Unavailable' },
    ]) {
      reply.body = JSON.stringify(body);
      await assert.rejects(client.deployments.remove('proxy-1', original()), (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.deepEqual(error.details, {
          status: 503,
          kind: 'deployment_acknowledgement_uncertain',
        });
        return true;
      });
    }
    // Neither outcome authorizes a replay or fresh authority.
    assert.equal(requests.filter((request) => request.startsWith('DELETE ')).length, 5);
    assert.equal(requests.filter((request) => request === 'GET /deployment-snapshot').length, 0);
  });

  it('refuses authority that is not a v2 deployment snapshot before sending any request', async (t) => {
    const { client, reply, requests } = await fixture(t);
    reply.policyForDeployment = true;
    const legacy = fixtureSnapshot('v1');
    // A v2 envelope whose evidence is incomplete is refused the same way.
    const incomplete = fixtureSnapshot('v2');
    (incomplete.evidence as unknown as Record<string, unknown>).resources = 'not evidence';
    for (const attempt of [
      () => client.deployments.prepare('remove', 'proxy-1', legacy),
      () => client.deployments.remove('proxy-1', legacy),
      () => client.deployments.prepare('remove', 'proxy-1', incomplete),
      () => client.deployments.remove('proxy-1', incomplete),
    ]) {
      await assert.rejects(attempt(), (error: unknown) => {
        assert.ok(isNexusError(error));
        assert.equal(error.code, 'CONFLICT');
        assert.deepEqual(error.details, { kind: 'deployment_authority_invalid' });
        return true;
      });
    }
    assert.deepEqual(requests, []);

    // A v1 body from an Edge v0.9.12 gateway is not current authority either.
    reply.policyForDeployment = false;
    reply.body = JSON.stringify(legacy);
    reply.headers = { 'cache-control': 'no-store', etag: legacy.namespace_etag };
    await assert.rejects(client.deployments.snapshot(), protocolFailure);
  });

  it('does not retry a deployment write whose connection loses the acknowledgement', async (t) => {
    const { client, reply, requests } = await fixture(t);
    reply.policyForDeployment = true;
    reply.disconnect = true;
    await assert.rejects(client.deployments.remove('proxy-1', original()));
    assert.equal(requests.filter((request) => request.startsWith('DELETE ')).length, 1);
    assert.ok(!requests.includes('GET /deployment-snapshot'));
  });

  it('uses the spec target and original deployment authority for ordinary-document PUT', async (t) => {
    const { client, reply, requests, ifMatches } = await fixture(t);
    const snapshot = original();
    const stored = gzipSync(Buffer.from('{"openapi":"3.1.0","paths":{}}'));
    snapshot.proxies[0]!.api_spec_id = 'spec-1';
    snapshot.api_specs = [
      {
        id: 'spec-1',
        proxy_id: 'proxy-1',
        spec_content: {
          sha256: createHash('sha256').update(stored).digest('hex'),
          len: stored.length,
        },
        external_ref_snapshot: null,
      },
    ];
    snapshot.api_spec_contents = [
      {
        id: 'spec-1',
        spec_content_base64: stored.toString('base64'),
        external_ref_snapshot_base64: null,
      },
    ];
    snapshot.evidence.resources = [snapshot.proxies, [], [], [], [], snapshot.api_specs, null, 0];
    reply.policyForDeployment = true;
    reply.headers = { 'x-ferrum-config-cursor': '7:13' };
    reply.body = JSON.stringify({
      profile: 'deployment-v1',
      id: 'spec-1',
      durable: 'committed',
      live: 'applied',
      recovery_cleanup_authorized: true,
    });
    await client.deployments.replace('spec-1', { openapi: '3.1.0', paths: {} }, snapshot);
    assert.deepEqual(requests, [
      'GET /backend-egress-policy',
      'PUT /api-specs/spec-1?conditional=true',
    ]);
    assert.deepEqual(ifMatches, [undefined, snapshot.namespace_etag]);
    reply.body = JSON.stringify({
      profile: 'deployment-v1',
      id: 'proxy-1',
      durable: 'committed',
      live: 'applied',
      recovery_cleanup_authorized: true,
    });
    await assert.rejects(
      client.deployments.replace('spec-1', { openapi: '3.1.0', paths: {} }, snapshot),
      APPLICATION_UNCONFIRMED,
    );
    const offset = requests.length;
    await assert.rejects(client.deployments.replace('another-spec', {}, snapshot));
    assert.equal(requests.length, offset, 'a mismatched original target sends no HTTP');
  });
});
