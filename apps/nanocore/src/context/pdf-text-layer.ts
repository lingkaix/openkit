import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removePrivateTree, withStagedMediaSource } from '@openkit/storage';
import { z } from 'zod';
import {
  type MediaByteSource,
  MediaProcessFailure,
  type MediaResourceProfile,
  type MediaStageReservation,
  validMediaSource as validSource,
} from './media-process.js';
import {
  buildWeavonPdfPageArguments,
  buildWeavonPrlimitArguments,
  probeWeavonVersion,
  resolveSystemPrlimitExecutable,
  resolveVerifiedWeavonBinary,
  runWeavonPdfPageToFile,
  type VerifiedWeavonBinary,
  WEAVON_CHILD_ENV,
  WEAVON_DOCUMENT_TEXT_LIMITS,
} from './weavon-document-text.js';

/** An authorized immutable source. Emit at most 64KiB per chunk, honor cancellation and recheck access. */
export type PdfTextLayerSource = MediaByteSource;

/** Hard processor ceilings, independent of upload admission and model token admission. */
export interface PdfTextLayerLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  maxPages: number;
  /** V8 old-generation heap ceiling in the short-lived PDF page-splitter Node child. */
  heapBytes: number;
  wallTimeMs: number;
}

/** Named defaults for the isolated PDF page-splitter and Weavon text-layer path. */
export const PDF_TEXT_LAYER_LIMITS: Readonly<PdfTextLayerLimits> = Object.freeze({
  maxInputBytes: 67_108_864,
  maxOutputBytes: 2_097_152,
  maxPages: 64,
  heapBytes: 536_870_912,
  wallTimeMs: 20_000,
});

/** Output identity includes every setting that can change the representation or its coverage. */
export interface PdfTextLayerProcessor extends MediaResourceProfile {
  id: 'weavon-pdf-text-layer-v1';
  weavonVersion: string;
  splitterVersion: string;
  nodeVersion: string;
  configuration: PdfTextLayerLimits & {
    encoding: 'UTF-8';
    textLayout: 'weavon-plain-per-page-v1';
    outputFormat: 'plain';
    sandbox: true;
    noConfig: true;
    eol: 'unix';
    heapScope: 'v8-old-generation';
    memoryBytes: number;
    memoryScope: 'address-space';
  };
}

/** Offsets address UTF-8 representation bytes, never offsets in the original PDF. */
export interface PdfPageLocator {
  page: number;
  coordinateSpace: 'representation-utf8';
  startByte: number;
  endByte: number;
  hasText: boolean;
}

/** Complete means all declared text-layer pages were extracted, not that images were understood. */
export interface PdfTextLayerDerivative {
  schema: 'pdf-text-layer-v1';
  source: Omit<PdfTextLayerSource, 'open'>;
  processor: PdfTextLayerProcessor;
  cacheKey: string;
  representationId: string;
  representationDigest: string;
  text: string;
  pages: PdfPageLocator[];
  coverage: {
    kind: 'pdf-text-layer';
    complete: boolean;
    /** Always false: text extraction cannot prove absence of text in embedded images. */
    provesCompleteBodyAbsence: false;
    totalPages: number;
    processedPages: number;
    pagesWithoutText: number[];
    reason: 'all-text-layer-pages' | 'pages-without-text' | 'page-limit';
  };
}

/** Retained processor, page locators and text-layer coverage within the existing package projection. */
export const PdfTextLayerEvidenceSchema = z.object({
  processor: z.object({
    id: z.literal('weavon-pdf-text-layer-v1'),
    resourceProfileDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    weavonVersion: z.string().min(1).max(128),
    splitterVersion: z.string().min(1).max(128),
    nodeVersion: z.string().min(1).max(128),
    configuration: z.object({
      maxInputBytes: z.number().int().positive().max(PDF_TEXT_LAYER_LIMITS.maxInputBytes),
      maxOutputBytes: z.number().int().positive().max(PDF_TEXT_LAYER_LIMITS.maxOutputBytes),
      maxPages: z.number().int().positive().max(PDF_TEXT_LAYER_LIMITS.maxPages),
      heapBytes: z.number().int().min(1_048_576).max(PDF_TEXT_LAYER_LIMITS.heapBytes),
      wallTimeMs: z.number().int().positive().max(PDF_TEXT_LAYER_LIMITS.wallTimeMs),
      encoding: z.literal('UTF-8'),
      textLayout: z.literal('weavon-plain-per-page-v1'),
      outputFormat: z.literal('plain'),
      sandbox: z.literal(true),
      noConfig: z.literal(true),
      eol: z.literal('unix'),
      heapScope: z.literal('v8-old-generation'),
      memoryBytes: z.number().int().min(1_048_576).max(WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes),
      memoryScope: z.literal('address-space'),
    }),
  }),
  pages: z
    .array(
      z.object({
        page: z.number().int().positive(),
        coordinateSpace: z.literal('representation-utf8'),
        startByte: z.number().int().nonnegative(),
        endByte: z.number().int().nonnegative(),
        hasText: z.boolean(),
      })
    )
    .max(PDF_TEXT_LAYER_LIMITS.maxPages),
  coverage: z.object({
    kind: z.literal('pdf-text-layer'),
    complete: z.boolean(),
    provesCompleteBodyAbsence: z.literal(false),
    totalPages: z.number().int().positive(),
    processedPages: z.number().int().positive().max(PDF_TEXT_LAYER_LIMITS.maxPages),
    pagesWithoutText: z.array(z.number().int().positive()).max(PDF_TEXT_LAYER_LIMITS.maxPages),
    reason: z.enum(['all-text-layer-pages', 'pages-without-text', 'page-limit']),
  }),
});

/** Failures contain no host path, subprocess text, source body or fabricated representation. */
export type PdfTextLayerResult =
  | { status: 'available' | 'incomplete'; derivative: PdfTextLayerDerivative }
  | {
      status: 'unavailable';
      reason:
        | 'invalid-source'
        | 'invalid-limits'
        | 'dependency-unavailable'
        | 'source-unavailable'
        | 'source-changed'
        | 'encrypted'
        | 'invalid-pdf'
        | 'resource-limited'
        | 'cancelled'
        | 'cleanup-unavailable';
      complete: false;
      provesCompleteBodyAbsence: false;
    };

type FailureReason = Extract<PdfTextLayerResult, { status: 'unavailable' }>['reason'];
class ProcessorFailure extends Error {
  constructor(readonly reason: FailureReason) {
    super(reason);
  }
}

/** Source adapters own cache publication and current-audience validation, not this processor. */
export interface ProcessPdfTextLayerInput {
  source: PdfTextLayerSource;
  /** Private source-owned staging parent. It must not be a caller-selected public path. */
  temporaryRoot: string;
  signal?: AbortSignal;
  limits?: Partial<PdfTextLayerLimits>;
  /** Explicit absolute Weavon path for tests; still subject to pinned SHA-256 and path-trust verification. */
  executable?: string;
  /** @internal Test-only candidate list for system prlimit resolution; production uses fixed system paths only. */
  systemPrlimitPaths?: readonly string[];
  /** Reserve this exact staging forecast through the existing shared disk-admission owner. */
  reserveTemporaryBytes(bytes: number): MediaStageReservation;
}

const INFO_BYTES = 16_384;

const SplitterHeaderSchema = z.object({
  totalPages: z.number().int().positive(),
  splitPages: z.number().int().positive(),
});

const SplitterStageSchema = z.object({
  page: z.number().int().positive(),
  stageBytes: z.number().int().positive(),
});

const SplitterPageSchema = z.object({
  page: z.number().int().positive(),
  ok: z.literal(true),
  writtenBytes: z.number().int().positive(),
});

/** Processes only verified private bytes; no PDF parser runs in NanoCore or the Retrieval Kernel. */
export async function processPdfTextLayer(
  input: ProcessPdfTextLayerInput
): Promise<PdfTextLayerResult> {
  const limits = { ...PDF_TEXT_LAYER_LIMITS, ...input.limits };
  const unavailable = (reason: FailureReason): PdfTextLayerResult => ({
    status: 'unavailable',
    reason,
    complete: false,
    provesCompleteBodyAbsence: false,
  });
  if (!validSource(input.source)) return unavailable('invalid-source');
  if (!validLimits(limits)) return unavailable('invalid-limits');
  if (input.source.byteLength > limits.maxInputBytes) return unavailable('resource-limited');
  const original = { ...input.source, open: input.source.open.bind(input.source) };
  const signal = AbortSignal.any([
    ...(input.signal ? [input.signal] : []),
    AbortSignal.timeout(limits.wallTimeMs),
  ]);
  try {
    checkSignal(signal, input.signal);
    let splitterVersion: string;
    try {
      splitterVersion = createRequire(import.meta.url)('pdf-lib/package.json').version;
      if (typeof splitterVersion !== 'string' || splitterVersion.length > 128)
        throw new Error('Invalid splitter version.');
    } catch {
      throw new ProcessorFailure('dependency-unavailable');
    }
    const verified = await resolveVerifiedWeavonBinary(input.executable);
    if (!verified) throw new ProcessorFailure('dependency-unavailable');
    const prlimit = await resolveSystemPrlimitExecutable(input.systemPrlimitPaths);
    if (!prlimit) throw new ProcessorFailure('dependency-unavailable');
    const memoryBytes = WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes;
    let weavonVersion: string;
    try {
      weavonVersion = await probeWeavonVersion(prlimit, verified, { memoryBytes }, signal);
    } catch (error) {
      throw mapWeavonProbeError(error);
    }
    checkSignal(signal, input.signal);
    const deferredCleanupReservations: MediaStageReservation[] = [];
    const reserveEnclosingStaging = (bytes: number): MediaStageReservation => {
      const enclosing = input.reserveTemporaryBytes(bytes);
      return {
        recordWritten(count: bigint) {
          enclosing.recordWritten(count);
        },
        release() {
          enclosing.release();
          for (const pending of deferredCleanupReservations.splice(0)) {
            pending.release();
          }
        },
      };
    };
    return await withStagedMediaSource(
      original,
      input.temporaryRoot,
      reserveEnclosingStaging,
      signal,
      'pdf-text-layer-',
      async (sourcePath) => {
        const configuration: PdfTextLayerProcessor['configuration'] = {
          ...limits,
          encoding: 'UTF-8',
          textLayout: 'weavon-plain-per-page-v1',
          outputFormat: 'plain',
          sandbox: true,
          noConfig: true,
          eol: 'unix',
          heapScope: 'v8-old-generation',
          memoryBytes,
          memoryScope: 'address-space',
        };
        const nodeVersion = process.versions.node;
        const processor: PdfTextLayerProcessor = {
          id: 'weavon-pdf-text-layer-v1',
          resourceProfileDigest: digest(
            JSON.stringify({
              weavonVersion,
              splitterVersion,
              nodeVersion,
              configuration,
              splitterInvocation: splitterInvocation(limits, '/private-source'),
              weavonInvocation: {
                command: 'prlimit',
                arguments: buildWeavonPrlimitArguments(
                  memoryBytes,
                  'weavon',
                  buildWeavonPdfPageArguments('/private-output', '/private-page')
                ),
                environment: WEAVON_CHILD_ENV,
              },
            })
          ),
          weavonVersion,
          splitterVersion,
          nodeVersion,
          configuration,
        };
        const { text, pages, totalPages } = await extractPagesWithWeavon({
          sourcePath,
          limits,
          prlimit,
          verified,
          memoryBytes,
          signal,
          callerSignal: input.signal,
          reserveTemporaryBytes: input.reserveTemporaryBytes,
          deferReleaseUntilEnclosingCleanup(reservation) {
            deferredCleanupReservations.push(reservation);
          },
        });
        const pagesWithoutText = pages.filter((page) => !page.hasText).map((page) => page.page);
        const complete = pages.length === totalPages && pagesWithoutText.length === 0;
        const source = {
          sourceKey: original.sourceKey,
          revision: original.revision,
          originalDigest: original.originalDigest,
          byteLength: original.byteLength,
        };
        const representationId = `pdf-text-layer-v1:${digest(JSON.stringify(processor))}`;
        const result: PdfTextLayerResult = {
          status: complete ? 'available' : 'incomplete',
          derivative: {
            schema: 'pdf-text-layer-v1',
            source,
            processor,
            representationId,
            cacheKey: digest(JSON.stringify({ source, processor })),
            representationDigest: digest(text),
            text,
            pages,
            coverage: {
              kind: 'pdf-text-layer',
              complete,
              provesCompleteBodyAbsence: false,
              totalPages,
              processedPages: pages.length,
              pagesWithoutText,
              reason:
                pages.length < totalPages
                  ? 'page-limit'
                  : pagesWithoutText.length
                    ? 'pages-without-text'
                    : 'all-text-layer-pages',
            },
          },
        };
        checkSignal(signal, input.signal);
        return result;
      },
      MediaProcessFailure
    );
  } catch (error) {
    return unavailable(
      signal.aborted
        ? input.signal?.aborted
          ? 'cancelled'
          : 'resource-limited'
        : error instanceof ProcessorFailure || error instanceof MediaProcessFailure
          ? error.reason
          : 'source-unavailable'
    );
  }
}

/** Uses the same fixed splitter child launch for execution and measured resource-profile identity. */
function splitterInvocation(limits: PdfTextLayerLimits, sourcePath: string) {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  return {
    command: process.execPath,
    arguments: [
      `--max-old-space-size=${Math.floor(limits.heapBytes / 1_048_576)}`,
      '--disallow-code-generation-from-strings',
      fileURLToPath(new URL(`./pdf-text-layer-child.${extension}`, import.meta.url)),
      sourcePath,
      JSON.stringify(limits),
    ],
    environment: WEAVON_CHILD_ENV,
  };
}

/** Splits pages one at a time in the constrained child, runs Weavon per page, and frames UTF-8 byte locators. */
async function extractPagesWithWeavon(input: {
  sourcePath: string;
  limits: PdfTextLayerLimits;
  prlimit: string;
  verified: VerifiedWeavonBinary;
  memoryBytes: number;
  signal: AbortSignal;
  callerSignal?: AbortSignal | undefined;
  reserveTemporaryBytes(bytes: number): MediaStageReservation;
  deferReleaseUntilEnclosingCleanup(reservation: MediaStageReservation): void;
}): Promise<{ text: string; pages: PdfPageLocator[]; totalPages: number }> {
  checkSignal(input.signal, input.callerSignal);
  const invocation = splitterInvocation(input.limits, input.sourcePath);
  const child = spawn(invocation.command, invocation.arguments, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: invocation.environment,
    cwd: '/',
  });
  child.stdin.on('error', () => {});

  const lines: string[] = [];
  let lineBuffer = '';
  let stdoutBytes = 0;
  let errorBytes = 0;
  let failure: ProcessorFailure | undefined;
  let closed = false;
  let pending:
    | { resolve: (line: string) => void; reject: (error: ProcessorFailure) => void }
    | undefined;

  const failPending = (error: ProcessorFailure) => {
    const waiter = pending;
    pending = undefined;
    waiter?.reject(error);
  };

  const stopChild = () => {
    failure ??= new ProcessorFailure('resource-limited');
    if (!closed) child.kill('SIGKILL');
    failPending(failure);
  };

  input.signal.addEventListener('abort', stopChild, { once: true });

  const closePromise = new Promise<{
    code: number | null;
    terminationSignal: NodeJS.Signals | null;
  }>((resolve) => {
    const settle = (code: number | null, terminationSignal: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      input.signal.removeEventListener('abort', stopChild);
      resolve({ code, terminationSignal });
    };
    child.on('error', () => {
      failure ??= new ProcessorFailure('dependency-unavailable');
      failPending(failure);
      settle(null, null);
    });
    child.on('close', (code, terminationSignal) => {
      const exitError =
        failure ??
        (terminationSignal || code === 4
          ? new ProcessorFailure('resource-limited')
          : code === 3
            ? new ProcessorFailure('encrypted')
            : code === 2
              ? new ProcessorFailure('invalid-pdf')
              : code === 0
                ? undefined
                : new ProcessorFailure('dependency-unavailable'));
      if (exitError) failure = exitError;
      failPending(exitError ?? new ProcessorFailure('invalid-pdf'));
      settle(code, terminationSignal);
    });
  });

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > INFO_BYTES) {
      stopChild();
      return;
    }
    lineBuffer += chunk.toString('utf8');
    while (true) {
      const newline = lineBuffer.indexOf('\n');
      if (newline === -1) break;
      const line = lineBuffer.slice(0, newline);
      lineBuffer = lineBuffer.slice(newline + 1);
      if (pending) {
        const waiter = pending;
        pending = undefined;
        waiter.resolve(line);
      } else {
        lines.push(line);
      }
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    errorBytes += chunk.byteLength;
    if (errorBytes > INFO_BYTES) stopChild();
  });

  if (input.signal.aborted) stopChild();

  const nextLine = (): Promise<string> => {
    if (lines.length > 0) return Promise.resolve(lines.shift()!);
    if (failure) return Promise.reject(failure);
    if (closed) return Promise.reject(new ProcessorFailure('invalid-pdf'));
    return new Promise<string>((resolve, reject) => {
      pending = { resolve, reject };
    });
  };

  const stagingDirectory = dirname(input.sourcePath);
  const pagePath = join(stagingDirectory, 'page.pdf');
  const outputPath = join(stagingDirectory, 'page.txt');
  let activePageReservation: MediaStageReservation | undefined;

  try {
    const header = parseJsonLine(await nextLine(), SplitterHeaderSchema);
    if (header.splitPages !== Math.min(header.totalPages, input.limits.maxPages)) {
      throw new ProcessorFailure('resource-limited');
    }

    let text = '';
    let byteLength = 0;
    const pages: PdfPageLocator[] = [];
    const append = (value: string) => {
      const size = Buffer.byteLength(value);
      if (size > input.limits.maxOutputBytes - byteLength) {
        throw new ProcessorFailure('resource-limited');
      }
      text += value;
      byteLength += size;
    };

    for (let page = 1; page <= header.splitPages; page++) {
      checkSignal(input.signal, input.callerSignal);
      child.stdin.write(`${page}\n`);
      const stageForecast = parseJsonLine(await nextLine(), SplitterStageSchema);
      if (stageForecast.page !== page) throw new ProcessorFailure('invalid-pdf');
      if (stageForecast.stageBytes > input.limits.maxInputBytes) {
        throw new ProcessorFailure('resource-limited');
      }

      activePageReservation = reserveTemporaryBytesOrLimit(
        input.reserveTemporaryBytes,
        stageForecast.stageBytes
      );
      child.stdin.write('write\n');
      const splitAck = parseJsonLine(await nextLine(), SplitterPageSchema);
      if (splitAck.page !== page || splitAck.writtenBytes !== stageForecast.stageBytes) {
        throw new ProcessorFailure('invalid-pdf');
      }
      activePageReservation.recordWritten(BigInt(splitAck.writtenBytes));

      append(`# Page ${page}\n\n`);
      const startByte = byteLength;
      const remainingForBody = input.limits.maxOutputBytes - byteLength - 1;
      if (remainingForBody < 0) throw new ProcessorFailure('resource-limited');

      const maxOutputFileBytes = Math.max(1, remainingForBody + 1);
      let outputReservation: MediaStageReservation | undefined = reserveTemporaryBytesOrLimit(
        input.reserveTemporaryBytes,
        maxOutputFileBytes
      );
      let converted: Awaited<ReturnType<typeof runWeavonPdfPageToFile>>;
      try {
        converted = await runWeavonPdfPageToFile({
          prlimit: input.prlimit,
          verified: input.verified,
          sourcePath: pagePath,
          outputPath,
          memoryBytes: input.memoryBytes,
          maxOutputFileBytes,
          signal: input.signal,
          onOutputWritten(bytes) {
            outputReservation!.recordWritten(BigInt(bytes));
          },
        });
        if (converted.status === 'error' && converted.reason === 'cleanup-unavailable') {
          input.deferReleaseUntilEnclosingCleanup(outputReservation);
          outputReservation = undefined;
        }
      } finally {
        outputReservation?.release();
      }
      if (converted.status === 'error') throw new ProcessorFailure(converted.reason);

      try {
        await removePrivateTree(pagePath);
      } catch {
        input.deferReleaseUntilEnclosingCleanup(activePageReservation);
        activePageReservation = undefined;
        throw new ProcessorFailure('cleanup-unavailable');
      }
      activePageReservation.release();
      activePageReservation = undefined;

      const normalized = converted.text.replace(/\r\n?/gu, '\n');
      const hasText = normalized.trim().length > 0;
      if (hasText) {
        append(normalized.endsWith('\n') ? normalized : `${normalized}\n`);
      }
      pages.push({
        page,
        coordinateSpace: 'representation-utf8',
        startByte,
        endByte: byteLength,
        hasText,
      });
      append('\n');
    }

    child.stdin.end('done\n');
    const exit = await closePromise;
    if (failure) throw failure;
    if (exit.terminationSignal || exit.code === 4) throw new ProcessorFailure('resource-limited');
    if (exit.code !== 0) {
      throw new ProcessorFailure(
        exit.code === 3 ? 'encrypted' : exit.code === 2 ? 'invalid-pdf' : 'dependency-unavailable'
      );
    }
    if (
      Buffer.byteLength(text) > input.limits.maxOutputBytes ||
      pages.length !== Math.min(header.totalPages, input.limits.maxPages)
    ) {
      throw new ProcessorFailure('resource-limited');
    }
    return { text, pages, totalPages: header.totalPages };
  } finally {
    if (!closed) {
      child.stdin.destroy();
      child.kill('SIGKILL');
    }
    await closePromise;
    if (activePageReservation) {
      let cleaned = false;
      try {
        await removePrivateTree(pagePath);
        cleaned = true;
      } catch {
        // Retain the reservation until the enclosing staging owner proves directory cleanup.
        input.deferReleaseUntilEnclosingCleanup(activePageReservation);
      }
      if (cleaned) activePageReservation.release();
    }
  }
}

/** Converts shared App disk-admission refusals into the closed resource-limited failure class. */
function reserveTemporaryBytesOrLimit(
  reserveTemporaryBytes: (bytes: number) => MediaStageReservation,
  bytes: number
): MediaStageReservation {
  try {
    return reserveTemporaryBytes(bytes);
  } catch {
    throw new ProcessorFailure('resource-limited');
  }
}

/** Parses one bounded protocol line from the splitter child. */
function parseJsonLine<T>(line: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(line));
  } catch {
    throw new ProcessorFailure('invalid-pdf');
  }
}

/** Maps shared Weavon version-probe failures into PdfTextLayerResult reasons. */
function mapWeavonProbeError(error: unknown): ProcessorFailure {
  if (error instanceof Error && 'reason' in error) {
    const reason = (error as { reason: unknown }).reason;
    if (
      reason === 'resource-limited' ||
      reason === 'cancelled' ||
      reason === 'dependency-unavailable'
    ) {
      return new ProcessorFailure(reason);
    }
  }
  return new ProcessorFailure('dependency-unavailable');
}

/** Preserves cancellation separately from the total processing deadline. */
function checkSignal(signal: AbortSignal, caller?: AbortSignal): void {
  if (signal.aborted)
    throw new ProcessorFailure(caller?.aborted ? 'cancelled' : 'resource-limited');
}
/** Identifies exact processor facts or complete extracted UTF-8 bytes. */
function digest(bytes: string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}
/** Allows stricter invocation budgets without widening the release processor ceilings. */
function validLimits(limits: PdfTextLayerLimits): boolean {
  return Object.entries(PDF_TEXT_LAYER_LIMITS).every(([key, ceiling]) => {
    const value = limits[key as keyof PdfTextLayerLimits];
    return (
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= ceiling &&
      (key !== 'heapBytes' || value >= 1_048_576)
    );
  });
}
