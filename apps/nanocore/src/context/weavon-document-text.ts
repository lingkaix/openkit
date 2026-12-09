import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { access, lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { removePrivateTree, withStagedMediaSource } from '@openkit/storage';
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

/** Pinned Weavon release and extracted static binary SHA-256 digests; mirrored with scripts/document-reader-tools.json. */
export const WEAVON_PINNED_RELEASE = Object.freeze({
  version: '0.3.0',
  platforms: Object.freeze({
    amd64: Object.freeze({
      binarySha256: '777f5d3cc8f58614df42bc9ed81cb7940c7430478fefcaac673bd27024b680aa',
    }),
    arm64: Object.freeze({
      binarySha256: 'cd563ef2b11164009c198395adffa8e5f22a79a447344fb32c83cb69f46ce396',
    }),
  }),
} as const);

const WEAVON_FORMATS = new Set<string>(Object.values(WEAVON_DOCUMENT_MEDIA_TYPES));
const WEAVON_REPRESENTATION_ID_PATTERN = /^weavon-plain-v1:sha256:[a-f0-9]{64}$/;
/** Minimal sterile environment shared across all Weavon child invocations. */
export const WEAVON_CHILD_ENV = Object.freeze({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } as const);
const MAX_DIAGNOSTICS_BYTES = 65_536;
const MAX_VERSION_BYTES = 4_096;
const HASH_CHUNK_BYTES = 65_536;
const MIN_MEMORY_BYTES = 1_048_576;
const SYSTEM_PRLIMIT_PATHS = Object.freeze(['/usr/bin/prlimit', '/bin/prlimit'] as const);

interface VerifiedBinaryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface VerifiedWeavonBinary {
  readonly path: string;
  readonly identity: VerifiedBinaryIdentity;
}

const verifiedBinaryCache = new Map<string, VerifiedBinaryIdentity & { readonly sha256: string }>();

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

/** Hard parent-enforced ceilings, including native child address-space enforcement via prlimit. */
export interface WeavonDocumentTextLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  /** Hard virtual address-space ceiling (RLIMIT_AS) applied to the native Weavon child before launch. */
  memoryBytes: number;
  wallTimeMs: number;
}

/** Named defaults enforced by the parent process around each sandboxed Weavon child. */
export const WEAVON_DOCUMENT_TEXT_LIMITS: Readonly<WeavonDocumentTextLimits> = Object.freeze({
  maxInputBytes: 67_108_864,
  maxOutputBytes: 2_097_152,
  memoryBytes: 2_147_483_648,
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
    memoryScope: 'address-space';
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
  /** Explicit absolute executable path for tests; still subject to pinned SHA-256 verification. */
  executable?: string;
  /** @internal Test-only candidate list for system prlimit resolution; production uses fixed system paths only. */
  systemPrlimitPaths?: readonly string[];
  /** Reserve this exact staging forecast through the existing shared disk-admission owner. */
  reserveTemporaryBytes(bytes: number): MediaStageReservation;
}

const DiagnosticSchema = z.object({
  code: z.string(),
  severity: z.string(),
  message: z.string(),
});

/** Returns the pinned extracted binary SHA-256 for this host platform, or undefined on unsupported platforms. */
function expectedBinarySha256(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch
): string | undefined {
  if (platform !== 'linux') return undefined;
  const key = architecture === 'x64' ? 'amd64' : architecture === 'arm64' ? 'arm64' : undefined;
  return key ? WEAVON_PINNED_RELEASE.platforms[key].binarySha256 : undefined;
}

/** Resolves and verifies the pinned Weavon executable to its real path before any spawn. */
export async function resolveWeavonExecutable(explicit?: string): Promise<string | undefined> {
  return (await resolveVerifiedWeavonBinary(explicit))?.path;
}

/** Resolves only the trusted system prlimit executable; no PATH or env override is consulted in production. */
export async function resolveSystemPrlimitExecutable(
  candidates: readonly string[] = SYSTEM_PRLIMIT_PATHS
): Promise<string | undefined> {
  for (const fixed of candidates) {
    if (await isExecutableFile(fixed)) return fixed;
  }
  return undefined;
}

/** Finds the candidate Weavon executable path, then verifies its real-path SHA-256 and ancestor trust against the platform pin. */
export async function resolveVerifiedWeavonBinary(
  explicit?: string
): Promise<VerifiedWeavonBinary | undefined> {
  const expectedSha256 = expectedBinarySha256();
  if (!expectedSha256) return undefined;
  let candidate: string | undefined;
  if (explicit !== undefined) {
    candidate = explicit;
  } else if (process.env.OPENKIT_WEAVON_EXECUTABLE !== undefined) {
    const configured = process.env.OPENKIT_WEAVON_EXECUTABLE.trim();
    candidate = configured || undefined;
  } else {
    const packaged = '/usr/local/bin/weavon';
    if (await isExecutableFile(packaged)) {
      candidate = packaged;
    } else {
      const searchPath = process.env.PATH ?? '';
      for (const directory of searchPath.split(delimiter)) {
        if (!directory || !isAbsolute(directory)) continue;
        const entry = join(directory, 'weavon');
        if (await isExecutableFile(entry)) {
          candidate = entry;
          break;
        }
      }
    }
  }
  if (!candidate) return undefined;
  return verifyWeavonBinary(candidate, expectedSha256);
}

/** Processes only verified private bytes through a short-lived, memory-bounded sandboxed Weavon child. */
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
    const verified = await resolveVerifiedWeavonBinary(input.executable);
    if (!verified) throw new ProcessorFailure('dependency-unavailable');
    const prlimit = await resolveSystemPrlimitExecutable(input.systemPrlimitPaths);
    if (!prlimit) throw new ProcessorFailure('dependency-unavailable');
    const weavonVersion = await probeWeavonVersion(prlimit, verified, limits, signal);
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
          memoryScope: 'address-space',
        };
        const processor: WeavonDocumentTextProcessor = {
          id: 'weavon-plain-text-v1',
          resourceProfileDigest: `sha256:${sha256CanonicalJson({
            weavonVersion,
            configuration,
            invocation: {
              command: 'prlimit',
              arguments: buildWeavonPrlimitArguments(
                limits.memoryBytes,
                'weavon',
                childArguments(input.format, '/private-source')
              ),
              environment: WEAVON_CHILD_ENV,
            },
          })}`,
          weavonVersion,
          configuration,
        };
        const text = await runWeavonChild(
          prlimit,
          verified,
          input.format,
          sourcePath,
          limits,
          signal
        );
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

/** Fixed sandboxed PDF per-page CLI arguments; no include or resource-path flags are ever passed. */
export function buildWeavonPdfPageArguments(outputPath: string, sourcePath: string): string[] {
  return [
    '--sandbox',
    '--no-config',
    '--diagnostics=json',
    '-f',
    'pdf',
    '-t',
    'plain',
    '-o',
    outputPath,
    sourcePath,
  ];
}

/** Fixed prlimit wrapper arguments applying hard address-space (and optional output file-size) ceilings with no shell. */
export function buildWeavonPrlimitArguments(
  memoryBytes: number,
  executable: string,
  args: readonly string[],
  maxOutputFileBytes?: number
): string[] {
  return [
    `--as=${memoryBytes}`,
    ...(maxOutputFileBytes !== undefined ? [`--fsize=${maxOutputFileBytes}`] : []),
    '--',
    executable,
    ...args,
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

/** Extracts inode, device, size and timestamp identity for replacement detection. */
function binaryIdentity(info: BigIntStats): VerifiedBinaryIdentity {
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  };
}

/** True when two stat observations identify the exact same unmodified regular file. */
function sameBinaryIdentity(left: VerifiedBinaryIdentity, right: BigIntStats): boolean {
  return (
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/** True when uid is root or the current process user. */
function isTrustedOwner(uid: bigint): boolean {
  if (typeof process.getuid !== 'function') return true;
  return uid === 0n || uid === BigInt(process.getuid());
}

/** True when a regular executable is owned by root/current user and not group- or other-writable. */
function isTrustedExecutableFile(file: BigIntStats): boolean {
  return file.isFile() && (Number(file.mode) & 0o022) === 0 && isTrustedOwner(file.uid);
}

/** True when an ancestor directory is owned by root/current user and non-group/other-writable or root-owned sticky. */
function isTrustedAncestorDirectory(directory: BigIntStats): boolean {
  if (!directory.isDirectory() || !isTrustedOwner(directory.uid)) return false;
  const mode = Number(directory.mode);
  if ((mode & 0o022) === 0) return true;
  return directory.uid === 0n && (mode & 0o1000) !== 0;
}

/** Walks every ancestor directory of canonical realPath up to / and verifies mode and ownership. */
async function hasTrustedBinaryAncestors(realPath: string): Promise<boolean> {
  let current = dirname(realPath);
  while (true) {
    let stats: BigIntStats;
    try {
      stats = await lstat(current, { bigint: true });
    } catch {
      return false;
    }
    if (!isTrustedAncestorDirectory(stats)) return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

/** Verifies the resolved executable file against the pinned SHA-256, caching once per path + file metadata. */
async function verifyWeavonBinary(
  candidate: string,
  expectedSha256: string
): Promise<VerifiedWeavonBinary | undefined> {
  if (!isAbsolute(candidate)) return undefined;
  let realPath: string;
  let before: BigIntStats;
  try {
    realPath = await realpath(candidate);
    await access(realPath, constants.X_OK);
    before = await lstat(realPath, { bigint: true });
  } catch {
    return undefined;
  }
  if (!isTrustedExecutableFile(before) || !(await hasTrustedBinaryAncestors(realPath))) {
    return undefined;
  }
  const cached = verifiedBinaryCache.get(realPath);
  if (cached && sameBinaryIdentity(cached, before)) {
    return cached.sha256 === expectedSha256
      ? { path: realPath, identity: binaryIdentity(before) }
      : undefined;
  }
  const identity = binaryIdentity(before);
  let actualSha256: string;
  try {
    const handle = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameBinaryIdentity(identity, opened)) return undefined;
      const hash = createHash('sha256');
      const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      let offset = 0;
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (bytesRead === 0) break;
        hash.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const afterNamed = await lstat(realPath, { bigint: true });
      if (
        !sameBinaryIdentity(identity, after) ||
        !sameBinaryIdentity(identity, afterNamed) ||
        !isTrustedExecutableFile(afterNamed) ||
        !(await hasTrustedBinaryAncestors(realPath))
      ) {
        return undefined;
      }
      actualSha256 = hash.digest('hex');
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
  if (verifiedBinaryCache.size >= 64) verifiedBinaryCache.clear();
  verifiedBinaryCache.set(realPath, { ...identity, sha256: actualSha256 });
  if (actualSha256 !== expectedSha256) return undefined;
  return { path: realPath, identity };
}

/** Refuses execution if the verified binary or any ancestor directory was replaced, re-chowned, or made writable. */
async function assertVerifiedBinaryUnchanged(verified: VerifiedWeavonBinary): Promise<void> {
  try {
    const current = await lstat(verified.path, { bigint: true });
    if (
      !sameBinaryIdentity(verified.identity, current) ||
      !isTrustedExecutableFile(current) ||
      !(await hasTrustedBinaryAncestors(verified.path))
    ) {
      throw new ProcessorFailure('dependency-unavailable');
    }
  } catch (error) {
    if (error instanceof ProcessorFailure) throw error;
    throw new ProcessorFailure('dependency-unavailable');
  }
}

/** Verifies the installed Weavon version under the pinned release and memory ceiling before staging. */
export async function probeWeavonVersion(
  prlimit: string,
  verified: VerifiedWeavonBinary,
  limits: Pick<WeavonDocumentTextLimits, 'memoryBytes'>,
  signal: AbortSignal
): Promise<string> {
  await assertVerifiedBinaryUnchanged(verified);
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProcessorFailure('resource-limited'));
      return;
    }
    const child = spawn(
      prlimit,
      buildWeavonPrlimitArguments(limits.memoryBytes, verified.path, ['--version']),
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: WEAVON_CHILD_ENV,
        cwd: '/',
      }
    );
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
      if (terminationSignal || code === 62) return finish(new ProcessorFailure('resource-limited'));
      if (code !== 0) return finish(new ProcessorFailure('dependency-unavailable'));
      try {
        const line = new TextDecoder('utf-8', { fatal: true })
          .decode(Buffer.concat(output))
          .split('\n')[0]
          ?.trim();
        const match = line?.match(/^weavon\s+([^\s(]+)/u);
        const version = match?.[1];
        if (version !== WEAVON_PINNED_RELEASE.version)
          return finish(new ProcessorFailure('dependency-unavailable'));
        finish(undefined, version);
      } catch {
        finish(new ProcessorFailure('dependency-unavailable'));
      }
    });
    if (signal.aborted) stop();
  });
}

/** Runs one short-lived sandboxed Weavon child under prlimit, enforcing memory, output, stderr and wall ceilings. */
async function runWeavonChild(
  prlimit: string,
  verified: VerifiedWeavonBinary,
  format: WeavonDocumentFormat,
  sourcePath: string,
  limits: WeavonDocumentTextLimits,
  signal: AbortSignal
): Promise<string> {
  await assertVerifiedBinaryUnchanged(verified);
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProcessorFailure('resource-limited'));
      return;
    }
    const child = spawn(
      prlimit,
      buildWeavonPrlimitArguments(
        limits.memoryBytes,
        verified.path,
        childArguments(format, sourcePath)
      ),
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: WEAVON_CHILD_ENV,
        cwd: '/',
      }
    );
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
      if (terminationSignal || code === 62) return finish(new ProcessorFailure('resource-limited'));
      const stderrBuffer = Buffer.concat(stderrChunks);
      const diagnostics = parseDiagnostics(stderrBuffer);
      if (code !== 0) {
        return finish(new ProcessorFailure(classifyFailure(code, diagnostics, stderrBuffer)));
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

export type WeavonPdfPageResult =
  | { status: 'ok'; text: string }
  | {
      status: 'error';
      reason:
        | 'encrypted'
        | 'invalid-pdf'
        | 'resource-limited'
        | 'dependency-unavailable'
        | 'cleanup-unavailable';
    };

/** Runs one sandboxed Weavon PDF page conversion to outputPath under the shared prlimit and path-trust envelope. */
export async function runWeavonPdfPageToFile(input: {
  prlimit: string;
  verified: VerifiedWeavonBinary;
  sourcePath: string;
  outputPath: string;
  memoryBytes: number;
  maxOutputFileBytes: number;
  signal: AbortSignal;
  onOutputWritten?: (bytes: number) => void;
}): Promise<WeavonPdfPageResult> {
  try {
    await assertVerifiedBinaryUnchanged(input.verified);
  } catch {
    return { status: 'error', reason: 'dependency-unavailable' };
  }
  const outcome = await new Promise<WeavonPdfPageResult>((resolve) => {
    if (input.signal.aborted) {
      resolve({ status: 'error', reason: 'resource-limited' });
      return;
    }
    const child = spawn(
      input.prlimit,
      buildWeavonPrlimitArguments(
        input.memoryBytes,
        input.verified.path,
        buildWeavonPdfPageArguments(input.outputPath, input.sourcePath),
        input.maxOutputFileBytes
      ),
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: WEAVON_CHILD_ENV,
        cwd: '/',
      }
    );
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let errorBytes = 0;
    let failure: Extract<WeavonPdfPageResult, { status: 'error' }>['reason'] | undefined;
    let settled = false;
    const finish = (result: WeavonPdfPageResult) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener('abort', stop);
      resolve(result);
    };
    const stop = () => {
      failure ??= 'resource-limited';
      child.kill('SIGKILL');
    };
    input.signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_DIAGNOSTICS_BYTES) stop();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.byteLength;
      if (errorBytes > MAX_DIAGNOSTICS_BYTES) stop();
      else stderrChunks.push(chunk);
    });
    child.on('error', () => {
      failure ??= 'dependency-unavailable';
      finish({ status: 'error', reason: failure });
    });
    child.on('close', (code, terminationSignal) => {
      if (failure) return finish({ status: 'error', reason: failure });
      if (terminationSignal || code === 62) {
        return finish({ status: 'error', reason: 'resource-limited' });
      }
      if (code !== 0) {
        const stderrBuffer = Buffer.concat(stderrChunks);
        const mapped = classifyFailure(code, parseDiagnostics(stderrBuffer), stderrBuffer);
        return finish({
          status: 'error',
          reason: mapped === 'invalid-document' ? 'invalid-pdf' : mapped,
        });
      }
      finish({ status: 'ok', text: '' });
    });
    if (input.signal.aborted) stop();
  });

  const measureWrittenBytes = async (): Promise<number> => {
    try {
      const info = await lstat(input.outputPath);
      return info.isFile() ? Math.min(info.size, input.maxOutputFileBytes) : 0;
    } catch {
      return 0;
    }
  };

  if (outcome.status === 'error') {
    input.onOutputWritten?.(await measureWrittenBytes());
    try {
      await removePrivateTree(input.outputPath);
    } catch {
      return { status: 'error', reason: 'cleanup-unavailable' };
    }
    return outcome;
  }

  let result: WeavonPdfPageResult;
  try {
    const info = await lstat(input.outputPath);
    if (!info.isFile() || info.size > input.maxOutputFileBytes) {
      input.onOutputWritten?.(info.isFile() ? Math.min(info.size, input.maxOutputFileBytes) : 0);
      result = { status: 'error', reason: 'resource-limited' };
    } else {
      const raw = await readFile(input.outputPath);
      input.onOutputWritten?.(Math.min(raw.byteLength, input.maxOutputFileBytes));
      if (raw.byteLength > input.maxOutputFileBytes) {
        result = { status: 'error', reason: 'resource-limited' };
      } else {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        result = { status: 'ok', text };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      input.onOutputWritten?.(0);
      result = { status: 'ok', text: '' };
    } else {
      input.onOutputWritten?.(await measureWrittenBytes());
      result = { status: 'error', reason: 'invalid-pdf' };
    }
  }
  try {
    await removePrivateTree(input.outputPath);
  } catch {
    return { status: 'error', reason: 'cleanup-unavailable' };
  }
  return result;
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
  diagnostics: ReadonlyArray<z.infer<typeof DiagnosticSchema>>,
  stderrBuffer: Buffer
): 'encrypted' | 'invalid-document' | 'resource-limited' | 'dependency-unavailable' {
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
  const stderrText = new TextDecoder('utf-8', { fatal: false }).decode(stderrBuffer);
  if (/memory allocation|out of memory|cannot allocate memory/iu.test(stderrText)) {
    return 'resource-limited';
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
    return (
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= ceiling &&
      (key !== 'memoryBytes' || value >= MIN_MEMORY_BYTES)
    );
  });
}
