import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import {
  compareCodeUnits,
  KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
  KnowledgeNotebookCommitMetadataSchema,
  KnowledgeSourceIdSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import {
  fileWorkerExecNotebookGit,
  fileWorkerFindNotebookIntroducingCommits,
} from '../storage/file-worker-client.js';
import type { NotebookProposalVersionRecord } from './knowledge-records.js';
import { NotebookError } from './notebook-error.js';
import { readNotebookInventory } from './notebook-inventory.js';
import { DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT, parseScopeKnowledgeSchema } from './okf.js';
import { assertSourcePointerEdit } from './source-pointer-codecs.js';

export { NotebookError, type NotebookLinkDiagnostic } from './notebook-error.js';

const PUBLISHED_REF = 'refs/heads/published';
const FILE_BYTES = 2 * 1024 * 1024;
const EDITING_BYTES = 32 * 1024 * 1024;
const GIT_OUTPUT_BYTES = EDITING_BYTES + 1024 * 1024;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/;
/** Single place controlling the Git object format of every new Knowledge notebook. */
export const NOTEBOOK_GIT_OBJECT_FORMAT = 'sha256' as const;
/** Single place controlling the Git ref format of every new Knowledge notebook. */
export const NOTEBOOK_GIT_REF_FORMAT: 'reftable' | 'files' = 'reftable';
/** Minimum Git version required for SHA-256 + reftable notebooks. */
export const MINIMUM_NOTEBOOK_GIT_VERSION = [2, 45] as const;
/** Canonical tree path of the Scope Schema inside every notebook commit. */
export const NOTEBOOK_SCHEMA_TREE_PATH = 'schema/scope-schema.yaml' as const;
/** Exact initial reserved navigation bytes used by fresh notebooks. */
export const DEFAULT_NOTEBOOK_INDEX = '---\nokf_version: "0.3"\n---\n# Notebook\n';

/** Parses a `git --version` output string into `[major, minor]`, or null when unreadable. */
export function parseNotebookGitVersion(output: string): readonly [number, number] | null {
  const match = /\bgit version (\d+)\.(\d+)/i.exec(output);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) ? [major, minor] : null;
}

/** Bounded wait for the single boot-time Git version check. */
const NOTEBOOK_GIT_VERSION_TIMEOUT_MS = 5_000;

/** Verifies that the installed Git meets the minimum version required for Knowledge notebooks. */
export function assertSupportedNotebookGitVersion(): readonly [number, number] {
  const [minMajor, minMinor] = MINIMUM_NOTEBOOK_GIT_VERSION;
  let output: string;
  try {
    output = execFileSync('git', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NOTEBOOK_GIT_VERSION_TIMEOUT_MS,
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    }).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const found =
      code === 'ENOENT'
        ? 'no git found'
        : code === 'ETIMEDOUT'
          ? 'git did not respond in time'
          : 'git could not be executed';
    throw new Error(
      `Git ${minMajor}.${minMinor} or newer is required for Knowledge notebooks, ${found}.`,
      { cause: error }
    );
  }
  const parsed = parseNotebookGitVersion(output);
  if (!parsed) {
    throw new Error(
      `Git ${minMajor}.${minMinor} or newer is required for Knowledge notebooks, found unreadable git version output.`
    );
  }
  const [major, minor] = parsed;
  if (major < minMajor || (major === minMajor && minor < minMinor)) {
    throw new Error(
      `Git ${minMajor}.${minMinor} or newer is required for Knowledge notebooks, found Git ${major}.${minor}.`
    );
  }
  return parsed;
}
/** The shared typed commit facts also supply the existing Audit owner's pre-publication projection. */
export const NotebookCommitMetadataSchema = KnowledgeNotebookCommitMetadataSchema;

/** Historical admission facts; the service adds the retained commit format marker. */
export type NotebookCommitMetadata = z.infer<typeof NotebookCommitMetadataSchema>;

/** Preserve historical message bytes and append only explicitly recorded E9 revision provenance. */
function serializeCommitMetadata(metadata: NotebookCommitMetadata, marked: boolean): string {
  return `${JSON.stringify({
    ...(marked ? { schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION } : {}),
    summary: metadata.summary,
    changeRequest: metadata.changeRequest,
    producer: metadata.producer,
    authority: metadata.authority,
    sourceReferences: metadata.sourceReferences,
    ...(metadata.externallyInfluenced === undefined
      ? {}
      : { externallyInfluenced: metadata.externallyInfluenced }),
  })}\n`;
}

/** One changed page in the raw log of Git: its new object and its path. */
const CHANGED_FILE = /:\d+ \d+ [a-f0-9]{64} ([a-f0-9]{64}) [A-Z]\d*\0pages\/([^\0]+)\0/g;
const RAW_HEADER_PATTERN = /^:[0-7]+ [0-7]+ [a-f0-9]{64} ([a-f0-9]{64}) ([A-Z])\d*$/u;
const MAX_RAW_TOKEN_BYTES = 64 * 1024;
const COMMIT_BATCH_CHUNK_SIZE = 512;

/**
 * Streams `git log --root --first-parent --raw -z` off-Main with constant memory and stops the
 * Git child as soon as every requested page path has its newest introducing commit verified
 * against its expected current blob OID.
 */
export async function findIntroducingCommitsStreaming(input: {
  readonly repositoryPath: string;
  readonly revision: string;
  readonly expectedBlobs: ReadonlyMap<string, string>;
  readonly signal?: AbortSignal | undefined;
}): Promise<ReadonlyMap<string, string>> {
  const { revision, expectedBlobs, signal } = input;
  signal?.throwIfAborted();
  if (!HEX_64_PATTERN.test(revision)) throw new NotebookError('recovery_required');
  if (expectedBlobs.size === 0) return new Map();
  const repositoryPath = resolve(input.repositoryPath);
  const root = lstatSync(repositoryPath, { throwIfNoEntry: false });
  if (!root || !root.isDirectory() || root.isSymbolicLink()) {
    throw new NotebookError('recovery_required');
  }
  const gitArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.fsync=all',
    '-c',
    'core.fsyncMethod=fsync',
    '-c',
    'core.logAllRefUpdates=false',
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
    '-c',
    'protocol.allow=never',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'core.attributesFile=/dev/null',
    `--git-dir=${repositoryPath}`,
    '--literal-pathspecs',
    'log',
    '--root',
    '--first-parent',
    '--no-renames',
    '--no-abbrev',
    '--raw',
    '-z',
    '--format=%x01%H%x02',
    revision,
    '--',
    'pages/',
  ];

  return new Promise<ReadonlyMap<string, string>>((resolveCommits, rejectCommits) => {
    const child = spawn('git', gitArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        LANG: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'OpenKit',
        GIT_AUTHOR_EMAIL: 'openkit',
        GIT_COMMITTER_NAME: 'OpenKit',
        GIT_COMMITTER_EMAIL: 'openkit',
      },
    });
    child.stderr.resume();
    const remaining = new Set(expectedBlobs.keys());
    const commitByPath = new Map<string, string>();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let currentCommit: string | null = null;
    let pendingNewOid: string | null = null;
    let stoppedEarly = false;
    let aborted = false;
    let failure: unknown = null;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = () => {
      try {
        child.stdout.destroy();
      } catch {
        // Ignore stream destruction error after early stop or abort.
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Child already exited.
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch {
              // Child already exited.
            }
          }, 2_000);
          killTimer.unref();
        }
      }
    };

    const failStream = (error: unknown) => {
      if (failure === null) failure = error;
      terminateChild();
    };

    const parseRawHeader = (header: string) => {
      const match = RAW_HEADER_PATTERN.exec(header);
      if (!match || !currentCommit) throw new NotebookError('recovery_required');
      pendingNewOid = match[1]!;
    };

    const processToken = (tokenBytes: Buffer) => {
      if (stoppedEarly || aborted || failure !== null) return;
      let token: string;
      try {
        token = decoder.decode(tokenBytes);
      } catch {
        throw new NotebookError('recovery_required');
      }
      if (pendingNewOid !== null) {
        const newOid = pendingNewOid;
        pendingNewOid = null;
        if (!token.startsWith('pages/')) return;
        const path = token.slice('pages/'.length);
        if (!remaining.has(path)) return;
        // The newest commit touching `pages/<path>` at or before `revision` must produce its
        // exact current blob identity (a deletion or mismatched blob means damaged history).
        if (!currentCommit || newOid !== expectedBlobs.get(path)) {
          throw new NotebookError('recovery_required');
        }
        commitByPath.set(path, currentCommit);
        remaining.delete(path);
        if (remaining.size === 0) {
          stoppedEarly = true;
          terminateChild();
        }
        return;
      }
      const trimmed = token.trim();
      if (trimmed.length === 0) return;
      if (trimmed.startsWith('\x01')) {
        const end = trimmed.indexOf('\x02');
        const commitId = end === 65 ? trimmed.slice(1, 65) : '';
        if (!HEX_64_PATTERN.test(commitId)) throw new NotebookError('recovery_required');
        currentCommit = commitId;
        const remainder = trimmed.slice(end + 1).trim();
        if (remainder.length > 0) parseRawHeader(remainder);
        return;
      }
      parseRawHeader(trimmed);
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (stoppedEarly || aborted || failure !== null) return;
      try {
        let offset = 0;
        let nul = chunk.indexOf(0, offset);
        if (nul !== -1 && carry.length > 0) {
          const combined = Buffer.concat([carry, chunk.subarray(0, nul)]);
          if (combined.length > MAX_RAW_TOKEN_BYTES) throw new NotebookError('recovery_required');
          carry = Buffer.alloc(0);
          processToken(combined);
          offset = nul + 1;
          nul = chunk.indexOf(0, offset);
        }
        while (nul !== -1 && !stoppedEarly && !aborted && failure === null) {
          const slice = chunk.subarray(offset, nul);
          if (slice.length > MAX_RAW_TOKEN_BYTES) throw new NotebookError('recovery_required');
          processToken(slice);
          offset = nul + 1;
          nul = chunk.indexOf(0, offset);
        }
        if (!stoppedEarly && !aborted && failure === null && offset < chunk.length) {
          const tail = chunk.subarray(offset);
          if (carry.length + tail.length > MAX_RAW_TOKEN_BYTES) {
            throw new NotebookError('recovery_required');
          }
          carry = carry.length === 0 ? Buffer.from(tail) : Buffer.concat([carry, tail]);
        }
      } catch (error) {
        failStream(error);
      }
    });

    child.stdout.on('error', (error) => {
      if (!stoppedEarly && !aborted)
        failStream(
          new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error })
        );
    });

    const finish = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      if (error !== null) rejectCommits(error);
      else resolveCommits(commitByPath);
    };

    child.once('error', () => {
      finish(
        aborted
          ? (signal?.reason ?? new DOMException('Aborted', 'AbortError'))
          : new NotebookError('recovery_required')
      );
    });

    child.once('close', (code, exitSignal) => {
      if (aborted) {
        finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (failure !== null) {
        finish(failure);
        return;
      }
      if (stoppedEarly) {
        finish(null);
        return;
      }
      if (code !== 0 || exitSignal !== null) {
        finish(new NotebookError('recovery_required'));
        return;
      }
      try {
        if (carry.length > 0) processToken(carry);
      } catch (error) {
        finish(error);
        return;
      }
      if (pendingNewOid !== null || remaining.size > 0) {
        finish(new NotebookError('recovery_required'));
        return;
      }
      finish(null);
    });
  });
}

/** One change of a page: the commit that made it, and its text from then on. Null means removed. */
export interface PageChange {
  readonly revision: string;
  readonly content: string | null;
}

/** The changes of some pages up to one revision, the newest first. */
export interface PageHistories {
  /** Each commit that changed a page, the newest first. */
  readonly revisions: readonly string[];
  readonly pages: ReadonlyMap<string, readonly PageChange[]>;
}

export interface InitialNotebookRevision {
  readonly files?: Readonly<Record<string, string>>;
  readonly sourcePointers?: Readonly<Record<string, string>>;
  readonly scopeSchemaText?: string;
  readonly metadata: NotebookCommitMetadata;
}

/** Immutable notebook bytes and historical admission facts read from one Git commit. */
export interface NotebookRevision {
  readonly revision: string;
  readonly parentRevision: string | null;
  /** Canonical curated Pages only; Source pointer blobs have a separate native reader. */
  readonly files: Readonly<Record<string, string>>;
  readonly metadata: NotebookCommitMetadata;
}

/** Checks bundle-relative Markdown paths before any Git input or filesystem projection. */
function validPath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= 243 &&
    !isAbsolute(path) &&
    !/[\\@]/.test(path) &&
    ![...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
    ) &&
    path.endsWith('.md') &&
    path
      .slice(0, -3)
      .split('/')
      .every((part) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(part) && part !== '.' && part !== '..') &&
    !path.slice(0, -3).endsWith('.md') &&
    !path.split('/').some((part) => part.toLowerCase() === '.git')
  );
}

/** Validates Page files or transient edit maps; schema and authority remain with the publisher caller. */
export function validateNotebookFiles(
  files: Readonly<Record<string, string>>,
  editing = false
): void {
  let total = 0;
  const folded = new Set<string>();
  for (const [path, text] of Object.entries(files)) {
    if (
      !(
        validPath(path) ||
        (editing &&
          path.startsWith('@sources/') &&
          path.endsWith('.md') &&
          KnowledgeSourceIdSchema.safeParse(path.slice('@sources/'.length, -3)).success)
      ) ||
      typeof text !== 'string' ||
      Buffer.from(text).toString('utf8') !== text ||
      (editing && Buffer.byteLength(text) > FILE_BYTES)
    )
      throw new NotebookError('invalid_request');
    const normalized = path.toLowerCase();
    if (folded.has(normalized)) throw new NotebookError('invalid_request');
    folded.add(normalized);
    total += Buffer.byteLength(text);
  }
  if ((editing && total > EDITING_BYTES) || (!editing && !Object.hasOwn(files, 'index.md')))
    throw new NotebookError('invalid_request');
}

/** Private immutable tree/body result shared by both scheduling paths. */
interface NotebookInspection {
  readonly record: Omit<NotebookRevision, 'files'> & {
    readonly entries: Readonly<Record<string, string>>;
    readonly schemaObject: string;
  };
  readonly tree: string;
  readonly blobs: readonly string[];
}

/** One fixed Git plumbing command shared by synchronous and asynchronous publication. */
interface NotebookGitCommand {
  readonly args: readonly string[];
  readonly input?: string;
  readonly author?: string;
}

/**
 * Refuses a stored Proposal version when the commit that it names was made for something else. The
 * commit says which Proposal it belongs to, which request made it and who wrote it, and each writer
 * stores the same facts with the version. Every reader of a version asks this, so a version that
 * cannot be opened is not offered for a decision either.
 */
export function assertProposalVersionCommit(
  commit: { readonly parentRevision: string | null; readonly metadata: NotebookCommitMetadata },
  version: NotebookProposalVersionRecord
): void {
  const { authority, changeRequest, producer } = commit.metadata;
  if (
    commit.parentRevision !== version.baseRevision ||
    authority.kind !== 'proposal' ||
    authority.proposalId !== version.proposalId ||
    changeRequest.requestId !== version.requestId ||
    !isDeepStrictEqual(producer, version.actor)
  )
    throw new NotebookError('recovery_required');
}

/** One bare Git content authority; it owns no live authorization, command receipts or editing lifecycle. */
export class KnowledgeNotebook {
  private readonly repositoryPath: string;
  private readonly selectedRevision: string | undefined;
  /** Full verified reads belong to one publication only; no shared revision or authority cache. */
  private preparedReads?: {
    readonly device: number;
    readonly inode: number;
    readonly revisions: Map<
      string,
      {
        readonly tree: string;
        readonly record: ReturnType<KnowledgeNotebook['inspectRevision']>;
      }
    >;
    readonly blobs: Map<string, string>;
  };
  private rootVerifiedAsync = false;

  constructor(input: {
    readonly repositoryPath: string;
    /** Exact SQL-selected Workspace head; User and Server owners keep their Git ref selection. */
    readonly selectedRevision?: string;
  }) {
    this.repositoryPath = resolve(input.repositoryPath);
    this.selectedRevision = input.selectedRevision;
  }

  /** The bare repository that this notebook reads. */
  get path(): string {
    return this.repositoryPath;
  }

  /** Builds fixed plumbing policy with ambient Git configuration, hooks, network and callbacks disabled. */
  private gitInvocation(args: readonly string[], input?: string, author = 'OpenKit') {
    try {
      // The repository itself is canonical storage; Git may not follow a substituted root.
      const root = lstatSync(this.repositoryPath, { throwIfNoEntry: false });
      if (root && (!root.isDirectory() || root.isSymbolicLink()))
        throw new NotebookError('recovery_required');
      return {
        args: [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.fsync=all',
          '-c',
          'core.fsyncMethod=fsync',
          '-c',
          'core.logAllRefUpdates=false',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          '-c',
          'protocol.allow=never',
          '-c',
          'commit.gpgSign=false',
          '-c',
          'core.attributesFile=/dev/null',
          `--git-dir=${this.repositoryPath}`,
          ...args,
        ],
        options: {
          encoding: 'buffer' as const,
          input: input === undefined ? undefined : Buffer.from(input),
          maxBuffer: GIT_OUTPUT_BYTES,
          stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH,
            LANG: 'C',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            GIT_NO_REPLACE_OBJECTS: '1',
            GIT_AUTHOR_NAME: author,
            GIT_AUTHOR_EMAIL: 'openkit',
            GIT_COMMITTER_NAME: 'OpenKit',
            GIT_COMMITTER_EMAIL: 'openkit',
          },
        },
      };
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  /** Runs synchronous publication plumbing with the shared fixed policy. */
  private gitBytes(
    args: readonly string[],
    input?: string,
    author = 'OpenKit',
    maxBuffer = GIT_OUTPUT_BYTES
  ): Buffer {
    try {
      const command = this.gitInvocation(args, input, author);
      return execFileSync('git', command.args, { ...command.options, maxBuffer });
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  /** Reads fixed plumbing off the event loop with the original output and error bounds. */
  private async gitBytesAsync(
    args: readonly string[],
    input?: string,
    author = 'OpenKit',
    maxBuffer = GIT_OUTPUT_BYTES,
    signal?: AbortSignal
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    if (isMainThread) {
      const subcommand = args[0];
      const mutating =
        subcommand === 'init' ||
        subcommand === 'mktree' ||
        subcommand === 'commit-tree' ||
        subcommand === 'update-ref' ||
        (subcommand === 'hash-object' && args.includes('-w'));
      try {
        return await fileWorkerExecNotebookGit(
          {
            repositoryPath: this.repositoryPath,
            args,
            input,
            author,
            maxBuffer,
            mutating,
          },
          mutating ? undefined : signal
        );
      } catch {
        if (!mutating) signal?.throwIfAborted();
        throw new NotebookError('recovery_required');
      }
    }
    try {
      const command = this.gitInvocation(args, input, author);
      return await new Promise<Buffer>((resolve, reject) => {
        const child = execFile(
          'git',
          command.args,
          { ...command.options, maxBuffer, ...(signal ? { signal } : {}) },
          (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout);
          }
        );
        child.stdin?.on('error', reject);
        child.stdin?.end(command.options.input);
      });
    } catch {
      signal?.throwIfAborted();
      throw new NotebookError('recovery_required');
    }
  }

  /** Decodes asynchronous text with the original strict UTF-8 boundary. */
  private async gitAsync(
    args: readonly string[],
    input?: string,
    author = 'OpenKit',
    signal?: AbortSignal
  ): Promise<string> {
    try {
      const bytes = await this.gitBytesAsync(args, input, author, GIT_OUTPUT_BYTES, signal);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      signal?.throwIfAborted();
      throw new NotebookError('recovery_required');
    }
  }

  /** Decodes textual plumbing output strictly; raw Git tree bytes stay inside the content owner. */
  private git(args: readonly string[], input?: string, author = 'OpenKit'): string {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(this.gitBytes(args, input, author));
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  /** Verifies an original Source blob before applying its captured-field edit constraints. */
  private readBlob(object: string): string {
    this.assertPreparedRoot();
    const prepared = this.preparedReads?.blobs.get(object);
    if (prepared !== undefined) return prepared;
    return this.decodeBlob(object, this.readObjectsBatch([{ id: object, type: 'blob' }])[0]!);
  }

  /** Reads exactly the requested identities in one child, with the original per-object byte bound. */
  private readObjectsBatch(
    objects: readonly { readonly id: string; readonly type: 'commit' | 'blob' }[]
  ): Buffer[] {
    if (objects.some(({ id }) => !HEX_64_PATTERN.test(id)))
      throw new NotebookError('recovery_required');
    // A batch must not turn the old per-object bound into a smaller whole-notebook limit.
    // The extra 128 bytes cover each strict header and its terminating newline.
    const bytes = this.gitBytes(
      ['cat-file', '--batch'],
      objects.map(({ id }) => `${id}\n`).join(''),
      'OpenKit',
      objects.length * (GIT_OUTPUT_BYTES + 128)
    );
    return this.decodeObjectsBatch(objects, bytes);
  }

  /** Checks every frame and exact response count before either reader can return a blob. */
  private decodeObjectsBatch(
    objects: readonly { readonly id: string; readonly type: 'commit' | 'blob' }[],
    bytes: Buffer
  ): Buffer[] {
    let offset = 0;
    const result: Buffer[] = [];
    for (const object of objects) {
      const lineEnd = bytes.indexOf(10, offset);
      if (lineEnd < offset || lineEnd - offset > 127) throw new NotebookError('recovery_required');
      const header = /^([a-f0-9]{64}) (commit|blob) (0|[1-9][0-9]*)$/.exec(
        bytes.toString('latin1', offset, lineEnd)
      );
      const size = header ? Number(header[3]) : NaN;
      if (
        header?.[1] !== object.id ||
        header[2] !== object.type ||
        !Number.isSafeInteger(size) ||
        size > GIT_OUTPUT_BYTES
      )
        throw new NotebookError('recovery_required');
      const start = lineEnd + 1;
      const end = start + size;
      if (end >= bytes.length || bytes[end] !== 10) throw new NotebookError('recovery_required');
      result.push(bytes.subarray(start, end));
      offset = end + 1;
    }
    if (offset !== bytes.length) throw new NotebookError('recovery_required');
    return result;
  }

  /** Shares exact Git blob identity and strict content decoding across both read paths. */
  private decodeBlob(object: string, bytes: Buffer): string {
    const observed = createHash('sha256')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex');
    if (observed !== object) throw new NotebookError('recovery_required');
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  /** Establishes a fresh notebook once; a partial or initialized repository is never replaced. */
  initialize(input: {
    readonly files?: Readonly<Record<string, string>>;
    readonly sourcePointers?: Readonly<Record<string, string>>;
    readonly scopeSchemaText?: string;
    readonly metadata: NotebookCommitMetadata;
    readonly beforePublish?: (candidateRevision: string) => void;
  }): string {
    const revision = this.prepareInitialRevision(input);
    // Native fresh-scope admission retains its Audit evidence after the exact commit exists and before its ref does.
    input.beforePublish?.(revision);
    this.publishInitialRevision(revision);
    return revision;
  }

  /** Creates a fresh repository and its exact initial commit without publishing a current ref. */
  prepareInitialRevision(input: InitialNotebookRevision, mode: 'async'): Promise<string>;
  prepareInitialRevision(input: InitialNotebookRevision): string;
  prepareInitialRevision(input: InitialNotebookRevision, mode?: 'async'): string | Promise<string> {
    const metadata = NotebookCommitMetadataSchema.safeParse(input.metadata);
    const files = { 'index.md': DEFAULT_NOTEBOOK_INDEX, ...input.files };
    const scopeSchemaText = input.scopeSchemaText ?? DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT;
    if (!metadata.success) throw new NotebookError('invalid_request');
    if (
      typeof scopeSchemaText !== 'string' ||
      Buffer.byteLength(scopeSchemaText) > FILE_BYTES ||
      Buffer.from(scopeSchemaText).toString('utf8') !== scopeSchemaText
    )
      throw new NotebookError('invalid_request');
    validateNotebookFiles(files);
    if (mode === 'async') {
      return (async () => {
        if (!(await this.isUnfinishedStart())) throw new NotebookError('recovery_required');
        // The repository gets its name when its commit is complete, so a stop leaves no part of one.
        const path = `${this.repositoryPath}.new`;
        const building = new KnowledgeNotebook({ repositoryPath: path });
        await mkdir(dirname(this.repositoryPath), { recursive: true });
        await rm(path, { recursive: true, force: true });
        const revision = await building.finishPlumbingAsync(
          building.initialRevisionSteps(files, input.sourcePointers, scopeSchemaText, metadata.data)
        );
        await rm(this.repositoryPath, { recursive: true, force: true });
        await rename(path, this.repositoryPath);
        return revision;
      })();
    }
    if (lstatSync(this.repositoryPath, { throwIfNoEntry: false }))
      throw new NotebookError('recovery_required');
    mkdirSync(dirname(this.repositoryPath), { recursive: true });
    const steps = this.initialRevisionSteps(
      files,
      input.sourcePointers,
      scopeSchemaText,
      metadata.data
    );
    return this.finishPlumbing(steps);
  }

  /**
   * Whether a start of this notebook stopped before the database named its first revision, or never
   * began. Then nothing refers to what is here. Ask only when the database has no head.
   *
   * @returns False when a branch, a Proposal or a second commit shows that the notebook was in use.
   */
  async isUnfinishedStart(): Promise<boolean> {
    if (!(await lstat(this.repositoryPath).catch(() => null))) return true;
    const refs = await this.gitAsync(['for-each-ref', '--format=%(refname)']);
    const objects = await this.gitAsync([
      'cat-file',
      '--batch-all-objects',
      '--batch-check=%(objecttype)',
    ]);
    return refs === '' && objects.split('\n').filter((type) => type === 'commit').length <= 1;
  }

  private *initialRevisionSteps(
    files: Readonly<Record<string, string>>,
    sourcePointers: InitialNotebookRevision['sourcePointers'],
    scopeSchemaText: string,
    metadata: NotebookCommitMetadata
  ): Generator<NotebookGitCommand, string, string> {
    yield {
      args: [
        'init',
        '--bare',
        `--object-format=${NOTEBOOK_GIT_OBJECT_FORMAT}`,
        `--ref-format=${NOTEBOOK_GIT_REF_FORMAT}`,
        '--initial-branch=published',
        this.repositoryPath,
      ],
    };
    const entries: Record<string, string> = Object.create(null);
    for (const [path, content] of Object.entries(files))
      entries[path] = (yield { args: ['hash-object', '-w', '--stdin'], input: content }).trim();
    const sources: Record<string, string> = Object.create(null);
    for (const [id, content] of Object.entries(sourcePointers ?? {})) {
      KnowledgeSourceIdSchema.parse(id);
      sources[id] = (yield { args: ['hash-object', '-w', '--stdin'], input: content }).trim();
    }
    const schemaObject = (yield {
      args: ['hash-object', '-w', '--stdin'],
      input: scopeSchemaText,
    }).trim();
    return yield* this.createCommitSteps(entries, metadata, null, sources, schemaObject);
  }

  /** Publishes one validated parentless initial revision into a still-fresh repository. */
  publishInitialRevision(revision: string): void {
    if (this.inspectRevision(revision).parentRevision !== null)
      throw new NotebookError('invalid_request');
    this.git(['update-ref', PUBLISHED_REF, revision, '0'.repeat(revision.length)]);
  }

  /** Pins the complete current revision; missing or invalid initialized content fails closed. */
  publishedRevision(): string {
    return this.inspectPublishedRevision().revision;
  }

  /** Shares the validated current record within one operation, never across public calls. */
  private inspectPublishedRevision() {
    const revision =
      this.selectedRevision ??
      this.git(['rev-parse', '--verify', `${PUBLISHED_REF}^{commit}`]).trim();
    return this.inspectRevision(revision);
  }

  /** Pins strict metadata and immutable tree identities without loading omitted page bodies. */
  inspectRevision(revision: string): NotebookInspection['record'] {
    return this.inspectRevisionTree(revision).record;
  }

  /** Keeps one strict immutable tree within this operation; Source decoding stays at its original boundary. */
  private inspectRevisionTree(
    revision: string,
    select?: (
      entries: Readonly<Record<string, string>>,
      tree: string,
      schemaObject: string
    ) => {
      readonly objects: readonly string[];
      readonly missing?: boolean;
    }
  ): NotebookInspection {
    if (!HEX_64_PATTERN.test(revision)) throw new NotebookError('recovery_required');
    this.assertPreparedRoot();
    const prepared = this.preparedReads?.revisions.get(revision);
    const cachedSelection = prepared
      ? (select?.(prepared.record.entries, prepared.tree, prepared.record.schemaObject) ?? {
          objects: [],
        })
      : undefined;
    if (
      prepared &&
      cachedSelection?.objects.every((object) => this.preparedReads!.blobs.has(object))
    ) {
      const selected = cachedSelection;
      const blobs = selected.objects.map((object) => {
        const body = this.preparedReads!.blobs.get(object);
        if (body === undefined) throw new NotebookError('recovery_required');
        return body;
      });
      if (selected.missing) throw new NotebookError('invalid_request');
      return {
        record: {
          ...prepared.record,
          metadata: structuredClone(prepared.record.metadata),
          entries: Object.assign(Object.create(null), prepared.record.entries),
        },
        tree: prepared.tree,
        blobs,
      };
    }
    const tree = this.git(['ls-tree', '-r', '-z', '--full-tree', revision]);
    const { entries, schemaObject } = this.decodeTree(tree);
    const selected = select?.(entries, tree, schemaObject) ?? { objects: [] };
    const [commit, ...objects] = this.readObjectsBatch([
      { id: revision, type: 'commit' },
      ...selected.objects.map((id) => ({ id, type: 'blob' as const })),
    ]);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(commit);
    } catch {
      throw new NotebookError('recovery_required');
    }
    const record = this.decodeCommit(revision, text);
    const blobs = objects.map((bytes, index) => this.decodeBlob(selected.objects[index]!, bytes));
    if (selected.missing) throw new NotebookError('invalid_request');
    const inspectedRecord = {
      revision,
      parentRevision: record.parentRevision,
      entries,
      schemaObject,
      metadata: record.metadata,
    };
    // A prepared reader is request-local immutable storage: retain exact objects it has
    // already verified so overlapping authority checks do not spawn the same Git reads.
    if (this.preparedReads) {
      this.assertPreparedRoot();
      this.preparedReads.revisions.set(revision, { tree, record: inspectedRecord });
      selected.objects.forEach((object, index) => {
        this.preparedReads!.blobs.set(object, blobs[index]!);
      });
    }
    return { record: inspectedRecord, tree, blobs };
  }

  /** Stops at the same first absent path as the sequential reader; omitted objects are never loaded. */
  private selectObjects(entries: Readonly<Record<string, string>>, paths: readonly string[]) {
    const objects: string[] = [];
    for (const path of paths) {
      if (!entries[path]) return { objects, missing: true };
      objects.push(entries[path]!);
    }
    return { objects };
  }

  /** Decodes the same canonical service commit metadata for both read paths. */
  private decodeCommit(revision: string, commit: string): Omit<NotebookRevision, 'files'> {
    const boundary = commit.indexOf('\n\n');
    const headers = commit.slice(0, boundary).split('\n');
    const parents = headers.filter((header) => header.startsWith('parent '));
    const metadata = this.decodeMessage(commit.slice(boundary + 2));
    if (
      boundary < 0 ||
      parents.length > 1 ||
      !headers.some((header) => header.startsWith('author '))
    )
      throw new NotebookError('recovery_required');
    return { revision, parentRevision: parents[0]?.slice('parent '.length) ?? null, metadata };
  }

  /** Decodes what the service wrote as the message of a commit. */
  private decodeMessage(message: string): NotebookCommitMetadata {
    try {
      const parsed: unknown = JSON.parse(message);
      const metadata = NotebookCommitMetadataSchema.parse(parsed);
      // Historical absence keeps its original canonical bytes; explicit markers remain closed.
      const marked =
        typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'schemaVersion');
      // Service serialization also rejects duplicate keys and trailing JSON fragments.
      if (message !== serializeCommitMetadata(metadata, marked))
        throw new Error('Invalid metadata.');
      return metadata;
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  /** Validates Page, Source and Scope Schema tree entries and requires index.md and schema/scope-schema.yaml. */
  private decodeTree(tree: string): {
    readonly entries: Readonly<Record<string, string>>;
    readonly schemaObject: string;
  } {
    const entries: Record<string, string> = Object.create(null);
    let schemaObject: string | null = null;
    for (const row of tree.split('\0')) {
      if (!row) continue;
      const schemaMatch = /^100644 blob ([a-f0-9]{64})\tschema\/scope-schema\.yaml$/.exec(row);
      if (schemaMatch) {
        if (schemaObject !== null) throw new NotebookError('recovery_required');
        schemaObject = schemaMatch[1]!;
        continue;
      }
      const match = /^100644 blob ([a-f0-9]{64})\t(pages|sources)\/(.+)$/.exec(row);
      if (!match || !validPath(match[3]!)) throw new NotebookError('recovery_required');
      if (match[2] === 'sources') {
        if (!KnowledgeSourceIdSchema.safeParse(match[3]!.slice(0, -3)).success)
          throw new NotebookError('recovery_required');
      } else entries[match[3]!] = match[1]!;
    }
    if (!Object.hasOwn(entries, 'index.md') || schemaObject === null)
      throw new NotebookError('recovery_required');
    return { entries, schemaObject };
  }

  /** Reads the Scope Schema retained inside one immutable Git commit. */
  readScopeSchema(revision: string): string {
    const { blobs } = this.inspectRevisionTree(revision, (_entries, _tree, schemaObject) => ({
      objects: [schemaObject],
    }));
    return blobs[0]!;
  }

  /** Reads the Scope Schema retained inside one immutable Git commit asynchronously. */
  async readScopeSchemaAsync(revision: string): Promise<string> {
    const { blobs } = await this.inspectRevisionTreeAsync(
      revision,
      (_entries, _tree, schemaObject) => ({ objects: [schemaObject] })
    );
    return blobs[0]!;
  }

  /** Reads selected exact immutable page bytes; no omitted page enters the editing workspace. */
  readRevision(revision: string, paths?: readonly string[]): NotebookRevision {
    let selected: readonly string[] = [];
    const {
      record: { entries: _entries, ...record },
      blobs,
    } = this.inspectRevisionTree(revision, (entries) => {
      selected = paths ?? Object.keys(entries);
      return this.selectObjects(entries, selected);
    });
    const files: Record<string, string> = Object.create(null);
    selected.forEach((path, index) => {
      files[path] = blobs[index]!;
    });
    return { ...record, files };
  }

  /** Reads only native Source pointer blobs from the same immutable Git tree as the pages. */
  readSourcePointers(revision: string): Readonly<Record<string, string>> {
    let selected: string[] = [];
    const { blobs } = this.inspectRevisionTree(revision, (_entries, tree) => {
      const sources = this.sourceObjects(revision, tree);
      selected = Object.keys(sources);
      return { objects: Object.values(sources) };
    });
    return Object.fromEntries(selected.map((id, index) => [id, blobs[index]!]));
  }

  /** Worker entry for one complete Workspace inventory. The result carries no live authority. */
  static async loadInventory(repositoryPath: string, revision: string) {
    const notebook = new KnowledgeNotebook({ repositoryPath, selectedRevision: revision });
    const prepared = await notebook.withPreparedReadsAsync([revision]);
    return prepared.preparedReads!;
  }

  /** Starts one operation-local immutable preparation, independent of any live authority decision. */
  async withPreparedReadsAsync(
    revisions: readonly string[],
    input: { readonly paths?: readonly string[]; readonly sources?: boolean } | 'inventory' = {},
    signal?: AbortSignal
  ): Promise<KnowledgeNotebook> {
    signal?.throwIfAborted();
    const prepared = new KnowledgeNotebook({
      repositoryPath: this.repositoryPath,
      ...(this.selectedRevision ? { selectedRevision: this.selectedRevision } : {}),
    });
    let root: Awaited<ReturnType<typeof lstat>>;
    try {
      root = await lstat(this.repositoryPath);
    } catch {
      throw new NotebookError('recovery_required');
    }
    if (!root.isDirectory() || root.isSymbolicLink()) throw new NotebookError('recovery_required');
    if (input === 'inventory') {
      const [revision] = revisions;
      if (!revision || revision !== this.selectedRevision || revisions.length !== 1)
        throw new NotebookError('recovery_required');
      const inventory = await readNotebookInventory(this.repositoryPath, revision);
      if (
        inventory.device !== root.dev ||
        inventory.inode !== root.ino ||
        !inventory.revisions.has(revision)
      )
        throw new NotebookError('recovery_required');
      prepared.preparedReads = inventory;
      await prepared.assertPreparedRootAsync();
      return prepared;
    }
    prepared.preparedReads = {
      device: root.dev,
      inode: root.ino,
      revisions: new Map(),
      blobs: new Map(),
    };
    for (const revision of revisions) await prepared.preloadRevisionAsync(revision, input, signal);
    return prepared;
  }

  /** Verifies another complete exact revision in the same publication, never across calls. */
  async preloadRevisionAsync(
    revision: string,
    input: { readonly paths?: readonly string[]; readonly sources?: boolean } = {},
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const sources = input.sources ?? true;
    if (!this.preparedReads) throw new NotebookError('recovery_required');
    const select = (pages: Readonly<Record<string, string>>, tree: string) => {
      const all = {
        ...pages,
        ...Object.fromEntries(
          Object.entries(this.sourceObjects(revision, tree)).map(([id, object]) => [
            `@sources/${id}.md`,
            object,
          ])
        ),
      };
      const selection = this.selectObjects(all, input.paths ?? Object.keys(pages));
      return {
        ...selection,
        objects: [
          ...selection.objects,
          ...(sources ? Object.values(this.sourceObjects(revision, tree)) : []),
        ],
      };
    };
    const prior = this.preparedReads.revisions.get(revision);
    if (prior) {
      const requested = select(prior.record.entries, prior.tree);
      if (
        !requested.missing &&
        requested.objects.every((object) => this.preparedReads!.blobs.has(object))
      ) {
        this.assertPreparedRoot();
        return;
      }
    }
    const inspected = await this.inspectRevisionTreeAsync(revision, select, true, signal);
    this.assertPreparedRoot();
    const objects = select(inspected.record.entries, inspected.tree).objects;
    objects.forEach((object, index) => {
      this.preparedReads!.blobs.set(object, inspected.blobs[index]!);
    });
    this.preparedReads.revisions.set(revision, {
      tree: inspected.tree,
      record: inspected.record,
    });
  }

  /** The same pathname must still denote the physical root that supplied prepared immutable bytes. */
  private assertPreparedRoot(): void {
    if (!this.preparedReads || this.rootVerifiedAsync) return;
    try {
      const root = lstatSync(this.repositoryPath);
      this.assertPreparedRootStat(root);
    } catch {
      throw new NotebookError('recovery_required');
    }
  }

  private assertPreparedRootStat(root: {
    readonly dev: number;
    readonly ino: number;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }): void {
    if (
      !this.preparedReads ||
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      root.dev !== this.preparedReads.device ||
      root.ino !== this.preparedReads.inode
    ) {
      throw new NotebookError('recovery_required');
    }
  }

  /** Asynchronously verifies the prepared repository root without synchronous stat on Main (MT-04). */
  async assertPreparedRootAsync(): Promise<void> {
    if (!this.preparedReads) return;
    try {
      const root = await lstat(this.repositoryPath);
      this.assertPreparedRootStat(root);
    } catch (error) {
      if (error instanceof NotebookError) throw error;
      throw new NotebookError('recovery_required', undefined, undefined, undefined, {
        cause: error,
      });
    }
  }

  /** Pins current validated metadata without blocking on Git subprocesses. */
  async publishedRevisionAsync(): Promise<string> {
    const revision =
      this.selectedRevision ??
      (await this.gitAsync(['rev-parse', '--verify', `${PUBLISHED_REF}^{commit}`])).trim();
    await this.inspectRevisionAsync(revision);
    return revision;
  }

  /** Pins strict metadata and tree identities through the same batch framing and pure decoders. */
  async inspectRevisionAsync(
    revision: string,
    signal?: AbortSignal
  ): Promise<NotebookInspection['record']> {
    return (await this.inspectRevisionTreeAsync(revision, undefined, false, signal)).record;
  }

  /** Exactly one tree and one selected-object batch, with released per-blob decoding work. */
  private async inspectRevisionTreeAsync(
    revision: string,
    select?: Parameters<KnowledgeNotebook['inspectRevisionTree']>[1],
    fresh = false,
    signal?: AbortSignal
  ): Promise<NotebookInspection> {
    signal?.throwIfAborted();
    if (!HEX_64_PATTERN.test(revision)) throw new NotebookError('recovery_required');
    this.assertPreparedRoot();
    const cached = this.preparedReads?.revisions.get(revision);
    const chosen = cached
      ? (select?.(cached.record.entries, cached.tree, cached.record.schemaObject) ?? {
          objects: [],
        })
      : undefined;
    if (
      !fresh &&
      cached &&
      chosen?.objects.every((object) => this.preparedReads!.blobs.has(object))
    )
      return this.inspectRevisionTree(revision, select);
    const tree = await this.gitAsync(
      ['ls-tree', '-r', '-z', '--full-tree', revision],
      undefined,
      'OpenKit',
      signal
    );
    const { entries, schemaObject } = this.decodeTree(tree);
    const selected = select?.(entries, tree, schemaObject) ?? { objects: [] };
    const objects = [
      { id: revision, type: 'commit' as const },
      ...selected.objects.map((id) => ({ id, type: 'blob' as const })),
    ];
    if (objects.some(({ id }) => !HEX_64_PATTERN.test(id)))
      throw new NotebookError('recovery_required');
    const bytes = await this.gitBytesAsync(
      ['cat-file', '--batch'],
      objects.map(({ id }) => `${id}\n`).join(''),
      'OpenKit',
      objects.length * (GIT_OUTPUT_BYTES + 128),
      signal
    );
    const [commit, ...bodies] = this.decodeObjectsBatch(objects, bytes);
    let record: Omit<NotebookRevision, 'files'>;
    try {
      record = this.decodeCommit(
        revision,
        new TextDecoder('utf-8', { fatal: true }).decode(commit)
      );
    } catch (cause) {
      throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
    }
    const blobs: string[] = [];
    for (let index = 0; index < bodies.length; index++) {
      blobs.push(this.decodeBlob(selected.objects[index]!, bodies[index]!));
      if (index % 16 === 15) {
        await yieldToMain();
        signal?.throwIfAborted();
      }
    }
    if (selected.missing) throw new NotebookError('invalid_request');
    this.assertPreparedRoot();
    const inspectedRecord = { ...record, entries, schemaObject };
    if (this.preparedReads) {
      this.preparedReads.revisions.set(revision, { tree, record: inspectedRecord });
      selected.objects.forEach((object, index) => {
        this.preparedReads!.blobs.set(object, blobs[index]!);
      });
    }
    return { record: inspectedRecord, tree, blobs };
  }

  /** Loads the original selected Page/Source set in a single asynchronous object batch. */
  async readRevisionWithSourcesAsync(
    revision: string,
    input: { readonly pageIds?: readonly string[]; readonly sources: boolean }
  ): Promise<
    NotebookInspection['record'] & {
      readonly files: Readonly<Record<string, string>>;
      readonly sources: Readonly<Record<string, string>> | undefined;
    }
  > {
    let paths: string[] = [];
    let sources: Readonly<Record<string, string>> = {};
    const inspected = await this.inspectRevisionTreeAsync(revision, (entries, tree) => {
      paths = input.pageIds
        ? input.pageIds.map((id) => `${id}.md`).filter((path) => Object.hasOwn(entries, path))
        : Object.keys(entries).filter((path) => !['index.md', 'log.md'].includes(basename(path)));
      sources = input.sources ? this.sourceObjects(revision, tree) : {};
      return { objects: [...paths.map((path) => entries[path]!), ...Object.values(sources)] };
    });
    return {
      ...inspected.record,
      files: Object.assign(
        Object.create(null),
        Object.fromEntries(paths.map((path, index) => [path, inspected.blobs[index]!]))
      ),
      sources: input.sources
        ? Object.assign(
            Object.create(null),
            Object.fromEntries(
              Object.keys(sources).map((id, index) => [id, inspected.blobs[paths.length + index]!])
            )
          )
        : undefined,
    };
  }

  /** Reads the same exact selected Page prefix and absent-path refusal as the synchronous reader. */
  async readRevisionAsync(revision: string, paths?: readonly string[]): Promise<NotebookRevision> {
    let selected: readonly string[] = [];
    const {
      record: { entries: _entries, ...record },
      blobs,
    } = await this.inspectRevisionTreeAsync(revision, (entries) => {
      selected = paths ?? Object.keys(entries);
      return this.selectObjects(entries, selected);
    });
    return {
      ...record,
      files: Object.assign(
        Object.create(null),
        Object.fromEntries(selected.map((path, index) => [path, blobs[index]!]))
      ),
    };
  }

  /** Reads only native Source pointers through the same strict immutable tree. */
  async readSourcePointersAsync(
    revision: string,
    ids?: readonly string[]
  ): Promise<Readonly<Record<string, string>>> {
    let sources: Readonly<Record<string, string>> = {};
    const { blobs } = await this.inspectRevisionTreeAsync(revision, (_entries, tree) => {
      const available = this.sourceObjects(revision, tree);
      sources = ids
        ? Object.fromEntries(ids.filter((id) => available[id]).map((id) => [id, available[id]!]))
        : available;
      return { objects: Object.values(sources) };
    });
    return Object.fromEntries(Object.keys(sources).map((id, index) => [id, blobs[index]!]));
  }

  /** Source additions since the last settlement, oldest first. A restore may replace that history. */
  async addedSources(from: string | undefined, head: string): Promise<string[] | null> {
    if (!from) return null;
    if (from === head) return [];
    try {
      await this.gitAsync(['merge-base', '--is-ancestor', from, head]);
    } catch {
      return null;
    }
    const files = await this.gitAsync([
      'log',
      '--reverse',
      '--diff-filter=A',
      '--name-only',
      '--pretty=format:',
      `${from}..${head}`,
      '--',
      'sources',
    ]);
    return [...files.matchAll(/^sources\/(ks_[\w-]+)\.md$/gmu)].map((match) => match[1]!);
  }

  /** Checks history's published ancestry without masking repository damage as invalid_request. */
  async assertPublishedAncestryAsync(revision: string): Promise<void> {
    if (!HEX_64_PATTERN.test(revision)) throw new NotebookError('invalid_request');
    const published = await this.publishedRevisionAsync();
    if (revision === published) return;
    // `git rev-list` walks only the published chain and exits 0 unless the repository itself is
    // damaged (which stays `recovery_required`); any absent 64-hex id is a caller mistake.
    const ancestors = (await this.gitAsync(['rev-list', '--first-parent', published]))
      .split(/\r?\n/u)
      .filter(Boolean);
    if (!ancestors.includes(revision)) throw new NotebookError('invalid_request');
    await this.inspectRevisionAsync(revision);
  }

  /**
   * Finds the newest published revision at or before `headRevision` that contained `path` and
   * returns that revision with the page's exact bytes, or null if the page never existed.
   */
  async findLatestPageRevisionInHistoryAsync(
    headRevision: string,
    path: string
  ): Promise<{ readonly revision: string; readonly content: string } | null> {
    if (!HEX_64_PATTERN.test(headRevision)) throw new NotebookError('recovery_required');
    validateNotebookFiles({ [path]: '' }, true);
    await this.inspectRevisionAsync(headRevision);
    const out = await this.gitAsync(['rev-list', headRevision, '--', `pages/${path}`]);
    for (const candidate of out.split(/\r?\n/u).filter(Boolean)) {
      if (!HEX_64_PATTERN.test(candidate)) throw new NotebookError('recovery_required');
      const inspected = await this.inspectRevisionAsync(candidate);
      if (Object.hasOwn(inspected.entries, path)) {
        const read = await this.readRevisionAsync(candidate, [path]);
        const content = read.files[path];
        if (content !== undefined) return { revision: candidate, content };
      }
    }
    return null;
  }

  /**
   * Synchronously walks the entire history reachable from `headRevision` in ONE Git process and
   * returns the newest `(lastRevision, blobOid)` for every non-navigation page that ever existed.
   */
  listAllHistoricalPageRefsSync(
    headRevision: string
  ): ReadonlyMap<string, { readonly lastRevision: string; readonly blobOid: string }> {
    if (!HEX_64_PATTERN.test(headRevision)) throw new NotebookError('recovery_required');
    this.assertPreparedRoot();
    const out = this.git([
      'log',
      '--root',
      '--format=COMMIT:%H',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '-z',
      headRevision,
      '--',
      'pages/',
    ]);
    const tokens = out.split('\0');
    const found = new Map<string, { readonly lastRevision: string; readonly blobOid: string }>();
    let currentCommit: string | null = null;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token.length === 0) continue;
      // A commit marker may be prefixed by a newline after the previous commit's path list.
      const commitIdx = token.lastIndexOf('COMMIT:');
      if (commitIdx !== -1 && (commitIdx === 0 || token[commitIdx - 1] === '\n')) {
        const rest = token.slice(commitIdx + 'COMMIT:'.length);
        const nl = rest.indexOf('\n');
        const hash = (nl === -1 ? rest : rest.slice(0, nl)).trim();
        if (!HEX_64_PATTERN.test(hash)) throw new NotebookError('recovery_required');
        currentCommit = hash;
        // If a raw header immediately follows on the next line of the same token, parse it too.
        const remainder = nl === -1 ? '' : rest.slice(nl + 1).trim();
        if (!remainder.startsWith(':')) continue;
        const parsed = /^:[0-7]+ [0-7]+ [a-f0-9]{64} ([a-f0-9]{64}) ([A-Z])\d*$/u.exec(remainder);
        const relPath = tokens[++index];
        if (!parsed || !relPath) throw new NotebookError('recovery_required');
        this.recordHistoricalPageRef(found, currentCommit, parsed[1]!, parsed[2]!, relPath);
        continue;
      }
      const trimmed = token.trim();
      if (!trimmed.startsWith(':')) continue;
      if (!currentCommit) throw new NotebookError('recovery_required');
      const parsed = /^:[0-7]+ [0-7]+ [a-f0-9]{64} ([a-f0-9]{64}) ([A-Z])\d*$/u.exec(trimmed);
      const relPath = tokens[++index];
      if (!parsed || !relPath) throw new NotebookError('recovery_required');
      this.recordHistoricalPageRef(found, currentCommit, parsed[1]!, parsed[2]!, relPath);
    }
    return found;
  }

  private recordHistoricalPageRef(
    found: Map<string, { readonly lastRevision: string; readonly blobOid: string }>,
    commit: string,
    newOid: string,
    status: string,
    relPath: string
  ): void {
    if (status === 'D' || newOid === '0'.repeat(64)) return;
    if (!relPath.startsWith('pages/') || !relPath.endsWith('.md')) return;
    const bundlePath = relPath.slice('pages/'.length);
    if (['index.md', 'log.md'].includes(basename(bundlePath))) return;
    const pageId = bundlePath.slice(0, -'.md'.length);
    if (!found.has(pageId)) {
      found.set(pageId, { lastRevision: commit, blobOid: newOid });
    }
  }

  /** Synchronously reads a batch of Git blob OIDs in ONE `cat-file --batch` process. */
  readHistoricalBlobsSync(blobOids: readonly string[]): ReadonlyMap<string, string> {
    this.assertPreparedRoot();
    const unique = [...new Set(blobOids)];
    if (unique.length === 0) return new Map();
    const raw = this.readObjectsBatch(unique.map((id) => ({ id, type: 'blob' as const })));
    const result = new Map<string, string>();
    for (let index = 0; index < unique.length; index++) {
      const id = unique[index]!;
      result.set(id, this.decodeBlob(id, raw[index]!));
    }
    return result;
  }

  /** Reads exact path-qualified content for edit and Proposal deltas; Page projections stay separate. */
  readContent(revision: string, paths?: readonly string[]): Readonly<Record<string, string>> {
    let selected: readonly string[] = [];
    const { blobs } = this.inspectRevisionTree(revision, (pages, tree) => {
      const entries = { ...pages };
      for (const [id, object] of Object.entries(this.sourceObjects(revision, tree)))
        entries[`@sources/${id}.md`] = object;
      selected = paths ?? Object.keys(entries);
      return this.selectObjects(entries, selected);
    });
    return Object.fromEntries(selected.map((path, index) => [path, blobs[index]!]));
  }

  /** Reads exact path-qualified content off the event loop without synchronous Git children. */
  async readContentAsync(
    revision: string,
    paths?: readonly string[],
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>> {
    let selected: readonly string[] = [];
    const { blobs } = await this.inspectRevisionTreeAsync(
      revision,
      (pages, tree) => {
        const entries = { ...pages };
        for (const [id, object] of Object.entries(this.sourceObjects(revision, tree)))
          entries[`@sources/${id}.md`] = object;
        selected = paths ?? Object.keys(entries);
        return this.selectObjects(entries, selected);
      },
      false,
      signal
    );
    return Object.fromEntries(selected.map((path, index) => [path, blobs[index]!]));
  }

  /** Names the stored bytes of every page and Source of one revision, without reading them. */
  async objectsAsync(
    revision: string,
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>> {
    let objects: Readonly<Record<string, string>> = {};
    await this.inspectRevisionTreeAsync(
      revision,
      (pages, tree) => {
        const sources = Object.entries(this.sourceObjects(revision, tree));
        objects = {
          ...pages,
          ...Object.fromEntries(sources.map(([id, object]) => [`@sources/${id}.md`, object])),
        };
        return { objects: [] };
      },
      false,
      signal
    );
    return objects;
  }

  /** Common Source validation and native serialization, independent of scheduling. */
  private *prepareSourcePointerSteps(input: {
    readonly baseRevision: string;
    readonly changes: Readonly<Record<string, string | null>>;
    readonly metadata: NotebookCommitMetadata;
  }): Generator<NotebookGitCommand, string, string> {
    const inspected = this.inspectRevisionTree(input.baseRevision);
    const base = inspected.record;
    const metadata = NotebookCommitMetadataSchema.parse(input.metadata);
    const sources = { ...this.sourceObjects(input.baseRevision, inspected.tree) };
    for (const [id, content] of Object.entries(input.changes)) {
      if (
        !KnowledgeSourceIdSchema.safeParse(id).success ||
        (content !== null &&
          (typeof content !== 'string' ||
            Buffer.byteLength(content) > FILE_BYTES ||
            Buffer.from(content).toString('utf8') !== content))
      )
        throw new NotebookError('invalid_request');
      if (content === null) delete sources[id];
      else sources[id] = (yield { args: ['hash-object', '-w', '--stdin'], input: content }).trim();
    }
    return yield* this.createCommitSteps(
      base.entries,
      metadata,
      input.baseRevision,
      sources,
      base.schemaObject
    );
  }

  /** Gets immutable Source objects without loading raw originals or admitting metadata for disclosure. */
  private sourceObjects(
    revision: string,
    inspectedTree?: string
  ): Readonly<Record<string, string>> {
    this.assertPreparedRoot();
    const preparedTree = this.preparedReads?.revisions.get(revision)?.tree;
    inspectedTree ??= preparedTree;
    const tree =
      inspectedTree === undefined
        ? this.git(['ls-tree', '-r', '-z', '--full-tree', revision, '--', 'sources/'])
        : inspectedTree
            .split('\0')
            .filter((row) => row.includes('\tsources/'))
            .join('\0');
    return this.decodeSourceObjects(tree);
  }

  /** Applies the same strict native Source tree grammar to both read paths. */
  private decodeSourceObjects(tree: string): Readonly<Record<string, string>> {
    const sources: Record<string, string> = Object.create(null);
    for (const row of tree.split('\0')) {
      if (!row) continue;
      const match = /^100644 blob ([a-f0-9]{64})\tsources\/([^/]+)\.md$/.exec(row);
      if (!match || !KnowledgeSourceIdSchema.safeParse(match[2]).success)
        throw new NotebookError('recovery_required');
      sources[match[2]!] = match[1]!;
    }
    return sources;
  }

  /** Drives the same fixed serializer without a second implementation of its validation. */
  private finishPlumbing(steps: Generator<NotebookGitCommand, string, string>): string {
    let step = steps.next();
    while (!step.done) {
      const { args, input, author } = step.value;
      step = steps.next(this.git(args, input, author));
    }
    return step.value;
  }

  /** Releases Main while each fixed Git child completes; no effect is retried. */
  private async finishPlumbingAsync(
    steps: Generator<NotebookGitCommand, string, string>
  ): Promise<string> {
    let step = steps.next();
    while (!step.done) {
      const { args, input, author } = step.value;
      step = steps.next(await this.gitAsync(args, input, author));
    }
    return step.value;
  }

  /** Writes the original fixed-base candidate with prepared reads and asynchronous native effects. */
  async prepareAsync(input: {
    readonly baseRevision: string;
    readonly changes: Readonly<Record<string, string | null>>;
    readonly metadata: NotebookCommitMetadata;
    /** Native Source admission supplies validated additions or refreshed capture facts for the same commit. */
    readonly sourcePointers?: Readonly<Record<string, string>>;
    /** Only trusted schema application / package import may replace schema/scope-schema.yaml. */
    readonly scopeSchemaText?: string;
  }): Promise<string> {
    const notebook = this.preparedReads
      ? this
      : await this.withPreparedReadsAsync([input.baseRevision]);
    return notebook.finishPlumbingAsync(notebook.prepareSteps(input));
  }

  /** Creates a commit that updates only schema/scope-schema.yaml under human schema-apply authority. */
  async prepareSchemaUpdateAsync(input: {
    readonly baseRevision: string;
    readonly scopeSchemaText: string;
    readonly metadata: NotebookCommitMetadata;
  }): Promise<string> {
    if (
      typeof input.scopeSchemaText !== 'string' ||
      Buffer.byteLength(input.scopeSchemaText) > FILE_BYTES ||
      Buffer.from(input.scopeSchemaText).toString('utf8') !== input.scopeSchemaText ||
      !parseScopeKnowledgeSchema(input.scopeSchemaText).ok
    )
      throw new NotebookError('invalid_request');
    const notebook = this.preparedReads
      ? this
      : await this.withPreparedReadsAsync([input.baseRevision], { paths: [], sources: false });
    return notebook.finishPlumbingAsync(
      notebook.prepareSteps({
        baseRevision: input.baseRevision,
        changes: {},
        metadata: input.metadata,
        scopeSchemaText: input.scopeSchemaText,
      })
    );
  }

  /** Writes the same Source-only candidate without synchronous children. */
  async prepareSourcePointersAsync(input: {
    readonly baseRevision: string;
    readonly changes: Readonly<Record<string, string | null>>;
    readonly metadata: NotebookCommitMetadata;
  }): Promise<string> {
    const notebook = this.preparedReads
      ? this
      : await this.withPreparedReadsAsync([input.baseRevision], { paths: [], sources: false });
    return notebook.finishPlumbingAsync(notebook.prepareSourcePointerSteps(input));
  }

  /** Synchronously prepares and publishes a revision inside the off-Main file worker (Workspace restore). */
  prepareAndPublishSync(input: Parameters<KnowledgeNotebook['prepareAsync']>[0]): string {
    const candidateRevision = this.finishPlumbing(this.prepareSteps(input, true));
    const candidate = this.inspectRevision(candidateRevision);
    if (candidate.parentRevision !== input.baseRevision) throw new NotebookError('invalid_request');
    this.git(['fsck', '--strict', '--no-reflogs', '--no-dangling', candidateRevision]);
    this.git(['update-ref', PUBLISHED_REF, candidateRevision]);
    return candidateRevision;
  }

  /** Common edit validation and native serialization, independent of scheduling. */
  private *prepareSteps(
    input: Parameters<KnowledgeNotebook['prepareAsync']>[0],
    allowUnlimitedChanges = false
  ): Generator<NotebookGitCommand, string, string> {
    if (!allowUnlimitedChanges && Object.keys(input.changes).length > 256)
      throw new NotebookError('invalid_request');
    const metadata = NotebookCommitMetadataSchema.safeParse(input.metadata);
    if (!metadata.success) throw new NotebookError('invalid_request');
    const inspected = this.inspectRevisionTree(input.baseRevision);
    const entries = { ...inspected.record.entries };
    validateNotebookFiles(
      Object.fromEntries(
        Object.entries(input.changes).filter(
          (entry): entry is [string, string] => entry[1] !== null
        )
      ),
      true
    );
    const sources = { ...this.sourceObjects(input.baseRevision, inspected.tree) };
    for (const [path, value] of Object.entries(input.changes)) {
      if (
        path.startsWith('schema/') ||
        (!validPath(path) && !path.startsWith('@sources/')) ||
        (value !== null && typeof value !== 'string')
      )
        throw new NotebookError('invalid_request');
      if (path.startsWith('@sources/')) {
        const id = path.slice('@sources/'.length, -3);
        if (!KnowledgeSourceIdSchema.safeParse(id).success || !sources[id] || value === null)
          throw new NotebookError('invalid_request');
        assertSourcePointerEdit(this.readBlob(sources[id]!), value);
        sources[id] = (yield { args: ['hash-object', '-w', '--stdin'], input: value }).trim();
      } else if (value === null) delete entries[path];
      else entries[path] = (yield { args: ['hash-object', '-w', '--stdin'], input: value }).trim();
    }
    if (!Object.hasOwn(entries, 'index.md')) throw new NotebookError('invalid_request');
    for (const [id, content] of Object.entries(input.sourcePointers ?? {})) {
      KnowledgeSourceIdSchema.parse(id);
      if (Buffer.byteLength(content) > FILE_BYTES) throw new NotebookError('invalid_request');
      sources[id] = (yield { args: ['hash-object', '-w', '--stdin'], input: content }).trim();
    }
    let schemaObject = inspected.record.schemaObject;
    if (input.scopeSchemaText !== undefined) {
      if (
        typeof input.scopeSchemaText !== 'string' ||
        Buffer.byteLength(input.scopeSchemaText) > FILE_BYTES ||
        Buffer.from(input.scopeSchemaText).toString('utf8') !== input.scopeSchemaText
      )
        throw new NotebookError('invalid_request');
      schemaObject = (yield {
        args: ['hash-object', '-w', '--stdin'],
        input: input.scopeSchemaText,
      }).trim();
    }
    return yield* this.createCommitSteps(
      entries,
      metadata.data,
      input.baseRevision,
      sources,
      schemaObject
    );
  }

  /** Verifies a prepared candidate's exact parent and Git object integrity before SQLite commits it. */
  async verifyCandidateForPublishAsync(input: {
    readonly baseRevision: string;
    readonly candidateRevision: string;
  }): Promise<void> {
    const candidate = await this.inspectRevisionAsync(input.candidateRevision);
    if (candidate.parentRevision !== input.baseRevision) throw new NotebookError('invalid_request');
    await this.gitAsync([
      'fsck',
      '--strict',
      '--no-reflogs',
      '--no-dangling',
      input.candidateRevision,
    ]);
  }

  /** Updates the retained `refs/heads/published` projection after SQLite commits the authoritative head. */
  async syncPublishedRefAsync(revision: string): Promise<void> {
    await this.inspectRevisionAsync(revision);
    await this.gitAsync(['fsck', '--strict', '--no-reflogs', '--no-dangling', revision]);
    await this.gitAsync(['update-ref', PUBLISHED_REF, revision]);
  }
  /** Retains exact required-review evidence without blocking Main on Git. */
  /**
   * Projects an already-committed SQL Proposal version onto `refs/proposals/<proposalId>/v<versionNumber>`.
   * Never authority: SQL `notebook_proposals.proposed_revision` decides, and an orphan ref from an
   * earlier crashed draft is overwritten cleanly.
   */
  async syncProposalRefAsync(input: {
    readonly proposalId: string;
    readonly versionNumber: number;
    readonly proposedRevision: string;
  }): Promise<void> {
    if (
      !/^[A-Za-z0-9_-]+$/.test(input.proposalId) ||
      !Number.isSafeInteger(input.versionNumber) ||
      input.versionNumber < 1
    ) {
      throw new NotebookError('invalid_request');
    }
    const candidate = await this.inspectRevisionAsync(input.proposedRevision);
    if (!candidate.parentRevision) throw new NotebookError('invalid_request');
    await this.gitAsync([
      'update-ref',
      `refs/proposals/${input.proposalId}/v${input.versionNumber}`,
      input.proposedRevision,
    ]);
  }

  /**
   * Computes sorted changed page paths between `baseRevision` and `targetRevision` from tree
   * entries alone (no blob reads).
   */
  async changedPagePathsAsync(
    baseRevision: string,
    targetRevision: string
  ): Promise<readonly string[]> {
    const [base, target] = await Promise.all([
      this.inspectRevisionAsync(baseRevision),
      this.inspectRevisionAsync(targetRevision),
    ]);
    return [...new Set([...Object.keys(base.entries), ...Object.keys(target.entries)])]
      .filter((path) => base.entries[path] !== target.entries[path])
      .sort(compareCodeUnits);
  }

  /**
   * Reads the commit that gave each requested page the bytes that it has in this revision, via a
   * bounded streaming history walk that stops as soon as all requested paths are resolved, followed
   * by batched commit-object verification.
   */
  async introducingRevisionsAsync(
    revision: string,
    paths: readonly string[],
    signal?: AbortSignal
  ): Promise<ReadonlyMap<string, Omit<NotebookRevision, 'files'>>> {
    signal?.throwIfAborted();
    if (!HEX_64_PATTERN.test(revision)) throw new NotebookError('recovery_required');
    const uniquePaths = [...new Set(paths)];
    if (uniquePaths.length === 0) return new Map();
    const inspected = await this.inspectRevisionAsync(revision, signal);
    const expectedBlobs = new Map<string, string>();
    for (const path of uniquePaths) {
      if (!Object.hasOwn(inspected.entries, path)) throw new NotebookError('invalid_request');
      expectedBlobs.set(path, inspected.entries[path]!);
    }

    let commitByPath: ReadonlyMap<string, string>;
    if (isMainThread) {
      try {
        const commits = await fileWorkerFindNotebookIntroducingCommits(
          {
            repositoryPath: this.repositoryPath,
            revision,
            expectedBlobs: Object.fromEntries(expectedBlobs),
          },
          signal
        );
        commitByPath = new Map(Object.entries(commits));
      } catch (cause) {
        signal?.throwIfAborted();
        throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
      }
    } else {
      commitByPath = await findIntroducingCommitsStreaming({
        repositoryPath: this.repositoryPath,
        revision,
        expectedBlobs,
        signal,
      });
    }
    if (commitByPath.size !== uniquePaths.length) throw new NotebookError('recovery_required');

    const recordsByCommit = new Map<string, Omit<NotebookRevision, 'files'>>();
    recordsByCommit.set(revision, {
      revision: inspected.revision,
      parentRevision: inspected.parentRevision,
      metadata: inspected.metadata,
    });
    const missingCommitIds: string[] = [];
    for (const commitId of new Set(commitByPath.values())) {
      if (!HEX_64_PATTERN.test(commitId)) throw new NotebookError('recovery_required');
      if (recordsByCommit.has(commitId)) continue;
      const prepared = this.preparedReads?.revisions.get(commitId);
      if (prepared) {
        recordsByCommit.set(commitId, {
          revision: prepared.record.revision,
          parentRevision: prepared.record.parentRevision,
          metadata: structuredClone(prepared.record.metadata),
        });
      } else {
        missingCommitIds.push(commitId);
      }
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let start = 0; start < missingCommitIds.length; start += COMMIT_BATCH_CHUNK_SIZE) {
      signal?.throwIfAborted();
      const batch = missingCommitIds.slice(start, start + COMMIT_BATCH_CHUNK_SIZE);
      const objects = batch.map((id) => ({ id, type: 'commit' as const }));
      const rawBytes = await this.gitBytesAsync(
        ['cat-file', '--batch'],
        objects.map(({ id }) => `${id}\n`).join(''),
        'OpenKit',
        objects.length * (GIT_OUTPUT_BYTES + 128),
        signal
      );
      const commits = this.decodeObjectsBatch(objects, rawBytes);
      for (let index = 0; index < commits.length; index++) {
        const id = batch[index]!;
        const body = commits[index]!;
        const observed = createHash('sha256')
          .update(`commit ${body.length}\0`)
          .update(body)
          .digest('hex');
        if (observed !== id) throw new NotebookError('recovery_required');
        let text: string;
        try {
          text = decoder.decode(body);
        } catch (cause) {
          throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
        }
        recordsByCommit.set(id, this.decodeCommit(id, text));
        if (index % 16 === 15) {
          await yieldToMain();
          signal?.throwIfAborted();
        }
      }
    }

    const result = new Map<string, Omit<NotebookRevision, 'files'>>();
    for (const path of uniquePaths) {
      const commitId = commitByPath.get(path);
      const record = commitId ? recordsByCommit.get(commitId) : undefined;
      if (!record) throw new NotebookError('recovery_required');
      result.set(path, record);
    }
    return result;
  }

  /** Reads the commit that gave a page the bytes that it has in this revision. */
  async introducingRevisionAsync(
    revision: string,
    path: string,
    signal?: AbortSignal
  ): Promise<Omit<NotebookRevision, 'files'>> {
    const found = await this.introducingRevisionsAsync(revision, [path], signal);
    const record = found.get(path);
    if (!record) throw new NotebookError('recovery_required');
    return record;
  }

  /** The commits up to this revision that changed a page, the newest one first. */
  async revisionsOfPageAsync(
    revision: string,
    path: string,
    signal?: AbortSignal
  ): Promise<readonly string[]> {
    const args = ['--literal-pathspecs', 'log', '--format=%H', revision, '--', `pages/${path}`];
    return (await this.gitAsync(args, undefined, 'OpenKit', signal)).split('\n').filter(Boolean);
  }

  /** What each Proposal up to these revisions names, by its commit. Proposals that name nothing are left out. */
  async proposalSourcesAsync(
    revisions: readonly string[],
    signal?: AbortSignal
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    if (revisions.length === 0) return new Map();
    const log = await this.gitAsync(
      [
        ...['log', '--fixed-strings', '--grep="kind":"proposal"', '--format=%x01%H%x02%B%x02'],
        ...[...revisions, '--', 'pages/'],
      ],
      undefined,
      'OpenKit',
      signal
    );
    const found = new Map<string, readonly string[]>();
    // The message of a commit is JSON, so it holds neither of the two marks.
    for (const commit of log.split('\x01').slice(1)) {
      const [revision = '', message = ''] = commit.split('\x02');
      const { authority, sourceReferences } = this.decodeMessage(message);
      if (authority.kind === 'proposal' && sourceReferences.length > 0)
        found.set(revision, sourceReferences);
    }
    return found;
  }

  /** Every change up to this revision of each page that one of these commits changed. */
  async pageHistoriesAsync(
    revision: string,
    commits: ReadonlyMap<string, unknown>,
    signal?: AbortSignal
  ): Promise<PageHistories> {
    const log = await this.gitAsync(
      [
        ...['log', '--no-renames', '--no-abbrev', '--raw', '-z', '--format=%x01%H%x02'],
        ...[revision, '--', 'pages/'],
      ],
      undefined,
      'OpenKit',
      signal
    );
    const changes = new Map<string, { readonly revision: string; readonly object: string }[]>();
    const wanted = new Set<string>();
    const revisions: string[] = [];
    for (const commit of log.split('\x01').slice(1)) {
      const [changedAt = '', files = ''] = commit.split('\x02');
      revisions.push(changedAt);
      for (const [, object, path] of files.matchAll(CHANGED_FILE)) {
        if (!object || !path) throw new NotebookError('recovery_required');
        const known = changes.get(path) ?? [];
        known.push({ revision: changedAt, object });
        changes.set(path, known);
        if (commits.has(changedAt)) wanted.add(path);
      }
    }
    const isRemoval = (object: string) => /^0+$/.test(object);
    const objects = [
      ...new Set([...wanted].flatMap((path) => changes.get(path)?.map(({ object }) => object))),
    ].filter((object): object is string => object !== undefined && !isRemoval(object));
    const contents = await this.readBlobsAsync(objects, signal);
    const texts = new Map(objects.map((object, index) => [object, contents[index] as string]));
    const pages = [...wanted].map((path) => {
      const ofPage = (changes.get(path) ?? []).map(({ revision, object }) => ({
        revision,
        content: texts.get(object) ?? null,
      }));
      return [path, ofPage] as const;
    });
    return { revisions, pages: new Map(pages) };
  }

  private async readBlobsAsync(
    objects: readonly string[],
    signal?: AbortSignal
  ): Promise<readonly string[]> {
    if (objects.length === 0) return [];
    const bytes = await this.gitBytesAsync(
      ['cat-file', '--batch'],
      objects.map((id) => `${id}\n`).join(''),
      'OpenKit',
      objects.length * (GIT_OUTPUT_BYTES + 128),
      signal
    );
    const blobs = this.decodeObjectsBatch(
      objects.map((id) => ({ id, type: 'blob' })),
      bytes
    );
    return blobs.map((blob, index) => this.decodeBlob(objects[index] as string, blob));
  }

  /** Returns the same bounded published ancestry page off the event loop without synchronous Git children. */
  async historyAsync(input: { readonly revision?: string; readonly limit?: number } = {}): Promise<{
    readonly revisions: readonly Omit<NotebookRevision, 'files'>[];
    readonly nextRevision: string | null;
  }> {
    const limit = input.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new NotebookError('invalid_request');
    const published = await this.publishedRevisionAsync();
    const publishedRecord = await this.inspectRevisionAsync(published);
    let revision: string | null = input.revision ?? published;
    let inspected =
      revision === published ? publishedRecord : await this.inspectRevisionAsync(revision);
    if ((await this.gitAsync(['merge-base', revision, published])).trim() !== revision)
      throw new NotebookError('invalid_request');
    const revisions: Omit<NotebookRevision, 'files'>[] = [];
    while (revision && revisions.length < limit) {
      const { entries: _entries, ...record } = inspected;
      revisions.push(record);
      revision = record.parentRevision;
      if (revision && revisions.length < limit)
        inspected = await this.inspectRevisionAsync(revision);
    }
    return { revisions, nextRevision: revision };
  }

  /**
   * Validates every retained Git object, commit and service-owned ref without granting authority.
   * Backup callers own quiescence and the matching Proposal/Review records outside this Git owner.
   * Returns identities only; invalid or unsupported graph state requires explicit recovery.
   */
  validateRetainedGraph(): {
    readonly publishedRevision: string;
    readonly revisions: readonly string[];
  } {
    const publishedRevision = this.publishedRevision();
    if (this.git(['symbolic-ref', 'HEAD']).trim() !== PUBLISHED_REF)
      throw new NotebookError('recovery_required');
    // fsck checks every retained object, including unreachable candidate objects, by its real hash.
    this.git(['fsck', '--strict', '--full', '--no-reflogs', '--no-dangling']);
    const refs = this.git([
      'for-each-ref',
      '--format=%(refname) %(objectname) %(objecttype) %(symref)',
    ]);
    // A native Workspace selects its parentless seed in SQL without a Git ref.
    for (const row of refs === '' ? [] : refs.trim().split('\n')) {
      const [ref, revision, type, symbolicTarget] = row.split(' ');
      if (!ref || !revision || type !== 'commit' || symbolicTarget)
        throw new NotebookError('recovery_required');
      if (ref === PUBLISHED_REF) {
        // SQL owns current selection; its Git ref is a retained projection and may lag.
        if (this.selectedRevision === undefined && revision !== publishedRevision)
          throw new NotebookError('recovery_required');
        continue;
      }
      const proposal = /^refs\/proposals\/([A-Za-z0-9_-]+)(?:\/v([1-9]\d*))?$/.exec(ref);
      if (!proposal) throw new NotebookError('recovery_required');
      const candidate = this.inspectRevision(revision);
      if (
        !candidate.parentRevision ||
        candidate.metadata.authority.kind !== 'proposal' ||
        candidate.metadata.authority.proposalId !== proposal[1]
      )
        throw new NotebookError('recovery_required');
    }
    const revisions: string[] = [];
    for (const row of this.git([
      'cat-file',
      '--batch-all-objects',
      '--batch-check=%(objectname) %(objecttype)',
    ])
      .trim()
      .split('\n')) {
      const [revision, type] = row.split(' ');
      if (type !== 'commit' || !revision) continue;
      // Existing tree, metadata and fatal UTF-8 boundaries also cover unreferenced commits.
      // Release each page collection immediately; the result carries object identities only.
      this.readRevision(revision);
      this.readScopeSchema(revision);
      revisions.push(revision);
    }
    return { publishedRevision, revisions: revisions.sort() };
  }

  /** Produces only the original data-only tree/commit plumbing and exact metadata bytes. */
  private *createCommitSteps(
    objects: Readonly<Record<string, string>>,
    metadata: NotebookCommitMetadata,
    parent: string | null,
    sourceObjects?: Readonly<Record<string, string>>,
    schemaObject?: string
  ): Generator<NotebookGitCommand, string, string> {
    const resolvedSchemaObject =
      schemaObject ?? (parent ? this.inspectRevision(parent).schemaObject : undefined);
    if (!resolvedSchemaObject) throw new NotebookError('invalid_request');
    const tree = new Map<string, string | Map<string, unknown>>();
    const paths = {
      ...Object.fromEntries(
        Object.entries(objects).map(([path, object]) => [`pages/${path}`, object])
      ),
      ...Object.fromEntries(
        Object.entries(sourceObjects ?? (parent ? this.sourceObjects(parent) : {})).map(
          ([id, object]) => [`sources/${id}.md`, object]
        )
      ),
      [NOTEBOOK_SCHEMA_TREE_PATH]: resolvedSchemaObject,
    };
    for (const [path, object] of Object.entries(paths)) {
      let entries = tree;
      const parts = path.split('/');
      for (const segment of parts.slice(0, -1)) {
        const found = entries.get(segment);
        if (typeof found === 'string') throw new NotebookError('invalid_request');
        if (!found) entries.set(segment, new Map());
        entries = entries.get(segment) as typeof tree;
      }
      const basename = parts.at(-1)!;
      if (entries.has(basename)) throw new NotebookError('invalid_request');
      entries.set(basename, object);
    }
    const writeTree = function* (
      entries: typeof tree
    ): Generator<NotebookGitCommand, string, string> {
      const rows: string[] = [];
      for (const [name, value] of entries) {
        rows.push(
          typeof value === 'string'
            ? `100644 blob ${value}\t${name}\0`
            : `040000 tree ${yield* writeTree(value as typeof tree)}\t${name}\0`
        );
      }
      return (yield { args: ['mktree', '-z'], input: rows.join('') }).trim();
    };
    const root = yield* writeTree(tree);
    return (yield {
      args: ['commit-tree', root, ...(parent ? ['-p', parent] : []), '-F', '-'],
      input: serializeCommitMetadata(metadata, true),
      author: metadata.producer.id,
    }).trim();
  }
}
