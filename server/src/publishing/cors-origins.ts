/**
 * CORS and WebSocket origin validators aligned with Ferrum Edge's admission
 * rules (`cors.rs` and `Proxy::is_literal_websocket_origin` in `types.rs`).
 *
 * Shared between route input validation (`routes/publishing.ts`), WebSocket
 * origin mirroring (`publishing/service.ts`), and the mock Edge Admin API so
 * invalid origins fail fast with `400 VALIDATION_FAILED` instead of failing
 * late at the gateway with `502 EDGE_ERROR`.
 */

import { isIP } from 'node:net';

/** Edge `MAX_ORIGIN_MATCHER_BYTES` (UTF-8 byte ceiling on one CORS/WS origin). */
export const MAX_CORS_ORIGIN_BYTES = 512;

const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const POST_AUTHORITY_DELIMITER = /[\/\\?#]/;
const WILDCARD_FORBIDDEN = /[*\/\\:?#@%\s\u0000-\u001f\u007f]/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Whether `origin` is an exact literal HTTP(S) origin (`http://host[:port]` or
 * `https://host[:port]`) accepted by both Edge's `cors` plugin
 * (`canonicalize_exact_origin`) and `proxy.allowed_ws_origins`
 * (`Proxy::is_literal_websocket_origin`).
 *
 * Rejects wildcards, userinfo (`user@host`, `@host`), paths, trailing slashes,
 * dot-segment bypasses (`/a/..`), backslashes, queries, fragments, non-HTTP(S)
 * schemes, and invalid hosts or ports.
 */
export function isExactHttpOrigin(origin: string): boolean {
  if (
    origin.length === 0 ||
    Buffer.byteLength(origin, 'utf8') > MAX_CORS_ORIGIN_BYTES ||
    WHITESPACE_OR_CONTROL.test(origin) ||
    origin.includes('*')
  ) {
    return false;
  }

  // Mirror Edge's `split_raw_authority` check before `new URL`: WHATWG URL
  // normalizes trailing `/`, `/a/..`, empty `?`, empty `#`, and `\` into
  // `pathname === '/'`, `search === ''`, `hash === ''`, whereas Edge's CORS
  // plugin rejects anything after `scheme://authority`.
  const colon = origin.indexOf(':');
  if (colon <= 0 || !origin.startsWith('//', colon + 1)) return false;
  const authority = origin.slice(colon + 3);
  if (
    authority.length === 0 ||
    POST_AUTHORITY_DELIMITER.test(authority) ||
    authority.includes('@') ||
    authority.endsWith(':')
  ) {
    return false;
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.hostname.length === 0) return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return false;

  return true;
}

/**
 * Whether `origin` is a wildcard-subdomain CORS entry (`*.example.com`)
 * accepted by Edge's `cors` plugin (`validate_wildcard_origin`).
 */
export function isWildcardCorsOrigin(origin: string): boolean {
  if (!origin.startsWith('*.') || Buffer.byteLength(origin, 'utf8') > MAX_CORS_ORIGIN_BYTES) {
    return false;
  }
  const suffix = origin.slice(2);
  if (suffix.length === 0 || WILDCARD_FORBIDDEN.test(suffix)) return false;

  let url: URL;
  try {
    url = new URL(`https://${suffix}`);
  } catch {
    return false;
  }
  const domain = url.hostname;
  if (domain.length === 0 || isIP(domain) !== 0) return false;

  const hostname = domain.endsWith('.') ? domain.slice(0, -1) : domain;
  if (hostname.length === 0 || hostname.length > 253) return false;
  return hostname.split('.').every((label) => DNS_LABEL.test(label));
}

/**
 * Whether `origin` is a string entry accepted by Edge's `cors` plugin:
 * `*`, a wildcard subdomain (`*.example.com`), or an exact HTTP(S) origin.
 */
export function isValidCorsOrigin(origin: string): boolean {
  return origin === '*' || isWildcardCorsOrigin(origin) || isExactHttpOrigin(origin);
}
