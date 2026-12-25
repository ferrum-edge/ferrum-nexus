/**
 * Typed client for the Nexus HTTP API.
 *
 * A complete mirror of the server's routes: every route has a function here,
 * whether or not a page calls it yet, because CLAUDE.md's "Adding a route"
 * adds the client call with the route. A route can have more than one (`me`
 * and `meSilent` differ only in how a 401 is handled). The single-sign-on
 * `start` route is a browser navigation, so it is a URL builder, and the
 * identity provider's `callback` has none. Every function is typed with the
 * DTOs from `@ferrum-nexus/shared` — the SPA never declares its own wire
 * shapes.
 *
 * Transport rules:
 * - same-origin `/api` prefix, cookies always sent (`credentials: 'include'`);
 * - non-GET requests echo the readable `nexus_csrf` cookie in the
 *   `X-Nexus-CSRF` header (double-submit CSRF);
 * - a non-2xx response is parsed into {@link ApiError};
 * - a 401 fires the registered unauthorized handler so the auth store can tear
 *   its state down and bounce to /login.
 */

import {
  ACCOUNT_IDENTITY_SCOPE,
  CSRF_COOKIE,
  CSRF_HEADER,
  ERROR_CODES,
  isErrorCode,
  type AdminSettingsResponse,
  type PreviewServiceManifestRequest,
  type PreviewServiceManifestResponse,
  type ApiUsageResponse,
  type ApproveAccessRequestResponse,
  type BrandingResponse,
  type CancelAccessRequestResponse,
  type CaptchaConfigResponse,
  type CatalogDetailResponse,
  type CatalogIdentityAccessQuery,
  type CatalogIdentityAccessResponse,
  type CreateApplicationRequest,
  type CreateApplicationResponse,
  type DeleteApplicationResponse,
  type GetApplicationResponse,
  type ListApplicationsQuery,
  type ListApplicationsResponse,
  type UpdateApplicationRequest,
  type UpdateApplicationResponse,
  type CatalogListQuery,
  type CatalogListResponse,
  type CatalogSpecChangeResponse,
  type CatalogSpecChangesQuery,
  type CatalogSpecChangesResponse,
  type CatalogSpecResponse,
  type CreateAccessRequestRequest,
  type CreateAccessRequestResponse,
  type CreateOrganizationRequest,
  type CreateOrganizationResponse,
  type CreateTestConsumerRequest,
  type CreateTestConsumerResponse,
  type CreateThreadRequest,
  type CreateThreadResponse,
  type DecideAccessRequestRequest,
  type DeleteApiPluginResponse,
  type DeleteApiResponse,
  type DeleteCredentialResponse,
  type DenyAccessRequestResponse,
  type EdgeHealthResponse,
  type EmailTemplateKey,
  type ErrorCode,
  type ForgotPasswordRequest,
  type ForgotPasswordResponse,
  type GetApiResponse,
  type GetApiSpecResponse,
  type GetEmailTemplateResponse,
  type GetMeUserResponse,
  type GetNotificationPreferencesResponse,
  type GetThreadQuery,
  type GetThreadResponse,
  type GetUserResponse,
  type GetOrganizationResponse,
  type GodBroadcastRequest,
  type GodBroadcastResponse,
  type GodDeleteApiRequest,
  type GodDeleteApiResponse,
  type GodDisableUserRequest,
  type GodDisableUserResponse,
  type GodRevokeGrantRequest,
  type GodRevokeGrantResponse,
  type HealthResponse,
  type IssueCredentialRequest,
  type IssueCredentialResponse,
  type ListAccessRequestsQuery,
  type ListAccessRequestsResponse,
  type ListApiPluginsResponse,
  type ListApisQuery,
  type ListApisResponse,
  type ListAuditLogsQuery,
  type ListAuditLogsResponse,
  type ListCredentialsQuery,
  type ListCredentialsResponse,
  type ListEmailTemplatesResponse,
  type ListGrantsQuery,
  type ListGrantsResponse,
  type ListNotificationsQuery,
  type ListNotificationsResponse,
  type ListOrganizationsQuery,
  type ListOrganizationsResponse,
  type ListThreadMessagesQuery,
  type ListThreadMessagesResponse,
  type ListThreadsQuery,
  type ListThreadsResponse,
  type ListUsersQuery,
  type ListUsersResponse,
  type LoginRequest,
  type LoginResponse,
  type LogoutResponse,
  type MarkNotificationsReadRequest,
  type MarkNotificationsReadResponse,
  type MassEmailRequest,
  type MassEmailResponse,
  type MeResponse,
  type PublishApiRequest,
  type PublishApiResponse,
  type AuthorizeApiViewerRequest,
  type AuthorizeApiViewerResponse,
  type DiffApiSpecRequest,
  type ListApiViewersResponse,
  type ListQuery,
  type DiffApiSpecResponse,
  type GetApiRevisionDiffResponse,
  type GetApiRevisionResponse,
  type ListApiRevisionsResponse,
  type RestoreApiGatewayResponse,
  type RevokeApiViewerResponse,
  type RollbackApiSpecResponse,
  type RegisterRequest,
  type RegisterResponse,
  type ResendVerificationRequest,
  type ResendVerificationResponse,
  type ResetPasswordRequest,
  type ResetPasswordResponse,
  type ResetEmailTemplateResponse,
  type ReleaseUserAddressRequest,
  type ReleaseUserAddressResponse,
  type RetryGatewayTeardownResponse,
  type RelinquishGrantResponse,
  type RevokeGrantRequest,
  type RevokeGrantResponse,
  type RequestGrantToolsRequest,
  type RequestGrantToolsResponse,
  type ReconcileCredentialsRequest,
  type ReconcileCredentialsResponse,
  type ReconcileGatewayResponse,
  type RepairGatewayReferencesRequest,
  type RepairGatewayReferencesResponse,
  type RotateCredentialRequest,
  type RotateCredentialResponse,
  type SendMessageRequest,
  type SendMessageResponse,
  type SetApiPluginRequest,
  type SetApiPluginResponse,
  type SmtpTestRequest,
  type SmtpTestResponse,
  type SsoAdminSettingsResponse,
  type SsoPublicConfigResponse,
  type StartSsoLinkResponse,
  type UnlinkUserIdentityResponse,
  type UnreadNotificationCountResponse,
  type UpdateSsoSettingsRequest,
  type UpdateSsoSettingsResponse,
  type ListUserIdentitiesResponse,
  type UpdateApiRequest,
  type UpdateApiResponse,
  type UpdateApiSpecRequest,
  type UpdateApiSpecResponse,
  type UpdateEmailTemplateRequest,
  type UpdateEmailTemplateResponse,
  type UpdateMeRequest,
  type UpdateMeResponse,
  type UpdateNotificationPreferencesRequest,
  type UpdateNotificationPreferencesResponse,
  type UpdateOrganizationRequest,
  type UpdateOrganizationResponse,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
  type UpdateUserRequest,
  type UpdateUserResponse,
  type VerifyEmailRequest,
  type VerifyEmailResponse,
} from '@ferrum-nexus/shared';

/** Base path every request is prefixed with. */
export const API_BASE = '/api';

/** An error response from the Nexus API, carrying its stable machine code. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  /** True when `err` is an {@link ApiError}, narrowing the type. */
  static is(err: unknown): err is ApiError {
    return err instanceof ApiError;
  }

  /** True when `err` is an {@link ApiError} carrying one of `codes`. */
  static hasCode(err: unknown, ...codes: ErrorCode[]): boolean {
    return err instanceof ApiError && codes.includes(err.code);
  }
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/**
 * Register the callback fired whenever any request comes back 401. The auth
 * store installs itself here so a stale session tears down global state exactly
 * once, wherever the 401 surfaced.
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/** Read a document cookie by name, or `null` when absent/unreadable. */
export function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const entry = part.trim();
    if (entry.startsWith(prefix)) {
      return decodeURIComponent(entry.slice(prefix.length));
    }
  }
  return null;
}

/** A value acceptable as a query-string parameter. */
type QueryValue = string | number | boolean | null | undefined | readonly string[];

/** Serialise a query object, dropping `undefined`/`null` entries. */
export function buildQuery(params: Record<string, QueryValue> | undefined): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item);
    } else {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
  /** Suppress the global 401 handler — used by the auth bootstrap probe. */
  skipUnauthorizedHandler?: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

async function parseErrorBody(
  response: Response,
): Promise<{ code: ErrorCode; message: string; details?: unknown }> {
  const fallbackCode: ErrorCode =
    response.status === 401
      ? ERROR_CODES.UNAUTHORIZED
      : response.status === 403
        ? ERROR_CODES.FORBIDDEN
        : response.status === 404
          ? ERROR_CODES.NOT_FOUND
          : ERROR_CODES.INTERNAL;
  const text = await response.text().catch(() => '');
  if (!text) {
    return { code: fallbackCode, message: `Request failed with status ${response.status}` };
  }
  try {
    // The body shape is validated below, so `unknown` is narrowed by hand.
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const envelope = (parsed as { error: unknown }).error;
      if (envelope && typeof envelope === 'object') {
        const { code, message, details } = envelope as {
          code?: unknown;
          message?: unknown;
          details?: unknown;
        };
        return {
          code: isErrorCode(code) ? code : fallbackCode,
          message:
            typeof message === 'string' && message.length > 0
              ? message
              : `Request failed with status ${response.status}`,
          details,
        };
      }
    }
  } catch {
    /* Not JSON — fall through to the raw text below. */
  }
  return { code: fallbackCode, message: text.slice(0, 500) };
}

/** Issue a request against the Nexus API and decode its JSON response. */
export async function request<T>(
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  const init: RequestInit = { method, credentials: 'include', headers };

  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(options.body);
  }
  if (!SAFE_METHODS.has(method.toUpperCase())) {
    const csrf = readCookie(CSRF_COOKIE);
    if (csrf) headers.set(CSRF_HEADER, csrf);
  }
  if (options.signal) init.signal = options.signal;

  const response = await fetch(`${API_BASE}${path}${buildQuery(options.query)}`, init);

  if (!response.ok) {
    const { code, message, details } = await parseErrorBody(response);
    if (response.status === 401 && !options.skipUnauthorizedHandler) {
      unauthorizedHandler?.();
    }
    throw new ApiError(code, message, response.status, details);
  }

  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

const get = <T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal) =>
  request<T>('GET', path, { query, signal });
const post = <T>(path: string, body?: unknown) => request<T>('POST', path, { body });
const put = <T>(path: string, body?: unknown) => request<T>('PUT', path, { body });
const patch = <T>(path: string, body?: unknown) => request<T>('PATCH', path, { body });
const del = <T>(path: string) => request<T>('DELETE', path);

/* ── Health ─────────────────────────────────────────────────────────────── */

export const healthApi = {
  get: (): Promise<HealthResponse> => get<HealthResponse>('/health'),
  edge: (): Promise<EdgeHealthResponse> => get<EdgeHealthResponse>('/health/edge'),
};

/* ── Auth ───────────────────────────────────────────────────────────────── */

export const authApi = {
  register: (body: RegisterRequest): Promise<RegisterResponse> =>
    post<RegisterResponse>('/auth/register', body),
  login: (body: LoginRequest): Promise<LoginResponse> => post<LoginResponse>('/auth/login', body),
  logout: (): Promise<LogoutResponse> => post<LogoutResponse>('/auth/logout'),
  me: (): Promise<MeResponse> => request<MeResponse>('GET', '/auth/me'),
  /** Bootstrap probe: a 401 here is an expected "not signed in", not a teardown. */
  meSilent: (): Promise<MeResponse> =>
    request<MeResponse>('GET', '/auth/me', { skipUnauthorizedHandler: true }),
  verifyEmail: (body: VerifyEmailRequest): Promise<VerifyEmailResponse> =>
    post<VerifyEmailResponse>('/auth/verify-email', body),
  /**
   * Ask for a fresh verification link.
   *
   * Resolves with `{ ok: true }` even for an address with no account — the
   * server deliberately says nothing about who exists, so the UI must not
   * present the result as confirmation that the address is registered.
   */
  resendVerification: (body: ResendVerificationRequest): Promise<ResendVerificationResponse> =>
    post<ResendVerificationResponse>('/auth/resend-verification', body),
  /** Ask for a password-reset link. Same uninformative contract as above. */
  forgotPassword: (body: ForgotPasswordRequest): Promise<ForgotPasswordResponse> =>
    post<ForgotPasswordResponse>('/auth/forgot-password', body),
  /** Redeem a reset link. On success every session of the account is gone. */
  resetPassword: (body: ResetPasswordRequest): Promise<ResetPasswordResponse> =>
    post<ResetPasswordResponse>('/auth/reset-password', body),
  captcha: (): Promise<CaptchaConfigResponse> => get<CaptchaConfigResponse>('/auth/captcha'),
  /**
   * What the sign-in page offers: the login policy and the enabled single
   * sign-on providers. Public, so a 401 here means nothing about the session.
   */
  sso: (): Promise<SsoPublicConfigResponse> =>
    request<SsoPublicConfigResponse>('GET', '/auth/sso', { skipUnauthorizedHandler: true }),
  /**
   * Begin linking the signed-in account to a provider. The browser is then
   * sent to the returned `location`, and comes back to the profile page.
   */
  startSsoLink: (providerId: string): Promise<StartSsoLinkResponse> =>
    post<StartSsoLinkResponse>(`/auth/sso/${encodeURIComponent(providerId)}/link`),
};

/**
 * Where a "Sign in with …" button navigates: a full page load, not a fetch,
 * because the server answers with a redirect to the identity provider.
 */
export function ssoStartUrl(providerId: string, returnTo?: string): string {
  const query = returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : '';
  return `${API_BASE}/auth/sso/${encodeURIComponent(providerId)}/start${query}`;
}

/* ── Users & organizations ──────────────────────────────────────────────── */

export const usersApi = {
  me: (): Promise<GetMeUserResponse> => get<GetMeUserResponse>('/users/me'),
  updateMe: (body: UpdateMeRequest): Promise<UpdateMeResponse> =>
    patch<UpdateMeResponse>('/users/me', body),
  /** The caller's own notification preferences. */
  notificationPreferences: (): Promise<GetNotificationPreferencesResponse> =>
    get<GetNotificationPreferencesResponse>('/users/me/notification-preferences'),
  /** Change the preferences named in `body`. */
  updateNotificationPreferences: (
    body: UpdateNotificationPreferencesRequest,
  ): Promise<UpdateNotificationPreferencesResponse> =>
    patch<UpdateNotificationPreferencesResponse>('/users/me/notification-preferences', body),
  list: (query: ListUsersQuery = {}): Promise<ListUsersResponse> =>
    get<ListUsersResponse>('/users', { ...query }),
  get: (id: string): Promise<GetUserResponse> =>
    get<GetUserResponse>(`/users/${encodeURIComponent(id)}`),
  update: (id: string, body: UpdateUserRequest): Promise<UpdateUserResponse> =>
    patch<UpdateUserResponse>(`/users/${encodeURIComponent(id)}`, body),
  releaseAddress: (
    id: string,
    body: ReleaseUserAddressRequest,
  ): Promise<ReleaseUserAddressResponse> =>
    post<ReleaseUserAddressResponse>(`/users/${encodeURIComponent(id)}/release-address`, body),
  retryGatewayTeardown: (id: string): Promise<RetryGatewayTeardownResponse> =>
    post<RetryGatewayTeardownResponse>(`/users/${encodeURIComponent(id)}/gateway-teardown/retry`),
  /** The signed-in account's own single sign-on links. */
  myIdentities: (): Promise<ListUserIdentitiesResponse> =>
    get<ListUserIdentitiesResponse>('/users/me/identities'),
  /** The account's single sign-on links (admin). */
  identities: (id: string): Promise<ListUserIdentitiesResponse> =>
    get<ListUserIdentitiesResponse>(`/users/${encodeURIComponent(id)}/identities`),
  unlinkIdentity: (id: string, identityId: string): Promise<UnlinkUserIdentityResponse> =>
    del<UnlinkUserIdentityResponse>(
      `/users/${encodeURIComponent(id)}/identities/${encodeURIComponent(identityId)}`,
    ),
};

export const organizationsApi = {
  list: (query: ListOrganizationsQuery = {}): Promise<ListOrganizationsResponse> =>
    get<ListOrganizationsResponse>('/organizations', { ...query }),
  get: (id: string): Promise<GetOrganizationResponse> =>
    get<GetOrganizationResponse>(`/organizations/${encodeURIComponent(id)}`),
  create: (body: CreateOrganizationRequest): Promise<CreateOrganizationResponse> =>
    post<CreateOrganizationResponse>('/organizations', body),
  update: (id: string, body: UpdateOrganizationRequest): Promise<UpdateOrganizationResponse> =>
    patch<UpdateOrganizationResponse>(`/organizations/${encodeURIComponent(id)}`, body),
};

/* ── Catalog ────────────────────────────────────────────────────────────── */

export const catalogApi = {
  list: (query: CatalogListQuery = {}): Promise<CatalogListResponse> =>
    get<CatalogListResponse>('/catalog', { ...query }),
  detail: (slug: string): Promise<CatalogDetailResponse> =>
    get<CatalogDetailResponse>(`/catalog/${encodeURIComponent(slug)}`),
  spec: (slug: string): Promise<CatalogSpecResponse> =>
    get<CatalogSpecResponse>(`/catalog/${encodeURIComponent(slug)}/spec`),
  /** What each published revision changed, newest first. */
  changes: (
    slug: string,
    query: CatalogSpecChangesQuery = {},
  ): Promise<CatalogSpecChangesResponse> =>
    get<CatalogSpecChangesResponse>(`/catalog/${encodeURIComponent(slug)}/changes`, { ...query }),
  /** What one revision changed against the revision it replaced. */
  change: (slug: string, revisionId: string): Promise<CatalogSpecChangeResponse> =>
    get<CatalogSpecChangeResponse>(
      `/catalog/${encodeURIComponent(slug)}/changes/${encodeURIComponent(revisionId)}`,
    ),
  /**
   * One identity's request and grant on an API: `null` is the account itself,
   * an id one of the caller's own applications.
   */
  identityAccess: (
    slug: string,
    applicationId: string | null,
  ): Promise<CatalogIdentityAccessResponse> =>
    get<CatalogIdentityAccessResponse>(`/catalog/${encodeURIComponent(slug)}/access`, {
      application_id: applicationId ?? ACCOUNT_IDENTITY_SCOPE,
    } satisfies CatalogIdentityAccessQuery),
};

/* ── Applications ───────────────────────────────────────────────────────── */
//
// An application is a separate gateway identity owned by the account, with its
// own approved APIs and its own credentials. These routes administer the
// identity; acting *as* one is the `application_id` field on the access-request
// and credential calls.

export const applicationsApi = {
  list: (query: ListApplicationsQuery = {}): Promise<ListApplicationsResponse> =>
    get<ListApplicationsResponse>('/applications', { ...query }),
  get: (id: string): Promise<GetApplicationResponse> =>
    get<GetApplicationResponse>(`/applications/${encodeURIComponent(id)}`),
  create: (body: CreateApplicationRequest): Promise<CreateApplicationResponse> =>
    post<CreateApplicationResponse>('/applications', body),
  update: (id: string, body: UpdateApplicationRequest): Promise<UpdateApplicationResponse> =>
    patch<UpdateApplicationResponse>(`/applications/${encodeURIComponent(id)}`, body),
  remove: (id: string): Promise<DeleteApplicationResponse> =>
    del<DeleteApplicationResponse>(`/applications/${encodeURIComponent(id)}`),
};

/* ── Publishing (provider) ──────────────────────────────────────────────── */

export const apisApi = {
  spec: (id: string): Promise<GetApiSpecResponse> =>
    get<GetApiSpecResponse>(`/apis/${encodeURIComponent(id)}/spec`),
  list: (query: ListApisQuery = {}): Promise<ListApisResponse> =>
    get<ListApisResponse>('/apis', { ...query }),
  get: (id: string): Promise<GetApiResponse> =>
    get<GetApiResponse>(`/apis/${encodeURIComponent(id)}`),
  /** Gateway counters and backend state; answers 200 even when Edge is down. */
  usage: (id: string): Promise<ApiUsageResponse> =>
    get<ApiUsageResponse>(`/apis/${encodeURIComponent(id)}/usage`),
  publish: (body: PublishApiRequest): Promise<PublishApiResponse> =>
    post<PublishApiResponse>('/apis', body),
  update: (id: string, body: UpdateApiRequest): Promise<UpdateApiResponse> =>
    patch<UpdateApiResponse>(`/apis/${encodeURIComponent(id)}`, body),
  remove: (id: string): Promise<DeleteApiResponse> =>
    del<DeleteApiResponse>(`/apis/${encodeURIComponent(id)}`),
  updateSpec: (id: string, body: UpdateApiSpecRequest): Promise<UpdateApiSpecResponse> =>
    put<UpdateApiSpecResponse>(`/apis/${encodeURIComponent(id)}/spec`, body),
  createTestConsumer: (
    id: string,
    body: CreateTestConsumerRequest = {},
  ): Promise<CreateTestConsumerResponse> =>
    post<CreateTestConsumerResponse>(`/apis/${encodeURIComponent(id)}/test-consumer`, body),
  /* ── Private documentation access ─────────────────────────────────── */
  //
  // Who may *read* a private API's catalog entry and specification. Nothing
  // here is a grant: authorizing a viewer confers no ACL group and reaches no
  // gateway.

  viewers: (id: string, query: ListQuery = {}): Promise<ListApiViewersResponse> =>
    get<ListApiViewersResponse>(`/apis/${encodeURIComponent(id)}/viewers`, { ...query }),
  authorizeViewer: (
    id: string,
    body: AuthorizeApiViewerRequest,
  ): Promise<AuthorizeApiViewerResponse> =>
    post<AuthorizeApiViewerResponse>(`/apis/${encodeURIComponent(id)}/viewers`, body),
  revokeViewer: (id: string, userId: string): Promise<RevokeApiViewerResponse> =>
    del<RevokeApiViewerResponse>(
      `/apis/${encodeURIComponent(id)}/viewers/${encodeURIComponent(userId)}`,
    ),

  /* ── Specification history, change review and rollback ────────────── */

  revisions: (id: string, query: ListQuery = {}): Promise<ListApiRevisionsResponse> =>
    get<ListApiRevisionsResponse>(`/apis/${encodeURIComponent(id)}/revisions`, { ...query }),
  revision: (id: string, revisionId: string): Promise<GetApiRevisionResponse> =>
    get<GetApiRevisionResponse>(
      `/apis/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}`,
    ),
  /** What rolling back to this revision would change, against the current one. */
  revisionDiff: (id: string, revisionId: string): Promise<GetApiRevisionDiffResponse> =>
    get<GetApiRevisionDiffResponse>(
      `/apis/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/diff`,
    ),
  /** What uploading this document would change. Read-only despite the verb. */
  diffSpec: (id: string, body: DiffApiSpecRequest): Promise<DiffApiSpecResponse> =>
    post<DiffApiSpecResponse>(`/apis/${encodeURIComponent(id)}/spec/diff`, body),
  rollbackSpec: (id: string, revisionId: string): Promise<RollbackApiSpecResponse> =>
    post<RollbackApiSpecResponse>(
      `/apis/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/rollback`,
    ),

  /**
   * Rebuild the gateway deployment of an API the gateway no longer serves.
   *
   * Empty body: the rebuild replays what the portal already stores, so there
   * is nothing for the caller to choose.
   */
  restoreGateway: (id: string): Promise<RestoreApiGatewayResponse> =>
    post<RestoreApiGatewayResponse>(`/apis/${encodeURIComponent(id)}/restore-gateway`),

  /* ── Plugin palette ─────────────────────────────────────────────────── */
  //
  // Only the *state* crosses the wire: which palette plugins this API has on,
  // and how each is configured. The palette itself — the plugins, their fields
  // and their bounds — is the static `PROVIDER_PLUGINS` catalog the SPA imports
  // from `@ferrum-nexus/shared`, so there is nothing to fetch for it.

  listPlugins: (id: string): Promise<ListApiPluginsResponse> =>
    get<ListApiPluginsResponse>(`/apis/${encodeURIComponent(id)}/plugins`),
  setPlugin: (id: string, name: string, body: SetApiPluginRequest): Promise<SetApiPluginResponse> =>
    put<SetApiPluginResponse>(
      `/apis/${encodeURIComponent(id)}/plugins/${encodeURIComponent(name)}`,
      body,
    ),
  removePlugin: (id: string, name: string): Promise<DeleteApiPluginResponse> =>
    del<DeleteApiPluginResponse>(
      `/apis/${encodeURIComponent(id)}/plugins/${encodeURIComponent(name)}`,
    ),
};

/* ── Access requests & grants ───────────────────────────────────────────── */

export const accessRequestsApi = {
  list: (query: ListAccessRequestsQuery = {}): Promise<ListAccessRequestsResponse> =>
    get<ListAccessRequestsResponse>('/access-requests', { ...query }),
  create: (body: CreateAccessRequestRequest): Promise<CreateAccessRequestResponse> =>
    post<CreateAccessRequestResponse>('/access-requests', body),
  cancel: (id: string): Promise<CancelAccessRequestResponse> =>
    post<CancelAccessRequestResponse>(`/access-requests/${encodeURIComponent(id)}/cancel`),
  approve: (
    id: string,
    body: DecideAccessRequestRequest = {},
  ): Promise<ApproveAccessRequestResponse> =>
    post<ApproveAccessRequestResponse>(`/access-requests/${encodeURIComponent(id)}/approve`, body),
  deny: (id: string, body: DecideAccessRequestRequest = {}): Promise<DenyAccessRequestResponse> =>
    post<DenyAccessRequestResponse>(`/access-requests/${encodeURIComponent(id)}/deny`, body),
};

export const grantsApi = {
  list: (query: ListGrantsQuery = {}): Promise<ListGrantsResponse> =>
    get<ListGrantsResponse>('/grants', { ...query }),
  revoke: (id: string, body: RevokeGrantRequest = {}): Promise<RevokeGrantResponse> =>
    post<RevokeGrantResponse>(`/grants/${encodeURIComponent(id)}/revoke`, body),
  relinquish: (id: string): Promise<RelinquishGrantResponse> =>
    post<RelinquishGrantResponse>(`/grants/${encodeURIComponent(id)}/relinquish`, {}),
  requestTools: (id: string, body: RequestGrantToolsRequest): Promise<RequestGrantToolsResponse> =>
    post<RequestGrantToolsResponse>(`/grants/${encodeURIComponent(id)}/tool-requests`, body),
};

/* ── Credentials ────────────────────────────────────────────────────────── */

export const credentialsApi = {
  list: (query: ListCredentialsQuery = {}): Promise<ListCredentialsResponse> =>
    get<ListCredentialsResponse>('/credentials', { ...query }),
  issue: (body: IssueCredentialRequest): Promise<IssueCredentialResponse> =>
    post<IssueCredentialResponse>('/credentials', body),
  rotate: (id: string, body: RotateCredentialRequest = {}): Promise<RotateCredentialResponse> =>
    post<RotateCredentialResponse>(`/credentials/${encodeURIComponent(id)}/rotate`, body),
  remove: (id: string, clearType = false): Promise<DeleteCredentialResponse> =>
    del<DeleteCredentialResponse>(
      `/credentials/${encodeURIComponent(id)}${clearType ? '?clear_type=true' : ''}`,
    ),
};

/* ── Messaging ──────────────────────────────────────────────────────────── */

export const threadsApi = {
  list: (query: ListThreadsQuery = {}): Promise<ListThreadsResponse> =>
    get<ListThreadsResponse>('/threads', { ...query }),
  create: (body: CreateThreadRequest): Promise<CreateThreadResponse> =>
    post<CreateThreadResponse>('/threads', body),
  get: (id: string, query: GetThreadQuery = {}): Promise<GetThreadResponse> =>
    get<GetThreadResponse>(`/threads/${encodeURIComponent(id)}`, { ...query }),
  /** One older window of a conversation, for "load older messages". */
  messages: (
    id: string,
    query: ListThreadMessagesQuery = {},
  ): Promise<ListThreadMessagesResponse> =>
    get<ListThreadMessagesResponse>(`/threads/${encodeURIComponent(id)}/messages`, { ...query }),
  sendMessage: (id: string, body: SendMessageRequest): Promise<SendMessageResponse> =>
    post<SendMessageResponse>(`/threads/${encodeURIComponent(id)}/messages`, body),
};

/* ── Notifications ──────────────────────────────────────────────────────── */

export const notificationsApi = {
  list: (query: ListNotificationsQuery = {}): Promise<ListNotificationsResponse> =>
    get<ListNotificationsResponse>('/notifications', { ...query }),
  unreadCount: (): Promise<UnreadNotificationCountResponse> =>
    get<UnreadNotificationCountResponse>('/notifications/unread-count'),
  markRead: (body: MarkNotificationsReadRequest): Promise<MarkNotificationsReadResponse> =>
    post<MarkNotificationsReadResponse>('/notifications/read', body),
};

/* ── Admin ──────────────────────────────────────────────────────────────── */

export const adminApi = {
  getSettings: (): Promise<AdminSettingsResponse> => get<AdminSettingsResponse>('/admin/settings'),
  updateSettings: (body: UpdateSettingsRequest): Promise<UpdateSettingsResponse> =>
    put<UpdateSettingsResponse>('/admin/settings', body),
  smtpTest: (body: SmtpTestRequest = {}): Promise<SmtpTestResponse> =>
    post<SmtpTestResponse>('/admin/settings/smtp-test', body),
  getSso: (): Promise<SsoAdminSettingsResponse> => get<SsoAdminSettingsResponse>('/admin/sso'),
  updateSso: (body: UpdateSsoSettingsRequest): Promise<UpdateSsoSettingsResponse> =>
    put<UpdateSsoSettingsResponse>('/admin/sso', body),
  listEmailTemplates: (): Promise<ListEmailTemplatesResponse> =>
    get<ListEmailTemplatesResponse>('/admin/email-templates'),
  getEmailTemplate: (key: EmailTemplateKey): Promise<GetEmailTemplateResponse> =>
    get<GetEmailTemplateResponse>(`/admin/email-templates/${encodeURIComponent(key)}`),
  updateEmailTemplate: (
    key: EmailTemplateKey,
    body: UpdateEmailTemplateRequest,
  ): Promise<UpdateEmailTemplateResponse> =>
    put<UpdateEmailTemplateResponse>(`/admin/email-templates/${encodeURIComponent(key)}`, body),
  resetEmailTemplate: (key: EmailTemplateKey): Promise<ResetEmailTemplateResponse> =>
    del<ResetEmailTemplateResponse>(`/admin/email-templates/${encodeURIComponent(key)}`),
  massEmail: (body: MassEmailRequest): Promise<MassEmailResponse> =>
    post<MassEmailResponse>('/admin/mass-email', body),
  auditLogs: (query: ListAuditLogsQuery = {}): Promise<ListAuditLogsResponse> =>
    get<ListAuditLogsResponse>('/admin/audit-logs', { ...query }),
  reconcileCredentials: (
    body: ReconcileCredentialsRequest,
  ): Promise<ReconcileCredentialsResponse> =>
    post<ReconcileCredentialsResponse>('/admin/credentials/reconcile', body),
  reconcileGateway: (): Promise<ReconcileGatewayResponse> =>
    post<ReconcileGatewayResponse>('/admin/gateway/reconcile', {}),
  repairGatewayReferences: (
    body: RepairGatewayReferencesRequest,
  ): Promise<RepairGatewayReferencesResponse> =>
    post<RepairGatewayReferencesResponse>('/admin/gateway/repair', body),
};

/* ── Admin: god mode (super_admin only) ─────────────────────────────────── */

export const godApi = {
  revokeGrant: (body: GodRevokeGrantRequest): Promise<GodRevokeGrantResponse> =>
    post<GodRevokeGrantResponse>('/admin/god/revoke-grant', body),
  deleteApi: (body: GodDeleteApiRequest): Promise<GodDeleteApiResponse> =>
    post<GodDeleteApiResponse>('/admin/god/delete-api', body),
  disableUser: (body: GodDisableUserRequest): Promise<GodDisableUserResponse> =>
    post<GodDisableUserResponse>('/admin/god/disable-user', body),
  broadcast: (body: GodBroadcastRequest): Promise<GodBroadcastResponse> =>
    post<GodBroadcastResponse>('/admin/god/broadcast', body),
};

/* ── Public branding ────────────────────────────────────────────────────── */

export const brandingApi = {
  get: (): Promise<BrandingResponse> => get<BrandingResponse>('/branding'),
};

/** Read-only shared v1 manifest intake; no apply endpoint exists. */
export const serviceManifestsApi = {
  preview: (body: PreviewServiceManifestRequest): Promise<PreviewServiceManifestResponse> =>
    post<PreviewServiceManifestResponse>('/service-manifests/preview', body),
};
