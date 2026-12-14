/** Presentation helpers shared across pages. */

const WORD_SEPARATORS = /[\s_.]+/;
const WHITESPACE = /\s+/;
const NEWLINE_OR_COMMA = /[\n,]/;

/** Format an ISO timestamp as a locale date+time, or an em dash when absent. */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const RELATIVE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['minute', 60 * 1000],
];

/** Format an ISO timestamp as a coarse relative time ("3 hours ago"). */
export function formatRelative(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const deltaMs = date.getTime() - Date.now();
  const abs = Math.abs(deltaMs);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, ms] of RELATIVE_UNITS) {
    if (abs >= ms) return formatter.format(Math.round(deltaMs / ms), unit);
  }
  return formatter.format(Math.round(deltaMs / 1000), 'second');
}

/**
 * Words `humanize` spells as acronyms rather than sentence case, keyed by their
 * lower-case form: `api.publish` reads "API publish", not "Api publish".
 */
const ACRONYMS: Readonly<Record<string, string>> = {
  acl: 'ACL',
  acls: 'ACLs',
  api: 'API',
  apis: 'APIs',
  captcha: 'CAPTCHA',
  cors: 'CORS',
  id: 'ID',
  ids: 'IDs',
  ip: 'IP',
  jwt: 'JWT',
  smtp: 'SMTP',
  sso: 'SSO',
  tls: 'TLS',
  url: 'URL',
  urls: 'URLs',
};

/**
 * Turn a snake_case or dotted identifier (an audit action, a target type) into
 * a sentence-case label, spelling known acronyms in capitals.
 */
export function humanize(value: string): string {
  const words = value
    .split(WORD_SEPARATORS)
    .filter((word) => word !== '')
    .map((word) => ACRONYMS[word.toLowerCase()] ?? word);
  const spaced = words.join(' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Compact byte-size rendering for uploaded specs. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * The length of a string in Unicode code points, as the server's validation
 * counts it (an emoji is one, not two UTF-16 code units).
 */
export function characterLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/**
 * Truncate a string to at most `max` code points (see {@link characterLength}),
 * ending in an ellipsis when cut, so a surrogate pair (an emoji, say) is never
 * split in two.
 */
export function truncate(value: string, max: number): string {
  // Never more code points than code units.
  if (value.length <= max) return value;
  let count = 0;
  let end = 0;
  let cut = 0;
  for (const character of value) {
    count += 1;
    if (count > max) return `${value.slice(0, cut)}…`;
    end += character.length;
    if (count === max - 1) cut = end;
  }
  return value;
}

/**
 * Split a CORS origins box into individual origins.
 *
 * One per line is what the forms ask for, but commas are split too: a provider
 * pasting an origin list out of another config would otherwise submit a single
 * entry, which the server rejects for containing whitespace.
 */
export function parseCorsOrigins(text: string): string[] {
  return text
    .split(NEWLINE_OR_COMMA)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/**
 * Initials for an avatar tile: the first letters of the first and last words,
 * the first two letters of a one-word name ("alice" is "AL"), or `?`.
 *
 * One definition for every tile, so the same account reads the same in the
 * header, the rail, the directory and every list.
 */
export function initials(name: string): string {
  const parts = name.trim().split(WHITESPACE).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}
