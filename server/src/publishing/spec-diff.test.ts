/**
 * What the change-review comparison claims, and what it refuses to claim.
 *
 * The second half matters as much as the first: an empty
 * `potentially_breaking` must never be read as "this change is safe", so these
 * tests pin the cases where the comparison is deliberately silent.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_SPEC_KEY_UNITS,
  MAX_SPEC_OPERATIONS,
  MAX_SPEC_RENDER_UNITS,
} from '@ferrum-nexus/shared';

import { assertRenderCost, parseUploadedOpenApiSpec } from './oas.js';
import { MAX_SPEC_DIFF_UNITS, diffSpecDocuments, type SpecDiffStats } from './spec-diff.js';

/** A minimal OpenAPI document over a path/method/operation table. */
function document(
  paths: Record<string, Record<string, unknown>>,
  info: Record<string, unknown> = { title: 'Billing', version: '1.0.0' },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { openapi: '3.1.0', info, paths, ...extra };
}

function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): ReturnType<typeof diffSpecDocuments> {
  return diffSpecDocuments({ document: before, summary: null }, { document: after, summary: null });
}

describe('specification change review', () => {
  it('reports nothing for two identical documents', () => {
    const doc = document({ '/invoices': { get: { responses: { '200': {} } } } });
    const result = diff(doc, structuredClone(doc));
    assert.equal(result.changed, false);
    assert.equal(result.complete, true);
    assert.deepEqual(result.added_operations, []);
    assert.deepEqual(result.removed_operations, []);
    assert.deepEqual(result.changed_operations, []);
    assert.deepEqual(result.potentially_breaking, []);
  });

  it('names added, removed and changed operations', () => {
    const before = document({
      '/invoices': { get: { responses: { '200': {} } }, post: { responses: { '201': {} } } },
      '/legacy': { get: { responses: { '200': {} } } },
    });
    const after = document({
      '/invoices': {
        get: { responses: { '200': {}, '404': {} } },
        delete: { responses: { '204': {} } },
      },
    });
    const result = diff(before, after);
    assert.deepEqual(result.added_operations, [{ method: 'DELETE', path: '/invoices' }]);
    assert.deepEqual(result.removed_operations, [
      { method: 'POST', path: '/invoices' },
      { method: 'GET', path: '/legacy' },
    ]);
    assert.deepEqual(result.changed_operations, [
      { method: 'GET', path: '/invoices', changes: ['responses'] },
    ]);
    assert.deepEqual(result.added_paths, []);
    assert.deepEqual(result.removed_paths, ['/legacy']);
    assert.equal(result.changed, true);
  });

  it('lifts every removed operation into potentially_breaking', () => {
    const before = document({ '/invoices': { get: {}, post: {} } });
    const after = document({ '/invoices': { get: {} } });
    const result = diff(before, after);
    assert.deepEqual(result.potentially_breaking, [{ method: 'POST', path: '/invoices' }]);
  });

  it('is not fooled by a parameter moving between the path item and the operation', () => {
    const shared = { parameters: [{ name: 'id', in: 'path', required: true }] };
    const before = document({ '/invoices/{id}': { ...shared, get: { responses: { '200': {} } } } });
    const after = document({
      '/invoices/{id}': {
        get: { ...shared, responses: { '200': {} } },
      },
    });
    assert.equal(diff(before, after).changed, false);
  });

  it('ignores a path-level parameter that an operation overrides', () => {
    const operation = {
      parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer' } }],
      responses: { '200': { description: 'ok' } },
    };
    const before = document({
      '/items': {
        parameters: [{ name: 'limit', in: 'query', required: true, schema: { type: 'integer' } }],
        get: operation,
      },
    });
    const after = document({ '/items': { get: structuredClone(operation) } });
    assert.equal(diff(before, after).changed, false);
  });

  it('reports a changed override, and an override that shadows a different definition', () => {
    const inherited = { name: 'limit', in: 'query', required: true, schema: { type: 'integer' } };
    const before = document({ '/items': { parameters: [inherited], get: {} } });

    // The operation now overrides the inherited `limit` with a different default.
    const overridden = document({
      '/items': {
        parameters: [inherited],
        get: { parameters: [{ ...inherited, schema: { type: 'integer', default: 10 } }] },
      },
    });
    assert.deepEqual(diff(before, overridden).changed_operations, [
      { method: 'GET', path: '/items', changes: ['parameters'] },
    ]);

    // Overriding with an identical definition changes nothing that applies.
    const redundant = document({
      '/items': { parameters: [inherited], get: { parameters: [{ ...inherited }] } },
    });
    assert.equal(diff(before, redundant).changed, false);
  });

  it('keeps same-named parameters in different locations apart', () => {
    const before = document({
      '/items/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true }],
        get: { parameters: [{ name: 'id', in: 'query' }] },
      },
    });
    // Dropping the path-level `id` is a real change: the query `id` never
    // overrode it.
    const after = document({
      '/items/{id}': { get: { parameters: [{ name: 'id', in: 'query' }] } },
    });
    assert.deepEqual(diff(before, after).changed_operations, [
      { method: 'GET', path: '/items/{id}', changes: ['parameters'] },
    ]);
  });

  it('does not read a reordering or a move between levels as a change', () => {
    const id = { name: 'id', in: 'path', required: true };
    const limit = { name: 'limit', in: 'query' };
    const trace = { name: 'X-Trace', in: 'header' };
    const before = document({
      '/items/{id}': { parameters: [id, trace], get: { parameters: [limit] } },
    });
    const after = document({ '/items/{id}': { get: { parameters: [limit, trace, id] } } });
    assert.equal(diff(before, after).changed, false);
  });

  it('identifies a referenced parameter by the object it names', () => {
    const components = {
      components: { parameters: { Tenant: { name: 'tenant_id', in: 'header', required: true } } },
    };
    const inline = { name: 'tenant_id', in: 'header', required: false };
    const before = document(
      {
        '/items': {
          parameters: [{ $ref: '#/components/parameters/Tenant' }],
          get: { parameters: [inline] },
        },
      },
      undefined,
      components,
    );
    const after = document({ '/items': { get: { parameters: [inline] } } }, undefined, components);
    assert.equal(diff(before, after).changed, false);
  });

  it('never equates a parameter whose reference cannot be followed', () => {
    const limit = { name: 'limit', in: 'query' };
    const before = document({
      '/items': {
        parameters: [{ $ref: '#/components/parameters/Missing' }],
        get: { parameters: [limit] },
      },
    });
    const after = document({ '/items': { get: { parameters: [limit] } } });
    assert.deepEqual(diff(before, after).changed_operations, [
      { method: 'GET', path: '/items', changes: ['parameters'] },
    ]);
  });

  it('reads an empty parameter list and no list at all as the same thing', () => {
    const before = document({ '/items': { get: { parameters: [] } } });
    const after = document({ '/items': { get: {} } });
    assert.equal(diff(before, after).changed, false);
    assert.equal(diff(after, before).changed, false);
    const inherited = document({ '/items': { parameters: [], get: { parameters: [] } } });
    assert.equal(diff(inherited, after).changed, false);
  });

  it('follows each distinct reference once, however many parameters share it', () => {
    // A chain of 30 references buried ~150 levels deep, and tens of thousands
    // of parameters that all point into it: without memoisation every one of
    // them re-walks every long pointer of the chain.
    const chainLength = 30;
    const segments = Array.from({ length: 150 }, (_, index) => `n${index}`);
    const base = `#/${segments.join('/')}`;
    const chain: Record<string, unknown> = {};
    for (let index = 0; index < chainLength; index += 1) {
      chain[`L${index}`] = { $ref: `${base}/L${index + 1}` };
    }
    chain[`L${chainLength}`] = { name: 'tenant_id', in: 'header' };
    let buried: Record<string, unknown> = chain;
    for (const segment of [...segments].reverse()) buried = { [segment]: buried };

    const parameters = Array.from({ length: 20_000 }, (_, index) => ({
      $ref: `${base}/L${index % chainLength}`,
    }));
    const spec = document(
      { '/items': { parameters, get: { parameters }, post: { parameters } } },
      undefined,
      buried,
    );
    const resolveStats = { pointerLookups: 0, pointerSegments: 0 };
    const result = diffSpecDocuments(
      { document: spec, summary: null },
      { document: structuredClone(spec), summary: null },
      { resolveStats },
    );
    assert.equal(result.changed, false);
    // One walk per distinct reference string, per document.
    assert.equal(resolveStats.pointerLookups, 2 * (chainLength + 1));
    assert.equal(resolveStats.pointerSegments, 2 * (chainLength + 1) * (segments.length + 1));
  });

  it('reports info and servers changes without inventing operation changes', () => {
    const before = document(
      { '/invoices': { get: {} } },
      { title: 'Billing', version: '1.0.0', description: 'Old' },
      { servers: [{ url: 'https://one.example.test' }] },
    );
    const after = document(
      { '/invoices': { get: {} } },
      { title: 'Billing', version: '2.0.0', description: null },
      { servers: [{ url: 'https://two.example.test' }] },
    );
    const result = diff(before, after);
    assert.deepEqual(result.info_changes, [
      { field: 'version', from: '1.0.0', to: '2.0.0' },
      { field: 'description', from: 'Old', to: null },
    ]);
    assert.equal(result.servers_changed, true);
    assert.deepEqual(result.changed_operations, []);
    assert.equal(result.changed, true);
  });

  it('collapses unknown differing members into one `other` label', () => {
    const before = document({ '/invoices': { get: { 'x-internal-owner': 'billing' } } });
    const after = document({ '/invoices': { get: { 'x-internal-owner': 'payments' } } });
    assert.deepEqual(diff(before, after).changed_operations, [
      { method: 'GET', path: '/invoices', changes: ['other'] },
    ]);
  });

  it('ignores path items that declare no operation at all', () => {
    const before = document({ '/invoices': { get: {} }, '/notes': { description: 'prose' } });
    const after = document({ '/invoices': { get: {} } });
    const result = diff(before, after);
    assert.equal(result.changed, false, 'a path item with no method was never an operation');
    assert.deepEqual(result.removed_paths, []);
  });

  it('treats a missing current document as "everything is new"', () => {
    const after = document({ '/invoices': { get: {} } });
    const result = diffSpecDocuments(
      { document: {}, summary: null },
      { document: after, summary: null },
    );
    assert.deepEqual(result.added_operations, [{ method: 'GET', path: '/invoices' }]);
    assert.deepEqual(result.potentially_breaking, []);
    assert.equal(result.changed, true);
  });

  /**
   * The honesty test. A response schema that drops a required field breaks
   * every caller reading it, and this comparison cannot see that — so it must
   * report the change without implying anything about compatibility.
   */
  it('reports a narrowed schema as a change, and never as safe', () => {
    const before = document({
      '/invoices': {
        get: {
          responses: {
            '200': {
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['id', 'total'] },
                },
              },
            },
          },
        },
      },
    });
    const after = structuredClone(before);
    const paths = after.paths as Record<string, Record<string, Record<string, never>>>;
    const responses = paths['/invoices']?.get as unknown as {
      responses: Record<string, { content: Record<string, { schema: { required: string[] } }> }>;
    };
    const schema = responses.responses['200']?.content['application/json']?.schema;
    assert.ok(schema);
    schema.required = ['id'];

    const result = diff(before, after);
    assert.deepEqual(result.changed_operations, [
      { method: 'GET', path: '/invoices', changes: ['responses'] },
    ]);
    // Reported as a change, absent from the breaking list — the comparison
    // does not read schemas, and the UI carries that caveat in words.
    assert.deepEqual(result.potentially_breaking, []);
  });

  it('keys a shared parameter once, however many operations reference it', () => {
    const run = (name: string): { result: ReturnType<typeof diff>; stats: SpecDiffStats } => {
      const paths: Record<string, Record<string, unknown>> = {};
      for (let index = 0; index < 200; index += 1) {
        paths[`/p${index}`] = { get: { parameters: [{ $ref: '#/components/parameters/Trace' }] } };
      }
      const components = { parameters: { Trace: { name, in: 'header' } } };
      const before = document(paths, undefined, { components });
      const stats: SpecDiffStats = { units: 0 };
      const result = diffSpecDocuments(
        { document: before, summary: null },
        { document: structuredClone(before), summary: null },
        { stats },
      );
      return { result, stats };
    };
    const short = run('X-Trace');
    const long = run('X-'.padEnd(20_000, 'a'));

    assert.equal(long.result.changed, false);
    assert.equal(long.result.complete, true);
    // The name is keyed, and charged, once per document.
    assert.equal(
      long.stats.units - short.stats.units,
      Math.ceil((2 * 20_006) / 256) - Math.ceil((2 * 13) / 256),
    );
  });

  it('fits any pair of accepted documents, small inline parameters and all', () => {
    // The arithmetic behind the budget: per document, its operations, its
    // parameter rows keyed and merged, and its keyed text.
    const worst = 2 * (MAX_SPEC_OPERATIONS + 2 * MAX_SPEC_RENDER_UNITS + MAX_SPEC_KEY_UNITS);
    assert.ok(worst <= MAX_SPEC_DIFF_UNITS, `${worst} > ${MAX_SPEC_DIFF_UNITS}`);

    // As many parameter rows as the render limit allows, over as many
    // operations as a document may declare, each its own small inline object.
    const methods = ['get', 'put', 'post'] as const;
    const paths: Record<string, Record<string, unknown>> = {};
    for (let index = 0; index < MAX_SPEC_OPERATIONS; index += 1) {
      const count =
        Math.floor(MAX_SPEC_RENDER_UNITS / MAX_SPEC_OPERATIONS) + (index < 1_000 ? 1 : 0);
      const parameters = Array.from({ length: count }, (_, position) => ({
        name: `p${position}`,
        in: 'query',
      }));
      const item = (paths[`/p${Math.floor(index / methods.length)}`] ??= {});
      item[methods[index % methods.length]!] = { parameters };
    }
    const before = document(paths);
    assertRenderCost(before, paths);

    const stats: SpecDiffStats = { units: 0 };
    const result = diffSpecDocuments(
      { document: before, summary: null },
      { document: structuredClone(before), summary: null },
      { stats },
    );
    assert.equal(result.complete, true);
    assert.equal(result.changed, false);
    // Operations, rows keyed and rows merged, per document, and the keyed
    // text by its total length (1 540 000 code units of `in` and `name`)
    // rather than a unit per parameter.
    const walked = 2 * (MAX_SPEC_OPERATIONS + 2 * MAX_SPEC_RENDER_UNITS);
    assert.equal(stats.units, walked + Math.ceil(1_540_000 / 256));
  });

  it('says it is incomplete, rather than finding nothing, when it runs out', () => {
    const before = document({
      '/a': { get: { parameters: [{ name: 'id', in: 'query' }] } },
      '/b': { get: {} },
    });
    const after = document({
      '/a': { get: { parameters: [{ name: 'id', in: 'query', required: true }] } },
      '/c': { get: {} },
    });
    const stats: SpecDiffStats = { units: 0 };
    const result = diffSpecDocuments(
      { document: before, summary: null },
      { document: after, summary: null },
      { unitLimit: 2, stats },
    );
    assert.ok(stats.units > 2);
    assert.equal(result.complete, false);
    assert.equal(result.changed, true);
    // What exists is still listed; what changed is not guessed at.
    assert.deepEqual(result.added_operations, [{ method: 'GET', path: '/c' }]);
    assert.deepEqual(result.removed_operations, [{ method: 'GET', path: '/b' }]);
    assert.deepEqual(result.potentially_breaking, [{ method: 'GET', path: '/b' }]);
    assert.deepEqual(result.changed_operations, []);
  });
});

describe('specification change review: Path Item references (#806)', () => {
  const get = { responses: { '200': { description: 'OK' } } };
  const ORDERS_REF = { $ref: '#/components/pathItems/Orders' };

  /** A document parsed by the real upload parser, as the service holds it. */
  function uploaded(orders: Record<string, unknown> | null): Record<string, unknown> {
    const parsed = parseUploadedOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Shop', version: '1' },
        paths: { '/status': { get }, ...(orders ? { '/orders': orders } : {}) },
        components: { pathItems: { Orders: { get } } },
      }),
    );
    return parsed.document;
  }

  it('lists the operations of a removed referenced Path Item, and their return on rollback', () => {
    const referenced = uploaded(ORDERS_REF);
    const removed = uploaded(null);

    const forward = diff(referenced, removed);
    assert.equal(forward.complete, true);
    assert.equal(forward.changed, true);
    assert.deepEqual(forward.removed_operations, [{ method: 'GET', path: '/orders' }]);
    assert.deepEqual(forward.potentially_breaking, [{ method: 'GET', path: '/orders' }]);
    assert.deepEqual(forward.removed_paths, ['/orders']);

    const rollback = diff(removed, referenced);
    assert.equal(rollback.complete, true);
    assert.deepEqual(rollback.added_operations, [{ method: 'GET', path: '/orders' }]);
    assert.deepEqual(rollback.added_paths, ['/orders']);
    assert.deepEqual(rollback.removed_operations, []);
  });

  it('reads an inline Path Item and an equivalent reference as the same, both ways', () => {
    const inline = uploaded({ get });
    const referenced = uploaded(ORDERS_REF);
    for (const [from, to] of [
      [inline, referenced],
      [referenced, inline],
    ] as const) {
      const result = diff(from, to);
      assert.equal(result.complete, true);
      assert.equal(result.changed, false);
      assert.deepEqual(result.removed_operations, []);
      assert.deepEqual(result.added_operations, []);
      assert.deepEqual(result.removed_paths, []);
      assert.deepEqual(result.added_paths, []);
    }
  });

  it('follows a chain, members beside a reference winning, and folds shared parameters', () => {
    const before = document(
      { '/orders': { get: { parameters: [{ name: 'id', in: 'query' }] } } },
      undefined,
    );
    const after = document(
      {
        '/orders': { $ref: '#/components/pathItems/Alias' },
      },
      undefined,
      {
        components: {
          pathItems: {
            Alias: {
              $ref: '#/components/pathItems/Orders',
              parameters: [{ name: 'id', in: 'query' }],
            },
            Orders: { get: {}, post: {}, parameters: [{ name: 'other', in: 'query' }] },
          },
        },
      },
    );
    const result = diff(before, after);
    assert.equal(result.complete, true);
    // The alias's `parameters` win over the target's, so GET is unchanged.
    assert.deepEqual(result.changed_operations, []);
    assert.deepEqual(result.added_operations, [{ method: 'POST', path: '/orders' }]);
    assert.deepEqual(result.removed_operations, []);
  });

  it('is incomplete, and lists nothing under the path, when a reference cannot be followed', () => {
    const before = document({ '/orders': { get: {} }, '/status': { get: {} } });
    // A stored revision that predates the reference check.
    const after = document({
      '/orders': { $ref: '#/components/pathItems/Missing' },
      '/fresh': { get: {} },
    });
    const result = diffSpecDocuments(
      { document: before, summary: null },
      { document: after, summary: null },
      { unchecked: true },
    );
    assert.equal(result.complete, false);
    assert.equal(result.changed, true);
    // `/orders` may still serve GET: it is not claimed removed.
    assert.deepEqual(result.removed_operations, [{ method: 'GET', path: '/status' }]);
    assert.deepEqual(result.removed_paths, ['/status']);
    assert.deepEqual(result.added_operations, [{ method: 'GET', path: '/fresh' }]);

    // The other way round, an unknown current path is not evidence of an addition.
    const back = diffSpecDocuments(
      { document: after, summary: null },
      { document: before, summary: null },
      { unchecked: true },
    );
    assert.equal(back.complete, false);
    assert.deepEqual(back.added_operations, [{ method: 'GET', path: '/status' }]);
    assert.deepEqual(back.removed_operations, [{ method: 'GET', path: '/fresh' }]);
  });

  it('never reports a referenced path "unchanged" when following it ran out of budget', () => {
    const referenced = uploaded(ORDERS_REF);
    const removed = uploaded(null);
    const stats: SpecDiffStats = { units: 0 };
    const result = diffSpecDocuments(
      { document: referenced, summary: null },
      { document: removed, summary: null },
      { unitLimit: 0, stats },
    );
    assert.ok((stats.refUnits ?? 0) > 0);
    assert.equal(result.complete, false);
    assert.equal(result.changed, true);
    assert.deepEqual(result.removed_operations, []);
  });

  it('follows a shared reference once per document, however many paths reach it', () => {
    const run = (count: number): number => {
      const paths: Record<string, Record<string, unknown>> = {};
      for (let index = 0; index < count; index += 1) {
        paths[`/p${index}`] = { $ref: '#/components/pathItems/Alias' };
      }
      const doc = document(paths, undefined, {
        components: {
          pathItems: { Alias: { $ref: '#/components/pathItems/Shared' }, Shared: { get: {} } },
        },
      });
      const stats: SpecDiffStats = { units: 0 };
      const result = diffSpecDocuments(
        { document: doc, summary: null },
        { document: structuredClone(doc), summary: null },
        { stats },
      );
      assert.equal(result.complete, true);
      assert.equal(result.changed, false);
      return stats.refUnits ?? 0;
    };
    // Per document: each path's own reference, and `Alias` once, each with its
    // 28-character pointer (plus one) at the keyed-text rate.
    for (const count of [1, 200]) {
      const followed = 2 * (count + 1);
      assert.equal(run(count), followed + Math.ceil((followed * 29) / 256));
    }
  });

  it('reports a change to a shared operation under every path that reaches it', () => {
    const shared = (summary: string): Record<string, unknown> =>
      document(
        {
          '/a': { $ref: '#/components/pathItems/S' },
          '/b': { $ref: '#/components/pathItems/S', parameters: [{ name: 'id', in: 'query' }] },
        },
        undefined,
        { components: { pathItems: { S: { get: { summary } } } } },
      );
    const result = diff(shared('one'), shared('two'));
    assert.equal(result.complete, true);
    assert.deepEqual(result.changed_operations, [
      { method: 'GET', path: '/a', changes: ['summary'] },
      { method: 'GET', path: '/b', changes: ['summary'] },
    ]);
  });

  describe('pays for a shared object once, not once per path that reaches it', () => {
    // Accepted by the upload checks: extension members cost no render units.
    const SIZE = 20_000;
    const PATHS = 500;
    const large = (): Record<string, number> => {
      const extensions: Record<string, number> = {};
      for (let index = 0; index < SIZE; index += 1) extensions[`x-k${index}`] = index;
      return extensions;
    };
    const referencing = (item: Record<string, unknown>): Record<string, unknown> => {
      const paths: Record<string, Record<string, unknown>> = {};
      for (let index = 0; index < PATHS; index += 1) {
        paths[`/p${index}`] = { $ref: '#/components/pathItems/S' };
      }
      return document(paths, undefined, { components: { pathItems: { S: item } } });
    };
    const inline = (item: () => Record<string, unknown>): Record<string, unknown> => {
      const paths: Record<string, Record<string, unknown>> = {};
      for (let index = 0; index < PATHS; index += 1) paths[`/p${index}`] = item();
      return document(paths);
    };
    /** Compare both ways; a walk per path would cost PATHS × SIZE steps. */
    const assertBounded = (
      left: Record<string, unknown>,
      right: Record<string, unknown>,
      changed: boolean,
    ): void => {
      for (const [from, to] of [
        [left, right],
        [right, left],
      ] as const) {
        const stats: SpecDiffStats = { units: 0 };
        const result = diffSpecDocuments(
          { document: from, summary: null },
          { document: to, summary: null },
          { stats },
        );
        assert.equal(result.complete, true);
        assert.equal(result.changed, changed);
        const steps = stats.compareSteps ?? Number.NaN;
        assert.ok(steps > 0 && steps < 4 * SIZE, `${steps} steps`);
      }
    };

    it('a shared operation, against itself', () => {
      const doc = referencing({ get: large() });
      assertBounded(doc, structuredClone(doc), false);
    });

    it('a shared path-level parameter, against itself', () => {
      const doc = referencing({
        parameters: [{ name: 'id', in: 'query', 'x-big': large() }],
        get: {},
      });
      assertBounded(doc, structuredClone(doc), false);
    });

    it('a shared operation, against many small inline ones', () => {
      assertBounded(
        referencing({ get: large() }),
        inline(() => ({ get: { 'x-k0': 0 } })),
        true,
      );
    });

    it('a shared parameter, against many small inline ones', () => {
      assertBounded(
        referencing({ parameters: [{ name: 'id', in: 'query', 'x-big': large() }], get: {} }),
        inline(() => ({ parameters: [{ name: 'id', in: 'query', 'x-big': { a: 1 } }], get: {} })),
        true,
      );
    });
  });

  it('lists a method declared without an Operation Object, as the upload parser counts it', () => {
    const make = (orders: Record<string, unknown> | null): Record<string, unknown> =>
      parseUploadedOpenApiSpec(
        JSON.stringify({
          openapi: '3.1.0',
          info: { title: 'Shop', version: '1' },
          paths: { '/status': { get }, ...(orders ? { '/orders': orders } : {}) },
          components: { pathItems: { Orders: { get: null } } },
        }),
      ).document;
    const referenced = make(ORDERS_REF);
    const result = diff(referenced, make(null));
    assert.equal(result.complete, true);
    assert.deepEqual(result.removed_operations, [{ method: 'GET', path: '/orders' }]);
    assert.deepEqual(result.removed_paths, ['/orders']);
    assert.equal(diff(referenced, structuredClone(referenced)).changed, false);
    // Gaining an Operation Object is a change, not an addition.
    const inline = make({ get });
    assert.deepEqual(diff(referenced, inline).changed_operations, [
      { method: 'GET', path: '/orders', changes: ['other'] },
    ]);
  });

  it('stops naming changed operations, and says so, past the comparison ceiling', () => {
    // Paths regrouped among shared Path Items compare distinct pairs of them.
    const regrouped = (groups: number): Record<string, unknown> => {
      const paths: Record<string, Record<string, unknown>> = {};
      const pathItems: Record<string, unknown> = {};
      for (let group = 0; group < groups; group += 1) {
        const extensions: Record<string, number> = {};
        for (let index = 0; index < 100; index += 1) extensions[`x-k${index}`] = index;
        pathItems[`G${group}`] = { get: { summary: `g${group % 2}`, 'x-big': extensions } };
      }
      for (let index = 0; index < 40; index += 1) {
        paths[`/p${index}`] = { $ref: `#/components/pathItems/G${index % groups}` };
      }
      return document(paths, undefined, { components: { pathItems } });
    };
    const before = regrouped(4);
    const after = regrouped(5);
    const unbounded = diffSpecDocuments(
      { document: before, summary: null },
      { document: after, summary: null },
    );
    assert.equal(unbounded.complete, true);
    assert.ok(unbounded.changed_operations.length > 0);

    const stats: SpecDiffStats = { units: 0 };
    const capped = diffSpecDocuments(
      { document: before, summary: null },
      { document: after, summary: null },
      { compareStepLimit: 50, stats },
    );
    assert.ok((stats.compareSteps ?? 0) > 50);
    assert.equal(capped.complete, false);
    assert.equal(capped.changed, true);
    assert.deepEqual(capped.changed_operations, []);
    assert.deepEqual(capped.removed_operations, []);
  });
});
