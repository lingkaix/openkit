import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  type HumanAttentionRow,
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  type KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS,
  type KNOWLEDGE_OPERATION_DEFINITIONS,
  KnowledgeManagerDraftProposalResponseSchema,
  KnowledgeNotebookDiffResponseSchema,
  KnowledgeNotebookHistoryResponseSchema,
  ListKnowledgeNotebookResponseSchema,
  ListKnowledgeSourcesResponseSchema,
  ReadKnowledgeSourceResponseSchema,
  RegisterKnowledgeSourceResponseSchema,
  RestoreKnowledgeNotebookResponseSchema,
  ReverseKnowledgeProposalResponseSchema,
  SubmitKnowledgeProposalDecisionResponseSchema,
  UpdateKnowledgeNotebookResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  compareCodeUnits,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { STORAGE_LIMITS, type StorageContent } from '@openkit/storage';
import { z } from 'zod';
import type { AttentionSource } from '../attention.js';
import { prepareAuditEvent } from '../audit-events.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  FileWorkerError,
  fileWorkerEnsureWorkspaceKnowledgeConfig,
  fileWorkerExists,
  fileWorkerListNotebookPages,
  fileWorkerParseScopeSchema,
  fileWorkerReadVerifiedText,
  fileWorkerSyncTree,
  fileWorkerWriteAtomic,
  fileWorkerWriteContentVerified,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type KnowledgeThreadVisibility,
  type KnowledgeTurnVisibility,
  knowledgeStorageOperations,
} from '../storage-operations/knowledge.js';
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
  assertPublishable,
  assertVisible,
  compareForReader,
  comparisonOfProposal,
  mayRead,
  type NotebookView,
  pageUnavailable,
} from './notebook-audience.js';
import {
  type CheckedNotebookEdit,
  checkNotebookEdit,
  extractPageSourceRefs,
  type ReadableWork,
  resolveReferenceChecks,
} from './notebook-edit.js';
import { withNotebookGate } from './notebook-gate.js';
import { pageDigest, validateNotebookCandidate } from './notebook-validation.js';
import { attributedNotebookPageBytes, createDefaultScopeKnowledgeSchemaText } from './okf.js';
import { projectKnowledgeProposalPreview } from './proposal-preview.js';
import {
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

/** Proof token showing the caller is already in the Workspace and has the Knowledge write gate. */
export interface WorkspaceKnowledgeWriteAdmission {
  readonly workspaceId: string;
}

/**
 * Enters the Workspace, after a backup of it that is being made, before resolving any Workspace target
 * or touching any file/Git object, and serializes in-process Knowledge mutations for that Workspace.
 */
export async function withWorkspaceKnowledgeWrite<T>(
  dataRoot: string,
  workspaceId: string,
  fn: (admission: WorkspaceKnowledgeWriteAdmission) => Promise<T>
): Promise<T> {
  return getCoreStorageClient(dataRoot).inWorkspace(workspaceId, () =>
    withNotebookGate(dataRoot, { kind: 'workspace', workspaceId }, () => fn({ workspaceId }))
  );
}

function sha256Digest(bytes: Uint8Array | string): string {
  return `sha256:${sha256Hex(bytes)}`;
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
  if (error instanceof FileWorkerError) {
    if (error.code === 'invalid_request') {
      throw new OperationError('invalid_request', 'Invalid Knowledge file request.', 400, {
        cause: error,
      });
    }
    if (error.code === 'not_found') {
      throw new OperationError('not_found', 'Knowledge file not found.', 404, {
        cause: error,
      });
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
  content: StorageContent,
  signal?: AbortSignal
): Promise<string> {
  const contentRoot = resolve(join(knowledgeRootPath(workspaceRoot), 'content'));
  try {
    return await fileWorkerReadVerifiedText(
      {
        root: contentRoot,
        relativePath: content.reference.locator.path,
        expectedByteLength: content.byteLength,
        expectedDigest: content.reference.contentDigest,
      },
      signal
    );
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

export async function writeImmutableContentFileAsync(
  workspaceRoot: string,
  knowledgeBaseId: string,
  workspaceId: string,
  bytes: Buffer,
  mediaType: string,
  signal?: AbortSignal
): Promise<StorageContent> {
  if (bytes.byteLength > STORAGE_LIMITS.contentBytes) {
    throw new NotebookError('invalid_request');
  }
  const digest = sha256Digest(bytes);
  const hex = digest.slice('sha256:'.length);
  const relPath = `sha256/${hex}`;
  const contentRoot = resolve(join(knowledgeRootPath(workspaceRoot), 'content'));
  const targetFile = join(contentRoot, relPath);
  try {
    await fileWorkerWriteContentVerified(targetFile, bytes, digest, { signal });
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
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

export async function readHeadOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  options?: {
    readonly target?: StorageDbTarget<'workspace'> | undefined;
    readonly knowledgeBaseId?: string | undefined;
    readonly checkThreadIds?: readonly string[] | undefined;
    readonly checkTurnIds?: readonly string[] | undefined;
    readonly checkItemIds?: readonly string[] | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const target =
    options?.target ??
    (await workspaceTarget(dataRoot, workspaceId, {
      access: 'read',
      signal: options?.signal,
    }));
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
    },
    { signal: options?.signal }
  );
}

/**
 * Resolves carried external influence (`docs/core/knowledge.md:181`) from the exact parent
 * revision(s) and who writes. Absent or unknown ancestry counts as influenced, and so does what an
 * outside agent of a person sends (`A-PRT-46`).
 */
export async function resolveInheritedNotebookInfluenceAsync(
  notebook: KnowledgeNotebook,
  baseRevision: string,
  writer: {
    readonly actorRef: ActorRef;
    readonly ingress?: AdmittedOperationContext['ingress'] | undefined;
  },
  extraParentRevisions: readonly string[] = []
): Promise<boolean> {
  if (writer.ingress === 'remote-mcp') return true;
  for (const revision of [baseRevision, ...extraParentRevisions]) {
    const inspected = await notebook.inspectRevisionAsync(revision);
    if (inspected.metadata.externallyInfluenced !== false) {
      return true;
    }
  }
  return writer.actorRef.kind !== 'user';
}

/** Verifies that a published Git revision exists on published ancestry and matches expected metadata. */
export async function verifyPublishedGitRevisionAsync(
  notebook: KnowledgeNotebook,
  revision: string,
  expected: {
    readonly requestId?: string | undefined;
    readonly inputDigest?: string | undefined;
    readonly producer?: ActorRef | undefined;
    readonly authority?: NotebookCommitMetadata['authority'] | undefined;
    readonly proposalId?: string | undefined;
    readonly baseRevision?: string | null | undefined;
    readonly sourceReferences?: readonly string[] | undefined;
  }
): Promise<void> {
  try {
    await notebook.assertPublishedAncestryAsync(revision);
    const inspected = await notebook.inspectRevisionAsync(revision);
    if (
      expected.requestId !== undefined &&
      inspected.metadata.changeRequest.requestId !== expected.requestId
    ) {
      throw new NotebookError('recovery_required');
    }
    if (
      expected.inputDigest !== undefined &&
      inspected.metadata.changeRequest.inputDigest !== expected.inputDigest
    ) {
      throw new NotebookError('recovery_required');
    }
    if (
      expected.producer !== undefined &&
      !isDeepStrictEqual(inspected.metadata.producer, expected.producer)
    ) {
      throw new NotebookError('recovery_required');
    }
    if (
      expected.authority !== undefined &&
      !isDeepStrictEqual(inspected.metadata.authority, expected.authority)
    ) {
      throw new NotebookError('recovery_required');
    }
    if (
      expected.proposalId !== undefined &&
      (inspected.metadata.authority.kind !== 'proposal' ||
        inspected.metadata.authority.proposalId !== expected.proposalId)
    ) {
      throw new NotebookError('recovery_required');
    }
    if (expected.baseRevision !== undefined && inspected.parentRevision !== expected.baseRevision) {
      throw new NotebookError('recovery_required');
    }
    if (
      expected.sourceReferences !== undefined &&
      !isDeepStrictEqual(inspected.metadata.sourceReferences, [...expected.sourceReferences])
    ) {
      throw new NotebookError('recovery_required');
    }
  } catch (error) {
    if (error instanceof NotebookError && error.code === 'recovery_required') throw error;
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

async function initializeWorkspaceKnowledgeInsideWrite(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  workspaceName: string | null,
  signal?: AbortSignal,
  writeTarget?: StorageDbTarget<'workspace'>
): Promise<ControlKnowledgeHead> {
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const repoPath = notebookRepoPath(workspaceRoot);
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  // A repository that was in use needs its head. Without one, nobody can say what is published.
  if (!(await notebook.isUnfinishedStart())) throw new NotebookError('recovery_required');
  const target =
    writeTarget ?? (await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }));
  const { knowledgeBaseId } = await fileWorkerEnsureWorkspaceKnowledgeConfig(
    { workspaceRoot, workspaceId, workspaceName },
    signal
  );
  const now = new Date().toISOString();
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(now);
  const schemaContent = await writeImmutableContentFileAsync(
    workspaceRoot,
    knowledgeBaseId,
    workspaceId,
    Buffer.from(scopeSchemaText, 'utf8'),
    'text/yaml',
    signal
  );
  const schemaProjectionPath = join(
    knowledgeRootPath(workspaceRoot),
    'schema',
    'scope-schema.yaml'
  );
  await fileWorkerWriteAtomic(schemaProjectionPath, scopeSchemaText, { signal });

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
  await fileWorkerSyncTree(repoPath, signal);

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
    target,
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

/**
 * Creates the empty notebook of a Workspace when the database has no head. A repository that was in
 * use is never replaced; one whose start did not finish is made again.
 */
export async function ensureWorkspaceKnowledgeInitialized(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  workspaceName: string | null,
  signal?: AbortSignal,
  admission?: WorkspaceKnowledgeWriteAdmission,
  writeTarget?: StorageDbTarget<'workspace'>
): Promise<ControlKnowledgeHead> {
  if (admission?.workspaceId === workspaceId) {
    return initializeWorkspaceKnowledgeInsideWrite(
      dataRoot,
      workspaceId,
      caller,
      workspaceName,
      signal,
      writeTarget
    );
  }
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, () =>
    initializeWorkspaceKnowledgeInsideWrite(dataRoot, workspaceId, caller, workspaceName, signal)
  );
}

export interface LoadedWorkspaceNotebook {
  readonly workspaceRoot: string;
  readonly head: ControlKnowledgeHead;
  readonly scopeSchemaText: string;
  readonly notebook: KnowledgeNotebook;
}

export async function loadNotebookForHead(
  workspaceRoot: string,
  head: ControlKnowledgeHead,
  signal?: AbortSignal
): Promise<LoadedWorkspaceNotebook> {
  const scopeSchemaText = await readVerifiedContentFileAsync(
    workspaceRoot,
    head.schemaContent,
    signal
  );
  const parsedSchema = await fileWorkerParseScopeSchema(scopeSchemaText, signal);
  if (!parsedSchema.ok) throw new NotebookError('recovery_required');
  const notebook = new KnowledgeNotebook({
    repositoryPath: notebookRepoPath(workspaceRoot),
    selectedRevision: head.notebookCommit,
  });
  return { workspaceRoot, head, scopeSchemaText, notebook };
}

/** The notebook as this person reads and changes it. */
export function viewOf(
  dataRoot: string,
  { head, notebook, scopeSchemaText }: LoadedWorkspaceNotebook,
  { caller, signal }: { readonly caller: StorageCaller; readonly signal?: AbortSignal | undefined }
): NotebookView {
  const { knowledgeBaseId, workspaceId } = head;
  return {
    scope: { ...workspaceHistory(dataRoot, workspaceId, caller), signal },
    repoPath: notebook.path,
    identity: {
      ownerScope: { kind: 'workspace', workspaceId },
      knowledgeBaseId,
      scopeSchemaText,
    },
  };
}

/**
 * Reads which pages the people of a Workspace want to review before they change. When the settings
 * of the Workspace are not there, nobody knows, and nothing changes.
 */
export const reviewRequiredPagesIn =
  (runtimeConfig: Pick<RuntimeConfigManager, 'current'>) =>
  (workspaceId: string): readonly string[] => {
    const settings = findWorkspaceConfig(runtimeConfig.current(), workspaceId);
    if (!settings) throw new NotebookError('recovery_required');
    return settings.config.workspace.knowledgeMaintenance?.reviewRequiredPageIds ?? [];
  };

/** Refuses a direct change of a page that somebody has to review first. */
export function assertNoReviewRequired(
  reviewRequiredPageIds: readonly string[],
  paths: readonly string[]
): void {
  if (paths.some((path) => reviewRequiredPageIds.includes(path.slice(0, -'.md'.length))))
    throw new NotebookError('review_required');
}

/** How many Sources one step decodes before other work gets its turn. */
const SOURCES_PER_STEP = 4;

/** Decodes every Source of one revision. A Source that does not fit its owner refuses them all. */
export async function decodeWorkspaceSourcePointers(
  workspaceId: string,
  head: ControlKnowledgeHead,
  scopeSchemaText: string,
  rawPointers: Readonly<Record<string, string>>
): Promise<Map<string, SourcePointer>> {
  const result = new Map<string, SourcePointer>();
  const parsedSchema = await fileWorkerParseScopeSchema(scopeSchemaText);
  for (const [id, content] of Object.entries(rawPointers)) {
    result.set(
      id,
      decodeSourcePointer({
        ownerScope: { kind: 'workspace', workspaceId },
        knowledgeBaseId: head.knowledgeBaseId,
        scopeSchemaText,
        parsedSchema,
        id,
        content,
      })
    );
    if (result.size % SOURCES_PER_STEP === 0) await yieldToMain();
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

async function projectCommittedNotebookPublication(input: {
  readonly notebook: KnowledgeNotebook;
  readonly workspaceId: string;
  readonly operation:
    | 'knowledge.notebook.create'
    | 'knowledge.notebook.update'
    | 'knowledge.notebook.delete'
    | 'knowledge.notebook.restore'
    | 'knowledge.notebook.maintain';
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

/** Authority that the people of a Workspace gave in advance for edits by the Knowledge Manager. */
export interface NotebookDelegation {
  readonly authority: Extract<NotebookCommitMetadata['authority'], { kind: 'delegated' }>;
  /** Throws `review_required` when it is withdrawn or changed. */
  readonly assertCurrent: () => void;
}

/** An edit of the notebook that is published at once. */
interface NotebookEdit {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly baseRevision: string;
  readonly extraInfluenceRevisions?: readonly string[] | undefined;
  readonly summary: string;
  readonly operation:
    | 'knowledge.notebook.create'
    | 'knowledge.notebook.update'
    | 'knowledge.notebook.delete'
    | 'knowledge.notebook.restore'
    | 'knowledge.notebook.maintain';
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly context: AdmittedOperationContext;
  /**
   * On what authority: what the Workspace gave in advance, or for a direct edit of a person or an
   * agent, the pages that it may not change. They are read again just before the edit is stored.
   */
  readonly authority:
    | { readonly delegation: NotebookDelegation }
    | { readonly reviewRequiredPageIds: () => readonly string[] };
  readonly computeChanges: (loaded: {
    readonly head: ControlKnowledgeHead;
    readonly scopeSchemaText: string;
    readonly notebook: KnowledgeNotebook;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly readableSourcePointers: ReadonlyMap<string, SourcePointer>;
  }) => Promise<Readonly<Record<string, string | null>>>;
}

/** One checked edit of the current notebook. Nothing of it is stored yet. */
interface PreparedNotebookEdit extends CheckedNotebookEdit {
  readonly loaded: LoadedWorkspaceNotebook;
}

/** Tells which of the Turns and Items that pages cite the caller may read. */
const workReadableIn =
  (
    dataRoot: string,
    workspaceId: string,
    { caller, signal }: Pick<AdmittedOperationContext, 'caller' | 'signal'>
  ): ReadableWork =>
  async (turnIds, itemIds) => {
    const { turns, items } = await readHeadOffMain(dataRoot, workspaceId, caller, {
      checkTurnIds: turnIds,
      checkItemIds: itemIds,
      signal,
    });
    const readable = (found: Readonly<Record<string, { exists: boolean; readable: boolean }>>) =>
      Object.keys(found).filter((id) => found[id]?.exists && found[id].readable);
    return { turnIds: readable(turns), itemIds: readable(items) };
  };

/** Checks an edit against the current notebook and against everything that its pages refer to. */
async function prepareNotebookEdit(
  dataRoot: string,
  input: Pick<NotebookEdit, 'workspaceId' | 'baseRevision' | 'computeChanges' | 'context'> & {
    readonly target: StorageDbTarget<'workspace'>;
    readonly reviewState: 'user-authored' | 'delegated';
    readonly reviewRequiredPageIds?: (() => readonly string[]) | undefined;
  }
): Promise<PreparedNotebookEdit> {
  const { workspaceId, baseRevision, context, reviewState, target } = input;
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
    target,
    signal: context.signal,
  });
  if (!readRes.head || readRes.head.notebookCommit !== baseRevision) {
    throw new NotebookError('conflict', readRes.head?.notebookCommit);
  }

  const loaded = await loadNotebookForHead(workspaceRoot, readRes.head, context.signal);
  const baseFiles = await loaded.notebook.readContentAsync(baseRevision);
  const rawSources = await loaded.notebook.readSourcePointersAsync(baseRevision);
  const allPointers = await decodeWorkspaceSourcePointers(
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
  for (const [id, pointer] of allPointers) {
    if (isSourceLineageReadable(pointer, lineage.threads, lineage.turns)) {
      readablePointers.set(id, pointer);
    }
  }

  const changes = await input.computeChanges({
    head: loaded.head,
    scopeSchemaText: loaded.scopeSchemaText,
    notebook: loaded.notebook,
    baseFiles,
    readableSourcePointers: readablePointers,
  });
  const paths = Object.keys(changes);
  assertNoReviewRequired(input.reviewRequiredPageIds?.() ?? [], paths);
  await assertPublishable(viewOf(dataRoot, loaded, context), {
    before: baseRevision,
    after: baseRevision,
    edit: changes,
    paths,
  });
  const checked = await checkNotebookEdit({
    ownerScope: { kind: 'workspace', workspaceId },
    knowledgeBaseId: loaded.head.knowledgeBaseId,
    scopeSchemaText: loaded.scopeSchemaText,
    baseFiles,
    changes,
    sources: readablePointers,
    reviewState,
    readableWork: workReadableIn(dataRoot, workspaceId, context),
  });
  return { loaded, ...checked };
}

async function publishNotebookEdit(dataRoot: string, input: NotebookEdit) {
  const { workspaceId, requestId, baseRevision, summary, operation, semanticInput, context } =
    input;
  const actor = context.actorRef;
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const { ops } = knowledgeStorageOperations;
  const writeOp = {
    'knowledge.notebook.create': ops.notebookCreateCommit,
    'knowledge.notebook.update': ops.notebookUpdateCommit,
    'knowledge.notebook.delete': ops.notebookDeleteCommit,
    'knowledge.notebook.restore': ops.notebookRestoreCommit,
    'knowledge.notebook.maintain': ops.notebookMaintainCommit,
  }[operation];
  const delegation = 'delegation' in input.authority ? input.authority.delegation : null;
  const reviewRequiredPageIds =
    'delegation' in input.authority ? undefined : input.authority.reviewRequiredPageIds;
  const authority: NotebookCommitMetadata['authority'] = delegation?.authority ?? {
    kind: 'direct',
    instructionReference: `${operation}:${requestId}`,
  };

  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
    const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
      access: 'write',
      signal: context.signal,
    });
    const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      writeTarget,
      writeOp,
      {
        workspaceId,
        caller: context.caller,
        requestId,
        actor,
        semanticInput,
      },
      { signal: context.signal }
    );
    if (replay) {
      const loaded = await loadNotebookForHead(workspaceRoot, replay.value.head, context.signal);
      await loaded.notebook
        .syncPublishedRefAsync(replay.value.head.notebookCommit)
        .catch(() => undefined);
      await verifyPublishedGitRevisionAsync(loaded.notebook, replay.value.notebookRevision, {
        requestId,
        inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
        producer: actor,
        authority,
        baseRevision: replay.value.baseRevision,
        sourceReferences: replay.value.sourceReferences,
      });
      return projectCommittedNotebookPublication({
        notebook: loaded.notebook,
        workspaceId,
        operation,
        requestId,
        baseRevision: replay.value.baseRevision ?? baseRevision,
        notebookRevision: replay.value.notebookRevision,
      });
    }

    const { loaded, changes, sourceReferences } = await prepareNotebookEdit(dataRoot, {
      ...input,
      target: writeTarget,
      reviewState: delegation ? 'delegated' : 'user-authored',
      reviewRequiredPageIds,
    });
    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
      loaded.notebook,
      baseRevision,
      context,
      input.extraInfluenceRevisions
    );
    const metadata: NotebookCommitMetadata = {
      summary,
      changeRequest: { requestId, inputDigest },
      producer: actor,
      authority,
      sourceReferences: [...sourceReferences],
      externallyInfluenced,
    };

    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision,
      changes,
      metadata,
    });
    await loaded.notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
    await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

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
      sourceReferences: [...sourceReferences],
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

    delegation?.assertCurrent();
    assertNoReviewRequired(reviewRequiredPageIds?.() ?? [], Object.keys(changes));
    const committed = await getCoreStorageClient(dataRoot).write(
      writeTarget,
      writeOp,
      {
        workspaceId,
        caller: context.caller,
        requestId,
        actor,
        committedRevision: candidateRevision,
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

    return projectCommittedNotebookPublication({
      notebook: new KnowledgeNotebook({
        repositoryPath: notebookRepoPath(workspaceRoot),
        selectedRevision: committed.value.head.notebookCommit,
      }),
      workspaceId,
      operation,
      requestId,
      baseRevision: committed.value.baseRevision ?? baseRevision,
      notebookRevision: committed.value.notebookRevision,
    });
  });
}

/** An edit that one run of the Knowledge Manager made of the notebook that it started from. */
export interface MaintainedNotebookEdit {
  readonly workspaceId: string;
  /** The same for each attempt of one run, so that the run changes the notebook at most once. */
  readonly requestId: string;
  readonly baseRevision: string;
  readonly summary: string;
  readonly changes: Readonly<Record<string, string | null>>;
  /** The Knowledge Manager as the actor, on the authority of the person who is responsible. */
  readonly context: AdmittedOperationContext;
}

/** Publishes an edit of the Knowledge Manager on the authority that the Workspace gave in advance. */
export async function publishMaintainedNotebook(
  dataRoot: string,
  { changes, ...edit }: MaintainedNotebookEdit,
  delegation: NotebookDelegation
): Promise<{ readonly notebookRevision: string }> {
  const { workspaceId, baseRevision, summary } = edit;
  const { settingReference, settingDigest } = delegation.authority;
  return publishNotebookEdit(dataRoot, {
    ...edit,
    operation: 'knowledge.notebook.maintain',
    semanticInput: {
      workspaceId,
      baseRevision,
      summary,
      changes,
      setting: { settingReference, settingDigest },
    },
    authority: { delegation },
    computeChanges: async () => changes,
  });
}

/** The changed pages as a Proposal lists them. */
const inPathOrder = (changes: Readonly<Record<string, string | null>>) =>
  Object.entries(changes)
    .map(([path, content]) => ({ path, content }))
    .sort((left, right) => compareCodeUnits(left.path, right.path));

/** Keeps an edit of the Knowledge Manager as a Proposal, which a person decides exactly as it is. */
export async function proposeMaintainedNotebook(
  dataRoot: string,
  edit: MaintainedNotebookEdit
): Promise<{ readonly proposalId: string; readonly candidateRevision: string }> {
  const { workspaceId, requestId, baseRevision, summary, context } = edit;
  const { actorRef: actor, caller, signal } = context;
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const proposalId = knowledgeProposalId(ownerScope, requestId);
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
    const { loaded, changes, sourceReferences } = await prepareNotebookEdit(dataRoot, {
      ...edit,
      target,
      reviewState: 'delegated',
      computeChanges: async () => edit.changes,
    });
    const changed = inPathOrder(changes);
    const contentDigest = pageDigest(JSON.stringify(changed));
    const semanticInput = {
      workspaceId,
      baseRevision,
      knowledgePageId: null,
      contentDigest,
      sourceReferences: [...sourceReferences],
      rationale: summary,
    };
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision,
      changes,
      metadata: {
        summary,
        changeRequest: { requestId, inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}` },
        producer: actor,
        authority: { kind: 'proposal', proposalId },
        sourceReferences: [...sourceReferences],
        externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
          loaded.notebook,
          baseRevision,
          context
        ),
      },
    });
    await loaded.notebook.retainCandidateAsync({ proposalId, candidateRevision });
    const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
    await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), signal);
    const { knowledgeBaseId } = loaded.head;
    const documentContent = await writeImmutableContentFileAsync(
      workspaceRoot,
      knowledgeBaseId,
      workspaceId,
      Buffer.from(
        serializeKnowledgeProposalRecord({
          id: proposalId,
          workspaceId,
          operation: 'notebook-change',
          ownerScope,
          baseRevision,
          candidateRevision,
          changes: changed,
          contentDigest,
          sourceReferences: [...sourceReferences],
          rationale: summary,
          producer: actor,
          createdAt: new Date().toISOString(),
        })
      ),
      'text/markdown',
      signal
    );
    await getCoreStorageClient(dataRoot).write(
      target,
      knowledgeStorageOperations.ops.proposalDraftCommit,
      {
        workspaceId,
        caller,
        requestId,
        actor,
        proposalId,
        proposal: {
          workspaceId,
          knowledgeBaseId,
          proposalId,
          baseRevision,
          candidateRevision,
          contentDigest,
          documentContent,
          target: { changedPageIds: changed.map(({ path }) => path.slice(0, -'.md'.length)) },
        },
        semanticInput,
        audits: [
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
        ],
      },
      { signal }
    );
    return { proposalId, candidateRevision };
  });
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
  /** The pages that a Workspace lets nobody change without a Review, as its settings are now. */
  readonly reviewRequiredPageIds: (workspaceId: string) => readonly string[];
}): CoreKnowledgeHandlers {
  const { dataRoot } = dependencies;
  const directly = (workspaceId: string) => ({
    reviewRequiredPageIds: () => dependencies.reviewRequiredPageIds(workspaceId),
  });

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
        return await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async (admission) => {
          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const replay = await getCoreStorageClient(dataRoot).findReplay(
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
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const loaded = await loadNotebookForHead(
              workspaceRoot,
              replay.value.head,
              context.signal
            );
            await loaded.notebook
              .syncPublishedRefAsync(replay.value.head.notebookCommit)
              .catch(() => undefined);
            await verifyPublishedGitRevisionAsync(loaded.notebook, replay.value.committedRevision, {
              requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer: actor,
              authority: {
                kind: 'direct',
                instructionReference: `knowledge.source.register:${requestId}`,
              },
              baseRevision: replay.value.baseRevision,
              sourceReferences: replay.value.sourceReferences,
            });
            const rawPointers = await loaded.notebook.readSourcePointersAsync(
              replay.value.committedRevision
            );
            const existingRaw = rawPointers[replay.value.sourceId];
            if (!existingRaw) throw new NotebookError('recovery_required');
            const pointer = decodeSourcePointer({
              ownerScope: { kind: 'workspace', workspaceId },
              knowledgeBaseId: loaded.head.knowledgeBaseId,
              scopeSchemaText: loaded.scopeSchemaText,
              id: replay.value.sourceId,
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

          const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
            target: writeTarget,
            ...(input.originatingThreadId ? { checkThreadIds: [input.originatingThreadId] } : {}),
            ...(input.originatingTurnId ? { checkTurnIds: [input.originatingTurnId] } : {}),
            signal: context.signal,
          });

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
              context.signal,
              admission,
              writeTarget
            ));
          const loaded = await loadNotebookForHead(workspaceRoot, head, context.signal);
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
          await fileWorkerWriteAtomic(rawDestination, rawBytes, { signal: context.signal });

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
            ownerScope,
            knowledgeBaseId: loaded.head.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            source: sourceMetadata,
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
          const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
            loaded.notebook,
            loaded.head.notebookCommit,
            context
          );
          const candidateRevision = await loaded.notebook.prepareSourcePointersAsync({
            baseRevision: loaded.head.notebookCommit,
            changes: { [sourceId]: pointerContent },
            metadata: {
              summary: `Capture Source: ${input.title}`,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [],
              externallyInfluenced,
            },
          });
          await loaded.notebook.verifyCandidateForPublishAsync({
            baseRevision: loaded.head.notebookCommit,
            candidateRevision,
          });
          await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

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
          }).readSourcePointersAsync(committed.value.committedRevision);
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
          if (
            await fileWorkerExists(
              notebookRepoPath(workspaceRootPath(dataRoot, input.workspaceId)),
              context.signal
            )
          ) {
            throw new NotebookError('recovery_required');
          }
          return ListKnowledgeSourcesResponseSchema.parse({ items: [] });
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head,
          context.signal
        );
        const rawPointers = await loaded.notebook.readSourcePointersAsync(
          loaded.head.notebookCommit
        );
        const pointers = await decodeWorkspaceSourcePointers(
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
          if (
            await fileWorkerExists(
              notebookRepoPath(workspaceRootPath(dataRoot, input.workspaceId)),
              context.signal
            )
          ) {
            throw new NotebookError('recovery_required');
          }
          throw new OperationError('not_found', 'Knowledge Source not found.', 404);
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head,
          context.signal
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
          head = await withWorkspaceKnowledgeWrite(
            dataRoot,
            input.workspaceId,
            async (admission) => {
              const writeTarget = await workspaceTarget(dataRoot, input.workspaceId, {
                access: 'write',
                signal: context.signal,
              });
              const recheck = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
                target: writeTarget,
                signal: context.signal,
              });
              return (
                recheck.head ??
                ensureWorkspaceKnowledgeInitialized(
                  dataRoot,
                  input.workspaceId,
                  context.caller,
                  recheck.workspaceName,
                  context.signal,
                  admission,
                  writeTarget
                )
              );
            }
          );
        }
        const loaded = await loadNotebookForHead(
          workspaceRootPath(dataRoot, input.workspaceId),
          head,
          context.signal
        );
        const view = viewOf(dataRoot, loaded, context);
        const allPages = await fileWorkerListNotebookPages(
          {
            repoPath: view.repoPath,
            revision: loaded.head.notebookCommit,
            identity: view.identity,
          },
          context.signal
        );
        const readable = await mayRead(
          view.scope,
          allPages.map(({ origins }) => origins)
        );
        const visible = allPages.flatMap(({ origins: _, ...page }, index) =>
          readable[index] ? [page] : []
        );
        const filtered = input.cursor
          ? visible.filter((entry) => entry.id > input.cursor!)
          : visible;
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
        const result = await publishNotebookEdit(dataRoot, {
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
          authority: directly(input.workspaceId),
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
        const result = await publishNotebookEdit(dataRoot, {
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
          authority: directly(input.workspaceId),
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
        const result = await publishNotebookEdit(dataRoot, {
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
          authority: directly(input.workspaceId),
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
        const compared = await compareForReader(
          viewOf(dataRoot, loaded, context),
          history.revisions.map(({ metadata, parentRevision, revision }) => ({
            before: parentRevision,
            after: revision,
            // The summary of a Proposal tells what it names, also when it changed no text.
            references: metadata.authority.kind === 'proposal' ? metadata.sourceReferences : [],
          }))
        );
        const revisions = history.revisions.map(({ metadata, parentRevision, revision }, index) => {
          const change = compared[index];
          const identity = { revision, parentRevision };
          return change?.isVisible
            ? {
                ...identity,
                availability: 'available' as const,
                summary: metadata.summary,
                producer: metadata.producer,
                changedPaths: [...change.changedPaths],
              }
            : { ...identity, availability: 'unavailable' as const };
        });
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
        if (paths.some((path) => !Object.hasOwn(before, path) && !Object.hasOwn(after, path)))
          throw pageUnavailable();
        await assertVisible(viewOf(dataRoot, loaded, context), {
          before: input.baseRevision,
          after: input.fromRevision,
          paths,
        });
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
        const result = await publishNotebookEdit(dataRoot, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          extraInfluenceRevisions: [input.fromRevision],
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
          authority: directly(input.workspaceId),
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
        return await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            knowledgeStorageOperations.ops.proposalDraftCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const stored = replay.value.proposalState.proposal;
            const docText = await readVerifiedContentFileAsync(
              workspaceRoot,
              stored.documentContent,
              context.signal
            );
            const meta = parseKnowledgeProposalDocumentMetadata(docText);
            const loaded = await loadNotebookForHead(
              workspaceRoot,
              replay.value.head,
              context.signal
            );
            const retained = await loaded.notebook
              .retainedCandidateAsync(stored.proposalId)
              .catch(() => null);
            if (
              !retained ||
              retained.revision !== stored.candidateRevision ||
              retained.parentRevision !== stored.baseRevision ||
              retained.metadata.changeRequest.requestId !== requestId ||
              !isDeepStrictEqual(retained.metadata.producer, actor) ||
              !isDeepStrictEqual(retained.metadata.authority, { kind: 'proposal', proposalId })
            ) {
              throw new NotebookError('recovery_required');
            }
            const storedPageId =
              'knowledgePageId' in stored.target ? stored.target.knowledgePageId : null;
            const storedDocDigest = `sha256:${sha256CanonicalJson({
              workspaceId,
              baseRevision: stored.baseRevision,
              knowledgePageId: storedPageId,
              contentDigest: stored.contentDigest,
              sourceReferences: [...meta.sourceReferences],
              rationale: meta.rationale,
              confidence: meta.confidence,
            })}`;
            if (retained.metadata.changeRequest.inputDigest !== storedDocDigest) {
              throw new NotebookError('recovery_required');
            }
            if (storedDocDigest !== `sha256:${sha256CanonicalJson(semanticInput)}`) {
              throw new IdempotencyKeyConflictError();
            }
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

          const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
            target: writeTarget,
            signal: context.signal,
          });
          if (!readRes.head || readRes.head.notebookCommit !== input.baseRevision) {
            throw new NotebookError('conflict', readRes.head?.notebookCommit);
          }

          const loaded = await loadNotebookForHead(workspaceRoot, readRes.head, context.signal);
          const baseFiles = await loaded.notebook.readContentAsync(input.baseRevision);
          const rawSources = await loaded.notebook.readSourcePointersAsync(input.baseRevision);
          const allPointers = await decodeWorkspaceSourcePointers(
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
          await assertPublishable(viewOf(dataRoot, loaded, context), {
            before: input.baseRevision,
            after: input.baseRevision,
            edit: { [pagePath]: input.canonicalPageBytes },
            paths: [pagePath],
            references: input.sourceReferences,
          });
          const pageScopeId = `page/workspace/${workspaceId}/${loaded.head.knowledgeBaseId}`;
          const pageSourceRefs = [
            ...new Set([
              ...input.sourceReferences,
              ...extractPageSourceRefs(pagePath, input.canonicalPageBytes),
            ]),
          ];
          const refCheck = await resolveReferenceChecks({
            ownerScope,
            pageScopeId,
            filesForPins: baseFiles,
            readableSources: readableSourceDigests,
            referencesByPage: new Map([[input.knowledgePageId, pageSourceRefs]]),
            readableWork: workReadableIn(dataRoot, workspaceId, context),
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
          const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
            loaded.notebook,
            input.baseRevision,
            context
          );
          const candidateRevision = await loaded.notebook.prepareAsync({
            baseRevision: input.baseRevision,
            changes: { [pagePath]: input.canonicalPageBytes },
            metadata: {
              summary: input.rationale,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [...input.sourceReferences],
              externallyInfluenced,
            },
          });
          try {
            await loaded.notebook.retainCandidateAsync({ proposalId, candidateRevision });
          } catch (error) {
            const retained = await loaded.notebook
              .retainedCandidateAsync(proposalId)
              .catch(() => null);
            if (
              !retained ||
              retained.revision !== candidateRevision ||
              retained.parentRevision !== input.baseRevision
            ) {
              throw new NotebookError('recovery_required', undefined, undefined, undefined, {
                cause: error,
              });
            }
          }
          await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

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
            'text/markdown',
            context.signal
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

          await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalDraftCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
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
        if (!row.proposalState || !row.head) throw pageUnavailable();
        const { proposal, reviews } = row.proposalState;
        const workspaceRoot = workspaceRootPath(dataRoot, input.workspaceId);
        // The document holds what it names, and its bytes must be the stored ones.
        const document = await readVerifiedContentFileAsync(
          workspaceRoot,
          proposal.documentContent,
          context.signal
        );
        const loaded = await loadNotebookForHead(workspaceRoot, row.head, context.signal);
        // Nothing else tells of the Proposal before this check, also not that its base is old.
        const comparison = comparisonOfProposal(
          proposal,
          parseKnowledgeProposalDocumentMetadata(document)
        );
        await assertVisible(viewOf(dataRoot, loaded, context), comparison);
        const isAccepted = reviews.at(-1)?.decision === 'accepted';
        if (!isAccepted && row.head.notebookCommit !== proposal.baseRevision) {
          throw new OperationError(
            'conflict',
            'Saved Proposal base is stale. Create a new Proposal.',
            409
          );
        }
        const [before, after] = await Promise.all([
          loaded.notebook.readContentAsync(proposal.baseRevision),
          loaded.notebook.readContentAsync(proposal.candidateRevision),
        ]);
        const { paths } = comparison;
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
        const reviewId = deriveKnowledgeReviewId(workspaceId, proposalId, requestId);
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          proposalId,
          decision: input.decision,
          proposalDigest: input.proposalDigest,
          baseRevision: input.baseRevision,
          candidateRevision: input.candidateRevision,
        };

        return await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReviewCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
              reviewId,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            if (replay.value.review.decision === 'accepted') {
              const storedProposal = replay.value.proposalState.proposal;
              const loaded = await loadNotebookForHead(
                workspaceRoot,
                replay.value.head,
                context.signal
              );
              await loaded.notebook
                .syncPublishedRefAsync(replay.value.head.notebookCommit)
                .catch(() => undefined);
              await verifyPublishedGitRevisionAsync(
                loaded.notebook,
                storedProposal.candidateRevision,
                {
                  proposalId,
                  baseRevision: storedProposal.baseRevision,
                  producer: replay.value.admittedProducer,
                  sourceReferences: replay.value.admittedSourceReferences,
                }
              );
              if ('knowledgePageId' in storedProposal.target) {
                const publishedFiles = await loaded.notebook.readContentAsync(
                  storedProposal.candidateRevision
                );
                const pageBytes = publishedFiles[`${storedProposal.target.knowledgePageId}.md`];
                if (
                  pageBytes === undefined ||
                  pageDigest(pageBytes) !== storedProposal.contentDigest
                ) {
                  throw new NotebookError('recovery_required');
                }
              }
            }
            return SubmitKnowledgeProposalDecisionResponseSchema.parse({
              review: replay.value.review,
              application: projectProposalApplication(
                replay.value.proposalState.proposal,
                replay.value.review
              ),
            });
          }

          const readRow = await getCoreStorageClient(dataRoot).read(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReadRow,
            {
              workspaceId,
              proposalId,
              caller: context.caller,
            },
            { signal: context.signal }
          );

          const unknown = () =>
            new OperationError('not_found', 'Knowledge Proposal not found.', 404);
          if (!readRow.proposalState || !readRow.head) throw unknown();
          const { proposal, reviews } = readRow.proposalState;
          const document = await readVerifiedContentFileAsync(
            workspaceRoot,
            proposal.documentContent,
            context.signal
          );
          const loaded = await loadNotebookForHead(workspaceRoot, readRow.head, context.signal);
          const view = viewOf(dataRoot, loaded, context);
          const comparison = comparisonOfProposal(
            proposal,
            parseKnowledgeProposalDocumentMetadata(document)
          );
          const [seen] = await compareForReader(view, [comparison]);
          if (!seen?.isVisible) throw unknown();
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
          let acceptedEvidence: KnowledgeNotebookAdmission | undefined;
          const audits = [];

          if (input.decision === 'accepted') {
            if (loaded.head.notebookCommit !== proposal.baseRevision) {
              throw new NotebookError('conflict', loaded.head.notebookCommit);
            }
            await assertPublishable(view, comparison);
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
            acceptedEvidence = {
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
                notebookAdmission: acceptedEvidence,
                summary: 'Reviewed Knowledge Proposal admitted for publication.',
              })
            );
          }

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
              ...(acceptedEvidence ? { notebookAdmission: acceptedEvidence } : {}),
              summary: `Knowledge Proposal ${input.decision}.`,
            })
          );

          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReviewCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
              reviewId,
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
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          proposalId,
          baseRevision: input.baseRevision,
          reviewId: input.reviewId,
          knowledgePageId: input.knowledgePageId,
          expectedContentDigest: input.expectedContentDigest,
          confirmRemoval: input.confirmRemoval ?? false,
        };

        return await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
          const pagePath = `${input.knowledgePageId}.md`;
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReverseCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const loaded = await loadNotebookForHead(
              workspaceRoot,
              replay.value.head,
              context.signal
            );
            await loaded.notebook
              .syncPublishedRefAsync(replay.value.head.notebookCommit)
              .catch(() => undefined);
            await verifyPublishedGitRevisionAsync(loaded.notebook, replay.value.notebookRevision, {
              requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer: actor,
              authority: {
                kind: 'direct',
                instructionReference: `knowledge.proposal.reverse:${requestId}`,
              },
              baseRevision: replay.value.baseRevision,
              sourceReferences: replay.value.sourceReferences,
            });
            const reversedFiles = await loaded.notebook.readContentAsync(
              replay.value.notebookRevision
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
                notebookRevision: replay.value.notebookRevision,
              },
            });
          }

          const readRow = await getCoreStorageClient(dataRoot).read(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReadRow,
            {
              workspaceId,
              proposalId,
              caller: context.caller,
            },
            { signal: context.signal }
          );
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

          const loaded = await loadNotebookForHead(workspaceRoot, readRow.head, context.signal);
          if (loaded.head.notebookCommit !== input.baseRevision) {
            throw new NotebookError('conflict', loaded.head.notebookCommit);
          }
          await verifyPublishedGitRevisionAsync(loaded.notebook, proposal.candidateRevision, {
            proposalId,
            baseRevision: proposal.baseRevision,
          });
          const [currentFiles, acceptedFiles] = await Promise.all([
            loaded.notebook.readContentAsync(input.baseRevision),
            loaded.notebook.readContentAsync(proposal.candidateRevision),
          ]);
          const acceptedBytes = acceptedFiles[pagePath];
          if (acceptedBytes === undefined) {
            throw new NotebookError('recovery_required');
          }
          const currentBytes = currentFiles[pagePath];
          if (
            currentBytes === undefined ||
            currentBytes !== acceptedBytes ||
            pageDigest(currentBytes) !== acceptedReview.contentDigest ||
            pageDigest(currentBytes) !== proposal.contentDigest ||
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
          const { reviewRequiredPageIds } = directly(workspaceId);
          assertNoReviewRequired(reviewRequiredPageIds(), [pagePath]);
          await assertPublishable(viewOf(dataRoot, loaded, context), {
            before: input.baseRevision,
            after: input.baseRevision,
            edit: { [pagePath]: normalizedAfter },
            paths: [pagePath],
          });
          const candidateFiles: Record<string, string> = { ...currentFiles };
          if (normalizedAfter === null) delete candidateFiles[pagePath];
          else candidateFiles[pagePath] = normalizedAfter;

          const rawSources = await loaded.notebook.readSourcePointersAsync(input.baseRevision);
          const allPointers = await decodeWorkspaceSourcePointers(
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
            ownerScope,
            pageScopeId,
            filesForPins: candidateFiles,
            readableSources: readableSourceDigests,
            referencesByPage:
              normalizedAfter === null
                ? new Map()
                : new Map([
                    [input.knowledgePageId, extractPageSourceRefs(pagePath, normalizedAfter)],
                  ]),
            readableWork: workReadableIn(dataRoot, workspaceId, context),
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
          const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
            loaded.notebook,
            input.baseRevision,
            context,
            [proposal.candidateRevision, proposal.baseRevision]
          );
          const candidateRevision = await loaded.notebook.prepareAsync({
            baseRevision: input.baseRevision,
            changes: { [pagePath]: normalizedAfter },
            metadata: {
              summary: `Reverse Knowledge Proposal ${proposalId}`,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [...validation.sourceReferences],
              externallyInfluenced,
            },
          });
          await loaded.notebook.verifyCandidateForPublishAsync({
            baseRevision: input.baseRevision,
            candidateRevision,
          });
          await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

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

          assertNoReviewRequired(reviewRequiredPageIds(), [pagePath]);
          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            knowledgeStorageOperations.ops.proposalReverseCommit,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              committedRevision: candidateRevision,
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

/** Reads what each stored Proposal says of itself, and what decides who may see it. */
export function readProposalDocuments(
  workspaceRoot: string,
  proposals: readonly ControlKnowledgeProposal[],
  signal?: AbortSignal
) {
  return Promise.all(
    proposals.map(async (proposal) => {
      const metadata = parseKnowledgeProposalDocumentMetadata(
        await readVerifiedContentFileAsync(workspaceRoot, proposal.documentContent, signal)
      );
      return { metadata, comparison: comparisonOfProposal(proposal, metadata) };
    })
  );
}

/** Projects pending/deferred Knowledge Proposals into the unified Human Attention Action Center. */
export function createKnowledgeReviewAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, context, threadId }) => {
    try {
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
      const open = listed.proposals.filter(({ reviews }) => {
        const decision = reviews.at(-1)?.decision;
        return decision !== 'accepted' && decision !== 'rejected';
      });
      if (open.length === 0) return [];
      const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
      const loaded = await loadNotebookForHead(workspaceRoot, listed.head, context.signal);
      const documents = await readProposalDocuments(
        workspaceRoot,
        open.map(({ proposal }) => proposal),
        context.signal
      );
      const compared = await compareForReader(
        viewOf(dataRoot, loaded, context),
        documents.map(({ comparison }) => comparison)
      );
      const rows: HumanAttentionRow[] = [];
      for (const [index, entry] of open.entries()) {
        if (!compared[index]?.isVisible) continue;
        const latest = entry.reviews.at(-1);
        const { proposal } = entry;
        const { rationale, createdAt } = documents[index]!.metadata;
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
    } catch (error) {
      mapKnowledgeError(error);
    }
  };
}
