import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import type { Actor } from '../../auth/identity.js';
import { coreDbPath } from '../fs-layout.js';
import type { UserStorageCaller } from '../storage-caller.js';

/** Issue once per synthetic administrator, before restore or any withdrawal of authority. */
export function seedRestoreActor(dataRoot: string, caller: UserStorageCaller) {
  if (!caller.isDeploymentAdministrator) {
    throw new Error('Restore fixture requires an administrator.');
  }
  const tokenId = allocateEntityId('tok');
  const core = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    const issued = core
      .prepare(`INSERT INTO openkit_access_tokens
        (token_id, token_hash, owner_user_id, scope, workspace_ids_json, status, issued_at, expires_at)
        SELECT ?, ?, id, 'server-admin', '[]', 'active', '2000-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'
        FROM users WHERE id = ? AND kind = 'human' AND status = 'active'`)
      .run(tokenId, sha256Hex(tokenId), caller.userId);
    if (issued.changes !== 1) throw new Error('Restore fixture requires an active human User.');
  } finally {
    core.close();
  }
  return {
    kind: 'token',
    userId: caller.userId,
    tokenId,
    tokenScope: 'server-admin',
  } satisfies Actor;
}
