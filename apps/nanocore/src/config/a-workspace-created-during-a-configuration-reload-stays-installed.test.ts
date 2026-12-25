import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from './runtime-config.js';

/**
 * Holds the first read of the files after its scan is done, so the creation of the Workspace
 * lands exactly in the window between the scan and the installation of the reload. The scan of
 * an uncontrolled read can end after the creation writes its files, which hides the race, so the
 * window is held open here instead of guessed. Later reads pass without a hold.
 */
const control = vi.hoisted(() => ({
  invoked: 0,
  scanned: undefined as Promise<void> | undefined,
  open: undefined as (() => void) | undefined,
}));

vi.mock('../storage/file-worker-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../storage/file-worker-client.js')>();
  return {
    ...original,
    fileWorkerReadConfigTree: (
      input: Parameters<typeof original.fileWorkerReadConfigTree>[0],
      signal?: AbortSignal
    ) => {
      const scanning = original.fileWorkerReadConfigTree(input, signal);
      if (control.invoked++ !== 0) return scanning;
      control.scanned = scanning.then(() => undefined);
      return scanning.then(
        (tree) =>
          new Promise<typeof tree>((resolve) => {
            control.open = () => resolve(tree);
          })
      );
    },
  };
});

function createDataRoot(): string {
  return mkdtempSync(join(tmpdir(), 'openkit-config-reload-race-'));
}

function writeWorkspaceConfig(dataRoot: string, workspaceId: string, body: string): void {
  const configRoot = join(dataRoot, 'workspaces', workspaceId, 'config');
  mkdirSync(configRoot, { recursive: true });
  writeFileSync(join(configRoot, 'workspace.jsonc'), body);
}

it('a Workspace that is created while a reload reads the files is still installed when the reload answers applied', async () => {
  const dataRoot = createDataRoot();
  const before = 'ws_00000000-0000-7000-8000-000000000001';
  const during = 'ws_00000000-0000-7000-8000-000000000002';
  try {
    writeWorkspaceConfig(dataRoot, before, '{"schemaVersion":1,"workspace":{"name":"Before"}}');
    const manager = createRuntimeConfigManager({ dataRoot });
    await manager.publishWorkspaceConfiguration(before, 'Before');
    const reloading = manager.reload({ dryRun: false, mode: 'safe' });
    // The scan of the files ends before the creation writes anything, so the tree that the
    // reload would install cannot hold the new Workspace.
    await control.scanned;
    writeWorkspaceConfig(dataRoot, during, '{"schemaVersion":1,"workspace":{"name":"During"}}');
    await manager.publishWorkspaceConfiguration(during, 'During');
    control.open!();
    expect((await reloading).status).toBe('applied');
    expect(manager.current().workspaceConfigs.some((entry) => entry.workspaceId === before)).toBe(
      true
    );
    expect(manager.current().workspaceConfigs.some((entry) => entry.workspaceId === during)).toBe(
      true
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
