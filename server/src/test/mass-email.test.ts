import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { after, before, describe, it } from 'node:test';

import type { ApiErrorBody, MassEmailResponse } from '@ferrum-nexus/shared';

import { DEFAULT_MAX_MASS_EMAIL_BYTES, DEFAULT_MAX_MASS_EMAILS_PER_DAY } from '../config/index.js';
import { transactionContentionError } from '../db/adapters/transaction-retry.js';
import { OUTBOX_PRIORITY, type NexusStore, type TransactionOptions } from '../db/store.js';
import {
  RECIPIENT_NAME_FALLBACK,
  RECIPIENT_NAME_URL_PLACEHOLDER,
  neutralRecipientName,
} from '../admin/mass-email-service.js';
import { buildTestApp, type TestApp, type TestSession } from './helpers.js';

const URL_SCHEME_SLASHES = /https?:[/\\]{2}/i;
/** No failure may say this of a campaign: an earlier attempt or chunk may be queued. */
const NOTHING_QUEUED = /nothing was|not applied|could not be queued/i;

/** The part of a campaign failure's message that counts what this attempt queued. */
function confirmedQueued(enqueued: number, recipients: number): RegExp {
  return new RegExp(
    `This attempt confirmed ${enqueued} newly queued messages for ${recipients} recipients; ` +
      'others may already be queued\\. Retry it unchanged, as the same administrator, with the batch_id ',
  );
}

function errorBody(body: string): ApiErrorBody['error'] {
  return (JSON.parse(body) as ApiErrorBody).error;
}

describe('mass email', () => {
  let harness: TestApp;
  let founder: TestSession;
  let clientA: TestSession;
  let clientB: TestSession;
  let provider: TestSession;

  before(async () => {
    // This suite starts more campaigns from one administrator than the default
    // daily budget allows; the budget has its own suite below.
    harness = await buildTestApp({ env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '20' } });
    founder = await harness.registerUser({ email: 'founder@example.test' });
    clientA = await harness.registerUser({ email: 'client-a@example.test', role: 'client' });
    clientB = await harness.registerUser({ email: 'client-b@example.test', role: 'client' });
    provider = await harness.registerUser({ email: 'provider@example.test', role: 'provider' });
  });

  after(async () => {
    await harness.close();
  });

  async function outboxTo(email: string): Promise<number> {
    return (await harness.outbox()).filter((row) => row.to_email === email).length;
  }

  it('enqueues one row per recipient of a filtered audience', async () => {
    const response = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Scheduled maintenance',
        body_html: '<p>The gateway restarts at <b>02:00 UTC</b>.</p>',
        body_text: 'The gateway restarts at 02:00 UTC.',
        audience: { scope: 'filtered', roles: ['client'] },
      },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json<MassEmailResponse>();
    assert.equal(body.enqueued, 2);
    assert.equal(body.recipients, 2);
    // No `idempotency_key` was supplied, so the server generated the batch id
    // and echoes it: without that, a retry after a lost response would mint a
    // new one and mail everybody twice.
    assert.ok(body.batch_id.length > 0);

    assert.equal(await outboxTo('client-a@example.test'), 1);
    assert.equal(await outboxTo('client-b@example.test'), 1);
    assert.equal(await outboxTo('provider@example.test'), 0);
    assert.equal(await outboxTo('founder@example.test'), 0);

    const row = (await harness.outbox()).find((r) => r.to_email === 'client-a@example.test');
    assert.equal(row?.priority, OUTBOX_PRIORITY.low);
    assert.equal(row?.subject, 'Scheduled maintenance');
    assert.ok(row?.body_html.includes('<b>02:00 UTC</b>'), 'admin html is not escaped');
    assert.equal(
      row?.idempotency_key,
      `mass:${founder.user.id}:${body.batch_id}:${clientA.user.id}`,
      'the echoed batch id is the one the outbox rows were keyed with',
    );
  });

  it('is idempotent when the same key is replayed', async () => {
    const payload = {
      subject: 'Please re-read the terms',
      body_html: '<p>Updated terms.</p>',
      body_text: 'Updated terms.',
      audience: { scope: 'filtered', roles: ['client'] },
      idempotency_key: 'campaign-2026-08',
    };

    const first = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload,
    });
    assert.deepEqual(first.json<MassEmailResponse>(), {
      enqueued: 2,
      recipients: 2,
      batch_id: 'campaign-2026-08',
    });

    const replay = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload,
    });
    assert.deepEqual(
      replay.json<MassEmailResponse>(),
      { enqueued: 0, recipients: 2, batch_id: 'campaign-2026-08' },
      'a replay matches the audience but queues nothing',
    );

    const rows = (await harness.outbox()).filter((row) =>
      row.idempotency_key?.startsWith(`mass:${founder.user.id}:campaign-2026-08:`),
    );
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.to_email === 'client-b@example.test').length, 1);
  });

  it('honours the all and explicit audiences', async () => {
    const all = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Everyone',
        body_text: 'Hello everyone',
        audience: { scope: 'all' },
      },
    });
    assert.equal(all.json<MassEmailResponse>().recipients, 4);

    const explicit = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Just you',
        body_text: 'Hello provider',
        audience: { scope: 'explicit', user_ids: [provider.user.id] },
      },
    });
    const explicitBody = explicit.json<MassEmailResponse>();
    assert.equal(explicitBody.enqueued, 1);
    assert.equal(explicitBody.recipients, 1);

    const empty = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Nobody',
        body_text: 'Hello nobody',
        audience: { scope: 'explicit', user_ids: [] },
      },
    });
    assert.equal(empty.statusCode, 400);
  });

  it('leaves disabled accounts out of the all audience', async () => {
    await harness.store.users.update(clientB.user.id, { status: 'disabled' });
    const response = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: { subject: 'After', body_text: 'After', audience: { scope: 'all' } },
    });
    assert.equal(response.json<MassEmailResponse>().recipients, 3);
    await harness.store.users.update(clientB.user.id, { status: 'active' });
  });

  it('refuses a non-admin sender and audits every send', async () => {
    const denied = await harness.authed(clientA, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: { subject: 'Spam', body_text: 'Spam', audience: { scope: 'all' } },
    });
    assert.equal(denied.statusCode, 403);

    // One `admin.mass_email` row per campaign — the replay of
    // `campaign-2026-08` is the same campaign and is not recorded or charged
    // again — and one `admin.mass_email_complete` row per attempt.
    const audit = await harness.store.auditLogs.list({ action: 'admin.mass_email' });
    assert.equal(audit.total, 5);
    const details = audit.items[0]?.details as { recipients?: number; audience_scope?: string };
    assert.ok(typeof details.recipients === 'number');
    assert.ok(typeof details.audience_scope === 'string');
    const outcomes = await harness.store.auditLogs.list({ action: 'admin.mass_email_complete' });
    assert.equal(outcomes.total, 6);
  });

  it('delivers the queued campaign on the next worker tick', async () => {
    const pending = (await harness.outbox()).filter((row) => row.status === 'pending').length;
    assert.ok(pending > 0);

    const result = await harness.tick();
    assert.equal(result.claimed, pending);
    assert.equal(result.sent, pending);
    assert.equal(harness.mailbox.sent.length, pending);
    assert.equal((await harness.outbox()).filter((row) => row.status === 'pending').length, 0);
  });

  it('delivers campaigns with 300-character subjects once despite lost responses', async () => {
    const subject = 'S'.repeat(300);
    const campaigns = [
      { id: '0123456789abcdef0123456789abcdef', body: 'First announcement' },
      { id: 'fedcba9876543210fedcba9876543210', body: 'Second announcement' },
    ];
    const sentBefore = harness.mailbox.sent.length;

    for (const campaign of campaigns) {
      const request = {
        method: 'POST' as const,
        url: '/api/admin/mass-email',
        payload: {
          subject,
          body_text: campaign.body,
          body_html: `<p>${campaign.body}</p>`,
          audience: { scope: 'filtered', roles: ['client'] },
          idempotency_key: campaign.id,
        },
      };
      // The server handles the request, but the client loses its response.
      await harness.authed(founder, request);
      const retry = await harness.authed(founder, request);
      assert.equal(retry.statusCode, 200);
      assert.deepEqual(retry.json<MassEmailResponse>(), {
        enqueued: 0,
        recipients: 2,
        batch_id: campaign.id,
      });

      const rows = (await harness.outbox()).filter((row) =>
        row.idempotency_key?.startsWith(`mass:${founder.user.id}:${campaign.id}:`),
      );
      assert.equal(rows.length, 2);
      for (const client of [clientA, clientB]) {
        const recipientRows = rows.filter((row) => row.to_email === client.user.email);
        assert.equal(recipientRows.length, 1);
        assert.equal(recipientRows[0]?.subject, subject);
        assert.ok(recipientRows[0]?.body_text.includes(campaign.body));
      }
    }

    const result = await harness.tick();
    assert.equal(result.sent, 4);
    assert.equal(harness.mailbox.sent.length - sentBefore, 4);
    assert.equal((await harness.tick()).sent, 0);
  });

  it('scopes a campaign key to its administrator', async () => {
    // A second administrator reusing the same caller key with different
    // content runs their own campaign: no digest aliasing, no outbox
    // collision on overlapping recipients, and each is charged separately.
    const second = await harness.registerUser({ email: 'second-admin@example.test' });
    await harness.store.users.update(second.user.id, { role: 'super_admin' });
    const audience = { scope: 'filtered', roles: ['client'] } as const;
    const first = await harness.authed(founder, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Founder campaign',
        body_html: '<p>From the founder.</p>',
        body_text: 'From the founder.',
        audience,
        idempotency_key: 'shared-campaign-key',
      },
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json<MassEmailResponse>(), {
      enqueued: 2,
      recipients: 2,
      batch_id: 'shared-campaign-key',
    });

    const other = await harness.authed(second, {
      method: 'POST',
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Second admin campaign',
        body_html: '<p>From the second admin.</p>',
        body_text: 'From the second admin.',
        audience,
        idempotency_key: 'shared-campaign-key',
      },
    });
    assert.equal(other.statusCode, 200, other.body);
    assert.deepEqual(other.json<MassEmailResponse>(), {
      enqueued: 2,
      recipients: 2,
      batch_id: 'shared-campaign-key',
    });

    const rows = (await harness.outbox()).filter((row) =>
      row.idempotency_key?.includes(':shared-campaign-key:'),
    );
    assert.equal(rows.length, 4, 'each administrator queued their own rows');
    assert.equal(rows.filter((row) => row.subject === 'Founder campaign').length, 2);
    assert.equal(rows.filter((row) => row.subject === 'Second admin campaign').length, 2);
  });
});

/**
 * The audience ceiling — `NEXUS_MAX_MASS_EMAIL_RECIPIENTS`.
 *
 * The fan-out became one transaction, which is what makes a failed campaign
 * queue nothing; it also means the audience is what that transaction has to
 * hold, and — because every adapter drains transaction bodies through a queue
 * per store object — what the whole instance stops writing for while the
 * inserts run. On MongoDB the 16 MB per-transaction cap turns it into an
 * outright failure at a few hundred recipients with a large body. The broadcast
 * path got a ceiling for exactly this; this is the same ceiling for the same
 * reason, and it refuses before a single row is written.
 */
describe('mass email recipient ceiling', () => {
  it('refuses an audience past the ceiling and queues nothing', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_RECIPIENTS: '2' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'ceiling-admin@example.test' });
      for (const index of [1, 2, 3]) {
        await harness.registerUser({
          email: `ceiling-client-${index}@example.test`,
          role: 'client',
        });
      }
      // The narrower send below must match real accounts: an audience that
      // resolves to nobody is refused before the ceiling is even consulted.
      await harness.registerUser({
        email: 'ceiling-provider@example.test',
        role: 'provider',
      });
      const outboxBefore = (await harness.outbox()).length;
      const auditBefore = (await harness.auditRows('admin.mass_email')).length;

      const campaign = {
        subject: 'Too many',
        body_html: '<p>Three recipients against a ceiling of two.</p>',
        body_text: 'Three recipients against a ceiling of two.',
      };
      const refused = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: { ...campaign, audience: { scope: 'filtered', roles: ['client'] } },
      });

      assert.equal(refused.statusCode, 429, refused.body);
      const failure = errorBody(refused.body);
      assert.equal(failure.code, 'QUOTA_EXCEEDED');
      assert.deepEqual(failure.details, {
        limit: 2,
        recipients: 3,
        setting: 'NEXUS_MAX_MASS_EMAIL_RECIPIENTS',
      });
      assert.ok(failure.message.includes('3'), 'the message names the audience size');
      assert.ok(failure.message.includes('2'), 'and the limit');
      assert.equal((await harness.outbox()).length, outboxBefore);
      assert.equal((await harness.auditRows('admin.mass_email')).length, auditBefore);

      // A narrower audience still goes out, which is why the refusal names the
      // size it refused.
      const allowed = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          ...campaign,
          subject: 'Few enough',
          audience: { scope: 'filtered', roles: ['provider'] },
        },
      });
      assert.equal(allowed.statusCode, 200, allowed.body);
    } finally {
      await harness.close();
    }
  });

  it('treats 0 as no ceiling', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_RECIPIENTS: '0' },
      deps: { startOutboxWorker: false },
    });
    try {
      assert.equal(harness.config.maxMassEmailRecipients, 0);
      const admin = await harness.registerUser({ email: 'uncapped-admin@example.test' });
      for (const index of [1, 2, 3]) {
        await harness.registerUser({
          email: `uncapped-client-${index}@example.test`,
          role: 'client',
        });
      }
      const response = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Everybody',
          body_html: '<p>No ceiling at all.</p>',
          body_text: 'No ceiling at all.',
          audience: { scope: 'all' },
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<MassEmailResponse>().enqueued, 4);
    } finally {
      await harness.close();
    }
  });
});

/**
 * Contention is a `409`, not a `500`.
 *
 * The pooled adapters re-run a transaction body the engine rolled back for
 * contention and, when the retry budget runs out, raise `NexusError('CONFLICT')`
 * rather than a driver error. The campaign is still queueable and the caller
 * should simply retry it — a different instruction from "this send is broken" —
 * so the `catch` around the fan-out has to let that code through instead of
 * rewriting every failure as `OUTBOX_FAILURE`.
 */
describe('a mass-email campaign that loses to contention', () => {
  it('answers 409 CONFLICT and still carries the batch id', async (t) => {
    const harness = await buildTestApp({ deps: { startOutboxWorker: false } });
    try {
      const admin = await harness.registerUser({ email: 'contended-admin@example.test' });
      await harness.registerUser({ email: 'contended-client@example.test', role: 'client' });
      const outboxBefore = (await harness.outbox()).length;

      const campaign = {
        subject: 'Contended',
        body_html: '<p>Lost to contention.</p>',
        body_text: 'Lost to contention.',
        audience: { scope: 'all' as const },
        idempotency_key: 'contended-campaign',
      };
      // What an adapter raises once contention outlives its retry budget.
      const contention = transactionContentionError('postgres', 5, new Error('40001'));
      const mocked = t.mock.method(harness.store, 'transaction', <T>(): Promise<T> =>
        Promise.reject(contention),
      );
      const refused = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: campaign,
      });
      mocked.mock.restore();

      assert.equal(refused.statusCode, 409, refused.body);
      const failure = errorBody(refused.body);
      assert.equal(failure.code, 'CONFLICT', 'not rewritten as OUTBOX_FAILURE');
      assert.match(failure.message, confirmedQueued(0, 2));
      assert.doesNotMatch(
        failure.message,
        NOTHING_QUEUED,
        'the adapter speaks for one transaction',
      );
      assert.deepEqual(failure.details, {
        reason: 'transaction_contention',
        driver: 'postgres',
        attempts: 5,
        batch_id: 'contended-campaign',
      });
      assert.equal((await harness.outbox()).length, outboxBefore, 'nothing was queued');

      // And the retry with that key goes through, which is the point of
      // answering `CONFLICT` rather than `OUTBOX_FAILURE`.
      const retry = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: campaign,
      });
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json<MassEmailResponse>().batch_id, 'contended-campaign');
      assert.equal(retry.json<MassEmailResponse>().enqueued, 2);
    } finally {
      await harness.close();
    }
  });
});

/**
 * The aggregate ceiling — `NEXUS_MAX_MASS_EMAIL_BYTES` (GHSA-rqrj-7g3f-c6ww).
 *
 * The recipient ceiling and the two 100 000-character body limits are each
 * reasonable alone; their product — a full rendered copy per recipient — is
 * what the outbox has to store and drain ahead of every later verification and
 * password-reset message. This bounds the product, before anything is written.
 */
describe('mass email aggregate size ceiling', () => {
  it('refuses a campaign whose rendered size times its audience is too large', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_BYTES: '4000' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'bytes-admin@example.test' });
      for (const index of [1, 2, 3]) {
        await harness.registerUser({ email: `bytes-client-${index}@example.test`, role: 'client' });
      }
      const outboxBefore = (await harness.outbox()).length;
      const auditBefore = (await harness.auditRows('admin.mass_email')).length;

      // About 2 KB per message: under the limit for one recipient, over it
      // for three.
      const large = 'x'.repeat(1_000);
      const refused = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Large',
          body_html: `<p>${large}</p>`,
          body_text: large,
          audience: { scope: 'filtered', roles: ['client'] },
        },
      });
      assert.equal(refused.statusCode, 429, refused.body);
      const failure = errorBody(refused.body);
      assert.equal(failure.code, 'QUOTA_EXCEEDED');
      const details = failure.details as {
        limit: number;
        bytes: number;
        message_bytes: number;
        recipients: number;
        setting: string;
      };
      assert.equal(details.limit, 4000);
      assert.equal(details.recipients, 3);
      assert.equal(details.setting, 'NEXUS_MAX_MASS_EMAIL_BYTES');
      assert.ok(details.message_bytes > 2_000, 'both bodies count');
      assert.equal(details.bytes, details.message_bytes * 3);
      assert.ok(details.bytes > details.limit);
      assert.equal((await harness.outbox()).length, outboxBefore, 'nothing was queued');
      assert.equal(
        (await harness.auditRows('admin.mass_email')).length,
        auditBefore,
        'and nothing was recorded or charged',
      );

      // The same message to one recipient fits.
      const allowed = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Large',
          body_html: `<p>${large}</p>`,
          body_text: large,
          audience: { scope: 'filtered', roles: ['super_admin'] },
        },
      });
      assert.equal(allowed.statusCode, 200, allowed.body);
      assert.equal(allowed.json<MassEmailResponse>().enqueued, 1);
    } finally {
      await harness.close();
    }
  });

  it('treats 0 as no ceiling and ships the documented defaults', async () => {
    const defaults = await buildTestApp({ deps: { startOutboxWorker: false } });
    try {
      assert.equal(defaults.config.maxMassEmailBytes, DEFAULT_MAX_MASS_EMAIL_BYTES);
      assert.equal(DEFAULT_MAX_MASS_EMAIL_BYTES, 64 * 1024 * 1024);
      assert.equal(defaults.config.maxMassEmailsPerDay, DEFAULT_MAX_MASS_EMAILS_PER_DAY);
      // Kept low to bound campaign storage; security mail has had claim priority since #500.
      assert.equal(DEFAULT_MAX_MASS_EMAILS_PER_DAY, 5);
    } finally {
      await defaults.close();
    }

    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_BYTES: '0' },
      deps: { startOutboxWorker: false },
    });
    try {
      assert.equal(harness.config.maxMassEmailBytes, 0);
      const admin = await harness.registerUser({ email: 'unsized-admin@example.test' });
      await harness.registerUser({ email: 'unsized-client@example.test', role: 'client' });
      const large = 'y'.repeat(100_000);
      const response = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: { subject: 'Big', body_html: large, body_text: large, audience: { scope: 'all' } },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<MassEmailResponse>().enqueued, 2);
    } finally {
      await harness.close();
    }
  });
});

/**
 * The per-message size is an upper bound, not a sample.
 *
 * `body_html` HTML-escapes the recipient variables, so a display name of `"`
 * characters takes six times its raw size there, while the subject and text
 * take every name verbatim; and an overridden template may repeat either
 * variable any number of times. Sizing the campaign from the longest *raw*
 * name under-counted exactly that recipient's copy, and with it the aggregate
 * ceiling and the chunk size.
 */
describe('mass email per-message size estimate', () => {
  /** Bytes of one queued row's rendered content, as the estimate counts them. */
  function rowBytes(row: { subject: string; body_html: string; body_text: string }): number {
    return (
      Buffer.byteLength(row.subject, 'utf8') +
      Buffer.byteLength(row.body_html, 'utf8') +
      Buffer.byteLength(row.body_text, 'utf8')
    );
  }

  it('bounds every copy, HTML escaping and template repetition included', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_BYTES: '60000' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'escape-admin@example.test' });
      const quoted = await harness.registerUser({ email: 'escape-quoted@example.test' });
      const plain = await harness.registerUser({ email: 'escape-plain@example.test' });
      // 150 raw bytes that escape to 900, and 200 raw bytes that escape to 200:
      // the longest raw name is not the largest HTML copy.
      await harness.store.users.update(quoted.user.id, { display_name: '"'.repeat(150) });
      await harness.store.users.update(plain.user.id, { display_name: 'a'.repeat(200) });
      const template = await harness.authed(admin, {
        method: 'PUT',
        url: '/api/admin/email-templates/mass',
        payload: {
          subject: '{{subject}}',
          body_html: `${'<p>{{recipient_name}}</p>'.repeat(50)}{{body_html}}`,
          body_text: `${'{{recipient_name}} '.repeat(50)}{{body_text}}`,
        },
      });
      assert.equal(template.statusCode, 200, template.body);

      const campaign = (userIds: string[]) => ({
        method: 'POST' as const,
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Escaped',
          body_html: '<p>Hello</p>',
          body_text: 'Hello',
          audience: { scope: 'explicit', user_ids: userIds },
        },
      });

      // Both together: about 45 KB of HTML for the quoted name and 10 KB of
      // text for the plain one, per copy. Sized from the plain name alone it
      // was about 20 KB a copy, and the pair fit under 60 000.
      const refused = await harness.authed(admin, campaign([quoted.user.id, plain.user.id]));
      assert.equal(refused.statusCode, 429, refused.body);
      const details = errorBody(refused.body).details as { message_bytes: number; bytes: number };
      assert.ok(details.message_bytes > 50_000, `escaping counted: ${details.message_bytes}`);
      assert.equal(details.bytes, details.message_bytes * 2);

      // Each alone fits, and what each actually queued is within the bound
      // the pair was refused on.
      for (const recipient of [quoted, plain]) {
        const sent = await harness.authed(admin, campaign([recipient.user.id]));
        assert.equal(sent.statusCode, 200, sent.body);
        const rows = (await harness.outbox()).filter(
          (row) =>
            row.to_email === recipient.user.email && row.idempotency_key?.startsWith('mass:'),
        );
        assert.equal(rows.length, 1);
        const row = rows[0];
        assert.ok(row);
        assert.ok(
          rowBytes(row) <= details.message_bytes,
          `${recipient.user.email} queued ${rowBytes(row)} bytes, over the ` +
            `${details.message_bytes} estimated`,
        );
      }
    } finally {
      await harness.close();
    }
  });

  it('refuses a message too large for a fan-out transaction of its own', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAIL_BYTES: '0' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'oversize-admin@example.test' });
      const template = await harness.authed(admin, {
        method: 'PUT',
        url: '/api/admin/email-templates/mass',
        payload: {
          subject: '{{subject}}',
          body_html: '{{body_html}}'.repeat(50),
          body_text: '{{body_text}}',
        },
      });
      assert.equal(template.statusCode, 200, template.body);
      const outboxBefore = (await harness.outbox()).length;
      const auditBefore = (await harness.auditRows('admin.mass_email')).length;

      // 100 000 characters, repeated 50 times by the template: about 5 MB in
      // one copy, past the 4 MiB a chunk transaction holds, with no aggregate
      // ceiling to stop it first.
      const refused = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Oversized',
          body_html: 'z'.repeat(100_000),
          body_text: 'Oversized',
          audience: { scope: 'all' },
        },
      });
      assert.equal(refused.statusCode, 400, refused.body);
      assert.equal(errorBody(refused.body).code, 'VALIDATION_FAILED');
      assert.equal((await harness.outbox()).length, outboxBefore, 'nothing was queued');
      assert.equal((await harness.auditRows('admin.mass_email')).length, auditBefore);
    } finally {
      await harness.close();
    }
  });
});

/**
 * The campaign budget — `NEXUS_MAX_MASS_EMAILS_PER_DAY`.
 *
 * The per-campaign ceilings bound one campaign; this bounds a loop of them.
 * It counts the administrator's own `admin.mass_email` rows, one per campaign,
 * written before anything is queued — so a retry of the same campaign is free
 * and a refused one costs nothing.
 */
describe('mass email daily campaign budget', () => {
  it('refuses a campaign past the daily count but not a retry of a started one', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '2' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'budget-admin@example.test' });
      const other = await harness.registerUser({ email: 'budget-other@example.test' });
      await harness.registerUser({ email: 'budget-client@example.test', role: 'client' });
      const promoted = await harness.authed(admin, {
        method: 'PATCH',
        url: `/api/users/${other.user.id}`,
        payload: { role: 'admin' },
      });
      assert.equal(promoted.statusCode, 200, promoted.body);
      const otherAdmin = await harness.loginUser('budget-other@example.test');

      const send = (session: TestSession, key: string) =>
        harness.authed(session, {
          method: 'POST',
          url: '/api/admin/mass-email',
          payload: {
            subject: `Campaign ${key}`,
            body_text: 'Hello',
            audience: { scope: 'filtered', roles: ['client'] },
            idempotency_key: key,
          },
        });

      assert.equal((await send(admin, 'budget-one')).statusCode, 200);
      assert.equal((await send(admin, 'budget-two')).statusCode, 200);
      // A retry of a campaign already started is the same campaign.
      const retry = await send(admin, 'budget-two');
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json<MassEmailResponse>().enqueued, 0);

      const outboxBefore = (await harness.outbox()).length;
      const auditBefore = (await harness.auditRows('admin.mass_email')).length;
      const refused = await send(admin, 'budget-three');
      assert.equal(refused.statusCode, 429, refused.body);
      const failure = errorBody(refused.body);
      assert.equal(failure.code, 'QUOTA_EXCEEDED');
      assert.deepEqual(failure.details, {
        limit: 2,
        used: 2,
        recipients: 1,
        window: '24h',
        setting: 'NEXUS_MAX_MASS_EMAILS_PER_DAY',
      });
      assert.equal((await harness.outbox()).length, outboxBefore, 'nothing was queued');
      assert.equal(
        (await harness.auditRows('admin.mass_email')).length,
        auditBefore,
        'a refused campaign writes no row of its own',
      );

      // The budget is per administrator.
      const theirs = await send(otherAdmin, 'budget-other-one');
      assert.equal(theirs.statusCode, 200, theirs.body);
    } finally {
      await harness.close();
    }
  });

  it('refuses a reused key with other content or audience, and charges nothing', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '2' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'reuse-admin@example.test' });
      const first = await harness.registerUser({ email: 'reuse-first@example.test' });
      const second = await harness.registerUser({ email: 'reuse-second@example.test' });
      const campaign = {
        subject: 'Campaign A',
        body_html: '<p>Hello</p>',
        body_text: 'Hello',
        audience: { scope: 'explicit', user_ids: [first.user.id] },
        idempotency_key: 'reused-key',
      };
      const send = (payload: Record<string, unknown>) =>
        harness.authed(admin, { method: 'POST', url: '/api/admin/mass-email', payload });

      const sent = await send(campaign);
      assert.equal(sent.statusCode, 200, sent.body);
      assert.equal(sent.json<MassEmailResponse>().enqueued, 1);

      const outboxBefore = (await harness.outbox()).length;
      const auditBefore = (await harness.auditRows('admin.mass_email')).length;
      // The bypass: the same key with a new message, or a new audience, used to
      // be an uncharged campaign of its own.
      for (const variant of [
        { ...campaign, subject: 'Campaign B' },
        { ...campaign, body_html: '<p>Something else</p>' },
        { ...campaign, body_text: 'Something else' },
        { ...campaign, audience: { scope: 'explicit', user_ids: [second.user.id] } },
        { ...campaign, audience: { scope: 'all' } },
      ]) {
        const refused = await send(variant);
        assert.equal(refused.statusCode, 409, refused.body);
        const failure = errorBody(refused.body);
        assert.equal(failure.code, 'CONFLICT');
        assert.deepEqual(failure.details, {
          batch_id: 'reused-key',
          reason: 'idempotency_key_reused',
        });
      }
      assert.equal((await harness.outbox()).length, outboxBefore, 'nothing was queued');
      assert.equal(
        (await harness.auditRows('admin.mass_email')).length,
        auditBefore,
        'and nothing was recorded or charged',
      );
      assert.equal(
        (await harness.outbox()).filter((row) => row.to_email === second.user.email).length,
        0,
      );

      // A genuine retry still is one, however its audience is spelled.
      const retry = await send({
        ...campaign,
        audience: { scope: 'explicit', user_ids: [first.user.id, first.user.id] },
      });
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json<MassEmailResponse>().enqueued, 0);

      // The refusals spent no slot: the second of two still goes through.
      const next = await send({ ...campaign, subject: 'Campaign C', idempotency_key: 'next-key' });
      assert.equal(next.statusCode, 200, next.body);
    } finally {
      await harness.close();
    }
  });

  it('refuses an audience that resolves to nobody without charging it', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '1' },
      deps: { startOutboxWorker: false },
    });
    try {
      const admin = await harness.registerUser({ email: 'nobody-admin@example.test' });
      await harness.registerUser({ email: 'nobody-client@example.test', role: 'client' });
      const send = (roles: string[]) =>
        harness.authed(admin, {
          method: 'POST',
          url: '/api/admin/mass-email',
          payload: {
            subject: 'Providers only',
            body_text: 'Hello',
            audience: { scope: 'filtered', roles },
          },
        });

      const refused = await send(['provider']);
      assert.equal(refused.statusCode, 400, refused.body);
      assert.equal(errorBody(refused.body).code, 'VALIDATION_FAILED');
      assert.equal((await harness.auditRows('admin.mass_email')).length, 0);

      // The one slot is still there.
      const sent = await send(['client']);
      assert.equal(sent.statusCode, 200, sent.body);
      assert.equal(sent.json<MassEmailResponse>().enqueued, 1);
    } finally {
      await harness.close();
    }
  });

  it('treats 0 as no budget', async () => {
    const harness = await buildTestApp({
      env: { NEXUS_MAX_MASS_EMAILS_PER_DAY: '0' },
      deps: { startOutboxWorker: false },
    });
    try {
      assert.equal(harness.config.maxMassEmailsPerDay, 0);
      const admin = await harness.registerUser({ email: 'unbudgeted-admin@example.test' });
      for (const subject of ['One', 'Two', 'Three']) {
        const response = await harness.authed(admin, {
          method: 'POST',
          url: '/api/admin/mass-email',
          payload: { subject, body_text: subject, audience: { scope: 'all' } },
        });
        assert.equal(response.statusCode, 200, response.body);
      }
    } finally {
      await harness.close();
    }
  });
});

/**
 * Chunked fan-out. One transaction per campaign held every other write on the
 * instance — the password-reset and verification enqueues included — for as
 * long as the whole audience took to insert; now each transaction holds at
 * most a chunk, and other writers get their turn between chunks.
 */
describe('mass email chunked fan-out', () => {
  it('queues a campaign in transactions of at most one chunk each', async (t) => {
    const harness = await buildTestApp({
      deps: { startOutboxWorker: false, massEmailChunkRecipients: 2 },
    });
    try {
      const admin = await harness.registerUser({ email: 'chunk-admin@example.test' });
      for (const index of [1, 2, 3, 4]) {
        await harness.registerUser({ email: `chunk-client-${index}@example.test`, role: 'client' });
      }
      const recipients = await harness.store.users.listRecipients({ status: 'active' });
      interface TransactionObservation {
        emails: string[];
        fences: { id: string; email: string }[];
        committed: boolean;
      }
      const context = new AsyncLocalStorage<TransactionObservation>();
      const observations: TransactionObservation[] = [];
      const events: string[] = [];
      const transact = harness.store.transaction.bind(harness.store);
      // Register the continuation outside the store's transaction context too:
      // clearing only this test's AsyncLocalStorage would still join SQLite's
      // active transaction and falsely call that an independent writer.
      let startIndependent!: () => void;
      let writerStarted = false;
      const independent = new Promise<void>((resolve) => {
        startIndependent = resolve;
      }).then(() =>
        transact(async (tx) => {
          await tx.settings.set('chunk-writer', 'ran');
          events.push('independent-writer');
        }),
      );
      const transactions = t.mock.method(
        harness.store,
        'transaction',
        async <T>(
          body: (tx: NexusStore) => Promise<T>,
          options?: TransactionOptions,
        ): Promise<T> => {
          // Nested recipient fencing joins the current transaction. Observe
          // committed outer bodies, rather than counting wrapper invocations.
          if (context.getStore()) return transact(body, options);
          const observation: TransactionObservation = { emails: [], fences: [], committed: false };
          observations.push(observation);
          const result = await transact((tx) => context.run(observation, () => body(tx)), options);
          observation.committed = true;
          return result;
        },
      );
      const enqueue = harness.store.emailOutbox.enqueue.bind(harness.store.emailOutbox);
      const observeEnqueue: typeof enqueue = async (input) => {
        const transaction = context.getStore();
        assert.ok(transaction, 'fan-out inserts belong to a transaction');
        transaction.emails.push(input.to_email);
        events.push(`enqueue:${input.to_email}`);
        const started = await harness.store.auditLogs.count({
          action: 'admin.mass_email',
          target_id: 'chunked-five',
        });
        assert.equal(started, 1, 'the campaign was charged before its first recipient');
        if (!writerStarted) {
          // Queue a writer from an unrelated context while the first chunk is
          // open. It must get its turn before the next fan-out transaction.
          writerStarted = true;
          startIndependent();
        }
        return enqueue(input);
      };
      const enqueues = t.mock.method(harness.store.emailOutbox, 'enqueue', observeEnqueue);
      const lockRecipient = harness.store.users.lockEmailRecipient.bind(harness.store.users);
      const observeFence: typeof lockRecipient = async (id, email) => {
        const transaction = context.getStore();
        assert.ok(transaction, 'the recipient fence shares the insert transaction');
        transaction.fences.push({ id, email });
        return lockRecipient(id, email);
      };
      const fences = t.mock.method(harness.store.users, 'lockEmailRecipient', observeFence);
      const response = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/mass-email',
        payload: {
          subject: 'Chunked',
          body_text: 'Five recipients, two per transaction',
          audience: { scope: 'all' },
          idempotency_key: 'chunked-five',
        },
      });
      startIndependent();
      await independent;
      fences.mock.restore();
      enqueues.mock.restore();
      transactions.mock.restore();
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json<MassEmailResponse>(), {
        enqueued: 5,
        recipients: 5,
        batch_id: 'chunked-five',
      });
      const fanOut = observations.filter((transaction) => transaction.emails.length > 0);
      assert.ok(fanOut.length > 1, 'the audience spans several committed transactions');
      for (const transaction of fanOut) {
        assert.equal(transaction.committed, true);
        assert.ok(transaction.emails.length <= 2, 'one transaction never exceeds one chunk');
        assert.deepEqual(
          transaction.fences.map((fence) => fence.email),
          transaction.emails,
          'each recipient gets its own address fence inside the chunk',
        );
      }
      const byId = (a: { id: string }, b: { id: string }): number => a.id.localeCompare(b.id);
      const observedRecipients = fanOut.flatMap((transaction) => transaction.fences);
      assert.deepEqual(
        observedRecipients.sort(byId),
        recipients.map(({ id, email }) => ({ id, email })).sort(byId),
      );
      const turn = events.indexOf('independent-writer');
      assert.ok(turn > 0, 'another writer ran after fan-out began');
      assert.ok(turn < events.length - 1, 'another writer ran before fan-out finished');
      const outcome = (await harness.auditRows('admin.mass_email_complete'))[0];
      assert.equal(outcome?.details.chunks, fanOut.length);
      assert.equal(outcome?.details.enqueued, 5);
    } finally {
      await harness.close();
    }
  });

  /** Five recipients, two per transaction, and a campaign that names no key of its own. */
  async function partialCampaign() {
    const harness = await buildTestApp({
      deps: { startOutboxWorker: false, massEmailChunkRecipients: 2 },
    });
    const admin = await harness.registerUser({ email: 'partial-admin@example.test' });
    for (const index of [1, 2, 3, 4]) {
      await harness.registerUser({ email: `partial-client-${index}@example.test`, role: 'client' });
    }
    return {
      harness,
      send: (idempotency_key?: string) =>
        harness.authed(admin, {
          method: 'POST',
          url: '/api/admin/mass-email',
          payload: {
            subject: 'Partial',
            body_text: 'Five recipients, two per transaction',
            audience: { scope: 'all' },
            ...(idempotency_key === undefined ? {} : { idempotency_key }),
          },
        }),
      queued: async (): Promise<string[]> =>
        (await harness.outbox())
          .filter((row) => row.idempotency_key?.startsWith('mass:'))
          .map((row) => row.to_email),
    };
  }

  /** The retry a failure's message asks for queues the rest, once each, for one charge. */
  async function assertRetryCompletes(
    { harness, send, queued }: Awaited<ReturnType<typeof partialCampaign>>,
    batchId: string,
    missing: number,
  ): Promise<void> {
    const retry = await send(batchId);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json<MassEmailResponse>().enqueued, missing);
    const everyone = await queued();
    assert.equal(everyone.length, 5);
    assert.equal(new Set(everyone).size, 5);
    assert.equal((await harness.auditRows('admin.mass_email')).length, 1);
  }

  it('says what each failed attempt queued, not what the campaign did', async (t) => {
    const campaign = await partialCampaign();
    const { harness, send, queued } = campaign;
    try {
      // The first chunk commits. The second loses to contention, now and again
      // on the first retry, which therefore queues nothing new.
      const { emailOutbox } = harness.store;
      const enqueue = emailOutbox.enqueue.bind(emailOutbox);
      const failures = [
        transactionContentionError('postgres', 5, new Error('40001')),
        transactionContentionError('mongodb', 5, new Error('unknown'), {
          commitOutcome: 'unknown',
        }),
      ];
      let batchId: string | undefined;
      for (const [attempt, failure] of failures.entries()) {
        let inserts = 0;
        const mocked = t.mock.method(
          emailOutbox,
          'enqueue',
          async (...args: Parameters<typeof enqueue>) => {
            inserts += 1;
            if (inserts > 2) throw failure;
            return enqueue(...args);
          },
        );
        const refused = await send(batchId);
        mocked.mock.restore();

        const enqueued = attempt === 0 ? 2 : 0;
        assert.equal(refused.statusCode, 409, refused.body);
        const { code, message, details } = errorBody(refused.body);
        assert.equal(code, 'CONFLICT');
        assert.match(message, confirmedQueued(enqueued, 5));
        assert.doesNotMatch(message, NOTHING_QUEUED);
        // The request named no key, so only the failure can say which to retry.
        const { batch_id: named } = details as { batch_id: string };
        assert.ok(named);
        batchId ??= named;
        assert.deepEqual(details, {
          ...(failure.details as Record<string, unknown>),
          batch_id: batchId,
          enqueued,
        });
        assert.equal((await queued()).length, 2);
      }
      const outcomes = await harness.auditRows('admin.mass_email_complete');
      assert.deepEqual(outcomes.map((row) => row.details.enqueued).sort(), [0, 2]);
      assert.ok(outcomes.every((row) => row.details.failed === true));

      assert.ok(batchId);
      await assertRetryCompletes(campaign, batchId, 3);
    } finally {
      await harness.close();
    }
  });

  it('does not deny a chunk whose commit was never acknowledged', async (t) => {
    const campaign = await partialCampaign();
    const { harness, send, queued } = campaign;
    try {
      // PostgreSQL and MySQL report a connection lost during COMMIT as an
      // ordinary error, though the first chunk is durable.
      const { emailOutbox } = harness.store;
      const enqueue = emailOutbox.enqueue.bind(emailOutbox);
      let inserted = false;
      t.mock.method(emailOutbox, 'enqueue', async (...args: Parameters<typeof enqueue>) => {
        inserted = true;
        return enqueue(...args);
      });
      const transact = harness.store.transaction.bind(harness.store);
      let depth = 0;
      t.mock.method(
        harness.store,
        'transaction',
        async <T>(...args: Parameters<typeof transact<T>>): Promise<T> => {
          depth += 1;
          const value = await transact(...args).finally(() => {
            depth -= 1;
          });
          if (depth > 0 || !inserted) return value;
          t.mock.restoreAll();
          throw new Error('Connection terminated unexpectedly');
        },
      );

      const refused = await send();
      assert.equal(refused.statusCode, 500, refused.body);
      const { code, message, details } = errorBody(refused.body);
      assert.equal(code, 'OUTBOX_FAILURE');
      assert.match(message, confirmedQueued(0, 5));
      assert.doesNotMatch(message, NOTHING_QUEUED);
      const { batch_id: batchId, ...counts } = details as { batch_id: string };
      assert.deepEqual(counts, { recipients: 5, enqueued: 0 });
      assert.equal((await queued()).length, 2, 'the unacknowledged chunk is queued');

      await assertRetryCompletes(campaign, batchId, 3);
    } finally {
      await harness.close();
    }
  });
});

/**
 * A recipient's own display name cannot stop a personalized campaign for
 * everyone else. The link policy still keeps an off-portal URL out of every
 * message; the name's link is replaced rather than the campaign refused.
 */
describe('mass email recipient names', () => {
  const OFF_PORTAL = 'https://attacker.example/landing';

  async function personalized(harness: TestApp, admin: TestSession): Promise<void> {
    const template = await harness.authed(admin, {
      method: 'PUT',
      url: '/api/admin/email-templates/mass',
      payload: {
        subject: '{{subject}} for {{recipient_name}}',
        body_html: '<p>Hello {{recipient_name}},</p>{{body_html}}',
        body_text: 'Hello {{recipient_name}},\n\n{{body_text}}',
      },
    });
    assert.equal(template.statusCode, 200, template.body);
  }

  function campaign(userIds: string[]) {
    return {
      method: 'POST' as const,
      url: '/api/admin/mass-email',
      payload: {
        subject: 'Notice',
        body_html: '<p>Maintenance tonight.</p>',
        body_text: 'Maintenance tonight.',
        audience: { scope: 'explicit', user_ids: userIds },
      },
    };
  }

  for (const [label, chunk, name, longerSafeName] of [
    // The longest name is the one the size estimate renders.
    ['the size estimate', 50, `Mallory ${OFF_PORTAL} ${'m'.repeat(150)}`, null],
    // One recipient per chunk, and a longer safe name elsewhere, so the name
    // is first met in the fan-out, after an earlier chunk has committed.
    ['a later chunk', 1, `Mallory ${OFF_PORTAL}`, 'S'.repeat(190)],
  ] as const) {
    it(`queues everyone when a name with an off-portal link reaches ${label}`, async () => {
      const harness = await buildTestApp({
        deps: { startOutboxWorker: false, massEmailChunkRecipients: chunk },
      });
      try {
        const admin = await harness.registerUser({ email: 'names-admin@example.test' });
        const recipients: TestSession[] = [];
        for (const index of [1, 2, 3]) {
          recipients.push(
            await harness.registerUser({ email: `names-${index}@example.test`, role: 'client' }),
          );
        }
        const mallory = recipients[2]!;
        await harness.store.users.update(mallory.user.id, { display_name: name });
        if (longerSafeName) {
          await harness.store.users.update(recipients[0]!.user.id, {
            display_name: longerSafeName,
          });
        }
        await personalized(harness, admin);

        const response = await harness.authed(
          admin,
          campaign(recipients.map((recipient) => recipient.user.id)),
        );
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.json<MassEmailResponse>().enqueued, 3);

        const rows = (await harness.outbox()).filter((row) =>
          row.idempotency_key?.startsWith('mass:'),
        );
        assert.equal(rows.length, 3, 'every recipient was queued');
        for (const row of rows) {
          for (const part of [row.subject, row.body_html, row.body_text]) {
            assert.ok(!part.includes('attacker.example'), `no off-portal link: ${part}`);
          }
        }
        const malloryRow = rows.find((row) => row.to_email === mallory.user.email);
        assert.ok(
          malloryRow?.body_text.includes(`Hello Mallory ${RECIPIENT_NAME_URL_PLACEHOLDER}`),
        );
        const other = recipients[1]!;
        const otherRow = rows.find((row) => row.to_email === other.user.email);
        assert.ok(otherRow?.body_text.includes(`Hello ${other.user.display_name},`));
      } finally {
        await harness.close();
      }
    });
  }

  it('gives a name that completes a refused link with the template the fallback name', async () => {
    const harness = await buildTestApp({
      deps: { startOutboxWorker: false, massEmailChunkRecipients: 1 },
    });
    try {
      const admin = await harness.registerUser({ email: 'names-complete-admin@example.test' });
      const recipients: TestSession[] = [];
      for (const index of [1, 2, 3]) {
        recipients.push(
          await harness.registerUser({
            email: `names-complete-${index}@example.test`,
            role: 'client',
          }),
        );
      }
      // Alone the name is no link; inside this template it would be one.
      const mallory = recipients[2]!;
      await harness.store.users.update(mallory.user.id, { display_name: '/' });
      await harness.store.users.update(recipients[0]!.user.id, { display_name: 'S'.repeat(190) });
      const template = await harness.authed(admin, {
        method: 'PUT',
        url: '/api/admin/email-templates/mass',
        payload: {
          subject: '{{subject}}',
          body_html: '<p>Hello {{recipient_name}}</p>{{body_html}}',
          body_text: 'Ref https:/{{recipient_name}}/attacker.example\n\n{{body_text}}',
        },
      });
      assert.equal(template.statusCode, 200, template.body);

      const response = await harness.authed(
        admin,
        campaign(recipients.map((recipient) => recipient.user.id)),
      );
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json<MassEmailResponse>().enqueued, 3);
      const rows = (await harness.outbox()).filter((row) =>
        row.idempotency_key?.startsWith('mass:'),
      );
      assert.equal(rows.length, 3, 'every recipient was queued');
      for (const row of rows) {
        assert.doesNotMatch(row.body_text, URL_SCHEME_SLASHES, 'no explicit link was mailed');
      }
      const malloryRow = rows.find((row) => row.to_email === mallory.user.email);
      assert.ok(
        malloryRow?.body_text.includes(`https:/${RECIPIENT_NAME_FALLBACK}/attacker.example`),
        malloryRow?.body_text,
      );
    } finally {
      await harness.close();
    }
  });

  it('still refuses a campaign whose own content links off the portal', async () => {
    const harness = await buildTestApp({ deps: { startOutboxWorker: false } });
    try {
      const admin = await harness.registerUser({ email: 'names-policy-admin@example.test' });
      const client = await harness.registerUser({
        email: 'names-policy-client@example.test',
        role: 'client',
      });
      await personalized(harness, admin);
      const request = campaign([client.user.id]);
      const response = await harness.authed(admin, {
        ...request,
        payload: { ...request.payload, body_text: `Read ${OFF_PORTAL} first.` },
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(
        (await harness.outbox()).filter((row) => row.idempotency_key?.startsWith('mass:')).length,
        0,
      );
    } finally {
      await harness.close();
    }
  });

  it('removes explicit links and control characters from a name, and nothing else', () => {
    assert.equal(
      neutralRecipientName('Ada https://a.example/x and HTTP:\\\\b.example'),
      `Ada ${RECIPIENT_NAME_URL_PLACEHOLDER} and ${RECIPIENT_NAME_URL_PLACEHOLDER}`,
    );
    assert.equal(neutralRecipientName('Big Data: Ops // Team'), 'Big Data: Ops // Team');
    assert.equal(neutralRecipientName('tab\there'), 'tab here');
  });
});
