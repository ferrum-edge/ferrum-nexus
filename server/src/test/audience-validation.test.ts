/**
 * Issue #887: the mass-email and god-broadcast audiences were parsed by a
 * non-strict schema, so a misspelt filter (`role`, `orgId`) or a filter under
 * the wrong scope was stripped and the send went to every active account. A
 * `filtered` audience that names no filter is `all` under another name and is
 * refused too. Each refusal must happen before anything is resolved, audited,
 * queued or delivered: a send cannot be recalled.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type {
  ApiErrorBody,
  GodBroadcastResponse,
  ListNotificationsResponse,
  MassEmailAudience,
  MassEmailResponse,
} from '@ferrum-nexus/shared';

import { NexusError } from '../lib/errors.js';
import { buildTestApp, type TestApp, type TestSession } from './helpers.js';

function errorBody(body: string): ApiErrorBody['error'] {
  return (JSON.parse(body) as ApiErrorBody).error;
}

/** Field paths named by a `VALIDATION_FAILED` body's details. */
function failedPaths(body: string): string[] {
  const details = errorBody(body).details as { path: string }[] | undefined;
  return (details ?? []).map((entry) => entry.path);
}

interface RefusedCase {
  name: string;
  /** The `audience` value, or the whole extra top-level fields when `top` is set. */
  audience: unknown;
  top?: Record<string, unknown>;
  /** A path the validation details must name. */
  path: string;
}

describe('mass email and broadcast audiences are strict (#887)', () => {
  let harness: TestApp;
  let founder: TestSession;
  let client: TestSession;
  let orgId: string;

  const cases = (): RefusedCase[] => [
    {
      name: 'a misspelt organization filter',
      audience: { scope: 'filtered', orgId },
      path: 'audience.orgId',
    },
    {
      name: 'a misspelt roles filter',
      audience: { scope: 'filtered', role: ['admin'] },
      path: 'audience.role',
    },
    {
      name: 'a misspelt key beside a real filter',
      audience: { scope: 'filtered', roles: ['client'], org: orgId },
      path: 'audience.org',
    },
    {
      name: 'a filter under scope all',
      audience: { scope: 'all', org_id: orgId },
      path: 'audience.org_id',
    },
    {
      name: 'roles under scope explicit',
      audience: { scope: 'explicit', user_ids: [client.user.id], roles: ['client'] },
      path: 'audience.roles',
    },
    {
      name: 'recipients under scope filtered',
      audience: { scope: 'filtered', roles: ['client'], user_ids: [client.user.id] },
      path: 'audience.user_ids',
    },
    {
      name: 'a filtered audience with no filter',
      audience: { scope: 'filtered' },
      path: 'audience',
    },
    {
      name: 'a filtered audience whose only filter is the default status',
      audience: { scope: 'filtered', status: 'active' },
      path: 'audience',
    },
    {
      name: 'a filtered audience with an empty roles list',
      audience: { scope: 'filtered', roles: [] },
      path: 'audience',
    },
    {
      name: 'a filtered audience naming every role',
      audience: { scope: 'filtered', roles: ['super_admin', 'admin', 'provider', 'client'] },
      path: 'audience',
    },
    {
      name: 'an explicit audience without recipients',
      audience: { scope: 'explicit' },
      path: 'audience.user_ids',
    },
    {
      name: 'an unknown scope',
      audience: { scope: 'everyone' },
      path: 'audience.scope',
    },
    {
      name: 'an unknown top-level field',
      audience: { scope: 'explicit', user_ids: [client.user.id] },
      top: { idempotencyKey: 'campaign-typo-0001' },
      path: 'idempotencyKey',
    },
  ];

  before(async () => {
    harness = await buildTestApp({ env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '50' } });
    founder = await harness.registerUser({ email: 'founder@example.test' });
    client = await harness.registerUser({ email: 'client@example.test', role: 'client' });
    await harness.registerUser({ email: 'provider@example.test', role: 'provider' });
    const org = await harness.store.organizations.create({ name: 'Audience Org' });
    orgId = org.id;
    await harness.store.users.update(client.user.id, { org_id: orgId });
  });

  after(async () => {
    await harness.close();
  });

  /** Everything a refused send must leave untouched. */
  async function sideEffects(): Promise<{
    outbox: number;
    audit: number;
    bell: number;
  }> {
    const bell = await harness.authed(client, {
      method: 'GET',
      url: '/api/notifications?limit=200',
    });
    return {
      outbox: (await harness.outbox()).length,
      audit: (await harness.auditRows()).length,
      bell: bell.json<ListNotificationsResponse>().items.length,
    };
  }

  for (const endpoint of [
    {
      url: '/api/admin/mass-email',
      payload: { subject: 'Org notice', body_text: 'Only for the organization.' },
    },
    {
      url: '/api/admin/god/broadcast',
      payload: { subject: 'Org notice', body: 'Only for the organization.', send_email: true },
    },
  ]) {
    describe(endpoint.url, () => {
      it('refuses every malformed audience with 400 and sends nothing', async () => {
        for (const entry of cases()) {
          const baseline = await sideEffects();
          const response = await harness.authed(founder, {
            method: 'POST',
            url: endpoint.url,
            payload: { ...endpoint.payload, audience: entry.audience, ...(entry.top ?? {}) },
          });
          assert.equal(response.statusCode, 400, `${entry.name}: ${response.body}`);
          assert.equal(errorBody(response.body).code, 'VALIDATION_FAILED', entry.name);
          assert.ok(
            failedPaths(response.body).includes(entry.path),
            `${entry.name}: expected ${entry.path} in ${response.body}`,
          );
          assert.deepEqual(await sideEffects(), baseline, `${entry.name}: nothing was sent`);
        }
      });
    });
  }

  it('still reaches only the organization when its filter is spelt correctly', async () => {
    const mass = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Org notice',
        body_text: 'Only for the organization.',
        audience: { scope: 'filtered', org_id: orgId },
      },
    });
    assert.equal(mass.statusCode, 200, mass.body);
    assert.equal(mass.json<MassEmailResponse>().recipients, 1);

    const broadcast = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/god/broadcast',
      payload: {
        subject: 'Org notice',
        body: 'Only for the organization.',
        audience: { scope: 'filtered', org_id: orgId },
      },
    });
    assert.equal(broadcast.statusCode, 200, broadcast.body);
    assert.equal(broadcast.json<GodBroadcastResponse>().delivered, 1);
  });

  it('accepts the disabled accounts as a filter of their own', async () => {
    const disabled = await harness.registerUser({
      email: 'disabled@example.test',
      role: 'client',
    });
    await harness.store.users.update(disabled.user.id, { status: 'disabled' });
    const response = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Your account',
        body_text: 'About your disabled account.',
        audience: { scope: 'filtered', status: 'disabled' },
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json<MassEmailResponse>().recipients, 1);
  });

  it('refuses a filtered audience that narrows nothing below the route too', async () => {
    // A caller that skips the route schema still cannot turn an empty filter
    // into every active account.
    const audience = { scope: 'filtered', status: 'active' } as MassEmailAudience;
    await assert.rejects(
      harness.services.massEmail.resolveAudience(audience),
      (error: unknown) => error instanceof NexusError && error.code === 'VALIDATION_FAILED',
    );
  });
});
