# Changelog

All notable changes to Ferrum Nexus are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Earlier pre-1.0 (`0.x`) release
notes remain at their respective git tags.

## [Unreleased]

### Fixed

- **The email sender must be one valid mailbox** (#789). Admin → Settings →
  Email accepted any text as the From address. A value with no address in it
  was sent with no `From:` header and an empty envelope sender, and **Send
  test email** still reported success. The settings API now refuses a From
  address that is not exactly one RFC 5322 mailbox within SMTP's length limits
  with `400 VALIDATION_FAILED`. Startup and `npm run migrate` refuse such a
  `NEXUS_EMAIL_FROM`, or one whose trimmed value is longer than Nexus's input
  limit of 998 UTF-16 code units. While an invalid From address stored by 1.0.0
  remains, the outbox holds mail unsent instead of sending it without a sender,
  and the SMTP test reports it once a relay host is configured. A message whose
  sender or recipient needs UTF-8 in the envelope now fails before `MAIL FROM`
  when the relay does not offer `SMTPUTF8`, instead of being sent without it.
  The `From:` header is folded only at spaces and tabs, so a Unicode space such
  as U+00A0 in a quoted local part no longer starts a malformed continuation
  line.

  **Upgrade note:** check `NEXUS_EMAIL_FROM` and the stored From address before
  upgrading. See
  [Email](docs/operations.md#email) in the
  operations guide.

### Documentation

- `docs/operations.md` §13 gains "Sharing the namespace with GitForgeOps". A
  GitForgeOps environment in `exclusive` mode that owns the portal's namespace
  deletes, with its default incremental apply, the client consumers and plugin
  configs Nexus created and the proxy of every `docs_only` API, which then
  answers `404`. A `routes` API keeps its spec-owned proxy but loses its
  authentication, access-control and other configs, so it serves its declared
  operations without them. The section says to use GitForgeOps `shared` mode
  with `incremental` apply, what a switch to shared must also change (the
  ledger, through GitForgeOps's state override), how to check a plan against
  the portal's own inventory before any switch to exclusive, and a short
  recovery path: block the namespace's routes, stop the deletions, restore the
  matching Edge and Nexus backup pair (an Edge Admin API export restored with
  `X-Ferrum-Namespace`, or a database backup that rolls back every namespace
  in it) if consumers were deleted and the backup holds their current
  credentials (otherwise the gateway repair, which revokes the credentials of
  every client consumer it recreates), then run reconciliation and test each
  API before reopening it. Edge backup and restore in §5 now send
  `X-Ferrum-Namespace` for the portal namespace, since without it Edge uses
  `ferrum`. The provider guide's "Gateway deployment missing" now has
  providers wait for the administrator's recovery after a suspected
  GitForgeOps prune, gives the repair path (administrator's repair, then
  restore), says which credentials survive, and states that the portal
  namespace must stay in GitForgeOps `shared` mode (#790; GitForgeOps side:
  ferrum-edge/ferrum-edge-git-forge-ops#808).

## [1.0.0] - 2026-12-04

`v1.0.0` is the first stable release of Ferrum Nexus, paired with published
Ferrum Edge `v1.0.1`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.0.1),
source `a2974b9f1594de32fec3722612f899946486a8ab`, image
`ferrumedge/ferrum-edge:v1.0.1@sha256:c86003cf66cf4906e9c9753f6570525c9b5a477b32eeebdf313a1821e9bce631`)
and signed contract release `contracts-edge-1.0.1`
(`fe3d0661d5262fb920fe44c481b73f1bd1c5df7d`).

From `1.0.0` onward:

- **Semantic versioning** governs the documented `/api` surface and
  configuration (excluding preview surfaces such as
  `POST /api/service-manifests/preview`).
- **Frozen 1.0 schema baseline and forward-only migrations** across SQLite,
  PostgreSQL, MySQL and MongoDB; every future schema change ships as a
  numbered forward migration applied via `npm run migrate`
  (`node server/dist/db/migrate-cli.js`).
- **Security support** follows [SECURITY.md](SECURITY.md): security fixes ship
  as patch releases of the latest `1.x` minor release; `0.x` releases are no
  longer supported.

See [`docs/release-notes.md`](docs/release-notes.md) for the supported
combination, install procedure and upgrade steps.

### Breaking

- **Pre-1.0 SQL databases require a fresh database** (#766, #780). The frozen
  1.0 schema baseline and forward-only migration ledger replace the pre-1.0
  two-column `schema_migrations` table. Both server startup and
  `npm run migrate` refuse a pre-1.0 SQLite, PostgreSQL or MySQL database
  (including `v0.6.0`) unchanged. Follow
  [Upgrading to Edge v1.0.1](docs/operations.md#upgrading-to-edge-v101) to back
  up Nexus and Edge together, rebuild Edge onto `v1.0.1`, and start Nexus
  against a fresh, empty SQL database. A `v0.6.0` MongoDB database remains
  readable in place.
- **Requires Ferrum Edge `v1.0.1`** (#764). Credential revocations and
  rotations send the consumer's strong `ETag` as `If-Match` unconditionally
  (ferrum-edge#7393) and refuse gateways that do not support it, turning a
  concurrent `412` into `409 CONFLICT` without writing.

### Security

- Explicitly disabling a stored single sign-on provider now revokes sessions
  for every account linked under that provider id across all issuers (fail
  closed, matching provider removal and pre-#744 behaviour), so a link left
  under the same provider id at another issuer (for example, by a rolled-back
  `NEXUS_OIDC_PROVIDERS` override) does not keep its session. A pure login
  policy switch to `local_only` keeps issuer-scoped revocation (#756).
- **MySQL over a connection without TLS may need a URL change** (`mysql2`
  3.26, #782). The driver no longer fetches the server's RSA public key over a
  connection without TLS unless told to, so a `caching_sha2_password` account
  (the MySQL 8 default) whose login cache is cold, such as after a server
  restart, and every `sha256_password` account fail to connect with
  `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Before upgrading, add TLS
  (`?ssl={"verifyIdentity":true}`), pin the key (`?serverPublicKey=`), or, only
  on a trusted path such as loopback, opt in with
  `?allowPublicKeyRetrieval=true` to `NEXUS_DB_URL`; see
  [MySQL](docs/operations.md#authenticating-over-a-connection-without-tls).
  Nexus does not opt in for you. Connections that already use TLS, and
  `mysql_native_password` accounts, are unaffected by this. The same release
  also refuses to start with `enableCleartextPlugin` set to anything but `true`
  or `false`, or `maxPreparedStatements` set to anything but a positive
  integer, in the URL.
- Bumped `glob` to `14.0.7` (GHSA-qxr8-q827-836c, #778) and updated runtime
  dependencies and digest-pinned container base images (#769–#777, #781).

### Added

- Frozen 1.0 base schemas and forward-only numbered migration machinery with
  cross-backend upgrade verification across SQLite, PostgreSQL, MySQL and
  MongoDB (#766).
- Acceptance suite coverage for a full Edge `GET /backup` / `POST /restore`
  cycle (including `namespace_registry` preservation on Edge `v1.0.1`) and
  copied-rule parity checks against the live gateway (#768).
- Vendored `vocabularies/reserved-header-names.json` from
  `contracts-edge-1.0.1` and added direct contract parity assertions for
  `CORRELATION_ID_RESERVED_HEADERS` in `shared/src/ferrum-contracts.test.ts`.

### Changed

- Pinned Ferrum Edge `v1.0.1` (`a2974b9f1594de32fec3722612f899946486a8ab`) in
  `release/compatibility.env` and re-vendored `contracts/ferrum-contracts/`
  from signed tag `contracts-edge-1.0.1`
  (`fe3d0661d5262fb920fe44c481b73f1bd1c5df7d`, 156 pinned files), including
  released Alloy `v0.1.0` provenance on `service-manifest` v1.
- Required recorded ownership ids before replacing or deleting first-class
  gateway plugins during publishing and conversion recovery (#780).
- Grouped `vitest` and `@vitest/*` Dependabot updates (#779).

### Removed

- Pre-1.0 backwards-compatibility shims, pre-0.6 data paths, `docs/history/`
  working notes, and historical `0.x` changelog entries (#765, #767, #780).
