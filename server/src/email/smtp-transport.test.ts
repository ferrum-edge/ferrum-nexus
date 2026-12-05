import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { domainToASCII } from 'node:url';

import type { ApiErrorBody, SmtpTestResponse } from '@ferrum-nexus/shared';

import { buildTestApp, type TestApp, type TestSession } from '../test/helpers.js';
import {
  createSmtpTransport,
  isDeliveredUnacknowledged,
  type MailTransport,
  type OutboundMail,
} from './service.js';

const DOUBLE_DOT_PREFIX = /^\.\./;
const FROM_HEADER = /^From: Nexus Relay <portal@example\.test>\r?$/m;
const TO_HEADER = /^To: "Reader, One" <reader\+tag@example\.test>\r?$/m;
const SUBJECT_HEADER = /^Subject: Nexus delivery regression\r?$/m;
const CONTENT_TYPE_MULTIPART_ALTERNATIVE = /Content-Type: multipart\/alternative;/;
const CONTENT_TYPE_TEXT_PLAIN = /Content-Type: text\/plain;/;
const CONTENT_TYPE_TEXT_HTML = /Content-Type: text\/html;/;
const QUOTED_LOCAL_PART_TO_HEADER = /^To: <"user@other\.test"@example\.test>\r?$/m;
const FIXTURE_MAILBOX_UNAVAILABLE = /fixture mailbox unavailable/;
const SUBJECT_FERRUM_NEXUS_SMTP = /Subject: Ferrum Nexus SMTP test/;
const INVALID_SMTP_SENDER = /^Invalid SMTP sender: /;
const FROM_ADDRESS_RULE = /^smtp\.from_address must be a single email address/;

const USER = 'fixture-user';
const PASSWORD = 'fixture-password';
const FROM = 'Nexus Relay <portal@example.test>';
const MAIL: OutboundMail = {
  to: '"Reader, One" <reader+tag@example.test>',
  subject: 'Nexus delivery regression',
  html: '<p>HTML delivery marker</p>',
  text: 'Plain text delivery marker',
};

/** A loopback SMTP peer; the client is the actual production Nodemailer wrapper. */
async function startRelay() {
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const messages: string[] = [];
  const credentials: string[] = [];
  // `mentioned`: the reply names SMTPUTF8 in its greeting and inside another
  // keyword, but does not offer the extension.
  const state: { rejectRecipient: boolean; smtputf8: boolean | 'mentioned' } = {
    rejectRecipient: false,
    smtputf8: true,
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    socket.setEncoding('utf8');
    socket.write('220 nexus-fixture ESMTP ready\r\n');
    let pending = '';
    let data: string[] | null = null;
    socket.on('data', (chunk: string) => {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data !== null) {
          if (line === '.') {
            messages.push(data.join('\r\n'));
            data = null;
            socket.write('250 2.0.0 queued\r\n');
          } else {
            data.push(line.replace(DOUBLE_DOT_PREFIX, '.'));
          }
          continue;
        }
        commands.push(line);
        if (line.startsWith('EHLO ') || line.startsWith('HELO ')) {
          socket.write(
            state.smtputf8 === 'mentioned'
              ? '250-nexus-fixture SMTPUTF8 disabled\r\n250-X-SMTPUTF8\r\n250-8BITMIME\r\n250 AUTH PLAIN\r\n'
              : state.smtputf8
                ? '250-nexus-fixture\r\n250-SMTPUTF8\r\n250 AUTH PLAIN\r\n'
                : '250-nexus-fixture\r\n250 AUTH PLAIN\r\n',
          );
        } else if (line.startsWith('AUTH PLAIN ')) {
          const credential = Buffer.from(line.slice('AUTH PLAIN '.length), 'base64').toString();
          credentials.push(credential);
          socket.write(
            credential === `\0${USER}\0${PASSWORD}`
              ? '235 2.7.0 authenticated\r\n'
              : '535 5.7.8 invalid credentials\r\n',
          );
        } else if (line.startsWith('MAIL FROM:')) {
          socket.write('250 2.1.0 sender accepted\r\n');
        } else if (line.startsWith('RCPT TO:')) {
          socket.write(
            state.rejectRecipient
              ? '550-5.1.1 recipient rejected\r\n550 5.1.1 fixture mailbox unavailable\r\n'
              : '250 2.1.5 recipient accepted\r\n',
          );
        } else if (line === 'DATA') {
          data = [];
          socket.write('354 send message\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 2.0.0 goodbye\r\n');
        } else {
          socket.write('500 5.5.1 unsupported fixture command\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port,
    commands,
    messages,
    credentials,
    state,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

describe('real SMTP transport compatibility', { timeout: 30_000 }, () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let transport: MailTransport;
  let harness: TestApp;
  let admin: TestSession;

  before(async () => {
    relay = await startRelay();
    transport = createSmtpTransport({
      host: '127.0.0.1',
      port: relay.port,
      secure: false,
      allowPlaintext: true,
      user: USER,
      password: PASSWORD,
      from: FROM,
    });
    harness = await buildTestApp({
      env: {
        NEXUS_SMTP_HOST: '127.0.0.1',
        NEXUS_SMTP_PORT: String(relay.port),
        NEXUS_SMTP_SECURE: 'false',
        NEXUS_SMTP_ALLOW_PLAINTEXT: 'true',
        NEXUS_SMTP_USER: USER,
        NEXUS_SMTP_PASSWORD: PASSWORD,
        NEXUS_EMAIL_FROM: FROM,
      },
      // Explicitly remove the helper's recording transport so the composed
      // email service resolves its settings and creates the real SMTP client.
      deps: { mailTransportFactory: undefined },
    });
    admin = await harness.registerUser({ email: 'admin@example.test' });
  });

  beforeEach(() => {
    relay.commands.length = 0;
    relay.messages.length = 0;
    relay.credentials.length = 0;
    relay.state.rejectRecipient = false;
  });

  after(async () => {
    await transport?.close?.();
    await harness?.close();
    await relay?.close();
  });

  it('authenticates to the configured relay and delivers envelope and MIME fields', async () => {
    await transport.send(MAIL);
    assert.deepEqual(relay.credentials, [`\0${USER}\0${PASSWORD}`]);
    assert.ok(relay.commands.includes('MAIL FROM:<portal@example.test>'));
    assert.deepEqual(
      relay.commands.filter((line) => line.startsWith('RCPT TO:')),
      ['RCPT TO:<reader+tag@example.test>'],
    );
    assert.equal(relay.messages.length, 1);
    const message = relay.messages[0]!;
    assert.match(message, FROM_HEADER);
    assert.match(message, TO_HEADER);
    assert.match(message, SUBJECT_HEADER);
    assert.match(message, CONTENT_TYPE_MULTIPART_ALTERNATIVE);
    assert.match(message, CONTENT_TYPE_TEXT_PLAIN);
    assert.match(message, CONTENT_TYPE_TEXT_HTML);
    assert.ok(message.includes(MAIL.text));
    assert.ok(message.includes(MAIL.html));
    assert.equal(message.includes(PASSWORD), false);
  });

  it('refuses plaintext delivery when STARTTLS is not offered', async () => {
    // The fixture relay never advertises STARTTLS. Without the explicit
    // plaintext escape hatch the connection must fail before any credential
    // or message crosses it.
    const strict = createSmtpTransport({
      host: '127.0.0.1',
      port: relay.port,
      secure: false,
      user: USER,
      password: PASSWORD,
      from: FROM,
    });
    await assert.rejects(() => strict.send(MAIL));
    assert.deepEqual(relay.credentials, []);
    assert.equal(relay.messages.length, 0);
    await strict.close?.();
  });

  it('preserves a quoted local part without redirecting its domain', async () => {
    await transport.send({ ...MAIL, to: '"user@other.test"@example.test' });
    assert.deepEqual(
      relay.commands.filter((line) => line.startsWith('RCPT TO:')),
      ['RCPT TO:<"user@other.test"@example.test>'],
    );
    assert.match(relay.messages[0]!, QUOTED_LOCAL_PART_TO_HEADER);
  });

  it('delivers single mailboxes whose syntax holds group or list punctuation as data', async () => {
    const padded = (length: number): string => {
      const suffix = '" <reader@example.test>';
      return `"${'a'.repeat(length - suffix.length - 1)}${suffix}`;
    };
    // Nodemailer lowercases the domain part, including the `ipv6:` literal tag.
    const cases: Array<[string, string]> = [
      ['"Reader: One" <reader@example.test>', 'reader@example.test'],
      ['"Reader, One; Two" <reader@example.test>', 'reader@example.test'],
      ['"Reader: \\"One\\"" <reader@example.test>', 'reader@example.test'],
      ['Reader (ops (west: a;b), east) <reader@example.test>', 'reader@example.test'],
      ['Reader (note \\) x: y) <reader@example.test>', 'reader@example.test'],
      ['"read:er;x,y"@example.test', '"read:er;x,y"@example.test'],
      ['"read er"@example.test', '"read er"@example.test'],
      ['reader@[IPv6:2001:db8::1]', 'reader@[ipv6:2001:db8::1]'],
      ['reader@[IPv6:2001:db8::192.0.2.1]', 'reader@[ipv6:2001:db8::192.0.2.1]'],
      ['Reader <reader@[IPv6:2001:db8::1]>', 'reader@[ipv6:2001:db8::1]'],
      ['Reader <reader@[IPv6:2001:db8::192.0.2.1]>', 'reader@[ipv6:2001:db8::192.0.2.1]'],
      ['reader@[192.0.2.1]', 'reader@[192.0.2.1]'],
      ['reader@(relay)[IPv6:2001:db8::192.0.2.1]', 'reader@[ipv6:2001:db8::192.0.2.1]'],
      ['reader@ [IPv6:2001:db8::1]', 'reader@[ipv6:2001:db8::1]'],
      ['Reader <reader@(relay)[IPv6:2001:db8::192.0.2.1]>', 'reader@[ipv6:2001:db8::192.0.2.1]'],
      ['Reader <reader@ (a (b)) [IPv6:2001:db8::1]>', 'reader@[ipv6:2001:db8::1]'],
      [padded(998), 'reader@example.test'],
    ];
    for (const [to, rcpt] of cases) {
      const before = relay.messages.length;
      await transport.send({ ...MAIL, to });
      assert.equal(relay.messages.length, before + 1, to);
      const rcpts = relay.commands.filter((line) => line.startsWith('RCPT TO:'));
      assert.equal(rcpts.length, before + 1, to);
      assert.equal(rcpts.at(-1), `RCPT TO:<${rcpt}>`, to);
    }
  });

  it('bounds nested, grouped and listed recipients and remains usable after rejection', async () => {
    // This lower-level boundary deliberately bypasses Nexus's single-address
    // HTTP schema. Nexus rejects address groups itself, whatever the installed
    // Nodemailer does with nesting (older parsers flattened or capped them,
    // newer ones parse any depth in linear time and would deliver).
    for (const to of [
      `${'group: '.repeat(80)}reader@example.test;`,
      'group: reader@example.test;',
      `${'a'.repeat(1000)}@example.test`,
      `"${'a'.repeat(999 - '" <reader@example.test>'.length - 1)}" <reader@example.test>`,
      '"unterminated@example.test',
      'Reader (a: b <reader@example.test>',
      'reader@[IPv6:2001:db8::1',
      'reader@[IPv6:2001:db8::1,two@example.test]',
      'reader@[IPv6:2001:db8::1"]',
      // Nodemailer leaves the folding space in the parsed bare address; refused.
      'reader@ (relay) [IPv6:2001:db8::1]',
      'reader(x)[IPv6:2001:db8::1]',
      'reader@"x"[IPv6:2001:db8::1]',
      'reader@(relay)[IPv6:2001:db8::1,two@example.test]',
      '<@relay.example:reader@example.test>',
      'one@example.test,two@example.test',
      'one@example.test, two@example.test',
      'Reader <one@example.test>, Two <two@example.test>',
      'one@example.test;two@example.test',
    ]) {
      await assert.rejects(transport.send({ ...MAIL, to }), { code: 'EENVELOPE' });
    }
    assert.equal(
      relay.commands.some((line) => line.startsWith('RCPT TO:')),
      false,
    );
    assert.equal(relay.messages.length, 0);
    await transport.send(MAIL);
    assert.equal(relay.messages.length, 1);
  });

  it('keeps an empty envelope retryable without claiming delivery', async () => {
    await assert.rejects(transport.send({ ...MAIL, to: '' }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'EENVELOPE');
      assert.equal(isDeliveredUnacknowledged(error), false);
      return true;
    });
    assert.equal(relay.commands.includes('DATA'), false);
    assert.deepEqual(relay.messages, []);
    await transport.send(MAIL);
    assert.equal(relay.messages.length, 1);
  });

  it('refuses a sender with no usable address before any SMTP I/O (#789)', async () => {
    for (const from of ['no-reply at nexus-audit dot test', 'Audit Portal <not an address']) {
      const invalid = createSmtpTransport({
        host: '127.0.0.1',
        port: relay.port,
        secure: false,
        allowPlaintext: true,
        user: USER,
        password: PASSWORD,
        from,
      });
      try {
        await assert.rejects(invalid.send(MAIL), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal((error as Error & { code?: string }).code, 'EENVELOPE');
          assert.match(error.message, INVALID_SMTP_SENDER);
          assert.equal(isDeliveredUnacknowledged(error), false);
          return true;
        });
      } finally {
        await invalid.close?.();
      }
    }
    assert.equal(relay.commands.length, 0, 'no connection, no MAIL FROM');
    assert.deepEqual(relay.messages, []);
  });

  it('refuses to save a sender with no usable address, and holds mail behind a stored one', async () => {
    const settingsBefore = await harness.store.settings.all();
    const auditBefore = await harness.auditRows();
    for (const from_address of [
      'no-reply at nexus-audit dot test',
      'Audit Portal <not an address',
      'one@example.test, two@example.test',
      // SMTP limits: a 65-octet local part, and an IDN label of 69 octets once encoded.
      `${'a'.repeat(65)}@example.test`,
      `portal@${'\u00e9'.repeat(63)}.test`,
      // URL syntax and a zone identifier the encoders would otherwise accept.
      'portal@example.test/team',
      'portal@[IPv6:fe80::1%eth0]',
      // An unbracketed IPv4 address, which the encoder would rewrite to 192.0.2.1.
      'portal@0300.0.2.1',
      '"angle<team"@example.test',
      // An unpaired surrogate, which UTF-8 would deliver as U+FFFD.
      'portal\ud800@example.test',
    ]) {
      const response = await harness.authed(admin, {
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { smtp: { from_address } },
      });
      assert.equal(response.statusCode, 400, response.body);
      const error = response.json<ApiErrorBody>().error;
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.match(error.message, FROM_ADDRESS_RULE);
    }
    assert.deepEqual(await harness.store.settings.all(), settingsBefore);
    assert.deepEqual(await harness.auditRows(), auditBefore);

    // A value an earlier release stored without checking it.
    await harness.store.settings.set(
      'smtp',
      {
        host: null,
        port: null,
        secure: null,
        username: null,
        from_address: 'no-reply at nexus-audit dot test',
      },
      false,
    );
    try {
      // The probe fails instead of reporting success for a message with no `From:` header.
      const probe = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/settings/smtp-test',
        payload: { to_email: 'reader@example.test' },
      });
      assert.equal(probe.statusCode, 200, probe.body);
      const result = probe.json<SmtpTestResponse>();
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', INVALID_SMTP_SENDER);

      // Queued mail is held, not sent and not charged a retry.
      const queued = await harness.services.email.enqueue({
        to: 'reader@example.test',
        templateKey: 'password_reset',
        vars: { reset_url: 'http://127.0.0.1:5173/reset-password?token=held-reset' },
      });
      assert.equal((await harness.tick()).sent, 0);
      const held = await harness.store.emailOutbox.findById(queued.entry.id);
      assert.equal(held?.status, 'pending');
      assert.equal(held?.attempts, 0);
      assert.equal(relay.commands.length, 0, 'no connection while the sender is invalid');

      // A valid sender saves; the probe then delivers with that header, and so does the queue.
      const saved = await harness.authed(admin, {
        method: 'PUT',
        url: '/api/admin/settings',
        payload: { smtp: { from_address: '"Portal, Inc." <portal@example.test>' } },
      });
      assert.equal(saved.statusCode, 200, saved.body);
      const delivered = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/settings/smtp-test',
        payload: { to_email: 'reader@example.test' },
      });
      assert.deepEqual(delivered.json<SmtpTestResponse>(), { ok: true, error: null });
      assert.ok(relay.commands.includes('MAIL FROM:<portal@example.test>'));
      assert.match(relay.messages[0]!, /^From: "Portal, Inc." <portal@example\.test>\r?$/m);
      await harness.tick();
      assert.equal((await harness.store.emailOutbox.findById(queued.entry.id))?.status, 'sent');
    } finally {
      await harness.store.settings.delete('smtp');
    }
  });

  it('sends the validated sender as MAIL FROM, within SMTP limits, from the queue', async () => {
    const aLabel = domainToASCII('\u6e2c'.repeat(23));
    for (const [from_address, mailFrom] of [
      // 65 octets as written, 64 once the quoted-pair is resolved: the form sent.
      [`Desk <"x\\ ${'y'.repeat(60)}"@example.test>`, `"x ${'y'.repeat(60)}"@example.test`],
      // 127 octets with the A-labels kept; Nodemailer alone would decode them to 287.
      [
        `\u00e1@${[aLabel, aLabel, aLabel, aLabel].join('.')}.test`,
        `\u00e1@${[aLabel, aLabel, aLabel, aLabel].join('.')}.test`,
      ],
      // Optional quotes are dropped: the same mailbox, in its plain spelling.
      ['"portal"@example.test', 'portal@example.test'],
      // Needed quotes are kept, with or without a display name.
      ['"ops..desk"@example.test', '"ops..desk"@example.test'],
      // Escapes v1.0.0 sent stay escaped; an empty quoted string is kept.
      ['Desk <"ops\\"desk"@example.test>', '"ops\\"desk"@example.test'],
      ['""@example.test', '""@example.test'],
      // An obsolete mixed local part is sent as the one mailbox Nodemailer reads.
      ['"desk ops".oncall@example.test', '"desk ops.oncall"@example.test'],
      // Either spelling of an IDNA domain is sent A-label encoded (SMTPUTF8 local part).
      ['p\u00f6rtal@xn--ll-0ea.example', 'p\u00f6rtal@xn--ll-0ea.example'],
      ['p\u00f6rtal@l\u00b7l.example', 'p\u00f6rtal@xn--ll-0ea.example'],
      // An ideographic full stop separates labels too (UTS #46); ASCII sender.
      ['portal@\u4f8b\u3048\u3002\u30c6\u30b9\u30c8', 'portal@xn--r8jz45g.xn--zckzah'],
      // A Unicode space in a quoted local part is kept (RFC 6531 §3.3).
      ['Portal <"ops\u00a0desk"@example.test>', '"ops\u00a0desk"@example.test'],
    ] as const) {
      try {
        const saved = await harness.authed(admin, {
          method: 'PUT',
          url: '/api/admin/settings',
          payload: { smtp: { from_address } },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        relay.commands.length = 0;
        const queued = await harness.services.email.enqueue({
          to: 'reader@example.test',
          templateKey: 'password_reset',
          vars: { reset_url: 'http://127.0.0.1:5173/reset-password?token=limit-reset' },
        });
        await harness.tick();
        const row = await harness.store.emailOutbox.findById(queued.entry.id);
        assert.equal(row?.status, 'sent', `${from_address}: ${row?.last_error ?? ''}`);
        assert.equal(row?.attempts, 1);
        // A UTF-8 reverse path goes out with the SMTPUTF8 parameter (RFC 6531).
        const utf8 = /[^\x00-\x7f]/u.test(mailFrom) ? ' SMTPUTF8' : '';
        assert.ok(
          relay.commands.includes(`MAIL FROM:<${mailFrom}>${utf8}`),
          relay.commands.join('\n'),
        );
        assert.ok(Buffer.byteLength(mailFrom) <= 254);
      } finally {
        await harness.store.settings.delete('smtp');
      }
    }
  });

  for (const [label, from_address] of [
    // Long enough that the U+00A0 lands where Nodemailer folds the header.
    [
      'keeping a quoted U+00A0',
      'Portal <"ops\u00a0desk"@notifications.account-services.example-company.test>',
    ],
    // A run of spaces longer than a line is not left on a line of its own.
    [
      'never leaving a line of only spaces',
      `Portal${' '.repeat(180)}Operations <portal@example.test>`,
    ],
  ] as const) {
    it(`folds the From: header only at a space or tab, ${label}`, async () => {
      const field = `From: ${from_address}`;
      const header = (message: string): string[] => {
        const lines = (message.split('\r\n\r\n')[0] ?? '').split('\r\n');
        const start = lines.findIndex((line) => line.startsWith('From:'));
        let end = start + 1;
        while (end < lines.length && !/^[\x21-\x39\x3b-\x7e]+:/u.test(lines[end] ?? '')) end += 1;
        return lines.slice(start, end);
      };
      try {
        const saved = await harness.authed(admin, {
          method: 'PUT',
          url: '/api/admin/settings',
          payload: { smtp: { from_address } },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        relay.messages.length = 0;
        const probe = await harness.authed(admin, {
          method: 'POST',
          url: '/api/admin/settings/smtp-test',
          payload: { to_email: 'reader@example.test' },
        });
        assert.deepEqual(probe.json<SmtpTestResponse>(), { ok: true, error: null });
        const queued = await harness.services.email.enqueue({
          to: 'reader@example.test',
          templateKey: 'password_reset',
          vars: { reset_url: 'http://127.0.0.1:5173/reset-password?token=fold-reset' },
        });
        await harness.tick();
        assert.equal((await harness.store.emailOutbox.findById(queued.entry.id))?.status, 'sent');
        // Both the probe and the queued reset: each continuation line starts with
        // a space or tab (RFC 5322 §2.2.3), so unfolding gives back the sender.
        assert.equal(relay.messages.length, 2);
        for (const message of relay.messages) {
          const lines = header(message);
          assert.ok(lines.length > 1, lines.join('|'));
          for (const line of lines.slice(1)) assert.match(line, /^[ \t]+[^ \t]/u, lines.join('|'));
          assert.equal(lines.join(''), field);
        }
      } finally {
        await harness.store.settings.delete('smtp');
      }
    });
  }

  for (const [label, offer] of [
    ['does not mention it', false],
    ['only mentions it in its greeting and in another keyword', 'mentioned'],
  ] as const) {
    it(`refuses a UTF-8 sender before MAIL FROM when the relay's EHLO ${label}`, async () => {
      relay.state.smtputf8 = offer;
      try {
        const saved = await harness.authed(admin, {
          method: 'PUT',
          url: '/api/admin/settings',
          payload: { smtp: { from_address: 'p\u00f6rtal@example.test' } },
        });
        assert.equal(saved.statusCode, 200, saved.body);
        relay.commands.length = 0;
        const probe = await harness.authed(admin, {
          method: 'POST',
          url: '/api/admin/settings/smtp-test',
          payload: { to_email: 'reader@example.test' },
        });
        const result = probe.json<SmtpTestResponse>();
        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /does not offer SMTPUTF8/);
        assert.equal(
          relay.commands.some((line) => line.startsWith('MAIL FROM:')),
          false,
          relay.commands.join('\n'),
        );
        assert.deepEqual(relay.messages, []);
      } finally {
        relay.state.smtputf8 = true;
        await harness.store.settings.delete('smtp');
      }
    });
  }

  it('applies the SMTPUTF8 requirement to a UTF-8 recipient with an ASCII sender', async () => {
    const mail = { ...MAIL, to: 'l\u00e9a@example.test' };
    try {
      for (const offer of [false, 'mentioned'] as const) {
        relay.state.smtputf8 = offer;
        relay.commands.length = 0;
        await assert.rejects(transport.send(mail), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal((error as Error & { code?: string }).code, 'EENVELOPE');
          assert.match(error.message, /does not offer SMTPUTF8/);
          return true;
        });
        assert.equal(
          relay.commands.some((line) => line.startsWith('MAIL FROM:')),
          false,
          `${String(offer)}: ${relay.commands.join('\n')}`,
        );
      }
      assert.deepEqual(relay.messages, []);
      relay.state.smtputf8 = true;
      relay.commands.length = 0;
      await transport.send(mail);
      const mailFrom = relay.commands.find((line) => line.startsWith('MAIL FROM:')) ?? '';
      assert.match(mailFrom, / SMTPUTF8$/u, mailFrom);
      assert.ok(
        relay.commands.includes('RCPT TO:<l\u00e9a@example.test>'),
        relay.commands.join('\n'),
      );
    } finally {
      relay.state.smtputf8 = true;
    }
  });

  it('clears a stored From address back to NEXUS_EMAIL_FROM with null or blank', async () => {
    try {
      for (const cleared of [null, '', '   ']) {
        const set = await harness.authed(admin, {
          method: 'PUT',
          url: '/api/admin/settings',
          payload: { smtp: { from_address: 'Override <override@example.test>' } },
        });
        assert.equal(set.statusCode, 200, set.body);
        const clear = await harness.authed(admin, {
          method: 'PUT',
          url: '/api/admin/settings',
          payload: { smtp: { from_address: cleared } },
        });
        assert.equal(clear.statusCode, 200, clear.body);
        assert.equal((await harness.services.email.resolveSettings()).from, FROM);
      }
      relay.commands.length = 0;
      const probe = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/settings/smtp-test',
        payload: { to_email: 'reader@example.test' },
      });
      assert.deepEqual(probe.json<SmtpTestResponse>(), { ok: true, error: null });
      assert.ok(relay.commands.includes('MAIL FROM:<portal@example.test>'));
    } finally {
      await harness.store.settings.delete('smtp');
    }
  });

  it('parses a multiline SMTP rejection and reports it through the admin probe', async () => {
    relay.state.rejectRecipient = true;
    await assert.rejects(transport.send(MAIL), (error: unknown) => {
      assert.ok(error instanceof Error);
      const smtpError = error as Error & { code: string; responseCode: number; command: string };
      assert.equal(smtpError.code, 'EENVELOPE');
      assert.equal(smtpError.responseCode, 550);
      assert.equal(smtpError.command, 'RCPT TO');
      assert.match(smtpError.message, FIXTURE_MAILBOX_UNAVAILABLE);
      return true;
    });
    const response = await harness.authed(admin, {
      method: 'POST',
      url: '/api/admin/settings/smtp-test',
      payload: { to_email: 'reader@example.test' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json<SmtpTestResponse>();
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', FIXTURE_MAILBOX_UNAVAILABLE);
    assert.equal(response.body.includes(PASSWORD), false);
    assert.equal(relay.messages.length, 0);
  });

  it('validates recipient input before SMTP and delivers a valid admin probe', async () => {
    for (const to of [
      'group: reader@example.test;',
      'one@example.test,two@example.test',
      'one@example.test\r\nBcc: two@example.test',
      `${'a'.repeat(321)}@example.test`,
    ]) {
      const response = await harness.authed(admin, {
        method: 'POST',
        url: '/api/admin/settings/smtp-test',
        payload: { to_email: to },
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json<ApiErrorBody>().error.code, 'VALIDATION_FAILED');
    }
    assert.equal(relay.commands.length, 0);
    const response = await harness.authed(admin, {
      method: 'POST',
      url: '/api/admin/settings/smtp-test',
      payload: { to_email: 'reader+probe@example.test' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json<SmtpTestResponse>(), { ok: true, error: null });
    assert.equal(relay.messages.length, 1);
    assert.deepEqual(relay.credentials, [`\0${USER}\0${PASSWORD}`]);
    assert.ok(relay.commands.includes('MAIL FROM:<portal@example.test>'));
    assert.ok(relay.commands.includes('RCPT TO:<reader+probe@example.test>'));
    assert.match(relay.messages[0]!, SUBJECT_FERRUM_NEXUS_SMTP);
  });
});
