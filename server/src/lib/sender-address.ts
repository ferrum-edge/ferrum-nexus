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
 * parsed here as one RFC 5322 mailbox by a grammar of Nexus's own, so that no
 * Nodemailer release can make Nexus accept a value that grammar refuses (#889),
 * the SMTP reverse path it becomes must fit SMTP's limits, and Nodemailer's
 * parse must then find the same address.
 * The transport then sends exactly what was validated: the canonical
 * {@link SenderAddress.address} as the `From:` mailbox and
 * {@link SenderAddress.envelope} as `MAIL FROM`, never Nodemailer's re-rendering
 * of the raw value.
 */
import { isIPv6 } from 'node:net';
import { domainToASCII } from 'node:url';

import addressparser from 'nodemailer/lib/addressparser';
import MimeNode from 'nodemailer/lib/mime-node';

/**
 * One unquoted local-part atom: RFC 5322 `atext`, plus the UTF-8 RFC 6532
 * allows (Nodemailer's SMTP connection asks for SMTPUTF8 when the relay offers it).
 */
const LOCAL_ATOM = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~\u0080-\u{10ffff}-]+$/u;
/**
 * What a quoted local part may hold once unescaped (RFC 5321 `QcontentSMTP`,
 * RFC 6531 UTF-8): printable ASCII, the space, and UTF-8 (Unicode spaces
 * included; U+2028 and U+2029 are refused separately), except angle brackets,
 * which Nodemailer's SMTP client refuses in `MAIL FROM`. `"` and `\` are sent
 * escaped. Empty content (`""`) is allowed.
 */
const QUOTED_LOCAL_CONTENT = /^[\x20-\x3b\x3d\x3f-\x7e\u0080-\u{10ffff}]*$/u;
/**
 * A local part as Nodemailer's parser or renderer writes it: dot-separated
 * words, each an atom or a quoted string, with nothing between them.
 */
const RAW_LOCAL_WORD = /[^\s".]+|"(?:[^"\\]|\\.)*"/gsu;
/**
 * What a host-name label as written may not hold: whitespace, control
 * characters, or URL syntax (`/`, `\\`, `?`, `#`, `:`, `@`, `%`, brackets),
 * which the IDNA encoder (a URL host parser) would treat as the end of the host
 * or decode, so the encoded name would no longer be the one written. Anything
 * else is left to IDNA (UTS #46), whose output must be LDH labels.
 */
const WRITTEN_LABEL_FORBIDDEN = /[\s\p{Cc}/\\?#:@%[\]<>^|]/u;
/**
 * The label separators IDNA maps to `.` (UTS #46 §2.1): full stop, ideographic
 * full stop, fullwidth full stop and halfwidth ideographic full stop.
 */
const LABEL_SEPARATOR = /[.\u3002\uff0e\uff61]/u;
/** One DNS label after IDNA conversion: letters, digits, inner hyphens, at most 63 octets. */
const LDH_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
/** A label of digits only: as the last label, an IPv4 address and not a host name. */
const NUMERIC_LABEL = /^[0-9]+$/u;
const IPV6_LITERAL_TAG = /^IPv6:/i;
const SMTP_IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
// Any C0 or C1 control character, DEL included, except the horizontal tab: a
// header value never needs one, and a CR or LF is a header-injection attempt.
const CONTROL_CHARACTER = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/u;
/** RFC 5322 specials, which end an atom. */
const SPECIALS = '()<>[]:;@\\,."';
/**
 * Whitespace other than space and tab. RFC 5322 never allows it between tokens
 * or in an atom; RFC 6532 allows it inside a quoted display name or a comment.
 */
const OTHER_WHITESPACE = /[^\S \t]/u;
/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR. */
const LINE_SEPARATOR = /[\u2028\u2029]/u;
/**
 * An unpaired UTF-16 surrogate: not a character, so UTF-8 encoding would put
 * U+FFFD on the wire in its place (a different mailbox from the one checked).
 */
const LONE_SURROGATE = /[\ud800-\udfff]/u;

/** RFC 5321 §4.5.3.1.1. */
const MAX_LOCAL_PART_OCTETS = 64;
/** RFC 1035 name limit, without the root label. */
const MAX_DOMAIN_OCTETS = 253;
/** RFC 5321 §4.5.3.1.3: a 256-octet path, of which `<` and `>` take two. */
const MAX_REVERSE_PATH_ADDRESS_OCTETS = 254;
/**
 * Nexus's own cap on the sender value as entered, in UTF-16 code units, before
 * any encoding or folding. It is an input limit, not an SMTP or RFC 5322 one;
 * the header lines the transport writes are checked separately.
 */
const MAX_SENDER_VALUE_LENGTH = 998;
/** RFC 5322 §2.1.1 / RFC 5321 §4.5.3.1.6: one header line, without its CRLF. */
const MAX_HEADER_LINE_OCTETS = 998;

/** Human-readable rule quoted by the config error, the settings 400 and the send refusal. */
export const SENDER_ADDRESS_RULE =
  'must be a single email address, such as name@example.com or ' +
  'Display Name <name@example.com>, with no space or comment around the @ or a dot ' +
  'of the address (quote a name that contains a comma: "Acme, Inc." <name@example.com>)';

/** A sender that passed {@link parseSenderAddress}. */
export interface SenderAddress {
  /**
   * The display name as Nodemailer reads it (quoted parts unquoted, a trailing
   * comment as the name when there is no other); empty when there is none.
   */
  name: string;
  /**
   * The canonical addr-spec for the `From:` header: a quoted local part
   * unescaped and re-quoted, or unquoted when it needs no quotes; a host name
   * as written, an address literal in canonical spelling (as in {@link envelope}).
   */
  address: string;
  /** The SMTP reverse path to send: {@link address} with the domain IDNA-encoded. */
  envelope: string;
}

type TokenBody =
  | { kind: 'atom'; text: string }
  | { kind: 'quoted'; text: string; raw: string }
  | { kind: 'literal'; raw: string }
  | { kind: 'special'; text: string };
type Token = TokenBody & {
  /** Whether whitespace or a comment (CFWS) separates the token from the one before it. */
  afterCfws: boolean;
};

/**
 * Split a header value into RFC 5322 lexical tokens. Comments and folding
 * whitespace are dropped (they are CFWS), and each token records whether any
 * came before it; an unterminated quoted string, comment or domain literal, a
 * stray `)`, `]` or `\`, or whitespace other than space and tab outside a
 * quoted string or comment fails the whole value.
 * Every iteration consumes input or returns.
 */
function tokenize(value: string): Token[] | null {
  const tokens: Token[] = [];
  let afterCfws = false;
  const push = (token: TokenBody): void => {
    tokens.push({ ...token, afterCfws });
    afterCfws = false;
  };
  let i = 0;
  while (i < value.length) {
    const chr = value.charAt(i);
    if (chr === ' ' || chr === '\t') {
      afterCfws = true;
      i += 1;
    } else if (chr === '(') {
      afterCfws = true;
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
      push({ kind: 'quoted', text, raw: value.slice(i, j) });
      i = j;
    } else if (chr === '[') {
      const end = value.indexOf(']', i);
      if (end === -1) return null;
      const raw = value.slice(i, end + 1);
      if (raw.slice(1, -1).includes('[') || raw.includes('\\')) return null;
      push({ kind: 'literal', raw });
      i = end + 1;
    } else if (chr === ')' || chr === ']' || chr === '\\' || OTHER_WHITESPACE.test(chr)) {
      return null;
    } else if ('<>@.,;:'.includes(chr)) {
      push({ kind: 'special', text: chr });
      i += 1;
    } else {
      let j = i;
      while (j < value.length) {
        const c = value.charAt(j);
        if (c === ' ' || c === '\t' || SPECIALS.includes(c) || OTHER_WHITESPACE.test(c)) break;
        j += 1;
      }
      if (j === i) return null;
      push({ kind: 'atom', text: value.slice(i, j) });
      i = j;
    }
  }
  return tokens;
}

function isSpecial(token: Token | undefined, text: string): boolean {
  return token?.kind === 'special' && token.text === text;
}

/** `atom *("." atom)` over the tokens, as the atoms' texts, or `null`. */
function dotAtom(tokens: readonly Token[]): string[] | null {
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
  return parts;
}

function isDotAtom(text: string): boolean {
  return !OTHER_WHITESPACE.test(text) && text.split('.').every((atom) => LOCAL_ATOM.test(atom));
}

interface LocalWord {
  /** The word's text, a quoted string's unescaped. */
  text: string;
  quoted: boolean;
}

/**
 * The local part in the one spelling Nexus sends (RFC 5321 §4.1.2), from its
 * words (RFC 5322 `local-part`, obsolete mixed forms included): the words'
 * texts joined with `.`, unquoted when that is a dot-atom (`"portal"` becomes
 * `portal`, `"a".b` becomes `a.b`), otherwise one quoted string with only `"`
 * and `\` escaped (`"service\ desk"` becomes `"service desk"`, `"desk ops".oncall`
 * becomes `"desk ops.oncall"`, as Nodemailer reads it). `null` when it cannot
 * be carried.
 */
function canonicalFromWords(words: readonly LocalWord[]): string | null {
  if (words.length === 0) return null;
  if (!words.every((word) => word.quoted || (LOCAL_ATOM.test(word.text) && isDotAtom(word.text)))) {
    return null;
  }
  const content = words.map((word) => word.text).join('.');
  if (isDotAtom(content)) return content;
  // An unquoted word with no quoted one beside it must be an atom.
  if (words.every((word) => !word.quoted)) return null;
  // RFC 6531 §3.3 lets a quoted local part carry any UTF-8, Unicode spaces
  // such as U+00A0 included; only the line and paragraph separators, which
  // some readers break a header line at, are refused.
  if (!QUOTED_LOCAL_CONTENT.test(content) || LINE_SEPARATOR.test(content)) return null;
  return `"${content.replace(/["\\]/gu, '\\$&')}"`;
}

/** {@link canonicalFromWords} over a local part written as a string. */
function canonicalLocalPart(raw: string): string | null {
  const words: LocalWord[] = [];
  let rest = raw;
  for (;;) {
    RAW_LOCAL_WORD.lastIndex = 0;
    const match = RAW_LOCAL_WORD.exec(rest);
    if (match === null || match.index !== 0) return null;
    const word = match[0];
    words.push(
      word.startsWith('"')
        ? { text: word.slice(1, -1).replace(/\\(.)/gsu, '$1'), quoted: true }
        : { text: word, quoted: false },
    );
    rest = rest.slice(word.length);
    if (rest === '') return canonicalFromWords(words);
    if (!rest.startsWith('.')) return null;
    rest = rest.slice(1);
  }
}

/**
 * The canonical local part of an address Nodemailer parsed or rendered. Its
 * parser drops the quotes around a quoted local part (`"ops..desk"` reads as
 * `ops..desk`) and its renderer restores them, so a local part that is not
 * valid unquoted is read as the quoted string it came from.
 */
function canonicalParsedLocalPart(raw: string): string | null {
  return canonicalLocalPart(raw) ?? (raw.includes('"') ? null : canonicalLocalPart(`"${raw}"`));
}

/**
 * An IPv4 address in SMTP's form (RFC 5321 §4.1.3: four 1-3 digit decimal
 * octets, leading zeros allowed), as ordinary dotted decimal, or `null`.
 */
function canonicalIPv4(text: string): string | null {
  const match = SMTP_IPV4.exec(text);
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets.join('.') : null;
}

/**
 * An SMTP address literal (RFC 5321 §4.1.3), IPv4 or `IPv6:` without a zone
 * identifier, in one canonical spelling: decimal octets without leading zeros
 * (an embedded IPv4 tail included), and the tag and hex digits lowercased, as
 * Nodemailer writes them. `null` when it is not one.
 */
function canonicalAddressLiteral(literal: string): string | null {
  if (!literal.startsWith('[') || !literal.endsWith(']')) return null;
  const inner = literal.slice(1, -1);
  if (IPV6_LITERAL_TAG.test(inner)) {
    let address = inner.slice('IPv6:'.length);
    if (address.includes('%')) return null;
    const tail = /^(.*:)(\d[\d.]*)$/u.exec(address);
    if (tail?.[2]?.includes('.')) {
      const ipv4 = canonicalIPv4(tail[2]);
      if (ipv4 === null) return null;
      address = `${tail[1] ?? ''}${ipv4}`;
    }
    return isIPv6(address) ? `[ipv6:${address.toLowerCase()}]` : null;
  }
  const ipv4 = canonicalIPv4(inner);
  return ipv4 === null ? null : `[${ipv4}]`;
}

/**
 * The domain as the relay receives it in plain DNS form: an address literal
 * in canonical spelling, a host name IDNA-encoded and lowercased, so an A-label and its
 * U-label (`xn--ll-0ea` and `l·l`) compare equal. `null` when it is neither a
 * valid literal nor a host name whose every label encodes to one LDH label,
 * when a label holds URL syntax the encoder would normalise away, or when the
 * name is an unbracketed IPv4 address (its last label a number).
 */
function asciiDomain(domain: string): string | null {
  if (domain.startsWith('[')) return canonicalAddressLiteral(domain);
  const written = domain.split(LABEL_SEPARATOR);
  if (!written.every((label) => label !== '' && !WRITTEN_LABEL_FORBIDDEN.test(label))) {
    return null;
  }
  const ascii = domainToASCII(domain);
  if (ascii === '' || ascii.length > MAX_DOMAIN_OCTETS) return null;
  const labels = ascii.split('.');
  if (labels.length !== written.length || !labels.every((label) => LDH_LABEL.test(label))) {
    return null;
  }
  // The encoder reads a name that ends in a number as an IPv4 address and
  // rewrites it (`0300.0.2.1` becomes `192.0.2.1`). A host name never has that
  // form (RFC 1123 §2.1), and SMTP brackets an address (RFC 5321 §4.1.3):
  // `portal@[192.0.2.1]`.
  if (NUMERIC_LABEL.test(labels.at(-1) ?? '')) return null;
  return ascii;
}

/**
 * Why an SMTP reverse path would be refused, or `null` when it fits: one local
 * part of at most 64 octets, a domain that is a valid address literal or host
 * name, and a path of at most 256 octets with its angle brackets once the
 * domain is IDNA-encoded, the form the transport sends.
 */
export function reversePathProblem(address: string): string | null {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return 'it has no address';
  const local = address.slice(0, at);
  if (Buffer.byteLength(local) > MAX_LOCAL_PART_OCTETS) {
    return `the part before @ is longer than ${MAX_LOCAL_PART_OCTETS} octets`;
  }
  const ascii = asciiDomain(address.slice(at + 1));
  if (ascii === null) return 'the domain is not a valid host name or address literal';
  if (Buffer.byteLength(`${local}@${ascii}`) > MAX_REVERSE_PATH_ADDRESS_OCTETS) {
    return `the address is longer than ${MAX_REVERSE_PATH_ADDRESS_OCTETS} octets`;
  }
  return null;
}

/**
 * Whether the envelope sender Nodemailer rendered from {@link SenderAddress.address}
 * is the mailbox that was validated: the same local part in canonical spelling,
 * and the same domain once both are in plain DNS form (Nodemailer writes a
 * UTF-8 domain beside a UTF-8 local part). The transport checks this so the
 * `From:` header names the mailbox it sends as `MAIL FROM`.
 */
export function sameEnvelopeSender(rendered: string, expected: SenderAddress): boolean {
  const at = rendered.lastIndexOf('@');
  const expectedAt = expected.envelope.lastIndexOf('@');
  if (at <= 0 || expectedAt <= 0) return false;
  if (canonicalParsedLocalPart(rendered.slice(0, at)) !== expected.envelope.slice(0, expectedAt)) {
    return false;
  }
  const domain = asciiDomain(rendered.slice(at + 1));
  return domain !== null && domain === expected.envelope.slice(expectedAt + 1);
}

/** The first line of a header field: its name and a colon (RFC 5322 §2.2). */
const HEADER_FIELD_START = /^[\x21-\x39\x3b-\x7e]+:/u;
/** The line length Nodemailer folds header fields at. */
const FOLD_LINE_LENGTH = 76;

/**
 * The `From:` field in a header block split at CRLF: the index of its first
 * line and of the line after it, or `null` unless there is exactly one. A
 * field runs to the next line that starts another field, so a continuation is
 * counted even when it does not start with whitespace (see {@link foldHeaderField}).
 */
function fromFieldSpan(lines: readonly string[]): { start: number; end: number } | null {
  const starts = lines.flatMap((line, index) => (/^From:/iu.test(line) ? [index] : []));
  const [start] = starts;
  if (starts.length !== 1 || start === undefined) return null;
  let end = start + 1;
  while (end < lines.length && !HEADER_FIELD_START.test(lines[end] ?? '')) end += 1;
  return { start, end };
}

/**
 * The `From:` field, unfolded onto one line, that Nodemailer writes for this
 * mailbox: the transport renders `from: { name, address }` through the same
 * MIME node, which MIME-encodes a non-ASCII name. Nodemailer folds before any
 * JavaScript whitespace, U+00A0 in a quoted local part included, so its fold
 * is removed here; the transport folds the field again with
 * {@link foldHeaderField}.
 */
function renderedFromField(name: string, address: string): string | null {
  const node = new MimeNode('text/plain');
  // The pinned MIME node formats an address object itself; the published
  // types only list string values.
  node.setHeader('From', { name, address } as unknown as string);
  const lines = node.buildHeaders().split('\r\n');
  const span = fromFieldSpan(lines);
  return span === null ? null : lines.slice(span.start, span.end).join('');
}

/**
 * Fold one unfolded header field into physical lines, without CRLF, breaking
 * only before a space or tab (RFC 5322 §2.2.3: a continuation line starts
 * with WSP, and unfolding removes just the CRLF), and never leaving a line of
 * whitespace alone (RFC 5322 §3.2.2). Lines are kept near
 * {@link FOLD_LINE_LENGTH} where a space allows it; a longer run without one
 * stays on one line.
 */
export function foldHeaderField(field: string): string[] {
  const lines: string[] = [];
  let rest = field;
  while (rest.length > FOLD_LINE_LENGTH) {
    // A line must hold more than whitespace, so never break before its first
    // other character.
    const first = rest.search(/[^ \t]/u);
    if (first === -1) break;
    let cut = -1;
    for (let index = FOLD_LINE_LENGTH; index > first; index -= 1) {
      if (rest[index] === ' ' || rest[index] === '\t') {
        cut = index;
        break;
      }
    }
    if (cut === -1) {
      // No break fits: take the line past the limit, to the first space or
      // tab after both the limit and the line's first other character.
      const from = Math.max(FOLD_LINE_LENGTH, first) + 1;
      const next = rest.slice(from).search(/[ \t]/u);
      if (next === -1) break;
      cut = from + next;
    }
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  lines.push(rest);
  return lines;
}

/**
 * The compiled message with its `From:` field folded only at spaces and tabs,
 * or `null` when the field is not the validated mailbox. Nodemailer folds the
 * field before any JavaScript whitespace, so a U+00A0 in a quoted local part
 * could start a continuation line, which no reader unfolds (RFC 5322 §2.2.3).
 * The field, unfolded, must be the one Nodemailer renders for `sender`, must
 * name the same mailbox when read back, and each folded line must fit 998
 * octets and, after the first, start with a space or tab and hold more.
 */
export function refoldFromHeader(message: Buffer, sender: SenderAddress): Buffer | null {
  const headerEnd = message.indexOf('\r\n\r\n');
  if (headerEnd === -1) return null;
  const lines = message.subarray(0, headerEnd).toString('utf8').split('\r\n');
  const span = fromFieldSpan(lines);
  if (span === null) return null;
  const field = lines.slice(span.start, span.end).join('');
  if (field !== renderedFromField(sender.name, sender.address)) return null;
  const parsed = addressparser(field.slice(field.indexOf(':') + 1));
  const [only] = parsed;
  if (parsed.length !== 1 || only === undefined || !('address' in only)) return null;
  if (!sameEnvelopeSender(only.address ?? '', sender)) return null;
  const folded = foldHeaderField(field);
  if (folded.some((line) => Buffer.byteLength(line) > MAX_HEADER_LINE_OCTETS)) return null;
  // Each continuation starts with a space or tab and holds something else.
  if (folded.slice(1).some((line) => !/^[ \t]+[^ \t]/u.test(line))) return null;
  lines.splice(span.start, span.end - span.start, ...folded);
  return Buffer.concat([Buffer.from(lines.join('\r\n'), 'utf8'), message.subarray(headerEnd)]);
}

/** A mailbox read by Nexus's own grammar ({@link readSenderMailbox}). */
export interface SenderMailbox {
  /** The trimmed value that was read. */
  value: string;
  /** The local part in its canonical spelling. */
  local: string;
  /** The domain as written: a host name, or an address literal as written. */
  domain: string;
  /** The domain in plain DNS form: IDNA-encoded, or a literal in canonical spelling. */
  ascii: string;
}

/**
 * Read `raw` as exactly one RFC 5322 mailbox by Nexus's own grammar alone,
 * without Nodemailer: `addr-spec` or `[display-name] <addr-spec>`, on one line,
 * that SMTP can carry. {@link parseSenderAddress} accepts nothing this refuses,
 * so no Nodemailer release can make Nexus accept a sender this refuses
 * (ferrum-nexus#889); Nodemailer must then read the same mailbox, as a second
 * check.
 *
 * Comments and whitespace may stand before and after the address, and between
 * the words of a display name, but never inside the address: `a .b@example.com`,
 * `name @ example.com`, `name(x)@example.com` and `name@example .com` are
 * refused. RFC 5322 reads them as `a.b@example.com` and so on (CFWS around `@`
 * in its current grammar, around the dots in its obsolete one, §4.4), but
 * parsers disagree on them, and for an address an operator types they are
 * almost always a typing error. The local part is what SMTP carries (RFC 5321
 * §4.1.2): a dot-atom or one quoted string. An obsolete local part of several
 * words with a quoted one (`"desk ops".oncall`, `x."a b"`, `"a"."b"`) is
 * refused, since readers disagree on where it starts; write it as one quoted string
 * (`"desk ops.oncall"`). Outside angle brackets, a quoted local part may not
 * start with a dot (`".ops"@example.com`; `<".ops"@example.com>` is accepted).
 */
export function readSenderMailbox(raw: string): SenderMailbox | null {
  const value = raw.trim();
  if (value === '' || value.length > MAX_SENDER_VALUE_LENGTH) return null;
  if (CONTROL_CHARACTER.test(value) || LONE_SURROGATE.test(value)) return null;
  const tokens = tokenize(value);
  if (tokens === null) return null;

  let phrase: Token[] = [];
  let spec: Token[] = tokens;
  const open = tokens.findIndex((token) => isSpecial(token, '<'));
  if (open !== -1) {
    if (!isSpecial(tokens.at(-1), '>')) return null;
    phrase = tokens.slice(0, open);
    spec = tokens.slice(open + 1, -1);
    // An obsolete phrase (RFC 5322 §4.1) is a word followed by words and `.`;
    // nothing else, and never a leading `.`.
    const isWord = (t: Token | undefined): boolean => t?.kind === 'atom' || t?.kind === 'quoted';
    if (phrase.length > 0 && !isWord(phrase[0])) return null;
    if (!phrase.every((t) => isWord(t) || isSpecial(t, '.'))) return null;
  }
  // The address is written in one piece: no whitespace or comment after its
  // first token. One before it, or after its last, is outside the address.
  if (spec.slice(1).some((token) => token.afterCfws)) return null;

  const at = spec.findIndex((token) => isSpecial(token, '@'));
  if (at === -1) return null;
  // RFC 5321's `Local-part`: a dot-atom or one quoted string, never an
  // obsolete mix of the two such as `"desk ops".oncall` (RFC 5322 §4.4).
  const localTokens = spec.slice(0, at);
  const [first] = localTokens;
  let words: LocalWord[];
  if (localTokens.length === 1 && first?.kind === 'quoted') {
    // Outside angle brackets, a reader may take a local part that starts with
    // a dot for the tail of one whose first words it read as a display name
    // (Nodemailer 10.6.7 reads `".ops"@example.com` as no mailbox at all).
    if (open === -1 && first.text.startsWith('.')) return null;
    words = [{ text: first.text, quoted: true }];
  } else {
    const atoms = dotAtom(localTokens);
    if (atoms === null) return null;
    words = atoms.map((text) => ({ text, quoted: false }));
  }
  const local = canonicalFromWords(words);
  const domainTokens = spec.slice(at + 1);
  const [literal] = domainTokens;
  const domainAtoms = dotAtom(domainTokens);
  const domain =
    domainTokens.length === 1 && literal?.kind === 'literal'
      ? literal.raw
      : domainAtoms === null
        ? null
        : domainAtoms.join('.');
  if (local === null || domain === null) return null;
  const ascii = asciiDomain(domain);
  if (ascii === null) return null;
  if (reversePathProblem(`${local}@${domain}`) !== null) return null;
  return { value, local, domain, ascii };
}

/**
 * Parse `raw` as exactly one RFC 5322 mailbox, `addr-spec` or
 * `[display-name] <addr-spec>`, on one line, with comments and whitespace
 * allowed around the address and in the display name (a folded value, holding
 * CR or LF, is refused like any other control character): `name@example.com`,
 * `Display Name <name@example.com>`, `"Acme, Inc." <name@example.com>`,
 * `Acme "Production" <name@example.com>`, `name@example.com (Acme)`,
 * `"smtp sender"@example.com`, `name@[192.0.2.1]`. Returns `null` for anything
 * {@link readSenderMailbox} refuses (no address, more than one, a group, an
 * unterminated bracket, quote or comment, a control character, whitespace or a
 * comment inside the address, a sender SMTP cannot carry: see
 * {@link reversePathProblem}), and for a value Nodemailer would read
 * differently.
 *
 * A UTF-8 local part is accepted (the transport requires a relay that offers
 * SMTPUTF8); a quoted local part may hold any UTF-8 (RFC 6531 §3.3) except
 * angle brackets, control characters and U+2028/U+2029, and is sent with only
 * `"` and `\` escaped; the domain may
 * be internationalised. Every SMTP limit is checked on
 * {@link SenderAddress.envelope}, the reverse path the transport sends, and
 * each physical `From:` line the transport writes, encoded and folded, must
 * fit 998 octets.
 */
export function parseSenderAddress(raw: string): SenderAddress | null {
  const mailbox = readSenderMailbox(raw);
  if (mailbox === null) return null;
  const { value, local, domain, ascii } = mailbox;
  const envelope = `${local}@${ascii}`;

  // A second check, never the only one: Nodemailer renders the name from its
  // own parse, so it must find this one mailbox and nothing else.
  const rendered = addressparser(value);
  const [only] = rendered;
  if (rendered.length !== 1 || only === undefined || !('address' in only)) return null;
  const parsedAddress: string = only.address ?? '';
  const parsedAt = parsedAddress.lastIndexOf('@');
  if (parsedAt <= 0) return null;
  if (canonicalParsedLocalPart(parsedAddress.slice(0, parsedAt)) !== local) return null;
  if (parsedAddress.slice(parsedAt + 1) !== domain) return null;

  // The name v1.0.0 rendered: Nodemailer's reading of the phrase, or of a
  // trailing comment when there is no phrase.
  const name = only.name ?? '';
  // An address literal goes into the header in the canonical spelling the
  // envelope uses (ferrum-nexus#820): octets with leading zeros
  // (`[192.000.002.001]`) are SMTP syntax that RFC 5322 readers refuse, so the
  // `From:` mailbox and the `Message-ID` domain Nodemailer derives from it
  // would otherwise not parse. Nodemailer already lowercases the literal, so a
  // literal written canonically renders exactly as before. A host name keeps
  // the spelling it was written in.
  const address = `${local}@${domain.startsWith('[') ? ascii : domain}`;
  // Every physical `From:` line the transport writes must fit RFC 5322's
  // 998-octet limit, or every message would exceed it. Nodemailer encodes the
  // name, so only its rendering, folded as the transport folds it, says how
  // long the lines are.
  const field = renderedFromField(name, address);
  if (field === null) return null;
  const lines = foldHeaderField(field);
  if (lines.some((line) => Buffer.byteLength(line) > MAX_HEADER_LINE_OCTETS)) return null;
  return { name, address, envelope };
}
