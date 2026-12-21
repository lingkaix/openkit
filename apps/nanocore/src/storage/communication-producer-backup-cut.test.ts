// openkit-test-platform: posix
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareCommunicationOwner } from '../app.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { initializeTestCore } from '../test-support/store.js';
import { communicationOwner } from './communication-owner.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';

/** Real split Communication owner writer and its admitted Core receipt handle. */
async function communicationWorkerFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-communication-')));
  ensureLayout(root);
  initializeTestCore(root);
  const coreDb = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  const userId = ensureLocalUser(coreDb);
  const writer = getControlStoreWorkerClient();
  const corePath = coreDbPath(root);
  await writer.open({
    database: `core:${corePath}`,
    path: corePath,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    dataRoot: root,
  });

  const kernel = writer.communicationKernel(coreDb);
  const input = { coreDb, mode: 'local' as const };
  await expect(prepareCommunicationOwner(input)).resolves.toEqual({
    state: 'unavailable',
    owner: 'control-kernel',
    reason: 'missing',
  });
  expect(existsSync(serverStoragePath(root, 'communication'))).toBe(false);
  await expect(writer.provisionServerOwner(root, communicationOwner)).resolves.toEqual({
    state: 'ready',
    owner: 'communication',
  });
  const bound = await prepareCommunicationOwner({ ...input, kernel });
  if (bound.state !== 'ready') throw new Error(`Communication binding failed: ${bound.reason}`);
  return { root, writer, binding: bound.value, userId };
}

it('joins the Communication producer before the common cut and refuses a closed Workspace', async () => {
  const { root, writer, binding, userId } = await communicationWorkerFixture();
  const { attention } = binding.owners;
  const workspaceId = allocateEntityId('ws');
  const selection = {
    source: {
      kind: 'approval-request' as const,
      workspaceId,
      threadId: allocateEntityId('th'),
      requestId: 'ap_communication_binding',
    },
    recipientUserId: userId,
  };
  const held = { state: 'unavailable', owner: 'communication', reason: 'recovery-required' };

  writer.restoreWorkspaceMutationsClosed(root, workspaceId);
  const probe = vi.fn(async () => undefined);
  await expect(attention.withWorkspace(workspaceId, probe)).resolves.toEqual(held);
  expect(probe).not.toHaveBeenCalled();
  writer.reopenWorkspaceMutations(root, workspaceId);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = attention.withWorkspace(workspaceId, async () => {
    entered.resolve();
    await release.promise;
    return attention.enqueue(selection);
  });
  await entered.promise;
  const acquired = vi.fn();
  const cut = writer.pauseForDataRootBackup().then((resume) => {
    acquired();
    return resume;
  });
  try {
    await expect(binding.withProducer(probe)).resolves.toEqual(held);
    expect(acquired).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
  await expect(original).resolves.toMatchObject({
    state: 'ready',
    value: { state: 'ready', value: { source: selection.source, status: 'queued' } },
  });
  const resume = await cut;
  try {
    expect(acquired).toHaveBeenCalledOnce();
    await expect(binding.withProducer(probe)).resolves.toEqual(held);
  } finally {
    resume();
  }
  await expect(binding.withProducer(probe)).resolves.toMatchObject({ state: 'ready' });
  expect(probe).toHaveBeenCalledOnce();
  await writer.closeServerOwner(root, 'communication');
  await expect(attention.readSnapshot('communication.pending-pairing-audit', [])).resolves.toEqual(
    held
  );
  expect(existsSync(serverStoragePath(root, 'communication'))).toBe(true);
});
