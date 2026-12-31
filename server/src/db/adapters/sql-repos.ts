/**
 * The {@link NexusStore} repositories, implemented once for both
 * asynchronous SQL adapters.
 *
 * PostgreSQL and MySQL differ in placeholder syntax, identifier quoting and a
 * handful of constructs; all of that is absorbed by
 * {@link ./sql-common.js sql-common.ts}, so everything below is written against
 * a single {@link SqlExecutor} and a single SQL text. `postgres/index.ts` and
 * `mysql/index.ts` supply the executor (a pool, or a checked-out transaction
 * connection) and the lifecycle; they add no query logic of their own.
 *
 * Semantics are matched method for method against `adapters/sqlite/index.ts`,
 * which is the reference implementation: same ordering, same
 * `{ items, total }` envelopes, same `null`-on-miss, same `CONFLICT` mapping,
 * same adapter-managed `updated_at`.
 *
 * Note the deliberate deviation from the original "one repo file for all three
 * SQL adapters" sketch: the sqlite adapter is synchronous under the hood
 * (better-sqlite3), so it cannot share these `Promise`-returning bodies without
 * either wrapping every statement or making the reference adapter async. It
 * stays as it is; this file serves the two async drivers.
 */

import type {
  AccessRequestStatus,
  ApiPluginTrigger,
  ApiSpecSummary,
  ApiStatus,
  ApiTimeouts,
  ApiGatewayState,
  ApplicationStatus,
  ApiVisibility,
  AuthPluginType,
  CorsConfig,
  CredentialStatus,
  CredentialType,
  DbDriver,
  EmailOutboxStatus,
  EmailTemplateKey,
  GatewayTeardownJobStatus,
  GrantStatus,
  HttpMethod,
  IsoTimestamp,
  NotificationType,
  RateLimitConfig,
  Role,
  SpecChangeReport,
  SpecEnforcementLevel,
  SpecRevisionKind,
  UserStatus,
  Uuid,
} from '@ferrum-nexus/shared';
import {
  DEFAULT_SPEC_ENFORCEMENT,
  emptySpecChangeReport,
  isReleasedEmail,
  isSpecEnforcementLevel,
} from '@ferrum-nexus/shared';

import { newId, nowIso } from '../../lib/ids.js';
import { fenceTransactionBody } from '../../lib/lease-fence.js';
import type {
  AccessRequestFilter,
  AccessRequestRecord,
  AccessRequestRepo,
  ApiFilter,
  ApiPluginRecord,
  ApiViewerRecord,
  ApiViewerRepo,
  ApplicationFilter,
  ApplicationRecord,
  ApplicationRepo,
  ApiGatewayPluginRecord,
  ApiGatewayPluginRepo,
  ApiGatewayPluginRole,
  ApiPluginRepo,
  ApiRecord,
  ApiRepo,
  ApiSpecChangeRecord,
  ApiSpecChangeRepo,
  ApiSpecRecord,
  ApiSpecRepo,
  ApiViewerFilter,
  AuditLogFilter,
  AuditLogRecord,
  AuditLogRepo,
  ConsumerRecord,
  ConsumerRepo,
  CreateInput,
  CredentialFilter,
  CredentialRecord,
  CredentialRepo,
  AccountRecoveryJobRecord,
  AccountRecoveryJobRepo,
  AccessGatewayJobRecord,
  AccessGatewayJobRepo,
  EmailOutboxRecord,
  EmailOutboxRepo,
  EmailProofMethod,
  EmailProofRecord,
  EmailProofRepo,
  PasswordLockRecord,
  PasswordLockRepo,
  EmailTemplateRecord,
  EmailTemplateRepo,
  GatewayIdentityRecord,
  GatewayIdentityRepo,
  GatewayTeardownJobRecord,
  GatewayTeardownJobRepo,
  GrantFilter,
  GrantRecord,
  GrantRepo,
  LeaseRepo,
  MessageCursor,
  MessageRecord,
  MessageRepo,
  NexusStore,
  NotificationPreferenceRepo,
  NotificationPreferencesRecord,
  NotificationRecord,
  NotificationRepo,
  OrganizationRecord,
  OrganizationRepo,
  SessionRecord,
  SessionRepo,
  SettingRecord,
  SettingRepo,
  StoreHealth,
  ThreadRecord,
  ThreadRepo,
  TransactionOptions,
  UpdateInput,
  UserFilter,
  UserIdentityRecord,
  UserIdentityRepo,
  UserRecord,
  UserRepo,
  VerificationTokenPurpose,
  VerificationTokenRecord,
  VerificationTokenRepo,
} from '../store.js';
import {
  API_GATEWAY_PLUGIN_ROLES,
  assertAuditDetailsKey,
  assertLeaseKeyLength,
  OUTBOX_PRIORITY,
  SPEC_HISTORY_PRUNE_BATCH,
} from '../store.js';
import {
  bool,
  encodeBool,
  encodeJson,
  execute,
  FOR_UPDATE_SKIP_LOCKED,
  insertParts,
  int,
  json,
  mapSqlConflict,
  NexusError,
  page,
  queryAll,
  queryCount,
  queryOne,
  setParts,
  SqlWhereBuilder,
  text,
  textOrNull,
  upsertSql,
  type Row,
  type SqlDialect,
  type SqlExecutor,
  type SqlParam,
  type SqlTransactionRunner,
  type WhereClause,
} from './sql-common.js';
import { insertBatches } from './insert-batches.js';
import type { SchemaOptions } from '../migrate.js';
import { joinedAccountRow, SESSION_WITH_USER_SQL } from './session-account.js';
import { runWithTransactionRetry } from './transaction-retry.js';

/* ── Row mappers ────────────────────────────────────────────────────────── */

function mapUser(row: Row): UserRecord {
  return {
    id: text(row.id),
    email: text(row.email),
    password_hash: text(row.password_hash),
    display_name: text(row.display_name),
    role: text(row.role) as Role,
    org_id: textOrNull(row.org_id),
    company: textOrNull(row.company),
    phone: textOrNull(row.phone),
    status: text(row.status) as UserStatus,
    email_verified: bool(row.email_verified),
    last_login_at: textOrNull(row.last_login_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

/** Encoded `SET` columns of a user patch, shared by `update` and `updateIfMatches`. */
function userUpdateColumns(patch: UpdateInput<UserRecord>): Record<string, SqlParam | undefined> {
  return {
    email: patch.email === undefined ? undefined : patch.email.trim().toLowerCase(),
    password_hash: patch.password_hash,
    display_name: patch.display_name,
    role: patch.role,
    org_id: patch.org_id === undefined ? undefined : patch.org_id,
    company: patch.company === undefined ? undefined : patch.company,
    phone: patch.phone === undefined ? undefined : patch.phone,
    status: patch.status,
    email_verified:
      patch.email_verified === undefined ? undefined : encodeBool(patch.email_verified),
    last_login_at: patch.last_login_at === undefined ? undefined : patch.last_login_at,
  };
}

/** Encoded `SET` columns of an access-request patch for `updateIfStatus`. */
function accessRequestUpdateColumns(
  patch: UpdateInput<AccessRequestRecord>,
): Record<string, SqlParam | undefined> {
  return {
    justification: patch.justification,
    requested_tools_json:
      patch.requested_tools === undefined ? undefined : encodeJson(patch.requested_tools),
    approved_tools_json:
      patch.approved_tools === undefined ? undefined : encodeJson(patch.approved_tools),
    status: patch.status,
    decided_by: patch.decided_by,
    decided_at: patch.decided_at,
    decision_note: patch.decision_note,
  };
}

/** Encoded `SET` columns of a grant patch, shared by both updates. */
function grantUpdateColumns(patch: UpdateInput<GrantRecord>): Record<string, SqlParam | undefined> {
  return {
    status: patch.status,
    acl_group: patch.acl_group,
    approved_tools_json:
      patch.approved_tools === undefined ? undefined : encodeJson(patch.approved_tools),
    access_request_id: patch.access_request_id,
    revoked_by: patch.revoked_by,
    revoked_at: patch.revoked_at,
  };
}

function mapOrganization(row: Row): OrganizationRecord {
  return {
    id: text(row.id),
    name: text(row.name),
    description: textOrNull(row.description),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapUserIdentity(row: Row): UserIdentityRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    provider_id: text(row.provider_id),
    issuer: text(row.issuer),
    subject: text(row.subject),
    email: textOrNull(row.email),
    provisioned: bool(row.provisioned),
    last_login_at: textOrNull(row.last_login_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapEmailProof(row: Row): EmailProofRecord {
  return {
    user_id: text(row.user_id),
    email: text(row.email),
    method: text(row.method) as EmailProofMethod,
    proven_at: text(row.proven_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapPasswordLock(row: Row): PasswordLockRecord {
  return {
    user_id: text(row.user_id),
    provider_id: text(row.provider_id),
    created_at: text(row.created_at),
  };
}

function mapSession(row: Row): SessionRecord {
  return {
    id: text(row.id),
    token_hash: text(row.token_hash),
    user_id: text(row.user_id),
    csrf_token: text(row.csrf_token),
    expires_at: text(row.expires_at),
    ip: textOrNull(row.ip),
    user_agent: textOrNull(row.user_agent),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

/**
 * Decode the `spec_enforcement` column, falling back to `docs_only`.
 *
 * The CHECK constraint keeps the domain honest for rows this build wrote, but
 * a row a newer schema wrote with a level this binary has no generator for
 * must read back as "the gateway enforces nothing extra" rather than as an
 * enforcement mode nothing here can reconcile.
 */
function specEnforcement(value: unknown): SpecEnforcementLevel {
  const raw = text(value);
  return isSpecEnforcementLevel(raw) ? raw : DEFAULT_SPEC_ENFORCEMENT;
}

function mapApplication(row: Row): ApplicationRecord {
  return {
    id: text(row.id),
    owner_user_id: text(row.owner_user_id),
    name: text(row.name),
    description: textOrNull(row.description),
    status: text(row.status) as ApplicationStatus,
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApi(row: Row): ApiRecord {
  return {
    id: text(row.id),
    name: text(row.name),
    slug: text(row.slug),
    description: textOrNull(row.description),
    owner_user_id: text(row.owner_user_id),
    ferrum_proxy_id: textOrNull(row.ferrum_proxy_id),
    upstream_url: textOrNull(row.upstream_url),
    namespace: text(row.namespace),
    version: text(row.version),
    spec_format: 'openapi',
    requestable: bool(row.requestable),
    auth_plugin: text(row.auth_plugin) as AuthPluginType,
    rate_limit: json<RateLimitConfig | null>(row.rate_limit_json, null),
    cors: json<CorsConfig | null>(row.cors_json, null),
    allowed_methods: json<HttpMethod[] | null>(row.allowed_methods_json, null),
    timeouts: json<ApiTimeouts | null>(row.timeouts_json, null),
    circuit_breaker: bool(row.circuit_breaker),
    spec_enforcement: specEnforcement(row.spec_enforcement),
    agents: json<ApiRecord['agents']>(row.agents_json, null),
    status: text(row.status) as ApiStatus,
    visibility: text(row.visibility) as ApiVisibility,
    gateway_state: text(row.gateway_state) as ApiGatewayState,
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApiSpec(row: Row): ApiSpecRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    version: text(row.version),
    raw_spec: text(row.raw_spec),
    parsed_title: textOrNull(row.parsed_title),
    parsed_version: textOrNull(row.parsed_version),
    is_current: bool(row.is_current),
    revision_seq: int(row.revision_seq),
    created_by: textOrNull(row.created_by),
    rolled_back_from_id: textOrNull(row.rolled_back_from_id),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

/**
 * The `api_specs` columns an {@link ApiSpecSummary} is read from: every one
 * but `raw_spec` (the document, up to `MAX_SPEC_BYTES`) and `revision_seq`
 * (store-internal; it only orders, and `ORDER BY` needs no selected column).
 */
const API_SPEC_SUMMARY_COLUMNS =
  'id, api_id, version, parsed_title, parsed_version, is_current, created_by, ' +
  'rolled_back_from_id, created_at, updated_at';

/**
 * {@link mapApiSpec} for a {@link API_SPEC_SUMMARY_COLUMNS} row, in the same
 * key order the presenters' `raw_spec`/`revision_seq` strip used to leave.
 */
function mapApiSpecSummary(row: Row): ApiSpecSummary {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    version: text(row.version),
    parsed_title: textOrNull(row.parsed_title),
    parsed_version: textOrNull(row.parsed_version),
    is_current: bool(row.is_current),
    created_by: textOrNull(row.created_by),
    rolled_back_from_id: textOrNull(row.rolled_back_from_id),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApiSpecChange(row: Row): ApiSpecChangeRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    revision_id: text(row.spec_id),
    previous_revision_id: textOrNull(row.previous_spec_id),
    kind: text(row.kind) as SpecRevisionKind,
    version: text(row.version),
    previous_version: textOrNull(row.previous_version),
    revision_seq: int(row.revision_seq),
    // See the sqlite adapter: an undecodable summary is an incomplete one.
    report: json<SpecChangeReport>(row.report_json, emptySpecChangeReport(false)),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApiViewer(row: Row): ApiViewerRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    user_id: text(row.user_id),
    granted_by: textOrNull(row.granted_by),
    note: textOrNull(row.note),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApiPlugin(row: Row): ApiPluginRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    plugin_name: text(row.plugin_name),
    enabled: bool(row.enabled),
    config: json<Record<string, unknown>>(row.config_json, {}),
    trigger: json<ApiPluginTrigger | null>(row.trigger_json, null),
    ferrum_plugin_config_id: textOrNull(row.ferrum_plugin_config_id),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapApiGatewayPlugin(row: Row): ApiGatewayPluginRecord {
  return {
    api_id: text(row.api_id),
    role: text(row.role) as ApiGatewayPluginRole,
    ferrum_plugin_config_id: textOrNull(row.ferrum_plugin_config_id),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapAccessRequest(row: Row): AccessRequestRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    user_id: text(row.user_id),
    application_id: textOrNull(row.application_id),
    justification: text(row.justification),
    requested_tools: json<string[] | null>(row.requested_tools_json, null),
    approved_tools: json<string[] | null>(row.approved_tools_json, null),
    grant_id: textOrNull(row.grant_id),
    status: text(row.status) as AccessRequestStatus,
    decided_by: textOrNull(row.decided_by),
    decided_at: textOrNull(row.decided_at),
    decision_note: textOrNull(row.decision_note),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapGrant(row: Row): GrantRecord {
  return {
    id: text(row.id),
    api_id: text(row.api_id),
    user_id: text(row.user_id),
    application_id: textOrNull(row.application_id),
    access_request_id: textOrNull(row.access_request_id),
    acl_group: text(row.acl_group),
    approved_tools: json<string[] | null>(row.approved_tools_json, null),
    status: text(row.status) as GrantStatus,
    granted_by: text(row.granted_by),
    revoked_by: textOrNull(row.revoked_by),
    revoked_at: textOrNull(row.revoked_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapCredential(row: Row): CredentialRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    application_id: textOrNull(row.application_id),
    ferrum_consumer_id: text(row.ferrum_consumer_id),
    credential_type: text(row.credential_type) as CredentialType,
    ferrum_credential_id: text(row.ferrum_credential_id),
    fingerprint: text(row.fingerprint),
    last4: text(row.last4),
    label: textOrNull(row.label),
    status: text(row.status) as CredentialStatus,
    rotated_from_id: textOrNull(row.rotated_from_id),
    edge_ordinal: int(row.edge_ordinal),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapConsumer(row: Row): ConsumerRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    application_id: textOrNull(row.application_id),
    namespace: text(row.namespace),
    ferrum_consumer_id: text(row.ferrum_consumer_id),
    ferrum_username: text(row.ferrum_username),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapGatewayIdentity(row: Row): GatewayIdentityRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    namespace: text(row.namespace),
    ferrum_username: text(row.ferrum_username),
    ferrum_consumer_id: textOrNull(row.ferrum_consumer_id),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapThread(row: Row): ThreadRecord {
  return {
    id: text(row.id),
    subject: text(row.subject),
    api_id: textOrNull(row.api_id),
    created_by: text(row.created_by),
    participant_a: text(row.participant_a),
    participant_b: textOrNull(row.participant_b),
    last_message_at: textOrNull(row.last_message_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapMessage(row: Row): MessageRecord {
  return {
    id: text(row.id),
    thread_id: text(row.thread_id),
    sender_user_id: text(row.sender_user_id),
    body: text(row.body),
    broadcast: bool(row.broadcast),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapNotification(row: Row): NotificationRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    type: text(row.type) as NotificationType,
    title: text(row.title),
    body: text(row.body),
    link: textOrNull(row.link),
    read_at: textOrNull(row.read_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapNotificationPreferences(row: Row): NotificationPreferencesRecord {
  return {
    user_id: text(row.user_id),
    api_spec_updated_in_app: bool(row.api_spec_updated_in_app),
    api_spec_updated_email: bool(row.api_spec_updated_email),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapOutbox(row: Row): EmailOutboxRecord {
  return {
    priority: int(row.priority ?? OUTBOX_PRIORITY.normal) as EmailOutboxRecord['priority'],
    id: text(row.id),
    generation: text(row.generation),
    to_email: text(row.to_email),
    recipient_user_id: textOrNull(row.recipient_user_id),
    subject: text(row.subject),
    body_html: text(row.body_html),
    body_text: text(row.body_text),
    status: text(row.status) as EmailOutboxStatus,
    attempts: int(row.attempts),
    next_attempt_at: textOrNull(row.next_attempt_at),
    last_error: textOrNull(row.last_error),
    idempotency_key: textOrNull(row.idempotency_key),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapTeardownJob(row: Row): GatewayTeardownJobRecord {
  return {
    id: text(row.id),
    generation: text(row.generation),
    user_id: text(row.user_id),
    status: text(row.status) as GatewayTeardownJobStatus,
    attempts: int(row.attempts),
    next_attempt_at: textOrNull(row.next_attempt_at),
    last_error: textOrNull(row.last_error),
    requested_by: textOrNull(row.requested_by),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
    completed_at: textOrNull(row.completed_at),
  };
}

function mapAccountRecoveryJob(row: Row): AccountRecoveryJobRecord {
  return {
    id: text(row.id),
    generation: text(row.generation),
    user_id: text(row.user_id),
    status: text(row.status) as AccountRecoveryJobRecord['status'],
    attempts: int(row.attempts),
    next_attempt_at: textOrNull(row.next_attempt_at),
    last_error: textOrNull(row.last_error),
    unblocked_at: textOrNull(row.unblocked_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapAccessGatewayJob(row: Row): AccessGatewayJobRecord {
  return {
    id: text(row.id),
    generation: text(row.generation),
    kind: text(row.kind) as AccessGatewayJobRecord['kind'],
    subject_id: text(row.subject_id),
    api_id: text(row.api_id),
    user_id: text(row.user_id),
    application_id: textOrNull(row.application_id),
    requested_by: textOrNull(row.requested_by),
    status: text(row.status) as AccessGatewayJobRecord['status'],
    attempts: int(row.attempts),
    next_attempt_at: textOrNull(row.next_attempt_at),
    last_error: textOrNull(row.last_error),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapAuditLog(row: Row): AuditLogRecord {
  return {
    id: text(row.id),
    actor_user_id: textOrNull(row.actor_user_id),
    actor_role: textOrNull(row.actor_role) as Role | null,
    action: text(row.action),
    target_type: text(row.target_type),
    target_id: textOrNull(row.target_id),
    details: json<Record<string, unknown>>(row.details_json, {}),
    ip: textOrNull(row.ip),
    created_at: text(row.created_at),
  };
}

function mapSetting(row: Row): SettingRecord {
  return {
    key: text(row.key),
    value: json<unknown>(row.value_json, null),
    encrypted: bool(row.encrypted),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapEmailTemplate(row: Row): EmailTemplateRecord {
  return {
    id: text(row.id),
    key: text(row.key) as EmailTemplateKey,
    subject: text(row.subject),
    body_html: text(row.body_html),
    body_text: text(row.body_text),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

function mapVerificationToken(row: Row): VerificationTokenRecord {
  return {
    id: text(row.id),
    user_id: text(row.user_id),
    token_hash: text(row.token_hash),
    purpose: text(row.purpose) as VerificationTokenPurpose,
    expires_at: text(row.expires_at),
    used_at: textOrNull(row.used_at),
    created_at: text(row.created_at),
    updated_at: text(row.updated_at),
  };
}

/* ── Filter builders (shared by list/count) ─────────────────────────────── */

function userWhere(filter: UserFilter): SqlWhereBuilder {
  const builder = new SqlWhereBuilder()
    .add(filter.role, 'role = ?', filter.role ?? null)
    .add(filter.status, 'status = ?', filter.status ?? null)
    .addSearch(filter.q, ['email', 'display_name']);
  if (filter.roles !== undefined) builder.addIn('role', filter.roles);
  if (filter.ids !== undefined) builder.addIn('id', filter.ids);
  if (filter.org_id !== undefined) {
    if (filter.org_id === null) builder.always('org_id IS NULL');
    else builder.always('org_id = ?', filter.org_id);
  }
  if (filter.email_verified !== undefined) {
    builder.always('email_verified = ?', encodeBool(filter.email_verified));
  }
  return builder;
}

/**
 * `owner OR granted OR authorized OR openly listed` — {@link ApiViewerFilter}
 * as one parenthesised disjunction, so it ANDs cleanly with the other filters.
 *
 * The grants and authorizations are subqueries on the viewer alone, not
 * correlated with the row, so the server evaluates each once and the statement
 * binds the same few parameters whatever the account holds. An empty
 * visibility list drops its disjunct rather than emitting `IN ()`, which is a
 * syntax error.
 */
function apiViewerCondition(viewer: ApiViewerFilter): { sql: string; params: SqlParam[] } {
  const parts = [
    'owner_user_id = ?',
    "id IN (SELECT g.api_id FROM grants AS g WHERE g.user_id = ? AND g.status = 'active')",
    'id IN (SELECT v.api_id FROM api_viewers AS v WHERE v.user_id = ?)',
  ];
  const params: SqlParam[] = [viewer.user_id, viewer.user_id, viewer.user_id];
  const visibilities = [...new Set(viewer.open_visibilities)];
  if (visibilities.length > 0) {
    parts.push(`(status = ? AND visibility IN (${placeholders(visibilities.length)}))`);
    params.push(viewer.open_status, ...visibilities);
  }
  return { sql: `(${parts.join(' OR ')})`, params };
}

function applicationWhere(filter: ApplicationFilter): SqlWhereBuilder {
  return new SqlWhereBuilder()
    .add(filter.owner_user_id, 'owner_user_id = ?', filter.owner_user_id ?? null)
    .add(filter.status, 'status = ?', filter.status ?? null)
    .addSearch(filter.q, ['name', 'description']);
}

function apiWhere(filter: ApiFilter): SqlWhereBuilder {
  const builder = new SqlWhereBuilder()
    .add(filter.owner_user_id, 'owner_user_id = ?', filter.owner_user_id ?? null)
    .add(filter.status, 'status = ?', filter.status ?? null)
    .add(filter.visibility, 'visibility = ?', filter.visibility ?? null)
    .add(filter.namespace, 'namespace = ?', filter.namespace ?? null)
    .add(filter.gateway_state, 'gateway_state = ?', filter.gateway_state ?? null)
    .addSearch(filter.q, ['name', 'slug', 'description']);
  if (filter.requestable !== undefined) {
    builder.always('requestable = ?', encodeBool(filter.requestable));
  }
  if (filter.ids !== undefined) builder.addIn('id', filter.ids);
  if (filter.visible_to !== undefined) {
    const viewer = apiViewerCondition(filter.visible_to);
    builder.always(viewer.sql, ...viewer.params);
  }
  return builder;
}

function accessRequestWhere(filter: AccessRequestFilter): SqlWhereBuilder {
  const builder = new SqlWhereBuilder()
    .add(filter.user_id, 'user_id = ?', filter.user_id ?? null)
    .add(filter.api_id, 'api_id = ?', filter.api_id ?? null)
    .addScope('application_id', filter.application_id)
    .add(filter.status, 'status = ?', filter.status ?? null);
  if (filter.api_ids !== undefined) builder.addIn('api_id', filter.api_ids);
  return builder;
}

function grantWhere(filter: GrantFilter): SqlWhereBuilder {
  const builder = new SqlWhereBuilder()
    .add(filter.user_id, 'user_id = ?', filter.user_id ?? null)
    .add(filter.api_id, 'api_id = ?', filter.api_id ?? null)
    .addScope('application_id', filter.application_id)
    .add(filter.status, 'status = ?', filter.status ?? null);
  if (filter.api_ids !== undefined) builder.addIn('api_id', filter.api_ids);
  return builder;
}

function credentialWhere(filter: CredentialFilter): SqlWhereBuilder {
  return new SqlWhereBuilder()
    .add(filter.user_id, 'user_id = ?', filter.user_id ?? null)
    .addScope('application_id', filter.application_id)
    .add(filter.status, 'status = ?', filter.status ?? null)
    .add(filter.credential_type, 'credential_type = ?', filter.credential_type ?? null)
    .add(filter.ferrum_consumer_id, 'ferrum_consumer_id = ?', filter.ferrum_consumer_id ?? null);
}

/**
 * Rows in `status` per application for a set of application ids, as one
 * `GROUP BY` — the grouped count behind `countByApplications` on both the
 * grants and the credential repositories. Every id asked for is a key.
 */
async function countByApplication(
  exec: SqlExecutor,
  table: 'grants' | 'credential_metadata',
  applicationIds: readonly Uuid[],
  status: string,
): Promise<Map<Uuid, number>> {
  const counts = new Map<Uuid, number>(applicationIds.map((id) => [id, 0]));
  if (counts.size === 0) return counts;
  const where = new SqlWhereBuilder()
    .always('status = ?', status)
    .addIn('application_id', [...counts.keys()])
    .build();
  const rows = await queryAll(
    exec,
    `SELECT application_id, COUNT(*) AS cnt FROM ${table}${where.sql} GROUP BY application_id`,
    where.params,
  );
  for (const row of rows) counts.set(text(row.application_id), int(row.cnt));
  return counts;
}

function auditWhere(dialect: SqlDialect, filter: AuditLogFilter): SqlWhereBuilder {
  const builder = new SqlWhereBuilder()
    .add(filter.actor_user_id, 'actor_user_id = ?', filter.actor_user_id ?? null)
    .add(filter.action, 'action = ?', filter.action ?? null)
    .add(filter.target_type, 'target_type = ?', filter.target_type ?? null)
    .add(filter.target_id, 'target_id = ?', filter.target_id ?? null)
    .add(filter.from, 'created_at >= ?', filter.from ?? null)
    .add(filter.to, 'created_at < ?', filter.to ?? null);
  if (filter.actions !== undefined) builder.addIn('action', filter.actions);
  // The top-level member, compared as JSON by type and value (issue #681): a
  // nested member of the same name, or the text inside another value, never
  // matches, as on MongoDB. PostgreSQL's `->` takes the key itself; MySQL's
  // JSON comparison of strings follows the column's binary collation.
  for (const [key, value] of Object.entries(filter.details ?? {})) {
    assertAuditDetailsKey(key);
    if (dialect === 'pg') {
      builder.add(value, '(details_json::jsonb -> ?::text) = ?::jsonb', key, JSON.stringify(value));
    } else {
      builder.add(
        value,
        'JSON_EXTRACT(details_json, ?) = CAST(? AS JSON)',
        `$."${key}"`,
        JSON.stringify(value),
      );
    }
  }
  return builder;
}

/* ── Small dialect shims ────────────────────────────────────────────────── */

/**
 * `column <=> ?` — an equality test where `NULL = NULL` is true.
 *
 * SQLite spells it `column IS ?`; neither PostgreSQL nor MySQL accepts that
 * form, and they disagree with each other too.
 */
function nullSafeEq(dialect: SqlDialect, column: string): string {
  return dialect === 'mysql' ? `${column} <=> ?` : `${column} IS NOT DISTINCT FROM ?`;
}

/**
 * `ORDER BY` fragment placing NULLs first, portably.
 *
 * SQLite and MySQL sort NULLs first on `ASC`; PostgreSQL sorts them last, and
 * its `NULLS FIRST` modifier is not MySQL syntax. Sorting on the nullness test
 * itself works everywhere.
 */
function nullsFirstAsc(column: string): string {
  return `(${column} IS NULL) DESC, ${column} ASC`;
}

/** Comma-separated `?` placeholders for an `IN (...)` list. */
/** Accounts per set-based session delete: well under every dialect's parameter limit. */
const SESSION_DELETE_BATCH = 500;

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

/**
 * The statement behind `accessRequests.listLatestForUser`, for `apiCount` APIs:
 * one newest-first seek of `ix_access_requests_user_api_latest` per API, ties on
 * `created_at` broken by id, rather than ranking every request the user ever
 * made for these APIs. Parameters: the user id, then the API ids.
 *
 * Two details are for MySQL and change no result. It walks the index backwards,
 * instead of reading and sorting all of the user's requests for the API, only
 * when the order names the whole key, so the two fixed columns lead it. And its
 * statistics can favour `ix_access_requests_api_status`, which reads everybody's
 * requests for the API, so the hint names the index; PostgreSQL reads the hint
 * as a comment. Exported so the smoke suite can explain the exact statement.
 */
export function latestRequestsSql(apiCount: number): string {
  return `SELECT r.*
         FROM (
           SELECT (
             SELECT /*+ INDEX(q ix_access_requests_user_api_latest) */ q.id
             FROM access_requests AS q
             WHERE q.user_id = ? AND q.api_id = a.id
             ORDER BY q.user_id DESC, q.api_id DESC, q.created_at DESC, q.id DESC
             LIMIT 1
           ) AS latest_id
           FROM apis AS a
           WHERE a.id IN (${placeholders(apiCount)})
         ) AS l
         JOIN access_requests AS r ON r.id = l.latest_id`;
}

/**
 * The statement behind `consumers.listReferences`: one page of a namespace,
 * newest first, read backwards from `ix_consumers_namespace_created`.
 *
 * With `after`, only rows older than the cursor, in a form from which both
 * engines start the index range at its `created_at`. PostgreSQL takes no ordered
 * range from an `OR`, so `created_at <= ?` repeats what the `OR` already says;
 * without it, every page would read all newer rows again. It still skips newer
 * rows of the same millisecond one by one. MySQL would read all newer rows again
 * with a row comparison.
 *
 * Parameters: the namespace, then with `after` the cursor's `created_at` three
 * times and its id, then the limit. Exported for the smoke suite.
 */
export function consumerReferencesSql(after: boolean): string {
  const older = after
    ? 'AND created_at <= ? AND (created_at < ? OR (created_at = ? AND id < ?))'
    : '';
  return `SELECT * FROM consumers
         WHERE namespace = ? ${older}
         ORDER BY created_at DESC, id DESC LIMIT ?`;
}

/**
 * The statement behind `messages.findLatestByThreads`, for `threadCount`
 * threads: one `(thread_id, created_at, id)` index seek per thread for its newest
 * message id, then a primary-key lookup, rather than reading and ranking every
 * message of every thread on the page. An empty thread has no match and yields
 * no row. Parameters: the thread ids.
 *
 * As in {@link latestRequestsSql}, the leading order column and the hint are for
 * MySQL and change no result. `ix_messages_thread` is its name for the index,
 * whose `id` is the primary key InnoDB appends. Exported for the smoke suite.
 */
export function latestMessagesSql(threadCount: number): string {
  return `SELECT m.*
         FROM (
           SELECT (
             SELECT /*+ INDEX(n ix_messages_thread) */ n.id
             FROM messages AS n
             WHERE n.thread_id = t.id
             ORDER BY n.thread_id DESC, n.created_at DESC, n.id DESC
             LIMIT 1
           ) AS latest_id
           FROM message_threads AS t
           WHERE t.id IN (${placeholders(threadCount)})
         ) AS l
         JOIN messages AS m ON m.id = l.latest_id`;
}

/* ── Timestamps ─────────────────────────────────────────────────────────── */

interface Timestamps {
  id: Uuid;
  created_at: IsoTimestamp;
  updated_at: IsoTimestamp;
}

function stamps(input: {
  id?: Uuid;
  created_at?: IsoTimestamp;
  updated_at?: IsoTimestamp;
}): Timestamps {
  const now = nowIso();
  return {
    id: input.id ?? newId(),
    created_at: input.created_at ?? now,
    updated_at: input.updated_at ?? input.created_at ?? now,
  };
}

/** The messages of `threadId`, or only those strictly older than `cursor`. */
function threadMessagesWhere(threadId: Uuid, cursor: MessageCursor | undefined): WhereClause {
  const builder = new SqlWhereBuilder().always('thread_id = ?', threadId);
  if (cursor) {
    // Strictly before `(created_at, id)`, spelled out rather than as a row
    // comparison so every adapter can carry the same predicate.
    builder.always(
      '(created_at < ? OR (created_at = ? AND id < ?))',
      cursor.created_at,
      cursor.created_at,
      cursor.id,
    );
  }
  return builder.build();
}

/** One `notifications` row in {@link NOTIFICATION_COLUMNS} order, its id first. */
type NotificationValues = [id: string, ...rest: SqlParam[]];

const NOTIFICATION_COLUMNS =
  'id, user_id, type, title, body, link, read_at, created_at, updated_at';

function notificationValues(input: CreateInput<NotificationRecord>): NotificationValues {
  const meta = stamps(input);
  return [
    meta.id,
    input.user_id,
    input.type,
    input.title,
    input.body,
    input.link ?? null,
    input.read_at ?? null,
    meta.created_at,
    meta.updated_at,
  ];
}

/* ── The repositories ───────────────────────────────────────────────────── */

/** Every repository of {@link NexusStore}, bound to one executor. */
export interface SqlRepos {
  users: UserRepo;
  userIdentities: UserIdentityRepo;
  emailProofs: EmailProofRepo;
  passwordLocks: PasswordLockRepo;
  organizations: OrganizationRepo;
  sessions: SessionRepo;
  apis: ApiRepo;
  apiSpecs: ApiSpecRepo;
  apiSpecChanges: ApiSpecChangeRepo;
  apiPlugins: ApiPluginRepo;
  apiGatewayPlugins: ApiGatewayPluginRepo;
  apiViewers: ApiViewerRepo;
  applications: ApplicationRepo;
  accessRequests: AccessRequestRepo;
  grants: GrantRepo;
  credentials: CredentialRepo;
  consumers: ConsumerRepo;
  gatewayIdentities: GatewayIdentityRepo;
  threads: ThreadRepo;
  messages: MessageRepo;
  notifications: NotificationRepo;
  notificationPreferences: NotificationPreferenceRepo;
  emailOutbox: EmailOutboxRepo;
  gatewayTeardownJobs: GatewayTeardownJobRepo;
  accountRecoveryJobs: AccountRecoveryJobRepo;
  accessGatewayJobs: AccessGatewayJobRepo;
  auditLogs: AuditLogRepo;
  settings: SettingRepo;
  emailTemplates: EmailTemplateRepo;
  verificationTokens: VerificationTokenRepo;
  leases: LeaseRepo;
}

/**
 * Build every repository over `exec`.
 *
 * @param exec          Pool or transaction connection every statement runs on.
 * @param inTransaction Used by the few operations that must be atomic even when
 *                      the caller did not open a transaction. When `exec` is
 *                      already transaction-scoped this must simply invoke the
 *                      callback with `exec`, so the operations join rather than
 *                      nest.
 */
export function createSqlRepos(exec: SqlExecutor, inTransaction: SqlTransactionRunner): SqlRepos {
  const dialect = exec.dialect;

  async function lockEmailRecipient(tx: SqlExecutor, id: string, email: string): Promise<boolean> {
    if (isReleasedEmail(email)) return false;
    return (
      (await execute(tx, 'UPDATE users SET email_lifecycle_fence = ? WHERE id = ? AND email = ?', [
        newId(),
        id,
        email.trim().toLowerCase(),
      ])) > 0
    );
  }

  /* ── users ──────────────────────────────────────────────────────────── */

  const users: UserRepo = {
    create: async (input: CreateInput<UserRecord>): Promise<UserRecord> => {
      const meta = stamps(input);
      const columns: Record<string, SqlParam | undefined> = {
        id: meta.id,
        email: input.email.trim().toLowerCase(),
        password_hash: input.password_hash,
        display_name: input.display_name,
        role: input.role,
        org_id: input.org_id ?? null,
        company: input.company ?? null,
        phone: input.phone ?? null,
        status: input.status,
        email_verified: encodeBool(input.email_verified),
        last_login_at: input.last_login_at ?? null,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
      };
      const parts = insertParts(columns);
      await mapSqlConflict('An account with that email address already exists', () =>
        execute(
          exec,
          `INSERT INTO users (${parts.names}) VALUES (${parts.placeholders})`,
          parts.params,
        ),
      );
      const created = await users.findById(meta.id);
      if (!created) throw new Error('users.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM users WHERE id = ?', [id]);
      return row ? mapUser(row) : null;
    },

    findByEmail: async (email) => {
      const row = await queryOne(exec, 'SELECT * FROM users WHERE lower(email) = ?', [
        email.trim().toLowerCase(),
      ]);
      return row ? mapUser(row) : null;
    },

    lockEmailRecipient: (id, email) => lockEmailRecipient(exec, id, email),

    findManyByIds: async (ids) => {
      if (ids.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT * FROM users WHERE id IN (${placeholders(ids.length)})`,
        ids,
      );
      return rows.map(mapUser);
    },

    update: async (id, patch) => {
      const set = setParts(userUpdateColumns(patch));
      if (set) {
        await mapSqlConflict('An account with that email address already exists', () =>
          execute(exec, `UPDATE users SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return users.findById(id);
    },

    updateIfMatches: async (id, expected, patch) => {
      const guard = new SqlWhereBuilder()
        .always('id = ?', id)
        .add(expected.role, 'role = ?', expected.role ?? null)
        .add(expected.status, 'status = ?', expected.status ?? null)
        .add(expected.email, 'email = ?', expected.email?.trim().toLowerCase() ?? null)
        .add(expected.password_hash, 'password_hash = ?', expected.password_hash ?? null)
        .build();
      const set = setParts(userUpdateColumns(patch));
      if (!set) {
        // An empty patch is only a guarded read; it must not touch updated_at.
        const row = await queryOne(exec, `SELECT * FROM users${guard.sql}`, guard.params);
        return row ? mapUser(row) : null;
      }

      const matched = await mapSqlConflict(
        'An account with that email address already exists',
        () =>
          execute(exec, `UPDATE users SET ${set.sql}, updated_at = ?${guard.sql}`, [
            ...set.params,
            nowIso(),
            ...guard.params,
          ]),
      );
      // PostgreSQL and MySQL (with FOUND_ROWS pinned) count matching rows,
      // even for identical values. Zero is a genuine predicate loss: an
      // ordinary SELECT could still see an old REPEATABLE READ snapshot.
      return matched > 0 ? users.findById(id) : null;
    },

    touchLastLogin: async (id, at) => {
      await execute(exec, 'UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [
        at,
        nowIso(),
        id,
      ]);
    },

    list: async (filter, options) => {
      const where = userWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM users${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM users${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapUser), total };
    },

    count: async (filter = {}) => {
      const where = userWhere(filter).build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM users${where.sql}`, where.params);
    },

    countActiveSuperAdmins: async (excludeUserId) => {
      const where = new SqlWhereBuilder()
        .always("role = 'super_admin'")
        .always("status = 'active'")
        .add(excludeUserId, 'id <> ?', excludeUserId ?? null)
        .build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM users${where.sql}`, where.params);
    },

    listRecipients: async (filter) => {
      const where = userWhere(filter).build();
      const rows = await queryAll(
        exec,
        `SELECT * FROM users${where.sql} ORDER BY created_at ASC, id ASC`,
        where.params,
      );
      return rows.map(mapUser);
    },
  };

  /* ── userIdentities ─────────────────────────────────────────────────── */

  const userIdentities: UserIdentityRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('That identity is already linked to an account', () =>
        execute(
          exec,
          `INSERT INTO user_identities
             (id, user_id, provider_id, issuer, subject, email, provisioned, last_login_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.user_id,
            input.provider_id,
            input.issuer,
            input.subject,
            input.email ?? null,
            encodeBool(input.provisioned),
            input.last_login_at ?? null,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await userIdentities.findById(meta.id);
      if (!created) throw new Error('userIdentities.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM user_identities WHERE id = ?', [id]);
      return row ? mapUserIdentity(row) : null;
    },

    findBySubject: async (providerId, issuer, subject) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM user_identities WHERE provider_id = ? AND issuer = ? AND subject = ?',
        [providerId, issuer, subject],
      );
      return row ? mapUserIdentity(row) : null;
    },

    listByUser: async (userId) => {
      const rows = await queryAll(
        exec,
        'SELECT * FROM user_identities WHERE user_id = ? ORDER BY created_at ASC, id ASC',
        [userId],
      );
      return rows.map(mapUserIdentity);
    },

    countByProvider: async (providerId) =>
      queryCount(exec, 'SELECT COUNT(*) AS cnt FROM user_identities WHERE provider_id = ?', [
        providerId,
      ]),

    listUserIdsByProvider: async (providerId, issuer) =>
      (
        await queryAll(
          exec,
          issuer === undefined
            ? 'SELECT DISTINCT user_id FROM user_identities WHERE provider_id = ? ORDER BY user_id ASC'
            : 'SELECT DISTINCT user_id FROM user_identities WHERE provider_id = ? AND issuer = ? ' +
                'ORDER BY user_id ASC',
          issuer === undefined ? [providerId] : [providerId, issuer],
        )
      ).map((row) => text(row.user_id)),

    touchLogin: async (id, email, at) => {
      const changed = await execute(
        exec,
        'UPDATE user_identities SET email = ?, last_login_at = ?, updated_at = ? WHERE id = ?',
        [email, at, nowIso(), id],
      );
      return changed > 0;
    },

    delete: async (id) =>
      (await execute(exec, 'DELETE FROM user_identities WHERE id = ?', [id])) > 0,

    deleteByProvider: async (providerId) =>
      execute(exec, 'DELETE FROM user_identities WHERE provider_id = ?', [providerId]),
  };

  /* ── emailProofs ────────────────────────────────────────────────────── */

  const EMAIL_PROOF_UPSERT = upsertSql(
    dialect,
    'user_email_proofs',
    ['user_id', 'email', 'method', 'proven_at', 'created_at', 'updated_at'],
    'user_id',
    ['email', 'method', 'proven_at', 'updated_at'],
  );

  const emailProofs: EmailProofRepo = {
    upsert: async (userId, email, method, at) => {
      await execute(exec, EMAIL_PROOF_UPSERT, [
        userId,
        email.trim().toLowerCase(),
        method,
        at,
        at,
        at,
      ]);
    },

    findByUser: async (userId) => {
      const row = await queryOne(exec, 'SELECT * FROM user_email_proofs WHERE user_id = ?', [
        userId,
      ]);
      return row ? mapEmailProof(row) : null;
    },
  };

  /* ── passwordLocks ──────────────────────────────────────────────────── */

  // Idempotent: a second lock of the same account rewrites its key only.
  const PASSWORD_LOCK_INSERT = upsertSql(
    dialect,
    'user_password_locks',
    ['user_id', 'provider_id', 'created_at'],
    'user_id',
    ['user_id'],
  );

  const passwordLocks: PasswordLockRepo = {
    create: async (userId, providerId, at) => {
      await execute(exec, PASSWORD_LOCK_INSERT, [userId, providerId, at]);
    },

    findByUser: async (userId) => {
      const row = await queryOne(exec, 'SELECT * FROM user_password_locks WHERE user_id = ?', [
        userId,
      ]);
      return row ? mapPasswordLock(row) : null;
    },
  };

  /* ── organizations ──────────────────────────────────────────────────── */

  const organizations: OrganizationRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('An organization with that name already exists', () =>
        execute(
          exec,
          'INSERT INTO organizations (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          [meta.id, input.name, input.description ?? null, meta.created_at, meta.updated_at],
        ),
      );
      const created = await organizations.findById(meta.id);
      if (!created) throw new Error('organizations.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM organizations WHERE id = ?', [id]);
      return row ? mapOrganization(row) : null;
    },

    update: async (id, patch) => {
      const set = setParts({ name: patch.name, description: patch.description });
      if (set) {
        await mapSqlConflict('An organization with that name already exists', () =>
          execute(exec, `UPDATE organizations SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return organizations.findById(id);
    },

    list: async (options) => {
      const { limit, offset } = page(options);
      const where = new SqlWhereBuilder().addSearch(options?.q, ['name']).build();
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM organizations${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM organizations${where.sql} ORDER BY lower(name) ASC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapOrganization), total };
    },
  };

  /* ── sessions ───────────────────────────────────────────────────────── */

  const sessions: SessionRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('Session token collision', () =>
        execute(
          exec,
          `INSERT INTO sessions
             (id, token_hash, user_id, csrf_token, expires_at, ip, user_agent, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.token_hash,
            input.user_id,
            input.csrf_token,
            input.expires_at,
            input.ip ?? null,
            input.user_agent ?? null,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await sessions.findById(meta.id);
      if (!created) throw new Error('sessions.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM sessions WHERE id = ?', [id]);
      return row ? mapSession(row) : null;
    },

    findByTokenHash: async (tokenHash) => {
      const row = await queryOne(exec, 'SELECT * FROM sessions WHERE token_hash = ?', [tokenHash]);
      return row ? mapSession(row) : null;
    },

    findByTokenHashWithUser: async (tokenHash) => {
      const row = await queryOne(exec, SESSION_WITH_USER_SQL, [tokenHash]);
      if (!row) return null;
      const account = joinedAccountRow(row);
      return { session: mapSession(row), user: account ? mapUser(account) : null };
    },

    touch: async (id, expiresAt) => {
      await execute(exec, 'UPDATE sessions SET expires_at = ?, updated_at = ? WHERE id = ?', [
        expiresAt,
        nowIso(),
        id,
      ]);
    },

    delete: async (id) => (await execute(exec, 'DELETE FROM sessions WHERE id = ?', [id])) > 0,

    deleteForUser: async (userId) =>
      execute(exec, 'DELETE FROM sessions WHERE user_id = ?', [userId]),

    deleteForUsers: async (userIds) => {
      let deleted = 0;
      for (let start = 0; start < userIds.length; start += SESSION_DELETE_BATCH) {
        const batch = userIds.slice(start, start + SESSION_DELETE_BATCH);
        deleted += await execute(
          exec,
          `DELETE FROM sessions WHERE user_id IN (${placeholders(batch.length)})`,
          batch,
        );
      }
      return deleted;
    },

    deleteExpired: async (now) =>
      execute(exec, 'DELETE FROM sessions WHERE expires_at <= ?', [now]),
  };

  /* ── apis ───────────────────────────────────────────────────────────── */

  /* ── applications ───────────────────────────────────────────────────── */

  const applications: ApplicationRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('You already have an application with that name', () =>
        execute(
          exec,
          `INSERT INTO applications
             (id, owner_user_id, name, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.owner_user_id,
            input.name,
            input.description ?? null,
            input.status,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await applications.findById(meta.id);
      if (!created) throw new Error('applications.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM applications WHERE id = ?', [id]);
      return row ? mapApplication(row) : null;
    },

    findManyByIds: async (ids) => {
      if (ids.length === 0) return [];
      return (
        await queryAll(
          exec,
          `SELECT * FROM applications WHERE id IN (${placeholders(ids.length)})`,
          [...ids],
        )
      ).map(mapApplication);
    },

    update: async (id, patch) => {
      const set = setParts({
        name: patch.name,
        description: patch.description,
        status: patch.status,
      });
      if (set) {
        await mapSqlConflict('You already have an application with that name', () =>
          execute(exec, `UPDATE applications SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return applications.findById(id);
    },

    list: async (filter, options) => {
      const where = applicationWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM applications${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM applications${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapApplication), total };
    },

    count: async (filter = {}) => {
      const where = applicationWhere(filter).build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM applications${where.sql}`, where.params);
    },

    delete: async (id) => (await execute(exec, 'DELETE FROM applications WHERE id = ?', [id])) > 0,
  };

  const apis: ApiRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('An API with that slug already exists', () =>
        execute(
          exec,
          `INSERT INTO apis
             (id, name, slug, description, owner_user_id, ferrum_proxy_id, upstream_url,
              namespace, version, spec_format, requestable, auth_plugin, rate_limit_json,
              cors_json, allowed_methods_json, timeouts_json, circuit_breaker,
              spec_enforcement, agents_json, status, visibility, gateway_state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.name,
            input.slug,
            input.description ?? null,
            input.owner_user_id,
            input.ferrum_proxy_id ?? null,
            input.upstream_url ?? null,
            input.namespace,
            input.version,
            input.spec_format,
            encodeBool(input.requestable),
            input.auth_plugin,
            encodeJson(input.rate_limit ?? null),
            encodeJson(input.cors ?? null),
            encodeJson(input.allowed_methods ?? null),
            encodeJson(input.timeouts ?? null),
            encodeBool(input.circuit_breaker ?? false),
            input.spec_enforcement ?? DEFAULT_SPEC_ENFORCEMENT,
            encodeJson(input.agents ?? null),
            input.status,
            input.visibility,
            input.gateway_state ?? 'deployed',
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await apis.findById(meta.id);
      if (!created) throw new Error('apis.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM apis WHERE id = ?', [id]);
      return row ? mapApi(row) : null;
    },

    findBySlug: async (slug) => {
      const row = await queryOne(exec, 'SELECT * FROM apis WHERE lower(slug) = ?', [
        slug.trim().toLowerCase(),
      ]);
      return row ? mapApi(row) : null;
    },

    findManyByIds: async (ids) => {
      if (ids.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT * FROM apis WHERE id IN (${placeholders(ids.length)})`,
        ids,
      );
      return rows.map(mapApi);
    },

    update: async (id, patch) => {
      const set = setParts({
        name: patch.name,
        slug: patch.slug,
        description: patch.description,
        owner_user_id: patch.owner_user_id,
        ferrum_proxy_id: patch.ferrum_proxy_id,
        upstream_url: patch.upstream_url,
        namespace: patch.namespace,
        version: patch.version,
        requestable: patch.requestable === undefined ? undefined : encodeBool(patch.requestable),
        auth_plugin: patch.auth_plugin,
        rate_limit_json: patch.rate_limit === undefined ? undefined : encodeJson(patch.rate_limit),
        cors_json: patch.cors === undefined ? undefined : encodeJson(patch.cors),
        allowed_methods_json:
          patch.allowed_methods === undefined ? undefined : encodeJson(patch.allowed_methods),
        timeouts_json: patch.timeouts === undefined ? undefined : encodeJson(patch.timeouts),
        circuit_breaker:
          patch.circuit_breaker === undefined ? undefined : encodeBool(patch.circuit_breaker),
        spec_enforcement: patch.spec_enforcement,
        agents_json: patch.agents === undefined ? undefined : encodeJson(patch.agents),
        status: patch.status,
        visibility: patch.visibility,
        gateway_state: patch.gateway_state,
      });
      if (set) {
        await mapSqlConflict('An API with that slug already exists', () =>
          execute(exec, `UPDATE apis SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return apis.findById(id);
    },

    list: async (filter, options) => {
      const where = apiWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM apis${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM apis${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapApi), total };
    },

    count: async (filter = {}) => {
      const where = apiWhere(filter).build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM apis${where.sql}`, where.params);
    },

    listProxyReferences: async (options) => {
      const builder = new SqlWhereBuilder()
        .always('namespace = ?', options.namespace)
        .always("ferrum_proxy_id IS NOT NULL AND ferrum_proxy_id <> ''");
      const cursor = options.before;
      if (cursor) {
        builder.always(
          '(created_at < ? OR (created_at = ? AND id < ?))',
          cursor.created_at,
          cursor.created_at,
          cursor.id,
        );
      }
      const where = builder.build();
      const rows = await queryAll(
        exec,
        `SELECT id, slug, ferrum_proxy_id, created_at FROM apis${where.sql}
          ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...where.params, page(options).limit],
      );
      return rows.map((row) => ({
        id: text(row.id),
        slug: text(row.slug),
        ferrum_proxy_id: text(row.ferrum_proxy_id),
        created_at: text(row.created_at),
      }));
    },

    listIdsByOwner: async (ownerUserId) =>
      (await queryAll(exec, 'SELECT id FROM apis WHERE owner_user_id = ?', [ownerUserId])).map(
        (row) => text(row.id),
      ),

    delete: async (id) => (await execute(exec, 'DELETE FROM apis WHERE id = ?', [id])) > 0,
  };

  /* ── apiSpecs ───────────────────────────────────────────────────────── */

  /**
   * One page of revisions as `columns` select and `map` decodes them: the one
   * filter, count and order behind both `list` and `listSummaries`.
   */
  async function listSpecRows<T>(
    filter: Parameters<ApiSpecRepo['list']>[0],
    options: Parameters<ApiSpecRepo['list']>[1],
    columns: string,
    map: (row: Row) => T,
  ): Promise<{ items: T[]; total: number }> {
    const where = new SqlWhereBuilder()
      .add(filter.api_id, 'api_id = ?', filter.api_id ?? null)
      .add(
        filter.is_current,
        'is_current = ?',
        filter.is_current === undefined ? null : encodeBool(filter.is_current),
      )
      .build();
    const { limit, offset } = page(options);
    const total = await queryCount(
      exec,
      `SELECT COUNT(*) AS cnt FROM api_specs${where.sql}`,
      where.params,
    );
    // The current revision leads, then history newest-first by publication
    // order; see the sqlite adapter for why the flag sorts first.
    const rows = await queryAll(
      exec,
      `SELECT ${columns} FROM api_specs${where.sql}
        ORDER BY is_current DESC, revision_seq DESC
        LIMIT ? OFFSET ?`,
      [...where.params, limit, offset],
    );
    return { items: rows.map(map), total };
  }

  const apiSpecs: ApiSpecRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('That spec revision already exists', () =>
        inTransaction(async (tx) => {
          if (input.is_current) {
            await execute(
              tx,
              'UPDATE api_specs SET is_current = 0, updated_at = ? WHERE api_id = ? AND is_current = 1',
              [meta.updated_at, input.api_id],
            );
          }
          // The revision's publication position, read and taken inside the same
          // transaction as the insert; see the sqlite adapter for why the
          // unique index on `(api_id, revision_seq)` is the other half of it.
          const top = await queryOne(
            tx,
            'SELECT COALESCE(MAX(revision_seq), 0) + 1 AS seq FROM api_specs WHERE api_id = ?',
            [input.api_id],
          );
          const seq = int(top?.seq ?? 1);
          await execute(
            tx,
            `INSERT INTO api_specs
               (id, api_id, version, raw_spec, parsed_title, parsed_version, is_current,
                revision_seq, created_by, rolled_back_from_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              meta.id,
              input.api_id,
              input.version,
              input.raw_spec,
              input.parsed_title ?? null,
              input.parsed_version ?? null,
              encodeBool(input.is_current),
              seq,
              input.created_by ?? null,
              input.rolled_back_from_id ?? null,
              meta.created_at,
              meta.updated_at,
            ],
          );
        }),
      );
      const created = await apiSpecs.findById(meta.id);
      if (!created) throw new Error('apiSpecs.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM api_specs WHERE id = ?', [id]);
      return row ? mapApiSpec(row) : null;
    },

    findCurrentByApi: async (apiId) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM api_specs WHERE api_id = ? AND is_current = 1',
        [apiId],
      );
      return row ? mapApiSpec(row) : null;
    },

    // The same row as `findCurrentByApi`, minus the document nobody here reads.
    findCurrentSummaryByApi: async (apiId) => {
      const row = await queryOne(
        exec,
        `SELECT ${API_SPEC_SUMMARY_COLUMNS} FROM api_specs WHERE api_id = ? AND is_current = 1`,
        [apiId],
      );
      return row ? mapApiSpecSummary(row) : null;
    },

    setCurrent: async (apiId, specId) => {
      await inTransaction(async (tx) => {
        const at = nowIso();
        await execute(
          tx,
          'UPDATE api_specs SET is_current = 0, updated_at = ? WHERE api_id = ? AND id <> ?',
          [at, apiId, specId],
        );
        await execute(
          tx,
          'UPDATE api_specs SET is_current = 1, updated_at = ? WHERE api_id = ? AND id = ?',
          [at, apiId, specId],
        );
      });
    },

    list: async (filter, options) => listSpecRows(filter, options, '*', mapApiSpec),

    listSummaries: async (filter, options) =>
      listSpecRows(filter, options, API_SPEC_SUMMARY_COLUMNS, mapApiSpecSummary),

    deleteByApi: async (apiId) => execute(exec, 'DELETE FROM api_specs WHERE api_id = ?', [apiId]),

    pruneHistory: async (apiId, keep) => {
      // Selected then deleted by id rather than deleted through a subquery on
      // the same table: MySQL refuses that shape ("You can't specify target
      // table for update in FROM clause"), and both dialects run this one.
      const rows = await queryAll(
        exec,
        `SELECT id FROM api_specs
          WHERE api_id = ? AND is_current = ?
          ORDER BY revision_seq DESC
          LIMIT ? OFFSET ?`,
        [apiId, encodeBool(false), SPEC_HISTORY_PRUNE_BATCH, Math.max(0, keep)],
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => text(row.id));
      return execute(
        exec,
        `DELETE FROM api_specs WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids,
      );
    },
  };

  /* ── apiSpecChanges ─────────────────────────────────────────────────── */

  const apiSpecChanges: ApiSpecChangeRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('That revision already has a change summary', () =>
        execute(
          exec,
          `INSERT INTO api_spec_changes
             (id, api_id, spec_id, previous_spec_id, kind, version, previous_version,
              revision_seq, report_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.api_id,
            input.revision_id,
            input.previous_revision_id ?? null,
            input.kind,
            input.version,
            input.previous_version ?? null,
            input.revision_seq,
            JSON.stringify(input.report),
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const row = await queryOne(exec, 'SELECT * FROM api_spec_changes WHERE id = ?', [meta.id]);
      if (!row) throw new Error('apiSpecChanges.create: row vanished immediately after insert');
      return mapApiSpecChange(row);
    },

    findByRevision: async (apiId, revisionId) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM api_spec_changes WHERE api_id = ? AND spec_id = ?',
        [apiId, revisionId],
      );
      return row ? mapApiSpecChange(row) : null;
    },

    listByApi: async (apiId, options) => {
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        'SELECT COUNT(*) AS cnt FROM api_spec_changes WHERE api_id = ?',
        [apiId],
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM api_spec_changes WHERE api_id = ?
          ORDER BY revision_seq DESC
          LIMIT ? OFFSET ?`,
        [apiId, limit, offset],
      );
      return { items: rows.map(mapApiSpecChange), total };
    },

    prune: async (apiId, keep) => {
      // Selected then deleted by id, as `apiSpecs.pruneHistory` is: MySQL
      // refuses a `DELETE` whose subquery names its own table.
      const rows = await queryAll(
        exec,
        `SELECT id FROM api_spec_changes
          WHERE api_id = ?
          ORDER BY revision_seq DESC
          LIMIT ? OFFSET ?`,
        [apiId, SPEC_HISTORY_PRUNE_BATCH, Math.max(0, keep)],
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => text(row.id));
      return execute(
        exec,
        `DELETE FROM api_spec_changes WHERE id IN (${ids.map(() => '?').join(', ')})`,
        ids,
      );
    },

    deleteByApi: async (apiId) =>
      execute(exec, 'DELETE FROM api_spec_changes WHERE api_id = ?', [apiId]),
  };

  /* ── apiPlugins ─────────────────────────────────────────────────────── */

  // The unique key is the `(api_id, plugin_name)` pair, so the conflict target
  // is composite: PostgreSQL names both columns, MySQL matches on whichever
  // unique key the insert collided with and ignores the list.
  const API_PLUGIN_UPSERT = upsertSql(
    dialect,
    'api_plugins',
    [
      'id',
      'api_id',
      'plugin_name',
      'enabled',
      'config_json',
      'trigger_json',
      'ferrum_plugin_config_id',
      'created_at',
      'updated_at',
    ],
    'api_id, plugin_name',
    ['enabled', 'config_json', 'trigger_json', 'ferrum_plugin_config_id', 'updated_at'],
  );

  const apiPlugins: ApiPluginRepo = {
    listByApi: async (apiId) =>
      (
        await queryAll(
          exec,
          'SELECT * FROM api_plugins WHERE api_id = ? ORDER BY created_at ASC, plugin_name ASC',
          [apiId],
        )
      ).map(mapApiPlugin),

    find: async (apiId, pluginName) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM api_plugins WHERE api_id = ? AND plugin_name = ?',
        [apiId, pluginName],
      );
      return row ? mapApiPlugin(row) : null;
    },

    upsert: async (input) => {
      const meta = stamps({});
      // `created_at` is not in the update list, so a replace keeps the moment
      // the provider first switched this plugin on.
      await mapSqlConflict('That plugin is already configured for this API', () =>
        execute(exec, API_PLUGIN_UPSERT, [
          meta.id,
          input.api_id,
          input.plugin_name,
          encodeBool(input.enabled),
          encodeJson(input.config) ?? '{}',
          encodeJson(input.trigger),
          input.ferrum_plugin_config_id,
          meta.created_at,
          meta.updated_at,
        ]),
      );
      const saved = await apiPlugins.find(input.api_id, input.plugin_name);
      if (!saved) throw new Error('apiPlugins.upsert: row vanished immediately after write');
      return saved;
    },

    delete: async (apiId, pluginName) =>
      (await execute(exec, 'DELETE FROM api_plugins WHERE api_id = ? AND plugin_name = ?', [
        apiId,
        pluginName,
      ])) > 0,

    deleteByApi: async (apiId) =>
      execute(exec, 'DELETE FROM api_plugins WHERE api_id = ?', [apiId]),
  };

  /* ── apiGatewayPlugins ──────────────────────────────────────────────── */

  // The primary key is the `(api_id, role)` pair; see `API_PLUGIN_UPSERT` for
  // how the two dialects name a composite conflict target.
  const API_GATEWAY_PLUGIN_UPSERT = upsertSql(
    dialect,
    'api_gateway_plugins',
    ['api_id', 'role', 'ferrum_plugin_config_id', 'created_at', 'updated_at'],
    'api_id, role',
    ['ferrum_plugin_config_id', 'updated_at'],
  );

  const apiGatewayPlugins: ApiGatewayPluginRepo = {
    listByApi: async (apiId) => {
      const rows = (
        await queryAll(exec, 'SELECT * FROM api_gateway_plugins WHERE api_id = ?', [apiId])
      ).map(mapApiGatewayPlugin);
      return API_GATEWAY_PLUGIN_ROLES.flatMap((role) => rows.filter((row) => row.role === role));
    },

    replace: async (apiId, ids) => {
      const at = nowIso();
      const roles = API_GATEWAY_PLUGIN_ROLES.filter((role) => ids[role] !== undefined);
      // One transaction, so a reader never sees half of an API's record — the
      // half that would read as "not the portal's".
      await inTransaction(async (tx) => {
        await execute(
          tx,
          roles.length === 0
            ? 'DELETE FROM api_gateway_plugins WHERE api_id = ?'
            : `DELETE FROM api_gateway_plugins WHERE api_id = ? AND role NOT IN (${roles
                .map(() => '?')
                .join(', ')})`,
          [apiId, ...roles],
        );
        for (const role of roles) {
          await execute(tx, API_GATEWAY_PLUGIN_UPSERT, [apiId, role, ids[role] ?? null, at, at]);
        }
      });
    },

    deleteByApi: async (apiId) =>
      execute(exec, 'DELETE FROM api_gateway_plugins WHERE api_id = ?', [apiId]),
  };

  /* ── apiViewers ─────────────────────────────────────────────────────── */

  const API_VIEWER_UPSERT = upsertSql(
    dialect,
    'api_viewers',
    ['id', 'api_id', 'user_id', 'granted_by', 'note', 'created_at', 'updated_at'],
    'api_id, user_id',
    ['granted_by', 'note', 'updated_at'],
  );

  const apiViewers: ApiViewerRepo = {
    upsert: async (input) => {
      const meta = stamps(input);
      // `created_at` is not in the update list: the row records when this
      // account was first authorized, not when the note was last edited.
      await mapSqlConflict('That account is already authorized for this API', () =>
        execute(exec, API_VIEWER_UPSERT, [
          meta.id,
          input.api_id,
          input.user_id,
          input.granted_by ?? null,
          input.note ?? null,
          meta.created_at,
          meta.updated_at,
        ]),
      );
      const saved = await apiViewers.find(input.api_id, input.user_id);
      if (!saved) throw new Error('apiViewers.upsert: row vanished immediately after write');
      return saved;
    },

    find: async (apiId, userId) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM api_viewers WHERE api_id = ? AND user_id = ?',
        [apiId, userId],
      );
      return row ? mapApiViewer(row) : null;
    },

    list: async (filter, options) => {
      const where = new SqlWhereBuilder()
        .add(filter.api_id, 'api_id = ?', filter.api_id ?? null)
        .add(filter.user_id, 'user_id = ?', filter.user_id ?? null)
        .build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM api_viewers${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM api_viewers${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapApiViewer), total };
    },

    listApiIdsByUser: async (userId, apiIds) => {
      if (apiIds.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT api_id FROM api_viewers WHERE user_id = ? AND api_id IN (${placeholders(apiIds.length)})`,
        [userId, ...apiIds],
      );
      return rows.map((row) => text(row.api_id));
    },

    delete: async (apiId, userId) =>
      (await execute(exec, 'DELETE FROM api_viewers WHERE api_id = ? AND user_id = ?', [
        apiId,
        userId,
      ])) > 0,

    deleteByApi: async (apiId) =>
      execute(exec, 'DELETE FROM api_viewers WHERE api_id = ?', [apiId]),
  };

  /* ── accessRequests ─────────────────────────────────────────────────── */

  const accessRequests: AccessRequestRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('You already have a pending request for this API', () =>
        execute(
          exec,
          `INSERT INTO access_requests
             (id, api_id, user_id, application_id, justification, status, decided_by, decided_at,
              decision_note, requested_tools_json, approved_tools_json, grant_id, created_at,
              updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.api_id,
            input.user_id,
            input.application_id ?? null,
            input.justification,
            input.status,
            input.decided_by ?? null,
            input.decided_at ?? null,
            input.decision_note ?? null,
            encodeJson(input.requested_tools ?? null),
            encodeJson(input.approved_tools ?? null),
            input.grant_id ?? null,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await accessRequests.findById(meta.id);
      if (!created) throw new Error('accessRequests.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM access_requests WHERE id = ?', [id]);
      return row ? mapAccessRequest(row) : null;
    },

    updateIfStatus: async (id, expected, patch) => {
      const set = setParts(accessRequestUpdateColumns(patch));
      if (!set) {
        // An empty patch is only a guarded read; it must not touch updated_at.
        const row = await queryOne(
          exec,
          'SELECT * FROM access_requests WHERE id = ? AND status = ?',
          [id, expected],
        );
        return row ? mapAccessRequest(row) : null;
      }

      const matched = await mapSqlConflict('You already have a pending request for this API', () =>
        execute(
          exec,
          `UPDATE access_requests SET ${set.sql}, updated_at = ? WHERE id = ? AND status = ?`,
          [...set.params, nowIso(), id, expected],
        ),
      );
      // Zero matched rows is a genuine lost race; see `users.updateIfMatches`
      // for why it is not re-read with an ordinary SELECT.
      return matched > 0 ? accessRequests.findById(id) : null;
    },

    list: async (filter, options) => {
      const where = accessRequestWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM access_requests${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM access_requests${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapAccessRequest), total };
    },

    findPendingByApiAndUser: async (apiId, userId, applicationId = null) => {
      const where = new SqlWhereBuilder()
        .always('api_id = ?', apiId)
        .always('user_id = ?', userId)
        .always("status = 'pending'")
        .addScope('application_id', applicationId)
        .build();
      const row = await queryOne(exec, `SELECT * FROM access_requests${where.sql}`, where.params);
      return row ? mapAccessRequest(row) : null;
    },

    findLatestByApiAndUser: async (apiId, userId) => {
      const row = await queryOne(
        exec,
        `SELECT * FROM access_requests WHERE api_id = ? AND user_id = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [apiId, userId],
      );
      return row ? mapAccessRequest(row) : null;
    },

    listLatestForUser: async (userId, apiIds) => {
      if (apiIds.length === 0) return [];
      const rows = await queryAll(exec, latestRequestsSql(apiIds.length), [userId, ...apiIds]);
      return rows.map(mapAccessRequest);
    },

    count: async (filter) => {
      const where = accessRequestWhere(filter).build();
      return queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM access_requests${where.sql}`,
        where.params,
      );
    },

    deleteByApi: async (apiId) =>
      execute(exec, 'DELETE FROM access_requests WHERE api_id = ?', [apiId]),
  };

  /* ── grants ─────────────────────────────────────────────────────────── */

  const grants: GrantRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('An active grant already exists for this API and user', () =>
        execute(
          exec,
          `INSERT INTO grants
             (id, api_id, user_id, application_id, access_request_id, acl_group, status,
              granted_by, revoked_by, revoked_at, approved_tools_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.api_id,
            input.user_id,
            input.application_id ?? null,
            input.access_request_id ?? null,
            input.acl_group,
            input.status,
            input.granted_by,
            input.revoked_by ?? null,
            input.revoked_at ?? null,
            encodeJson(input.approved_tools ?? null),
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await grants.findById(meta.id);
      if (!created) throw new Error('grants.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM grants WHERE id = ?', [id]);
      return row ? mapGrant(row) : null;
    },

    update: async (id, patch) => {
      const set = setParts(grantUpdateColumns(patch));
      if (set) {
        await mapSqlConflict('An active grant already exists for this API and user', () =>
          execute(exec, `UPDATE grants SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return grants.findById(id);
    },

    updateIfStatus: async (id, expected, patch) => {
      const set = setParts(grantUpdateColumns(patch));
      if (!set) {
        // An empty patch is only a guarded read; it must not touch updated_at.
        const row = await queryOne(exec, 'SELECT * FROM grants WHERE id = ? AND status = ?', [
          id,
          expected,
        ]);
        return row ? mapGrant(row) : null;
      }

      const matched = await mapSqlConflict(
        'An active grant already exists for this API and user',
        () =>
          execute(
            exec,
            `UPDATE grants SET ${set.sql}, updated_at = ? WHERE id = ? AND status = ?`,
            [...set.params, nowIso(), id, expected],
          ),
      );
      // Zero matched rows is a genuine lost race; see `users.updateIfMatches`
      // for why it is not re-read with an ordinary SELECT.
      return matched > 0 ? grants.findById(id) : null;
    },

    list: async (filter, options) => {
      const where = grantWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM grants${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM grants${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapGrant), total };
    },

    findActiveByApiAndUser: async (apiId, userId, applicationId = null) => {
      const where = new SqlWhereBuilder()
        .always('api_id = ?', apiId)
        .always('user_id = ?', userId)
        .always("status = 'active'")
        .addScope('application_id', applicationId)
        .build();
      const row = await queryOne(exec, `SELECT * FROM grants${where.sql}`, where.params);
      return row ? mapGrant(row) : null;
    },

    listActiveByUser: async (userId, applicationId) => {
      const where = new SqlWhereBuilder()
        .always('user_id = ?', userId)
        .always("status = 'active'")
        .addScope('application_id', applicationId)
        .build();
      return (await queryAll(exec, `SELECT * FROM grants${where.sql}`, where.params)).map(mapGrant);
    },

    listActiveByApi: async (apiId) =>
      (
        await queryAll(exec, "SELECT * FROM grants WHERE api_id = ? AND status = 'active'", [apiId])
      ).map(mapGrant),

    listActiveHolders: async (apiId, userIds) => {
      if (userIds.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT DISTINCT user_id FROM grants
          WHERE api_id = ? AND status = 'active'
            AND user_id IN (${placeholders(userIds.length)})`,
        [apiId, ...userIds],
      );
      return rows.map((row) => text(row.user_id));
    },

    listActiveApiIds: async (userId, apiIds) => {
      if (apiIds.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT DISTINCT api_id FROM grants
          WHERE user_id = ? AND status = 'active'
            AND api_id IN (${placeholders(apiIds.length)})`,
        [userId, ...apiIds],
      );
      return rows.map((row) => text(row.api_id));
    },

    count: async (filter) => {
      const where = grantWhere(filter).build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM grants${where.sql}`, where.params);
    },

    countByApplications: async (applicationIds, status) =>
      countByApplication(exec, 'grants', applicationIds, status),

    deleteByApi: async (apiId) => execute(exec, 'DELETE FROM grants WHERE api_id = ?', [apiId]),
  };

  /* ── credentials ────────────────────────────────────────────────────── */

  const credentials: CredentialRepo = {
    create: async (input) => {
      const meta = stamps(input);
      const columns = `(id, user_id, application_id, ferrum_consumer_id, credential_type,
              ferrum_credential_id, fingerprint, last4, label, status, rotated_from_id,
              edge_ordinal, created_at, updated_at)`;
      const values: SqlParam[] = [
        meta.id,
        input.user_id,
        input.application_id ?? null,
        input.ferrum_consumer_id,
        input.credential_type,
        input.ferrum_credential_id,
        input.fingerprint,
        input.last4,
        input.label ?? null,
        input.status,
        input.rotated_from_id ?? null,
      ];
      // With no ordinal given it is computed inside the insert: one statement,
      // so the read of the current maximum and the write claiming the next
      // value cannot be split. `INSERT … SELECT` rather than a scalar subquery
      // in `VALUES`, because MySQL refuses the latter on the target table.
      await mapSqlConflict('That credential is already registered', () =>
        input.edge_ordinal === undefined
          ? execute(
              exec,
              `INSERT INTO credential_metadata ${columns}
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(edge_ordinal), 0) + 1, ?, ?
                 FROM credential_metadata
                WHERE ferrum_consumer_id = ? AND credential_type = ?`,
              [
                ...values,
                meta.created_at,
                meta.updated_at,
                input.ferrum_consumer_id,
                input.credential_type,
              ],
            )
          : execute(
              exec,
              `INSERT INTO credential_metadata ${columns}
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [...values, input.edge_ordinal, meta.created_at, meta.updated_at],
            ),
      );
      const created = await credentials.findById(meta.id);
      if (!created) throw new Error('credentials.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM credential_metadata WHERE id = ?', [id]);
      return row ? mapCredential(row) : null;
    },

    update: async (id, patch) => {
      const set = setParts({
        label: patch.label,
        status: patch.status,
        ferrum_credential_id: patch.ferrum_credential_id,
        rotated_from_id: patch.rotated_from_id,
      });
      if (set) {
        await execute(
          exec,
          `UPDATE credential_metadata SET ${set.sql}, updated_at = ? WHERE id = ?`,
          [...set.params, nowIso(), id],
        );
      }
      return credentials.findById(id);
    },

    updateIfStatus: async (id, expected, patch) => {
      const set = setParts({
        label: patch.label,
        status: patch.status,
        ferrum_credential_id: patch.ferrum_credential_id,
        rotated_from_id: patch.rotated_from_id,
      });
      if (!set) {
        // An empty patch is only a guarded read; it must not touch updated_at.
        const row = await queryOne(
          exec,
          'SELECT * FROM credential_metadata WHERE id = ? AND status = ?',
          [id, expected],
        );
        return row ? mapCredential(row) : null;
      }

      const matched = await execute(
        exec,
        `UPDATE credential_metadata SET ${set.sql}, updated_at = ? WHERE id = ? AND status = ?`,
        [...set.params, nowIso(), id, expected],
      );
      // Zero matched rows is a genuine lost race; see `users.updateIfMatches`
      // for why it is not re-read with an ordinary SELECT.
      return matched > 0 ? credentials.findById(id) : null;
    },

    list: async (filter, options) => {
      const where = credentialWhere(filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM credential_metadata${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM credential_metadata${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapCredential), total };
    },

    listByConsumer: async (ferrumConsumerId, type, statuses) => {
      const where = new SqlWhereBuilder()
        .always('ferrum_consumer_id = ?', ferrumConsumerId)
        .add(type, 'credential_type = ?', type ?? null)
        .addIn('status', statuses)
        .build();
      // Append order.
      const rows = await queryAll(
        exec,
        `SELECT * FROM credential_metadata${where.sql}
          ORDER BY edge_ordinal ASC, created_at ASC, id ASC`,
        where.params,
      );
      return rows.map(mapCredential);
    },

    findByFingerprint: async (fingerprint) => {
      const row = await queryOne(exec, 'SELECT * FROM credential_metadata WHERE fingerprint = ?', [
        fingerprint,
      ]);
      return row ? mapCredential(row) : null;
    },

    count: async (filter) => {
      const where = credentialWhere(filter).build();
      return queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM credential_metadata${where.sql}`,
        where.params,
      );
    },

    countByApplications: async (applicationIds, status) =>
      countByApplication(exec, 'credential_metadata', applicationIds, status),

    delete: async (id) =>
      (await execute(exec, 'DELETE FROM credential_metadata WHERE id = ?', [id])) > 0,
  };

  /* ── consumers ──────────────────────────────────────────────────────── */

  const consumers: ConsumerRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('A gateway consumer already exists for this user', () =>
        execute(
          exec,
          `INSERT INTO consumers
             (id, user_id, application_id, namespace, ferrum_consumer_id, ferrum_username,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.user_id,
            input.application_id ?? null,
            input.namespace,
            input.ferrum_consumer_id,
            input.ferrum_username,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const created = await consumers.findById(meta.id);
      if (!created) throw new Error('consumers.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM consumers WHERE id = ?', [id]);
      return row ? mapConsumer(row) : null;
    },

    findByUserAndNamespace: async (userId, namespace, applicationId = null) => {
      const where = new SqlWhereBuilder()
        .always('user_id = ?', userId)
        .always('namespace = ?', namespace)
        .addScope('application_id', applicationId)
        .build();
      const row = await queryOne(exec, `SELECT * FROM consumers${where.sql}`, where.params);
      return row ? mapConsumer(row) : null;
    },

    findByFerrumId: async (ferrumConsumerId) => {
      const row = await queryOne(exec, 'SELECT * FROM consumers WHERE ferrum_consumer_id = ?', [
        ferrumConsumerId,
      ]);
      return row ? mapConsumer(row) : null;
    },

    update: async (id, patch) => {
      const set = setParts({
        ferrum_consumer_id: patch.ferrum_consumer_id,
        ferrum_username: patch.ferrum_username,
        namespace: patch.namespace,
      });
      if (set) {
        await mapSqlConflict('A gateway consumer already exists for this user', () =>
          execute(exec, `UPDATE consumers SET ${set.sql}, updated_at = ? WHERE id = ?`, [
            ...set.params,
            nowIso(),
            id,
          ]),
        );
      }
      return consumers.findById(id);
    },

    list: async (filter, options) => {
      const where = new SqlWhereBuilder()
        .add(filter.user_id, 'user_id = ?', filter.user_id ?? null)
        .add(filter.namespace, 'namespace = ?', filter.namespace ?? null)
        .addScope('application_id', filter.application_id)
        .build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM consumers${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM consumers${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapConsumer), total };
    },

    listReferences: async (options) => {
      const cursor = options.before;
      const rows = await queryAll(exec, consumerReferencesSql(cursor !== undefined), [
        options.namespace,
        ...(cursor ? [cursor.created_at, cursor.created_at, cursor.created_at, cursor.id] : []),
        page(options).limit,
      ]);
      return rows.map(mapConsumer);
    },

    delete: async (id) => (await execute(exec, 'DELETE FROM consumers WHERE id = ?', [id])) > 0,
  };

  /* ── gatewayIdentities ──────────────────────────────────────────────── */

  const IDENTITY_CLAIM = upsertSql(
    dialect,
    'gateway_identities',
    [
      'id',
      'user_id',
      'namespace',
      'ferrum_username',
      'ferrum_consumer_id',
      'created_at',
      'updated_at',
    ],
    'namespace, ferrum_username',
    ['user_id', 'ferrum_consumer_id', 'updated_at'],
  );

  const gatewayIdentities: GatewayIdentityRepo = {
    claim: async (input) => {
      // The conflict target is the identity's name, not the row id: a second
      // claim on the same name moves the registration to its new owner and
      // keeps the row, so there is never more than one owner on record.
      const now = nowIso();
      await execute(exec, IDENTITY_CLAIM, [
        newId(),
        input.user_id,
        input.namespace,
        input.ferrum_username,
        input.ferrum_consumer_id,
        now,
        now,
      ]);
      const claimed = await gatewayIdentities.findByUsername(
        input.namespace,
        input.ferrum_username,
      );
      if (!claimed) {
        throw new Error('gatewayIdentities.claim: row vanished immediately after upsert');
      }
      return claimed;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM gateway_identities WHERE id = ?', [id]);
      return row ? mapGatewayIdentity(row) : null;
    },

    findByUsername: async (namespace, ferrumUsername) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM gateway_identities WHERE namespace = ? AND ferrum_username = ?',
        [namespace, ferrumUsername],
      );
      return row ? mapGatewayIdentity(row) : null;
    },

    listByUser: async (userId, namespace) => {
      const rows = await queryAll(
        exec,
        `SELECT * FROM gateway_identities WHERE user_id = ? AND namespace = ?
         ORDER BY created_at ASC, id ASC`,
        [userId, namespace],
      );
      return rows.map(mapGatewayIdentity);
    },

    bindConsumer: async (id, ferrumConsumerId) => {
      await execute(
        exec,
        'UPDATE gateway_identities SET ferrum_consumer_id = ?, updated_at = ? WHERE id = ?',
        [ferrumConsumerId, nowIso(), id],
      );
      return gatewayIdentities.findById(id);
    },

    delete: async (id) =>
      (await execute(exec, 'DELETE FROM gateway_identities WHERE id = ?', [id])) > 0,
  };

  /* ── threads ────────────────────────────────────────────────────────── */

  const threads: ThreadRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await execute(
        exec,
        `INSERT INTO message_threads
           (id, subject, api_id, created_by, participant_a, participant_b, last_message_at,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          meta.id,
          input.subject,
          input.api_id ?? null,
          input.created_by,
          input.participant_a,
          input.participant_b ?? null,
          input.last_message_at ?? null,
          meta.created_at,
          meta.updated_at,
        ],
      );
      const created = await threads.findById(meta.id);
      if (!created) throw new Error('threads.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM message_threads WHERE id = ?', [id]);
      return row ? mapThread(row) : null;
    },

    list: async (filter, options) => {
      const builder = new SqlWhereBuilder();
      if (filter.participant_user_id !== undefined) {
        // Seats only — `created_by` is provenance, not membership. See
        // `ThreadFilter.participant_user_id`.
        builder.always(
          '(participant_a = ? OR participant_b = ?)',
          filter.participant_user_id,
          filter.participant_user_id,
        );
      }
      if (filter.platform_or_participant_user_id !== undefined) {
        builder.always(
          '(participant_b IS NULL OR participant_a = ? OR participant_b = ?)',
          filter.platform_or_participant_user_id,
          filter.platform_or_participant_user_id,
        );
      }
      builder.add(filter.api_id, 'api_id = ?', filter.api_id ?? null);
      builder.addSearch(filter.q, ['subject']);
      const where = builder.build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM message_threads${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM message_threads${where.sql}
         ORDER BY coalesce(last_message_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapThread), total };
    },

    findExisting: async (participantA, participantB, apiId) => {
      const row = await queryOne(
        exec,
        `SELECT * FROM message_threads
         WHERE ${nullSafeEq(dialect, 'api_id')}
           AND ((participant_a = ? AND ${nullSafeEq(dialect, 'participant_b')})
             OR (${nullSafeEq(dialect, 'participant_a')} AND participant_b = ?))
         ORDER BY created_at DESC LIMIT 1`,
        [apiId, participantA, participantB, participantB, participantA],
      );
      return row ? mapThread(row) : null;
    },

    listPlatformByParticipants: async (participantIds) => {
      if (participantIds.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT * FROM message_threads
         WHERE api_id IS NULL AND participant_b IS NULL
           AND participant_a IN (${placeholders(participantIds.length)})
         ORDER BY created_at DESC, id DESC`,
        participantIds,
      );
      return rows.map(mapThread);
    },

    touchLastMessage: async (threadId, at) => {
      await execute(
        exec,
        'UPDATE message_threads SET last_message_at = ?, updated_at = ? WHERE id = ?',
        [at, nowIso(), threadId],
      );
    },
  };

  /* ── messages ───────────────────────────────────────────────────────── */

  const messages: MessageRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await execute(
        exec,
        `INSERT INTO messages
           (id, thread_id, sender_user_id, body, broadcast, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          meta.id,
          input.thread_id,
          input.sender_user_id,
          input.body,
          encodeBool(input.broadcast ?? false),
          meta.created_at,
          meta.updated_at,
        ],
      );
      const created = await messages.findById(meta.id);
      if (!created) throw new Error('messages.create: row vanished immediately after insert');
      return created;
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM messages WHERE id = ?', [id]);
      return row ? mapMessage(row) : null;
    },

    listByThread: async (threadId, options) => {
      const where = threadMessagesWhere(threadId, options?.before);
      const { limit, offset } = page(options);
      const direction = options?.newest_first === true ? 'DESC' : 'ASC';
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM messages${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM messages${where.sql}
         ORDER BY created_at ${direction}, id ${direction} LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapMessage), total };
    },

    listNewest: async (threadId, options) => {
      const where = threadMessagesWhere(threadId, options?.before);
      const { limit } = page(options);
      // One row past the window answers "is there more?" without a count.
      const rows = await queryAll(
        exec,
        `SELECT * FROM messages${where.sql}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...where.params, limit + 1],
      );
      return { items: rows.slice(0, limit).map(mapMessage), has_more: rows.length > limit };
    },

    findLatestByThreads: async (threadIds) => {
      if (threadIds.length === 0) return [];
      const rows = await queryAll(exec, latestMessagesSql(threadIds.length), threadIds);
      return rows.map(mapMessage);
    },

    countByThread: async (threadId) =>
      queryCount(exec, 'SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?', [threadId]),

    countBySenderSince: async (senderUserId, sinceIso) =>
      queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM messages
          WHERE sender_user_id = ? AND created_at >= ? AND broadcast = 0`,
        [senderUserId, sinceIso],
      ),
  };

  /* ── notifications ──────────────────────────────────────────────────── */

  const notifications: NotificationRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await execute(
        exec,
        `INSERT INTO notifications
           (id, user_id, type, title, body, link, read_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          meta.id,
          input.user_id,
          input.type,
          input.title,
          input.body,
          input.link ?? null,
          input.read_at ?? null,
          meta.created_at,
          meta.updated_at,
        ],
      );
      const created = await notifications.findById(meta.id);
      if (!created) throw new Error('notifications.create: row vanished immediately after insert');
      return created;
    },

    createMany: async (inputs) => {
      if (inputs.length === 0) return [];
      return inTransaction(async (tx) => {
        const rows = inputs.map(notificationValues);
        const stored = new Map<string, NotificationRecord>();
        for (const batch of insertBatches(rows)) {
          await execute(
            tx,
            `INSERT INTO notifications (${NOTIFICATION_COLUMNS})
             VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
            batch.flat(),
          );
          const found = await queryAll(
            tx,
            `SELECT * FROM notifications WHERE id IN (${batch.map(() => '?').join(', ')})`,
            batch.map((row) => row[0]),
          );
          for (const row of found) {
            const record = mapNotification(row);
            stored.set(record.id, record);
          }
        }
        // The read back answers in any order; the caller gets its own.
        return rows.flatMap((row) => stored.get(row[0]) ?? []);
      });
    },

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM notifications WHERE id = ?', [id]);
      return row ? mapNotification(row) : null;
    },

    list: async (filter, options) => {
      const builder = new SqlWhereBuilder().always('user_id = ?', filter.user_id);
      if (filter.unread === true) builder.always('read_at IS NULL');
      if (filter.unread === false) builder.always('read_at IS NOT NULL');
      builder.add(filter.type, 'type = ?', filter.type ?? null);
      const where = builder.build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM notifications${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM notifications${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapNotification), total };
    },

    countUnread: async (userId) =>
      queryCount(
        exec,
        'SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND read_at IS NULL',
        [userId],
      ),

    markRead: async (userId, ids, at) => {
      if (ids.length === 0) return 0;
      return execute(
        exec,
        `UPDATE notifications SET read_at = ?, updated_at = ?
         WHERE user_id = ? AND read_at IS NULL AND id IN (${placeholders(ids.length)})`,
        [at, nowIso(), userId, ...ids],
      );
    },

    markAllRead: async (userId, at) =>
      execute(
        exec,
        'UPDATE notifications SET read_at = ?, updated_at = ? WHERE user_id = ? AND read_at IS NULL',
        [at, nowIso(), userId],
      ),

    listUnread: async (userIds, type, link) => {
      if (userIds.length === 0) return [];
      const rows = await queryAll(
        exec,
        `SELECT * FROM notifications
          WHERE type = ? AND link = ? AND read_at IS NULL
            AND user_id IN (${placeholders(userIds.length)})`,
        [type, link, ...userIds],
      );
      return rows.map(mapNotification);
    },

    updateUnread: async (userIds, type, link, content) => {
      if (userIds.length === 0) return 0;
      const at = nowIso();
      return execute(
        exec,
        `UPDATE notifications SET title = ?, body = ?, created_at = ?, updated_at = ?
          WHERE type = ? AND link = ? AND read_at IS NULL
            AND user_id IN (${placeholders(userIds.length)})`,
        [content.title, content.body, at, at, type, link, ...userIds],
      );
    },
  };

  /* ── notificationPreferences ────────────────────────────────────────── */

  // `created_at` is not in the update list: the row records when the account
  // first changed a preference.
  const NOTIFICATION_PREFERENCES_UPSERT = upsertSql(
    dialect,
    'user_notification_preferences',
    ['user_id', 'api_spec_updated_in_app', 'api_spec_updated_email', 'created_at', 'updated_at'],
    'user_id',
    ['api_spec_updated_in_app', 'api_spec_updated_email', 'updated_at'],
  );

  const notificationPreferences: NotificationPreferenceRepo = {
    find: async (userId) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM user_notification_preferences WHERE user_id = ?',
        [userId],
      );
      return row ? mapNotificationPreferences(row) : null;
    },

    findManyByUsers: async (userIds) => {
      if (userIds.length === 0) return [];
      return (
        await queryAll(
          exec,
          `SELECT * FROM user_notification_preferences
            WHERE user_id IN (${placeholders(userIds.length)})`,
          userIds,
        )
      ).map(mapNotificationPreferences);
    },

    upsert: async (userId, preferences) => {
      const at = nowIso();
      await execute(exec, NOTIFICATION_PREFERENCES_UPSERT, [
        userId,
        encodeBool(preferences.api_spec_updated_in_app),
        encodeBool(preferences.api_spec_updated_email),
        at,
        at,
      ]);
      const saved = await notificationPreferences.find(userId);
      if (!saved) throw new Error('notificationPreferences.upsert: row vanished after write');
      return saved;
    },
  };

  /* ── emailOutbox ────────────────────────────────────────────────────── */

  const PINNED_OUTBOX_ID_TAKEN = 'An outbox entry with that id already exists';

  const emailOutbox: EmailOutboxRepo = {
    cancelForReleasedAddress: async (email) =>
      inTransaction(async (tx) => {
        const rows = await queryAll(
          tx,
          `SELECT id, status FROM email_outbox
           WHERE lower(to_email) = ? AND status IN ('pending', 'sending') FOR UPDATE`,
          [email.trim().toLowerCase()],
        );
        if (rows.some((row) => row.status === 'sending')) {
          throw new NexusError('CONFLICT', 'Email delivery is in progress; retry after it settles');
        }
        if (rows.length === 0) return 0;
        return execute(
          tx,
          `UPDATE email_outbox SET status = 'failed', next_attempt_at = NULL,
           last_error = 'address-released', updated_at = ?, generation = ?
           WHERE id IN (${placeholders(rows.length)}) AND status = 'pending'`,
          [nowIso(), newId(), ...rows.map((row) => text(row.id))],
        );
      }),

    enqueue: async (input) =>
      inTransaction(async (tx) => {
        const key = input.idempotency_key ?? null;
        if (key !== null) {
          const existing = await queryOne(
            tx,
            'SELECT * FROM email_outbox WHERE idempotency_key = ?',
            [key],
          );
          if (existing) return { entry: mapOutbox(existing), created: false };
        }
        const eligible =
          !input.recipient_user_id ||
          (await lockEmailRecipient(tx, input.recipient_user_id, input.to_email));
        const meta = stamps({ id: input.id });
        const insertSql = `INSERT INTO email_outbox
               (id, to_email, priority, recipient_user_id, subject, body_html, body_text,
                status, attempts, next_attempt_at, last_error, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`;
        const params = [
          meta.id,
          input.to_email,
          input.priority ?? OUTBOX_PRIORITY.normal,
          input.recipient_user_id ?? null,
          input.subject,
          input.body_html,
          input.body_text,
          eligible ? 'pending' : 'failed',
          eligible ? (input.next_attempt_at ?? meta.created_at) : null,
          eligible ? null : 'recipient-address-changed',
          key,
          meta.created_at,
          meta.updated_at,
        ];
        if (key === null) {
          await execute(tx, insertSql, params);
          const entry = await queryOne(tx, 'SELECT * FROM email_outbox WHERE id = ?', [meta.id]);
          if (!entry) throw new Error('emailOutbox.enqueue: row vanished immediately after insert');
          return { entry: mapOutbox(entry), created: true };
        }

        // Losing the idempotency-key race must not be an error (issue #332):
        // inside a transaction a failed INSERT aborts PostgreSQL's transaction
        // outright, so a catch-and-re-read cannot run, and MySQL's re-read saw
        // the transaction's REPEATABLE READ snapshot, from before the winner
        // committed. So the insert yields to the key instead of failing on it.
        // MySQL spells that `ON DUPLICATE KEY UPDATE id = id` rather than
        // `INSERT IGNORE`, which would also downgrade a NOT NULL, length or
        // CHECK violation to a warning and write an adjusted row. Under
        // CLIENT_FOUND_ROWS its affected-row count cannot say which way the
        // upsert went, so the id of the row that now holds the key does.
        await mapSqlConflict(PINNED_OUTBOX_ID_TAKEN, () =>
          execute(
            tx,
            exec.dialect === 'pg'
              ? `${insertSql} ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
                 DO NOTHING`
              : `${insertSql} ON DUPLICATE KEY UPDATE id = id`,
            params,
          ),
        );
        // A locking read, so MySQL sees the latest committed winner rather than
        // the snapshot; PostgreSQL's READ COMMITTED gives every statement a
        // fresh snapshot already.
        const row = await queryOne(
          tx,
          `SELECT * FROM email_outbox WHERE idempotency_key = ?${
            exec.dialect === 'mysql' ? ' FOR SHARE' : ''
          }`,
          [key],
        );
        if (!row) {
          // Only a primary-key collision on a pinned id leaves no row for the
          // key: MySQL's upsert yields to any unique key, not just this one.
          // (PostgreSQL's names its conflict target, so it raised instead.)
          throw new NexusError('CONFLICT', PINNED_OUTBOX_ID_TAKEN);
        }
        const entry = mapOutbox(row);
        return { entry, created: entry.id === meta.id };
      }),

    findById: async (id) => {
      const row = await queryOne(exec, 'SELECT * FROM email_outbox WHERE id = ?', [id]);
      return row ? mapOutbox(row) : null;
    },

    findByIdempotencyKey: async (key) => {
      const row = await queryOne(exec, 'SELECT * FROM email_outbox WHERE idempotency_key = ?', [
        key,
      ]);
      return row ? mapOutbox(row) : null;
    },

    claimDue: async (now, limit) =>
      inTransaction(async (tx) => {
        // Lock the recipient before the outbox row, in address release's order.
        // A CAS below resolves competing claims; the account write fences inserts
        // and claims even when no matching outbox row existed at release's scan.
        // It names the generation read here: a rival may have claimed the row and
        // rescheduled it since, so `pending` alone would undo that backoff.
        const candidates = await queryAll(
          tx,
          `SELECT * FROM email_outbox
           WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY priority DESC, ${
             exec.dialect === 'pg' ? 'next_attempt_at ASC NULLS FIRST' : 'next_attempt_at ASC'
           }, created_at ASC, id ASC LIMIT ?`,
          [now, Math.max(1, Math.floor(limit))],
        );
        const claimed: EmailOutboxRecord[] = [];
        for (const row of candidates) {
          const entry = mapOutbox(row);
          const eligible =
            !entry.recipient_user_id ||
            (await lockEmailRecipient(tx, entry.recipient_user_id, entry.to_email));
          const changed = await execute(
            tx,
            `UPDATE email_outbox SET status = ?, next_attempt_at = ?, attempts = attempts + 1,
             updated_at = ?, generation = ?, last_error = ?
             WHERE id = ? AND generation = ? AND status = 'pending'
               AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
            [
              eligible ? 'sending' : 'failed',
              eligible ? entry.next_attempt_at : null,
              nowIso(),
              newId(),
              eligible ? entry.last_error : 'recipient-address-changed',
              entry.id,
              entry.generation,
              now,
            ],
          );
          if (!eligible || changed === 0) continue;
          const current = await queryOne(tx, 'SELECT * FROM email_outbox WHERE id = ?', [entry.id]);
          if (current) claimed.push(mapOutbox(current));
        }
        return claimed;
      }),

    beginDelivery: async (entry, at) =>
      (await execute(
        exec,
        `UPDATE email_outbox SET updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'sending'`,
        [at, entry.id, entry.generation],
      )) > 0,

    // Every settling write moves the row out of `sending`, so a matching row
    // always changes and MySQL's CLIENT_FOUND_ROWS count is still an ownership
    // signal.
    markSent: async (entry, at) =>
      (await execute(
        exec,
        `UPDATE email_outbox SET status = 'sent', next_attempt_at = NULL, last_error = NULL,
           updated_at = ? WHERE id = ? AND generation = ? AND status = 'sending'`,
        [at, entry.id, entry.generation],
      )) > 0,

    reschedule: async (entry, nextAttemptAt, lastError) =>
      (await execute(
        exec,
        `UPDATE email_outbox SET status = 'pending', next_attempt_at = ?, last_error = ?,
           updated_at = ? WHERE id = ? AND generation = ? AND status = 'sending'`,
        [nextAttemptAt, lastError, nowIso(), entry.id, entry.generation],
      )) > 0,

    markFailed: async (entry, lastError) =>
      (await execute(
        exec,
        `UPDATE email_outbox SET status = 'failed', next_attempt_at = NULL, last_error = ?,
           updated_at = ? WHERE id = ? AND generation = ? AND status = 'sending'`,
        [lastError, nowIso(), entry.id, entry.generation],
      )) > 0,

    releaseStale: async (olderThan) =>
      execute(
        exec,
        `UPDATE email_outbox SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending' AND updated_at <= ?`,
        [nowIso(), nowIso(), olderThan],
      ),

    list: async (filter, options) => {
      const where = new SqlWhereBuilder()
        .add(filter.status, 'status = ?', filter.status ?? null)
        .add(filter.to_email, 'lower(to_email) = ?', (filter.to_email ?? '').toLowerCase())
        .build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM email_outbox${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM email_outbox${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapOutbox), total };
    },
  };

  /* ── gatewayTeardownJobs ────────────────────────────────────────────── */

  const gatewayTeardownJobs: GatewayTeardownJobRepo = {
    upsertPending: async (userId, requestedBy, now) =>
      inTransaction(async (tx) => {
        // Keep the upsert and returned ownership token in one transaction.
        // The affectedRows count of an upsert is never an ownership signal.
        await execute(
          tx,
          upsertSql(
            dialect,
            'gateway_teardown_jobs',
            [
              'id',
              'user_id',
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'requested_by',
              'created_at',
              'updated_at',
              'completed_at',
              'generation',
            ],
            'user_id',
            [
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'requested_by',
              'updated_at',
              'completed_at',
              'generation',
            ],
          ),
          [newId(), userId, 'pending', 0, now, null, requestedBy, now, now, null, newId()],
        );
        const row = await queryOne(tx, 'SELECT * FROM gateway_teardown_jobs WHERE user_id = ?', [
          userId,
        ]);
        if (!row) {
          throw new Error(
            'gatewayTeardownJobs.upsertPending: row vanished immediately after upsert',
          );
        }
        return mapTeardownJob(row);
      }),

    findByUser: async (userId) => {
      const row = await queryOne(exec, 'SELECT * FROM gateway_teardown_jobs WHERE user_id = ?', [
        userId,
      ]);
      return row ? mapTeardownJob(row) : null;
    },

    list: async (filter, options) => {
      const where = new SqlWhereBuilder()
        .add(filter.status, 'status = ?', filter.status ?? null)
        .addIn('status', filter.statuses)
        .build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM gateway_teardown_jobs${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM gateway_teardown_jobs${where.sql}
         ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapTeardownJob), total };
    },

    claimDue: async (now, limit) =>
      inTransaction(async (tx) => {
        const ids = (
          await queryAll(
            tx,
            `SELECT id FROM gateway_teardown_jobs
             WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
             ORDER BY ${nullsFirstAsc('next_attempt_at')}, created_at ASC
             LIMIT ?${FOR_UPDATE_SKIP_LOCKED}`,
            [now, Math.max(1, Math.floor(limit))],
          )
        ).map((row) => text(row.id));
        if (ids.length === 0) return [];
        await execute(
          tx,
          `UPDATE gateway_teardown_jobs
           SET status = 'sending', attempts = attempts + 1, updated_at = ?, generation = ?,
               completed_at = NULL
           WHERE id IN (${placeholders(ids.length)}) AND status = 'pending'`,
          [nowIso(), newId(), ...ids],
        );
        const rows = await queryAll(
          tx,
          `SELECT * FROM gateway_teardown_jobs WHERE id IN (${placeholders(ids.length)})`,
          ids,
        );
        return rows.map(mapTeardownJob);
      }),

    claimPending: async (job) => {
      const generation = newId();
      const at = nowIso();
      // A matching row always changes status and token, including with MySQL
      // CLIENT_FOUND_ROWS. Upsert affectedRows is never an ownership signal.
      const changed = await execute(
        exec,
        `UPDATE gateway_teardown_jobs
         SET status = 'sending', attempts = attempts + 1, updated_at = ?, generation = ?,
             completed_at = NULL
         WHERE id = ? AND generation = ? AND status = 'pending'`,
        [at, generation, job.id, job.generation],
      );
      return changed > 0
        ? {
            ...job,
            generation,
            status: 'sending',
            attempts: job.attempts + 1,
            updated_at: at,
            completed_at: null,
          }
        : null;
    },

    markDone: async (job, at) =>
      (await execute(
        exec,
        `UPDATE gateway_teardown_jobs
         SET status = 'done', next_attempt_at = NULL, last_error = NULL, completed_at = ?,
             updated_at = ? WHERE id = ? AND generation = ? AND status = 'sending'`,
        [at, at, job.id, job.generation],
      )) > 0,

    // A renewal in the claim's own millisecond changes nothing; it still
    // counts, because MySQL reports matched rows (CLIENT_FOUND_ROWS).
    renewClaim: async (job, at) =>
      (await execute(
        exec,
        `UPDATE gateway_teardown_jobs SET updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'sending'`,
        [at, job.id, job.generation],
      )) > 0,

    reschedule: async (job, nextAttemptAt, lastError) =>
      (await execute(
        exec,
        `UPDATE gateway_teardown_jobs
         SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?,
             completed_at = NULL WHERE id = ? AND generation = ? AND status = 'sending'`,
        [nextAttemptAt, lastError, nowIso(), job.id, job.generation],
      )) > 0,

    releaseStale: async (olderThan) =>
      execute(
        exec,
        `UPDATE gateway_teardown_jobs SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending' AND updated_at <= ?`,
        [nowIso(), nowIso(), olderThan],
      ),

    deleteByUser: async (userId) =>
      (await execute(exec, 'DELETE FROM gateway_teardown_jobs WHERE user_id = ?', [userId])) > 0,

    deleteClaimed: async (job) =>
      (await execute(
        exec,
        "DELETE FROM gateway_teardown_jobs WHERE id = ? AND generation = ? AND status = 'sending'",
        [job.id, job.generation],
      )) > 0,
  };

  /* ── accountRecoveryJobs ────────────────────────────────────────────── */

  const accountRecoveryJobs: AccountRecoveryJobRepo = {
    upsertPending: async (userId, now) =>
      inTransaction(async (tx) => {
        // Keep the upsert and returned ownership token in one transaction.
        // The affectedRows count of an upsert is never an ownership signal.
        await execute(
          tx,
          upsertSql(
            dialect,
            'account_recovery_jobs',
            [
              'id',
              'user_id',
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'unblocked_at',
              'created_at',
              'updated_at',
              'generation',
            ],
            'user_id',
            [
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'unblocked_at',
              'updated_at',
              'generation',
            ],
          ),
          [newId(), userId, 'pending', 0, now, null, null, now, now, newId()],
        );
        const row = await queryOne(tx, 'SELECT * FROM account_recovery_jobs WHERE user_id = ?', [
          userId,
        ]);
        if (!row) {
          throw new Error(
            'accountRecoveryJobs.upsertPending: row vanished immediately after upsert',
          );
        }
        return mapAccountRecoveryJob(row);
      }),

    findByUser: async (userId) => {
      const row = await queryOne(exec, 'SELECT * FROM account_recovery_jobs WHERE user_id = ?', [
        userId,
      ]);
      return row ? mapAccountRecoveryJob(row) : null;
    },

    claimDue: async (now, limit) =>
      inTransaction(async (tx) => {
        const ids = (
          await queryAll(
            tx,
            `SELECT id FROM account_recovery_jobs
             WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
             ORDER BY ${nullsFirstAsc('next_attempt_at')}, created_at ASC
             LIMIT ?${FOR_UPDATE_SKIP_LOCKED}`,
            [now, Math.max(1, Math.floor(limit))],
          )
        ).map((row) => text(row.id));
        if (ids.length === 0) return [];
        await execute(
          tx,
          `UPDATE account_recovery_jobs
           SET status = 'sending', attempts = attempts + 1, updated_at = ?, generation = ?
           WHERE id IN (${placeholders(ids.length)}) AND status = 'pending'`,
          [nowIso(), newId(), ...ids],
        );
        const rows = await queryAll(
          tx,
          `SELECT * FROM account_recovery_jobs WHERE id IN (${placeholders(ids.length)})`,
          ids,
        );
        return rows.map(mapAccountRecoveryJob);
      }),

    claimPending: async (job) => {
      const generation = newId();
      const at = nowIso();
      // A matching row always changes status and token, including with MySQL
      // CLIENT_FOUND_ROWS. Upsert affectedRows is never an ownership signal.
      const changed = await execute(
        exec,
        `UPDATE account_recovery_jobs
         SET status = 'sending', attempts = attempts + 1, updated_at = ?, generation = ?
         WHERE id = ? AND generation = ? AND status = 'pending'`,
        [at, generation, job.id, job.generation],
      );
      return changed > 0
        ? {
            ...job,
            generation,
            status: 'sending',
            attempts: job.attempts + 1,
            updated_at: at,
          }
        : null;
    },

    deleteClaimed: async (job) =>
      (await execute(
        exec,
        "DELETE FROM account_recovery_jobs WHERE id = ? AND generation = ? AND status = 'sending'",
        [job.id, job.generation],
      )) > 0,

    reschedule: async (job, nextAttemptAt, lastError) =>
      (await execute(
        exec,
        `UPDATE account_recovery_jobs
         SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'sending'`,
        [nextAttemptAt, lastError, nowIso(), job.id, job.generation],
      )) > 0,

    markUnblocked: async (job, at) =>
      (await execute(
        exec,
        `UPDATE account_recovery_jobs SET unblocked_at = ?, updated_at = ?
         WHERE id = ? AND generation = ? AND unblocked_at IS NULL`,
        [at, nowIso(), job.id, job.generation],
      )) > 0,

    releaseStale: async (olderThan) =>
      execute(
        exec,
        `UPDATE account_recovery_jobs SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending' AND updated_at <= ?`,
        [nowIso(), nowIso(), olderThan],
      ),
  };

  /* ── accessGatewayJobs ──────────────────────────────────────────────── */

  const accessGatewayJobs: AccessGatewayJobRepo = {
    upsertClaimed: async (input, now) =>
      inTransaction(async (tx) => {
        // Keep the upsert and returned ownership token in one transaction.
        // The affectedRows count of an upsert is never an ownership signal.
        await execute(
          tx,
          upsertSql(
            dialect,
            'access_gateway_jobs',
            [
              'id',
              'generation',
              'kind',
              'subject_id',
              'api_id',
              'user_id',
              'application_id',
              'requested_by',
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'created_at',
              'updated_at',
            ],
            'subject_id',
            [
              'generation',
              'kind',
              'api_id',
              'user_id',
              'application_id',
              'requested_by',
              'status',
              'attempts',
              'next_attempt_at',
              'last_error',
              'updated_at',
            ],
          ),
          [
            newId(),
            newId(),
            input.kind,
            input.subject_id,
            input.api_id,
            input.user_id,
            input.application_id,
            input.requested_by,
            'sending',
            0,
            now,
            null,
            now,
            now,
          ],
        );
        const row = await queryOne(tx, 'SELECT * FROM access_gateway_jobs WHERE subject_id = ?', [
          input.subject_id,
        ]);
        if (!row) {
          throw new Error('accessGatewayJobs.upsertClaimed: row vanished immediately after upsert');
        }
        return mapAccessGatewayJob(row);
      }),

    findBySubject: async (subjectId) => {
      const row = await queryOne(exec, 'SELECT * FROM access_gateway_jobs WHERE subject_id = ?', [
        subjectId,
      ]);
      return row ? mapAccessGatewayJob(row) : null;
    },

    claimDue: async (now, limit) =>
      inTransaction(async (tx) => {
        const ids = (
          await queryAll(
            tx,
            `SELECT id FROM access_gateway_jobs
             WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
             ORDER BY ${nullsFirstAsc('next_attempt_at')}, created_at ASC
             LIMIT ?${FOR_UPDATE_SKIP_LOCKED}`,
            [now, Math.max(1, Math.floor(limit))],
          )
        ).map((row) => text(row.id));
        if (ids.length === 0) return [];
        await execute(
          tx,
          `UPDATE access_gateway_jobs
           SET status = 'sending', attempts = attempts + 1, updated_at = ?, generation = ?
           WHERE id IN (${placeholders(ids.length)}) AND status = 'pending'`,
          [nowIso(), newId(), ...ids],
        );
        const rows = await queryAll(
          tx,
          `SELECT * FROM access_gateway_jobs WHERE id IN (${placeholders(ids.length)})`,
          ids,
        );
        return rows.map(mapAccessGatewayJob);
      }),

    deleteClaimed: async (job) =>
      (await execute(
        exec,
        "DELETE FROM access_gateway_jobs WHERE id = ? AND generation = ? AND status = 'sending'",
        [job.id, job.generation],
      )) > 0,

    reschedule: async (job, nextAttemptAt, lastError) =>
      (await execute(
        exec,
        `UPDATE access_gateway_jobs
         SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?
         WHERE id = ? AND generation = ? AND status = 'sending'`,
        [nextAttemptAt, lastError, nowIso(), job.id, job.generation],
      )) > 0,

    releaseStale: async (olderThan) =>
      execute(
        exec,
        `UPDATE access_gateway_jobs SET status = 'pending', next_attempt_at = ?, updated_at = ?
         WHERE status = 'sending' AND updated_at <= ?`,
        [nowIso(), nowIso(), olderThan],
      ),

    deleteBySubject: async (subjectId) =>
      (await execute(exec, 'DELETE FROM access_gateway_jobs WHERE subject_id = ?', [subjectId])) >
      0,
  };

  /* ── auditLogs ──────────────────────────────────────────────────────── */

  const auditLogs: AuditLogRepo = {
    create: async (input) => {
      const meta = stamps(input);
      await execute(
        exec,
        `INSERT INTO audit_logs
           (id, actor_user_id, actor_role, action, target_type, target_id, details_json, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          meta.id,
          input.actor_user_id ?? null,
          input.actor_role ?? null,
          input.action,
          input.target_type,
          input.target_id ?? null,
          encodeJson(input.details ?? {}) ?? '{}',
          input.ip ?? null,
          meta.created_at,
        ],
      );
      const row = await queryOne(exec, 'SELECT * FROM audit_logs WHERE id = ?', [meta.id]);
      if (!row) throw new Error('auditLogs.create: row vanished immediately after insert');
      return mapAuditLog(row);
    },

    list: async (filter, options) => {
      const where = auditWhere(dialect, filter).build();
      const { limit, offset } = page(options);
      const total = await queryCount(
        exec,
        `SELECT COUNT(*) AS cnt FROM audit_logs${where.sql}`,
        where.params,
      );
      const rows = await queryAll(
        exec,
        `SELECT * FROM audit_logs${where.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        [...where.params, limit, offset],
      );
      return { items: rows.map(mapAuditLog), total };
    },

    count: async (filter) => {
      const where = auditWhere(dialect, filter).build();
      return queryCount(exec, `SELECT COUNT(*) AS cnt FROM audit_logs${where.sql}`, where.params);
    },
  };

  /* ── settings ───────────────────────────────────────────────────────── */

  // `key` is a reserved word in MySQL and not in PostgreSQL; the double quotes
  // are rewritten to backticks by formatSql for the MySQL driver.
  const SETTINGS_UPSERT = upsertSql(
    dialect,
    'app_settings',
    ['"key"', 'value_json', 'encrypted', 'created_at', 'updated_at'],
    '"key"',
    ['value_json', 'encrypted', 'updated_at'],
  );

  const settings: SettingRepo = {
    get: async (key) => {
      const row = await queryOne(exec, 'SELECT * FROM app_settings WHERE "key" = ?', [key]);
      return row ? mapSetting(row) : null;
    },

    set: async (key, value, encrypted = false) => {
      const at = nowIso();
      await execute(exec, SETTINGS_UPSERT, [
        key,
        JSON.stringify(value ?? null),
        encodeBool(encrypted),
        at,
        at,
      ]);
      const stored = await settings.get(key);
      if (!stored) throw new Error('settings.set: row vanished immediately after upsert');
      return stored;
    },

    setMany: async (entries) => {
      if (entries.length === 0) return;
      await inTransaction(async (tx) => {
        const at = nowIso();
        for (const entry of entries) {
          await execute(tx, SETTINGS_UPSERT, [
            entry.key,
            JSON.stringify(entry.value ?? null),
            encodeBool(entry.encrypted),
            at,
            at,
          ]);
        }
      });
    },

    delete: async (key) =>
      (await execute(exec, 'DELETE FROM app_settings WHERE "key" = ?', [key])) > 0,

    all: async () =>
      (await queryAll(exec, 'SELECT * FROM app_settings ORDER BY "key" ASC')).map(mapSetting),
  };

  /* ── emailTemplates ─────────────────────────────────────────────────── */

  const TEMPLATE_UPSERT = upsertSql(
    dialect,
    'email_templates',
    ['id', '"key"', 'subject', 'body_html', 'body_text', 'created_at', 'updated_at'],
    '"key"',
    ['subject', 'body_html', 'body_text', 'updated_at'],
  );

  const emailTemplates: EmailTemplateRepo = {
    get: async (key) => {
      const row = await queryOne(exec, 'SELECT * FROM email_templates WHERE "key" = ?', [key]);
      return row ? mapEmailTemplate(row) : null;
    },

    upsert: async (key, value) => {
      const at = nowIso();
      await execute(exec, TEMPLATE_UPSERT, [
        newId(),
        key,
        value.subject,
        value.body_html,
        value.body_text,
        at,
        at,
      ]);
      const stored = await emailTemplates.get(key);
      if (!stored) throw new Error('emailTemplates.upsert: row vanished immediately after upsert');
      return stored;
    },

    list: async () =>
      (await queryAll(exec, 'SELECT * FROM email_templates ORDER BY "key" ASC')).map(
        mapEmailTemplate,
      ),

    delete: async (key) =>
      (await execute(exec, 'DELETE FROM email_templates WHERE "key" = ?', [key])) > 0,
  };

  /* ── verificationTokens ─────────────────────────────────────────────── */

  const verificationTokens: VerificationTokenRepo = {
    claimIssue: async (userId, purpose, issuedAt, notBefore) => {
      const insertSql =
        exec.dialect === 'pg'
          ? `INSERT INTO email_token_issue_claims (user_id, purpose, issued_at)
             VALUES (?, ?, ?) ON CONFLICT (user_id, purpose) DO NOTHING`
          : `INSERT IGNORE INTO email_token_issue_claims (user_id, purpose, issued_at)
             VALUES (?, ?, ?)`;
      if ((await execute(exec, insertSql, [userId, purpose, issuedAt])) > 0) return true;
      return (
        (await execute(
          exec,
          `UPDATE email_token_issue_claims SET issued_at = ?
           WHERE user_id = ? AND purpose = ? AND issued_at <= ?`,
          [issuedAt, userId, purpose, notBefore],
        )) > 0
      );
    },

    create: async (input) => {
      const meta = stamps(input);
      await mapSqlConflict('Verification token collision', () =>
        execute(
          exec,
          `INSERT INTO email_verification_tokens
             (id, user_id, token_hash, purpose, expires_at, used_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            meta.id,
            input.user_id,
            input.token_hash,
            input.purpose,
            input.expires_at,
            input.used_at ?? null,
            meta.created_at,
            meta.updated_at,
          ],
        ),
      );
      const row = await queryOne(exec, 'SELECT * FROM email_verification_tokens WHERE id = ?', [
        meta.id,
      ]);
      if (!row) throw new Error('verificationTokens.create: row vanished immediately after insert');
      return mapVerificationToken(row);
    },

    findByTokenHash: async (tokenHash, purpose) => {
      const row = await queryOne(
        exec,
        'SELECT * FROM email_verification_tokens WHERE token_hash = ? AND purpose = ?',
        [tokenHash, purpose],
      );
      return row ? mapVerificationToken(row) : null;
    },

    findLatestLiveForUser: async (userId, purpose, now) => {
      const row = await queryOne(
        exec,
        `SELECT * FROM email_verification_tokens
          WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [userId, purpose, now],
      );
      return row ? mapVerificationToken(row) : null;
    },

    markUsed: async (id, at) =>
      (await execute(
        exec,
        'UPDATE email_verification_tokens SET used_at = ?, updated_at = ? WHERE id = ? AND used_at IS NULL',
        [at, nowIso(), id],
      )) > 0,

    deleteForUser: async (userId, purpose) =>
      purpose === undefined
        ? execute(exec, 'DELETE FROM email_verification_tokens WHERE user_id = ?', [userId])
        : execute(exec, 'DELETE FROM email_verification_tokens WHERE user_id = ? AND purpose = ?', [
            userId,
            purpose,
          ]),

    deleteExpired: async (now) =>
      execute(exec, 'DELETE FROM email_verification_tokens WHERE expires_at <= ?', [now]),
  };

  /* ── leases ─────────────────────────────────────────────────────────── */

  const leases: LeaseRepo = {
    acquire: async (key, owner, expiresAt, now) => {
      assertLeaseKeyLength(key);
      const stamp = nowIso();
      if (dialect === 'pg') {
        // One statement, so "is it free?" and the claim cannot be split by
        // another writer. `DO UPDATE … WHERE` skips the update — and reports
        // zero rows — while the current holder's lease is still live.
        return (
          (await execute(
            exec,
            `INSERT INTO edge_leases ("key", owner, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT ("key") DO UPDATE
               SET owner = EXCLUDED.owner,
                   expires_at = EXCLUDED.expires_at,
                   updated_at = EXCLUDED.updated_at
               WHERE edge_leases.expires_at <= ?`,
            [key, owner, expiresAt, stamp, stamp, now],
          )) > 0
        );
      }
      // MySQL cannot do this in one statement. `mysql2` connects with the
      // CLIENT_FOUND_ROWS flag, under which an `ON DUPLICATE KEY UPDATE` that
      // leaves a live lease exactly as it was still reports one affected row —
      // the flag makes "found" and "changed" indistinguishable, so a
      // conditional upsert would claim every lease. Two statements whose counts
      // cannot lie instead: `INSERT IGNORE` reports a row only when the key was
      // free, and the UPDATE can only match an expired row, which it always
      // changes. A release landing between the two reads as a refusal, and the
      // caller simply polls again.
      const inserted = await execute(
        exec,
        'INSERT IGNORE INTO edge_leases ("key", owner, expires_at, created_at, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?)',
        [key, owner, expiresAt, stamp, stamp],
      );
      if (inserted > 0) return true;
      return (
        (await execute(
          exec,
          'UPDATE edge_leases SET owner = ?, expires_at = ?, updated_at = ? ' +
            'WHERE "key" = ? AND expires_at <= ?',
          [owner, expiresAt, stamp, key, now],
        )) > 0
      );
    },

    release: async (key, owner) =>
      (await execute(exec, 'DELETE FROM edge_leases WHERE "key" = ? AND owner = ?', [key, owner])) >
      0,

    renew: async (key, owner, expiresAt) =>
      (await execute(
        exec,
        'UPDATE edge_leases SET expires_at = ?, updated_at = ? WHERE "key" = ? AND owner = ?',
        [expiresAt, nowIso(), key, owner],
      )) > 0,

    // An UPDATE rather than a SELECT: the row lock it takes lasts until the
    // caller's transaction ends, so an `acquire` from another instance blocks
    // until this holder has committed instead of taking the key between the
    // check and the commit. The count is honest on both dialects — PostgreSQL
    // reports matched rows, and `mysql2` connects with CLIENT_FOUND_ROWS, under
    // which an UPDATE that leaves `updated_at` as it was still counts its row.
    verify: async (key, owner) =>
      (await execute(exec, 'UPDATE edge_leases SET updated_at = ? WHERE "key" = ? AND owner = ?', [
        nowIso(),
        key,
        owner,
      ])) > 0,

    deleteExpired: async (now) =>
      execute(exec, 'DELETE FROM edge_leases WHERE expires_at <= ?', [now]),
  };

  return {
    users,
    userIdentities,
    emailProofs,
    passwordLocks,
    organizations,
    sessions,
    apis,
    apiSpecs,
    apiSpecChanges,
    apiPlugins,
    apiGatewayPlugins,
    apiViewers,
    applications,
    accessRequests,
    grants,
    credentials,
    consumers,
    gatewayIdentities,
    threads,
    messages,
    notifications,
    notificationPreferences,
    emailOutbox,
    gatewayTeardownJobs,
    accountRecoveryJobs,
    accessGatewayJobs,
    auditLogs,
    settings,
    emailTemplates,
    verificationTokens,
    leases,
  };
}

/* ── The store shell ────────────────────────────────────────────────────── */

/**
 * Everything a concrete SQL adapter must supply. `postgres/index.ts` and
 * `mysql/index.ts` implement exactly this and nothing else — connection setup,
 * the schema (base schema and forward migrations), and the driver's native
 * transaction primitive.
 */
export interface SqlStoreBackend {
  /** Reported as {@link NexusStore.driver}. */
  readonly driver: DbDriver;
  /** Executor bound to the connection pool, used outside transactions. */
  readonly pool: SqlExecutor;
  init(): Promise<void>;
  migrate(options?: SchemaOptions): Promise<void>;
  close(): Promise<void>;
  healthCheck(): Promise<StoreHealth>;
  /**
   * Check out a dedicated connection, `BEGIN`, run `fn` on it, then `COMMIT`
   * on resolve or `ROLLBACK` on reject, releasing the connection either way.
   *
   * The transaction must be finished — committed or rolled back — by the time
   * the returned promise settles, so the shell can simply call this again to
   * retry a body the engine rejected for contention.
   */
  withTransaction<T>(fn: (exec: SqlExecutor) => Promise<T>): Promise<T>;
  /**
   * Whether an error out of {@link withTransaction} is this engine saying the
   * transaction was rolled back for contention and should be run again — an
   * InnoDB deadlock victim, a PostgreSQL serialization failure. The shell
   * retries those and translates the terminal case; see
   * `adapters/transaction-retry.ts`.
   */
  isRetryableTransactionError(error: unknown): boolean;
}

/**
 * A {@link NexusStore} over a {@link SqlStoreBackend}.
 *
 * Two behaviours are worth calling out, both of them deliberate fidelity to the
 * contract documented at the top of `db/store.ts`:
 *
 * **Transaction bodies are serialised.** A pool could happily run several
 * transactions at once, but the store contract promises the sqlite adapter's
 * observable behaviour — one body at a time — and services are entitled to rely
 * on it. A promise queue, the same shape the sqlite adapter uses, provides it;
 * it also makes it impossible for a burst of transactions to exhaust the pool.
 *
 * **A nested `transaction()` joins the outer one.** The store handed to a
 * transaction body is scoped to that connection, and calling `transaction()` on
 * *it* simply invokes the callback with itself rather than opening a second
 * transaction (which the drivers would either reject or silently flatten).
 *
 * **A body the engine rolled back for contention is run again.** Serialising
 * bodies orders one store object's transactions; it says nothing about the
 * other instances sharing the database, and an InnoDB deadlock or a PostgreSQL
 * serialization failure between two of them used to surface as a `500` with
 * the body's work lost. The retry happens inside this store's queue slot, so
 * ordering is unchanged, and a body that cannot commit within the budget fails
 * as `CONFLICT` rather than leaking a driver error. Bodies must therefore be
 * re-runnable — see `adapters/transaction-retry.ts`.
 */
class SqlStore implements NexusStore {
  readonly driver: DbDriver;

  readonly users: UserRepo;
  readonly userIdentities: UserIdentityRepo;
  readonly emailProofs: EmailProofRepo;
  readonly passwordLocks: PasswordLockRepo;
  readonly organizations: OrganizationRepo;
  readonly sessions: SessionRepo;
  readonly apis: ApiRepo;
  readonly apiSpecs: ApiSpecRepo;
  readonly apiSpecChanges: ApiSpecChangeRepo;
  readonly apiPlugins: ApiPluginRepo;
  readonly apiGatewayPlugins: ApiGatewayPluginRepo;
  readonly apiViewers: ApiViewerRepo;
  readonly applications: ApplicationRepo;
  readonly accessRequests: AccessRequestRepo;
  readonly grants: GrantRepo;
  readonly credentials: CredentialRepo;
  readonly consumers: ConsumerRepo;
  readonly gatewayIdentities: GatewayIdentityRepo;
  readonly threads: ThreadRepo;
  readonly messages: MessageRepo;
  readonly notifications: NotificationRepo;
  readonly notificationPreferences: NotificationPreferenceRepo;
  readonly emailOutbox: EmailOutboxRepo;
  readonly gatewayTeardownJobs: GatewayTeardownJobRepo;
  readonly accountRecoveryJobs: AccountRecoveryJobRepo;
  readonly accessGatewayJobs: AccessGatewayJobRepo;
  readonly auditLogs: AuditLogRepo;
  readonly settings: SettingRepo;
  readonly emailTemplates: EmailTemplateRepo;
  readonly verificationTokens: VerificationTokenRepo;
  readonly leases: LeaseRepo;

  private readonly backend: SqlStoreBackend;

  /** Non-null only for a store scoped to an open transaction. */
  private readonly scoped: SqlExecutor | null;

  /** Serialises `transaction` bodies; see the class docblock. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(backend: SqlStoreBackend, scoped: SqlExecutor | null) {
    this.backend = backend;
    this.scoped = scoped;
    this.driver = backend.driver;

    const exec = scoped ?? backend.pool;
    const runner: SqlTransactionRunner = scoped
      ? (fn) => fn(scoped)
      : (fn) => this.runInTransaction(fn);
    const repos = createSqlRepos(exec, runner);

    this.users = repos.users;
    this.userIdentities = repos.userIdentities;
    this.emailProofs = repos.emailProofs;
    this.passwordLocks = repos.passwordLocks;
    this.organizations = repos.organizations;
    this.sessions = repos.sessions;
    this.apis = repos.apis;
    this.apiSpecs = repos.apiSpecs;
    this.apiSpecChanges = repos.apiSpecChanges;
    this.apiPlugins = repos.apiPlugins;
    this.apiGatewayPlugins = repos.apiGatewayPlugins;
    this.apiViewers = repos.apiViewers;
    this.applications = repos.applications;
    this.accessRequests = repos.accessRequests;
    this.grants = repos.grants;
    this.credentials = repos.credentials;
    this.consumers = repos.consumers;
    this.gatewayIdentities = repos.gatewayIdentities;
    this.threads = repos.threads;
    this.messages = repos.messages;
    this.notifications = repos.notifications;
    this.notificationPreferences = repos.notificationPreferences;
    this.emailOutbox = repos.emailOutbox;
    this.gatewayTeardownJobs = repos.gatewayTeardownJobs;
    this.accountRecoveryJobs = repos.accountRecoveryJobs;
    this.accessGatewayJobs = repos.accessGatewayJobs;
    this.auditLogs = repos.auditLogs;
    this.settings = repos.settings;
    this.emailTemplates = repos.emailTemplates;
    this.verificationTokens = repos.verificationTokens;
    this.leases = repos.leases;
  }

  init(): Promise<void> {
    return this.backend.init();
  }

  migrate(options?: SchemaOptions): Promise<void> {
    return this.backend.migrate(options);
  }

  close(): Promise<void> {
    return this.backend.close();
  }

  healthCheck(): Promise<StoreHealth> {
    return this.backend.healthCheck();
  }

  transaction<T>(fn: (tx: NexusStore) => Promise<T>, options?: TransactionOptions): Promise<T> {
    if (this.scoped) return fn(this);
    // Captured before the queue, in the caller's context: the leases it holds
    // fence the transaction, and a retried body re-checks them on every run.
    const body = fenceTransactionBody<NexusStore, T>(fn);
    return this.runInTransaction((exec) => body(new SqlStore(this.backend, exec)), options);
  }

  private runInTransaction<T>(
    fn: (exec: SqlExecutor) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    if (this.scoped) return fn(this.scoped);
    const run = (): Promise<T> =>
      runWithTransactionRetry(() => this.backend.withTransaction(fn), {
        driver: this.driver,
        retryable: (error) => this.backend.isRetryableTransactionError(error),
        ...(options?.retry === false ? { retry: false } : {}),
      });
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** Wrap a backend into the {@link NexusStore} the service layer consumes. */
export function createSqlStore(backend: SqlStoreBackend): NexusStore {
  return new SqlStore(backend, null);
}
