/**
 * Cross-cutting constants and naming helpers shared by server and web.
 *
 * Everything here is pure and dependency-free: naming conventions for Ferrum
 * Edge objects, cookie/header names, and UI/pagination defaults.
 */

import type {
  BrandingFontPreset,
  BrandingLoginLayout,
  BrandingRadius,
  BrandingSidebarStyle,
} from './entities.js';

const MCP_ACL_GROUP = /^nexus:api:([^:]+):mcp:(?:all|tool:[^:]+)$/;

/* ── Ferrum Edge naming ─────────────────────────────────────────────────── */

/** Prefix of every ACL group Nexus manages on the gateway. */
export const ACL_GROUP_PREFIX = 'nexus:api:';

/** Suffix of an "approved access" ACL group. */
export const ACL_GROUP_APPROVED_SUFFIX = ':approved';

/**
 * ACL group added to a consumer when access to an API is approved.
 *
 * @example aclGroupForApi('a1b2') // 'nexus:api:a1b2:approved'
 */
export function aclGroupForApi(apiId: string): string {
  return `${ACL_GROUP_PREFIX}${apiId}${ACL_GROUP_APPROVED_SUFFIX}`;
}

/**
 * Extract the API id from an ACL group produced by {@link aclGroupForApi},
 * or `null` when the string is not a Nexus-managed group.
 */
export function apiIdFromAclGroup(group: string): string | null {
  const mcp = MCP_ACL_GROUP.exec(group);
  if (mcp) return mcp[1] ?? null;
  if (!group.startsWith(ACL_GROUP_PREFIX) || !group.endsWith(ACL_GROUP_APPROVED_SUFFIX)) {
    return null;
  }
  const id = group.slice(ACL_GROUP_PREFIX.length, group.length - ACL_GROUP_APPROVED_SUFFIX.length);
  return id.length > 0 ? id : null;
}

/**
 * The most ACL groups Ferrum Edge accepts on one consumer
 * (`MAX_ACL_GROUPS_PER_CONSUMER`; `acl_groups.maxItems` in its OpenAPI).
 *
 * Every grant puts its REST group, and on an agent API either the MCP-all group
 * or one group per approved tool, on the grantee identity's single consumer,
 * so a heavy identity can reach it. Nexus refuses a change that would take a
 * consumer past it before the write (issue #729).
 */
export const MAX_ACL_GROUPS_PER_CONSUMER = 500;

/** Prefix of the Edge consumer username owned by a Nexus user account. */
export const CONSUMER_USERNAME_PREFIX = 'nexus-user-';

/** Prefix of the Edge consumer username used for a provider's test consumer. */
export const TEST_CONSUMER_USERNAME_PREFIX = 'nexus-test-';

/**
 * Username of the single Ferrum consumer owned by a Nexus user in a namespace.
 *
 * @example consumerUsernameForUser('u-1') // 'nexus-user-u-1'
 */
export function consumerUsernameForUser(userId: string): string {
  return `${CONSUMER_USERNAME_PREFIX}${userId}`;
}

/** Prefix of the Edge consumer username used for an application identity. */
export const APPLICATION_CONSUMER_USERNAME_PREFIX = 'nexus-app-';

/**
 * Username of the Ferrum consumer that *is* an application identity.
 *
 * Derived from the application id rather than its name for the same reason the
 * account's is derived from the user id: `access_control` matches usernames
 * byte-for-byte, so the identity must never move when somebody renames
 * something.
 *
 * @example consumerUsernameForApplication('a-1') // 'nexus-app-a-1'
 */
export function consumerUsernameForApplication(applicationId: string): string {
  return `${APPLICATION_CONSUMER_USERNAME_PREFIX}${applicationId}`;
}

/**
 * Username of the throwaway test consumer a provider may create for their API.
 *
 * @example testConsumerUsername('api-1') // 'nexus-test-api-1'
 */
export function testConsumerUsername(apiId: string): string {
  return `${TEST_CONSUMER_USERNAME_PREFIX}${apiId}`;
}

/** Default Ferrum Edge namespace Nexus manages (overridable via `FERRUM_NAMESPACE`). */
export const DEFAULT_FERRUM_NAMESPACE = 'nexus';

/**
 * Gateway listen path for a published API: `/<namespace>/<slug>`.
 *
 * @example listenPathFor('nexus', 'billing') // '/nexus/billing'
 */
export function listenPathFor(namespace: string, slug: string): string {
  return `/${namespace}/${slug}`;
}

/* ── Auth plugins ───────────────────────────────────────────────────────── */

/**
 * Ferrum Edge authentication plugin an API may be protected with.
 * These are the exact Edge plugin names (`GET /plugins`).
 */
export type AuthPluginType = 'key_auth' | 'basic_auth' | 'jwt_auth';

/** Every selectable auth plugin, in UI display order. */
export const AUTH_PLUGIN_TYPES = [
  'key_auth',
  'basic_auth',
  'jwt_auth',
] as const satisfies readonly AuthPluginType[];

/** Human-readable labels for {@link AuthPluginType}. */
export const AUTH_PLUGIN_LABELS: Readonly<Record<AuthPluginType, string>> = {
  key_auth: 'API Key',
  basic_auth: 'HTTP Basic',
  jwt_auth: 'JWT',
};

/**
 * Ferrum Edge consumer credential type (the key inside `Consumer.credentials`)
 * satisfied by each auth plugin. Note the names intentionally differ from the
 * plugin names on the Edge API.
 */
export const CREDENTIAL_TYPE_FOR_PLUGIN = {
  key_auth: 'keyauth',
  basic_auth: 'basicauth',
  jwt_auth: 'jwt',
} as const satisfies Readonly<Record<AuthPluginType, string>>;

/** Ferrum Edge credential type keys Nexus manages. */
export type EdgeCredentialType = (typeof CREDENTIAL_TYPE_FOR_PLUGIN)[AuthPluginType];

/** Name of the Edge plugin used to restrict a requestable API to its ACL group. */
export const ACCESS_CONTROL_PLUGIN = 'access_control';

/** Name of the Edge plugin used to enforce a per-API rate limit. */
export const RATE_LIMIT_PLUGIN = 'rate_limiting';

/* ── OpenAPI enforcement ────────────────────────────────────────────────── */

/**
 * How much of the uploaded OpenAPI document the gateway actually enforces.
 *
 * - `docs_only` — the historical behaviour, and still the default: the document
 *   is stored, rendered in the catalog and handed to clients, but the proxy is
 *   a reverse proxy with auth in front of it. A path the document never
 *   declares reaches the backend like any other.
 * - `routes` — Edge additionally rejects any request whose **path and method**
 *   the current revision does not declare, with `400`.
 *
 * Request and response *body* validation is deliberately not offered. It needs
 * the schemas materialised out of the document — `$ref` resolution, Swagger
 * conversion, draft selection — which is Edge's own spec importer's job, not a
 * portal's.
 */
export const SPEC_ENFORCEMENT_LEVELS = ['docs_only', 'routes'] as const;

/** One entry of {@link SPEC_ENFORCEMENT_LEVELS}. */
export type SpecEnforcementLevel = (typeof SPEC_ENFORCEMENT_LEVELS)[number];

/** The level a row carries when nobody chose one. */
export const DEFAULT_SPEC_ENFORCEMENT: SpecEnforcementLevel = 'docs_only';

/** Runtime type guard for {@link SpecEnforcementLevel}. */
export function isSpecEnforcementLevel(value: unknown): value is SpecEnforcementLevel {
  return (
    typeof value === 'string' && (SPEC_ENFORCEMENT_LEVELS as readonly string[]).includes(value)
  );
}

/* ── Proxy runtime settings ─────────────────────────────────────────────── */

/**
 * HTTP methods a proxy's `allowed_methods` may name, in the order of Ferrum
 * Edge's own enum. Anything outside this set is a `400` from the gateway.
 */
export const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'CONNECT',
] as const;

/** One entry of {@link HTTP_METHODS}. */
export type HttpMethod = (typeof HTTP_METHODS)[number];

/**
 * Shortest backend timeout the portal will accept, in milliseconds.
 *
 * Edge's own floor is 0 ("disabled") on the read and write timeouts, which is
 * not a setting a provider should be able to choose from a portal form: a
 * hung upstream would then hold a gateway worker indefinitely. The portal
 * therefore exposes a positive range only, and "leave it to the gateway
 * default" is expressed by sending no timeouts at all.
 */
export const MIN_BACKEND_TIMEOUT_MS = 100;

/** Longest backend timeout the portal will accept, in milliseconds (5 minutes). */
export const MAX_BACKEND_TIMEOUT_MS = 300_000;

/** Edge's default TCP connect timeout, shown as the placeholder on the form. */
export const DEFAULT_BACKEND_CONNECT_TIMEOUT_MS = 5_000;

/** Edge's default backend read timeout. */
export const DEFAULT_BACKEND_READ_TIMEOUT_MS = 30_000;

/** Edge's default backend write timeout. */
export const DEFAULT_BACKEND_WRITE_TIMEOUT_MS = 30_000;

/* ── Cookies, headers, storage keys ─────────────────────────────────────── */

/** HttpOnly session cookie holding the opaque session token. */
export const SESSION_COOKIE = 'nexus_session';

/** Readable (non-HttpOnly) cookie half of the double-submit CSRF pair. */
export const CSRF_COOKIE = 'nexus_csrf';

/** Request header that must echo the {@link CSRF_COOKIE} value on mutations. */
export const CSRF_HEADER = 'X-Nexus-CSRF';

/** Lowercased {@link CSRF_HEADER}, matching Node's normalized header keys. */
export const CSRF_HEADER_LOWER = 'x-nexus-csrf';

/** Selects the namespace of a Ferrum Edge Admin API request. */
export const FERRUM_NAMESPACE_HEADER = 'X-Ferrum-Namespace';

/** Response header Edge stamps on an accepted write its data plane will not route. */
export const FERRUM_NAMESPACE_UNSERVED_HEADER = 'X-Ferrum-Namespace-Unserved';

/** Ferrum Edge attribution header and value for resources created by Nexus. */
export const FERRUM_PROVISIONED_BY_HEADER = 'X-Ferrum-Provisioned-By';
export const FERRUM_PROVISIONED_BY_VALUE = 'ferrum-nexus';

/** localStorage key persisting the user's light/dark theme choice. */
export const THEME_STORAGE_KEY = 'nexus:theme';

/**
 * `localStorage` key caching the portal's configured `default_theme`, so the
 * pre-paint bootstrap script can honour it before the branding payload loads.
 */
export const THEME_DEFAULT_STORAGE_KEY = 'nexus:theme-default';

/* ── Email templates ────────────────────────────────────────────────────── */

/** Key identifying a stored, admin-editable email template. */
export type EmailTemplateKey =
  | 'verification'
  | 'password_reset'
  | 'access_approved'
  | 'access_denied'
  | 'access_revoked'
  | 'message_received'
  | 'mass'
  | 'credential_rotated'
  | 'spec_updated';

/** Every email template key, in admin UI display order. */
export const EMAIL_TEMPLATE_KEYS = [
  'verification',
  'password_reset',
  'access_approved',
  'access_denied',
  'access_revoked',
  'message_received',
  'mass',
  'credential_rotated',
  'spec_updated',
] as const satisfies readonly EmailTemplateKey[];

/**
 * Templates whose message carries a single-use sign-in link (email verification,
 * password reset). Their queued mail is stored sealed, and only a `super_admin`
 * may change their wording, as with the SMTP settings that deliver it.
 */
export const BEARER_EMAIL_TEMPLATE_KEYS: readonly EmailTemplateKey[] = [
  'verification',
  'password_reset',
];

/** Human-readable labels for {@link EmailTemplateKey}. */
export const EMAIL_TEMPLATE_LABELS: Readonly<Record<EmailTemplateKey, string>> = {
  verification: 'Email verification',
  password_reset: 'Password reset',
  access_approved: 'Access request approved',
  access_denied: 'Access request denied',
  access_revoked: 'Access revoked',
  message_received: 'New message received',
  mass: 'Mass email',
  credential_rotated: 'Credential rotated',
  spec_updated: 'API specification changed',
};

/* ── Defaults and limits ────────────────────────────────────────────────── */

/** Default `limit` applied to list endpoints when the caller omits one. */
export const DEFAULT_PAGE_SIZE = 25;

/** Largest `limit` a list endpoint will honour. */
export const MAX_PAGE_SIZE = 200;

/**
 * The `application_id` query value meaning "the account's own identity", on
 * the endpoints where an absent parameter would mean something else — a query
 * string has no `null`.
 */
export const ACCOUNT_IDENTITY_SCOPE = 'account';

/** Session idle lifetime in seconds (12 hours). */
export const DEFAULT_SESSION_TTL_SECONDS = 43_200;

/**
 * Absolute session lifetime in seconds (7 days), measured from sign-in.
 * Sliding expiry never extends a session past it.
 */
export const DEFAULT_SESSION_MAX_AGE_SECONDS = 604_800;

/** Email verification token lifetime in seconds (24 hours). */
export const EMAIL_VERIFICATION_TTL_SECONDS = 86_400;

/** Password reset token lifetime in seconds (1 hour). */
export const PASSWORD_RESET_TTL_SECONDS = 3_600;

/**
 * Minimum gap between two password-reset emails for the same account.
 *
 * A second `POST /api/auth/forgot-password` inside this window is answered
 * exactly like the first but sends nothing, so the endpoint cannot be used to
 * flood someone's inbox. It never changes the response, so it also cannot be
 * used to tell an existing address from an unknown one.
 */
export const PASSWORD_RESET_THROTTLE_SECONDS = 600;

/**
 * Minimum gap between two verification emails for the same account.
 *
 * Same contract as {@link PASSWORD_RESET_THROTTLE_SECONDS}: a resend inside the
 * window is answered identically and sends nothing.
 */
export const VERIFICATION_RESEND_THROTTLE_SECONDS = 600;

/** Outbox worker poll interval in milliseconds. */
export const OUTBOX_POLL_INTERVAL_MS = 5_000;

/** Maximum delivery attempts before an outbox row is marked `failed`. */
export const OUTBOX_MAX_ATTEMPTS = 5;

/** Minimum accepted password length at registration. */
export const MIN_PASSWORD_LENGTH = 12;

/** Maximum length of an access-request justification. */
export const MAX_JUSTIFICATION_LENGTH = 2_000;

/**
 * Largest `limit` a rate limit may ask for.
 *
 * This is Ferrum Edge's own ceiling on the `rate_limiting` plugin's
 * `max_requests`. Nexus validates against it so an out-of-range value is a
 * `400 VALIDATION_FAILED` from the portal rather than a `400` from the gateway
 * half-way through publishing.
 */
export const MAX_RATE_LIMIT_REQUESTS = 1_000_000;

/** Longest rate-limit window Edge accepts, in seconds (24 hours). */
export const MAX_RATE_LIMIT_WINDOW_SECONDS = 86_400;

/** Maximum number of origins the Edge `cors` plugin accepts in one config. */
export const MAX_CORS_ORIGINS = 64;

/** Maximum size in bytes of an uploaded OpenAPI document. */
export const MAX_SPEC_BYTES = 2 * 1024 * 1024;

/** Maximum object/array nesting, counting the document root as level one. */
export const MAX_SPEC_DEPTH = 200;

/**
 * Maximum number of aliases in one YAML document, whatever they name.
 *
 * Writing a document out again names every shared object with an anchor, and
 * the serializer looks for each free name from the first one on.
 */
export const MAX_SPEC_ALIASES = 2_000;

/**
 * Maximum number of places one YAML anchor may be used at, its own included,
 * counting an alias inside an aliased node once for each use of that node.
 */
export const MAX_SPEC_ANCHOR_USES = 100;

/** Maximum schema nesting depth the OpenAPI documentation viewer expands. */
export const MAX_OPENAPI_SCHEMA_RENDER_DEPTH = 12;

/** Enum values the OpenAPI documentation viewer shows per schema occurrence. */
export const MAX_OPENAPI_ENUM_CHIPS = 12;

/**
 * Maximum size in UTF-8 bytes of an OpenAPI document's text once its YAML
 * aliases are resolved: every mapping key and scalar, counted at every place it
 * occurs.
 *
 * {@link MAX_SPEC_BYTES} bounds the upload, not what it decodes to. A YAML alias
 * repeats its anchor wherever it appears, and nothing that reads the parsed
 * document — the catalog's re-serialization above all — preserves the alias, so
 * one large anchored scalar named a hundred times would otherwise become a
 * hundred copies of itself in server memory. Without aliases a document's keys
 * and scalars never add up to more than its source bytes (no JSON or YAML
 * escape encodes to more UTF-8 than it is written in, bar the two-character
 * `\L`/`\P` line separators), so twice {@link MAX_SPEC_BYTES} leaves every
 * document that merely reuses small fragments as much again of headroom, while
 * capping the expansion at a small multiple of the upload rather than about a
 * hundred. The document as the catalog serves it — pretty-printed JSON or
 * re-serialized YAML — is bounded by this too: an upload whose rendering is
 * larger is refused, and the catalog refuses to serve one.
 */
export const MAX_SPEC_EXPANDED_BYTES = 2 * MAX_SPEC_BYTES;

/**
 * Maximum upstream URL length, whether typed or expanded from an OpenAPI
 * server. It holds for the URL as written and as normalized; see
 * `isUpstreamUrlWithinLimit`.
 */
export const MAX_UPSTREAM_URL_LENGTH = 2_000;

/**
 * Maximum number of path items an uploaded OpenAPI document may declare.
 *
 * {@link MAX_SPEC_BYTES} alone is not a bound on *structure*: a server-valid
 * 2 MiB JSON document fits tens of thousands of minimal operations, and the SPA
 * renders one card per operation, so a single publish could freeze every
 * catalog viewer. The largest real-world public APIs sit far below this —
 * Stripe and GitHub are in the hundreds of paths, the biggest Azure surfaces in
 * the low thousands — so this is generous for anything a portal legitimately
 * fronts while still being a hard ceiling on render cost.
 */
export const MAX_SPEC_PATHS = 2_000;

/**
 * Maximum number of operations (path × HTTP method) an uploaded OpenAPI
 * document may declare, counted after Path Item references resolve: a path
 * that is a `$ref` counts the operations of the Path Item it resolves to, as
 * the documentation viewer lists them and Edge routes them, so a Path Item that
 * many paths reference counts once per path. Sized against the same real-world
 * APIs as {@link MAX_SPEC_PATHS}, allowing a healthy average of methods per
 * path.
 */
export const MAX_SPEC_OPERATIONS = 3_000;

/**
 * Maximum number of things the documentation viewer has to walk in one uploaded
 * document: schema nodes, parameter entries, media types, response entries and
 * tag entries, added together.
 *
 * Paths and operations are not a bound on render cost. One operation can carry
 * thousands of parameters, dozens of media types per body, and schemas whose
 * expansion dwarfs both — none of which {@link MAX_SPEC_PATHS} or
 * {@link MAX_SPEC_OPERATIONS} count, and none of which {@link MAX_SPEC_BYTES}
 * bounds either, because the viewer's cost is in the structure rather than the
 * transfer. This counts what the renderer actually walks.
 *
 * Sized to sit above anything a portal legitimately fronts — the largest public
 * APIs that fit inside {@link MAX_SPEC_BYTES} are an order of magnitude below
 * it — while still refusing a document packed to that byte limit with the
 * smallest nodes it can hold, which is the shape a hostile upload takes. The
 * viewer additionally bounds what it renders, so this is the outer fence rather
 * than the only one.
 *
 * What a unit is, and how the server's count relates to what the viewer
 * spends, is one contract. The table in
 * `shared/test-fixtures/openapi-schema-render-units.json` is checked against
 * both the server and SchemaView.
 *
 * - One schema occurrence costs what SchemaView charges for it: one per schema
 *   node, primitive or not; one per property, `items` and composition entry
 *   (of the first of `oneOf`, `anyOf` and `allOf` the schema declares); and
 *   one per enum chip, up to {@link MAX_OPENAPI_ENUM_CHIPS}. Nothing else a
 *   schema declares is charged, as nothing else renders as a row or a chip.
 * - A `$ref` to an object in the document (`#/…`) costs two at every
 *   occurrence, its own row and its target's, and the rest of the target is
 *   charged once per document. Any other `$ref`, which the viewer shows as
 *   unresolved, costs one.
 * - Parameter rows and response entries cost one at every occurrence, and a
 *   path-item parameter one under every operation beneath it. Media types cost
 *   one each. The schemas and media types of a referenced parameter, request
 *   body or response are charged once per document. The schemas of an inline
 *   path-item parameter are charged once per path, not once per operation
 *   beneath it, so a Path Item that several paths reference charges them at
 *   each, as an inline copy would.
 * - Each entry of an operation's `tags` costs one: the viewer lists the
 *   operation once under each tag.
 * - Operations are read through each path's Path Item references, so a Path
 *   Item that several paths reference costs, at every one of them, what an
 *   inline copy would.
 *
 * The count is therefore what rendering each part of the document once costs.
 * It is not an upper bound on what the viewer spends across all of a
 * document's pages: the viewer renders a target again at every reference to it
 * and bounds that repetition with its own per-page allowance
 * (`MAX_PAGE_NODES`). Everywhere else the server counts at least as much: it
 * neither stops at {@link MAX_OPENAPI_SCHEMA_RENDER_DEPTH} nor collapses a
 * circular reference to one marker. Counting stops at the first unit over this
 * ceiling.
 */
export const MAX_SPEC_RENDER_UNITS = 100_000;

/**
 * HTTP methods that make a key of an OpenAPI path item an *operation*. Every
 * other key (`parameters`, `summary`, `servers`, `$ref`, extensions) is not.
 */
export const OPENAPI_OPERATION_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const satisfies readonly string[];

/**
 * UTF-16 code units of provider text made into comparison keys that one work
 * unit pays for, in both revision comparisons. Charged on a running total
 * across one comparison and rounded up once at its end, so many short keys
 * cost their combined length rather than a unit each.
 */
export const SPEC_KEY_CODE_UNITS_PER_UNIT = 256;

/**
 * Most units keying one document's text can cost. A comparison keys each
 * object's text once, and that text is made of the document's keys and
 * scalars, of which no accepted document has more than
 * {@link MAX_SPEC_EXPANDED_BYTES} UTF-8 bytes, and so no more UTF-16 code
 * units: about 16 000 units.
 */
export const MAX_SPEC_KEY_UNITS = Math.ceil(MAX_SPEC_EXPANDED_BYTES / SPEC_KEY_CODE_UNITS_PER_UNIT);

/**
 * Most work units one comparison of two OpenAPI revisions may spend
 * (`server/src/publishing/spec-changes.ts`). Two kinds of work are charged:
 *
 * - **Walking**, at every comparison that does it: one unit per operation,
 *   request body, parameter, response, media type, schema pair and property
 *   compared, and one per sixteen enum or `required` entries read.
 * - **Keying** provider text (enum strings, property and `required` names,
 *   parameter `in` and `name`), once per enum array, schema object or
 *   parameter object however many comparisons reach it, at
 *   {@link SPEC_KEY_CODE_UNITS_PER_UNIT}.
 *
 * The ceiling adds up, for each of the two documents:
 *
 * - {@link MAX_SPEC_RENDER_UNITS}, for the parameter rows, response entries,
 *   media types, schema nodes and properties the comparison reads, which the
 *   render count charges wherever the comparison reads them;
 * - two units per operation, for the operation and its request body, which
 *   the render count does not charge: 2 × {@link MAX_SPEC_OPERATIONS};
 * - {@link MAX_SPEC_KEY_UNITS}, for the keyed text.
 *
 * That is 2 × (100 000 + 6 000 + 16 384) = 244 768, which a pair of documents
 * of the same shape fits whatever their size: one made of many small inline
 * parameters, say. Three things the render count charges less than the
 * comparison reads can still take a pair past it: a component reached from
 * more than one of parameters, request bodies and responses, compared once for
 * each but counted once; a request body or response written as a `$ref`,
 * counted once but compared under every operation that names it; and an enum
 * longer than the twelve values the viewer shows. So can very many `$ref`s with
 * keywords beside them, whose targets are read for context. A comparison that reaches
 * the ceiling stops and reports itself as incomplete rather than running on,
 * never as having found nothing.
 */
export const MAX_SPEC_CHANGE_UNITS =
  2 * (MAX_SPEC_RENDER_UNITS + 2 * MAX_SPEC_OPERATIONS + MAX_SPEC_KEY_UNITS);

/**
 * Most changes one comparison lists. Every change is still counted, so the
 * totals stay accurate past it; breaking changes are listed first, so the ones
 * a caller most needs to read are the last to be cut.
 */
export const MAX_SPEC_CHANGES_LISTED = 100;

/**
 * Longest provider-written string (a path template, a parameter or property
 * name, an enum value) a listed change carries, in UTF-16 code units. Longer
 * ones are cut and end in `…`. It keeps a stored change summary small whatever
 * the document spells out.
 */
export const MAX_SPEC_CHANGE_TEXT = 200;

/**
 * Change summaries kept per API, newest first. A summary outlives the
 * revision documents `NEXUS_SPEC_HISTORY_LIMIT` prunes, so it needs a bound of
 * its own; each one is at most {@link MAX_SPEC_CHANGES_LISTED} entries.
 */
export const SPEC_CHANGE_HISTORY_LIMIT = 100;

/** Largest page of change summaries `GET /api/catalog/:slug/changes` returns. */
export const MAX_SPEC_CHANGE_PAGE_SIZE = 20;

/**
 * How long one spec-change email covers, per API and recipient. A provider
 * publishing several revisions inside it sends each grantee one email, for the
 * first; it links to the change history, which lists the rest.
 */
export const SPEC_CHANGE_EMAIL_WINDOW_MS = 60 * 60 * 1000;

/** Changes a spec-change notice names before it says how many more there are. */
export const SPEC_CHANGE_NOTICE_NAMED = 5;

/**
 * Clamp a caller-supplied page size into `[1, MAX_PAGE_SIZE]`, falling back to
 * {@link DEFAULT_PAGE_SIZE} when it is absent or not a finite number.
 */
export function clampPageSize(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE;
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  return Math.min(floored, MAX_PAGE_SIZE);
}

/* ── Branding presets ────────────────────────────────────────────────────── */

/** Corner rounding presets, in ascending order. */
export const BRANDING_RADII: readonly BrandingRadius[] = ['none', 'sm', 'md', 'lg'];

/** Typeface presets the SPA bundles. */
export const BRANDING_FONT_PRESETS: readonly BrandingFontPreset[] = ['system', 'inter', 'manrope'];

/** Navigation rail treatments. */
export const BRANDING_SIDEBAR_STYLES: readonly BrandingSidebarStyle[] = ['surface', 'contrast'];

/** Sign-in page compositions. */
export const BRANDING_LOGIN_LAYOUTS: readonly BrandingLoginLayout[] = ['split', 'centered'];

/** Most footer links an operator may configure. */
export const MAX_BRANDING_FOOTER_LINKS = 5;

/** Longest footer link label. */
export const MAX_BRANDING_LINK_LABEL_LENGTH = 60;

/** Longest footer text line. */
export const MAX_BRANDING_FOOTER_TEXT_LENGTH = 200;

/**
 * Opaque CSS hex colours accepted for branding: `#rgb` or `#rrggbb`.
 *
 * CSS also has 4- and 8-digit forms (with alpha), but the native colour swatch
 * (`<input type="color">`) and the derived palette only render opaque
 * `#rrggbb`. Five- and seven-digit strings are not CSS colours at all. Writes
 * that match this pattern are stored as lowercase `#rrggbb` via
 * {@link normalizeBrandingHexColor}.
 */
export const BRANDING_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * Expand a branding colour to lowercase `#rrggbb`. Returns `null` when the
 * input is not a 3- or 6-digit CSS hex colour.
 */
export function normalizeBrandingHexColor(input: string): string | null {
  const trimmed = input.trim();
  if (!BRANDING_HEX_COLOR.test(trimmed)) return null;
  const hex = trimmed.slice(1).toLowerCase();
  if (hex.length === 6) return `#${hex}`;
  return `#${hex
    .split('')
    .map((digit) => digit + digit)
    .join('')}`;
}

/** Reserved non-deliverable domain for retained accounts whose address was released. */
export const RELEASED_EMAIL_DOMAIN = 'released.nexus.invalid';

/** These addresses may never be registered, provisioned, or delivered mail. */
export function isReleasedEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(`@${RELEASED_EMAIL_DOMAIN}`);
}

/**
 * Longest subject of a new conversation (`POST /api/threads`), in UTF-16 code
 * units after trimming, as the server's validation counts them.
 */
export const MAX_THREAD_SUBJECT_LENGTH = 200;
