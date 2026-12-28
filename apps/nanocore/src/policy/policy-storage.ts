import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  ArtifactIdSchema,
  AuditAuthenticationSchema,
  AuditEventIdSchema,
  allocateEntityId,
  DelegatedBySchema,
  isEntityId,
  PermissionDecisionIdSchema,
  type PolicyDecisionV1,
  PolicyDecisionV1Schema,
  PolicyEvaluatedRulesV1Schema,
  PolicyInvocationV1Schema,
  PolicyStatementReferenceV1Schema,
  PolicyWriteOutcomeV1Schema,
  RequestIdSchema,
  TimestampSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { readThreadRow } from '../history/history-records.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  compareWithEarlier,
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  RestoreSourceUnreadableError,
  restoreRecord,
} from '../workspace/data-root-restore-record.js';
import {
  decodePermissionDecisionRowV1,
  PermissionDecisionRetainedV1Schema,
  readAuditEventRowV1,
  readPermissionDecisionRowV1,
} from './retained-records-v1.js';

/** Prepared permission decision envelope crossing the off-Main storage boundary. */
export const PreparedControlPermissionDecisionSchema = z
  .object({
    decisionId: PermissionDecisionIdSchema,
    policyEngineVersion: z.string().min(1),
    policySnapshotId: z.string().min(1),
    subjectSummary: z.unknown(),
    action: z.string().min(1),
    resourceSummary: z.unknown(),
    contextSummary: z.unknown(),
    result: PermissionDecisionRetainedV1Schema.shape.result,
    reasonCode: z.string().min(1),
    enforcementPoint: z.string().min(1),
    mediation: PolicyDecisionV1Schema.optional(),
    evaluatedRules: PolicyEvaluatedRulesV1Schema.optional(),
    policyInvocation: PolicyInvocationV1Schema.optional(),
    uses: z
      .array(
        z
          .object({
            statement: PolicyStatementReferenceV1Schema,
            limit: z.number().int().positive(),
          })
          .strict()
      )
      .optional(),
    requiredApprovalKind: z.string().nullable().optional(),
    approvalId: z.string().nullable().optional(),
    auditEventId: z.string().nullable().optional(),
    auditActor: ActorRefSchema.nullable().optional(),
    auditDelegatedBy: DelegatedBySchema.optional(),
    now: TimestampSchema,
  })
  .strict();

export type PreparedControlPermissionDecision = z.infer<
  typeof PreparedControlPermissionDecisionSchema
>;

type PermissionDecisionResult = PreparedControlPermissionDecision['result'];

interface PermissionDecisionRow {
  readonly schema_version: number;
  readonly decision_id: string;
  readonly owner_scope: string;
  readonly workspace_id: string | null;
  readonly policy_engine_version: string;
  readonly policy_snapshot_id: string;
  readonly subject_summary_json: string;
  readonly action: string;
  readonly resource_summary_json: string;
  readonly context_summary_json: string;
  readonly result: PermissionDecisionResult;
  readonly reason_code: string;
  readonly enforcement_point: string;
  readonly mediation_json: string | null;
  readonly evaluated_rules_json: string | null;
  readonly required_approval_kind: string | null;
  readonly approval_id: string | null;
  readonly audit_event_id: string | null;
  readonly created_at: string;
}

const PERMISSION_DECISION_COLUMNS = `
  decision_id,
  schema_version,
  owner_scope,
  workspace_id,
  policy_engine_version,
  policy_snapshot_id,
  subject_summary_json,
  action,
  resource_summary_json,
  context_summary_json,
  result,
  reason_code,
  enforcement_point,
  mediation_json,
  evaluated_rules_json,
  required_approval_kind,
  approval_id,
  audit_event_id,
  created_at
`;

/** The boot owner alone fixes the two baseline actions and targets. */
const BOOT_POLICY_REQUESTS = [
  { operation: 'api.call', target: 'object:nanocore', resourceKind: 'core-api' },
  {
    operation: 'vault.use',
    target: 'object:baseline-vault-secret',
    resourceKind: 'vault-reference',
  },
] as const;

const ProjectedBootKernelDecisionSchema = z
  .object({
    result: PermissionDecisionRetainedV1Schema.shape.result,
    reasonCode: z.string().min(1),
    kernelTrace: z
      .object({
        matchedAssociations: z.array(z.string()),
        matchedProhibitions: z.array(z.string()),
      })
      .strict(),
  })
  .strict();

const BootSelfCheckInputSchema = z
  .object({
    bootId: z.string().min(1),
    policySnapshotId: z.string().min(1),
    decisions: z.tuple([ProjectedBootKernelDecisionSchema, ProjectedBootKernelDecisionSchema]),
    now: TimestampSchema.optional(),
  })
  .strict();

export type BootSelfCheckInput = z.infer<typeof BootSelfCheckInputSchema>;

const PermissionDecisionRecordInputSchema = z
  .object({
    ownerScope: z.enum(['server', 'workspace', 'user']),
    dbKey: z.string().min(1),
    workspaceId: WorkspaceIdSchema.nullable().optional(),
    decision: PreparedControlPermissionDecisionSchema,
  })
  .strict();

type PermissionDecisionRecordInput = z.infer<typeof PermissionDecisionRecordInputSchema>;

const StatementUseCountReadInputSchema = z
  .object({
    ownerScope: z.enum(['workspace', 'user']),
    dbKey: z.string().min(1),
    workspaceId: WorkspaceIdSchema.nullable(),
    reference: PolicyStatementReferenceV1Schema,
  })
  .strict();

type StatementUseCountReadInput = z.infer<typeof StatementUseCountReadInputSchema>;

const ServerPermissionListFilterSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('policy-write'),
      policyRevision: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('containment'),
      decisionId: PermissionDecisionIdSchema,
    })
    .strict(),
]);

export type ServerPermissionListFilter = z.infer<typeof ServerPermissionListFilterSchema>;

const PermissionDecisionListInputSchema = z
  .object({
    ownerScope: z.enum(['server', 'workspace', 'user']),
    dbKey: z.string().min(1),
    workspaceId: WorkspaceIdSchema.nullable().optional(),
    caller: z.unknown(),
    filter: ServerPermissionListFilterSchema.optional(),
  })
  .strict();

type PermissionDecisionListInput = {
  readonly ownerScope: 'server' | 'workspace' | 'user';
  readonly dbKey: string;
  readonly workspaceId?: string | null | undefined;
  readonly caller: StorageCaller;
  readonly filter?: ServerPermissionListFilter | undefined;
};

/** Projected immutable permission decision row returned from off-Main reads. */
export type StoredPermissionDecisionRecord = ReturnType<typeof readPermissionDecisionRowV1>;

const PERMISSION_PAGE_STEP = 200;

/** One page of permission decisions, newest first, filtered to caller-visible Threads. */
export interface PermissionDecisionPage {
  readonly decisions: readonly StoredPermissionDecisionRecord[];
  readonly more: boolean;
}

const PermissionDecisionPageInputSchema = z
  .object({
    ownerScope: z.enum(['server', 'workspace']),
    dbKey: z.string().min(1),
    workspaceId: WorkspaceIdSchema.nullable(),
    caller: z.unknown(),
    after: z
      .strictObject({
        createdAt: z.string().min(1),
        decisionId: PermissionDecisionIdSchema,
      })
      .optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

type PermissionDecisionPageInput = Omit<
  z.output<typeof PermissionDecisionPageInputSchema>,
  'caller'
> & {
  readonly caller: StorageCaller;
};

const PermissionDecisionReadInputSchema = z.strictObject({
  dbKey: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  decisionId: PermissionDecisionIdSchema,
  caller: z.unknown(),
});

type PermissionDecisionReadInput = Omit<
  z.output<typeof PermissionDecisionReadInputSchema>,
  'caller'
> & {
  readonly caller: StorageCaller;
};

const ConfigApplyScopeSchema = z.strictObject({
  actorId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
});

const ConfigApplySenderSchema = z.strictObject({
  actor: ActorRefSchema,
  authentication: AuditAuthenticationSchema.optional(),
});

const ConfigApplyStartInputSchema = z.strictObject({
  caller: z.unknown(),
  sender: ConfigApplySenderSchema,
  startAuditEventId: AuditEventIdSchema,
  requestId: RequestIdSchema,
  scope: ConfigApplyScopeSchema,
  inputHash: z.string().min(1),
  resource: z.string().min(1),
  summary: z.string().min(1),
});

type ConfigApplyStartInput = Omit<z.output<typeof ConfigApplyStartInputSchema>, 'caller'> & {
  readonly caller: StorageCaller;
};

const ConfigApplyStartResultSchema = z.strictObject({
  startAuditEventId: AuditEventIdSchema,
});

const ConfigApplyFinishInputSchema = z.strictObject({
  caller: z.unknown(),
  sender: ConfigApplySenderSchema,
  startAuditEventId: AuditEventIdSchema.nullable(),
  requestId: RequestIdSchema,
  scope: ConfigApplyScopeSchema,
  semanticInput: z.record(z.string(), z.unknown()),
  outcomeArtifactId: ArtifactIdSchema,
  action: z.enum(['policy.write', 'administration.configuration.apply']),
  resource: z.string().min(1),
  outcome: z.enum(['succeeded', 'failed', 'unknown']).optional(),
  summary: z.string().min(1).optional(),
  permissionDecisionId: PermissionDecisionIdSchema.nullable().optional(),
  policyWriteOutcome: PolicyWriteOutcomeV1Schema.optional(),
});

type ConfigApplyFinishInput = Omit<z.output<typeof ConfigApplyFinishInputSchema>, 'caller'> & {
  readonly caller: StorageCaller;
};

const ConfigApplyFinishResultSchema = z.strictObject({
  outcomeArtifactId: ArtifactIdSchema,
});

function threadIdOfSubject(subject: unknown): string | null {
  if (!subject || typeof subject !== 'object') return null;
  return optionalStringField((subject as Record<string, unknown>).process, 'threadId') || null;
}

function threadIdOfContext(context: unknown): string | null {
  return optionalStringField(context, 'threadId') || threadIdOfSubject(context);
}

/**
 * Whether the caller may read a Workspace decision. It is judged on the stored row before the record
 * is decoded, so a damaged record says nothing about a Thread that the caller may not open.
 */
function readerOfPermissionDecisions(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller
): (row: PermissionDecisionRow) => boolean {
  const visibleThreads = new Map<string, boolean>();
  return (row) => {
    const threadId =
      threadIdOfContext(JSON.parse(row.context_summary_json)) ??
      threadIdOfSubject(
        row.mediation_json === null
          ? JSON.parse(row.subject_summary_json)
          : JSON.parse(row.mediation_json)?.subject
      );
    if (!threadId) return true;
    let answer = visibleThreads.get(threadId);
    if (answer === undefined) {
      const thread = readThreadRow(tx, { kind: 'workspace', workspaceId }, threadId);
      answer = thread !== null && mayReadThreadRecord(thread.thread, caller);
      visibleThreads.set(threadId, answer);
    }
    return answer;
  };
}

/** One Workspace decision that the caller may read, or null for every other reason. */
function readPermissionDecisionInTx(
  tx: StorageReadTx,
  { workspaceId, decisionId, caller }: PermissionDecisionReadInput
): StoredPermissionDecisionRecord | null {
  const row = tx.get<PermissionDecisionRow>(
    `SELECT ${PERMISSION_DECISION_COLUMNS} FROM permission_decisions
     WHERE decision_id = ? AND owner_scope = 'workspace' AND workspace_id = ?`,
    decisionId,
    workspaceId
  );
  if (!row) return null;
  try {
    if (!readerOfPermissionDecisions(tx, workspaceId, caller)(row)) return null;
  } catch (error) {
    // A row that does not even name its Thread is not shown to anybody.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return readPermissionDecisionRowV1(row);
}

function readPermissionDecisionPageInTx(
  tx: StorageReadTx,
  payload: PermissionDecisionPageInput
): PermissionDecisionPage {
  const { ownerScope, workspaceId, caller, limit = Number.POSITIVE_INFINITY } = payload;
  const decisions: StoredPermissionDecisionRecord[] = [];
  const mayRead =
    ownerScope === 'workspace' ? readerOfPermissionDecisions(tx, workspaceId!, caller) : null;
  let after = payload.after;
  for (;;) {
    const baseConditions =
      ownerScope === 'workspace' ? ['owner_scope = ?', 'workspace_id = ?'] : ['owner_scope = ?'];
    const baseParams: unknown[] =
      ownerScope === 'workspace' ? ['workspace', workspaceId] : ['server'];
    const conditions = [
      ...baseConditions,
      ...(after ? ['(created_at, decision_id) < (?, ?)'] : []),
    ];
    const rows = tx.all<PermissionDecisionRow>(
      `SELECT ${PERMISSION_DECISION_COLUMNS}
       FROM permission_decisions
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, decision_id DESC
       LIMIT ${PERMISSION_PAGE_STEP}`,
      ...baseParams,
      ...(after ? [after.createdAt, after.decisionId] : [])
    );
    for (const row of rows) {
      if (mayRead && !mayRead(row)) continue;
      const decision = readPermissionDecisionRowV1(row);
      if (decisions.length === limit) return { decisions, more: true };
      decisions.push(decision);
    }
    const last = rows.at(-1);
    if (!last || rows.length < PERMISSION_PAGE_STEP) return { decisions, more: false };
    after = { createdAt: last.created_at, decisionId: last.decision_id };
  }
}

const CONFIG_APPLY_FINISH_MARKER = / \[outcome=(ar_[0-9a-f-]+) input=([0-9a-f]{64})\]$/;

function formatConfigApplyFinishSummary(
  summary: string,
  outcomeArtifactId: string,
  inputHash: string
): string {
  return `${summary} [outcome=${outcomeArtifactId} input=${inputHash}]`;
}

function readConfigApplyStartAudit(
  tx: StorageReadTx,
  requestId: string,
  scope: z.output<typeof ConfigApplyScopeSchema>
): { readonly auditEventId: string } | null {
  const rows = tx.all<{ readonly auditEventId: string }>(
    `SELECT audit_event_id AS auditEventId FROM audit_events
     WHERE request_id = ?
       AND action = 'administration.configuration.apply.start'
       AND actor_json = ?
       AND workspace_id = ?`,
    requestId,
    JSON.stringify({ kind: 'user', id: scope.actorId }),
    scope.workspaceId
  );
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'config-apply-start-ambiguous',
      stage: 'load',
    });
  }
  return rows[0]!;
}

const PolicyWriteEffectSchema = z.enum(['none', 'took-effect', 'unknown']);

/**
 * Whether a Policy write ever took effect on this server. A write that was admitted and then refused
 * did not; `unknown` is a write that began, no longer runs and has no recorded outcome.
 */
export type PolicyWriteEffect = z.infer<typeof PolicyWriteEffectSchema>;

function readPolicyWriteEffectInTx(
  tx: StorageReadTx,
  running: readonly string[]
): PolicyWriteEffect {
  let effect: PolicyWriteEffect = 'none';
  for (const { decisionId, contextSummary } of listServerPermissionDecisionsInTx(tx, {
    kind: 'policy-write',
  })) {
    const finish = tx.get<{ readonly outcome: string; readonly recorded: string | null }>(
      `SELECT outcome, policy_write_outcome_json AS recorded FROM audit_events
       WHERE permission_decision_id = ? AND action = 'policy.write'`,
      decisionId
    );
    if (finish) {
      const written =
        finish.recorded === null
          ? finish.outcome === 'succeeded'
          : PolicyWriteOutcomeV1Schema.parse(JSON.parse(finish.recorded)).persistedRevision !==
            null;
      if (written) return 'took-effect';
      continue;
    }
    const { requestId } = contextSummary as { readonly requestId?: unknown };
    const begun =
      typeof requestId === 'string' &&
      !running.includes(decisionId) &&
      tx.get(
        `SELECT 1 FROM audit_events
         WHERE request_id = ? AND action = 'administration.configuration.apply.start'
           AND resource = 'policy:server'`,
        requestId
      );
    if (begun) effect = 'unknown';
  }
  return effect;
}

function readConfigApplyFinishAudit(
  tx: StorageReadTx,
  requestId: string,
  scope: z.output<typeof ConfigApplyScopeSchema>
): { readonly outcomeArtifactId: string; readonly inputHash: string } | null {
  const rows = tx.all<{ readonly summary: string }>(
    `SELECT summary FROM audit_events
     WHERE request_id = ?
       AND actor_json = ?
       AND workspace_id = ?
       AND action IN ('policy.write', 'administration.configuration.apply')`,
    requestId,
    JSON.stringify({ kind: 'user', id: scope.actorId }),
    scope.workspaceId
  );
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'config-apply-finish-ambiguous',
      stage: 'load',
    });
  }
  const match = CONFIG_APPLY_FINISH_MARKER.exec(rows[0]!.summary);
  if (!match || !isEntityId('ar', match[1]!)) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'config-apply-finish-provenance',
      stage: 'load',
    });
  }
  return { outcomeArtifactId: match[1]!, inputHash: match[2]! };
}

function optionalStringField(value: unknown, field: string): string | null {
  if (!value || typeof value !== 'object') return null;
  const fieldValue = (value as Record<string, unknown>)[field];
  return typeof fieldValue === 'string' ? fieldValue : null;
}

function permissionAuditOutcome(
  result: PermissionDecisionResult
): 'succeeded' | 'failed' | 'denied' | 'cancelled' {
  if (result === 'deny') return 'denied';
  return result === 'error' ? 'failed' : 'succeeded';
}

function permissionAuditSeverity(result: PermissionDecisionResult): 'info' | 'warning' | 'error' {
  if (result === 'allow' || result === 'not_applicable') return 'info';
  return result === 'error' ? 'error' : 'warning';
}

/** The result of one decision about this Workspace, or null when no such decision is stored. */
export function readPermissionDecisionResultInTx(
  tx: StorageReadTx,
  workspaceId: string,
  decisionId: string
): PermissionDecisionResult | null {
  const row = tx.get<PermissionDecisionRow>(
    `SELECT ${PERMISSION_DECISION_COLUMNS} FROM permission_decisions
     WHERE decision_id = ? AND owner_scope = 'workspace' AND workspace_id = ?`,
    decisionId,
    workspaceId
  );
  return row ? readPermissionDecisionRowV1(row).result : null;
}

/** Counts exact statement consumption from immutable final allows inside a read or write tx. */
export function readPolicyStatementUseCountInTx(
  tx: StorageReadTx,
  scope: { readonly kind: 'user' } | { readonly kind: 'workspace'; readonly workspaceId: string },
  reference: PolicyDecisionV1['consumedStatements'][number]
): number {
  const statement = PolicyStatementReferenceV1Schema.parse(reference);
  const rows =
    scope.kind === 'user'
      ? tx.all(
          `SELECT * FROM permission_decisions
           WHERE owner_scope = 'user' AND workspace_id IS NULL AND result = 'allow'`
        )
      : tx.all(
          `SELECT * FROM permission_decisions
           WHERE owner_scope = 'workspace' AND workspace_id = ? AND result = 'allow'`,
          scope.workspaceId
        );
  return rows
    .map(readPermissionDecisionRowV1)
    .filter(
      ({ mediation }) =>
        mediation?.role === 'final' &&
        mediation.kernel?.effect === 'allow' &&
        mediation.consumedStatements.some(
          ({ id, digest }) => id === statement.id && digest === statement.digest
        )
    ).length;
}

/** Inserts one immutable permission decision row and its atomic linked audit inside `tx`. */
export function recordProductPermissionDecisionInTx(
  tx: StorageWriteTx,
  input: {
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly decision: PreparedControlPermissionDecision;
  }
): void {
  const { ownerScope, workspaceId, decision } = input;
  if (decision.result === 'require_approval' && !decision.requiredApprovalKind) {
    throw new Error('require_approval permission decisions require requiredApprovalKind.');
  }
  if (ownerScope === 'workspace' && !workspaceId) {
    throw new Error('Workspace-scoped permission decisions require workspaceId.');
  }
  if (ownerScope === 'user' && workspaceId !== null) {
    throw new Error('User-scoped permission decisions must not carry workspaceId.');
  }

  const now = new Date(decision.now);
  const createdAt = now.toISOString();
  const auditEventId = decision.auditEventId ?? allocateEntityId('aud');
  const retained = writeRetainedV1(decision);
  const evaluatedRules =
    decision.evaluatedRules === undefined
      ? undefined
      : PolicyEvaluatedRulesV1Schema.parse(decision.evaluatedRules);
  const mediation = PermissionDecisionRetainedV1Schema.parse({
    ...decision,
    ownerScope,
    mediation:
      decision.mediation === undefined
        ? undefined
        : PolicyDecisionV1Schema.parse(decision.mediation),
    ...(evaluatedRules === undefined ? {} : { evaluatedRules }),
    workspaceId,
    requiredApprovalKind: decision.requiredApprovalKind ?? null,
    approvalId: decision.approvalId ?? null,
    auditEventId,
    createdAt,
  }).mediation;
  if (mediation && decision.enforcementPoint !== `${mediation.operation}@${mediation.stage}`) {
    throw new Error('PermissionDecision enforcement point projection is inconsistent.');
  }
  const policyInvocation =
    decision.policyInvocation === undefined
      ? undefined
      : PolicyInvocationV1Schema.parse(decision.policyInvocation);
  if (
    policyInvocation &&
    (mediation?.role !== 'gate' ||
      policyInvocation.mode !== 'gate' ||
      decision.auditEventId ||
      !auditEventId ||
      policyInvocation.operation !== mediation.operation ||
      policyInvocation.stage !== mediation.stage ||
      policyInvocation.policyRevision !== decision.policySnapshotId ||
      policyInvocation.authorizationRevision !== mediation.authorizationRevision ||
      policyInvocation.proposalDigest !== mediation.proposalDigest ||
      !isDeepStrictEqual(policyInvocation.binding, mediation.binding) ||
      !isDeepStrictEqual(policyInvocation.subject, mediation.subject) ||
      policyInvocation.capabilityCallId !==
        optionalStringField(decision.contextSummary, 'capabilityCallId'))
  ) {
    throw new Error('Gate Policy invocation must match its decision and atomic linked Audit.');
  }
  const uses =
    decision.uses === undefined
      ? []
      : z
          .array(
            z
              .object({
                statement: PolicyStatementReferenceV1Schema,
                limit: z.number().int().positive(),
              })
              .strict()
          )
          .min(1)
          .parse(decision.uses);
  if (uses.length || (mediation?.consumedStatements.length ?? 0)) {
    if (
      !((ownerScope === 'workspace' && workspaceId !== null) || ownerScope === 'user') ||
      mediation?.role !== 'final' ||
      decision.result !== 'allow' ||
      mediation.kernel?.effect !== 'allow' ||
      decision.auditEventId ||
      (ownerScope === 'workspace' &&
        mediation.subject.process !== null &&
        mediation.subject.process.workspaceId !== workspaceId)
    ) {
      throw new Error(
        'Finite Policy uses require a final owner-scoped allow and atomic linked Audit.'
      );
    }
    const requested = uses
      .map(({ statement }) => JSON.stringify([statement.id, statement.digest]))
      .sort();
    const consumed = mediation.consumedStatements
      .map(({ id, digest }) => JSON.stringify([id, digest]))
      .sort();
    if (
      new Set(requested).size !== requested.length ||
      JSON.stringify(requested) !== JSON.stringify(consumed)
    ) {
      throw new Error('Consumed Policy statements must exactly match requested finite-use limits.');
    }
  }

  for (const { statement, limit } of uses) {
    const count = readPolicyStatementUseCountInTx(
      tx,
      ownerScope === 'user' ? { kind: 'user' } : { kind: 'workspace', workspaceId: workspaceId! },
      statement
    );
    if (count >= limit) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Policy',
        check: 'statement-uses',
        stage: 'apply',
      });
    }
  }

  tx.run(
    `INSERT INTO permission_decisions (
      decision_id,
      schema_version,
      owner_scope,
      workspace_id,
      policy_engine_version,
      policy_snapshot_id,
      subject_summary_json,
      action,
      resource_summary_json,
      context_summary_json,
      result,
      reason_code,
      enforcement_point,
      mediation_json,
      evaluated_rules_json,
      required_approval_kind,
      approval_id,
      audit_event_id,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    decision.decisionId,
    retained.schemaVersion,
    ownerScope,
    workspaceId,
    decision.policyEngineVersion,
    decision.policySnapshotId,
    JSON.stringify(mediation ? null : decision.subjectSummary),
    decision.action,
    JSON.stringify(decision.resourceSummary),
    JSON.stringify(decision.contextSummary),
    decision.result,
    decision.reasonCode,
    mediation ? '' : decision.enforcementPoint,
    mediation === undefined ? null : JSON.stringify(mediation),
    evaluatedRules === undefined ? null : JSON.stringify(evaluatedRules),
    decision.requiredApprovalKind ?? null,
    decision.approvalId ?? null,
    auditEventId,
    createdAt
  );

  const existingAudit = decision.auditEventId
    ? tx.get<{
        readonly audit_event_id: string;
        readonly permission_decision_id: string | null;
      }>(
        'SELECT audit_event_id, permission_decision_id FROM audit_events WHERE audit_event_id = ?',
        decision.auditEventId
      )
    : undefined;
  if (existingAudit) {
    if (existingAudit.permission_decision_id !== decision.decisionId) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Policy',
        check: 'linked-audit',
        stage: 'apply',
      });
    }
  } else {
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        action: 'permission.decision',
        actor: decision.auditActor ?? null,
        ...(decision.auditDelegatedBy === undefined
          ? {}
          : { delegatedBy: decision.auditDelegatedBy }),
        auditEventId,
        category: 'approval',
        capabilityCallId: optionalStringField(decision.contextSummary, 'capabilityCallId'),
        errorCode: decision.result === 'error' ? decision.reasonCode : null,
        itemId: optionalStringField(decision.contextSummary, 'itemId'),
        now,
        outcome: permissionAuditOutcome(decision.result),
        permissionDecisionId: decision.decisionId,
        ...(policyInvocation === undefined ? {} : { policyInvocation }),
        requestId: optionalStringField(decision.contextSummary, 'requestId'),
        resource: `permission:${decision.action}`,
        severity: permissionAuditSeverity(decision.result),
        summary: `Permission decision ${decision.result}: ${decision.action}`,
        threadId: optionalStringField(decision.contextSummary, 'threadId'),
        turnId: optionalStringField(decision.contextSummary, 'turnId'),
        workspaceId: ownerScope === 'workspace' ? workspaceId : null,
      })
    );
  }
}

/** Idempotently records both boot policy self-check decisions and linked audits in one Core tx. */
export function recordBootPolicySelfCheckDecisionsInTx(
  tx: StorageWriteTx,
  input: BootSelfCheckInput
): void {
  const bootRows = tx.all<PermissionDecisionRow>(
    `SELECT * FROM permission_decisions
     WHERE owner_scope = 'server' AND enforcement_point = 'boot.policy.self_check'`
  );
  const existingRows = bootRows.filter(
    (row) =>
      optionalStringField(readPermissionDecisionRowV1(row).contextSummary, 'bootId') ===
      input.bootId
  );
  if (existingRows.length !== 0 && existingRows.length !== BOOT_POLICY_REQUESTS.length) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'boot-self-check',
      stage: 'apply',
    });
  }
  for (const [index, request] of BOOT_POLICY_REQUESTS.entries()) {
    const processRef = 'process:nanocore';
    const facts = input.decisions[index]!;
    const existing = existingRows.filter((row) => row.action === request.operation);
    if (existingRows.length > 0 && existing.length !== 1) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Policy',
        check: 'boot-self-check',
        stage: 'apply',
      });
    }
    const row = existing[0];
    if (row) {
      const linkedAudit = tx.get<Record<string, unknown>>(
        'SELECT * FROM audit_events WHERE audit_event_id = ?',
        row.audit_event_id
      );
      if (linkedAudit) {
        try {
          readAuditEventRowV1(linkedAudit);
        } catch (cause) {
          throw new StorageOperationRefusalError(
            'recovery_required',
            {
              owner: 'Policy',
              check: 'boot-self-check',
              stage: 'apply',
            },
            { cause }
          );
        }
      }
      const expectedAudit = {
        audit_event_id: row.audit_event_id,
        permission_decision_id: row.decision_id,
        workspace_id: null,
        protocol_version: null,
        thread_id: null,
        turn_id: null,
        item_id: null,
        capability_call_id: null,
        vault_grant_id: null,
        request_id: null,
        actor_json: null,
        subject_json: null,
        agent_id: null,
        launch_id: null,
        category: 'approval',
        action: 'permission.decision',
        resource: `permission:${request.operation}`,
        resource_revision: null,
        outcome: permissionAuditOutcome(row.result),
        severity: permissionAuditSeverity(row.result),
        summary: `Permission decision ${row.result}: ${request.operation}`,
        error_code: null,
        created_at: row.created_at,
        occurred_at: row.created_at,
      };
      if (
        !isEntityId('pd', row.decision_id) ||
        row.decision_id.split('_')[1]?.[14] !== '7' ||
        row.workspace_id !== null ||
        row.policy_engine_version !== 'policy-kernel:v1' ||
        row.policy_snapshot_id !== input.policySnapshotId ||
        row.result !== facts.result ||
        row.reason_code !== facts.reasonCode ||
        row.required_approval_kind !== null ||
        row.approval_id !== null ||
        optionalStringField(JSON.parse(row.subject_summary_json), 'id') !== processRef ||
        optionalStringField(JSON.parse(row.subject_summary_json), 'kind') !== 'process' ||
        optionalStringField(JSON.parse(row.resource_summary_json), 'id') !== request.target ||
        optionalStringField(JSON.parse(row.resource_summary_json), 'kind') !==
          request.resourceKind ||
        JSON.parse(row.context_summary_json).boot !== true ||
        !isEntityId('aud', row.audit_event_id) ||
        !linkedAudit ||
        Object.entries(expectedAudit).some(([key, value]) => linkedAudit[key] !== value)
      ) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Policy',
          check: 'boot-self-check',
          stage: 'apply',
        });
      }
      continue;
    }
    recordProductPermissionDecisionInTx(tx, {
      ownerScope: 'server',
      workspaceId: null,
      decision: {
        decisionId: allocateEntityId('pd'),
        result: facts.result,
        reasonCode: facts.reasonCode,
        policyEngineVersion: 'policy-kernel:v1',
        policySnapshotId: input.policySnapshotId,
        subjectSummary: { id: processRef, kind: 'process' },
        action: request.operation,
        resourceSummary: { id: request.target, kind: request.resourceKind },
        contextSummary: { boot: true, bootId: input.bootId, kernelTrace: facts.kernelTrace },
        enforcementPoint: 'boot.policy.self_check',
        evaluatedRules: { schemaVersion: 1, entries: [], truncated: false },
        now: input.now ?? new Date().toISOString(),
      },
    });
  }
}

function listWorkspacePermissionDecisionsInTx(
  tx: StorageReadTx,
  workspaceId: string
): StoredPermissionDecisionRecord[] {
  const rows = tx.all<PermissionDecisionRow>(
    `SELECT ${PERMISSION_DECISION_COLUMNS}
     FROM permission_decisions
     WHERE owner_scope = 'workspace' AND workspace_id = ?
     ORDER BY created_at ASC, decision_id ASC`,
    workspaceId
  );
  return rows.map((row) => {
    const decision = readPermissionDecisionRowV1(row);
    if (decision.ownerScope !== 'workspace' || !decision.workspaceId) {
      throw new Error('Exported permission decision row must be workspace-scoped.');
    }
    return decision;
  });
}

/** Same Server decisions as admittedPolicyWrites, read inside the switch transaction. */
export function policyWritesInTx(tx: StorageReadTx): number {
  return listServerPermissionDecisionsInTx(tx, { kind: 'policy-write' }).length;
}

function listServerPermissionDecisionsInTx(
  tx: StorageReadTx,
  filter?: ServerPermissionListFilter
): StoredPermissionDecisionRecord[] {
  let rows: PermissionDecisionRow[];
  if (filter?.kind === 'containment') {
    const row = tx.get<PermissionDecisionRow>(
      `SELECT ${PERMISSION_DECISION_COLUMNS}
       FROM permission_decisions
       WHERE decision_id = ?
         AND owner_scope = 'server'
         AND action = 'security.containment'
         AND result = 'allow'`,
      filter.decisionId
    );
    rows = row ? [row] : [];
  } else if (filter?.kind === 'policy-write') {
    rows =
      filter.policyRevision === undefined
        ? tx.all<PermissionDecisionRow>(
            `SELECT ${PERMISSION_DECISION_COLUMNS}
             FROM permission_decisions
             WHERE owner_scope = 'server'
               AND action = 'workspace.configure'
               AND result = 'allow'
               AND json_extract(context_summary_json, '$.operation') = 'policy.write'
             ORDER BY created_at ASC, decision_id ASC`
          )
        : tx.all<PermissionDecisionRow>(
            `SELECT ${PERMISSION_DECISION_COLUMNS}
             FROM permission_decisions
             WHERE owner_scope = 'server'
               AND action = 'workspace.configure'
               AND result = 'allow'
               AND json_extract(context_summary_json, '$.operation') = 'policy.write'
               AND json_extract(resource_summary_json, '$.policyRevision') = ?
             ORDER BY created_at ASC, decision_id ASC`,
            filter.policyRevision
          );
  } else {
    rows = tx.all<PermissionDecisionRow>(
      `SELECT ${PERMISSION_DECISION_COLUMNS}
       FROM permission_decisions
       WHERE owner_scope = 'server'
       ORDER BY created_at ASC, decision_id ASC`
    );
  }
  return rows.map((row) => {
    const decision = readPermissionDecisionRowV1(row);
    if (decision.ownerScope !== 'server' || decision.workspaceId !== null) {
      throw new Error('Server permission decision row must be server-scoped.');
    }
    return decision;
  });
}

function listUserPermissionDecisionsInTx(tx: StorageReadTx): StoredPermissionDecisionRecord[] {
  return tx
    .all<PermissionDecisionRow>(
      `SELECT ${PERMISSION_DECISION_COLUMNS}
       FROM permission_decisions
       ORDER BY created_at ASC, decision_id ASC`
    )
    .map((row) => {
      const decision = readPermissionDecisionRowV1(row);
      if (decision.ownerScope !== 'user' || decision.workspaceId !== null) {
        throw new Error('User permission decision row must be User-scoped.');
      }
      return decision;
    });
}

/** Sealed Policy storage operations registered in `storage-operations/policy.ts`. */
export const policyStorageOperations = defineOwnerStorageOperations('Policy', {
  permissionDecisionRecord: {
    kind: 'write',
    op: 'policy.permission-decision.record',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): PermissionDecisionRecordInput =>
      PermissionDecisionRecordInputSchema.parse(payload),
    bindSubject: (payload: PermissionDecisionRecordInput) => payload.dbKey,
    authorize: (_ctx: StorageReadContext, _payload: PermissionDecisionRecordInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: PermissionDecisionRecordInput): null => {
      const expectedScope = payload.ownerScope === 'server' ? 'core' : payload.ownerScope;
      if (ctx.scope !== expectedScope) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Policy',
          check: 'scope',
          stage: 'apply',
        });
      }
      if (
        payload.ownerScope === 'workspace' &&
        payload.workspaceId !== ctx.dbKey.slice('workspace:'.length)
      ) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Policy',
          check: 'workspace-scope',
          stage: 'apply',
        });
      }
      recordProductPermissionDecisionInTx(ctx.tx, {
        ownerScope: payload.ownerScope,
        workspaceId: payload.workspaceId ?? null,
        decision: payload.decision,
      });
      return null;
    },
  },

  bootSelfCheckRecord: {
    kind: 'write',
    op: 'policy.boot-self-check.record',
    families: ['core'],
    validateInput: (payload: unknown): BootSelfCheckInput =>
      BootSelfCheckInputSchema.parse(payload),
    bindSubject: (_payload: BootSelfCheckInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: BootSelfCheckInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: BootSelfCheckInput): null => {
      recordBootPolicySelfCheckDecisionsInTx(ctx.tx, payload);
      return null;
    },
  },

  statementUseCountRead: {
    kind: 'read',
    op: 'policy.statement-uses.read',
    families: ['workspace', 'user'],
    validateInput: (payload: unknown): StatementUseCountReadInput =>
      StatementUseCountReadInputSchema.parse(payload),
    bindSubject: (payload: StatementUseCountReadInput) => payload.dbKey,
    authorize: (_ctx: StorageReadContext, _payload: StatementUseCountReadInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.number().int().nonnegative().parse(value),
    handler: (ctx: StorageReadContext, payload: StatementUseCountReadInput): number =>
      readPolicyStatementUseCountInTx(
        ctx.tx,
        payload.ownerScope === 'user'
          ? { kind: 'user' }
          : { kind: 'workspace', workspaceId: payload.workspaceId! },
        payload.reference
      ),
  },

  permissionDecisionList: {
    kind: 'read',
    op: 'policy.permission-decision.list',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): PermissionDecisionListInput => {
      const parsed = PermissionDecisionListInputSchema.parse(payload);
      return {
        ...parsed,
        caller: parseStorageCaller(parsed.caller),
      };
    },
    bindSubject: (payload: PermissionDecisionListInput) => payload.dbKey,
    authorize: (ctx: StorageReadContext, payload: PermissionDecisionListInput) => {
      if (ctx.scope === 'workspace') {
        return authorizeWorkspaceCaller(ctx, ctx.dbKey.slice('workspace:'.length), payload.caller);
      }
      if (ctx.scope === 'core') {
        return authorizeServerCaller(payload.caller);
      }
      const userId = ctx.dbKey.slice('user:'.length);
      return payload.caller.kind === 'core' ||
        payload.caller.isDeploymentAdministrator ||
        payload.caller.userId === userId
        ? { allowed: true as const, grant: payload.caller }
        : { allowed: false as const, refusal: 'forbidden' as const };
    },
    validateOutput: (value: unknown) => value as StoredPermissionDecisionRecord[],
    handler: (
      ctx: StorageReadContext,
      payload: PermissionDecisionListInput
    ): StoredPermissionDecisionRecord[] => {
      if (payload.ownerScope === 'workspace') {
        return listWorkspacePermissionDecisionsInTx(
          ctx.tx,
          payload.workspaceId ?? ctx.dbKey.slice('workspace:'.length)
        );
      }
      if (payload.ownerScope === 'user') {
        return listUserPermissionDecisionsInTx(ctx.tx);
      }
      return listServerPermissionDecisionsInTx(ctx.tx, payload.filter);
    },
  },

  policyWriteEffect: {
    kind: 'read',
    op: 'policy.write-effect',
    families: ['core'],
    validateInput: (
      payload: unknown
    ): { readonly caller: StorageCaller; readonly running: readonly string[] } => {
      const input = z.strictObject({ caller: z.unknown(), running: z.array(z.string()) });
      const { caller, running } = input.parse(payload);
      return { caller: parseStorageCaller(caller), running };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: { readonly caller: StorageCaller }) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) => PolicyWriteEffectSchema.parse(value),
    handler: (
      ctx: StorageReadContext,
      { running }: { readonly running: readonly string[] }
    ): PolicyWriteEffect => readPolicyWriteEffectInTx(ctx.tx, running),
  },

  permissionDecisionPage: {
    kind: 'read',
    op: 'policy.permission-decision.page',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): PermissionDecisionPageInput => {
      const parsed = PermissionDecisionPageInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Policy', check: 'permission-page-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      if (parsed.data.ownerScope === 'workspace' && !parsed.data.workspaceId) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Policy',
          check: 'permission-page-workspace',
          stage: 'validate',
        });
      }
      return {
        ...parsed.data,
        caller: parseStorageCaller(parsed.data.caller),
      };
    },
    bindSubject: (payload: PermissionDecisionPageInput) => payload.dbKey,
    authorize: (ctx: StorageReadContext, payload: PermissionDecisionPageInput) =>
      payload.ownerScope === 'workspace'
        ? authorizeWorkspaceCaller(ctx, payload.workspaceId!, payload.caller)
        : authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) => value as PermissionDecisionPage,
    handler: (
      ctx: StorageReadContext,
      payload: PermissionDecisionPageInput
    ): PermissionDecisionPage => readPermissionDecisionPageInTx(ctx.tx, payload),
  },

  permissionDecisionRead: {
    kind: 'read',
    op: 'policy.permission-decision.read',
    families: ['workspace'],
    validateInput: (payload: unknown): PermissionDecisionReadInput => {
      const parsed = PermissionDecisionReadInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Policy', check: 'permission-read-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return { ...parsed.data, caller: parseStorageCaller(parsed.data.caller) };
    },
    bindSubject: (payload: PermissionDecisionReadInput) => payload.dbKey,
    authorize: (ctx: StorageReadContext, payload: PermissionDecisionReadInput) =>
      authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller),
    validateOutput: (value: unknown) => value as StoredPermissionDecisionRecord | null,
    handler: (
      ctx: StorageReadContext,
      payload: PermissionDecisionReadInput
    ): StoredPermissionDecisionRecord | null => readPermissionDecisionInTx(ctx.tx, payload),
  },

  configApplyStart: {
    kind: 'write',
    op: 'policy.config-apply.start',
    families: ['core'],
    validateInput: (payload: unknown): ConfigApplyStartInput => {
      const parsed = ConfigApplyStartInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Policy', check: 'config-apply-start-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ConfigApplyStartInput) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) => ConfigApplyStartResultSchema.parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, payload: ConfigApplyStartInput) =>
        payload.startAuditEventId,
      key: (result: z.output<typeof ConfigApplyStartResultSchema>) => result.startAuditEventId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: ConfigApplyStartInput
    ): z.output<typeof ConfigApplyStartResultSchema> => {
      const existingFinish = readConfigApplyFinishAudit(ctx.tx, payload.requestId, payload.scope);
      if (existingFinish) {
        throw new StorageOperationRefusalError(
          existingFinish.inputHash !== payload.inputHash ? 'idempotency_key_conflict' : 'conflict',
          { owner: 'Policy', check: 'config-apply-start-finished', stage: 'load' }
        );
      }
      if (readConfigApplyStartAudit(ctx.tx, payload.requestId, payload.scope)) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Policy',
          check: 'config-apply-start-prior',
          stage: 'load',
        });
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          auditEventId: payload.startAuditEventId,
          workspaceId: payload.scope.workspaceId,
          actor: payload.sender.actor,
          ...(payload.sender.authentication
            ? { authentication: payload.sender.authentication }
            : {}),
          requestId: payload.requestId,
          action: 'administration.configuration.apply.start',
          category: 'system',
          resource: payload.resource,
          outcome: 'succeeded',
          summary: payload.summary,
          now: new Date(ctx.now),
        })
      );
      return { startAuditEventId: payload.startAuditEventId };
    },
  },

  configApplyFinish: {
    kind: 'write',
    op: 'policy.config-apply.finish',
    families: ['core'],
    validateInput: (payload: unknown): ConfigApplyFinishInput => {
      const parsed = ConfigApplyFinishInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Policy', check: 'config-apply-finish-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      const caller = parseStorageCaller(parsed.data.caller);
      assertActorIsCaller(parsed.data.sender.actor, caller);
      return { ...parsed.data, caller };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: ConfigApplyFinishInput) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) => ConfigApplyFinishResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: 'administration.configuration.apply',
      keyFromInput: (payload: ConfigApplyFinishInput) => ({
        requestId: payload.requestId,
        scope: payload.scope,
        semanticInput: payload.semanticInput,
        responseKind: 'artifact',
        responseId: payload.outcomeArtifactId,
      }),
      authorizeReplay: (_ctx: StorageReadContext, payload: ConfigApplyFinishInput) =>
        authorizeServerCaller(payload.caller),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: ConfigApplyFinishInput,
        expired
      ): EarlierRequest => {
        const finish = readConfigApplyFinishAudit(tx, payload.requestId, payload.scope);
        if (finish) {
          return compareWithEarlier(
            finish.outcomeArtifactId,
            { inputHash: finish.inputHash },
            { inputHash: sha256CanonicalJson(payload.semanticInput) }
          );
        }
        if (expired !== null) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'config-apply-expired-without-finish',
            stage: 'load',
          });
        }
        const start = readConfigApplyStartAudit(tx, payload.requestId, payload.scope);
        if (
          start &&
          (payload.startAuditEventId === null || payload.startAuditEventId !== start.auditEventId)
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'config-apply-interrupted',
            stage: 'load',
          });
        }
        return 'never-happened';
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ConfigApplyFinishInput) =>
        payload.outcomeArtifactId,
      key: (result: z.output<typeof ConfigApplyFinishResultSchema>) => result.outcomeArtifactId,
      project: (tx: StorageReadTx, payload: ConfigApplyFinishInput, { receipt }) => {
        const finish = readConfigApplyFinishAudit(tx, payload.requestId, payload.scope);
        const expectedOutcomeId = receipt?.responseId ?? payload.outcomeArtifactId;
        const expectedInputHash = sha256CanonicalJson(payload.semanticInput);
        if (
          !finish ||
          finish.outcomeArtifactId !== expectedOutcomeId ||
          finish.inputHash !== expectedInputHash
        ) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Policy',
            check: 'config-apply-finish-project',
            stage: 'project',
          });
        }
        return { outcomeArtifactId: finish.outcomeArtifactId };
      },
    },
    handler: (ctx: StorageWriteContext, payload: ConfigApplyFinishInput) => {
      if (
        payload.startAuditEventId === null ||
        payload.outcome === undefined ||
        payload.summary === undefined
      ) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Policy',
          check: 'config-apply-finish-fields',
          stage: 'apply',
        });
      }
      const start = readConfigApplyStartAudit(ctx.tx, payload.requestId, payload.scope);
      if (!start || start.auditEventId !== payload.startAuditEventId) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Policy',
          check: 'config-apply-finish-missing-start',
          stage: 'apply',
        });
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: payload.scope.workspaceId,
          actor: payload.sender.actor,
          ...(payload.sender.authentication
            ? { authentication: payload.sender.authentication }
            : {}),
          requestId: payload.requestId,
          ...(payload.permissionDecisionId
            ? { permissionDecisionId: payload.permissionDecisionId }
            : {}),
          ...(payload.policyWriteOutcome ? { policyWriteOutcome: payload.policyWriteOutcome } : {}),
          action: payload.action,
          category: 'system',
          resource: payload.resource,
          outcome: payload.outcome,
          summary: formatConfigApplyFinishSummary(
            payload.summary,
            payload.outcomeArtifactId,
            sha256CanonicalJson(payload.semanticInput)
          ),
          now: new Date(ctx.now),
        })
      );
    },
  },
});

const ops = policyStorageOperations.ops;

/** Records one permission decision + linked audit atomically off-Main. */
export async function recordPermissionDecisionOffMain(
  dataRoot: string,
  target: StorageDbTarget<'core' | 'workspace' | 'user'>,
  input: {
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly decision: PreparedControlPermissionDecision;
  }
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(target, ops.permissionDecisionRecord, {
    ownerScope: input.ownerScope,
    dbKey: target.dbKey,
    workspaceId: input.workspaceId,
    decision: input.decision,
  });
}

/** Records both boot policy self-check decisions + linked audits atomically off-Main. */
export async function recordBootPolicySelfCheckOffMain(
  dataRoot: string,
  input: BootSelfCheckInput
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), ops.bootSelfCheckRecord, input);
}

/** Counts finite Policy statement uses in a User or Workspace store off-Main. */
export async function readPolicyStatementUseCountOffMain(
  dataRoot: string,
  scope:
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'workspace'; readonly workspaceId: string },
  reference: PolicyDecisionV1['consumedStatements'][number]
): Promise<number> {
  const target =
    scope.kind === 'user'
      ? userTarget(dataRoot, scope.userId)
      : await workspaceTarget(dataRoot, scope.workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, ops.statementUseCountRead, {
    ownerScope: scope.kind,
    dbKey: target.dbKey,
    workspaceId: scope.kind === 'workspace' ? scope.workspaceId : null,
    reference,
  });
}

/** Lists server-scoped permission decisions off-Main with caller authorization. */
export async function listServerPermissionDecisionsOffMain(
  dataRoot: string,
  caller: StorageCaller,
  filter?: ServerPermissionListFilter
): Promise<StoredPermissionDecisionRecord[]> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), ops.permissionDecisionList, {
    ownerScope: 'server',
    dbKey: 'core',
    workspaceId: null,
    caller,
    ...(filter ? { filter } : {}),
  });
}

const runningPolicyWrites = new Map<string, Set<string>>();

/** Marks one admitted Policy write as running until the returned function is called. Its missing outcome is not an unknown one until then. */
export function beginPolicyWrite(dataRoot: string, decisionId: string): () => void {
  const running = runningPolicyWrites.get(dataRoot) ?? new Set();
  runningPolicyWrites.set(dataRoot, running.add(decisionId));
  return () => running.delete(decisionId);
}

/** Reads whether a Policy write ever took effect on this server. */
export async function readPolicyWriteEffectOffMain(
  dataRoot: string,
  caller: StorageCaller
): Promise<PolicyWriteEffect> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), ops.policyWriteEffect, {
    caller,
    running: [...(runningPolicyWrites.get(dataRoot) ?? [])],
  });
}

/** Lists workspace-scoped permission decisions off-Main with caller authorization. */
export async function listWorkspacePermissionDecisionsOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller
): Promise<StoredPermissionDecisionRecord[]> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, ops.permissionDecisionList, {
    ownerScope: 'workspace',
    dbKey: target.dbKey,
    workspaceId,
    caller,
  });
}

/** Reads one newest-first page of server permission decisions off-Main. */
export async function readServerPermissionDecisionsPageOffMain(
  dataRoot: string,
  caller: StorageCaller,
  options: {
    readonly after?: { readonly createdAt: string; readonly decisionId: string } | undefined;
    readonly limit?: number | undefined;
  } = {}
): Promise<PermissionDecisionPage> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), ops.permissionDecisionPage, {
    ownerScope: 'server',
    dbKey: 'core',
    workspaceId: null,
    caller,
    ...(options.after ? { after: options.after } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
}

/** Reads one newest-first page of workspace permission decisions off-Main, omitting hidden Threads. */
export async function readWorkspacePermissionDecisionsPageOffMain(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  options: {
    readonly after?: { readonly createdAt: string; readonly decisionId: string } | undefined;
    readonly limit?: number | undefined;
  } = {}
): Promise<PermissionDecisionPage> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, ops.permissionDecisionPage, {
    ownerScope: 'workspace',
    dbKey: target.dbKey,
    workspaceId,
    caller,
    ...(options.after ? { after: options.after } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
}

/** Reads one Workspace permission decision under the same rule for hidden Threads as its page. */
export async function readWorkspacePermissionDecisionOffMain(
  dataRoot: string,
  workspaceId: string,
  decisionId: string,
  caller: StorageCaller
): Promise<StoredPermissionDecisionRecord | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  return getCoreStorageClient(dataRoot).read(target, ops.permissionDecisionRead, {
    dbKey: target.dbKey,
    workspaceId,
    decisionId,
    caller,
  });
}

/**
 * Checks for an existing completed or interrupted configuration-apply command through the shared
 * `findReplay` path on `policy.config-apply.finish`, distinguishing replay, conflict, interrupted
 * start, and absent requests without duplicating receipt classification.
 */
export async function findConfigApplyReplayOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: z.output<typeof ConfigApplySenderSchema>;
    readonly requestId: string;
    readonly scope: z.output<typeof ConfigApplyScopeSchema>;
    readonly semanticInput: Record<string, unknown>;
    readonly outcomeArtifactId: string;
    readonly action: 'policy.write' | 'administration.configuration.apply';
    readonly resource: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly outcomeArtifactId: string } | null> {
  const replay = await getCoreStorageClient(dataRoot).findReplay(
    coreTarget(dataRoot),
    ops.configApplyFinish,
    {
      caller: input.caller,
      sender: input.sender,
      startAuditEventId: null,
      requestId: input.requestId,
      scope: input.scope,
      semanticInput: input.semanticInput,
      outcomeArtifactId: input.outcomeArtifactId,
      action: input.action,
      resource: input.resource,
    },
    { signal: input.signal }
  );
  return replay?.value ?? null;
}

/** Records the start fence audit for a configuration apply before mutating authored files. */
export async function recordConfigApplyStartOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly sender: z.output<typeof ConfigApplySenderSchema>;
    readonly requestId: string;
    readonly scope: z.output<typeof ConfigApplyScopeSchema>;
    readonly semanticInput: Record<string, unknown>;
    readonly resource: string;
    readonly summary: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly startAuditEventId: string }> {
  const startAuditEventId = allocateEntityId('aud');
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.configApplyStart,
    {
      caller: input.caller,
      sender: input.sender,
      startAuditEventId,
      requestId: input.requestId,
      scope: input.scope,
      inputHash: sha256CanonicalJson(input.semanticInput),
      resource: input.resource,
      summary: input.summary,
    },
    { signal: input.signal }
  );
  return value;
}

/** Records the completion audit and command receipt for a configuration apply atomically on Core. */
export async function finishConfigApplyOffMain(
  dataRoot: string,
  input: Omit<ConfigApplyFinishInput, 'caller' | 'startAuditEventId' | 'outcome' | 'summary'> & {
    readonly caller: StorageCaller;
    readonly startAuditEventId: string;
    readonly outcome: 'succeeded' | 'failed' | 'unknown';
    readonly summary: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: { readonly outcomeArtifactId: string } }> {
  const { signal, ...payload } = input;
  return getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.configApplyFinish,
    payload,
    { signal }
  );
}

/** Read-only snapshot of admitted Server Policy writes and their linked Audit rows for restore. */
export interface RestoreServerPolicyAdmissionsSnapshot {
  readonly decisionRows: readonly PermissionDecisionRow[];
  readonly admittedRevisions: ReadonlySet<string>;
  readonly policyWriteEffect: PolicyWriteEffect;
  readonly auditEvents: readonly ReturnType<typeof readAuditEventRowV1>[];
}

/** Reads admitted Server `policy.write` decisions, write effect, and linked Audits from one Core DB. */
export function inspectServerPolicyAdmissionsInTx(
  tx: StorageReadTx
): RestoreServerPolicyAdmissionsSnapshot {
  if (
    tx.get(`SELECT 1 FROM permission_decisions
      WHERE owner_scope = 'server' AND action = 'workspace.configure' AND result = 'allow'
        AND NOT json_valid(context_summary_json) LIMIT 1`)
  )
    throw new RestoreSourceUnreadableError('Server Policy decision: invalid context JSON');
  const decisionRows = tx.all<PermissionDecisionRow>(
    `SELECT ${PERMISSION_DECISION_COLUMNS}
     FROM permission_decisions
     WHERE owner_scope = 'server'
       AND action = 'workspace.configure'
       AND result = 'allow'
       AND json_extract(context_summary_json, '$.operation') = 'policy.write'
     ORDER BY created_at ASC, decision_id ASC`
  );
  const admittedRevisions = new Set<string>();
  const auditRowsById = new Map<string, ReturnType<typeof readAuditEventRowV1>>();

  for (const row of decisionRows) {
    const decision = decodePermissionDecisionRowV1(
      row,
      restoreRecord('Server Policy decision', row.schema_version)
    );
    const summary = decision.resourceSummary;
    const revision =
      summary && typeof summary === 'object' && 'policyRevision' in summary
        ? (summary as { policyRevision?: unknown }).policyRevision
        : undefined;
    if (typeof revision === 'string' && revision.length > 0) {
      admittedRevisions.add(revision);
    }
    if (row.audit_event_id) {
      const linked = tx.get<Record<string, unknown>>(
        'SELECT * FROM audit_events WHERE audit_event_id = ?',
        row.audit_event_id
      );
      if (linked) {
        const event = readAuditEventRowV1(
          linked,
          restoreRecord('Server Policy audit', linked.schema_version)
        );
        auditRowsById.set(event.id, event);
      }
    }
    const finishRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM audit_events
       WHERE permission_decision_id = ? AND action = 'policy.write'`,
      row.decision_id
    );
    for (const auditRow of finishRows) {
      const event = readAuditEventRowV1(
        auditRow,
        restoreRecord('Server Policy audit', auditRow.schema_version)
      );
      auditRowsById.set(event.id, event);
    }
    const { requestId } = decision.contextSummary as { readonly requestId?: unknown };
    if (typeof requestId === 'string') {
      const startRows = tx.all<Record<string, unknown>>(
        `SELECT * FROM audit_events
         WHERE request_id = ? AND action = 'administration.configuration.apply.start'
           AND resource = 'policy:server'`,
        requestId
      );
      for (const auditRow of startRows) {
        const event = readAuditEventRowV1(
          auditRow,
          restoreRecord('Server Policy audit', auditRow.schema_version)
        );
        auditRowsById.set(event.id, event);
      }
    }
  }

  return {
    decisionRows,
    admittedRevisions,
    policyWriteEffect: readPolicyWriteEffectInTx(tx, []),
    auditEvents: [...auditRowsById.values()],
  };
}

/** Copies admitted Server `policy.write` decisions and linked Audit records into a staged Core DB. */
export function reconcileServerPolicyAdmissionsOnRestoreInTx(
  stagedTx: StorageWriteTx,
  admissions: RestoreServerPolicyAdmissionsSnapshot
): void {
  for (const row of admissions.decisionRows) {
    stagedTx.run(
      `INSERT OR IGNORE INTO permission_decisions (
         decision_id, schema_version, owner_scope, workspace_id,
         policy_engine_version, policy_snapshot_id, subject_summary_json,
         action, resource_summary_json, context_summary_json, result,
         reason_code, enforcement_point, mediation_json, evaluated_rules_json,
         required_approval_kind, approval_id, audit_event_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.decision_id,
      row.schema_version,
      row.owner_scope,
      row.workspace_id,
      row.policy_engine_version,
      row.policy_snapshot_id,
      row.subject_summary_json,
      row.action,
      row.resource_summary_json,
      row.context_summary_json,
      row.result,
      row.reason_code,
      row.enforcement_point,
      row.mediation_json,
      row.evaluated_rules_json,
      row.required_approval_kind,
      row.approval_id,
      row.audit_event_id,
      row.created_at
    );
  }
  for (const event of admissions.auditEvents) {
    if (stagedTx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', event.id)) continue;
    appendAuditEvent(stagedTx, event);
  }
}
