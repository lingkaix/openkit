import { execFile } from 'node:child_process';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { UserConfigSchema, WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  createPrivateMetadataDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
  removeKnowledgePackageFilesSync,
  removePrivateTree,
  STORAGE_LIMITS,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
  writeCanonicalFileAtomic,
  writePrivateMetadataText,
} from '@openkit/storage';
import { applyEdits, modify } from 'jsonc-parser';
import { parseJsoncObject } from '../config/jsonc.js';
import { creationManagedKnowledgeMount, readKnowledgeMounts } from '../config/knowledge-base.js';
import {
  deleteConfigFileSync,
  listConfigFilesSync,
  readConfigFileSync,
  readConfigTreeSync,
  saveConfigFileSync,
} from '../config/runtime-config-file-ops.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { parseOkfDocument } from '../knowledge/okf.js';
import type {
  FileWorkerErrorCode,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerReply,
  FileWorkerRequest,
} from './file-worker-protocol.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageFile,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from './knowledge-package/format.js';

class WorkerTaskError extends Error {
  constructor(
    public readonly code: FileWorkerErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'WorkerTaskError';
  }
}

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

function syncInstalledFile(filePath: string): void {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Installed Knowledge package original is not a regular file.');
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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

function digestOf(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

function atomicWrite(path: string, content: string | Uint8Array): void {
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
  writeCanonicalFileAtomic(path, content, byteLength, undefined, undefined, 'replace');
}

async function readRegularFileNoFollow(filePath: string, maxBytes?: number): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new WorkerTaskError('not_found', 'File not found.');
    }
    throw new WorkerTaskError('recovery_required', 'File could not be opened safely.');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new WorkerTaskError('recovery_required', 'Target is not a regular file.');
    }
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw new WorkerTaskError('recovery_required', 'File exceeds maximum allowed size.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function handleRequest(request: FileWorkerRequest): Promise<unknown> {
  switch (request.kind) {
    case 'exists':
      return { exists: existsSync(request.path) };

    case 'sync-tree':
      await syncCanonicalTreeAsync(request.path);
      return { ok: true };

    case 'read-text': {
      if (request.optional && !existsSync(request.path)) {
        return { exists: false, text: null };
      }
      const bytes = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { exists: true, text };
      } catch {
        throw new WorkerTaskError('recovery_required', 'File is not valid UTF-8.');
      }
    }

    case 'read-verified': {
      const contentRoot = resolve(request.root);
      if (isAbsolute(request.relativePath)) {
        throw new WorkerTaskError(
          'recovery_required',
          'Relative content path must not be absolute.'
        );
      }
      const filePath = resolve(contentRoot, request.relativePath);
      const rel = relative(contentRoot, filePath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new WorkerTaskError('recovery_required', 'Content path escapes root.');
      }
      const parentDir = dirname(filePath);
      let resolvedRoot: string;
      let resolvedParent: string;
      try {
        [resolvedRoot, resolvedParent] = await Promise.all([
          realpath(contentRoot),
          realpath(parentDir),
        ]);
      } catch {
        throw new WorkerTaskError('recovery_required', 'Content directory cannot be verified.');
      }
      if (resolvedRoot !== contentRoot || resolvedParent !== parentDir) {
        throw new WorkerTaskError('recovery_required', 'Content directory symlink mismatch.');
      }
      const bytes = await readRegularFileNoFollow(
        filePath,
        request.maxBytes ?? STORAGE_LIMITS.contentBytes
      );
      if (
        request.expectedByteLength !== undefined &&
        bytes.byteLength !== request.expectedByteLength
      ) {
        throw new WorkerTaskError('recovery_required', 'Content byte length mismatch.');
      }
      if (request.expectedDigest !== undefined && digestOf(bytes) !== request.expectedDigest) {
        throw new WorkerTaskError('recovery_required', 'Content digest mismatch.');
      }
      return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    }

    case 'write-atomic': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      }
      atomicWrite(request.path, request.bytes);
      if (request.dirSync !== false) {
        syncCanonicalDirectory(targetDir);
      }
      return { byteLength: request.bytes.byteLength, digest: digestOf(request.bytes) };
    }

    case 'write-content-verified': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      }
      if (existsSync(request.path)) {
        const existing = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
        if (digestOf(existing) !== request.expectedDigest) {
          throw new WorkerTaskError(
            'recovery_required',
            'Existing immutable content digest mismatch.'
          );
        }
        return { existed: true, byteLength: existing.byteLength, digest: request.expectedDigest };
      }
      atomicWrite(request.path, request.bytes);
      syncCanonicalDirectory(targetDir);
      return {
        existed: false,
        byteLength: request.bytes.byteLength,
        digest: request.expectedDigest,
      };
    }

    case 'ensure-workspace-kb-config': {
      const { workspaceRoot, workspaceId, workspaceName } = request;
      const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
      const repoPath = join(workspaceRoot, 'knowledge', 'notebook.git');
      if (!existsSync(configPath)) {
        const kbId = allocateEntityId('kb');
        const configDir = dirname(configPath);
        mkdirSync(configDir, { recursive: true, mode: 0o700 });
        const document = writeRetainedV1({
          workspace: {
            name: workspaceName?.trim() || workspaceId,
            defaultKnowledgeBaseId: kbId,
            knowledgeMounts: [creationManagedKnowledgeMount(kbId)],
          },
        });
        atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`);
        syncCanonicalDirectory(configDir);
        return { knowledgeBaseId: kbId };
      }
      const raw = readCanonicalTextFile(configPath);
      const parsed = readRetainedV1(parseJsoncObject(raw, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      const existingId = parsed.workspace.defaultKnowledgeBaseId;
      const existingMounts = parsed.workspace.knowledgeMounts;
      if (existingId !== undefined) {
        const retained = KnowledgeBaseIdSchema.parse(existingId);
        if (existingMounts !== undefined) {
          return { knowledgeBaseId: retained };
        }
        const sourcesRoot = join(workspaceRoot, 'sources');
        const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
        if (existsSync(repoPath) || hasLegacySources) {
          throw new WorkerTaskError(
            'recovery_required',
            'Orphaned Knowledge storage without mounts.'
          );
        }
        const mounted = applyEdits(
          raw,
          modify(raw, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(retained)], {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          })
        );
        readRetainedV1(parseJsoncObject(mounted, configPath), (record) =>
          WorkspaceConfigSchema.parse(record)
        );
        atomicWrite(configPath, mounted);
        syncCanonicalDirectory(dirname(configPath));
        return { knowledgeBaseId: retained };
      }
      const sourcesRoot = join(workspaceRoot, 'sources');
      const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
      if (existsSync(repoPath) || hasLegacySources) {
        throw new WorkerTaskError(
          'recovery_required',
          'Orphaned Knowledge storage without defaultKnowledgeBaseId.'
        );
      }
      const kbId = allocateEntityId('kb');
      const bound = applyEdits(
        raw,
        modify(raw, ['workspace', 'defaultKnowledgeBaseId'], kbId, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      const updated = applyEdits(
        bound,
        modify(bound, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(kbId)], {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      readRetainedV1(parseJsoncObject(updated, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(dirname(configPath));
      return { knowledgeBaseId: kbId };
    }

    case 'search-knowledge-pages': {
      if (!existsSync(request.repoPath)) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const needle = request.query.toLowerCase();
      if (!needle) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const notebook = new KnowledgeNotebook({
        repositoryPath: request.repoPath,
        selectedRevision: request.revision,
      });
      const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
        sources: false,
      });
      const matches: FileWorkerKnowledgeSearchMatch[] = [];
      for (const [pagePath, content] of Object.entries(snapshot.files)) {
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
          typeof parsed.document.frontmatter.openkit_status === 'string' &&
          parsed.document.frontmatter.openkit_status !== 'active'
        ) {
          continue;
        }
        const rawRefs = parsed.document.frontmatter.source_refs;
        if (
          rawRefs !== undefined &&
          (!Array.isArray(rawRefs) || rawRefs.some((entry) => typeof entry !== 'string'))
        ) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace Knowledge page "${pagePath}" has invalid source_refs metadata.`
          );
        }
        const rawTitle =
          typeof parsed.document.frontmatter.title === 'string'
            ? parsed.document.frontmatter.title.trim()
            : '';
        const title = rawTitle || id;
        const body = parsed.document.body;
        if (
          !title.toLowerCase().includes(needle) &&
          !id.toLowerCase().includes(needle) &&
          !body.toLowerCase().includes(needle)
        ) {
          continue;
        }
        const sourceRefs = Array.isArray(rawRefs) ? rawRefs : [];
        matches.push({ id, title, sourceRefs });
      }
      matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { matches };
    }

    case 'config-list':
      return listConfigFilesSync(request.input);

    case 'config-read':
      return readConfigFileSync(request.input);

    case 'config-read-tree':
      return readConfigTreeSync(request.input);

    case 'config-save':
      return saveConfigFileSync(request.input);

    case 'config-delete':
      return deleteConfigFileSync(request.input);

    case 'append-text-durable': {
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        mkdirSync(request.dir, { mode: 0o700 });
      }
      assertCanonicalDirectory(request.dir);
      const targetPath = join(request.dir, request.fileName);
      const flags =
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(targetPath, flags, 0o600);
      try {
        writeSync(fd, request.text, undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncCanonicalDirectory(request.dir);
      return { ok: true };
    }

    case 'read-jsonl-dir': {
      if (!lstatSync(request.parentDir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.dir);
      const pattern = new RegExp(request.filePattern);
      const entries = readdirSync(request.dir, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnits(a.name, b.name)
      );
      const files: Array<{ readonly name: string; readonly text: string }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !pattern.test(entry.name)) {
          throw new WorkerTaskError('recovery_required', 'Unexpected file in durable ledger dir.');
        }
        files.push({
          name: entry.name,
          text: readCanonicalTextFile(join(request.dir, entry.name)),
        });
      }
      return { files };
    }

    case 'user-kb-config': {
      const { configPath, memoryRoot, ensure } = request;
      const readExisting = (): string | null => {
        if (!lstatSync(configPath, { throwIfNoEntry: false })) return null;
        try {
          const parsed = readRetainedV1(
            parseJsoncObject(readCanonicalTextFile(configPath)),
            (val) => UserConfigSchema.parse(val)
          );
          return parsed.defaultKnowledgeBaseId ?? null;
        } catch {
          throw new WorkerTaskError('recovery_required', 'User config is unreadable.');
        }
      };
      const existing = readExisting();
      if (!ensure) {
        return { knowledgeBaseId: existing };
      }
      if (existing) {
        if (!lstatSync(memoryRoot, { throwIfNoEntry: false })) {
          throw new WorkerTaskError('recovery_required', 'Orphaned user Knowledge Base config.');
        }
        return { knowledgeBaseId: KnowledgeBaseIdSchema.parse(existing) };
      }
      const knowledgeBaseId = allocateEntityId('kb');
      const mount = creationManagedKnowledgeMount(knowledgeBaseId);
      const configDir = dirname(configPath);
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const rawText = existsSync(configPath)
        ? readCanonicalTextFile(configPath)
        : `${JSON.stringify(writeRetainedV1({}))}\n`;
      const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
      let updated = applyEdits(
        rawText,
        modify(rawText, ['defaultKnowledgeBaseId'], knowledgeBaseId, options)
      );
      updated = applyEdits(updated, modify(updated, ['knowledgeMounts'], [mount], options));
      readRetainedV1(parseJsoncObject(updated), (value) => UserConfigSchema.parse(value));
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(configDir);
      return { knowledgeBaseId };
    }

    case 'read-workspace-knowledge-mounts': {
      try {
        const mounts = readKnowledgeMounts({
          dataRoot: request.dataRoot,
          scope: { kind: 'workspace', workspaceId: request.workspaceId },
        });
        return { mounts };
      } catch {
        throw new WorkerTaskError(
          'recovery_required',
          'Workspace Knowledge mounts are unreadable.'
        );
      }
    }

    case 'dir-is-empty': {
      const stat = lstatSync(request.path, { throwIfNoEntry: false });
      if (!stat) return { empty: true };
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', 'Target path is not a canonical directory.');
      }
      return { empty: readdirSync(request.path).length === 0 };
    }

    case 'assert-canonical-dirs': {
      for (const dirPath of request.paths) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch {
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.');
        }
      }
      return { ok: true };
    }

    case 'measure-files': {
      const measurements: Array<{ readonly byteLength: number; readonly contentDigest: string }> =
        [];
      for (const filePath of request.paths) {
        try {
          const measured = measureCanonicalFile(filePath);
          measurements.push({
            byteLength: measured.byteLength,
            contentDigest: measured.contentDigest,
          });
        } catch {
          throw new WorkerTaskError('recovery_required', 'File could not be measured safely.');
        }
      }
      return { measurements };
    }

    case 'install-package-files': {
      return installPackageFilesSync(request);
    }

    case 'remove-package-files': {
      const existingDirs = new Set(request.createdDirectories.filter((dir) => existsSync(dir)));
      removeKnowledgePackageFilesSync(request.copied, existingDirs);
      return { ok: true };
    }

    case 'exec-notebook-git': {
      const root = lstatSync(request.repositoryPath, { throwIfNoEntry: false });
      if (root && (!root.isDirectory() || root.isSymbolicLink())) {
        throw new WorkerTaskError(
          'recovery_required',
          'Notebook repository root is not canonical.'
        );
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
      } catch {
        throw new WorkerTaskError('recovery_required', 'Notebook Git plumbing command failed.');
      }
    }

    case 'write-knowledge-package-format': {
      for (const dirPath of request.canonicalDirs) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch {
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.');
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
        throw new WorkerTaskError(
          'recovery_required',
          error instanceof Error ? error.message : 'Knowledge package capture failed.'
        );
      } finally {
        await removePrivateTree(metadataDirectory).catch(() => undefined);
      }
    }

    case 'verify-knowledge-package-format': {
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
          throw new WorkerTaskError(
            'io_error',
            error instanceof Error ? error.message : 'Knowledge package verification I/O failed.'
          );
        }
        throw new WorkerTaskError(
          'invalid_request',
          error instanceof Error ? error.message : 'Invalid Knowledge package format.'
        );
      }
    }
  }
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (message: FileWorkerRequest) => {
    void handleRequest(message)
      .then((value) => {
        const reply: FileWorkerReply = { id: message.id, ok: true, value };
        port.postMessage(reply);
      })
      .catch((error: unknown) => {
        const reply: FileWorkerReply =
          error instanceof WorkerTaskError
            ? { id: message.id, ok: false, code: error.code, message: error.message }
            : {
                id: message.id,
                ok: false,
                code: 'io_error',
                message: error instanceof Error ? error.message : 'File worker operation failed.',
              };
        port.postMessage(reply);
      });
  });
}
