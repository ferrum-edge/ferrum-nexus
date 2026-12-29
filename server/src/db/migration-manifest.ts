/**
 * The shipped forward migrations, compiled into the server (docs/operations.md,
 * "Schema and upgrades").
 *
 * Every migration this build applies is listed here with the SHA-256 of each
 * backend's artifact: the `db/migrations/<id>.sql`, `.pg.sql` and `.mysql.sql`
 * files (text with CRLF normalised to LF) and the MongoDB step's canonical
 * form (`mongoMigration` in the MongoDB adapter). Because this list is code,
 * it survives packaging even when the SQL files do not: at startup
 * `loadShippedMigrations` refuses to run with a missing, extra or altered SQL
 * file, and `ci/check-image-schema.mjs` checks the built image the same way.
 * `frozen-baseline.test.ts` checks the source tree against it.
 *
 * Rules:
 *
 * 1. A schema change adds an entry, in id order, in the same change as its
 *    files and its `MONGO_MIGRATIONS` step. The test prints each checksum it
 *    computed.
 * 2. Until a release ships it, an entry's checksums may change with its
 *    artifacts. After that the entry and its artifacts are immutable: a fix is
 *    a new migration.
 *
 * The 1.0 baseline ships no migration; the first is `016_access_requests_latest`.
 */

/** The backends a migration has an artifact for. */
export type MigrationBackend = 'sqlite' | 'pg' | 'mysql' | 'mongodb';

/** One shipped migration and the checksum of each backend's artifact. */
export interface MigrationManifestEntry {
  /** The id shared across backends, e.g. `016_add_widget_column`. */
  id: string;
  /** SHA-256 (hex) of each backend's artifact. */
  sha256: Readonly<Record<MigrationBackend, string>>;
}

/** Shipped migrations, in id order. */
export const MIGRATION_MANIFEST: readonly MigrationManifestEntry[] = [
  {
    id: '016_access_requests_latest',
    sha256: {
      sqlite: '3ab75f58ee2f3433a47e2dbca3e7e4573cddece265b24d37aef9c8478b96d4fe',
      pg: '3ab75f58ee2f3433a47e2dbca3e7e4573cddece265b24d37aef9c8478b96d4fe',
      mysql: '3ab75f58ee2f3433a47e2dbca3e7e4573cddece265b24d37aef9c8478b96d4fe',
      mongodb: '8bf2e81577fe038fa6dd2c7c1015bad5117fe51a9862ae32a145dd19ddfb0e68',
    },
  },
  {
    id: '017_api_specs_rolled_back_from_index',
    sha256: {
      sqlite: 'ef17563b7e59783d9108ea93a1f63bb97b7caff35bc0545e70cff140a766d3f8',
      pg: 'd685bf714b7c8b8e42f6a0268ede543ae08888e540124098506d5287578ce532',
      mysql: '3b04032e03264fa68971e742a3f753b008c48c4d3aeb3f8904c4f7d7aa0606a1',
      mongodb: '202e3e4f52695e41161c216fcb0371d3dc917b6cd72266891161f3d547a1cc42',
    },
  },
  {
    id: '018_consumers_namespace_created',
    sha256: {
      sqlite: 'ae347c60a8e91d40e316dc0a749fc980906f1eab52b73f3fcd9352bd93fb0a4d',
      pg: 'ae347c60a8e91d40e316dc0a749fc980906f1eab52b73f3fcd9352bd93fb0a4d',
      mysql: 'ae347c60a8e91d40e316dc0a749fc980906f1eab52b73f3fcd9352bd93fb0a4d',
      mongodb: '02fc561afac02e18d6003e14e3eaba2f3f1331c39d073ccc203a1a353be438bc',
    },
  },
];
