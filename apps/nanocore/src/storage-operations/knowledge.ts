import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  type KernelAuditEvent,
  KernelAuditEventSchema,
  KnowledgeBaseIdSchema,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  readRetainedV1,
  UserIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent } from '../audit-events.js';
import {
  type ControlKnowledgeHead,
  type ControlKnowledgeProposal,
  type ControlKnowledgeProposalState,
  decodeControlKnowledgeHead,
  decodeControlKnowledgeHeadRow,
  decodeControlKnowledgeProposal,
  encodeControlKnowledgeHeadV1,
  encodeControlKnowledgeProposalV1,
  type KnowledgeProposalReviewRecord,
  KnowledgeProposalReviewRecordSchema,
  UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL,
  validateProposalReviews,
} from '../knowledge/knowledge-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readThreadRow } from '../runtime/history-records.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type SealedStorageOperationBundle,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';

interface RawHeadRow {
  readonly workspace_id: string;
  readonly knowledge_base_id: string;
  readonly record_json: string;
  readonly unambiguous: number;
}

interface RawProposalRow {
  readonly workspace_id: string;
  readonly knowledge_base_id: string;
  readonly proposal_id: string;
  readonly record_json: string;
  readonly reviews_json: string;
}

/** Thread visibility check returned by `knowledge.head.read`. */
export interface KnowledgeThreadVisibility {
  readonly exists: boolean;
  readonly readable: boolean;
}

/** Turn lineage & visibility check returned by `knowledge.head.read`. */
export interface KnowledgeTurnVisibility {
  readonly exists: boolean;
  readonly threadId: string | null;
  readonly readable: boolean;
}

/** Item lineage & visibility check returned by `knowledge.head.read`. */
export interface KnowledgeItemVisibility {
  readonly exists: boolean;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly readable: boolean;
}

const HeadReadPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  knowledgeBaseId: KnowledgeBaseIdSchema.optional(),
  checkThreadIds: z.array(z.string().min(1)).max(256).optional(),
  checkTurnIds: z.array(z.string().min(1)).max(256).optional(),
  checkItemIds: z.array(z.string().min(1)).max(256).optional(),
});

const HeadInitPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  audits: z.array(KernelAuditEventSchema).min(1).max(8),
});

const HeadPublishPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  committedRevision: z.string().min(1).optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

const SourceRegisterPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  sourceId: KnowledgeSourceIdSchema,
  originatingThreadId: z.string().min(1).nullable().optional(),
  originatingTurnId: z.string().min(1).nullable().optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

const ProposalDraftPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

const ProposalReadPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
});

const ProposalListPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
});

const ProposalReviewPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  proposalId: z.string().regex(/^kp_[a-f0-9]{64}$/),
  reviewId: z.string().min(1),
  review: KnowledgeProposalReviewRecordSchema.optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

interface HeadReadInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly knowledgeBaseId?: string | undefined;
  readonly checkThreadIds?: readonly string[] | undefined;
  readonly checkTurnIds?: readonly string[] | undefined;
  readonly checkItemIds?: readonly string[] | undefined;
}

export interface HeadReadOutput {
  readonly head: ControlKnowledgeHead | null;
  readonly workspaceName: string | null;
  readonly threads: Readonly<Record<string, KnowledgeThreadVisibility>>;
  readonly turns: Readonly<Record<string, KnowledgeTurnVisibility>>;
  readonly items: Readonly<Record<string, KnowledgeItemVisibility>>;
}

interface HeadInitInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly head: ControlKnowledgeHead;
  readonly audits: readonly KernelAuditEvent[];
}

interface HeadInitOutput {
  readonly head: ControlKnowledgeHead;
  readonly initialized: boolean;
}

interface SourceRegisterInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly sourceId: string;
  readonly originatingThreadId?: string | null | undefined;
  readonly originatingTurnId?: string | null | undefined;
  readonly expectedHead?: ControlKnowledgeHead | undefined;
  readonly nextHead?: ControlKnowledgeHead | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface SourceRegisterOutput {
  readonly sourceId: string;
  readonly head: ControlKnowledgeHead;
  readonly committedRevision: string;
}

interface NotebookHeadPublishInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly committedRevision?: string | undefined;
  readonly expectedHead?: ControlKnowledgeHead | undefined;
  readonly nextHead?: ControlKnowledgeHead | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface NotebookHeadPublishOutput {
  readonly notebookRevision: string;
  readonly baseRevision: string | null;
  readonly head: ControlKnowledgeHead;
}

interface ProposalDraftInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly proposalId: string;
  readonly proposal?: ControlKnowledgeProposal | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface ProposalDraftOutput {
  readonly proposalState: ControlKnowledgeProposalState;
  readonly head: ControlKnowledgeHead;
}

interface ProposalReadInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly proposalId: string;
}

interface ProposalReadOutput {
  readonly proposalState: ControlKnowledgeProposalState | null;
  readonly head: ControlKnowledgeHead | null;
}

interface ProposalListInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
}

interface ProposalListOutput {
  readonly head: ControlKnowledgeHead | null;
  readonly proposals: readonly ControlKnowledgeProposalState[];
}

interface ProposalReviewInput {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly proposalId: string;
  readonly reviewId: string;
  readonly review?: KnowledgeProposalReviewRecord | undefined;
  readonly expectedHead?: ControlKnowledgeHead | undefined;
  readonly nextHead?: ControlKnowledgeHead | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface ProposalReviewOutput {
  readonly proposalState: ControlKnowledgeProposalState;
  readonly review: KnowledgeProposalReviewRecord;
  readonly head: ControlKnowledgeHead;
}

function invalidRequest(check: string, stage = 'validate'): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'Knowledge',
    check,
    stage,
  });
}

function readHeadRowInTx(
  tx: StorageReadTx,
  workspaceId: string,
  knowledgeBaseId?: string
): ControlKnowledgeHead | null {
  try {
    if (knowledgeBaseId !== undefined) {
      const row = tx.get<RawHeadRow>(
        `SELECT workspace_id, knowledge_base_id, record_json,
                ${UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL} AS unambiguous
         FROM knowledge_notebook_heads
         WHERE workspace_id = ? AND knowledge_base_id = ?`,
        workspaceId,
        knowledgeBaseId
      );
      return decodeControlKnowledgeHeadRow(
        workspaceId,
        knowledgeBaseId,
        row
          ? {
              workspaceId: row.workspace_id,
              knowledgeBaseId: row.knowledge_base_id,
              recordJson: row.record_json,
              unambiguous: row.unambiguous,
            }
          : null
      );
    }
    const rows = tx.all<RawHeadRow>(
      `SELECT workspace_id, knowledge_base_id, record_json,
              ${UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL} AS unambiguous
       FROM knowledge_notebook_heads
       WHERE workspace_id = ?
       ORDER BY knowledge_base_id`,
      workspaceId
    );
    if (rows.length === 0) return null;
    if (rows.length > 1) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'head-ambiguous',
        stage: 'read',
      });
    }
    const row = rows[0]!;
    return decodeControlKnowledgeHeadRow(workspaceId, undefined, {
      workspaceId: row.workspace_id,
      knowledgeBaseId: row.knowledge_base_id,
      recordJson: row.record_json,
      unambiguous: row.unambiguous,
    });
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'head-decode', stage: 'read' },
      { cause: error }
    );
  }
}

function requireHeadRowInTx(
  tx: StorageReadTx,
  workspaceId: string,
  knowledgeBaseId?: string
): ControlKnowledgeHead {
  const head = readHeadRowInTx(tx, workspaceId, knowledgeBaseId);
  if (!head) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'head-missing',
      stage: 'read',
    });
  }
  return head;
}

function casUpdateHeadInTx(
  tx: StorageWriteTx,
  expected: ControlKnowledgeHead,
  next: ControlKnowledgeHead
): void {
  if (
    expected.workspaceId !== next.workspaceId ||
    expected.knowledgeBaseId !== next.knowledgeBaseId
  ) {
    invalidRequest('head-owner-mismatch', 'apply');
  }
  const current = readHeadRowInTx(tx, expected.workspaceId, expected.knowledgeBaseId);
  if (!current || !isDeepStrictEqual(current, expected)) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Knowledge',
      check: 'head-cas',
      stage: 'apply',
    });
  }
  const { reference } = expected.schemaContent;
  const result = tx.run(
    `UPDATE knowledge_notebook_heads
     SET record_json = json_set(record_json, '$.notebookCommit', ?, '$.schemaContent', json(?))
     WHERE workspace_id = ? AND knowledge_base_id = ?
       AND ${UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL}
       AND json_type(record_json, '$.schemaVersion') = 'integer'
       AND json_extract(record_json, '$.schemaVersion') = 1
       AND json_type(record_json, '$.requiredFeatures') = 'array'
       AND json_array_length(record_json, '$.requiredFeatures') = 0
       AND json_extract(record_json, '$.workspaceId') = ?
       AND json_extract(record_json, '$.knowledgeBaseId') = ?
       AND json_extract(record_json, '$.notebookCommit') = ?
       AND json_extract(record_json, '$.schemaContent.reference.knowledgeBaseId') = ?
       AND json_extract(record_json, '$.schemaContent.reference.contentDigest') = ?
       AND json_type(record_json, '$.schemaContent.reference.locator.ownerScope') = 'object'
       AND NOT EXISTS (
         SELECT 1 FROM json_each(record_json, '$.schemaContent.reference.locator.ownerScope')
         WHERE key NOT IN ('kind', 'workspaceId')
       )
       AND json_extract(record_json, '$.schemaContent.reference.locator.ownerScope.kind') = 'workspace'
       AND json_extract(record_json, '$.schemaContent.reference.locator.ownerScope.workspaceId') = ?
       AND json_extract(record_json, '$.schemaContent.reference.locator.mount') = ?
       AND json_extract(record_json, '$.schemaContent.reference.locator.path') = ?
       AND json_type(record_json, '$.schemaContent.reference.range') = 'null'
       AND json_extract(record_json, '$.schemaContent.reference.availability') = 'available'
       AND json_type(record_json, '$.schemaContent.byteLength') = 'integer'
       AND json_extract(record_json, '$.schemaContent.byteLength') = ?
       AND json_extract(record_json, '$.schemaContent.mediaType') = ?`,
    next.notebookCommit,
    JSON.stringify(next.schemaContent),
    next.workspaceId,
    next.knowledgeBaseId,
    expected.workspaceId,
    expected.knowledgeBaseId,
    expected.notebookCommit,
    expected.knowledgeBaseId,
    reference.contentDigest,
    expected.workspaceId,
    reference.locator.mount,
    reference.locator.path,
    expected.schemaContent.byteLength,
    expected.schemaContent.mediaType
  );
  if (result.changes !== 1) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Knowledge',
      check: 'head-cas-update',
      stage: 'apply',
    });
  }
}

function decodeRawProposalRow(
  workspaceId: string,
  row: RawProposalRow
): {
  readonly row: RawProposalRow;
  readonly state: ControlKnowledgeProposalState;
  readonly rawReviews: readonly unknown[];
} {
  try {
    const proposal = readRetainedV1(JSON.parse(row.record_json), decodeControlKnowledgeProposal);
    if (
      row.workspace_id !== workspaceId ||
      proposal.workspaceId !== workspaceId ||
      row.knowledge_base_id !== proposal.knowledgeBaseId ||
      row.proposal_id !== proposal.proposalId
    ) {
      throw new TypeError('Knowledge Proposal physical ownership mismatch.');
    }
    const rawReviews: unknown = JSON.parse(row.reviews_json);
    if (!Array.isArray(rawReviews)) {
      throw new TypeError('Knowledge Review history is not an array.');
    }
    const reviews = validateProposalReviews(
      proposal,
      rawReviews.map((record) =>
        readRetainedV1(record, (value) => {
          z.array(z.never()).parse((value as { requiredFeatures?: unknown }).requiredFeatures);
          return value;
        })
      )
    );
    return { row, state: { proposal, reviews }, rawReviews };
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'proposal-decode', stage: 'read' },
      { cause: error }
    );
  }
}

function readProposalRowInTx(
  tx: StorageReadTx,
  workspaceId: string,
  proposalId: string
): ReturnType<typeof decodeRawProposalRow> | null {
  const row = tx.get<RawProposalRow>(
    `SELECT workspace_id, knowledge_base_id, proposal_id, record_json, reviews_json
     FROM knowledge_notebook_proposals
     WHERE workspace_id = ? AND proposal_id = ?`,
    workspaceId,
    proposalId
  );
  return row ? decodeRawProposalRow(workspaceId, row) : null;
}

function requireWorkspaceAuditRow(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly action: string;
    readonly resource: string;
  }
): { readonly notebook_admission_json: string | null } {
  const row = tx.get<{ readonly notebook_admission_json: string | null }>(
    `SELECT notebook_admission_json FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ? AND resource = ? AND outcome = 'succeeded'
     LIMIT 1`,
    input.workspaceId,
    input.requestId,
    input.action,
    input.resource
  );
  if (!row) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `missing-audit-${input.action}`,
      stage: 'project',
    });
  }
  return row;
}

function parseVerifiedNotebookAdmission(
  rawJson: string | null,
  expected: {
    readonly requestId: string;
    readonly candidateRevision?: string | undefined;
  }
): { readonly baseRevision: string | null; readonly candidateRevision: string } {
  if (!rawJson) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'missing-notebook-admission',
      stage: 'project',
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'invalid-notebook-admission', stage: 'project' },
      { cause: error }
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'invalid-notebook-admission',
      stage: 'project',
    });
  }
  const record = parsed as Record<string, unknown>;
  const candidateRevision = record.candidateRevision;
  const baseRevision = record.baseRevision;
  if (
    record.requestId !== expected.requestId ||
    typeof candidateRevision !== 'string' ||
    candidateRevision.length === 0 ||
    (baseRevision !== null && (typeof baseRevision !== 'string' || baseRevision.length === 0)) ||
    (expected.candidateRevision !== undefined && candidateRevision !== expected.candidateRevision)
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'notebook-admission-mismatch',
      stage: 'project',
    });
  }
  return { baseRevision, candidateRevision };
}

function checkPriorAuditOnReceiptMiss(
  tx: StorageReadTx,
  workspaceId: string,
  requestId: string,
  commandAction: string,
  admitResourcePrefix?: string
): void {
  const prior =
    admitResourcePrefix !== undefined
      ? tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'
             AND (action = ? OR (action = 'knowledge.notebook.admit' AND resource LIKE ?))
           LIMIT 1`,
          workspaceId,
          requestId,
          commandAction,
          `${admitResourcePrefix}%`
        )
      : tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND action = ? AND outcome = 'succeeded'
           LIMIT 1`,
          workspaceId,
          requestId,
          commandAction
        );
  if (prior) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'prior-effect-without-receipt',
      stage: 'replay',
    });
  }
}

function checkThreadVisibilityInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  caller: StorageCaller
): KnowledgeThreadVisibility {
  const row = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId);
  if (!row) return { exists: false, readable: false };
  return { exists: true, readable: mayReadThreadRecord(row.thread, caller) };
}

function validateAuditsForWorkspace(
  workspaceId: string,
  audits: readonly KernelAuditEvent[]
): void {
  for (const event of audits) {
    if (event.workspaceId !== workspaceId) {
      invalidRequest('audit-workspace-mismatch', 'validate');
    }
  }
}

function defineNotebookHeadPublishOp(op: string, commandName: string) {
  return {
    kind: 'write' as const,
    op,
    families: ['workspace'] as const,
    validateInput: (payload: unknown): NotebookHeadPublishInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = HeadPublishPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        requestId: record?.requestId,
        actor: record?.actor,
        committedRevision: record?.committedRevision,
        semanticInput: record?.semanticInput,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest(`${commandName}-payload`);
      let expectedHead: ControlKnowledgeHead | undefined;
      let nextHead: ControlKnowledgeHead | undefined;
      if (record?.expectedHead !== undefined || record?.nextHead !== undefined) {
        try {
          expectedHead = decodeControlKnowledgeHead({
            ...(record?.expectedHead as Record<string, unknown>),
            requiredFeatures: [],
          });
          nextHead = decodeControlKnowledgeHead({
            ...(record?.nextHead as Record<string, unknown>),
            requiredFeatures: [],
          });
        } catch {
          invalidRequest(`${commandName}-head`);
        }
        if (
          expectedHead.workspaceId !== parsed.data.workspaceId ||
          nextHead.workspaceId !== parsed.data.workspaceId ||
          expectedHead.knowledgeBaseId !== nextHead.knowledgeBaseId
        ) {
          invalidRequest(`${commandName}-head-owner`);
        }
      }
      assertActorIsCaller(parsed.data.actor, caller);
      if (parsed.data.audits) {
        validateAuditsForWorkspace(parsed.data.workspaceId, parsed.data.audits);
      }
      const committedRevision = parsed.data.committedRevision ?? nextHead?.notebookCommit;
      return {
        ...parsed.data,
        committedRevision,
        caller,
        expectedHead,
        nextHead,
      };
    },
    bindSubject: (input: NotebookHeadPublishInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: NotebookHeadPublishInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as NotebookHeadPublishOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: NotebookHeadPublishInput) =>
        input.committedRevision ?? input.nextHead?.notebookCommit ?? null,
      key: (result: NotebookHeadPublishOutput) => result.notebookRevision,
      project: (
        tx: StorageReadTx,
        input: NotebookHeadPublishInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): NotebookHeadPublishOutput => {
        if (!source.receipt) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'missing-receipt',
            stage: 'project',
          });
        }
        const revision = source.receipt.responseId;
        const resource = `knowledge-notebook:${revision}`;
        const admitRow = requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.notebook.admit',
          resource,
        });
        requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: commandName,
          resource,
        });
        const admission = parseVerifiedNotebookAdmission(admitRow.notebook_admission_json, {
          requestId: input.requestId,
          candidateRevision: revision,
        });
        return {
          notebookRevision: revision,
          baseRevision: admission.baseRevision,
          head: requireHeadRowInTx(tx, input.workspaceId, input.nextHead?.knowledgeBaseId),
        };
      },
    },
    receipt: {
      mode: 'required' as const,
      commandName,
      allocatedIdField: 'committedRevision' as const,
      keyFromInput: (input: NotebookHeadPublishInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_notebook_revision',
        responseId: input.committedRevision ?? input.nextHead?.notebookCommit ?? 'replay-probe',
      }),
      authorizeReplay: (ctx: StorageReadContext, input: NotebookHeadPublishInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: NotebookHeadPublishInput) => {
        checkPriorAuditOnReceiptMiss(
          tx,
          input.workspaceId,
          input.requestId,
          commandName,
          'knowledge-notebook:'
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: NotebookHeadPublishInput): { readonly ok: true } => {
      if (!input.expectedHead || !input.nextHead || !input.audits) {
        invalidRequest(`${commandName}-commit-required`, 'apply');
      }
      casUpdateHeadInTx(ctx.tx, input.expectedHead, input.nextHead);
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  };
}

/** Registered off-Main Knowledge storage operations (Workspace scope). */
export const knowledgeStorageOperations = defineOwnerStorageOperations('Knowledge', {
  headRead: {
    kind: 'read',
    op: 'knowledge.head.read',
    families: ['workspace'],
    validateInput: (payload: unknown): HeadReadInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = HeadReadPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        knowledgeBaseId: record?.knowledgeBaseId,
        checkThreadIds: record?.checkThreadIds,
        checkTurnIds: record?.checkTurnIds,
        checkItemIds: record?.checkItemIds,
      });
      if (!parsed.success) invalidRequest('head-read-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: HeadReadInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: HeadReadInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as HeadReadOutput,
    handler: (ctx: StorageReadContext, input: HeadReadInput): HeadReadOutput => {
      const head = readHeadRowInTx(ctx.tx, input.workspaceId, input.knowledgeBaseId);
      const threads: Record<string, KnowledgeThreadVisibility> = {};
      for (const threadId of input.checkThreadIds ?? []) {
        threads[threadId] = checkThreadVisibilityInTx(
          ctx.tx,
          input.workspaceId,
          threadId,
          input.caller
        );
      }
      const turns: Record<string, KnowledgeTurnVisibility> = {};
      for (const turnId of input.checkTurnIds ?? []) {
        const turnRow = ctx.tx.get<{ readonly id: string; readonly thread_id: string }>(
          'SELECT id, thread_id FROM control_turns WHERE id = ?',
          turnId
        );
        if (!turnRow) {
          turns[turnId] = { exists: false, threadId: null, readable: false };
        } else {
          const threadVis = checkThreadVisibilityInTx(
            ctx.tx,
            input.workspaceId,
            turnRow.thread_id,
            input.caller
          );
          turns[turnId] = {
            exists: true,
            threadId: turnRow.thread_id,
            readable: threadVis.exists && threadVis.readable,
          };
        }
      }
      const items: Record<string, KnowledgeItemVisibility> = {};
      for (const itemId of input.checkItemIds ?? []) {
        const itemRow = ctx.tx.get<{
          readonly id: string;
          readonly turn_id: string;
          readonly thread_id: string;
        }>('SELECT id, turn_id, thread_id FROM control_items WHERE id = ?', itemId);
        if (!itemRow) {
          items[itemId] = { exists: false, threadId: null, turnId: null, readable: false };
        } else {
          const threadVis = checkThreadVisibilityInTx(
            ctx.tx,
            input.workspaceId,
            itemRow.thread_id,
            input.caller
          );
          items[itemId] = {
            exists: true,
            threadId: itemRow.thread_id,
            turnId: itemRow.turn_id,
            readable: threadVis.exists && threadVis.readable,
          };
        }
      }
      return {
        head,
        workspaceName: null,
        threads,
        turns,
        items,
      };
    },
  },

  headInit: {
    kind: 'write',
    op: 'knowledge.head.init',
    families: ['workspace'],
    validateInput: (payload: unknown): HeadInitInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = HeadInitPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest('head-init-payload');
      let head: ControlKnowledgeHead;
      try {
        head = decodeControlKnowledgeHead({
          ...(record?.head as Record<string, unknown>),
          requiredFeatures: [],
        });
      } catch {
        invalidRequest('head-init-head');
      }
      if (head.workspaceId !== parsed.data.workspaceId) invalidRequest('head-init-owner');
      validateAuditsForWorkspace(parsed.data.workspaceId, parsed.data.audits);
      return { workspaceId: parsed.data.workspaceId, caller, head, audits: parsed.data.audits };
    },
    bindSubject: (input: HeadInitInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: HeadInitInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as HeadInitOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: HeadInitInput) => input.head.knowledgeBaseId,
      key: (result: HeadInitOutput) => result.head.knowledgeBaseId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: HeadInitInput): HeadInitOutput => {
      const existing = readHeadRowInTx(ctx.tx, input.workspaceId);
      if (existing) {
        if (existing.knowledgeBaseId !== input.head.knowledgeBaseId) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'head-init-kb-mismatch',
            stage: 'apply',
          });
        }
        return { head: existing, initialized: false };
      }
      const encoded = encodeControlKnowledgeHeadV1(input.head);
      ctx.tx.run(
        `INSERT INTO knowledge_notebook_heads (workspace_id, knowledge_base_id, record_json)
         VALUES (?, ?, ?)`,
        input.head.workspaceId,
        input.head.knowledgeBaseId,
        encoded
      );
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { head: input.head, initialized: true };
    },
  },

  sourceRegisterCommit: {
    kind: 'write',
    op: 'knowledge.source.register-commit',
    families: ['workspace'],
    validateInput: (payload: unknown): SourceRegisterInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = SourceRegisterPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        requestId: record?.requestId,
        actor: record?.actor,
        sourceId: record?.sourceId,
        originatingThreadId: record?.originatingThreadId,
        originatingTurnId: record?.originatingTurnId,
        semanticInput: record?.semanticInput,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest('source-register-payload');
      let expectedHead: ControlKnowledgeHead | undefined;
      let nextHead: ControlKnowledgeHead | undefined;
      if (record?.expectedHead !== undefined || record?.nextHead !== undefined) {
        try {
          expectedHead = decodeControlKnowledgeHead({
            ...(record?.expectedHead as Record<string, unknown>),
            requiredFeatures: [],
          });
          nextHead = decodeControlKnowledgeHead({
            ...(record?.nextHead as Record<string, unknown>),
            requiredFeatures: [],
          });
        } catch {
          invalidRequest('source-register-head');
        }
        if (
          expectedHead.workspaceId !== parsed.data.workspaceId ||
          nextHead.workspaceId !== parsed.data.workspaceId ||
          expectedHead.knowledgeBaseId !== nextHead.knowledgeBaseId
        ) {
          invalidRequest('source-register-head-owner');
        }
      }
      assertActorIsCaller(parsed.data.actor, caller);
      if (parsed.data.audits) {
        validateAuditsForWorkspace(parsed.data.workspaceId, parsed.data.audits);
      }
      return { ...parsed.data, caller, expectedHead, nextHead };
    },
    bindSubject: (input: SourceRegisterInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: SourceRegisterInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as SourceRegisterOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: SourceRegisterInput) => input.sourceId,
      key: (result: SourceRegisterOutput) => result.sourceId,
      project: (
        tx: StorageReadTx,
        input: SourceRegisterInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): SourceRegisterOutput => {
        if (!source.receipt) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'source-register-receipt',
            stage: 'project',
          });
        }
        const resource = `knowledge-source:${source.receipt.responseId}`;
        const admitRow = requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.notebook.admit',
          resource,
        });
        requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.source.register',
          resource,
        });
        const admission = parseVerifiedNotebookAdmission(admitRow.notebook_admission_json, {
          requestId: input.requestId,
        });
        return {
          sourceId: source.receipt.responseId,
          head: requireHeadRowInTx(tx, input.workspaceId, input.nextHead?.knowledgeBaseId),
          committedRevision: admission.candidateRevision,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.source.register',
      keyFromInput: (input: SourceRegisterInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_source',
        responseId: input.sourceId,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: SourceRegisterInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: SourceRegisterInput) => {
        checkPriorAuditOnReceiptMiss(
          tx,
          input.workspaceId,
          input.requestId,
          'knowledge.source.register',
          'knowledge-source:'
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: SourceRegisterInput): { readonly ok: true } => {
      if (!input.expectedHead || !input.nextHead || !input.audits) {
        invalidRequest('source-register-commit-required', 'apply');
      }
      if (input.originatingThreadId) {
        const vis = checkThreadVisibilityInTx(
          ctx.tx,
          input.workspaceId,
          input.originatingThreadId,
          input.caller
        );
        if (!vis.exists) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Knowledge',
            check: 'source-origin-thread',
            stage: 'apply',
          });
        }
        if (!vis.readable) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'Knowledge',
            check: 'source-origin-thread',
            stage: 'apply',
          });
        }
      }
      if (input.originatingTurnId) {
        const turnRow = ctx.tx.get<{ readonly id: string; readonly thread_id: string }>(
          'SELECT id, thread_id FROM control_turns WHERE id = ?',
          input.originatingTurnId
        );
        if (!turnRow) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Knowledge',
            check: 'source-origin-turn',
            stage: 'apply',
          });
        }
        if (input.originatingThreadId && turnRow.thread_id !== input.originatingThreadId) {
          invalidRequest('source-origin-turn-thread-mismatch', 'apply');
        }
        const vis = checkThreadVisibilityInTx(
          ctx.tx,
          input.workspaceId,
          turnRow.thread_id,
          input.caller
        );
        if (!vis.exists || !vis.readable) {
          throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
            owner: 'Knowledge',
            check: 'source-origin-turn-thread',
            stage: 'apply',
          });
        }
      }
      casUpdateHeadInTx(ctx.tx, input.expectedHead, input.nextHead);
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  },

  notebookCreateCommit: defineNotebookHeadPublishOp(
    'knowledge.notebook.create-commit',
    'knowledge.notebook.create'
  ),
  notebookUpdateCommit: defineNotebookHeadPublishOp(
    'knowledge.notebook.update-commit',
    'knowledge.notebook.update'
  ),
  notebookDeleteCommit: defineNotebookHeadPublishOp(
    'knowledge.notebook.delete-commit',
    'knowledge.notebook.delete'
  ),
  notebookRestoreCommit: defineNotebookHeadPublishOp(
    'knowledge.notebook.restore-commit',
    'knowledge.notebook.restore'
  ),
  proposalReverseCommit: defineNotebookHeadPublishOp(
    'knowledge.proposal.reverse-commit',
    'knowledge.proposal.reverse'
  ),
  packageImportCommit: defineNotebookHeadPublishOp(
    'knowledge.package.import-commit',
    'knowledge.package.import'
  ),

  proposalDraftCommit: {
    kind: 'write',
    op: 'knowledge.proposal.draft-commit',
    families: ['workspace'],
    validateInput: (payload: unknown): ProposalDraftInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = ProposalDraftPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        requestId: record?.requestId,
        actor: record?.actor,
        proposalId:
          record?.proposalId ??
          (record?.proposal as { readonly proposalId?: unknown } | undefined)?.proposalId,
        semanticInput: record?.semanticInput,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest('proposal-draft-payload');
      let proposal: ControlKnowledgeProposal | undefined;
      if (record?.proposal !== undefined) {
        try {
          proposal = decodeControlKnowledgeProposal({
            ...(record?.proposal as Record<string, unknown>),
            requiredFeatures: [],
          });
        } catch {
          invalidRequest('proposal-draft-record');
        }
        if (
          proposal.workspaceId !== parsed.data.workspaceId ||
          proposal.proposalId !== parsed.data.proposalId
        ) {
          invalidRequest('proposal-draft-owner');
        }
      }
      assertActorIsCaller(parsed.data.actor, caller);
      if (parsed.data.audits) {
        validateAuditsForWorkspace(parsed.data.workspaceId, parsed.data.audits);
      }
      return { ...parsed.data, caller, proposal };
    },
    bindSubject: (input: ProposalDraftInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: ProposalDraftInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as ProposalDraftOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: ProposalDraftInput) => input.proposalId,
      key: (result: ProposalDraftOutput) => result.proposalState.proposal.proposalId,
      project: (
        tx: StorageReadTx,
        input: ProposalDraftInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): ProposalDraftOutput => {
        if (!source.receipt) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-draft-receipt',
            stage: 'project',
          });
        }
        requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.proposal.draft',
          resource: `knowledge-proposal:${source.receipt.responseId}`,
        });
        const stored = readProposalRowInTx(tx, input.workspaceId, source.receipt.responseId);
        if (!stored) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-draft-missing',
            stage: 'project',
          });
        }
        return {
          proposalState: stored.state,
          head: requireHeadRowInTx(tx, input.workspaceId, stored.state.proposal.knowledgeBaseId),
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.proposal.draft',
      keyFromInput: (input: ProposalDraftInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_proposal',
        responseId: input.proposalId,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: ProposalDraftInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: ProposalDraftInput) => {
        checkPriorAuditOnReceiptMiss(
          tx,
          input.workspaceId,
          input.requestId,
          'knowledge.proposal.draft'
        );
        if (readProposalRowInTx(tx, input.workspaceId, input.proposalId)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'prior-proposal-without-receipt',
            stage: 'replay',
          });
        }
      },
    },
    handler: (ctx: StorageWriteContext, input: ProposalDraftInput): { readonly ok: true } => {
      if (!input.proposal || !input.audits) {
        invalidRequest('proposal-draft-commit-required', 'apply');
      }
      const currentHead = requireHeadRowInTx(
        ctx.tx,
        input.workspaceId,
        input.proposal.knowledgeBaseId
      );
      if (currentHead.notebookCommit !== input.proposal.baseRevision) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'proposal-draft-base-stale',
          stage: 'apply',
        });
      }
      const existing = readProposalRowInTx(ctx.tx, input.workspaceId, input.proposal.proposalId);
      if (existing) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'proposal-already-exists',
          stage: 'apply',
        });
      }
      ctx.tx.run(
        `INSERT INTO knowledge_notebook_proposals
           (workspace_id, knowledge_base_id, proposal_id, record_json, reviews_json)
         VALUES (?, ?, ?, ?, '[]')`,
        input.proposal.workspaceId,
        input.proposal.knowledgeBaseId,
        input.proposal.proposalId,
        encodeControlKnowledgeProposalV1(input.proposal)
      );
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  },

  proposalReadRow: {
    kind: 'read',
    op: 'knowledge.proposal.read-row',
    families: ['workspace'],
    validateInput: (payload: unknown): ProposalReadInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = ProposalReadPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        proposalId: record?.proposalId,
      });
      if (!parsed.success) invalidRequest('proposal-read-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: ProposalReadInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: ProposalReadInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as ProposalReadOutput,
    handler: (ctx: StorageReadContext, input: ProposalReadInput): ProposalReadOutput => {
      const stored = readProposalRowInTx(ctx.tx, input.workspaceId, input.proposalId);
      const head = readHeadRowInTx(
        ctx.tx,
        input.workspaceId,
        stored?.state.proposal.knowledgeBaseId
      );
      return {
        proposalState: stored?.state ?? null,
        head,
      };
    },
  },

  proposalListRows: {
    kind: 'read',
    op: 'knowledge.proposal.list-rows',
    families: ['workspace'],
    validateInput: (payload: unknown): ProposalListInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = ProposalListPayloadSchema.safeParse({ workspaceId: record?.workspaceId });
      if (!parsed.success) invalidRequest('proposal-list-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: ProposalListInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: ProposalListInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as ProposalListOutput,
    handler: (ctx: StorageReadContext, input: ProposalListInput): ProposalListOutput => {
      const head = readHeadRowInTx(ctx.tx, input.workspaceId);
      const rows = ctx.tx.all<RawProposalRow>(
        `SELECT workspace_id, knowledge_base_id, proposal_id, record_json, reviews_json
         FROM knowledge_notebook_proposals
         WHERE workspace_id = ?
         ORDER BY proposal_id`,
        input.workspaceId
      );
      return {
        head,
        proposals: rows.map((row) => decodeRawProposalRow(input.workspaceId, row).state),
      };
    },
  },

  proposalReviewCommit: {
    kind: 'write',
    op: 'knowledge.proposal.review-commit',
    families: ['workspace'],
    validateInput: (payload: unknown): ProposalReviewInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = ProposalReviewPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        requestId: record?.requestId,
        actor: record?.actor,
        proposalId: record?.proposalId,
        reviewId:
          record?.reviewId ??
          (record?.review as { readonly reviewId?: unknown } | undefined)?.reviewId,
        review: record?.review,
        semanticInput: record?.semanticInput,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest('proposal-review-payload');
      if (parsed.data.actor.kind !== 'user') invalidRequest('proposal-review-human-only');
      assertActorIsCaller(parsed.data.actor, caller);
      if (parsed.data.review && parsed.data.review.reviewId !== parsed.data.reviewId) {
        invalidRequest('proposal-review-id-mismatch');
      }
      let expectedHead: ControlKnowledgeHead | undefined;
      let nextHead: ControlKnowledgeHead | undefined;
      if (parsed.data.review?.decision === 'accepted') {
        try {
          expectedHead = decodeControlKnowledgeHead({
            ...(record?.expectedHead as Record<string, unknown>),
            requiredFeatures: [],
          });
          nextHead = decodeControlKnowledgeHead({
            ...(record?.nextHead as Record<string, unknown>),
            requiredFeatures: [],
          });
        } catch {
          invalidRequest('proposal-review-head');
        }
        if (
          expectedHead.workspaceId !== parsed.data.workspaceId ||
          nextHead.workspaceId !== parsed.data.workspaceId ||
          expectedHead.knowledgeBaseId !== nextHead.knowledgeBaseId ||
          expectedHead.notebookCommit !== parsed.data.review.baseRevision ||
          nextHead.notebookCommit !== parsed.data.review.candidateRevision
        ) {
          invalidRequest('proposal-review-head-mismatch');
        }
      }
      if (parsed.data.audits) {
        validateAuditsForWorkspace(parsed.data.workspaceId, parsed.data.audits);
      }
      return { ...parsed.data, caller, expectedHead, nextHead };
    },
    bindSubject: (input: ProposalReviewInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: ProposalReviewInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as ProposalReviewOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: ProposalReviewInput) => input.reviewId,
      key: (result: ProposalReviewOutput) => result.review.reviewId,
      project: (
        tx: StorageReadTx,
        input: ProposalReviewInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): ProposalReviewOutput => {
        if (!source.receipt) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-receipt',
            stage: 'project',
          });
        }
        requireWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.proposal.decide',
          resource: `knowledge-proposal:${input.proposalId}`,
        });
        const stored = readProposalRowInTx(tx, input.workspaceId, input.proposalId);
        if (!stored) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-missing',
            stage: 'project',
          });
        }
        const review = stored.state.reviews.find(
          (entry) => entry.reviewId === source.receipt!.responseId
        );
        if (!review) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-entry-missing',
            stage: 'project',
          });
        }
        if (review.decision === 'accepted') {
          const admitRow = requireWorkspaceAuditRow(tx, {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            action: 'knowledge.notebook.admit',
            resource: `knowledge-notebook:${stored.state.proposal.candidateRevision}`,
          });
          parseVerifiedNotebookAdmission(admitRow.notebook_admission_json, {
            requestId: input.requestId,
            candidateRevision: stored.state.proposal.candidateRevision,
          });
        }
        return {
          proposalState: stored.state,
          review,
          head: requireHeadRowInTx(tx, input.workspaceId, stored.state.proposal.knowledgeBaseId),
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.proposal.decide',
      keyFromInput: (input: ProposalReviewInput) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          proposalId: input.proposalId,
          actorId: input.actor.id,
        },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_proposal_review',
        responseId: input.reviewId,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: ProposalReviewInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: ProposalReviewInput) => {
        checkPriorAuditOnReceiptMiss(
          tx,
          input.workspaceId,
          input.requestId,
          'knowledge.proposal.decide',
          'knowledge-notebook:'
        );
        const stored = readProposalRowInTx(tx, input.workspaceId, input.proposalId);
        if (
          stored?.state.reviews.some(
            (entry) => entry.reviewId === input.reviewId || entry.requestId === input.requestId
          )
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'prior-review-without-receipt',
            stage: 'replay',
          });
        }
      },
    },
    handler: (ctx: StorageWriteContext, input: ProposalReviewInput): { readonly ok: true } => {
      if (!input.review || !input.audits) {
        invalidRequest('proposal-review-commit-required', 'apply');
      }
      const stored = readProposalRowInTx(ctx.tx, input.workspaceId, input.proposalId);
      if (!stored) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'Knowledge',
          check: 'proposal-not-found',
          stage: 'apply',
        });
      }
      const latest = stored.state.reviews.at(-1);
      if (latest && (latest.decision === 'accepted' || latest.decision === 'rejected')) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'proposal-already-decided',
          stage: 'apply',
        });
      }
      let nextReviews: KnowledgeProposalReviewRecord[];
      try {
        nextReviews = validateProposalReviews(stored.state.proposal, [
          ...stored.state.reviews,
          input.review,
        ]);
      } catch (error: unknown) {
        throw new StorageOperationRefusalError(
          'conflict',
          { owner: 'Knowledge', check: 'proposal-review-validate', stage: 'apply' },
          { cause: error }
        );
      }
      const appended = nextReviews.at(-1)!;
      if (input.review.decision === 'accepted') {
        if (!input.expectedHead || !input.nextHead) {
          invalidRequest('proposal-review-head-required', 'apply');
        }
        casUpdateHeadInTx(ctx.tx, input.expectedHead, input.nextHead);
      }
      const updated = ctx.tx.run(
        `UPDATE knowledge_notebook_proposals
         SET reviews_json = ?
         WHERE workspace_id = ? AND knowledge_base_id = ? AND proposal_id = ?
           AND record_json = ? AND reviews_json = ?`,
        JSON.stringify([
          ...stored.rawReviews,
          writeRetainedV1({ ...appended, requiredFeatures: [] }),
        ]),
        stored.row.workspace_id,
        stored.row.knowledge_base_id,
        stored.row.proposal_id,
        stored.row.record_json,
        stored.row.reviews_json
      );
      if (updated.changes !== 1) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'proposal-review-cas',
          stage: 'apply',
        });
      }
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  },
});

const ProposalIdPattern = /^kp_[a-f0-9]{64}$/;

const UserMemoryEvidenceReadPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  priorAdmissionRequestId: RequestIdSchema.optional(),
  proposalDecisionCheck: z
    .strictObject({
      requestId: RequestIdSchema,
      proposalId: z.string().regex(ProposalIdPattern),
    })
    .optional(),
});

const UserMemoryStageAuditPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  audits: z.array(KernelAuditEventSchema).min(1).max(8),
});

const UserMemoryCommitPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  responseId: z.string().min(1).optional(),
  proposalId: z.string().regex(ProposalIdPattern).optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

interface UserMemoryEvidenceReadInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly priorAdmissionRequestId?: string | undefined;
  readonly proposalDecisionCheck?:
    | { readonly requestId: string; readonly proposalId: string }
    | undefined;
}

/** Off-Main User Memory evidence read snapshot from `user.sqlite`. */
export interface UserMemoryEvidenceReadOutput {
  readonly initialized: boolean;
  readonly captures: readonly (string | null)[];
  readonly priorSourceAdmission: string | null;
  readonly priorProposalDecisions: number;
}

interface UserMemoryStageAuditInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly audits: readonly KernelAuditEvent[];
}

interface UserMemoryCommitInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly responseId?: string | undefined;
  readonly proposalId?: string | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface UserMemoryCommitOutput {
  readonly responseId: string;
}

function authorizeUserMemoryCaller(
  _ctx: StorageReadContext,
  input: { readonly userId: string; readonly caller: StorageCaller }
) {
  if (input.caller.kind === 'user' && input.caller.userId === input.userId) {
    return { allowed: true as const, grant: input.caller };
  }
  return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
}

function validateAuditsForUser(audits: readonly KernelAuditEvent[]): void {
  for (const event of audits) {
    if (event.workspaceId !== null) {
      invalidRequest('user-audit-workspace-must-be-null', 'validate');
    }
  }
}

function checkPriorUserAuditOnReceiptMiss(
  tx: StorageReadTx,
  requestId: string,
  action: string
): void {
  const prior = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM audit_events
     WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'
     LIMIT 1`,
    requestId,
    action
  );
  if (prior) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-prior-effect-without-receipt',
      stage: 'replay',
    });
  }
}

function defineUserMemoryCommitOp(op: string, commandName: string, responseKind: string) {
  return {
    kind: 'write' as const,
    op,
    families: ['user'] as const,
    validateInput: (payload: unknown): UserMemoryCommitInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryCommitPayloadSchema.safeParse({
        userId: record?.userId,
        requestId: record?.requestId,
        actor: record?.actor,
        responseId: record?.responseId,
        proposalId: record?.proposalId,
        semanticInput: record?.semanticInput,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest(`${commandName}-user-payload`);
      if (parsed.data.actor.kind !== 'user' || parsed.data.actor.id !== parsed.data.userId) {
        invalidRequest(`${commandName}-user-actor-self`);
      }
      assertActorIsCaller(parsed.data.actor, caller);
      if (parsed.data.audits) {
        validateAuditsForUser(parsed.data.audits);
      }
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryCommitInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryCommitInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryCommitOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: UserMemoryCommitInput) =>
        input.responseId ?? null,
      key: (result: UserMemoryCommitOutput) => result.responseId,
      project: (
        tx: StorageReadTx,
        input: UserMemoryCommitInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): UserMemoryCommitOutput => {
        if (!source.receipt) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-missing-receipt',
            stage: 'project',
          });
        }
        const auditRow = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM audit_events
           WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'
           LIMIT 1`,
          input.requestId,
          commandName
        );
        if (!auditRow) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: `user-missing-audit-${commandName}`,
            stage: 'project',
          });
        }
        return { responseId: source.receipt.responseId };
      },
    },
    receipt: {
      mode: 'required' as const,
      commandName,
      allocatedIdField: 'responseId' as const,
      keyFromInput: (input: UserMemoryCommitInput) => ({
        requestId: input.requestId,
        scope: input.proposalId
          ? { userId: input.userId, proposalId: input.proposalId, actorId: input.actor.id }
          : { userId: input.userId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind,
        responseId: input.responseId ?? 'replay-probe',
      }),
      authorizeReplay: (ctx: StorageReadContext, input: UserMemoryCommitInput) =>
        authorizeUserMemoryCaller(ctx, input),
      checkPriorEffectOnMiss: (tx: StorageReadTx, input: UserMemoryCommitInput) => {
        checkPriorUserAuditOnReceiptMiss(tx, input.requestId, commandName);
      },
    },
    handler: (ctx: StorageWriteContext, input: UserMemoryCommitInput): { readonly ok: true } => {
      if (!input.responseId || !input.audits) {
        invalidRequest(`${commandName}-user-commit-required`, 'apply');
      }
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  };
}

/** Registered off-Main User Memory storage operations (`user.sqlite`, strict self-only authority). */
export const userMemoryStorageOperations = defineOwnerStorageOperations('Knowledge', {
  evidenceRead: {
    kind: 'read',
    op: 'knowledge.memory.evidence-read',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryEvidenceReadInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryEvidenceReadPayloadSchema.safeParse({
        userId: record?.userId,
        priorAdmissionRequestId: record?.priorAdmissionRequestId,
        proposalDecisionCheck: record?.proposalDecisionCheck,
      });
      if (!parsed.success) invalidRequest('user-evidence-read-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryEvidenceReadInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryEvidenceReadInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryEvidenceReadOutput,
    handler: (
      ctx: StorageReadContext,
      input: UserMemoryEvidenceReadInput
    ): UserMemoryEvidenceReadOutput => {
      const initRow = ctx.tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM audit_events
         WHERE workspace_id IS NULL AND action = 'knowledge.notebook.initialize'
         LIMIT 1`
      );
      const captureRows = ctx.tx.all<{ readonly resource: string | null }>(
        `SELECT resource FROM audit_events
         WHERE workspace_id IS NULL AND action = 'knowledge.source.register'`
      );
      const priorSourceRow = input.priorAdmissionRequestId
        ? ctx.tx.get<{ readonly notebook_admission_json: string | null }>(
            `SELECT notebook_admission_json FROM audit_events
             WHERE workspace_id IS NULL AND request_id = ?
               AND action = 'knowledge.notebook.admit'
               AND resource LIKE 'knowledge-source:%'
             LIMIT 1`,
            input.priorAdmissionRequestId
          )
        : undefined;
      const proposalDecisionRow = input.proposalDecisionCheck
        ? ctx.tx.get<{ readonly count: number }>(
            `SELECT COUNT(*) AS count FROM audit_events
             WHERE workspace_id IS NULL AND request_id = ?
               AND action = 'knowledge.proposal.decide'
               AND resource = ?`,
            input.proposalDecisionCheck.requestId,
            `knowledge-proposal:${input.proposalDecisionCheck.proposalId}`
          )
        : undefined;
      return {
        initialized: initRow !== undefined,
        captures: captureRows.map((row) => row.resource),
        priorSourceAdmission: priorSourceRow?.notebook_admission_json ?? null,
        priorProposalDecisions: proposalDecisionRow?.count ?? 0,
      };
    },
  },

  stageAudit: {
    kind: 'write',
    op: 'knowledge.memory.stage-audit',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryStageAuditInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryStageAuditPayloadSchema.safeParse({
        userId: record?.userId,
        audits: record?.audits,
      });
      if (!parsed.success) invalidRequest('user-stage-audit-payload');
      validateAuditsForUser(parsed.data.audits);
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryStageAuditInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryStageAuditInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      input: UserMemoryStageAuditInput
    ): { readonly ok: true } => {
      for (const audit of input.audits) {
        appendAuditEvent(ctx.tx, audit);
      }
      return { ok: true };
    },
  },

  createCommit: defineUserMemoryCommitOp(
    'knowledge.memory.create-commit',
    'knowledge.notebook.create',
    'knowledge_notebook_revision'
  ),

  updateCommit: defineUserMemoryCommitOp(
    'knowledge.memory.update-commit',
    'knowledge.notebook.update',
    'knowledge_notebook_revision'
  ),

  restoreCommit: defineUserMemoryCommitOp(
    'knowledge.memory.restore-commit',
    'knowledge.notebook.restore',
    'knowledge_notebook_revision'
  ),

  deleteCommit: defineUserMemoryCommitOp(
    'knowledge.memory.delete-commit',
    'knowledge.notebook.delete',
    'knowledge_notebook_revision'
  ),

  sourceRegisterCommit: defineUserMemoryCommitOp(
    'knowledge.memory.source-register-commit',
    'knowledge.source.register',
    'knowledge_source'
  ),

  proposalDecideCommit: defineUserMemoryCommitOp(
    'knowledge.memory.proposal-decide-commit',
    'knowledge.proposal.decide',
    'knowledge_proposal_review'
  ),
});

/** Storage operation bundles that Knowledge registers in the storage worker. */
export const knowledgeStorageBundles: readonly SealedStorageOperationBundle[] = [
  knowledgeStorageOperations,
  userMemoryStorageOperations,
];
