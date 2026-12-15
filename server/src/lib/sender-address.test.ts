import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { domainToASCII } from 'node:url';

import nodemailer from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';

import {
  foldHeaderField,
  parseSenderAddress,
  readSenderMailbox,
  refoldFromHeader,
  sameEnvelopeSender,
} from './sender-address.js';

// 64 + 1 + 189 = 254 octets, the most a 256-octet reverse path leaves for the address.
const LONGEST_PATH = `${'a'.repeat(64)}@${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(60)}.test`;
// A UTF-8 local part with A-label domain labels: 127 octets as validated, but
// 287 if the A-labels were decoded, as Nodemailer does beside a UTF-8 local part.
const A_LABEL = domainToASCII('\u6e2c'.repeat(23));
const UTF8_LOCAL_A_LABELS = `\u00e1@${[A_LABEL, A_LABEL, A_LABEL, A_LABEL].join('.')}.test`;
// `"x\ yyy…"` with 60 `y`: 65 octets as written, 64 once the quoted-pair is resolved.
const QUOTED_PAIR_64 = `Desk <"x\\ ${'y'.repeat(60)}"@acme.example>`;
/** A quoted local part whose U+00A0 lands where Nodemailer folds the From: field. */
const NBSP_AT_FOLD = 'Portal <"ops\u00a0desk"@notifications.account-services.example-company.test>';

/** Values the parser must refuse. */
const REFUSED: readonly string[] = [
  '',
  '   ',
  // The finding's two examples: no address at all, and an unterminated one.
  'no-reply at nexus-audit dot test',
  'Audit Portal <not an address',
  'Audit Portal',
  'Portal <no-reply@acme.example',
  'no-reply@acme.example>',
  'Portal <no reply@acme.example>',
  'Portal <no-reply@acme.example> trailing',
  'a@b@acme.example',
  'no-reply@',
  '@acme.example',
  'a..b@acme.example',
  '.a@acme.example',
  'a@-acme.example',
  'a@acme..example',
  'one@acme.example, two@acme.example',
  'Acme, Inc. <no-reply@acme.example>',
  'Senders: one@acme.example;',
  'no-reply@acme.example\r\nBcc: someone@else.example',
  'Portal\n<no-reply@acme.example>',
  `${'a'.repeat(65)}@acme.example`,
  // 255 octets with a 63-octet local part and valid labels: only the path limit applies.
  `${'a'.repeat(63)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.test`,
  // 63 characters, but 69 octets once IDNA-encoded.
  `portal@${'\u00e9'.repeat(63)}.test`,
  'portal@[999.0.2.1]',
  'portal@[256.0.2.1]',
  'portal@[0192.0.2.1]',
  'portal@[IPv6:::ffff:192.000.002.256]',
  'portal@[IPv6:not-an-address]',
  'portal@[192.0.2.1',
  // An IPv4 address needs brackets; the IDNA encoder would rewrite the octal
  // and hexadecimal forms to a different spelling (RFC 5321 §4.1.3).
  'portal@192.0.2.1',
  'portal@0300.0.2.1',
  'portal@0xc0.0.2.1',
  'portal@3221225985',
  'portal@example.123',
  'Acme <portal@acme.example> <other@acme.example>',
  'Acme <portal@acme.example',
  'Acme (unterminated <portal@acme.example>',
  // Whitespace or a comment inside the address (#889): RFC 5322 reads each as
  // `a.b@acme.example` or `portal@acme.example`, but readers disagree, and
  // Nodemailer 10.6.7 reads the local-part ones differently from 10.6.6.
  'a .b@acme.example',
  'a. b@acme.example',
  'a . b@acme.example',
  'a\t.b@acme.example',
  'Desk <a .b@acme.example>',
  'a(x).b@acme.example',
  'a.(x)b@acme.example',
  'a(x)b@acme.example',
  'portal @ acme.example',
  'portal@ acme.example',
  'portal @acme.example',
  'portal(x)@acme.example',
  'portal@(x)acme.example',
  'portal@acme .example',
  'portal@acme. example',
  'portal@acme(x).example',
  'Desk <portal @ acme.example>',
  'portal @ [192.0.2.1]',
  '"a" .b@acme.example',
  '"a". b@acme.example',
  '"a"(x).b@acme.example',
  // URL syntax the IDNA encoder would normalise away.
  'portal@example.test/team',
  'portal@example.test%2fteam',
  'portal@example.test:25',
  // A zone identifier is no SMTP address literal; nor is a general literal.
  'portal@[IPv6:fe80::1%eth0]',
  'portal@[tag:content]',
  // An obsolete phrase starts with a word, never `.`.
  '. <portal@acme.example>',
  '.Acme <portal@acme.example>',
  // Angle brackets, which Nodemailer alters in the header and refuses in MAIL FROM.
  '"angle<team"@acme.example',
  // Mixed local parts Nodemailer reads as a different mailbox.
  '"a b"."c d"@acme.example',
  'x."a b"@acme.example',
  // A quoted word after a dot: readers disagree on where the local part starts.
  '"a"."b"@acme.example',
  'x."a"@acme.example',
  'a.b."c"@acme.example',
  '"a".b."c"@acme.example',
  // 65 octets once the quoted-pair is resolved.
  `Desk <"x\\ ${'y'.repeat(61)}"@acme.example>`,
  `a@${'b'.repeat(250)}.example`,
];

/** The header block's lines as sent, From: refolded the way the transport refolds it. */
async function sentHeaderLines(value: string): Promise<string[]> {
  const renderer = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const sender = parseSenderAddress(value);
  assert.ok(sender, value.slice(0, 40));
  const info = await renderer.sendMail({
    from: { name: sender.name, address: sender.address },
    to: 'reader@example.test',
    text: 'x',
  });
  const message = refoldFromHeader(info.message as Buffer, sender);
  assert.ok(message, value.slice(0, 40));
  return (message.toString().split('\r\n\r\n')[0] ?? '').split('\r\n');
}

/** The From: field's physical lines: up to the next line that starts a field. */
function fromLines(lines: readonly string[]): string[] {
  const start = lines.findIndex((line) => line.startsWith('From:'));
  assert.notEqual(start, -1);
  let end = start + 1;
  while (end < lines.length && !/^[\x21-\x39\x3b-\x7e]+:/u.test(lines[end] ?? '')) end += 1;
  return lines.slice(start, end);
}

describe('parseSenderAddress', () => {
  for (const [value, name, address] of [
    ['no-reply@acme.example', '', 'no-reply@acme.example'],
    ['  no-reply@acme.example  ', '', 'no-reply@acme.example'],
    ['<no-reply@acme.example>', '', 'no-reply@acme.example'],
    ['Acme Portal <no-reply@acme.example>', 'Acme Portal', 'no-reply@acme.example'],
    ['Acme Inc. <no-reply@acme.example>', 'Acme Inc.', 'no-reply@acme.example'],
    ['"Acme, Inc." <no-reply@acme.example>', 'Acme, Inc.', 'no-reply@acme.example'],
    ['"Say \\"hi\\"" <no-reply@acme.example>', 'Say "hi"', 'no-reply@acme.example'],
    ["Portal <o'brien+mail@sub.acme.example>", 'Portal', "o'brien+mail@sub.acme.example"],
    ['Portal <no-reply@exämple.de>', 'Portal', 'no-reply@exämple.de'],
    ['nexus@localhost', '', 'nexus@localhost'],
    // Valid RFC 5322 forms v1.0.0 already rendered correctly.
    ['Acme "Production" <portal@acme.example>', 'Acme Production', 'portal@acme.example'],
    ['portal@acme.example (Acme Portal)', 'Acme Portal', 'portal@acme.example'],
    ['Acme (Support) <portal@acme.example>', 'Acme', 'portal@acme.example'],
    ['"smtp sender"@acme.example', '', '"smtp sender"@acme.example'],
    ['Acme <"smtp sender"@acme.example>', 'Acme', '"smtp sender"@acme.example'],
    ['portal@[192.0.2.1]', '', 'portal@[192.0.2.1]'],
    // An address literal is written in the header as it is sent (#820):
    // Nodemailer lowercases it anyway, and leading zeros become plain decimal.
    ['portal@[IPv6:2001:db8::1]', '', 'portal@[ipv6:2001:db8::1]'],
    ['portal@[192.000.002.001]', '', 'portal@[192.0.2.1]'],
    ['Portal <portal@[IPv6:::ffff:192.000.002.001]>', 'Portal', 'portal@[ipv6:::ffff:192.0.2.1]'],
    // SMTP limits, at the boundary: a 64-octet local part, a 254-octet path.
    [`${'a'.repeat(64)}@acme.example`, '', `${'a'.repeat(64)}@acme.example`],
    [LONGEST_PATH, '', LONGEST_PATH],
    // A backslash-escaped space is the same mailbox as the plain quoted one.
    ['"service\\ desk"@acme.example', '', '"service desk"@acme.example'],
    [QUOTED_PAIR_64, 'Desk', `"x ${'y'.repeat(60)}"@acme.example`],
    // Quotes a local part does not need are dropped: the same mailbox.
    ['"portal"@acme.example', '', 'portal@acme.example'],
    ['"\u00e9"@acme.example', '', '\u00e9@acme.example'],
    // RFC 6531 UTF-8 in a quoted local part, and RFC 6532 Unicode space in a quoted name.
    ['Desk <"p\u00f6rtal team"@acme.example>', 'Desk', '"p\u00f6rtal team"@acme.example'],
    [
      '"Assistance\u00a0Nexus" <portal@acme.example>',
      'Assistance\u00a0Nexus',
      'portal@acme.example',
    ],
    // RFC 6532 UTF-8 local part (the relay must offer SMTPUTF8).
    ['pörtal@acme.example', '', 'pörtal@acme.example'],
    [UTF8_LOCAL_A_LABELS, '', UTF8_LOCAL_A_LABELS],
    // An A-label and its U-label (IDNA allows U+00B7 between two `l`).
    ['p\u00f6rtal@xn--ll-0ea.example', '', 'p\u00f6rtal@xn--ll-0ea.example'],
    ['p\u00f6rtal@l\u00b7l.example', '', 'p\u00f6rtal@l\u00b7l.example'],
    // IDNA's other label separators (UTS #46 §2.1) separate labels as `.` does.
    [
      'portal@\u4f8b\u3048\u3002\u30c6\u30b9\u30c8',
      '',
      'portal@\u4f8b\u3048\u3002\u30c6\u30b9\u30c8',
    ],
    // A quoted local part that is not valid unquoted, with or without a display name.
    ['"ops..desk"@acme.example', '', '"ops..desk"@acme.example'],
    ['Desk <"ops..desk"@acme.example>', 'Desk', '"ops..desk"@acme.example'],
    // Escaped `"` and `\\` stay escaped, and an empty quoted string is a local part.
    ['Desk <"ops\\"desk"@acme.example>', 'Desk', '"ops\\"desk"@acme.example'],
    ['"back\\\\slash"@acme.example', '', '"back\\\\slash"@acme.example'],
    ['""@acme.example', '', '""@acme.example'],
    // Obsolete mixed local parts (RFC 5322 §4.4), in the spelling Nodemailer reads.
    ['"desk ops".oncall@acme.example', '', '"desk ops.oncall"@acme.example'],
    ['Desk <"desk ops".oncall@acme.example>', 'Desk', '"desk ops.oncall"@acme.example'],
    ['"a".b@acme.example', '', 'a.b@acme.example'],
    ['"a".b.c@acme.example', '', 'a.b.c@acme.example'],
    // Comments and whitespace around the address, outside it.
    ['(Acme) portal@acme.example', 'Acme', 'portal@acme.example'],
    ['Desk <(x)portal@acme.example>', 'Desk', 'portal@acme.example'],
    ['Desk <portal@acme.example(x)>', 'Desk', 'portal@acme.example'],
    ['Desk < portal@acme.example >', 'Desk', 'portal@acme.example'],
    // The 320-character settings bound is the route's; the environment allows a header line.
    [`${'N'.repeat(400)} <portal@acme.example>`, 'N'.repeat(400), 'portal@acme.example'],
  ] as const) {
    it(`accepts ${JSON.stringify(value.slice(0, 80))}`, () => {
      const parsed = parseSenderAddress(value);
      assert.ok(parsed);
      assert.deepEqual({ name: parsed.name, address: parsed.address }, { name, address });
    });
  }

  it('reports the envelope the relay receives, with the domain IDNA-encoded', () => {
    assert.equal(
      parseSenderAddress('Portal <No-Reply@Exämple.DE>')?.envelope,
      'No-Reply@xn--exmple-cua.de',
    );
    assert.equal(
      parseSenderAddress('"service\\ desk"@acme.example')?.envelope,
      '"service desk"@acme.example',
    );
    assert.equal(parseSenderAddress('portal@[192.0.2.1]')?.envelope, 'portal@[192.0.2.1]');
    // SMTP allows 1-3 digit octets (RFC 5321 §4.1.3): sent in ordinary decimal.
    assert.equal(parseSenderAddress('portal@[192.000.002.001]')?.envelope, 'portal@[192.0.2.1]');
    assert.equal(
      parseSenderAddress('portal@[IPv6:::ffff:192.000.002.001]')?.envelope,
      'portal@[ipv6:::ffff:192.0.2.1]',
    );
    // Every limit holds for the envelope as sent: the canonical local part, the A-label domain.
    const quoted = parseSenderAddress(QUOTED_PAIR_64)?.envelope ?? '';
    assert.equal(Buffer.byteLength(quoted.slice(0, quoted.lastIndexOf('@'))), 64);
    assert.equal(parseSenderAddress(UTF8_LOCAL_A_LABELS)?.envelope, UTF8_LOCAL_A_LABELS);
    assert.equal(Buffer.byteLength(UTF8_LOCAL_A_LABELS), 127);
    // Escapes count toward the 64-octet limit as sent: 31 escaped quotes fit, 32 do not.
    const quotes = parseSenderAddress(`"${'\\"'.repeat(31)}"@acme.example`)?.envelope ?? '';
    assert.equal(Buffer.byteLength(quotes.slice(0, quotes.lastIndexOf('@'))), 64);
    assert.equal(parseSenderAddress(`"${'\\"'.repeat(32)}"@acme.example`), null);
    // Both spellings of one IDNA domain are the same envelope.
    assert.equal(
      parseSenderAddress('p\u00f6rtal@l\u00b7l.example')?.envelope,
      'p\u00f6rtal@xn--ll-0ea.example',
    );
    // So are the spellings with each IDNA label separator.
    for (const separator of ['.', '\u3002', '\uff0e', '\uff61']) {
      assert.equal(
        parseSenderAddress(`portal@\u4f8b\u3048${separator}\u30c6\u30b9\u30c8`)?.envelope,
        'portal@xn--r8jz45g.xn--zckzah',
        separator,
      );
    }
    // An empty label is still refused, whichever separator ends it.
    assert.equal(parseSenderAddress('portal@\u4f8b\u3048\u3002\u3002\u30c6\u30b9\u30c8'), null);
    assert.equal(parseSenderAddress('portal@\u4f8b\u3048\u3002'), null);
  });

  it('always terminates on whitespace other than space and tab', () => {
    for (const space of ['\u00a0', '\u2003', '\u2028', '\u3000', '\ufeff']) {
      for (const value of [
        `portal${space}x@acme.example`,
        `Acme${space}<portal@acme.example>`,
        `portal@acme.example${space}(c)`,
      ]) {
        assert.equal(parseSenderAddress(value), null, JSON.stringify(value));
      }
      // Inside a quoted display name or a comment it is text (RFC 6532), and
      // inside a quoted local part it is UTF-8 SMTP carries (RFC 6531 §3.3),
      // except the line and paragraph separators.
      assert.ok(parseSenderAddress(`"Acme${space}Portal" <portal@acme.example>`));
      assert.ok(parseSenderAddress(`portal@acme.example (Acme${space}Portal)`));
      if (space === '\u2028') {
        assert.equal(parseSenderAddress(`"a${space}b"@acme.example`), null);
      } else {
        assert.equal(
          parseSenderAddress(`Desk <"a${space}b"@acme.example>`)?.envelope,
          `"a${space}b"@acme.example`,
        );
      }
    }
  });

  it('keeps every physical From: line the transport writes within 998 octets', async () => {
    // A comment becomes the display name, and each `"` in it is escaped once
    // quoted. A run of quotes has no fold point, so its line cannot be folded.
    assert.equal(parseSenderAddress(`portal@example.test (${'"'.repeat(520)})`), null);
    // Names folded at spaces or MIME-encoded into short lines are accepted
    // however long the unfolded header would be.
    const accepted = [
      `portal@example.test (${'"'.repeat(480)})`,
      `portal@example.test (${'"" '.repeat(220)})`,
      `"${'\u754c'.repeat(340)}" <portal@example.test>`,
    ];
    for (const value of accepted) {
      for (const line of await sentHeaderLines(value))
        assert.ok(Buffer.byteLength(line) <= 998, line.slice(0, 40));
    }
  });

  it('folds the From: field only before a space or tab', async () => {
    const sender = parseSenderAddress(NBSP_AT_FOLD);
    assert.ok(sender);
    const renderer = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const info = await renderer.sendMail({
      from: { name: sender.name, address: sender.address },
      to: 'reader@example.test',
      text: 'x',
    });
    // Nodemailer folds before any JavaScript whitespace, so its own From:
    // field continues on a line that starts with U+00A0, which no reader unfolds.
    const raw = fromLines((info.message as Buffer).toString().split('\r\n'));
    assert.ok(
      raw.slice(1).some((line) => line.startsWith('\u00a0')),
      raw.join('|'),
    );
    // The transport's copy continues only on lines that start with a space or
    // tab, and removing the CRLFs gives back the one-line field.
    const sent = fromLines(await sentHeaderLines(NBSP_AT_FOLD));
    for (const line of sent.slice(1)) assert.match(line, /^[ \t]+[^ \t]/u);
    assert.equal(sent.join(''), raw.join(''));
    assert.equal(
      sent.join(''),
      'From: Portal <"ops\u00a0desk"@notifications.account-services.example-company.test>',
    );

    assert.deepEqual(foldHeaderField('From: short <a@b.example>'), ['From: short <a@b.example>']);
    const long = `From: ${'word '.repeat(30)}<a@b.example>`;
    const folded = foldHeaderField(long);
    assert.ok(folded.length > 1);
    assert.equal(folded.join(''), long);
    for (const line of folded.slice(1)) assert.match(line, /^ \S/u);
    // A run with no space or tab stays on one line.
    const run = `From: ${'x'.repeat(200)} <a@b.example>`;
    assert.deepEqual(foldHeaderField(run), ['From:', ` ${'x'.repeat(200)}`, ' <a@b.example>']);
    // A run of spaces past the limit is never left on a line of its own
    // (RFC 5322 §3.2.2): it stays with the word after it.
    const spaces = `From: Portal${' '.repeat(180)}Operations <portal@example.test>`;
    const spaced = foldHeaderField(spaces);
    assert.equal(spaced.join(''), spaces);
    for (const line of spaced.slice(1)) assert.match(line, /^[ \t]+[^ \t]/u);
    assert.deepEqual(spaced, [
      `From: Portal${' '.repeat(64)}`,
      `${' '.repeat(116)}Operations`,
      ' <portal@example.test>',
    ]);
  });

  it('refuses to send a From: field that is not the validated mailbox', async () => {
    const sender = parseSenderAddress('Portal <portal@example.test>');
    const other = parseSenderAddress('Portal <other@example.test>');
    assert.ok(sender && other);
    const renderer = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const info = await renderer.sendMail({
      from: { name: other.name, address: other.address },
      to: 'reader@example.test',
      text: 'x',
    });
    assert.equal(refoldFromHeader(info.message as Buffer, sender), null);
    assert.ok(refoldFromHeader(info.message as Buffer, other));
    // No From: field, or two, is refused too.
    assert.equal(refoldFromHeader(Buffer.from('To: a@b.example\r\n\r\nx'), sender), null);
    const twice = Buffer.from(
      'From: Portal <portal@example.test>\r\nFrom: Portal <portal@example.test>\r\n\r\nx',
    );
    assert.equal(refoldFromHeader(twice, sender), null);
  });

  it('refuses a folded value (CR or LF) as a control character', () => {
    assert.equal(parseSenderAddress('Acme\r\n Portal <portal@example.test>'), null);
    assert.equal(parseSenderAddress('Acme Portal <portal@example.test>')?.name, 'Acme Portal');
  });

  it('refuses a bare quoted local part that starts with a dot, which Nodemailer reads as no mailbox', () => {
    // Nodemailer 10.6.7 reads such a local part, outside angle brackets, as
    // the tail of one whose dot did not join it; 10.6.6 and earlier read the
    // mailbox. Nexus's grammar accepts it, so this refusal is Nodemailer's
    // second check alone, and the pinned version decides it (#889).
    for (const value of [
      '".ops"@acme.example',
      '"."@acme.example',
      '".."@acme.example',
      '".ops"@acme.example (Desk)',
      '(Desk) ".ops"@[192.0.2.1]',
    ]) {
      assert.ok(readSenderMailbox(value), value);
      assert.equal(parseSenderAddress(value), null, value);
    }
    // In angle brackets it is read, and accepted.
    assert.equal(parseSenderAddress('<".ops"@acme.example>')?.address, '".ops"@acme.example');
    assert.equal(parseSenderAddress('Desk <"."@acme.example>')?.address, '"."@acme.example');
    assert.equal(
      parseSenderAddress('".ops".desk@acme.example')?.address,
      '".ops.desk"@acme.example',
    );
  });

  it('refuses an unpaired UTF-16 surrogate, which UTF-8 would turn into U+FFFD', () => {
    assert.equal(parseSenderAddress('portal\ud800@acme.example'), null);
    assert.equal(parseSenderAddress('"Acme \udc00" <portal@acme.example>'), null);
    assert.ok(parseSenderAddress('\u{1f600}@acme.example'));
  });

  for (const value of REFUSED) {
    it(`refuses ${JSON.stringify(value.slice(0, 60))}`, () => {
      assert.equal(parseSenderAddress(value), null);
    });
  }

  it("refuses each of those by Nexus's own grammar, whatever Nodemailer reads (#889)", () => {
    for (const value of REFUSED) {
      assert.equal(readSenderMailbox(value), null, JSON.stringify(value));
    }
  });

  it('renders each accepted sender as the same mailbox, in the header and the envelope', async () => {
    const renderer = nodemailer.createTransport({ streamTransport: true, buffer: true });
    for (const value of [
      'no-reply@acme.example',
      'Acme Portal <no-reply@acme.example>',
      '"Acme, Inc." <no-reply@acme.example>',
      'Acme "Production" <portal@acme.example>',
      'portal@acme.example (Acme Portal)',
      '"smtp sender"@acme.example',
      '"service\\ desk"@acme.example',
      'Desk <"service\\ desk"@acme.example>',
      QUOTED_PAIR_64,
      '"portal"@acme.example',
      'Desk <"p\u00f6rtal team"@acme.example>',
      '"Assistance\u00a0Nexus" <portal@acme.example>',
      UTF8_LOCAL_A_LABELS,
      'p\u00f6rtal@xn--ll-0ea.example',
      'p\u00f6rtal@l\u00b7l.example',
      'portal@\u4f8b\u3048\u3002\u30c6\u30b9\u30c8',
      'Portal <"ops\u00a0desk"@acme.example>',
      NBSP_AT_FOLD,
      `Portal${' '.repeat(180)}Operations <portal@example.test>`,
      '"ops..desk"@acme.example',
      'Desk <"ops..desk"@acme.example>',
      'Desk <"ops\\"desk"@acme.example>',
      '"back\\\\slash"@acme.example',
      '""@acme.example',
      '"desk ops".oncall@acme.example',
      'Portal <no-reply@exämple.de>',
      'Portal <pörtal@exämple.de>',
      'portal@[192.0.2.1]',
      'portal@[IPv6:2001:db8::1]',
      LONGEST_PATH,
    ]) {
      const parsed = parseSenderAddress(value);
      assert.ok(parsed, value);
      // The transport renders the validated mailbox, not the raw value.
      const info = await renderer.sendMail({
        from: { name: parsed.name, address: parsed.address },
        to: 'reader@example.test',
        text: 'x',
      });
      assert.ok(sameEnvelopeSender(info.envelope.from as string, parsed), value);
      // The header as the transport sends it: every continuation line starts
      // with a space or tab, and unfolding removes only the CRLF.
      const lines = fromLines(await sentHeaderLines(value));
      for (const line of lines.slice(1)) assert.match(line, /^[ \t]+[^ \t]/u, value);
      const header = lines.join('').slice('From: '.length);
      const [inHeader] = addressparser(header);
      const headerAddress = inHeader && 'address' in inHeader ? (inHeader.address ?? '') : '';
      assert.ok(sameEnvelopeSender(headerAddress, parsed), `${value} -> ${header}`);
    }
  });

  it('writes a leading-zero IPv4 literal as sent in From: and the Message-ID (#820)', async () => {
    const value = 'Portal <portal@[192.000.002.001]>';
    const lines = await sentHeaderLines(value);
    const from = fromLines(lines).join('');
    assert.equal(from, 'From: Portal <portal@[192.0.2.1]>');
    const messageId = lines.find((line) => /^Message-ID:/iu.test(line)) ?? '';
    assert.match(messageId, /@\[192\.0\.2\.1\]>$/u, messageId);
    assert.ok(!lines.join('\n').includes('192.000'), lines.join('\n'));
    // A reader parses the header to the mailbox sent as MAIL FROM.
    const [parsed] = addressparser(from.slice('From: '.length));
    assert.equal(parsed && 'address' in parsed ? parsed.address : null, 'portal@[192.0.2.1]');
    assert.equal(parseSenderAddress(value)?.envelope, 'portal@[192.0.2.1]');
  });

  it('rejects a rendered envelope sender that is not the validated mailbox', () => {
    const parsed = parseSenderAddress('"service\\ desk"@acme.example');
    assert.ok(parsed);
    assert.equal(sameEnvelopeSender('"service desk"@ACME.example', parsed), true);
    assert.equal(sameEnvelopeSender('"service\\ desk"@acme.example', parsed), true);
    assert.equal(sameEnvelopeSender('"service  desk"@acme.example', parsed), false);
    assert.equal(sameEnvelopeSender('"service desk"@acme.example/x', parsed), false);
    assert.equal(sameEnvelopeSender('other@acme.example', parsed), false);
  });
});
