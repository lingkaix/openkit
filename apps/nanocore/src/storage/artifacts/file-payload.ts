import { createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';
import { stagePrivateFile, verifyCanonicalFileAsync } from '@openkit/storage';
import { OperationError } from '../../operation-error.js';
import {
  FileAdmissionError,
  FileByteAdmission,
  type FileStorageReservation,
} from './file-admission.js';

/** Immutable bytes verified in private same-filesystem staging, without product acceptance. */
export interface StagedArtifactPayload {
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
  /** Removes this request's files; reservation release requires this cleanup to succeed. */
  remove(): Promise<void>;
}

/** Returns true when an optional cause is already directly present or an already-expanded cleanup wrapper. */
function optionCauseAlreadyIncluded(causes: readonly unknown[], optionCause: unknown): boolean {
  if (causes.includes(optionCause)) return true;
  if (
    optionCause instanceof ArtifactPayloadCleanupError &&
    optionCause.cause instanceof AggregateError &&
    optionCause.cause.errors.length > 0 &&
    optionCause.cause.errors.every((entry) => causes.includes(entry))
  ) {
    return true;
  }
  return false;
}

/** A failed capture whose occupied staging could not be proved removed. */
export class ArtifactPayloadCleanupError extends Error {
  /** Retains private diagnostic causes without exposing source bytes in the message. */
  constructor(causes: readonly unknown[], options?: { readonly cause?: unknown }) {
    const allCauses =
      options?.cause !== undefined && !optionCauseAlreadyIncluded(causes, options.cause)
        ? [...causes, options.cause]
        : [...causes];
    super('Artifact payload staging requires cleanup.', { cause: new AggregateError(allCauses) });
    this.name = 'ArtifactPayloadCleanupError';
  }
}

/** A complete stream whose actual bytes contradict admitted file metadata. */
export class ArtifactPayloadIntegrityError extends Error {
  /** Creates a bounded refusal without revealing source content. */
  constructor(readonly code: 'invalid_request' | 'source_digest_mismatch') {
    super('The file bytes do not match their admitted size and digest.');
    this.name = 'ArtifactPayloadIntegrityError';
  }
}

/** Captures exact bytes with stream backpressure and no text decoding. The caller holds the capacity reservation through publication or proved cleanup. Existing boot staging cleanup handles abandoned requests without claiming acceptance. */
export async function stageArtifactPayload(input: {
  readonly workspaceRoot: string;
  readonly stagingParent?: string;
  readonly source: Readable;
  readonly expectedByteLength: number;
  readonly expectedDigest: string;
  readonly reservation: FileStorageReservation;
  readonly submission?: FileByteAdmission;
  readonly signal?: AbortSignal;
  /** Optional source-owned check before any original chunk can be written. */
  readonly inspectChunk?: (chunk: Buffer) => void;
}): Promise<StagedArtifactPayload> {
  if (
    !Number.isSafeInteger(input.expectedByteLength) ||
    input.expectedByteLength < 0 ||
    input.expectedByteLength > MAX_ARTIFACT_FILE_BYTES ||
    !/^sha256:[a-f0-9]{64}$/.test(input.expectedDigest)
  ) {
    input.source.destroy();
    throw new FileAdmissionError('invalid_file_size');
  }
  input.signal?.throwIfAborted();
  await input.reservation.assertAvailableAsync();
  input.signal?.throwIfAborted();
  const stagingParent = input.stagingParent ?? join(dirname(input.workspaceRoot), '.staging');
  return stagePrivateFile(
    stagingParent,
    input,
    FileByteAdmission,
    ArtifactPayloadIntegrityError,
    ArtifactPayloadCleanupError
  );
}

/** How the private directory of an upload begins. A start of Core removes what a crash left of them. */
export const UPLOAD_PREFIX = 'artifact-upload-';

/**
 * Opens a stored original for its reader.
 *
 * The bytes are verified before the first one leaves, so a changed file is refused.
 */
export async function openVerifiedPayload(
  path: string,
  expected: { readonly byteLength: number; readonly contentDigest: string },
  signal?: AbortSignal
): Promise<Readable> {
  try {
    await verifyCanonicalFileAsync(path, expected, 5, signal);
  } catch (cause) {
    signal?.throwIfAborted();
    throw new OperationError('recovery_required', 'The original of a file is unavailable.', 503, {
      cause,
    });
  }
  return createReadStream(path, { highWaterMark: 65_536, ...(signal ? { signal } : {}) });
}
