import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { VaultEntryMetadata } from '../vault/vault-backend.js';
import { sealMaterial } from '../vault/vault-material.js';

/** Storage-only fixtures use a disposable key. A use goes through an unlocked Vault. */
export function fixtureMaterial(owner: VaultEntryMetadata, referenceId: string, version: number) {
  return sealMaterial(randomBytes(32), { ...owner, referenceId, version }, randomBytes(32));
}

/** Observe bytes in a synthetic deployment or one of its published copies. */
export async function storedBytes(core: { dataRoot: string }, copyId?: string): Promise<Buffer> {
  const entries = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  const files = entries.filter(
    (entry) => entry.isFile() && (!copyId || entry.parentPath.includes(copyId))
  );
  return Buffer.concat(
    await Promise.all(files.map(({ parentPath, name }) => readFile(join(parentPath, name))))
  );
}
