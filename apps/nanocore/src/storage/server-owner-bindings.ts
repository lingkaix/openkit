import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getCoreStorageClient } from './core-write-entry.js';
import { openUserDb, readWorkspaceLifecycleAtRoot } from './db.js';
import { ensureUserLayout, userDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { userTarget } from './workspace-target.js';

interface WorkspaceGateState {
  ordinary: number;
  capture: number;
  frozen: number;
}

const workspaceGates = new Map<string, WorkspaceGateState>();

function gateKey(dataRoot: string, workspaceId: string): string {
  return `${resolve(dataRoot)}\0${workspaceId}`;
}

function getOrCreateGate(key: string): WorkspaceGateState {
  let state = workspaceGates.get(key);
  if (!state) {
    state = { ordinary: 0, capture: 0, frozen: 0 };
    workspaceGates.set(key, state);
  }
  return state;
}

/** Acquires a process-local freeze fence on a Workspace across backup/archive/deletion cutovers. */
export function enterWorkspaceFreezeScope(dataRoot: string, workspaceId: string): () => void {
  const key = gateKey(dataRoot, workspaceId);
  const state = getOrCreateGate(key);
  state.frozen += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.frozen = Math.max(0, state.frozen - 1);
    if (state.frozen === 0 && state.ordinary === 0 && state.capture === 0) {
      workspaceGates.delete(key);
    }
  };
}

/** Advisory Main lifecycle check plus pure in-memory mutation scope entry. */
export function enterWorkspaceMutationGate(
  _client: unknown,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): (() => void) | null {
  const key = gateKey(dataRoot, workspaceId);
  const existing = workspaceGates.get(key);
  if (existing && existing.frozen > 0) return null;
  if (exclusion === 'ordinary') {
    const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
    if (current && current.state !== 'active') return null;
  }
  const state = getOrCreateGate(key);
  if (exclusion === 'ordinary') state.ordinary += 1;
  else state.capture += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (exclusion === 'ordinary') state.ordinary = Math.max(0, state.ordinary - 1);
    else state.capture = Math.max(0, state.capture - 1);
    if (state.frozen === 0 && state.ordinary === 0 && state.capture === 0) {
      workspaceGates.delete(key);
    }
  };
}

/** Advisory Main lifecycle check plus pure in-memory mutation scope status. */
export function isWorkspaceMutationGateClosed(
  _client: unknown,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): boolean {
  const state = workspaceGates.get(gateKey(dataRoot, workspaceId));
  if (state && state.frozen > 0) return true;
  if (exclusion !== 'ordinary') return false;
  const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
  return current !== undefined && current.state !== 'active';
}

/** Initializes a missing User database on first mutation and admits it on the off-Main storage worker. */
export async function initializeUserStorage(
  _client: unknown,
  dataRoot: string,
  userId: string
): Promise<void> {
  const path = userDbPath(dataRoot, userId);
  if (!existsSync(path)) {
    ensureUserLayout(dataRoot, userId);
    const userDb = openUserDb(dataRoot, userId);
    try {
      applyScopedMigrations(userDb);
    } finally {
      userDb.sqlite.close();
    }
  }
  await getCoreStorageClient(dataRoot).openDb(userTarget(dataRoot, userId));
}
