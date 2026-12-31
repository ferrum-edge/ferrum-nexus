# Changelog

All notable changes to Ferrum Nexus are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Earlier pre-1.0 (`0.x`) release
notes remain at their respective git tags.

## [Unreleased]

## [1.7.0] - 2026-12-31

`v1.7.0` is a minor release of Ferrum Nexus on the 1.x line. It is paired
with published Ferrum Edge `v1.7.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.7.0),
source `4b510626b22ca87b3625f7d3db5a550a617899a8`, image
`ferrumedge/ferrum-edge:v1.7.0@sha256:e64576587891c0a674c8c998f2ad932443ecb86c7e76eb40bafa4fdc15c2da69`)
and signed contract release `contracts-edge-1.7.0`
(`bdc4689f733ce70b4fcd4c60344712774216f67e`).

**Before you upgrade:**

- **Emails that run out of attempts.** When no outcome is recorded for the last of the
  five attempts to send an email, for example because the server crashed, the email is
  now `failed`. It is not sent again until you re-queue it by hand. Emails that `v1.6.0`
  left queued after five attempts are marked too, each when its next attempt is due and
  SMTP is configured. `v1.6.0` retried them without limit, which could send them many
  times. [Upgrading to Edge v1.7.0](docs/operations.md#upgrading-to-edge-v170) has a query
  that finds them.
- **AI plugins that you added on the gateway yourself.** Edge `v1.7.0` reads more of AI
  requests and answers, so their rules can match more. Nexus configures nothing that this
  affects.
- **Database.** From `v1.6.0` there is no migration, in Nexus or in Edge: stop every Nexus
  instance, back up Nexus and Edge together, upgrade Edge in place (control plane first,
  then every data plane in the same window), and start the new Nexus. Going back to
  `v1.6.0` of both products then works without a restore. **From `v1.5.0` or earlier, run
  the migrate command before you start Nexus.** The backup is then the only way back.

[Upgrading to Edge v1.7.0](docs/operations.md#upgrading-to-edge-v170) has each step, the
way back, and what an upgrade from an older 1.x release needs.

### Changed

- **Requires Ferrum Edge `v1.7.0`.** `release/compatibility.env` pins it, and
  `contracts/ferrum-contracts/` is vendored again from `contracts-edge-1.7.0`
  (157 pinned files). Nine files changed, three schemas and six vocabularies, but only
  in the Edge release they name and in notes: the shapes and values that Nexus reads and
  the plugin configs it writes are unchanged. **Upgrade note:** Edge `v1.7.0` changes only
  AI plugins, and fixes
  [GHSA-7qw3-mh9h-85g8](https://github.com/ferrum-edge/ferrum-edge/security/advisories/GHSA-7qw3-mh9h-85g8)
  in `ai_semantic_firewall` and `ai_semantic_cache`. Nexus configures neither of the two.
  The tool policy and argument shield of agent APIs work as before.

### Fixed

- An email whose delivery attempt ran out of time while the database was authorizing it
  now follows the documented retry rules: it backs off, and after 5 attempts it is
  `failed` with a `last_error` that starts with `handoff-expired`. It used to be retried
  at once and without limit. See
  [The email outbox](docs/operations.md#6-the-email-outbox).
- An email whose attempts end without a recorded outcome, because the worker crashed
  or the database failed, is no longer retried without limit. After 5 attempts it is
  `failed` with a `last_error` that starts with `attempts-exhausted:` and quotes the
  previous one. This includes emails an earlier release left queued after 5 attempts.
- On PostgreSQL and MySQL, and on a standalone MongoDB, an instance that was slow to
  claim an email can no longer send it before the retry delay another instance has
  just set.
- A mass-email campaign that fails part-way, with `409 CONFLICT` or
  `500 OUTBOX_FAILURE`, says how many messages this attempt queued, that others may
  already be queued, and to retry as the same administrator with the `batch_id` from
  the details as `idempotency_key`. The message used to say that nothing was saved or
  sent, even when part of the campaign was queued.

### Security

- `glob` moves to `15.0.20` (GHSA-hp5p-9wvv-f553, GHSA-c2rc-mfgr-7g6v, GHSA-ph72-6qx5-m2gq,
  GHSA-w4g8-mp59-hhc3). Some `ignore` patterns could fail to exclude files. Nexus loads
  the package through `@fastify/static` to list its own built files, with a fixed
  pattern and a relative `ignore` that none of these affect.

## [1.6.0] - 2026-12-30

**This release changes the Nexus database. The new server does not start on an
existing database until the `v1.6.0` migrate command has run, and `v1.5.0` and earlier
refuse a migrated database.** To upgrade from `v1.5.0` on Edge `v1.5.0`:

1. Check the gateway's configuration with Edge `v1.6.0`, which refuses more than
   `v1.5.0` did.
2. Stop every Nexus instance, and back up Nexus and Edge together.
3. Upgrade Edge in place: the control plane first, then every data plane in the same
   window.
4. Run the migrate command of `v1.6.0`, `node server/dist/db/migrate-cli.js`, and then
   start Nexus.

**To go back, restore that backup** into `v1.5.0` of both products. See
[Upgrading to Edge v1.6.0](docs/operations.md#upgrading-to-edge-v160) for each step, the
way back, and the upgrade from an older 1.x release, where Edge changes its database
too.

`v1.6.0` is a minor release of Ferrum Nexus on the 1.x line. It is paired
with published Ferrum Edge `v1.6.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.6.0),
source `2c97e5870c91b6bef1e553496b6722a6fdb5f832`, image
`ferrumedge/ferrum-edge:v1.6.0@sha256:ee8f41fba300e079d6955a0a88442904db18722513c74c68d3636b6e3099e076`)
and signed contract release `contracts-edge-1.6.0`
(`844e283df52724a5ca98255224d44b702e5bc9ac`).

### Changed

- **Upgrade note:** the schema migration `018_consumers_namespace_created` adds an
  index on every backend. It changes no row. See
  [Migrations in v1.6.0](docs/operations.md#migrations-in-v160) for the time, locks and
  disk space it needs, and for how to check that it was applied.
- **Requires Ferrum Edge `v1.6.0`.** `release/compatibility.env` pins it, and
  `contracts/ferrum-contracts/` is vendored again from `contracts-edge-1.6.0`
  (157 pinned files). No contract schema has a new major, and the shapes Nexus
  reads and the plugin configs it writes are unchanged. **Upgrade note:** Edge
  `v1.6.0` refuses some mesh, Istio and HTTPRoute resources, plugin settings in FIPS
  mode, and AI and gRPC-Web requests that `v1.5.0` accepted. Nexus configures none of
  these: check what you added on the gateway yourself. The changes that concern a
  portal are listed under
  [What changes on the gateway in v1.6.0](docs/operations.md#what-changes-on-the-gateway-in-v160).

### Fixed

- The gateway reconciliation and repair read each page of consumer references from
  an index. Each page used to read and sort all consumers of the namespace.
- The gateway repair checks every stored reference. It used to stop at
  `NEXUS_GATEWAY_RECONCILE_SAMPLE`, so on a larger portal the older orphaned
  references were never repaired, and one named in the request was reported as not
  orphaned (#940).
- The gateway repair answers `502 EDGE_UNAVAILABLE` when it cannot read the gateway
  during its initial scan, also while an API awaits a restore. It used to answer
  `200` without repairing anything (#934).
- The admin settings page says when a gateway reference check found no orphan but
  did not cover every reference, and offers super admins **Check and repair all**,
  which covers them all. It used to show nothing, or call every reference live. A
  re-check that fails while an API awaits a restore is now shown as an error (#940).
- The CAPTCHA settings form asks for a secret key when you move to another vendor
  while one is stored, also with CAPTCHA off. The server refused the save before.
  `GET /api/admin/settings` has a new field, `captcha.secret_unreadable`, for a
  stored secret that the current `NEXUS_SECRET_KEY` does not open (#927).
- The Viewers tab of a retired API says who can still read it. It used to say that
  every signed-in user, or anyone with the link, could (#935).

### Security

- `minimatch` moves to `11.0.31` (GHSA-p9q2-3w37-w9wr). A crafted file name pattern
  could use a lot of CPU time. Nexus loads the package through `@fastify/static` and
  passes it no pattern from a request.

## [1.5.0] - 2026-12-29

`v1.5.0` is a minor release of Ferrum Nexus on the 1.x line. It is paired
with published Ferrum Edge `v1.5.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.5.0),
source `bb0ac8d7ef7b4730503da236ac2ec4ede0a83366`, image
`ferrumedge/ferrum-edge:v1.5.0@sha256:12751507a8188894a3362439aa1eb3333bc90abddc6d4d5337608fe0fe34aa12`)
and signed contract release `contracts-edge-1.5.0`
(`80d0953bc4bc35a27a6a1c84fd8b2db7ae4cdce1`).

**It has the first schema migrations since `v1.0.0`, in Nexus and in Edge, so back up
both databases before you upgrade.** From `v1.4.0` on Edge `v1.4.0`: stop every Nexus
instance, back up Nexus and Edge together, upgrade Edge in place (control plane
first, then every data plane in the same window), run the `v1.5.0` migrate command
and start Nexus. The server refuses to start on an existing database until the
migrate command has run. **To go back, restore that backup:** `v1.4.0` of either
product refuses to start on a migrated database. See
[Upgrading to Edge v1.5.0](docs/operations.md#upgrading-to-edge-v150), which also
covers the earlier 1.x releases.

### Changed

- **Upgrade note:** the schema migration `016_access_requests_latest` adds an index
  on every backend, and `017_api_specs_rolled_back_from_index` adds one on SQLite
  and PostgreSQL. MySQL and MongoDB only record `017`. Neither changes a row.
  `v1.4.0` and the earlier 1.x releases refuse a database that has them, at startup
  and in their migrate command. See
  [Migrations in v1.5.0](docs/operations.md#migrations-in-v150) for the time, locks
  and disk space they need, and for how to check that they were applied (#911, #913).
- **Requires Ferrum Edge `v1.5.0`.** `release/compatibility.env` pins it, and
  `contracts/ferrum-contracts/` is vendored again from `contracts-edge-1.5.0`
  (157 pinned files). No contract schema has a new major, and the shapes Nexus
  reads and the plugin configs it writes are unchanged. **Upgrade note:** the first
  Edge `v1.5.0` gateway that starts on a database adds an index to it. Edge refuses
  no configuration or backup that `v1.4.0` accepted. The changes that concern a
  portal are listed under
  [Upgrading to Edge v1.5.0](docs/operations.md#upgrading-to-edge-v150).
- The catalog reads each API's newest access request with one index lookup instead
  of ranking the account's request history (#911).
- Publishing past the revision limit and deleting an API no longer scan every stored
  revision on SQLite and PostgreSQL (#913).

### Fixed

- On MySQL, the conversation list reads each conversation's newest message with one
  index lookup instead of sorting all of its messages.

## [1.4.0] - 2026-12-26

`v1.4.0` is a minor release of Ferrum Nexus on the 1.x line. There is no `v1.3.0`:
the number was skipped so that all Ferrum products share one version. It is paired
with published Ferrum Edge `v1.4.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.4.0),
source `51db83be5d135b3d0351914a5555d52622a98865`, image
`ferrumedge/ferrum-edge:v1.4.0@sha256:94967df3c530313b8b5407debb1c3aafd16c72c265611a59d3aaad7854301973`)
and signed contract release `contracts-edge-1.4.0`
(`8f10c57c3293cae0a578bc73a908a60deaeea2f6`). It adds no schema migrations. From `v1.2.0` on
Edge `v1.2.0`, back up Nexus and Edge together, upgrade Edge in place (control
plane first, then every data plane in the same window), run the migrate
command and start Nexus; see
[Upgrading to Edge v1.4.0](docs/operations.md#upgrading-to-edge-v140), which
lists what to check first. It covers Edge `v1.2.1`, `v1.3.0` and `v1.4.0`.

### Added

- `GET /api/notifications/unread-count` returns only the caller's unread
  notification count (#905).
- `GET /api/users`, `/api/apis`, `/api/grants` and `/api/credentials` accept
  `limit=0`, which answers the `total` without any rows (#920).

### Changed

- **Requires Ferrum Edge `v1.4.0`.** `release/compatibility.env` pins it, and
  `contracts/ferrum-contracts/` is vendored again from `contracts-edge-1.4.0`
  (157 pinned files). No contract schema has a new major, and the shapes Nexus
  reads and the plugin configs it writes are unchanged. **Upgrade note:** Edge now
  refuses some malformed messages, incomplete backend responses and backups that
  `v1.2.0` accepted, and reports some failures under another `error_class`. The
  changes that concern a portal are listed under
  [Upgrading to Edge v1.4.0](docs/operations.md#upgrading-to-edge-v140).
- The **Plugins** tab and the provider guide say that a saved plugin usually
  reaches the data planes of a control-plane deployment within a few seconds.
  Since Edge `v1.3.0` a control plane no longer waits for its next poll.
- **Upgrade note:** the 2,000-character limit for an upstream URL now also
  applies to its normalized form, with the port written out and the path
  percent-encoded, when an API is published or updated or a document is uploaded.
  The `upstream_url` that the API returns can therefore be sent back unchanged. A
  URL that only fitted before normalization is refused. Stored APIs keep working,
  and a rollback to a stored revision is not checked (#917).
- The web app asks for less: the header bell polls only the unread count and
  loads the notifications when its menu opens (#905), the dashboard asks for
  totals alone where it shows no rows (#920), and typing a reply no longer
  renders the loaded conversation again (#921).
- Requests read less from the database: an authenticated request resolves the
  session and its account in one read (#919), the gateway reconciliation reads
  only the proxy references of its namespace (#918), catalog pages no longer load
  every grant and viewer authorization of the account (#909; MongoDB still reads
  the API id of each), access request, grant and thread lists check private API
  access for the listed APIs only (#907), and a conversation counts its
  messages once per page (#915). With MongoDB, keep the Nexus collections
  unsharded; see [operations](docs/operations.md).
- Writes do less work: publishing a revision updates only the revision it
  replaces (#914), notifications to many recipients are written in batches on
  SQLite, PostgreSQL and MySQL (#906), and on MongoDB pruning old revisions looks
  only at the API being published (#913).
- Usage reads index the cached gateway metrics by proxy once, not once per API
  (#908).

### Fixed

- The 1.2.0 notes and the upgrade guide said that the **Usage** card names the
  backend a circuit breaker guards since Edge `v1.2.0`. Edge reported it before
  that release, so the card does not change with the upgrade. The guide no longer
  lists it.
- The upgrade guide loads the running release's `FERRUM_EDGE_IMAGE` before
  `docker compose stop nexus`, which refuses to run without it. It also says that
  a stored API spec can keep a `backend_path` that Edge `v1.2.0` refuses, and that
  the ten plugins whose `config` is now required already needed it.
- Revision history reports constraints written beside a schema `$ref` (OpenAPI 3.1
  and later) and changes between the boolean schemas `true` and `false` (#902). A
  response field that stops being required when its declaration is added is
  reported, and declaring a request field that was already required is no longer
  called breaking (#903). `x-` extensions in `responses` are not read as statuses
  (#904). A difference that the comparison cannot judge makes the result
  incomplete, and an incomplete result is announced as possibly breaking;
  [the API guide](docs/api.md) lists the cases.
- The docs describe changes of a whole `enum` (#910), the units of the sender
  address limits (#912) and which server URL a revision follows (#916) correctly.

## [1.2.0] - 2026-12-22

`v1.2.0` is a minor release of Ferrum Nexus on the 1.x line, paired with
published Ferrum Edge `v1.2.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.2.0),
source `409d89d65fa3df52f014e669d43735337dbd9865`, image
`ferrumedge/ferrum-edge:v1.2.0@sha256:c9bc8fad24a31737db1e265c99f166a2ea313beea39e2bccb1d15ce374af7add`)
and signed contract release `contracts-edge-1.2.0`
(`119cafd9bb306fb0bad461cd97b5189134538935`). It adds no schema migrations. From `v1.1.0` on
Edge `v1.1.0`, back up Nexus and Edge together, upgrade Edge in place (control
plane first, then every data plane in the same window), run the migrate
command and start Nexus; see
[Upgrading to Edge v1.2.0](docs/operations.md#upgrading-to-edge-v120), which
lists what to check first. The entries marked **Upgrade note** below refuse
input that `v1.1.0` accepted.

### Changed

- **Requires Ferrum Edge `v1.2.0`.** Pinned Ferrum Edge `v1.2.0`
  (`409d89d65fa3df52f014e669d43735337dbd9865`) in `release/compatibility.env`
  and re-vendored `contracts/ferrum-contracts/` from `contracts-edge-1.2.0`
  (`119cafd9bb306fb0bad461cd97b5189134538935`, 157 pinned files). No contract schema has a new
  major, and the shapes Nexus reads and the plugin configs it writes are
  unchanged. The mock gateway and the acceptance suite now also hold Edge's
  `backend_path` rule: no query, fragment or whitespace. The base paths Nexus
  derives from an upstream URL already follow it.
  **Upgrade note:** Edge `v1.2.0` refuses configurations and requests that
  `v1.1.0` accepted. The ones that concern a portal are listed under
  [Upgrading to Edge v1.2.0](docs/operations.md#upgrading-to-edge-v120).
- **`168.63.129.16` is refused as a private upstream.** Edge `v1.2.0` counts this
  Azure platform address as private when it serves public backends only, so
  Nexus now refuses it when an API is published or its upstream changes, also
  when a host name resolves to it or an IPv6 address carries it. The
  neighbouring addresses stay public. **Upgrade note:** an API with that
  upstream needs `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` on Nexus and the address
  in `FERRUM_BACKEND_ALLOW_CIDRS` on the gateway.
- The **Usage** card names the backend a circuit breaker guards, because Edge
  `v1.2.0` reports it for the direct proxies Nexus writes.
- **An email sender is refused by Nexus's own grammar, whatever Nodemailer reads.**
  `NEXUS_EMAIL_FROM` and the stored From address are now checked by that grammar alone before
  Nodemailer's parser is consulted as a second check, so a Nodemailer update can no longer make
  Nexus accept a sender it refused: Nodemailer 10.6.7 reads `a .b@acme.example` as
  `a.b@acme.example`, which 10.6.6 and earlier read as another mailbox, and with the old check a
  lock refresh would have started accepting it. The grammar refuses spellings mail software
  disagrees on: whitespace or a comment around the address's `@` or one of its dots
  (`portal @ example.com`, `portal(x)@example.com`, `portal@example .com`), an obsolete local part
  of several words with a quoted one (`"desk ops".oncall`; SMTP carries only a dot-atom or one
  quoted string, so write `"desk ops.oncall"`), and, outside angle brackets, a quoted local part
  that starts with a dot (`".ops"@example.com`; write `<".ops"@example.com>`). Comments and
  whitespace around the address and in the display name are still accepted. Nodemailer is updated
  to 10.6.7 and pinned to that exact version
  ([#889](https://github.com/ferrum-edge/ferrum-nexus/issues/889)). **Upgrade note:** 1.1.0
  accepted most of those spellings (all but whitespace or a comment around a dot of the local
  part, and a quoted word after a dot); check `NEXUS_EMAIL_FROM` and the stored From address
  before upgrading and rewrite such a value as shown. An invalid `NEXUS_EMAIL_FROM` stops startup
  and the migrate command; an invalid stored From address holds mail until it is corrected
  ([Email](docs/operations.md#email)).
- **Email template HTML is rebuilt from a fixed set of elements, attributes and styles.** The HTML
  body of a template, and of a mass email, is now read by a standards-conforming HTML tokenizer,
  checked against a closed list, and mailed as written again from what was checked: names in lower
  case, values quoted, links absolute. Only `http` and `https` links are accepted, and always with
  `//`. HTML with a syntax error is refused instead of being interpreted. The stored template keeps
  the text as typed. The **Email verification** and **Password reset** templates, whose messages
  carry a sign-in link, can now be saved or reset by a `super_admin` only, like the SMTP settings;
  any `admin` can still read them and edit the others
  ([HTML you can use](docs/guides/admin-guide.md#html-you-can-use)). **Upgrade note:** a stored
  template that uses anything outside the list (`srcset`, `data-*` attributes, form elements, a
  style property such as `position`) is no longer sent: Nexus logs a warning and sends the
  built-in one until the template is edited or reset, and a mass email with such HTML is refused
  with `400 VALIDATION_FAILED`. After upgrading, have a `super_admin` review any override of the
  two sign-in link templates, and give that role to whoever maintains them through the API.

### Fixed

- The packaged public-only DNS-rebinding fixture (`e2e/public-only`) matches the pinned Edge
  again. It requires the egress refusal to carry `X-Gateway-Error: connection_failure`, which
  Edge `v1.2.0` sends and `v1.1.0` did not (ferrum-edge/ferrum-edge#7645)
  ([#845](https://github.com/ferrum-edge/ferrum-nexus/issues/845)).
- **A YAML specification is read in time that grows with its size, whatever its shape.** Checking a
  mapping for repeated keys compared every pair of its keys, so a document with one very wide
  mapping (a large example object, say) took far longer to publish or to show than another of its
  size. Repeated keys, aliases, nesting and error positions are now handled in one pass by a single
  reader, used for uploads, stored revisions, the specification in a gateway deployment snapshot and
  the web app's documentation page and publish forms, so all of them agree on what a document says.
  The limits are listed under [`POST /api/apis`](docs/api.md#post-apiapis).

  **Upgrade note:** some YAML documents that were accepted are now `400 SPEC_INVALID`, and a stored
  revision like that is no longer served until a corrected one is uploaded: a mapping with two keys
  that read the same (`200` and `"200"`, of which only the last was kept); more than 2,000 aliases in
  one document (`details.reason: "too_many_aliases"`, now also the reason for an anchor used at more
  than 100 places); and very long runs of blank or comment lines inside deep nesting. JSON documents
  are unaffected.

- **Nexus no longer sends an environment-derived `env.agent` field to MongoDB.** The `mongodb`
  7.10 driver adds `env.agent` to the client metadata of every connection handshake, which the
  database server logs, taking it from the first of a list of environment variables that is set
  (`AI_AGENT`'s own value, or a fixed name for `CLAUDECODE`, `CURSOR_AGENT` and others). The driver
  has no option to leave it out, so Nexus removes those variables from its own process environment
  before it creates the MongoDB client. The handshake metadata Nexus sends is now documented under
  [MongoDB](docs/operations.md#mongodb)
  ([#890](https://github.com/ferrum-edge/ferrum-nexus/issues/890)).
- **A mass email or broadcast with a misspelt or misplaced audience field is refused, not sent to
  everyone.** `POST /api/admin/mass-email` and `POST /api/admin/god/broadcast` dropped audience
  keys they did not know, so `{ "scope": "filtered", "orgId": "…" }` (or `role` for `roles`)
  resolved to every active account, and a filter under `scope: "all"` was ignored. Both bodies
  and their audience are now strict: each scope takes only its own fields (`all` none; `filtered`
  `roles`, `status`, `org_id`; `explicit` a non-empty `user_ids`), and anything else is
  `400 VALIDATION_FAILED` naming the field, before anything is resolved, audited or queued. A
  `filtered` audience must also narrow the send with `roles` naming some but not every role, an
  `org_id` or `status: "disabled"`; one that selects every active account is refused, and the
  composer keeps **Send** unavailable until a filter is chosen
  ([#887](https://github.com/ferrum-edge/ferrum-nexus/issues/887)).

  **Upgrade note:** an API client that sent an audience with extra fields, or a `filtered`
  audience meaning every active account, now gets `400`. Send only the fields of the chosen
  scope, and use `{ "scope": "all" }` for every active account.

- **The API catalog moves back to its last page when the page asked for no longer exists.** If the
  catalog shrank between pages (an API retired or unlisted), **Next page** could land past the
  end and show "No APIs found" with the count still above zero and no way back but a reload. It
  now asks for the last page that still exists, showing the loading state meanwhile; an empty
  catalog still says nothing is published
  ([#852](https://github.com/ferrum-edge/ferrum-nexus/issues/852)).
- **Turning an API's AI agents off restores its `routes` gate on the MCP endpoint.** With agents
  on, the gateway's route validator exempts `/<namespace>/<slug>/mcp` so the MCP gateway can claim
  it. Turning agents off rebuilt the validator from the live one and kept that exemption, so with
  no MCP gateway left, requests of any method to that path reached the backend although the spec
  does not declare it (and, once the API was opened with `requestable: false`, without a grant).
  An agents-off rebuild now drops the exemption, and the path answers `400` like any other
  undeclared route. An API already in that state is corrected by its next gateway rebuild, for
  example turning agents on and off again.
- The admin audit log's **Action** filter suggests `access.approve`, an action the portal records.
  It suggested `access_request.approve`, which matches nothing, so the suggested filter found no
  approvals ([#853](https://github.com/ferrum-edge/ferrum-nexus/issues/853)).

- The registration form's **Account type** hint now says administrator roles are granted by a
  super admin. It said "an existing admin", but only a super admin can grant or remove `admin`
  ([#844](https://github.com/ferrum-edge/ferrum-nexus/issues/844)).
- **An OpenAPI document over 2 MiB is refused with `SPEC_INVALID`, as documented.**
  The request schema also capped the document at 2,097,152 _characters_, so an
  ordinary ASCII document one byte over the limit got `400 VALIDATION_FAILED`
  (`too_big`, "characters") on publish, spec replace and spec diff. The
  character cap is gone; the byte check answers `400 SPEC_INVALID` with
  `details: { bytes, limit }` for every document over 2 MiB of UTF-8
  ([#812](https://github.com/ferrum-edge/ferrum-nexus/issues/812)).
- **Messaging a provider about an API with a long name sends.** The dialog suggests the subject
  "Question about <API name>", which for a name of 186 characters or more exceeded the
  200-character subject limit and was refused with `400 VALIDATION_FAILED`, also when the field
  was cleared. The suggestion is now cut to fit without splitting a character, and a typed subject
  over the limit is flagged before sending
  ([#854](https://github.com/ferrum-edge/ferrum-nexus/issues/854)).

- **Security model corrections.** `docs/security.md` now matches the product (behaviour
  unchanged): the capability matrix lists single sign-on settings (readable by any admin,
  changeable only by a super admin) ([#830](https://github.com/ferrum-edge/ferrum-nexus/issues/830));
  `existing_credentials_invalidated: false` after an auth swap is in the `api.update` (or
  `api.retire`) audit row, not the `PATCH` response ([#831](https://github.com/ferrum-edge/ferrum-nexus/issues/831));
  `GET /api/branding` is the one `/api` response that may be publicly cacheable
  ([#833](https://github.com/ferrum-edge/ferrum-nexus/issues/833)); the daily access-request
  budget counts tool requests too ([#834](https://github.com/ferrum-edge/ferrum-nexus/issues/834));
  and redeeming a verification link records an untrusted `verification_link` proof
  ([#842](https://github.com/ferrum-edge/ferrum-nexus/issues/842)).
- `GET /api/branding` no longer lets browsers and shared caches hold an open founder seat. While
  `bootstrap_required` is `true` the response is `Cache-Control: no-store` with no `ETag` (and
  `If-None-Match` never answers `304`), so the sign-in page stops offering the bootstrap
  registration as soon as any instance seats the founder, as the API reference says. A
  bootstrapped portal's branding is still served `public, max-age=…` with an `ETag`
  ([#838](https://github.com/ferrum-edge/ferrum-nexus/issues/838)).
- A provider's **Settings** tab shows an API's rate-limit window when it is not one of the
  presets. An API may set any window from 1 to 86,400 seconds, but the **Window** select offered
  only per second, minute and hour, so a window such as 90 seconds or a day showed blank and could
  not be picked again. The saved window is now listed, labelled ("per 90 seconds", "per day"), and
  kept by unrelated saves ([#855](https://github.com/ferrum-edge/ferrum-nexus/issues/855)).

- The Plugins tab and the provider guide no longer say a saved plugin is "live
  immediately". On a gateway with separate control and data planes each data
  plane applies the change at its next configuration sync, so the tab, the save
  confirmation and the guide now say so, and the **Idempotency keys** card and
  guide explain how to confirm on every data plane that a retry is replayed
  before clients rely on it (#807).

- **A stale single sign-on page no longer undoes another save.**
  `PUT /api/admin/sso` replaces the whole provider list, and the only conflict
  check caught two saves overlapping inside the server, so a page loaded before
  a colleague (or another tab) added a provider removed it on save, with its
  links. `GET /api/admin/sso` now returns a `revision` per part (`policy`,
  `providers`); the web console sends the part each card edits back as
  `expected_revision`, and a part another save changed since is refused with
  `409 CONFLICT`. API clients that omit it keep today's unconditional save
  ([#818](https://github.com/ferrum-edge/ferrum-nexus/issues/818)).
- **A NUL character (U+0000) in a request is a `400`, the same on every database.** No request
  schema refused it, so on PostgreSQL (which cannot store it in text) nearly every endpoint that
  passed a caller's string to the database answered `500 INTERNAL`, unauthenticated registration
  included; on MongoDB every `q=` search did; and MySQL stored it. Every validated request body,
  query and path now refuses it with `400 VALIDATION_FAILED` naming the field (the passwords
  sign-in, registration, reset and profile changes only hash excepted), and an uploaded OpenAPI document containing it anywhere with
  `400 SPEC_INVALID`. A driver refusal of an unstorable character that gets past those checks is
  also answered `400`, not `500`
  ([#857](https://github.com/ferrum-edge/ferrum-nexus/issues/857)).

- **`/api/health` answers `503` while the database hangs.** A database that
  stopped answering without closing its connections (a hung or paused server,
  a network partition that drops packets) held every `/api/health` request
  until the caller gave up, with no `503` and no log line. The database probe
  now has the same deadline as the gateway's, `NEXUS_HEALTH_PROBE_TIMEOUT_MS`
  (default 1.5 s): past it the portal reports `database.status: "down"`, answers
  `503` and logs `Database health check failed`. A probe that arrives while the
  hung query is still outstanding (for up to a minute) waits on it instead of
  sending another ([#816](https://github.com/ferrum-edge/ferrum-nexus/issues/816)).
- A boolean environment variable with an unrecognised value is now refused with
  "`<NAME>` must be one of 1, true, yes, on, 0, false, no, off" instead of "must be true or
  false", which named only two of the eight accepted spellings
  ([#846](https://github.com/ferrum-edge/ferrum-nexus/issues/846)).
- **The consumer revision summary no longer misses three kinds of breaking change.** A `oneOf` or
  `anyOf` added to a request schema now counts as restricting it (it counted as zero alternatives
  becoming two, a widening), and any change to the number of `oneOf` entries is `breaking`
  ([#849](https://github.com/ferrum-edge/ferrum-nexus/issues/849)); an `items` schema one revision
  omits is compared as `items: {}`, so adding `items: { type: string }` to an array is reported
  ([#850](https://github.com/ferrum-edge/ferrum-nexus/issues/850)); and a parameter written with
  `content` instead of `schema` has its schema compared, with a switch between the two reported as
  `breaking` ([#851](https://github.com/ferrum-edge/ferrum-nexus/issues/851)). A media type is
  compared by its own `schema`, the one the gateway enforces; one whose schema cannot be read (a
  `$ref` that cannot be followed and no `schema` beside it) is reported as a `breaking` change
  instead of being skipped.
- **Operations guide corrections.** The outbox section lists the `address-released` and
  `recipient-address-changed` values a `failed` row can carry (nothing was sent, and re-driving
  fails the same way), and the re-drive runbook leaves them out
  ([#839](https://github.com/ferrum-edge/ferrum-nexus/issues/839)). The quota sync-mode runbook
  now shows the `PUT` that writes a plugin config back, with the `expected_proxy_ids` parameter
  Edge v1.1.0 requires on every plugin-config `PUT` or `DELETE`
  ([#840](https://github.com/ferrum-edge/ferrum-nexus/issues/840)).
- **Operations guide and API reference corrections.** Behaviour is unchanged;
  the docs now match it, and new tests pin the claims the test suite can
  exercise:
  - a stored email template the link policy refuses is replaced by the built-in
    template, not dropped (`docs/api.md`,
    [#815](https://github.com/ferrum-edge/ferrum-nexus/issues/815));
  - the single sign-on field table's defaults apply to `NEXUS_OIDC_PROVIDERS`
    only; `PUT /api/admin/sso` takes every field
    ([#817](https://github.com/ferrum-edge/ferrum-nexus/issues/817));
  - a credential rotation's append is unconditional; only its delete carries
    `If-Match` ([#819](https://github.com/ferrum-edge/ferrum-nexus/issues/819));
  - `FERRUM_RATE_LIMIT_REDIS_URL` is validated whenever it is set, in `local`
    mode too ([#821](https://github.com/ferrum-edge/ferrum-nexus/issues/821));
  - under `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` a gateway that guarantees
    public-only egress is still reported as guaranteed
    ([#822](https://github.com/ferrum-edge/ferrum-nexus/issues/822));
  - a stranded proxy from a failed publish blocks a retry of the same slug until
    an operator deletes it
    ([#824](https://github.com/ferrum-edge/ferrum-nexus/issues/824));
  - `restore-gateway` against an unreachable gateway answers
    `502 EDGE_UNAVAILABLE` ([#825](https://github.com/ferrum-edge/ferrum-nexus/issues/825));
  - node-postgres verifies the server certificate for `sslmode=require`; how to
    trust a private CA ([#826](https://github.com/ferrum-edge/ferrum-nexus/issues/826));
  - the key-replacement runbook no longer describes a startup refusal v1 does
    not have ([#827](https://github.com/ferrum-edge/ferrum-nexus/issues/827)).
- **An OpenAPI document with a recursive schema can be enforced at `routes`.** The gateway's
  importer refuses a schema reference cycle (`SchemaReferenceCycle`) even though `routes` checks
  only paths and methods, so publishing such a document at `routes`, or switching it there, failed
  with `400 EDGE_REJECTED_SPEC`. Nexus now gives the gateway only the paths and methods of a
  document with a reference cycle; documents without one are submitted exactly as before, and the
  stored revision and catalog keep the whole document. Agents still need the schemas, so a
  recursive document cannot be offered to agents (documented in known limitations)
  ([#856](https://github.com/ferrum-edge/ferrum-nexus/issues/856)).
- The provider's revision review and rollback comparison now read a path that is
  a Path Item `$ref` through its reference chain, as the gateway and the upload
  checks do. Removing a referenced Path Item is listed as a removed operation
  instead of "the same paths, methods and operations", and replacing an inline
  Path Item with an equivalent reference is no longer listed as a removal. A
  path whose reference cannot be followed makes the comparison incomplete
  (#806).
- **Single sign-on deprovisioning is deployment-wide.** `docs/known-limitations.md` described
  `deprovision_on_access_loss` as a per-provider setting. It is one deployment-wide setting that
  applies to every provider; a provider entry carrying the key is refused
  ([#835](https://github.com/ferrum-edge/ferrum-nexus/issues/835)).
- **Provider guide corrections.** The Usage card's backend states now list all
  five (Healthy and Unavailable were each missing from one place), and only a
  target removed by health checking shows a start time
  ([#813](https://github.com/ferrum-edge/ferrum-nexus/issues/813)). A renamed,
  redefined or removed agent tool is pruned from every active grant's subset;
  only an older request or a revoked grant still counts it as expired
  ([#814](https://github.com/ferrum-edge/ferrum-nexus/issues/814)).
- **An approval blocked by another instance's consumer lease fails after one
  wait and records nothing it did not write.** When another Nexus instance held
  the grantee's consumer lease, an approval (or a tool-subset approval) waited
  the documented 30 s and failed before writing anything, then treated the
  failure as "the ACL group may have landed": its compensation waited out the
  same lease again, so the `409` arrived after about 60 s, and the log and the
  `access.approve_rollback` audit row reported a group that was never sent as
  possibly applied and orphaned. A lease that could not be taken now counts as
  refused before the write: the `409` comes after one wait, nothing is
  compensated, and the request goes back to `pending`
  ([#823](https://github.com/ferrum-edge/ferrum-nexus/issues/823)).
- **`.env.example` no longer says `NEXUS_PUBLIC_URL` is used for CORS.** Nexus serves the web
  app and `/api` from one origin and sets no CORS headers; the variable builds absolute links
  ([#836](https://github.com/ferrum-edge/ferrum-nexus/issues/836)).
- `captcha.secret_set` in `GET /api/admin/settings` now reads `false` when the stored CAPTCHA
  secret cannot be decrypted with the current `NEXUS_SECRET_KEY`, as `smtp.password_set` already
  does, so the post-restore key check in the operations guide fails with the wrong key and the
  settings page prompts for the secret to be re-entered. The server logs a warning at startup,
  and while CAPTCHA is on sign-in and registration still fail closed and log why (at most once a
  minute). A provider change that would keep such a secret is still refused
  ([#832](https://github.com/ferrum-edge/ferrum-nexus/issues/832)).
- **Client guide: the first password reset revokes API credentials.** The guide said credentials
  "normally keep working" after a reset and described revocation only for unverified or
  re-addressed accounts. The first reset of any account revokes them, including one that verified
  its address at registration, because a registration verification link is not a trusted proof.
  The behaviour is unchanged; the guide now says so, and a test pins it
  ([#810](https://github.com/ferrum-edge/ferrum-nexus/issues/810)).
- **Agent tool documentation corrections.** The agent marketplace page and provider guide now
  name JSON-RPC `-32016` (`MCP tool-call rate limit unavailable`), the fail-closed refusal of a
  `tools/call` while the Redis behind the tool budget is unreachable, beside the over-budget
  `-32015` ([#837](https://github.com/ferrum-edge/ferrum-nexus/issues/837)). The provider guide
  and `api.md` no longer give an external or unresolvable reference as the example of a tool
  hashed with the whole document, since Edge refuses such specs; they give an anchor `$ref`, a
  `$dynamicRef` or a schema property named `$id`
  ([#843](https://github.com/ferrum-edge/ferrum-nexus/issues/843)).
- **Architecture and security doc corrections.** The publish write sequence in
  `docs/architecture.md` no longer lists a separate association `PUT`: against
  Edge v1.1.0 the configs are associated when created, so a publish is three
  steps and a `routes` publish never writes `PUT /proxies/{id}`
  ([#828](https://github.com/ferrum-edge/ferrum-nexus/issues/828)). The
  threat model in `docs/security.md` now names every route an anonymous caller
  can read, including the CAPTCHA and single sign-on configuration
  ([#829](https://github.com/ferrum-edge/ferrum-nexus/issues/829)).
- **A sender written with a leading-zero IPv4 literal is sent in plain decimal
  everywhere.** With `NEXUS_EMAIL_FROM=portal@[192.000.002.001]` (or the same
  value in **Admin → Settings → Email**) only `MAIL FROM` carried
  `[192.0.2.1]`; the `From:` header and the `Message-ID` kept
  `[192.000.002.001]`, which mail software such as mailpit cannot parse. The
  header and the `Message-ID` now use the same canonical literal as the
  envelope, as the operations guide says
  ([#820](https://github.com/ferrum-edge/ferrum-nexus/issues/820)).
- With a `FERRUM_ADMIN_JWT_SECRET` that does not match the gateway's, admin health
  (`GET /api/health`, `/api/health/edge`) now says the gateway rejected the Nexus admin
  credentials and names the variable to check, instead of blaming the backend egress pairing
  ("check the configured pairing"). `edge.reason` is unchanged, and anonymous callers still read
  only `unspecified` ([#841](https://github.com/ferrum-edge/ferrum-nexus/issues/841)).
- **A private API's provider routes no longer confirm that it exists.** Another
  provider calling `GET`, `PATCH` or `DELETE /api/apis/:id`, or a route under
  it (`/spec`, `/usage`, `/viewers`, `/revisions`, `/plugins` and the rest),
  for someone else's `private` API got `403 FORBIDDEN`, while an unknown id got
  `404 NOT_FOUND`. It now gets the same `404` as an unknown id, as the catalog
  already answers; `public` and `internal` APIs keep the `403`
  ([#811](https://github.com/ferrum-edge/ferrum-nexus/issues/811)).
- The MongoDB refusal for a held schema migration lock now reads in order: "… holds the MongoDB
  schema migration lock (taken …), so nothing was changed. Wait for it to finish, then run the
  command (or start the server) again. If no migrator is running (one crashed), clear the lock
  with the migrate command and --force-unlock." The `--force-unlock` advice was spliced into the
  middle of the sentence before
  ([#847](https://github.com/ferrum-edge/ferrum-nexus/issues/847)).

## [1.1.0] - 2026-12-07

`v1.1.0` is a minor release of Ferrum Nexus on the 1.x line, paired with
published Ferrum Edge `v1.1.0`
([release](https://github.com/ferrum-edge/ferrum-edge/releases/tag/v1.1.0),
source `2835498fa6b0f270ea3e1110553fed55e2fc3c0c`, image
`ferrumedge/ferrum-edge:v1.1.0@sha256:e1ca062a74e6f5839d5970ee25f6ad1107f93377f4ecc8e49bbc13c6beaf2e09`)
and signed contract release `contracts-edge-1.1.0`
(`d773575ae688a5c66f5a0b36949c52700d8a871c`). It adds no schema migrations. From `v1.0.0` on
Edge `v1.0.1`, back up Nexus and Edge together, upgrade Edge in place (control
plane first, then every data plane in the same window), run the migrate
command and start Nexus; see
[Upgrading to Edge v1.1.0](docs/operations.md#upgrading-to-edge-v110).

### Changed

- **Requires Ferrum Edge `v1.1.0`.** Pinned Ferrum Edge `v1.1.0`
  (`2835498fa6b0f270ea3e1110553fed55e2fc3c0c`) in `release/compatibility.env`
  and re-vendored `contracts/ferrum-contracts/` from `contracts-edge-1.1.0`
  (`d773575ae688a5c66f5a0b36949c52700d8a871c`, 156 pinned files). The contracts change only their
  Edge provenance, `edge_release` and description text: no schema major,
  vocabulary value or wire shape changes, and Edge's Admin API is unchanged
  from `v1.0.1`. Edge `v1.1.0` refuses a request that repeats a configured
  query credential; the `key_auth` and `jwt_auth` configs Nexus writes read
  their credential from a header, so the APIs it publishes are unaffected.
- Pushing a `v*` release tag now runs the **Release** workflow, which verifies
  the tag against the manifests, lockfile and compatibility record and a green
  `CI` run on `main`, runs the build, test and verbatim quickstart checks, and
  publishes the GitHub Release from this changelog (#784).

### Fixed

- **The email sender must be one valid mailbox**. Admin → Settings →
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
  line (#789, #792).

  **Upgrade note:** check `NEXUS_EMAIL_FROM` and the stored From address before
  upgrading. See
  [Email](docs/operations.md#email) in the
  operations guide.

- **Public-upstream IP classifier matches Ferrum Edge.** Aligned Nexus's IPv4
  and IPv6 egress checks with Ferrum Edge's `ferrum-private-reserved-v1`
  classifier: narrowed `192.0.0.0/16` blocking to non-global `192.0.0.0/24`
  (admitting globally reachable `192.0.0.9` and `192.0.0.10`) plus
  `192.0.2.0/24`, and refused `192.88.99.0/24`, `198.51.100.0/24`,
  `203.0.113.0/24`, `100::/64`, `100:0:0:1::/64`, `2001:db8::/32`, deprecated
  6to4 (`2002::/16`), and non-global `2001::/23` (while admitting global
  exceptions) (#797, #803).
- **CORS and WebSocket origin validation matches Ferrum Edge.** Publishing
  routes and WebSocket origin mirroring now validate exact
  `http(s)://host[:port]` origins, wildcard subdomains (`*.example.com`), and
  Edge's 512 UTF-8 byte per-origin ceiling up front, returning
  `400 VALIDATION_FAILED` for malformed or oversized origins instead of failing
  at the gateway with `502 EDGE_ERROR` (#798, #803).
- The server test suite passes on Debian-based Linux images, where the H1
  admin transport test's fixture bound `::1` while the client dialled
  `127.0.0.1` (#788, #791; test-only).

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
  namespace must stay in GitForgeOps `shared` mode (#790, #795; GitForgeOps
  side: ferrum-edge/ferrum-edge-git-forge-ops#808).
- The README "Docker" recipe and `docs/operations.md` §3 "Single container"
  state that the gateway must run with `FERRUM_BACKEND_ALLOW_IPS=public` (or
  Nexus with `NEXUS_ALLOW_PRIVATE_UPSTREAMS=true`), put Nexus and the gateway
  on a shared Docker network, and set `FERRUM_GATEWAY_PUBLIC_URL`, so a
  publish no longer fails with `502 EDGE_ERROR` `backend_egress_unverified`
  (#785, #793).
- The getting-started namespace-mismatch walkthrough shows `active: null`,
  which a namespace-scoped portal token always sees, and how to read the
  gateway's `FERRUM_NAMESPACE` with `docker inspect` (#786, #794).
- The README, getting-started guide and CONTRIBUTING list Python 3 and `make`
  (or Visual Studio Build Tools on Windows) as `npm install` prerequisites,
  give an install without build tools, and state the glibc floor of the
  SQLite prebuilds (#787, #796).
- `docs/api.md` documents the rate-limit entries for
  `POST /api/organizations` and `PATCH /api/organizations/:id` and clarifies
  `CorsConfig` origin syntax, the 512 UTF-8 byte ceiling, wildcard-only
  WebSocket mirroring behavior, and Nexus vs. Edge wildcard validation
  boundaries; `docs/security.md` updates `GET /api/apis/:id/usage` rate-limit
  keying from IP to account and aligns the documented refused IP literal ranges
  with `ferrum-private-reserved-v1` (#797, #798, #799, #803).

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
