import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, describe, it } from 'node:test';

import { MongoClient, type Document } from 'mongodb';

import {
  DRIVER_AGENT_ENV_VARIABLES,
  clearDriverAgentEnvironment,
  createMongoClient,
} from './client-metadata.js';

// Never connected: constructing a client only computes its handshake metadata.
const MONGO_URL = 'mongodb://127.0.0.1:1/nexus-client-metadata-test';

/**
 * The handshake metadata the driver will send. `options.metadata` is the
 * driver's internal promise of it; no public API exposes the document.
 */
async function handshakeMetadata(client: MongoClient): Promise<Document> {
  // Escape hatch: an internal driver field, read only by this test.
  const internal = client as unknown as { options: { metadata: Promise<Document> } };
  return internal.options.metadata;
}

describe('MongoDB handshake metadata (#890)', () => {
  const saved = new Map(DRIVER_AGENT_ENV_VARIABLES.map((name) => [name, process.env[name]]));
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('lists every environment variable the installed driver reads for env.agent', () => {
    const load = createRequire(import.meta.url);
    // Escape hatch: an internal driver export, read only by this test.
    const driverMetadata = load('mongodb/lib/cmap/handshake/client_metadata.js') as {
      AGENT_ENV_VARIABLES?: readonly (readonly [string, string | null])[];
    };
    const driverNames = (driverMetadata.AGENT_ENV_VARIABLES ?? []).map(([name]) => name);
    assert.ok(driverNames.length > 0, 'the driver no longer exports AGENT_ENV_VARIABLES');
    const unlisted = driverNames.filter((name) => !DRIVER_AGENT_ENV_VARIABLES.includes(name));
    assert.deepEqual(unlisted, [], 'add these to DRIVER_AGENT_ENV_VARIABLES');
  });

  it('removes only those variables from the environment', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', AI_AGENT: 'example', CLAUDECODE: '1' };
    assert.deepEqual(clearDriverAgentEnvironment(env), ['CLAUDECODE', 'AI_AGENT']);
    assert.deepEqual(env, { PATH: '/usr/bin' });
    assert.deepEqual(clearDriverAgentEnvironment(env), []);
  });

  it("sends no env.agent from the store's client, which a plain client would send", async () => {
    for (const name of DRIVER_AGENT_ENV_VARIABLES) delete process.env[name];
    process.env.AI_AGENT = 'Example-Agent';

    // The control: the driver reads the variable, so the check below can fail.
    const plain = new MongoClient(MONGO_URL);
    try {
      const metadata = await handshakeMetadata(plain);
      assert.equal(metadata.env?.agent, 'example-agent');
    } finally {
      await plain.close();
    }

    for (const name of DRIVER_AGENT_ENV_VARIABLES) process.env[name] = 'example';
    const client = createMongoClient(MONGO_URL);
    try {
      const metadata = await handshakeMetadata(client);
      assert.equal(metadata.env?.agent, undefined);
      assert.ok(metadata.driver, 'the rest of the metadata is still sent');
      for (const name of DRIVER_AGENT_ENV_VARIABLES) assert.equal(process.env[name], undefined);
    } finally {
      await client.close();
    }
  });
});
