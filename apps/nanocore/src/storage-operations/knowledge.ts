import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  compareCodeUnits,
  type KernelAuditEvent,
  KernelAuditEventSchema,
  KnowledgeBaseIdSchema,
  type KnowledgeNotebookAdmission,
  KnowledgeNotebookRevisionSchema,
  type KnowledgeOwnerScope,
  KnowledgeSourceIdSchema,
  RequestIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { readThreadRow } from '../history/history-records.js';
import {
  ActorRefReaderSchema,
  deriveProposalStatus,
  type NotebookDecisionRecord,
  NotebookDecisionRecordSchema,
  type NotebookHeadRecord,
  NotebookHeadRecordSchema,
  type NotebookProposalState,
  type NotebookProposalVersionRecord,
  NotebookProposalVersionRecordSchema,
  type NotebookSuppressionRecord,
  NotebookSuppressionRecordSchema,
  notebookAuditEventId,
  notebookDecisionId,
  notebookSuppressionId,
  SERVER_SCOPE,
} from '../knowledge/knowledge-records.js';
import { MAINTENANCE_ADMITTED } from '../knowledge/knowledge-work-operations.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { NotebookAdmissionRetainedV1Schema } from '../policy/retained-records-v1.js';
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
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';

/** What the Audit of an applied schema names: the stored report, by its digest. */
export const SCHEMA_REPORT_RESOURCE = 'knowledge-schema-report:';

/** Closed storage scope kinds served by the unified Knowledge storage mechanism. */
export type NotebookStorageScopeKind = 'workspace' | 'user' | 'server-knowledge';

/** Direct publication commands handled by the unified `publish` operation. */
export const NOTEBOOK_PUBLISH_COMMANDS = [
  'knowledge.notebook.create',
  'knowledge.notebook.update',
  'knowledge.notebook.delete',
  'knowledge.notebook.restore',
  'knowledge.notebook.maintain',
  'knowledge.source.register',
  'knowledge.schema.apply',
  'knowledge.package.import',
] as const;
export type NotebookPublishCommand = (typeof NOTEBOOK_PUBLISH_COMMANDS)[number];

const NotebookPublishCommandSchema = z.enum(NOTEBOOK_PUBLISH_COMMANDS);
const ProposalIdSchema = z.string().regex(/^kp_[a-f0-9]{64}$/);
const Sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/** Thread visibility check returned by Workspace `read`. */
export interface KnowledgeThreadVisibility {
  readonly exists: boolean;
  readonly readable: boolean;
}

/** Turn lineage & visibility check returned by Workspace `read`. */
export interface KnowledgeTurnVisibility {
  readonly exists: boolean;
  readonly threadId: string | null;
  readonly readable: boolean;
  readonly isCompletedWorkerTurn?: boolean | undefined;
}

/** Item lineage & visibility check returned by Workspace `read`. */
export interface KnowledgeItemVisibility {
  readonly exists: boolean;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly readable: boolean;
  readonly isCompletedWorkerTurn?: boolean | undefined;
}

/** What one maintenance request has left. Each member is null when there is no such thing. */
export interface MaintenanceEffect {
  /** The revision that the kept Proposal changes, or else the one that the request met. */
  readonly baseRevision: string | null;
  /** The revision that the request published. */
  readonly notebookRevision: string | null;
  readonly proposalId: string | null;
  readonly versionNumber?: number | null | undefined;
  readonly sourceId: string | null;
}

interface RawHeadRow {
  readonly knowledge_base_id: string;
  readonly notebook_commit: string;
  readonly schema_version: number;
}

interface RawProposalRow {
  readonly proposal_id: string;
  readonly version_number: number;
  readonly knowledge_base_id: string;
  readonly actor_json: string;
  readonly request_id: string;
  readonly base_revision: string;
  readonly proposed_revision: string;
  readonly kind: string;
  readonly schema_version: number;
  readonly created_at: string;
}

interface RawDecisionRow {
  readonly decision_id: string;
  readonly proposal_id: string;
  readonly version_number: number;
  readonly actor_id: string;
  readonly request_id: string;
  readonly decision: string;
  readonly published_revision: string | null;
  readonly schema_version: number;
  readonly decided_at: string;
}

interface RawSuppressionRow {
  readonly suppression_id: string;
  readonly knowledge_base_id: string;
  readonly page_id: string;
  readonly kind: string;
  readonly last_revision: string;
  readonly page_digest: string;
  readonly source_references_json: string;
  readonly actor_id: string;
  readonly request_id: string;
  readonly reason: string | null;
  readonly created_at: string;
  readonly lifted_at: string | null;
  readonly lifted_by: string | null;
  readonly lifted_request_id: string | null;
  readonly schema_version: number;
}

interface RawAuditEvidenceRow {
  readonly action: string;
  readonly resource: string | null;
  readonly resource_revision: number | null;
  readonly actor_json: string | null;
  readonly notebook_admission_json: string | null;
  readonly created_at: string;
}

type ExpectedAdmissionAuthority =
  | { readonly kind: 'direct'; readonly instructionReference: string }
  | { readonly kind: 'proposal'; readonly proposalId: string }
  | {
      readonly kind: 'delegated';
      readonly settingReference: string;
      readonly settingDigest: string;
    };

const ExpectedAdmissionAuthoritySchema: z.ZodType<ExpectedAdmissionAuthority> =
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('direct'), instructionReference: z.string().min(1) }),
    z.strictObject({ kind: z.literal('proposal'), proposalId: ProposalIdSchema }),
    z.strictObject({
      kind: z.literal('delegated'),
      settingReference: z.string().min(1),
      settingDigest: z.string().min(1),
    }),
  ]);

function invalidRequest(check: string, stage = 'validate'): never {
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'Knowledge',
    check,
    stage,
  });
}

function recoveryRequired(check: string, stage: string, cause?: unknown): never {
  throw new StorageOperationRefusalError(
    'recovery_required',
    { owner: 'Knowledge', check, stage },
    cause === undefined ? undefined : { cause }
  );
}

function conflictRefusal(check: string, stage = 'apply', cause?: unknown): never {
  throw new StorageOperationRefusalError(
    'conflict',
    { owner: 'Knowledge', check, stage },
    cause === undefined ? undefined : { cause }
  );
}

function semanticInputDigest(semanticInput: Readonly<Record<string, unknown>>): string {
  return `sha256:${sha256CanonicalJson(semanticInput)}`;
}

/** Decodes one raw `notebook_heads` SQLite row strictly; fails closed with `recovery_required`. */
export function decodeNotebookHeadRow(row: RawHeadRow, stage = 'read'): NotebookHeadRecord {
  try {
    if (row.schema_version !== 1) {
      throw new TypeError(`Unsupported notebook_heads schema_version: ${row.schema_version}`);
    }
    return NotebookHeadRecordSchema.parse({
      knowledgeBaseId: row.knowledge_base_id,
      notebookCommit: row.notebook_commit,
    });
  } catch (error: unknown) {
    recoveryRequired('notebook-head-decode', stage, error);
  }
}

/** Decodes one raw `notebook_proposals` SQLite row strictly; fails closed with `recovery_required`. */
export function decodeNotebookProposalVersionRow(
  row: RawProposalRow,
  scopeKind: NotebookStorageScopeKind,
  stage = 'read'
): NotebookProposalVersionRecord {
  try {
    if (row.schema_version !== 1) {
      throw new TypeError(`Unsupported notebook_proposals schema_version: ${row.schema_version}`);
    }
    const decoded = NotebookProposalVersionRecordSchema.parse({
      proposalId: row.proposal_id,
      versionNumber: row.version_number,
      knowledgeBaseId: row.knowledge_base_id,
      actor: ActorRefReaderSchema.parse(JSON.parse(row.actor_json)),
      requestId: row.request_id,
      baseRevision: row.base_revision,
      proposedRevision: row.proposed_revision,
      kind: row.kind,
      createdAt: row.created_at,
    });
    if (scopeKind !== 'user' && decoded.kind !== 'edit') {
      throw new TypeError(`Scope ${scopeKind} cannot hold proposal kind ${decoded.kind}.`);
    }
    return decoded;
  } catch (error: unknown) {
    recoveryRequired('notebook-proposal-decode', stage, error);
  }
}

/** Decodes one raw `notebook_decisions` SQLite row strictly; fails closed with `recovery_required`. */
export function decodeNotebookDecisionRow(
  row: RawDecisionRow,
  stage = 'read'
): NotebookDecisionRecord {
  try {
    if (row.schema_version !== 1) {
      throw new TypeError(`Unsupported notebook_decisions schema_version: ${row.schema_version}`);
    }
    return NotebookDecisionRecordSchema.parse({
      decisionId: row.decision_id,
      proposalId: row.proposal_id,
      versionNumber: row.version_number,
      actorId: row.actor_id,
      requestId: row.request_id,
      decision: row.decision,
      publishedRevision: row.published_revision,
      decidedAt: row.decided_at,
    });
  } catch (error: unknown) {
    recoveryRequired('notebook-decision-decode', stage, error);
  }
}

/** Decodes one raw `notebook_suppressions` SQLite row strictly; fails closed with `recovery_required`. */
export function decodeNotebookSuppressionRow(
  row: RawSuppressionRow,
  scopeKind: NotebookStorageScopeKind,
  stage = 'read'
): NotebookSuppressionRecord {
  try {
    if (row.schema_version !== 1) {
      throw new TypeError(
        `Unsupported notebook_suppressions schema_version: ${row.schema_version}`
      );
    }
    const sourceReferences = z
      .array(z.string().min(1))
      .parse(JSON.parse(row.source_references_json));
    const decoded = NotebookSuppressionRecordSchema.parse({
      suppressionId: row.suppression_id,
      knowledgeBaseId: row.knowledge_base_id,
      pageId: row.page_id,
      kind: row.kind,
      lastRevision: row.last_revision,
      pageDigest: row.page_digest,
      sourceReferences,
      actorId: row.actor_id,
      requestId: row.request_id,
      reason: row.reason,
      createdAt: row.created_at,
      liftedAt: row.lifted_at,
      liftedBy: row.lifted_by,
      liftedRequestId: row.lifted_request_id,
    });
    if (scopeKind === 'user') {
      if (
        decoded.kind !== 'forget' ||
        decoded.reason !== null ||
        decoded.liftedAt !== null ||
        decoded.liftedBy !== null ||
        decoded.liftedRequestId !== null
      ) {
        throw new TypeError('User Memory suppression row violates permanent forget invariants.');
      }
    } else {
      const liftedParts = [decoded.liftedAt, decoded.liftedBy, decoded.liftedRequestId];
      const allLifted = liftedParts.every((part) => part !== null);
      const noneLifted = liftedParts.every((part) => part === null);
      if (decoded.kind !== 'mask' || decoded.reason === null || (!allLifted && !noneLifted)) {
        throw new TypeError(`Scope ${scopeKind} suppression row violates mask invariants.`);
      }
    }
    return decoded;
  } catch (error: unknown) {
    recoveryRequired('notebook-suppression-decode', stage, error);
  }
}

/** Reads every row from `notebook_heads` strictly in Knowledge Base order. */
export function readNotebookHeadsInTx(tx: StorageReadTx, stage = 'read'): NotebookHeadRecord[] {
  const rows = tx.all<RawHeadRow>(
    `SELECT knowledge_base_id, notebook_commit, schema_version
     FROM notebook_heads
     ORDER BY knowledge_base_id`
  );
  return rows.map((row) => decodeNotebookHeadRow(row, stage));
}

/** Reads the single published notebook head for this database, or null if not yet initialized. */
export function readSingleNotebookHeadInTx(
  tx: StorageReadTx,
  knowledgeBaseId?: string,
  stage = 'read'
): NotebookHeadRecord | null {
  if (knowledgeBaseId !== undefined) {
    const row = tx.get<RawHeadRow>(
      `SELECT knowledge_base_id, notebook_commit, schema_version
       FROM notebook_heads
       WHERE knowledge_base_id = ?`,
      knowledgeBaseId
    );
    return row ? decodeNotebookHeadRow(row, stage) : null;
  }
  const heads = readNotebookHeadsInTx(tx, stage);
  if (heads.length === 0) return null;
  if (heads.length > 1) recoveryRequired('head-ambiguous', stage);
  return heads[0]!;
}

function requireNotebookHeadInTx(
  tx: StorageReadTx,
  knowledgeBaseId?: string,
  stage = 'read'
): NotebookHeadRecord {
  const head = readSingleNotebookHeadInTx(tx, knowledgeBaseId, stage);
  if (!head) recoveryRequired('head-missing', stage);
  return head;
}

const DECISION_PHASE_RANK: Record<NotebookDecisionRecord['decision'], number> = {
  deferred: 0,
  accepted: 1,
  rejected: 1,
  reversed: 2,
};

function assembleProposalState(
  proposalId: string,
  versionRows: readonly RawProposalRow[],
  decisionRows: readonly RawDecisionRow[],
  scopeKind: NotebookStorageScopeKind,
  stage: string
): NotebookProposalState {
  if (versionRows.length === 0) {
    recoveryRequired('proposal-without-versions', stage);
  }
  const versions = versionRows.map((row) =>
    decodeNotebookProposalVersionRow(row, scopeKind, stage)
  );
  versions.sort((left, right) => left.versionNumber - right.versionNumber);
  const first = versions[0]!;
  for (let i = 0; i < versions.length; i += 1) {
    const version = versions[i]!;
    if (
      version.proposalId !== proposalId ||
      version.versionNumber !== i + 1 ||
      version.knowledgeBaseId !== first.knowledgeBaseId ||
      version.kind !== first.kind
    ) {
      recoveryRequired('proposal-version-sequence-invalid', stage);
    }
  }
  const decisions = decisionRows.map((row) => decodeNotebookDecisionRow(row, stage));
  const acceptedRows: NotebookDecisionRecord[] = [];
  const rejectedRows: NotebookDecisionRecord[] = [];
  const reversedRows: NotebookDecisionRecord[] = [];
  const deferredRows: NotebookDecisionRecord[] = [];
  for (const decision of decisions) {
    if (decision.proposalId !== proposalId || decision.versionNumber > versions.length) {
      recoveryRequired('proposal-decision-version-invalid', stage);
    }
    if (decision.decision === 'accepted') acceptedRows.push(decision);
    else if (decision.decision === 'rejected') rejectedRows.push(decision);
    else if (decision.decision === 'reversed') reversedRows.push(decision);
    else deferredRows.push(decision);
  }
  if (acceptedRows.length + rejectedRows.length > 1) {
    recoveryRequired('proposal-multiple-terminal-decisions', stage);
  }
  if (reversedRows.length > 1) {
    recoveryRequired('proposal-multiple-reversals', stage);
  }
  if (reversedRows.length === 1) {
    if (acceptedRows.length !== 1) {
      recoveryRequired('proposal-reversal-without-acceptance', stage);
    }
    if (reversedRows[0]!.versionNumber !== acceptedRows[0]!.versionNumber) {
      recoveryRequired('proposal-reversal-version-mismatch', stage);
    }
  }
  const terminal = acceptedRows[0] ?? rejectedRows[0];
  if (terminal && deferredRows.some((entry) => entry.versionNumber > terminal.versionNumber)) {
    recoveryRequired('proposal-deferred-after-terminal-version', stage);
  }
  decisions.sort(
    (left, right) =>
      DECISION_PHASE_RANK[left.decision] - DECISION_PHASE_RANK[right.decision] ||
      left.versionNumber - right.versionNumber ||
      compareCodeUnits(left.decidedAt, right.decidedAt) ||
      compareCodeUnits(left.decisionId, right.decisionId)
  );
  return {
    proposalId,
    knowledgeBaseId: first.knowledgeBaseId,
    kind: first.kind,
    versions,
    latestVersion: versions[versions.length - 1]!,
    decisions,
    status: deriveProposalStatus(decisions),
  };
}

/** Verifies A-KNW-11 acceptance Audits for one Proposal so damage stays isolated to that Proposal. */
function verifyProposalAcceptedAuditsInTx(
  tx: StorageReadTx,
  workspaceId: string | null,
  proposalState: NotebookProposalState,
  stage: string
): void {
  const accepted = proposalState.decisions.find((entry) => entry.decision === 'accepted');
  if (!accepted) return;
  if (!accepted.publishedRevision) {
    recoveryRequired('accepted-proposal-missing-published-revision', stage);
  }
  const actor: ActorRef = { kind: 'user', id: accepted.actorId };
  const decideAudit = requireExactAuditRow(tx, {
    workspaceId,
    requestId: accepted.requestId,
    action: 'knowledge.proposal.decide',
    resource: `knowledge-proposal:${proposalState.proposalId}`,
    resourceRevision: accepted.versionNumber,
    actor,
    stage,
  });
  const admitAudit = requireExactAuditRow(tx, {
    workspaceId,
    requestId: accepted.requestId,
    action: 'knowledge.notebook.admit',
    resource: `knowledge-notebook:${accepted.publishedRevision}`,
    actor,
    stage,
  });
  if (
    decideAudit.created_at !== accepted.decidedAt ||
    admitAudit.created_at !== accepted.decidedAt
  ) {
    recoveryRequired('accepted-proposal-audit-time-mismatch', stage);
  }
}

/** Reads one Proposal with all its versions and decisions strictly; throws `recovery_required` on corruption. */
export function readNotebookProposalInTx(
  tx: StorageReadTx,
  proposalId: string,
  scopeKind: NotebookStorageScopeKind,
  stage = 'read',
  workspaceId?: string | null
): NotebookProposalState | null {
  const versionRows = tx.all<RawProposalRow>(
    `SELECT proposal_id, version_number, knowledge_base_id, actor_json, request_id,
            base_revision, proposed_revision, kind, schema_version, created_at
     FROM notebook_proposals
     WHERE proposal_id = ?
     ORDER BY version_number`,
    proposalId
  );
  const decisionRows = tx.all<RawDecisionRow>(
    `SELECT decision_id, proposal_id, version_number, actor_id, request_id,
            decision, published_revision, schema_version, decided_at
     FROM notebook_decisions
     WHERE proposal_id = ?
     ORDER BY version_number, decided_at, decision_id`,
    proposalId
  );
  if (versionRows.length === 0 && decisionRows.length === 0) return null;
  const state = assembleProposalState(proposalId, versionRows, decisionRows, scopeKind, stage);
  if (workspaceId !== undefined) {
    verifyProposalAcceptedAuditsInTx(tx, workspaceId, state, stage);
  }
  return state;
}

/**
 * Lists all Proposals without letting one damaged Proposal block the rest of the list.
 * Damaged Proposal IDs are returned separately so administrators see recovery-needed items and
 * backup verification refuses them cleanly.
 */
export function listNotebookProposalsInTx(
  tx: StorageReadTx,
  scopeKind: NotebookStorageScopeKind,
  stage = 'read',
  workspaceId?: string | null
): {
  readonly proposals: readonly NotebookProposalState[];
  readonly damagedProposalIds: readonly string[];
} {
  const versionRows = tx.all<RawProposalRow>(
    `SELECT proposal_id, version_number, knowledge_base_id, actor_json, request_id,
            base_revision, proposed_revision, kind, schema_version, created_at
     FROM notebook_proposals
     ORDER BY created_at, proposal_id, version_number`
  );
  const decisionRows = tx.all<RawDecisionRow>(
    `SELECT decision_id, proposal_id, version_number, actor_id, request_id,
            decision, published_revision, schema_version, decided_at
     FROM notebook_decisions
     ORDER BY version_number, decided_at, decision_id`
  );
  const versionsByProposal = new Map<string, RawProposalRow[]>();
  const decisionsByProposal = new Map<string, RawDecisionRow[]>();
  const proposalOrder: string[] = [];
  const seen = new Set<string>();
  for (const row of versionRows) {
    if (!seen.has(row.proposal_id)) {
      seen.add(row.proposal_id);
      proposalOrder.push(row.proposal_id);
    }
    const list = versionsByProposal.get(row.proposal_id) ?? [];
    list.push(row);
    versionsByProposal.set(row.proposal_id, list);
  }
  for (const row of decisionRows) {
    if (!seen.has(row.proposal_id)) {
      seen.add(row.proposal_id);
      proposalOrder.push(row.proposal_id);
    }
    const list = decisionsByProposal.get(row.proposal_id) ?? [];
    list.push(row);
    decisionsByProposal.set(row.proposal_id, list);
  }
  const proposals: NotebookProposalState[] = [];
  const damagedProposalIds: string[] = [];
  for (const proposalId of proposalOrder) {
    try {
      const state = assembleProposalState(
        proposalId,
        versionsByProposal.get(proposalId) ?? [],
        decisionsByProposal.get(proposalId) ?? [],
        scopeKind,
        stage
      );
      if (workspaceId !== undefined) {
        verifyProposalAcceptedAuditsInTx(tx, workspaceId, state, stage);
      }
      proposals.push(state);
    } catch (error: unknown) {
      if (error instanceof StorageOperationRefusalError && error.code === 'recovery_required') {
        damagedProposalIds.push(proposalId);
      } else {
        throw error;
      }
    }
  }
  return { proposals, damagedProposalIds };
}

/** Reads forgotten (User) or masked (Workspace/Server) page records strictly. */
export function readNotebookSuppressionsInTx(
  tx: StorageReadTx,
  scopeKind: NotebookStorageScopeKind,
  options?: { readonly activeOnly?: boolean; readonly stage?: string }
): NotebookSuppressionRecord[] {
  const activeOnly = options?.activeOnly ?? true;
  const stage = options?.stage ?? 'read';
  const rows = tx.all<RawSuppressionRow>(
    activeOnly
      ? `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                source_references_json, actor_id, request_id, reason, created_at,
                lifted_at, lifted_by, lifted_request_id, schema_version
         FROM notebook_suppressions
         WHERE lifted_at IS NULL
         ORDER BY created_at, suppression_id`
      : `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                source_references_json, actor_id, request_id, reason, created_at,
                lifted_at, lifted_by, lifted_request_id, schema_version
         FROM notebook_suppressions
         ORDER BY created_at, suppression_id`
  );
  return rows.map((row) => decodeNotebookSuppressionRow(row, scopeKind, stage));
}

function casUpdateHeadInTx(
  tx: StorageWriteTx,
  expected: NotebookHeadRecord,
  next: NotebookHeadRecord
): void {
  if (expected.knowledgeBaseId !== next.knowledgeBaseId) {
    invalidRequest('head-kb-mismatch', 'apply');
  }
  const current = readSingleNotebookHeadInTx(tx, expected.knowledgeBaseId, 'apply');
  if (!current || current.notebookCommit !== expected.notebookCommit) {
    conflictRefusal('head-cas', 'apply');
  }
  const result = tx.run(
    `UPDATE notebook_heads
     SET notebook_commit = ?
     WHERE knowledge_base_id = ? AND notebook_commit = ? AND schema_version = 1`,
    next.notebookCommit,
    expected.knowledgeBaseId,
    expected.notebookCommit
  );
  if (result.changes !== 1) {
    conflictRefusal('head-cas-update', 'apply');
  }
}

function verifyExpiredOrPrunedReceiptInTx(
  tx: StorageReadTx,
  input: {
    readonly commitTimestamp: string;
    readonly expiredReceipt: StoredIdempotencyReceipt | null;
    readonly expectedResponseId: string;
    readonly expectedInputDigest?: string | undefined;
    readonly checkPrefix: string;
  }
): void {
  const commitMs = Date.parse(input.commitTimestamp);
  if (!Number.isFinite(commitMs)) {
    recoveryRequired(`${input.checkPrefix}-invalid-commit-time`, 'replay');
  }
  if (input.expiredReceipt !== null) {
    if (
      input.expiredReceipt.responseId !== input.expectedResponseId ||
      (input.expectedInputDigest !== undefined &&
        `sha256:${input.expiredReceipt.inputHash}` !== input.expectedInputDigest)
    ) {
      recoveryRequired(`${input.checkPrefix}-expired-receipt-contradiction`, 'replay');
    }
    return;
  }
  const expiresMs = commitMs + DEFAULT_IDEMPOTENCY_TTL_MS;
  if (Date.now() < expiresMs) {
    recoveryRequired(`${input.checkPrefix}-live-receipt-missing`, 'replay');
  }
  const horizon = tx.get<{ readonly pruned_through_ms: number }>(
    'SELECT pruned_through_ms FROM receipt_prune_horizon WHERE id = 1'
  );
  if (horizon && horizon.pruned_through_ms < expiresMs) {
    recoveryRequired(`${input.checkPrefix}-receipt-missing-before-prune-horizon`, 'replay');
  }
}

function parseStoredActorStrict(rawJson: string | null, stage: string): ActorRef {
  if (!rawJson) recoveryRequired('missing-audit-actor', stage);
  try {
    const parsed = ActorRefSchema.safeParse(JSON.parse(rawJson));
    if (!parsed.success) recoveryRequired('invalid-audit-actor', stage);
    return parsed.data;
  } catch (error: unknown) {
    if (error instanceof StorageOperationRefusalError) throw error;
    recoveryRequired('invalid-audit-actor', stage, error);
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
  if (!rawJson) recoveryRequired('missing-notebook-admission', stage);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    recoveryRequired('invalid-notebook-admission', stage, error);
  }
  const checked = NotebookAdmissionRetainedV1Schema.safeParse(parsed);
  if (!checked.success) recoveryRequired('invalid-notebook-admission', stage);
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
    recoveryRequired('notebook-admission-mismatch', stage);
  }
  return admission;
}

function queryAuditRows(
  tx: StorageReadTx,
  workspaceId: string | null,
  requestId: string,
  actions: readonly string[]
): RawAuditEvidenceRow[] {
  const placeholders = actions.map(() => '?').join(', ');
  if (workspaceId === null) {
    return tx.all<RawAuditEvidenceRow>(
      `SELECT action, resource, resource_revision, actor_json, notebook_admission_json, created_at
       FROM audit_events
       WHERE workspace_id IS NULL AND request_id = ? AND outcome = 'succeeded'
         AND action IN (${placeholders})`,
      requestId,
      ...actions
    );
  }
  return tx.all<RawAuditEvidenceRow>(
    `SELECT action, resource, resource_revision, actor_json, notebook_admission_json, created_at
     FROM audit_events
     WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'
       AND action IN (${placeholders})`,
    workspaceId,
    requestId,
    ...actions
  );
}

function requireExactAuditRow(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string | null;
    readonly requestId: string;
    readonly action: string;
    readonly resource: string;
    readonly resourceRevision?: number | null | undefined;
    readonly actor: ActorRef;
    readonly stage?: string;
  }
): RawAuditEvidenceRow {
  const stage = input.stage ?? 'project';
  const rows = queryAuditRows(tx, input.workspaceId, input.requestId, [input.action]);
  const matching = rows.filter(
    (row) =>
      row.resource === input.resource &&
      (input.resourceRevision === undefined || row.resource_revision === input.resourceRevision) &&
      isDeepStrictEqual(parseStoredActorStrict(row.actor_json, stage), input.actor)
  );
  if (matching.length !== 1) {
    recoveryRequired(`missing-audit-${input.action}`, stage);
  }
  return matching[0]!;
}

/**
 * Notebook head and prior-admission checks. They name their index, because the planner of SQLite
 * can prefer `audit_events_workspace_idx`, which reads every Audit event of the Workspace.
 */
export const NOTEBOOK_ADMISSION_AUDIT_QUERIES = {
  headNullWorkspace: `SELECT 1 AS ok FROM audit_events INDEXED BY audit_events_notebook_admit_candidate_idx
     WHERE action = 'knowledge.notebook.admit'
       AND workspace_id IS NULL
       AND json_extract(notebook_admission_json, '$.candidateRevision') = ?
       AND outcome = 'succeeded'
       AND (resource = ? OR resource GLOB 'knowledge-source:*')
     LIMIT 1`,
  headWorkspace: `SELECT 1 AS ok FROM audit_events INDEXED BY audit_events_notebook_admit_candidate_idx
     WHERE action = 'knowledge.notebook.admit'
       AND workspace_id = ?
       AND json_extract(notebook_admission_json, '$.candidateRevision') = ?
       AND outcome = 'succeeded'
       AND (resource = ? OR resource GLOB 'knowledge-source:*')
     LIMIT 1`,
  priorNullWorkspace: `SELECT 1 AS ok FROM audit_events INDEXED BY audit_events_notebook_admit_candidate_idx
     WHERE action = 'knowledge.notebook.admit'
       AND workspace_id IS NULL
       AND outcome = 'succeeded'
     LIMIT 1`,
  priorWorkspace: `SELECT 1 AS ok FROM audit_events INDEXED BY audit_events_notebook_admit_candidate_idx
     WHERE action = 'knowledge.notebook.admit'
       AND workspace_id = ?
       AND outcome = 'succeeded'
     LIMIT 1`,
} as const;

/** Indexed check that the current published head has its `knowledge.notebook.admit` Audit. */
function hasHeadAdmissionAuditInTx(
  tx: StorageReadTx,
  workspaceId: string | null,
  notebookCommit: string
): boolean {
  const resource = `knowledge-notebook:${notebookCommit}`;
  const row =
    workspaceId === null
      ? tx.get<{ readonly ok: number }>(
          NOTEBOOK_ADMISSION_AUDIT_QUERIES.headNullWorkspace,
          notebookCommit,
          resource
        )
      : tx.get<{ readonly ok: number }>(
          NOTEBOOK_ADMISSION_AUDIT_QUERIES.headWorkspace,
          workspaceId,
          notebookCommit,
          resource
        );
  return row !== undefined;
}

/** Single shared verification that admission, completion, and notebook admission payload agree. */
function verifyAdmissionAuditPairInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string | null;
    readonly ownerScope: KnowledgeOwnerScope;
    readonly requestId: string;
    readonly actor: ActorRef;
    readonly completionAction: string;
    readonly admitResource: string;
    readonly completionResource: string;
    readonly completionResourceRevision?: number | null | undefined;
    readonly authority: ExpectedAdmissionAuthority;
    readonly candidateRevision?: string | undefined;
    readonly inputDigest?: string | undefined;
    readonly producer: ActorRef;
    readonly completionHasAdmission?: boolean | undefined;
    readonly stage: string;
  }
): { readonly admission: KnowledgeNotebookAdmission; readonly createdAt: string } {
  const admitRow = requireExactAuditRow(tx, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    action: 'knowledge.notebook.admit',
    resource: input.admitResource,
    actor: input.actor,
    stage: input.stage,
  });
  const completionRow = requireExactAuditRow(tx, {
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    action: input.completionAction,
    resource: input.completionResource,
    ...(input.completionResourceRevision !== undefined
      ? { resourceRevision: input.completionResourceRevision }
      : {}),
    actor: input.actor,
    stage: input.stage,
  });
  const expected = {
    ownerScope: input.ownerScope,
    requestId: input.requestId,
    authority: input.authority,
    candidateRevision: input.candidateRevision,
    inputDigest: input.inputDigest,
    producer: input.producer,
  };
  const admitParsed = parseVerifiedNotebookAdmission(
    admitRow.notebook_admission_json,
    expected,
    input.stage
  );
  if (input.completionHasAdmission !== false) {
    const completionParsed = parseVerifiedNotebookAdmission(
      completionRow.notebook_admission_json,
      expected,
      input.stage
    );
    if (!isDeepStrictEqual(admitParsed, completionParsed)) {
      recoveryRequired('notebook-admission-disagreement', input.stage);
    }
  }
  return { admission: admitParsed, createdAt: admitRow.created_at };
}

function hasPriorAdmissionAuditInTx(tx: StorageReadTx, workspaceId: string | null): boolean {
  const row =
    workspaceId === null
      ? tx.get<{ readonly ok: number }>(NOTEBOOK_ADMISSION_AUDIT_QUERIES.priorNullWorkspace)
      : tx.get<{ readonly ok: number }>(
          NOTEBOOK_ADMISSION_AUDIT_QUERIES.priorWorkspace,
          workspaceId
        );
  return row !== undefined;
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

function assertWorkspaceSourceOriginInTx(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller,
  originatingThreadId?: string | null,
  originatingTurnId?: string | null
): void {
  if (originatingThreadId) {
    const vis = checkThreadVisibilityInTx(tx, workspaceId, originatingThreadId, caller);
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
  if (originatingTurnId) {
    const turnRow = tx.get<{ readonly id: string; readonly thread_id: string }>(
      'SELECT id, thread_id FROM control_turns WHERE id = ?',
      originatingTurnId
    );
    if (!turnRow) {
      throw new StorageOperationRefusalError('not_found', {
        owner: 'Knowledge',
        check: 'source-origin-turn',
        stage: 'apply',
      });
    }
    if (originatingThreadId && turnRow.thread_id !== originatingThreadId) {
      invalidRequest('source-origin-turn-thread-mismatch', 'apply');
    }
    const vis = checkThreadVisibilityInTx(tx, workspaceId, turnRow.thread_id, caller);
    if (!vis.exists || !vis.readable) {
      throw new StorageOperationRefusalError(WORKSPACE_ACCESS_DENIED.code, {
        owner: 'Knowledge',
        check: 'source-origin-turn-thread',
        stage: 'apply',
      });
    }
  }
}

type ScopeFields<S extends NotebookStorageScopeKind> = S extends 'workspace'
  ? { readonly workspaceId: string }
  : S extends 'user'
    ? { readonly userId: string }
    : Record<never, never>;

export type NotebookReadInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly knowledgeBaseId?: string | undefined;
  readonly proposalId?: string | undefined;
  readonly includeProposals?: boolean | undefined;
  readonly includeAllSuppressions?: boolean | undefined;
  readonly includeAuditEvidence?: boolean | undefined;
  readonly checkThreadIds?: readonly string[] | undefined;
  readonly checkTurnIds?: readonly string[] | undefined;
  readonly checkItemIds?: readonly string[] | undefined;
};

export interface NotebookReadOutput {
  readonly head: NotebookHeadRecord | null;
  readonly proposal: NotebookProposalState | null;
  readonly proposals: readonly NotebookProposalState[];
  readonly damagedProposalIds: readonly string[];
  readonly suppressions: readonly NotebookSuppressionRecord[];
  readonly hasPriorAdmissionAudit: boolean;
  readonly captures: readonly (string | null)[];
  readonly threads: Readonly<Record<string, KnowledgeThreadVisibility>>;
  readonly turns: Readonly<Record<string, KnowledgeTurnVisibility>>;
  readonly items: Readonly<Record<string, KnowledgeItemVisibility>>;
}

export type NotebookInitializeInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly head: NotebookHeadRecord;
  readonly audits: readonly KernelAuditEvent[];
};

export interface NotebookInitializeOutput {
  readonly head: NotebookHeadRecord;
  readonly initialized: boolean;
}

export type NotebookPublishInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly commandName: NotebookPublishCommand;
  readonly responseKind:
    | 'knowledge_notebook_revision'
    | 'knowledge_source'
    | 'knowledge_schema_report';
  readonly responseId?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly reportDigest?: string | undefined;
  readonly committedRevision?: string | undefined;
  readonly authority: ExpectedAdmissionAuthority;
  readonly expectedHead?: NotebookHeadRecord | null | undefined;
  readonly nextHead?: NotebookHeadRecord | undefined;
  readonly originatingThreadId?: string | null | undefined;
  readonly originatingTurnId?: string | null | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly audits?: readonly KernelAuditEvent[] | undefined;
};

export interface NotebookPublishOutput {
  readonly responseId: string;
  readonly head: NotebookHeadRecord;
  readonly notebookRevision: string;
  readonly baseRevision: string | null;
  readonly sourceReferences: readonly string[];
  readonly sourceId?: string | undefined;
  readonly reportDigest?: string | undefined;
}

export type NotebookProposalDraftInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: KernelAuditEvent['delegatedBy'];
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly knowledgeBaseId?: string | undefined;
  readonly baseRevision?: string | undefined;
  readonly proposedRevision?: string | undefined;
  readonly kind: 'edit' | 'forget';
  readonly requireHeadMatchesBase: boolean;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly summary?: string | undefined;
};

export interface NotebookProposalDraftOutput {
  readonly responseId: string;
  readonly proposalState: NotebookProposalState;
  readonly version: NotebookProposalVersionRecord;
  readonly head: NotebookHeadRecord;
}

export type NotebookProposalDecideInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: Extract<ActorRef, { readonly kind: 'user' }>;
  readonly delegatedBy?: KernelAuditEvent['delegatedBy'];
  readonly proposalId: string;
  readonly versionNumber: number;
  readonly baseRevision: string;
  readonly proposedRevision: string;
  readonly decision: 'accepted' | 'rejected' | 'deferred';
  readonly expectedHeadRevision?: string | undefined;
  readonly publishedRevision?: string | undefined;
  readonly decidedRevision?: string | undefined;
  readonly sourceReferences?: readonly string[] | undefined;
  /** For accepting a User Memory `kind = 'forget'` Proposal: atomic suppression rows. */
  readonly suppressPages?: readonly NotebookSuppressionPageInput[] | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
};

export interface NotebookProposalDecideOutput {
  readonly decision: NotebookDecisionRecord;
  readonly proposalState: NotebookProposalState;
  readonly head: NotebookHeadRecord | null;
  readonly admittedProducer?: ActorRef | undefined;
  readonly sourceReferences: readonly string[];
}

export type NotebookProposalReverseInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: Extract<ActorRef, { readonly kind: 'user' }>;
  readonly delegatedBy?: KernelAuditEvent['delegatedBy'];
  readonly proposalId: string;
  readonly expectedHeadRevision?: string | undefined;
  readonly publishedRevision?: string | undefined;
  readonly sourceReferences?: readonly string[] | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
};

export interface NotebookProposalReverseOutput {
  readonly decision: NotebookDecisionRecord;
  readonly proposalState: NotebookProposalState;
  readonly head: NotebookHeadRecord;
  readonly notebookRevision: string;
  readonly baseRevision: string | null;
  readonly sourceReferences: readonly string[];
}

export interface NotebookSuppressionPageInput {
  readonly pageId: string;
  readonly lastRevision: string;
  readonly pageDigest: string;
  readonly sourceReferences: readonly string[];
}

export type NotebookSuppressPagesInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: Extract<ActorRef, { readonly kind: 'user' }>;
  readonly delegatedBy?: KernelAuditEvent['delegatedBy'];
  readonly responseId?: string | undefined;
  readonly reason?: string | null | undefined;
  readonly pages?: readonly NotebookSuppressionPageInput[] | undefined;
  readonly expectedHead?: NotebookHeadRecord | undefined;
  readonly nextHead?: NotebookHeadRecord | undefined;
  readonly semanticInput: Readonly<Record<string, unknown>>;
};

export interface NotebookSuppressPagesOutput {
  readonly responseId: string;
  readonly head: NotebookHeadRecord;
  readonly suppressions: readonly NotebookSuppressionRecord[];
  readonly notebookRevision: string;
}

export type NotebookLiftSuppressionsInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: Extract<ActorRef, { readonly kind: 'user' }>;
  readonly delegatedBy?: KernelAuditEvent['delegatedBy'];
  readonly pageIds: readonly string[];
  readonly semanticInput: Readonly<Record<string, unknown>>;
};

export interface NotebookLiftSuppressionsOutput {
  readonly responseId: string;
  readonly lifted: readonly NotebookSuppressionRecord[];
}

export type NotebookMaintenanceEffectInput<S extends NotebookStorageScopeKind> = ScopeFields<S> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
};

interface ScopeConfig<S extends NotebookStorageScopeKind> {
  readonly scopeKind: S;
  readonly opPrefix: string;
  readonly scopeLabel: string;
  readonly parseScope: (record: Record<string, unknown>) => ScopeFields<S>;
  readonly ownerScopeOf: (input: ScopeFields<S>) => KnowledgeOwnerScope;
  readonly auditWorkspaceIdOf: (input: ScopeFields<S>) => string | null;
  readonly receiptScopeOf: (input: ScopeFields<S>) => Readonly<Record<string, unknown>>;
  readonly bindSubject: (input: ScopeFields<S>) => string;
  readonly authorize: (
    ctx: StorageReadContext,
    input: ScopeFields<S> & { readonly caller: StorageCaller }
  ) => ReturnType<typeof authorizeServerCaller>;
}

const SuppressionPageInputSchema = z.strictObject({
  pageId: z.string().min(1),
  lastRevision: KnowledgeNotebookRevisionSchema,
  pageDigest: Sha256DigestSchema,
  sourceReferences: z.array(z.string().min(1)),
});

const HumanActorSchema = z.strictObject({
  kind: z.literal('user'),
  id: UserIdSchema,
  responsibleUserId: UserIdSchema.nullable().optional(),
});

function createNotebookStorageOps<S extends NotebookStorageScopeKind>(config: ScopeConfig<S>) {
  const { scopeKind, opPrefix, scopeLabel } = config;
  const families = [scopeKind] as const;

  const validateAuditsForScope = (
    workspaceId: string | null,
    audits: readonly KernelAuditEvent[]
  ): void => {
    for (const event of audits) {
      if (event.workspaceId !== workspaceId) {
        invalidRequest('audit-scope-mismatch', 'validate');
      }
    }
  };

  const verifyPublishAuditPair = (
    tx: StorageReadTx,
    input: NotebookPublishInput<S>,
    responseId: string,
    stage: string,
    expectedInputDigest = semanticInputDigest(input.semanticInput)
  ): {
    readonly admission: KnowledgeNotebookAdmission;
    readonly admitCreatedAt: string;
  } => {
    const workspaceId = config.auditWorkspaceIdOf(input);
    const ownerScope = config.ownerScopeOf(input);
    if (input.commandName === 'knowledge.schema.apply') {
      const admitRows = queryAuditRows(tx, workspaceId, input.requestId, [
        'knowledge.notebook.admit',
      ]).filter((row) =>
        isDeepStrictEqual(parseStoredActorStrict(row.actor_json, stage), input.actor)
      );
      if (admitRows.length !== 1 || !admitRows[0]!.resource) {
        recoveryRequired('missing-schema-admit-audit', stage);
      }
      const { admission, createdAt } = verifyAdmissionAuditPairInTx(tx, {
        workspaceId,
        ownerScope,
        requestId: input.requestId,
        actor: input.actor,
        completionAction: 'knowledge.schema.apply',
        admitResource: admitRows[0]!.resource,
        completionResource: `${SCHEMA_REPORT_RESOURCE}${responseId}`,
        authority: input.authority,
        inputDigest: expectedInputDigest,
        producer: input.actor,
        completionHasAdmission: false,
        stage,
      });
      if (admitRows[0]!.resource !== `knowledge-notebook:${admission.candidateRevision}`) {
        recoveryRequired('schema-admit-resource-mismatch', stage);
      }
      return { admission, admitCreatedAt: createdAt };
    }

    const resource =
      input.responseKind === 'knowledge_source'
        ? `knowledge-source:${responseId}`
        : `knowledge-notebook:${responseId}`;
    const { admission, createdAt } = verifyAdmissionAuditPairInTx(tx, {
      workspaceId,
      ownerScope,
      requestId: input.requestId,
      actor: input.actor,
      completionAction: input.commandName,
      admitResource: resource,
      completionResource: resource,
      authority: input.authority,
      candidateRevision:
        input.responseKind === 'knowledge_notebook_revision' ? responseId : undefined,
      inputDigest: expectedInputDigest,
      producer: input.actor,
      stage,
    });
    return { admission, admitCreatedAt: createdAt };
  };

  return {
    read: {
      kind: 'read' as const,
      op: `${opPrefix}.read`,
      families,
      validateInput: (payload: unknown): NotebookReadInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            knowledgeBaseId: KnowledgeBaseIdSchema.optional(),
            proposalId: ProposalIdSchema.optional(),
            includeProposals: z.boolean().optional(),
            includeAllSuppressions: z.boolean().optional(),
            includeAuditEvidence: z.boolean().optional(),
            checkThreadIds: z.array(z.string().min(1)).max(256).optional(),
            checkTurnIds: z.array(z.string().min(1)).max(256).optional(),
            checkItemIds: z.array(z.string().min(1)).max(256).optional(),
          })
          .safeParse({
            knowledgeBaseId: record.knowledgeBaseId,
            proposalId: record.proposalId,
            includeProposals: record.includeProposals,
            includeAllSuppressions: record.includeAllSuppressions,
            includeAuditEvidence: record.includeAuditEvidence,
            checkThreadIds: record.checkThreadIds,
            checkTurnIds: record.checkTurnIds,
            checkItemIds: record.checkItemIds,
          });
        if (!parsed.success) invalidRequest('notebook-read-payload');
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookReadInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookReadInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookReadOutput,
      handler: (ctx: StorageReadContext, input: NotebookReadInput<S>): NotebookReadOutput => {
        const workspaceId = config.auditWorkspaceIdOf(input);
        const head = readSingleNotebookHeadInTx(ctx.tx, input.knowledgeBaseId, 'read');
        const proposal = input.proposalId
          ? readNotebookProposalInTx(ctx.tx, input.proposalId, scopeKind, 'read', workspaceId)
          : null;
        const listed = input.includeProposals
          ? listNotebookProposalsInTx(ctx.tx, scopeKind, 'read', workspaceId)
          : { proposals: [], damagedProposalIds: [] };
        const suppressions = readNotebookSuppressionsInTx(ctx.tx, scopeKind, {
          activeOnly: !input.includeAllSuppressions,
          stage: 'read',
        });
        const hasPriorAdmissionAudit =
          head === null ? hasPriorAdmissionAuditInTx(ctx.tx, workspaceId) : true;

        let captures: (string | null)[] = [];
        if (input.includeAuditEvidence) {
          if (head && !hasHeadAdmissionAuditInTx(ctx.tx, workspaceId, head.notebookCommit)) {
            recoveryRequired('head-missing-admission-audit', 'read');
          }
          captures = (
            workspaceId === null
              ? ctx.tx.all<{ readonly resource: string | null }>(
                  `SELECT resource FROM audit_events
                   WHERE workspace_id IS NULL AND action = 'knowledge.source.register' AND outcome = 'succeeded'`
                )
              : ctx.tx.all<{ readonly resource: string | null }>(
                  `SELECT resource FROM audit_events
                   WHERE workspace_id = ? AND action = 'knowledge.source.register' AND outcome = 'succeeded'`,
                  workspaceId
                )
          ).map((row) => row.resource);
        }

        const threads: Record<string, KnowledgeThreadVisibility> = {};
        const turns: Record<string, KnowledgeTurnVisibility> = {};
        const items: Record<string, KnowledgeItemVisibility> = {};
        if (scopeKind === 'workspace' && workspaceId !== null) {
          for (const threadId of input.checkThreadIds ?? []) {
            threads[threadId] = checkThreadVisibilityInTx(
              ctx.tx,
              workspaceId,
              threadId,
              input.caller
            );
          }
          const isCompletedWorkerTurnRow = (status: string, recordJson: string): boolean => {
            if (status !== 'Completed') return false;
            try {
              const parsed = JSON.parse(recordJson) as { readonly internalExecution?: unknown };
              return parsed.internalExecution === undefined;
            } catch {
              return false;
            }
          };
          for (const turnId of input.checkTurnIds ?? []) {
            const turnRow = ctx.tx.get<{
              readonly id: string;
              readonly thread_id: string;
              readonly status: string;
              readonly record_json: string;
            }>('SELECT id, thread_id, status, record_json FROM control_turns WHERE id = ?', turnId);
            if (!turnRow) {
              turns[turnId] = { exists: false, threadId: null, readable: false };
            } else {
              const vis = checkThreadVisibilityInTx(
                ctx.tx,
                workspaceId,
                turnRow.thread_id,
                input.caller
              );
              const readable = vis.exists && vis.readable;
              turns[turnId] = {
                exists: true,
                threadId: turnRow.thread_id,
                readable,
                isCompletedWorkerTurn:
                  readable && isCompletedWorkerTurnRow(turnRow.status, turnRow.record_json),
              };
            }
          }
          for (const itemId of input.checkItemIds ?? []) {
            const itemRow = ctx.tx.get<{
              readonly id: string;
              readonly turn_id: string;
              readonly thread_id: string;
              readonly status: string;
              readonly record_json: string;
            }>(
              `SELECT e.id, e.turn_id, t.thread_id, t.status, t.record_json
               FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
               WHERE e.kind = 'item' AND e.is_current = 1 AND e.id = ?`,
              itemId
            );
            if (!itemRow) {
              items[itemId] = { exists: false, threadId: null, turnId: null, readable: false };
            } else {
              const vis = checkThreadVisibilityInTx(
                ctx.tx,
                workspaceId,
                itemRow.thread_id,
                input.caller
              );
              const readable = vis.exists && vis.readable;
              items[itemId] = {
                exists: true,
                threadId: itemRow.thread_id,
                turnId: itemRow.turn_id,
                readable,
                isCompletedWorkerTurn:
                  readable && isCompletedWorkerTurnRow(itemRow.status, itemRow.record_json),
              };
            }
          }
        }

        return {
          head,
          proposal,
          proposals: listed.proposals,
          damagedProposalIds: listed.damagedProposalIds,
          suppressions,
          hasPriorAdmissionAudit,
          captures,
          threads,
          turns,
          items,
        };
      },
    },

    initialize: {
      kind: 'write' as const,
      op: `${opPrefix}.initialize`,
      families,
      validateInput: (payload: unknown): NotebookInitializeInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const headParsed = NotebookHeadRecordSchema.safeParse(record.head);
        const auditsParsed = z.array(KernelAuditEventSchema).min(1).max(8).safeParse(record.audits);
        if (!headParsed.success || !auditsParsed.success) {
          invalidRequest('notebook-initialize-payload');
        }
        validateAuditsForScope(config.auditWorkspaceIdOf(scope), auditsParsed.data);
        return { ...scope, caller, head: headParsed.data, audits: auditsParsed.data };
      },
      bindSubject: (input: NotebookInitializeInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookInitializeInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookInitializeOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookInitializeInput<S>) =>
          input.head.knowledgeBaseId,
        key: (result: NotebookInitializeOutput) => result.head.knowledgeBaseId,
      },
      receipt: { mode: 'none' as const },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookInitializeInput<S>
      ): NotebookInitializeOutput => {
        const existing = readSingleNotebookHeadInTx(ctx.tx, undefined, 'apply');
        if (existing) {
          if (existing.knowledgeBaseId !== input.head.knowledgeBaseId) {
            conflictRefusal('head-init-kb-mismatch', 'apply');
          }
          return { head: existing, initialized: false };
        }
        const workspaceId = config.auditWorkspaceIdOf(input);
        if (hasPriorAdmissionAuditInTx(ctx.tx, workspaceId)) {
          recoveryRequired('head-lost-after-prior-admission', 'apply');
        }
        ctx.tx.run(
          `INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version)
           VALUES (?, ?, 1)`,
          input.head.knowledgeBaseId,
          input.head.notebookCommit
        );
        for (const audit of input.audits) {
          appendAuditEvent(ctx.tx, audit);
        }
        return { head: input.head, initialized: true };
      },
    },

    publish: {
      kind: 'write' as const,
      op: `${opPrefix}.publish`,
      families,
      validateInput: (payload: unknown): NotebookPublishInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: ActorRefSchema,
            commandName: NotebookPublishCommandSchema,
            responseKind: z.enum([
              'knowledge_notebook_revision',
              'knowledge_source',
              'knowledge_schema_report',
            ]),
            responseId: z.string().min(1).optional(),
            sourceId: KnowledgeSourceIdSchema.optional(),
            reportDigest: Sha256DigestSchema.optional(),
            committedRevision: KnowledgeNotebookRevisionSchema.optional(),
            authority: ExpectedAdmissionAuthoritySchema,
            expectedHead: NotebookHeadRecordSchema.nullable().optional(),
            nextHead: NotebookHeadRecordSchema.optional(),
            originatingThreadId: z.string().min(1).nullable().optional(),
            originatingTurnId: z.string().min(1).nullable().optional(),
            semanticInput: z.record(z.string(), z.unknown()),
            audits: z.array(KernelAuditEventSchema).min(1).max(8).optional(),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            commandName: record.commandName,
            responseKind: record.responseKind,
            responseId: record.responseId,
            sourceId: record.sourceId,
            reportDigest: record.reportDigest,
            committedRevision: record.committedRevision,
            authority: record.authority,
            expectedHead: record.expectedHead,
            nextHead: record.nextHead,
            originatingThreadId: record.originatingThreadId,
            originatingTurnId: record.originatingTurnId,
            semanticInput: record.semanticInput,
            audits: record.audits,
          });
        if (!parsed.success) invalidRequest('notebook-publish-payload');
        const data = parsed.data;
        if (
          scopeKind !== 'workspace' &&
          (data.commandName === 'knowledge.schema.apply' ||
            data.commandName === 'knowledge.package.import')
        ) {
          invalidRequest('notebook-publish-command-scope');
        }
        if (data.commandName === 'knowledge.schema.apply' && data.actor.kind !== 'user') {
          invalidRequest('schema-apply-human-only');
        }
        if (
          data.expectedHead &&
          data.nextHead &&
          data.expectedHead.knowledgeBaseId !== data.nextHead.knowledgeBaseId
        ) {
          invalidRequest('notebook-publish-head-kb-mismatch');
        }
        if (
          data.commandName === 'knowledge.schema.apply' &&
          data.expectedHead &&
          data.nextHead &&
          data.expectedHead.notebookCommit === data.nextHead.notebookCommit
        ) {
          invalidRequest('schema-apply-head-must-advance-notebook');
        }
        assertActorIsCaller(data.actor, caller);
        if (data.audits) {
          validateAuditsForScope(config.auditWorkspaceIdOf(scope), data.audits);
        }
        const derivedResponseId =
          data.responseId ??
          (data.responseKind === 'knowledge_source'
            ? data.sourceId
            : data.responseKind === 'knowledge_schema_report'
              ? data.reportDigest
              : (data.committedRevision ?? data.nextHead?.notebookCommit));
        return {
          ...scope,
          ...data,
          caller,
          responseId: derivedResponseId,
        };
      },
      bindSubject: (input: NotebookPublishInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookPublishInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookPublishOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookPublishInput<S>) =>
          input.responseId ?? null,
        key: (result: NotebookPublishOutput) => result.responseId,
        project: (
          tx: StorageReadTx,
          input: NotebookPublishInput<S>,
          source: { readonly receipt: StoredIdempotencyReceipt | null }
        ): NotebookPublishOutput => {
          const responseId = source.receipt?.responseId ?? input.responseId;
          if (!responseId) recoveryRequired('publish-missing-response-id', 'project');
          const { admission } = verifyPublishAuditPair(tx, input, responseId, 'project');
          const head = requireNotebookHeadInTx(tx, input.nextHead?.knowledgeBaseId, 'project');
          return {
            responseId,
            head,
            notebookRevision: admission.candidateRevision,
            baseRevision: admission.baseRevision,
            sourceReferences: admission.sourceReferences,
            ...(input.responseKind === 'knowledge_source' ? { sourceId: responseId } : {}),
            ...(input.responseKind === 'knowledge_schema_report'
              ? { reportDigest: responseId }
              : {}),
          };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'knowledge.notebook.publish',
        allocatedIdField: 'responseId' as const,
        keyFromInput: (input: NotebookPublishInput<S>) => ({
          requestId: input.requestId,
          scope: {
            ...config.receiptScopeOf(input),
            commandName: input.commandName,
            actorId: input.actor.id,
          },
          semanticInput: input.semanticInput,
          responseKind: input.responseKind,
          responseId: input.responseId ?? 'replay-probe',
        }),
        authorizeReplay: (
          ctx: StorageReadContext,
          input: NotebookPublishInput<S>,
          existing: StoredIdempotencyReceipt | null
        ) => {
          const decision = config.authorize(ctx, input);
          if (!decision.allowed || existing === null) return decision;
          verifyPublishAuditPair(
            ctx.tx,
            input,
            existing.responseId,
            'replay',
            `sha256:${existing.inputHash}`
          );
          requireNotebookHeadInTx(ctx.tx, undefined, 'replay');
          return decision;
        },
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookPublishInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const workspaceId = config.auditWorkspaceIdOf(input);
          const ownerScope = config.ownerScopeOf(input);
          const rawRows = queryAuditRows(tx, workspaceId, input.requestId, [
            input.commandName,
            'knowledge.notebook.admit',
          ]);
          const completionRows: RawAuditEvidenceRow[] = [];
          const admitRows: RawAuditEvidenceRow[] = [];
          const corruptPrefix =
            input.responseKind === 'knowledge_source' ? 'knowledge-source:' : 'knowledge-notebook:';

          for (const row of rawRows) {
            const storedActor = parseStoredActorStrict(row.actor_json, 'replay');
            if (!isDeepStrictEqual(storedActor, input.actor)) continue;
            if (row.action === input.commandName) {
              completionRows.push(row);
              continue;
            }
            if (row.action === 'knowledge.notebook.admit') {
              if (!row.notebook_admission_json) {
                if (row.resource?.startsWith(corruptPrefix)) {
                  recoveryRequired('missing-notebook-admission', 'replay');
                }
                continue;
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(row.notebook_admission_json);
              } catch (error: unknown) {
                if (row.resource?.startsWith(corruptPrefix)) {
                  recoveryRequired('invalid-notebook-admission', 'replay', error);
                }
                continue;
              }
              const checked = NotebookAdmissionRetainedV1Schema.safeParse(parsed);
              if (!checked.success) {
                if (row.resource?.startsWith(corruptPrefix)) {
                  recoveryRequired('invalid-notebook-admission', 'replay');
                }
                continue;
              }
              if (isDeepStrictEqual(checked.data.authority, input.authority)) {
                admitRows.push(row);
              }
            }
          }

          if (completionRows.length === 0 && admitRows.length === 0) {
            if (expiredReceipt !== null) {
              recoveryRequired('expired-receipt-without-audit', 'replay');
            }
            return 'never-happened';
          }
          if (completionRows.length !== 1 || admitRows.length !== 1) {
            recoveryRequired('incomplete-prior-audit', 'replay');
          }

          const admitRow = admitRows[0]!;
          const completionRow = completionRows[0]!;
          const expectedBase = {
            ownerScope,
            requestId: input.requestId,
            authority: input.authority,
            producer: input.actor,
          };
          const admitAdmission = parseVerifiedNotebookAdmission(
            admitRow.notebook_admission_json,
            expectedBase,
            'replay'
          );

          let priorResponseId: string;
          if (input.commandName === 'knowledge.schema.apply') {
            if (
              !completionRow.resource?.startsWith(SCHEMA_REPORT_RESOURCE) ||
              admitRow.resource !== `knowledge-notebook:${admitAdmission.candidateRevision}`
            ) {
              recoveryRequired('prior-schema-audit-mismatch', 'replay');
            }
            priorResponseId = completionRow.resource.slice(SCHEMA_REPORT_RESOURCE.length);
          } else {
            const completionAdmission = parseVerifiedNotebookAdmission(
              completionRow.notebook_admission_json,
              expectedBase,
              'replay'
            );
            if (!isDeepStrictEqual(admitAdmission, completionAdmission)) {
              recoveryRequired('notebook-admission-disagreement', 'replay');
            }
            priorResponseId =
              input.responseKind === 'knowledge_source'
                ? (input.sourceId ??
                  (completionRow.resource?.startsWith('knowledge-source:')
                    ? completionRow.resource.slice('knowledge-source:'.length)
                    : ''))
                : admitAdmission.candidateRevision;
            const expectedResource =
              input.responseKind === 'knowledge_source'
                ? `knowledge-source:${priorResponseId}`
                : `knowledge-notebook:${priorResponseId}`;
            if (
              !priorResponseId ||
              admitRow.resource !== expectedResource ||
              completionRow.resource !== expectedResource
            ) {
              recoveryRequired('prior-audit-resource-mismatch', 'replay');
            }
          }

          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: admitRow.created_at,
            expiredReceipt,
            expectedResponseId: priorResponseId,
            expectedInputDigest: admitAdmission.inputDigest,
            checkPrefix: 'publish',
          });
          requireNotebookHeadInTx(tx, undefined, 'replay');
          return admitAdmission.inputDigest === semanticInputDigest(input.semanticInput)
            ? { repeats: priorResponseId }
            : 'key-used';
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookPublishInput<S>
      ): { readonly ok: true } => {
        if (input.expectedHead === undefined || !input.nextHead || !input.audits) {
          invalidRequest('notebook-publish-commit-required', 'apply');
        }
        if (scopeKind === 'workspace') {
          const workspaceId = config.auditWorkspaceIdOf(input)!;
          if (input.originatingThreadId || input.originatingTurnId) {
            assertWorkspaceSourceOriginInTx(
              ctx.tx,
              workspaceId,
              input.caller,
              input.originatingThreadId,
              input.originatingTurnId
            );
          }
        }
        if (input.expectedHead === null) {
          if (readSingleNotebookHeadInTx(ctx.tx, undefined, 'apply') !== null) {
            conflictRefusal('head-already-exists', 'apply');
          }
          if (hasPriorAdmissionAuditInTx(ctx.tx, config.auditWorkspaceIdOf(input))) {
            recoveryRequired('head-lost-after-prior-admission', 'apply');
          }
          ctx.tx.run(
            `INSERT INTO notebook_heads (knowledge_base_id, notebook_commit, schema_version)
             VALUES (?, ?, 1)`,
            input.nextHead.knowledgeBaseId,
            input.nextHead.notebookCommit
          );
        } else {
          casUpdateHeadInTx(ctx.tx, input.expectedHead, input.nextHead);
        }
        for (const audit of input.audits) {
          appendAuditEvent(ctx.tx, audit);
        }
        return { ok: true };
      },
    },

    draftProposal: {
      kind: 'write' as const,
      op: `${opPrefix}.proposal-draft`,
      families,
      validateInput: (payload: unknown): NotebookProposalDraftInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: ActorRefSchema,
            delegatedBy: KernelAuditEventSchema.shape.delegatedBy,
            proposalId: ProposalIdSchema,
            versionNumber: z.number().int().min(1).default(1),
            knowledgeBaseId: KnowledgeBaseIdSchema.optional(),
            baseRevision: KnowledgeNotebookRevisionSchema.optional(),
            proposedRevision: KnowledgeNotebookRevisionSchema.optional(),
            kind: z.enum(['edit', 'forget']).default('edit'),
            requireHeadMatchesBase: z.boolean().default(true),
            semanticInput: z.record(z.string(), z.unknown()),
            summary: z.string().min(1).max(256).optional(),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            ...(record.delegatedBy === undefined ? {} : { delegatedBy: record.delegatedBy }),
            proposalId: record.proposalId,
            versionNumber: record.versionNumber,
            knowledgeBaseId: record.knowledgeBaseId,
            baseRevision: record.baseRevision,
            proposedRevision: record.proposedRevision,
            kind: record.kind,
            requireHeadMatchesBase: record.requireHeadMatchesBase,
            semanticInput: record.semanticInput,
            summary: record.summary,
          });
        if (!parsed.success) invalidRequest('proposal-draft-payload');
        if (scopeKind !== 'user' && parsed.data.kind !== 'edit') {
          invalidRequest('proposal-draft-kind-scope');
        }
        assertActorIsCaller(parsed.data.actor, caller);
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookProposalDraftInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookProposalDraftInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookProposalDraftOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookProposalDraftInput<S>) =>
          `${input.proposalId}:v${input.versionNumber}`,
        key: (result: NotebookProposalDraftOutput) => result.responseId,
        project: (
          tx: StorageReadTx,
          input: NotebookProposalDraftInput<S>,
          source: { readonly receipt: StoredIdempotencyReceipt | null }
        ): NotebookProposalDraftOutput => {
          const proposalState = readNotebookProposalInTx(
            tx,
            input.proposalId,
            scopeKind,
            'project',
            config.auditWorkspaceIdOf(input)
          );
          if (!proposalState) recoveryRequired('proposal-draft-project-missing', 'project');
          const version = proposalState.versions.find(
            (entry) =>
              entry.versionNumber === input.versionNumber && entry.requestId === input.requestId
          );
          if (!version || !isDeepStrictEqual(version.actor, input.actor)) {
            recoveryRequired('proposal-draft-project-version-missing', 'project');
          }
          const expectedId = `${version.proposalId}:v${version.versionNumber}`;
          if (source.receipt && source.receipt.responseId !== expectedId) {
            recoveryRequired('proposal-draft-project-receipt-mismatch', 'project');
          }
          requireExactAuditRow(tx, {
            workspaceId: config.auditWorkspaceIdOf(input),
            requestId: input.requestId,
            action: 'knowledge.proposal.draft',
            resource: `knowledge-proposal:${input.proposalId}`,
            resourceRevision: version.versionNumber,
            actor: input.actor,
            stage: 'project',
          });
          const head = requireNotebookHeadInTx(tx, version.knowledgeBaseId, 'project');
          return {
            responseId: expectedId,
            proposalState,
            version,
            head,
          };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'knowledge.proposal.draft',
        keyFromInput: (input: NotebookProposalDraftInput<S>) => ({
          requestId: input.requestId,
          scope: {
            ...config.receiptScopeOf(input),
            proposalId: input.proposalId,
            actor: input.actor,
          },
          semanticInput: input.semanticInput,
          responseKind: 'knowledge_proposal',
          responseId: `${input.proposalId}:v${input.versionNumber}`,
        }),
        authorizeReplay: (
          ctx: StorageReadContext,
          input: NotebookProposalDraftInput<S>,
          existing: StoredIdempotencyReceipt | null
        ) => {
          const decision = config.authorize(ctx, input);
          if (!decision.allowed || existing === null) return decision;
          const proposalState = readNotebookProposalInTx(
            ctx.tx,
            input.proposalId,
            scopeKind,
            'replay',
            config.auditWorkspaceIdOf(input)
          );
          const version = proposalState?.versions.find(
            (entry) =>
              `${entry.proposalId}:v${entry.versionNumber}` === existing.responseId &&
              entry.requestId === input.requestId
          );
          if (!proposalState || !version || !isDeepStrictEqual(version.actor, input.actor)) {
            recoveryRequired('proposal-draft-live-receipt-missing', 'replay');
          }
          if (version.createdAt !== existing.createdAt) {
            recoveryRequired('proposal-draft-live-receipt-time-mismatch', 'replay');
          }
          requireExactAuditRow(ctx.tx, {
            workspaceId: config.auditWorkspaceIdOf(input),
            requestId: input.requestId,
            action: 'knowledge.proposal.draft',
            resource: `knowledge-proposal:${input.proposalId}`,
            resourceRevision: version.versionNumber,
            actor: input.actor,
            stage: 'replay',
          });
          return decision;
        },
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookProposalDraftInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const workspaceId = config.auditWorkspaceIdOf(input);
          const proposalState = readNotebookProposalInTx(
            tx,
            input.proposalId,
            scopeKind,
            'replay',
            workspaceId
          );
          const version = proposalState?.versions.find(
            (entry) => entry.requestId === input.requestId
          );
          if (!version) {
            const orphanAudit = queryAuditRows(tx, workspaceId, input.requestId, [
              'knowledge.proposal.draft',
            ]).find(
              (row) =>
                row.resource === `knowledge-proposal:${input.proposalId}` &&
                isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'replay'), input.actor)
            );
            if (orphanAudit || expiredReceipt !== null) {
              recoveryRequired('proposal-draft-expired-without-row', 'replay');
            }
            return 'never-happened';
          }
          if (!isDeepStrictEqual(version.actor, input.actor)) {
            return 'key-used';
          }
          requireExactAuditRow(tx, {
            workspaceId,
            requestId: input.requestId,
            action: 'knowledge.proposal.draft',
            resource: `knowledge-proposal:${input.proposalId}`,
            resourceRevision: version.versionNumber,
            actor: input.actor,
            stage: 'replay',
          });
          const expectedResponseId = `${version.proposalId}:v${version.versionNumber}`;
          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: version.createdAt,
            expiredReceipt,
            expectedResponseId,
            checkPrefix: 'proposal-draft',
          });
          const currentDigest = semanticInputDigest(input.semanticInput);
          if (expiredReceipt !== null) {
            return `sha256:${expiredReceipt.inputHash}` === currentDigest
              ? { repeats: expectedResponseId }
              : 'key-used';
          }
          if (
            version.versionNumber !== input.versionNumber ||
            version.kind !== input.kind ||
            (input.baseRevision !== undefined && version.baseRevision !== input.baseRevision) ||
            (input.proposedRevision !== undefined &&
              version.proposedRevision !== input.proposedRevision)
          ) {
            return 'key-used';
          }
          return { repeats: expectedResponseId };
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookProposalDraftInput<S>
      ): { readonly ok: true } => {
        if (!input.knowledgeBaseId || !input.baseRevision || !input.proposedRevision) {
          invalidRequest('proposal-draft-commit-required', 'apply');
        }
        const head = requireNotebookHeadInTx(ctx.tx, input.knowledgeBaseId, 'apply');
        if (input.requireHeadMatchesBase && head.notebookCommit !== input.baseRevision) {
          conflictRefusal('proposal-draft-base-stale', 'apply');
        }
        const existing = readNotebookProposalInTx(
          ctx.tx,
          input.proposalId,
          scopeKind,
          'apply',
          config.auditWorkspaceIdOf(input)
        );
        if (input.versionNumber === 1) {
          if (existing) conflictRefusal('proposal-already-exists', 'apply');
        } else {
          if (!existing) {
            throw new StorageOperationRefusalError('not_found', {
              owner: 'Knowledge',
              check: 'proposal-not-found-for-version',
              stage: 'apply',
            });
          }
          if (
            existing.knowledgeBaseId !== input.knowledgeBaseId ||
            existing.kind !== input.kind ||
            existing.latestVersion.versionNumber + 1 !== input.versionNumber ||
            existing.status === 'accepted' ||
            existing.status === 'rejected' ||
            existing.status === 'reversed'
          ) {
            conflictRefusal('proposal-version-conflict', 'apply');
          }
          if (existing.versions.some((v) => v.proposedRevision === input.proposedRevision)) {
            conflictRefusal('proposal-duplicate-revision', 'apply');
          }
          if (existing.versions.some((v) => v.requestId === input.requestId)) {
            conflictRefusal('proposal-duplicate-request', 'apply');
          }
        }
        ctx.tx.run(
          `INSERT INTO notebook_proposals
             (proposal_id, version_number, knowledge_base_id, actor_json, request_id,
              base_revision, proposed_revision, kind, schema_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          input.proposalId,
          input.versionNumber,
          input.knowledgeBaseId,
          JSON.stringify(input.actor),
          input.requestId,
          input.baseRevision,
          input.proposedRevision,
          input.kind,
          ctx.now
        );
        const ownerScope = config.ownerScopeOf(input);
        const resource = `knowledge-proposal:${input.proposalId}`;
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            auditEventId: notebookAuditEventId({
              ownerScope,
              action: 'knowledge.proposal.draft',
              resource,
              actor: input.actor,
              requestId: input.requestId,
            }),
            workspaceId: config.auditWorkspaceIdOf(input),
            requestId: input.requestId,
            actor: input.actor,
            ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
            category: 'knowledge',
            action: 'knowledge.proposal.draft',
            resource,
            resourceRevision: input.versionNumber,
            outcome: 'succeeded',
            summary: input.summary ?? `${scopeLabel} Proposal drafted.`,
            now: new Date(ctx.now),
          })
        );
        return { ok: true };
      },
    },

    decideProposal: {
      kind: 'write' as const,
      op: `${opPrefix}.proposal-decide`,
      families,
      validateInput: (payload: unknown): NotebookProposalDecideInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: HumanActorSchema,
            delegatedBy: KernelAuditEventSchema.shape.delegatedBy,
            proposalId: ProposalIdSchema,
            versionNumber: z.number().int().min(1),
            baseRevision: KnowledgeNotebookRevisionSchema,
            proposedRevision: KnowledgeNotebookRevisionSchema,
            decision: z.enum(['accepted', 'rejected', 'deferred']),
            expectedHeadRevision: KnowledgeNotebookRevisionSchema.optional(),
            publishedRevision: KnowledgeNotebookRevisionSchema.optional(),
            decidedRevision: KnowledgeNotebookRevisionSchema.optional(),
            sourceReferences: z.array(z.string().min(1)).optional(),
            suppressPages: z
              .array(
                z.strictObject({
                  pageId: z.string().min(1),
                  lastRevision: KnowledgeNotebookRevisionSchema,
                  pageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
                  sourceReferences: z.array(z.string().min(1)),
                })
              )
              .min(1)
              .max(256)
              .optional(),
            semanticInput: z.record(z.string(), z.unknown()),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            ...(record.delegatedBy === undefined ? {} : { delegatedBy: record.delegatedBy }),
            proposalId: record.proposalId,
            versionNumber: record.versionNumber,
            baseRevision: record.baseRevision,
            proposedRevision: record.proposedRevision,
            decision: record.decision,
            expectedHeadRevision: record.expectedHeadRevision,
            publishedRevision: record.publishedRevision,
            decidedRevision: record.decidedRevision,
            sourceReferences: record.sourceReferences,
            suppressPages: record.suppressPages,
            semanticInput: record.semanticInput,
          });
        if (!parsed.success) invalidRequest('proposal-decide-payload');
        if (parsed.data.suppressPages !== undefined && scopeKind !== 'user') {
          invalidRequest('proposal-decide-suppress-pages-user-only');
        }
        assertActorIsCaller(parsed.data.actor, caller);
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookProposalDecideInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookProposalDecideInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookProposalDecideOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookProposalDecideInput<S>) =>
          notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'decide',
            proposalId: input.proposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          }),
        key: (result: NotebookProposalDecideOutput) => result.decision.decisionId,
        project: (
          tx: StorageReadTx,
          input: NotebookProposalDecideInput<S>,
          source: { readonly receipt: StoredIdempotencyReceipt | null }
        ): NotebookProposalDecideOutput => {
          const expectedDecisionId =
            source.receipt?.responseId ??
            notebookDecisionId({
              ownerScope: config.ownerScopeOf(input),
              command: 'decide',
              proposalId: input.proposalId,
              actorId: input.actor.id,
              requestId: input.requestId,
            });
          const workspaceId = config.auditWorkspaceIdOf(input);
          const proposalState = readNotebookProposalInTx(
            tx,
            input.proposalId,
            scopeKind,
            'project',
            workspaceId
          );
          if (!proposalState) recoveryRequired('proposal-decide-project-missing', 'project');
          const decision = proposalState.decisions.find(
            (entry) => entry.decisionId === expectedDecisionId && entry.decision !== 'reversed'
          );
          if (
            !decision ||
            decision.requestId !== input.requestId ||
            decision.actorId !== input.actor.id
          ) {
            recoveryRequired('proposal-decide-project-decision-missing', 'project');
          }
          const version = proposalState.versions.find(
            (entry) => entry.versionNumber === decision.versionNumber
          );
          if (
            !version ||
            decision.versionNumber !== input.versionNumber ||
            decision.decision !== input.decision ||
            version.baseRevision !== input.baseRevision ||
            version.proposedRevision !== input.proposedRevision
          ) {
            recoveryRequired('proposal-decide-project-input-mismatch', 'project');
          }
          let sourceReferences: readonly string[] = [];
          if (decision.decision === 'accepted') {
            if (!decision.publishedRevision) {
              recoveryRequired('proposal-decide-missing-published-revision', 'project');
            }
            const { admission } = verifyAdmissionAuditPairInTx(tx, {
              workspaceId,
              ownerScope: config.ownerScopeOf(input),
              requestId: input.requestId,
              actor: input.actor,
              completionAction: 'knowledge.proposal.decide',
              admitResource: `knowledge-notebook:${decision.publishedRevision}`,
              completionResource: `knowledge-proposal:${input.proposalId}`,
              completionResourceRevision: decision.versionNumber,
              authority: { kind: 'proposal', proposalId: input.proposalId },
              candidateRevision: decision.publishedRevision,
              inputDigest: semanticInputDigest(input.semanticInput),
              producer: version.actor,
              stage: 'project',
            });
            sourceReferences = admission.sourceReferences;
          } else {
            requireExactAuditRow(tx, {
              workspaceId,
              requestId: input.requestId,
              action: 'knowledge.proposal.decide',
              resource: `knowledge-proposal:${input.proposalId}`,
              resourceRevision: decision.versionNumber,
              actor: input.actor,
              stage: 'project',
            });
          }
          const head =
            decision.decision === 'accepted'
              ? requireNotebookHeadInTx(tx, proposalState.knowledgeBaseId, 'project')
              : readSingleNotebookHeadInTx(tx, proposalState.knowledgeBaseId, 'project');
          return {
            decision,
            proposalState,
            head,
            admittedProducer: decision.decision === 'accepted' ? version.actor : undefined,
            sourceReferences,
          };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'knowledge.proposal.decide',
        keyFromInput: (input: NotebookProposalDecideInput<S>) => ({
          requestId: input.requestId,
          scope: {
            ...config.receiptScopeOf(input),
            actorId: input.actor.id,
          },
          semanticInput: input.semanticInput,
          responseKind: 'knowledge_proposal_decision',
          responseId: notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'decide',
            proposalId: input.proposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          }),
        }),
        authorizeReplay: (
          ctx: StorageReadContext,
          input: NotebookProposalDecideInput<S>,
          existing: StoredIdempotencyReceipt | null
        ) => {
          const auth = config.authorize(ctx, input);
          if (!auth.allowed || existing === null) return auth;
          const rawDecision = ctx.tx.get<RawDecisionRow>(
            `SELECT decision_id, proposal_id, version_number, actor_id, request_id, decision,
                    published_revision, schema_version, decided_at
             FROM notebook_decisions
             WHERE decision_id = ?`,
            existing.responseId
          );
          if (!rawDecision) {
            recoveryRequired('proposal-decide-live-receipt-missing-evidence', 'replay');
          }
          const decision = decodeNotebookDecisionRow(rawDecision, 'replay');
          const workspaceId = config.auditWorkspaceIdOf(input);
          const proposalState = readNotebookProposalInTx(
            ctx.tx,
            decision.proposalId,
            scopeKind,
            'replay',
            workspaceId
          );
          if (
            !proposalState ||
            decision.requestId !== input.requestId ||
            decision.actorId !== input.actor.id ||
            decision.decision === 'reversed'
          ) {
            recoveryRequired('proposal-decide-live-receipt-missing-evidence', 'replay');
          }
          if (decision.decidedAt !== existing.createdAt) {
            recoveryRequired('proposal-decide-live-receipt-time-mismatch', 'replay');
          }
          if (decision.decision === 'accepted') {
            if (!decision.publishedRevision) {
              recoveryRequired('proposal-decide-missing-published-revision', 'replay');
            }
            const version = proposalState.versions.find(
              (entry) => entry.versionNumber === decision.versionNumber
            );
            if (!version) recoveryRequired('proposal-decide-version-missing', 'replay');
            verifyAdmissionAuditPairInTx(ctx.tx, {
              workspaceId,
              ownerScope: config.ownerScopeOf(input),
              requestId: input.requestId,
              actor: input.actor,
              completionAction: 'knowledge.proposal.decide',
              admitResource: `knowledge-notebook:${decision.publishedRevision}`,
              completionResource: `knowledge-proposal:${decision.proposalId}`,
              completionResourceRevision: decision.versionNumber,
              authority: { kind: 'proposal', proposalId: decision.proposalId },
              candidateRevision: decision.publishedRevision,
              inputDigest: `sha256:${existing.inputHash}`,
              producer: version.actor,
              stage: 'replay',
            });
            requireNotebookHeadInTx(ctx.tx, proposalState.knowledgeBaseId, 'replay');
          } else {
            requireExactAuditRow(ctx.tx, {
              workspaceId,
              requestId: input.requestId,
              action: 'knowledge.proposal.decide',
              resource: `knowledge-proposal:${decision.proposalId}`,
              resourceRevision: decision.versionNumber,
              actor: input.actor,
              stage: 'replay',
            });
          }
          return auth;
        },
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookProposalDecideInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const workspaceId = config.auditWorkspaceIdOf(input);
          const matchingDecisionRows = tx.all<RawDecisionRow>(
            `SELECT decision_id, proposal_id, version_number, actor_id, request_id, decision,
                    published_revision, schema_version, decided_at
             FROM notebook_decisions
             WHERE actor_id = ? AND request_id = ? AND decision <> 'reversed'`,
            input.actor.id,
            input.requestId
          );
          if (matchingDecisionRows.length > 1) {
            recoveryRequired('proposal-decide-duplicate-request', 'replay');
          }
          const priorDecision =
            matchingDecisionRows.length === 1
              ? decodeNotebookDecisionRow(matchingDecisionRows[0]!, 'replay')
              : null;
          if (!priorDecision) {
            const orphanRows = queryAuditRows(tx, workspaceId, input.requestId, [
              'knowledge.proposal.decide',
              'knowledge.notebook.admit',
            ]).filter((row) => {
              if (!isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'replay'), input.actor))
                return false;
              if (row.action === 'knowledge.proposal.decide') return true;
              if (row.action === 'knowledge.notebook.admit' && row.notebook_admission_json) {
                try {
                  const parsed = NotebookAdmissionRetainedV1Schema.safeParse(
                    JSON.parse(row.notebook_admission_json)
                  );
                  return parsed.success && parsed.data.authority.kind === 'proposal';
                } catch {
                  return true;
                }
              }
              return false;
            });
            if (orphanRows.length > 0 || expiredReceipt !== null) {
              recoveryRequired('proposal-decide-expired-without-decision', 'replay');
            }
            return 'never-happened';
          }
          const actualProposalId = priorDecision.proposalId;
          const expectedDecisionId = notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'decide',
            proposalId: actualProposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          });
          if (
            priorDecision.decisionId !== expectedDecisionId ||
            priorDecision.requestId !== input.requestId ||
            priorDecision.actorId !== input.actor.id
          ) {
            recoveryRequired('proposal-decide-prior-identity-mismatch', 'replay');
          }
          const proposalState = readNotebookProposalInTx(
            tx,
            actualProposalId,
            scopeKind,
            'replay',
            workspaceId
          );
          if (!proposalState) recoveryRequired('proposal-decide-proposal-missing', 'replay');
          const version = proposalState.versions.find(
            (entry) => entry.versionNumber === priorDecision.versionNumber
          );
          if (!version) recoveryRequired('proposal-decide-version-missing', 'replay');

          let priorInputDigest: string | undefined;
          if (priorDecision.decision === 'accepted') {
            if (!priorDecision.publishedRevision) {
              recoveryRequired('proposal-decide-missing-published-revision', 'replay');
            }
            const { admission } = verifyAdmissionAuditPairInTx(tx, {
              workspaceId,
              ownerScope: config.ownerScopeOf(input),
              requestId: input.requestId,
              actor: input.actor,
              completionAction: 'knowledge.proposal.decide',
              admitResource: `knowledge-notebook:${priorDecision.publishedRevision}`,
              completionResource: `knowledge-proposal:${actualProposalId}`,
              completionResourceRevision: priorDecision.versionNumber,
              authority: { kind: 'proposal', proposalId: actualProposalId },
              candidateRevision: priorDecision.publishedRevision,
              producer: version.actor,
              stage: 'replay',
            });
            priorInputDigest = admission.inputDigest;
            requireNotebookHeadInTx(tx, proposalState.knowledgeBaseId, 'replay');
          } else {
            requireExactAuditRow(tx, {
              workspaceId,
              requestId: input.requestId,
              action: 'knowledge.proposal.decide',
              resource: `knowledge-proposal:${actualProposalId}`,
              resourceRevision: priorDecision.versionNumber,
              actor: input.actor,
              stage: 'replay',
            });
          }

          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: priorDecision.decidedAt,
            expiredReceipt,
            expectedResponseId: priorDecision.decisionId,
            expectedInputDigest: priorInputDigest,
            checkPrefix: 'proposal-decide',
          });

          const sameDecision =
            actualProposalId === input.proposalId &&
            priorDecision.versionNumber === input.versionNumber &&
            priorDecision.decision === input.decision &&
            version.baseRevision === input.baseRevision &&
            version.proposedRevision === input.proposedRevision;
          const currentDigest = semanticInputDigest(input.semanticInput);
          if (priorInputDigest !== undefined && priorInputDigest !== currentDigest) {
            return 'key-used';
          }
          if (expiredReceipt !== null && `sha256:${expiredReceipt.inputHash}` !== currentDigest) {
            return 'key-used';
          }
          return sameDecision ? { repeats: priorDecision.decisionId } : 'key-used';
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookProposalDecideInput<S>
      ): { readonly ok: true } => {
        const proposalState = readNotebookProposalInTx(
          ctx.tx,
          input.proposalId,
          scopeKind,
          'apply',
          config.auditWorkspaceIdOf(input)
        );
        if (!proposalState) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Knowledge',
            check: 'proposal-not-found',
            stage: 'apply',
          });
        }
        const version = proposalState.versions.find(
          (entry) => entry.versionNumber === input.versionNumber
        );
        if (
          !version ||
          version.baseRevision !== input.baseRevision ||
          version.proposedRevision !== input.proposedRevision
        ) {
          conflictRefusal('proposal-tuple-mismatch', 'apply');
        }
        if (version.versionNumber !== proposalState.latestVersion.versionNumber) {
          conflictRefusal('proposal-version-superseded', 'apply');
        }
        if (
          proposalState.versions.some(
            (entry) => entry.requestId === input.requestId && entry.actor.id === input.actor.id
          )
        ) {
          conflictRefusal('proposal-decide-reuses-draft-request-id', 'apply');
        }
        if (
          proposalState.status === 'accepted' ||
          proposalState.status === 'rejected' ||
          proposalState.status === 'reversed'
        ) {
          conflictRefusal('proposal-already-decided', 'apply');
        }
        if (
          proposalState.decisions.some(
            (entry) =>
              entry.decision !== 'reversed' &&
              entry.actorId === input.actor.id &&
              entry.requestId === input.requestId
          )
        ) {
          conflictRefusal('proposal-duplicate-request', 'apply');
        }

        const ownerScope = config.ownerScopeOf(input);
        const workspaceId = config.auditWorkspaceIdOf(input);
        const decisionId = notebookDecisionId({
          ownerScope,
          command: 'decide',
          proposalId: input.proposalId,
          actorId: input.actor.id,
          requestId: input.requestId,
        });
        const nowDate = new Date(ctx.now);
        const publishedRevision =
          input.decision === 'accepted'
            ? (input.publishedRevision ?? version.proposedRevision)
            : null;

        let acceptedAdmission: KnowledgeNotebookAdmission | undefined;
        if (input.decision === 'accepted') {
          const expectedHeadRevision = input.expectedHeadRevision ?? version.baseRevision;
          casUpdateHeadInTx(
            ctx.tx,
            {
              knowledgeBaseId: proposalState.knowledgeBaseId,
              notebookCommit: expectedHeadRevision,
            },
            {
              knowledgeBaseId: proposalState.knowledgeBaseId,
              notebookCommit: publishedRevision!,
            }
          );
          acceptedAdmission = {
            ownerScope,
            requestId: input.requestId,
            inputDigest: semanticInputDigest(input.semanticInput),
            baseRevision: expectedHeadRevision,
            candidateRevision: publishedRevision!,
            ...(input.decidedRevision ? { decidedRevision: input.decidedRevision } : {}),
            producer: version.actor,
            authority: { kind: 'proposal', proposalId: input.proposalId },
            sourceReferences: [...(input.sourceReferences ?? [])],
          };
          const admitResource = `knowledge-notebook:${publishedRevision!}`;
          appendAuditEvent(
            ctx.tx,
            prepareAuditEvent({
              auditEventId: notebookAuditEventId({
                ownerScope,
                action: 'knowledge.notebook.admit',
                resource: admitResource,
                actor: input.actor,
                requestId: input.requestId,
              }),
              workspaceId,
              requestId: input.requestId,
              actor: input.actor,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              category: 'knowledge',
              action: 'knowledge.notebook.admit',
              resource: admitResource,
              outcome: 'succeeded',
              notebookAdmission: acceptedAdmission,
              summary: `Reviewed ${scopeLabel} Proposal admitted for publication.`,
              now: nowDate,
            })
          );
          if (proposalState.kind === 'forget') {
            if (scopeKind !== 'user' || !input.suppressPages || input.suppressPages.length === 0) {
              invalidRequest('forget-proposal-suppress-pages-required', 'apply');
            }
            const activeIds = new Set(
              readNotebookSuppressionsInTx(ctx.tx, scopeKind, {
                activeOnly: true,
                stage: 'apply',
              })
                .filter((row) => row.knowledgeBaseId === proposalState.knowledgeBaseId)
                .map((row) => row.pageId)
            );
            for (const page of input.suppressPages) {
              if (activeIds.has(page.pageId)) {
                conflictRefusal('page-already-suppressed', 'apply');
              }
              const suppressionId = notebookSuppressionId({
                ownerScope,
                knowledgeBaseId: proposalState.knowledgeBaseId,
                pageId: page.pageId,
                actorId: input.actor.id,
                requestId: input.requestId,
              });
              ctx.tx.run(
                `INSERT INTO notebook_suppressions
                   (suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version)
                 VALUES (?, ?, ?, 'forget', ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, 1)`,
                suppressionId,
                proposalState.knowledgeBaseId,
                page.pageId,
                page.lastRevision,
                page.pageDigest,
                JSON.stringify([...page.sourceReferences]),
                input.actor.id,
                input.requestId,
                ctx.now
              );
              const forgetResource = `knowledge-suppression:${suppressionId}`;
              appendAuditEvent(
                ctx.tx,
                prepareAuditEvent({
                  auditEventId: notebookAuditEventId({
                    ownerScope,
                    action: 'memory.forget',
                    resource: forgetResource,
                    actor: input.actor,
                    requestId: input.requestId,
                  }),
                  workspaceId,
                  requestId: input.requestId,
                  actor: input.actor,
                  ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
                  category: 'knowledge',
                  action: 'memory.forget',
                  resource: forgetResource,
                  resourceRevision: null,
                  outcome: 'succeeded',
                  summary: 'A Memory page was forgotten.',
                  now: nowDate,
                })
              );
            }
          }
        }

        ctx.tx.run(
          `INSERT INTO notebook_decisions
             (decision_id, proposal_id, version_number, actor_id, request_id,
              decision, published_revision, schema_version, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          decisionId,
          input.proposalId,
          version.versionNumber,
          input.actor.id,
          input.requestId,
          input.decision,
          publishedRevision,
          ctx.now
        );

        const decideResource = `knowledge-proposal:${input.proposalId}`;
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            auditEventId: notebookAuditEventId({
              ownerScope,
              action: 'knowledge.proposal.decide',
              resource: decideResource,
              actor: input.actor,
              requestId: input.requestId,
            }),
            workspaceId,
            requestId: input.requestId,
            actor: input.actor,
            ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
            category: 'knowledge',
            action: 'knowledge.proposal.decide',
            resource: decideResource,
            resourceRevision: version.versionNumber,
            outcome: 'succeeded',
            ...(acceptedAdmission ? { notebookAdmission: acceptedAdmission } : {}),
            summary: `${scopeLabel} Proposal ${input.decision}.`,
            now: nowDate,
          })
        );
        return { ok: true };
      },
    },

    reverseProposal: {
      kind: 'write' as const,
      op: `${opPrefix}.proposal-reverse`,
      families,
      validateInput: (payload: unknown): NotebookProposalReverseInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: HumanActorSchema,
            delegatedBy: KernelAuditEventSchema.shape.delegatedBy,
            proposalId: ProposalIdSchema,
            expectedHeadRevision: KnowledgeNotebookRevisionSchema.optional(),
            publishedRevision: KnowledgeNotebookRevisionSchema.optional(),
            sourceReferences: z.array(z.string().min(1)).optional(),
            semanticInput: z.record(z.string(), z.unknown()),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            ...(record.delegatedBy === undefined ? {} : { delegatedBy: record.delegatedBy }),
            proposalId: record.proposalId,
            expectedHeadRevision: record.expectedHeadRevision,
            publishedRevision: record.publishedRevision,
            sourceReferences: record.sourceReferences,
            semanticInput: record.semanticInput,
          });
        if (!parsed.success) invalidRequest('proposal-reverse-payload');
        assertActorIsCaller(parsed.data.actor, caller);
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookProposalReverseInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookProposalReverseInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookProposalReverseOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookProposalReverseInput<S>) =>
          notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'reverse',
            proposalId: input.proposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          }),
        key: (result: NotebookProposalReverseOutput) => result.decision.decisionId,
        project: (
          tx: StorageReadTx,
          input: NotebookProposalReverseInput<S>,
          source: { readonly receipt: StoredIdempotencyReceipt | null }
        ): NotebookProposalReverseOutput => {
          const expectedDecisionId =
            source.receipt?.responseId ??
            notebookDecisionId({
              ownerScope: config.ownerScopeOf(input),
              command: 'reverse',
              proposalId: input.proposalId,
              actorId: input.actor.id,
              requestId: input.requestId,
            });
          const workspaceId = config.auditWorkspaceIdOf(input);
          const proposalState = readNotebookProposalInTx(
            tx,
            input.proposalId,
            scopeKind,
            'project',
            workspaceId
          );
          if (!proposalState) recoveryRequired('proposal-reverse-project-missing', 'project');
          const decision = proposalState.decisions.find(
            (entry) => entry.decisionId === expectedDecisionId && entry.decision === 'reversed'
          );
          if (
            !decision ||
            !decision.publishedRevision ||
            decision.requestId !== input.requestId ||
            decision.actorId !== input.actor.id
          ) {
            recoveryRequired('proposal-reverse-project-decision-missing', 'project');
          }
          const resource = `knowledge-notebook:${decision.publishedRevision}`;
          const { admission } = verifyAdmissionAuditPairInTx(tx, {
            workspaceId,
            ownerScope: config.ownerScopeOf(input),
            requestId: input.requestId,
            actor: input.actor,
            completionAction: 'knowledge.proposal.reverse',
            admitResource: resource,
            completionResource: resource,
            authority: {
              kind: 'direct',
              instructionReference: `knowledge.proposal.reverse:${input.requestId}`,
            },
            candidateRevision: decision.publishedRevision,
            inputDigest: semanticInputDigest(input.semanticInput),
            producer: input.actor,
            stage: 'project',
          });
          const head = requireNotebookHeadInTx(tx, proposalState.knowledgeBaseId, 'project');
          return {
            decision,
            proposalState,
            head,
            notebookRevision: decision.publishedRevision,
            baseRevision: admission.baseRevision,
            sourceReferences: admission.sourceReferences,
          };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'knowledge.proposal.reverse',
        keyFromInput: (input: NotebookProposalReverseInput<S>) => ({
          requestId: input.requestId,
          scope: {
            ...config.receiptScopeOf(input),
            proposalId: input.proposalId,
            actorId: input.actor.id,
          },
          semanticInput: input.semanticInput,
          responseKind: 'knowledge_proposal_reversal',
          responseId: notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'reverse',
            proposalId: input.proposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          }),
        }),
        authorizeReplay: (
          ctx: StorageReadContext,
          input: NotebookProposalReverseInput<S>,
          existing: StoredIdempotencyReceipt | null
        ) => {
          const auth = config.authorize(ctx, input);
          if (!auth.allowed || existing === null) return auth;
          const workspaceId = config.auditWorkspaceIdOf(input);
          const proposalState = readNotebookProposalInTx(
            ctx.tx,
            input.proposalId,
            scopeKind,
            'replay',
            workspaceId
          );
          const decision = proposalState?.decisions.find(
            (entry) =>
              entry.decisionId === existing.responseId &&
              entry.decision === 'reversed' &&
              entry.requestId === input.requestId &&
              entry.actorId === input.actor.id
          );
          if (!proposalState || !decision || !decision.publishedRevision) {
            recoveryRequired('proposal-reverse-live-receipt-missing', 'replay');
          }
          if (decision.decidedAt !== existing.createdAt) {
            recoveryRequired('proposal-reverse-live-receipt-time-mismatch', 'replay');
          }
          const resource = `knowledge-notebook:${decision.publishedRevision}`;
          verifyAdmissionAuditPairInTx(ctx.tx, {
            workspaceId,
            ownerScope: config.ownerScopeOf(input),
            requestId: input.requestId,
            actor: input.actor,
            completionAction: 'knowledge.proposal.reverse',
            admitResource: resource,
            completionResource: resource,
            authority: {
              kind: 'direct',
              instructionReference: `knowledge.proposal.reverse:${input.requestId}`,
            },
            candidateRevision: decision.publishedRevision,
            inputDigest: `sha256:${existing.inputHash}`,
            producer: input.actor,
            stage: 'replay',
          });
          requireNotebookHeadInTx(ctx.tx, proposalState.knowledgeBaseId, 'replay');
          return auth;
        },
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookProposalReverseInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const workspaceId = config.auditWorkspaceIdOf(input);
          const expectedDecisionId = notebookDecisionId({
            ownerScope: config.ownerScopeOf(input),
            command: 'reverse',
            proposalId: input.proposalId,
            actorId: input.actor.id,
            requestId: input.requestId,
          });
          const proposalState = readNotebookProposalInTx(
            tx,
            input.proposalId,
            scopeKind,
            'replay',
            workspaceId
          );
          const prior = proposalState?.decisions.find(
            (entry) =>
              entry.decision === 'reversed' &&
              (entry.decisionId === expectedDecisionId ||
                (entry.requestId === input.requestId && entry.actorId === input.actor.id))
          );
          if (!prior) {
            const orphanRows = queryAuditRows(tx, workspaceId, input.requestId, [
              'knowledge.proposal.reverse',
            ]).filter((row) =>
              isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'replay'), input.actor)
            );
            if (orphanRows.length > 0 || expiredReceipt !== null) {
              recoveryRequired('proposal-reverse-expired-without-decision', 'replay');
            }
            return 'never-happened';
          }
          if (!prior.publishedRevision || prior.decisionId !== expectedDecisionId) {
            recoveryRequired('proposal-reverse-prior-identity-mismatch', 'replay');
          }
          const resource = `knowledge-notebook:${prior.publishedRevision}`;
          const { admission } = verifyAdmissionAuditPairInTx(tx, {
            workspaceId,
            ownerScope: config.ownerScopeOf(input),
            requestId: input.requestId,
            actor: input.actor,
            completionAction: 'knowledge.proposal.reverse',
            admitResource: resource,
            completionResource: resource,
            authority: {
              kind: 'direct',
              instructionReference: `knowledge.proposal.reverse:${input.requestId}`,
            },
            candidateRevision: prior.publishedRevision,
            producer: input.actor,
            stage: 'replay',
          });
          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: prior.decidedAt,
            expiredReceipt,
            expectedResponseId: prior.decisionId,
            expectedInputDigest: admission.inputDigest,
            checkPrefix: 'proposal-reverse',
          });
          requireNotebookHeadInTx(tx, proposalState!.knowledgeBaseId, 'replay');
          return admission.inputDigest === semanticInputDigest(input.semanticInput)
            ? { repeats: prior.decisionId }
            : 'key-used';
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookProposalReverseInput<S>
      ): { readonly ok: true } => {
        if (!input.expectedHeadRevision || !input.publishedRevision) {
          invalidRequest('proposal-reverse-commit-required', 'apply');
        }
        const proposalState = readNotebookProposalInTx(
          ctx.tx,
          input.proposalId,
          scopeKind,
          'apply',
          config.auditWorkspaceIdOf(input)
        );
        if (!proposalState) {
          throw new StorageOperationRefusalError('not_found', {
            owner: 'Knowledge',
            check: 'proposal-not-found',
            stage: 'apply',
          });
        }
        const accepted = proposalState.decisions.find((entry) => entry.decision === 'accepted');
        if (!accepted || proposalState.status !== 'accepted') {
          conflictRefusal('proposal-not-reversible', 'apply');
        }
        casUpdateHeadInTx(
          ctx.tx,
          {
            knowledgeBaseId: proposalState.knowledgeBaseId,
            notebookCommit: input.expectedHeadRevision,
          },
          {
            knowledgeBaseId: proposalState.knowledgeBaseId,
            notebookCommit: input.publishedRevision,
          }
        );
        const ownerScope = config.ownerScopeOf(input);
        const workspaceId = config.auditWorkspaceIdOf(input);
        const decisionId = notebookDecisionId({
          ownerScope,
          command: 'reverse',
          proposalId: input.proposalId,
          actorId: input.actor.id,
          requestId: input.requestId,
        });
        ctx.tx.run(
          `INSERT INTO notebook_decisions
             (decision_id, proposal_id, version_number, actor_id, request_id,
              decision, published_revision, schema_version, decided_at)
           VALUES (?, ?, ?, ?, ?, 'reversed', ?, 1, ?)`,
          decisionId,
          input.proposalId,
          accepted.versionNumber,
          input.actor.id,
          input.requestId,
          input.publishedRevision,
          ctx.now
        );

        const nowDate = new Date(ctx.now);
        const admission: KnowledgeNotebookAdmission = {
          ownerScope,
          requestId: input.requestId,
          inputDigest: semanticInputDigest(input.semanticInput),
          baseRevision: input.expectedHeadRevision,
          candidateRevision: input.publishedRevision,
          producer: input.actor,
          authority: {
            kind: 'direct',
            instructionReference: `knowledge.proposal.reverse:${input.requestId}`,
          },
          sourceReferences: [...(input.sourceReferences ?? [])],
        };
        const resource = `knowledge-notebook:${input.publishedRevision}`;
        for (const action of ['knowledge.notebook.admit', 'knowledge.proposal.reverse'] as const) {
          appendAuditEvent(
            ctx.tx,
            prepareAuditEvent({
              auditEventId: notebookAuditEventId({
                ownerScope,
                action,
                resource,
                actor: input.actor,
                requestId: input.requestId,
              }),
              workspaceId,
              requestId: input.requestId,
              actor: input.actor,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              category: 'knowledge',
              action,
              resource,
              outcome: 'succeeded',
              notebookAdmission: admission,
              summary:
                action === 'knowledge.notebook.admit'
                  ? 'Admitted Knowledge notebook reversal.'
                  : `${scopeLabel} Proposal reversed.`,
              now: nowDate,
            })
          );
        }
        return { ok: true };
      },
    },

    suppressPages: {
      kind: 'write' as const,
      op: `${opPrefix}.suppress-pages`,
      families,
      validateInput: (payload: unknown): NotebookSuppressPagesInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: HumanActorSchema,
            delegatedBy: KernelAuditEventSchema.shape.delegatedBy,
            responseId: KnowledgeNotebookRevisionSchema.optional(),
            reason: z.string().min(1).max(2048).nullable().optional(),
            pages: z.array(SuppressionPageInputSchema).min(1).max(256).optional(),
            expectedHead: NotebookHeadRecordSchema.optional(),
            nextHead: NotebookHeadRecordSchema.optional(),
            semanticInput: z.record(z.string(), z.unknown()),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            ...(record.delegatedBy === undefined ? {} : { delegatedBy: record.delegatedBy }),
            responseId: record.responseId,
            reason: record.reason,
            pages: record.pages,
            expectedHead: record.expectedHead,
            nextHead: record.nextHead,
            semanticInput: record.semanticInput,
          });
        if (!parsed.success) invalidRequest('suppress-pages-payload');
        if (scopeKind === 'user' && parsed.data.reason != null) {
          invalidRequest('forget-cannot-carry-reason');
        }
        if (scopeKind !== 'user' && !parsed.data.reason) {
          invalidRequest('mask-requires-reason');
        }
        if (parsed.data.pages !== undefined) {
          const uniqueIds = new Set(parsed.data.pages.map((page) => page.pageId));
          if (uniqueIds.size !== parsed.data.pages.length) {
            invalidRequest('suppress-duplicate-page-ids');
          }
        }
        assertActorIsCaller(parsed.data.actor, caller);
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookSuppressPagesInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookSuppressPagesInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookSuppressPagesOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookSuppressPagesInput<S>) =>
          input.responseId ?? input.nextHead?.notebookCommit ?? null,
        key: (result: NotebookSuppressPagesOutput) => result.responseId,
        project: (
          tx: StorageReadTx,
          input: NotebookSuppressPagesInput<S>,
          source: { readonly receipt: StoredIdempotencyReceipt | null }
        ): NotebookSuppressPagesOutput => {
          const notebookRevision =
            source.receipt?.responseId ?? input.responseId ?? input.nextHead?.notebookCommit;
          if (!notebookRevision) recoveryRequired('suppress-missing-revision', 'project');
          const rows = tx.all<RawSuppressionRow>(
            `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version
             FROM notebook_suppressions
             WHERE actor_id = ? AND request_id = ?
             ORDER BY page_id`,
            input.actor.id,
            input.requestId
          );
          const suppressions = rows.map((row) =>
            decodeNotebookSuppressionRow(row, scopeKind, 'project')
          );
          if (
            suppressions.length === 0 ||
            (input.pages !== undefined && suppressions.length !== input.pages.length)
          ) {
            recoveryRequired('suppress-project-rows-mismatch', 'project');
          }
          const action = scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask';
          const workspaceId = config.auditWorkspaceIdOf(input);
          const ownerScope = config.ownerScopeOf(input);
          for (const entry of suppressions) {
            verifyAdmissionAuditPairInTx(tx, {
              workspaceId,
              ownerScope,
              requestId: input.requestId,
              actor: input.actor,
              completionAction: action,
              admitResource: `knowledge-notebook:${notebookRevision}`,
              completionResource: `knowledge-suppression:${entry.suppressionId}`,
              completionResourceRevision: null,
              authority: { kind: 'direct', instructionReference: `${action}:${input.requestId}` },
              candidateRevision: notebookRevision,
              inputDigest: semanticInputDigest(input.semanticInput),
              producer: input.actor,
              completionHasAdmission: false,
              stage: 'project',
            });
          }
          const head = requireNotebookHeadInTx(tx, suppressions[0]!.knowledgeBaseId, 'project');
          return {
            responseId: notebookRevision,
            head,
            suppressions,
            notebookRevision,
          };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask',
        allocatedIdField: 'responseId' as const,
        keyFromInput: (input: NotebookSuppressPagesInput<S>) => ({
          requestId: input.requestId,
          scope: { ...config.receiptScopeOf(input), actorId: input.actor.id },
          semanticInput: input.semanticInput,
          responseKind: 'knowledge_notebook_revision',
          responseId: input.responseId ?? input.nextHead?.notebookCommit ?? 'replay-probe',
        }),
        authorizeReplay: (
          ctx: StorageReadContext,
          input: NotebookSuppressPagesInput<S>,
          existing: StoredIdempotencyReceipt | null
        ) => {
          const auth = config.authorize(ctx, input);
          if (!auth.allowed || existing === null) return auth;
          const rows = ctx.tx.all<RawSuppressionRow>(
            `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version
             FROM notebook_suppressions
             WHERE actor_id = ? AND request_id = ?
             ORDER BY page_id`,
            input.actor.id,
            input.requestId
          );
          if (rows.length === 0) {
            recoveryRequired('suppress-live-receipt-missing-rows', 'replay');
          }
          const suppressions = rows.map((row) =>
            decodeNotebookSuppressionRow(row, scopeKind, 'replay')
          );
          const action = scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask';
          const workspaceId = config.auditWorkspaceIdOf(input);
          const ownerScope = config.ownerScopeOf(input);
          for (const entry of suppressions) {
            verifyAdmissionAuditPairInTx(ctx.tx, {
              workspaceId,
              ownerScope,
              requestId: input.requestId,
              actor: input.actor,
              completionAction: action,
              admitResource: `knowledge-notebook:${existing.responseId}`,
              completionResource: `knowledge-suppression:${entry.suppressionId}`,
              completionResourceRevision: null,
              authority: { kind: 'direct', instructionReference: `${action}:${input.requestId}` },
              candidateRevision: existing.responseId,
              inputDigest: `sha256:${existing.inputHash}`,
              producer: input.actor,
              completionHasAdmission: false,
              stage: 'replay',
            });
          }
          requireNotebookHeadInTx(ctx.tx, suppressions[0]!.knowledgeBaseId, 'replay');
          return auth;
        },
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookSuppressPagesInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const workspaceId = config.auditWorkspaceIdOf(input);
          const rows = tx.all<RawSuppressionRow>(
            `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version
             FROM notebook_suppressions
             WHERE actor_id = ? AND request_id = ?`,
            input.actor.id,
            input.requestId
          );
          if (rows.length === 0) {
            if (expiredReceipt !== null) {
              recoveryRequired('suppress-expired-without-rows', 'replay');
            }
            return 'never-happened';
          }
          const suppressions = rows.map((row) =>
            decodeNotebookSuppressionRow(row, scopeKind, 'replay')
          );
          const action = scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask';
          const ownerScope = config.ownerScopeOf(input);
          const admitRows = queryAuditRows(tx, workspaceId, input.requestId, [
            'knowledge.notebook.admit',
          ]).filter((row) =>
            isDeepStrictEqual(parseStoredActorStrict(row.actor_json, 'replay'), input.actor)
          );
          if (admitRows.length !== 1 || !admitRows[0]!.resource) {
            recoveryRequired('suppress-missing-admit-audit', 'replay');
          }
          let admission: KnowledgeNotebookAdmission | null = null;
          for (const entry of suppressions) {
            admission = verifyAdmissionAuditPairInTx(tx, {
              workspaceId,
              ownerScope,
              requestId: input.requestId,
              actor: input.actor,
              completionAction: action,
              admitResource: admitRows[0]!.resource,
              completionResource: `knowledge-suppression:${entry.suppressionId}`,
              completionResourceRevision: null,
              authority: { kind: 'direct', instructionReference: `${action}:${input.requestId}` },
              producer: input.actor,
              completionHasAdmission: false,
              stage: 'replay',
            }).admission;
          }
          if (
            !admission ||
            admitRows[0]!.resource !== `knowledge-notebook:${admission.candidateRevision}`
          ) {
            recoveryRequired('suppress-admit-resource-mismatch', 'replay');
          }
          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: suppressions[0]!.createdAt,
            expiredReceipt,
            expectedResponseId: admission.candidateRevision,
            expectedInputDigest: admission.inputDigest,
            checkPrefix: 'suppress-pages',
          });
          return admission.inputDigest === semanticInputDigest(input.semanticInput)
            ? { repeats: admission.candidateRevision }
            : 'key-used';
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookSuppressPagesInput<S>
      ): { readonly ok: true } => {
        if (!input.expectedHead || !input.nextHead || !input.pages || input.pages.length === 0) {
          invalidRequest('suppress-commit-required', 'apply');
        }
        const activeSuppressions = readNotebookSuppressionsInTx(ctx.tx, scopeKind, {
          activeOnly: true,
          stage: 'apply',
        });
        const activePageIds = new Set(
          activeSuppressions
            .filter((row) => row.knowledgeBaseId === input.expectedHead!.knowledgeBaseId)
            .map((row) => row.pageId)
        );
        for (const page of input.pages) {
          if (activePageIds.has(page.pageId)) {
            conflictRefusal('page-already-suppressed', 'apply');
          }
        }
        const ownerScope = config.ownerScopeOf(input);
        const workspaceId = config.auditWorkspaceIdOf(input);
        const kind = scopeKind === 'user' ? 'forget' : 'mask';
        const action = scopeKind === 'user' ? 'memory.forget' : 'knowledge.notebook.mask';
        const nowDate = new Date(ctx.now);
        const headAdvances = input.nextHead.notebookCommit !== input.expectedHead.notebookCommit;
        if (headAdvances) {
          casUpdateHeadInTx(ctx.tx, input.expectedHead, input.nextHead);
        } else {
          const currentHead = requireNotebookHeadInTx(
            ctx.tx,
            input.expectedHead.knowledgeBaseId,
            'apply'
          );
          if (currentHead.notebookCommit !== input.expectedHead.notebookCommit) {
            conflictRefusal('head-cas-mismatch', 'apply');
          }
        }
        const admission: KnowledgeNotebookAdmission = {
          ownerScope,
          requestId: input.requestId,
          inputDigest: semanticInputDigest(input.semanticInput),
          baseRevision: input.expectedHead.notebookCommit,
          candidateRevision: input.nextHead.notebookCommit,
          producer: input.actor,
          authority: { kind: 'direct', instructionReference: `${action}:${input.requestId}` },
          sourceReferences: [],
        };
        const admitResource = `knowledge-notebook:${input.nextHead.notebookCommit}`;
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            auditEventId: notebookAuditEventId({
              ownerScope,
              action: 'knowledge.notebook.admit',
              resource: admitResource,
              actor: input.actor,
              requestId: input.requestId,
            }),
            workspaceId,
            requestId: input.requestId,
            actor: input.actor,
            ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
            category: 'knowledge',
            action: 'knowledge.notebook.admit',
            resource: admitResource,
            outcome: 'succeeded',
            notebookAdmission: admission,
            summary:
              kind === 'forget'
                ? 'Admitted notebook revision after forgetting pages.'
                : 'Admitted notebook revision after masking pages.',
            now: nowDate,
          })
        );
        for (const page of input.pages) {
          const suppressionId = notebookSuppressionId({
            ownerScope,
            knowledgeBaseId: input.expectedHead.knowledgeBaseId,
            pageId: page.pageId,
            actorId: input.actor.id,
            requestId: input.requestId,
          });
          ctx.tx.run(
            `INSERT INTO notebook_suppressions
               (suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                source_references_json, actor_id, request_id, reason, created_at,
                lifted_at, lifted_by, lifted_request_id, schema_version)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1)`,
            suppressionId,
            input.expectedHead.knowledgeBaseId,
            page.pageId,
            kind,
            page.lastRevision,
            page.pageDigest,
            JSON.stringify([...page.sourceReferences]),
            input.actor.id,
            input.requestId,
            kind === 'forget' ? null : (input.reason ?? null),
            ctx.now
          );
          const resource = `knowledge-suppression:${suppressionId}`;
          appendAuditEvent(
            ctx.tx,
            prepareAuditEvent({
              auditEventId: notebookAuditEventId({
                ownerScope,
                action,
                resource,
                actor: input.actor,
                requestId: input.requestId,
              }),
              workspaceId,
              requestId: input.requestId,
              actor: input.actor,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              category: 'knowledge',
              action,
              resource,
              resourceRevision: null,
              outcome: 'succeeded',
              summary:
                kind === 'forget'
                  ? 'A Memory page was forgotten.'
                  : `A ${scopeLabel} page was masked.`,
              now: nowDate,
            })
          );
        }
        return { ok: true };
      },
    },

    liftSuppressions: {
      kind: 'write' as const,
      op: `${opPrefix}.lift-suppressions`,
      families,
      validateInput: (payload: unknown): NotebookLiftSuppressionsInput<S> => {
        if (scopeKind === 'user') invalidRequest('memory-forget-is-permanent');
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z
          .strictObject({
            requestId: RequestIdSchema,
            actor: HumanActorSchema,
            delegatedBy: KernelAuditEventSchema.shape.delegatedBy,
            pageIds: z.array(z.string().min(1)).min(1).max(256),
            semanticInput: z.record(z.string(), z.unknown()),
          })
          .safeParse({
            requestId: record.requestId,
            actor: record.actor,
            ...(record.delegatedBy === undefined ? {} : { delegatedBy: record.delegatedBy }),
            pageIds: record.pageIds,
            semanticInput: record.semanticInput,
          });
        if (!parsed.success) invalidRequest('lift-suppressions-payload');
        const uniqueIds = new Set(parsed.data.pageIds);
        if (uniqueIds.size !== parsed.data.pageIds.length) {
          invalidRequest('lift-suppressions-duplicate-page-ids');
        }
        assertActorIsCaller(parsed.data.actor, caller);
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookLiftSuppressionsInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookLiftSuppressionsInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as NotebookLiftSuppressionsOutput,
      answer: {
        requested: (_ctx: StorageReadContext, input: NotebookLiftSuppressionsInput<S>) =>
          input.requestId,
        key: (result: NotebookLiftSuppressionsOutput) => result.responseId,
        project: (
          tx: StorageReadTx,
          input: NotebookLiftSuppressionsInput<S>
        ): NotebookLiftSuppressionsOutput => {
          const rows = tx.all<RawSuppressionRow>(
            `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version
             FROM notebook_suppressions
             WHERE lifted_by = ? AND lifted_request_id = ?
             ORDER BY page_id`,
            input.actor.id,
            input.requestId
          );
          const lifted = rows.map((row) => decodeNotebookSuppressionRow(row, scopeKind, 'project'));
          if (lifted.length !== input.pageIds.length) {
            recoveryRequired('lift-suppressions-project-mismatch', 'project');
          }
          return { responseId: input.requestId, lifted };
        },
      },
      receipt: {
        mode: 'required' as const,
        commandName: 'knowledge.notebook.unmask',
        keyFromInput: (input: NotebookLiftSuppressionsInput<S>) => ({
          requestId: input.requestId,
          scope: { ...config.receiptScopeOf(input), actorId: input.actor.id },
          semanticInput: input.semanticInput,
          responseKind: 'knowledge_suppression_lift',
          responseId: input.requestId,
        }),
        authorizeReplay: (ctx: StorageReadContext, input: NotebookLiftSuppressionsInput<S>) =>
          config.authorize(ctx, input),
        checkPriorEffectOnMiss: (
          tx: StorageReadTx,
          input: NotebookLiftSuppressionsInput<S>,
          expiredReceipt: StoredIdempotencyReceipt | null
        ): EarlierRequest => {
          const rows = tx.all<RawSuppressionRow>(
            `SELECT suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
                    source_references_json, actor_id, request_id, reason, created_at,
                    lifted_at, lifted_by, lifted_request_id, schema_version
             FROM notebook_suppressions
             WHERE lifted_by = ? AND lifted_request_id = ?
             ORDER BY page_id`,
            input.actor.id,
            input.requestId
          );
          if (rows.length === 0) {
            if (expiredReceipt !== null) {
              recoveryRequired('lift-suppressions-expired-without-rows', 'replay');
            }
            return 'never-happened';
          }
          const lifted = rows.map((row) => decodeNotebookSuppressionRow(row, scopeKind, 'replay'));
          verifyExpiredOrPrunedReceiptInTx(tx, {
            commitTimestamp: lifted[0]!.liftedAt!,
            expiredReceipt,
            expectedResponseId: input.requestId,
            checkPrefix: 'lift-suppressions',
          });
          if (
            expiredReceipt !== null &&
            `sha256:${expiredReceipt.inputHash}` !== semanticInputDigest(input.semanticInput)
          ) {
            return 'key-used';
          }
          const liftedIds = lifted.map((entry) => entry.pageId).sort();
          const requestedIds = [...input.pageIds].sort();
          return isDeepStrictEqual(liftedIds, requestedIds)
            ? { repeats: input.requestId }
            : 'key-used';
        },
      },
      handler: (
        ctx: StorageWriteContext,
        input: NotebookLiftSuppressionsInput<S>
      ): { readonly ok: true } => {
        const ownerScope = config.ownerScopeOf(input);
        const workspaceId = config.auditWorkspaceIdOf(input);
        const nowDate = new Date(ctx.now);
        const active = readNotebookSuppressionsInTx(ctx.tx, scopeKind, {
          activeOnly: true,
          stage: 'apply',
        });
        const activeByPage = new Map(active.map((entry) => [entry.pageId, entry]));
        for (const pageId of input.pageIds) {
          if (!activeByPage.has(pageId)) {
            throw new StorageOperationRefusalError('not_found', {
              owner: 'Knowledge',
              check: 'mask-not-active',
              stage: 'apply',
            });
          }
        }
        for (const pageId of input.pageIds) {
          const entry = activeByPage.get(pageId)!;
          const updated = ctx.tx.run(
            `UPDATE notebook_suppressions
             SET lifted_at = ?, lifted_by = ?, lifted_request_id = ?
             WHERE suppression_id = ? AND lifted_at IS NULL`,
            ctx.now,
            input.actor.id,
            input.requestId,
            entry.suppressionId
          );
          if (updated.changes !== 1) {
            conflictRefusal('lift-suppression-cas', 'apply');
          }
          const resource = `knowledge-suppression:${entry.suppressionId}`;
          appendAuditEvent(
            ctx.tx,
            prepareAuditEvent({
              auditEventId: notebookAuditEventId({
                ownerScope,
                action: 'knowledge.notebook.unmask',
                resource,
                actor: input.actor,
                requestId: input.requestId,
              }),
              workspaceId,
              requestId: input.requestId,
              actor: input.actor,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              category: 'knowledge',
              action: 'knowledge.notebook.unmask',
              resource,
              resourceRevision: null,
              outcome: 'succeeded',
              summary: `A ${scopeLabel} page mask was lifted.`,
              now: nowDate,
            })
          );
        }
        return { ok: true };
      },
    },

    maintenanceEffect: {
      kind: 'read' as const,
      op: `${opPrefix}.maintenance-effect`,
      families,
      validateInput: (payload: unknown): NotebookMaintenanceEffectInput<S> => {
        const record = (payload ?? {}) as Record<string, unknown>;
        const caller = parseStorageCaller(record.caller);
        const scope = config.parseScope(record);
        const parsed = z.strictObject({ requestId: z.string().min(1) }).safeParse({
          requestId: record.requestId,
        });
        if (!parsed.success) invalidRequest('maintenance-effect-payload');
        return { ...scope, ...parsed.data, caller };
      },
      bindSubject: (input: NotebookMaintenanceEffectInput<S>) => config.bindSubject(input),
      authorize: (ctx: StorageReadContext, input: NotebookMaintenanceEffectInput<S>) =>
        config.authorize(ctx, input),
      validateOutput: (value: unknown) => value as MaintenanceEffect,
      handler: (
        ctx: StorageReadContext,
        input: NotebookMaintenanceEffectInput<S>
      ): MaintenanceEffect => {
        const workspaceId = config.auditWorkspaceIdOf(input);
        const named = (action: string, prefix: string): string | null => {
          const row =
            workspaceId === null
              ? ctx.tx.get<{ readonly resource: string }>(
                  `SELECT resource FROM audit_events
                   WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
                  input.requestId,
                  action
                )
              : ctx.tx.get<{ readonly resource: string }>(
                  `SELECT resource FROM audit_events
                   WHERE workspace_id = ? AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
                  workspaceId,
                  input.requestId,
                  action
                );
          return row?.resource.startsWith(prefix) ? row.resource.slice(prefix.length) : null;
        };
        const proposalId = named('knowledge.proposal.draft', 'knowledge-proposal:');
        const proposalState = proposalId
          ? readNotebookProposalInTx(ctx.tx, proposalId, scopeKind, 'read', workspaceId)
          : null;
        const matchedVersion =
          proposalState?.versions.find((entry) => entry.requestId === input.requestId) ??
          proposalState?.latestVersion ??
          null;
        return {
          baseRevision: proposalId
            ? (matchedVersion?.baseRevision ?? null)
            : named(MAINTENANCE_ADMITTED, 'knowledge-notebook:'),
          notebookRevision: named('knowledge.notebook.maintain', 'knowledge-notebook:'),
          proposalId,
          versionNumber: matchedVersion?.versionNumber ?? null,
          sourceId: named('knowledge.source.register', 'knowledge-source:'),
        };
      },
    },
  };
}

/** Unified Knowledge storage operations for Workspace notebooks (`workspace.sqlite`). */
export const workspaceNotebookStorageOperations = defineOwnerStorageOperations(
  'Knowledge',
  createNotebookStorageOps({
    scopeKind: 'workspace',
    opPrefix: 'knowledge.workspace',
    scopeLabel: 'Workspace Knowledge',
    parseScope: (record) => {
      const parsed = WorkspaceIdSchema.safeParse(record.workspaceId);
      if (!parsed.success) invalidRequest('workspace-id');
      return { workspaceId: parsed.data };
    },
    ownerScopeOf: ({ workspaceId }) => ({ kind: 'workspace', workspaceId }),
    auditWorkspaceIdOf: ({ workspaceId }) => workspaceId,
    receiptScopeOf: ({ workspaceId }) => ({ workspaceId }),
    bindSubject: ({ workspaceId }) => `workspace:${workspaceId}`,
    authorize: (ctx, { workspaceId, caller }) => authorizeWorkspaceCaller(ctx, workspaceId, caller),
  })
);

/** Unified Knowledge storage operations for User Memory (`user.sqlite`). */
export const userNotebookStorageOperations = defineOwnerStorageOperations(
  'Knowledge',
  createNotebookStorageOps({
    scopeKind: 'user',
    opPrefix: 'knowledge.memory',
    scopeLabel: 'User Memory',
    parseScope: (record) => {
      const parsed = UserIdSchema.safeParse(record.userId);
      if (!parsed.success) invalidRequest('user-id');
      return { userId: parsed.data };
    },
    ownerScopeOf: ({ userId }) => ({ kind: 'user', userId }),
    auditWorkspaceIdOf: () => null,
    receiptScopeOf: ({ userId }) => ({ userId }),
    bindSubject: ({ userId }) => `user:${userId}`,
    authorize: (_ctx, { userId, caller }) =>
      caller.kind === 'user' && caller.userId === userId
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
  })
);

const serverNotebookOps = createNotebookStorageOps({
  scopeKind: 'server-knowledge',
  opPrefix: 'knowledge.server',
  scopeLabel: 'Server Knowledge',
  parseScope: () => ({}),
  ownerScopeOf: () => SERVER_SCOPE,
  auditWorkspaceIdOf: () => null,
  receiptScopeOf: () => ({ scope: 'server' }),
  bindSubject: () => 'server-knowledge',
  authorize: (_ctx, { caller }) => authorizeServerCaller(caller),
});

/** Unified Knowledge storage operations for Server Knowledge (`server/knowledge/knowledge.sqlite`). */
export const serverNotebookStorageOperations = defineOwnerStorageOperations('Knowledge', {
  ...serverNotebookOps,
  /** Reads the maintenance base revision recorded with the Server Turn in `core.sqlite`. */
  coreMaintenanceBase: {
    kind: 'read',
    op: 'knowledge.server.core-maintenance-base',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const record = (payload ?? {}) as Record<string, unknown>;
      const caller = parseStorageCaller(record.caller);
      const parsed = z.strictObject({ requestId: z.string().min(1) }).safeParse({
        requestId: record.requestId,
      });
      if (!parsed.success) invalidRequest('server-core-maintenance-base-payload');
      return { ...parsed.data, caller };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, input: { readonly caller: StorageCaller }) =>
      authorizeServerCaller(input.caller),
    validateOutput: (value: unknown) => value as string | null,
    handler: ({ tx }: StorageReadContext, input: { readonly requestId: string }): string | null => {
      const row = tx.get<{ readonly resource: string }>(
        `SELECT resource FROM audit_events
         WHERE workspace_id IS NULL AND request_id = ? AND action = ? AND outcome = 'succeeded'`,
        input.requestId,
        MAINTENANCE_ADMITTED
      );
      const prefix = 'knowledge-notebook:';
      return row?.resource.startsWith(prefix) ? row.resource.slice(prefix.length) : null;
    },
  },
});

/** Storage operation bundles that Knowledge registers in the storage worker. */
export const knowledgeStorageBundles: readonly SealedStorageOperationBundle[] = [
  workspaceNotebookStorageOperations,
  userNotebookStorageOperations,
  serverNotebookStorageOperations,
];

/** Inserts one validated suppression row in a staged Workspace restore transaction. */
export function insertNotebookSuppressionRowInTx(tx: StorageWriteTx, row: RawSuppressionRow): void {
  tx.run(
    `INSERT INTO notebook_suppressions (
       suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
       source_references_json, actor_id, request_id, reason, created_at,
       lifted_at, lifted_by, lifted_request_id, schema_version
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.suppression_id,
    row.knowledge_base_id,
    row.page_id,
    row.kind,
    row.last_revision,
    row.page_digest,
    row.source_references_json,
    row.actor_id,
    row.request_id,
    row.reason,
    row.created_at,
    row.lifted_at,
    row.lifted_by,
    row.lifted_request_id,
    row.schema_version
  );
}

/** Lifts one superseded active suppression row during a staged Workspace restore transaction. */
export function liftNotebookSuppressionRowInTx(
  tx: StorageWriteTx,
  input: {
    readonly suppressionId: string;
    readonly liftedAt: string;
    readonly liftedBy: string;
    readonly liftedRequestId: string;
  }
): void {
  tx.run(
    `UPDATE notebook_suppressions
     SET lifted_at = ?, lifted_by = ?, lifted_request_id = ?
     WHERE suppression_id = ?`,
    input.liftedAt,
    input.liftedBy,
    input.liftedRequestId,
    input.suppressionId
  );
}

/** Advances one notebook head commit during a staged Workspace restore transaction. */
export function updateNotebookHeadCommitInTx(
  tx: StorageWriteTx,
  knowledgeBaseId: string,
  notebookCommit: string
): void {
  tx.run(
    'UPDATE notebook_heads SET notebook_commit = ? WHERE knowledge_base_id = ?',
    notebookCommit,
    knowledgeBaseId
  );
}
