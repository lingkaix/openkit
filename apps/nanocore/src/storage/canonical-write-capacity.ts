import {
  type NativeFilePermissions,
  writeCanonicalFileAtomic,
  writeCanonicalFileAtomicAsync,
} from '@openkit/storage';
import { FileStorageAdmission, type FileStorageReservation } from './artifacts/file-admission.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';

let activeAdmission: FileStorageAdmission | undefined;
let activePreparedReservation: FileStorageReservation | undefined;

/** Uses the existing disk-capacity owner or an already-admitted reservation during one synchronous canonical mutation, including compensation and event appends. No asynchronous work may escape this scope. */
export function withCanonicalFileWriteAdmission<T>(
  admission: FileStorageAdmission | FileStorageReservation | undefined,
  write: () => T
): T {
  const previousAdmission = activeAdmission;
  const previousPrepared = activePreparedReservation;
  if (admission && 'reserve' in admission) {
    activeAdmission = admission;
    activePreparedReservation = undefined;
  } else {
    activeAdmission = undefined;
    activePreparedReservation = admission;
  }
  try {
    const result = write();
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('Canonical write admission requires a synchronous mutation.');
    }
    return result;
  } finally {
    activeAdmission = previousAdmission;
    activePreparedReservation = previousPrepared;
  }
}

/** Reserves the exact pending serialized bytes and bounded filesystem overhead before creating a temporary file or appending. Other requests keep their existing reservations. */
export function reserveCanonicalFileWrite(
  byteLength: number,
  publication?: {
    readonly path: string;
    readonly admission?: Pick<FileStorageAdmission, 'reserve'>;
  }
): FileStorageReservation | undefined {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0)
    throw new Error('Canonical write length is invalid.');
  if (publication)
    return (
      publication.admission ??
      new FileStorageAdmission(publication.path, () => BigInt(DEFAULT_FILE_RESERVE_BYTES))
    ).reserve(
      {
        stagingBytes: 0n,
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: BigInt(byteLength),
      },
      'control'
    );
  if (activePreparedReservation?.consumePrepared) {
    return activePreparedReservation.consumePrepared(byteLength);
  }
  return activeAdmission?.reserve({
    stagingBytes: BigInt(byteLength),
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 65_536n,
  });
}

/**
 * Writes complete bytes durably through a same-directory temporary file.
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
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
  const reservation = reserveCanonicalFileWrite(byteLength);
  writeCanonicalFileAtomic(path, content, byteLength, reservation, mode, publication);
}

/** Explicit async capacity admission input; never uses module-global state across awaits. */
export type AsyncCanonicalWriteAdmission =
  | FileStorageAdmission
  | FileStorageReservation
  | {
      readonly path: string;
      readonly admission?: Pick<FileStorageAdmission, 'reserveAsync'>;
      readonly priority?: 'ordinary' | 'control';
      readonly signal?: AbortSignal;
    };

/** Reserves pending serialized bytes asynchronously using an explicit admission owner or prepared sub-claim. */
export async function reserveCanonicalFileWriteAsync(
  byteLength: number,
  admission?: AsyncCanonicalWriteAdmission,
  signal?: AbortSignal
): Promise<FileStorageReservation | undefined> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(byteLength) || byteLength < 0)
    throw new Error('Canonical write length is invalid.');
  if (!admission) return undefined;
  if ('path' in admission) {
    const effectiveSignal = admission.signal ?? signal;
    effectiveSignal?.throwIfAborted();
    const owner =
      admission.admission ??
      new FileStorageAdmission(admission.path, () => BigInt(DEFAULT_FILE_RESERVE_BYTES));
    const priority = admission.priority ?? 'control';
    return await owner.reserveAsync(
      priority === 'control'
        ? {
            stagingBytes: 0n,
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: BigInt(byteLength),
          }
        : {
            stagingBytes: BigInt(byteLength),
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: 65_536n,
          },
      effectiveSignal ? { priority, signal: effectiveSignal } : priority
    );
  }
  if ('reserveAsync' in admission) {
    return await admission.reserveAsync(
      {
        stagingBytes: BigInt(byteLength),
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: 65_536n,
      },
      signal ? { signal } : 'ordinary'
    );
  }
  if (admission.consumePrepared) {
    return admission.consumePrepared(byteLength);
  }
  return admission;
}

/** Writes complete bytes durably off-loop through a same-directory temporary file with explicit reservation ownership. */
export async function writeFileAtomicAsync(
  path: string,
  content: string | Uint8Array,
  options: {
    readonly admission?: AsyncCanonicalWriteAdmission;
    readonly mode?: number | NativeFilePermissions;
    readonly publication?: 'replace' | 'create';
    readonly signal?: AbortSignal;
  } = {}
): Promise<void> {
  const { admission, mode, publication = 'replace', signal } = options;
  signal?.throwIfAborted();
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
  const reservation = await reserveCanonicalFileWriteAsync(byteLength, admission, signal);
  await writeCanonicalFileAtomicAsync(
    path,
    content,
    byteLength,
    reservation,
    mode,
    publication,
    signal
  );
}
