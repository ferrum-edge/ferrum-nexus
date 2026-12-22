import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseDocument } from 'yaml';

import {
  MAX_SPEC_ALIASES,
  MAX_SPEC_ANCHOR_USES,
  MAX_SPEC_DEPTH,
  YamlSpecError,
  type YamlSpecErrorCode,
} from '@ferrum-nexus/shared';

import { parseYamlSpec } from './yaml-spec.js';

const REPEATED_KEY = /^Map keys must be unique at line \d+, column \d+:/;
const INVALID_ESCAPE = /^Invalid escape sequence \\q at line 2, column 11:/;
const SECOND_DOCUMENT = /^The source contains more than one document at line 2, column 1/;
const UNRESOLVED_ALIAS = /^Unresolved alias .*: missing at line 1, column 4/;
const TOO_MANY_LINES = /too many blank or comment lines/;
const ALIAS_COUNT = /alias count/;

/**
 * Well above what one pass over any document here takes on a slow machine, and
 * well below one pass per key, message or line.
 */
const SLOWEST_READ_MS = 20_000;

/** `read()`, which must not take longer than {@link SLOWEST_READ_MS} to return or throw. */
function timed<T>(read: () => T): T {
  const started = performance.now();
  try {
    return read();
  } finally {
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < SLOWEST_READ_MS, `took ${elapsed} ms`);
  }
}

/** What the `yaml` package's own conversion makes of `text` under the same schema. */
function packageReading(text: string): unknown {
  const document = parseDocument(text, { schema: 'core', merge: false, resolveKnownTags: false });
  assert.deepEqual(document.errors, []);
  return document.toJS() as unknown;
}

function refusal(text: string, code: YamlSpecErrorCode): YamlSpecError {
  try {
    timed(() => parseYamlSpec(text));
  } catch (error) {
    assert.ok(error instanceof YamlSpecError, String(error));
    assert.equal(error.code, code);
    return error;
  }
  assert.fail('expected a YamlSpecError');
}

describe('reading a YAML specification', () => {
  it('reads what the yaml package reads', () => {
    const documents = [
      'a: 1\nb: two\nc: [1.5, true, ~, null, "x", 0x1f, 1e3]\n',
      '? a\n: b\n? c\n',
      '1: one\ntrue: yes\n~: nothing\n2.50: float\n',
      'constructor: 1\ntoString: 2\n__proto__: { own: member }\n',
      'a: &x { b: [1, 2] }\nc: *x\nd: &x 3\ne: *x\n',
      'n: &n name\nkeyed: { *n : value }\n',
      '&k key: value\nagain: *k\n',
      'list: [a: 1, b, { c, d: }]\n',
      'text: |\n  # not a comment\n\n  - nor an item\nfolded: >-\n  one\n  two\n\n\nafter: 1\n',
      '# top\n\n\na: # one\n  # two\n\n  b: 1 # three\n\n  # four\n\n\n# five\nc: 2\n# six\n',
      '- - a\n  - b\n\n\n- &x\n  # c\n  c\n- *x\n-\n',
      '%YAML 1.1\n---\na: yes\nm: { <<: { b: 1 } }\ns: !!set { p, q }\nt: !own 1\n...\n',
      'a: 1\r\nb:\r\n  - 2\r\n',
      '# only a comment\n',
      '',
      'plain',
      '"quoted"',
    ];
    for (const text of documents) {
      assert.deepEqual(parseYamlSpec(text), packageReading(text), text);
    }
  });

  it('shares an aliased node, a node inside itself included', () => {
    const shared = parseYamlSpec('a: &x { b: 1 }\nc: *x\n') as Record<string, unknown>;
    assert.equal(shared.a, shared.c);
    const cyclic = parseYamlSpec('a: &x\n  b: *x\n') as { a: { b: unknown } };
    assert.equal(cyclic.a.b, cyclic.a);
  });

  it('refuses a key that reads the same as an earlier one of its mapping', () => {
    for (const text of [
      'a: 1\nb: 2\na: 3\n',
      'm: { a: 1, b: 2, "a": 3 }\n',
      "'200': ok\n200: ok\n",
      '~: 1\n"": 2\n',
      'n: &n a\nm: { a: 1, *n : 2 }\n',
      '- { __proto__: 1, __proto__: 2 }\n',
    ]) {
      assert.match(refusal(text, 'syntax').message, REPEATED_KEY, text);
    }
    assert.equal(
      refusal('a: 1\nb: 2\na: 3\n', 'syntax').message,
      'Map keys must be unique at line 3, column 1:\n\na: 3\n^\n',
    );
    // The same key in another mapping is not a repetition.
    assert.deepEqual(parseYamlSpec('a: { a: 1 }\nb: { a: 2 }\n'), { a: { a: 1 }, b: { a: 2 } });
  });

  it('refuses what is not one well-formed document', () => {
    assert.match(refusal('a: 1\n---\nb: 2\n', 'syntax').message, SECOND_DOCUMENT);
    assert.match(refusal('a: *missing\n', 'syntax').message, UNRESOLVED_ALIAS);
    refusal('? [a, b]\n: value\n', 'non_scalar_key');
    refusal('a: &m { b: 1 }\nc: { *m : value }\n', 'non_scalar_key');
  });
});

describe('the time a YAML specification takes to read', () => {
  const KEYS = 120_000;

  it('grows with the number of keys of a mapping, not its square', () => {
    const keys = Array.from({ length: KEYS }, (_, index) => `k${index}: ${index}`);
    for (const text of [keys.join('\n'), `{ ${keys.join(', ')} }`]) {
      const read = timed(() => parseYamlSpec(text)) as Record<string, unknown>;
      assert.equal(Object.keys(read).length, KEYS);
      assert.equal(read[`k${KEYS - 1}`], KEYS - 1);
    }
    // A repetition after all of them is still found.
    assert.match(refusal(`${keys.join('\n')}\nk0: 1\n`, 'syntax').message, REPEATED_KEY);
  });

  it('does not grow with a long line that has many warnings or errors', () => {
    const tagged = `list: [${Array.from({ length: KEYS }, () => '!own a').join(', ')}]`;
    const read = timed(() => parseYamlSpec(tagged)) as { list: string[] };
    assert.equal(read.list.length, KEYS);
    assert.equal(read.list[0], 'a');

    const escapes = Array.from({ length: KEYS }, () => '"\\q"').join(', ');
    const error = refusal(`openapi: 3.1.0\nx-list: [${escapes}]`, 'syntax');
    assert.match(error.message, INVALID_ESCAPE);
    assert.ok(error.message.length < 300, 'only an excerpt of the line is quoted');
  });

  it('is bounded by the nesting limit before a document is composed', () => {
    const block = (levels: number): string => `${'- '.repeat(levels)}a`;
    const flow = (levels: number): string =>
      `a: ${'['.repeat(levels - 1)}${']'.repeat(levels - 1)}`;
    for (const nested of [block, flow]) {
      assert.doesNotThrow(() => parseYamlSpec(nested(MAX_SPEC_DEPTH)));
      assert.equal(refusal(nested(300_000), 'nesting_too_deep').limit, MAX_SPEC_DEPTH);
    }
    assert.equal(refusal(block(MAX_SPEC_DEPTH + 1), 'nesting_too_deep').limit, MAX_SPEC_DEPTH);
  });

  it('is bounded for long runs of blank and comment lines', () => {
    const commented = [
      'a:',
      '  b:',
      '    - 1',
      ...Array.from({ length: 20_000 }, (_, index) => `    # - ${index}\n`),
      '    - 2',
    ].join('\n');
    assert.deepEqual(
      timed(() => parseYamlSpec(commented)),
      { a: { b: [1, 2] } },
    );
    assert.deepEqual(
      timed(() => parseYamlSpec(`a:\n  b: 1${'\n'.repeat(1_000_000)}c: 2\n`)),
      { a: { b: 1 }, c: 2 },
    );

    const lines = '\n'.repeat(1_000_000);
    for (const text of [
      `${'- '.repeat(150)}a${lines}`,
      `a: 1${lines}&b\n${' # c\n'.repeat(1_000)}`,
    ]) {
      assert.match(refusal(text, 'syntax').message, TOO_MANY_LINES);
    }
  });
});

describe('the aliases of a YAML specification', () => {
  const uses = (aliases: number): string =>
    ['a: &a { b: 1 }', 'c:', ...Array.from({ length: aliases }, () => '  - *a')].join('\n');
  const anchors = (count: number): string =>
    Array.from({ length: count }, (_, index) => `- &a${index} {}\n- *a${index}\n`).join('');

  it('may use one anchor at a limited number of places', () => {
    // The anchored node is itself one use.
    assert.doesNotThrow(() => parseYamlSpec(uses(MAX_SPEC_ANCHOR_USES - 1)));
    const error = refusal(uses(MAX_SPEC_ANCHOR_USES), 'too_many_aliases');
    assert.equal(error.limit, MAX_SPEC_ANCHOR_USES);
    assert.match(error.message, ALIAS_COUNT);

    // Aliases of a node that holds aliases multiply.
    const nested = ['l0: &l0 [x, x]'];
    for (let level = 1; level <= 30; level += 1) {
      nested.push(`l${level}: &l${level} [*l${level - 1}, *l${level - 1}]`);
    }
    assert.equal(refusal(nested.join('\n'), 'too_many_aliases').limit, MAX_SPEC_ANCHOR_USES);
  });

  it('are limited in number over the whole document', () => {
    const read = parseYamlSpec(anchors(MAX_SPEC_ALIASES)) as unknown[];
    assert.equal(read.length, 2 * MAX_SPEC_ALIASES);
    assert.equal(read.at(-1), read.at(-2));
    const error = refusal(anchors(MAX_SPEC_ALIASES + 1), 'too_many_aliases');
    assert.equal(error.limit, MAX_SPEC_ALIASES);
    assert.match(error.message, ALIAS_COUNT);
  });
});
