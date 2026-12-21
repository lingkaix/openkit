import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  deriveEntityId,
  type KnowledgeNotebookAdmission,
  KnowledgeNotebookAdmissionSchema,
  type KnowledgeOwnerScope,
  parseReferenceScope,
  verifyObjectFactGate,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { auditEventFromRow, prepareAuditEvent } from '../audit-events.js';
import type {
  CommandRequestScope,
  FsStore,
  KnowledgeProposalRecord,
  KnowledgeProposalReviewRecord,
} from '../lib/store.js';
import {
  commandInputHash,
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { notebookWriteInfluence } from '../security/notebook-influence.js';
import { prepareWorkspaceKnowledgeSelection } from '../storage/control-store-knowledge.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import {
  type MemoryUser,
  readNotebookAdmissionRows,
  readProposalDecisionRows,
} from '../storage/user-memory-records.js';
import { changedPagesRequireCredentialReview } from './credential-review.js';
import { readMemorySnapshot } from './memory-maintenance.js';
import type { KnowledgeNotebook, NotebookCommitMetadata } from './notebook.js';
import {
  type NotebookEmbedAdmission,
  notebookEmbeddedRawPaths,
  prepareNotebookEmbeds,
  refreshEmbeddedSourcePointer,
} from './notebook-embeds.js';
import { NotebookError } from './notebook-error.js';
import {
  prepareNotebookCandidateValidation,
  validateNotebookCandidate,
} from './notebook-validation.js';
import {
  prepareWorkspaceNotebookReads,
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from './notebook-workspace-selection.js';
import { attributedNotebookPageBytes } from './okf.js';
import { decodeSourcePointer } from './source-pointers.js';

const OPERATION = 'knowledge.notebook.update';

/** Existing public commands share one content publisher and retain their own command identity. */
export type NotebookPublicationOperation =
  | typeof OPERATION
  | 'knowledge.notebook.restore'
  | 'knowledge.notebook.create'
  | 'knowledge.proposal.decide'
  | 'knowledge.proposal.reverse'
  | 'knowledge.notebook.delete'
  | 'knowledge.package.import';

/** Exact native edit; Page paths are bundle-relative and Source edit addresses use @sources/. */
export interface NotebookUpdate {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly baseRevision: string;
  readonly changes: readonly { readonly path: string; readonly content: string | null }[];
  readonly summary: string;
}

/** Exact commit result reconstructed from immutable content and existing completion evidence. */
export interface NotebookPublication<
  Scope extends KnowledgeOwnerScope = Extract<KnowledgeOwnerScope, { kind: 'workspace' }>,
> {
  readonly outcome: 'published';
  readonly ownerScope: Scope;
  readonly baseRevision: string;
  readonly notebookRevision: string;
  readonly changedPageIds: readonly string[];
  readonly receiptRef: {
    readonly operation: NotebookPublicationOperation;
    readonly requestId: string;
    readonly ownerScope: Scope;
  };
}

/** Native dependencies; revalidation must throw on revoked scope, source disclosure or required human authority. */
export interface NotebookPublicationDependencies {
  /** Server-bound original command input; native convenience projections must not create a nested receipt. */
  /** Native package owner supplies the complete validated Source additions; ordinary edits cannot set captured facts. */
  readonly sourcePointers?: Readonly<Record<string, string>>;
  readonly command?: { readonly name: NotebookPublicationOperation; readonly input: unknown };
  readonly store: FsStore;
  readonly workspaceDb: WorkspaceDb;
  readonly notebook: KnowledgeNotebook;
  readonly producer: ActorRef;
  /** Native writing context, never populated from Notebook content or model Tool arguments. */
  readonly sourceTurnId?: string | null;
  /** Actual current command actor, separate from the immutable candidate producer on Review. */
  readonly actor?: ActorRef & { readonly kind: 'user' | 'integration' };
  /** Trusted current instruction/delegation facts; never supplied by a model or page. */
  readonly publicationAuthority?: Exclude<
    NotebookCommitMetadata['authority'],
    { kind: 'proposal' }
  >;
  /** Exact existing Proposal candidate and its owning scope's original human Review append. */
  readonly reviewedCandidate?: {
    readonly proposalId: string;
    readonly candidateRevision: string;
    /** Workspace appends this exact observed Review in the same native publication tuple. */
    readonly review?: KnowledgeProposalReviewRecord;
    /** User and Server retain their current scope-local decision writer. */
    readonly recordDecision?: () => void | Promise<void>;
  };
  /** Human-confirmed removed paths and their exact bytes at the fixed base. */
  readonly confirmedRemovals?: Readonly<Record<string, string>>;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Native scoped owners prepare immutable conformance before the synchronous current-admission callback. */
  readonly prepareAdmission?: (
    notebook: KnowledgeNotebook,
    revisions: readonly string[]
  ) => Promise<KnowledgeNotebook>;
  /** Refreshes operation-local disclosure bytes when projection selects a new Workspace head. */
  readonly prepareWorkspaceProjection?: (selection: WorkspaceNotebookSelection) => Promise<void>;
  readonly revalidate: (
    preparedSelection?: WorkspaceNotebookSelection
  ) => NotebookEmbedAdmission & {
    /** Exact retained local base admitted by the native owner, never a page-supplied scope. */
    readonly pageScopeId?: string;
    readonly reviewRequiredPageIds: readonly string[];
    readonly scopeSchemaText: string;
    readonly registeredSources: ReadonlyMap<string, string | null>;
    readonly resolvedReferences: ReadonlyMap<string, ReadonlySet<string>>;
    /** Existing User suppression makes these references unavailable without requiring prose repair. */
    readonly suppressedPageIds?: readonly string[];
  };
  /** Optional async off-Main admission paired with `revalidate` for fresh Native handoff reads. */
  readonly revalidateAsync?: (
    preparedSelection?: WorkspaceNotebookSelection
  ) => Promise<ReturnType<NotebookPublicationDependencies['revalidate']>>;
  /** Clears single-use handoff evidence prepared by `revalidateAsync` after the paired sync frame. */
  readonly clearPreparedRevalidate?: () => void;
}

/** Trusted database owner; no page metadata or request path selects this value. */
export type NotebookPublicationOwner =
  | { readonly kind: 'workspace'; readonly workspaceDb: WorkspaceDb }
  | { readonly kind: 'user'; readonly userDb: MemoryUser }
  | { readonly kind: 'server'; readonly coreDb: CoreDb };

/** Retained nonaccepted decisions need both original Review and Audit; retries never repair either. */
export function assertNotebookProposalDecisionEvidence(
  owner: Exclude<NotebookPublicationOwner, { kind: 'workspace' }>,
  request: { readonly proposalId: string; readonly requestId: string },
  review?: Pick<KnowledgeProposalReviewRecord, 'actor'>
): void | Promise<void> {
  if (owner.kind === 'user') {
    return readMemorySnapshot(
      owner.userDb.dataRoot,
      owner.userDb.userId,
      'user.memory-proposal-decisions',
      [request.requestId, request.proposalId]
    ).then((rows) => verifyDecisionRows(rows, review));
  }
  verifyDecisionRows(
    readProposalDecisionRows(owner.coreDb.sqlite, request.requestId, request.proposalId).map(
      decodeAudit
    ),
    review
  );
}

function decodeAudit(row: unknown) {
  try {
    return auditEventFromRow(row);
  } catch {
    throw new NotebookError('recovery_required');
  }
}

function verifyDecisionRows(
  rows: Pick<ReturnType<typeof auditEventFromRow>, 'category' | 'outcome' | 'actor'>[],
  review?: Pick<KnowledgeProposalReviewRecord, 'actor'>
): void {
  if (!review && rows.length === 0) return;
  if (!review || rows.length !== 1) throw new NotebookError('recovery_required');
  const audit = rows[0]!;
  if (
    audit.category !== 'knowledge' ||
    audit.outcome !== 'succeeded' ||
    !isDeepStrictEqual(audit.actor, review.actor)
  )
    throw new NotebookError('recovery_required');
}

/** One common publisher; native adapters own current scope, source and policy admission. */
export type ScopedNotebookPublicationDependencies = Omit<
  NotebookPublicationDependencies,
  'workspaceDb'
> & {
  readonly owner: NotebookPublicationOwner;
};

/** Owner-free edit bytes; the trusted native adapter supplies the owner separately. */
export type NotebookEdit = Omit<NotebookUpdate, 'workspaceId'>;

/** Prepares one fixed-base scoped Proposal; native callers retain current admission, identity and retention. */
export async function prepareNotebookProposalChanges(input: {
  readonly notebook: KnowledgeNotebook;
  readonly ownerScope: Extract<KnowledgeOwnerScope, { kind: 'server' | 'user' }>;
  readonly edit: NotebookEdit;
  readonly revalidate: (
    files: Readonly<Record<string, string>>,
    changedPaths: readonly string[]
  ) => ReturnType<NotebookPublicationDependencies['revalidate']>;
}) {
  const { edit, ownerScope } = input;
  const current = await input.notebook.publishedRevisionAsync();
  if (current !== edit.baseRevision) throw new NotebookError('conflict', current);
  const notebook = await input.notebook.withPreparedReadsAsync([edit.baseRevision], {
    sources: false,
  });
  const base = notebook.readRevision(edit.baseRevision);
  const changes = edit.changes
    .map(({ path, content }) => ({
      path,
      content:
        content === null || base.files[path] === content
          ? content
          : // Freeze final reviewed bytes; this candidate stays unpublished until human acceptance.
            attributedNotebookPageBytes(path, content, ownerScope, 'accepted'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = { ...base.files };
  for (const { path, content } of changes) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  const admission = () =>
    input.revalidate(
      files,
      changes.map(({ path }) => path)
    );
  const validate = await prepareNotebookCandidateValidation({
    ownerScope,
    base,
    candidate: { files },
    ...admission(),
  });
  const revalidate = () => {
    if (validate(admission()).errors.length) throw new NotebookError('invalid_request');
  };
  revalidate();
  return { notebook, changes, revalidate };
}

/** Reads immutable candidate material; each caller validates its own Proposal scope before disclosure. */
export async function readNotebookProposalCandidateMaterial(
  git: KnowledgeNotebook,
  id: string,
  meta: Record<string, unknown>
) {
  if (typeof meta.candidate_revision !== 'string' || typeof meta.base_revision !== 'string')
    throw new NotebookError('recovery_required');
  const notebook = await git.withPreparedReadsAsync([meta.candidate_revision, meta.base_revision], {
    sources: false,
  });
  const candidate = notebook.readRevision(meta.candidate_revision);
  const base = notebook.readRevision(meta.base_revision);
  const paths = [...new Set([...Object.keys(base.files), ...Object.keys(candidate.files)])]
    .filter((path) => base.files[path] !== candidate.files[path])
    .sort();
  const changes = paths.map((path) => ({ path, content: candidate.files[path] ?? null }));
  const proposal = {
    id,
    operation: meta.operation,
    ownerScope: meta.owner_scope,
    baseRevision: meta.base_revision,
    candidateRevision: meta.candidate_revision,
    changes,
    contentDigest: meta.content_digest,
    sourceReferences: meta.source_references,
    rationale: meta.rationale,
    producer: meta.producer,
    status: 'pending',
    createdAt: meta.created_at,
  };
  return { notebook, candidate, base, paths, changes, proposal };
}

/** Retains the exact already-validated Proposal candidate without changing the published head. */
export async function retainNotebookProposalCandidate(input: {
  readonly notebook: KnowledgeNotebook;
  readonly store?: FsStore;
  readonly sourceTurnId?: string | null;
  readonly edit: NotebookEdit;
  readonly changes: NotebookEdit['changes'];
  readonly producer: ActorRef & { kind: 'agent' };
  readonly proposalId: string;
  readonly sourceReferences: readonly string[];
  readonly revalidate: () => void;
}): Promise<string> {
  const { notebook: git, edit, changes, producer, proposalId: id, sourceReferences } = input;
  const candidateRevision = await git.prepareAsync({
    baseRevision: edit.baseRevision,
    changes: Object.fromEntries(changes.map(({ path, content }) => [path, content])),
    metadata: {
      summary: edit.summary,
      changeRequest: {
        requestId: edit.requestId,
        inputDigest: commandInputHash({ ...edit, producer }),
      },
      producer,
      authority: { kind: 'proposal', proposalId: id },
      sourceReferences: [...sourceReferences],
      externallyInfluenced: await notebookWriteInfluence({
        ...input,
        baseRevision: edit.baseRevision,
      }),
    },
  });
  const current = await git.publishedRevisionAsync();
  if (current !== edit.baseRevision) throw new NotebookError('conflict', current);
  await git.retainCandidateAsync({
    proposalId: id,
    candidateRevision,
    beforeRetain: input.revalidate,
    revalidateInfluence: async () => {
      if (
        !git.inspectRevision(candidateRevision).metadata.externallyInfluenced &&
        (await notebookWriteInfluence({ ...input, baseRevision: edit.baseRevision }))
      )
        throw new NotebookError('conflict');
    },
  });
  return candidateRevision;
}

/** Prepares fresh immutable Review facts; callers retain replay, scope validation and recording. */
export function prepareNotebookProposalReview(
  ownerScope: Exclude<KnowledgeOwnerScope, { kind: 'workspace' }>,
  proposal: Pick<
    KnowledgeProposalRecord,
    'id' | 'baseRevision' | 'candidateRevision' | 'contentDigest' | 'changes'
  >,
  request: Pick<KnowledgeProposalReviewRecord, 'requestId' | 'decision' | 'proposalDigest'>,
  actor: Extract<ActorRef, { kind: 'user' }>
) {
  return {
    proposalId: proposal.id,
    ownerScope,
    baseRevision: proposal.baseRevision,
    candidateRevision: proposal.candidateRevision,
    reviewId: deriveEntityId('kr', {
      ownerScope,
      proposalId: proposal.id,
      requestId: request.requestId,
    }),
    requestId: request.requestId,
    decision: request.decision,
    actor,
    proposalDigest: request.proposalDigest,
    changedPageIds: proposal.changes!.map(({ path }) => path.slice(0, -3)),
    contentDigest: proposal.contentDigest,
    targetAbsentAtDecision: null,
    decidedAt: new Date().toISOString(),
  };
}

/** Verifies complete ordered Review evidence against original Proposal text; callers retain scope and actor admission. */
export function verifyNotebookProposalReviewEvidence(
  ownerScope: Exclude<KnowledgeOwnerScope, { kind: 'workspace' }>,
  proposal: Pick<
    KnowledgeProposalRecord,
    'id' | 'baseRevision' | 'candidateRevision' | 'contentDigest'
  >,
  proposalText: string,
  reviews: readonly Omit<KnowledgeProposalReviewRecord, 'workspaceId'>[]
): string {
  const proposalDigest = `sha256:${sha256Hex(proposalText)}`;
  if (
    new Set(reviews.map(({ requestId }) => requestId)).size !== reviews.length ||
    reviews.some(
      (review, index) =>
        (review.decision !== 'deferred' && index !== reviews.length - 1) ||
        review.reviewId !==
          deriveEntityId('kr', {
            ownerScope,
            proposalId: proposal.id,
            requestId: review.requestId,
          }) ||
        review.proposalDigest !== proposalDigest ||
        review.contentDigest !== proposal.contentDigest ||
        review.proposalId !== proposal.id ||
        review.baseRevision !== proposal.baseRevision ||
        review.candidateRevision !== proposal.candidateRevision
    )
  )
    throw new NotebookError('recovery_required');
  return proposalDigest;
}

/** Derives the exact durable owner from the existing database handle. */
function notebookOwnerScope(owner: NotebookPublicationOwner): KnowledgeOwnerScope {
  return owner.kind === 'workspace'
    ? { kind: 'workspace', workspaceId: owner.workspaceDb.workspaceId }
    : owner.kind === 'user'
      ? { kind: 'user', userId: owner.userDb.userId }
      : { kind: 'server' };
}

/** A direct human edit cannot inherit or invent a content-bound human Review label. */
export function humanPageBytes(path: string, content: string, workspaceId: string): string {
  return humanNotebookPageBytes(path, content, { kind: 'workspace', workspaceId });
}

/** Normalizes direct human attribution only after the exact native owner profile matches. */
function humanNotebookPageBytes(
  path: string,
  content: string,
  ownerScope: KnowledgeOwnerScope
): string {
  return attributedNotebookPageBytes(path, content, ownerScope, 'user-authored');
}

/** Reads only this command's existing Audit evidence; page content is never stored in Audit. */
export function readWorkspaceNotebookAdmissions(
  dependencies: Pick<
    NotebookPublicationDependencies,
    'workspaceDb' | 'producer' | 'command' | 'reviewedCandidate' | 'publicationAuthority'
  >,
  request: Pick<NotebookUpdate, 'workspaceId' | 'requestId'>,
  action: string
): KnowledgeNotebookAdmission[] {
  if (dependencies.workspaceDb.workspaceId !== request.workspaceId)
    throw new NotebookError('recovery_required');
  return decodeNotebookAdmissions(
    {
      ...dependencies,
      owner: { kind: 'workspace', workspaceDb: dependencies.workspaceDb },
    },
    request,
    readNotebookAdmissionRows(
      dependencies.workspaceDb.sqlite,
      request.workspaceId,
      request.requestId,
      action
    )
  );
}

/** Decodes only one exact owner's existing admission/completion Audit rows. */
function decodeNotebookAdmissions(
  dependencies: Pick<
    ScopedNotebookPublicationDependencies,
    'owner' | 'producer' | 'command' | 'reviewedCandidate' | 'publicationAuthority'
  >,
  request: Pick<NotebookEdit, 'requestId'>,
  rows: unknown[]
): KnowledgeNotebookAdmission[] {
  const ownerScope = notebookOwnerScope(dependencies.owner);
  return rows
    .map((row) => {
      try {
        const parsed = KnowledgeNotebookAdmissionSchema.parse(
          dependencies.owner.kind === 'user' ? row : decodeAudit(row).notebookAdmission
        );
        if (
          !isDeepStrictEqual(parsed.ownerScope, ownerScope) ||
          parsed.requestId !== request.requestId
        )
          throw new NotebookError('recovery_required');
        return parsed;
      } catch {
        throw new NotebookError('recovery_required');
      }
    })
    .filter(
      (admission) =>
        isDeepStrictEqual(admission.producer, dependencies.producer) &&
        (dependencies.reviewedCandidate
          ? admission.authority.kind === 'proposal' &&
            admission.authority.proposalId === dependencies.reviewedCandidate.proposalId
          : isDeepStrictEqual(admission.authority, publicationAuthority(dependencies, request)))
    );
}

/** Verifies an existing admission against its exact immutable candidate before replay or explicit retry. */
export function readWorkspaceNotebookAdmissionRevision(
  dependencies: Pick<
    NotebookPublicationDependencies,
    'notebook' | 'producer' | 'command' | 'reviewedCandidate' | 'publicationAuthority'
  >,
  request: NotebookUpdate,
  evidence: KnowledgeNotebookAdmission
) {
  return readNotebookAdmissionRevision(dependencies, request, evidence, {
    kind: 'workspace',
    workspaceId: request.workspaceId,
  });
}

/** Binds existing Audit evidence to the exact immutable candidate and trusted owner. */
function readNotebookAdmissionRevision(
  dependencies: Pick<
    NotebookPublicationDependencies,
    'notebook' | 'producer' | 'command' | 'reviewedCandidate' | 'publicationAuthority'
  >,
  request: NotebookEdit,
  evidence: KnowledgeNotebookAdmission,
  ownerScope: KnowledgeOwnerScope
) {
  const candidate = dependencies.notebook.readRevision(evidence.candidateRevision);
  const inputDigest = commandInputHash(dependencies.command?.input ?? request);
  if (
    !isDeepStrictEqual(evidence.ownerScope, ownerScope) ||
    evidence.requestId !== request.requestId ||
    evidence.inputDigest !== inputDigest ||
    candidate.parentRevision !== request.baseRevision ||
    (!dependencies.reviewedCandidate &&
      (candidate.metadata.changeRequest.requestId !== request.requestId ||
        candidate.metadata.changeRequest.inputDigest !== inputDigest)) ||
    candidate.metadata.summary !== request.summary ||
    !isDeepStrictEqual(candidate.metadata.producer, dependencies.producer) ||
    !isDeepStrictEqual(evidence.producer, dependencies.producer) ||
    evidence.baseRevision !== candidate.parentRevision ||
    !isDeepStrictEqual(evidence.authority, candidate.metadata.authority) ||
    !isDeepStrictEqual(evidence.sourceReferences, candidate.metadata.sourceReferences) ||
    (dependencies.reviewedCandidate
      ? candidate.revision !== dependencies.reviewedCandidate.candidateRevision ||
        candidate.metadata.authority.kind !== 'proposal' ||
        candidate.metadata.authority.proposalId !== dependencies.reviewedCandidate.proposalId
      : !isDeepStrictEqual(
          candidate.metadata.authority,
          publicationAuthority(dependencies, request)
        ))
  )
    throw new NotebookError('recovery_required');
  return candidate;
}

/** Resolves immutable historical authority only from the native current-admission path. */
function publicationAuthority(
  dependencies: Pick<
    NotebookPublicationDependencies,
    'reviewedCandidate' | 'publicationAuthority' | 'command'
  >,
  request: Pick<NotebookEdit, 'requestId'>
): NotebookCommitMetadata['authority'] {
  return dependencies.reviewedCandidate
    ? { kind: 'proposal', proposalId: dependencies.reviewedCandidate.proposalId }
    : (dependencies.publicationAuthority ?? {
        kind: 'direct',
        instructionReference: `${dependencies.command?.name ?? OPERATION}:${request.requestId}`,
      });
}

/** Publishes a human Workspace edit through the native SQL head, Audit and original receipt tuple. */
export async function publishWorkspaceNotebook(
  dependencies: NotebookPublicationDependencies,
  request: NotebookUpdate
): Promise<NotebookPublication> {
  if (dependencies.workspaceDb.workspaceId !== request.workspaceId)
    throw new NotebookError('recovery_required');
  const ownerScope = { kind: 'workspace', workspaceId: request.workspaceId } as const;
  const publication = await publishNotebook(
    {
      ...dependencies,
      owner: { kind: 'workspace', workspaceDb: dependencies.workspaceDb },
    },
    request
  );
  if (dependencies.revalidateAsync) {
    try {
      await dependencies.revalidateAsync();
    } finally {
      dependencies.clearPreparedRevalidate?.();
    }
  } else {
    dependencies.revalidate();
  }
  return { ...publication, ownerScope, receiptRef: { ...publication.receiptRef, ownerScope } };
}

/** Publishes through the trusted database owner and its original Audit and command receipt. */
export async function publishNotebook(
  dependencies: ScopedNotebookPublicationDependencies,
  request: NotebookEdit
): Promise<NotebookPublication<KnowledgeOwnerScope>> {
  const release =
    dependencies.owner.kind === 'workspace'
      ? dependencies.store.enterWorkspaceMutation(dependencies.owner.workspaceDb.workspaceId)
      : () => undefined;
  try {
    return await publishAdmittedNotebook(dependencies, request);
  } finally {
    release();
  }
}

/** Keeps immutable preparation and the deciding head tuple inside its owning mutable admission. */
async function publishAdmittedNotebook(
  dependencies: ScopedNotebookPublicationDependencies,
  request: NotebookEdit
): Promise<NotebookPublication<KnowledgeOwnerScope>> {
  const ownerScope = notebookOwnerScope(dependencies.owner);
  const operation = dependencies.command?.name ?? OPERATION;
  const commandInput = dependencies.command?.input ?? request;
  const inputDigest = commandInputHash(commandInput);
  const actor =
    dependencies.actor ??
    (dependencies.producer.kind === 'user'
      ? dependencies.producer
      : dependencies.producer.kind === 'integration'
        ? { ...dependencies.producer, kind: 'integration' as const }
        : null);
  if (
    !actor ||
    (dependencies.producer.kind !== 'user' &&
      dependencies.producer.kind !== 'agent' &&
      dependencies.producer.kind !== 'integration') ||
    (dependencies.reviewedCandidate && actor.kind !== 'user') ||
    (dependencies.producer.kind === 'agent' &&
      !dependencies.reviewedCandidate &&
      (!dependencies.publicationAuthority ||
        dependencies.producer.responsibleUserId !== actor.id)) ||
    (dependencies.producer.kind === 'integration' &&
      (!dependencies.producer.responsibleUserId ||
        (!dependencies.reviewedCandidate && !isDeepStrictEqual(actor, dependencies.producer))))
  )
    throw new NotebookError('invalid_request');
  const scope: CommandRequestScope =
    ownerScope.kind === 'workspace'
      ? { workspaceId: ownerScope.workspaceId, actorId: actor.id }
      : ownerScope.kind === 'user'
        ? { userId: ownerScope.userId, actorId: actor.id }
        : { coreId: 'server', actorId: actor.id };
  if (dependencies.prepareAdmission)
    dependencies = {
      ...dependencies,
      notebook: await dependencies.prepareAdmission(dependencies.notebook, [request.baseRevision]),
    };
  const revalidateStandalone = async (
    currentDeps: ScopedNotebookPublicationDependencies,
    selection?: WorkspaceNotebookSelection
  ) => {
    if (currentDeps.revalidateAsync) {
      try {
        return await currentDeps.revalidateAsync(selection);
      } finally {
        currentDeps.clearPreparedRevalidate?.();
      }
    }
    return currentDeps.revalidate(selection);
  };
  const initialAdmission = await revalidateStandalone(dependencies);
  const pageScope = parseReferenceScope(initialAdmission.pageScopeId ?? '');
  let preparedSelection: WorkspaceNotebookSelection | undefined;
  const originalRevalidate = dependencies.revalidate;
  const originalRevalidateAsync = dependencies.revalidateAsync;
  if (dependencies.owner.kind === 'workspace' && pageScope?.family === 'page') {
    preparedSelection = await prepareWorkspaceNotebookReads({
      workspaceDb: dependencies.owner.workspaceDb,
      workspaceRoot: join(
        dependencies.owner.workspaceDb.dataRoot,
        'workspaces',
        dependencies.owner.workspaceDb.workspaceId
      ),
      knowledgeBaseId: pageScope.knowledgeBaseId,
      revisions: [request.baseRevision],
    });
  }
  const notebook =
    preparedSelection?.notebook ??
    (dependencies.prepareAdmission
      ? dependencies.notebook
      : await dependencies.notebook.withPreparedReadsAsync([request.baseRevision]));
  dependencies = {
    ...dependencies,
    notebook,
    revalidate: () => originalRevalidate(preparedSelection),
    ...(originalRevalidateAsync
      ? { revalidateAsync: () => originalRevalidateAsync(preparedSelection) }
      : {}),
  };
  await revalidateStandalone(dependencies);

  let projected = false;
  const project = async (
    revision: string,
    evidence: KnowledgeNotebookAdmission
  ): Promise<NotebookPublication<KnowledgeOwnerScope>> => {
    if (revision !== evidence.candidateRevision) throw new NotebookError('recovery_required');
    await dependencies.notebook.preloadRevisionAsync(revision);
    await dependencies.prepareAdmission?.(dependencies.notebook, [request.baseRevision, revision]);
    if (dependencies.owner.kind === 'workspace' && preparedSelection) {
      preparedSelection = await prepareWorkspaceNotebookReads({
        workspaceDb: dependencies.owner.workspaceDb,
        workspaceRoot: preparedSelection.workspaceRoot,
        knowledgeBaseId: preparedSelection.head.knowledgeBaseId,
        revisions: [request.baseRevision, revision],
      });
      await dependencies.prepareWorkspaceProjection?.(preparedSelection);
    }
    await revalidateStandalone(dependencies);
    const candidate = readNotebookAdmissionRevision(dependencies, request, evidence, ownerScope);
    // A saved unpublished candidate is not a completed publication.
    const pageScope = parseReferenceScope(
      (await revalidateStandalone(dependencies)).pageScopeId ?? ''
    );
    if (
      dependencies.owner.kind === 'workspace' &&
      (pageScope?.family !== 'page' || pageScope.kind !== 'workspace')
    )
      throw new NotebookError('recovery_required');
    const publishedNotebook = preparedSelection?.notebook ?? dependencies.notebook;
    await publishedNotebook.assertPublishedAncestryAsync(revision);
    const base = dependencies.notebook.readRevision(request.baseRevision);
    const baseContent = dependencies.notebook.readContent(request.baseRevision);
    const candidateContent = dependencies.notebook.readContent(revision);
    const expected = { ...baseContent };
    for (const { path, content } of request.changes) {
      if (content === null) delete expected[path];
      else
        expected[path] =
          dependencies.reviewedCandidate || baseContent[path] === content
            ? content
            : attributedNotebookPageBytes(
                path,
                content,
                ownerScope,
                dependencies.producer.kind === 'user' ? 'user-authored' : 'delegated'
              );
    }
    for (const [id, content] of Object.entries(dependencies.sourcePointers ?? {}))
      expected[`@sources/${id}.md`] = content;
    const embedPaths = new Set(
      Object.entries(candidate.files).flatMap(([path, content]) =>
        notebookEmbeddedRawPaths(path, content)
      )
    );
    if (pageScope?.family === 'page' && operation !== 'knowledge.package.import') {
      const facts = await revalidateStandalone(dependencies);
      for (const [id, content] of Object.entries(
        dependencies.notebook.readSourcePointers(revision)
      )) {
        const pointer = decodeSourcePointer({
          ownerScope,
          knowledgeBaseId: pageScope.knowledgeBaseId,
          scopeSchemaText: facts.scopeSchemaText,
          id,
          content,
        });
        if (
          embedPaths.has(pointer.fields.contentRef.locator.path) &&
          candidate.metadata.sourceReferences.includes(
            `source:${id}@${pointer.source.contentDigest}`
          )
        ) {
          if (!facts.admitEmbeddedSource) throw new NotebookError('invalid_request');
          // The retained commit and evidence bind the historical digest; replay checks current authority on the Source identity.
          facts.admitEmbeddedSource(id);
        }
        const original = expected[`@sources/${id}.md`];
        if (original === content) continue;
        if (
          !embedPaths.has(pointer.fields.contentRef.locator.path) ||
          pointer.fields.captureChannel !== operation ||
          !candidate.metadata.sourceReferences.includes(
            `source:${id}@${pointer.source.contentDigest}`
          )
        )
          throw new NotebookError('recovery_required');
        if (
          original !== undefined &&
          refreshEmbeddedSourcePointer({
            id,
            content: original,
            observed: {
              reference: pointer.fields.contentRef,
              byteLength: pointer.fields.byteLength,
              mediaType: pointer.fields.mediaType,
            },
            capturedAt: pointer.fields.capturedAt,
            operation,
          }) !== content
        )
          throw new NotebookError('recovery_required');
        expected[`@sources/${id}.md`] = content;
      }
    }
    if (
      Object.keys(expected).length !== Object.keys(candidateContent).length ||
      Object.entries(expected).some(([path, content]) => candidateContent[path] !== content)
    )
      throw new NotebookError('recovery_required');
    projected = true;
    const changedPageIds = [
      ...new Set([...Object.keys(base.files), ...Object.keys(candidate.files)]),
    ]
      .filter((path) => base.files[path] !== candidate.files[path])
      .map((path) => path.slice(0, -3))
      .sort();
    return {
      outcome: 'published',
      ownerScope,
      baseRevision: request.baseRevision,
      notebookRevision: revision,
      changedPageIds,
      receiptRef: { operation, requestId: request.requestId, ownerScope },
    };
  };

  const admissions = async (action: string) => {
    const owner = dependencies.owner;
    const rows =
      owner.kind === 'user'
        ? await readMemorySnapshot(
            owner.userDb.dataRoot,
            owner.userDb.userId,
            'user.memory-notebook-admissions',
            [request.requestId, action]
          )
        : readNotebookAdmissionRows(
            owner.kind === 'workspace' ? owner.workspaceDb.sqlite : owner.coreDb.sqlite,
            owner.kind === 'workspace' ? owner.workspaceDb.workspaceId : null,
            request.requestId,
            action
          );
    return decodeNotebookAdmissions(dependencies, request, rows);
  };

  const result = await runIdempotentCommand<NotebookPublication<KnowledgeOwnerScope>>({
    store: dependencies.store,
    ...(dependencies.owner.kind === 'workspace'
      ? { workspaceDb: dependencies.owner.workspaceDb }
      : {
          receiptDb:
            dependencies.owner.kind === 'user'
              ? dependencies.owner.userDb
              : dependencies.owner.coreDb,
        }),
    inflightCommands: dependencies.inflightCommands,
    command: operation,
    requestId: request.requestId,
    scope,
    input: commandInput,
    responseKind: 'knowledge_notebook_revision',
    responseId: (result) => result.notebookRevision,
    replay: async (receipt) => {
      await revalidateStandalone(dependencies);
      const admitted = (await admissions('knowledge.notebook.admit')).find(
        (event) => event.candidateRevision === receipt.response.id
      );
      const completed = (await admissions(operation)).find(
        (event) => event.candidateRevision === receipt.response.id
      );
      await revalidateStandalone(dependencies);
      if (
        !admitted ||
        !isDeepStrictEqual(admitted, completed) ||
        admitted.inputDigest !== inputDigest ||
        !isDeepStrictEqual(admitted.ownerScope, ownerScope)
      )
        throw new NotebookError('recovery_required');
      return project(receipt.response.id, admitted);
    },
    execute: async (receipt) => {
      const previousAdmissions = await admissions('knowledge.notebook.admit');
      await revalidateStandalone(dependencies);
      for (const prior of previousAdmissions) {
        if (prior.inputDigest !== inputDigest) throw new IdempotencyKeyConflictError();
        await dependencies.notebook.preloadRevisionAsync(prior.candidateRevision, {
          sources: false,
        });
        readNotebookAdmissionRevision(dependencies, request, prior, ownerScope);
        let published = false;
        try {
          await dependencies.notebook.assertPublishedAncestryAsync(prior.candidateRevision);
          published = true;
        } catch (error) {
          if (!(error instanceof NotebookError) || error.code !== 'invalid_request') throw error;
        }
        if (published) throw new NotebookError('recovery_required');
      }
      const current =
        dependencies.owner.kind === 'workspace'
          ? dependencies.notebook.publishedRevision()
          : await dependencies.notebook.publishedRevisionAsync();
      if (current !== request.baseRevision) throw new NotebookError('conflict', current);
      // r22 (Knowledge / KnowledgePage): gate published_revision advance against exact baseRevision.
      verifyObjectFactGate({
        ownerModule: 'Knowledge',
        object: 'KnowledgePage',
        originalKey:
          ownerScope.kind === 'workspace'
            ? ownerScope.workspaceId
            : ownerScope.kind === 'user'
              ? ownerScope.userId
              : 'server',
        versionEvidence: { kind: 'generation', expected: request.baseRevision, actual: current },
        liveAuthority: true,
      });
      if (
        request.changes.length > 256 ||
        new Set(request.changes.map((change) => change.path)).size !== request.changes.length
      )
        throw new NotebookError('invalid_request');
      const baseContent = dependencies.notebook.readContent(request.baseRevision);
      const base = { files: baseContent };
      const files = { ...baseContent };
      for (const { path, content } of request.changes) {
        if (content === null) delete files[path];
        else
          files[path] =
            dependencies.reviewedCandidate || baseContent[path] === content
              ? content
              : attributedNotebookPageBytes(
                  path,
                  content,
                  ownerScope,
                  dependencies.producer.kind === 'user' ? 'user-authored' : 'delegated'
                );
      }
      let validatePrepared:
        | Awaited<ReturnType<typeof prepareNotebookCandidateValidation>>
        | undefined;
      const check = (facts: ReturnType<NotebookPublicationDependencies['revalidate']>) => {
        if (dependencies.sourcePointers) {
          if (operation !== 'knowledge.package.import') throw new NotebookError('invalid_request');
          const pageScope = parseReferenceScope(facts.pageScopeId ?? '');
          if (pageScope?.family !== 'page') throw new NotebookError('invalid_request');
          for (const [id, content] of Object.entries(dependencies.sourcePointers)) {
            const pointer = decodeSourcePointer({
              ownerScope,
              knowledgeBaseId: pageScope.knowledgeBaseId,
              scopeSchemaText: facts.scopeSchemaText,
              id,
              content,
            });
            if (facts.registeredSources.get(id) !== pointer.source.contentDigest)
              throw new NotebookError('invalid_request');
          }
        }
        return validatePrepared
          ? validatePrepared(facts)
          : validateNotebookCandidate({ ownerScope, base, candidate: { files }, ...facts });
      };
      const admission = await revalidateStandalone(dependencies);
      const pageScope = parseReferenceScope(admission.pageScopeId ?? '');
      if (
        dependencies.owner.kind === 'workspace' &&
        (pageScope?.family !== 'page' ||
          pageScope.kind !== 'workspace' ||
          pageScope.workspaceId !== dependencies.owner.workspaceDb.workspaceId)
      )
        throw new NotebookError('invalid_request');
      const embeds =
        pageScope?.family === 'page' && operation !== 'knowledge.package.import'
          ? await prepareNotebookEmbeds({
              dataRoot: dependencies.store.getDataRoot()!,
              ownerScope,
              knowledgeBaseId: pageScope.knowledgeBaseId,
              scopeSchemaText: admission.scopeSchemaText,
              files: Object.fromEntries(
                Object.entries(files).filter(
                  ([path]) => !admission.suppressedPageIds?.includes(path.slice(0, -3))
                )
              ),
              pointers: dependencies.notebook.readSourcePointers(request.baseRevision),
              operation,
              ...(preparedSelection ? { workspaceSelection: preparedSelection } : {}),
              revalidate: dependencies.revalidate,
              ...(dependencies.revalidateAsync
                ? { revalidateAsync: dependencies.revalidateAsync }
                : {}),
              ...(dependencies.clearPreparedRevalidate
                ? { clearPreparedRevalidate: dependencies.clearPreparedRevalidate }
                : {}),
            })
          : undefined;
      if (dependencies.reviewedCandidate && embeds && Object.keys(embeds.sourcePointers).length)
        throw new NotebookError('review_required');
      const workspaceSelection = preparedSelection;
      if (
        workspaceSelection &&
        (workspaceSelection.head.notebookCommit !== request.baseRevision ||
          (operation !== 'knowledge.package.import' &&
            workspaceSelection.scopeSchemaText !== admission.scopeSchemaText))
      )
        throw new NotebookError('conflict');
      validatePrepared = await prepareNotebookCandidateValidation({
        ownerScope,
        base,
        candidate: { files },
        ...admission,
      });
      const validation = check(await revalidateStandalone(dependencies));
      const validated = {
        ...validation,
        sourceReferences: [
          ...new Set([...validation.sourceReferences, ...(embeds?.sourceReferences ?? [])]),
        ].sort(),
      };
      if (
        validated.errors.length ||
        new Set([
          ...validated.changedPaths,
          ...Object.keys(embeds?.sourcePointers ?? {}).map((id) => `@sources/${id}.md`),
        ]).size > 256
      )
        throw new NotebookError('invalid_request');
      // Acceptance cannot add new digest evidence to an immutable reviewed candidate.
      if (
        dependencies.reviewedCandidate &&
        !isDeepStrictEqual(
          dependencies.notebook.inspectRevision(dependencies.reviewedCandidate.candidateRevision)
            .metadata.sourceReferences,
          validated.sourceReferences
        )
      )
        throw new NotebookError('review_required');
      const credentialReviewRequired =
        !dependencies.reviewedCandidate &&
        changedPagesRequireCredentialReview(validated.changedPaths, files);
      if (
        !dependencies.reviewedCandidate &&
        (credentialReviewRequired ||
          validated.changedPaths.some((path) =>
            admission.reviewRequiredPageIds.includes(path.slice(0, -3))
          ))
      )
        throw new NotebookError('review_required');
      if (
        validated.removedPaths.some(
          (path) => dependencies.confirmedRemovals?.[path] !== base.files[path]
        )
      )
        throw new NotebookError('invalid_request');
      const authority = publicationAuthority(dependencies, request);
      const candidateRevision =
        dependencies.reviewedCandidate?.candidateRevision ??
        (await dependencies.notebook.prepareAsync({
          baseRevision: request.baseRevision,
          changes: Object.fromEntries(
            request.changes.map(({ path, content }) => [
              path,
              content === null ? null : files[path]!,
            ])
          ),
          sourcePointers: { ...dependencies.sourcePointers, ...embeds?.sourcePointers },
          metadata: {
            summary: request.summary,
            changeRequest: { requestId: request.requestId, inputDigest },
            producer: dependencies.producer,
            authority,
            sourceReferences: [...validated.sourceReferences],
            externallyInfluenced:
              operation === 'knowledge.package.import' ||
              (await notebookWriteInfluence({
                ...dependencies,
                baseRevision: request.baseRevision,
              })),
          },
        }));
      await dependencies.notebook.preloadRevisionAsync(candidateRevision);
      await dependencies.prepareAdmission?.(dependencies.notebook, [
        request.baseRevision,
        candidateRevision,
      ]);
      const workspaceDb =
        dependencies.owner.kind === 'workspace' ? dependencies.owner.workspaceDb : undefined;
      const nextHead =
        workspaceDb && workspaceSelection
          ? await prepareWorkspaceKnowledgeSelection({
              db: workspaceDb,
              workspaceRoot: join(workspaceDb.dataRoot, 'workspaces', workspaceDb.workspaceId),
              notebook: dependencies.notebook,
              knowledgeBaseId: workspaceSelection.head.knowledgeBaseId,
              notebookCommit: candidateRevision,
              schemaText: admission.scopeSchemaText,
            })
          : undefined;
      // Immutable preparation finishes before this check; Store repeats it after native opening.
      // Both observed SQL identities remain predicates of the worker's deciding savepoint.
      const revalidateInfluence = async () => {
        if (
          !dependencies.reviewedCandidate &&
          !dependencies.notebook.inspectRevision(candidateRevision).metadata.externallyInfluenced &&
          (await notebookWriteInfluence({ ...dependencies, baseRevision: request.baseRevision }))
        )
          throw new NotebookError('conflict');
        if (dependencies.revalidateAsync) await dependencies.revalidateAsync();
      };
      const revalidatePublication = (): void => {
        try {
          const finalAdmission = dependencies.revalidate();
          if (workspaceDb && workspaceSelection) {
            const current = readWorkspaceNotebookSelection({
              workspaceDb,
              workspaceRoot: join(workspaceDb.dataRoot, 'workspaces', workspaceDb.workspaceId),
              knowledgeBaseId: workspaceSelection.head.knowledgeBaseId,
              preparedSelection: workspaceSelection,
              requirePreparedMatch: true,
            });
            if (
              !isDeepStrictEqual(current.head, workspaceSelection.head) ||
              current.scopeSchemaText !== workspaceSelection.scopeSchemaText ||
              finalAdmission.scopeSchemaText !== admission.scopeSchemaText
            )
              throw new NotebookError('conflict');
          }
          embeds?.revalidate();
          const finalValidation = check(finalAdmission);
          const finalReferences = [
            ...new Set([...finalValidation.sourceReferences, ...(embeds?.sourceReferences ?? [])]),
          ].sort();
          if (
            !dependencies.reviewedCandidate &&
            (credentialReviewRequired ||
              validated.changedPaths.some((path) =>
                finalAdmission.reviewRequiredPageIds.includes(path.slice(0, -3))
              ))
          )
            throw new NotebookError('review_required');
          if (
            finalValidation.errors.length ||
            !isDeepStrictEqual(finalReferences, validated.sourceReferences)
          )
            throw new NotebookError('invalid_request');
        } finally {
          dependencies.clearPreparedRevalidate?.();
        }
      };
      await revalidateInfluence();
      revalidatePublication();
      const evidence: KnowledgeNotebookAdmission = {
        ownerScope,
        requestId: request.requestId,
        inputDigest,
        baseRevision: request.baseRevision,
        candidateRevision,
        producer: dependencies.producer,
        authority,
        sourceReferences: [...validated.sourceReferences],
      };
      const audit = async (action: string, revalidate?: () => void): Promise<void> => {
        const event = {
          requestId: request.requestId,
          actor,
          category: 'knowledge' as const,
          action,
          outcome: 'succeeded' as const,
          resource: `knowledge-notebook:${candidateRevision}`,
          notebookAdmission: evidence,
          summary: 'Notebook publication evidence retained.',
        };
        if (dependencies.owner.kind === 'workspace') throw new NotebookError('invalid_request');
        const db =
          dependencies.owner.kind === 'user'
            ? dependencies.owner.userDb
            : dependencies.owner.coreDb;
        const prepared = prepareAuditEvent({ ...event, workspaceId: null });
        if (db.scope === 'user' && action === operation) {
          const { responseKind, ...record } = receipt;
          return dependencies.store.commitScopedNotebookStage(db, {
            kind: 'complete',
            event: prepared,
            receipt: { ...record, response: { kind: responseKind, id: candidateRevision } },
          });
        }
        await dependencies.store.commitScopedNotebookStage(
          db,
          { kind: 'audit', event: prepared },
          revalidate,
          revalidate ? revalidateInfluence : undefined
        );
      };
      if (dependencies.reviewedCandidate) {
        const retained = await dependencies.notebook.retainedCandidateAsync(
          dependencies.reviewedCandidate.proposalId
        );
        await revalidateInfluence();
        revalidatePublication();
        if (
          retained.revision !== candidateRevision ||
          retained.parentRevision !== request.baseRevision
        )
          throw new NotebookError('conflict');
        // Verify the retained candidate before recording its human decision or advancing the ref.
        readNotebookAdmissionRevision(dependencies, request, evidence, ownerScope);
        const retainedFiles = dependencies.notebook.readContent(candidateRevision);
        if (
          Object.keys(retainedFiles).length !== Object.keys(files).length ||
          Object.entries(files).some(([path, bytes]) => retainedFiles[path] !== bytes)
        )
          throw new NotebookError('conflict');
        if (workspaceDb) {
          if (!dependencies.reviewedCandidate.review) throw new NotebookError('invalid_request');
        } else {
          if (!dependencies.reviewedCandidate.recordDecision)
            throw new NotebookError('invalid_request');
          await dependencies.reviewedCandidate.recordDecision();
          await revalidateInfluence();
          revalidatePublication();
        }
      }
      if (workspaceDb && workspaceSelection && nextHead) {
        const { responseKind, ...originalReceipt } = receipt;
        await dependencies.store.commitWorkspaceKnowledge({
          workspaceDb,
          expectedHead: workspaceSelection.head,
          nextHead,
          ...(dependencies.reviewedCandidate?.review
            ? {
                review: {
                  proposalId: dependencies.reviewedCandidate.proposalId,
                  review: dependencies.reviewedCandidate.review,
                },
              }
            : {}),
          audits: ['knowledge.notebook.admit', operation].map((action) =>
            prepareAuditEvent({
              workspaceId: workspaceDb.workspaceId,
              requestId: request.requestId,
              actor,
              category: 'knowledge',
              action,
              outcome: 'succeeded',
              resource: `knowledge-notebook:${candidateRevision}`,
              notebookAdmission: evidence,
              summary: 'Notebook publication evidence retained.',
            })
          ),
          receipt: { ...originalReceipt, response: { kind: responseKind, id: candidateRevision } },
          revalidateInfluence,
          revalidatePublication,
        });
        return project(candidateRevision, evidence);
      }
      await audit('knowledge.notebook.admit', revalidatePublication);
      // Current execution authority and source facts can change during the original admission ACK.
      await revalidateInfluence();
      revalidatePublication();
      await dependencies.notebook.publishAsync({
        baseRevision: request.baseRevision,
        candidateRevision,
        revalidateInfluence,
        beforePublish: revalidatePublication,
      });
      await audit(operation);
      if (dependencies.owner.kind === 'server') {
        const { responseKind, ...originalReceipt } = receipt;
        await dependencies.store.commitScopedNotebookStage(dependencies.owner.coreDb, {
          kind: 'receipt',
          receipt: { ...originalReceipt, response: { kind: responseKind, id: candidateRevision } },
        });
      }
      return project(candidateRevision, evidence);
    },
  });
  if (!projected) {
    // An in-flight duplicate shares the winner's result without running this caller's
    // projection. Refresh its immutable selection before its own final live admission.
    await dependencies.notebook.preloadRevisionAsync(result.notebookRevision);
    await dependencies.prepareAdmission?.(dependencies.notebook, [
      request.baseRevision,
      result.notebookRevision,
    ]);
    if (dependencies.owner.kind === 'workspace' && preparedSelection) {
      preparedSelection = await prepareWorkspaceNotebookReads({
        workspaceDb: dependencies.owner.workspaceDb,
        workspaceRoot: preparedSelection.workspaceRoot,
        knowledgeBaseId: preparedSelection.head.knowledgeBaseId,
        revisions: [request.baseRevision, result.notebookRevision],
      });
      await dependencies.prepareWorkspaceProjection?.(preparedSelection);
    }
    await revalidateStandalone(dependencies);
  }
  return result;
}
