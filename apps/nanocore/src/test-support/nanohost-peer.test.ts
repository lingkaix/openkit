import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenSecret } from '../auth/access-token.js';
import { openAdmittedTestNanoHost, readAdmittedNanoHostNamed } from './admitted-nanohost.js';
import { createApp } from './app.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  testNanoHostConfig,
  testNanoHostState,
} from './nanohost-peer.js';
import { createTestCoreDb, disposeTestStore } from './store.js';

const ADMIN = 'usr_00000000-0000-768a-8658-44c33d82c1f5';

/** One server App with the admitted NanoHost owner and the authored identity, served on loopback HTTP/2. */
async function servedApp() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-peer-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const storage = await openAdmittedTestNanoHost(coreDb);
  const config = testNanoHostConfig(dataRoot);
  const app = createApp({
    coreDb,
    dataRoot,
    mode: 'server',
    nanoHostStorage: storage,
    openKitConfig: { nanohost: config },
  });
  const transport = await serveTestNanoHostTransport(app);
  const secret = await enrollTestNanoHost(storage.value, config, ADMIN);
  const target = () =>
    readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', { targetId: config.identityId });
  return { transport, secret, target };
}

// Contract: docs/core/lifecycle-contract.json H1 (an authenticated Ready on a live connection is the only source of
// a ready RuntimeTarget; the physical session close ends it). These cases validate the Host seam fixture (TA-9).
describe('NanoHost physical peer', () => {
  it('becomes the ready RuntimeTarget only after Ready on its admitted connection and stops being it at socket close', async () => {
    const { transport, secret, target } = await servedApp();
    const host = testNanoHostState();
    const peer = await connectTestNanoHost({ transport, secret, host });
    expect((await target())?.ready ?? false).toBe(false);
    expect((await peer.admit()).status).toBe(200);
    expect((await target())?.ready ?? false).toBe(false);
    expect((await peer.ready()).status).toBe(204);
    await vi.waitFor(async () =>
      expect(await target()).toMatchObject({ ready: true, physicalEpoch: host.physicalEpoch })
    );
    await peer.disconnect();
    await vi.waitFor(async () =>
      expect(await target()).toMatchObject({ ready: false, physicalEpoch: host.physicalEpoch })
    );
  });

  it('is refused at admission with an unenrolled bearer and its Ready establishes nothing', async () => {
    const { transport, target } = await servedApp();
    const peer = await connectTestNanoHost({ transport, secret: createOpenKitAccessTokenSecret() });
    expect((await peer.admit()).status).toBe(401);
    expect(peer.generation).toBeUndefined();
    expect((await peer.ready()).status).not.toBe(204);
    expect((await target())?.ready ?? false).toBe(false);
    await expect(peer.exchange()).rejects.toThrow('exchange before admission');
  });

  it('receives the desired set for its complete inventory on the ready connection with its own sequence', async () => {
    const { transport, secret } = await servedApp();
    const peer = await connectTestNanoHost({ transport, secret });
    await peer.open();
    const desired = await peer.exchange();
    expect(desired).toMatchObject({ schemaVersion: 1, objects: [] });
    expect(desired.session).toEqual({
      physicalEpoch: peer.host.physicalEpoch,
      connectionGeneration: peer.generation,
    });
    await peer.exchange();
    expect(peer.host.inventorySequence).toBe(2);
    expect(peer.exchanges).toBe(2);
    expect(peer.received).toEqual([]);
  });
});
