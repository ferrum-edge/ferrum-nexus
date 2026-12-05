# Contributing to Ferrum Nexus

Thanks for helping improve Ferrum Nexus! This page covers setup, the checks to run before a PR,
and the ground rules. For how the test suites work and step-by-step recipes for common changes,
see [docs/contributing.md](docs/contributing.md).

## Prerequisites

- Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (`.nvmrc` pins 22.22.2).
- node-gyp's build tools, when npm runs `better-sqlite3`'s install step: Python
  3, plus `make` on Linux and macOS or Build Tools for Visual Studio 2022
  (Desktop development with C++, plus its ARM64 build tools for native ARM64
  Node on Windows on Arm) on Windows. Node 22's bundled node-gyp does not
  recognise Visual Studio 2026. npm 10 and 11, including the npm bundled with
  Node 22.22.2, 24.15.0 and 26.14.0, run `node-gyp rebuild` for
  `better-sqlite3` during `npm install`, which fails without them even though
  the package's prebuilt binary means nothing is compiled. An npm that blocks
  unapproved install scripts, such as npm 12, skips it. Running
  `npm install --ignore-scripts` and then `npm rebuild esbuild`, as the Docker
  image does, avoids them.
- On glibc Linux, glibc 2.34 and GCC 11's `libstdc++` or later, at run time:
  `better-sqlite3`'s glibc prebuilds do not load on older systems (musl Linux
  has its own prebuild). See
  [Getting started, installing dependencies](docs/getting-started.md#installing-dependencies).
- A Ferrum Edge gateway, only for end-to-end work. Unit and integration tests run against a
  built-in mock Admin API.

## Getting started

```bash
npm install
cp .env.example .env   # set NEXUS_SECRET_KEY, FERRUM_ADMIN_URL, FERRUM_ADMIN_JWT_SECRET
npm run migrate        # builds shared, then creates the schema
npm run dev            # backend on :8787, web on :5173 (override with NEXUS_PORT / NEXUS_WEB_PORT)
```

## Project layout

npm workspaces, in build-dependency order:

- `shared/` — types and constants used by server and web. **Build it first**
  (`npm run build --workspace shared`); every top-level script does this for you.
- `server/` — Fastify BFF. All Ferrum Edge Admin API traffic starts here.
- `web/` — React SPA (Vite).

## Checks to run before a PR

```bash
npm run typecheck      # tsc --noEmit across workspaces
npm test               # server: node --test via tsx; web: vitest
npm run format:check   # Prettier (fix with npm run format)
```

There is no ESLint: `npm run lint` is an alias for `npm run typecheck`.

Run a single backend test file:

```bash
cd server && npx tsx --test src/path/to/file.test.ts
```

If you touch `server/src/db/`, also run the cross-adapter smoke tests against PostgreSQL, MySQL,
and MongoDB; see
[docs/contributing.md](docs/contributing.md#cross-adapter-smoke-tests).

## Coverage

```bash
npm run test:coverage                      # server, then web
npm run test:coverage --workspace server   # prints Node's coverage table
npm run test:coverage --workspace web      # prints a text summary, writes web/coverage/lcov.info
```

CI runs the root script in a non-blocking `coverage` job and uploads the summary and
`web/coverage/lcov.info` as the `coverage-report` artifact. It never blocks a merge; it makes
coverage changes visible.

## Schema policy

**The base schema is frozen; every schema change is a numbered forward migration.** Each backend's
base schema (`server/src/db/schema/base.sql`, `base.pg.sql`, `base.mysql.sql`, and `BASE_INDEXES` in
the MongoDB adapter) is the 1.0 baseline, unchanged since `v0.6.0`, and is never edited:
`server/src/db/frozen-baseline.test.ts` fails on any change. A schema change adds
`server/src/db/migrations/NNN_description.sql`, `.pg.sql` and `.mysql.sql`, a `MONGO_MIGRATIONS`
step of the same id, and its checksums in `server/src/db/migration-manifest.ts`, in one change. From 1.0.0 onward a migration that shipped in a release is never
edited, renamed or removed, and every release opens the database the previous one left. Until it
ships, a migration may still change; a development database that applied the earlier text is then
refused and must be recreated. See
[schema and upgrades](docs/operations.md#schema-and-upgrades).

## Ground rules

1. Persistence only through the `NexusStore` interface. Never import a database driver in a
   service module. A new query is added to the interface and implemented in **all four**
   adapters.
2. Every state-changing endpoint requires a session and writes an audit row. The only exceptions
   are the pre-authentication endpoints (register, login, email verification, password recovery).
3. Plaintext credential material is returned exactly once and never stored.
4. All Ferrum Edge Admin API calls live in `server/src/ferrum-admin/`.
5. Service modules export a `createXService(...)` factory and are composed in
   `server/src/index.ts`. Routes receive services through their registration options.
6. TypeScript strict mode, no `any` without an escape-hatch comment, explicit return types at
   public boundaries, Prettier formatting.

The full list of architecture rules is in [CLAUDE.md](CLAUDE.md).

## Commit and PR conventions

- Small, focused PRs with a clear description of behavior changes.
- Add or update tests for anything you change.
- Update `CHANGELOG.md` under `[Unreleased]` for user-visible changes.
- Ferrum's shared contracts — vocabularies, JSON schemas and fixtures — live in the org
  [contract store](https://github.com/ferrum-edge/ferrum-contracts). Ferrum Edge vocabularies
  adopted by Nexus are vendored under
  [`contracts/ferrum-contracts/`](contracts/ferrum-contracts/) and pinned in its one `PIN` file,
  in the format ferrum-contracts `docs/consumer-pins.md` defines (`tag <tag>`, `commit <sha>`,
  then one `<sha256>  <path>` row per vendored file, sorted by path). To bump the pin, copy the
  adopted files from the new immutable `contracts-edge-*` tag (`git show <tag>:<path>`), update
  the tag, peeled commit SHA and every row in `PIN`, then run CI. The shared contract test parses
  `PIN` strictly, fails when a vendored file has no row or a row names no file, verifies the
  recorded digests and checks Nexus's local entries (plugin catalog, `provisioned-by`, gateway
  headers and `reserved-header-names`) against the vendored vocabularies. Keep the vendored files
  out of formatting so their bytes stay identical to the tagged release.
- A new audit event must be:
  - added to the catalog in [docs/security.md](docs/security.md#10-audit-event-catalog);
  - classified in `AUDIT_COMMIT_CLASSES` (`server/src/audit/service.ts`). A `transactional` or
    `intent` event is recorded through `audit.forStore(tx)` inside the store transaction.

## License

By contributing, you agree that your contributions are licensed under the project's dual license
(see `LICENSE` and `LICENSE-COMMERCIAL.md`).
