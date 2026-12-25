/**
 * `limit=0` on the lists behind the dashboard's stat cards (#920).
 *
 * It answers the total alone, without reading a row, and must be scoped to the
 * caller exactly as the list is: a count that included a row the caller cannot
 * list would reveal it.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { Paginated } from '@ferrum-nexus/shared';

import { buildTestApp, type TestApp, type TestSession } from './helpers.js';

describe('list totals without rows', () => {
  let harness: TestApp;
  let founder: TestSession;
  let alice: TestSession;
  let bob: TestSession;
  let client: TestSession;
  const apiIds: Record<string, string> = {};

  before(async () => {
    harness = await buildTestApp();
    founder = await harness.registerUser({ email: 'totals-founder@example.test' });
    alice = await harness.registerUser({ email: 'totals-alice@example.test', role: 'provider' });
    bob = await harness.registerUser({ email: 'totals-bob@example.test', role: 'provider' });
    client = await harness.registerUser({ email: 'totals-client@example.test', role: 'client' });

    const seedApi = async (
      slug: string,
      owner: TestSession,
      status: 'published' | 'retired',
    ): Promise<void> => {
      const api = await harness.store.apis.create({
        name: slug,
        slug,
        owner_user_id: owner.user.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        status,
        visibility: 'public',
      });
      apiIds[slug] = api.id;
    };
    await seedApi('alice-live', alice, 'published');
    await seedApi('alice-retired', alice, 'retired');
    await seedApi('bob-live-1', bob, 'published');
    await seedApi('bob-live-2', bob, 'published');

    const seedGrant = async (
      slug: string,
      holder: TestSession,
      status: 'active' | 'revoked',
    ): Promise<void> => {
      await harness.store.grants.create({
        api_id: apiIds[slug]!,
        user_id: holder.user.id,
        status,
        acl_group: `nexus:api:${apiIds[slug]}:approved`,
        granted_by: founder.user.id,
      });
    };
    await seedGrant('alice-live', client, 'active');
    await seedGrant('alice-live', bob, 'active');
    await seedGrant('bob-live-1', client, 'active');
    await seedGrant('bob-live-2', client, 'revoked');

    for (const [holder, status] of [
      [client, 'active'],
      [client, 'revoked'],
      [alice, 'active'],
    ] as const) {
      await harness.store.credentials.create({
        user_id: holder.user.id,
        application_id: null,
        ferrum_consumer_id: `consumer-${holder.user.id}`,
        credential_type: 'keyauth',
        ferrum_credential_id: `consumer-${holder.user.id}/credentials/keyauth`,
        fingerprint: `totals-${holder.user.id}-${status}`,
        last4: 'test',
        label: null,
        status,
        rotated_from_id: null,
      });
    }
  });

  after(async () => {
    await harness.close();
  });

  async function read(session: TestSession, url: string): Promise<Paginated<unknown>> {
    const response = await harness.authed(session, { method: 'GET', url });
    assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
    return response.json<Paginated<unknown>>();
  }

  it('answers the same total as the rows the caller can list, for every role', async () => {
    const cases: [string, TestSession, string, number][] = [
      ['client, own grants', client, '/api/grants?mine=true&status=active', 2],
      ['client, grants without mine', client, '/api/grants?status=active', 2],
      ['provider, own grants', bob, '/api/grants?mine=true&status=active', 1],
      ['provider, grants on owned APIs', alice, '/api/grants', 2],
      ['provider, grants on owned APIs', bob, '/api/grants', 2],
      ['admin, every grant', founder, '/api/grants', 4],
      ['admin, own grants', founder, '/api/grants?mine=true', 0],
      ['client, credentials', client, '/api/credentials?status=active', 1],
      ['provider, credentials', bob, '/api/credentials?status=active', 0],
      ['provider, own APIs', alice, '/api/apis?mine=true&status=published', 1],
      ['provider, mine=false', alice, '/api/apis?mine=false&status=published', 1],
      ['admin, every API', founder, '/api/apis?mine=false&status=published', 3],
      ['admin, own APIs', founder, '/api/apis?mine=true&status=published', 0],
      ['admin, accounts', founder, '/api/users', 4],
    ];
    for (const [name, session, path, expected] of cases) {
      const separator = path.includes('?') ? '&' : '?';
      const rows = await read(session, `${path}${separator}limit=50`);
      const count = await read(session, `${path}${separator}limit=0`);
      assert.equal(rows.items.length, expected, name);
      assert.equal(count.total, expected, name);
      assert.deepEqual(count.items, [], name);
    }
  });

  it('refuses a total to a caller who may not list the rows', async () => {
    for (const [session, url] of [
      [client, `/api/credentials?user_id=${alice.user.id}&limit=0`],
      [alice, `/api/grants?api_id=${apiIds['bob-live-1']}&limit=0`],
      [client, '/api/apis?limit=0'],
      [alice, '/api/users?limit=0'],
    ] as const) {
      const response = await harness.authed(session, { method: 'GET', url });
      assert.equal(response.statusCode, 403, `${url}: ${response.body}`);
    }
    for (const path of ['grants', 'credentials', 'apis', 'users']) {
      const response = await harness.app.inject({ method: 'GET', url: `/api/${path}?limit=0` });
      assert.equal(response.statusCode, 401, path);
    }
  });

  it('counts without listing', async () => {
    const { grants, credentials, apis, users } = harness.store;
    const originals = [grants, credentials, apis, users].map((repo) => ({ repo, list: repo.list }));
    let listed = 0;
    for (const { repo } of originals) {
      repo.list = async () => {
        listed += 1;
        return { items: [], total: -1 };
      };
    }
    try {
      assert.equal((await read(client, '/api/grants?mine=true&limit=0')).total, 3);
      assert.equal((await read(client, '/api/credentials?limit=0')).total, 2);
      assert.equal((await read(alice, '/api/apis?limit=0')).total, 2);
      assert.equal((await read(founder, '/api/users?limit=0')).total, 4);
      assert.equal(listed, 0);
    } finally {
      for (const { repo, list } of originals) Object.assign(repo, { list });
    }
  });

  it('refuses a blank limit instead of reading it as zero', async () => {
    for (const path of ['grants', 'credentials', 'apis', 'users', 'access-requests']) {
      const url = `/api/${path}`;
      for (const query of ['limit', 'limit=', 'limit=%20', 'limit=+++', 'limit=-1']) {
        const response = await harness.authed(founder, { method: 'GET', url: `${url}?${query}` });
        assert.equal(response.statusCode, 400, `${url}?${query}: ${response.body}`);
      }
      // Leaving it out still means the default page.
      const page = await read(founder, url);
      assert.equal(page.items.length, page.total, url);
    }
  });

  it('keeps refusing a zero page size on the other lists', async () => {
    for (const path of ['access-requests', 'notifications', 'threads', 'catalog']) {
      const response = await harness.authed(client, { method: 'GET', url: `/api/${path}?limit=0` });
      assert.equal(response.statusCode, 400, path);
    }
  });
});
