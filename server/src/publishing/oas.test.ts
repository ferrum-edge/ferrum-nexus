import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
  MAX_OPENAPI_PARAMETER_IN_LENGTH,
  MAX_OPENAPI_PARAMETER_NAME_LENGTH,
  MAX_OPENAPI_REF_LENGTH,
  MAX_SPEC_BYTES,
  MAX_SPEC_DEPTH,
  MAX_SPEC_OPERATIONS,
  MAX_SPEC_PATHS,
  MAX_SPEC_RENDER_UNITS,
  MAX_UPSTREAM_URL_LENGTH,
  OPENAPI_OPERATION_METHODS,
  canonicalUpstreamUrl,
} from '@ferrum-nexus/shared';

import { isNexusError } from '../lib/errors.js';
import { BACKEND_PATH_PREFIX } from '../test/edge-rules.js';
import {
  assertRenderCost,
  assertUpstreamAllowed,
  createGatewayResolver,
  createUpstreamResolver,
  formatUpstreamUrl,
  isPublicUpstreamHost,
  parseOpenApiSpec,
  parseUploadedOpenApiSpec,
  parseUpstreamUrl,
  resolveUpstream,
  schemaRenderUnits,
  slugify,
  type ResolvedAddress,
  type UpstreamResolver,
} from './oas.js';

const SERVERS_0_URL = /servers\[0\]\.url/;
const NO_UPSTREAM_COULD_DETERMINED = /No upstream could be determined/;
const SWAGGER_2_0 = /Swagger 2\.0/;
const ONLY_OPENAPI_3_X = /Only OpenAPI 3\.x/;
const NOT_VALID_JSON = /not valid JSON/;
const NOT_VALID_YAML = /not valid YAML/;
const LARGER_THAN = /larger than/;
const OPERATION_LIMIT_EXCEEDED = /3001 operations, more than the 3000 operation limit/;
const PATH_LIMIT_EXCEEDED = /2001 paths, more than the 2000 path limit/;
const RESOLVED_OPERATION_LIMIT_EXCEEDED = /3002 operations, more than the 3000 operation limit/;
const UNFOLLOWABLE_PATH_ITEM = /'\/broken' references a Path Item that cannot be followed/;
const TAG_ENTRY_COUNTS = /0 responses and 100100 tag entries, more than the 100000/;
const SCHEMA_NODE_COUNTS =
  /99989 schema nodes, 6 parameters, 5 media types, 1 responses and 0 tag entries/;
const MORE_THAN_100000_DOCUMENTATION = /more than the 100000 the documentation viewer can render/;
const OVER_2048_CHARACTERS = /2049 characters long, more than the 2048/;
const OVER_1024_CHARACTERS = /1025 characters long, more than the 1024/;
const OVER_64_CHARACTERS = /'in' is 65 characters long, more than the 64/;
const MORE_THAN = /more than the/;
const PRIVATE_UPSTREAMS_MENTION = /NEXUS_ALLOW_PRIVATE_UPSTREAMS/;
const LOOPBACK_ADDRESS = /127\.0\.0\.1/;
const SERVER_VARIABLES = /server variables/;

/** A minimal, structurally valid operation object. */
const OPERATION = { responses: { '200': { description: 'OK' } } };

/** A document declaring exactly `count` paths, one `get` operation each. */
function specWithPaths(count: number): string {
  const paths: Record<string, unknown> = {};
  for (let index = 0; index < count; index += 1) paths[`/p${index}`] = { get: OPERATION };
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Generated', version: '1.0.0' },
    paths,
  });
}

/**
 * A document with one operation whose render cost comes from all four counted
 * dimensions: six parameters, one response, its six media types, and a schema
 * of `schemaCount` empty properties in the first of them. Its total is
 * `schemaCount * 2 + 14` render units.
 */
function renderCostSpec(schemaCount: number): string {
  const properties: Record<string, unknown> = {};
  for (let index = 0; index < schemaCount; index += 1) properties[`p${index}`] = {};
  const content: Record<string, unknown> = {};
  for (let index = 0; index < 6; index += 1) content[`application/vnd.x${index}+json`] = {};
  content['application/vnd.x0+json'] = { schema: { type: 'object', properties } };
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Wide', version: '1.0.0' },
    paths: {
      '/a': {
        get: {
          parameters: Array.from({ length: 6 }, (_, index) => ({
            name: `q${index}`,
            in: 'query',
          })),
          responses: { '200': { description: 'OK', content } },
        },
      },
    },
  });
}

/**
 * A document whose one operation responds with `schema`, next to `schemas` as
 * its components. The response entry and its media type cost two units.
 */
function respondingWith(
  schema: unknown,
  schemas: Record<string, unknown> = {},
): { document: Record<string, unknown>; paths: Record<string, unknown> } {
  const paths = {
    '/a': {
      get: {
        responses: { '200': { description: 'OK', content: { 'application/json': { schema } } } },
      },
    },
  };
  return { document: { paths, components: { schemas } }, paths };
}

/** A response whose one media type is `schema`. */
function jsonResponse(schema: unknown): Record<string, unknown> {
  return { description: 'OK', content: { 'application/json': { schema } } };
}

/** The table `web/src/components/openapi/SchemaView.test.tsx` renders. */
interface RenderUnitsFixture {
  document: Record<string, unknown>;
  cases: Array<{ name: string; schema: unknown; units: number }>;
  divergences: Array<{ name: string; schema: unknown; server: number; viewer: number }>;
}

const fixturePath = join(
  import.meta.dirname,
  '../../../shared/test-fixtures/openapi-schema-render-units.json',
);
const renderUnits = JSON.parse(readFileSync(fixturePath, 'utf8')) as RenderUnitsFixture;

/** A document declaring exactly `count` operations, packed 8 to a path item. */
function specWithOperations(count: number): string {
  const paths: Record<string, Record<string, unknown>> = {};
  for (let index = 0; index < count; index += 1) {
    const key = `/p${Math.floor(index / OPENAPI_OPERATION_METHODS.length)}`;
    const item = paths[key] ?? {};
    item[OPENAPI_OPERATION_METHODS[index % OPENAPI_OPERATION_METHODS.length] as string] = OPERATION;
    paths[key] = item;
  }
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Generated', version: '1.0.0' },
    paths,
  });
}

/** A resolver that answers `addresses` for any hostname. */
function resolvesTo(addresses: ResolvedAddress[]): UpstreamResolver {
  return async () => addresses;
}

/**
 * A resolver that must never be called.
 *
 * The policy is expected to answer from the literal/suffix checks or from the
 * `allowPrivate` opt-out before it reaches DNS; calling this proves it did not.
 */
const neverResolve: UpstreamResolver = () => {
  throw new Error('the resolver must not be consulted here');
};

/** {@link expectSpecInvalid} for the async policy check. */
async function expectSpecInvalidAsync(
  fn: () => Promise<unknown>,
): Promise<{ message: string; details: unknown }> {
  try {
    await fn();
  } catch (error) {
    assert.ok(isNexusError(error), `expected a NexusError, got ${String(error)}`);
    assert.equal(error.code, 'SPEC_INVALID');
    assert.equal(error.statusCode, 400);
    return { message: error.message, details: error.details };
  }
  throw new assert.AssertionError({ message: 'expected the call to throw SPEC_INVALID' });
}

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

const VALID_YAML = [
  'openapi: 3.1.0',
  'info:',
  '  title: Billing API',
  '  version: 2.4.0',
  '  description: "  Invoices and payments.  "',
  'servers:',
  '  - url: https://billing.example.com:8443/v2',
  '  - url: https://billing.example.net',
  'paths:',
  '  /invoices:',
  '    get:',
  '      responses:',
  "        '200': { description: OK }",
  '  /payments:',
  '    post:',
  '      responses:',
  "        '201': { description: Created }",
].join('\n');

describe('OpenAPI parsing', () => {
  it('bounds object and array nesting before serialization, including YAML aliases', () => {
    const document = (levels: number): string => {
      const nested = `${'['.repeat(levels)}0${']'.repeat(levels)}`;
      return `{"openapi":"3.1.0","info":{"title":"Depth","version":"1"},"paths":{},"x-deep":${nested}}`;
    };
    assert.doesNotThrow(() => parseOpenApiSpec(document(MAX_SPEC_DEPTH - 1)));
    for (const levels of [MAX_SPEC_DEPTH, 7_000]) {
      const failure = expectSpecInvalid(() => parseOpenApiSpec(document(levels)));
      assert.deepEqual(failure.details, { reason: 'nesting_too_deep', limit: MAX_SPEC_DEPTH });
    }
    const cycle = `${VALID_YAML}\nx-cycle: &cycle\n  child: *cycle\n`;
    const cycleFailure = expectSpecInvalid(() => parseOpenApiSpec(cycle));
    assert.deepEqual(cycleFailure.details, { reason: 'cyclic_alias' });
  });

  it('bounds literal and expanded server URLs using the typed upstream limit', () => {
    const document = (server: Record<string, unknown>): string =>
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'URL bounds', version: '1' },
        paths: {},
        servers: [server],
      });
    const prefix = 'https://backend.example.com/';
    const boundary = prefix + 'x'.repeat(MAX_UPSTREAM_URL_LENGTH - prefix.length);
    assert.ok(parseOpenApiSpec(document({ url: boundary })).defaultUpstream);
    for (const server of [
      { url: `${boundary}x` },
      { url: `${prefix}${'x'.repeat(3_000)}` },
      {
        url: `${prefix}{base}{base}`,
        variables: { base: { default: 'x'.repeat(1_000) } },
      },
    ]) {
      const failure = expectSpecInvalid(() => parseOpenApiSpec(document(server)));
      assert.match(failure.message, SERVERS_0_URL);
      assert.deepEqual(failure.details, {
        field: 'servers[0].url',
        limit: MAX_UPSTREAM_URL_LENGTH,
      });
    }
  });

  it('refuses an uploaded server URL that only fits before it is normalized (#917)', () => {
    const document = (length: number): string =>
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'URL bounds', version: '1' },
        paths: {},
        servers: [{ url: 'https://backend.example.com/'.padEnd(length, 'x') }],
      });
    const fits = parseUploadedOpenApiSpec(document(MAX_UPSTREAM_URL_LENGTH - 4)).defaultUpstream;
    assert.ok(fits);
    assert.equal(formatUpstreamUrl(fits).length, MAX_UPSTREAM_URL_LENGTH);
    const long = document(MAX_UPSTREAM_URL_LENGTH - 3);
    const failure = expectSpecInvalid(() => parseUploadedOpenApiSpec(long));
    assert.deepEqual(failure.details, { field: 'servers', limit: MAX_UPSTREAM_URL_LENGTH });
    // One stored before the check existed still parses, and can be restored.
    assert.ok(parseOpenApiSpec(long).defaultUpstream);
    assert.ok(parseUploadedOpenApiSpec(long, true).defaultUpstream);
  });

  it('reads title, version, description and path count out of YAML', () => {
    const spec = parseOpenApiSpec(VALID_YAML);
    assert.equal(spec.title, 'Billing API');
    assert.equal(spec.version, '2.4.0');
    assert.equal(spec.description, 'Invoices and payments.');
    assert.equal(spec.openapiVersion, '3.1.0');
    assert.equal(spec.pathCount, 2);
    assert.equal(spec.contentType, 'application/yaml');
    assert.equal(spec.raw, VALID_YAML.trim());
  });

  it('parses the same document as JSON and labels the content type', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Shipping API', version: '1.0.0' },
        paths: { '/shipments': {} },
      }),
    );
    assert.equal(spec.contentType, 'application/json');
    assert.equal(spec.title, 'Shipping API');
    assert.equal(spec.description, null);
    assert.equal(spec.pathCount, 1);
  });

  it('splits servers[0] into the Edge backend fields, port and base path included', () => {
    const spec = parseOpenApiSpec(VALID_YAML);
    assert.deepEqual(spec.defaultUpstream, {
      url: 'https://billing.example.com:8443/v2',
      scheme: 'https',
      host: 'billing.example.com',
      port: 8443,
      basePath: '/v2',
    });
  });

  it('defaults the port from the scheme when the server URL omits one', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'A', version: '1' },
        servers: [{ url: 'http://plain.example.com' }],
        paths: {},
      }),
    );
    assert.equal(spec.defaultUpstream?.port, 80);
    assert.equal(spec.defaultUpstream?.scheme, 'http');
    assert.equal(spec.defaultUpstream?.basePath, null);
  });

  it('skips a relative server URL and falls through to the next absolute one', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'A', version: '1' },
        servers: [{ url: '/v1' }, { url: 'https://real.example.com' }],
        paths: {},
      }),
    );
    assert.equal(spec.defaultUpstream?.host, 'real.example.com');
  });

  it('yields no upstream when every server URL is relative', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'A', version: '1' },
        servers: [{ url: '/v1' }, { url: './api' }],
        paths: {},
      }),
    );
    assert.equal(spec.defaultUpstream, null);
    // …and the publishing service then demands an explicit one.
    const failure = expectSpecInvalid(() => resolveUpstream(spec));
    assert.match(failure.message, NO_UPSTREAM_COULD_DETERMINED);
  });

  it('rejects a Swagger 2.0 document by name', () => {
    const failure = expectSpecInvalid(() =>
      parseOpenApiSpec(JSON.stringify({ swagger: '2.0', info: { title: 'A', version: '1' } })),
    );
    assert.match(failure.message, SWAGGER_2_0);
    assert.deepEqual(failure.details, { field: 'swagger', value: '2.0' });
  });

  it('rejects an OpenAPI major version other than 3', () => {
    const failure = expectSpecInvalid(() =>
      parseOpenApiSpec(
        JSON.stringify({ openapi: '4.0.0', info: { title: 'A', version: '1' }, paths: {} }),
      ),
    );
    assert.match(failure.message, ONLY_OPENAPI_3_X);
  });

  it('names the missing field for info.title, info.version and paths', () => {
    const noTitle = expectSpecInvalid(() =>
      parseOpenApiSpec(JSON.stringify({ openapi: '3.1.0', info: { version: '1' }, paths: {} })),
    );
    assert.deepEqual(noTitle.details, { field: 'info.title' });

    const noVersion = expectSpecInvalid(() =>
      parseOpenApiSpec(JSON.stringify({ openapi: '3.1.0', info: { title: 'A' }, paths: {} })),
    );
    assert.deepEqual(noVersion.details, { field: 'info.version' });

    const noPaths = expectSpecInvalid(() =>
      parseOpenApiSpec(JSON.stringify({ openapi: '3.1.0', info: { title: 'A', version: '1' } })),
    );
    assert.deepEqual(noPaths.details, { field: 'paths' });
  });

  it('rejects a document that is not an object', () => {
    expectSpecInvalid(() => parseOpenApiSpec('[1, 2, 3]'));
    expectSpecInvalid(() => parseOpenApiSpec('   '));
  });

  it('rejects malformed JSON and malformed YAML with distinguishable messages', () => {
    const badJson = expectSpecInvalid(() => parseOpenApiSpec('{"openapi": '));
    assert.match(badJson.message, NOT_VALID_JSON);
    const badYaml = expectSpecInvalid(() => parseOpenApiSpec('foo:\n  - bar\n - baz'));
    assert.match(badYaml.message, NOT_VALID_YAML);
  });

  it('rejects a document over MAX_SPEC_BYTES before trying to parse it', () => {
    const oversized = `openapi: 3.1.0\n#${'x'.repeat(MAX_SPEC_BYTES)}`;
    const failure = expectSpecInvalid(() => parseOpenApiSpec(oversized));
    assert.match(failure.message, LARGER_THAN);
    assert.equal((failure.details as { limit: number }).limit, MAX_SPEC_BYTES);
  });

  it('counts operations rather than paths, ignoring path-item metadata', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Multi', version: '1.0.0' },
        paths: {
          '/a': {
            summary: 'not an operation',
            parameters: [],
            'x-internal': true,
            get: { responses: { '200': { description: 'OK' } } },
            post: { responses: { '201': { description: 'Created' } } },
          },
          '/b': { delete: { responses: { '204': { description: 'No content' } } } },
        },
      }),
    );
    assert.equal(spec.pathCount, 2);
    assert.equal(spec.operationCount, 3);
  });

  it('exposes the declared paths and their methods, uppercased', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Multi', version: '1.0.0' },
        paths: {
          '/a': {
            summary: 'not an operation',
            parameters: [],
            'x-internal': true,
            post: { responses: { '201': { description: 'Created' } } },
            get: { responses: { '200': { description: 'OK' } } },
          },
          '/b': { delete: { responses: { '204': { description: 'No content' } } } },
          // A path item that declares nothing to call contributes no entry, and
          // a non-object one is skipped rather than failing the document.
          '/c': { summary: 'metadata only' },
          '/d': 'not an object',
        },
      }),
    );
    // Methods come out in OPENAPI_OPERATION_METHODS order, not document order,
    // so the same document always generates the same enforcement config.
    assert.deepEqual(spec.paths, [
      { path: '/a', methods: ['GET', 'POST'] },
      { path: '/b', methods: ['DELETE'] },
    ]);
    // `pathCount` still counts every key, including the two with no operations.
    assert.equal(spec.pathCount, 4);
  });

  it('accepts a document at the operation limit and rejects one just over it', () => {
    assert.equal(parseOpenApiSpec(specWithOperations(MAX_SPEC_OPERATIONS)).operationCount, 3_000);

    const failure = expectSpecInvalid(() =>
      parseOpenApiSpec(specWithOperations(MAX_SPEC_OPERATIONS + 1)),
    );
    assert.match(failure.message, OPERATION_LIMIT_EXCEEDED);
    assert.deepEqual(failure.details, {
      field: 'paths',
      operations: MAX_SPEC_OPERATIONS + 1,
      limit: MAX_SPEC_OPERATIONS,
    });
  });

  it('counts the operations each path resolves to through Path Item references', () => {
    // 1,499 paths share one Path Item of two operations, and one path declares
    // two of its own: exactly the limit once resolved, though only one path
    // declares a method key itself.
    const shared = (extra: number): string => {
      const paths: Record<string, unknown> = { '/own': { get: OPERATION, post: OPERATION } };
      for (let index = 0; index < MAX_SPEC_OPERATIONS / 2 - 1 + extra; index += 1) {
        paths[`/shared/${index}`] = { $ref: '#/components/pathItems/Shared' };
      }
      return JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Shared', version: '1.0.0' },
        paths,
        components: { pathItems: { Shared: { get: OPERATION, post: OPERATION } } },
      });
    };

    const accepted = parseOpenApiSpec(shared(0));
    assert.equal(accepted.operationCount, MAX_SPEC_OPERATIONS);
    // The routes Edge's importer generates for a referenced path.
    assert.deepEqual(accepted.paths[1], { path: '/shared/0', methods: ['GET', 'POST'] });

    const failure = expectSpecInvalid(() => parseOpenApiSpec(shared(1)));
    assert.match(failure.message, RESOLVED_OPERATION_LIMIT_EXCEEDED);
    assert.deepEqual(failure.details, {
      field: 'paths',
      operations: MAX_SPEC_OPERATIONS + 2,
      limit: MAX_SPEC_OPERATIONS,
    });
  });

  it('reads a referenced Path Item through its chain, the outermost member winning', () => {
    const spec = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Chains', version: '1.0.0' },
        paths: {
          '/a': { get: OPERATION },
          // Into `paths`, with a sibling operation on the reference.
          '/alias': { $ref: '#/paths/~1a', delete: OPERATION },
          // Into `webhooks`, then on into `components.pathItems`.
          '/hook': { $ref: '#/webhooks/Hook' },
          // A specification extension among the paths: its `$ref` is data.
          'x-notes': { $ref: 'notes.yaml#/anything' },
        },
        webhooks: { Hook: { $ref: '#/components/pathItems/Item' } },
        components: { pathItems: { Item: { put: OPERATION, patch: OPERATION } } },
      }),
    );
    assert.equal(spec.operationCount, 5);
    assert.deepEqual(spec.paths, [
      { path: '/a', methods: ['GET'] },
      { path: '/alias', methods: ['GET', 'DELETE'] },
      { path: '/hook', methods: ['PUT', 'PATCH'] },
    ]);
  });

  it('refuses a path whose Path Item reference cannot be followed', () => {
    // `I0` to `I<length - 1>`, each referencing the next, the last inline:
    // a path referencing `I0` follows `length` references.
    const chain = (length: number): Record<string, unknown> => {
      const items: Record<string, unknown> = {};
      for (let index = 0; index < length - 1; index += 1) {
        items[`I${index}`] = { $ref: `#/components/pathItems/I${index + 1}` };
      }
      items[`I${length - 1}`] = { get: OPERATION };
      return items;
    };
    const loop = { Loop: { $ref: '#/components/pathItems/Loop' } };
    const cases: [string, unknown, Record<string, unknown>][] = [
      ['cyclic', '#/components/pathItems/Loop', loop],
      ['dangling', '#/components/pathItems/Missing', {}],
      ['external', 'shared.yaml#/components/pathItems/Item', {}],
      ['outside the Path Item containers', '#/components/schemas/Item', {}],
      ['not a string', 42, {}],
      // 33 references: one past the 32 Edge follows.
      ['too long', '#/components/pathItems/I0', chain(33)],
    ];
    for (const [label, $ref, pathItems] of cases) {
      const text = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Broken', version: '1.0.0' },
        paths: { '/ok': { get: OPERATION }, '/broken': { $ref, get: OPERATION } },
        components: { pathItems, schemas: { Item: { get: OPERATION } } },
      });
      const failure = expectSpecInvalid(() => parseOpenApiSpec(text));
      assert.match(failure.message, UNFOLLOWABLE_PATH_ITEM, label);
      assert.deepEqual(
        failure.details,
        { field: 'paths', path: '/broken', reason: 'unresolvable_path_item_ref' },
        label,
      );
    }

    // The longest chain Edge follows, 32 references, is accepted.
    const longest = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Long', version: '1.0.0' },
      paths: { '/long': { $ref: '#/components/pathItems/I0' } },
      components: { pathItems: chain(32) },
    });
    assert.equal(parseOpenApiSpec(longest).operationCount, 1);
  });

  it('charges a shared Path Item at every path that references it', () => {
    // One operation of 100 response entries, shared by `count` paths: 100
    // units a path, as an inline copy at each would cost.
    const responses = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`${200 + index}`, { description: 'OK' }]),
    );
    const sharing = (count: number) => {
      const paths: Record<string, unknown> = {};
      for (let index = 0; index < count; index += 1) {
        paths[`/p${index}`] = { $ref: '#/components/pathItems/Shared' };
      }
      const components = { pathItems: { Shared: { get: { responses } } } };
      return { document: { paths, components }, paths };
    };

    const atLimit = sharing(MAX_SPEC_RENDER_UNITS / 100);
    assertRenderCost(atLimit.document, atLimit.paths);

    const overLimit = sharing(MAX_SPEC_RENDER_UNITS / 100 + 1);
    const failure = expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: 0,
      parameters: 0,
      media_types: 0,
      responses: MAX_SPEC_RENDER_UNITS + 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('charges one unit per tag entry at every operation that carries it', () => {
    // The viewer lists an operation once under each of its tags, so a shared
    // operation with many tags costs its tags at every path that reaches it.
    const tags = Array.from({ length: 100 }, (_, index) => `tag-${index}`);
    const sharing = (count: number) => {
      const paths: Record<string, unknown> = {};
      for (let index = 0; index < count; index += 1) {
        paths[`/p${index}`] = { $ref: '#/components/pathItems/Tagged' };
      }
      const components = { pathItems: { Tagged: { get: { tags } } } };
      return { document: { paths, components }, paths };
    };

    const atLimit = sharing(MAX_SPEC_RENDER_UNITS / 100);
    assertRenderCost(atLimit.document, atLimit.paths);

    const overLimit = sharing(MAX_SPEC_RENDER_UNITS / 100 + 1);
    const failure = expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    assert.match(failure.message, TAG_ENTRY_COUNTS);
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: 0,
      parameters: 0,
      media_types: 0,
      responses: 0,
      tags: MAX_SPEC_RENDER_UNITS + 100,
      units: MAX_SPEC_RENDER_UNITS + 100,
      limit: MAX_SPEC_RENDER_UNITS,
    });

    // Inline, one operation's tags are charged the same way.
    const many = Array.from({ length: MAX_SPEC_RENDER_UNITS + 1 }, () => 't');
    const inline = { '/a': { get: { tags: many } } };
    const inlineFailure = expectSpecInvalid(() => assertRenderCost({ paths: inline }, inline));
    assert.equal((inlineFailure.details as { tags: number }).tags, MAX_SPEC_RENDER_UNITS + 1);
  });

  it('reads a shared Path Item parameter list once, however many paths reference it', () => {
    // A Path Item of parameters and no operation costs no render unit, so
    // reading its list again at every path that references it would be work
    // nothing pays for: 2,000 paths times this list is twenty million reads.
    const parameters = Array.from({ length: 10_000 }, () => ({}));
    const sharing = (shared: unknown[]) => {
      const paths: Record<string, unknown> = {};
      for (let index = 0; index < MAX_SPEC_PATHS; index += 1) {
        paths[`/p${index}`] = { $ref: '#/components/pathItems/Shared' };
      }
      const components = { pathItems: { Shared: { parameters: shared } } };
      return { document: { paths, components }, paths };
    };

    const { document, paths } = sharing(parameters);
    const stats = {
      contentWalks: 0,
      schemaWalks: 0,
      schemaRefLookups: 0,
      parameterEntryReads: 0,
    };
    assertRenderCost(document, paths, stats);
    assert.equal(stats.parameterEntryReads, parameters.length);

    // Read once is still read: a name over the limit in the shared list is
    // refused, though no operation sits beneath it.
    const named = sharing([
      { name: 'n'.repeat(MAX_OPENAPI_PARAMETER_NAME_LENGTH + 1), in: 'query' },
    ]);
    const failure = expectSpecInvalid(() => assertRenderCost(named.document, named.paths));
    assert.equal((failure.details as { reason: string }).reason, 'parameter_name_too_long');
  });

  it('accepts a document at the path limit and rejects one just over it', () => {
    // One operation per path, so only the path ceiling can be the one that trips.
    assert.equal(parseOpenApiSpec(specWithPaths(MAX_SPEC_PATHS)).pathCount, 2_000);

    const failure = expectSpecInvalid(() => parseOpenApiSpec(specWithPaths(MAX_SPEC_PATHS + 1)));
    assert.match(failure.message, PATH_LIMIT_EXCEEDED);
    assert.deepEqual(failure.details, {
      field: 'paths',
      paths: MAX_SPEC_PATHS + 1,
      limit: MAX_SPEC_PATHS,
    });
  });

  it('accepts a document at the render ceiling and rejects one just over it', () => {
    // Everything the viewer walks and neither the path nor the operation count
    // sees: one operation, one path, and a response schema whose expansion is
    // what a reader actually pays for.
    const atLimit = renderCostSpec((MAX_SPEC_RENDER_UNITS - 14) / 2);
    assert.ok(Buffer.byteLength(atLimit, 'utf8') < MAX_SPEC_BYTES);
    assert.equal(parseOpenApiSpec(atLimit).operationCount, 1);

    const overLimit = renderCostSpec((MAX_SPEC_RENDER_UNITS - 14) / 2 + 1);
    assert.ok(Buffer.byteLength(overLimit, 'utf8') < MAX_SPEC_BYTES);
    const failure = expectSpecInvalid(() => parseOpenApiSpec(overLimit));
    assert.match(failure.message, SCHEMA_NODE_COUNTS);
    assert.match(failure.message, MORE_THAN_100000_DOCUMENTATION);
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 11,
      parameters: 6,
      media_types: 5,
      responses: 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('charges primitive schema entries to the render ceiling', () => {
    // The response entry and its media type, the schema node, and a wrapper and
    // a primitive schema per entry: 3 + 2N.
    const booleans = (count: number): unknown[] => Array.from({ length: count }, () => true);
    const atLimit = respondingWith({ oneOf: booleans(49_998) });
    assertRenderCost(atLimit.document, atLimit.paths);

    const overLimit = respondingWith({ oneOf: booleans(49_999) });
    const failure = expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 1,
      parameters: 0,
      media_types: 1,
      responses: 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });

    // A component no operation reaches is never rendered, so it costs nothing.
    const unreached = { components: { schemas: { Wide: { oneOf: booleans(60_000) } } } };
    assertRenderCost(unreached, {});
  });

  it('charges anyOf and allOf entries when no earlier composition keyword is declared', () => {
    const document = { components: { schemas: {} } };
    assert.equal(schemaRenderUnits({ anyOf: [{ type: 'string' }, false] }, document), 5);
    assert.equal(schemaRenderUnits({ allOf: [{ type: 'object' }, true, {}] }, document), 7);
    assert.equal(schemaRenderUnits({ oneOf: [{}], anyOf: [{}, {}], allOf: [{}] }, document), 3);

    // The same ceiling as oneOf: 3 + 2N units.
    for (const keyword of ['anyOf', 'allOf']) {
      const entries = (count: number): unknown[] => Array.from({ length: count }, () => true);
      const atLimit = respondingWith({ [keyword]: entries(49_998) });
      assertRenderCost(atLimit.document, atLimit.paths);
      const overLimit = respondingWith({ [keyword]: entries(49_999) });
      expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    }
  });

  it('charges a schema reference, its resolved schema and enum chips', () => {
    // Each reference costs its row and its target's, and each target the rest
    // of itself once: the response entry and media type (2), the schema node
    // (1), the wrapper and the reference (3), `Referenced` resolving `Target`
    // (1), `Target`'s enum chip (1), and a wrapper and a primitive per entry.
    const schemas = {
      Referenced: { $ref: '#/components/schemas/Target' },
      Target: { type: 'string', enum: ['active'] },
    };
    const oneOf = (entryCount: number): unknown[] => [
      { $ref: '#/components/schemas/Referenced' },
      ...Array.from({ length: entryCount }, () => true),
    ];

    const atLimit = respondingWith({ oneOf: oneOf(49_996) }, schemas);
    assertRenderCost(atLimit.document, atLimit.paths);
    const overLimit = respondingWith({ oneOf: oneOf(49_997) }, schemas);
    const failure = expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 1,
      parameters: 0,
      media_types: 1,
      responses: 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('counts primitive property, item, parameter and media schemas', () => {
    // A parameter row and its primitive schema (2), the response entry (1),
    // two media types (2), a primitive media schema (1), and a composition
    // whose first entry has a primitive property and a null `items` (7) ahead
    // of N primitive entries (2N): 13 + 2N.
    const paths = (wideCount: number): Record<string, unknown> => ({
      '/a': {
        get: {
          parameters: [{ name: 'filter', in: 'query', schema: false }],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { properties: { primitive: false }, items: null },
                      ...Array.from({ length: wideCount }, () => false),
                    ],
                  },
                },
                'text/plain': { schema: true },
              },
            },
          },
        },
      },
    });

    const atLimit = paths(49_993);
    assertRenderCost({ paths: atLimit }, atLimit);
    const overLimit = paths(49_994);
    const failure = expectSpecInvalid(() => assertRenderCost({ paths: overLimit }, overLimit));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 3,
      parameters: 1,
      media_types: 2,
      responses: 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('stops reading schema siblings as soon as their cost exceeds the ceiling', () => {
    const propertyCount = MAX_SPEC_RENDER_UNITS + 10;
    const properties = Object.fromEntries(
      Array.from({ length: propertyCount }, (_, index) => [`p${index}`, {}]),
    );
    let reads = 0;
    const guardedProperties = new Proxy(properties, {
      get(target, property, receiver) {
        if (typeof property === 'string') reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const { document, paths } = respondingWith({ properties: guardedProperties });

    expectSpecInvalid(() => assertRenderCost(document, paths));
    // The response entry, its media type and the schema node leave room for
    // 49,998 properties at two units each; the next one is the last read.
    assert.equal(reads, 49_999);
    assert.ok(reads < propertyCount);
  });

  it('accepts hundreds of operations with ordinary schemas under the render ceiling', () => {
    const properties: Record<string, unknown> = {};
    for (let index = 0; index < 12; index += 1) {
      properties[`field${index}`] = {
        type: index % 2 === 0 ? 'string' : 'integer',
        description: `A typical field ${index}`,
        enum: index % 2 === 0 ? ['open', 'closed'] : undefined,
      };
    }
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 300; index += 1) {
      paths[`/records/${index}`] = {
        get: {
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } },
            },
          },
        },
      };
    }
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Records', version: '1.0.0' },
      paths,
      components: { schemas: { Record: { type: 'object', properties } } },
    };

    assert.equal(parseOpenApiSpec(JSON.stringify(spec)).operationCount, 300);
  });

  it('accepts a connected component graph that five hundred operations reference', () => {
    // Every component names others, several of them in both directions, so the
    // viewer expands the graph under every operation that reaches it. Charged
    // in full at every reference, to the viewer's depth limit, this document
    // would be many times over the ceiling; each schema object is walked once
    // instead, and each target charged once.
    const ref = (name: string): Record<string, unknown> => ({
      $ref: `#/components/schemas/${name}`,
    });
    const list = (name: string): Record<string, unknown> => ({ type: 'array', items: ref(name) });
    const object = (properties: Record<string, unknown>): Record<string, unknown> => ({
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', format: 'int64', description: 'Unique identifier' },
        created_at: { type: 'string', format: 'date-time' },
        ...properties,
      },
    });
    const text = { type: 'string', description: 'Free text' };
    const schemas = {
      User: object({
        login: text,
        email: { type: 'string', format: 'email' },
        role: { type: 'string', enum: ['admin', 'member', 'guest'] },
        organization: ref('Organization'),
        repositories: list('Repository'),
      }),
      Organization: object({
        name: text,
        owner: ref('User'),
        members: list('User'),
        repositories: list('Repository'),
      }),
      Repository: object({
        name: text,
        visibility: { type: 'string', enum: ['public', 'private', 'internal'] },
        owner: ref('User'),
        organization: ref('Organization'),
        issues: list('Issue'),
        milestones: list('Milestone'),
      }),
      Issue: object({
        title: text,
        state: { type: 'string', enum: ['open', 'closed'] },
        repository: ref('Repository'),
        author: ref('User'),
        assignees: list('User'),
        milestone: ref('Milestone'),
        labels: list('Label'),
        comments: list('Comment'),
      }),
      Milestone: object({ title: text, creator: ref('User'), issues: list('Issue') }),
      Label: object({ name: text, color: { type: 'string', pattern: '^[0-9a-f]{6}$' } }),
      Comment: object({ body: text, author: ref('User'), issue: ref('Issue') }),
      Error: {
        type: 'object',
        properties: { code: { type: 'string' }, message: text },
      },
    };
    const names = ['User', 'Organization', 'Repository', 'Issue', 'Milestone'];
    const page = [
      { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } },
      { name: 'per_page', in: 'query', schema: { type: 'integer', maximum: 100 } },
    ];
    const paths: Record<string, unknown> = {};
    for (let version = 0; version < 25; version += 1) {
      for (const name of names) {
        const collection = `/v${version}/${name.toLowerCase()}s`;
        paths[collection] = {
          get: {
            parameters: page,
            responses: { '200': jsonResponse(list(name)), default: jsonResponse(ref('Error')) },
          },
          post: {
            requestBody: { content: { 'application/json': { schema: ref(name) } } },
            responses: { '201': jsonResponse(ref(name)), default: jsonResponse(ref('Error')) },
          },
        };
        paths[`${collection}/{id}`] = {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
          get: {
            responses: { '200': jsonResponse(ref(name)), '404': jsonResponse(ref('Error')) },
          },
          patch: {
            requestBody: { content: { 'application/json': { schema: ref(name) } } },
            responses: { '200': jsonResponse(ref(name)), '404': jsonResponse(ref('Error')) },
          },
        };
      }
    }
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Connected', version: '1.0.0' },
      paths,
      components: { schemas },
    };

    assert.equal(parseOpenApiSpec(JSON.stringify(spec)).operationCount, 500);
    const stats = {
      contentWalks: 0,
      schemaWalks: 0,
      schemaRefLookups: 0,
      parameterEntryReads: 0,
    };
    assertRenderCost(spec, paths, stats);
    // One lookup per distinct reference string, whichever operation uses it.
    assert.equal(stats.schemaRefLookups, Object.keys(schemas).length);
  });

  it('resolves each schema reference string once, however many schemas use it', () => {
    const properties: Record<string, unknown> = {};
    for (let index = 0; index < 5_000; index += 1) {
      properties[`p${index}`] = { $ref: '#/components/schemas/Target' };
    }
    const target = { Target: { type: 'object', properties: { id: { type: 'string' } } } };
    const { document, paths } = respondingWith({ type: 'object', properties }, target);

    const stats = {
      contentWalks: 0,
      schemaWalks: 0,
      schemaRefLookups: 0,
      parameterEntryReads: 0,
    };
    assertRenderCost(document, paths, stats);
    assert.equal(stats.schemaRefLookups, 1);
    // The root, five thousand references, and the target and its property:
    // each walked once, the target's subtree not at every reference to it.
    assert.equal(stats.schemaWalks, 5_003);
  });

  it('refuses a $ref longer than the reference length limit before resolving it', () => {
    const prefix = '#/components/schemas/';
    const key = 'k'.repeat(MAX_OPENAPI_REF_LENGTH - prefix.length);
    const schemas = { [key]: { type: 'string' }, [`${key}k`]: { type: 'string' } };
    const longest = `${prefix}${key}`;
    assert.equal(longest.length, MAX_OPENAPI_REF_LENGTH);
    assert.equal(schemaRenderUnits({ $ref: longest }, { components: { schemas } }), 2);

    const tooLong = `${longest}k`;
    const expected = {
      field: 'paths',
      reason: 'ref_too_long',
      length: MAX_OPENAPI_REF_LENGTH + 1,
      limit: MAX_OPENAPI_REF_LENGTH,
    };
    const inSchema = respondingWith({ $ref: tooLong }, schemas);
    const failure = expectSpecInvalid(() => assertRenderCost(inSchema.document, inSchema.paths));
    assert.match(failure.message, OVER_2048_CHARACTERS);
    assert.deepEqual(failure.details, expected);

    const inParameter = { '/a': { get: { parameters: [{ $ref: tooLong }], responses: {} } } };
    assert.deepEqual(
      expectSpecInvalid(() => assertRenderCost({ paths: inParameter }, inParameter)).details,
      expected,
    );
  });

  it('refuses a parameter name longer than the limit, wherever it is listed', () => {
    const limit = MAX_OPENAPI_PARAMETER_NAME_LENGTH;
    const atLimit = 'n'.repeat(limit);
    const tooLong = `${atLimit}n`;
    const components = { parameters: { Long: { name: tooLong, in: 'header' } } };
    const accepted = { '/a': { get: { parameters: [{ name: atLimit, in: 'query' }] } } };
    assertRenderCost({ paths: accepted, components }, accepted);

    // In an operation's list, behind a reference, and on a path item with no
    // operation beneath it.
    const refused: Record<string, unknown>[] = [
      { '/a': { get: { parameters: [{ name: tooLong, in: 'query' }] } } },
      { '/a': { get: { parameters: [{ $ref: '#/components/parameters/Long' }] } } },
      { '/a': { parameters: [{ name: tooLong, in: 'query' }] } },
    ];
    for (const paths of refused) {
      const failure = expectSpecInvalid(() => assertRenderCost({ paths, components }, paths));
      assert.match(failure.message, OVER_1024_CHARACTERS);
      assert.deepEqual(failure.details, {
        field: 'paths',
        reason: 'parameter_name_too_long',
        length: limit + 1,
        limit,
      });
    }
  });

  it('refuses a parameter `in` longer than the limit, wherever it is listed', () => {
    const limit = MAX_OPENAPI_PARAMETER_IN_LENGTH;
    const atLimit = 'q'.repeat(limit);
    const tooLong = `${atLimit}q`;
    const components = { parameters: { Odd: { name: 'id', in: tooLong } } };
    const accepted = { '/a': { get: { parameters: [{ name: 'id', in: atLimit }] } } };
    assertRenderCost({ paths: accepted, components }, accepted);

    const refused: Record<string, unknown>[] = [
      { '/a': { get: { parameters: [{ name: 'id', in: tooLong }] } } },
      { '/a': { get: { parameters: [{ $ref: '#/components/parameters/Odd' }] } } },
      { '/a': { parameters: [{ name: 'id', in: tooLong }] } },
    ];
    for (const paths of refused) {
      const failure = expectSpecInvalid(() => assertRenderCost({ paths, components }, paths));
      assert.match(failure.message, OVER_64_CHARACTERS);
      assert.deepEqual(failure.details, {
        field: 'paths',
        reason: 'parameter_in_too_long',
        length: limit + 1,
        limit,
      });
    }
  });

  it('charges path-item parameter rows under every operation and their schemas once', () => {
    // Three operations list the one path-item parameter: three rows, and its
    // schema of N empty properties (1 + 2N) charged once: 4 + 2N.
    const paths = (propertyCount: number): Record<string, unknown> => {
      const properties: Record<string, unknown> = {};
      for (let index = 0; index < propertyCount; index += 1) properties[`p${index}`] = {};
      const schema = { type: 'object', properties };
      return {
        '/a': {
          parameters: [{ name: 'filter', in: 'query', schema }],
          get: { responses: {} },
          put: { responses: {} },
          delete: { responses: {} },
        },
      };
    };

    const atLimit = paths(49_998);
    assertRenderCost({ paths: atLimit }, atLimit);
    // The schema is charged under the first operation, which fills the
    // allowance; the second operation's row is the unit past it.
    const overLimit = paths(49_999);
    const failure = expectSpecInvalid(() => assertRenderCost({ paths: overLimit }, overLimit));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 1,
      parameters: 2,
      media_types: 0,
      responses: 0,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('charges an inline path-item parameter schema at every path that reaches it', () => {
    // Two paths reference one Path Item of one operation and one inline
    // parameter whose schema has N empty properties: a row and the schema
    // (1 + 2N) at each path, as an inline copy at each would cost: 4 + 4N.
    const sharing = (propertyCount: number) => {
      const properties: Record<string, unknown> = {};
      for (let index = 0; index < propertyCount; index += 1) properties[`p${index}`] = {};
      const schema = { type: 'object', properties };
      const paths = {
        '/a': { $ref: '#/components/pathItems/Shared' },
        '/b': { $ref: '#/components/pathItems/Shared' },
      };
      const shared = {
        parameters: [{ name: 'filter', in: 'query', schema }],
        get: { responses: {} },
      };
      return { document: { paths, components: { pathItems: { Shared: shared } } }, paths };
    };

    const atLimit = sharing(24_999);
    assertRenderCost(atLimit.document, atLimit.paths);
    // The first path's row and schema, then the second path's row: the second
    // schema is the charge that crosses the ceiling.
    const overLimit = sharing(25_000);
    const failure = expectSpecInvalid(() => assertRenderCost(overLimit.document, overLimit.paths));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 1,
      parameters: 2,
      media_types: 0,
      responses: 0,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('charges a referenced parameter for the object it names, once', () => {
    // Twenty references to one wide component parameter, with nothing inline
    // and no `components.schemas`: the target's schema is charged at the first
    // reference and every entry costs one parameter. Charging each reference in
    // full would put even the accepted document twenty times over the ceiling.
    const referencing = (propertyCount: number): string => {
      const properties: Record<string, unknown> = {};
      for (let index = 0; index < propertyCount; index += 1) properties[`p${index}`] = {};
      return JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Referenced', version: '1.0.0' },
        paths: {
          '/a': {
            get: {
              parameters: Array.from({ length: 20 }, () => ({
                $ref: '#/components/parameters/Wide',
              })),
              responses: { '200': { description: 'OK' } },
            },
          },
        },
        components: {
          parameters: {
            Wide: { name: 'filter', in: 'query', schema: { type: 'object', properties } },
          },
        },
      });
    };

    // The schema object and each property wrapper/value: 2N + 1, plus twenty
    // parameters and the one response.
    const atLimit = referencing((MAX_SPEC_RENDER_UNITS - 22) / 2);
    assert.ok(Buffer.byteLength(atLimit, 'utf8') < MAX_SPEC_BYTES);
    assert.equal(parseOpenApiSpec(atLimit).operationCount, 1);

    const failure = expectSpecInvalid(() =>
      parseOpenApiSpec(referencing((MAX_SPEC_RENDER_UNITS - 22) / 2 + 1)),
    );
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: MAX_SPEC_RENDER_UNITS - 19,
      parameters: 20,
      media_types: 0,
      responses: 0,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('enumerates a referenced response once however many responses name it', () => {
    // One response with a thousand media types, named by five thousand
    // responses: charged in full at every reference this would be five million
    // units, and enumerating it at every reference would be five million steps.
    // Each reference still costs its own response entry: ten thousand in all.
    const content: Record<string, unknown> = {};
    for (let index = 0; index < 1_000; index += 1) {
      content[`application/vnd.x${index}+json`] = { schema: { type: 'string' } };
    }
    const responses: Record<string, unknown> = {};
    for (let index = 0; index < 5_000; index += 1) {
      responses[`x-${index}`] = { $ref: '#/components/responses/Wide' };
    }
    const document = {
      openapi: '3.1.0',
      info: { title: 'Referenced', version: '1.0.0' },
      paths: {
        '/a': { get: { responses } },
        '/b': { post: { requestBody: { $ref: '#/components/responses/Wide' }, responses } },
      },
      components: { responses: { Wide: { description: 'Wide', content } } },
    };

    const stats = {
      contentWalks: 0,
      schemaWalks: 0,
      schemaRefLookups: 0,
      parameterEntryReads: 0,
    };
    assertRenderCost(document, document.paths, stats);
    assert.equal(stats.contentWalks, 1);

    // Request bodies and responses share one charged set: the same object
    // named as both is charged once, at its first reference, and the request
    // body that names it again costs nothing more.
    assert.equal(parseOpenApiSpec(JSON.stringify(document)).operationCount, 2);
  });

  it('stops counting at the first charge past the ceiling', () => {
    // Every operation carries its own inline wide body, so the document is far
    // over the ceiling; the count stops at the operation that crosses it, the
    // hundredth, whose response entry and thousand media types make 1,001 each.
    const content: Record<string, unknown> = {};
    for (let index = 0; index < 1_000; index += 1) content[`application/vnd.x${index}+json`] = {};
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 1_000; index += 1) {
      paths[`/p${index}`] = { get: { responses: { '200': { description: 'OK', content } } } };
    }
    const document = { openapi: '3.1.0', info: { title: 'Wide', version: '1.0.0' }, paths };

    const stats = {
      contentWalks: 0,
      schemaWalks: 0,
      schemaRefLookups: 0,
      parameterEntryReads: 0,
    };
    const failure = expectSpecInvalid(() => assertRenderCost(document, paths, stats));
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: 0,
      parameters: 0,
      media_types: 100_000,
      responses: 100,
      tags: 0,
      units: 100_100,
      limit: MAX_SPEC_RENDER_UNITS,
    });
    // One `content` map shared by every body, as a YAML anchor would share it:
    // each inline occurrence is charged, but the map is enumerated only once.
    assert.equal(stats.contentWalks, 1);
  });

  it('charges response entries that declare nothing, so an aliased map cannot repeat free', () => {
    // One anchored `responses` map of empty entries, aliased by three more
    // operations: no content, no schema, and nothing but entries to walk. Free
    // entries would let a 2 MiB document repeat a map this size a hundred times.
    const entries = Array.from({ length: 30_000 }, (_, index) => `        r${index}: {}`);
    const operation = (path: string, responses: string): string[] => [
      `  ${path}:`,
      '    get:',
      `      responses: ${responses}`,
    ];
    const yaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Aliased',
      '  version: 1.0.0',
      'paths:',
      ...operation('/a', '&r'),
      ...entries,
      ...operation('/b', '*r'),
      ...operation('/c', '*r'),
      ...operation('/d', '*r'),
    ].join('\n');
    assert.ok(Buffer.byteLength(yaml, 'utf8') < MAX_SPEC_BYTES);

    const failure = expectSpecInvalid(() => parseOpenApiSpec(yaml));
    // Counting stops at the entry that crosses the ceiling, in the fourth map.
    assert.deepEqual(failure.details, {
      field: 'paths',
      reason: 'too_much_to_render',
      schema_nodes: 0,
      parameters: 0,
      media_types: 0,
      responses: MAX_SPEC_RENDER_UNITS + 1,
      tags: 0,
      units: MAX_SPEC_RENDER_UNITS + 1,
      limit: MAX_SPEC_RENDER_UNITS,
    });
  });

  it('rejects an operation flood that is well inside MAX_SPEC_BYTES', () => {
    // The shape the size cap alone does not stop: a server-valid document with
    // tens of thousands of minimal operations, which the SPA renders one card
    // at a time.
    const flood = specWithOperations(30_000);
    assert.ok(Buffer.byteLength(flood, 'utf8') < MAX_SPEC_BYTES);
    assert.match(expectSpecInvalid(() => parseOpenApiSpec(flood)).message, MORE_THAN);
  });
});

describe('schema render units', () => {
  // The same table SchemaView.test.tsx renders, so the server's count and the
  // viewer's spend are checked against one set of numbers.
  it('counts every shared fixture schema as the viewer spends on it', () => {
    for (const { name, schema, units } of renderUnits.cases) {
      assert.equal(schemaRenderUnits(schema, renderUnits.document), units, name);
    }
  });

  it('counts what the shared fixture records where the viewer spends differently', () => {
    for (const { name, schema, server } of renderUnits.divergences) {
      assert.equal(schemaRenderUnits(schema, renderUnits.document), server, name);
    }
  });
});

describe('upstream URL parsing', () => {
  it('accepts absolute http and https URLs only', () => {
    assert.equal(parseUpstreamUrl('https://example.com')?.scheme, 'https');
    assert.equal(parseUpstreamUrl('http://example.com:9000')?.port, 9000);
    assert.equal(parseUpstreamUrl('ftp://example.com'), null);
    assert.equal(parseUpstreamUrl('/relative'), null);
    assert.equal(parseUpstreamUrl(''), null);
  });

  it('is formatted as the shared canonical form the length limit measures (#917)', () => {
    for (const url of [
      'https://API.example.com',
      'http://example.com:9000/v1//',
      'https://[2606:4700:4700::1111]/a b?x=1#y',
    ]) {
      const parsed = parseUpstreamUrl(url);
      assert.ok(parsed);
      assert.equal(formatUpstreamUrl(parsed), canonicalUpstreamUrl(url));
    }
  });

  it('strips the brackets from an IPv6 literal, which Edge does not accept', () => {
    assert.equal(parseUpstreamUrl('https://[::1]:8443')?.host, '::1');
    assert.equal(parseUpstreamUrl('https://[2606:4700:4700::1111]')?.host, '2606:4700:4700::1111');
  });

  it('yields a base path Edge accepts as `backend_path`', () => {
    // Edge v1.2.0 refuses `?`, `#` and whitespace in it. The URL parser splits
    // off the query and the fragment and percent-encodes the rest.
    for (const [url, basePath] of [
      ['https://example.com/v1/?key=value#part', '/v1'],
      ['https://example.com/a b/\u3000c', '/a%20b/%E3%80%80c'],
      ['https://example.com/?key=value', null],
    ] as const) {
      const parsed = parseUpstreamUrl(url)?.basePath;
      assert.equal(parsed, basePath, url);
      assert.ok(parsed == null || BACKEND_PATH_PREFIX.test(parsed), url);
    }
  });

  it('rejects embedded credentials and lower-cases the host', () => {
    assert.equal(parseUpstreamUrl('https://user:pw@example.com'), null);
    assert.equal(parseUpstreamUrl('https://API.Example.COM/v1')?.host, 'api.example.com');
  });

  it('parses private destinations; policy is applied separately', () => {
    // The parser is policy-free so a pinned API can still store a document
    // whose servers[0] is internal. `assertUpstreamAllowed` is the gate.
    assert.equal(parseUpstreamUrl('http://10.0.0.1')?.host, '10.0.0.1');
    assert.equal(parseUpstreamUrl('http://host.docker.internal:8081')?.port, 8081);
  });
});

describe('upstream destination policy', () => {
  const PRIVATE_HOSTS = [
    '127.0.0.1',
    '127.8.8.8',
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    // Azure's platform address: one host in otherwise public space (Edge v1.2.0).
    '168.63.129.16',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.0',
    '192.0.0.1',
    '192.0.0.8',
    '192.0.0.11',
    '192.0.0.255',
    // TEST-NET-1, deprecated 6to4 relay, TEST-NET-2, TEST-NET-3.
    '192.0.2.1',
    '192.88.99.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.10',
    '224.0.0.1',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:198.51.100.1',
    '::ffff:168.63.129.16',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    'ff02::1',
    // Discard-only (100::/64) and dummy prefix (100:0:0:1::/64).
    '100::1',
    '100:0:0:1::1',
    // Documentation (2001:db8::/32).
    '2001:db8::1',
    // Non-global IETF protocol assignments inside 2001::/23.
    '2001::1',
    '2001:1::',
    '2001:1::4',
    '2001:2::1',
    '2001:4:113::1',
    '2001:10::1',
    '2001:40::1',
    '2001:1ff::1',
    // Site-local fec0::/10 (deprecated, never global).
    'fec0::1',
    'feff::1',
    // NAT64 well-known prefix carrying a private/reserved IPv4 address, in both spellings.
    '64:ff9b::a00:1',
    '64:ff9b::10.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::168.63.129.16',
    '64:ff9b::203.0.113.10',
    // Local-use NAT64 and the rest of 64:ff9b::/32, whatever they embed.
    '64:ff9b:1::a00:1',
    '64:ff9b:1::5db8:d822',
    '64:ff9b:0:0:1::5db8:d822',
    // Deprecated 6to4 (2002::/16), regardless of embedded IPv4 address.
    '2002:a00:1::1',
    '2002:c0a8:101::',
    '2002:7f00:1::1',
    '2002::1',
    '2002:c000:0201::1',
    '2002:5db8:d822::1',
    // IPv4-mapped in its uncompressed and hex spellings.
    '0:0:0:0:0:ffff:a00:1',
    '::ffff:a00:1',
    // Deprecated IPv4-compatible and SIIT-translated forms, even of a public address.
    '::10.0.0.1',
    '::93.184.216.34',
    '::ffff:0:5db8:d822',
    'localhost',
    'app.localhost',
    'service.internal',
    'host.docker.internal',
    'printer.local',
    'router.home.arpa',
    // DNS-equivalent spellings: a trailing root label or letter case must not
    // slip a name past the suffix list.
    'x.internal.',
    'X.INTERNAL',
    'localhost.',
  ];
  const PUBLIC_HOSTS = [
    '93.184.216.34',
    '172.32.0.1',
    '100.128.0.1',
    // The neighbours of the refused 168.63.129.16.
    '168.63.129.15',
    '168.63.129.17',
    // Public ranges inside 192.0.0.0/16 and globally reachable anycast in 192.0.0.0/24.
    '192.0.78.24',
    '192.0.1.1',
    '192.0.3.1',
    '192.0.0.9',
    '192.0.0.10',
    '2606:4700:4700::1111',
    '100:0:0:2::1',
    // Globally reachable more-specific assignments inside 2001::/23, plus 2001:200::/23.
    '2001:1::1',
    '2001:1::2',
    '2001:1::3',
    '2001:3::1',
    '2001:4:112::1',
    '2001:20::1',
    '2001:2f::1',
    '2001:30::1',
    '2001:3f::1',
    '2001:200::1',
    // IPv4-mapped and NAT64 transition addresses are judged by the IPv4 address they deliver to.
    '::ffff:93.184.216.34',
    '::ffff:192.0.78.24',
    '0:0:0:0:0:ffff:5db8:d822',
    '64:ff9b::5db8:d822',
    '64:ff9b::93.184.216.34',
    '64:ff9b::192.0.78.24',
    'example.com',
    'api.internal.example.com',
    // The same normalisation must not over-refuse a genuinely public name.
    'API.EXAMPLE.COM.',
    'api.internal.example.com.',
  ];

  it('classifies loopback, private, link-local, multicast and internal names as private', () => {
    for (const host of PRIVATE_HOSTS) assert.equal(isPublicUpstreamHost(host), false, host);
    for (const host of PUBLIC_HOSTS) assert.equal(isPublicUpstreamHost(host), true, host);
  });

  it('refuses a private upstream unless the deployment allows them', async () => {
    const upstream = parseUpstreamUrl('http://169.254.169.254/latest/meta-data');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, { allowPrivate: false, resolve: neverResolve }),
    );
    assert.match(error.message, PRIVATE_UPSTREAMS_MENTION);
    assert.deepEqual(error.details, {
      field: 'upstream_url',
      host: '169.254.169.254',
      reason: 'private_upstream',
    });
    await assertUpstreamAllowed(upstream, { allowPrivate: true, resolve: neverResolve });
  });

  it('always passes a public upstream', async () => {
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    await assertUpstreamAllowed(upstream, {
      allowPrivate: false,
      resolve: resolvesTo([{ address: '93.184.216.34', family: 4 }]),
    });
  });

  it('refuses an upstream that names or resolves to the public gateway origin', async () => {
    const named = parseUpstreamUrl('https://GATEWAY.EXAMPLE.TEST./api');
    assert.ok(named);
    const namedError = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(named, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['https://gateway.example.test/'],
        resolve: neverResolve,
      }),
    );
    assert.equal((namedError.details as { reason?: string }).reason, 'gateway_origin');

    const alias = parseUpstreamUrl('https://gateway-alias.example.test');
    assert.ok(alias);
    const aliasError = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(alias, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['https://gateway.example.test/'],
        resolve: (host) =>
          Promise.resolve([
            {
              address: host.startsWith('gateway') ? '93.184.216.34' : '1.1.1.1',
              family: 4 as const,
            },
          ]),
      }),
    );
    assert.equal((aliasError.details as { reason?: string }).reason, 'gateway_origin');
  });

  it('refuses a mapped or NAT64 literal that embeds the gateway address', async () => {
    // The gateway's public origin is the IPv4 93.184.216.34; an IPv4-mapped or
    // NAT64 literal is textually different but delivers to the same address.
    for (const url of ['http://[::ffff:5db8:d822]/', 'http://[64:ff9b::5db8:d822]/']) {
      const upstream = parseUpstreamUrl(url);
      assert.ok(upstream, url);
      await expectSpecInvalidAsync(() =>
        assertUpstreamAllowed(upstream, {
          allowPrivate: true,
          getGatewayPublicUrls: async () => ['http://93.184.216.34/'],
          resolve: neverResolve,
        }),
      );
    }
  });

  it('refuses an AAAA answer that embeds the gateway address', async () => {
    const upstream = parseUpstreamUrl('https://alias.example.test');
    assert.ok(upstream);
    await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['http://93.184.216.34/'],
        resolve: () => Promise.resolve([{ address: '::ffff:5db8:d822', family: 6 as const }]),
      }),
    );
  });

  it('fails closed when a gateway origin cannot be resolved', async () => {
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['https://gateway.example.test/'],
        resolve: neverResolve,
      }),
    );
    assert.equal((error.details as { reason?: string }).reason, 'gateway_unresolvable');
  });

  it('resolves gateway origins through the gateway resolver, still failing closed', async () => {
    // A hosts-file-only name: the upstream resolver (which skips the hosts
    // file) cannot answer it, and the gateway resolver can.
    const gatewayOnly: UpstreamResolver = async (host) => {
      if (host === 'gateway.hosts-only.test') return [{ address: '10.9.8.7', family: 4 }];
      throw Object.assign(new Error(`no record for ${host}`), { code: 'ENOTFOUND' });
    };
    const distinct = parseUpstreamUrl('https://api.example.com');
    assert.ok(distinct);
    await assertUpstreamAllowed(distinct, {
      allowPrivate: true,
      getGatewayPublicUrls: async () => ['http://gateway.hosts-only.test:9000'],
      resolve: resolvesTo([{ address: '93.184.216.34', family: 4 }]),
      resolveGateway: gatewayOnly,
    });

    const looping = parseUpstreamUrl('http://10.9.8.7:8000');
    assert.ok(looping);
    const loop = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(looping, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['http://gateway.hosts-only.test:9000'],
        resolve: neverResolve,
        resolveGateway: gatewayOnly,
      }),
    );
    assert.equal((loop.details as { reason?: string }).reason, 'gateway_origin');

    const unknown = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(distinct, {
        allowPrivate: true,
        getGatewayPublicUrls: async () => ['http://gateway.missing.test:9000'],
        resolve: resolvesTo([{ address: '93.184.216.34', family: 4 }]),
        resolveGateway: gatewayOnly,
      }),
    );
    assert.equal((unknown.details as { reason?: string }).reason, 'gateway_unresolvable');
  });

  it('reads a localhost gateway origin as loopback without a lookup', async () => {
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    for (const origin of [
      'http://localhost:9000',
      'http://LOCALHOST.:9000',
      'http://edge.localhost',
    ]) {
      await assertUpstreamAllowed(upstream, {
        allowPrivate: false,
        getGatewayPublicUrls: async () => [origin],
        resolve: async (host) => {
          assert.equal(host, 'api.example.com', 'only the upstream is looked up');
          return [{ address: '93.184.216.34', family: 4 }];
        },
        resolveGateway: neverResolve,
      });
    }
  });

  it('treats every loopback and unspecified address as the gateway host', async () => {
    for (const origin of ['http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) {
      for (const url of [
        'http://127.0.0.2:8080',
        'http://0.0.0.0:8080',
        'http://[::1]:8080',
        'http://[::]:8080',
        'http://[::ffff:127.0.0.1]:8080',
        'http://localhost:8080',
      ]) {
        const upstream = parseUpstreamUrl(url);
        assert.ok(upstream, url);
        const error = await expectSpecInvalidAsync(() =>
          assertUpstreamAllowed(upstream, {
            allowPrivate: true,
            getGatewayPublicUrls: async () => [origin],
            resolve: neverResolve,
          }),
        );
        assert.equal((error.details as { reason?: string }).reason, 'gateway_origin', url);
      }
    }

    // A private destination that is not the local host is still allowed.
    const lan = parseUpstreamUrl('http://10.20.30.40:8080');
    assert.ok(lan);
    await assertUpstreamAllowed(lan, {
      allowPrivate: true,
      getGatewayPublicUrls: async () => ['http://127.0.0.1:9000'],
      resolve: neverResolve,
    });
  });

  it('refuses a private upstream as private before the gateway-origin check', async () => {
    const upstream = parseUpstreamUrl('http://[::1]:8080');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, {
        allowPrivate: false,
        getGatewayPublicUrls: async () => ['http://127.0.0.1:9000'],
        resolve: neverResolve,
      }),
    );
    assert.equal((error.details as { reason?: string }).reason, 'private_upstream');
  });

  /** Records per family; a string is the resolver code that query fails with. */
  interface DnsAnswers {
    v4: string[] | string;
    v6: string[] | string;
  }

  /** Replace the nameserver for one test; the returned function sets its answers. */
  function mockDns(t: TestContext): (next: DnsAnswers) => void {
    let answers: DnsAnswers = { v4: 'ENOTFOUND', v6: 'ENOTFOUND' };
    const answer = async (records: string[] | string): Promise<string[]> => {
      if (typeof records === 'string') {
        throw Object.assign(new Error(`query ${records}`), { code: records });
      }
      return records;
    };
    // Installed once per test: Node restores repeated mocks of one method
    // oldest first, which would leave an earlier mock in place afterwards.
    t.mock.method(Resolver.prototype, 'resolve4', () => answer(answers.v4));
    t.mock.method(Resolver.prototype, 'resolve6', () => answer(answers.v6));
    return (next) => {
      answers = next;
    };
  }

  it('shows the policy both address families of a published name', async (t) => {
    const answerDns = mockDns(t);
    const resolve = createUpstreamResolver();
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);

    // A public A record does not excuse a loopback AAAA record.
    answerDns({ v4: ['93.184.216.34'], v6: ['::1'] });
    assert.deepEqual(await resolve('api.example.com'), [
      { address: '93.184.216.34', family: 4 },
      { address: '::1', family: 6 },
    ]);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, { allowPrivate: false, resolve }),
    );
    assert.equal((error.details as { reason?: string }).reason, 'private_upstream');
  });

  it('accepts a name with records in one address family only', async (t) => {
    const answerDns = mockDns(t);
    const resolve = createUpstreamResolver();
    for (const empty of ['ENODATA', 'ENOTFOUND']) {
      answerDns({ v4: ['93.184.216.34'], v6: empty });
      assert.deepEqual(await resolve('v4.example.com'), [{ address: '93.184.216.34', family: 4 }]);
      answerDns({ v4: empty, v6: ['2606:4700:4700::1111'] });
      assert.deepEqual(await resolve('v6.example.com'), [
        { address: '2606:4700:4700::1111', family: 6 },
      ]);
    }
  });

  it('refuses a name when either address family cannot be looked up', async (t) => {
    const answerDns = mockDns(t);
    // The family that failed may hold a private record, so the public answer
    // from the other one does not show the destination to be public.
    const resolve = createUpstreamResolver();
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    for (const code of ['ESERVFAIL', 'ETIMEOUT', 'EREFUSED']) {
      for (const answers of [
        { v4: ['93.184.216.34'], v6: code },
        { v4: code, v6: ['2606:4700:4700::1111'] },
      ]) {
        answerDns(answers);
        await assert.rejects(resolve('api.example.com'), { code });
        const error = await expectSpecInvalidAsync(() =>
          assertUpstreamAllowed(upstream, { allowPrivate: false, resolve }),
        );
        assert.equal((error.details as { reason?: string }).reason, 'unresolvable_upstream', code);
      }
    }
  });

  it('builds a gateway resolver that answers from the hosts file', async () => {
    // `localhost` is in every hosts file, and a hosts-file answer needs no
    // nameserver, so this holds in a sandbox with no network.
    const answers = await createGatewayResolver()('localhost');
    assert.ok(answers.length > 0);
    for (const { address, family } of answers) {
      assert.ok(family === 4 ? address.startsWith('127.') : address === '::1', address);
    }
  });

  it('refuses the publish when a gateway-origin lookup times out', async () => {
    // The resolver's timeout timer is unref'd and the fake lookup never settles,
    // so hold the event loop open until the timeout has fired.
    const keepAlive = setInterval(() => {}, 1_000);
    try {
      // A resolver that never answers, as a blackholed nameserver behaves.
      const resolveGateway = createGatewayResolver({
        timeoutMs: 20,
        lookup: () => new Promise<ResolvedAddress[]>(() => {}),
      });
      await assert.rejects(resolveGateway('gateway.blackholed.test'), { code: 'ETIMEOUT' });

      const upstream = parseUpstreamUrl('https://api.example.com');
      assert.ok(upstream);
      const error = await expectSpecInvalidAsync(() =>
        assertUpstreamAllowed(upstream, {
          allowPrivate: true,
          getGatewayPublicUrls: async () => ['https://gateway.blackholed.test/'],
          resolve: resolvesTo([{ address: '93.184.216.34', family: 4 }]),
          resolveGateway,
        }),
      );
      assert.equal((error.details as { reason?: string }).reason, 'gateway_unresolvable');
    } finally {
      clearInterval(keepAlive);
    }
  });

  it('reuses a gateway-origin answer briefly, and never a failure', async () => {
    let clock = 0;
    let calls = 0;
    let fail = true;
    const resolveGateway = createGatewayResolver({
      cacheTtlMs: 1_000,
      now: () => clock,
      lookup: async () => {
        calls += 1;
        if (fail) throw Object.assign(new Error('SERVFAIL'), { code: 'ESERVFAIL' });
        return [{ address: '10.9.8.7', family: 4 }];
      },
    });

    await assert.rejects(resolveGateway('gateway.cached.test'));
    fail = false;
    assert.deepEqual(await resolveGateway('gateway.cached.test'), [
      { address: '10.9.8.7', family: 4 },
    ]);
    assert.equal(calls, 2, 'the failure was not cached');
    clock = 999;
    await resolveGateway('gateway.cached.test');
    assert.equal(calls, 2, 'the answer was reused inside the TTL');
    clock = 1_000;
    await resolveGateway('gateway.cached.test');
    assert.equal(calls, 3, 'an expired answer is looked up again');
  });

  it('refuses a fully-qualified or mixed-case denylisted name before any lookup', async () => {
    for (const [url, host] of [
      ['https://x.internal./v1', 'x.internal.'],
      ['https://X.INTERNAL', 'x.internal'],
      ['http://localhost.', 'localhost.'],
    ] as const) {
      const upstream = parseUpstreamUrl(url);
      assert.ok(upstream, url);
      const error = await expectSpecInvalidAsync(() =>
        assertUpstreamAllowed(upstream, { allowPrivate: false, resolve: neverResolve }),
      );
      assert.deepEqual(error.details, { field: 'upstream_url', host, reason: 'private_upstream' });
    }
  });
});

describe('upstream destination policy — DNS resolution', () => {
  /** `assertUpstreamAllowed` against a canned answer for `api.example.com`. */
  async function check(
    answers: ResolvedAddress[],
    host = 'https://api.example.com',
  ): Promise<void> {
    const upstream = parseUpstreamUrl(host);
    assert.ok(upstream);
    await assertUpstreamAllowed(upstream, { allowPrivate: false, resolve: resolvesTo(answers) });
  }

  /** The `SPEC_INVALID` `check` throws for `answers`. */
  async function refusal(
    answers: ResolvedAddress[],
  ): Promise<{ message: string; details: unknown }> {
    return expectSpecInvalidAsync(() => check(answers));
  }

  it('refuses a name whose A record is loopback — the nip.io bypass', async () => {
    const error = await refusal([{ address: '127.0.0.1', family: 4 }]);
    assert.deepEqual(error.details, {
      field: 'upstream_url',
      host: 'api.example.com',
      reason: 'private_upstream',
      resolved: ['127.0.0.1'],
    });
    assert.match(error.message, LOOPBACK_ADDRESS);
    assert.match(error.message, PRIVATE_UPSTREAMS_MENTION);
  });

  it('refuses RFC 1918 and cloud-metadata answers', async () => {
    for (const address of [
      '10.0.0.5',
      '168.63.129.16',
      '169.254.169.254',
      '192.168.1.10',
      '172.16.4.4',
    ]) {
      const error = await refusal([{ address, family: 4 }]);
      assert.deepEqual(
        (error.details as { resolved: string[] }).resolved,
        [address],
        `${address} must be refused`,
      );
    }
  });

  it('refuses IPv6 unique-local, link-local and IPv4-mapped answers', async () => {
    for (const address of ['fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      const error = await refusal([{ address, family: 6 }]);
      assert.deepEqual(
        (error.details as { resolved: string[] }).resolved,
        [address],
        `${address} must be refused`,
      );
    }
  });

  it('accepts an IPv4-mapped answer whose IPv4 address is public', async () => {
    await check([{ address: '::ffff:93.184.216.34', family: 6 }]);
  });

  it('refuses NAT64, deprecated 6to4, special-purpose and site-local answers', async () => {
    // On a DNS64/NAT64 network an AAAA-only name answers inside 64:ff9b::/96,
    // and the translator delivers to the IPv4 address in its low 32 bits.
    // Deprecated 6to4 (2002::/16) is refused regardless of embedded IPv4.
    for (const address of [
      '64:ff9b::a00:1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::203.0.113.10',
      '64:ff9b:1::a00:1',
      '2002:a00:1::1',
      '2002:c0a8:10a::1',
      '2002:5db8:d822::1',
      '100::1',
      '100:0:0:1::1',
      '2001:db8::1',
      '2001:2::1',
      'fec0::1',
    ]) {
      const error = await refusal([{ address, family: 6 }]);
      assert.deepEqual(
        (error.details as { resolved: string[] }).resolved,
        [address],
        `${address} must be refused`,
      );
    }
  });

  it('refuses reserved IPv4 documentation and 6to4-relay answers and accepts public 192.0.x.x', async () => {
    for (const address of [
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '198.51.100.1',
      '203.0.113.10',
    ]) {
      const error = await refusal([{ address, family: 4 }]);
      assert.deepEqual(
        (error.details as { resolved: string[] }).resolved,
        [address],
        `${address} must be refused`,
      );
    }
    await check([
      { address: '192.0.78.24', family: 4 },
      { address: '192.0.1.1', family: 4 },
      { address: '192.0.0.9', family: 4 },
      { address: '192.0.0.10', family: 4 },
    ]);
  });

  it('accepts NAT64 answers whose IPv4 address is public', async () => {
    await check([{ address: '64:ff9b::5db8:d822', family: 6 }]);
  });

  it('refuses a mixed answer set: one private address is enough', async () => {
    const error = await refusal([
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.10', family: 4 },
    ]);
    assert.deepEqual((error.details as { resolved: string[] }).resolved, [
      '93.184.216.34',
      '192.168.1.10',
    ]);
  });

  it('refuses an empty answer set as unresolvable', async () => {
    const error = await refusal([]);
    assert.deepEqual(error.details, {
      field: 'upstream_url',
      host: 'api.example.com',
      reason: 'unresolvable_upstream',
    });
  });

  it('refuses when the lookup fails (NXDOMAIN) — fail closed', async () => {
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, {
        allowPrivate: false,
        resolve: () => Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' })),
      }),
    );
    assert.deepEqual(error.details, {
      field: 'upstream_url',
      host: 'api.example.com',
      reason: 'unresolvable_upstream',
    });
  });

  it('refuses when the resolver times out — fail closed', async () => {
    const upstream = parseUpstreamUrl('https://api.example.com');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, {
        allowPrivate: false,
        resolve: () => Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })),
      }),
    );
    assert.equal((error.details as { reason: string }).reason, 'unresolvable_upstream');
  });

  it('accepts a name whose every answer is public', async () => {
    await check([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
  });

  it('never resolves when the deployment allows private upstreams', async () => {
    const upstream = parseUpstreamUrl('http://internal-service.example.com:8080');
    assert.ok(upstream);
    await assertUpstreamAllowed(upstream, { allowPrivate: true, resolve: neverResolve });
  });

  it('never resolves an IP literal: it is already the destination', async () => {
    const publicLiteral = parseUpstreamUrl('https://93.184.216.34');
    assert.ok(publicLiteral);
    await assertUpstreamAllowed(publicLiteral, { allowPrivate: false, resolve: neverResolve });

    const v6 = parseUpstreamUrl('https://[2606:4700:4700::1111]');
    assert.ok(v6);
    await assertUpstreamAllowed(v6, { allowPrivate: false, resolve: neverResolve });

    // And a private literal is still refused without asking DNS anything.
    const privateLiteral = parseUpstreamUrl('http://10.0.0.5');
    assert.ok(privateLiteral);
    await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(privateLiteral, { allowPrivate: false, resolve: neverResolve }),
    );
  });

  it('never resolves a denylisted name suffix', async () => {
    const upstream = parseUpstreamUrl('http://host.docker.internal:8081');
    assert.ok(upstream);
    const error = await expectSpecInvalidAsync(() =>
      assertUpstreamAllowed(upstream, { allowPrivate: false, resolve: neverResolve }),
    );
    assert.deepEqual(error.details, {
      field: 'upstream_url',
      host: 'host.docker.internal',
      reason: 'private_upstream',
    });
  });
});

describe('upstream resolution', () => {
  it('prefers an explicit upstream over the document', () => {
    const spec = parseOpenApiSpec(VALID_YAML);
    const upstream = resolveUpstream(spec, 'http://override.example.com:8080/base');
    assert.equal(upstream.host, 'override.example.com');
    assert.equal(upstream.port, 8080);
    assert.equal(upstream.basePath, '/base');
  });

  it('rejects an explicit upstream that is not absolute', () => {
    const spec = parseOpenApiSpec(VALID_YAML);
    const failure = expectSpecInvalid(() => resolveUpstream(spec, '/nope'));
    assert.deepEqual(failure.details, { field: 'upstream_url', value: '/nope' });
  });

  it('falls back to the document when the explicit upstream is blank', () => {
    const spec = parseOpenApiSpec(VALID_YAML);
    assert.equal(resolveUpstream(spec, '   ').host, 'billing.example.com');
    assert.equal(resolveUpstream(spec, null).host, 'billing.example.com');
  });
});

describe('slugify', () => {
  it('produces a URL-safe, hyphen-separated, bounded slug', () => {
    assert.equal(slugify('Billing API v2'), 'billing-api-v2');
    assert.equal(slugify('  --Payments!!--  '), 'payments');
    assert.equal(slugify('Café Ordering'), 'cafe-ordering');
    assert.equal(slugify('!!!'), '');
    assert.ok(slugify('x'.repeat(200)).length <= 60);
  });
});

describe('OpenAPI server variables', () => {
  function withServers(servers: unknown[]) {
    return parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Templated API', version: '1' },
        paths: {},
        servers,
      }),
    );
  }

  it('expands host, port and repeated path variables before applying destination policy', async () => {
    const spec = withServers([
      {
        url: 'https://{environment}.api.example.com:{port}/{version}/{version}',
        variables: {
          environment: { default: 'prod' },
          port: { default: '8443', enum: ['443', '8443'] },
          version: { default: 'v1' },
        },
      },
    ]);
    const upstream = resolveUpstream(spec);
    assert.equal(upstream.host, 'prod.api.example.com');
    assert.equal(upstream.port, 8443);
    assert.equal(upstream.basePath, '/v1/v1');
    const queried: string[] = [];
    await assertUpstreamAllowed(upstream, {
      allowPrivate: false,
      resolve: async (host) => {
        queried.push(host);
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    assert.deepEqual(queried, ['prod.api.example.com']);
  });

  it('allows an empty string default in a path', () => {
    const spec = withServers([
      { url: 'https://api.example.com/{base}', variables: { base: { default: '' } } },
    ]);
    assert.equal(resolveUpstream(spec).basePath, null);
  });

  it('skips unresolved entries and preserves explicit override precedence', () => {
    const unresolved = { url: 'https://{environment}.example.com' };
    const fallback = withServers([unresolved, { url: 'https://fallback.example.com' }]);
    assert.equal(resolveUpstream(fallback).host, 'fallback.example.com');
    assert.equal(
      resolveUpstream(withServers([unresolved]), 'https://pinned.example.com').host,
      'pinned.example.com',
    );
  });

  it('names server variables when missing, invalid or recursively templated defaults cannot resolve', () => {
    for (const variable of [undefined, {}, { default: 123 }, { default: '{other}' }]) {
      const spec = withServers([
        { url: 'https://{environment}.example.com', variables: { environment: variable } },
      ]);
      assert.equal(spec.defaultUpstream, null);
      const failure = expectSpecInvalid(() => resolveUpstream(spec));
      assert.match(failure.message, SERVER_VARIABLES);
      assert.deepEqual(failure.details, { field: 'servers', reason: 'invalid_server_variables' });
    }
  });

  it('rejects defaults outside a declared enum and never parses unresolved URL braces', () => {
    const spec = withServers([
      {
        url: 'https://{environment}.example.com',
        variables: { environment: { default: 'prod', enum: ['test'] } },
      },
    ]);
    expectSpecInvalid(() => resolveUpstream(spec));
    assert.equal(parseUpstreamUrl('https://{environment}.example.com'), null);
  });
});
