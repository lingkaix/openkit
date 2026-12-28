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
  PolicyDigestV1Schema,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  PolicyEvaluatedRulesV1Schema,
  PolicyInvocationV1Schema,
  PolicyStatementReferenceV1Schema,
  PolicyWriteOutcomeV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { DeploymentAdminRequiredError } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  evaluateCoreAuthorizationInTx,
  getOpenKitAccessTokenRecordInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
} from '../auth/identity-tx.js';
import { readInitialArtifactAcceptance } from '../history/artifact-version-records.js';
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
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { compiledPolicyDigest } from './compiled-policy.js';
import { isServerUserProhibitionStatement } from './default-policy.js';
import {
  countPublishedPolicyRevisionsInTx,
  findPolicyRevisionByRequestKeyInTx,
  getCachedCompiledPolicyDocument,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
} from './policy-revision-sql.js';
import {
  PermissionDecisionRetainedV1Schema,
  readAuditEventRowV1,
  readPermissionDecisionRowV1,
} from './retained-records-v1.js';
import {
  commitPolicyConsumptionEdgesInTx,
  readVerifiedStatementUseCountInTx,
} from './work-policy-grants.js';
import {
  buildEvaluatedRulesOrUndefined,
  canPersonChangePolicy,
  evaluatedRulesOfKernelDecision,
} from './workspace-access.js';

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

/** Closed actor identity carried to the Storage worker without functions or DB handles. */
export const StoragePolicyActorSchema = z.strictObject({
  kind: z.enum(['local', 'session', 'token']),
  userId: UserIdSchema,
  sessionId: z.string().min(1).optional(),
  adminTokenId: z.string().min(1).optional(),
  tokenId: z.string().min(1).optional(),
  tokenScope: z.enum(['server-admin', 'user', 'workspace']).optional(),
  tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
});

export type StoragePolicyActor = z.output<typeof StoragePolicyActorSchema>;

/** Closed requirement verified against one participating Workspace read view inside exclusion. */
export const PolicyWorkspaceRequirementSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  expectedGeneration: z.number().int().positive().optional(),
  expectedRegistryRevision: z.number().int().positive().optional(),
  requireActiveMembers: z
    .array(
      z.strictObject({
        userId: UserIdSchema,
        membershipId: z.string().min(1).optional(),
        revision: z.number().int().positive().optional(),
      })
    )
    .optional(),
  requireMcpBindings: z
    .array(
      z.strictObject({
        catalogEntryId: z.string().min(1),
        expectedContentDigest: z.string().min(1),
      })
    )
    .optional(),
});

export type PolicyWorkspaceRequirement = z.output<typeof PolicyWorkspaceRequirementSchema>;

/** Exact full binding of an inserted Server Policy write permission decision `d`. */
export const PolicyDecisionBindingSchema = z.strictObject({
  decisionId: PermissionDecisionIdSchema,
  action: z.literal('workspace.configure'),
  operation: z.literal('policy.write'),
  humanUserId: UserIdSchema,
  enforcementPoint: z.literal('policy.write@decide'),
  authorizationRevision: PolicyDigestV1Schema,
  requestId: z.string().min(1),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  candidateArtifactId: ArtifactIdSchema,
  proposalDigest: PolicyDigestV1Schema,
  baseRevision: PolicyDigestV1Schema,
  proposedRevision: PolicyDigestV1Schema,
  reviewedGeneration: PolicyDigestV1Schema,
});

export type PolicyDecisionBinding = z.output<typeof PolicyDecisionBindingSchema>;

/** Closed History publication guard verified at admission and again before COMMIT. */
export const PolicyHistoryGuardSchema = z.strictObject({
  actor: StoragePolicyActorSchema,
  serverMode: z.boolean(),
  loadedPolicyDocument: PolicyDocumentV1Schema,
  expectedReviewedGeneration: PolicyDigestV1Schema,
  affectedWorkspaces: z.array(PolicyWorkspaceRequirementSchema).optional(),
});

export type PolicyHistoryGuard = z.output<typeof PolicyHistoryGuardSchema>;

const PolicyWriteAdmitInputSchema = z.strictObject({
  actor: StoragePolicyActorSchema,
  serverMode: z.boolean(),
  loadedPolicyDocument: PolicyDocumentV1Schema,
  proposedDocument: PolicyDocumentV1Schema,
  baseRevision: PolicyDigestV1Schema,
  proposedRevision: PolicyDigestV1Schema,
  decisionId: PermissionDecisionIdSchema,
  candidateArtifactId: ArtifactIdSchema,
  proposalDigest: PolicyDigestV1Schema,
  requestId: z.string().min(1),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  expectedReviewedGeneration: PolicyDigestV1Schema,
  affectedWorkspaces: z.array(PolicyWorkspaceRequirementSchema).optional(),
});

export type PolicyWriteAdmitInput = z.output<typeof PolicyWriteAdmitInputSchema>;

const PolicyWriteAdmitResultSchema = z.strictObject({
  decisionId: PermissionDecisionIdSchema,
  approval: z.strictObject({
    proposalDigest: PolicyDigestV1Schema,
    policyRevision: PolicyDigestV1Schema,
    authorizationRevision: PolicyDigestV1Schema,
  }),
  binding: PolicyDecisionBindingSchema,
  reviewedGeneration: PolicyDigestV1Schema,
  expiresAtMs: z.number().int().nonnegative().nullable(),
});

export type PolicyWriteAdmitResult = z.output<typeof PolicyWriteAdmitResultSchema>;

const ReviewedGenerationResultSchema = z.strictObject({
  reviewedGeneration: PolicyDigestV1Schema,
  count: z.number().int().nonnegative(),
});

/** Error thrown when a synchronous in-worker Policy publication check refuses at the atomic boundary. */
export class PolicyPublicationRefusalError extends Error {
  constructor(
    public readonly code: 'policy_generation_conflict',
    message: string,
    public readonly status = 409,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'PolicyPublicationRefusalError';
  }
}
/** Projects a runtime `Actor` into the closed serializable shape carried across workers. */
export function toStoragePolicyActor(actor: Actor): StoragePolicyActor {
  return StoragePolicyActorSchema.parse({
    kind: actor.kind,
    userId: actor.userId,
    ...(actor.sessionId !== undefined ? { sessionId: actor.sessionId } : {}),
    ...(actor.adminTokenId !== undefined ? { adminTokenId: actor.adminTokenId } : {}),
    ...(actor.tokenId !== undefined ? { tokenId: actor.tokenId } : {}),
    ...(actor.tokenScope !== undefined ? { tokenScope: actor.tokenScope } : {}),
    ...(actor.tokenWorkspaceIds !== undefined
      ? { tokenWorkspaceIds: [...actor.tokenWorkspaceIds] }
      : {}),
  });
}

export function toRuntimeActor(actor: StoragePolicyActor): Actor {
  return {
    kind: actor.kind,
    userId: actor.userId,
    ...(actor.sessionId !== undefined ? { sessionId: actor.sessionId } : {}),
    ...(actor.adminTokenId !== undefined ? { adminTokenId: actor.adminTokenId } : {}),
    ...(actor.tokenId !== undefined ? { tokenId: actor.tokenId } : {}),
    ...(actor.tokenScope !== undefined ? { tokenScope: actor.tokenScope } : {}),
    ...(actor.tokenWorkspaceIds !== undefined
      ? { tokenWorkspaceIds: [...actor.tokenWorkspaceIds] }
      : {}),
  };
}

/**
 * Computes the reviewed generation `G = policyDigest(['server-policy-admissions.v1', sortedIds])`
 * over validated allowed Server `workspace.configure` decisions with `contextSummary.operation === 'policy.write'`.
 * Rejects duplicates and malformed rows; when `excludeDecisionId` is supplied, requires that exact
 * decision in `Q` and computes `G(Q \ {excludeDecisionId})`.
 */
export function computePolicyReviewedGenerationInTx(
  tx: StorageReadTx,
  options?: { readonly excludeDecisionId?: string | undefined }
): {
  readonly reviewedGeneration: string;
  readonly decisionIds: readonly string[];
  readonly decisions: readonly StoredPermissionDecisionRecord[];
  readonly excludedDecision: StoredPermissionDecisionRecord | null;
} {
  let decisions: StoredPermissionDecisionRecord[];
  try {
    decisions = listServerPermissionDecisionsInTx(tx, { kind: 'policy-write' });
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Policy', check: 'policy-reviewed-generation', stage: 'load' },
      { cause }
    );
  }
  const seen = new Set<string>();
  let excludedDecision: StoredPermissionDecisionRecord | null = null;
  const remainingIds: string[] = [];
  for (const decision of decisions) {
    if (seen.has(decision.decisionId)) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Policy',
        check: 'policy-reviewed-generation-duplicate',
        stage: 'load',
      });
    }
    seen.add(decision.decisionId);
    if (
      options?.excludeDecisionId !== undefined &&
      decision.decisionId === options.excludeDecisionId
    ) {
      excludedDecision = decision;
      continue;
    }
    remainingIds.push(decision.decisionId);
  }
  if (options?.excludeDecisionId !== undefined && excludedDecision === null) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-decision-missing',
      stage: 'load',
    });
  }
  remainingIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    reviewedGeneration: policyDigest(['server-policy-admissions.v1', remainingIds]),
    decisionIds: remainingIds,
    decisions: excludedDecision ? decisions.filter((row) => row !== excludedDecision) : decisions,
    excludedDecision,
  };
}

/** Computes the exact earliest finite expiry timestamp across live Core credentials and active Policy. */
function computeAuthorityExpiresAtMsInTx(
  coreTx: StorageReadTx,
  actor: Actor,
  serverPolicy: PolicyDocumentV1,
  now: Date
): number | null {
  let minExpiry: number | null = null;
  const noteExpiry = (ms: number | null | undefined) => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return;
    minExpiry = minExpiry === null ? ms : Math.min(minExpiry, ms);
  };
  const collectTokenLineageExpiry = (startTokenId: string) => {
    const visited = new Set<string>();
    let currentId: string | null = startTokenId;
    for (let depth = 0; depth < 64 && currentId !== null; depth += 1) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const token = getOpenKitAccessTokenRecordInTx(coreTx, currentId);
      if (!token) break;
      noteExpiry(Date.parse(token.expiresAt));
      if (token.status === 'rotated' && token.rotatedGraceExpiresAt) {
        noteExpiry(Date.parse(token.rotatedGraceExpiresAt));
      }
      currentId = token.issuerRef?.kind === 'token' ? token.issuerRef.id : null;
    }
  };
  if (actor.kind === 'session') {
    if (actor.sessionId) {
      const session = coreTx.get<{ expiresAt: number }>(
        'SELECT expires_at AS expiresAt FROM session WHERE id = ?',
        actor.sessionId
      );
      if (session) noteExpiry(session.expiresAt);
    }
    const adminTokenId = resolveSessionDeploymentAdminTokenIdInTx(coreTx, actor.userId, now);
    if (adminTokenId) collectTokenLineageExpiry(adminTokenId);
  } else if (actor.kind === 'token' && actor.tokenId) {
    collectTokenLineageExpiry(actor.tokenId);
  }
  for (const statement of serverPolicy.statements) {
    if (
      statement.state === 'active' &&
      statement.kind === 'permission' &&
      statement.effect === 'allow' &&
      statement.lifetime.notAfter !== undefined
    ) {
      noteExpiry(Date.parse(statement.lifetime.notAfter));
    }
  }
  return minExpiry;
}

function listUsableDeploymentAdminsInCoreTx(
  coreTx: StorageReadTx,
  serverMode: boolean,
  now: Date
): readonly { readonly userId: string; readonly personalWorkspaceId: string }[] {
  const rows = coreTx.all<{
    readonly userId: string;
    readonly kind: string;
    readonly personalWorkspaceId: string;
  }>(
    `SELECT u.id AS userId, u.kind, u.personal_workspace_id AS personalWorkspaceId
     FROM users u
     JOIN workspace_registry w ON w.workspace_id = u.personal_workspace_id
     WHERE u.status = 'active'
       AND u.kind IN ('local', 'human')
       AND w.status = 'active'
       AND w.lifecycle_state = 'active'
       AND w.owner_user_id = u.id`
  );
  return rows
    .filter(
      (row) =>
        (!serverMode && row.kind === 'local') ||
        resolveSessionDeploymentAdminTokenIdInTx(coreTx, row.userId, now) !== null
    )
    .map(({ userId, personalWorkspaceId }) => ({ userId, personalWorkspaceId }));
}

function verifyAffectedWorkspaceViewsInTx(
  coreTx: StorageReadTx,
  workspaceViews: ReadonlyMap<string, StorageReadTx> | undefined,
  requirements: readonly PolicyWorkspaceRequirement[] | undefined
): void {
  if (!requirements || requirements.length === 0) return;
  for (const req of requirements) {
    const registry = coreTx.get<{
      readonly status: string;
      readonly lifecycleState: string;
      readonly generation: number | null;
      readonly revision: number;
    }>(
      `SELECT status, lifecycle_state AS lifecycleState, active_db_generation AS generation, revision
       FROM workspace_registry
       WHERE workspace_id = ?`,
      req.workspaceId
    );
    if (
      !registry ||
      registry.status !== 'active' ||
      registry.lifecycleState !== 'active' ||
      registry.generation === null
    ) {
      throw new StorageOperationRefusalError('stale', {
        owner: 'Policy',
        check: 'affected-workspace-state',
        stage: 'load',
      });
    }
    if (req.expectedGeneration !== undefined && registry.generation !== req.expectedGeneration) {
      throw new StorageOperationRefusalError('stale', {
        owner: 'Policy',
        check: 'affected-workspace-generation',
        stage: 'load',
      });
    }
    if (
      req.expectedRegistryRevision !== undefined &&
      registry.revision !== req.expectedRegistryRevision
    ) {
      throw new StorageOperationRefusalError('stale', {
        owner: 'Policy',
        check: 'affected-workspace-revision',
        stage: 'load',
      });
    }
    const wsTx = workspaceViews?.get(req.workspaceId);
    if (!wsTx) {
      throw new StorageOperationRefusalError('unavailable', {
        owner: 'Policy',
        check: 'affected-workspace-view',
        stage: 'load',
      });
    }
    if (req.requireActiveMembers) {
      for (const member of req.requireActiveMembers) {
        const row = wsTx.get<{
          readonly status: string;
          readonly membershipId: string;
          readonly revision: number;
        }>(
          `SELECT status, membership_id AS membershipId, revision
           FROM workspace_members
           WHERE workspace_id = ? AND user_id = ?`,
          req.workspaceId,
          member.userId
        );
        if (
          !row ||
          row.status !== 'active' ||
          (member.membershipId !== undefined && row.membershipId !== member.membershipId) ||
          (member.revision !== undefined && row.revision !== member.revision)
        ) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Policy',
            check: 'affected-workspace-membership',
            stage: 'load',
          });
        }
      }
    }
    if (req.requireMcpBindings) {
      for (const binding of req.requireMcpBindings) {
        const row = wsTx.get<{ readonly contentDigest: string }>(
          `SELECT content_digest AS contentDigest
           FROM mcp_tool_schema_snapshots
           WHERE workspace_id = ? AND catalog_entry_id = ?
           ORDER BY captured_at DESC, snapshot_id DESC
           LIMIT 1`,
          req.workspaceId,
          binding.catalogEntryId
        );
        if (!row || row.contentDigest !== binding.expectedContentDigest) {
          throw new StorageOperationRefusalError('conflict', {
            owner: 'Policy',
            check: 'affected-workspace-binding',
            stage: 'load',
          });
        }
      }
    }
  }
}

function policyDecisionBinding(
  payload: PolicyWriteAdmitInput,
  authorizationRevision: string
): PolicyDecisionBinding {
  return {
    decisionId: payload.decisionId,
    action: 'workspace.configure',
    operation: 'policy.write',
    humanUserId: payload.actor.userId,
    enforcementPoint: 'policy.write@decide',
    authorizationRevision,
    requestId: payload.requestId,
    threadId: payload.threadId,
    turnId: payload.turnId,
    candidateArtifactId: payload.candidateArtifactId,
    proposalDigest: payload.proposalDigest,
    baseRevision: payload.baseRevision,
    proposedRevision: payload.proposedRevision,
    reviewedGeneration: payload.expectedReviewedGeneration,
  };
}

// Authority reads and answer projection can take us across the boundary.
// Only the synchronous commit may follow a successful final check.
function requireCurrentAuthority(expiresAtMs: number | null): void {
  if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
    throw new StorageOperationRefusalError('session_invalid', {
      owner: 'Policy',
      check: 'policy-authority-expired',
      stage: 'authorize',
    });
  }
}

export function verifyStoredDecisionBinding(
  decision: StoredPermissionDecisionRecord,
  expected: PolicyDecisionBinding
): void {
  const subject =
    decision.subjectSummary && typeof decision.subjectSummary === 'object'
      ? (decision.subjectSummary as {
          readonly principal?: { readonly kind?: unknown; readonly id?: unknown };
          readonly responsibleHumanId?: unknown;
        })
      : null;
  const resource =
    decision.resourceSummary && typeof decision.resourceSummary === 'object'
      ? (decision.resourceSummary as {
          readonly kind?: unknown;
          readonly policyRevision?: unknown;
          readonly candidateArtifactId?: unknown;
        })
      : null;
  const context =
    decision.contextSummary && typeof decision.contextSummary === 'object'
      ? (decision.contextSummary as {
          readonly operation?: unknown;
          readonly requestId?: unknown;
          readonly threadId?: unknown;
          readonly turnId?: unknown;
        })
      : null;
  const mediation = decision.mediation;
  const matches =
    decision.decisionId === expected.decisionId &&
    decision.ownerScope === 'server' &&
    decision.action === expected.action &&
    decision.result === 'allow' &&
    decision.policySnapshotId === expected.baseRevision &&
    decision.enforcementPoint === expected.enforcementPoint &&
    subject?.principal?.kind === 'human' &&
    subject?.principal?.id === expected.humanUserId &&
    subject?.responsibleHumanId === expected.humanUserId &&
    resource?.kind === 'policy' &&
    resource?.policyRevision === expected.proposedRevision &&
    resource?.candidateArtifactId === expected.candidateArtifactId &&
    context?.operation === expected.operation &&
    context?.requestId === expected.requestId &&
    context?.threadId === expected.threadId &&
    context?.turnId === expected.turnId &&
    mediation?.operation === expected.operation &&
    mediation?.proposalDigest === expected.proposalDigest &&
    mediation?.authorizationRevision === expected.authorizationRevision &&
    mediation?.subject.principal.kind === 'human' &&
    mediation?.subject.principal.id === expected.humanUserId;
  if (!matches) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'policy-decision-binding',
      stage: 'load',
    });
  }
}

function verifyPolicyActorAndKernelInTx(
  coreTx: StorageReadTx,
  input: {
    readonly actor: StoragePolicyActor;
    readonly serverMode: boolean;
    readonly loadedPolicyDocument: PolicyDocumentV1;
    readonly proposedDocument?: PolicyDocumentV1 | undefined;
    readonly admittedDecisions: readonly StoredPermissionDecisionRecord[];
    readonly nowMs: number;
  }
) {
  const runtimeActor = toRuntimeActor(input.actor);
  const now = new Date(input.nowMs);
  const loadedDocument = PolicyDocumentV1Schema.parse(input.loadedPolicyDocument);
  const hasActiveLoaded = loadedDocument.statements.some((s) => s.state !== 'inactive');
  if (hasActiveLoaded) {
    const loadedRevision = compiledPolicyDigest(loadedDocument);
    const admitted = input.admittedDecisions.some((decision) => {
      const summary = decision.resourceSummary;
      return (
        summary !== null &&
        typeof summary === 'object' &&
        'policyRevision' in summary &&
        (summary as { policyRevision?: unknown }).policyRevision === loadedRevision
      );
    });
    if (!admitted) {
      throw new StorageOperationRefusalError('unavailable', {
        owner: 'Policy',
        check: 'policy-loaded-unadmitted',
        stage: 'load',
      });
    }
  }

  let kernel: ReturnType<typeof evaluateCoreAuthorizationInTx>;
  try {
    kernel = evaluateCoreAuthorizationInTx(
      coreTx,
      runtimeActor,
      { kind: 'server' },
      'workspace.configure',
      true,
      now,
      loadedDocument
    );
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) {
      throw new StorageOperationRefusalError(
        'deployment_admin_required',
        {
          owner: 'Policy',
          check: 'policy-admin-authority',
          stage: 'authorize',
        },
        { cause: error }
      );
    }
    throw error;
  }

  const expiresAtMs = computeAuthorityExpiresAtMsInTx(coreTx, runtimeActor, loadedDocument, now);
  if (kernel.effect !== 'allow') {
    throw new StorageOperationRefusalError('forbidden', {
      owner: 'Policy',
      check: 'policy-kernel-decision',
      stage: 'authorize',
    });
  }

  if (input.proposedDocument?.statements.some(isServerUserProhibitionStatement)) {
    const usableAdmins = listUsableDeploymentAdminsInCoreTx(coreTx, input.serverMode, now);
    const serverPolicy = { document: input.proposedDocument, now: input.nowMs };
    if (!usableAdmins.some((admin) => canPersonChangePolicy({ ...admin, serverPolicy }))) {
      throw new StorageOperationRefusalError('policy_no_administrator_left', {
        owner: 'Policy',
        check: 'policy-usable-admins',
        stage: 'authorize',
      });
    }
  }

  const adminTokenId =
    runtimeActor.kind === 'local'
      ? null
      : runtimeActor.kind === 'session'
        ? resolveSessionDeploymentAdminTokenIdInTx(coreTx, runtimeActor.userId, now)
        : (runtimeActor.tokenId ?? null);
  const administrator = { tokenId: adminTokenId, userId: runtimeActor.userId };
  const authorizationRevision = policyDigest({
    administrator,
    credentialKind: runtimeActor.kind,
    operation: 'workspace.configure',
    kernel,
  });

  return { kernel, administrator, authorizationRevision, expiresAtMs };
}

/**
 * Synchronous Policy decision invoked by History operations at admission and before SQLite accepts the version.
 */
export function evaluatePolicyHistoryGuardInTx(
  ctx: StorageReadContext,
  historyWorkspaceId: string,
  guard: PolicyHistoryGuard
): { readonly expiresAtMs: number | null; readonly reviewedGeneration: string } {
  const coreTx = ctx.coreTx;
  if (!coreTx) {
    throw new StorageOperationRefusalError('unavailable', {
      owner: 'Policy',
      check: 'history-core-view',
      stage: 'authorize',
    });
  }
  const home = coreTx.get<{
    readonly personalWorkspaceId: string | null;
    readonly status: string;
    readonly lifecycleState: string;
    readonly ownerUserId: string;
  }>(
    `SELECT u.personal_workspace_id AS personalWorkspaceId,
            w.status AS status,
            w.lifecycle_state AS lifecycleState,
            w.owner_user_id AS ownerUserId
     FROM users u
     JOIN workspace_registry w ON w.workspace_id = ?
     WHERE u.id = ? AND u.status = 'active'`,
    historyWorkspaceId,
    guard.actor.userId
  );
  if (
    !home ||
    home.personalWorkspaceId !== historyWorkspaceId ||
    home.ownerUserId !== guard.actor.userId ||
    home.status !== 'active' ||
    home.lifecycleState !== 'active'
  ) {
    throw new StorageOperationRefusalError('deployment_admin_required', {
      owner: 'Policy',
      check: 'history-personal-home',
      stage: 'authorize',
    });
  }
  if (!PolicyDigestV1Schema.safeParse(guard.expectedReviewedGeneration).success) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'history-reviewed-generation-missing',
      stage: 'authorize',
    });
  }
  const gen = computePolicyReviewedGenerationInTx(coreTx);
  if (gen.reviewedGeneration !== guard.expectedReviewedGeneration) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Policy',
      check: 'history-reviewed-generation',
      stage: 'authorize',
    });
  }
  verifyAffectedWorkspaceViewsInTx(coreTx, ctx.workspaceViews, guard.affectedWorkspaces);
  const { expiresAtMs } = verifyPolicyActorAndKernelInTx(coreTx, {
    actor: guard.actor,
    serverMode: guard.serverMode,
    loadedPolicyDocument: guard.loadedPolicyDocument,
    admittedDecisions: gen.decisions,
    nowMs: Date.now(),
  });
  requireCurrentAuthority(expiresAtMs);
  return { expiresAtMs, reviewedGeneration: gen.reviewedGeneration };
}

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

type ApplyScope = z.output<typeof ConfigApplyScopeSchema>;

function readConfigApplyStartAudit(tx: StorageReadTx, requestId: string, scope: ApplyScope) {
  const rows = tx.all<{
    readonly auditEventId: string;
    readonly resource: string;
    readonly outcome: string;
  }>(
    `SELECT audit_event_id AS auditEventId,resource,outcome FROM audit_events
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

function readConfigApplyFinishAudit(tx: StorageReadTx, requestId: string, scope: ApplyScope) {
  const rows = tx.all<{
    readonly summary: string;
    readonly resource: string;
    readonly outcome: string;
    readonly action: string;
  }>(
    `SELECT summary,resource,outcome,action FROM audit_events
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
  const { resource, outcome, action } = rows[0]!;
  return { outcomeArtifactId: match[1]!, inputHash: match[2]!, resource, outcome, action };
}

const configApplyCommand = 'administration.configuration.apply';

export function serverPolicyPublicationKey(requestId: string): string {
  return `policy.publish:server:${requestId}`;
}

export function hasPolicyPublicationDecisionInTx(
  tx: StorageReadTx,
  owner: 'server' | 'workspace',
  requestKey: string
): boolean {
  return !!tx.get(
    `SELECT 1 FROM permission_decisions WHERE owner_scope = ? AND action = 'workspace.configure'
    AND json_valid(context_summary_json) AND json_extract(context_summary_json, '$.requestKey') = ? LIMIT 1`,
    owner,
    requestKey
  );
}

function uncertainApply(check: string): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Policy',
    check,
    stage: 'load',
  });
}

/** The runner owns expiry. A surviving receipt cannot contradict the evidence of either owner. */
function checkApplyReceipt(
  tx: StorageReadTx,
  command: string,
  scope: Record<string, unknown>,
  requestId: string,
  kind: string,
  id: string | undefined,
  inputHash: string | undefined
) {
  const row = tx.get<{
    response_kind: string;
    response_id: string;
    input_hash: string;
    command_name: string;
    request_id: string;
    scope_json: string;
  }>(
    'SELECT response_kind,response_id,input_hash,command_name,request_id,scope_json FROM idempotency_requests WHERE request_key=?',
    storageIdempotencyKey(command, requestId, scope)
  );
  if (!row) return;
  if (
    row.command_name !== command ||
    row.request_id !== requestId ||
    !isDeepStrictEqual(JSON.parse(row.scope_json), scope) ||
    row.response_kind !== kind ||
    row.response_id !== id ||
    row.input_hash !== inputHash
  )
    uncertainApply('config-apply-receipt-link');
}

/** Only a candidate published by the same person from this personal Workspace belongs to the public apply. */
function hasPolicyApply(
  ctx: StorageReadContext,
  scope: ApplyScope,
  requestId: string,
  home: Parameters<typeof readInitialArtifactAcceptance>[0]
): boolean {
  const { tx } = ctx;
  const key = serverPolicyPublicationKey(requestId);
  const revision = findPolicyRevisionByRequestKeyInTx(tx, { kind: 'server' }, key);
  const publication = revision?.publication;
  checkApplyReceipt(
    tx,
    'config-revision.policy.server.publish',
    { kind: 'policy', scope: 'server' },
    requestId,
    'policy-revision',
    publication?.requestKey,
    publication?.originalInputHash.slice('sha256:'.length)
  );
  if (!revision) {
    if (hasPolicyPublicationDecisionInTx(tx, 'server', key))
      uncertainApply('config-apply-orphan-decision');
    return false;
  }
  if (!publication) uncertainApply('config-apply-publication');
  const decision = readPermissionDecisionRowV1(
    tx.get('SELECT * FROM permission_decisions WHERE decision_id=?', publication.decisionId)
  );
  const audit = readAuditEventRowV1(
    tx.get('SELECT * FROM audit_events WHERE audit_event_id=?', revision.auditEventId)
  );
  const { candidate, decidingActor } = publication;
  if (
    decision.ownerScope !== 'server' ||
    decision.result !== 'allow' ||
    decision.action !== 'workspace.configure' ||
    decision.policySnapshotId !== revision.predecessorRevisionId ||
    optionalStringField(decision.resourceSummary, 'policyRevision') !== revision.contentDigest ||
    optionalStringField(decision.contextSummary, 'targetGenerationDigest') !==
      publication.targetGenerationDigest ||
    decision.auditEventId !== audit.id ||
    audit.permissionDecisionId !== decision.decisionId ||
    audit.action !== 'policy.write' ||
    audit.outcome !== 'succeeded' ||
    audit.resource !== 'policy:server' ||
    audit.workspaceId !== null ||
    !isDeepStrictEqual(audit.actor, decidingActor) ||
    optionalStringField(decision.contextSummary, 'requestKey') !== key ||
    optionalStringField(decision.resourceSummary, 'candidateArtifactId') !==
      (candidate?.artifactId ?? null)
  )
    uncertainApply('config-apply-policy-evidence');
  if (!candidate) return false;
  if (
    decidingActor.kind !== 'user' ||
    !isDeepStrictEqual(decision.mediation?.subject.actor, decidingActor) ||
    decision.mediation?.proposalDigest !== candidate.contentDigest
  )
    uncertainApply('config-apply-decider');
  if (decidingActor.id !== scope.actorId) return false;
  const accepted = readInitialArtifactAcceptance(home, candidate.artifactId);
  if (
    candidate.artifactVersion !== 1 ||
    !accepted ||
    accepted.contentDigest !== candidate.contentDigest ||
    !accepted.threadId ||
    !accepted.turnId ||
    accepted.record.artifact.origin.kind !== 'turn-output' ||
    accepted.record.artifact.origin.threadId !== accepted.threadId ||
    accepted.record.artifact.origin.turnId !== accepted.turnId
  )
    uncertainApply('config-apply-original-home');
  return true;
}

/** Check both owners at inspection and under Core writer exclusion before either first effect. */
export function assertConfigurationApplyIdentityInTx(
  ctx: StorageReadContext,
  scope: ApplyScope,
  requestId: string,
  action: ConfigApplyFinishInput['action']
): void {
  const { workspaceId, actorId } = scope;
  const tx = ctx.workspaceViews?.get(workspaceId);
  if (
    !ctx.dataRoot ||
    !tx ||
    !ctx.tx.get(
      `SELECT 1 FROM users u JOIN workspace_registry w ON w.workspace_id=u.personal_workspace_id
     WHERE u.id=? AND u.status='active' AND u.kind IN ('human','local') AND w.owner_user_id=u.id
       AND w.workspace_id=? AND w.status='active' AND w.lifecycle_state='active'`,
      actorId,
      workspaceId
    )
  )
    uncertainApply('config-apply-personal-home');
  const home = {
    tx,
    workspaceId,
    workspaceRoot: resolveDataRootPath(ctx.dataRoot, 'workspaces', workspaceId),
  };
  if (
    ctx.tx.get(
      `SELECT 1 FROM audit_events WHERE request_id=? AND actor_json=? AND workspace_id IS NOT ?
    AND action IN ('administration.configuration.apply.start','administration.configuration.apply') LIMIT 1`,
      requestId,
      JSON.stringify({ kind: 'user', id: actorId }),
      workspaceId
    )
  )
    uncertainApply('config-apply-changed-home');
  const start = readConfigApplyStartAudit(ctx.tx, requestId, scope);
  const finish = readConfigApplyFinishAudit(ctx.tx, requestId, scope);
  if (
    (start || finish) &&
    (!start ||
      !finish ||
      start.resource !== finish.resource ||
      start.outcome !== 'succeeded' ||
      !['succeeded', 'failed'].includes(finish.outcome))
  )
    uncertainApply('config-apply-interrupted');
  let policy: boolean;
  try {
    checkApplyReceipt(
      ctx.tx,
      configApplyCommand,
      scope,
      requestId,
      'artifact',
      finish?.outcomeArtifactId,
      finish?.inputHash
    );
    if (finish) {
      const outcome = readInitialArtifactAcceptance(home, finish.outcomeArtifactId);
      if (
        !outcome ||
        outcome.record.artifact.origin.requestId !== requestId ||
        !isDeepStrictEqual(outcome.record.version.actor, { kind: 'user', id: actorId })
      )
        uncertainApply('config-apply-outcome-link');
    }
    policy = hasPolicyApply(ctx, scope, requestId, home);
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Policy', check: 'config-apply-history', stage: 'load' },
      { cause: error }
    );
  }
  if (policy && finish) uncertainApply('config-apply-two-outcomes');
  if ((policy && action !== 'policy.write') || (finish && finish.action !== action))
    throw new StorageOperationRefusalError('idempotency_key_conflict', {
      owner: 'Policy',
      check: 'config-apply-family',
      stage: 'replay',
    });
}

function authorizeConfigApply(
  ctx: StorageReadContext,
  input: ConfigApplyStartInput | ConfigApplyFinishInput
) {
  const grant = authorizeServerCaller(input.caller);
  if (grant.allowed && (!('action' in input) || input.startAuditEventId === null)) {
    assertConfigurationApplyIdentityInTx(
      ctx,
      input.scope,
      input.requestId,
      'action' in input ? input.action : configApplyCommand
    );
  }
  return grant;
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
function hasPolicyStatementUsesTableInTx(tx: StorageReadTx): boolean {
  return (
    tx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'policy_statement_uses'`
    ) !== undefined
  );
}

function hasConsumptionCountColumnInTx(tx: StorageReadTx): boolean {
  const row = tx.get<{ readonly sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'permission_decisions'`
  );
  return typeof row?.sql === 'string' && /\bconsumption_count\b/.test(row.sql);
}

/**
 * Copies one validated `permission_decisions` row into a restore target via the single decision
 * writer (S3 §4.5). Preserves `consumption_count` when present in both databases.
 */
export function copyPermissionDecisionRowInTx(
  tx: StorageWriteTx,
  row: Record<string, unknown>
): void {
  readPermissionDecisionRowV1(row);
  const columns = hasConsumptionCountColumnInTx(tx)
    ? Object.keys(row)
    : Object.keys(row).filter((col) => col !== 'consumption_count');
  const placeholders = columns.map(() => '?').join(', ');
  tx.run(
    `INSERT INTO permission_decisions (${columns.join(', ')}) VALUES (${placeholders})`,
    ...columns.map((col) => row[col])
  );
}

export function readPolicyStatementUseCountInTx(
  tx: StorageReadTx,
  scope: { readonly kind: 'user' } | { readonly kind: 'workspace'; readonly workspaceId: string },
  reference: PolicyDecisionV1['consumedStatements'][number]
): number {
  const statement = PolicyStatementReferenceV1Schema.parse(reference);
  if (hasPolicyStatementUsesTableInTx(tx)) {
    return readVerifiedStatementUseCountInTx(tx, {
      kind: 'standing',
      statementId: statement.id,
      statementDigest: statement.digest,
    });
  }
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

  const hasConsumptionCol = hasConsumptionCountColumnInTx(tx);
  const hasUsesTable = hasPolicyStatementUsesTableInTx(tx);
  const isWorkGrantDecision = decision.policyEngineVersion === 'openkit-goal-work-grant-v1';
  if (!isWorkGrantDecision) {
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
  }

  if (hasConsumptionCol) {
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
        consumption_count,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      uses.length,
      createdAt
    );
  } else {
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
  }
  if (uses.length > 0 && hasUsesTable && !isWorkGrantDecision) {
    commitPolicyConsumptionEdgesInTx(tx, {
      decisionId: decision.decisionId,
      edges: uses.map(({ statement, limit }) => ({
        statementId: statement.id,
        statementDigest: statement.digest,
        grantId: null,
        limit,
      })),
      nowMs: now.getTime(),
      auditEventId,
      actor: decision.auditActor ?? null,
    });
  }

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

/** Same Server Policy publication count, preferring authoritative `policy_revisions`. */
export function policyWritesInTx(tx: StorageReadTx): number {
  const headId = readPolicyHeadIdInTx(tx, { kind: 'server' });
  if (headId) {
    return countPublishedPolicyRevisionsInTx(tx, { kind: 'server' });
  }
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

  activeServerPolicyRead: {
    kind: 'read',
    op: 'policy.active-server.read',
    families: ['core'],
    validateInput: (payload: unknown): { readonly caller: StorageCaller } => {
      const input = z.strictObject({ caller: z.unknown() }).parse(payload);
      return { caller: parseStorageCaller(input.caller) };
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, payload: { readonly caller: StorageCaller }) =>
      authorizeServerCaller(payload.caller),
    validateOutput: (value: unknown) =>
      value as {
        readonly initialized: boolean;
        readonly headRevisionId: string | null;
        readonly contentDigest: string | null;
        readonly origin: 'shipped-defaults' | 'admitted-import' | 'publication' | null;
        readonly document: PolicyDocumentV1 | null;
        readonly shippedDefaultsApply: boolean;
        readonly writes: number;
      },
    handler: (ctx: StorageReadContext) => {
      const headId = readPolicyHeadIdInTx(ctx.tx, { kind: 'server' });
      if (!headId) {
        return {
          initialized: false,
          headRevisionId: null,
          contentDigest: null,
          origin: null,
          document: null,
          shippedDefaultsApply: false,
          writes: 0,
        };
      }
      const revision = readPolicyRevisionInTx(ctx.tx, { kind: 'server' }, headId);
      if (!revision) {
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Policy',
          check: 'active-server-policy-missing',
          stage: 'load',
        });
      }
      // Warm worker-side bounded compiled Policy cache for subsequent evaluations.
      getCachedCompiledPolicyDocument(
        'server',
        revision.documentSchemaVersion,
        revision.contentDigest,
        revision.document
      );
      const writes = countPublishedPolicyRevisionsInTx(ctx.tx, { kind: 'server' });
      return {
        initialized: true,
        headRevisionId: revision.revisionId,
        contentDigest: revision.contentDigest,
        origin: revision.origin,
        document: revision.document,
        shippedDefaultsApply:
          revision.origin === 'shipped-defaults' && revision.document.statements.length === 0,
        writes,
      };
    },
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
    readsWorkspacesOf: (payload: ConfigApplyStartInput) => [
      { workspaceId: payload.scope.workspaceId },
    ],
    authorize: authorizeConfigApply,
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
    readsWorkspacesOf: (payload: ConfigApplyFinishInput) =>
      payload.startAuditEventId === null ? [{ workspaceId: payload.scope.workspaceId }] : [],
    authorize: authorizeConfigApply,
    validateOutput: (value: unknown) => ConfigApplyFinishResultSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: configApplyCommand,
      keyFromInput: (payload: ConfigApplyFinishInput) => ({
        requestId: payload.requestId,
        scope: payload.scope,
        semanticInput: payload.semanticInput,
        responseKind: 'artifact',
        responseId: payload.outcomeArtifactId,
      }),
      authorizeReplay: authorizeConfigApply,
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

  reviewedGenerationRead: {
    kind: 'read',
    op: 'policy.reviewed-generation.read',
    families: ['core'],
    validateInput: (payload: unknown) => z.strictObject({}).parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: undefined }),
    validateOutput: (value: unknown) => ReviewedGenerationResultSchema.parse(value),
    handler: (ctx: StorageReadContext) => {
      const { reviewedGeneration, decisionIds } = computePolicyReviewedGenerationInTx(ctx.tx);
      return { reviewedGeneration, count: decisionIds.length };
    },
  },

  policyWriteAdmit: {
    kind: 'write',
    op: 'policy.policy-write.admit',
    families: ['core'],
    readsWorkspacesOf: (payload: PolicyWriteAdmitInput) => payload.affectedWorkspaces ?? [],
    validateInput: (payload: unknown): PolicyWriteAdmitInput => {
      const parsed = PolicyWriteAdmitInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError(
          'invalid_request',
          { owner: 'Policy', check: 'policy-write-admit-input', stage: 'validate' },
          { cause: parsed.error }
        );
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (_ctx: StorageReadContext, _payload: PolicyWriteAdmitInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => PolicyWriteAdmitResultSchema.parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, payload: PolicyWriteAdmitInput) => payload.decisionId,
      key: (result: PolicyWriteAdmitResult) => result.decisionId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: PolicyWriteAdmitInput): PolicyWriteAdmitResult => {
      const gen = computePolicyReviewedGenerationInTx(ctx.readTx);
      if (gen.reviewedGeneration !== payload.expectedReviewedGeneration) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Policy',
          check: 'policy-reviewed-generation',
          stage: 'apply',
        });
      }
      verifyAffectedWorkspaceViewsInTx(ctx.readTx, ctx.workspaceViews, payload.affectedWorkspaces);
      const nowMs = Date.now();
      const { kernel, authorizationRevision, expiresAtMs } = verifyPolicyActorAndKernelInTx(
        ctx.readTx,
        {
          actor: payload.actor,
          serverMode: payload.serverMode,
          loadedPolicyDocument: payload.loadedPolicyDocument,
          proposedDocument: payload.proposedDocument,
          admittedDecisions: gen.decisions,
          nowMs,
        }
      );
      requireCurrentAuthority(expiresAtMs);
      const subject = {
        principal: { kind: 'human' as const, id: payload.actor.userId },
        onBehalfOf: null,
        actor: { kind: 'user' as const, id: payload.actor.userId },
        process: null,
        credentialKind: payload.actor.kind,
        responsibleHumanId: payload.actor.userId,
      };
      const evaluatedRules = buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel));
      recordProductPermissionDecisionInTx(ctx.tx, {
        ownerScope: 'server',
        workspaceId: null,
        decision: {
          decisionId: payload.decisionId,
          action: 'workspace.configure',
          result: kernel.effect,
          reasonCode: kernel.effect === 'allow' ? 'granted' : 'not_granted',
          policyEngineVersion: 'nanocore-policy:v1',
          policySnapshotId: payload.baseRevision,
          subjectSummary: {
            principal: subject.principal,
            responsibleHumanId: subject.responsibleHumanId,
          },
          resourceSummary: {
            kind: 'policy',
            policyRevision: payload.proposedRevision,
            candidateArtifactId: payload.candidateArtifactId,
          },
          contextSummary: {
            operation: 'policy.write',
            requestId: payload.requestId,
            threadId: payload.threadId,
            turnId: payload.turnId,
          },
          enforcementPoint: 'policy.write@decide',
          ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
          mediation: {
            operation: 'policy.write',
            stage: 'decide',
            proposalDigest: payload.proposalDigest,
            authorizationRevision,
            subject,
            role: 'final',
            kernel: { effect: kernel.effect, reason: kernel.reasons[0]?.code ?? 'not_granted' },
            invocations: [],
            consumedStatements: [],
          },
          auditActor: subject.actor,
          now: new Date(nowMs).toISOString(),
        },
      });
      const approval = {
        proposalDigest: payload.proposalDigest,
        policyRevision: payload.baseRevision,
        authorizationRevision,
      };
      return {
        decisionId: payload.decisionId,
        approval,
        binding: policyDecisionBinding(payload, authorizationRevision),
        reviewedGeneration: gen.reviewedGeneration,
        expiresAtMs,
      };
    },
    beforeCommit: (ctx: StorageReadContext, payload: PolicyWriteAdmitInput) => {
      const gen = computePolicyReviewedGenerationInTx(ctx.tx, {
        excludeDecisionId: payload.decisionId,
      });
      if (!gen.excludedDecision || gen.reviewedGeneration !== payload.expectedReviewedGeneration) {
        throw new StorageOperationRefusalError('conflict', {
          owner: 'Policy',
          check: 'policy-reviewed-generation-commit',
          stage: 'commit',
        });
      }
      verifyAffectedWorkspaceViewsInTx(ctx.tx, ctx.workspaceViews, payload.affectedWorkspaces);
      const { authorizationRevision, expiresAtMs } = verifyPolicyActorAndKernelInTx(ctx.tx, {
        actor: payload.actor,
        serverMode: payload.serverMode,
        loadedPolicyDocument: payload.loadedPolicyDocument,
        proposedDocument: payload.proposedDocument,
        admittedDecisions: gen.decisions,
        nowMs: Date.now(),
      });
      verifyStoredDecisionBinding(
        gen.excludedDecision,
        policyDecisionBinding(payload, authorizationRevision)
      );
      requireCurrentAuthority(expiresAtMs);
    },
  },
});

const ops = policyStorageOperations.ops;

/** Reads the current Policy reviewed generation `G(Q)` from Core off-Main. */
export async function readPolicyReviewedGenerationOffMain(
  dataRoot: string,
  options?: { readonly signal?: AbortSignal | undefined }
): Promise<{ readonly reviewedGeneration: string; readonly count: number }> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.reviewedGenerationRead,
    {},
    { signal: options?.signal }
  );
}

/**
 * Records a decision and its Audit in Core. This does not activate a Policy revision.
 */
export async function admitPolicyWriteOffMain(
  dataRoot: string,
  input: PolicyWriteAdmitInput,
  options?: {
    readonly signal?: AbortSignal | undefined;
  }
): Promise<PolicyWriteAdmitResult> {
  const client = getCoreStorageClient(dataRoot);
  return (
    await client.write(coreTarget(dataRoot), ops.policyWriteAdmit, input, {
      signal: options?.signal,
      failOnFrozen: true,
    })
  ).value;
}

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

/** Reads the authoritative active Server Policy revision off-Main from Core SQLite. */
export async function readActiveServerPolicyOffMain(
  dataRoot: string,
  caller: StorageCaller
): Promise<{
  readonly initialized: boolean;
  readonly headRevisionId: string | null;
  readonly contentDigest: string | null;
  readonly origin: 'shipped-defaults' | 'admitted-import' | 'publication' | null;
  readonly document: PolicyDocumentV1 | null;
  readonly shippedDefaultsApply: boolean;
  readonly writes: number;
}> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), ops.activeServerPolicyRead, {
    caller,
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
