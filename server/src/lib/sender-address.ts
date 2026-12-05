/**
 * Validation for the portal's sender address: `NEXUS_EMAIL_FROM` and the
 * `smtp.from_address` setting.
 *
 * Shared by `config/` (startup), the settings service (the override) and the
 * email service (every send), so all of them accept exactly the same values.
 *
 * Nodemailer's own address parser is lenient: a value with no address in it
 * (`no-reply at example dot com`) parses to a bare display name, and Nodemailer
 * then renders the message with **no** `From:` header and an empty envelope
 * sender (#789). An unterminated or garbled value (`Portal <not an address`)
 * parses to an "address" the relay refuses for every message. So the value is
 * parsed here as one RFC 5322 mailbox, Nodemailer's parse must then find the
 * same address, and the SMTP reverse path it becomes must fit SMTP's limits.
 */
import { isIPv4, isIPv6 } from 'node:net';
import { domainToASCII } from 'node:url';

import addressparser from 'nodemailer/lib/addressparser';

/** RFC 5322 `atext`, ASCII only: the characters of an unquoted local part. */
const ASCII_ATEXT = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
/** The printable ASCII a quoted local part may hold (escapes included). */
const ASCII_PRINTABLE = /^[\x20-\x7e]*$/;
/** One DNS label after IDNA conversion: letters, digits, inner hyphens, at most 63 octets. */
const LDH_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_LITERAL_TAG = /^IPv6:/i;
// Any C0 or C1 control character, DEL included, except the horizontal tab: a
// header value never needs one, and a CR or LF is a header-injection attempt.
const CONTROL_CHARACTER = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/u;
/** Characters that end an atom: whitespace and the RFC 5322 specials. */
const ATOM_BREAK = /[\s()<>[\]:;@\\,."]/u;

/** RFC 5321 §4.5.3.1.1. */
const MAX_LOCAL_PART_OCTETS = 64;
/** RFC 1035 name limit, without the root label. */
const MAX_DOMAIN_OCTETS = 253;
/** RFC 5321 §4.5.3.1.3: a 256-octet path, of which `<` and `>` take two. */
const MAX_REVERSE_PATH_ADDRESS_OCTETS = 254;
/** The settings route's bound; also applied to the environment variable. */
export const MAX_SENDER_ADDRESS_LENGTH = 320;

/** Human-readable rule quoted by the config error, the settings 400 and the send refusal. */
export const SENDER_ADDRESS_RULE =
  'must be a single email address, such as name@example.com or ' +
  'Display Name <name@example.com> (quote a name that contains a comma: ' +
  '"Acme, Inc." <name@example.com>)';

/** A sender that passed {@link parseSenderAddress}. */
export interface SenderAddress {
  /** The display name as written (quoted parts unquoted); empty when there is none. */
  name: string;
  /** The addr-spec as Nodemailer reads it: the address in the `From:` header. */
  address: string;
}

type Token =
  | { kind: 'atom'; text: string }
  | { kind: 'quoted'; text: string; raw: string }
  | { kind: 'literal'; raw: string }
  | { kind: 'special'; text: string };

/**
 * Split a header value into RFC 5322 lexical tokens. Comments and folding
 * whitespace are dropped (they are CFWS); an unterminated quoted string,
 * comment or domain literal, or a stray `)`, `]` or `\`, fails the whole value.
 */
function tokenize(value: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < value.length) {
    const chr = value.charAt(i);
    if (chr === ' ' || chr === '\t') {
      i += 1;
    } else if (chr === '(') {
      let depth = 1;
      i += 1;
      while (i < value.length && depth > 0) {
        const c = value.charAt(i);
        if (c === '\\') i += 1;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        i += 1;
      }
      if (depth > 0) return null;
    } else if (chr === '"') {
      let text = '';
      let j = i + 1;
      let closed = false;
      while (j < value.length) {
        const c = value.charAt(j);
        if (c === '\\') {
          if (j + 1 >= value.length) return null;
          text += value.charAt(j + 1);
          j += 2;
        } else if (c === '"') {
          closed = true;
          j += 1;
          break;
        } else {
          text += c;
          j += 1;
        }
      }
      if (!closed) return null;
      tokens.push({ kind: 'quoted', text, raw: value.slice(i, j) });
      i = j;
    } else if (chr === '[') {
      const end = value.indexOf(']', i);
      if (end === -1) return null;
      const raw = value.slice(i, end + 1);
      if (raw.slice(1, -1).includes('[') || raw.includes('\\')) return null;
      tokens.push({ kind: 'literal', raw });
      i = end + 1;
    } else if (chr === ')' || chr === ']' || chr === '\\') {
      return null;
    } else if ('<>@.,;:'.includes(chr)) {
      tokens.push({ kind: 'special', text: chr });
      i += 1;
    } else {
      let j = i;
      while (j < value.length && !ATOM_BREAK.test(value.charAt(j))) j += 1;
      tokens.push({ kind: 'atom', text: value.slice(i, j) });
      i = j;
    }
  }
  return tokens;
}

function isSpecial(token: Token | undefined, text: string): boolean {
  return token?.kind === 'special' && token.text === text;
}

/** `atom *("." atom)` over the tokens, joined, or `null`. */
function dotAtom(tokens: readonly Token[]): string | null {
  if (tokens.length === 0 || tokens.length % 2 === 0) return null;
  const parts: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (index % 2 === 1) {
      if (!isSpecial(token, '.')) return null;
    } else if (token.kind === 'atom') {
      parts.push(token.text);
    } else {
      return null;
    }
  }
  return parts.join('.');
}

/** The domain as an SMTP relay sees it (IDNA-encoded), or `null` when it is not a usable one. */
function envelopeDomain(tokens: readonly Token[]): { written: string; ascii: string } | null {
  const [only] = tokens;
  if (tokens.length === 1 && only?.kind === 'literal') {
    const inner = only.raw.slice(1, -1);
    const usable = IPV6_LITERAL_TAG.test(inner)
      ? isIPv6(inner.slice('IPv6:'.length))
      : isIPv4(inner);
    return usable ? { written: only.raw, ascii: only.raw } : null;
  }
  const written = dotAtom(tokens);
  if (written === null) return null;
  const ascii = domainToASCII(written);
  if (ascii === '' || ascii.length > MAX_DOMAIN_OCTETS) return null;
  if (!ascii.split('.').every((label) => LDH_LABEL.test(label))) return null;
  return { written, ascii };
}

/**
 * Why an SMTP reverse path would be refused, or `null` when it fits: exactly
 * one `@`, a local part of at most 64 octets, a path of at most 256 octets with
 * its angle brackets, and DNS labels of at most 63 octets. Also applied to the
 * envelope sender Nodemailer actually renders, just before connecting.
 */
export function reversePathProblem(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return 'it has no address';
  if (Buffer.byteLength(address) > MAX_REVERSE_PATH_ADDRESS_OCTETS) {
    return `the address is longer than ${MAX_REVERSE_PATH_ADDRESS_OCTETS} octets`;
  }
  if (Buffer.byteLength(address.slice(0, at)) > MAX_LOCAL_PART_OCTETS) {
    return `the part before @ is longer than ${MAX_LOCAL_PART_OCTETS} octets`;
  }
  const domain = address.slice(at + 1);
  if (!domain.startsWith('[') && !domain.split('.').every((label) => LDH_LABEL.test(label))) {
    return 'the domain is not a valid host name';
  }
  return null;
}

/**
 * Parse `raw` as exactly one RFC 5322 mailbox, `addr-spec` or
 * `[display-name] <addr-spec>`, with comments and folding whitespace allowed
 * where RFC 5322 allows them: `name@example.com`,
 * `Display Name <name@example.com>`, `"Acme, Inc." <name@example.com>`,
 * `Acme "Production" <name@example.com>`, `name@example.com (Acme)`,
 * `"smtp sender"@example.com`, `name@[192.0.2.1]`. Returns `null` for anything
 * else: no address, more than one, a group, an unterminated bracket, quote or
 * comment, a control character, a sender SMTP cannot carry (see
 * {@link reversePathProblem}), or a value Nodemailer would read differently.
 *
 * The local part must be ASCII (a UTF-8 local part needs SMTPUTF8, which Nexus
 * does not negotiate); the domain may be internationalised, and is checked in
 * the IDNA-encoded form the relay receives.
 */
export function parseSenderAddress(raw: string): SenderAddress | null {
  const value = raw.trim();
  if (value === '' || value.length > MAX_SENDER_ADDRESS_LENGTH) return null;
  if (CONTROL_CHARACTER.test(value)) return null;
  const tokens = tokenize(value);
  if (tokens === null) return null;

  let phrase: Token[] = [];
  let spec: Token[] = tokens;
  const open = tokens.findIndex((token) => isSpecial(token, '<'));
  if (open !== -1) {
    if (!isSpecial(tokens.at(-1), '>')) return null;
    phrase = tokens.slice(0, open);
    spec = tokens.slice(open + 1, -1);
    // An obsolete phrase may hold `.`; nothing else but words.
    if (!phrase.every((t) => t.kind === 'atom' || t.kind === 'quoted' || isSpecial(t, '.'))) {
      return null;
    }
  }

  const at = spec.findIndex((token) => isSpecial(token, '@'));
  if (at === -1) return null;
  const localTokens = spec.slice(0, at);
  const [quotedLocal] = localTokens;
  let local: string | null;
  if (localTokens.length === 1 && quotedLocal?.kind === 'quoted') {
    local = ASCII_PRINTABLE.test(quotedLocal.raw) ? quotedLocal.raw : null;
  } else {
    local = dotAtom(localTokens);
    if (local !== null && !local.split('.').every((part) => ASCII_ATEXT.test(part))) local = null;
  }
  const domain = envelopeDomain(spec.slice(at + 1));
  if (local === null || domain === null) return null;
  if (reversePathProblem(`${local}@${domain.ascii}`) !== null) return null;

  // Nodemailer renders the header and the envelope from its own parse, so it
  // must find this one mailbox and nothing else.
  const address = `${local}@${domain.written}`;
  const rendered = addressparser(value);
  const [only] = rendered;
  if (rendered.length !== 1 || only === undefined || !('address' in only)) return null;
  if (only.address !== address) return null;

  const name = phrase
    .map((token) =>
      token.kind === 'quoted' ? token.text : token.kind === 'atom' ? token.text : '.',
    )
    .join(' ')
    .replace(/ \./gu, '.');
  return { name, address };
}
