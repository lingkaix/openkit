import { dirname, isAbsolute, join, resolve } from 'node:path';
import { WorkspaceSnapshotReportSchema } from '@openkit/app-api-schemas';
import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import {
  copyVerifiedFile,
  readCanonicalPathIdentity,
  removeIdentifiedCanonicalEntry,
  removePrivateTree,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { z } from 'zod';

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const fileIdentity = z.string().regex(/^\d+:\d+$/);
const positive = z.number().int().positive();
const workspacePath = z
  .string()
  .refine(
    (path) =>
      !isAbsolute(path) &&
      !path.includes('\\') &&
      path.split('/').every((part) => part !== '' && part !== '..' && part !== '.')
  );

/** The Core retention root for one admitted candidate and its Workspace-local Blob refs. */
export const RestoreInventorySchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  inputHash: digest,
  predecessor: positive.nullable(),
  generation: positive,
  deadline: positive,
  stageIdentity: fileIdentity,
  blobDigests: z.array(digest),
  candidate: z
    .strictObject({
      result: WorkspaceSnapshotReportSchema,
      files: z.array(
        z.strictObject({
          path: workspacePath,
          bytes: z.number().int().nonnegative(),
          sha256: digest,
          owned: z.strictObject({ identity: fileIdentity, parent: fileIdentity }).optional(),
        })
      ),
    })
    .optional(),
});
export type RestoreInventory = z.infer<typeof RestoreInventorySchema>;
// A Workspace ID sentinel cannot collide with the UUID of an operator request.
export const restoreInventoryCommand = 'workspace.backup-restore';

export function restoreInventoryKey(workspaceId: string): string {
  return JSON.stringify([restoreInventoryCommand, workspaceId, workspaceId]);
}

export function restoreStagePath(
  dataRoot: string,
  inventory: Pick<RestoreInventory, 'workspaceId' | 'requestId'>
): string {
  return join(
    dataRoot,
    'server',
    'backups',
    `.workspace-admission-${inventory.workspaceId}-${inventory.requestId}`
  );
}

function destination(dataRoot: string, workspaceId: string, path: string): string {
  return resolve(dataRoot, 'workspaces', workspaceId, path);
}

export async function verifyRestoreCandidate(
  dataRoot: string,
  inventory: RestoreInventory
): Promise<boolean> {
  if (
    !inventory.candidate ||
    inventory.candidate.result.workspaceId !== inventory.workspaceId ||
    inventory.deadline <= Date.now()
  )
    return false;
  const paths = new Set(inventory.candidate.files.map((file) => file.path));
  const database = `db/ws_${inventory.workspaceId}.gen_${inventory.generation}.sqlite`;
  if (paths.size !== inventory.candidate.files.length || !paths.has(database)) return false;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (
      await readCanonicalPathIdentity(
        destination(dataRoot, inventory.workspaceId, database + suffix)
      )
    )
      return false;
  }
  for (const file of inventory.candidate.files) {
    const path = destination(dataRoot, inventory.workspaceId, file.path);
    if (
      file.owned &&
      ((await readCanonicalPathIdentity(path)) !== file.owned.identity ||
        (await readCanonicalPathIdentity(dirname(path))) !== file.owned.parent)
    )
      return false;
    await copyVerifiedFile({
      sourcePath: path,
      expectedBytes: file.bytes,
      expectedSha256: file.sha256,
      maxBytes: file.bytes,
    });
  }
  return inventory.deadline > Date.now();
}

/** Remove only this inventory's exact private stage and entries never selected by W1. */
export async function reapRestoreInventory(
  dataRoot: string,
  inventory: RestoreInventory,
  committed: boolean
): Promise<void> {
  const stage = restoreStagePath(dataRoot, inventory);
  if ((await readCanonicalPathIdentity(stage)) === inventory.stageIdentity) {
    await removePrivateTree(stage);
    syncCanonicalDirectory(dirname(stage));
  }
  if (committed) return;
  for (const file of inventory.candidate?.files ?? []) {
    if (!file.owned) continue;
    const path = destination(dataRoot, inventory.workspaceId, file.path);
    if ((await readCanonicalPathIdentity(path)) !== file.owned.identity) continue;
    await removeIdentifiedCanonicalEntry(
      { path, directory: false, identity: file.owned.identity },
      file.owned.parent
    );
    syncCanonicalDirectory(dirname(path));
  }
}
