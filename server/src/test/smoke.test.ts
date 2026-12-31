/**
 * Cross-adapter behavioural suite.
 *
 * {@link runSmokeSuite} is written once against the {@link NexusStore} contract
 * and run against every adapter, so "the four adapters behave identically" is a
 * thing the test run proves rather than a thing the docs assert.
 *
 * - **sqlite** runs against `:memory:` unless `NEXUS_TEST_SKIP_SQLITE=true`
 *   (set only by CI's store-contract lanes, since `npm test` already runs it).
 * - **postgres / mysql / mongodb** run when `NEXUS_TEST_POSTGRES_URL`,
 *   `NEXUS_TEST_MYSQL_URL` or `NEXUS_TEST_MONGO_URL` is set, and are reported as
 *   skipped otherwise. Each one provisions a **throwaway database** with a
 *   random name and drops it afterwards, so pointing the variables at a real
 *   server never touches an existing database.
 *
 * The MongoDB URL must address a replica set (single-node is fine): the
 * rollback and nested-transaction cases exercise real multi-document
 * transactions, which a standalone `mongod` cannot provide.
 * `NEXUS_TEST_MONGO_STANDALONE_URL` opts into the separate check that a
 * standalone deployment is *rejected* at `init()` and that opted-in recovery
 * operations refuse before effects on the native non-atomic adapter.
 *
 * ```bash
 * NEXUS_TEST_POSTGRES_URL=postgres://postgres:pw@127.0.0.1:5432/postgres \
 * NEXUS_TEST_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/mysql \
 * NEXUS_TEST_MONGO_URL=mongodb://127.0.0.1:27017/?replicaSet=rs0 \
 *   npx tsx --test src/test/smoke.test.ts
 * ```
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { Collection, MongoClient, type Document } from 'mongodb';
import mysql from 'mysql2/promise';
import pg from 'pg';

import {
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_TOOLS,
  emptySpecChangeReport,
  mcpAllGroupForApi,
  mcpToolGroupForApi,
  aclGroupForApi,
  type PublishApiResponse,
  type CreateAccessRequestResponse,
  type ApproveAccessRequestResponse,
  type RequestGrantToolsResponse,
  type ApiSpecSummary,
  type DbDriver,
  type SpecChangeReport,
} from '@ferrum-nexus/shared';

import { buildTestApp } from './helpers.js';
import { createAuditService } from '../audit/service.js';
import { createCaptchaService } from '../auth/captcha.js';
import {
  createAuthService,
  SUPER_ADMIN_CLAIM_KEY,
  type AuthService,
  type RegisterInput,
  type RegisterResult,
  type RequestContext,
} from '../auth/service.js';
import { loadConfig } from '../config/index.js';
import {
  consumerReferencesFilter,
  latestMessagesPipeline,
  latestRequestsPipeline,
} from '../db/adapters/mongodb/index.js';
import {
  consumerReferencesSql,
  latestMessagesSql,
  latestRequestsSql,
} from '../db/adapters/sql-repos.js';
import { formatSql } from '../db/adapters/sql-common.js';
import { createStore } from '../db/index.js';
import type {
  ApiProxyReference,
  ApiSpecRecord,
  ConsumerRecord,
  EnqueueEmailInput,
  LeaseRepo,
  NexusStore,
  ThreadRecord,
  UserRecord,
} from '../db/store.js';
import { createCrypto } from '../lib/crypto.js';
import { isNexusError } from '../lib/errors.js';
import { isoInSeconds, newId, nowIso } from '../lib/ids.js';
import {
  createKeyedSerializer,
  SUPER_ADMIN_LOCK_CONFLICT_MESSAGE,
} from '../lib/keyed-serializer.js';
import { runAccountRecoveryContract } from './account-recovery-contract.js';
import { runApplicationDeletionContract } from './application-deletion-contract.js';
import { runApplicationViewerAuditContract } from './application-viewer-audit-contract.js';
import { runDisableRevokesResetLinksContract } from './disable-revokes-reset-links-contract.js';
import { runEdgeSecurityAdoptionContract } from './edge-security-adoption-contract.js';
import { faultInjectingStore } from './fault-injection.js';
import { runGatewayRecoveryAtomicityContract } from './gateway-recovery-atomicity-contract.js';
import { testCaptchaTransport } from './helpers.js';
import { runMcpMembershipContract } from './mcp-membership-contract.js';
import { runMessageBudgetContract } from './message-budget-contract.js';
import { runNulCharacterContract } from './nul-character-contract.js';
import { MYSQL_TEST_URL } from './mysql-test-url.js';
import { runMailLifecycleContract } from './mail-lifecycle-contract.js';
import { runOutboxFencingContract } from './outbox-fencing-contract.js';
import { runOutboxPriorityContract } from './outbox-priority-contract.js';
import { runPasswordChangeContract } from './password-change-contract.js';
import { runPasswordPolicyContract } from './password-policy-contract.js';
import { runPrivilegedAuditContract } from './privileged-audit-contract.js';
import { runRecoveryThrottleContract } from './recovery-throttle-contract.js';
import { runResetLifecycleContract } from './reset-lifecycle-contract.js';
import { runSealedOutboxContract } from './sealed-outbox-contract.js';
import { runSsoSettingsLockContract } from './sso-settings-lock-contract.js';
import { runSsoLinkSessionContract } from './sso-link-session-contract.js';
import { runSsoRetirementContract } from './sso-retirement-contract.js';
import { runSettingsTransactionContract } from './settings-transaction-contract.js';
import { runTeardownCancellationContract } from './teardown-cancellation-contract.js';
import { runTeardownFencingContract } from './teardown-fencing-contract.js';
import { runTeardownTransitionContract } from './teardown-transition-contract.js';
import { runTransactionContentionContract } from './transaction-contention-contract.js';

const HYPHENS = /-/g;
const ROLLBACK_AGENT_SELECTION = /rollback agent selection/;
const ABANDON = /abandon/;
const ROLLBACK_SUBSETS = /rollback subsets/;
const SETTLEMENT_INTERRUPTED = /settlement interrupted/;
const ROLL_BACK = /roll back/;
const LEASE_KEY = /Lease key/;
const BOOM = /boom/;
const INNER_BOOM = /inner boom/;
const INJECTED_FAILURE = /injected failure/;
const BIGINT = /BigInt/;
const STANDALONE = /standalone/i;
const ALLOW_STANDALONE_MENTION = /NEXUS_DB_ALLOW_STANDALONE/;
const IX_MESSAGES_THREAD_LATEST = /ix_messages_thread_latest/;
const IX_CONSUMERS_NAMESPACE_CREATED = /ix_consumers_namespace_created/;
/** `SORT_MERGE` of two index scans keeps their order and is no blocking sort. */
const BLOCKING_SORT = /"stage":"SORT"/;
const PG_REFERENCES_SCAN = /Index Scan Backward using ix_consumers_namespace_created/;
const PG_REFERENCES_SEEK = /Index Cond: .*created_at <= /;
const PG_SORT = /Sort/;

const SECRET = 'cross-adapter-smoke-secret-0123456789ab';

/** `NEXUS_BOOTSTRAP_TOKEN` the bootstrap cases run with. */
const BOOTSTRAP_TOKEN = 'smoke-bootstrap-token-0123456789abcdef';

/** Request context for service calls made straight from the suite. */
const ANONYMOUS_REQUEST: RequestContext = { ip: null, userAgent: null };

/**
 * The real auth service over `store`, as the composition root would build it.
 *
 * Each call gets its own keyed serializer — and therefore its own lease owner —
 * so two services over one store model two Nexus instances over one database.
 */
function authServiceOver(store: NexusStore): AuthService {
  const crypto = createCrypto(SECRET);
  return createAuthService({
    config: { ...testConfig(store.driver), bootstrapToken: BOOTSTRAP_TOKEN },
    store,
    crypto,
    audit: createAuditService(store),
    // The stub transport, so a suite that ever does configure CAPTCHA cannot
    // reach a real vendor from here either.
    captcha: createCaptchaService({ store, crypto, transport: testCaptchaTransport }),
    locks: createKeyedSerializer({
      leases: store.leases,
      conflictMessage: SUPER_ADMIN_LOCK_CONFLICT_MESSAGE,
    }),
  });
}

/**
 * A lease table that remembers the token each acquisition wrote and never
 * renews: the stalled holder the fence exists for (issue #384), and the token
 * a test needs to lapse that holder's row the way the TTL would.
 */
function stallingLeases(inner: LeaseRepo): { repo: LeaseRepo; tokens: Map<string, string> } {
  const tokens = new Map<string, string>();
  return {
    tokens,
    repo: {
      acquire: async (key, owner, expiresAt, now) => {
        const acquired = await inner.acquire(key, owner, expiresAt, now);
        if (acquired) tokens.set(key, owner);
        return acquired;
      },
      release: (key, owner) => inner.release(key, owner),
      renew: async () => false,
      verify: (key, owner) => inner.verify(key, owner),
      deleteExpired: (now) => inner.deleteExpired(now),
    },
  };
}

/** A registration that asks for `client` and carries the operator's token. */
function candidate(
  email: string,
  // `null` means "present no token": an explicit `undefined` would select the
  // default parameter and silently hand the candidate the operator's token.
  bootstrapToken: string | null = BOOTSTRAP_TOKEN,
): RegisterInput {
  return {
    email,
    password: 'correct-horse-battery-staple',
    display_name: 'Candidate',
    role: 'client',
    ...(bootstrapToken === null ? {} : { bootstrap_token: bootstrapToken }),
  };
}

/** A store plus whatever needs tearing down after the suite. */
interface SmokeTarget {
  store: NexusStore;
  teardown: () => Promise<void>;
  /**
   * Open a **second store over the same database** — its own pool, its own
   * transaction queue: two Nexus instances, as a deployment has. The contention
   * cases need one, because serialising bodies orders a single store object's
   * transactions and says nothing about the instance next to it. The caller
   * closes what this returns; the schema already exists.
   *
   * Absent for sqlite, which is one connection to `:memory:` and cannot have a
   * second instance at all.
   */
  peer?: () => Promise<NexusStore>;
}

/**
 * The connection URL the contract for `driver` is running against, so a config
 * built for a non-SQLite store validates: `loadConfig` requires `NEXUS_DB_URL`
 * for every driver but sqlite. Services built over a store never dial it —
 * they use the store they are handed — so any well-formed URL for the driver
 * is enough, and the lane's own URL is the honest one.
 */
function testDbUrl(driver: DbDriver): string {
  switch (driver) {
    case 'postgres':
      return process.env.NEXUS_TEST_POSTGRES_URL ?? '';
    case 'mysql':
      return MYSQL_TEST_URL ?? '';
    case 'mongodb':
      return process.env.NEXUS_TEST_MONGO_URL ?? '';
    default:
      return '';
  }
}

function testConfig(driver: DbDriver, url = testDbUrl(driver)): ReturnType<typeof loadConfig> {
  return loadConfig({
    NEXUS_SECRET_KEY: SECRET,
    FERRUM_ADMIN_JWT_SECRET: SECRET,
    NEXUS_ENV: 'test',
    NEXUS_DB_DRIVER: driver,
    NEXUS_DB_URL: url,
    NEXUS_SQLITE_PATH: ':memory:',
  });
}

/** A fresh, syntactically safe database name for a throwaway database. */
function throwawayDbName(): string {
  return `nexus_smoke_${randomUUID().replace(HYPHENS, '').slice(0, 16)}`;
}

/** Replace the database component of a connection URL. */
function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/* ── Targets ────────────────────────────────────────────────────────────── */

/** Open a second store over a database that has its schema; see {@link SmokeTarget.peer}. */
async function openPeer(config: ReturnType<typeof loadConfig>): Promise<NexusStore> {
  const store = createStore(config);
  try {
    await store.init();
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }
  return store;
}

async function sqliteTarget(): Promise<SmokeTarget> {
  const store = createStore(testConfig('sqlite'));
  try {
    await store.init();
    await store.migrate();
  } catch (error) {
    // A failed setup must release the pool, or the process never exits and the
    // failure detail is lost behind a timeout.
    await store.close().catch(() => undefined);
    throw error;
  }
  return { store, teardown: () => store.close() };
}

async function postgresTarget(adminUrl: string): Promise<SmokeTarget> {
  const database = throwawayDbName();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  await admin.end();

  const url = withDatabase(adminUrl, database);
  const store = createStore(testConfig('postgres', url));
  try {
    await store.init();
    await store.migrate();
  } catch (error) {
    // A failed setup must release the pool, or the process never exits and the
    // failure detail is lost behind a timeout.
    await store.close().catch(() => undefined);
    throw error;
  }

  return {
    store,
    peer: () => openPeer(testConfig('postgres', url)),
    teardown: async (): Promise<void> => {
      await store.close();
      const cleaner = new pg.Client({ connectionString: adminUrl });
      await cleaner.connect();
      await cleaner.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await cleaner.end();
    },
  };
}

async function mysqlTarget(adminUrl: string): Promise<SmokeTarget> {
  const database = throwawayDbName();
  const admin = await mysql.createConnection(adminUrl);
  await admin.query(`CREATE DATABASE \`${database}\``);
  await admin.end();

  const url = withDatabase(adminUrl, database);
  const store = createStore(testConfig('mysql', url));
  try {
    await store.init();
    await store.migrate();
  } catch (error) {
    // A failed setup must release the pool, or the process never exits and the
    // failure detail is lost behind a timeout.
    await store.close().catch(() => undefined);
    throw error;
  }

  return {
    store,
    peer: () => openPeer(testConfig('mysql', url)),
    teardown: async (): Promise<void> => {
      await store.close();
      const cleaner = await mysql.createConnection(adminUrl);
      await cleaner.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await cleaner.end();
    },
  };
}

async function mongoTarget(baseUrl: string, allowStandalone = false): Promise<SmokeTarget> {
  const database = throwawayDbName();
  const url = withDatabase(baseUrl, database);
  const baseConfig = testConfig('mongodb', url);
  const config = { ...baseConfig, db: { ...baseConfig.db, allowStandalone } };
  const store = createStore(config);
  try {
    await store.init();
    await store.migrate();
  } catch (error) {
    // A failed setup must release the pool, or the process never exits and the
    // failure detail is lost behind a timeout.
    await store.close().catch(() => undefined);
    throw error;
  }

  return {
    store,
    peer: () => openPeer(config),
    teardown: async (): Promise<void> => {
      await store.close();
      const cleaner = new MongoClient(withDatabase(baseUrl, database));
      try {
        await cleaner.connect();
        await cleaner.db(database).dropDatabase();
      } finally {
        await cleaner.close();
      }
    },
  };
}

/* ── The suite ──────────────────────────────────────────────────────────── */

/**
 * Every behaviour the {@link NexusStore} contract promises, exercised against
 * whatever `makeStore` returns.
 */
function runSmokeSuite(label: string, makeStore: () => Promise<SmokeTarget>): void {
  runAccountRecoveryContract(label, makeStore);
  runApplicationDeletionContract(label, makeStore);
  runApplicationViewerAuditContract(label, makeStore);
  runDisableRevokesResetLinksContract(label, makeStore);
  runEdgeSecurityAdoptionContract(label, makeStore);
  runGatewayRecoveryAtomicityContract(label, makeStore);
  runMcpMembershipContract(label, makeStore);
  runMessageBudgetContract(label, makeStore);
  runNulCharacterContract(label, makeStore);
  runMailLifecycleContract(label, makeStore);
  runOutboxFencingContract(label, makeStore);
  runOutboxPriorityContract(label, makeStore);
  runPasswordChangeContract(label, makeStore);
  runPasswordPolicyContract(label, makeStore);
  runPrivilegedAuditContract(label, makeStore);
  runRecoveryThrottleContract(label, makeStore);
  runResetLifecycleContract(label, makeStore);
  runSealedOutboxContract(label, makeStore);
  runSsoSettingsLockContract(label, makeStore);
  runSsoLinkSessionContract(label, makeStore);
  runSsoRetirementContract(label, makeStore);
  runSettingsTransactionContract(label, makeStore);
  runTeardownCancellationContract(label, makeStore);
  runTeardownFencingContract(label, makeStore);
  runTeardownTransitionContract(label, makeStore);
  runTransactionContentionContract(label, makeStore);
  describe(`store contract — ${label}`, () => {
    let target: SmokeTarget;
    let store: NexusStore;

    before(async () => {
      target = await makeStore();
      store = target.store;
    });

    after(async () => {
      await target.teardown();
    });

    /* ── helpers ──────────────────────────────────────────────────────── */

    async function makeUser(overrides: Partial<UserRecord> = {}): Promise<UserRecord> {
      return store.users.create({
        email: overrides.email ?? `${newId()}@example.test`,
        password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
        display_name: overrides.display_name ?? 'Test User',
        role: overrides.role ?? 'client',
        status: overrides.status ?? 'active',
        email_verified: overrides.email_verified ?? false,
        ...(overrides.org_id !== undefined ? { org_id: overrides.org_id } : {}),
        ...(overrides.created_at !== undefined ? { created_at: overrides.created_at } : {}),
      });
    }

    async function makeApi(
      ownerId: string,
      overrides: { requestable?: boolean; slug?: string } = {},
    ): Promise<{ id: string; slug: string }> {
      const slug = overrides.slug ?? `api-${newId().slice(0, 8)}`;
      const api = await store.apis.create({
        name: 'Smoke API',
        slug,
        owner_user_id: ownerId,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: overrides.requestable ?? true,
        auth_plugin: 'key_auth',
        status: 'published',
        visibility: 'public',
      });
      return { id: api.id, slug: api.slug };
    }

    /* ── schema ───────────────────────────────────────────────────────── */

    it('ensuring the schema is idempotent', async () => {
      await store.migrate();
      await store.migrate();
      const user = await makeUser();
      assert.ok(user.id, 'the schema is still usable after ensuring it again');
    });

    it('reports healthy', async () => {
      const health = await store.healthCheck();
      assert.equal(health.ok, true);
      assert.equal(health.error, null);
      assert.ok(health.latencyMs >= 0);
      assert.ok(['sqlite', 'postgres', 'mysql', 'mongodb'].includes(store.driver));
    });

    /* ── users ────────────────────────────────────────────────────────── */

    it('users: creates, lowercases the email, finds and updates', async () => {
      const created = await makeUser({
        email: `Mixed.Case-${newId().slice(0, 8)}@Example.Test`,
        display_name: 'Alice',
      });
      assert.equal(created.email, created.email.toLowerCase(), 'email is lowercased on write');
      assert.equal(created.email_verified, false, 'booleans cross the boundary as booleans');

      assert.deepEqual(await store.users.findById(created.id), created);
      assert.deepEqual(await store.users.findByEmail(created.email.toUpperCase()), created);
      assert.equal(await store.users.findByEmail('nobody@example.test'), null);
      assert.equal(await store.users.findById(newId()), null);

      const updated = await store.users.update(created.id, {
        display_name: 'Alice B',
        email_verified: true,
      });
      assert.equal(updated?.display_name, 'Alice B');
      assert.equal(updated?.email_verified, true, 'booleans survive the round trip');
      assert.equal(await store.users.update(newId(), { display_name: 'ghost' }), null);

      const many = await store.users.findManyByIds([created.id, newId()]);
      assert.equal(many.length, 1);
      assert.deepEqual(await store.users.findManyByIds([]), []);
    });

    it('users: rejects a duplicate email with CONFLICT, case-insensitively', async () => {
      const email = `dupe-${newId().slice(0, 8)}@example.test`;
      await makeUser({ email });
      await assert.rejects(
        () => makeUser({ email: email.toUpperCase() }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
    });

    it('users: counts active super admins, honouring the exclusion', async () => {
      const baseline = await store.users.countActiveSuperAdmins();
      const boss = await makeUser({ role: 'super_admin' });
      assert.equal(await store.users.countActiveSuperAdmins(), baseline + 1);
      assert.equal(await store.users.countActiveSuperAdmins(boss.id), baseline);

      await store.users.update(boss.id, { status: 'disabled' });
      assert.equal(await store.users.countActiveSuperAdmins(), baseline);
    });

    it('users: updateIfMatches applies only while the row still matches', async () => {
      const user = await makeUser({ role: 'super_admin' });

      assert.equal(
        await store.users.updateIfMatches(user.id, { role: 'admin' }, { role: 'client' }),
        null,
        'a stale expectation loses',
      );
      assert.equal(
        (await store.users.findById(user.id))?.role,
        'super_admin',
        'and writes nothing at all',
      );
      assert.equal(
        await store.users.updateIfMatches(newId(), {}, { role: 'client' }),
        null,
        'a missing row is a loss, not a throw',
      );
      assert.equal(
        await store.users.updateIfMatches(
          user.id,
          { status: 'active', password_hash: `${user.password_hash}-replaced` },
          { last_login_at: nowIso() },
        ),
        null,
        'a replaced password hash is a stale expectation too',
      );
      assert.equal((await store.users.findById(user.id))?.last_login_at, user.last_login_at);
      const touched = await store.users.updateIfMatches(
        user.id,
        { status: 'active', password_hash: user.password_hash },
        { last_login_at: '2030-01-01T00:00:00.000Z' },
      );
      assert.equal(touched?.last_login_at, '2030-01-01T00:00:00.000Z', 'the current hash matches');

      const won = await store.users.updateIfMatches(
        user.id,
        { role: 'super_admin', status: 'active' },
        { role: 'client', display_name: 'Demoted' },
      );
      assert.equal(won?.role, 'client');
      assert.equal(won?.display_name, 'Demoted');
      assert.deepEqual(await store.users.findById(user.id), won, 'the winner gets the stored row');
    });

    for (const transactional of [false, true]) {
      it(`users: matching no-ops and empty patches (transaction=${transactional})`, async (t) => {
        // Freeze Date so a same-value patch also leaves updated_at identical:
        // a changed-row count would be zero, but this is still a match.
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const user = await makeUser();
        const check = async (db: NexusStore): Promise<void> => {
          const expected = { role: user.role, status: user.status };
          assert.deepEqual(
            await db.users.updateIfMatches(user.id, expected, { status: user.status }),
            user,
          );
          t.mock.timers.tick(1000);
          assert.deepEqual(await db.users.updateIfMatches(user.id, expected, {}), user);
          for (const patch of [{}, { status: user.status }]) {
            assert.equal(
              await db.users.updateIfMatches(user.id, { role: 'provider' }, patch),
              null,
            );
            assert.equal(
              await db.users.updateIfMatches(user.id, { status: 'disabled' }, patch),
              null,
            );
            assert.equal(await db.users.updateIfMatches(newId(), {}, patch), null);
          }
          assert.deepEqual(await db.users.findById(user.id), user);
          const changed = await db.users.updateIfMatches(user.id, expected, { role: 'provider' });
          assert.deepEqual(changed, { ...user, role: 'provider', updated_at: nowIso() });
        };
        if (transactional) await store.transaction(check);
        else await check(store);
      });
    }

    it('users: the last-super-admin rule survives two demotions at once', async () => {
      // The invariant here is "never fewer active super admins than the suite
      // started with, plus one", which keeps the test independent of whatever
      // else the suite has created.
      const baseline = await store.users.countActiveSuperAdmins();

      /**
       * The shape `users.updateUser` and god mode's `disable-user` both use:
       * count and conditional write inside one transaction body. Counting
       * outside one is what let two administrators demote each other and leave
       * the portal with none.
       */
      async function demote(target: UserRecord): Promise<'demoted' | 'refused'> {
        return store.transaction(async (tx) => {
          if ((await tx.users.countActiveSuperAdmins(target.id)) <= baseline) return 'refused';
          const updated = await tx.users.updateIfMatches(
            target.id,
            { role: target.role, status: target.status },
            { role: 'client' },
          );
          return updated ? 'demoted' : 'refused';
        });
      }

      const first = await makeUser({ role: 'super_admin' });
      const second = await makeUser({ role: 'super_admin' });
      assert.deepEqual(
        (await Promise.all([demote(first), demote(second)])).sort(),
        ['demoted', 'refused'],
        'serialised transaction bodies let exactly one demotion through',
      );
      assert.equal(
        await store.users.countActiveSuperAdmins(),
        baseline + 1,
        'and the survivor is still there',
      );

      // Leave the count as this test found it.
      await store.users.update(first.id, { role: 'client' });
      await store.users.update(second.id, { role: 'client' });
      assert.equal(await store.users.countActiveSuperAdmins(), baseline);
    });

    it('users: filters, paginates and reports the unpaginated total', async () => {
      const marker = `filter-${newId().slice(0, 8)}`;
      for (let i = 0; i < 5; i += 1) {
        await makeUser({ display_name: `${marker} ${i}`, role: 'provider' });
      }
      const first = await store.users.list(
        { q: marker, role: 'provider' },
        { limit: 2, offset: 0 },
      );
      assert.equal(first.items.length, 2);
      assert.equal(first.total, 5, 'total ignores pagination');

      const last = await store.users.list({ q: marker }, { limit: 2, offset: 4 });
      assert.equal(last.items.length, 1);

      assert.equal(await store.users.count({ q: marker }), 5);
      assert.equal((await store.users.listRecipients({ q: marker })).length, 5);
      assert.equal(
        (await store.users.listRecipients({ q: marker, roles: ['client'] })).length,
        0,
        'the roles filter is an IN list',
      );
      assert.equal(
        (await store.users.listRecipients({ q: marker, ids: [] })).length,
        0,
        'an empty id list matches nothing',
      );
      assert.equal((await store.users.list({ q: marker, email_verified: true })).total, 0);
    });

    it('users: touches last_login_at without rewriting the row', async () => {
      const user = await makeUser();
      const at = nowIso();
      await store.users.touchLastLogin(user.id, at);
      const reloaded = await store.users.findById(user.id);
      assert.equal(reloaded?.last_login_at, at);
      assert.equal(reloaded?.display_name, user.display_name);
    });

    /* ── organizations ────────────────────────────────────────────────── */

    it('organizations: unique case-insensitive names, lookup and update', async () => {
      const name = `Acme-${newId().slice(0, 8)}`;
      const org = await store.organizations.create({ name, description: 'first' });
      assert.deepEqual(await store.organizations.findById(org.id), org);

      await assert.rejects(
        () => store.organizations.create({ name: name.toLowerCase() }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      const renamed = await store.organizations.create({ name: `Other-${newId().slice(0, 8)}` });
      const updated = await store.organizations.update(renamed.id, { description: 'second' });
      assert.equal(updated?.description, 'second');

      const member = await makeUser({ org_id: org.id });
      assert.equal((await store.users.list({ org_id: org.id })).total, 1);
      assert.equal(
        (await store.users.list({ org_id: null })).total >= 1,
        true,
        'a null org filter matches unaffiliated users',
      );
      assert.equal(member.org_id, org.id);

      assert.ok((await store.organizations.list({ limit: 100 })).total >= 2);
      const searched = await store.organizations.list({ q: name.slice(0, 5), limit: 10 });
      assert.ok(searched.items.some((entry) => entry.id === org.id));
    });

    for (const transactional of [false, true]) {
      it(`an API delete clears thread references, as ON DELETE SET NULL does (transaction=${transactional})`, async () => {
        // Issue #340: the SQL schemas declare `message_threads.api_id` ON
        // DELETE SET NULL; MongoDB has no foreign keys, so its adapter has to
        // clear it itself.
        const member = await makeUser();
        const bystander = await makeUser();
        const provider = await makeUser({ role: 'provider' });
        const api = await makeApi(provider.id);
        const kept = await makeApi(provider.id);
        const thread = await store.threads.create({
          subject: `About ${api.slug}`,
          api_id: api.id,
          created_by: member.id,
          participant_a: member.id,
          participant_b: provider.id,
        });
        const other = await store.threads.create({
          subject: `About ${kept.slug}`,
          api_id: kept.id,
          created_by: bystander.id,
          participant_a: bystander.id,
          participant_b: provider.id,
        });

        const remove = async (db: NexusStore): Promise<void> => {
          assert.equal(await db.apis.delete(api.id), true);
        };
        if (transactional) await store.transaction(remove);
        else await remove(store);

        // Exactly the reference is cleared: nothing else about either row moves.
        assert.deepEqual(await store.threads.findById(thread.id), { ...thread, api_id: null });
        assert.deepEqual(await store.threads.findById(other.id), other, 'other threads are kept');
      });
    }

    /* ── sessions ─────────────────────────────────────────────────────── */

    it('sessions: create, hash lookup, sliding expiry and deletion', async () => {
      const user = await makeUser();
      const session = await store.sessions.create({
        token_hash: `hash-${newId()}`,
        user_id: user.id,
        csrf_token: 'csrf',
        expires_at: isoInSeconds(60),
        ip: '127.0.0.1',
        user_agent: 'smoke',
      });
      assert.deepEqual(await store.sessions.findByTokenHash(session.token_hash), session);

      const later = isoInSeconds(600);
      await store.sessions.touch(session.id, later);
      assert.equal((await store.sessions.findById(session.id))?.expires_at, later);

      await assert.rejects(
        () =>
          store.sessions.create({
            token_hash: session.token_hash,
            user_id: user.id,
            csrf_token: 'csrf',
            expires_at: isoInSeconds(60),
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      assert.equal(await store.sessions.delete(session.id), true);
      assert.equal(await store.sessions.findByTokenHash(session.token_hash), null);
      assert.equal(await store.sessions.delete(session.id), false);
    });

    it('sessions: findByTokenHashWithUser returns the session and its current account', async () => {
      const user = await makeUser({ role: 'provider' });
      const session = await store.sessions.create({
        token_hash: `joined-${newId()}`,
        user_id: user.id,
        csrf_token: 'csrf',
        // Expired on purpose: the read reports rows, the caller judges them.
        expires_at: isoInSeconds(-60),
        ip: '127.0.0.1',
        user_agent: 'smoke',
      });
      const read = () => store.sessions.findByTokenHashWithUser(session.token_hash);
      assert.deepEqual(await read(), { session, user: await store.users.findById(user.id) });

      // Always current: nothing is remembered between two reads.
      const disabled = await store.users.update(user.id, { status: 'disabled', role: 'client' });
      assert.equal(disabled?.status, 'disabled');
      assert.deepEqual(await read(), { session, user: disabled });
      assert.deepEqual(
        await store.transaction((tx) => tx.sessions.findByTokenHashWithUser(session.token_hash)),
        { session, user: disabled },
      );

      assert.equal(await store.sessions.findByTokenHashWithUser(`missing-${newId()}`), null);
      await store.sessions.delete(session.id);
      assert.equal(await read(), null);

      // Only MongoDB, which has no foreign keys, can hold a session without
      // its account; that is a different answer from no session at all.
      if (store.driver === 'mongodb') {
        const orphan = await store.sessions.create({
          token_hash: `orphan-${newId()}`,
          user_id: newId(),
          csrf_token: 'csrf',
          expires_at: isoInSeconds(60),
        });
        assert.deepEqual(await store.sessions.findByTokenHashWithUser(orphan.token_hash), {
          session: orphan,
          user: null,
        });
        await store.sessions.delete(orphan.id);
      }
    });

    it('sessions: bulk deletion by user and by expiry', async () => {
      const user = await makeUser();
      for (let i = 0; i < 3; i += 1) {
        await store.sessions.create({
          token_hash: `expired-${newId()}`,
          user_id: user.id,
          csrf_token: 'csrf',
          expires_at: isoInSeconds(-10),
        });
      }
      assert.equal(await store.sessions.deleteExpired(nowIso()), 3);

      await store.sessions.create({
        token_hash: `live-${newId()}`,
        user_id: user.id,
        csrf_token: 'csrf',
        expires_at: isoInSeconds(600),
      });
      assert.equal(await store.sessions.deleteForUser(user.id), 1);

      // Set-based termination for several accounts at once, across batches:
      // live accounts sit in the first batch, at its boundary and in the last.
      const others = [await makeUser(), await makeUser(), await makeUser()];
      const tokens = new Map<string, string>();
      for (const account of [user, ...others]) {
        const token = `many-${newId()}`;
        tokens.set(account.id, token);
        await store.sessions.create({
          token_hash: token,
          user_id: account.id,
          csrf_token: 'csrf',
          expires_at: isoInSeconds(600),
        });
      }
      const bystander = await makeUser();
      await store.sessions.create({
        token_hash: `bystander-${newId()}`,
        user_id: bystander.id,
        csrf_token: 'csrf',
        expires_at: isoInSeconds(600),
      });
      const absent = (count: number): string[] => Array.from({ length: count }, () => newId());
      const [first, second, third] = others;
      assert.ok(first && second && third);
      const ids = [user.id, ...absent(498), first.id, second.id, ...absent(300), third.id];
      assert.equal(ids.indexOf(first.id), 499, 'the last id of the first batch of 500');
      assert.equal(ids.indexOf(second.id), 500, 'the first id of the second batch');
      assert.equal(await store.sessions.deleteForUsers(ids), 4);
      for (const token of tokens.values()) {
        assert.equal(await store.sessions.findByTokenHash(token), null);
      }
      assert.equal(await store.sessions.deleteForUsers([]), 0);
      assert.equal(await store.sessions.deleteForUser(bystander.id), 1);
    });

    /* ── apis and specs ───────────────────────────────────────────────── */

    it('apis: structured rate limits, slug uniqueness and filters', async () => {
      const owner = await makeUser({ role: 'provider' });
      const slug = `billing-${newId().slice(0, 8)}`;
      const api = await store.apis.create({
        name: 'Billing',
        slug,
        description: 'Invoices and payments',
        owner_user_id: owner.id,
        ferrum_proxy_id: `proxy-${newId().slice(0, 8)}`,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        rate_limit: { limit: 60, window_seconds: 60 },
        status: 'published',
        visibility: 'public',
      });
      assert.deepEqual(
        api.rate_limit,
        { limit: 60, window_seconds: 60 },
        'structured columns cross the boundary parsed',
      );
      assert.equal(api.requestable, true);

      assert.deepEqual(await store.apis.findBySlug(slug.toUpperCase()), api);

      await assert.rejects(
        () => makeApi(owner.id, { slug: slug.toUpperCase() }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      const cleared = await store.apis.update(api.id, { rate_limit: null });
      assert.equal(cleared?.rate_limit, null);

      // Two APIs with no proxy id must coexist — the uniqueness rule is partial.
      const bare1 = await makeApi(owner.id);
      const bare2 = await makeApi(owner.id);
      assert.notEqual(bare1.id, bare2.id);

      assert.deepEqual(await store.apis.listIdsByOwner(owner.id).then((ids) => ids.length), 3);
      assert.equal((await store.apis.list({ q: 'invoices' })).total, 1);
      assert.equal(await store.apis.count({ owner_user_id: owner.id, requestable: true }), 3);
      assert.equal((await store.apis.list({ ids: [api.id] })).total, 1);
      assert.equal((await store.apis.findManyByIds([api.id, bare1.id])).length, 2);

      assert.equal(await store.apis.delete(bare2.id), true);
      assert.equal(await store.apis.delete(bare2.id), false);
    });

    it('apis: agent selections default off and survive transactions on every adapter', async () => {
      const owner = await makeUser();
      const reference = await makeApi(owner.id);
      assert.equal((await store.apis.findById(reference.id))?.agents, null);
      const agents = {
        operations: [
          { path: '/items', method: 'GET' as const, name: 'items', description: 'List items' },
        ],
      };
      await store.transaction(async (tx) => {
        const saved = await tx.apis.update(reference.id, { agents });
        assert.deepEqual(saved?.agents, agents);
      });
      assert.deepEqual((await store.apis.findById(reference.id))?.agents, agents);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.apis.update(reference.id, { agents: null });
          throw new Error('rollback agent selection');
        }),
        ROLLBACK_AGENT_SELECTION,
      );
      assert.deepEqual((await store.apis.findById(reference.id))?.agents, agents);
      await store.apis.update(reference.id, { agents: null });
      assert.equal((await store.apis.findById(reference.id))?.agents, null);
    });

    it('apis: round-trips the recorded upstream and the CORS policy', async () => {
      const owner = await makeUser({ role: 'provider' });
      const cors = { allowed_origins: ['https://app.example.com'], allow_credentials: true };
      const api = await store.apis.create({
        name: 'Fronted',
        slug: `fronted-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        upstream_url: 'https://billing.example.com:8443/v2',
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        cors,
        status: 'published',
        visibility: 'public',
      });
      assert.equal(api.upstream_url, 'https://billing.example.com:8443/v2');
      assert.deepEqual(api.cors, cors, 'the CORS policy crosses the boundary parsed');
      assert.deepEqual(await store.apis.findById(api.id), api);

      const moved = await store.apis.update(api.id, {
        upstream_url: 'http://other.example.com:8080/base',
        cors: {
          allowed_origins: ['https://a.example.com', 'https://b.example.com'],
          allow_credentials: false,
        },
      });
      assert.equal(moved?.upstream_url, 'http://other.example.com:8080/base');
      assert.deepEqual(moved?.cors, {
        allowed_origins: ['https://a.example.com', 'https://b.example.com'],
        allow_credentials: false,
      });

      const cleared = await store.apis.update(api.id, { upstream_url: null, cors: null });
      assert.equal(cleared?.upstream_url, null);
      assert.equal(cleared?.cors, null);

      // Omitting both on create leaves them NULL rather than defaulting.
      const bare = await store.apis.findById((await makeApi(owner.id)).id);
      assert.equal(bare?.upstream_url, null);
      assert.equal(bare?.cors, null);
    });

    it('apis: round-trips the proxy runtime settings', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await store.apis.create({
        name: 'Tuned',
        slug: `tuned-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        allowed_methods: ['GET', 'POST', 'OPTIONS'],
        timeouts: { connect_ms: 1_000, read_ms: 2_000, write_ms: 3_000 },
        circuit_breaker: true,
        status: 'published',
        visibility: 'public',
      });
      assert.deepEqual(api.allowed_methods, ['GET', 'POST', 'OPTIONS'], 'order is preserved');
      assert.deepEqual(api.timeouts, { connect_ms: 1_000, read_ms: 2_000, write_ms: 3_000 });
      assert.equal(api.circuit_breaker, true, 'the flag crosses the boundary as a boolean');
      assert.deepEqual(await store.apis.findById(api.id), api);

      const narrowed = await store.apis.update(api.id, {
        allowed_methods: ['GET'],
        timeouts: { connect_ms: 250, read_ms: 500, write_ms: 750 },
      });
      assert.deepEqual(narrowed?.allowed_methods, ['GET']);
      assert.deepEqual(narrowed?.timeouts, { connect_ms: 250, read_ms: 500, write_ms: 750 });
      assert.equal(narrowed?.circuit_breaker, true, 'an untouched column is left alone');

      const cleared = await store.apis.update(api.id, {
        allowed_methods: null,
        timeouts: null,
        circuit_breaker: false,
      });
      assert.equal(cleared?.allowed_methods, null);
      assert.equal(cleared?.timeouts, null);
      assert.equal(cleared?.circuit_breaker, false);

      // A row created without these settings reads
      // back as "no restriction, gateway defaults, no breaker".
      const bare = await store.apis.findById((await makeApi(owner.id)).id);
      assert.equal(bare?.allowed_methods, null);
      assert.equal(bare?.timeouts, null);
      assert.equal(bare?.circuit_breaker, false);
    });

    it('apis: round-trips the OpenAPI enforcement level', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await store.apis.create({
        name: 'Enforced',
        slug: `enforced-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        spec_enforcement: 'routes',
        status: 'published',
        visibility: 'public',
      });
      assert.equal(api.spec_enforcement, 'routes');
      assert.deepEqual(await store.apis.findById(api.id), api);

      const relaxed = await store.apis.update(api.id, { spec_enforcement: 'docs_only' });
      assert.equal(relaxed?.spec_enforcement, 'docs_only');

      const untouched = await store.apis.update(api.id, { version: '2.0.0' });
      assert.equal(untouched?.spec_enforcement, 'docs_only', 'an untouched column is left alone');

      // A row created without an enforcement setting reads
      // back as "the document is catalog metadata only".
      const bare = await store.apis.findById((await makeApi(owner.id)).id);
      assert.equal(bare?.spec_enforcement, 'docs_only');
    });

    it('apis: round-trips the gateway deployment state and filters on it', async () => {
      const owner = await makeUser({ role: 'provider' });
      const deployed = await store.apis.create({
        name: 'Deployed',
        slug: `deployed-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        status: 'published',
        visibility: 'public',
      });
      // The default is what every row created by a publish that landed reads
      // back as; nothing has to pass it.
      assert.equal(deployed.gateway_state, 'deployed');

      const flagged = await store.apis.update(deployed.id, {
        ferrum_proxy_id: null,
        gateway_state: 'repair_required',
      });
      assert.equal(flagged?.gateway_state, 'repair_required');
      assert.deepEqual(await store.apis.findById(deployed.id), flagged);

      const untouched = await store.apis.update(deployed.id, { version: '3.0.0' });
      assert.equal(
        untouched?.gateway_state,
        'repair_required',
        'an untouched column is left alone',
      );

      // What the reconciliation pass counts on every run, in every dialect.
      const others = await makeApi(owner.id);
      assert.equal(
        await store.apis.count({ namespace: 'nexus', gateway_state: 'repair_required' }),
        1,
      );
      const listed = await store.apis.list({ gateway_state: 'repair_required' }, { limit: 50 });
      assert.ok(listed.items.every((row) => row.gateway_state === 'repair_required'));
      assert.ok(listed.items.some((row) => row.id === deployed.id));
      assert.ok(!listed.items.some((row) => row.id === others.id));
      assert.equal(await store.apis.count({ namespace: 'nowhere' }), 0, 'namespace narrows too');

      const restored = await store.apis.update(deployed.id, { gateway_state: 'deployed' });
      assert.equal(restored?.gateway_state, 'deployed');
      assert.equal(
        await store.apis.count({ namespace: 'nexus', gateway_state: 'repair_required' }),
        0,
      );
    });

    it('apis: listProxyReferences pages one namespace’s proxy references, newest first', async () => {
      const owner = await makeUser({ role: 'provider' });
      const namespace = `refs-${newId().slice(0, 8)}`;
      const seed = async (
        proxyId: string | null,
        ageSeconds: number,
        overrides: { id?: string; namespace?: string; created_at?: string } = {},
      ) =>
        store.apis.create({
          name: 'Reference',
          slug: `ref-${newId()}`,
          owner_user_id: owner.id,
          ferrum_proxy_id: proxyId,
          namespace,
          version: '1.0.0',
          spec_format: 'openapi',
          requestable: true,
          auth_plugin: 'key_auth',
          status: 'published',
          visibility: 'public',
          created_at: isoInSeconds(-ageSeconds),
          ...overrides,
        });

      const [lowId, highId] = [newId(), newId()].sort() as [string, string];
      const oldest = await seed(newId(), 90);
      const at = isoInSeconds(-60);
      const low = await seed(newId(), 60, { id: lowId, created_at: at });
      const high = await seed(newId(), 60, { id: highId, created_at: at });
      const newest = await seed(newId(), 10);
      // None of these is a reference of this namespace.
      await seed(null, 5);
      await seed('', 4);
      await seed(newId(), 3, { namespace: `${namespace}-other` });

      const expected = [newest, high, low, oldest].map((api) => ({
        id: api.id,
        slug: api.slug,
        ferrum_proxy_id: api.ferrum_proxy_id,
        created_at: api.created_at,
      }));
      assert.deepEqual(await store.apis.listProxyReferences({ namespace, limit: 50 }), expected);

      // One row at a time, across the tie: every row once, in the same order.
      const walked: ApiProxyReference[] = [];
      for (;;) {
        const [next] = await store.apis.listProxyReferences({
          namespace,
          limit: 1,
          before: walked.at(-1),
        });
        if (!next) break;
        walked.push(next);
        assert.ok(walked.length <= expected.length, 'the walk ends');
      }
      assert.deepEqual(walked, expected);

      // A cleared reference leaves the walk.
      await store.apis.update(newest.id, { ferrum_proxy_id: null });
      assert.deepEqual(
        await store.apis.listProxyReferences({ namespace, limit: 50 }),
        expected.slice(1),
      );
    });

    it('apis: visible_to paginates and counts the rows one viewer may browse', async () => {
      const owner = await makeUser({ role: 'provider' });
      const stranger = await makeUser();
      const marker = newId().slice(0, 8);

      async function seed(
        ownerId: string,
        overrides: {
          status?: 'published' | 'retired';
          visibility?: 'public' | 'internal' | 'private';
          name?: string;
        },
      ): Promise<string> {
        const api = await store.apis.create({
          name: overrides.name ?? `Viewer ${marker}`,
          slug: `viewer-${marker}-${newId().slice(0, 8)}`,
          owner_user_id: ownerId,
          namespace: 'nexus',
          version: '1.0.0',
          spec_format: 'openapi',
          requestable: true,
          auth_plugin: 'key_auth',
          status: overrides.status ?? 'published',
          visibility: overrides.visibility ?? 'public',
        });
        return api.id;
      }

      const openApi = await seed(owner.id, {});
      const unlisted = await seed(owner.id, { visibility: 'internal' });
      const retired = await seed(owner.id, { status: 'retired' });
      const granted = await seed(owner.id, { visibility: 'internal' });
      const ownedByStranger = await seed(stranger.id, {
        visibility: 'internal',
        name: `Own ${marker}`,
      });

      const authorized = await seed(owner.id, { visibility: 'private' });
      const viaApplication = await seed(owner.id, { visibility: 'private', status: 'retired' });
      const revoked = await seed(owner.id, { visibility: 'private' });
      const someoneElses = await seed(owner.id, { visibility: 'private' });

      const bystander = await makeUser();
      const application = await store.applications.create({
        owner_user_id: stranger.id,
        name: `Viewer ${marker}`,
        description: 'Visibility fixture',
        status: 'active',
      });
      const grant = (
        apiId: string,
        userId: string,
        overrides: { application_id?: string; status?: 'active' | 'revoked' } = {},
      ) =>
        store.grants.create({
          api_id: apiId,
          user_id: userId,
          acl_group: aclGroupForApi(apiId),
          status: 'active',
          granted_by: owner.id,
          ...overrides,
        });
      const accountGrant = await grant(granted, stranger.id);
      // Held twice, by the account and by its application: still one row.
      await grant(granted, stranger.id, { application_id: application.id });
      await grant(viaApplication, stranger.id, { application_id: application.id });
      await grant(revoked, stranger.id, { status: 'revoked' });
      await grant(someoneElses, bystander.id);
      await store.apiViewers.upsert({
        api_id: someoneElses,
        user_id: bystander.id,
        granted_by: owner.id,
      });
      await store.apiViewers.upsert({
        api_id: authorized,
        user_id: stranger.id,
        granted_by: owner.id,
      });

      const clause = {
        user_id: stranger.id,
        open_status: 'published' as const,
        open_visibilities: ['public' as const],
      };
      // Scope every read to this test's own rows: the suite shares one database.
      const mine = { q: marker, visible_to: clause };

      const listed = await store.apis.list(mine, { limit: 50 });
      assert.deepEqual(
        new Set(listed.items.map((api) => api.id)),
        new Set([openApi, granted, ownedByStranger, authorized, viaApplication]),
        'owned, granted, authorized and published-public rows pass; the rest do not',
      );
      assert.equal(listed.items.length, 5, 'a row admitted twice over is listed once');
      assert.equal(listed.total, 5, 'total counts the filtered set, not the table');
      assert.equal(await store.apis.count(mine), 5, 'count applies the same clause');
      for (const hidden of [unlisted, retired, revoked, someoneElses]) {
        assert.ok(!listed.items.some((api) => api.id === hidden));
      }

      // The clause narrows a page rather than being applied after it: one row
      // per page, walked to the end, yields each permitted row exactly once.
      const walked: string[] = [];
      for (let offset = 0; offset < 6; offset += 1) {
        const step = await store.apis.list(mine, { limit: 1, offset });
        assert.equal(step.total, 5, 'every page reports the same filtered total');
        walked.push(...step.items.map((api) => api.id));
      }
      assert.deepEqual(
        walked,
        listed.items.map((api) => api.id),
        'paging walks the same rows in the same order, each once, and nothing extra',
      );

      // …and it ANDs with the other filters rather than widening them.
      assert.equal(
        (await store.apis.list({ ...mine, visibility: 'internal' })).total,
        2,
        'a visibility filter still cannot reveal a row the viewer may not browse',
      );
      assert.equal(
        (await store.apis.list({ ...mine, q: `Own ${marker}` })).total,
        1,
        'search composes with the viewer clause',
      );
      assert.equal(
        (await store.apis.list({ ...mine, visible_to: { ...clause, open_visibilities: [] } }))
          .total,
        4,
        'an empty visibility list leaves only owned, granted and authorized rows',
      );
      assert.equal(
        (await store.transaction((tx) => tx.apis.list(mine, { limit: 50 }))).total,
        5,
        'the same rows inside a transaction',
      );

      // Standing is read by the query itself, so losing it hides the row at once.
      await store.grants.updateIfStatus(accountGrant.id, 'active', { status: 'revoked' });
      assert.equal(
        await store.apis.count({ ...mine, ids: [granted] }),
        1,
        'the application’s stays',
      );
      await store.apiViewers.delete(authorized, stranger.id);
      assert.equal(await store.apis.count({ ...mine, ids: [authorized] }), 0);

      // Somebody with no standing at all sees the published public row alone.
      const nobody = { ...clause, user_id: (await makeUser()).id };
      assert.deepEqual(
        (await store.apis.list({ ...mine, visible_to: nobody })).items.map((api) => api.id),
        [openApi],
      );
    });

    it('applications: creates, renames, scopes by owner and enforces unique names', async () => {
      const owner = await makeUser({ role: 'client' });
      const stranger = await makeUser({ role: 'client' });
      const marker = newId().slice(0, 8);

      const app = await store.applications.create({
        owner_user_id: owner.id,
        name: `Billing ${marker}`,
        description: 'Invoicing integration',
        status: 'active',
      });
      assert.equal(app.status, 'active');
      assert.deepEqual(await store.applications.findById(app.id), app);

      // Unique per owner, and only per owner.
      await assert.rejects(
        () =>
          store.applications.create({
            owner_user_id: owner.id,
            name: `BILLING ${marker}`,
            status: 'active',
          }),
        (error: unknown) => (error as { code?: string }).code === 'CONFLICT',
      );
      const elsewhere = await store.applications.create({
        owner_user_id: stranger.id,
        name: `Billing ${marker}`,
        status: 'active',
      });
      assert.equal(elsewhere.owner_user_id, stranger.id);

      const disabled = await store.applications.update(app.id, { status: 'disabled' });
      assert.equal(disabled?.status, 'disabled');
      assert.equal(
        (await store.applications.list({ owner_user_id: owner.id, status: 'active' })).total,
        0,
      );
      assert.equal(await store.applications.count({ owner_user_id: owner.id }), 1);
      assert.equal((await store.applications.list({ q: marker })).total, 2);
      assert.deepEqual(
        (await store.applications.findManyByIds([app.id, elsewhere.id]))
          .map((row) => row.id)
          .sort(),
        [app.id, elsewhere.id].sort(),
      );

      assert.equal(await store.applications.delete(app.id), true);
      assert.equal(await store.applications.findById(app.id), null);
    });

    it('applications: grouped grant and credential counts per application', async () => {
      const provider = await makeUser({ role: 'provider' });
      const client = await makeUser({ role: 'client' });
      const apis = [
        await makeApi(provider.id),
        await makeApi(provider.id),
        await makeApi(provider.id),
      ];
      const busy = await store.applications.create({
        owner_user_id: client.id,
        name: `Busy ${newId().slice(0, 8)}`,
        status: 'active',
      });
      const idle = await store.applications.create({
        owner_user_id: client.id,
        name: `Idle ${newId().slice(0, 8)}`,
        status: 'active',
      });

      // `busy` holds two active grants and a revoked one; the account holds one
      // of its own, which no application's count may include.
      const grantsOfBusy = await Promise.all(
        apis.map((api) =>
          store.grants.create({
            api_id: api.id,
            user_id: client.id,
            application_id: busy.id,
            acl_group: `nexus:api:${api.id}:approved`,
            status: 'active',
            granted_by: provider.id,
          }),
        ),
      );
      await store.grants.update(grantsOfBusy[2]!.id, { status: 'revoked' });
      await store.grants.create({
        api_id: apis[0]!.id,
        user_id: client.id,
        acl_group: `nexus:api:${apis[0]!.id}:approved`,
        status: 'active',
        granted_by: provider.id,
      });

      const credential = (applicationId: string | null, status: 'active' | 'revoked') =>
        store.credentials.create({
          user_id: client.id,
          application_id: applicationId,
          ferrum_consumer_id: `consumer-${applicationId ?? client.id}`,
          credential_type: 'keyauth',
          ferrum_credential_id: `keyauth:${newId()}`,
          fingerprint: `fp-${newId()}`,
          last4: 'cnt1',
          status,
        });
      await credential(busy.id, 'active');
      await credential(busy.id, 'revoked');
      await credential(idle.id, 'revoked');
      await credential(null, 'active');

      const unknown = newId();
      const ids = [busy.id, idle.id, unknown];
      const grants = await store.grants.countByApplications(ids, 'active');
      assert.deepEqual(
        Object.fromEntries(grants),
        { [busy.id]: 2, [idle.id]: 0, [unknown]: 0 },
        'every id asked for is a key, zero included; account-scoped rows are not counted',
      );
      assert.deepEqual(
        Object.fromEntries(await store.grants.countByApplications([busy.id], 'revoked')),
        { [busy.id]: 1 },
      );

      const credentials = await store.credentials.countByApplications(ids, 'active');
      assert.deepEqual(Object.fromEntries(credentials), {
        [busy.id]: 1,
        [idle.id]: 0,
        [unknown]: 0,
      });
      assert.deepEqual(
        Object.fromEntries(await store.credentials.countByApplications(ids, 'revoked')),
        { [busy.id]: 1, [idle.id]: 1, [unknown]: 0 },
      );

      // The grouped read agrees with the per-row count it replaces.
      for (const id of [busy.id, idle.id]) {
        assert.equal(
          grants.get(id),
          await store.grants.count({ application_id: id, status: 'active' }),
        );
        assert.equal(
          credentials.get(id),
          await store.credentials.count({ application_id: id, status: 'active' }),
        );
      }

      assert.equal((await store.grants.countByApplications([], 'active')).size, 0);
      assert.equal((await store.credentials.countByApplications([], 'active')).size, 0);
    });

    it('applications: scopes grants, requests, credentials and consumers by identity', async () => {
      const provider = await makeUser({ role: 'provider' });
      const client = await makeUser({ role: 'client' });
      const api = await makeApi(provider.id);
      const app = await store.applications.create({
        owner_user_id: client.id,
        name: `Scoped ${newId().slice(0, 8)}`,
        status: 'active',
      });

      // The same API, approved for two identities of one account. The partial
      // unique index is over `(api_id, user_id, COALESCE(application_id, ''))`,
      // so both are allowed — and a second grant for either identity is not.
      const accountGrant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: provider.id,
      });
      assert.equal(accountGrant.application_id, null, 'the default is the account itself');
      const appGrant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        application_id: app.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: provider.id,
      });
      assert.equal(appGrant.application_id, app.id);
      for (const scope of [undefined, app.id]) {
        await assert.rejects(
          () =>
            store.grants.create({
              api_id: api.id,
              user_id: client.id,
              ...(scope === undefined ? {} : { application_id: scope }),
              acl_group: `nexus:api:${api.id}:approved`,
              status: 'active',
              granted_by: provider.id,
            }),
          (error: unknown) => (error as { code?: string }).code === 'CONFLICT',
          `a second active grant for ${scope ?? 'the account'} is refused`,
        );
      }

      // `null` is a value in these filters, not "unfiltered".
      assert.equal(
        (await store.grants.findActiveByApiAndUser(api.id, client.id))?.id,
        accountGrant.id,
      );
      assert.equal(
        (await store.grants.findActiveByApiAndUser(api.id, client.id, app.id))?.id,
        appGrant.id,
      );
      assert.deepEqual(
        (await store.grants.listActiveByUser(client.id, null)).map((row) => row.id),
        [accountGrant.id],
      );
      assert.deepEqual(
        (await store.grants.listActiveByUser(client.id, app.id)).map((row) => row.id),
        [appGrant.id],
      );
      assert.equal(
        (await store.grants.listActiveByUser(client.id)).length,
        2,
        'omitting the scope returns every identity’s',
      );
      assert.equal(await store.grants.count({ application_id: app.id, status: 'active' }), 1);

      // One open request per API and identity, with the same COALESCE rule.
      const accountRequest = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: 'account',
        status: 'pending',
      });
      const appRequest = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        application_id: app.id,
        justification: 'application',
        status: 'pending',
      });
      assert.equal(
        (await store.accessRequests.findPendingByApiAndUser(api.id, client.id))?.id,
        accountRequest.id,
      );
      assert.equal(
        (await store.accessRequests.findPendingByApiAndUser(api.id, client.id, app.id))?.id,
        appRequest.id,
      );
      await assert.rejects(
        () =>
          store.accessRequests.create({
            api_id: api.id,
            user_id: client.id,
            application_id: app.id,
            justification: 'again',
            status: 'pending',
          }),
        (error: unknown) => (error as { code?: string }).code === 'CONFLICT',
      );

      // One consumer per identity per namespace, again with the same rule.
      const accountConsumer = await store.consumers.create({
        user_id: client.id,
        namespace: 'nexus',
        ferrum_consumer_id: `consumer-${newId().slice(0, 8)}`,
        ferrum_username: `nexus-user-${client.id}`,
      });
      const appConsumer = await store.consumers.create({
        user_id: client.id,
        application_id: app.id,
        namespace: 'nexus',
        ferrum_consumer_id: `consumer-${newId().slice(0, 8)}`,
        ferrum_username: `nexus-app-${app.id}`,
      });
      assert.equal(
        (await store.consumers.findByUserAndNamespace(client.id, 'nexus'))?.id,
        accountConsumer.id,
      );
      assert.equal(
        (await store.consumers.findByUserAndNamespace(client.id, 'nexus', app.id))?.id,
        appConsumer.id,
      );
      assert.equal((await store.consumers.list({ user_id: client.id })).total, 2);
      assert.equal(
        (await store.consumers.list({ user_id: client.id, application_id: null })).total,
        1,
      );

      const credential = await store.credentials.create({
        user_id: client.id,
        application_id: app.id,
        ferrum_consumer_id: appConsumer.ferrum_consumer_id,
        credential_type: 'keyauth',
        ferrum_credential_id: `${appConsumer.ferrum_consumer_id}/credentials/keyauth`,
        fingerprint: `fp-${newId()}`,
        last4: 'abcd',
        status: 'active',
      });
      assert.equal(credential.application_id, app.id);
      assert.equal(
        (await store.credentials.list({ user_id: client.id, application_id: app.id })).total,
        1,
      );
      assert.equal(
        (await store.credentials.list({ user_id: client.id, application_id: null })).total,
        0,
      );

      // Deleting the application cascades every scoped row and its mapping.
      assert.equal(await store.applications.delete(app.id), true);
      assert.deepEqual(await store.grants.listActiveByUser(client.id, app.id), []);
      assert.equal((await store.consumers.list({ user_id: client.id })).total, 1);
      assert.equal((await store.credentials.list({ user_id: client.id })).total, 0);
      assert.equal(
        (await store.grants.findActiveByApiAndUser(api.id, client.id))?.id,
        accountGrant.id,
        'the account’s own access is untouched',
      );
    });

    it('apiViewers: authorizes, lists, resolves and revokes documentation access', async () => {
      const owner = await makeUser({ role: 'provider' });
      const partner = await makeUser({ role: 'client' });
      const other = await makeUser({ role: 'client' });
      const api = await makeApi(owner.id);
      const second = await makeApi(owner.id);

      const authorized = await store.apiViewers.upsert({
        api_id: api.id,
        user_id: partner.id,
        granted_by: owner.id,
        note: 'Design partner',
      });
      assert.equal(authorized.note, 'Design partner');
      assert.deepEqual(await store.apiViewers.find(api.id, partner.id), authorized);
      assert.equal(await store.apiViewers.find(api.id, other.id), null);

      // Upsert, not create: re-inviting somebody refreshes the row rather than
      // raising a conflict, and keeps the moment they were first authorized.
      const refreshed = await store.apiViewers.upsert({
        api_id: api.id,
        user_id: partner.id,
        granted_by: owner.id,
        note: 'Renewed',
      });
      assert.equal(refreshed.id, authorized.id);
      assert.equal(refreshed.created_at, authorized.created_at);
      assert.equal(refreshed.note, 'Renewed');
      assert.equal((await store.apiViewers.list({ api_id: api.id })).total, 1);

      await store.apiViewers.upsert({ api_id: second.id, user_id: partner.id, granted_by: null });
      const both = [api.id, second.id];
      const resolve = (userId: string, apiIds: string[]) =>
        store.apiViewers.listApiIdsByUser(userId, apiIds);
      assert.deepEqual(
        (await resolve(partner.id, [api.id, api.id, second.id, newId()])).sort(),
        [api.id, second.id].sort(),
        'each once, whatever was asked for twice',
      );
      assert.deepEqual(await resolve(partner.id, [second.id]), [second.id], 'only the ids asked');
      assert.deepEqual(await resolve(partner.id, []), []);
      assert.deepEqual(await resolve(other.id, both), []);

      const byUser = await store.apiViewers.list({ user_id: partner.id }, { limit: 50 });
      assert.equal(byUser.total, 2);

      assert.equal(await store.apiViewers.delete(api.id, other.id), false);
      assert.equal(await store.apiViewers.delete(api.id, partner.id), true);
      assert.deepEqual(await resolve(partner.id, both), [second.id]);
      assert.equal(await store.apiViewers.deleteByApi(second.id), 1);
      assert.deepEqual(await resolve(partner.id, both), []);
    });

    it('apis: filters the rows one viewer may browse by authorization as well as grant', async () => {
      const owner = await makeUser({ role: 'provider' });
      const viewer = await makeUser({ role: 'client' });
      const slug = newId().slice(0, 8);
      const secret = await store.apis.create({
        name: 'Confidential',
        slug: `private-${slug}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        status: 'published',
        visibility: 'private',
      });
      assert.equal(secret.visibility, 'private');

      const clause = {
        user_id: viewer.id,
        open_status: 'published' as const,
        open_visibilities: ['public' as const],
      };
      const hidden = await store.apis.list({ visible_to: clause }, { limit: 50 });
      assert.ok(!hidden.items.some((row) => row.id === secret.id), 'private stays out');
      assert.equal(await store.apis.count({ visible_to: clause, ids: [secret.id] }), 0);

      await store.apiViewers.upsert({
        api_id: secret.id,
        user_id: viewer.id,
        granted_by: owner.id,
      });
      const shown = await store.apis.list({ visible_to: clause }, { limit: 50 });
      assert.ok(
        shown.items.some((row) => row.id === secret.id),
        'authorization admits it',
      );
      // The count applies the same clause, so pagination totals agree.
      assert.equal(await store.apis.count({ visible_to: clause, ids: [secret.id] }), 1);
    });

    it('apiSpecs: keeps exactly one current revision per API', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);

      const v1 = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: 'openapi: 3.0.0',
        parsed_title: 'V1',
        is_current: true,
      });
      const v2 = await store.apiSpecs.create({
        api_id: api.id,
        version: '2',
        raw_spec: 'openapi: 3.1.0',
        is_current: true,
      });
      assert.equal(
        (await store.apiSpecs.findCurrentByApi(api.id))?.id,
        v2.id,
        'creating a current revision demotes the previous one',
      );

      await store.apiSpecs.setCurrent(api.id, v1.id);
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.id, v1.id);
      assert.equal((await store.apiSpecs.list({ api_id: api.id })).total, 2);
      assert.equal((await store.apiSpecs.list({ api_id: api.id, is_current: true })).total, 1);
      assert.equal((await store.apiSpecs.findById(v1.id))?.parsed_title, 'V1');

      assert.equal(await store.apiSpecs.deleteByApi(api.id), 2);
    });

    it('apiSpecs: two instances publishing at once keep the newest revision current', async (t) => {
      if (!target.peer) return t.skip('one connection: two bodies cannot contend');
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const publish = (repos: NexusStore, version: string) =>
        repos.apiSpecs.create({
          api_id: api.id,
          version,
          raw_spec: `openapi: 3.1.0 # ${version}`,
          is_current: true,
        });
      await publish(store, '1');
      const peer = await target.peer();
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        let peerPublished = (): void => {};
        const published = new Promise<void>((resolve) => {
          peerPublished = resolve;
        });
        const first = peer.transaction(async (tx) => {
          const revision = await publish(tx, '2');
          peerPublished();
          await gate;
          return revision;
        });
        await Promise.race([published, first]);

        // Demoting revision 1 blocks on the peer's uncommitted demotion of it
        // (MongoDB instead retries on the write conflict) until the gate opens.
        let settled = false;
        const second = Promise.allSettled([store.transaction((tx) => publish(tx, '3'))]).then(
          ([result]) => {
            settled = true;
            return result;
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(settled, false, 'the two transactions overlap');
        release();

        const accepted = [(await first).id];
        const outcome = await second;
        // The engine decides whether the second lands after the first or is
        // refused. It may not be lost, nor leave an older revision current.
        if (outcome.status === 'fulfilled') {
          accepted.push(outcome.value.id);
        } else {
          const reason: unknown = outcome.reason;
          assert.ok(isNexusError(reason) && reason.code === 'CONFLICT', String(reason));
        }
        const { items } = await store.apiSpecs.list({ api_id: api.id });
        assert.equal(items.length, 1 + accepted.length, 'accepted revisions, and no other');
        const highest = items.reduce((top, spec) =>
          spec.revision_seq > top.revision_seq ? spec : top,
        );
        assert.equal(highest.id, accepted.at(-1));
        assert.deepEqual(
          items.filter((spec) => spec.is_current).map((spec) => spec.id),
          [highest.id],
          'the highest committed revision is the only current one',
        );
      } finally {
        release();
        await peer.close();
      }
    });

    it('apiSpecs: creating a current revision writes only it and the one it replaces', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const then = '2026-01-01T00:00:00.000Z';
      const publish = (repos: NexusStore, version: string, at?: string) =>
        repos.apiSpecs.create({
          api_id: api.id,
          version,
          raw_spec: `openapi: 3.1.0 # ${version}`,
          is_current: true,
          ...(at ? { created_at: at } : {}),
        });
      const first = await publish(store, '1', then);
      await publish(store, '2', then);
      const oldest = await store.apiSpecs.findById(first.id);
      assert.ok(oldest);
      assert.equal(oldest.is_current, false);
      assert.equal(oldest.updated_at, then);

      const third = await publish(store, '3');
      assert.equal(third.is_current, true);
      assert.deepEqual(await store.apiSpecs.findById(third.id), third);
      assert.deepEqual(
        await store.apiSpecs.findById(first.id),
        oldest,
        'older history is untouched',
      );
      const page = await store.apiSpecs.list({ api_id: api.id });
      assert.deepEqual(
        page.items.map((spec) => [spec.version, spec.is_current]),
        [
          ['3', true],
          ['2', false],
          ['1', false],
        ],
      );
      assert.equal(page.items[1]?.updated_at, third.updated_at, 'the replaced one is stamped');
    });

    it('apiSpecs: pruning clears only the links to the revisions it drops', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const other = await makeApi(owner.id);
      const add = (apiId: string, version: string, restored: string | null = null) =>
        store.apiSpecs.create({
          api_id: apiId,
          version,
          raw_spec: 'openapi: 3.1.0',
          is_current: true,
          rolled_back_from_id: restored,
        });
      const otherFirst = await add(other.id, '1');
      const otherBack = await add(other.id, '2', otherFirst.id);
      const [v1, v2, v3] = [await add(api.id, '1'), await add(api.id, '2'), await add(api.id, '3')];
      const toV1 = await add(api.id, '4', v1.id);
      const toV2 = await add(api.id, '5', v2.id);
      const toV3 = await add(api.id, '6', v3.id);
      const link = async (id: string) => (await store.apiSpecs.findById(id))?.rolled_back_from_id;

      // Rolled back with its transaction, links included.
      await assert.rejects(
        store.transaction(async (tx) => {
          assert.equal(await tx.apiSpecs.pruneHistory(api.id, 3), 2);
          assert.equal((await tx.apiSpecs.findById(toV1.id))?.rolled_back_from_id, null);
          throw new Error('roll back');
        }),
        ROLL_BACK,
      );
      assert.equal(await link(toV1.id), v1.id);

      assert.equal(await store.apiSpecs.pruneHistory(api.id, 3), 2, 'the two oldest go at once');
      assert.equal(await link(toV1.id), null);
      assert.equal(await link(toV2.id), null);
      assert.equal(await link(toV3.id), v3.id, 'a link to a kept revision stays');
      assert.equal(await link(otherBack.id), otherFirst.id, "another API's links stay");
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.id, toV3.id);
    });

    it('apiSpecs: records the author and the revision a rollback restored', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);

      const original = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: 'openapi: 3.1.0',
        is_current: true,
        created_by: owner.id,
      });
      assert.equal(original.created_by, owner.id);
      assert.equal(original.rolled_back_from_id, null);

      const replacement = await store.apiSpecs.create({
        api_id: api.id,
        version: '2',
        raw_spec: 'openapi: 3.1.0 # v2',
        is_current: true,
      });
      // Both columns are optional: a revision written without them reads back
      // as an unattributed upload rather than failing.
      assert.equal(replacement.created_by, null);
      assert.equal(replacement.rolled_back_from_id, null);

      const rolledBack = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: original.raw_spec,
        is_current: true,
        created_by: owner.id,
        rolled_back_from_id: original.id,
      });
      assert.equal(rolledBack.rolled_back_from_id, original.id);
      assert.deepEqual(await store.apiSpecs.findById(rolledBack.id), rolledBack);
      assert.equal(
        (await store.apiSpecs.findById(original.id))?.rolled_back_from_id,
        null,
        'the restored revision’s own row is never rewritten',
      );

      // Provenance, not a dependency: retention drops the target and the link
      // goes to `null` rather than blocking the delete.
      assert.equal(await store.apiSpecs.pruneHistory(api.id, 1), 1, 'only the original goes');
      assert.equal(await store.apiSpecs.findById(original.id), null);
      assert.equal((await store.apiSpecs.findById(rolledBack.id))?.rolled_back_from_id, null);
    });

    it('apiSpecs: a revision that fails to insert leaves the previous one current', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);

      const current = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: 'openapi: 3.0.0',
        is_current: true,
      });

      // Demoting the old revision and inserting the new one is one swap, so it
      // has to be one transaction. Pinning an id that already exists makes the
      // insert half fail; without a transaction the demotion has already
      // landed and the API is left with no current spec at all.
      await assert.rejects(
        () =>
          store.apiSpecs.create({
            id: current.id,
            api_id: api.id,
            version: '2',
            raw_spec: 'openapi: 3.1.0',
            is_current: true,
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      const still = await store.apiSpecs.findCurrentByApi(api.id);
      assert.equal(still?.id, current.id, 'the failed swap rolled back in full');
      assert.equal((await store.apiSpecs.list({ api_id: api.id })).total, 1);
    });

    it('apiSpecs: pruneHistory drops the oldest revisions and never the current one', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const other = await makeApi(owner.id);

      // Explicit stamps only so the rows are distinguishable when a failure is
      // printed: retention is by `revision_seq`, which is publication order
      // whatever the clock did (see the tie test below).
      for (let n = 1; n <= 5; n += 1) {
        await store.apiSpecs.create({
          api_id: api.id,
          version: `${n}`,
          raw_spec: `openapi: 3.1.0 # ${n}`,
          created_at: `2026-01-0${n}T00:00:00.000Z`,
          is_current: n === 5,
        });
      }
      await store.apiSpecs.create({
        api_id: other.id,
        version: 'other',
        raw_spec: 'openapi: 3.1.0',
        created_at: '2026-01-01T00:00:00.000Z',
        is_current: false,
      });

      const versions = async (apiId: string): Promise<string[]> =>
        (await store.apiSpecs.list({ api_id: apiId })).items.map((spec) => spec.version);

      assert.equal(await store.apiSpecs.pruneHistory(api.id, 2), 2);
      assert.deepEqual(await versions(api.id), ['5', '4', '3']);
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.version, '5');
      assert.equal(
        await store.apiSpecs.pruneHistory(api.id, 2),
        0,
        'a second pass removes nothing',
      );

      // Even asked to keep no history at all, the current revision stays: it is
      // never a candidate, which is what makes the caller's rollback data safe.
      assert.equal(await store.apiSpecs.pruneHistory(api.id, 0), 2);
      assert.deepEqual(await versions(api.id), ['5']);
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.version, '5');

      assert.deepEqual(await versions(other.id), ['other'], "another API's history is untouched");
      assert.equal(await store.apiSpecs.pruneHistory(api.id, 10), 0, 'an empty history is a no-op');
    });

    it('apiSpecs: orders and prunes by publication order when timestamps tie', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);

      // Issue #270: every revision in the same millisecond, with ids that sort
      // *against* publication order. Ordering by `created_at DESC, id DESC`
      // then listed history ahead of the current revision and let retention
      // delete the newer rows of the tie; `revision_seq` is the order instead.
      const at = '2026-09-17T00:00:00.000Z';
      const ids = [
        '99999999-0000-4000-8000-000000000000',
        '88888888-0000-4000-8000-000000000000',
        '77777777-0000-4000-8000-000000000000',
        '66666666-0000-4000-8000-000000000000',
        '55555555-0000-4000-8000-000000000000',
      ];
      for (let n = 1; n <= 5; n += 1) {
        const created = await store.apiSpecs.create({
          id: ids[n - 1]!,
          api_id: api.id,
          version: `${n}`,
          raw_spec: `openapi: 3.1.0 # ${n}`,
          created_at: at,
          is_current: true,
        });
        assert.equal(created.revision_seq, n, 'the store numbers revisions as they are published');
        // Exactly what `updateSpec` does: prune in the same breath as the
        // revision that displaced the old current one.
        await store.apiSpecs.pruneHistory(api.id, 2);
      }

      const page = await store.apiSpecs.list({ api_id: api.id });
      assert.equal(page.total, 3);
      assert.deepEqual(
        page.items.map((spec) => ({
          version: spec.version,
          current: spec.is_current,
          seq: spec.revision_seq,
        })),
        [
          { version: '5', current: true, seq: 5 },
          { version: '4', current: false, seq: 4 },
          { version: '3', current: false, seq: 3 },
        ],
        'the current revision leads, then the two most recently published',
      );

      // A rollback hands the flag back to an older revision: it still leads.
      await store.apiSpecs.setCurrent(api.id, ids[3]!);
      assert.deepEqual(
        (await store.apiSpecs.list({ api_id: api.id })).items.map((spec) => spec.version),
        ['4', '5', '3'],
      );

      // The sequence keeps climbing across a rollback, so the next revision
      // still sorts above every revision published before it.
      const next = await store.apiSpecs.create({
        api_id: api.id,
        version: '6',
        raw_spec: 'openapi: 3.1.0 # 6',
        created_at: at,
        is_current: true,
      });
      assert.equal(next.revision_seq, 6);
      assert.deepEqual(
        (await store.apiSpecs.list({ api_id: api.id })).items.map((spec) => spec.version),
        ['6', '5', '4', '3'],
      );
    });

    it('apiSpecs: summary reads are the full reads without the document', async (t) => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const document = `openapi: 3.1.0 # ${'x'.repeat(4096)}`;
      const v1 = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: document,
        parsed_title: 'V1',
        is_current: true,
        created_by: owner.id,
      });
      const v2 = await store.apiSpecs.create({
        api_id: api.id,
        version: '2',
        raw_spec: document,
        parsed_version: '2.0.0',
        is_current: true,
      });
      await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: document,
        is_current: true,
        rolled_back_from_id: v1.id,
      });
      // A rollback of the flag, so the current revision is not the newest.
      await store.apiSpecs.setCurrent(api.id, v2.id);

      // Exactly what the presenters used to send: the record minus the two
      // store-only fields, key order included.
      const strip = ({ raw_spec: _raw, revision_seq: _seq, ...rest }: ApiSpecRecord) => rest;
      const sameShape = (actual: ApiSpecSummary | undefined, expected: ApiSpecSummary): void => {
        assert.ok(actual);
        assert.deepEqual(actual, expected);
        assert.deepEqual(Object.keys(actual), Object.keys(expected));
      };

      const pages = [
        [{ api_id: api.id }, undefined],
        [{ api_id: api.id }, { limit: 2, offset: 1 }],
        [{ api_id: api.id, is_current: false }, undefined],
      ] as const;
      const full = await store.apiSpecs.findCurrentByApi(api.id);
      assert.ok(full);
      const expectedPages = await Promise.all(
        pages.map(([filter, options]) => store.apiSpecs.list(filter, options)),
      );

      // Only the summary reads run under the spies, so on MongoDB every driver
      // read of this API's revisions below must carry the projection (`findOne`
      // may delegate to `find`; both are watched).
      const findOne = t.mock.method(Collection.prototype, 'findOne');
      const find = t.mock.method(Collection.prototype, 'find');
      const summary = await store.apiSpecs.findCurrentSummaryByApi(api.id);
      const summaryPages = await Promise.all(
        pages.map(([filter, options]) => store.apiSpecs.listSummaries(filter, options)),
      );
      const driverReads = [...findOne.mock.calls, ...find.mock.calls]
        .map((call) => call.arguments as unknown[])
        .filter((args) => (args[0] as { api_id?: unknown } | undefined)?.api_id === api.id);
      findOne.mock.restore();
      find.mock.restore();

      sameShape(summary ?? undefined, strip(full));
      assert.equal(summary?.id, v2.id);
      assert.equal(await store.apiSpecs.findCurrentSummaryByApi(newId()), null);
      expectedPages.forEach((expected, n) => {
        const page = summaryPages[n];
        assert.ok(page);
        assert.equal(page.total, expected.total);
        assert.equal(page.items.length, expected.items.length);
        expected.items.forEach((record, index) => sameShape(page.items[index], strip(record)));
      });
      assert.deepEqual(
        summaryPages[0]?.items.map((row) => row.version),
        ['2', '1', '1'],
        'the current revision leads, then history newest-first',
      );

      if (store.driver === 'mongodb') {
        assert.ok(driverReads.length >= 4, 'one current read and three pages reached the driver');
        for (const args of driverReads) {
          const projection = (args[1] as { projection?: Document } | undefined)?.projection;
          assert.equal(projection?.raw_spec, 0, 'the document is projected out on the server');
        }
      }
    });

    /* ── api plugins ──────────────────────────────────────────────────── */

    it('apiPlugins: upserts one row per (api, plugin) and keeps created_at', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);

      const first = await store.apiPlugins.upsert({
        api_id: api.id,
        plugin_name: 'ip_restriction',
        enabled: true,
        config: { allow: ['203.0.113.0/24'], deny: ['203.0.113.7'] },
        trigger: { methods: ['POST'], path_prefix: '/nexus/orders' },
        ferrum_plugin_config_id: 'edge-config-0001',
      });
      assert.equal(first.api_id, api.id);
      assert.equal(first.enabled, true);
      // Structured columns cross the store boundary as parsed objects, never
      // as the JSON text the SQL adapters keep in their `*_json` columns.
      assert.deepEqual(first.config, { allow: ['203.0.113.0/24'], deny: ['203.0.113.7'] });
      assert.deepEqual(first.trigger, { methods: ['POST'], path_prefix: '/nexus/orders' });
      // The portal's ownership claim on one gateway config (issue #153).
      assert.equal(first.ferrum_plugin_config_id, 'edge-config-0001');

      // The PUT route saves the same pair again: one row, not a conflict.
      const replaced = await store.apiPlugins.upsert({
        api_id: api.id,
        plugin_name: 'ip_restriction',
        enabled: false,
        config: { deny: ['198.51.100.4'] },
        trigger: null,
        ferrum_plugin_config_id: 'edge-config-0002',
      });
      assert.equal(replaced.id, first.id, 'the pair is unique, so a save reuses the row');
      assert.equal(replaced.created_at, first.created_at, 'created_at survives a replace');
      assert.equal(replaced.enabled, false);
      assert.deepEqual(replaced.config, { deny: ['198.51.100.4'] });
      assert.equal(replaced.trigger, null);
      assert.equal(
        replaced.ferrum_plugin_config_id,
        'edge-config-0002',
        'a save that recreated the gateway config records the new id',
      );

      // An operator deleted the gateway config by hand: the row survives with
      // no claim, so the palette cannot address an existing gateway config.
      const orphaned = await store.apiPlugins.upsert({
        api_id: api.id,
        plugin_name: 'ip_restriction',
        enabled: false,
        config: { deny: ['198.51.100.4'] },
        trigger: null,
        ferrum_plugin_config_id: null,
      });
      assert.equal(orphaned.ferrum_plugin_config_id, null);

      assert.deepEqual(await store.apiPlugins.find(api.id, 'ip_restriction'), orphaned);
      assert.equal(await store.apiPlugins.find(api.id, 'compression'), null);
      assert.equal((await store.apiPlugins.listByApi(api.id)).length, 1);
    });

    it('apiPlugins: a second plugin is a separate row, and both cascade', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const other = await makeApi(owner.id);

      await store.apiPlugins.upsert({
        api_id: api.id,
        plugin_name: 'correlation_id',
        enabled: true,
        config: {},
        trigger: null,
        ferrum_plugin_config_id: 'edge-correlation-1',
      });
      await store.apiPlugins.upsert({
        api_id: api.id,
        plugin_name: 'compression',
        enabled: true,
        config: { algorithms: ['gzip'] },
        trigger: null,
        ferrum_plugin_config_id: 'edge-compression-1',
      });
      // The same plugin name on a different API is a different row, and carries
      // its own gateway config id.
      await store.apiPlugins.upsert({
        api_id: other.id,
        plugin_name: 'compression',
        enabled: true,
        config: {},
        trigger: null,
        ferrum_plugin_config_id: 'edge-compression-2',
      });

      const listed = await store.apiPlugins.listByApi(api.id);
      assert.equal(listed.length, 2);
      assert.deepEqual([...listed].map((row) => row.plugin_name).sort(), [
        'compression',
        'correlation_id',
      ]);
      assert.deepEqual(
        [...listed].map((row) => row.ferrum_plugin_config_id).sort(),
        ['edge-compression-1', 'edge-correlation-1'],
        'each row keeps its own gateway config id',
      );
      assert.equal(
        (await store.apiPlugins.find(other.id, 'compression'))?.ferrum_plugin_config_id,
        'edge-compression-2',
        'the same plugin name on another API owns a different config',
      );

      assert.equal(await store.apiPlugins.delete(api.id, 'compression'), true);
      assert.equal(await store.apiPlugins.delete(api.id, 'compression'), false);
      assert.equal((await store.apiPlugins.listByApi(api.id)).length, 1);

      assert.equal(await store.apiPlugins.deleteByApi(api.id), 1);
      assert.equal(await store.apiPlugins.deleteByApi(api.id), 0);
      assert.equal(
        (await store.apiPlugins.listByApi(other.id)).length,
        1,
        'the other API keeps its own row',
      );
    });

    it('apiSpecChanges: lists newest first, outlives its revision, and prunes', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const other = await makeApi(owner.id);
      const empty = emptySpecChangeReport();
      const report: SpecChangeReport = {
        ...empty,
        changed: true,
        changes: [
          {
            kind: 'operation_removed',
            severity: 'breaking',
            operation: { method: 'GET', path: '/invoices/{id}' },
            section: 'operation',
            location: null,
            schema_path: null,
            from: null,
            to: null,
          },
        ],
        counts: { ...empty.counts, breaking: 1, operations_removed: 1 },
        info_changes: ['version'],
      };
      // The revisions themselves are never written: a summary holds a plain
      // reference to its revision, so it outlives the document retention drops.
      for (let n = 2; n <= 5; n += 1) {
        await store.apiSpecChanges.create({
          api_id: api.id,
          revision_id: `revision-${n}`,
          previous_revision_id: `revision-${n - 1}`,
          kind: n === 4 ? 'rollback' : 'update',
          version: `${n}.0.0`,
          previous_version: `${n - 1}.0.0`,
          revision_seq: n,
          report,
        });
      }
      await store.apiSpecChanges.create({
        api_id: other.id,
        revision_id: 'other-revision',
        kind: 'update',
        version: '2.0.0',
        revision_seq: 2,
        report: empty,
      });

      const page = await store.apiSpecChanges.listByApi(api.id, { limit: 2 });
      assert.equal(page.total, 4);
      const listed = page.items.map((row) => [row.revision_id, row.kind]);
      assert.deepEqual(listed, [
        ['revision-5', 'update'],
        ['revision-4', 'rollback'],
      ]);
      assert.deepEqual(page.items[0]?.report, report, 'the report round-trips as a value');

      const found = await store.apiSpecChanges.findByRevision(api.id, 'revision-3');
      assert.equal(found?.previous_revision_id, 'revision-2');
      assert.equal(found?.previous_version, '2.0.0');
      assert.equal(found?.revision_seq, 3);
      assert.equal(await store.apiSpecChanges.findByRevision(other.id, 'revision-3'), null);
      const bare = await store.apiSpecChanges.findByRevision(other.id, 'other-revision');
      assert.equal(bare?.previous_revision_id, null);
      assert.equal(bare?.previous_version, null);

      // One summary per revision.
      await assert.rejects(
        store.apiSpecChanges.create({
          api_id: api.id,
          revision_id: 'revision-5',
          kind: 'update',
          version: '9.0.0',
          revision_seq: 9,
          report,
        }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      assert.equal(await store.apiSpecChanges.prune(api.id, 2), 2);
      assert.deepEqual(
        (await store.apiSpecChanges.listByApi(api.id)).items.map((row) => row.revision_id),
        ['revision-5', 'revision-4'],
      );
      assert.equal(await store.apiSpecChanges.prune(api.id, 2), 0, 'a second pass removes nothing');
      assert.equal(await store.apiSpecChanges.deleteByApi(api.id), 2);
      assert.equal((await store.apiSpecChanges.listByApi(other.id)).total, 1);
    });

    /* ── api gateway plugins ──────────────────────────────────────────── */

    it('apiGatewayPlugins: replaces the whole record per API and keeps created_at', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const other = await makeApi(owner.id);

      // No rows at all is how an API published before the record reads.
      assert.deepEqual(await store.apiGatewayPlugins.listByApi(api.id), []);

      await store.apiGatewayPlugins.replace(api.id, {
        cors: 'edge-cors-1',
        auth: 'edge-auth-1',
        rate_limit: 'edge-limit-1',
      });
      await store.apiGatewayPlugins.replace(other.id, { auth: 'edge-auth-other' });
      const first = await store.apiGatewayPlugins.listByApi(api.id);
      // Role order, whatever order the map was written in.
      assert.deepEqual(
        first.map((row) => [row.role, row.ferrum_plugin_config_id]),
        [
          ['auth', 'edge-auth-1'],
          ['rate_limit', 'edge-limit-1'],
          ['cors', 'edge-cors-1'],
        ],
      );
      for (const row of first) assert.equal(row.api_id, api.id);

      // A role the map omits is removed, a repointed one keeps its created_at,
      // and a new one is added — atomically. `null` is kept as a row: the
      // role is recorded as owning no config, which is not the same as
      // unrecorded.
      await store.apiGatewayPlugins.replace(api.id, {
        auth: 'edge-auth-2',
        access_control: 'edge-acl-1',
        rate_limit: null,
      });
      const second = await store.apiGatewayPlugins.listByApi(api.id);
      assert.deepEqual(
        second.map((row) => [row.role, row.ferrum_plugin_config_id]),
        [
          ['auth', 'edge-auth-2'],
          ['access_control', 'edge-acl-1'],
          ['rate_limit', null],
        ],
      );
      assert.equal(
        second.find((row) => row.role === 'auth')?.created_at,
        first.find((row) => row.role === 'auth')?.created_at,
        'created_at survives a repoint',
      );
      assert.equal(
        second.find((row) => row.role === 'rate_limit')?.created_at,
        first.find((row) => row.role === 'rate_limit')?.created_at,
        'and a repoint to null',
      );

      // Inside a transaction too, and rolled back with it.
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.apiGatewayPlugins.replace(api.id, { auth: 'edge-auth-rolled-back' });
          throw new Error('abandon');
        }),
        ABANDON,
      );
      const afterRollback = await store.apiGatewayPlugins.listByApi(api.id);
      assert.deepEqual(
        afterRollback.map((row) => row.ferrum_plugin_config_id),
        ['edge-auth-2', 'edge-acl-1', null],
      );

      assert.equal(await store.apiGatewayPlugins.deleteByApi(api.id), 3);
      assert.equal(await store.apiGatewayPlugins.deleteByApi(api.id), 0);
      assert.deepEqual(await store.apiGatewayPlugins.listByApi(api.id), []);
      assert.deepEqual(
        (await store.apiGatewayPlugins.listByApi(other.id)).map((row) => row.role),
        ['auth'],
        'the other API keeps its own record',
      );
    });

    it('production publishing/access paths persist and enforce subsets on every adapter', async () => {
      const harness = await buildTestApp({ store });
      try {
        await harness.registerUser();
        const provider = await harness.registerUser({ role: 'provider' });
        const client = await harness.registerUser({ role: 'client' });
        const published = await harness.authed(provider, {
          method: 'POST',
          url: '/api/apis',
          payload: {
            name: 'Subset store contract',
            slug: `subset-${newId().slice(0, 8)}`,
            auth_plugin: 'key_auth',
            requestable: true,
            visibility: 'public',
            spec_enforcement: 'routes',
            spec: JSON.stringify({
              openapi: '3.1.0',
              info: { title: 'Subset', version: '1' },
              servers: [{ url: 'https://api.example.com' }],
              paths: { '/items': { get: { responses: { '200': { description: 'OK' } } } } },
            }),
            agents: {
              operations: [{ path: '/items', method: 'GET', name: 'items', description: 'Items' }],
            },
          },
        });
        assert.equal(published.statusCode, 201, published.body);
        const api = published.json<PublishApiResponse>().api;
        const id = api.agents?.operations[0]?.id;
        assert.ok(id);
        const request = await harness.authed(client, {
          method: 'POST',
          url: '/api/access-requests',
          payload: { api_id: api.id, justification: 'Subset', requested_tools: [id] },
        });
        assert.equal(request.statusCode, 201, request.body);
        const requestId = request.json<CreateAccessRequestResponse>().access_request.id;
        assert.deepEqual((await store.accessRequests.findById(requestId))?.requested_tools, [id]);
        const broadened = await harness.authed(provider, {
          method: 'POST',
          url: `/api/access-requests/${requestId}/approve`,
          payload: { approved_tools: null },
        });
        assert.equal(broadened.statusCode, 400, broadened.body);
        const approved = await harness.authed(provider, {
          method: 'POST',
          url: `/api/access-requests/${requestId}/approve`,
          payload: {},
        });
        assert.equal(approved.statusCode, 200, approved.body);
        const grant = approved.json<ApproveAccessRequestResponse>().grant;
        assert.deepEqual(grant.approved_tools, [id]);
        assert.deepEqual((await store.accessRequests.findById(requestId))?.approved_tools, [id]);
        const consumer = await store.consumers.findByUserAndNamespace(client.user.id, 'nexus');
        assert.ok(consumer);
        const live = harness.edge.consumerByUsername(consumer.ferrum_username);
        assert.ok(live);
        assert.ok(live.acl_groups?.includes(aclGroupForApi(api.id)));
        assert.ok(live.acl_groups?.includes(mcpToolGroupForApi(api.id, id)));
        assert.equal(live.acl_groups?.includes(mcpAllGroupForApi(api.id)), false);
        live.acl_groups?.push('operator-kept');
        await harness.services.credentials.restoreGatewayAccess(client.user.id, provider.user.id);
        const restored = harness.edge.consumerByUsername(consumer.ferrum_username);
        assert.ok(restored?.acl_groups.includes('operator-kept'));
        assert.equal(restored?.acl_groups.includes(mcpAllGroupForApi(api.id)), false);
        await assert.rejects(
          store.transaction(async (tx) => {
            await tx.grants.update(grant.id, { approved_tools: [] });
            await tx.accessRequests.updateIfStatus(requestId, 'approved', {
              requested_tools: [],
              approved_tools: [],
            });
            throw new Error('rollback subsets');
          }),
          ROLLBACK_SUBSETS,
        );
        assert.deepEqual((await store.grants.findById(grant.id))?.approved_tools, [id]);
        assert.deepEqual((await store.accessRequests.findById(requestId))?.requested_tools, [id]);
        await store.grants.update(grant.id, { approved_tools: [] });
        assert.deepEqual((await store.grants.findById(grant.id))?.approved_tools, []);
        // A request for more tools names its grant, and its approval widens
        // that grant in place rather than creating another.
        const toolRequest = await harness.authed(client, {
          method: 'POST',
          url: `/api/grants/${grant.id}/tool-requests`,
          payload: { requested_tools: [id], justification: 'More tools' },
        });
        assert.equal(toolRequest.statusCode, 201, toolRequest.body);
        const toolRequestId = toolRequest.json<RequestGrantToolsResponse>().access_request.id;
        const storedToolRequest = await store.accessRequests.findById(toolRequestId);
        assert.equal(storedToolRequest?.grant_id, grant.id);
        assert.deepEqual(storedToolRequest?.requested_tools, [id]);
        assert.equal((await store.accessRequests.findById(requestId))?.grant_id, null);
        const listed = await store.accessRequests.list({ user_id: client.user.id });
        assert.equal(listed.items.find((row) => row.id === toolRequestId)?.grant_id, grant.id);
        const toolsApproved = await harness.authed(provider, {
          method: 'POST',
          url: `/api/access-requests/${toolRequestId}/approve`,
          payload: {},
        });
        assert.equal(toolsApproved.statusCode, 200, toolsApproved.body);
        assert.equal(toolsApproved.json<ApproveAccessRequestResponse>().grant.id, grant.id);
        assert.deepEqual((await store.grants.findById(grant.id))?.approved_tools, [id]);
        assert.equal((await store.accessRequests.findById(toolRequestId))?.status, 'approved');
        assert.equal((await store.grants.listActiveByApi(api.id)).length, 1);
        const revoked = await harness.authed(provider, {
          method: 'POST',
          url: `/api/grants/${grant.id}/revoke`,
          payload: {},
        });
        assert.equal(revoked.statusCode, 200, revoked.body);
        assert.equal((await store.grants.findById(grant.id))?.status, 'revoked');
        assert.equal(
          harness.edge
            .consumerByUsername(consumer.ferrum_username)
            ?.acl_groups.some((group) => group.startsWith(`nexus:api:${api.id}:`)),
          false,
        );
      } finally {
        await harness.close();
      }
    });

    /* ── access requests ──────────────────────────────────────────────── */

    it('accessRequests: one pending request per api/user pair', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const api = await makeApi(owner.id);

      const request = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: 'please',
        status: 'pending',
        created_at: isoInSeconds(-120),
      });
      assert.deepEqual(
        await store.accessRequests.findPendingByApiAndUser(api.id, client.id),
        request,
      );

      await assert.rejects(
        () =>
          store.accessRequests.create({
            api_id: api.id,
            user_id: client.id,
            justification: 'again',
            status: 'pending',
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      // Deciding the request frees the slot for a fresh one.
      await store.accessRequests.updateIfStatus(request.id, 'pending', {
        status: 'denied',
        decided_by: owner.id,
        decided_at: nowIso(),
        decision_note: 'not yet',
      });
      assert.equal(await store.accessRequests.findPendingByApiAndUser(api.id, client.id), null);

      const reopened = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: 'trying again',
        status: 'pending',
        created_at: isoInSeconds(-10),
      });

      const latest = await store.accessRequests.findLatestByApiAndUser(api.id, client.id);
      assert.equal(latest?.id, reopened.id, 'latest is the newest regardless of status');

      const perApi = await store.accessRequests.listLatestForUser(client.id, [api.id]);
      assert.equal(perApi.length, 1, 'one row per API even with several requests');
      assert.equal(perApi[0]?.id, reopened.id);
      assert.deepEqual(await store.accessRequests.listLatestForUser(client.id, []), []);

      assert.equal(await store.accessRequests.updateIfStatus(reopened.id, 'approved', {}), null);
      assert.equal(await store.accessRequests.count({ api_id: api.id }), 2);
      assert.equal(await store.accessRequests.count({ api_ids: [api.id], status: 'denied' }), 1);
      assert.equal((await store.accessRequests.list({ user_id: client.id })).total, 2);
      assert.equal(await store.accessRequests.deleteByApi(api.id), 2);
    });

    it('accessRequests: exactly one concurrent decision wins the pending status', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const api = await makeApi(owner.id);
      const request = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: 'please',
        status: 'pending',
      });

      // Approve and cancel arrive together, each holding the same `pending`
      // read. Nothing serialises them — the predicate on the update is the only
      // arbiter, exactly as it has to be when the two decisions come from two
      // different sessions.
      const outcomes = await Promise.all([
        store.accessRequests.updateIfStatus(request.id, 'pending', {
          status: 'approved',
          decided_by: owner.id,
          decided_at: nowIso(),
        }),
        store.accessRequests.updateIfStatus(request.id, 'pending', {
          status: 'cancelled',
          decided_by: client.id,
          decided_at: nowIso(),
        }),
      ]);
      const winners = outcomes.filter((outcome) => outcome !== null);
      assert.equal(winners.length, 1, 'exactly one decision may move a pending request');

      const stored = await store.accessRequests.findById(request.id);
      assert.equal(stored?.status, winners[0]?.status, 'and the winner is what was stored');
      assert.notEqual(stored?.status, 'pending');

      // A later attempt against the status it no longer has changes nothing.
      assert.equal(
        await store.accessRequests.updateIfStatus(request.id, 'pending', { status: 'denied' }),
        null,
      );
      assert.deepEqual(await store.accessRequests.findById(request.id), stored);
      assert.equal(
        await store.accessRequests.updateIfStatus(newId(), 'pending', { status: 'denied' }),
        null,
        'a missing row is a loss, not a throw',
      );
    });

    /* ── grants ───────────────────────────────────────────────────────── */

    it('grants: one active grant per api/user pair, freed by revocation', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const api = await makeApi(owner.id);

      const grant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
      });
      assert.deepEqual(await store.grants.findActiveByApiAndUser(api.id, client.id), grant);

      await assert.rejects(
        () =>
          store.grants.create({
            api_id: api.id,
            user_id: client.id,
            acl_group: `nexus:api:${api.id}:approved`,
            status: 'active',
            granted_by: owner.id,
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      await store.grants.update(grant.id, {
        status: 'revoked',
        revoked_by: owner.id,
        revoked_at: nowIso(),
      });
      assert.equal(await store.grants.findActiveByApiAndUser(api.id, client.id), null);

      const regrant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
      });
      assert.equal(regrant.status, 'active');
      assert.equal((await store.grants.listActiveByApi(api.id)).length, 1);
      assert.equal((await store.grants.listActiveByUser(client.id)).length, 1);
      assert.equal(await store.grants.count({ user_id: client.id }), 2);
      assert.equal(await store.grants.count({ api_ids: [api.id], status: 'revoked' }), 1);
      assert.equal((await store.grants.list({ api_id: api.id })).total, 2);
      assert.equal(await store.grants.deleteByApi(api.id), 2);
    });

    it('grants: updateIfStatus lets exactly one revocation withdraw a grant', async () => {
      const owner = await makeUser({ role: 'provider' });
      const admin = await makeUser({ role: 'admin' });
      const client = await makeUser();
      const api = await makeApi(owner.id);

      const grant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
      });

      // The owner and an administrator revoke at the same instant, each holding
      // the same `active` read. Nothing serialises them — the predicate on the
      // update is the only arbiter, and only its winner may strip the ACL group
      // and audit the withdrawal.
      const outcomes = await Promise.all([
        store.grants.updateIfStatus(grant.id, 'active', {
          status: 'revoked',
          revoked_by: owner.id,
          revoked_at: nowIso(),
        }),
        store.grants.updateIfStatus(grant.id, 'active', {
          status: 'revoked',
          revoked_by: admin.id,
          revoked_at: nowIso(),
        }),
      ]);
      const winners = outcomes.filter((outcome) => outcome !== null);
      assert.equal(winners.length, 1, 'exactly one revocation may move an active grant');

      const stored = await store.grants.findById(grant.id);
      assert.equal(stored?.status, 'revoked');
      assert.equal(stored?.revoked_by, winners[0]?.revoked_by, 'the winner is what was stored');
      assert.equal(await store.grants.findActiveByApiAndUser(api.id, client.id), null);

      // A later attempt against the status it no longer has changes nothing.
      assert.equal(
        await store.grants.updateIfStatus(grant.id, 'active', { revoked_by: admin.id }),
        null,
      );
      assert.deepEqual(await store.grants.findById(grant.id), stored);

      // An empty patch is still a predicate test, not an unconditional hit.
      assert.equal(await store.grants.updateIfStatus(grant.id, 'active', {}), null);
      assert.deepEqual(await store.grants.updateIfStatus(grant.id, 'revoked', {}), stored);

      // A patch that writes the values the row already holds is a *win*, not a
      // miss — MySQL would report zero *changed* rows for it, which is why the
      // adapter pins CLIENT_FOUND_ROWS and counts matched rows instead. The
      // statement still ran, so `updated_at` may have moved; everything the
      // caller decides on must not have.
      const rewritten = await store.grants.updateIfStatus(grant.id, 'revoked', {
        status: 'revoked',
      });
      assert.ok(rewritten, 'a patch of identical values still matches the predicate');
      assert.deepEqual({ ...rewritten, updated_at: '' }, { ...stored, updated_at: '' });

      assert.equal(
        await store.grants.updateIfStatus(newId(), 'active', { status: 'revoked' }),
        null,
        'a missing row is a loss, not a throw',
      );

      // The unique index still applies through the conditional path: putting
      // this grant back would collide with the replacement that took its slot.
      const regrant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
      });
      await assert.rejects(
        () => store.grants.updateIfStatus(grant.id, 'revoked', { status: 'active' }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      assert.equal((await store.grants.listActiveByUser(client.id)).length, 1);
      assert.equal((await store.grants.findActiveByApiAndUser(api.id, client.id))?.id, regrant.id);

      assert.equal(await store.grants.deleteByApi(api.id), 2);
    });

    it('credentials: updateIfStatus moves a row only from the expected status', async () => {
      const user = await makeUser();
      const row = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: `consumer-${newId()}`,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:1',
        fingerprint: `fp-${newId()}`,
        last4: 'wdrw',
        status: 'retiring',
      });

      // A withdrawal and a revocation race over the same `retiring` read. The
      // predicate is the only arbiter: exactly one of them moves the row.
      const outcomes = await Promise.all([
        store.credentials.updateIfStatus(row.id, 'retiring', { status: 'active' }),
        store.credentials.updateIfStatus(row.id, 'retiring', { status: 'revoked' }),
      ]);
      const winners = outcomes.filter((outcome) => outcome !== null);
      assert.equal(winners.length, 1, 'exactly one transition may move a retiring row');
      const stored = await store.credentials.findById(row.id);
      assert.equal(stored?.status, winners[0]?.status, 'the winner is what was stored');
      assert.equal(stored?.edge_ordinal, row.edge_ordinal);

      // Settle it as revoked; a withdrawal against the status it no longer has
      // changes nothing — a revoked key never comes back to `active`.
      await store.credentials.update(row.id, { status: 'revoked' });
      const revoked = await store.credentials.findById(row.id);
      assert.equal(
        await store.credentials.updateIfStatus(row.id, 'retiring', { status: 'active' }),
        null,
      );
      assert.deepEqual(await store.credentials.findById(row.id), revoked);

      // An empty patch is still a predicate test, not an unconditional hit.
      assert.equal(await store.credentials.updateIfStatus(row.id, 'retiring', {}), null);
      assert.deepEqual(await store.credentials.updateIfStatus(row.id, 'revoked', {}), revoked);

      // A patch of identical values still matches (MySQL counts matched rows).
      const rewritten = await store.credentials.updateIfStatus(row.id, 'revoked', {
        status: 'revoked',
      });
      assert.ok(rewritten, 'a patch of identical values still matches the predicate');
      assert.deepEqual({ ...rewritten, updated_at: '' }, { ...revoked, updated_at: '' });

      assert.equal(
        await store.credentials.updateIfStatus(newId(), 'retiring', { status: 'active' }),
        null,
        'a missing row is a loss, not a throw',
      );
      assert.equal(await store.credentials.delete(row.id), true);
    });

    it('credentials: updateIfStatus in a transaction loses to an outside revocation', async (t) => {
      if (!target.peer) return t.skip('one connection: an outside write cannot interleave');
      const user = await makeUser();
      const row = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: `consumer-${newId()}`,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:1',
        fingerprint: `fp-${newId()}`,
        last4: 'race',
        status: 'retiring',
      });

      const peer = await target.peer();
      try {
        let runs = 0;
        const outcome = await store.transaction(async (tx) => {
          runs += 1;
          // Reading first fixes a REPEATABLE READ snapshot that still says
          // `retiring` before the outside revocation commits.
          await tx.credentials.findById(row.id);
          if (runs === 1) {
            assert.ok(
              await peer.credentials.updateIfStatus(row.id, 'retiring', { status: 'revoked' }),
            );
          }
          return tx.credentials.updateIfStatus(row.id, 'retiring', { status: 'active' });
        });
        assert.equal(outcome, null, 'the withdrawal lost to the committed revocation');
      } finally {
        await peer.close();
      }
      assert.equal((await store.credentials.findById(row.id))?.status, 'revoked');
    });

    it('updateIfStatus in a transaction loses to a decision committed outside it', async (t) => {
      // Issue #331: a conditional UPDATE that matched nothing was re-checked
      // with an ordinary SELECT, which under MySQL REPEATABLE READ still sees
      // the transaction's first snapshot — and so reported the stale row as a
      // win for a decision another instance had already made.
      if (!target.peer) return t.skip('one connection: an outside write cannot interleave');
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const api = await makeApi(owner.id);
      const request = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: 'please',
        status: 'pending',
      });
      const grant = await store.grants.create({
        api_id: api.id,
        user_id: client.id,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
      });

      const peer = await target.peer();
      try {
        let runs = 0;
        const outcomes = await store.transaction(async (tx) => {
          runs += 1;
          // Reading first fixes a REPEATABLE READ snapshot before the outside
          // decisions commit. (MongoDB instead aborts on the write conflict and
          // re-runs the body, which then reads the decided rows.)
          await tx.accessRequests.findById(request.id);
          await tx.grants.findById(grant.id);
          if (runs === 1) {
            assert.ok(
              await peer.accessRequests.updateIfStatus(request.id, 'pending', {
                status: 'cancelled',
              }),
            );
            assert.ok(await peer.grants.updateIfStatus(grant.id, 'active', { status: 'revoked' }));
          }
          return [
            await tx.accessRequests.updateIfStatus(request.id, 'pending', {
              status: 'approved',
              decided_by: owner.id,
              decided_at: nowIso(),
            }),
            await tx.grants.updateIfStatus(grant.id, 'active', {
              status: 'revoked',
              revoked_by: owner.id,
              revoked_at: nowIso(),
            }),
          ];
        });
        assert.deepEqual(outcomes, [null, null], 'both writes lost to the committed decisions');
      } finally {
        await peer.close();
      }
      assert.equal((await store.accessRequests.findById(request.id))?.status, 'cancelled');
      const stored = await store.grants.findById(grant.id);
      assert.equal(stored?.status, 'revoked');
      assert.equal(stored?.revoked_by, null, 'the losing revocation wrote nothing');
    });

    it('accessRequests: listLatestForUser reads one row per requested API, for one user', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const stranger = await makeUser();
      const busy = await makeApi(owner.id);
      const unasked = await makeApi(owner.id);
      const offPage = await makeApi(owner.id);
      const request = (apiId: string, userId: string, ageSeconds: number) =>
        store.accessRequests.create({
          api_id: apiId,
          user_id: userId,
          justification: 'history',
          status: 'denied',
          created_at: isoInSeconds(-ageSeconds),
        });
      // Inserted out of order, so neither insertion nor storage order helps.
      await request(busy.id, client.id, 40);
      const newest = await request(busy.id, client.id, 10);
      await request(busy.id, client.id, 30);
      await request(offPage.id, client.id, 5);
      const theirs = await request(busy.id, stranger.id, 1);

      const latest = (userId: string, apiIds: string[]) =>
        store.accessRequests.listLatestForUser(userId, apiIds);
      assert.deepEqual(await latest(client.id, [busy.id, unasked.id, newId()]), [newest]);
      assert.deepEqual(await latest(client.id, [busy.id, busy.id]), [newest], 'one row, not two');
      assert.deepEqual(await latest(stranger.id, [busy.id, unasked.id]), [theirs]);
      assert.deepEqual(await latest(client.id, [unasked.id]), []);
      assert.deepEqual(
        await store.transaction((tx) => tx.accessRequests.listLatestForUser(client.id, [busy.id])),
        [newest],
      );
    });

    it('accessRequests: listLatestForUser carries the application and breaks ties by id', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const tied = await makeApi(owner.id);
      const other = await makeApi(owner.id);
      const app = await store.applications.create({
        owner_user_id: client.id,
        name: `Latest ${newId().slice(0, 8)}`,
        description: 'Latest-request fixture',
        status: 'active',
      });

      // Two requests for one API in the same instant: the id breaks the tie,
      // identically in every adapter.
      const at = isoInSeconds(-30);
      const [lowId, highId] = [newId(), newId()].sort() as [string, string];
      await store.accessRequests.create({
        id: highId,
        api_id: tied.id,
        user_id: client.id,
        application_id: app.id,
        justification: 'for the application',
        status: 'pending',
        created_at: at,
      });
      await store.accessRequests.create({
        id: lowId,
        api_id: tied.id,
        user_id: client.id,
        justification: 'for the account',
        status: 'denied',
        created_at: at,
      });
      const account = await store.accessRequests.create({
        api_id: other.id,
        user_id: client.id,
        justification: 'account only',
        status: 'pending',
        created_at: at,
      });

      const latest = await store.accessRequests.listLatestForUser(client.id, [tied.id, other.id]);
      const byApi = new Map(latest.map((row) => [row.api_id, row]));
      assert.equal(latest.length, 2);
      assert.equal(byApi.get(tied.id)?.id, highId, 'a created_at tie resolves to the higher id');
      assert.equal(byApi.get(tied.id)?.application_id, app.id, 'the application survives');
      assert.deepEqual(byApi.get(tied.id), await store.accessRequests.findById(highId));
      assert.deepEqual(byApi.get(other.id), account);
      assert.equal(byApi.get(other.id)?.application_id, null);
    });

    /* ── consumers and credentials ────────────────────────────────────── */

    it('consumers: one mapping per user per namespace', async () => {
      const user = await makeUser();
      const consumer = await store.consumers.create({
        user_id: user.id,
        namespace: 'nexus',
        ferrum_consumer_id: user.id,
        ferrum_username: `nexus-user-${user.id}`,
      });
      assert.deepEqual(await store.consumers.findByUserAndNamespace(user.id, 'nexus'), consumer);
      assert.deepEqual(await store.consumers.findByFerrumId(user.id), consumer);

      await assert.rejects(
        () =>
          store.consumers.create({
            user_id: user.id,
            namespace: 'nexus',
            ferrum_consumer_id: `${user.id}-other`,
            ferrum_username: `nexus-user-${user.id}-other`,
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      // A second namespace is a different mapping and is allowed.
      const other = await store.consumers.create({
        user_id: user.id,
        namespace: 'staging',
        ferrum_consumer_id: `${user.id}-staging`,
        ferrum_username: `nexus-user-${user.id}`,
      });
      assert.equal((await store.consumers.list({ user_id: user.id })).total, 2);
      assert.equal((await store.consumers.list({ namespace: 'staging' })).total, 1);
      assert.equal(await store.consumers.delete(other.id), true);
    });

    it('consumers: listReferences pages one namespace, newest first, past a deletion', async () => {
      const namespace = `refs-${newId().slice(0, 8)}`;
      const seed = async (
        createdAt: string,
        overrides: { id?: string; namespace?: string } = {},
      ) => {
        const user = await makeUser();
        return store.consumers.create({
          user_id: user.id,
          namespace,
          ferrum_consumer_id: newId(),
          ferrum_username: `nexus-user-${user.id}`,
          created_at: createdAt,
          ...overrides,
        });
      };

      const [lowId, middleId, highId] = [newId(), newId(), newId()].sort() as [
        string,
        string,
        string,
      ];
      const oldest = await seed(isoInSeconds(-90));
      const at = isoInSeconds(-60);
      const middle = await seed(at, { id: middleId });
      const low = await seed(at, { id: lowId });
      const high = await seed(at, { id: highId });
      const newest = await seed(isoInSeconds(-10));
      await seed(isoInSeconds(-5), { namespace: `${namespace}-other` });

      const expected = [newest, high, middle, low, oldest];
      assert.deepEqual(await store.consumers.listReferences({ namespace, limit: 50 }), expected);

      // Two at a time, so a page ends inside the tie. A row of the first page is
      // deleted before the second is read: none of the rest may be skipped.
      const first = await store.consumers.listReferences({ namespace, limit: 2 });
      assert.deepEqual(first, [newest, high]);
      assert.equal(await store.consumers.delete(newest.id), true);
      const second = await store.consumers.listReferences({
        namespace,
        limit: 2,
        before: first.at(-1),
      });
      assert.deepEqual(second, [middle, low]);
      const third = await store.consumers.listReferences({
        namespace,
        limit: 2,
        before: second.at(-1),
      });
      assert.deepEqual(third, [oldest]);
      assert.deepEqual(
        await store.consumers.listReferences({ namespace, limit: 2, before: third.at(-1) }),
        [],
      );

      // One at a time, so a page also starts and ends inside the tie, and the
      // row the cursor names is gone when the next page is read.
      const walked: ConsumerRecord[] = [];
      for (;;) {
        const [next] = await store.consumers.listReferences({
          namespace,
          limit: 1,
          before: walked.at(-1),
        });
        if (!next) break;
        walked.push(next);
        assert.equal(await store.consumers.delete(next.id), true);
      }
      assert.deepEqual(walked, [high, middle, low, oldest]);
    });

    it('credentials: unique fingerprints, consumer ordering and rotation links', async () => {
      const user = await makeUser();
      const first = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:0',
        fingerprint: `fp-${newId()}`,
        last4: 'abcd',
        label: 'primary',
        status: 'active',
        created_at: isoInSeconds(-60),
      });
      assert.deepEqual(await store.credentials.findByFingerprint(first.fingerprint), first);

      await assert.rejects(
        () =>
          store.credentials.create({
            user_id: user.id,
            ferrum_consumer_id: user.id,
            credential_type: 'keyauth',
            ferrum_credential_id: 'keyauth:1',
            fingerprint: first.fingerprint,
            last4: 'abcd',
            status: 'active',
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      const second = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:1',
        fingerprint: `fp-${newId()}`,
        last4: 'wxyz',
        status: 'active',
        rotated_from_id: first.id,
        created_at: isoInSeconds(-10),
      });

      const byConsumer = await store.credentials.listByConsumer(user.id, 'keyauth');
      assert.deepEqual(
        byConsumer.map((entry) => entry.id),
        [first.id, second.id],
        'append order, mirroring the Edge array order',
      );
      assert.equal((await store.credentials.listByConsumer(user.id)).length, 2);

      // The store assigns the append ordinal per consumer and type, and the
      // clock plays no part in it: the later append here carries the *earlier*
      // timestamp yet sorts after the first.
      assert.equal(first.edge_ordinal, 1);
      assert.equal(second.edge_ordinal, 2);
      const skewed = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:2',
        fingerprint: `fp-${newId()}`,
        last4: 'skew',
        status: 'active',
        created_at: isoInSeconds(-3600),
      });
      assert.equal(skewed.edge_ordinal, 3);
      assert.deepEqual(
        (await store.credentials.listByConsumer(user.id, 'keyauth')).map((entry) => entry.id),
        [first.id, second.id, skewed.id],
        'ordinal order, not timestamp order',
      );
      // Another type on the same consumer counts from one.
      const jwt = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'jwt',
        ferrum_credential_id: 'jwt:0',
        fingerprint: `fp-${newId()}`,
        last4: 'jwt1',
        status: 'active',
      });
      assert.equal(jwt.edge_ordinal, 1);
      assert.deepEqual(
        (await store.credentials.listByConsumer(user.id, 'keyauth')).map((entry) => entry.id),
        [first.id, second.id, skewed.id],
      );
      // Two assigned ordinals can never collide within a consumer and type.
      await assert.rejects(
        () =>
          store.credentials.create({
            user_id: user.id,
            ferrum_consumer_id: user.id,
            credential_type: 'keyauth',
            ferrum_credential_id: 'keyauth:dup',
            fingerprint: `fp-${newId()}`,
            last4: 'dupe',
            status: 'active',
            edge_ordinal: 1,
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      // Assignment is one past the HIGHEST ordinal on file, not a count: a
      // revoke keeps its row, so the value it held is never handed out again.
      // Two rounds, so neither "live rows + 1" nor "all rows + 1" fits the
      // numbers by coincidence.
      assert.equal(
        (await store.credentials.update(skewed.id, { status: 'revoked' }))?.status,
        'revoked',
      );
      const afterRevoke = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:4',
        fingerprint: `fp-${newId()}`,
        last4: 'four',
        status: 'active',
      });
      assert.equal(afterRevoke.edge_ordinal, 4, 'a revoked row still holds its ordinal');
      assert.equal(
        (await store.credentials.update(afterRevoke.id, { status: 'revoked' }))?.status,
        'revoked',
      );
      const afterSecondRevoke = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:5',
        fingerprint: `fp-${newId()}`,
        last4: 'five',
        status: 'active',
      });
      assert.equal(afterSecondRevoke.edge_ordinal, 5, 'three live rows, yet the next value is 5');
      assert.equal(
        (await store.credentials.update(afterSecondRevoke.id, { status: 'revoked' }))?.status,
        'revoked',
      );
      assert.equal(await store.credentials.delete(skewed.id), true);
      assert.equal(await store.credentials.delete(jwt.id), true);

      const retired = await store.credentials.update(first.id, { status: 'retiring' });
      assert.equal(retired?.status, 'retiring');

      // The status filter drops rows without disturbing gateway order: the
      // live rows come back in ordinal order, `revoked` ones are left out, and
      // an empty list matches nothing.
      const liveStatuses = ['active', 'retiring'] as const;
      const live = await store.credentials.listByConsumer(user.id, 'keyauth', liveStatuses);
      assert.deepEqual(
        live.map((row) => row.id),
        [first.id, second.id],
      );
      const revoked = await store.credentials.listByConsumer(user.id, undefined, ['revoked']);
      assert.deepEqual(
        revoked.map((row) => row.id),
        [afterRevoke.id, afterSecondRevoke.id],
      );
      assert.deepEqual(await store.credentials.listByConsumer(user.id, 'keyauth', []), []);
      assert.equal((await store.credentials.listByConsumer(user.id, 'keyauth')).length, 4);
      assert.equal(await store.credentials.count({ user_id: user.id, status: 'active' }), 1);
      assert.equal(
        (await store.credentials.list({ ferrum_consumer_id: user.id, credential_type: 'keyauth' }))
          .total,
        4,
      );
      assert.equal(await store.credentials.delete(second.id), true);
      assert.equal(await store.credentials.delete(second.id), false);
      // The next value is one past the highest ordinal still on file: the two
      // revoked rows from the rounds above (4 and 5) keep theirs. A hard delete
      // is a test-only operation; production only ever revokes.
      const next = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: user.id,
        credential_type: 'keyauth',
        ferrum_credential_id: 'keyauth:3',
        fingerprint: `fp-${newId()}`,
        last4: 'next',
        status: 'active',
      });
      assert.equal(next.edge_ordinal, 6, 'one past the highest ordinal still on file');
    });

    /**
     * The repair a lost gateway acknowledgement leaves behind, on every
     * adapter.
     *
     * The credentials service writes the row it is retiring to `retiring`
     * *before* the destructive Edge call, and settles it to `revoked`
     * afterwards. When the acknowledgement is lost the settlement is done by a
     * later call instead, in one transaction with the audit row that says so —
     * a conditional update guarded by a re-read of the status, which is
     * exactly the shape each dialect implements separately.
     */
    it('credentials: a retiring row settles with its audit row, or with neither', async () => {
      const user = await makeUser();
      const consumerId = `settle-${newId()}`;
      const row = await store.credentials.create({
        user_id: user.id,
        ferrum_consumer_id: consumerId,
        credential_type: 'keyauth',
        ferrum_credential_id: `${consumerId}/credentials/keyauth`,
        fingerprint: `fp-${newId()}`,
        last4: 'gone',
        status: 'retiring',
      });
      assert.equal(row.status, 'retiring', 'every dialect accepts the pending state');

      // A settlement that cannot commit leaves the intent for the next caller.
      await assert.rejects(
        () =>
          store.transaction(async (tx) => {
            await tx.credentials.update(row.id, { status: 'revoked' });
            await tx.auditLogs.create({
              actor_user_id: user.id,
              actor_role: 'client',
              action: 'credential.settle',
              target_type: 'credential',
              target_id: row.id,
              details: { consumer_id: consumerId },
              ip: null,
            });
            throw new Error('settlement interrupted');
          }),
        SETTLEMENT_INTERRUPTED,
      );
      assert.equal((await store.credentials.findById(row.id))?.status, 'retiring');
      assert.equal(
        (await store.auditLogs.list({ target_type: 'credential', target_id: row.id })).total,
        0,
        'no trail for a repair that did not happen',
      );

      const settled = await store.transaction(async (tx) => {
        const fresh = await tx.credentials.findById(row.id);
        if (!fresh || fresh.status !== 'retiring') return false;
        await tx.credentials.update(row.id, { status: 'revoked' });
        await tx.auditLogs.create({
          actor_user_id: user.id,
          actor_role: 'client',
          action: 'credential.settle',
          target_type: 'credential',
          target_id: row.id,
          details: { consumer_id: consumerId, gateway_entries: 0 },
          ip: null,
        });
        return true;
      });
      assert.equal(settled, true);
      assert.equal((await store.credentials.findById(row.id))?.status, 'revoked');
      assert.equal(
        (await store.auditLogs.list({ target_type: 'credential', target_id: row.id })).total,
        1,
      );

      // Idempotent: the guard sees a row that is no longer pending and the
      // second caller writes nothing at all.
      const again = await store.transaction(async (tx) => {
        const fresh = await tx.credentials.findById(row.id);
        return fresh?.status === 'retiring';
      });
      assert.equal(again, false);
      assert.equal(
        await store.credentials.count({ ferrum_consumer_id: consumerId, status: 'revoked' }),
        1,
      );
    });

    /* ── threads and messages ─────────────────────────────────────────── */

    it('threads and messages: reuse, previews and cascade helper', async () => {
      const client = await makeUser();
      const provider = await makeUser({ role: 'provider' });
      const api = await makeApi(provider.id);

      const thread = await store.threads.create({
        subject: `Rate limits ${newId().slice(0, 6)}`,
        api_id: api.id,
        created_by: client.id,
        participant_a: client.id,
        participant_b: provider.id,
      });
      assert.deepEqual(await store.threads.findExisting(client.id, provider.id, api.id), thread);
      assert.deepEqual(
        await store.threads.findExisting(provider.id, client.id, api.id),
        thread,
        'participants are symmetric',
      );
      assert.equal(await store.threads.findExisting(client.id, provider.id, null), null);

      // A platform thread: no counterparty and no API, both stored as NULL.
      const platform = await store.threads.create({
        subject: 'Hello platform',
        created_by: client.id,
        participant_a: client.id,
      });
      assert.deepEqual(
        await store.threads.findExisting(client.id, null, null),
        platform,
        'null-safe equality finds a thread with no counterparty and no API',
      );

      const first = await store.messages.create({
        thread_id: thread.id,
        sender_user_id: client.id,
        body: 'First',
        created_at: isoInSeconds(-60),
      });
      const last = await store.messages.create({
        thread_id: thread.id,
        sender_user_id: provider.id,
        body: 'Last',
        created_at: isoInSeconds(-10),
      });
      await store.threads.touchLastMessage(thread.id, last.created_at);

      const listed = await store.messages.listByThread(thread.id);
      assert.deepEqual(
        listed.items.map((message) => message.id),
        [first.id, last.id],
        'oldest first',
      );
      assert.equal(listed.total, 2);
      assert.deepEqual(
        (await store.messages.findLatestByThreads([thread.id])).map((message) => message.id),
        [last.id],
      );
      assert.equal(await store.messages.countByThread(thread.id), 2);

      const mine = await store.threads.list({ participant_user_id: client.id });
      assert.equal(mine.total, 2);
      assert.deepEqual(
        mine.items.map((entry) => entry.id),
        [platform.id, thread.id],
        // The platform thread has no messages, so it sorts on its own
        // created_at (just now), which beats the other thread's last message
        // (ten seconds ago) — this is the coalesce fallback working.
        'threads sort by last activity, falling back to created_at when there is none',
      );
      assert.equal((await store.threads.list({ q: thread.subject })).total, 1);
      assert.equal((await store.threads.list({ api_id: api.id })).total, 1);
    });

    it('messages: batches latest messages with timestamp and id ordering', async () => {
      const client = await makeUser();
      const provider = await makeUser({ role: 'provider' });
      const tiedThread = await store.threads.create({
        subject: `Tied messages ${newId().slice(0, 6)}`,
        created_by: client.id,
        participant_a: client.id,
        participant_b: provider.id,
      });
      const laterThread = await store.threads.create({
        subject: `Later message ${newId().slice(0, 6)}`,
        created_by: client.id,
        participant_a: client.id,
        participant_b: provider.id,
      });
      const emptyThread = await store.threads.create({
        subject: `Empty thread ${newId().slice(0, 6)}`,
        created_by: client.id,
        participant_a: client.id,
        participant_b: provider.id,
      });
      const platformThread = await store.threads.create({
        subject: `Platform thread ${newId().slice(0, 6)}`,
        created_by: client.id,
        participant_a: client.id,
        participant_b: null,
      });
      const emptyPlatformThread = await store.threads.create({
        subject: `Empty platform thread ${newId().slice(0, 6)}`,
        created_by: provider.id,
        participant_a: client.id,
        participant_b: null,
      });
      const platformMessage = await store.messages.create({
        thread_id: platformThread.id,
        sender_user_id: client.id,
        body: 'Platform inbox',
        created_at: isoInSeconds(-20),
      });
      const tiedAt = isoInSeconds(-30);
      const tiedFirst = await store.messages.create({
        thread_id: tiedThread.id,
        sender_user_id: client.id,
        body: 'Lower id',
        created_at: tiedAt,
      });
      const tiedSecond = await store.messages.create({
        thread_id: tiedThread.id,
        sender_user_id: provider.id,
        body: 'Higher id',
        created_at: tiedAt,
      });
      const later = await store.messages.create({
        thread_id: laterThread.id,
        sender_user_id: provider.id,
        body: 'Newest timestamp',
        created_at: isoInSeconds(-10),
      });
      // Ids ascend against time here, so a lookup ordered by id instead of
      // `created_at` would surface an older message.
      const historyThread = await store.threads.create({
        subject: `History ${newId().slice(0, 6)}`,
        created_by: client.id,
        participant_a: client.id,
        participant_b: provider.id,
      });
      const [lowId, midId, highId] = [newId(), newId(), newId()].sort();
      await store.messages.create({
        id: highId,
        thread_id: historyThread.id,
        sender_user_id: client.id,
        body: 'Oldest, largest id',
        created_at: isoInSeconds(-50),
      });
      await store.messages.create({
        id: midId,
        thread_id: historyThread.id,
        sender_user_id: provider.id,
        body: 'Middle',
        created_at: isoInSeconds(-40),
      });
      const historyNewest = await store.messages.create({
        id: lowId,
        thread_id: historyThread.id,
        sender_user_id: client.id,
        body: 'Newest, smallest id',
        created_at: isoInSeconds(-5),
      });

      const latest = await store.messages.findLatestByThreads([
        emptyThread.id,
        tiedThread.id,
        emptyPlatformThread.id,
        laterThread.id,
        historyThread.id,
        platformThread.id,
      ]);
      assert.deepEqual(
        new Map(latest.map((message) => [message.thread_id, message.id])),
        new Map([
          [
            tiedThread.id,
            tiedFirst.id.localeCompare(tiedSecond.id) > 0 ? tiedFirst.id : tiedSecond.id,
          ],
          [laterThread.id, later.id],
          [historyThread.id, historyNewest.id],
          [platformThread.id, platformMessage.id],
        ]),
      );
      assert.equal(latest.length, 4);
      assert.deepEqual(await store.messages.findLatestByThreads([]), []);
      const emptyIds = [emptyThread.id, emptyPlatformThread.id];
      assert.equal(
        latest.some((message) => emptyIds.includes(message.thread_id)),
        false,
      );
    });

    it('messages: countBySenderSince bounds the per-account budget', async () => {
      const sender = await makeUser();
      const bystander = await makeUser();
      const thread = await store.threads.create({
        subject: `Budget ${newId().slice(0, 6)}`,
        created_by: sender.id,
        participant_a: sender.id,
        participant_b: bystander.id,
      });

      const boundary = isoInSeconds(-3_600);
      // One row *at* the boundary, one after it, one comfortably before it.
      await store.messages.create({
        thread_id: thread.id,
        sender_user_id: sender.id,
        body: 'On the boundary',
        created_at: boundary,
      });
      await store.messages.create({
        thread_id: thread.id,
        sender_user_id: sender.id,
        body: 'Inside',
        created_at: isoInSeconds(-60),
      });
      await store.messages.create({
        thread_id: thread.id,
        sender_user_id: sender.id,
        body: 'Long ago',
        created_at: isoInSeconds(-7_200),
      });
      // Someone else's message in the same thread must not be charged to us.
      await store.messages.create({
        thread_id: thread.id,
        sender_user_id: bystander.id,
        body: 'Not yours',
        created_at: isoInSeconds(-60),
      });

      assert.equal(
        await store.messages.countBySenderSince(sender.id, boundary),
        2,
        'the boundary is inclusive: created_at == since counts',
      );
      assert.equal(
        await store.messages.countBySenderSince(sender.id, isoInSeconds(-3_599)),
        1,
        'one second later excludes the boundary row',
      );
      assert.equal(
        await store.messages.countBySenderSince(sender.id, isoInSeconds(-86_400)),
        3,
        'a day-wide window sees every row this sender wrote',
      );
      assert.equal(
        await store.messages.countBySenderSince(bystander.id, isoInSeconds(-86_400)),
        1,
        'the count is per sender, across every thread — never per thread',
      );
      assert.equal(
        await store.messages.countBySenderSince(sender.id, isoInSeconds(60)),
        0,
        'a window that has not started yet counts nothing',
      );

      // A god-mode broadcast writes rows with the acting admin as the sender.
      // Charging those to that admin's own allowance let one announcement to a
      // portal larger than the budget refuse every ordinary message they sent
      // for the next day, so the count skips them on every adapter.
      const announcement = await store.messages.create({
        thread_id: thread.id,
        sender_user_id: sender.id,
        body: 'Platform announcement',
        broadcast: true,
        created_at: isoInSeconds(-60),
      });
      assert.equal(announcement.broadcast, true, 'the flag survives the round trip');
      assert.equal((await store.messages.findById(announcement.id))?.broadcast, true);
      assert.equal(
        await store.messages.countBySenderSince(sender.id, isoInSeconds(-86_400)),
        3,
        'the broadcast row is not charged to the sender: the count is unchanged',
      );

      const page = await store.messages.listByThread(thread.id, { limit: 50 });
      assert.equal(
        page.items.filter((message) => message.broadcast).length,
        1,
        'exactly the row that asked to be flagged is flagged',
      );
      assert.ok(
        page.items.every((message) => typeof message.broadcast === 'boolean'),
        'ordinary rows read back as false, never as an absent field',
      );
    });

    it('threads: participant_user_id matches the seats, never the creator', async () => {
      const admin = await makeUser({ role: 'super_admin' });
      const recipient = await makeUser();

      // The shape a god-mode broadcast produces: the recipient holds the only
      // seat and the sender is recorded only as `created_by`.
      const broadcast = await store.threads.create({
        subject: `Broadcast ${newId().slice(0, 6)}`,
        created_by: admin.id,
        participant_a: recipient.id,
      });

      const seated = await store.threads.list({ participant_user_id: recipient.id });
      assert.equal(seated.total, 1);
      assert.equal(seated.items[0]?.id, broadcast.id);

      assert.equal(
        (await store.threads.list({ participant_user_id: admin.id })).total,
        0,
        'creating a thread is not a seat in it — access has to come from the current role',
      );
    });

    it('threads: lists the platform threads of many participants at once', async () => {
      const admin = await makeUser({ role: 'admin' });
      const [first, second, outsider] = [await makeUser(), await makeUser(), await makeUser()];
      const provider = await makeUser({ role: 'provider' });
      const api = await makeApi(provider.id);
      const platform = (participant: string, created_at: string) =>
        store.threads.create({
          subject: `Platform ${newId().slice(0, 6)}`,
          created_by: admin.id,
          participant_a: participant,
          created_at,
        });
      const older = await platform(first.id, isoInSeconds(-120));
      const newer = await platform(first.id, isoInSeconds(-60));
      const only = await platform(second.id, isoInSeconds(-90));
      await platform(outsider.id, isoInSeconds(-30));
      // Neither a direct thread nor an API thread is a platform thread.
      await store.threads.create({
        subject: 'Direct',
        created_by: first.id,
        participant_a: first.id,
        participant_b: provider.id,
      });
      await store.threads.create({
        subject: 'About an API',
        api_id: api.id,
        created_by: second.id,
        participant_a: second.id,
      });

      const listed = await store.threads.listPlatformByParticipants([first.id, second.id]);
      assert.deepEqual(
        listed.map((thread) => thread.id),
        [newer.id, only.id, older.id],
        'newest first, only the named participants, only platform threads',
      );
      assert.equal(
        listed.find((thread) => thread.participant_a === first.id)?.id,
        (await store.threads.findExisting(first.id, null, null))?.id,
        'the first row per participant is the one findExisting reuses',
      );
      assert.deepEqual(await store.threads.listPlatformByParticipants([]), []);
    });

    it('threads: platform_or_participant_user_id is the admin inbox as a predicate', async () => {
      const admin = await makeUser({ role: 'admin' });
      const asker = await makeUser();
      const bystander = await makeUser();
      const subject = `Inbox ${newId().slice(0, 6)}`;

      // A platform thread (empty second seat), one the admin sits in, and one
      // between two other people — which the admin must not see here.
      const platform = await store.threads.create({
        subject,
        created_by: asker.id,
        participant_a: asker.id,
      });
      const seated = await store.threads.create({
        subject,
        created_by: asker.id,
        participant_a: asker.id,
        participant_b: admin.id,
      });
      const unrelated = await store.threads.create({
        subject,
        created_by: asker.id,
        participant_a: asker.id,
        participant_b: bystander.id,
      });

      const inbox = await store.threads.list({
        q: subject,
        platform_or_participant_user_id: admin.id,
      });
      assert.equal(inbox.total, 2, 'total counts the filtered set, not the table');
      assert.deepEqual(
        new Set(inbox.items.map((thread) => thread.id)),
        new Set([platform.id, seated.id]),
        'the platform inbox plus the admin`s own seats',
      );
      assert.ok(!inbox.items.some((thread) => thread.id === unrelated.id));

      // Paginated over the filtered set rather than a prefix of the table.
      const first = await store.threads.list(
        { q: subject, platform_or_participant_user_id: admin.id },
        { limit: 1, offset: 0 },
      );
      const second = await store.threads.list(
        { q: subject, platform_or_participant_user_id: admin.id },
        { limit: 1, offset: 1 },
      );
      assert.equal(first.total, 2);
      assert.equal(second.total, 2);
      assert.notEqual(first.items[0]?.id, second.items[0]?.id);
    });

    it('messages: newest_first and the before cursor page a long transcript', async () => {
      const a = await makeUser();
      const b = await makeUser();
      const thread = await store.threads.create({
        subject: `Transcript ${newId().slice(0, 6)}`,
        created_by: a.id,
        participant_a: a.id,
        participant_b: b.id,
      });

      // Six messages across three timestamps — two per instant, so the id half
      // of the cursor is what makes the order total.
      const created: { id: string; created_at: string }[] = [];
      for (let index = 0; index < 6; index += 1) {
        const message = await store.messages.create({
          thread_id: thread.id,
          sender_user_id: index % 2 === 0 ? a.id : b.id,
          body: `message ${index}`,
          created_at: isoInSeconds(-600 + Math.floor(index / 2) * 60),
        });
        created.push({ id: message.id, created_at: message.created_at });
      }
      const chronological = [...created].sort((left, right) =>
        left.created_at === right.created_at
          ? left.id.localeCompare(right.id)
          : left.created_at.localeCompare(right.created_at),
      );

      const oldest = await store.messages.listByThread(thread.id, { limit: 6 });
      assert.deepEqual(
        oldest.items.map((message) => message.id),
        chronological.map((entry) => entry.id),
        'the default order is oldest-first, tie-broken on id',
      );

      const newest = await store.messages.listByThread(thread.id, {
        limit: 2,
        newest_first: true,
      });
      assert.deepEqual(
        newest.items.map((message) => message.id),
        [...chronological]
          .reverse()
          .slice(0, 2)
          .map((entry) => entry.id),
        'newest_first reverses both keys, so the window is the end of the thread',
      );
      assert.equal(newest.total, 6, 'total ignores the window');

      // Walk backwards from the oldest message of that window: every earlier
      // message exactly once, including the one sharing its timestamp.
      const anchor = chronological[4];
      assert.ok(anchor);
      const older = await store.messages.listByThread(thread.id, {
        limit: 10,
        newest_first: true,
        before: { created_at: anchor.created_at, id: anchor.id },
      });
      assert.deepEqual(
        older.items.map((message) => message.id),
        chronological
          .slice(0, 4)
          .reverse()
          .map((entry) => entry.id),
        'strictly before (created_at, id) — never the anchor, never its twin twice',
      );
      assert.equal(older.total, 4, 'total counts what precedes the cursor');

      const start = chronological[0];
      assert.ok(start);
      const none = await store.messages.listByThread(thread.id, {
        before: { created_at: start.created_at, id: start.id },
      });
      assert.equal(none.total, 0, 'nothing precedes the first message');
      assert.equal(none.items.length, 0);

      // The transcript window: the same order and cursor, with an exact
      // "is there more?" at, below and above the number of messages.
      const newestFirst = [...chronological].reverse().map((entry) => entry.id);
      for (const [limit, hasMore] of [
        [5, true],
        [6, false],
        [7, false],
      ] as const) {
        const window = await store.messages.listNewest(thread.id, { limit });
        assert.deepEqual(
          window.items.map((message) => message.id),
          newestFirst.slice(0, limit),
        );
        assert.equal(window.has_more, hasMore, `limit ${limit}`);
      }
      const cursor = { created_at: anchor.created_at, id: anchor.id };
      for (const [limit, hasMore] of [
        [3, true],
        [4, false],
      ] as const) {
        const window = await store.messages.listNewest(thread.id, { limit, before: cursor });
        assert.deepEqual(
          window.items.map((message) => message.id),
          newestFirst.slice(2, 2 + limit),
        );
        assert.equal(window.has_more, hasMore, `limit ${limit} before the cursor`);
      }
      assert.deepEqual(
        await store.messages.listNewest(thread.id, {
          before: { created_at: start.created_at, id: start.id },
        }),
        { items: [], has_more: false },
      );
      assert.deepEqual(await store.messages.listNewest(newId()), { items: [], has_more: false });
    });

    /* ── notifications ────────────────────────────────────────────────── */

    it('notifications: bulk create, unread counts and marking read', async () => {
      const user = await makeUser();
      const created = await store.notifications.createMany([
        {
          user_id: user.id,
          type: 'system',
          title: 'One',
          body: 'a',
          created_at: isoInSeconds(-60),
        },
        {
          user_id: user.id,
          type: 'message_received',
          title: 'Two',
          body: 'b',
          link: '/messages',
          created_at: isoInSeconds(-10),
        },
      ]);
      assert.equal(created.length, 2);
      assert.deepEqual(await store.notifications.createMany([]), []);
      assert.equal(await store.notifications.countUnread(user.id), 2);

      const unread = await store.notifications.list({ user_id: user.id, unread: true });
      assert.equal(unread.total, 2);
      assert.equal(unread.items[0]?.title, 'Two', 'newest first');

      const target = unread.items[0]?.id ?? '';
      assert.equal(await store.notifications.markRead(user.id, [target], nowIso()), 1);
      assert.equal(
        await store.notifications.markRead(user.id, [target], nowIso()),
        0,
        'already-read notifications are not counted again',
      );
      assert.equal(await store.notifications.markRead(user.id, [], nowIso()), 0);
      assert.equal((await store.notifications.list({ user_id: user.id, unread: false })).total, 1);
      assert.equal(
        (await store.notifications.list({ user_id: user.id, type: 'message_received' })).total,
        1,
      );

      assert.equal(await store.notifications.markAllRead(user.id, nowIso()), 1);
      assert.equal(await store.notifications.countUnread(user.id), 0);
      assert.ok(await store.notifications.findById(target));
    });

    it('notifications: finds and rewrites the unread notices for one link', async () => {
      const [a, b, c] = [await makeUser(), await makeUser(), await makeUser()];
      const link = '/catalog/billing?tab=changes';
      await store.notifications.createMany([
        { user_id: a.id, type: 'api_spec_updated', title: 'Billing', body: 'x', link },
        { user_id: a.id, type: 'api_spec_updated', title: 'Billing', body: 'y', link },
        { user_id: b.id, type: 'api_spec_updated', title: 'Other', body: 'x', link: '/catalog/x' },
        { user_id: c.id, type: 'system', title: 'Same link', body: 'x', link },
      ]);
      const holders = async (): Promise<string[]> => {
        const found = await store.notifications.listUnread(
          [a.id, b.id, c.id],
          'api_spec_updated',
          link,
        );
        return found.map((row) => row.user_id);
      };
      assert.deepEqual(await holders(), [a.id, a.id], 'both of its unread notices');
      assert.deepEqual(await store.notifications.listUnread([], 'api_spec_updated', link), []);

      // Rewritten in place: only unread notices of that type and link.
      const type = 'api_spec_updated' as const;
      const content = { title: 'Billing, newer', body: 'z' };
      const everyone = [a.id, b.id, c.id];
      const [original] = await store.notifications.listUnread([a.id], type, link);
      const rewritten = await store.notifications.updateUnread(everyone, type, link, content);
      assert.equal(rewritten, 2);
      const mine = await store.notifications.list({ user_id: a.id });
      assert.ok(
        (mine.items[0]?.created_at ?? '') >= (original?.created_at ?? ''),
        'a rewritten notice lists as new',
      );
      assert.deepEqual(
        mine.items.map((row) => row.title),
        ['Billing, newer', 'Billing, newer'],
      );
      const theirs = await store.notifications.list({ user_id: b.id });
      assert.equal(theirs.items[0]?.title, 'Other', 'another link is untouched');
      const system = await store.notifications.list({ user_id: c.id });
      assert.equal(system.items[0]?.title, 'Same link', 'another type is untouched');
      assert.equal(await store.notifications.updateUnread([], type, link, content), 0);

      await store.notifications.markAllRead(a.id, nowIso());
      assert.deepEqual(await holders(), [], 'a read notice no longer counts');
      const again = await store.notifications.updateUnread([a.id], type, link, content);
      assert.equal(again, 0, 'a read notice is left as it was read');
    });

    it('grants: lists which of a batch of accounts hold an active grant', async () => {
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      const [held, twice, revoked, none] = [
        await makeUser(),
        await makeUser(),
        await makeUser(),
        await makeUser(),
      ];
      const grant = (userId: string, status: 'active' | 'revoked') =>
        store.grants.create({
          api_id: api.id,
          user_id: userId,
          access_request_id: null,
          acl_group: `nexus:api:${api.id}:approved`,
          status,
          granted_by: owner.id,
          revoked_by: null,
          revoked_at: null,
        });
      await grant(held.id, 'active');
      await grant(twice.id, 'active');
      await grant(revoked.id, 'revoked');
      const app = await store.applications.create({
        owner_user_id: twice.id,
        name: 'Second identity',
        status: 'active',
      });
      await store.grants.create({
        api_id: api.id,
        user_id: twice.id,
        application_id: app.id,
        access_request_id: null,
        acl_group: `nexus:api:${api.id}:approved`,
        status: 'active',
        granted_by: owner.id,
        revoked_by: null,
        revoked_at: null,
      });
      const found = await store.grants.listActiveHolders(api.id, [
        held.id,
        twice.id,
        revoked.id,
        none.id,
      ]);
      assert.deepEqual([...found].sort(), [held.id, twice.id].sort(), 'each holder once');
      assert.deepEqual(await store.grants.listActiveHolders(api.id, []), []);
    });

    it('grants: listActiveApiIds answers for a batch of APIs, each once', async () => {
      const owner = await makeUser({ role: 'provider' });
      const client = await makeUser();
      const other = await makeUser();
      const [twice, viaApp, revoked, theirs, offPage] = await Promise.all(
        Array.from({ length: 5 }, async () => (await makeApi(owner.id)).id),
      );
      assert.ok(twice && viaApp && revoked && theirs && offPage);
      const application = await store.applications.create({
        owner_user_id: client.id,
        name: `Batch ${newId().slice(0, 8)}`,
        description: 'Batch fixture',
        status: 'active',
      });
      const grant = (
        apiId: string,
        overrides: {
          user_id?: string;
          application_id?: string;
          status?: 'active' | 'revoked';
        } = {},
      ) =>
        store.grants.create({
          api_id: apiId,
          user_id: client.id,
          acl_group: aclGroupForApi(apiId),
          status: 'active',
          granted_by: owner.id,
          ...overrides,
        });
      await grant(twice);
      await grant(twice, { application_id: application.id });
      await grant(viaApp, { application_id: application.id });
      await grant(revoked, { status: 'revoked' });
      await grant(theirs, { user_id: other.id });
      await grant(offPage);

      const found = await store.grants.listActiveApiIds(client.id, [
        twice,
        twice,
        viaApp,
        revoked,
        theirs,
        newId(),
      ]);
      assert.deepEqual([...found].sort(), [twice, viaApp].sort());
      assert.deepEqual(await store.grants.listActiveApiIds(client.id, []), []);
    });

    it('notificationPreferences: defaults by absence, upserts and keeps created_at', async () => {
      const user = await makeUser();
      const other = await makeUser();
      assert.equal(await store.notificationPreferences.find(user.id), null);
      assert.deepEqual(await store.notificationPreferences.findManyByUsers([user.id]), []);

      const first = await store.notificationPreferences.upsert(user.id, {
        api_spec_updated_in_app: true,
        api_spec_updated_email: false,
      });
      assert.equal(first.user_id, user.id);
      assert.equal(first.api_spec_updated_in_app, true);
      assert.equal(first.api_spec_updated_email, false);

      const second = await store.notificationPreferences.upsert(user.id, {
        api_spec_updated_in_app: false,
        api_spec_updated_email: true,
      });
      assert.equal(second.api_spec_updated_in_app, false);
      assert.equal(second.api_spec_updated_email, true);
      assert.equal(second.created_at, first.created_at, 'created once');

      const many = await store.notificationPreferences.findManyByUsers([user.id, other.id]);
      assert.deepEqual(
        many.map((row) => row.user_id),
        [user.id],
      );
      assert.deepEqual(await store.notificationPreferences.findManyByUsers([]), []);
    });

    it('messaging: stores the full 300-character broadcast subject', async () => {
      // The god.broadcast route accepts a subject up to 300 chars and writes it
      // into both `notifications.title` and `message_threads.subject`; MySQL
      // used to cap both at VARCHAR(255) and fail only on that driver.
      const broadcaster = await makeUser();
      const recipient = await makeUser();
      const subject = 'x'.repeat(300);

      const [notification] = await store.notifications.createMany([
        { user_id: recipient.id, type: 'system', title: subject, body: 'maintenance' },
      ]);
      assert.equal(notification?.title, subject);

      const thread = await store.threads.create({
        subject,
        created_by: broadcaster.id,
        participant_a: recipient.id,
      });
      assert.equal(thread.subject, subject);
    });

    /* ── email outbox ─────────────────────────────────────────────────── */

    it('emailOutbox: idempotency keys suppress duplicate sends', async () => {
      const key = `verify-${newId()}`;
      const first = await store.emailOutbox.enqueue({
        to_email: 'a@example.test',
        subject: 'Verify',
        body_html: '<p>hi</p>',
        body_text: 'hi',
        idempotency_key: key,
      });
      assert.equal(first.created, true);
      assert.equal(first.entry.status, 'pending');
      assert.equal(first.entry.attempts, 0);

      const second = await store.emailOutbox.enqueue({
        to_email: 'a@example.test',
        subject: 'Verify again',
        body_html: '<p>hi</p>',
        body_text: 'hi',
        idempotency_key: key,
      });
      assert.equal(second.created, false);
      assert.equal(second.entry.id, first.entry.id);
      assert.equal(second.entry.subject, 'Verify', 'the original row wins');
      assert.deepEqual(await store.emailOutbox.findByIdempotencyKey(key), first.entry);

      // Unkeyed sends are never deduplicated — the partial unique index exempts
      // rows with no key.
      for (let i = 0; i < 2; i += 1) {
        const entry = await store.emailOutbox.enqueue({
          to_email: 'b@example.test',
          subject: 'Plain',
          body_html: '<p>x</p>',
          body_text: 'x',
        });
        assert.equal(entry.created, true);
      }
    });

    /** A keyed outbox message, as the verification and mass-email paths enqueue one. */
    function keyedEmail(key: string, subject = 'Keyed'): EnqueueEmailInput {
      return {
        to_email: 'keyed@example.test',
        subject,
        body_html: '<p>k</p>',
        body_text: 'k',
        idempotency_key: key,
      };
    }

    it('emailOutbox: a repeated key inside a transaction returns the first row', async () => {
      const key = `tx-key-${newId()}`;
      const [first, second] = await store.transaction(async (tx) => [
        await tx.emailOutbox.enqueue(keyedEmail(key, 'First')),
        await tx.emailOutbox.enqueue(keyedEmail(key, 'Second')),
      ]);
      assert.equal(first?.created, true);
      assert.equal(second?.created, false);
      assert.deepEqual(second?.entry, first?.entry);

      const outside = await store.emailOutbox.enqueue(keyedEmail(key, 'Outside'));
      assert.equal(outside.created, false);
      assert.deepEqual(outside.entry, first?.entry, 'the committed row, unchanged');

      // A pinned id that is already taken is still an error with a fresh key —
      // yielding to the idempotency key must not swallow other collisions.
      const fresh = `pinned-${newId()}`;
      await assert.rejects(() =>
        store.emailOutbox.enqueue({ ...keyedEmail(fresh), id: first?.entry.id }),
      );
      assert.equal(await store.emailOutbox.findByIdempotencyKey(fresh), null);
    });

    it('emailOutbox: a key committed after the snapshot is returned, not raised', async (t) => {
      // Issue #332, MySQL: the transaction's REPEATABLE READ snapshot predates
      // the other instance's commit, so the old re-read after the duplicate-key
      // error could not see the winner and rethrew the driver error.
      if (!target.peer) return t.skip('one connection: an outside write cannot interleave');
      const key = `snapshot-key-${newId()}`;
      const peer = await target.peer();
      try {
        let winner: string | undefined;
        const [ours, after] = await store.transaction(async (tx) => {
          // Fix the snapshot while the key is still free.
          await tx.emailOutbox.findById(newId());
          if (winner === undefined) {
            winner = (await peer.emailOutbox.enqueue(keyedEmail(key, 'Peer'))).entry.id;
          }
          return [
            await tx.emailOutbox.enqueue(keyedEmail(key, 'Ours')),
            // A write after the lost race, which an aborted transaction loses.
            await tx.emailOutbox.enqueue(keyedEmail(`${key}-after`)),
          ];
        });
        assert.equal(ours?.created, false);
        assert.equal(ours?.entry.id, winner);
        assert.equal(ours?.entry.subject, 'Peer');
        assert.equal(after?.created, true);
        assert.ok(await store.emailOutbox.findByIdempotencyKey(`${key}-after`));
      } finally {
        await peer.close();
      }
    });

    it('emailOutbox: two transactions racing on one key both commit', async (t) => {
      // Issue #332, PostgreSQL: the losing INSERT waits for the winner's
      // transaction, then raised a unique violation that aborted its own
      // transaction, so the re-read that should have returned the winner failed.
      if (!target.peer) return t.skip('one connection: two bodies cannot contend');
      const key = `race-key-${newId()}`;
      const peer = await target.peer();
      try {
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let peerInserted = (): void => {};
        const inserted = new Promise<void>((resolve) => {
          peerInserted = resolve;
        });
        const winner = peer.transaction(async (tx) => {
          const result = await tx.emailOutbox.enqueue(keyedEmail(key, 'Winner'));
          peerInserted();
          await gate;
          return result;
        });
        await inserted;

        // This insert blocks on the winner's uncommitted row (MongoDB instead
        // retries on the write conflict) until the gate opens.
        const loser = store.transaction(async (tx) => [
          await tx.emailOutbox.enqueue(keyedEmail(key, 'Loser')),
          await tx.emailOutbox.enqueue(keyedEmail(`${key}-after`)),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        release();

        const won = await winner;
        const [lost, after] = await loser;
        assert.equal(won.created, true);
        assert.equal(lost?.created, false);
        assert.equal(lost?.entry.id, won.entry.id);
        assert.equal(lost?.entry.subject, 'Winner');
        assert.equal(after?.created, true, 'and the losing transaction carried on');
        assert.ok(await store.emailOutbox.findByIdempotencyKey(`${key}-after`));
      } finally {
        await peer.close();
      }
    });

    it('emailOutbox: claims due rows once, then retries and fails', async () => {
      const marker = `claim-${newId()}@example.test`;
      await store.emailOutbox.enqueue({
        to_email: marker,
        subject: 'Due',
        body_html: '<p>x</p>',
        body_text: 'x',
      });

      const claimed = await store.emailOutbox.claimDue(nowIso(), 50);
      const mine = claimed.filter((entry) => entry.to_email === marker);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]?.status, 'sending');
      assert.equal(mine[0]?.attempts, 1, 'claiming increments the attempt counter');

      const again = await store.emailOutbox.claimDue(nowIso(), 50);
      assert.equal(
        again.filter((entry) => entry.to_email === marker).length,
        0,
        'a claimed row is not handed out twice',
      );

      const claim = mine[0];
      assert.ok(claim);
      assert.ok(claim.generation, 'a claim carries an ownership token');
      const id = claim.id;
      assert.equal(
        await store.emailOutbox.reschedule(claim, isoInSeconds(-1), 'smtp timeout'),
        true,
      );
      const rescheduled = await store.emailOutbox.findById(id);
      assert.equal(rescheduled?.status, 'pending');
      assert.equal(rescheduled?.last_error, 'smtp timeout');
      assert.ok(
        (rescheduled?.next_attempt_at ?? '') < nowIso(),
        'the backoff stamp is in the past, so the row is due again',
      );

      // The spent claim cannot settle the row it no longer owns.
      assert.equal(await store.emailOutbox.markSent(claim, nowIso()), false);

      const reclaimed = await store.emailOutbox.claimDue(nowIso(), 50);
      const retried = reclaimed.find((entry) => entry.id === id);
      assert.ok(retried);
      assert.equal(retried.attempts, 2, 'the backoff reschedule makes the row claimable again');
      assert.notEqual(retried.generation, claim.generation, 'reclaiming replaces the token');

      assert.equal(await store.emailOutbox.markFailed(retried, 'gave up'), true);
      const failed = await store.emailOutbox.findById(id);
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.next_attempt_at, null);
      assert.equal(failed?.last_error, 'gave up');

      assert.equal((await store.emailOutbox.list({ to_email: marker.toUpperCase() })).total, 1);
      assert.ok((await store.emailOutbox.list({ status: 'failed' })).total >= 1);
    });

    it('emailOutbox: marking sent clears the schedule and the last error', async () => {
      const entry = await store.emailOutbox.enqueue({
        to_email: `sent-${newId()}@example.test`,
        subject: 'Sent',
        body_html: '<p>x</p>',
        body_text: 'x',
      });
      const at = nowIso();
      const claim = (await store.emailOutbox.claimDue(nowIso(), 200)).find(
        (row) => row.id === entry.entry.id,
      );
      assert.ok(claim);
      assert.equal(await store.emailOutbox.markSent(claim, at), true);
      const sent = await store.emailOutbox.findById(claim.id);
      assert.equal(sent?.status, 'sent');
      assert.equal(sent?.next_attempt_at, null);
      assert.equal(sent?.last_error, null);
      assert.equal(sent?.updated_at, at);
    });

    it('emailOutbox: releaseStale returns stuck rows to pending', async () => {
      const marker = `stale-${newId()}@example.test`;
      await store.emailOutbox.enqueue({
        to_email: marker,
        subject: 'Stuck',
        body_html: '<p>x</p>',
        body_text: 'x',
      });
      const claimed = await store.emailOutbox.claimDue(nowIso(), 50);
      const mine = claimed.find((entry) => entry.to_email === marker);
      assert.equal(mine?.status, 'sending');

      const released = await store.emailOutbox.releaseStale(isoInSeconds(60));
      assert.ok(released >= 1);
      assert.equal((await store.emailOutbox.findById(mine?.id ?? ''))?.status, 'pending');
    });

    /* ── identity-provider links ──────────────────────────────────────── */

    it('userIdentities: one account per subject, one identity per provider', async () => {
      const owner = await makeUser();
      const other = await makeUser();
      const provider = `corp-${newId().slice(0, 8)}`;
      const issuer = 'https://idp.example.com/realms/corp';
      const subject = `subject-${newId()}`;

      const linked = await store.userIdentities.create({
        user_id: owner.id,
        provider_id: provider,
        issuer,
        subject,
        email: owner.email,
        provisioned: true,
      });
      assert.equal(linked.user_id, owner.id);
      assert.equal(linked.provider_id, provider);
      assert.equal(linked.issuer, issuer);
      assert.equal(linked.subject, subject);
      assert.equal(linked.email, owner.email);
      assert.equal(linked.provisioned, true);
      assert.equal(linked.last_login_at, null);
      assert.deepEqual(await store.userIdentities.findById(linked.id), linked);
      assert.deepEqual(await store.userIdentities.findBySubject(provider, issuer, subject), linked);
      // Subjects are case-sensitive, and scoped to their provider and issuer.
      assert.equal(
        await store.userIdentities.findBySubject(provider, issuer, subject.toUpperCase()),
        null,
      );
      assert.equal(
        await store.userIdentities.findBySubject(`${provider}-x`, issuer, subject),
        null,
      );
      assert.equal(
        await store.userIdentities.findBySubject(provider, 'https://other.example.com', subject),
        null,
      );

      // The subject cannot be claimed by a second account…
      await assert.rejects(
        store.userIdentities.create({
          user_id: other.id,
          provider_id: provider,
          issuer,
          subject,
          provisioned: false,
        }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      // …and the account cannot hold a second identity at the same provider.
      await assert.rejects(
        store.userIdentities.create({
          user_id: owner.id,
          provider_id: provider,
          issuer,
          subject: `${subject}-second`,
          provisioned: false,
        }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      const elsewhere = await store.userIdentities.create({
        user_id: owner.id,
        provider_id: `${provider}-b`,
        issuer,
        subject,
        provisioned: false,
      });
      assert.equal(elsewhere.email, null);
      assert.equal(elsewhere.provisioned, false);
      assert.deepEqual(
        (await store.userIdentities.listByUser(owner.id)).map((row) => row.id).sort(),
        [linked.id, elsewhere.id].sort(),
      );
      assert.deepEqual(await store.userIdentities.listByUser(other.id), []);
      assert.equal(await store.userIdentities.countByProvider(provider), 1);
      assert.equal(await store.userIdentities.countByProvider(`${provider}-none`), 0);

      const at = nowIso();
      assert.equal(await store.userIdentities.touchLogin(linked.id, 'new@example.test', at), true);
      const touched = await store.userIdentities.findById(linked.id);
      assert.equal(touched?.email, 'new@example.test');
      assert.equal(touched?.last_login_at, at);
      assert.equal(await store.userIdentities.touchLogin(newId(), null, at), false);

      // A link written in a transaction that rolls back is not there afterwards.
      const rolledBack = `subject-${newId()}`;
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.userIdentities.create({
            user_id: other.id,
            provider_id: provider,
            issuer,
            subject: rolledBack,
            provisioned: false,
          });
          throw new Error('roll back');
        }),
        ROLL_BACK,
      );
      assert.equal(await store.userIdentities.findBySubject(provider, issuer, rolledBack), null);

      assert.equal(await store.userIdentities.delete(linked.id), true);
      assert.equal(await store.userIdentities.delete(linked.id), false);
      assert.equal(await store.userIdentities.findBySubject(provider, issuer, subject), null);
      // With the link gone the subject can be linked again.
      const relinked = await store.userIdentities.create({
        user_id: other.id,
        provider_id: provider,
        issuer,
        subject,
        provisioned: false,
      });
      assert.equal(relinked.user_id, other.id);
      // Retirement revocation reads every distinct linked account (#591):
      // several accounts at one provider, and none for an unknown one.
      const extraOwner = await store.userIdentities.create({
        user_id: owner.id,
        provider_id: provider,
        issuer,
        subject: `subject-${newId()}`,
        provisioned: false,
      });
      assert.deepEqual(
        (await store.userIdentities.listUserIdsByProvider(provider)).sort(),
        [other.id, owner.id].sort(),
      );
      assert.deepEqual(await store.userIdentities.listUserIdsByProvider(`${provider}-none`), []);
      assert.equal(await store.userIdentities.delete(extraOwner.id), true);
      assert.deepEqual(await store.userIdentities.listUserIdsByProvider(provider), [other.id]);
      // With an issuer, only the links at that issuer under the provider id.
      const otherIssuer = await store.userIdentities.create({
        user_id: owner.id,
        provider_id: provider,
        issuer: `${issuer}/other`,
        subject: `subject-${newId()}`,
        provisioned: false,
      });
      assert.deepEqual(
        await store.userIdentities.listUserIdsByProvider(provider, `${issuer}/other`),
        [owner.id],
      );
      assert.deepEqual(await store.userIdentities.listUserIdsByProvider(provider, issuer), [
        other.id,
      ]);
      // Without an issuer, every linked account under the provider id across all issuers.
      assert.deepEqual(
        (await store.userIdentities.listUserIdsByProvider(provider)).sort(),
        [other.id, owner.id].sort(),
      );
      assert.equal(await store.userIdentities.delete(otherIssuer.id), true);
      // Removing a provider removes its links, and only its links.
      assert.equal(await store.userIdentities.deleteByProvider(provider), 1);
      assert.equal(await store.userIdentities.countByProvider(provider), 0);
      assert.equal(await store.userIdentities.countByProvider(`${provider}-b`), 1);
    });

    it('emailProofs: one proof per account, replaced by the next one', async () => {
      const account = await makeUser();
      assert.equal(await store.emailProofs.findByUser(account.id), null);
      const first = nowIso();
      await store.emailProofs.upsert(account.id, 'Proven@Example.test', 'verification_link', first);
      const proof = await store.emailProofs.findByUser(account.id);
      assert.equal(proof?.email, 'proven@example.test');
      assert.equal(proof?.method, 'verification_link');
      assert.equal(proof?.proven_at, first);
      const later = isoInSeconds(60);
      await store.emailProofs.upsert(account.id, 'moved@example.test', 'identity_provider', later);
      const replaced = await store.emailProofs.findByUser(account.id);
      assert.equal(replaced?.email, 'moved@example.test');
      assert.equal(replaced?.method, 'identity_provider');
      assert.equal(replaced?.proven_at, later);
      assert.equal(replaced?.created_at, proof?.created_at);
      assert.equal(await store.emailProofs.findByUser(newId()), null);
    });

    it('passwordLocks: one lock per account, kept by a second one', async () => {
      const account = await makeUser();
      assert.equal(await store.passwordLocks.findByUser(account.id), null);
      const first = nowIso();
      await store.passwordLocks.create(account.id, 'corp', first);
      const lock = await store.passwordLocks.findByUser(account.id);
      assert.deepEqual(lock, { user_id: account.id, provider_id: 'corp', created_at: first });
      await store.passwordLocks.create(account.id, 'partner', isoInSeconds(60));
      assert.deepEqual(await store.passwordLocks.findByUser(account.id), lock);
      assert.equal(await store.passwordLocks.findByUser(newId()), null);
    });

    /* ── gateway identities ───────────────────────────────────────────── */

    it('gatewayIdentities: one registration per name, moved by a later claim', async () => {
      const owner = await makeUser();
      const successor = await makeUser({ role: 'admin' });
      const username = `nexus-test-${newId()}`;

      const claimed = await store.gatewayIdentities.claim({
        user_id: owner.id,
        namespace: 'nexus',
        ferrum_username: username,
        ferrum_consumer_id: null,
      });
      assert.equal(claimed.user_id, owner.id);
      assert.equal(claimed.namespace, 'nexus');
      assert.equal(claimed.ferrum_username, username);
      assert.equal(claimed.ferrum_consumer_id, null);
      assert.deepEqual(await store.gatewayIdentities.findByUsername('nexus', username), claimed);
      assert.deepEqual(await store.gatewayIdentities.findById(claimed.id), claimed);
      assert.equal(await store.gatewayIdentities.findByUsername('staging', username), null);

      const bound = await store.gatewayIdentities.bindConsumer(claimed.id, 'consumer-1');
      assert.equal(bound?.ferrum_consumer_id, 'consumer-1');
      assert.ok((bound?.updated_at ?? '') >= claimed.updated_at);
      assert.equal(await store.gatewayIdentities.bindConsumer(newId(), 'consumer-x'), null);
      assert.deepEqual(
        (await store.gatewayIdentities.listByUser(owner.id, 'nexus')).map((row) => row.id),
        [claimed.id],
      );
      assert.deepEqual(await store.gatewayIdentities.listByUser(owner.id, 'staging'), []);

      // A second claim on the same name is a takeover, not a duplicate: the
      // row keeps its id, changes owner, and forgets the consumer that is
      // about to be recreated.
      const moved = await store.gatewayIdentities.claim({
        user_id: successor.id,
        namespace: 'nexus',
        ferrum_username: username,
        ferrum_consumer_id: null,
      });
      assert.equal(moved.id, claimed.id, 'the row is kept');
      assert.equal(moved.user_id, successor.id);
      assert.equal(moved.ferrum_consumer_id, null);
      assert.equal(moved.created_at, claimed.created_at);
      assert.deepEqual(await store.gatewayIdentities.listByUser(owner.id, 'nexus'), []);

      const second = await store.gatewayIdentities.claim({
        user_id: successor.id,
        namespace: 'nexus',
        ferrum_username: `nexus-test-${newId()}`,
        ferrum_consumer_id: 'consumer-2',
      });
      assert.equal(second.ferrum_consumer_id, 'consumer-2');
      const listed = await store.gatewayIdentities.listByUser(successor.id, 'nexus');
      assert.deepEqual(
        listed.map((row) => row.id).sort(),
        [claimed.id, second.id].sort(),
        'every registration of the account, and only those',
      );

      assert.equal(await store.gatewayIdentities.delete(claimed.id), true);
      assert.equal(await store.gatewayIdentities.delete(claimed.id), false);
      assert.equal(await store.gatewayIdentities.findByUsername('nexus', username), null);
      assert.equal(await store.gatewayIdentities.delete(second.id), true);
    });

    /* ── gateway teardown jobs ────────────────────────────────────────── */

    it('gatewayTeardownJobs: one row per user, reset rather than duplicated', async () => {
      const user = await makeUser();
      const admin = await makeUser({ role: 'admin' });

      const first = await store.gatewayTeardownJobs.upsertPending(user.id, admin.id, nowIso());
      assert.equal(first.user_id, user.id);
      assert.equal(first.status, 'pending');
      assert.equal(first.attempts, 0);
      assert.equal(first.requested_by, admin.id);
      assert.equal(first.last_error, null);
      assert.equal(first.completed_at, null);
      assert.deepEqual(await store.gatewayTeardownJobs.findByUser(user.id), first);

      // Move it out of `pending` and then re-disable: the row must come back to
      // the start rather than a second job appearing for the same account.
      const firstClaim = await store.gatewayTeardownJobs.claimPending(first);
      assert.ok(firstClaim);
      await store.gatewayTeardownJobs.reschedule(firstClaim, isoInSeconds(600), 'edge unreachable');
      const rescheduled = await store.gatewayTeardownJobs.findByUser(user.id);
      assert.equal(rescheduled?.last_error, 'edge unreachable');

      const second = await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());
      assert.equal(second.id, first.id, 'the same row is reused');
      assert.notEqual(second.generation, first.generation);
      assert.notEqual(second.generation, firstClaim.generation);
      assert.equal(second.status, 'pending');
      assert.equal(second.attempts, 0);
      assert.equal(second.last_error, null);
      assert.equal(second.requested_by, null);

      assert.equal(await store.gatewayTeardownJobs.deleteByUser(user.id), true);
      assert.equal(await store.gatewayTeardownJobs.findByUser(user.id), null);
      assert.equal(await store.gatewayTeardownJobs.deleteByUser(user.id), false);
    });

    it('gatewayTeardownJobs: claims a due job exactly once, then completes it', async () => {
      const user = await makeUser();
      const job = await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());

      const claimed = await store.gatewayTeardownJobs.claimDue(nowIso(), 50);
      const mine = claimed.filter((row) => row.user_id === user.id);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]?.status, 'sending');
      assert.equal(mine[0]?.attempts, 1, 'claiming increments the attempt counter');

      const again = await store.gatewayTeardownJobs.claimDue(nowIso(), 50);
      assert.equal(
        again.filter((row) => row.user_id === user.id).length,
        0,
        'a claimed job is never handed out twice',
      );

      // A failure is a retry, not a terminal state: the row goes back to
      // `pending` with the reason and a backoff stamp.
      assert.ok(mine[0]);
      await store.gatewayTeardownJobs.reschedule(mine[0], isoInSeconds(-1), 'edge 500');
      const retryable = await store.gatewayTeardownJobs.findByUser(user.id);
      assert.equal(retryable?.status, 'pending');
      assert.equal(retryable?.last_error, 'edge 500');
      assert.ok((retryable?.next_attempt_at ?? '') < nowIso(), 'the job is due again');

      const reclaimed = await store.gatewayTeardownJobs.claimDue(nowIso(), 50);
      assert.equal(
        reclaimed.find((row) => row.id === job.id)?.attempts,
        2,
        'the backoff reschedule makes the job claimable again',
      );

      const at = nowIso();
      const currentClaim = reclaimed.find((row) => row.id === job.id);
      assert.ok(currentClaim);
      assert.equal(await store.gatewayTeardownJobs.markDone(mine[0], at), false);
      assert.equal(await store.gatewayTeardownJobs.markDone(currentClaim, at), true);
      assert.equal(await store.gatewayTeardownJobs.markDone(currentClaim, at), false);
      assert.equal(
        await store.gatewayTeardownJobs.reschedule(mine[0], isoInSeconds(600), 'stale failure'),
        false,
      );
      const done = await store.gatewayTeardownJobs.findByUser(user.id);
      assert.equal(done?.status, 'done');
      assert.equal(done?.next_attempt_at, null);
      assert.equal(done?.last_error, null);
      assert.equal(done?.completed_at, at);
      assert.equal(done?.updated_at, at);

      assert.ok((await store.gatewayTeardownJobs.list({ status: 'done' })).total >= 1);
      assert.equal(
        (await store.gatewayTeardownJobs.list({ status: 'done' })).items.some(
          (row) => row.id === job.id,
        ),
        true,
      );
    });

    it('gatewayTeardownJobs: cancellation is scoped to a sending row', async () => {
      const user = await makeUser();
      const other = await makeUser();
      const job = await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());
      const unrelated = await store.gatewayTeardownJobs.upsertPending(other.id, null, nowIso());
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(job), false);
      const oldClaim = await store.gatewayTeardownJobs.claimPending(job);
      const otherClaim = await store.gatewayTeardownJobs.claimPending(unrelated);
      assert.ok(oldClaim && otherClaim);
      const reset = await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());
      assert.equal(reset.id, job.id, 'upsert retains the claimed ID');
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(oldClaim), false);
      assert.deepEqual(await store.gatewayTeardownJobs.findByUser(user.id), reset);
      const newClaim = await store.gatewayTeardownJobs.claimPending(reset);
      assert.ok(newClaim);
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(oldClaim), false);
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(newClaim), true);
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(newClaim), false);
      assert.equal((await store.gatewayTeardownJobs.findByUser(other.id))?.id, unrelated.id);
      await store.gatewayTeardownJobs.markDone(otherClaim, nowIso());
      assert.equal(await store.gatewayTeardownJobs.deleteClaimed(otherClaim), false);
      await store.gatewayTeardownJobs.deleteByUser(other.id);
    });

    it('gatewayTeardownJobs: filters include sending and backed-off retries', async () => {
      const users = await Promise.all([makeUser(), makeUser(), makeUser()]);
      const jobs = await Promise.all(
        users.map((user) => store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso())),
      );
      const [pending, sending, done] = jobs;
      assert.ok(pending && sending && done);
      const pendingClaim = await store.gatewayTeardownJobs.claimPending(pending);
      const doneClaim = await store.gatewayTeardownJobs.claimPending(done);
      await store.gatewayTeardownJobs.claimPending(sending);
      assert.ok(pendingClaim && doneClaim);
      await store.gatewayTeardownJobs.reschedule(pendingClaim, isoInSeconds(600), 'retry later');
      await store.gatewayTeardownJobs.markDone(doneClaim, nowIso());
      const page = await store.gatewayTeardownJobs.list({ statuses: ['pending', 'sending'] });
      assert.ok(page.items.some((job) => job.id === pending.id));
      assert.ok(page.items.some((job) => job.id === sending.id));
      assert.ok(!page.items.some((job) => job.id === done.id));
      const small = await store.gatewayTeardownJobs.list(
        { statuses: ['pending', 'sending'] },
        { limit: 1 },
      );
      assert.equal(small.total, page.total);
      assert.equal((await store.gatewayTeardownJobs.list({ statuses: [] })).total, 0);
      const intersection = await store.gatewayTeardownJobs.list({
        status: 'done',
        statuses: ['pending', 'sending'],
      });
      assert.equal(intersection.total, 0);
      for (const user of users) await store.gatewayTeardownJobs.deleteByUser(user.id);
    });

    it('gatewayTeardownJobs: releaseStale returns stuck claims to pending', async () => {
      const user = await makeUser();
      await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());
      const claimed = await store.gatewayTeardownJobs.claimDue(nowIso(), 50);
      const mine = claimed.find((row) => row.user_id === user.id);
      assert.equal(mine?.status, 'sending');

      const released = await store.gatewayTeardownJobs.releaseStale(isoInSeconds(60));
      assert.ok(released >= 1);
      assert.equal((await store.gatewayTeardownJobs.findByUser(user.id))?.status, 'pending');

      const pending = await store.gatewayTeardownJobs.list({ status: 'pending' });
      assert.ok(pending.items.some((row) => row.user_id === user.id));
      assert.ok(pending.total >= 1);
    });

    it('gatewayTeardownJobs: a renewed claim is measured from its renewal', async () => {
      const user = await makeUser();
      const queued = await store.gatewayTeardownJobs.upsertPending(user.id, null, nowIso());
      const claim = await store.gatewayTeardownJobs.claimPending(queued);
      assert.ok(claim);
      assert.equal(
        await store.gatewayTeardownJobs.renewClaim(claim, claim.updated_at),
        true,
        'a renewal that changes nothing still holds the claim',
      );
      const renewedAt = isoInSeconds(600);
      assert.equal(await store.gatewayTeardownJobs.renewClaim(claim, renewedAt), true);
      assert.equal((await store.gatewayTeardownJobs.findByUser(user.id))?.updated_at, renewedAt);

      // A sweep for claims untouched since before the renewal leaves it alone…
      await store.gatewayTeardownJobs.releaseStale(isoInSeconds(300));
      assert.equal((await store.gatewayTeardownJobs.findByUser(user.id))?.status, 'sending');

      // …and once a sweep has released it, it is no longer this claim to renew.
      await store.gatewayTeardownJobs.releaseStale(isoInSeconds(900));
      assert.equal((await store.gatewayTeardownJobs.findByUser(user.id))?.status, 'pending');
      assert.equal(await store.gatewayTeardownJobs.renewClaim(claim, nowIso()), false);
    });

    /* ── account recovery jobs ────────────────────────────────────────── */

    it('accountRecoveryJobs: one row per user, reset rather than duplicated', async () => {
      const user = await makeUser();
      const first = await store.accountRecoveryJobs.upsertPending(user.id, nowIso());
      assert.equal(first.user_id, user.id);
      assert.equal(first.status, 'pending');
      assert.equal(first.attempts, 0);
      assert.equal(first.last_error, null);
      assert.equal(first.unblocked_at, null);
      assert.deepEqual(await store.accountRecoveryJobs.findByUser(user.id), first);

      const firstClaim = await store.accountRecoveryJobs.claimPending(first);
      assert.ok(firstClaim);
      await store.accountRecoveryJobs.reschedule(firstClaim, isoInSeconds(600), 'edge unreachable');
      assert.equal(
        (await store.accountRecoveryJobs.findByUser(user.id))?.last_error,
        'edge unreachable',
      );

      // The unblock stamps exactly the current generation, once.
      const unblockedAt = nowIso();
      assert.equal(await store.accountRecoveryJobs.markUnblocked(first, unblockedAt), false);
      assert.equal(await store.accountRecoveryJobs.markUnblocked(firstClaim, unblockedAt), true);
      assert.equal(await store.accountRecoveryJobs.markUnblocked(firstClaim, nowIso()), false);
      assert.equal(
        (await store.accountRecoveryJobs.findByUser(user.id))?.unblocked_at,
        unblockedAt,
      );

      const second = await store.accountRecoveryJobs.upsertPending(user.id, nowIso());
      assert.equal(second.id, first.id, 'the same row is reused');
      assert.notEqual(second.generation, first.generation);
      assert.notEqual(second.generation, firstClaim.generation);
      assert.equal(second.status, 'pending');
      assert.equal(second.attempts, 0);
      assert.equal(second.last_error, null);
      assert.equal(second.unblocked_at, null, 'a fresh reset blocks issuance again');

      const secondClaim = await store.accountRecoveryJobs.claimPending(second);
      assert.ok(secondClaim);
      assert.equal(await store.accountRecoveryJobs.deleteClaimed(secondClaim), true);
      assert.equal(await store.accountRecoveryJobs.findByUser(user.id), null);
    });

    it('accountRecoveryJobs: claims a due job exactly once, then deletes it', async () => {
      const user = await makeUser();
      const job = await store.accountRecoveryJobs.upsertPending(user.id, nowIso());

      const claimed = await store.accountRecoveryJobs.claimDue(nowIso(), 50);
      const mine = claimed.filter((row) => row.user_id === user.id);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]?.status, 'sending');
      assert.equal(mine[0]?.attempts, 1);
      const again = await store.accountRecoveryJobs.claimDue(nowIso(), 50);
      assert.equal(again.filter((row) => row.user_id === user.id).length, 0);

      assert.ok(mine[0]);
      await store.accountRecoveryJobs.reschedule(mine[0], isoInSeconds(-1), 'edge 500');
      const retryable = await store.accountRecoveryJobs.findByUser(user.id);
      assert.equal(retryable?.status, 'pending');
      assert.equal(retryable?.last_error, 'edge 500');

      const reclaimed = await store.accountRecoveryJobs.claimDue(nowIso(), 50);
      const currentClaim = reclaimed.find((row) => row.id === job.id);
      assert.ok(currentClaim);
      assert.equal(currentClaim.attempts, 2);
      assert.equal(await store.accountRecoveryJobs.deleteClaimed(mine[0]), false);
      assert.equal(await store.accountRecoveryJobs.deleteClaimed(currentClaim), true);
      assert.equal(await store.accountRecoveryJobs.deleteClaimed(currentClaim), false);
      assert.equal(await store.accountRecoveryJobs.findByUser(user.id), null);
    });

    it('accountRecoveryJobs: releaseStale returns stuck claims to pending', async () => {
      const user = await makeUser();
      await store.accountRecoveryJobs.upsertPending(user.id, nowIso());
      const claimed = await store.accountRecoveryJobs.claimDue(nowIso(), 50);
      assert.equal(claimed.find((row) => row.user_id === user.id)?.status, 'sending');

      assert.ok((await store.accountRecoveryJobs.releaseStale(isoInSeconds(60))) >= 1);
      const released = await store.accountRecoveryJobs.findByUser(user.id);
      assert.equal(released?.status, 'pending');
      assert.ok(released);
      const reclaimed = await store.accountRecoveryJobs.claimPending(released);
      assert.ok(reclaimed);
      assert.equal(await store.accountRecoveryJobs.deleteClaimed(reclaimed), true);
    });

    /* ── access gateway jobs ──────────────────────────────────────────── */

    it('accessGatewayJobs: one claimed row per subject, re-owned rather than duplicated', async () => {
      const grantee = await makeUser();
      const actor = await makeUser({ role: 'provider' });
      const input = {
        kind: 'revoke' as const,
        subject_id: newId(),
        api_id: newId(),
        user_id: grantee.id,
        application_id: null,
        requested_by: actor.id,
      };
      const first = await store.accessGatewayJobs.upsertClaimed(input, nowIso());
      assert.equal(first.kind, 'revoke');
      assert.equal(first.subject_id, input.subject_id);
      assert.equal(first.api_id, input.api_id);
      assert.equal(first.user_id, grantee.id);
      assert.equal(first.application_id, null);
      assert.equal(first.requested_by, actor.id);
      assert.equal(first.status, 'sending', 'the claimer owns it from the start');
      assert.equal(first.attempts, 0);
      assert.equal(first.last_error, null);
      assert.deepEqual(await store.accessGatewayJobs.findBySubject(input.subject_id), first);

      // A claimed row is not due: only a reschedule or the stale sweep hands
      // it to the worker.
      const early = await store.accessGatewayJobs.claimDue(nowIso(), 50);
      assert.equal(early.filter((row) => row.subject_id === input.subject_id).length, 0);

      assert.equal(
        await store.accessGatewayJobs.reschedule(first, isoInSeconds(-1), 'edge 503'),
        true,
      );
      const handed = await store.accessGatewayJobs.findBySubject(input.subject_id);
      assert.equal(handed?.status, 'pending');
      assert.equal(handed?.last_error, 'edge 503');
      assert.equal(await store.accessGatewayJobs.deleteClaimed(first), false, 'no longer sending');

      const second = await store.accessGatewayJobs.upsertClaimed(
        { ...input, kind: 'approve', application_id: null, requested_by: null },
        nowIso(),
      );
      assert.equal(second.id, first.id, 'the same row is reused');
      assert.notEqual(second.generation, first.generation);
      assert.equal(second.kind, 'approve');
      assert.equal(second.requested_by, null);
      assert.equal(second.status, 'sending');
      assert.equal(second.attempts, 0);
      assert.equal(second.last_error, null);
      assert.equal(await store.accessGatewayJobs.reschedule(first, nowIso(), 'stale'), false);

      assert.equal(await store.accessGatewayJobs.deleteClaimed(second), true);
      assert.equal(await store.accessGatewayJobs.findBySubject(input.subject_id), null);
      assert.equal(await store.accessGatewayJobs.deleteClaimed(second), false);
    });

    it('accessGatewayJobs: claims a due job exactly once, and deleteBySubject ignores ownership', async () => {
      const grantee = await makeUser();
      const subject = newId();
      const job = await store.accessGatewayJobs.upsertClaimed(
        {
          kind: 'approve',
          subject_id: subject,
          api_id: newId(),
          user_id: grantee.id,
          application_id: newId(),
          requested_by: null,
        },
        nowIso(),
      );
      assert.ok(job.application_id);
      await store.accessGatewayJobs.reschedule(job, isoInSeconds(-1), 'handed off');

      const claimed = await store.accessGatewayJobs.claimDue(nowIso(), 50);
      const mine = claimed.filter((row) => row.subject_id === subject);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]?.status, 'sending');
      assert.equal(mine[0]?.attempts, 1);
      assert.notEqual(mine[0]?.generation, job.generation);
      const again = await store.accessGatewayJobs.claimDue(nowIso(), 50);
      assert.equal(again.filter((row) => row.subject_id === subject).length, 0);

      // A row still backing off is not due.
      assert.ok(mine[0]);
      await store.accessGatewayJobs.reschedule(mine[0], isoInSeconds(600), 'edge 500');
      const backingOff = await store.accessGatewayJobs.claimDue(nowIso(), 50);
      assert.equal(backingOff.filter((row) => row.subject_id === subject).length, 0);

      assert.equal(await store.accessGatewayJobs.deleteBySubject(subject), true);
      assert.equal(await store.accessGatewayJobs.findBySubject(subject), null);
      assert.equal(await store.accessGatewayJobs.deleteBySubject(subject), false);
    });

    it('accessGatewayJobs: releaseStale returns abandoned claims to pending', async () => {
      const grantee = await makeUser();
      const subject = newId();
      await store.accessGatewayJobs.upsertClaimed(
        {
          kind: 'revoke',
          subject_id: subject,
          api_id: newId(),
          user_id: grantee.id,
          application_id: null,
          requested_by: null,
        },
        nowIso(),
      );
      assert.ok((await store.accessGatewayJobs.releaseStale(isoInSeconds(60))) >= 1);
      assert.equal((await store.accessGatewayJobs.findBySubject(subject))?.status, 'pending');
      const claimed = await store.accessGatewayJobs.claimDue(isoInSeconds(60), 50);
      assert.ok(claimed.some((row) => row.subject_id === subject));
      await store.accessGatewayJobs.deleteBySubject(subject);
    });

    it('accessGatewayJobs: an upsert in a rolled-back transaction leaves no row', async () => {
      const grantee = await makeUser();
      const subject = newId();
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.accessGatewayJobs.upsertClaimed(
            {
              kind: 'revoke',
              subject_id: subject,
              api_id: newId(),
              user_id: grantee.id,
              application_id: null,
              requested_by: null,
            },
            nowIso(),
          );
          throw new Error('roll back the claim');
        }),
      );
      assert.equal(await store.accessGatewayJobs.findBySubject(subject), null);
    });

    it('stores spec metadata and audit details as large as the API accepts (#604, #605)', async () => {
      // MySQL held these in VARCHAR(255), VARCHAR(64) and TEXT (65,535 bytes),
      // narrower than what the parser and the agents schema accept; strict
      // mode refused the write and non-strict mode truncated it.
      const owner = await makeUser({ role: 'provider' });
      const api = await makeApi(owner.id);
      for (const [title, version] of [
        ['T'.repeat(255), 'v'.repeat(64)],
        ['T'.repeat(256), 'v'.repeat(65)],
        ['題'.repeat(300), 'é'.repeat(100)],
        ['T'.repeat(70_000), 'v'.repeat(1_000)],
      ] as const) {
        const spec = await store.apiSpecs.create({
          api_id: api.id,
          version: '1',
          raw_spec: 'openapi: 3.1.0',
          parsed_title: title,
          parsed_version: version,
          is_current: false,
        });
        const read = await store.apiSpecs.findById(spec.id);
        assert.equal(read?.parsed_title, title, `a ${title.length}-character title`);
        assert.equal(read?.parsed_version, version, `a ${version.length}-character version`);
      }

      // A document's `info.version` is also the API's and the revision's
      // version when the request names none, and history records both sides.
      const longVersion = `${'é'.repeat(40)}-${'v'.repeat(1_000)}`;
      const versioned = await store.apis.create({
        name: 'Long version',
        slug: `long-version-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: longVersion,
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        status: 'published',
        visibility: 'public',
      });
      assert.equal((await store.apis.findById(versioned.id))?.version, longVersion);
      // So does `info.description`, for the API's description.
      const longDescription = '說明'.repeat(40_000);
      await store.apis.update(versioned.id, { description: longDescription });
      assert.equal((await store.apis.findById(versioned.id))?.description, longDescription);
      const first = await store.apiSpecs.create({
        api_id: versioned.id,
        version: longVersion,
        raw_spec: 'openapi: 3.1.0',
        parsed_version: longVersion,
        is_current: true,
      });
      const second = await store.apiSpecs.create({
        api_id: versioned.id,
        version: `${longVersion}.2`,
        raw_spec: 'openapi: 3.1.0',
        parsed_version: `${longVersion}.2`,
        is_current: true,
      });
      assert.equal((await store.apiSpecs.findById(first.id))?.version, longVersion);
      await store.apiSpecChanges.create({
        api_id: versioned.id,
        revision_id: second.id,
        previous_revision_id: first.id,
        kind: 'update',
        version: `${longVersion}.2`,
        previous_version: longVersion,
        revision_seq: 2,
        report: emptySpecChangeReport(),
      });
      const [change] = (await store.apiSpecChanges.listByApi(versioned.id)).items;
      assert.equal(change?.version, `${longVersion}.2`);
      assert.equal(change?.previous_version, longVersion);

      // The largest agents object an update or publish may audit: every
      // operation a tool, every description at the length limit, multibyte.
      const description = '題'.repeat(MAX_AGENT_DESCRIPTION_LENGTH);
      const details = {
        agents: {
          operations: Array.from({ length: MAX_AGENT_TOOLS }, (_, index) => ({
            method: 'GET',
            path: `/items/${index}`,
            name: `tool_${index}`,
            description,
          })),
        },
      };
      const record = await store.auditLogs.create({
        actor_user_id: owner.id,
        actor_role: owner.role,
        action: 'test.capacity',
        target_type: 'api',
        target_id: api.id,
        details,
      });
      const page = await store.auditLogs.list({ target_type: 'api', target_id: api.id });
      assert.deepEqual(page.items.find((row) => row.id === record.id)?.details, details);
    });

    /* ── audit logs ───────────────────────────────────────────────────── */

    it('audit service: normalizes time bounds and decorates actors on every adapter', async () => {
      const actor = await makeUser({ role: 'admin' });
      const audit = createAuditService(store);
      for (const created_at of ['2026-09-08T01:46:15.000Z', '2026-09-08T01:46:15.816Z']) {
        await store.auditLogs.create({
          actor_user_id: actor.id,
          actor_role: actor.role,
          action: 'test.precision',
          target_type: 'user',
          details: {},
          created_at,
        });
      }
      for (const bound of ['2026-09-08T01:46:15Z', '2026-09-08T01:46:15.000Z']) {
        const filter = { actor_user_id: actor.id, from: bound };
        const page = await audit.list(filter);
        assert.equal(page.total, 2);
        assert.equal(await audit.count(filter), 2);
        assert.deepEqual(page.items[0]?.actor, {
          id: actor.id,
          email: actor.email,
          display_name: actor.display_name,
          role: actor.role,
        });
        assert.equal((await audit.list({ actor_user_id: actor.id, to: bound })).total, 0);
        assert.equal(await audit.count({ actor_user_id: actor.id, to: bound }), 0);
      }
    });

    it('auditLogs: appends structured details and filters every way', async () => {
      const actor = await makeUser({ role: 'admin' });
      const from = nowIso();
      const login = await store.auditLogs.create({
        actor_user_id: actor.id,
        actor_role: 'admin',
        action: 'auth.login',
        target_type: 'user',
        target_id: actor.id,
        details: { email: 'x@example.test', nested: { ok: true } },
        ip: '10.0.0.1',
      });
      assert.deepEqual(login.details, { email: 'x@example.test', nested: { ok: true } });

      await store.auditLogs.create({
        actor_user_id: actor.id,
        actor_role: 'admin',
        action: 'admin.settings_update',
        target_type: 'settings',
        details: {},
      });

      assert.equal((await store.auditLogs.list({ actor_user_id: actor.id })).total, 2);
      assert.equal(
        (await store.auditLogs.list({ actor_user_id: actor.id, action: 'auth.login' })).total,
        1,
      );
      await store.auditLogs.create({
        action: 'credential.append_rollback',
        target_type: 'credential',
        details: { credential_type: 'basicauth', withdrawn: false },
      });
      await store.auditLogs.create({
        action: 'credential.append_rollback',
        target_type: 'credential',
        details: { credential_type: 'keyauth', withdrawn: false },
      });
      assert.equal(
        (
          await store.auditLogs.list({
            action: 'credential.append_rollback',
            details: { credential_type: 'basicauth', withdrawn: false },
          })
        ).total,
        1,
      );
      // `_` and `%` are literal characters, not wildcards, and a value holding
      // `\` and `"` matches itself, on every backend (#681).
      const literal = `parity.details-${newId().slice(0, 8)}`;
      await store.auditLogs.create({
        action: literal,
        target_type: 'credential',
        details: { reference: 'aXb-100', note: 'say "hi" \\ bye' },
      });
      const misses: Record<string, string>[] = [
        { reference: 'a_b-100' },
        { reference: 'a%' },
        { refer_nce: 'aXb-100' },
      ];
      for (const details of misses) {
        const page = await store.auditLogs.list({ action: literal, details });
        assert.equal(page.total, 0, JSON.stringify(details));
      }
      const hits: Record<string, string>[] = [
        { reference: 'aXb-100' },
        { note: 'say "hi" \\ bye' },
      ];
      for (const details of hits) {
        const page = await store.auditLogs.list({ action: literal, details });
        assert.equal(page.total, 1, JSON.stringify(details));
      }
      // Only a top-level member with the same JSON type and value matches: not
      // a nested member of that name, not the text inside another value, not
      // an array holding the value, and never a string for a boolean (#681).
      const shaped = `parity.shape-${newId().slice(0, 8)}`;
      const nested = await store.auditLogs.create({
        action: shaped,
        target_type: 'credential',
        details: { outer: { reference: 'deep' }, note: '"reference":"inside"', tags: ['x'] },
      });
      const flagged = await store.auditLogs.create({
        action: shaped,
        target_type: 'credential',
        details: { flag: true, reference: 'top' },
      });
      const quoted = await store.auditLogs.create({
        action: shaped,
        target_type: 'credential',
        details: { flag: 'true' },
      });
      const shapes: [Record<string, string | boolean>, string[]][] = [
        [{ reference: 'deep' }, []],
        [{ reference: 'inside' }, []],
        [{ tags: 'x' }, []],
        [{ reference: 'top' }, [flagged.id]],
        [{ flag: true }, [flagged.id]],
        [{ flag: 'true' }, [quoted.id]],
        [{ flag: false }, []],
        [{ note: '"reference":"inside"' }, [nested.id]],
      ];
      for (const [details, ids] of shapes) {
        const page = await store.auditLogs.list({ action: shaped, details });
        assert.deepEqual(
          page.items.map((row) => row.id).sort(),
          [...ids].sort(),
          JSON.stringify(details),
        );
      }
      await assert.rejects(
        () => store.auditLogs.list({ action: shaped, details: { 'outer.reference': 'deep' } }),
        (error: unknown) => isNexusError(error) && error.code === 'INTERNAL',
      );
      assert.equal(
        await store.auditLogs.count({
          actor_user_id: actor.id,
          actions: ['auth.login', 'admin.settings_update'],
        }),
        2,
      );
      assert.equal(
        (await store.auditLogs.list({ target_type: 'user', target_id: actor.id })).total,
        1,
      );
      assert.equal(
        (await store.auditLogs.list({ actor_user_id: actor.id, from, to: isoInSeconds(60) })).total,
        2,
      );
      assert.equal(
        (await store.auditLogs.list({ actor_user_id: actor.id, to: from })).total,
        0,
        'the upper bound is exclusive',
      );
    });

    /* ── settings ─────────────────────────────────────────────────────── */

    it('settings: upserts, preserves the encrypted flag and round-trips values', async () => {
      const plainKey = `branding-${newId().slice(0, 8)}`;
      const secretKey = `smtp.password-${newId().slice(0, 8)}`;

      await store.settings.set(plainKey, { portal_name: 'Nexus', tags: ['a', 'b'] });
      const plain = await store.settings.get(plainKey);
      assert.deepEqual(plain?.value, { portal_name: 'Nexus', tags: ['a', 'b'] });
      assert.equal(plain?.encrypted, false);

      await store.settings.set(secretKey, 'v1:aa:bb:cc', true);
      const secret = await store.settings.get(secretKey);
      assert.equal(secret?.encrypted, true, 'the encrypted flag survives the round trip');
      assert.equal(secret?.value, 'v1:aa:bb:cc');

      // Upserting overwrites in place and keeps created_at.
      await store.settings.set(plainKey, { portal_name: 'Renamed' });
      const renamed = await store.settings.get(plainKey);
      assert.deepEqual(renamed?.value, { portal_name: 'Renamed' });
      assert.equal(renamed?.created_at, plain?.created_at);

      await store.settings.setMany([
        { key: plainKey, value: { portal_name: 'Batched' } },
        { key: `registration-${newId().slice(0, 8)}`, value: { open_registration: false } },
      ]);
      assert.deepEqual((await store.settings.get(plainKey))?.value, { portal_name: 'Batched' });
      assert.ok((await store.settings.all()).length >= 3);

      assert.equal(await store.settings.delete(plainKey), true);
      assert.equal(await store.settings.delete(plainKey), false);
      assert.equal(await store.settings.get(plainKey), null);
    });

    /* ── email templates ──────────────────────────────────────────────── */

    it('emailTemplates: upsert by key replaces the body and keeps the row', async () => {
      const created = await store.emailTemplates.upsert('verification', {
        subject: 'Verify',
        body_html: '<p>a</p>',
        body_text: 'a',
      });
      const replaced = await store.emailTemplates.upsert('verification', {
        subject: 'Verify now',
        body_html: '<p>b</p>',
        body_text: 'b',
      });
      assert.equal(replaced.id, created.id, 'upsert updates rather than inserting a second row');
      assert.equal(replaced.subject, 'Verify now');
      assert.equal((await store.emailTemplates.get('verification'))?.body_text, 'b');

      await store.emailTemplates.upsert('mass', {
        subject: 'Announcement',
        body_html: '<p>c</p>',
        body_text: 'c',
      });
      const all = await store.emailTemplates.list();
      assert.equal(all.length, 2);
      assert.deepEqual(
        all.map((template) => template.key),
        ['mass', 'verification'],
        'templates list by key',
      );

      assert.equal(await store.emailTemplates.delete('mass'), true);
      assert.equal(await store.emailTemplates.delete('mass'), false);
      assert.equal(await store.emailTemplates.get('mass'), null);
    });

    /* ── verification tokens ──────────────────────────────────────────── */

    it('verificationTokens: atomically claims one issue per throttle window', async () => {
      const user = await makeUser({ email: 'token-claim@example.test' });
      const first = '2026-01-01T00:00:00.000Z';
      const cutoff = '2025-12-31T23:50:00.000Z';

      const claims = await Promise.all(
        Array.from({ length: 8 }, () =>
          store.verificationTokens.claimIssue(user.id, 'password_reset', first, cutoff),
        ),
      );
      assert.equal(claims.filter(Boolean).length, 1);
      assert.equal(
        await store.verificationTokens.claimIssue(
          user.id,
          'password_reset',
          '2026-01-01T00:10:00.001Z',
          first,
        ),
        true,
      );
    });

    it('verificationTokens: a throttled claim inside a transaction commits it at once', async () => {
      // Issue #326: on MongoDB the throttled claim was an upsert that collided
      // with the existing claim's `_id`, which aborts a multi-document
      // transaction; the body then re-ran until the retry budget ran out.
      const user = await makeUser();
      const first = '2026-01-01T00:00:00.000Z';
      const second = '2026-01-01T00:05:00.000Z';
      const cutoff = '2025-12-31T23:50:00.000Z';
      const tokenHash = `claim-tx-${newId()}`;
      let runs = 0;
      const started = Date.now();
      const claims = await store.transaction(async (tx) => {
        runs += 1;
        const result = [
          await tx.verificationTokens.claimIssue(user.id, 'password_reset', first, cutoff),
          await tx.verificationTokens.claimIssue(user.id, 'password_reset', second, cutoff),
        ];
        // A write after the throttled claim, which an aborted transaction loses.
        await tx.verificationTokens.create({
          user_id: user.id,
          token_hash: tokenHash,
          purpose: 'password_reset',
          expires_at: isoInSeconds(600),
        });
        return result;
      });
      assert.deepEqual(claims, [true, false], 'the second claim is throttled, not an error');
      assert.equal(runs, 1, 'the body is not re-run');
      assert.ok(Date.now() - started < 5000, 'and the transaction commits promptly');
      assert.ok(await store.verificationTokens.findByTokenHash(tokenHash, 'password_reset'));

      // The same against a claim an earlier request already committed.
      runs = 0;
      const again = await store.transaction(async (tx) => {
        runs += 1;
        return tx.verificationTokens.claimIssue(user.id, 'password_reset', second, cutoff);
      });
      assert.equal(again, false);
      assert.equal(runs, 1);

      // An expired window is still renewed from inside a transaction.
      assert.equal(
        await store.transaction((tx) =>
          tx.verificationTokens.claimIssue(user.id, 'password_reset', second, first),
        ),
        true,
      );
    });

    it('verificationTokens: single use, then invalidation and expiry sweeps', async () => {
      const user = await makeUser();
      const tokenHash = `token-${newId()}`;
      const token = await store.verificationTokens.create({
        user_id: user.id,
        token_hash: tokenHash,
        purpose: 'email_verification',
        expires_at: isoInSeconds(600),
      });
      assert.equal(token.used_at, null);
      assert.equal(token.purpose, 'email_verification');
      assert.deepEqual(
        await store.verificationTokens.findByTokenHash(tokenHash, 'email_verification'),
        token,
      );

      await assert.rejects(
        () =>
          store.verificationTokens.create({
            user_id: user.id,
            token_hash: tokenHash,
            purpose: 'email_verification',
            expires_at: isoInSeconds(600),
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );

      assert.equal(await store.verificationTokens.markUsed(token.id, nowIso()), true);
      assert.equal(
        await store.verificationTokens.markUsed(token.id, nowIso()),
        false,
        'a token can only be burned once',
      );
      assert.ok(
        (await store.verificationTokens.findByTokenHash(tokenHash, 'email_verification'))?.used_at,
      );

      await store.verificationTokens.create({
        user_id: user.id,
        token_hash: `expired-${newId()}`,
        purpose: 'email_verification',
        expires_at: isoInSeconds(-10),
      });
      assert.equal(await store.verificationTokens.deleteExpired(nowIso()), 1);
      assert.equal(await store.verificationTokens.deleteForUser(user.id), 1);
    });

    it('verificationTokens: purpose partitions lookups, throttle reads and sweeps', async () => {
      const user = await makeUser();
      const resetHash = `reset-${newId()}`;
      const reset = await store.verificationTokens.create({
        user_id: user.id,
        token_hash: resetHash,
        purpose: 'password_reset',
        expires_at: isoInSeconds(600),
      });

      // A reset token is invisible to the verification flow and vice versa —
      // this is what stops one flow redeeming the other's links.
      assert.equal(
        await store.verificationTokens.findByTokenHash(resetHash, 'email_verification'),
        null,
      );
      assert.deepEqual(
        await store.verificationTokens.findByTokenHash(resetHash, 'password_reset'),
        reset,
      );

      const now = nowIso();
      assert.deepEqual(
        await store.verificationTokens.findLatestLiveForUser(user.id, 'password_reset', now),
        reset,
        'the live reset token is what the resend throttle sees',
      );
      assert.equal(
        await store.verificationTokens.findLatestLiveForUser(user.id, 'email_verification', now),
        null,
      );

      // Burned and expired tokens are not "live": neither should throttle a
      // request for a link the user can no longer use.
      await store.verificationTokens.markUsed(reset.id, nowIso());
      assert.equal(
        await store.verificationTokens.findLatestLiveForUser(user.id, 'password_reset', now),
        null,
        'a burned token no longer throttles',
      );
      await store.verificationTokens.create({
        user_id: user.id,
        token_hash: `stale-${newId()}`,
        purpose: 'password_reset',
        expires_at: isoInSeconds(-10),
      });
      assert.equal(
        await store.verificationTokens.findLatestLiveForUser(user.id, 'password_reset', now),
        null,
        'an expired token no longer throttles',
      );

      await store.verificationTokens.create({
        user_id: user.id,
        token_hash: `verify-${newId()}`,
        purpose: 'email_verification',
        expires_at: isoInSeconds(600),
      });
      assert.equal(
        await store.verificationTokens.deleteForUser(user.id, 'password_reset'),
        2,
        'a purpose-scoped sweep leaves the other flow alone',
      );
      assert.equal(await store.verificationTokens.deleteForUser(user.id), 1);
    });

    /* ── leases ───────────────────────────────────────────────────────── */

    it('leases: one holder at a time, taken over only after expiry', async () => {
      const key = `consumer-${newId()}`;
      const past = '2020-01-01T00:00:00.000Z';
      const future = isoInSeconds(600);
      const now = nowIso();

      assert.equal(await store.leases.acquire(key, 'instance-a', future, now), true);
      assert.equal(
        await store.leases.acquire(key, 'instance-b', future, now),
        false,
        'a live lease is refused, whoever asks',
      );
      assert.equal(
        await store.leases.acquire(key, 'instance-a', future, now),
        false,
        'and refused to the holder too — the lock is not re-entrant',
      );

      // Rewrite the row to one that expired in the past, the way a crashed
      // holder leaves it, and prove the next caller inherits it.
      assert.equal(await store.leases.renew(key, 'instance-a', past), true);
      assert.equal(await store.leases.acquire(key, 'instance-b', future, now), true);
      assert.equal(
        await store.leases.release(key, 'instance-a'),
        false,
        'the previous owner can no longer release what it lost',
      );
      assert.equal(
        await store.leases.acquire(key, 'instance-c', future, now),
        false,
        'the row survived the non-owner release',
      );

      assert.equal(await store.leases.release(key, 'instance-b'), true);
      assert.equal(
        await store.leases.acquire(key, 'instance-c', future, now),
        true,
        'a released lease is free immediately, without waiting for expiry',
      );
      assert.equal(await store.leases.release(key, 'instance-c'), true);
    });

    it('leases: renewal and the expiry sweep', async () => {
      const key = `proxy-${newId()}`;
      const now = nowIso();
      assert.equal(await store.leases.acquire(key, 'holder', isoInSeconds(600), now), true);
      assert.equal(
        await store.leases.renew(key, 'someone-else', isoInSeconds(600)),
        false,
        'only the owner may extend a lease',
      );
      assert.equal(await store.leases.renew(key, 'holder', isoInSeconds(1200)), true);
      assert.equal(await store.leases.deleteExpired(now), 0, 'a live lease is not swept');

      assert.equal(await store.leases.renew(key, 'holder', '2020-01-01T00:00:00.000Z'), true);
      assert.equal(await store.leases.deleteExpired(nowIso()), 1);
      assert.equal(await store.leases.renew(key, 'holder', isoInSeconds(600)), false);
    });

    it('leases: exactly one of ten concurrent acquires wins the key', async () => {
      const key = `race-${newId()}`;
      const now = nowIso();
      const expiresAt = isoInSeconds(600);

      const results = await Promise.all(
        Array.from({ length: 10 }, (_unused, index) =>
          store.leases.acquire(key, `instance-${index}`, expiresAt, now),
        ),
      );
      assert.equal(results.filter(Boolean).length, 1);
    });

    it('leases: verify names the current holder and nothing else', async () => {
      const key = `fence-${newId()}`;
      assert.equal(await store.leases.verify(key, 'token-a'), false, 'no row, no holder');

      assert.equal(await store.leases.acquire(key, 'token-a', isoInSeconds(600), nowIso()), true);
      assert.equal(await store.leases.verify(key, 'token-a'), true);
      assert.equal(await store.leases.verify(key, 'token-b'), false);

      // Lapsed but never taken over: nobody can have acted under the key
      // without replacing the token, so the lapsed holder still holds it.
      assert.equal(await store.leases.renew(key, 'token-a', '2020-01-01T00:00:00.000Z'), true);
      assert.equal(await store.leases.verify(key, 'token-a'), true);

      assert.equal(await store.leases.acquire(key, 'token-b', isoInSeconds(600), nowIso()), true);
      assert.equal(await store.leases.verify(key, 'token-a'), false, 'a replaced token is out');
      assert.equal(await store.leases.verify(key, 'token-b'), true);

      // Twice in one transaction: the second check re-stamps a row the first
      // one just stamped, and must still count it (MySQL's FOUND_ROWS, and a
      // MongoDB update that would otherwise be a no-op).
      const twice = await store.transaction(async (tx) => {
        const first = await tx.leases.verify(key, 'token-b');
        return first && (await tx.leases.verify(key, 'token-b'));
      });
      assert.equal(twice, true);

      assert.equal(await store.leases.release(key, 'token-b'), true);
      assert.equal(await store.leases.verify(key, 'token-b'), false, 'a released lease is gone');
    });

    it('leases: a transaction whose lease was taken over rolls back (issue #384)', async () => {
      const key = `fence-${newId()}`;
      const { repo, tokens } = stallingLeases(store.leases);
      const serialize = createKeyedSerializer({ leases: repo, waitMs: 0 });
      const writeUser = (email: string): Promise<void> =>
        store.transaction(async (tx) => {
          await tx.users.create({
            email,
            password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
            display_name: 'Fenced',
            role: 'client',
            status: 'active',
            email_verified: false,
          });
        });

      const kept = `fence-kept-${newId()}@example.test`;
      await serialize(key, () => writeUser(kept));
      assert.ok(await store.users.findByEmail(kept), 'a current holder commits');

      const stale = `fence-stale-${newId()}@example.test`;
      await assert.rejects(
        () =>
          serialize(key, async () => {
            const token = tokens.get(key);
            assert.ok(token);
            // The stall: the lease lapses and another instance takes the key.
            assert.equal(await store.leases.renew(key, token, '2020-01-01T00:00:00.000Z'), true);
            assert.equal(
              await store.leases.acquire(key, 'other-instance', isoInSeconds(600), nowIso()),
              true,
            );
            await writeUser(stale);
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      assert.equal(await store.users.findByEmail(stale), null, 'the stale write rolled back');
      assert.equal(
        await store.leases.release(key, 'other-instance'),
        true,
        'the new owner still holds the key',
      );
    });

    it('leases: a takeover that lands mid-transaction is refused and rolls back', async () => {
      const key = `fence-${newId()}`;
      const { repo, tokens } = stallingLeases(store.leases);
      const serialize = createKeyedSerializer({ leases: repo, waitMs: 0 });
      const user = (email: string): Parameters<NexusStore['users']['create']>[0] => ({
        email,
        password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
        display_name: 'Fenced',
        role: 'client',
        status: 'active',
        email_verified: false,
      });
      const first = `fence-mid-a-${newId()}@example.test`;
      const second = `fence-mid-b-${newId()}@example.test`;
      let tookOver = false;

      await assert.rejects(
        () =>
          serialize(key, () =>
            store.transaction(async (tx) => {
              await tx.users.create(user(first));
              // The takeover lands after the body has written and before it
              // commits. On the pooled adapters it commits on a connection of
              // its own; SQLite has one connection, so there it runs inside
              // this transaction — the only interleaving that adapter allows.
              // Once only, since a pooled adapter may re-run the body.
              if (!tookOver) {
                tookOver = true;
                const token = tokens.get(key);
                assert.ok(token);
                const lapsed = '2020-01-01T00:00:00.000Z';
                assert.equal(await store.leases.renew(key, token, lapsed), true);
                assert.equal(
                  await store.leases.acquire(key, 'other-instance', isoInSeconds(600), nowIso()),
                  true,
                );
              }
              await tx.users.create(user(second));
            }),
          ),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      assert.ok(tookOver, 'the takeover landed inside the body');
      assert.equal(await store.users.findByEmail(first), null, 'the write before it rolled back');
      assert.equal(await store.users.findByEmail(second), null, 'the write after it rolled back');
      // Still held on the pooled adapters; on SQLite the takeover rolled back
      // with the transaction it ran in.
      await store.leases.release(key, 'other-instance');
    });

    it('leases: refuses an over-long key instead of truncating it', async () => {
      // `edge_leases.key` is VARCHAR(255) on MySQL; `INSERT IGNORE` would
      // silently truncate and report "acquired" for a key it did not store.
      const now = nowIso();
      const future = isoInSeconds(600);

      // Exactly the limit is stored faithfully and stays acquirable.
      const boundary = 'k'.repeat(255);
      assert.equal(await store.leases.acquire(boundary, 'instance-a', future, now), true);
      assert.equal(await store.leases.release(boundary, 'instance-a'), true);

      await assert.rejects(
        () => store.leases.acquire('k'.repeat(256), 'instance-a', future, now),
        (error: unknown) =>
          isNexusError(error) && error.code === 'INTERNAL' && LEASE_KEY.test(error.message),
      );
    });

    /* ── transactions ─────────────────────────────────────────────────── */

    it('transactions: commit when the body resolves', async () => {
      const email = `tx-commit-${newId()}@example.test`;
      await store.transaction(async (tx) => {
        await tx.users.create({
          email,
          password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
          display_name: 'Committed',
          role: 'client',
          status: 'active',
          email_verified: false,
        });
      });
      assert.ok(await store.users.findByEmail(email));
    });

    it('transactions: roll back every statement when the body throws', async () => {
      const email = `tx-rollback-${newId()}@example.test`;
      await assert.rejects(
        () =>
          store.transaction(async (tx) => {
            await tx.users.create({
              email,
              password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
              display_name: 'Rolled back',
              role: 'client',
              status: 'active',
              email_verified: false,
            });
            assert.ok(await tx.users.findByEmail(email), 'visible inside the transaction');
            throw new Error('boom');
          }),
        BOOM,
      );
      assert.equal(await store.users.findByEmail(email), null);
    });

    it('transactions: a nested call joins the outer one instead of nesting', async () => {
      const email = `tx-nested-${newId()}@example.test`;
      await store.transaction(async (tx) => {
        await tx.transaction(async (inner) => {
          await inner.users.create({
            email,
            password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
            display_name: 'Nested',
            role: 'client',
            status: 'active',
            email_verified: false,
          });
        });
      });
      assert.ok(await store.users.findByEmail(email));
    });

    it('transactions: a nested rollback discards the whole outer body', async () => {
      const email = `tx-nested-rollback-${newId()}@example.test`;
      await assert.rejects(
        () =>
          store.transaction(async (tx) =>
            tx.transaction(async (inner) => {
              await inner.users.create({
                email,
                password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
                display_name: 'Nested rollback',
                role: 'client',
                status: 'active',
                email_verified: false,
              });
              throw new Error('inner boom');
            }),
          ),
        INNER_BOOM,
      );
      assert.equal(await store.users.findByEmail(email), null);
    });

    it('transactions: bodies are serialised', async () => {
      const order: string[] = [];
      await Promise.all([
        store.transaction(async () => {
          order.push('a:start');
          await new Promise((resolve) => setImmediate(resolve));
          order.push('a:end');
        }),
        store.transaction(async () => {
          order.push('b:start');
          order.push('b:end');
        }),
      ]);
      assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end']);
    });

    /* ── bootstrap ────────────────────────────────────────────────────── */

    // The founder's seat, driven through the real auth service over a fresh
    // store of this adapter (the suite's own store has users by now). The
    // account, the claim record and the audit row must commit together, and a
    // failure after any of them must leave the seat open for the next attempt.

    it('bootstrap: a failure after the founder is created rolls the whole seat back', async () => {
      const fresh = await makeStore();
      try {
        const faults = faultInjectingStore(fresh.store);
        const auth = authServiceOver(faults.store);
        assert.equal(await auth.bootstrapRequired(), true);

        // One failure right after the account insert, one right after the claim.
        for (const [repo, method] of [
          ['settings', 'set'],
          ['auditLogs', 'create'],
        ] as const) {
          faults.failNext(repo, method);
          await assert.rejects(
            () => auth.register(candidate('founder@example.test'), ANONYMOUS_REQUEST),
            INJECTED_FAILURE,
          );
          assert.deepEqual(faults.pending(), [], `${repo}.${method} was reached`);
          assert.equal(await fresh.store.users.count(), 0, `${repo}.${method}: rolled back`);
          assert.equal(await fresh.store.settings.get(SUPER_ADMIN_CLAIM_KEY), null);
          assert.equal(await fresh.store.auditLogs.count({ action: 'auth.register' }), 0);
          assert.equal(await auth.bootstrapRequired(), true, 'the seat is still open');
        }

        const seated = await auth.register(candidate('founder@example.test'), ANONYMOUS_REQUEST);
        assert.equal(seated.user.role, 'super_admin');
        assert.equal(seated.user.email_verified, true);
        assert.ok(seated.issued, 'the founder lands signed in');
        const claim = await fresh.store.settings.get(SUPER_ADMIN_CLAIM_KEY);
        assert.equal((claim?.value as { user_id: string }).user_id, seated.user.id);
        assert.equal(await fresh.store.auditLogs.count({ action: 'auth.register' }), 1);
        assert.equal(await auth.bootstrapRequired(), false);

        // The token is inert now: a replay is an ordinary member.
        const member = await auth.register(candidate('member@example.test'), ANONYMOUS_REQUEST);
        assert.equal(member.user.role, 'client');
        assert.equal(await fresh.store.users.countActiveSuperAdmins(), 1);
      } finally {
        await fresh.teardown();
      }
    });

    it('bootstrap: a stranded portal is recoverable through the token alone', async () => {
      const fresh = await makeStore();
      try {
        // What the pre-#80 code left behind: the account with the role it asked
        // for, a claim in its name, and no promotion.
        const stranded = await fresh.store.users.create({
          email: 'stranded@example.test',
          password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
          display_name: 'Stranded Founder',
          role: 'client',
          status: 'active',
          email_verified: true,
        });
        await fresh.store.settings.set(SUPER_ADMIN_CLAIM_KEY, {
          user_id: stranded.id,
          claimed_at: nowIso(),
        });
        const auth = authServiceOver(fresh.store);
        assert.equal(await auth.bootstrapRequired(), true, 'accounts exist, but nobody runs them');

        const forbidden = (error: unknown): boolean =>
          isNexusError(error) && error.code === 'FORBIDDEN';
        await assert.rejects(
          () => auth.register(candidate('joiner@example.test', null), ANONYMOUS_REQUEST),
          forbidden,
        );
        const wrongToken = candidate('guesser@example.test', `${BOOTSTRAP_TOKEN}x`);
        await assert.rejects(() => auth.register(wrongToken, ANONYMOUS_REQUEST), forbidden);
        assert.equal(await fresh.store.users.count(), 1, 'refusals write nothing');

        const seated = await auth.register(candidate('operator@example.test'), ANONYMOUS_REQUEST);
        assert.equal(seated.user.role, 'super_admin');
        const claim = await fresh.store.settings.get(SUPER_ADMIN_CLAIM_KEY);
        assert.equal((claim?.value as { user_id: string }).user_id, seated.user.id);
        assert.equal((await fresh.store.users.findById(stranded.id))?.role, 'client');
        assert.equal(await auth.bootstrapRequired(), false);
      } finally {
        await fresh.teardown();
      }
    });

    it('bootstrap: two services over one database seat exactly one founder', async () => {
      const fresh = await makeStore();
      try {
        const instances = [authServiceOver(fresh.store), authServiceOver(fresh.store)];
        const inFlight: Promise<RegisterResult>[] = [];
        instances.forEach((auth, which) => {
          for (const index of [0, 1]) {
            const input = candidate(`racer-${which}-${index}@example.test`);
            inFlight.push(auth.register(input, ANONYMOUS_REQUEST));
          }
        });
        const results = await Promise.all(inFlight);
        const founders = results.filter((result) => result.user.role === 'super_admin');
        assert.equal(founders.length, 1, results.map((result) => result.user.role).join(', '));
        for (const loser of results.filter((result) => result.user.role !== 'super_admin')) {
          assert.equal(loser.user.role, 'client');
        }
        assert.equal(await fresh.store.users.countActiveSuperAdmins(), 1);
        const claim = await fresh.store.settings.get(SUPER_ADMIN_CLAIM_KEY);
        assert.equal((claim?.value as { user_id: string }).user_id, founders[0]?.user.id);
      } finally {
        await fresh.teardown();
      }
    });

    it('lifecycle: closing twice is safe', async () => {
      // The suite's own store must stay open, so exercise a second one.
      const extra = await makeStore();
      await extra.store.close();
      await extra.store.close();
      await extra.teardown();
    });

    /* ── adapter parity (issue #345) ───────────────────────────────────── */

    it('search matches backslashes, percent signs and underscores literally (issue #595)', async () => {
      // PostgreSQL and MySQL use POSITION and MongoDB an escaped regex; SQLite
      // used LIKE with an unescaped escape character, so a backslash in the
      // term was read as pattern syntax.
      const marker = newId().slice(0, 8);
      const names = [
        `North\\West ${marker}`,
        `NorthWest ${marker}`,
        `X\\% ${marker}`,
        `X\\Y ${marker}`,
        `X\\YZZ ${marker}`,
        `Tail\\ ${marker}`,
        `A\\_B ${marker}`,
        `A_B ${marker}`,
        `AxB ${marker}`,
        `50% ${marker}`,
        `500 ${marker}`,
      ];
      for (const name of names) await store.organizations.create({ name });
      const search = async (q: string): Promise<{ names: string[]; total: number }> => {
        const result = await store.organizations.list({ q, limit: 50 });
        return {
          names: result.items
            .map((entry) => entry.name)
            .filter((name) => name.endsWith(marker))
            .sort(),
          total: result.total,
        };
      };
      const cases: Array<[string, string[]]> = [
        [`north\\west ${marker}`, [`North\\West ${marker}`]],
        [`X\\% ${marker}`, [`X\\% ${marker}`]],
        [`Tail\\ ${marker}`, [`Tail\\ ${marker}`]],
        [`A\\_B ${marker}`, [`A\\_B ${marker}`]],
        [`A_B ${marker}`, [`A_B ${marker}`]],
        [`50% ${marker}`, [`50% ${marker}`]],
      ];
      for (const [q, expected] of cases) {
        assert.deepEqual(await search(q), { names: expected.sort(), total: expected.length }, q);
      }
      assert.deepEqual(
        (await search(`\\`)).names.filter((name) => name.endsWith(marker)),
        [
          `A\\_B ${marker}`,
          `North\\West ${marker}`,
          `Tail\\ ${marker}`,
          `X\\% ${marker}`,
          `X\\Y ${marker}`,
          `X\\YZZ ${marker}`,
        ].sort(),
        'a lone backslash matches every name holding one',
      );
    });

    it('organizations and applications enforce Unicode case-insensitive unique names', async () => {
      // SQLite's built-in lower() folds ASCII only; the search filter and the
      // case-insensitive unique indexes must agree with JS toLowerCase, as they
      // already do on PostgreSQL, MySQL and MongoDB.
      const name = `Übersicht-${newId().slice(0, 8)}`;
      const org = await store.organizations.create({ name });
      await assert.rejects(
        () => store.organizations.create({ name: name.toLowerCase() }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
        'one owner cannot keep both "Übersicht" and "übersicht"',
      );
      const searched = await store.organizations.list({ q: name.toLowerCase(), limit: 10 });
      assert.ok(
        searched.items.some((entry) => entry.id === org.id),
        'search finds the fold',
      );

      const owner = await makeUser({ role: 'client' });
      const appName = `Émile-${newId().slice(0, 8)}`;
      const app = await store.applications.create({
        owner_user_id: owner.id,
        name: appName,
        status: 'active',
      });
      assert.equal(app.name, appName);
      await assert.rejects(
        () =>
          store.applications.create({
            owner_user_id: owner.id,
            name: appName.toLowerCase(),
            status: 'active',
          }),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
    });

    it('filters combine singular and plural forms on the same field (both must hold)', async () => {
      const superAdmin = await makeUser({ role: 'super_admin' });
      const providerUser = await makeUser({ role: 'provider' });
      const client = await makeUser({ role: 'client' });
      const myIds = [superAdmin.id, providerUser.id, client.id];

      // role AND roles: a super_admin among { client, provider } matches none.
      const overlapping = await store.users.list({
        ids: myIds,
        role: 'super_admin',
        roles: ['client', 'provider'],
      });
      assert.equal(overlapping.total, 0);
      assert.equal((await store.users.list({ ids: myIds, roles: ['client'] })).total, 1);

      // api_id AND api_ids on grants.
      const provider = await makeUser({ role: 'provider' });
      const apiA = await makeApi(provider.id);
      const apiB = await makeApi(provider.id);
      await store.grants.create({
        api_id: apiA.id,
        user_id: client.id,
        acl_group: `nexus:api:${apiA.id}:approved`,
        status: 'active',
        granted_by: provider.id,
      });
      assert.equal((await store.grants.list({ api_id: apiA.id, api_ids: [apiB.id] })).total, 0);
      assert.equal((await store.grants.list({ api_id: apiA.id })).total, 1);

      // action AND actions on audit logs.
      const actionA = `parity.approve-${newId().slice(0, 8)}`;
      const actionB = `parity.revoke-${newId().slice(0, 8)}`;
      await store.auditLogs.create({ action: actionA, target_type: 'grant', details: {} });
      await store.auditLogs.create({ action: actionB, target_type: 'grant', details: {} });
      assert.equal((await store.auditLogs.list({ action: actionA, actions: [actionB] })).total, 0);
      assert.equal((await store.auditLogs.list({ action: actionA })).total, 1);
    });

    it('notifications: createMany is atomic — a failing row rolls back the whole batch', async () => {
      const user = await makeUser();
      const sharedId = newId();
      // Two rows claiming one id: the second insert fails and must roll the first back too.
      const attempt = store.notifications.createMany([
        { id: sharedId, user_id: user.id, type: 'system', title: 'One', body: 'a' },
        { id: sharedId, user_id: user.id, type: 'system', title: 'Two', body: 'b' },
      ]);
      await assert.rejects(attempt);
      assert.equal(
        await store.notifications.findById(sharedId),
        null,
        'nothing of the batch survives a duplicate key',
      );
    });

    it('notifications: createMany keeps input order, ids and stamps across statements', async () => {
      const users = [await makeUser(), await makeUser()];
      // More than two statements' worth, some rows pinning an id or a time.
      const inputs = Array.from({ length: 250 }, (_, index) => ({
        ...(index % 3 === 0 ? { id: newId() } : {}),
        ...(index % 5 === 0 ? { created_at: isoInSeconds(-index) } : {}),
        user_id: users[index % 2]!.id,
        type: 'system' as const,
        title: `Notice ${index}`,
        body: 'é'.repeat(index),
        link: index % 2 === 0 ? '/messages' : null,
      }));
      const created = await store.notifications.createMany(inputs);
      assert.equal(created.length, inputs.length);
      inputs.forEach((input, index) => {
        const row = created[index];
        assert.ok(row);
        assert.equal(row.title, input.title);
        assert.equal(row.user_id, input.user_id);
        assert.equal(row.body, input.body);
        assert.equal(row.link, input.link);
        assert.equal(row.read_at, null);
        if (input.id !== undefined) assert.equal(row.id, input.id);
        if (input.created_at !== undefined) {
          assert.equal(row.created_at, input.created_at);
          assert.equal(row.updated_at, input.created_at);
        }
      });
      assert.equal(new Set(created.map((row) => row.id)).size, inputs.length);
      assert.deepEqual(await store.notifications.findById(created[249]!.id), created[249]);
      assert.equal(await store.notifications.countUnread(users[0]!.id), 125);
    });

    it('notifications: a failure in a later statement rolls back the earlier ones', async () => {
      const user = await makeUser();
      const batch = Array.from({ length: 250 }, () => ({
        id: newId(),
        user_id: user.id,
        type: 'system' as const,
        title: 'One of many',
        body: 'a',
      }));
      const duplicate = [...batch.slice(0, 249), { ...batch[249]!, id: batch[0]!.id }];
      await assert.rejects(store.notifications.createMany(duplicate));
      const stranger = [...batch.slice(0, 249), { ...batch[249]!, user_id: newId() }];
      // MongoDB has no foreign keys, so only the SQL adapters refuse this one.
      if (store.driver !== 'mongodb') {
        await assert.rejects(store.notifications.createMany(stranger));
      }
      assert.equal(await store.notifications.countUnread(user.id), 0);

      // Inside a caller's transaction the whole batch shares that one's fate.
      await assert.rejects(
        store.transaction(async (tx) => {
          assert.equal((await tx.notifications.createMany(batch)).length, 250);
          throw new Error('roll back');
        }),
        ROLL_BACK,
      );
      assert.equal(await store.notifications.countUnread(user.id), 0);
    });

    it('settings: setMany is atomic — a failing entry rolls back the whole batch', async () => {
      const firstKey = `atomic-${newId().slice(0, 8)}`;
      // A BigInt is not JSON-serialisable, so the second upsert throws midway
      // through the batch and must roll the first entry back too.
      const attempt = store.settings.setMany([
        { key: firstKey, value: { saved: true } },
        { key: `atomic-bad-${newId().slice(0, 8)}`, value: 1n },
      ]);
      await assert.rejects(attempt, BIGINT);
      assert.equal(await store.settings.get(firstKey), null, 'the earlier entry was rolled back');
    });
  });
}

/* ── Registration ───────────────────────────────────────────────────────── */

/** Register a suite, or a single skipped test explaining how to enable it. */
function register(
  label: string,
  url: string | undefined,
  variable: string,
  makeStore: (url: string) => Promise<SmokeTarget>,
): void {
  if (url === undefined || url.trim() === '') {
    describe(`store contract — ${label}`, () => {
      it(`skipped — set ${variable} to run against a real ${label} server`, {
        skip: `${variable} is not set`,
      });
    });
    return;
  }
  runSmokeSuite(label, () => makeStore(url));
}

// CI's store-contract lanes set NEXUS_TEST_SKIP_SQLITE=true: `npm test` in
// every `checks` leg already runs the SQLite suite, and repeating it serially
// before each pooled backend cost each lane about two minutes.
if (process.env.NEXUS_TEST_SKIP_SQLITE === 'true') {
  describe('store contract — sqlite', () => {
    it('skipped — NEXUS_TEST_SKIP_SQLITE=true; `npm test` runs it', {
      skip: 'NEXUS_TEST_SKIP_SQLITE is true',
    });
  });
} else {
  runSmokeSuite('sqlite', sqliteTarget);
}
register(
  'postgres',
  process.env.NEXUS_TEST_POSTGRES_URL,
  'NEXUS_TEST_POSTGRES_URL',
  postgresTarget,
);
register('mysql', MYSQL_TEST_URL, 'NEXUS_TEST_MYSQL_URL', mysqlTarget);
register('mongodb', process.env.NEXUS_TEST_MONGO_URL, 'NEXUS_TEST_MONGO_URL', mongoTarget);

/* ── The MongoDB replica-set rule ───────────────────────────────────────── */

const standaloneUrl = process.env.NEXUS_TEST_MONGO_STANDALONE_URL;

describe('mongodb standalone rule', () => {
  if (standaloneUrl === undefined || standaloneUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_MONGO_STANDALONE_URL to run', {
      skip: 'NEXUS_TEST_MONGO_STANDALONE_URL is not set',
    });
    return;
  }

  runGatewayRecoveryAtomicityContract(
    'mongodb standalone',
    () => mongoTarget(standaloneUrl, true),
    false,
  );
  runOutboxFencingContract('mongodb standalone', () => mongoTarget(standaloneUrl, true));

  it('refuses to start against a standalone deployment', async () => {
    const store = createStore(
      testConfig('mongodb', withDatabase(standaloneUrl, throwawayDbName())),
    );
    try {
      await assert.rejects(
        () => store.init(),
        (error: unknown) =>
          isNexusError(error) &&
          error.code === 'INTERNAL' &&
          STANDALONE.test(error.message) &&
          ALLOW_STANDALONE_MENTION.test(error.message),
      );
    } finally {
      await store.close();
    }
  });

  it('starts with degraded transactions when standalone is explicitly allowed', async () => {
    const database = throwawayDbName();
    const config = loadConfig({
      NEXUS_SECRET_KEY: SECRET,
      FERRUM_ADMIN_JWT_SECRET: SECRET,
      NEXUS_ENV: 'test',
      NEXUS_DB_DRIVER: 'mongodb',
      NEXUS_DB_URL: withDatabase(standaloneUrl, database),
      NEXUS_DB_ALLOW_STANDALONE: 'true',
    });
    const store = createStore(config);
    try {
      await store.init();
      await store.migrate();

      let ranAtomicBody = false;
      await assert.rejects(
        () =>
          store.transaction(
            async () => {
              ranAtomicBody = true;
            },
            { requireAtomic: true },
          ),
        (error: unknown) => isNexusError(error) && error.code === 'CONFLICT',
      );
      assert.equal(ranAtomicBody, false);

      // The body still runs and still commits its writes; what it loses is
      // atomicity, which is the documented trade of the opt-in.
      const email = `standalone-${newId()}@example.test`;
      await store.transaction(async (tx) => {
        await tx.users.create({
          email,
          password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
          display_name: 'Degraded',
          role: 'client',
          status: 'active',
          email_verified: false,
        });
      });
      const owner = await store.users.findByEmail(email);
      assert.ok(owner);

      // `apiSpecs.create` and `setCurrent` open a transaction of their own to
      // make the current-revision swap atomic. On a standalone deployment that
      // has to degrade to plain sequential writes, not fail with "Transaction
      // numbers are only allowed on a replica set member or mongos".
      const api = await store.apis.create({
        name: 'Standalone API',
        slug: `standalone-${newId().slice(0, 8)}`,
        owner_user_id: owner.id,
        namespace: 'nexus',
        version: '1.0.0',
        spec_format: 'openapi',
        requestable: true,
        auth_plugin: 'key_auth',
        status: 'published',
        visibility: 'public',
      });
      const v1 = await store.apiSpecs.create({
        api_id: api.id,
        version: '1',
        raw_spec: 'openapi: 3.0.0',
        is_current: true,
      });
      const v2 = await store.apiSpecs.create({
        api_id: api.id,
        version: '2',
        raw_spec: 'openapi: 3.1.0',
        is_current: true,
      });
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.id, v2.id);
      await store.apiSpecs.setCurrent(api.id, v1.id);
      assert.equal((await store.apiSpecs.findCurrentByApi(api.id))?.id, v1.id);
    } finally {
      const cleaner = new MongoClient(withDatabase(standaloneUrl, database));
      try {
        await cleaner.connect();
        await cleaner.db(database).dropDatabase();
      } finally {
        await cleaner.close();
        await store.close();
      }
    }
  });
});

/* ── The MongoDB newest-message index ───────────────────────────────────── */

const mongoUrl = process.env.NEXUS_TEST_MONGO_URL;

/**
 * Assert that the `$lookup` of an explained pipeline seeks `index` and examines
 * `documents` documents. MongoDB reports a `$lookup`'s execution statistics from
 * 5.0 on, so on a 4.4 server this checks nothing.
 */
async function assertLookupSeeks(
  mongo: MongoClient,
  plan: Document,
  index: string,
  documents: number,
): Promise<void> {
  const { version } = await mongo.db('admin').command({ buildInfo: 1 });
  if (Number.parseInt(String(version), 10) < 5) return;
  const stages = (plan.stages ?? []) as Document[];
  const lookupStage = stages.find((stage) => '$lookup' in stage);
  assert.ok(lookupStage, JSON.stringify(plan));
  assert.ok(
    (lookupStage.indexesUsed as string[] | undefined)?.includes(index),
    JSON.stringify(lookupStage),
  );
  assert.equal(lookupStage.totalDocsExamined, documents, JSON.stringify(lookupStage));
}

describe('mongodb newest-message index', () => {
  if (mongoUrl === undefined || mongoUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_MONGO_URL to run', { skip: 'NEXUS_TEST_MONGO_URL is not set' });
    return;
  }

  it("reads each thread's newest message through ix_messages_thread_latest", async () => {
    const database = throwawayDbName();
    const url = withDatabase(mongoUrl, database);
    const store = createStore(testConfig('mongodb', url));
    const mongo = new MongoClient(url);
    try {
      await store.init();
      await store.migrate();
      await mongo.connect();
      const db = mongo.db(database);
      const messages = db.collection('messages');

      // The base schema's thread index has the whole newest-first sort as its
      // key; the older `(thread_id, created_at)` one no longer exists.
      const indexes = await messages.indexes();
      const latestIndex = indexes.find((index) => index.name === 'ix_messages_thread_latest');
      assert.ok(latestIndex, 'the newest-message index exists');
      assert.deepEqual(Object.entries(latestIndex.key), [
        ['thread_id', 1],
        ['created_at', -1],
        ['_id', -1],
      ]);
      assert.equal(
        indexes.some((index) => index.name === 'ix_messages_thread'),
        false,
        'the superseded index is not created',
      );

      const makeIndexUser = (role: 'client' | 'provider'): Promise<UserRecord> =>
        store.users.create({
          email: `${newId()}@example.test`,
          password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
          display_name: 'Index User',
          role,
          status: 'active',
          email_verified: false,
        });
      const sender = await makeIndexUser('client');
      const recipient = await makeIndexUser('provider');
      const makeIndexThread = (subject: string): Promise<ThreadRecord> =>
        store.threads.create({
          subject,
          created_by: sender.id,
          participant_a: sender.id,
          participant_b: recipient.id,
        });
      const busy = await makeIndexThread('Busy');
      const quiet = await makeIndexThread('Quiet');

      // A long history, then two messages tied on the newest timestamp: the
      // larger id wins, as in every other adapter.
      for (let age = 60; age > 10; age -= 1) {
        await store.messages.create({
          thread_id: busy.id,
          sender_user_id: sender.id,
          body: `History ${age}`,
          created_at: isoInSeconds(-age),
        });
      }
      const tiedAt = isoInSeconds(-5);
      const [lowId, highId] = [newId(), newId()].sort();
      const tiedHigh = await store.messages.create({
        id: highId,
        thread_id: busy.id,
        sender_user_id: recipient.id,
        body: 'Tied, larger id',
        created_at: tiedAt,
      });
      await store.messages.create({
        id: lowId,
        thread_id: busy.id,
        sender_user_id: sender.id,
        body: 'Tied, smaller id',
        created_at: tiedAt,
      });
      const only = await store.messages.create({
        thread_id: quiet.id,
        sender_user_id: sender.id,
        body: 'Only message',
        created_at: isoInSeconds(-30),
      });

      const latest = await store.messages.findLatestByThreads([busy.id, quiet.id]);
      assert.deepEqual(
        new Map(latest.map((message) => [message.thread_id, message.id])),
        new Map([
          [busy.id, tiedHigh.id],
          [quiet.id, only.id],
        ]),
      );

      // The production pipeline's `$lookup` seeks the index once per thread:
      // it examines one message per thread instead of fetching and sorting
      // the busy thread's whole history.
      const aggregatePlan = await db
        .collection('message_threads')
        .aggregate(latestMessagesPipeline([busy.id, quiet.id]))
        .explain('executionStats');
      await assertLookupSeeks(mongo, aggregatePlan, 'ix_messages_thread_latest', 2);

      // The same seek as a plain find: a single document examined.
      const plan = await messages
        .find({ thread_id: busy.id })
        .sort({ created_at: -1, _id: -1 })
        .limit(1)
        .explain('executionStats');
      assert.equal(plan.executionStats?.totalDocsExamined, 1);
      assert.match(JSON.stringify(plan.queryPlanner?.winningPlan), IX_MESSAGES_THREAD_LATEST);
    } finally {
      try {
        await mongo.connect();
        await mongo.db(database).dropDatabase();
      } finally {
        await mongo.close();
        await store.close();
      }
    }
  });
});

/** One account with 30 requests for each of two APIs, for the newest-request plan tests. */
async function seedRequestHistory(
  store: NexusStore,
): Promise<{ userId: string; apiIds: string[]; newestIds: string[] }> {
  const client = await store.users.create({
    email: `${newId()}@example.test`,
    password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
    display_name: 'Index User',
    role: 'client',
    status: 'active',
    email_verified: false,
  });
  const apiIds: string[] = [];
  const newestIds: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    const api = await store.apis.create({
      name: 'Index API',
      slug: `index-${newId()}`,
      owner_user_id: client.id,
      namespace: 'nexus',
      version: '1.0.0',
      spec_format: 'openapi',
      requestable: true,
      auth_plugin: 'key_auth',
      status: 'published',
      visibility: 'public',
    });
    apiIds.push(api.id);
    for (let age = 30; age > 0; age -= 1) {
      const request = await store.accessRequests.create({
        api_id: api.id,
        user_id: client.id,
        justification: `History ${age}`,
        status: 'denied',
        created_at: isoInSeconds(-age),
      });
      if (age === 1) newestIds.push(request.id);
    }
  }
  return { userId: client.id, apiIds, newestIds };
}

/** 60 consumers of one namespace, two per `created_at`, newest first. */
async function seedConsumerReferences(store: NexusStore): Promise<ConsumerRecord[]> {
  for (let index = 0; index < 60; index += 1) {
    const user = await store.users.create({
      email: `${newId()}@example.test`,
      password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
      display_name: 'Index User',
      role: 'client',
      status: 'active',
      email_verified: false,
    });
    await store.consumers.create({
      user_id: user.id,
      namespace: 'nexus',
      ferrum_consumer_id: user.id,
      ferrum_username: `nexus-user-${user.id}`,
      created_at: `2026-01-01T00:00:${String(Math.floor(index / 2)).padStart(2, '0')}.000Z`,
    });
  }
  return store.consumers.listReferences({ namespace: 'nexus', limit: 60 });
}

describe('postgres consumer reference index', () => {
  const adminUrl = process.env.NEXUS_TEST_POSTGRES_URL;
  if (adminUrl === undefined || adminUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_POSTGRES_URL to run', {
      skip: 'NEXUS_TEST_POSTGRES_URL is not set',
    });
    return;
  }

  it('starts a page at its cursor and reads it in index order', async () => {
    const database = throwawayDbName();
    const url = withDatabase(adminUrl, database);
    const admin = new pg.Client({ connectionString: adminUrl });
    const client = new pg.Client({ connectionString: url });
    const store = createStore(testConfig('postgres', url));
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      await store.init();
      await store.migrate();
      const cursor = (await seedConsumerReferences(store))[30]!;
      await client.connect();
      // So few rows are cheaper to scan and sort. Without those plans, the
      // index condition shows how far the index can narrow the page.
      for (const method of ['seqscan', 'bitmapscan', 'sort']) {
        await client.query(`SET enable_${method} = off`);
      }
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN ${formatSql(consumerReferencesSql(true), 'pg')}`,
        ['nexus', cursor.created_at, cursor.created_at, cursor.created_at, cursor.id, 10],
      );
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      assert.match(plan, PG_REFERENCES_SCAN);
      assert.match(plan, PG_REFERENCES_SEEK);
      assert.doesNotMatch(plan, PG_SORT);
    } finally {
      await client.end().catch(() => undefined);
      await store.close();
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end();
    }
  });
});

describe('mysql newest-row indexes', () => {
  const adminUrl = MYSQL_TEST_URL;
  if (adminUrl === undefined || adminUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_MYSQL_URL to run', { skip: 'NEXUS_TEST_MYSQL_URL is not set' });
    return;
  }

  /** Run `body` on a migrated throwaway database, with a plain connection to it. */
  async function withMysql(
    body: (store: NexusStore, connection: mysql.Connection) => Promise<void>,
  ): Promise<void> {
    const database = throwawayDbName();
    const url = withDatabase(adminUrl!, database);
    const connection = await mysql.createConnection(adminUrl!);
    const store = createStore(testConfig('mysql', url));
    try {
      await connection.query(`CREATE DATABASE \`${database}\``);
      await connection.query(`USE \`${database}\``);
      await store.init();
      await store.migrate();
      await body(store, connection);
    } finally {
      try {
        await store.close();
        await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await connection.end();
      }
    }
  }

  /** Assert that the table aliased `alias` is read backwards from `index`, without a sort. */
  async function assertBackwardSeek(
    connection: mysql.Connection,
    statement: string,
    params: string[],
    alias: string,
    index: string,
  ): Promise<void> {
    // The format is named because a server can default to JSON or TREE.
    const [rows] = await connection.query<mysql.RowDataPacket[]>(
      `EXPLAIN FORMAT=TRADITIONAL ${statement}`,
      params,
    );
    const seek = rows.find((row) => row.table === alias);
    assert.equal(seek?.key, index, JSON.stringify(rows));
    assert.equal(seek?.Extra, 'Backward index scan; Using index', JSON.stringify(rows));
  }

  it("reads an account's newest request per API backwards from the index, without a sort", async () => {
    await withMysql(async (store, connection) => {
      const { userId, apiIds } = await seedRequestHistory(store);
      await assertBackwardSeek(
        connection,
        latestRequestsSql(apiIds.length),
        [userId, ...apiIds],
        'q',
        'ix_access_requests_user_api_latest',
      );
    });
  });

  it("reads each thread's newest message backwards from the index, without a sort", async () => {
    await withMysql(async (store, connection) => {
      const makeParticipant = (role: 'client' | 'provider'): Promise<UserRecord> =>
        store.users.create({
          email: `${newId()}@example.test`,
          password_hash: 'scrypt:16384:8:1:c2FsdA==:aGFzaA==',
          display_name: 'Index User',
          role,
          status: 'active',
          email_verified: false,
        });
      const sender = await makeParticipant('client');
      const recipient = await makeParticipant('provider');
      const threadIds: string[] = [];
      const newestIds: string[] = [];
      for (const subject of ['First', 'Second']) {
        const thread = await store.threads.create({
          subject,
          created_by: sender.id,
          participant_a: sender.id,
          participant_b: recipient.id,
        });
        threadIds.push(thread.id);
        for (let age = 30; age > 0; age -= 1) {
          const message = await store.messages.create({
            thread_id: thread.id,
            sender_user_id: sender.id,
            body: `History ${age}`,
            created_at: isoInSeconds(-age),
          });
          if (age === 1) newestIds.push(message.id);
        }
      }
      const latest = await store.messages.findLatestByThreads(threadIds);
      assert.deepEqual(latest.map((message) => message.id).sort(), [...newestIds].sort());
      await assertBackwardSeek(
        connection,
        latestMessagesSql(threadIds.length),
        threadIds,
        'n',
        'ix_messages_thread',
      );
    });
  });

  it('starts a page of consumer references at its cursor, without a sort', async () => {
    await withMysql(async (store, connection) => {
      const cursor = (await seedConsumerReferences(store))[30]!;
      const at = cursor.created_at;
      const [rows] = await connection.query<mysql.RowDataPacket[]>(
        `EXPLAIN FORMAT=TRADITIONAL ${consumerReferencesSql(true)}`,
        ['nexus', at, at, at, cursor.id, 10],
      );
      const plan = JSON.stringify(rows);
      assert.equal(rows[0]?.key, 'ix_consumers_namespace_created', plan);
      // `ref` would read the namespace from its newest row every time.
      assert.equal(rows[0]?.type, 'range', plan);
      assert.equal(rows[0]?.Extra, 'Using index condition; Backward index scan', plan);
    });
  });
});

describe('mongodb consumer reference index', () => {
  if (mongoUrl === undefined || mongoUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_MONGO_URL to run', { skip: 'NEXUS_TEST_MONGO_URL is not set' });
    return;
  }

  it('starts a page at its cursor and reads it in index order', async () => {
    const database = throwawayDbName();
    const url = withDatabase(mongoUrl, database);
    const store = createStore(testConfig('mongodb', url));
    const mongo = new MongoClient(url);
    try {
      await store.init();
      await store.migrate();
      await mongo.connect();
      const cursor = (await seedConsumerReferences(store))[30]!;
      const plan = await mongo
        .db(database)
        .collection('consumers')
        .find(consumerReferencesFilter({ namespace: 'nexus', limit: 10, before: cursor }))
        .sort({ created_at: -1, _id: -1 })
        .limit(10)
        .explain('executionStats');
      const winning = JSON.stringify(plan.queryPlanner?.winningPlan);
      assert.match(winning, IX_CONSUMERS_NAMESPACE_CREATED);
      assert.doesNotMatch(winning, BLOCKING_SORT);
      // The page, and at most the two rows that share the cursor's time.
      assert.ok(plan.executionStats?.totalDocsExamined <= 12, JSON.stringify(plan));
    } finally {
      try {
        await mongo.connect();
        await mongo.db(database).dropDatabase();
      } finally {
        await mongo.close();
        await store.close();
      }
    }
  });
});

describe('mongodb newest-request index', () => {
  if (mongoUrl === undefined || mongoUrl.trim() === '') {
    it('skipped — set NEXUS_TEST_MONGO_URL to run', { skip: 'NEXUS_TEST_MONGO_URL is not set' });
    return;
  }

  it("reads an account's newest request per API through ix_access_requests_user_api_latest", async () => {
    const database = throwawayDbName();
    const url = withDatabase(mongoUrl, database);
    const store = createStore(testConfig('mongodb', url));
    const mongo = new MongoClient(url);
    try {
      await store.init();
      await store.migrate();
      await mongo.connect();
      const { userId, apiIds, newestIds } = await seedRequestHistory(store);
      const db = mongo.db(database);

      const latestIndex = (await db.collection('access_requests').indexes()).find(
        (index) => index.name === 'ix_access_requests_user_api_latest',
      );
      assert.ok(latestIndex, 'the newest-request index exists');
      assert.deepEqual(Object.entries(latestIndex.key), [
        ['user_id', 1],
        ['api_id', 1],
        ['created_at', -1],
        ['_id', -1],
      ]);
      const latest = await store.accessRequests.listLatestForUser(userId, apiIds);
      assert.deepEqual(latest.map((request) => request.id).sort(), [...newestIds].sort());

      const plan = await db
        .collection('apis')
        .aggregate(latestRequestsPipeline(userId, apiIds))
        .explain('executionStats');
      await assertLookupSeeks(mongo, plan, 'ix_access_requests_user_api_latest', 2);
    } finally {
      try {
        await mongo.connect();
        await mongo.db(database).dropDatabase();
      } finally {
        await mongo.close();
        await store.close();
      }
    }
  });
});
