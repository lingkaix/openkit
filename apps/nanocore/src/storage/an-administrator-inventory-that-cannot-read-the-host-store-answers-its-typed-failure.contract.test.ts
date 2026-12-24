// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, stopCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { openBeforeTheHost, seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { serverStoragePath } from './fs-layout.js';

/*
 * The credential inventory of an administrator names the NanoHost transport Tokens. A read of the
 * Host store that fails must not become an empty list: a partial answer that reads complete would
 * hide every Token behind the same answer as a deployment with none. The inventory answers its
 * typed failure instead, and the list of an ordinary member never reads the Host store
 * (docs/specs/20260704-remote_auth_credential_bootstrap.md line 159).
 */
describe('an administrator inventory that cannot read the Host store', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;
  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  }, 300_000);
  afterEach(stopCores);
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  it('answers its typed failure, while the list of a member never reads the store', async () => {
    const { administrator, member } = seed.team;
    const { core } = await openBeforeTheHost(seed);

    // The failure is a rename on a Core that has already admitted its databases; nothing in the
    // case starts the Core again, so the moved table is not a schema a start would refuse.
    const database = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    database.pragma('busy_timeout = 5000');
    try {
      database.exec(
        'ALTER TABLE nanohost_transport_tokens RENAME TO nanohost_transport_tokens_withheld'
      );
    } finally {
      database.close();
    }

    const failure = await core.call('credential.list', {}, administrator.session);
    expect(failure).toMatchObject({
      status: 503,
      body: { code: 'nanohost_transport_storage_unavailable' },
    });

    const memberItems = ok(await core.call('credential.list', {}, member.session)).items;
    expect(memberItems).toBeDefined();
  });
});
