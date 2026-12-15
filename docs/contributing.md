# Contributing: tests and recipes

Start with [`../CONTRIBUTING.md`](../CONTRIBUTING.md) for prerequisites, setup, the checks to run
before a PR, and the ground rules. This page explains how the test suites work and lists the steps
for common changes.

## Dependency updates

The root `package.json` `allowScripts` map uses version-qualified keys for `esbuild`. When an
esbuild update changes a version, update its matching `esbuild@<version>` key as part of the same
change. Grouped Dependabot updates may require this manual refresh because the allowlist is separate
from the dependency manifest.

`nodemailer` is pinned to an exact version in `server/package.json`. Nexus's own grammar decides
which email senders are refused (`server/src/lib/sender-address.ts`), but the sender check still
requires Nodemailer's address parser to read the same mailbox and takes the display name from its
reading, so an update can refuse a sender that was accepted, or change the name it renders. Review
the parser's changes in each update and keep `sender-address.test.ts` passing; a value it newly
refuses needs a changelog entry.

Both lockfiles are written by npm `10.9.7`, the npm that ships with the Node that `.nvmrc` pins
(`22.22.2`). The `packageManager` field in `package.json` and `e2e/package.json` names it so that
Dependabot updates the locks with npm 10 rather than its own newest npm, whose locks drop the
`peer: true` markers npm 10 records. The `produce-locks` job
(`.github/workflows/dependency-locks.yml`) runs the `.nvmrc` Node, regenerates both locks with its
npm, fails when a committed lock is not what it would write, and fails when `packageManager` no
longer names that npm; move `.nvmrc` and `packageManager` together.

npm itself ignores `packageManager`, and Node 24 and 26 bundle npm 11 or 12. On those Nodes, make
every change that rewrites a lock with npm 10.9.7: for example
`npx --yes npm@10.9.7 install --package-lock-only` at the root, and
`npx --yes npm@10.9.7 --prefix e2e install --package-lock-only` for the acceptance suite. Then
install with `npm ci`, which never rewrites the lock. Where Corepack is available,
`corepack enable npm` makes the `npm` command run the pinned version instead. Alternatively, push
only the manifest change and apply the lock from that commit's `produce-locks` artifact; the job
publishes no artifact when it fails, so it cannot repair a lock already rewritten by npm 11 or 12.

Dependabot updates a workspace dependency with `npm install <pkg>@<version> --workspace=<ws>`,
and npm 10 can leave the new version in `server/node_modules` or `web/node_modules` instead of the
root (#718). The production image copies `server/node_modules` and `shared/node_modules`, and the
`acceptance` job checks that every server runtime dependency resolves in the image
(`ci/check-image-runtime-deps.mjs`), so such a lock still ships a working image. `produce-locks`
warns about each nested copy that has no root copy. To flatten one, push a lock that starts from
`main`'s and carries the bumped packages at the root, at Dependabot's versions, so `produce-locks`
resolves the new manifests, then apply that commit's artifact.

A `mongodb` driver update can change the client metadata the driver sends to the database in
every connection handshake (documented under
[MongoDB](operations.md#mongodb)). Check the driver's changelog for handshake changes, update that
documentation, and keep values taken from the environment out of it as `env.agent` is
(`server/src/db/adapters/mongodb/client-metadata.ts`). `client-metadata.test.ts` fails when the
driver reads a new `env.agent` variable.

## Where things are documented

| Question                                           | Document                                   |
| -------------------------------------------------- | ------------------------------------------ |
| Why is the code shaped this way?                   | [`architecture.md`](architecture.md)       |
| What exactly does this endpoint accept and return? | [`api.md`](api.md)                         |
| How do I deploy, back up, or rotate a key?         | [`operations.md`](operations.md)           |
| What is the threat model? What audit events exist? | [`security.md`](security.md)               |
| How do I take it for a spin end to end?            | [`getting-started.md`](getting-started.md) |
| What do users actually see?                        | [`guides/`](guides/client-guide.md)        |

## Test layout

Tests are colocated `*.test.ts` files. The backend runs them with `node --test` and the tsx
loader (no Jest or Vitest); the web workspace uses Vitest. Commands are in
[`CONTRIBUTING.md`](../CONTRIBUTING.md#checks-to-run-before-a-pr).

### Unit tests

Pure modules are tested directly, with no harness:

| File                                                                | Covers                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------- |
| `shared/src/roles.test.ts`, `constants.test.ts`                     | role ordering, ACL-group and consumer naming helpers    |
| `server/src/config/index.test.ts`                                   | env validation, defaults, the plaintext-http guard      |
| `server/src/lib/crypto.test.ts`                                     | scrypt round trip, AES-GCM blob format, HKDF separation |
| `server/src/ferrum-admin/jwt.test.ts`                               | the exact claim set, `aud` omission, cache refresh      |
| `server/src/ferrum-admin/client.test.ts`                            | error classification, `applied: false`, serialisation   |
| `server/src/publishing/oas.test.ts`                                 | spec parsing, upstream resolution, slugify              |
| `server/src/email/templates.test.ts`                                | placeholder interpolation and HTML escaping             |
| `server/src/email/outbox-worker.test.ts`                            | claim/retry/backoff/fail state machine                  |
| `server/src/db/adapters/sql-common.test.ts`, `sqlite/index.test.ts` | dialect shims, repo semantics                           |

### Integration tests

`buildTestApp()` in `server/src/test/helpers.ts` boots the **real** Fastify app on an in-memory
SQLite database, talking over HTTP to a **real** in-process mock gateway. Nothing above the network
boundary is stubbed, so route wiring, the auth plugin, CSRF, the error handler, and the store run
exactly as in production.

`server/src/test/` covers, among much else: auth and sessions, the RBAC matrix, the founding
super admin and the last-super-admin guard, publishing, request → approve → ACL group added,
revoke → group removed, show-once credentials and rotation, outbox retry and backoff, settings
encryption, mass email, messaging, notifications, and god mode.

The harness makes tests deterministic:

- `BuildServerDeps` (in `server/src/index.ts`) lets a test substitute the store, the Edge client,
  the mail transport, the CAPTCHA transport, the upstream DNS resolver, and the post-registration
  hook.
- Under `NEXUS_ENV=test` the background workers (outbox, gateway teardown, account recovery,
  expiry sweep, gateway reconciliation) do not start. A test calls `services.outbox.tick()` (and the others) itself, so
  nothing fires mid-assertion.

## The mock Ferrum Edge

`server/src/test/mock-ferrum-edge.ts` is a real `node:http` server, not a fetch stub, so the undici
dispatcher, timeouts, headers, and JSON handling in `ferrum-admin/client.ts` are genuinely
exercised. It implements the subset of the Admin API that Nexus uses, closely enough that a test
failing against it would very likely fail against a real gateway:

- HS256 admin JWT verification with the required `iss`/`sub`/`iat`/`nbf`/`exp`/`jti`/`role`
  claims. An `aud` claim is **rejected** unless the mock was configured with an audience.
- `X-Ferrum-Namespace` scoping on every namespaced route.
- Consumers: one unique keyspace across `id`/`username`/`custom_id`; `PUT` as a whole-resource
  replace with the credential-preservation rules; and the closed read projection (`keyauth.key`
  and `jwt.secret` become `[REDACTED]`, `basicauth` is omitted entirely).
- Credentials: `POST` appends (capped at 2 per type), `PUT` replaces, `DELETE /{type}` and
  `DELETE /{type}/{index}` remove.
- Flat `{"error": "..."}` error bodies.

Every request is recorded in `MockFerrumEdge.requests`, so a test can assert the exact gateway
calls behind an outcome. That is how the "did the approval really add the ACL group?" tests work.

If you change anything in `ferrum-admin/`, check that the mock still matches the real Admin API. A
mock that drifts optimistic is worse than no mock.

## Cross-adapter smoke tests

`server/src/test/smoke.test.ts` runs one behavioural suite against every store adapter. SQLite
always runs; each other backend runs when its URL is set and is skipped otherwise. Each run creates
a throwaway database with a random name and drops it afterwards, so the URL's user needs permission
to create databases.

```bash
export NEXUS_TEST_POSTGRES_URL=postgres://postgres:pw@127.0.0.1:5432/postgres
export NEXUS_TEST_MYSQL_URL=mysql://root:pw@127.0.0.1:3306/mysql
export NEXUS_TEST_MONGO_URL='mongodb://127.0.0.1:27017/?replicaSet=rs0'
npm test --workspace server
```

A MySQL URL on loopback (`127.0.0.1`, `localhost`, `[::1]`) without `ssl`, `serverPublicKey` or
`allowPublicKeyRetrieval` gets `allowPublicKeyRetrieval=true` from `server/src/test/mysql-test-url.ts`,
so a MySQL 8 container without TLS works as is. The server itself never adds it; see
[operations](operations.md#authenticating-over-a-connection-without-tls).

**Always do this when touching `server/src/db/`.** A new store method implemented in three adapters
out of four typechecks fine and fails only at runtime, on whichever backend the reviewer does not
run. CI runs this suite on all four backends: SQLite in every `checks` leg through `npm test`, and
each server backend in its own `store-contracts` lane, together with the MySQL schema-recovery and
user-transition tests. The lanes run `npm run test:store-contracts --workspace server`, so the file
list lives in `server/package.json`, and set `NEXUS_TEST_SKIP_SQLITE=true` so they do not repeat the
SQLite suite.

The Mongo URL must point at a replica set (single-node is fine). A standalone `mongod` is rejected
at `init()` unless `NEXUS_DB_ALLOW_STANDALONE=true`, and the smoke suite's transaction cases need
real multi-document transactions.

## The acceptance suite

`e2e/` is the only place this repository tests against a **real** Ferrum Edge. The mock can only
confirm that Nexus sent the configuration it meant to send. The acceptance suite runs the
**packaged container image** against a digest-pinned Edge release and asserts by sending requests
to the gateway's **data-plane listener** and checking whether they reached the backend.

```bash
./e2e/run.sh              # stack up, suite, teardown
./e2e/run.sh dataplane    # the gateway matrix only
./e2e/run.sh sso          # single sign-on through a real Dex only
E2E_KEEP=1 ./e2e/run.sh   # leave the stack up afterwards
```

It runs as the `acceptance` job on every push to `main` and every pull request, and is a required
check. Run it locally for anything that changes what Nexus writes to Edge, the authentication or
credential contract, or the container image.

The Edge image is pinned by digest in one place, `release/compatibility.env`, so moving to a newer
Edge is a one-line change. The stack also runs a digest-pinned Dex, which the `sso` part signs in
through. See [e2e/README.md](../e2e/README.md) for overrides and what each part of the suite
asserts.

## The verbatim quickstart gate

The acceptance suite runs its own stack, but users run the README's full-stack Compose block, so
that block has its own gate:

- **`release.yml`** (`.github/workflows/`) runs on `v*` tag pushes whose commits include the
  workflow — and can be dispatched manually from `main` for an existing `v*` tag while that
  commit's `CI` `push` run on `main` is still within GitHub Actions' run-retention window
  (default 90 days) if GitHub suppressed the push event (such as pushing more than three tags at
  once or using `GITHUB_TOKEN`): verifies the tag matches `package.json`, the workspace manifests,
  `package-lock.json`, and `release/compatibility.env`, is reachable from `origin/main`, and has a
  green `CI` push run on `main` (`acceptance` included), runs build/test/pin/quickstart-config
  checks, invokes **`quickstart-gate.yml`**, and idempotently publishes the GitHub Release from
  `CHANGELOG.md` (falling back to `docs/release-notes.md` or generated notes)
  ([release step](release-notes.md#release-step)).
- **`quickstart-gate.yml`** (`.github/workflows/`) checks out a release in a clean hosted runner,
  runs the lines between the README's `compose-quickstart` markers exactly as written, and follows
  the getting-started walkthrough to an authenticated request through the gateway. It is called by
  `release.yml` on `v*` tag pushes whose commits include that workflow, and also runs on demand
  (`workflow_dispatch`, where `latest` resolves the latest published stable release) and on pull
  requests that touch `README.md`, `docker/`, `release/`, or the gate itself.
- **The `quickstart-config` CI job** (`ci/check-compose-quickstart.sh`) runs on every push to
  `main` and every pull request. It requires exactly one marked block in the README, ending in
  `docker compose up -d`, repeated verbatim in the Compose example header,
  [operations](operations.md#compose), and the release notes.

## Adding things

| Task                 | Steps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A route              | Register it in the right file under `server/src/routes/`, wire any new service in `server/src/index.ts`, add the DTO in `shared/src/api-contract.ts`, add the client call in `web/src/lib/api.ts`, and document it in [`api.md`](api.md).                                                                                                                                                                                                                                                                                                                                                         |
| A service            | `<domain>/service.ts` exporting `create<Domain>Service(deps)`, constructed in the composition root and handed to its route plugin. Never import a service from a route file.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A DB column or table | Add a numbered forward migration; never edit the frozen base schema (`frozen-baseline.test.ts` fails if you do). Write `server/src/db/migrations/NNN_description.sql`, `.pg.sql` and `.mysql.sql` (on MySQL only the replay-verifiable statements `adapters/mysql/schema.ts` accepts), plus a `MONGO_MIGRATIONS` step of the same id in the MongoDB adapter declaring any index, and the checksums in `server/src/db/migration-manifest.ts` ([operations](operations.md#schema-and-upgrades)). Update `NexusStore`, implement it in **all four** adapters, and run the cross-adapter smoke tests. |
| An Edge call         | Only in `server/src/ferrum-admin/`. Extend the mock too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| An audit event       | Append to `AuditAction` in `server/src/audit/service.ts`, classify it in `AUDIT_COMMIT_CLASSES`, **and** add it to the catalog in [`security.md`](security.md#10-audit-event-catalog).                                                                                                                                                                                                                                                                                                                                                                                                            |
| An error code        | Append to `shared/src/error-codes.ts` (never rename one: codes are public contract), add its status to `ERROR_CODE_STATUS`, and add a row to the table in [`api.md`](api.md#error-envelope-and-codes).                                                                                                                                                                                                                                                                                                                                                                                            |
