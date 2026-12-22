import { isDeepStrictEqual } from 'node:util';
import {
  ActorRefSchema,
  allocateEntityId,
  isEntityId,
  PermissionDecisionIdSchema,
  type PolicyDecisionV1,
  PolicyDecisionV1Schema,
  PolicyInvocationV1Schema,
  PolicyStatementReferenceV1Schema,
  TimestampSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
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
  const mediation = PermissionDecisionRetainedV1Schema.parse({
    ...decision,
    ownerScope,
    mediation:
      decision.mediation === undefined
        ? undefined
        : PolicyDecisionV1Schema.parse(decision.mediation),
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
      required_approval_kind,
      approval_id,
      audit_event_id,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
