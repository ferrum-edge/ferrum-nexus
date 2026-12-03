/**
 * The MySQL URL the cross-adapter tests connect with: `NEXUS_TEST_MYSQL_URL`,
 * opted in to RSA public-key retrieval when, and only when, it points at this
 * machine over TCP without TLS.
 *
 * Since mysql2 3.26 a connection without TLS refuses to fetch the server's RSA
 * public key, which a `caching_sha2_password` account (the MySQL 8 default)
 * needs for its first, uncached login. CI's `store-contracts (mysql)` lane runs
 * a `mysql:8.4` service container without client TLS material on 127.0.0.1, and
 * pull requests run main's `ci.yml`, so the lane's URL is fixed. On loopback
 * there is no network path for an attacker to substitute the key on, so the
 * tests accept the risk the new default guards against. Production never does
 * this: the server passes `NEXUS_DB_URL` to mysql2 untouched (see
 * docs/operations.md, "MySQL").
 *
 * A URL that already chooses (`ssl`, `serverPublicKey` or
 * `allowPublicKeyRetrieval`), or that points anywhere else, is returned as is.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const AUTH_CHOICES = ['ssl', 'serverPublicKey', 'allowPublicKeyRetrieval'];

export function mysqlTestUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Leave a malformed URL for the MySQL fixtures to report, so it fails only
    // the MySQL tests rather than every suite that imports this module.
    return raw;
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return raw;
  if (AUTH_CHOICES.some((key) => url.searchParams.has(key))) return raw;
  url.searchParams.set('allowPublicKeyRetrieval', 'true');
  return url.toString();
}

/** `NEXUS_TEST_MYSQL_URL` for the tests; unset when the lane does not run MySQL. */
export const MYSQL_TEST_URL = mysqlTestUrl(process.env.NEXUS_TEST_MYSQL_URL);
