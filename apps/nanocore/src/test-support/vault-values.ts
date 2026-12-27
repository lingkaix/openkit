import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { workspaceGenerationPath, workspaceLiveDir } from '../storage/fs-layout.js';
import { snapshotSqliteToPortableCopy } from '../storage/migrate.js';
import type { VaultEntryMetadata } from '../vault/vault-backend.js';
import { sealMaterial } from '../vault/vault-material.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import { findLiveFiles } from './live-data-root.js';

/** Storage-only fixtures use a disposable key. A use goes through an unlocked Vault. */
export function fixtureMaterial(owner: VaultEntryMetadata, referenceId: string, version: number) {
  return sealMaterial(randomBytes(32), { ...owner, referenceId, version }, randomBytes(32));
}

type Value = string | Uint8Array;

/** Check the live byte stream, including a match spanning consecutive files of the same pass. */
export function checkStoredBytes(
  core: { dataRoot: string },
  { present, forbidden = [] }: { present?: Value; forbidden?: readonly Value[] }
): void {
  const wanted = present === undefined ? undefined : Buffer.from(present);
  const excluded = forbidden.map((value) => Buffer.from(value));
  const overlap = Math.max(1, wanted?.length ?? 0, ...excluded.map((value) => value.length)) - 1;
  let tail = Buffer.alloc(0);
  const hits = findLiveFiles(core.dataRoot, (bytes, path, index) => {
    const data = index === 0 || !tail.length ? bytes : Buffer.concat([tail, bytes]);
    if (excluded.some((value) => data.includes(value)))
      throw new Error(`Forbidden stored bytes at ${path}`);
    tail = Buffer.from(data.subarray(Math.max(0, data.length - overlap)));
    return wanted !== undefined && data.includes(wanted);
  });
  if (wanted && !hits.length) throw new Error('Expected stored bytes in the complete Data Root.');
}

/** Observe bytes in one published copy. */
export async function storedBytes(
  core: { dataRoot: string },
  copyId: string,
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
