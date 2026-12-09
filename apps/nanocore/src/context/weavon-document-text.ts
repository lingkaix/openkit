import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { withStagedMediaSource } from '@openkit/storage';
import { z } from 'zod';
import {
  type MediaByteSource,
  MediaProcessFailure,
  type MediaResourceProfile,
  type MediaStageReservation,
  validMediaSource as validSource,
} from './media-process.js';

/** Media types converted to derived plain text by the sandboxed Weavon document reader. */
export const WEAVON_DOCUMENT_MEDIA_TYPES = Object.freeze({
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/epub+zip': 'epub',
  'text/html': 'html',
} as const);

export type WeavonDocumentMediaType = keyof typeof WEAVON_DOCUMENT_MEDIA_TYPES;
export type WeavonDocumentFormat = (typeof WEAVON_DOCUMENT_MEDIA_TYPES)[WeavonDocumentMediaType];

const WEAVON_FORMATS = new Set<string>(Object.values(WEAVON_DOCUMENT_MEDIA_TYPES));
const WEAVON_REPRESENTATION_ID_PATTERN = /^weavon-plain-v1:sha256:[a-f0-9]{64}$/;
const CHILD_ENV = Object.freeze({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } as const);
const MAX_DIAGNOSTICS_BYTES = 65_536;
const MAX_VERSION_BYTES = 4_096;

/** Maps an Artifact media type to its Weavon input format, or undefined when unsupported. */
export function weavonFormatForMediaType(mediaType: string): WeavonDocumentFormat | undefined {
  if (!Object.hasOwn(WEAVON_DOCUMENT_MEDIA_TYPES, mediaType)) return undefined;
  return WEAVON_DOCUMENT_MEDIA_TYPES[mediaType as WeavonDocumentMediaType];
}

/** True when a retained representation ID identifies a Weavon derived plain-text representation. */
export function isWeavonPlainRepresentationId(representationId: string): boolean {
  return WEAVON_REPRESENTATION_ID_PATTERN.test(representationId);
}

/** An authorized immutable source. Emit at most 64 KiB per chunk, honor cancellation and recheck access. */
export type WeavonDocumentTextSource = MediaByteSource;

/** Hard parent-enforced ceilings, matching the PDF text-layer budget. */
export interface WeavonDocumentTextLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  wallTimeMs: number;
}

/** Named defaults enforced by the parent process around each sandboxed Weavon child. */
export const WEAVON_DOCUMENT_TEXT_LIMITS: Readonly<WeavonDocumentTextLimits> = Object.freeze({
  maxInputBytes: 67_108_864,
  maxOutputBytes: 2_097_152,
  wallTimeMs: 20_000,
});

/** Output identity includes every setting that can change the derived plain-text bytes. */
export interface WeavonDocumentTextProcessor extends MediaResourceProfile {
  id: 'weavon-plain-text-v1';
  weavonVersion: string;
  configuration: WeavonDocumentTextLimits & {
    format: WeavonDocumentFormat;
    encoding: 'UTF-8';
    outputFormat: 'plain';
    sandbox: true;
    noConfig: true;
  };
}

/** Derived UTF-8 plain text with separate original and representation identities; no page locators. */
export interface WeavonDocumentTextDerivative {
  schema: 'weavon-plain-text-v1';
  source: Omit<WeavonDocumentTextSource, 'open'>;
  processor: WeavonDocumentTextProcessor;
  cacheKey: string;
  representationId: string;
  representationDigest: string;
  text: string;
  coverage: {
    kind: 'weavon-plain';
    complete: true;
    /** Always false: plain-text conversion cannot prove absence of text inside embedded images. */
    provesCompleteBodyAbsence: false;
  };
}

/** Failures contain a closed reason only: no host path, stderr text, source bytes or fabricated representation. */
export type WeavonDocumentTextResult =
  | { status: 'available'; derivative: WeavonDocumentTextDerivative }
  | {
      status: 'unavailable';
      reason:
        | 'invalid-source'
        | 'invalid-format'
        | 'invalid-limits'
        | 'dependency-unavailable'
        | 'source-unavailable'
        | 'source-changed'
        | 'encrypted'
        | 'invalid-document'
        | 'resource-limited'
        | 'cancelled'
        | 'cleanup-unavailable';
      complete: false;
      provesCompleteBodyAbsence: false;
    };

type FailureReason = Extract<WeavonDocumentTextResult, { status: 'unavailable' }>['reason'];

class ProcessorFailure extends Error {
  constructor(readonly reason: FailureReason) {
    super(reason);
  }
}

/** Source adapters own package publication and current-audience validation, not this processor. */
export interface ProcessWeavonDocumentTextInput {
  source: WeavonDocumentTextSource;
  format: WeavonDocumentFormat;
  /** Private source-owned staging parent. It must not be a caller-selected public path. */
  temporaryRoot: string;
  signal?: AbortSignal;
  limits?: Partial<WeavonDocumentTextLimits>;
  /** Explicit absolute executable path for tests; defaults to packaged or PATH resolution. */
  executable?: string;
  /** Reserve this exact staging forecast through the existing shared disk-admission owner. */
  reserveTemporaryBytes(bytes: number): MediaStageReservation;
}

const DiagnosticSchema = z.object({
  code: z.string(),
  severity: z.string(),
  message: z.string(),
});

/** Resolves the pinned Weavon executable to an absolute path before launching with an empty PATH. */
export async function resolveWeavonExecutable(explicit?: string): Promise<string | undefined> {
  if (explicit !== undefined) {
    return (await isExecutableFile(explicit)) ? explicit : undefined;
  }
  if (process.env.OPENKIT_WEAVON_EXECUTABLE !== undefined) {
    const configured = process.env.OPENKIT_WEAVON_EXECUTABLE.trim();
    return configured && (await isExecutableFile(configured)) ? configured : undefined;
  }
  const packaged = '/usr/local/bin/weavon';
  if (await isExecutableFile(packaged)) return packaged;
  const searchPath = process.env.PATH ?? '';
  for (const directory of searchPath.split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    const candidate = join(directory, 'weavon');
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** Processes only verified private bytes through a short-lived sandboxed Weavon child. */
export async function processWeavonDocumentText(
  input: ProcessWeavonDocumentTextInput
): Promise<WeavonDocumentTextResult> {
  const limits = { ...WEAVON_DOCUMENT_TEXT_LIMITS, ...input.limits };
  const unavailable = (reason: FailureReason): WeavonDocumentTextResult => ({
    status: 'unavailable',
    reason,
    complete: false,
    provesCompleteBodyAbsence: false,
  });
  if (!validSource(input.source)) return unavailable('invalid-source');
  if (!WEAVON_FORMATS.has(input.format)) return unavailable('invalid-format');
  if (!validLimits(limits)) return unavailable('invalid-limits');
  if (input.source.byteLength > limits.maxInputBytes) return unavailable('resource-limited');
  const original = { ...input.source, open: input.source.open.bind(input.source) };
  const signal = AbortSignal.any([
    ...(input.signal ? [input.signal] : []),
    AbortSignal.timeout(limits.wallTimeMs),
  ]);
  try {
    checkSignal(signal, input.signal);
    const executable = await resolveWeavonExecutable(input.executable);
    if (!executable) throw new ProcessorFailure('dependency-unavailable');
    const weavonVersion = await probeWeavonVersion(executable, signal);
    checkSignal(signal, input.signal);
    return await withStagedMediaSource(
      original,
      input.temporaryRoot,
      input.reserveTemporaryBytes,
      signal,
      'weavon-doc-text-',
      async (sourcePath) => {
        const configuration: WeavonDocumentTextProcessor['configuration'] = {
          ...limits,
          format: input.format,
          encoding: 'UTF-8',
          outputFormat: 'plain',
          sandbox: true,
          noConfig: true,
        };
        const processor: WeavonDocumentTextProcessor = {
          id: 'weavon-plain-text-v1',
          resourceProfileDigest: `sha256:${sha256CanonicalJson({
            weavonVersion,
            configuration,
            invocation: {
              command: 'weavon',
              arguments: childArguments(input.format, '/private-source'),
              environment: CHILD_ENV,
            },
          })}`,
          weavonVersion,
          configuration,
        };
        const text = await runWeavonChild(executable, input.format, sourcePath, limits, signal);
        const source = {
          sourceKey: original.sourceKey,
          revision: original.revision,
          originalDigest: original.originalDigest,
          byteLength: original.byteLength,
        };
        const representationId = `weavon-plain-v1:sha256:${sha256CanonicalJson(processor)}`;
        const result: WeavonDocumentTextResult = {
          status: 'available',
          derivative: {
            schema: 'weavon-plain-text-v1',
            source,
            processor,
            representationId,
            cacheKey: `sha256:${sha256CanonicalJson({ source, processor })}`,
            representationDigest: `sha256:${sha256Hex(text)}`,
            text,
            coverage: {
              kind: 'weavon-plain',
              complete: true,
              provesCompleteBodyAbsence: false,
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

/** Fixed sandboxed CLI arguments; no include or resource-path flags are ever passed. */
function childArguments(format: WeavonDocumentFormat, sourcePath: string): string[] {
  return [
    '--sandbox',
    '--no-config',
    '--diagnostics=json',
    '-f',
    format,
    '-t',
    'plain',
    sourcePath,
  ];
}

/** Checks that a candidate executable is an existing regular file with execute permission. */
async function isExecutableFile(candidate: string): Promise<boolean> {
  if (!isAbsolute(candidate)) return false;
  try {
    await access(candidate, constants.X_OK);
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/** Reads the installed Weavon version under the same minimal child envelope before staging. */
function probeWeavonVersion(executable: string, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProcessorFailure('resource-limited'));
      return;
    }
    const child = spawn(executable, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: CHILD_ENV,
      cwd: '/',
    });
    const output: Buffer[] = [];
    let outputBytes = 0;
    let errorBytes = 0;
    let failure: ProcessorFailure | undefined;
    let settled = false;
    const finish = (error?: ProcessorFailure, value?: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve(value!);
    };
    const stop = () => {
      failure ??= new ProcessorFailure('resource-limited');
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_VERSION_BYTES) stop();
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.byteLength;
      if (errorBytes > MAX_VERSION_BYTES) stop();
    });
    child.on('error', () => {
      failure ??= new ProcessorFailure('dependency-unavailable');
      finish(failure);
    });
    child.on('close', (code, terminationSignal) => {
      if (failure) return finish(failure);
      if (terminationSignal) return finish(new ProcessorFailure('resource-limited'));
      if (code !== 0) return finish(new ProcessorFailure('dependency-unavailable'));
      try {
        const line = new TextDecoder('utf-8', { fatal: true })
          .decode(Buffer.concat(output))
          .split('\n')[0]
          ?.trim();
        const match = line?.match(/^weavon\s+([^\s(]+)/u);
        const version = match?.[1];
        if (!version || version.length > 128)
          return finish(new ProcessorFailure('dependency-unavailable'));
        finish(undefined, version);
      } catch {
        finish(new ProcessorFailure('dependency-unavailable'));
      }
    });
    if (signal.aborted) stop();
  });
}

/** Runs one short-lived sandboxed Weavon child, enforcing output, stderr and wall-clock ceilings. */
function runWeavonChild(
  executable: string,
  format: WeavonDocumentFormat,
  sourcePath: string,
  limits: WeavonDocumentTextLimits,
  signal: AbortSignal
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProcessorFailure('resource-limited'));
      return;
    }
    const child = spawn(executable, childArguments(format, sourcePath), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: CHILD_ENV,
      cwd: '/',
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let errorBytes = 0;
    let failure: ProcessorFailure | undefined;
    let settled = false;
    const finish = (error?: ProcessorFailure, value?: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve(value!);
    };
    const stop = () => {
      failure ??= new ProcessorFailure('resource-limited');
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > limits.maxOutputBytes) stop();
      else stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.byteLength;
      if (errorBytes > MAX_DIAGNOSTICS_BYTES) stop();
      else stderrChunks.push(chunk);
    });
    child.on('error', () => {
      failure ??= new ProcessorFailure('dependency-unavailable');
      finish(failure);
    });
    child.on('close', (code, terminationSignal) => {
      if (failure) return finish(failure);
      if (terminationSignal) return finish(new ProcessorFailure('resource-limited'));
      const diagnostics = parseDiagnostics(Buffer.concat(stderrChunks));
      if (code !== 0) {
        return finish(new ProcessorFailure(classifyFailure(code, diagnostics)));
      }
      if (
        format === 'html' &&
        diagnostics.some((diagnostic) => diagnostic.code === 'W_NOT_UTF8_ENCODED')
      ) {
        return finish(new ProcessorFailure('invalid-document'));
      }
      const rawOutput = Buffer.concat(stdoutChunks);
      if (format === 'html' && rawOutput.includes(0)) {
        return finish(new ProcessorFailure('invalid-document'));
      }
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(rawOutput);
        if (Buffer.byteLength(text, 'utf8') > limits.maxOutputBytes) {
          return finish(new ProcessorFailure('resource-limited'));
        }
        finish(undefined, text);
      } catch {
        finish(new ProcessorFailure('invalid-document'));
      }
    });
    if (signal.aborted) stop();
  });
}

/** Parses bounded JSON diagnostics without ever surfacing raw stderr text in failures. */
function parseDiagnostics(bytes: Buffer): Array<z.infer<typeof DiagnosticSchema>> {
  if (!bytes.byteLength) return [];
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const list = z.array(DiagnosticSchema).safeParse(parsed);
    return list.success ? list.data : [];
  } catch {
    return [];
  }
}

/** Maps Weavon JSON diagnostics and exit status into closed, value-free failure classes. */
function classifyFailure(
  code: number | null,
  diagnostics: ReadonlyArray<z.infer<typeof DiagnosticSchema>>
): 'encrypted' | 'invalid-document' | 'dependency-unavailable' {
  if (diagnostics.some((diagnostic) => /encrypt|password/iu.test(diagnostic.message))) {
    return 'encrypted';
  }
  if (
    diagnostics.some((diagnostic) => diagnostic.code.startsWith('E_')) ||
    code === 63 ||
    code === 64
  ) {
    return 'invalid-document';
  }
  return 'dependency-unavailable';
}

/** Preserves caller cancellation separately from the total processing deadline. */
function checkSignal(signal: AbortSignal, caller?: AbortSignal): void {
  if (signal.aborted)
    throw new ProcessorFailure(caller?.aborted ? 'cancelled' : 'resource-limited');
}

/** Allows stricter invocation budgets without widening the release processor ceilings. */
function validLimits(limits: WeavonDocumentTextLimits): boolean {
  return Object.entries(WEAVON_DOCUMENT_TEXT_LIMITS).every(([key, ceiling]) => {
    const value = limits[key as keyof WeavonDocumentTextLimits];
    return Number.isSafeInteger(value) && value > 0 && value <= ceiling;
  });
}
