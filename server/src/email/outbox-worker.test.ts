import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';

import { OUTBOX_MAX_ATTEMPTS } from '@ferrum-nexus/shared';

import { OUTBOX_PRIORITY, type EmailOutboxRecord } from '../db/store.js';
import { isoInSeconds } from '../lib/ids.js';
import { buildTestApp, createTestMailbox, type TestApp } from '../test/helpers.js';
import {
  backoffDelayMs,
  createOutboxWorker,
  OUTBOX_ATTEMPTS_EXHAUSTED,
  OUTBOX_BASE_BACKOFF_MS,
  OUTBOX_DELIVERED_UNACKNOWLEDGED,
  OUTBOX_HANDOFF_EXPIRED,
  OUTBOX_MAX_BACKOFF_MS,
  OUTBOX_SEND_BUDGET_MS,
  OUTBOX_STALE_AFTER_MS,
} from './outbox-worker.js';
import { MailDeliveredUnacknowledgedError } from './service.js';

const DATABASE_CONNECTION_RESET = /database connection reset/;

/** Make the next `emailOutbox.markSent(...)` reject, then restore the real one. */
function failNextMarkSent(harness: TestApp, message: string): void {
  const real = harness.store.emailOutbox.markSent.bind(harness.store.emailOutbox);
  harness.store.emailOutbox.markSent = async () => {
    harness.store.emailOutbox.markSent = real;
    throw new Error(message);
  };
}

describe('outbox backoff', () => {
  it('doubles per attempt and stays within the jitter window', () => {
    assert.equal(
      backoffDelayMs(1, () => 0),
      OUTBOX_BASE_BACKOFF_MS * 2,
    );
    assert.equal(
      backoffDelayMs(2, () => 0),
      OUTBOX_BASE_BACKOFF_MS * 4,
    );
    const jittered = backoffDelayMs(1, () => 1);
    assert.ok(jittered > OUTBOX_BASE_BACKOFF_MS * 2);
    assert.ok(jittered <= OUTBOX_BASE_BACKOFF_MS * 2 * 1.1);
  });
});

describe('outbox worker', () => {
  let harness: TestApp;

  before(async () => {
    harness = await buildTestApp();
  });

  after(async () => {
    await harness.close();
  });

  // Each case owns the queue: anything a previous case left pending is retired
  // so a tick only ever claims the row under test. Settling a row now needs the
  // claim that owns it, and a far-future clock makes backed-off rows due.
  beforeEach(async () => {
    harness.mailbox.clear();
    harness.mailbox.unconfigured = false;
    await harness.store.emailOutbox.releaseStale(isoInSeconds(3_600));
    for (const claim of await harness.store.emailOutbox.claimDue(isoInSeconds(3_600), 100)) {
      await harness.store.emailOutbox.markSent(claim, new Date().toISOString());
    }
  });

  it('does not auto-start under NEXUS_ENV=test', () => {
    assert.equal(harness.services.outbox.isRunning(), false);
  });

  it('delivers a queued message and marks it sent', async () => {
    const { entry, created } = await harness.services.email.enqueue({
      to: 'ada@example.test',
      templateKey: 'verification',
      vars: { recipient_name: 'Ada', verification_url: `${harness.config.publicUrl}/v?token=x` },
      idempotencyKey: 'worker:happy',
    });
    assert.equal(created, true);
    assert.equal(entry.status, 'pending');

    const result = await harness.tick();
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 1);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'sent');
    assert.equal(stored?.next_attempt_at, null);
    assert.equal(harness.mailbox.sent.length, 1);
    assert.equal(harness.mailbox.sent[0]?.to, 'ada@example.test');
    assert.ok(harness.mailbox.sent[0]?.html.includes(`${harness.config.publicUrl}/v?token=x`));
  });

  it('suppresses a duplicate enqueue with the same idempotency key', async () => {
    const first = await harness.services.email.enqueue({
      to: 'dupe@example.test',
      templateKey: 'mass',
      vars: { subject: 'Hi', body_html: '<p>Hi</p>', body_text: 'Hi' },
      idempotencyKey: 'worker:dupe',
    });
    const second = await harness.services.email.enqueue({
      to: 'dupe@example.test',
      templateKey: 'mass',
      vars: { subject: 'Hi again', body_html: '<p>Hi</p>', body_text: 'Hi' },
      idempotencyKey: 'worker:dupe',
    });

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.entry.id, first.entry.id);
    assert.equal(second.entry.subject, 'Hi', 'the first render wins');

    const rows = (await harness.outbox()).filter((row) => row.idempotency_key === 'worker:dupe');
    assert.equal(rows.length, 1);
  });

  it('reschedules with exponential backoff when delivery fails', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'retry@example.test',
      templateKey: 'mass',
      vars: { subject: 'Retry', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:retry',
    });
    harness.mailbox.failure = new Error('relay refused the connection');

    const sentAt = Date.now();
    const result = await harness.tick();
    assert.equal(result.rescheduled, 1);
    assert.equal(result.sent, 0);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'pending');
    assert.equal(stored?.attempts, 1);
    assert.equal(stored?.last_error, 'relay refused the connection');

    const delay = Date.parse(stored?.next_attempt_at ?? '') - sentAt;
    assert.ok(delay >= OUTBOX_BASE_BACKOFF_MS * 2 - 1_000, `first retry waits ~60s (got ${delay})`);
    assert.ok(delay <= OUTBOX_BASE_BACKOFF_MS * 2 * 1.1 + 1_000);
  });

  it('marks a message failed once the attempts are exhausted', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'doomed@example.test',
      templateKey: 'mass',
      vars: { subject: 'Doomed', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:doomed',
    });

    // Retrying is now the backoff's job rather than a hand-written reschedule:
    // settling a claim needs the claim, and forging one would inflate the very
    // attempt counter this case is asserting on. So the case owns a worker with
    // a clock it can move past each backoff.
    const { mailbox, factory } = createTestMailbox();
    mailbox.failure = new Error('mailbox does not exist');
    let ms = Date.now();
    const worker = createOutboxWorker({
      store: harness.store,
      crypto: harness.app.nexus.crypto,
      transportFactory: factory,
      now: () => new Date(ms),
    });

    for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      const result = await worker.tick();
      assert.equal(result.claimed, 1, `attempt ${attempt} claims the row`);
      ms += OUTBOX_MAX_BACKOFF_MS * 2;
    }

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.attempts, OUTBOX_MAX_ATTEMPTS);
    assert.equal(stored?.next_attempt_at, null);
    assert.equal(stored?.last_error, 'mailbox does not exist');

    // A failed row is never claimed again.
    mailbox.failure = null;
    const quiet = await worker.tick();
    assert.equal(quiet.claimed, 0);
  });

  it('does not re-send a message whose acknowledgement failed after delivery', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'acked@example.test',
      templateKey: 'mass',
      vars: { subject: 'Once', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:unacked',
    });

    // The relay accepts the mail; only the write recording that fact fails.
    // Treating this as a delivery failure is what used to send it twice.
    failNextMarkSent(harness, 'database connection reset');

    const result = await harness.tick();
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 0);
    assert.equal(result.rescheduled, 0, 'a delivered message is never rescheduled');
    assert.equal(result.unacknowledged, 1);
    assert.equal(harness.mailbox.sent.length, 1);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'failed', 'parked in the one terminal status the schema has');
    assert.equal(stored?.next_attempt_at, null);
    assert.ok(
      stored?.last_error?.startsWith(OUTBOX_DELIVERED_UNACKNOWLEDGED),
      `an operator can tell it apart from mail that never left: ${String(stored?.last_error)}`,
    );
    assert.match(stored?.last_error ?? '', DATABASE_CONNECTION_RESET);

    // The decisive difference: the row is out of the retry loop for good, so
    // no later tick can hand the relay a second copy. Before the fix it went
    // back to `pending` with a backoff and was delivered again.
    const quiet = await harness.tick();
    assert.equal(quiet.claimed, 0);
    assert.equal(harness.mailbox.sent.length, 1, 'exactly one message reached the relay');
  });

  it('parks a send that was cut off after the relay had the whole message', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'unacked-timeout@example.test',
      templateKey: 'mass',
      vars: { subject: 'Cut off', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:timeout-unacked',
    });

    // A socket timeout past end-of-data, or the send budget firing there: the
    // relay may have queued the message, so retrying it is what used to put
    // five copies of a password reset in somebody's inbox.
    harness.mailbox.failure = new MailDeliveredUnacknowledgedError(
      'Timeout; the relay already had the whole message',
    );

    const result = await harness.tick();
    assert.equal(result.claimed, 1);
    assert.equal(result.unacknowledged, 1);
    assert.equal(result.rescheduled, 0, 'an ambiguous timeout is never retried');
    assert.equal(result.failed, 0);
    assert.equal(result.lost, 0);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.attempts, 1, 'the retries were not burned through');
    assert.equal(stored?.next_attempt_at, null);
    assert.ok(
      stored?.last_error?.startsWith(OUTBOX_DELIVERED_UNACKNOWLEDGED),
      `parked as delivered-unacknowledged: ${String(stored?.last_error)}`,
    );

    harness.mailbox.failure = null;
    const quiet = await harness.tick();
    assert.equal(quiet.claimed, 0, 'the row is out of the retry loop for good');
  });

  /**
   * Make each of the next `stalls` authorizations take the whole send budget,
   * and then fail with `error` when one is given.
   */
  function stallAuthorization(t: TestContext, stalls: number, error?: Error): void {
    const { emailOutbox } = harness.store;
    const beginDelivery = emailOutbox.beginDelivery.bind(emailOutbox);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.method(
      emailOutbox,
      'beginDelivery',
      async (...args: Parameters<typeof beginDelivery>) => {
        const begun = await beginDelivery(...args);
        stalls -= 1;
        if (stalls < 0) return begun;
        t.mock.timers.tick(OUTBOX_SEND_BUDGET_MS);
        if (error) throw error;
        return begun;
      },
    );
  }

  it('backs off a delivery whose authorization outlived the send budget', async (t) => {
    const { entry } = await harness.services.email.enqueue({
      to: 'stalled@example.test',
      templateKey: 'mass',
      vars: { subject: 'Stalled', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:stalled',
    });

    // The database stalls on the last statement before SMTP. The attempt's 60
    // seconds are gone, so it must not contact the relay.
    stallAuthorization(t, 1);
    const result = await harness.tick();
    assert.equal(result.claimed, 1, 'not claimed again before its backoff is due');
    assert.equal(result.rescheduled, 1);
    assert.deepEqual(harness.mailbox.sent, []);
    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'pending');
    assert.equal(stored?.attempts, 1);
    assert.equal(stored?.last_error, OUTBOX_HANDOFF_EXPIRED);
    const delay = Date.parse(stored?.next_attempt_at ?? '') - Date.now();
    assert.ok(delay >= 60_000 && delay <= 66_000, `backed off ${delay} ms`);

    // Once due, an attempt that is not stalled delivers it.
    t.mock.timers.tick(delay);
    const retried = await harness.tick();
    assert.equal(retried.sent, 1);
    assert.equal(harness.mailbox.sent.length, 1);
  });

  for (const [ending, error, lastError] of [
    ['succeeds', undefined, OUTBOX_HANDOFF_EXPIRED],
    [
      'fails',
      new Error('canceling statement due to statement timeout'),
      `${OUTBOX_HANDOFF_EXPIRED}: canceling statement due to statement timeout`,
    ],
  ] as const) {
    it(`fails a message whose every authorization outlives the send budget and ${ending}`, async (t) => {
      const { entry } = await harness.services.email.enqueue({
        to: 'always-stalled@example.test',
        templateKey: 'mass',
        vars: { subject: 'Always stalled', body_html: '<p>x</p>', body_text: 'x' },
        idempotencyKey: `worker:always-stalled:${ending}`,
      });
      stallAuthorization(t, OUTBOX_MAX_ATTEMPTS, error);

      for (let attempt = 1; attempt < OUTBOX_MAX_ATTEMPTS; attempt += 1) {
        const result = await harness.tick();
        assert.equal(result.claimed, 1, `attempt ${attempt}`);
        assert.equal(result.rescheduled, 1, `attempt ${attempt}`);
        t.mock.timers.tick(OUTBOX_MAX_BACKOFF_MS * 2);
      }
      const last = await harness.tick();
      assert.equal(last.claimed, 1);
      assert.equal(last.failed, 1);
      assert.equal(last.rescheduled, 0);

      const stored = await harness.store.emailOutbox.findById(entry.id);
      assert.equal(stored?.status, 'failed');
      assert.equal(stored?.attempts, OUTBOX_MAX_ATTEMPTS);
      assert.equal(stored?.last_error, lastError);
      assert.equal(stored?.next_attempt_at, null);

      // Terminal: the stall is over, and still nothing claims or sends it.
      t.mock.timers.tick(OUTBOX_MAX_BACKOFF_MS * 2);
      assert.equal((await harness.tick()).claimed, 0);
      assert.deepEqual(harness.mailbox.sent, []);
    });
  }

  it('leaves an expired authorization alone once another worker owns the row', async (t) => {
    const { entry } = await harness.services.email.enqueue({
      to: 'stalled-reclaimed@example.test',
      templateKey: 'mass',
      vars: { subject: 'Reclaimed', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:stalled-reclaimed',
    });
    // The authorization stalls past the stale threshold and then fails; by
    // then another instance has re-queued, delivered and settled the row.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { emailOutbox } = harness.store;
    let settled: EmailOutboxRecord | null = null;
    t.mock.method(emailOutbox, 'beginDelivery', async () => {
      t.mock.timers.tick(OUTBOX_STALE_AFTER_MS);
      assert.equal(await emailOutbox.releaseStale(new Date().toISOString()), 1);
      const [rival] = await emailOutbox.claimDue(new Date().toISOString(), 1);
      assert.ok(rival);
      assert.equal(await emailOutbox.markSent(rival, new Date().toISOString()), true);
      settled = await emailOutbox.findById(entry.id);
      return false;
    });
    // The authorizing transaction then fails, after it has let those commit.
    const transaction = harness.store.transaction.bind(harness.store);
    t.mock.method(
      harness.store,
      'transaction',
      async <T>(...args: Parameters<typeof transaction<T>>) => {
        const value = await transaction(...args);
        if (value === 'lost') throw new Error('Connection terminated unexpectedly');
        return value;
      },
    );

    const result = await harness.tick();
    assert.equal(result.lost, 1);
    assert.equal(result.rescheduled + result.failed + result.abandoned, 0);
    assert.deepEqual(await emailOutbox.findById(entry.id), settled);
    assert.deepEqual(harness.mailbox.sent, []);
  });

  it('stops after the last attempt when none of them recorded an outcome', async (t) => {
    const { entry } = await harness.services.email.enqueue({
      to: 'never-settled@example.test',
      templateKey: 'mass',
      vars: { subject: 'Never settled', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:never-settled',
    });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const mocked = t.mock.method(harness.store.emailOutbox, 'beginDelivery', async () => {
      throw new Error('Connection terminated unexpectedly');
    });

    // Within the send budget the error says nothing about the row, so each
    // claim is abandoned to the stale sweep, which re-queues it by age alone.
    for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      const result = await harness.tick();
      assert.equal(result.claimed, 1, `attempt ${attempt}`);
      assert.equal(result.abandoned, 1, `attempt ${attempt}`);
      t.mock.timers.tick(OUTBOX_STALE_AFTER_MS);
    }

    // The database works again, but the attempts are spent: a sixth might be a
    // second copy of a message an earlier one delivered.
    mocked.mock.restore();
    const last = await harness.tick();
    assert.equal(last.released, 1);
    assert.equal(last.failed, 1);
    assert.equal(last.sent, 0);
    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.next_attempt_at, null);
    assert.equal(
      stored?.last_error,
      `${OUTBOX_ATTEMPTS_EXHAUSTED}: no delivery recorded after 5 attempts`,
    );
    assert.deepEqual(harness.mailbox.sent, []);
  });

  for (const [left, lastError, quoted] of [
    // v1.6.0 rescheduled an expired handoff without looking at the limit.
    ['v1.6.0 left queued', OUTBOX_HANDOFF_EXPIRED, OUTBOX_HANDOFF_EXPIRED],
    ['had a very long error', 'x'.repeat(65_535), 'x'.repeat(1_000)],
  ] as const) {
    it(`keeps the last error of a message that ${left} after its last attempt`, async () => {
      const { entry } = await harness.services.email.enqueue({
        to: 'upgraded@example.test',
        templateKey: 'mass',
        vars: { subject: 'Upgraded', body_html: '<p>x</p>', body_text: 'x' },
        idempotencyKey: `worker:upgraded:${left}`,
      });
      const { emailOutbox } = harness.store;
      for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
        const [claim] = await emailOutbox.claimDue(new Date().toISOString(), 1);
        assert.ok(claim);
        assert.equal(await emailOutbox.reschedule(claim, isoInSeconds(-1), lastError), true);
      }

      const result = await harness.tick();
      assert.equal(result.failed, 1);
      const stored = await emailOutbox.findById(entry.id);
      assert.equal(stored?.status, 'failed');
      assert.equal(
        stored?.last_error,
        `${OUTBOX_ATTEMPTS_EXHAUSTED}: no delivery recorded after 5 attempts; ` +
          `previous last_error: ${quoted}`,
      );
      assert.deepEqual(harness.mailbox.sent, []);
    });
  }

  it('refuses to settle a claim another worker has taken over', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'reclaimed@example.test',
      templateKey: 'mass',
      vars: { subject: 'Reclaimed', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:reclaimed',
    });

    // The stale sweep of another instance re-queues the row mid-delivery, and
    // that instance settles it first. This worker's `markSent` must not land.
    const real = harness.store.emailOutbox.markSent.bind(harness.store.emailOutbox);
    const stolen: string[] = [];
    harness.store.emailOutbox.markSent = async (claim, at) => {
      harness.store.emailOutbox.markSent = real;
      await harness.store.emailOutbox.releaseStale(isoInSeconds(60));
      const [reclaim] = await harness.store.emailOutbox.claimDue(isoInSeconds(60), 1);
      assert.ok(reclaim);
      stolen.push(reclaim.generation);
      assert.equal(await real(reclaim, at), true);
      return real(claim, at);
    };

    const result = await harness.tick();
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 0);
    assert.equal(result.lost, 1, 'the superseded claim was refused');
    assert.equal(result.unacknowledged, 0);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'sent');
    assert.equal(stored?.generation, stolen[0], 'the new owner still owns the row');
  });

  it('stops claiming mid-batch once stop() is called, and start() resumes (#334)', async () => {
    const ids: string[] = [];
    // Distinct due times fix the claim order even when creation timestamps tie
    // and random UUIDs would otherwise decide which recipient is sent first.
    for (const n of [1, 2, 3]) {
      const { entry } = await harness.store.emailOutbox.enqueue({
        to_email: `stopping-${n}@example.test`,
        priority: OUTBOX_PRIORITY.low,
        subject: `Stop ${n}`,
        body_html: '<p>x</p>',
        body_text: 'x',
        idempotency_key: `worker:stopping:${n}`,
        next_attempt_at: `2000-01-0${n}T00:00:00.000Z`,
      });
      ids.push(entry.id);
    }

    // The first delivery hangs until the test lets it go, so `stop()` lands
    // while the batch is mid-flight.
    const delivered: string[] = [];
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sending = (): void => {};
    const firstSend = new Promise<void>((resolve) => {
      sending = resolve;
    });
    const worker = createOutboxWorker({
      store: harness.store,
      crypto: harness.app.nexus.crypto,
      transportFactory: async () => ({
        async send(mail) {
          if (delivered.length === 0) {
            sending();
            await gate;
          }
          delivered.push(mail.to);
        },
      }),
    });

    const ticking = worker.tick();
    await firstSend;
    const stopped = worker.stop();
    release();
    await stopped;
    const result = await ticking;
    assert.equal(result.claimed, 1, 'the batch ended after the delivery in flight');
    assert.equal(result.sent, 1);
    assert.deepEqual(delivered, ['stopping-1@example.test']);
    const first = await harness.store.emailOutbox.findById(ids[0]!);
    assert.equal(first?.status, 'sent');
    assert.equal(first?.attempts, 1);
    for (const id of ids.slice(1)) {
      const row = await harness.store.emailOutbox.findById(id);
      assert.equal(row?.status, 'pending', 'unclaimed rows stay queued for the next worker');
      assert.equal(row?.attempts, 0);
    }

    // `start()` clears the flag: its first tick drains what is left.
    worker.start();
    try {
      const resumed = await worker.tick();
      assert.equal(resumed.claimed, 2);
      assert.equal(resumed.sent, 2);
    } finally {
      await worker.stop();
    }
    assert.deepEqual(delivered, [
      'stopping-1@example.test',
      'stopping-2@example.test',
      'stopping-3@example.test',
    ]);
    for (const id of ids) {
      const row = await harness.store.emailOutbox.findById(id);
      assert.equal(row?.status, 'sent');
      assert.equal(row?.attempts, 1, 'each queued row is claimed and delivered once');
    }
  });

  it('claims nothing while SMTP is unconfigured', async () => {
    const { entry } = await harness.services.email.enqueue({
      to: 'waiting@example.test',
      templateKey: 'mass',
      vars: { subject: 'Waiting', body_html: '<p>x</p>', body_text: 'x' },
      idempotencyKey: 'worker:unconfigured',
    });
    harness.mailbox.unconfigured = true;

    const result = await harness.tick();
    assert.equal(result.skipped, true);
    assert.equal(result.claimed, 0);

    const stored = await harness.store.emailOutbox.findById(entry.id);
    assert.equal(stored?.status, 'pending', 'queued mail waits for configuration');
    assert.equal(stored?.attempts, 0);
  });
});
