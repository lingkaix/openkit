import {
  type ActorRef,
  ActorRefSchema,
  deriveEntityId,
  KnowledgeBaseIdSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeNotebookAdmissionSchema,
  KnowledgeNotebookRevisionSchema,
  RequestIdSchema,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  SERVER_SCOPE,
  type ServerKnowledgeHead,
  type ServerKnowledgeProposal,
  type ServerKnowledgeProposalRecord,
  ServerKnowledgeProposalRecordSchema,
  type ServerKnowledgeReviewRecord,
  ServerKnowledgeReviewRecordSchema,
} from '../knowledge/server-knowledge-records.js';
import { MAINTENANCE_ADMITTED } from '../runtime/knowledge-work-operations.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import type { MaintenanceEffect } from './knowledge.js';

/*
 * The server notebook in the Core database: which revision is published, and what waits for a person.
 *
 * Every change of the head carries the evidence for it, and both are stored together.
 */

const refuse = (
  code: ConstructorParameters<typeof StorageOperationRefusalError>[0],
  check: string,
  cause?: unknown
): never => {
  throw new StorageOperationRefusalError(
    code,
    { owner: 'Knowledge', check: `server-${check}`, stage: 'apply' },
    { cause }
  );
};

/** Reads a request of a deployment administrator or of Core itself. */
const requestOf =
  <S extends z.ZodRawShape>(shape: S) =>
  (payload: unknown): z.output<z.ZodObject<S>> & { readonly caller: StorageCaller } => {
    const { caller, ...rest } = payload as Record<string, unknown>;
    return { ...z.strictObject(shape).parse(rest), caller: parseStorageCaller(caller) };
  };
const administered = {
  families: ['core'],
  bindSubject: () => 'core',
  authorize: (_ctx: StorageReadContext, { caller }: { readonly caller: StorageCaller }) =>
    authorizeServerCaller(caller),
} as const;

function readHead(tx: StorageReadTx): ServerKnowledgeHead | null {
  const rows = tx.all<ServerKnowledgeHead>(
    `SELECT knowledge_base_id AS knowledgeBaseId, notebook_commit AS notebookCommit,
            scope_schema_digest AS scopeSchemaDigest
     FROM server_knowledge_heads`
  );
  if (rows.length > 1) refuse('recovery_required', 'more-heads');
  return rows[0] ?? null;
}

const requireHead = (tx: StorageReadTx): ServerKnowledgeHead =>
  readHead(tx) ?? refuse('recovery_required', 'no-head');

/** Publishes a revision on top of the one that it was made from. */
function advance(tx: StorageWriteTx, from: string | null, to: string, now: string): void {
  const { changes } = tx.run(
    'UPDATE server_knowledge_heads SET notebook_commit = ?, updated_at = ? WHERE notebook_commit = ?',
    to,
    now,
    from
  );
  if (changes !== 1) refuse('conflict', 'head-moved');
}

function readProposal(tx: StorageReadTx, proposalId: string): ServerKnowledgeProposal | null {
  const row = tx.get<{
    readonly digest: string;
    readonly record: string;
    readonly reviews: string;
  }>(
    `SELECT proposal_digest AS digest, record_json AS record, reviews_json AS reviews
     FROM server_knowledge_proposals WHERE proposal_id = ?`,
    proposalId
  );
  if (!row) return null;
  const { digest } = row;
  try {
    const record = readRetainedV1(JSON.parse(row.record), (value) =>
      ServerKnowledgeProposalRecordSchema.parse(value)
    );
    const reviews = z.array(ServerKnowledgeReviewRecordSchema).parse(JSON.parse(row.reviews));
    const fits = reviews.every((review) => review.proposalDigest === digest);
    if (record.proposalId === proposalId && digestOf(row.record) === digest && fits)
      return { record, digest, reviews };
  } catch (error) {
    refuse('recovery_required', 'proposal-unreadable', error);
  }
  return refuse('recovery_required', 'proposal-changed');
}

const digestOf = (text: string): string => `sha256:${sha256Hex(text)}`;
const requireProposal = (tx: StorageReadTx, proposalId: string): ServerKnowledgeProposal =>
  readProposal(tx, proposalId) ?? refuse('not_found', 'no-proposal');

/** Records one step of the notebook, with the evidence that belongs to it. */
function audit(
  tx: StorageWriteTx,
  now: string,
  event: {
    readonly action: string;
    readonly requestId: string;
    readonly actor: ActorRef;
    readonly resource: string;
    readonly summary: string;
    readonly admission?: KnowledgeNotebookAdmission | undefined;
  }
): void {
  const { admission, ...facts } = event;
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      ...facts,
      workspaceId: null,
      category: 'knowledge',
      outcome: 'succeeded',
      ...(admission ? { notebookAdmission: admission } : {}),
      now: new Date(now),
    })
  );
}

/** Records that a revision became the published one, and by which command. */
function auditPublication(
  { now, tx }: StorageWriteContext,
  admission: KnowledgeNotebookAdmission,
  actor: ActorRef,
  command: { readonly action: string; readonly resource?: string | undefined }
): void {
  const { candidateRevision, requestId } = admission;
  const revision = `knowledge-notebook:${candidateRevision}`;
  const summary = 'Server notebook publication evidence retained.';
  for (const { action, resource } of [
    { action: 'knowledge.notebook.admit', resource: revision },
    { action: command.action, resource: command.resource ?? revision },
  ])
    audit(tx, now, { action, resource, requestId, actor, summary, admission });
}

/** Every publication of the server notebook that the Core database has evidence of. */
const PUBLICATIONS = `FROM audit_events
  WHERE workspace_id IS NULL AND action = 'knowledge.notebook.admit' AND outcome = 'succeeded'
    AND json_extract(notebook_admission_json, '$.ownerScope.kind') = 'server'`;

const admissionOf = KnowledgeNotebookAdmissionSchema.refine(
  ({ ownerScope }) => ownerScope.kind === 'server'
);
const revision = KnowledgeNotebookRevisionSchema;
const proposalId = ServerKnowledgeProposalRecordSchema.shape.proposalId;

const startOf = requestOf({
  knowledgeBaseId: KnowledgeBaseIdSchema,
  scopeSchemaDigest: ServerKnowledgeProposalRecordSchema.shape.contentDigest,
  /** The evidence for the first revision, or the revision that an earlier release published. */
  first: z.union([
    z.strictObject({ admission: admissionOf }),
    z.strictObject({ publishedEarlier: revision }),
  ]),
});
const publicationOf = requestOf({
  admission: admissionOf,
  /** The Source that the revision adds. Without it, the Knowledge Manager changed pages. */
  sourceId: z.string().min(1).nullable(),
});
const decisionOf = requestOf({
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  proposalId,
  proposalDigest: ServerKnowledgeProposalRecordSchema.shape.contentDigest,
  baseRevision: revision,
  candidateRevision: revision,
  decision: ServerKnowledgeReviewRecordSchema.shape.decision,
});
type Decision = ReturnType<typeof decisionOf>;

/** What a decision says. The same request can say it again, and nothing else. */
const meaningOf = (
  given: Pick<
    Decision,
    'proposalId' | 'proposalDigest' | 'baseRevision' | 'candidateRevision' | 'decision'
  >
) => ({
  proposalId: given.proposalId,
  proposalDigest: given.proposalDigest,
  baseRevision: given.baseRevision,
  candidateRevision: given.candidateRevision,
  decision: given.decision,
});
/** Two people may choose the same request id, so a decision belongs to the person who made it. */
const reviewIdOf = ({
  actor,
  proposalId: id,
  requestId,
}: Pick<Decision, 'actor' | 'proposalId' | 'requestId'>) =>
  deriveEntityId('kr', {
    ownerScope: SERVER_SCOPE,
    proposalId: id,
    actorId: actor.id,
    requestId,
  });

/** Registered off-Main storage operations of Server Knowledge. */
export const serverKnowledgeStorageOperations = defineOwnerStorageOperations('Knowledge', {
  read: {
    kind: 'read',
    op: 'knowledge.server.read',
    ...administered,
    validateInput: requestOf({ proposalId: proposalId.optional() }),
    validateOutput: (value: unknown) =>
      value as {
        readonly head: ServerKnowledgeHead | null;
        readonly proposal: ServerKnowledgeProposal | null;
      },
    handler: ({ tx }: StorageReadContext, input: { readonly proposalId?: string | undefined }) => ({
      head: readHead(tx),
      proposal: input.proposalId === undefined ? null : readProposal(tx, input.proposalId),
    }),
  },

  /**
   * Stores the first head. A notebook that an earlier release published starts from its last revision,
   * and only when the evidence of that release says that it is the last one.
   */
  start: {
    kind: 'write',
    op: 'knowledge.server.start',
    ...administered,
    validateInput: startOf,
    validateOutput: (value: unknown) => value as ServerKnowledgeHead,
    answer: {
      requested: (_ctx: StorageReadContext, input: ReturnType<typeof startOf>) =>
        input.knowledgeBaseId,
      key: (head: ServerKnowledgeHead) => head.knowledgeBaseId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: ReturnType<typeof startOf>): ServerKnowledgeHead => {
      const { first, knowledgeBaseId, scopeSchemaDigest } = input;
      const { now, tx } = ctx;
      if (readHead(tx)) refuse('conflict', 'head-exists');
      let notebookCommit: string;
      if ('admission' in first) {
        if (tx.get(`SELECT 1 ${PUBLICATIONS} LIMIT 1`)) refuse('recovery_required', 'head-lost');
        notebookCommit = first.admission.candidateRevision;
        auditPublication(ctx, first.admission, first.admission.producer, {
          action: 'knowledge.notebook.initialize',
        });
      } else {
        notebookCommit = first.publishedEarlier;
        const count = (member: 'baseRevision' | 'candidateRevision') =>
          tx.get<{ readonly n: number }>(
            `SELECT count(*) AS n ${PUBLICATIONS} AND json_extract(notebook_admission_json, '$.${member}') = ?`,
            notebookCommit
          )?.n ?? 0;
        if (count('candidateRevision') === 0 || count('baseRevision') > 0)
          refuse('recovery_required', 'last-revision-unproved');
      }
      tx.run(
        `INSERT INTO server_knowledge_heads
           (knowledge_base_id, notebook_commit, scope_schema_digest, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        knowledgeBaseId,
        notebookCommit,
        scopeSchemaDigest,
        now,
        now
      );
      return { knowledgeBaseId, notebookCommit, scopeSchemaDigest };
    },
  },

  /** Publishes a Source, or an edit that the setting of the server allows. One run does it once. */
  publish: {
    kind: 'write',
    op: 'knowledge.server.publish',
    ...administered,
    validateInput: publicationOf,
    validateOutput: (value: unknown) => value as { readonly notebookRevision: string },
    answer: {
      requested: (_ctx: StorageReadContext, { admission }: ReturnType<typeof publicationOf>) =>
        admission.candidateRevision,
      key: ({ notebookRevision }: { readonly notebookRevision: string }) => notebookRevision,
      project: (tx: StorageReadTx) => ({ notebookRevision: requireHead(tx).notebookCommit }),
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: ReturnType<typeof publicationOf>): null => {
      const { admission, caller, sourceId } = input;
      const { authority, baseRevision, candidateRevision, producer } = admission;
      assertActorIsCaller(producer, caller);
      if (sourceId === null && authority.kind !== 'delegated')
        refuse('invalid_request', 'authority');
      advance(ctx.tx, baseRevision, candidateRevision, ctx.now);
      auditPublication(
        ctx,
        admission,
        producer,
        sourceId === null
          ? { action: 'knowledge.notebook.maintain' }
          : { action: 'knowledge.source.register', resource: `knowledge-source:${sourceId}` }
      );
      return null;
    },
  },

  /** Keeps an edit of the published notebook for a person to decide. */
  propose: {
    kind: 'write',
    op: 'knowledge.server.propose',
    ...administered,
    validateInput: requestOf({ record: ServerKnowledgeProposalRecordSchema }),
    validateOutput: (value: unknown) => value as { readonly proposalId: string },
    answer: {
      requested: (
        _ctx: StorageReadContext,
        { record }: { readonly record: ServerKnowledgeProposalRecord }
      ) => record.proposalId,
      key: (result: { readonly proposalId: string }) => result.proposalId,
    },
    receipt: { mode: 'none' },
    handler: (
      { now, tx }: StorageWriteContext,
      input: { readonly record: ServerKnowledgeProposalRecord; readonly caller: StorageCaller }
    ) => {
      const { caller, record } = input;
      const { producer: actor, proposalId: id, requestId } = record;
      assertActorIsCaller(actor, caller);
      if (requireHead(tx).notebookCommit !== record.baseRevision) refuse('conflict', 'head-moved');
      if (readProposal(tx, id)) refuse('conflict', 'proposal-exists');
      const stored = JSON.stringify(writeRetainedV1(record));
      tx.run(
        `INSERT INTO server_knowledge_proposals
           (proposal_id, proposal_digest, record_json, reviews_json, created_at, updated_at)
         VALUES (?, ?, ?, '[]', ?, ?)`,
        id,
        digestOf(stored),
        stored,
        now,
        now
      );
      audit(tx, now, {
        action: 'knowledge.proposal.draft',
        requestId,
        actor,
        resource: `knowledge-proposal:${id}`,
        summary: 'Server Knowledge Proposal drafted for human review.',
      });
      return { proposalId: id };
    },
  },

  /** Records the decision of a person. An accepted edit is published with it. */
  decide: {
    kind: 'write',
    op: 'knowledge.server.decide',
    ...administered,
    validateInput: decisionOf,
    validateOutput: (value: unknown) => value as ServerKnowledgeReviewRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: Decision) => reviewIdOf(input),
      key: ({ reviewId }: ServerKnowledgeReviewRecord) => reviewId,
      project: (tx: StorageReadTx, input: Decision): ServerKnowledgeReviewRecord =>
        requireProposal(tx, input.proposalId).reviews.find(
          ({ reviewId }) => reviewId === reviewIdOf(input)
        ) ?? refuse('recovery_required', 'review-lost'),
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.server.proposal.decide',
      keyFromInput: (input: Decision) => ({
        requestId: input.requestId,
        scope: { actorId: input.actor.id },
        semanticInput: meaningOf(input),
        responseKind: 'knowledge_review',
        responseId: reviewIdOf(input),
      }),
      authorizeReplay: (_ctx: StorageReadContext, { caller }: Decision) =>
        authorizeServerCaller(caller),
      // Every decision is kept with its request, so nothing is missing from the search.
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: Decision) => {
        const row = tx.get<{ readonly review: string }>(
          `SELECT review.value AS review
           FROM server_knowledge_proposals, json_each(reviews_json) AS review
           WHERE json_extract(review.value, '$.requestId') = ?
             AND json_extract(review.value, '$.actor.id') = ?`,
          input.requestId,
          input.actor.id
        );
        if (!row) return 'never-happened';
        const earlier = ServerKnowledgeReviewRecordSchema.parse(JSON.parse(row.review));
        return compareWithEarlier(earlier.reviewId, meaningOf(earlier), meaningOf(input));
      },
    },
    handler: (ctx: StorageWriteContext, input: Decision): null => {
      const { now, tx } = ctx;
      const { actor, caller, decision, requestId } = input;
      assertActorIsCaller(actor, caller);
      if (actor.kind !== 'user') refuse('invalid_request', 'decided-by-nobody');
      const { digest, record, reviews } = requireProposal(tx, input.proposalId);
      const { baseRevision, candidateRevision, producer } = record;
      if (
        input.proposalDigest !== digest ||
        input.baseRevision !== baseRevision ||
        input.candidateRevision !== candidateRevision
      )
        refuse('conflict', 'another-proposal');
      if (reviews.some((review) => review.decision !== 'deferred')) refuse('conflict', 'decided');
      const review: ServerKnowledgeReviewRecord = {
        ...meaningOf(input),
        ownerScope: SERVER_SCOPE,
        reviewId: reviewIdOf(input),
        requestId,
        actor,
        changedPageIds: record.changedPageIds,
        contentDigest: record.contentDigest,
        targetAbsentAtDecision: null,
        decidedAt: now,
      };
      tx.run(
        `UPDATE server_knowledge_proposals
         SET reviews_json = json_insert(reviews_json, '$[#]', json(?)), updated_at = ?
         WHERE proposal_id = ?`,
        JSON.stringify(review),
        now,
        record.proposalId
      );
      const decided = {
        action: 'knowledge.proposal.decide',
        resource: `knowledge-proposal:${record.proposalId}`,
      };
      if (decision === 'accepted') {
        advance(tx, baseRevision, candidateRevision, now);
        const admission: KnowledgeNotebookAdmission = {
          ownerScope: SERVER_SCOPE,
          requestId,
          inputDigest: `sha256:${sha256CanonicalJson(meaningOf(input))}`,
          baseRevision,
          candidateRevision,
          producer,
          authority: { kind: 'proposal', proposalId: record.proposalId },
          sourceReferences: record.sourceReferences,
        };
        auditPublication(ctx, admission, actor, decided);
      } else
        audit(tx, now, {
          ...decided,
          requestId,
          actor,
          summary: `Server Knowledge Proposal ${decision}.`,
        });
      return null;
    },
  },

  /** What one maintenance request has left, whatever became of its Turn. */
  maintenanceEffect: {
    kind: 'read',
    op: 'knowledge.server.maintenance-effect',
    ...administered,
    validateInput: requestOf({ requestId: z.string().min(1) }),
    validateOutput: (value: unknown) => value as MaintenanceEffect,
    handler: (
      { tx }: StorageReadContext,
      { requestId }: { readonly requestId: string }
    ): MaintenanceEffect => {
      const named = (action: string, prefix: string): string | null => {
        const row = tx.get<{ readonly resource: string }>(
          `SELECT resource FROM audit_events
           WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
          requestId,
          action
        );
        return row?.resource.startsWith(prefix) ? row.resource.slice(prefix.length) : null;
      };
      const kept = named('knowledge.proposal.draft', 'knowledge-proposal:');
      return {
        baseRevision: kept
          ? requireProposal(tx, kept).record.baseRevision
          : named(MAINTENANCE_ADMITTED, 'knowledge-notebook:'),
        notebookRevision: named('knowledge.notebook.maintain', 'knowledge-notebook:'),
        proposalId: kept,
        sourceId: named('knowledge.source.register', 'knowledge-source:'),
      };
    },
  },
});
