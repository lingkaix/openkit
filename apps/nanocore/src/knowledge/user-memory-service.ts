import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  KNOWLEDGE_PROPOSAL_PREVIEW_CHUNK_UNITS,
  KNOWLEDGE_PROPOSAL_PREVIEW_RESPONSE_BYTES,
  MEMORY_OPERATION_DEFINITIONS,
  MemoryNotebookReviewSchema,
  MemoryProposalDecisionResponseSchema,
  MemoryPublicationSchema,
  type ReadKnowledgeProposalRequest,
  type ReadKnowledgeProposalResponse,
  ReadKnowledgeProposalResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  KnowledgeContentReferenceSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeSourceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { STORAGE_LIMITS } from '@openkit/storage';
import { z } from 'zod';
import { prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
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
import type { CommandIntentCheck } from '../pending-request-operations.js';
import { runApprovedCommand } from '../runtime/approved-commands.js';
import {
  createGate,
  type GateReadCaller,
  type GateRecord,
  getGate,
  listGates,
} from '../runtime/gate.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import { getActiveTurn, listThreads, workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn, endTurn } from '../runtime/work-history-writes.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  FileWorkerError,
  fileWorkerExists,
  fileWorkerParseScopeSchema,
  fileWorkerReadNotebookPages,
  fileWorkerReadVerifiedText,
  fileWorkerSyncTree,
  fileWorkerUserKnowledgeConfig,
  fileWorkerValidateMemoryCandidate,
  fileWorkerWriteAtomic,
} from '../storage/file-worker-client.js';
import type { FileWorkerNotebookValidation } from '../storage/file-worker-protocol.js';
import { userDbPath, userMemoryRoot } from '../storage/fs-layout.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { threadSegmentHead } from '../storage/thread-segmentation.js';
import { userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  type NotebookReadOutput,
  userNotebookStorageOperations,
} from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import {
  deriveKnowledgeSourceId,
  knowledgeProposalId,
  type NotebookDecisionRecord,
  type NotebookProposalState,
  type NotebookProposalVersionRecord,
  type NotebookSuppressionRecord,
  notebookAuditEventId,
  proposalVersionDigest,
} from './knowledge-records.js';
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
  computeSuppressionImpact,
  indexActiveSuppressions,
  isNavigationFile,
  navigationLinksSuppressedPage,
  stripSuppressedNavigationLinks,
  suppressionConfirmationRequiredError,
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

const PENDING_REQUEST_BOUND = 16;

const RETENTION = {
  suppression:
    'Remove active content and block normal historical retrieval and resurrection of this page identity.',
  git: 'Prior Git objects, including prepared and rejected candidates, remain retained. This is not physical erasure.',
  source:
    'This source-free page has no registered Source lineage. Independently retained Source records are not deleted by forgetting this page.',
  evidence:
    'Confirmation, Proposal, Review and other evidence bytes follow their existing retention rules and cannot supply future model retrieval.',
  backup:
    'Existing backup bytes remain subject to their separate retention rules. Published external copies are not erased.',
} as const;

const SOURCE_RETENTION =
  'Registered Source versions and captured bytes remain independently retained. Their fingerprints block automatic re-extraction; an explicit later human save must use a new page identity.';

const MemorySourceFingerprintSchema = z
  .string()
  .refine(
    (reference) =>
      /^source:[^@]+@sha256:[a-f0-9]{64}$/.test(reference) &&
      KnowledgeSourceIdSchema.safeParse(
        resolveRegisteredKnowledgeSourceReference(reference, new Map()).targetId
      ).success
  );

const MemoryForgetIntentSchema = z
  .object({
    operation: z.literal('memory.forget'),
    requestId: z.uuid(),
    ownerScope: z.object({ kind: z.literal('user'), userId: z.string() }),
    pageId: z.string().min(1),
    notebookRevision: z.string().regex(/^[a-f0-9]{64}$/),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sourceFingerprints: z.array(MemorySourceFingerprintSchema),
    disclosure: z.object({
      suppression: z.literal(RETENTION.suppression),
      git: z.literal(RETENTION.git),
      source: z.enum([RETENTION.source, SOURCE_RETENTION]),
      evidence: z.literal(RETENTION.evidence),
      backup: z.literal(RETENTION.backup),
    }),
  })
  .strict();

type MemoryForgetIntent = z.infer<typeof MemoryForgetIntentSchema>;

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

function userConfigPath(dataRoot: string, userId: string): string {
  return join(dataRoot, 'users', userId, 'config', 'user.jsonc');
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
    sources.some(
      (reference) => !resolveRegisteredKnowledgeSourceReference(reference, new Map()).targetId
    )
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
    throw new OperationError(error.code, error.message, status, { cause: error });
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

async function readUserConfigKnowledgeBaseIdAsync(
  dataRoot: string,
  userId: string,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    return await fileWorkerUserKnowledgeConfig(
      {
        configPath: userConfigPath(dataRoot, userId),
        memoryRoot: userMemoryRoot(dataRoot, userId),
        ensure: false,
      },
      signal
    );
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

async function ensureUserConfigKnowledgeBaseIdAsync(
  dataRoot: string,
  userId: string,
  signal?: AbortSignal
): Promise<string> {
  try {
    const kbId = await fileWorkerUserKnowledgeConfig(
      {
        configPath: userConfigPath(dataRoot, userId),
        memoryRoot: userMemoryRoot(dataRoot, userId),
        ensure: true,
      },
      signal
    );
    if (!kbId) throw new NotebookError('recovery_required');
    return kbId;
  } catch (error) {
    if (error instanceof NotebookError) throw error;
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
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
    (await pathExists(sourcesRoot, signal)) ||
    (await readUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal)) !== null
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

/** Checks all pages of a candidate in the file worker. @throws NotebookError when one is not valid. */
async function validateMemoryCandidate(input: {
  readonly userId: string;
  readonly loaded: { readonly knowledgeBaseId: string; readonly scopeSchemaText: string };
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
  readonly pointers: ReadonlyMap<string, SourcePointer>;
  readonly signal?: AbortSignal | undefined;
}): Promise<FileWorkerNotebookValidation> {
  const { userId, loaded, baseFiles, candidateFiles, pointers, signal } = input;
  const validation = await fileWorkerValidateMemoryCandidate(
    {
      userId,
      pageScopeId: `page/user/${userId}/${loaded.knowledgeBaseId}`,
      baseFiles,
      candidateFiles,
      scopeSchemaText: loaded.scopeSchemaText,
      sourceDigests: digestsOf(pointers),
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
      validation.errors.map(({ code }) => code)
    );
  }
  return validation;
}

/**
 * Whether one of these pages cites a Source version of something that the person forgot. The original
 * stays registered, so that it is registered does not say that a new page may come from it.
 */
async function citesForgottenSource(
  dataRoot: string,
  userId: string,
  caller: StorageCaller,
  pages: Readonly<Record<string, string>>,
  pointers: ReadonlyMap<string, SourcePointer>,
  signal?: AbortSignal
): Promise<boolean> {
  const forgotten = new Set(
    (await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)).flatMap(
      ({ sourceReferences }) => sourceReferences
    )
  );
  return (
    forgotten.size > 0 &&
    admitUserPageSources(pages, pointers).sourceFingerprints.some((source) => forgotten.has(source))
  );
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

function projectUserProposalPreview(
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
 * Reads the page a pending forget will remove, from the notebook that owns it. The text is not
 * stored with the request. A missing page, another revision, or another digest returns nothing.
 */
export async function readMemoryForgetShownPage(
  dataRoot: string,
  intent: Pick<MemoryForgetIntent, 'ownerScope' | 'pageId' | 'notebookRevision' | 'digest'>
): Promise<string | null> {
  const caller: StorageCaller = {
    kind: 'user',
    userId: intent.ownerScope.userId,
    isDeploymentAdministrator: false,
  };
  const loaded = await loadExistingUserMemoryAsync(dataRoot, intent.ownerScope.userId, caller);
  if (!loaded || loaded.notebookRevision !== intent.notebookRevision) return null;
  const files = await loaded.notebook.readContentAsync(loaded.notebookRevision);
  const content = files[`${intent.pageId}.md`];
  if (content === undefined || sha256Digest(content) !== intent.digest) return null;
  return content;
}

function parseMemoryForgetIntent(record: GateRecord): MemoryForgetIntent {
  const parsed = MemoryForgetIntentSchema.safeParse(record.governedIntent);
  if (
    !parsed.success ||
    record.kind !== 'approval' ||
    record.requesterKind !== 'person' ||
    record.serverId !== null ||
    parsed.data.ownerScope.userId !== record.responsibleUserId ||
    parsed.data.requestId !== record.requestId ||
    parsed.data.disclosure.source !==
      (parsed.data.sourceFingerprints.length ? SOURCE_RETENTION : RETENTION.source)
  ) {
    throw new PendingRequestCommandError(
      'recovery_required',
      'The exact Memory confirmation is unavailable.',
      409
    );
  }
  return parsed.data;
}

/**
 * Loads an initialized User Memory scope asynchronously (without ever creating one).
 * Returns `null` when User Memory has never been initialized; throws `recovery_required` if lost.
 */
async function loadExistingUserMemoryAsync(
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
    if (
      dirExists ||
      (await pathExists(join(dirname(memoryRoot), 'sources'), signal)) ||
      (await readUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal)) !== null
    ) {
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
  const knowledgeBaseId = await readUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal);
  if (!knowledgeBaseId || evidence.head.knowledgeBaseId !== knowledgeBaseId) {
    throw new NotebookError('recovery_required');
  }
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
  if (!existingDir) {
    await assertFreshPreDbStateAsync(dataRoot, userId, true, signal);
  }
  const evidence = await readUserEvidenceOffMain(dataRoot, userId, caller, { signal });
  if (existingDir) {
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (loaded) return loaded;
  }
  if (evidence.head || evidence.hasPriorAdmissionAudit || evidence.captures.length > 0) {
    throw new NotebookError('recovery_required');
  }
  const knowledgeBaseId = await ensureUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal);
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
  const threads = await listThreads(scope);
  const initial = threads
    .filter(
      (thread) =>
        thread.entryPath === 'conversation' &&
        thread.visibility === 'private' &&
        thread.privateOwnerUserId === userId
    )
    .sort((left, right) => {
      const chronological = Date.parse(left.createdAt) - Date.parse(right.createdAt);
      return chronological || compareCodeUnits(left.id, right.id);
    })[0];
  if (!initial) return undefined;
  return threadSegmentHead(threads, initial);
}

/**
 * Approval-time `CommandIntentCheck` for `memory.forget`: verifies current self authority,
 * protected-page rules, unsuppressed status, exact current page bytes & revision, and Source versions.
 */
export function checkMemoryForgetCommandIntent(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
}): CommandIntentCheck {
  const { dataRoot, runtimeConfig } = dependencies;
  return async (record: GateRecord, actor: Actor) => {
    const intent = parseMemoryForgetIntent(record);
    if (actor.userId !== intent.ownerScope.userId) {
      throw new PendingRequestCommandError(
        WORKSPACE_ACCESS_DENIED.code,
        'Current self Memory authority is unavailable.',
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    if (isProtectedMemoryPage(runtimeConfig, actor.userId, intent.pageId)) {
      throw new PendingRequestCommandError(
        'review_required',
        'This protected Memory page requires its existing exact human Review.',
        409
      );
    }
    const caller: StorageCaller = {
      kind: 'user',
      userId: actor.userId,
      isDeploymentAdministrator: false,
    };
    let loaded: Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>;
    try {
      loaded = await loadExistingUserMemoryAsync(dataRoot, actor.userId, caller);
    } catch (error) {
      throw new PendingRequestCommandError(
        'recovery_required',
        'The captured Memory storage is unavailable.',
        503,
        { cause: error }
      );
    }
    if (!loaded) {
      throw new PendingRequestCommandError(
        'grant_conflict',
        'The Memory target is unavailable.',
        409
      );
    }
    if (
      (await readMemorySuppressionsAsync(dataRoot, actor.userId, caller)).some(
        (row) => row.pageId === intent.pageId
      )
    ) {
      throw new PendingRequestCommandError(
        'grant_conflict',
        'The Memory target is already unavailable.',
        409
      );
    }
    if (loaded.notebookRevision !== intent.notebookRevision) {
      throw new PendingRequestCommandError(
        'grant_conflict',
        'The exact Memory target changed after confirmation.',
        409
      );
    }
    const files = await loaded.notebook.readContentAsync(loaded.notebookRevision);
    const path = `${intent.pageId}.md`;
    const content = files[path];
    if (content === undefined || sha256Digest(content) !== intent.digest) {
      throw new PendingRequestCommandError(
        'grant_conflict',
        'The exact Memory target changed after confirmation.',
        409
      );
    }
    const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
    const pointers = await decodeUserSourcePointers({
      userId: actor.userId,
      knowledgeBaseId: loaded.knowledgeBaseId,
      scopeSchemaText: loaded.scopeSchemaText,
      rawSources,
    });
    try {
      const admitted = admitUserPageSources({ [path]: content }, pointers);
      if (
        JSON.stringify(admitted.sourceFingerprints) !== JSON.stringify(intent.sourceFingerprints)
      ) {
        throw new Error('Source version mismatch.');
      }
    } catch (error) {
      throw new PendingRequestCommandError(
        'recovery_required',
        'The captured Memory Source versions are unavailable.',
        503,
        { cause: error }
      );
    }
  };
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

function digestOfUserVersion(version: NotebookProposalVersionRecord): string {
  return proposalVersionDigest({
    proposalId: version.proposalId,
    versionNumber: version.versionNumber,
    baseRevision: version.baseRevision,
    proposedRevision: version.proposedRevision,
  });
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
  if (accepted?.publishedRevision) {
    await assertRevisionInHeadAncestryAsync(pinnedNotebook, accepted.publishedRevision);
    await verifyPublishedGitRevisionAsync(pinnedNotebook, accepted.publishedRevision, {
      proposalId: version.proposalId,
      baseRevision: version.baseRevision,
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
    ownerScope: { kind: 'user', userId },
    requestId: decision.requestId,
    decision: decision.decision,
    actor: { kind: 'user', id: decision.actorId },
    proposalDigest: digestOfUserVersion(verified.version),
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
    signal,
  } = input;
  if (changedPaths.length === 0 || changedPaths.length > 256) {
    throw new NotebookError('invalid_request');
  }
  if (changedPaths.some((path) => path.startsWith('@sources/'))) {
    throw new NotebookError('invalid_request');
  }
  await assertPagesNotSuppressedAsync(dataRoot, userId, caller, changedPaths, signal);
  const activeSuppressions = indexActiveSuppressions(
    'user',
    await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)
  );
  for (const path of changedPaths) {
    const content = candidateFiles[path];
    if (content !== undefined && activeSuppressions.blocksWrite(path, content)) {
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
  for (const reference of sourceReferences) {
    const resolved = resolveRegisteredKnowledgeSourceReference(reference, availableDigests);
    if (!resolved.targetId || !resolved.resolved || !pointers.has(resolved.targetId)) {
      throw new NotebookError('invalid_request');
    }
  }
  const changedPages = filesAt(candidateFiles, changedPaths);
  if (await citesForgottenSource(dataRoot, userId, caller, changedPages, pointers, signal)) {
    throw new NotebookError('invalid_request', undefined, ['source_not_available']);
  }
  await validateMemoryCandidate({ userId, loaded, baseFiles, candidateFiles, pointers, signal });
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
  readonly dataRoot: string;
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly baseRevision: string;
  readonly changes: Readonly<Record<string, string | null>>;
  readonly summary: string;
  readonly producer: ActorRef;
  readonly sourceReferences?: readonly string[] | undefined;
  readonly kind?: 'edit' | 'forget' | undefined;
  readonly createdAt?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly proposalId: string;
  readonly proposalDigest: string;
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
    const proposalId = knowledgeProposalId(ownerScope, loaded.knowledgeBaseId, producer, requestId);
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
        versionNumber: 1,
        baseRevision,
        kind: 'edit',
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
        proposalDigest: digestOfUserVersion(verified.version),
        baseRevision: verified.version.baseRevision,
        candidateRevision: verified.version.proposedRevision,
        contentDigest: verified.contentDigest,
        proposalState: replay.value.proposalState,
      };
    }

    if (loaded.notebookRevision !== baseRevision) {
      throw new NotebookError('conflict');
    }
    const createdAt = input.createdAt ?? new Date().toISOString();
    const baseRev = await loaded.notebook.readRevisionAsync(baseRevision);
    const attributedChanges: Record<string, string | null> = Object.create(null);
    for (const [path, content] of Object.entries(changes)) {
      attributedChanges[path] =
        content === null
          ? null
          : attributedNotebookPageBytes(path, content, ownerScope, 'accepted', {
              actor: producer,
              at: createdAt,
              previousContent: baseRev.files[path] ?? null,
            });
    }
    if (proposalKind === 'forget') {
      const removedIds = new Set(
        Object.entries(attributedChanges)
          .filter(([path, content]) => content === null && !isNavigationFile(path))
          .map(([path]) => path.slice(0, -'.md'.length))
      );
      if (removedIds.size === 0) {
        throw new NotebookError('invalid_request');
      }
      const { changed: navChanges } = stripSuppressedNavigationLinks(baseRev.files, removedIds);
      for (const [navPath, navContent] of Object.entries(navChanges)) {
        if (!Object.hasOwn(attributedChanges, navPath)) {
          attributedChanges[navPath] = navContent;
        }
      }
    }
    const diff = computeUserProposalDiffFromBase(baseRev.files, attributedChanges);
    await validateUserProposalCandidateAsync({
      dataRoot,
      loaded,
      userId,
      caller,
      baseRevision,
      baseFiles: baseRev.files,
      candidateFiles: diff.candidateFiles,
      changedPaths: diff.changedPaths,
      sourceReferences,
      signal,
    });

    const contentDigest = digestProposalChanges(diff.changeEntries);
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision,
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
          baseRevision,
          { actorRef: producer }
        ),
      },
    });
    await loaded.notebook.verifyCandidateForPublishAsync({ baseRevision, candidateRevision });
    await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), signal);

    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      userNotebookStorageOperations.ops.draftProposal,
      {
        userId,
        caller,
        requestId,
        actor: producer,
        proposalId,
        versionNumber: 1,
        knowledgeBaseId: loaded.knowledgeBaseId,
        baseRevision,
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
          versionNumber: 1,
          proposedRevision: candidateRevision,
        })
        .catch(() => undefined);
    }
    return {
      proposalId: committed.value.version.proposalId,
      proposalDigest: digestOfUserVersion(committed.value.version),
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
    if (loaded.notebookRevision !== baseRevision) {
      throw new NotebookError('conflict', loaded.notebookRevision);
    }

    const baseFiles = (await loaded.notebook.readRevisionAsync(baseRevision)).files;
    const rawSources = await loaded.notebook.readSourcePointersAsync(baseRevision);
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
      pointers,
    });

    const changedPaths = Object.keys(rawChanges).sort();
    if (!input.allowSuppressedTarget) {
      await assertPagesNotSuppressedAsync(
        dataRoot,
        userId,
        context.caller,
        changedPaths,
        context.signal
      );
    }

    const normalizedChanges: Record<string, string | null> = Object.create(null);
    const candidateFiles: Record<string, string> = { ...baseFiles };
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
          : { actor: producer, previousContent: baseFiles[path] ?? null }
      );
      if (isNavigationFile(path)) {
        const active = indexActiveSuppressions(
          'user',
          await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
        );
        if (navigationLinksSuppressedPage(path, normalized, active.suppressedPageIds)) {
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
    // A person may write anew what they once forgot. The Knowledge Manager may not.
    if (
      delegation &&
      (await citesForgottenSource(
        dataRoot,
        userId,
        context.caller,
        changedPages,
        pointers,
        context.signal
      ))
    ) {
      throw new NotebookError('invalid_request', undefined, ['source_not_available']);
    }
    const validation = await validateMemoryCandidate({
      userId,
      loaded,
      baseFiles,
      candidateFiles,
      pointers,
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
        baseRevision,
        { actorRef: producer, ingress: context.ingress }
      ),
    };
    const candidateRevision = await loaded.notebook.prepareAsync({
      baseRevision,
      changes: normalizedChanges,
      metadata,
    });
    await loaded.notebook.verifyCandidateForPublishAsync({
      baseRevision,
      candidateRevision,
    });
    await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);
    await input.beforeCommit?.();
    delegation?.assertCurrent();

    const resource = `knowledge-notebook:${candidateRevision}`;
    const admission: KnowledgeNotebookAdmission = {
      ownerScope,
      requestId,
      inputDigest,
      baseRevision,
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
        category: 'knowledge',
        action,
        resource,
        outcome: 'succeeded',
        notebookAdmission: admission,
        summary: `${operation} committed.`,
      })
    );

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
        expectedHead: { knowledgeBaseId: loaded.knowledgeBaseId, notebookCommit: baseRevision },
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

    const committedChangedPaths = diffNotebookContentPaths(baseFiles, candidateFiles);
    return {
      baseRevision: committed.value.baseRevision ?? baseRevision,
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
): Promise<{ readonly proposalId: string; readonly candidateRevision: string }> {
  const { caller, actorRef: producer, signal } = context;
  const sourceReferences = Object.entries(changes).flatMap(([path, content]) => {
    if (content === null) return [];
    const parsed = parseOkfDocument({ path, content });
    return parsed.ok ? (extractOkfSourceReferences(parsed.document) ?? []) : [];
  });
  const { proposalId, candidateRevision } = await draftUserMemoryProposalAsync({
    ...edit,
    dataRoot,
    caller,
    producer,
    signal,
    changes,
    sourceReferences: [...new Set(sourceReferences)].sort(compareCodeUnits),
  });
  return { proposalId, candidateRevision };
}

/** Creates the deterministic User Memory operations on the shared off-Main storage path. */
export function createUserMemoryOperationImplementations(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
}): CoreMemoryHandlers {
  const { dataRoot, runtimeConfig } = dependencies;
  const checkForgetIntent = checkMemoryForgetCommandIntent(dependencies);

  /** Reads and validates historical Memory pages off-Main through the shared file-worker page reader. */
  async function readMemoryHistoryPagesOffMain(
    loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>,
    userId: string,
    caller: StorageCaller,
    revision: string,
    paths: readonly string[],
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>> {
    await assertPagesNotSuppressedAsync(dataRoot, userId, caller, paths, signal);
    const activeSuppressions = indexActiveSuppressions(
      'user',
      await readMemorySuppressionsAsync(dataRoot, userId, caller, signal)
    );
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
        if (
          isNavigationFile(path) &&
          navigationLinksSuppressedPage(path, page.content, activeSuppressions.suppressedPageIds)
        ) {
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
        if (activeSuppressions.hidesPage(page.id, page.content)) {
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

  async function readStoredUserProposalAsync(
    dataRoot: string,
    userId: string,
    caller: StorageCaller,
    proposalId: string,
    signal?: AbortSignal,
    options?: { readonly allowSuppressed?: boolean | undefined }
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
    if (!options?.allowSuppressed) {
      await assertPagesNotSuppressedAsync(dataRoot, userId, caller, verified.paths, signal);
    }
    return {
      loaded,
      head: snapshot.head,
      proposalState: snapshot.proposal,
      verified,
      proposalDigest: digestOfUserVersion(verified.version),
      status: snapshot.proposal.status,
      paths: verified.paths,
      changes: verified.changes,
      baseFiles: verified.baseFiles,
      candidateFiles: verified.candidateFiles,
    };
  }

  /**
   * Refuses to show a Proposal that comes from something that the person forgot: its pages cite that
   * Source, or it was drafted when the forgotten page was there to be read. Such a Proposal can no
   * longer be accepted. The person can still reject it, and it stays hidden then: only what they
   * accepted became a page of its own.
   */
  async function assertProposalNotForgottenAsync(
    selected: Awaited<ReturnType<typeof readStoredUserProposalAsync>>,
    userId: string,
    caller: StorageCaller,
    signal?: AbortSignal
  ): Promise<void> {
    const { baseFiles, candidateFiles, loaded, paths, verified, status } = selected;
    const { knowledgeBaseId, notebook, scopeSchemaText } = loaded;
    if (status !== 'accepted') {
      await assertPagesNotSuppressedAsync(dataRoot, userId, caller, Object.keys(baseFiles), signal);
    }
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
          if (!dirExists) {
            await assertFreshPreDbStateAsync(dataRoot, userId, true, context.signal);
          }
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

          // A fresh User scope has no registered Sources yet; refuse dangling sources before init.
          const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
          const knowledgeBaseId = await ensureUserConfigKnowledgeBaseIdAsync(
            dataRoot,
            userId,
            context.signal
          );
          const normalized = attributedNotebookPageBytes(
            path,
            input.content,
            ownerScope,
            'user-authored',
            { actor: producer, previousContent: null }
          );
          await validateMemoryCandidate({
            userId,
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

    'memory.source.register': async (input, context) => {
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
          kind: input.kind,
          title: input.title,
          contentDigest,
        };

        return await withUserMemoryGate(dataRoot, userId, async (gateAdmission) => {
          const memoryRoot = userMemoryRoot(dataRoot, userId);
          const dirExists = await pathExists(memoryRoot, context.signal);
          if (!dirExists) {
            await assertFreshPreDbStateAsync(dataRoot, userId, true, context.signal);
          }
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
              captureChannel: 'knowledge.source.register',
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
            externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
              loaded.notebook,
              loaded.notebookRevision,
              { actorRef: producer, ingress: context.ingress }
            ),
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
        });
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
        await assertProposalNotForgottenAsync(selected, userId, context.caller, context.signal);
        return projectUserProposalPreview(
          {
            proposalId: selected.verified.version.proposalId,
            proposalDigest: selected.proposalDigest,
            baseRevision: selected.verified.version.baseRevision,
            candidateRevision: selected.verified.version.proposedRevision,
            paths: [...selected.paths],
          },
          selected.baseFiles,
          selected.candidateFiles,
          { path: input.path, offset: input.offset }
        );
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.proposal.decide': async (input, context) => {
      try {
        if (context.delivery === 'model') {
          throw new OperationError(
            'human_review_required',
            'A human must decide this Memory candidate.',
            403
          );
        }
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
          const matchedVersion =
            existingSnap?.proposal?.versions.find(
              (entry) => entry.proposedRevision === input.candidateRevision
            ) ?? existingSnap?.proposal?.latestVersion;
          const versionNumber = matchedVersion?.versionNumber ?? 1;
          const semanticInput = {
            proposalId: input.proposalId,
            versionNumber,
            proposalDigest: input.proposalDigest,
            baseRevision: input.baseRevision,
            candidateRevision: input.candidateRevision,
            decision: input.decision,
          };
          const baseCommand = {
            userId,
            caller: context.caller,
            requestId: input.requestId,
            actor,
            proposalId: input.proposalId,
            versionNumber,
            baseRevision: input.baseRevision,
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
            { allowSuppressed: input.decision === 'rejected' }
          );
          const { loaded, proposalState, verified } = selected;
          if (
            digestOfUserVersion(verified.version) !== input.proposalDigest ||
            verified.version.baseRevision !== input.baseRevision ||
            verified.version.proposedRevision !== input.candidateRevision
          ) {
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
          if (input.decision === 'accepted') {
            if (loaded.notebookRevision !== verified.version.baseRevision) {
              throw new NotebookError('conflict');
            }
            await loaded.notebook.verifyCandidateForPublishAsync({
              baseRevision: verified.version.baseRevision,
              candidateRevision: verified.version.proposedRevision,
            });
            await validateUserProposalCandidateAsync({
              dataRoot,
              loaded,
              userId,
              caller: context.caller,
              baseRevision: verified.version.baseRevision,
              baseFiles: selected.baseFiles,
              candidateFiles: selected.candidateFiles,
              changedPaths: selected.paths,
              sourceReferences: verified.metadata.sourceReferences,
              signal: context.signal,
            });
            if (proposalState.kind === 'forget') {
              const removedPaths = selected.paths.filter(
                (path) =>
                  !isNavigationFile(path) &&
                  selected.candidateFiles[path] === undefined &&
                  selected.baseFiles[path] !== undefined
              );
              if (removedPaths.length === 0) {
                throw new NotebookError('invalid_request');
              }
              const removedIds = new Set(removedPaths.map((path) => path.slice(0, -'.md'.length)));
              for (const [path, content] of Object.entries(selected.candidateFiles)) {
                if (
                  isNavigationFile(path) &&
                  navigationLinksSuppressedPage(path, content, removedIds)
                ) {
                  throw new NotebookError('invalid_request');
                }
              }
              forgetSuppressPages = removedPaths.map((path) => {
                const baseText = selected.baseFiles[path]!;
                const parsed = parseOkfDocument({ path, content: baseText });
                return {
                  pageId: path.slice(0, -'.md'.length),
                  lastRevision: verified.version.baseRevision,
                  pageDigest: sha256Digest(baseText),
                  sourceReferences: parsed.ok
                    ? (extractOkfSourceReferences(parsed.document) ?? [])
                    : [],
                };
              });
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
                        expectedHeadRevision: verified.version.baseRevision,
                        publishedRevision: verified.version.proposedRevision,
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

    'memory.forget.prepare': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const ownerScope = { kind: 'user' as const, userId };
        const path = pathForPageId(input.pageId);
        const target = await workspaceTarget(dataRoot, input.workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const gateCaller: GateReadCaller = {
          actorId: userId,
          actorAuthority: {
            isDeploymentAdministrator: false,
            policyPermits: true,
            policyVersionId: 'memory-forget',
          },
        };

        const existingGate = await getGate(dataRoot, target, input.requestId, gateCaller);
        if (existingGate) {
          const priorIntent = parseMemoryForgetIntent(existingGate);
          if (
            priorIntent.ownerScope.userId !== userId ||
            priorIntent.pageId !== input.pageId ||
            priorIntent.notebookRevision !== input.notebookRevision ||
            priorIntent.digest !== input.digest
          ) {
            throw new IdempotencyKeyConflictError();
          }
          return MEMORY_OPERATION_DEFINITIONS['memory.forget.prepare'].outputSchema.parse({
            pendingRequestId: existingGate.requestId,
            workspaceId: existingGate.workspaceId,
            threadId: existingGate.threadId,
            turnId: existingGate.raisingTurnId,
            itemId: existingGate.requestItemId,
            ownerScope: priorIntent.ownerScope,
            pageId: priorIntent.pageId,
            notebookRevision: priorIntent.notebookRevision,
            digest: priorIntent.digest,
          });
        }

        if (isProtectedMemoryPage(runtimeConfig, userId, input.pageId)) {
          throw new PendingRequestCommandError(
            'review_required',
            'This protected Memory page requires its existing exact human Review.',
            409
          );
        }
        const loaded = await loadExistingUserMemoryAsync(
          dataRoot,
          userId,
          context.caller,
          context.signal
        );
        if (!loaded || loaded.notebookRevision !== input.notebookRevision) {
          throw new PendingRequestCommandError(
            'conflict',
            'The exact Memory target is unavailable or changed.',
            409
          );
        }
        if (
          (
            await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
          ).some((row) => row.pageId === input.pageId)
        ) {
          throw new PendingRequestCommandError(
            'conflict',
            'The exact Memory target is unavailable or changed.',
            409
          );
        }
        const files = await loaded.notebook.readContentAsync(loaded.notebookRevision);
        const content = files[path];
        if (content === undefined || sha256Digest(content) !== input.digest) {
          throw new PendingRequestCommandError(
            'conflict',
            'The exact Memory target is unavailable or changed.',
            409
          );
        }
        const facts = memoryPageFacts(path, content);
        if (!facts) {
          throw new PendingRequestCommandError(
            'conflict',
            'The exact Memory target is unavailable or changed.',
            409
          );
        }
        const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
        const pointers = await decodeUserSourcePointers({
          userId,
          knowledgeBaseId: loaded.knowledgeBaseId,
          scopeSchemaText: loaded.scopeSchemaText,
          rawSources,
        });
        const { sourceFingerprints } = admitUserPageSources({ [path]: content }, pointers);
        const intent = MemoryForgetIntentSchema.parse({
          operation: 'memory.forget',
          requestId: input.requestId,
          ownerScope,
          pageId: input.pageId,
          notebookRevision: input.notebookRevision,
          digest: input.digest,
          sourceFingerprints,
          disclosure: {
            ...RETENTION,
            source: sourceFingerprints.length ? SOURCE_RETENTION : RETENTION.source,
          },
        });

        const historyScope = {
          ...workspaceHistory(dataRoot, input.workspaceId, context.caller),
          signal: context.signal,
        };
        const existingTimeline = await findPrivateAssistantTimelineAsync(
          dataRoot,
          input.workspaceId,
          userId,
          context.caller,
          context.signal
        );
        if (existingTimeline?.status === 'archived') {
          throw new PendingRequestCommandError(
            'invalid_request',
            'The private Assistant Timeline is archived.',
            400
          );
        }
        if (existingTimeline) {
          const activeTurn = await getActiveTurn(historyScope, existingTimeline.id);
          if (activeTurn) {
            throw new PendingRequestCommandError(
              'thread_busy',
              'The private Assistant Timeline has a Turn in flight.',
              409
            );
          }
          const pendingGates = await listGates(dataRoot, target, input.workspaceId, gateCaller, {
            threadIds: [existingTimeline.id],
            state: 'pending',
          });
          if (pendingGates.length >= PENDING_REQUEST_BOUND) {
            throw new PendingRequestCommandError(
              'request_limit_reached',
              'The Thread already has 16 pending requests.',
              409
            );
          }
        }
        const now = new Date().toISOString();
        const timeline =
          existingTimeline ??
          (await createThread(historyScope, {
            id: allocateEntityId('th'),
            owner: { kind: 'workspace', workspaceId: input.workspaceId },
            name: 'Personal Assistant',
            preview: 'Personal Assistant',
            entryPath: 'conversation',
            visibility: 'private',
            privateOwnerUserId: userId,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          }));
        const raisingTurnId = allocateEntityId('tu');
        await createTurn(historyScope, {
          turn: {
            id: raisingTurnId,
            owner: { kind: 'workspace', workspaceId: input.workspaceId },
            threadId: timeline.id,
            triggerActor: { kind: 'user', id: userId },
            error: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Prepare personal Memory forget confirmation',
          start: true,
        });
        try {
          const requestItemId = deriveEntityId('it', [
            'pending-request',
            input.requestId,
            'request',
          ]);
          const gate = await createGate(
            dataRoot,
            target,
            {
              requestId: input.requestId,
              workspaceId: input.workspaceId,
              threadId: timeline.id,
              raisingTurnId,
              requestItemId,
              kind: 'approval',
              requesterKind: 'person',
              responsibleUserId: userId,
              expectedGeneration: target.generation,
              expectedTurnRevision: 1,
              blocking: false,
              approval: {
                kind: 'destructive-action',
                title: 'Forget personal Memory',
                description:
                  'Inspect the exact page and retention disclosure. Forgetting blocks reuse and retains Git history and independent evidence and backups.',
              },
              governedIntent: intent,
              now,
            },
            { signal: context.signal }
          );
          const coreHistoryScope = {
            ...workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER),
            signal: context.signal,
          };
          await endTurn(coreHistoryScope, raisingTurnId, {
            outcome: 'completed',
          });
          return MEMORY_OPERATION_DEFINITIONS['memory.forget.prepare'].outputSchema.parse({
            pendingRequestId: gate.requestId,
            workspaceId: gate.workspaceId,
            threadId: gate.threadId,
            turnId: gate.raisingTurnId,
            itemId: gate.requestItemId,
            ownerScope: intent.ownerScope,
            pageId: intent.pageId,
            notebookRevision: intent.notebookRevision,
            digest: intent.digest,
          });
        } catch (error) {
          await endTurn(workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER), raisingTurnId, {
            outcome: 'failed',
            error: {
              code: 'memory_forget_prepare_failed',
              message: 'Memory forget confirmation could not be prepared.',
            },
          }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        mapMemoryError(error);
      }
    },

    'memory.forget': async (input, context) => {
      try {
        const userId = requireSelfUserId(context);
        const actor = publicOperationActor(context);
        const target = await workspaceTarget(dataRoot, input.workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const gateCaller: GateReadCaller = {
          actorId: userId,
          actorAuthority: {
            isDeploymentAdministrator: false,
            policyPermits: true,
            policyVersionId: 'memory-forget',
          },
        };
        const record = await getGate(dataRoot, target, input.pendingRequestId, gateCaller);
        if (!record || record.threadId !== input.threadId) {
          throw new OperationError('pending_request_not_found', 'Confirmation not found.', 404);
        }
        const intent = parseMemoryForgetIntent(record);
        if (input.requestId !== intent.requestId || intent.ownerScope.userId !== userId) {
          throw new IdempotencyKeyConflictError();
        }
        const forgetSemanticInput: Record<string, unknown> = {
          requestId: intent.requestId,
          pendingRequestId: input.pendingRequestId,
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          pageId: intent.pageId,
          notebookRevision: intent.notebookRevision,
          digest: intent.digest,
        };
        const forgetPageInput = {
          pageId: intent.pageId,
          lastRevision: intent.notebookRevision,
          pageDigest: intent.digest,
          sourceReferences: [...intent.sourceFingerprints],
        };
        const replayPublishedForget = async () => {
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            userTarget(dataRoot, userId),
            userNotebookStorageOperations.ops.suppressPages,
            {
              userId,
              caller: context.caller,
              requestId: intent.requestId,
              actor: { kind: 'user', id: userId },
              pages: [forgetPageInput],
              semanticInput: forgetSemanticInput,
            },
            { signal: context.signal }
          );
          if (!replay) {
            throw new PendingRequestCommandError(
              'recovery_required',
              'The completed Memory forget result is unavailable.',
              409
            );
          }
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
            requestId: intent.requestId,
            inputDigest: `sha256:${sha256CanonicalJson(forgetSemanticInput)}`,
            producer: { kind: 'user', id: userId },
            authority: {
              kind: 'direct',
              instructionReference: `memory.forget:${intent.requestId}`,
            },
            baseRevision: intent.notebookRevision,
            sourceReferences: [],
          });
          return MemoryPublicationSchema.parse({
            outcome: 'published',
            ownerScope: intent.ownerScope,
            baseRevision: intent.notebookRevision,
            notebookRevision: replay.value.notebookRevision,
            changedPageIds: [intent.pageId],
            receiptRef: {
              operation: 'memory.forget',
              requestId: intent.requestId,
              ownerScope: intent.ownerScope,
            },
          });
        };

        if (record.claim === 'finished' && record.disposition === 'approved-executed') {
          return await replayPublishedForget();
        }
        if (record.claim === 'claimed' || record.disposition === 'outcome-unknown') {
          throw new PendingRequestCommandError(
            'recovery_required',
            'Memory forget outcome is unknown. Inspect retained suppression and publication evidence; execution will not repeat.',
            409
          );
        }
        if (record.disposition === 'execution-error') {
          throw new PendingRequestCommandError(
            'memory_forget_failed',
            'Memory forget publication failed. Memory remains unavailable; inspect the retained publication outcome.',
            409
          );
        }
        if (record.state === 'pending') {
          throw new PendingRequestCommandError(
            'approval_required',
            'Confirm the exact Memory request before application.',
            409
          );
        }
        if (
          record.state !== 'resolved' ||
          record.resolution !== 'granted' ||
          record.claim !== 'unclaimed' ||
          record.disposition !== null
        ) {
          throw new PendingRequestCommandError(
            'grant_conflict',
            'The Memory grant is no longer available for execution.',
            409
          );
        }

        const historyScope = {
          ...workspaceHistory(dataRoot, input.workspaceId, context.caller),
          signal: context.signal,
        };
        return await runApprovedCommand(
          historyScope,
          { requestId: record.requestId, operation: 'memory.forget' },
          async (claimedGate, effect) => {
            await checkForgetIntent(claimedGate, actor);
            return effect(async () => {
              const path = `${intent.pageId}.md`;
              const producer = { kind: 'user' as const, id: userId };
              return withUserMemoryGate(dataRoot, userId, async () => {
                const loaded = await loadExistingUserMemoryAsync(
                  dataRoot,
                  userId,
                  context.caller,
                  context.signal
                );
                if (!loaded || loaded.notebookRevision !== intent.notebookRevision) {
                  throw new NotebookError('conflict', loaded?.notebookRevision);
                }
                const baseFiles = (await loaded.notebook.readRevisionAsync(intent.notebookRevision))
                  .files;
                const current = baseFiles[path];
                if (current === undefined || sha256Digest(current) !== intent.digest) {
                  throw new NotebookError('conflict');
                }
                const { changed: navChanges } = stripSuppressedNavigationLinks(
                  baseFiles,
                  new Set([intent.pageId])
                );
                const candidateFiles: Record<string, string> = { ...baseFiles, ...navChanges };
                delete candidateFiles[path];
                const rawSources = await loaded.notebook.readSourcePointersAsync(
                  intent.notebookRevision
                );
                const pointers = await decodeUserSourcePointers({
                  userId,
                  knowledgeBaseId: loaded.knowledgeBaseId,
                  scopeSchemaText: loaded.scopeSchemaText,
                  rawSources,
                });
                await validateMemoryCandidate({
                  userId,
                  loaded,
                  baseFiles,
                  candidateFiles,
                  pointers,
                  signal: context.signal,
                });
                const inputDigest = `sha256:${sha256CanonicalJson(forgetSemanticInput)}`;
                const candidateRevision = await loaded.notebook.prepareAsync({
                  baseRevision: intent.notebookRevision,
                  changes: { [path]: null, ...navChanges },
                  metadata: {
                    summary: 'Forget personal Memory; Git history retained',
                    producer,
                    authority: {
                      kind: 'direct',
                      instructionReference: `memory.forget:${intent.requestId}`,
                    },
                    changeRequest: { requestId: intent.requestId, inputDigest },
                    sourceReferences: [],
                    externallyInfluenced: await resolveInheritedNotebookInfluenceAsync(
                      loaded.notebook,
                      intent.notebookRevision,
                      { actorRef: producer, ingress: context.ingress }
                    ),
                  },
                });
                await loaded.notebook.verifyCandidateForPublishAsync({
                  baseRevision: intent.notebookRevision,
                  candidateRevision,
                });
                await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);
                const committed = await getCoreStorageClient(dataRoot).write(
                  userTarget(dataRoot, userId),
                  userNotebookStorageOperations.ops.suppressPages,
                  {
                    userId,
                    caller: context.caller,
                    requestId: intent.requestId,
                    actor: producer,
                    responseId: candidateRevision,
                    pages: [forgetPageInput],
                    expectedHead: {
                      knowledgeBaseId: loaded.knowledgeBaseId,
                      notebookCommit: intent.notebookRevision,
                    },
                    nextHead: {
                      knowledgeBaseId: loaded.knowledgeBaseId,
                      notebookCommit: candidateRevision,
                    },
                    semanticInput: forgetSemanticInput,
                  },
                  { signal: context.signal }
                );
                if (!committed.replayed) {
                  await loaded.notebook
                    .syncPublishedRefAsync(committed.value.head.notebookCommit)
                    .catch(() => undefined);
                }
                return MemoryPublicationSchema.parse({
                  outcome: 'published',
                  ownerScope: intent.ownerScope,
                  baseRevision: intent.notebookRevision,
                  notebookRevision: committed.value.notebookRevision,
                  changedPageIds: [intent.pageId],
                  receiptRef: {
                    operation: 'memory.forget',
                    requestId: intent.requestId,
                    ownerScope: intent.ownerScope,
                  },
                });
              });
            });
          }
        );
      } catch (error) {
        mapMemoryError(error);
      }
    },
  };
}

/**
 * Directly forgets one User Memory page for its signed-in person after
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
    if (context.actorRef.kind !== 'user') {
      throw new OperationError(
        'human_review_required',
        'A signed-in person must forget a Memory page.',
        403
      );
    }
    const userId = requireSelfUserId(context);
    const ownerScope = { kind: 'user' as const, userId };
    const path = pathForPageId(input.pageId);
    if (isNavigationFile(path)) {
      throw new OperationError('invalid_request', 'Navigation pages cannot be forgotten.', 400);
    }
    const producer = { kind: 'user' as const, id: userId };
    const semanticInput = {
      userId,
      pageId: input.pageId,
      baseRevision: input.baseRevision,
      confirmationDigest: input.confirmationDigest ?? null,
    };

    return await withUserMemoryGate(dataRoot, userId, async () => {
      const target = userTarget(dataRoot, userId);
      const replay = await getCoreStorageClient(dataRoot).findReplay(
        target,
        userNotebookStorageOperations.ops.suppressPages,
        {
          userId,
          caller: context.caller,
          requestId: input.requestId,
          actor: producer,
          pages: [
            {
              pageId: input.pageId,
              lastRevision: input.baseRevision,
              pageDigest: sha256Digest(''),
              sourceReferences: [],
            },
          ],
          semanticInput,
        },
        { signal: context.signal }
      );
      if (replay) {
        return MemoryPublicationSchema.parse({
          outcome: 'published',
          ownerScope,
          baseRevision: input.baseRevision,
          notebookRevision: replay.value.notebookRevision,
          changedPageIds: [input.pageId],
          receiptRef: {
            operation: 'memory.forget',
            requestId: input.requestId,
            ownerScope,
          },
        });
      }

      const loaded = await loadExistingUserMemoryAsync(
        dataRoot,
        userId,
        context.caller,
        context.signal
      );
      if (!loaded) {
        throw new OperationError('not_found', 'Memory page not found.', 404);
      }
      const existingSuppressions = indexActiveSuppressions(
        'user',
        await readMemorySuppressionsAsync(dataRoot, userId, context.caller, context.signal)
      );
      if (existingSuppressions.suppressedPageIds.has(input.pageId)) {
        throw new MemoryPageUnavailableError();
      }
      await loaded.notebook.assertPublishedAncestryAsync(input.baseRevision);
      const [baseFiles, headFiles] = await Promise.all([
        loaded.notebook.readContentAsync(input.baseRevision),
        loaded.notebook.readContentAsync(loaded.notebookRevision),
      ]);
      const baseBytes = baseFiles[path];
      const headBytes = headFiles[path];
      if (baseBytes === undefined || headBytes === undefined) {
        throw new OperationError('not_found', 'Memory page not found.', 404);
      }
      if (baseBytes !== headBytes) {
        throw new NotebookError('conflict', loaded.notebookRevision);
      }

      const pageDigest = sha256Digest(headBytes);
      const impact = computeSuppressionImpact({
        action: 'memory.forget',
        pageId: input.pageId,
        lastRevision: loaded.notebookRevision,
        pageDigest,
        files: headFiles,
        pageScopeId: `page/user/${userId}/${loaded.knowledgeBaseId}`,
      });
      if (input.confirmationDigest !== impact.confirmationDigest) {
        throw suppressionConfirmationRequiredError(impact);
      }

      const candidateFiles: Record<string, string> = {
        ...headFiles,
        ...impact.navigationChanges,
      };
      delete candidateFiles[path];
      const rawSources = await loaded.notebook.readSourcePointersAsync(loaded.notebookRevision);
      const pointers = await decodeUserSourcePointers({
        userId,
        knowledgeBaseId: loaded.knowledgeBaseId,
        scopeSchemaText: loaded.scopeSchemaText,
        rawSources,
      });
      await validateMemoryCandidate({
        userId,
        loaded,
        baseFiles: headFiles,
        candidateFiles,
        pointers,
        signal: context.signal,
      });

      const parsed = parseOkfDocument({ path, content: headBytes });
      const sourceReferences = parsed.ok ? (extractOkfSourceReferences(parsed.document) ?? []) : [];
      const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
      const candidateRevision = await loaded.notebook.prepareAsync({
        baseRevision: loaded.notebookRevision,
        changes: { [path]: null, ...impact.navigationChanges },
        metadata: {
          summary: 'Forget personal Memory; Git history retained',
          producer,
          authority: {
            kind: 'direct',
            instructionReference: `memory.forget:${input.requestId}`,
          },
          changeRequest: {
            requestId: input.requestId,
            inputDigest,
          },
          sourceReferences: [],
          externallyInfluenced: false,
        },
      });
      await loaded.notebook.verifyCandidateForPublishAsync({
        baseRevision: loaded.notebookRevision,
        candidateRevision,
      });
      await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);

      const committed = await getCoreStorageClient(dataRoot).write(
        target,
        userNotebookStorageOperations.ops.suppressPages,
        {
          userId,
          caller: context.caller,
          requestId: input.requestId,
          actor: producer,
          responseId: candidateRevision,
          pages: [
            {
              pageId: input.pageId,
              lastRevision: loaded.notebookRevision,
              pageDigest,
              sourceReferences,
            },
          ],
          expectedHead: {
            knowledgeBaseId: loaded.knowledgeBaseId,
            notebookCommit: loaded.notebookRevision,
          },
          nextHead: {
            knowledgeBaseId: loaded.knowledgeBaseId,
            notebookCommit: candidateRevision,
          },
          semanticInput,
        },
        { signal: context.signal }
      );
      if (!committed.replayed) {
        await loaded.notebook
          .syncPublishedRefAsync(committed.value.head.notebookCommit)
          .catch(() => undefined);
      }
      return MemoryPublicationSchema.parse({
        outcome: 'published',
        ownerScope,
        baseRevision: loaded.notebookRevision,
        notebookRevision: committed.value.notebookRevision,
        changedPageIds: [input.pageId],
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
