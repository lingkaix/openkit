// Contract: A-POL-35, A-POL-75, A-FLT-98, DA-1 — single-Workspace restore reads Server Policy
// from Core SQLite (`policy_heads`), never blocking a valid head on retired `config/server.jsonc`
// parsing, while preserving abort handling and fail-closed checks on missing or invalid heads.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readRestoreServerAuthority } from '../workspace/workspace-restore-steps.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { applyMigrations, withStagedDatabaseWrite } from './migrate.js';
import { EMPTY_CLOSED_THREADS, type UserStorageCaller } from './storage-caller.js';

const tempRoots: string[] = [];
const cleanups: Array<() => void> = [];

function createCoreRoot(options: { readonly seedServerPolicy: boolean }) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restore-srv-pol-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  try {
    applyMigrations(core);
  } finally {
    core.sqlite.close();
  }
  if (options.seedServerPolicy) {
    withStagedDatabaseWrite(coreDbPath(dataRoot), 'core', (tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
    });
  }
  const adminId = allocateEntityId('usr');
  const caller: UserStorageCaller = {
    kind: 'user',
    userId: adminId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  return { dataRoot, adminId, caller };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  await shutdownAllCoreStorageClients();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('readRestoreServerAuthority (A-POL-35, A-FLT-98, DA-1)', () => {
  it('reads a valid committed Core SQLite Server Policy head even when retired config/server.jsonc is corrupt or absent', async () => {
    const { dataRoot, adminId, caller } = createCoreRoot({ seedServerPolicy: true });

    // Fileless root (no config/server.jsonc at all) reads valid SQLite head cleanly.
    const fileless = await readRestoreServerAuthority(dataRoot, caller, adminId, [
      { userId: adminId, status: 'active' },
    ]);
    expect(fileless.currentServerPolicy).not.toBeNull();
    expect(
      fileless.currentServerPolicy !== null && 'unreadable' in fileless.currentServerPolicy
    ).toBe(false);
    expect(fileless.currentServerPolicy).toMatchObject({ schemaVersion: 1, statements: [] });

    // Corrupt retired config/server.jsonc MUST NOT block the valid committed SQLite Server Policy head!
    const configDir = join(dataRoot, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'server.jsonc'), '{ corrupt retired server file !!!', 'utf8');

    const withCorruptFile = await readRestoreServerAuthority(dataRoot, caller, adminId, [
      { userId: adminId, status: 'active' },
    ]);
    expect(withCorruptFile.currentServerPolicy).not.toBeNull();
    expect(
      withCorruptFile.currentServerPolicy !== null &&
        'unreadable' in withCorruptFile.currentServerPolicy
    ).toBe(false);
    expect(withCorruptFile.currentServerPolicy).toMatchObject({
      schemaVersion: 1,
      statements: [],
    });
  });

  it('fails closed as unreadable when Core SQLite has no initialized Server Policy head, even with a valid server.jsonc file', async () => {
    const { dataRoot, adminId, caller } = createCoreRoot({ seedServerPolicy: false });
    const configDir = join(dataRoot, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'server.jsonc'), '{"schemaVersion":1}\n', 'utf8');

    const authority = await readRestoreServerAuthority(dataRoot, caller, adminId, [
      { userId: adminId, status: 'active' },
    ]);
    expect(authority.currentServerPolicy).toEqual({ unreadable: true });
  });

  it('fails closed when a loaded Server Policy handle carries an invalidError', async () => {
    const { dataRoot, adminId, caller } = createCoreRoot({ seedServerPolicy: true });
    cleanups.push(
      registerLoadedServerPolicy(dataRoot, () => ({
        document: { schemaVersion: 1, statements: [] },
        revision: 'sha256:test',
        hasActiveStatements: false,
        hasUserProhibitions: false,
        invalidError: new Error('injected loaded server policy failure'),
      }))
    );

    const authority = await readRestoreServerAuthority(dataRoot, caller, adminId, [
      { userId: adminId, status: 'active' },
    ]);
    expect(authority.currentServerPolicy).toEqual({ unreadable: true });
  });

  it('propagates AbortSignal abort errors instead of swallowing them as unreadable', async () => {
    const { dataRoot, adminId, caller } = createCoreRoot({ seedServerPolicy: true });
    const controller = new AbortController();
    const abortError = new Error('restore-budget-aborted');
    controller.abort(abortError);

    await expect(
      readRestoreServerAuthority(
        dataRoot,
        caller,
        adminId,
        [{ userId: adminId, status: 'active' }],
        controller.signal
      )
    ).rejects.toBe(abortError);
  });
});
