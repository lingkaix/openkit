import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/workspace-membership-context.js';
import { openWorkspaceGenerationSqliteForWorker } from '../storage/db.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';

/**
 * Test-only fixture helper: opens a Workspace generation directly to arrange or inspect
 * membership rows outside production runtime paths.
 */
export function withTestWorkspaceMembershipWriteTransaction<T>(
  dataRoot: string,
  workspaceId: string,
  generation: number,
  fn: (wsSqlite: Database.Database) => T
): T {
  const path = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  if (!existsSync(path)) {
    throw new Error('Workspace database generation is unavailable for test membership setup.');
  }
  const sqlite = openWorkspaceGenerationSqliteForWorker(path, {
    readonly: false,
    busyTimeoutMs: 5000,
  });
  try {
    const result = sqlite.transaction(() => fn(sqlite)).immediate();
    invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
    return result;
  } finally {
    sqlite.close();
  }
}
