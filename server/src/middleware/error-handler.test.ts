/**
 * `parseOrThrow` refuses U+0000 in any string or key of a validated request
 * value, and a PostgreSQL "character not in repertoire" refusal that gets past
 * it is the client's error, not the server's (issue #857).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import { isNexusError } from '../lib/errors.js';
import { findNulPath } from '../lib/nul-character.js';
import { parseOrNull, parseOrThrow, toNexusError } from './error-handler.js';

const NUL = '\u0000';

describe('the NUL character at the request boundary', () => {
  it('names the first string or key that carries it', () => {
    assert.equal(findNulPath('plain'), null);
    assert.equal(findNulPath(`a${NUL}b`), '');
    assert.equal(findNulPath({ name: 'ok', tags: ['x', `y${NUL}`] }), 'tags.1');
    // A key is named with the character written out, so the path stores anywhere.
    assert.equal(findNulPath({ outer: { [`k${NUL}`]: 1 } }), 'outer.k\\u0000');
    assert.equal(findNulPath({ secret: NUL, ok: 'x' }, new Set(['secret'])), null);
    // An exempt key holding anything but a string is walked like any other.
    assert.equal(
      findNulPath({ secret: { [`org_id${NUL}`]: '1' } }, new Set(['secret'])),
      'secret.org_id\\u0000',
    );
    // Objects of another prototype (Fastify's parsed query string) are walked.
    class Query {
      [key: string]: unknown;
    }
    const query = Object.assign(new Query(), { [`org_id${NUL}`]: '123' });
    assert.equal(findNulPath(query), 'org_id\\u0000');
    assert.equal(findNulPath({ raw: Buffer.from([0, 1]) }), null);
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

  it('refuses it in a key the schema would strip, rather than dropping the key', () => {
    const filter = z.object({ role: z.string().optional(), org_id: z.string().optional() });
    // Unknown keys are stripped: without the check on the request as sent,
    // this would parse as `{}`, a filter matching everyone.
    assert.throws(
      () => parseOrThrow(filter, { [`org_id${NUL}`]: '123' }),
      (error: unknown) =>
        isNexusError(error) && (error.details as { path: string }[])[0]?.path === 'org_id\\u0000',
    );
    assert.equal(parseOrNull(filter, { [`org_id${NUL}`]: '123' }), null);
  });

  it('leaves only the fields a route names as hashed alone', () => {
    const login = z.object({ email: z.string(), password: z.string() });
    const credentials = { email: 'a@example.test', password: `pass${NUL}word` };
    const hashed = new Set(['password']);
    assert.deepEqual(parseOrThrow(login, credentials, undefined, hashed), credentials);
    // Without the route naming it, a password is checked like anything else.
    assert.throws(() => parseOrThrow(login, credentials));
    const change = z.object({ current_password: z.string(), new_password: z.string() });
    const passwords = { current_password: `a${NUL}`, new_password: `b${NUL}` };
    assert.deepEqual(
      parseOrThrow(change, passwords, undefined, new Set(['current_password', 'new_password'])),
      passwords,
    );
    // Only a top-level string: a nested `password` (an SMTP setting, stored)
    // and a subtree under a hashed name are checked.
    const settings = z.object({ smtp: z.object({ password: z.string() }) });
    assert.throws(
      () => parseOrThrow(settings, { smtp: { password: `x${NUL}` } }, undefined, hashed),
      (error: unknown) =>
        isNexusError(error) && (error.details as { path: string }[])[0]?.path === 'smtp.password',
    );
    const audience = z.object({ scope: z.string(), org_id: z.string().optional() });
    assert.throws(
      () =>
        parseOrThrow(
          audience,
          { scope: 'filtered', password: { [`org_id${NUL}`]: '1' } },
          undefined,
          hashed,
        ),
      (error: unknown) =>
        isNexusError(error) &&
        (error.details as { path: string }[])[0]?.path === 'password.org_id\\u0000',
    );
    // Any other field next to them is still checked.
    assert.throws(() =>
      parseOrThrow(login, { ...credentials, email: `a${NUL}@example.test` }, undefined, hashed),
    );
  });

  it('walks a long array without a path per element', () => {
    const numbers = Array.from({ length: 1_000_000 }, (_, index) => index);
    const started = process.hrtime.bigint();
    assert.equal(findNulPath({ numbers }), null);
    const tail = [...numbers.slice(0, 10), `x${NUL}`];
    assert.equal(findNulPath({ numbers: tail }), 'numbers.10');
    // Generous: catches a per-element allocation regression, not a slow runner.
    assert.ok(process.hrtime.bigint() - started < 2_000_000_000n);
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
