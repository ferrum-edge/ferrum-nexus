/**
 * `parseOrThrow` refuses U+0000 in any string or key of a validated request
 * value, and a PostgreSQL "character not in repertoire" refusal that gets past
 * it is the client's error, not the server's (issue #857).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import { isNexusError } from '../lib/errors.js';
import { findNulPath, parseOrNull, parseOrThrow, toNexusError } from './error-handler.js';

const NUL = '\u0000';

describe('the NUL character at the request boundary', () => {
  it('names the first string or key that carries it', () => {
    assert.equal(findNulPath('plain'), null);
    assert.equal(findNulPath(`a${NUL}b`), '');
    assert.equal(findNulPath({ name: 'ok', tags: ['x', `y${NUL}`] }), 'tags.1');
    assert.equal(findNulPath({ outer: { [`k${NUL}`]: 1 } }), `outer.k${NUL}`);
    assert.equal(findNulPath({ when: new Date(0), count: 3, flag: true, none: null }), null);
  });

  it('walks a deeply nested value without recursion', () => {
    let value: unknown = `deep${NUL}`;
    for (let depth = 0; depth < 10_000; depth += 1) value = [value];
    assert.equal(findNulPath(value), `${'0.'.repeat(9_999)}0`);
  });

  it('refuses it after a successful parse, as VALIDATION_FAILED naming the field', () => {
    const schema = z.object({ display_name: z.string().trim().min(1).max(200) });
    assert.deepEqual(parseOrThrow(schema, { display_name: ' Ada ' }), { display_name: 'Ada' });
    assert.throws(
      () => parseOrThrow(schema, { display_name: `a${NUL}b` }),
      (error: unknown) =>
        isNexusError(error) &&
        error.code === 'VALIDATION_FAILED' &&
        error.statusCode === 400 &&
        (error.details as { path: string }[])[0]?.path === 'display_name',
    );
    // A free-form value (a service manifest) is walked whole.
    assert.throws(
      () => parseOrThrow(z.object({ manifest: z.unknown() }), { manifest: { a: [{ b: NUL }] } }),
      (error: unknown) =>
        isNexusError(error) && (error.details as { path: string }[])[0]?.path === 'manifest.a.0.b',
    );
  });

  it('reads a value carrying it as malformed where a route answers for itself', () => {
    const schema = z.object({ provider: z.string() });
    assert.deepEqual(parseOrNull(schema, { provider: 'dex' }), { provider: 'dex' });
    assert.equal(parseOrNull(schema, { provider: `d${NUL}ex` }), null);
    assert.equal(parseOrNull(schema, {}), null);
  });

  it('answers a PostgreSQL refusal of an unstorable character with 400', () => {
    const driver = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
      code: '22021',
    });
    for (const thrown of [driver, new Error('wrapped', { cause: driver })]) {
      const mapped = toNexusError(thrown);
      assert.equal(mapped.code, 'VALIDATION_FAILED');
      assert.equal(mapped.statusCode, 400);
    }
    assert.equal(toNexusError(Object.assign(new Error('x'), { code: '23505' })).code, 'INTERNAL');
  });
});
