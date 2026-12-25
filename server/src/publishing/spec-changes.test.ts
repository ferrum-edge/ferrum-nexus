/**
 * The consumer-facing revision comparison (issues #447 and #448): what it
 * reports, how it classifies it, and the bounds it keeps on any document.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_OPENAPI_REF_LENGTH,
  MAX_SPEC_CHANGE_TEXT,
  MAX_SPEC_CHANGE_UNITS,
  MAX_SPEC_OPERATIONS,
  MAX_SPEC_RENDER_UNITS,
  emptySpecChangeReport,
  type SpecChange,
  type SpecChangeReport,
} from '@ferrum-nexus/shared';

import { assertRenderCost } from './oas.js';
import {
  MAX_TYPE_ENTRIES,
  compareSpecRevisions,
  compareSpecRevisionsSafely,
  type SpecChangeStats,
} from './spec-changes.js';

const SECRET_INTERNAL_EXAMPLE = /SECRET|internal\.example/;

type Document = Record<string, unknown>;

/** A minimal OpenAPI document. */
function document(paths: Document, components: Document = {}, extra: Document = {}): Document {
  return {
    openapi: '3.1.0',
    info: { title: 'Orders', version: '1.0.0' },
    paths,
    components,
    ...extra,
  };
}

/** One JSON response carrying `schema`. */
function jsonResponse(schema: unknown): Document {
  return { description: 'OK', content: { 'application/json': { schema } } };
}

/** One change as a line: severity, kind, operation, section, location, schema path. */
function line(change: SpecChange): string {
  const operation = change.operation
    ? `${change.operation.method} ${change.operation.path}`
    : '(component)';
  return [
    change.severity,
    change.kind,
    operation,
    change.section,
    change.location ?? '-',
    change.schema_path ?? '-',
  ].join(' | ');
}

function lines(report: SpecChangeReport): string[] {
  return report.changes.map(line);
}

/**
 * A one-operation document parsed from JSON text, so a `__proto__` key arrives
 * as an own property exactly as it would from an upload.
 */
function hostile(properties: string, extraResponses = ''): Document {
  const text =
    '{"openapi":"3.1.0","info":{"title":"Orders","version":"1.0.0"},"paths":{"/x":{"get":' +
    '{"responses":{"200":{"content":{"application/json":{"schema":{"type":"object",' +
    `"properties":${properties}}}}}${extraResponses}}}}}}`;
  return JSON.parse(text) as Document;
}

function stats(): SpecChangeStats {
  return { units: 0, schemaPairs: 0, componentPairs: 0, typeEntries: 0, keyCodeUnits: 0 };
}

describe('consumer-facing revision comparison', () => {
  it('reports nothing for two identical documents', () => {
    const before = document({
      '/orders': { get: { responses: { '200': jsonResponse({ type: 'string' }) } } },
    });
    const report = compareSpecRevisions(before, structuredClone(before));
    assert.deepEqual(report, emptySpecChangeReport());
  });

  it('compares operations behind a referenced Path Item', () => {
    // The referenced item changes GET -> POST while an inline operation and
    // `info` stay identical: the change must surface, not read as no change.
    const before = document(
      {
        '/inline': { get: { responses: { '200': {} } } },
        '/shared': { $ref: '#/components/pathItems/Shared' },
      },
      { pathItems: { Shared: { get: { responses: { '200': {} } } } } },
    );
    const after = document(
      {
        '/inline': { get: { responses: { '200': {} } } },
        '/shared': { $ref: '#/components/pathItems/Shared' },
      },
      { pathItems: { Shared: { post: { responses: { '201': {} } } } } },
    );
    const report = compareSpecRevisions(before, after);
    assert.equal(report.complete, true);
    assert.equal(report.changed, true);
    assert.deepEqual(lines(report), [
      'breaking | operation_removed | GET /shared | operation | - | -',
      'non_breaking | operation_added | POST /shared | operation | - | -',
    ]);
  });

  it('keeps methods written beside a Path Item reference', () => {
    // `/shared` references a component with POST and adds a sibling GET.
    // Removing only the sibling GET is a breaking change the comparison
    // must see, not lose to the reference target.
    const shared = { $ref: '#/components/pathItems/Shared', get: { responses: { '200': {} } } };
    const components = { pathItems: { Shared: { post: { responses: { '201': {} } } } } };
    const before = document(
      { '/inline': { get: { responses: { '200': {} } } }, '/shared': shared },
      components,
    );
    const after = document(
      {
        '/inline': { get: { responses: { '200': {} } } },
        '/shared': { $ref: '#/components/pathItems/Shared' },
      },
      components,
    );
    const report = compareSpecRevisions(before, after);
    assert.equal(report.complete, true);
    assert.equal(report.changed, true);
    assert.deepEqual(lines(report), [
      'breaking | operation_removed | GET /shared | operation | - | -',
    ]);
  });

  it('keeps shared parameters written beside a Path Item reference', () => {
    const components = { pathItems: { Shared: { get: { responses: { '200': {} } } } } };
    const before = document(
      {
        '/shared': {
          $ref: '#/components/pathItems/Shared',
          parameters: [
            { name: 'tenant', in: 'header', required: true, schema: { type: 'string' } },
          ],
        },
      },
      components,
    );
    const after = document({ '/shared': { $ref: '#/components/pathItems/Shared' } }, components);
    const report = compareSpecRevisions(before, after);
    assert.equal(report.complete, true);
    assert.equal(report.changed, true);
    assert.ok(
      lines(report).some((entry) => entry.includes('parameter_removed | GET /shared')),
      lines(report).join('\n'),
    );
  });

  it('reads a large Path Item shared by many paths without copying it', () => {
    // One referenced item with many extension fields behind every path: each
    // path must cost its reference, not the item's size, on both sides.
    const fields: Document = { get: { responses: { '200': {} } } };
    for (let index = 0; index < 20_000; index += 1) fields[`x-field-${index}`] = index;
    let enumerations = 0;
    const shared = new Proxy(fields, {
      ownKeys(target) {
        enumerations += 1;
        return Reflect.ownKeys(target);
      },
    });
    const paths = (): Document => {
      const result: Document = {};
      for (let index = 0; index < 1_900; index += 1) {
        result[`/p${index}`] = { $ref: '#/components/pathItems/Shared' };
      }
      return result;
    };
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths(), { pathItems: { Shared: shared } }),
      document(paths(), { pathItems: { Shared: shared } }),
      { stats: counters },
    );
    assert.equal(report.complete, true);
    assert.equal(report.changed, false);
    assert.equal(enumerations, 0, 'the shared item is never copied or enumerated');
    assert.ok(counters.units < 20 * 1_900, `spent ${counters.units}`);
  });

  it('charges every shared parameter, even ones an operation overrides', () => {
    // A shared item repeats one parameter identity 20,000 times and every
    // operation overrides it down to one survivor: the comparison must pay
    // for the raw list each time it reads it, and stop at its budget.
    const repeated = Array.from({ length: 20_000 }, () => ({ name: 'id', in: 'query' }));
    const operation = {
      parameters: [{ name: 'id', in: 'query', required: true }],
      responses: { '200': {} },
    };
    const components = { pathItems: { Shared: { parameters: repeated, get: operation } } };
    const paths: Document = {};
    for (let index = 0; index < 4; index += 1) {
      paths[`/p${index}`] = { $ref: '#/components/pathItems/Shared' };
    }
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths, components),
      document(structuredClone(paths), components, { 'x-revision': 2 }),
      { unitLimit: 50_000, stats: counters },
    );
    assert.equal(report.complete, false);
    assert.ok(counters.units > 50_000);
  });

  it('walks a broken reference chain shared by many paths once', () => {
    // Every path points into one chain that ends at a missing item: the chain
    // is walked once per document, not once per path.
    const chain: Document = {};
    for (let index = 0; index < 20; index += 1) {
      chain[`H${index}`] = { $ref: `#/components/pathItems/H${index + 1}` };
    }
    // Only the shared tail is counted: every path's own first hop to `H0` is
    // unavoidable, while walking `H1` onwards per path is what memoising saves.
    let reads = 0;
    const count = (key: string | symbol): void => {
      if (key !== 'H0') reads += 1;
    };
    const counted = new Proxy(chain, {
      get(target, key, receiver) {
        count(key);
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        count(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const paths: Document = { '/inline': { get: { responses: { '200': {} } } } };
    for (let index = 0; index < 1_000; index += 1) {
      paths[`/p${index}`] = { $ref: '#/components/pathItems/H0' };
    }
    const report = compareSpecRevisions(
      document(paths, { pathItems: counted }),
      document(structuredClone(paths), { pathItems: counted }),
    );
    assert.equal(report.complete, false);
    assert.ok(reads < 1_000, `read the chain ${reads} times`);
  });

  it('walks a broken tail shared through distinct entries once', () => {
    // 1,000 distinct entries share one hub whose long chain ends at a
    // missing item: the tail is walked once per document, so the comparison
    // stays well inside its budget and still names the inline removal.
    const name = (index: number): string => `T${index}-${'x'.repeat(500)}`;
    const pathItems: Document = { Hub: { $ref: `#/components/pathItems/${name(1)}` } };
    for (let index = 1; index < 30; index += 1) {
      pathItems[name(index)] = { $ref: `#/components/pathItems/${name(index + 1)}` };
    }
    const paths = (withGone: boolean): Document => {
      const result: Document = { '/kept': { get: { responses: { '200': {} } } } };
      if (withGone) result['/gone'] = { get: { responses: { '200': {} } } };
      for (let index = 0; index < 1_000; index += 1) {
        pathItems[`Entry${index}`] = { $ref: '#/components/pathItems/Hub' };
        result[`/e${index}`] = { $ref: `#/components/pathItems/Entry${index}` };
      }
      return result;
    };
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths(true), { pathItems }),
      document(paths(false), { pathItems }),
      { stats: counters },
    );
    assert.equal(report.complete, false, 'the broken references are unreadable');
    assert.equal(report.changed, true);
    assert.deepEqual(lines(report), [
      'breaking | operation_removed | GET /gone | operation | - | -',
    ]);
    // Two pointers per entry and one walk of the tail, not 1,000.
    assert.ok(counters.units < 20_000, `spent ${counters.units}`);
  });

  it('marks the comparison incomplete when a path item is not an object', () => {
    for (const replacement of [null, 'gone', ['get']]) {
      const before = document({
        '/kept': { get: { responses: { '200': {} } } },
        '/gone': { get: { responses: { '200': {} } } },
      });
      const after = document({
        '/kept': { get: { responses: { '200': {} } } },
        '/gone': replacement,
      });
      const report = compareSpecRevisions(before, after);
      // Unread, so incomplete: the notifier sends it as possibly breaking.
      assert.equal(report.complete, false, String(replacement));
      assert.deepEqual(lines(report), []);
    }
  });

  it('ignores extensions beside the paths', () => {
    const before = document({
      '/kept': { get: { responses: { '200': {} } } },
      'x-example': { $ref: '#/examples/Foo' },
    });
    const report = compareSpecRevisions(before, structuredClone(before));
    assert.deepEqual(report, emptySpecChangeReport());
  });

  it('marks the comparison incomplete when a Path Item reference cannot be followed', () => {
    const before = document({ '/shared': { $ref: '#/components/pathItems/Missing' } });
    const report = compareSpecRevisions(before, structuredClone(before));
    assert.equal(report.complete, false);
    assert.equal(report.changed, false);
  });

  it('names operations added, removed and deprecated, removals as breaking', () => {
    const before = document({
      '/orders': { get: { responses: { '200': {} } }, post: { responses: { '201': {} } } },
      '/legacy': { get: { responses: { '200': {} } } },
    });
    const after = document({
      '/orders': {
        get: { deprecated: true, responses: { '200': {} } },
        delete: { responses: { '204': {} } },
      },
    });
    const report = compareSpecRevisions(before, after);
    assert.deepEqual(lines(report), [
      'breaking | operation_removed | POST /orders | operation | - | -',
      'breaking | operation_removed | GET /legacy | operation | - | -',
      'non_breaking | operation_deprecated | GET /orders | operation | - | -',
      'non_breaking | operation_added | DELETE /orders | operation | - | -',
    ]);
    assert.deepEqual(report.counts, {
      breaking: 2,
      non_breaking: 2,
      operations_added: 1,
      operations_removed: 2,
      operations_deprecated: 1,
      operations_changed: 1,
    });
    assert.equal(report.changed, true);
    assert.equal(report.complete, true);
    assert.equal(report.truncated, false);
  });

  it('classifies parameters added, removed and changing requiredness', () => {
    const before = document({
      '/orders/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        get: {
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer' } },
            { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
            { name: 'sort', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': {} },
        },
      },
    });
    const after = document({
      '/orders/{id}': {
        get: {
          parameters: [
            // Moved from the path item onto the operation: not a change.
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: true, schema: { type: 'integer' } },
            { name: 'sort', in: 'query', schema: { type: 'string' } },
            { name: 'expand', in: 'query', schema: { type: 'string' } },
            { name: 'tenant', in: 'header', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': {} },
        },
      },
    });
    assert.deepEqual(lines(compareSpecRevisions(before, after)), [
      'breaking | parameter_required | GET /orders/{id} | parameter | query limit | -',
      'breaking | parameter_added | GET /orders/{id} | parameter | header tenant | -',
      'breaking | parameter_removed | GET /orders/{id} | parameter | header X-Trace | -',
      'non_breaking | parameter_optional | GET /orders/{id} | parameter | query sort | -',
      'non_breaking | parameter_added | GET /orders/{id} | parameter | query expand | -',
    ]);
  });

  it('classifies request bodies from the side of the caller sending them', () => {
    const before = document({
      '/orders': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['item'],
                  properties: {
                    item: { type: 'string' },
                    note: { type: 'string' },
                    amount: { type: 'integer' },
                    mode: { type: 'string', enum: ['a', 'b'] },
                  },
                },
              },
              'application/xml': { schema: { type: 'object' } },
            },
          },
          responses: { '201': {} },
        },
      },
    });
    const after = document({
      '/orders': {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['item', 'quantity'],
                  properties: {
                    item: { type: 'string' },
                    amount: { type: 'number' },
                    mode: { type: 'string', enum: ['a', 'c'] },
                    quantity: { type: 'integer' },
                    coupon: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '201': {} },
        },
      },
    });
    const report = compareSpecRevisions(before, after);
    assert.deepEqual(lines(report), [
      'breaking | request_body_required | POST /orders | request | - | -',
      'breaking | schema_enum_values_removed | POST /orders | request | application/json | mode',
      'breaking | schema_property_added | POST /orders | request | application/json | quantity',
      'breaking | media_type_removed | POST /orders | request | application/xml | -',
      // A caller may now send a number where it sent an integer: wider.
      'non_breaking | schema_type_changed | POST /orders | request | application/json | amount',
      'non_breaking | schema_enum_values_added | POST /orders | request | application/json | mode',
      'non_breaking | schema_property_added | POST /orders | request | application/json | coupon',
      'non_breaking | schema_property_removed | POST /orders | request | application/json | note',
    ]);
    const removed = report.changes.find((change) => change.kind === 'schema_enum_values_removed');
    assert.equal(removed?.from, '"b"');
    const added = report.changes.find((change) => change.schema_path === 'quantity');
    assert.equal(added?.to, 'required');
  });

  it('classifies responses and their schemas from the side of the caller reading them', () => {
    const before = document({
      '/orders/{id}': {
        get: {
          responses: {
            '200': jsonResponse({
              type: 'object',
              required: ['id', 'status'],
              properties: {
                id: { type: 'string' },
                status: { type: 'string', enum: ['open', 'closed'] },
                total: { type: 'integer' },
                lines: {
                  type: 'array',
                  items: { type: 'object', properties: { sku: { type: 'string' } } },
                },
              },
            }),
            '404': { description: 'Missing' },
          },
        },
      },
    });
    const after = document({
      '/orders/{id}': {
        get: {
          responses: {
            '200': jsonResponse({
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
                status: { type: 'string', enum: ['open', 'closed', 'held'] },
                total: { type: 'number' },
                lines: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { sku: { type: 'string' }, price: { type: 'number' } },
                  },
                },
                currency: { type: 'string' },
              },
            }),
            '429': { description: 'Slow down' },
          },
        },
      },
    });
    const report = compareSpecRevisions(before, after);
    const at = 'GET /orders/{id} | response | 200 application/json';
    assert.deepEqual(lines(report), [
      `breaking | schema_property_optional | ${at} | status`,
      `breaking | schema_enum_values_added | ${at} | status`,
      `breaking | schema_type_changed | ${at} | total`,
      `non_breaking | schema_property_added | ${at} | lines[].price`,
      `non_breaking | schema_property_added | ${at} | currency`,
      'non_breaking | response_added | GET /orders/{id} | response | 429 | -',
      // An error the caller will no longer get does not break it.
      'non_breaking | response_removed | GET /orders/{id} | response | 404 | -',
    ]);
    const typeChange = report.changes.find((change) => change.kind === 'schema_type_changed');
    assert.equal(typeChange?.from, 'integer');
    assert.equal(typeChange?.to, 'number');
    assert.equal(report.counts.operations_changed, 1);
  });

  it('treats a removed success response as breaking', () => {
    const before = document({ '/orders': { get: { responses: { '200': {}, '500': {} } } } });
    const after = document({ '/orders': { get: { responses: { '202': {} } } } });
    assert.deepEqual(lines(compareSpecRevisions(before, after)), [
      'breaking | response_removed | GET /orders | response | 200 | -',
      'non_breaking | response_added | GET /orders | response | 202 | -',
      'non_breaking | response_removed | GET /orders | response | 500 | -',
    ]);
  });

  it('compares a shared component once, however many operations reference it', () => {
    const paths: Document = {};
    for (let index = 0; index < 300; index += 1) {
      paths[`/orders/${index}`] = {
        get: { responses: { '200': jsonResponse({ $ref: '#/components/schemas/Order' }) } },
        post: {
          requestBody: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          responses: { '201': {} },
        },
      };
    }
    const order = (properties: Document): Document => ({
      schemas: { Order: { type: 'object', properties } },
    });
    const before = document(paths, order({ id: { type: 'string' }, status: { type: 'string' } }));
    const after = document(structuredClone(paths), order({ id: { type: 'string' } }));
    const counters = stats();
    const report = compareSpecRevisions(before, after, { stats: counters });

    // Once per direction, never once per operation.
    assert.deepEqual(lines(report), [
      'breaking | schema_property_removed | (component) | response | #/components/schemas/Order | status',
      'non_breaking | schema_property_removed | (component) | request | #/components/schemas/Order | status',
    ]);
    assert.equal(counters.componentPairs, 2);
    // Each direction compares `Order` and its `id` property: four pairs in all.
    assert.equal(counters.schemaPairs, 4);
    assert.equal(report.counts.operations_changed, 0);
  });

  it('terminates on a component that references itself', () => {
    const node = (properties: Document): Document => ({
      schemas: {
        Node: {
          type: 'object',
          properties: { child: { $ref: '#/components/schemas/Node' }, ...properties },
        },
      },
    });
    const paths = {
      '/tree': {
        get: { responses: { '200': jsonResponse({ $ref: '#/components/schemas/Node' }) } },
      },
    };
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths, node({ name: { type: 'string' } })),
      document(paths, node({ name: { type: 'string' }, value: { type: 'integer' } })),
      { stats: counters },
    );
    assert.deepEqual(lines(report), [
      'non_breaking | schema_property_added | (component) | response | #/components/schemas/Node | value',
    ]);
    assert.equal(counters.componentPairs, 1);
  });

  it('stops at its budget and says the result is incomplete', () => {
    const paths = (count: number): Document => {
      const result: Document = {};
      for (let index = 0; index < count; index += 1) {
        result[`/p${index}`] = { get: { responses: { '200': {} } } };
      }
      return result;
    };
    const counters = stats();
    const report = compareSpecRevisions(document(paths(200)), document({}), {
      unitLimit: 50,
      stats: counters,
    });
    // Spending stops at the budget, and the result says it is incomplete;
    // the notifier sends an incomplete comparison as possibly breaking.
    assert.equal(report.complete, false);
    assert.ok(report.counts.operations_removed < 200);
    assert.ok(counters.units > 50 && counters.units <= 51, `spent ${counters.units}`);
  });

  it('lists breaking changes first and counts past the list cap', () => {
    const operations = (names: string[]): Document =>
      Object.fromEntries(names.map((name) => [`/${name}`, { get: { responses: { '200': {} } } }]));
    const report = compareSpecRevisions(
      document(operations(['a', 'b', 'c', 'd', 'e'])),
      document(operations(['f', 'g', 'h', 'i', 'j'])),
      { listLimit: 3 },
    );
    assert.deepEqual(
      report.changes.map((change) => `${change.kind} ${change.operation?.path}`),
      ['operation_removed /a', 'operation_removed /b', 'operation_removed /c'],
    );
    assert.equal(report.truncated, true);
    assert.equal(report.counts.breaking, 5);
    assert.equal(report.counts.non_breaking, 5);
  });

  it('reads hostile keys as names, without touching any prototype', () => {
    const before = hostile('{"__proto__":{"type":"string"},"constructor":{"type":"string"}}');
    const after = hostile(
      '{"__proto__":{"type":"integer"},"hasOwnProperty":{"type":"string"}}',
      ',"__proto__":{"description":"odd"}',
    );
    const report = compareSpecRevisions(before, after);
    const at = 'GET /x | response | 200 application/json';
    assert.deepEqual(lines(report), [
      `breaking | schema_type_changed | ${at} | __proto__`,
      `breaking | schema_property_removed | ${at} | constructor`,
      `non_breaking | schema_property_added | ${at} | hasOwnProperty`,
      'non_breaking | response_added | GET /x | response | __proto__ | -',
    ]);
    assert.equal(({} as { type?: unknown }).type, undefined);
    assert.equal(({} as { description?: unknown }).description, undefined);
  });

  it('cuts long provider-written names', () => {
    const name = 'p'.repeat(500);
    const before = document({
      '/x': { get: { responses: { '200': jsonResponse({ type: 'object' }) } } },
    });
    const after = document({
      '/x': {
        get: {
          responses: {
            '200': jsonResponse({ type: 'object', properties: { [name]: { type: 'string' } } }),
          },
        },
      },
    });
    const [change] = compareSpecRevisions(before, after).changes;
    assert.equal(change?.schema_path?.length, MAX_SPEC_CHANGE_TEXT);
    assert.ok(change?.schema_path?.endsWith('…'));
  });

  it('never carries descriptions, examples, servers or extensions', () => {
    const shared = {
      servers: [{ url: 'https://backend.internal.example:8443/v1' }],
      'x-internal': 'SECRET-EXTENSION',
    };
    const operation = (properties: Document): Document => ({
      description: 'SECRET-OPERATION-DESCRIPTION',
      'x-owner': 'SECRET-OWNER',
      responses: {
        '200': jsonResponse({
          type: 'object',
          description: 'SECRET-SCHEMA-DESCRIPTION',
          example: { token: 'SECRET-EXAMPLE' },
          properties,
        }),
      },
    });
    const before = document(
      { '/x': { get: operation({ a: { type: 'string', description: 'SECRET-A' } }) } },
      {},
      { ...shared, info: { title: 'Orders', version: '1', description: 'SECRET-INFO-1' } },
    );
    const after = document(
      { '/x': { get: operation({ b: { type: 'string', description: 'SECRET-B' } }) } },
      {},
      {
        ...shared,
        servers: [{ url: 'https://other.internal.example' }],
        info: { title: 'Orders', version: '2', description: 'SECRET-INFO-2' },
      },
    );
    const report = compareSpecRevisions(before, after);
    assert.deepEqual(report.info_changes, ['version', 'description']);
    assert.equal(report.counts.breaking, 1);
    const text = JSON.stringify(report);
    assert.doesNotMatch(text, SECRET_INTERNAL_EXAMPLE);
  });

  // A regression here would hang rather than fail, so it is given a deadline.
  it('reads at most a bounded prefix of a `type` list, however long', { timeout: 10_000 }, () => {
    // Junk names are not types, so the only ones that count are the seven
    // JSON Schema ones, and a list is read no further than a type list can be.
    const junk = Array.from({ length: 100_000 }, (_, index) => `t${index}`);
    const paths = (types: string[]): Document => {
      const result: Document = {};
      for (let index = 0; index < 200; index += 1) {
        result[`/p${index}`] = {
          get: { responses: { '200': jsonResponse({ type: types }) } },
        };
      }
      return result;
    };
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths(junk)),
      document(paths([...junk, 'string'])),
      { stats: counters },
    );
    assert.equal(report.complete, true);
    assert.equal(report.counts.breaking + report.counts.non_breaking, 0);
    assert.ok(counters.units < 2_000, `spent ${counters.units}`);
    // Two lists per schema pair, each read no further than the bound.
    assert.equal(counters.schemaPairs, 200);
    assert.ok(
      counters.typeEntries <= counters.schemaPairs * 2 * MAX_TYPE_ENTRIES,
      `read ${counters.typeEntries} type entries`,
    );

    // A real list still compares.
    const widened = compareSpecRevisions(
      document({ '/x': { get: { responses: { '200': jsonResponse({ type: ['string'] }) } } } }),
      document({
        '/x': { get: { responses: { '200': jsonResponse({ type: ['string', 'null'] }) } } },
      }),
    );
    assert.deepEqual(lines(widened), [
      // The schema itself: its path is the empty string.
      'breaking | schema_type_changed | GET /x | response | 200 application/json | ',
    ]);
  });

  it('compares `required` even where the schema declares no properties', () => {
    const body = (required: string[]): Document => ({
      '/orders': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: { allOf: [{ $ref: '#/components/schemas/Base' }, { required }] },
              },
            },
          },
          responses: { '201': {} },
        },
      },
    });
    const components = {
      schemas: { Base: { type: 'object', properties: { id: { type: 'string' } } } },
    };
    const report = compareSpecRevisions(
      document(body([]), components),
      document(body(['id']), components),
    );
    assert.deepEqual(lines(report), [
      'breaking | schema_property_required | POST /orders | request | application/json | allOf[1].id',
    ]);
  });

  it('never throws out of the safe comparison', () => {
    const failing = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
        getOwnPropertyDescriptor() {
          throw new Error('boom');
        },
      },
    ) as Document;
    const errors: unknown[] = [];
    const report = compareSpecRevisionsSafely(failing, document({}), (error) => errors.push(error));
    assert.deepEqual(report, emptySpecChangeReport(false));
    assert.equal(errors.length, 1);
  });

  it('is deterministic', () => {
    const before = document({
      '/a': { get: { responses: { '200': jsonResponse({ type: 'string', enum: ['x', 'y'] }) } } },
      '/b': { post: { responses: { '201': {} } } },
    });
    const after = document({
      '/a': { get: { responses: { '200': jsonResponse({ type: 'string', enum: ['y', 'z'] }) } } },
      '/c': { get: { responses: { '200': {} } } },
    });
    assert.deepEqual(compareSpecRevisions(before, after), compareSpecRevisions(before, after));
  });

  it('still names a small enum change between a reference and an inline schema', () => {
    const before = document(
      {
        '/orders': {
          get: {
            responses: {
              '200': jsonResponse({
                type: 'object',
                properties: { status: { $ref: '#/components/schemas/Status' } },
              }),
            },
          },
        },
      },
      { schemas: { Status: { type: 'string', enum: ['open', 'closed'] } } },
    );
    const after = document({
      '/orders': {
        get: {
          responses: {
            '200': jsonResponse({
              type: 'object',
              properties: { status: { type: 'string', enum: ['open', 'void'] } },
            }),
          },
        },
      },
    });
    const report = compareSpecRevisions(before, after);
    const at = 'GET /orders | response | 200 application/json';
    assert.deepEqual(lines(report), [
      `breaking | schema_enum_values_added | ${at} | status`,
      `non_breaking | schema_enum_values_removed | ${at} | status`,
    ]);
    assert.equal(report.changes[0]?.to, '"void"');
    assert.equal(report.changes[1]?.from, '"closed"');
    assert.equal(report.complete, true);
  });

  it('keys a shared enum once, however many inline enums it is compared with', () => {
    const operations = 50;
    const run = (length: number): { report: SpecChangeReport; counters: SpecChangeStats } => {
      const values = Array.from({ length: 64 }, (_, index) => String(index).padStart(length, 'v'));
      const beforePaths: Document = {};
      const afterPaths: Document = {};
      for (let index = 0; index < operations; index += 1) {
        beforePaths[`/p${index}`] = {
          get: { responses: { '200': jsonResponse({ $ref: '#/components/schemas/Shared' }) } },
        };
        afterPaths[`/p${index}`] = {
          get: { responses: { '200': jsonResponse({ type: 'string', enum: ['x'] }) } },
        };
      }
      const before = document(beforePaths, {
        schemas: { Shared: { type: 'string', enum: values } },
      });
      const counters = stats();
      const report = compareSpecRevisions(before, document(afterPaths), { stats: counters });
      return { report, counters };
    };
    const short = run(2);
    const long = run(16_000);

    // Every pair is compared, and finds the same thing whatever the length.
    assert.equal(long.report.complete, true);
    assert.deepEqual(long.report.counts, short.report.counts);
    assert.equal(long.report.counts.operations_changed, operations);
    // The shared array's strings are read once, each inline `x` once.
    assert.equal(long.counters.keyCodeUnits, 64 * 16_000 + operations);
    // And charged once, on the comparison's running total of keyed text.
    assert.equal(
      long.counters.units - short.counters.units,
      Math.ceil((64 * 16_000 + operations) / 256) - Math.ceil((64 * 2 + operations) / 256),
    );
  });

  it('tells long enum values of one length apart', () => {
    const values = (changed: string | null): string[] =>
      Array.from({ length: 40 }, (_, index) =>
        (index === 7 && changed !== null ? changed : String(index)).padStart(20_000, 'w'),
      );
    const component = (enumValues: string[]): Document => ({
      schemas: { Shared: { type: 'string', enum: enumValues } },
    });
    const paths: Document = {
      '/x': {
        get: {
          responses: {
            '200': jsonResponse({
              type: 'object',
              properties: { value: { $ref: '#/components/schemas/Shared' } },
            }),
          },
        },
      },
    };
    const counters = stats();
    const report = compareSpecRevisions(
      document(paths, component(values(null))),
      document(structuredClone(paths), component(values('z'))),
      { stats: counters },
    );
    assert.deepEqual(
      report.changes.map((change) => `${change.severity} ${change.kind}`),
      ['breaking schema_enum_values_added', 'non_breaking schema_enum_values_removed'],
    );
    assert.equal(report.complete, true);
    // Each document's array once, plus the `value` property names.
    assert.equal(counters.keyCodeUnits, 2 * 40 * 20_000 + 2 * 'value'.length);
  });

  it('keeps a realistic inlined enum within the budget', () => {
    // About the size of the IANA time zone list, inlined in every operation.
    const zones = (): string[] =>
      Array.from({ length: 600 }, (_, index) => `Zone/City_Name_${String(index).padStart(3, '0')}`);
    assert.equal(zones().join('').length, 10_800);
    const paths: Document = {};
    for (let index = 0; index < 75; index += 1) {
      paths[`/p${index}`] = {
        get: { responses: { '200': jsonResponse({ type: 'string', enum: zones() }) } },
      };
    }
    const before = document(paths);
    const counters = stats();
    const report = compareSpecRevisions(before, structuredClone(before), { stats: counters });

    assert.deepEqual(report, emptySpecChangeReport());
    // Each of the 150 arrays is keyed once.
    assert.equal(counters.keyCodeUnits, 150 * 10_800);
  });

  it('keys the long property and required names of a shared schema once', () => {
    const operations = 40;
    const run = (name: string): { report: SpecChangeReport; counters: SpecChangeStats } => {
      const beforePaths: Document = {};
      const afterPaths: Document = {};
      for (let index = 0; index < operations; index += 1) {
        beforePaths[`/p${index}`] = {
          get: { responses: { '200': jsonResponse({ $ref: '#/components/schemas/Shared' }) } },
        };
        afterPaths[`/p${index}`] = {
          get: {
            responses: {
              '200': jsonResponse({
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
              }),
            },
          },
        };
      }
      const before = document(beforePaths, {
        schemas: {
          Shared: { type: 'object', properties: { [name]: { type: 'string' } }, required: [name] },
        },
      });
      const counters = stats();
      const report = compareSpecRevisions(before, document(afterPaths), { stats: counters });
      return { report, counters };
    };
    const short = run('n');
    const long = run('n'.repeat(20_000));

    assert.equal(long.report.complete, true);
    assert.deepEqual(long.report.counts, short.report.counts);
    // The shared names once, each inline `id` twice (property and required).
    assert.equal(long.counters.keyCodeUnits, 2 * 20_000 + operations * 4);
    assert.equal(
      long.counters.units - short.counters.units,
      Math.ceil((2 * 20_000 + operations * 4) / 256) - Math.ceil((2 + operations * 4) / 256),
    );
  });

  it('keys a shared parameter once, however many operations reference it', () => {
    const run = (name: string): { report: SpecChangeReport; counters: SpecChangeStats } => {
      const paths: Document = {};
      for (let index = 0; index < 100; index += 1) {
        paths[`/p${index}`] = {
          get: {
            parameters: [{ $ref: '#/components/parameters/Trace' }],
            responses: { '200': {} },
          },
        };
      }
      const components: Document = {
        parameters: { Trace: { name, in: 'header', schema: { type: 'string' } } },
      };
      const counters = stats();
      const report = compareSpecRevisions(
        document(paths, components),
        document(structuredClone(paths), structuredClone(components)),
        { stats: counters },
      );
      return { report, counters };
    };
    const short = run('X-Trace');
    const long = run('X-'.padEnd(20_000, 'a'));

    assert.deepEqual(long.report, emptySpecChangeReport());
    // `in` and `name`, once per document.
    assert.equal(long.counters.keyCodeUnits, 2 * ('header'.length + 20_000));
    assert.equal(
      long.counters.units - short.counters.units,
      Math.ceil((2 * 20_006) / 256) - Math.ceil((2 * 13) / 256),
    );
  });

  it('fits a pair of the largest accepted documents of small inline parameters', () => {
    // As many parameter rows as the render limit allows, over as many
    // operations as a document may declare, each its own small inline object.
    const operations = MAX_SPEC_OPERATIONS;
    const methods = ['get', 'put', 'post'] as const;
    const paths: Document = {};
    let rows = 0;
    for (let index = 0; index < operations; index += 1) {
      const count = Math.floor(MAX_SPEC_RENDER_UNITS / operations) + (index < 1_000 ? 1 : 0);
      const parameters = Array.from({ length: count }, (_, position) => ({
        name: `p${position}`,
        in: 'query',
      }));
      rows += count;
      const path = `/p${Math.floor(index / methods.length)}`;
      const item = (paths[path] ??= {}) as Document;
      item[methods[index % methods.length]!] = { parameters };
    }
    assert.equal(rows, MAX_SPEC_RENDER_UNITS);
    const before = document(paths);
    // Accepted: exactly at the render limit.
    assertRenderCost(before, paths);

    const counters = stats();
    const report = compareSpecRevisions(before, structuredClone(before), { stats: counters });

    assert.deepEqual(report, emptySpecChangeReport());
    // One unit per operation and per parameter of each document, and the
    // keyed text by its total length rather than a unit per parameter.
    assert.equal(counters.units, operations + 2 * rows + Math.ceil(counters.keyCodeUnits / 256));
    assert.ok(counters.units <= MAX_SPEC_CHANGE_UNITS);
  });
});

describe('consumer-facing revision comparison: keywords one revision omits', () => {
  /** A `POST /orders` whose required JSON request body has `schema`. */
  function sent(schema: unknown): Document {
    return document({
      '/orders': {
        post: {
          requestBody: { required: true, content: { 'application/json': { schema } } },
          responses: { '200': {} },
        },
      },
    });
  }

  /** A `GET /orders` whose 200 JSON response has `schema`. */
  function read(schema: unknown): Document {
    return document({ '/orders': { get: { responses: { '200': jsonResponse(schema) } } } });
  }

  const SENT = 'POST /orders | request | application/json';
  const READ = 'GET /orders | response | 200 application/json';
  const choices = [{ enum: ['open'] }, { enum: ['closed'] }];
  const text = { type: 'string' };

  it('reads a new `anyOf` or `oneOf` as restricting a sent schema (#849)', () => {
    for (const composition of ['anyOf', 'oneOf']) {
      // `"draft"` was a valid body and no longer is.
      const report = compareSpecRevisions(sent(text), sent({ ...text, [composition]: choices }));
      assert.deepEqual(lines(report), [`breaking | schema_composition_changed | ${SENT} | `]);
      assert.equal(report.counts.breaking, 1);
      assert.equal(report.changes[0]?.from, `${composition} of 0`);
      assert.equal(report.changes[0]?.to, `${composition} of 2`);
      // Dropped from a sent schema, it accepts more.
      assert.deepEqual(
        lines(compareSpecRevisions(sent({ ...text, [composition]: choices }), sent(text))),
        [`non_breaking | schema_composition_changed | ${SENT} | `],
      );
      // Dropped from a read one, the caller may now read any string.
      assert.deepEqual(
        lines(compareSpecRevisions(read({ ...text, [composition]: choices }), read(text))),
        [`breaking | schema_composition_changed | ${READ} | `],
      );
      // Added to a read one, it sends less.
      assert.deepEqual(
        lines(compareSpecRevisions(read(text), read({ ...text, [composition]: choices }))),
        [`non_breaking | schema_composition_changed | ${READ} | `],
      );
    }
  });

  it('calls any change to the number of `oneOf` entries breaking (#849)', () => {
    const before = [text, { type: 'integer' }];
    // `"pending"` matched the string entry only; now it matches two, which
    // `oneOf` refuses.
    const after = [...before, { enum: ['pending'] }];
    for (const [from, to] of [
      [before, after],
      [after, before],
    ]) {
      assert.deepEqual(lines(compareSpecRevisions(sent({ oneOf: from }), sent({ oneOf: to }))), [
        `breaking | schema_composition_changed | ${SENT} | `,
      ]);
      assert.deepEqual(lines(compareSpecRevisions(read({ oneOf: from }), read({ oneOf: to }))), [
        `breaking | schema_composition_changed | ${READ} | `,
      ]);
    }
  });

  it('keeps the count rule for `anyOf` alternatives and `allOf` members (#849)', () => {
    const before = { anyOf: [text, { type: 'integer' }] };
    const after = { anyOf: [text, { type: 'integer' }, { type: 'boolean' }] };
    // Another alternative accepts more.
    assert.deepEqual(lines(compareSpecRevisions(sent(before), sent(after))), [
      `non_breaking | schema_composition_changed | ${SENT} | `,
    ]);
    assert.deepEqual(lines(compareSpecRevisions(sent(after), sent(before))), [
      `breaking | schema_composition_changed | ${SENT} | `,
    ]);
    // A new `allOf` restricts, as it always did.
    assert.deepEqual(
      lines(compareSpecRevisions(sent(text), sent({ ...text, allOf: [{ minLength: 1 }] }))),
      [`breaking | schema_composition_changed | ${SENT} | `],
    );
    assert.deepEqual(
      lines(
        compareSpecRevisions(sent({ allOf: [text] }), sent({ allOf: [text, { minLength: 1 }] })),
      ),
      [`breaking | schema_composition_changed | ${SENT} | `],
    );
  });

  it('compares array items against an omitted `items` as against any value (#850)', () => {
    const untyped = { type: 'array' };
    const strings = { type: 'array', items: { type: 'string' } };
    // `[12]` was a valid body and no longer is, with or without `items: {}`.
    for (const before of [untyped, { ...untyped, items: {} }]) {
      const report = compareSpecRevisions(sent(before), sent(strings));
      assert.deepEqual(lines(report), [`breaking | schema_type_changed | ${SENT} | []`]);
      assert.equal(report.changes[0]?.from, 'any');
      assert.equal(report.changes[0]?.to, 'string');
    }
    // A response that drops `items` may now send integers.
    assert.deepEqual(lines(compareSpecRevisions(read(strings), read(untyped))), [
      `breaking | schema_type_changed | ${READ} | []`,
    ]);
    // A sent schema that drops `items` accepts more.
    assert.deepEqual(lines(compareSpecRevisions(sent(strings), sent(untyped))), [
      `non_breaking | schema_type_changed | ${SENT} | []`,
    ]);
    // Omitted and empty are the same thing.
    assert.deepEqual(
      lines(compareSpecRevisions(sent(untyped), sent({ ...untyped, items: {} }))),
      [],
    );
    // A schema that stops being a string reports that, not its new items too.
    assert.deepEqual(lines(compareSpecRevisions(sent(text), sent(strings))), [
      `breaking | schema_type_changed | ${SENT} | `,
    ]);
  });

  it('reads `items` beside an untyped composition that may be an array (#850)', () => {
    const either = {
      properties: { id: { type: 'string' } },
      anyOf: [{ type: 'object' }, { type: 'array' }],
    };
    assert.deepEqual(
      lines(compareSpecRevisions(sent(either), sent({ ...either, items: { type: 'string' } }))),
      [`breaking | schema_type_changed | ${SENT} | []`],
    );
  });

  it('reports `items` added in two operations that share its schema (#850)', () => {
    const twice = (items: Document | null): Document =>
      document(
        Object.fromEntries(
          ['/a', '/b'].map((path) => [
            path,
            {
              post: {
                requestBody: {
                  content: {
                    'application/json': {
                      schema: items ? { type: 'array', items } : { type: 'array' },
                    },
                  },
                },
                responses: { '200': {} },
              },
            },
          ]),
        ),
        { schemas: { Name: { type: 'string' } } },
      );
    const report = compareSpecRevisions(twice(null), twice({ $ref: '#/components/schemas/Name' }));
    assert.deepEqual(lines(report), [
      'breaking | schema_type_changed | POST /a | request | application/json | []',
      'breaking | schema_type_changed | POST /b | request | application/json | []',
    ]);
    assert.equal(report.counts.operations_changed, 2);
  });

  it('reads an omitted media type schema as any value, not as invalid', () => {
    const at = 'POST /orders | parameter | query filter application/json';
    const filtered = (media: Document): Document =>
      document({
        '/orders': {
          post: {
            parameters: [{ in: 'query', name: 'filter', content: { 'application/json': media } }],
            responses: { '200': {} },
          },
        },
      });
    // Dropping the schema accepts more; dropping `{}` changes nothing.
    assert.deepEqual(lines(compareSpecRevisions(filtered({ schema: text }), filtered({}))), [
      `non_breaking | schema_type_changed | ${at} | `,
    ]);
    assert.deepEqual(lines(compareSpecRevisions(filtered({ schema: {} }), filtered({}))), []);
    // The same for a request body's media type.
    const body = (media: Document): Document =>
      document({
        '/orders': {
          post: {
            requestBody: { content: { 'application/json': media } },
            responses: { '200': {} },
          },
        },
      });
    assert.deepEqual(lines(compareSpecRevisions(body({}), body({ schema: text }))), [
      `breaking | schema_type_changed | ${SENT} | `,
    ]);
  });

  it('follows a media type that is a reference', () => {
    const at = 'POST /orders | parameter | query filter application/json';
    const filtered = (media: unknown, type: string): Document =>
      document(
        {
          '/orders': {
            post: {
              parameters: [{ in: 'query', name: 'filter', content: { 'application/json': media } }],
              responses: { '200': {} },
            },
          },
        },
        { mediaTypes: { Filter: { schema: { type } } } },
      );
    const referenced = { $ref: '#/components/mediaTypes/Filter' };
    assert.deepEqual(
      lines(compareSpecRevisions(filtered(referenced, 'string'), filtered(referenced, 'integer'))),
      [`breaking | schema_type_changed | ${at} | `],
    );
    assert.deepEqual(
      lines(
        compareSpecRevisions(
          filtered({ schema: text }, 'integer'),
          filtered(referenced, 'integer'),
        ),
      ),
      [`breaking | schema_type_changed | ${at} | `],
    );
    // And when a parameter switches from `schema` to a referenced media type.
    const direct = document(
      {
        '/orders': {
          post: {
            parameters: [{ in: 'query', name: 'filter', schema: text }],
            responses: { '200': {} },
          },
        },
      },
      { mediaTypes: { Filter: { schema: { type: 'integer' } } } },
    );
    assert.deepEqual(lines(compareSpecRevisions(direct, filtered(referenced, 'integer'))), [
      `breaking | media_type_added | ${at} | -`,
      'breaking | schema_type_changed | POST /orders | parameter | query filter | ',
    ]);
  });

  it('reads a media type by its own `schema`, and reports one it cannot read', () => {
    for (const openapi of ['3.0.3', '3.1.0', '3.2.0']) {
      const mediaTypes = {
        Old: { schema: text },
        Loop: { $ref: '#/components/mediaTypes/Again' },
        Again: { $ref: '#/components/mediaTypes/Loop' },
      };
      const at = (media: unknown): Document => ({ 'application/json': media });
      const versions = {
        sent: (media: unknown): Document =>
          document(
            {
              '/orders': {
                post: { requestBody: { content: at(media) }, responses: { '200': {} } },
              },
            },
            { mediaTypes },
            { openapi },
          ),
        read: (media: unknown): Document =>
          document(
            {
              '/orders': {
                get: { responses: { '200': { description: 'OK', content: at(media) } } },
              },
            },
            { mediaTypes },
            { openapi },
          ),
      };
      for (const [direction, build] of Object.entries(versions)) {
        const place = direction === 'sent' ? SENT : READ;
        const changes = (from: unknown, to: unknown): string[] =>
          compareSpecRevisions(build(from), build(to)).changes.map(
            (change) => `${line(change)} | ${change.from} -> ${change.to}`,
          );
        const label = `${openapi} ${direction}`;
        const changed = (from: string, to: string): string[] => [
          `breaking | schema_type_changed | ${place} |  | ${from} -> ${to}`,
        ];
        const integer = { type: 'integer' };
        // The media type's own `schema` is what the gateway enforces and the
        // portal shows, whatever a `$ref` beside it names.
        for (const ref of ['#/components/mediaTypes/Old', '#/components/mediaTypes/Nope']) {
          assert.deepEqual(
            changes({ schema: text }, { $ref: ref, schema: integer }),
            changed('string', 'integer'),
            `${label} ${ref}`,
          );
          assert.deepEqual(
            changes({ $ref: ref, schema: integer }, { schema: text }),
            changed('integer', 'string'),
            `${label} ${ref} reversed`,
          );
        }
        // A reference with no `schema` beside it that cannot be followed
        // (dangling, or a loop) is a change to something unknown: breaking.
        for (const ref of ['#/components/mediaTypes/Nope', '#/components/mediaTypes/Loop']) {
          assert.deepEqual(
            changes({ schema: text }, { $ref: ref }),
            changed('string', `$ref ${ref}`),
            `${label} ${ref}`,
          );
          assert.deepEqual(
            changes({ $ref: ref }, { schema: text }),
            changed(`$ref ${ref}`, 'string'),
            `${label} ${ref} reversed`,
          );
          assert.deepEqual(changes({ $ref: ref }, { $ref: ref }), [], `${label} ${ref} same`);
        }
        // A reference that can be followed still is.
        assert.deepEqual(
          changes({ $ref: '#/components/mediaTypes/Old' }, { schema: integer }),
          changed('string', 'integer'),
          `${label} followed`,
        );
        assert.deepEqual(
          changes({ $ref: '#/components/mediaTypes/Old' }, { schema: text }),
          [],
          `${label} followed, same`,
        );
      }
    }
  });

  it('reads the first `schema` along a media type reference chain', () => {
    const body = (first: string, schemas: Document = {}, media?: unknown): Document =>
      document(
        {
          '/orders': {
            post: {
              requestBody: {
                content: {
                  'application/json': media ?? { $ref: '#/components/mediaTypes/A' },
                },
              },
              responses: { '200': {} },
            },
          },
        },
        {
          mediaTypes: {
            A: { $ref: '#/components/mediaTypes/B', schema: { type: first } },
            B: { schema: text },
          },
          schemas,
        },
        { openapi: '3.2.0' },
      );
    const changes = (from: Document, to: Document): string[] =>
      compareSpecRevisions(from, to).changes.map(
        (change) => `${line(change)} | ${change.from} -> ${change.to}`,
      );
    // `A` carries its own schema: `B` beyond it is not what is enforced.
    assert.deepEqual(changes(body('string'), body('integer')), [
      `breaking | schema_type_changed | ${SENT} |  | string -> integer`,
    ]);
    assert.deepEqual(changes(body('string'), body('string')), []);
    // A schema that could be read, now behind a reference that cannot, is
    // reported even when both are written as the same `$ref`.
    const order = { Order: { type: 'object' } };
    assert.deepEqual(
      changes(
        body('string', order, { schema: { $ref: '#/components/schemas/Order' } }),
        body('string', {}, { $ref: '#/components/schemas/Order' }),
      ),
      [`breaking | schema_type_changed | ${SENT} |  | object -> $ref #/components/schemas/Order`],
    );
  });

  it('tells unreadable media types apart by their whole reference, and reads a chain once', () => {
    const body = (media: unknown, mediaTypes: Document = {}): Document =>
      document(
        {
          '/orders': {
            post: {
              requestBody: { content: { 'application/json': media } },
              responses: { '200': {} },
            },
          },
        },
        { mediaTypes },
        { openapi: '3.2.0' },
      );
    // Two dangling references whose descriptions are cut to the same text.
    const prefix = `#/components/mediaTypes/${'x'.repeat(300)}`;
    const report = compareSpecRevisions(body({ $ref: `${prefix}A` }), body({ $ref: `${prefix}B` }));
    assert.deepEqual(lines(report), [`breaking | schema_type_changed | ${SENT} | `]);
    // Thousands of references into one 32-hop chain read it once per side.
    const mediaTypes: Document = {};
    for (let index = 0; index < 31; index += 1) {
      mediaTypes[`M${index}`] = { $ref: `#/components/mediaTypes/M${index + 1}` };
    }
    mediaTypes.M31 = { schema: text };
    const operations = 2_000;
    const build = (lastType: string): Document => {
      const paths: Document = {};
      for (let index = 0; index < operations; index += 1) {
        const request =
          index === operations - 1
            ? { schema: { type: lastType } }
            : { $ref: '#/components/mediaTypes/M0' };
        paths[`/o${index}`] = {
          post: {
            requestBody: { content: { 'application/json': request } },
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { $ref: '#/components/mediaTypes/M0' } },
              },
            },
          },
        };
      }
      return document(paths, { mediaTypes }, { openapi: '3.2.0' });
    };
    const chained = compareSpecRevisions(build('string'), build('integer'));
    assert.equal(chained.complete, true);
    assert.deepEqual(lines(chained), [
      `breaking | schema_type_changed | POST /o${operations - 1} | request | application/json | `,
    ]);
  });

  it('does not report a parameter switch between two unreadable values written alike', () => {
    const at = 'POST /orders | parameter | query filter';
    const filtered = (parameter: Document): Document =>
      document(
        {
          '/orders': {
            post: {
              parameters: [{ in: 'query', name: 'filter', ...parameter }],
              responses: { '200': {} },
            },
          },
        },
        {},
        { openapi: '3.2.0' },
      );
    const missing = { $ref: '#/components/schemas/Missing' };
    assert.deepEqual(
      lines(
        compareSpecRevisions(
          filtered({ schema: missing }),
          filtered({ content: { 'application/json': missing } }),
        ),
      ),
      [`breaking | media_type_added | ${at} application/json | -`],
    );
  });

  it('reads a long media reference chain once per side, outside the budget', () => {
    const links = 10_000;
    const mediaTypes: Document = {};
    for (let index = 0; index < links; index += 1) {
      mediaTypes[`L${index}`] = { $ref: `#/components/mediaTypes/L${index + 1}` };
    }
    mediaTypes[`L${links}`] = { schema: text };
    const build = (withRemoved: boolean): Document => {
      const paths: Document = {};
      for (let index = 0; index < 200; index += 1) {
        paths[`/o${index}`] = {
          post: {
            requestBody: {
              content: { 'application/json': { $ref: `#/components/mediaTypes/L${index}` } },
            },
            responses: { '200': {} },
          },
        };
      }
      if (withRemoved) paths['/gone'] = { get: { responses: { '200': {} } } };
      return document(paths, { mediaTypes }, { openapi: '3.2.0' });
    };
    // The chain is read once per side, as the shared reference resolver
    // reads one, so its 10,000 links do not spend the comparison's budget.
    const report = compareSpecRevisions(build(true), build(false), { unitLimit: 5_000 });
    assert.equal(report.complete, true);
    assert.deepEqual(lines(report), [
      'breaking | operation_removed | GET /gone | operation | - | -',
    ]);
  });

  it('describes a long unreadable media reference as a short one is, cut', () => {
    const body = (ref: string): Document =>
      document(
        {
          '/orders': {
            post: {
              requestBody: { content: { 'application/json': { $ref: ref } } },
              responses: { '200': {} },
            },
          },
        },
        {},
        { openapi: '3.2.0' },
      );
    const long = `#/components/mediaTypes/${'x'.repeat(512 * 1024)}`;
    const [change] = compareSpecRevisions(body(long), body(`${long}B`)).changes;
    assert.equal(change?.from, `$ref ${long}`.slice(0, MAX_SPEC_CHANGE_TEXT - 1) + '…');
    assert.equal(change?.to, change?.from);
  });

  it('reports a parameter that switches to a `content` it cannot read', () => {
    const at = 'POST /orders | parameter | query filter';
    const filtered = (parameter: Document): Document =>
      document(
        {
          '/orders': {
            post: {
              parameters: [{ in: 'query', name: 'filter', ...parameter }],
              responses: { '200': {} },
            },
          },
        },
        { mediaTypes: { Loop: { $ref: '#/components/mediaTypes/Loop' } } },
        { openapi: '3.2.0' },
      );
    const changes = (from: Document, to: Document): string[] =>
      compareSpecRevisions(filtered(from), filtered(to)).changes.map(
        (change) => `${line(change)} | ${change.from} -> ${change.to}`,
      );
    const dangling = { content: { 'application/json': { $ref: '#/components/mediaTypes/Nope' } } };
    assert.deepEqual(changes({ schema: text }, dangling), [
      `breaking | media_type_added | ${at} application/json | - | null -> null`,
      `breaking | schema_type_changed | ${at} |  | string -> $ref #/components/mediaTypes/Nope`,
    ]);
    assert.deepEqual(changes(dangling, { schema: text }), [
      `breaking | media_type_removed | ${at} application/json | - | null -> null`,
      `breaking | schema_type_changed | ${at} |  | $ref #/components/mediaTypes/Nope -> string`,
    ]);
    // `content` naming no media type (an invalid document) says nothing
    // about the value: reported, not skipped.
    assert.deepEqual(changes({ schema: text }, { content: {} }), [
      `breaking | schema_type_changed | ${at} |  | string -> invalid`,
    ]);
    assert.deepEqual(changes({ content: {} }, { schema: text }), [
      `breaking | schema_type_changed | ${at} |  | invalid -> string`,
    ]);
  });

  it('pays for shared `content` parameters once, as for shared `schema` ones', () => {
    const paths = 1_000;
    const shared = 25;
    const build = (form: 'schema' | 'content', last: string): Document => {
      const items: Document = {};
      for (let index = 0; index < paths; index += 1) {
        const type = index === paths - 1 ? last : 'string';
        const parameters = Array.from({ length: shared }, (_, position) => {
          const schema = { type: position === 0 ? type : 'string' };
          return {
            in: 'query',
            name: `p${position}`,
            ...(form === 'schema' ? { schema } : { content: { 'application/json': { schema } } }),
          };
        });
        items[`/p${index}`] = {
          parameters,
          get: { responses: { '200': {} } },
          post: { responses: { '200': {} } },
        };
      }
      return document(items);
    };
    const cost = (form: 'schema' | 'content'): { units: number; report: SpecChangeReport } => {
      const counters = stats();
      const report = compareSpecRevisions(build(form, 'string'), build(form, 'integer'), {
        stats: counters,
      });
      return { units: counters.units, report };
    };
    const direct = cost('schema');
    const content = cost('content');
    // Two entry units and the schema unit for each distinct pair, the same
    // single unit as a `schema` parameter at every later operation.
    assert.ok(content.units <= direct.units + 2 * paths * shared, `${content.units}`);
    assert.equal(content.report.complete, true);
    assert.equal(content.report.counts.breaking, 1);
    assert.equal(content.report.changes[0]?.operation?.path, `/p${paths - 1}`);
  });

  it('stops at one level below an omitted `items`, however long the chain it gains', () => {
    const length = 3_000;
    const schemas: Document = {};
    for (let index = 0; index < length; index += 1) {
      schemas[`A${index}`] =
        index + 1 < length
          ? { type: 'array', items: { $ref: `#/components/schemas/A${index + 1}` } }
          : { type: 'array', items: { type: 'string' } };
    }
    const chained = (items: unknown): Document =>
      document(
        {
          '/orders': {
            post: {
              requestBody: {
                content: {
                  'application/json': {
                    schema: items === undefined ? { type: 'array' } : { type: 'array', items },
                  },
                },
              },
              responses: { '200': {} },
            },
          },
        },
        { schemas },
      );
    const report = compareSpecRevisionsSafely(
      chained(undefined),
      chained({ $ref: '#/components/schemas/A0' }),
      (error) => {
        throw error;
      },
    );
    assert.equal(report.complete, true);
    assert.deepEqual(lines(report), [`breaking | schema_type_changed | ${SENT} | []`]);
  });

  it('compares a parameter schema carried under `content` (#851)', () => {
    const SCHEMAS = { Filter: { type: 'integer' } };
    function filtered(parameter: Document, components: Document = {}): Document {
      return document(
        {
          '/orders': {
            post: {
              parameters: [{ in: 'query', name: 'filter', required: true, ...parameter }],
              responses: { '200': {} },
            },
          },
        },
        { schemas: components },
      );
    }
    const json = (schema: unknown): Document => ({
      content: { 'application/json': { schema } },
    });
    const at = 'POST /orders | parameter | query filter';

    // Direct, as before.
    assert.deepEqual(
      lines(
        compareSpecRevisions(filtered({ schema: text }), filtered({ schema: { type: 'integer' } })),
      ),
      [`breaking | schema_type_changed | ${at} | `],
    );
    // Under `content`: `?filter="abc"` was valid and no longer is.
    const report = compareSpecRevisions(filtered(json(text)), filtered(json({ type: 'integer' })));
    assert.deepEqual(lines(report), [`breaking | schema_type_changed | ${at} application/json | `]);
    assert.equal(report.counts.operations_changed, 1);
    // A widening under `content` is still non-breaking.
    assert.deepEqual(
      lines(
        compareSpecRevisions(
          filtered(json({ type: 'integer' })),
          filtered(json({ type: 'number' })),
        ),
      ),
      [`non_breaking | schema_type_changed | ${at} application/json | `],
    );
    // Under `content`, through a reference.
    assert.deepEqual(
      lines(
        compareSpecRevisions(
          filtered(json({ $ref: '#/components/schemas/Filter' }), { Filter: text }),
          filtered(json({ $ref: '#/components/schemas/Filter' }), SCHEMAS),
        ),
      ),
      ['breaking | schema_type_changed | (component) | parameter | #/components/schemas/Filter | '],
    );
    // A different media type: the old one is gone.
    assert.deepEqual(
      lines(
        compareSpecRevisions(
          filtered(json(text)),
          filtered({ content: { 'text/plain': { schema: text } } }),
        ),
      ),
      [
        `breaking | media_type_removed | ${at} application/json | -`,
        `non_breaking | media_type_added | ${at} text/plain | -`,
      ],
    );
    // Switching between `schema` and `content` changes how the value is
    // written in the request, both ways; the schemas are still compared.
    assert.deepEqual(
      lines(compareSpecRevisions(filtered({ schema: text }), filtered(json(text)))),
      [`breaking | media_type_added | ${at} application/json | -`],
    );
    assert.deepEqual(
      lines(compareSpecRevisions(filtered(json(text)), filtered({ schema: { type: 'integer' } }))),
      [
        `breaking | media_type_removed | ${at} application/json | -`,
        `breaking | schema_type_changed | ${at} | `,
      ],
    );
    // Unchanged content is no change.
    assert.deepEqual(lines(compareSpecRevisions(filtered(json(text)), filtered(json(text)))), []);
  });
});

describe('consumer-facing revision comparison: siblings, booleans and requiredness', () => {
  const ORDER = { $ref: '#/components/schemas/Order' };
  const order = { type: 'object', properties: { name: { type: 'string' } } };
  const SENT = 'POST /orders | request | application/json';
  const READ = 'POST /orders | response | 200 application/json';

  type Build = (schema: unknown, schemas?: Document, openapi?: string) => Document;
  const operation = (requestSchema: unknown, responseSchema: unknown): Document => ({
    post: {
      requestBody: { content: { 'application/json': { schema: requestSchema } } },
      responses: { '200': jsonResponse(responseSchema) },
    },
  });
  const sent: Build = (schema, schemas = { Order: order }, openapi = '3.1.0') =>
    document({ '/orders': operation(schema, {}) }, { schemas }, { openapi });
  const read: Build = (schema, schemas = { Order: order }, openapi = '3.1.0') =>
    document({ '/orders': operation({}, schema) }, { schemas }, { openapi });
  const changes = (before: Document, after: Document): string[] => {
    const report = compareSpecRevisions(before, after);
    assert.equal(report.complete, true);
    return lines(report);
  };

  it('compares a constraint written beside an unchanged reference (#902)', () => {
    const required = { ...ORDER, required: ['name'] };
    assert.deepEqual(changes(sent(ORDER), sent(required)), [
      `breaking | schema_property_required | ${SENT} | name`,
    ]);
    assert.deepEqual(changes(sent(required), sent(ORDER)), [
      `non_breaking | schema_property_optional | ${SENT} | name`,
    ]);
    // A reader breaks the other way round.
    assert.deepEqual(changes(read(ORDER), read(required)), [
      `non_breaking | schema_property_required | ${READ} | name`,
    ]);
    assert.deepEqual(changes(read(required), read(ORDER)), [
      `breaking | schema_property_optional | ${READ} | name`,
    ]);
    // OpenAPI 3.0 ignores what is written beside a `$ref`.
    const schemas = { Order: order };
    assert.deepEqual(changes(sent(ORDER, schemas, '3.0.3'), sent(required, schemas, '3.0.3')), []);
    // An annotation constrains nothing.
    assert.deepEqual(changes(sent(ORDER), sent({ ...ORDER, description: 'An order' })), []);
  });

  it('reports a sibling only for the operation that gains it (#902)', () => {
    const build = (second: unknown, target: unknown): Document =>
      document(
        { '/a': operation(ORDER, {}), '/b': operation(second, {}) },
        { schemas: { Order: target } },
      );
    const counters = stats();
    const wider = { ...order, properties: { ...order.properties, note: { type: 'string' } } };
    const report = compareSpecRevisions(
      build(ORDER, order),
      build({ ...ORDER, required: ['name'] }, wider),
      { stats: counters },
    );
    assert.deepEqual(lines(report), [
      'breaking | schema_property_required | POST /b | request | application/json | name',
      'non_breaking | schema_property_added | (component) | request | #/components/schemas/Order | note',
    ]);
    assert.equal(counters.componentPairs, 1);
  });

  /** Neither side claimed more than it could tell. */
  const incomplete = (before: Document, after: Document): string[] => {
    const report = compareSpecRevisions(before, after);
    assert.equal(report.complete, false);
    return lines(report);
  };

  it('does not report a sibling the target already says (#902)', () => {
    const strict = { ...order, required: ['name'] };
    for (const [target, sibling] of [
      [strict, { required: ['name'] }],
      [order, { type: 'object' }],
      [order, { type: ['object', 'null'] }],
    ]) {
      const schemas = { Order: target };
      for (const build of [sent, read]) {
        const plain = build(ORDER, schemas);
        const beside = build({ ...ORDER, ...sibling }, schemas);
        assert.deepEqual(changes(plain, beside), [], JSON.stringify(sibling));
        assert.deepEqual(changes(beside, plain), [], JSON.stringify(sibling));
      }
    }
  });

  it('judges `type` and `enum` beside a reference (#902)', () => {
    const report = (target: unknown, sibling: Document): string[] =>
      compareSpecRevisions(
        sent(ORDER, { Order: target }),
        sent({ ...ORDER, ...sibling }, { Order: target }),
      ).changes.map((change) => `${line(change)} | ${change.from} -> ${change.to}`);
    assert.deepEqual(report({ type: ['string', 'null'] }, { type: 'string' }), [
      `breaking | schema_type_changed | ${SENT} |  | any -> string`,
    ]);
    assert.deepEqual(report({ type: 'string' }, { enum: ['a'] }), [
      `breaking | schema_enum_values_added | ${SENT} |  | any value -> "a"`,
    ]);
  });

  it('is incomplete where a sibling it cannot judge differs (#902)', () => {
    const wide = { allOf: Array.from({ length: 64 }, () => ({})) };
    for (const [target, sibling] of [
      [order, { allOf: [false] }],
      [order, { anyOf: [{ required: ['name'] }] }],
      [order, { not: {} }],
      [order, { const: 'a' }],
      [order, { minProperties: 1 }],
      [order, { properties: { name: { type: 'integer' } } }],
      [{ type: 'array' }, { items: false }],
      // The 65th member of the target requires what the sibling restricts.
      [
        { allOf: [...wide.allOf, { required: ['id'] }] },
        { properties: { id: { type: 'string' } } },
      ],
    ]) {
      const schemas = { Order: target };
      const beside = { ...ORDER, ...sibling };
      assert.deepEqual(incomplete(sent(ORDER, schemas), sent(beside, schemas)), []);
      // Unchanged, it is no difference, and OpenAPI 3.0 does not read it.
      assert.deepEqual(changes(sent(beside, schemas), sent({ ...beside }, schemas)), []);
      assert.deepEqual(changes(sent(ORDER, schemas, '3.0.3'), sent(beside, schemas, '3.0.3')), []);
    }
  });

  it('is incomplete where only one side is a reference with siblings (#902)', () => {
    const any = { Order: true };
    for (const [inline, beside] of [
      [{}, { ...ORDER, not: {} }],
      [{ type: 'array' }, { ...ORDER, type: 'array', items: false }],
      [
        { ...order, required: ['name'] },
        { ...ORDER, required: ['name'] },
      ],
    ]) {
      for (const schemas of [any, { Order: order }]) {
        incomplete(sent(inline, schemas), sent(beside, schemas));
        incomplete(sent(beside, schemas), sent(inline, schemas));
      }
    }
  });

  it('reads siblings along a reference chain (#902)', () => {
    const chain = (link: Document, base: unknown = order): Document => ({
      Order: { $ref: '#/components/schemas/Base', ...link },
      Base: base,
    });
    const id = { required: ['id'] };
    const both = { required: ['id', 'name'] };
    assert.deepEqual(changes(sent(ORDER, chain(id)), sent(ORDER, chain(both))), [
      'breaking | schema_property_required | (component) | request | #/components/schemas/Order | name',
    ]);
    // The end of the chain is still compared, by its own type.
    assert.deepEqual(
      changes(sent(ORDER, chain(id, {})), sent(ORDER, chain(id, { type: 'object' }))),
      ['breaking | schema_type_changed | (component) | request | #/components/schemas/Base | '],
    );
    incomplete(sent(ORDER, chain({})), sent(ORDER, chain(id)));
  });

  it(
    'does not copy a long composition beside a reference for each use (#902)',
    { timeout: 10_000 },
    () => {
      const schemas = {
        Order: {
          $ref: '#/components/schemas/Any',
          allOf: Array.from({ length: 50_000 }, () => ({})),
        },
        Any: true,
      };
      const build = (schema: () => unknown): Document => {
        const paths: Document = {};
        for (let index = 0; index < 2_000; index += 1)
          paths[`/o${index}`] = operation(schema(), {});
        return document(paths, { schemas });
      };
      const counters = stats();
      const report = compareSpecRevisions(
        build(() => ({ $ref: '#/components/schemas/Order' })),
        build(() => ({})),
        { stats: counters },
      );
      assert.equal(report.complete, false);
      assert.ok(counters.units < 40_000, `spent ${counters.units}`);
    },
  );

  it('stops at a bounded depth when references and inline schemas alternate (#902)', () => {
    const schemas: Document = {};
    const length = 5_000;
    for (let index = 0; index < length; index += 1) {
      const next = index + 1 < length ? { $ref: `#/components/schemas/A${index + 1}` } : {};
      schemas[`A${index}`] = { type: 'array', items: { type: 'array', items: next } };
    }
    const first = { $ref: '#/components/schemas/A0' };
    // One level apart, so exactly one side is a reference at every step.
    assert.deepEqual(
      incomplete(sent(first, schemas), sent({ type: 'array', items: first }, schemas)),
      [],
    );
  });

  it('terminates on references with siblings that lead back to themselves (#902)', () => {
    const again = { $ref: '#/components/schemas/Order', required: ['name'] };
    const schemas = (type: string): Document => ({
      Order: { $ref: '#/components/schemas/Base', properties: { child: again } },
      Base: { type: 'object', properties: { child: again, name: { type } } },
      Loop: { $ref: '#/components/schemas/Loop', required: ['name'] },
    });
    assert.deepEqual(changes(sent(again, schemas('string')), sent(again, schemas('integer'))), [
      'breaking | schema_type_changed | (component) | request | #/components/schemas/Base | name',
    ]);
    const loop = { $ref: '#/components/schemas/Loop' };
    // A loop with nothing at its end is past the hop limit, siblings or not.
    assert.deepEqual(
      incomplete(sent(loop, schemas('string')), sent(loop, schemas('string'))),
      [],
    );
  });

  it('keeps many references with siblings within the budget (#902)', () => {
    const properties: Document = {};
    for (let index = 0; index < 500; index += 1) properties[`p${index}`] = { type: 'string' };
    const build = (last: Document): Document => {
      const paths: Document = {};
      for (let index = 0; index < 1_000; index += 1) {
        const sibling = index === 999 ? last : {};
        paths[`/o${index}`] = operation({ ...ORDER, required: ['p0'], ...sibling }, {});
      }
      return document(paths, { schemas: { Order: { type: 'object', properties } } });
    };
    const counters = stats();
    const report = compareSpecRevisions(build({}), build({ required: ['p0', 'p1'] }), {
      stats: counters,
    });
    assert.equal(report.complete, true);
    assert.deepEqual(lines(report), [
      'breaking | schema_property_required | POST /o999 | request | application/json | p1',
    ]);
    // The target is compared once, not once per operation.
    assert.ok(counters.units < 40_000, `spent ${counters.units}`);
  });

  it('compares boolean schemas by what they allow (#902)', () => {
    const at = (section: string): string =>
      `(component) | ${section} | #/components/schemas/Order | `;
    const target = (value: unknown): Document => ({ Order: value });
    assert.deepEqual(changes(sent(ORDER, target(true)), sent(ORDER, target(false))), [
      `breaking | schema_type_changed | ${at('request')}`,
    ]);
    assert.deepEqual(changes(sent(ORDER, target(false)), sent(ORDER, target(true))), [
      `non_breaking | schema_type_changed | ${at('request')}`,
    ]);
    assert.deepEqual(changes(read(ORDER, target(true)), read(ORDER, target(false))), [
      `non_breaking | schema_type_changed | ${at('response')}`,
    ]);
    assert.deepEqual(changes(read(ORDER, target(false)), read(ORDER, target(true))), [
      `breaking | schema_type_changed | ${at('response')}`,
    ]);
    assert.deepEqual(changes(sent(ORDER, target(true)), sent(ORDER, target({}))), []);
    assert.deepEqual(changes(sent(ORDER, target(true)), sent(ORDER, target(order))), [
      `breaking | schema_type_changed | ${at('request')}`,
      `non_breaking | schema_property_added | ${at('request')}name`,
    ]);
    // Inline, `true` against an untyped schema that restricts something.
    assert.deepEqual(changes(sent(true), sent({})), []);
    assert.deepEqual(incomplete(sent(true), sent({ enum: ['a'] })), []);
  });

  it('is incomplete where a boolean target gains an assertion it does not read (#902)', () => {
    for (const build of [sent, read]) {
      const any = build(ORDER, { Order: true });
      const nothing = build(ORDER, { Order: { not: {} } });
      assert.deepEqual(incomplete(any, nothing), []);
      assert.deepEqual(incomplete(nothing, any), []);
      assert.deepEqual(changes(any, build(ORDER, { Order: { title: 'Any' } })), []);
    }
  });

  it('applies the reference hop limit whatever is read first (#902)', () => {
    const build = (end: boolean, xFirst: boolean): Document => {
      const schemas: Document = { A33: end };
      for (let index = 1; index <= 32; index += 1) {
        schemas[`A${index}`] = { $ref: `#/components/schemas/A${index + 1}` };
      }
      const x = { '/x': operation({ $ref: '#/components/schemas/A1' }, {}) };
      const y = { '/y': operation({}, { $ref: '#/components/schemas/A2' }) };
      return document(xFirst ? { ...x, ...y } : { ...y, ...x }, { schemas });
    };
    for (const xFirst of [true, false]) {
      // `A1` is 33 lookups from the end, one too many; `A2` is 32.
      assert.deepEqual(incomplete(build(true, xFirst), build(false, xFirst)), [
        'non_breaking | schema_type_changed | (component) | response | #/components/schemas/A2 | ',
      ]);
    }
  });

  it('charges the keys of both sides of a sibling (#902)', () => {
    const wide: Document = {};
    for (let index = 0; index < 20_000; index += 1) wide[`k${index}`] = 0;
    const cost = (from: Document, to: Document): number => {
      const counters = stats();
      const schemas = { Order: {} };
      compareSpecRevisions(
        sent({ ...ORDER, const: from }, schemas),
        sent({ ...ORDER, const: to }, schemas),
        { stats: counters },
      );
      return counters.units;
    };
    assert.ok(cost({}, wide) >= 20_000 / 16);
    assert.ok(cost(wide, {}) >= 20_000 / 16);
  });

  it('charges every entry it meets at the depth limit (#902)', () => {
    const cost = (entries: number): number => {
      const list = { allOf: Array.from({ length: entries }, () => ({})) };
      const schemas: Document = {};
      for (let index = 0; index < 300; index += 1) {
        const next = { $ref: `#/components/schemas/A${index + 1}` };
        const inner = { type: 'array', items: next, ...list };
        schemas[`A${index}`] = { type: 'array', items: inner, ...list };
      }
      schemas.A300 = {};
      const first = { $ref: '#/components/schemas/A0' };
      const counters = stats();
      const report = compareSpecRevisions(
        sent(first, schemas),
        sent({ type: 'array', items: first, ...list }, schemas),
        { stats: counters },
      );
      assert.equal(report.complete, false);
      return counters.units;
    };
    // The 200 levels, the last one included, each pay for their extra entries.
    assert.ok(cost(11) - cost(1) >= 200 * 10);
  });

  it('is incomplete where `type` appears beside a composed target (#902)', () => {
    const schemas = {
      Order: { allOf: [{ $ref: '#/components/schemas/Base' }] },
      Base: { type: 'object' },
    };
    assert.deepEqual(
      incomplete(sent(ORDER, schemas), sent({ ...ORDER, type: 'object' }, schemas)),
      [],
    );
  });

  it('follows references inside siblings written the same (#902)', () => {
    const child = { $ref: '#/components/schemas/Child' };
    for (const sibling of [
      { properties: { child } },
      { items: child },
      { oneOf: [child] },
      { anyOf: [child] },
      { allOf: [child] },
    ]) {
      const build = (type: string): Document =>
        sent({ ...ORDER, ...sibling }, { Order: {}, Child: { type } });
      assert.deepEqual(changes(build('string'), build('integer')), [
        'breaking | schema_type_changed | (component) | request | #/components/schemas/Child | ',
      ]);
      assert.deepEqual(changes(build('string'), build('string')), []);
    }
  });

  it('never calls a boolean change inside `oneOf` safe (#902)', () => {
    const oneOf = (entry: unknown): Document => ({ oneOf: [{ type: 'string' }, entry] });
    // Every string now matches two entries.
    assert.deepEqual(changes(sent(oneOf(false)), sent(oneOf(true))), [
      `breaking | schema_type_changed | ${SENT} | oneOf[1]`,
    ]);
    incomplete(sent(oneOf(ORDER), { Order: false }), sent(oneOf(ORDER), { Order: true }));
  });

  it('sees a boolean behind a link with siblings inside `oneOf` (#902)', () => {
    const oneOf = { oneOf: [{ type: 'string' }, { $ref: '#/components/schemas/Wrapper' }] };
    const build = (base: unknown, link: Document = { type: 'string' }): Document =>
      sent(oneOf, { Wrapper: { $ref: '#/components/schemas/Base', ...link }, Base: base });
    incomplete(build(false), build({ type: 'string' }));
    incomplete(build({ type: 'string' }), build(false));
    assert.deepEqual(changes(build(false), build(false)), []);
    // An entry that stops being a reference to `false` can also start to overlap.
    const inline = sent({ oneOf: [{ type: 'string' }, { type: 'string' }] });
    incomplete(build(false, {}), inline);
  });

  it('counts the hops of a chain across links with siblings (#902)', () => {
    const build = (length: number): Document => {
      const schemas: Document = {};
      for (let index = 1; index < length; index += 1) {
        schemas[`A${index}`] = { $ref: `#/components/schemas/A${index + 1}` };
      }
      schemas.A1 = { $ref: '#/components/schemas/A2', required: ['id'] };
      schemas[`A${length}`] = { type: 'string' };
      return sent({ $ref: '#/components/schemas/A1' }, schemas);
    };
    assert.deepEqual(changes(build(32), build(32)), []);
    assert.deepEqual(incomplete(build(33), build(33)), []);
  });

  it('ignores annotations nested in the siblings of a reference (#902)', () => {
    const beside = (id: Document, more: Document = {}): Document =>
      sent({ ...ORDER, properties: { id, ...more }, items: { allOf: [id] } });
    const id = { type: 'string' };
    const noted = { ...id, description: 'The id', 'x-note': 1 };
    assert.deepEqual(changes(beside(id), beside(noted)), []);
    // A property with the name of an annotation is a property.
    incomplete(beside(id), beside(id, { description: { type: 'string' } }));
    incomplete(
      beside(id, { description: { type: 'string' } }),
      beside(id, { description: { type: 'integer' } }),
    );
    // Neither a reference nor a value is an annotation.
    incomplete(beside(ORDER), beside({ $ref: '#/components/schemas/Other' }));
    incomplete(beside({ const: { title: 'a' } }), beside({ const: { title: 'b' } }));
  });

  it('does not follow or queue a reference that is too long (#902)', () => {
    const long = { $ref: `#/components/schemas/${'x'.repeat(MAX_OPENAPI_REF_LENGTH)}` };
    const beside = { ...ORDER, properties: { id: long } };
    const counters = stats();
    const report = compareSpecRevisions(sent(beside), sent(structuredClone(beside)), {
      stats: counters,
    });
    assert.equal(report.complete, false);
    assert.deepEqual(lines(report), []);
    // `Order` alone.
    assert.equal(counters.componentPairs, 1);
  });

  it('follows a declared reference to a boolean against any value (#903)', () => {
    const named = { type: 'object', required: ['id'] };
    const declared = { ...named, properties: { id: ORDER } };
    for (const build of [sent, read]) {
      const at = build === sent ? SENT : READ;
      const any = { Order: true };
      assert.deepEqual(changes(build(declared, any), build(named, any)), [
        `non_breaking | schema_property_removed | ${at} | id`,
      ]);
      assert.deepEqual(changes(build(named, any), build(declared, any)), [
        `non_breaking | schema_property_added | ${at} | id`,
      ]);
    }
    assert.deepEqual(changes(sent(named, { Order: false }), sent(declared, { Order: false })), [
      `breaking | schema_type_changed | ${SENT} | id`,
      `non_breaking | schema_property_added | ${SENT} | id`,
    ]);
  });

  it('compares requiredness whether or not a property is declared (#903)', () => {
    const named = { type: 'object', required: ['id'] };
    const declared = { type: 'object', properties: { id: { type: 'string' } } };
    // The reader could rely on `id`, and no longer can.
    assert.deepEqual(changes(read(named), read(declared)), [
      `breaking | schema_property_optional | ${READ} | id`,
      `non_breaking | schema_property_added | ${READ} | id`,
      `non_breaking | schema_type_changed | ${READ} | id`,
    ]);
    // Declaring a required name with any value changes nothing for a caller.
    for (const base of [named, { required: ['id'] }]) {
      const loose = { ...base, properties: { id: {} } };
      assert.deepEqual(changes(sent(base), sent(loose)), [
        `non_breaking | schema_property_added | ${SENT} | id`,
      ]);
      assert.deepEqual(changes(read(loose), read(base)), [
        `non_breaking | schema_property_removed | ${READ} | id`,
      ]);
    }
    // Restricting its value does.
    assert.deepEqual(changes(sent(named), sent({ ...named, ...declared })), [
      `breaking | schema_type_changed | ${SENT} | id`,
      `non_breaking | schema_property_added | ${SENT} | id`,
    ]);
    assert.deepEqual(changes(read({ ...named, ...declared }), read(named)), [
      `breaking | schema_type_changed | ${READ} | id`,
      `non_breaking | schema_property_removed | ${READ} | id`,
    ]);
    // Undeclared and now required: the caller must send it.
    assert.deepEqual(changes(sent(declared), sent(named)), [
      `breaking | schema_property_required | ${SENT} | id`,
      `non_breaking | schema_property_removed | ${SENT} | id`,
      `non_breaking | schema_type_changed | ${SENT} | id`,
    ]);
  });

  it('is incomplete where a declaration restricts a required name unread (#903)', () => {
    const named = { type: 'object', required: ['id'] };
    for (const limit of [{ const: 1 }, { pattern: '^a' }, { minimum: 1 }]) {
      const declared = { ...named, properties: { id: limit } };
      const target = { ...named, properties: { id: ORDER } };
      assert.deepEqual(incomplete(sent(named), sent(declared)), [
        `non_breaking | schema_property_added | ${SENT} | id`,
      ]);
      assert.deepEqual(incomplete(read(declared), read(named)), [
        `non_breaking | schema_property_removed | ${READ} | id`,
      ]);
      incomplete(sent(named, { Order: limit }, '3.0.3'), sent(target, { Order: limit }, '3.0.3'));
    }
  });

  it('still reports `nullable` on an untyped schema with properties (#903)', () => {
    const plain = { properties: { id: {} } };
    const schemas = {};
    const report = compareSpecRevisions(
      sent({ ...plain, nullable: true }, schemas, '3.0.3'),
      sent(plain, schemas, '3.0.3'),
    );
    assert.deepEqual(lines(report), [`breaking | schema_type_changed | ${SENT} | `]);
    assert.equal(report.changes[0]?.from, 'null | object');
    assert.equal(report.changes[0]?.to, 'object');
  });

  it('is incomplete where another keyword may say the same of a required name (#903)', () => {
    const id = { properties: { id: { type: 'string' } } };
    for (const limit of [
      { additionalProperties: { type: 'string' } },
      { patternProperties: { '^id$': { type: 'string' } } },
      { allOf: [{ properties: { id: { type: 'string' } } }] },
    ]) {
      const base = { type: 'object', ...limit };
      assert.deepEqual(incomplete(sent({ ...base, required: ['id'] }), sent({ ...base, ...id })), [
        `non_breaking | schema_property_added | ${SENT} | id`,
        ...('allOf' in limit ? [] : [`non_breaking | schema_property_optional | ${SENT} | id`]),
      ]);
    }
    // `allOf` goes on requiring what the schema itself no longer does.
    const inherited = { type: 'object', allOf: [{ required: ['id'] }] };
    assert.deepEqual(
      incomplete(
        read({ ...inherited, required: ['id'] }),
        read({ ...inherited, properties: { id: {} } }),
      ),
      [`non_breaking | schema_property_added | ${READ} | id`],
    );
  });

  it('does not read response extensions as statuses (#904)', () => {
    const at = 'GET /orders | response';
    const responses = (extra: Document): Document =>
      document({ '/orders': { get: { responses: { '200': jsonResponse({}), ...extra } } } });
    const analytics = (type: string): Document => ({ 'x-analytics': jsonResponse({ type }) });
    for (const [from, to] of [
      [{}, { 'x-owner': 'Team A' }],
      [{ 'x-owner': 'Team A' }, {}],
      [analytics('string'), { 'x-analytics': {} }],
      [analytics('string'), analytics('integer')],
    ] as [Document, Document][]) {
      assert.deepEqual(
        compareSpecRevisions(responses(from), responses(to)),
        emptySpecChangeReport(),
      );
    }
    // Statuses, ranges and `default` are still compared.
    assert.deepEqual(
      changes(
        responses({ '2XX': {}, default: jsonResponse({ type: 'string' }) }),
        responses({ '404': {}, default: jsonResponse({ type: 'integer' }) }),
      ),
      [
        `breaking | schema_type_changed | ${at} | default application/json | `,
        `breaking | response_removed | ${at} | 2XX | -`,
        `non_breaking | response_added | ${at} | 404 | -`,
      ],
    );
  });
});
