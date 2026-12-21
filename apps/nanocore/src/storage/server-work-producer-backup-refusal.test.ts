// openkit-test-platform: posix
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { serverStoragePath } from './db.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { readServerCallUsageIds } from './server-work-call.js';
import {
  inspectServerWorkContainmentEvidence,
  publishContainmentEvidenceHandoff,
} from './server-work-evidence.js';
import {
  isServerWorkPublished,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
} from './server-work-intents.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';

const serverWorkReaders = {
  readServerCallUsageIds,
  inspectServerWorkContainmentEvidence,
  publishContainmentEvidenceHandoff,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
  isServerWorkPublished,
};
const serverWorkHeld = { state: 'unavailable', owner: 'server-work', reason: 'recovery-required' };

async function serverWorkWorkerFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-server-work-')));
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  });
  ensureLayout(root);
  const path = serverStoragePath(root, 'server-work');
  const writer = getControlStoreWorkerClient();
  const corePath = coreDbPath(root);
  await writer.open({
    database: `core:${corePath}`,
    path: corePath,
    create: true,
    initialize: 'core',
    productOwner: { kind: 'server' },
    dataRoot: root,
  });
  await expect(writer.bindServerWorkOwner(root)).resolves.toEqual({
    state: 'unavailable',
    owner: 'server-work',
    reason: 'missing',
  });
  expect(existsSync(path)).toBe(false);
  await expect(writer.provisionServerOwner(root, serverWorkStorageDescriptor)).resolves.toEqual({
    state: 'ready',
    owner: 'server-work',
  });
  await writer.closeServerOwner(root, 'server-work');
  return { writer, root, corePath };
}

it('refuses a root backup through the lifetime of an accepted Server work producer', async () => {
  const f = await serverWorkWorkerFixture();
  const bound = await f.writer.bindServerWorkOwner(f.root, serverWorkReaders);
  if (bound.state !== 'ready') throw new Error('Expected admitted Server work.');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const producer = bound.value.withProducer(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    await expect(f.writer.pauseForDataRootBackup()).rejects.toMatchObject({ code: 'busy' });
  } finally {
    release.resolve();
    await producer;
  }
  const resume = await f.writer.pauseForDataRootBackup();
  const refused = vi.fn(async () => undefined);
  try {
    await expect(bound.value.withProducer(refused)).resolves.toEqual(serverWorkHeld);
    expect(refused).not.toHaveBeenCalled();
  } finally {
    resume();
  }
});
