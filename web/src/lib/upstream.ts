import {
  MAX_UPSTREAM_URL_LENGTH,
  isUpstreamUrlWithinLimit,
  parseAbsoluteHttpUrl,
} from '@ferrum-nexus/shared';

/** Shown for a URL that only exceeds the limit once normalized. */
export const UPSTREAM_URL_NORMALIZED_TOO_LONG =
  `This URL exceeds ${MAX_UPSTREAM_URL_LENGTH} characters once its port is written out and ` +
  'special characters are encoded.';

/**
 * Why `text` fails the server's shape checks for an upstream URL, or `null`
 * when it passes them, or is blank (the caller decides what a blank field
 * means). The server also applies its destination policy, which only it can
 * judge, so `null` is not a promise that the save succeeds.
 *
 * The same checks the server makes on a typed upstream: the trimmed text is at
 * most {@link MAX_UPSTREAM_URL_LENGTH} characters, it parses as an absolute
 * `http://` or `https://` URL ({@link parseAbsoluteHttpUrl}), and the
 * normalized form the server records, with its port written out, fits the same
 * limit ({@link isUpstreamUrlWithinLimit}). Shared by the publish form and the API settings form so neither finds out only
 * after a save round trip (issue #661).
 */
export function upstreamUrlProblem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.length > MAX_UPSTREAM_URL_LENGTH || !parseAbsoluteHttpUrl(trimmed)) {
    return `Enter an absolute http:// or https:// URL of at most ${MAX_UPSTREAM_URL_LENGTH} characters.`;
  }
  if (!isUpstreamUrlWithinLimit(trimmed)) return UPSTREAM_URL_NORMALIZED_TOO_LONG;
  return null;
}
