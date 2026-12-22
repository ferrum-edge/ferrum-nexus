import { describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  MAX_SPEC_BYTES,
  MAX_SPEC_EXPANDED_BYTES,
  MAX_SPEC_RENDER_UNITS,
} from '@ferrum-nexus/shared';
import {
  CATALOG_SPEC_LIMITS,
  displayedRef,
  displayText,
  MAX_DISPLAYED_REF_LENGTH,
  parseSpecText,
  TRUNCATED_TEXT_HINT,
  truncateDisplayText,
  UPLOAD_SPEC_LIMITS,
} from './parse';

const ALIAS_OR_ANCHOR = /[&*]a\d/;
const GATEWAY_SERVER_URL = /url: https:\/\/gateway\.example\.test\/v1/g;
const SERVERS_ALIAS = /servers: \*/g;
const ALIAS_COUNT = /alias count/;
const REPEATED_KEY = /Map keys must be unique at line 7, column 1/;
const COULD_NOT_PARSE_SPECIFICATION = /Could not parse the specification as JSON/;

// The YAML parser is counted rather than timed: what this guards is not "YAML is
// slow" but "a JSON document was handed to the YAML parser at all".
const parseYaml = vi.hoisted(() => vi.fn());
vi.mock('yaml', async (importOriginal) => {
  const actual = await importOriginal<typeof import('yaml')>();
  class Composer extends actual.Composer {
    constructor(...args: ConstructorParameters<typeof actual.Composer>) {
      super(...args);
      parseYaml();
    }
  }
  return { ...actual, Composer };
});

/** A JSON document whose single operation declares one very wide mapping. */
function wideJsonSpec(properties: number): string {
  const schema: Record<string, unknown> = {};
  for (let index = 0; index < properties; index += 1) {
    schema[`property_${index}`] = { type: 'string' };
  }
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Wide API', version: '1.0.0' },
    paths: {
      '/things': { get: { responses: { '200': { description: 'ok' } } } },
    },
    components: { schemas: { Wide: { type: 'object', properties: schema } } },
  });
}

describe('parseSpecText', () => {
  it('follows Path Item references, reading a shared operation once', () => {
    const ok = { '200': { description: 'ok' } };
    const result = parseSpecText(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Shared', version: '1.0.0' },
        paths: {
          '/p0': { $ref: '#/components/pathItems/Shared' },
          '/p1': { $ref: '#/components/pathItems/Shared' },
          // Through another path, with a sibling operation of its own.
          '/alias': { $ref: '#/paths/~1p0', delete: { responses: ok } },
        },
        components: {
          pathItems: {
            Shared: {
              parameters: [{ name: 'id', in: 'query' }],
              get: { tags: ['A', 'A'], parameters: [{ name: 'q', in: 'query' }], responses: ok },
            },
          },
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.operationCount).toBe(4);
    expect(result.spec.unresolvedPaths).toEqual([]);
    const operations = result.spec.groups.flatMap((group) => group.operations);
    expect(operations.map((operation) => `${operation.method} ${operation.path}`)).toEqual([
      'get /p0',
      'get /p1',
      'get /alias',
      'delete /alias',
    ]);
    const [first, second, third] = operations;
    expect(first?.tags).toEqual(['A']);
    const names = first?.parameters.map((entry) => (entry.resolved ? entry.node.name : null));
    expect(names).toEqual(['id', 'q']);
    // Read once, and shared by every path that reaches the operation.
    expect(second?.responses).toBe(first?.responses);
    expect(second?.parameters).toBe(first?.parameters);
    expect(third?.parameters).toBe(first?.parameters);
  });

  it('refuses tag groups past the render ceiling before building any', () => {
    // One shared operation carries its tags to every path that references it.
    // At the ceiling the groups are built; one entry past it, nothing is.
    const spec = (paths: number, tags: number): string =>
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Tagged', version: '1.0.0' },
        paths: Object.fromEntries(
          Array.from({ length: paths }, (_, index) => [
            `/p${index}`,
            { $ref: '#/components/pathItems/Tagged' },
          ]),
        ),
        components: {
          pathItems: {
            Tagged: {
              get: { tags: Array.from({ length: tags }, (_, index) => `${index}`) },
            },
          },
        },
      });

    const atLimit = parseSpecText(spec(MAX_SPEC_RENDER_UNITS / 1_000, 1_000));
    expect(atLimit.ok).toBe(true);
    if (!atLimit.ok) return;
    expect(atLimit.spec.groups).toHaveLength(1_000);
    expect(atLimit.spec.groups[0]?.operations).toHaveLength(MAX_SPEC_RENDER_UNITS / 1_000);

    const overLimit = parseSpecText(spec(MAX_SPEC_RENDER_UNITS / 1_000 + 1, 1_000));
    expect(overLimit).toEqual({
      ok: false,
      error:
        `The specification lists its operations under more than ${MAX_SPEC_RENDER_UNITS} ` +
        'tag entries, more than the documentation viewer can render.',
    });
  });

  it('reports a Path Item reference it cannot follow and reads that path as written', () => {
    const result = parseSpecText(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Broken', version: '1.0.0' },
        paths: {
          '/loop': { $ref: '#/components/pathItems/Loop', get: { responses: {} } },
          '/missing': { $ref: '#/components/pathItems/Missing' },
          // A specification extension among the paths: its `$ref` is data.
          'x-notes': { $ref: 'notes.yaml#/anything' },
        },
        components: { pathItems: { Loop: { $ref: '#/components/pathItems/Loop' } } },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.unresolvedPaths).toEqual(['/loop', '/missing']);
    // The unfollowable reference's own sibling operation, as written.
    expect(result.spec.operationCount).toBe(1);
  });

  it('parses a JSON document with JSON.parse, never through the YAML parser', () => {
    parseYaml.mockClear();

    const result = parseSpecText(wideJsonSpec(20_000));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.title).toBe('Wide API');
    expect(result.spec.schemaNames).toEqual(['Wide']);
    expect(parseYaml).not.toHaveBeenCalled();
  });

  it('applies the server upload limits by default and the rendered limit for the catalog', () => {
    expect(UPLOAD_SPEC_LIMITS).toEqual({ maxBytes: MAX_SPEC_BYTES });
    expect(CATALOG_SPEC_LIMITS).toEqual({ maxBytes: MAX_SPEC_EXPANDED_BYTES });
  });

  it('parses a catalog document just under the rendered limit, past the upload limit', () => {
    const head = '{"openapi":"3.0.3","info":{"title":"Big API","version":"1.0.0","description":"';
    const tail = '"},"paths":{}}';
    const filler = 'a'.repeat(MAX_SPEC_EXPANDED_BYTES - 1024 - head.length - tail.length);
    const json = `${head}${filler}${tail}`;
    const yaml = `openapi: 3.0.3\ninfo:\n  title: Big API\n  description: ${filler}\npaths: {}\n`;
    expect(json.length).toBeGreaterThan(MAX_SPEC_BYTES);
    expect(yaml.length).toBeGreaterThan(MAX_SPEC_BYTES);
    expect(json.length).toBeLessThan(MAX_SPEC_EXPANDED_BYTES);
    expect(yaml.length).toBeLessThan(MAX_SPEC_EXPANDED_BYTES);

    for (const text of [json, yaml]) {
      const result = parseSpecText(text, CATALOG_SPEC_LIMITS);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.spec.title).toBe('Big API');
      expect(result.spec.description).toHaveLength(filler.length);
      // The publish forms still refuse it: it is past the upload limit.
      expect(parseSpecText(text)).toEqual({
        ok: false,
        error: 'The specification is larger than the 2.00 MB limit.',
      });
    }
  });

  it('refuses a document over the byte limit without parsing it', () => {
    parseYaml.mockClear();
    const json = vi.spyOn(JSON, 'parse');

    // Under the limit in UTF-16 code units, over it in UTF-8 bytes.
    const title = 'é'.repeat(MAX_SPEC_EXPANDED_BYTES / 2);
    const yaml = `openapi: 3.0.3\ninfo:\n  title: ${title}\npaths: {}\n`;
    const result = parseSpecText(yaml, CATALOG_SPEC_LIMITS);
    const jsonResult = parseSpecText(
      `{"openapi":"${'a'.repeat(MAX_SPEC_EXPANDED_BYTES)}"}`,
      CATALOG_SPEC_LIMITS,
    );
    // Past the upload limit, under the rendered one: refused by default.
    const upload = parseSpecText(`{"openapi":"${'a'.repeat(MAX_SPEC_BYTES)}"}`);

    expect(result).toEqual({
      ok: false,
      error: 'The specification is larger than the 4.00 MB limit.',
    });
    expect(jsonResult.ok).toBe(false);
    expect(upload).toEqual({
      ok: false,
      error: 'The specification is larger than the 2.00 MB limit.',
    });
    expect(parseYaml).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    json.mockRestore();
  });

  it('still parses YAML, which is what anything not opening with { or [ is', () => {
    parseYaml.mockClear();

    const lines = ['openapi: 3.0.3', 'info:', '  title: YAML API', "  version: '1.0.0'"];
    const result = parseSpecText([...lines, 'paths: {}'].join('\n'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.title).toBe('YAML API');
    expect(parseYaml).toHaveBeenCalledTimes(1);
  });

  it('reads a YAML mapping of many keys, and refuses a repeated one as the server does', () => {
    const lines = [
      'openapi: 3.0.3',
      'info:',
      '  title: Wide API',
      "  version: '1.0.0'",
      'paths: {}',
    ];
    const keys = Array.from({ length: 120_000 }, (_, index) => `  k${index}: 1`);
    const started = performance.now();
    const result = parseSpecText([...lines, 'x-wide:', ...keys].join('\n'), CATALOG_SPEC_LIMITS);
    // Far above one pass over the document, far below one per key.
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.spec.doc['x-wide'] as object)).toHaveLength(keys.length);

    const repeated = parseSpecText([...lines, 'x-a: 1', 'x-a: 2'].join('\n'));
    expect(repeated.ok).toBe(false);
    if (repeated.ok) return;
    expect(repeated.error).toMatch(REPEATED_KEY);
  }, 60_000);

  it('parses the same text once, however many callers read it', () => {
    parseYaml.mockClear();
    const text = [
      'openapi: 3.0.3',
      'info:',
      '  title: Shared API',
      "  version: '1.0.0'",
      'paths: {}',
    ].join('\n');

    const first = parseSpecText(text);
    expect(parseSpecText(text)).toBe(first);
    expect(parseYaml).toHaveBeenCalledTimes(1);
    // Other limits, or other text, parse again.
    expect(parseSpecText(text, CATALOG_SPEC_LIMITS)).not.toBe(first);
    expect(parseSpecText(`${text}\n`)).not.toBe(first);
    expect(parseYaml).toHaveBeenCalledTimes(3);
  });

  it('parses the catalog rendering of a servers array shared by 300 places', () => {
    // The server-URL rewrite shares one `servers` array across the root and
    // every path item and operation that declared servers; the catalog writes
    // it out in full at each place (`renderCatalogSpec`), never as an alias.
    const servers = [{ url: 'https://gateway.example.test/v1' }];
    const paths: Record<string, unknown> = {};
    for (let index = 0; index < 150; index += 1) {
      paths[`/things/${index}`] = {
        servers,
        get: { servers, responses: { '200': { description: 'ok' } } },
      };
    }
    const document = {
      openapi: '3.0.3',
      info: { title: 'Shared API', version: '1.0.0' },
      servers,
      paths,
    };
    const text = stringifyYaml(document, { lineWidth: 0, aliasDuplicateObjects: false });
    expect(text).not.toMatch(ALIAS_OR_ANCHOR);
    expect(text.match(GATEWAY_SERVER_URL)?.length).toBe(301);

    const result = parseSpecText(text, CATALOG_SPEC_LIMITS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.servers).toEqual([
      { url: 'https://gateway.example.test/v1', description: null },
    ]);
    expect(result.spec.operationCount).toBe(150);

    // Aliased instead, the same document is past the alias limit of 100.
    const aliased = stringifyYaml(document, { lineWidth: 0 });
    expect(aliased.match(SERVERS_ALIAS)?.length).toBe(300);
    expect(parseSpecText(aliased, CATALOG_SPEC_LIMITS)).toMatchObject({ ok: false });
  });

  it('refuses more YAML aliases than the server accepts at upload', () => {
    const aliasedSpec = (aliases: number): string =>
      [
        'openapi: 3.0.3',
        'info:',
        '  title: Aliased',
        "  version: '1.0.0'",
        'x-shared: &shared { description: Reused }',
        'x-uses:',
        ...Array.from({ length: aliases }, () => '  - *shared'),
        'paths: {}',
      ].join('\n');

    // The anchored node is itself one use of the 100, so 99 aliases is the most accepted.
    for (const limits of [undefined, CATALOG_SPEC_LIMITS]) {
      expect(parseSpecText(aliasedSpec(99), limits).ok).toBe(true);
      for (const aliases of [100, 150]) {
        const result = parseSpecText(aliasedSpec(aliases), limits);
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.error).toMatch(ALIAS_COUNT);
      }
    }
  });

  it('still refuses YAML aliases that expand exponentially', () => {
    // Each anchor names the previous one twice: 2^30 places once resolved.
    const lines = ['openapi: 3.0.3', 'info:', '  title: Laughs', "  version: '1.0.0'"];
    lines.push('x-laughs:', '  l0: &l0 [lol, lol]');
    for (let level = 1; level <= 30; level += 1) {
      lines.push(`  l${level}: &l${level} [*l${level - 1}, *l${level - 1}]`);
    }
    lines.push('paths: {}');

    for (const limits of [undefined, CATALOG_SPEC_LIMITS]) {
      const result = parseSpecText(lines.join('\n'), limits);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toMatch(ALIAS_COUNT);
    }
  });

  it('reads YAML with the core schema, as the server does', () => {
    const text = [
      '%YAML 1.1',
      '---',
      'openapi: 3.0.3',
      'info:',
      '  title: Core API',
      "  version: '1.0.0'",
      'x-base: &base { a: 1 }',
      'x-merged: { <<: *base }',
      'paths: {}',
    ].join('\n');

    const result = parseSpecText(text);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // No merge keys: `<<` stays a key rather than copying the anchor's entries.
    expect(result.spec.doc['x-merged']).toEqual({ '<<': { a: 1 } });
  });

  it('refuses a Swagger 2.0 document as the server does', () => {
    const json = parseSpecText(
      '{"swagger":"2.0","info":{"title":"Test Swagger","version":"1.0"},"paths":{}}',
    );
    const yaml = parseSpecText("swagger: '2.0'\ninfo:\n  title: Test Swagger\npaths: {}\n");
    // A `swagger` field wins even beside a 3.x `openapi`, as on the server.
    const both = parseSpecText('{"swagger":"2.0","openapi":"3.0.3","paths":{}}');

    for (const result of [json, yaml, both]) {
      expect(result).toEqual({
        ok: false,
        error: 'Swagger 2.0 documents are not supported; upload an OpenAPI 3.x document.',
      });
    }
  });

  it('requires a 3.x `openapi` version string, as the server does', () => {
    const missing = "The document is missing the 'openapi' version field.";
    const unsupported = 'Only OpenAPI 3.x documents are supported.';

    expect(parseSpecText('{"paths":{}}')).toEqual({ ok: false, error: missing });
    expect(parseSpecText('{"openapi":"  ","paths":{}}')).toEqual({ ok: false, error: missing });
    // YAML reads an unquoted 3.0 as a number, which the server refuses too.
    expect(parseSpecText('openapi: 3.0\npaths: {}\n')).toEqual({ ok: false, error: missing });
    expect(parseSpecText('{"openapi":"2.0","paths":{}}')).toEqual({
      ok: false,
      error: unsupported,
    });
    expect(parseSpecText('{"openapi":"4.0.0","paths":{}}')).toEqual({
      ok: false,
      error: unsupported,
    });

    const accepted = parseSpecText('{"openapi":" 3.1.0 ","paths":{}}');
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.spec.specVersion).toBe(' 3.1.0 ');
  });

  it('reports a JSON syntax error as one instead of retrying it as YAML', () => {
    parseYaml.mockClear();

    const result = parseSpecText('{ "openapi": "3.0.3", }');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(COULD_NOT_PARSE_SPECIFICATION);
    expect(parseYaml).not.toHaveBeenCalled();
  });

  it('deduplicates operation tags before creating grouped card entries', () => {
    const result = parseSpecText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Tagged API', version: '1.0.0' },
        paths: {
          '/things': {
            get: {
              tags: Array.from({ length: 200 }, () => 'Things'),
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.groups).toHaveLength(1);
    expect(result.spec.groups[0]?.operations).toHaveLength(1);
    expect(result.spec.groups[0]?.operations[0]?.tags).toEqual(['Things']);
  });
});

/** A high surrogate with no low surrogate after it — a character cut in half. */
const LONE_HIGH_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

describe('truncateDisplayText', () => {
  it('returns text within the limit unchanged, without an ellipsis', () => {
    expect(truncateDisplayText('abc', 3)).toBe('abc');
    expect(truncateDisplayText('', 3)).toBe('');
  });

  it('cuts text past the limit and marks the cut', () => {
    expect(truncateDisplayText('abcdef', 3)).toBe('abc…');
  });

  it('never splits a surrogate pair at the boundary', () => {
    // U+1F600 is two UTF-16 code units, at indices 2 and 3.
    const text = 'ab\u{1F600}cd';

    expect(truncateDisplayText(text, 3)).toBe('ab…');
    expect(truncateDisplayText(text, 4)).toBe('ab\u{1F600}…');
    expect(truncateDisplayText(text, 3)).not.toMatch(LONE_HIGH_SURROGATE);
  });

  it('keeps a displayed $ref free of half characters', () => {
    const ref = `#/${'x'.repeat(MAX_DISPLAYED_REF_LENGTH - 3)}\u{1F600}tail`;

    const shown = displayedRef(ref);

    expect(shown).not.toMatch(LONE_HIGH_SURROGATE);
    expect(shown).toBe(`#/${'x'.repeat(MAX_DISPLAYED_REF_LENGTH - 3)}…`);
  });
});

describe('displayText', () => {
  it('titles only text it cut', () => {
    expect(displayText('short', 10)).toEqual({ text: 'short', title: undefined });
    expect(displayText('x'.repeat(11), 10)).toEqual({
      text: `${'x'.repeat(10)}…`,
      title: TRUNCATED_TEXT_HINT,
    });
  });

  it('returns null for absent or empty text', () => {
    expect(displayText(null, 10)).toBeNull();
    expect(displayText('', 10)).toBeNull();
  });
});
