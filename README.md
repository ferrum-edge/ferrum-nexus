<p align="center">
  <img src="docs/ferrum_nexus.png" alt="Ferrum Nexus" width="300" />
</p>

<h1 align="center">Ferrum Nexus</h1>

<p align="center">
  <a href="https://github.com/ferrum-edge/ferrum-nexus/actions/workflows/ci.yml"><img src="https://github.com/ferrum-edge/ferrum-nexus/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/ferrum-edge/ferrum-nexus/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue" alt="License" /></a>
  <img src="https://img.shields.io/badge/node-22.22.2%20%7C%2024.15.0%20%7C%2026.0.0-brightgreen" alt="Supported Node minima: 22.22.2, 24.15.0, 26.0.0" />
  <img src="https://img.shields.io/badge/TypeScript-strict-blue" alt="TypeScript" />
</p>

Ferrum Nexus is the multi-user developer portal in front of
[Ferrum Edge](https://github.com/ferrum-edge/ferrum-edge).

- **Ferrum Edge** owns proxies, upstreams, plugins, consumers, credentials and
  runtime gateway behavior.
- **Ferrum Nexus** owns portal accounts, approvals, messaging, notifications,
  branding, audit history, request state and the API catalog.

The browser never calls the Ferrum Edge Admin API. Every gateway change goes
through the Nexus backend, which checks roles and ownership and writes an audit
row before calling Edge.

> Required Notice: Copyright Ferrum Edge LLC (https://github.com/ferrum-edge)

## Development status

The [releases page](https://github.com/ferrum-edge/ferrum-nexus/releases) lists every release,
and the [release notes](docs/release-notes.md) give each one's supported Ferrum Edge release,
upgrade steps and known limitations. `v1.0.0` pairs with Ferrum Edge `v1.0.1`
(`contracts-edge-1.0.1`), pinned in [`release/compatibility.env`](release/compatibility.env).

**Versioning.** Nexus follows [semantic versioning](https://semver.org/). From `1.0.0` onward,
an incompatible change to the documented `/api` surface or to configuration ships only in a new
major release, after a deprecation named in the release notes; surfaces documented as preview are
excluded. Each release supports exactly one Ferrum Edge release, recorded in its
[compatibility record](release/compatibility.env). Security support is in
[SECURITY.md](SECURITY.md), and the standing limits are in
[known limitations](docs/known-limitations.md).

The supported Node range is `^22.22.2 || ^24.15.0 || >=26.0.0`.
Node 22 remains supported; older Node 22/24 patches and Node 23/25 are excluded.

- **Upgrades.** From `1.0.0` onward, a release upgrades the database the previous release
  left in place with forward-only schema migrations; downgrades are not supported. Pre-1.0
  SQL databases (including `v0.6.0`'s two-column `schema_migrations` ledger on SQLite,
  PostgreSQL and MySQL) cannot be opened or upgraded in place — start Nexus against a fresh,
  empty database instead (a `v0.6.0` MongoDB database remains readable). A new, empty
  database is created at first start. An existing database is never changed by startup: the
  migrate command upgrades it, and the server refuses to start while migrations are pending.
  Stop Nexus and back up Nexus and Ferrum Edge together before every upgrade: that
  backup is the way back. See
  [schema and upgrades](docs/operations.md#schema-and-upgrades) and
  [backup and restore](docs/operations.md#5-backup-and-restore).

## Features

- **API clients** register, verify their email, reset a forgotten password,
  browse the catalog with rendered OpenAPI docs, request access with a
  justification, issue and rotate gateway credentials, message providers, and
  get email and in-app notifications.
- **API providers** publish OpenAPI specs (each one becomes a Ferrum Edge
  proxy), choose whether an API needs an access request, approve, deny or
  revoke access, edit runtime settings (rate limit, auth plugin, access policy,
  CORS, upstream), message clients, and create test consumers for their own
  APIs.
- **Portal admins** configure CAPTCHA, branding, email and templates, send mass
  email, manage users, APIs and grants, read the audit log, and use **god
  mode** to revoke a grant, delete an API, disable a user or broadcast to users.
- **Gateway mapping.** Each identity gets one Ferrum consumer: an account
  (`nexus-user-<id>`) or one of its **applications** (`nexus-app-<id>`). An
  approval adds the ACL group `nexus:api:<api_id>:approved` to that consumer
  and a revocation removes it. Each requestable API has an `access_control`
  plugin that allows only that group.
- **Applications** keep one account's integrations apart. Each has its own
  approved APIs and credentials, so two applications of the same owner cannot
  call each other's APIs. Account-level access remains the default.

## Screenshots

Captured from a portal seeded with demo data, running against a mock Ferrum
Edge Admin API. Dark theme; a light theme ships too.

<p align="center">
  <img src="docs/screenshots/catalog.png" alt="API catalog showing every published API with its access status" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/api-docs.png" alt="Rendered OpenAPI documentation for a published API" />
      <sub><b>Rendered OpenAPI docs</b> — every operation, parameter and schema, straight from the published spec, with the invoke URL beside it.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/access-requests.png" alt="A provider reviewing a pending access request" />
      <sub><b>Access requests</b> — providers approve or deny with a note; an approval becomes an ACL grant on the gateway consumer.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/provider-overview.png" alt="Provider view of an API with usage read from the gateway" />
      <sub><b>Provider overview</b> — the configured listen path, upstream and rate limit beside usage read straight from the gateway; Nexus stores no metrics of its own.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/credentials.png" alt="A client's gateway credentials" />
      <sub><b>Credentials</b> — show-once API keys, basic auth and JWT secrets that clients issue, rotate and revoke themselves; a rotation returns the new secret once and retires the old one in the same operation.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/messages.png" alt="A message thread between a client and a provider about an API" />
      <sub><b>Messaging</b> — client ↔ provider threads tied to an API, platform threads with the admins, bell notifications and broadcasts.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/admin-settings.png" alt="Admin branding settings with a live preview" />
      <sub><b>White-label branding</b> — portal name, logo, colours, typeface, radius and sidebar style, with the portal shell previewed in both themes as you edit; the sign-in layout is configurable too.</sub>
    </td>
  </tr>
</table>

## Architecture

```
Browser
  |
  | HTTPS (same-origin)
  v
Ferrum Nexus SPA (web/)
  |
  | Session cookie + CSRF
  v
Ferrum Nexus BFF (server/)  -->  SMTP / Email provider
  |                          \-> Nexus DB (PG / MySQL / SQLite / Mongo)
  |
  +--> Ferrum Edge Admin API (server-side only, JWT-protected)
```

See [`docs/architecture.md`](docs/architecture.md) for the full design.

## Quickstart

Read
[Installing dependencies](docs/getting-started.md#installing-dependencies)
first: when npm runs `better-sqlite3`'s install step, as the npm bundled with
Node 22.22.2, 24.15.0 and 26.14.0 does, `npm install` needs node-gyp's build
tools (Python 3, plus `make` on Linux and macOS or Build Tools for Visual Studio
2022 on Windows), and on glibc Linux SQLite's prebuilt binary needs glibc 2.34
and GCC 11's `libstdc++` or later at run time.

```bash
# Node ^22.22.2 || ^24.15.0 || >=26.0.0 (see .nvmrc)
npm install

cp .env.example .env
# edit .env — at minimum set NEXUS_SECRET_KEY and FERRUM_ADMIN_JWT_SECRET
# (both at least 32 characters; FERRUM_ADMIN_URL defaults to http://127.0.0.1:9000)
```

`.env.example` ships production defaults. For a local stack over plain
`http://`, also change these keys in `.env` (they already exist in the file);
[Getting started, step 3](docs/getting-started.md#3-set-up-ferrum-nexus) explains
each one:

```bash
# The session cookies are Secure unless NEXUS_COOKIE_SECURE=false, and curl and
# some browsers do not send Secure cookies over plain http. Production keeps
# them Secure and serves https.
NEXUS_ENV=development
NEXUS_COOKIE_SECURE=false
# Publishing refuses loopback and private-range upstreams unless this is true.
# Leave it false wherever providers are not fully trusted.
NEXUS_ALLOW_PRIVATE_UPSTREAMS=true
# The gateway's proxy listener; without it every API's invoke_url is null.
FERRUM_GATEWAY_PUBLIC_URL=http://127.0.0.1:8000
```

Then create the schema and start:

```bash
npm run migrate   # builds shared, then creates or upgrades the database schema
npm run dev       # backend :8787, web :5173
```

Open <http://127.0.0.1:5173>. The backend listens on `http://127.0.0.1:8787`.

- Both commands read the repo-root `.env`. Variables already exported in the
  shell win over the file.
- A relative `NEXUS_SQLITE_PATH` resolves from `server/`, where the workspace
  scripts run, so the default database is `server/data/nexus.sqlite`.
- The Vite dev server listens on `NEXUS_WEB_PORT` (alias `VITE_DEV_PORT`) and
  proxies `/api` to `NEXUS_API_PROXY_TARGET`, or to `NEXUS_PORT` when that is
  unset. A port that is already taken fails the start instead of moving to the
  next free one.

To run a second clone beside a stack that already holds 5173/8787, give that
checkout's `.env` its own ports and SQLite file:

```bash
NEXUS_PORT=8788
NEXUS_WEB_PORT=5175
NEXUS_PUBLIC_URL=http://127.0.0.1:5175
NEXUS_SQLITE_PATH=./data/nexus-b.sqlite
```

If the second stack does not share the first gateway, give it its own Edge
namespace and gateway ports too.

The first account to register becomes the `super_admin`. While the portal has
no active super admin, registration requires a **bootstrap token**. Set
`NEXUS_BOOTSTRAP_TOKEN` (at least 16 characters), or leave it blank and copy
the token the server prints at startup:

```
FIRST-RUN BOOTSTRAP: this portal has no super_admin yet.
...
    2f6c1b…  ← paste this into the form's "Bootstrap token" field
```

A generated token changes on every restart and differs per instance, so set
`NEXUS_BOOTSTRAP_TOKEN` when you run more than one instance.

### Locked out by CAPTCHA

CAPTCHA is configured in **Administration → Settings** and fails closed: a
wrong site key or an unreachable vendor blocks every password login, including
the super admin's. To prevent that, saving a CAPTCHA configuration requires
solving its challenge first.

If a portal is stuck anyway, restart the server with
`NEXUS_CAPTCHA_ENFORCEMENT=disabled`. Sign-in and registration then skip the
challenge without changing the stored setting. Fix the configuration, remove
the variable and restart. The server prints a banner at startup while the
variable is set, and every session it admits is audited. Full runbook:
[`docs/operations.md`](docs/operations.md#recovering-a-portal-locked-out-by-captcha).

## Database

PostgreSQL, MySQL, SQLite and MongoDB share one logical schema with string
UUID keys. Choose the driver in `.env`:

```bash
NEXUS_DB_DRIVER=sqlite      # default; NEXUS_SQLITE_PATH=./data/nexus.sqlite
NEXUS_DB_DRIVER=postgres    # NEXUS_DB_URL=postgres://...
NEXUS_DB_DRIVER=mysql       # NEXUS_DB_URL=mysql://...
NEXUS_DB_DRIVER=mongodb     # NEXUS_DB_URL=mongodb+srv://...
```

MongoDB must be a replica set: Nexus needs multi-document transactions and
refuses to start against a standalone server unless
`NEXUS_DB_ALLOW_STANDALONE=true` (development only). See
[`docs/operations.md`](docs/operations.md).

## Docker

This runs the portal against the gateway from
[Getting started, step 2](docs/getting-started.md#2-start-a-ferrum-edge-gateway)
(container `ferrum-edge`, with `FERRUM_ADMIN_JWT_SECRET` still exported). Nexus
joins a shared Docker network and reaches the gateway's Admin API by container
name. The gateway's own port bindings from that step are unchanged and stay on
host loopback (`127.0.0.1`). By default Nexus publishes only to a
gateway that proves it reaches public backend addresses only, so **add
`-e FERRUM_BACKEND_ALLOW_IPS=public` when you start that gateway** (the Compose
example below sets it too). Without it, `/api/health` reports `degraded` (an
admin session sees `edge.reason: "backend_egress_unverified"`) and publishing
a valid API fails with `502 EDGE_ERROR`.

```bash
docker network create ferrum-nexus
docker network connect ferrum-nexus ferrum-edge
docker build -t ferrum-nexus -f docker/Dockerfile .
docker run --rm -p 127.0.0.1:8787:8787 \
  --network ferrum-nexus \
  -e NEXUS_SECRET_KEY=$(openssl rand -hex 32) \
  -e NEXUS_PUBLIC_URL=http://127.0.0.1:8787 \
  -e NEXUS_COOKIE_SECURE=false \
  -e FERRUM_ADMIN_URL=http://ferrum-edge:9000 \
  -e FERRUM_ADMIN_ALLOW_INSECURE_HTTP=true \
  -e FERRUM_ADMIN_JWT_SECRET="$FERRUM_ADMIN_JWT_SECRET" \
  -e FERRUM_GATEWAY_PUBLIC_URL=http://127.0.0.1:8000 \
  ferrum-nexus
```

To publish private upstreams on purpose instead, keep the gateway's default
egress mode and add `-e NEXUS_ALLOW_PRIVATE_UPSTREAMS=true` to the portal (see
[backend egress admission](docs/operations.md#backend-egress-admission-and-the-public-only-guarantee)).
Nexus still refuses an upstream on a gateway host, `ferrum-edge` here, whatever
the port. Run a private backend as its own container on the `ferrum-nexus`
network and use its name as the upstream host.

- Both secrets must be at least 32 characters, or the server refuses to start.
  `FERRUM_ADMIN_JWT_SECRET` must also match the gateway's; a mismatch does not
  prevent startup, but gateway operations fail authentication.
- `FERRUM_ADMIN_ALLOW_INSECURE_HTTP=true` is required for a plain `http://`
  Admin API URL on any host other than loopback.
- `NEXUS_COOKIE_SECURE=false` is for plain-http local use only. Behind TLS,
  set `NEXUS_PUBLIC_URL` to the `https://` origin and drop it.
- The container listens on `0.0.0.0`, so publish the port on loopback as shown
  rather than `-p 8787:8787`, which exposes it on every host interface.
- `FERRUM_GATEWAY_PUBLIC_URL` is the origin of the gateway's proxy listener as
  API clients reach it. Nexus appends each API's listen path to it to build the
  API's `invoke_url`, unless a **Gateway** URL saved in the admin settings takes
  precedence. With neither, `invoke_url` is `null`.
- Nexus refuses an upstream on any gateway host: the saved Gateway URL,
  `FERRUM_GATEWAY_PUBLIC_URL` and `FERRUM_ADMIN_URL`. Every one of those host
  names must resolve inside the container, or a publish that reaches that check
  fails with `400 SPEC_INVALID` (`details.reason: "gateway_unresolvable"`).
- Without a volume on `/app/data`, the SQLite database is lost with the
  container.

The bootstrap token is printed to the container log (`docker logs`). Pass
`-e NEXUS_BOOTSTRAP_TOKEN=…` to choose it instead.

### Full stack with Compose

The Compose example runs Nexus, PostgreSQL and Ferrum Edge. The
[compatibility record](release/compatibility.env) selects the Edge image by
digest, the same image CI tests for that checkout. The Nexus image is built from
your checkout, so check out a published release tag from the
[releases page](https://github.com/ferrum-edge/ferrum-nexus/releases) first
(for example, `git checkout --detach v1.0.0`).

The four secrets and the Edge image are required. Keep the secrets stable for
the life of the stack: store them in a secret manager instead of generating new
ones on restart. Run from the repository root. The [verbatim quickstart gate](docs/release-notes.md#release-step) runs this exact
block in a clean runner before each release is published (and can be run on demand
for earlier tags):

<!-- compose-quickstart:start -->

```bash
cp docker/docker-compose.example.yml docker-compose.yml
set -a
. ./release/compatibility.env
set +a
export NEXUS_SECRET_KEY=$(openssl rand -hex 32)
export NEXUS_DB_PASSWORD=$(openssl rand -hex 16)
export FERRUM_ADMIN_JWT_SECRET=$(openssl rand -hex 32)
export FERRUM_BASIC_AUTH_HMAC_SECRET=$(openssl rand -hex 32)
docker compose up -d
```

<!-- compose-quickstart:end -->

The portal is at <http://127.0.0.1:8787> and the gateway's proxy listener at
<http://127.0.0.1:8000>. `docker compose logs nexus` shows the bootstrap token.
Next, follow the [getting-started walkthrough](docs/getting-started.md) to
publish an API and call it through Edge. Before production, read
[operations](docs/operations.md) for TLS, backups, upgrades and the
single-active-writer model.

## Contracts

Cross-repo contracts — shared vocabularies, JSON schemas and fixtures — live in the org
[ferrum-contracts](https://github.com/ferrum-edge/ferrum-contracts) store. Nexus vendors the
Ferrum Edge vocabularies it speaks under
[`contracts/ferrum-contracts/`](contracts/ferrum-contracts/), pinned by the tag on the first
line of `PIN` and per-file SHA-256 in
[`contracts/ferrum-contracts/PIN`](contracts/ferrum-contracts/PIN), in the format ferrum-contracts
[`docs/consumer-pins.md`](https://github.com/ferrum-edge/ferrum-contracts/blob/main/docs/consumer-pins.md)
defines. The `shared` contract test parses `PIN` strictly, fails on any vendored file without a
row (or a row without a file, or a symbolic link), verifies every digest and checks Nexus's local
names against the vendored vocabularies; the vendoring and bump procedure is in
[`CONTRIBUTING.md`](CONTRIBUTING.md). The read-only
[service-manifest preview](docs/service-manifest-preview.md)'s shared v1 schema and fixtures are
rows of the same `PIN`.
A shared contract changes in ferrum-contracts first and is then re-vendored here — never edited
locally.

## Documentation

Start here:

- [`docs/getting-started.md`](docs/getting-started.md) — end-to-end walkthrough:
  stand up a gateway, publish an API, approve access, and call it with an
  issued credential.

Guides by role:

- [`docs/guides/client-guide.md`](docs/guides/client-guide.md) — consuming APIs.
- [`docs/guides/provider-guide.md`](docs/guides/provider-guide.md) — publishing
  APIs and reviewing access requests.
- [`docs/guides/admin-guide.md`](docs/guides/admin-guide.md) — running the
  portal.

Reference:

- [`docs/architecture.md`](docs/architecture.md) — design rationale, module
  layout, and trust boundaries.
- [`docs/api.md`](docs/api.md) — Nexus backend REST API reference.
- [`docs/operations.md`](docs/operations.md) — running, scaling, backup,
  key rotation, and observability.
- [`docs/security.md`](docs/security.md) — threat model and hardening.
- [`docs/contributing.md`](docs/contributing.md) → [`CONTRIBUTING.md`](CONTRIBUTING.md)

## License

Ferrum Nexus is dual-licensed:

- [PolyForm Noncommercial 1.0.0](LICENSE) for personal, research,
  educational, and nonprofit use.
- [Commercial License](LICENSE-COMMERCIAL.md) for commercial use.

See [`SECURITY.md`](SECURITY.md) to report security issues.
