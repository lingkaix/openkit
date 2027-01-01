import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { compareCodeUnits, type KnowledgeOwnerScope } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  assertCanonicalDirectory,
  createPrivateMetadataDirectory,
  makePrivateTreeDirectory,
  measureCanonicalFile,
  measureDerivedTreeBytes,
  removeKnowledgePackageFilesSync,
  removePrivateTree,
  syncCanonicalDirectory,
  writePrivateMetadataText,
  writePrivateTreeFile,
} from '@openkit/storage';
import { ZodError } from 'zod';
import type { WorkSources } from '../history/source-lineage-read.js';
import { containsQueryInFields, parseSearchQuery } from '../search-text.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import { syncInstalledFile } from '../storage/stored-trees.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import type {
  FileWorkerDerivedTextInput,
  FileWorkerDerivedTextOutcome,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerNotebookListPage,
  FileWorkerNotebookRefusal,
  FileWorkerNotebookValidation,
  FileWorkerStoredNotebook,
  FileWorkerStoredNotebookPage,
} from './file-operations.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageFile,
  type KnowledgePackageLimits,
  type KnowledgePackageMetadata,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from './knowledge-package/format.js';
import {
  type KnowledgePackageContent,
  remintKnowledgePackage,
} from './knowledge-package-remint.js';
import { admitMemoryPageSources } from './memory-page-sources.js';
import {
  findIntroducingCommitsStreaming,
  KnowledgeNotebook,
  validateNotebookFiles,
} from './notebook.js';
import { attributeNotebookPages, type NotebookPageEdits } from './notebook-edit.js';
import { NotebookError } from './notebook-error.js';
import {
  type NotebookComparison,
  type NotebookIdentity,
  readNotebookOrigins,
} from './notebook-origins.js';
import { readNotebookPage } from './notebook-page-read.js';
import {
  pageDigest,
  validateNotebookCandidate,
  validateNotebookCandidateAsync,
} from './notebook-validation.js';
import {
  extractOkfGenerated,
  extractOkfSourceReferences,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
} from './okf.js';
import { computeSuppressionImpact } from './suppression-impact.js';

const WORKER_STORAGE_ERRNO_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EPERM',
  'EROFS',
]);

function isWorkerLocalStorageFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && WORKER_STORAGE_ERRNO_CODES.has(code);
}

/**
 * Copies, verifies, and durably syncs Knowledge package raw originals plus their full newly
 * created ancestor directory chain and existing parent directory before SQLite publication.
 */
export function installPackageFilesSync(
  request: {
    readonly workspaceRoot: string;
    readonly files: readonly {
      readonly relativePath: string;
      readonly sourcePath: string;
      readonly expectedByteLength: number;
      readonly expectedDigest: string;
    }[];
  },
  ops?: {
    readonly syncFile?: (filePath: string) => void;
    readonly syncDirectory?: (dirPath: string) => void;
  }
): FileWorkerInstallPackageFilesResult {
  const syncFile = ops?.syncFile ?? syncInstalledFile;
  const syncDirectory =
    ops?.syncDirectory ?? ((dirPath: string) => syncCanonicalDirectory(dirPath));
  const copied: string[] = [];
  const createdDirectories = new Set<string>();
  const dirsToSync = new Set<string>();
  let totalBytesWritten = 0;
  const rootResolved = resolve(request.workspaceRoot);
  try {
    for (const item of request.files) {
      const target = resolve(rootResolved, item.relativePath);
      const rel = relative(rootResolved, target);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Package file target escapes Workspace root.',
        };
      }
      let parent = dirname(target);
      while (!existsSync(parent)) {
        createdDirectories.add(parent);
        parent = dirname(parent);
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(item.sourcePath, target, constants.COPYFILE_EXCL);
      copied.push(target);
      const measured = measureCanonicalFile(target);
      totalBytesWritten += measured.byteLength;
      if (
        measured.byteLength !== item.expectedByteLength ||
        measured.contentDigest !== item.expectedDigest
      ) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Installed Knowledge package original failed integrity check.',
        };
      }
      syncFile(target);
      dirsToSync.add(dirname(target));
    }
    for (const dir of createdDirectories) {
      dirsToSync.add(dir);
      dirsToSync.add(dirname(dir));
    }
    const orderedDirs = [...dirsToSync].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedDirs) {
      syncDirectory(dir);
    }
    return {
      ok: true,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
      code: 'io_error',
      message: error instanceof Error ? error.message : 'Package original install failed.',
    };
  }
}

/** The failure of a derived tree that holds something else than plain files and directories. */
class DerivedTreeError extends WorkerTaskError {
  constructor() {
    super('recovery_required', 'Derived files could not be measured safely.');
  }
}

/** One part of a derived text. No text lies in memory a second time as a whole. */
const DERIVED_TEXT_PART_BYTES = 16 * 1024;

/** The parts of a text as UTF-8. A character of two code units stays in one part. */
function* derivedTextParts(text: string): Generator<Buffer> {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(text.length, offset + DERIVED_TEXT_PART_BYTES / 4);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const part = text.slice(offset, end);
    const bytes = Buffer.from(part);
    if (bytes.toString('utf8') !== part)
      throw new WorkerTaskError('invalid_request', 'The text has no UTF-8 form.');
    yield bytes;
    offset = end;
  }
}

/** The disk or the process has no room for the file. A name that is taken counts as no room, too. */
const NO_ROOM = ['ENOSPC', 'EDQUOT', 'EFBIG', 'EMFILE', 'ENFILE', 'EEXIST'];

/** Writes and verifies one derived text file inside an already-created private directory. */
async function writeOneDerivedText(
  directory: string,
  file: FileWorkerDerivedTextInput,
  deadlineAt: number,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  if (Date.now() > deadlineAt)
    throw new WorkerTaskError('storage_capacity_unavailable', 'The write took too long.');
  const digest = createHash('sha256');
  let written = 0;
  try {
    await writePrivateTreeFile({
      path: join(directory, file.name),
      source: Readable.from(derivedTextParts(file.text), { objectMode: true, highWaterMark: 1 }),
      signal,
      cancellationMessage: 'The write of a derived text was stopped.',
      onChunk: (bytes) => {
        if (Date.now() > deadlineAt)
          throw new WorkerTaskError('storage_capacity_unavailable', 'The write took too long.');
        digest.update(bytes);
      },
      onWritten: (count) => {
        written += count;
      },
      validate: () => {
        if (written !== file.byteLength || digest.digest('hex') !== file.contentDigest)
          throw new WorkerTaskError('conflict', 'The text is not the one that was named.');
      },
    });
  } catch (error) {
    signal.throwIfAborted();
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new WorkerTaskError('storage_capacity_unavailable', 'There is no room for the text.', {
        cause: error,
      });
    }
    throw error;
  }
}

async function writeDerivedText(request: {
  readonly directory: string;
  readonly name: string;
  readonly text: string;
  readonly byteLength: number;
  readonly contentDigest: string;
  /** The write stops when the clock is past this time. */
  readonly deadlineAt: number;
}): Promise<void> {
  try {
    await makePrivateTreeDirectory(request.directory);
  } catch (error) {
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new WorkerTaskError('storage_capacity_unavailable', 'There is no room for the text.', {
        cause: error,
      });
    }
    throw error;
  }
  await writeOneDerivedText(
    request.directory,
    request,
    request.deadlineAt,
    new AbortController().signal
  );
}

async function writeDerivedTexts(
  request: {
    readonly directory: string;
    readonly files: readonly FileWorkerDerivedTextInput[];
    /** The batch stops when the clock is past this time. */
    readonly deadlineAt: number;
  },
  signal: AbortSignal
): Promise<{ readonly results: readonly FileWorkerDerivedTextOutcome[] }> {
  signal.throwIfAborted();
  if (request.files.length === 0) return { results: [] };
  try {
    await makePrivateTreeDirectory(request.directory);
  } catch (error) {
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? '')) {
      return {
        results: request.files.map(() => ({
          ok: false as const,
          code: 'storage_capacity_unavailable' as const,
        })),
      };
    }
    throw error;
  }
  const results: FileWorkerDerivedTextOutcome[] = [];
  for (let index = 0; index < request.files.length; index++) {
    signal.throwIfAborted();
    const file = request.files[index]!;
    try {
      await writeOneDerivedText(request.directory, file, request.deadlineAt, signal);
      results.push({ ok: true });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkerTaskError && error.code === 'storage_capacity_unavailable') {
        results.push({ ok: false, code: 'storage_capacity_unavailable' });
      } else {
        throw error;
      }
    }
    if (index % 16 === 15) {
      await setImmediate();
      signal.throwIfAborted();
    }
  }
  return { results };
}

const PAGE_ORIGIN_CACHE_LIMIT = 128;
const PINNED_PAGE_REVISION_LIMIT = 100;
const NO_WORK: WorkSources = { threadIds: [], turnIds: [], itemIds: [] };

type ListedPageOrigins = readonly { readonly path: string; readonly origins: WorkSources }[];

const pageOriginCache = new Map<string, ListedPageOrigins>();
const pageOriginReads = new Map<string, Promise<ListedPageOrigins>>();

/** A page id, as the notebook stores it: the path without `.md`. */
function isNotebookPageId(id: string): boolean {
  return (
    Buffer.byteLength(id) <= 240 &&
    id.split('/').every((part) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(part))
  );
}

function pageOriginKey(repoPath: string, revision: string, identity: NotebookIdentity): string {
  const scope = createHash('sha256').update(identity.scopeSchemaText).digest('hex');
  const owner = JSON.stringify(identity.ownerScope);
  return `${resolve(repoPath)}\0${revision}\0${identity.knowledgeBaseId}\0${owner}\0${scope}`;
}

/** The same pages `list-notebook-pages` returns, without their bytes or digests. */
async function readListedPageOrigins(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
}): Promise<ListedPageOrigins> {
  const notebook = new KnowledgeNotebook({
    repositoryPath: input.repoPath,
    selectedRevision: input.revision,
  });
  const objects = await notebook.objectsAsync(input.revision);
  const paths = Object.keys(objects).filter(
    (path) => !path.startsWith('@sources/') && !['index.md', 'log.md'].includes(basename(path))
  );
  const [listed] = await readNotebookOrigins(notebook, input.identity, [
    { before: null, after: input.revision, paths },
  ]);
  const origins = new Map((listed?.texts ?? []).map(({ path, after }) => [path, after]));
  return paths
    .map((path) => ({ path, origins: origins.get(path) ?? NO_WORK }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Paths and origins of one published revision. They never change, so a later call reuses them
 * after a check that the revision is still in the repository. A failed read is not kept.
 */
function listedPageOrigins(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
}): Promise<ListedPageOrigins> {
  const key = pageOriginKey(input.repoPath, input.revision, input.identity);
  const cached = pageOriginCache.get(key);
  if (cached) {
    const notebook = new KnowledgeNotebook({
      repositoryPath: input.repoPath,
      selectedRevision: input.revision,
    });
    return notebook.inspectRevisionAsync(input.revision).then(
      () => {
        pageOriginCache.delete(key);
        pageOriginCache.set(key, cached);
        return cached;
      },
      (error: unknown) => {
        pageOriginCache.delete(key);
        throw error;
      }
    );
  }
  const pending = pageOriginReads.get(key);
  if (pending) return pending;
  const read = readListedPageOrigins(input).then((pages) => {
    pageOriginCache.set(key, pages);
    while (pageOriginCache.size > PAGE_ORIGIN_CACHE_LIMIT) {
      const oldest = pageOriginCache.keys().next().value;
      if (oldest === undefined) break;
      pageOriginCache.delete(oldest);
    }
    return pages;
  });
  pageOriginReads.set(key, read);
  return read.finally(() => {
    pageOriginReads.delete(key);
  });
}

/** The newest matching text of one page, without the other pages of those revisions. */
async function readPinnedNotebookPage(input: {
  readonly repoPath: string;
  readonly revision: string;
  readonly identity: NotebookIdentity;
  readonly objectId: string;
  readonly contentDigest: string;
}): Promise<{ readonly content: string | null; readonly origins: WorkSources | null }> {
  if (!isNotebookPageId(input.objectId)) return { content: null, origins: null };
  const path = `${input.objectId}.md`;
  const notebook = new KnowledgeNotebook({
    repositoryPath: input.repoPath,
    selectedRevision: input.revision,
  });
  const revisions = (await notebook.revisionsOfPageAsync(input.revision, path)).slice(
    0,
    PINNED_PAGE_REVISION_LIMIT
  );
  for (const revision of revisions) {
    const content = (await notebook.readContentAsync(revision, [path]))[path];
    if (content === undefined || pageDigest(content) !== input.contentDigest) continue;
    const [listed] = await readNotebookOrigins(notebook, input.identity, [
      { before: null, after: revision, paths: [path] },
    ]);
    const text = listed?.texts.find((item) => item.path === path);
    return { content, origins: text?.after ?? NO_WORK };
  }
  return { content: null, origins: null };
}

/** Keeps the refusal of an owner apart from a failure of this worker. */
function orRefusal<T>(work: () => T): T | FileWorkerNotebookRefusal {
  try {
    return work();
  } catch (error) {
    if (error instanceof NotebookError) return { refused: error.code };
    if (error instanceof ZodError) return { refused: 'invalid_request' };
    throw error;
  }
}

export const knowledgeFileHandlers = {
  async 'search-knowledge-pages'(
    request: {
      readonly repoPath: string;
      readonly revision: string;
      readonly query: string;
      readonly identity: NotebookIdentity;
    },
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    if (!existsSync(request.repoPath)) {
      return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
    }
    const parsedQuery = parseSearchQuery(request.query);
    if (!parsedQuery.ok || parsedQuery.query.terms.length === 0) {
      return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
    }
    const notebook = await new KnowledgeNotebook({
      repositoryPath: request.repoPath,
      selectedRevision: request.revision,
    }).withPreparedReadsAsync([request.revision], { sources: true }, signal);
    signal.throwIfAborted();
    const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
      sources: false,
    });
    const searchable: {
      readonly id: string;
      readonly title: string;
      readonly matched: boolean;
    }[] = [];
    const preloadedSources = new Map<string, readonly string[]>();
    let scanned = 0;
    for (const [pagePath, content] of Object.entries(snapshot.files)) {
      if (scanned > 0 && scanned % 16 === 0) {
        await setImmediate();
        signal.throwIfAborted();
      }
      scanned += 1;
      if (!pagePath.endsWith('.md')) continue;
      const id = pagePath.slice(0, -3);
      const parsed = parseOkfDocument({ path: pagePath, content });
      if (!parsed.ok) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace Knowledge page "${pagePath}" cannot be parsed safely.`
        );
      }
      if (parsed.document.reserved) continue;
      if (
        typeof parsed.document.frontmatter.status === 'string' &&
        parsed.document.frontmatter.status !== 'stable'
      ) {
        const draftSources =
          parsed.document.frontmatter.sources !== undefined
            ? extractOkfSourceReferences(parsed.document)
            : [];
        if (draftSources !== null) {
          preloadedSources.set(`${request.revision}\0${pagePath}`, draftSources);
        }
        continue;
      }
      const rawSources = parsed.document.frontmatter.sources;
      const parsedSources =
        rawSources !== undefined ? extractOkfSourceReferences(parsed.document) : [];
      if (parsedSources === null) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace Knowledge page "${pagePath}" has invalid sources metadata.`
        );
      }
      preloadedSources.set(`${request.revision}\0${pagePath}`, parsedSources);
      const rawTitle =
        typeof parsed.document.frontmatter.title === 'string'
          ? parsed.document.frontmatter.title.trim()
          : '';
      const title = rawTitle || id;
      const body = parsed.document.body;
      searchable.push({
        id,
        title,
        matched: containsQueryInFields([title, id, body], parsedQuery.query),
      });
    }
    searchable.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (searchable.length === 0) {
      return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
    }
    signal.throwIfAborted();
    // Search checks the same pages for every word before filtering by match.
    const [listed] = await readNotebookOrigins(
      notebook,
      request.identity,
      [{ before: null, after: request.revision, paths: searchable.map(({ id }) => `${id}.md`) }],
      { preloadedSources, signal }
    );
    const originsByPath = new Map((listed?.texts ?? []).map(({ path, after }) => [path, after]));
    const matches: FileWorkerKnowledgeSearchMatch[] = searchable.map(({ id, title, matched }) => ({
      id,
      title,
      matched,
      origins: originsByPath.get(`${id}.md`) ?? NO_WORK,
    }));
    return { matches };
  },

  async 'list-notebook-pages'(request: {
    readonly repoPath: string;
    readonly revision: string;
    readonly identity: NotebookIdentity;
  }) {
    // knowledge.notebook.list used to parse and hash every page on Main; 300 pages held Main ~80-120 ms.
    const notebook = new KnowledgeNotebook({
      repositoryPath: request.repoPath,
      selectedRevision: request.revision,
    });
    const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
      sources: false,
    });
    const [listed] = await readNotebookOrigins(notebook, request.identity, [
      { before: null, after: request.revision, paths: Object.keys(snapshot.files) },
    ]);
    const origins = new Map(listed?.texts.map(({ path, after }) => [path, after]));
    const pages: FileWorkerNotebookListPage[] = [];
    for (const [path, content] of Object.entries(snapshot.files)) {
      if (pages.length > 0 && pages.length % 16 === 0) await setImmediate();
      const id = path.slice(0, -3);
      const parsed = parseOkfDocument({ path, content });
      const updatedAt = parsed.ok ? (extractOkfGenerated(parsed.document)?.at ?? null) : null;
      pages.push({
        id,
        path,
        content,
        contentDigest: pageDigest(content),
        updatedAt,
        origins: origins.get(path) as WorkSources,
      });
    }
    pages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const answer: {
      readonly pages: readonly FileWorkerNotebookListPage[];
      readonly parentRevision: string | null;
    } = { pages, parentRevision: snapshot.parentRevision };
    return answer;
  },

  async 'list-notebook-page-origins'(request: {
    readonly repoPath: string;
    readonly revision: string;
    readonly identity: NotebookIdentity;
  }) {
    return { pages: await listedPageOrigins(request) };
  },

  'read-pinned-notebook-page': readPinnedNotebookPage,

  'read-notebook-origins'(
    request: {
      readonly repoPath: string;
      readonly identity: NotebookIdentity;
      readonly comparisons: readonly NotebookComparison[];
    },
    signal: AbortSignal
  ) {
    return readNotebookOrigins(
      new KnowledgeNotebook({ repositoryPath: request.repoPath }),
      request.identity,
      request.comparisons,
      { signal }
    );
  },

  async 'read-notebook-pages'(request: {
    readonly repoPath: string;
    readonly revision: string;
    readonly ownerKind: KnowledgeOwnerScope['kind'];
    readonly ownerScope?: KnowledgeOwnerScope | undefined;
    readonly scopeSchemaText: string;
    readonly paths?: readonly string[] | undefined;
  }) {
    // knowledge.retrieval and memory history parse pages off-Main here so Main never parses YAML/OKF.
    const notebook = new KnowledgeNotebook({
      repositoryPath: request.repoPath,
      selectedRevision: request.revision,
    });
    const scopeSchema = parseScopeKnowledgeSchema(request.scopeSchemaText);
    const isNavigation = (id: string) => {
      const base = id.slice(id.lastIndexOf('/') + 1);
      return base === 'index' || base === 'log';
    };
    if (request.paths !== undefined) {
      const snapshot = await notebook.readRevisionAsync(request.revision, request.paths);
      let filesValid = true;
      try {
        validateNotebookFiles(snapshot.files, true);
      } catch {
        filesValid = false;
      }
      const pages: FileWorkerStoredNotebookPage[] = [];
      for (const [path, content] of Object.entries(snapshot.files)) {
        const id = path.endsWith('.md') ? path.slice(0, -3) : path;
        pages.push(
          readNotebookPage(id, content, request.ownerKind, scopeSchema, request.ownerScope)
        );
      }
      const answer: FileWorkerStoredNotebook = {
        pages,
        pointerTexts: {},
        metadata: snapshot.metadata,
        navigationIds: pages.map(({ id }) => id).filter(isNavigation),
        filesValid,
      };
      return answer;
    }
    const { entries } = await notebook.inspectRevisionAsync(request.revision);
    const allIds = Object.keys(entries).map((path) => path.slice(0, -3));
    const pageIds = allIds.filter((id) => id === 'index' || !isNavigation(id));
    const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
      pageIds,
      sources: true,
    });
    const pages: FileWorkerStoredNotebookPage[] = [];
    // Retrieval used to validate every candidate page on Main after the parse moved here.
    for (const id of pageIds)
      pages.push(
        readNotebookPage(
          id,
          snapshot.files[`${id}.md`] as string,
          request.ownerKind,
          scopeSchema,
          request.ownerScope
        )
      );
    const answer: FileWorkerStoredNotebook = {
      pages,
      pointerTexts: snapshot.sources ?? {},
      metadata: snapshot.metadata,
      navigationIds: allIds.filter(isNavigation),
    };
    return answer;
  },

  'parse-scope-schema'(request: { readonly scopeSchemaText: string }) {
    // loadNotebookForHead and Source decode used to parse the Scope Schema YAML on Main.
    return parseScopeKnowledgeSchema(request.scopeSchemaText);
  },

  'attribute-notebook-pages'(request: NotebookPageEdits) {
    return attributeNotebookPages(request).catch(() => {
      throw new WorkerTaskError('io_error', 'Notebook page attribution failed.');
    });
  },

  async 'validate-notebook-candidate'(request: {
    readonly checkCredentials?: true;
    readonly ownerScope: KnowledgeOwnerScope;
    readonly pageScopeId?: string;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly candidateFiles: Readonly<Record<string, string>>;
    readonly scopeSchemaText: string;
    readonly registeredSources: Readonly<Record<string, string | null>>;
    readonly resolvedReferences: Readonly<Record<string, readonly string[]>>;
    readonly suppressedPageIds?: readonly string[];
  }) {
    // knowledge.notebook.create used to parse every candidate page on Main; 300 pages held Main ~100 ms.
    const registeredSources = new Map<string, string | null>();
    for (const [id, digest] of Object.entries(request.registeredSources))
      registeredSources.set(id, digest);
    const resolvedReferences = new Map<string, ReadonlySet<string>>();
    for (const [pageId, references] of Object.entries(request.resolvedReferences))
      resolvedReferences.set(pageId, new Set(references));
    const answer: FileWorkerNotebookValidation = await validateNotebookCandidateAsync({
      ownerScope: request.ownerScope,
      ...(request.pageScopeId === undefined ? {} : { pageScopeId: request.pageScopeId }),
      base: { files: request.baseFiles },
      candidate: { files: request.candidateFiles },
      scopeSchemaText: request.scopeSchemaText,
      registeredSources,
      resolvedReferences,
      ...(request.suppressedPageIds === undefined
        ? {}
        : { suppressedPageIds: request.suppressedPageIds }),
    });
    if (request.checkCredentials && answer.errors.length === 0) {
      const reviewRequired = answer.changedPaths.some((path) => {
        const text = request.candidateFiles[path];
        return text !== undefined && pageBytesContainCredentialPattern(text);
      });
      return { ...answer, reviewRequired };
    }
    return answer;
  },

  'validate-memory-candidate'(request: {
    readonly userId: string;
    readonly pageScopeId: string;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly candidateFiles: Readonly<Record<string, string>>;
    readonly scopeSchemaText: string;
    /** Digest of each Source that this memory registers. Pages may cite only these. */
    readonly sourceDigests: ReadonlyMap<string, string>;
    /** Verified personal-conversation Item ids this candidate may cite as `item:<id>`. */
    readonly allowedItemIds?: readonly string[] | undefined;
    readonly suppressedPageIds?: readonly string[] | undefined;
  }) {
    return orRefusal((): FileWorkerNotebookValidation => {
      const { userId, pageScopeId, baseFiles, candidateFiles, scopeSchemaText } = request;
      const changed = Object.fromEntries(
        Object.entries(candidateFiles).filter(([path, content]) => baseFiles[path] !== content)
      );
      const { registeredSources, resolvedReferences } = admitMemoryPageSources(
        changed,
        request.sourceDigests
      );
      const allowed = new Set(request.allowedItemIds);
      for (const [pageId, references] of resolvedReferences) {
        for (const target of references) {
          if (!allowed.has(target.slice('item:'.length)))
            return {
              changedPaths: Object.keys(changed),
              removedPaths: [],
              sourceReferences: [],
              errors: [{ pageId, code: 'source_not_available', target }],
              diagnosticsTruncated: false,
            };
        }
      }
      return validateNotebookCandidate({
        ownerScope: { kind: 'user', userId },
        pageScopeId,
        base: { files: baseFiles },
        candidate: { files: candidateFiles },
        scopeSchemaText,
        registeredSources,
        resolvedReferences,
        ...(request.suppressedPageIds?.length
          ? { suppressedPageIds: request.suppressedPageIds }
          : {}),
      });
    });
  },

  'compute-suppression-impact'(request: {
    readonly action: 'memory.forget' | 'knowledge.notebook.mask' | 'knowledge.server.mask';
    readonly pageId: string;
    readonly lastRevision: string;
    readonly pageDigest: string;
    readonly files: Readonly<Record<string, string>>;
    readonly pageScopeId: string;
  }) {
    return computeSuppressionImpact({
      action: request.action,
      pageId: request.pageId,
      lastRevision: request.lastRevision,
      pageDigest: request.pageDigest,
      files: request.files,
      pageScopeId: request.pageScopeId,
    });
  },

  'remint-knowledge-package'(request: { readonly content: KnowledgePackageContent }) {
    return orRefusal(() => remintKnowledgePackage(request.content));
  },

  async 'measure-derived-tree'(request: {
    readonly root: string;
    /** Creates the root when it is missing. */
    readonly ensure: boolean;
    /** The count stops as soon as it is above this number. */
    readonly stopAfterBytes: number;
  }) {
    if (request.ensure) await makePrivateTreeDirectory(request.root);
    return {
      byteLength: await measureDerivedTreeBytes(
        request.root,
        request.stopAfterBytes,
        DerivedTreeError
      ),
    };
  },

  async 'write-derived-text'(request: {
    readonly directory: string;
    readonly name: string;
    readonly text: string;
    readonly byteLength: number;
    readonly contentDigest: string;
    /** The write stops when the clock is past this time. */
    readonly deadlineAt: number;
  }) {
    await writeDerivedText(request);
    return { ok: true };
  },

  'write-derived-texts': writeDerivedTexts,

  async 'remove-derived-tree'(request: { readonly path: string }) {
    await removePrivateTree(request.path);
    return { ok: true };
  },

  'install-package-files'(request: Parameters<typeof installPackageFilesSync>[0]) {
    return installPackageFilesSync(request);
  },

  'remove-package-files'(request: {
    readonly copied: readonly string[];
    readonly createdDirectories: readonly string[];
  }) {
    const existingDirs = new Set(request.createdDirectories.filter((dir) => existsSync(dir)));
    removeKnowledgePackageFilesSync(request.copied, existingDirs);
    return { ok: true };
  },

  async 'exec-notebook-git'(
    request: {
      readonly repositoryPath: string;
      readonly args: readonly string[];
      readonly input?: string | undefined;
      readonly author: string;
      readonly maxBuffer: number;
      readonly mutating: boolean;
    },
    signal: AbortSignal
  ) {
    if (!request.mutating) signal.throwIfAborted();
    const root = lstatSync(request.repositoryPath, { throwIfNoEntry: false });
    if (root && (!root.isDirectory() || root.isSymbolicLink())) {
      throw new WorkerTaskError('recovery_required', 'Notebook repository root is not canonical.');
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
      `--git-dir=${request.repositoryPath}`,
      ...request.args,
    ];
    try {
      const stdout = await new Promise<Buffer>((resolveStdout, rejectStdout) => {
        const child = execFile(
          'git',
          gitArgs,
          {
            encoding: 'buffer',
            maxBuffer: request.maxBuffer,
            ...(request.mutating ? {} : { signal }),
            env: {
              PATH: process.env.PATH,
              LANG: 'C',
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
              GIT_NO_REPLACE_OBJECTS: '1',
              GIT_AUTHOR_NAME: request.author,
              GIT_AUTHOR_EMAIL: 'openkit',
              GIT_COMMITTER_NAME: 'OpenKit',
              GIT_COMMITTER_EMAIL: 'openkit',
            },
          },
          (error, out) => {
            if (error) rejectStdout(error);
            else resolveStdout(out);
          }
        );
        child.stdin?.on('error', rejectStdout);
        child.stdin?.end(request.input === undefined ? undefined : Buffer.from(request.input));
      });
      return { bytes: new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength) };
    } catch (error) {
      if (!request.mutating) signal.throwIfAborted();
      logRedactedErrorCause('notebook_git_plumbing_failed', error);
      throw new WorkerTaskError('recovery_required', 'Notebook Git plumbing command failed.', {
        cause: error,
      });
    }
  },

  async 'find-notebook-introducing-commits'(
    request: {
      readonly repositoryPath: string;
      readonly revision: string;
      readonly expectedBlobs: Readonly<Record<string, string>>;
    },
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    try {
      const commits = await findIntroducingCommitsStreaming({
        repositoryPath: request.repositoryPath,
        revision: request.revision,
        expectedBlobs: new Map(Object.entries(request.expectedBlobs)),
        signal,
      });
      return { commits: Object.fromEntries(commits) };
    } catch (error) {
      signal.throwIfAborted();
      logRedactedErrorCause('notebook_git_plumbing_failed', error);
      throw new WorkerTaskError('recovery_required', 'Notebook Git history walk failed.', {
        cause: error,
      });
    }
  },

  async 'write-knowledge-package-format'(request: {
    readonly directory: string;
    readonly limits: KnowledgePackageLimits;
    readonly metadata: KnowledgePackageMetadata;
    readonly inlineFiles: readonly {
      readonly path: string;
      readonly content: string;
    }[];
    readonly rawFiles: readonly KnowledgePackageFile[];
    readonly canonicalDirs: readonly string[];
  }) {
    for (const dirPath of request.canonicalDirs) {
      try {
        assertCanonicalDirectory(dirPath);
      } catch (error) {
        logRedactedErrorCause('directory_canonical_check_failed', error);
        throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.', {
          cause: error,
        });
      }
    }
    const metadataDirectory = `${request.directory}-metadata`;
    await createPrivateMetadataDirectory(metadataDirectory);
    try {
      const files: KnowledgePackageFile[] = [];
      for (const item of request.inlineFiles) {
        if (!isKnowledgePackagePath(item.path)) {
          throw new WorkerTaskError('recovery_required', 'Invalid Knowledge package path.');
        }
        const sourcePath = join(metadataDirectory, item.path);
        await writePrivateMetadataText(sourcePath, item.content);
        files.push({
          path: item.path,
          sourcePath,
          contentDigest: `sha256:${sha256Hex(item.content)}`,
          byteLength: Buffer.byteLength(item.content),
        });
      }
      for (const raw of request.rawFiles) {
        files.push(raw);
      }
      const manifest = await writeKnowledgePackageFormat({
        directory: request.directory,
        limits: request.limits,
        files,
        metadata: request.metadata,
      });
      return { manifest };
    } catch (error) {
      if (error instanceof WorkerTaskError) throw error;
      logRedactedErrorCause('knowledge_package_capture_failed', error);
      throw new WorkerTaskError(
        'recovery_required',
        error instanceof Error ? error.message : 'Knowledge package capture failed.',
        { cause: error }
      );
    } finally {
      await removePrivateTree(metadataDirectory).catch(() => undefined);
    }
  },

  async 'verify-knowledge-package-format'(request: {
    readonly directory: string;
    readonly limits: KnowledgePackageLimits;
  }) {
    try {
      const manifest = await verifyKnowledgePackageFormat({
        directory: request.directory,
        limits: request.limits,
      });
      return { manifest };
    } catch (error) {
      const err = error as NodeJS.ErrnoException | null;
      const missingManifest =
        err?.code === 'ENOENT' &&
        typeof err.path === 'string' &&
        resolve(err.path) === resolve(join(request.directory, 'manifest.json'));
      if (!missingManifest && isWorkerLocalStorageFailure(error)) {
        logRedactedErrorCause('knowledge_package_verification_io_failed', error);
        throw new WorkerTaskError(
          'io_error',
          error instanceof Error ? error.message : 'Knowledge package verification I/O failed.',
          { cause: error }
        );
      }
      throw new WorkerTaskError(
        'invalid_request',
        error instanceof Error ? error.message : 'Invalid Knowledge package format.',
        { cause: error }
      );
    }
  },
};
