import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRuntimeConfigManager } from './runtime-config.js';

let dataRoot: string;
beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-channel-refusal-'));
});
afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

// A-COM-40. The settings can be stored although the running server cannot take them over.
it('refuses Channels until the whole choice is stored, whether its publication fails or not', async () => {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const manager = createRuntimeConfigManager({ dataRoot });
  manager.blockChannels(workspaceId);
  await expect(manager.publishWorkspaceChannels(workspaceId, 'on')).rejects.toThrow();
  expect(manager.isBlockingChannels(workspaceId)).toBe(true);

  const config = join(dataRoot, 'workspaces', workspaceId, 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'workspace.jsonc'), '{"schemaVersion":1,"workspace":{"name":"Work"}}');
  await manager.publishWorkspaceChannels(workspaceId, 'on');
  expect(manager.refusesChannels(workspaceId)).toBe(true);
  manager.unblockChannels(workspaceId);
  expect(manager.refusesChannels(workspaceId)).toBe(false);
});
