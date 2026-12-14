import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { EdgePluginConfig, EdgeProxy } from '../ferrum-admin/types.js';
import { isNexusError } from '../lib/errors.js';
import {
  assertRoutesSubmittable,
  handOwnedPlugins,
  hasOperationReferenceCycle,
  rewriteSpecServers,
  routeSkeleton,
  routesSpecDocument,
  submittableProxyBody,
  REFERENCE_CYCLE_STEP_BUDGET,
  ROUTES_VALIDATE_EXTENSION,
} from './spec-document.js';

const PATH_INVOICES_REF = /The path '\/invoices' is a \$ref/;
const REF_GATEWAY_WOULD_RESOLVE = /is a \$ref the gateway would resolve outside/;

/** A minimal document with one path, as a provider would upload it. */
function document(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: { title: 'Billing API', version: '2.4.0' },
    servers: [{ url: 'https://billing.example.com:8443/v2' }],
    paths: { '/invoices': { get: { responses: { '200': { description: 'OK' } } } } },
    ...extra,
  };
}

describe('rewriteSpecServers for catalog documents', () => {
  it('rewrites structural servers below x-prefixed registry entry names', () => {
    const upstream = { url: 'https://origin.example.test/private' };
    const rewritten = rewriteSpecServers(
      document({
        components: {
          pathItems: {
            'x-private': { servers: [upstream], get: { servers: [upstream] } },
          },
          callbacks: { 'x-notify': { '/event': { servers: [upstream] } } },
          links: { 'x-next': { server: upstream } },
          responses: {
            'x-success': { links: { 'x-next': { server: upstream } } },
          },
        },
      }),
      'https://gateway.example.test/nexus/billing',
      'catalog',
    );

    assert.ok(!JSON.stringify(rewritten).includes('origin.example.test'));
  });
});

/** Assert that `fn` throws `SPEC_INVALID`, returning the error for inspection. */
function expectSpecInvalid(fn: () => unknown): { message: string; details: unknown } {
  try {
    fn();
  } catch (error) {
    assert.ok(isNexusError(error), `expected a NexusError, got ${String(error)}`);
    assert.equal(error.code, 'SPEC_INVALID');
    assert.equal(error.statusCode, 400);
    return { message: error.message, details: error.details };
  }
  throw new assert.AssertionError({ message: 'expected the call to throw SPEC_INVALID' });
}

/** A plugin config as `GET /plugins/config` returns it. */
function config(overrides: Partial<EdgePluginConfig> = {}): EdgePluginConfig {
  return {
    id: 'cfg-1',
    namespace: 'nexus',
    plugin_name: 'key_auth',
    config: {},
    scope: 'proxy',
    proxy_id: 'proxy-1',
    enabled: true,
    ...overrides,
  };
}

describe('routesSpecDocument', () => {
  it('normalizes the server base while keeping the listen path and backend explicit', () => {
    // Edge adds the listen prefix itself. A server base containing that prefix
    // would mount every declared operation beneath it twice.
    const submitted = routesSpecDocument(document(), {
      proxy: {
        id: 'proxy-1',
        listen_path: '/nexus/billing',
        backend_host: 'billing.example.com',
        backend_path: '/v2',
        upstream_id: 'operator-pool',
      },
    });

    assert.deepEqual(submitted.servers, [{ url: '/' }]);
    assert.deepEqual(submitted['x-ferrum-proxy'], {
      id: 'proxy-1',
      listen_path: '/nexus/billing',
      backend_host: 'billing.example.com',
      backend_path: '/v2',
      upstream_id: 'operator-pool',
    });
  });

  it('stamps the routes-only validate extension', () => {
    const submitted = routesSpecDocument(document(), {
      proxy: { id: 'proxy-1' },
    });

    assert.deepEqual(submitted['x-ferrum-validate'], {
      mode: 'block',
      request: { enabled: false },
      response: { enabled: false },
      fail_on_unknown_operation: true,
    });
  });

  it('hands the extension a copy, so one document cannot mutate the next', () => {
    const submitted = routesSpecDocument(document(), {
      proxy: { id: 'proxy-1' },
    });
    (submitted['x-ferrum-validate'] as Record<string, unknown>).fail_on_unknown_operation = false;

    assert.equal(ROUTES_VALIDATE_EXTENSION.fail_on_unknown_operation, true);
  });

  it('carries the proxy body through as x-ferrum-proxy', () => {
    const proxy = { id: 'proxy-1', listen_path: '/nexus/billing', backend_port: 8443 };

    const submitted = routesSpecDocument(document(), { proxy });

    assert.deepEqual(submitted['x-ferrum-proxy'], proxy);
  });

  it('strips every x-ferrum extension the provider wrote themselves', () => {
    // A document is input, not configuration. `x-ferrum-proxy` would repoint
    // the backend, `x-ferrum-upstream` would introduce a load-balancer group,
    // and `x-ferrum-consumers` is refused by Edge outright — which would fail
    // the upload for a reason no provider could act on.
    const submitted = routesSpecDocument(
      document({
        'x-ferrum-proxy': { id: 'attacker', backend_host: 'evil.example.com' },
        'x-ferrum-upstream': { name: 'attacker-pool' },
        'x-ferrum-consumers': [{ username: 'attacker' }],
        'x-ferrum-validate': { fail_on_unknown_operation: false },
        'x-ferrum-external-refs': true,
      }),
      { proxy: { id: 'proxy-1' } },
    );

    assert.equal(submitted['x-ferrum-upstream'], undefined);
    assert.equal(submitted['x-ferrum-consumers'], undefined);
    assert.equal(submitted['x-ferrum-external-refs'], undefined);
    assert.deepEqual(submitted['x-ferrum-proxy'], { id: 'proxy-1' });
    assert.equal(
      (submitted['x-ferrum-validate'] as Record<string, unknown>).fail_on_unknown_operation,
      true,
    );
  });

  it('leaves every other key of the provider document alone', () => {
    const source = document({
      components: { schemas: { Invoice: { type: 'object' } } },
      'x-internal-team': 'billing',
      tags: [{ name: 'invoices' }],
    });

    const submitted = routesSpecDocument(source, {
      proxy: { id: 'proxy-1' },
    });

    assert.deepEqual(submitted.paths, source.paths);
    assert.deepEqual(submitted.components, source.components);
    assert.deepEqual(submitted.tags, source.tags);
    // Only the `x-ferrum-` prefix is Edge's; other vendor extensions are not.
    assert.equal(submitted['x-internal-team'], 'billing');
    assert.equal(submitted.openapi, '3.1.0');
  });

  it('does not mutate the document it was given', () => {
    const source = document();

    routesSpecDocument(source, { proxy: { id: 'proxy-1' } });

    assert.deepEqual(source.servers, [{ url: 'https://billing.example.com:8443/v2' }]);
    assert.equal(source['x-ferrum-proxy'], undefined);
  });

  it('strips servers from path items and operations', () => {
    // OpenAPI resolves `servers` at three levels and the nearest wins, so a
    // path-level or operation-level entry survives the root rewrite and Edge
    // builds `/nexus/billing/other/invoices` for an API published at
    // `/nexus/billing`. With `fail_on_unknown_operation` that is a `400` on
    // every declared operation of an API the publish just reported as live.
    const submitted = routesSpecDocument(
      document({
        paths: {
          '/invoices': {
            servers: [{ url: '/other' }],
            get: { responses: { '200': { description: 'OK' } } },
            post: {
              servers: [{ url: 'https://writes.example.com/v9' }],
              responses: { '201': { description: 'Created' } },
            },
          },
        },
      }),
      { proxy: { id: 'proxy-1' } },
    );

    const paths = submitted.paths as Record<string, Record<string, unknown>>;
    const item = paths['/invoices'] as Record<string, unknown>;
    assert.deepEqual(submitted.servers, [{ url: '/' }]);
    assert.equal('servers' in item, false);
    assert.equal('servers' in (item.post as Record<string, unknown>), false);
    // Everything else about the operations is the provider's, untouched.
    assert.deepEqual(item.get, { responses: { '200': { description: 'OK' } } });
    assert.deepEqual(item.post, { responses: { '201': { description: 'Created' } } });
  });

  it('strips servers from a $ref-able component path item', () => {
    // A path template that is a `$ref` to one of these produces exactly the
    // same operation-table entry, so it has exactly the same exposure.
    const submitted = routesSpecDocument(
      document({
        paths: { '/invoices': { $ref: '#/components/pathItems/Invoices' } },
        components: {
          schemas: { Invoice: { type: 'object' } },
          pathItems: {
            Invoices: {
              servers: [{ url: '/other' }],
              get: {
                servers: [{ url: '/elsewhere' }],
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
      }),
      { proxy: { id: 'proxy-1' } },
    );

    const components = submitted.components as Record<string, Record<string, unknown>>;
    const item = components.pathItems?.Invoices as Record<string, unknown>;
    assert.equal('servers' in item, false);
    assert.equal('servers' in (item.get as Record<string, unknown>), false);
    // The rest of `components` rides through on the same object.
    assert.deepEqual(components.schemas, { Invoice: { type: 'object' } });
  });

  it('leaves callbacks and non-path-item keys alone', () => {
    // A callback describes a request the provider's own service makes to the
    // client's URL. This proxy never serves it and Edge builds no listen-path
    // matcher from it, so its `servers` is genuinely the provider's.
    const callbacks = {
      onPaid: {
        '{$request.body#/callbackUrl}': {
          servers: [{ url: 'https://client.example.com' }],
          post: { responses: { '200': { description: 'OK' } } },
        },
      },
    };
    const source = document({
      paths: {
        '/invoices': { get: { callbacks, responses: { '200': { description: 'OK' } } } },
        'x-path-notes': { servers: [{ url: '/not-a-path-item' }] },
      },
    });

    const submitted = routesSpecDocument(source, {
      proxy: { id: 'proxy-1' },
    });

    assert.deepEqual(submitted.paths, source.paths);
  });

  it('hands an untouched document through by identity', () => {
    // The strip only copies nodes that carried a `servers` key, so a document
    // with none is submitted exactly as it was uploaded — the property the old
    // shallow copy relied on, kept.
    const source = document({ components: { schemas: { Invoice: { type: 'object' } } } });

    const submitted = routesSpecDocument(source, {
      proxy: { id: 'proxy-1' },
    });

    assert.equal(submitted.paths, source.paths);
    assert.equal(submitted.components, source.components);
  });

  it('does not mutate a document that carries nested servers', () => {
    const source = document({
      paths: {
        '/invoices': {
          servers: [{ url: '/other' }],
          get: { servers: [{ url: '/elsewhere' }], responses: { '200': { description: 'OK' } } },
        },
      },
    });

    routesSpecDocument(source, { proxy: { id: 'proxy-1' } });

    const item = (source.paths as Record<string, Record<string, unknown>>)['/invoices'];
    assert.deepEqual(item?.servers, [{ url: '/other' }]);
    assert.deepEqual((item?.get as Record<string, unknown>).servers, [{ url: '/elsewhere' }]);
  });

  it('strips servers from a $ref-able webhook path item', () => {
    // Edge indexes `webhooks` as a resolution target, so a path that is a
    // `$ref` to one produces an ordinary operation-table entry — built from
    // that webhook's `servers`: `/nexus/billing/other/invoices` for an API
    // published at `/nexus/billing`, and a `400` on the only operation it declares.
    const submitted = routesSpecDocument(
      document({
        paths: { '/invoices': { $ref: '#/webhooks/Invoices' } },
        webhooks: {
          Invoices: {
            servers: [{ url: '/other' }],
            post: {
              servers: [{ url: '/elsewhere' }],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      }),
      { proxy: { id: 'proxy-1' } },
    );

    const webhooks = submitted.webhooks as Record<string, Record<string, unknown>>;
    const item = webhooks.Invoices as Record<string, unknown>;
    assert.deepEqual(submitted.servers, [{ url: '/' }]);
    assert.equal('servers' in item, false);
    assert.equal('servers' in (item.post as Record<string, unknown>), false);
  });

  it('strips servers from a component callback path item', () => {
    // The `callbacks` of an operation are left alone — see the module docblock
    // — but a `components.callbacks` entry is a named container of Path Items
    // addressable by pointer, so it is stripped like `components.pathItems`.
    const submitted = routesSpecDocument(
      document({
        components: {
          schemas: { Invoice: { type: 'object' } },
          callbacks: {
            onPaid: {
              '{$request.body#/callbackUrl}': {
                servers: [{ url: '/other' }],
                post: { responses: { '200': { description: 'OK' } } },
              },
            },
          },
        },
      }),
      { proxy: { id: 'proxy-1' } },
    );

    const components = submitted.components as Record<string, Record<string, unknown>>;
    const callback = components.callbacks?.onPaid as Record<string, Record<string, unknown>>;
    assert.equal('servers' in (callback['{$request.body#/callbackUrl}'] ?? {}), false);
    // The rest of `components` rides through on the same object.
    assert.deepEqual(components.schemas, { Invoice: { type: 'object' } });
  });

  it('refuses a path that references a Path Item it cannot rewrite', () => {
    // The general case the strip walk cannot cover: Edge resolves a Path Item
    // `$ref` as an unrestricted same-document pointer, so a pointer into any
    // other container would put a server base back that no walk over the three
    // Path Item containers has been over. Chasing an arbitrary pointer means
    // re-implementing Edge's resolver; refusing is the honest alternative.
    const failure = expectSpecInvalid(() =>
      routesSpecDocument(
        document({
          paths: { '/invoices': { $ref: '#/components/callbacks/onPaid/expression' } },
        }),
        { proxy: { id: 'proxy-1' } },
      ),
    );

    assert.match(failure.message, PATH_INVOICES_REF);
    assert.deepEqual(failure.details, {
      field: 'spec',
      path: '/invoices',
      reason: 'unresolvable_path_item_ref',
    });
  });
});

describe('assertRoutesSubmittable', () => {
  it('accepts the three containers the strip walk covers', () => {
    for (const reference of [
      '#/paths/~1payments',
      '#/components/pathItems/Invoices',
      '#/webhooks/Invoices',
    ]) {
      assertRoutesSubmittable('routes', document({ paths: { '/invoices': { $ref: reference } } }));
    }
  });

  it('refuses a reference to another document', () => {
    // An external reference is refused for the same reason and one more: the
    // portal never sees the document it points at, so there is nothing it could
    // rewrite even in principle.
    const failure = expectSpecInvalid(() =>
      assertRoutesSubmittable(
        'routes',
        document({ paths: { '/invoices': { $ref: 'shared.yaml#/components/pathItems/X' } } }),
      ),
    );

    assert.match(failure.message, REF_GATEWAY_WOULD_RESOLVE);
  });

  it('leaves a docs_only document alone', () => {
    // Edge generates no operation matchers from a `docs_only` document, so
    // there is nothing a reference could make unreachable.
    assertRoutesSubmittable(
      'docs_only',
      document({ paths: { '/invoices': { $ref: 'shared.yaml#/components/pathItems/X' } } }),
    );
  });

  it('ignores specification extensions among the path templates', () => {
    // A Paths Object mixes path templates with `^x-` extensions, and only the
    // templates are Path Items — an extension holding a `$ref` is data.
    assertRoutesSubmittable(
      'routes',
      document({ paths: { 'x-path-notes': { $ref: 'notes.yaml#/anything' } } }),
    );
  });
});

describe('submittableProxyBody', () => {
  /** A proxy document as `GET /proxies/{id}` returns it. */
  const proxy = {
    id: 'proxy-1',
    namespace: 'nexus',
    name: 'nexus-billing',
    listen_path: '/nexus/billing',
    backend_host: 'billing.example.com',
    backend_port: 8443,
    hosts: ['api.example.com'],
    upstream_id: 'pool-7',
    api_spec_id: 'spec-1',
    plugins: [{ plugin_config_id: 'cfg-1' }],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
  } as unknown as EdgeProxy;

  it('drops the fields Edge owns', () => {
    const body = submittableProxyBody(proxy);

    // `namespace` comes from the header and the timestamps from the server;
    // `api_spec_id` is a copied ownership tag, which Edge answers with a 422;
    // `plugins` is rebuilt by the importer, so a stale list could only fight it.
    assert.equal('namespace' in body, false);
    assert.equal('created_at' in body, false);
    assert.equal('updated_at' in body, false);
    assert.equal('api_spec_id' in body, false);
    assert.equal('plugins' in body, false);
  });

  it('keeps every field an operator may have set', () => {
    // A replace re-inserts the proxy rather than merging, so anything missing
    // from the body reverts to its serde default.
    const body = submittableProxyBody(proxy);

    assert.equal(body.id, 'proxy-1');
    assert.equal(body.name, 'nexus-billing');
    assert.equal(body.listen_path, '/nexus/billing');
    assert.deepEqual(body.hosts, ['api.example.com']);
    assert.equal(body.upstream_id, 'pool-7');
  });

  it('does not mutate the proxy it was given', () => {
    submittableProxyBody(proxy);

    assert.equal(proxy.namespace, 'nexus');
    assert.deepEqual(proxy.plugins, [{ plugin_config_id: 'cfg-1' }]);
  });
});

describe('handOwnedPlugins', () => {
  it('keeps the configs Nexus and operators own', () => {
    const kept = [config({ id: 'a' }), config({ id: 'b', plugin_name: 'rate_limiting' })];

    assert.deepEqual(handOwnedPlugins(kept), kept);
  });

  it('drops anything the spec importer generated', () => {
    const generated = config({ id: 'gen', plugin_name: 'cors', api_spec_id: 'spec-1' });

    assert.deepEqual(handOwnedPlugins([config(), generated]), [config()]);
  });

  it('drops an openapi_validator whatever its ownership tag says', () => {
    // In `routes` mode the new spec brings its own, and in `docs_only` mode
    // there must not be one at all — which is the point of the conversion.
    const orphan = config({ id: 'v', plugin_name: 'openapi_validator', api_spec_id: null });

    assert.deepEqual(handOwnedPlugins([config(), orphan]), [config()]);
  });
});

describe('recursive schemas under routes enforcement (#856)', () => {
  const PROXY = { id: 'proxy-1', listen_path: '/nexus/tree' };
  const CATEGORY_REF = { $ref: '#/components/schemas/Category' };

  /** One `GET /x` whose 200 JSON response has `schema`, beside `components`. */
  function answering(
    schema: unknown,
    components: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: {
        '/x': {
          get: {
            responses: {
              '200': { description: 'OK', content: { 'application/json': { schema } } },
            },
          },
        },
      },
      components,
    };
  }

  /** A valid document whose `Category` schema contains itself. */
  function recursive(): Record<string, unknown> {
    return {
      openapi: '3.0.3',
      info: { title: 'Catalog Tree', version: '1.0.0' },
      servers: [{ url: 'https://upstream.example.com' }],
      tags: [{ name: 'tree' }],
      paths: {
        '/categories': {
          parameters: [{ name: 'depth', in: 'query', schema: { type: 'integer' } }],
          get: {
            operationId: 'listCategories',
            responses: {
              '200': {
                description: 'The category tree',
                content: { 'application/json': { schema: CATEGORY_REF } },
              },
            },
          },
          post: {
            requestBody: { content: { 'application/json': { schema: CATEGORY_REF } } },
            responses: { '201': { description: 'Created' } },
            callbacks: {
              created: {
                '{$request.body#/hook}': {
                  post: {
                    requestBody: { content: { 'application/json': { schema: CATEGORY_REF } } },
                    responses: { '200': { description: 'OK' } },
                  },
                },
              },
              shared: { $ref: '#/components/callbacks/Audit' },
            },
          },
        },
        '/categories/{id}': { $ref: '#/components/pathItems/Category' },
        '/hooks/created': {
          $ref: '#/paths/~1categories/post/callbacks/created/{$request.body#~1hook}',
        },
        '/tagged': { $ref: '#/components/pathItems/x-tagged' },
        'x-internal': { note: 'kept' },
      },
      webhooks: {
        'x-category': {
          post: { requestBody: { content: { 'application/json': { schema: CATEGORY_REF } } } },
        },
      },
      components: {
        schemas: {
          Category: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              children: { type: 'array', items: CATEGORY_REF },
            },
          },
        },
        callbacks: {
          Audit: {
            '{$request.body#/audit}': {
              post: {
                requestBody: { content: { 'application/json': { schema: CATEGORY_REF } } },
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        },
        pathItems: {
          Category: {
            servers: [{ url: 'https://elsewhere.example.com' }],
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            get: {
              responses: {
                '200': {
                  description: 'One category',
                  content: { 'application/json': { schema: CATEGORY_REF } },
                },
              },
            },
            delete: { responses: { '204': { description: 'Gone' } } },
          },
          // A component may be named `x-…`; only the Paths Object has extensions.
          'x-tagged': {
            get: {
              responses: {
                '200': {
                  description: 'OK',
                  content: { 'application/json': { schema: CATEGORY_REF } },
                },
              },
            },
          },
        },
      },
    };
  }

  const STUB = { responses: { default: { description: 'Route only' } } };

  it('finds a schema an operation reaches that references itself, directly or through a chain', () => {
    assert.equal(hasOperationReferenceCycle(recursive()), true);
    const chain = answering(
      { $ref: '#/components/schemas/A' },
      {
        schemas: {
          A: { allOf: [{ $ref: '#/components/schemas/B' }] },
          B: { properties: { a: { $ref: '#/components/schemas/A' } } },
        },
      },
    );
    assert.equal(hasOperationReferenceCycle(chain), true);
    // Through a request body, a parameter, and a Path Item reference.
    const node = {
      schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } },
    };
    const viaBody = answering({ type: 'string' }, node);
    const xItem = (viaBody.paths as Record<string, Record<string, Record<string, unknown>>>)['/x']!;
    xItem.post = {
      requestBody: {
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
      },
    };
    assert.equal(hasOperationReferenceCycle(viaBody), true);
    const viaParameter = answering({ type: 'string' }, node);
    (viaParameter.paths as Record<string, Record<string, unknown>>)['/x']!.parameters = [
      { name: 'n', in: 'query', schema: { $ref: '#/components/schemas/Node' } },
    ];
    assert.equal(hasOperationReferenceCycle(viaParameter), true);
    assert.equal(
      hasOperationReferenceCycle({
        paths: { '/x': { $ref: '#/components/pathItems/X' } },
        components: {
          ...node,
          pathItems: {
            X: {
              get: {
                responses: {
                  '200': {
                    content: {
                      'application/json': { schema: { $ref: '#/components/schemas/Node' } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      true,
    );
  });

  it('resolves references as the gateway does: an $anchor, and a percent-encoded pointer', () => {
    // OpenAPI 3.1 schemas may name themselves with `$anchor`.
    assert.equal(
      hasOperationReferenceCycle(
        answering(
          { $ref: '#Node' },
          { schemas: { Node: { $anchor: 'Node', properties: { next: { $ref: '#Node' } } } } },
        ),
      ),
      true,
    );
    // The fragment is percent-decoded before it is split.
    assert.equal(
      hasOperationReferenceCycle(
        answering(
          { $ref: '#/components%2Fschemas%2FNode' },
          { schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } } },
        ),
      ),
      true,
    );
  });

  it('ignores a loop no operation reaches, as the gateway always has', () => {
    // Deployed before this check with the whole document: it must stay so.
    const unused = answering(
      { type: 'string' },
      { schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } } },
    );
    assert.equal(hasOperationReferenceCycle(unused), false);
    const document = recursive();
    // Only webhooks and callbacks reach `Category` here: the importer
    // expands neither.
    const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
    delete paths['/categories/{id}'];
    delete paths['/hooks/created'];
    delete paths['/tagged'];
    const categories = paths['/categories']!;
    categories.get = { responses: { '200': { description: 'OK' } } };
    delete categories.post!.requestBody;
    assert.equal(hasOperationReferenceCycle(document), false);
  });

  it('follows only what the importer expands', () => {
    const node = {
      schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } },
    };
    const recursiveRef = { $ref: '#/components/schemas/Node' };
    // A `$ref` inside an example, an enum or a default is data, not a schema.
    for (const keyword of ['example', 'default', 'enum', 'const']) {
      assert.equal(
        hasOperationReferenceCycle(answering({ type: 'object', [keyword]: recursiveRef }, node)),
        false,
        keyword,
      );
    }
    // Nor are response headers, links or a response example.
    const response = answering({ type: 'string' }, node);
    const ok = (
      (response.paths as Record<string, Record<string, Record<string, unknown>>>)['/x']!.get!
        .responses as Record<string, Record<string, unknown>>
    )['200']!;
    ok.headers = { 'X-Node': { schema: recursiveRef } };
    ok.links = { next: { operationRef: '#/paths/~1x/get', parameters: { n: recursiveRef } } };
    assert.equal(hasOperationReferenceCycle(response), false);

    /** `GET /x` with a Path Item parameter and an operation `parameters` list. */
    const withParameters = (shared: unknown, own: unknown[]): Record<string, unknown> => {
      const document = answering({ type: 'string' }, node);
      const item = (document.paths as Record<string, Record<string, unknown>>)['/x']!;
      item.parameters = [shared];
      (item.get as Record<string, unknown>).parameters = own;
      return document;
    };
    const recursiveQuery = { name: 'q', in: 'query', schema: recursiveRef };
    assert.equal(hasOperationReferenceCycle(withParameters(recursiveQuery, [])), true);
    // Overridden by the operation's parameter of the same name and `in`.
    assert.equal(
      hasOperationReferenceCycle(
        withParameters(recursiveQuery, [{ name: 'q', in: 'query', schema: { type: 'string' } }]),
      ),
      false,
    );
    // Same name elsewhere: both are expanded.
    assert.equal(
      hasOperationReferenceCycle(
        withParameters(recursiveQuery, [{ name: 'q', in: 'header', schema: { type: 'string' } }]),
      ),
      true,
    );
    // Headers the importer drops, and `content` parameters, are never expanded.
    assert.equal(
      hasOperationReferenceCycle(
        withParameters({ name: 'Authorization', in: 'header', schema: recursiveRef }, []),
      ),
      false,
    );
    assert.equal(
      hasOperationReferenceCycle(
        withParameters(
          { name: 'q', in: 'query', content: { 'application/json': { schema: recursiveRef } } },
          [],
        ),
      ),
      false,
    );
  });

  it('resolves a reference against the base an $id sets', () => {
    const tree = {
      $id: 'https://example.org/tree',
      type: 'object',
      properties: { children: { type: 'array', items: { $ref: 'https://example.org/tree' } } },
    };
    assert.equal(hasOperationReferenceCycle(answering(tree)), true);
    // Relative to the resource, `#` is the resource, not the document.
    const relative = { ...tree, properties: { child: { $ref: '#' } } };
    assert.equal(hasOperationReferenceCycle(answering(relative)), true);
    const sibling = {
      $id: 'https://example.org/root/a',
      properties: { b: { $ref: 'b' } },
      $defs: { b: { $id: 'https://example.org/root/b', properties: { a: { $ref: 'a' } } } },
    };
    assert.equal(hasOperationReferenceCycle(answering(sibling)), true);
  });

  it('resolves a reference into a nested resource against that resource', () => {
    // `Item` sits inside `Container`'s `$id`, so its `#Leaf` is the container's
    // `Leaf`, not the document's recursive one.
    const container = {
      $id: 'https://example.org/container',
      $defs: {
        Item: { $ref: '#Leaf' },
        Leaf: { $anchor: 'Leaf', type: 'string' },
        Self: { $anchor: 'Self', items: { $ref: '#Self' } },
      },
    };
    const schemas = {
      Container: container,
      Leaf: { $anchor: 'Leaf', properties: { next: { $ref: '#Leaf' } } },
    };
    const into = (name: string): Record<string, unknown> =>
      answering({ $ref: `#/components/schemas/Container/$defs/${name}` }, { schemas });
    assert.equal(hasOperationReferenceCycle(into('Item')), false);
    assert.equal(hasOperationReferenceCycle(into('Self')), true);
    // OpenAPI 3.0 names an anchor with a fragment-only `$id`.
    const draft7 = answering(
      { $ref: '#Leaf' },
      { schemas: { Leaf: { $id: '#Leaf', items: { $ref: '#Leaf' } } } },
    );
    draft7.openapi = '3.0.3';
    assert.equal(hasOperationReferenceCycle(draft7), true);
  });

  it('binds no identifier written in example data or an extension', () => {
    const loop = { $anchor: 'Leaf', $ref: '#Leaf' };
    // Only the example names `Leaf`: the reference resolves to nothing.
    assert.equal(hasOperationReferenceCycle(answering({ $ref: '#Leaf', example: loop })), false);
    const extended = answering({ $ref: '#Leaf' });
    extended['x-data'] = { schema: { type: 'string' }, loop };
    (extended.components as Record<string, unknown>).examples = { one: { value: loop } };
    assert.equal(hasOperationReferenceCycle(extended), false);
    // An identifier that is not a string is no identifier, and never throws.
    const hostile = { toString: 'text' };
    for (const schema of [
      { type: 'object', $anchor: hostile, $id: hostile },
      { type: 'object', example: { $anchor: hostile } },
    ]) {
      assert.equal(hasOperationReferenceCycle(answering(schema)), false);
    }
  });

  it('expands a parameter only when Edge validates it, and multipart encoding headers', () => {
    const node = {
      schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } },
      headers: { Tree: { schema: { $ref: '#/components/schemas/Node' } } },
    };
    const recursiveRef = { $ref: '#/components/schemas/Node' };
    const withQuery = (extra: Record<string, unknown>): Record<string, unknown> => {
      const document = answering({ type: 'string' }, node);
      const get = (document.paths as Record<string, Record<string, Record<string, unknown>>>)['/x']!
        .get!;
      get.parameters = [{ name: 'q', in: 'query', schema: recursiveRef, ...extra }];
      return document;
    };
    assert.equal(hasOperationReferenceCycle(withQuery({ explode: true, style: 'form' })), true);
    // Edge reads neither schema: the parameter's serialization is malformed.
    assert.equal(hasOperationReferenceCycle(withQuery({ explode: 'true' })), false);
    assert.equal(hasOperationReferenceCycle(withQuery({ style: 5 })), false);

    const multipart = (header: unknown): Record<string, unknown> => {
      const document = answering({ type: 'string' }, node);
      const item = (document.paths as Record<string, Record<string, unknown>>)['/x']!;
      item.post = {
        requestBody: {
          content: {
            'multipart/form-data': {
              schema: { type: 'object', properties: { file: { type: 'string' } } },
              encoding: { file: { headers: { 'X-Tree': header } } },
            },
          },
        },
        responses: { '204': { description: 'Stored' } },
      };
      return document;
    };
    assert.equal(hasOperationReferenceCycle(multipart({ schema: recursiveRef })), true);
    assert.equal(
      hasOperationReferenceCycle(
        multipart({ content: { 'application/json': { schema: recursiveRef } } }),
      ),
      true,
    );
    assert.equal(
      hasOperationReferenceCycle(multipart({ $ref: '#/components/headers/Tree' })),
      true,
    );
    assert.equal(hasOperationReferenceCycle(multipart({ schema: { type: 'string' } })), false);
  });

  it('follows a Path Item reference chain as long as Nexus accepts', () => {
    const pathItems: Record<string, unknown> = {};
    const hops = 31;
    for (let index = 0; index < hops; index += 1) {
      pathItems[`P${index}`] = { $ref: `#/components/pathItems/P${index + 1}` };
    }
    pathItems[`P${hops}`] = {
      get: {
        responses: {
          '200': {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
          },
        },
      },
    };
    const document = {
      paths: { '/x': { $ref: '#/components/pathItems/P0' } },
      components: {
        pathItems,
        schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } },
      },
    };
    assert.equal(hasOperationReferenceCycle(document), true);
  });

  it('indexes a wide document without spreading it into one call', () => {
    const document = answering(
      { $ref: '#Node' },
      { schemas: { Node: { $anchor: 'Node', properties: { next: { $ref: '#Node' } } } } },
    );
    document['x-wide'] = Array.from({ length: 200_000 }, (_, index) => index);
    assert.equal(hasOperationReferenceCycle(document), true);
  });

  it('finds a loop in a chain of request body references', () => {
    const document = {
      paths: {
        '/x': {
          post: {
            requestBody: { $ref: '#/components/requestBodies/A' },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
      components: {
        requestBodies: {
          A: { $ref: '#/components/requestBodies/B' },
          B: { $ref: '#/components/requestBodies/A' },
        },
      },
    };
    assert.equal(hasOperationReferenceCycle(document), true);
  });

  it('finds no cycle where references only share a target', () => {
    const shared = { type: 'string' };
    const document = {
      openapi: '3.1.0',
      paths: {
        '/a': { get: { responses: { '200': { $ref: '#/components/responses/Ok' } } } },
        '/b': { get: { responses: { '200': { $ref: '#/components/responses/Ok' } } } },
      },
      components: {
        responses: {
          Ok: {
            description: 'OK',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Alias' } } },
          },
        },
        // A YAML alias: the same node twice is not a cycle.
        schemas: { Name: shared, Alias: { properties: { x: shared, y: shared } } },
      },
    };
    assert.equal(hasOperationReferenceCycle(document), false);
    // A reference to a part of the schema it sits in, which it does not
    // contain, is not one either.
    assert.equal(
      hasOperationReferenceCycle(
        answering(
          { $ref: '#/components/schemas/A' },
          {
            schemas: {
              A: {
                properties: {
                  b: { type: 'string' },
                  c: { $ref: '#/components/schemas/A/properties/b' },
                },
              },
            },
          },
        ),
      ),
      false,
    );
  });

  it('walks a reference chain as long as the document allows without recursion', () => {
    const schemas: Record<string, unknown> = {};
    for (let index = 0; index < 20_000; index += 1) {
      schemas[`S${index}`] = { items: { $ref: `#/components/schemas/S${index + 1}` } };
    }
    schemas.S20000 = { type: 'string' };
    const chain = answering({ $ref: '#/components/schemas/S0' }, { schemas });
    assert.equal(hasOperationReferenceCycle(chain), false);
    schemas.S20000 = { items: { $ref: '#/components/schemas/S0' } };
    assert.equal(hasOperationReferenceCycle(chain), true);
  });

  /**
   * The issue's chained-parameter shape: `links` parameter components chained
   * by `$ref`, each carrying `width` extension keys, the last one a query
   * parameter with `schema`, referenced from `references` operations.
   */
  function chainedParameters(
    links: number,
    width: number,
    references: number,
    schema: unknown = { type: 'string' },
  ): Record<string, unknown> {
    const parameters: Record<string, unknown> = {};
    for (let link = 0; link < links; link += 1) {
      const parameter: Record<string, unknown> = {};
      for (let key = 0; key < width; key += 1) parameter[`x-k${link}-${key}`] = key;
      if (link < links - 1) parameter.$ref = `#/components/parameters/P${link + 1}`;
      else Object.assign(parameter, { name: 'q', in: 'query', schema });
      parameters[`P${link}`] = parameter;
    }
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < references; index += 1) {
      paths[`/p${index}`] = {
        get: {
          parameters: [{ $ref: '#/components/parameters/P0' }],
          responses: { '200': { description: 'OK' } },
        },
      };
    }
    return {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths,
      components: {
        parameters,
        schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } },
      },
    };
  }

  /** One parameter with `width` extension keys, referenced `references` times. */
  function wideParameter(width: number, references: number): Record<string, unknown> {
    const parameter: Record<string, unknown> = {
      name: 'q',
      in: 'query',
      schema: { type: 'string' },
    };
    for (let key = 0; key < width; key += 1) parameter[`x-${key}`] = key;
    return {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: {
        '/w': {
          get: {
            parameters: Array.from({ length: references }, () => ({
              $ref: '#/components/parameters/W',
            })),
            responses: {},
          },
        },
      },
      components: { parameters: { W: parameter } },
    };
  }

  /** The steps one call takes. */
  function steps(document: Record<string, unknown>): number {
    const meter = { steps: 0 };
    hasOperationReferenceCycle(document, meter);
    return meter.steps;
  }

  it('resolves a shared reference chain once, however often it is referenced', () => {
    // Laying each link's 200 keys over the next and copying the result again,
    // once per reference, took about 200 × (1 + 2 + … + 30) = 93,000 key
    // copies per reference: 28 million for 300 references, seconds of event
    // loop. Each further reference must now cost the same few steps
    // (reading its own path entry), not a walk of the chain.
    const small = steps(chainedParameters(30, 200, 300));
    const large = steps(chainedParameters(30, 200, 600));
    // The meter sees the walk: at least the 6,000 extension keys the index reads.
    assert.ok(small > 6_000, `${small} steps`);
    assert.ok(small < 80_000, `${small} steps for 300 references`);
    assert.ok((large - small) / 300 < 200, `${(large - small) / 300} steps per reference`);
    // And the answer is still read through the chain.
    const recursiveTail = chainedParameters(30, 200, 300, { $ref: '#/components/schemas/Node' });
    assert.equal(hasOperationReferenceCycle(recursiveTail), true);
  });

  it('reads a wide referenced parameter once, however often it is referenced', () => {
    // Spreading a 5,000-key parameter for each of 2,000 references was ten
    // million key copies.
    const once = steps(wideParameter(5_000, 2_000));
    const twice = steps(wideParameter(5_000, 4_000));
    assert.ok(once < 80_000, `${once} steps for 2,000 references`);
    assert.ok((twice - once) / 2_000 < 40, `${(twice - once) / 2_000} steps per reference`);
  });

  it('counts the hop limit from each reference, not from where a chain was first walked', () => {
    // P0 → P1 → … → P40, the last a parameter with a recursive schema. An
    // operation's reference to P9 is 32 hops from it, the most a chain may
    // take, and one to P8 is 33.
    const parameters: Record<string, unknown> = {};
    for (let index = 0; index < 40; index += 1) {
      parameters[`P${index}`] = { $ref: `#/components/parameters/P${index + 1}` };
    }
    parameters.P40 = { name: 'n', in: 'query', schema: { $ref: '#/components/schemas/Node' } };
    const referencing = (...names: string[]): Record<string, unknown> => ({
      openapi: '3.1.0',
      paths: Object.fromEntries(
        names.map((name) => [
          `/${name}`,
          { get: { parameters: [{ $ref: `#/components/parameters/${name}` }], responses: {} } },
        ]),
      ),
      components: {
        parameters,
        schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } },
      },
    });
    assert.equal(hasOperationReferenceCycle(referencing('P9')), true);
    assert.equal(hasOperationReferenceCycle(referencing('P8')), false);
    // Either order, so a chain walked first from one start answers for another.
    assert.equal(hasOperationReferenceCycle(referencing('P8', 'P9')), true);
    assert.equal(hasOperationReferenceCycle(referencing('P9', 'P8')), true);
    assert.equal(hasOperationReferenceCycle(referencing('P0', 'P8')), false);
    // The outermost member wins along the chain: an override at P39 hides
    // the recursive schema behind it.
    parameters.P39 = { $ref: '#/components/parameters/P40', schema: { type: 'string' } };
    assert.equal(hasOperationReferenceCycle(referencing('P9')), false);
  });

  it('answers false, and the document goes whole, when a call runs out of steps', () => {
    // Whole is what was submitted before this check: the gateway decides,
    // and the answer for one document never changes.
    assert.equal(hasOperationReferenceCycle(recursive(), { steps: 0, budget: 10 }), false);
    assert.equal(hasOperationReferenceCycle(recursive()), true);
    // A Path Item's parameters merged into thousands of operations multiply
    // work even when each part is read once.
    const parameters = Array.from({ length: 2_000 }, (_, index) => ({
      name: `p${index}`,
      in: 'query',
      schema: { $ref: '#/components/schemas/Node' },
    }));
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 2_500; index += 1) {
      paths[`/p${index}`] = { $ref: '#/components/pathItems/X', get: { responses: {} } };
    }
    const multiplied = {
      openapi: '3.1.0',
      paths,
      components: {
        pathItems: { X: { parameters } },
        schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } },
      },
    };
    const meter = { steps: 0 };
    assert.equal(hasOperationReferenceCycle(multiplied, meter), false);
    assert.equal(meter.steps, REFERENCE_CYCLE_STEP_BUDGET + 1);
    const submitted = routesSpecDocument(multiplied, { proxy: PROXY });
    assert.equal(submitted.paths, multiplied.paths);
    assert.equal(submitted.components, multiplied.components);
  });

  it('reads identifiers and references as the gateway does for the document version', () => {
    const node = {
      schemas: { Node: { $anchor: 'Node', properties: { next: { $ref: '#Node' } } } },
    };
    // `$anchor` names nothing in OpenAPI 3.0, so the reference resolves to nothing.
    const anchored = answering({ $ref: '#Node' }, node);
    assert.equal(hasOperationReferenceCycle(anchored), true);
    assert.equal(hasOperationReferenceCycle({ ...anchored, openapi: '3.0.3' }), false);
    // OpenAPI 3.0 (draft 4 to 7) also reads `id` as a schema's base URI, so
    // `#` inside it is the schema; in 3.1 `id` is only a property name.
    const tree = {
      id: 'https://example.org/tree',
      properties: { child: { $ref: '#' } },
    };
    assert.equal(hasOperationReferenceCycle({ ...answering(tree), openapi: '3.0.3' }), true);
    assert.equal(hasOperationReferenceCycle(answering(tree)), false);
    // `$id` wins over `id`, as in the gateway.
    const both = { ...tree, $id: 'https://example.org/other' };
    assert.equal(hasOperationReferenceCycle({ ...answering(both), openapi: '3.0.3' }), true);
    // The fragment is the reference as written: a tab, a newline or a
    // trailing space is part of the name, not dropped by URL parsing.
    const loop = { schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } } };
    for (const name of ['No\tde', 'No\nde', 'Node ']) {
      assert.equal(
        hasOperationReferenceCycle(answering({ $ref: `#/components/schemas/${name}` }, loop)),
        false,
        JSON.stringify(name),
      );
    }
    const tabbed = { schemas: { 'No\tde': { items: { $ref: '#/components/schemas/No\tde' } } } };
    assert.equal(
      hasOperationReferenceCycle(answering({ $ref: '#/components/schemas/No\tde' }, tabbed)),
      true,
    );
  });

  it('walks and stubs a paths entry named like an extension, as the gateway reads it', () => {
    const document = answering(
      { type: 'string' },
      {
        schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } },
      },
    );
    const response = {
      '200': {
        description: 'OK',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
      },
    };
    (document.paths as Record<string, unknown>)['x-hidden'] = {
      get: { responses: response },
      note: 'kept',
    };
    assert.equal(hasOperationReferenceCycle(document), true);
    const skeleton = routeSkeleton(document);
    assert.deepEqual((skeleton.paths as Record<string, unknown>)['x-hidden'], {
      get: STUB,
      note: 'kept',
    });
    assert.equal(hasOperationReferenceCycle(skeleton), false);
    // A path referencing an `x-` member whose schema loops within it: the
    // skeleton stubs it, so the loop is gone.
    const tree = '#/paths/x-tree/get/responses/200/content/application~1json/schema';
    const within = {
      openapi: '3.1.0',
      paths: {
        '/x': { $ref: '#/paths/x-tree' },
        'x-tree': {
          get: {
            responses: {
              '200': {
                content: {
                  'application/json': { schema: { items: { $ref: tree } } },
                },
              },
            },
          },
        },
      },
    };
    assert.equal(hasOperationReferenceCycle(within), true);
    assert.equal(hasOperationReferenceCycle(routeSkeleton(within)), false);
    // Something under `parameters` that is no parameter list may be what a
    // path points into, so it stays.
    const library = { get: { responses: { '200': { description: 'OK' } } } };
    const nested = {
      openapi: '3.1.0',
      paths: {
        '/copy': { $ref: '#/paths/x-library/parameters' },
        'x-library': { parameters: library },
      },
    };
    const reduced = routeSkeleton(nested).paths as Record<string, Record<string, unknown>>;
    assert.equal(reduced['x-library']!.parameters, library);
  });

  it('keys parameters without copying a long name once per reference', (t) => {
    // A sibling `name` overrides the referenced one (as the gateway reads it)
    // and is not held to the upload's parameter name limit.
    let name = 'n'.repeat(4_000);
    const references = 2_000;
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < references; index += 1) {
      paths[`/p${index}`] = {
        get: { parameters: [{ $ref: '#/components/parameters/Long' }], responses: {} },
      };
    }
    const build = (location: string): Record<string, unknown> => ({
      openapi: '3.1.0',
      paths,
      components: {
        parameters: {
          Long: { $ref: '#/components/parameters/Base', name, in: location },
          Base: { name: 'q', in: 'query', schema: { $ref: '#/components/schemas/Node' } },
        },
        schemas: { Node: { items: { $ref: '#/components/schemas/Node' } } },
      },
    });
    const serialized: number[] = [];
    const lowered: number[] = [];
    const stringify = JSON.stringify;
    const toLowerCase = String.prototype.toLowerCase;
    t.mock.method(JSON, 'stringify', (...args: Parameters<typeof JSON.stringify>) => {
      const text = stringify(...args);
      serialized.push(text.length);
      return text;
    });
    t.mock.method(String.prototype, 'toLowerCase', function (this: string): string {
      lowered.push(this.length);
      return toLowerCase.call(this);
    });
    for (const location of ['query', 'header']) {
      assert.equal(hasOperationReferenceCycle(build(location)), true, location);
    }
    t.mock.restoreAll();
    assert.ok(
      [...serialized, ...lowered].every((length) => length < 1_000),
      `copied ${Math.max(...serialized, ...lowered)} code units at once`,
    );
    // A name too long to be a map key (V8 hashes one over 16,383 code units
    // by its length alone) ends the check, and the document goes whole.
    name = 'n'.repeat(20_000);
    assert.equal(hasOperationReferenceCycle(build('query')), false);
  });

  it('indexes a component whose name is a keyword elsewhere', () => {
    // A response named `example` or `schema` is a response, and the gateway
    // indexes the schemas in it; an Example Object still binds nothing.
    for (const component of ['example', 'examples', 'schema']) {
      const document = answering(
        { $ref: '#Tree' },
        {
          responses: {
            [component]: {
              description: 'A tree',
              content: {
                'application/json': {
                  schema: { $anchor: 'Tree', properties: { next: { $ref: '#Tree' } } },
                },
              },
            },
          },
        },
      );
      assert.equal(hasOperationReferenceCycle(document), true, component);
    }
    const data = answering(
      { $ref: '#Tree' },
      {
        examples: {
          tree: { value: { schema: { $anchor: 'Tree', items: { $ref: '#Tree' } } } },
        },
      },
    );
    assert.equal(hasOperationReferenceCycle(data), false);
  });

  it('resolves an empty reference and percent escapes as the gateway does', () => {
    // `""` is resolved against the base like any relative reference: the
    // resource itself for a hierarchical URI, nothing for a URN.
    const empty = (id: string): Record<string, unknown> =>
      answering({ $id: id, properties: { child: { $ref: '' } } });
    assert.equal(hasOperationReferenceCycle(empty('https://example.org/tree')), true);
    assert.equal(hasOperationReferenceCycle(empty('urn:example:tree')), false);
    // `%2f` and `%2F` name the same resource.
    for (const [openapi, key] of [
      ['3.0.3', 'id'],
      ['3.1.0', '$id'],
    ] as const) {
      const document = answering({
        [key]: 'https://example.org/a%2Fb',
        properties: { child: { $ref: 'https://example.org/a%2fb' } },
      });
      document.openapi = openapi;
      assert.equal(hasOperationReferenceCycle(document), true, openapi);
    }
  });

  it('gives up on a key too long to hash, whatever holds it', () => {
    const long = `https://example.org/${'a'.repeat(5_000)}`;
    // A resource URI, an anchor and a reference: each too long ends the check.
    const tree = { $id: long, properties: { child: { $ref: '#' } } };
    assert.equal(hasOperationReferenceCycle(answering(tree)), false);
    assert.equal(
      hasOperationReferenceCycle({ ...answering({ ...tree, $id: 'https://example.org/t' }) }),
      true,
    );
    const anchored = (anchor: string): Record<string, unknown> =>
      answering(
        { $ref: `#${anchor}` },
        { schemas: { Node: { $anchor: anchor, items: { $ref: `#${anchor}` } } } },
      );
    assert.equal(hasOperationReferenceCycle(anchored('A'.repeat(4_000))), true);
    assert.equal(hasOperationReferenceCycle(anchored('A'.repeat(5_000))), false);
    const named = (name: string): Record<string, unknown> =>
      answering(
        { $ref: `#/components/schemas/${name}` },
        { schemas: { [name]: { items: { $ref: `#/components/schemas/${name}` } } } },
      );
    assert.equal(hasOperationReferenceCycle(named('N'.repeat(4_000))), true);
    assert.equal(hasOperationReferenceCycle(named('N'.repeat(5_000))), false);
  });

  it('reads a schema shared by a YAML alias against each base it sits under', () => {
    // `{ $ref: 'node' }` is one object under two `$id` bases: under `/a/` it
    // names a plain schema, under `/b/` the schema that holds it. Edge sees
    // two copies, and the second loops.
    const shared = { $ref: 'node' };
    const schemas = {
      A: {
        $id: 'https://example.org/a/root',
        properties: { x: shared },
        $defs: { node: { $id: 'https://example.org/a/node', type: 'string' } },
      },
      B: { $id: 'https://example.org/b/node', properties: { y: shared } },
    };
    const document = answering(
      { allOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }] },
      { schemas },
    );
    assert.equal(hasOperationReferenceCycle(document), true);
    // The same with B walked first.
    const reversed = answering(
      { allOf: [{ $ref: '#/components/schemas/B' }, { $ref: '#/components/schemas/A' }] },
      { schemas },
    );
    assert.equal(hasOperationReferenceCycle(reversed), true);
    // And the copy under `/a/` alone does not loop.
    const alone = answering({ $ref: '#/components/schemas/A' }, { schemas });
    assert.equal(hasOperationReferenceCycle(alone), false);
  });

  it('submits only the routes of a document with a recursive schema', () => {
    const document = recursive();
    const before = structuredClone(document);
    const submitted = routesSpecDocument(document, { proxy: PROXY });
    // Untouched: the stored revision and the catalog are built from it.
    assert.deepEqual(document, before);
    assert.deepEqual(submitted, {
      openapi: '3.0.3',
      info: { title: 'Catalog Tree', version: '1.0.0' },
      servers: [{ url: '/' }],
      tags: [{ name: 'tree' }],
      paths: {
        '/categories': {
          get: STUB,
          post: {
            ...STUB,
            callbacks: {
              created: { '{$request.body#/hook}': { post: STUB } },
              shared: { $ref: '#/components/callbacks/Audit' },
            },
          },
        },
        '/categories/{id}': { $ref: '#/components/pathItems/Category' },
        '/hooks/created': {
          $ref: '#/paths/~1categories/post/callbacks/created/{$request.body#~1hook}',
        },
        '/tagged': { $ref: '#/components/pathItems/x-tagged' },
        'x-internal': { note: 'kept' },
      },
      webhooks: { 'x-category': { post: STUB } },
      components: {
        pathItems: {
          Category: { get: STUB, delete: STUB },
          'x-tagged': { get: STUB },
        },
        callbacks: { Audit: { '{$request.body#/audit}': { post: STUB } } },
      },
      'x-ferrum-proxy': PROXY,
      'x-ferrum-validate': { ...ROUTES_VALIDATE_EXTENSION },
    });
    assert.equal(hasOperationReferenceCycle(submitted), false);
  });

  it('submits a document without a reachable cycle exactly as before', () => {
    const document = answering(
      { type: 'string' },
      { schemas: { Node: { properties: { next: { $ref: '#/components/schemas/Node' } } } } },
    );
    const submitted = routesSpecDocument(document, { proxy: PROXY });
    assert.equal(submitted.components, document.components);
    assert.equal(submitted.paths, document.paths);
  });

  it('keeps a hostile key a name when it reduces a document', () => {
    const document = JSON.parse(
      '{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{"__proto__":' +
        '{"get":{"responses":{"200":{"content":{"application/json":{"schema":' +
        '{"properties":{"__proto__":{"$ref":"#/paths/__proto__/get/responses/200/content/' +
        'application~1json/schema"}}}}}}}}}}}',
    ) as Record<string, unknown>;
    assert.equal(hasOperationReferenceCycle(document), true);
    const skeleton = routeSkeleton(document);
    const paths = skeleton.paths as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(paths), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(paths, '__proto__'));
  });
});
