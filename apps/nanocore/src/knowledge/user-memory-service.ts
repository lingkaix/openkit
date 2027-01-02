import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type HumanAttentionRow,
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  MEMORY_OPERATION_DEFINITIONS,
  MemoryNotebookReviewSchema,
  MemoryProposalDecisionResponseSchema,
  MemoryPublicationSchema,
} from '@openkit/app-api-schemas';
import type { KnowledgeMount, UserPreferencesConfigV1 } from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  compareCodeUnits,
  ItemIdSchema,
  KnowledgeBaseIdSchema,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { STORAGE_LIMITS } from '@openkit/storage';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import { resolveWorkspaceAuthoritySnapshot } from '../auth/identity-port.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import { validateStandingKnowledgeMountsOffMain } from '../config/knowledge-base.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { contextIsExternallyInfluenced } from '../history/context-influence.js';
import { PendingRequestCommandError } from '../history/pending-request-error.js';
import { readOpenSources } from '../history/source-lineage-read.js';
import { findPrivateConversationHead, workspaceHistory } from '../history/work-history.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  FileWorkerError,
  fileWorkerAssertKnowledgeMountNamespaces,
  fileWorkerExists,
  fileWorkerParseScopeSchema,
  fileWorkerReadNotebookPages,
  fileWorkerReadVerifiedText,
  fileWorkerSyncTree,
  fileWorkerValidateMemoryCandidate,
  fileWorkerWriteAtomic,
} from '../storage/file-worker-client.js';
import { userDbPath, userMemoryRoot } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { userTarget } from '../storage/workspace-target.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import type { FileWorkerNotebookValidation } from './file-operations.js';
import {
  deriveKnowledgeSourceId,
  knowledgeProposalId,
  type NotebookDecisionRecord,
  type NotebookProposalState,
  type NotebookProposalVersionRecord,
  type NotebookSuppressionRecord,
  notebookAuditEventId,
} from './knowledge-records.js';
import {
  type NotebookReadOutput,
  userNotebookStorageOperations,
} from './knowledge-storage-operations.js';
import { admitMemoryPageSources, admitParsedMemoryPageSources } from './memory-page-sources.js';
import {
  DEFAULT_NOTEBOOK_INDEX,
  KnowledgeNotebook,
  type NotebookCommitMetadata,
  NotebookError,
  validateNotebookFiles,
} from './notebook.js';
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
  type ActiveNotebookSuppressions,
  decidingHumanActor,
  expandSuppressionSourceRefs,
  indexActiveSuppressions,
  isNavigationFile,
  navigationLinksSuppressedPage,
  stripSuppressedNavigationLinks,
  suppressNotebookPageAsync,
} from './notebook-suppressions.js';
import {
  attributedNotebookPageBytes,
  createDefaultScopeKnowledgeSchemaText,
  extractOkfGenerated,
  extractOkfSourceReferences,
  KnowledgePageValidationError,
  OKF_PROFILE_KEYS,
  type OkfDocument,
  parseOkfDocument,
  resolveRegisteredKnowledgeSourceReference,
  stringFrontmatterField,
} from './okf.js';
import type { SourceRegistrationContext } from './pending-tells.js';
import {
  buildProposalAttentionRows,
  isExternalNotebookStoreDamaged,
} from './proposal-attention.js';
import { projectKnowledgeProposalPreview } from './proposal-preview.js';
import {
  decodeSourcePointer,
  type SourcePointer,
  serializeSourcePointer,
} from './source-pointers.js';
import {
  type NotebookDelegation,
  resolveInheritedNotebookInfluenceAsync,
  verifyPublishedGitRevisionAsync,
} from './workspace-knowledge-service.js';

/** Deterministic User Memory operations registered by this service (the search and the work of the Knowledge Manager have their own files). */
type CoreMemoryHandlers = Omit<
  FamilyImplementations<typeof MEMORY_OPERATION_DEFINITIONS>,
  'memory.ask' | 'memory.search' | 'memory.tell' | 'memory.maintain'
>;

class MemoryPageUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Memory page unavailable.', options);
    this.name = 'MemoryPageUnavailableError';
  }
}

interface UserMemoryWriteAdmission {
  readonly userId: string;
}

/** Runs the changes of the Memory of one person one after the other. */
const withUserMemoryGate = <T>(
  dataRoot: string,
  userId: string,
  fn: (admission: UserMemoryWriteAdmission) => Promise<T>
): Promise<T> => withNotebookGate(dataRoot, { kind: 'user', userId }, () => fn({ userId }));

function sha256Digest(bytes: Uint8Array | string): string {
  return `sha256:${sha256Hex(bytes)}`;
}

async function pathExists(filePath: string, signal?: AbortSignal): Promise<boolean> {
  return fileWorkerExists(filePath, signal);
}

function userNotebookRepoPath(dataRoot: string, userId: string): string {
  return join(userMemoryRoot(dataRoot, userId), 'notebook.git');
}

/** Reads active forgotten-page records directly from `notebook_suppressions` in `user.sqlite`. */
export async function readMemorySuppressionsAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<readonly NotebookSuppressionRecord[]> {
  if (!(await pathExists(userDbPath(dataRoot, userId), signal))) return [];
  const res = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, userId),
    userNotebookStorageOperations.ops.read,
    { userId, caller },
    { signal }
  );
  return res.suppressions;
}

async function assertPagesNotSuppressedAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  paths: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  const suppressed = new Set(
    (await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)).map(
      ({ pageId }) => `${pageId}.md`
    )
  );
  if (paths.some((path) => suppressed.has(path))) {
    throw new MemoryPageUnavailableError();
  }
}

function pathForPageId(pageId: string): string {
  if (typeof pageId !== 'string' || pageId.length === 0) {
    throw new NotebookError('invalid_request');
  }
  const path = `${pageId}.md`;
  validateNotebookFiles({ [path]: '' }, true);
  if (parseOkfDocument({ path, content: '' }).document?.reserved) {
    throw new NotebookError('invalid_request');
  }
  return path;
}

function memoryPageFactsFromParsed(path: string, content: string, document: OkfDocument | null) {
  if (path.startsWith('@sources/') || !document || document.reserved) return null;
  const sensitivity = stringFrontmatterField(document, OKF_PROFILE_KEYS.sensitivity);
  if (!sensitivity || !['public', 'normal', 'internal', 'confidential'].includes(sensitivity)) {
    return null;
  }
  const reviewState = stringFrontmatterField(document, OKF_PROFILE_KEYS.reviewState) ?? '';
  if (!['user-authored', 'delegated', 'accepted'].includes(reviewState)) {
    return null;
  }
  const sources = extractOkfSourceReferences(document);
  if (
    !sources ||
    sources.some((reference) => {
      if (reference.startsWith('item:')) {
        return !ItemIdSchema.safeParse(reference.slice('item:'.length)).success;
      }
      return !resolveRegisteredKnowledgeSourceReference(reference, new Map()).targetId;
    })
  ) {
    return null;
  }
  return {
    id: document.conceptId,
    path,
    title: stringFrontmatterField(document, 'title'),
    sensitivity: sensitivity as 'public' | 'normal' | 'internal' | 'confidential',
    digest: sha256Digest(content),
  };
}

function memoryPageFacts(path: string, content: string) {
  if (path.startsWith('@sources/')) return null;
  const parsed = parseOkfDocument({ path, content });
  return parsed.ok ? memoryPageFactsFromParsed(path, content, parsed.document) : null;
}

export function mapMemoryError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof PendingRequestCommandError || error instanceof IdempotencyKeyConflictError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof MemoryPageUnavailableError) {
    throw new OperationError('memory_unavailable', 'Memory page unavailable.', 404, {
      cause: error,
    });
  }
  if (error instanceof KnowledgePageValidationError) {
    throw new OperationError('invalid_request', error.message, 400, { cause: error });
  }
  if (error instanceof FileWorkerError) {
    const status = error.code === 'invalid_request' ? 400 : error.code === 'not_found' ? 404 : 503;
    throw new OperationError(
      error.code === 'io_error' ? 'recovery_required' : error.code,
      error.message,
      status,
      { cause: error }
    );
  }
  if (error instanceof NotebookError) {
    const status =
      error.code === 'invalid_request' ? 400 : error.code === 'recovery_required' ? 503 : 409;
    const details =
      error.code === 'invalid_request' && error.diagnostics
        ? { diagnostics: error.diagnostics }
        : error.code === 'conflict' && error.currentRevision
          ? { currentRevision: error.currentRevision }
          : undefined;
    throw new OperationError(
      error.code,
      error.message,
      status,
      details ? { cause: error, details } : { cause: error }
    );
  }
  if (error instanceof StorageOperationRefusalError) {
    const status =
      error.code === WORKSPACE_ACCESS_DENIED.code || error.code === 'forbidden'
        ? 403
        : error.code === 'invalid_request'
          ? 400
          : error.code === 'not_found'
            ? 404
            : error.code === 'recovery_required'
              ? 503
              : 409;
    throw new OperationError(error.code, error.message, status, { cause: error });
  }
  if (error instanceof ControlStoreWorkerError) {
    if (error.code === 'not-open') {
      throw new OperationError('recovery_required', 'Memory storage is unavailable.', 503, {
        cause: error,
      });
    }
    throw new OperationError('storage_unavailable', error.message, 503, { cause: error });
  }
  if (error instanceof z.ZodError) {
    throw new OperationError('invalid_request', 'Invalid Memory request.', 400, { cause: error });
  }
  throw error;
}

export function requireSelfUserId(context: AdmittedOperationContext): string {
  const actor = publicOperationActor(context);
  if (context.caller.kind !== 'user' || context.caller.userId !== actor.userId) {
    throw new OperationError('memory_access_denied', 'Memory access denied.', 403);
  }
  return actor.userId;
}

/** Reads committed SQLite `user.preferences/default` mounts off-Main and validates them via the shared mount owner. */
async function readUserKnowledgeMountsOffMain(input: {
  readonly dataRoot: string;
  readonly userId: string;
  readonly existingKnowledgeBaseId: string | null;
  readonly signal?: AbortSignal | undefined;
}): Promise<readonly KnowledgeMount[] | null> {
  const dbExists = await pathExists(userDbPath(input.dataRoot, input.userId), input.signal);
  let storedMounts: unknown;
  if (dbExists || input.existingKnowledgeBaseId !== null) {
    const read = await getCoreStorageClient(input.dataRoot)
      .read(
        userTarget(input.dataRoot, input.userId),
        configStorageOperations.ops.readHeadOrRevision,
        {
          key: {
            scopeKind: 'user',
            ownerId: input.userId,
            kind: 'user.preferences',
            instanceId: 'default',
          },
        },
        { signal: input.signal }
      )
      .catch((cause: unknown) => {
        throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
      });
    storedMounts =
      read.selected && !read.selected.removed && read.selected.document !== null
        ? (read.selected.document as UserPreferencesConfigV1).knowledgeMounts
        : undefined;
  }
  return validateStandingKnowledgeMountsOffMain({
    storedMounts,
    existingKnowledgeBaseId: input.existingKnowledgeBaseId,
    assertNamespaces: (mounts) =>
      fileWorkerAssertKnowledgeMountNamespaces(
        { notebookRoot: userMemoryRoot(input.dataRoot, input.userId), mounts },
        input.signal
      ),
  });
}

async function readUserEvidenceOffMain(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  options?: {
    readonly proposalId?: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<NotebookReadOutput> {
  const target = userTarget(dataRoot, userId);
  return getCoreStorageClient(dataRoot).read(
    target,
    userNotebookStorageOperations.ops.read,
    {
      userId,
      caller,
      includeAuditEvidence: true,
      ...(options?.proposalId ? { proposalId: options.proposalId } : {}),
    },
    { signal: options?.signal }
  );
}

async function assertFreshPreDbStateAsync(
  dataRoot: string,
  userId: string,
  allowInitialize: boolean,
  signal?: AbortSignal
): Promise<void> {
  const dbExists = await pathExists(userDbPath(dataRoot, userId), signal);
  if (dbExists) return;
  const memoryRoot = userMemoryRoot(dataRoot, userId);
  const sourcesRoot = join(dirname(memoryRoot), 'sources');
  if (
    !allowInitialize ||
    (await pathExists(memoryRoot, signal)) ||
    (await pathExists(sourcesRoot, signal))
  ) {
    throw new NotebookError('recovery_required');
  }
}

async function verifyCapturedUserSources(
  evidence: NotebookReadOutput,
  rawSources: Readonly<Record<string, string>>
): Promise<void> {
  for (const resource of evidence.captures) {
    if (!resource || !resource.startsWith('knowledge-source:')) continue;
    const sourceId = resource.slice('knowledge-source:'.length);
    if (!Object.hasOwn(rawSources, sourceId)) {
      throw new NotebookError('recovery_required');
    }
  }
}

export async function decodeUserSourcePointers(input: {
  readonly userId: string;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  readonly rawSources: Readonly<Record<string, string>>;
}): Promise<Map<string, SourcePointer>> {
  const ownerScope = { kind: 'user' as const, userId: input.userId };
  const result = new Map<string, SourcePointer>();
  // One parse of the Scope Schema serves every Source of this read.
  const parsedSchema = await fileWorkerParseScopeSchema(input.scopeSchemaText);
  for (const [id, content] of Object.entries(input.rawSources)) {
    result.set(
      id,
      decodeSourcePointer({
        ownerScope,
        knowledgeBaseId: input.knowledgeBaseId,
        scopeSchemaText: input.scopeSchemaText,
        parsedSchema,
        id,
        content,
      })
    );
  }
  return result;
}

const digestsOf = (pointers: ReadonlyMap<string, SourcePointer>): ReadonlyMap<string, string> =>
  new Map([...pointers.values()].map(({ source }) => [source.id, source.contentDigest]));

const admitUserPageSources = (
  files: Readonly<Record<string, string>>,
  pointers: ReadonlyMap<string, SourcePointer>
) => admitMemoryPageSources(files, digestsOf(pointers));

/**
 * Resolves which `item:<id>` citations mentioned in Memory candidate pages or commit references
 * belong to a readable personal-Workspace conversation of `userId`.
 */
async function resolveAllowedUserMemoryItemIdsAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  candidateFiles: Readonly<Record<string, string>>,
  extraReferences: readonly string[] = [],
  signal?: AbortSignal
): Promise<readonly string[]> {
  const itemIds = new Set<string>();
  const pattern = /\bitem:(it_[A-Za-z0-9_-]+)/g;
  for (const [path, content] of Object.entries(candidateFiles)) {
    if (path.startsWith('@sources/')) continue;
    for (const match of content.matchAll(pattern)) {
      if (match[1]) itemIds.add(match[1]);
    }
  }
  for (const ref of extraReferences) {
    if (ref.startsWith('item:')) itemIds.add(ref.slice('item:'.length));
  }
  if (itemIds.size === 0) return [];
  const personalWorkspaceId =
    resolveWorkspaceAuthoritySnapshot(dataRoot)?.users[userId]?.personalWorkspaceId ??
    (
      await readCoreAuthorityOffMain(dataRoot, {
        dataRoot,
        mode: 'none',
        extraUserIds: [userId],
      })
    ).authority.users[userId]?.personalWorkspaceId;
  if (!personalWorkspaceId) return [];
  const open = await readOpenSources(
    { ...workspaceHistory(dataRoot, personalWorkspaceId, caller), signal },
    null,
    { threadIds: [], turnIds: [], itemIds: [...itemIds] }
  );
  return open.itemIds;
}

/** Checks all pages of a candidate in the file worker. @throws NotebookError when one is not valid. */
async function validateMemoryCandidate(input: {
  readonly dataRoot: string;
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly loaded: { readonly knowledgeBaseId: string; readonly scopeSchemaText: string };
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
  readonly pointers: ReadonlyMap<string, SourcePointer>;
  readonly allowedItemIds?: readonly string[] | undefined;
  readonly suppressedPageIds?: readonly string[] | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<FileWorkerNotebookValidation> {
  const {
    dataRoot,
    userId,
    caller,
    loaded,
    baseFiles,
    candidateFiles,
    pointers,
    suppressedPageIds,
    signal,
  } = input;
  const allowedItemIds =
    input.allowedItemIds ??
    (await resolveAllowedUserMemoryItemIdsAsync(
      dataRoot,
      userId,
      caller,
      Object.fromEntries(
        Object.entries(candidateFiles).filter(([path, content]) => baseFiles[path] !== content)
      ),
      [],
      signal
    ));
  const validation = await fileWorkerValidateMemoryCandidate(
    {
      userId,
      pageScopeId: `page/user/${userId}/${loaded.knowledgeBaseId}`,
      baseFiles,
      candidateFiles,
      scopeSchemaText: loaded.scopeSchemaText,
      sourceDigests: digestsOf(pointers),
      ...(allowedItemIds.length > 0 ? { allowedItemIds } : {}),
      ...(suppressedPageIds?.length ? { suppressedPageIds } : {}),
    },
    signal
  );
  if ('refused' in validation) throw new NotebookError(validation.refused);
  if (validation.errors.length > 0) {
    throw new NotebookError(
      validation.errors.some((entry) => entry.code === 'review_required')
        ? 'review_required'
        : 'invalid_request',
      undefined,
      validation.errors.flatMap(({ code, target }) =>
        code === 'source_not_available' && target ? [code, target] : [code]
      )
    );
  }
  return validation;
}

/**
 * Whether one of these pages cites a Source version of something that the person forgot. The original
 * stays registered, so that it is registered does not say that a new page may come from it.
 */
function citesForgottenSourceFromSuppressions(
  suppressions: ActiveNotebookSuppressions,
  pages: Readonly<Record<string, string>>,
  pointers: ReadonlyMap<string, SourcePointer>
): boolean {
  return (
    suppressions.suppressedSourceReferences.size > 0 &&
    admitUserPageSources(pages, pointers).sourceFingerprints.some((source) =>
      suppressions.suppressedSourceReferences.has(source)
    )
  );
}

async function citesForgottenSource(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  pages: Readonly<Record<string, string>>,
  pointers: ReadonlyMap<string, SourcePointer>,
  signal?: AbortSignal
): Promise<boolean> {
  const suppressions = indexActiveSuppressions(
    'user',
    await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)
  );
  return citesForgottenSourceFromSuppressions(suppressions, pages, pointers);
}

/** The files of these paths that a candidate has. */
const filesAt = (files: Readonly<Record<string, string>>, paths: readonly string[]) =>
  Object.fromEntries(
    paths.flatMap((path) => (files[path] === undefined ? [] : [[path, files[path]]]))
  );

async function readManagedUserSourceBytesAsync(
  dataRoot: string,
  userId: string,
  pointer: SourcePointer,
  signal?: AbortSignal
): Promise<string> {
  const rawRoot = resolve(join(userMemoryRoot(dataRoot, userId), 'raw'));
  try {
    return await fileWorkerReadVerifiedText(
      {
        root: rawRoot,
        relativePath: pointer.fields.contentRef.locator.path,
        expectedDigest: pointer.source.contentDigest,
        maxBytes: STORAGE_LIMITS.contentBytes,
      },
      signal
    );
  } catch (error) {
    if (error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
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

function isProtectedMemoryPage(
  runtimeConfig: RuntimeConfigManager,
  userId: string,
  pageId: string
): boolean {
  const maintenance = runtimeConfig.current().userConfigs.find((entry) => entry.userId === userId)
    ?.config.knowledgeMaintenance;
  return maintenance?.reviewRequiredPageIds?.includes(pageId) === true;
}

/**
 * Loads an initialized User Memory scope asynchronously (without ever creating one).
 * Returns `null` when User Memory has never been initialized; throws `recovery_required` if lost.
 */
export async function loadExistingUserMemoryAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<{
  readonly memoryRoot: string;
  readonly notebook: KnowledgeNotebook;
  readonly knowledgeBaseId: string;
  readonly scopeSchemaText: string;
  readonly notebookRevision: string;
  readonly evidence: NotebookReadOutput;
} | null> {
  const memoryRoot = userMemoryRoot(dataRoot, userId);
  const dbExists = await pathExists(userDbPath(dataRoot, userId), signal);
  const dirExists = await pathExists(memoryRoot, signal);
  if (!dbExists) {
    if (dirExists || (await pathExists(join(dirname(memoryRoot), 'sources'), signal))) {
      throw new NotebookError('recovery_required');
    }
    return null;
  }
  const evidence = await readUserEvidenceOffMain(dataRoot, userId, caller, { signal });
  if (!dirExists) {
    if (evidence.head || evidence.hasPriorAdmissionAudit || evidence.captures.length > 0) {
      throw new NotebookError('recovery_required');
    }
    return null;
  }
  const repoPath = userNotebookRepoPath(dataRoot, userId);
  const isEmpty =
    !evidence.head && !evidence.hasPriorAdmissionAudit && evidence.captures.length === 0;
  // The first start stopped before the database knew of it, so this person has no Memory yet.
  if (isEmpty && (await new KnowledgeNotebook({ repositoryPath: repoPath }).isUnfinishedStart()))
    return null;
  if (!(await pathExists(repoPath, signal))) {
    throw new NotebookError('recovery_required');
  }
  if (!evidence.head) {
    throw new NotebookError('recovery_required');
  }
  let knowledgeBaseId: string;
  try {
    knowledgeBaseId = KnowledgeBaseIdSchema.parse(evidence.head.knowledgeBaseId);
  } catch (cause) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause });
  }
  await readUserKnowledgeMountsOffMain({
    dataRoot,
    userId,
    existingKnowledgeBaseId: knowledgeBaseId,
    signal,
  });
  const notebookRevision = evidence.head.notebookCommit;
  const notebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: notebookRevision,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(notebookRevision);
  if (!(await fileWorkerParseScopeSchema(scopeSchemaText, signal)).ok) {
    throw new NotebookError('recovery_required');
  }
  const rawSources = await notebook.readSourcePointersAsync(notebookRevision);
  await verifyCapturedUserSources(evidence, rawSources);
  return { memoryRoot, notebook, knowledgeBaseId, scopeSchemaText, notebookRevision, evidence };
}

async function initializeUserMemoryInsideGate(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  instructionReference: string,
  signal?: AbortSignal
) {
  const memoryRoot = userMemoryRoot(dataRoot, userId);
  const existingDir = await pathExists(memoryRoot, signal);
  await assertFreshPreDbStateAsync(dataRoot, userId, true, signal);
  const evidence = await readUserEvidenceOffMain(dataRoot, userId, caller, { signal });
  if (existingDir) {
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (loaded) return loaded;
  }
  if (evidence.head || evidence.hasPriorAdmissionAudit || evidence.captures.length > 0) {
    throw new NotebookError('recovery_required');
  }
  await readUserKnowledgeMountsOffMain({
    dataRoot,
    userId,
    existingKnowledgeBaseId: null,
    signal,
  });
  const knowledgeBaseId = allocateEntityId('kb');
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());

  const repoPath = userNotebookRepoPath(dataRoot, userId);
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  const initRequestId = randomUUID();
  const ownerScope = { kind: 'user' as const, userId };
  const inputDigest = `sha256:${sha256CanonicalJson({ instructionReference, userId })}`;
  const authority: NotebookCommitMetadata['authority'] = {
    kind: 'direct',
    instructionReference,
  };
  const producer = { kind: 'user' as const, id: userId };
  const metadata: NotebookCommitMetadata = {
    summary: 'Initialize User Memory Notebook',
    producer,
    authority,
    changeRequest: {
      requestId: initRequestId,
      inputDigest,
    },
    sourceReferences: [],
    externallyInfluenced: false,
  };
  const revision = await notebook.prepareInitialRevision({ scopeSchemaText, metadata }, 'async');
  await fileWorkerSyncTree(repoPath, signal);

  const resource = `knowledge-notebook:${revision}`;
  const admission: KnowledgeNotebookAdmission = {
    ownerScope,
    requestId: initRequestId,
    inputDigest,
    baseRevision: null,
    candidateRevision: revision,
    producer,
    authority,
    sourceReferences: [],
  };
  const target = userTarget(dataRoot, userId);
  const initializedHead = await getCoreStorageClient(dataRoot).write(
    target,
    userNotebookStorageOperations.ops.initialize,
    {
      userId,
      caller,
      head: { knowledgeBaseId, notebookCommit: revision },
      audits: [
        prepareAuditEvent({
          auditEventId: notebookAuditEventId({
            ownerScope,
            action: 'knowledge.notebook.admit',
            resource,
            actor: producer,
            requestId: initRequestId,
          }),
          workspaceId: null,
          requestId: initRequestId,
          actor: producer,
          category: 'knowledge',
          action: 'knowledge.notebook.admit',
          resource,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary: 'User Memory notebook initialized.',
        }),
      ],
    },
    { signal }
  );
  const selectedRevision = initializedHead.value.head.notebookCommit;
  const selectedNotebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision,
  });
  if (initializedHead.value.initialized) {
    await selectedNotebook.syncPublishedRefAsync(selectedRevision).catch(() => undefined);
  }
  return {
    memoryRoot,
    notebook: selectedNotebook,
    knowledgeBaseId: initializedHead.value.head.knowledgeBaseId,
    scopeSchemaText,
    notebookRevision: selectedRevision,
    evidence: {
      ...evidence,
      head: initializedHead.value.head,
      hasPriorAdmissionAudit: true,
    },
  };
}

/**
 * Lazily initializes an empty User Memory scope on first query (`memory.list` / `memory.search` /
 * `memory.source.register`) when never initialized before; fails closed if prior evidence exists.
 */
export async function ensureInitializedUserMemoryAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  instructionReference: string,
  signal?: AbortSignal,
  admission?: UserMemoryWriteAdmission
) {
  if (admission?.userId === userId) {
    return initializeUserMemoryInsideGate(dataRoot, userId, caller, instructionReference, signal);
  }
  return withUserMemoryGate(dataRoot, userId, () =>
    initializeUserMemoryInsideGate(dataRoot, userId, caller, instructionReference, signal)
  );
}

/** The private conversation of a person with the Assistant in one Workspace, if there is one. */
export async function findPrivateAssistantTimelineAsync(
  dataRoot: string,
  workspaceId: string,
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
) {
  const scope = { ...workspaceHistory(dataRoot, workspaceId, caller), signal };
  return findPrivateConversationHead(scope, userId);
}

/** Verifies that `revision` is in the ancestry of `notebook`'s pinned authoritative SQLite head. */
async function assertRevisionInHeadAncestryAsync(
  notebook: KnowledgeNotebook,
  revision: string
): Promise<void> {
  try {
    await notebook.assertPublishedAncestryAsync(revision);
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

interface VerifiedUserProposalVersion {
  readonly version: NotebookProposalVersionRecord;
  readonly metadata: NotebookCommitMetadata;
  readonly paths: readonly string[];
  readonly changedPageIds: readonly string[];
  readonly contentDigest: string;
  readonly targetAbsentAtDecision: boolean | null;
  readonly changes: readonly { readonly path: string; readonly content: string | null }[];
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
}

async function verifyProposalVersionInGitAsync(input: {
  readonly loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>;
  readonly proposalState: NotebookProposalState;
  readonly version?: NotebookProposalVersionRecord | undefined;
  readonly headCommit: string;
}): Promise<VerifiedUserProposalVersion> {
  const { loaded, proposalState, headCommit } = input;
  const version = input.version ?? proposalState.latestVersion;
  const repoPath = join(loaded.memoryRoot, 'notebook.git');
  const pinnedNotebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: headCommit,
  });
  let candidate: Awaited<ReturnType<KnowledgeNotebook['readRevisionAsync']>>;
  let base: Awaited<ReturnType<KnowledgeNotebook['readRevisionAsync']>>;
  try {
    candidate = await pinnedNotebook.readRevisionAsync(version.proposedRevision);
    base = await pinnedNotebook.readRevisionAsync(version.baseRevision);
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
  if (
    candidate.revision !== version.proposedRevision ||
    candidate.parentRevision !== version.baseRevision ||
    candidate.metadata.authority.kind !== 'proposal' ||
    candidate.metadata.authority.proposalId !== version.proposalId ||
    candidate.metadata.changeRequest.requestId !== version.requestId ||
    !isDeepStrictEqual(candidate.metadata.producer, version.actor)
  ) {
    throw new NotebookError('recovery_required');
  }
  const paths = [...new Set([...Object.keys(base.files), ...Object.keys(candidate.files)])]
    .filter((path) => base.files[path] !== candidate.files[path])
    .sort(compareCodeUnits);
  if (paths.length === 0) {
    throw new NotebookError('recovery_required');
  }
  const changes = paths.map((path) => ({ path, content: candidate.files[path] ?? null }));
  const changedPageIds = paths.map((path) => path.slice(0, -3));
  const contentDigest = digestProposalChanges(changes);
  const targetAbsentAtDecision =
    changes.length === 1 ? base.files[changes[0]!.path] === undefined : null;

  const accepted = proposalState.decisions.find((entry) => entry.decision === 'accepted');
  if (accepted?.publishedRevision && accepted.versionNumber === version.versionNumber) {
    await assertRevisionInHeadAncestryAsync(pinnedNotebook, accepted.publishedRevision);
    await verifyPublishedGitRevisionAsync(pinnedNotebook, accepted.publishedRevision, {
      proposalId: version.proposalId,
      ...(accepted.publishedRevision === version.proposedRevision
        ? { baseRevision: version.baseRevision }
        : { decidedRevision: version.proposedRevision }),
      producer: version.actor,
      sourceReferences: candidate.metadata.sourceReferences,
    });
  }

  return {
    version,
    metadata: candidate.metadata,
    paths,
    changedPageIds,
    contentDigest,
    targetAbsentAtDecision,
    changes,
    baseFiles: base.files,
    candidateFiles: candidate.files,
  };
}

function projectUserMemoryReview(
  userId: string,
  verified: VerifiedUserProposalVersion,
  decision: NotebookDecisionRecord
) {
  if (decision.decision === 'reversed') {
    throw new NotebookError('recovery_required');
  }
  return MemoryNotebookReviewSchema.parse({
    reviewId: decision.decisionId,
    proposalId: verified.version.proposalId,
    versionNumber: verified.version.versionNumber,
    ownerScope: { kind: 'user', userId },
    requestId: decision.requestId,
    decision: decision.decision,
    actor: { kind: 'user', id: decision.actorId },
    baseRevision: verified.version.baseRevision,
    candidateRevision: verified.version.proposedRevision,
    changedPageIds: [...verified.changedPageIds],
    contentDigest: verified.contentDigest,
    targetAbsentAtDecision: verified.targetAbsentAtDecision,
    decidedAt: decision.decidedAt,
  });
}

function diffNotebookContentPaths(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => !path.startsWith('@sources/') && before[path] !== after[path])
    .sort(compareCodeUnits);
}

function computeUserProposalDiffFromBase(
  baseFiles: Readonly<Record<string, string>>,
  submittedChanges: Readonly<Record<string, string | null>>
): {
  readonly candidateFiles: Record<string, string>;
  readonly effectiveChanges: Record<string, string | null>;
  readonly changedPaths: string[];
  readonly changeEntries: Array<{ readonly path: string; readonly content: string | null }>;
} {
  const candidateFiles: Record<string, string> = { ...baseFiles };
  const effectiveChanges: Record<string, string | null> = Object.create(null);
  for (const [path, content] of Object.entries(submittedChanges)) {
    if (path.startsWith('@sources/')) {
      throw new NotebookError('invalid_request');
    }
    if (content === null) {
      if (Object.hasOwn(baseFiles, path)) {
        delete candidateFiles[path];
        effectiveChanges[path] = null;
      }
      continue;
    }
    if (baseFiles[path] !== content) {
      candidateFiles[path] = content;
      effectiveChanges[path] = content;
    }
  }
  const changedPaths = Object.keys(effectiveChanges).sort(compareCodeUnits);
  const changeEntries = changedPaths.map((path) => ({
    path,
    content: effectiveChanges[path] ?? null,
  }));
  return { candidateFiles, effectiveChanges, changedPaths, changeEntries };
}

async function validateUserProposalCandidateAsync(input: {
  readonly dataRoot: string;
  readonly loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>;
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly baseRevision: string;
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
  readonly changedPaths: readonly string[];
  readonly sourceReferences: readonly string[];
  readonly extraSuppressedPageIds?: readonly string[] | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const {
    dataRoot,
    loaded,
    userId,
    caller,
    baseRevision,
    baseFiles,
    candidateFiles,
    changedPaths,
    sourceReferences,
    extraSuppressedPageIds,
    signal,
  } = input;
  if (changedPaths.length === 0 || changedPaths.length > 256) {
    throw new NotebookError('invalid_request');
  }
  if (changedPaths.some((path) => path.startsWith('@sources/'))) {
    throw new NotebookError('invalid_request');
  }
  const activeSuppressions = indexActiveSuppressions(
    'user',
    await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)
  );
  // Check page path, byte digest, and navigation links here while leaving source-ref checks to
  // `citesForgottenSourceFromSuppressions` below so forgotten-source citations return
  // `source_not_available` instead of `MemoryPageUnavailableError`.
  for (const path of changedPaths) {
    const content = candidateFiles[path];
    if (
      activeSuppressions.suppressedPaths.has(path) ||
      (content !== undefined &&
        (activeSuppressions.suppressedPageDigests.has(sha256Digest(content)) ||
          (isNavigationFile(path) &&
            navigationLinksSuppressedPage(path, content, activeSuppressions.suppressedPageIds))))
    ) {
      throw new MemoryPageUnavailableError();
    }
  }

  for (const path of changedPaths) {
    const content = candidateFiles[path];
    if (content === undefined) continue;
    const parsed = parseOkfDocument({ path, content });
    if (!parsed.ok) {
      throw new NotebookError('invalid_request');
    }
    if (!parsed.document.reserved && !memoryPageFacts(path, content)) {
      throw new NotebookError('invalid_request');
    }
    if (pageBytesContainCredentialPattern(content)) {
      throw new NotebookError('review_required');
    }
  }

  const rawSources = await loaded.notebook.readSourcePointersAsync(baseRevision);
  const pointers = await decodeUserSourcePointers({
    userId,
    knowledgeBaseId: loaded.knowledgeBaseId,
    scopeSchemaText: loaded.scopeSchemaText,
    rawSources,
  });
  const availableDigests = new Map<string, string | null>(
    [...pointers.values()].map(({ source }) => [source.id, source.contentDigest])
  );
  const changedPages = filesAt(candidateFiles, changedPaths);
  const allowedItemIds = await resolveAllowedUserMemoryItemIdsAsync(
    dataRoot,
    userId,
    caller,
    changedPages,
    sourceReferences,
    signal
  );
  const allowedItemSet = new Set(allowedItemIds);
  for (const reference of sourceReferences) {
    if (reference.startsWith('item:')) {
      const itemId = reference.slice('item:'.length);
      if (!ItemIdSchema.safeParse(itemId).success || !allowedItemSet.has(itemId)) {
        throw new NotebookError('invalid_request', undefined, ['source_not_available', reference]);
      }
      continue;
    }
    const resolved = resolveRegisteredKnowledgeSourceReference(reference, availableDigests);
    if (!resolved.targetId || !resolved.resolved || !pointers.has(resolved.targetId)) {
      throw new NotebookError('invalid_request');
    }
  }
  if (citesForgottenSourceFromSuppressions(activeSuppressions, changedPages, pointers)) {
    throw new NotebookError('invalid_request', undefined, ['source_not_available']);
  }
  for (const path of changedPaths) {
    const content = candidateFiles[path];
    if (content !== undefined && activeSuppressions.blocksWrite(path, content)) {
      throw new MemoryPageUnavailableError();
    }
  }
  const suppressedPageIds = [
    ...new Set([...activeSuppressions.suppressedPageIds, ...(extraSuppressedPageIds ?? [])]),
  ];
  await validateMemoryCandidate({
    dataRoot,
    userId,
    caller,
    loaded,
    baseFiles,
    candidateFiles,
    pointers,
    allowedItemIds,
    suppressedPageIds,
    signal,
  });
}

function digestProposalChanges(
  changes: ReadonlyArray<{ readonly path: string; readonly content: string | null }>
): string {
  return sha256Digest(JSON.stringify(changes));
}

function projectUserProposalDecisionResponse(
  userId: string,
  verified: VerifiedUserProposalVersion,
  decision: NotebookDecisionRecord
) {
  const review = projectUserMemoryReview(userId, verified, decision);
  return MemoryProposalDecisionResponseSchema.parse({
    proposalId: verified.version.proposalId,
    status: review.decision,
    review,
    application:
      review.decision === 'accepted' && decision.publishedRevision
        ? {
            changedPageIds: [...verified.changedPageIds],
            contentDigest: verified.contentDigest,
            present: verified.changes.some(({ content }) => content !== null),
            notebookRevision: decision.publishedRevision,
            ...(decision.publishedRevision !== verified.version.proposedRevision
              ? { decidedRevision: verified.version.proposedRevision }
              : {}),
          }
        : null,
  });
}

/**
 * Owner helper to draft and commit one immutable User Memory Proposal version:
 * prepares immutable Git objects first, commits `notebook_proposals`, `knowledge.proposal.draft`
 * Audit, and 7-day receipt in one off-Main `user.sqlite` transaction, then syncs the Proposal ref.
 */
export async function draftUserMemoryProposalAsync(input: {
  readonly recheckAdmission?: AdmittedOperationContext['recheckAdmission'];
  readonly dataRoot: string;
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly proposalId?: string | undefined;
  readonly baseRevision: string;
  readonly changes: Readonly<Record<string, string | null>>;
  readonly summary: string;
  readonly producer: ActorRef;
  readonly delegatedBy?: AdmittedOperationContext['delegatedBy'];
  readonly sourceReferences?: readonly string[] | undefined;
  readonly kind?: 'edit' | 'forget' | undefined;
  readonly createdAt?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly contentDigest: string;
  readonly proposalState: NotebookProposalState;
}> {
  const { dataRoot, userId, caller, requestId, baseRevision, changes, summary, producer, signal } =
    input;
  const proposalKind = input.kind ?? 'edit';
  if (producer.kind !== 'agent' || producer.responsibleUserId !== userId) {
    throw new NotebookError('invalid_request');
  }
  const ownerScope = { kind: 'user' as const, userId };
  const submittedCount = Object.keys(changes).length;
  if (submittedCount === 0 || submittedCount > 256) {
    throw new NotebookError('invalid_request');
  }
  const sourceReferences = [...(input.sourceReferences ?? [])];
  const submittedEntries = Object.entries(changes)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([path, content]) => ({ path, content: content ?? null }));
  const submittedContentDigest = digestProposalChanges(submittedEntries);

  return await withUserMemoryGate(dataRoot, userId, async () => {
    const target = userTarget(dataRoot, userId);
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (!loaded) {
      throw new NotebookError('conflict');
    }
    const existingProposal = input.proposalId
      ? (
          await getCoreStorageClient(dataRoot).read(
            target,
            userNotebookStorageOperations.ops.read,
            { userId, caller, proposalId: input.proposalId },
            { signal }
          )
        ).proposal
      : null;
    const { proposalId, versionNumber } = resolveProposalDraftTarget({
      requestedProposalId: input.proposalId,
      derivedProposalId: knowledgeProposalId(
        ownerScope,
        loaded.knowledgeBaseId,
        producer,
        requestId
      ),
      existing: existingProposal,
      knowledgeBaseId: loaded.knowledgeBaseId,
      kind: proposalKind,
      actor: producer,
      requestId,
    });
    const semanticInput = {
      userId,
      proposalId,
      baseRevision,
      submittedContentDigest,
      producer,
      sourceReferences,
      rationale: summary,
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    };
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      target,
      userNotebookStorageOperations.ops.draftProposal,
      {
        userId,
        caller,
        requestId,
        actor: producer,
        proposalId,
        versionNumber,
        baseRevision,
        kind: proposalKind,
        requireHeadMatchesBase: true,
        semanticInput,
      },
      { signal }
    );
    if (replay) {
      const verified = await verifyProposalVersionInGitAsync({
        loaded,
        proposalState: replay.value.proposalState,
        version: replay.value.version,
        headCommit: replay.value.head.notebookCommit,
      });
      return {
        proposalId: verified.version.proposalId,
        versionNumber: verified.version.versionNumber,
        baseRevision: verified.version.baseRevision,
        candidateRevision: verified.version.proposedRevision,
        contentDigest: verified.contentDigest,
        proposalState: replay.value.proposalState,
      };
    }

    const resolved = await resolveEditBaseAsync(
      loaded.notebook,
      baseRevision,
      loaded.notebookRevision
    );
    assertTouchedPathsUnchanged(resolved.seenFiles, resolved.headFiles, Object.keys(changes));
    const commitBaseRevision = resolved.headRevision;
    const baseFiles = resolved.headFiles;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const attributedChanges: Record<string, string | null> = Object.create(null);
    for (const [path, content] of Object.entries(changes)) {
      attributedChanges[path] =
        content === null
          ? null
          : attributedNotebookPageBytes(path, content, ownerScope, 'accepted', {
              actor: producer,
              at: createdAt,
              previousContent: baseFiles[path] ?? null,
            });
    }
    let forgetRemovedIds: readonly string[] = [];
    if (proposalKind === 'forget') {
      const removedIds = new Set(
        Object.entries(attributedChanges)
          .filter(([path, content]) => content === null && !isNavigationFile(path))
          .map(([path]) => path.slice(0, -'.md'.length))
      );
      if (removedIds.size === 0) {
        throw new NotebookError('invalid_request');
      }
      forgetRemovedIds = [...removedIds];
      const { changed: navChanges } = stripSuppressedNavigationLinks(baseFiles, removedIds);
      for (const [navPath, navContent] of Object.entries(navChanges)) {
        if (!Object.hasOwn(attributedChanges, navPath)) {
          attributedChanges[navPath] = navContent;
        }
      }
    }
    const diff = computeUserProposalDiffFromBase(baseFiles, attributedChanges);
    await validateUserProposalCandidateAsync({
      dataRoot,
      loaded,
      userId,
      caller,
      baseRevision: commitBaseRevision,
      baseFiles,
      candidateFiles: diff.candidateFiles,
      changedPaths: diff.changedPaths,
      sourceReferences,
      extraSuppressedPageIds: forgetRemovedIds,
      signal,
    });

    const contentDigest = digestProposalChanges(diff.changeEntries);
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision: commitBaseRevision,
      changes: diff.effectiveChanges,
      metadata: {
        summary,
        producer,
        authority: { kind: 'proposal', proposalId },
        changeRequest: {
          requestId,
          inputDigest: contentDigest,
        },
        sourceReferences,
        externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
          loaded.notebook,
          commitBaseRevision,
          { actorRef: producer },
          commitBaseRevision === baseRevision ? [] : [baseRevision]
        ),
      },
    });
    await loaded.notebook.verifyCandidateForPublishAsync({
      baseRevision: commitBaseRevision,
      candidateRevision,
    });
    await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), signal);

    await input.recheckAdmission?.();
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      userNotebookStorageOperations.ops.draftProposal,
      {
        userId,
        caller,
        requestId,
        actor: producer,
        ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
        proposalId,
        versionNumber,
        knowledgeBaseId: loaded.knowledgeBaseId,
        baseRevision: commitBaseRevision,
        proposedRevision: candidateRevision,
        kind: proposalKind,
        requireHeadMatchesBase: true,
        semanticInput,
        summary: 'User Memory Proposal drafted.',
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
      baseRevision: committed.value.version.baseRevision,
      candidateRevision: committed.value.version.proposedRevision,
      contentDigest,
      proposalState: committed.value.proposalState,
    };
  });
}

/** One edit of the Memory of a person. */
interface UserMemoryEdit {
  readonly userId: string;
  readonly requestId: string;
  readonly baseRevision: string;
  readonly summary: string;
  readonly operation:
    | 'knowledge.notebook.create'
    | 'knowledge.notebook.update'
    | 'knowledge.notebook.delete'
    | 'knowledge.notebook.restore'
    | 'knowledge.notebook.maintain';
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly context: AdmittedOperationContext;
  /** Without it, the person edits directly. */
  readonly delegation?: NotebookDelegation | undefined;
  readonly allowSuppressedTarget?: boolean | undefined;
  readonly beforeCommit?: (() => Promise<void>) | undefined;
  readonly computeChanges: (loaded: {
    readonly memoryRoot: string;
    readonly notebook: KnowledgeNotebook;
    readonly knowledgeBaseId: string;
    readonly scopeSchemaText: string;
    readonly baseFiles: Readonly<Record<string, string>>;
    readonly headFiles: Readonly<Record<string, string>>;
    readonly pointers: ReadonlyMap<string, SourcePointer>;
  }) => Promise<Readonly<Record<string, string | null>>>;
}

/** Publishes one edit of the Memory of a person: their own, or one that they allowed in advance. */
async function commitUserMemoryEdit(dataRoot: string, input: UserMemoryEdit) {
  const { userId, requestId, baseRevision, summary, operation, semanticInput, context } = input;
  const ownerScope = { kind: 'user' as const, userId };
  const { publish } = userNotebookStorageOperations.ops;
  const { delegation } = input;
  const producer: ActorRef = context.actorRef;
  const authority: NotebookCommitMetadata['authority'] = delegation?.authority ?? {
    kind: 'direct',
    instructionReference: `${operation}:${requestId}`,
  };

  return withUserMemoryGate(dataRoot, userId, async () => {
    const target = userTarget(dataRoot, userId);
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      target,
      publish,
      {
        userId,
        caller: context.caller,
        requestId,
        actor: producer,
        commandName: operation,
        responseKind: 'knowledge_notebook_revision',
        authority,
        semanticInput,
      },
      { signal: context.signal }
    );
    const loaded = await loadExistingUserMemoryAsync(
      dataRoot,
      userId,
      context.caller,
      context.signal
    );
    if (!loaded) {
      throw new NotebookError(replay ? 'recovery_required' : 'conflict');
    }
    if (replay) {
      const revision = replay.value.notebookRevision;
      const pinnedNotebook = new KnowledgeNotebook({
        repositoryPath: userNotebookRepoPath(dataRoot, userId),
        selectedRevision: replay.value.head.notebookCommit,
      });
      await assertRevisionInHeadAncestryAsync(pinnedNotebook, revision);
      await verifyPublishedGitRevisionAsync(pinnedNotebook, revision, {
        requestId,
        inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
        producer,
        authority,
        baseRevision: replay.value.baseRevision,
        sourceReferences: replay.value.sourceReferences,
      });
      const before = await pinnedNotebook.readContentAsync(
        replay.value.baseRevision ?? baseRevision
      );
      const after = await pinnedNotebook.readContentAsync(revision);
      const changedPaths = diffNotebookContentPaths(before, after);
      if (!input.allowSuppressedTarget) {
        await assertPagesNotSuppressedAsync(
          dataRoot,
          userId,
          context.caller,
          changedPaths,
          context.signal
        );
      }
      return {
        baseRevision: replay.value.baseRevision ?? baseRevision,
        notebookRevision: revision,
        changedPageIds: changedPaths.map((path) => path.slice(0, -3)),
      };
    }
    const {
      seenFiles: baseFiles,
      headFiles,
      headRevision,
    } = await resolveEditBaseAsync(loaded.notebook, baseRevision, loaded.notebookRevision);
    const rawSources = await loaded.notebook.readSourcePointersAsync(headRevision);
    const pointers = await decodeUserSourcePointers({
      userId,
      knowledgeBaseId: loaded.knowledgeBaseId,
      scopeSchemaText: loaded.scopeSchemaText,
      rawSources,
    });

    const rawChanges = await input.computeChanges({
      memoryRoot: loaded.memoryRoot,
      notebook: loaded.notebook,
      knowledgeBaseId: loaded.knowledgeBaseId,
      scopeSchemaText: loaded.scopeSchemaText,
      baseFiles,
      headFiles,
      pointers,
    });

    const changedPaths = Object.keys(rawChanges).sort();
    assertTouchedPathsUnchanged(baseFiles, headFiles, changedPaths);
    const activeSuppressions = indexActiveSuppressions(
      'user',
      await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
    );
    if (!input.allowSuppressedTarget) {
      if (changedPaths.some((path) => activeSuppressions.suppressedPaths.has(path))) {
        throw new MemoryPageUnavailableError();
      }
    }

    const normalizedChanges: Record<string, string | null> = Object.create(null);
    const candidateFiles: Record<string, string> = { ...headFiles };
    for (const [path, content] of Object.entries(rawChanges)) {
      if (content === null) {
        normalizedChanges[path] = null;
        delete candidateFiles[path];
        continue;
      }
      const normalized = attributedNotebookPageBytes(
        path,
        content,
        ownerScope,
        delegation ? 'delegated' : 'user-authored',
        input.operation === 'knowledge.notebook.restore'
          ? undefined
          : { actor: producer, previousContent: headFiles[path] ?? null }
      );
      if (isNavigationFile(path)) {
        if (activeSuppressions.blocksWrite(path, normalized)) {
          throw new MemoryPageUnavailableError();
        }
      } else if (!memoryPageFacts(path, normalized)) {
        throw new NotebookError('invalid_request');
      }
      if (pageBytesContainCredentialPattern(normalized)) {
        throw new NotebookError('review_required');
      }
      normalizedChanges[path] = normalized;
      candidateFiles[path] = normalized;
    }

    const changedPages = filesAt(candidateFiles, changedPaths);
    // A person may write anew what they once forgot. Automated agents may not.
    if (
      (delegation || producer.kind !== 'user') &&
      citesForgottenSourceFromSuppressions(activeSuppressions, changedPages, pointers)
    ) {
      throw new NotebookError('invalid_request', undefined, ['source_not_available']);
    }
    const validation = await validateMemoryCandidate({
      dataRoot,
      userId,
      caller: context.caller,
      loaded,
      baseFiles: headFiles,
      candidateFiles,
      pointers,
      suppressedPageIds: [...activeSuppressions.suppressedPageIds],
      signal: context.signal,
    });

    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    // Who decides the exact pages knows their Sources. For an edit made in advance, the record says them.
    const sourceReferences = delegation ? [...validation.sourceReferences] : [];
    const metadata: NotebookCommitMetadata = {
      summary,
      producer,
      authority,
      changeRequest: { requestId, inputDigest },
      sourceReferences,
      externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
        loaded.notebook,
        headRevision,
        { actorRef: producer, ingress: context.ingress },
        headRevision === baseRevision ? [] : [baseRevision]
      ),
    };
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision: headRevision,
      changes: normalizedChanges,
      metadata,
    });
    await loaded.notebook.verifyCandidateForPublishAsync({
      baseRevision: headRevision,
      candidateRevision,
    });
    await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);
    await input.beforeCommit?.();

    const resource = `knowledge-notebook:${candidateRevision}`;
    const admission: KnowledgeNotebookAdmission = {
      ownerScope,
      requestId,
      inputDigest,
      baseRevision: headRevision,
      candidateRevision,
      producer,
      authority,
      sourceReferences,
    };
    const audits = (['knowledge.notebook.admit', operation] as const).map((action) =>
      prepareAuditEvent({
        auditEventId: notebookAuditEventId({
          ownerScope,
          action,
          resource,
          actor: producer,
          requestId,
        }),
        workspaceId: null,
        requestId,
        actor: producer,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        category: 'knowledge',
        action,
        resource,
        outcome: 'succeeded',
        notebookAdmission: admission,
        summary: `${operation} committed.`,
      })
    );

    if (delegation) await context.recheckAdmission?.();
    delegation?.assertCurrent();
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      publish,
      {
        userId,
        caller: context.caller,
        requestId,
        actor: producer,
        commandName: operation,
        responseKind: 'knowledge_notebook_revision',
        responseId: candidateRevision,
        committedRevision: candidateRevision,
        authority,
        expectedHead: { knowledgeBaseId: loaded.knowledgeBaseId, notebookCommit: headRevision },
        nextHead: { knowledgeBaseId: loaded.knowledgeBaseId, notebookCommit: candidateRevision },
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

    const committedChangedPaths = diffNotebookContentPaths(headFiles, candidateFiles);
    return {
      baseRevision: committed.value.baseRevision ?? headRevision,
      notebookRevision: committed.value.notebookRevision,
      changedPageIds: committedChangedPaths.map((path) => path.slice(0, -3)),
    };
  });
}

/** Publishes an edit that the person makes, and answers with its record. */
async function publishUserMemoryEdit(dataRoot: string, input: UserMemoryEdit) {
  const { operation, requestId, userId } = input;
  const ownerScope = { kind: 'user' as const, userId };
  return MemoryPublicationSchema.parse({
    outcome: 'published',
    ownerScope,
    ...(await commitUserMemoryEdit(dataRoot, input)),
    receiptRef: { operation, requestId, ownerScope },
  });
}

/** An edit that one run of the Knowledge Manager made of the Memory that it started from. */
export interface MaintainedMemoryEdit {
  readonly userId: string;
  /** The same for each attempt of one run, so that the run changes the Memory at most once. */
  readonly requestId: string;
  readonly proposalId?: string | undefined;
  readonly baseRevision: string;
  readonly summary: string;
  readonly changes: Readonly<Record<string, string | null>>;
  /** The Knowledge Manager as the actor, on the authority of the person who is responsible. */
  readonly context: AdmittedOperationContext;
}

/** Publishes an edit of the Knowledge Manager on the authority that the person gave in advance. */
export async function publishMaintainedMemory(
  dataRoot: string,
  { changes, ...edit }: MaintainedMemoryEdit,
  delegation: NotebookDelegation
): Promise<{ readonly notebookRevision: string }> {
  const { settingReference, settingDigest } = delegation.authority;
  const { baseRevision, summary } = edit;
  return commitUserMemoryEdit(dataRoot, {
    ...edit,
    operation: 'knowledge.notebook.maintain',
    semanticInput: { baseRevision, summary, changes, setting: { settingReference, settingDigest } },
    delegation,
    computeChanges: async () => changes,
  });
}

/** Keeps an edit of the Knowledge Manager as a Proposal, which the person decides exactly as it is. */
export async function proposeMaintainedMemory(
  dataRoot: string,
  { changes, context, ...edit }: MaintainedMemoryEdit
): Promise<{
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly candidateRevision: string;
}> {
  const { caller, actorRef: producer, signal } = context;
  const sourceReferences = Object.entries(changes).flatMap(([path, content]) => {
    if (content === null) return [];
    const parsed = parseOkfDocument({ path, content });
    return parsed.ok ? (extractOkfSourceReferences(parsed.document) ?? []) : [];
  });
  const { proposalId, versionNumber, candidateRevision } = await draftUserMemoryProposalAsync({
    ...edit,
    recheckAdmission: context.recheckAdmission,
    dataRoot,
    caller,
    producer,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    signal,
    changes,
    sourceReferences: [...new Set(sourceReferences)].sort(compareCodeUnits),
  });
  return { proposalId, versionNumber, candidateRevision };
}

/**
 * Reads one Proposal of the person for every use of it: to show, to revise and to decide. Only a
 * rejection may reach a Proposal that comes from something forgotten.
 */
async function readStoredUserProposalAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  proposalId: string,
  signal?: AbortSignal,
  options?: { readonly toReject?: boolean | undefined }
) {
  if (!/^kp_[a-f0-9]{64}$/.test(proposalId)) {
    throw new NotebookError('invalid_request');
  }
  const dbExists = await pathExists(userDbPath(dataRoot, userId), signal);
  if (!dbExists) {
    throw new OperationError('not_found', 'Memory Proposal not found.', 404);
  }
  const snapshot = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, userId),
    userNotebookStorageOperations.ops.read,
    { userId, caller, proposalId },
    { signal }
  );
  if (!snapshot.proposal) {
    throw new OperationError('not_found', 'Memory Proposal not found.', 404);
  }
  if (!snapshot.head) {
    throw new NotebookError('recovery_required');
  }
  const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
  if (!loaded || loaded.notebookRevision !== snapshot.head.notebookCommit) {
    throw new NotebookError('recovery_required');
  }
  const verified = await verifyProposalVersionInGitAsync({
    loaded,
    proposalState: snapshot.proposal,
    headCommit: snapshot.head.notebookCommit,
  });
  const selected = {
    loaded,
    head: snapshot.head,
    suppressions: snapshot.suppressions,
    proposalState: snapshot.proposal,
    verified,
    status: snapshot.proposal.status,
    paths: verified.paths,
    changes: verified.changes,
    baseFiles: verified.baseFiles,
    candidateFiles: verified.candidateFiles,
  };
  if (!options?.toReject) {
    await assertProposalNotForgottenAsync(dataRoot, selected, userId, caller, signal);
  }
  return selected;
}

/**
 * Refuses a Proposal that comes from something that the person forgot: it changes that page, its
 * pages cite that Source, or it was drafted when the forgotten page was there to be read. Such a
 * Proposal can no longer be shown, revised or accepted. The person can still reject it, and it
 * stays hidden then: only what they accepted became a page of its own.
 */
async function assertProposalNotForgottenAsync(
  dataRoot: string,
  selected: {
    readonly loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>;
    readonly verified: VerifiedUserProposalVersion;
    readonly status: string;
  },
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<void> {
  const { loaded, verified, status } = selected;
  const { baseFiles, candidateFiles, paths } = verified;
  const { knowledgeBaseId, notebook, scopeSchemaText } = loaded;
  const pagesThatCount = status === 'accepted' ? paths : [...paths, ...Object.keys(baseFiles)];
  await assertPagesNotSuppressedAsync(dataRoot, userId, caller, pagesThatCount, signal);
  const rawSources = await notebook.readSourcePointersAsync(verified.version.proposedRevision);
  const pointers = await decodeUserSourcePointers({
    userId,
    knowledgeBaseId,
    scopeSchemaText,
    rawSources,
  });
  const pages = filesAt(candidateFiles, paths);
  if (await citesForgottenSource(dataRoot, userId, caller, pages, pointers, signal))
    throw new MemoryPageUnavailableError();
}

/** Reads an open User Memory Proposal for revision onto the current head. */
export async function readUserProposalForRevisionAsync(
  dataRoot: string,
  userId: string,
  proposalId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<RevisingProposalContext> {
  const selected = await readStoredUserProposalAsync(dataRoot, userId, caller, proposalId, signal);
  if (
    selected.proposalState.status === 'accepted' ||
    selected.proposalState.status === 'rejected' ||
    selected.proposalState.status === 'reversed'
  ) {
    throw new OperationError(
      'conflict',
      'Cannot revise a Memory Proposal that is already decided.',
      409
    );
  }
  const { verified } = selected;
  const suppressions = indexActiveSuppressions('user', selected.suppressions);
  const [visibleBefore, visibleAfter] = await Promise.all([
    filterVisibleProposalRevisionFilesAsync({
      revision: verified.version.baseRevision,
      files: selected.baseFiles,
      suppressions,
    }),
    filterVisibleProposalRevisionFilesAsync({
      revision: verified.version.proposedRevision,
      files: selected.candidateFiles,
      suppressions,
    }),
  ]);
  return {
    proposalId: verified.version.proposalId,
    versionNumber: verified.version.versionNumber,
    baseRevision: verified.version.baseRevision,
    candidateRevision: verified.version.proposedRevision,
    summary: verified.metadata.summary,
    externallyInfluenced: contextIsExternallyInfluenced(verified.metadata),
    changedPaths: [...selected.paths],
    changes: selected.paths.map((path) => ({
      path,
      previousBase: visibleBefore[path] ?? null,
      proposed: visibleAfter[path] ?? null,
    })),
  };
}

/** Lists open User Memory Proposals whose touched pages moved since their latest version's base. */
export async function listStaleOpenUserProposalsAsync(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  signal?: AbortSignal
): Promise<readonly { readonly proposalId: string; readonly versionNumber: number }[]> {
  if (!(await pathExists(userDbPath(dataRoot, userId), signal))) return [];
  const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
  if (!loaded) return [];
  const snap = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, userId),
    userNotebookStorageOperations.ops.read,
    { userId, caller, includeProposals: true },
    { signal }
  );
  const suppressions = indexActiveSuppressions('user', snap.suppressions);
  return filterStaleOpenProposalsAsync(
    loaded.notebook,
    loaded.notebookRevision,
    snap.proposals,
    suppressions
  );
}

/** Creates the deterministic User Memory operations on the shared off-Main storage path. */
export function createUserMemoryOperationImplementations(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
}): CoreMemoryHandlers {
  const { dataRoot, runtimeConfig } = dependencies;

  /** Reads and validates historical Memory pages off-Main through the shared file-worker page reader. */
  async function readMemoryHistoryPagesOffMain(
    loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>,
    userId: string,
    caller: StorageCaller,
    revision: string,
    paths: readonly string[],
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>> {
    const activeSuppressions = indexActiveSuppressions(
      'user',
      await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)
    );
    if (paths.some((path) => activeSuppressions.suppressedPaths.has(path))) {
      throw new MemoryPageUnavailableError();
    }
    const schema = await fileWorkerParseScopeSchema(loaded.scopeSchemaText, signal);
    if (!schema.ok) throw new NotebookError('recovery_required');
    if (paths.length === 0) return {};
    const ownerScope = { kind: 'user' as const, userId };
    const stored = await fileWorkerReadNotebookPages(
      {
        repoPath: userNotebookRepoPath(dataRoot, userId),
        revision,
        ownerKind: 'user',
        ownerScope,
        scopeSchemaText: loaded.scopeSchemaText,
        paths,
      },
      signal
    );
    if (stored.filesValid === false) throw new NotebookError('recovery_required');
    const files: Record<string, string> = Object.create(null);
    const parsedPages: { readonly path: string; readonly document: OkfDocument | null }[] = [];
    for (const page of stored.pages) {
      const path = `${page.id}.md`;
      if (!page.document) throw new NotebookError('recovery_required');
      if (page.document.reserved) {
        if (activeSuppressions.blocksWrite(path, page.content)) {
          throw new MemoryPageUnavailableError();
        }
        const sources = extractOkfSourceReferences(page.document);
        if (
          sources?.length ||
          (sources === null && Object.hasOwn(page.document.frontmatter, 'sources'))
        ) {
          throw new MemoryPageUnavailableError();
        }
      } else {
        if (
          activeSuppressions.hidesPage(
            page.id,
            page.content,
            page.sourceReferences,
            page.contentDigest
          )
        ) {
          throw new MemoryPageUnavailableError();
        }
        if (!memoryPageFactsFromParsed(path, page.content, page.document)) {
          throw new MemoryPageUnavailableError();
        }
        if (page.conformance !== 'scope-schema-valid' || page.validationErrors.length > 0) {
          throw new NotebookError('recovery_required');
        }
      }
      files[path] = page.content;
      parsedPages.push({ path, document: page.document });
    }
    const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
    const pointers = await decodeUserSourcePointers({
      userId,
      knowledgeBaseId: loaded.knowledgeBaseId,
      scopeSchemaText: loaded.scopeSchemaText,
      rawSources,
    });
    try {
      admitParsedMemoryPageSources(parsedPages, digestsOf(pointers));
    } catch (error) {
      if (error instanceof NotebookError && error.code === 'invalid_request') {
        throw new MemoryPageUnavailableError({ cause: error });
      }
      throw error;
    }
    await assertPagesNotSuppressedAsync(dataRoot, userId, caller, paths, signal);
    return files;
  }

  async function computeHistoryDiffAsync(
    loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>,
    userId: string,
    caller: StorageCaller,
    input: {
      readonly baseRevision: string;
      readonly fromRevision: string;
      readonly pageIds?: readonly string[] | undefined;
    },
    signal?: AbortSignal
  ): Promise<{ path: string; before: string | null; after: string | null }[]> {
    await loaded.notebook.assertPublishedAncestryAsync(input.baseRevision);
    await loaded.notebook.assertPublishedAncestryAsync(input.fromRevision);
    const baseEntries = (await loaded.notebook.inspectRevisionAsync(input.baseRevision)).entries;
    const targetEntries = (await loaded.notebook.inspectRevisionAsync(input.fromRevision)).entries;
    const paths =
      input.pageIds?.map((id) => pathForPageId(id)) ??
      [...new Set([...Object.keys(baseEntries), ...Object.keys(targetEntries)])]
        .filter((path) => baseEntries[path] !== targetEntries[path])
        .sort();
    if (paths.length > 256) throw new NotebookError('invalid_request');
    if (
      paths.some((path) => !Object.hasOwn(baseEntries, path) && !Object.hasOwn(targetEntries, path))
    ) {
      throw new MemoryPageUnavailableError();
    }
    const before = await readMemoryHistoryPagesOffMain(
      loaded,
      userId,
      caller,
      input.baseRevision,
      paths.filter((path) => Object.hasOwn(baseEntries, path)),
      signal
    );
    const after = await readMemoryHistoryPagesOffMain(
      loaded,
      userId,
      caller,
      input.fromRevision,
      paths.filter((path) => Object.hasOwn(targetEntries, path)),
      signal
    );
    return paths
      .filter((path) => before[path] !== after[path])
      .map((path) => ({
        path,
        before: before[path] ?? null,
        after: after[path] ?? null,
      }));
  }

  return {
    'memory.list': async (_input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const loaded = await ensureInitializedUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          'memory-query:first-use',
          context.signal
        );
        const files = await loaded.notebook.readContentAsync(loaded.notebookRevision);
        const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
        const pointers = await decodeUserSourcePointers({
          userId,
          knowledgeBaseId: loaded.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          rawSources,
        });
        const suppressed = new Set(
          (await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)).map(
            ({ pageId }) => pageId
          )
        );
        const pages = Object.entries(files)
          .sort(([a], [b]) => compareCodeUnits(a, b))
          .flatMap(([path, content]) => {
            if (suppressed.has(path.slice(0, -3))) return [];
            const facts = memoryPageFacts(path, content);
            if (!facts) return [];
            try {
              admitUserPageSources({ [path]: content }, pointers);
            } catch (error) {
              if (error instanceof NotebookError && error.code === 'invalid_request') return [];
              throw error;
            }
            return [facts];
          });
        return MEMORY_OPERATION_DEFINITIONS['memory.list'].outputSchema.parse({
          notebookRevision: loaded.notebookRevision,
          pages,
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.read': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const path = pathForPageId(input.pageId);
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded) {
          return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({ page: null });
        }
        if (
          (
            await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
          ).some((row) => row.pageId === input.pageId)
        ) {
          return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({ page: null });
        }
        const files = await loaded.notebook.readContentAsync(loaded.notebookRevision);
        const content = files[path];
        if (content === undefined) {
          return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({ page: null });
        }
        const facts = memoryPageFacts(path, content);
        if (!facts) {
          return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({ page: null });
        }
        const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
        const pointers = await decodeUserSourcePointers({
          userId,
          knowledgeBaseId: loaded.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          rawSources,
        });
        try {
          admitUserPageSources({ [path]: content }, pointers);
        } catch (error) {
          if (error instanceof NotebookError && error.code === 'invalid_request') {
            return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({ page: null });
          }
          throw error;
        }
        return MEMORY_OPERATION_DEFINITIONS['memory.read'].outputSchema.parse({
          page: { ...facts, notebookRevision: loaded.notebookRevision, content },
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.create': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const path = pathForPageId(input.pageId);
        // Validate OKF document & profile BEFORE touching storage or Git so bad frontmatter answers 400.
        const producer: ActorRef = context.actorRef;
        const validated = attributedNotebookPageBytes(
          path,
          input.content,
          ownerScope,
          'user-authored',
          { actor: producer, previousContent: null }
        );
        if (!memoryPageFacts(path, validated)) {
          throw new NotebookError('invalid_request');
        }
        if (pageBytesContainCredentialPattern(validated)) {
          throw new NotebookError('review_required');
        }
        if (isProtectedMemoryPage(runtimeConfig, userId, input.pageId)) {
          throw new NotebookError('review_required');
        }

        const semanticInput: Record<string, unknown> = {
          baseRevision: input.baseRevision,
          pageId: input.pageId,
          contentDigest: sha256Digest(input.content),
          summary: input.summary,
        };

        if (input.baseRevision !== null) {
          return await publishUserMemoryEdit(dataRoot, {
            userId,
            requestId: input.requestId,
            baseRevision: input.baseRevision,
            summary: input.summary,
            operation: 'knowledge.notebook.create',
            semanticInput,
            context,
            computeChanges: async ({ baseFiles }) => {
              if (baseFiles[path] !== undefined) {
                throw new NotebookError('conflict');
              }
              return { [path]: input.content };
            },
          });
        }

        // Explicit first save into a fresh User Memory scope (`baseRevision === null`).
        return await withUserMemoryGate(dataRoot, userId, async () => {
          const memoryRoot = userMemoryRoot(dataRoot, userId);
          const dirExists = await pathExists(memoryRoot, context.signal);
          await assertFreshPreDbStateAsync(dataRoot, userId, true, context.signal);
          const target = userTarget(dataRoot, userId);
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.notebook.create:${input.requestId}`,
          };
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            target,
            userNotebookStorageOperations.ops.publish,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              commandName: 'knowledge.notebook.create',
              responseKind: 'knowledge_notebook_revision',
              authority,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const revision = replay.value.notebookRevision;
            await assertPagesNotSuppressedAsync(
              dataRoot,
              userId,
              context.caller,
              [path],
              context.signal
            );
            const repoPath = userNotebookRepoPath(dataRoot, userId);
            const notebook = new KnowledgeNotebook({
              repositoryPath: repoPath,
              selectedRevision: replay.value.head.notebookCommit,
            });
            await assertRevisionInHeadAncestryAsync(notebook, revision);
            await verifyPublishedGitRevisionAsync(notebook, revision, {
              requestId: input.requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer,
              authority,
              baseRevision: null,
              sourceReferences: replay.value.sourceReferences,
            });
            const selected = await notebook.readRevisionAsync(revision);
            const storedText = selected.files[path];
            const storedParsed = storedText
              ? parseOkfDocument({ path, content: storedText })
              : null;
            const storedAt = storedParsed?.ok
              ? extractOkfGenerated(storedParsed.document)?.at
              : undefined;
            if (
              !storedText ||
              !storedAt ||
              storedText !==
                attributedNotebookPageBytes(path, input.content, ownerScope, 'user-authored', {
                  actor: producer,
                  at: storedAt,
                  previousContent: null,
                })
            ) {
              throw new NotebookError('recovery_required');
            }
            return MemoryPublicationSchema.parse({
              outcome: 'published',
              ownerScope,
              baseRevision: null,
              notebookRevision: revision,
              changedPageIds: [input.pageId],
              receiptRef: {
                operation: 'knowledge.notebook.create',
                requestId: input.requestId,
                ownerScope,
              },
            });
          }
          const evidence = await readUserEvidenceOffMain(dataRoot, userId, context.caller, {
            signal: context.signal,
          });
          if (evidence.head || evidence.hasPriorAdmissionAudit)
            throw new NotebookError(dirExists && evidence.head ? 'conflict' : 'recovery_required');
          const repoPath = userNotebookRepoPath(dataRoot, userId);
          const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
          if (!(await notebook.isUnfinishedStart())) throw new NotebookError('recovery_required');

          await readUserKnowledgeMountsOffMain({
            dataRoot,
            userId,
            existingKnowledgeBaseId: null,
            signal: context.signal,
          });
          // A fresh User scope has no registered Sources yet; refuse dangling sources before init.
          const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
          const knowledgeBaseId = allocateEntityId('kb');
          const normalized = attributedNotebookPageBytes(
            path,
            input.content,
            ownerScope,
            'user-authored',
            { actor: producer, previousContent: null }
          );
          await validateMemoryCandidate({
            dataRoot,
            userId,
            caller: context.caller,
            loaded: { knowledgeBaseId, scopeSchemaText },
            baseFiles: { 'index.md': DEFAULT_NOTEBOOK_INDEX },
            candidateFiles: { 'index.md': DEFAULT_NOTEBOOK_INDEX, [path]: normalized },
            pointers: new Map(),
            signal: context.signal,
          });

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const metadata: NotebookCommitMetadata = {
            summary: input.summary,
            producer,
            authority,
            changeRequest: {
              requestId: input.requestId,
              inputDigest,
            },
            sourceReferences: [],
            externallyInfluenced: false,
          };
          const revision = await notebook.prepareInitialRevision(
            { files: { [path]: normalized }, scopeSchemaText, metadata },
            'async'
          );
          await fileWorkerSyncTree(repoPath, context.signal);

          const resource = `knowledge-notebook:${revision}`;
          const admission: KnowledgeNotebookAdmission = {
            ownerScope,
            requestId: input.requestId,
            inputDigest,
            baseRevision: null,
            candidateRevision: revision,
            producer,
            authority,
            sourceReferences: [],
          };
          const audits = (['knowledge.notebook.admit', 'knowledge.notebook.create'] as const).map(
            (action) =>
              prepareAuditEvent({
                auditEventId: notebookAuditEventId({
                  ownerScope,
                  action,
                  resource,
                  actor: producer,
                  requestId: input.requestId,
                }),
                workspaceId: null,
                requestId: input.requestId,
                actor: producer,
                ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
                category: 'knowledge',
                action,
                resource,
                outcome: 'succeeded',
                notebookAdmission: admission,
                summary: 'User Memory page created.',
              })
          );
          const committed = await getCoreStorageClient(dataRoot).write(
            target,
            userNotebookStorageOperations.ops.publish,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              commandName: 'knowledge.notebook.create',
              responseKind: 'knowledge_notebook_revision',
              responseId: revision,
              committedRevision: revision,
              authority,
              expectedHead: null,
              nextHead: { knowledgeBaseId, notebookCommit: revision },
              semanticInput,
              audits,
            },
            { signal: context.signal }
          );
          if (!committed.replayed) {
            await new KnowledgeNotebook({
              repositoryPath: repoPath,
              selectedRevision: committed.value.head.notebookCommit,
            })
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }

          return MemoryPublicationSchema.parse({
            outcome: 'published',
            ownerScope,
            baseRevision: null,
            notebookRevision: committed.value.notebookRevision,
            changedPageIds: [input.pageId],
            receiptRef: {
              operation: 'knowledge.notebook.create',
              requestId: input.requestId,
              ownerScope,
            },
          });
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.update': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const path = pathForPageId(input.pageId);
        const validated = attributedNotebookPageBytes(
          path,
          input.content,
          ownerScope,
          'user-authored',
          { actor: { kind: 'user', id: userId } }
        );
        if (!memoryPageFacts(path, validated)) {
          throw new NotebookError('invalid_request');
        }
        if (pageBytesContainCredentialPattern(validated)) {
          throw new NotebookError('review_required');
        }
        if (isProtectedMemoryPage(runtimeConfig, userId, input.pageId)) {
          throw new NotebookError('review_required');
        }
        return await publishUserMemoryEdit(dataRoot, {
          userId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.update',
          semanticInput: {
            baseRevision: input.baseRevision,
            pageId: input.pageId,
            contentDigest: sha256Digest(input.content),
            summary: input.summary,
          },
          context,
          computeChanges: async ({ baseFiles }) => {
            if (baseFiles[path] === undefined) {
              throw new NotebookError('conflict');
            }
            return { [path]: input.content };
          },
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.source.register': async (input, context: SourceRegistrationContext) => {
      const { busyTell } = context;
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const rawBytes = Buffer.from(input.content, 'utf8');
        if (rawBytes.byteLength > STORAGE_LIMITS.contentBytes) {
          throw new NotebookError('invalid_request');
        }
        const contentDigest = sha256Digest(rawBytes);
        const sourceId = deriveKnowledgeSourceId(`user:${userId}`, input.requestId);
        const semanticInput: Record<string, unknown> = {
          ...(busyTell && { busyTell }),
          kind: input.kind,
          title: input.title,
          contentDigest,
        };

        const capture = async (gateAdmission: UserMemoryWriteAdmission) => {
          const memoryRoot = userMemoryRoot(dataRoot, userId);
          const dirExists = await pathExists(memoryRoot, context.signal);
          await assertFreshPreDbStateAsync(dataRoot, userId, true, context.signal);
          const target = userTarget(dataRoot, userId);
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.source.register:${input.requestId}`,
          };
          const producer = { kind: 'user' as const, id: userId };
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            target,
            userNotebookStorageOperations.ops.publish,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              commandName: 'knowledge.source.register',
              responseKind: 'knowledge_source',
              responseId: sourceId,
              sourceId,
              authority,
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const loaded = await loadExistingUserMemoryAsync(
              dataRoot,
              userId,
              context.caller,
              context.signal
            );
            if (!loaded) {
              throw new NotebookError('recovery_required');
            }
            const pinnedNotebook = new KnowledgeNotebook({
              repositoryPath: userNotebookRepoPath(dataRoot, userId),
              selectedRevision: replay.value.head.notebookCommit,
            });
            await assertRevisionInHeadAncestryAsync(pinnedNotebook, replay.value.notebookRevision);
            await verifyPublishedGitRevisionAsync(pinnedNotebook, replay.value.notebookRevision, {
              requestId: input.requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer,
              authority,
              baseRevision: replay.value.baseRevision,
              sourceReferences: replay.value.sourceReferences,
            });
            const replayedSourceId = replay.value.sourceId ?? sourceId;
            const rawSources = await pinnedNotebook.readSourcePointersAsync(
              replay.value.notebookRevision
            );
            const existingRaw = rawSources[replayedSourceId];
            if (!existingRaw) throw new NotebookError('recovery_required');
            const pointer = decodeSourcePointer({
              ownerScope,
              knowledgeBaseId: loaded.knowledgeBaseId,
              scopeSchemaText: loaded.scopeSchemaText,
              parsedSchema: await fileWorkerParseScopeSchema(loaded.scopeSchemaText),
              id: replayedSourceId,
              content: existingRaw,
            });
            return MEMORY_OPERATION_DEFINITIONS['memory.source.register'].outputSchema.parse({
              source: { ...pointer.source, ownerScope, kind: 'document' },
            });
          }

          // Initialize User Memory if this is the user's very first Knowledge write (passing gateAdmission avoids re-entrant deadlock: A1).
          const loaded = dirExists
            ? await loadExistingUserMemoryAsync(dataRoot, userId, context.caller, context.signal)
            : await ensureInitializedUserMemoryAsync(
                dataRoot,
                userId,
                context.caller,
                `memory.source.register:${input.requestId}`,
                context.signal,
                gateAdmission
              );
          if (!loaded) throw new NotebookError('recovery_required');

          const existingSources = await loaded.notebook.readSourcePointersAsync(
            loaded.notebookRevision
          );
          if (Object.hasOwn(existingSources, sourceId)) {
            throw new NotebookError('conflict');
          }

          const now = new Date().toISOString();
          const sourceRelPath = `sources/${sourceId}/original`;
          const rawDestination = join(loaded.memoryRoot, 'raw', sourceRelPath);
          await fileWorkerWriteAtomic(rawDestination, rawBytes, { signal: context.signal });

          const contentRef = KnowledgeContentReferenceSchema.parse({
            knowledgeBaseId: loaded.knowledgeBaseId,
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
            kind: 'document' as const,
            title: input.title,
            uri: null,
            contentDigest,
            originatingThreadId: null,
            originatingTurnId: null,
            originatingFileId: null,
            capturedAt: now,
            createdAt: now,
            updatedAt: now,
          };
          const pointerContent = serializeSourcePointer({
            ...(busyTell && { summary: JSON.stringify(busyTell.references) }),
            ownerScope,
            knowledgeBaseId: loaded.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            source: sourceMetadata,
            fields: {
              contentRef,
              byteLength: rawBytes.byteLength,
              mediaType: 'text/plain',
              sourceKind: 'document',
              uri: null,
              capturedAt: now,
              captureChannel: busyTell?.command ?? 'knowledge.source.register',
              originatingThreadId: null,
              originatingTurnId: null,
              originatingFileId: null,
            },
          });

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const metadata: NotebookCommitMetadata = {
            summary: `Register User Memory Source ${sourceId}`,
            producer,
            authority,
            changeRequest: {
              requestId: input.requestId,
              inputDigest,
            },
            sourceReferences: [],
            externallyInfluenced:
              context.toldFromInfluencedTurn ||
              (await resolveInheritedNotebookInfluenceAsync(
                loaded.notebook,
                loaded.notebookRevision,
                { actorRef: producer, ingress: context.ingress }
              )),
          };
          const candidateRevision = await loaded.notebook.prepareSourcePointersAsync({
            baseRevision: loaded.notebookRevision,
            changes: { [sourceId]: pointerContent },
            metadata,
          });
          await loaded.notebook.verifyCandidateForPublishAsync({
            baseRevision: loaded.notebookRevision,
            candidateRevision,
          });
          await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);

          const resource = `knowledge-source:${sourceId}`;
          const admission: KnowledgeNotebookAdmission = {
            ownerScope,
            requestId: input.requestId,
            inputDigest,
            baseRevision: loaded.notebookRevision,
            candidateRevision,
            producer,
            authority,
            sourceReferences: [],
          };
          const audits = (['knowledge.notebook.admit', 'knowledge.source.register'] as const).map(
            (action) =>
              prepareAuditEvent({
                auditEventId: notebookAuditEventId({
                  ownerScope,
                  action,
                  resource,
                  actor: producer,
                  requestId: input.requestId,
                }),
                workspaceId: null,
                requestId: input.requestId,
                actor: producer,
                ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
                ...(context.authentication ? { authentication: context.authentication } : {}),
                category: 'knowledge',
                action,
                resource,
                outcome: 'succeeded',
                notebookAdmission: admission,
                summary: 'User Memory Source registered.',
              })
          );
          const committed = await getCoreStorageClient(dataRoot).write(
            target,
            userNotebookStorageOperations.ops.publish,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              commandName: 'knowledge.source.register',
              responseKind: 'knowledge_source',
              responseId: sourceId,
              sourceId,
              committedRevision: candidateRevision,
              authority,
              expectedHead: {
                knowledgeBaseId: loaded.knowledgeBaseId,
                notebookCommit: loaded.notebookRevision,
              },
              nextHead: {
                knowledgeBaseId: loaded.knowledgeBaseId,
                notebookCommit: candidateRevision,
              },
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

          return MEMORY_OPERATION_DEFINITIONS['memory.source.register'].outputSchema.parse({
            source: { ...sourceMetadata, ownerScope, kind: 'document' },
          });
        };
        return await (busyTell
          ? capture({ userId })
          : withUserMemoryGate(dataRoot, userId, capture));
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.source.list': async (_input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded) {
          return MEMORY_OPERATION_DEFINITIONS['memory.source.list'].outputSchema.parse({
            items: [],
          });
        }
        const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
        const pointers = await decodeUserSourcePointers({
          userId,
          knowledgeBaseId: loaded.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          rawSources,
        });
        const hidden =
          context.delivery === 'model'
            ? new Set(
                (
                  await readMemorySuppressionsAsync(
                    dataRoot,
                    userId,
                    context.caller,
                    context.signal
                  )
                ).flatMap(({ sourceReferences }) => sourceReferences)
              )
            : new Set<string>();
        const items = [...pointers.values()]
          .filter(
            ({ source }) =>
              source.kind === 'document' &&
              !hidden.has(`source:${source.id}@${source.contentDigest}`)
          )
          .sort((a, b) => compareCodeUnits(a.source.id, b.source.id))
          .map(({ source }) => ({ ...source, ownerScope, kind: 'document' as const }));
        return MEMORY_OPERATION_DEFINITIONS['memory.source.list'].outputSchema.parse({ items });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.source.read': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded) {
          return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
            source: null,
          });
        }
        const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
        const rawPointer = rawSources[input.sourceId];
        if (!rawPointer) {
          return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
            source: null,
          });
        }
        const pointer = decodeSourcePointer({
          ownerScope,
          knowledgeBaseId: loaded.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          parsedSchema: await fileWorkerParseScopeSchema(loaded.scopeSchemaText),
          id: input.sourceId,
          content: rawPointer,
        });
        if (pointer.source.kind !== 'document') {
          return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
            source: null,
          });
        }
        if (context.delivery === 'model') {
          const hidden = new Set(
            (
              await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
            ).flatMap(({ sourceReferences }) => sourceReferences)
          );
          if (hidden.has(`source:${pointer.source.id}@${pointer.source.contentDigest}`)) {
            return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
              source: null,
            });
          }
        }
        const content = await readManagedUserSourceBytesAsync(
          dataRoot,
          userId,
          pointer,
          context.signal
        );
        return MEMORY_OPERATION_DEFINITIONS['memory.source.read'].outputSchema.parse({
          source: { ...pointer.source, ownerScope, kind: 'document', content },
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.notebook.history': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded) {
          throw new NotebookError('recovery_required');
        }
        const selected = await loaded.notebook.historyAsync({
          ...(input.revision === undefined ? {} : { revision: input.revision }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        });
        const revisions = [];
        for (const entry of selected.revisions) {
          const identity = { revision: entry.revision, parentRevision: entry.parentRevision };
          try {
            const changedPaths = entry.parentRevision
              ? (
                  await computeHistoryDiffAsync(
                    loaded,
                    userId,
                    context.caller,
                    {
                      baseRevision: entry.parentRevision,
                      fromRevision: entry.revision,
                    },
                    context.signal
                  )
                ).map(({ path }) => path)
              : Object.keys(
                  await readMemoryHistoryPagesOffMain(
                    loaded,
                    userId,
                    context.caller,
                    entry.revision,
                    Object.keys(
                      (await loaded.notebook.inspectRevisionAsync(entry.revision)).entries
                    ),
                    context.signal
                  )
                ).sort();
            revisions.push({
              ...identity,
              availability: 'available' as const,
              summary: entry.metadata.summary,
              producer: entry.metadata.producer,
              changedPaths,
            });
          } catch (error) {
            if (!(error instanceof MemoryPageUnavailableError)) throw error;
            revisions.push({ ...identity, availability: 'unavailable' as const });
          }
        }
        return MEMORY_OPERATION_DEFINITIONS['memory.notebook.history'].outputSchema.parse({
          notebookRevision: loaded.notebookRevision,
          revisions,
          nextRevision: selected.nextRevision,
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.notebook.diff': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded) {
          throw new NotebookError('recovery_required');
        }
        const diff = await computeHistoryDiffAsync(
          loaded,
          userId,
          context.caller,
          input,
          context.signal
        );
        return MEMORY_OPERATION_DEFINITIONS['memory.notebook.diff'].outputSchema.parse({
          baseRevision: input.baseRevision,
          fromRevision: input.fromRevision,
          forRestore: input.forRestore === true,
          ...boundedNotebookDiff(diff, input.forRestore === true),
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.notebook.restore': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        decidingHumanActor(context);
        return await publishUserMemoryEdit(dataRoot, {
          userId,
          requestId: input.requestId,
          baseRevision: input.baseRevision,
          summary: input.summary,
          operation: 'knowledge.notebook.restore',
          semanticInput: {
            baseRevision: input.baseRevision,
            fromRevision: input.fromRevision,
            pageIds: input.pageIds ?? null,
            summary: input.summary,
          },
          context,
          computeChanges: async (loadedInner) => {
            if (input.pageIds?.length) {
              assertTouchedPathsUnchanged(
                loadedInner.baseFiles,
                loadedInner.headFiles,
                input.pageIds.map((id) => pathForPageId(id))
              );
            }
            const loaded = await loadExistingUserMemoryAsync(
              dataRoot,
              userId,
              context.caller,
              context.signal
            );
            if (!loaded || loaded.memoryRoot !== loadedInner.memoryRoot) {
              throw new NotebookError('recovery_required');
            }
            const diff = await computeHistoryDiffAsync(
              loaded,
              userId,
              context.caller,
              input,
              context.signal
            );
            const { changes } = boundedNotebookDiff(diff, true);
            if (changes.some(({ after }) => after === null)) {
              throw new NotebookError('invalid_request');
            }
            const patch: Record<string, string | null> = Object.create(null);
            for (const change of changes) {
              patch[change.path] = change.after;
            }
            return patch;
          },
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.proposal.read': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const selected = await readStoredUserProposalAsync(
          dataRoot,
          userId,
          context.caller,
          input.proposalId,
          context.signal
        );
        const suppressions = indexActiveSuppressions('user', selected.suppressions);
        const previousVersionRow =
          selected.verified.version.versionNumber > 1
            ? selected.proposalState.versions.find(
                (entry) => entry.versionNumber === selected.verified.version.versionNumber - 1
              )
            : undefined;
        const [visibleBefore, visibleAfter, previousBaseFiles] = await Promise.all([
          filterVisibleProposalRevisionFilesAsync({
            revision: selected.verified.version.baseRevision,
            files: selected.baseFiles,
            suppressions,
          }),
          filterVisibleProposalRevisionFilesAsync({
            revision: selected.verified.version.proposedRevision,
            files: selected.candidateFiles,
            suppressions,
          }),
          previousVersionRow
            ? selected.loaded.notebook
                .readContentAsync(previousVersionRow.baseRevision)
                .then((files) =>
                  filterVisibleProposalRevisionFilesAsync({
                    revision: previousVersionRow.baseRevision,
                    files,
                    suppressions,
                  })
                )
            : Promise.resolve(undefined),
        ]);
        return projectKnowledgeProposalPreview(
          {
            proposalId: selected.verified.version.proposalId,
            versionNumber: selected.verified.version.versionNumber,
            kind: selected.proposalState.kind,
            baseRevision: selected.verified.version.baseRevision,
            candidateRevision: selected.verified.version.proposedRevision,
            ...(previousVersionRow
              ? {
                  previousVersion: {
                    versionNumber: previousVersionRow.versionNumber,
                    baseRevision: previousVersionRow.baseRevision,
                    candidateRevision: previousVersionRow.proposedRevision,
                  },
                }
              : {}),
            paths: [...selected.paths],
          },
          visibleBefore,
          visibleAfter,
          { path: input.path, offset: input.offset },
          previousBaseFiles
        );
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.proposal.decide': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        if (!/^kp_[a-f0-9]{64}$/.test(input.proposalId)) {
          throw new NotebookError('invalid_request');
        }
        const actor = { kind: 'user' as const, id: userId };
        return await withUserMemoryGate(dataRoot, userId, async () => {
          const target = userTarget(dataRoot, userId);
          const existingSnap = (await pathExists(userDbPath(dataRoot, userId), context.signal))
            ? await getCoreStorageClient(dataRoot).read(
                target,
                userNotebookStorageOperations.ops.read,
                { userId, caller: context.caller, proposalId: input.proposalId },
                { signal: context.signal }
              )
            : null;
          const matchedVersion = existingSnap?.proposal?.versions.find(
            (entry) => entry.proposedRevision === input.candidateRevision
          );
          const inspectedVersion = matchedVersion ?? existingSnap?.proposal?.latestVersion;
          const versionNumber = inspectedVersion?.versionNumber ?? 1;
          const semanticInput = {
            proposalId: input.proposalId,
            versionNumber,
            candidateRevision: input.candidateRevision,
            decision: input.decision,
          };
          const baseCommand = {
            userId,
            caller: context.caller,
            requestId: input.requestId,
            actor,
            ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
            proposalId: input.proposalId,
            versionNumber,
            baseRevision: inspectedVersion?.baseRevision ?? input.candidateRevision,
            proposedRevision: input.candidateRevision,
            decision: input.decision,
            semanticInput,
          };

          const verifyOriginalBeforeConflictAsync = async (): Promise<void> => {
            const snapshot = await getCoreStorageClient(dataRoot).read(
              target,
              userNotebookStorageOperations.ops.read,
              { userId, caller: context.caller, proposalId: input.proposalId },
              { signal: context.signal }
            );
            if (
              !snapshot.proposal ||
              !snapshot.head ||
              !snapshot.proposal.decisions.some((entry) => entry.requestId === input.requestId)
            ) {
              throw new NotebookError('recovery_required');
            }
            const loaded = await loadExistingUserMemoryAsync(
              dataRoot,
              userId,
              context.caller,
              context.signal
            );
            if (!loaded || loaded.notebookRevision !== snapshot.head.notebookCommit) {
              throw new NotebookError('recovery_required');
            }
            await verifyProposalVersionInGitAsync({
              loaded,
              proposalState: snapshot.proposal,
              headCommit: snapshot.head.notebookCommit,
            });
          };

          const replay = await (async () => {
            try {
              return await getCoreStorageClient(dataRoot).findReplay(
                target,
                userNotebookStorageOperations.ops.decideProposal,
                baseCommand,
                { signal: context.signal }
              );
            } catch (error) {
              if (
                error instanceof IdempotencyKeyConflictError ||
                ((error instanceof ControlStoreWorkerError ||
                  error instanceof StorageOperationRefusalError) &&
                  error.code === 'idempotency_key_conflict')
              ) {
                await verifyOriginalBeforeConflictAsync();
              }
              throw error;
            }
          })();
          if (replay) {
            const loaded = await loadExistingUserMemoryAsync(
              dataRoot,
              userId,
              context.caller,
              context.signal
            );
            const headCommit = replay.value.head?.notebookCommit ?? loaded?.notebookRevision;
            if (!loaded || !headCommit) {
              throw new NotebookError('recovery_required');
            }
            const decidedVersion = replay.value.proposalState.versions.find(
              (entry) => entry.versionNumber === replay.value.decision.versionNumber
            );
            const verified = await verifyProposalVersionInGitAsync({
              loaded,
              proposalState: replay.value.proposalState,
              version: decidedVersion,
              headCommit,
            });
            return projectUserProposalDecisionResponse(userId, verified, replay.value.decision);
          }

          const selected = await readStoredUserProposalAsync(
            dataRoot,
            userId,
            context.caller,
            input.proposalId,
            context.signal,
            { toReject: input.decision === 'rejected' }
          );
          const { loaded, proposalState, verified } = selected;
          if (verified.version.proposedRevision !== input.candidateRevision) {
            throw new NotebookError('conflict');
          }
          if (
            proposalState.status === 'accepted' ||
            proposalState.status === 'rejected' ||
            proposalState.status === 'reversed'
          ) {
            throw new NotebookError('conflict');
          }
          if (input.requestId === verified.version.requestId) {
            throw new NotebookError('conflict');
          }
          let forgetSuppressPages:
            | readonly {
                readonly pageId: string;
                readonly lastRevision: string;
                readonly pageDigest: string;
                readonly sourceReferences: readonly string[];
              }[]
            | undefined;
          let expectedHeadRevision = verified.version.baseRevision;
          let publishedRevision = verified.version.proposedRevision;
          let decidedRevision: string | undefined;
          if (input.decision === 'accepted') {
            const headRevision = loaded.notebookRevision;
            expectedHeadRevision = headRevision;
            const headMoved = headRevision !== verified.version.baseRevision;
            const headFiles = headMoved
              ? await loaded.notebook.readContentAsync(headRevision)
              : selected.baseFiles;
            let targetFiles: Record<string, string>;
            let rebasedChanges: Record<string, string | null> = Object.create(null);
            if (headMoved) {
              const rebased = rebaseProposalChangesOntoHead({
                seenFiles: selected.baseFiles,
                headFiles,
                candidateFiles: selected.candidateFiles,
                changedPaths: selected.paths,
              });
              rebasedChanges = rebased.patch;
              targetFiles = rebased.files;
            } else {
              await loaded.notebook.verifyCandidateForPublishAsync({
                baseRevision: verified.version.baseRevision,
                candidateRevision: verified.version.proposedRevision,
              });
              targetFiles = { ...selected.candidateFiles };
            }
            const forgetRemovedIds =
              proposalState.kind === 'forget'
                ? selected.paths
                    .filter(
                      (path) =>
                        !isNavigationFile(path) &&
                        targetFiles[path] === undefined &&
                        headFiles[path] !== undefined
                    )
                    .map((path) => path.slice(0, -'.md'.length))
                : [];
            try {
              await validateUserProposalCandidateAsync({
                dataRoot,
                loaded,
                userId,
                caller: context.caller,
                baseRevision: headRevision,
                baseFiles: headFiles,
                candidateFiles: targetFiles,
                changedPaths: selected.paths,
                sourceReferences: verified.metadata.sourceReferences,
                extraSuppressedPageIds: forgetRemovedIds,
                signal: context.signal,
              });
            } catch (error) {
              if (headMoved && error instanceof NotebookError && error.code === 'invalid_request') {
                const detail = error.diagnostics?.length
                  ? ` (${error.diagnostics.join(', ')})`
                  : '';
                const failure = headCheckFailedError(
                  `Proposal cannot be published on the current notebook revision${detail}.`,
                  verified.changedPageIds
                );
                throw new OperationError(failure.code, failure.message, failure.status, {
                  ...(failure.details ? { details: failure.details } : {}),
                  cause: error,
                });
              }
              throw error;
            }
            if (proposalState.kind === 'forget') {
              const removedPaths = selected.paths.filter(
                (path) =>
                  !isNavigationFile(path) &&
                  targetFiles[path] === undefined &&
                  headFiles[path] !== undefined
              );
              if (removedPaths.length === 0) {
                throw new NotebookError('invalid_request');
              }
              const removedIds = new Set(removedPaths.map((path) => path.slice(0, -'.md'.length)));
              for (const [path, content] of Object.entries(targetFiles)) {
                if (
                  isNavigationFile(path) &&
                  navigationLinksSuppressedPage(path, content, removedIds)
                ) {
                  throw headCheckFailedError(
                    'Proposal cannot be published because navigation still links to a forgotten page.',
                    verified.changedPageIds
                  );
                }
              }
              forgetSuppressPages = removedPaths.map((path) => {
                const baseText = headFiles[path]!;
                const parsed = parseOkfDocument({ path, content: baseText });
                return {
                  pageId: path.slice(0, -'.md'.length),
                  lastRevision: headRevision,
                  pageDigest: sha256Digest(baseText),
                  sourceReferences: parsed.ok
                    ? (extractOkfSourceReferences(parsed.document) ?? [])
                    : [],
                };
              });
            }
            if (headMoved) {
              const headInspected = await loaded.notebook.inspectRevisionAsync(headRevision);
              const rebasedMetadata: NotebookCommitMetadata = {
                summary: verified.metadata.summary,
                producer: verified.metadata.producer,
                authority: verified.metadata.authority,
                changeRequest: verified.metadata.changeRequest,
                sourceReferences: [...verified.metadata.sourceReferences],
                decidedRevision: verified.version.proposedRevision,
                externallyInfluenced:
                  verified.metadata.externallyInfluenced !== false ||
                  headInspected.metadata.externallyInfluenced !== false,
              };
              publishedRevision = await loaded.notebook.prepareAsync({
                baseRevision: headRevision,
                changes: rebasedChanges,
                metadata: rebasedMetadata,
              });
              await loaded.notebook.verifyCandidateForPublishAsync({
                baseRevision: headRevision,
                candidateRevision: publishedRevision,
              });
              decidedRevision = verified.version.proposedRevision;
            }
            await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);
          }

          const committed = await (async () => {
            try {
              return await getCoreStorageClient(dataRoot).write(
                target,
                userNotebookStorageOperations.ops.decideProposal,
                {
                  ...baseCommand,
                  ...(input.decision === 'accepted'
                    ? {
                        expectedHeadRevision,
                        publishedRevision,
                        ...(decidedRevision === undefined ? {} : { decidedRevision }),
                        sourceReferences: [...verified.metadata.sourceReferences],
                        ...(forgetSuppressPages ? { suppressPages: forgetSuppressPages } : {}),
                      }
                    : {}),
                },
                { signal: context.signal }
              );
            } catch (error) {
              if (
                error instanceof IdempotencyKeyConflictError ||
                ((error instanceof ControlStoreWorkerError ||
                  error instanceof StorageOperationRefusalError) &&
                  error.code === 'idempotency_key_conflict')
              ) {
                await verifyOriginalBeforeConflictAsync();
              }
              throw error;
            }
          })();

          if (
            !committed.replayed &&
            committed.value.decision.decision === 'accepted' &&
            committed.value.head
          ) {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }

          return projectUserProposalDecisionResponse(userId, verified, committed.value.decision);
        });
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.forget': (input, context) => forgetUserMemoryPageDirectAsync(dataRoot, input, context),
  };
}

/**
 * Directly forgets one User Memory page (live or history-only) for its signed-in person after
 * `cascade_confirmation_required` confirmation (`A-KNW-30`), removing the page, stripping links
 * from `index.md` and `log.md`, and recording the permanent suppression in one SQL transaction.
 */
export async function forgetUserMemoryPageDirectAsync(
  dataRoot: string,
  input: {
    readonly requestId: string;
    readonly pageId: string;
    readonly baseRevision: string;
    readonly confirmationDigest?: string | undefined;
  },
  context: AdmittedOperationContext
): Promise<z.infer<typeof MemoryPublicationSchema>> {
  try {
    const userId = requireSelfUserId(context);
    const producer = decidingHumanActor(context);
    const ownerScope = { kind: 'user' as const, userId };
    const path = pathForPageId(input.pageId);
    if (isNavigationFile(path)) {
      throw new OperationError('invalid_request', 'Navigation pages cannot be forgotten.', 400);
    }
    const semanticInput = {
      userId,
      pageId: input.pageId,
      baseRevision: input.baseRevision,
      confirmationDigest: input.confirmationDigest ?? null,
    };

    return await withUserMemoryGate(dataRoot, userId, async () => {
      const target = userTarget(dataRoot, userId);
      const loaded = await loadExistingUserMemoryAsync(
        dataRoot,
        userId,
        context.caller,
        context.signal
      );
      if (!loaded) {
        throw new OperationError('not_found', 'Memory page not found.', 404);
      }
      const existingSuppressions = await readMemorySuppressionsAsync(
        dataRoot,
        userId,
        context.caller,
        context.signal
      );
      const result = await suppressNotebookPageAsync({
        scopeKind: 'user',
        action: 'memory.forget',
        pageId: input.pageId,
        baseRevision: input.baseRevision,
        requestId: input.requestId,
        actor: producer,
        confirmationDigest: input.confirmationDigest,
        semanticInput,
        head: {
          knowledgeBaseId: loaded.knowledgeBaseId,
          notebookCommit: loaded.notebookRevision,
        },
        notebook: loaded.notebook,
        repoPath: userNotebookRepoPath(dataRoot, userId),
        pageScopeId: `page/user/${userId}/${loaded.knowledgeBaseId}`,
        activeSuppressions: existingSuppressions,
        commitSummary: 'Forget personal Memory; Git history retained',
        notFoundMessage: 'Memory page not found.',
        alreadySuppressedMessage: 'Memory page is already forgotten.',
        signal: context.signal,
        findReplay: () =>
          getCoreStorageClient(dataRoot).findReplay(
            target,
            userNotebookStorageOperations.ops.suppressPages,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              semanticInput,
            },
            { signal: context.signal }
          ),
        extractSourceReferences: async (targetPath, content, revision) => {
          const parsed = parseOkfDocument({ path: targetPath, content });
          const rawRefs = parsed.ok ? (extractOkfSourceReferences(parsed.document) ?? []) : [];
          if (rawRefs.length === 0) return [];
          const rawSources = await loaded.notebook.readSourcePointersAsync(revision);
          const pointers = await decodeUserSourcePointers({
            userId,
            knowledgeBaseId: loaded.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            rawSources,
          });
          return expandSuppressionSourceRefs(rawRefs, pointers);
        },
        validateCandidate: async ({ headFiles, candidateFiles }) => {
          const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
          const pointers = await decodeUserSourcePointers({
            userId,
            knowledgeBaseId: loaded.knowledgeBaseId,
            scopeSchemaText: loaded.scopeSchemaText,
            rawSources,
          });
          const suppressedPageIds = [
            ...new Set([
              ...existingSuppressions
                .filter((row) => row.liftedAt === null)
                .map((row) => row.pageId),
              input.pageId,
            ]),
          ];
          await validateMemoryCandidate({
            dataRoot,
            userId,
            caller: context.caller,
            loaded,
            baseFiles: headFiles,
            candidateFiles,
            pointers,
            suppressedPageIds,
            signal: context.signal,
          });
        },
        commit: ({ expectedHead, nextHead, responseId, pages }) =>
          getCoreStorageClient(dataRoot).write(
            target,
            userNotebookStorageOperations.ops.suppressPages,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
              responseId,
              pages,
              expectedHead,
              nextHead,
              semanticInput,
            },
            { signal: context.signal }
          ),
        syncPublishedRef: (commit) => loaded.notebook.syncPublishedRefAsync(commit),
      });

      return MemoryPublicationSchema.parse({
        outcome: 'published',
        ownerScope,
        baseRevision: input.baseRevision,
        notebookRevision: result.notebookRevision,
        changedPageIds: result.changedPageIds,
        receiptRef: {
          operation: 'memory.forget',
          requestId: input.requestId,
          ownerScope,
        },
      });
    });
  } catch (error) {
    mapMemoryError(error);
  }
}

/**
 * Projects pending and deferred User Memory Proposals of the calling person into unified Human
 * Attention rows for their personal Workspace without ever creating `user.sqlite`.
 */
export async function listUserMemoryAttentionRowsAsync(
  dataRoot: string,
  workspaceId: string,
  context: AdmittedOperationContext
): Promise<HumanAttentionRow[]> {
  if (context.caller.kind !== 'user') return [];
  const userId = context.caller.userId;
  if (!(await pathExists(userDbPath(dataRoot, userId), context.signal))) return [];
  let listed: NotebookReadOutput;
  try {
    listed = await getCoreStorageClient(dataRoot).read(
      userTarget(dataRoot, userId),
      userNotebookStorageOperations.ops.read,
      { userId, caller: context.caller, includeProposals: true },
      { signal: context.signal }
    );
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return [];
    if (isExternalNotebookStoreDamaged(error)) {
      logRedactedErrorCause('user_memory_unavailable_for_attention', error, { workspaceId });
      return [];
    }
    throw error;
  }
  if (!listed.head) return [];
  const notebook = new KnowledgeNotebook({
    repositoryPath: userNotebookRepoPath(dataRoot, userId),
    selectedRevision: listed.head.notebookCommit,
  });
  return buildProposalAttentionRows({
    ownerScope: { kind: 'user', userId },
    workspaceId,
    idPrefix: 'memory-proposal',
    label: 'Memory',
    suppressionKind: 'user',
    notebook,
    knowledgeBaseId: listed.head.knowledgeBaseId,
    proposals: listed.proposals,
    damagedProposalIds: listed.damagedProposalIds,
    suppressions: listed.suppressions,
    maySeeDamaged: async () => true,
  });
}
