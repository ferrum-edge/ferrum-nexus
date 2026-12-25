/**
 * The access workflow: request → decide → grant → revoke.
 *
 * This is where a portal decision becomes gateway state. The mechanism is one
 * ACL group per API, held on the requester's consumer:
 *
 * ```
 * approve  GET /consumers/{id} → acl_groups += nexus:api:<api_id>:approved → PUT
 * revoke   GET /consumers/{id} → acl_groups -= nexus:api:<api_id>:approved → PUT
 * ```
 *
 * The `access_control` plugin attached to the API's proxy is written **once**,
 * at publish time, and never touched again — approvals contend on one consumer
 * row rather than on a plugin config shared by every approved user, and a
 * consumer an `access_control` config names cannot be deleted (Edge
 * `docs/admin_api.md`, "Consumers").
 *
 * ## Ordering matters, and so does serialisation
 *
 * `PUT /consumers/{id}` is a whole-resource replace; the row `If-Match` tag only
 * fences a stale writer, it does not merge two of them. Two approvals for the same user landing at the same instant would each read
 * the pre-change group list and one would overwrite the other, silently losing
 * a grant that the portal believes it made. Every consumer mutation therefore
 * goes through the Edge client's per-consumer promise queue (via
 * {@link ConsumerProvisioner.mutateAclGroups}).
 *
 * Three steps, in this order, and the order is the whole design:
 *
 * 1. **Claim the decision.** Every transition out of `pending` is an atomic
 *    compare-and-set (`accessRequests.updateIfStatus`). Approve, deny and
 *    cancel all read a pending row and write it back later, so a blind update
 *    let a cancellation racing an approval succeed *too* — the history read
 *    `cancelled` while the approval's grant and ACL group stayed live. The
 *    loser of the claim raises `CONFLICT` and, crucially, stops **before**
 *    anything reaches the gateway.
 * 2. **Write the gateway.** A grant row the gateway would not honour is worse
 *    than a decided request an operator can see: the reverse order would leave
 *    Nexus claiming an access the gateway rejects.
 * 3. **Commit the grant row.**
 *
 * Step 2 preceding step 3 means a failure in step 3 would strand the ACL group
 * with no grant to find it by — access the portal cannot see and nobody can
 * revoke. `unwindApproval` closes that window: it takes the group back off
 * (re-checking first that no concurrent approval legitimately won it), hands
 * the request back to `pending`, and audits what it undid.
 *
 * ## Revocation is the same shape, mirrored
 *
 * `revoke` and `revokeAllForUser` read a grant, check it is `active`, and write
 * it back around a round trip to the gateway — so they had the same race, and
 * they get the same claim-first fix (`grants.updateIfStatus`). Two revocations
 * of one grant, or a revocation racing the disable-account sweep, used to both
 * pass the guard: the group came off twice and two `access.revoke` rows claimed
 * the same withdrawal.
 *
 * The order flips, because the danger flips with it. An approval writes the
 * gateway first so Nexus never claims access the gateway would reject; a
 * revocation must never claim the *reverse* — access withdrawn in the portal
 * while the group still opens the door — so it claims the row first and
 * `unwindRevocation` puts it back when the gateway will not follow.
 *
 * `revoke` answers one caller about one grant, so its loser raises `CONFLICT`
 * like any other lost decision. `revokeAllForUser` is a sweep, so its loser
 * skips that grant and carries on: the grant ends up revoked either way, and
 * aborting over somebody else's success would leave the rest of the account's
 * access standing.
 *
 * `revoke` also holds the API's `proxy:<id>` lease — the one `approve` holds —
 * from its claim through the ACL removal and its notice, so a re-request
 * approved while a revocation is in flight can never have its fresh group
 * stripped by the older revocation's delayed removal, nor have "approved"
 * delivered before "revoked" (issue #341). `approve` writes its grant row
 * inside the consumer key, straight after the group lands, so an application
 * delete or a re-enable holding that key sees the pair whole or not at all.
 *
 * The sweep differs in one more way. It runs only after an account disable
 * has committed, on access a super admin asked to remove, so a gateway failure
 * is **not** unwound back to `active` — that would let a later re-enable
 * replay the group. The grant stays `revoked`, the failure is returned to the
 * caller grant by grant, and the account teardown that follows strips every
 * group the account's identities hold. A re-enable that cancels that teardown
 * before it has run rebuilds the approval groups from active grants alone, so
 * the group cannot outlive both.
 *
 * A targeted revocation's rollback respects the same rule. The sweep skips a
 * grant a targeted revocation has already claimed, so were that revocation's
 * gateway step to fail after the account was disabled, a rollback putting the
 * grant back would hand the next re-enable the access the disable withdrew.
 * The rollback therefore re-reads the grantee, under the account's lifecycle
 * key and in the transaction that would restore the grant, and leaves the
 * grant `revoked` when the account is no longer active — the teardown takes
 * the group off, and the rollback row says why nothing went back.
 *
 * Nor does it put back a grant whose group is no longer on the consumer. An
 * account disabled and re-enabled while the revocation was in flight is
 * active again by the time the rollback looks, but its teardown stripped the
 * group and the re-enable rebuilt the groups from active grants alone, so a
 * grant restored then would be `active` with no group — and the next rebuild
 * would hand back the access both revocations withdrew. The rollback reads
 * the consumer under its key, which every group writer holds, and restores
 * only a grant with at least one of its authorization groups still there.
 * MCP membership also needs a current published exposure, protected by a
 * proxy lease through the restore commit. A lost proxy lease is reacquired
 * only after the original section releases all its keys.
 *
 * ## The in-between state is durable (issue #651)
 *
 * Between a claim and its gateway write, the only record of what the gateway
 * still owed used to be the JS stack: a process that stopped there left a
 * revoked grant whose group still opened the door, or an approved request
 * with no grant behind a group that may already have landed. So a targeted
 * revocation's claim and an approval's claim each commit an
 * `access_gateway_jobs` row, owned by the request (`sending`). The request
 * deletes it once the gateway matches the portal — the removal landed, the
 * grant committed with it, a rollback put the grant back — and hands anything
 * else to `access/gateway-job-worker.ts`, which finishes it through
 * {@link AccessService.recoverGatewayJob}. The disable sweep needs none: the
 * account teardown job already owes every group of the account.
 */

import { isDeepStrictEqual } from 'node:util';

import {
  MAX_JUSTIFICATION_LENGTH,
  MAX_AGENT_TOOLS,
  isMcpGroupForApi,
  mcpGroupsForGrant,
  aclGroupForApi,
  consumerUsernameForApplication,
  roleAtLeast,
  type AccessRequest,
  type ApplicationSummary,
  type AccessRequestStatus,
  type Grant,
  type GrantStatus,
  type Paginated,
  type UserSummary,
  type Uuid,
} from '@ferrum-nexus/shared';

import { grantApprovalGroups } from './approval-groups.js';
import {
  AuditAction,
  SYSTEM_ACTOR,
  auditRowCommitted,
  type AuditService,
} from '../audit/service.js';
import {
  canReadApiSummary,
  canViewApi,
  filterReadableApis,
  resolveReadAccess,
} from '../catalog/read-access.js';
import type { NexusConfig } from '../config/index.js';
import type {
  AccessGatewayJobRecord,
  AccessRequestFilter,
  AccessRequestRecord,
  ApiRecord,
  GrantFilter,
  GrantRecord,
  ListOptions,
  NexusStore,
  UpdateInput,
  UserRecord,
} from '../db/store.js';
import type { EmailService } from '../email/service.js';
import type { FerrumAdminClient } from '../ferrum-admin/index.js';
import {
  NexusError,
  conflict,
  forbidden,
  isNexusError,
  notFound,
  validationFailed,
} from '../lib/errors.js';
import {
  LEASE_TTL_MS,
  accessRequestBudgetLockKey,
  accountRecoveryLockKey,
  isLockTimeout,
  proxyLockKey,
  userLifecycleLockKey,
  type KeyedSerializer,
} from '../lib/keyed-serializer.js';
import { newId, nowIso } from '../lib/ids.js';
import { isLeaseLost, outsideHeldLeases } from '../lib/lease-fence.js';
import type { NotificationsService } from '../notifications/service.js';
import { presentApiSummary, type GatewayUrlSource } from '../publishing/present.js';
import {
  canonicalConsumerLockKey,
  isAclGroupLimitExceeded,
  type ConsumerProvisioner,
  type MutateAclGroupsOptions,
} from '../credentials/consumers.js';

/** Filters accepted by {@link AccessService.listRequests}. */
export interface AccessRequestListFilter {
  mine?: boolean;
  api_id?: Uuid;
  status?: AccessRequestStatus;
}

/** Filters accepted by {@link AccessService.listGrants}. */
export interface GrantListFilter {
  mine?: boolean;
  api_id?: Uuid;
  user_id?: Uuid;
  status?: GrantStatus;
}

/** Access-workflow operations. */
export interface AccessService {
  /**
   * Client asks for access to a requestable API.
   *
   * `applicationId` is the identity the access is for: `null` (the default) is
   * the account itself, an id is one of the account's applications. The caller
   * must already have resolved it — the route does, through
   * `ApplicationsService.resolveForActor`, which is what checks ownership and
   * that the application is active. That answer is only a snapshot, so an
   * application-scoped request re-reads the application under its
   * provisioning name key — the key `ApplicationsService.remove` holds for the
   * whole deletion — and keeps the key until the request has committed
   * (issue #365).
   */
  request(
    user: UserRecord,
    apiId: Uuid,
    justification: string,
    applicationId?: Uuid | null,
    ip?: string | null,
    requestedTools?: string[] | null,
  ): Promise<AccessRequest>;
  /**
   * Grantee asks for more MCP tools on its own active explicit-subset grant.
   *
   * The request is an ordinary pending access request with `grant_id` set and
   * `requested_tools` listing only the tools to add, so it is cancelled,
   * denied and approved through the same endpoints, under the same review
   * check, proxy lease, application key and daily budget as {@link request}.
   * The grant keeps its REST access and its current tools while it waits; an
   * approval widens it in place (see {@link approve}).
   */
  requestTools(
    user: UserRecord,
    grantId: Uuid,
    justification: string,
    requestedTools: string[],
    ip?: string | null,
  ): Promise<AccessRequest>;
  /** Requester withdraws their own pending request. */
  cancel(user: UserRecord, requestId: Uuid, ip?: string | null): Promise<AccessRequest>;
  /**
   * Provider (or admin) approves: the ACL group lands on the consumer. A tool
   * request instead adds the approved tools to its grant: the identity's
   * consumer is rewritten with the REST group and the widened tool groups in
   * one write, and the grant's new subset commits inside the consumer key.
   */
  approve(
    actor: UserRecord,
    requestId: Uuid,
    note?: string | null,
    ip?: string | null,
    approvedTools?: string[] | null,
  ): Promise<{ access_request: AccessRequest; grant: Grant }>;
  /** Provider (or admin) declines. Nothing changes on the gateway. */
  deny(
    actor: UserRecord,
    requestId: Uuid,
    note?: string | null,
    ip?: string | null,
  ): Promise<AccessRequest>;
  /**
   * Withdraw a live grant: the ACL group is removed from the consumer.
   *
   * `recordWithRevoke` writes further audit rows — god mode's own — in the
   * transaction that claims the grant and records `access.revoke`, so they
   * commit or roll back with the revocation.
   */
  revoke(
    actor: UserRecord,
    grantId: Uuid,
    reason?: string | null,
    ip?: string | null,
    recordWithRevoke?: (tx: NexusStore, grant: GrantRecord) => Promise<void>,
  ): Promise<Grant>;
  /**
   * The grantee gives up its own live grant: the same withdrawal as
   * {@link AccessService.revoke}, but allowed only to the account that holds
   * it (an application's grant is held by its owner), whatever its role. A
   * grant it does not hold is `NOT_FOUND`. Nobody is notified.
   */
  relinquish(user: UserRecord, grantId: Uuid, ip?: string | null): Promise<Grant>;
  /** Requests the caller may see: their own, their APIs', or all for an admin. */
  listRequests(
    actor: UserRecord,
    filter?: AccessRequestListFilter,
    options?: ListOptions,
  ): Promise<Paginated<AccessRequest>>;
  /** Grants the caller may see, under the same scoping rules. */
  listGrants(
    actor: UserRecord,
    filter?: GrantListFilter,
    options?: ListOptions,
  ): Promise<Paginated<Grant>>;
  /**
   * Revoke every active grant held by one user. Used by god-mode disable,
   * **after** the account's disable has committed.
   *
   * Never swallows a failure: every grant that could not be fully revoked is
   * named in `failed`, with the stage it stopped at, and is not counted in
   * `revoked`. A `lookup` or `gateway` failure leaves the grant `revoked` in
   * the portal — it is not put back to `active`, so a later re-enable cannot
   * replay the access a super admin asked to remove — and relies on the
   * account's gateway teardown, which strips every group, to take the group
   * off; failing that, on a re-enable, which rebuilds the approval groups from
   * active grants only. A consumer already gone from the gateway counts as
   * removed.
   */
  revokeAllForUser(
    actor: UserRecord,
    userId: Uuid,
    reason: string,
    ip?: string | null,
  ): Promise<BulkRevocationResult>;
  /**
   * Drive one `access_gateway_jobs` row the access gateway worker claimed to
   * completion (issue #651). Never adds access:
   *
   * - `revoke`: the grant's ACL groups come off the identity's consumer,
   *   unless the grant is active again or another active grant now owns them
   *   (read inside the consumer key), and `access.revoke_complete` commits
   *   with the job's deletion.
   * - `approve`: under the API's proxy lease, the identity's groups for the
   *   API are set to what its active grant currently covers (a covered group
   *   a stale write dropped is put back), and a request still
   *   `approved` without the grant it promised is returned to `pending` (or
   *   `cancelled`, when the grant it would extend is gone). The rollback row
   *   commits with the job's deletion.
   *
   * Throws when the gateway or the store refused; the worker reschedules.
   */
  recoverGatewayJob(job: AccessGatewayJobRecord): Promise<AccessGatewayJobOutcome>;
}

/**
 * What {@link AccessService.recoverGatewayJob} did with a claimed job.
 *
 * - `completed`: the gateway work it owed was done, and the job deleted;
 * - `obsolete`: nothing was owed any more — the revoked grant is active again,
 *   another grant owns the group, or the identity, request or API is gone —
 *   and the job was deleted without touching the gateway;
 * - `superseded`: the claim is no longer the current one (a new decision
 *   re-owned the row, or another worker took it over); nothing was done.
 */
export type AccessGatewayJobOutcome = 'completed' | 'obsolete' | 'superseded';

/** One grant {@link AccessService.revokeAllForUser} could not fully revoke. */
export interface BulkRevocationFailure {
  grant_id: Uuid;
  api_id: Uuid;
  application_id: Uuid | null;
  /**
   * Where it stopped. `claim`: nothing changed and the grant is still active.
   * `lookup`: the grant is `revoked` in the portal, but reading which consumer
   * to take its group off failed in the store, so the group may still be on
   * it. `gateway`: the grant is `revoked` in the portal but the gateway
   * refused the ACL removal, so its group may still be on the consumer. The
   * `access.revoke` row commits with the claim, so a grant whose row could
   * not be written was never claimed and stops at `claim`.
   */
  stage: 'claim' | 'lookup' | 'gateway';
  error: string;
}

/** What {@link AccessService.revokeAllForUser} did. */
export interface BulkRevocationResult {
  /** Grants this call claimed, took off the gateway and recorded. */
  revoked: number;
  failed: BulkRevocationFailure[];
}

/**
 * Why a revocation rollback left the grant it claimed `revoked`: the grantee's
 * account is disabled or gone, the application holding the grant is gone, or
 * the grant's ACL group is no longer on its identity's consumer. Recorded as
 * `restore_skipped_reason` on `access.revoke_rollback`.
 */
type RevocationRestoreSkip =
  'grantee_disabled' | 'grantee_missing' | 'application_missing' | 'group_absent';

/** The log line a rollback that left its grant `revoked` writes, by reason. */
const RESTORE_SKIP_MESSAGES: Record<RevocationRestoreSkip, string> = {
  grantee_disabled: 'Left a failed revocation revoked: its grantee is no longer active',
  grantee_missing: 'Left a failed revocation revoked: its grantee no longer exists',
  application_missing: 'Left a failed revocation revoked: its application no longer exists',
  group_absent: 'Left a failed revocation revoked: its ACL group is no longer on the consumer',
};

/**
 * How many times approval recovery retakes the proxy lease when the API's
 * proxy changed between reading it and holding its key, before it gives up
 * for this attempt (the worker reschedules).
 */
const RECOVERY_PROXY_ATTEMPTS = 5;

/** The decision note a tool request cancelled because its grant is gone carries. */
const INACTIVE_GRANT_NOTE = 'The grant this request would extend is no longer active';

/** What a revocation rollback did with the grant it claimed. */
interface RevocationRestore {
  /** Whether the grant went back to `active`. */
  restored: boolean;
  /** Set when the grant still carried the claim and was deliberately left `revoked`. */
  skipped: RevocationRestoreSkip | null;
  /** The tool request the claim cancelled, when it went back to `pending` with the grant. */
  toolRequestRestored?: Uuid;
  /** Set when that tool request was deliberately left `cancelled`. */
  toolRequestSkipped?: 'account_recovery';
}

/** Rolling window for the per-account access-request budget. */
export const ACCESS_REQUEST_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Human label for {@link ACCESS_REQUEST_BUDGET_WINDOW_MS}, echoed in error details. */
export const ACCESS_REQUEST_BUDGET_WINDOW_LABEL = '24h';

/** Dependencies of {@link createAccessService}. */
export interface AccessServiceDeps {
  edge: FerrumAdminClient;
  config: NexusConfig;
  store: NexusStore;
  audit: AuditService;
  notifications: NotificationsService;
  email: EmailService;
  provisioner: ConsumerProvisioner;
  /** Resolves the gateway origin the embedded API summaries' `invoke_url` uses. */
  settings: GatewayUrlSource;
  /** Serialises the rolling daily access-request budget per requester. */
  locks: KeyedSerializer;
  /**
   * The store-level serializer the users and god-mode services take
   * {@link userLifecycleLockKey} on. A revocation rollback restores a grant
   * under its grantee's key, so the restore and an account disable are
   * ordered on every instance.
   */
  lifecycleLocks: KeyedSerializer;
  log?: (obj: Record<string, unknown>, message: string) => void;
}

/** Build the access service. */
export function createAccessService(deps: AccessServiceDeps): AccessService {
  const { config, store, edge, audit, notifications, email, provisioner, settings, locks } = deps;
  const { lifecycleLocks } = deps;
  const namespace = config.edge.namespace;

  function userSummary(user: UserRecord): UserSummary {
    return { id: user.id, email: user.email, display_name: user.display_name, role: user.role };
  }

  function catalogUrl(slug: string): string {
    return `${config.publicUrl}/catalog/${slug}`;
  }

  /** Reviewer check: the API's owner with the provider role, or any admin. */
  function assertCanReview(actor: UserRecord, api: ApiRecord): void {
    if (api.owner_user_id === actor.id && roleAtLeast(actor.role, 'provider')) return;
    if (roleAtLeast(actor.role, 'admin')) return;
    throw forbidden('Only an API owner with the provider role or an admin can decide this request');
  }

  async function loadRequest(requestId: Uuid): Promise<{
    request: AccessRequestRecord;
    api: ApiRecord;
    requester: UserRecord;
  }> {
    const request = await store.accessRequests.findById(requestId);
    if (!request) throw notFound('Access request', requestId);
    const api = await store.apis.findById(request.api_id);
    if (!api) throw notFound('API', request.api_id);
    const requester = await store.users.findById(request.user_id);
    if (!requester) throw notFound('Requester', request.user_id);
    return { request, api, requester };
  }

  /**
   * The applications named by a page of rows, keyed by id.
   *
   * Attached to every request and grant that has one so a provider reviewing
   * an inbox can see **which integration** is asking, not just which account —
   * which is most of the point of application identities (issue #289). Rows
   * with no `application_id` are account-scoped and get no summary, which is
   * how the UI tells the two apart.
   */
  async function applicationsFor(
    rows: readonly { application_id: Uuid | null }[],
  ): Promise<Map<Uuid, ApplicationSummary>> {
    const ids = [...new Set(rows.map((row) => row.application_id).filter((id) => id !== null))];
    if (ids.length === 0) return new Map();
    const found = await store.applications.findManyByIds(ids);
    return new Map(
      found.map((application) => [
        application.id,
        {
          id: application.id,
          name: application.name,
          owner_user_id: application.owner_user_id,
          status: application.status,
        },
      ]),
    );
  }

  /**
   * `reader` is the account the rows are returned to. The embedded API summary
   * is live metadata, so it is left out — `api_id` stays — for a private API
   * the reader can no longer view ({@link filterReadableApis}).
   */
  async function decorateRequests(
    rows: AccessRequestRecord[],
    reader: UserRecord,
  ): Promise<AccessRequest[]> {
    if (rows.length === 0) return [];
    // Every join keys off ids already in `rows`, and `store` is the root store
    // (never a transaction-scoped one), so the reads go out together.
    const [apiRows, userRows, gatewayUrl, applications] = await Promise.all([
      store.apis.findManyByIds([...new Set(rows.map((row) => row.api_id))]),
      store.users.findManyByIds([...new Set(rows.map((row) => row.user_id))]),
      settings.getGatewayPublicUrl(),
      applicationsFor(rows),
    ]);
    const readable = await filterReadableApis(store, reader, apiRows);
    const apis = new Map(readable.map((api) => [api.id, api]));
    const users = new Map(userRows.map((user) => [user.id, user]));
    return rows.map((row) => {
      const api = apis.get(row.api_id);
      const requester = users.get(row.user_id);
      const application = row.application_id ? applications.get(row.application_id) : undefined;
      return {
        ...row,
        ...(api ? { api: presentApiSummary(api, gatewayUrl) } : {}),
        ...(requester ? { requester: userSummary(requester) } : {}),
        ...(application ? { application } : {}),
      };
    });
  }

  /** Grants' joins, on the same terms as {@link decorateRequests}. */
  async function decorateGrants(rows: GrantRecord[], reader: UserRecord): Promise<Grant[]> {
    if (rows.length === 0) return [];
    // Every join keys off ids already in `rows`, and `store` is the root store
    // (never a transaction-scoped one), so the reads go out together.
    const [apiRows, userRows, gatewayUrl, applications] = await Promise.all([
      store.apis.findManyByIds([...new Set(rows.map((row) => row.api_id))]),
      store.users.findManyByIds([...new Set(rows.map((row) => row.user_id))]),
      settings.getGatewayPublicUrl(),
      applicationsFor(rows),
    ]);
    const readable = await filterReadableApis(store, reader, apiRows);
    const apis = new Map(readable.map((api) => [api.id, api]));
    const users = new Map(userRows.map((user) => [user.id, user]));
    return rows.map((row) => {
      const api = apis.get(row.api_id);
      const user = users.get(row.user_id);
      const application = row.application_id ? applications.get(row.application_id) : undefined;
      return {
        ...row,
        ...(api ? { api: presentApiSummary(api, gatewayUrl) } : {}),
        ...(user ? { user: userSummary(user) } : {}),
        ...(application ? { application } : {}),
      };
    });
  }

  /** One page of grants, already scoped by `filter` to what `reader` may list. */
  async function grantPage(
    filter: GrantFilter,
    reader: UserRecord,
    options?: ListOptions,
  ): Promise<Paginated<Grant>> {
    // `limit=0` asks for the total alone, so no row is read or joined.
    if (options?.limit === 0) return { items: [], total: await store.grants.count(filter) };
    const page = await store.grants.list(filter, options);
    return { items: await decorateGrants(page.items, reader), total: page.total };
  }

  function validateToolSubset(api: ApiRecord, tools: string[] | null | undefined): void {
    if (tools == null) return;
    if (api.agents?.operations.some((tool) => !tool.id)) {
      throw conflict('The provider must republish this phase-1 API before accepting tool subsets');
    }
    const published = new Set(api.agents?.operations.map((tool) => tool.id) ?? []);
    if (
      tools.length > MAX_AGENT_TOOLS ||
      new Set(tools).size !== tools.length ||
      tools.some((id) => !published.has(id))
    ) {
      throw validationFailed('Tool subsets must contain unique currently published exposure IDs');
    }
  }

  /**
   * Whether `error` is a refusal the provisioner raises before writing the
   * consumer: the grantee is disabled, the change would take its consumer
   * past Edge's ACL group cap, or another instance held the consumer's lease
   * for the whole wait ({@link isLockTimeout}: nothing ran under the key, and
   * nothing inside it takes another lease). Nothing reached the gateway, so
   * there is no group to take back off, and a compensation would only wait
   * out the same lease again (ferrum-nexus#823).
   */
  function refusedBeforeWrite(error: unknown): boolean {
    return (
      (isNexusError(error) && error.code === 'USER_DISABLED') ||
      isAclGroupLimitExceeded(error) ||
      isLockTimeout(error)
    );
  }

  /**
   * Put the ACL group on (or take it off) one identity's consumer.
   *
   * Serialised per consumer by the provisioner, so concurrent decisions for the
   * same user compose instead of overwriting each other.
   *
   * `options.afterWrite` runs inside the consumer key once the write landed —
   * how an approval commits its grant before anything else can act on the
   * consumer. `options.absentIsDone` lets a removal treat a consumer that is
   * already gone as done.
   */
  async function setGroupMembership(
    user: UserRecord,
    apiId: Uuid,
    present: boolean,
    applicationId: Uuid | null,
    options: Pick<MutateAclGroupsOptions, 'afterWrite' | 'absentIsDone' | 'guard'> = {},
    tools: string[] | null = null,
  ): Promise<string> {
    const group = aclGroupForApi(apiId);
    // The grant's groups by the rule restore, repair and recovery share: none
    // for an API outside this namespace, whose proxy here does not exist
    // (issue #659). Approval refuses such an API before its claim, so this is
    // the backstop: a grant is never written onto a consumer without its group.
    const granted = present
      ? grantApprovalGroups(
          await store.apis.findById(apiId),
          { api_id: apiId, approved_tools: tools },
          namespace,
        )
      : [];
    if (present && granted.length === 0) {
      throw conflict("This API is not published in this portal's gateway namespace", {
        api_id: apiId,
      });
    }
    // The identity, not the account. An application's grant belongs on its own
    // `nexus-app-<id>` consumer — putting it on the account's would hand every
    // one of that account's credentials the access, which is the whole thing
    // applications exist to prevent (issue #289).
    const consumer = present
      ? await provisioner.ensureConsumer(user, applicationId)
      : await store.consumers.findByUserAndNamespace(user.id, namespace, applicationId);
    if (!consumer) {
      // Nothing to remove: the user never had a consumer, so they never had the
      // group either. Revocation is idempotent by design.
      return group;
    }
    await provisioner.mutateAclGroups(
      consumer.ferrum_consumer_id,
      (groups) => {
        const retained = groups.filter(
          (entry) => entry !== group && !isMcpGroupForApi(entry, apiId),
        );
        return present ? [...retained, ...granted] : retained;
      },
      user.id,
      // Only the *grant* re-checks the account: an approval that passed its
      // authorisation before the grantee was disabled would otherwise hand a
      // stripped consumer its group back. Removing one is always safe.
      present ? { ...options, requireActiveUser: user.id } : options,
    );
    return group;
  }

  /**
   * The error a lost status transition raises.
   *
   * Re-reads the row so the message names the decision that actually won,
   * rather than the status this caller happened to read a moment ago.
   */
  async function decisionConflict(requestId: Uuid): Promise<NexusError> {
    const current = await store.accessRequests.findById(requestId);
    if (!current) return notFound('Access request', requestId);
    return conflict(`This request is already ${current.status}`);
  }

  /**
   * The error a lost grant transition raises.
   *
   * A grant that vanished under the caller — `publishing.remove` deletes the
   * rows of an API it takes off the gateway — is a 404, not a conflict.
   */
  async function revocationConflict(grantId: Uuid): Promise<NexusError> {
    const current = await store.grants.findById(grantId);
    if (!current) return notFound('Grant', grantId);
    return conflict(`This grant is already ${current.status}`);
  }

  /**
   * Move a just-claimed grant's originating request from `approved` to
   * `revoked`, inside the caller's transaction, so the requester's history
   * reads "approved, then revoked" whichever path withdrew the grant.
   *
   * Compare-and-set like every other request transition. Returns the request
   * as it was **before** the move — what {@link unwindRevocation} restores —
   * or `null` when there was none, or it had already moved on.
   */
  async function moveRequestToRevoked(
    tx: NexusStore,
    grant: GrantRecord,
    actorId: Uuid,
    at: string,
    note: string | null,
  ): Promise<AccessRequestRecord | null> {
    if (!grant.access_request_id) return null;
    const request = await tx.accessRequests.findById(grant.access_request_id);
    if (!request || request.status !== 'approved') return null;
    const moved = await tx.accessRequests.updateIfStatus(request.id, 'approved', {
      status: 'revoked',
      decided_by: actorId,
      decided_at: at,
      decision_note: note ?? request.decision_note,
    });
    return moved ? request : null;
  }

  /**
   * Cancel the pending tool request that would extend `grant`, inside the
   * revocation's transaction. It can never be approved once the grant is
   * revoked, and it would otherwise hold the identity's one pending slot and
   * sit in the provider's inbox. Store-only, so safe in a re-run body.
   *
   * Returns the request as it was **before** the cancellation — what
   * {@link restoreToolRequest} puts back should the gateway refuse the
   * revocation — or `null` when there was none to cancel.
   */
  async function cancelPendingToolRequest(
    tx: NexusStore,
    grant: GrantRecord,
    actor: UserRecord,
    at: string,
    ip: string | null,
  ): Promise<AccessRequestRecord | null> {
    const pending = await tx.accessRequests.findPendingByApiAndUser(
      grant.api_id,
      grant.user_id,
      grant.application_id,
    );
    if (!pending || pending.grant_id !== grant.id) return null;
    const closed = await tx.accessRequests.updateIfStatus(pending.id, 'pending', {
      status: 'cancelled',
      decided_by: actor.id,
      decided_at: at,
      decision_note: INACTIVE_GRANT_NOTE,
    });
    if (!closed) return null;
    await audit
      .forStore(tx)
      .record(
        { id: actor.id, role: actor.role },
        AuditAction.ACCESS_CANCEL,
        { type: 'access_request', id: pending.id },
        { api_id: grant.api_id, grant_id: grant.id, reason: 'grant_inactive' },
        ip,
      );
    return pending;
  }

  /**
   * Return the tool request a revocation's claim cancelled to `pending`, inside
   * the transaction that puts its grant back (issue #539).
   *
   * Only that cancellation is undone: the row must still be `cancelled` with
   * the claim's `revoked_by` and `revoked_at` as its decision, which no other
   * transition writes. Nor is it put back over a request the identity has
   * opened since, which holds the one pending slot, or while an account
   * recovery of the grantee is outstanding: the reset that queued it cancels
   * the account's pending requests, found this one already cancelled, and
   * must not see it come back. The caller holds the grantee's recovery key,
   * which that reset's transaction runs under too, so the job is never read
   * while a reset that queues it is still uncommitted (issue #548).
   * Store-only, so safe in a re-run body. Returns `restored` when the request
   * went back, `account_recovery` when a recovery kept it out, and `null`
   * otherwise.
   */
  async function restoreToolRequest(
    db: NexusStore,
    claim: GrantRecord,
    request: AccessRequestRecord,
  ): Promise<'restored' | 'account_recovery' | null> {
    const current = await db.accessRequests.findById(request.id);
    if (
      !current ||
      current.status !== 'cancelled' ||
      current.grant_id !== claim.id ||
      current.decided_by !== claim.revoked_by ||
      current.decided_at !== claim.revoked_at
    ) {
      return null;
    }
    if (await db.accountRecoveryJobs.findByUser(claim.user_id)) return 'account_recovery';
    const occupied = await db.accessRequests.findPendingByApiAndUser(
      claim.api_id,
      claim.user_id,
      claim.application_id,
    );
    if (occupied) return null;
    const back = await db.accessRequests.updateIfStatus(request.id, 'cancelled', {
      status: 'pending',
      decided_by: request.decided_by,
      decided_at: request.decided_at,
      decision_note: request.decision_note,
    });
    return back ? 'restored' : null;
  }

  /**
   * Whether `request`, the tool request a revocation's claim cancelled, is
   * back as the claim's rollback leaves it: `pending` on the claim's grant
   * with its decision from before the cancellation. Read when the rollback
   * committed but its outcome was lost.
   */
  async function toolRequestBack(
    claim: GrantRecord,
    request: AccessRequestRecord,
  ): Promise<boolean> {
    const current = await store.accessRequests.findById(request.id).catch(() => null);
    return (
      current?.status === 'pending' &&
      current.grant_id === claim.id &&
      current.decided_by === request.decided_by &&
      current.decided_at === request.decided_at &&
      current.decision_note === request.decision_note
    );
  }

  /**
   * Why a grant this revocation still holds must stay `revoked`, or `null`
   * when its grantee is still entitled to it.
   *
   * Read through `db`, inside the transaction that would restore the grant, so
   * the answer and the restore commit together. An application's grant is
   * held by its owner's account, so it is the owner that has to be active; a
   * `disabled` application does not stop it, because disabling one revokes
   * nothing and leaves its groups on its consumer.
   */
  async function restoreRefusal(
    db: NexusStore,
    grant: GrantRecord,
  ): Promise<RevocationRestoreSkip | null> {
    const owner = await db.users.findById(grant.user_id);
    if (!owner) return 'grantee_missing';
    if (owner.status !== 'active') return 'grantee_disabled';
    if (grant.application_id) {
      const application = await db.applications.findById(grant.application_id);
      if (!application || application.owner_user_id !== grant.user_id) {
        return 'application_missing';
      }
    }
    return null;
  }

  /**
   * Put a claimed grant — and the requests the claim moved with it: its
   * originating request and any pending tool request it cancelled — back the
   * way they were before the revocation, each under compare-and-set.
   *
   * `claim` is the row as this revocation's claim left it. Only that claim is
   * undone: a grant that has since been put back, or put back and revoked
   * again by somebody else, no longer carries its `revoked_at`/`revoked_by`
   * and is left alone. Nor is a grant whose grantee is no longer active put
   * back ({@link restoreRefusal}): the account's disable either swept its
   * grants or will be rebuilt from the active ones on a re-enable, and an
   * `active` grant restored behind it would hand that re-enable the access
   * this revocation was withdrawing. The account teardown that follows the
   * disable takes the group off. Nor, finally, is one whose group
   * `groupPresent` says is gone: the rollback exists only because the group
   * is still on, and a grant restored without it would be handed the group by
   * the next rebuild from active grants.
   *
   * Re-runnable: a re-run finds nothing left in `revoked` to move.
   */
  async function restoreRevoked(
    db: NexusStore,
    claim: GrantRecord,
    request: AccessRequestRecord | null,
    toolRequest: AccessRequestRecord | null,
    groupPresent: boolean,
  ): Promise<RevocationRestore> {
    const current = await db.grants.findById(claim.id);
    if (
      !current ||
      current.status !== 'revoked' ||
      current.revoked_at !== claim.revoked_at ||
      current.revoked_by !== claim.revoked_by
    ) {
      return { restored: false, skipped: null };
    }
    const skipped = await restoreRefusal(db, current);
    if (skipped) return { restored: false, skipped };
    if (!groupPresent) return { restored: false, skipped: 'group_absent' };
    const back = await db.grants.updateIfStatus(claim.id, 'revoked', {
      status: 'active',
      revoked_by: null,
      revoked_at: null,
    });
    // The grant is active again, so the removal its claim queued is no longer
    // owed: the job goes in the transaction that puts the grant back, and the
    // worker can never take the group off an active grant (issue #651).
    if (back) await db.accessGatewayJobs.deleteBySubject(claim.id);
    if (back && request) {
      await db.accessRequests.updateIfStatus(request.id, 'revoked', {
        status: request.status,
        decided_by: request.decided_by,
        decided_at: request.decided_at,
        decision_note: request.decision_note,
      });
    }
    // In the same transaction as the grant, so the request is pending again
    // exactly when the grant it would extend is active again.
    const tool = back && toolRequest ? await restoreToolRequest(db, claim, toolRequest) : null;
    return {
      restored: back !== null,
      skipped: null,
      ...(tool === 'restored' && toolRequest ? { toolRequestRestored: toolRequest.id } : {}),
      ...(tool === 'account_recovery' ? { toolRequestSkipped: tool } : {}),
    };
  }

  /**
   * Whether any authorization group of the grant remains on `consumerId`. Read by a
   * caller holding that consumer's key, so no group writer can change the
   * answer before the caller is done.
   *
   * An unreadable consumer answers `true`. The rollback asking follows a
   * removal the gateway refused, so the group is most likely still on, and a
   * grant left `revoked` over a live group is the gap the rollback exists to
   * close; restoring as it did before this check is the safer mistake.
   */
  async function groupStillOn(
    consumerId: string,
    group: string,
    tools: string[],
  ): Promise<boolean> {
    try {
      // Only Edge's own `Consumer not found` proves the group gone; any other
      // `404` throws and reads as unreadable below (issue #535).
      const live = await edge.consumers.get(consumerId, { confirmedAbsence: true });
      // A partial removal still leaves access to withdraw. Requiring every
      // group would strand a live REST-only or MCP-only membership behind a
      // revoked grant, so the provider could never retry its cleanup.
      return (
        live !== null && [group, ...tools].some((entry) => (live.acl_groups ?? []).includes(entry))
      );
    } catch (error) {
      deps.log?.(
        {
          consumer_id: consumerId,
          acl_group: group,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not read the consumer of a failed revocation; restoring as though its group is on',
      );
      return true;
    }
  }

  /**
   * Run one restore of `claim` in a transaction of its own, handing `body`
   * whether the grant's group is still on its identity's consumer.
   *
   * Taken under the consumer's key, which every writer of its groups holds —
   * an approval, a revocation, the disable teardown and the re-enable rebuild —
   * so the group cannot come or go between the read and the commit; and
   * inside it, under the grantee's lifecycle key — the key every account
   * status flip commits under — so no disable can land between the grantee
   * check and the restore on any instance. Consumer key first, as the lock
   * order requires. Innermost, the grantee's {@link accountRecoveryLockKey},
   * which a password reset holds around the transaction that cancels the
   * account's pending requests and queues its recovery: a restore of a
   * cancelled tool request reads that job, so the two commit one after the
   * other. An identity with no consumer row has no group to restore over. The
   * transaction is fenced by every key and by whatever lease the caller holds.
   * `proxyId` names the proxy lease protecting MCP eligibility; without one,
   * only REST membership can justify restoration.
   */
  async function restoreOnce<T>(
    claim: GrantRecord,
    proxyId: string | null,
    body: (tx: NexusStore, groupPresent: boolean) => Promise<T>,
  ): Promise<T> {
    const underLifecycle = (groupPresent: boolean): Promise<T> =>
      lifecycleLocks(userLifecycleLockKey(claim.user_id), () =>
        lifecycleLocks(accountRecoveryLockKey(claim.user_id), () =>
          store.transaction((tx) => body(tx, groupPresent)),
        ),
      );
    const consumer = await store.consumers.findByUserAndNamespace(
      claim.user_id,
      namespace,
      claim.application_id,
    );
    if (!consumer) return underLifecycle(false);
    const consumerId = consumer.ferrum_consumer_id;
    return edge.serializePerKey(consumerId, async () => {
      const api = await store.apis.findById(claim.api_id);
      const published = new Set(
        proxyId && api?.ferrum_proxy_id === proxyId
          ? (api.agents?.operations.flatMap((tool) => (tool.id ? [tool.id] : [])) ?? [])
          : [],
      );
      // Expired exposure groups cannot authorize any current tool. Their mere
      // presence must not resurrect a grant after REST membership is gone.
      const tools =
        published.size > 0
          ? mcpGroupsForGrant(
              claim.api_id,
              claim.approved_tools?.filter((id) => published.has(id)) ?? null,
            )
          : [];
      return underLifecycle(await groupStillOn(consumerId, claim.acl_group, tools));
    });
  }

  /**
   * {@link restoreOnce}, tried again for as long as a key it needs may be
   * held by an instance that crashed holding it.
   *
   * A key whose wait ran out ({@link isLockTimeout}) ran nothing, so another
   * attempt is safe; and a lease an abandoned section left behind has expired
   * {@link LEASE_TTL_MS} after `since`, the start of the rollback's first
   * attempt. So a timed-out attempt that started within that window is tried
   * again, and only one that started after it — which a live holder, renewing
   * its lease, must have outlasted — gives up. Every other failure, a
   * unique-index refusal included, is the caller's to handle.
   */
  async function restoreUnderKeys<T>(
    claim: GrantRecord,
    since: number,
    proxyId: string | null,
    body: (tx: NexusStore, groupPresent: boolean) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const attempt = Date.now();
      try {
        return await restoreOnce(claim, proxyId, body);
      } catch (error) {
        if (isLockTimeout(error) && attempt - since <= LEASE_TTL_MS) continue;
        throw error;
      }
    }
  }

  /**
   * Retake the current proxy before the consumer and lifecycle keys. Called
   * only after the stale proxy section has exited: the serializer is not
   * re-entrant, and taking a proxy inside either inner key inverts lock order.
   * The transaction fences the new lease through restoration, so a publisher
   * that takes it over cannot expire an exposure behind a successful restore.
   */
  async function restoreUnderFreshProxy<T>(
    claim: GrantRecord,
    since: number,
    body: (tx: NexusStore, groupPresent: boolean) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const attempt = Date.now();
      const api = await store.apis.findById(claim.api_id);
      const proxyId = api?.ferrum_proxy_id;
      // With no published MCP exposure, REST membership is independent of
      // publishing. Do not wait on its proxy, or count MCP groups if an
      // exposure appears while this REST-only restore is running.
      if (!api?.agents || !proxyId) return restoreUnderKeys(claim, since, null, body);
      try {
        const result = await edge.serializePerKey(proxyLockKey(proxyId), async () => {
          const current = await store.apis.findById(claim.api_id);
          if (current?.ferrum_proxy_id !== proxyId) return null;
          return { value: await restoreUnderKeys(claim, since, proxyId, body) };
        });
        if (result) return result.value;
        if (attempt - since > LEASE_TTL_MS) {
          throw conflict('The gateway proxy kept changing while this revocation was rolled back');
        }
      } catch (error) {
        if (isLockTimeout(error) && attempt - since <= LEASE_TTL_MS) continue;
        throw error;
      }
    }
  }

  /** Copy a restore's outcome onto an `access.revoke_rollback` row's details. */
  function recordRestore(details: Record<string, unknown>, outcome: RevocationRestore): void {
    details.grant_restored = outcome.restored;
    if (outcome.skipped) details.restore_skipped_reason = outcome.skipped;
    else delete details.restore_skipped_reason;
    if (outcome.toolRequestRestored) details.tool_request_restored = outcome.toolRequestRestored;
    else delete details.tool_request_restored;
    if (outcome.toolRequestSkipped) details.tool_request_skipped = outcome.toolRequestSkipped;
    else delete details.tool_request_skipped;
  }

  /**
   * Undo a revocation the gateway would not accept.
   *
   * The mirror of {@link unwindApproval}, and it exists for the mirror reason.
   * A revocation claims the grant row **before** it touches the gateway, so
   * that only one of several concurrent revocations gets that far; if the
   * group removal then fails, the portal would be reporting access as
   * withdrawn while the group still opens the door — the one direction of
   * inconsistency that is a security problem rather than a reporting one.
   *
   * Both halves go back under compare-and-set, so a revocation that lost a
   * later race — somebody re-approved the API in the meantime, and a new
   * active grant now owns the partial unique index — is recorded as unrestored
   * rather than forced. A grant whose grantee was disabled in the meantime, or
   * whose group is no longer on the consumer, is not put back at all (see
   * {@link restoreRevoked}), and the row says why. A key the restore needs that
   * a crashed instance left held is waited out ({@link restoreUnderKeys}).
   * Every step is best-effort: the caller re-throws the original gateway
   * failure and an operator needs the trail either way. A returned continuation
   * must run after the caller releases its proxy section, so lease-loss recovery
   * can take a fresh proxy before either inner key.
   */
  async function unwindRevocation(input: {
    actor: UserRecord;
    /** The grant as this revocation's claim left it. */
    claim: GrantRecord;
    /** The originating request this revocation moved, or `null` if it moved none. */
    request: AccessRequestRecord | null;
    /** The pending tool request this revocation cancelled, or `null` if it cancelled none. */
    toolRequest: AccessRequestRecord | null;
    cause: unknown;
    ip: string | null;
    proxyId: string | null;
  }): Promise<(() => Promise<void>) | null> {
    const { actor, claim, request, toolRequest, cause, ip } = input;
    const details: Record<string, unknown> = {
      api_id: claim.api_id,
      user_id: claim.user_id,
      acl_group: claim.acl_group,
      cause: cause instanceof Error ? cause.message : String(cause),
    };

    // The `access.revoke` row committed with the claim, so the grant going
    // back and the row that says so commit together: a restored grant is
    // never left reading as revoked in the trail. The row's id is minted here
    // so that a failure below can tell whether it committed after all.
    const rollbackId = newId();
    const since = Date.now();
    const logRestore = (): void => {
      const skipped = details.restore_skipped_reason as RevocationRestoreSkip | undefined;
      deps.log?.(
        details,
        skipped
          ? RESTORE_SKIP_MESSAGES[skipped]
          : 'Rolled back a revocation the gateway would not accept',
      );
    };
    const restoreAlone = async (freshProxy: boolean): Promise<(() => Promise<void>) | null> => {
      let outcome: RevocationRestore = { restored: false, skipped: null };
      const restore = (tx: NexusStore, groupPresent: boolean): Promise<RevocationRestore> =>
        restoreRevoked(tx, claim, request, toolRequest, groupPresent);
      try {
        outcome = await (freshProxy
          ? restoreUnderFreshProxy(claim, since, restore)
          : restoreUnderKeys(claim, since, input.proxyId, restore));
      } catch (error) {
        if (!freshProxy && isLeaseLost(error)) return resumeUnderFreshProxy;
        deps.log?.(
          {
            grant_id: claim.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Could not return a failed revocation to active',
        );
      }
      // An unreadable acknowledgement lookup may have missed a committed
      // rollback. Preserve that result without changing a newer claim.
      if (!outcome.restored && outcome.skipped === null) {
        const current = await store.grants.findById(claim.id).catch(() => null);
        const restored = current?.status === 'active';
        // The tool request went back in the same transaction, so the row
        // names it as the committed transaction would have.
        outcome =
          restored && toolRequest && (await toolRequestBack(claim, toolRequest))
            ? { restored, skipped: null, toolRequestRestored: toolRequest.id }
            : { restored, skipped: null };
      }
      recordRestore(details, outcome);
      await audit
        .record(
          { id: actor.id, role: actor.role },
          AuditAction.ACCESS_REVOKE_ROLLBACK,
          { type: 'grant', id: claim.id },
          details,
          ip,
        )
        .catch(() => undefined);
      logRestore();
      return null;
    };
    const resumeUnderFreshProxy = (): Promise<void> =>
      outsideHeldLeases(async () => {
        await restoreAlone(true);
      });
    try {
      await restoreUnderKeys(claim, since, input.proxyId, async (tx, groupPresent) => {
        recordRestore(details, await restoreRevoked(tx, claim, request, toolRequest, groupPresent));
        await audit
          .forStore(tx)
          .record(
            { id: actor.id, role: actor.role },
            AuditAction.ACCESS_REVOKE_ROLLBACK,
            { type: 'grant', id: claim.id },
            details,
            ip,
            { id: rollbackId },
          );
      });
    } catch (error) {
      // Read back by the id minted above; unreadable, it answers `false` and
      // the restore is retried, which is safe because it is a compare-and-set.
      if (await auditRowCommitted(store, { type: 'grant', id: claim.id }, rollbackId)) {
        // The transaction committed and only its acknowledgement was lost:
        // whatever it did with the grant — put it back, or left it `revoked`
        // for a reason its row names — stands, and its row says which.
        // Restoring again would act on whatever has happened to the grant
        // since — a new revocation's claim — and a second row would record
        // one rollback twice.
        deps.log?.(
          {
            grant_id: claim.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'The rollback of a failed revocation committed, though its acknowledgement was lost',
        );
      } else {
        // Nothing went back with it. Whatever failed — the rollback row's
        // insert, or the lease fence refusing a revocation that stalled past its
        // TTL — the restore must not go down with it: a grant left `revoked`
        // while its group is still on the consumer is working access the portal
        // shows as withdrawn, with nothing to repair it, whereas a missing
        // rollback row is only a gap in the trail. So the restore is retried on
        // its own, without the row, in a transaction of its own under the
        // same keys: the grant goes back only from this claim, only while its
        // grantee is active and its group is still on, and never over an
        // active grant a newer approval committed for the same identity (the
        // partial unique index refuses that).
        deps.log?.(
          {
            grant_id: claim.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Could not return a failed revocation to active with its rollback row; retrying alone',
        );
        // Retrying under a lost proxy token can only fail again. Release the
        // original section before retaking the current proxy, then consumer,
        // then lifecycle. A second fence refusal leaves the claim untouched.
        if (isLeaseLost(error)) return resumeUnderFreshProxy;
        return restoreAlone(false);
      }
    }

    logRestore();
    return null;
  }

  /**
   * Undo a half-finished approval.
   *
   * Reached when the gateway write succeeded (or may have) but the grant row
   * did not land. Without this the consumer keeps `nexus:api:<api_id>:approved`
   * while Nexus holds no grant for anyone to find or revoke — working access
   * with no portal record of it.
   *
   * It starts by **re-reading whether an active grant for this API/user pair
   * exists**. If one does, a concurrent approval legitimately owns the group
   * and nothing is undone — stripping it would revoke *their* access. Only when
   * nothing needs it do both halves go back:
   *
   * - the ACL group comes off through the same per-consumer queue every other
   *   mutation uses; and
   * - the request returns to `pending`, again with a compare-and-set, so the
   *   provider can simply approve again. If somebody has already reused the
   *   slot, the release loses and is recorded as such rather than forced.
   *
   * Every step is best-effort: the caller re-throws the original failure, and
   * an operator needs the trail whichever way the compensation went. Resolves
   * to whether it left nothing behind — `false` when the group could not be
   * taken back or the request could not be settled — so the caller knows
   * whether the approval's durable job is done or owed to the worker.
   */
  async function unwindApproval(input: {
    actor: UserRecord;
    api: ApiRecord;
    requester: UserRecord;
    requestId: Uuid;
    /** The group that may have landed, or `null` for a proven pre-write rejection. */
    groupAdded: string | null;
    groupPossiblyApplied: boolean;
    /** The identity the approval was for; scopes both the re-check and the undo. */
    applicationId: Uuid | null;
    /** The job this approval's claim wrote; the request moves only while it is still this one. */
    job: AccessGatewayJobRecord;
    cause: unknown;
    ip: string | null;
  }): Promise<boolean> {
    const { actor, api, requester, requestId, groupAdded, cause, ip } = input;
    let settled = true;
    const details: Record<string, unknown> = {
      api_id: api.id,
      api_slug: api.slug,
      user_id: requester.id,
      application_id: input.applicationId,
      acl_group_possibly_applied: input.groupPossiblyApplied,
      cause: cause instanceof Error ? cause.message : String(cause),
    };

    const live = await store.grants
      .findActiveByApiAndUser(api.id, requester.id, input.applicationId)
      .catch(() => null);
    if (live) {
      // Somebody's approval owns this group after all. Undoing anything here
      // would revoke *their* access, so leave both the group and the decision
      // exactly as they are and let the audit row say so.
      details.acl_group_kept = groupAdded;
      details.kept_for_grant_id = live.id;
      if (live.access_request_id !== requestId) {
        // Another request's grant: this approval's whole-resource write may
        // have replaced that grant's groups with a broader subset, and this
        // request still reads `approved` with no grant of its own. Neither is
        // settled here; the job goes to the worker, which cuts the groups
        // back to that grant's subset and settles the request (issue #651).
        details.deferred_to_recovery = true;
        settled = false;
      }
    } else {
      const regrant: { grant?: GrantRecord | null } = {};
      if (groupAdded !== null) {
        try {
          // Re-checked inside the consumer key: an approval that committed a
          // grant for the identity since — this one's lost acknowledgement,
          // or a newer one after recovery took this one over — owns the group.
          await setGroupMembership(requester, api.id, false, input.applicationId, {
            guard: async () => {
              regrant.grant = await store.grants.findActiveByApiAndUser(
                api.id,
                requester.id,
                input.applicationId,
              );
              return regrant.grant === null;
            },
          });
          if (regrant.grant) {
            details.acl_group_kept = groupAdded;
            details.kept_for_grant_id = regrant.grant.id;
          } else {
            details.acl_group_removed = groupAdded;
          }
        } catch (error) {
          details.acl_group_orphaned = groupAdded;
          settled = false;
          deps.log?.(
            {
              api_id: api.id,
              user_id: requester.id,
              acl_group: groupAdded,
              error: error instanceof Error ? error.message : String(error),
            },
            'Could not take back the ACL group of a failed approval — the consumer may still have it',
          );
        }
      }

      try {
        if (regrant.grant) {
          // As at the entry check: a grant owns the access, so the decision
          // stands as well as the group — and, when that grant is another
          // request's, the worker reconciles both.
          details.request_left = 'regranted';
          if (regrant.grant.access_request_id !== requestId) {
            details.deferred_to_recovery = true;
            settled = false;
          }
        } else {
          const outcome = await settleOwnRequest(input.job, requestId, {
            status: 'pending',
            decided_by: null,
            decided_at: null,
            decision_note: null,
            approved_tools: null,
          });
          details.request_released = outcome.moved !== null;
          if (outcome.superseded) details.request_left = 'superseded';
        }
      } catch (error) {
        details.request_released = false;
        settled = false;
        deps.log?.(
          {
            request_id: requestId,
            error: error instanceof Error ? error.message : String(error),
          },
          'Could not return a failed approval to pending',
        );
      }
    }

    await audit
      .record(
        { id: actor.id, role: actor.role },
        AuditAction.ACCESS_APPROVE_ROLLBACK,
        { type: 'access_request', id: requestId },
        details,
        ip,
      )
      .catch(() => undefined);

    deps.log?.(details, 'Rolled back an approval that could not be committed');
    return settled;
  }

  /**
   * Move a request out of `approved` for a compensation, but only while `job`
   * — the claim the compensating attempt wrote — is still its subject's job at
   * that generation (issue #651). Status alone cannot tell this attempt's
   * `approved` from a later approval of the same request after recovery took
   * this one over; the job can, because recovery deletes it and a new claim
   * replaces its generation. One transaction, so the check and the move commit
   * together, fenced by whatever lease the caller holds. `superseded` is set
   * when the job was no longer this attempt's and nothing moved.
   */
  async function settleOwnRequest(
    job: AccessGatewayJobRecord,
    requestId: Uuid,
    patch: UpdateInput<AccessRequestRecord>,
  ): Promise<{ moved: AccessRequestRecord | null; superseded: boolean }> {
    return store.transaction(async (tx) => {
      const current = await tx.accessGatewayJobs.findBySubject(job.subject_id);
      if (
        !current ||
        current.id !== job.id ||
        current.generation !== job.generation ||
        current.status !== 'sending'
      ) {
        return { moved: null, superseded: true };
      }
      return {
        moved: await tx.accessRequests.updateIfStatus(requestId, 'approved', patch),
        superseded: false,
      };
    });
  }

  /**
   * Claim an approval (`pending → approved`) and record the gateway work it
   * owes, in one transaction (issue #651).
   *
   * The approval writes the gateway before its grant row, so between this
   * claim and the grant's commit the request reads `approved` with no grant
   * behind it, and the consumer may already carry the group. The job row,
   * committed with the claim and owned by this request (`sending`), is what
   * makes that window durable: the grant's transaction deletes it, a
   * compensation that left nothing behind deletes it, and anything else —
   * a crash, a failed compensation — leaves it for the access gateway worker,
   * which takes the groups back and returns the request to `pending`.
   */
  async function claimApproval(
    actor: UserRecord,
    request: AccessRequestRecord,
    requester: UserRecord,
    decision: { approved_tools: string[] | null; decided_at: string; decision_note: string | null },
  ): Promise<{ updated: AccessRequestRecord; job: AccessGatewayJobRecord }> {
    const claimed = await store.transaction(async (tx) => {
      const moved = await tx.accessRequests.updateIfStatus(request.id, 'pending', {
        status: 'approved',
        approved_tools: decision.approved_tools,
        decided_by: actor.id,
        decided_at: decision.decided_at,
        decision_note: decision.decision_note,
      });
      if (!moved) return null;
      const job = await tx.accessGatewayJobs.upsertClaimed(
        {
          kind: 'approve',
          subject_id: request.id,
          api_id: request.api_id,
          user_id: requester.id,
          application_id: request.application_id,
          requested_by: actor.id,
        },
        decision.decided_at,
      );
      return { updated: moved, job };
    });
    if (!claimed) throw await decisionConflict(request.id);
    return claimed;
  }

  /**
   * Settle a job this request owns once its own attempt is over (issue #651).
   *
   * `done`: the gateway matches the portal, so the row goes. Otherwise it is
   * handed to the access gateway worker, due at once (the worker applies the
   * backoff to its own retries). Best-effort: a row this cannot touch stays
   * `sending`, and the worker's stale sweep recovers it.
   */
  async function settleOwnedJob(
    job: AccessGatewayJobRecord | null,
    done: boolean,
    cause?: unknown,
  ): Promise<void> {
    if (!job) return;
    try {
      if (done) {
        await store.accessGatewayJobs.deleteClaimed(job);
      } else {
        await store.accessGatewayJobs.reschedule(
          job,
          nowIso(),
          cause instanceof Error ? cause.message : String(cause),
        );
      }
    } catch (error) {
      deps.log?.(
        {
          job_id: job.id,
          kind: job.kind,
          subject_id: job.subject_id,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not settle an access gateway job; the worker recovers it',
      );
    }
  }

  /**
   * How a notice names an API its recipient may no longer read: by the
   * request, never by the API's current name, slug or catalog page.
   */
  function unreadableApiLabel(requestId: Uuid): string {
    return `an API you can no longer view (request ${requestId})`;
  }

  /**
   * Best-effort notify + email; never allowed to undo a committed decision.
   *
   * Every caller puts the API's name, slug and catalog link into the notice,
   * so each one is sent only where the recipient may read that API when it
   * is sent: an approval (the recipient now holds a grant), a revocation (the
   * API row was read under the lease while the recipient still held the
   * grant being withdrawn) and a denial (checked at send time, see `deny`).
   */
  async function announce(
    recipient: UserRecord,
    notification: {
      type: Parameters<NotificationsService['notify']>[1];
      title: string;
      body: string;
      link: string;
    },
    mail: {
      templateKey: 'access_approved' | 'access_denied' | 'access_revoked';
      vars: Record<string, string>;
    },
  ): Promise<void> {
    try {
      await notifications.notify(
        recipient.id,
        notification.type,
        notification.title,
        notification.body,
        notification.link,
      );
    } catch (error) {
      deps.log?.(
        { user_id: recipient.id, error: error instanceof Error ? error.message : String(error) },
        'Could not write an in-app notification',
      );
    }
    try {
      await email.enqueue({
        to: recipient.email,
        recipientUserId: recipient.id,
        templateKey: mail.templateKey,
        vars: {
          recipient_name: recipient.display_name,
          recipient_email: recipient.email,
          ...mail.vars,
        },
      });
    } catch (error) {
      deps.log?.(
        {
          user_id: recipient.id,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not announce an access decision',
      );
    }
  }

  /**
   * Refuse the request when the account has spent its rolling daily budget.
   *
   * The charge is the requester's own `access.request` audit rows, not the
   * `access_requests` rows. A request row does not outlive its identity:
   * deleting an application cascades its requests away, so a budget counted
   * from them was refunded by create application → request → delete →
   * repeat (issue #363). Audit rows are append-only and nothing cascades
   * them, so a cancelled request, and one whose application is gone, stay
   * charged until their timestamp leaves the window — and the charge carries
   * no more of the request than the audit trail already records. `request`
   * writes that row in the same transaction as the request itself, so a
   * creation that rolls back charges nothing.
   */
  async function assertWithinBudget(tx: NexusStore, requesterUserId: Uuid): Promise<void> {
    const limit = config.maxAccessRequestsPerUserPerDay;
    if (limit <= 0) return;
    const since = new Date(Date.now() - ACCESS_REQUEST_BUDGET_WINDOW_MS).toISOString();
    // A request for more tools on a grant is charged like a request for access.
    const scoped = audit.forStore(tx);
    const used =
      (await scoped.count({
        actor_user_id: requesterUserId,
        action: AuditAction.ACCESS_REQUEST,
        from: since,
      })) +
      (await scoped.count({
        actor_user_id: requesterUserId,
        action: AuditAction.ACCESS_TOOLS_REQUEST,
        from: since,
      }));
    if (used < limit) return;
    throw new NexusError(
      'QUOTA_EXCEEDED',
      `You have reached the limit of ${limit} access requests per ${ACCESS_REQUEST_BUDGET_WINDOW_LABEL}. ` +
        'Wait for the oldest of them to age out, or ask an administrator to raise the limit.',
      {
        limit,
        window: ACCESS_REQUEST_BUDGET_WINDOW_LABEL,
        setting: 'NEXUS_MAX_ACCESS_REQUESTS_PER_USER_PER_DAY',
      },
    );
  }

  async function spendBudget<T>(requesterUserId: Uuid, write: () => Promise<T>): Promise<T> {
    if (config.maxAccessRequestsPerUserPerDay <= 0) return write();
    return locks(accessRequestBudgetLockKey(requesterUserId), write);
  }

  /** The trimmed justification, refused when empty or too long. */
  function checkedJustification(justification: string): string {
    const trimmed = justification.trim();
    if (trimmed === '') throw validationFailed('A justification is required');
    if (trimmed.length > MAX_JUSTIFICATION_LENGTH) {
      throw validationFailed(
        `A justification may be at most ${MAX_JUSTIFICATION_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  /**
   * Refuse a request or approval on behalf of an application that is gone,
   * no longer the owner's, or disabled. Read through `db`, under the
   * application's key, so the answer holds until the caller commits.
   */
  async function assertApplicationActive(
    db: NexusStore,
    applicationId: Uuid,
    ownerUserId: Uuid,
  ): Promise<void> {
    const application = await db.applications.findById(applicationId);
    if (!application || application.owner_user_id !== ownerUserId) {
      throw notFound('Application', applicationId);
    }
    if (application.status !== 'active') {
      throw conflict('This application is disabled', { application_id: applicationId });
    }
  }

  /**
   * The error an approval raises when it no longer owns its durable job: it
   * stalled past the stale threshold and the access gateway worker took the
   * job over to compensate it (issue #651).
   */
  function supersededApproval(): NexusError {
    return conflict(
      'This approval took too long and was handed to recovery; reload the request and retry',
    );
  }

  /**
   * The error a tool request or its approval raises when the grant it would
   * extend is gone, revoked, or no longer the requesting identity's.
   */
  function inactiveGrant(): NexusError {
    return conflict('The grant this request would extend is no longer active');
  }

  /**
   * Undo a tool approval whose grant update did not commit.
   *
   * The mirror of {@link unwindApproval} for a grant that already existed: the
   * REST group and the tools the grant still covers stay on the consumer, so
   * only the tool groups this approval may have added are taken back, and the
   * request returns to `pending`. When the grant turns out to cover the added
   * tools after all — the update committed and only its acknowledgement was
   * lost — nothing is undone. Called under the proxy lease the approval holds,
   * which every other writer of a grant's subset holds too. Best-effort: the
   * caller re-throws the original failure.
   *
   * A grant that is no longer active is different. The approval's consumer
   * write was a whole-resource rewrite that put the REST group and every tool
   * group back, and the disable-account sweep revokes without the proxy lease:
   * a sweep and re-enable that both finished between the claim and that write
   * leave the consumer holding access no grant stands behind. So when no active
   * grant exists for the identity, every group of the API comes off, as
   * {@link unwindApproval} does, and the request is cancelled rather than
   * released: it could never be approved. The cancellation clears the
   * approver's `decided_by` and `decided_at`, as the system's other
   * cancellations leave them: nobody decided it, and the approval it would
   * otherwise still name never took effect (issue #651).
   *
   * Resolves to whether it left nothing behind, as {@link unwindApproval} does.
   */
  async function unwindToolApproval(input: {
    actor: UserRecord;
    api: ApiRecord;
    requester: UserRecord;
    request: AccessRequestRecord;
    grantId: Uuid;
    added: string[];
    groupPossiblyApplied: boolean;
    /** Whether the consumer write may have run at all. */
    attempted: boolean;
    /** The job this approval's claim wrote; the request moves only while it is still this one. */
    job: AccessGatewayJobRecord;
    cause: unknown;
    ip: string | null;
  }): Promise<boolean> {
    const { actor, api, requester, request, added, ip } = input;
    let settled = true;
    const details: Record<string, unknown> = {
      api_id: api.id,
      api_slug: api.slug,
      user_id: requester.id,
      application_id: request.application_id,
      grant_id: input.grantId,
      added_tools: added,
      acl_group_possibly_applied: input.groupPossiblyApplied,
      cause: input.cause instanceof Error ? input.cause.message : String(input.cause),
    };

    const live = await store.grants.findById(input.grantId).catch(() => null);
    const active = live?.status === 'active' ? live : null;
    // The grant this approval extended is gone or revoked. Another active grant
    // for the identity may still own the REST group; without one, nothing does.
    const holder =
      active ??
      (await store.grants
        .findActiveByApiAndUser(api.id, requester.id, request.application_id)
        .catch(() => null));
    const covered = holder?.approved_tools;
    const uncovered = covered === null ? [] : added.filter((id) => !covered?.includes(id));
    if (active && uncovered.length === 0) {
      // The grant already covers every added tool: the update committed, or a
      // newer approval widened it, so the decision stands. The groups are set
      // to the grant's current subset, not just left: a stale whole-resource
      // write may have dropped a tool another approval added meanwhile.
      details.tool_groups_kept = mcpGroupsForGrant(api.id, added);
      try {
        const reconciled = await reconcileGroups(requester, api, request.application_id);
        if (reconciled.removed.length > 0) details.acl_groups_removed = reconciled.removed;
        if (reconciled.restored.length > 0) details.acl_groups_restored = reconciled.restored;
      } catch (error) {
        // The worker sets them right on a later pass.
        details.deferred_to_recovery = true;
        settled = false;
        deps.log?.(
          {
            api_id: api.id,
            user_id: requester.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Could not set the groups of a tool approval to its grant; the worker retries',
        );
      }
    } else if (!active && holder) {
      // Another grant now holds the identity. This approval's whole-resource
      // write carried the old grant's subset as well as the added tools, so
      // the consumer may hold more than that grant covers: the job goes to the
      // worker, which sets the groups to that grant and cancels the request.
      details.kept_for_grant_id = holder.id;
      details.deferred_to_recovery = true;
      settled = false;
    } else {
      // What the consumer key showed: a grant that now owns these groups, or
      // the subset of the identity's active grant (`null`: every tool).
      const regrant: { grant?: GrantRecord | null } = {};
      const now: { covered?: string[] | null } = {};
      if (input.attempted && !holder) {
        // No active grant for the identity: the REST group and every tool
        // group the write put back come off together.
        try {
          // Re-checked inside the consumer key: an approval that committed a
          // grant for the identity since owns these groups now.
          await setGroupMembership(requester, api.id, false, request.application_id, {
            absentIsDone: true,
            guard: async () => {
              regrant.grant = await store.grants.findActiveByApiAndUser(
                api.id,
                requester.id,
                request.application_id,
              );
              return regrant.grant === null;
            },
          });
          if (regrant.grant) {
            details.acl_group_kept = aclGroupForApi(api.id);
            details.kept_for_grant_id = regrant.grant.id;
          } else {
            details.acl_group_removed = aclGroupForApi(api.id);
            details.all_tool_groups_removed = true;
          }
        } catch (error) {
          details.acl_group_orphaned = aclGroupForApi(api.id);
          settled = false;
          deps.log?.(
            {
              api_id: api.id,
              user_id: requester.id,
              error: error instanceof Error ? error.message : String(error),
            },
            'Could not take back the groups of a failed tool approval whose grant is gone',
          );
        }
      } else if (input.attempted && uncovered.length > 0) {
        const strip = new Set(mcpGroupsForGrant(api.id, uncovered));
        try {
          const consumer = await store.consumers.findByUserAndNamespace(
            requester.id,
            namespace,
            request.application_id,
          );
          const removed: { groups: string[] } = { groups: [...strip] };
          if (consumer) {
            // The grant's subset is re-read inside the consumer key: a tool
            // that a later approval added to it since is no longer stripped.
            await provisioner.mutateAclGroups(
              consumer.ferrum_consumer_id,
              (groups) => {
                const covered = now.covered;
                const still =
                  covered === null
                    ? new Set<string>()
                    : new Set(
                        mcpGroupsForGrant(
                          api.id,
                          uncovered.filter((id) => !(covered ?? []).includes(id)),
                        ),
                      );
                removed.groups = [...still];
                return groups.filter((group) => !still.has(group));
              },
              requester.id,
              {
                absentIsDone: true,
                guard: async () => {
                  const current = await store.grants.findActiveByApiAndUser(
                    api.id,
                    requester.id,
                    request.application_id,
                  );
                  now.covered = current ? current.approved_tools : [];
                  return true;
                },
              },
            );
          }
          details.tool_groups_removed = removed.groups;
        } catch (error) {
          details.tool_groups_orphaned = [...strip];
          settled = false;
          deps.log?.(
            {
              api_id: api.id,
              user_id: requester.id,
              tool_groups: [...strip],
              error: error instanceof Error ? error.message : String(error),
            },
            'Could not take back the tool groups of a failed tool approval',
          );
        }
      }
      // The consumer key showed the added tools covered after all (a newer
      // approval of this request committed them), or a grant that now owns
      // the groups: the decision stands with them.
      const nowCovered = now.covered;
      const decided =
        regrant.grant != null ||
        (nowCovered !== undefined &&
          (nowCovered === null || added.every((id) => nowCovered.includes(id))));
      try {
        if (decided) {
          details.request_left = 'regranted';
        } else if (active) {
          const outcome = await settleOwnRequest(input.job, request.id, {
            status: 'pending',
            decided_by: null,
            decided_at: null,
            decision_note: null,
            approved_tools: null,
          });
          details.request_released = outcome.moved !== null;
          if (outcome.superseded) details.request_left = 'superseded';
        } else {
          // It would extend a grant that is gone: it could never be approved.
          const outcome = await settleOwnRequest(input.job, request.id, {
            status: 'cancelled',
            decided_by: null,
            decided_at: null,
            approved_tools: null,
            decision_note: INACTIVE_GRANT_NOTE,
          });
          details.request_cancelled = outcome.moved !== null;
          if (outcome.superseded) details.request_left = 'superseded';
        }
      } catch (error) {
        details[active ? 'request_released' : 'request_cancelled'] = false;
        settled = false;
        deps.log?.(
          {
            request_id: request.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Could not settle the request of a failed tool approval',
        );
      }
    }

    await audit
      .record(
        { id: actor.id, role: actor.role },
        AuditAction.ACCESS_TOOLS_APPROVE_ROLLBACK,
        { type: 'access_request', id: request.id },
        details,
        ip,
      )
      .catch(() => undefined);
    deps.log?.(details, 'Rolled back a tool approval that could not be committed');
    return settled;
  }

  /**
   * Approve a tool request: add the approved tools to its grant without
   * touching the access the grant already gives.
   *
   * Runs inside {@link AccessService.approve}'s proxy lease, after its common
   * admission checks. The same three steps as an approval, in the same order:
   * claim the decision, write the consumer (the REST group and the widened
   * tool groups, in one whole-resource write that never drops the REST group),
   * then commit the grant's new subset inside the consumer key, compare-and-set
   * on the subset the claim was checked against.
   */
  async function approveTools(
    actor: UserRecord,
    request: AccessRequestRecord,
    api: ApiRecord,
    requester: UserRecord,
    note: string | null,
    ip: string | null,
    approvedTools: string[] | null | undefined,
  ): Promise<{ access_request: AccessRequest; grant: Grant }> {
    const grantId = request.grant_id as Uuid;
    const grant = await store.grants.findById(grantId);
    if (
      !grant ||
      grant.status !== 'active' ||
      grant.api_id !== api.id ||
      grant.user_id !== requester.id ||
      grant.application_id !== request.application_id
    ) {
      throw inactiveGrant();
    }
    const current = grant.approved_tools;
    if (current == null) throw conflict('This grant already covers every published tool');
    const requested = request.requested_tools ?? [];
    const added = approvedTools === undefined ? requested : approvedTools;
    if (added === null || added.length === 0) {
      throw validationFailed('Approve at least one requested tool, or deny the request');
    }
    if (added.some((id) => !requested.includes(id))) {
      throw validationFailed('Approval cannot broaden the requested tool subset');
    }
    if (added.some((id) => current.includes(id))) {
      throw validationFailed('The grant already covers some of these tools');
    }
    validateToolSubset(api, added);
    const next = [...current, ...added];

    const { updated, job } = await claimApproval(actor, request, requester, {
      approved_tools: added,
      decided_at: nowIso(),
      decision_note: note ?? null,
    });

    let attempted = true;
    let groupPossiblyApplied = true;
    const committed: { grant?: GrantRecord } = {};
    const ownership: { superseded?: boolean; regranted?: boolean } = {};
    try {
      try {
        await setGroupMembership(
          requester,
          api.id,
          true,
          request.application_id,
          {
            // Inside the consumer key, before the write: an approval that
            // stalled until recovery took its job over writes nothing, and
            // neither does one whose identity is now held by another grant —
            // its whole-resource write would replace that grant's groups.
            guard: async () => {
              ownership.superseded = !(await stillOwned(job));
              if (ownership.superseded) return false;
              const holder = await store.grants.findActiveByApiAndUser(
                api.id,
                requester.id,
                request.application_id,
              );
              // A grant that is gone is the widen transaction's to refuse; the
              // compensation then takes every group back off. A grant whose
              // subset changed since this approval admitted it — another
              // approval widened it — would lose those tools to `next`, which
              // was computed from the old subset.
              ownership.regranted =
                holder !== null &&
                (holder.id !== grantId ||
                  !isDeepStrictEqual(holder.approved_tools ?? null, current));
              return !ownership.regranted;
            },
            afterWrite: async () => {
              groupPossiblyApplied = false;
              committed.grant = await store.transaction(async (tx) => {
                if (request.application_id !== null) {
                  await assertApplicationActive(tx, request.application_id, requester.id);
                }
                // Compare-and-set on the subset admitted above. Every other
                // writer of it holds this proxy lease, so a mismatch is a
                // bulk revocation or a direct store write, never a race to
                // merge.
                const live = await tx.grants.findById(grantId);
                if (
                  !live ||
                  live.status !== 'active' ||
                  !isDeepStrictEqual(live.approved_tools ?? null, current)
                ) {
                  throw inactiveGrant();
                }
                const widened = await tx.grants.updateIfStatus(grantId, 'active', {
                  approved_tools: next,
                });
                if (!widened) throw inactiveGrant();
                // The approval's gateway work is done with the subset it
                // commits, so its durable job goes in the same transaction —
                // and only while this request still owns it.
                if (!(await tx.accessGatewayJobs.deleteClaimed(job))) throw supersededApproval();
                await audit.forStore(tx).record(
                  { id: actor.id, role: actor.role },
                  AuditAction.ACCESS_TOOLS_APPROVE,
                  { type: 'access_request', id: request.id },
                  {
                    api_id: api.id,
                    api_slug: api.slug,
                    user_id: requester.id,
                    application_id: request.application_id,
                    grant_id: grantId,
                    requested_tools: requested,
                    added_tools: added,
                    approved_tools: next,
                  },
                  ip,
                );
                return widened;
              });
            },
          },
          next,
        );
        if (ownership.superseded) throw supersededApproval();
        if (ownership.regranted) throw inactiveGrant();
      } catch (error) {
        // The provisioner's active-user guard, its ACL group cap (issue #729)
        // and a consumer lease it could not get (issue #823) all refuse
        // before the ACL write.
        if (refusedBeforeWrite(error)) {
          attempted = false;
          groupPossiblyApplied = false;
        }
        throw error;
      }
    } catch (error) {
      // Refused before its write: the job's new owner compensates it.
      if (ownership.superseded) throw error;
      // Refused before its write because another grant holds the identity:
      // the worker settles the request against that grant.
      if (ownership.regranted) {
        await settleOwnedJob(job, false, error);
        throw error;
      }
      const settled = await unwindToolApproval({
        actor,
        api,
        requester,
        request: updated,
        grantId,
        added,
        groupPossiblyApplied,
        attempted,
        job,
        cause: error,
        ip,
      });
      await settleOwnedJob(job, settled, error);
      throw error;
    }
    const widened = committed.grant;
    if (!widened) throw new NexusError('INTERNAL', 'The tool approval recorded no grant');

    await announce(
      requester,
      {
        type: 'access_request_approved',
        title: `Agent tools approved: ${api.name}`,
        body:
          `${actor.display_name} approved your request for more agent tools on ${api.name}. ` +
          'Your grant now covers them alongside the access it already gave.',
        link: `/catalog/${api.slug}`,
      },
      {
        templateKey: 'access_approved',
        vars: {
          api_name: api.name,
          api_slug: api.slug,
          api_url: catalogUrl(api.slug),
          decided_by_name: actor.display_name,
          decision_note: note ?? '',
        },
      },
    );

    const [decoratedRequest] = await decorateRequests([updated], actor);
    const [decoratedGrant] = await decorateGrants([widened], actor);
    return { access_request: decoratedRequest ?? updated, grant: decoratedGrant ?? widened };
  }

  /**
   * The relinquish gate: only the account that holds the grant. Checked
   * before anything about the grant's API is read, and answered as not found,
   * so a caller cannot tell somebody else's grant from one that does not exist.
   */
  function assertCanWithdraw(
    actor: UserRecord,
    grant: GrantRecord,
    mode: 'review' | 'relinquish',
  ): void {
    if (mode === 'relinquish' && grant.user_id !== actor.id) throw notFound('Grant', grant.id);
  }

  /**
   * Withdraw a live grant: claim it, take its ACL group off the consumer, and
   * unwind the claim when the gateway will not follow.
   *
   * `review` is a provider or admin withdrawing someone's access, and tells
   * the grantee. `relinquish` is the grantee giving up its own access: only
   * the account that holds the grant (an application's grant is held by its
   * owner) may do it, a grant it does not hold reads as not found, and nobody
   * is notified, because the only person affected is the one who asked.
   * Both take the same lease, write the same one `access.revoke` row (the
   * relinquished one with `relinquished: true`) and share every rollback.
   */
  async function withdrawGrant(
    actor: UserRecord,
    grantId: Uuid,
    reason: string | null,
    ip: string | null,
    {
      mode,
      recordWithRevoke,
    }: {
      mode: 'review' | 'relinquish';
      recordWithRevoke?: (tx: NexusStore, grant: GrantRecord) => Promise<void>;
    },
  ): Promise<Grant> {
    const initial = await store.grants.findById(grantId);
    if (!initial) throw notFound('Grant', grantId);
    assertCanWithdraw(actor, initial, mode);
    const initialApi = await store.apis.findById(initial.api_id);
    if (!initialApi) throw notFound('API', initial.api_id);
    if (mode === 'review') assertCanReview(actor, initialApi);
    if (initial.status !== 'active') throw conflict('This grant is already revoked');

    // The claim, the ACL removal and its ordinary compensation hold the same
    // `proxy:<id>` lease an approval holds through its claim and ACL add
    // (issue #341). Without it a revocation that had claimed the grant but
    // not yet reached the gateway could be overtaken by a re-request and
    // approval of the same API: the approval added the group and committed
    // a new active grant, and the delayed removal then stripped it — a
    // portal showing access the gateway denies. Under one lease the two are
    // ordered: an approval that goes second adds the group back after this
    // removal, and one that went first holds a grant this claim never
    // touches. Lease-loss compensation exits this section before taking a
    // fresh proxy lease for MCP eligibility.
    const withdraw = async (): Promise<GrantRecord | (() => Promise<never>)> => {
      // Re-read under the lease: whatever held it may have revoked this
      // grant or moved the API, and the snapshot above is from before.
      const grant = await store.grants.findById(grantId);
      if (!grant) throw notFound('Grant', grantId);
      assertCanWithdraw(actor, grant, mode);
      const api = await store.apis.findById(grant.api_id);
      if (!api) throw notFound('API', grant.api_id);
      if (mode === 'review') assertCanReview(actor, api);
      if (api.ferrum_proxy_id !== initialApi.ferrum_proxy_id) {
        throw conflict(
          'The gateway proxy changed while this revocation was waiting; reload and retry',
        );
      }

      const grantee = await store.users.findById(grant.user_id);

      // Step 1 — claim the transition before anything reaches the gateway,
      // for the same reason an approval claims its decision first. The read
      // above is stale the instant it returns: a second click, god mode
      // racing the API owner, or the disable-account sweep can all be
      // revoking this same grant, and a blind write by id let every one of
      // them past the `status !== 'active'` guard. They each stripped the ACL
      // group and each wrote an `access.revoke` row, so the trail claimed
      // one access had been withdrawn several times over. The loser stops
      // here with a CONFLICT.
      const revokedAt = nowIso();
      let movedRequest: AccessRequestRecord | null = null;
      let cancelledToolRequest: AccessRequestRecord | null = null;
      let revokeJob: AccessGatewayJobRecord | null = null;
      const updated = await store.transaction(async (tx) => {
        // The body may be run again if the adapter retries it, so the only
        // things it writes outside the store start each attempt cleared:
        // a request moved by an attempt that rolled back was not moved.
        movedRequest = null;
        cancelledToolRequest = null;
        revokeJob = null;
        const result = await tx.grants.updateIfStatus(grant.id, 'active', {
          status: 'revoked',
          revoked_by: actor.id,
          revoked_at: revokedAt,
        });
        if (!result) return null;
        // Keep the originating request's status honest so the requester's
        // history reads "approved, then revoked" rather than staying
        // approved.
        movedRequest = await moveRequestToRevoked(tx, grant, actor.id, revokedAt, reason);
        cancelledToolRequest = await cancelPendingToolRequest(tx, grant, actor, revokedAt, ip);
        // The group removal this claim owes is recorded with it (issue #651).
        // Until the removal lands, the grant reads `revoked` while the group
        // may still open the door; with the job committed here, a process
        // that stops in between leaves the access gateway worker a row to
        // finish instead of working access nothing retries. This request owns
        // the row (`sending`) and settles it below.
        revokeJob = await tx.accessGatewayJobs.upsertClaimed(
          {
            kind: 'revoke',
            subject_id: grant.id,
            api_id: grant.api_id,
            user_id: grant.user_id,
            application_id: grant.application_id,
            requested_by: actor.id,
          },
          revokedAt,
        );
        // The revocation is recorded with the claim that makes it. Written
        // after the gateway step, a failed insert left the grant revoked and
        // unaudited behind a `500`, and a repeat found it already revoked
        // and recorded nothing. Should the gateway then refuse the removal,
        // `unwindRevocation` puts the grant back and records that too.
        await audit.forStore(tx).record(
          { id: actor.id, role: actor.role },
          AuditAction.ACCESS_REVOKE,
          { type: 'grant', id: grant.id },
          {
            api_id: api.id,
            api_slug: api.slug,
            user_id: grant.user_id,
            application_id: grant.application_id,
            acl_group: grant.acl_group,
            reason: reason ?? null,
            ...(mode === 'relinquish' ? { relinquished: true } : {}),
          },
          ip,
        );
        await recordWithRevoke?.(tx, result);
        return result;
      });
      if (!updated) throw await revocationConflict(grant.id);

      // Step 2 — the gateway, now that exactly one caller is entitled to
      // touch it. `unwindRevocation` puts the rows back if the group will
      // not come off: a revocation the gateway did not accept must not stand
      // as one.
      const job = revokeJob as AccessGatewayJobRecord | null;
      // Read inside the consumer key, just before the write: a revocation
      // that stalled until recovery took its job over — and possibly
      // finished it, and a new grant was made since — must not strip what is
      // there now. The worker's own removal checks the same.
      const ownership: { lost?: string | null } = {};
      try {
        if (grantee) {
          await setGroupMembership(grantee, api.id, false, grant.application_id, {
            guard: async () => {
              ownership.lost = job ? await revocationObsolete(job) : null;
              return ownership.lost === null;
            },
          });
        }
      } catch (error) {
        // A rollback that puts the grant back deletes the job with it; one
        // that leaves the grant `revoked` hands the job to the worker, which
        // keeps retrying the removal (issue #651).
        const resume = await unwindRevocation({
          actor,
          claim: updated,
          request: movedRequest,
          toolRequest: cancelledToolRequest,
          cause: error,
          ip,
          proxyId: initialApi.ferrum_proxy_id,
        });
        if (resume) {
          return async () => {
            await resume();
            await settleOwnedJob(job, false, error);
            throw error;
          };
        }
        await settleOwnedJob(job, false, error);
        throw error;
      }
      if (ownership.lost === 'superseded') {
        // The job's new owner finishes the removal; the revocation stands.
        deps.log?.(
          { grant_id: grant.id, user_id: grant.user_id },
          'A stalled revocation found its gateway step taken over by recovery; it wrote nothing',
        );
      } else {
        // The removal landed, or is no longer owed (a newer grant holds the group).
        await settleOwnedJob(job, true);
      }

      // Inside the lease, as an approval announces inside it: a revocation
      // and a quick re-approval of the same API are ordered by the lease,
      // and their notices have to be too, or "approved" could reach the
      // grantee before the "revoked" it followed. `announce` never throws.
      // A grantee giving up its own access is told by the response, not by a
      // notice and an email saying somebody revoked it.
      //
      // The notice names the API even when the revocation ends the grantee's
      // read access. `api` was read under this lease before the claim, while
      // the grantee still held the grant, so it carries nothing the grantee
      // could not read at that moment; nothing later reaches it.
      if (grantee && mode === 'review') {
        await announce(
          grantee,
          {
            type: 'access_revoked',
            title: `Access revoked: ${api.name}`,
            body: `${actor.display_name} revoked your access to ${api.name}.`,
            link: `/catalog/${api.slug}`,
          },
          {
            templateKey: 'access_revoked',
            vars: {
              api_name: api.name,
              api_slug: api.slug,
              revoked_by_name: actor.display_name,
              reason: reason ?? '',
            },
          },
        );
      }
      return updated;
    };

    const withdrawn = initialApi.ferrum_proxy_id
      ? await edge.serializePerKey(proxyLockKey(initialApi.ferrum_proxy_id), withdraw)
      : await withdraw();
    const updated = typeof withdrawn === 'function' ? await withdrawn() : withdrawn;

    const [decorated] = await decorateGrants([updated], actor);
    return decorated ?? updated;
  }

  /* ── Durable gateway jobs (issue #651) ─────────────────────────────────── */

  /** Whether `job` is still the current claim of its subject's row. */
  async function stillOwned(job: AccessGatewayJobRecord): Promise<boolean> {
    const current = await store.accessGatewayJobs.findBySubject(job.subject_id);
    return (
      current !== null &&
      current.id === job.id &&
      current.generation === job.generation &&
      current.status === 'sending'
    );
  }

  /** Delete a claim whose work is no longer owed, saying which outcome that is. */
  async function dropJob(
    job: AccessGatewayJobRecord,
    reason: string,
  ): Promise<AccessGatewayJobOutcome> {
    if (!(await store.accessGatewayJobs.deleteClaimed(job))) return 'superseded';
    deps.log?.(
      { job_id: job.id, kind: job.kind, subject_id: job.subject_id, reason },
      'Dropped an access gateway job that was no longer owed',
    );
    return 'obsolete';
  }

  /**
   * Why a revocation job's removal is no longer owed, or `null` while it is.
   * Read inside the consumer key, which every writer of the identity's groups
   * holds — an approval committing its grant, a rollback restoring one — so the
   * answer holds until the removal lands.
   */
  async function revocationObsolete(job: AccessGatewayJobRecord): Promise<string | null> {
    if (!(await stillOwned(job))) return 'superseded';
    const grant = await store.grants.findById(job.subject_id);
    if (grant?.status === 'active') return 'grant_active';
    const live = await store.grants.findActiveByApiAndUser(
      job.api_id,
      job.user_id,
      job.application_id,
    );
    return live ? 'regranted' : null;
  }

  /**
   * Finish a revocation whose gateway step never completed: take the grant's
   * REST and MCP groups off the identity's consumer, then delete the job with
   * an `access.revoke_complete` row. Idempotent — a group already gone, or a
   * consumer already gone, is a removal done.
   */
  async function recoverRevocation(job: AccessGatewayJobRecord): Promise<AccessGatewayJobOutcome> {
    const group = aclGroupForApi(job.api_id);
    const grantee = await store.users.findById(job.user_id);
    // An account that is gone took its consumers with it.
    if (!grantee) return dropJob(job, 'grantee_missing');
    const seen: { obsolete?: string | null } = {};
    const owed = async (): Promise<boolean> => {
      seen.obsolete = await revocationObsolete(job);
      return seen.obsolete === null;
    };
    const consumer = await store.consumers.findByUserAndNamespace(
      job.user_id,
      namespace,
      job.application_id,
    );
    if (consumer) {
      await provisioner.mutateAclGroups(
        consumer.ferrum_consumer_id,
        (groups) =>
          groups.filter((entry) => entry !== group && !isMcpGroupForApi(entry, job.api_id)),
        grantee.id,
        { absentIsDone: true, guard: owed },
      );
    } else {
      // No consumer, no group: nothing to remove, but still only ours to settle.
      await owed();
    }
    const obsolete = seen.obsolete ?? null;
    if (obsolete === 'superseded') return 'superseded';
    if (obsolete !== null) return dropJob(job, obsolete);

    const completed = await store.transaction(async (tx) => {
      if (!(await tx.accessGatewayJobs.deleteClaimed(job))) return false;
      await audit.forStore(tx).record(
        SYSTEM_ACTOR,
        AuditAction.ACCESS_REVOKE_COMPLETE,
        { type: 'grant', id: job.subject_id },
        {
          api_id: job.api_id,
          user_id: job.user_id,
          application_id: job.application_id,
          acl_group: group,
          revoked_by: job.requested_by,
          attempts: job.attempts,
          consumer_found: consumer !== null,
        },
        null,
      );
      return true;
    });
    if (!completed) return 'superseded';
    deps.log?.(
      { grant_id: job.subject_id, user_id: job.user_id, attempts: job.attempts },
      'Completed the gateway removal of an interrupted revocation',
    );
    return 'completed';
  }

  /**
   * Set the identity's groups for `api` to exactly what its active grant
   * covers: nothing at all without one; with one, the REST group and the MCP
   * groups of its **current** subset, exactly what an approval writes. A group
   * the grant covers but the consumer lacks — dropped by a stale whole-resource
   * write — is put back, but only while the account is active: a disabled
   * account's groups are the teardown's to remove, and nothing is added for it.
   * Groups of other APIs are never touched. The active grant and the account
   * are read inside the consumer key, so no approval, restore, disable or
   * re-enable can change the answer before the write lands. The consumer is
   * rewritten even when no group changes, which fences any approval still
   * holding the tag it read before this. Resolves to that grant and to the
   * groups taken off and put back.
   */
  async function reconcileGroups(
    requester: UserRecord,
    api: ApiRecord,
    applicationId: Uuid | null,
  ): Promise<{ live: GrantRecord | null; removed: string[]; restored: string[] }> {
    const rest = aclGroupForApi(api.id);
    const seen: {
      live: GrantRecord | null;
      active: boolean;
      removed: string[];
      restored: string[];
    } = { live: null, active: false, removed: [], restored: [] };
    const readLive = async (): Promise<boolean> => {
      seen.live = await store.grants.findActiveByApiAndUser(api.id, requester.id, applicationId);
      seen.active = (await store.users.findById(requester.id))?.status === 'active';
      return true;
    };
    const consumer = await store.consumers.findByUserAndNamespace(
      requester.id,
      namespace,
      applicationId,
    );
    if (!consumer) {
      await readLive();
      return { live: seen.live, removed: [], restored: [] };
    }
    await provisioner.mutateAclGroups(
      consumer.ferrum_consumer_id,
      (groups) => {
        const live = seen.live;
        // Same per-API rule as restore and repair: an API recorded under
        // another namespace puts nothing back on this namespace's consumer,
        // and its stale groups are taken off (issue #659).
        const canonical = live ? grantApprovalGroups(api, live, namespace) : [];
        const covered = new Set(canonical);
        const kept = groups.filter(
          (entry) => (entry !== rest && !isMcpGroupForApi(entry, api.id)) || covered.has(entry),
        );
        seen.removed = groups.filter((entry) => !kept.includes(entry));
        seen.restored = seen.active ? canonical.filter((entry) => !kept.includes(entry)) : [];
        return [...kept, ...seen.restored];
      },
      requester.id,
      // Always written, even when nothing changes: Edge stamps every row
      // `PUT`, which retires the consumer's tag, so a frozen approval that
      // read the consumer before this and passed its own guard has its late
      // `PUT` refused by `If-Match` instead of landing (issue #651).
      { absentIsDone: true, guard: readLive },
    );
    return { live: seen.live, removed: seen.removed, restored: seen.restored };
  }

  /**
   * Finish an approval whose grant never committed — the process stopped
   * between the claim and the grant, or the compensation could not undo
   * everything — by compensating it, never by completing it: the approver is
   * not here to answer for an admission check made minutes ago.
   *
   * Under the API's proxy lease, which every approval holds from its claim to
   * its grant, so a live approval is never compensated from under it. The API
   * row is re-read inside that lease, which publishing holds too: an agents
   * edit that enrolled an all-tools grantee in the MCP-all group before the
   * lease was taken must be seen, or the reconcile would strip the group it
   * just added. A proxy that changed meanwhile is retaken under its current
   * key. The identity's groups come back to what its active grant covers,
   * then a request still `approved` without the grant it promised goes back
   * to `pending` — or to `cancelled` for a tool request whose grant is gone,
   * or when another request now holds the identity's pending slot — with the
   * rollback row and the job's deletion, in one transaction.
   */
  async function recoverApproval(job: AccessGatewayJobRecord): Promise<AccessGatewayJobOutcome> {
    for (let attempt = 0; attempt < RECOVERY_PROXY_ATTEMPTS; attempt += 1) {
      const seen = await store.apis.findById(job.api_id);
      const proxyId = seen?.ferrum_proxy_id;
      // No proxy means no approval holds a lease on this API; the row read
      // here is the one reconciled against.
      if (!proxyId) return settleApproval(job, seen);
      const settled = await edge.serializePerKey(proxyLockKey(proxyId), async () => {
        const api = await store.apis.findById(job.api_id);
        if (api && api.ferrum_proxy_id !== proxyId) return null;
        return { outcome: await settleApproval(job, api) };
      });
      if (settled) return settled.outcome;
    }
    throw conflict('The gateway proxy kept changing while an approval was being compensated');
  }

  /** {@link recoverApproval}'s body, run on an API row read under its proxy lease. */
  async function settleApproval(
    job: AccessGatewayJobRecord,
    api: ApiRecord | null,
  ): Promise<AccessGatewayJobOutcome> {
    if (!(await stillOwned(job))) return 'superseded';
    const [request, requester] = await Promise.all([
      store.accessRequests.findById(job.subject_id),
      store.users.findById(job.user_id),
    ]);
    // The API, the request or the account is gone, and its proxy, request
    // rows or consumers went with it: there is nothing left to reconcile.
    if (!api) return dropJob(job, 'api_missing');
    if (!request) return dropJob(job, 'request_missing');
    if (!requester) return dropJob(job, 'requester_missing');

    const { live, removed, restored } = await reconcileGroups(requester, api, job.application_id);

    let settle: 'release' | 'cancel' | 'kept' | 'none' = 'none';
    if (request.status === 'approved') {
      if (request.grant_id == null) {
        if (live?.access_request_id === request.id) settle = 'kept';
        else settle = live ? 'cancel' : 'release';
      } else {
        const grant = live?.id === request.grant_id ? live : null;
        const added = request.approved_tools ?? [];
        const covers =
          grant !== null &&
          (grant.approved_tools === null ||
            added.every((id) => grant.approved_tools?.includes(id) === true));
        if (covers) settle = 'kept';
        else settle = grant ? 'release' : 'cancel';
      }
    }
    const details: Record<string, unknown> = {
      api_id: api.id,
      api_slug: api.slug,
      user_id: requester.id,
      application_id: job.application_id,
      recovered: true,
      attempts: job.attempts,
      approved_by: job.requested_by,
      acl_groups_removed: removed,
      ...(restored.length > 0 ? { acl_groups_restored: restored } : {}),
      ...(request.grant_id ? { grant_id: request.grant_id } : {}),
      ...(live ? { kept_for_grant_id: live.id } : {}),
    };
    const settled = await store.transaction(async (tx) => {
      if (!(await tx.accessGatewayJobs.deleteClaimed(job))) return null;
      // Re-decided per attempt: the body may be re-run.
      let outcome = settle;
      // The request cannot go back to `pending` once the identity has filed
      // another request for the API: that one holds the one pending slot,
      // and the unique index would refuse the release on every retry. It
      // could never be approved anyway, so it is cancelled instead.
      const occupied =
        outcome === 'release'
          ? await tx.accessRequests.findPendingByApiAndUser(
              request.api_id,
              request.user_id,
              request.application_id,
            )
          : null;
      if (occupied && occupied.id !== request.id) outcome = 'cancel';
      let moved: AccessRequestRecord | null = null;
      if (outcome === 'release') {
        moved = await tx.accessRequests.updateIfStatus(request.id, 'approved', {
          status: 'pending',
          decided_by: null,
          decided_at: null,
          decision_note: null,
          approved_tools: null,
        });
      } else if (outcome === 'cancel') {
        moved = await tx.accessRequests.updateIfStatus(request.id, 'approved', {
          status: 'cancelled',
          decided_by: null,
          decided_at: null,
          approved_tools: null,
          decision_note: occupied
            ? 'A newer request for this API is pending'
            : request.grant_id == null
              ? 'This identity already holds an active grant for this API'
              : INACTIVE_GRANT_NOTE,
        });
      }
      await audit.forStore(tx).record(
        SYSTEM_ACTOR,
        request.grant_id
          ? AuditAction.ACCESS_TOOLS_APPROVE_ROLLBACK
          : AuditAction.ACCESS_APPROVE_ROLLBACK,
        { type: 'access_request', id: request.id },
        {
          ...details,
          ...(outcome === 'release' ? { request_released: moved !== null } : {}),
          ...(outcome === 'cancel' ? { request_cancelled: moved !== null } : {}),
          ...(outcome === 'cancel' && occupied ? { pending_request_id: occupied.id } : {}),
          ...(outcome === 'kept' ? { request_kept: true } : {}),
        },
        null,
      );
      return { outcome };
    });
    if (!settled) return 'superseded';
    deps.log?.(
      { ...details, request_id: request.id, settle: settled.outcome },
      'Compensated an approval whose grant never committed',
    );
    return 'completed';
  }

  return {
    async request(
      user,
      apiId,
      justification,
      applicationId = null,
      ip = null,
      requestedTools = null,
    ): Promise<AccessRequest> {
      const trimmed = checkedJustification(justification);

      const api = await store.apis.findById(apiId);
      if (!api) throw notFound('API', apiId);
      // `private` is gated, and gated **first**. An account that cannot see the
      // API cannot ask for it, and every check below answers differently —
      // "retired", "does not accept requests" — so running any of them before
      // this one would turn a guessed id into an existence oracle. The rule is
      // the catalog's (`read-access.ts`): an authorized viewer, or an account
      // already holding a grant through any of its identities, may request
      // access like any other client (issue #288).
      //
      // `internal` is deliberately *not* gated. It means unlisted, not private:
      // a provider hands out the link and the recipient requests access through
      // the normal flow.
      if (
        api.visibility === 'private' &&
        !canViewApi(user, api, await resolveReadAccess(store, user, api))
      ) {
        throw notFound('API', apiId);
      }
      if (api.owner_user_id === user.id) {
        throw conflict('You already own this API');
      }
      if (api.status !== 'published') {
        throw conflict('This API is retired and is no longer accepting access requests');
      }
      if (!api.requestable) {
        throw conflict('This API does not accept access requests');
      }
      if (await store.grants.findActiveByApiAndUser(api.id, user.id, applicationId)) {
        throw conflict(
          applicationId === null
            ? 'You already have access to this API'
            : 'This application already has access to this API',
        );
      }

      const admit = async (): Promise<AccessRequestRecord> => {
        const fresh = await store.apis.findById(api.id);
        if (
          !fresh ||
          fresh.ferrum_proxy_id !== api.ferrum_proxy_id ||
          fresh.status !== 'published' ||
          !fresh.requestable
        ) {
          throw conflict('This API changed while the request was waiting; reload and retry');
        }
        if (
          fresh.visibility === 'private' &&
          !canViewApi(user, fresh, await resolveReadAccess(store, user, fresh))
        ) {
          throw notFound('API', apiId);
        }
        validateToolSubset(fresh, requestedTools);
        // Re-read under the application's key. The route resolved it before
        // this section was entered, and a delete that finished in between
        // left MongoDB — which has no foreign key — holding a pending request
        // for an application that no longer existed (issue #365). Refused
        // here, before the budget or the audit trail is touched.
        if (applicationId !== null) {
          await assertApplicationActive(store, applicationId, user.id);
        }

        const row = await spendBudget(user.id, () =>
          store.transaction(async (tx) => {
            await assertWithinBudget(tx, user.id);
            const pending = await tx.accessRequests.findPendingByApiAndUser(
              api.id,
              user.id,
              applicationId,
            );
            if (pending) {
              // A tool request outlives the grant it would extend only until
              // the identity asks for access again: it can never be approved,
              // and it holds the identity's one pending slot. Anything else
              // pending is a duplicate.
              const extended = pending.grant_id ? await tx.grants.findById(pending.grant_id) : null;
              const stale = pending.grant_id != null && extended?.status !== 'active';
              const closed = stale
                ? await tx.accessRequests.updateIfStatus(pending.id, 'pending', {
                    status: 'cancelled',
                    decided_by: user.id,
                    decided_at: nowIso(),
                    decision_note: INACTIVE_GRANT_NOTE,
                  })
                : null;
              if (!closed) throw conflict('You already have a pending request for this API');
              await audit.forStore(tx).record(
                { id: user.id, role: user.role },
                AuditAction.ACCESS_CANCEL,
                { type: 'access_request', id: pending.id },
                {
                  api_id: api.id,
                  grant_id: pending.grant_id ?? null,
                  reason: 'grant_inactive',
                },
                ip,
              );
            }
            const inserted = await tx.accessRequests.create({
              api_id: api.id,
              user_id: user.id,
              application_id: applicationId,
              justification: trimmed,
              requested_tools: requestedTools,
              status: 'pending',
            });
            // In the transaction: this row is the budget's charge, so it must
            // commit exactly when the request does (issue #363).
            await audit
              .forStore(tx)
              .record(
                { id: user.id, role: user.role },
                AuditAction.ACCESS_REQUEST,
                { type: 'access_request', id: inserted.id },
                { api_id: api.id, api_slug: api.slug, requested_tools: requestedTools },
                ip,
              );
            return inserted;
          }),
        );

        // Still inside the key, so a provider is never told about a request
        // for an identity whose deletion had already begun.
        await notifications
          .notify(
            api.owner_user_id,
            'access_request_created',
            `Access requested: ${api.name}`,
            `${user.display_name} requested access to ${api.name}.`,
            // The provider's review inbox is a tab on the API's own page; there
            // is no `/provider/*` route in the SPA and the old link 404'd.
            `/apis/${api.id}`,
          )
          .catch(() => undefined);
        return row;
      };

      // An application-scoped request holds the identity's provisioning name
      // key — the one `ApplicationsService.remove` holds for the whole of a
      // deletion — from the re-read above until the request has committed.
      // Whichever goes second sees the other's work: a delete that follows
      // cascades the request away, and a request that follows finds no
      // application. The budget key is taken inside it, never the reverse.
      // The account's own identity cannot be deleted, so it needs no key.
      const submit = (): Promise<AccessRequestRecord> =>
        applicationId === null
          ? admit()
          : edge.serializePerKey(
              canonicalConsumerLockKey(namespace, consumerUsernameForApplication(applicationId)),
              admit,
            );
      const created = api.ferrum_proxy_id
        ? await edge.serializePerKey(proxyLockKey(api.ferrum_proxy_id), submit)
        : await submit();

      const [decorated] = await decorateRequests([created], user);
      return decorated ?? created;
    },

    async requestTools(
      user,
      grantId,
      justification,
      requestedTools,
      ip = null,
    ): Promise<AccessRequest> {
      const trimmed = checkedJustification(justification);
      const initial = await store.grants.findById(grantId);
      // Only the grantee's own account may ask, for any of its identities. To
      // anybody else the grant is absent, as it is in their grant listings.
      if (!initial || initial.user_id !== user.id) throw notFound('Grant', grantId);
      const api = await store.apis.findById(initial.api_id);
      if (!api) throw notFound('Grant', grantId);
      if (api.owner_user_id === user.id) {
        throw conflict('You already own this API');
      }
      if (initial.status !== 'active') throw inactiveGrant();
      if (api.status !== 'published') {
        throw conflict('This API is retired and is no longer accepting access requests');
      }
      if (!api.requestable) throw conflict('This API does not accept access requests');
      if (initial.approved_tools == null) {
        throw conflict('This grant already covers every published tool');
      }
      if (requestedTools.length === 0) {
        throw validationFailed('Request at least one tool the grant does not cover yet');
      }

      // The same admission as `request`, re-read under the same keys: the
      // proxy lease publishing holds while it retires or redefines tools, then
      // the application's provisioning key, then the budget key.
      const admit = async (): Promise<AccessRequestRecord> => {
        const fresh = await store.apis.findById(api.id);
        if (
          !fresh ||
          fresh.ferrum_proxy_id !== api.ferrum_proxy_id ||
          fresh.status !== 'published' ||
          !fresh.requestable
        ) {
          throw conflict('This API changed while the request was waiting; reload and retry');
        }
        if (
          fresh.visibility === 'private' &&
          !canViewApi(user, fresh, await resolveReadAccess(store, user, fresh))
        ) {
          throw notFound('Grant', grantId);
        }
        if (!fresh.agents) throw conflict('This API does not expose agent tools');
        validateToolSubset(fresh, requestedTools);
        const grant = await store.grants.findById(grantId);
        if (!grant || grant.status !== 'active' || grant.user_id !== user.id) {
          throw inactiveGrant();
        }
        const covered = grant.approved_tools;
        if (covered == null) throw conflict('This grant already covers every published tool');
        if (requestedTools.some((id) => covered.includes(id))) {
          throw validationFailed('Request only tools the grant does not cover yet');
        }
        if (grant.application_id !== null) {
          await assertApplicationActive(store, grant.application_id, user.id);
        }

        const row = await spendBudget(user.id, () =>
          store.transaction(async (tx) => {
            await assertWithinBudget(tx, user.id);
            if ((await tx.grants.findById(grantId))?.status !== 'active') throw inactiveGrant();
            if (
              await tx.accessRequests.findPendingByApiAndUser(api.id, user.id, grant.application_id)
            ) {
              throw conflict('You already have a pending request for this API');
            }
            const inserted = await tx.accessRequests.create({
              api_id: api.id,
              user_id: user.id,
              application_id: grant.application_id,
              justification: trimmed,
              requested_tools: requestedTools,
              grant_id: grantId,
              status: 'pending',
            });
            // The budget's charge, like `access.request`: it commits exactly
            // when the request does.
            await audit.forStore(tx).record(
              { id: user.id, role: user.role },
              AuditAction.ACCESS_TOOLS_REQUEST,
              { type: 'access_request', id: inserted.id },
              {
                api_id: api.id,
                api_slug: api.slug,
                grant_id: grantId,
                application_id: grant.application_id,
                requested_tools: requestedTools,
              },
              ip,
            );
            return inserted;
          }),
        );

        await notifications
          .notify(
            api.owner_user_id,
            'access_request_created',
            `Agent tools requested: ${api.name}`,
            `${user.display_name} requested more agent tools on an existing grant for ` +
              `${api.name}.`,
            `/apis/${api.id}`,
          )
          .catch(() => undefined);
        return row;
      };

      const submit = (): Promise<AccessRequestRecord> =>
        initial.application_id === null
          ? admit()
          : edge.serializePerKey(
              canonicalConsumerLockKey(
                namespace,
                consumerUsernameForApplication(initial.application_id),
              ),
              admit,
            );
      const created = api.ferrum_proxy_id
        ? await edge.serializePerKey(proxyLockKey(api.ferrum_proxy_id), submit)
        : await submit();

      const [decorated] = await decorateRequests([created], user);
      return decorated ?? created;
    },

    async cancel(user, requestId, ip = null): Promise<AccessRequest> {
      const { request } = await loadRequest(requestId);
      if (request.user_id !== user.id) {
        throw forbidden('Only the requester can cancel this request');
      }
      if (request.status !== 'pending') {
        throw conflict(`This request is already ${request.status}`);
      }

      // Compare-and-set: an approval may have decided this request between the
      // read above and here, and it will already have provisioned the gateway.
      // The loser records nothing; the winner records the cancellation in the
      // same transaction.
      const decidedAt = nowIso();
      const updated = await store.transaction(async (tx) => {
        const moved = await tx.accessRequests.updateIfStatus(request.id, 'pending', {
          status: 'cancelled',
          decided_by: user.id,
          decided_at: decidedAt,
        });
        if (!moved) return null;
        await audit
          .forStore(tx)
          .record(
            { id: user.id, role: user.role },
            AuditAction.ACCESS_CANCEL,
            { type: 'access_request', id: request.id },
            { api_id: request.api_id },
            ip,
          );
        return moved;
      });
      if (!updated) throw await decisionConflict(request.id);

      const [decorated] = await decorateRequests([updated], user);
      return decorated ?? updated;
    },

    async approve(actor, requestId, note = null, ip = null, approvedTools) {
      const initial = await loadRequest(requestId);
      assertCanReview(actor, initial.api);
      // Publishing holds the same proxy lease through catalog policy changes.
      // Reload admission inside it and retain it through grant/ACL commit (or
      // compensation), so retirement cannot finish before a new grant lands.
      const decide = async () => {
        const { request, api, requester } = await loadRequest(requestId);
        assertCanReview(actor, api);
        if (api.ferrum_proxy_id !== initial.api.ferrum_proxy_id) {
          throw conflict('The gateway proxy changed while approval was waiting; reload and retry');
        }
        if (api.status !== 'published') {
          throw conflict('This API is retired and is no longer accepting access approvals');
        }
        if (!api.requestable) {
          throw conflict('This API does not accept access approvals');
        }
        // An API still recorded under a namespace the portal has left has no
        // proxy here: its group would open nothing, and restore, repair and
        // recovery would take it off again (issue #659). Nothing moves an API
        // row to another namespace, so the remedy is publishing it again
        // under this one, as a new API.
        if (api.namespace !== namespace) {
          throw conflict(
            "This API is recorded under another gateway namespace, so access to it cannot be approved here; publish it again under this portal's namespace",
            { api_id: api.id, namespace: api.namespace },
          );
        }
        if (request.status !== 'pending') {
          throw conflict(`This request is already ${request.status}`);
        }
        // A request filed for an application while it was active is still
        // pending after the application is disabled, and "disabled acquires no
        // new access" has to hold here too — a check at request time alone
        // does not cover it. Checked inside the lease, before the decision is
        // claimed, so the request is left pending for when it is re-enabled.
        // A missing or foreign application is `NOT_FOUND`, as in the
        // in-transaction re-check below, and refused before any gateway write
        // rather than undone after one (issue #661).
        if (request.application_id !== null) {
          const application = await store.applications.findById(request.application_id);
          if (!application || application.owner_user_id !== requester.id) {
            throw notFound('Application', request.application_id);
          }
          if (application.status !== 'active') {
            throw conflict('The application this request is for is disabled', {
              application_id: request.application_id,
            });
          }
        }
        // A tool request extends the grant it names instead of creating one.
        if (request.grant_id != null) {
          return approveTools(actor, request, api, requester, note, ip, approvedTools);
        }
        // Scoped to the requesting identity: an account holding an
        // account-scoped grant may still request one for an application of
        // theirs, and two applications of one owner are independent.
        if (
          await store.grants.findActiveByApiAndUser(api.id, requester.id, request.application_id)
        ) {
          throw conflict('This identity already has an active grant for this API');
        }

        const tools =
          approvedTools === undefined ? (request.requested_tools ?? null) : approvedTools;
        validateToolSubset(api, tools);
        if (
          request.requested_tools != null &&
          (tools === null || tools.some((id) => !request.requested_tools?.includes(id)))
        ) {
          throw validationFailed('Approval cannot broaden the requested tool subset');
        }

        // Step 1 — claim the decision before anything reaches the gateway. A
        // cancellation or a denial racing this approval either loses here, or
        // wins and leaves this call with a CONFLICT and no gateway side effect
        // to explain away.
        //
        // The claim commits with the durable job its gateway work owes
        // (issue #651), so a process that stops before the grant lands
        // leaves the worker a row to finish rather than an `approved`
        // request with no grant, and possibly a group no grant stands behind.
        const { updated, job } = await claimApproval(actor, request, requester, {
          approved_tools: tools,
          decided_at: nowIso(),
          decision_note: note ?? null,
        });

        // Steps 2 and 3 — see the module docblock for why the gateway goes
        // first, and `unwindApproval` for what happens when the grant does not
        // follow it.
        const group = aclGroupForApi(api.id);
        let addedGroup: string | null = group;
        let groupPossiblyApplied = true;
        const committed: { grant?: GrantRecord } = {};
        const ownership: { superseded?: boolean; regranted?: boolean } = {};
        try {
          try {
            // A rejected write may still have landed. Register compensation
            // before attempting it, even if the gateway never acknowledges it.
            //
            // The grant row is written *inside* the consumer key, straight
            // after the group lands (issue #341). Released in between, an
            // application delete — which removes the consumer and cascades
            // the rows under this key — could run first, and the grant then
            // landed for an application that no longer exists: the SQL
            // foreign key refuses it, but MongoDB has none. A re-enable, which
            // rebuilds the groups from active grants under the same key, is
            // likewise ordered wholly before or after the pair.
            await setGroupMembership(
              requester,
              api.id,
              true,
              request.application_id,
              {
                // Inside the consumer key, before the write: an approval that
                // stalled until recovery took its job over writes nothing, and
                // neither does one whose identity another request's grant now
                // holds — its whole-resource write would replace that grant's
                // groups with this approval's subset.
                guard: async () => {
                  ownership.superseded = !(await stillOwned(job));
                  if (ownership.superseded) return false;
                  const holder = await store.grants.findActiveByApiAndUser(
                    api.id,
                    requester.id,
                    request.application_id,
                  );
                  ownership.regranted = holder !== null && holder.access_request_id !== request.id;
                  return !ownership.regranted;
                },
                afterWrite: async () => {
                  groupPossiblyApplied = false;
                  committed.grant = await store.transaction(async (tx) => {
                    // Re-read under the key the delete holds: an application
                    // gone or disabled since the admission check above gets no
                    // grant, and the catch below takes the group back off.
                    if (request.application_id !== null) {
                      const application = await tx.applications.findById(request.application_id);
                      if (!application || application.owner_user_id !== requester.id) {
                        throw notFound('Application', request.application_id);
                      }
                      if (application.status !== 'active') {
                        throw conflict('The application this request is for is disabled', {
                          application_id: request.application_id,
                        });
                      }
                    }
                    const created = await tx.grants.create({
                      api_id: api.id,
                      application_id: request.application_id,
                      user_id: requester.id,
                      access_request_id: request.id,
                      acl_group: group,
                      approved_tools: tools,
                      status: 'active',
                      granted_by: actor.id,
                    });
                    // The grant and its audit row commit together. Recorded
                    // after the commit, a failed insert left working access
                    // granted and unaudited behind a `500`; now it rolls the
                    // grant back and the catch below takes the group back off
                    // and returns the request to pending for a retry.
                    await audit.forStore(tx).record(
                      { id: actor.id, role: actor.role },
                      AuditAction.ACCESS_APPROVE,
                      { type: 'access_request', id: request.id },
                      {
                        api_id: api.id,
                        api_slug: api.slug,
                        user_id: requester.id,
                        grant_id: created.id,
                        acl_group: created.acl_group,
                        requested_tools: request.requested_tools ?? null,
                        approved_tools: tools,
                      },
                      ip,
                    );
                    // The grant is what the job was waiting for — and it
                    // commits only while this request still owns the job.
                    if (!(await tx.accessGatewayJobs.deleteClaimed(job))) {
                      throw supersededApproval();
                    }
                    return created;
                  });
                },
              },
              tools,
            );
            if (ownership.superseded) throw supersededApproval();
            if (ownership.regranted) {
              throw conflict('This identity already has an active grant for this API');
            }
          } catch (error) {
            // The provisioner's active-user guard, its ACL group cap (issue
            // #729) and a consumer lease it could not get (issue #823) all
            // refuse before the ACL write.
            if (refusedBeforeWrite(error)) {
              addedGroup = null;
              groupPossiblyApplied = false;
            }
            throw error;
          }
        } catch (error) {
          // Refused before its write: the job's new owner compensates it.
          if (ownership.superseded) throw error;
          // Refused before its write because another request's grant holds the
          // identity: the worker settles this request against that grant.
          if (ownership.regranted) {
            await settleOwnedJob(job, false, error);
            throw error;
          }
          const settled = await unwindApproval({
            actor,
            api,
            requester,
            requestId: request.id,
            groupAdded: addedGroup,
            groupPossiblyApplied,
            applicationId: request.application_id,
            job,
            cause: error,
            ip,
          });
          await settleOwnedJob(job, settled, error);
          throw error;
        }
        const grant = committed.grant;
        if (!grant) throw new NexusError('INTERNAL', 'The approval recorded no grant');

        await announce(
          requester,
          {
            type: 'access_request_approved',
            title: `Access approved: ${api.name}`,
            body: `${actor.display_name} approved your request for ${api.name}.`,
            link: `/catalog/${api.slug}`,
          },
          {
            templateKey: 'access_approved',
            vars: {
              api_name: api.name,
              api_slug: api.slug,
              api_url: catalogUrl(api.slug),
              decided_by_name: actor.display_name,
              decision_note: note ?? '',
            },
          },
        );

        const [decoratedRequest] = await decorateRequests([updated], actor);
        const [decoratedGrant] = await decorateGrants([grant], actor);
        return {
          access_request: decoratedRequest ?? updated,
          grant: decoratedGrant ?? grant,
        };
      };
      return initial.api.ferrum_proxy_id
        ? edge.serializePerKey(proxyLockKey(initial.api.ferrum_proxy_id), decide)
        : decide();
    },

    async deny(actor, requestId, note = null, ip = null): Promise<AccessRequest> {
      const { request, api, requester } = await loadRequest(requestId);
      assertCanReview(actor, api);
      if (request.status !== 'pending') {
        throw conflict(`This request is already ${request.status}`);
      }

      // Compare-and-set, for the same reason `cancel` uses one: the requester
      // may have withdrawn the request since it was read. The decision and its
      // audit row commit together.
      const decidedAt = nowIso();
      const updated = await store.transaction(async (tx) => {
        const moved = await tx.accessRequests.updateIfStatus(request.id, 'pending', {
          status: 'denied',
          decided_by: actor.id,
          decided_at: decidedAt,
          decision_note: note ?? null,
        });
        if (!moved) return null;
        await audit.forStore(tx).record(
          { id: actor.id, role: actor.role },
          AuditAction.ACCESS_DENY,
          { type: 'access_request', id: request.id },
          {
            api_id: api.id,
            api_slug: api.slug,
            user_id: requester.id,
            has_note: note !== null,
            ...(request.grant_id ? { grant_id: request.grant_id } : {}),
          },
          ip,
        );
        return moved;
      });
      if (!updated) throw await decisionConflict(request.id);

      // A declined tool request leaves its grant exactly as it was.
      const tools = request.grant_id != null;
      // A pending request outlives a withdrawn viewer authorization, a revoked
      // grant and a switch to `private`, and denying it changes nothing about
      // the requester's standing. So the notice names the API only if the
      // requester may read it now; one who may not is told which request was
      // declined, and nothing of the API's current name, slug or catalog page.
      // The decision has committed, so a failed read falls back to that
      // generic notice rather than failing the response.
      const named = await canReadApiSummary(store, requester, api).catch(() => false);
      const apiLabel = named ? api.name : unreadableApiLabel(request.id);
      const heading = tools ? 'Agent tools declined' : 'Access declined';
      await announce(
        requester,
        {
          type: 'access_request_denied',
          title: named ? `${heading}: ${api.name}` : heading,
          body: tools
            ? `${actor.display_name} declined your request for more agent tools on ${apiLabel}. ` +
              'Your existing access is unchanged.'
            : `${actor.display_name} declined your request for ${apiLabel}.`,
          link: named ? `/catalog/${api.slug}` : '/',
        },
        {
          templateKey: 'access_denied',
          vars: {
            api_name: apiLabel,
            api_slug: named ? api.slug : '',
            decided_by_name: actor.display_name,
            decision_note: note ?? '',
          },
        },
      );

      const [decorated] = await decorateRequests([updated], actor);
      return decorated ?? updated;
    },

    async revoke(actor, grantId, reason = null, ip = null, recordWithRevoke): Promise<Grant> {
      return withdrawGrant(actor, grantId, reason, ip, { mode: 'review', recordWithRevoke });
    },

    async relinquish(user, grantId, ip = null): Promise<Grant> {
      return withdrawGrant(user, grantId, null, ip, { mode: 'relinquish' });
    },

    async revokeAllForUser(actor, userId, reason, ip = null): Promise<BulkRevocationResult> {
      const grants = await store.grants.listActiveByUser(userId);
      let revoked = 0;
      const failed: BulkRevocationFailure[] = [];
      const fail = (
        grant: GrantRecord,
        stage: BulkRevocationFailure['stage'],
        error: unknown,
      ): string => {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({
          grant_id: grant.id,
          api_id: grant.api_id,
          application_id: grant.application_id,
          stage,
          error: message,
        });
        deps.log?.(
          { grant_id: grant.id, stage, error: message },
          'Could not revoke a grant during a bulk revocation',
        );
        return message;
      };
      // The grantee is the same account for every grant: read it once it is
      // first needed, and again only after a read that failed or found nothing.
      let grantee: UserRecord | null | undefined;

      for (const grant of grants) {
        // Bypasses the ownership check on purpose: this is only reachable from
        // god mode, which has already proven super_admin.
        //
        // Claim each grant before touching the gateway, exactly as `revoke`
        // does — `listActiveByUser` above is a snapshot, and a targeted
        // revocation or a second disable may have taken any row in it since —
        // and move its originating request to `revoked` in the same
        // transaction, so the requester's history reads "approved, then
        // revoked" whichever path withdrew it (issue #341).
        //
        // A loser here *skips* rather than raising: unlike `revoke`, which
        // answers one caller about one grant, this is a sweep, and the grant
        // it lost is revoked either way. Aborting the loop over somebody
        // else's success would leave the rest of the account's access up.
        // It is not counted, because this call did not revoke it.
        //
        // The `access.revoke` row commits with the claim, as a targeted
        // revocation's does: a grant whose row cannot be written is not
        // claimed, and stays active for a repeat of the sweep. What the
        // gateway then did with it is reported in `failed`, which god mode's
        // completion row carries grant by grant.
        const revokedAt = nowIso();
        let claimed: GrantRecord | null;
        try {
          claimed = await store.transaction(async (tx) => {
            const result = await tx.grants.updateIfStatus(grant.id, 'active', {
              status: 'revoked',
              revoked_by: actor.id,
              revoked_at: revokedAt,
            });
            if (!result) return null;
            await moveRequestToRevoked(tx, grant, actor.id, revokedAt, reason);
            await cancelPendingToolRequest(tx, grant, actor, revokedAt, ip);
            await audit.forStore(tx).record(
              { id: actor.id, role: actor.role },
              AuditAction.ACCESS_REVOKE,
              { type: 'grant', id: grant.id },
              {
                api_id: grant.api_id,
                user_id: userId,
                application_id: grant.application_id,
                acl_group: grant.acl_group,
                reason,
                bulk: true,
              },
              ip,
            );
            return result;
          });
        } catch (error) {
          // Nothing moved: the grant is still active, and a repeat of the
          // sweep picks it up.
          fail(grant, 'claim', error);
          continue;
        }
        if (!claimed) continue;

        // The gateway. Unlike `revoke`, a failure here is **not** unwound:
        // this sweep withdraws access a super admin asked to remove, and
        // putting the grant back to `active` meant a later re-enable replayed
        // its group onto the consumer — restoring exactly that access. The
        // portal row stays `revoked` (fail closed), the failure is reported to
        // the caller, and the account's gateway teardown — which runs after
        // this sweep and strips every group off every identity the account
        // holds — is what takes the group off. Should that fail too and the
        // account be re-enabled before its retry, the re-enable rebuilds the
        // approval groups from active grants only, so the group goes then.
        // Also why the sweep takes no proxy lease: the account is already
        // disabled, and an approval's active-owner check inside the consumer
        // key refuses to add a group back for it.
        //
        // What to take off is read first, and a store failure there is
        // reported as one (`lookup`), not as a gateway failure.
        let cause: string | null = null;
        let consumerId: string | null = null;
        try {
          const api = await store.apis.findById(grant.api_id);
          grantee ??= await store.users.findById(userId);
          if (api && grantee) {
            const consumer = await store.consumers.findByUserAndNamespace(
              userId,
              namespace,
              grant.application_id,
            );
            // No consumer, no group: the identity never reached the gateway.
            consumerId = consumer?.ferrum_consumer_id ?? null;
          }
        } catch (error) {
          cause = fail(grant, 'lookup', error);
        }
        if (consumerId !== null) {
          const group = aclGroupForApi(grant.api_id);
          try {
            // A consumer already gone from the gateway took its groups with
            // it: the access is gone, which is all this removal is for.
            await provisioner.mutateAclGroups(
              consumerId,
              (groups) =>
                groups.filter((entry) => entry !== group && !isMcpGroupForApi(entry, grant.api_id)),
              userId,
              { absentIsDone: true },
            );
          } catch (error) {
            cause = fail(grant, 'gateway', error);
          }
        }

        if (cause === null) revoked += 1;
      }
      return { revoked, failed };
    },

    async recoverGatewayJob(job): Promise<AccessGatewayJobOutcome> {
      return job.kind === 'revoke' ? recoverRevocation(job) : recoverApproval(job);
    },

    async listRequests(actor, filter = {}, options): Promise<Paginated<AccessRequest>> {
      const base: AccessRequestFilter = {
        ...(filter.api_id !== undefined ? { api_id: filter.api_id } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
      };

      if (filter.mine || !roleAtLeast(actor.role, 'provider')) {
        const page = await store.accessRequests.list({ ...base, user_id: actor.id }, options);
        return { items: await decorateRequests(page.items, actor), total: page.total };
      }
      if (roleAtLeast(actor.role, 'admin')) {
        const page = await store.accessRequests.list(base, options);
        return { items: await decorateRequests(page.items, actor), total: page.total };
      }

      // A provider's inbox is scoped to the APIs they own.
      const owned = await store.apis.listIdsByOwner(actor.id);
      if (owned.length === 0) return { items: [], total: 0 };
      if (base.api_id !== undefined && !owned.includes(base.api_id)) {
        throw forbidden('You do not own that API');
      }
      const page = await store.accessRequests.list(
        { ...base, ...(base.api_id === undefined ? { api_ids: owned } : {}) },
        options,
      );
      return { items: await decorateRequests(page.items, actor), total: page.total };
    },

    async listGrants(actor, filter = {}, options): Promise<Paginated<Grant>> {
      const base: GrantFilter = {
        ...(filter.api_id !== undefined ? { api_id: filter.api_id } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
      };

      if (filter.mine || !roleAtLeast(actor.role, 'provider')) {
        return grantPage({ ...base, user_id: actor.id }, actor, options);
      }
      if (roleAtLeast(actor.role, 'admin')) {
        return grantPage(
          { ...base, ...(filter.user_id !== undefined ? { user_id: filter.user_id } : {}) },
          actor,
          options,
        );
      }

      const owned = await store.apis.listIdsByOwner(actor.id);
      if (owned.length === 0) return { items: [], total: 0 };
      if (base.api_id !== undefined && !owned.includes(base.api_id)) {
        throw forbidden('You do not own that API');
      }
      return grantPage(
        {
          ...base,
          ...(base.api_id === undefined ? { api_ids: owned } : {}),
          ...(filter.user_id !== undefined ? { user_id: filter.user_id } : {}),
        },
        actor,
        options,
      );
    },
  };
}
