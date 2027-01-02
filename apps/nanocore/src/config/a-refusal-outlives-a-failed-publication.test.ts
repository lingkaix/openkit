import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { getChannelRefusalShutdownFence } from '../workspace/channel-refusal.js';

let dataRoot: string;
beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-channel-refusal-'));
});
afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

// A-COM-40. The settings can be stored although the running server cannot take them over.
it('refuses Channels until the whole choice is stored, whether its publication fails or not', async () => {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const manager = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
  const key = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  } as const;
  const document = { schemaVersion: 2, agents: [], internalRoles: [], roots: [] };
  const ref = {
    revisionId: `sha256:${'a'.repeat(64)}`,
    documentDigest: `sha256:${'b'.repeat(64)}`,
  };
  manager.blockChannels(workspaceId);
  expect(() => manager.publishCommittedConfigRevision(key, document, false, ref)).toThrow();
  expect(manager.isBlockingChannels(workspaceId)).toBe(true);

  manager.publishCommittedConfigRevision(key, document, false, { ...ref, workspaceName: 'Work' });
  manager.publishCommittedConfigRevision(key, document, false, ref);
  expect(manager.refusesChannels(workspaceId)).toBe(true);
  manager.unblockChannels(workspaceId);
  expect(manager.refusesChannels(workspaceId)).toBe(false);
});

it('fences new Channel updates on shutdown, drains admitted updates, and reports live-only refusals', async () => {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000002';
  const fence = getChannelRefusalShutdownFence(dataRoot);
  fence.resetForTest();
  try {
    const leave = fence.enterAdmittedUpdate(workspaceId);
    fence.recordLiveOnlyRefusal(workspaceId);
    let drainSettled = false;
    const drainPromise = fence.fenceAndDrainForShutdown().then((result) => {
      drainSettled = true;
      return result;
    });
    expect(() => fence.enterAdmittedUpdate(workspaceId)).toThrow(/fencing updates for shutdown/i);
    await Promise.resolve();
    await Promise.resolve();
    expect(drainSettled).toBe(false);
    leave();
    const drained = await drainPromise;
    expect(drainSettled).toBe(true);
    expect(drained.liveOnlyRefusals).toEqual([workspaceId]);
  } finally {
    fence.resetForTest();
  }
});
