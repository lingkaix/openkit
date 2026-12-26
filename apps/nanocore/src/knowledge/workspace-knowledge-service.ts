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
  ListWorkspaceNotebookMasksResponseSchema,
  MaskWorkspaceNotebookPageResponseSchema,
  ReadKnowledgeSourceResponseSchema,
  RegisterKnowledgeSourceResponseSchema,
  RestoreKnowledgeNotebookResponseSchema,
  ReverseKnowledgeProposalResponseSchema,
  SubmitKnowledgeProposalDecisionResponseSchema,
  UnmaskWorkspaceNotebookPagesResponseSchema,
  UpdateKnowledgeNotebookResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  compareCodeUnits,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { KnowledgeProposalPageIdSchema } from '@openkit/protocol/retained';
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
import { readTakenContext } from '../runtime/worker-context-record.js';
import { contextIsExternallyInfluenced } from '../security/context-influence.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  FileWorkerError,
  fileWorkerEnsureWorkspaceKnowledgeConfig,
  fileWorkerExists,
  fileWorkerListNotebookPages,
  fileWorkerParseScopeSchema,
  fileWorkerSyncTree,
  fileWorkerWriteAtomic,
  fileWorkerWriteContentVerified,
} from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  coreTarget,
  workspaceTarget,
  workspaceTargetOperations,
} from '../storage/workspace-target.js';
import {
  type KnowledgeThreadVisibility,
  type KnowledgeTurnVisibility,
  workspaceNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import {
  deriveKnowledgeSourceId,
  type KnowledgeProposalRecord,
  type KnowledgeProposalReviewRecord,
  knowledgeProposalId,
  type NotebookDecisionRecord,
  type NotebookHeadRecord,
  type NotebookProposalState,
  type NotebookProposalVersionRecord,
  type NotebookSuppressionRecord,
  notebookAuditEventId,
} from './knowledge-records.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
  validateNotebookFiles,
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
  pageScopeOf,
  type ReadableWork,
  resolveReferenceChecks,
  validateNotebookOffMain,
} from './notebook-edit.js';
import { withNotebookGate } from './notebook-gate.js';
import {
  assertTouchedPathsUnchanged,
  filterStaleOpenProposalsAsync,
  filterVisibleProposalRevisionFilesAsync,
  headCheckFailedError,
  type RevisingProposalContext,
  rebaseProposalChangesOntoHead,
  resolveEditBaseAsync,
  resolveProposalDraftTarget,
} from './notebook-rebase.js';
import {
  assertValidMaskReason,
  decidingHumanActor,
  expandSuppressionSourceRefs,
  findProposalSuppressedPageIds,
  indexActiveSuppressions,
  isNavigationFile,
  navigationLinksSuppressedPage,
  paginateNotebookMasks,
  projectNotebookMaskRecord,
  suppressedPageConflictError,
  suppressNotebookPageAsync,
} from './notebook-suppressions.js';
import { pageDigest } from './notebook-validation.js';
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
    | 'knowledge.notebook.mask'
    | 'knowledge.notebook.unmask'
    | 'knowledge.notebook.masks'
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
    readonly proposalId?: string | undefined;
    readonly includeProposals?: boolean | undefined;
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
    workspaceNotebookStorageOperations.ops.read,
    {
      workspaceId,
      caller,
      ...(options?.knowledgeBaseId ? { knowledgeBaseId: options.knowledgeBaseId } : {}),
      ...(options?.proposalId ? { proposalId: options.proposalId } : {}),
      ...(options?.includeProposals ? { includeProposals: true } : {}),
      ...(options?.checkThreadIds?.length ? { checkThreadIds: [...options.checkThreadIds] } : {}),
      ...(options?.checkTurnIds?.length ? { checkTurnIds: [...options.checkTurnIds] } : {}),
      ...(options?.checkItemIds?.length ? { checkItemIds: [...options.checkItemIds] } : {}),
    },
    { signal: options?.signal }
  );
}

/**
 * Resolves carried external influence (`A-KNW-23`) from the exact parent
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
    readonly decidedRevision?: string | undefined;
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
      expected.decidedRevision !== undefined &&
      inspected.metadata.decidedRevision !== expected.decidedRevision
    ) {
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
  signal?: AbortSignal,
  writeTarget?: StorageDbTarget<'workspace'>
): Promise<NotebookHeadRecord> {
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const repoPath = notebookRepoPath(workspaceRoot);
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  // A repository that was in use needs its head. Without one, nobody can say what is published.
  if (!(await notebook.isUnfinishedStart())) throw new NotebookError('recovery_required');
  const target =
    writeTarget ?? (await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }));
  const existingNotebookState = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceNotebookStorageOperations.ops.read,
    { workspaceId, caller, includeAllSuppressions: true },
    { signal }
  );
  const preferredKnowledgeBaseId = existingNotebookState.suppressions[0]?.knowledgeBaseId;
  const { knowledgeBaseId } = await fileWorkerEnsureWorkspaceKnowledgeConfig(
    {
      workspaceRoot,
      workspaceId,
      ...(preferredKnowledgeBaseId !== undefined ? { preferredKnowledgeBaseId } : {}),
    },
    signal
  );
  const now = new Date().toISOString();
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(now);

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
      scopeSchemaText,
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

  const initialHead: NotebookHeadRecord = {
    knowledgeBaseId,
    notebookCommit: initialRevision,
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
  const resource = `knowledge-notebook:${initialRevision}`;
  const audits = (['knowledge.notebook.admit', 'knowledge.notebook.initialize'] as const).map(
    (action) =>
      prepareAuditEvent({
        auditEventId: notebookAuditEventId({
          ownerScope,
          action,
          resource,
          actor: producer,
          requestId,
        }),
        workspaceId,
        requestId,
        actor: producer,
        category: 'knowledge',
        action,
        outcome: 'succeeded',
        resource,
        notebookAdmission: evidence,
        summary: 'Initial notebook publication evidence retained.',
      })
  );
  const committed = await getCoreStorageClient(dataRoot).write(
    target,
    workspaceNotebookStorageOperations.ops.initialize,
    {
      workspaceId,
      caller,
      head: initialHead,
      audits,
    },
    { signal }
  );
  if (committed.value.initialized) {
    const finalNotebook = new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: committed.value.head.notebookCommit,
    });
    await finalNotebook
      .syncPublishedRefAsync(committed.value.head.notebookCommit)
      .catch(() => undefined);
  }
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
  signal?: AbortSignal,
  admission?: WorkspaceKnowledgeWriteAdmission,
  writeTarget?: StorageDbTarget<'workspace'>
): Promise<NotebookHeadRecord> {
  if (admission?.workspaceId === workspaceId) {
    return initializeWorkspaceKnowledgeInsideWrite(
      dataRoot,
      workspaceId,
      caller,
      signal,
      writeTarget
    );
  }
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, () =>
    initializeWorkspaceKnowledgeInsideWrite(dataRoot, workspaceId, caller, signal)
  );
}

export interface LoadedWorkspaceNotebook {
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly head: NotebookHeadRecord;
  readonly scopeSchemaText: string;
  readonly notebook: KnowledgeNotebook;
}

export async function loadNotebookForHead(
  workspaceId: string,
  workspaceRoot: string,
  head: NotebookHeadRecord,
  signal?: AbortSignal
): Promise<LoadedWorkspaceNotebook> {
  const notebook = new KnowledgeNotebook({
    repositoryPath: notebookRepoPath(workspaceRoot),
    selectedRevision: head.notebookCommit,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(head.notebookCommit);
  const parsedSchema = await fileWorkerParseScopeSchema(scopeSchemaText, signal);
  if (!parsedSchema.ok) throw new NotebookError('recovery_required');
  return {
    workspaceId,
    workspaceRoot,
    head,
    scopeSchemaText,
    notebook,
  };
}

/** The notebook as this person reads and changes it. */
export function viewOf(
  dataRoot: string,
  { workspaceId, head, notebook, scopeSchemaText }: LoadedWorkspaceNotebook,
  { caller, signal }: { readonly caller: StorageCaller; readonly signal?: AbortSignal | undefined }
): NotebookView {
  const { knowledgeBaseId } = head;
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
  head: NotebookHeadRecord,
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
    readonly head: NotebookHeadRecord;
    readonly scopeSchemaText: string;
    readonly notebook: KnowledgeNotebook;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly headFiles: Readonly<Record<string, string>>;
    readonly readableSourcePointers: ReadonlyMap<string, SourcePointer>;
  }) => Promise<Readonly<Record<string, string | null>>>;
}

/** One checked edit of the current notebook. Nothing of it is stored yet. */
interface PreparedNotebookEdit extends CheckedNotebookEdit {
  readonly loaded: LoadedWorkspaceNotebook;
  readonly commitBaseRevision: string;
}

/**
 * Proves whether at least one referenced Turn or Item belongs to a completed non-imported Worker
 * Turn with an accepted local Worker delivery trace (`A-KNW-8`).
 */
async function hasCompletedWorkerDeliveryProofAsync(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  references: readonly string[],
  signal?: AbortSignal
): Promise<boolean> {
  const turnIds = [
    ...new Set(references.filter((ref) => ref.startsWith('turn:')).map((ref) => ref.slice(5))),
  ];
  const itemIds = [
    ...new Set(references.filter((ref) => ref.startsWith('item:')).map((ref) => ref.slice(5))),
  ];
  if (turnIds.length === 0 && itemIds.length === 0) return false;
  const checked = await readHeadOffMain(dataRoot, workspaceId, caller, {
    checkTurnIds: turnIds,
    checkItemIds: itemIds,
    signal,
  });
  const candidateTurns = new Map<string, string>();
  for (const [turnId, info] of Object.entries(checked.turns)) {
    if (info.isCompletedWorkerTurn && info.threadId) candidateTurns.set(turnId, info.threadId);
  }
  for (const info of Object.values(checked.items)) {
    if (info.isCompletedWorkerTurn && info.turnId && info.threadId) {
      candidateTurns.set(info.turnId, info.threadId);
    }
  }
  if (candidateTurns.size === 0) return false;
  const history = { ...workspaceHistory(dataRoot, workspaceId, caller), signal };
  for (const [turnId, threadId] of candidateTurns) {
    const taken = await readTakenContext(history, { threadId, turnId }).catch(() => null);
    if (taken !== null) return true;
  }
  return false;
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
    readonly stampGenerated?: boolean;
    readonly reviewRequiredPageIds?: (() => readonly string[]) | undefined;
  }
): Promise<PreparedNotebookEdit> {
  const { workspaceId, baseRevision, context, reviewState, stampGenerated = true, target } = input;
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
    target,
    signal: context.signal,
  });
  if (!readRes.head) {
    throw new NotebookError('conflict');
  }
  const headCommit = readRes.head.notebookCommit;

  const loaded = await loadNotebookForHead(
    workspaceId,
    workspaceRoot,
    readRes.head,
    context.signal
  );
  const { seenFiles, headFiles } = await resolveEditBaseAsync(
    loaded.notebook,
    baseRevision,
    headCommit
  );
  const rawSources = await loaded.notebook.readSourcePointersAsync(headCommit);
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
    baseFiles: seenFiles,
    headFiles,
    readableSourcePointers: readablePointers,
  });
  const paths = Object.keys(changes);
  assertTouchedPathsUnchanged(seenFiles, headFiles, paths);
  const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
  if (suppressions.records.length > 0) {
    const blockedIds: string[] = [];
    for (const [path, content] of Object.entries(changes)) {
      if (path.startsWith('@sources/')) continue;
      if (suppressions.blocksWrite(path, content)) {
        blockedIds.push(path.slice(0, -'.md'.length));
      }
    }
    if (blockedIds.length > 0) {
      throw suppressedPageConflictError(blockedIds);
    }
  }
  assertNoReviewRequired(input.reviewRequiredPageIds?.() ?? [], paths);
  await assertPublishable(viewOf(dataRoot, loaded, context), {
    before: headCommit,
    after: headCommit,
    edit: changes,
    paths,
  });
  const checked = await checkNotebookEdit({
    ownerScope: { kind: 'workspace', workspaceId },
    knowledgeBaseId: loaded.head.knowledgeBaseId,
    scopeSchemaText: loaded.scopeSchemaText,
    baseFiles: headFiles,
    changes,
    sources: readablePointers,
    reviewState,
    ...(stampGenerated ? { editActor: context.actorRef } : {}),
    readableWork: workReadableIn(dataRoot, workspaceId, context),
    suppressedPageIds: [...suppressions.suppressedPageIds],
  });
  if (
    context.actorRef.kind !== 'user' &&
    suppressions.requiresPersonForSourceRefs(
      expandSuppressionSourceRefs(checked.sourceReferences, readablePointers)
    )
  ) {
    throw new NotebookError('review_required');
  }
  return { loaded, commitBaseRevision: headCommit, ...checked };
}

async function publishNotebookEdit(dataRoot: string, input: NotebookEdit) {
  const { workspaceId, requestId, baseRevision, summary, operation, semanticInput, context } =
    input;
  const actor = context.actorRef;
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  const { publish } = workspaceNotebookStorageOperations.ops;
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
      publish,
      {
        workspaceId,
        caller: context.caller,
        requestId,
        actor,
        commandName: operation,
        responseKind: 'knowledge_notebook_revision',
        authority,
        semanticInput,
      },
      { signal: context.signal }
    );
    if (replay) {
      const loaded = await loadNotebookForHead(
        workspaceId,
        workspaceRoot,
        replay.value.head,
        context.signal
      );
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

    const { loaded, commitBaseRevision, changes, sourceReferences } = await prepareNotebookEdit(
      dataRoot,
      {
        ...input,
        target: writeTarget,
        reviewState: delegation ? 'delegated' : 'user-authored',
        stampGenerated: operation !== 'knowledge.notebook.restore',
        reviewRequiredPageIds,
      }
    );
    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    const extraInfluence = [
      ...(commitBaseRevision !== baseRevision ? [baseRevision] : []),
      ...(input.extraInfluenceRevisions ?? []),
    ];
    const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
      loaded.notebook,
      commitBaseRevision,
      context,
      extraInfluence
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
      baseRevision: commitBaseRevision,
      changes,
      metadata,
    });
    await loaded.notebook.verifyCandidateForPublishAsync({
      baseRevision: commitBaseRevision,
      candidateRevision,
    });
    await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

    const nextHead: NotebookHeadRecord = {
      ...loaded.head,
      notebookCommit: candidateRevision,
    };
    const evidence: KnowledgeNotebookAdmission = {
      ownerScope,
      requestId,
      inputDigest,
      baseRevision: commitBaseRevision,
      candidateRevision,
      producer: actor,
      authority,
      sourceReferences: [...sourceReferences],
    };
    const resource = `knowledge-notebook:${candidateRevision}`;
    const audits = (['knowledge.notebook.admit', operation] as const).map((action) =>
      prepareAuditEvent({
        auditEventId: notebookAuditEventId({
          ownerScope,
          action,
          resource,
          actor,
          requestId,
        }),
        workspaceId,
        requestId,
        actor,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        category: 'knowledge',
        action,
        outcome: 'succeeded',
        resource,
        notebookAdmission: evidence,
        summary: 'Notebook publication evidence retained.',
      })
    );

    delegation?.assertCurrent();
    assertNoReviewRequired(reviewRequiredPageIds?.() ?? [], Object.keys(changes));
    const committed = await getCoreStorageClient(dataRoot).write(
      writeTarget,
      publish,
      {
        workspaceId,
        caller: context.caller,
        requestId,
        actor,
        commandName: operation,
        responseKind: 'knowledge_notebook_revision',
        responseId: candidateRevision,
        committedRevision: candidateRevision,
        authority,
        expectedHead: loaded.head,
        nextHead,
        semanticInput,
        audits,
      },
      { signal: context.signal }
    );
    if (!committed.replayed) {
      await loaded.notebook
        .syncPublishedRefAsync(committed.value.head.notebookCommit)
        .catch(() => undefined);
    }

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
  readonly proposalId?: string | undefined;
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
): Promise<{
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly candidateRevision: string;
}> {
  const { workspaceId, requestId, baseRevision, summary, context } = edit;
  const { actorRef: actor, caller, signal } = context;
  const ownerScope = { kind: 'workspace' as const, workspaceId };
  return withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal });
    const headRow = await readHeadOffMain(dataRoot, workspaceId, caller, {
      target,
      ...(edit.proposalId ? { proposalId: edit.proposalId } : {}),
      signal,
    });
    if (!headRow.head) throw new NotebookError('conflict');
    const { knowledgeBaseId } = headRow.head;
    const { proposalId, versionNumber } = resolveProposalDraftTarget({
      requestedProposalId: edit.proposalId,
      derivedProposalId: knowledgeProposalId(ownerScope, knowledgeBaseId, actor, requestId),
      existing: headRow.proposal,
      knowledgeBaseId,
      kind: 'edit',
      actor,
      requestId,
    });
    const submittedContentDigest = pageDigest(JSON.stringify(inPathOrder(edit.changes)));
    const semanticInput = {
      workspaceId,
      ...(edit.proposalId ? { proposalId: edit.proposalId } : {}),
      baseRevision,
      knowledgePageId: null,
      contentDigest: submittedContentDigest,
      rationale: summary,
    };
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      target,
      workspaceNotebookStorageOperations.ops.draftProposal,
      {
        workspaceId,
        caller,
        requestId,
        actor,
        proposalId,
        versionNumber,
        baseRevision,
        kind: 'edit',
        requireHeadMatchesBase: true,
        semanticInput,
      },
      { signal }
    );
    if (replay) {
      return {
        proposalId: replay.value.version.proposalId,
        versionNumber: replay.value.version.versionNumber,
        candidateRevision: replay.value.version.proposedRevision,
      };
    }

    const { loaded, commitBaseRevision, changes, sourceReferences } = await prepareNotebookEdit(
      dataRoot,
      {
        ...edit,
        target,
        reviewState: 'delegated',
        computeChanges: async () => edit.changes,
      }
    );
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision: commitBaseRevision,
      changes,
      metadata: {
        summary,
        changeRequest: { requestId, inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}` },
        producer: actor,
        authority: { kind: 'proposal', proposalId },
        sourceReferences: [...sourceReferences],
        externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
          loaded.notebook,
          commitBaseRevision,
          context,
          commitBaseRevision === baseRevision ? [] : [baseRevision]
        ),
      },
    });
    if (
      (await loaded.notebook.changedPagePathsAsync(commitBaseRevision, candidateRevision))
        .length === 0
    ) {
      throw new OperationError(
        'invalid_request',
        'A Knowledge Proposal must change at least one page.',
        400
      );
    }
    const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
    await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), signal);
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      workspaceNotebookStorageOperations.ops.draftProposal,
      {
        workspaceId,
        caller,
        requestId,
        actor,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        proposalId,
        versionNumber,
        knowledgeBaseId: loaded.head.knowledgeBaseId,
        baseRevision: commitBaseRevision,
        proposedRevision: candidateRevision,
        kind: 'edit',
        requireHeadMatchesBase: true,
        semanticInput,
        summary: 'Knowledge Proposal drafted for human review.',
      },
      { signal }
    );
    if (!committed.replayed) {
      await loaded.notebook
        .syncProposalRefAsync({
          proposalId,
          versionNumber: committed.value.version.versionNumber,
          proposedRevision: candidateRevision,
        })
        .catch(() => undefined);
    }
    return {
      proposalId: committed.value.version.proposalId,
      versionNumber: committed.value.version.versionNumber,
      candidateRevision: committed.value.version.proposedRevision,
    };
  });
}

/** Reads an open Workspace Proposal for revision onto the current head. */
export async function readWorkspaceProposalForRevisionAsync(
  dataRoot: string,
  workspaceId: string,
  proposalId: string,
  context: AdmittedOperationContext,
  outputThreadId: string | null = null
): Promise<RevisingProposalContext> {
  const target = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal: context.signal,
  });
  const opened = await openProposal(dataRoot, { workspaceId, proposalId }, context, target);
  if (!opened) throw unknownProposal();
  const { loaded, proposal, suppressions } = opened;
  if (
    proposal.status === 'accepted' ||
    proposal.status === 'rejected' ||
    proposal.status === 'reversed'
  ) {
    throw new OperationError(
      'conflict',
      'Cannot revise a Knowledge Proposal that is already decided.',
      409
    );
  }
  const version = proposal.latestVersion;
  const inspected = await inspectProposalVersionInGit(loaded.notebook, version);
  const view = viewOf(dataRoot, loaded, context);
  const [visible] = await compareForReader(view, [inspected.comparison], outputThreadId);
  if (!visible?.isVisible) throw unknownProposal();
  const [rawBefore, rawAfter] = await Promise.all([
    loaded.notebook.readContentAsync(version.baseRevision),
    loaded.notebook.readContentAsync(version.proposedRevision),
  ]);
  const pageScopeId = pageScopeOf({ kind: 'workspace', workspaceId }, loaded.head.knowledgeBaseId);
  if (
    suppressions.records.length > 0 &&
    findProposalSuppressedPageIds({
      suppressions,
      pageScopeId,
      changedPaths: inspected.changedPaths,
      afterFiles: rawAfter,
      sourceReferences: inspected.metadata.sourceReferences,
    }).length > 0
  ) {
    throw unknownProposal();
  }
  const [beforeAll, afterAll] = await Promise.all([
    filterVisibleProposalRevisionFilesAsync({
      revision: version.baseRevision,
      files: rawBefore,
      suppressions,
      view,
      outputThreadId,
    }),
    filterVisibleProposalRevisionFilesAsync({
      revision: version.proposedRevision,
      files: rawAfter,
      suppressions,
      view,
      outputThreadId,
    }),
  ]);
  return {
    proposalId: version.proposalId,
    versionNumber: version.versionNumber,
    baseRevision: version.baseRevision,
    candidateRevision: version.proposedRevision,
    summary: inspected.metadata.summary,
    externallyInfluenced: contextIsExternallyInfluenced(inspected.metadata),
    changedPaths: [...inspected.changedPaths],
    changes: inspected.changedPaths.map((path) => ({
      path,
      previousBase: beforeAll[path] ?? null,
      proposed: afterAll[path] ?? null,
    })),
  };
}

/** Lists open Workspace Proposals whose touched pages moved since their latest version's base. */
export async function listStaleOpenWorkspaceProposalsAsync(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<readonly { readonly proposalId: string; readonly versionNumber: number }[]> {
  const readRes = await readHeadOffMain(dataRoot, workspaceId, caller, {
    includeProposals: true,
    signal,
  });
  if (!readRes.head) return [];
  const loaded = await loadNotebookForHead(
    workspaceId,
    workspaceRootPath(dataRoot, workspaceId),
    readRes.head,
    signal
  );
  const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
  return filterStaleOpenProposalsAsync(
    loaded.notebook,
    readRes.head.notebookCommit,
    readRes.proposals,
    suppressions
  );
}

interface InspectedProposalVersion {
  readonly version: NotebookProposalVersionRecord;
  readonly metadata: NotebookCommitMetadata;
  readonly changedPaths: readonly string[];
  readonly entries: Readonly<Record<string, string>>;
  readonly target:
    | { readonly knowledgePageId: string }
    | { readonly changedPageIds: readonly string[] };
  readonly comparison: ReturnType<typeof comparisonOfProposal>;
}

interface InspectedProposalVersionWithDigest extends InspectedProposalVersion {
  readonly contentDigest: string;
}

/** Reads a Proposal version's diff, metadata, and target directly from its immutable Git commit. */
async function inspectProposalVersionInGit(
  notebook: KnowledgeNotebook,
  version: NotebookProposalVersionRecord
): Promise<InspectedProposalVersion> {
  const inspected = await notebook.inspectRevisionAsync(version.proposedRevision);
  if (
    inspected.parentRevision !== version.baseRevision ||
    inspected.metadata.authority.kind !== 'proposal' ||
    inspected.metadata.authority.proposalId !== version.proposalId
  ) {
    throw new NotebookError('recovery_required');
  }
  const changedPaths = await notebook.changedPagePathsAsync(
    version.baseRevision,
    version.proposedRevision
  );
  if (changedPaths.length === 0) {
    throw new NotebookError('recovery_required');
  }
  const singlePageId = changedPaths.length === 1 ? changedPaths[0]!.slice(0, -'.md'.length) : null;
  const target: { readonly knowledgePageId: string } | { readonly changedPageIds: string[] } =
    singlePageId !== null && KnowledgeProposalPageIdSchema.safeParse(singlePageId).success
      ? { knowledgePageId: singlePageId }
      : { changedPageIds: changedPaths.map((path) => path.slice(0, -'.md'.length)) };
  const comparison = comparisonOfProposal(
    {
      baseRevision: version.baseRevision,
      proposedRevision: version.proposedRevision,
      changedPaths,
    },
    { sourceReferences: inspected.metadata.sourceReferences }
  );
  return {
    version,
    metadata: inspected.metadata,
    changedPaths,
    entries: inspected.entries,
    target,
    comparison,
  };
}

/** Reads a Proposal version together with the content digest of its changed pages. */
async function inspectProposalVersionWithDigestInGit(
  notebook: KnowledgeNotebook,
  version: NotebookProposalVersionRecord
): Promise<InspectedProposalVersionWithDigest> {
  const inspected = await inspectProposalVersionInGit(notebook, version);
  const presentChangedPaths = inspected.changedPaths.filter((path) =>
    Object.hasOwn(inspected.entries, path)
  );
  const afterFiles =
    presentChangedPaths.length > 0
      ? await notebook.readContentAsync(version.proposedRevision, presentChangedPaths)
      : {};
  const contentDigest =
    inspected.changedPaths.length === 1
      ? pageDigest(afterFiles[inspected.changedPaths[0]!] ?? '')
      : pageDigest(
          JSON.stringify(
            inspected.changedPaths.map((path) => ({ path, content: afterFiles[path] ?? null }))
          )
        );
  return {
    ...inspected,
    contentDigest,
  };
}

function projectWorkspaceReview(
  workspaceId: string,
  inspected: InspectedProposalVersionWithDigest,
  decision: NotebookDecisionRecord,
  targetAbsentAtDecision: boolean | null
): KnowledgeProposalReviewRecord {
  if (decision.decision === 'reversed') {
    throw new NotebookError('recovery_required');
  }
  return {
    proposalId: inspected.version.proposalId,
    versionNumber: inspected.version.versionNumber,
    workspaceId,
    ownerScope: { kind: 'workspace', workspaceId },
    baseRevision: inspected.version.baseRevision,
    candidateRevision: inspected.version.proposedRevision,
    reviewId: decision.decisionId,
    requestId: decision.requestId,
    decision: decision.decision,
    actor: {
      kind: 'user',
      id: decision.actorId,
    },
    ...('knowledgePageId' in inspected.target
      ? { knowledgePageId: inspected.target.knowledgePageId }
      : { changedPageIds: [...inspected.target.changedPageIds] }),
    contentDigest: inspected.contentDigest,
    targetAbsentAtDecision,
    decidedAt: decision.decidedAt,
  };
}

function projectProposalApplication(
  inspected: InspectedProposalVersion & { readonly contentDigest: string },
  decision: NotebookDecisionRecord
) {
  if (decision.decision !== 'accepted' || !decision.publishedRevision) return null;
  return {
    ...('knowledgePageId' in inspected.target
      ? { knowledgePageId: inspected.target.knowledgePageId }
      : { changedPageIds: [...inspected.target.changedPageIds] }),
    contentDigest: inspected.contentDigest,
    present: true,
    notebookRevision: decision.publishedRevision,
    ...(decision.publishedRevision !== inspected.version.proposedRevision
      ? { decidedRevision: inspected.version.proposedRevision }
      : {}),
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
          const authority = {
            kind: 'direct' as const,
            instructionReference: `knowledge.source.register:${requestId}`,
          };
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            workspaceNotebookStorageOperations.ops.publish,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              commandName: 'knowledge.source.register',
              responseKind: 'knowledge_source',
              responseId: sourceId,
              sourceId,
              authority,
              originatingThreadId: input.originatingThreadId ?? null,
              originatingTurnId: input.originatingTurnId ?? null,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const loaded = await loadNotebookForHead(
              workspaceId,
              workspaceRoot,
              replay.value.head,
              context.signal
            );
            await verifyPublishedGitRevisionAsync(loaded.notebook, replay.value.notebookRevision, {
              requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer: actor,
              authority,
              baseRevision: replay.value.baseRevision,
              sourceReferences: replay.value.sourceReferences,
            });
            const replayedSourceId = replay.value.sourceId ?? sourceId;
            const rawPointers = await loaded.notebook.readSourcePointersAsync(
              replay.value.notebookRevision
            );
            const existingRaw = rawPointers[replayedSourceId];
            if (!existingRaw) throw new NotebookError('recovery_required');
            const pointer = decodeSourcePointer({
              ownerScope: { kind: 'workspace', workspaceId },
              knowledgeBaseId: loaded.head.knowledgeBaseId,
              scopeSchemaText: loaded.scopeSchemaText,
              id: replayedSourceId,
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
              context.signal,
              admission,
              writeTarget
            ));
          const loaded = await loadNotebookForHead(
            workspaceId,
            workspaceRoot,
            head,
            context.signal
          );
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

          const nextHead: NotebookHeadRecord = {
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
          const resource = `knowledge-source:${sourceId}`;
          const audits = (['knowledge.notebook.admit', 'knowledge.source.register'] as const).map(
            (action) =>
              prepareAuditEvent({
                auditEventId: notebookAuditEventId({
                  ownerScope,
                  action,
                  resource,
                  actor,
                  requestId,
                }),
                workspaceId,
                requestId,
                actor,
                ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
                category: 'knowledge',
                action,
                resource,
                outcome: 'succeeded',
                summary: 'Source captured under current Knowledge authority.',
                notebookAdmission: evidence,
              })
          );

          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            workspaceNotebookStorageOperations.ops.publish,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              commandName: 'knowledge.source.register',
              responseKind: 'knowledge_source',
              responseId: sourceId,
              sourceId,
              committedRevision: candidateRevision,
              authority,
              originatingThreadId: input.originatingThreadId ?? null,
              originatingTurnId: input.originatingTurnId ?? null,
              expectedHead: loaded.head,
              nextHead,
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );
          if (!committed.replayed) {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }

          const finalSourceId = committed.value.sourceId ?? sourceId;
          const finalPointers = await new KnowledgeNotebook({
            repositoryPath: notebookRepoPath(workspaceRoot),
            selectedRevision: committed.value.head.notebookCommit,
          }).readSourcePointersAsync(committed.value.notebookRevision);
          const storedRaw = finalPointers[finalSourceId];
          if (!storedRaw) throw new NotebookError('recovery_required');
          const storedPointer = decodeSourcePointer({
            ownerScope,
            knowledgeBaseId: committed.value.head.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            id: finalSourceId,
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
          input.workspaceId,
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
          input.workspaceId,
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
                  context.signal,
                  admission,
                  writeTarget
                )
              );
            }
          );
        }
        const loaded = await loadNotebookForHead(
          input.workspaceId,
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
        const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
        const visible = allPages.flatMap(({ origins: _, ...page }, index) =>
          readable[index] && !suppressions.hidesPage(page.id, page.content) ? [page] : []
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
          input.workspaceId,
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
        const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
        const revisions = [];
        for (const [index, { metadata, parentRevision, revision }] of history.revisions.entries()) {
          const change = compared[index];
          const identity = { revision, parentRevision };
          let hiddenByMask = false;
          if (change?.isVisible && suppressions.records.length > 0) {
            if (change.changedPaths.some((path) => suppressions.suppressedPaths.has(path))) {
              hiddenByMask = true;
            } else {
              const navPaths = change.changedPaths.filter((path) => isNavigationFile(path));
              if (navPaths.length > 0) {
                const navAtRev = await loaded.notebook.readContentAsync(revision, navPaths);
                hiddenByMask = navPaths.some((path) => {
                  const text = navAtRev[path];
                  return (
                    text !== undefined &&
                    navigationLinksSuppressedPage(path, text, suppressions.suppressedPageIds)
                  );
                });
              }
            }
          }
          revisions.push(
            change?.isVisible && !hiddenByMask
              ? {
                  ...identity,
                  availability: 'available' as const,
                  summary: metadata.summary,
                  producer: metadata.producer,
                  changedPaths: [...change.changedPaths],
                }
              : { ...identity, availability: 'unavailable' as const }
          );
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
          input.workspaceId,
          workspaceRootPath(dataRoot, input.workspaceId),
          readRes.head
        );
        await loaded.notebook.assertPublishedAncestryAsync(input.baseRevision);
        await loaded.notebook.assertPublishedAncestryAsync(input.fromRevision);
        const [before, after] = await Promise.all([
          loaded.notebook.readContentAsync(input.baseRevision),
          loaded.notebook.readContentAsync(input.fromRevision),
        ]);
        const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
        const isSuppressedDiffPath = (path: string): boolean => {
          if (suppressions.records.length === 0) return false;
          if (suppressions.suppressedPaths.has(path)) return true;
          if (!isNavigationFile(path)) return false;
          const b = before[path];
          const a = after[path];
          return (
            (b !== undefined &&
              navigationLinksSuppressedPage(path, b, suppressions.suppressedPageIds)) ||
            (a !== undefined &&
              navigationLinksSuppressedPage(path, a, suppressions.suppressedPageIds))
          );
        };
        const selectedPaths = input.pageIds?.map((id) => `${id}.md`);
        if (selectedPaths?.some((path) => isSuppressedDiffPath(path))) {
          throw pageUnavailable();
        }
        const paths =
          selectedPaths ??
          [...new Set([...Object.keys(before), ...Object.keys(after)])]
            .filter((path) => before[path] !== after[path] && !isSuppressedDiffPath(path))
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
        decidingHumanActor(context);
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
          computeChanges: async ({ notebook, baseFiles, headFiles }) => {
            await notebook.assertPublishedAncestryAsync(input.fromRevision);
            const selectedPaths = input.pageIds.map((id) => `${id}.md`);
            assertTouchedPathsUnchanged(baseFiles, headFiles, selectedPaths);
            const fromFiles = await notebook.readContentAsync(input.fromRevision);
            const ownerScope = { kind: 'workspace' as const, workspaceId: input.workspaceId };
            const currentSuppressions = indexActiveSuppressions(
              'workspace',
              (
                await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
                  signal: context.signal,
                })
              ).suppressions
            );
            const blockedRestoreIds = input.pageIds.filter((id) => {
              const path = `${id}.md`;
              return currentSuppressions.blocksWrite(path, fromFiles[path] ?? null);
            });
            if (blockedRestoreIds.length > 0) {
              throw suppressedPageConflictError(blockedRestoreIds);
            }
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

    'knowledge.notebook.mask': async (input, context) => {
      const result = await maskWorkspaceNotebookPageAsync(dataRoot, input, context);
      return MaskWorkspaceNotebookPageResponseSchema.parse({
        workspaceId: result.workspaceId,
        notebookRevision: result.notebookRevision,
        mask: projectNotebookMaskRecord(result.suppression),
      });
    },

    'knowledge.notebook.unmask': async (input, context) => {
      const result = await unmaskWorkspaceNotebookPagesAsync(dataRoot, input, context);
      return UnmaskWorkspaceNotebookPagesResponseSchema.parse({
        workspaceId: result.workspaceId,
        lifted: result.lifted.map(projectNotebookMaskRecord),
      });
    },

    'knowledge.notebook.masks': async (input, context) => {
      const result = await listWorkspaceNotebookMasksAsync(dataRoot, input, context);
      return ListWorkspaceNotebookMasksResponseSchema.parse({
        workspaceId: result.workspaceId,
        masks: result.masks,
        nextCursor: result.nextCursor,
      });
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
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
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
          const readRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
            target: writeTarget,
            ...(input.proposalId ? { proposalId: input.proposalId } : {}),
            signal: context.signal,
          });
          if (!readRes.head) {
            throw new NotebookError('conflict');
          }
          const { proposalId, versionNumber } = resolveProposalDraftTarget({
            requestedProposalId: input.proposalId,
            derivedProposalId: knowledgeProposalId(
              ownerScope,
              readRes.head.knowledgeBaseId,
              actor,
              requestId
            ),
            existing: readRes.proposal,
            knowledgeBaseId: readRes.head.knowledgeBaseId,
            kind: 'edit',
            actor,
            requestId,
          });
          const draftOperationId = (ver: number) =>
            `kmop_${sha256Hex(JSON.stringify([workspaceId, proposalId, ver, requestId])).slice(0, 32)}`;
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            workspaceNotebookStorageOperations.ops.draftProposal,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              proposalId,
              versionNumber,
              baseRevision: input.baseRevision,
              kind: 'edit',
              requireHeadMatchesBase: true,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const { version } = replay.value;
            const loaded = await loadNotebookForHead(
              workspaceId,
              workspaceRoot,
              replay.value.head,
              context.signal
            );
            const inspected = await inspectProposalVersionInGit(loaded.notebook, version);
            await assertVisible(viewOf(dataRoot, loaded, context), inspected.comparison);
            const expectedInputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
            if (
              inspected.metadata.changeRequest.requestId !== requestId ||
              !isDeepStrictEqual(inspected.metadata.producer, actor) ||
              !isDeepStrictEqual(inspected.metadata.authority, { kind: 'proposal', proposalId })
            ) {
              throw new NotebookError('recovery_required');
            }
            if (inspected.metadata.changeRequest.inputDigest !== expectedInputDigest) {
              throw new IdempotencyKeyConflictError();
            }
            const pagePath =
              'knowledgePageId' in inspected.target
                ? `${inspected.target.knowledgePageId}.md`
                : null;
            const candidateFiles = pagePath
              ? await loaded.notebook.readContentAsync(version.proposedRevision, [pagePath])
              : {};
            const pageBytes = pagePath ? candidateFiles[pagePath] : undefined;
            if (!pagePath || pageBytes === undefined) {
              throw new NotebookError('recovery_required');
            }
            return KnowledgeManagerDraftProposalResponseSchema.parse({
              operationId: draftOperationId(version.versionNumber),
              operation: 'draft-proposal',
              workspaceId,
              caller: managerCallerKind(context),
              proposal: {
                id: version.proposalId,
                versionNumber: version.versionNumber,
                workspaceId,
                operation: 'notebook-change',
                ownerScope,
                baseRevision: version.baseRevision,
                candidateRevision: version.proposedRevision,
                knowledgePageId:
                  'knowledgePageId' in inspected.target
                    ? inspected.target.knowledgePageId
                    : undefined,
                canonicalPageBytes: pageBytes,
                contentDigest: pageDigest(pageBytes),
                sourceReferences: [...inspected.metadata.sourceReferences],
                rationale: inspected.metadata.summary,
                ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
                producer: version.actor,
                status: 'pending',
                createdAt: version.createdAt,
              },
              validation: {
                conformance: 'scope-schema-valid',
                generatedFromCompletedWorkHistory: await hasCompletedWorkerDeliveryProofAsync(
                  dataRoot,
                  workspaceId,
                  context.caller,
                  inspected.metadata.sourceReferences,
                  context.signal
                ),
              },
            });
          }

          if (readRes.head.notebookCommit !== input.baseRevision) {
            throw new NotebookError('conflict', readRes.head.notebookCommit);
          }

          const loaded = await loadNotebookForHead(
            workspaceId,
            workspaceRoot,
            readRes.head,
            context.signal
          );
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
          const createdAt = new Date().toISOString();
          const attributedPageBytes = attributedNotebookPageBytes(
            pagePath,
            input.canonicalPageBytes,
            ownerScope,
            'accepted',
            { actor, at: createdAt, previousContent: baseFiles[pagePath] ?? null }
          );
          if (attributedPageBytes === baseFiles[pagePath]) {
            throw new OperationError(
              'invalid_request',
              'A Knowledge Proposal must change its page; the submitted page matches the base revision.',
              400
            );
          }
          const attributedContentDigest = pageDigest(attributedPageBytes);
          const candidateFiles: Record<string, string> = {
            ...baseFiles,
            [pagePath]: attributedPageBytes,
          };
          await assertPublishable(viewOf(dataRoot, loaded, context), {
            before: input.baseRevision,
            after: input.baseRevision,
            edit: { [pagePath]: attributedPageBytes },
            paths: [pagePath],
            references: input.sourceReferences,
          });
          const pageScopeId = `page/workspace/${workspaceId}/${loaded.head.knowledgeBaseId}`;
          const pageSourceRefs = [
            ...new Set([
              ...input.sourceReferences,
              ...extractPageSourceRefs(pagePath, attributedPageBytes),
            ]),
          ];
          const suppressions = indexActiveSuppressions('workspace', readRes.suppressions);
          if (suppressions.records.length > 0) {
            const blockedIds = findProposalSuppressedPageIds({
              suppressions,
              pageScopeId,
              changedPaths: [pagePath],
              afterFiles: { [pagePath]: attributedPageBytes },
              sourceReferences: pageSourceRefs,
            });
            if (blockedIds.length > 0) {
              throw suppressedPageConflictError(blockedIds);
            }
          }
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

          const validation = await validateNotebookOffMain(
            {
              ownerScope,
              pageScopeId,
              baseFiles,
              candidateFiles,
              scopeSchemaText: loaded.scopeSchemaText,
              registeredSources: readableSourceDigests,
              resolvedReferences: refCheck.resolvedReferences,
              suppressedPageIds: [...suppressions.suppressedPageIds],
            },
            context.signal
          );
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
            changes: { [pagePath]: attributedPageBytes },
            metadata: {
              summary: input.rationale,
              changeRequest: { requestId, inputDigest },
              producer: actor,
              authority,
              sourceReferences: [...input.sourceReferences],
              externallyInfluenced,
            },
          });
          await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            workspaceNotebookStorageOperations.ops.draftProposal,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
              proposalId,
              versionNumber,
              knowledgeBaseId: loaded.head.knowledgeBaseId,
              baseRevision: input.baseRevision,
              proposedRevision: candidateRevision,
              kind: 'edit',
              requireHeadMatchesBase: true,
              semanticInput,
              summary: 'Knowledge Proposal drafted for human review.',
            },
            { signal: context.signal }
          );
          if (!committed.replayed) {
            await loaded.notebook
              .syncProposalRefAsync({
                proposalId,
                versionNumber: committed.value.version.versionNumber,
                proposedRevision: candidateRevision,
              })
              .catch(() => undefined);
          }

          const proposalRecord: KnowledgeProposalRecord = {
            id: proposalId,
            versionNumber: committed.value.version.versionNumber,
            workspaceId,
            operation: 'notebook-change',
            ownerScope,
            baseRevision: input.baseRevision,
            candidateRevision,
            knowledgePageId: input.knowledgePageId,
            canonicalPageBytes: attributedPageBytes,
            contentDigest: attributedContentDigest,
            sourceReferences: [...input.sourceReferences],
            rationale: input.rationale,
            confidence: input.confidence,
            producer: actor,
            createdAt: committed.value.version.createdAt,
          };
          return KnowledgeManagerDraftProposalResponseSchema.parse({
            operationId: draftOperationId(committed.value.version.versionNumber),
            operation: 'draft-proposal',
            workspaceId,
            caller: managerCallerKind(context),
            proposal: { ...proposalRecord, status: 'pending' },
            validation: {
              conformance: 'scope-schema-valid',
              generatedFromCompletedWorkHistory: await hasCompletedWorkerDeliveryProofAsync(
                dataRoot,
                workspaceId,
                context.caller,
                input.sourceReferences,
                context.signal
              ),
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
        // Nothing else tells of the Proposal before this check, also not that its base is old.
        const opened = await openProposal(dataRoot, input, context, target);
        if (!opened) throw pageUnavailable();
        const { inspected, loaded, proposal, suppressions } = opened;
        const view = viewOf(dataRoot, loaded, context);
        const [rawBefore, rawAfter] = await Promise.all([
          loaded.notebook.readContentAsync(inspected.version.baseRevision),
          loaded.notebook.readContentAsync(inspected.version.proposedRevision),
        ]);
        if (
          findProposalSuppressedPageIds({
            suppressions,
            pageScopeId: pageScopeOf(
              { kind: 'workspace', workspaceId: input.workspaceId },
              loaded.head.knowledgeBaseId
            ),
            changedPaths: inspected.changedPaths,
            afterFiles: rawAfter,
            sourceReferences: inspected.metadata.sourceReferences,
          }).length > 0
        ) {
          throw pageUnavailable();
        }
        const previousVersionRow =
          inspected.version.versionNumber > 1
            ? proposal.versions.find(
                (entry) => entry.versionNumber === inspected.version.versionNumber - 1
              )
            : undefined;
        const [before, after, previousBaseFiles] = await Promise.all([
          filterVisibleProposalRevisionFilesAsync({
            revision: inspected.version.baseRevision,
            files: rawBefore,
            suppressions,
            view,
          }),
          filterVisibleProposalRevisionFilesAsync({
            revision: inspected.version.proposedRevision,
            files: rawAfter,
            suppressions,
            view,
          }),
          previousVersionRow
            ? loaded.notebook.readContentAsync(previousVersionRow.baseRevision).then((files) =>
                filterVisibleProposalRevisionFilesAsync({
                  revision: previousVersionRow.baseRevision,
                  files,
                  suppressions,
                  view,
                })
              )
            : Promise.resolve(undefined),
        ]);
        const tuple = {
          proposalId: proposal.proposalId,
          versionNumber: inspected.version.versionNumber,
          kind: proposal.kind,
          baseRevision: inspected.version.baseRevision,
          candidateRevision: inspected.version.proposedRevision,
          ...(previousVersionRow
            ? {
                previousVersion: {
                  versionNumber: previousVersionRow.versionNumber,
                  baseRevision: previousVersionRow.baseRevision,
                  candidateRevision: previousVersionRow.proposedRevision,
                },
              }
            : {}),
          paths: [...inspected.changedPaths],
        };
        return projectKnowledgeProposalPreview(
          tuple,
          before,
          after,
          {
            path: input.path,
            offset: input.offset,
          },
          previousBaseFiles
        );
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.decide': async (input, context) => {
      try {
        const actor = decidingHumanActor(context);
        const { workspaceId, proposalId, requestId } = input;
        const semanticInput: Record<string, unknown> = {
          workspaceId,
          proposalId,
          decision: input.decision,
          candidateRevision: input.candidateRevision,
        };

        return await withWorkspaceKnowledgeWrite(dataRoot, workspaceId, async () => {
          const writeTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          // A repeat shows the stored decision, so it asks for the same right as a new one.
          const opened = await openProposal(dataRoot, input, context, writeTarget);
          if (!opened) throw unknownProposal();
          const { loaded, proposal, view, suppressions } = opened;
          const matchedVersion = proposal.versions.find(
            (entry) => entry.proposedRevision === input.candidateRevision
          );
          const inspectedVersion = matchedVersion ?? proposal.latestVersion;
          const targetInspected = await inspectProposalVersionWithDigestInGit(
            loaded.notebook,
            inspectedVersion
          );

          const baseCommand = {
            workspaceId,
            caller: context.caller,
            requestId,
            actor,
            ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
            proposalId,
            versionNumber: inspectedVersion.versionNumber,
            baseRevision: inspectedVersion.baseRevision,
            proposedRevision: input.candidateRevision,
            decision: input.decision,
            semanticInput,
          };
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            workspaceNotebookStorageOperations.ops.decideProposal,
            baseCommand,
            { signal: context.signal }
          );
          if (replay) {
            const { decision } = replay.value;
            let targetAbsentAtDecision: boolean | null = null;
            if (decision.decision === 'accepted' && decision.publishedRevision) {
              const wasRebased = decision.publishedRevision !== inspectedVersion.proposedRevision;
              await verifyPublishedGitRevisionAsync(loaded.notebook, decision.publishedRevision, {
                proposalId,
                ...(wasRebased
                  ? { decidedRevision: inspectedVersion.proposedRevision }
                  : { baseRevision: inspectedVersion.baseRevision }),
                producer: replay.value.admittedProducer,
                sourceReferences: replay.value.sourceReferences,
              });
              if ('knowledgePageId' in targetInspected.target) {
                const baseFiles = await loaded.notebook.readContentAsync(
                  inspectedVersion.baseRevision
                );
                targetAbsentAtDecision = !Object.hasOwn(
                  baseFiles,
                  `${targetInspected.target.knowledgePageId}.md`
                );
              }
            }
            const review = projectWorkspaceReview(
              workspaceId,
              targetInspected,
              decision,
              targetAbsentAtDecision
            );
            return SubmitKnowledgeProposalDecisionResponseSchema.parse({
              review,
              application: projectProposalApplication(targetInspected, decision),
            });
          }

          if (
            proposal.status === 'accepted' ||
            proposal.status === 'rejected' ||
            proposal.status === 'reversed'
          ) {
            throw new OperationError(
              'conflict',
              'Knowledge Proposal has already been decided.',
              409
            );
          }
          if (
            !matchedVersion ||
            matchedVersion.versionNumber !== proposal.latestVersion.versionNumber
          ) {
            throw new OperationError(
              'conflict',
              'Proposal decision parameters do not match the latest stored Proposal version.',
              409
            );
          }

          let targetAbsentAtDecision: boolean | null = null;
          let expectedHeadRevision = targetInspected.version.baseRevision;
          let publishedRevision = targetInspected.version.proposedRevision;
          let decidedRevision: string | undefined;
          if (input.decision !== 'rejected' && suppressions.records.length > 0) {
            const candidatePaths = targetInspected.changedPaths.filter(
              (path) => !path.startsWith('@sources/')
            );
            const afterFiles =
              candidatePaths.length > 0
                ? await readExistingContentAsync(
                    loaded.notebook,
                    targetInspected.version.proposedRevision,
                    candidatePaths
                  )
                : {};
            const blockedIds = findProposalSuppressedPageIds({
              suppressions,
              pageScopeId: pageScopeOf(
                { kind: 'workspace', workspaceId },
                loaded.head.knowledgeBaseId
              ),
              changedPaths: targetInspected.changedPaths,
              afterFiles,
              sourceReferences: targetInspected.metadata.sourceReferences,
            });
            if (blockedIds.length > 0) {
              throw suppressedPageConflictError(blockedIds);
            }
          }
          if (input.decision === 'accepted') {
            const headCommit = loaded.head.notebookCommit;
            const versionBase = targetInspected.version.baseRevision;
            const versionCandidate = targetInspected.version.proposedRevision;
            const [seenFiles, candidateFiles] = await Promise.all([
              loaded.notebook.readContentAsync(versionBase),
              loaded.notebook.readContentAsync(versionCandidate),
            ]);
            if ('knowledgePageId' in targetInspected.target) {
              targetAbsentAtDecision = !Object.hasOwn(
                seenFiles,
                `${targetInspected.target.knowledgePageId}.md`
              );
            }
            expectedHeadRevision = headCommit;
            if (headCommit === versionBase) {
              await assertPublishable(view, targetInspected.comparison);
              await loaded.notebook.verifyCandidateForPublishAsync({
                baseRevision: versionBase,
                candidateRevision: versionCandidate,
              });
              publishedRevision = versionCandidate;
            } else {
              const headFiles = await loaded.notebook.readContentAsync(headCommit);
              const { patch, files: rebasedFiles } = rebaseProposalChangesOntoHead({
                seenFiles,
                headFiles,
                candidateFiles,
                changedPaths: targetInspected.changedPaths,
              });
              await assertPublishable(view, {
                before: headCommit,
                after: versionCandidate,
                edit: patch,
                paths: [...targetInspected.changedPaths],
                references: targetInspected.metadata.sourceReferences,
              });
              const rawSources = await loaded.notebook.readSourcePointersAsync(headCommit);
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
              const pageScopeId = pageScopeOf(
                { kind: 'workspace', workspaceId },
                loaded.head.knowledgeBaseId
              );
              const referencesByPage = new Map<string, readonly string[]>();
              for (const path of targetInspected.changedPaths) {
                if (path.startsWith('@sources/')) continue;
                const text = rebasedFiles[path];
                if (text !== undefined) {
                  referencesByPage.set(
                    path.slice(0, -'.md'.length),
                    extractPageSourceRefs(path, text)
                  );
                }
              }
              const refCheck = await resolveReferenceChecks({
                ownerScope: { kind: 'workspace', workspaceId },
                pageScopeId,
                filesForPins: rebasedFiles,
                readableSources: readableSourceDigests,
                referencesByPage,
                readableWork: workReadableIn(dataRoot, workspaceId, context),
              });
              if (refCheck.invalidReferences.length > 0) {
                throw headCheckFailedError(
                  'Proposal cannot be published on the current notebook revision because a referenced source is no longer available.'
                );
              }
              const validation = await validateNotebookOffMain(
                {
                  ownerScope: { kind: 'workspace', workspaceId },
                  pageScopeId,
                  baseFiles: headFiles,
                  candidateFiles: rebasedFiles,
                  scopeSchemaText: loaded.scopeSchemaText,
                  registeredSources: readableSourceDigests,
                  resolvedReferences: refCheck.resolvedReferences,
                  suppressedPageIds: [...suppressions.suppressedPageIds],
                },
                context.signal
              );
              if (validation.errors.length > 0) {
                const codes = [...new Set(validation.errors.map(({ code }) => code))];
                throw headCheckFailedError(
                  `Proposal cannot be published on the current notebook revision: ${codes.join(', ')}.`
                );
              }
              const externallyInfluenced = await resolveInheritedNotebookInfluenceAsync(
                loaded.notebook,
                headCommit,
                { actorRef: targetInspected.version.actor },
                [versionCandidate]
              );
              publishedRevision = await loaded.notebook.prepareAsync({
                baseRevision: headCommit,
                changes: patch,
                metadata: {
                  summary: targetInspected.metadata.summary,
                  changeRequest: {
                    requestId,
                    inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
                  },
                  producer: targetInspected.version.actor,
                  authority: { kind: 'proposal', proposalId },
                  decidedRevision: versionCandidate,
                  sourceReferences: [...targetInspected.metadata.sourceReferences],
                  externallyInfluenced,
                },
              });
              await loaded.notebook.verifyCandidateForPublishAsync({
                baseRevision: headCommit,
                candidateRevision: publishedRevision,
              });
              await fileWorkerSyncTree(
                notebookRepoPath(workspaceRootPath(dataRoot, workspaceId)),
                context.signal
              );
              decidedRevision = versionCandidate;
            }
          }

          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            workspaceNotebookStorageOperations.ops.decideProposal,
            {
              ...baseCommand,
              ...(input.decision === 'accepted'
                ? {
                    expectedHeadRevision,
                    publishedRevision,
                    ...(decidedRevision ? { decidedRevision } : {}),
                    sourceReferences: [...targetInspected.metadata.sourceReferences],
                  }
                : {}),
            },
            { signal: context.signal }
          );
          if (
            !committed.replayed &&
            committed.value.decision.decision === 'accepted' &&
            committed.value.head
          ) {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }
          const review = projectWorkspaceReview(
            workspaceId,
            targetInspected,
            committed.value.decision,
            targetAbsentAtDecision
          );
          return SubmitKnowledgeProposalDecisionResponseSchema.parse({
            review,
            application: projectProposalApplication(targetInspected, committed.value.decision),
          });
        });
      } catch (error) {
        mapKnowledgeError(error);
      }
    },

    'knowledge.proposal.reverse': async (input, context) => {
      try {
        const actor = decidingHumanActor(context);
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
          const opened = await openProposal(dataRoot, input, context, writeTarget);
          if (!opened) throw unknownProposal();
          const { loaded, proposal, suppressions } = opened;
          const inspected = await inspectProposalVersionWithDigestInGit(
            loaded.notebook,
            proposal.latestVersion
          );
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            writeTarget,
            workspaceNotebookStorageOperations.ops.reverseProposal,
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

          const acceptedDecision = proposal.decisions.find(
            (entry) => entry.decisionId === input.reviewId && entry.decision === 'accepted'
          );
          if (
            !acceptedDecision ||
            proposal.status !== 'accepted' ||
            !acceptedDecision.publishedRevision ||
            !('knowledgePageId' in inspected.target) ||
            inspected.target.knowledgePageId !== input.knowledgePageId
          ) {
            throw new OperationError(
              'conflict',
              'Accepted single-page Proposal review not found.',
              409
            );
          }

          const headCommit = loaded.head.notebookCommit;
          const { seenFiles, headFiles } = await resolveEditBaseAsync(
            loaded.notebook,
            input.baseRevision,
            headCommit
          );
          assertTouchedPathsUnchanged(seenFiles, headFiles, [pagePath]);
          const acceptedWasRebased =
            acceptedDecision.publishedRevision !== inspected.version.proposedRevision;
          await verifyPublishedGitRevisionAsync(
            loaded.notebook,
            acceptedDecision.publishedRevision,
            {
              proposalId,
              ...(acceptedWasRebased
                ? { decidedRevision: inspected.version.proposedRevision }
                : { baseRevision: inspected.version.baseRevision }),
            }
          );
          const acceptedFiles = await loaded.notebook.readContentAsync(
            acceptedDecision.publishedRevision
          );
          const acceptedBytes = acceptedFiles[pagePath];
          if (acceptedBytes === undefined) {
            throw new NotebookError('recovery_required');
          }
          const currentBytes = headFiles[pagePath];
          if (
            currentBytes === undefined ||
            currentBytes !== acceptedBytes ||
            pageDigest(currentBytes) !== inspected.contentDigest ||
            pageDigest(currentBytes) !== input.expectedContentDigest
          ) {
            throw new NotebookError('conflict', headCommit);
          }
          const preProposalFiles = await loaded.notebook.readContentAsync(
            inspected.version.baseRevision
          );
          const preProposalBytes = preProposalFiles[pagePath];
          if (suppressions.blocksWrite(pagePath, preProposalBytes ?? null)) {
            throw suppressedPageConflictError([input.knowledgePageId]);
          }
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
            before: headCommit,
            after: headCommit,
            edit: { [pagePath]: normalizedAfter },
            paths: [pagePath],
          });
          const candidateFiles: Record<string, string> = { ...headFiles };
          if (normalizedAfter === null) delete candidateFiles[pagePath];
          else candidateFiles[pagePath] = normalizedAfter;

          const rawSources = await loaded.notebook.readSourcePointersAsync(headCommit);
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
          const validation = await validateNotebookOffMain(
            {
              ownerScope,
              pageScopeId,
              baseFiles: headFiles,
              candidateFiles,
              scopeSchemaText: loaded.scopeSchemaText,
              registeredSources: readableSourceDigests,
              resolvedReferences: refCheck.resolvedReferences,
              suppressedPageIds: [...suppressions.suppressedPageIds],
            },
            context.signal
          );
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
            headCommit,
            context,
            [acceptedDecision.publishedRevision, inspected.version.baseRevision]
          );
          const candidateRevision = await loaded.notebook.prepareAsync({
            baseRevision: headCommit,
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
            baseRevision: headCommit,
            candidateRevision,
          });
          await fileWorkerSyncTree(notebookRepoPath(workspaceRoot), context.signal);

          assertNoReviewRequired(reviewRequiredPageIds(), [pagePath]);
          const committed = await getCoreStorageClient(dataRoot).write(
            writeTarget,
            workspaceNotebookStorageOperations.ops.reverseProposal,
            {
              workspaceId,
              caller: context.caller,
              requestId,
              actor,
              ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
              proposalId,
              expectedHeadRevision: headCommit,
              publishedRevision: candidateRevision,
              sourceReferences: [...validation.sourceReferences],
              semanticInput,
            },
            { signal: context.signal }
          );
          if (!committed.replayed) {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }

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

/**
 * A stored Proposal for somebody who may see it now, or null. Nobody learns why: it can be unknown,
 * or it is about or names something that is closed to them.
 */
async function openProposal(
  dataRoot: string,
  { proposalId, workspaceId }: { readonly proposalId: string; readonly workspaceId: string },
  context: AdmittedOperationContext,
  target: StorageDbTarget<'workspace'>
): Promise<{
  readonly proposal: NotebookProposalState;
  readonly inspected: InspectedProposalVersion;
  readonly loaded: LoadedWorkspaceNotebook;
  readonly view: NotebookView;
  readonly suppressions: ReturnType<typeof indexActiveSuppressions>;
} | null> {
  const { caller, signal } = context;
  const { proposal, head, suppressions } = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceNotebookStorageOperations.ops.read,
    { workspaceId, proposalId, caller },
    { signal }
  );
  if (!proposal || !head) return null;
  const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
  const loaded = await loadNotebookForHead(workspaceId, workspaceRoot, head, signal);
  const inspected = await inspectProposalVersionInGit(loaded.notebook, proposal.latestVersion);
  const view = viewOf(dataRoot, loaded, context);
  const [seen] = await compareForReader(view, [inspected.comparison]);
  return seen?.isVisible
    ? {
        proposal,
        inspected,
        loaded,
        view,
        suppressions: indexActiveSuppressions('workspace', suppressions),
      }
    : null;
}

const unknownProposal = () => new OperationError('not_found', 'Knowledge Proposal not found.', 404);

function isProposalDamageError(error: unknown): boolean {
  return (
    (error instanceof NotebookError && error.code === 'recovery_required') ||
    (error instanceof StorageOperationRefusalError && error.code === 'recovery_required')
  );
}

async function callerAdministersWorkspace(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<boolean> {
  if (caller.kind === 'core' || caller.isDeploymentAdministrator) return true;
  const selection = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceTargetOperations.ops.selection,
    { workspaceId },
    { signal }
  );
  return selection?.ownerUserId === caller.userId;
}

/** Projects pending/deferred Knowledge Proposals into the unified Human Attention Action Center. */
export function createKnowledgeReviewAttentionSource(dataRoot: string): AttentionSource {
  return async ({ workspaceId, context, threadIds }) => {
    try {
      // Knowledge Proposals are Workspace-scoped, not tied to one Thread filter.
      if (threadIds !== undefined) return [];
      const target = await workspaceTarget(dataRoot, workspaceId, {
        access: 'read',
        signal: context.signal,
      });
      const listed = await getCoreStorageClient(dataRoot).read(
        target,
        workspaceNotebookStorageOperations.ops.read,
        { workspaceId, caller: context.caller, includeProposals: true },
        { signal: context.signal }
      );
      if (!listed.head) return [];
      const open = listed.proposals.filter(
        ({ status }) => status === 'pending' || status === 'deferred'
      );
      if (open.length === 0 && listed.damagedProposalIds.length === 0) return [];
      const workspaceRoot = workspaceRootPath(dataRoot, workspaceId);
      const loaded = await loadNotebookForHead(
        workspaceId,
        workspaceRoot,
        listed.head,
        context.signal
      );
      const view = viewOf(dataRoot, loaded, context);

      const rows: HumanAttentionRow[] = [];
      const healthy: Array<{
        readonly entry: NotebookProposalState;
        readonly inspected: InspectedProposalVersion;
      }> = [];
      const damagedOpen: Array<{
        readonly proposalId: string;
        readonly createdAt: string;
      }> = [];
      for (const entry of open) {
        try {
          const inspected = await inspectProposalVersionInGit(loaded.notebook, entry.latestVersion);
          healthy.push({ entry, inspected });
        } catch (error) {
          if (!isProposalDamageError(error)) throw error;
          damagedOpen.push({
            proposalId: entry.proposalId,
            createdAt: entry.latestVersion.createdAt,
          });
        }
      }

      if (healthy.length > 0) {
        const suppressions = indexActiveSuppressions('workspace', listed.suppressions);
        const pageScopeId = pageScopeOf(
          { kind: 'workspace', workspaceId },
          loaded.head.knowledgeBaseId
        );
        const compared = await compareForReader(
          view,
          healthy.map(({ inspected }) => inspected.comparison)
        );
        for (const [index, { entry, inspected }] of healthy.entries()) {
          if (!compared[index]?.isVisible) continue;
          let touchesMasked = false;
          if (suppressions.records.length > 0) {
            const candidatePaths = inspected.changedPaths.filter(
              (path) => !path.startsWith('@sources/')
            );
            const presentPaths = candidatePaths.filter(
              (path) => !suppressions.suppressedPaths.has(path)
            );
            const afterFiles =
              presentPaths.length > 0
                ? await readExistingContentAsync(
                    loaded.notebook,
                    entry.latestVersion.proposedRevision,
                    presentPaths
                  )
                : {};
            touchesMasked =
              findProposalSuppressedPageIds({
                suppressions,
                pageScopeId,
                changedPaths: inspected.changedPaths,
                afterFiles,
                sourceReferences: inspected.metadata.sourceReferences,
              }).length > 0;
          }
          if (touchesMasked) {
            rows.push({
              id: `knowledge-proposal:${entry.proposalId}`,
              kind: 'knowledge_review',
              workspaceId,
              title: 'Knowledge review: unavailable page',
              summary: 'This Knowledge Proposal references a masked page and can only be rejected.',
              severity: 'needs_input',
              createdAt: entry.latestVersion.createdAt,
              source: {
                type: 'knowledge',
                ownerScope: { kind: 'workspace', workspaceId },
                knowledgeProposalId: entry.proposalId,
                versionNumber: entry.latestVersion.versionNumber,
                baseRevision: entry.latestVersion.baseRevision,
                candidateRevision: entry.latestVersion.proposedRevision,
                workspaceId,
                status: entry.status === 'deferred' ? 'deferred' : 'pending',
              },
              actions: [{ kind: 'reject_knowledge', label: 'Reject' }],
            });
            continue;
          }
          const targetLabel =
            'knowledgePageId' in inspected.target
              ? inspected.target.knowledgePageId
              : inspected.target.changedPageIds.length === 1
                ? inspected.target.changedPageIds[0]!
                : `${inspected.target.changedPageIds.length} pages`;
          rows.push({
            id: `knowledge-proposal:${entry.proposalId}`,
            kind: 'knowledge_review',
            workspaceId,
            title: `Knowledge review: ${targetLabel}`,
            summary: inspected.metadata.summary,
            severity: 'needs_input',
            createdAt: entry.latestVersion.createdAt,
            source: {
              type: 'knowledge',
              ownerScope: { kind: 'workspace', workspaceId },
              knowledgeProposalId: entry.proposalId,
              versionNumber: entry.latestVersion.versionNumber,
              baseRevision: entry.latestVersion.baseRevision,
              candidateRevision: entry.latestVersion.proposedRevision,
              workspaceId,
              status: entry.status === 'deferred' ? 'deferred' : 'pending',
            },
            actions: [
              { kind: 'accept_knowledge', label: 'Accept' },
              { kind: 'reject_knowledge', label: 'Reject' },
              { kind: 'defer', label: 'Defer' },
            ],
          });
        }
      }

      // Only people who administer the Workspace learn that a Proposal needs recovery; unknown
      // fields stay absent rather than carrying fabricated dates, digests, or revisions.
      if (damagedOpen.length > 0 || listed.damagedProposalIds.length > 0) {
        if (
          await callerAdministersWorkspace(dataRoot, workspaceId, context.caller, context.signal)
        ) {
          for (const entry of damagedOpen) {
            rows.push({
              id: `knowledge-proposal:${entry.proposalId}`,
              kind: 'knowledge_review',
              workspaceId,
              title: 'Knowledge proposal needs recovery',
              summary: 'This Knowledge Proposal cannot be read from storage and requires recovery.',
              severity: 'blocked',
              createdAt: entry.createdAt,
              source: {
                type: 'knowledge',
                ownerScope: { kind: 'workspace', workspaceId },
                knowledgeProposalId: entry.proposalId,
                workspaceId,
                status: 'recovery_required',
              },
              actions: [],
            });
          }
          for (const proposalId of listed.damagedProposalIds) {
            rows.push({
              id: `knowledge-proposal:${proposalId}`,
              kind: 'knowledge_review',
              workspaceId,
              title: 'Knowledge proposal needs recovery',
              summary: 'This Knowledge Proposal record is damaged and requires recovery.',
              severity: 'blocked',
              source: {
                type: 'knowledge',
                ownerScope: { kind: 'workspace', workspaceId },
                knowledgeProposalId: proposalId,
                workspaceId,
                status: 'recovery_required',
              },
              actions: [],
            });
          }
        }
      }
      return rows;
    } catch (error) {
      mapKnowledgeError(error);
    }
  };
}

/** Reads only the subset of requested paths that exist in a Git notebook revision. */
async function readExistingContentAsync(
  notebook: KnowledgeNotebook,
  revision: string,
  paths: readonly string[]
): Promise<Readonly<Record<string, string>>> {
  if (paths.length === 0) return {};
  const entries = (await notebook.inspectRevisionAsync(revision)).entries;
  const existing = paths.filter((path) => Object.hasOwn(entries, path));
  return existing.length > 0 ? notebook.readContentAsync(revision, existing) : {};
}

/**
 * Masks one Workspace Knowledge page (live or history-only) after `cascade_confirmation_required`
 * confirmation, removing the page and stripping links from `index.md` and `log.md` in one commit.
 */
export async function maskWorkspaceNotebookPageAsync(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly pageId: string;
    readonly baseRevision: string;
    readonly reason: string;
    readonly confirmationDigest?: string | undefined;
  },
  context: AdmittedOperationContext
): Promise<{
  readonly workspaceId: string;
  readonly notebookRevision: string;
  readonly suppression: NotebookSuppressionRecord;
}> {
  try {
    const actor = decidingHumanActor(context);
    const reason = assertValidMaskReason(input.reason);
    const pagePath = `${input.pageId}.md`;
    if (isNavigationFile(pagePath)) {
      throw new OperationError('invalid_request', 'Navigation pages cannot be masked.', 400);
    }
    validateNotebookFiles({ [pagePath]: '' }, true);

    const semanticInput = {
      workspaceId: input.workspaceId,
      pageId: input.pageId,
      baseRevision: input.baseRevision,
      reason,
      confirmationDigest: input.confirmationDigest ?? null,
    };

    return await withWorkspaceKnowledgeWrite(dataRoot, input.workspaceId, async () => {
      const target = await workspaceTarget(dataRoot, input.workspaceId, {
        access: 'write',
        signal: context.signal,
      });
      const readRes = await readHeadOffMain(dataRoot, input.workspaceId, context.caller, {
        target,
        signal: context.signal,
      });
      if (!readRes.head) {
        throw new OperationError('not_found', 'Knowledge Notebook is not initialized.', 404);
      }
      const workspaceRoot = workspaceRootPath(dataRoot, input.workspaceId);
      const loaded = await loadNotebookForHead(
        input.workspaceId,
        workspaceRoot,
        readRes.head,
        context.signal
      );

      const result = await suppressNotebookPageAsync({
        scopeKind: 'workspace',
        action: 'knowledge.notebook.mask',
        pageId: input.pageId,
        baseRevision: input.baseRevision,
        requestId: input.requestId,
        actor,
        confirmationDigest: input.confirmationDigest,
        reason,
        semanticInput,
        head: loaded.head,
        notebook: loaded.notebook,
        repoPath: notebookRepoPath(workspaceRoot),
        pageScopeId: pageScopeOf(
          { kind: 'workspace', workspaceId: input.workspaceId },
          loaded.head.knowledgeBaseId
        ),
        activeSuppressions: readRes.suppressions,
        commitSummary: 'Mask Workspace Knowledge page',
        notFoundMessage: 'Knowledge page not found.',
        alreadySuppressedMessage: 'Knowledge page is already masked.',
        signal: context.signal,
        findReplay: () =>
          getCoreStorageClient(dataRoot).findReplay(
            target,
            workspaceNotebookStorageOperations.ops.suppressPages,
            {
              workspaceId: input.workspaceId,
              caller: context.caller,
              requestId: input.requestId,
              actor,
              reason,
              semanticInput,
            },
            { signal: context.signal }
          ),
        extractSourceReferences: async (path, content, revision) => {
          const rawRefs = extractPageSourceRefs(path, content);
          if (rawRefs.length === 0) return [];
          const rawSources = await loaded.notebook.readSourcePointersAsync(revision);
          const pointers = await decodeWorkspaceSourcePointers(
            input.workspaceId,
            loaded.head,
            loaded.scopeSchemaText,
            rawSources
          );
          return expandSuppressionSourceRefs(rawRefs, pointers);
        },
        commit: ({ expectedHead, nextHead, responseId, pages }) =>
          getCoreStorageClient(dataRoot).write(
            target,
            workspaceNotebookStorageOperations.ops.suppressPages,
            {
              workspaceId: input.workspaceId,
              caller: context.caller,
              requestId: input.requestId,
              actor,
              ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
              expectedHead,
              nextHead,
              responseId,
              pages,
              reason,
              semanticInput,
            },
            { signal: context.signal }
          ),
        syncPublishedRef: (commit) => loaded.notebook.syncPublishedRefAsync(commit),
      });

      return {
        workspaceId: input.workspaceId,
        notebookRevision: result.notebookRevision,
        suppression: result.suppression,
      };
    });
  } catch (error) {
    mapKnowledgeError(error);
  }
}

/** Lifts one or more active Workspace Knowledge masks atomically without restoring page files. */
export async function unmaskWorkspaceNotebookPagesAsync(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly pageIds: readonly string[];
  },
  context: AdmittedOperationContext
): Promise<{
  readonly workspaceId: string;
  readonly lifted: readonly NotebookSuppressionRecord[];
}> {
  try {
    const actor = decidingHumanActor(context);
    const semanticInput = {
      workspaceId: input.workspaceId,
      pageIds: [...input.pageIds].sort(compareCodeUnits),
    };
    return await withWorkspaceKnowledgeWrite(dataRoot, input.workspaceId, async () => {
      const target = await workspaceTarget(dataRoot, input.workspaceId, {
        access: 'write',
        signal: context.signal,
      });
      const committed = await getCoreStorageClient(dataRoot).write(
        target,
        workspaceNotebookStorageOperations.ops.liftSuppressions,
        {
          workspaceId: input.workspaceId,
          caller: context.caller,
          requestId: input.requestId,
          actor,
          ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
          pageIds: [...input.pageIds],
          semanticInput,
        },
        { signal: context.signal }
      );
      return {
        workspaceId: input.workspaceId,
        lifted: committed.value.lifted,
      };
    });
  } catch (error) {
    mapKnowledgeError(error);
  }
}

/** Lists active (or all) masks for a Workspace notebook without exposing page text. */
export async function listWorkspaceNotebookMasksAsync(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly includeLifted?: boolean | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  },
  context: AdmittedOperationContext
): Promise<{
  readonly workspaceId: string;
  readonly masks: ReturnType<typeof paginateNotebookMasks>['masks'];
  readonly nextCursor: string | null;
}> {
  try {
    const target = await workspaceTarget(dataRoot, input.workspaceId, {
      access: 'read',
      signal: context.signal,
    });
    const includeLifted = input.includeLifted === true;
    const res = await getCoreStorageClient(dataRoot).read(
      target,
      workspaceNotebookStorageOperations.ops.read,
      {
        workspaceId: input.workspaceId,
        caller: context.caller,
        includeAllSuppressions: includeLifted,
      },
      { signal: context.signal }
    );
    return {
      workspaceId: input.workspaceId,
      ...paginateNotebookMasks(res.suppressions, {
        scopeKey: `workspace:${input.workspaceId}`,
        includeLifted,
        limit: input.limit,
        cursor: input.cursor,
      }),
    };
  } catch (error) {
    mapKnowledgeError(error);
  }
}
