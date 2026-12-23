import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { removePrivateTree } from '@openkit/storage';

/** An authorized immutable source. Emit at most 64KiB per chunk and honor cancellation. */
export interface MediaByteSource {
  sourceKey: string;
  revision: string;
  originalDigest: string;
  byteLength: number;
  open(signal: AbortSignal): AsyncIterable<Uint8Array>;
}
/** Digest of the observed processor versions and actual enforced invocation/resource configuration; it is not binary or image attestation. */
export interface MediaResourceProfile {
  resourceProfileDigest: string;
}
/** Existing shared disk-owner reservation; completed writes become occupied filesystem bytes. */
export interface MediaStageReservation {
  recordWritten(bytes: bigint): void;
  release(): void;
}
/** Closed infrastructure failures, without peer text, host paths or source bodies. */
export class MediaProcessFailure extends Error {
  constructor(
    readonly reason:
      | 'source-unavailable'
      | 'source-changed'
      | 'resource-limited'
      | 'cleanup-unavailable'
  ) {
    super(reason);
  }
}
/** Validates immutable source metadata before private staging. */
export function validMediaSource(source: MediaByteSource): boolean {
  return (
    typeof source.sourceKey === 'string' &&
    source.sourceKey.length > 0 &&
    source.sourceKey.length <= 1024 &&
    typeof source.revision === 'string' &&
    source.revision.length > 0 &&
    source.revision.length <= 256 &&
    /^sha256:[0-9a-f]{64}$/.test(source.originalDigest) &&
    Number.isSafeInteger(source.byteLength) &&
    source.byteLength >= 0 &&
    source.byteLength <= 1_000_000_000 &&
    typeof source.open === 'function'
  );
}

/** Kinds of private media staging created under the temporary directory. */
const SOURCE_STAGING_KINDS = ['pdf-text-layer', 'vision-view'] as const;

type SourceStagingKind = (typeof SOURCE_STAGING_KINDS)[number];

const STAGING_DIRECTORY = new RegExp(`^(${SOURCE_STAGING_KINDS.join('|')})-(\\d+)-`);

/**
 * Prefix for one call's private directory. The process id lets the next start tell a live
 * directory from one a lost process left.
 */
export function sourceStagingPrefix(kind: SourceStagingKind): string {
  return `${kind}-${process.pid}-`;
}

/** Whether `pid` is not a running process. A permission error means the process is still there. */
function stagingProcessIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Removes source staging under `root` whose process is gone. A live process keeps its directories.
 * A removal that fails is thrown, so the start of Core does not treat those bytes as gone.
 */
export async function clearUnownedSourceStaging(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = STAGING_DIRECTORY.exec(entry.name);
    if (!found) continue;
    const pid = Number(found[2]);
    // A zero or negative id is a process group, not one staging directory's owner.
    if (
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      String(pid) !== found[2] ||
      !stagingProcessIsGone(pid)
    ) {
      continue;
    }
    await removePrivateTree(join(root, entry.name));
  }
}
