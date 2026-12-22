import { dirname, isAbsolute, join, resolve } from 'node:path';
import { RequestIdSchema, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { WorkspaceSnapshotReportSchema } from '@openkit/protocol/retained';
import {
  copyVerifiedFile,
  readCanonicalPathIdentity,
  removeIdentifiedCanonicalEntry,
  removePrivateTree,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { z } from 'zod';
import { workspaceGenerationPath } from './fs-layout.js';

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
      activeTargetMemberIds: z.array(UserIdSchema).optional(),
      predecessor: z
        .strictObject({
          parent: fileIdentity,
          files: z.array(
            z.strictObject({
              suffix: z.enum(['', '-wal', '-shm', '-journal']),
              identity: fileIdentity,
            })
          ),
        })
        .optional(),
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
export const restoreDatabaseSuffixes = ['', '-wal', '-shm', '-journal'] as const;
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

/** Captures the exact selected generation's files before W1 selects its successor. */
export async function captureRestorePredecessor(
  dataRoot: string,
  inventory: RestoreInventory
): Promise<NonNullable<RestoreInventory['candidate']>['predecessor']> {
  if (inventory.predecessor === null) return undefined;
  const path = workspaceGenerationPath(
    destination(dataRoot, inventory.workspaceId, ''),
    inventory.workspaceId,
    inventory.predecessor
  );
  const parent = await readCanonicalPathIdentity(dirname(path));
  const files = [];
  for (const suffix of restoreDatabaseSuffixes) {
    const identity = await readCanonicalPathIdentity(path + suffix);
    if (identity) files.push({ suffix, identity });
  }
  if (!parent || !files.some(({ suffix }) => suffix === ''))
    throw new Error('Workspace restore predecessor is unavailable.');
  return { parent, files };
}

/** Reaps only the predecessor files still matching the proof recorded before W1. */
export async function reapRestorePredecessor(inventory: RestoreInventory, path: string) {
  const proof = inventory.candidate?.predecessor;
  if (!proof) throw new Error('Workspace restore predecessor proof is unavailable.');
  for (const suffix of restoreDatabaseSuffixes) {
    const identity = await readCanonicalPathIdentity(path + suffix);
    if (!identity) continue;
    if (!proof.files.some((file) => file.suffix === suffix && file.identity === identity))
      throw new Error('Workspace restore predecessor file identity changed.');
    await removeIdentifiedCanonicalEntry(
      { path: path + suffix, directory: false, identity },
      proof.parent
    );
  }
  syncCanonicalDirectory(dirname(path));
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
