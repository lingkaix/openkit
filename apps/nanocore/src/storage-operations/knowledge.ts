import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  type KernelAuditEvent,
  KernelAuditEventSchema,
  KnowledgeBaseIdSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeNotebookAdmissionSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  readRetainedV1,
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
  compareWithEarlier,
  defineOwnerStorageOperations,
  type EarlierRequest,
  onlyReceiptTells,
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

interface RawAuditEvidenceRow {
  readonly action: string;
  readonly resource: string | null;
  readonly actor_json: string | null;
  readonly notebook_admission_json: string | null;
}

type ExpectedAdmissionAuthority =
  | { readonly kind: 'direct'; readonly instructionReference: string }
  | { readonly kind: 'proposal'; readonly proposalId: string };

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
  const checked = KnowledgeNotebookAdmissionSchema.safeParse(parsed);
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
      const checked = KnowledgeNotebookAdmissionSchema.safeParse(parsed);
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

function findPriorDirectWorkspaceAdmission(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly semanticInput: Readonly<Record<string, unknown>>;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
    readonly resourceKind: 'notebook' | 'source';
    readonly expectedSourceId?: string | undefined;
  }
): EarlierRequest {
  const authority: ExpectedAdmissionAuthority = {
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
          authority: { kind: 'direct', instructionReference: `${commandName}:${input.requestId}` },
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
          storedPageId !== input.semanticInput.knowledgePageId ||
          stored.state.proposal.contentDigest !== input.semanticInput.contentDigest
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
          storedPageId !== input.semanticInput.knowledgePageId ||
          stored.state.proposal.contentDigest !== input.semanticInput.contentDigest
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
      authorizeReplay: (ctx: StorageReadContext, input: ProposalReviewInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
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
          return 'never-happened';
        }
        if (expiredReceipt === null) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'prior-review-without-receipt',
            stage: 'replay',
          });
        }
        if (
          !stored ||
          !priorReview ||
          priorReview.reviewId !== input.reviewId ||
          priorReview.requestId !== input.requestId ||
          completionRows.length !== 1 ||
          expiredReceipt.responseId !== input.reviewId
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
        if (storedInputDigest !== `sha256:${expiredReceipt.inputHash}`) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'proposal-review-receipt-mismatch',
            stage: 'replay',
          });
        }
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
          ? { repeats: input.reviewId }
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

  schemaApplyCommit: {
    kind: 'write',
    op: 'knowledge.schema.apply-commit',
    families: ['workspace'],
    validateInput: (payload: unknown): SchemaApplyInput => {
      const record = payload as Record<string, unknown> | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = SchemaApplyPayloadSchema.safeParse({
        workspaceId: record?.workspaceId,
        requestId: record?.requestId,
        actor: record?.actor,
        baseRevision: record?.baseRevision,
        baseSchemaDigest: record?.baseSchemaDigest,
        candidateSchemaDigest: record?.candidateSchemaDigest,
        reportDigest: record?.reportDigest,
      });
      if (!parsed.success) invalidRequest('schema-apply-payload');
      let heads: Pick<SchemaApplyInput, 'expectedHead' | 'nextHead'> = {};
      if (record?.expectedHead !== undefined || record?.nextHead !== undefined) {
        try {
          heads = {
            expectedHead: decodeControlKnowledgeHead({
              ...(record?.expectedHead as Record<string, unknown>),
              requiredFeatures: [],
            }),
            nextHead: decodeControlKnowledgeHead({
              ...(record?.nextHead as Record<string, unknown>),
              requiredFeatures: [],
            }),
          };
        } catch {
          invalidRequest('schema-apply-head');
        }
      }
      assertActorIsCaller(parsed.data.actor, caller);
      return { ...parsed.data, caller, ...heads };
    },
    bindSubject: (input: SchemaApplyInput) => `workspace:${input.workspaceId}`,
    authorize: (ctx: StorageReadContext, input: SchemaApplyInput) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as SchemaApplyOutput,
    answer: {
      requested: (_ctx: StorageReadContext, input: SchemaApplyInput) => input.reportDigest,
      key: (result: SchemaApplyOutput) => result.reportDigest,
      // The answer is the immutable facts that the request names. Audit proves that it happened.
      project: (tx: StorageReadTx, input: SchemaApplyInput): SchemaApplyOutput => {
        if (earlierSchemaApply(tx, input) !== input.reportDigest) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'schema-apply-audit',
            stage: 'project',
          });
        }
        return {
          workspaceId: input.workspaceId,
          notebookRevision: input.baseRevision,
          baseSchemaDigest: input.baseSchemaDigest,
          candidateSchemaDigest: input.candidateSchemaDigest,
          reportDigest: input.reportDigest,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.schema.apply',
      // The report digest fixes the whole input: the report names the base revision and the digest
      // of the schema text, and the caller checks both before this call.
      keyFromInput: (input: SchemaApplyInput) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, actorId: input.actor.id },
        semanticInput: {
          baseRevision: input.baseRevision,
          candidateSchemaDigest: input.candidateSchemaDigest,
          reportDigest: input.reportDigest,
        },
        responseKind: 'knowledge_schema_report',
        responseId: input.reportDigest,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: SchemaApplyInput) =>
        authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
      // The head change, its Audit and the receipt commit together. With no Audit nothing changed,
      // and a new attempt still has to match the current head (A-PRT-104).
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: SchemaApplyInput,
        expired: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        const earlier = earlierSchemaApply(tx, input);
        return earlier === null
          ? onlyReceiptTells(expired)
          : compareWithEarlier(input.reportDigest, earlier, input.reportDigest);
      },
    },
    handler: (ctx: StorageWriteContext, input: SchemaApplyInput): void => {
      const { expectedHead, nextHead } = input;
      if (
        !expectedHead ||
        !nextHead ||
        expectedHead.workspaceId !== input.workspaceId ||
        nextHead.workspaceId !== input.workspaceId ||
        nextHead.knowledgeBaseId !== expectedHead.knowledgeBaseId ||
        expectedHead.notebookCommit !== input.baseRevision ||
        nextHead.notebookCommit !== input.baseRevision ||
        expectedHead.schemaContent.reference.contentDigest !== input.baseSchemaDigest ||
        nextHead.schemaContent.reference.contentDigest !== input.candidateSchemaDigest
      ) {
        invalidRequest('schema-apply-head', 'apply');
      }
      casUpdateHeadInTx(ctx.tx, expectedHead, nextHead);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          actor: input.actor,
          category: 'knowledge',
          action: 'knowledge.schema.apply',
          outcome: 'succeeded',
          resource: `knowledge-schema-report:${input.reportDigest}`,
          summary: 'Reviewed Workspace schema applied.',
        })
      );
    },
  },
});

const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const SchemaApplyPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  baseRevision: z.string().min(1),
  baseSchemaDigest: Sha256DigestSchema,
  candidateSchemaDigest: Sha256DigestSchema,
  reportDigest: Sha256DigestSchema,
});

interface SchemaApplyInput extends z.infer<typeof SchemaApplyPayloadSchema> {
  readonly caller: StorageCaller;
  /** The head that the report was made from, and the same head with the new schema. */
  readonly expectedHead?: ControlKnowledgeHead | undefined;
  readonly nextHead?: ControlKnowledgeHead | undefined;
}

interface SchemaApplyOutput {
  readonly workspaceId: string;
  readonly notebookRevision: string;
  readonly baseSchemaDigest: string;
  readonly candidateSchemaDigest: string;
  readonly reportDigest: string;
}

/** The report digest of the schema change that this actor made under this request ID, or null. */
function earlierSchemaApply(tx: StorageReadTx, input: SchemaApplyInput): string | null {
  const prefix = 'knowledge-schema-report:';
  for (const { resource, actorJson } of tx.all<{
    readonly resource: string | null;
    readonly actorJson: string | null;
  }>(
    `SELECT resource, actor_json AS actorJson
     FROM audit_events
     WHERE workspace_id = ? AND action = 'knowledge.schema.apply' AND request_id = ?`,
    input.workspaceId,
    input.requestId
  )) {
    const actor = actorJson === null ? null : (JSON.parse(actorJson) as { id?: unknown } | null);
    if (actor?.id !== input.actor.id) continue;
    // A record that names no report shows a change whose input nothing tells.
    return resource?.startsWith(prefix) ? resource.slice(prefix.length) : '';
  }
  return null;
}

const ProposalIdPattern = /^kp_[a-f0-9]{64}$/;

const UserMemoryEvidenceReadPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  priorAdmissionRequestId: RequestIdSchema.optional(),
  proposalId: z.string().regex(ProposalIdPattern).optional(),
});

const UserMemoryStageAuditPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  expectedBaseRevision: z.string().min(1).nullable().optional(),
  audits: z.array(KernelAuditEventSchema).min(1).max(8),
});

const UserMemoryCommitPayloadSchema = z.strictObject({
  userId: UserIdSchema,
  requestId: RequestIdSchema,
  actor: ActorRefSchema,
  responseId: z.string().min(1).optional(),
  proposalId: z.string().regex(ProposalIdPattern).optional(),
  expectedBaseRevision: z.string().min(1).nullable().optional(),
  semanticInput: z.record(z.string(), z.unknown()),
  audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
});

interface UserMemoryEvidenceReadInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly priorAdmissionRequestId?: string | undefined;
  readonly proposalId?: string | undefined;
}

/** One durable User Memory Proposal decision recorded in `user.sqlite` (`audit_events`). */
export interface UserProposalDecisionAuditRow {
  readonly requestId: string;
  readonly decision: 'accepted' | 'rejected' | 'deferred';
  readonly decidedAt: string;
  readonly admittedRevision: string | null;
}

/** Off-Main User Memory evidence read snapshot from `user.sqlite`. */
export interface UserMemoryEvidenceReadOutput {
  readonly initialized: boolean;
  readonly headRevision: string | null;
  readonly captures: readonly (string | null)[];
  readonly priorSourceAdmission: string | null;
  readonly proposalDecisions: readonly UserProposalDecisionAuditRow[];
}

interface UserMemoryStageAuditInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly expectedBaseRevision?: string | null | undefined;
  readonly audits: readonly KernelAuditEvent[];
}

interface UserMemoryCommitInput {
  readonly userId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly responseId?: string | undefined;
  readonly proposalId?: string | undefined;
  readonly expectedBaseRevision?: string | null | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
}

interface UserMemoryCommitOutput {
  readonly responseId: string;
  readonly headRevision: string | null;
  readonly committedRevision: string | null;
  readonly baseRevision: string | null;
  readonly sourceReferences: readonly string[];
  readonly admittedProducer?: ActorRef | undefined;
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

/** Authoritative published User Memory revision stored in `user.sqlite` (`A-STO-7`). */
function latestUserAdmittedRevision(tx: StorageReadTx, userId?: string): string | null {
  const row = tx.get<{ readonly notebook_admission_json: string | null }>(
    `SELECT notebook_admission_json FROM audit_events
     WHERE workspace_id IS NULL AND action = 'knowledge.notebook.admit' AND outcome = 'succeeded'
     ORDER BY rowid DESC
     LIMIT 1`
  );
  if (!row) return null;
  return parseVerifiedNotebookAdmission(
    row.notebook_admission_json,
    userId ? { ownerScope: { kind: 'user', userId } } : {},
    'read'
  ).candidateRevision;
}

/** Reads and verifies all durable decisions for one User Memory Proposal directly from `user.sqlite`. */
function readUserProposalDecisionsInTx(
  tx: StorageReadTx,
  userId: string,
  proposalId: string,
  stage: 'read' | 'apply' | 'replay'
): readonly UserProposalDecisionAuditRow[] {
  const actor: ActorRef = { kind: 'user', id: userId };
  const resource = `knowledge-proposal:${proposalId}`;
  const rows = tx.all<{
    readonly request_id: string | null;
    readonly actor_json: string | null;
    readonly summary: string;
    readonly occurred_at: string;
    readonly notebook_admission_json: string | null;
  }>(
    `SELECT request_id, actor_json, summary, occurred_at, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.proposal.decide'
       AND resource = ?
       AND outcome = 'succeeded'
     ORDER BY rowid ASC`,
    resource
  );
  const decisions: UserProposalDecisionAuditRow[] = [];
  const seenRequestIds = new Set<string>();
  const acceptedRequestIds = new Set<string>();
  let sawTerminal = false;
  for (const row of rows) {
    if (!row.request_id || seenRequestIds.has(row.request_id)) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-decision-request-id',
        stage,
      });
    }
    seenRequestIds.add(row.request_id);
    const storedActor = parseStoredActorStrict(row.actor_json, stage);
    if (!isDeepStrictEqual(storedActor, actor)) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-decision-actor',
        stage,
      });
    }
    let decision: 'accepted' | 'rejected' | 'deferred';
    if (row.summary === 'User Memory Proposal accepted.') {
      decision = 'accepted';
    } else if (row.summary === 'User Memory Proposal rejected.') {
      decision = 'rejected';
    } else if (row.summary === 'User Memory Proposal deferred.') {
      decision = 'deferred';
    } else {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-decision-unknown',
        stage,
      });
    }
    if (sawTerminal) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-post-terminal-decision',
        stage,
      });
    }
    const scoped = collectScopedUserAuditRows(tx, {
      requestId: row.request_id,
      commandName: 'knowledge.proposal.decide',
      actor,
      authority: { kind: 'proposal', proposalId },
      expectedCompletionResource: resource,
      corruptAdmitResourcePrefix: 'knowledge-notebook:',
    });
    let admittedRevision: string | null = null;
    if (decision === 'accepted') {
      if (scoped.admitRows.length !== 1 || !row.notebook_admission_json) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-accepted-missing-admit',
          stage,
        });
      }
      const expected = {
        ownerScope: { kind: 'user' as const, userId },
        requestId: row.request_id,
        authority: { kind: 'proposal' as const, proposalId },
      };
      const admitAdmission = parseVerifiedNotebookAdmission(
        scoped.admitRows[0]!.notebook_admission_json,
        expected,
        stage
      );
      const completionAdmission = parseVerifiedNotebookAdmission(
        row.notebook_admission_json,
        expected,
        stage
      );
      if (
        !isDeepStrictEqual(admitAdmission, completionAdmission) ||
        scoped.admitRows[0]!.resource !== `knowledge-notebook:${admitAdmission.candidateRevision}`
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-accepted-admit-mismatch',
          stage,
        });
      }
      admittedRevision = admitAdmission.candidateRevision;
      acceptedRequestIds.add(row.request_id);
      sawTerminal = true;
    } else {
      if (scoped.admitRows.length !== 0 || row.notebook_admission_json !== null) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Knowledge',
          check: 'user-proposal-unexpected-admit',
          stage,
        });
      }
      if (decision === 'rejected') {
        sawTerminal = true;
      }
    }
    decisions.push({
      requestId: row.request_id,
      decision,
      decidedAt: row.occurred_at,
      admittedRevision,
    });
  }
  const allAdmits = tx.all<{
    readonly request_id: string | null;
    readonly notebook_admission_json: string | null;
  }>(
    `SELECT request_id, notebook_admission_json
     FROM audit_events
     WHERE workspace_id IS NULL
       AND action = 'knowledge.notebook.admit'
       AND resource LIKE 'knowledge-notebook:%'
       AND outcome = 'succeeded'`
  );
  for (const admitRow of allAdmits) {
    if (!admitRow.notebook_admission_json) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(admitRow.notebook_admission_json);
    } catch {
      continue;
    }
    const checked = KnowledgeNotebookAdmissionSchema.safeParse(parsed);
    if (
      checked.success &&
      checked.data.authority.kind === 'proposal' &&
      checked.data.authority.proposalId === proposalId &&
      (!admitRow.request_id || !acceptedRequestIds.has(admitRow.request_id))
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-proposal-orphaned-admit',
        stage,
      });
    }
  }
  return decisions;
}

function collectScopedUserAuditRows(
  tx: StorageReadTx,
  input: {
    readonly requestId: string;
    readonly commandName: string;
    readonly actor: ActorRef;
    readonly authority: ExpectedAdmissionAuthority;
    readonly expectedCompletionResource?: string | undefined;
    readonly corruptAdmitResourcePrefix?: string | undefined;
  }
): {
  readonly completionRows: readonly RawAuditEvidenceRow[];
  readonly admitRows: readonly RawAuditEvidenceRow[];
} {
  const rows = tx.all<RawAuditEvidenceRow>(
    `SELECT action, resource, actor_json, notebook_admission_json FROM audit_events
     WHERE workspace_id IS NULL AND request_id = ? AND outcome = 'succeeded'
       AND action IN (?, 'knowledge.notebook.admit')`,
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
    } else if (row.action === 'knowledge.notebook.admit') {
      if (!row.notebook_admission_json) {
        if (
          input.corruptAdmitResourcePrefix === undefined ||
          row.resource?.startsWith(input.corruptAdmitResourcePrefix)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-missing-notebook-admission',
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
            { owner: 'Knowledge', check: 'user-invalid-notebook-admission', stage: 'replay' },
            { cause: error }
          );
        }
        continue;
      }
      const checked = KnowledgeNotebookAdmissionSchema.safeParse(parsed);
      if (!checked.success) {
        if (
          input.corruptAdmitResourcePrefix === undefined ||
          row.resource?.startsWith(input.corruptAdmitResourcePrefix)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-invalid-notebook-admission',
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

function checkPriorUserAuditOnReceiptMiss(
  tx: StorageReadTx,
  input: UserMemoryCommitInput,
  commandName: string,
  responseKind: string,
  expiredReceipt: StoredIdempotencyReceipt | null
): EarlierRequest {
  const authority: ExpectedAdmissionAuthority = input.proposalId
    ? { kind: 'proposal', proposalId: input.proposalId }
    : { kind: 'direct', instructionReference: `${commandName}:${input.requestId}` };
  const expectedCompletionResource =
    commandName === 'knowledge.proposal.decide' && input.proposalId
      ? `knowledge-proposal:${input.proposalId}`
      : undefined;
  const admitPrefix =
    responseKind === 'knowledge_source' ? 'knowledge-source:' : 'knowledge-notebook:';
  const { completionRows, admitRows } = collectScopedUserAuditRows(tx, {
    requestId: input.requestId,
    commandName,
    actor: input.actor,
    authority,
    expectedCompletionResource,
    corruptAdmitResourcePrefix: admitPrefix,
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
  if (expiredReceipt === null) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-prior-effect-without-receipt',
      stage: 'replay',
    });
  }
  if (completionRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-incomplete-prior-audit',
      stage: 'replay',
    });
  }
  const requiresNotebookAdmit =
    commandName !== 'knowledge.proposal.decide' ||
    admitRows.length > 0 ||
    completionRows[0]!.notebook_admission_json !== null;
  if (!requiresNotebookAdmit) {
    if (
      !input.proposalId ||
      (input.responseId !== undefined && expiredReceipt.responseId !== input.responseId)
    ) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Knowledge',
        check: 'user-prior-proposal-receipt-mismatch',
        stage: 'replay',
      });
    }
    return `sha256:${expiredReceipt.inputHash}` === semanticInputDigest(input.semanticInput)
      ? { repeats: expiredReceipt.responseId }
      : 'key-used';
  }
  if (admitRows.length !== 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-incomplete-prior-admit-audit',
      stage: 'replay',
    });
  }
  const expectedBase = {
    ownerScope: { kind: 'user' as const, userId: input.userId },
    requestId: input.requestId,
    authority,
    ...(input.proposalId ? {} : { producer: input.actor }),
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
      check: 'user-notebook-admission-disagreement',
      stage: 'replay',
    });
  }
  const expectedResponseId =
    responseKind === 'knowledge_notebook_revision'
      ? admitAdmission.candidateRevision
      : responseKind === 'knowledge_source'
        ? admitRows[0]!.resource?.startsWith('knowledge-source:')
          ? admitRows[0]!.resource.slice('knowledge-source:'.length)
          : ''
        : expiredReceipt.responseId;
  const expectedAdmitResource =
    responseKind === 'knowledge_source'
      ? `knowledge-source:${expectedResponseId}`
      : `knowledge-notebook:${admitAdmission.candidateRevision}`;
  if (
    !expectedResponseId ||
    admitRows[0]!.resource !== expectedAdmitResource ||
    expiredReceipt.responseId !== expectedResponseId ||
    admitAdmission.inputDigest !== `sha256:${expiredReceipt.inputHash}`
  ) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Knowledge',
      check: 'user-prior-audit-receipt-mismatch',
      stage: 'replay',
    });
  }
  return admitAdmission.inputDigest === semanticInputDigest(input.semanticInput)
    ? { repeats: expectedResponseId }
    : 'key-used';
}

function defineUserMemoryCommitOp(op: string, commandName: string, responseKind: string) {
  const admitPrefix =
    responseKind === 'knowledge_source' ? 'knowledge-source:' : 'knowledge-notebook:';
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
        expectedBaseRevision: record?.expectedBaseRevision,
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
        const responseId = source.receipt ? source.receipt.responseId : input.responseId;
        if (!responseId) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-missing-response-id',
            stage: 'project',
          });
        }
        const authority: ExpectedAdmissionAuthority = input.proposalId
          ? { kind: 'proposal', proposalId: input.proposalId }
          : { kind: 'direct', instructionReference: `${commandName}:${input.requestId}` };
        const expectedCompletionResource =
          commandName === 'knowledge.proposal.decide' && input.proposalId
            ? `knowledge-proposal:${input.proposalId}`
            : responseKind === 'knowledge_source'
              ? `knowledge-source:${responseId}`
              : `knowledge-notebook:user:${input.userId}`;
        const { completionRows, admitRows } = collectScopedUserAuditRows(tx, {
          requestId: input.requestId,
          commandName,
          actor: input.actor,
          authority,
          expectedCompletionResource,
          corruptAdmitResourcePrefix: admitPrefix,
        });
        if (completionRows.length !== 1) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: `user-missing-audit-${commandName}`,
            stage: 'project',
          });
        }
        const publishesNotebook =
          commandName !== 'knowledge.proposal.decide' ||
          input.semanticInput.decision === 'accepted';
        if (publishesNotebook) {
          if (admitRows.length !== 1) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'user-missing-notebook-admit',
              stage: 'project',
            });
          }
          const expected = {
            ownerScope: { kind: 'user' as const, userId: input.userId },
            requestId: input.requestId,
            authority,
            ...(responseKind === 'knowledge_notebook_revision'
              ? { candidateRevision: responseId }
              : {}),
            inputDigest: semanticInputDigest(input.semanticInput),
            ...(input.proposalId ? {} : { producer: input.actor }),
          };
          const admitAdmission = parseVerifiedNotebookAdmission(
            admitRows[0]!.notebook_admission_json,
            expected,
            'project'
          );
          const completionAdmission = parseVerifiedNotebookAdmission(
            completionRows[0]!.notebook_admission_json,
            expected,
            'project'
          );
          if (!isDeepStrictEqual(admitAdmission, completionAdmission)) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'user-notebook-admission-disagreement',
              stage: 'project',
            });
          }
          const expectedAdmitResource =
            responseKind === 'knowledge_source'
              ? `knowledge-source:${responseId}`
              : `knowledge-notebook:${admitAdmission.candidateRevision}`;
          if (admitRows[0]!.resource !== expectedAdmitResource) {
            throw new StorageOperationRefusalError('recovery_required', {
              owner: 'Knowledge',
              check: 'user-admit-resource-mismatch',
              stage: 'project',
            });
          }
          return {
            responseId,
            headRevision: latestUserAdmittedRevision(tx, input.userId),
            committedRevision: admitAdmission.candidateRevision,
            baseRevision: admitAdmission.baseRevision,
            sourceReferences: admitAdmission.sourceReferences,
            admittedProducer: admitAdmission.producer,
          };
        }
        if (admitRows.length !== 0 || completionRows[0]!.notebook_admission_json !== null) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Knowledge',
            check: 'user-unexpected-notebook-admit',
            stage: 'project',
          });
        }
        return {
          responseId,
          headRevision: latestUserAdmittedRevision(tx, input.userId),
          committedRevision: null,
          baseRevision: null,
          sourceReferences: [],
        };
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
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: UserMemoryCommitInput,
        expiredReceipt: StoredIdempotencyReceipt | null
      ): EarlierRequest =>
        checkPriorUserAuditOnReceiptMiss(tx, input, commandName, responseKind, expiredReceipt),
    },
    handler: (ctx: StorageWriteContext, input: UserMemoryCommitInput): { readonly ok: true } => {
      if (!input.responseId || !input.audits) {
        invalidRequest(`${commandName}-user-commit-required`, 'apply');
      }
      if (commandName === 'knowledge.proposal.decide') {
        if (!input.proposalId) {
          invalidRequest('user-proposal-id-required', 'apply');
        }
        const priorDecisions = readUserProposalDecisionsInTx(
          ctx.tx,
          input.userId,
          input.proposalId,
          'apply'
        );
        if (
          priorDecisions.some(
            (entry) => entry.decision === 'accepted' || entry.decision === 'rejected'
          )
        ) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'user-proposal-already-decided',
            stage: 'apply',
          });
        }
        if (
          input.semanticInput.decision === 'accepted' &&
          input.expectedBaseRevision === undefined
        ) {
          invalidRequest('user-proposal-accepted-base-required', 'apply');
        }
      }
      if (input.expectedBaseRevision !== undefined) {
        const currentHead = latestUserAdmittedRevision(ctx.tx, input.userId);
        if (currentHead !== input.expectedBaseRevision) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'user-head-cas',
            stage: 'apply',
          });
        }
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
      const headRevision = latestUserAdmittedRevision(ctx.tx, input.userId);
      const initRow = ctx.tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok FROM audit_events
         WHERE workspace_id IS NULL AND action = 'knowledge.notebook.initialize' AND outcome = 'succeeded'
         LIMIT 1`
      );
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
      const proposalDecisions = input.proposalId
        ? readUserProposalDecisionsInTx(ctx.tx, input.userId, input.proposalId, 'read')
        : [];
      return {
        initialized: headRevision !== null || initRow !== undefined,
        headRevision,
        captures: captureRows.map((row) => row.resource),
        priorSourceAdmission: priorSourceRow?.notebook_admission_json ?? null,
        proposalDecisions,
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
        expectedBaseRevision: record?.expectedBaseRevision,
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
      if (input.expectedBaseRevision !== undefined) {
        const currentHead = latestUserAdmittedRevision(ctx.tx, input.userId);
        if (currentHead !== input.expectedBaseRevision) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Knowledge',
            check: 'user-init-cas',
            stage: 'apply',
          });
        }
      }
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
