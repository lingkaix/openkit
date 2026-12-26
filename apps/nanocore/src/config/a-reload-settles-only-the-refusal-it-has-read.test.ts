import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from './runtime-config.js';

/** Holds the next read of the files after its scan, so that a case can act while a reload runs. */
const control = vi.hoisted(() => ({
  holds: false,
  scanned: undefined as Promise<void> | undefined,
  open: undefined as (() => void) | undefined,
}));

vi.mock('../storage/file-worker-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../storage/file-worker-client.js')>();
  return {
    ...original,
    fileWorkerReadConfigTree: async (
      ...input: Parameters<typeof original.fileWorkerReadConfigTree>
    ) => {
      const scanning = original.fileWorkerReadConfigTree(...input);
      if (!control.holds) return scanning;
      control.holds = false;
      const held = Promise.withResolvers<void>();
      control.scanned = scanning.then(() => undefined);
      control.open = held.resolve;
      const tree = await scanning;
      await held.promise;
      return tree;
    },
  };
});

const [one, other] = [
  'ws_00000000-0000-7000-8000-000000000001',
  'ws_00000000-0000-7000-8000-000000000002',
];
let dataRoot: string;
beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-channel-refusal-'));
  for (const id of [one, other]) {
    const config = join(dataRoot, 'workspaces', id, 'config');
    mkdirSync(config, { recursive: true });
    writeFileSync(
      join(config, 'workspace.jsonc'),
      '{"schemaVersion":1,"workspace":{"name":"Work"}}'
    );
  }
});
afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

const reload = (manager: ReturnType<typeof createRuntimeConfigManager>) =>
  manager.reload({ dryRun: false, mode: 'safe' });

it('keeps a refusal that failed after the reload had read the files, and a later reload settles it', async () => {
  const manager = createRuntimeConfigManager({ dataRoot });
  expect((await reload(manager)).status).toBe('applied');
  manager.blockChannels(one, 'reloaded');
  control.holds = true;
  const reloading = reload(manager);
  await vi.waitFor(() => control.scanned ?? Promise.reject(new Error('No read yet')));
  // The second refusal of the same Workspace fails while the reload holds the older files.
  manager.blockChannels(one, 'reloaded');
  control.open!();
  expect((await reloading).status).toBe('applied');
  expect(manager.refusesChannels(one)).toBe(true);
  expect(manager.refusesChannels(other)).toBe(false);

  expect((await reload(manager)).status).toBe('applied');
  expect(manager.refusesChannels(one)).toBe(false);
});

it('keeps the refusal of an update that still runs, and of one whose publication failed', async () => {
  const manager = createRuntimeConfigManager({ dataRoot });
  await reload(manager);
  manager.blockChannels(one, 'published');
  expect((await reload(manager)).status).toBe('applied');
  expect(manager.refusesChannels(one)).toBe(true);

  await manager.publishWorkspaceChannels(one, 'off');
  expect(manager.refusesChannels(one)).toBe(true);
  await manager.publishWorkspaceChannels(one, 'on');
  expect(manager.refusesChannels(one)).toBe(false);

  const missing = 'ws_00000000-0000-7000-8000-000000000003';
  manager.blockChannels(missing, 'published');
  await expect(manager.publishWorkspaceChannels(missing, 'on')).rejects.toThrow();
  expect(manager.isBlockingChannels(missing)).toBe(true);
});
