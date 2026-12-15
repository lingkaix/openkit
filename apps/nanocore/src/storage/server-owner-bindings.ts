import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { BootConfigError } from '../config/mode.js';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { freezeEntry } from './core-write-command.js';
import type { ServerOwnerDescriptor } from './core-write-types.js';
import {
  openServerOwnerReadConnection,
  openUserReadDb,
  readWorkspaceLifecycleAtRoot,
  type UserDb,
} from './db.js';
import { ensureUserLayout, serverStoragePath, userDbPath } from './fs-layout.js';
import { reserveMainScopeReadAcquisition } from './main-read-handles.js';
import { hasPendingUserMigrations, ServerOwnerAdmissionError } from './migrate.js';

type ControlStoreClient = ReturnType<typeof getControlStoreWorkerClient>;

/** Advisory Main lifecycle check plus pure in-memory mutation scope entry (SUP-W1-RULEB-SCOPE-1214 rev3, main-sync-io-1213). */
export function enterWorkspaceMutationGate(
  client: ControlStoreClient,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): (() => void) | null {
  if (exclusion === 'ordinary') {
    const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
    if (current && current.state !== 'active') return null;
  }
  return client.enterWorkspaceMutation(dataRoot, workspaceId, exclusion);
}

/** Advisory Main lifecycle check plus pure in-memory mutation scope status (SUP-W1-RULEB-SCOPE-1214 rev3, main-sync-io-1213). */
export function isWorkspaceMutationGateClosed(
  client: ControlStoreClient,
  dataRoot: string,
  workspaceId: string,
  exclusion: 'ordinary' | 'capture' = 'ordinary'
): boolean {
  if (client.isWorkspaceMutationClosed(dataRoot, workspaceId, exclusion)) return true;
  if (exclusion !== 'ordinary') return false;
  const current = readWorkspaceLifecycleAtRoot(dataRoot, workspaceId);
  return current !== undefined && current.state !== 'active';
}

/** Owns each serving reader through the exact acknowledged writer generation. */
export async function openServerOwnerReadDb(
  client: ControlStoreClient,
  dataRoot: string,
  owner: ServerOwnerDescriptor['owner']
): Promise<Database.Database> {
  const database = `server-owner:${serverStoragePath(dataRoot, owner)}`;
  const opening = client.openings.get(database);
  if (
    !opening?.acknowledged ||
    !opening.identity ||
    !opening.command.dataRoot ||
    opening.command.serverOwner?.owner !== owner
  )
    throw new ServerOwnerAdmissionError('recovery-required');
  const assertCurrent = (identity: string) => {
    if (
      client.stopping ||
      opening.retirement ||
      client.entry.isOpeningHostFailed(opening) ||
      client.openings.get(database) !== opening ||
      opening.identity !== identity
    )
      throw new ServerOwnerAdmissionError('recovery-required');
  };
  assertCurrent(opening.identity);
  const release = reserveMainScopeReadAcquisition(opening.path);
  try {
    return await openServerOwnerReadConnection(opening.command.dataRoot, owner, assertCurrent);
  } finally {
    release();
  }
}

/**
 * Native ownership precedes cold reads; acknowledged current reads need no healthy writer.
 * Existing-only callers return synchronously for a missing scope and never create it.
 */
export function openInitializedUserReadDb(
  client: ControlStoreClient,
  dataRoot: string,
  userId: string
): Promise<UserDb>;
export function openInitializedUserReadDb(
  client: ControlStoreClient,
  dataRoot: string,
  userId: string,
  options: { readonly existingOnly: true }
): Promise<UserDb> | undefined;
export function openInitializedUserReadDb(
  client: ControlStoreClient,
  dataRoot: string,
  userId: string,
  options: { readonly existingOnly?: true } = {}
): Promise<UserDb> | undefined {
  options = freezeEntry(options);
  try {
    if (options.existingOnly) assertScopeAdmitted(dataRoot, 'user', userId);
    else ensureUserLayout(dataRoot, userId);
    const path = userDbPath(dataRoot, userId);
    const database = `user:${path}`;
    const opening = client.openings.get(database);
    // Select a missing scope without yielding, so its original no-file read cannot
    // race the first native initialization. A pending original OPEN still owns readiness.
    const existing = opening || statSync(path, { throwIfNoEntry: false });
    if (options.existingOnly && !existing) return undefined;
    return (async () => {
      const releaseAcquisition = reserveMainScopeReadAcquisition(path);
      try {
        if (opening?.retirement) throw new ControlStoreWorkerError('busy', 'not-committed');
        if (opening) {
          if (
            !isDeepStrictEqual(opening.command, {
              database,
              path,
              create: opening.command.create,
              initialize: 'user',
            })
          )
            throw new ControlStoreWorkerError('invalid-request', 'not-committed');
          // Never infer first-create readiness from the file or repair an unknown original opening.
          if (!opening.acknowledged) await opening.promise;
          try {
            const current = statSync(path);
            if (
              realpathSync(path) !== opening.path ||
              `${current.dev}:${current.ino}` !== opening.identity
            )
              throw new Error('User database binding changed.');
          } catch {
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          }
        }
        if (opening && statSync(path, { throwIfNoEntry: false })) {
          const reader = openUserReadDb(dataRoot, userId);
          try {
            if (!hasPendingUserMigrations(reader.sqlite)) return reader;
          } catch (error) {
            reader.sqlite.close();
            throw error;
          }
          reader.sqlite.close();
          throw new ControlStoreWorkerError('precondition', 'not-committed');
        }
        // Cold readonly WAL connections create sidecars without owning their final cleanup.
        // Admit the existing native owner first, including when the file is already current.
        try {
          await client.open({
            database,
            path,
            create: !options.existingOnly && !existing,
            initialize: 'user',
          });
        } catch (error) {
          // Cold ownership must preserve the User read API's unsupported-history refusal.
          if (
            error instanceof ControlStoreWorkerError &&
            error.code === 'migration_unsupported_user'
          ) {
            const refusal = new BootConfigError(
              error.code,
              'Unsupported user native Drizzle ledger identity.'
            );
            refusal.cause = error;
            throw refusal;
          }
          throw error;
        }
        const reader = openUserReadDb(dataRoot, userId);
        try {
          if (hasPendingUserMigrations(reader.sqlite))
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          return reader;
        } catch (error) {
          reader.sqlite.close();
          throw error;
        }
      } finally {
        releaseAcquisition();
      }
    })();
  } catch (error) {
    return Promise.reject(error);
  }
}
