import {
  type NativeFilePermissions,
  writeCanonicalFileAtomic,
  writeCanonicalFileAtomicAsync,
} from '@openkit/storage';

const byteLengthOf = (content: string | Uint8Array) =>
  typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;

/**
 * Writes one small complete file durably through a temporary file in the same directory. A disk without
 * room for it refuses the write, and an existing file then keeps its content. Large files of a person or
 * a Worker reserve their room first, with the configured `FileStorageAdmission`.
 *
 * @param path Target file path.
 * @param content Complete file content.
 * @param mode Exact numeric mode, native creation and replacement permissions, or the private default.
 * @param publication Replace by rename, or create by link without clobbering an existing file.
 */
export function writeFileAtomic(
  path: string,
  content: string | Uint8Array,
  mode?: number | NativeFilePermissions,
  publication: 'replace' | 'create' = 'replace'
): void {
  writeCanonicalFileAtomic(path, content, byteLengthOf(content), undefined, mode, publication);
}

/** Does the same as `writeFileAtomic` without holding the event loop. */
export async function writeFileAtomicAsync(
  path: string,
  content: string | Uint8Array
): Promise<void> {
  const byteLength = byteLengthOf(content);
  await writeCanonicalFileAtomicAsync(path, content, byteLength, undefined, undefined, 'replace');
}
