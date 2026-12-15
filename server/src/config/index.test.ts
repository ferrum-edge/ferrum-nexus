import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import Fastify from 'fastify';

import {
  DEFAULT_MAX_APIS_PER_OWNER,
  loadConfig,
  type EnvRecord,
  type TrustedProxies,
} from './index.js';
import { isNexusError } from '../lib/errors.js';

const REGEX_SPECIAL_CHARACTERS = /[.*+?^${}()|[\]\\]/g;

const SECRET = 'a'.repeat(40);

function baseEnv(overrides: EnvRecord = {}): EnvRecord {
  return {
    NEXUS_SECRET_KEY: SECRET,
    FERRUM_ADMIN_JWT_SECRET: SECRET,
    ...overrides,
  };
}

/** The `trustedProxies` a `NEXUS_TRUSTED_PROXIES` value configures. */
function trustedProxies(value: string): TrustedProxies {
  return loadConfig(baseEnv({ NEXUS_TRUSTED_PROXIES: value })).trustedProxies;
}

/** `text` as a regular expression that matches it literally. */
function escapeRegExp(text: string): string {
  return text.replace(REGEX_SPECIAL_CHARACTERS, '\\$&');
}

function expectConfigError(env: EnvRecord, needle: string): void {
  assert.throws(
    () => loadConfig(env),
    (error: unknown) => {
      assert.ok(isNexusError(error), 'expected a NexusError');
      assert.equal(error.code, 'INTERNAL');
      assert.match(error.message, new RegExp(needle));
      return true;
    },
  );
}

describe('loadConfig', () => {
  it('preserves exact required-secret and minimum-length diagnostics', () => {
    const cases: Array<{ env: EnvRecord; problems: string[] }> = [
      {
        env: {},
        problems: ['NEXUS_SECRET_KEY is required', 'FERRUM_ADMIN_JWT_SECRET is required'],
      },
      {
        env: baseEnv({ NEXUS_SECRET_KEY: '', FERRUM_ADMIN_JWT_SECRET: 'short' }),
        problems: [
          'NEXUS_SECRET_KEY must be at least 32 characters (generate with `openssl rand -hex 32`)',
          'FERRUM_ADMIN_JWT_SECRET must be at least 32 characters and match the gateway',
        ],
      },
      {
        env: baseEnv({ NEXUS_ENV: 'staging' }),
        problems: [
          "NEXUS_ENV Invalid enum value. Expected 'development' | 'test' | 'production', received 'staging'",
        ],
      },
      {
        env: baseEnv({ NEXUS_PORT: '1e3', NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'sometimes' }),
        problems: [
          'NEXUS_PORT must be an integer between 0 and 65535',
          'NEXUS_ALLOW_PRIVATE_UPSTREAMS must be one of 1, true, yes, on, 0, false, no, off',
        ],
      },
    ];
    for (const { env, problems } of cases) {
      assert.throws(
        () => loadConfig(env),
        (error: unknown) => {
          assert.ok(isNexusError(error));
          assert.equal(error.code, 'INTERNAL');
          assert.equal(error.message, `Invalid configuration: ${problems.join('; ')}`);
          assert.deepEqual(error.details, { problems });
          return true;
        },
      );
    }
  });

  it('preserves absent, blank and trimmed configuration transform inputs', () => {
    const config = loadConfig(
      baseEnv({
        NEXUS_PORT: '  ',
        NEXUS_HOST: '  localhost  ',
        NEXUS_SMTP_HOST: '  ',
        NEXUS_SMTP_USER: '  operator  ',
        NEXUS_ALLOW_PRIVATE_UPSTREAMS: ' YES ',
      }),
    );
    assert.equal(config.port, 8787);
    assert.equal(config.host, 'localhost');
    assert.equal(config.smtp.host, undefined);
    assert.equal(config.smtp.user, 'operator');
    assert.equal(config.allowPrivateUpstreams, true);
  });

  it('bounds the independent health deadline below the image healthcheck budget', () => {
    assert.equal(loadConfig(baseEnv()).healthProbeTimeoutMs, 1_500);
    assert.equal(
      loadConfig(baseEnv({ NEXUS_HEALTH_PROBE_TIMEOUT_MS: '5000' })).healthProbeTimeoutMs,
      5_000,
    );
    for (const value of ['0', '99', '5001', '10000', 'bad']) {
      expectConfigError(baseEnv({ NEXUS_HEALTH_PROBE_TIMEOUT_MS: value }), 'NEXUS_HEALTH_PROBE');
    }
  });
  it('caps session lifetime absolutely, never below the idle TTL (#582)', () => {
    assert.equal(loadConfig(baseEnv()).sessionMaxAgeSeconds, 604_800);
    assert.equal(
      loadConfig(baseEnv({ NEXUS_SESSION_MAX_AGE: '86400' })).sessionMaxAgeSeconds,
      86_400,
    );
    // Unset (or 0) follows a longer idle TTL rather than undercutting it.
    const longTtl = baseEnv({ NEXUS_SESSION_TTL: '2592000' });
    assert.equal(loadConfig(longTtl).sessionMaxAgeSeconds, 2_592_000);
    assert.equal(
      loadConfig({ ...longTtl, NEXUS_SESSION_MAX_AGE: '0' }).sessionMaxAgeSeconds,
      2_592_000,
    );
    expectConfigError(
      baseEnv({ NEXUS_SESSION_TTL: '43200', NEXUS_SESSION_MAX_AGE: '3600' }),
      'NEXUS_SESSION_MAX_AGE',
    );
    for (const value of ['-1', '31536001', '7d', '1e5']) {
      expectConfigError(baseEnv({ NEXUS_SESSION_MAX_AGE: value }), 'NEXUS_SESSION_MAX_AGE');
    }
  });

  it('applies every documented default', () => {
    const config = loadConfig(baseEnv());

    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8787);
    assert.equal(config.publicUrl, 'http://127.0.0.1:5173');
    assert.deepEqual(config.emailTemplateAllowedLinkHosts, []);
    assert.equal(config.trustedProxies, false);
    assert.equal(config.allowPrivateUpstreams, false);
    assert.equal(config.expectedDataPlanes, undefined);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.sessionTtlSeconds, 43_200);
    assert.equal(config.captchaEnforcement, 'enforced');
    assert.equal(config.db.driver, 'sqlite');
    assert.equal(config.db.sqlitePath, './data/nexus.sqlite');
    assert.equal(config.db.allowStandalone, false);
    assert.equal(config.edge.adminUrl, 'http://127.0.0.1:9000');
    assert.equal(config.edge.namespace, 'nexus');
    assert.equal(config.edge.jwtTtlSeconds, 60);
    assert.equal(config.edge.jwtIssuer, 'ferrum-edge');
    assert.equal(config.edge.jwtAudience, undefined);
    assert.equal(config.edge.gatewayPublicUrl, undefined);
    assert.equal(config.edge.maxCredentialsPerType, 2);
    assert.deepEqual(config.edge.rateLimit, {
      syncMode: 'local',
      redisUrl: undefined,
      redisTls: false,
    });
    assert.equal(config.smtp.port, 587);
    assert.equal(config.smtp.from, 'Ferrum Nexus <no-reply@example.com>');
  });

  describe('NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS', () => {
    it('accepts only exact hosts and normalizes case and surrounding whitespace', () => {
      const config = loadConfig(
        baseEnv({
          NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS: ' Assets.Example.test,docs.test:8443, ',
        }),
      );
      assert.deepEqual(config.emailTemplateAllowedLinkHosts, [
        'assets.example.test',
        'docs.test:8443',
      ]);
    });

    for (const value of [
      '*.test',
      'https://docs.test',
      'docs.test/x',
      'u@docs.test',
      'docs.test?x',
    ]) {
      it(`rejects ${value}`, () => {
        expectConfigError(
          baseEnv({ NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS: value }),
          'NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS',
        );
      });
    }
  });

  describe('FERRUM_GATEWAY_PUBLIC_URL', () => {
    it('normalises an origin and strips a trailing slash', () => {
      const config = loadConfig(
        baseEnv({ FERRUM_GATEWAY_PUBLIC_URL: 'https://api.example.com:8443/' }),
      );
      assert.equal(config.edge.gatewayPublicUrl, 'https://api.example.com:8443');
    });

    it('treats a blank value as unset', () => {
      assert.equal(
        loadConfig(baseEnv({ FERRUM_GATEWAY_PUBLIC_URL: '  ' })).edge.gatewayPublicUrl,
        undefined,
      );
    });

    for (const value of [
      'https://api.example.com/v1',
      'https://api.example.com?x=1',
      'https://user:pass@api.example.com',
      'ftp://api.example.com',
      'api.example.com',
    ]) {
      it(`rejects ${value}`, () => {
        expectConfigError(
          baseEnv({ FERRUM_GATEWAY_PUBLIC_URL: value }),
          'FERRUM_GATEWAY_PUBLIC_URL',
        );
      });
    }
  });

  describe('NEXUS_EMAIL_FROM', () => {
    it('defaults to a valid sender and keeps a valid one', () => {
      assert.equal(loadConfig(baseEnv()).smtp.from, 'Ferrum Nexus <no-reply@example.com>');
      assert.equal(
        loadConfig(baseEnv({ NEXUS_EMAIL_FROM: ' "Acme, Inc." <no-reply@acme.example> ' })).smtp
          .from,
        '"Acme, Inc." <no-reply@acme.example>',
      );
    });

    // Valid single mailboxes v1.0.0 delivered; startup keeps accepting them.
    for (const value of [
      'portal@acme.example (Acme Portal)',
      '"ops..desk"@acme.example',
      '"portal"@acme.example',
      'Desk <"p\u00f6rtal team"@acme.example>',
      '"Assistance\u00a0Nexus" <portal@acme.example>',
      'p\u00f6rtal@xn--ll-0ea.example',
      'p\u00f6rtal@l\u00b7l.example',
      'portal@\u4f8b\u3048\u3002\u30c6\u30b9\u30c8',
      'Portal <"ops\u00a0desk"@acme.example>',
      'Desk <"ops\\"desk"@acme.example>',
      '"back\\\\slash"@acme.example',
      '""@acme.example',
      '"desk ops.oncall"@acme.example',
    ]) {
      it(`accepts ${value}`, () => {
        assert.equal(loadConfig(baseEnv({ NEXUS_EMAIL_FROM: value })).smtp.from, value);
      });
    }

    // Nodemailer would send each of these with no `From:` header or a sender
    // every relay refuses (#789), so startup refuses them.
    for (const value of [
      'no-reply at example dot com',
      'Acme Portal',
      'Acme Portal <not an address',
      'Acme <no-reply@acme.example',
      'one@example.com, two@example.com',
      'Senders: one@example.com;',
      'portal@example.com/team',
      'portal@[IPv6:fe80::1%eth0]',
      // An unbracketed IPv4 address, which the IDNA encoder would also rewrite.
      'portal@192.0.2.1',
      'portal@0300.0.2.1',
      '. <portal@example.com>',
      'portal\ud800@example.com',
      // Spellings mail software disagrees on, refused by Nexus's grammar (#889).
      'a .b@acme.example',
      'portal @ acme.example',
      '"desk ops".oncall@acme.example',
      '".ops"@acme.example',
    ]) {
      it(`rejects ${JSON.stringify(value)}`, () => {
        expectConfigError(baseEnv({ NEXUS_EMAIL_FROM: value }), 'NEXUS_EMAIL_FROM');
      });
    }
  });

  it('requires NEXUS_SECRET_KEY and FERRUM_ADMIN_JWT_SECRET', () => {
    expectConfigError({ FERRUM_ADMIN_JWT_SECRET: SECRET }, 'NEXUS_SECRET_KEY');
    expectConfigError({ NEXUS_SECRET_KEY: SECRET }, 'FERRUM_ADMIN_JWT_SECRET');
  });

  it('rejects short secrets', () => {
    expectConfigError(baseEnv({ NEXUS_SECRET_KEY: 'too-short' }), 'at least 32 characters');
    expectConfigError(baseEnv({ FERRUM_ADMIN_JWT_SECRET: 'too-short' }), 'at least 32 characters');
  });

  it('leaves NEXUS_BOOTSTRAP_TOKEN unset by default and accepts a long one', () => {
    assert.equal(loadConfig(baseEnv()).bootstrapToken, undefined);
    assert.equal(
      loadConfig(baseEnv({ NEXUS_BOOTSTRAP_TOKEN: '   ' })).bootstrapToken,
      undefined,
      'blank means unset, so the entry point generates one',
    );
    assert.equal(
      loadConfig(baseEnv({ NEXUS_BOOTSTRAP_TOKEN: 'b'.repeat(64) })).bootstrapToken,
      'b'.repeat(64),
    );
  });

  it('leaves both gateway observability credentials unset by default', () => {
    const config = loadConfig(baseEnv({ FERRUM_METRICS_BEARER_TOKEN: '  ' }));
    assert.equal(config.edge.metricsBearerToken, undefined);
    assert.equal(config.edge.fleetReadJwtSecret, undefined);
  });

  it('accepts a metrics bearer token and a separate fleet-read key', () => {
    const config = loadConfig(
      baseEnv({
        FERRUM_METRICS_BEARER_TOKEN: ` ${'m'.repeat(40)} `,
        FERRUM_ADMIN_FLEET_READ_JWT_SECRET: 'v'.repeat(40),
      }),
    );
    assert.equal(config.edge.metricsBearerToken, 'm'.repeat(40), 'trimmed, as Edge trims it');
    assert.equal(config.edge.fleetReadJwtSecret, 'v'.repeat(40));
  });

  it('refuses a short or reused gateway observability credential', () => {
    expectConfigError(
      baseEnv({ FERRUM_METRICS_BEARER_TOKEN: 'short' }),
      'FERRUM_METRICS_BEARER_TOKEN must be at least 32 characters',
    );
    expectConfigError(
      baseEnv({ FERRUM_METRICS_BEARER_TOKEN: SECRET }),
      'FERRUM_METRICS_BEARER_TOKEN must not equal FERRUM_ADMIN_JWT_SECRET',
    );
    expectConfigError(
      baseEnv({ FERRUM_ADMIN_FLEET_READ_JWT_SECRET: 'short' }),
      'FERRUM_ADMIN_FLEET_READ_JWT_SECRET must be at least 32 characters',
    );
    // Never a claim-less token signed with the key that can mint `admin`.
    expectConfigError(
      baseEnv({ FERRUM_ADMIN_FLEET_READ_JWT_SECRET: SECRET }),
      'FERRUM_ADMIN_FLEET_READ_JWT_SECRET must differ from FERRUM_ADMIN_JWT_SECRET',
    );
  });

  it('rejects a short NEXUS_BOOTSTRAP_TOKEN', () => {
    // A guessable token is worse than none: it looks configured while leaving
    // the founding super_admin election open to anyone who can reach the port.
    expectConfigError(
      baseEnv({ NEXUS_BOOTSTRAP_TOKEN: 'sekret' }),
      'NEXUS_BOOTSTRAP_TOKEN must be at least 16 characters',
    );
  });

  it('allows plaintext http for loopback admin URLs', () => {
    for (const url of ['http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) {
      const config = loadConfig(baseEnv({ FERRUM_ADMIN_URL: url }));
      assert.ok(config.edge.adminUrl.startsWith('http://'));
    }
  });

  it('refuses plaintext http for a non-loopback admin URL', () => {
    expectConfigError(
      baseEnv({ FERRUM_ADMIN_URL: 'http://gateway.internal:9000' }),
      'FERRUM_ADMIN_ALLOW_INSECURE_HTTP',
    );
  });

  it('allows the insecure escape hatch when explicitly enabled', () => {
    const config = loadConfig(
      baseEnv({
        FERRUM_ADMIN_URL: 'http://gateway.internal:9000',
        FERRUM_ADMIN_ALLOW_INSECURE_HTTP: 'true',
      }),
    );
    assert.equal(config.edge.adminUrl, 'http://gateway.internal:9000');
  });

  it('accepts https for any host', () => {
    const config = loadConfig(baseEnv({ FERRUM_ADMIN_URL: 'https://gateway.example.com:9443/' }));
    assert.equal(config.edge.adminUrl, 'https://gateway.example.com:9443');
  });

  it('rejects an unknown database driver and a missing URL for remote drivers', () => {
    expectConfigError(
      baseEnv({ NEXUS_DB_DRIVER: 'cassandra' }),
      'sqlite, postgres, mysql, mongodb',
    );
    expectConfigError(baseEnv({ NEXUS_DB_DRIVER: 'postgres' }), 'NEXUS_DB_URL is required');
  });

  it('rejects an invalid namespace and an out-of-range JWT TTL', () => {
    expectConfigError(baseEnv({ FERRUM_NAMESPACE: '-bad-' }), 'FERRUM_NAMESPACE');
    expectConfigError(baseEnv({ FERRUM_ADMIN_JWT_TTL: '99999' }), 'FERRUM_ADMIN_JWT_TTL');
  });

  it('caps FERRUM_NAMESPACE at 128 characters', () => {
    // The MySQL namespace columns are VARCHAR(128); a longer value would pass
    // validation yet fail every publish on that adapter alone.
    const boundary = 'a'.repeat(128);
    assert.equal(loadConfig(baseEnv({ FERRUM_NAMESPACE: boundary })).edge.namespace, boundary);
    expectConfigError(baseEnv({ FERRUM_NAMESPACE: 'a'.repeat(129) }), 'at most 128 characters');
  });

  it('disables rate limiting in the test environment', () => {
    assert.equal(loadConfig(baseEnv({ NEXUS_ENV: 'test' })).rateLimitEnabled, false);
    assert.equal(loadConfig(baseEnv({ NEXUS_ENV: 'production' })).rateLimitEnabled, true);
  });

  it('reads the per-owner API quota, defaulting to 50 and honouring 0 as unlimited', () => {
    assert.equal(loadConfig(baseEnv()).maxApisPerOwner, DEFAULT_MAX_APIS_PER_OWNER);
    assert.equal(loadConfig(baseEnv({ NEXUS_MAX_APIS_PER_OWNER: '5' })).maxApisPerOwner, 5);
    // `0` is a meaningful value here, not "absent" — it turns the ceiling off —
    // so it must survive the blank-is-default coercion every other variable has.
    assert.equal(loadConfig(baseEnv({ NEXUS_MAX_APIS_PER_OWNER: '0' })).maxApisPerOwner, 0);
    assert.equal(
      loadConfig(baseEnv({ NEXUS_MAX_APIS_PER_OWNER: '  ' })).maxApisPerOwner,
      DEFAULT_MAX_APIS_PER_OWNER,
    );
    expectConfigError(baseEnv({ NEXUS_MAX_APIS_PER_OWNER: '-1' }), 'NEXUS_MAX_APIS_PER_OWNER');
    expectConfigError(baseEnv({ NEXUS_MAX_APIS_PER_OWNER: '2.5' }), 'NEXUS_MAX_APIS_PER_OWNER');
  });

  it('accepts only plain decimal integers (#339)', () => {
    assert.equal(loadConfig(baseEnv({ NEXUS_PORT: ' 8080 ' })).port, 8080);
    assert.equal(loadConfig(baseEnv({ NEXUS_PORT: '0' })).port, 0);
    assert.equal(loadConfig(baseEnv({ NEXUS_SMTP_PORT: '0025' })).smtp.port, 25);
    // `Number()` reads all of these as integers in range, so each used to be
    // accepted as a different value from the one written.
    for (const value of ['0x1F90', '1e3', '0b11', '0o17', '+5', '8_080', '80 80', '-0', '5.0']) {
      expectConfigError(baseEnv({ NEXUS_PORT: value }), 'NEXUS_PORT must be an integer');
      expectConfigError(
        baseEnv({ NEXUS_MAX_APIS_PER_OWNER: value }),
        'NEXUS_MAX_APIS_PER_OWNER must be an integer',
      );
    }
  });

  it('keeps a plain http(s) NEXUS_PUBLIC_URL and trims its trailing slash', () => {
    for (const [url, expected] of [
      ['https://portal.example.com/', 'https://portal.example.com'],
      ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
      ['HTTPS://Portal.Example.com/portal//', 'https://portal.example.com/portal'],
    ] as const) {
      assert.equal(loadConfig(baseEnv({ NEXUS_PUBLIC_URL: url })).publicUrl, expected);
    }
  });

  it('refuses a NEXUS_PUBLIC_URL that is not a plain http(s) origin (#339)', () => {
    for (const [url, needle] of [
      ['portal.example.com', 'must be an absolute URL'],
      ['ftp://portal.example.com', 'must use http:// or https://'],
      ['javascript:alert(1)', 'must use http:// or https://'],
      ['https://admin@portal.example.com', 'must not contain a username or password'],
      ['https://admin:secret@portal.example.com', 'must not contain a username or password'],
      ['https://portal.example.com/?tenant=a', 'must not contain a query string or fragment'],
      ['https://portal.example.com/?', 'must not contain a query string or fragment'],
      ['https://portal.example.com/#/home', 'must not contain a query string or fragment'],
      ['https://portal.example.com#', 'must not contain a query string or fragment'],
    ] as const) {
      expectConfigError(baseEnv({ NEXUS_PUBLIC_URL: url }), `NEXUS_PUBLIC_URL ${needle}`);
    }
  });

  it('treats blank optional variables as unset', () => {
    const config = loadConfig(
      baseEnv({ FERRUM_ADMIN_JWT_AUDIENCE: '   ', FERRUM_ADMIN_CA_FILE: '', NEXUS_SMTP_HOST: '' }),
    );
    assert.equal(config.edge.jwtAudience, undefined);
    assert.equal(config.edge.caFile, undefined);
    assert.equal(config.smtp.host, undefined);
  });

  it('parses booleans in every documented spelling', () => {
    assert.equal(
      loadConfig(baseEnv({ NEXUS_DB_ALLOW_STANDALONE: 'TRUE' })).db.allowStandalone,
      true,
    );
    assert.equal(
      loadConfig(baseEnv({ NEXUS_DB_ALLOW_STANDALONE: 'no' })).db.allowStandalone,
      false,
    );
    // The refusal names every accepted spelling, not just two of them (#846).
    expectConfigError(
      baseEnv({ NEXUS_DB_ALLOW_STANDALONE: 'maybe' }),
      'NEXUS_DB_ALLOW_STANDALONE must be one of 1, true, yes, on, 0, false, no, off',
    );
  });

  it('trusts no proxy unless one is named', () => {
    assert.equal(loadConfig(baseEnv()).trustedProxies, false);
    assert.equal(loadConfig(baseEnv({ NEXUS_TRUSTED_PROXIES: '  ' })).trustedProxies, false);
    assert.equal(loadConfig(baseEnv({ NEXUS_TRUSTED_PROXIES: '2' })).trustedProxies, 2);
    assert.deepEqual(
      loadConfig(baseEnv({ NEXUS_TRUSTED_PROXIES: '10.0.0.0/8, 192.168.1.7 ,loopback' }))
        .trustedProxies,
      ['10.0.0.0/8', '192.168.1.7', 'loopback'],
    );
  });

  it('keeps NEXUS_TRUST_PROXY=true as a deprecated one-hop alias', () => {
    assert.equal(loadConfig(baseEnv({ NEXUS_TRUST_PROXY: 'true' })).trustedProxies, 1);
    assert.equal(loadConfig(baseEnv({ NEXUS_TRUST_PROXY: 'false' })).trustedProxies, false);
    // The explicit variable wins when both are set.
    assert.equal(
      loadConfig(baseEnv({ NEXUS_TRUST_PROXY: 'true', NEXUS_TRUSTED_PROXIES: '3' })).trustedProxies,
      3,
    );
    // …and the alias no longer decides the cookie flag.
    assert.equal(
      loadConfig(baseEnv({ NEXUS_TRUST_PROXY: 'true', NEXUS_ENV: 'development' })).cookieSecure,
      false,
    );
  });

  it('rejects a trusted-proxy list that is neither a hop count nor addresses', () => {
    expectConfigError(baseEnv({ NEXUS_TRUSTED_PROXIES: 'true' }), 'NEXUS_TRUSTED_PROXIES');
    expectConfigError(baseEnv({ NEXUS_TRUSTED_PROXIES: '0' }), 'between 1 and 32');
    expectConfigError(
      baseEnv({ NEXUS_TRUSTED_PROXIES: '10.0.0.1,proxy.example.com' }),
      'proxy.example.com',
    );
  });

  it('accepts IPv4 and IPv6 addresses and CIDR blocks within their family bounds', () => {
    assert.deepEqual(trustedProxies('10.1.2.3/32, 10.0.0.0/8'), ['10.1.2.3/32', '10.0.0.0/8']);
    assert.deepEqual(trustedProxies('::1, 2001:db8::/32'), ['::1', '2001:db8::/32']);
    assert.deepEqual(trustedProxies('fd00::/128'), ['fd00::/128']);
    assert.deepEqual(trustedProxies('::ffff:1.2.3.4'), ['::ffff:1.2.3.4']);
    assert.deepEqual(trustedProxies('192.168.0.0/1'), ['192.168.0.0/1']);
    // `proxy-addr` matches its keywords case-sensitively, so they are
    // normalised rather than handed to Fastify as typed.
    assert.deepEqual(trustedProxies('Loopback,UNIQUELOCAL'), ['loopback', 'uniquelocal']);
  });

  it('rejects a trusted proxy that is not a real IP address (issue #348)', () => {
    for (const entry of [
      'deadbeef',
      '::::',
      '256.0.0.1',
      '10.0.0',
      '1.2.3.4.5',
      '2001:db8::g',
      'fe80::1%eth0',
      'loopback6',
    ]) {
      expectConfigError(
        baseEnv({ NEXUS_TRUSTED_PROXIES: `10.0.0.1, ${entry}` }),
        `NEXUS_TRUSTED_PROXIES.*\\(rejected: ${escapeRegExp(entry)}\\)`,
      );
    }
  });

  it('rejects a trusted-proxy prefix outside its address family (issue #348)', () => {
    for (const entry of [
      '10.0.0.1/999',
      '10.0.0.0/33',
      '10.0.0.0/0',
      '0.0.0.0/0',
      '2001:db8::/129',
      '::/0',
      '10.0.0.0/',
      '10.0.0.0/8a',
      '10.0.0.0/-1',
      '10.0.0.0/8/8',
      '10.0.0.0/255.0.0.0',
      '/8',
    ]) {
      expectConfigError(
        baseEnv({ NEXUS_TRUSTED_PROXIES: entry }),
        `NEXUS_TRUSTED_PROXIES.*\\(rejected: ${escapeRegExp(entry)}\\)`,
      );
    }
  });

  it('accepts only trusted-proxy lists Fastify itself can compile', async () => {
    // The configuration is the gate: a list it accepts must construct the
    // server, and the values it now refuses are ones Fastify refuses too.
    const trusted = trustedProxies(
      '10.1.2.3/32, 172.16.0.0/12, ::1, 2001:db8::/32, ::ffff:10.0.0.1, Loopback, uniquelocal',
    );
    assert.ok(Array.isArray(trusted));
    const app = Fastify({ trustProxy: trusted });
    await app.close();

    for (const entry of ['deadbeef', '::::', '10.0.0.1/999', '10.0.0.0/0', 'Loopback']) {
      assert.throws(() => Fastify({ trustProxy: [entry] }), Error, entry);
    }
  });

  it('defaults cookies to Secure everywhere but development', () => {
    assert.equal(loadConfig(baseEnv({ NEXUS_ENV: 'production' })).cookieSecure, true);
    assert.equal(loadConfig(baseEnv({ NEXUS_ENV: 'test' })).cookieSecure, true);
    assert.equal(loadConfig(baseEnv({ NEXUS_ENV: 'development' })).cookieSecure, false);
    assert.equal(
      loadConfig(baseEnv({ NEXUS_ENV: 'development', NEXUS_COOKIE_SECURE: 'true' })).cookieSecure,
      true,
    );
    assert.equal(
      loadConfig(baseEnv({ NEXUS_ENV: 'production', NEXUS_COOKIE_SECURE: 'off' })).cookieSecure,
      false,
    );
    expectConfigError(
      baseEnv({ NEXUS_COOKIE_SECURE: 'maybe' }),
      'NEXUS_COOKIE_SECURE must be one of 1, true, yes, on, 0, false, no, off',
    );
  });

  it('defaults rate-limit counters to local and takes a Redis endpoint', () => {
    const redis = loadConfig(
      baseEnv({
        FERRUM_RATE_LIMIT_SYNC_MODE: 'redis',
        FERRUM_RATE_LIMIT_REDIS_URL: 'rediss://cache.example.com:6380/1',
        FERRUM_RATE_LIMIT_REDIS_TLS: 'true',
      }),
    );
    assert.deepEqual(redis.edge.rateLimit, {
      syncMode: 'redis',
      redisUrl: 'rediss://cache.example.com:6380/1',
      redisTls: true,
    });

    // An endpoint left over from a previous experiment must not be stamped onto
    // plugin configs that say `local` — Edge would reject the combination.
    const local = loadConfig(baseEnv({ FERRUM_RATE_LIMIT_REDIS_URL: 'redis://127.0.0.1:6379/0' }));
    assert.equal(local.edge.rateLimit.syncMode, 'local');
    assert.equal(local.edge.rateLimit.redisUrl, undefined);
  });

  it('rejects an unknown sync mode, a missing endpoint and a non-Redis URL', () => {
    expectConfigError(
      baseEnv({ FERRUM_RATE_LIMIT_SYNC_MODE: 'memcached' }),
      'FERRUM_RATE_LIMIT_SYNC_MODE must be local or redis',
    );
    expectConfigError(
      baseEnv({ FERRUM_RATE_LIMIT_SYNC_MODE: 'redis' }),
      'FERRUM_RATE_LIMIT_REDIS_URL is required when FERRUM_RATE_LIMIT_SYNC_MODE=redis',
    );
    expectConfigError(
      baseEnv({
        FERRUM_RATE_LIMIT_SYNC_MODE: 'redis',
        FERRUM_RATE_LIMIT_REDIS_URL: 'https://cache.example.com',
      }),
      'FERRUM_RATE_LIMIT_REDIS_URL must be a redis:// or rediss:// URL',
    );
  });

  it('checks FERRUM_RATE_LIMIT_REDIS_URL whenever it is set, in local mode too (#821)', () => {
    // docs/operations.md: unused in `local` mode, but still validated.
    expectConfigError(
      baseEnv({
        FERRUM_RATE_LIMIT_SYNC_MODE: 'local',
        FERRUM_RATE_LIMIT_REDIS_URL: 'http://redis.example:6379',
      }),
      'FERRUM_RATE_LIMIT_REDIS_URL must be a redis:// or rediss:// URL',
    );
  });

  describe('NEXUS_CAPTCHA_ENFORCEMENT', () => {
    it('is enforced unless the operator spells out the break-glass value', () => {
      for (const value of [undefined, '', '  ', 'enforced', 'ENFORCED']) {
        assert.equal(
          loadConfig(baseEnv(value === undefined ? {} : { NEXUS_CAPTCHA_ENFORCEMENT: value }))
            .captchaEnforcement,
          'enforced',
        );
      }
      assert.equal(
        loadConfig(baseEnv({ NEXUS_CAPTCHA_ENFORCEMENT: ' Disabled ' })).captchaEnforcement,
        'disabled',
      );
    });

    // Deliberately not a boolean: `=0` or `=false` would sit one typo away from
    // turning the registration brake off for a portal open to the internet.
    for (const value of ['false', '0', 'off', 'no', 'none', 'yes']) {
      it(`refuses to read ${value} as an enforcement mode`, () => {
        expectConfigError(
          baseEnv({ NEXUS_CAPTCHA_ENFORCEMENT: value }),
          'NEXUS_CAPTCHA_ENFORCEMENT must be one of enforced, disabled',
        );
      });
    }
  });

  it('reads NEXUS_ALLOW_PRIVATE_UPSTREAMS as a boolean', () => {
    assert.equal(
      loadConfig(baseEnv({ NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'true' })).allowPrivateUpstreams,
      true,
    );
    expectConfigError(
      baseEnv({ NEXUS_ALLOW_PRIVATE_UPSTREAMS: 'sometimes' }),
      'NEXUS_ALLOW_PRIVATE_UPSTREAMS must be one of 1, true, yes, on, 0, false, no, off',
    );
  });

  it('reads NEXUS_EXPECTED_DATA_PLANES as an optional positive integer', () => {
    const expected = (value: string): number | undefined =>
      loadConfig(baseEnv({ NEXUS_EXPECTED_DATA_PLANES: value })).expectedDataPlanes;
    assert.equal(expected(''), undefined);
    assert.equal(expected('1'), 1);
    assert.equal(expected(' 12 '), 12);
    assert.equal(expected('1000000'), 1_000_000);
    // A typo is a startup error, never a silently different (or absent) inventory.
    for (const value of ['0', '-1', '1.5', '1e3', '0x10', '+3', 'three', '1000001']) {
      expectConfigError(
        baseEnv({ NEXUS_EXPECTED_DATA_PLANES: value }),
        'NEXUS_EXPECTED_DATA_PLANES must be a positive integer',
      );
    }
  });
});
