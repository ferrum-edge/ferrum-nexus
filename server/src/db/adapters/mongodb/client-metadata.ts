/**
 * The MongoDB client, created without the environment-derived `env.agent`
 * field in its connection handshake (ferrum-nexus#890).
 *
 * The driver sends client metadata in the handshake of every connection, and
 * the server logs it and shows it in `$currentOp`. From 7.10 the driver adds
 * `env.agent`, a value it takes from the first of a list of environment
 * variables that is set (`AI_AGENT`'s own value, lowercased and truncated to 64
 * bytes, or a fixed name for the others). The driver offers no option to leave
 * it out, and Nexus has no use for those variables, so it removes them from its
 * own process environment before it creates the client. The rest of the
 * metadata is documented in docs/operations.md (MongoDB).
 */
import { MongoClient } from 'mongodb';

/**
 * The environment variables `mongodb` reads for `env.agent`, in its order
 * (`AGENT_ENV_VARIABLES` in `lib/cmap/handshake/client_metadata.js`).
 * `client-metadata.test.ts` fails when the installed driver reads one that is
 * not listed here.
 */
export const DRIVER_AGENT_ENV_VARIABLES: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CURSOR_AGENT',
  'CODEX_SANDBOX',
  'CLINE_ACTIVE',
  'GEMINI_CLI',
  'AUGMENT_AGENT',
  'OPENCODE',
  'OPENCODE_CLIENT',
  'TRAE_AI_SHELL_ID',
  'GOOSE_TERMINAL',
  'GOOSE_AGENT',
  'AI_AGENT',
];

/**
 * Remove {@link DRIVER_AGENT_ENV_VARIABLES} from `env`, the process
 * environment by default. Returns the names that were set.
 */
export function clearDriverAgentEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed = DRIVER_AGENT_ENV_VARIABLES.filter((name) => env[name] !== undefined);
  for (const name of removed) delete env[name];
  return removed;
}

/**
 * The store's MongoDB client for `url`. The driver reads the environment for
 * its handshake metadata after construction (and again if metadata is
 * appended later), so the variables are removed for good, not around the call.
 */
export function createMongoClient(url: string): MongoClient {
  clearDriverAgentEnvironment();
  return new MongoClient(url, { ignoreUndefined: true });
}
