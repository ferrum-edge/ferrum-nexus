/**
 * Profile self-service, administrative user management and organizations.
 *
 * Three rules are enforced here rather than in the routes, so no future caller
 * can route around them:
 *
 * 1. **Self-service cannot escalate.** `updateMe` touches display name, company
 *    and phone (plus the password, with the current one). Role, status, email
 *    and org membership are not reachable from that path at all.
 * 2. **Only a `super_admin` confers or removes admin power.** A plain `admin`
 *    can move accounts between `client` and `provider`, and nothing more —
 *    neither promoting someone to `admin` nor demoting an existing one.
 * 3. **The last active `super_admin` is untouchable.** Demoting or disabling it
 *    raises `LAST_SUPER_ADMIN`, checked with `countActiveSuperAdmins` excluding
 *    the target so the count is about *the others*. The check that decides is
 *    the one **inside the transaction that performs the update** — a count made
 *    outside one is advisory, because two administrators demoting each other
 *    simultaneously each pass it and the portal is left with no super admin at
 *    all. And because a transaction only serialises the count against writes
 *    made through *that* store, every transition that can shrink the set runs
 *    inside the `SUPER_ADMIN_LOCK_KEY` section of the store-level lock — a
 *    database lease, so two Nexus instances against one PostgreSQL take turns
 *    the same way two requests in one process do. The lock is taken **outside**
 *    the transaction: the lease repository runs statements of its own, and on
 *    SQLite (one connection, bodies drained by a queue) waiting for a lease from
 *    inside a body blocks the very transaction that would release it.
 *
 * Disabling an account also deletes its sessions and any outstanding
 * `password_reset` link, so the next request from an open browser tab is a 401
 * rather than a working page, and re-enabling inside the link's lifetime cannot
 * revive a recovery capability an administrator meant to end. It **also** strips
 * the account's Ferrum consumer, because an issued API key needs no portal
 * session at all.
 *
 * That last step is **durable work, not a side effect**. A
 * `gateway_teardown_jobs` row is written in the same transaction as
 * `status = 'disabled'`, the revocation runs immediately, and a failure leaves
 * the job `pending` for the teardown worker rather than being reported as a
 * finished disable (`GHSA-8vxw-j3wc-w6vm`). Re-enabling an account deletes the
 * job, so a retry can never strip a live account's credentials.
 */

import {
  MIN_PASSWORD_LENGTH,
  RELEASED_EMAIL_DOMAIN,
  isReleasedEmail,
  roleAtLeast,
  type GatewayTeardownOutcome,
  type GatewayTeardownState,
  type NotificationPreferences,
  type Organization,
  type Paginated,
  type Role,
  type User,
  type UserStatus,
  type Uuid,
} from '@ferrum-nexus/shared';

import { AuditAction, type AuditService } from '../audit/service.js';
import { createPasswordChangeSerializer } from '../auth/password-change.js';
import {
  toPublicUser,
  type AuthService,
  type IssuedSession,
  type RequestContext,
} from '../auth/service.js';
import {
  runGatewayTeardown,
  type CredentialsService,
  type GatewayTeardownAttempt,
} from '../credentials/service.js';
import type {
  GatewayTeardownJobRecord,
  ListOptions,
  NexusStore,
  NotificationPreferencesRecord,
  UpdateInput,
  UserFilter,
  UserRecord,
} from '../db/store.js';
import type { NexusCrypto } from '../lib/crypto.js';
import { conflict, forbidden, lastSuperAdmin, notFound, validationFailed } from '../lib/errors.js';
import { newId, nowIso } from '../lib/ids.js';
import {
  SUPER_ADMIN_LOCK_KEY,
  userLifecycleLockKey,
  userMailHandoffLockKey,
  type KeyedSerializer,
} from '../lib/keyed-serializer.js';
import { rewordLeaseLost } from '../lib/lease-fence.js';
import type { NotificationsService } from '../notifications/service.js';

/**
 * `CONFLICT` text for a self-service password change whose replacement session
 * was refused by the lease fence (issue #384). The change itself committed and
 * ended every session, so the caller is signed out and must use the new
 * password — retrying the change would present the one it replaced.
 */
export const PASSWORD_CHANGED_SESSION_LOST_MESSAGE =
  'Your password was changed, but this session could not be renewed — sign in again with your new password';

/** Result of {@link UsersService.updateMe}. */
export interface UpdateMeResult {
  user: User;
  /**
   * Present only when the password changed: every session of the account was
   * deleted, and this one was issued to keep the caller signed in. The route
   * must write it to the reply's cookies.
   */
  reissued: IssuedSession | null;
}

/** Patch accepted by {@link UsersService.updateMe}. */
export interface UpdateMeInput {
  display_name?: string;
  company?: string | null;
  phone?: string | null;
  /** Required when `new_password` is supplied. */
  current_password?: string;
  new_password?: string;
}

/** Patch accepted by {@link UsersService.updateUser}. */
export interface UpdateUserInput {
  role?: Role;
  status?: UserStatus;
  org_id?: Uuid | null;
  display_name?: string;
}

/** Result of {@link UsersService.updateUser}. */
export interface UpdateUserResult {
  user: User;
  /**
   * Present only when this call disabled the account. `pending` means the
   * gateway credentials are still live and the teardown worker is retrying.
   */
  gateway_teardown?: GatewayTeardownOutcome;
}

/** Result of {@link UsersService.getUser} — the admin account detail. */
export interface UserDetail {
  user: User;
  gateway_teardown: GatewayTeardownState | null;
}

/** Result of {@link UsersService.retryGatewayTeardown}. */
export interface RetryGatewayTeardownResult {
  gateway_teardown: GatewayTeardownOutcome;
  job: GatewayTeardownJobRecord | null;
}

/** Filters accepted by {@link UsersService.listUsers}. */
export interface UserListFilter {
  role?: Role;
  status?: UserStatus;
  org_id?: Uuid;
  q?: string;
}

/** Every preference, in the order an audit row names what changed. */
const NOTIFICATION_PREFERENCE_KEYS = [
  'api_spec_updated_in_app',
  'api_spec_updated_email',
] as const satisfies readonly (keyof NotificationPreferences)[];

/**
 * An account's preferences, from its row or, without one, the defaults: the
 * in-app spec-change notice on, its email off until the account asks for it.
 */
function preferencesOf(record: NotificationPreferencesRecord | null): NotificationPreferences {
  return {
    api_spec_updated_in_app: record?.api_spec_updated_in_app ?? true,
    api_spec_updated_email: record?.api_spec_updated_email ?? false,
  };
}

/** Profile, user administration and organization operations. */
export interface UsersService {
  /** The caller's own account. */
  getMe(user: UserRecord): User;
  /**
   * Self-service profile update. Never touches role, status or email.
   *
   * A password change also ends every session of the account and hands back a
   * replacement for the caller — see {@link UpdateMeResult.reissued}.
   */
  updateMe(
    user: UserRecord,
    patch: UpdateMeInput,
    context?: RequestContext,
  ): Promise<UpdateMeResult>;
  /** The caller's notification preferences, or the defaults until it changes one. */
  getNotificationPreferences(user: UserRecord): Promise<NotificationPreferences>;
  /** Change the preferences named in `patch`, and only those. Audited when one changes. */
  updateNotificationPreferences(
    user: UserRecord,
    patch: Partial<NotificationPreferences>,
    ip?: string | null,
  ): Promise<NotificationPreferences>;
  listUsers(filter?: UserListFilter, options?: ListOptions): Promise<Paginated<User>>;
  /** Portal-wide count of disabled accounts still owing a gateway revocation. */
  countPendingGatewayTeardowns(): Promise<number>;
  /** Admin account detail, including any outstanding gateway revocation. */
  getUser(targetId: Uuid): Promise<UserDetail>;
  /** Release a disabled, unlinked account's address after completed gateway revocation. */
  releaseAddress(
    actor: UserRecord,
    targetId: Uuid,
    expectedEmail: string,
    ip?: string | null,
  ): Promise<User>;
  /** Admin update of another account, with the role and last-super-admin guards. */
  updateUser(
    actor: UserRecord,
    targetId: Uuid,
    patch: UpdateUserInput,
    ip?: string | null,
  ): Promise<UpdateUserResult>;
  /**
   * Re-run a disabled account's gateway revocation immediately.
   *
   * The explicit operator handle on the pending state: it re-queues the job and
   * attempts it once, so a recovered Edge does not have to be waited out.
   */
  retryGatewayTeardown(
    actor: UserRecord,
    targetId: Uuid,
    ip?: string | null,
  ): Promise<RetryGatewayTeardownResult>;
  listOrganizations(options?: ListOptions & { q?: string }): Promise<Paginated<Organization>>;
  getOrganization(id: Uuid): Promise<Organization>;
  createOrganization(
    actor: UserRecord,
    input: { name: string; description?: string | null },
    ip?: string | null,
  ): Promise<Organization>;
  updateOrganization(
    actor: UserRecord,
    id: Uuid,
    patch: { name?: string; description?: string | null },
    ip?: string | null,
  ): Promise<Organization>;
}

/** Dependencies of {@link createUsersService}. */
export interface UsersServiceDeps {
  store: NexusStore;
  crypto: NexusCrypto;
  audit: AuditService;
  /** Used to tell a user their role or account status changed. */
  notifications: NotificationsService;
  /** Issues the replacement session a password change needs. */
  auth: AuthService;
  /** Strips the gateway identity of an account being disabled. */
  credentials: Pick<CredentialsService, 'disableGatewayAccess' | 'restoreGatewayAccess'>;
  /** Applies the SSO claims trust rule to manual promotions inside the account transaction. */
  assertManualAdminPromotionAllowed?: (tx: NexusStore, userId: Uuid, role: Role) => Promise<void>;
  /**
   * Store-level cross-instance lock, built in the composition root from
   * `store.leases`. Every transition that can shrink the active `super_admin`
   * set runs under {@link SUPER_ADMIN_LOCK_KEY}.
   *
   * Optional so a unit test can construct the service without one; a process
   * that omits it is back to relying on its own transaction queue, which is
   * correct only for a single instance.
   */
  locks?: KeyedSerializer;
  /** Records a gateway teardown that failed; the disable still goes through. */
  log?: (obj: Record<string, unknown>, message: string) => void;
}

/** Roles that only a `super_admin` may confer or remove. */
function isElevated(role: Role): boolean {
  return roleAtLeast(role, 'admin');
}

/** Project a job row onto the wire shape (dropping the ids admins do not need). */
export function toTeardownState(job: GatewayTeardownJobRecord): GatewayTeardownState {
  return {
    status: job.status,
    attempts: job.attempts,
    last_error: job.last_error,
    next_attempt_at: job.next_attempt_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
  };
}

/** Build the users service. */
export function createUsersService(deps: UsersServiceDeps): UsersService {
  const { store, crypto, audit, notifications, auth, credentials } = deps;
  const serializePasswordChange = createPasswordChangeSerializer(store);
  // Without a lock the service is exactly as safe as it was: the store's own
  // transaction serialisation, which is enough for one instance.
  const locks: KeyedSerializer = deps.locks ?? ((_key, fn) => fn());

  return {
    getMe: (user) => toPublicUser(user),

    async getNotificationPreferences(user): Promise<NotificationPreferences> {
      return preferencesOf(await store.notificationPreferences.find(user.id));
    },

    async updateNotificationPreferences(user, patch, ip = null): Promise<NotificationPreferences> {
      return store.transaction(async (tx) => {
        const current = preferencesOf(await tx.notificationPreferences.find(user.id));
        const next: NotificationPreferences = {
          api_spec_updated_in_app: patch.api_spec_updated_in_app ?? current.api_spec_updated_in_app,
          api_spec_updated_email: patch.api_spec_updated_email ?? current.api_spec_updated_email,
        };
        const changed = NOTIFICATION_PREFERENCE_KEYS.filter((key) => next[key] !== current[key]);
        if (changed.length === 0) return current;
        await tx.notificationPreferences.upsert(user.id, next);
        await audit
          .forStore(tx)
          .record(
            { id: user.id, role: user.role },
            AuditAction.USER_NOTIFICATION_PREFERENCES_UPDATE,
            { type: 'user', id: user.id },
            { changed, ...next },
            ip,
          );
        return next;
      });
    },

    async updateMe(user, patch, context = { ip: null, userAgent: null }): Promise<UpdateMeResult> {
      const ip = context.ip;
      const update: UpdateInput<UserRecord> = {};
      const changed: string[] = [];

      if (patch.display_name !== undefined) {
        const name = patch.display_name.trim();
        if (name === '') throw validationFailed('Display name cannot be empty');
        if (name !== user.display_name) {
          update.display_name = name;
          changed.push('display_name');
        }
      }
      if (patch.company !== undefined && patch.company !== user.company) {
        update.company = patch.company;
        changed.push('company');
      }
      if (patch.phone !== undefined && patch.phone !== user.phone) {
        update.phone = patch.phone;
        changed.push('phone');
      }
      if (patch.new_password !== undefined) {
        if (patch.new_password.length < MIN_PASSWORD_LENGTH) {
          throw validationFailed(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
        }
        if (!patch.current_password) {
          throw validationFailed('Your current password is required to set a new one');
        }
        const ok = await crypto.verifyPassword(patch.current_password, user.password_hash);
        if (!ok) throw forbidden('Your current password is incorrect');
        update.password_hash = await crypto.hashPassword(patch.new_password);
        changed.push('password');
      }

      if (changed.length === 0) return { user: toPublicUser(user), reissued: null };

      const change = async (): Promise<UpdateMeResult> => {
        const updated = await store.transaction(async (tx) => {
          if (update.password_hash !== undefined) {
            const current = await tx.users.findById(user.id);
            if (!current) throw notFound('User', user.id);
            // Verification and hashing ran outside the lock. A reset that won
            // meanwhile must not be overwritten using the old password proof.
            if (current.password_hash !== user.password_hash) {
              throw forbidden('Your current password is incorrect');
            }
          }
          const row = await tx.users.update(user.id, update);
          if (!row) throw notFound('User', user.id);

          let terminatedSessions = 0;
          if (update.password_hash !== undefined) {
            await tx.verificationTokens.deleteForUser(user.id, 'password_reset');
            terminatedSessions = await tx.sessions.deleteForUser(user.id);
          }
          await audit.forStore(tx).record(
            { id: user.id, role: user.role },
            AuditAction.USER_UPDATE,
            { type: 'user', id: user.id },
            {
              self: true,
              changed_fields: changed,
              ...(terminatedSessions > 0 ? { terminated_sessions: terminatedSessions } : {}),
            },
            ip,
          );
          return row;
        });

        if (update.password_hash === undefined) {
          return { user: toPublicUser(updated), reissued: null };
        }

        // Commit before issuing the caller's replacement. Keep the password
        // lease until issuance finishes so a concurrent reset cannot leave a
        // session issued by the earlier password change alive after its reset.
        // The issuance is its own transaction so the lease's fence covers it
        // too: a change that stalled past the TTL while a reset took the lease
        // over issues nothing rather than a session the reset never saw. By
        // then the new password has committed and every session of the account
        // is gone, so that refusal must not read as "please retry": a retry
        // would present the replaced password.
        const reissued = await rewordLeaseLost(PASSWORD_CHANGED_SESSION_LOST_MESSAGE, () =>
          store.transaction((tx) => auth.issueSession(updated, context, tx)),
        );
        return { user: toPublicUser(updated), reissued };
      };
      return update.password_hash !== undefined
        ? serializePasswordChange(user.id, change)
        : change();
    },

    async listUsers(filter = {}, options): Promise<Paginated<User>> {
      const storeFilter: UserFilter = {
        ...(filter.role !== undefined ? { role: filter.role } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...(filter.org_id !== undefined ? { org_id: filter.org_id } : {}),
        ...(filter.q !== undefined ? { q: filter.q } : {}),
      };
      // `limit=0` asks for the total alone.
      if (options?.limit === 0) return { items: [], total: await store.users.count(storeFilter) };
      const page = await store.users.list(storeFilter, options);
      return { items: page.items.map(toPublicUser), total: page.total };
    },

    async countPendingGatewayTeardowns(): Promise<number> {
      // Only the total matters here, so the smallest page the store will serve
      // is enough — `total` ignores pagination.
      const page = await store.gatewayTeardownJobs.list(
        { statuses: ['pending', 'sending'] },
        { limit: 1 },
      );
      return page.total;
    },

    async getUser(targetId): Promise<UserDetail> {
      const target = await store.users.findById(targetId);
      if (!target) throw notFound('User', targetId);
      const job = await store.gatewayTeardownJobs.findByUser(targetId);
      return {
        user: toPublicUser(target),
        gateway_teardown: job ? toTeardownState(job) : null,
      };
    },

    async retryGatewayTeardown(actor, targetId, ip = null): Promise<RetryGatewayTeardownResult> {
      const target = await store.users.findById(targetId);
      if (!target) throw notFound('User', targetId);
      // An active account's consumer is supposed to work; re-running the
      // teardown against it would revoke credentials nobody asked to revoke.
      if (target.status !== 'disabled') {
        throw conflict('Only a disabled account has a gateway revocation to retry');
      }

      // Re-queue first, so a job that had somehow gone missing (or already
      // completed against a gateway that has since drifted) is re-driven rather
      // than silently skipped.
      const job = await locks(userLifecycleLockKey(target.id), () =>
        store.transaction(async (tx) => {
          const current = await tx.users.findById(target.id);
          if (!current) throw notFound('User', target.id);
          if (current.status !== 'disabled') {
            throw conflict('Only a disabled account has a gateway revocation to retry');
          }
          // Take a conditional write on the user as well as the job. This
          // orders queue creation with status writers even if a lease expires.
          const matched = await tx.users.updateIfMatches(
            current.id,
            { role: current.role, status: 'disabled' },
            { status: 'disabled' },
          );
          if (!matched) throw conflict('That account changed while retrying its revocation');
          const queued = await tx.gatewayTeardownJobs.upsertPending(target.id, actor.id, nowIso());
          // Committed with the re-queue and before the gateway is touched, so a
          // failed insert re-queues nothing and an attempt never runs unrecorded.
          await audit.forStore(tx).record(
            { id: actor.id, role: actor.role },
            AuditAction.USER_GATEWAY_TEARDOWN_RETRY,
            { type: 'user', id: target.id },
            {
              attempts: queued.attempts,
              gateway_teardown: 'queued',
            },
            ip,
          );
          return queued;
        }),
      );
      const attempt = await runGatewayTeardown({
        credentials,
        store,
        userId: target.id,
        subject: actor.id,
        job,
        ...(deps.log ? { log: deps.log } : {}),
      });

      // The outcome, once the gateway has answered. A failed attempt leaves the
      // job pending, and the worker writes this row when it finally lands.
      if (attempt.outcome !== 'pending') {
        await audit.record(
          { id: actor.id, role: actor.role },
          AuditAction.USER_GATEWAY_TEARDOWN_COMPLETE,
          { type: 'user', id: target.id },
          { inline: true, ...attempt.details },
          ip,
        );
      }

      return {
        gateway_teardown: attempt.outcome,
        job: await store.gatewayTeardownJobs.findByUser(target.id),
      };
    },

    async releaseAddress(actor, targetId, expectedEmail, ip = null): Promise<User> {
      if (actor.role !== 'super_admin') {
        throw forbidden('Only a super admin can release an address');
      }
      const email = expectedEmail.trim().toLowerCase();
      if (!email || email.length > 320 || isReleasedEmail(email)) {
        throw validationFailed('Supply the account’s current email address');
      }
      // Mint outside the retryable body so one operation retains one tombstone.
      const tombstone = `released-${newId()}@${RELEASED_EMAIL_DOMAIN}`;
      const commit = (): Promise<User> =>
        store.transaction(
          async (tx) => {
            const target = await tx.users.findById(targetId);
            if (!target) throw notFound('User', targetId);
            if (target.id === actor.id || target.role === 'super_admin') {
              throw forbidden('A super admin account cannot have its address released');
            }
            if (target.status !== 'disabled' || target.email !== email) {
              throw conflict('Disable the account and confirm its current address before release');
            }
            if ((await tx.userIdentities.listByUser(target.id)).length > 0) {
              throw conflict('Remove every linked sign-in identity before releasing the address');
            }
            const job = await tx.gatewayTeardownJobs.findByUser(target.id);
            if (job?.status !== 'done') {
              throw conflict(
                'Complete the account’s gateway revocation before releasing its address',
              );
            }
            for (const status of ['active', 'retiring'] as const) {
              if ((await tx.credentials.count({ user_id: target.id, status })) > 0) {
                throw conflict('The account still has live credential metadata; retry revocation');
              }
            }
            const row = await tx.users.updateIfMatches(
              target.id,
              { role: target.role, status: 'disabled', email },
              { email: tombstone, email_verified: false },
            );
            if (!row) throw conflict('That account changed while releasing its address');
            const terminatedSessions = await tx.sessions.deleteForUser(target.id);
            const revokedResetLinks = await tx.verificationTokens.deleteForUser(
              target.id,
              'password_reset',
            );
            const revokedVerificationLinks = await tx.verificationTokens.deleteForUser(
              target.id,
              'email_verification',
            );
            // Refuse a sender already handing mail to SMTP; queued mail is
            // cancelled and future stale account-bound mail fails at delivery.
            const cancelledEmails = await tx.emailOutbox.cancelForReleasedAddress(email);
            await audit.forStore(tx).record(
              { id: actor.id, role: actor.role },
              AuditAction.USER_ADDRESS_RELEASE,
              { type: 'user', id: target.id },
              {
                from_email: email,
                to_email: tombstone,
                terminated_sessions: terminatedSessions,
                revoked_reset_links: revokedResetLinks,
                revoked_verification_links: revokedVerificationLinks,
                cancelled_emails: cancelledEmails,
              },
              ip,
            );
            return toPublicUser(row);
          },
          { requireAtomic: true },
        );
      // The handoff key waits out a delivery the outbox has already handed to
      // SMTP; the worker holds the lifecycle key only to authorize one.
      return locks(userMailHandoffLockKey(targetId), () =>
        locks(userLifecycleLockKey(targetId), commit),
      );
    },

    async updateUser(actor, targetId, patch, ip = null): Promise<UpdateUserResult> {
      const target = await store.users.findById(targetId);
      if (!target) throw notFound('User', targetId);

      const update: UpdateInput<UserRecord> = {};
      const changed: string[] = [];

      if (patch.display_name !== undefined) {
        const name = patch.display_name.trim();
        if (name === '') throw validationFailed('Display name cannot be empty');
        // Compared like `updateMe`: the admin editor always sends both fields,
        // and an unchanged one must not appear in the audit row's
        // `changed_fields` (docs/security.md).
        if (name !== target.display_name) {
          update.display_name = name;
          changed.push('display_name');
        }
      }
      if (patch.org_id !== undefined && patch.org_id !== target.org_id) {
        if (patch.org_id !== null && !(await store.organizations.findById(patch.org_id))) {
          throw notFound('Organization', patch.org_id);
        }
        update.org_id = patch.org_id;
        changed.push('org_id');
      }

      const roleChanged = patch.role !== undefined && patch.role !== target.role;
      if (roleChanged && patch.role) {
        // Conferring *or* removing admin power is a super_admin-only act.
        if (
          (isElevated(patch.role) || isElevated(target.role)) &&
          !roleAtLeast(actor.role, 'super_admin')
        ) {
          throw forbidden('Only a super admin can grant or revoke administrator roles');
        }
        if (target.role === 'super_admin' && target.status === 'active') {
          if ((await store.users.countActiveSuperAdmins(target.id)) === 0) throw lastSuperAdmin();
        }
        update.role = patch.role;
        changed.push('role');
      }

      const privilegeIncreased =
        update.role !== undefined && roleAtLeast(update.role, target.role) && roleChanged;
      const statusChanged = patch.status !== undefined && patch.status !== target.status;
      if (statusChanged && patch.status) {
        if (isElevated(target.role) && !roleAtLeast(actor.role, 'super_admin')) {
          throw forbidden('Only a super admin can disable or re-enable an administrator');
        }
        if (patch.status === 'disabled') {
          // Checked before the self-disable rule so the *reason* a lone founder
          // cannot switch themselves off is the one the UI should explain.
          if (
            target.role === 'super_admin' &&
            (await store.users.countActiveSuperAdmins(target.id)) === 0
          ) {
            throw lastSuperAdmin();
          }
          if (target.id === actor.id) throw conflict('You cannot disable your own account');
        }
        update.status = patch.status;
        changed.push('status');
      }

      if (
        patch.status === 'active' &&
        isElevated(target.role) &&
        !roleAtLeast(actor.role, 'super_admin')
      ) {
        throw forbidden('Only a super admin can disable or re-enable an administrator');
      }
      if (changed.length === 0) {
        // A gateway failure after the status commit is recoverable by repeating
        // the same PATCH, even though the portal account is already active.
        if (patch.status === 'active') {
          // That repeat writes to Edge — it puts the ACL groups of every active
          // grant back on the account's consumers — so it is a state change like any
          // other and leaves an audit row, committed before the gateway is
          // touched exactly as the first enable's is (issue #337).
          await store.transaction(async (tx) => {
            await audit.forStore(tx).record(
              { id: actor.id, role: actor.role },
              AuditAction.USER_ENABLE,
              { type: 'user', id: target.id },
              {
                changed_fields: [],
                from_status: target.status,
                to_status: target.status,
                gateway_restore_retry: true,
              },
              ip,
            );
          });
          await credentials.restoreGatewayAccess(target.id, actor.id);
        }
        return { user: toPublicUser(target) };
      }

      // The last-super-admin rule is a count of *other* rows followed by a
      // write to this one, and the checks above ran long before the write. Two
      // administrators demoting each other's account at the same moment both
      // passed them and the portal ended with zero active super admins.
      //
      // Both halves now happen inside one transaction body. Bodies are
      // serialised (see `db/store.ts`), so the losing demotion re-counts after
      // the winner committed and sees the invariant it would break; the
      // conditional update is the second line of defence, refusing a target
      // whose role or status moved underneath this call at all.
      //
      // That serialisation is per store object, though, and a multi-instance
      // deployment has one per process: two Nexus instances against one
      // PostgreSQL each opened their own transaction, each counted the *other*
      // super admin, and both committed. So the whole count-then-write also runs
      // inside `SUPER_ADMIN_LOCK_KEY`, a lease every instance contends for —
      // taken outside the transaction, because the lease repository issues
      // statements of its own.
      const guardsLastSuperAdmin =
        target.role === 'super_admin' &&
        ((roleChanged && target.status === 'active') || update.status === 'disabled');

      // The audit rows commit in the same transaction as the transition they
      // describe. Written after the commit, a failed insert left a promotion,
      // demotion, disable or enable applied and unaudited behind a `500`, and
      // repeating the request found nothing left to change and wrote nothing
      // either. A disable's revocation is recorded as queued here — the job
      // row is in this transaction too — and its outcome afterwards, once the
      // gateway has answered.
      const transition = async (): Promise<{
        row: UserRecord | null;
        job: GatewayTeardownJobRecord | null;
      }> =>
        store.transaction(async (tx) => {
          const current = await tx.users.findById(target.id);
          if (update.status === 'active' && current && isReleasedEmail(current.email)) {
            throw conflict('An account whose address was released must remain disabled');
          }
          if (guardsLastSuperAdmin && (await tx.users.countActiveSuperAdmins(target.id)) === 0) {
            throw lastSuperAdmin();
          }
          if (
            roleChanged &&
            update.role !== undefined &&
            roleAtLeast(update.role, 'admin') &&
            !roleAtLeast(target.role, update.role)
          ) {
            await deps.assertManualAdminPromotionAllowed?.(tx, target.id, update.role);
          }
          const row = await tx.users.updateIfMatches(
            target.id,
            { role: target.role, status: target.status },
            update,
          );
          if (!row) return { row: null, job: null };
          // The revocation the disable owes is committed *with* the disable, so
          // the two can never disagree: there is no window in which the account
          // is off and nothing remembers that its gateway credentials are live.
          // A disabled account must not keep a usable browser session either.
          let job: GatewayTeardownJobRecord | null = null;
          let terminatedSessions = 0;
          let revokedResetLinks = 0;
          if (update.status === 'disabled') {
            job = await tx.gatewayTeardownJobs.upsertPending(target.id, actor.id, nowIso());
            terminatedSessions = await tx.sessions.deleteForUser(target.id);
            // An outstanding reset link is an account-recovery capability that
            // outlives the session cut-off: while the account is disabled
            // `resetPassword` refuses it, but re-enabling inside the link's
            // one-hour lifetime would revive a link this disable was meant to
            // kill. Deleting it in the same transaction as the status flip, on
            // every backend, is what makes the revocation outlive a re-enable.
            revokedResetLinks = await tx.verificationTokens.deleteForUser(
              target.id,
              'password_reset',
            );
          }
          if (privilegeIncreased && update.status !== 'disabled') {
            terminatedSessions = await tx.sessions.deleteForUser(target.id);
          }
          // Re-enabling cancels any queued revocation — a retry must never strip
          // the credentials of an account that is live again.
          if (update.status === 'active') {
            await tx.gatewayTeardownJobs.deleteByUser(target.id);
            // A disabled account can never legitimately request a reset, so a
            // `password_reset` row still present at re-enable is stale: a
            // leftover from a version that did not order issuance under the
            // lifecycle lease. Deleting it here keeps a re-enable from reviving
            // a link the disable meant to end.
            revokedResetLinks += await tx.verificationTokens.deleteForUser(
              target.id,
              'password_reset',
            );
          }

          const details = {
            changed_fields: changed,
            ...(roleChanged ? { from_role: target.role, to_role: update.role } : {}),
            ...(statusChanged ? { from_status: target.status, to_status: update.status } : {}),
            ...(privilegeIncreased || terminatedSessions > 0
              ? { terminated_sessions: terminatedSessions }
              : {}),
            ...(revokedResetLinks > 0 ? { revoked_reset_links: revokedResetLinks } : {}),
            ...(job ? { gateway_teardown: 'queued' } : {}),
          };
          if (roleChanged) {
            await audit
              .forStore(tx)
              .record(
                { id: actor.id, role: actor.role },
                AuditAction.USER_ROLE_CHANGE,
                { type: 'user', id: target.id },
                details,
                ip,
              );
          }
          if (update.status === 'disabled') {
            await audit
              .forStore(tx)
              .record(
                { id: actor.id, role: actor.role },
                AuditAction.USER_DISABLE,
                { type: 'user', id: target.id },
                details,
                ip,
              );
          } else if (update.status === 'active') {
            await audit
              .forStore(tx)
              .record(
                { id: actor.id, role: actor.role },
                AuditAction.USER_ENABLE,
                { type: 'user', id: target.id },
                details,
                ip,
              );
          }
          if (!roleChanged && !statusChanged) {
            await audit
              .forStore(tx)
              .record(
                { id: actor.id, role: actor.role },
                AuditAction.USER_UPDATE,
                { type: 'user', id: target.id },
                details,
                ip,
              );
          }
          return { row, job };
        });

      // Every manual role change and status flip is taken under the account's
      // lifecycle key. An automatic SSO link reads the role while taking this
      // same key, so a role change cannot race between the link's review and
      // commit. Status flips also order against gateway identity registration:
      // a provider's first test consumer cannot pass its "owner is active"
      // check and register after disable teardown has enumerated nothing. Inside
      // the super-admin key, never around it, so the lock order is fixed.
      const lifecycle = (): ReturnType<typeof transition> =>
        roleChanged || statusChanged
          ? locks(userLifecycleLockKey(target.id), transition)
          : transition();
      const result = guardsLastSuperAdmin
        ? await locks(SUPER_ADMIN_LOCK_KEY, lifecycle)
        : await lifecycle();
      const updated = result.row;
      if (!updated) {
        if (!(await store.users.findById(target.id))) throw notFound('User', targetId);
        throw conflict('That account changed while you were editing it — reload and try again');
      }

      // No working gateway identity either, which outlives the session
      // entirely. The disable and its audit rows have committed; what the
      // immediate attempt achieved is its own row, and an attempt that failed
      // leaves the job pending for the worker, which records the completion.
      let teardown: GatewayTeardownAttempt | null = null;
      if (update.status === 'disabled') {
        teardown = await runGatewayTeardown({
          credentials,
          store,
          userId: target.id,
          subject: actor.id,
          job: result.job,
          ...(deps.log ? { log: deps.log } : {}),
        });
        if (teardown.outcome !== 'pending') {
          await audit.record(
            { id: actor.id, role: actor.role },
            AuditAction.USER_GATEWAY_TEARDOWN_COMPLETE,
            { type: 'user', id: target.id },
            { inline: true, ...teardown.details },
            ip,
          );
        }
      }

      // Outside the lifecycle lock: consumer mutations have their own key,
      // and taking that key inside a lifecycle section would invert the
      // identity-registration lock order. Restore before courtesy notifications.
      if (patch.status === 'active') await credentials.restoreGatewayAccess(target.id, actor.id);

      if (roleChanged) {
        try {
          await notifications.notify(
            target.id,
            'system',
            'Your role changed',
            `An administrator changed your role to ${update.role}.`,
            '/profile',
          );
        } catch (error) {
          deps.log?.(
            { user_id: target.id, error: error instanceof Error ? error.message : String(error) },
            'Could not notify a role change',
          );
        }
      }

      return {
        user: toPublicUser(updated),
        ...(teardown ? { gateway_teardown: teardown.outcome } : {}),
      };
    },

    async listOrganizations(options): Promise<Paginated<Organization>> {
      return store.organizations.list(options);
    },

    async getOrganization(id: Uuid): Promise<Organization> {
      const organization = await store.organizations.findById(id);
      if (!organization) throw notFound('Organization');
      return organization;
    },

    async createOrganization(actor, input, ip = null): Promise<Organization> {
      const name = input.name.trim();
      if (name === '') throw validationFailed('An organization name is required');
      // The organization and its audit row commit or roll back together.
      return store.transaction(async (tx) => {
        const organization = await tx.organizations.create({
          name,
          description: input.description ?? null,
        });
        await audit
          .forStore(tx)
          .record(
            { id: actor.id, role: actor.role },
            AuditAction.ORG_CREATE,
            { type: 'organization', id: organization.id },
            { name },
            ip,
          );
        return organization;
      });
    },

    async updateOrganization(actor, id, patch, ip = null): Promise<Organization> {
      const existing = await store.organizations.findById(id);
      if (!existing) throw notFound('Organization', id);

      const update: UpdateInput<Organization> = {};
      const changed: string[] = [];
      if (patch.name !== undefined) {
        const name = patch.name.trim();
        if (name === '') throw validationFailed('An organization name is required');
        if (name !== existing.name) {
          update.name = name;
          changed.push('name');
        }
      }
      if (patch.description !== undefined && patch.description !== existing.description) {
        update.description = patch.description;
        changed.push('description');
      }
      if (changed.length === 0) return existing;

      // The patch and its audit row commit or roll back together.
      return store.transaction(async (tx) => {
        const updated = await tx.organizations.update(id, update);
        if (!updated) throw notFound('Organization', id);
        await audit
          .forStore(tx)
          .record(
            { id: actor.id, role: actor.role },
            AuditAction.ORG_UPDATE,
            { type: 'organization', id },
            { changed_fields: changed },
            ip,
          );
        return updated;
      });
    },
  };
}
