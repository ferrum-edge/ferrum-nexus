# Changelog

All notable changes to Ferrum Nexus are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security

- Explicitly disabling a stored single sign-on provider now revokes sessions for
  every account linked under that provider id across all issuers (fail closed,
  matching provider removal and pre-#744 behaviour), so a link left under the
  same provider id at another issuer (for example, by a rolled-back
  `NEXUS_OIDC_PROVIDERS` override) does not keep its session. A pure login
  policy switch to `local_only` keeps issuer-scoped revocation.

- **MySQL over a connection without TLS may need a URL change** (mysql2 3.26).
  The driver no longer fetches the server's RSA public key over a connection
  without TLS unless told to, so a `caching_sha2_password` account (the MySQL 8
  default) whose login cache is cold, such as after a server restart, and every
  `sha256_password` account fail to connect with
  `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Before upgrading, add TLS
  (`?ssl={"verifyIdentity":true}`), pin the key (`?serverPublicKey=`), or, only
  on a trusted path such as loopback, opt in with
  `?allowPublicKeyRetrieval=true` to `NEXUS_DB_URL`; see
  [MySQL](docs/operations.md#authenticating-over-a-connection-without-tls).
  Nexus does not opt in for you. Connections that already use TLS, and
  `mysql_native_password` accounts, are unaffected by this. The same release
  also refuses to start with `enableCleartextPlugin` set to anything but `true`
  or `false`, or `maxPreparedStatements` set to anything but a positive integer,
  in the URL.

### Changed

- Dependabot proposes `vitest` and every `@vitest/*` package (such as
  `@vitest/coverage-v8`, which pins `vitest` as an exact peer) in one `vitest`
  group PR, majors included, so a major no longer arrives as two PRs that each
  break the lockfile. Within the group Dependabot still updates them one at a
  time and can leave one behind (as in #775); `produce-locks` fails such a PR
  until the pins are aligned by hand.

## [0.6.0] - 2026-11-21

Paired with Ferrum Edge `v0.9.20`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v0.9.20)), which
includes Edge `v0.9.17`'s fixes for the published QUIC advisories affecting `v0.9.15`
and the stricter configuration and traffic admission of `v0.9.19` and `v0.9.20`.
**Breaking: Ferrum Nexus is in buildout, and no upgrade paths will be designed
until 1.0.** Every earlier migration is folded into one base schema per backend,
and a database created by `v0.5.2` or earlier is refused at startup rather than
migrated: `v0.6.0` needs a new, empty database. Also in this release: a durable
worker finishes grant revocations whose gateway half was interrupted and rolls back
interrupted approvals, credential deletes are checked against the Edge read they
were decided from (atomically only on an Edge with ferrum-edge#7393; on the
pinned v0.9.20 Nexus re-reads the consumer's tag just before an unconditional
delete), and several Nexus security fixes. See
[`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/release-notes.md)
for the supported combination and how to move from `v0.5.2`.

### Breaking

- **One base schema, and no upgrade path before 1.0.** Ferrum Nexus is in
  buildout, and no upgrade paths will be designed until 1.0. Every migration,
  `001_initial` through `015_access_gateway_jobs` (including the never separately released
  `014_mysql_text_capacity` and `015_access_gateway_jobs`), is folded into a
  single base schema per backend: `server/src/db/schema/base.sql`,
  `base.pg.sql`, `base.mysql.sql`, and `BASE_INDEXES` in the MongoDB adapter.
  A new database is created directly at the final schema. The migration files,
  the released-migration checksum manifest (`released-migrations.ts`, its
  MongoDB snapshots and its test) and the released-baseline upgrade suite are
  removed.
  **A database created by `v0.5.2` or earlier is not migrated.** At startup,
  and in `npm run migrate`, Nexus reads `schema_migrations`. A pre-0.6
  migration chain, or a base schema generation other than its own, makes it
  exit non-zero without changing the schema or data, with an error that says
  to start
  against a new, empty database. Stop Nexus and take a paired Nexus and Edge
  backup, with their secrets, before changing either side (it is the rollback
  to `v0.5.2` and its Edge release), then recreate the database, deal with the
  old portal's resources in the Edge namespace, and register the first
  administrator again; see
  [schema and upgrades before 1.0](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#schema-and-upgrades-before-10)
  and [moving to a new release](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#moving-to-a-new-release).
  The ledger now holds one entry, the base schema's generation
  (`000_base_v0_6`). It is bumped whenever the base schema changes before 1.0,
  so a later release that edits the schema also refuses databases created
  before the edit. `npm run migrate`
  keeps its name; it creates or verifies the schema and prints
  `Schema ready (driver: …).`

### Added

- A scheduled **Edge Main Drift** workflow (`.github/workflows/edge-main-drift.yml`, weekly and
  on demand, never a required check) runs the real-stack acceptance suite against unreleased
  Ferrum Edge `main` (ferrum-edge/ferrum-contracts#76). It resolves Edge's `latest` image, which
  Edge's Main Latest Image workflow moves only to a `main` commit whose CI passed. It verifies the
  digest's keyless Cosign signature against that workflow, reads the Edge commit from the signed
  image's revision label, and runs `./e2e/run.sh` with `FERRUM_EDGE_IMAGE` set to that digest. A
  failing suite, or a check that could not run, opens or updates the one issue labelled
  `edge-main-drift` whose body carries the workflow's marker; only a clean run closes it. The
  issue also names ferrum-contracts' `main_branch_delta` commit and whether it covers the checked
  commit. Only that job holds `issues: write`, with the repository's own `GITHUB_TOKEN`. A pull
  request that changes the workflow runs the suite without touching the issue.

- The acceptance suite saves every palette plugin through the portal with every key it offers,
  checks the gateway stores each key, replays the stored rows and removes them. The case fails
  when the palette gains a plugin or key it does not set. Run against Edge `main`, it would have
  flagged the `ip_restriction.mode` key the palette wrote before #731 (#727).

- Grantees can give up access they no longer need
  (`POST /api/grants/:id/relinquish`, **Give up access** on an API's Access
  tab). Before, only the API's owner or an admin could withdraw a grant, so a
  client could shed an application's access to one API only by deleting the
  whole application and every credential it held. It runs the same
  lease-held, rollback-safe withdrawal as a revoke, is allowed only to the
  account that holds the grant, records `access.revoke` with
  `relinquished: true`, and notifies nobody. Providers see the grant as withdrawn
  by the grantee.

- Administrators can reset an email template to its built-in default
  (`DELETE /api/admin/email-templates/:key`, **Reset to default** on the
  Templates tab). Before, a saved override could only be undone by pasting the
  default back by hand. The reset is audited as `admin.template_reset` (#676).

- The `antigravity-neon-agents` agent-dispatch skill (`.agents/skills/`, with a `.claude/skills/`
  wrapper) dispatches Gemini 4 Neon (`gemini-4-neon`) workers through the standalone Google
  Antigravity `agy` CLI. `--effort` takes `low`, `medium`, `high` or `xhigh` (default `high`);
  there is no fast tier.

- **Separate credentials for the gateway's fleet-wide metrics reads**
  (ferrum-edge/ferrum-edge#6095). Every admin token Nexus mints carries an `ns`
  claim, and Ferrum Edge since v0.9.17 refuses such a token on `GET /metrics`
  and `GET /admin/metrics`. Two optional settings restore the Usage card on
  those releases. Ferrum Edge v0.9.15 needs neither.
  - `FERRUM_METRICS_BEARER_TOKEN` is the gateway's own metrics bearer token;
    the request-count scrape uses it.
  - `FERRUM_ADMIN_FLEET_READ_JWT_SECRET` is a separate key, set to the
    gateway's `FERRUM_ADMIN_JWT_VIEWER_SECRET`. Nexus signs only the
    circuit-breaker read with it, as a `viewer` token with no `ns` claim.
    Without a `FERRUM_ADMIN_JWT_VIEWER_NAMESPACES` ceiling that key reads every
    namespace, so it is off by default; docs/operations.md describes the
    trade-off. Nexus refuses to start if it equals `FERRUM_ADMIN_JWT_SECRET`.

### Changed

- **Pinned Ferrum Edge v0.9.20** (#706):
  `ferrumedge/ferrum-edge:v0.9.20@sha256:32a0b0574bb2ed105d315888fab12e33242e1cec3ae9f1ae34c1fb4d0c9a2689`
  (tag source `e4a606a00352674daaef08636e3e359e6c48ba18`), with the nine
  changed vendored contract files re-copied byte for byte from
  `contracts-edge-0.9.20` (`39da322083044c2e92617209e62983c92387f0ad`). No
  schema Nexus vendors changes its wire rules, and the plugin catalog keeps
  every name and config-schema pointer. Edge v0.9.19 and v0.9.20 refuse
  configuration and traffic earlier releases accepted: plugin configs are
  closed at every depth (every config Nexus writes was checked against the
  v0.9.20 schemas and passes), a document whose required parameter uses a
  serialization the validator cannot read is refused at import (Nexus keeps
  request validation off, so `routes` APIs still enforce paths and methods
  only, not parameters or `format`), `jwt_auth` refuses a token whose `aud`
  is not configured (leave `aud` out), a request with two `Authorization`
  field lines or two credentials in one is refused, MCP tool calls no longer forward the caller's credentials to the
  backend, and idempotency records written before the upgrade are not
  replayed after it.
  `jwt_auth` gains `hide_credentials`, which defaults to `false`; Nexus does
  not set it, so a bearer token still reaches the backend, and the docs that
  said Edge cannot hide it are corrected. See
  [Upgrading to Edge v0.9.20](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#upgrading-to-edge-v0920).

- **Palette plugins refuse the values Edge v0.9.19 refuses** (#706), with
  `400 VALIDATION_FAILED` from the server and a field message in the form,
  instead of a gateway `400` mid-write: a `compression` algorithm or content
  type listed twice (content types compare case-insensitively, and `brotli`
  is `br`), an empty `content_types` list (leave the key out), a content
  type with `*` anywhere but a whole subtype (`*/*`, `*/json`,
  `application/*+json`; `text/*` is now accepted), `X-Geo-Country` (any case,
  `_` or `-`) or `X-Real-IP` (any case) as a `correlation_id` `header_name`,
  and an `ip_restriction` prefix length that is not canonical decimal
  (`/08`). Edit or remove a palette plugin saved with one of these values
  before upgrading Edge: the gateway refuses it when it loads.

- **Upload limits count operations reached through Path Item references** (#692).
  `MAX_SPEC_OPERATIONS` (3,000) and the 100,000 render units now read each path through
  its Path Item `$ref` chain, as Edge and the documentation viewer read it. So a Path Item
  that many paths reference counts at every one of them, as an inline copy would. Before,
  a path that was a `$ref` counted nothing, so 2,000 paths sharing one large Path Item
  passed upload at almost no counted cost. This applies to publish, spec revision,
  rollback and diff preview.
  - The render count also charges one unit per entry of an operation's `tags`, the group
    entries the viewer lists it under. `too_much_to_render` reports them as
    `details.tags`.
  - Documents accepted before that resolve past either limit are now refused with
    `400 SPEC_INVALID`; split such a document into several APIs. Stored revisions like
    that are no longer served by the catalog: publish a revision that passes the limits.
  - The separate agent operation cap, which already counted this way, is folded into the
    upload limit.

- **A path `$ref` that cannot be followed is refused at every enforcement level** (#692).
  A path whose Path Item reference is external, dangling or cyclic, is longer than 32
  hops, or points outside `#/paths/`, `#/components/pathItems/` or `#/webhooks/` is
  refused with `400 SPEC_INVALID` (`details.reason: "unresolvable_path_item_ref"`,
  `details.path`) at `docs_only` too. Before, only `routes` refused it. The publish form
  says so before the request. Inline the Path Item, or move it under
  `components.pathItems`.

- Spec-summary reads no longer fetch the OpenAPI document. The catalog detail
  page (`GET /api/catalog/:slug`), the provider API page (`GET /api/apis/:id`)
  and revision history (`GET /api/apis/:id/revisions`) read `api_specs`
  without `raw_spec` (up to 2 MiB a revision) on every backend, a MongoDB
  projection included, where they used to read it and discard it. The
  publish, recovery and restore checks that only compare the current
  revision's id do the same. Responses are unchanged.

- Templated email reads the portal name through the same revision-checked
  memo as `GET /api/branding`, instead of reading and decoding the whole
  `branding` row (logo included) on every enqueue. A branding save shows in
  mail at once on the instance that made it and within
  `NEXUS_BRANDING_CACHE_MS` on others; `0` reads the row every time, as
  before.

- Hot read paths issue their independent database reads together instead of
  one after another: the notification list and unread count (the header bell
  polls it every 20 seconds), the API and user joins on access-request and
  grant lists, the participant, API and latest-message joins on the thread
  list, the transcript count on a thread page, the catalog list's grant and
  viewer lists and its page joins, and the three settings rows behind
  `GET /api/branding`. Each reads only ids already in hand on the root store,
  never inside a transaction, so responses are unchanged and a page view pays
  one round trip per stage rather than one per join.

- The catalog document (`GET /api/catalog/:slug/spec`) declares the gateway
  credential. It adds a `ferrum_gateway` security scheme for the API's auth
  plugin (`X-API-Key` header, HTTP Basic or a JWT bearer token) and requires
  it on every operation the gateway serves. Before, the document carried only
  the provider's own security, often none (for example, a Ferrum Alloy
  `openapi export`). A client that imported it, such as Anvil's OpenAPI
  importer, sent requests the gateway refused with `401`. A provider scheme in
  the same header as the gateway credential is dropped from those
  requirements, because a request cannot carry both. Root security, webhooks
  and callbacks keep the provider's meaning. The catalog cache key now includes
  the auth plugin.

- Plugin config updates and deletes send Ferrum Edge's
  `expected_proxy_ids` association precondition (forge-ops #569): the
  proxies Nexus expects to reference the config (`[proxyId]` for its
  proxy-scoped replaces, `[]` for deletes, which already disassociate or
  follow the proxy's own delete). A gateway that enforces it refuses a
  write that would detach a proxy attached after Nexus read the
  namespace, instead of silently dropping that association. Older
  gateways ignore the parameter. The mock Edge enforces it in tests.

- Less repeated work on three paths (#682). `GET /api/branding` hashes each
  cached payload once for its `ETag` instead of serialising and hashing it,
  logo included, on every request and every `304`. The publish and settings
  forms parse an edited OpenAPI document once per change instead of once for
  each place that reads it. A god-mode disable's grant sweep and enrolling
  all-tools grantees in the MCP group read the acting or affected account once,
  not once per grant. Responses are unchanged.

- Organization creates and updates (`POST /api/organizations`,
  `PATCH /api/organizations/:id`) are limited to 30 a minute per account per
  route, like the other admin-facing mutation groups. The `/api/organizations`
  scope had no limiter at all; its reads stay unlimited.

- The notification type `api_published` is gone from `NotificationType`, the
  `GET /api/notifications` type filter and the docs. Nothing ever wrote a
  notice of that type, so `?type=api_published` now answers `400` like any
  other unknown type instead of always listing nothing (#688).

- God-mode broadcasts write their inbox rows in one transaction per chunk of
  up to 200 recipients, with one read for the chunk's platform threads,
  instead of four or five autocommitted statements per recipient. A chunk that
  fails is retried one recipient at a time, so one refused account still costs
  only itself (#682).

- A gateway teardown renews its job claim before each identity it strips. A
  long teardown of an account with many applications is no longer released as
  stale and repeated while it is still running, and an attempt whose claim was
  released stops at its next identity (#683).

- The audit-log `details` filter matches only a top-level member with the same
  JSON type and value on every backend. On the SQL stores it no longer matches
  a nested member of the same name or the text inside another value (#681).

- The `api.auth_plugin_changed` summary is best-effort: a failure to write it
  is logged and no longer answers `500` for an `auth_plugin` swap that
  committed (#687).

- Email template saves and resets (`PUT` and
  `DELETE /api/admin/email-templates/:key`) are limited to 30 a minute per
  account per route, like the other admin-facing mutation groups. The template
  reads stay unlimited.

- CI builds the production image once per run: `acceptance` builds it and runs
  the bundled-schema check, and the required `docker` check reports that
  result. Each `store-contracts` lane is its own job and starts only its own
  database. The image pin check no longer allows the retired `ferrum-nexus:ci`
  tag.

- `package.json` and `e2e/package.json` name npm `10.9.7` in `packageManager`,
  so Dependabot writes the lockfiles with npm 10, the npm of the pinned Node
  `22.22.2`. Its newest npm (12.2) dropped the `peer: true` markers npm 10
  records, so `produce-locks` failed on every grouped npm update. The job now
  also fails when `packageManager` and the pinned Node's npm drift apart.

- TypeScript now rejects unused locals and imports (`noUnusedLocals`) in
  shared, server and web.

- Removed exports that only tests used: shared `isRole`, `ElevatedRole`,
  `isAuthPluginType`, `isEmailTemplateKey`, `resolveOpenApiObject` and
  `openApiParameterKey`; web `isSpecValid`, `statusLabel`, the `SchemaView`
  component and `requiredRoleForPath`; and the unused `shadow-raised` utility.
  The e2e package's unused `test`, `test:sso` and `test:browser` scripts are
  gone too; run the suite with `./e2e/run.sh`.

- **`ip_restriction` has no evaluation order any more** (#727). The palette
  offered `mode` ("Evaluation order") and the form wrote it on every save, but it
  never changed whether a request was admitted, Edge v0.9.20 deprecates it, and
  the next Edge release refuses it (and the retired `response_caching`
  `cache_key_include_query` / `cache_key_include_consumer`) as an unknown key,
  which for a fail-closed plugin stops a database-mode gateway from starting. A
  palette save that carries one of these keys is now `400 VALIDATION_FAILED`
  (breaking for an API client that sent `mode`: drop it), every rebuild or
  restore writes the gateway config and the stored row without them, and every
  start finds (with one store query) and rewrites each palette config Nexus
  wrote with one, on the gateway and in the store, leaving an API with an
  unfinished conversion or restore for its recovery to finish first; the first
  run that finishes for the namespace records `api.plugin_keys_stripped`. An
  enforcement conversion, which replays live configs exactly, is refused with
  `409 CONFLICT` while one of the API's palette configs still carries such a
  key. Let that happen against
  Edge v0.9.20 before upgrading Edge past it; see
  [Palette keys the next Edge release removes](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#palette-keys-the-next-edge-release-removes).

- **One contracts `PIN`, checked against the vendored tree** (#728).
  `contracts/ferrum-contracts/SERVICE-MANIFEST-PIN` is merged into `PIN`, which
  now uses the ferrum-contracts `docs/consumer-pins.md` format (`tag <tag>`,
  `commit <sha>`, then `<sha256>  <path>` rows sorted by path). The `shared`
  contract test parses it strictly and fails when a vendored file has no row, a
  row names no file, or the tree holds a symbolic link, instead of comparing the
  rows with a hard-coded list. The vendored directory is marked `-text` in
  `.gitattributes` so no checkout rewrites its bytes.

- **Pinned Ferrum Edge v0.9.17** (#592):
  `ferrumedge/ferrum-edge:v0.9.17@sha256:f8942bed8d3b77c257d7266c9227450dd3d8c139759a07c47d060521a5fd41d1`
  (tag source `669c574c1d1e88e84dccb26a8159939e6694644d`), with every vendored
  contract re-copied byte for byte from `contracts-edge-0.9.17`
  (`f7ba1a9b9885900d1e110f76d38e37a02eda13c8`). No schema changes its wire
  rules and the plugin and `ErrorClass` name sets are unchanged; the
  vocabularies add the gateway-owned `X-Ferrum-Hops` header and the
  `loop_detected` error token for Edge's proxy hop budget, and Nexus now
  refuses `X-Ferrum-Hops` as a `correlation_id`
  `header_name`, as Edge does. v0.9.17 replaces the
  unpublished v0.9.16, fixes the published QUIC advisories affecting v0.9.15,
  and makes an `ns`-claim admin JWT namespace-bounded: set
  `FERRUM_METRICS_BEARER_TOKEN` before upgrading or the Usage card reports its
  counts unavailable. See
  [Upgrading to Edge v0.9.17](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#upgrading-to-edge-v0917).

- **`style-src` no longer allows `'unsafe-inline'`** (#587). The SPA shell's
  Content-Security-Policy names a nonce that is fresh on every response, and
  the server templates `index.html` with it instead of serving the file, so
  the shell is now sent `Cache-Control: no-store` without an `ETag`. Radix's
  runtime `<style>` elements (the dialog, select and menu scroll lock, and the
  select viewport) carry the nonce. Every other response gets
  `style-src 'self'`. The server refuses to start on a web build without the
  nonce placeholder, so the web and server images must come from the same
  build.
- **MongoDB support is documented as 4.4.2 through 9.0, and CI tests the
  floor.** The `mongodb` driver is already at the latest release (7.7.0),
  which rejects servers older than 4.4; `init()` also needs the `hello`
  command from 4.4.2. The standalone-refusal check now runs on MongoDB 4.4.29.
  The store contracts run on MongoDB 9.0 (`mongo:9` 9.0.4) with
  `GLIBC_TUNABLES=glibc.pthread.rseq=1`, which keeps mongod clear of its
  kernel 6.19–7.0.13 startup check on the `ubuntu-26.04` runners
  (ferrum-edge/ferrum-edge#6589). `docs/operations.md` lists the supported
  range, that kernel limitation and the override.
- **Mass-email outbox keys name the administrator** (#565). Rows are keyed
  `mass:<actor_id>:<batch>:<user_id>`, the same `(administrator, batch)` scope
  the campaign digest check and the daily charge already used, so two
  administrators who pick the same `idempotency_key` run separate campaigns
  instead of aliasing each other's rows.
- **Documentation corrections** (#560, #561, #562, #567, #568, #569). Closed
  registration has no manual account creation (onboard through single sign-on
  or reopen registration); a first trusted password reset revokes the
  account's credentials; a redeemed verification link does not count as proof
  for single sign-on matching; re-enabling an application cannot fail with a
  mapping `502`; MySQL `1205` is not retried.
- **Runbook and reference corrections** (#599, #600, #601, #602, #603, #607).
  Changing `FERRUM_RATE_LIMIT_SYNC_MODE` on a live portal has a real migration
  procedure, since re-saving an unchanged quota is a no-op and a changed one
  never removes Redis keys. Replacing `NEXUS_SECRET_KEY` without the rotation
  command is limited to a lost key, lists what cannot be recovered and keeps a
  sign-in route open first, including on `sso_only` portals. The
  single-container Docker recipe keeps its master key in a reusable env file
  and reads the generated bootstrap token from the log. An Upstream URL equal
  to the document's `servers[0].url` is not a pin. MCP approvals cover all
  tools, a subset or REST only, and a refused revocation can restore the
  pending tool request. The service-manifest preview's oversized body is a
  `400`; whole-consumer writes carry `If-Match`; consumer verification and
  deployment snapshots are named as the credential-complete Edge reads; spec-change email is
  normal-priority outbox mail; and `/metrics` and `/admin/metrics` authenticate
  differently.

### Removed

- `NEXUS_ALLOW_UNATTESTED_EDGE_EGRESS` and the `unattested-edge-opt-in` egress
  profile. The flag admitted no gateway pairing the default profile refused;
  `NEXUS_ALLOW_PRIVATE_UPSTREAMS` is the one remaining opt-out (#684).
- Store and server methods nothing in production called, among them
  `accessRequests.update` (every status change goes through `updateIfStatus`),
  organization deletion from the store contract, and the Edge client's
  whole-type `consumers.replaceCredentials` (#676, #685).
- The `composer-agents`, `deepseek-pro-agents`, `fable-5-1-agents`, `grok-agents`, `luna-agents`
  and `opencode-laguna-agents` agent-dispatch skills, from `.agents/skills/` and
  `.claude/skills/`, and their rows in the `CLAUDE.md` skill table.

### Fixed

- The publish and spec-revision editors no longer call a Swagger 2.0 document
  "Valid" (#749). Their preview now refuses it, an `openapi` field that is
  missing or not a string, and a non-3.x `openapi` version with the server's own
  messages, so a provider learns before submitting that an OpenAPI 3.x document
  is required. Select menus are now as wide as their trigger, wrapping long
  options (such as **OpenAPI enforcement**) instead of stretching across the
  sidebar.

- The service-manifest preview now applies Alloy's and Ferrum Edge's refusals
  for cleartext telemetry, derived resource IDs and exported field bounds
  (#740, #734). A cleartext `gateway.otel_endpoint` must name a canonical
  loopback IP literal (`127.d.d.d` or `[::1]`), as Edge v0.9.19 and later
  require; `https://` is accepted for any host. The derived
  `<proxy_id>-otel-tracing` resource ID, which Alloy writes for every export,
  is held to Edge's 254-character limit with or without an exporter, so a
  242-character proxy ID is refused. Edge's bounds on the exported fields
  (ferrum-contracts#74) apply ahead of the re-vendored schema, and a schema
  `maxLength` above 2048 is honoured instead of clipped, so a 2049-character
  `api.service_base_path` is accepted. The pinned `contracts-edge-0.9.20`
  fixture `valid/orders-api.json`, whose exporter is cleartext to a named host,
  is refused until ferrum-contracts#82 is published.

- The Usage card no longer says "No circuit breaker is configured" for an API
  whose catalog setting enables one that the gateway has not yet reported
  (#735). Edge normally creates a breaker's runtime state when a request reaches
  the breaker, and the cumulative request counters can include traffic from before
  the setting or refused before the breaker. The `unknown` backend detail now
  names the API's saved setting and distinguishes circuit breaking off, on but
  not yet observed, and unavailable request metrics. Observed open, half-open
  and closed states are unchanged.

- **Credential deletes are checked against the read they were decided from**
  (ferrum-edge#7393). Edge addresses credential entries only by index, and
  reads redact them, so an entry another writer (an operator, Foundry,
  automation) added or removed between Nexus's read and its
  `DELETE .../{type}/{index}` moved the index onto a different credential.
  Nexus now sends the consumer `ETag` of that read as `If-Match` on every
  credential delete it decides from a read (revoke, rotation, and the
  take-back of an appended entry). The account teardown and the admin
  reconcile empty a credential type whatever it holds, decide nothing from a
  read, and stay unconditional. A changed consumer is refused with `409 CONFLICT`
  (nothing is deleted, nothing is retried): select the credential again and
  repeat. Edge v0.9.20, the pinned release, refuses `If-Match` on these routes
  before acting; Nexus then re-reads the consumer and deletes without the
  header only if the tag is unchanged, so on it the remaining window is the
  moment between that re-read and the delete. A consumer read without a strong
  `ETag` (Edge's cached fallback) now refuses the revoke or rotation.

- **`keyauth` and `jwt` credentials are deleted by identity, never by a stored
  index, and their rows change only on evidence** (#737). Conditioning a delete
  on the consumer `ETag` (above) does not help when the index itself came from
  a stale belief: after another writer replaced a sibling (`[A, B]` →
  `[B, X]`), a refused revoke left a row that a retry resolved by position onto
  B, or onto X while B kept working, and a take-back after a refused append
  could delete another writer's entry at the append index. Every revoke,
  rotation, retry and take-back of a `keyauth` or `jwt` credential now reads
  the consumer credential-complete (`GET /consumers/{id}/verification`, which
  Edge audits) inside the consumer lease, locates the target by the
  fingerprint of its secret, and deletes at that read's index with that read's
  `ETag` as `If-Match`. A secret on more than one entry, or a consumer that
  cannot be read, is refused with nothing sent (`409 CONFLICT`). A row changes
  state only on that evidence, never on an array length: every rotate, revoke
  and issue settles the pair's live rows whose secret the read does not hold
  (`credential.settle` now records `evidence: "entry_absent"` and
  `previous_status` instead of `mirror_rows` and `gateway_entries`), and after
  a failed delete a fresh read puts the row back to `active` (entry present),
  settles it (entry gone) or leaves it `retiring` (unreadable). A refused
  precondition is treated as proof only that Nexus's delete did not run. A
  revoke whose entry is already gone completes without a delete
  (`evidence: "entry_absent"`); a rotation of one answers `409` and marks it
  revoked. An appended entry is taken back only after an unknown outcome, never
  after Edge definitely refused the append, and is found by its secret; when
  the entry a rotation was retiring is already gone, the replacement is kept.
  Behaviour changes: a `keyauth` or `jwt` consumer edited by hand no longer
  refuses rotate and revoke as drift, and a single live row no longer empties
  the type; rows that predate the append ordinal are no longer ambiguous for
  these types. On a namespace too large for Edge's consumer verification
  (`507`), revoking or rotating them fails closed until an administrator
  reconciles. A rotation below the cap retires the previous entry only when the
  same read still holds its replacement exactly once; otherwise it takes the
  replacement back and keeps the previous credential (`409`), and a withdrawn
  retirement there is audited as `credential.revoke_rollback`. `basicauth`,
  which Edge keeps only hashed, keeps its positional rules and refusals; the
  documentation no longer claims a `502` for a `basicauth` mirror that
  disagrees with the gateway, which no read can detect (clear the type after
  editing HTTP Basic credentials outside Nexus). The client now marks failures raised before a
  conditional credential write was sent (an unusable tag, or a v0.9.20
  re-read that cannot verify it) as definite non-writes
  (`credentialWriteNotApplied`).

- **Nexus honours Edge's 500-ACL-group cap per consumer** (#729). Every grant
  puts its REST group, and on an agent API the MCP-all group or one group per
  approved tool, on the identity's one consumer, and Edge refuses a consumer with
  more than 500 groups with a `400` Nexus does not echo for consumer writes. A
  change that would take a consumer past the cap (an approval, a tool request
  approval, an account re-enable, a consumer repair) is now refused before the
  write with `409 CONFLICT` and `details.reason: "acl_group_limit"`, and an
  approval refused this way leaves no group to take back. Turning AI agents on no longer fails
  for the provider when one all-tools grantee's consumer is full: that grantee is
  skipped and recorded as `access.mcp_enroll_skip`. The test gateway enforces the
  cap.

- **Request deduplication and AI agents are refused together up front** (#730).
  Edge refuses `request_deduplication` beside an active `mcp_gateway`, which
  every agent API runs. Switching deduplication on for an agent API, or turning
  agents on (including a `docs_only` to `routes` conversion) while any enabled
  deduplication config is on the proxy, failed at the gateway after Nexus had
  enrolled grantees with the MCP-all group, or after a conversion had taken the
  live proxy down and had to restore it. Both, and the first publish of an agent
  API beside an operator's global deduplication config, are now
  `400 VALIDATION_FAILED` before any gateway or consumer write, judged like Edge on the proxy's
  effective plugins (its own, associated proxy-group ones, or an enabled global
  none of them shadows), and the test gateway enforces Edge's composition rule
  on plugin, proxy and `/api-specs` writes.

- **The production image keeps dependencies npm installs inside a workspace.** The
  runtime stage copied only the root `node_modules`, so a lock that placed a server
  dependency in `server/node_modules` (as Dependabot's npm 10 update of better-sqlite3
  and nodemailer did in #718) built an image that could not load it. The image now
  also copies `server/node_modules` and `shared/node_modules`. The `acceptance` job
  checks that every runtime dependency the server can reach resolves in the image, and
  runs its schema check from `/app/server`. `produce-locks` warns about a workspace copy
  npm would have hoisted.

- **The documentation viewer shows operations reached through Path Item references**
  (#692). A path written as a `$ref` to a Path Item (`components.pathItems`, `webhooks`
  or another path) used to render no operations. It now lists the referenced Path Item's
  operations, parameters and responses, and a shared Path Item is read once however many
  paths use it. The publish form's operation count uses the same resolved count as the
  server.

- **A shared Path Item's `parameters` list is read once at upload** (#692 follow-up).
  The render count read it again at every path that referenced the Path Item, and
  charged nothing for it when the Path Item declared no operation, so a small document
  of 2,000 paths sharing one long list could hold the server's event loop for seconds
  on every parse. Each list is now read once per document; its parameter names and
  locations are still checked.

- **The publish form refuses a document whose tag groups pass the render ceiling**
  (#692 follow-up). An operation shared by many paths brings its tags to each of them,
  and the editor built every group entry before the server could refuse the document,
  which could freeze the tab. Past 100,000 tag entries, which the server refuses too,
  the editor now reports the problem without building any group.

- **An agent API whose stored revision now breaks an upload limit can still be edited**
  (#692 follow-up). A PATCH that keeps its agent selection (a rename, a visibility or
  status change) read such a revision as empty and refused with "Unsupported or missing
  agent operation". It now checks the selection against the operations the stored
  revision declares. A PATCH that submits a selection still needs a revision that
  passes the upload limits.

- Re-enabling an account no longer restores an approval group for a grant whose
  API row is missing or is recorded under another namespace than the portal's
  (an API left behind by a `FERRUM_NAMESPACE` change). Consumer repair already
  skipped those grants; both now build an identity's `nexus:api:<id>:…` groups
  through one shared rule, so a re-enable and a repair of the same identity
  write the same set (#659).
- Approval recovery and approval follow the same per-API group rule as
  re-enable and repair (#659 follow-up). Recovering an interrupted approval no
  longer puts back the group of an API recorded under another gateway namespace
  on this namespace's consumer, and takes a stale one off; other APIs' groups
  are untouched. Approving access to such an API is refused with `409`, where it
  used to write a group that nothing here consumes; publishing it again under
  the current namespace, as a new API, is what makes access approvable there.
  Enabling agents on such an API no longer enrolls its all-tools grantees in
  the MCP-all group either.
- Clearing the bot filter's **Blocked User-Agent substrings** now means "block
  no pattern". The form used to omit the emptied list, and Ferrum Edge reads an
  absent `blocked_patterns` as its default list, so `curl`, `wget` and its
  other default patterns stayed blocked behind a form that showed none. The
  list is now sent as `[]`, and the form judges the body it sends, as the
  server does: an emptied list is accepted only with **Allow requests with no
  User-Agent** turned off, and is refused with the same message in the form and
  the API otherwise. The box now starts with all ten of Edge's default
  patterns, not five of them, so opening a config saved without the list and
  saving it unchanged no longer drops `python-urllib`, `httpclient`, `java/`,
  `mechanize` and `php/` (#660).
- The API settings form checks a typed upstream URL the way the publish form
  does: at most `MAX_UPSTREAM_URL_LENGTH` characters and an absolute
  `http://` or `https://` URL, with the message under the field and no save
  request. Before, the provider found out from the server after the round
  trip. A blank field still keeps the current upstream (#661).
- Approving an access request whose application has been deleted, or no
  longer belongs to the requester, answers `404 NOT_FOUND` before any gateway
  write. The pre-check used to answer `409` ("disabled") for a missing
  application and skipped the owner check, leaving both to the re-check after
  the consumer write. A disabled application still answers `409` (#661).
- An administrator's account edit (`PATCH /api/users/:id`) records only the
  fields that moved. The **Edit user** dialog always sends `display_name` and
  `org_id`, and every save wrote a `user.update` row with both in
  `changed_fields`, showing organization moves that never happened. An edit
  that changes nothing now writes no row, as the self-service, organization
  and API edits already did (#686).
- Deleting an API, or changing its authentication method, tells each grantee
  account once. An account holding access for itself and for two applications
  used to get three identical notices, one per grant. A failure to read the
  grantees after an authentication change has committed is now logged instead
  of answering `500` for a change that happened (#687).
- Documentation corrections. Only the god-mode `revoke-grant`, `delete-api` and
  `disable-user` operations take a `reason`; a broadcast records its subject
  there instead. The admin route summary lists `PUT /api/admin/sso` and an SMTP
  test to another address among the `super_admin`-only routes. The usage
  metrics cache is one entry per Nexus process shared across proxies, not one
  per proxy. `GET /api/auth/sso` is listed among the public reads, and the
  access-gateway worker among the background workers that stop on shutdown and
  are safe on several instances. Edge v0.9.17's hop budget and the published
  service-manifest contract are no longer described as pending, and the
  mass-email daily default is described as the storage bound it now is.
- The catalog's Documentation tab renders an OpenAPI 3.1 `type` array:
  `type: ['string', 'null']` reads `string | null`, as `nullable: true` does
  in OpenAPI 3.0, where it used to show no type at all (#692).
- Grants, access requests and "Your API access" rows for an API that
  publishes no agent tools no longer carry an "Approved tools: all published
  tools" line. A grant that names tools the API has since withdrawn still
  reports them as expired (#693).
- An image built from a developer checkout matches one built from a fresh
  clone. The Docker build context no longer carries local `node_modules`,
  `dist`, `coverage`, `.tsbuildinfo` files, databases, `.env` files, `.git`,
  docs or the acceptance suite, so a stale file in a local `server/dist` can no
  longer reach the runtime stage (#696).
- With self-service registration closed, the sign-in page no longer links to
  the sign-up form, and `/register` says the portal is not accepting
  self-service accounts instead of collecting a name, address, password and
  CAPTCHA only to answer `403`. The founding registration is still offered
  (#699).
- Accessibility: on a wide sign-in or registration page, the operator's
  footer links and support address beside the form are no longer inside an
  `aria-hidden` region, and the support address there is a `mailto:` link.
  Only the hero's marketing copy is hidden from assistive technology. On the
  Documentation tab, an operation listed under two tags gets a distinct panel
  id on each card, so each button's `aria-controls` names its own panel
  (#697).
- Disabling an account from god mode, or from Users, no longer reports
  success while its gateway revocation is still `pending`. The page shows an
  error-styled notice that the account's gateway credentials keep working
  until the gateway accepts the revocation, which is retried automatically,
  and points to Users to follow or retry it (#698).
- The dashboard no longer says "Nothing waiting on you", "No gateway
  credentials" or "No access requests yet" for a panel whose list is still
  loading or failed to load: it shows placeholder rows, then an error with
  **Retry**. A count whose query failed shows "—" instead of `0`. The
  "Published APIs" and "APIs you publish" counts leave retired APIs out. Audit
  actions are coloured by one shared rule on the dashboard and the audit page,
  matched on whole words: a rollback, failure, stalled recovery or required
  repair is amber rather than green, and `user.address_release` is no longer
  read as an `add` (#700).
- The **Gateway references need repair** card follows an incident through to
  the end. It counts the APIs awaiting a gateway restore (`awaiting_restore`)
  beside the two orphan counts; once nothing is left to repair it replaces
  **Repair all** with a link to **All APIs**; its text names **Restore gateway
  deployment** as the remedy for a gone proxy instead of a new publish; a
  repair with a failed row is reported as an error naming the failure; and
  **Re-check now** names the APIs still awaiting a restore instead of
  reporting "0 references are still orphaned" as a success. The admin **All
  APIs** list shows **Not deployed** for such APIs, as **My APIs** does, and
  says when it failed to load instead of "No APIs match these filters" (#701).
- Web UI consistency (#702). Deleting an API through god mode refreshes the
  same views an ordinary delete does, so the session no longer keeps showing
  the deleted API's access requests, credentials and per-application counts. A
  refused single sign-on save is shown once, in the card, instead of also in a
  toast. Avatar initials come from one helper, so a one-word name such as
  "alice" reads "AL" in the users table as it does in the header. The routes
  enforcement and agent operation hints say "Edge v0.9.15 and later" rather
  than naming one Edge release.
- The gateway cutover runbook (operations guide §12 and §13) describes
  consumer repair per identity, as the repair works: an account and each of its
  applications has its own consumer (`nexus-user-<user_id>` or
  `nexus-app-<application_id>`), its own orphan entry with `application_id`,
  and its own grants' REST and approved MCP groups replayed. It used to
  describe one consumer per account, so an operator saw more orphans than
  accounts and the §12 hand check rejected an application's username (#703).
- The hourly expiry sweep also deletes expired `edge_leases` rows (#675). A
  lease whose holder crashed, or whose release failed, stayed until its key was
  acquired again, so the leases of deleted consumers, proxies and applications
  were never removed. `leases.deleteExpired` and the `expires_at` index existed
  for this sweep, but nothing called it.
- A failed schema creation names what failed (#678). The error reads
  `Creating the base schema <id> failed: <driver error>`, with the driver
  error kept as its `cause`; before, SQLite, PostgreSQL and MongoDB printed
  only the bare driver error.
- `GET /api/health` reports the version in `server/package.json` (#679). It
  read `npm_package_version`, which the image's `node server/dist/index.js`
  never sets, and otherwise a literal that each release had to bump by hand.
- `GET /api/apis/:id/usage` is rate limited per account, like every other
  route behind a session (#680). It was keyed by client IP, so everyone
  behind one egress address shared 30 usage loads a minute, while one account
  could multiply its allowance by changing address. The `/api/apis` scope now
  keys its limiter per account too.
- The audit-log `details` filter on SQLite, PostgreSQL and MySQL matches its
  key and value literally (#681). It was a `LIKE` pattern, so `_` and `%` in a
  key or value (every caller's keys contain `_`) were wildcards, and on MySQL a
  value whose JSON holds a backslash did not match itself. It is now a literal
  substring test, as the search filters already are (#595).
- MySQL now enforces `apis.circuit_breaker IN (0, 1)`, as SQLite and
  PostgreSQL always have; the MySQL base schema declares the constraint (#677).
- Publish and spec-revision rollback tests, and the refused-compensation
  contract, now fail if the injected failure never fires or no gateway write
  preceded it.
- A test now pins what turning agents off puts on the gateway for an agent API
  whose stored revision now breaks an upload limit (#692 follow-up): the
  revision's own paths and components, as a failed revision's compensation
  restores them, rather than an empty document.

- **Provider and catalog pages keep their state where it belongs** (#650).
  - Opening another API in place no longer carries the previous API's Settings,
    Plugins, Specification or Test consumer drafts over. Before, saving could
    send API A's settings or spec under API B's id.
  - The acknowledgement for an authentication-method change belongs to that
    one change. A later swap, including a return to a method the API used
    before, asks again. Before, it could arrive pre-ticked and send
    `confirm_access_disruption` with nobody acknowledging it.
  - A test-consumer credential created just before the provider switches tab or
    API is still shown its one time. Before, the credential was created on the
    gateway and its secret was never displayed.
  - A failed background refresh keeps the API workspace, the catalog entry and
    their unsaved edits on screen with a notice and a retry. Before, it replaced
    the page with "API not found". The single sign-on settings tab reports a
    failed first load instead of spinning forever.
  - The catalog Access card shows a revoked request as Revoked, matching the
    page header, instead of No access.
  - A palette plugin's Save and Remove can no longer run at the same time.

- **Acceptance readiness waits honour their deadline** (#606). Each check
  gets an abort signal that fires at the deadline, so a listener that stalls
  its headers or body no longer holds the wait past it, and a success that
  arrives late does not count.
- **Consumer cleanup trusts only Ferrum Edge's own "Consumer not found"**
  (#598). Every consumer read whose "absent" answer lets the portal drop
  tracking now requires Edge's not-found body. That covers application
  deletion (mapped and derived-id consumers), credential revocation, credential
  reconciliation, test-consumer teardown and recreation, an account's
  identity teardown, and the append and rollback checks of credential issue.
  A generic `404`, for example from a router in front of the gateway, now
  fails the operation with `EDGE_PROTOCOL_ERROR` (or counts as unknown where
  the caller already treats a failed read that way) and keeps the rows for a
  retry. Previously the rows were dropped while the consumer stayed live.
- **SQLite search matches backslashes literally** (#595). The `q` filters
  match the term as a literal substring, as PostgreSQL, MySQL and MongoDB
  already did. A backslash, `%` or `_` in the term is an ordinary character.
- **MySQL stores every value the API accepts in audit details and spec
  metadata** (#604, #605). The MySQL base schema declares eight columns as
  `LONGTEXT`:
  - `audit_logs.details_json` and `apis.description` (were `TEXT`, 65,535
    bytes);
  - `api_specs.parsed_title` (was `VARCHAR(255)`);
  - the version columns `api_specs.parsed_version`, `api_specs.version`,
    `apis.version`, `api_spec_changes.version` and
    `api_spec_changes.previous_version` (were `VARCHAR(64)`).

  An MCP agents update or publish whose audit row carried long tool
  descriptions failed on strict-mode MySQL with an internal error, and was
  truncated otherwise. So did a specification with a long `info.title`,
  `info.version` or `info.description`; the last two become the API's version
  and description when the request names none. SQLite, PostgreSQL and MongoDB
  had no such limit.

- **Web console state fixes** (#593, #594, #596, #597).
  - A credential issue or rotation that is in flight can no longer be
    dismissed, and show-once secrets are queued, so a second result can never
    replace a secret that has not been acknowledged. The acknowledgement tick
    belongs to one secret.
  - The email-template editor shows an error with Retry when a template fails
    to load, and Save is enabled only for the template whose content is on
    screen. Previously a failed load left the previous template's content in
    the editor, and Save wrote it under the new key.
  - The documentation viewers list steps back a page when a revocation
    empties the page on screen.
  - Rate-limit, timeout and SMTP port fields read the whole number typed, so
    `1e3` is 1000 rather than 1. A fraction is refused, not truncated.

- **A refused metrics read is reported, not shown as zero**
  (ferrum-edge/ferrum-edge#6095). When the gateway refuses the portal's
  credential on `GET /metrics`, `GET /api/apis/:id/usage` now answers
  `unavailable_code: "refused"` and a generic reason a provider can read. The
  setting to check goes to the server log, once per change of cause rather than
  on every cache miss. Every unavailable answer now carries an
  `unavailable_code`. A backend state that could not be read now reports
  `backend.status: "unavailable"` with its cause, instead of `unknown` (which
  reads as "no circuit breaker configured"). An oversized or truncated metrics
  body reads as `gateway_error`, not `unreachable`.
- **Gateway health without its details is reported as unknown**
  (ferrum-edge/ferrum-edge#6095). Nexus reads `mode`, `admin_writes_enabled`
  and the namespace block from Edge's detailed `/health` tier (v0.9.15) and
  from its bounded tenant tier (since v0.9.17). When a gateway answers only
  `status` and `ready`, those fields read `null` and an earlier "namespace
  served" verdict is dropped. The portal no longer keeps reporting the
  namespace as served without evidence, and logs the minimal tier once.
  When a single-namespace data plane withholds its namespace name from the
  portal's token (Edge since v0.9.17 sends `active: null` when the token's claim does
  not cover it), the portal treats its namespace as unserved: health degrades
  and publishing is refused with `409 EDGE_NAMESPACE_UNSERVED`. `version()`
  reads a `403` as "no version endpoint", as it already did for a `404`, and
  logs it once, since on an earlier gateway it means a refused credential.

- **Gateway cleanup trusts only Ferrum Edge's own "not found"** (#548). Deleting
  a proxy, plugin config or API spec counts as already done only when Edge
  answers with its not-found error for that resource. Any other `404`, for
  example from a misrouted proxy in front of the gateway, now fails the step so
  it is reported and can be retried. Before, Nexus recorded the cleanup as done while
  the resource was still live. The same rule now applies to gateway
  reconciliation and its repair, to restoring a missing deployment (which could
  build a second proxy beside a live one) and to the undo of a plugin removal.
- **A failed grant revocation no longer restores a tool request a concurrent
  password reset cancelled** (#548). On PostgreSQL or MySQL, the rollback could
  find no account recovery just before a reset committed one, then put the
  cancelled tool request back to `pending` after the reset had cleared the
  account's pending requests. The rollback and the reset now commit under one
  per-account lock, so one of them always sees the other.
- **Fail closed on ambiguous workflow image syntax** (#546). The image-pin checker now
  checks block-form workflow containers and flow-style workflow environment values,
  and rejects Docker commands with escaped quotes that its shell-word scanner cannot
  safely resolve. The image-pin policy documents the local image exceptions.
- **A rejected sign-in or registration asks for a fresh CAPTCHA** (#558). The
  form clears the consumed token and resets the widget, so a corrected retry no
  longer resubmits a single-use token the vendor already redeemed.
- **A stale session probe cannot sign a user back in** (#559). Probes started
  before a sign-out or a newer sign-in are ignored when they finish.
- **Palette saves cannot recreate metadata for a deleted API on MongoDB**
  (#563). The save holds the API's canonical proxy lease from the gateway write
  through the metadata commit and any compensation, the lease an API deletion
  deletes the rows under, and re-reads the API inside its final transaction,
  unwinding the gateway write if the API is gone.
- **Consumer revision summaries follow referenced Path Items** (#564).
  Operations and shared parameters behind a local Path Item `$ref`, and those
  written beside it, are compared; a reference that cannot be followed marks
  the comparison incomplete instead of reporting no change.
- **A failed optional email copy is not counted as an undelivered broadcast**
  (#566). God-mode broadcast `failed` counts only recipients whose inbox
  message was not written.

- **Referenced Path Items are read in place, inside the comparison budget**
  (#564 follow-up). Revision summaries no longer copy a referenced Path Item for
  every path that uses it; members are read through the memoised reference
  chain, and each reference followed (and each raw parameter entry) is charged
  to the comparison's budget, so a large item shared by many paths cannot make
  a publish slow.
- **A spec comparison that could not be completed is sent as possibly
  breaking.** Wherever the comparison budget runs out, or a Path Item cannot
  be followed, the result is "incomplete", and grantees are notified on the
  breaking path with a "(could not fully compare)" title mark instead of the
  revision being withheld as unchanged.
- **SSO linking and campaign-key docs match the code.** The operations guide no
  longer says a redeemed verification link enables explicit linking, and the
  architecture guide shows the actor-scoped `mass:<actor_id>:<batch>:<user_id>`
  key.

### Security

- Turning the login policy to `local_only` now ends the sessions of every
  account linked at a provider it shuts out, in the same transaction, like
  removing or disabling the provider does (#591, #744).
  It covers `NEXUS_OIDC_PROVIDERS` providers, whose `enabled` flag cannot be
  edited through the API, so the policy is the runtime switch that cuts them
  off. The `admin.settings_update` entry records `providers_cut_off` and
  `sessions_revoked`.

- A returning single sign-on now commits under the provider's
  `sso:provider:<id>` lease, as first-time links and provisioning already did
  (#744).
  A settings save on another instance that removed, disabled or shut out the
  provider could commit between the callback's settings re-read and its
  commit, and its revocation could not see the session the callback then
  issued. The lease spans only the commit transaction, not the token exchange.

- Unlinking a user's single sign-on identity takes the account's
  `users:lifecycle` lease and re-checks the account's role inside its
  transaction
  (#744).
  An `admin` could unlink an account promoted to `admin` after the first check;
  the unlink now answers `403` and leaves the identity and sessions in place.

- A grant revocation or an access approval that stops between its decision
  and its Edge write is now finished, not stranded (#651). A targeted revoke
  committed `revoked` and its `access.revoke` row before taking the
  `nexus:api:<id>:approved` group off the consumer, so a process that exited
  in between (deploy, OOM, SIGKILL), or a failed removal whose rollback also
  failed, left the grantee's gateway access working with nothing to retry it.
  An approval likewise committed `approved` before its group and grant, and
  could leave the request `approved` with no grant and a group no grant stood
  behind. Each claim now commits a durable `access_gateway_jobs` row
  (a new table in the base schema), which the request deletes once the
  gateway matches. A new background worker finishes what is left: it takes a
  revoked grant's groups off (`access.revoke_complete`), unless the grant is
  active again or a newer grant holds them, and compensates an approval whose
  grant never committed, removing its groups and returning the request to
  `pending` (`access.approve_rollback` with `recovered: true`). A tool
  approval cancelled because its grant is gone now clears the approver's
  `decided_by` and `decided_at`. A request that stalls until the worker takes
  its job over writes nothing to the gateway. The first start also scans,
  once, for revoked grants and grantless approvals an earlier release may have
  stranded and queues jobs for them (`access.stranded_repair_queued`). Since a
  database an earlier release created is now refused rather than upgraded,
  the scan finds nothing on a database created at the base schema. See
  [operations](docs/operations.md#access-gateway-jobs).

- Access requests, grants and message threads no longer show a `private`
  API's current summary to an account that can no longer read the API. The
  embedded `api` (name, slug, version, owner, listen path, invoke URL and agent
  tools) was read from the API's live row on every listing and checked against
  the private rule only when the row was written, so a former authorized
  viewer, a former grantee, or an account whose request or thread predates a
  switch to `private` kept seeing later renames, version bumps and tool changes
  through `GET /api/access-requests`, `GET /api/grants`, `GET /api/threads`
  and `GET /api/threads/:id` while the catalog answered `404`. The summary is
  now omitted for such a reader and the row keeps only `api_id`; owners,
  admins, active grantees and authorized viewers see it as before. The same
  rule now governs the denial notice and email: declining a request whose
  requester can no longer read the `private` API names the request id
  instead of the API's current name, slug and catalog link.

- Ignore the root `nexus.env` generated by the single-container Docker
  recipe so ordinary Git staging excludes its master key and deployment
  credentials. The runbook explains how to handle an already tracked file.

- Unlinking an SSO identity revokes the account's sessions in the same
  transaction, and removing or disabling an SSO provider revokes the
  sessions of every account linked at it (#591). Sessions established
  through an identity or provider no longer outlive it; unlinking signs
  the account out everywhere, like a password change.

- Password sign-in and password-reset redemption re-check eligibility in
  the transaction that commits them. A sign-in re-reads the login policy
  and break-glass, the local-password block, the account's role and status
  and the email-verification rule before issuing its session, under the
  account's `users:lifecycle` lease and the `auth:registration-policy`
  lease that single sign-on and registration policy saves commit under,
  and issues the session only after a conditional write that still finds
  the account active with the verified password. A reset re-reads the
  local-password block before writing the new password. A tightening saved
  while the password was being checked or hashed refuses the operation: no
  session is issued, and a refused reset leaves the password, address
  proof, link and sessions unchanged. A sign-in or reset that waits out
  one of these leases answers `409 CONFLICT` in its own words. Super-admin
  exceptions are unchanged.

- The one-time legacy `basicauth` scan no longer treats a whole-type
  `keyauth` or `jwt` revoke as having cleared `basicauth`
  (#708). It asked only whether the consumer had a
  `scope: 'whole-type'` `credential.revoke` after the historical append, of
  any credential type, and then skipped the `retiring` placeholder for an
  entry that may still be on the gateway with no row, leaving a later
  positional revoke free to delete a different password. The check now
  requires `credential_type: 'basicauth'`, as its reconcile check already did.

- **A recipient's display name can no longer stop a mass-email campaign.** A
  personalized mass template interpolates `{{recipient_name}}`, and the link
  policy refuses an off-portal URL in a rendered message. A URL in one
  recipient's own display name used to fail the whole campaign: it aborted the
  size estimate, or rolled back a chunk and stopped the fan-out for everyone
  after it. Each explicit URL in a recipient's name is now replaced by
  `[link removed]` before rendering, so no off-portal link is ever mailed and
  every recipient is still queued. A name that would still complete a refused
  link with the template's own text is replaced by `there` in that one copy,
  and a recipient whose copy is refused even then is skipped alone (counted as
  `skipped` on the completion record). A campaign whose own content links off
  the portal is refused as before.
- **The SMTP password is only presented to the relay it was stored for, a
  CAPTCHA secret only to its vendor, and an identity provider's client secret
  only to its issuer.** Each of these configurations is two or more settings
  rows that the writer commits together but readers fetched one after the
  other: the SMTP connection and its password, the CAPTCHA provider and its
  secret (at verification and in the activation self-test), and the single
  sign-on providers and their client secrets. A delivery or SMTP
  test that read during an administrator's relay change could pair the old
  host with the new password. Both reads are now bound to one committed
  generation of the configuration: the anchor row is re-read afterwards, and
  the result is used only if it did not change, otherwise the read retries,
  and after five attempts it fails with `CONFLICT` rather than mixing two
  configurations. The rows read with the configuration are re-read too, and a
  rewritten secret never compares equal because it is re-encrypted, so a
  change saved back to an identical value cannot pass either. A sign-in that read the
  single sign-on settings before such a change is refused with `CONFLICT` and
  starts again. The settings writers now remove a replaced secret before moving
  the configuration and write the new one after it, so on a standalone MongoDB
  (whose transactions are not atomic) a reader in between finds no secret
  rather than the old one. Changing a stored single sign-on provider's
  `issuer` or `client_id` now requires `client_secret` in the same request
  (`null` to clear it), as changing the SMTP connection or the CAPTCHA provider
  already required their secrets. Likewise, moving the CAPTCHA provider to
  another vendor now requires `captcha.secret_key` even while CAPTCHA is off.

- **Sessions have an absolute lifetime** (#582). A session now ends
  `NEXUS_SESSION_MAX_AGE` seconds after sign-in however active it is; sliding
  expiry never extends it past that, and the cookies a slide re-issues expire
  with it. Unset or `0` means 7 days, or `NEXUS_SESSION_TTL` when that is
  longer; an explicit value below `NEXUS_SESSION_TTL` is refused at startup.
  Every session in a `v0.6.0` database is subject to the cap from sign-in.
- **Anonymous health checks no longer fingerprint the deployment** (#583).
  For anyone who is not a signed-in admin, `GET /api/health` reports `version`,
  `uptime_seconds` and `database.driver` as `null`, and both health endpoints
  report `edge.edge_version`, `edge.namespace` and
  `edge.namespace_routing.configured` as `null`. Status codes and every
  `status` verdict are unchanged, so liveness and readiness probes keep working.
  **Upgrade note:** a monitor that read the version anonymously must sign in as
  an admin or take it from the deployment.
- **Stored scrypt parameters are bounded before verification** (#584).
  `verifyPassword` refuses a stored hash whose `r` exceeds 32, `p` exceeds 16,
  memory (`128 * N * r`) exceeds 256 MiB, or total work (`N * r * p`) exceeds
  2^24, and one whose salt or key length is out of range, without running
  scrypt. A corrupt or planted `password_hash` can no longer make every
  sign-in attempt for that account allocate gigabytes.
- **The Content-Security-Policy admits only the CAPTCHA provider in use**
  (#585). CAPTCHA vendor hosts are no longer listed on every response: only the
  SPA shell lists them, and only the enabled provider's, or every provider's
  on the settings page of a signed-in super admin so the activation self-test
  can load one before it is enabled. With CAPTCHA off an anonymous visitor's shell lists none. The
  self-test and the sign-in and registration forms offer to reload the page
  when the widget cannot load, which is what a tab opened before CAPTCHA was
  switched on or changed needs.
  `style-src` has since dropped `'unsafe-inline'` for a per-response nonce
  (#587, under Changed).
- **SMTP requires STARTTLS when implicit TLS is off**
  (#570).
  With `NEXUS_SMTP_SECURE=false` a relay that does not offer STARTTLS, or a path
  that strips it, now fails the delivery before credentials or mail are sent.
  The new environment-only `NEXUS_SMTP_ALLOW_PLAINTEXT=true` permits a plaintext
  relay on a trusted network.
- **Encrypted settings are bound to their row**
  (#570).
  `app_settings` secrets are written as `v2` blobs authenticated with
  `app_settings:v2:<key>`, so a ciphertext copied to another setting's row no
  longer opens. Reads refuse unbound `v1` blobs, and `rotate-secret-key`
  refuses them too. (A start that finds `v1` rows re-encrypts each one the key
  opens and records `settings.encryption_bound`; a database created at the
  `v0.6.0` base schema has none.)
- **Registration re-checks its policy when it commits**
  (#570).
  A registration in flight when an administrator closes registration, removes
  its role, turns on `sso_only` or requires email verification is created
  under the policy in force at commit, or refused. The commit and every writer
  of either policy share one cross-instance key (`auth:registration-policy`),
  so no policy change can land between the final read and the account. A
  bootstrap candidate that loses the founder seat now answers to the
  registration policy like any other registration.
- **API deletion never names an operator's plugin config.** The sweep after
  the proxy delete only targets configs the portal recorded as its own. Edge's
  proxy delete still cascades to every proxy-scoped config on that proxy,
  including one an operator attached.

## [0.5.2] - 2026-10-08

Paired with Ferrum Edge `v0.9.15`, a security release that fixes 26 published Ferrum
Edge advisories (see the
[Edge security advisories](https://github.com/ferrum-edge/ferrum-edge/security/advisories);
the Security section of the
[Edge `v0.9.15` changelog](https://github.com/ferrum-edge/ferrum-edge/blob/v0.9.15/CHANGELOG.md)
describes the fixes).
Upgrade Edge to `v0.9.15` for its security fixes: `v0.5.2` exists to ship that pairing,
and it is the only Edge version its acceptance suite tests. Nexus adds no migration,
so a `v0.5.1` database opens unchanged, and the gateway's database opens in place. On
Nexus proxies Edge `v0.9.15` reserves `X-Authenticated-Identity`, and refuses native
WebSocket requests with `403` and native gRPC requests with a trailers-only
`PERMISSION_DENIED` (gRPC status 7) at the `routes` enforcement level, on APIs
available to AI agents and with required idempotency keys. See
[`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.5.2/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Security

- **Adopt published Edge `v0.9.15`, a security release, and `contracts-edge-0.9.15`**
  (#552). The compatibility record pins
  `ferrumedge/ferrum-edge:v0.9.15@sha256:29b468dfeea13b1ecaac8dfbc7e019f310e71e647611d43800a1dc64436eaca3`
  (tag source `25b37395ff61bfea0f3ffd189d9011c4984fa755`), and Nexus vendors
  `contracts-edge-0.9.15` (`6fb64c5dc2e014204c17609fc717d976f3b4589e`) byte for byte.
  `v0.5.2` requires Edge `v0.9.15` for its security fixes, and it is the only version
  its acceptance suite tests. Edge `v0.9.15` keeps egress policy schema 2,
  deployment snapshot v2 and its tokens, and the acknowledgement shape, so no journal,
  token or schema migration is needed. On Nexus proxies, Edge now refuses a native
  WebSocket request with `403` and a native gRPC request with a trailers-only
  `PERMISSION_DENIED` (gRPC status 7), both logged as `route_protocol_admission`, at
  the `routes` enforcement level, on APIs available to AI agents, and with required
  idempotency keys, where such requests used to skip that policy. Backends keep receiving
  `X-Consumer-Username`, because every Nexus caller is a mapped Consumer. See
  [Upgrading to Edge v0.9.15](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#upgrading-to-edge-v0915).

### Changed

- **`X-Authenticated-Identity` is refused as a palette header name** (#552, Edge
  `v0.9.15`). Edge adds its new external identity header to the gateway-owned
  `x-consumer-*` check and refuses it as a configured header. A `correlation_id` or
  `request_deduplication` `header_name` of that name (any case, `_` or `-`) is now
  `400 VALIDATION_FAILED` in the portal and in the plugin form, before any gateway
  write. The mock gateway models the refusal and Edge's new `rate_limiting`
  `ipv6_prefix` (`1` to `128`).
- **Palette and publishing help name the gRPC and WebSocket refusal** (#552). Edge
  `v0.9.15` refuses native gRPC and WebSocket requests to an API at the `routes`
  enforcement level, to an API available to AI agents, and to an API whose
  idempotency keys use `enforce_required`. The `routes` enforcement-level help, the
  "Available to AI agents" help and the idempotency-key palette help say so, as do the
  provider guide and the API reference.

## [0.5.1] - 2026-10-08

Paired with Ferrum Edge `v0.9.14`, unchanged from `v0.5.0`. A security and bug-fix
release: a trusted password reset now revokes the credentials an account already
held, email verification alone no longer authorizes single sign-on linking,
publishing refuses an upstream that loops back into the gateway, credential and
notification writes are rate-limited per account, gateway access cleanup trusts only
Edge's own "not found", and the data-plane attestation counts a restarted data plane
once. Upgrades a `v0.5.0` database in place with the forward migration
`013_account_recovery_jobs`; the gateway and its database are unchanged. Stop and
drain every older Nexus writer before starting `v0.5.1`. See
[`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.5.1/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Fixed

- **Data-plane attestation counts each data plane once across restarts** (#540). A
  control plane's data-plane attestation now counts a data plane toward
  `NEXUS_EXPECTED_DATA_PLANES` only once it has been listed long enough that a
  restarted data plane cannot be counted twice, by which time Edge has dropped the
  stale stream of the process it replaced. The guarantee still needs at least that
  many such data planes, so a scale-up or a rolling update keeps it while the settled
  ones reach the value. Until they do, and when stream timestamps contradict Nexus's
  or the gateway's clock, backend writes are refused and health is `degraded`
  (`backend_egress_unverified`); an admin's `edge.error` says why, and a refused
  write's `details.data_plane_attestation` is `data_plane_recently_connected` or
  `data_plane_clock_skew`. Stream age is read from `connected_at` only when the answer
  carries the gateway's `Date` header; without one, only data planes Nexus itself has
  seen listed for a minute count. A data plane's routine reconnect keeps counting once
  Nexus has seen it.
- **Gateway access cleanup no longer trusts an ambiguous "not found"** (#535). A
  consumer is treated as already gone only when Ferrum Edge itself says so. Any
  other `404` (an unknown route, or a proxy in front of the gateway) now fails the
  cleanup so it is reported and retried, instead of counting as removed access.
  The rollback of a failed revocation likewise no longer reads such a `404` as
  the access group being gone, which left the grant revoked over a live group.
- **A failed grant revocation keeps the grantee's pending tool request** (#539).
  When the gateway refuses a revocation and the grant is restored, a pending
  request for more tools that the revocation cancelled is restored with it, in the
  same transaction, unless the identity has opened another request since or an
  account recovery of the grantee is pending.
- **Account recovery covers provider test consumers** (#547). Issuing a test-consumer
  credential is refused while a recovery revocation is pending, before an
  existing test consumer is replaced, and the recovery waits out an in-flight
  test-consumer issue before its final sweep.
- **The image-pin checker scans workflow files** (#541). It classified files on
  their absolute path, so nothing under `.github/workflows/` was discovered and the
  workflow-level pins `v0.5.0` described were not enforced. Files are now classified
  on their repository-relative name, and a quoted `(` or backtick in a Docker option
  value no longer passes for a substitution that hides the image after it.
- **The API reference documents `POST /api/auth/register` again** (#536). Its
  request table had been replaced by the tool-request fields, which stay with
  `POST /api/grants/:id/tool-requests`.

### Security

- **A trusted password reset revokes the credentials an account already held**
  (#544)
  ([GHSA-rp99-hqw5-q7f9](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-rp99-hqw5-q7f9)).
  The first password reset that records a trusted proof of the account's
  address (one with no proof of its current address, or only an email-verification
  proof) revokes every credential of the account and its applications and cancels
  the account's pending access requests. The revocation is owed as a durable
  `account_recovery_jobs` row written in the same transaction as the reset (forward
  migration `013_account_recovery_jobs`), so an unreachable gateway is retried rather than
  skipped. While it is outstanding, credential issuance for the account and its
  applications, and a provider's test-consumer issue, answers `409 CONFLICT`. A
  revocation that keeps failing stops refusing issuance after 8 attempts and is
  audited as `credential.recovery_stalled` while it is still retried; when it lands it
  spares credentials issued after that point, and it never empties a credential type
  that holds another account's keys.
- **Email verification alone no longer authorizes single sign-on linking** (#544)
  ([GHSA-v58f-cr96-fv8j](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-v58f-cr96-fv8j))
  ([GHSA-924j-fm9c-wp9p](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-924j-fm9c-wp9p)).
  Redeeming a verification link still marks the mailbox verified, but no longer
  counts as the proof single sign-on needs to link an existing account; a completed
  password reset, or an identity provider that provisioned or linked the account,
  still does. Manual role changes now check linked identity trust at every privilege
  increase, including `admin` to `super_admin`.
- **Publishing refuses an upstream that loops back into the gateway** (#544)
  ([GHSA-37vj-qg3p-4fcc](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-37vj-qg3p-4fcc)).
  An upstream that names or resolves to any of the gateway's own origins (the stored
  public URL, `FERRUM_GATEWAY_PUBLIC_URL` and the Admin API host) answers
  `400 SPEC_INVALID` with `details.reason` `gateway_origin`, or
  `gateway_unresolvable` when a gateway origin cannot be resolved. Addresses are
  canonicalized first (IPv4-mapped, NAT64 and 6to4), and every loopback or
  unspecified address counts as one host. Gateway origins resolve through the system
  resolver, so `/etc/hosts` names such as `localhost` work, bounded at 5 seconds and
  cached for 30. The check runs even with `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`.
- **Credential and notification writes are rate-limited per account** (#544)
  ([GHSA-8jcf-wr8c-m28v](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-8jcf-wr8c-m28v)).
  Issue, rotate and revoke under `/api/credentials` allow 20 requests a minute per
  route, and `POST /api/notifications/read` 60 a minute, with
  `NEXUS_RATE_LIMIT_ENABLED` (the default), per process. A notification read that
  changes nothing no longer adds an audit row.

## [0.5.0] - 2026-10-08

Paired with Ferrum Edge `v0.9.14`. Lets the holder of an explicit MCP tool subset
request more tools on its existing grant without losing access, announces renamed
agent tools, completes the hardening of the public-only egress guarantee for
control-plane/data-plane topologies, and adopts Edge `v0.9.14` and
`contracts-edge-0.9.14`. A conditional deployment mutation Edge proves it did not
commit now reports `details.kind` `deployment_not_committed` instead of
`deployment_acknowledgement_uncertain`. Upgrades a `v0.4.0` database in place with the
forward migration `012_access_request_grant`; the gateway database carries over
unchanged. Stop and drain every older Nexus writer and upgrade Nexus and Edge in one
window. See [`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.5.0/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Added

- **Request more MCP tools on an existing grant** (Refs #525). A holder of an
  explicit-subset grant, which loses a tool when the provider redefines or renames it,
  had to have the grant revoked and request access again, losing REST access in
  between. `POST /api/grants/:id/tool-requests` now files a pending request with the
  new `grant_id` field, decided through the ordinary approve, deny and cancel
  endpoints under the same owner check, proxy lease, application key, rate limit and
  daily budget. Approval rewrites the consumer once with the REST group and the
  widened tool groups and commits the grant's new subset inside the consumer key, so
  existing access never lapses; it cannot broaden the request, and a failure takes
  back only the added tool groups (or, when the grant was revoked meanwhile and no
  other active grant remains, every group of the API). Revoking a grant cancels its
  pending tool request, and an API's owner cannot file one. New audit actions
  `access.tools_request`, `access.tools_approve` and `access.tools_approve_rollback`.
  The catalog's access card offers the uncovered tools on a grant, and the provider's
  Requests tab marks these requests. Forward migration `012_access_request_grant` adds
  the nullable `grant_id` in every store; retained requests keep `null`.
- **Renamed agent tools are announced to explicit-subset holders** (Refs #525). An
  agents edit that renames a tool drops it from explicit subsets (all-tools grants
  keep it under the new name); the affected holders now get the same in-app notice
  as for a redefined tool, naming the old and new name, and `access.tools_prune`
  records `reason: "tool_renamed"` instead of `tool_removed`.

### Changed

- **Ferrum Edge `v0.9.14` is the supported gateway.** The compatibility record pins
  `ferrumedge/ferrum-edge:v0.9.14@sha256:15442f1b1d1758023fe871fe57be50f19caf34bbe6c499a6812f4ffd0da5e3f8`
  (tag source `9bd4d5f9caa4ebe8f0ea13e76d8a6e2172eaca7d`), and Nexus vendors
  `contracts-edge-0.9.14` (`ddbdd845733b7046c4393ac951011dafb774db33`) byte for byte,
  including the `backend-egress-policy` v2 attestation fixtures and the
  `store-failure-not-committed` acknowledgement fixture. The local Edge-shape
  attestation examples are replaced by the canonical fixtures, and every canonical
  egress fixture is tested for the verdict Nexus intends. Edge `v0.9.14` keeps egress
  policy schema 2, deployment snapshot v2 and its tokens, and adds no gateway schema
  change, so no journal, token or gateway database migration is needed; the
  ConfigSync protocol revision is `3`, so a control plane and its data planes must
  run the same build. Edge now classifies backend HTTP/2 resets as `protocol_error`
  and a buffered read timeout as `504`; Nexus counts per-API metrics by status code
  only, so some backend failures move from `502` to `504`. See
  [Upgrading to Edge v0.9.14](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#upgrading-to-edge-v0914).
- **A deployment mutation Edge did not commit reports `deployment_not_committed`**
  (Edge `v0.9.14`). Nexus `v0.4.0` answered every conditional removal or spec
  replacement it could not confirm, other than a `409`/`412` precondition refusal or
  a `507` size refusal, with `502 EDGE_ERROR` and `details.kind`
  `deployment_acknowledgement_uncertain`. An acknowledgement whose `durable` is
  `not_started` or `not_committed` now answers `502 EDGE_ERROR` with `details.kind`
  `deployment_not_committed` at every one of those statuses: Edge `v0.9.14`'s `503`
  for a store failure before or inside a rolled-back transaction, and equally an Edge
  `400` or `501` that carries such an acknowledgement. The error message changes to "The
  gateway did not commit the deployment mutation; nothing was applied. Retain
  recovery state", and so does the `error` text that failure audit rows record. Only
  `durable: "unknown"` and any other unconfirmed answer stay
  `deployment_acknowledgement_uncertain`. Clients, alerts and audit queries keyed on
  the old kind or message must also match the new ones. Neither kind authorizes
  cleanup or replay, so the recovery journal and its pending operation are kept and
  never resent, as before.
- **Spec builds no longer read every all-tools grantee from the gateway** (Refs #525).
  Each spec revision, rollback, agents edit, restore or conversion of an agent API did
  one consumer `GET` per all-tools grantee under the proxy lease to enroll it in the
  MCP-all group. Enrollment now runs only when agents are turned on, or when a retained
  phase-1 selection is given its exposure IDs; grantees approved while agents are on
  already receive the group, and account re-enable and consumer repair rebuild it. A
  conversion that turns agents on enrolls before it captures its deployment token.
- Name Ferrum Edge LLC as the copyright holder and commercial licensor in `LICENSE`, `NOTICE` and the README Required Notice (previously "Ferrum Nexus"), and in `LICENSE-COMMERCIAL.md`.
- **The image-pin checker covers workflow environments and substituted option
  values.** Workflow-, job- and step-level `FERRUM_EDGE_IMAGE` and `NEXUS_IMAGE`
  values must be digest-pinned literals or local build images, and an expression
  fails closed. A `$(…)` or backtick substitution inside a Docker option value is
  read as part of that value, so the image after it is still checked, and any
  tracked YAML file with a top-level `services:` key is scanned as Compose.

### Fixed

- **Agent selections are bounded after Path Item references resolve** (Refs #525).
  Admitting an agent selection now also requires that the document has at most 3,000
  operations once Path Item references resolve. That covers publish, revision, rollback
  and restore of an agent API, a `PATCH` of `agents` or `spec_enforcement`, and the
  provider's operation picker. The upload limit uses the same number but counts only the
  method keys each path declares, so a document can pass the upload and still be refused
  for agents with `400 SPEC_INVALID`. Matching a live deployment's routes is not
  capped, so routes APIs without agents are unaffected, and a `PATCH` that changes
  neither `agents` nor `spec_enforcement` still succeeds on an agent API over the
  bound.

### Security

- **Complete the hardening of the public-only egress guarantee for
  control-plane/data-plane topologies** (Refs #525)
  ([GHSA-93rq-89vr-38pc](https://github.com/ferrum-edge/ferrum-nexus/security/advisories/GHSA-93rq-89vr-38pc)).
  When a control plane reports data-plane egress attestation (the
  additive `data_plane_attestation` object Edge `v0.9.14` adds within egress policy
  schema 2), Nexus grants the verified public-only guarantee only if the new
  `NEXUS_EXPECTED_DATA_PLANES` setting is set and at least that many distinct
  data-plane processes (`node_id`) are connected, every connected data plane
  reported, every report is `public` mode without allow CIDRs, and Edge's aggregate matches the listed reports,
  which Nexus recomputes rather than trusting the summary flag. A control plane sees
  only the data planes connected to it, so the setting is the number of running
  data-plane processes (replicas or pods) for the namespace across every control
  plane. Each Edge data-plane process reports its own random `node_id` for its
  lifetime, even when replicas share one CP/DP secret; counting distinct `node_id`s
  collapses a reconnect overlap of one process. A process that restarts without
  closing its stream returns under a new `node_id` and counts twice until Edge drops
  the stale stream, which can briefly cover one missing data plane. With
  several control plane replicas, a load balancer in front of them, or data-plane failover, the count falls short and the guarantee is
  withheld. Unset (the default), the count not reached, no connected data plane, an
  unknown or weaker data plane, or a control plane without the object (Edge `v0.9.13`)
  stays "not guaranteed": backend writes are refused unless an opt-out admits them,
  health reads `degraded`, and the admin diagnostic and the write refusal name the
  reason. `NEXUS_EXPECTED_DATA_PLANES` must be a positive integer; anything else
  refuses startup. A malformed or inconsistent attestation, or one on anything but a
  control plane, is set aside with a warning log and reads "not guaranteed" without
  refusing what an opt-out admits; the rest of the policy answer stays strict. The
  verdict is re-read for every backend write and health probe with no caching or grace
  period. The policy answer bound rises from 4 KiB to 4 MiB, roughly 10,000 data-plane
  streams per namespace. Writes admitted this way record
  `egress_profile: public-guaranteed` with `enforcement_scope: admission-only`. See
  [CP/DP pairings and data-plane attestation](docs/operations.md#cpdp-pairings-and-data-plane-attestation).
- **Data-plane attestation entries require an RFC 3339 `connected_at`.** The
  canonical `contracts-edge-0.9.14` fixtures showed that Nexus accepted any non-empty
  `connected_at`, which the owner schema asserts as a `date-time`
  (`entry-connected-at-without-offset`). Such an attestation is now set aside as
  malformed and grants nothing, like any other malformed attestation.

## [0.4.0] - 2026-10-06

Paired with Ferrum Edge `v0.9.13`. Adds optional MCP tool subsets, whose
approvals never carry over to a changed tool definition; verified public-only
egress admission before every backend write, with conditional recovery of
gateway conversions on Edge's deployment-snapshot API; and adopts Edge
`v0.9.13` and `contracts-edge-0.9.13`. Fixes twelve published security
advisories: GHSA-99p3-8fmh-3pfc, GHSA-hf6x-q9cp-9g6f, GHSA-p9qg-f2w6-c4qj,
GHSA-cq2h-g4g3-rw3p, GHSA-gwhq-6vwf-9mmq, GHSA-whpj-2fr3-jjrw,
GHSA-xx68-cpwv-x264, GHSA-qc7r-4j9m-pm44, GHSA-8w4q-fv8h-jv73,
GHSA-mr69-2744-f78w, GHSA-fgq6-8q7j-qmww and GHSA-rqrj-7g3f-c6ww. Upgrades a
`v0.3.0` database in place with the forward migrations `007_outbox_recipient`
to `011_mcp_tool_subsets`; the gateway database carries over unchanged. Node
`^22.22.2 || ^24.15.0 || >=26.0.0` is now required. Stop and drain every older
Nexus writer, settle recovery journals before moving Edge to `v0.9.13`, and
upgrade both sides in one window. See [`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.4.0/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Added

- **Backend writes require verified gateway egress, and consumer writes keep
  hidden state** (PR #522): fresh,
  closed namespace-matched egress admission on all proxy/spec write boundaries,
  preflight before destructive/staging/ACL effects, fail-closed compensation with
  truthful `repair_required` state with encrypted owned-resource recovery records,
  validated staging recovery, and coarse observational degraded health. Three
  whole-consumer callers pair complete historical verification with the owner's
  masked metadata projection and original opaque strong row `If-Match`. Hidden
  Basic/custom state, labels and identity survive; Edge canonicalizes legacy
  JWT/HMAC fields and invalid hidden history refuses without silent loss. Exact
  secret placeholders, plaintext Basic, malformed/ambiguous tags and stale writes
  are refused. The mock hashes Basic through normal write lifecycles and enforces
  closed credential fields; the delayed issue/disable regression keeps its `ok`
  teardown requirement. Four-store service/protocol regressions and a separate
  controlled packaged DNS-rebinding fixture are included. See
  [limitations](docs/security.md#1-threat-model).

- **Public-only egress topology decision**: Nexus grants the verified public-only
  guarantee only when Edge reports `public_only_guaranteed=true` with
  `enforcement_scope=local-data-plane`, and `GET /api/health/edge` reports it to
  admins as `edge.public_egress_guaranteed` (`null` for everyone else, whose
  degraded reason is the generic `unspecified`). A control plane with remote data
  planes reads not guaranteed (health `degraded` in the public profile). Its backend
  writes require the new `NEXUS_ALLOW_UNATTESTED_EDGE_EGRESS=true`, which waives
  only the gateway attestation and keeps Nexus's own upstream screening;
  `NEXUS_ALLOW_PRIVATE_UPSTREAMS` keeps its existing meaning. Neither opt-out
  reports public-only, startup warns while either is set, and publish, update and
  restore audit rows record `egress_profile` and `enforcement_scope`. Against Edge
  v0.9.13 the unattested opt-in admits no CP/DP pairing (see the v0.9.13 adoption
  below), and an unread policy schema is refused under its own
  `unsupported_egress_policy_schema` reason. See the
  [topology decision](docs/operations.md#backend-egress-admission-and-the-public-only-guarantee).

- **Conversion recovery hardening** (PR #522): encrypted baseline, repair
  state and intent audit commit before teardown; catalog mode, ownership,
  completion audit and journal removal commit together. Combined PATCHes capture
  the baseline before gateway writes. Corrected agent uploads preserve original
  replay resources while authorizing the new catalog tool ids. Initial conversion
  teardown, selected cleanup and corrected replacement now use released deployment-v1
  original authority. Each pending operation is encrypted before HTTP; only explicit
  committed/applied cleanup acknowledgement permits dependent recovery. Uncertain
  writes retain journals and block replay without refreshing tokens. Credential teardown
  removes Nexus-supported keyauth/Basic/JWT state and retains custom/mTLS state.
  Native concurrent Admin, uncertain-acknowledgement, original replay and transactional
  fault controls remain strict. An
  enforcement conversion takes the API restore lease before the proxy lease, and every
  restore commit re-checks for a retained conversion journal, so a concurrent restore
  cannot build around one. Pre-send refusals are checked before a pending operation is
  journaled, restore and rollback completion re-read the stored journal, and an
  [operator runbook](docs/operations.md#resolving-an-unconfirmed-gateway-deployment-mutation)
  covers unconfirmed mutations. See the
  [released protocol and replay limits](docs/conversion-recovery-protocol.md).

- **Optional MCP tool subsets** (Refs #446). Consumers request published exposure IDs;
  providers can narrow approval. Separate MCP-all/per-tool groups preserve REST access
  and prevent its approval group bypassing subsets. Null retains all published tools;
  empty means REST-only. Migration 011 covers all four stores. Exposure changes fail
  closed. Existing phase-1 APIs require provider opt-in before explicit subsets;
  deployment must stop and drain older writers and cannot roll back while subset
  grants exist. Read the [rollout notes](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.4.0/docs/mcp-subsets-migration-draft.md)
  and spec-change tradeoff before deployment.
- **Redacted service-manifest preview** (Refs ferrum-edge/ferrum-alloy#27, Nexus portion).
  Authenticated namespace-authorized bounded intake validates the exact immutable
  shared v1 schema and fixtures, published in `contracts-edge-0.9.13`. Preview has
  no apply/publish, URL/file/TLS access or diagnostic import. See
  [the preview](docs/service-manifest-preview.md).

- **Agent-ready API listings** (#446, phase 1). Providers can explicitly expose
  selected OpenAPI operations as MCP tools, off by default, on requestable
  `routes` APIs. Existing account/application approvals gate every tool; normal
  credentials authenticate discovery and calls, and revocation removes access.
  The catalog includes tool descriptions, grant coverage and connection recipes.
  Fixed API-scoped governance denies unselected tools, shields MCP arguments and
  budgets 60 tool calls per consumer per minute. Forward migration `010` retains
  existing APIs with agents disabled on all four stores. Packaged acceptance covers
  the digest-pinned Edge release; the optional tool subsets above build on this phase.

### Changed

- **Ferrum Edge `v0.9.13` is the supported gateway** (PR #529).
  `release/compatibility.env` pins source
  `9b83115de7ec23ab51ec4feae6bed65e596db425`, default image index
  `sha256:6caa0987adb4c0a3a368fcd800bb0459cff3d3e219522e2e9c56280205862e50`, and
  published `contracts-edge-0.9.13` at `9626821eb089c71f5d4d71268c7b8276a8a5ab50`
  (vocabularies, both majors of the egress and deployment schemas with their
  per-major fixtures, the two new `507` acknowledgement fixtures, byte for byte; the
  service-manifest pin moves to the same tag with unchanged manifest bytes), and
  names `NEXUS_RELEASE_TAG=v0.4.0`. PR #522 first adopted Edge `v0.9.12` and
  `contracts-edge-0.9.12` (the deployment snapshot and acknowledgement schemas);
  PR #529 advanced both to `v0.9.13`. Nexus `v0.4.0` pairs with Edge `v0.9.13`
  only. Read [Upgrading to Edge v0.9.13](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.6.0/docs/operations.md#upgrading-to-edge-v0913)
  first: settle every conversion and restore journal before upgrading Edge, and
  upgrade both sides in one window. See [adoption facts](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.4.0/docs/edge-0.9.11-adoption.md).
  - **Egress policy schema 2.** Nexus reads `schema_version: 2`, whose
    `public_only_guaranteed` is true only for `local-data-plane`; schema 1 (Edge
    v0.9.12 and earlier) is refused as `unsupported_egress_policy_schema`. The
    guarantee rule still requires `local-data-plane` explicitly.
    `NEXUS_ALLOW_UNATTESTED_EDGE_EGRESS=true` still requires
    `public_only_guaranteed=true`, so against Edge v0.9.13 it no longer admits a
    CP/DP pairing (a control plane now reports `false`); such a pairing publishes
    only under `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`.
  - **Deployment snapshot v2.** Recovery reads stored spec documents from the
    required `api_spec_contents` array and verifies each against the
    `{sha256, len}` digest the token fences; `api_specs` must equal
    `evidence.resources[5]`, MongoDB rows carry `bson_sha256`, and a frozen
    external-reference snapshot is a digest.
  - **`507` and old tokens.** A `507` whose acknowledgement reports nothing
    committed is a definite refusal (`409 CONFLICT`,
    `kind: "namespace_snapshot_too_large"`): nothing is issued or applied, the
    journal is kept and it is never retried. Edge v0.9.13 answers every v0.9.12
    token with `412`; the journal and its pending operation are kept and never
    retried with a fresh token.
  - **Versioned recovery journals.** New journals carry `authorityFormat: 2`.
    Journals written before stay readable; Edge v0.9.12 authority in them is refused
    before any request (`kind: "legacy_deployment_authority"`), and an unknown marker
    is refused.
- **`007_outbox_recipient`, `008_email_lifecycle_fence`, `009_outbox_priority`,
  `010_api_agents` and `011_mcp_tool_subsets` are frozen.** The released-migration
  manifest records them with `release: 'v0.4.0'`, so CI now rejects any edit to them
  on every backend, and the released-baseline upgrade test also starts from a
  `v0.4.0` database. The workspace packages and the `version` fallback of
  `GET /api/health` are `0.4.0`.
- **jsdom 30.1.2 / Undici 8.11.2 use the approved Node profile** (Refs #449).
  **Behaviour change:** the supported range is now `^22.22.2 || ^24.15.0 || >=26.0.0`,
  with exact minima and aligned workspace declarations. Owned Admin, OIDC and
  CAPTCHA agents explicitly retain HTTP/1.1. New real-network regressions cover
  TLS negotiation/reset recovery, no mutation replay, JWT/namespace delivery,
  confidential OIDC exchange and CAPTCHA form/redirect behavior. Notification
  controls name their visible title and action and describe their body/time,
  retaining accessible-role assertions under jsdom 30. The existing Node image
  digest already contains 22.23.3. Node 22 remains supported; older Node 22/24
  patches and Node 23/25 are excluded. `v0.3.0` and earlier supported Node 22.14+.

- **Node 22.14-compatible dependency majors are migrated** (Refs #449).
  All four TypeScript manifests use 7.0.2; the transactional audit scan uses
  its native service and AST with the existing structural checks retained.
  Zod 4.6.5 keeps configuration transforms and diagnostics, and TanStack Table
  9.2.5 retains server-owned filtering, ordering and pagination with stable
  entity row ids. Vitest and V8 coverage move together to 5.0.3, with typed
  jest-dom 7 matcher augmentation. An optional read-only hosted workflow
  produces both npm locks with immutable input/output provenance. This was
  first-stage progress: that stage retained jsdom 26, Undici 7, Node 22.14
  support and runtime image pins. See [migration notes](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.4.0/docs/dependency-majors-449.md).

- **Returning SSO authorization and deployment boundaries are clarified** (#515).
  Returning callbacks keep their account-only lease and authorize at the
  transactional settings re-read. The supported single-serving-instance topology
  uses one store whose transaction queue orders callbacks and settings saves;
  independent stores do not promise a commit-time provider cutoff. The hosted
  four-store contract now pauses after authorization and verifies that a real
  concurrent disable or removal waits for the callback's session and login audit
  to commit. SSO behavior is unchanged. The architecture also identifies the
  email service's queued delivery and inline SMTP diagnostic paths.

- **Quickstart and required CI container images are digest-pinned**
  (GHSA-99p3-8fmh-3pfc). Compose and workflow images, plus the acceptance
  upstream base image, retain readable version tags with immutable multi-arch
  digests. Dependabot covers Compose and Dockerfile pins; workflow service and
  command images are refreshed manually. A required CI check rejects unpinned
  container references.

- **Credential-write errors no longer return Edge response text** (GHSA-qc7r-4j9m-pm44).
  Non-GET `/consumers` failures omit `details.gateway_message` and use fixed
  classifications so an Edge response that echoes a show-once secret cannot
  expose it through the API. Other Edge endpoints keep their existing
  validation and API-spec diagnostics.
- **The acceptance suite first adopted Ferrum Edge `v0.9.10`** by its published
  multi-architecture image digest. This release adds fail-closed handling for
  uninspectable MCP JSON-RPC batches and refuses non-UTF-8 charsets for
  `mcp_gateway` and `ai_prompt_shield`. The opt-in agent marketplace uses that
  released contract; the pin then advanced to `v0.9.13` (see above). Nexus
  itself does not parse data-plane MCP traffic.
- **The Ferrum Edge `gateway-headers` vocabulary is now vendored and pinned**
  alongside the plugin catalog and provisioned-by vocabularies, and the shared
  contract test checks the `X-Ferrum-Namespace`, `X-Ferrum-Namespace-Unserved`
  and `x-consumer-*` names Nexus relies on against it. The README, the
  contributing guide and the agent brief now point at the org
  [ferrum-contracts](https://github.com/ferrum-edge/ferrum-contracts) store as
  the home of shared contracts.
- **The response-size limit's guidance now names both response contracts** (#485).
  A backend response that declares its length is refused with `502 Bad Gateway`
  before any body is sent, but an unknown-length streamed (or chunked) response
  commits `200` first and is then cut off at the ceiling, so the consumer sees a
  truncated stream rather than a `502`. The palette summary and consumer recipe,
  and the provider guide, previously promised `502` for both.
- **The admin guide's Settings reference now includes the Single sign-on tab**
  (#487) and describes what the shipped tab configures: the deployment-wide
  sign-in policy and OpenID Connect providers with their claim mappings.

### Fixed

- **Recovery runtime controls** (PR #522): make the two-instance super-admin
  facade compatible with cancellation wrappers; restore owned catalog/transaction
  faults after failed assertions; join lifecycle race requests before restoring
  methods, with bounded waits that surface early refusal. Reachable recovery controls
  witness real Admin proxy/plugin/spec writes and preserve whole operator state,
  catalog, ownership and encrypted journals. Original read-only reconciliation now
  commits `api.gateway_conversion_rollback` with `api.gateway_restore` only after
  exact original revision, catalog shape and complete resource observations; either
  audit failure preserves repair state and the journal transactionally. Corrected
  revisions, rebuilds, staging and refusals emit no false rollback. These observations
  do not fence external Admin writes. Strict successful-conversion and partial-recovery
  gates use the released owner contract.

- **An agent API's submitted document is bounded before it is built** (Refs #525).
  The document Nexus sends Edge for an agent API gives every path its own copy of
  the Path Item it references, so 2,000 paths referencing one large Path Item
  stamped to gigabytes on every publish or revision. Every request that rebuilds that
  document (publish, revision, rollback, restore, or a `PATCH` of `agents` or
  `spec_enforcement`) now charges an upper bound on its size to a work meter
  before it builds anything, measuring each object of the document once, and
  refuses one past 8 MiB with `400 SPEC_INVALID`
  (`reason: "agent_document_too_large"`). Compensation still restores what the
  gateway holds. Upgrade note: an agent API already published with a larger
  document keeps serving, and any other `PATCH` (visibility, status, metadata)
  still succeeds; turn its agents off (`agents: null`) to revise it again.
- **The dependency-lock producer no longer hard-codes jsdom and Undici** (Refs #525).
  It checked their exact versions and integrity hashes, so the next reviewed bump
  would have failed it. It now requires both packages, a registry `resolved` URL and
  sha512 integrity for every copy, and `engines` (checked with npm's own semver) that
  admit every Node version the manifests support. While no manifest moves a jsdom
  or Undici spec, every copy's version, `resolved` URL and integrity must still equal
  the committed lock's, so a re-resolution forced by another bump cannot move them.

- **A disabled grantee no longer blocks a provider's agent-enabled API** (Refs #519).
  Every spec build enrolled each all-tools grantee in the MCP-all group and refused
  with `USER_DISABLED` when any grantee was disabled, so spec revisions, agent edits,
  enforcement changes and restores all failed with an error that read as the
  provider's own account. Builds now skip disabled grantees and consumers missing from
  the gateway; grant rows stay for audit, and re-enable rebuilds the grantee's groups.
  Consumers that already carry the group are not rewritten, and each enrollment commits
  a new `access.mcp_enroll` intent audit row before its gateway write.

- **Explicit MCP subsets survive spec revisions that leave their tools alone** (Refs #519).
  Any spec change, even whitespace or a rollback, rotated every exposure id and silently
  emptied each explicit subset. A tool now keeps its id while its method, path, name and
  published definition are unchanged; see Security for the definition rule. An agents
  edit that removes or renames a tool drops its id from every subset in the edit's
  transaction and records `access.tools_prune` per grant.

- **Disabling an account never waits for SMTP** (Refs #508). The outbox worker held the
  recipient's lifecycle lease for the whole send (up to 60 s) while lease waiters give
  up at 30 s, so an emergency disable during a slow relay could fail with `409`. The
  lifecycle lease now covers only the transaction that authorizes the handoff; a new
  per-account mail-handoff lease, taken only by the worker and by address release,
  keeps release ordered behind an in-flight delivery. The 60 s send budget starts once
  the lifecycle lease is held, so waiting for it never shortens the relay's time. Claim
  fencing, at-most-once parking and the security-mail priority lane are unchanged.

- **Verification and password-recovery mail take priority over queued campaigns**
  (#500, GHSA-rqrj-7g3f-c6ww phase 2). Every store claims due security mail at
  high priority, routine notifications at normal priority and new campaigns at
  low priority, with deterministic due-time, creation-time and id ordering.
  Priority applies at each claim and cannot preempt an active SMTP send.
  Forward migration `009_outbox_priority` retains delivery state and account
  fences, defaults existing rows to normal and promotes durable `verify:` and
  `reset:` keys to high without reading sealed content. Campaign caps/chunks,
  retry ownership and SMTP cancellation remain in place. Cross-adapter claim,
  retry, concurrency and populated-upgrade contracts cover the lanes; MySQL
  replay checks cover interrupted column, backfill, index and ledger writes.
  The architecture now names both queued delivery and the inline admin SMTP probe.

- **The required image-pin check now scans the tracked operational files it
  documents** (#511, simplified in #528). It checks Dockerfile `FROM`, external
  `COPY --from`, `RUN --mount=from=` and `# syntax=` frontends; Compose and
  workflow image fields; workflow `docker://` actions and `docker run`, `create`
  and `pull` commands; and the `FERRUM_EDGE_IMAGE`/`NEXUS_IMAGE` dotenv values.
  Each literal image reference needs a full SHA-256 digest, and a workflow Docker
  command it cannot resolve to an image fails. It is a bounded static scan: it
  does not execute files, scan shell scripts or expand variables (see
  [docs/image-pin-check.md](docs/image-pin-check.md)).

- **Explicit SSO links and queued mail cannot bypass account recovery** (#508).
  Link callbacks revalidate the initiating session in their lifecycle transaction,
  including attempts that find an existing link, so promotion during token exchange
  cannot revive a revoked session. Account-bound enqueue, claim and SMTP handoff
  now write a durable recipient fence that orders them with address release,
  including inserts after its cancellation scan and stale transaction snapshots.
  Forward migration `008_email_lifecycle_fence` retains account and outbox data.
  SMTP deadlines destroy the underlying connection before the sending barrier
  is removed, preventing background delivery after recovery. Cross-adapter race
  contracts and real-relay deadline tests cover these interleavings.
  MySQL upgrades now resume additive string columns after interrupted DDL or
  ledger writes, checking live definitions under the migrator's advisory lock
  without modifying released migrations. SQLite outbox operations enter their
  transaction queue directly, avoiding a deadlock behind address release.
  SMTP delivery uncertainty is based on the DATA stream's terminating marker;
  rejected envelopes stay ordinary failures. Hosted regressions cover replay,
  competing migrators, recipient ordering and bounded campaign transactions.

- **Manual privilege increases end every existing session, and super admins can
  recover a squatted email address without database editing** (#504).
  Promotion revokes sessions in its audited transaction, including cookies
  from an identity already unlinked. **Admin → Users → Release address** frees
  only a disabled, unlinked account after completed gateway revocation, retains
  its ID/history at a reserved non-deliverable address, revokes remaining
  sessions and tokens, and cancels queued mail. An in-progress sender blocks
  release; new account mail is bound to its original recipient so delayed work
  cannot reach the replacement account. Forward migration `007_outbox_recipient`
  retains existing outbox data. Recovery requires atomic transactions and all
  mail-producing instances upgraded.

- **SSO settings saves and account role changes are serialized across instances** (#505).
  A deployment-wide lock now protects settings compare-and-swap even when no
  provider locks overlap, and every manual role change shares the account
  lifecycle lock with first-time SSO links. Manual admin promotions now refuse
  while lower-trust identities remain linked, and settings audit rows name
  providers whose admin trust was lowered. The security guide also documents
  that turning off `sync_roles` does not automatically demote existing admins
  or unlink their identities.
- **The publishing upstream check now normalises the host before its
  name-suffix rules** (#503). A host written fully
  qualified (`api.internal.`) or in another letter case (`API.INTERNAL`) skipped
  the `.internal`/`.local`/`.localhost`/`.home.arpa` refusal, so the suffix list
  could be bypassed before the DNS check. The host is now lower-cased with one
  trailing root label stripped before every suffix rule, matching the OIDC
  destination check.
- **Issuing a new password-reset link now revokes every earlier one**
  (GHSA-fgq6-8q7j-qmww). After the 10-minute issuance throttle, the
  `forgot-password` flow used to insert a replacement one-hour token while
  leaving prior live tokens usable, so a leaked or suspected link remained an
  account-recovery capability until a token was redeemed. The replacement
  request now deletes all outstanding `password_reset` tokens in the same
  transaction that mints and queues the new link, on every backend, matching
  the supersession the verification-resend flow already performed.
- **Disabling an account now revokes its outstanding password-reset links**
  (#499). The disable deleted sessions but left live `password_reset` tokens, so
  re-enabling the account inside the link's one-hour lifetime revived a recovery
  capability the disable was meant to end. Every disable path — the
  `PATCH /api/users/:id` route, god-mode `disable-user` and the SSO deprovision —
  now deletes the account's `password_reset` tokens in the same transaction as
  the status change, on every backend. Re-enabling deletes any `password_reset`
  row still present from older versions as well. Issuance holds the lifecycle
  lease before checking eligibility or generating the capability, through
  preparation and the fenced mint/outbox transaction, so a paused issuer cannot
  mint its old token after disable/re-enable. A request that takes the lease
  after re-enable may issue a fresh link. Redemption also guards its password
  write with active status, refusing a disable that won the write race. The
  disable's audit row records how many links it revoked.
- **The acceptance runner treats `e2e/.env` as data and protects its secrets** (#497,
  GHSA-hf6x-q9cp-9g6f, GHSA-gwhq-6vwf-9mmq). It rejects
  malformed, duplicate, unsupported, or shell-containing entries without evaluating them, refuses
  symlinks, and creates or secures the file with mode `0600`.
- **Failed list and detail reads no longer look empty** (#486). A persistent
  unavailable state with a Retry action now replaces the empty state when
  credentials, messages, APIs, users, organizations, notifications, audit
  entries, access requests or grants fail to load. Settings, API specifications,
  plugin state, authorized viewers and usage also expose retryable read errors;
  successful empty responses keep their existing empty states.
- **A `correlation_id` header name now has the whole gateway-reserved set
  refused in the portal** (#483). The portal's list was missing eleven names
  Ferrum Edge `v0.9.9` refuses: `grpc-message`, `grpc-status`,
  `grpc-status-details-bin`, `proxy-authentication-info`, the five
  `sec-websocket-*` names, `x-ferrum-original-content-encoding` and
  `x-grpc-web-mode`. Typing one used to reach the gateway and fail the write
  with a `400`; it is now a field-level message in the form and on the server,
  and a `shared` test pins the list against Edge's `RESERVED_HEADER_NAMES`.
- **The acceptance Compose stack sets `NEXUS_EMAIL_FROM`** (#488), the key the
  portal actually reads, instead of the ignored `NEXUS_SMTP_FROM`. The
  mail-sink journey now asserts the delivered `From` address, so an ignored or
  renamed sender variable fails the acceptance gate rather than silently
  falling back to the built-in default.

### Security

- Pin the development-only transitive `shell-quote` dependency (pulled in by
  `concurrently`, which requires exactly 1.9.0) to 1.12.0 with an npm
  `overrides` entry, fixing GHSA-pqg4-j6r4-53mv (critical). No runtime
  dependency changes.
- **An explicit MCP tool approval never follows a changed tool definition** (Refs #519).
  Each selected tool stores a `definition_hash`, a SHA-256 over the reference-resolved
  definition Edge publishes for it: description, operation summary and description,
  parameters, request body, 2xx JSON schemas and OpenAPI version, with each `$ref`
  hashed as its text and its target's digest, bound to the tool's id. Hashing is
  bounded: selections are validated before anything is hashed, reading each Path Item
  in place; one work meter per build, shared by its tools, is charged for every key,
  array element and reference hop of the document read, before it is read, and for
  every character hashed; nothing is copied out of the document; and each selected
  Path Item, Request Body or Response reference, Content map and acyclic schema
  reference target is read once per build. A document past the budget, like one with a
  reference Nexus cannot resolve (a Request Body or Response chain that does not end at
  an object included), folds in the whole document but `info` without following
  references, and the fallback is recorded as `tool_hash_fallback` in the audit row
  that commits the change. A spec revision,
  rollback or agents edit that changes the hash, a description-only edit included, mints
  a new exposure id and drops the old one from every explicit subset in the same
  transaction, recording `access.tools_prune` with `reason: 'definition_changed'`.
  Holders keep REST access and their other tools; the revision's change summary and
  grantee notice name the redefined tools (`agent_tools_changed`), and an agents edit
  notifies the affected subset holders in-app. This closes the tool
  poisoning path in which a revision rewrote an approved tool's schema or prompt text
  under an existing approval. Cosmetic description edits in agent settings no longer
  keep a tool's id. APIs saved before this change are compared against a hash computed
  from their current revision, so upgrading rotates nothing.

- **The quickstart Edge service enforces public-only upstream egress by default**
  (GHSA-93rq-89vr-38pc, Part A). The gateway's connection-time address check
  now complements Nexus's publish-time DNS validation. Operators who enable
  `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` must configure Edge with
  `FERRUM_BACKEND_ALLOW_CIDRS` for intended private destinations while keeping
  `FERRUM_BACKEND_ALLOW_IPS=public`. Edge's public mode also screens plugin
  endpoints such as private Redis. This addresses Part A only; the advisory
  remains open.

- **Edge credential-write errors no longer expose submitted secrets**
  (GHSA-qc7r-4j9m-pm44). Non-GET `/consumers` failures omit Edge response text
  from logs, API errors and rollback audit rows, including when Edge echoes the
  submitted credential material.
- **The SMTP test records its attempt before contacting the relay**
  (GHSA-whpj-2fr3-jjrw). `POST /api/admin/settings/smtp-test` used to send
  first and write `admin.smtp_test` afterwards, so an audit failure left a
  delivered message unrecorded behind a `500` that invited a second send. The
  `admin.smtp_test` row now commits in its own transaction before the send; if
  it cannot be written, nothing is sent. The result is a new, best-effort
  `admin.smtp_test_complete` row (`ok`, `intent_id`). The `admin.smtp_test`
  row's `details` are now `to_email` and `phase`; `ok` moved to the new row.
- **The SMTP test is bounded** (GHSA-xx68-cpwv-x264). **Behaviour change:** an
  `admin` may now send it only to their own account address — another
  `to_email` is `403 FORBIDDEN`, and the Delivery test card shows the
  recipient field to super admins only. Every administrator may send 10 tests
  per rolling hour (`429 QUOTA_EXCEEDED`), counted from their `admin.smtp_test`
  rows under a per-administrator lease, and with `NEXUS_RATE_LIMIT_ENABLED` the
  route allows 3 requests per minute per account. The `/api/admin` scope now
  registers the per-account rate limiter, which also limits
  `POST /api/admin/mass-email` to 10 requests per minute.
- **Mass-email campaigns are bounded in aggregate and queued in chunks**
  (GHSA-rqrj-7g3f-c6ww). The recipient ceiling and the two 100 000-character
  body limits were independent, so one campaign could queue about a gigabyte
  of rendered mail in a single transaction that stalled every other write —
  password-reset and verification enqueues included — while it ran. Now:
  - `NEXUS_MAX_MASS_EMAIL_BYTES` (default 64 MiB, `0` disables) caps one
    rendered message times the audience, and `NEXUS_MAX_MASS_EMAILS_PER_DAY`
    (`0` disables) caps campaigns per administrator per rolling 24 hours.
    Both refuse with `429 QUOTA_EXCEEDED` before anything is written. The
    message size is an upper bound: the longest recipient name and address
    are measured after HTML escaping, and a template that repeats them counts
    every repetition. A single message too large for a 4 MiB fan-out
    transaction is `400 VALIDATION_FAILED`.
  - **Behaviour change:** `NEXUS_MAX_MASS_EMAILS_PER_DAY` defaults to **5**.
    Set it explicitly to keep a higher ceiling.
  - The campaign's `admin.mass_email` row commits before the first outbox row,
    one per campaign, with a `content_sha256` digest of the subject, both
    bodies and the audience selector. A retry with the same `idempotency_key`,
    content and audience is not charged again; the same key with anything else
    is `409 CONFLICT` with `details.reason` set to `idempotency_key_reused`,
    and queues nothing. An audience that matches nobody is
    `400 VALIDATION_FAILED` and costs no campaign. Every mass-email `409`,
    including the one for a per-administrator lease still held elsewhere,
    carries `details.batch_id`.
  - The outbox rows are inserted in transactions of at most 200 recipients and
    about 4 MiB. A failed chunk rolls back alone: the failure reports
    `details.enqueued` for the chunks already queued, and the retry with the
    same batch id queues exactly the rest. Each attempt's outcome is a new
    `admin.mass_email_complete` row; `enqueued` moved there from
    `admin.mass_email`. After such a retry the composer reports the campaign's
    total, not only what the retry added.
  - Password-reset and verification mail is claimed ahead of campaigns by the
    outbox priority lanes (#500, under Fixed).
- GHSA-8w4q-fv8h-jv73: automatic single sign-on linking refused an account
  that already was an `admin`, but not one the same sign-in's claims were about
  to promote. A provider mapping a user to `admin` could therefore link to an
  account another, lower-trust provider had provisioned or linked, and the
  promotion then reached that provider's identity and live sessions too.
  Automatic linking is now refused (`privileged_account`) when the account is
  an administrator or the provider's claims would make it one, checked when the
  sign-in is planned and again in the transaction that commits it. Such an
  account links only explicitly, from its holder's signed-in session.
  The same escalation in the other order (#495), where the lower-trust provider
  links first and the holder's own provider promotes the account later, is
  closed too: claims no longer promote an account to `admin` while it holds an
  identity at another provider that is not itself trusted with `admin`
  (`sync_roles` on and an `admin` default or mapping). The sign-in goes ahead
  with the current role, and `auth.sso_claims_sync` records `role_withheld` and
  `lower_trust_provider_ids` for a `super_admin` to review. Explicit links count
  too, since a session does not record which provider opened it. A claims
  promotion that does go through ends every other session of the account, so
  none opened earlier inherits the role. Automatic links and promotions of one
  account commit under its lifecycle lease, so neither misses the other.
  **Behaviour changes:** a deployment that relied on automatic linking to
  attach an admin-mapped provider to an existing account must link explicitly;
  an account linked at a provider that cannot grant `admin` is promoted by
  claims only after a `super_admin` removes that link, or by hand; and a
  promotion signs the account out of its other browsers.
- GHSA-p9qg-f2w6-c4qj: a single sign-on callback read its provider before the
  token exchange and did not read it again, so a callback in flight when an
  administrator removed or disabled the provider could still link, provision,
  sync claims or open a session afterwards. The transaction that commits a
  callback now re-reads the settings and refuses (`sso_disabled`) unless the
  login policy still allows single sign-on and the provider is still in force,
  enabled and configured as the callback found it. A callback that writes a
  link (a first-time link or a provisioned account) and a settings save take
  the same per-provider lease (`sso:provider:<id>`), so the re-read cannot miss
  a save committing at the same moment on any database backend; returning
  sign-ins do not take it, so they do not queue behind each other. A settings
  save now also refuses with `409 CONFLICT` when another save changed the
  settings after it read them, instead of silently dropping that save's
  providers and leaving their links behind.
- **Only a credential's owner can rotate it** (GHSA-mr69-2744-f78w).
  `POST /api/credentials/:id/rotate` used to accept an `admin` or `super_admin`
  acting on another account's, application's or test consumer's credential,
  and returned the replacement's show-once secret to the administrator. The
  replacement stays on the owner's gateway consumer with the owner's grants, so
  that secret let the administrator call every API the identity was approved
  for. Rotating somebody else's credential is now `403 FORBIDDEN` for every
  role, checked before anything reaches the gateway and again inside the
  consumer's queue, and nothing is minted. Administrators keep revoking
  (`DELETE /api/credentials/:id`) and reconciling; after a revoke, the owner
  issues a new one. The `credential.rotate` audit row no longer
  carries `owner_user_id`, since the actor is always the owner.
- **OpenID Connect requests now connect only to addresses the public-address
  check vetted** (GHSA-cq2h-g4g3-rw3p). Discovery, key-set and token requests
  checked a provider host's DNS answer and then let the HTTP stack resolve the
  name again to connect, so a name whose answer changed in between (DNS
  rebinding) could reach a private address. Provider requests now go through
  undici with a connection-time lookup that resolves the name through the same
  policy resolver, refuses any answer set containing a non-public address, and
  dials only the vetted addresses; `Host`, SNI and certificate verification
  still use the provider's hostname, and redirects are still refused.
  `NEXUS_OIDC_ALLOW_HTTP_LOOPBACK` (where `localhost` is now dialled only at
  loopback addresses) and `NEXUS_OIDC_ALLOW_PRIVATE_ADDRESSES` behave as before.
  Provider requests now always connect directly: they ignore the environment
  proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and Node's
  `NODE_USE_ENV_PROXY` / `--use-env-proxy`), because a proxy resolves the
  provider name itself and cannot be vetted. A deployment whose only egress is
  a proxy must allow direct egress to the identity provider.

## [0.3.0] - 2026-10-01

Paired with Ferrum Edge `v0.9.9`. Upgrades a `v0.2.0` database in place with
the forward migrations `004_api_spec_changes`, `005_notification_preferences`
and `006_user_identities`. Edge `v0.9.9` does not open a SQL gateway database
an earlier Edge created, so the upgrade exports the gateway's configuration and
imports it into a new one. See [`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.3.0/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Added

- **Consumers can see what changed in an API's specification** (#448). Each
  revision that replaces another, by upload or rollback, records a summary of
  what it changed: operations added, removed and deprecated, parameters added,
  removed or made required, request bodies, response status codes and media
  types, and the properties, types, `required` lists and enums of request and
  response schemas, each marked breaking or not. The catalog page has a new
  **Changes** tab listing them newest first, and
  `GET /api/catalog/:slug/changes` (and `…/changes/:revisionId`) serve them to
  anyone who may read the API's documentation, under the same visibility rules
  and the same 60/min per-account limit as `GET /api/catalog/:slug/spec`.
  Summaries outlive `NEXUS_SPEC_HISTORY_LIMIT` pruning; the newest 100 per API
  are kept. A first publish records none, and revisions published before the
  upgrade have none. The comparison works within a fixed budget, and one that
  fails or runs out is recorded as incomplete; it never blocks a publish or a
  rollback. Each step it takes is charged at every comparison that takes it,
  while enum values, property and `required` names and parameter names are
  made into comparison keys once per enum, schema or parameter, however many
  operations share it, and charged by their total length.
- Forward migration `004_api_spec_changes` adds the `api_spec_changes` table on
  every backend. It copies no data.
- **Grantees are told when an API's specification changes** (#447). When a
  revision that changes something is published, or rolled back, every account
  holding an active grant on the API gets an in-app notice (new type
  `api_spec_updated`) and, if it opted in, a `spec_updated` email through the
  outbox. Email is off by default: #447 asked for the in-app channel. Each names
  up to five changes, removed operations first, and links to the Changes tab.
  An account is told once however many of its identities hold a grant, and the
  publisher is not told. A burst of revisions sends at most one email per API
  per clock hour and no second notice while the first is unread; the unread
  one is rewritten with the latest summary, moved to the top and still marked
  `(breaking changes)` if an earlier revision was. Fan-outs of one API run one
  at a time, and only the newest of those waiting runs. One fan-out queues at
  most `NEXUS_MAX_MASS_EMAIL_RECIPIENTS` emails, and past that sends in-app
  only. The fan-out runs detached from the publish, in batches of 200 audited
  as `api.spec_notify`; it never fails or delays the publish. A graceful stop
  waits at most 10 seconds and skips the batches left; a crash loses them.
  Provider-written text in the email is made inert as a link. Notifications
  now show an icon for their type.
- **Notification preferences.** `GET` and `PATCH /api/users/me/notification-preferences`,
  and a **Notifications** card on the profile page, choose the spec-change
  notice per channel: in-app is on and email off until changed. Changes are
  audited as `user.notification_preferences_update`, and limited to 10 a minute
  per account like `PATCH /api/users/me`.
- Forward migration `005_notification_preferences` adds the
  `user_notification_preferences` table on every backend. It copies no data.
- **OpenID Connect single sign-on** (part of #445). Users sign in with any
  standards-compliant provider — Keycloak, Dex, Entra ID, Okta, Auth0 — through
  the authorization-code flow with PKCE (`S256`), `state` and `nonce`.
  - **ID tokens** are verified against the provider's JWKS with an explicit
    `RS256`/`ES256` allow-list. `iss`, `aud`/`azp`, `exp`, `nbf`, `nonce` and
    `at_hash` are checked with 60 s of clock leeway. `iat` may be neither in
    the future nor older than the 10-minute sign-in window.
  - **Talking to the provider.** Discovery and the key set are fetched over
    HTTPS only, without following redirects, within 5 s and 512 KiB, and cached
    for an hour. Every provider host must resolve to public addresses, unless
    `NEXUS_OIDC_ALLOW_PRIVATE_ADDRESSES=true`. Concurrent fetches share one
    request, and a failed one is not retried for 30 s. A plain-HTTP issuer is
    accepted only on exactly `localhost`, `127.0.0.1` or `::1`, with
    `NEXUS_OIDC_ALLOW_HTTP_LOOPBACK=true`.
  - **Providers** come from `NEXUS_OIDC_PROVIDERS` (read-only in the UI; a
    secret may come from `NEXUS_OIDC_CLIENT_SECRET_<ID>`) or from **Admin →
    Settings → Single sign-on** (`GET`/`PUT /api/admin/sso`, `super_admin` to
    edit). There the client secret is write-only and stored AES-256-GCM
    encrypted like the SMTP password. A saved provider's issuer cannot change
    while it holds links. Removing a provider deletes its links. A saved
    provider shadowed by an environment one is reported
    (`shadowed_provider_ids`). The sign-in page shows one button per enabled
    provider (`GET /api/auth/sso`).
  - **Accounts** are provisioned on first sign-in. Afterwards they are matched
    by the provider, its issuer and `sub`, never by address. An existing
    account is linked automatically only when all of these hold:
    - the provider asserts `email_verified: true`;
    - the portal holds a recorded proof of the address: a redeemed
      verification link, a completed password reset, or a provider-verified
      provisioning or link;
    - the account is not an `admin` or `super_admin`.

    The registration policy in force never counts as proof, which closes
    account pre-hijacking. Administrators, and anyone else, link explicitly
    from **Profile → Linked sign-in** (`POST /api/auth/sso/:provider/link`),
    bound to the session that started it. An explicit link needs the same
    recorded proof of the account's address, whatever the provider asserts,
    and is refused with the new reason `address_unproven` without it;
    accepting one records no proof. Otherwise whoever registered an address
    first could link their own identity and keep it after the rightful holder
    resets the password. The founding `super_admin`, seated with the bootstrap
    token, is exempt. With `require_email_verification` off and no SMTP,
    nothing records a proof, so only the founder can link explicitly:
    configure SMTP and have holders verify or reset, or use provisioning and
    automatic linking. Users see their links at
    `GET /api/users/me/identities`. Administrators list and remove links at
    `/api/users/:id/identities`.

  - **Allowed email domains**: a deployment-wide list, and one per provider for
    linking and provisioning; both apply when both are set, and either
    requires a provider-verified address.
  - **Passwords.** An account created by single sign-on cannot use password
    sign-in or password reset. The lock is kept apart from the link, so
    unlinking the identity or removing the provider does not lift it, and
    nothing clears it. A linked pre-existing account keeps its password unless
    its provider sets `disable_local_password_for_linked`. A `super_admin` is
    exempt from both, so break-glass sign-in always works for one. The
    provider's offboarding and MFA bind an account only under `sso_only`, for a
    provisioned account, or with that flag.
  - **Groups and claims map to roles and organizations.** Mappings can grant
    `client`, `provider` or `admin`, never `super_admin`. An account that is a
    `super_admin` is never changed by claims, and is never refused for claims
    that map to no role. Roles and organizations are re-applied on every
    sign-in and audited as `auth.sso_claims_sync`.
  - **Login policy per deployment**: `local_and_sso` (default), `local_only` or
    `sso_only`.
    - `sso_only` refuses password sign-in and self-registration, but never the
      founding registration with the bootstrap token.
    - `sso_only` can be saved only once the `super_admin` saving it has linked
      their own account to an enabled provider.
    - `NEXUS_SSO_BREAK_GLASS_LOCAL_LOGIN=true` keeps password sign-in open to
      `super_admin` accounts under `sso_only`.
  - **Deprovisioning** (opt-in): a sign-in whose claims map to no role
    disables the account. It queues the same durable gateway revocation an
    administrator's disable does, stripping `nexus-user-<id>` and every
    `nexus-app-<id>` of their ACL groups and credentials.
  - **Audit.** New events `auth.sso_login`, `auth.sso_provision`,
    `auth.sso_link`, `auth.sso_unlink`, `auth.sso_claims_sync` and
    `auth.sso_deprovision`, each committed in the transaction that makes its
    change. `auth.login` records `break_glass: true`. No token, code or secret
    is written to the audit log or the server log.
  - **Migration.** Forward migration `006_user_identities` on all four backends
    adds three tables:
    - `user_identities`, unique on provider, issuer and subject, and on account
      and provider;
    - `user_email_proofs`;
    - `user_password_locks`.

    It only adds tables. Upgraded databases keep every row, and existing
    accounts start with no recorded proof.

  - Setup: [`docs/operations.md` §14](docs/operations.md#14-single-sign-on-openid-connect);
    threat model:
    [`docs/security.md`](docs/security.md#single-sign-on-openid-connect).
- The acceptance suite signs in through a real Dex (closes #445). A new `sso`
  part (`./e2e/run.sh sso`, also run by default and in CI's `acceptance` job)
  starts a sign-in at the packaged portal, submits Dex's login form over HTTP,
  follows Dex back to the callback, and checks the session it opens: PKCE
  `S256` proven end to end by Dex redeeming the code, `state` and a `nonce`
  that round-trips through Dex (a mismatched nonce's refusal stays covered by
  `server/src/sso/oidc.test.ts`), the `provider` role mapped from Dex's
  `groups` claim, the default `client` role without it, and the same account
  on a second sign-in. A callback with a tampered `state` is
  refused with `invalid_state`, opens no session and spends the attempt. Dex
  (`v2.45.1`) is pinned by digest and configured statically in
  `e2e/dex/config.yaml`; its client secret is minted per run into `e2e/.env`.

### Changed

- **Ferrum Edge `v0.9.9` is the supported gateway.** `release/compatibility.env`
  pins
  `ferrumedge/ferrum-edge:v0.9.9@sha256:83bb4de2ea264d5bed18d8f01f94e0e17a29b43aa1458b8984a0e9e1e784ede6`
  (the multi-architecture index) and names `NEXUS_RELEASE_TAG=v0.3.0`; the
  README quickstart, the Compose example, the getting-started walkthrough and
  the `acceptance` job all read it. None of the Admin API resources Nexus
  writes change shape: Nexus signs `admin` tokens, so Edge's new refusal to
  write a masked secret placeholder back never applies to it, and the listen
  paths it publishes need no `allow_path_parameters`. Edge `v0.9.9` changes its
  SQL `V001` baseline and refuses to start on a gateway database `v0.9.8` or
  earlier created; the release notes give the export-and-import upgrade.
- **Plugin settings follow Edge `v0.9.9`'s admission rules.** A
  `correlation_id` or `request_deduplication` header name in the gateway-owned
  `x-consumer-*` namespace (any case, `_` and `-` alike), and an execution
  trigger path prefix with an empty segment (`/a//b`, `/;x/b`) or a dot segment
  carrying a `;` parameter (`/..;x/b`), are refused with
  `400 VALIDATION_FAILED` before any gateway write, in the portal form as well.
  Edge `v0.9.9` refuses them at admission. The mock Edge refuses them too, and
  a non-canonical literal `listen_path` or one containing `;` without
  `allow_path_parameters`, and it accepts the new proxy fields
  `allow_path_parameters` and `websocket_permessage_deflate`.
- **`004_api_spec_changes`, `005_notification_preferences` and
  `006_user_identities` are frozen.** The released-migration manifest records
  them with `release: 'v0.3.0'`, so CI now rejects any edit to them on every
  backend, and the released-baseline upgrade test also starts from a `v0.3.0`
  database. The workspace packages and the `version` fallback of
  `GET /api/health` are `0.3.0`.
- Vendor and pin Ferrum contracts `contracts-edge-0.9.9` (first vendored at
  `contracts-edge-0.9.8` in this release cycle); shared tests check the local
  plugin names and provisioning attribution against the pinned vocabularies.
  `0.9.9` adds the optional `websocket_framing_plugins` list and `mcp_gateway`
  phase changes, which Nexus does not consume; plugin names and the
  provisioning attribution are unchanged.
- **OpenAPI render cost is counted the way the catalog viewer renders**
  (GHSA-r4wm-2vch-9jxm): the 100,000-unit limit charges every schema node,
  primitive or not, each rendered property, item and composition entry, and up
  to 12 enum chips per schema. A schema `$ref` costs two units wherever it
  appears and its target once per document, and path-item parameters cost a row
  under every operation. Components no operation reaches, descriptions,
  required names, examples, extensions and other keywords the viewer does not
  render are no longer counted. **Some documents that were accepted before are
  now refused**, chiefly ones with many primitive schemas, wide `oneOf`, `anyOf`
  or `allOf` lists or long enums, and ones using a `$ref` longer than 2,048
  characters. The limit applies to revisions, revision comparisons and catalog
  reads too, so an already published document over it can no longer be read
  from the catalog until a revision within the limit replaces it.
- **Revision comparisons say when they are incomplete.** The review shown
  before replacing or rolling back a specification
  (`GET /api/apis/:id/revisions/:revisionId/diff`, `POST /api/apis/:id/spec/diff`)
  now reads each parameter's identity once per document and folds parameters
  within a fixed work budget that any pair of accepted documents fits.
  `SpecDiff` gains `complete`; one that ran out lists added and removed
  operations but no changed ones, reports `changed`, and the review says so.
  A stored revision on either side that no longer passes the upload checks is
  no longer compared as an empty document, which read as a complete and
  harmless change: the comparison is `complete: false` and `changed: true`
  and lists the operations each side declares (none, when a stored side
  cannot be read even as data). A publish that fails at the
  gateway now puts such a previous revision back as its stored document
  rather than as an empty one.
- **Parameter names are limited to 1,024 characters, and `in` to 64**
  (GHSA-qw45-p9g8-rprj), counted in UTF-16 code units. A document whose path
  items or operations list a parameter, inline or behind a `$ref`, with a
  longer `name` or `in` is refused with `400 SPEC_INVALID`
  (`details.reason: "parameter_name_too_long"` or `"parameter_in_too_long"`).
  The limits also apply when a stored revision is read back, so **a revision
  published before them past either is no longer served from the catalog**
  until a revision within the limits replaces it, as for the other document
  limits.
- Upgrade Nodemailer to 10.0.13. This also includes the 10.0.11 CommonJS and
  type compatibility fixes, the 10.0.12 fix that settles sends after connection
  errors, and 10.0.13 address-parsing fixes.

### Fixed

- Text now meets WCAG AA contrast (4.5:1) throughout the portal, in both themes
  and with any branding colour. Secondary text, the accent used as text (links,
  "Requestable" and other accent badges, the active navigation item) and the
  success, warning and danger badge text were all below it in the light theme —
  the default accent was under 3:1 on white — and secondary text was below it
  in the dark theme. A new `--accent-text` token is derived from the primary
  branding colour the way `--info` already was: the brand hue, darkened or
  lightened only as far as legibility on every surface and on the accent's own
  tint requires, while fills keep the exact brand colour. The light theme's
  success, warning and danger inks are darker, both themes' secondary grey is
  adjusted, and the dark theme's danger button now uses dark text on its light
  red. `color.test.ts` checks every text token in `globals.css` against every
  surface and tint.
- An administrator managing another provider's API is shown under
  Administration › All APIs — in the header's location bar, the sidebar and the
  page's breadcrumb — instead of Publishing › My APIs.

### Security

- Basic Auth scan failures now remain visible in administrator health details,
  and revocation checks ownership under the consumer lock, including retiring
  rows swept when a plain revoke clears the last active credential.
- Cookie cache protection applies to cookies set through Fastify's reply API;
  raw response headers and hijacked replies must not set cookies.
- GHSA-r4wm-2vch-9jxm: OpenAPI rendering accounts for primitive schema values during
  publication checks and charges the page budget before rendering their
  placeholders or schema wrappers. Exhausted schema branches stop before
  walking the remaining siblings. The publication check walks each schema
  object once and resolves each `$ref` string once, and refuses a `$ref` longer
  than 2,048 characters, which the viewer now shows as unresolved.
- GHSA-qw45-p9g8-rprj: a provider could make the specification review
  comparison, and the catalog's documentation viewer, spend CPU in proportion
  to a parameter name's length at every place the parameter was listed: one
  very long header name, referenced from every operation, could block the
  server's event loop for a long time on one review request in v0.2.0. Each
  parameter's identity is now read once per document and long names are keyed
  by digest, the review comparison works within a fixed budget and says when
  it ran out (`SpecDiff.complete`), and parameter names are limited to 1,024
  characters and `in` to 64, at upload and when stored revisions are read
  back.

- Nodemailer 10.0.12 hardens SMTP message-body line endings by converting bare
  carriage returns to CRLF, and makes `requireTLS` fail instead of silently
  downgrading the connection.

- **Responses that set session cookies are never cacheable**
  (GHSA-pr4m-gv4h-3x72). `GET /api/branding` is served with
  `Cache-Control: public` so it can be cached in front of the server, but a
  request carrying an ageing session also slid that session there and
  re-issued both session cookies on the same public response, `304`s included.
  The branding route no longer slides sessions (the next request to any other
  API route does), and every response that sets or clears a cookie — on
  success, `304` and error paths alike — is now forced to
  `Cache-Control: private, no-store` with `Vary: Cookie`, overriding whatever
  directive its route set. Sign-in and other cookie-setting responses change
  from `no-store` to `private, no-store`.
- **Revoking an HTTP Basic (`basicauth`) credential removes that credential's
  password** (GHSA-5526-6x2h-9hjw). Edge never lists `basicauth` entries, so
  the portal locates one only by the position its own rows give it. An append
  the gateway accepted but the portal could not record, or a delete whose
  outcome was never confirmed, shifted those positions, and a later revoke
  could delete a different password and report the requested one revoked while
  it kept working. The portal now records every `basicauth` append before
  making it, and while any `basicauth` change on an identity is unconfirmed it
  refuses to issue, rotate or revoke a single one (`409 CONFLICT`) instead of
  guessing. The owner can then revoke all of the identity's HTTP Basic
  credentials at once, which the credentials page offers as a second
  confirmation, or an administrator can reconcile the consumer. On upgrade,
  Nexus also holds appends that earlier releases recorded as not taken back.
  This does not cover a Nexus database restored on its own: reconcile
  `basicauth` for every consumer afterwards. See `docs/operations.md` §12.
- Queued mail carrying a single-use link is no longer readable from the
  database (GHSA-cx8j-q289-8w35). Verification, re-sent verification and
  password-reset messages are sealed with AES-256-GCM before they reach
  `email_outbox`, under a key derived from `NEXUS_SECRET_KEY` (HKDF info
  `nexus-outbox-v1`) and bound to the row id and recipient. Only the outbox
  worker opens them, immediately before delivery; an envelope that was altered,
  copied onto another row or sealed under a previous key is failed with
  `last_error` `sealed-unreadable: …` and never sent or retried. Rows queued by
  an earlier version are sealed in place by the worker, in every status, a
  bounded batch per tick. Downgrading before failing queued sealed rows can
  make an older instance email ciphertext and burn the link; a mixed-version
  deployment can leave plaintext rows until the next restart's sweep. Other
  mail is stored as before.
- hCaptcha verification on login and registration is bound to the portal's
  configured site key (GHSA-8wv5-62xv-93cg). The site key is now sent as
  `sitekey` on every runtime verification, not only during the activation
  self-test, so a token solved on another site of the same hCaptcha account is
  refused. Turnstile and reCAPTCHA requests are unchanged.

## [0.2.0] - 2026-09-27

Paired with Ferrum Edge `v0.9.8`. Upgrades a `v0.1.0` database in place with
the forward migrations `002_api_gateway_plugins` and
`003_messages_thread_latest`. See [`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.2.0/docs/release-notes.md)
for the supported combination and the upgrade steps.

### Added

- The verbatim quickstart gate (#287), closing out the `v0.1.0` release
  criteria of #286 and #287. `.github/workflows/quickstart-gate.yml` checks out
  a release in a clean hosted runner — on every `v*` tag push, on demand with a
  `ref` that defaults to the latest published release, and on pull requests
  that touch the install surface — runs the README's marked full-stack block
  exactly as written, waits a bounded time for healthy services, and follows
  the getting-started walkthrough to a `200` through the gateway on `:8000`
  with an issued key, a `401` without it and a `403` after revocation, then
  tears the stack down. The `quickstart-config` job now also fails when the
  README's markers are missing or duplicated, or when the Compose example,
  `docs/operations.md` or `docs/release-notes.md` stop repeating the block
  verbatim. The getting-started walkthrough says how to follow it on the
  Compose stack, whose portal logs a generated bootstrap token and publishes
  only public upstreams, and the release notes' release step requires the
  gate's green run.

### Changed

- **Ferrum Edge `v0.9.8` is the supported gateway.** `release/compatibility.env`
  pins
  `ferrumedge/ferrum-edge:v0.9.8@sha256:e5b204f9448d4ec210a57dbd2badece5f4359d5d544522fa48dcdfeef033b385`
  (the multi-architecture index) and names `NEXUS_RELEASE_TAG=v0.2.0`; the
  README quickstart, the Compose example, the getting-started walkthrough and
  the `acceptance` job all read it. Edge `v0.9.8` changes its data plane, mesh
  and Workload API but none of the Admin API resources Nexus writes, and its
  database baseline is the one `v0.9.7` created, so an Edge data volume from a
  `v0.1.0` stack is kept as it is.
- **`002_api_gateway_plugins` and `003_messages_thread_latest` are frozen.**
  The released-migration manifest records both with `release: 'v0.2.0'`, so CI
  now rejects any edit to them on every backend. The released-baseline upgrade
  test now starts once from each release in the manifest, so the upgrade from
  a `v0.1.0` database stays covered. The workspace packages and the `version`
  fallback of `GET /api/health` are `0.2.0`.
- A polish pass over the web portal: audit labels spell acronyms ("API
  publish", not "Api publish"); API visibility, access mode and credential
  type show labels instead of raw values (`public`, `keyauth`); the
  Notifications page is named in the header; a message thread counts its
  messages only while older ones are unloaded; the dashboard's stat cards
  leave no empty slot and pair up on a phone; the admin Users page has one
  aligned filter row and one role control per account, the badge alone (with
  the reason) where the server would refuse a change; and the publish form's
  OpenAPI enforcement select runs full width.

### Fixed

- The API viewer no longer refuses a document the catalog serves (#425). The
  catalog's YAML rendering wrote one shared `servers` array once, anchored,
  and aliased it at every path item and operation that declared servers, so a
  document with more than about 100 of them was past the alias limit of 100
  that the viewer (and the server's own parse) applies. Served YAML carries no
  anchors or aliases unless written out in full it would exceed
  `MAX_SPEC_EXPANDED_BYTES` (then it is served aliased, as before), so every
  document accepted before is still accepted.
  The viewer also refused catalog documents over the 2 MiB upload limit
  although the catalog serves renderings up to `MAX_SPEC_EXPANDED_BYTES`
  (4 MiB); it now accepts those, and reads YAML with the server's options
  (core schema, no merge keys, no tag resolution). The publish forms are
  unchanged: they refuse documents over 2 MiB before parsing them, and YAML
  whose alias limit of 100 (the anchor counting as one use) is exceeded.

- OpenAPI documents are bounded by what they expand to, not only by their
  upload size (#421). The UTF-8 size of a document's keys and scalars once
  YAML aliases are resolved, plus estimated per-item indentation, and the size
  of the document as the catalog serves it, may not exceed
  `MAX_SPEC_EXPANDED_BYTES` (4 MiB, twice
  `MAX_SPEC_BYTES`); publishing, revising, rolling back or diffing past it
  answers `400 SPEC_INVALID` with `details.reason = "expanded_too_large"`, so
  minified JSON that pretty-prints past the limit is refused at upload rather
  than accepted and then not served. YAML is now read with the YAML 1.2 core
  schema even when it declares `%YAML 1.1`: `<<` merge keys are ordinary keys,
  and `!!omap`, `!!set`, `!!binary` and `!!timestamp` tags are ignored, so the
  node reads as the plain mapping, sequence or string it is written as. A
  mapping or sequence used as a mapping key answers
  `details.reason = "non_scalar_key"`, and a parsed value that is not a plain
  object, array or scalar `details.reason = "unsupported_node"`. The catalog
  reads YAML with the same schema for stored revisions: `yes`, `no`, `on` and
  `off` stay strings, and `0777` reads as decimal 777. Stored revisions are
  re-read with those rules. The catalog refuses to cache or serve a rendering
  larger than the limit, so a revision accepted before this change fails closed
  instead of being written out in full.
- A revocation rollback no longer re-activates a grant whose account was
  disabled meanwhile (#420). When the gateway refuses a targeted revocation's
  ACL removal, the rollback re-reads the grantee under the account's lifecycle
  key and in the transaction that would restore the grant, and leaves the grant
  `revoked` unless the account is still `active` and — read from the gateway
  under the consumer's key — the grant's ACL group is still on the consumer, so
  neither a later re-enable nor a disable and re-enable that landed in between
  brings the access back; `access.revoke_rollback` then records
  `grant_restored: false` with a `restore_skipped_reason`. The rollback also
  undoes only its own claim, waits out a key an instance crashed holding rather
  than giving up after one wait, and its retry after a failed combined write is
  a transaction of its own, fenced by the revocation's lease unless the fence is
  what refused it.
- The Applications page lists only the caller's own applications. For an
  administrator it listed every account's applications under "Your
  applications", with Disable and Delete offered on other people's
  integrations.
- Opening a thread or replying no longer answers `500` for a message that was
  already stored and audited when working out who to notify fails (#393).
  Recipient discovery — the other seat of a direct thread, the owner of a
  platform thread, or the admins behind one — and the re-read that decorates a
  new thread for the response now sit inside the same best-effort boundary as
  the in-app notification and the queued email: the failure is logged and the
  send answers `201` with the durable message, so the sender's retry no longer
  stores a second copy. Message and audit failures stay fatal and atomic.
- Cross-instance leases are fenced (#384). Every acquisition of an
  `edge_leases` lock now writes a fresh owner token, and every database
  transaction opened while the lock is held verifies that token — and, on
  PostgreSQL, MySQL and MongoDB, locks the lease row — just before it commits.
  An instance that stalled past the 60-second lease TTL while another took the
  key over now fails with `409 CONFLICT` and rolls back instead of committing
  over the new holder's work; before, an API deletion resumed that way could
  drop the API's rows after another instance had built a test consumer for it.
  The lease-guarded writes that were not yet transactional now are: a sign-in's
  password re-check and its session, a password change's replacement session, a
  gateway identity's owner check, registration, consumer binding and removal
  (including the compensation of an abandoned test-consumer creation, which no
  longer removes a registration a newer attempt has claimed), a consumer
  mapping recorded after provisioning or removed by an account teardown, the
  credential rows revoked by a consumer teardown, a gateway restore's repair flag, and a god-mode broadcast's
  daily count and the audit row it charges. A refused sign-in is told to sign
  in again, and a password change whose new password had already committed is
  told so and to sign in with it, rather than to retry. No schema change: the
  token is stored in the existing `owner` column. Ferrum Edge still cannot reject a stale
  holder's gateway write, so the single gateway-writing instance guidance is
  unchanged (`docs/security.md`, "Cross-instance locks are fenced at commit").
- The publish-time render ceiling now charges every response entry, including
  one that declares no `content` or names an already-charged `$ref`, and
  `too_much_to_render` details report the new `responses` count alongside
  `schema_nodes`, `parameters` and `media_types` (#390). Previously a
  `responses` map of empty entries cost nothing, so one repeated by YAML aliases
  across many operations could keep the upload check busy for about a second
  without reaching the ceiling; the count now stops at the ceiling instead.
- A message reply draft now belongs to its conversation (#391). Opening another
  conversation shows that conversation's own draft instead of carrying the text
  across, and a reply that finishes sending clears the composer only if it
  still holds the text that was sent, so edits made while the reply was in
  flight — or a draft in another conversation — are kept. A failed send keeps
  the draft.
- Retired APIs in the catalog are labeled as retired and no longer show a new
  access-request form. Existing identity grants remain visible, and pending
  requests can still be withdrawn (#376).
- The catalog's **Call this API** panel now follows the selected identity
  (#374). On an API that needs approval it appears only for an identity that
  holds an active grant, and its example, Consumer and JWT `sub` use that
  identity's consumer — `nexus-app-<id>` for an application — instead of always
  the account's, which could be unapproved. The access card's badge reflects the
  selected identity rather than the account-wide state, and an API without
  approval lets the caller choose which identity the example calls as.
- The catalog's copyable HTTP Basic example now authenticates (#375): it uses
  `curl --user 'nexus-user-<id>:<your password>'`, which curl encodes into the
  `Authorization: Basic` header, instead of a literal `base64(...)` header, and
  the shown and copied text are the same shell-quoted command.
- Approval, application deletion and API deletion now refresh dependent grant,
  credential, request, catalog and application count caches (#379).
- **API settings change only the gateway plugin configs the portal created,
  and a plugin-config write whose acknowledgement is lost is compensated.**
  - `PATCH /api/apis/:id` used to find the API's `rate_limiting`, `cors`,
    `access_control` and auth configs by plugin name, so a provider's quota,
    CORS, `requestable` or `auth_plugin` change could rewrite or delete a
    config of the same name that a gateway operator had attached to the proxy.
    Nexus now records the Edge config id of every first-class config it
    creates (forward migration `002_api_gateway_plugins`, new store repository
    `apiGatewayPlugins`) and acts on those ids alone; an operator's config is
    left exactly as it is, and the portal creates its own beside it when it
    owns none. Every role is recorded, with a `NULL` config id where the
    portal owns no config, so the record is complete from the first change.
    An API published before the upgrade has its configs recognised role by
    role, by the values the portal wrote rather than by name — an auth config
    only while it is exactly the empty config the portal writes. A change to a
    setting whose proxy carries two such candidates, or to `auth_plugin`,
    `requestable` or `cors` when the proxy's only auth, `access_control` or
    `cors` configs no longer match the API's settings, is refused with
    `409 CONFLICT` naming the plugin — for an auth swap, because the outgoing
    config left attached would keep accepting the credentials the portal tells
    grantees to replace. A hand-edited limiter is left to the operator, the
    portal's own is created beside it, and the `api.update` row names it under
    `unowned_same_name_configs`, as it does the same-name configs of a role the
    API does not use. `002_api_gateway_plugins` is listed in the
    released-migration manifest as pending (`release: null`), so CI checks its
    artifacts until the release that ships it freezes them.
  - A `PUT /plugins/config/{id}` Edge applied but never acknowledged used to
    leave the change live — a palette security plugin disabled or an
    allow-list replaced, a first-class quota raised — while the request failed
    and the portal kept showing the old setting. The compensating write, which
    restores the whole live resource including `enabled` and `trigger`, is now
    registered before the `PUT`; new configs are created under an id minted
    before the `POST`, so an unacknowledged create is withdrawn too; and a
    removed config that has to be put back is recreated under its own id.
  - A palette `set` or `remove` that reached the gateway and then failed now
    writes an `api.plugin_rollback` audit row recording whether the gateway was
    restored (`restored`), and when it was not, the step errors and the config
    to inspect. `docs/security.md` now states that compensation is held in
    memory: a process that dies between Edge applying a change and the undo
    running leaves no record, and recovery is operational.
- **OpenAPI documentation follows parameter inheritance and reusable
  components (#377, #378).**
  - An operation parameter now replaces the path-level parameter with the
    same `name` and `in` instead of rendering beside it, so an override no
    longer shows two contradictory rows; parameters that share only a name
    across locations stay distinct. The revision comparison applies the same
    rule, shared from `@ferrum-nexus/shared`, and compares parameters in a
    canonical order, so removing an overridden path-level definition, moving
    one between levels or reordering them no longer reports a `parameters`
    change. A parameter whose reference cannot be followed is never merged
    away.
  - Parameters, request bodies and responses written as local `$ref`s to
    `components` now render the object they name — a required header shows as
    required, and a referenced body or response shows its description and
    schema. Chains are followed up to a fixed hop limit with a cycle guard,
    JSON-pointer escapes and percent-encoding are honoured, and only a
    document's own members are followed. External, dangling, circular or
    overlong references render as an explicit unresolved marker instead of an
    empty or optional row, and any reference the viewer displays is cut to 200
    characters. From OpenAPI 3.1 on, a `description` or `summary`
    next to a `$ref` overrides the referenced one, as the specification allows.
  - References are followed through one memoised resolver per document, in
    the viewer, the revision comparison and publish-time validation alike: each
    distinct `$ref` is walked once however many parameters use it, JSON
    pointers longer than the nesting limit are refused, and a 3.1 sibling
    override no longer copies the referenced object. The publish-time render
    ceiling now charges a `$ref`'d parameter, request body or response for the
    object it names, each distinct object once however many places reference
    it, so a document is newly refused with `too_much_to_render` only when the
    components its operations reference, counted once each, take it past the
    ceiling. The count enumerates each object once and stops at the first
    charge past the ceiling. An empty `parameters` list and a missing one no
    longer read as a change.
- **Application deletion is atomic, race-free and quota-preserving (#363,
  #364, #365).**
  - The rolling access-request budget
    (`NEXUS_MAX_ACCESS_REQUESTS_PER_USER_PER_DAY`) counts the requester's
    `access.request` audit rows instead of `access_requests` rows, and that
    audit row is now written in the request's own transaction. Deleting an
    application cascades its requests away, so create application → request →
    delete → repeat used to hand the account its allowance back every time
    (#363). A deleted application's requests, like cancelled ones, now stay
    charged until they leave the 24-hour window, and a creation that rolls back
    charges nothing. `AccessRequestRepo.countByUserSince` is removed.
  - On MongoDB, deleting an application runs its per-collection cascade
    (grants, access requests, credentials, consumer mapping, then the
    application) in one session transaction, joining the caller's when there
    is one; it used to be five loose writes, so a failure part-way left some
    collections emptied and the application standing (#364).
    `ApplicationsService.remove` counts and deletes in one transaction on every
    backend, so the `revoked_grants` / `revoked_credentials` it reports are
    exactly what went, and a retry after the gateway consumer was already
    removed finishes the rows without recreating anything on the gateway.
  - Filing an access request for an application holds the identity's
    provisioning name key — the one its deletion holds — re-reads the
    application (exists, owned, `active`) inside it, and keeps it until the
    request has committed and the provider has been notified. A delete that
    finished after the route resolved the application used to leave MongoDB
    holding a pending request for an application that no longer existed, and
    the SQL backends failing a foreign key (#365); that request now gets
    `404 NOT_FOUND` with no charge, no `access.request` row and no provider
    notice, and a request that won the key is removed by the delete that
    follows it.
- The local acceptance runner now rebuilds Nexus from the current checkout on
  every default run, follows the checked-in Ferrum Edge digest even when a
  generated `e2e/.env` is present, and logs the image IDs and Edge repository
  digest used. Explicit `NEXUS_IMAGE` and `FERRUM_EDGE_IMAGE` overrides remain
  available, and unsupported suite names or extra arguments fail before
  environment or Docker side effects. Mocked shell regressions cover these
  paths (#366, #367).
- Application create/update and private-API viewer authorize/revoke now write
  their audit rows in the same store transaction as the change they describe
  (#362). Previously the row was committed first and the audit written after,
  so a failed audit insert left an unaudited application (counted against the
  owner's quota and blocking a same-name retry), an unaudited rename or disable,
  a viewer who could read the private documentation with no authorization row,
  or a withdrawn authorization with no revocation row — all behind a `500`.
  Application creation keeps its owner quota lease outside the transaction and
  both the insert and its audit inside it; the viewer notification is still sent
  only after the authorization commits. Covered on every adapter by the new
  application and viewer audit store contract.
- A test-consumer creation (`POST /api/apis/:id/test-consumer`) racing the
  deletion of its API can no longer leave a gateway consumer and
  `gateway_identities` registration behind for an API that no longer exists
  (#373). The creation read the API before taking the identity's name lock and
  never re-read it, and the deletion released that lock between its identity
  teardown and its row delete, so a creation that had loaded the API a moment
  earlier answered `201` over an orphan. The creation now re-reads and
  re-authorises the API inside the lock, and the deletion drops the API's rows
  before releasing it: a creation either completes first and is swept by the
  deletion, or answers `404 NOT_FOUND` having created nothing. Deterministic
  race tests cover both orderings and the gap between teardown and row delete.
  A creation whose API had its `auth_plugin` swapped while the credential was
  being issued now revokes that credential and answers `409 CONFLICT` for the
  client to retry, instead of returning a key of the old flavour. A deletion
  whose row delete fails after the teardown logs what the teardown collected
  and keeps the identity's registration, so the retried `DELETE` still records
  the collected `test_consumer_id` in its `api.delete` audit row; and two
  concurrent deletions of one API can no longer both answer `200` and both
  write `api.delete` — the one that finds the row already gone answers `404`.
- Account role changes, enables, disables and administrative account edits
  (ordinary and god-mode), gateway-revocation retries, and application and API
  deletions now write their audit rows in the same store transaction as the
  change they describe. Previously the change committed first, so a failed audit
  insert left it applied with no record behind a `500`, and repeating the
  request then found nothing left to change and recorded nothing either. A
  disable's sessions now end, and its gateway revocation is queued, in that
  transaction too. Deletions, whose gateway work cannot be rolled back, commit a
  new `application.delete_start` / `api.delete_start` row before the first
  gateway call and their `application.delete` / `api.delete` row with the local
  delete (`god.delete_api` joins the latter), so a failed completion leaves the
  portal rows in place for the retry. What runs after a committed disable is
  recorded as its outcome: `user.gateway_teardown_complete` (now also written,
  with `details.inline: true`, when the admin request's own immediate attempt
  lands) and the new `god.disable_user_complete`, which carries the grant sweep
  and any `failed_steps` that `user.disable` and `god.disable_user` used to. The
  transition rows now read `gateway_teardown: "queued"`. The actions are listed
  in `TRANSACTIONAL_AUDIT_ACTIONS`; a source scan fails the build when one is
  recorded outside its transaction, and a new store contract fails each audit
  insert on every adapter and asserts that nothing committed.
- Access approvals, denials, cancellations and revocations (ordinary,
  god-mode and the god-mode grant sweep), credential issues, rotations,
  revocations and reconciles, publishes, API edits and retirements, palette
  plugin changes, test-consumer creations, gateway consumer repairs and
  organization changes now also write their audit rows in the transaction that
  makes the change (#389). A failed insert no longer leaves the change applied
  and unaudited behind a `500`; where the gateway was written first it is
  compensated like any failed row write — an approval's ACL group comes back
  off, an issued key or a new API's proxy is withdrawn, a plugin change is
  undone, a test consumer is taken back down. Gateway work that cannot be undone,
  or only best-effort, commits a new intent row first: `api.plugin_remove_start`
  before a palette plugin's config is deleted, and `credential.revoke_start`
  with a credential's move to `retiring`; a failed completion leaves the row
  for the repeat, which records it; a rotation at the per-type cap, which deletes
  the old key before appending its replacement, commits a
  `credential.revoke_start` row with `operation: "rotate"` the same way, and a
  rollback of its replacement names the retired key. A revocation the gateway
  refused still puts the grant back when its `access.revoke_rollback` row cannot
  be written (or the lease fence refuses the combined write), recording the row
  best-effort afterwards, and a consumer repair that cannot commit deletes the
  consumer it recreated, so a repeat repairs it rather than finding it present.
  The god-mode sweep's `access.revoke` rows now commit with each grant's claim,
  so a gateway refusal is reported in
  `god.disable_user_complete`'s `failed_grants` rather than on the row, and the
  `audit` failure stage is gone. A repeated application, API or plugin removal
  that finds the gateway side already collected copies what the earlier
  attempt's start row recorded — `consumer_id`, `test_consumer_*`,
  `plugin_config_id` — and adds `resumed: true`. A god-mode disable whose inline
  `user.gateway_teardown_complete` row cannot be written now still writes
  `god.disable_user_complete`, naming `record_gateway_teardown` in
  `failed_steps`. Every audit action is now classified as `transactional`,
  `intent` or `post_commit` (with its reason) in `AUDIT_COMMIT_CLASSES`, and the
  source scan is deny-by-default: an unclassified action does not compile, and
  it also fails a record that is not directly awaited, is `.catch`ed or sits in
  a swallowing `try` (including a `catch` that can return before it rethrows),
  a transactional record in a callback that writes nothing else, aliased
  imports of the audit module, and a transaction hook bound, passed or
  destructured under another name.
- The specification editor enforces the 2 MiB document limit before reading or
  parsing (#403). A selected file larger than the limit is refused from its
  size without being read, keeping the current draft and saying why; text over
  the limit, counted in UTF-8 bytes as the server counts it, is no longer
  parsed; and the publish and revision-review preflight now refuses such a
  document instead of calling it valid and sending it to a server that will
  reject it. The server's byte check stays the authority.
- A specification upload that finishes late no longer overwrites newer work in
  the editor (#401). A read is applied only while it is still the latest
  selection and the draft has not changed since it started, so typing, choosing
  another file, the page replacing the draft or the editor closing all drop an
  earlier pending read. Choosing the same file again still reloads it.
- Spec updates, spec rollbacks and gateway restores now write their
  `api.spec_update`, `api.spec_rollback` and `api.gateway_restore` rows in the
  transaction that makes the change (#400). A failed insert rolls the revision
  or the proxy adoption back and the gateway change is compensated, instead of
  leaving a live deployment unaudited. Because that compensation is
  best-effort, a revision that rewrites a live proxy first commits a new
  `api.spec_revision_start` intent row under the proxy lease, and a restore a
  new `api.gateway_restore_start` row (naming the proxy id it is about to
  create) under its restore key, before the first gateway write; a failure to
  record either stops the operation before the gateway is touched. A revision
  that fails after its start row records a new `api.spec_revision_failed` row
  saying whether the gateway was put back (`restored`); a restore keeps
  recording `api.gateway_restore_failed`. All three completion actions are now
  classified `transactional` and the two start rows `intent`.
- An `auth_plugin` change that leaves an enabled config of the outgoing plugin
  associated with the proxy — an operator's, which the portal never deletes, on
  a recorded API or beside the portal's recognised config on an unrecorded one —
  no longer reports the outgoing credentials as invalidated (#397). The
  `api.update` row records `existing_credentials_invalidated: false` and lists
  the configs under `outgoing_auth_configs_remaining` (also on
  `api.auth_plugin_changed` and in the `PATCH /api/apis/:id` response), and
  grantees are told a gateway configuration outside the portal still accepts
  their existing credentials instead of being told they stopped working. The
  `409 ACCESS_DISRUPTION_CONFIRMATION_REQUIRED` refusal carries the same list in
  its `details` and no longer claims the grantees would be locked out; a
  disabled or unassociated config is not counted. A non-matching config beside a
  recognised candidate is now also named under `unowned_same_name_configs` when
  the role is first recorded.
- A gateway consumer repair whose relink the lease fence refused no longer
  leaves the consumer it recreated reading as `present` over credential rows
  that are still `active`: it keeps that consumer, logs the refusal, takes the
  keys again and completes the repair — revoking only the rows that were live
  before the recreation and writing `gateway.consumer_repair` with
  `resumed: true` — and a second refusal gets its own log line naming the rows
  to reconcile (`docs/operations.md` §13). A revocation or at-cap rotation whose
  gateway delete provably never applied now completes its
  `credential.revoke_start` with a new `credential.revoke_rollback` row,
  committed with the row's move back to `active`, and `docs/security.md` no
  longer describes that case as a start with no completion; a withdrawal the
  lease fence refuses leaves the row `retiring` rather than moving it back
  outside the fence, and any other retry moves it only while it is still
  `retiring`, so a key another instance revoked meanwhile stays revoked. A
  revocation rollback whose transaction committed but lost its acknowledgement
  is recognised by its pre-minted row id and no longer restores the grant or
  writes `access.revoke_rollback` a second time. A crash between a refused
  repair pass and its retry is documented as leaving the same state (#402).
- Conversation list previews now fetch the newest message for the whole page in
  one adapter query, preserving the `(created_at, id)` ordering and empty-thread
  previews. A 200-thread page used to issue 200 separate message lookups (#394).
  The batched query does one indexed newest-message lookup per thread, so it no
  longer reads and sorts every message of every thread on the page.
- On MongoDB, the newest-message lookup behind conversation list previews is
  now a single index seek per thread instead of a fetch and sort of the
  thread's whole history (#422). The new forward migration
  `003_messages_thread_latest` replaces the messages index
  `(thread_id, created_at)` with `ix_messages_thread_latest`, which also covers
  the id tie-break (`{thread_id: 1, created_at: -1, _id: -1}` on MongoDB,
  `(thread_id, created_at, id)` on SQLite and PostgreSQL; MySQL's InnoDB index
  already carries the primary key, so its step changes nothing). The MongoDB
  `$lookup` keeps its `let`/`$expr` form, so every supported server version
  still runs it; MongoDB 5.0 and later serve its `$eq` from the new index.
- A consumer repair that resumes after its lease lapsed no longer writes a
  second `gateway.consumer_repair` row when the account's repair rows for that
  consumer already list every stale credential row it would have revoked:
  another instance completed the same repair, and the resumed pass reports the
  consumer `present` instead. Any other resumed repair, including one with no
  stale rows, is still recorded (#408).
- Withdrawing a credential retirement whose gateway delete provably never
  applied now moves the row back to `active` only while it is still `retiring`,
  through a new conditional `CredentialRepo.updateIfStatus` on every store
  adapter, so a revocation that lands in between is no longer overwritten. A
  withdrawal whose transaction fails for a reason other than the lease fence is
  retried as one transaction that writes the move and its
  `credential.revoke_rollback` row together, falling back to the move alone only
  if that fails too (#409).
- The mass-email composer now escapes the plain-text fallback before adding
  paragraph and line-break markup, preserving literal placeholders and entities
  in the HTML version while leaving the plain-text alternative and supplied
  HTML unchanged (#410).
- `docs/security.md` now names every case where a `credential.revoke_start` has
  no completion after a withdrawal: its retry and move-alone fallback both
  failed (the row stays `retiring`), the fallback's best-effort
  `credential.revoke_rollback` row was lost (the row is `active`), or a move
  applied without its audit row on MongoDB without transactions. A withdrawal
  the lease fence refuses is documented as ending with the row still
  `retiring`, and a test now shows the fence alone keeps such a row there
  (#413).
- The API viewer caps displayed text per occurrence, since its render budget
  counts nodes rather than characters and one component's text repeats
  wherever it is referenced (#417). Parameter, request-body, response,
  operation and schema descriptions show at most 1,000 characters, and
  operation summaries, schema property names, types and enum values at most
  200; a cut never splits a surrogate pair, ends in `…`, and carries a hover
  hint to download the specification for the rest. Displayed `$ref`s use the
  same surrogate-safe cut.

## [0.1.0] - 2026-09-25

The first supported release, paired with Ferrum Edge `v0.9.7`. See
[`docs/release-notes.md`](https://github.com/ferrum-edge/ferrum-nexus/blob/v0.1.0/docs/release-notes.md)
for the supported combination, installation and known limitations.

### Added

- A released-schema boundary with upgrade and restore guarantees (#286).
  `server/src/db/released-migrations.ts` lists each released migration with a
  SHA-256 checksum per backend (the MongoDB step through a committed index
  snapshot), and `released-migrations.test.ts` fails CI when a released
  migration is edited, renamed, deleted or preceded by a new one, or when the
  backends disagree on migration ids. `001_initial` is the baseline this
  release freezes. A baseline-shaped fixture (accounts, API ids and slugs,
  provider ownership, specification history, grants, credential metadata,
  gateway mappings, plain and encrypted settings) is upgraded to the
  current schema and re-migrated as a no-op on SQLite in every run and on
  PostgreSQL, MySQL and MongoDB in `store-contracts`. `docs/operations.md`
  separates the development reset from the production upgrade procedure and
  gains a backup-and-restore runbook for the Nexus/Edge pair, and the acceptance
  suite now backs up, destroys and restores the packaged portal's PostgreSQL
  database together with the real gateway's, then proves an approved client's
  pre-backup credential is still served and a revoked client is still refused.
  The MongoDB adapter exports `BASELINE_INDEXES`, `MONGO_MIGRATIONS` and
  `runMongoMigrations`, and the SQLite and PostgreSQL migration drivers are
  exported for the upgrade tests.
- Branding presets, so a portal can be re-skinned from **Administration →
  Settings → Branding** without touching CSS. `PUT /api/admin/settings`
  `branding` and `GET /api/branding` gain `radius` (`none`|`sm`|`md`|`lg`),
  `font_preset` (`system`|`inter`|`manrope` — the two named faces are bundled
  and self-hosted, loaded only when selected), `sidebar_style`
  (`surface`|`contrast`), `login_layout` (`split`|`centered`), `footer_text`
  (≤ 200) and `footer_links` (≤ 5 `{ label, url }`, `http(s)` only; anything
  else is `400`, and a malformed stored link is dropped on read). The branding
  tab groups Identity / Appearance / Footer, previews both themes live from the
  unsaved values (colours, corners, typeface, rail), and replaces the native
  file input with a styled logo upload. `DEFAULT_BRANDING` now matches the
  stylesheet's ember identity (`#f97316` / `#38bdf8`) instead of the indigo
  pair the SPA never used.
- CAPTCHA lockout recovery (#252). Enabling CAPTCHA — or changing its
  `provider`, `site_key` or `secret_key` while it is on — now requires a
  `captcha_token` that the **new** configuration verifies with the vendor, and
  the whole patch is refused with `400 CAPTCHA_SELF_TEST_FAILED` (a new error
  code) without storing anything if it cannot be proven. The admin settings page
  renders the widget from the pending values to mint that token. For a portal
  already stuck, `NEXUS_CAPTCHA_ENFORCEMENT=disabled` (accepted values
  `enforced` — the default — and `disabled`) makes register and login skip
  verification and hides the widget without touching a stored setting; it logs a
  startup banner, is reported as `captcha.enforcement` on
  `GET /api/admin/settings`, marks the sessions it admits with
  `captcha_bypassed: true` in the audit log, and cannot be set through the API.
  Two supporting rules come with the self-test: `provider` cannot move while
  CAPTCHA is enabled unless the same patch carries `secret_key` (a vendor secret
  is never posted to another vendor), and a `captcha` patch is refused with
  `409 CONFLICT` when the stored rows moved while the vendor was being asked,
  rather than committing a merge nothing proved.
- Gateway resource attribution via `labels.provisioned-by: ferrum-nexus`, including API-spec-generated resources (requires Ferrum Edge resource-label support).
- Test coverage collection: `npm run test:coverage` runs the server suite
  under `node --experimental-test-coverage` and then the web suite under
  `vitest run --coverage` (`@vitest/coverage-v8`, text + lcov reporters). CI
  runs it in a non-blocking `coverage` job that uploads the text summary and
  `web/coverage/lcov.info` as an artifact; no required check changes.
- `NEXUS_WEB_PORT` (alias `VITE_DEV_PORT`) and `NEXUS_API_PROXY_TARGET` for
  `npm run dev`, so a second Nexus (or Foundry) stack can pick free ports
  without editing `web/vite.config.ts`. Defaults stay 5173 and
  `http://127.0.0.1:8787`; the `/api` proxy follows `NEXUS_PORT` when the
  explicit target is unset.
- Ground-up rewrite of the portal: Fastify BFF (`server/`), React SPA
  (`web/`), shared types (`shared/`).
- Portal accounts with sessions, CSRF protection, and role-based access
  control (`client`, `provider`, `admin`, `super_admin`); first registered
  user becomes `super_admin`.
- API catalog with rendered OpenAPI documentation and access requests with
  justification, approval / denial / revocation workflow.
- OpenAPI-driven API publishing that creates Ferrum Edge proxies, with
  per-API access control via consumer ACL groups.
- Show-once gateway credential issuance and rotation (one Ferrum consumer
  per user per namespace).
- Messaging between clients and providers, in-app notifications, and
  transactional email via a retrying outbox worker.
- Admin console: branding, CAPTCHA, email senders/templates, mass email,
  user/provider/API/grant management, historical audit log, and god mode.
- Database adapters for SQLite (default), PostgreSQL, MySQL, and MongoDB
  over one logical schema (string UUIDs, ISO-8601 timestamps).
- Docker image and example compose stack; CI workflow (typecheck, tests,
  build).
- Agent-dispatch skills under `.claude/skills/` (`.agents/skills` is a
  symlink to the same tree) for delegating work to external CLI coding
  agents on isolated git worktrees.
- **Self-service password reset** (`POST /api/auth/forgot-password`,
  `POST /api/auth/reset-password`) and **re-sending a lost verification
  email** (`POST /api/auth/resend-verification`), with a `password_reset`
  email template, portal pages, and a "Forgot password?" link. All three
  routes answer identically and take the same time whether or not the
  address exists, is throttled or is disabled, so they cannot be used to
  enumerate accounts. Email tokens now carry a `purpose`, so a verification
  link can never be redeemed as a reset link.
- **Per-API CORS policy** (`cors: { allowed_origins, allow_credentials }` on
  publish and update), attached to the proxy as an Edge `cors` plugin.
  Omitting it means the gateway adds no CORS headers.
- **`upstream_url` on the API object** — the normalized backend the proxy was
  last pointed at — returned by every list/get/publish/update response and
  kept in sync on `PATCH` and spec-following updates.
- `NEXUS_ALLOW_PRIVATE_UPSTREAMS` (default `false`): publishing refuses
  loopback, private, link-local and `.internal`/`.local` upstreams unless a
  deployment opts in. See `docs/security.md`.
- `GET /api/health` distinguishes a gateway that answered `503` with
  `ready: false` (`edge.status: "not_ready"`) from one that is unreachable
  (`"down"`), and answers HTTP `503` itself only when the database is down.
  The Docker image now ships a `HEALTHCHECK` on it.
- A root `npm run migrate` script that builds `shared` first, so migrations
  work on a clean clone.
- **The catalog tells clients where to call.** A `gateway.public_url` setting
  (env default `FERRUM_GATEWAY_PUBLIC_URL`) and derived `listen_path` /
  `invoke_url` fields on every API object, with a "Call this API" panel and
  the auth-header recipe on the catalog and credentials pages.
- **Usage and backend status per API** (`GET /api/apis/:id/usage`): requests
  by status class and method, 401/403/429 counts, interpolated latency
  percentiles and a healthy/failing/recovering verdict, read from Edge's
  `/metrics` and `/admin/metrics` with a 10-second cache. Cumulative since the
  gateway process started; never a 5xx when the gateway is unreachable.
- **Provider runtime settings** for the proxy: an HTTP method allow-list
  (`OPTIONS` is added automatically when a CORS policy exists so preflight
  still works), backend connect/read/write timeouts, and a circuit breaker
  with Edge's defaults.
- **Routes-only OpenAPI enforcement** (`spec_enforcement: "routes"`): the
  API's proxy is created through Edge's API-spec importer (`POST /api-specs`)
  from the current document, so the gateway's own `openapi_validator`
  rejects paths and methods the document does not declare; every spec update
  goes through `PUT /api-specs/{id}` and regenerates it. Request and response
  bodies are not validated; `docs_only` (a hand-made proxy) stays the
  default, and switching levels rebuilds the proxy under the same id with a
  brief interruption. Verified against a live gateway — Edge refuses a
  directly attached validator on a proxy it does not own, which the mock now
  models too.
- `FERRUM_RATE_LIMIT_SYNC_MODE=redis` (+ `FERRUM_RATE_LIMIT_REDIS_URL`,
  `FERRUM_RATE_LIMIT_REDIS_TLS`) stamps Redis counter sync onto every rate
  limit Nexus writes; the operations guide warns that quotas are otherwise
  enforced per gateway process.
- With WebSocket origin enforcement enabled, exact CORS origins are mirrored
  onto the proxy's `allowed_ws_origins`, so
  a browser cannot open a cross-site WebSocket to an API whose CORS policy
  would refuse it.
- **Provider plugin palette** (`GET`/`PUT`/`DELETE /api/apis/:id/plugins/:name`
  and a Plugins tab): providers attach curated, schema-validated Edge plugins
  to their own API — `security_headers`, `request_size_limiting`,
  `response_size_limiting`, `ip_restriction`, `bot_detection`,
  `correlation_id`, `compression`, `response_caching`,
  `request_deduplication` and `request_termination` — with an execution
  trigger (methods, path prefix) where Edge accepts one. The descriptor
  catalog in `shared/src/plugins.ts` is the single source of truth for the
  forms and the validation; configs are proxy-scoped and associated on the
  proxy like the first-class ones. Operator plugins (logging, telemetry,
  mesh, chaos) and the auth family stay out of the palette.
- **Gateway reference reconciliation.** Retargeting `FERRUM_ADMIN_URL` at a
  different Ferrum Edge — or rebuilding the one it already names — left every
  stored `ferrum_consumer_id` and `ferrum_proxy_id` pointing at nothing, with
  `GET /api/health` still green: legacy accounts failed approvals and
  credential issuance with `502 EDGE_ERROR`, and legacy APIs kept dead proxy
  ids that served no traffic. A background pass
  (`NEXUS_GATEWAY_RECONCILE_INTERVAL_MS`, 15 min, plus one at startup, bounded
  by `NEXUS_GATEWAY_RECONCILE_SAMPLE`) now checks those references against the
  gateway and reports `edge.reconciliation` on both health endpoints, degrading
  the portal when any are orphaned. Nothing is ever repaired automatically:
  `POST /api/admin/gateway/reconcile` and `POST /api/admin/gateway/repair` are
  `super_admin` only and audited, and the repair recreates each consumer under
  the same identity with its approved ACL groups replayed, revokes the
  credential rows whose show-once material died with the old gateway rather
  than minting replacements, and clears dead proxy ids so providers republish
  through the ordinary flow. See `docs/operations.md` §13.

### Changed

- **The `001_initial` schema baseline is frozen** (#286). The released-migration
  manifest records it with `release: 'v0.1.0'`, so CI now rejects any edit to
  it on every backend; a schema change is a new forward migration that upgrades
  a `v0.1.0` database in place. Only disposable databases from pre-release
  buildout checkouts are recreated.
- **Ferrum Edge `v0.9.7` is the supported gateway** (#287).
  `release/compatibility.env` pins
  `ferrumedge/ferrum-edge:v0.9.7@sha256:4c9530e09443649526dc4fbbec0720ba7b47ceb91b0dd5cb06db85430908874a`
  (the multi-architecture index) and names `NEXUS_RELEASE_TAG=v0.1.0`; the
  README quickstart, the Compose example, the getting-started walkthrough and
  the `acceptance` job all read it.
- Reading one proxy's plugin configs uses Edge `v0.9.7`'s
  `GET /plugins/config?proxy_id=…` filter instead of paging every plugin config
  in the namespace and filtering in the portal. The filtered set is still paged
  to its end, so a proxy with more than 1000 configs is read completely, and a
  gateway older than the filter (which ignores it) still gets a correct answer.
  The mock gateway honours the filter and refuses any other list parameter.
- Portal redesign. A design-system foundation (`web/src/styles/globals.css`,
  `web/src/components/ui/`) now carries every page: sidebar tokens with an
  active-rail indicator and a signed-in card, a translucent header that shows the
  current section and page instead of repeating the portal name, page headers
  with breadcrumbs and inline badges, stat tiles, skeleton loading rows, search
  inputs, toolbar-hosted table filters, status dots on badges, animated dialogs,
  popovers and toasts with tone icons, a split-hero sign-in layout, a designed
  404, and 24 more icons. Every route was reworked on top of it — dashboard with
  quick actions, catalog cards with owners and result counts, catalog and API
  workspace headers with an at-a-glance strip and copyable URLs, a two-column
  publish form with a sticky settings rail, avatar-led lists for requests,
  grants, users, threads and audit entries, a card footer convention for forms,
  a sober danger-zone treatment for god mode, radio-card role choice and
  password reveal toggles on the public forms, and a tidier OpenAPI viewer.
  Behaviour, routes, API calls and copy that tests assert on are unchanged.
- Consolidated the buildout database history into one `001_initial` schema per
  SQL dialect and one MongoDB initial index setup. Removed legacy backfills and
  upgrade runbooks. Development databases must be recreated after baseline changes.
  Server builds now ship SQL assets beside the compiled runner.
- `POST /api/apis` and `PATCH /api/apis/:id` accept `cors.origins` as an alias
  for `cors.allowed_origins`. Sending both with different values is `400`
  naming both keys. Responses still emit `allowed_origins` only.
- The branding response cache invalidates immediately after local settings writes,
  including reads overlapping those changes, and never caches `bootstrap_required`.
  Its TTL bounds cross-instance server staleness of the remaining fields; changed
  payloads receive a new ETag.
- Every Ferrum Edge admin JWT now carries an `ns` claim naming the configured
  namespace, so a gateway running with `FERRUM_ADMIN_REQUIRE_NAMESPACE_CLAIM=true`
  accepts Nexus.
- `EDGE_ERROR` responses for a gateway `400`/`409`/`422` include the gateway's
  own validation text in `details.gateway_message` (for example that
  `FERRUM_BASIC_AUTH_HMAC_SECRET` must be set before a `basic_auth` API can be
  published). `401`/`403`/`5xx` stay opaque.
- Rate limits are capped at 1 000 000 requests per window, the ceiling Edge
  enforces, instead of being accepted and then rejected by the gateway.
- Changing SMTP or CAPTCHA settings requires `super_admin`; branding and the
  registration policy stay at `admin`. The settings UI disables those sections
  for other admins.
- `engines.node` is `>=22.14` (SQLite's Node-API 10 binding requires it); the
  Vite dev server binds `127.0.0.1` so the documented URL works everywhere.
- Three wire fields were added, all additive: `Message.broadcast` (true for the
  rows a god-mode broadcast writes), `MassEmailResponse.batch_id` (the
  campaign's idempotency key, generated when the caller supplies none) and
  `GodBroadcastResponse.delivered` / `.failed`.
- One new audit action, `god.broadcast_complete`, records what a broadcast
  achieved. `god.broadcast` now records the _attempt_ — it is written before the
  fan-out, because it is what the daily broadcast ceiling counts.
- The getting-started walkthrough and the compose example work on Linux
  out of the box: the Edge data volume is handed to the image's non-root
  user, `host.docker.internal` is defined for the gateway container, and
  `FERRUM_BASIC_AUTH_HMAC_SECRET` is set. Compose no longer hard-codes the
  Postgres password.

### Performance

- Hot paths that re-parsed, fanned out or over-read (#343).
  `GET /api/catalog/:slug/spec` caches its normalized document in process per
  revision and server address (gateway origin + listen path), bounded at 64
  documents and 32 MiB, after the visibility check; revisions are immutable, so
  a new revision, rollback or origin change is a different key. The route also
  gains a 60/minute per-account rate limit, the only one in the catalog. The
  applications list attaches `active_grants` and `active_credentials` with two
  grouped counts per page (`grants.countByApplications`,
  `credentials.countByApplications`, on every store adapter) instead of three
  queries per row; the response is unchanged. `credentials.listByConsumer`
  takes an optional status filter, and issue, rotate, revoke, reconcile and
  teardown read only a consumer's `active`/`retiring` rows under its lock
  rather than every revoked row rotation has ever left behind. The session
  hook no longer resolves the cookie for requests outside `/api` — the static
  assets and the SPA shell — so a page load's scripts, styles and fonts cost no
  store reads. A god-mode broadcast with email prepares the `mass` template and
  branding once, as mass email does, instead of once per recipient.

### Fixed

- Web mutations with local error handling no longer show a second global toast;
  stale 401 responses recheck the session before signing out, and email
  verification and self-edits refresh the auth store (#346).
- Open catalog APIs (`requestable: false`) now report `access_state: 'open'`
  instead of `'none'`, so the catalog card and detail page show **Open access**
  rather than **No access** (#267).
- Credential rotation copy no longer promises a switch-over window. The
  credentials banner, rotation confirmation, rotation email, and user-facing
  docs state that rotate revokes the previous value as part of the operation
  (#268).

- Specification revisions are ordered by publication sequence rather than by
  their timestamp (#270). `api_specs` gains a per-API `revision_seq` that every
  adapter assigns in the transaction that inserts the row; listings return the
  current revision first and then history newest-first by that sequence, and
  `NEXUS_SPEC_HISTORY_LIMIT` retention deletes from the same order. Previously
  the order was `created_at DESC, id DESC`, so revisions published in the same
  millisecond were ranked by their random UUID — which could list historical
  revisions ahead of the current one and permanently delete newer history in
  place of older. The column is part of the `001_initial` baseline, so
  development databases must be recreated under the buildout schema policy in
  `docs/operations.md`.
- Closed mobile navigation is inert and hidden from assistive technology. Opening
  the drawer moves focus into it; Escape, navigation and backdrop dismissal return
  focus to the toggle. Desktop navigation remains available across viewport changes (#265).
- Informational badges, including API Key and GET method labels, derive readable
  text independently from their brand tint in both themes. Default and custom
  colours reach at least 4.5:1 contrast on the portal's badge surfaces (#269).
- Saved portal branding and the document title apply after an authenticated
  reload without a theme toggle. Session changes preserve and refresh the public
  branding query while still removing account-specific cached data (#271).
- `npm run dev` proxied every path starting with `/api` to the backend —
  including the SPA's own `/apis`, `/apis/new` and `/apis/:id` routes — so a
  reload or deep link on the publishing pages returned the backend's JSON 404
  instead of the page. The proxy now matches `/api` and `/api/...` only.
- Branding colours now drive the whole accent scale. `BrandingStyles` derives
  hover and active shades, a readable button foreground, the soft tint, the
  focus ring and a glow from `primary_color` per theme (and the `info` tokens
  from `accent_color`), instead of writing `--accent` alone and leaving the
  tints on the stylesheet's ember default — which put orange highlights under
  indigo icons on every active navigation item, stat tile and message bubble.
- The portal's configured `default_theme` is honoured until a visitor picks a
  theme; it is cached under `nexus:theme-default` so the pre-paint bootstrap
  script applies it on the next visit too. The portal name sets the document
  title, the logo doubles as the favicon, and a default favicon ships.
- `Select` accepts a width class without fighting its default full width, so
  the users page's role/status/organization filters no longer stack full-width.
- Email templates use `reset_url` and `verification_url` for account action
  links. Retired raw-token placeholders render empty and are rejected on save;
  template update audit events now include SHA-256 hashes of both body fields.
  Action links must be whole anchor destinations or standalone text URLs.
  Save and render checks restrict outbound links to the portal origin and
  operator-approved `NEXUS_EMAIL_TEMPLATE_ALLOWED_LINK_HOSTS`; an unsafe legacy
  template logs a warning and the built-in template is sent in its place.
- Spec revisions register their gateway re-import compensation before issuing
  `PUT /api-specs/{id}`, so a write applied with a lost acknowledgement restores
  the previous document and backend. A failed restore writes the existing
  `api.gateway_repair_required` audit event with `phase: 'compensation'` (#214,
  GHSA-5mfx-x488-p4f9).
- Compensate approvals whose gateway write was not acknowledged and record the
  uncertain outcome in the rollback audit.
- Require the provider role as well as API ownership for access decisions;
  administrators retain oversight after an owner is demoted.

- Catalog specifications and the Documentation tab now show gateway server
  addresses throughout normalized JSON/YAML documents. Provider spec editing
  reads the original upload through an owner/admin-only endpoint.
- Require the environment SMTP connection before clearing a password override,
  and audit SMTP password-source transitions without recording setting values.
- **A test consumer whose creation was applied but never acknowledged was
  orphaned on the gateway.** When Edge stored the `nexus-test-<api_id>` consumer
  and then failed to answer, the caller held no id for it, so the compensation
  skipped its delete and dropped the `gateway_identities` registration anyway —
  leaving a consumer carrying the API's `nexus:api:<id>:approved` group with
  nothing in the portal that could ever find it again. Nexus now names every
  consumer it asks Edge to create, so the id of the create being compensated
  for is known even when no answer came back: the first consumer of a username
  takes an id derived from the namespace and that username, a replacement takes
  a fresh one recorded on the `gateway_identities` row _before_ the `POST`. The
  compensation settles the question with one `GET /consumers/{id}` and deletes
  what it finds — no namespace-wide username scan, and no reuse of the replaced
  consumer's id, which the credential mirror is keyed on. A lookup or delete
  that _fails_ now keeps the registration, which is the only thing that leads
  back to an orphan.
- **Deleting an API left its test consumer, key and ACL group on the gateway.**
  `DELETE /api/apis/:id` tore down the proxy and every portal row but never the
  API's own `nexus-test-<api_id>` identity — and once the API row was gone,
  nothing could look it up by name again, so the leak was permanent. The
  deletion now runs the same teardown the account-disable path uses, between the
  proxy delete and the row delete, revoking the credential mirror and consuming
  the registration. A consumer that is already gone is not an error; a gateway
  failure answers `502 EDGE_ERROR` and leaves the API in the catalog to be
  deleted again rather than reporting success over a stranded identity. The
  `api.delete` audit row gains `test_consumer_id` and
  `test_consumer_revoked_credentials` when there was one to collect.
- **A failed recovery-link mint spent the throttle window and leaked account
  existence.** `POST /api/auth/forgot-password` and
  `POST /api/auth/resend-verification` committed the issue claim before, and
  outside, the transaction that minted the token, so a transient store failure
  burned the recipient's ten-minute window on nothing: the retry took the
  throttle's early return, answered the uniform `200`, and sent no link.
  Meanwhile the escaping `500` was an existence oracle — only an address with an
  account reaches the mint, so a partially failing store answered `500` for a
  real address and `200` for an unknown one. The claim is now the first write of
  the minting transaction, so it rolls back with a failed mint, and both
  endpoints answer the documented `200 { "ok": true }` whatever happens, logging
  the fault at `warn` instead.
- **Five documented workflow steps the browser could not complete.** The
  mass-email and god-mode broadcast composers emitted one audience shape
  (`{ scope: 'filtered', roles: [oneRole], status: 'active' }`), so the
  "Administrator" audience sent `roles: ['admin']` and silently skipped every
  `super_admin`, and the guide's mandatory pre-send test — an explicit audience
  of one, addressed to yourself — could not be composed. Both composers now
  offer the audience model the server has always accepted: multi-select roles
  with an **All administrative roles** shortcut, a status choice, an
  organization filter, and a named recipient list with **Add myself**.
  Alongside it: `GET /api/branding` now carries the public registration policy
  so the sign-up form offers only roles the server accepts and the Settings card
  edits the stored value instead of advertising a constant; the admin user
  directory gained an organization column, organization and status filters, and
  a row editor for `org_id` and `display_name`; providers can start a
  conversation with a named requester or grantee from the Requests and Grants
  tabs; and the portal-wide API list opens the management workspace, with the
  same **Manage API** link on the catalog page for administrators, so an admin
  can act on somebody else's API without god mode.
- CORS preflights now include authentication and custom request headers and
  follow the API's method list. Auth/method changes reconcile the plugin while
  retaining operator settings and extra headers (#149).
- WebSocket origin enforcement is explicit via `cors.enforce_websocket_origins`
  (default false), allowing origin-less clients unless providers opt into the
  browser-only CSWSH gate. Existing proxies change when CORS is saved (#151).
- Compression and request deduplication receive compatible default priorities;
  operator overrides are preserved and incompatible orders get a clear 400.
  Response caching is removed from the offered palette because its default
  template cannot enable authenticated storage without backend shared-cache
  opt-in; existing installations remain removable (#170).

- **A god-mode broadcast no longer spends the broadcasting admin's own message
  budget, and is no longer exempt from every bound.** It writes one `messages`
  row per recipient with the acting super admin as the sender, and the rolling
  daily budget counted exactly those rows against them: one announcement to a
  portal larger than the budget refused every ordinary message that
  administrator sent for the next 24 hours — including the support follow-up an
  incident broadcast generates — while further broadcasts, which were never
  budget-checked at all, stayed available. Broadcast rows now carry a
  `broadcast` flag the budget query skips, and the broadcast path carries two
  explicit ceilings of its own, both enforced before the first row is written:
  `NEXUS_MAX_BROADCAST_RECIPIENTS` (default 5 000) and
  `NEXUS_MAX_BROADCASTS_PER_DAY` (default 20). The daily ceiling counts
  `god.broadcast` audit rows, so that row is now written **before** the first
  recipient is touched: an announcement that reached the whole portal and then
  failed to record itself used to be uncharged, absent from the trail, and
  answered with a `500` whose retry announced everything twice. What the attempt
  achieved — `delivered` and `failed`, counted per recipient rather than assumed
  from the audience size — is a second row, `god.broadcast_complete`, and the
  same two numbers are on `GodBroadcastResponse`. An audience that matches
  nobody is refused rather than spending a daily slot on a no-op.
- **The daily message budget is now exact across instances**, and
  `docs/operations.md` no longer claims that counting durable rows made it so.
  The count and the insert were separate statements on separate connections, so
  two instances at quota − 1 both committed; what ordered them on a single
  instance was the store's in-process transaction queue, which is why the
  single-process regression tests could not fail. The whole count-and-insert
  now runs inside a per-sender lease in `edge_leases`, exercised by a
  cross-adapter contract that builds its second instance over a **second store
  object** against the same database — two pools, two transaction queues — so
  the case genuinely fails without the lease. A sender whose lease is held
  elsewhere past the wait gets `409 CONFLICT`, on the broadcast path too.
- **Messaging records its audit row inside the transaction that writes the
  message.** A failed audit write used to return `500` for a message that was
  durably stored and visible to both participants, with no `message.send` row —
  and the sender's natural retry stored a second copy. Thread creation and
  replies now commit their rows and their records together.
- **A mass-email fan-out that fails partway now queues nothing, and a retry is
  safe.** Each recipient's row used to commit on its own with the
  `admin.mass_email` row written after the loop, so a failure delivered to part
  of the audience, recorded nothing, and answered with a bare `500`; because the
  batch id was generated inside the call and never surfaced, the retry minted a
  new one and mailed those recipients again. Every outbox row and the audit row
  now commit in one transaction, and `POST /api/admin/mass-email` returns
  `batch_id` on success and carries it in the failure body
  (`500 OUTBOX_FAILURE`, `details: { batch_id, recipients, enqueued }`) so the
  retry can reuse the key either way. Database contention keeps its own code —
  `409 CONFLICT` with the batch id — rather than being reported as a broken
  outbox. Because the fan-out is now one transaction, the audience has a ceiling
  to match the broadcast path's: `NEXUS_MAX_MASS_EMAIL_RECIPIENTS` (default
  5 000, `0` disables), enforced before anything is rendered or written. On
  MongoDB the 16 MB per-transaction cap is a hard wall at roughly 800 recipients
  with a 10 KB body; on the SQL adapters an unbounded fan-out is an unbounded
  stall for every other write on the instance, since transaction bodies are
  serialised per store object.
- **A palette save deleted an operator's hand-made plugin config of the same
  name.** Ownership was inferred from the plugin name, so every other config
  of that name on the proxy looked like a leftover duplicate and was removed —
  including a per-path deny gate Nexus never created. `api_plugins` now records
  the Edge config id it produced (`ferrum_plugin_config_id`) and
  saves, removals and reconciliation act on that config alone. A row without
  a recorded id creates a fresh config on save and leaves existing configs alone. The `api.plugin_set` and `api.plugin_remove` audit rows name
  the config id they touched.
- **An ordinary portal save reset an operator's `priority_override`.** The body
  sent to `PUT /plugins/config/{id}` was built from scratch, and that endpoint
  is a whole-resource replace, so a field the portal has no control for was
  cleared on every palette save and every `cors`/`rate_limit` reconcile. Write
  bodies are now merged over the live resource, so every field the portal does
  not own survives — including any Edge adds later.
- **An unrelated API save rewrote the `cors` and `rate_limit` gateway
  configs.** Both were reconciled on presence rather than on change, so a
  description fix rebuilt them from the portal's two-field view — discarding an
  operator's `allowed_headers`, `max_age` or a `sync_mode: redis` that made the
  quota cluster-wide, re-enabling a config they had switched off, and naming two
  unchanged fields in the audit row. They are now compared against the stored
  value first, and a genuine change merges over the live config instead of
  replacing it. A replay still repairs a dropped plugin association.
- SPA validation failures now show the server message in an accessible error
  toast, with inline errors on profile and gateway settings forms. Public auth
  forms retain their inline-only error handling (#175).
- Session refresh returning 401 now clears the query cache through the shared
  sign-out path. Signing in after sign-out also clears cached data before
  accepting the next principal (#177).
- Upgrade better-sqlite3 to 13.0.3 to replace the native cleanup path that
  aborts on Node 24.20.0. Raise the Node minimum from 22.12 to 22.14 and
  retain hosted checks on the minimum and current Node 22/24 releases.
- **Published APIs were unprotected on a live gateway.** Nexus created the
  auth, access-control and rate-limit plugin configs but never listed them in
  the proxy's `plugins[]`, which is what Ferrum Edge actually enforces; every
  published API answered unauthenticated requests. Plugin configs are now
  associated on publish and on every later change, and proxy writes are
  read-modify-write so operator-set fields (hosts, timeouts, TLS,
  `upstream_id`) and the associations survive an upstream move.
- `GET /plugins/config` is paged; a namespace with more than 1000 plugin
  configs could previously hide an API's own plugins from edits and cleanup.
- Sliding sessions re-issue the session cookies, so the browser's cookie
  lifetime tracks the server's instead of expiring at the original login
  wall-clock.
- God-mode disable of the acting last `super_admin` reports
  `LAST_SUPER_ADMIN` rather than `CONFLICT`.
- `GET /api/health` documented a gateway version it can never observe.

- **`npm run rotate-secret-key`** re-encrypts the encrypted `app_settings`
  rows from `NEXUS_SECRET_KEY_PREVIOUS` to the new `NEXUS_SECRET_KEY` in one
  transaction, so rotating the master key no longer leaves the SMTP password
  unreadable or locks every admin out of a CAPTCHA-enabled portal; the runbook
  in `docs/operations.md` §7 is rewritten around it.
- **The server and `npm run migrate` read the root `.env`** the quickstart
  tells you to create (working directory or its parent; exported variables
  win; images with no file are unaffected). A clean checkout previously failed
  with "NEXUS_SECRET_KEY is required".
- **The Compose example builds from the repository root** it is copied to;
  its previous `context: ..` pointed at the parent directory.

- **Disabling an account now tears down every gateway identity it holds**,
  including provider test consumers (`nexus-test-<apiId>`), whose key and
  approval group previously stayed live behind a `gateway_teardown: "ok"`.
- **A credential mutation re-checks the owner inside the consumer lock**, so
  an issue, rotation, test-consumer issuance or approval that was in flight
  when the account was disabled is refused (or removed by the teardown that
  follows it) instead of minting a live key for a disabled account.
- **Rotation at the per-type cap can no longer leave the portal disagreeing
  with the gateway.** The retired row is revoked the moment Edge confirms the
  delete; a failed append answers `502` saying the previous credential was
  removed and a new one must be issued, and a failed metadata insert deletes
  the key it just appended. `docs/operations.md` gains the reconciliation
  procedure the mismatch error now points at.
- **An admin-rotated credential keeps its owner.** The replacement used to be
  assigned to the administrator, so the client could neither see nor revoke
  it; the admin is now the audit actor only.

- **The catalog pages the whole filtered set.** The viewer rule (owned,
  granted, or published-and-public) is now part of the store query, so a
  public API older than 200 internal ones is no longer invisible and `total`
  is exact. `MAX_PAGE_SIZE` is unchanged.
- **Conversations page from the newest end.** `GET /api/threads/:id` and the
  new `GET /api/threads/:id/messages` take `limit` and `before` and answer a
  `MessagePage` (`items`, `total`, `has_more`, `next_before`); the thread page
  opens on the latest window with "Load older messages", so reply 201 no
  longer vanishes. The admin inbox predicate (platform thread or admin
  participates) moved into the store query as well.

- **A `routes` spec revision holds the proxy lease.** The fresh read, the
  `PUT /api-specs/{id}` replace, the store write and the compensation run
  under `proxy:<id>`, so a concurrent runtime PATCH (methods, timeouts,
  backend, WebSocket origins) is no longer overwritten by the importer's
  re-insert; the publish cutover takes the same key.
- **A failed enforcement conversion restores the original proxy.** On any
  rebuild failure the half-built replacement is removed and the captured
  proxy, its hand-owned plugins and the original mode are rebuilt through the
  staging path before the error is returned; if that restoration fails too,
  an `api.gateway_repair_required` audit row carries the snapshot an admin
  needs. Previously the live proxy was deleted and a retry answered 404.
- **Spec revision history is bounded.** `NEXUS_SPEC_HISTORY_LIMIT` (default 10) keeps the newest historical revisions per API, pruned inside the
  transaction that makes a revision current, so the per-owner storage bound
  is now `MAX_SPEC_BYTES × (limit + 1) × NEXUS_MAX_APIS_PER_OWNER`.
- **Spec following compares the whole upstream.** An API follows its document
  while its stored `upstream_url` equals the previous revision's normalised
  `servers[0]`, and then moves on any scheme, host, port or base-path change;
  a same-host pin with a different path is left alone. Base-path-only changes
  previously reported success while the gateway kept the old path.

- **Workers recover abandoned claims on every tick**, not only at start, and
  claim one row at a time with a per-row budget (60 s; SMTP timeouts are now
  pinned so a hung send cannot outlive the 5-minute stale threshold). A crash
  followed by a quick restart no longer strands gateway teardowns or
  transactional mail, and a store failure mid-batch leaves the rest workable.
- **The last-super-admin rule holds across instances.** Every transition that
  can shrink the active super-admin set (demotion, disable, god-mode disable)
  runs under a store-level lease (`users:super-admins`) taken outside the
  transaction, so two instances can no longer each demote the other.
- **SQLite no longer mistakes an unrelated caller for a nested transaction.**
  Nesting is tracked with `AsyncLocalStorage`; an independent transaction
  started while another body is awaiting queues behind it instead of joining
  it and losing its writes to the other's rollback. The remaining hazard, a
  bare root-store write issued while a body is open, is documented on the
  store contract.
- **A transaction rolled back for contention is retried instead of losing its
  work.** MongoDB drives transactions through the driver's
  `session.withTransaction()`, backing off between runs and giving up after 5
  seconds of contention (inside a 15-second cap on the transaction as a whole),
  and the PostgreSQL and MySQL adapters re-run a body the engine rolled back
  with a serialization failure or an InnoDB deadlock over up to 5 attempts,
  backing off with jitter. A write conflict or a deadlock used to surface as
  `500` with a raw driver error and the body's writes silently gone; contention
  that outlives the budget is now `409 CONFLICT` with
  `details.reason = "transaction_contention"`, and no driver error type reaches
  a response. Transaction bodies are re-runnable by contract —
  `{ retry: false }` opts one out.
- **Two people replying to one thread at the same moment no longer deadlock on
  MySQL.** A send now takes the thread row before inserting the message that
  references it, so the foreign key's shared lock and the `last_message_at`
  update cannot form a cycle; one of the two replies used to be rolled back as
  the deadlock victim and lost behind a `500`.
- **Changing an API's `auth_plugin` no longer cuts clients off in silence.**
  Edge runs one authentication plugin per proxy, so swapping `key_auth` for
  `basic_auth` on a published API turned every issued key into a `401` the
  instant it landed, while `PATCH /api/apis/:id` answered `200` and the
  credentials page went on offering the dead keys (#234). Such a change is now
  refused with `409 ACCESS_DISRUPTION_CONFIRMATION_REQUIRED` — nothing written
  on either side — and `details` says which credential flavour breaks and how
  many accounts holding access are carrying one. Re-sending with
  `"confirm_access_disruption": true` carries the change out and notifies every
  grantee to issue a credential of the new flavour. **No grantee credential is
  revoked**: a credential belongs to its holder's consumer, not to one API, and
  it goes on serving every other API of that flavour — what a grantee loses is
  this API, until they re-issue. The API's own `nexus-test-<api_id>`
  credentials, which can no longer authenticate anything, are revoked with the
  change, each with its own `credential.revoke` row and one
  `api.auth_plugin_changed` summary. Those revocations run last, after the swap
  is durable, so a swap the gateway refuses leaves every credential exactly as
  it was. The settings form warns and carries the acknowledgement.
- **Credential and access concurrency and ownership gaps (#341).**
  - Deleting an application runs under the identity's provisioning name key,
    the one a first credential or approval provisions its Ferrum consumer
    under, and `ensureConsumer` re-reads the application (existence, owner,
    `active`) inside that key. A delete racing a first issue can no longer
    leave a live `nexus-app-<id>` consumer — with a working key on it — that
    nothing in the portal tracks, on SQL (where the mapping insert failed the
    foreign key after the consumer was created) or MongoDB (where the mapping
    was written for a deleted application). With no mapping, the delete looks
    for the consumer at the derived id and removes it only when it still
    carries the application's username; `application.delete` then records
    `unmapped_consumer: true`.
  - Issuing a credential re-checks the application inside the consumer key, as
    rotation already did: an application disabled or deleted after the route
    resolved it gets `409` / `404`, never a new secret.
  - The god-mode grant sweep (`revoke_grants: true`) no longer swallows gateway
    failures. A grant whose ACL removal fails stays `revoked` instead of being
    put back to `active` — which let a later re-enable restore the access the
    super admin removed — its `access.revoke` row carries
    `acl_group_removed: false` and `cause`, and the disable answers with the
    error (`502 EDGE_ERROR`, `details.failed_grants`) after both audit rows
    record `failed_steps: ["revoke_grants"]`, `failed_grant_revocations` and
    `failed_grants`. The account teardown that follows strips the group; if it
    fails too, it stays queued. A store failure while finding the consumer is
    reported as stage `lookup` (`500 INTERNAL`), not as a gateway failure, and
    a consumer already gone from the gateway counts as its group removed. The
    sweep also moves each originating request to `revoked`, as a targeted
    revocation does.
  - Re-enabling an account rebuilds each identity's `nexus:api:<id>:approved`
    groups from its active grants alone instead of merging them into the live
    list. A re-enable cancels a queued teardown, so a sweep whose ACL removal
    failed, followed by a teardown that failed as well, used to leave a
    revoked grant's group live on the gateway — access the portal showed as
    revoked, that no provider could revoke again. Groups outside that
    namespace, which the portal did not create, are kept.
  - `POST /api/admin/credentials/reconcile` only acts on a consumer the portal
    owns — a recorded mapping whose username still matches the live consumer,
    a registered gateway identity bound to it, or portal credential rows
    against it whose live username is still the one Nexus derives for their
    owner — and answers `403 FORBIDDEN` before any gateway write for anything
    else, such as a consumer an operator created by hand. A `consumer_id` that
    is not consumer-id shaped is `400 VALIDATION_FAILED` before a lease is
    taken on it.
  - Revoking a grant holds the API's `proxy:<id>` lease, the one approval holds,
    from its claim through the ACL removal and the grantee's notice, so a
    re-request approved while a revocation is in flight can no longer have its
    new group stripped by the older revocation, nor be announced before it.
  - An approval writes its grant inside the consumer key, straight after the
    ACL group lands, and re-checks the application there. An application
    delete between the two could leave, on MongoDB, an active grant for an
    application that no longer existed.
- **Store adapter parity for the case-insensitive matching and retry edges**
  (#345). SQLite's built-in `lower()` folds ASCII only — unlike PostgreSQL,
  MySQL and the JS `toLowerCase()` the search term uses — so the adapter now
  registers a deterministic Unicode `lower` in `openSqliteDatabase`; the
  `ux_organizations_name` and `ux_applications_owner_name` unique indexes now
  refuse "Übersicht" alongside "übersicht" and search finds non-ASCII fold
  matches (an existing file database must be recreated, or those `lower(...)`
  indexes `REINDEX`ed, under the disposable buildout policy). MongoDB filters
  now `AND` a singular and its plural (`role`/`roles`, `api_id`/`api_ids`,
  `action`/`actions`) instead of overwriting one with the other, and
  `notifications.createMany` / `settings.setMany` run in a session transaction
  so a failing batch rolls back the entries before it, matching SQL. A MySQL
  `ER_LOCK_WAIT_TIMEOUT` is no longer retried — the server already waited out
  `innodb_lock_wait_timeout` — so one request can no longer stall ~250 s, and a
  MongoDB `UnknownTransactionCommitResult` no longer surfaces a `CONFLICT`
  claiming "Nothing was saved"; it reports the commit outcome as unknown.
- **The private-upstream check unwraps IPv6 transition addresses** (#344).
  It read only the leading hextet of an IPv6 address, so a NAT64
  (`64:ff9b::a00:1`, i.e. `10.0.0.1`), 6to4 (`2002::/16`) or site-local
  (`fec0::/10`) literal or AAAA answer passed as public — on a DNS64/NAT64
  network an AAAA-only name could reach RFC 1918 space through the translator.
  IPv4-mapped, NAT64 well-known-prefix and 6to4 addresses are now judged as the
  IPv4 address they carry; `fec0::/10`, the rest of `::/16` (including
  IPv4-compatible `::a.b.c.d`) and the rest of `64:ff9b::/32` (including
  local-use `64:ff9b:1::/48`) are refused. An IPv4-mapped _literal_ upstream is
  now judged the same way as an IPv4-mapped DNS answer already was, so
  `::ffff:93.184.216.34` is accepted rather than refused.
- **Authorizing a private API's viewer no longer reveals administrators**
  (#344). An administrator's address answered `409 CONFLICT` with
  "Administrators can already read every API", which told any provider which
  addresses hold the admin role. It now gets the same `400 VALIDATION_FAILED`
  an unknown address gets, and nothing is written.
- **Registration hashes the password before refusing a taken address** (#344),
  so the `409 CONFLICT` for a duplicate costs what a registration costs instead
  of returning an order of magnitude sooner. That registration reveals whether
  an address is taken remains an accepted, documented risk (`docs/security.md`).
- **`NEXUS_TRUSTED_PROXIES` entries are parsed as real addresses** (#348). A
  character-class check accepted `deadbeef`, `::::` and `10.0.0.1/999`, which
  Fastify then refused while constructing the server — so a typo passed
  configuration and crashed startup. Each entry must now be an IPv4 or IPv6
  address with an optional prefix of 1–32 or 1–128, anything else is a
  configuration error naming the variable, and the `loopback` / `linklocal` /
  `uniquelocal` keywords are lower-cased before they reach Fastify, which
  matches them case-sensitively.

- A password-reset or verification-resend delivery that failed no longer
  spends the recipient's 10-minute throttle window (#342). The message is now
  rendered before the throttle claim and queued through the minting
  transaction, so a template that cannot be rendered claims nothing and an
  outbox insert that fails rolls back the claim, the token and the audit row
  with it. Both endpoints still answer the uniform `200 { "ok": true }`, and
  the next request issues the link.
- The gateway repair no longer clears the proxy reference of an API a restore
  has just rebuilt (#342). `POST /api/admin/gateway/repair` now flags an
  orphaned proxy under the same per-API lock `restore-gateway` holds, asks the
  gateway again before clearing anything, and writes the cleared reference and
  its `api.gateway_repair_required` row in one transaction. An API whose proxy
  is live again is reported with `flagged: false` and left deployed, instead of
  being marked `repair_required` with its live proxy still holding the listen
  path and the next restore answering `409`.

### Security

The rewrite was reviewed twice — once by an adversarial pass over the whole
codebase, once independently — and every finding below was proven with a
working exploit before being fixed, and is covered by a regression test that
fails without the fix.

- **CI actions are pinned to commit SHAs** (#351). `actions/checkout`,
  `actions/setup-node` and `actions/upload-artifact` ran from movable `v4` tags
  that could be repointed without a reviewed Nexus commit. They are now pinned
  to the commits those tags resolve to, an `action-pins` CI job rejects any
  tag-referenced action, and Dependabot proposes grouped action bumps.
- **A published OpenAPI document can no longer freeze a reader's browser.**
  The catalog viewer parses documents that open with `{` or `[` as JSON — the
  YAML parser accepts JSON but its cost grows quadratically with the width of a
  mapping, which stalled the tab for seconds before drawing anything. Rendering
  now spends a single node allowance across the whole page, divided between the
  operations the reader has expanded, instead of a fresh one per schema; a
  branch that exhausts it shows one "truncated" notice and its siblings are not
  mounted. Publishing additionally refuses a document that declares more than
  100,000 schema nodes, parameters and media types together
  (`SPEC_INVALID`, `details.reason = "too_much_to_render"`) — bytes, paths and
  operations bound none of what a reader actually pays for.
- **Bootstrap election is atomic.** Concurrent registrations against an empty
  portal could _all_ become `super_admin`; the first-user promotion is now a
  single claim on a unique key.
- **`X-Forwarded-For` is only trusted from configured proxies**
  (`NEXUS_TRUSTED_PROXIES`, unset by default). Previously any client could
  forge `request.ip`, bypassing the login rate limit entirely and writing
  false addresses into the audit trail. Cookie `Secure` and HSTS moved to
  their own `NEXUS_COOKIE_SECURE` flag rather than riding on proxy trust.
- **Disabling an account now removes its gateway identity** — ACL groups and
  every credential type — not just its portal sessions. A disabled user's API
  key previously kept working against any API without an access-control
  plugin.
- **State transitions are compare-and-set.** Access decisions, grant
  revocations, role and status changes, and verification-token burns can no
  longer be won twice: a cancel racing an approve could leave working gateway
  access behind cancelled history, and concurrent demotions could empty the
  `super_admin` role entirely.
- **Gateway and portal state cannot silently diverge.** Auth-plugin changes
  attach the replacement before removing the incumbent (a failed swap used to
  leave a live proxy with _no_ authentication), and publish, spec update,
  approval and revocation all unwind their gateway writes when a later step
  fails.
- **Credential rotation re-reads its target inside the per-consumer queue**,
  so a raced rotation can no longer delete every credential of a type and
  hand back a secret that never worked.
- **Thread access follows the caller's current role**, not the immutable
  thread creator, so a demoted admin loses access to broadcast threads.
- **Attacker-authored OpenAPI documents are bounded** by size, path count and
  operation count, and the renderer bounds both schema nodes and mounted
  operation cards. A ~5 KB spec could previously freeze the browser of
  everyone who opened that catalog entry.
- **Password changes end every other session**, and the public health
  endpoint no longer discloses database or gateway internals to anonymous
  callers.
- **The founding registration needs a bootstrap token.** While the portal
  has no accounts, `POST /api/auth/register` refuses everything that does not
  carry `bootstrap_token`: `NEXUS_BOOTSTRAP_TOKEN`, or the per-process value
  the server prints at startup. A fresh deployment reachable before its
  operator registered used to hand `super_admin` to whoever connected first.
  `GET /api/branding` reports `bootstrap_required` so the sign-up form asks
  for it, and the single-container quickstarts now publish on loopback.
- **Upstream hostnames are resolved before they are accepted.** With
  `NEXUS_ALLOW_PRIVATE_UPSTREAMS=false` the private-upstream guard used to
  judge only IP literals and a short suffix list, so `127.0.0.1.nip.io` or
  any attacker-controlled record turned the gateway into an internal SSRF
  path. Every publish, upstream change and spec-following move now resolves
  A and AAAA and refuses a name if any answer is non-public or the lookup
  fails (`details.reason = unresolvable_upstream`). Names re-pointed after
  publish are screened by Edge's own `FERRUM_BACKEND_ALLOW_IPS=public`.
- **Health probes are cached and rate limited.** `GET /api/health` and
  `GET /api/health/edge` reuse one database probe and one gateway probe per
  `NEXUS_HEALTH_CACHE_MS` (default 5 s) with concurrent callers coalesced,
  and sit behind a 120 req/min per-IP limiter, so anonymous traffic can no
  longer be amplified into unbounded Admin API and database work.
- **Gateway revocation on account disable is durable.** Disabling an
  account enqueues a `gateway_teardown_jobs` row in the same transaction as
  the status change; a worker retries the Edge teardown with backoff until it
  succeeds, the disable response reports `gateway_teardown: "pending"`
  instead of a swallowed `failed`, admins see the pending state and can
  retry (`POST /api/users/:id/gateway-teardown/retry`), and re-enabling
  cancels the job. A disabled user's API key used to stay valid for good
  whenever the Admin API was unreachable at the moment of disable.
- **A new proxy is never reachable before its security plugins are on it.**
  Publishing (and a `docs_only` ↔ `routes` conversion) creates the proxy on an
  unguessable staging listen path (`/<namespace>/.staging/<random>`), attaches
  and associates the auth, ACL, rate-limit and CORS configs there, and moves
  it to `/<namespace>/<slug>` as the last gateway write — a whole-resource
  `PUT /proxies/{id}` for a hand-owned proxy, `PUT /api-specs/{id}` for a
  spec-owned one. Until now the real path was live, unauthenticated and
  unlimited for the round trips between proxy creation and the association.
- **Publishing is bounded per account.** `NEXUS_MAX_APIS_PER_OWNER`
  (default 50, `0` = unlimited) caps how many APIs one account may own,
  refused with `429 QUOTA_EXCEEDED` before the first gateway call; the
  mutating `/api/apis/*` routes carry a 30 req/min per-account limiter. An
  open-registration provider could previously create proxies, plugin
  configs, slugs and 2 MiB documents without limit.
- **Messaging is bounded per account.** `POST /api/threads` and
  `POST /api/threads/:id/messages` carry per-account limiters (10 and 30 per
  minute), a rolling 24-hour budget (`NEXUS_MAX_MESSAGES_PER_USER_PER_DAY`,
  default 200, refused with `429 QUOTA_EXCEEDED` before any row is written),
  and the `message_received` email is coalesced to one per recipient per
  thread per 10 minutes through the outbox idempotency key — the default
  template now announces activity instead of quoting a message. One
  self-registered account could previously mail-bomb every administrator
  and grow the message, audit, notification and outbox tables without limit.
  The initial schema includes the sender index the budget check runs on.
- **Gateway writes are exclusive across Nexus instances.** Every consumer
  and proxy read-modify-write now holds a database lease (`edge_leases`,
  60 s TTL, renewed while held, up to 30 s wait, then
  `409 CONFLICT`) in addition to the in-process queue, so two instances over
  one database can no longer restore a revoked ACL group or drop a proxy's
  auth association by overwriting each other's whole-resource `PUT`. The
  single-writer topology in the operations guide is no longer required;
  proxy delete-and-recreate paths remain outside the lease and say so.
- **The environment SMTP password is never sent to another relay** (#342).
  A stored `smtp.password` that no longer decrypts — `NEXUS_SECRET_KEY`
  swapped without `rotate-secret-key` — used to read as absent, so the email
  service fell back to `NEXUS_SMTP_PASSWORD` and presented it to the _stored_
  host under the _stored_ username. An unreadable override now fails closed
  (no password is sent, and a `warn` line without any secret says so), and the
  environment password is used only while the effective host, port, TLS mode
  and username are the environment's own. `smtp.password_set` now reports
  whether a password would actually be presented.
