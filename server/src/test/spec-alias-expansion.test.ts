/**
 * An OpenAPI document is bounded by what its YAML aliases resolve to, not only
 * by its upload size (issue #421).
 *
 * `MAX_SPEC_BYTES` bounds the text a provider sends, but a YAML alias repeats
 * its anchor at every use and the parsed document does not remember that it was
 * an alias: one large anchored scalar named a hundred times re-serializes as a
 * hundred copies. Publishing refuses such a document, and the catalog refuses
 * to render a stored revision that was accepted before the limit existed.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { isAlias, parseDocument, stringify, visit } from 'yaml';

import {
  MAX_SPEC_ALIASES,
  MAX_SPEC_ANCHOR_USES,
  MAX_SPEC_BYTES,
  MAX_SPEC_EXPANDED_BYTES,
  type ApiErrorBody,
  type PublishApiResponse,
} from '@ferrum-nexus/shared';

import {
  catalogSpecFitsLimit,
  createCatalogService,
  type CatalogService,
  type CatalogSpecRendering,
} from '../catalog/service.js';
import type { UserRecord } from '../db/store.js';
import { isNexusError, type NexusError } from '../lib/errors.js';
import { LruCache } from '../lib/lru-cache.js';
import {
  estimateUnaliasedYamlBytes,
  parseOpenApiSpec,
  parseUploadedOpenApiSpec,
  renderCatalogSpec,
} from '../publishing/oas.js';
import { rewriteSpecServers } from '../publishing/spec-document.js';
import { SAMPLE_SPEC_YAML, buildTestApp, type TestApp, type TestSession } from './helpers.js';

const SERVERS_ALIAS = /servers: \*/g;
const ALIAS_OR_ANCHOR = /[&*]a\d/;
const GATEWAY_SERVER_URL = /url: https:\/\/gateway\.example\.test/g;
const EXPANDED_X_USES = /x-uses:\n {2}- Shared prose\n {2}- Shared prose\n/;

/** Size of the anchored scalar the alias fixtures repeat. */
const ANCHOR_BYTES = 64 * 1024;

/**
 * {@link SAMPLE_SPEC_YAML} plus one {@link ANCHOR_BYTES} anchor named `aliases`
 * times — as a bare scalar, or inside a mapping so the repeated occurrence is
 * an already-walked object rather than a string.
 */
function aliasedSpec(aliases: number, shape: 'scalar' | 'mapping' = 'scalar'): string {
  const anchor =
    shape === 'scalar'
      ? [`x-anchor: &big ${'x'.repeat(ANCHOR_BYTES)}`]
      : ['x-anchor: &big', `  text: ${'x'.repeat(ANCHOR_BYTES)}`];
  return [
    SAMPLE_SPEC_YAML.trimEnd(),
    ...anchor,
    'x-copies:',
    ...Array.from({ length: aliases }, () => '  - *big'),
    '',
  ].join('\n');
}

/** Enough aliases of the anchor to resolve past the limit, within yaml's own alias count. */
const OVER_LIMIT_ALIASES = Math.ceil(MAX_SPEC_EXPANDED_BYTES / ANCHOR_BYTES) + 4;

function expectSpecInvalid(fn: () => unknown, details: unknown): NexusError {
  try {
    fn();
  } catch (error) {
    assert.ok(isNexusError(error), `expected a NexusError, got ${String(error)}`);
    assert.equal(error.code, 'SPEC_INVALID');
    assert.deepEqual(error.details, details);
    return error;
  }
  assert.fail('expected SPEC_INVALID');
}

function expectExpandedTooLarge(fn: () => unknown): NexusError {
  return expectSpecInvalid(fn, { reason: 'expanded_too_large', limit: MAX_SPEC_EXPANDED_BYTES });
}

/** {@link SAMPLE_SPEC_YAML} under a `%YAML 1.1` directive, followed by `extra` lines. */
function yaml11Spec(extra: string[]): string {
  return ['%YAML 1.1', '---', SAMPLE_SPEC_YAML.trimEnd(), ...extra, ''].join('\n');
}

/**
 * Minified JSON within `MAX_SPEC_BYTES` whose keys and scalars are well inside
 * the resolved-text limit, but whose pretty-printed form — one indented line
 * per array element — is not.
 */
function minifiedFillerSpec(): string {
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Filler', version: '1' },
    paths: {},
    'x-filler': new Array<number>(700_000).fill(0),
  });
}

describe('resolved OpenAPI document size', () => {
  it('refuses a YAML document whose aliases resolve past the limit', () => {
    for (const shape of ['scalar', 'mapping'] as const) {
      const spec = aliasedSpec(OVER_LIMIT_ALIASES, shape);
      assert.ok(Buffer.byteLength(spec) < MAX_SPEC_BYTES, 'the upload itself is within limits');
      expectExpandedTooLarge(() => parseOpenApiSpec(spec));
    }
  });

  it('accepts aliases whose resolved text stays within the limit', () => {
    const fits = Math.floor(MAX_SPEC_EXPANDED_BYTES / ANCHOR_BYTES / 2);
    for (const shape of ['scalar', 'mapping'] as const) {
      const parsed = parseOpenApiSpec(aliasedSpec(fits, shape));
      assert.equal((parsed.document['x-copies'] as unknown[]).length, fits);
    }

    const small = [
      SAMPLE_SPEC_YAML.trimEnd(),
      'x-shared: &shared { description: Reused, type: string }',
      'x-uses:',
      ...Array.from({ length: 50 }, () => '  - *shared'),
      '',
    ].join('\n');
    const parsed = parseOpenApiSpec(small);
    assert.deepEqual((parsed.document['x-uses'] as unknown[])[49], {
      description: 'Reused',
      type: 'string',
    });
  });

  it('counts JSON the same way, which cannot alias and so stays within it', () => {
    const json = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Large JSON', version: '1' },
      paths: {},
      'x-text': 'y'.repeat(MAX_SPEC_BYTES - 1024),
    });
    assert.equal(parseOpenApiSpec(json).contentType, 'application/json');
  });

  it('accepts a large JSON spec with scalar arrays and multiline descriptions', () => {
    const json = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Large JSON', version: '1', description: 'line\n'.repeat(60_000) },
      paths: {},
      'x-nested': {
        first: { second: { values: new Array<string>(195_000).fill('word') } },
      },
    });
    assert.ok(Buffer.byteLength(json) > 1_500_000 && Buffer.byteLength(json) < MAX_SPEC_BYTES);
    assert.equal(parseUploadedOpenApiSpec(json).contentType, 'application/json');
  });

  it('refuses deeply nested JSON whose indentation exceeds the limit during parsing', () => {
    const scalarCount = 1_000_000;
    const deepArray = '['.repeat(198) + '[' + '0,'.repeat(scalarCount - 1) + '0' + ']'.repeat(199);
    const minified =
      '{"openapi":"3.1.0","info":{"title":"Deep","version":"1"},' +
      `"paths":{},"x-deep":${deepArray}}`;
    assert.ok(Buffer.byteLength(minified) < MAX_SPEC_BYTES);
    expectExpandedTooLarge(() => parseOpenApiSpec(minified));
  });

  it('counts newlines in a deeply nested YAML string as indentation items', () => {
    const nested = '['.repeat(195) + JSON.stringify('\n'.repeat(12_000)) + ']'.repeat(195);
    const spec = [SAMPLE_SPEC_YAML.trimEnd(), `x-deep: ${nested}`, ''].join('\n');
    assert.ok(Buffer.byteLength(spec) < MAX_SPEC_BYTES);
    expectExpandedTooLarge(() => parseOpenApiSpec(spec));
  });
});

describe('YAML read as plain data whatever its directive', () => {
  it('reads !!omap under %YAML 1.1 as a sequence, so its aliases are counted', () => {
    const omap = (entries: number): string[] => [
      `x-anchor: &big ${'x'.repeat(ANCHOR_BYTES)}`,
      'x-omap: !!omap',
      ...Array.from({ length: entries }, (_, i) => `  - k${i}: *big`),
    ];
    const flood = yaml11Spec(omap(OVER_LIMIT_ALIASES));
    assert.ok(Buffer.byteLength(flood) < MAX_SPEC_BYTES, 'the upload itself is within limits');
    expectExpandedTooLarge(() => parseOpenApiSpec(flood));

    const parsed = parseOpenApiSpec(yaml11Spec(omap(2)));
    const entries = parsed.document['x-omap'];
    assert.ok(Array.isArray(entries), 'an ordered map is a plain sequence, not a Map');
    assert.deepEqual(Object.keys(entries[1] as object), ['k1']);
  });

  it('reads !!set under %YAML 1.1 as a plain mapping', () => {
    const parsed = parseOpenApiSpec(yaml11Spec(['x-set: !!set { a, b }']));
    assert.deepEqual(parsed.document['x-set'], { a: null, b: null });
  });

  it('does not apply merge keys under %YAML 1.1', () => {
    const parsed = parseOpenApiSpec(
      yaml11Spec([
        'x-base: &a0 { k0: v }',
        'x-m1: &a1 { <<: *a0, k1: v }',
        'x-m2: { <<: *a1, k2: v }',
      ]),
    );
    // `<<` is an ordinary key whose value is the aliased mapping, counted like
    // any other alias, rather than an instruction to copy that mapping's entries.
    assert.deepEqual(parsed.document['x-m2'], {
      '<<': { '<<': { k0: 'v' }, k1: 'v' },
      k2: 'v',
    });
  });

  it('accepts an ordinary document under a %YAML 1.1 directive', () => {
    const parsed = parseOpenApiSpec(
      yaml11Spec(['x-shared: &shared { description: Reused }', 'x-uses: [*shared, *shared]']),
    );
    assert.equal(parsed.title, 'Billing API');
    assert.equal(parsed.version, '2.4.0');
    assert.equal(parsed.contentType, 'application/yaml');
    assert.deepEqual(parsed.paths, [
      { path: '/invoices', methods: ['GET'] },
      { path: '/invoices/{id}', methods: ['GET'] },
    ]);
    assert.deepEqual(parsed.document['x-uses'], [
      { description: 'Reused' },
      { description: 'Reused' },
    ]);
  });

  it('refuses a mapping key that is not a scalar', () => {
    const cases = [
      ['x-complex:', '  ? [a, b]', '  : value'],
      ['x-complex:', '  ? { a: 1 }', '  : value'],
      ['x-anchor: &m { a: 1 }', 'x-complex: { *m : value }'],
    ];
    for (const extra of cases) {
      const spec = [SAMPLE_SPEC_YAML.trimEnd(), ...extra, ''].join('\n');
      expectSpecInvalid(() => parseOpenApiSpec(spec), { reason: 'non_scalar_key' });
    }
  });

  it('names the alias limit a document is over', () => {
    const uses = Array.from({ length: MAX_SPEC_ANCHOR_USES }, () => '  - *one');
    const spec = [SAMPLE_SPEC_YAML.trimEnd(), 'x-one: &one { a: 1 }', 'x-uses:', ...uses, ''];
    expectSpecInvalid(() => parseOpenApiSpec(spec.join('\n')), {
      reason: 'too_many_aliases',
      limit: MAX_SPEC_ANCHOR_USES,
    });

    const anchored = (count: number): string =>
      [
        SAMPLE_SPEC_YAML.trimEnd(),
        'x-many:',
        ...Array.from({ length: count }, (_, index) => `  - [&a${index} {}, *a${index}]`),
        '',
      ].join('\n');
    // Read, and written out for the catalog, at the limit.
    assert.equal(parseUploadedOpenApiSpec(anchored(MAX_SPEC_ALIASES)).title, 'Billing API');
    expectSpecInvalid(() => parseOpenApiSpec(anchored(MAX_SPEC_ALIASES + 1)), {
      reason: 'too_many_aliases',
      limit: MAX_SPEC_ALIASES,
    });
  });

  it('accepts an alias key that names a scalar', () => {
    const spec = [
      SAMPLE_SPEC_YAML.trimEnd(),
      'x-name: &n name',
      'x-keyed: { *n : value }',
      '',
    ].join('\n');
    assert.deepEqual(parseOpenApiSpec(spec).document['x-keyed'], { name: 'value' });
  });
});

describe('an upload measured as the catalog will serve it', () => {
  it('refuses a rendered document over the catalog size limit', () => {
    const rendered = renderCatalogSpec(
      { values: new Array<number>(900_000).fill(0) },
      'application/json',
    );
    assert.ok(Buffer.byteLength(rendered) > MAX_SPEC_EXPANDED_BYTES);
    assert.equal(catalogSpecFitsLimit(rendered), false);
  });

  it('refuses minified JSON whose expanded form outgrows the limit during parsing', () => {
    const minified = minifiedFillerSpec();
    assert.ok(Buffer.byteLength(minified) < MAX_SPEC_BYTES);
    expectExpandedTooLarge(() => parseOpenApiSpec(minified));
    expectSpecInvalid(() => parseUploadedOpenApiSpec(minified), {
      reason: 'expanded_too_large',
      limit: MAX_SPEC_EXPANDED_BYTES,
    });
  });

  it('accepts a mapping of many keys without comparing them pairwise', () => {
    const keys = Array.from({ length: 120_000 }, (_, index) => `  k${index}: 1`);
    const spec = [SAMPLE_SPEC_YAML.trimEnd(), 'x-wide:', ...keys, ''].join('\n');
    assert.ok(Buffer.byteLength(spec) < MAX_SPEC_BYTES);
    const started = performance.now();
    const parsed = parseUploadedOpenApiSpec(spec);
    // Far above the passes an upload takes, far below one per key.
    assert.ok(performance.now() - started < 30_000);
    assert.equal(Object.keys(parsed.document['x-wide'] as object).length, keys.length);
  });

  it('accepts a document whose formatted form fits', () => {
    assert.equal(parseUploadedOpenApiSpec(SAMPLE_SPEC_YAML).title, 'Billing API');
  });
});

describe('the catalog rendering of YAML', () => {
  it('writes a servers array shared by many operations without anchors or aliases', () => {
    // Every path item and operation declares servers, so the server-URL rewrite
    // shares one array across all 301 places.
    const lines = ['openapi: 3.0.3', 'info:', '  title: Shared Servers', "  version: '1.0.0'"];
    lines.push('servers:', '  - url: https://upstream.example.test', 'paths:');
    for (let index = 0; index < 150; index += 1) {
      lines.push(
        `  /things/${index}:`,
        '    servers:',
        '      - url: https://upstream.example.test',
        '    get:',
        '      servers:',
        '        - url: https://upstream.example.test',
        '      responses:',
        "        '200':",
        '          description: ok',
      );
    }
    const parsed = parseUploadedOpenApiSpec(`${lines.join('\n')}\n`);
    const document = rewriteSpecServers(parsed.document, 'https://gateway.example.test', 'catalog');
    // yaml's default stringify anchors the shared array once and aliases it 300 times.
    const aliased = stringify(document, { lineWidth: 0 });
    assert.equal(aliased.match(SERVERS_ALIAS)?.length, 300);
    // Bounded within the limit, so the full rendering is attempted.
    const unaliased = stringify(document, { lineWidth: 0, aliasDuplicateObjects: false });
    const estimate = estimateUnaliasedYamlBytes(aliased);
    assert.ok(estimate >= Buffer.byteLength(unaliased));
    assert.ok(estimate <= MAX_SPEC_EXPANDED_BYTES);

    const rendered = renderCatalogSpec(document, parsed.contentType);

    const yaml = parseDocument(rendered);
    let anchorsOrAliases = 0;
    visit(yaml, {
      Node(_key, node) {
        if (isAlias(node) || node.anchor) anchorsOrAliases += 1;
      },
    });
    assert.equal(anchorsOrAliases, 0);
    assert.doesNotMatch(rendered, ALIAS_OR_ANCHOR);
    assert.equal(rendered.match(GATEWAY_SERVER_URL)?.length, 301);
    // Round-trips under this server's own parse and its alias limit of 100.
    const reparsed = parseOpenApiSpec(rendered);
    assert.equal(reparsed.operationCount, 150);
    assert.deepEqual(reparsed.document.servers, [{ url: 'https://gateway.example.test' }]);
    assert.equal(catalogSpecFitsLimit(rendered), true);
  });

  it('serves a document aliased when written out in full it would outgrow the limit', () => {
    // 1,500 path items and operations each declare a short server; the rewrite
    // shares one long gateway URL across all 3,001 places.
    const lines = ['openapi: 3.0.3', 'info:', '  title: Long Server', "  version: '1.0.0'"];
    lines.push('servers:', '  - url: /', 'paths:');
    for (let index = 0; index < 1500; index += 1) {
      lines.push(
        `  /things/${index}:`,
        '    servers: [{ url: / }]',
        '    get:',
        '      servers: [{ url: / }]',
        "      responses: { '200': { description: ok } }",
      );
    }
    // Accepted at upload: the document as written is small.
    const parsed = parseUploadedOpenApiSpec(`${lines.join('\n')}\n`);
    assert.equal(parsed.operationCount, 1500);
    const serverUrl = `https://gateway.example.test/${'v'.repeat(3000)}`;
    const document = rewriteSpecServers(parsed.document, serverUrl, 'catalog');
    const unaliased = stringify(document, { lineWidth: 0, aliasDuplicateObjects: false });
    assert.ok(Buffer.byteLength(unaliased) > MAX_SPEC_EXPANDED_BYTES);
    // Bounded past the limit from the aliased text alone, so the full rendering
    // is never built.
    assert.ok(
      estimateUnaliasedYamlBytes(stringify(document, { lineWidth: 0 })) > MAX_SPEC_EXPANDED_BYTES,
    );

    const rendered = renderCatalogSpec(document, parsed.contentType);

    // Still served, as before: the aliased rendering fits.
    assert.equal(catalogSpecFitsLimit(rendered), true);
    assert.equal(rendered, stringify(document, { lineWidth: 0 }));
    assert.equal(rendered.match(SERVERS_ALIAS)?.length, 3000);
    assert.equal(rendered.split(serverUrl).length - 1, 1);
  });

  it('bounds the full rendering of nested and deeply aliased objects from above', () => {
    const inner = { text: 'x'.repeat(50), items: [1, 2], note: 'line one\nline two' };
    const outer = { inner, list: [inner, { deep: inner }] };
    const documents: Record<string, unknown>[] = [
      { top: outer, nested: { deeper: [{ at: outer }, [outer], [[outer]]] }, again: inner },
      { a: [[[[inner]]]], b: { c: { d: { e: inner } } }, f: [{ g: [inner] }] },
      { empty: [], list: [], map: {}, other: {} },
    ];
    const shared: unknown[] = [];
    documents.push({ one: shared, two: { three: shared }, four: [shared] });
    for (const document of documents) {
      const aliased = stringify(document, { lineWidth: 0 });
      const unaliased = stringify(document, { lineWidth: 0, aliasDuplicateObjects: false });
      assert.ok(
        estimateUnaliasedYamlBytes(aliased) >= Buffer.byteLength(unaliased),
        `under-counted:\n${aliased}`,
      );
      assert.equal(renderCatalogSpec(document, 'application/yaml'), unaliased);
    }
  });
});

describe('publishing and serving an alias-expanded document', () => {
  let harness: TestApp;
  let provider: TestSession;
  let owner: UserRecord;
  let cache: LruCache<CatalogSpecRendering>;
  let catalog: CatalogService;

  before(async () => {
    harness = await buildTestApp({
      env: { FERRUM_GATEWAY_PUBLIC_URL: 'https://gateway.example.test' },
    });
    await harness.registerUser({ email: 'alias-founder@example.test' });
    provider = await harness.registerUser({
      email: 'alias-provider@example.test',
      role: 'provider',
    });
    const ownerRecord = await harness.store.users.findById(provider.user.id);
    assert.ok(ownerRecord);
    owner = ownerRecord;
  });

  after(async () => {
    await harness.close();
  });

  function fresh(): void {
    cache = new LruCache<CatalogSpecRendering>({
      maxEntries: 16,
      maxBytes: 4 * MAX_SPEC_EXPANDED_BYTES,
    });
    catalog = createCatalogService({
      store: harness.store,
      settings: {
        getGatewayPublicUrl: async () => 'https://gateway.example.test',
        listGatewayPublicUrls: async () => ['https://gateway.example.test'],
      },
      specCache: cache,
    });
  }

  function publish(slug: string, spec: string): ReturnType<TestApp['authed']> {
    return harness.authed(provider, {
      method: 'POST',
      url: '/api/apis',
      payload: {
        name: `API ${slug}`,
        slug,
        spec,
        auth_plugin: 'key_auth',
        requestable: true,
        visibility: 'public',
      },
    });
  }

  it('refuses to publish a YAML spec whose aliases expand past the limit', async () => {
    const response = await publish('alias-flood', aliasedSpec(OVER_LIMIT_ALIASES));
    assert.equal(response.statusCode, 400, response.body);
    const body = JSON.parse(response.body) as ApiErrorBody;
    assert.equal(body.error.code, 'SPEC_INVALID');
    assert.deepEqual(body.error.details, {
      reason: 'expanded_too_large',
      limit: MAX_SPEC_EXPANDED_BYTES,
    });
    assert.equal(await harness.store.apis.findBySlug('alias-flood'), null);
  });

  it('refuses to publish or revise minified JSON that formats past the limit', async () => {
    const minified = minifiedFillerSpec();
    const response = await publish('filler-json', minified);
    assert.equal(response.statusCode, 400, response.body);
    const body = JSON.parse(response.body) as ApiErrorBody;
    assert.equal(body.error.code, 'SPEC_INVALID');
    assert.deepEqual(body.error.details, {
      reason: 'expanded_too_large',
      limit: MAX_SPEC_EXPANDED_BYTES,
    });
    assert.equal(await harness.store.apis.findBySlug('filler-json'), null);

    const published = await publish('filler-revise', SAMPLE_SPEC_YAML);
    assert.equal(published.statusCode, 201, published.body);
    const apiId = published.json<PublishApiResponse>().api.id;
    const revised = await harness.authed(provider, {
      method: 'PUT',
      url: `/api/apis/${apiId}/spec`,
      payload: { spec: minified },
    });
    assert.equal(revised.statusCode, 400, revised.body);
    const revisedBody = JSON.parse(revised.body) as ApiErrorBody;
    assert.equal(revisedBody.error.code, 'SPEC_INVALID');
    assert.deepEqual(revisedBody.error.details, {
      reason: 'expanded_too_large',
      limit: MAX_SPEC_EXPANDED_BYTES,
    });
    const current = await harness.store.apiSpecs.findCurrentByApi(apiId);
    assert.equal(current?.raw_spec, SAMPLE_SPEC_YAML.trim());
  });

  it('publishes and serves a spec that reuses small fragments through aliases', async () => {
    const spec = [
      SAMPLE_SPEC_YAML.trimEnd().replace(
        '  description: Invoices and payments.',
        '  description: |\n    Invoices and\n    payments.',
      ),
      'x-shared: &shared Shared prose',
      'x-uses: [*shared, *shared, *shared]',
      '',
    ].join('\n');
    const response = await publish('alias-small', spec);
    assert.equal(response.statusCode, 201, response.body);
    assert.ok(response.json<PublishApiResponse>().api.id);

    fresh();
    const served = await catalog.spec(owner, 'alias-small');
    assert.equal(parseOpenApiSpec(served.raw_spec).description, 'Invoices and\npayments.');
    assert.match(served.raw_spec, EXPANDED_X_USES);
  });

  it('refuses to render a stored revision whose aliases expand past the limit', async (t) => {
    const published = await publish('alias-stored', SAMPLE_SPEC_YAML);
    assert.equal(published.statusCode, 201, published.body);
    const api = await harness.store.apis.findBySlug('alias-stored');
    assert.ok(api);
    const record = await harness.store.apiSpecs.findCurrentByApi(api.id);
    assert.ok(record);

    // A revision accepted before the limit existed: the row holds the text the
    // publish path would refuse today.
    fresh();
    t.mock.method(harness.store.apiSpecs, 'findCurrentByApi', async () => ({
      ...record,
      id: '00000000-0000-4000-8000-0000000a11a5',
      raw_spec: aliasedSpec(OVER_LIMIT_ALIASES),
    }));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => catalog.spec(owner, 'alias-stored'),
        (error: unknown) => isNexusError(error) && error.code === 'SPEC_INVALID',
      );
    }
    const stats = cache.stats();
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 1, 'the refusal is cached, not re-parsed');
    assert.ok(stats.bytes < 1024, 'no expanded document was cached');
  });

  it('refuses to serve a stored document whose serialization outgrows the limit', async () => {
    const api = await harness.store.apis.findBySlug('alias-stored');
    assert.ok(api);
    const record = await harness.store.apiSpecs.findCurrentByApi(api.id);
    assert.ok(record);

    // Stored before uploads were measured by their formatted form.
    const minified = minifiedFillerSpec();
    assert.ok(Buffer.byteLength(minified) < MAX_SPEC_BYTES);
    await harness.store.apiSpecs.create({
      api_id: api.id,
      version: 'legacy-oversized',
      raw_spec: minified,
      parsed_title: record.parsed_title,
      parsed_version: record.parsed_version,
      is_current: true,
    });

    fresh();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => catalog.spec(owner, 'alias-stored'),
        (error: unknown) => isNexusError(error) && error.code === 'SPEC_INVALID',
      );
    }
    const stats = cache.stats();
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 1, 'the refusal is cached, not re-parsed');
    assert.ok(stats.bytes < 1024, 'the oversized rendering was not cached');
  });
});
