# Ferrum Nexus — release notes

`v1.7.0` is a minor release of Ferrum Nexus on the 1.x line. It pairs with Ferrum Edge `v1.7.0`
(`contracts-edge-1.7.0`), recorded in
[`release/compatibility.env`](../release/compatibility.env). The README quickstart,
the Compose example, the getting-started walkthrough and the real-stack `acceptance`
CI job all read that record, so every one of them runs the same gateway build.

**Before you upgrade:** an email is now `failed` when no outcome is recorded for the last
of its five attempts, for example because the server crashed. It is not sent again until
you re-queue it by hand. This includes emails that `v1.6.0` left queued after five
attempts. `v1.6.0` retried them without limit, which could send them many times. See
[The email outbox](operations.md#6-the-email-outbox).

What is new:

- The limit of five attempts covers every email, also one whose attempts ran out of time
  while they waited for the database.
- A mass email that fails part-way says how many messages this attempt queued, and how to
  retry it without queueing anyone twice.
- Edge `v1.7.0` reads more of AI requests and answers in its AI plugins, and fixes a
  security problem in two of them that Nexus does not configure.

Full change history is in [CHANGELOG.md](../CHANGELOG.md). Earlier pre-1.0 release
notes remain at their respective git tags.

## Supported combination

| Component      | Version                                | Pinned as                                                                                                         |
| -------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Ferrum Nexus   | `v1.7.0`                               | Build `docker/Dockerfile` from the `v1.7.0` tag                                                                   |
| Ferrum Edge    | `v1.7.0`                               | `ferrumedge/ferrum-edge:v1.7.0@sha256:e64576587891c0a674c8c998f2ad932443ecb86c7e76eb40bafa4fdc15c2da69`           |
| Node.js        | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0` | Source installs; the image uses a digest-pinned Node 22 base                                                      |
| Nexus database | PostgreSQL 17 (Compose sample)         | Also supported: SQLite, MySQL, MongoDB replica set — see [schema and upgrades](operations.md#schema-and-upgrades) |

- **Other Edge versions are unverified.** Each Nexus build is tested only against the
  Edge release pinned in [`release/compatibility.env`](../release/compatibility.env).
- **No prebuilt Nexus image.** Releases are tagged source builds: the Dockerfile uses a
  digest-pinned Node 22 base in both stages and `npm ci` against the committed lockfile.
  Record the local image ID you build with each deployment.

## Install

From a clean shell, with Docker Compose v2 and `openssl`, check out the release you
want to run, then run the README's full-stack block, exactly as written:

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

Save the four secrets in a secret manager before going further: a restart or restore
needs the same values. The portal is at <http://127.0.0.1:8787> and
`docker compose logs nexus` prints the first-run bootstrap token. The
[getting-started walkthrough](getting-started.md) continues from there to a published
API and an authenticated request through the gateway.

## Schema and upgrades

- **From any earlier 1.x release: an in-place upgrade.** Stop Nexus, back up Nexus and
  Edge together, upgrade Edge (control plane, then every data plane, in one window), run
  the `v1.7.0` migrate command, and start Nexus; see
  [Upgrading to Edge v1.7.0](operations.md#upgrading-to-edge-v170). On the Compose stack,
  build the new Nexus image: `docker compose up -d` does not
  ([Upgrading the Compose stack](operations.md#upgrading-the-compose-stack)).
- **No new schema migration.** From `v1.6.0`, the migrate command changes nothing and Edge
  uses its database as is.
- **From `v1.5.0` or earlier, the migrate command has work to do.** It adds the index of
  `v1.6.0`, and from `v1.4.0` or earlier also the two migrations of `v1.5.0`. The server
  refuses to start on the database until then. The time, locks and disk space are described
  for [v1.6.0](operations.md#migrations-in-v160) and
  [v1.5.0](operations.md#migrations-in-v150).
- **Going back.** `v1.6.0` of both products still opens the databases, so going back to it
  works without a restore. Downgrades are still not supported: if it does not work as
  before, restore the backup.
  `v1.5.0` and the earlier 1.x releases refuse the Nexus database, so going back to them
  needs the backup ([Rolling back from v1.7.0](operations.md#rolling-back-from-v170)).
- **AI plugins that you added on the gateway.** Edge `v1.7.0` reads more of AI requests and
  answers, so their rules can match more. Nexus configures nothing that this affects.
  Check your own plugins before you upgrade.
- **Check also when upgrading from `v1.5.0`.** Edge has refused some mesh, Istio and
  HTTPRoute resources, plugin settings in FIPS mode, and AI and gRPC-Web requests since
  `v1.6.0`. Nexus configures none of these.
  [Upgrading to Edge v1.6.0](operations.md#upgrading-to-edge-v160) lists each check.
- **From `v1.4.0` or earlier, Edge migrates its database too.** The first Edge `v1.7.0`
  gateway that starts on it adds the index of Edge `v1.5.0`, and Edge `v1.4.0` refuses the
  database after that. Back up Edge's database itself, not only its `GET /backup` export.
- **Check also when upgrading from `v1.2.0`.** Edge has refused some malformed messages,
  incomplete backend responses and backups since `v1.2.1` to `v1.4.0`, and reports some
  failures under another `error_class`: update your alerts. Nexus has counted the 2,000
  characters of an upstream URL after normalization too since `v1.4.0`.
  [Upgrading to Edge v1.4.0](operations.md#upgrading-to-edge-v140) lists each check.
- **Check also when upgrading from `v1.1.0`.** Edge has refused more configurations since
  `v1.2.0`. Nexus has refused some email sender spellings since `v1.2.0`
  ([Email](operations.md#email)), sends the built-in email in place of a stored template with
  HTML outside [the supported set](guides/admin-guide.md#html-you-can-use), and refuses YAML
  specifications with repeated keys and mass-email audiences with fields outside their
  scope. [Upgrading to Edge v1.2.0](operations.md#upgrading-to-edge-v120) lists each check.
- **Frozen 1.0 baseline and forward-only migrations.** Each backend has one frozen base
  schema (`server/src/db/schema/base.sql`, `base.pg.sql`, `base.mysql.sql`, and
  `BASE_INDEXES` in the MongoDB adapter). Every schema change ships as a numbered
  forward migration in `server/src/db/migrations/` and `MONGO_MIGRATIONS`.
- **Pre-1.0 SQL databases require a fresh database.** Pre-1.0 SQL databases (including
  `v0.6.0`'s two-column `schema_migrations` ledger on SQLite, PostgreSQL and MySQL)
  cannot be opened or upgraded in place by this build. Follow
  [Upgrading Nexus](operations.md#upgrading-nexus) before changing Edge (deployments on
  `v0.5.2` or earlier must move to `v0.6.0` on Edge `v0.9.20` first; `v0.6.0` SQL
  deployments back up Nexus and Edge together, start Nexus against a fresh, empty SQL
  database, and handle previous portal resources in the Edge namespace), then follow
  [Upgrading to Edge v1.7.0](operations.md#upgrading-to-edge-v170). A `v0.6.0` MongoDB
  database remains readable.
- **Migrate command vs. server startup.** Server startup creates the schema in an empty
  database, and refuses to start against an existing database while migrations are
  pending. Apply upgrades once with every Nexus instance stopped using
  `node server/dist/db/migrate-cli.js` (`npm run migrate` from a checkout). See
  [schema and upgrades](operations.md#schema-and-upgrades).
- **Downgrades are not supported.** Back up Nexus and Edge together before every
  upgrade; roll back by restoring that paired backup into the release that wrote it.

## Operations

- **Persistence and secrets.** Retain the PostgreSQL `pgdata` and Edge `ferrumdata`
  volumes together. Keep `NEXUS_SECRET_KEY`, `FERRUM_ADMIN_JWT_SECRET`,
  `FERRUM_BASIC_AUTH_HMAC_SECRET` and the database password stable across restarts and
  restores, and store them outside the source tree. Recovery journals are encrypted
  under `NEXUS_SECRET_KEY` and take part in its key rotation.
- **Backup and restore.** Back up Nexus and Edge together, as one point in time,
  following the [backup and restore runbook](operations.md#5-backup-and-restore).
  Without an Edge backup, show-once credentials must be re-issued.
- **TLS.** The sample binds the portal and the gateway listener to loopback for local
  HTTP. For a network deployment, terminate TLS at a trusted reverse proxy, set
  `NEXUS_PUBLIC_URL` to the HTTPS origin and `NEXUS_COOKIE_SECURE=true`, configure
  trusted proxies, and keep the Edge Admin API private. See
  [TLS operations](operations.md#4-running-behind-tls-and-a-reverse-proxy).
- **Topology.** Run one active Nexus writer. An active/passive standby must serve no
  requests and run no gateway-mutating background work until it is promoted.
  Active-active Nexus is unsupported; see
  [supported topologies](operations.md#supported-topologies).

## Known limitations

See [known limitations](known-limitations.md) for the current standing limits.

## Release step

1. Merge the release preparation PR (updating `package.json`, the workspace manifests,
   `package-lock.json` via `npm install --package-lock-only`, `release/compatibility.env`,
   `CHANGELOG.md`, and this file) and require every check, `acceptance` included, to pass
   on the merge commit on `main`.
   If the release ships a new schema migration, the PR also copies its entry from
   `server/src/db/migration-manifest.ts` to `RELEASED_MIGRATIONS` in
   `server/src/db/frozen-baseline.test.ts`.
2. Push an annotated version tag at that verified merge commit SHA
   (`git tag -a v<version> -m "Ferrum Nexus v<version>" <merge-commit-sha>` and
   `git push origin v<version>`). The tag
   must follow lowercase `v<major>.<minor>.<patch>` (optionally `-<prerelease>` with
   valid lowercase SemVer prerelease identifiers; `+build` metadata, uppercase letters,
   and a `.lock` suffix are rejected), pass `git check-ref-format refs/tags/v<version>`,
   and match `package.json`, every workspace manifest, `package-lock.json`, and
   `NEXUS_RELEASE_TAG` in `release/compatibility.env` — verify before pushing because the
   repository ruleset protects `v*` tags from updates and deletions. Once pushed and
   fetched, reachable `v*` tags are visible to `git describe --tags`; consumers should
   install a published release tag from the GitHub Releases page once the gate passes.
3. For releases whose tagged commit contains `.github/workflows/release.yml`, pushing the
   `v*` tag runs the automated **Release** workflow with zero manual publishing steps:
   - Verifies the tag matches `v<package.json version>`, every workspace `package.json`,
     `package-lock.json` (root and workspace versions), and `NEXUS_RELEASE_TAG` in
     [`release/compatibility.env`](../release/compatibility.env), that the tagged commit is
     reachable from `origin/main`, and that the `CI` workflow on `main` (`acceptance`
     included) succeeded for that commit.
   - Runs the release build, typecheck, test, format, pin, and quickstart-config checks.
   - Runs the **verbatim quickstart gate** (`.github/workflows/quickstart-gate.yml`)
     against the verified commit. In a clean hosted runner it checks out the commit, runs
     the README's full-stack block — the lines between the `compose-quickstart` markers,
     exactly as written — waits a bounded time for PostgreSQL, Nexus and the gateway to
     be healthy, then follows the [getting-started walkthrough](getting-started.md) on
     that stack: the founding registration with the logged bootstrap token, a published
     `key_auth` API, an approved access request, an issued key, a `200` through the
     gateway on `:8000` carrying the expected body, a `401` without the key and a `403`
     after revocation. Any other outcome fails the run, and the stack is torn down either
     way.
   - Re-verifies the live remote tag target and idempotently publishes the GitHub Release
     (`Ferrum Nexus v<version>`) using the matching section from
     [`CHANGELOG.md`](../CHANGELOG.md) (falling back to `docs/release-notes.md` when its
     `Ferrum Nexus` supported-combination row or anchored first top-level title heading
     matches the tag, or GitHub's generated release notes). Re-running the workflow for an
     already-published tag leaves the existing release untouched; if a draft release already
     exists for the same tag before publish, the publish job fails closed until a maintainer
     publishes or deletes the draft and re-runs (and warns in the job summary if a concurrent
     draft appears mid-publish).
4. If a tag push event was suppressed by GitHub (for example, pushing more than three tags
   in one command or pushing with `GITHUB_TOKEN`), run **Actions → Release → Run workflow**
   from `main` with `tag` set to the pushed `v<version>` tag. Manual dispatch must be run
   while the tagged commit's `CI` `push` run on `main` is still within GitHub Actions'
   workflow-run retention window (default 90 days); once that run expires, cut a new
   release commit and tag on `main` instead.
5. The verbatim quickstart gate can also be run on demand for any release from
   **Actions → Verbatim quickstart gate → Run workflow**; `ref` defaults to `latest`,
   which resolves the latest published stable (non-prerelease) release.
