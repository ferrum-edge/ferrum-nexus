/**
 * Validation for the portal's sender address: `NEXUS_EMAIL_FROM` and the
 * `smtp.from_address` setting.
 *
 * Shared by `config/` (startup), the settings service (the override) and the
 * SMTP transport (every send), so all three accept exactly the same values.
 *
 * Nodemailer's own address parser is lenient: a value with no address in it
 * (`no-reply at example dot com`) parses to a bare display name, and Nodemailer
 * then renders the message with **no** `From:` header and an empty envelope
 * sender (#789). An unterminated or garbled value (`Portal <not an address`)
 * parses to an "address" the relay refuses for every message. So the value is
 * checked against a strict grammar first, and Nodemailer's parse must then agree
 * with it, so what was validated is what Nodemailer renders.
 */
import addressparser from 'nodemailer/lib/addressparser';

/** RFC 5322 `atext`: the characters of an unquoted local part. */
const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]";
/** `dot-atom-text`: one or more atext runs joined by single dots. */
const LOCAL_PART = `${ATEXT}+(?:\\.${ATEXT}+)*`;
/** One host-name label: letters (including internationalised ones), digits and inner hyphens. */
const LABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?';
const DOMAIN = `${LABEL}(?:\\.${LABEL})*`;
const ADDR_SPEC = new RegExp(`^(${LOCAL_PART})@(${DOMAIN})$`, 'u');

/** A quoted display name: any character but a bare `"` or `\`, which must be escaped. */
const QUOTED_NAME = /^"((?:[^"\\]|\\.)*)"$/u;
/**
 * An unquoted display name: no RFC 5322 specials that would change the parse
 * (`"`, `<`, `>`, `(`, `)`, `[`, `]`, `:`, `;`, `@`, `\`, `,`). A `.` is allowed
 * (`Acme Inc.`), as RFC 5322's obsolete phrase syntax and every mail client do.
 */
const UNQUOTED_NAME = /^[^"<>()[\]:;@\\,]+$/u;
/** `display-name <addr-spec>`, or `<addr-spec>` alone. */
const NAME_ADDR = /^(.*?)\s*<([^<>]*)>$/su;
// Any C0 or C1 control character, DEL included: a header value never needs one,
// and a CR or LF is a header-injection attempt.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/u;

const MAX_LOCAL_PART_LENGTH = 64;
const MAX_DOMAIN_LENGTH = 253;
/** The settings route's bound; also applied to the environment variable. */
export const MAX_SENDER_ADDRESS_LENGTH = 320;

/** Human-readable rule quoted by the config error, the settings 400 and the send refusal. */
export const SENDER_ADDRESS_RULE =
  'must be a single email address, either name@example.com or ' +
  'Display Name <name@example.com> (quote a name that contains a comma: ' +
  '"Acme, Inc." <name@example.com>)';

/** A sender that passed {@link parseSenderAddress}. */
export interface SenderAddress {
  /** The display name, unquoted; empty when there is none. */
  name: string;
  /** The addr-spec: the envelope sender and the address in the `From:` header. */
  address: string;
}

function parseAddrSpec(raw: string): string | null {
  const match = ADDR_SPEC.exec(raw);
  if (!match) return null;
  const [, local = '', domain = ''] = match;
  if (local.length > MAX_LOCAL_PART_LENGTH || domain.length > MAX_DOMAIN_LENGTH) return null;
  return raw;
}

function parseDisplayName(raw: string): string | null {
  if (raw === '') return '';
  const quoted = QUOTED_NAME.exec(raw);
  if (quoted) return (quoted[1] ?? '').replace(/\\(.)/gsu, '$1');
  return UNQUOTED_NAME.test(raw) ? raw.replace(/\s+/gu, ' ') : null;
}

/**
 * Parse `raw` as exactly one mailbox: `name@example.com`,
 * `Display Name <name@example.com>`, `"Display, Name" <name@example.com>` or
 * `<name@example.com>`. Returns `null` for anything else: no address, more than
 * one, a group, a comment, an unterminated bracket, a control character, or a
 * value Nodemailer would read differently.
 *
 * The local part must be an unquoted dot-atom; the domain a host name (an
 * internationalised one is fine, Nodemailer encodes it). Quoted local parts and
 * domain literals are valid RFC 5322 but are refused: no sender needs one, and
 * relays handle them inconsistently.
 */
export function parseSenderAddress(raw: string): SenderAddress | null {
  const value = raw.trim();
  if (value === '' || value.length > MAX_SENDER_ADDRESS_LENGTH) return null;
  if (CONTROL_CHARACTER.test(value)) return null;

  let parsed: SenderAddress | null = null;
  const nameAddr = NAME_ADDR.exec(value);
  if (nameAddr) {
    const name = parseDisplayName((nameAddr[1] ?? '').trim());
    const address = parseAddrSpec((nameAddr[2] ?? '').trim());
    if (name !== null && address !== null) parsed = { name, address };
  } else {
    const address = parseAddrSpec(value);
    if (address !== null) parsed = { name: '', address };
  }
  if (parsed === null) return null;

  // Nodemailer renders the header and the envelope from its own parse, so it
  // must find this one mailbox and nothing else.
  const rendered = addressparser(value);
  const [only] = rendered;
  if (rendered.length !== 1 || only === undefined || !('address' in only)) return null;
  if (only.address !== parsed.address) return null;
  return parsed;
}
