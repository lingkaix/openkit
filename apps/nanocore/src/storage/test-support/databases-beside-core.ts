import { openCoreDb, openWorkspaceDb } from '../db.js';

/** Core writes to the same file while it runs, so a write here waits for its turn and does not fail at once. */
const WAIT_FOR_CORE = 'busy_timeout = 5000';

/** Opens the Core database for a test that writes while a Core runs. */
export function openCoreDbBesideCore(dataRoot: string): ReturnType<typeof openCoreDb> {
  const db = openCoreDb(dataRoot);
  db.sqlite.pragma(WAIT_FOR_CORE);
  return db;
}

/** Opens a Workspace database for a test that writes while a Core runs. */
export function openWorkspaceDbBesideCore(
  dataRoot: string,
  workspaceId: string
): ReturnType<typeof openWorkspaceDb> {
  const db = openWorkspaceDb(dataRoot, workspaceId);
  db.sqlite.pragma(WAIT_FOR_CORE);
  return db;
}
