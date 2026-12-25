import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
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
import { parseRecordEnvelope, RecordEnvelopeSchema } from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  KnowledgeContentReferenceSchema,
  KnowledgeSourceIdSchema,
  UserIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { STORAGE_LIMITS } from '@openkit/storage';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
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
  fileWorkerAppendTextDurable,
  fileWorkerExists,
  fileWorkerParseScopeSchema,
  fileWorkerReadJsonlDir,
  fileWorkerReadNotebookPages,
  fileWorkerReadText,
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
  type UserMemoryEvidenceReadOutput,
  userMemoryStorageOperations,
} from '../storage-operations/knowledge.js';
import { pageBytesContainCredentialPattern } from './credential-review.js';
import {
  type ControlUserMemoryProposal,
  type ControlUserMemoryProposalState,
  deriveKnowledgeSourceId,
  knowledgeProposalId,
  type UserMemoryProposalReviewRecord,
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

const SUPPRESSION_REQUIRED_FEATURES = ['openkit.memory-suppression.v1'] as const;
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

const SuppressionPayloadSchema = z.object({
  pageId: z.string().min(1),
  lastRevision: z.string().regex(/^[a-f0-9]{64}$/),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  sourceFingerprints: z.array(MemorySourceFingerprintSchema),
  actorId: UserIdSchema,
});

const SuppressionEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  recordType: z.literal('memory-suppression'),
  id: z.uuid(),
  ownerScope: z.literal('user'),
  lineage: z
    .object({ userId: UserIdSchema, knowledgeId: z.string().min(1), requestId: z.uuid() })
    .strict(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  redactionLevel: z.literal('none'),
  sensitivity: z.literal('confidential'),
  requiredFeatures: z.tuple([z.literal(SUPPRESSION_REQUIRED_FEATURES[0])]),
  extensions: z.object({}),
  payload: SuppressionPayloadSchema,
});

type MemorySuppressionRecord = z.infer<typeof SuppressionEnvelopeSchema>;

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

function userScopeSchemaPath(dataRoot: string, userId: string): string {
  return join(userMemoryRoot(dataRoot, userId), 'schema', 'scope-schema.yaml');
}

function suppressionPayloadDigest(payload: z.infer<typeof SuppressionPayloadSchema>): string {
  return sha256Digest(JSON.stringify(payload));
}

export async function readMemorySuppressionsAsync(
  notebookRoot: string,
  userId: string,
  signal?: AbortSignal
): Promise<readonly MemorySuppressionRecord[]> {
  try {
    const files = await fileWorkerReadJsonlDir(
      {
        parentDir: notebookRoot,
        dir: join(notebookRoot, 'observations'),
        filePattern: '^\\d{6}\\.jsonl$',
      },
      signal
    );
    const rows: MemorySuppressionRecord[] = [];
    const requests = new Set<string>();
    const pageIds = new Set<string>();
    for (const file of files) {
      for (const line of file.text.split('\n')) {
        if (line.length === 0) continue;
        const raw: unknown = JSON.parse(line);
        const envelope = parseRecordEnvelope(raw, {
          supportedFeatures: SUPPRESSION_REQUIRED_FEATURES,
        });
        const row = SuppressionEnvelopeSchema.parse(envelope);
        validateNotebookFiles({ [`${row.payload.pageId}.md`]: '' }, true);
        if (
          row.lineage.userId !== userId ||
          row.payload.actorId !== userId ||
          row.lineage.knowledgeId !== row.payload.pageId ||
          row.lineage.requestId !== row.id ||
          row.createdAt !== row.updatedAt ||
          row.contentDigest !== suppressionPayloadDigest(row.payload) ||
          row.createdAt.slice(0, 7).replace('-', '') !== file.name.slice(0, 6)
        ) {
          throw new Error('Invalid suppression evidence.');
        }
        if (requests.has(row.id) || pageIds.has(row.payload.pageId)) {
          throw new Error('Contradictory suppression history.');
        }
        requests.add(row.id);
        pageIds.add(row.payload.pageId);
        rows.push(row);
      }
    }
    return rows;
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

async function appendMemorySuppressionAsync(
  notebookRoot: string,
  input: {
    readonly userId: string;
    readonly requestId: string;
    readonly pageId: string;
    readonly lastRevision: string;
    readonly digest: string;
    readonly actorId: string;
    readonly sourceFingerprints: readonly string[];
  },
  signal?: AbortSignal
): Promise<MemorySuppressionRecord> {
  try {
    const payload = SuppressionPayloadSchema.strict().parse({
      pageId: input.pageId,
      lastRevision: input.lastRevision,
      digest: input.digest,
      sourceFingerprints: [...input.sourceFingerprints],
      actorId: input.actorId,
    });
    validateNotebookFiles({ [`${payload.pageId}.md`]: '' }, true);
    const now = new Date().toISOString();
    const row = SuppressionEnvelopeSchema.strict().parse(
      RecordEnvelopeSchema.parse({
        schemaVersion: 1,
        recordType: 'memory-suppression',
        id: input.requestId,
        ownerScope: 'user',
        lineage: {
          userId: input.userId,
          knowledgeId: payload.pageId,
          requestId: input.requestId,
        },
        createdAt: now,
        updatedAt: now,
        contentDigest: suppressionPayloadDigest(payload),
        redactionLevel: 'none',
        sensitivity: 'confidential',
        requiredFeatures: [...SUPPRESSION_REQUIRED_FEATURES],
        extensions: {},
        payload,
      })
    );
    await fileWorkerAppendTextDurable(
      {
        parentDir: notebookRoot,
        dir: join(notebookRoot, 'observations'),
        fileName: `${now.slice(0, 7).replace('-', '')}.jsonl`,
        text: `${JSON.stringify(row)}\n`,
      },
      signal
    );
    return row;
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
}

async function assertPagesNotSuppressedAsync(
  notebookRoot: string,
  userId: string,
  paths: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  const suppressed = new Set(
    (await readMemorySuppressionsAsync(notebookRoot, userId, signal)).map(
      ({ payload }) => `${payload.pageId}.md`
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
    readonly priorAdmissionRequestId?: string;
    readonly proposalId?: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<UserMemoryEvidenceReadOutput> {
  const target = userTarget(dataRoot, userId);
  return getCoreStorageClient(dataRoot).read(
    target,
    userMemoryStorageOperations.ops.evidenceRead,
    {
      userId,
      caller,
      ...(options?.priorAdmissionRequestId
        ? { priorAdmissionRequestId: options.priorAdmissionRequestId }
        : {}),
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
  evidence: UserMemoryEvidenceReadOutput,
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
  memoryRoot: string,
  userId: string,
  pages: Readonly<Record<string, string>>,
  pointers: ReadonlyMap<string, SourcePointer>,
  signal?: AbortSignal
): Promise<boolean> {
  const forgotten = new Set(
    (await readMemorySuppressionsAsync(memoryRoot, userId, signal)).flatMap(
      ({ payload }) => payload.sourceFingerprints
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
  readonly evidence: UserMemoryEvidenceReadOutput;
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
    if (evidence.initialized || evidence.captures.length > 0) {
      throw new NotebookError('recovery_required');
    }
    return null;
  }
  const repoPath = userNotebookRepoPath(dataRoot, userId);
  const isEmpty = !evidence.head && !evidence.initialized && evidence.captures.length === 0;
  // The first start stopped before the database knew of it, so this person has no Memory yet.
  if (isEmpty && (await new KnowledgeNotebook({ repositoryPath: repoPath }).isUnfinishedStart()))
    return null;
  if (!(await pathExists(repoPath, signal))) {
    throw new NotebookError('recovery_required');
  }
  if (!evidence.head || !evidence.headRevision) {
    throw new NotebookError('recovery_required');
  }
  const knowledgeBaseId = await readUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal);
  if (!knowledgeBaseId || evidence.head.knowledgeBaseId !== knowledgeBaseId) {
    throw new NotebookError('recovery_required');
  }
  const notebookRevision = evidence.headRevision;
  const notebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: notebookRevision,
  });
  const scopeSchemaText = await notebook.readScopeSchemaAsync(notebookRevision);
  if (!(await fileWorkerParseScopeSchema(scopeSchemaText, signal)).ok) {
    throw new NotebookError('recovery_required');
  }
  for (const acceptedRevision of evidence.acceptedProposalRevisions) {
    await assertRevisionInHeadAncestryAsync(notebook, acceptedRevision);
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
  if (evidence.initialized || evidence.captures.length > 0) {
    throw new NotebookError('recovery_required');
  }
  const knowledgeBaseId = await ensureUserConfigKnowledgeBaseIdAsync(dataRoot, userId, signal);
  const schemaPath = userScopeSchemaPath(dataRoot, userId);
  const scopeSchemaText = createDefaultScopeKnowledgeSchemaText(new Date().toISOString());
  await fileWorkerWriteAtomic(schemaPath, scopeSchemaText, { signal });

  const repoPath = userNotebookRepoPath(dataRoot, userId);
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  const initRequestId = randomUUID();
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

  const target = userTarget(dataRoot, userId);
  const initializedHead = await getCoreStorageClient(dataRoot).write(
    target,
    userMemoryStorageOperations.ops.headInit,
    {
      userId,
      caller,
      knowledgeBaseId,
      requestId: initRequestId,
      notebookCommit: revision,
      instructionReference,
      inputDigest,
    },
    { signal }
  );
  const selectedRevision = initializedHead.value.head.notebookCommit;
  const selectedNotebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision,
  });
  await selectedNotebook.syncPublishedRefAsync(selectedRevision).catch(() => undefined);
  return {
    memoryRoot,
    notebook: selectedNotebook,
    knowledgeBaseId: initializedHead.value.head.knowledgeBaseId,
    scopeSchemaText,
    notebookRevision: selectedRevision,
    evidence: {
      ...evidence,
      initialized: true,
      head: initializedHead.value.head,
      headRevision: selectedRevision,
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
      (await readMemorySuppressionsAsync(loaded.memoryRoot, actor.userId)).some(
        (row) => row.payload.pageId === intent.pageId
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

/**
 * Verifies the optional post-commit `reviews/<proposalId>.json` projection when present.
 * An absent file or stale prefix of SQLite's committed Reviews is always valid (SQLite decides);
 * a corrupt, contradictory, or uncommitted isolated Review file refuses with `recovery_required`.
 */
async function assertOptionalReviewFileConsistentAsync(
  reviewFilePath: string,
  userId: string,
  proposalId: string,
  committedReviews: readonly UserMemoryProposalReviewRecord[],
  signal?: AbortSignal
): Promise<void> {
  const reviewRead = await fileWorkerReadText(reviewFilePath, { optional: true, signal });
  if (!reviewRead.exists || reviewRead.text === null) {
    return;
  }
  let parsed: {
    readonly ownerScope: { readonly kind: 'user'; readonly userId: string };
    readonly proposalId: string;
    readonly decisions: readonly z.infer<typeof MemoryNotebookReviewSchema>[];
  };
  try {
    parsed = z
      .object({
        ownerScope: z.object({ kind: z.literal('user'), userId: z.string() }).strict(),
        proposalId: z.string(),
        decisions: z.array(MemoryNotebookReviewSchema),
      })
      .strict()
      .parse(JSON.parse(reviewRead.text));
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
  if (
    parsed.proposalId !== proposalId ||
    parsed.ownerScope.userId !== userId ||
    parsed.decisions.length > committedReviews.length
  ) {
    throw new NotebookError('recovery_required');
  }
  for (let i = 0; i < parsed.decisions.length; i += 1) {
    if (!isDeepStrictEqual(parsed.decisions[i], committedReviews[i])) {
      throw new NotebookError('recovery_required');
    }
  }
}

async function hasOrphanProposalArtifactsAsync(
  memoryRoot: string,
  proposalId: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (await pathExists(join(memoryRoot, 'proposals', `${proposalId}.md`), signal)) return true;
  if (await pathExists(join(memoryRoot, 'reviews', `${proposalId}.json`), signal)) return true;
  const repoPath = join(memoryRoot, 'notebook.git');
  if (await pathExists(repoPath, signal)) {
    const nb = new KnowledgeNotebook({ repositoryPath: repoPath });
    try {
      await nb.retainedCandidateAsync(proposalId);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function verifyProposalContentAndGitAsync(input: {
  readonly loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>;
  readonly userId: string;
  readonly proposalState: ControlUserMemoryProposalState;
  readonly headCommit: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly reviewFilePath: string;
  readonly paths: readonly string[];
  readonly changes: readonly { readonly path: string; readonly content: string | null }[];
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
}> {
  const { loaded, userId, proposalState, headCommit, signal } = input;
  const { proposal, reviews } = proposalState;
  const proposalFilePath = join(loaded.memoryRoot, 'proposals', `${proposal.proposalId}.md`);
  const proposalRead = await fileWorkerReadText(proposalFilePath, { optional: true, signal });
  if (!proposalRead.exists || proposalRead.text === null) {
    throw new NotebookError('recovery_required');
  }
  const bytes = proposalRead.text;
  if (sha256Digest(bytes) !== proposal.proposalDigest) {
    throw new NotebookError('recovery_required');
  }
  const header = /^---\n([\s\S]*?)\n---\n/.exec(bytes);
  if (!header) throw new NotebookError('recovery_required');
  const meta = parseYaml(header[1]!) as Record<string, unknown>;
  if (meta.type !== 'proposal' || meta.review_required !== true) {
    throw new NotebookError('recovery_required');
  }

  const repoPath = join(loaded.memoryRoot, 'notebook.git');
  const pinnedNotebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: headCommit,
  });
  let retained: Awaited<ReturnType<KnowledgeNotebook['retainedCandidateAsync']>>;
  let candidate: Awaited<ReturnType<KnowledgeNotebook['readRevisionAsync']>>;
  let base: Awaited<ReturnType<KnowledgeNotebook['readRevisionAsync']>>;
  try {
    retained = await pinnedNotebook.retainedCandidateAsync(proposal.proposalId);
    candidate = await pinnedNotebook.readRevisionAsync(proposal.candidateRevision);
    base = await pinnedNotebook.readRevisionAsync(proposal.baseRevision);
  } catch (error) {
    throw new NotebookError('recovery_required', undefined, undefined, undefined, { cause: error });
  }
  if (
    retained.revision !== proposal.candidateRevision ||
    candidate.revision !== proposal.candidateRevision ||
    candidate.parentRevision !== proposal.baseRevision ||
    candidate.metadata.authority.kind !== 'proposal' ||
    candidate.metadata.authority.proposalId !== proposal.proposalId ||
    candidate.metadata.changeRequest.requestId !== proposal.draftRequestId ||
    !isDeepStrictEqual(candidate.metadata.producer, proposal.producer) ||
    !isDeepStrictEqual(candidate.metadata.sourceReferences, proposal.sourceReferences) ||
    candidate.metadata.summary !== proposal.rationale
  ) {
    throw new NotebookError('recovery_required');
  }
  const paths = [...new Set([...Object.keys(base.files), ...Object.keys(candidate.files)])]
    .filter((path) => base.files[path] !== candidate.files[path])
    .sort();
  const changes = paths.map((path) => ({ path, content: candidate.files[path] ?? null }));
  const changedPageIds = paths.map((path) => path.slice(0, -3));
  const targetAbsentAtDecision =
    changes.length === 1 ? base.files[changes[0]!.path] === undefined : null;
  if (
    !isDeepStrictEqual(changedPageIds, proposal.changedPageIds) ||
    digestProposalChanges(changes) !== proposal.contentDigest ||
    targetAbsentAtDecision !== proposal.targetAbsentAtDecision
  ) {
    throw new NotebookError('recovery_required');
  }

  const reviewFilePath = join(loaded.memoryRoot, 'reviews', `${proposal.proposalId}.json`);
  await assertOptionalReviewFileConsistentAsync(
    reviewFilePath,
    userId,
    proposal.proposalId,
    reviews,
    signal
  );

  if (reviews.some((entry) => entry.decision === 'accepted')) {
    await assertRevisionInHeadAncestryAsync(pinnedNotebook, proposal.candidateRevision);
    await verifyPublishedGitRevisionAsync(pinnedNotebook, proposal.candidateRevision, {
      proposalId: proposal.proposalId,
      baseRevision: proposal.baseRevision,
      producer: proposal.producer,
      sourceReferences: proposal.sourceReferences,
    });
  }

  return {
    reviewFilePath,
    paths,
    changes,
    baseFiles: base.files,
    candidateFiles: candidate.files,
  };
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
  readonly loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>;
  readonly userId: string;
  readonly baseRevision: string;
  readonly baseFiles: Readonly<Record<string, string>>;
  readonly candidateFiles: Readonly<Record<string, string>>;
  readonly changedPaths: readonly string[];
  readonly sourceReferences: readonly string[];
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const {
    loaded,
    userId,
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
  if (
    changedPaths.some((path) => ['index.md', 'log.md'].includes(basename(path))) &&
    (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, signal)).length > 0
  ) {
    throw new NotebookError('invalid_request');
  }
  await assertPagesNotSuppressedAsync(loaded.memoryRoot, userId, changedPaths, signal);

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
  if (await citesForgottenSource(loaded.memoryRoot, userId, changedPages, pointers, signal)) {
    throw new NotebookError('invalid_request', undefined, ['source_not_available']);
  }
  await validateMemoryCandidate({ userId, loaded, baseFiles, candidateFiles, pointers, signal });
}

function digestProposalChanges(
  changes: ReadonlyArray<{ readonly path: string; readonly content: string | null }>
): string {
  return sha256Digest(JSON.stringify(changes));
}

function formatUserProposalMarkdown(createdAt: string, summary: string): string {
  return [
    '---',
    'type: "proposal"',
    'review_required: true',
    `created_at: ${JSON.stringify(createdAt)}`,
    '---',
    summary,
    '',
  ].join('\n');
}

function projectUserProposalDecisionResponse(
  proposal: ControlUserMemoryProposal,
  review: UserMemoryProposalReviewRecord,
  changes: readonly { readonly path: string; readonly content: string | null }[]
) {
  return MemoryProposalDecisionResponseSchema.parse({
    proposalId: proposal.proposalId,
    status: review.decision,
    review,
    application:
      review.decision === 'accepted'
        ? {
            changedPageIds: [...proposal.changedPageIds],
            contentDigest: proposal.contentDigest,
            present: changes.some(({ content }) => content !== null),
            notebookRevision: proposal.candidateRevision,
          }
        : null,
  });
}

/**
 * Owner helper to draft and commit one immutable User Memory Proposal:
 * prepares and retains immutable Git objects and Proposal Markdown first, then commits the
 * authoritative `user_memory_proposals` row, `knowledge.proposal.draft` Audit, and 7-day receipt
 * in one off-Main `user.sqlite` transaction (`CR-MEMORY-DECISION-1222`).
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
  readonly createdAt?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly contentDigest: string;
  readonly proposalState: ControlUserMemoryProposalState;
}> {
  const { dataRoot, userId, caller, requestId, baseRevision, changes, summary, producer, signal } =
    input;
  if (producer.kind !== 'agent' || producer.responsibleUserId !== userId) {
    throw new NotebookError('invalid_request');
  }
  const ownerScope = { kind: 'user' as const, userId };
  const proposalId = knowledgeProposalId(ownerScope, requestId);
  const submittedCount = Object.keys(changes).length;
  if (submittedCount === 0 || submittedCount > 256) {
    throw new NotebookError('invalid_request');
  }
  const sourceReferences = [...(input.sourceReferences ?? [])];
  const actor = { kind: 'user' as const, id: userId };

  return await withUserMemoryGate(dataRoot, userId, async () => {
    const target = userTarget(dataRoot, userId);
    const existingSnapshot = await getCoreStorageClient(dataRoot).read(
      target,
      userMemoryStorageOperations.ops.proposalRead,
      { userId, caller, proposalId },
      { signal }
    );
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (existingSnapshot.proposalState) {
      if (!loaded || !existingSnapshot.head) {
        throw new NotebookError('recovery_required');
      }
      const existingProposal = existingSnapshot.proposalState.proposal;
      // Verify original Markdown + Git evidence BEFORE returning replay or changed-input conflict.
      await verifyProposalContentAndGitAsync({
        loaded,
        userId,
        proposalState: existingSnapshot.proposalState,
        headCommit: existingSnapshot.head.notebookCommit,
        signal,
      });
      const repeatCreatedAt = input.createdAt ?? existingProposal.createdAt;
      const repeatProposalDigest = sha256Digest(
        formatUserProposalMarkdown(repeatCreatedAt, summary)
      );
      let repeatContentDigest: string;
      if (baseRevision === existingProposal.baseRevision) {
        const baseRev = await loaded.notebook.readRevisionAsync(baseRevision);
        const attributedRepeat: Record<string, string | null> = Object.create(null);
        for (const [path, content] of Object.entries(changes)) {
          attributedRepeat[path] =
            content === null
              ? null
              : attributedNotebookPageBytes(path, content, ownerScope, 'accepted', {
                  actor: producer,
                  at: repeatCreatedAt,
                  previousContent: baseRev.files[path] ?? null,
                });
        }
        const diff = computeUserProposalDiffFromBase(baseRev.files, attributedRepeat);
        repeatContentDigest = digestProposalChanges(diff.changeEntries);
      } else {
        const submittedEntries = Object.entries(changes)
          .sort(([left], [right]) => compareCodeUnits(left, right))
          .map(([path, content]) => ({ path, content: content ?? null }));
        repeatContentDigest = digestProposalChanges(submittedEntries);
      }
      const replay = await getCoreStorageClient(dataRoot).findReplay(
        target,
        userMemoryStorageOperations.ops.proposalDraftCommit,
        {
          userId,
          caller,
          requestId,
          actor,
          proposalId,
          semanticInput: {
            userId,
            proposalId,
            proposalDigest: repeatProposalDigest,
            baseRevision,
            candidateRevision: existingProposal.candidateRevision,
            contentDigest: repeatContentDigest,
            producer,
            sourceReferences,
            rationale: summary,
          },
        },
        { signal }
      );
      if (replay) {
        return {
          proposalId: replay.value.proposalState.proposal.proposalId,
          proposalDigest: replay.value.proposalState.proposal.proposalDigest,
          baseRevision: replay.value.proposalState.proposal.baseRevision,
          candidateRevision: replay.value.proposalState.proposal.candidateRevision,
          contentDigest: replay.value.proposalState.proposal.contentDigest,
          proposalState: replay.value.proposalState,
        };
      }
      throw new NotebookError('conflict');
    }

    if (!loaded || loaded.notebookRevision !== baseRevision) {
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
    const diff = computeUserProposalDiffFromBase(baseRev.files, attributedChanges);
    await validateUserProposalCandidateAsync({
      loaded,
      userId,
      baseRevision,
      baseFiles: baseRev.files,
      candidateFiles: diff.candidateFiles,
      changedPaths: diff.changedPaths,
      sourceReferences,
      signal,
    });

    const proposalDoc = formatUserProposalMarkdown(createdAt, summary);
    const proposalDigest = sha256Digest(proposalDoc);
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
    await loaded.notebook.retainCandidateAsync({ proposalId, candidateRevision });
    await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), signal);

    const proposalFilePath = join(loaded.memoryRoot, 'proposals', `${proposalId}.md`);
    await fileWorkerWriteAtomic(proposalFilePath, proposalDoc, { signal });

    const changedPageIds = diff.changedPaths.map((path) => path.slice(0, -3));
    const targetAbsentAtDecision =
      diff.changeEntries.length === 1
        ? baseRev.files[diff.changeEntries[0]!.path] === undefined
        : null;
    const controlProposal: ControlUserMemoryProposal = {
      userId,
      proposalId,
      draftRequestId: requestId,
      proposalDigest,
      baseRevision,
      candidateRevision,
      contentDigest,
      changedPageIds,
      targetAbsentAtDecision,
      producer,
      sourceReferences,
      rationale: summary,
      createdAt,
    };
    const semanticInput = {
      userId,
      proposalId,
      proposalDigest,
      baseRevision,
      candidateRevision,
      contentDigest,
      producer,
      sourceReferences,
      rationale: summary,
    };
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      userMemoryStorageOperations.ops.proposalDraftCommit,
      {
        userId,
        caller,
        requestId,
        actor,
        proposalId,
        proposal: controlProposal,
        semanticInput,
      },
      { signal }
    );
    return {
      proposalId,
      proposalDigest,
      baseRevision,
      candidateRevision,
      contentDigest,
      proposalState: committed.value.proposalState,
    };
  });
}

/**
 * Owner helper to list User Memory Proposals and their ordered append-only decision lists
 * directly from `user.sqlite` (verified against Git and Markdown; no Review file required).
 */
export async function listUserMemoryProposalsAsync(input: {
  readonly dataRoot: string;
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly headRevision: string | null;
  readonly proposals: readonly {
    readonly proposal: ControlUserMemoryProposal;
    readonly reviews: readonly UserMemoryProposalReviewRecord[];
    readonly status: 'pending' | 'accepted' | 'rejected' | 'deferred';
  }[];
}> {
  try {
    const { dataRoot, userId, caller, signal } = input;
    const dbExists = await pathExists(userDbPath(dataRoot, userId), signal);
    if (!dbExists) {
      return { headRevision: null, proposals: [] };
    }
    const listed = await getCoreStorageClient(dataRoot).read(
      userTarget(dataRoot, userId),
      userMemoryStorageOperations.ops.proposalList,
      { userId, caller },
      { signal }
    );
    if (listed.proposals.length === 0) {
      return { headRevision: listed.head?.notebookCommit ?? null, proposals: [] };
    }
    if (!listed.head) {
      throw new NotebookError('recovery_required');
    }
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (!loaded || loaded.notebookRevision !== listed.head.notebookCommit) {
      throw new NotebookError('recovery_required');
    }
    const results = [];
    for (const entry of listed.proposals) {
      await verifyProposalContentAndGitAsync({
        loaded,
        userId,
        proposalState: entry,
        headCommit: listed.head.notebookCommit,
        signal,
      });
      const latest = entry.reviews.at(-1);
      results.push({
        proposal: entry.proposal,
        reviews: entry.reviews,
        status: latest ? latest.decision : ('pending' as const),
      });
    }
    return {
      headRevision: listed.head.notebookCommit,
      proposals: results,
    };
  } catch (error) {
    mapMemoryError(error);
  }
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
  const { ops } = userMemoryStorageOperations;
  const commitOp = {
    'knowledge.notebook.create': ops.createCommit,
    'knowledge.notebook.update': ops.updateCommit,
    'knowledge.notebook.delete': ops.deleteCommit,
    'knowledge.notebook.restore': ops.restoreCommit,
    'knowledge.notebook.maintain': ops.maintainCommit,
  }[operation];
  const { delegation } = input;
  const producer: ActorRef = delegation ? context.actorRef : { kind: 'user', id: userId };
  const authority: NotebookCommitMetadata['authority'] = delegation?.authority ?? {
    kind: 'direct',
    instructionReference: `${operation}:${requestId}`,
  };

  return withUserMemoryGate(dataRoot, userId, async () => {
    const target = userTarget(dataRoot, userId);
    const replay = await getCoreStorageClient(dataRoot).findReplay(
      target,
      commitOp,
      {
        userId,
        caller: context.caller,
        requestId,
        actor: producer,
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
      const revision = replay.value.responseId;
      const pinnedNotebook = new KnowledgeNotebook({
        repositoryPath: userNotebookRepoPath(dataRoot, userId),
        selectedRevision: replay.value.headRevision,
      });
      await assertRevisionInHeadAncestryAsync(pinnedNotebook, revision);
      await pinnedNotebook.syncPublishedRefAsync(replay.value.headRevision).catch(() => undefined);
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
          loaded.memoryRoot,
          userId,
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
      await assertPagesNotSuppressedAsync(loaded.memoryRoot, userId, changedPaths, context.signal);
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
      if (!memoryPageFacts(path, normalized)) {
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
        loaded.memoryRoot,
        userId,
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

    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      commitOp,
      {
        userId,
        caller: context.caller,
        requestId,
        actor: producer,
        responseId: candidateRevision,
        committedRevision: candidateRevision,
        expectedBaseRevision: baseRevision,
        sourceReferences,
        summary: `${operation} committed.`,
        semanticInput,
      },
      { signal: context.signal }
    );
    await loaded.notebook
      .syncPublishedRefAsync(committed.value.headRevision)
      .catch(() => undefined);

    const committedChangedPaths = diffNotebookContentPaths(baseFiles, candidateFiles);
    return {
      baseRevision: committed.value.baseRevision ?? baseRevision,
      notebookRevision: committed.value.responseId,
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
    revision: string,
    paths: readonly string[],
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>> {
    await assertPagesNotSuppressedAsync(loaded.memoryRoot, userId, paths, signal);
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
        const sources = extractOkfSourceReferences(page.document);
        if (
          sources?.length ||
          (sources === null && Object.hasOwn(page.document.frontmatter, 'sources'))
        ) {
          throw new MemoryPageUnavailableError();
        }
      } else {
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
    await assertPagesNotSuppressedAsync(loaded.memoryRoot, userId, paths, signal);
    return files;
  }

  async function computeHistoryDiffAsync(
    loaded: NonNullable<Awaited<ReturnType<typeof loadExistingUserMemoryAsync>>>,
    userId: string,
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
      input.baseRevision,
      paths.filter((path) => Object.hasOwn(baseEntries, path)),
      signal
    );
    const after = await readMemoryHistoryPagesOffMain(
      loaded,
      userId,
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
    signal?: AbortSignal
  ) {
    if (!/^kp_[a-f0-9]{64}$/.test(proposalId)) {
      throw new NotebookError('invalid_request');
    }
    const dbExists = await pathExists(userDbPath(dataRoot, userId), signal);
    const memoryRoot = userMemoryRoot(dataRoot, userId);
    if (!dbExists) {
      if (await hasOrphanProposalArtifactsAsync(memoryRoot, proposalId, signal)) {
        throw new NotebookError('recovery_required');
      }
      throw new OperationError('not_found', 'Memory Proposal not found.', 404);
    }
    const snapshot = await getCoreStorageClient(dataRoot).read(
      userTarget(dataRoot, userId),
      userMemoryStorageOperations.ops.proposalRead,
      { userId, caller, proposalId },
      { signal }
    );
    if (!snapshot.proposalState) {
      if (await hasOrphanProposalArtifactsAsync(memoryRoot, proposalId, signal)) {
        throw new NotebookError('recovery_required');
      }
      throw new OperationError('not_found', 'Memory Proposal not found.', 404);
    }
    if (!snapshot.head) {
      throw new NotebookError('recovery_required');
    }
    const loaded = await loadExistingUserMemoryAsync(dataRoot, userId, caller, signal);
    if (!loaded || loaded.notebookRevision !== snapshot.head.notebookCommit) {
      throw new NotebookError('recovery_required');
    }
    const verified = await verifyProposalContentAndGitAsync({
      loaded,
      userId,
      proposalState: snapshot.proposalState,
      headCommit: snapshot.head.notebookCommit,
      signal,
    });
    if (
      verified.paths.some((path) => ['index.md', 'log.md'].includes(basename(path))) &&
      (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, signal)).length > 0
    ) {
      throw new NotebookError('invalid_request');
    }
    await assertPagesNotSuppressedAsync(loaded.memoryRoot, userId, verified.paths, signal);
    const latest = snapshot.proposalState.reviews.at(-1);
    const status: 'pending' | 'accepted' | 'rejected' | 'deferred' = latest
      ? latest.decision
      : 'pending';
    return {
      loaded,
      head: snapshot.head,
      proposal: snapshot.proposalState.proposal,
      proposalDigest: snapshot.proposalState.proposal.proposalDigest,
      status,
      reviews: snapshot.proposalState.reviews,
      reviewFilePath: verified.reviewFilePath,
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
    signal?: AbortSignal
  ): Promise<void> {
    const { baseFiles, candidateFiles, loaded, paths, proposal, status } = selected;
    const { knowledgeBaseId, memoryRoot, notebook, scopeSchemaText } = loaded;
    if (status !== 'accepted')
      await assertPagesNotSuppressedAsync(memoryRoot, userId, Object.keys(baseFiles), signal);
    const rawSources = await notebook.readSourcePointersAsync(proposal.candidateRevision);
    const pointers = await decodeUserSourcePointers({
      userId,
      knowledgeBaseId,
      scopeSchemaText,
      rawSources,
    });
    const pages = filesAt(candidateFiles, paths);
    if (await citesForgottenSource(memoryRoot, userId, pages, pointers, signal))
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
          (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, context.signal)).map(
            ({ payload }) => payload.pageId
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
          (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, context.signal)).some(
            (row) => row.payload.pageId === input.pageId
          )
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
        const producer = { kind: 'user' as const, id: userId };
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
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            target,
            userMemoryStorageOperations.ops.createCommit,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: { kind: 'user', id: userId },
              semanticInput,
            },
            { signal: context.signal }
          );
          if (replay) {
            const revision = replay.value.responseId;
            await assertPagesNotSuppressedAsync(memoryRoot, userId, [path], context.signal);
            const repoPath = userNotebookRepoPath(dataRoot, userId);
            const notebook = new KnowledgeNotebook({
              repositoryPath: repoPath,
              selectedRevision: replay.value.headRevision,
            });
            await assertRevisionInHeadAncestryAsync(notebook, revision);
            await notebook.syncPublishedRefAsync(replay.value.headRevision).catch(() => undefined);
            await verifyPublishedGitRevisionAsync(notebook, revision, {
              requestId: input.requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer: { kind: 'user', id: userId },
              authority: {
                kind: 'direct',
                instructionReference: `knowledge.notebook.create:${input.requestId}`,
              },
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
          if (evidence.initialized)
            throw new NotebookError(dirExists ? 'conflict' : 'recovery_required');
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

          const schemaPath = userScopeSchemaPath(dataRoot, userId);
          await fileWorkerWriteAtomic(schemaPath, scopeSchemaText, { signal: context.signal });

          const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.notebook.create:${input.requestId}`,
          };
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

          const committed = await getCoreStorageClient(dataRoot).write(
            target,
            userMemoryStorageOperations.ops.createCommit,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              responseId: revision,
              committedRevision: revision,
              knowledgeBaseId,
              expectedBaseRevision: null,
              sourceReferences: [],
              summary: 'User Memory page created.',
              semanticInput,
            },
            { signal: context.signal }
          );
          await new KnowledgeNotebook({
            repositoryPath: repoPath,
            selectedRevision: committed.value.headRevision,
          })
            .syncPublishedRefAsync(committed.value.headRevision)
            .catch(() => undefined);

          return MemoryPublicationSchema.parse({
            outcome: 'published',
            ownerScope,
            baseRevision: null,
            notebookRevision: committed.value.responseId,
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
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            target,
            userMemoryStorageOperations.ops.sourceRegisterCommit,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: { kind: 'user', id: userId },
              responseId: sourceId,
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
            if (!loaded || !replay.value.committedRevision) {
              throw new NotebookError('recovery_required');
            }
            const pinnedNotebook = new KnowledgeNotebook({
              repositoryPath: userNotebookRepoPath(dataRoot, userId),
              selectedRevision: replay.value.headRevision,
            });
            await assertRevisionInHeadAncestryAsync(pinnedNotebook, replay.value.committedRevision);
            await pinnedNotebook
              .syncPublishedRefAsync(replay.value.headRevision)
              .catch(() => undefined);
            await verifyPublishedGitRevisionAsync(pinnedNotebook, replay.value.committedRevision, {
              requestId: input.requestId,
              inputDigest: `sha256:${sha256CanonicalJson(semanticInput)}`,
              producer: { kind: 'user', id: userId },
              authority: {
                kind: 'direct',
                instructionReference: `knowledge.source.register:${input.requestId}`,
              },
              baseRevision: replay.value.baseRevision,
              sourceReferences: replay.value.sourceReferences,
            });
            const rawSources = await pinnedNotebook.readSourcePointersAsync(
              replay.value.committedRevision
            );
            const existingRaw = rawSources[replay.value.responseId];
            if (!existingRaw) throw new NotebookError('recovery_required');
            const pointer = decodeSourcePointer({
              ownerScope,
              knowledgeBaseId: loaded.knowledgeBaseId,
              scopeSchemaText: loaded.scopeSchemaText,
              parsedSchema: await fileWorkerParseScopeSchema(loaded.scopeSchemaText),
              id: replay.value.responseId,
              content: existingRaw,
            });
            return MEMORY_OPERATION_DEFINITIONS['memory.source.register'].outputSchema.parse({
              source: { ...pointer.source, ownerScope, kind: 'document' },
            });
          }
          const evidence = await readUserEvidenceOffMain(dataRoot, userId, context.caller, {
            priorAdmissionRequestId: input.requestId,
            signal: context.signal,
          });
          if (evidence.priorSourceAdmission !== null) {
            throw new NotebookError('recovery_required');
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
          const authority: NotebookCommitMetadata['authority'] = {
            kind: 'direct',
            instructionReference: `knowledge.source.register:${input.requestId}`,
          };
          const producer = { kind: 'user' as const, id: userId };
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

          const committed = await getCoreStorageClient(dataRoot).write(
            target,
            userMemoryStorageOperations.ops.sourceRegisterCommit,
            {
              userId,
              caller: context.caller,
              requestId: input.requestId,
              actor: producer,
              responseId: sourceId,
              committedRevision: candidateRevision,
              expectedBaseRevision: loaded.notebookRevision,
              sourceReferences: [],
              summary: 'User Memory Source registered.',
              semanticInput,
            },
            { signal: context.signal }
          );
          await loaded.notebook
            .syncPublishedRefAsync(committed.value.headRevision)
            .catch(() => undefined);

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
                  await readMemorySuppressionsAsync(loaded.memoryRoot, userId, context.signal)
                ).flatMap(({ payload }) => payload.sourceFingerprints)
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
            (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, context.signal)).flatMap(
              ({ payload }) => payload.sourceFingerprints
            )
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
        const diff = await computeHistoryDiffAsync(loaded, userId, input, context.signal);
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
            const diff = await computeHistoryDiffAsync(loaded, userId, input, context.signal);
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
        await assertProposalNotForgottenAsync(selected, userId, context.signal);
        return projectUserProposalPreview(
          {
            proposalId: selected.proposal.proposalId,
            proposalDigest: selected.proposalDigest,
            baseRevision: selected.proposal.baseRevision,
            candidateRevision: selected.proposal.candidateRevision,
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
        const ownerScope = { kind: 'user' as const, userId };
        const actor = { kind: 'user' as const, id: userId };
        return await withUserMemoryGate(dataRoot, userId, async () => {
          const target = userTarget(dataRoot, userId);
          const verifyOriginalBeforeConflictAsync = async (): Promise<void> => {
            const snapshot = await getCoreStorageClient(dataRoot).read(
              target,
              userMemoryStorageOperations.ops.proposalRead,
              { userId, caller: context.caller, proposalId: input.proposalId },
              { signal: context.signal }
            );
            if (
              !snapshot.proposalState ||
              !snapshot.head ||
              !snapshot.proposalState.reviews.some((entry) => entry.requestId === input.requestId)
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
            await verifyProposalContentAndGitAsync({
              loaded,
              userId,
              proposalState: snapshot.proposalState,
              headCommit: snapshot.head.notebookCommit,
              signal: context.signal,
            });
          };

          // Step 1: Check replay BEFORE terminal-state or stale-base checks (A-PRT-103..106).
          // On changed-input conflict, verify original Proposal Markdown and Git evidence first
          // so missing or tampered originals never hide behind idempotency_key_conflict (A-PRT-106).
          const replay = await (async () => {
            try {
              return await getCoreStorageClient(dataRoot).findReplay(
                target,
                userMemoryStorageOperations.ops.proposalDecideCommit,
                {
                  userId,
                  caller: context.caller,
                  requestId: input.requestId,
                  actor,
                  proposalId: input.proposalId,
                  decision: input.decision,
                  proposalDigest: input.proposalDigest,
                  baseRevision: input.baseRevision,
                  candidateRevision: input.candidateRevision,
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
            const verified = await verifyProposalContentAndGitAsync({
              loaded,
              userId,
              proposalState: {
                proposal: replay.value.proposal,
                reviews: replay.value.reviews,
              },
              headCommit,
              signal: context.signal,
            });
            if (replay.value.review.decision === 'accepted') {
              await loaded.notebook.syncPublishedRefAsync(headCommit).catch(() => undefined);
            }
            return projectUserProposalDecisionResponse(
              replay.value.proposal,
              replay.value.review,
              verified.changes
            );
          }

          // Step 2: Load & verify authoritative SQLite Proposal + Git + Markdown + optional Review projection.
          const selected = await readStoredUserProposalAsync(
            dataRoot,
            userId,
            context.caller,
            input.proposalId,
            context.signal
          );
          const { loaded, proposal, reviews } = selected;
          if (
            proposal.proposalDigest !== input.proposalDigest ||
            proposal.baseRevision !== input.baseRevision ||
            proposal.candidateRevision !== input.candidateRevision
          ) {
            throw new NotebookError('conflict');
          }
          if (
            reviews.some((entry) => entry.decision === 'accepted' || entry.decision === 'rejected')
          ) {
            throw new NotebookError('conflict');
          }
          if (input.requestId === proposal.draftRequestId) {
            throw new NotebookError('conflict');
          }
          if (input.decision === 'accepted') {
            if (loaded.notebookRevision !== proposal.baseRevision) {
              throw new NotebookError('conflict');
            }
            await loaded.notebook.verifyCandidateForPublishAsync({
              baseRevision: proposal.baseRevision,
              candidateRevision: proposal.candidateRevision,
            });
            await validateUserProposalCandidateAsync({
              loaded,
              userId,
              baseRevision: proposal.baseRevision,
              baseFiles: selected.baseFiles,
              candidateFiles: selected.candidateFiles,
              changedPaths: selected.paths,
              sourceReferences: proposal.sourceReferences,
              signal: context.signal,
            });
            await fileWorkerSyncTree(userNotebookRepoPath(dataRoot, userId), context.signal);
          }

          // Step 3: Commit decision, conditional head advance, Audits, and 7-day receipt in ONE
          // off-Main SQLite transaction sharing one ctx.now (CR-MEMORY-DECISION-1222).
          const committed = await (async () => {
            try {
              return await getCoreStorageClient(dataRoot).write(
                target,
                userMemoryStorageOperations.ops.proposalDecideCommit,
                {
                  userId,
                  caller: context.caller,
                  requestId: input.requestId,
                  actor,
                  proposalId: proposal.proposalId,
                  decision: input.decision,
                  proposalDigest: input.proposalDigest,
                  baseRevision: input.baseRevision,
                  candidateRevision: input.candidateRevision,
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

          // Step 4: Update rebuildable post-commit projections (refs/heads/published and
          // reviews/<proposalId>.json) best-effort; never report failure after SQLite committed.
          if (committed.value.review.decision === 'accepted' && committed.value.head) {
            await loaded.notebook
              .syncPublishedRefAsync(committed.value.head.notebookCommit)
              .catch(() => undefined);
          }
          await fileWorkerWriteAtomic(
            selected.reviewFilePath,
            `${JSON.stringify(
              {
                ownerScope,
                proposalId: proposal.proposalId,
                decisions: committed.value.reviews,
              },
              null,
              2
            )}\n`,
            { signal: context.signal }
          ).catch(() => undefined);

          return projectUserProposalDecisionResponse(
            committed.value.proposal,
            committed.value.review,
            selected.changes
          );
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
          (await readMemorySuppressionsAsync(loaded.memoryRoot, userId, context.signal)).some(
            (row) => row.payload.pageId === input.pageId
          )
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
        const replayPublishedForget = async () => {
          const replay = await getCoreStorageClient(dataRoot).findReplay(
            userTarget(dataRoot, userId),
            userMemoryStorageOperations.ops.deleteCommit,
            {
              userId,
              caller: context.caller,
              requestId: intent.requestId,
              actor: { kind: 'user', id: userId },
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
          const suppressions = await readMemorySuppressionsAsync(
            loaded.memoryRoot,
            userId,
            context.signal
          );
          if (
            !suppressions.some(
              (row) => row.id === intent.requestId && row.payload.pageId === intent.pageId
            )
          ) {
            throw new NotebookError('recovery_required');
          }
          const pinnedNotebook = new KnowledgeNotebook({
            repositoryPath: userNotebookRepoPath(dataRoot, userId),
            selectedRevision: replay.value.headRevision,
          });
          await assertRevisionInHeadAncestryAsync(pinnedNotebook, replay.value.responseId);
          await pinnedNotebook
            .syncPublishedRefAsync(replay.value.headRevision)
            .catch(() => undefined);
          await verifyPublishedGitRevisionAsync(pinnedNotebook, replay.value.responseId, {
            requestId: intent.requestId,
            inputDigest: `sha256:${sha256CanonicalJson(forgetSemanticInput)}`,
            producer: { kind: 'user', id: userId },
            authority: {
              kind: 'direct',
              instructionReference: `knowledge.notebook.delete:${intent.requestId}`,
            },
            baseRevision: intent.notebookRevision,
            sourceReferences: replay.value.sourceReferences,
          });
          return MemoryPublicationSchema.parse({
            outcome: 'published',
            ownerScope: intent.ownerScope,
            baseRevision: intent.notebookRevision,
            notebookRevision: replay.value.responseId,
            changedPageIds: [intent.pageId],
            receiptRef: {
              operation: 'knowledge.notebook.delete',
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
              return publishUserMemoryEdit(dataRoot, {
                userId,
                requestId: intent.requestId,
                baseRevision: intent.notebookRevision,
                summary: 'Forget personal Memory; Git history retained',
                operation: 'knowledge.notebook.delete',
                semanticInput: forgetSemanticInput,
                context,
                allowSuppressedTarget: true,
                beforeCommit: async () => {
                  // Suppression is written and fsynced off-Main BEFORE committing deletion.
                  await appendMemorySuppressionAsync(
                    userMemoryRoot(dataRoot, userId),
                    {
                      userId,
                      requestId: intent.requestId,
                      pageId: intent.pageId,
                      lastRevision: intent.notebookRevision,
                      digest: intent.digest,
                      actorId: userId,
                      sourceFingerprints: intent.sourceFingerprints,
                    },
                    context.signal
                  );
                },
                computeChanges: async ({ baseFiles }) => {
                  const current = baseFiles[path];
                  if (current === undefined || sha256Digest(current) !== intent.digest) {
                    throw new NotebookError('conflict');
                  }
                  return { [path]: null };
                },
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
