/**
 * The NUL character (U+0000) is refused at the request boundary, the same on
 * every store (issue #857).
 *
 * PostgreSQL cannot store or compare U+0000 in `TEXT`, and MongoDB refuses it
 * in a `$regex`, so before this a string carrying one reached the driver and
 * answered `500 INTERNAL` on those stores while SQLite and MySQL stored it.
 * Every route body, query and params object is validated by `parseOrThrow`,
 * which now refuses U+0000 with `400 VALIDATION_FAILED` naming the field; a
 * spec's `info` strings, which no route schema sees, are refused on upload
 * with `400 SPEC_INVALID`. Cross-adapter because the failure it guards
 * against is a store's.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { ApiErrorBody } from '@ferrum-nexus/shared';

import type { NexusStore } from '../db/store.js';
import { buildTestApp, TEST_PASSWORD, type TestApp, type TestSession } from './helpers.js';

/** What a target must offer for this contract to run. */
export interface NulCharacterTarget {
  store: NexusStore;
  teardown: () => Promise<void>;
}

const NUL = '\u0000';

/** The error body of a refused request: its code and the fields it names. */
function refusal(body: string): { code: string; paths: string[] } {
  const { error } = JSON.parse(body) as ApiErrorBody;
  const details = Array.isArray(error.details) ? (error.details as { path?: unknown }[]) : [];
  return { code: error.code, paths: details.map((detail) => String(detail.path)) };
}

export function runNulCharacterContract(
  label: string,
  makeStore: () => Promise<NulCharacterTarget>,
): void {
  describe(`NUL character contract — ${label}`, () => {
    let target: NulCharacterTarget;
    let harness: TestApp;
    let provider: TestSession;

    before(async () => {
      target = await makeStore();
      harness = await buildTestApp({ store: target.store, deps: { startOutboxWorker: false } });
      await harness.registerUser();
      provider = await harness.registerUser({ role: 'provider' });
    });

    after(async () => {
      await harness?.close();
      await target?.teardown();
    });

    it('refuses an anonymous registration whose display name carries U+0000', async () => {
      const email = `nul-${Date.now()}@example.test`;
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password: TEST_PASSWORD, role: 'client', display_name: `a${NUL}b` },
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.deepEqual(refusal(response.body), {
        code: 'VALIDATION_FAILED',
        paths: ['display_name'],
      });
      assert.equal(await target.store.users.findByEmail(email), null);
    });

    it('refuses U+0000 in a body, a query filter and a path parameter', async () => {
      const cases: {
        method: 'GET' | 'POST' | 'PATCH';
        url: string;
        payload?: object;
        field: string;
      }[] = [
        { method: 'POST', url: '/api/applications', payload: { name: `a${NUL}b` }, field: 'name' },
        {
          method: 'PATCH',
          url: '/api/users/me',
          payload: { display_name: NUL },
          field: 'display_name',
        },
        { method: 'GET', url: '/api/catalog?q=a%00b', field: 'q' },
        { method: 'GET', url: '/api/applications?q=%00', field: 'q' },
        { method: 'GET', url: '/api/threads?q=%00', field: 'q' },
        { method: 'GET', url: '/api/catalog/a%00b', field: 'slug' },
        {
          method: 'POST',
          url: '/api/threads',
          payload: { subject: 's', body: `a${NUL}b` },
          field: 'body',
        },
      ];
      for (const { method, url, payload, field } of cases) {
        const response = await harness.authed(provider, {
          method,
          url,
          ...(payload ? { payload } : {}),
        });
        assert.equal(response.statusCode, 400, `${method} ${url}: ${response.body}`);
        assert.deepEqual(refusal(response.body), { code: 'VALIDATION_FAILED', paths: [field] });
      }
    });

    it('refuses a spec whose info strings carry U+0000', async () => {
      for (const field of ['title', 'version', 'description'] as const) {
        const info: Record<string, string> = { title: 'Orders', version: '1.0.0' };
        info[field] = `A${NUL}B`;
        const spec = JSON.stringify({
          openapi: '3.1.0',
          info,
          servers: [{ url: 'https://billing.example.com' }],
          paths: { '/orders': { get: { responses: { '200': { description: 'OK' } } } } },
        });
        // The upload text has no raw NUL, only its JSON escape.
        assert.equal(spec.includes(NUL), false);
        const response = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: {
            name: `NUL ${field}`,
            slug: `nul-info-${field}`,
            spec,
            auth_plugin: 'key_auth',
            requestable: true,
            visibility: 'public',
          },
        });
        assert.equal(response.statusCode, 400, response.body);
        const { error } = JSON.parse(response.body) as ApiErrorBody;
        assert.equal(error.code, 'SPEC_INVALID');
        assert.deepEqual((error.details as { field?: string }).field, `info.${field}`);
        assert.equal(await target.store.apis.findBySlug(`nul-info-${field}`), null);
      }
    });
  });
}
