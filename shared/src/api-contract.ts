/**
 * Request/response DTOs for every endpoint of the Nexus HTTP API.
 *
 * Both sides of the wire import these: `server/src/routes/*` validates into
 * them with zod, and `web/src/lib/api.ts` types its client against them. Every
 * route in the design doc's "HTTP API" section has an entry here, in the same
 * order.
 */

import { ROLE_ORDER, type RegistrableRole, type Role } from './roles.js';
import type { ApiAgents } from './agents.js';
import type { ErrorCode } from './error-codes.js';
import type {
  AuthPluginType,
  EmailTemplateKey,
  HttpMethod,
  SpecEnforcementLevel,
} from './constants.js';
import type {
  AccessRequest,
  AccessRequestStatus,
  Api,
  ApiSpecChangeEntry,
  ApiSpecSummary,
  ApiStatus,
  ApiTimeouts,
  ApiViewer,
  ApiVisibility,
  AppHealth,
  Application,
  ApplicationStatus,
  ApplicationSummary,
  AuditLog,
  BrandingSettings,
  CaptchaEnforcement,
  CaptchaProvider,
  CaptchaPublicConfig,
  CatalogApi,
  CorsConfigRequest,
  CredentialMetadata,
  CredentialType,
  EdgeHealth,
  EmailTemplate,
  GatewayReconciliationReport,
  GatewaySettings,
  GatewayTeardownOutcome,
  GatewayTeardownState,
  Grant,
  GrantStatus,
  IsoTimestamp,
  Message,
  MessagePage,
  MessageThread,
  MessageThreadDetail,
  Notification,
  NotificationPreferences,
  NotificationType,
  Organization,
  RateLimitConfig,
  RegistrationSettings,
  SmtpSettings,
  SpecDiff,
  ThemePreference,
  User,
  UserStatus,
  Uuid,
} from './entities.js';
import type { ApiPlugin, ApiPluginTrigger } from './plugins.js';
import type {
  LoginPolicy,
  SsoProviderAdminView,
  SsoProviderSettings,
  SsoProviderSummary,
  UserIdentity,
} from './sso.js';

/* ── Envelopes ──────────────────────────────────────────────────────────── */

/** Query parameters accepted by every list endpoint. */
export interface ListQuery {
  /**
   * Page size; clamped to `[1, MAX_PAGE_SIZE]`, defaults to `DEFAULT_PAGE_SIZE`.
   * `GET /api/users`, `/api/apis`, `/api/grants` and `/api/credentials` also
   * accept `0`, which answers with `total` and no items.
   */
  limit?: number;
  /** Zero-based row offset. */
  offset?: number;
}

/** Standard list response envelope: the page plus the unpaginated total. */
export interface Paginated<T> {
  items: T[];
  /** Total number of rows matching the filters, ignoring limit/offset. */
  total: number;
}

/** Body of every non-2xx response. */
export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    /** Field-level validation issues or provider error context. */
    details?: unknown;
  };
}

/** Response for mutations that return nothing but success. */
export interface OkResponse {
  ok: true;
}

/* ── Health ─────────────────────────────────────────────────────────────── */

/** `GET /api/health` */
export type HealthResponse = AppHealth;

/** `GET /api/health/edge` */
export type EdgeHealthResponse = EdgeHealth;

/* ── Auth ───────────────────────────────────────────────────────────────── */

/** `POST /api/auth/register` */
export interface RegisterRequest {
  email: string;
  password: string;
  display_name: string;
  /** Ignored for the very first account, which always becomes `super_admin`. */
  role: RegistrableRole;
  company?: string | null;
  phone?: string | null;
  /** Vendor CAPTCHA token; required when CAPTCHA is enabled. */
  captcha_token?: string;
  /**
   * Out-of-band bootstrap secret, **required** while the portal has no active
   * `super_admin` — see `bootstrap_required` on {@link BrandingResponse}.
   *
   * That registration is seated as the portal's `super_admin`, so it has to
   * prove it comes from the operator: the value is the server's
   * `NEXUS_BOOTSTRAP_TOKEN`, or the per-process token printed in the startup
   * log when that variable is unset. Ignored once a super admin exists.
   */
  bootstrap_token?: string;
}

/** `POST /api/auth/register` */
export interface RegisterResponse {
  user: User;
  /** True when a verification email was enqueued and sign-in is blocked until used. */
  email_verification_required: boolean;
}

/** `POST /api/auth/login` */
export interface LoginRequest {
  email: string;
  password: string;
  captcha_token?: string;
}

/** `POST /api/auth/login` — sets the session + CSRF cookies. */
export interface LoginResponse {
  user: User;
  /** Value the client must echo in the `X-Nexus-CSRF` header. */
  csrf_token: string;
  expires_at: IsoTimestamp;
}

/** `POST /api/auth/logout` */
export type LogoutResponse = OkResponse;

/** `GET /api/auth/me` — also the shape used to bootstrap the SPA. */
export interface MeResponse {
  user: User;
  csrf_token: string;
  expires_at: IsoTimestamp;
  /** Convenience flags derived from the role, so the SPA does not re-derive them. */
  capabilities: Capabilities;
}

/** Role-derived permission flags surfaced to the SPA for nav filtering. */
export interface Capabilities {
  can_publish_apis: boolean;
  can_review_access_requests: boolean;
  can_manage_users: boolean;
  can_manage_settings: boolean;
  can_view_audit_log: boolean;
  can_use_god_mode: boolean;
}

/** `POST /api/auth/verify-email` */
export interface VerifyEmailRequest {
  token: string;
}

/** `POST /api/auth/verify-email` */
export interface VerifyEmailResponse {
  verified: boolean;
  user: User;
}

/** `POST /api/auth/resend-verification` */
export interface ResendVerificationRequest {
  email: string;
}

/**
 * `POST /api/auth/resend-verification`
 *
 * Always `{ ok: true }`, on the same anti-enumeration contract as
 * {@link ForgotPasswordResponse}: unknown, disabled, already-verified and
 * throttled all look identical.
 */
export type ResendVerificationResponse = OkResponse;

/** `POST /api/auth/forgot-password` */
export interface ForgotPasswordRequest {
  email: string;
}

/**
 * `POST /api/auth/forgot-password`
 *
 * Always `{ ok: true }`, with the same status and body whether the address has
 * an account, belongs to a disabled one, or was asked for again inside the
 * resend throttle. The response is deliberately not a signal.
 */
export type ForgotPasswordResponse = OkResponse;

/** `POST /api/auth/reset-password` */
export interface ResetPasswordRequest {
  token: string;
  new_password: string;
}

/**
 * `POST /api/auth/reset-password`
 *
 * On success every session of the account has been terminated, so the caller
 * must sign in again with the new password.
 */
export type ResetPasswordResponse = OkResponse;

/** `GET /api/auth/captcha` — public widget configuration. */
export type CaptchaConfigResponse = CaptchaPublicConfig;

/* ── Single sign-on ─────────────────────────────────────────────────────── */

/**
 * Whether the sign-in page offers the email-and-password form.
 *
 * `break_glass` means the policy is `sso_only` but the operator set
 * `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN=true`: the form works for `super_admin`
 * accounts only, and the SPA tucks it away behind a link.
 */
export type PasswordLoginAvailability = 'enabled' | 'break_glass' | 'disabled';

/** `GET /api/auth/sso` — what the sign-in and registration pages offer. */
export interface SsoPublicConfigResponse {
  policy: LoginPolicy;
  password_login: PasswordLoginAvailability;
  /** False under `sso_only`; the founding registration is still accepted. */
  registration_enabled: boolean;
  /** Enabled providers, in configuration order. Empty under `local_only`. */
  providers: SsoProviderSummary[];
}

/** `GET /api/admin/sso` */
export interface SsoAdminSettingsResponse {
  policy: LoginPolicy;
  /** Lower-case domains an SSO email address must belong to; empty allows any. */
  allowed_email_domains: string[];
  /**
   * Disable the account — and queue the gateway revocation every disable
   * does — when a sign-in's claims no longer map to any role.
   */
  deprovision_on_access_loss: boolean;
  /** `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN`; environment-only, reported for visibility. */
  break_glass_local_login: boolean;
  providers: SsoProviderAdminView[];
  /**
   * Stored providers whose id `NEXUS_OIDC_PROVIDERS` now also declares. The
   * environment one is in force; the stored one is ignored until it is removed.
   */
  shadowed_provider_ids: string[];
  /**
   * Opaque tokens for the stored settings this response shows, one per part a
   * save replaces: `policy` covers `policy`, `allowed_email_domains` and
   * `deprovision_on_access_loss`; `providers` the settings-sourced provider
   * list, their stored client secrets and the environment provider ids. Send
   * them back as {@link UpdateSsoSettingsRequest.expected_revision}
   * so a save made from an out-of-date page is refused instead of overwriting
   * another administrator's change.
   */
  revision: SsoSettingsRevision;
}

/** See {@link SsoAdminSettingsResponse.revision}. */
export interface SsoSettingsRevision {
  policy: string;
  providers: string;
}

/** One provider in {@link UpdateSsoSettingsRequest.providers}. */
export interface SsoProviderInput extends SsoProviderSettings {
  /**
   * Write-only; stored AES-256-GCM encrypted. Omit to keep the stored secret,
   * `null` to clear it (a public client that authenticates with PKCE alone).
   * Required (a value or `null`) when `issuer` or `client_id` changes on a
   * provider that holds a stored secret.
   */
  client_secret?: string | null;
}

/**
 * `PUT /api/admin/sso` (`super_admin` only) — omitted fields are untouched.
 *
 * `providers`, when present, replaces the whole list of settings-sourced
 * providers; a provider left out is removed together with its secret.
 * Environment providers are never part of it.
 */
export interface UpdateSsoSettingsRequest {
  policy?: LoginPolicy;
  allowed_email_domains?: string[];
  deprovision_on_access_loss?: boolean;
  providers?: SsoProviderInput[];
  /**
   * The {@link SsoAdminSettingsResponse.revision} the edit was based on. A part
   * named here whose stored settings changed since is refused with
   * `409 CONFLICT` and nothing is saved. Omit a part (or the field) to skip
   * the check for it.
   */
  expected_revision?: Partial<SsoSettingsRevision>;
}

/** `PUT /api/admin/sso` */
export type UpdateSsoSettingsResponse = SsoAdminSettingsResponse;

/** `GET /api/users/:id/identities` and `GET /api/users/me/identities` */
export interface ListUserIdentitiesResponse {
  items: UserIdentity[];
}

/**
 * `POST /api/auth/sso/:provider/link` (session, CSRF) — begin linking the
 * signed-in account to a provider. The SPA navigates the browser to
 * `location`; the callback links whatever identity signs in there to this
 * account, whatever its email address says.
 */
export interface StartSsoLinkResponse {
  location: string;
}

/** `DELETE /api/users/:id/identities/:identityId` */
export type UnlinkUserIdentityResponse = OkResponse;

/* ── Users & organizations ──────────────────────────────────────────────── */

/** `GET /api/users/me` */
export interface GetMeUserResponse {
  user: User;
}

/** `PATCH /api/users/me` — profile self-service. */
export interface UpdateMeRequest {
  display_name?: string;
  company?: string | null;
  phone?: string | null;
  /** Required when `new_password` is supplied. */
  current_password?: string;
  new_password?: string;
}

/** `PATCH /api/users/me` */
export type UpdateMeResponse = GetMeUserResponse;

/** `GET /api/users/me/notification-preferences` */
export interface GetNotificationPreferencesResponse {
  preferences: NotificationPreferences;
}

/** `PATCH /api/users/me/notification-preferences` — only the fields sent change. */
export type UpdateNotificationPreferencesRequest = Partial<NotificationPreferences>;

/** `PATCH /api/users/me/notification-preferences` */
export type UpdateNotificationPreferencesResponse = GetNotificationPreferencesResponse;

/** `GET /api/users` (admin) */
export interface ListUsersQuery extends ListQuery {
  role?: Role;
  status?: UserStatus;
  org_id?: Uuid;
  /** Case-insensitive substring match on email or display name. */
  q?: string;
}

/** `GET /api/users` (admin) */
export interface ListUsersResponse extends Paginated<User> {
  /**
   * Disabled accounts whose gateway credentials have not been revoked yet,
   * across the whole portal rather than this page. Anything above zero means
   * revocation is outstanding: queued/backed-off (`pending`) or in flight
   * (`sending`), including claims awaiting crash recovery. `done` is excluded.
   */
  pending_gateway_teardowns: number;
}

/** `GET /api/users/:id` (admin) */
export interface GetUserResponse {
  user: User;
  /** Outstanding or completed gateway revocation; `null` when there is none. */
  gateway_teardown: GatewayTeardownState | null;
}

/** `PATCH /api/users/:id` (admin) — role and status management. */
export interface UpdateUserRequest {
  role?: Role;
  status?: UserStatus;
  org_id?: Uuid | null;
  display_name?: string;
}

/** `PATCH /api/users/:id` (admin) */
export interface UpdateUserResponse {
  user: User;
  /**
   * Present only when this request disabled the account. `pending` means the
   * portal account is off but the gateway credentials are still being revoked
   * in the background — the operation is not complete.
   */
  gateway_teardown?: GatewayTeardownOutcome;
}

/** `POST /api/users/:id/release-address` (super admin, session and CSRF). */
export interface ReleaseUserAddressRequest {
  /** Confirm the disabled account's current address to avoid a stale action. */
  email: string;
}

export interface ReleaseUserAddressResponse {
  /** Retained disabled account, now at a reserved non-deliverable address. */
  user: User;
}

/** `POST /api/users/:id/gateway-teardown/retry` (admin) */
export interface RetryGatewayTeardownResponse {
  gateway_teardown: GatewayTeardownOutcome;
  /** The job after the attempt: `done` on success, still `pending` otherwise. */
  job: GatewayTeardownState | null;
}

/** `GET /api/organizations` (admin) */
export interface ListOrganizationsQuery extends ListQuery {
  /** Case-insensitive organization-name search. */
  q?: string;
}

/** `GET /api/organizations` (admin) */
export type ListOrganizationsResponse = Paginated<Organization>;

/** `GET /api/organizations/:id` (admin) */
export interface GetOrganizationResponse {
  organization: Organization;
}

/** `POST /api/organizations` (admin) */
export interface CreateOrganizationRequest {
  name: string;
  description?: string | null;
}

/** `POST /api/organizations` (admin) */
export interface CreateOrganizationResponse {
  organization: Organization;
}

/** `PATCH /api/organizations/:id` (admin). An empty body changes nothing. */
export interface UpdateOrganizationRequest {
  name?: string;
  description?: string | null;
}

/** `PATCH /api/organizations/:id` (admin) */
export interface UpdateOrganizationResponse {
  organization: Organization;
}

/* ── Catalog ────────────────────────────────────────────────────────────── */

/** `GET /api/catalog` */
export interface CatalogListQuery extends ListQuery {
  /** Case-insensitive substring match on name, slug or description. */
  q?: string;
  /** Only APIs that accept access requests. */
  requestable?: boolean;
  visibility?: ApiVisibility;
  owner_user_id?: Uuid;
}

/**
 * `GET /api/catalog` — each row's `access_state` is the caller's relationship
 * to that API: `owner`, `granted`, `pending`, `denied`, `revoked`, `open`
 * (approval not required) or `none` (requestable, no grant or request).
 */
export type CatalogListResponse = Paginated<CatalogApi>;

/** `GET /api/catalog/:slug` */
export interface CatalogDetailResponse {
  api: CatalogApi;
  /** Metadata for the current spec revision; `null` when none is published. */
  spec: ApiSpecSummary | null;
  /** The caller's open access request for this API, when one exists. */
  my_request: AccessRequest | null;
  /**
   * The caller's active grant for this API, when one exists.
   *
   * An **account-wide representative**: the account's own grant, or else one
   * held by any of its applications. It is what admits the caller to a private
   * API's documentation, not the state of any one identity — the access form
   * reads {@link CatalogIdentityAccessResponse} for that.
   */
  my_grant: Grant | null;
}

/** `GET /api/catalog/:slug/access?application_id` */
export interface CatalogIdentityAccessQuery {
  /**
   * One of the caller's own applications, or the literal `account`
   * (`ACCOUNT_IDENTITY_SCOPE`, and the default when absent) for the account
   * itself.
   */
  application_id?: Uuid;
}

/**
 * `GET /api/catalog/:slug/access` — one identity's standing on one API.
 *
 * The per-identity counterpart of `my_request`/`my_grant`: grants and pending
 * requests are separate per `(api, account, application)`, so "may this
 * identity ask?" is answered from this identity's own rows, never from a row
 * another of the account's identities holds.
 */
export interface CatalogIdentityAccessResponse {
  /** The identity described; `null` for the account itself. */
  application: ApplicationSummary | null;
  /** This identity's newest request for the API, any status; `null` when none. */
  request: AccessRequest | null;
  /** This identity's active grant for the API; `null` when none. */
  grant: Grant | null;
}

/** `GET /api/catalog/:slug/spec` — the normalized document plus its metadata. */
export interface CatalogSpecResponse {
  api_id: Uuid;
  version: string;
  /**
   * JSON or YAML text normalized to use gateway servers throughout, with the
   * gateway credential declared as a security scheme on every served operation
   * (unless the declaration would push the document past the size limit; see
   * `docs/api.md`).
   */
  raw_spec: string;
  /** `application/json` or `application/yaml`, matching `raw_spec`. */
  content_type: string;
  parsed_title: string | null;
  parsed_version: string | null;
}

/**
 * `GET /api/catalog/:slug/changes` — what each published revision changed,
 * newest first. `limit` is clamped to `MAX_SPEC_CHANGE_PAGE_SIZE`.
 */
export type CatalogSpecChangesQuery = ListQuery;

/** `GET /api/catalog/:slug/changes` */
export type CatalogSpecChangesResponse = Paginated<ApiSpecChangeEntry>;

/**
 * `GET /api/catalog/:slug/changes/:revisionId` — what one revision changed
 * against the revision it replaced.
 */
export type CatalogSpecChangeResponse = ApiSpecChangeEntry;

/* ── Publishing (provider) ──────────────────────────────────────────────── */

/** `GET /api/apis/:id/spec` — owner/admin access to the stored original. */
export interface GetApiSpecResponse extends Omit<CatalogSpecResponse, 'raw_spec'> {
  /** The original stored upload (JSON or YAML text), without catalog rewriting. */
  raw_spec: string;
}

/** `GET /api/apis` */
export interface ListApisQuery extends ListQuery {
  /** Restrict to the caller's own APIs (default for providers). */
  mine?: boolean;
  owner_user_id?: Uuid;
  status?: ApiStatus;
  q?: string;
}

/** `GET /api/apis` */
export type ListApisResponse = Paginated<Api>;

/** `POST /api/apis` — publishing creates the Edge proxy and its plugins. */
export interface PublishApiRequest {
  name: string;
  /** URL-safe identifier; the gateway listen path becomes `/<namespace>/<slug>`. */
  slug: string;
  description?: string | null;
  version: string;
  /** Optional override; otherwise the first usable root server URL in the spec is used. */
  upstream_url?: string;
  /** The OpenAPI document as uploaded (JSON or YAML text). */
  spec: string;
  auth_plugin: AuthPluginType;
  requestable: boolean;
  visibility: ApiVisibility;
  rate_limit?: RateLimitConfig | null;
  /**
   * Browser CORS policy; omit or send `null` for no gateway CORS headers.
   * `origins` is accepted as an alias for `allowed_origins` and is normalized
   * before anything is stored. Responses emit `allowed_origins` only.
   */
  cors?: CorsConfigRequest | null;
  /**
   * HTTP methods the gateway accepts. Omit or send `null` to accept every
   * method. `OPTIONS` is added to the list written to the gateway whenever
   * `cors` is set, so a preflight is not rejected before the plugin runs.
   */
  allowed_methods?: HttpMethod[] | null;
  /** Backend timeouts; omit or send `null` to keep the gateway defaults. */
  timeouts?: ApiTimeouts | null;
  /** Trip a circuit breaker on repeated backend failures. Defaults to `false`. */
  circuit_breaker?: boolean;
  /**
   * How much of the uploaded document the gateway enforces. Defaults to
   * `docs_only`; `routes` additionally rejects any path/method the spec does
   * not declare. Bodies are never validated.
   */
  spec_enforcement?: SpecEnforcementLevel;
  /** Requires routes mode, access approval and explicit operation selections. */
  agents?: ApiAgents | null;
}

/** `POST /api/apis` */
export interface PublishApiResponse {
  api: Api;
  spec: ApiSpecSummary;
}

/** `GET /api/apis/:id` */
export interface GetApiResponse {
  api: Api;
  spec: ApiSpecSummary | null;
  /** Counts shown on the provider's API card. */
  stats: ApiStats;
}

/** Aggregate counters for a provider's API. */
export interface ApiStats {
  pending_requests: number;
  active_grants: number;
  total_requests: number;
}

/** `PATCH /api/apis/:id` — safe runtime settings only; the spec has its own route. */
export interface UpdateApiRequest {
  name?: string;
  description?: string | null;
  version?: string;
  upstream_url?: string;
  auth_plugin?: AuthPluginType;
  requestable?: boolean;
  visibility?: ApiVisibility;
  rate_limit?: RateLimitConfig | null;
  /**
   * Replace the CORS policy, or send `null` to remove it from the gateway.
   * `origins` is accepted as an alias for `allowed_origins`; see
   * {@link CorsConfigRequest}.
   */
  cors?: CorsConfigRequest | null;
  /** Replace the method allow-list, or send `null` to accept every method again. */
  allowed_methods?: HttpMethod[] | null;
  /** Replace the backend timeouts, or send `null` to restore the gateway defaults. */
  timeouts?: ApiTimeouts | null;
  circuit_breaker?: boolean;
  /**
   * Switch OpenAPI enforcement on (`routes`) or back off (`docs_only`), which
   * attaches or detaches the gateway's `openapi_validator` accordingly.
   */
  spec_enforcement?: SpecEnforcementLevel;
  /** Requires routes mode, access approval and explicit operation selections. */
  agents?: ApiAgents | null;
  status?: ApiStatus;
  /**
   * Acknowledge that changing `auth_plugin` cuts everyone holding a credential
   * of the outgoing flavour off from **this** API until they issue one of the
   * new flavour.
   *
   * Without it such a change is refused with
   * `409 ACCESS_DISRUPTION_CONFIRMATION_REQUIRED` and nothing is written — a
   * provider cannot break live integrations by accident. With it the change
   * goes ahead and every grantee is notified to issue a matching credential.
   * Their credentials are **not** revoked: a credential belongs to its holder's
   * consumer, not to one API, and it goes on serving every other API of that
   * flavour. Ignored when the PATCH does not move `auth_plugin`.
   */
  confirm_access_disruption?: boolean;
}

/** `PATCH /api/apis/:id` */
export interface UpdateApiResponse {
  api: Api;
  /**
   * Present only after an `auth_plugin` change that left enabled configs of
   * the outgoing plugin associated with the proxy — an operator's, which the portal
   * never replaces or deletes. Those configs still accept the outgoing
   * flavour's credentials on this API, so the change did not invalidate them
   * here; the Edge plugin config ids say which ones to remove.
   */
  outgoing_auth_configs_remaining?: string[];
}

/**
 * `details` of the `409 ACCESS_DISRUPTION_CONFIRMATION_REQUIRED` that refuses
 * an `auth_plugin` change while live callers still depend on the outgoing
 * plugin.
 *
 * `affected_grantees` counts *accounts*, not credentials: every account holding
 * an active grant on this API that also holds at least one live credential of
 * `credential_type`. Those are the integrations the change breaks, and the
 * people the confirmed change notifies. Nothing is revoked on their side.
 */
export interface AccessDisruptionDetails {
  field: 'auth_plugin';
  current_auth_plugin: AuthPluginType;
  requested_auth_plugin: AuthPluginType;
  /** Credential flavour the outgoing plugin accepts, and therefore what stops working here. */
  credential_type: CredentialType;
  affected_grantees: number;
  /** Body field to resend as `true` to carry the change out anyway. */
  confirm_field: 'confirm_access_disruption';
  /**
   * Present only when enabled configs of the outgoing plugin that the portal
   * does not own are attached to the proxy: they go on accepting
   * `credential_type` here after the change, until the gateway operator
   * removes them, so the change does not lock those accounts out yet. The
   * same list {@link UpdateApiResponse.outgoing_auth_configs_remaining} names.
   */
  outgoing_auth_configs_remaining?: string[];
}

/** `DELETE /api/apis/:id` — removes the Edge proxy and its plugins. */
export type DeleteApiResponse = OkResponse;

/** `PUT /api/apis/:id/spec` — publish a new spec revision. */
export interface UpdateApiSpecRequest {
  /** The OpenAPI document as uploaded (JSON or YAML text). */
  spec: string;
  /** Optional new API version label; defaults to the parsed spec version. */
  version?: string;
}

/** `PUT /api/apis/:id/spec` */
export interface UpdateApiSpecResponse {
  api: Api;
  spec: ApiSpecSummary;
}

/* ── Applications ───────────────────────────────────────────────────────── */

/** `GET /api/applications` */
export type ListApplicationsResponse = Paginated<Application>;

/** `GET /api/applications?owner_user_id|status|q` */
export interface ListApplicationsQuery extends ListQuery {
  /** Admin-only: somebody else's. A client always sees their own. */
  owner_user_id?: Uuid;
  /**
   * Only the caller's own, even for an administrator — what an identity
   * picker wants, since nobody may act as somebody else's application.
   */
  mine?: boolean;
  status?: ApplicationStatus;
  /** Case-insensitive substring match on name or description (≤ 200 characters). */
  q?: string;
}

/** `GET /api/applications/:id` */
export interface GetApplicationResponse {
  application: Application;
}

/** `POST /api/applications` */
export interface CreateApplicationRequest {
  name: string;
  description?: string | null;
}

/** `POST /api/applications` */
export interface CreateApplicationResponse {
  application: Application;
}

/**
 * `PATCH /api/applications/:id`
 *
 * Setting `status` to `disabled` refuses **new** access requests, approvals
 * and credentials. It revokes nothing that already exists — an integration
 * that must stop working is deleted, or has its grants revoked.
 */
export interface UpdateApplicationRequest {
  name?: string;
  description?: string | null;
  status?: ApplicationStatus;
}

/** `PATCH /api/applications/:id` */
export interface UpdateApplicationResponse {
  application: Application;
}

/**
 * `DELETE /api/applications/:id` — destructive.
 *
 * Deletes the application's Ferrum consumer first, then the row, whose cascade
 * removes its grants, access requests and credential rows. The counts report
 * what went with it.
 */
export interface DeleteApplicationResponse {
  revoked_grants: number;
  revoked_credentials: number;
}

/**
 * `GET /api/apis/:id/viewers` — who may read this API's documentation.
 *
 * Only a `private` API uses it to keep other accounts out, but the accounts on it
 * can list and open the API whatever its visibility. The list is kept (and
 * readable) for the others so switching visibility does not silently discard it.
 */
export type ListApiViewersResponse = Paginated<ApiViewer>;

/**
 * `POST /api/apis/:id/viewers` — authorize one account to read this API's
 * documentation.
 *
 * Exactly one of `email` or `user_id`. **This is not a grant**: it confers no
 * ACL group, touches no Ferrum consumer and reaches no gateway. An authorized
 * viewer who wants to call the API requests access like anybody else.
 *
 * An address with no portal account is refused rather than stored as a pending
 * invitation — an authorization is attached to an account, not to an address.
 */
export interface AuthorizeApiViewerRequest {
  email?: string | null;
  user_id?: Uuid | null;
  /** Free-text note, e.g. which partner this is. Up to 500 characters. */
  note?: string | null;
}

/** `POST /api/apis/:id/viewers` */
export interface AuthorizeApiViewerResponse {
  viewer: ApiViewer;
}

/** `DELETE /api/apis/:id/viewers/:userId` — withdraw a read authorization. */
export type RevokeApiViewerResponse = OkResponse;

/** `GET /api/apis/:id/revisions` — retained specification history. */
export type ListApiRevisionsResponse = Paginated<ApiSpecSummary>;

/**
 * `GET /api/apis/:id/revisions/:revisionId` — one retained revision's
 * document, in the same shape as `GET /api/apis/:id/spec`.
 */
export type GetApiRevisionResponse = GetApiSpecResponse;

/**
 * `GET /api/apis/:id/revisions/:revisionId/diff` — what rolling back to this
 * revision would change, compared against the current one.
 */
export interface GetApiRevisionDiffResponse {
  diff: SpecDiff;
}

/**
 * `POST /api/apis/:id/spec/diff` — what uploading this document would change,
 * compared against the current revision. Read-only: nothing is stored and
 * nothing reaches the gateway.
 */
export interface DiffApiSpecRequest {
  /** The proposed OpenAPI document as text (JSON or YAML). */
  spec: string;
}

/** `POST /api/apis/:id/spec/diff` */
export interface DiffApiSpecResponse {
  diff: SpecDiff;
}

/**
 * `POST /api/apis/:id/revisions/:revisionId/rollback` — redeploy a retained
 * revision as a **new** revision of the same API.
 *
 * `spec` is the newly created revision, not the one that was restored: history
 * is appended to, never rewritten. The new row's `rolled_back_from_id` names
 * the target.
 */
export interface RollbackApiSpecResponse {
  api: Api;
  spec: ApiSpecSummary;
}

/**
 * `POST /api/apis/:id/restore-gateway` — rebuild the gateway deployment of an
 * API the gateway no longer serves.
 *
 * Non-destructive by contract: the catalog entry, its id, slug, owner,
 * specification history, configured gateway URL and every access grant are
 * kept. The body is empty; everything the rebuild needs is already stored.
 */
export interface RestoreApiGatewayResponse {
  api: Api;
  /** The revision that was redeployed — the current one, never a new row. */
  spec: ApiSpecSummary;
  /** Ferrum proxy id the restore created. */
  proxy_id: string;
}

/** `POST /api/apis/:id/test-consumer` — provider-only sandbox consumer. */
export interface CreateTestConsumerRequest {
  label?: string | null;
}

/**
 * `POST /api/apis/:id/test-consumer` — show-once. The plaintext secret is
 * returned here and nowhere else, ever.
 */
export interface CreateTestConsumerResponse {
  credential: CredentialMetadata;
  /** Edge consumer username, always `nexus-test-<api_id>`. */
  consumer_username: string;
  secret: ShowOnceSecret;
}

/* ── Plugin palette (provider) ──────────────────────────────────────────── */

/**
 * `GET /api/apis/:id/plugins` — every palette plugin currently configured on
 * this API.
 *
 * Only plugins the provider switched on appear; the palette itself is a static
 * catalog (`PROVIDER_PLUGINS`) the SPA already has, so the response carries
 * state, not schema. Owner or admin, like every other provider-side read.
 */
export interface ListApiPluginsResponse {
  plugins: ApiPlugin[];
}

/**
 * `PUT /api/apis/:id/plugins/:name` — create or replace one palette plugin.
 *
 * The body is validated against the descriptor's field specs, so `config`
 * carries **exactly** the keys that plugin declares: Edge's key sets are
 * closed, and an extra key is a `400` from the gateway rather than a no-op.
 */
export interface SetApiPluginRequest {
  /**
   * Defaults to `true`. `false` keeps the gateway config and its association
   * but stops Edge running it, so the provider's settings survive a temporary
   * switch-off.
   */
  enabled?: boolean;
  config: Record<string, unknown>;
  /**
   * Restrict the plugin to some methods and/or a path prefix. Only accepted
   * for a descriptor with `supports_trigger: true`; `null` removes an existing
   * one.
   */
  trigger?: ApiPluginTrigger | null;
}

/** `PUT /api/apis/:id/plugins/:name` */
export interface SetApiPluginResponse {
  plugin: ApiPlugin;
}

/** `DELETE /api/apis/:id/plugins/:name` — detaches and deletes the Edge config. */
export type DeleteApiPluginResponse = OkResponse;

/* ── Usage & backend health ─────────────────────────────────────────────── */

/**
 * `GET /api/apis/:id/usage` — what the gateway currently reports for this
 * API's proxy.
 *
 * ## What this is, and what it deliberately is not
 *
 * Nexus runs no metrics pipeline. This is a **cached read-through** of the two
 * things Ferrum Edge already exposes for a proxy: the Prometheus counters on
 * `GET /metrics` and the runtime state on `GET /admin/metrics`. Consequences a
 * reader must keep in mind:
 *
 * - **Every count is cumulative since the gateway process started**, not "this
 *   month" or "the last hour". Edge exposes no per-proxy time window and Nexus
 *   stores no history, so a restart resets the numbers to zero. Point
 *   Prometheus at Edge if you need rates or retention.
 * - **There are no per-consumer counts.** Edge's request counter is not labelled
 *   by consumer, so "who is using this API" cannot be answered from here.
 * - `available: false` means the request-metrics scrape failed (unreachable,
 *   refused, error status, unparseable body, or no request series for this
 *   proxy), or the API has no proxy yet. `unavailable_code` says which and
 *   `unavailable_reason` explains it. Independent backend state may still be
 *   present. The route still answers `200`.
 */
export interface ApiUsageResponse {
  /** Safe explanation when request measurements are unavailable. */
  unavailable_reason?: string;
  /** Why request measurements are unavailable; present exactly when `available` is false. */
  unavailable_code?: ApiUsageUnavailableCode;
  /** Whether request counters came from a successful gateway metrics scrape. */
  available: boolean;
  /** When Nexus produced this answer (a cached read may be up to 10s older). */
  sampled_at: IsoTimestamp;
  /**
   * `gateway.uptime_seconds` — how far back the cumulative counters reach.
   * Absent when the gateway did not report it.
   */
  gateway_uptime_seconds?: number;
  requests: ApiUsageRequests;
  /**
   * Percentiles interpolated from the gateway's `ferrum_request_duration_ms`
   * histogram buckets, exactly as `histogram_quantile` does: the value is
   * linearly interpolated inside the bucket the quantile falls in, so its
   * accuracy is bounded by that bucket's width, and a quantile landing in the
   * open-ended top bucket is reported as the highest finite bucket bound.
   * `null` when the histogram is empty or was not readable.
   */
  latency_ms: ApiUsageLatency | null;
  backend: ApiUsageBackend;
}

/**
 * Why {@link ApiUsageResponse.available} is `false`.
 *
 * - `no_proxy` — the API has no proxy on the gateway.
 * - `no_series` — the scrape succeeded and holds no request series for this
 *   API's proxy yet.
 * - `unreachable` — the gateway did not answer.
 * - `refused` — the gateway refused the portal's credential on `GET /metrics`.
 *   Ferrum Edge v0.9.17 refuses the portal's namespace-scoped admin token
 *   there; the operator sets `FERRUM_METRICS_BEARER_TOKEN`.
 * - `gateway_error` — any other status, or a body with no readable samples.
 */
export type ApiUsageUnavailableCode =
  'no_proxy' | 'no_series' | 'unreachable' | 'refused' | 'gateway_error';

/** Cumulative request counters for one API's proxy. */
export interface ApiUsageRequests {
  /** Every counted request, summed across methods and status codes. */
  total: number;
  /** Requests grouped by HTTP status class. Non-numeric statuses are dropped. */
  by_status_class: ApiUsageStatusClasses;
  /** `status_code` → count, e.g. `{ '200': 1200, '429': 18 }`. */
  by_status: Record<string, number>;
  /** `method` → count, e.g. `{ GET: 900, POST: 318 }`. */
  by_method: Record<string, number>;
  /** `429`s — the rate limit turning traffic away. */
  rate_limited: number;
  /** `401`s — a missing or invalid credential. */
  unauthorized: number;
  /** `403`s — authenticated, but not in the API's ACL group. */
  forbidden: number;
}

/** Request counts bucketed by HTTP status class. */
export interface ApiUsageStatusClasses {
  '2xx': number;
  '3xx': number;
  '4xx': number;
  '5xx': number;
}

/** Interpolated latency percentiles, in milliseconds. */
export interface ApiUsageLatency {
  p50: number;
  p95: number;
  p99: number;
}

/**
 * How the gateway currently sees this API's backend.
 *
 * - `healthy` — a closed circuit breaker and no ejected target.
 * - `failing` — an open breaker, or a target passive health checking has
 *   ejected.
 * - `recovering` — a half-open breaker probing whether the backend is back.
 * - `unknown` — the gateway reports nothing about this proxy. That is the
 *   normal state for a proxy with no `circuit_breaker` configured, and for one
 *   whose breaker no request has reached since it was enabled (Edge creates
 *   breaker state lazily); it is **not** a claim that the backend is down.
 *   When a backend sample was read, `detail` states the API's saved
 *   `circuit_breaker` setting beside that observation; for an API with no
 *   proxy (`unavailable_code: "no_proxy"`) it says there is nothing to sample.
 * - `unavailable` — the portal could not read the gateway's backend state at
 *   all: unreachable, refused, or unreadable. It says nothing about breakers.
 *   Ferrum Edge v0.9.17 refuses the portal's namespace-scoped admin token on
 *   `GET /admin/metrics`; `detail` names the cause.
 */
export interface ApiUsageBackend {
  status: ApiUsageBackendStatus;
  /** A short human-readable explanation of `status`, or `null`. */
  detail: string | null;
  /** Since when the backend has been in a failing state, when Edge reports it. */
  since?: IsoTimestamp;
}

/** @see {@link ApiUsageBackend} */
export type ApiUsageBackendStatus =
  'healthy' | 'failing' | 'recovering' | 'unknown' | 'unavailable';

/* ── Access requests & grants ───────────────────────────────────────────── */

/** `POST /api/access-requests` */
export interface CreateAccessRequestRequest {
  requested_tools?: string[] | null;
  api_id: Uuid;
  justification: string;
  /**
   * The identity the access is for: one of the caller's applications, or
   * absent/`null` for the account itself.
   *
   * `null` is the default and what every request made before applications
   * existed carries. The application must be the caller's and `active`; an
   * administrator cannot request access as somebody else's application.
   */
  application_id?: Uuid | null;
}

/** `POST /api/access-requests` */
export interface CreateAccessRequestResponse {
  access_request: AccessRequest;
}

/** `GET /api/access-requests?mine|api_id` */
export interface ListAccessRequestsQuery extends ListQuery {
  /** Only the caller's own requests. */
  mine?: boolean;
  api_id?: Uuid;
  status?: AccessRequestStatus;
}

/** `GET /api/access-requests` */
export type ListAccessRequestsResponse = Paginated<AccessRequest>;

/**
 * Body for `POST /api/access-requests/:id/approve` and
 * `POST /api/access-requests/:id/deny` — the reviewer's optional note.
 */
export interface DecideAccessRequestRequest {
  /** Approval only. Omission defaults to the request; null cannot widen a subset. */
  approved_tools?: string[] | null;
  decision_note?: string | null;
}

/** `POST /api/access-requests/:id/approve` */
export interface ApproveAccessRequestResponse {
  access_request: AccessRequest;
  /**
   * The grant created by the approval; its ACL group is now on the consumer.
   * For a tool request (`grant_id` set), the existing grant, now covering the
   * added tools.
   */
  grant: Grant;
}

/** `POST /api/access-requests/:id/deny` */
export interface DenyAccessRequestResponse {
  access_request: AccessRequest;
}

/** `POST /api/access-requests/:id/cancel` — by the requester. */
export interface CancelAccessRequestResponse {
  access_request: AccessRequest;
}

/** `GET /api/grants` */
export interface ListGrantsQuery extends ListQuery {
  mine?: boolean;
  api_id?: Uuid;
  user_id?: Uuid;
  status?: GrantStatus;
}

/** `GET /api/grants` */
export type ListGrantsResponse = Paginated<Grant>;

/**
 * `POST /api/grants/:id/tool-requests` — the grantee asks for more MCP tools on
 * an explicit-subset grant without giving up the access it already has.
 */
export interface RequestGrantToolsRequest {
  /** Currently published exposure IDs the grant does not cover yet; at least one. */
  requested_tools: string[];
  justification: string;
}

/**
 * `POST /api/grants/:id/tool-requests` — a pending request with `grant_id` set,
 * decided through the ordinary approve, deny and cancel endpoints.
 */
export interface RequestGrantToolsResponse {
  access_request: AccessRequest;
}

/** `POST /api/grants/:id/revoke` */
export interface RevokeGrantRequest {
  reason?: string | null;
}

/** `POST /api/grants/:id/revoke` — the ACL group is removed from the consumer. */
export interface RevokeGrantResponse {
  grant: Grant;
}

/**
 * `POST /api/grants/:id/relinquish` — the grantee gives up its own access. The
 * ACL group is removed from the identity's consumer, as on a revoke.
 */
export interface RelinquishGrantResponse {
  grant: Grant;
}

/* ── Credentials ────────────────────────────────────────────────────────── */

/**
 * Plaintext credential material. Returned exactly once, at issue or rotate
 * time; only a fingerprint and last4 are persisted.
 */
export interface ShowOnceSecret {
  type: CredentialType;
  /** API key value — present for `keyauth`. */
  key?: string;
  /** Basic-auth username — present for `basicauth`. */
  username?: string;
  /** Basic-auth password — present for `basicauth`. */
  password?: string;
  /** JWT signing secret — present for `jwt`. */
  jwt_secret?: string;
  /** The consumer username; the client puts it in the token's `sub` claim. Present for `jwt`. */
  jwt_key?: string;
}

/** `GET /api/credentials` */
export interface ListCredentialsQuery extends ListQuery {
  status?: CredentialMetadata['status'];
}

/** `GET /api/credentials` */
export type ListCredentialsResponse = Paginated<CredentialMetadata>;

/** `POST /api/credentials` */
export interface IssueCredentialRequest {
  credential_type: CredentialType;
  label?: string | null;
  /**
   * The identity the credential authenticates as: one of the caller's
   * applications, or absent/`null` for the account itself.
   *
   * Unlike `label`, this decides what the secret can reach — it is appended to
   * that identity's Ferrum consumer, so it carries exactly the ACL groups that
   * identity has been approved for.
   */
  application_id?: Uuid | null;
}

/** `POST /api/credentials` — show-once: `secret` is never retrievable again. */
export interface IssueCredentialResponse {
  credential: CredentialMetadata;
  /**
   * Edge consumer username — `nexus-user-<user_id>` for an account credential,
   * `nexus-app-<application_id>` for an application one. It is what a
   * `basicauth` or `jwt` client sends, so it is not cosmetic.
   */
  consumer_username: string;
  secret: ShowOnceSecret;
}

/** `POST /api/credentials/:id/rotate` */
export interface RotateCredentialRequest {
  label?: string | null;
}

/**
 * `POST /api/credentials/:id/rotate` — show-once. The previous credential is
 * revoked before this response returns; callers using the old secret start
 * receiving 401 as soon as gateway configuration propagates. Below the
 * gateway's per-type cap the replacement is created on Edge first, so both
 * secrets are briefly live only during the server operation; at the cap the
 * old entry has to go first. Either way the credential being replaced passes
 * through `retiring` — the durable record that its gateway entry may already
 * be gone — and settles at `revoked` once Edge has confirmed the delete.
 */
export interface RotateCredentialResponse {
  credential: CredentialMetadata;
  /** The credential that was replaced, `revoked` by the time this is returned. */
  previous: CredentialMetadata;
  consumer_username: string;
  secret: ShowOnceSecret;
}

/** `DELETE /api/credentials/:id` */
export type DeleteCredentialResponse = OkResponse;

/* ── Messaging ──────────────────────────────────────────────────────────── */

/** `GET /api/threads` */
export interface ListThreadsQuery extends ListQuery {
  api_id?: Uuid;
  /** Case-insensitive substring match on the subject. */
  q?: string;
}

/** `GET /api/threads` */
export type ListThreadsResponse = Paginated<MessageThread>;

/** `POST /api/threads` — opens a conversation and posts the first message. */
export interface CreateThreadRequest {
  subject: string;
  /** The counterparty; omitted for a thread addressed to the platform admins. */
  recipient_user_id?: Uuid | null;
  /** Optional API the conversation is about. */
  api_id?: Uuid | null;
  /** Body of the opening message. */
  body: string;
}

/** `POST /api/threads` */
export interface CreateThreadResponse {
  thread: MessageThread;
  message: Message;
}

/**
 * Where a message window starts and how large it is.
 *
 * Shared by `GET /api/threads/:id` and `GET /api/threads/:id/messages`: both
 * answer with the `limit` newest messages, and `before` walks backwards from a
 * window already in hand. There is no `offset` — an offset into a conversation
 * shifts every time somebody replies, which is how a reader ends up seeing the
 * same message twice or missing one entirely.
 */
export interface MessagePageQuery {
  /** Window size; clamped to `[1, MAX_PAGE_SIZE]`, defaults to `DEFAULT_PAGE_SIZE`. */
  limit?: number;
  /**
   * Return only messages older than this one — the `next_before` of the window
   * you already hold. The message must belong to the thread.
   */
  before?: Uuid;
}

/** `GET /api/threads/:id` */
export type GetThreadQuery = MessagePageQuery;

/** `GET /api/threads/:id` */
export type GetThreadResponse = MessageThreadDetail;

/** `GET /api/threads/:id/messages` */
export type ListThreadMessagesQuery = MessagePageQuery;

/** `GET /api/threads/:id/messages` — one window of the transcript, oldest-first. */
export type ListThreadMessagesResponse = MessagePage;

/** `POST /api/threads/:id/messages` */
export interface SendMessageRequest {
  body: string;
}

/** `POST /api/threads/:id/messages` */
export interface SendMessageResponse {
  message: Message;
}

/* ── Notifications ──────────────────────────────────────────────────────── */

/** `GET /api/notifications` */
export interface ListNotificationsQuery extends ListQuery {
  /** Only notifications that have not been read. */
  unread?: boolean;
  type?: NotificationType;
}

/** `GET /api/notifications` */
export interface ListNotificationsResponse extends Paginated<Notification> {
  /** Count of unread notifications, for the header bell badge. */
  unread_count: number;
}

/** `GET /api/notifications/unread-count` */
export interface UnreadNotificationCountResponse {
  /** Count of the caller's unread notifications, for the header bell badge. */
  unread_count: number;
}

/** `POST /api/notifications/read` — pass explicit ids or `all: true`. */
export interface MarkNotificationsReadRequest {
  ids?: Uuid[];
  all?: boolean;
}

/** `POST /api/notifications/read` */
export interface MarkNotificationsReadResponse {
  updated: number;
  unread_count: number;
}

/* ── Admin: settings, templates, mass email, audit ──────────────────────── */

/** CAPTCHA settings as an admin sees them — the secret is write-only. */
export interface CaptchaAdminSettings {
  enabled: boolean;
  provider: CaptchaProvider;
  site_key: string | null;
  /** True when a usable secret is stored; the value itself is never returned. */
  secret_set: boolean;
  /**
   * True when a secret is stored that the server's `NEXUS_SECRET_KEY` does not
   * open. `secret_set` is false then, but the secret still belongs to the stored
   * provider, so a provider change needs a new one.
   */
  secret_unreadable: boolean;
  /**
   * Whether the server acts on the block above, from `NEXUS_CAPTCHA_ENFORCEMENT`.
   *
   * `disabled` is the operator's break-glass switch: register and login skip
   * verification and the widget is hidden, whatever `enabled` says. Reported
   * here so an administrator can see that the stored configuration is inert
   * instead of concluding the portal ignores its own settings. It cannot be
   * changed through this endpoint — only in the server's environment.
   */
  enforcement: CaptchaEnforcement;
}

/** `GET /api/admin/settings` */
export interface AdminSettingsResponse {
  branding: BrandingSettings;
  captcha: CaptchaAdminSettings;
  smtp: SmtpSettings;
  registration: RegistrationSettings;
  /** Public origin of the gateway's proxy listener, for the catalog's invoke URLs. */
  gateway: GatewaySettings;
}

/**
 * `PUT /api/admin/settings` — omitted sections and fields are untouched.
 * Unknown sections or keys (including footer-link keys) are rejected with
 * `400 VALIDATION_FAILED` and field paths; the entire patch remains unapplied.
 */
export interface UpdateSettingsRequest {
  branding?: Partial<BrandingSettings>;
  captcha?: {
    enabled?: boolean;
    provider?: CaptchaProvider;
    site_key?: string | null;
    /** Write-only; stored AES-256-GCM encrypted. Pass `null` to clear. */
    secret_key?: string | null;
    /**
     * A vendor token minted by the **configuration this patch describes**,
     * proving the widget and the secret actually work before the portal starts
     * demanding one on every sign-in.
     *
     * Required when the patch turns CAPTCHA on, or changes `provider`,
     * `site_key` or `secret_key` while it is on; ignored otherwise. A patch
     * that needs one and does not carry a token the new configuration accepts
     * is refused with `400 CAPTCHA_SELF_TEST_FAILED` and stores nothing.
     */
    captcha_token?: string;
  };
  smtp?: {
    host?: string | null;
    port?: number;
    secure?: boolean;
    username?: string | null;
    /** Write-only; stored AES-256-GCM encrypted. Pass `null` to clear. */
    password?: string | null;
    from_address?: string | null;
  };
  registration?: Partial<RegistrationSettings>;
  gateway?: {
    /**
     * Absolute `http(s)` origin with no path, query or credentials; a trailing
     * slash is stripped. `null` clears the stored value and falls back to
     * `FERRUM_GATEWAY_PUBLIC_URL`.
     */
    public_url?: string | null;
  };
}

/** `PUT /api/admin/settings` */
export type UpdateSettingsResponse = AdminSettingsResponse;

/** `POST /api/admin/settings/smtp-test` */
export interface SmtpTestRequest {
  /**
   * Where to send the probe message; defaults to the calling admin's email.
   * Only a `super_admin` may name another address — an `admin` naming one is
   * refused with `403 FORBIDDEN`.
   */
  to_email?: string;
}

/** `POST /api/admin/settings/smtp-test` */
export interface SmtpTestResponse {
  ok: boolean;
  /** Failure detail when `ok` is false. */
  error: string | null;
}

/** `GET /api/admin/email-templates/:key` */
export interface GetEmailTemplateResponse {
  template: EmailTemplate;
  /** Supported placeholders, e.g. `portal_name`; excludes raw reset/verification tokens. */
  available_variables: string[];
}

/** `PUT /api/admin/email-templates/:key` */
export interface UpdateEmailTemplateRequest {
  /** All fields reject raw-token placeholders and destinations outside the operator link policy. */
  subject: string;
  /** Action URL placeholders must be the entire href of an anchor. */
  body_html: string;
  /** Action URL placeholders must be delimited by whitespace or the start/end of the body. */
  body_text: string;
}

/** `PUT /api/admin/email-templates/:key` */
export interface UpdateEmailTemplateResponse {
  template: EmailTemplate;
}

/** `DELETE /api/admin/email-templates/:key`: the built-in default now in force. */
export interface ResetEmailTemplateResponse {
  template: EmailTemplate;
}

/** `GET /api/admin/email-templates` */
export interface ListEmailTemplatesResponse {
  templates: EmailTemplate[];
  keys: EmailTemplateKey[];
}

/** `POST /api/admin/mass-email` — enqueues one outbox row per recipient. */
export interface MassEmailRequest {
  subject: string;
  body_html: string;
  body_text: string;
  /** Audience selector; combined with AND when several are supplied. */
  audience: MassEmailAudience;
  /**
   * Reuse of a key makes the send idempotent (at-most-once). A key names one
   * campaign: reusing it with a different subject, body or audience is
   * `409 CONFLICT` (`details.reason: 'idempotency_key_reused'`).
   */
  idempotency_key?: string;
}

/**
 * Who receives a mass email or a god-mode broadcast.
 *
 * Each scope carries only its own fields, and the server refuses any other
 * key with `400 VALIDATION_FAILED`: a send cannot be recalled, so a misspelt
 * filter (`role`, `orgId`) or a filter under the wrong scope must not quietly
 * widen the audience to every active account.
 */
export type MassEmailAudience =
  MassEmailAudienceAll | MassEmailAudienceFiltered | MassEmailAudienceExplicit;

/** Every active account. Takes no filters. */
export interface MassEmailAudienceAll {
  scope: 'all';
}

/**
 * Accounts matching every filter supplied. At least one must narrow the
 * audience ({@link audienceFilterNarrows}): `roles` naming some but not every
 * role, an `org_id`, or `status: 'disabled'`. Every active account is
 * `scope: 'all'`.
 */
export interface MassEmailAudienceFiltered {
  scope: 'filtered';
  /** Any of these roles; omitted (or empty) means every role. */
  roles?: Role[];
  /** Default `active`. */
  status?: UserStatus;
  org_id?: Uuid;
}

/** The named accounts that are active; at least one. */
export interface MassEmailAudienceExplicit {
  scope: 'explicit';
  user_ids: Uuid[];
}

/**
 * Whether a `filtered` audience selects fewer accounts than `scope: 'all'`:
 * it names some roles (not none, not every one), an organization, or the
 * disabled accounts. One that does not is refused, because it is `all` under
 * another name and is far more likely a request whose filter was dropped or
 * never filled in.
 */
export function audienceFilterNarrows(
  audience: Pick<MassEmailAudienceFiltered, 'roles' | 'status' | 'org_id'>,
): boolean {
  const roles = new Set(audience.roles ?? []);
  const rolesNarrow = roles.size > 0 && ROLE_ORDER.some((role) => !roles.has(role));
  return rolesNarrow || audience.org_id !== undefined || audience.status === 'disabled';
}

/** `POST /api/admin/mass-email` */
export interface MassEmailResponse {
  /** Number of outbox rows enqueued (duplicates suppressed by idempotency key). */
  enqueued: number;
  /** Recipients matched by the audience selector. */
  recipients: number;
  /**
   * The campaign's batch id — the caller's `idempotency_key` when one was
   * supplied, otherwise the one the server generated.
   *
   * Echoed so a retry can pass it back as `idempotency_key` and reach the same
   * outbox rows instead of sending the campaign a second time. The failure
   * body carries it too, in `details.batch_id`, with `details.enqueued`: the
   * campaign is queued in chunks, and a failed chunk leaves the ones before it
   * queued, which the retry then skips.
   */
  batch_id: string;
}

/** `GET /api/admin/audit-logs` */
export interface ListAuditLogsQuery extends ListQuery {
  actor_user_id?: Uuid;
  action?: string;
  target_type?: string;
  target_id?: string;
  /** Inclusive lower bound (ISO-8601 UTC, normalized to milliseconds). */
  from?: IsoTimestamp;
  /** Exclusive upper bound (ISO-8601 UTC, normalized to milliseconds). */
  to?: IsoTimestamp;
}

/** `GET /api/admin/audit-logs` */
export type ListAuditLogsResponse = Paginated<AuditLog>;

/* ── Admin: credential reconciliation ───────────────────────────────────── */

/**
 * `POST /api/admin/credentials/reconcile` — empty one credential type on a
 * gateway consumer and mark every portal row for it revoked.
 *
 * The recovery for a consumer whose credential positions can no longer be
 * trusted: the gateway array drifted from the portal, or live rows predate the
 * append counter and share a timestamp. Edge exposes no per-entry identity or
 * material on read, so the only safe repair is to clear the type on both sides
 * and have the account holder issue new credentials.
 */
export interface ReconcileCredentialsRequest {
  /** Ferrum Edge consumer id, as carried on `CredentialMetadata.ferrum_consumer_id`. */
  consumer_id: string;
  credential_type: CredentialType;
  /** Recorded on the audit row. */
  reason?: string | null;
}

/** `POST /api/admin/credentials/reconcile` */
export interface ReconcileCredentialsResponse {
  consumer_id: string;
  credential_type: CredentialType;
  /** Portal rows moved to `revoked`. */
  revoked_credentials: number;
  /** `false` when the gateway consumer no longer existed, so only rows changed. */
  gateway_cleared: boolean;
}

/* ── Admin: gateway reference reconciliation ────────────────────────────── */

/**
 * `POST /api/admin/gateway/reconcile` — run one reconciliation pass now and
 * return what it found. Reads only; the repair below is the write.
 */
export type ReconcileGatewayResponse = GatewayReconciliationReport;

/**
 * `POST /api/admin/gateway/repair` — re-link the gateway references a
 * reconciliation pass found orphaned.
 *
 * Retargeting `FERRUM_ADMIN_URL` at a fresh gateway, or rebuilding the one it
 * already points at, leaves the portal holding consumer and proxy ids nothing
 * answers for. This is the explicit repair: never a startup side effect, and
 * never anything that mints credential material.
 *
 * Name the accounts and APIs to repair, or pass `all` for every orphan the
 * pass finds. That pass checks every stored reference, not the sample a
 * reconcile stops at. At least one of the three is required — an empty body
 * would otherwise read as either "everything" or "nothing".
 */
export interface RepairGatewayReferencesRequest {
  /** Accounts whose gateway consumer should be recreated. */
  user_ids?: Uuid[];
  /** APIs whose dead proxy id should be cleared and flagged for republishing. */
  api_ids?: Uuid[];
  /** Repair every orphan the pass finds. */
  all?: boolean;
  /** Recorded on the audit rows. */
  reason?: string | null;
}

/** One account's consumer repair. */
export interface RepairedGatewayConsumer {
  user_id: Uuid;
  /**
   * The application whose identity was repaired, or `null` for the account's
   * own consumer. An account can have several rows here — one per identity —
   * so this is what tells them apart.
   */
  application_id: Uuid | null;
  /** The stale id the portal held; empty when this account was not orphaned. */
  previous_ferrum_consumer_id: string;
  /** The id now recorded, or `null` when the repair failed. */
  ferrum_consumer_id: string | null;
  /**
   * Portal credential rows moved to `revoked` because their gateway material
   * is unrecoverable. **The account holder has to issue new credentials** —
   * nothing is minted here, because show-once material can only be delivered
   * to the person who asked for it.
   */
  credentials_requiring_reissue: number;
  /** ACL groups replayed onto the new consumer from the portal's own grants. */
  restored_groups: number;
  /** Why this account was not repaired; `null` when it was. */
  error: string | null;
}

/** One API's proxy repair. */
export interface FlaggedGatewayApi {
  api_id: Uuid;
  /** The dead id the portal held; empty when this API was not orphaned. */
  previous_ferrum_proxy_id: string;
  /** Whether the dead id was cleared and the API flagged for republishing. */
  flagged: boolean;
  /** Why this API was not flagged; `null` when it was. */
  error: string | null;
}

/** `POST /api/admin/gateway/repair` */
export interface RepairGatewayReferencesResponse {
  /** The pass the repair acted on: fresh, and over every stored reference. */
  report: GatewayReconciliationReport;
  consumers: RepairedGatewayConsumer[];
  apis: FlaggedGatewayApi[];
}

/* ── Admin: god mode (super_admin only) ─────────────────────────────────── */

/** `POST /api/admin/god/revoke-grant` — emergency revoke, bypasses ownership. */
export interface GodRevokeGrantRequest {
  grant_id: Uuid;
  reason: string;
}

/** `POST /api/admin/god/revoke-grant` */
export interface GodRevokeGrantResponse {
  grant: Grant;
}

/** `POST /api/admin/god/delete-api` — removes the API and its Edge proxy. */
export interface GodDeleteApiRequest {
  api_id: Uuid;
  reason: string;
  /** Also revoke every active grant for the API. */
  revoke_grants?: boolean;
}

/** `POST /api/admin/god/delete-api` */
export interface GodDeleteApiResponse {
  deleted_api_id: Uuid;
  revoked_grants: number;
}

/** `POST /api/admin/god/disable-user` — refused for the last active super_admin. */
export interface GodDisableUserRequest {
  user_id: Uuid;
  reason: string;
  /** Also revoke every active grant held by the user. */
  revoke_grants?: boolean;
}

/** `POST /api/admin/god/disable-user` */
export interface GodDisableUserResponse {
  user: User;
  revoked_grants: number;
  /** Sessions destroyed as part of the disablement. */
  terminated_sessions: number;
  /**
   * Gateway revocation outcome. `pending` means the credentials are still live
   * on Edge and the teardown worker is retrying — the disable is not finished.
   */
  gateway_teardown: GatewayTeardownOutcome;
}

/** `POST /api/admin/god/broadcast` — platform message to many users at once. */
export interface GodBroadcastRequest {
  subject: string;
  body: string;
  audience: MassEmailAudience;
  /** Also enqueue an email alongside the in-app notification. */
  send_email?: boolean;
  /** Reuse for email retries; change to intentionally resend identical content. */
  idempotency_key?: string;
}

/** `POST /api/admin/god/broadcast` */
export interface GodBroadcastResponse {
  notified: number;
  emails_enqueued: number;
  threads_created: number;
  /**
   * Recipients whose platform-inbox message was actually written.
   *
   * Not the audience size: per-recipient failures are logged and skipped so one
   * bad account cannot stop an emergency announcement, which used to mean a
   * broadcast that reached nobody reported exactly what one that reached
   * everybody did.
   */
  delivered: number;
  /** Recipients the fan-out could not deliver to. `0` on a clean broadcast. */
  failed: number;
}

/* ── Public branding ────────────────────────────────────────────────────── */

/**
 * The part of the registration policy an unauthenticated visitor may see.
 *
 * The sign-up form needs it to avoid offering a role the server will refuse
 * with a `403`: `allowed_roles` is enforced on every registration, so a form
 * built from a hard-coded list contradicts the administrator who narrowed it.
 * Nothing here is a secret — both facts are already observable by attempting a
 * registration — and the server re-checks the policy regardless.
 */
export interface PublicRegistrationPolicy {
  /** False when self-service sign-up is closed and accounts are created by an admin. */
  open_registration: boolean;
  /**
   * Roles a visitor may self-select, narrowed to the self-selectable set: an
   * elevated role stored in the policy is never offered, because
   * `POST /api/auth/register` refuses one anyway.
   */
  allowed_roles: RegistrableRole[];
}

/** `GET /api/branding` — unauthenticated; drives the login page and theme. */
export interface BrandingResponse extends BrandingSettings {
  /** Echoed so the SPA can bootstrap the theme before authenticating. */
  default_theme: ThemePreference;
  captcha: CaptchaPublicConfig;
  /** What the sign-up form may offer; ignored while `bootstrap_required` is true. */
  registration: PublicRegistrationPolicy;
  /**
   * True while the portal has no active `super_admin`: the next registration
   * is seated as one and must therefore carry `bootstrap_token`. Usually that
   * means an empty portal; it also covers one whose founding registration
   * failed part-way, so that the bootstrap flow can put it right.
   *
   * Only a signal for the sign-up form — the token itself is never public, and
   * the server re-checks the condition on every registration.
   */
  bootstrap_required: boolean;
}
