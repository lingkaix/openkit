import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, readdirSync } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  type HumanAttentionRow,
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  type KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  type KNOWLEDGE_OPERATION_DEFINITIONS,
  KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS,
  KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES,
  KnowledgeManagerDraftProposalResponseSchema,
  KnowledgeNotebookDiffResponseSchema,
  KnowledgeNotebookHistoryResponseSchema,
  ListKnowledgeNotebookResponseSchema,
  ListKnowledgeSourcesResponseSchema,
  type ReadKnowledgeProposalRequest,
  type ReadKnowledgeProposalResponse,
  ReadKnowledgeProposalResponseSchema,
  ReadKnowledgeSourceResponseSchema,
  RegisterKnowledgeSourceResponseSchema,
  RestoreKnowledgeNotebookResponseSchema,
  ReverseKnowledgeProposalResponseSchema,
  SubmitKnowledgeProposalDecisionResponseSchema,
  UpdateKnowledgeNotebookResponseSchema,
} from '@openkit/app-api-schemas';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  KnowledgeBaseIdSchema,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
  parseReferenceUri,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  ensureCanonicalDirectory,
  readCanonicalTextFile,
  STORAGE_LIMITS,
  type StorageContent,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
} from '@openkit/storage';
import { applyEdits, modify } from 'jsonc-parser';
import { z } from 'zod';
import type { AttentionSource } from '../attention.js';
import { prepareAuditEvent } from '../audit-events.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { creationManagedKnowledgeMount } from '../config/knowledge-base.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type KnowledgeItemVisibility,
  type KnowledgeThreadVisibility,
  type KnowledgeTurnVisibility,
  knowledgeStorageOperations,
} from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import {
  type ControlKnowledgeHead,
  type ControlKnowledgeProposal,
  deriveKnowledgeReviewId,
  deriveKnowledgeSourceId,
  type KnowledgeProposalRecord,
  type KnowledgeProposalReviewRecord,
  knowledgeProposalId,
  parseKnowledgeProposalDocumentMetadata,
  serializeKnowledgeProposalRecord,
} from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
} from './notebook.js';
import {
  pageDigest,
  pinnedNotebookPage,
  validateNotebookCandidate,
} from './notebook-validation.js';
import {
  attributedNotebookPageBytes,
  createDefaultScopeKnowledgeSchemaText,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
} from './okf.js';
import {
  assertSourcePointerEdit,
  decodeSourcePointer,
  type SourcePointer,
  serializeSourcePointer,
} from './source-pointers.js';

/** Core Workspace Knowledge operations registered by this service. */
type CoreKnowledgeHandlers = Pick<
  FamilyImplementations<typeof KNOWLEDGE_OPERATION_DEFINITIONS>,
  | 'knowledge.source.register'
  | 'knowledge.source.read'
  | 'knowledge.source.list'
  | 'knowledge.proposal.draft'
  | 'knowledge.proposal.read'
  | 'knowledge.proposal.decide'
  | 'knowledge.proposal.reverse'
> &
  Pick<
    FamilyImplementations<typeof KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS>,
    | 'knowledge.notebook.list'
    | 'knowledge.notebook.create'
    | 'knowledge.notebook.update'
    | 'knowledge.notebook.delete'
    | 'knowledge.notebook.history'
    | 'knowledge.notebook.diff'
    | 'knowledge.notebook.restore'
  >;

const workspaceKnowledgeGates = new Map<string, Promise<void>>();

/** Serializes in-process Knowledge mutations for one `(dataRoot, workspaceId)` pair. */
export async function withWorkspaceKnowledgeGate<T>(
  dataRoot: string,
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = `${resolve(dataRoot)}\0${workspaceId}`;
  const prior = workspaceKnowledgeGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = prior.then(() => current);
  workspaceKnowledgeGates.set(key, chained);
  await prior;
  try {
    return await fn();
  } finally {
    release();
    if (workspaceKnowledgeGates.get(key) === chained) {
      workspaceKnowledgeGates.delete(key);
    }
  }
}

function sha256Digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function workspaceRootPath(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
}

function knowledgeRootPath(workspaceRoot: string): string {
  return join(workspaceRoot, 'knowledge');
}

function notebookRepoPath(workspaceRoot: string): string {
  return join(knowledgeRootPath(workspaceRoot), 'notebook.git');
}

function managerCallerKind(
  context: AdmittedOperationContext
): 'assistant' | 'task-mode' | 'app-api' {
  if (context.kind === 'coordinator' || context.kind === 'worker') return 'task-mode';
  return 'app-api';
}

function boundedNotebookDiff(
  changes: { path: string; before: string | null; after: string | null }[],
  requireComplete: boolean
): {
  readonly truncated: boolean;
  readonly changes: { path: string; before: string | null; after: string | null }[];
} {
  const bytes = changes.reduce(
    (size, { before, after }) =>
      size + Buffer.byteLength(before ?? '') + Buffer.byteLength(after ?? ''),
    0
  );
  const truncated = bytes > KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES;
  if (truncated && requireComplete) {
    throw new OperationError(
      'invalid_request',
      'Selected Notebook diff exceeds the 64 KiB display limit. Select fewer pages.',
      400
    );
  }
  let remaining = KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES;
  const prefix = (text: string | null): string | null => {
    if (text === null) return null;
    const buf = Buffer.from(text);
    let end = Math.min(buf.length, remaining);
    while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
    remaining -= end;
    return buf.subarray(0, end).toString('utf8');
  };
  return {
    truncated,
    changes: truncated
      ? changes.map(({ path, before, after }) => ({
          path,
          before: prefix(before),
          after: prefix(after),
        }))
      : changes,
  };
}

function projectKnowledgeProposalPreview(
  tuple: Pick<
    ReadKnowledgeProposalResponse,
    'proposalId' | 'proposalDigest' | 'baseRevision' | 'candidateRevision' | 'paths'
  >,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  input: Pick<ReadKnowledgeProposalRequest, 'path' | 'offset'>
): ReadKnowledgeProposalResponse {
  const paths = tuple.paths;
  if (input.path === undefined) return ReadKnowledgeProposalResponseSchema.parse(tuple);
  if (!paths.includes(input.path)) {
    throw new OperationError('invalid_request', 'Path is not in the saved Proposal.', 400);
  }
  const oldText = before[input.path] === undefined ? null : Array.from(before[input.path]!);
  const newText = after[input.path] === undefined ? null : Array.from(after[input.path]!);
  const offset = input.offset;
  const maximum = Math.max(oldText?.length ?? 0, newText?.length ?? 0);
  if (offset > maximum) {
    throw new OperationError('invalid_request', 'Proposal offset exceeds both versions.', 400);
  }
  let end = offset + Math.min(KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS / 2, maximum - offset);
  let response: ReadKnowledgeProposalResponse;
  do {
    response = {
      ...tuple,
      path: input.path,
      before: oldText === null ? null : oldText.slice(offset, end).join(''),
      after: newText === null ? null : newText.slice(offset, end).join(''),
      nextOffset: end < maximum ? end : null,
    };
    if (Buffer.byteLength(JSON.stringify(response)) < KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES) {
      break;
    }
    end = offset + Math.floor((end - offset) / 2);
    if (end === offset) {
      throw new OperationError(
        'invalid_request',
        'Proposal inventory exceeds the preview response bound.',
        400
      );
    }
  } while (end > offset);
  return ReadKnowledgeProposalResponseSchema.parse(response);
}

export function mapKnowledgeError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof IdempotencyKeyConflictError) {
    throw new OperationError(
      'idempotency_key_conflict',
      'The requestId was already used for different command input.',
      409,
      { cause: error }
    );
  }
  if (error instanceof StorageOperationRefusalError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof ControlStoreWorkerError) {
    if (error.code === 'busy') {
      throw new OperationError('knowledge_storage_busy', 'Knowledge storage is busy.', 503, {
        cause: error,
      });
    }
    throw new OperationError(
      'recovery_required',
      'Knowledge storage is unavailable.',
      error.code === 'integrity' || error.code === 'unavailable' ? 503 : 409,
      { cause: error }
    );
  }
  if (error instanceof NotebookError) {
    if (error.code === 'invalid_request') {
      throw new OperationError(
        'invalid_request',
        'Invalid Knowledge Notebook request.',
        400,
        error.diagnostics
          ? { cause: error, details: { diagnostics: error.diagnostics } }
          : { cause: error }
      );
    }
    if (error.code === 'conflict') {
      throw new OperationError(
        'conflict',
        'Knowledge Notebook revision conflict.',
        409,
        error.currentRevision
          ? { cause: error, details: { currentRevision: error.currentRevision } }
          : { cause: error }
      );
    }
    if (error.code === 'review_required') {
      throw new OperationError(
        'review_required',
        'Knowledge Notebook edit requires human review.',
        409,
        { cause: error }
      );
    }
    throw new OperationError(
      'recovery_required',
      'Knowledge Notebook storage requires recovery.',
      503,
      {
        cause: error,
      }
    );
  }
  if (error instanceof z.ZodError) {
    throw new OperationError('invalid_request', 'Invalid Knowledge request payload.', 400, {
      cause: error,
    });
  }
  throw new OperationError('recovery_required', 'Knowledge operation failed.', 503, {
    cause: error,
  });
}

async function readVerifiedContentFileAsync(
  workspaceRoot: string,
  content: StorageContent
): Promise<string> {
  const contentRoot = resolve(join(knowledgeRootPath(workspaceRoot), 'content'));
  const relPath = content.reference.locator.path;
  if (isAbsolute(relPath)) throw new NotebookError('recovery_required');
  const filePath = resolve(contentRoot, relPath);
  const rel = relative(contentRoot, filePath);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new NotebookError('recovery_required');
  const parentDir = dirname(filePath);
  const [resolvedRoot, resolvedParent] = await Promise.all([
    realpath(contentRoot),
    realpath(parentDir),
  ]);
  if (resolvedRoot !== contentRoot || resolvedParent !== parentDir) {
    throw new NotebookError('recovery_required');
  }
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let bytes: Buffer;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size !== content.byteLength) {
      throw new NotebookError('recovery_required');
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.byteLength !== content.byteLength) throw new NotebookError('recovery_required');
  if (sha256Digest(bytes) !== content.reference.contentDigest) {
    throw new NotebookError('recovery_required');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

export async function writeImmutableContentFileAsync(
  workspaceRoot: string,
  knowledgeBaseId: string,
  workspaceId: string,
  bytes: Buffer,
  mediaType: string
): Promise<StorageContent> {
  if (bytes.byteLength > STORAGE_LIMITS.contentBytes) {
    throw new NotebookError('invalid_request');
  }
  const digest = sha256Digest(bytes);
  const hex = digest.slice('sha256:'.length);
  const relPath = `sha256/${hex}`;
  const contentRoot = resolve(join(knowledgeRootPath(workspaceRoot), 'content'));
  const targetDir = join(contentRoot, 'sha256');
  const targetFile = join(contentRoot, relPath);
  await mkdir(targetDir, { recursive: true });
  if (existsSync(targetFile)) {
    const handle = await open(
      targetFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const existing = await handle.readFile();
      if (sha256Digest(existing) !== digest) {
        throw new NotebookError('recovery_required');
      }
    } finally {
      await handle.close();
    }
  } else {
    writeFileAtomic(targetFile, bytes);
    syncCanonicalDirectory(targetDir);
  }
  return {
    reference: KnowledgeContentReferenceSchema.parse({
      knowledgeBaseId,
      contentDigest: digest,
      range: null,
      availability: 'available',
      locator: {
        ownerScope: { kind: 'workspace', workspaceId },
        mount: 'managed',
        path: relPath,
      },
    }),
    byteLength: bytes.byteLength,
    mediaType,
  };
}

async function ensureWorkspaceConfigKnowledgeBaseId(
  dataRoot: string,
  workspaceId: string,
  workspaceName: string | null
): Promise<string> {
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
  if (!existsSync(configPath)) {
    const kbId = allocateEntityId('kb');
    const configDir = dirname(configPath);
    await mkdir(configDir, { recursive: true });
    const document = writeRetainedV1({
      workspace: {
        name: workspaceName?.trim() || workspaceId,
        defaultKnowledgeBaseId: kbId,
        knowledgeMounts: [creationManagedKnowledgeMount(kbId)],
      },
    });
    writeFileAtomic(configPath, `${JSON.stringify(document, null, 2)}\n`);
    syncCanonicalDirectory(configDir);
    return kbId;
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
      return retained;
    }
    const sourcesRoot = join(workspaceRoot, 'sources');
    const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
    if (existsSync(notebookRepoPath(workspaceRoot)) || hasLegacySources) {
      throw new NotebookError('recovery_required');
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
    writeFileAtomic(configPath, mounted);
    syncCanonicalDirectory(dirname(configPath));
    return retained;
  }
  const sourcesRoot = join(workspaceRoot, 'sources');
  const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
  if (existsSync(notebookRepoPath(workspaceRoot)) || hasLegacySources) {
    throw new NotebookError('recovery_required');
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
  writeFileAtomic(configPath, updated);
  syncCanonicalDirectory(dirname(configPath));
  return kbId;
}

export async function readHeadOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  options?: {
    readonly knowledgeBaseId?: string | undefined;
    readonly checkThreadIds?: readonly string[] | undefined;
    readonly checkTurnIds?: readonly string[] | undefined;
    readonly checkItemIds?: readonly string[] | undefined;
    readonly receiptCheck?: {
      readonly commandName: string;
      readonly requestId: string;
      readonly scope: Readonly<Record<string, unknown>>;
      readonly semanticInput: Readonly<Record<string, unknown>>;
    };
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: options?.signal,
  });
  return getCoreStorageClient(dataRoot).read(
    target,
    knowledgeStorageOperations.ops.headRead,
    {
      workspaceId,
      caller,
      ...(options?.knowledgeBaseId ? { knowledgeBaseId: options.knowledgeBaseId } : {}),
      ...(options?.checkThreadIds?.length ? { checkThreadIds: [...options.checkThreadIds] } : {}),
      ...(options?.checkTurnIds?.length ? { checkTurnIds: [...options.checkTurnIds] } : {}),
      ...(options?.checkItemIds?.length ? { checkItemIds: [...options.checkItemIds] } : {}),
      ...(options?.receiptCheck ? { receiptCheck: options.receiptCheck } : {}),
    },
    { signal: options?.signal }
  );
}

/**
 * Lazily initializes a Workspace's Knowledge Base and empty Git Notebook ONLY when SQLite confirms
 * no head exists AND no orphaned `notebook.git` directory exists on disk.
 */
export async function ensureWorkspaceKnowledgeInitialized(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  workspaceName: string | null,
  signal?: AbortSignal
): Promise<ControlKnowledgeHead> {
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const repoPath = notebookRepoPath(workspaceRoot);
  if (existsSync(repoPath)) {
    // Orphaned Git repository without a SQLite head row fails closed (never reconstructed silently).
    throw new NotebookError('recovery_required');
  }
  const writeTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
  const knowledgeBaseId = await ensureWorkspaceConfigKnowledgeBaseId(
    dataRoot,
    workspaceId,
    workspaceName
  );
  const now = new Date().toISOString();
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(now);
  const schemaContent = await writeImmutableContentFileAsync(
    workspaceRoot,
    knowledgeBaseId,
    workspaceId,
    Buffer.from(scopeSchemaText, 'utf8'),
    'text/yaml'
  );
  const schemaProjectionPath = join(
    knowledgeRootPath(workspaceRoot),
    'schema',
    'scope-schema.yaml'
  );
  await mkdir(dirname(schemaProjectionPath), { recursive: true });
  writeFileAtomic(schemaProjectionPath, scopeSchemaText);
  syncCanonicalDirectory(dirname(schemaProjectionPath));

  const requestId = randomUUID();
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const authority = {
    kind: 'direct' as const,
    instructionReference: `knowledge.notebook.initialize:${requestId}`,
  };
  const producer = {
    kind: 'system' as const,
    id: 'notebook-initializer',
    responsibleUserId: null,
  };
  const files = { 'index.md': DEFAULT_NOTEBOOK_INDEX };
  const inputDigest = `sha256:${sha256CanonicalJson({ ownerScope, files, sourcePointers: {}, authority })}`;
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  const initialRevision = await notebook.prepareInitialRevision(
    {
      files,
      metadata: {
        summary: 'Initialize Workspace notebook',
        changeRequest: { requestId, inputDigest },
        producer,
        authority,
        sourceReferences: [],
        externallyInfluenced: false,
      },
    },
    'async'
  );
  await syncCanonicalTreeAsync(repoPath);

  const initialHead: ControlKnowledgeHead = {
    workspaceId,
    knowledgeBaseId,
    notebookCommit: initialRevision,
    schemaContent,
  };
  const evidence: KnowledgeNotebookAdmission = {
    ownerScope,
    requestId,
    inputDigest,
    baseRevision: null,
    candidateRevision: initialRevision,
    producer,
    authority,
    sourceReferences: [],
  };
  const audits = ['knowledge.notebook.admit', 'knowledge.notebook.initialize'].map((action) =>
    prepareAuditEvent({
      workspaceId,
      requestId,
      actor: producer,
      category: 'knowledge',
      action,
      outcome: 'succeeded',
      resource: `knowledge-notebook:${initialRevision}`,
      notebookAdmission: evidence,
      summary: 'Initial notebook publication evidence retained.',
    })
  );
  const committed = await getCoreStorageClient(dataRoot).write(
    writeTarget,
    knowledgeStorageOperations.ops.headInit,
    {
      workspaceId,
      caller,
      head: initialHead,
      audits,
    },
    { signal }
  );
  const finalNotebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: committed.value.head.notebookCommit,
  });
  await finalNotebook
    .syncPublishedRefAsync(committed.value.head.notebookCommit)
    .catch(() => undefined);
  return committed.value.head;
}

export interface LoadedWorkspaceNotebook {
  readonly workspaceRoot: string;
  readonly head: ControlKnowledgeHead;
  readonly scopeSchemaText: string;
  readonly notebook: KnowledgeNotebook;
}

export async function loadNotebookForHead(
  workspaceRoot: string,
  head: ControlKnowledgeHead
): Promise<LoadedWorkspaceNotebook> {
  const scopeSchemaText = await readVerifiedContentFileAsync(workspaceRoot, head.schemaContent);
  const parsedSchema = parseScopeKnowledgeSchema(scopeSchemaText);
  if (!parsedSchema.ok) throw new NotebookError('recovery_required');
  const notebook = new KnowledgeNotebook({
    repositoryPath: notebookRepoPath(workspaceRoot),
    selectedRevision: head.notebookCommit,
  });
  return { workspaceRoot, head, scopeSchemaText, notebook };
}

export function decodeWorkspaceSourcePointers(
  workspaceId: string,
  head: ControlKnowledgeHead,
  scopeSchemaText: string,
  rawPointers: Readonly<Record<string, string>>
): Map<string, SourcePointer> {
  const result = new Map<string, SourcePointer>();
  for (const [id, content] of Object.entries(rawPointers)) {
    result.set(
      id,
      decodeSourcePointer({
        ownerScope: { kind: 'workspace', workspaceId },
        knowledgeBaseId: head.knowledgeBaseId,
        scopeSchemaText,
        id,
        content,
      })
    );
  }
  return result;
}

export function isSourceLineageReadable(
  pointer: SourcePointer,
  threads: Readonly<Record<string, KnowledgeThreadVisibility>>,
  turns: Readonly<Record<string, KnowledgeTurnVisibility>>
): boolean {
  if (pointer.source.originatingThreadId !== null) {
    const t = threads[pointer.source.originatingThreadId];
    if (!t || !t.exists || !t.readable) return false;
  }
  if (pointer.source.originatingTurnId !== null) {
    const turn = turns[pointer.source.originatingTurnId];
    if (!turn || !turn.exists || !turn.readable) return false;
  }
  return true;
}

export async function checkSourcesLineageVisibility(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  pointers: Iterable<SourcePointer>,
  signal?: AbortSignal
): Promise<{
  readonly threads: Readonly<Record<string, KnowledgeThreadVisibility>>;
  readonly turns: Readonly<Record<string, KnowledgeTurnVisibility>>;
}> {
  const threadIds = new Set<string>();
  const turnIds = new Set<string>();
  for (const pointer of pointers) {
    if (pointer.source.originatingThreadId !== null)
      threadIds.add(pointer.source.originatingThreadId);
    if (pointer.source.originatingTurnId !== null) turnIds.add(pointer.source.originatingTurnId);
  }
  if (threadIds.size === 0 && turnIds.size === 0) {
    return { threads: {}, turns: {} };
  }
  const checked = await readHeadOffMain(dataRoot, workspaceId, caller, {
    checkThreadIds: [...threadIds],
    checkTurnIds: [...turnIds],
    signal,
  });
  return { threads: checked.threads, turns: checked.turns };
}

function projectPublicSource(workspaceId: string, pointer: SourcePointer) {
  return {
    ...pointer.source,
    workspaceId,
  };
}

export function extractPageSourceRefs(path: string, content: string): readonly string[] {
  const parsed = parseOkfDocument({ path, content });
  if (!parsed.ok) return [];
  const refs = parsed.document.frontmatter.source_refs;
  if (!Array.isArray(refs)) return [];
  return refs.filter((entry): entry is string => typeof entry === 'string');
}

async function resolveReferenceChecks(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly pageScopeId: string;
  readonly filesForPins: Readonly<Record<string, string>>;
  readonly readableSources: ReadonlyMap<string, string>;
  readonly referencesByPage: ReadonlyMap<string, readonly string[]>;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly resolvedReferences: Map<string, ReadonlySet<string>>;
  readonly hasWorkHistoryRefs: boolean;
  readonly invalidReferences: string[];
}> {
  const turnIds = new Set<string>();
  const itemIds = new Set<string>();
  for (const refs of input.referencesByPage.values()) {
    for (const ref of refs) {
      if (ref.startsWith('turn:')) turnIds.add(ref.slice('turn:'.length));
      else if (ref.startsWith('item:')) itemIds.add(ref.slice('item:'.length));
    }
  }
  let turns: Readonly<Record<string, KnowledgeTurnVisibility>> = {};
  let items: Readonly<Record<string, KnowledgeItemVisibility>> = {};
  if (turnIds.size > 0 || itemIds.size > 0) {
    const checked = await readHeadOffMain(input.dataRoot, input.workspaceId, input.caller, {
      checkTurnIds: [...turnIds],
      checkItemIds: [...itemIds],
      signal: input.signal,
    });
    turns = checked.turns;
    items = checked.items;
  }

  const resolvedReferences = new Map<string, ReadonlySet<string>>();
  const invalidReferences: string[] = [];
  let hasWorkHistoryRefs = false;

  for (const [pageId, refs] of input.referencesByPage) {
    const resolved = new Set<string>();
    for (const ref of refs) {
      if (ref.startsWith('source:')) {
        const match = /^source:([^@]+)@(sha256:[a-f0-9]{64})$/.exec(ref);
        if (!match || input.readableSources.get(match[1]!) !== match[2]) {
          invalidReferences.push(ref);
        }
        continue;
      }
      if (ref.startsWith('turn:')) {
        const id = ref.slice('turn:'.length);
        const t = turns[id];
        if (t?.exists && t.readable) {
          resolved.add(ref);
          hasWorkHistoryRefs = true;
        } else {
          invalidReferences.push(ref);
        }
        continue;
      }
      if (ref.startsWith('item:')) {
        const id = ref.slice('item:'.length);
        const item = items[id];
        if (item?.exists && item.readable) {
          resolved.add(ref);
          hasWorkHistoryRefs = true;
        } else {
          invalidReferences.push(ref);
        }
        continue;
      }
      if (ref.startsWith('context-package:')) {
        resolved.add(ref);
        hasWorkHistoryRefs = true;
        continue;
      }
      const parsedUri = parseReferenceUri(ref);
      if (parsedUri) {
        try {
          if (pinnedNotebookPage(ref, input.filesForPins, input.pageScopeId) !== null) {
            resolved.add(ref);
          } else {
            invalidReferences.push(ref);
          }
        } catch {
          invalidReferences.push(ref);
        }
      }
    }
    resolvedReferences.set(pageId, resolved);
  }
  return { resolvedReferences, hasWorkHistoryRefs, invalidReferences };
}

async function projectCommittedNotebookPublication(input: {
  readonly notebook: KnowledgeNotebook;
  readonly workspaceId: string;
  readonly operation:
    | 'knowledge.notebook.create'
    | 'knowledge.notebook.update'
    | 'knowledge.notebook.delete'
    | 'knowledge.notebook.restore';
  readonly requestId: string;
  readonly baseRevision: string;
  readonly notebookRevision: string;
}) {
  const before = await input.notebook.readContentAsync(input.baseRevision);
  const after = await input.notebook.readContentAsync(input.notebookRevision);
  const changedPageIds = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => !path.startsWith('@sources/') && before[path] !== after[path])
    .map((path) => path.slice(0, -3))
    .sort();
  return {
    outcome: 'published' as const,
    ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
    baseRevision: input.baseRevision,
    notebookRevision: input.notebookRevision,
    changedPageIds,
    receiptRef: {
      operation: input.operation,
      requestId: input.requestId,
      ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
    },
  };
}

function projectProposalApplication(
  proposal: ControlKnowledgeProposal,
  review: KnowledgeProposalReviewRecord
) {
  if (review.decision !== 'accepted') return null;
  return {
    ...('knowledgePageId' in proposal.target
      ? { knowledgePageId: proposal.target.knowledgePageId }
      : { changedPageIds: [...proposal.target.changedPageIds] }),
    contentDigest: proposal.contentDigest,
    present: true,
    notebookRevision: proposal.candidateRevision,
  };
}

/** Creates the 14 Core Workspace Knowledge operations on the shared off-Main storage path. */
export function createKnowledgeOperationImplementations(dependencies: {
  readonly dataRoot: string;
}): CoreKnowledgeHandlers {
  const { dataRoot } = dependencies;

  async function publishNotebookEdit(input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly baseRevision: string;
    readonly summary: string;
    readonly operation:
      | 'knowledge.notebook.create'
      | 'knowledge.notebook.update'
      | 'knowledge.notebook.delete'
      | 'knowledge.notebook.restore';
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly context: AdmittedOperationContext;
    readonly computeChanges: (loaded: {
      readonly head: ControlKnowledgeHead;
      readonly scopeSchemaText: string;
      readonly notebook: KnowledgeNotebook;
      readonly baseFiles: Readonly<Record<string, string>>;
      readonly readableSourcePointers: ReadonlyMap<string, SourcePointer>;
    }) => Promise<Readonly<Record<string, string | null>>>;
  }) {
    const { workspaceId, requestId, baseRevision, summary, operation, semanticInput, context } =
      input;
    const actor = context.actorRef;
    const ownerScope = { kind: 'workspace' as const, workspaceId };
    const receiptScope = { workspaceId, actorId: actor.id };

    return withWorkspaceKnowledgeGate(dataRoot, workspaceId, async () => {
      const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
        receiptCheck: { commandName: operation, requestId, scope: receiptScope, semanticInput },
        signal: context.signal,
      });
      if (readRes.receipt.status === 'conflict') {
        throw new IdempotencyKeyConflictError();
      }
      if (readRes.receipt.status === 'match') {
        if (!readRes.head) throw new NotebookError('recovery_required');
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, workspaceId),
          readRes.head
        );
        return projectCommittedNotebookPublication({
          notebook: loaded.notebook,
          workspaceId,
          operation,
          requestId,
          baseRevision,
          notebookRevision: readRes.receipt.responseId,
        });
      }
      if (!readRes.head || readRes.head.notebookCommit !== baseRevision) {
        throw new NotebookError('conflict', readRes.head?.notebookCommit);
      }

      const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
      const loaded = await loadNotebookForHead(workspaceRoot, readRes.head);
      const baseFiles = await loaded.notebook.readContentAsync(baseRevision);
      const rawSources = await loaded.notebook.readSourcePointersAsync(baseRevision);
      const allPointers = decodeWorkspaceSourcePointers(
        workspaceId,
        loaded.head,
        loaded.scopeSchemaText,
        rawSources
      );
      const lineage = await checkSourcesLineageVisibility(
        dataRoot,
        workspaceId,
        context.caller,
        allPointers.values(),
        context.signal
      );
      const readablePointers = new Map<string, SourcePointer>();
      const readableSourceDigests = new Map<string, string>();
      for (const [id, pointer] of allPointers) {
        if (isSourceLineageReadable(pointer, lineage.threads, lineage.turns)) {
          readablePointers.set(id, pointer);
          readableSourceDigests.set(id, pointer.source.contentDigest);
        }
      }

      const rawChanges = await input.computeChanges({
        head: loaded.head,
        scopeSchemaText: loaded.scopeSchemaText,
        notebook: loaded.notebook,
        baseFiles,
        readableSourcePointers: readablePointers,
      });

      const normalizedChanges: Record<string, string | null> = Object.create(null);
      const candidateFiles: Record<string, string> = { ...baseFiles };
      const referencesByPage = new Map<string, readonly string[]>();

      for (const [path, content] of Object.entries(rawChanges)) {
        if (content === null) {
          normalizedChanges[path] = null;
          delete candidateFiles[path];
          continue;
        }
        if (path.startsWith('@sources/')) {
          const sourceId = path.slice('@sources/'.length, -3);
          if (!readablePointers.has(sourceId) || baseFiles[path] === undefined) {
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              'Knowledge Source is unavailable.',
              WORKSPACE_ACCESS_DENIED.status
            );
          }
          assertSourcePointerEdit(baseFiles[path]!, content);
          normalizedChanges[path] = content;
          candidateFiles[path] = content;
          continue;
        }
        const normalized = attributedNotebookPageBytes(path, content, ownerScope, 'user-authored');
        normalizedChanges[path] = normalized;
        candidateFiles[path] = normalized;
        referencesByPage.set(path.slice(0, -3), extractPageSourceRefs(path, normalized));
      }

      const pageScopeId = `page/workspace/${workspaceId}/${loaded.head.knowledgeBaseId}`;
      const refCheck = await resolveReferenceChecks({
        dataRoot,
        workspaceId,
        caller: context.caller,
        pageScopeId,
        filesForPins: candidateFiles,
        readableSources: readableSourceDigests,
        referencesByPage,
        signal: context.signal,
      });
      if (refCheck.invalidReferences.length > 0) {
        throw new NotebookError('invalid_request');
      }

      const validation = validateNotebookCandidate({
        ownerScope,
        pageScopeId,
        base: { files: baseFiles },
        candidate: { files: candidateFiles },
        scopeSchemaText: loaded.scopeSchemaText,
        registeredSources: readableSourceDigests,
        resolvedReferences: refCheck.resolvedReferences,
      });
      if (validation.errors.length > 0) {
        throw new NotebookError(
          'invalid_request',
          undefined,
          validation.errors.map(({ code }) => code)
        );
      }

      for (const path of validation.changedPaths) {
        const text = candidateFiles[path];
        if (text !== undefined && pageBytesContainCredentialPattern(text)) {
          throw new NotebookError('review_required');
        }
      }

      const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
      const authority: NotebookCommitMetadata['authority'] = {
        kind: 'direct',
        instructionReference: `${operation}:${requestId}`,
      };
      const metadata: NotebookCommitMetadata = {
        summary,
        changeRequest: { requestId, inputDigest },
        producer: actor,
        authority,
        sourceReferences: [...validation.sourceReferences],
        externallyInfluenced: false,
      };

      const candidateRevision = await loaded.notebook.prepareAsync({
        baseRevision,
        changes: normalizedChanges,
        metadata,
      });
      await loaded.notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
      await syncCanonicalTreeAsync(notebookRepoPath(workspaceRoot));

      const nextHead: ControlKnowledgeHead = {
        ...loaded.head,
        notebookCommit: candidateRevision,
      };
      const evidence: KnowledgeNotebookAdmission = {
        ownerScope,
        requestId,
        inputDigest,
        baseRevision,
        candidateRevision,
        producer: actor,
        authority,
        sourceReferences: [...validation.sourceReferences],
      };
      const audits = ['knowledge.notebook.admit', operation].map((action) =>
        prepareAuditEvent({
          workspaceId,
          requestId,
          actor,
          category: 'knowledge',
          action,
          outcome: 'succeeded',
          resource: `knowledge-notebook:${candidateRevision}`,
          notebookAdmission: evidence,
          summary: 'Notebook publication evidence retained.',
        })
      );

      const writeOp =
        operation === 'knowledge.notebook.create'
          ? knowledgeStorageOperations.ops.notebookCreateCommit
          : operation === 'knowledge.notebook.update'
            ? knowledgeStorageOperations.ops.notebookUpdateCommit
            : operation === 'knowledge.notebook.delete'
              ? knowledgeStorageOperations.ops.notebookDeleteCommit
              : knowledgeStorageOperations.ops.notebookRestoreCommit;

      const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
        access: 'write',
        signal: context.signal,
      });
      const committed = await getCoreStorageClient(dataRoot).write(
        writeTarget,
        writeOp,
        {
          workspaceId,
          caller: context.caller,
          requestId,
          actor,
          expectedHead: loaded.head,
          nextHead,
          semanticInput,
          audits,
        },
        { signal: context.signal }
      );
      await loaded.notebook
        .syncPublishedRefAsync(committed.value.notebookRevision)
        .catch(() => undefined);

      return projectCommittedNotebookPublication({
        notebook: new KnowledgeNotebook({
          repositoryPath: notebookRepoPath(workspaceRoot),
          selectedRevision: committed.value.notebookRevision,
        }),
        workspaceId,
        operation,
        requestId,
        baseRevision,
        notebookRevision: committed.value.notebookRevision,
      });
    });
  }

  return {
    'knowledge.source.register': async (input, context) => {
      try {
        const { workspaceId, requestId } = input;
        const actor = context.actorRef;
        if (actor.kind !== 'user' && actor.kind !== 'agent' && actor.kind !== 'integration') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Knowledge Source publication denied.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const rawBytes = Buffer.from(input.content, 'utf8');
        if (rawBytes.byteLength > STORAGE_LIMITS.contentBytes) {
          throw new NotebookError('invalid_request');
        }
        const contentDigest = sha256Digest(rawBytes);
        const sourceId = deriveKnowledgeSourceId(workspaceId, requestId);
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          kind: input.kind,
          title: input.title,
          contentDigest,
          uri: input.uri ?? null,
          originatingThreadId: input.originatingThreadId ?? null,
          originatingTurnId: input.originatingTurnId ?? null,
          originatingFileId: input.originatingFileId ?? null,
        };
        const receiptScope = { workspaceId, actorId: actor.id };

        return await withWorkspaceKnowledgeGate(dataRoot, workspaceId, async () => {
          const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
            ...(input.originatingThreadId ? { checkThreadIds: [input.originatingThreadId] } : {}),
            ...(input.originatingTurnId ? { checkTurnIds: [input.originatingTurnId] } : {}),
            receiptCheck: {
              commandName: 'knowledge.source.register',
              requestId,
              scope: receiptScope,
              semanticInput,
            },
            signal: context.signal,
          });
          if (readRes.receipt.status === 'conflict') {
            throw new IdempotencyKeyConflictError();
          }
          if (readRes.receipt.status === 'match') {
            if (!readRes.head) throw new NotebookError('recovery_required');
            const loaded = await loadNotebookForHead(
              workspaceRootPath(dataRoot, workspaceId),
              readRes.head
            );
            const rawPointers = await loaded.notebook.readSourcePointersAsync(
              loaded.head.notebookCommit
            );
            const existingRaw = rawPointers[readRes.receipt.responseId];
            if (!existingRaw) throw new NotebookError('recovery_required');
            const pointer = decodeSourcePointer({
              ownerScope: { kind: 'workspace', workspaceId },
              knowledgeBaseId: loaded.head.knowledgeBaseId,
              scopeSchemaText: loaded.scopeSchemaText,
              id: readRes.receipt.responseId,
              content: existingRaw,
            });
            const vis = await checkSourcesLineageVisibility(
              dataRoot,
              workspaceId,
              context.caller,
              [pointer],
              context.signal
            );
            if (!isSourceLineageReadable(pointer, vis.threads, vis.turns)) {
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                'Knowledge Source access denied.',
                WORKSPACE_ACCESS_DENIED.status
              );
            }
            return RegisterKnowledgeSourceResponseSchema.parse({
              source: projectPublicSource(workspaceId, pointer),
              derivedRepresentations: [],
            });
          }

          if (input.originatingThreadId) {
            const vis = readRes.threads[input.originatingThreadId];
            if (!vis?.exists) {
              throw new OperationError('not_found', 'Originating Thread not found.', 404);
            }
            if (!vis.readable) {
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                'Originating Thread access denied.',
                WORKSPACE_ACCESS_DENIED.status
              );
            }
          }
          if (input.originatingTurnId) {
            const turn = readRes.turns[input.originatingTurnId];
            if (!turn?.exists) {
              throw new OperationError('not_found', 'Originating Turn not found.', 404);
            }
            if (input.originatingThreadId && turn.threadId !== input.originatingThreadId) {
              throw new OperationError(
                'invalid_request',
                'Originating Turn does not belong to the declared Thread.',
                400
              );
            }
            if (!turn.readable) {
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                'Originating Turn access denied.',
                WORKSPACE_ACCESS_DENIED.status
              );
            }
          }

          const head =
            readRes.head ??
            (await ensureWorkspaceKnowledgeInitialized(
              dataRoot,
              workspaceId,
              context.caller,
              readRes.workspaceName,
              context.signal
            ));
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const loaded = await loadNotebookForHead(workspaceRoot, head);
          const existingSources = await loaded.notebook.readSourcePointersAsync(
            loaded.head.notebookCommit
          );
          if (Object.hasOwn(existingSources, sourceId)) {
            throw new NotebookError('conflict', loaded.head.notebookCommit);
          }

          const now = new Date().toISOString();
          const ownerScope = { kind: 'workspace' as const, workspaceId };
          const sourceRelPath = `sources/${sourceId}/original`;
          const rawDestination = join(knowledgeRootPath(workspaceRoot), 'raw', sourceRelPath);
          ensureCanonicalDirectory(dirname(rawDestination));
          writeFileAtomic(rawDestination, rawBytes);
          syncCanonicalDirectory(dirname(rawDestination));

          const contentRef = KnowledgeContentReferenceSchema.parse({
            knowledgeBaseId: loaded.head.knowledgeBaseId,
            contentDigest,
            range: null,
            availability: 'available',
            locator: {
              ownerScope,
              mount: 'managed',
              path: sourceRelPath,
            },
          });
          const sourceMetadata = {
            id: sourceId,
            kind: input.kind,
            title: input.title,
            uri: input.uri ?? null,
            contentDigest,
            originatingThreadId: input.originatingThreadId ?? null,
            originatingTurnId: input.originatingTurnId ?? null,
            originatingFileId: input.originatingFileId ?? null,
            capturedAt: now,
            createdAt: now,
            updatedAt: now,
          };
          const pointerContent = serializeSourcePointer({
            owner: { dataRoot, ownerScope },
            source: sourceMetadata,
            workspaceSelection: {
              workspaceRoot,
              head: loaded.head,
              notebook: loaded.notebook,
              scopeSchemaText: loaded.scopeSchemaText,
              scopeSchema: parseScopeKnowledgeSchema(loaded.scopeSchemaText).ok
                ? (
                    parseScopeKnowledgeSchema(loaded.scopeSchemaText) as {
                      ok: true;
                      schema: ReturnType<typeof parseScopeKnowledgeSchema> extends infer R
                        ? R extends { ok: true; schema: infer S }
                          ? S
                          : never
                        : never;
                    }
                  ).schema
                : (() => {
                    throw new NotebookError('recovery_required');
                  })(),
            },
            fields: {
              contentRef,
              byteLength: rawBytes.byteLength,
              mediaType: 'text/plain',
              sourceKind: input.kind,
              uri: input.uri ?? null,
              capturedAt: now,
              captureChannel: 'knowledge.source.register',
              originatingThreadId: input.originatingThreadId ?? null,
              originatingTurnId: input.originatingTurnId ?? null,
              originatingFileId: input.originatingFileId ?? null,
            },
          });

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.source.register:${requestId}`,
          };
          const candidateRevision = await loaded.notebook.prepareSourcePointersAsync({
            baseRevision: loaded.head.notebookCommit,
            changes: { [sourceId]: pointerContent },
            metadata: {
              summary: `Capture Source: ${input.title}`,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [],
              externallyInfluenced: false,
            },
          });
          await loaded.notebook.verifyCandidateForPublishAsync({
            baseRevision: loaded.head.notebookCommit,
            candidateRevision,
          });
          await syncCanonicalTreeAsync(notebookRepoPath(workspaceRoot));

          const nextHead: ControlKnowledgeHead = {
            ...loaded.head,
            notebookCommit: candidateRevision,
          };
          const evidence: KnowledgeNotebookAdmission = {
            ownerScope,
            requestId,
            inputDigest,
            baseRevision: loaded.head.notebookCommit,
            candidateRevision,
            producer: actor,
            authority,
            sourceReferences: [],
          };
          const audits = ['knowledge.notebook.admit', 'knowledge.source.register'].map((action) =>
            prepareAuditEvent({
              workspaceId,
              requestId,
              actor,
              category: 'knowledge',
              action,
              resource: `knowledge-source:${sourceId}`,
              outcome: 'succeeded',
              summary: 'Source captured under current Knowledge authority.',
              notebookAdmission: evidence,
            })
          );

          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.sourceRegisterCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              sourceId,
              originatingThreadId: input.originatingThreadId ?? null,
              originatingTurnId: input.originatingTurnId ?? null,
              expectedHead: loaded.head,
              nextHead,
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );
          await loaded.notebook
            .syncPublishedRefAsync(committed.value.head.notebookCommit)
            .catch(() => undefined);

          const finalPointers = await new KnowledgeNotebook({
            repositoryPath: notebookRepoPath(workspaceRoot),
            selectedRevision: committed.value.head.notebookCommit,
          }).readSourcePointersAsync(committed.value.head.notebookCommit);
          const storedRaw = finalPointers[committed.value.sourceId];
          if (!storedRaw) throw new NotebookError('recovery_required');
          const storedPointer = decodeSourcePointer({
            ownerScope,
            knowledgeBaseId: committed.value.head.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            id: committed.value.sourceId,
            content: storedRaw,
          });
          return RegisterKnowledgeSourceResponseSchema.parse({
            source: projectPublicSource(workspaceId, storedPointer),
            derivedRepresentations: [],
          });
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.source.list': async (input, context) => {
      try {
        const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
          signal: context.signal,
        });
        if (!readRes.head) {
          if (existsSync(notebookRepoPath(workspaceRootPath(dataRoot, input.workspaceId)))) {
            throw new NotebookError('recovery_required');
          }
          return ListKnowledgeSourcesResponseSchema.parse({ items: [] });
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head
        );
        const rawPointers = await loaded.notebook.readSourcePointersAsync(
          loaded.head.notebookCommit
        );
        const pointers = decodeWorkspaceSourcePointers(
          input.workspaceId,
          loaded.head,
          loaded.scopeSchemaText,
          rawPointers
        );
        const vis = await checkSourcesLineageVisibility(
          dataRoot,
          input.workspaceId,
          context.caller,
          pointers.values(),
          context.signal
        );
        const items = [...pointers.values()]
          .filter((pointer) => isSourceLineageReadable(pointer, vis.threads, vis.turns))
          .sort((a, b) => (a.source.id < b.source.id ? -1 : a.source.id > b.source.id ? 1 : 0))
          .map((pointer) => projectPublicSource(input.workspaceId, pointer));
        return ListKnowledgeSourcesResponseSchema.parse({ items });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.source.read': async (input, context) => {
      try {
        // Strictly read-only: works identically on Active and Archived Workspaces (RG-TA-8).
        const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
          signal: context.signal,
        });
        if (!readRes.head) {
          if (existsSync(notebookRepoPath(workspaceRootPath(dataRoot, input.workspaceId)))) {
            throw new NotebookError('recovery_required');
          }
          throw new OperationError('not_found', 'Knowledge Source not found.', 404);
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head
        );
        const rawPointers = await loaded.notebook.readSourcePointersAsync(
          loaded.head.notebookCommit
        );
        const raw = rawPointers[input.sourceId];
        if (!raw) {
          throw new OperationError('not_found', 'Knowledge Source not found.', 404);
        }
        const pointer = decodeSourcePointer({
          ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
          knowledgeBaseId: loaded.head.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          id: input.sourceId,
          content: raw,
        });
        const vis = await checkSourcesLineageVisibility(
          dataRoot,
          input.workspaceId,
          context.caller,
          [pointer],
          context.signal
        );
        if (!isSourceLineageReadable(pointer, vis.threads, vis.turns)) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Knowledge Source access denied.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        return ReadKnowledgeSourceResponseSchema.parse({
          source: projectPublicSource(input.workspaceId, pointer),
          derivedRepresentations: [],
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.list': async (input, context) => {
      try {
        const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
          signal: context.signal,
        });
        let head = readRes.head;
        if (!head) {
          head = await withWorkspaceKnowledgeGate(dataRoot, input.workspaceId, async () => {
            const recheck = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
              signal: context.signal,
            });
            return (
              recheck.head ??
              ensureWorkspaceKnowledgeInitialized(
                dataRoot,
                input.workspaceId,
                context.caller,
                recheck.workspaceName,
                context.signal
              )
            );
          });
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          head
        );
        const snapshot = await loaded.notebook.readRevisionWithSourcesAsync(
          loaded.head.notebookCommit,
          { sources: false }
        );
        const allPages = Object.entries(snapshot.files)
          .map(([path, content]) => {
            const id = path.slice(0, -3);
            const parsed = parseOkfDocument({ path, content });
            const updatedAt =
              parsed.ok && typeof parsed.document.frontmatter.updated_at === 'string'
                ? parsed.document.frontmatter.updated_at
                : null;
            const slash = id.lastIndexOf('/');
            const parentId = slash >= 0 ? id.slice(0, slash) : null;
            return {
              id,
              path,
              content,
              contentDigest: pageDigest(content),
              updatedAt,
              parentId,
            };
          })
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

        const filtered = input.cursor
          ? allPages.filter((entry) => entry.id > input.cursor!)
          : allPages;
        const limited = input.limit !== undefined ? filtered.slice(0, input.limit) : filtered;
        const nextCursor =
          input.limit !== undefined && filtered.length > input.limit
            ? (limited.at(-1)?.id ?? null)
            : null;
        return ListKnowledgeNotebookResponseSchema.parse({
          knowledgeBaseId: loaded.head.knowledgeBaseId,
          notebookRevision: loaded.head.notebookCommit,
          pages: limited,
          ...(nextCursor !== null ? { nextCursor } : {}),
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.create': async (input, context) => {
      try {
        const result = await publishNotebookEdit({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.create',
          semanticInput: {
            workspaceId: input.workspaceId,
            baseRevision: input.baseRevision,
            path: input.path,
            contentDigest: pageDigest(input.content),
            summary: input.summary,
          },
          context,
          computeChanges: async ({ baseFiles }) => {
            if (Object.hasOwn(baseFiles, input.path)) {
              throw new NotebookError('conflict');
            }
            return { [input.path]: input.content };
          },
        });
        return UpdateKnowledgeNotebookResponseSchema.parse(result);
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.update': async (input, context) => {
      try {
        const result = await publishNotebookEdit({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.update',
          semanticInput: {
            workspaceId: input.workspaceId,
            baseRevision: input.baseRevision,
            changes: input.changes.map(({ path, content }) => ({
              path,
              contentDigest: pageDigest(content),
            })),
            summary: input.summary,
          },
          context,
          computeChanges: async () =>
            Object.fromEntries(input.changes.map(({ path, content }) => [path, content])),
        });
        return UpdateKnowledgeNotebookResponseSchema.parse(result);
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.delete': async (input, context) => {
      try {
        const result = await publishNotebookEdit({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.delete',
          semanticInput: {
            workspaceId: input.workspaceId,
            baseRevision: input.baseRevision,
            path: input.path,
            expectedContentDigest: input.expectedContentDigest,
            confirmRemoval: input.confirmRemoval,
            summary: input.summary,
          },
          context,
          computeChanges: async ({ baseFiles }) => {
            const existing = baseFiles[input.path];
            if (existing === undefined) {
              throw new OperationError('not_found', 'Knowledge page not found.', 404);
            }
            if (pageDigest(existing) !== input.expectedContentDigest) {
              throw new NotebookError('conflict');
            }
            return { [input.path]: null };
          },
        });
        return UpdateKnowledgeNotebookResponseSchema.parse(result);
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.history': async (input, context) => {
      try {
        const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
          signal: context.signal,
        });
        if (!readRes.head) {
          throw new OperationError('not_found', 'Knowledge Notebook is not initialized.', 404);
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head
        );
        const history = await loaded.notebook.historyAsync({
          ...(input.revision ? { revision: input.revision } : {}),
          ...(input.limit ? { limit: input.limit } : {}),
        });
        const revisions = [];
        for (const rev of history.revisions) {
          const identity = { revision: rev.revision, parentRevision: rev.parentRevision };
          let changedPaths: string[];
          if (rev.parentRevision) {
            const [before, after] = await Promise.all([
              loaded.notebook.readContentAsync(rev.parentRevision),
              loaded.notebook.readContentAsync(rev.revision),
            ]);
            changedPaths = [...new Set([...Object.keys(before), ...Object.keys(after)])]
              .filter((path) => before[path] !== after[path])
              .sort();
            const sourceIds = changedPaths
              .filter((path) => path.startsWith('@sources/'))
              .map((path) => path.slice('@sources/'.length, -3));
            if (sourceIds.length > 0) {
              const pointers: SourcePointer[] = [];
              for (const id of sourceIds) {
                const raw = after[`@sources/${id}.md`] ?? before[`@sources/${id}.md`];
                if (raw) {
                  pointers.push(
                    decodeSourcePointer({
                      ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
                      knowledgeBaseId: loaded.head.knowledgeBaseId,
                      scopeSchemaText: loaded.scopeSchemaText,
                      id,
                      content: raw,
                    })
                  );
                }
              }
              const vis = await checkSourcesLineageVisibility(
                dataRoot,
                input.workspaceId,
                context.caller,
                pointers,
                context.signal
              );
              if (pointers.some((p) => !isSourceLineageReadable(p, vis.threads, vis.turns))) {
                revisions.push({ ...identity, availability: 'unavailable' as const });
                continue;
              }
            }
          } else {
            changedPaths = Object.keys(await loaded.notebook.readContentAsync(rev.revision)).sort();
          }
          revisions.push({
            ...identity,
            availability: 'available' as const,
            summary: rev.metadata.summary,
            producer: rev.metadata.producer,
            changedPaths,
          });
        }
        return KnowledgeNotebookHistoryResponseSchema.parse({
          notebookRevision: loaded.head.notebookCommit,
          revisions,
          nextRevision: history.nextRevision,
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.diff': async (input, context) => {
      try {
        const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
          signal: context.signal,
        });
        if (!readRes.head) {
          throw new OperationError('not_found', 'Knowledge Notebook is not initialized.', 404);
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head
        );
        await loaded.notebook.assertPublishedAncestryAsync(input.baseRevision);
        await loaded.notebook.assertPublishedAncestryAsync(input.fromRevision);
        const [before, after] = await Promise.all([
          loaded.notebook.readContentAsync(input.baseRevision),
          loaded.notebook.readContentAsync(input.fromRevision),
        ]);
        const selectedPaths = input.pageIds?.map((id) => `${id}.md`);
        const paths =
          selectedPaths ??
          [...new Set([...Object.keys(before), ...Object.keys(after)])]
            .filter((path) => before[path] !== after[path])
            .sort();
        if (paths.length > 256) throw new NotebookError('invalid_request');
        if (paths.some((path) => !Object.hasOwn(before, path) && !Object.hasOwn(after, path))) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Knowledge page is unavailable.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const sourcePointers: SourcePointer[] = [];
        for (const path of paths) {
          if (!path.startsWith('@sources/')) continue;
          const id = path.slice('@sources/'.length, -3);
          const raw = after[path] ?? before[path];
          if (raw) {
            sourcePointers.push(
              decodeSourcePointer({
                ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
                knowledgeBaseId: loaded.head.knowledgeBaseId,
                scopeSchemaText: loaded.scopeSchemaText,
                id,
                content: raw,
              })
            );
          }
        }
        if (sourcePointers.length > 0) {
          const vis = await checkSourcesLineageVisibility(
            dataRoot,
            input.workspaceId,
            context.caller,
            sourcePointers,
            context.signal
          );
          if (sourcePointers.some((p) => !isSourceLineageReadable(p, vis.threads, vis.turns))) {
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              'Notebook Source history is unavailable.',
              WORKSPACE_ACCESS_DENIED.status
            );
          }
        }
        const ownerScope = { kind: 'workspace' as const, workspaceId: input.workspaceId };
        const changes = paths
          .filter((path) => before[path] !== after[path])
          .map((path) => {
            const targetText = after[path];
            return {
              path,
              before: before[path] ?? null,
              after:
                targetText === undefined
                  ? null
                  : input.forRestore && !path.startsWith('@sources/')
                    ? attributedNotebookPageBytes(path, targetText, ownerScope, 'user-authored')
                    : targetText,
            };
          });
        return KnowledgeNotebookDiffResponseSchema.parse({
          baseRevision: input.baseRevision,
          fromRevision: input.fromRevision,
          forRestore: input.forRestore === true,
          ...boundedNotebookDiff(changes, input.forRestore === true),
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.notebook.restore': async (input, context) => {
      try {
        if (context.actorRef.kind !== 'user') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Notebook restore requires human authority.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const result = await publishNotebookEdit({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.restore',
          semanticInput: {
            workspaceId: input.workspaceId,
            baseRevision: input.baseRevision,
            fromRevision: input.fromRevision,
            pageIds: [...input.pageIds],
            summary: input.summary,
            confirmRemoval: input.confirmRemoval ?? false,
          },
          context,
          computeChanges: async ({ notebook, baseFiles }) => {
            await notebook.assertPublishedAncestryAsync(input.baseRevision);
            await notebook.assertPublishedAncestryAsync(input.fromRevision);
            const fromFiles = await notebook.readContentAsync(input.fromRevision);
            const ownerScope = { kind: 'workspace' as const, workspaceId: input.workspaceId };
            const selectedChanges = input.pageIds
              .map((id) => `${id}.md`)
              .map((path) => {
                if (!Object.hasOwn(baseFiles, path) && !Object.hasOwn(fromFiles, path)) {
                  throw new OperationError(
                    WORKSPACE_ACCESS_DENIED.code,
                    'Knowledge page is unavailable.',
                    WORKSPACE_ACCESS_DENIED.status
                  );
                }
                const targetText = fromFiles[path];
                return {
                  path,
                  before: baseFiles[path] ?? null,
                  after:
                    targetText === undefined
                      ? null
                      : attributedNotebookPageBytes(path, targetText, ownerScope, 'user-authored'),
                };
              })
              .filter((entry) => entry.before !== entry.after);
            const { changes } = boundedNotebookDiff(selectedChanges, true);
            if (
              changes.some(
                (entry) => entry.after === null && entry.before !== null && !input.confirmRemoval
              )
            ) {
              throw new OperationError(
                'invalid_request',
                'Restoring a removal requires confirmRemoval: true.',
                400
              );
            }
            if (changes.length === 0) {
              throw new NotebookError('invalid_request');
            }
            return Object.fromEntries(changes.map(({ path, after }) => [path, after]));
          },
        });
        return RestoreKnowledgeNotebookResponseSchema.parse(result);
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.draft': async (input, context) => {
      try {
        const { workspaceId, requestId } = input;
        const actor = context.actorRef;
        const ownerScope = { kind: 'workspace' as const, workspaceId };
        if (pageDigest(input.canonicalPageBytes) !== input.contentDigest) {
          throw new OperationError(
            'invalid_request',
            'Proposal contentDigest does not match canonicalPageBytes.',
            400
          );
        }
        const proposalId = knowledgeProposalId(ownerScope, requestId);
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          baseRevision: input.baseRevision,
          knowledgePageId: input.knowledgePageId,
          contentDigest: input.contentDigest,
          sourceReferences: [...input.sourceReferences],
          rationale: input.rationale,
          confidence: input.confidence,
        };
        const receiptScope = { workspaceId, actorId: actor.id };

        return await withWorkspaceKnowledgeGate(dataRoot, workspaceId, async () => {
          const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
            receiptCheck: {
              commandName: 'knowledge.proposal.draft',
              requestId,
              scope: receiptScope,
              semanticInput,
            },
            signal: context.signal,
          });
          if (readRes.receipt.status === 'conflict') {
            throw new IdempotencyKeyConflictError();
          }
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          if (readRes.receipt.status === 'match') {
            const target = await workspaceTarget(dataRoot, workspaceId, {
              access: 'read',
              signal: context.signal,
            });
            const row = await getCoreStorageClient(dataRoot).read(
              target,
              knowledgeStorageOperations.ops.proposalReadRow,
              { workspaceId, proposalId: readRes.receipt.responseId, caller: context.caller },
              { signal: context.signal }
            );
            if (!row.proposalState) throw new NotebookError('recovery_required');
            const stored = row.proposalState.proposal;
            const docText = await readVerifiedContentFileAsync(
              workspaceRoot,
              stored.documentContent
            );
            const meta = parseKnowledgeProposalDocumentMetadata(docText);
            const loaded = await loadNotebookForHead(workspaceRoot, row.head ?? readRes.head!);
            const candidateFiles = await loaded.notebook.readContentAsync(stored.candidateRevision);
            const pagePath =
              'knowledgePageId' in stored.target ? `${stored.target.knowledgePageId}.md` : null;
            const pageBytes = pagePath ? candidateFiles[pagePath] : undefined;
            if (!pagePath || pageBytes === undefined) throw new NotebookError('recovery_required');
            return KnowledgeManagerDraftProposalResponseSchema.parse({
              operationId: `kmop_${randomUUID()}`,
              operation: 'draft-proposal',
              workspaceId,
              caller: managerCallerKind(context),
              proposal: {
                id: stored.proposalId,
                workspaceId,
                operation: 'notebook-change',
                ownerScope,
                baseRevision: stored.baseRevision,
                candidateRevision: stored.candidateRevision,
                knowledgePageId:
                  'knowledgePageId' in stored.target ? stored.target.knowledgePageId : undefined,
                canonicalPageBytes: pageBytes,
                contentDigest: stored.contentDigest,
                sourceReferences: [...meta.sourceReferences],
                rationale: meta.rationale,
                confidence: meta.confidence,
                producer: meta.producer,
                status: 'pending',
                createdAt: meta.createdAt,
              },
              validation: {
                conformance: 'scope-schema-valid',
                generatedFromCompletedWorkHistory: meta.sourceReferences.some(
                  (ref) =>
                    ref.startsWith('turn:') ||
                    ref.startsWith('item:') ||
                    ref.startsWith('context-package:')
                ),
              },
            });
          }

          if (!readRes.head || readRes.head.notebookCommit !== input.baseRevision) {
            throw new NotebookError('conflict', readRes.head?.notebookCommit);
          }

          const loaded = await loadNotebookForHead(workspaceRoot, readRes.head);
          const baseFiles = await loaded.notebook.readContentAsync(input.baseRevision);
          const rawSources = await loaded.notebook.readSourcePointersAsync(input.baseRevision);
          const allPointers = decodeWorkspaceSourcePointers(
            workspaceId,
            loaded.head,
            loaded.scopeSchemaText,
            rawSources
          );
          const lineage = await checkSourcesLineageVisibility(
            dataRoot,
            workspaceId,
            context.caller,
            allPointers.values(),
            context.signal
          );
          const readableSourceDigests = new Map<string, string>();
          for (const [id, pointer] of allPointers) {
            if (isSourceLineageReadable(pointer, lineage.threads, lineage.turns)) {
              readableSourceDigests.set(id, pointer.source.contentDigest);
            }
          }

          const pagePath = `${input.knowledgePageId}.md`;
          const candidateFiles: Record<string, string> = {
            ...baseFiles,
            [pagePath]: input.canonicalPageBytes,
          };
          const pageScopeId = `page/workspace/${workspaceId}/${loaded.head.knowledgeBaseId}`;
          const pageSourceRefs = [
            ...new Set([
              ...input.sourceReferences,
              ...extractPageSourceRefs(pagePath, input.canonicalPageBytes),
            ]),
          ];
          const refCheck = await resolveReferenceChecks({
            dataRoot,
            workspaceId,
            caller: context.caller,
            pageScopeId,
            filesForPins: baseFiles,
            readableSources: readableSourceDigests,
            referencesByPage: new Map([[input.knowledgePageId, pageSourceRefs]]),
            signal: context.signal,
          });
          if (refCheck.invalidReferences.length > 0) {
            throw new OperationError(
              'invalid_request',
              'Proposal references an unavailable or mismatched source.',
              400
            );
          }

          const validation = validateNotebookCandidate({
            ownerScope,
            pageScopeId,
            base: { files: baseFiles },
            candidate: { files: candidateFiles },
            scopeSchemaText: loaded.scopeSchemaText,
            registeredSources: readableSourceDigests,
            resolvedReferences: refCheck.resolvedReferences,
          });
          if (validation.errors.length > 0) {
            throw new NotebookError(
              'invalid_request',
              undefined,
              validation.errors.map(({ code }) => code)
            );
          }

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'proposal',
            proposalId,
          };
          const candidateRevision = await loaded.notebook.prepareAsync({
            baseRevision: input.baseRevision,
            changes: { [pagePath]: input.canonicalPageBytes },
            metadata: {
              summary: input.rationale,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [...input.sourceReferences],
              externallyInfluenced: false,
            },
          });
          try {
            await loaded.notebook.retainCandidateAsync({ proposalId, candidateRevision });
          } catch (error) {
            const retained = await loaded.notebook
              .retainedCandidateAsync(proposalId)
              .catch(() => null);
            if (!retained || retained.parentRevision !== input.baseRevision) {
              throw error;
            }
          }
          await syncCanonicalTreeAsync(notebookRepoPath(workspaceRoot));

          const createdAt = new Date().toISOString();
          const proposalRecord: KnowledgeProposalRecord = {
            id: proposalId,
            workspaceId,
            operation: 'notebook-change',
            ownerScope,
            baseRevision: input.baseRevision,
            candidateRevision,
            knowledgePageId: input.knowledgePageId,
            canonicalPageBytes: input.canonicalPageBytes,
            contentDigest: input.contentDigest,
            sourceReferences: [...input.sourceReferences],
            rationale: input.rationale,
            confidence: input.confidence,
            producer: actor,
            createdAt,
          };
          const documentText = serializeKnowledgeProposalRecord(proposalRecord);
          const documentContent = await writeImmutableContentFileAsync(
            workspaceRoot,
            loaded.head.knowledgeBaseId,
            workspaceId,
            Buffer.from(documentText, 'utf8'),
            'text/markdown'
          );
          const controlProposal: ControlKnowledgeProposal = {
            workspaceId,
            knowledgeBaseId: loaded.head.knowledgeBaseId,
            proposalId,
            baseRevision: input.baseRevision,
            candidateRevision,
            contentDigest: input.contentDigest,
            documentContent,
            target: { knowledgePageId: input.knowledgePageId },
          };
          const audits = [
            prepareAuditEvent({
              workspaceId,
              requestId,
              actor,
              category: 'knowledge',
              action: 'knowledge.proposal.draft',
              outcome: 'succeeded',
              resource: `knowledge-proposal:${proposalId}`,
              summary: 'Knowledge Proposal drafted for human review.',
            }),
          ];

          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalDraftCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposal: controlProposal,
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );

          return KnowledgeManagerDraftProposalResponseSchema.parse({
            operationId: `kmop_${randomUUID()}`,
            operation: 'draft-proposal',
            workspaceId,
            caller: managerCallerKind(context),
            proposal: { ...proposalRecord, status: 'pending' },
            validation: {
              conformance: 'scope-schema-valid',
              generatedFromCompletedWorkHistory: refCheck.hasWorkHistoryRefs,
            },
          });
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.read': async (input, context) => {
      try {
        if (context.actorRef.kind !== 'user') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Proposal preview access denied.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const target = await workspaceTarget(dataRoot, input.workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const row = await getCoreStorageClient(dataRoot).read(
          target,
          knowledgeStorageOperations.ops.proposalReadRow,
          { workspaceId: input.workspaceId, proposalId: input.proposalId, caller: context.caller },
          { signal: context.signal }
        );
        if (!row.proposalState || !row.head) {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Proposal preview access denied.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const { proposal, reviews } = row.proposalState;
        const workspaceRoot = workspaceRootPath(dataRoot, input.workspaceId);
        // Verify immutable Proposal document bytes match stored content digest.
        await readVerifiedContentFileAsync(workspaceRoot, proposal.documentContent);

        const latest = reviews.at(-1);
        const isAccepted = latest?.decision === 'accepted';
        if (!isAccepted && row.head.notebookCommit !== proposal.baseRevision) {
          throw new OperationError(
            'conflict',
            'Saved Proposal base is stale. Create a new Proposal.',
            409
          );
        }
        const loaded = await loadNotebookForHead(workspaceRoot, row.head);
        const [before, after] = await Promise.all([
          loaded.notebook.readContentAsync(proposal.baseRevision),
          loaded.notebook.readContentAsync(proposal.candidateRevision),
        ]);
        const paths =
          'knowledgePageId' in proposal.target
            ? [`${proposal.target.knowledgePageId}.md`]
            : proposal.target.changedPageIds.map((id) => `${id}.md`);
        const tuple = {
          proposalId: proposal.proposalId,
          proposalDigest: proposal.documentContent.reference.contentDigest,
          baseRevision: proposal.baseRevision,
          candidateRevision: proposal.candidateRevision,
          paths,
        };
        return projectKnowledgeProposalPreview(tuple, before, after, {
          path: input.path,
          offset: input.offset,
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.decide': async (input, context) => {
      try {
        const actor = context.actorRef;
        if (actor.kind !== 'user') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Knowledge Proposal decision requires human authority.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const { workspaceId, proposalId, requestId } = input;
        const ownerScope = { kind: 'workspace' as const, workspaceId };
        const receiptScope = { workspaceId, proposalId, actorId: actor.id };
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          proposalId,
          decision: input.decision,
          proposalDigest: input.proposalDigest,
          baseRevision: input.baseRevision,
          candidateRevision: input.candidateRevision,
        };

        return await withWorkspaceKnowledgeGate(dataRoot, workspaceId, async () => {
          const readTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'read',
            signal: context.signal,
          });
          const readRow = await getCoreStorageClient(dataRoot).read(
            readTarget,
            knowledgeStorageOperations.ops.proposalReadRow,
            {
              workspaceId,
              proposalId,
              caller: context.caller,
              receiptCheck: {
                commandName: 'knowledge.proposal.decide',
                requestId,
                scope: receiptScope,
                semanticInput,
              },
            },
            { signal: context.signal }
          );
          const receipt = readRow.receipt;
          if (receipt.status === 'conflict') {
            throw new IdempotencyKeyConflictError();
          }
          if (receipt.status === 'match') {
            if (!readRow.proposalState) throw new NotebookError('recovery_required');
            const existingReview = readRow.proposalState.reviews.find(
              (entry) => entry.reviewId === receipt.responseId
            );
            if (!existingReview) throw new NotebookError('recovery_required');
            return SubmitKnowledgeProposalDecisionResponseSchema.parse({
              review: existingReview,
              application: projectProposalApplication(
                readRow.proposalState.proposal,
                existingReview
              ),
            });
          }

          if (!readRow.proposalState || !readRow.head) {
            throw new OperationError('not_found', 'Knowledge Proposal not found.', 404);
          }
          const { proposal, reviews } = readRow.proposalState;
          const latest = reviews.at(-1);
          if (latest && (latest.decision === 'accepted' || latest.decision === 'rejected')) {
            throw new OperationError(
              'conflict',
              'Knowledge Proposal has already been decided.',
              409
            );
          }
          if (
            proposal.documentContent.reference.contentDigest !== input.proposalDigest ||
            proposal.baseRevision !== input.baseRevision ||
            proposal.candidateRevision !== input.candidateRevision
          ) {
            throw new OperationError(
              'conflict',
              'Proposal decision parameters do not match the stored Proposal.',
              409
            );
          }

          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          await readVerifiedContentFileAsync(workspaceRoot, proposal.documentContent);
          const loaded = await loadNotebookForHead(workspaceRoot, readRow.head);
          const retained = await loaded.notebook.retainedCandidateAsync(proposalId);
          if (
            retained.revision !== proposal.candidateRevision ||
            retained.parentRevision !== proposal.baseRevision
          ) {
            throw new NotebookError('conflict');
          }

          let targetAbsentAtDecision: boolean | null = null;
          let expectedHead: ControlKnowledgeHead | undefined;
          let nextHead: ControlKnowledgeHead | undefined;
          const audits = [];

          if (input.decision === 'accepted') {
            if (loaded.head.notebookCommit !== proposal.baseRevision) {
              throw new NotebookError('conflict', loaded.head.notebookCommit);
            }
            await loaded.notebook.verifyCandidateForPublishAsync({
              baseRevision: proposal.baseRevision,
              candidateRevision: proposal.candidateRevision,
            });
            if ('knowledgePageId' in proposal.target) {
              const baseFiles = await loaded.notebook.readContentAsync(proposal.baseRevision);
              targetAbsentAtDecision = !Object.hasOwn(
                baseFiles,
                `${proposal.target.knowledgePageId}.md`
              );
            }
            expectedHead = loaded.head;
            nextHead = { ...loaded.head, notebookCommit: proposal.candidateRevision };
            const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
            const evidence: KnowledgeNotebookAdmission = {
              ownerScope,
              requestId,
              inputDigest,
              baseRevision: proposal.baseRevision,
              candidateRevision: proposal.candidateRevision,
              producer: retained.metadata.producer,
              authority: { kind: 'proposal', proposalId },
              sourceReferences: [...retained.metadata.sourceReferences],
            };
            audits.push(
              prepareAuditEvent({
                workspaceId,
                requestId,
                actor,
                category: 'knowledge',
                action: 'knowledge.notebook.admit',
                outcome: 'succeeded',
                resource: `knowledge-notebook:${proposal.candidateRevision}`,
                notebookAdmission: evidence,
                summary: 'Reviewed Knowledge Proposal admitted for publication.',
              })
            );
          }

          const reviewId = deriveKnowledgeReviewId(workspaceId, proposalId, requestId);
          const review: KnowledgeProposalReviewRecord = {
            proposalId,
            workspaceId,
            ownerScope,
            baseRevision: proposal.baseRevision,
            candidateRevision: proposal.candidateRevision,
            reviewId,
            requestId,
            decision: input.decision,
            actor,
            proposalDigest: input.proposalDigest,
            ...('knowledgePageId' in proposal.target
              ? { knowledgePageId: proposal.target.knowledgePageId }
              : { changedPageIds: [...proposal.target.changedPageIds] }),
            contentDigest: proposal.contentDigest,
            targetAbsentAtDecision,
            decidedAt: new Date().toISOString(),
          };
          audits.push(
            prepareAuditEvent({
              workspaceId,
              requestId,
              actor,
              category: 'knowledge',
              action: 'knowledge.proposal.decide',
              outcome: 'succeeded',
              resource: `knowledge-proposal:${proposalId}`,
              summary: `Knowledge Proposal ${input.decision}.`,
            })
          );

          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReviewCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
              review,
              ...(expectedHead && nextHead ? { expectedHead, nextHead } : {}),
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );
          if (committed.value.review.decision === 'accepted') {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }
          return SubmitKnowledgeProposalDecisionResponseSchema.parse({
            review: committed.value.review,
            application: projectProposalApplication(
              committed.value.proposalState.proposal,
              committed.value.review
            ),
          });
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.reverse': async (input, context) => {
      try {
        const actor = context.actorRef;
        if (actor.kind !== 'user') {
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            'Knowledge Proposal reversal requires human authority.',
            WORKSPACE_ACCESS_DENIED.status
          );
        }
        const { workspaceId, proposalId, requestId } = input;
        const ownerScope = { kind: 'workspace' as const, workspaceId };
        const receiptScope = { workspaceId, actorId: actor.id };
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          proposalId,
          baseRevision: input.baseRevision,
          reviewId: input.reviewId,
          knowledgePageId: input.knowledgePageId,
          expectedContentDigest: input.expectedContentDigest,
          confirmRemoval: input.confirmRemoval ?? false,
        };

        return await withWorkspaceKnowledgeGate(dataRoot, workspaceId, async () => {
          const readTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'read',
            signal: context.signal,
          });
          const readRow = await getCoreStorageClient(dataRoot).read(
            readTarget,
            knowledgeStorageOperations.ops.proposalReadRow,
            {
              workspaceId,
              proposalId,
              caller: context.caller,
              receiptCheck: {
                commandName: 'knowledge.proposal.reverse',
                requestId,
                scope: receiptScope,
                semanticInput,
              },
            },
            { signal: context.signal }
          );
          if (readRow.receipt.status === 'conflict') {
            throw new IdempotencyKeyConflictError();
          }
          if (!readRow.proposalState || !readRow.head) {
            throw new OperationError('not_found', 'Knowledge Proposal not found.', 404);
          }
          const { proposal, reviews } = readRow.proposalState;
          const acceptedReview = reviews.find(
            (entry) => entry.reviewId === input.reviewId && entry.decision === 'accepted'
          );
          if (
            !acceptedReview ||
            !('knowledgePageId' in proposal.target) ||
            proposal.target.knowledgePageId !== input.knowledgePageId
          ) {
            throw new OperationError(
              'conflict',
              'Accepted single-page Proposal review not found.',
              409
            );
          }

          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const loaded = await loadNotebookForHead(workspaceRoot, readRow.head);
          const pagePath = `${input.knowledgePageId}.md`;

          if (readRow.receipt.status === 'match') {
            const reversedFiles = await loaded.notebook.readContentAsync(
              readRow.receipt.responseId
            );
            const restoredContent = reversedFiles[pagePath];
            return ReverseKnowledgeProposalResponseSchema.parse({
              proposalId,
              reviewId: input.reviewId,
              application: {
                knowledgePageId: input.knowledgePageId,
                contentDigest:
                  restoredContent !== undefined
                    ? pageDigest(restoredContent)
                    : input.expectedContentDigest,
                present: restoredContent !== undefined,
                notebookRevision: readRow.receipt.responseId,
              },
            });
          }

          if (loaded.head.notebookCommit !== input.baseRevision) {
            throw new NotebookError('conflict', loaded.head.notebookCommit);
          }
          const currentFiles = await loaded.notebook.readContentAsync(input.baseRevision);
          const currentBytes = currentFiles[pagePath];
          if (
            currentBytes === undefined ||
            pageDigest(currentBytes) !== input.expectedContentDigest
          ) {
            throw new NotebookError('conflict', loaded.head.notebookCommit);
          }
          const preProposalFiles = await loaded.notebook.readContentAsync(proposal.baseRevision);
          const preProposalBytes = preProposalFiles[pagePath];
          if (preProposalBytes === undefined && !input.confirmRemoval) {
            throw new OperationError(
              'invalid_request',
              'Reversing a created page requires confirmRemoval: true.',
              400
            );
          }

          const normalizedAfter =
            preProposalBytes === undefined
              ? null
              : attributedNotebookPageBytes(
                  pagePath,
                  preProposalBytes,
                  ownerScope,
                  'user-authored'
                );
          const candidateFiles: Record<string, string> = { ...currentFiles };
          if (normalizedAfter === null) delete candidateFiles[pagePath];
          else candidateFiles[pagePath] = normalizedAfter;

          const rawSources = await loaded.notebook.readSourcePointersAsync(input.baseRevision);
          const allPointers = decodeWorkspaceSourcePointers(
            workspaceId,
            loaded.head,
            loaded.scopeSchemaText,
            rawSources
          );
          const lineage = await checkSourcesLineageVisibility(
            dataRoot,
            workspaceId,
            context.caller,
            allPointers.values(),
            context.signal
          );
          const readableSourceDigests = new Map<string, string>();
          for (const [id, pointer] of allPointers) {
            if (isSourceLineageReadable(pointer, lineage.threads, lineage.turns)) {
              readableSourceDigests.set(id, pointer.source.contentDigest);
            }
          }
          const pageScopeId = `page/workspace/${workspaceId}/${loaded.head.knowledgeBaseId}`;
          const refCheck = await resolveReferenceChecks({
            dataRoot,
            workspaceId,
            caller: context.caller,
            pageScopeId,
            filesForPins: candidateFiles,
            readableSources: readableSourceDigests,
            referencesByPage:
              normalizedAfter === null
                ? new Map()
                : new Map([
                    [input.knowledgePageId, extractPageSourceRefs(pagePath, normalizedAfter)],
                  ]),
            signal: context.signal,
          });
          if (refCheck.invalidReferences.length > 0) {
            throw new NotebookError('invalid_request');
          }
          const validation = validateNotebookCandidate({
            ownerScope,
            pageScopeId,
            base: { files: currentFiles },
            candidate: { files: candidateFiles },
            scopeSchemaText: loaded.scopeSchemaText,
            registeredSources: readableSourceDigests,
            resolvedReferences: refCheck.resolvedReferences,
          });
          if (validation.errors.length > 0) {
            throw new NotebookError(
              'invalid_request',
              undefined,
              validation.errors.map(({ code }) => code)
            );
          }

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.proposal.reverse:${requestId}`,
          };
          const candidateRevision = await loaded.notebook.prepareAsync({
            baseRevision: input.baseRevision,
            changes: { [pagePath]: normalizedAfter },
            metadata: {
              summary: `Reverse Knowledge Proposal ${proposalId}`,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [...validation.sourceReferences],
              externallyInfluenced: false,
            },
          });
          await loaded.notebook.verifyCandidateForPublishAsync({
            baseRevision: input.baseRevision,
            candidateRevision,
          });
          await syncCanonicalTreeAsync(notebookRepoPath(workspaceRoot));

          const nextHead: ControlKnowledgeHead = {
            ...loaded.head,
            notebookCommit: candidateRevision,
          };
          const evidence: KnowledgeNotebookAdmission = {
            ownerScope,
            requestId,
            inputDigest,
            baseRevision: input.baseRevision,
            candidateRevision,
            producer: actor,
            authority,
            sourceReferences: [...validation.sourceReferences],
          };
          const audits = ['knowledge.notebook.admit', 'knowledge.proposal.reverse'].map((action) =>
            prepareAuditEvent({
              workspaceId,
              requestId,
              actor,
              category: 'knowledge',
              action,
              outcome: 'succeeded',
              resource: `knowledge-notebook:${candidateRevision}`,
              notebookAdmission: evidence,
              summary: `Reversed Knowledge Proposal ${proposalId}.`,
            })
          );

          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReverseCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              expectedHead: loaded.head,
              nextHead,
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );
          await loaded.notebook
            .syncPublishedRefAsync(committed.value.notebookRevision)
            .catch(() => undefined);

          return ReverseKnowledgeProposalResponseSchema.parse({
            proposalId,
            reviewId: input.reviewId,
            application: {
              knowledgePageId: input.knowledgePageId,
              contentDigest:
                normalizedAfter !== null
                  ? pageDigest(normalizedAfter)
                  : input.expectedContentDigest,
              present: normalizedAfter !== null,
              notebookRevision: committed.value.notebookRevision,
            },
          });
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },
  };
}

/** Projects pending/deferred Knowledge Proposals into the unified Human Attention Action Center. */
export function createKnowledgeReviewAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, context, threadId }) => {
    // Knowledge Proposals are Workspace-scoped, not tied to one Thread filter.
    if (threadId !== undefined) return [];
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    const listed = await getCoreStorageClient(dataRoot).read(
      target,
      knowledgeStorageOperations.ops.proposalListRows,
      { workspaceId, caller: context.caller },
      { signal: context.signal }
    );
    if (!listed.head || listed.proposals.length === 0) return [];
    const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
    const rows: HumanAttentionRow[] = [];
    for (const entry of listed.proposals) {
      const latest = entry.reviews.at(-1);
      if (latest && (latest.decision === 'accepted' || latest.decision === 'rejected')) {
        continue;
      }
      const { proposal } = entry;
      let rationale = 'Review pending Knowledge Proposal.';
      let createdAt = new Date(0).toISOString();
      try {
        const doc = await readVerifiedContentFileAsync(workspaceRoot, proposal.documentContent);
        const meta = parseKnowledgeProposalDocumentMetadata(doc);
        rationale = meta.rationale;
        createdAt = meta.createdAt;
      } catch {
        continue;
      }
      const targetLabel =
        'knowledgePageId' in proposal.target
          ? proposal.target.knowledgePageId
          : `${proposal.target.changedPageIds.length} pages`;
      const status = latest?.decision === 'deferred' ? 'deferred' : 'pending';
      rows.push({
        id: `knowledge-proposal:${proposal.proposalId}`,
        kind: 'knowledge_review',
        workspaceId,
        title: `Knowledge review: ${targetLabel}`,
        summary: rationale,
        severity: 'needs_input',
        createdAt,
        source: {
          type: 'knowledge',
          knowledgeProposalId: proposal.proposalId,
          proposalDigest: proposal.documentContent.reference.contentDigest,
          baseRevision: proposal.baseRevision,
          candidateRevision: proposal.candidateRevision,
          workspaceId,
          status,
        },
        actions: [
          { kind: 'accept_knowledge', label: 'Accept' },
          { kind: 'reject_knowledge', label: 'Reject' },
          { kind: 'defer', label: 'Defer' },
        ],
      });
    }
    return rows;
  };
}
