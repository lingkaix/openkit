import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareRollbackCandidate } from './rollback-preparation.js';
import { ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE } from './rollback-preparation-cleanup.js';

const hooks = vi.hoisted(() => ({
  copyMode: 'passthrough' as 'passthrough' | 'partial-unlink-eio' | 'partial-leave-eio' | 'eexist',
  failParentSync: false,
  syncedDirs: [] as string[],
}));

vi.mock('@openkit/storage', async (original) => {
  const storage = await original<typeof import('@openkit/storage')>();
  return {
    ...storage,
    copyVerifiedFile: async (input: Parameters<typeof storage.copyVerifiedFile>[0]) => {
      if (input.destinationPath === undefined) {
        throw new Error('Rollback preparation must copy to a candidate path.');
      }
      if (hooks.copyMode === 'partial-unlink-eio') {
        writeFileSync(input.destinationPath, 'partial-bytes');
        unlinkSync(input.destinationPath);
        const error = new Error('simulated copy write EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      if (hooks.copyMode === 'partial-leave-eio') {
        writeFileSync(input.destinationPath, 'partial-bytes-left-behind');
        const error = new Error('simulated copy write EIO with leftover') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      if (hooks.copyMode === 'eexist') {
        const error = new Error('EEXIST: file already exists') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      return storage.copyVerifiedFile(input);
    },
    syncCanonicalDirectoryAsync: async (path: string) => {
      hooks.syncedDirs.push(path);
      if (hooks.failParentSync) {
        const error = new Error('simulated parent fsync EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return storage.syncCanonicalDirectoryAsync(path);
    },
  };
});

const roots: string[] = [];

afterEach(() => {
  hooks.copyMode = 'passthrough';
  hooks.failParentSync = false;
  hooks.syncedDirs.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makePreparationRequest() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'light-app-rollback-a2-'));
  roots.push(dataRoot);
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const appId = randomUUID();
  const snapshotId = randomUUID();
  const root = join(dataRoot, 'workspaces', workspaceId, 'light-apps', appId);
  const snapshotsDir = join(root, 'snapshots');
  mkdirSync(snapshotsDir, { recursive: true });
  const payload = Buffer.from('not-a-valid-sqlite-database');
  const sourcePath = join(snapshotsDir, `${snapshotId}.sqlite`);
  writeFileSync(sourcePath, payload);
  const candidatePath = join(root, `restore-${randomUUID()}.sqlite`);
  const sha256 = `sha256:${createHash('sha256').update(payload).digest('hex')}`;
  return {
    dataRoot,
    workspaceId,
    appId,
    root,
    snapshotId,
    candidatePath,
    expectedBytes: payload.length,
    expectedSha256: sha256,
    expectedDefinitionVersion: sha256,
  };
}

describe('Light App rollback preparation durable parent sync (A2)', () => {
  it('syncs the bound parent directory after a partial copy unlink before signaling clean failure', async () => {
    const req = makePreparationRequest();
    hooks.copyMode = 'partial-unlink-eio';

    await expect(prepareRollbackCandidate(req)).rejects.toMatchObject({
      code: 'unavailable',
      message: 'App rollback candidate preparation failed.',
    });

    expect(hooks.syncedDirs).toEqual([req.root]);
    expect(existsSync(req.candidatePath)).toBe(false);
  });

  it('signals incomplete cleanup when parent directory sync fails after a partial copy unlink', async () => {
    const req = makePreparationRequest();
    hooks.copyMode = 'partial-unlink-eio';
    hooks.failParentSync = true;

    await expect(prepareRollbackCandidate(req)).rejects.toMatchObject({
      code: 'unavailable',
      message: ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE,
    });

    expect(hooks.syncedDirs).toEqual([req.root]);
    expect(existsSync(req.candidatePath)).toBe(false);
  });

  it('never unlinks by path and signals incomplete cleanup when a failed copy leaves the candidate behind', async () => {
    const req = makePreparationRequest();
    hooks.copyMode = 'partial-leave-eio';

    await expect(prepareRollbackCandidate(req)).rejects.toMatchObject({
      code: 'unavailable',
      message: ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE,
    });

    expect(hooks.syncedDirs).toEqual([]);
    expect(existsSync(req.candidatePath)).toBe(true);
  });

  it('rethrows EEXIST directly with zero unlink and zero parent directory sync', async () => {
    const req = makePreparationRequest();
    writeFileSync(req.candidatePath, 'pre-existing-owner-candidate');
    hooks.copyMode = 'eexist';

    await expect(prepareRollbackCandidate(req)).rejects.toMatchObject({ code: 'EEXIST' });

    expect(hooks.syncedDirs).toEqual([]);
    expect(existsSync(req.candidatePath)).toBe(true);
  });

  it('signals incomplete cleanup when validation fails and parent sync fails during owned discard', async () => {
    const req = makePreparationRequest();
    hooks.copyMode = 'passthrough';
    hooks.failParentSync = true;

    await expect(prepareRollbackCandidate(req)).rejects.toMatchObject({
      code: 'unavailable',
      message: ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE,
    });

    expect(hooks.syncedDirs).toContain(req.root);
    expect(existsSync(req.candidatePath)).toBe(false);
  });
});
