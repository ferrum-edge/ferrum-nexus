import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import nodemailer from 'nodemailer';

import { parseSenderAddress } from './sender-address.js';

// 64 + 1 + 189 = 254 octets, the most a 256-octet reverse path leaves for the address.
const LONGEST_PATH = `${'a'.repeat(64)}@${'b'.repeat(61)}.${'c'.repeat(61)}.${'d'.repeat(60)}.test`;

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
    ['portal@acme.example (Acme Portal)', '', 'portal@acme.example'],
    ['Acme (Support) <portal@acme.example>', 'Acme', 'portal@acme.example'],
    ['"smtp sender"@acme.example', '', '"smtp sender"@acme.example'],
    ['Acme <"smtp sender"@acme.example>', 'Acme', '"smtp sender"@acme.example'],
    ['portal@[192.0.2.1]', '', 'portal@[192.0.2.1]'],
    ['portal@[IPv6:2001:db8::1]', '', 'portal@[IPv6:2001:db8::1]'],
    // SMTP limits, at the boundary: a 64-octet local part, a 254-octet path.
    [`${'a'.repeat(64)}@acme.example`, '', `${'a'.repeat(64)}@acme.example`],
    [LONGEST_PATH, '', LONGEST_PATH],
  ] as const) {
    it(`accepts ${JSON.stringify(value)}`, () => {
      assert.deepEqual(parseSenderAddress(value), { name, address });
    });
  }

  for (const value of [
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
    'portal@[IPv6:not-an-address]',
    'portal@[192.0.2.1',
    'Acme <portal@acme.example> <other@acme.example>',
    'Acme <portal@acme.example',
    'Acme (unterminated <portal@acme.example>',
    'a .b@acme.example',
    'pörtal@acme.example',
    `a@${'b'.repeat(250)}.example`,
    `${'n'.repeat(300)} <no-reply@acme.example>`,
  ]) {
    it(`refuses ${JSON.stringify(value.slice(0, 60))}`, () => {
      assert.equal(parseSenderAddress(value), null);
    });
  }

  it('accepts only values Nodemailer renders with that From header and envelope sender', async () => {
    const renderer = nodemailer.createTransport({ streamTransport: true, buffer: true });
    for (const value of [
      'no-reply@acme.example',
      'Acme Portal <no-reply@acme.example>',
      '"Acme, Inc." <no-reply@acme.example>',
    ]) {
      const parsed = parseSenderAddress(value);
      assert.ok(parsed);
      const info = await renderer.sendMail({ from: value, to: 'reader@example.test', text: 'x' });
      assert.equal(info.envelope.from, parsed.address);
      const message = (info.message as Buffer).toString();
      assert.match(message, new RegExp(`^From: .*<?${parsed.address}>?\\r?$`, 'm'));
    }
  });
});
