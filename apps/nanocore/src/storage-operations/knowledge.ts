import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  type KernelAuditEvent,
  KernelAuditEventSchema,
  KnowledgeBaseIdSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeNotebookRevisionSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  UserIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  type ControlKnowledgeHead,
  type ControlKnowledgeProposal,
  type ControlKnowledgeProposalState,
  type ControlUserMemoryHead,
  type ControlUserMemoryProposal,
  type ControlUserMemoryProposalState,
  decodeControlKnowledgeHead,
  decodeControlKnowledgeHeadRow,
  decodeControlKnowledgeProposal,
  decodeControlUserMemoryProposal,
  deriveUserMemoryReviewId,
  encodeControlKnowledgeHeadV1,
  encodeControlKnowledgeProposalV1,
  encodeControlUserMemoryProposalV1,
  type KnowledgeProposalReviewRecord,
  KnowledgeProposalReviewRecordSchema,
  UNAMBIGUOUS_KNOWLEDGE_HEAD_CORE_SQL,
  type UserMemoryProposalReviewRecord,
  validateProposalReviews,
  validateUserMemoryProposalReviews,
} from '../knowledge/knowledge-records.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { NotebookAdmissionRetainedV1Schema } from '../policy/retained-records-v1.js';
import { readThreadRow } from '../runtime/history-records.js';
import { MAINTENANCE_ADMITTED } from '../runtime/knowledge-work-operations.js';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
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

/** What the Audit of an applied schema names: the stored report, by its digest. */
export const SCHEMA_REPORT_RESOURCE = 'knowledge-schema-report:';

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
  committedRevision: KnowledgeNotebookRevisionSchema.optional(),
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

const SchemaApplyPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  reportDigest: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(2).optional(),
});

interface SchemaApplyInput extends z.infer<typeof SchemaApplyPayloadSchema> {
  readonly caller: StorageCaller;
  readonly expectedHead?: ControlKnowledgeHead | undefined;
  readonly nextHead?: ControlKnowledgeHead | undefined;
}

export interface SchemaApplyOutput {
  /** The stored report of what the change did. */
  readonly reportDigest: string;
  readonly head: ControlKnowledgeHead;
}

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
  readonly baseRevision: string | null;
  readonly sourceReferences: readonly string[];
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
  readonly sourceReferences: readonly string[];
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
  readonly admittedProducer?: ActorRef | undefined;
  readonly admittedSourceReferences?: readonly string[] | undefined;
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

export function decodeRawProposalRow(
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

interface RawAuditEvidenceRow {
  readonly action: string;
  readonly resource: string | null;
  readonly actor_json: string | null;
  readonly notebook_admission_json: string | null;
  readonly created_at?: string | undefined;
  readonly occurred_at?: string | undefined;
  readonly summary?: string | undefined;
  readonly request_id?: string | null | undefined;
}

/**
 * Verifies a receipt miss or expiry without relying on the expired row for result derivation (A-PRT-109).
 * Refuses missing live receipts inside the 7-day window, missing receipts before the prune horizon,
 * and expired rows whose identity, input digest, or (when required) creation timestamp contradict
 * the owner's durable records (A-PRT-106).
 */
function verifyExpiredOrPrunedReceiptInTx(
  tx: StorageReadTx,
  input: {
    readonly commitTimestamp: string;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
    readonly expectedResponseId: string;
    readonly expectedInputDigest: string;
    readonly requireTimestampMatchOnExpired?: boolean | undefined;
    readonly checkPrefix: string;
  }
): void {
  const commitMs = Date.parse(input.commitTimestamp);
  if (!Number.isFinite(commitMs)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `${input.checkPrefix}-invalid-commit-time`,
      stage: 'replay',
    });
  }
  if (input.expiredReceipt !== null) {
    if (
      input.expiredReceipt.responseId !== input.expectedResponseId ||
      `sha256:${input.expiredReceipt.inputHash}` !== input.expectedInputDigest ||
      (input.requireTimestampMatchOnExpired &&
        input.expiredReceipt.createdAt !== input.commitTimestamp)
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: `${input.checkPrefix}-expired-receipt-contradiction`,
        stage: 'replay',
      });
    }
    return;
  }
  const expiresMs = commitMs + DEFAULT_IDEMPOTENCY_TTL_MS;
  if (Date.now() < expiresMs) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `${input.checkPrefix}-live-receipt-missing`,
      stage: 'replay',
    });
  }
  const horizon = tx.get<{ readonly pruned_through_ms: number }>(
    'SELECT pruned_through_ms FROM receipt_prune_horizon WHERE id = 1'
  );
  if (horizon && horizon.pruned_through_ms < expiresMs) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `${input.checkPrefix}-receipt-missing-before-prune-horizon`,
      stage: 'replay',
    });
  }
}

type ExpectedAdmissionAuthority =
  | { readonly kind: 'direct'; readonly instructionReference: string }
  | { readonly kind: 'proposal'; readonly proposalId: string }
  | {
      readonly kind: 'delegated';
      readonly settingReference: string;
      readonly settingDigest: string;
    };

function semanticInputDigest(semanticInput: Readonly<Record<string, unknown>>): string {
  return `sha256:${sha256CanonicalJson(semanticInput)}`;
}

function parseStoredActorStrict(rawJson: string | null, stage: string): ActorRef {
  if (!rawJson) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'missing-audit-actor',
      stage,
    });
  }
  try {
    const parsed = ActorRefSchema.safeParse(JSON.parse(rawJson));
    if (!parsed.success) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'invalid-audit-actor',
        stage,
      });
    }
    return parsed.data;
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'invalid-audit-actor', stage },
      { cause: error }
    );
  }
}

function parseVerifiedNotebookAdmission(
  rawJson: string | null,
  expected: {
    readonly ownerScope?: KnowledgeOwnerScope | undefined;
    readonly requestId?: string | undefined;
    readonly authority?: ExpectedAdmissionAuthority | undefined;
    readonly candidateRevision?: string | undefined;
    readonly baseRevision?: string | null | undefined;
    readonly inputDigest?: string | undefined;
    readonly producer?: ActorRef | undefined;
  },
  stage = 'project'
): KnowledgeNotebookAdmission {
  if (!rawJson) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'missing-notebook-admission',
      stage,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'invalid-notebook-admission', stage },
      { cause: error }
    );
  }
  const checked = NotebookAdmissionRetainedV1Schema.safeParse(parsed);
  if (!checked.success) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'invalid-notebook-admission',
      stage,
    });
  }
  const admission = checked.data;
  if (
    (expected.ownerScope !== undefined &&
      !isDeepStrictEqual(admission.ownerScope, expected.ownerScope)) ||
    (expected.requestId !== undefined && admission.requestId !== expected.requestId) ||
    (expected.authority !== undefined &&
      !isDeepStrictEqual(admission.authority, expected.authority)) ||
    (expected.candidateRevision !== undefined &&
      admission.candidateRevision !== expected.candidateRevision) ||
    (expected.baseRevision !== undefined && admission.baseRevision !== expected.baseRevision) ||
    (expected.inputDigest !== undefined && admission.inputDigest !== expected.inputDigest) ||
    (expected.producer !== undefined && !isDeepStrictEqual(admission.producer, expected.producer))
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'notebook-admission-mismatch',
      stage,
    });
  }
  return admission;
}

function requireExactWorkspaceAuditRow(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly action: string;
    readonly resource: string;
    readonly actor: ActorRef;
  }
): RawAuditEvidenceRow {
  const rows = tx.all<RawAuditEvidenceRow>(
    `SELECT action, resource, actor_json, notebook_admission_json FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ? AND resource = ? AND outcome = 'succeeded'`,
    input.workspaceId,
    input.requestId,
    input.action,
    input.resource
  );
  const matching = rows.filter((row) =>
    isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'project'), input.actor)
  );
  if (matching.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `missing-audit-${input.action}`,
      stage: 'project',
    });
  }
  return matching[0]!;
}

function verifyWorkspaceAdmissionAuditPair(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly admitResource: string;
    readonly completionResource: string;
    readonly authority: ExpectedAdmissionAuthority;
    readonly candidateRevision?: string | undefined;
    readonly baseRevision?: string | null | undefined;
    readonly inputDigest: string;
    readonly producer?: ActorRef | undefined;
  }
): KnowledgeNotebookAdmission {
  const admitRow = requireExactWorkspaceAuditRow(tx, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    action: 'knowledge.notebook.admit',
    resource: input.admitResource,
    actor: input.actor,
  });
  const completionRow = requireExactWorkspaceAuditRow(tx, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    action: input.commandName,
    resource: input.completionResource,
    actor: input.actor,
  });
  const expected = {
    ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
    requestId: input.requestId,
    authority: input.authority,
    candidateRevision: input.candidateRevision,
    baseRevision: input.baseRevision,
    inputDigest: input.inputDigest,
    producer: input.producer,
  };
  const admitAdmission = parseVerifiedNotebookAdmission(
    admitRow.notebook_admission_json,
    expected,
    'project'
  );
  const completionAdmission = parseVerifiedNotebookAdmission(
    completionRow.notebook_admission_json,
    expected,
    'project'
  );
  if (!isDeepStrictEqual(admitAdmission, completionAdmission)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'notebook-admission-disagreement',
      stage: 'project',
    });
  }
  return admitAdmission;
}

function collectScopedWorkspaceAuditRows(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly authority?: ExpectedAdmissionAuthority | undefined;
    readonly expectedCompletionResource?: string | undefined;
    readonly corruptAdmitResourcePrefix?: string | undefined;
  }
): {
  readonly completionRows: readonly RawAuditEvidenceRow[];
  readonly admitRows: readonly RawAuditEvidenceRow[];
} {
  const actions = input.authority
    ? [input.commandName, 'knowledge.notebook.admit']
    : [input.commandName];
  const rows =
    actions.length === 2
      ? tx.all<RawAuditEvidenceRow>(
          `SELECT action, resource, actor_json, notebook_admission_json FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'
             AND action IN (?, 'knowledge.notebook.admit')`,
          input.workspaceId,
          input.requestId,
          input.commandName
        )
      : tx.all<RawAuditEvidenceRow>(
          `SELECT action, resource, actor_json, notebook_admission_json FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'
             AND action = ?`,
          input.workspaceId,
          input.requestId,
          input.commandName
        );

  const completionRows: RawAuditEvidenceRow[] = [];
  const admitRows: RawAuditEvidenceRow[] = [];
  for (const row of rows) {
    const storedActor = parseStoredActorStrict(row.actor_json, 'replay');
    if (!isDeepStrictEqual(storedActor, input.actor)) continue;
    if (row.action === input.commandName) {
      if (
        input.expectedCompletionResource !== undefined &&
        row.resource !== input.expectedCompletionResource
      ) {
        continue;
      }
      completionRows.push(row);
      continue;
    }
    if (row.action === 'knowledge.notebook.admit' && input.authority) {
      if (!row.notebook_admission_json) {
        if (
          input.corruptAdmitResourcePrefix === undefined ||
          row.resource?.startsWith(input.corruptAdmitResourcePrefix)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'missing-notebook-admission',
            stage: 'replay',
          });
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.notebook_admission_json);
      } catch (error: unknown) {
        if (
          input.corruptAdmitResourcePrefix === undefined ||
          row.resource?.startsWith(input.corruptAdmitResourcePrefix)
        ) {
          throw new StorageOperationRefusalError(
            'recovery_required',
            { owner: 'Knowledge', check: 'invalid-notebook-admission', stage: 'replay' },
            { cause: error }
          );
        }
        continue;
      }
      const checked = NotebookAdmissionRetainedV1Schema.safeParse(parsed);
      if (!checked.success) {
        if (
          input.corruptAdmitResourcePrefix === undefined ||
          row.resource?.startsWith(input.corruptAdmitResourcePrefix)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'invalid-notebook-admission',
            stage: 'replay',
          });
        }
        continue;
      }
      if (isDeepStrictEqual(checked.data.authority, input.authority)) {
        admitRows.push(row);
      }
    }
  }
  return { completionRows, admitRows };
}

/**
 * Pre-update Workers wrote Knowledge commits under their Turn's triggerActor (mostly the responsible
 * User) instead of the Agent. When an Agent repeats the same requestId across the update, the receipt
 * misses under the new actorId; matching the prior non-agent or direct delegator Audit row refuses
 * with idempotency_key_conflict rather than executing twice or raising recovery_required.
 */
function hasPriorPreUpdateWorkerAuditInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: readonly ActorRef[] | undefined;
  }
): boolean {
  if (input.actor.kind !== 'agent') return false;
  const responsibleUserId = input.actor.responsibleUserId;
  const directDelegator = input.delegatedBy?.[0];
  if (!responsibleUserId && !directDelegator) return false;
  const rows = tx.all<{ readonly actor_json: string | null }>(
    `SELECT actor_json FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
    input.workspaceId,
    input.requestId,
    input.commandName
  );
  return rows.some((row) => {
    const storedActor = parseStoredActorStrict(row.actor_json, 'replay');
    if (isDeepStrictEqual(storedActor, input.actor)) return false;
    if (directDelegator && isDeepStrictEqual(storedActor, directDelegator)) return true;
    return (
      responsibleUserId !== null &&
      storedActor.kind !== 'agent' &&
      responsibleUserIdForActor(storedActor) === responsibleUserId
    );
  });
}

function findPriorDirectWorkspaceAdmission(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: readonly ActorRef[] | undefined;
    /** Without it, the request itself is the authority. */
    readonly authority?: ExpectedAdmissionAuthority | undefined;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
    readonly resourceKind: 'notebook' | 'source';
    readonly expectedSourceId?: string | undefined;
  }
): EarlierRequest {
  const authority: ExpectedAdmissionAuthority = input.authority ?? {
    kind: 'direct',
    instructionReference: `${input.commandName}:${input.requestId}`,
  };
  const { completionRows, admitRows } = collectScopedWorkspaceAuditRows(tx, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    commandName: input.commandName,
    actor: input.actor,
    authority,
    corruptAdmitResourcePrefix:
      input.resourceKind === 'notebook' ? 'knowledge-notebook:' : 'knowledge-source:',
  });
  if (completionRows.length === 0 && admitRows.length === 0) {
    if (input.expiredReceipt !== null) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'expired-receipt-without-audit',
        stage: 'replay',
      });
    }
    if (
      hasPriorPreUpdateWorkerAuditInTx(tx, {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        commandName: input.commandName,
        actor: input.actor,
        delegatedBy: input.delegatedBy,
      })
    ) {
      return 'key-used';
    }
    return 'never-happened';
  }
  if (input.expiredReceipt === null) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'prior-effect-without-receipt',
      stage: 'replay',
    });
  }
  if (completionRows.length !== 1 || admitRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'incomplete-prior-audit',
      stage: 'replay',
    });
  }
  const ownerScope: KnowledgeOwnerScope = { kind: 'workspace', workspaceId: input.workspaceId };
  const expectedBase = {
    ownerScope,
    requestId: input.requestId,
    authority,
    producer: input.actor,
  };
  const admitAdmission = parseVerifiedNotebookAdmission(
    admitRows[0]!.notebook_admission_json,
    expectedBase,
    'replay'
  );
  const completionAdmission = parseVerifiedNotebookAdmission(
    completionRows[0]!.notebook_admission_json,
    expectedBase,
    'replay'
  );
  if (!isDeepStrictEqual(admitAdmission, completionAdmission)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'notebook-admission-disagreement',
      stage: 'replay',
    });
  }
  const priorResponseId =
    input.resourceKind === 'notebook'
      ? admitAdmission.candidateRevision
      : (input.expectedSourceId ?? '');
  const expectedResource =
    input.resourceKind === 'notebook'
      ? `knowledge-notebook:${admitAdmission.candidateRevision}`
      : `knowledge-source:${priorResponseId}`;
  if (
    !priorResponseId ||
    admitRows[0]!.resource !== expectedResource ||
    completionRows[0]!.resource !== expectedResource ||
    input.expiredReceipt.responseId !== priorResponseId ||
    admitAdmission.inputDigest !== `sha256:${input.expiredReceipt.inputHash}`
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'prior-audit-receipt-mismatch',
      stage: 'replay',
    });
  }
  return admitAdmission.inputDigest === semanticInputDigest(input.semanticInput)
    ? { repeats: priorResponseId }
    : 'key-used';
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

function defineNotebookHeadPublishOp(
  op: string,
  commandName: string,
  /** By default the request itself is the authority. */
  authorityOf: (input: NotebookHeadPublishInput) => ExpectedAdmissionAuthority = (input) => ({
    kind: 'direct',
    instructionReference: `${commandName}:${input.requestId}`,
  })
) {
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
        const revision = source.receipt ? source.receipt.responseId : input.committedRevision;
        if (!revision) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'missing-revision',
            stage: 'project',
          });
        }
        const resource = `knowledge-notebook:${revision}`;
        const admission = verifyWorkspaceAdmissionAuditPair(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName,
          actor: input.actor,
          admitResource: resource,
          completionResource: resource,
          authority: authorityOf(input),
          candidateRevision: revision,
          inputDigest: semanticInputDigest(input.semanticInput),
          producer: input.actor,
        });
        return {
          notebookRevision: revision,
          baseRevision: admission.baseRevision,
          sourceReferences: admission.sourceReferences,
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
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: NotebookHeadPublishInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest =>
        findPriorDirectWorkspaceAdmission(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName,
          actor: input.actor,
          delegatedBy: input.audits?.[0]?.delegatedBy,
          authority: authorityOf(input),
          semanticInput: input.semanticInput,
          expiredReceipt,
          resourceKind: 'notebook',
        }),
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

const maintenanceEffectPayload = z.strictObject({
  workspaceId: z.string().min(1),
  requestId: z.string().min(1),
});
type MaintenanceEffectInput = z.output<typeof maintenanceEffectPayload> & {
  readonly caller: StorageCaller;
};

const memoryMaintenanceEffectPayload = z.strictObject({
  userId: z.string().min(1),
  requestId: z.string().min(1),
});
type MemoryMaintenanceEffectInput = z.output<typeof memoryMaintenanceEffectPayload> & {
  readonly caller: StorageCaller;
};

/** What one maintenance request has left. Each member is null when there is no such thing. */
export interface MaintenanceEffect {
  /** The revision that the kept Proposal changes, or else the one that the request met. */
  readonly baseRevision: string | null;
  /** The revision that the request published. */
  readonly notebookRevision: string | null;
  readonly proposalId: string | null;
  readonly sourceId: string | null;
}

const delegatedSetting = z.strictObject({
  settingReference: z.string().min(1),
  settingDigest: z.string().min(1),
});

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
        }>(
          `SELECT e.id, e.turn_id, t.thread_id
           FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
           WHERE e.kind = 'item' AND e.is_current = 1 AND e.id = ?`,
          itemId
        );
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
        const sourceId = source.receipt ? source.receipt.responseId : input.sourceId;
        const resource = `knowledge-source:${sourceId}`;
        const admission = verifyWorkspaceAdmissionAuditPair(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.source.register',
          actor: input.actor,
          admitResource: resource,
          completionResource: resource,
          authority: {
            kind: 'direct',
            instructionReference: `knowledge.source.register:${input.requestId}`,
          },
          inputDigest: semanticInputDigest(input.semanticInput),
          producer: input.actor,
        });
        return {
          sourceId,
          head: requireHeadRowInTx(tx, input.workspaceId, input.nextHead?.knowledgeBaseId),
          committedRevision: admission.candidateRevision,
          baseRevision: admission.baseRevision,
          sourceReferences: admission.sourceReferences,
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
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: SourceRegisterInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest =>
        findPriorDirectWorkspaceAdmission(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.source.register',
          actor: input.actor,
          delegatedBy: input.audits?.[0]?.delegatedBy,
          semanticInput: input.semanticInput,
          expiredReceipt,
          resourceKind: 'source',
          expectedSourceId: input.sourceId,
        }),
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
  /** An edit by the Knowledge Manager. The setting of the Workspace that allows it is part of it. */
  notebookMaintainCommit: defineNotebookHeadPublishOp(
    'knowledge.notebook.maintain-commit',
    'knowledge.notebook.maintain',
    ({ semanticInput }) => ({ kind: 'delegated', ...delegatedSetting.parse(semanticInput.setting) })
  ),
  /** What one maintenance request has left in the notebook, whatever became of its Turn. */
  maintenanceEffect: {
    kind: 'read',
    op: 'knowledge.notebook.maintenance-effect',
    families: ['workspace'],
    validateInput: (payload: unknown): MaintenanceEffectInput => {
      const { caller, ...rest } = payload as Record<string, unknown>;
      return { ...maintenanceEffectPayload.parse(rest), caller: parseStorageCaller(caller) };
    },
    bindSubject: (input: MaintenanceEffectInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: MaintenanceEffectInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as MaintenanceEffect,
    handler: ({ tx }: StorageReadContext, input: MaintenanceEffectInput): MaintenanceEffect => {
      const named = (action: string, prefix: string): string | null => {
        const row = tx.get<{ readonly resource: string }>(
          `SELECT resource FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
          input.workspaceId,
          input.requestId,
          action
        );
        return row?.resource.startsWith(prefix) ? row.resource.slice(prefix.length) : null;
      };
      const proposalId = named('knowledge.proposal.draft', 'knowledge-proposal:');
      return {
        baseRevision: proposalId
          ? (readProposalRowInTx(tx, input.workspaceId, proposalId)?.state.proposal.baseRevision ??
            null)
          : named(MAINTENANCE_ADMITTED, 'knowledge-notebook:'),
        notebookRevision: named('knowledge.notebook.maintain', 'knowledge-notebook:'),
        proposalId,
        sourceId: named('knowledge.source.register', 'knowledge-source:'),
      };
    },
  },
  proposalReverseCommit: defineNotebookHeadPublishOp(
    'knowledge.proposal.reverse-commit',
    'knowledge.proposal.reverse'
  ),
  schemaApplyCommit: {
    kind: 'write',
    op: 'knowledge.schema.apply-commit',
    families: ['workspace'],
    validateInput: (payload: unknown): SchemaApplyInput => {
      const {
        caller: rawCaller,
        expectedHead,
        nextHead,
        ...rest
      } = payload as Record<string, unknown>;
      const caller = parseStorageCaller(rawCaller);
      const parsed = SchemaApplyPayloadSchema.safeParse(rest);
      if (!parsed.success) invalidRequest('schema-apply-payload');
      if (parsed.data.actor.kind !== 'user') invalidRequest('schema-apply-human-only');
      assertActorIsCaller(parsed.data.actor, caller);
      const { workspaceId, audits } = parsed.data;
      if (audits) validateAuditsForWorkspace(workspaceId, audits);
      if (expectedHead === undefined || nextHead === undefined) return { ...parsed.data, caller };
      const head = (value: unknown): ControlKnowledgeHead => {
        try {
          return decodeControlKnowledgeHead({ ...(value as object), requiredFeatures: [] });
        } catch {
          return invalidRequest('schema-apply-head');
        }
      };
      const expected = head(expectedHead);
      const next = head(nextHead);
      if (
        expected.workspaceId !== workspaceId ||
        next.workspaceId !== workspaceId ||
        expected.notebookCommit === next.notebookCommit
      )
        invalidRequest('schema-apply-head-must-advance-notebook');
      return { ...parsed.data, caller, expectedHead: expected, nextHead: next };
    },
    bindSubject: (input: SchemaApplyInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: SchemaApplyInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as SchemaApplyOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: SchemaApplyInput) => input.reportDigest ?? null,
      key: (result: SchemaApplyOutput) => result.reportDigest,
      project: (
        tx: StorageReadTx,
        input: SchemaApplyInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): SchemaApplyOutput => {
        const reportDigest = source.receipt?.responseId ?? input.reportDigest;
        if (!reportDigest)
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'missing-schema-report',
            stage: 'project',
          });
        requireExactWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.schema.apply',
          resource: `${SCHEMA_REPORT_RESOURCE}${reportDigest}`,
          actor: input.actor,
        });
        return { reportDigest, head: requireHeadRowInTx(tx, input.workspaceId) };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.schema.apply',
      allocatedIdField: 'reportDigest',
      keyFromInput: (input: SchemaApplyInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_schema_report',
        responseId: input.reportDigest ?? 'replay-probe',
      }),
      authorizeReplay: (ctx: StorageReadContext, input: SchemaApplyInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      // Every application leaves one Audit row, which outlives the receipt and names its report.
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: SchemaApplyInput,
        expired: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const { completionRows } = collectScopedWorkspaceAuditRows(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.schema.apply',
          actor: input.actor,
        });
        if (completionRows.length === 0 && !expired) {
          if (
            hasPriorPreUpdateWorkerAuditInTx(tx, {
              workspaceId: input.workspaceId,
              requestId: input.requestId,
              commandName: 'knowledge.schema.apply',
              actor: input.actor,
              delegatedBy: input.audits?.[0]?.delegatedBy,
            })
          ) {
            return 'key-used';
          }
          return 'never-happened';
        }
        if (
          !expired ||
          completionRows.length !== 1 ||
          completionRows[0]?.resource !== `${SCHEMA_REPORT_RESOURCE}${expired.responseId}`
        )
          return 'unknown';
        return semanticInputDigest(input.semanticInput) === `sha256:${expired.inputHash}`
          ? { repeats: expired.responseId }
          : 'key-used';
      },
    },
    handler: (ctx: StorageWriteContext, input: SchemaApplyInput): { readonly ok: true } => {
      const { expectedHead, nextHead, audits, reportDigest } = input;
      if (!expectedHead || !nextHead || !audits || !reportDigest)
        return invalidRequest('schema-apply-commit-required', 'apply');
      casUpdateHeadInTx(ctx.tx, expectedHead, nextHead);
      for (const audit of audits) appendAuditEvent(ctx.tx, audit);
      return { ok: true };
    },
  },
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
        const proposalId = source.receipt ? source.receipt.responseId : input.proposalId;
        requireExactWorkspaceAuditRow(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          action: 'knowledge.proposal.draft',
          resource: `knowledge-proposal:${proposalId}`,
          actor: input.actor,
        });
        const stored = readProposalRowInTx(tx, input.workspaceId, proposalId);
        if (!stored) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-draft-missing',
            stage: 'project',
          });
        }
        const storedPageId =
          'knowledgePageId' in stored.state.proposal.target
            ? stored.state.proposal.target.knowledgePageId
            : null;
        if (
          stored.state.proposal.baseRevision !== input.semanticInput.baseRevision ||
          storedPageId !== input.semanticInput.knowledgePageId
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-draft-mismatch',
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
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ProposalDraftInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const expectedResource = `knowledge-proposal:${input.proposalId}`;
        const { completionRows } = collectScopedWorkspaceAuditRows(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.proposal.draft',
          actor: input.actor,
        });
        const stored = readProposalRowInTx(tx, input.workspaceId, input.proposalId);
        if (
          completionRows.length === 0 &&
          expiredReceipt === null &&
          hasPriorPreUpdateWorkerAuditInTx(tx, {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            commandName: 'knowledge.proposal.draft',
            actor: input.actor,
            delegatedBy: input.audits?.[0]?.delegatedBy,
          })
        ) {
          return 'key-used';
        }
        if (completionRows.length === 0 && stored && expiredReceipt === null) {
          const otherActorAudit = tx.all<{ readonly actor_json: string | null }>(
            `SELECT actor_json FROM audit_events
             WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.proposal.draft'
               AND resource = ? AND outcome = 'succeeded'`,
            input.workspaceId,
            input.requestId,
            expectedResource
          );
          if (
            otherActorAudit.some(
              (row) =>
                !isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'replay'), input.actor)
            )
          ) {
            return 'never-happened';
          }
        }
        if (completionRows.length === 0 && !stored) {
          if (expiredReceipt !== null) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'expired-proposal-draft-without-evidence',
              stage: 'replay',
            });
          }
          return 'never-happened';
        }
        if (expiredReceipt === null) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'prior-proposal-without-receipt',
            stage: 'replay',
          });
        }
        if (
          completionRows.length !== 1 ||
          !stored ||
          completionRows[0]!.resource !== expectedResource ||
          expiredReceipt.responseId !== input.proposalId
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'incomplete-prior-proposal-draft',
            stage: 'replay',
          });
        }
        const storedPageId =
          'knowledgePageId' in stored.state.proposal.target
            ? stored.state.proposal.target.knowledgePageId
            : null;
        if (
          stored.state.proposal.baseRevision !== input.semanticInput.baseRevision ||
          storedPageId !== input.semanticInput.knowledgePageId
        ) {
          return 'key-used';
        }
        return { repeats: input.proposalId };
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
        const reviewId = source.receipt ? source.receipt.responseId : input.reviewId;
        const stored = readProposalRowInTx(tx, input.workspaceId, input.proposalId);
        if (!stored) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-missing',
            stage: 'project',
          });
        }
        const review = stored.state.reviews.find((entry) => entry.reviewId === reviewId);
        if (
          !review ||
          review.requestId !== input.requestId ||
          !isDeepStrictEqual(review.actor, input.actor)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-entry-missing',
            stage: 'project',
          });
        }
        const reviewSemanticInput = {
          workspaceId: input.workspaceId,
          proposalId: input.proposalId,
          decision: review.decision,
          proposalDigest: review.proposalDigest,
          baseRevision: review.baseRevision,
          candidateRevision: review.candidateRevision,
        };
        const expectedInputDigest = semanticInputDigest(input.semanticInput);
        if (semanticInputDigest(reviewSemanticInput) !== expectedInputDigest) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-input-mismatch',
            stage: 'project',
          });
        }
        let admittedProducer: ActorRef | undefined;
        let admittedSourceReferences: readonly string[] | undefined;
        if (review.decision === 'accepted') {
          const admission = verifyWorkspaceAdmissionAuditPair(tx, {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            commandName: 'knowledge.proposal.decide',
            actor: input.actor,
            admitResource: `knowledge-notebook:${stored.state.proposal.candidateRevision}`,
            completionResource: `knowledge-proposal:${input.proposalId}`,
            authority: { kind: 'proposal', proposalId: input.proposalId },
            candidateRevision: stored.state.proposal.candidateRevision,
            baseRevision: stored.state.proposal.baseRevision,
            inputDigest: expectedInputDigest,
          });
          admittedProducer = admission.producer;
          admittedSourceReferences = admission.sourceReferences;
        } else {
          requireExactWorkspaceAuditRow(tx, {
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            action: 'knowledge.proposal.decide',
            resource: `knowledge-proposal:${input.proposalId}`,
            actor: input.actor,
          });
        }
        return {
          proposalState: stored.state,
          review,
          head: requireHeadRowInTx(tx, input.workspaceId, stored.state.proposal.knowledgeBaseId),
          admittedProducer,
          admittedSourceReferences,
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
      authorizeReplay: (
        ctx: StorageReadContext,
        input: ProposalReviewInput,
        existing: StoredIdempotencyReceipt | null
      ) => {
        const decision = authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
        if (!decision.allowed || existing === null) return decision;
        const stored = readProposalRowInTx(ctx.tx, input.workspaceId, input.proposalId);
        const review = stored?.state.reviews.find(
          (entry) =>
            entry.reviewId === existing.responseId &&
            entry.requestId === input.requestId &&
            isDeepStrictEqual(entry.actor, input.actor)
        );
        if (!stored || !review) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-live-receipt-missing-evidence',
            stage: 'replay',
          });
        }
        const storedInputDigest = semanticInputDigest({
          workspaceId: input.workspaceId,
          proposalId: input.proposalId,
          decision: review.decision,
          proposalDigest: review.proposalDigest,
          baseRevision: review.baseRevision,
          candidateRevision: review.candidateRevision,
        });
        if (storedInputDigest !== `sha256:${existing.inputHash}`) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-live-receipt-hash-mismatch',
            stage: 'replay',
          });
        }
        const authority: ExpectedAdmissionAuthority = {
          kind: 'proposal',
          proposalId: input.proposalId,
        };
        const { completionRows, admitRows } = collectScopedWorkspaceAuditRows(ctx.tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.proposal.decide',
          actor: input.actor,
          authority,
          expectedCompletionResource: `knowledge-proposal:${input.proposalId}`,
          corruptAdmitResourcePrefix: 'knowledge-notebook:',
        });
        if (completionRows.length !== 1) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-live-receipt-missing-audit',
            stage: 'replay',
          });
        }
        if (review.decision === 'accepted') {
          if (admitRows.length !== 1) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'proposal-review-live-receipt-missing-admit',
              stage: 'replay',
            });
          }
          const expectedAdmit = {
            ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
            requestId: input.requestId,
            authority,
            candidateRevision: stored.state.proposal.candidateRevision,
            baseRevision: stored.state.proposal.baseRevision,
            inputDigest: storedInputDigest,
          };
          const admitAdmission = parseVerifiedNotebookAdmission(
            admitRows[0]!.notebook_admission_json,
            expectedAdmit,
            'replay'
          );
          const completionAdmission = parseVerifiedNotebookAdmission(
            completionRows[0]!.notebook_admission_json,
            expectedAdmit,
            'replay'
          );
          if (
            !isDeepStrictEqual(admitAdmission, completionAdmission) ||
            admitRows[0]!.resource !==
              `knowledge-notebook:${stored.state.proposal.candidateRevision}`
          ) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'proposal-review-live-receipt-admission-mismatch',
              stage: 'replay',
            });
          }
        } else if (admitRows.length !== 0) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-live-receipt-unexpected-admit',
            stage: 'replay',
          });
        }
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ProposalReviewInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const decisionResource = `knowledge-proposal:${input.proposalId}`;
        const authority: ExpectedAdmissionAuthority = {
          kind: 'proposal',
          proposalId: input.proposalId,
        };
        const { completionRows, admitRows } = collectScopedWorkspaceAuditRows(tx, {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          commandName: 'knowledge.proposal.decide',
          actor: input.actor,
          authority,
          expectedCompletionResource: decisionResource,
          corruptAdmitResourcePrefix: 'knowledge-notebook:',
        });
        const stored = readProposalRowInTx(tx, input.workspaceId, input.proposalId);
        const priorReview = stored?.state.reviews.find(
          (entry) =>
            (entry.reviewId === input.reviewId || entry.requestId === input.requestId) &&
            isDeepStrictEqual(entry.actor, input.actor)
        );
        if (completionRows.length === 0 && admitRows.length === 0 && !priorReview) {
          if (expiredReceipt !== null) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'expired-proposal-review-without-evidence',
              stage: 'replay',
            });
          }
          if (
            hasPriorPreUpdateWorkerAuditInTx(tx, {
              workspaceId: input.workspaceId,
              requestId: input.requestId,
              commandName: 'knowledge.proposal.decide',
              actor: input.actor,
              delegatedBy: input.audits?.[0]?.delegatedBy,
            })
          ) {
            return 'key-used';
          }
          return 'never-happened';
        }
        if (
          !stored ||
          !priorReview ||
          priorReview.reviewId !== input.reviewId ||
          priorReview.requestId !== input.requestId ||
          completionRows.length !== 1
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'incomplete-prior-proposal-review',
            stage: 'replay',
          });
        }
        const storedSemanticInput = {
          workspaceId: input.workspaceId,
          proposalId: input.proposalId,
          decision: priorReview.decision,
          proposalDigest: priorReview.proposalDigest,
          baseRevision: priorReview.baseRevision,
          candidateRevision: priorReview.candidateRevision,
        };
        const storedInputDigest = semanticInputDigest(storedSemanticInput);
        verifyExpiredOrPrunedReceiptInTx(tx, {
          commitTimestamp: priorReview.decidedAt,
          expiredReceipt,
          expectedResponseId: priorReview.reviewId,
          expectedInputDigest: storedInputDigest,
          checkPrefix: 'proposal-review',
        });
        if (priorReview.decision === 'accepted') {
          if (admitRows.length !== 1) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'incomplete-prior-proposal-admit',
              stage: 'replay',
            });
          }
          const expectedAdmit = {
            ownerScope: { kind: 'workspace' as const, workspaceId: input.workspaceId },
            requestId: input.requestId,
            authority,
            candidateRevision: stored.state.proposal.candidateRevision,
            baseRevision: stored.state.proposal.baseRevision,
            inputDigest: storedInputDigest,
          };
          const admitAdmission = parseVerifiedNotebookAdmission(
            admitRows[0]!.notebook_admission_json,
            expectedAdmit,
            'replay'
          );
          const completionAdmission = parseVerifiedNotebookAdmission(
            completionRows[0]!.notebook_admission_json,
            expectedAdmit,
            'replay'
          );
          if (
            !isDeepStrictEqual(admitAdmission, completionAdmission) ||
            admitRows[0]!.resource !==
              `knowledge-notebook:${stored.state.proposal.candidateRevision}`
          ) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'proposal-review-admission-mismatch',
              stage: 'replay',
            });
          }
        } else if (admitRows.length !== 0) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'unexpected-proposal-admit',
            stage: 'replay',
          });
        }
        return storedInputDigest === semanticInputDigest(input.semanticInput)
          ? { repeats: priorReview.reviewId }
          : 'key-used';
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
      const stampedReview: KnowledgeProposalReviewRecord = {
        ...input.review,
        decidedAt: ctx.now,
      };
      let nextReviews: KnowledgeProposalReviewRecord[];
      try {
        nextReviews = validateProposalReviews(stored.state.proposal, [
          ...stored.state.reviews,
          stampedReview,
        ]);
      } catch (error: unknown) {
        throw new StorageOperationRefusalError(
          'conflict',
          { owner: 'Knowledge', check: 'proposal-review-validate', stage: 'apply' },
          { cause: error }
        );
      }
      const appended = nextReviews.at(-1)!;
      if (stampedReview.decision === 'accepted') {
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
        appendAuditEvent(ctx.tx, {
          ...audit,
          createdAt: ctx.now,
          occurredAt: ctx.now,
        });
      }
      return { ok: true };
    },
  },
});

const ProposalIdPattern = /^kp_[a-f0-9]{64}$/;
const DigestPattern = /^sha256:[a-f0-9]{64}$/;

interface RawUserHeadRow {
  readonly user_id: string;
  readonly knowledge_base_id: string;
  readonly notebook_commit: string;
  readonly schema_version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawUserProposalRow {
  readonly user_id: string;
  readonly proposal_id: string;
  readonly proposal_digest: string;
  readonly base_revision: string;
  readonly candidate_revision: string;
  readonly content_digest: string;
  readonly record_json: string;
  readonly reviews_json: string;
  readonly schema_version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawUserAuditRow {
  readonly action: string;
  readonly resource: string | null;
  readonly request_id: string | null;
  readonly actor_json: string | null;
  readonly summary: string;
  readonly created_at: string;
  readonly occurred_at: string;
  readonly notebook_admission_json: string | null;
}

const UserMemoryEvidenceReadPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  priorAdmissionRequestId: RequestIdSchema.optional(),
  proposalId: z.string().regex(ProposalIdPattern).optional(),
});

const UserMemoryHeadInitPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  knowledgeBaseId: KnowledgeBaseIdSchema,
  requestId: RequestIdSchema,
  notebookCommit: KnowledgeNotebookRevisionSchema,
  instructionReference: z.string().min(1),
  inputDigest: z.string().regex(DigestPattern),
});

const UserMemoryProposalReadPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  proposalId: z.string().regex(ProposalIdPattern),
});

const UserMemoryProposalListPayloadSchema = z.strictObject({
  userId: UserIdSchema,
});

const UserMemoryProposalDraftPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  proposalId: z.string().regex(ProposalIdPattern),
  semanticInput: z.record(z.string(), z.unknown()),
});

const UserMemoryProposalDecidePayloadSchema = z.strictObject({
  userId: UserIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  proposalId: z.string().regex(ProposalIdPattern),
  decision: z.enum(['accepted', 'rejected', 'deferred']),
  proposalDigest: z.string().regex(DigestPattern),
  baseRevision: KnowledgeNotebookRevisionSchema,
  candidateRevision: KnowledgeNotebookRevisionSchema,
});

const UserMemoryDirectCommitPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  responseId: z.string().min(1).optional(),
  committedRevision: KnowledgeNotebookRevisionSchema.optional(),
  knowledgeBaseId: KnowledgeBaseIdSchema.optional(),
  expectedBaseRevision: KnowledgeNotebookRevisionSchema.nullable().optional(),
  sourceReferences: z.array(z.string().min(1)).optional(),
  summary: z.string().min(1).optional(),
  semanticInput: z.record(z.string(), z.unknown()),
});

interface UserMemoryEvidenceReadInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly priorAdmissionRequestId?: string | undefined;
  readonly proposalId?: string | undefined;
}

/** Off-Main User Memory evidence read snapshot from `user.sqlite`. */
export interface UserMemoryEvidenceReadOutput {
  readonly initialized: boolean;
  readonly head: ControlUserMemoryHead | null;
  readonly headRevision: string | null;
  readonly acceptedProposalRevisions: readonly string[];
  readonly captures: readonly (string | null)[];
  readonly priorSourceAdmission: string | null;
  readonly proposalState: ControlUserMemoryProposalState | null;
}

interface UserMemoryHeadInitInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly knowledgeBaseId: string;
  readonly requestId: string;
  readonly notebookCommit: string;
  readonly instructionReference: string;
  readonly inputDigest: string;
}

export interface UserMemoryHeadInitOutput {
  readonly head: ControlUserMemoryHead;
  readonly initialized: boolean;
}

interface UserMemoryProposalReadInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly proposalId: string;
}

export interface UserMemoryProposalReadOutput {
  readonly head: ControlUserMemoryHead | null;
  readonly proposalState: ControlUserMemoryProposalState | null;
}

interface UserMemoryProposalListInput {
  readonly userId: string;
  readonly caller: StorageCaller;
}

export interface UserMemoryProposalListOutput {
  readonly head: ControlUserMemoryHead | null;
  readonly proposals: readonly ControlUserMemoryProposalState[];
}

interface UserMemoryProposalDraftInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly proposalId: string;
  readonly proposal?: ControlUserMemoryProposal | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
}

export interface UserMemoryProposalDraftOutput {
  readonly proposalState: ControlUserMemoryProposalState;
  readonly head: ControlUserMemoryHead;
}

interface UserMemoryProposalDecideInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly proposalId: string;
  readonly decision: 'accepted' | 'rejected' | 'deferred';
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
}

export interface UserMemoryProposalDecideOutput {
  readonly responseId: string;
  readonly proposal: ControlUserMemoryProposal;
  readonly review: UserMemoryProposalReviewRecord;
  readonly reviews: readonly UserMemoryProposalReviewRecord[];
  readonly head: ControlUserMemoryHead | null;
  readonly admittedProducer?: ActorRef | undefined;
  readonly sourceReferences: readonly string[];
}

interface UserMemoryDirectCommitInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly responseId?: string | undefined;
  readonly committedRevision?: string | undefined;
  readonly knowledgeBaseId?: string | undefined;
  readonly expectedBaseRevision?: string | null | undefined;
  readonly sourceReferences?: readonly string[] | undefined;
  readonly summary?: string | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
}

interface UserMemoryDirectCommitOutput {
  readonly responseId: string;
  readonly headRevision: string;
  readonly committedRevision: string;
  readonly baseRevision: string | null;
  readonly sourceReferences: readonly string[];
  readonly admittedProducer: ActorRef;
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

function userProposalDecisionSemanticInput(input: {
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly decision: 'accepted' | 'rejected' | 'deferred';
}): Readonly<Record<string, unknown>> {
  return {
    proposalId: input.proposalId,
    proposalDigest: input.proposalDigest,
    baseRevision: input.baseRevision,
    candidateRevision: input.candidateRevision,
    decision: input.decision,
  };
}

function userProposalDraftSemanticInput(proposal: {
  readonly userId: string;
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly baseRevision: string;
  readonly candidateRevision: string;
  readonly contentDigest: string;
  readonly producer: ActorRef;
  readonly sourceReferences: readonly string[];
  readonly rationale: string;
}): Readonly<Record<string, unknown>> {
  return {
    userId: proposal.userId,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    baseRevision: proposal.baseRevision,
    candidateRevision: proposal.candidateRevision,
    contentDigest: proposal.contentDigest,
    producer: proposal.producer,
    sourceReferences: proposal.sourceReferences,
    rationale: proposal.rationale,
  };
}

function decodeRawUserProposalRow(
  userId: string,
  row: RawUserProposalRow,
  stage: 'read' | 'apply' | 'replay' | 'project'
): {
  readonly row: RawUserProposalRow;
  readonly proposal: ControlUserMemoryProposal;
  readonly reviews: readonly UserMemoryProposalReviewRecord[];
  readonly rawReviews: readonly unknown[];
} {
  try {
    if (row.user_id !== userId || row.schema_version !== 1) {
      throw new TypeError('User Memory Proposal ownership or schema_version mismatch.');
    }
    const proposal = readRetainedV1(JSON.parse(row.record_json), decodeControlUserMemoryProposal);
    if (
      proposal.userId !== userId ||
      proposal.proposalId !== row.proposal_id ||
      proposal.proposalDigest !== row.proposal_digest ||
      proposal.baseRevision !== row.base_revision ||
      proposal.candidateRevision !== row.candidate_revision ||
      proposal.contentDigest !== row.content_digest ||
      !Number.isFinite(Date.parse(row.created_at)) ||
      !Number.isFinite(Date.parse(row.updated_at))
    ) {
      throw new TypeError('User Memory Proposal columns disagree with immutable record_json.');
    }
    const rawReviews: unknown = JSON.parse(row.reviews_json);
    if (!Array.isArray(rawReviews)) {
      throw new TypeError('User Memory Review history is not an array.');
    }
    const reviews = validateUserMemoryProposalReviews(
      proposal,
      rawReviews.map((entry) =>
        readRetainedV1(entry, (value) => {
          z.array(z.never()).parse((value as { requiredFeatures?: unknown }).requiredFeatures);
          return value;
        })
      )
    );
    return { row, proposal, reviews, rawReviews };
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Knowledge', check: 'user-proposal-decode', stage },
      { cause: error }
    );
  }
}

/**
 * Single authoritative published User Memory head reader (`user_memory_heads`, `A-STO-7`).
 * Verifies the head row against its paired `knowledge.notebook.admit` Audit (and Proposal row
 * when admitted by a Proposal), refusing missing or damaged evidence with `recovery_required`.
 */
function readUserMemoryHeadInTx(
  tx: StorageReadTx,
  userId: string,
  stage: 'read' | 'apply' | 'replay' | 'project'
): ControlUserMemoryHead | null {
  const rows = tx.all<RawUserHeadRow>(
    `SELECT user_id, knowledge_base_id, notebook_commit, schema_version, created_at, updated_at
     FROM user_memory_heads`
  );
  if (rows.length === 0) {
    const priorAudit = tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok
       FROM audit_events
       WHERE workspace_id IS NULL
         AND outcome = 'succeeded'
         AND action IN ('knowledge.notebook.admit', 'knowledge.notebook.initialize')
       LIMIT 1`
    );
    if (priorAudit) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-head-missing-with-audit',
        stage,
      });
    }
    return null;
  }
  if (rows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-ambiguous',
      stage,
    });
  }
  const row = rows[0]!;
  if (
    row.user_id !== userId ||
    row.schema_version !== 1 ||
    !KnowledgeBaseIdSchema.safeParse(row.knowledge_base_id).success ||
    !row.notebook_commit ||
    !Number.isFinite(Date.parse(row.created_at)) ||
    !Number.isFinite(Date.parse(row.updated_at))
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-corrupt',
      stage,
    });
  }
  const corruptAdmit = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND outcome = 'succeeded'
       AND (notebook_admission_json IS NULL OR NOT json_valid(notebook_admission_json))
     LIMIT 1`
  );
  if (corruptAdmit) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-corrupt-admit-audit',
      stage,
    });
  }
  const admitRows = tx.all<RawUserAuditRow>(
    `SELECT action, resource, request_id, actor_json, summary, created_at, occurred_at, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND outcome = 'succeeded'
       AND json_extract(notebook_admission_json, '$.candidateRevision') = ?`,
    row.notebook_commit
  );
  if (admitRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-missing-admit-audit',
      stage,
    });
  }
  const admitRow = admitRows[0]!;
  const admission = parseVerifiedNotebookAdmission(
    admitRow.notebook_admission_json,
    {
      ownerScope: { kind: 'user', userId },
      candidateRevision: row.notebook_commit,
    },
    stage
  );
  if (
    admitRow.created_at !== admitRow.occurred_at ||
    admitRow.created_at !== row.updated_at ||
    !admitRow.request_id ||
    admitRow.request_id !== admission.requestId
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-admit-time-mismatch',
      stage,
    });
  }
  const acceptedProposalIds = new Set<string>();
  if (admission.authority.kind === 'proposal') {
    acceptedProposalIds.add(admission.authority.proposalId);
  }
  const proposalRows = tx.all<{
    readonly user_id: string;
    readonly proposal_id: string;
    readonly reviews_json: string;
  }>(
    `SELECT user_id, proposal_id, reviews_json
     FROM user_memory_proposals`
  );
  for (const proposalRow of proposalRows) {
    if (proposalRow.user_id !== userId) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-head-foreign-proposal',
        stage,
      });
    }
    let parsedReviews: unknown;
    try {
      parsedReviews = JSON.parse(proposalRow.reviews_json);
    } catch (error: unknown) {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'Knowledge', check: 'user-head-proposal-reviews-json', stage },
        { cause: error }
      );
    }
    if (!Array.isArray(parsedReviews)) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-head-proposal-reviews-array',
        stage,
      });
    }
    if (
      parsedReviews.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { readonly decision?: unknown }).decision === 'accepted'
      )
    ) {
      acceptedProposalIds.add(proposalRow.proposal_id);
    }
  }
  const proposalAdmitIds = tx.all<{ readonly proposal_id: string | null }>(
    `SELECT DISTINCT json_extract(notebook_admission_json, '$.authority.proposalId') AS proposal_id
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND outcome = 'succeeded'
       AND json_extract(notebook_admission_json, '$.authority.kind') = 'proposal'`
  );
  for (const admitProposal of proposalAdmitIds) {
    if (!admitProposal.proposal_id) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-head-proposal-admit-id-missing',
        stage,
      });
    }
    acceptedProposalIds.add(admitProposal.proposal_id);
  }
  for (const proposalId of acceptedProposalIds) {
    const verifiedProposal = verifyUserProposalEvidenceInTx(tx, userId, proposalId, stage);
    if (!verifiedProposal || !verifiedProposal.acceptedAdmission) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-head-proposal-missing',
        stage,
      });
    }
    if (admission.authority.kind === 'proposal' && proposalId === admission.authority.proposalId) {
      const accepted = verifiedProposal.reviews.find(
        (entry) => entry.decision === 'accepted' && entry.requestId === admitRow.request_id
      );
      if (
        !accepted ||
        verifiedProposal.proposal.candidateRevision !== row.notebook_commit ||
        accepted.decidedAt !== row.updated_at ||
        !isDeepStrictEqual(verifiedProposal.acceptedAdmission, admission)
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-head-proposal-mismatch',
          stage,
        });
      }
    }
  }
  return {
    userId: row.user_id,
    knowledgeBaseId: row.knowledge_base_id,
    notebookCommit: row.notebook_commit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireUserMemoryHeadInTx(
  tx: StorageReadTx,
  userId: string,
  stage: 'read' | 'apply' | 'replay' | 'project'
): ControlUserMemoryHead {
  const head = readUserMemoryHeadInTx(tx, userId, stage);
  if (!head) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-head-missing',
      stage,
    });
  }
  return head;
}

function casUpdateUserMemoryHeadInTx(
  tx: StorageWriteTx,
  input: {
    readonly userId: string;
    readonly expectedBaseRevision: string;
    readonly nextRevision: string;
    readonly now: string;
  }
): void {
  const current = requireUserMemoryHeadInTx(tx, input.userId, 'apply');
  if (current.notebookCommit !== input.expectedBaseRevision) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Knowledge',
      check: 'user-head-cas',
      stage: 'apply',
    });
  }
  const updated = tx.run(
    `UPDATE user_memory_heads
     SET notebook_commit = ?, updated_at = ?
     WHERE user_id = ? AND knowledge_base_id = ? AND notebook_commit = ?`,
    input.nextRevision,
    input.now,
    current.userId,
    current.knowledgeBaseId,
    current.notebookCommit
  );
  if (updated.changes !== 1) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Knowledge',
      check: 'user-head-cas-update',
      stage: 'apply',
    });
  }
}

/**
 * Single authoritative verifier for one User Memory Proposal and all of its SQLite evidence
 * (`user_memory_proposals` + `knowledge.proposal.draft` + `knowledge.proposal.decide` +
 * `knowledge.notebook.admit`), shared across every read, replay, list, and commit path.
 */
function verifyUserProposalEvidenceInTx(
  tx: StorageReadTx,
  userId: string,
  proposalId: string,
  stage: 'read' | 'apply' | 'replay' | 'project'
): {
  readonly row: RawUserProposalRow;
  readonly rawReviews: readonly unknown[];
  readonly proposal: ControlUserMemoryProposal;
  readonly reviews: readonly UserMemoryProposalReviewRecord[];
  readonly draftAudit: RawUserAuditRow;
  readonly acceptedAdmission: KnowledgeNotebookAdmission | null;
} | null {
  const resource = `knowledge-proposal:${proposalId}`;
  const corruptAdmit = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND outcome = 'succeeded'
       AND (notebook_admission_json IS NULL OR NOT json_valid(notebook_admission_json))
     LIMIT 1`
  );
  if (corruptAdmit) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-corrupt-admit-audit',
      stage,
    });
  }
  const proposalRow = tx.get<RawUserProposalRow>(
    `SELECT user_id, proposal_id, proposal_digest, base_revision, candidate_revision,
            content_digest, record_json, reviews_json, schema_version, created_at, updated_at
     FROM user_memory_proposals
     WHERE proposal_id = ?`,
    proposalId
  );
  const proposalAudits = tx.all<RawUserAuditRow>(
    `SELECT action, resource, request_id, actor_json, summary, created_at, occurred_at, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL
       AND resource = ?
       AND outcome = 'succeeded'
       AND action IN ('knowledge.proposal.draft', 'knowledge.proposal.decide')
     ORDER BY rowid ASC`,
    resource
  );
  const draftRows = proposalAudits.filter((r) => r.action === 'knowledge.proposal.draft');
  const decideRows = proposalAudits.filter((r) => r.action === 'knowledge.proposal.decide');
  const admitRows = tx.all<RawUserAuditRow>(
    `SELECT action, resource, request_id, actor_json, summary, created_at, occurred_at, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND outcome = 'succeeded'
       AND json_extract(notebook_admission_json, '$.authority.kind') = 'proposal'
       AND json_extract(notebook_admission_json, '$.authority.proposalId') = ?
     ORDER BY rowid ASC`,
    proposalId
  );

  if (!proposalRow) {
    if (draftRows.length > 0 || decideRows.length > 0 || admitRows.length > 0) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-row-missing-with-audit',
        stage,
      });
    }
    return null;
  }

  const decoded = decodeRawUserProposalRow(userId, proposalRow, stage);
  const { proposal, reviews } = decoded;
  const userActor: ActorRef = { kind: 'user', id: userId };

  if (draftRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-draft-audit-missing',
      stage,
    });
  }
  const draftAudit = draftRows[0]!;
  const draftActor = parseStoredActorStrict(draftAudit.actor_json, stage);
  if (
    draftAudit.request_id !== proposal.draftRequestId ||
    draftAudit.created_at !== draftAudit.occurred_at ||
    draftAudit.created_at !== proposalRow.created_at ||
    draftAudit.notebook_admission_json !== null ||
    (!isDeepStrictEqual(draftActor, userActor) && !isDeepStrictEqual(draftActor, proposal.producer))
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-draft-audit-mismatch',
      stage,
    });
  }

  if (decideRows.length !== reviews.length) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-decide-audit-count-mismatch',
      stage,
    });
  }

  const acceptedRequestIds = new Set<string>();
  let acceptedAdmission: KnowledgeNotebookAdmission | null = null;
  for (let i = 0; i < reviews.length; i += 1) {
    const review = reviews[i]!;
    const decideRow = decideRows[i]!;
    const storedActor = parseStoredActorStrict(decideRow.actor_json, stage);
    const expectedSummary = `User Memory Proposal ${review.decision}.`;
    if (
      decideRow.request_id !== review.requestId ||
      decideRow.request_id === proposal.draftRequestId ||
      !isDeepStrictEqual(storedActor, userActor) ||
      decideRow.summary !== expectedSummary ||
      decideRow.created_at !== review.decidedAt ||
      decideRow.occurred_at !== review.decidedAt
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-decide-audit-mismatch',
        stage,
      });
    }
    const matchingAdmits = admitRows.filter((row) => row.request_id === review.requestId);
    if (review.decision === 'accepted') {
      if (matchingAdmits.length !== 1 || !decideRow.notebook_admission_json) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-accepted-missing-admit',
          stage,
        });
      }
      const admitRow = matchingAdmits[0]!;
      const admitActor = parseStoredActorStrict(admitRow.actor_json, stage);
      if (
        !isDeepStrictEqual(admitActor, userActor) ||
        admitRow.resource !== `knowledge-notebook:${proposal.candidateRevision}` ||
        admitRow.created_at !== review.decidedAt ||
        admitRow.occurred_at !== review.decidedAt
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-admit-metadata-mismatch',
          stage,
        });
      }
      const expectedInputDigest = semanticInputDigest(userProposalDecisionSemanticInput(review));
      const expected = {
        ownerScope: { kind: 'user' as const, userId },
        requestId: review.requestId,
        inputDigest: expectedInputDigest,
        baseRevision: proposal.baseRevision,
        candidateRevision: proposal.candidateRevision,
        producer: proposal.producer,
        authority: { kind: 'proposal' as const, proposalId },
      };
      const admitAdmission = parseVerifiedNotebookAdmission(
        admitRow.notebook_admission_json,
        expected,
        stage
      );
      const decideAdmission = parseVerifiedNotebookAdmission(
        decideRow.notebook_admission_json,
        expected,
        stage
      );
      if (
        !isDeepStrictEqual(admitAdmission, decideAdmission) ||
        !isDeepStrictEqual(admitAdmission.sourceReferences, proposal.sourceReferences)
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-accepted-admit-mismatch',
          stage,
        });
      }
      acceptedRequestIds.add(review.requestId);
      acceptedAdmission = admitAdmission;
    } else if (matchingAdmits.length !== 0 || decideRow.notebook_admission_json !== null) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-unexpected-admit',
        stage,
      });
    }
  }

  if (admitRows.length !== acceptedRequestIds.size) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-orphaned-admit',
      stage,
    });
  }

  const expectedUpdatedAt = reviews.at(-1)?.decidedAt ?? proposalRow.created_at;
  if (proposalRow.updated_at !== expectedUpdatedAt) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-proposal-updated-at-mismatch',
      stage,
    });
  }

  return {
    row: proposalRow,
    rawReviews: decoded.rawReviews,
    proposal,
    reviews,
    draftAudit,
    acceptedAdmission,
  };
}

function collectScopedUserDirectAuditRows(
  tx: StorageReadTx,
  input: {
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly authority: ExpectedAdmissionAuthority;
    readonly corruptAdmitResourcePrefix: string;
    readonly stage: 'replay' | 'project';
  }
): {
  readonly completionRows: readonly RawUserAuditRow[];
  readonly admitRows: readonly RawUserAuditRow[];
} {
  const rows = tx.all<RawUserAuditRow>(
    `SELECT action, resource, request_id, actor_json, summary, created_at, occurred_at, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL AND request_id = ? AND outcome = 'succeeded'
       AND action IN (?, 'knowledge.notebook.admit')`,
    input.requestId,
    input.commandName
  );
  const completionRows: RawUserAuditRow[] = [];
  const admitRows: RawUserAuditRow[] = [];
  for (const row of rows) {
    const storedActor = parseStoredActorStrict(row.actor_json, input.stage);
    if (!isDeepStrictEqual(storedActor, input.actor)) continue;
    if (row.action === input.commandName) {
      completionRows.push(row);
    } else if (row.action === 'knowledge.notebook.admit') {
      if (!row.notebook_admission_json) {
        if (row.resource?.startsWith(input.corruptAdmitResourcePrefix)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-missing-notebook-admission',
            stage: input.stage,
          });
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.notebook_admission_json);
      } catch (error: unknown) {
        if (row.resource?.startsWith(input.corruptAdmitResourcePrefix)) {
          throw new StorageOperationRefusalError(
            'recovery_required',
            { owner: 'Knowledge', check: 'user-invalid-notebook-admission', stage: input.stage },
            { cause: error }
          );
        }
        continue;
      }
      const checked = NotebookAdmissionRetainedV1Schema.safeParse(parsed);
      if (!checked.success) {
        if (row.resource?.startsWith(input.corruptAdmitResourcePrefix)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-invalid-notebook-admission',
            stage: input.stage,
          });
        }
        continue;
      }
      if (isDeepStrictEqual(checked.data.authority, input.authority)) {
        admitRows.push(row);
      }
    }
  }
  return { completionRows, admitRows };
}

const MEMORY_MAINTAIN = 'knowledge.notebook.maintain';

/** On what authority a request changes the Memory of a person: their own, or what they gave in advance. */
function memoryEditAuthority(
  commandName: string,
  { requestId, semanticInput }: Pick<UserMemoryDirectCommitInput, 'requestId' | 'semanticInput'>
): ExpectedAdmissionAuthority {
  return commandName === MEMORY_MAINTAIN
    ? { kind: 'delegated', ...delegatedSetting.parse(semanticInput.setting) }
    : { kind: 'direct', instructionReference: `${commandName}:${requestId}` };
}

function verifyUserDirectAuditPairInTx(
  tx: StorageReadTx,
  input: {
    readonly userId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly responseKind: 'knowledge_notebook_revision' | 'knowledge_source';
    readonly actor: ActorRef;
    readonly authority: ExpectedAdmissionAuthority;
    readonly expectedResponseId?: string | undefined;
    readonly expectedInputDigest?: string | undefined;
    readonly expectedTimestamp?: string | undefined;
    readonly stage: 'replay' | 'project';
  }
): {
  readonly responseId: string;
  readonly admission: KnowledgeNotebookAdmission;
  readonly commitTimestamp: string;
} {
  const { authority } = input;
  const admitPrefix =
    input.responseKind === 'knowledge_source' ? 'knowledge-source:' : 'knowledge-notebook:';
  const { completionRows, admitRows } = collectScopedUserDirectAuditRows(tx, {
    requestId: input.requestId,
    commandName: input.commandName,
    actor: input.actor,
    authority,
    corruptAdmitResourcePrefix: admitPrefix,
    stage: input.stage,
  });
  if (completionRows.length !== 1 || admitRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: `user-incomplete-direct-audit-${input.commandName}`,
      stage: input.stage,
    });
  }
  const completionRow = completionRows[0]!;
  const admitRow = admitRows[0]!;
  if (
    completionRow.created_at !== completionRow.occurred_at ||
    admitRow.created_at !== admitRow.occurred_at ||
    completionRow.created_at !== admitRow.created_at ||
    (input.expectedTimestamp !== undefined && completionRow.created_at !== input.expectedTimestamp)
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-direct-audit-time-mismatch',
      stage: input.stage,
    });
  }
  const expectedBase = {
    ownerScope: { kind: 'user' as const, userId: input.userId },
    requestId: input.requestId,
    authority,
    producer: input.actor,
    ...(input.expectedInputDigest !== undefined ? { inputDigest: input.expectedInputDigest } : {}),
    ...(input.responseKind === 'knowledge_notebook_revision' &&
    input.expectedResponseId !== undefined
      ? { candidateRevision: input.expectedResponseId }
      : {}),
  };
  const admitAdmission = parseVerifiedNotebookAdmission(
    admitRow.notebook_admission_json,
    expectedBase,
    input.stage
  );
  const completionAdmission = parseVerifiedNotebookAdmission(
    completionRow.notebook_admission_json,
    expectedBase,
    input.stage
  );
  if (!isDeepStrictEqual(admitAdmission, completionAdmission)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-notebook-admission-disagreement',
      stage: input.stage,
    });
  }
  const responseId =
    input.responseKind === 'knowledge_notebook_revision'
      ? admitAdmission.candidateRevision
      : admitRow.resource?.startsWith('knowledge-source:')
        ? admitRow.resource.slice('knowledge-source:'.length)
        : '';
  const expectedAdmitResource =
    input.responseKind === 'knowledge_source'
      ? `knowledge-source:${responseId}`
      : `knowledge-notebook:${admitAdmission.candidateRevision}`;
  const expectedCompletionResource =
    input.responseKind === 'knowledge_source'
      ? `knowledge-source:${responseId}`
      : `knowledge-notebook:user:${input.userId}`;
  if (
    !responseId ||
    admitRow.resource !== expectedAdmitResource ||
    completionRow.resource !== expectedCompletionResource ||
    (input.expectedResponseId !== undefined && responseId !== input.expectedResponseId)
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-direct-audit-resource-mismatch',
      stage: input.stage,
    });
  }
  return {
    responseId,
    admission: admitAdmission,
    commitTimestamp: completionRow.created_at,
  };
}

function checkPriorUserDirectAuditOnReceiptMiss(
  tx: StorageReadTx,
  input: UserMemoryDirectCommitInput,
  commandName: string,
  responseKind: 'knowledge_notebook_revision' | 'knowledge_source',
  expiredReceipt: StoredIdempotencyReceipt | null
): EarlierRequest {
  const authority = memoryEditAuthority(commandName, input);
  const admitPrefix =
    responseKind === 'knowledge_source' ? 'knowledge-source:' : 'knowledge-notebook:';
  const { completionRows, admitRows } = collectScopedUserDirectAuditRows(tx, {
    requestId: input.requestId,
    commandName,
    actor: input.actor,
    authority,
    corruptAdmitResourcePrefix: admitPrefix,
    stage: 'replay',
  });
  if (completionRows.length === 0 && admitRows.length === 0) {
    if (expiredReceipt !== null) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-expired-receipt-without-audit',
        stage: 'replay',
      });
    }
    return 'never-happened';
  }
  const verified = verifyUserDirectAuditPairInTx(tx, {
    userId: input.userId,
    requestId: input.requestId,
    commandName,
    responseKind,
    actor: input.actor,
    authority,
    stage: 'replay',
  });
  requireUserMemoryHeadInTx(tx, input.userId, 'replay');
  verifyExpiredOrPrunedReceiptInTx(tx, {
    commitTimestamp: verified.commitTimestamp,
    expiredReceipt,
    expectedResponseId: verified.responseId,
    expectedInputDigest: verified.admission.inputDigest,
    requireTimestampMatchOnExpired: true,
    checkPrefix: `user-direct-${commandName}`,
  });
  return verified.admission.inputDigest === semanticInputDigest(input.semanticInput)
    ? { repeats: verified.responseId }
    : 'key-used';
}

function defineUserMemoryDirectCommitOp(
  op: string,
  commandName: string,
  responseKind: 'knowledge_notebook_revision' | 'knowledge_source'
) {
  return {
    kind: 'write' as const,
    op,
    families: ['user'] as const,
    validateInput: (payload: unknown): UserMemoryDirectCommitInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryDirectCommitPayloadSchema.safeParse({
        userId: record?.userId,
        requestId: record?.requestId,
        actor: record?.actor,
        responseId: record?.responseId,
        committedRevision: record?.committedRevision,
        knowledgeBaseId: record?.knowledgeBaseId,
        expectedBaseRevision: record?.expectedBaseRevision,
        sourceReferences: record?.sourceReferences,
        summary: record?.summary,
        semanticInput: record?.semanticInput,
      });
      if (!parsed.success) invalidRequest(`${commandName}-user-payload`);
      const { actor, semanticInput, userId } = parsed.data;
      // A person edits their own Memory. Only the Knowledge Manager edits it for them, as they allowed.
      const isAllowed =
        commandName === MEMORY_MAINTAIN
          ? actor.kind === 'agent' &&
            actor.responsibleUserId === userId &&
            delegatedSetting.safeParse(semanticInput.setting).success
          : actor.kind === 'user' && actor.id === userId;
      if (!isAllowed) invalidRequest(`${commandName}-user-actor-self`);
      assertActorIsCaller(parsed.data.actor, caller);
      const committedRevision =
        parsed.data.committedRevision ??
        (responseKind === 'knowledge_notebook_revision' ? parsed.data.responseId : undefined);
      const responseId =
        parsed.data.responseId ??
        (responseKind === 'knowledge_notebook_revision' ? committedRevision : undefined);
      return { ...parsed.data, responseId, committedRevision, caller };
    },
    bindSubject: (input: UserMemoryDirectCommitInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryDirectCommitInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryDirectCommitOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: UserMemoryDirectCommitInput) =>
        input.responseId ?? null,
      key: (result: UserMemoryDirectCommitOutput) => result.responseId,
      project: (
        tx: StorageReadTx,
        input: UserMemoryDirectCommitInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): UserMemoryDirectCommitOutput => {
        const responseId = source.receipt ? source.receipt.responseId : input.responseId;
        if (!responseId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-missing-response-id',
            stage: 'project',
          });
        }
        const verified = verifyUserDirectAuditPairInTx(tx, {
          userId: input.userId,
          requestId: input.requestId,
          commandName,
          responseKind,
          actor: input.actor,
          authority: memoryEditAuthority(commandName, input),
          expectedResponseId: responseId,
          expectedInputDigest: semanticInputDigest(input.semanticInput),
          stage: 'project',
        });
        const head = requireUserMemoryHeadInTx(tx, input.userId, 'project');
        return {
          responseId: verified.responseId,
          headRevision: head.notebookCommit,
          committedRevision: verified.admission.candidateRevision,
          baseRevision: verified.admission.baseRevision,
          sourceReferences: verified.admission.sourceReferences,
          admittedProducer: verified.admission.producer,
        };
      },
    },
    receipt: {
      mode: 'required' as const,
      commandName,
      allocatedIdField: 'responseId' as const,
      keyFromInput: (input: UserMemoryDirectCommitInput) => ({
        requestId: input.requestId,
        scope: { userId: input.userId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind,
        responseId: input.responseId ?? 'replay-probe',
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: UserMemoryDirectCommitInput,
        existing: StoredIdempotencyReceipt | null
      ) => {
        const decision = authorizeUserMemoryCaller(ctx, input);
        if (!decision.allowed || existing === null) return decision;
        verifyUserDirectAuditPairInTx(ctx.tx, {
          userId: input.userId,
          requestId: input.requestId,
          commandName,
          responseKind,
          actor: input.actor,
          authority: memoryEditAuthority(commandName, input),
          expectedResponseId: existing.responseId,
          expectedInputDigest: `sha256:${existing.inputHash}`,
          expectedTimestamp: existing.createdAt,
          stage: 'replay',
        });
        requireUserMemoryHeadInTx(ctx.tx, input.userId, 'replay');
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: UserMemoryDirectCommitInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest =>
        checkPriorUserDirectAuditOnReceiptMiss(
          tx,
          input,
          commandName,
          responseKind,
          expiredReceipt
        ),
    },
    handler: (
      ctx: StorageWriteContext,
      input: UserMemoryDirectCommitInput
    ): { readonly ok: true } => {
      if (
        !input.responseId ||
        !input.committedRevision ||
        input.expectedBaseRevision === undefined
      ) {
        invalidRequest(`${commandName}-user-commit-required`, 'apply');
      }
      const nowDate = new Date(ctx.now);
      const ownerScope = { kind: 'user' as const, userId: input.userId };
      const inputDigest = semanticInputDigest(input.semanticInput);
      const authority = memoryEditAuthority(commandName, input);
      const admission: KnowledgeNotebookAdmission = {
        ownerScope,
        requestId: input.requestId,
        inputDigest,
        baseRevision: input.expectedBaseRevision,
        candidateRevision: input.committedRevision,
        producer: input.actor,
        authority,
        sourceReferences: [...(input.sourceReferences ?? [])],
      };

      if (commandName === 'knowledge.notebook.create' && input.expectedBaseRevision === null) {
        if (!input.knowledgeBaseId) {
          invalidRequest('user-create-initial-kb-required', 'apply');
        }
        const existingHead = readUserMemoryHeadInTx(ctx.tx, input.userId, 'apply');
        if (existingHead !== null) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'user-head-already-initialized',
            stage: 'apply',
          });
        }
        ctx.tx.run(
          `INSERT INTO user_memory_heads
             (user_id, knowledge_base_id, notebook_commit, schema_version, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
          input.userId,
          input.knowledgeBaseId,
          input.committedRevision,
          ctx.now,
          ctx.now
        );
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: null,
            requestId: input.requestId,
            actor: input.actor,
            category: 'knowledge',
            action: 'knowledge.notebook.admit',
            resource: `knowledge-notebook:${input.committedRevision}`,
            outcome: 'succeeded',
            notebookAdmission: admission,
            summary: 'User Memory Notebook initial page admitted.',
            now: nowDate,
          })
        );
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: null,
            requestId: input.requestId,
            actor: input.actor,
            category: 'knowledge',
            action: 'knowledge.notebook.initialize',
            resource: `knowledge-notebook:user:${input.userId}`,
            outcome: 'succeeded',
            notebookAdmission: admission,
            summary: 'User Memory Notebook initialized on first save.',
            now: nowDate,
          })
        );
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: null,
            requestId: input.requestId,
            actor: input.actor,
            category: 'knowledge',
            action: 'knowledge.notebook.create',
            resource: `knowledge-notebook:user:${input.userId}`,
            outcome: 'succeeded',
            notebookAdmission: admission,
            summary: input.summary ?? 'User Memory page created.',
            now: nowDate,
          })
        );
        return { ok: true };
      }

      if (input.expectedBaseRevision === null) {
        invalidRequest(`${commandName}-base-required`, 'apply');
      }
      casUpdateUserMemoryHeadInTx(ctx.tx, {
        userId: input.userId,
        expectedBaseRevision: input.expectedBaseRevision,
        nextRevision: input.committedRevision,
        now: ctx.now,
      });
      const admitResource =
        responseKind === 'knowledge_source'
          ? `knowledge-source:${input.responseId}`
          : `knowledge-notebook:${input.committedRevision}`;
      const completionResource =
        responseKind === 'knowledge_source'
          ? `knowledge-source:${input.responseId}`
          : `knowledge-notebook:user:${input.userId}`;
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor: input.actor,
          category: 'knowledge',
          action: 'knowledge.notebook.admit',
          resource: admitResource,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary:
            responseKind === 'knowledge_source'
              ? 'User Memory Source admitted for publication.'
              : 'User Memory publication evidence retained.',
          now: nowDate,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor: input.actor,
          category: 'knowledge',
          action: commandName,
          resource: completionResource,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary:
            input.summary ??
            (responseKind === 'knowledge_source'
              ? 'User Memory Source registered.'
              : `${commandName} committed.`),
          now: nowDate,
        })
      );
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
        proposalId: record?.proposalId,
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
      const head = readUserMemoryHeadInTx(ctx.tx, input.userId, 'read');
      const captureRows = ctx.tx.all<{ readonly resource: string | null }>(
        `SELECT resource FROM audit_events
         WHERE workspace_id IS NULL AND action = 'knowledge.source.register' AND outcome = 'succeeded'`
      );
      const priorSourceRow = input.priorAdmissionRequestId
        ? ctx.tx.get<{ readonly notebook_admission_json: string | null }>(
            `SELECT notebook_admission_json FROM audit_events
             WHERE workspace_id IS NULL AND request_id = ?
               AND action = 'knowledge.notebook.admit'
               AND resource LIKE 'knowledge-source:%'
               AND outcome = 'succeeded'
             LIMIT 1`,
            input.priorAdmissionRequestId
          )
        : undefined;
      const verifiedProposal = input.proposalId
        ? verifyUserProposalEvidenceInTx(ctx.tx, input.userId, input.proposalId, 'read')
        : null;
      const acceptedProposalRevisions = head
        ? ctx.tx
            .all<{ readonly candidate_revision: string }>(
              `SELECT DISTINCT json_extract(notebook_admission_json, '$.candidateRevision') AS candidate_revision
               FROM audit_events
               WHERE workspace_id IS NULL
                 AND action = 'knowledge.notebook.admit'
                 AND outcome = 'succeeded'
                 AND json_extract(notebook_admission_json, '$.authority.kind') = 'proposal'`
            )
            .map((entry) => entry.candidate_revision)
        : [];
      return {
        initialized: head !== null,
        head,
        headRevision: head?.notebookCommit ?? null,
        acceptedProposalRevisions,
        captures: captureRows.map((row) => row.resource),
        priorSourceAdmission: priorSourceRow?.notebook_admission_json ?? null,
        proposalState: verifiedProposal
          ? { proposal: verifiedProposal.proposal, reviews: verifiedProposal.reviews }
          : null,
      };
    },
  },

  headInit: {
    kind: 'write',
    op: 'knowledge.memory.head-init',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryHeadInitInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryHeadInitPayloadSchema.safeParse({
        userId: record?.userId,
        knowledgeBaseId: record?.knowledgeBaseId,
        requestId: record?.requestId,
        notebookCommit: record?.notebookCommit,
        instructionReference: record?.instructionReference,
        inputDigest: record?.inputDigest,
      });
      if (!parsed.success) invalidRequest('user-head-init-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryHeadInitInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryHeadInitInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryHeadInitOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: UserMemoryHeadInitInput) =>
        input.knowledgeBaseId,
      key: (result: UserMemoryHeadInitOutput) => result.head.knowledgeBaseId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      input: UserMemoryHeadInitInput
    ): UserMemoryHeadInitOutput => {
      const existing = readUserMemoryHeadInTx(ctx.tx, input.userId, 'apply');
      if (existing) {
        if (existing.knowledgeBaseId !== input.knowledgeBaseId) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'user-head-init-kb-mismatch',
            stage: 'apply',
          });
        }
        return { head: existing, initialized: false };
      }
      ctx.tx.run(
        `INSERT INTO user_memory_heads
           (user_id, knowledge_base_id, notebook_commit, schema_version, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        input.userId,
        input.knowledgeBaseId,
        input.notebookCommit,
        ctx.now,
        ctx.now
      );
      const actor: ActorRef = { kind: 'user', id: input.userId };
      const admission: KnowledgeNotebookAdmission = {
        ownerScope: { kind: 'user', userId: input.userId },
        requestId: input.requestId,
        inputDigest: input.inputDigest,
        baseRevision: null,
        candidateRevision: input.notebookCommit,
        producer: actor,
        authority: { kind: 'direct', instructionReference: input.instructionReference },
        sourceReferences: [],
      };
      const nowDate = new Date(ctx.now);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor,
          category: 'knowledge',
          action: 'knowledge.notebook.admit',
          resource: `knowledge-notebook:${input.notebookCommit}`,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary: 'User Memory Notebook initialization admitted.',
          now: nowDate,
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor,
          category: 'knowledge',
          action: 'knowledge.notebook.initialize',
          resource: `knowledge-notebook:user:${input.userId}`,
          outcome: 'succeeded',
          notebookAdmission: admission,
          summary: 'User Memory Notebook initialized.',
          now: nowDate,
        })
      );
      return {
        head: {
          userId: input.userId,
          knowledgeBaseId: input.knowledgeBaseId,
          notebookCommit: input.notebookCommit,
          createdAt: ctx.now,
          updatedAt: ctx.now,
        },
        initialized: true,
      };
    },
  },

  proposalRead: {
    kind: 'read',
    op: 'knowledge.memory.proposal-read',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryProposalReadInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryProposalReadPayloadSchema.safeParse({
        userId: record?.userId,
        proposalId: record?.proposalId,
      });
      if (!parsed.success) invalidRequest('user-proposal-read-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryProposalReadInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryProposalReadInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryProposalReadOutput,
    handler: (
      ctx: StorageReadContext,
      input: UserMemoryProposalReadInput
    ): UserMemoryProposalReadOutput => {
      const head = readUserMemoryHeadInTx(ctx.tx, input.userId, 'read');
      const verified = verifyUserProposalEvidenceInTx(
        ctx.tx,
        input.userId,
        input.proposalId,
        'read'
      );
      return {
        head,
        proposalState: verified ? { proposal: verified.proposal, reviews: verified.reviews } : null,
      };
    },
  },

  proposalList: {
    kind: 'read',
    op: 'knowledge.memory.proposal-list',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryProposalListInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryProposalListPayloadSchema.safeParse({
        userId: record?.userId,
      });
      if (!parsed.success) invalidRequest('user-proposal-list-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryProposalListInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryProposalListInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryProposalListOutput,
    handler: (
      ctx: StorageReadContext,
      input: UserMemoryProposalListInput
    ): UserMemoryProposalListOutput => {
      const head = readUserMemoryHeadInTx(ctx.tx, input.userId, 'read');
      const rows = ctx.tx.all<{ readonly user_id: string; readonly proposal_id: string }>(
        `SELECT user_id, proposal_id
         FROM user_memory_proposals
         ORDER BY created_at ASC, proposal_id ASC`
      );
      const presentIds = new Set<string>();
      const proposals: ControlUserMemoryProposalState[] = [];
      for (const row of rows) {
        if (row.user_id !== input.userId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-list-foreign-owner',
            stage: 'read',
          });
        }
        presentIds.add(row.proposal_id);
        const verified = verifyUserProposalEvidenceInTx(
          ctx.tx,
          input.userId,
          row.proposal_id,
          'read'
        );
        if (!verified) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-list-missing',
            stage: 'read',
          });
        }
        proposals.push({ proposal: verified.proposal, reviews: verified.reviews });
      }
      const auditProposalRows = ctx.tx.all<{ readonly resource: string | null }>(
        `SELECT DISTINCT resource
         FROM audit_events
         WHERE workspace_id IS NULL
           AND outcome = 'succeeded'
           AND action IN ('knowledge.proposal.draft', 'knowledge.proposal.decide')
           AND resource LIKE 'knowledge-proposal:%'`
      );
      for (const auditRow of auditProposalRows) {
        const id = auditRow.resource?.slice('knowledge-proposal:'.length) ?? '';
        if (!presentIds.has(id)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-list-orphaned-audit',
            stage: 'read',
          });
        }
      }
      return { head, proposals };
    },
  },

  proposalDraftCommit: {
    kind: 'write',
    op: 'knowledge.memory.proposal-draft-commit',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryProposalDraftInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryProposalDraftPayloadSchema.safeParse({
        userId: record?.userId,
        requestId: record?.requestId,
        actor: record?.actor,
        proposalId:
          record?.proposalId ??
          (record?.proposal as { readonly proposalId?: unknown } | undefined)?.proposalId,
        semanticInput: record?.semanticInput,
      });
      if (!parsed.success) invalidRequest('user-proposal-draft-payload');
      if (parsed.data.actor.kind !== 'user' || parsed.data.actor.id !== parsed.data.userId) {
        invalidRequest('user-proposal-draft-actor-self');
      }
      assertActorIsCaller(parsed.data.actor, caller);
      let proposal: ControlUserMemoryProposal | undefined;
      if (record?.proposal !== undefined) {
        try {
          proposal = decodeControlUserMemoryProposal({
            ...(record.proposal as Record<string, unknown>),
            requiredFeatures: [],
          });
        } catch {
          invalidRequest('user-proposal-draft-record');
        }
        if (
          proposal.userId !== parsed.data.userId ||
          proposal.proposalId !== parsed.data.proposalId ||
          proposal.draftRequestId !== parsed.data.requestId
        ) {
          invalidRequest('user-proposal-draft-owner');
        }
      }
      return { ...parsed.data, caller, proposal };
    },
    bindSubject: (input: UserMemoryProposalDraftInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryProposalDraftInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryProposalDraftOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: UserMemoryProposalDraftInput) =>
        input.proposalId,
      key: (result: UserMemoryProposalDraftOutput) => result.proposalState.proposal.proposalId,
      project: (
        tx: StorageReadTx,
        input: UserMemoryProposalDraftInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): UserMemoryProposalDraftOutput => {
        const proposalId = source.receipt ? source.receipt.responseId : input.proposalId;
        const verified = verifyUserProposalEvidenceInTx(tx, input.userId, proposalId, 'project');
        if (!verified || verified.proposal.draftRequestId !== input.requestId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-draft-project-missing',
            stage: 'project',
          });
        }
        if (
          semanticInputDigest(userProposalDraftSemanticInput(verified.proposal)) !==
          semanticInputDigest(input.semanticInput)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-draft-project-mismatch',
            stage: 'project',
          });
        }
        return {
          proposalState: { proposal: verified.proposal, reviews: verified.reviews },
          head: requireUserMemoryHeadInTx(tx, input.userId, 'project'),
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.proposal.draft',
      keyFromInput: (input: UserMemoryProposalDraftInput) => ({
        requestId: input.requestId,
        scope: { userId: input.userId, actorId: input.actor.id },
        semanticInput: input.semanticInput,
        responseKind: 'knowledge_proposal',
        responseId: input.proposalId,
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: UserMemoryProposalDraftInput,
        existing: StoredIdempotencyReceipt | null
      ) => {
        const decision = authorizeUserMemoryCaller(ctx, input);
        if (!decision.allowed || existing === null) return decision;
        const verified = verifyUserProposalEvidenceInTx(
          ctx.tx,
          input.userId,
          existing.responseId,
          'replay'
        );
        if (
          !verified ||
          verified.proposal.draftRequestId !== input.requestId ||
          verified.draftAudit.created_at !== existing.createdAt ||
          semanticInputDigest(userProposalDraftSemanticInput(verified.proposal)) !==
            `sha256:${existing.inputHash}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-draft-live-receipt-mismatch',
            stage: 'replay',
          });
        }
        requireUserMemoryHeadInTx(ctx.tx, input.userId, 'replay');
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: UserMemoryProposalDraftInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const verified = verifyUserProposalEvidenceInTx(
          tx,
          input.userId,
          input.proposalId,
          'replay'
        );
        if (!verified) {
          if (expiredReceipt !== null) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'user-proposal-draft-expired-without-row',
              stage: 'replay',
            });
          }
          return 'never-happened';
        }
        if (verified.proposal.draftRequestId !== input.requestId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-draft-request-mismatch',
            stage: 'replay',
          });
        }
        const storedDigest = semanticInputDigest(userProposalDraftSemanticInput(verified.proposal));
        requireUserMemoryHeadInTx(tx, input.userId, 'replay');
        verifyExpiredOrPrunedReceiptInTx(tx, {
          commitTimestamp: verified.draftAudit.created_at,
          expiredReceipt,
          expectedResponseId: verified.proposal.proposalId,
          expectedInputDigest: storedDigest,
          requireTimestampMatchOnExpired: true,
          checkPrefix: 'user-proposal-draft',
        });
        return storedDigest === semanticInputDigest(input.semanticInput)
          ? { repeats: verified.proposal.proposalId }
          : 'key-used';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      input: UserMemoryProposalDraftInput
    ): { readonly ok: true } => {
      if (!input.proposal) {
        invalidRequest('user-proposal-draft-commit-required', 'apply');
      }
      const currentHead = requireUserMemoryHeadInTx(ctx.tx, input.userId, 'apply');
      if (currentHead.notebookCommit !== input.proposal.baseRevision) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-draft-base-stale',
          stage: 'apply',
        });
      }
      const existing = verifyUserProposalEvidenceInTx(
        ctx.tx,
        input.userId,
        input.proposal.proposalId,
        'apply'
      );
      if (existing) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-already-exists',
          stage: 'apply',
        });
      }
      ctx.tx.run(
        `INSERT INTO user_memory_proposals
           (user_id, proposal_id, proposal_digest, base_revision, candidate_revision,
            content_digest, record_json, reviews_json, schema_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?)`,
        input.proposal.userId,
        input.proposal.proposalId,
        input.proposal.proposalDigest,
        input.proposal.baseRevision,
        input.proposal.candidateRevision,
        input.proposal.contentDigest,
        encodeControlUserMemoryProposalV1(input.proposal),
        ctx.now,
        ctx.now
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor: input.proposal.producer,
          category: 'knowledge',
          action: 'knowledge.proposal.draft',
          resource: `knowledge-proposal:${input.proposal.proposalId}`,
          outcome: 'succeeded',
          summary: 'User Memory Proposal drafted.',
          now: new Date(ctx.now),
        })
      );
      return { ok: true };
    },
  },

  proposalDecideCommit: {
    kind: 'write',
    op: 'knowledge.memory.proposal-decide-commit',
    families: ['user'],
    validateInput: (payload: unknown): UserMemoryProposalDecideInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = UserMemoryProposalDecidePayloadSchema.safeParse({
        userId: record?.userId,
        requestId: record?.requestId,
        actor: record?.actor,
        proposalId: record?.proposalId,
        decision: record?.decision,
        proposalDigest: record?.proposalDigest,
        baseRevision: record?.baseRevision,
        candidateRevision: record?.candidateRevision,
      });
      if (!parsed.success) invalidRequest('user-proposal-decide-payload');
      if (parsed.data.actor.kind !== 'user' || parsed.data.actor.id !== parsed.data.userId) {
        invalidRequest('user-proposal-decide-human-only');
      }
      assertActorIsCaller(parsed.data.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: (input: UserMemoryProposalDecideInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: UserMemoryProposalDecideInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as UserMemoryProposalDecideOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: UserMemoryProposalDecideInput) =>
        deriveUserMemoryReviewId(input.userId, input.proposalId, input.requestId),
      key: (result: UserMemoryProposalDecideOutput) => result.responseId,
      project: (
        tx: StorageReadTx,
        input: UserMemoryProposalDecideInput,
        source: { readonly receipt: StoredIdempotencyReceipt | null }
      ): UserMemoryProposalDecideOutput => {
        const expectedReviewId =
          source.receipt?.responseId ??
          deriveUserMemoryReviewId(input.userId, input.proposalId, input.requestId);
        const verified = verifyUserProposalEvidenceInTx(
          tx,
          input.userId,
          input.proposalId,
          'project'
        );
        if (!verified) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-project-missing',
            stage: 'project',
          });
        }
        const review = verified.reviews.find((entry) => entry.reviewId === expectedReviewId);
        if (!review || review.requestId !== input.requestId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-project-review-missing',
            stage: 'project',
          });
        }
        const expectedDigest = semanticInputDigest(userProposalDecisionSemanticInput(input));
        if (semanticInputDigest(userProposalDecisionSemanticInput(review)) !== expectedDigest) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-project-input-mismatch',
            stage: 'project',
          });
        }
        const head =
          review.decision === 'accepted'
            ? requireUserMemoryHeadInTx(tx, input.userId, 'project')
            : readUserMemoryHeadInTx(tx, input.userId, 'project');
        return {
          responseId: review.reviewId,
          proposal: verified.proposal,
          review,
          reviews: verified.reviews,
          head,
          admittedProducer: review.decision === 'accepted' ? verified.proposal.producer : undefined,
          sourceReferences:
            review.decision === 'accepted' ? [...verified.proposal.sourceReferences] : [],
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.proposal.decide',
      keyFromInput: (input: UserMemoryProposalDecideInput) => ({
        requestId: input.requestId,
        scope: {
          userId: input.userId,
          proposalId: input.proposalId,
          actorId: input.actor.id,
        },
        semanticInput: userProposalDecisionSemanticInput(input),
        responseKind: 'knowledge_proposal_review',
        responseId: deriveUserMemoryReviewId(input.userId, input.proposalId, input.requestId),
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: UserMemoryProposalDecideInput,
        existing: StoredIdempotencyReceipt | null
      ) => {
        // Check current caller authority FIRST, then verify original committed evidence BEFORE
        // the runner compares inputHash (A-PRT-106 / CR-MEMORY-DECISION-1222).
        const decision = authorizeUserMemoryCaller(ctx, input);
        if (!decision.allowed || existing === null) return decision;
        const verified = verifyUserProposalEvidenceInTx(
          ctx.tx,
          input.userId,
          input.proposalId,
          'replay'
        );
        const review = verified?.reviews.find(
          (entry) => entry.reviewId === existing.responseId && entry.requestId === input.requestId
        );
        if (!verified || !review) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-live-receipt-missing-evidence',
            stage: 'replay',
          });
        }
        const storedDigest = semanticInputDigest(userProposalDecisionSemanticInput(review));
        if (
          review.decidedAt !== existing.createdAt ||
          storedDigest !== `sha256:${existing.inputHash}`
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-live-receipt-mismatch',
            stage: 'replay',
          });
        }
        if (review.decision === 'accepted') {
          requireUserMemoryHeadInTx(ctx.tx, input.userId, 'replay');
        }
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: UserMemoryProposalDecideInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const expectedReviewId = deriveUserMemoryReviewId(
          input.userId,
          input.proposalId,
          input.requestId
        );
        const verified = verifyUserProposalEvidenceInTx(
          tx,
          input.userId,
          input.proposalId,
          'replay'
        );
        const priorReview = verified?.reviews.find(
          (entry) => entry.requestId === input.requestId || entry.reviewId === expectedReviewId
        );
        if (!priorReview) {
          const orphanForRequest = tx.get<{ readonly ok: number }>(
            `SELECT 1 AS ok
             FROM audit_events
             WHERE workspace_id IS NULL
               AND request_id = ?
               AND outcome = 'succeeded'
               AND (
                 (action = 'knowledge.proposal.decide' AND resource = ?)
                 OR (
                   action = 'knowledge.notebook.admit'
                   AND json_valid(notebook_admission_json)
                   AND json_extract(notebook_admission_json, '$.authority.kind') = 'proposal'
                   AND json_extract(notebook_admission_json, '$.authority.proposalId') = ?
                 )
               )
             LIMIT 1`,
            input.requestId,
            `knowledge-proposal:${input.proposalId}`,
            input.proposalId
          );
          if (orphanForRequest || expiredReceipt !== null) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'user-proposal-expired-without-review',
              stage: 'replay',
            });
          }
          return 'never-happened';
        }
        if (
          priorReview.reviewId !== expectedReviewId ||
          priorReview.requestId !== input.requestId
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-proposal-prior-review-identity-mismatch',
            stage: 'replay',
          });
        }
        const storedDigest = semanticInputDigest(userProposalDecisionSemanticInput(priorReview));
        if (priorReview.decision === 'accepted') {
          requireUserMemoryHeadInTx(tx, input.userId, 'replay');
        }
        verifyExpiredOrPrunedReceiptInTx(tx, {
          commitTimestamp: priorReview.decidedAt,
          expiredReceipt,
          expectedResponseId: priorReview.reviewId,
          expectedInputDigest: storedDigest,
          requireTimestampMatchOnExpired: true,
          checkPrefix: 'user-proposal-decide',
        });
        const currentDigest = semanticInputDigest(userProposalDecisionSemanticInput(input));
        return storedDigest === currentDigest ? { repeats: priorReview.reviewId } : 'key-used';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      input: UserMemoryProposalDecideInput
    ): { readonly ok: true } => {
      const verified = verifyUserProposalEvidenceInTx(
        ctx.tx,
        input.userId,
        input.proposalId,
        'apply'
      );
      if (!verified) {
        throw new StorageOperationRefusalError('not_found', {
          owner: 'Knowledge',
          check: 'user-proposal-not-found',
          stage: 'apply',
        });
      }
      const { proposal, reviews } = verified;
      if (input.requestId === proposal.draftRequestId) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-decide-reuses-draft-request-id',
          stage: 'apply',
        });
      }
      if (
        proposal.proposalDigest !== input.proposalDigest ||
        proposal.baseRevision !== input.baseRevision ||
        proposal.candidateRevision !== input.candidateRevision
      ) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-tuple-mismatch',
          stage: 'apply',
        });
      }
      if (reviews.some((entry) => entry.decision === 'accepted' || entry.decision === 'rejected')) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-already-decided',
          stage: 'apply',
        });
      }
      if (reviews.some((entry) => entry.requestId === input.requestId)) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-duplicate-request',
          stage: 'apply',
        });
      }

      const ownerScope = { kind: 'user' as const, userId: input.userId };
      const reviewId = deriveUserMemoryReviewId(input.userId, input.proposalId, input.requestId);
      const review: UserMemoryProposalReviewRecord = {
        reviewId,
        proposalId: proposal.proposalId,
        ownerScope,
        requestId: input.requestId,
        decision: input.decision,
        actor: input.actor,
        proposalDigest: proposal.proposalDigest,
        baseRevision: proposal.baseRevision,
        candidateRevision: proposal.candidateRevision,
        changedPageIds: [...proposal.changedPageIds],
        contentDigest: proposal.contentDigest,
        targetAbsentAtDecision: proposal.targetAbsentAtDecision,
        decidedAt: ctx.now,
      };
      let nextReviews: UserMemoryProposalReviewRecord[];
      try {
        nextReviews = validateUserMemoryProposalReviews(proposal, [...reviews, review]);
      } catch (error: unknown) {
        throw new StorageOperationRefusalError(
          'conflict',
          { owner: 'Knowledge', check: 'user-proposal-review-validate', stage: 'apply' },
          { cause: error }
        );
      }
      const appended = nextReviews.at(-1)!;

      if (input.decision === 'accepted') {
        casUpdateUserMemoryHeadInTx(ctx.tx, {
          userId: input.userId,
          expectedBaseRevision: proposal.baseRevision,
          nextRevision: proposal.candidateRevision,
          now: ctx.now,
        });
      }

      const updated = ctx.tx.run(
        `UPDATE user_memory_proposals
         SET reviews_json = ?, updated_at = ?
         WHERE user_id = ? AND proposal_id = ? AND record_json = ? AND reviews_json = ?`,
        JSON.stringify([
          ...verified.rawReviews,
          writeRetainedV1({ ...appended, requiredFeatures: [] }),
        ]),
        ctx.now,
        verified.row.user_id,
        verified.row.proposal_id,
        verified.row.record_json,
        verified.row.reviews_json
      );
      if (updated.changes !== 1) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Knowledge',
          check: 'user-proposal-review-cas',
          stage: 'apply',
        });
      }

      const nowDate = new Date(ctx.now);
      let acceptedAdmission: KnowledgeNotebookAdmission | undefined;
      if (input.decision === 'accepted') {
        acceptedAdmission = {
          ownerScope,
          requestId: input.requestId,
          inputDigest: semanticInputDigest(userProposalDecisionSemanticInput(input)),
          baseRevision: proposal.baseRevision,
          candidateRevision: proposal.candidateRevision,
          producer: proposal.producer,
          authority: { kind: 'proposal', proposalId: proposal.proposalId },
          sourceReferences: [...proposal.sourceReferences],
        };
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: null,
            requestId: input.requestId,
            actor: input.actor,
            category: 'knowledge',
            action: 'knowledge.notebook.admit',
            resource: `knowledge-notebook:${proposal.candidateRevision}`,
            outcome: 'succeeded',
            notebookAdmission: acceptedAdmission,
            summary: 'Reviewed User Memory Proposal admitted for publication.',
            now: nowDate,
          })
        );
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: null,
          requestId: input.requestId,
          actor: input.actor,
          category: 'knowledge',
          action: 'knowledge.proposal.decide',
          resource: `knowledge-proposal:${proposal.proposalId}`,
          outcome: 'succeeded',
          ...(acceptedAdmission ? { notebookAdmission: acceptedAdmission } : {}),
          summary: `User Memory Proposal ${input.decision}.`,
          now: nowDate,
        })
      );
      return { ok: true };
    },
  },

  createCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.create-commit',
    'knowledge.notebook.create',
    'knowledge_notebook_revision'
  ),

  updateCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.update-commit',
    'knowledge.notebook.update',
    'knowledge_notebook_revision'
  ),

  restoreCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.restore-commit',
    'knowledge.notebook.restore',
    'knowledge_notebook_revision'
  ),

  deleteCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.delete-commit',
    'knowledge.notebook.delete',
    'knowledge_notebook_revision'
  ),

  /** Publishes an edit of the Knowledge Manager on the authority that the person gave in advance. */
  maintainCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.maintain-commit',
    MEMORY_MAINTAIN,
    'knowledge_notebook_revision'
  ),

  /** What one maintenance request has left in the Memory of a person, whatever became of its Turn. */
  maintenanceEffect: {
    kind: 'read',
    op: 'knowledge.memory.maintenance-effect',
    families: ['user'],
    validateInput: (payload: unknown): MemoryMaintenanceEffectInput => {
      const { caller, ...rest } = payload as Record<string, unknown>;
      return { ...memoryMaintenanceEffectPayload.parse(rest), caller: parseStorageCaller(caller) };
    },
    bindSubject: (input: MemoryMaintenanceEffectInput) => `user:${input.userId}`,
    authorize: (ctx: StorageReadContext, input: MemoryMaintenanceEffectInput) =>
      authorizeUserMemoryCaller(ctx, input),
    validateOutput: (value: unknown) => value as MaintenanceEffect,
    handler: ({ tx }: StorageReadContext, input: MemoryMaintenanceEffectInput) => {
      const left = (action: string) =>
        tx.get<{ readonly resource: string; readonly revision: string | null }>(
          `SELECT resource, json_extract(notebook_admission_json, '$.candidateRevision') AS revision
           FROM audit_events
           WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
          input.requestId,
          action
        );
      const after = (prefix: string, row: { readonly resource: string } | undefined) =>
        row?.resource.startsWith(prefix) ? row.resource.slice(prefix.length) : null;
      const proposalId = after('knowledge-proposal:', left('knowledge.proposal.draft'));
      return {
        baseRevision: proposalId
          ? (verifyUserProposalEvidenceInTx(tx, input.userId, proposalId, 'read')?.proposal
              .baseRevision ?? null)
          : null,
        notebookRevision: left(MEMORY_MAINTAIN)?.revision ?? null,
        proposalId,
        sourceId: after('knowledge-source:', left('knowledge.source.register')),
      };
    },
  },

  sourceRegisterCommit: defineUserMemoryDirectCommitOp(
    'knowledge.memory.source-register-commit',
    'knowledge.source.register',
    'knowledge_source'
  ),
});

/** Storage operation bundles that Knowledge registers in the storage worker. */
export const knowledgeStorageBundles: readonly SealedStorageOperationBundle[] = [
  knowledgeStorageOperations,
  userMemoryStorageOperations,
];
