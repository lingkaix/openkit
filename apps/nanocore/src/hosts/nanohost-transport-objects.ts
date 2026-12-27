import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { open } from 'node:fs/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Http2ServerResponse, constants as http2Constants } from 'node:http2';
import { join } from 'node:path';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import {
  canonicalJsonText,
  MAX_ARTIFACT_FILE_BYTES,
  REFERENCE_IMPORT_SELECTOR_HEADERS,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  createPrivateTree,
  ensureCanonicalDirectoryAsync,
  movePrivateTree,
  removePrivateTree,
} from '@openkit/storage';
import {
  type HostTransferObjectSpec,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import type { Hono } from 'hono';
import { asApiError } from '../api-errors.js';
import type { AuthVariables } from '../auth/middleware.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import {
  sameWorkspaceSnapshot,
  WorkspaceSnapshotPairSchema,
} from '../files/workspace-collect-wire.js';
import { WorkerProviderEffectIntentSchema } from '../runtime/provider-credential-binding.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
} from '../storage/control-store-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
  type NanoHostObjectTransferImportStream,
  WorkerImageSettlementConflict,
  WorkerImageSettlementDeferred,
} from './nanohost-object-exchange.js';
import {
  isNanoHostPhysicalConnectionContext,
  type NanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';

const FILE_DATA_CONTENT_TYPE = 'application/octet-stream';
const FILE_DATA_CHUNK_BYTES = 64 * 1024;
/** What the Host accepts for one imported file, by the place that it goes to. */
const importMaxBytes = (slot: string): number =>
  ['artifact-input', 'turn-inputs', 'context'].includes(slot)
    ? MAX_ARTIFACT_FILE_BYTES
    : 256 * 1024 * 1024;
/** What the Host sends at most as the archive of the changed files of one Worker. */
const COLLECTED_FILES_MAX_BYTES = 256 * 1024 * 1024;
const CONTROL_BODY_MAX_BYTES = 64 * 1024;
const MAX_ACTIVE_FILE_DATA_TRANSFERS = 8;

const FILE_DATA_HEADERS = {
  byteLength: 'x-openkit-byte-length',
  relativePath: 'x-openkit-relative-path',
  requestId: 'x-openkit-request-id',
  sha256: 'x-openkit-sha256',
  slot: 'x-openkit-slot',
} as const;

class ObjectRouteTransportError extends Error {
  constructor(
    readonly status: 400 | 409 | 413 | 500 | 503,
    readonly code: string,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ObjectRouteTransportError';
  }
}

function isNormalizedRelativePath(value: string): boolean {
  if (!value || value.length > 512 || value.startsWith('/') || value.endsWith('/')) return false;
  if (value.includes('\\') || value.includes('\0')) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function readRelativePath(value: unknown): string {
  if (typeof value !== 'string' || !isNormalizedRelativePath(value)) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data relative path is invalid.'
    );
  }
  return value;
}

function decodeRelativePath(encoded: string): string {
  if (!encoded || encoded.length > 1536) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data relative path is invalid.'
    );
  }
  let decoded: string;
  try {
    decoded = encoded
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
  } catch (cause) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data relative path encoding is invalid.',
      { cause }
    );
  }
  return readRelativePath(decoded);
}

function encodeRelativePath(value: string): string {
  const encoded = readRelativePath(value)
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(/%[0-9a-f]{2}/g, (part) => part.toUpperCase())
    )
    .join('/');
  if (encoded.length > 1536) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data relative path exceeds header bound.'
    );
  }
  return encoded;
}

function readCanonicalByteLength(value: unknown, maxBytes: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maxBytes) {
    throw new ObjectRouteTransportError(
      413,
      'nanohost_object_payload_too_large',
      'NanoHost file-data byte length exceeds its bound.'
    );
  }
  return value as number;
}

function readCanonicalByteLengthText(value: string, maxBytes: number): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data byte length is invalid.'
    );
  }
  return readCanonicalByteLength(Number(value), maxBytes);
}

function readSha256(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data digest is invalid.'
    );
  }
  return value;
}

function readSlot(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file-data slot is invalid.'
    );
  }
  return value;
}

function validateEffectHeaders(headers: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  }
}

function requireNativeEffectResponse(environment: unknown): Http2ServerResponse {
  const outgoing = (environment as { readonly outgoing?: unknown } | undefined)?.outgoing;
  if (!(outgoing instanceof Http2ServerResponse)) {
    throw new ObjectRouteTransportError(
      409,
      'nanohost_object_protocol_fault',
      'NanoHost object route requires a native H2 response.'
    );
  }
  return outgoing;
}

function assertNativeEffectWritable(outgoing: Http2ServerResponse): void {
  if (
    outgoing.headersSent ||
    outgoing.destroyed ||
    outgoing.writableEnded ||
    outgoing.stream.closed ||
    outgoing.stream.destroyed
  ) {
    throw new ObjectRouteTransportError(
      409,
      'nanohost_object_protocol_fault',
      'NanoHost object response stream is no longer writable.'
    );
  }
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    if (!/^(0|[1-9][0-9]*)$/.test(declared)) {
      throw new ObjectRouteTransportError(
        400,
        'nanohost_object_protocol_fault',
        'Invalid content-length header.'
      );
    }
    if (Number(declared) > maxBytes) {
      throw new ObjectRouteTransportError(
        413,
        'nanohost_object_payload_too_large',
        'NanoHost object body exceeds maximum bound.'
      );
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ObjectRouteTransportError(
          413,
          'nanohost_object_payload_too_large',
          'NanoHost object body exceeds maximum bound.'
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function waitForEffectFile<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () =>
      reject(
        new ObjectRouteTransportError(
          409,
          'nanohost_transfer_bytes_cancelled',
          'NanoHost file-data carriage was cancelled.'
        )
      )
    );
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

async function* fileDataChunks(body: Buffer, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < body.byteLength; offset += FILE_DATA_CHUNK_BYTES) {
    signal.throwIfAborted();
    yield body.subarray(offset, offset + FILE_DATA_CHUNK_BYTES);
  }
}

async function* verifiedImportChunks(
  source: { readonly open: (signal: AbortSignal) => AsyncIterable<Uint8Array> },
  byteLength: number,
  sha256: string,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const hash = createHash('sha256');
  let received = 0;
  try {
    for await (const chunk of source.open(signal)) {
      signal.throwIfAborted();
      if (
        !(chunk instanceof Uint8Array) ||
        !chunk.byteLength ||
        chunk.byteLength > FILE_DATA_CHUNK_BYTES ||
        received + chunk.byteLength > byteLength
      ) {
        throw new ObjectRouteTransportError(
          409,
          'nanohost_transfer_bytes_invalid',
          'NanoHost import source exceeded its admitted range.'
        );
      }
      received += chunk.byteLength;
      const bytes = Buffer.from(chunk);
      hash.update(bytes);
      yield bytes;
    }
  } catch (cause) {
    if (cause instanceof ObjectRouteTransportError) throw cause;
    throw new ObjectRouteTransportError(
      500,
      'nanohost_transfer_bytes_unavailable',
      'NanoHost import source is unavailable.',
      { cause }
    );
  }
  if (received !== byteLength || `sha256:${hash.digest('hex')}` !== sha256) {
    throw new ObjectRouteTransportError(
      409,
      'nanohost_transfer_bytes_invalid',
      'NanoHost import bytes do not match their identity.'
    );
  }
}

async function sendNativeEffectFile(
  outgoing: Http2ServerResponse,
  headers: Readonly<Record<string, string>>,
  openStream: (signal: AbortSignal) => AsyncGenerator<Uint8Array>,
  commit: (write: () => void) => Promise<boolean>,
  originalSignal: AbortSignal | undefined,
  prefix?: Buffer
): Promise<boolean> {
  validateEffectHeaders(headers);
  const close = new AbortController();
  const abort = () => close.abort();
  outgoing.once('close', abort);
  const signal = originalSignal ? AbortSignal.any([close.signal, originalSignal]) : close.signal;
  const chunks = openStream(signal);
  try {
    if (signal.aborted) {
      throw new ObjectRouteTransportError(
        409,
        'nanohost_transfer_bytes_cancelled',
        'NanoHost file-data carriage was cancelled.'
      );
    }
    let next = await waitForEffectFile(chunks.next(), signal);
    let writable = true;
    const sent = await waitForEffectFile(
      commit(() => {
        outgoing.writeHead(200, headers);
        if (prefix) {
          for (let offset = 0; offset < prefix.byteLength; offset += FILE_DATA_CHUNK_BYTES) {
            outgoing.write(prefix.subarray(offset, offset + FILE_DATA_CHUNK_BYTES));
          }
        }
        if (next.done) outgoing.end();
        else writable = outgoing.write(next.value);
      }),
      signal
    );
    if (!sent) return false;
    while (!next.done) {
      if (!writable) await once(outgoing, 'drain', { signal });
      next = await waitForEffectFile(chunks.next(), signal);
      if (next.done) outgoing.end();
      else writable = outgoing.write(next.value);
    }
    if (!outgoing.writableFinished) await once(outgoing, 'finish', { signal });
    return true;
  } finally {
    outgoing.off('close', abort);
    close.abort();
    void chunks.return(undefined).catch(() => {});
  }
}

function sendTransferImportStream(
  outgoing: Http2ServerResponse,
  stream: NanoHostObjectTransferImportStream,
  commit: (write: () => void) => Promise<boolean>,
  signal: AbortSignal | undefined
): Promise<boolean> {
  const { objectId, spec, payload } = stream;
  const providerBinding =
    payload.providerBinding === undefined
      ? undefined
      : WorkerProviderEffectIntentSchema.parse(payload.providerBinding);
  const providerMetadata = providerBinding
    ? Buffer.from(JSON.stringify(providerBinding), 'utf8')
    : undefined;
  if (providerMetadata && providerMetadata.byteLength > CONTROL_BODY_MAX_BYTES) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost Provider metadata exceeded its control-body bound.'
    );
  }
  const relativePath = readRelativePath(spec.relativePath);
  const slot = readSlot(spec.slot);
  if (payload.entryKind === 'directory') {
    if (slot !== 'worker-supply' || providerMetadata) {
      throw new ObjectRouteTransportError(
        400,
        'nanohost_transfer_bytes_invalid',
        'NanoHost directory import requires worker-supply and no file metadata.'
      );
    }
    return sendNativeEffectFile(
      outgoing,
      {
        'content-length': '0',
        'content-type': FILE_DATA_CONTENT_TYPE,
        'x-openkit-object-id': objectId,
        'x-openkit-entry-kind': 'directory',
        [REFERENCE_IMPORT_SELECTOR_HEADERS.incarnationId]: spec.incarnationId,
        [REFERENCE_IMPORT_SELECTOR_HEADERS.attachmentGeneration]: String(spec.attachmentGeneration),
        [FILE_DATA_HEADERS.relativePath]: encodeRelativePath(relativePath),
        [FILE_DATA_HEADERS.requestId]: objectId,
        [FILE_DATA_HEADERS.slot]: slot,
      },
      (transfer) => fileDataChunks(Buffer.alloc(0), transfer),
      commit,
      signal
    );
  }
  const executable = payload.executable === true;
  if (executable && slot !== 'worker-supply') {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost file import executable flag is invalid.'
    );
  }
  const byteLength = readCanonicalByteLength(
    payload.byteLength ?? spec.byteLength,
    importMaxBytes(slot)
  );
  const sha256 = readSha256(payload.sha256 ?? spec.sha256);
  if (
    providerMetadata &&
    (slot !== 'runtime-credential' ||
      executable ||
      !Buffer.isBuffer(payload.body) ||
      payload.source !== undefined ||
      byteLength < 1 ||
      byteLength > CONTROL_BODY_MAX_BYTES)
  ) {
    throw new ObjectRouteTransportError(
      400,
      'nanohost_transfer_bytes_invalid',
      'NanoHost Provider import must use bounded private credential carriage.'
    );
  }
  const body = payload.body
    ? Buffer.isBuffer(payload.body)
      ? payload.body
      : Buffer.from(payload.body)
    : undefined;
  if (
    !payload.source &&
    (!body ||
      body.byteLength !== byteLength ||
      `sha256:${createHash('sha256').update(body).digest('hex')}` !== sha256)
  ) {
    throw new ObjectRouteTransportError(
      409,
      'nanohost_transfer_bytes_invalid',
      'NanoHost import bytes do not match their identity.'
    );
  }
  return sendNativeEffectFile(
    outgoing,
    {
      'content-length': String(byteLength + (providerMetadata?.byteLength ?? 0)),
      ...(providerMetadata
        ? { 'x-openkit-provider-binding-bytes': String(providerMetadata.byteLength) }
        : {}),
      'content-type': FILE_DATA_CONTENT_TYPE,
      'x-openkit-object-id': objectId,
      'x-openkit-entry-kind': 'file',
      [REFERENCE_IMPORT_SELECTOR_HEADERS.incarnationId]: spec.incarnationId,
      [REFERENCE_IMPORT_SELECTOR_HEADERS.attachmentGeneration]: String(spec.attachmentGeneration),
      [FILE_DATA_HEADERS.relativePath]: encodeRelativePath(relativePath),
      [FILE_DATA_HEADERS.requestId]: objectId,
      [FILE_DATA_HEADERS.slot]: slot,
      [FILE_DATA_HEADERS.byteLength]: String(byteLength),
      [FILE_DATA_HEADERS.sha256]: sha256,
      'x-openkit-executable': String(executable),
    },
    (transfer) =>
      payload.source
        ? verifiedImportChunks(payload.source, byteLength, sha256, transfer)
        : fileDataChunks(body ?? Buffer.alloc(0), transfer),
    commit,
    signal,
    providerMetadata
  );
}

async function stageUploadedBytes(
  request: Request,
  metadata: { readonly byteLength: number; readonly sha256: string },
  input: {
    readonly dataRoot: string;
    readonly admission: FileStorageAdmission;
    readonly maxBytes: number;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly directory: string; readonly path: string }> {
  const { signal } = input;
  const reservation = input.admission.reserve({
    stagingBytes: BigInt(metadata.byteLength),
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 65_536n,
  });
  let safeToRelease = false;
  let directory = '';
  let file: Awaited<ReturnType<typeof open>> | null = null;
  const digest = createHash('sha256');
  let observed = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => {
    void reader?.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const parent = join(input.dataRoot, 'workspaces', '.staging');
    await ensureCanonicalDirectoryAsync(parent);
    directory = await createPrivateTree(parent, 'nanohost-export-');
    const partialPath = join(directory, '.partial');
    const finalPath = join(directory, 'complete');
    file = await open(partialPath, 'wx', 0o600);
    reader = request.body?.getReader();
    if (!reader && metadata.byteLength !== 0) {
      throw new ObjectRouteTransportError(
        409,
        'nanohost_transfer_bytes_invalid',
        'NanoHost file export body is incomplete.'
      );
    }
    while (reader) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      for (let offset = 0; offset < chunk.value.byteLength; offset += FILE_DATA_CHUNK_BYTES) {
        const slice = chunk.value.subarray(offset, offset + FILE_DATA_CHUNK_BYTES);
        observed += slice.byteLength;
        if (observed > input.maxBytes || observed > metadata.byteLength) {
          throw new ObjectRouteTransportError(
            413,
            'nanohost_object_payload_too_large',
            'NanoHost file export exceeds its bound.'
          );
        }
        digest.update(slice);
        let written = 0;
        while (written < slice.byteLength) {
          signal?.throwIfAborted();
          const { bytesWritten } = await file.write(slice, written);
          if (!bytesWritten) {
            throw new ObjectRouteTransportError(
              500,
              'nanohost_transfer_staging_failed',
              'NanoHost file export write made no progress.'
            );
          }
          reservation.recordWritten(bytesWritten);
          written += bytesWritten;
        }
      }
    }
    signal?.throwIfAborted();
    if (observed !== metadata.byteLength || `sha256:${digest.digest('hex')}` !== metadata.sha256) {
      throw new ObjectRouteTransportError(
        409,
        'nanohost_transfer_bytes_invalid',
        'NanoHost file export digest or length disagrees.'
      );
    }
    await file.sync();
    await file.close();
    await movePrivateTree(partialPath, finalPath);
    const directoryHandle = await open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
    signal?.removeEventListener('abort', cancel);
    reader?.releaseLock();
    reservation.assertAvailable();
    safeToRelease = true;
    return { directory, path: finalPath };
  } catch (error) {
    signal?.removeEventListener('abort', cancel);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
    await file?.close().catch(() => undefined);
    if (directory) {
      try {
        await removePrivateTree(directory);
        safeToRelease = true;
      } catch {
        // Keep unwritten capacity reserved when staging cleanup is unproved.
      }
    } else {
      safeToRelease = true;
    }
    if (error instanceof ObjectRouteTransportError) throw error;
    throw new ObjectRouteTransportError(
      500,
      'nanohost_transfer_staging_failed',
      'NanoHost file export staging failed.',
      { cause: error }
    );
  } finally {
    if (safeToRelease) reservation.release();
  }
}

/** Creates the transfer-export and workspace-collect staging handlers backed by `workspaces/.staging`. */
export function createNanoHostTransferStagers(input: {
  readonly dataRoot: string;
  readonly fileAdmission: FileStorageAdmission;
}) {
  return {
    async stageTransferExport(
      spec: Extract<HostTransferObjectSpec, { readonly operation: 'export' }>,
      objectId: string,
      request: Request,
      assertCurrent: () => void
    ) {
      const headers = request.headers;
      if (headers.get('content-type') !== FILE_DATA_CONTENT_TYPE) {
        throw new ObjectRouteTransportError(
          400,
          'nanohost_transfer_bytes_invalid',
          'NanoHost file-data content type is invalid.'
        );
      }
      const requestId = headers.get(FILE_DATA_HEADERS.requestId) ?? '';
      if (!/^[0-9a-f]{64}$/.test(requestId)) {
        throw new ObjectRouteTransportError(
          400,
          'nanohost_transfer_bytes_invalid',
          'NanoHost file effect requestId is invalid.'
        );
      }
      const relativePath = decodeRelativePath(headers.get(FILE_DATA_HEADERS.relativePath) ?? '');
      const byteLengthText = headers.get(FILE_DATA_HEADERS.byteLength) ?? '';
      const contentLengthText = headers.get('content-length') ?? '';
      const byteLength = readCanonicalByteLengthText(byteLengthText, spec.maxByteLength);
      if (contentLengthText !== byteLengthText) {
        throw new ObjectRouteTransportError(
          409,
          'nanohost_transfer_bytes_invalid',
          'NanoHost file-data content length disagrees.'
        );
      }
      const sha256 = readSha256(headers.get(FILE_DATA_HEADERS.sha256));
      const slot = readSlot(headers.get(FILE_DATA_HEADERS.slot));
      if (requestId !== objectId || relativePath !== spec.relativePath || slot !== spec.slot) {
        throw new ObjectRouteTransportError(
          409,
          'nanohost_transfer_bytes_invalid',
          'Transfer export upload metadata disagrees with object spec.'
        );
      }
      assertCurrent();
      const staged = await stageUploadedBytes(
        request,
        { byteLength, sha256 },
        {
          dataRoot: input.dataRoot,
          admission: input.fileAdmission,
          maxBytes: spec.maxByteLength,
          signal: request.signal,
        }
      );
      try {
        assertCurrent();
      } catch (error) {
        await removePrivateTree(staged.directory);
        throw error;
      }
      return {
        stagingPath: staged.path,
        byteLength,
        sha256,
        relativePath,
        slot,
      };
    },

    async stageTransferCollectCandidate(
      spec: Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>,
      objectId: string,
      request: Request,
      assertCurrent: () => void
    ) {
      const requestId = request.headers.get('x-openkit-request-id') ?? '';
      const readPair = (name: string) => {
        const wire = request.headers.get(name);
        if (!wire || !/^[0-9a-f]{40} [0-9a-f]{40}$/.test(wire)) {
          throw new ObjectRouteTransportError(
            400,
            'nanohost_transfer_bytes_invalid',
            'Workspace collection snapshot header is invalid.'
          );
        }
        const [tree, manifest] = wire.split(' ');
        return WorkspaceSnapshotPairSchema.parse({ tree, manifest });
      };
      const head = readPair('x-openkit-head');
      const previousHead = readPair('x-openkit-previous-head');
      const acceptedBase = readPair('x-openkit-accepted-base');
      const unstable = request.headers.get('x-openkit-unstable');
      const byteLength = readCanonicalByteLengthText(
        request.headers.get('x-openkit-byte-length') ?? '',
        COLLECTED_FILES_MAX_BYTES
      );
      const sha256 = readSha256(request.headers.get('x-openkit-sha256'));
      const expectedPrevious = spec.lastCaptured
        ? WorkspaceSnapshotPairSchema.parse(spec.lastCaptured)
        : null;
      const expectedBase = spec.acceptedBase
        ? WorkspaceSnapshotPairSchema.parse(spec.acceptedBase)
        : null;
      if (
        request.headers.get('content-type') !== FILE_DATA_CONTENT_TYPE ||
        requestId !== objectId ||
        request.headers.get('content-length') !== String(byteLength) ||
        byteLength === 0 ||
        byteLength > COLLECTED_FILES_MAX_BYTES ||
        (unstable !== 'true' && unstable !== 'false') ||
        !expectedPrevious ||
        !expectedBase ||
        !sameWorkspaceSnapshot(previousHead, expectedPrevious) ||
        !sameWorkspaceSnapshot(acceptedBase, expectedBase) ||
        sameWorkspaceSnapshot(head, previousHead) ||
        sameWorkspaceSnapshot(head, acceptedBase)
      ) {
        throw new ObjectRouteTransportError(
          409,
          'nanohost_transfer_bytes_invalid',
          'Workspace collection candidate disagrees with spec.'
        );
      }
      assertCurrent();
      const staged = await stageUploadedBytes(
        request,
        { byteLength, sha256 },
        {
          dataRoot: input.dataRoot,
          admission: input.fileAdmission,
          maxBytes: COLLECTED_FILES_MAX_BYTES,
          signal: request.signal,
        }
      );
      try {
        assertCurrent();
      } catch (error) {
        await removePrivateTree(staged.directory);
        throw error;
      }
      return {
        stagingPath: staged.path,
        byteLength,
        sha256,
        head,
        previousHead,
        acceptedBase,
        unstable: unstable === 'true',
      };
    },
  };
}

/** Tells why Core answers 503, and how long the Host waited for that answer. */
function logStorageUnavailable(error: unknown, code: string, startedAt?: number): void {
  try {
    logRedactedErrorCause('nanohost_object_exchange_storage_unavailable', error, {
      code,
      ...(startedAt === undefined ? {} : { durationMs: Math.round(performance.now() - startedAt) }),
    });
  } catch {
    // A cause log cannot replace the fixed result.
  }
}

/** Tells why Core refuses a report for good. The Host ends its work after such an answer. */
async function logFinalRefusal(error: unknown, answer: Response): Promise<void> {
  if (answer === RESPONSE_ALREADY_SENT || answer.status === 503) return;
  try {
    const { code, message } = (await answer.clone().json()) as { code: string; message: string };
    logRedactedErrorCause('nanohost_object_exchange_refused', error, {
      ...{ status: answer.status, code, reason: message },
    });
  } catch {
    // A cause log cannot replace the fixed result.
  }
}

function projectObjectRouteError(
  error: unknown,
  outgoing?: Http2ServerResponse,
  startedAt?: number
): Response {
  if (outgoing && (outgoing.headersSent || outgoing.destroyed || outgoing.stream.closed)) {
    if (!outgoing.stream.closed && !outgoing.stream.destroyed) {
      outgoing.stream.close(http2Constants.NGHTTP2_INTERNAL_ERROR);
    }
    return RESPONSE_ALREADY_SENT;
  }
  if (error instanceof NanoHostObjectExchangeError) {
    if (error.status === 503) {
      logStorageUnavailable(error.cause ?? error, error.code, startedAt);
    }
    return asApiError(error.message, error.code, error.status);
  }
  if (error instanceof ObjectRouteTransportError) {
    return asApiError(error.message, error.code, error.status);
  }
  if (error instanceof WorkerImageSettlementDeferred) {
    logStorageUnavailable(error, 'nanohost_object_storage_unavailable', startedAt);
    return asApiError(error.message, 'nanohost_object_storage_unavailable', 503);
  }
  if (error instanceof WorkerImageSettlementConflict) {
    return asApiError(error.message, 'nanohost_image_settlement_conflict', 409);
  }
  if (error instanceof ControlStoreBusyError || error instanceof ControlStoreNoSpaceError) {
    logStorageUnavailable(error, 'nanohost_object_storage_unavailable', startedAt);
    return asApiError(
      'Core durable desired-object storage is unavailable.',
      'nanohost_object_storage_unavailable',
      503
    );
  }
  if (error instanceof ControlStoreWorkerError) {
    const status =
      error.code === 'precondition' ||
      error.code === 'invalid-request' ||
      error.code === 'constraint'
        ? 409
        : 503;
    const code =
      status === 503 ? 'nanohost_object_storage_unavailable' : 'nanohost_object_protocol_fault';
    if (status === 503) {
      logStorageUnavailable(error, code, startedAt);
    }
    return asApiError('NanoHost object storage refused the request.', code, status);
  }
  return asApiError(
    'NanoHost object exchange request was refused.',
    'nanohost_object_protocol_fault',
    409
  );
}

/**
 * Registers `POST /api/nanohost/transport/objects/exchange` and all five object-bound
 * `/api/nanohost/transport/objects/bytes/*` routes on the private NanoHost HTTP/2 listener.
 */
export function registerNanoHostTransportObjectRoutes(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
  readonly objectExchange: NanoHostObjectExchange;
}): void {
  let activeFileTransfers = 0;

  const reserveFileData = (): (() => void) => {
    if (activeFileTransfers >= MAX_ACTIVE_FILE_DATA_TRANSFERS) {
      throw new ObjectRouteTransportError(
        503,
        'nanohost_transfer_busy',
        'NanoHost file-data transfer capacity is busy.'
      );
    }
    activeFileTransfers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeFileTransfers = Math.max(0, activeFileTransfers - 1);
    };
  };

  const requireAuthorizedConnection = (env: unknown): object => {
    const physicalConnection = readNanoHostPhysicalConnectionContext(
      (env as { readonly incoming?: unknown } | undefined)?.incoming
    );
    if (!physicalConnection || !isNanoHostPhysicalConnectionContext(physicalConnection)) {
      throw new ObjectRouteTransportError(
        409,
        'nanohost_object_session_mismatch',
        'NanoHost object route requires a native physical connection.'
      );
    }
    if (!input.sessionAuthority.mayCarryWork(physicalConnection)) {
      throw new ObjectRouteTransportError(
        409,
        'nanohost_object_session_mismatch',
        'NanoHost physical connection is not authoritative.'
      );
    }
    return physicalConnection;
  };

  input.app.all('/api/nanohost/transport/objects/exchange', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    const startedAt = performance.now();
    const outgoing = (c.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing;
    try {
      requireNativeEffectResponse(c.env);
      const connection = requireAuthorizedConnection(c.env);
      if (c.req.header('content-type') !== 'application/json') {
        throw new ObjectRouteTransportError(
          400,
          'nanohost_object_protocol_fault',
          'NanoHost object exchange content type must be application/json.'
        );
      }
      const bytes = await readBoundedBody(c.req.raw, NANOHOST_OBJECT_EXCHANGE_MAX_BYTES);
      const desired = await input.objectExchange.exchange(connection, new Uint8Array(bytes));
      return c.body(canonicalJsonText(desired), 200, { 'content-type': 'application/json' });
    } catch (error) {
      const answer = projectObjectRouteError(error, outgoing, startedAt);
      await logFinalRefusal(error, answer);
      return answer;
    }
  });

  input.app.all('/api/nanohost/transport/objects/bytes/build-input', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    let outgoing: Http2ServerResponse | undefined;
    let release: (() => void) | undefined;
    try {
      outgoing = requireNativeEffectResponse(c.env);
      const native = outgoing;
      const connection = requireAuthorizedConnection(c.env);
      release = reserveFileData();
      const recheckAdmission = () => {
        if (!input.sessionAuthority.mayCarryWork(connection)) {
          throw new ObjectRouteTransportError(
            409,
            'nanohost_object_session_mismatch',
            'NanoHost physical connection is no longer authoritative.'
          );
        }
        assertNativeEffectWritable(native);
      };
      recheckAdmission();
      await input.objectExchange.fetchBuildInput(
        connection,
        c.req.raw,
        recheckAdmission,
        (file, commit, signal) =>
          sendNativeEffectFile(
            native,
            {
              'content-length': String(file.byteLength),
              'content-type': FILE_DATA_CONTENT_TYPE,
              'x-openkit-object-id': file.objectId,
              [FILE_DATA_HEADERS.byteLength]: String(file.byteLength),
              [FILE_DATA_HEADERS.sha256]: file.sha256,
            },
            (transfer) => fileDataChunks(file.body, transfer),
            commit,
            signal
          )
      );
      return RESPONSE_ALREADY_SENT;
    } catch (error) {
      return projectObjectRouteError(error, outgoing);
    } finally {
      release?.();
    }
  });

  input.app.all('/api/nanohost/transport/objects/bytes/import', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    let outgoing: Http2ServerResponse | undefined;
    let release: (() => void) | undefined;
    try {
      outgoing = requireNativeEffectResponse(c.env);
      const native = outgoing;
      const connection = requireAuthorizedConnection(c.env);
      release = reserveFileData();
      const recheckAdmission = () => {
        if (!input.sessionAuthority.mayCarryWork(connection)) {
          throw new ObjectRouteTransportError(
            409,
            'nanohost_object_session_mismatch',
            'NanoHost physical connection is no longer authoritative.'
          );
        }
        assertNativeEffectWritable(native);
      };
      recheckAdmission();
      await input.objectExchange.fetchTransferImportBytes(
        connection,
        c.req.raw,
        recheckAdmission,
        (stream, commit, signal) => sendTransferImportStream(native, stream, commit, signal)
      );
      return RESPONSE_ALREADY_SENT;
    } catch (error) {
      return projectObjectRouteError(error, outgoing);
    } finally {
      release?.();
    }
  });

  input.app.all('/api/nanohost/transport/objects/bytes/export', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    const outgoing = (c.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing;
    let release: (() => void) | undefined;
    try {
      const connection = requireAuthorizedConnection(c.env);
      release = reserveFileData();
      await input.objectExchange.receiveTransferExportBytes(connection, c.req.raw);
      return c.body(null, 204);
    } catch (error) {
      return projectObjectRouteError(error, outgoing);
    } finally {
      release?.();
    }
  });

  input.app.all('/api/nanohost/transport/objects/bytes/collect-checks', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    const outgoing = (c.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing;
    try {
      const connection = requireAuthorizedConnection(c.env);
      const recheckAdmission = () => {
        if (!input.sessionAuthority.mayCarryWork(connection)) {
          throw new ObjectRouteTransportError(
            409,
            'nanohost_object_session_mismatch',
            'NanoHost physical connection is no longer authoritative.'
          );
        }
      };
      recheckAdmission();
      const { objectId, checks } = await input.objectExchange.fetchTransferCollectChecks(
        connection,
        c.req.raw,
        recheckAdmission
      );
      return c.body(JSON.stringify(checks), 200, {
        'content-type': 'application/json',
        'x-openkit-object-id': objectId,
      });
    } catch (error) {
      return projectObjectRouteError(error, outgoing);
    }
  });

  input.app.all('/api/nanohost/transport/objects/bytes/collect', async (c) => {
    if (c.req.method !== 'POST') return c.body(null, 405, { allow: 'POST' });
    const outgoing = (c.env as { readonly outgoing?: Http2ServerResponse } | undefined)?.outgoing;
    let release: (() => void) | undefined;
    try {
      const connection = requireAuthorizedConnection(c.env);
      release = reserveFileData();
      await input.objectExchange.receiveTransferCollectCandidate(connection, c.req.raw);
      return c.body(null, 204);
    } catch (error) {
      return projectObjectRouteError(error, outgoing);
    } finally {
      release?.();
    }
  });
}
