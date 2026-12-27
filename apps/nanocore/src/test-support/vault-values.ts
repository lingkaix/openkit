import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { workspaceGenerationPath, workspaceLiveDir } from '../storage/fs-layout.js';
import { snapshotSqliteToPortableCopy } from '../storage/migrate.js';
import type { VaultEntryMetadata } from '../vault/vault-backend.js';
import { sealMaterial } from '../vault/vault-material.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';

/** Storage-only fixtures use a disposable key. A use goes through an unlocked Vault. */
export function fixtureMaterial(owner: VaultEntryMetadata, referenceId: string, version: number) {
  return sealMaterial(randomBytes(32), { ...owner, referenceId, version }, randomBytes(32));
}

/** Observe bytes in a synthetic deployment or one of its published copies. */
export async function storedBytes(
  core: { dataRoot: string },
  copyId?: string,
  outside: readonly string[] = []
): Promise<Buffer> {
  const entries = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  const files = entries.filter(
    (entry) =>
      entry.isFile() &&
      !outside.some((dir) => entry.parentPath === dir || entry.parentPath.startsWith(dir + sep)) &&
      (!copyId || entry.parentPath.includes(copyId))
  );
  return Buffer.concat(
    await Promise.all(files.map(({ parentPath, name }) => readFile(join(parentPath, name))))
  );
}

/** Install the owner's move copy in a stopped first-generation fixture. */
export function installWorkspaceMoveCopy(dataRoot: string, workspaceId: string) {
  const path = workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1);
  const copy = `${path}.move`;
  snapshotSqliteToPortableCopy(path, copy, { scrubVault: makeVaultHistoryInert });
  renameSync(copy, path);
}
