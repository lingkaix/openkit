import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  allocateEntityId,
  isEntityId,
  KernelAuditEventSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  InjectionVisibilitySchema,
  VaultCredentialExposureClassSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, auditEventFromRow, type PreparedAuditEvent } from '../audit-events.js';
import { revokeOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { readThreadRow } from '../history/history-records.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageRecordOwner,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { userDatabaseRecordPrefix } from '../storage/user-database.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';
import { type NativeThreadLogin, NativeThreadLoginSchema } from './native-thread-login.js';
import {
  type AdvanceActiveVaultReferenceVersionInput,
  assertAllowedInjectionPaths,
  assertVaultGrantScope,
  assertVaultInjectionPlanTargets,
  assertVaultReferenceScope,
  assertVaultUseIdentifiers,
  assertVaultUseResolution,
  type CreateVaultGrantInput,
  type CreateVaultInjectionPlanInput,
  type CreateVaultInjectionReceiptInput,
  type CreateVaultReferenceInput,
  type CreateVaultReferenceResult,
  type CreateVaultUseRecordInput,
  HarnessLoginMetadataSchema,
  HarnessLoginObservationsSchema,
  mapVaultGrantRow,
  mapVaultInjectionPlanRow,
  mapVaultInjectionReceiptRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type NarrowVaultGrantConstraints,
  type RebindWorkspaceVaultReferenceInput,
  type SealedValue,
  SealedValueSchema,
  type StoredMaterial,
  StoredMaterialSchema,
  SubscriptionPairSchema,
  type VaultCredentialWriter,
  VaultCredentialWriterSchema,
  VaultEpochPlacementSchema,
  VaultGrantNarrowingError,
  type VaultGrantRecord,
  type VaultGrantRow,
  type VaultInjectionPlanRecord,
  type VaultInjectionPlanRow,
  type VaultInjectionReceiptRecord,
  type VaultInjectionReceiptRow,
  type VaultReferenceRecord,
  type VaultReferenceRow,
  type VaultUseRecord,
  type VaultUseRow,
  vaultCredentialWriterOf,
} from './vault-native-codecs.js';
import { deleteVaultValue, writeVaultValue } from './vault-value-rows.js';

/** Scope identity of a Vault home database (server=core, workspace, or user). */
export interface VaultOwnerScopeTarget {
  readonly ownerScope: 'server' | 'workspace' | 'user';
  readonly workspaceId?: string | null | undefined;
  readonly userId?: string | null | undefined;
}

/** Origin coordinates persisted on grants, plans, and receipts to bind a record to its home generation. */
export interface VaultSupplyOrigin {
  readonly scope: 'server' | 'workspace' | 'user';
  readonly id: string;
  readonly generation: number;
}

/** Registered Workspace and User homes discovered from Core off Main. */
export interface VaultHomesInventory {
  readonly workspaces: readonly {
    readonly workspaceId: string;
    readonly generation: number;
    readonly lifecycleState: string;
  }[];
  readonly userIds: readonly string[];
}

function isUuidV7EntityId(prefix: 'grant', value: string): boolean {
  return isEntityId(prefix, value) && value.split('_')[1]?.[14] === '7';
}

const StorageCallerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('core') }).strict(),
  z
    .object({
      kind: z.literal('user'),
      userId: z.string().min(1),
      isDeploymentAdministrator: z.boolean(),
    })
    .strict(),
]);

const VaultOwnerScopeSchema = z.enum(['server', 'workspace', 'user']);

const VaultOwnerTargetSchema = z
  .object({
    ownerScope: VaultOwnerScopeSchema,
    workspaceId: z.string().min(1).nullable().optional(),
    userId: z.string().min(1).nullable().optional(),
  })
  .strict();

const VaultOriginSchema = z
  .object({
    scope: VaultOwnerScopeSchema,
    id: z.string().min(1),
    generation: z.number().int().positive(),
  })
  .strict();

const PreparedAuditSchema = KernelAuditEventSchema.safeExtend({
  createdAt: z.string().min(1),
  occurredAt: z.string().min(1),
});

const EmptyInputSchema = z.object({}).strict();

const ReferenceGetInputSchema = VaultOwnerTargetSchema.extend({
  referenceId: z.string().min(1),
}).strict();

const ReferenceListInputSchema = VaultOwnerTargetSchema.extend({
  status: z.enum(['active', 'revoked', 'unbound']).optional(),
  onlyLogin: z.boolean().optional(),
}).strict();

const ReferenceCreateInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema,
  referenceId: z.string().min(1),
  displayName: z.string().min(1),
  secretKind: z.string().min(1),
  sealed: StoredMaterialSchema,
  login: HarnessLoginMetadataSchema.optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ReferenceAdvanceInputSchema = VaultOwnerTargetSchema.extend({
  sealed: StoredMaterialSchema,
  referenceId: z.string().min(1),
  currentVersion: z.number().int().positive(),
  expectedWriterGeneration: z.number().int().nonnegative(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ExcludedMediatedPlanSchema = z
  .object({
    planId: z.string().min(1),
    grantId: z.string().min(1),
  })
  .strict();

const ReferenceRevokeInputSchema = VaultOwnerTargetSchema.extend({
  providerSubscriptionAccount: SubscriptionPairSchema.optional(),
  actor: ActorRefSchema,
  referenceId: z.string().min(1),
  now: z.string().min(1).optional(),
  markStopRequestedAt: z.string().min(1).optional(),
  excludePlans: z.array(ExcludedMediatedPlanSchema).optional(),
  openLaunchIds: z.array(z.string().min(1)).optional(),
  markUsedAtOrAfter: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ReferenceRebindInputSchema = z
  .object({
    sourceReferenceId: z.string().min(1),
    actor: ActorRefSchema,
    referenceId: z.string().min(1),
    workspaceId: z.string().min(1),
    sealed: StoredMaterialSchema,
    currentVersion: z.number().int().positive(),
    now: z.string().min(1).optional(),
    audit: PreparedAuditSchema.optional(),
  })
  .strict();

const ReferenceWriterInputSchema = VaultOwnerTargetSchema.extend({
  referenceId: z.string().min(1),
  action: z.enum(['delegate', 'release']),
  receiptId: z.string().min(1),
  expectedGeneration: z.number().int().nonnegative(),
  expectedVersion: z.number().int().positive(),
  placement: VaultEpochPlacementSchema.optional(),
  neverSentReceiptId: z.string().min(1).optional(),
  now: z.string().min(1).optional(),
}).strict();

const ReferenceLoginStateInputSchema = z
  .object({
    userId: z.string().min(1),
    referenceId: z.string().min(1),
    quarantined: z.boolean(),
    now: z.string().min(1).optional(),
  })
  .strict();

const ReferenceLoginObserveInputSchema = z
  .object({
    userId: z.string().min(1),
    referenceId: z.string().min(1),
    accountId: z.string().min(1),
    materialGeneration: z.number().int().positive(),
    observations: HarnessLoginObservationsSchema,
    now: z.string().min(1),
  })
  .strict();

const GrantGetInputSchema = VaultOwnerTargetSchema.extend({
  grantId: z.string().min(1),
}).strict();

const GrantListInputSchema = VaultOwnerTargetSchema.extend({
  vaultReferenceId: z.string().min(1).optional(),
  status: z.enum(['active', 'revoked', 'expired']).optional(),
  onlyTarget: z.boolean().optional(),
}).strict();

const GrantCreateInputSchema = VaultOwnerTargetSchema.extend({
  grantId: z.string().min(1),
  vaultReferenceId: z.string().min(1),
  referenceOrigin: VaultOriginSchema.optional(),
  subjectSummary: z.string().nullable().optional(),
  targetAgentId: z.string().nullable().optional(),
  targetLaunchId: z.string().nullable().optional(),
  targetCapabilityId: z.string().nullable().optional(),
  allowedInjectionPaths: z.array(z.string().min(1)).min(1),
  lifetime: z.enum(['capability-call', 'turn', 'launch', 'workspace', 'server']),
  policyDecisionId: z.string().nullable().optional(),
  approvalId: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const GrantCreateCommandInputSchema = GrantCreateInputSchema.extend({
  caller: StorageCallerSchema,
  actor: ActorRefSchema,
  commandName: z.string().min(1),
  requestId: z.string().min(1),
}).strict();

const GrantRevokeInputSchema = VaultOwnerTargetSchema.extend({
  reason: z.literal('unbound').optional(),
  actor: ActorRefSchema,
  grantId: z.string().min(1),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const GrantNarrowInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema,
  grantId: z.string().min(1),
  replacementGrantId: z.string().min(1),
  constraints: z
    .object({
      targetAgentId: z.string().optional(),
      targetLaunchId: z.string().optional(),
      targetCapabilityId: z.string().optional(),
      allowedInjectionPaths: z.array(z.string()).optional(),
      expiresAt: z.string().optional(),
    })
    .strict(),
  referenceVerifiedActive: z.boolean().optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const GrantNarrowCommandInputSchema = GrantNarrowInputSchema.extend({
  caller: StorageCallerSchema,
  actor: ActorRefSchema,
  commandName: z.string().min(1),
  requestId: z.string().min(1),
}).strict();

const PlanGetInputSchema = z.object({ planId: z.string().min(1) }).strict();
const PlanListInputSchema = z
  .object({
    grantId: z.string().min(1).optional(),
    capabilityId: z.string().min(1).optional(),
    packageSnapshotId: z.string().min(1).optional(),
    status: z.enum(['active', 'revoked', 'expired']).optional(),
  })
  .strict();
const PlanCreateInputSchema = z
  .object({
    planId: z.string().min(1),
    grantId: z.string().min(1),
    grantOrigin: VaultOriginSchema.optional(),
    materialVersion: z.number().int().positive().optional(),
    packageSnapshotId: z.string().nullable().optional(),
    capabilityId: z.string().nullable().optional(),
    injectionVisibility: InjectionVisibilitySchema,
    targetPath: z.string().nullable().optional(),
    targetEnvVarName: z.string().nullable().optional(),
    expirationBehavior: z.string().min(1),
    revocationBehavior: z.string().min(1),
    redactionRule: z.string().min(1),
    backendCapabilityRequirement: z.string().min(1),
    identityMaterial: z
      .object({
        tokenHash: z.string().min(1),
        materialVersion: z.number().int().positive(),
      })
      .strict()
      .optional(),
    now: z.string().min(1).optional(),
  })
  .strict();

const ReceiptGetInputSchema = z.object({ receiptId: z.string().min(1) }).strict();
const ReceiptListInputSchema = z
  .object({
    planId: z.string().min(1).optional(),
    grantId: z.string().min(1).optional(),
    launchId: z.string().min(1).optional(),
    revocationStatus: z.enum(['active', 'revoked', 'expired', 'stale-session']).optional(),
  })
  .strict();

const ReceiptCreateInputSchema = z
  .object({
    receiptId: z.string().min(1),
    planId: z.string().min(1),
    grantId: z.string().min(1),
    grantOrigin: VaultOriginSchema.optional(),
    launchId: z.string().nullable().optional(),
    capabilityCallId: z.string().nullable().optional(),
    backendSummary: z.string().min(1),
    injectedAt: z.string().min(1),
    expiresAt: z.string().nullable().optional(),
    attemptId: z.string().nullable().optional(),
    exposureClass: VaultCredentialExposureClassSchema.nullable().optional(),
    revocationStatus: z.enum(['active', 'revoked', 'expired', 'stale-session']),
    auditEventId: z.string().nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
    audit: PreparedAuditSchema.optional(),
  })
  .strict();

const UseGetInputSchema = z.object({ dbKey: z.string().min(1), useId: z.string().min(1) }).strict();
const UseListInputSchema = z
  .object({
    dbKey: z.string().min(1),
    vaultReferenceId: z.string().min(1).optional(),
    grantId: z.string().min(1).optional(),
    planId: z.string().min(1).optional(),
    receiptId: z.string().min(1).optional(),
    launchId: z.string().min(1).optional(),
    outcome: z.enum(['succeeded', 'failed', 'denied']).optional(),
    openStopWishOnly: z.boolean().optional(),
  })
  .strict();

const UseStopWishInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('mark-plan-launch'),
      ownerScope: z.enum(['server', 'workspace']),
      workspaceId: z.string().min(1).optional(),
      planId: z.string().min(1),
      launchId: z.string().min(1),
      requestedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('mark-reference'),
      ownerScope: z.enum(['server', 'workspace']),
      workspaceId: z.string().min(1).optional(),
      referenceId: z.string().min(1),
      requestedAt: z.string().min(1),
      excludePlans: z.array(ExcludedMediatedPlanSchema).optional(),
      openLaunchIds: z.array(z.string().min(1)).optional(),
      markUsedAtOrAfter: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('clear-launches'),
      ownerScope: z.enum(['server', 'workspace']),
      workspaceId: z.string().min(1).optional(),
      launchIds: z.array(z.string().min(1)).min(1),
    })
    .strict(),
]);

const UseCreateInputSchema = z
  .object({
    useId: z.string().min(1),
    ownerScope: z.enum(['server', 'workspace']),
    workspaceId: z.string().nullable().optional(),
    vaultReferenceId: z.string().min(1),
    materialVersion: z.number().int().positive().nullable().optional(),
    resolvingPath: z.enum(['grant', 'plan', 'admin', 'provider']),
    grantId: z.string().nullable().optional(),
    planId: z.string().nullable().optional(),
    receiptId: z.string().nullable().optional(),
    launchId: z.string().nullable().optional(),
    capabilityCallId: z.string().nullable().optional(),
    outcome: z.enum(['succeeded', 'failed', 'denied']),
    failureCode: z.string().nullable().optional(),
    auditEventId: z.string().nullable().optional(),
    usedAt: z.string().min(1),
    stopRequestedAt: z.string().min(1).nullable().optional(),
    audit: PreparedAuditSchema.optional(),
  })
  .strict();

const CascadeGrantInputSchema = z
  .object({
    grantId: z.string().min(1),
    origin: VaultOriginSchema,
    now: z.string().min(1).optional(),
  })
  .strict();

const SealWorkspaceInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    now: z.string().min(1).optional(),
  })
  .strict();

const ThreadLoginReadInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();

const BindingMutateInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('revoke-withdraw-recovery'),
      planId: z.string().min(1),
      launchId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('revoke-receipts-complete'),
      receiptIds: z.array(z.string().min(1)).min(1),
      revocationStatus: z.enum(['revoked', 'stale-session']),
      exposureEndedAt: z.string().nullable().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('revoke-plan-complete'),
      planId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('replace-complete'),
      previousReceiptId: z.string().min(1),
      receipt: ReceiptCreateInputSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('mcp-receipts-complete'),
      receipts: z.array(ReceiptCreateInputSchema).min(1),
    })
    .strict(),
]);

const AuditLookupInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('binding-revocation'),
      workspaceId: z.string().min(1),
      requestId: z.string().min(1),
      resource: z.string().min(1),
      actor: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('issued-grant-id'),
      dbKey: z.string().min(1).optional(),
      requestId: z.string().min(1),
    })
    .strict(),
]);

function refuse(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'execute' = 'execute',
  cause?: unknown
): never {
  throw new StorageOperationRefusalError(
    code,
    { owner: 'Vault', check, stage },
    cause === undefined ? undefined : { cause }
  );
}

const REFERENCE_COMMON_COLUMNS = `
  reference_id,
  display_name,
  secret_kind,
  backend_locator,
  status,
  current_version,
  login_provider,
  login_account_id,
  login_quarantined,
  login_observations_json,
  credential_writer_json,
  created_at,
  updated_at
`;

const GRANT_COMMON_COLUMNS = `
  schema_version AS schemaVersion,
  grant_id,
  issuance,
  vault_reference_id,
  reference_scope,
  reference_owner_id,
  reference_generation,
  subject_summary,
  target_agent_id,
  target_launch_id,
  target_capability_id,
  allowed_injection_paths,
  lifetime,
  policy_decision_id,
  approval_id,
  status,
  created_at,
  expires_at
`;

const PLAN_COLUMNS = `
  plan_id,
  grant_id,
  package_snapshot_id,
  capability_id,
  injection_visibility,
  target_path,
  target_env_var_name,
  expiration_behavior,
  revocation_behavior,
  redaction_rule,
  backend_capability_requirement,
  status,
  created_at
`;

const RECEIPT_COLUMNS = `
  receipt_id,
  plan_id,
  grant_id,
  launch_id,
  capability_call_id,
  backend_summary,
  injected_at,
  expires_at,
  attempt_id,
  exposure_class,
  exposure_ended_at,
  revocation_status,
  audit_event_id
`;

const USE_COLUMNS = `
  use_id,
  owner_scope,
  workspace_id,
  vault_reference_id,
  material_version,
  resolving_path,
  grant_id,
  plan_id,
  receipt_id,
  launch_id,
  capability_call_id,
  outcome,
  failure_code,
  audit_event_id,
  used_at,
  stop_requested_at
`;

/**
 * Marks `stop_requested_at` on every succeeded launch-linked use of a reference except uses whose
 * recorded injection plan is proven to use the secret only through OpenKit (`excludePlans`).
 * Uses the same plan-level decision as `findCredentialHolders`; unreadable or missing plans are
 * not excluded and fail closed as value holders. Missing `vault_use_records` fails closed.
 */
function markReferenceStopWishesInTx(
  tx: StorageWriteTx,
  input: {
    readonly referenceId: string;
    readonly requestedAt: string;
    readonly excludePlans?:
      | readonly { readonly planId: string; readonly grantId: string }[]
      | undefined;
    readonly openLaunchIds?: readonly string[] | undefined;
    readonly markUsedAtOrAfter?: string | undefined;
  }
): { readonly markedCount: number; readonly launchIds: readonly string[] } {
  const excludedPlanGrant = new Map(
    (input.excludePlans ?? []).map(({ planId, grantId }) => [planId, grantId])
  );
  const openLaunches = input.openLaunchIds ? new Set(input.openLaunchIds) : null;
  const rows = tx.all<{
    readonly use_id: string;
    readonly grant_id: string | null;
    readonly plan_id: string | null;
    readonly launch_id: string;
    readonly used_at: string;
  }>(
    `SELECT use_id, grant_id, plan_id, launch_id, used_at FROM vault_use_records
     WHERE vault_reference_id = ? AND outcome = 'succeeded' AND launch_id IS NOT NULL
       AND holder_end_proof IS NOT 'not-followed'`,
    input.referenceId
  );
  let markedCount = 0;
  const launchIds = new Set<string>();
  for (const row of rows) {
    if (
      row.plan_id !== null &&
      row.grant_id !== null &&
      excludedPlanGrant.get(row.plan_id) === row.grant_id
    ) {
      continue;
    }
    if (
      openLaunches !== null &&
      !openLaunches.has(row.launch_id) &&
      (input.markUsedAtOrAfter === undefined || row.used_at < input.markUsedAtOrAfter)
    ) {
      continue;
    }
    const updated = tx.run(
      'UPDATE vault_use_records SET stop_requested_at = COALESCE(stop_requested_at, ?) WHERE use_id = ?',
      input.requestedAt,
      row.use_id
    );
    if (updated.changes > 0) markedCount += updated.changes;
    launchIds.add(row.launch_id);
  }
  return { markedCount, launchIds: [...launchIds] };
}

export function forgetCopiedHolders(copy: { exec(sql: string): unknown }) {
  copy.exec(`UPDATE vault_use_records SET holder_place_json=NULL, stop_requested_at=NULL,
    holder_end_proof='not-followed'`);
}

/** Owner databases have different columns. Copy their complete rows, including additive fields. */
export function writeRestoredVaultRow(
  tx: StorageWriteTx,
  table: 'vault_references' | 'vault_grants' | 'vault_use_records',
  row: Record<string, unknown>
) {
  const [insert, key] = {
    vault_references: ['INSERT INTO vault_references', 'reference_id'],
    vault_grants: ['INSERT INTO vault_grants', 'grant_id'],
    vault_use_records: ['INSERT INTO vault_use_records', 'use_id'],
  }[table];
  const columns = Object.keys(row);
  if (columns.some((column) => !/^[a-z][a-z0-9_]*$/.test(column)))
    throw new Error('Invalid Vault column.');
  const names = columns.map((column) => `"${column}"`);
  tx.run(
    `${insert} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})
    ON CONFLICT(${key}) DO UPDATE SET ${names.map((name) => `${name}=excluded.${name}`).join(',')}`,
    ...columns.map((name) => row[name])
  );
}

export function endRestoredGrants(tx: StorageWriteTx, restoreId: string, now: string) {
  tx.run(
    `UPDATE vault_grants SET status='revoked', ended_reason='restore',
    ended_at=?, ended_by_json=? WHERE status='active' AND ended_at IS NULL`,
    now,
    JSON.stringify({ kind: 'system', id: restoreId, responsibleUserId: null })
  );
}

function stampOwner<T extends object>(
  row: T,
  owner: VaultOwnerScopeTarget
): T & {
  readonly owner_scope: 'server' | 'workspace' | 'user';
  readonly workspace_id: string | null;
  readonly user_id: string | null;
} {
  return {
    ...row,
    owner_scope: owner.ownerScope,
    workspace_id: owner.ownerScope === 'workspace' ? (owner.workspaceId ?? null) : null,
    user_id: owner.ownerScope === 'user' ? (owner.userId ?? null) : null,
  };
}

function originFromContext(
  ctx: StorageReadContext | StorageWriteContext,
  owner: VaultOwnerScopeTarget
): VaultSupplyOrigin {
  if (owner.ownerScope === 'server') {
    return { scope: 'server', id: 'server', generation: 1 };
  }
  if (owner.ownerScope === 'user' && owner.userId) {
    return { scope: 'user', id: owner.userId, generation: 1 };
  }
  if (owner.ownerScope === 'workspace' && owner.workspaceId) {
    return {
      scope: 'workspace',
      id: owner.workspaceId,
      generation: ctx.generation ?? 1,
    };
  }
  refuse('invalid_request', 'vault-origin', 'validate');
}

function ownerDbKey(owner: VaultOwnerScopeTarget): string {
  if (owner.ownerScope === 'workspace' && owner.workspaceId) {
    return `workspace:${owner.workspaceId}`;
  }
  if (owner.ownerScope === 'user' && owner.userId) {
    return `user:${owner.userId}`;
  }
  return 'core';
}

function assertTargetMatchesOwner(
  ctx: StorageReadContext | StorageWriteContext,
  owner: VaultOwnerScopeTarget
): void {
  if (owner.ownerScope === 'server' && ctx.scope !== 'core') {
    refuse('invalid_request', 'scope-mismatch', 'validate');
  }
  if (owner.ownerScope === 'workspace' && ctx.scope !== 'workspace') {
    refuse('invalid_request', 'scope-mismatch', 'validate');
  }
  if (owner.ownerScope === 'user' && ctx.scope !== 'user') {
    refuse('invalid_request', 'scope-mismatch', 'validate');
  }
}

function readVaultReferenceInTx(
  tx: StorageReadTx,
  owner: VaultOwnerScopeTarget,
  referenceId: string
): VaultReferenceRecord | null {
  const row = tx.get<Omit<VaultReferenceRow, 'owner_scope' | 'workspace_id' | 'user_id'>>(
    `SELECT ${REFERENCE_COMMON_COLUMNS} FROM vault_references WHERE reference_id = ?`,
    referenceId
  );
  return row ? mapVaultReferenceRow(stampOwner(row, owner)) : null;
}

function listVaultReferencesInTx(
  tx: StorageReadTx,
  owner: VaultOwnerScopeTarget,
  filter?: { readonly status?: string | undefined; readonly onlyLogin?: boolean | undefined }
): VaultReferenceRecord[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter?.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter?.onlyLogin) {
    where.push('login_provider IS NOT NULL');
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = tx.all<Omit<VaultReferenceRow, 'owner_scope' | 'workspace_id' | 'user_id'>>(
    `SELECT ${REFERENCE_COMMON_COLUMNS} FROM vault_references ${clause} ORDER BY created_at ASC, reference_id ASC`,
    ...params
  );
  return rows.map((row) => mapVaultReferenceRow(stampOwner(row, owner)));
}

function readVaultGrantInTx(
  tx: StorageReadTx,
  owner: VaultOwnerScopeTarget,
  grantId: string
): VaultGrantRecord | null {
  const row = tx.get<Omit<VaultGrantRow, 'owner_scope' | 'workspace_id' | 'user_id'>>(
    `SELECT ${GRANT_COMMON_COLUMNS} FROM vault_grants WHERE grant_id = ?`,
    grantId
  );
  return row ? mapVaultGrantRow(stampOwner(row, owner)) : null;
}

function listVaultGrantsInTx(
  tx: StorageReadTx,
  owner: VaultOwnerScopeTarget,
  filter?: {
    readonly vaultReferenceId?: string | undefined;
    readonly status?: string | undefined;
    readonly onlyTarget?: boolean | undefined;
  }
): VaultGrantRecord[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter?.vaultReferenceId) {
    where.push('vault_reference_id = ?');
    params.push(filter.vaultReferenceId);
  }
  if (filter?.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter?.onlyTarget) {
    where.push("issuance = 'target'");
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = tx.all<Omit<VaultGrantRow, 'owner_scope' | 'workspace_id' | 'user_id'>>(
    `SELECT ${GRANT_COMMON_COLUMNS} FROM vault_grants ${clause} ORDER BY created_at ASC, grant_id ASC`,
    ...params
  );
  return rows.map((row) => mapVaultGrantRow(stampOwner(row, owner)));
}

function readVaultPlanInTx(tx: StorageReadTx, planId: string): VaultInjectionPlanRecord | null {
  const row = tx.get<VaultInjectionPlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM vault_injection_plans WHERE plan_id = ?`,
    planId
  );
  return row ? mapVaultInjectionPlanRow(row) : null;
}

function readVaultReceiptInTx(
  tx: StorageReadTx,
  receiptId: string
): VaultInjectionReceiptRecord | null {
  const row = tx.get<VaultInjectionReceiptRow>(
    `SELECT ${RECEIPT_COLUMNS} FROM vault_injection_receipts WHERE receipt_id = ?`,
    receiptId
  );
  return row ? mapVaultInjectionReceiptRow(row) : null;
}

function readVaultUseInTx(tx: StorageReadTx, useId: string): VaultUseRecord | null {
  const row = tx.get<VaultUseRow>(
    `SELECT ${USE_COLUMNS} FROM vault_use_records WHERE use_id = ?`,
    useId
  );
  return row ? mapVaultUseRow(row) : null;
}

function nextWriterGeneration(writer: VaultCredentialWriter): number {
  if (writer.generation >= Number.MAX_SAFE_INTEGER) {
    refuse('credential_family_busy', 'writer-generation-overflow');
  }
  return writer.generation + 1;
}

function writeCredentialWriterInTx(
  tx: StorageWriteTx,
  referenceId: string,
  writer: VaultCredentialWriter,
  now: string
): void {
  const validated = VaultCredentialWriterSchema.parse(writer);
  tx.run(
    'UPDATE vault_references SET credential_writer_json = ?, updated_at = ? WHERE reference_id = ?',
    JSON.stringify(writeRetainedV1(validated)),
    now,
    referenceId
  );
}

function ownerOfVaultOrigin(origin: VaultSupplyOrigin | undefined): StorageRecordOwner | null {
  if (!origin || origin.scope === 'server') return null;
  return origin.scope === 'workspace'
    ? { scope: 'workspace', workspaceId: origin.id }
    : { scope: 'user', userId: origin.id };
}

function ownerTargetForOrigin(origin: VaultSupplyOrigin): VaultOwnerScopeTarget {
  if (origin.scope === 'workspace') {
    return { ownerScope: 'workspace', workspaceId: origin.id };
  }
  if (origin.scope === 'user') {
    return { ownerScope: 'user', userId: origin.id };
  }
  return { ownerScope: 'server' };
}

/**
 * Verifies live authoritative grant, reference, and Workspace generation facts directly from the
 * owning database (`ctx.tx` for server-owned grants; `ctx.ownerTx` via `readsOwnerOf` for
 * Workspace/User grants) inside the single serialized Core storage worker turn.
 */
function assertLiveSupplyInTx(
  coreTx: StorageReadTx,
  ownerTx: StorageReadTx | undefined,
  input: {
    readonly grantId: string;
    readonly origin: VaultSupplyOrigin;
    readonly expectedMaterialVersion?: number | undefined;
  }
): { readonly materialVersion: number } {
  const { grantId, origin, expectedMaterialVersion } = input;
  if (origin.scope === 'server') {
    const grant = readVaultGrantInTx(coreTx, { ownerScope: 'server' }, grantId);
    if (!grant) refuse('vault_grant_not_found', 'server-grant-exists');
    const reference = readVaultReferenceInTx(
      coreTx,
      { ownerScope: 'server' },
      grant.vaultReferenceId
    );
    if (
      grant.issuance !== 'target' ||
      grant.status !== 'active' ||
      !reference ||
      reference.status !== 'active' ||
      reference.login?.quarantined ||
      !Number.isSafeInteger(reference.currentVersion) ||
      reference.currentVersion < 1 ||
      (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now()))
    ) {
      refuse('vault_grant_not_active', 'server-supply-inactive');
    }
    if (
      expectedMaterialVersion !== undefined &&
      reference.currentVersion !== expectedMaterialVersion
    ) {
      refuse('vault_grant_not_active', 'server-material-version-superseded');
    }
    return { materialVersion: reference.currentVersion };
  }

  if (!ownerTx) {
    refuse('vault_grant_not_active', 'owner-db-unavailable');
  }
  if (origin.scope === 'workspace') {
    const ws = coreTx.get<{
      status: string;
      lifecycle_state: string;
      active_db_generation: number | null;
    }>(
      `SELECT status, lifecycle_state, active_db_generation
       FROM workspace_registry
       WHERE workspace_id = ?`,
      origin.id
    );
    if (
      !ws ||
      ws.status !== 'active' ||
      ws.lifecycle_state !== 'active' ||
      ws.active_db_generation !== origin.generation
    ) {
      refuse('vault_grant_not_active', 'workspace-generation-not-current');
    }
  }
  const ownerTarget = ownerTargetForOrigin(origin);
  const grant = readVaultGrantInTx(ownerTx, ownerTarget, grantId);
  if (
    !grant ||
    grant.issuance !== 'target' ||
    grant.status !== 'active' ||
    (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now()))
  ) {
    refuse('vault_grant_not_active', 'owner-grant-inactive');
  }
  const refMeta = ownerTx.get<{
    readonly reference_scope: string;
    readonly reference_owner_id: string;
  }>('SELECT reference_scope, reference_owner_id FROM vault_grants WHERE grant_id = ?', grantId);
  if (refMeta?.reference_scope === 'user' && origin.scope === 'workspace') {
    const userRow = coreTx.get<{ readonly status: string }>(
      'SELECT status FROM users WHERE id = ?',
      refMeta.reference_owner_id
    );
    if (
      userRow?.status !== 'active' ||
      expectedMaterialVersion === undefined ||
      !Number.isSafeInteger(expectedMaterialVersion) ||
      expectedMaterialVersion < 1
    ) {
      refuse('vault_grant_not_active', 'owner-user-reference-inactive');
    }
    return { materialVersion: expectedMaterialVersion };
  }
  const reference =
    refMeta?.reference_scope === 'server'
      ? readVaultReferenceInTx(coreTx, { ownerScope: 'server' }, grant.vaultReferenceId)
      : readVaultReferenceInTx(ownerTx, ownerTarget, grant.vaultReferenceId);
  if (
    !reference ||
    reference.status !== 'active' ||
    reference.login?.quarantined ||
    !Number.isSafeInteger(reference.currentVersion) ||
    reference.currentVersion < 1
  ) {
    refuse('vault_grant_not_active', 'owner-reference-inactive');
  }
  if (
    expectedMaterialVersion !== undefined &&
    reference.currentVersion !== expectedMaterialVersion
  ) {
    refuse('vault_grant_not_active', 'material-version-superseded');
  }
  return { materialVersion: reference.currentVersion };
}

/**
 * Atomically revokes run-bound tokens, active injection plans, and projects active injection receipts
 * for one grant inside a Core write transaction.
 */
export function cascadeGrantRevocationInTx(
  tx: StorageWriteTx,
  grantId: string,
  origin: VaultSupplyOrigin,
  now = new Date()
): void {
  const tokens = tx.all<{ tokenId: string }>(
    `SELECT t.token_id AS tokenId
     FROM openkit_access_tokens t
     JOIN vault_injection_plans p
       ON p.plan_id = json_extract(t.run_subject_json, '$.planId')
      AND p.grant_id = json_extract(t.run_subject_json, '$.grantId')
     WHERE t.run_subject_json IS NOT NULL
       AND t.revoked_at IS NULL
       AND p.grant_id = ?
       AND p.grant_scope = ?
       AND p.grant_owner_id = ?
       AND p.grant_generation = ?`,
    grantId,
    origin.scope,
    origin.id,
    origin.generation
  );
  for (const row of tokens) {
    revokeOpenKitAccessTokenRecordInTx(tx, row.tokenId, now);
  }
  tx.run(
    `UPDATE vault_injection_plans
     SET status = 'revoked'
     WHERE grant_id = ? AND status = 'active'
       AND grant_scope = ? AND grant_owner_id = ? AND grant_generation = ?`,
    grantId,
    origin.scope,
    origin.id,
    origin.generation
  );
  tx.run(
    `UPDATE vault_injection_receipts
     SET revocation_status = CASE WHEN EXISTS (
       SELECT 1 FROM vault_injection_plans AS plan
       WHERE plan.plan_id = vault_injection_receipts.plan_id
         AND plan.grant_id = vault_injection_receipts.grant_id
         AND (
           plan.injection_visibility = 'gateway-only'
           OR (
             plan.backend_capability_requirement = 'worker-control'
             AND plan.injection_visibility = 'external-handle'
           )
         )
     ) THEN 'revoked' ELSE 'stale-session' END
     WHERE revocation_status = 'active'
       AND grant_id = ? AND grant_scope = ? AND grant_owner_id = ? AND grant_generation = ?`,
    grantId,
    origin.scope,
    origin.id,
    origin.generation
  );
}

/**
 * RG-B5: Single Core-transaction seam for Workspace deletion.
 * Revokes every active run-bound access token, injection plan, and marks active injection receipts
 * stale-session across every retired generation of the Workspace. Never attests guest byte removal.
 */
export function sealWorkspaceVaultInTx(
  tx: StorageWriteTx,
  workspaceId: string,
  now = new Date()
): void {
  const tokens = tx.all<{ tokenId: string }>(
    `SELECT t.token_id AS tokenId
     FROM openkit_access_tokens t
     JOIN vault_injection_plans p
       ON p.plan_id = json_extract(t.run_subject_json, '$.planId')
      AND p.grant_id = json_extract(t.run_subject_json, '$.grantId')
     WHERE t.run_subject_json IS NOT NULL
       AND t.revoked_at IS NULL
       AND p.grant_scope = 'workspace'
       AND p.grant_owner_id = ?`,
    workspaceId
  );
  for (const row of tokens) {
    revokeOpenKitAccessTokenRecordInTx(tx, row.tokenId, now);
  }
  tx.run(
    `UPDATE vault_injection_plans
     SET status = 'revoked'
     WHERE grant_scope = 'workspace' AND grant_owner_id = ? AND status = 'active'`,
    workspaceId
  );
  tx.run(
    `UPDATE vault_injection_receipts
     SET revocation_status = 'stale-session'
     WHERE grant_scope = 'workspace' AND grant_owner_id = ? AND revocation_status = 'active'`,
    workspaceId
  );
}

function assertReceiptActorInTx(
  tx: StorageReadTx,
  payload: z.infer<typeof ReceiptCreateInputSchema>,
  plan: VaultInjectionPlanRecord
): void {
  if (payload.launchId || payload.capabilityCallId) return;
  if (
    payload.auditEventId &&
    plan.packageSnapshotId === null &&
    plan.capabilityId === 'mcp.list-tools' &&
    plan.injectionVisibility === 'gateway-only' &&
    ['mcp-gateway:http', 'mcp-gateway:stdio'].includes(plan.backendCapabilityRequirement)
  ) {
    const event = tx.get<{ actor_json: string }>(
      `SELECT * FROM audit_events
       WHERE audit_event_id = ?
         AND action = 'administration.mcp-discovery-preview.delivery'
         AND outcome = 'succeeded'
         AND vault_grant_id = ?
         AND resource = ?
         AND request_id IS NOT NULL`,
      payload.auditEventId,
      payload.grantId,
      `vault-injection-plan:${payload.planId}`
    );
    if (event) {
      const { actor, authentication } = readAuditEventRowV1(event);
      if (
        actor?.kind === 'integration' &&
        actor.responsibleUserId &&
        authentication?.credentialKind === 'token' &&
        authentication.credentialId === actor.id
      ) {
        return;
      }
      if (actor?.kind === 'user') return;
    }
  }
  refuse('invalid_request', 'receipt-actor-required', 'validate');
}

function insertVaultReceiptInTx(
  tx: StorageWriteTx,
  ownerTx: StorageReadTx | undefined,
  payload: z.infer<typeof ReceiptCreateInputSchema>,
  /** A replacement delivers a newer version of the secret under the plan of the first delivery. */
  isReplacement = false
): VaultInjectionReceiptRecord {
  const planRow = tx.get<
    VaultInjectionPlanRow & {
      readonly grant_scope: 'server' | 'workspace' | 'user';
      readonly grant_owner_id: string;
      readonly grant_generation: number;
      readonly material_version: number;
    }
  >(
    `SELECT ${PLAN_COLUMNS}, grant_scope, grant_owner_id, grant_generation, material_version
     FROM vault_injection_plans WHERE plan_id = ?`,
    payload.planId
  );
  if (!planRow) {
    refuse('vault_plan_not_found', 'plan-exists');
  }
  if (planRow.grant_id !== payload.grantId) {
    refuse('invalid_request', 'receipt-grant-mismatch', 'validate');
  }
  assertReceiptActorInTx(tx, payload, mapVaultInjectionPlanRow(planRow));
  if (
    !isReplacement &&
    // A program that asks again gets the version that is current then, under the plan of the start.
    planRow.backend_capability_requirement !== 'worker-control' &&
    payload.expectedVersion !== undefined &&
    payload.expectedVersion !== planRow.material_version
  ) {
    refuse('vault_receipt_conflict', 'material-version-mismatch');
  }
  const existing = readVaultReceiptInTx(tx, payload.receiptId);
  if (existing) {
    if (
      existing.planId !== payload.planId ||
      existing.grantId !== payload.grantId ||
      existing.launchId !== (payload.launchId ?? null) ||
      existing.capabilityCallId !== (payload.capabilityCallId ?? null) ||
      existing.backendSummary !== payload.backendSummary ||
      existing.injectedAt !== payload.injectedAt ||
      existing.expiresAt !== (payload.expiresAt ?? null) ||
      existing.attemptId !== (payload.attemptId ?? null) ||
      existing.exposureClass !== (payload.exposureClass ?? null) ||
      existing.auditEventId !== (payload.auditEventId ?? null) ||
      (existing.revocationStatus === 'active' && payload.revocationStatus !== 'active')
    ) {
      refuse('vault_receipt_conflict', 'receipt-identity-conflict');
    }
    return existing;
  }
  if (payload.revocationStatus === 'active') {
    if (planRow.status !== 'active') {
      refuse('vault_grant_not_active', 'plan-not-active');
    }
    const planOrigin: VaultSupplyOrigin = {
      scope: planRow.grant_scope,
      id: planRow.grant_owner_id,
      generation: planRow.grant_generation,
    };
    if (
      planOrigin.scope !== 'server' &&
      (!payload.grantOrigin ||
        payload.grantOrigin.scope !== planOrigin.scope ||
        payload.grantOrigin.id !== planOrigin.id ||
        payload.grantOrigin.generation !== planOrigin.generation)
    ) {
      refuse('vault_grant_not_active', 'receipt-origin-mismatch');
    }
    assertLiveSupplyInTx(tx, ownerTx, {
      grantId: payload.grantId,
      origin: planOrigin,
      expectedMaterialVersion: payload.expectedVersion ?? planRow.material_version,
    });
  }

  const inserted = tx.run(
    `INSERT INTO vault_injection_receipts (
      receipt_id,
      plan_id,
      grant_id,
      grant_scope,
      grant_owner_id,
      grant_generation,
      launch_id,
      capability_call_id,
      backend_summary,
      injected_at,
      expires_at,
      attempt_id,
      exposure_class,
      revocation_status,
      audit_event_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    payload.receiptId,
    payload.planId,
    payload.grantId,
    planRow.grant_scope,
    planRow.grant_owner_id,
    planRow.grant_generation,
    payload.launchId ?? null,
    payload.capabilityCallId ?? null,
    payload.backendSummary,
    payload.injectedAt,
    payload.expiresAt ?? null,
    payload.attemptId ?? null,
    payload.exposureClass ?? null,
    payload.revocationStatus,
    payload.auditEventId ?? null
  );
  if (inserted.changes !== 1) {
    refuse('vault_receipt_conflict', 'receipt-insert-conflict');
  }
  if (payload.audit) {
    appendAuditEvent(tx, payload.audit as PreparedAuditEvent);
  }
  const stored = readVaultReceiptInTx(tx, payload.receiptId);
  if (!stored) {
    refuse('vault_receipt_not_found', 'receipt-readback');
  }
  return stored;
}

function assertGrantMatchesCreatePayload(
  existing: VaultGrantRecord,
  payload: Omit<z.infer<typeof GrantCreateInputSchema>, 'grantId'>
): void {
  if (existing.issuance !== 'target') {
    refuse('vault_grant_not_active', 'imported-grant-immutable');
  }
  if (
    existing.ownerScope !== payload.ownerScope ||
    existing.workspaceId !== (payload.workspaceId ?? null) ||
    existing.userId !== (payload.userId ?? null) ||
    existing.vaultReferenceId !== payload.vaultReferenceId ||
    existing.subjectSummary !== (payload.subjectSummary ?? null) ||
    existing.targetAgentId !== (payload.targetAgentId ?? null) ||
    existing.targetLaunchId !== (payload.targetLaunchId ?? null) ||
    existing.targetCapabilityId !== (payload.targetCapabilityId ?? null) ||
    !isDeepStrictEqual(existing.allowedInjectionPaths, payload.allowedInjectionPaths) ||
    existing.lifetime !== payload.lifetime ||
    existing.policyDecisionId !== (payload.policyDecisionId ?? null) ||
    existing.approvalId !== (payload.approvalId ?? null) ||
    existing.expiresAt !== (payload.expiresAt ?? null)
  ) {
    refuse('vault_grant_conflict', 'grant-identity-conflict');
  }
}

function authorizeGrantCommand(
  ctx: StorageReadContext,
  payload: {
    readonly caller: StorageCaller;
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId?: string | null | undefined;
    readonly userId?: string | null | undefined;
  }
) {
  assertTargetMatchesOwner(ctx, payload);
  if (payload.ownerScope === 'server') {
    return authorizeServerCaller(payload.caller);
  }
  if (payload.ownerScope === 'workspace' && payload.workspaceId) {
    return authorizeWorkspaceCaller(ctx, payload.workspaceId, payload.caller);
  }
  if (payload.ownerScope === 'user' && payload.userId) {
    return payload.caller.kind === 'core' ||
      payload.caller.isDeploymentAdministrator ||
      payload.caller.userId === payload.userId
      ? { allowed: true as const, grant: payload.caller }
      : { allowed: false as const, refusal: 'forbidden' as const };
  }
  return { allowed: false as const, refusal: 'invalid_request' as const };
}

function commandActorId(payload: {
  readonly caller: StorageCaller;
  readonly actor: { readonly id: string };
}): string {
  return payload.caller.kind === 'user' ? payload.caller.userId : payload.actor.id;
}

function insertGrantRecordInTx(
  ctx: StorageWriteContext,
  payload: Omit<z.infer<typeof GrantCreateInputSchema>, 'grantId'>,
  grantId: string
): VaultGrantRecord {
  const existing = readVaultGrantInTx(ctx.tx, payload, grantId);
  if (existing) {
    assertGrantMatchesCreatePayload(existing, payload);
    return existing;
  }
  let referenceOrigin = payload.referenceOrigin;
  if (!referenceOrigin || referenceOrigin.scope === payload.ownerScope) {
    const reference = readVaultReferenceInTx(ctx.tx, payload, payload.vaultReferenceId);
    if (!reference) refuse('vault_reference_not_found', 'reference-exists');
    if (reference.status !== 'active') refuse('vault_reference_inactive', 'reference-active');
    referenceOrigin = originFromContext(ctx, payload);
  }
  const timestamp = payload.now ?? new Date().toISOString();
  const inserted = ctx.tx.run(
    `INSERT INTO vault_grants (
      schema_version,
      grant_id,
      issuance,
      vault_reference_id,
      reference_scope,
      reference_owner_id,
      reference_generation,
      subject_summary,
      target_agent_id,
      target_launch_id,
      target_capability_id,
      allowed_injection_paths,
      lifetime,
      policy_decision_id,
      approval_id,
      status,
      created_at,
      expires_at
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    grantId,
    payload.vaultReferenceId,
    referenceOrigin.scope,
    referenceOrigin.id,
    referenceOrigin.generation,
    payload.subjectSummary ?? null,
    payload.targetAgentId ?? null,
    payload.targetLaunchId ?? null,
    payload.targetCapabilityId ?? null,
    JSON.stringify([...payload.allowedInjectionPaths]),
    payload.lifetime,
    payload.policyDecisionId ?? null,
    payload.approvalId ?? null,
    timestamp,
    payload.expiresAt ?? null
  );
  if (inserted.changes !== 1) {
    refuse('vault_grant_conflict', 'grant-insert-conflict');
  }
  if (payload.audit) {
    appendAuditEvent(ctx.tx, {
      ...(payload.audit as PreparedAuditEvent),
      vaultGrantId: grantId,
    });
  }
  const stored = readVaultGrantInTx(ctx.tx, payload, grantId);
  if (!stored) refuse('vault_grant_not_found', 'grant-readback');
  return stored;
}

function changeActor(payload: {
  actor?: ActorRef | undefined;
  audit?: { actor?: ActorRef | null | undefined } | undefined;
}): ActorRef {
  const actor = payload.actor ?? payload.audit?.actor;
  if (!actor) refuse('invalid_request', 'vault-actor-required', 'validate');
  return actor;
}

function endGrant(tx: StorageWriteTx, grantId: string, at: string, actor: string, reason: string) {
  return tx.run(
    `UPDATE vault_grants SET status = 'revoked', ended_at = ?, ended_by_json = ?, ended_reason = ?
     WHERE grant_id = ? AND status = 'active' AND issuance = 'target'`,
    at,
    actor,
    reason,
    grantId
  );
}

function narrowGrantRecordInTx(
  ctx: StorageWriteContext,
  payload: Omit<z.infer<typeof GrantNarrowInputSchema>, 'replacementGrantId'>,
  replacementGrantId: string
): {
  readonly revokedGrant: VaultGrantRecord;
  readonly grant: VaultGrantRecord;
  readonly origin: VaultSupplyOrigin;
} {
  const original = readVaultGrantInTx(ctx.tx, payload, payload.grantId);
  const timestamp = payload.now ?? new Date().toISOString();
  const currentTime = Date.parse(timestamp);
  const sameDbReference = original
    ? readVaultReferenceInTx(ctx.tx, payload, original.vaultReferenceId)
    : null;
  const referenceActive =
    sameDbReference !== null
      ? sameDbReference.status === 'active'
      : Boolean(payload.referenceVerifiedActive);
  if (
    !original ||
    original.issuance !== 'target' ||
    (original.approvalId !== null &&
      (!isTargetIssuedEffectAuthority(original.approvalId) ||
        original.policyDecisionId === null)) ||
    original.status !== 'active' ||
    !referenceActive ||
    !Number.isFinite(currentTime) ||
    (original.expiresAt !== null &&
      (!Number.isFinite(Date.parse(original.expiresAt)) ||
        Date.parse(original.expiresAt) <= currentTime ||
        new Date(original.expiresAt).toISOString() !== original.expiresAt))
  ) {
    refuse('vault_grant_not_active', 'narrow-source-active');
  }
  if (
    !isEntityId('grant', replacementGrantId) ||
    !isTargetIssuedEffectAuthority(replacementGrantId) ||
    readVaultGrantInTx(ctx.tx, payload, replacementGrantId)
  ) {
    refuse('vault_grant_not_active', 'narrow-replacement-available');
  }
  const { constraints } = payload;
  let reduced = false;
  for (const field of ['targetAgentId', 'targetLaunchId', 'targetCapabilityId'] as const) {
    const next = constraints[field];
    if (next === undefined) continue;
    if (
      typeof next !== 'string' ||
      next.trim().length === 0 ||
      (original[field] !== null && next !== original[field])
    ) {
      refuse('vault_grant_narrow_invalid', `narrow-${field}`, 'validate');
    }
    if (original[field] === null) reduced = true;
  }
  const paths = constraints.allowedInjectionPaths ?? original.allowedInjectionPaths;
  if (
    paths.length === 0 ||
    new Set(paths).size !== paths.length ||
    paths.some((path) => !original.allowedInjectionPaths.includes(path))
  ) {
    refuse('vault_grant_narrow_invalid', 'narrow-paths', 'validate');
  }
  if (paths.length < new Set(original.allowedInjectionPaths).size) reduced = true;
  if (constraints.expiresAt !== undefined) {
    const expiry = Date.parse(constraints.expiresAt);
    if (
      !Number.isFinite(expiry) ||
      expiry <= currentTime ||
      new Date(expiry).toISOString() !== constraints.expiresAt ||
      (original.expiresAt !== null && expiry > Date.parse(original.expiresAt))
    ) {
      refuse('vault_grant_narrow_invalid', 'narrow-expiry', 'validate');
    }
    if (original.expiresAt === null || expiry < Date.parse(original.expiresAt)) reduced = true;
  }
  if (!reduced) {
    refuse('vault_grant_narrow_invalid', 'narrow-must-reduce', 'validate');
  }
  const refRow = ctx.tx.get<{
    reference_scope: string;
    reference_owner_id: string;
    reference_generation: number;
  }>(
    'SELECT reference_scope, reference_owner_id, reference_generation FROM vault_grants WHERE grant_id = ?',
    original.grantId
  );
  if (!refRow) refuse('vault_grant_not_found', 'narrow-source-row');
  const inserted = ctx.tx.run(
    `INSERT INTO vault_grants (
      schema_version,
      grant_id,
      issuance,
      vault_reference_id,
      reference_scope,
      reference_owner_id,
      reference_generation,
      subject_summary,
      target_agent_id,
      target_launch_id,
      target_capability_id,
      allowed_injection_paths,
      lifetime,
      policy_decision_id,
      approval_id,
      status,
      created_at,
      expires_at
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    replacementGrantId,
    original.vaultReferenceId,
    refRow.reference_scope,
    refRow.reference_owner_id,
    refRow.reference_generation,
    original.subjectSummary,
    constraints.targetAgentId ?? original.targetAgentId,
    constraints.targetLaunchId ?? original.targetLaunchId,
    constraints.targetCapabilityId ?? original.targetCapabilityId,
    JSON.stringify([...paths]),
    original.lifetime,
    original.policyDecisionId,
    original.approvalId,
    timestamp,
    constraints.expiresAt ?? original.expiresAt
  );
  const retired = endGrant(
    ctx.tx,
    original.grantId,
    timestamp,
    JSON.stringify(payload.actor),
    'narrowed'
  );
  if (inserted.changes !== 1 || retired.changes !== 1) {
    refuse('vault_grant_not_active', 'narrow-atomic-swap');
  }
  const origin = originFromContext(ctx, payload);
  if (ctx.scope === 'core') {
    cascadeGrantRevocationInTx(ctx.tx, original.grantId, origin, new Date(timestamp));
  }
  if (payload.audit) {
    // Only the server database keeps Vault administration evidence.
    const { kernelEvidence, ...event } = payload.audit as PreparedAuditEvent;
    appendAuditEvent(ctx.tx, {
      ...event,
      ...(ctx.scope === 'core' && kernelEvidence ? { kernelEvidence } : {}),
      vaultGrantId: replacementGrantId,
    });
  }
  const revokedGrant = readVaultGrantInTx(ctx.tx, payload, original.grantId);
  const grant = readVaultGrantInTx(ctx.tx, payload, replacementGrantId);
  if (!revokedGrant || !grant) refuse('vault_grant_not_found', 'narrow-readback');
  return { revokedGrant, grant, origin };
}

/** Sealed Vault storage operations registered in the storage worker (`storage-operations/vault.ts`). */
const HomesSchema = z.strictObject({ forMove: z.boolean().optional() });
const FindMaterial = VaultOwnerTargetSchema.extend({ referenceId: z.string().min(1).optional() });
const MoveMaterial = VaultOwnerTargetSchema.extend({
  entries: z.array(
    z.strictObject({
      referenceId: z.string().min(1),
      version: z.number().int().positive(),
      locator: z.string().nullable(),
      result: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('moved'), sealed: StoredMaterialSchema }),
        z.strictObject({ kind: z.literal('withdrawn'), pair: SubscriptionPairSchema }),
        z.strictObject({ kind: z.literal('damaged') }),
      ]),
    })
  ),
});
export type VaultMove = z.infer<typeof MoveMaterial>['entries'][number];
export interface VaultStoredItem {
  reference: VaultReferenceRecord;
  locator: string | null;
  materialVersion: number | null;
  pair: StoredMaterial['providerSubscriptionAccount'];
  sealed?: SealedValue;
}

function setSubscription(
  tx: StorageWriteTx,
  referenceId: string,
  pair: NonNullable<VaultStoredItem['pair']>
) {
  const result = tx.run(
    `UPDATE vault_references SET subscription_provider_id=?, subscription_account_slot_id=?
          WHERE reference_id=? AND (subscription_provider_id IS NULL OR
            (subscription_provider_id=? AND subscription_account_slot_id=?))`,
    pair.subscriptionProviderId,
    pair.accountSlotId,
    referenceId,
    pair.subscriptionProviderId,
    pair.accountSlotId
  );
  if (result.changes !== 1) refuse('invalid_request', 'subscription-account-mismatch', 'validate');
}

function putMaterial(
  tx: StorageWriteTx,
  referenceId: string,
  version: number,
  sealed: StoredMaterial,
  now: string
) {
  if (sealed.providerSubscriptionAccount)
    setSubscription(tx, referenceId, sealed.providerSubscriptionAccount);
  writeVaultValue(tx, referenceId, version, sealed, now);
}

/** Inventory omits the ciphertext. An individual read returns it in the same snapshot as its identity. */
function storedItems(
  ctx: Pick<StorageReadContext, 'tx' | 'scope'>,
  input: z.infer<typeof FindMaterial>
): VaultStoredItem[] {
  const pair =
    ctx.scope === 'core' ? ', subscription_provider_id, subscription_account_slot_id' : '';
  const one = input.referenceId !== undefined;
  const rows = ctx.tx.all<
    VaultReferenceRow & {
      material_version: number | null;
      subscription_provider_id?: string | null;
      subscription_account_slot_id?: string | null;
      format_version: number;
      nonce: Uint8Array;
      ciphertext: Uint8Array;
    }
  >(
    `SELECT r.*, m.material_version ${pair} ${one ? ', m.format_version, m.nonce, m.ciphertext' : ''}
    FROM vault_references r LEFT JOIN vault_material m USING(reference_id)
    ${one ? 'WHERE r.reference_id=?' : ''}`,
    ...(one ? [input.referenceId] : [])
  );
  return rows.map((row) => ({
    reference: mapVaultReferenceRow(stampOwner(row, input)),
    locator: row.backend_locator,
    materialVersion: row.material_version,
    pair:
      row.subscription_provider_id == null
        ? undefined
        : SubscriptionPairSchema.parse({
            subscriptionProviderId: row.subscription_provider_id,
            accountSlotId: row.subscription_account_slot_id,
          }),
    ...(one && row.material_version !== null
      ? {
          sealed: SealedValueSchema.parse({
            formatVersion: row.format_version,
            nonce: row.nonce,
            ciphertext: row.ciphertext,
          }),
        }
      : {}),
  }));
}

/** The same version confirms a retry only when it holds the submitted encrypted value. */
function committedReference(
  item: VaultStoredItem | undefined,
  version: number,
  sealed: StoredMaterial
) {
  if (
    item?.reference.status !== 'active' ||
    item.reference.currentVersion !== version ||
    item.materialVersion !== version ||
    !item.sealed ||
    !Buffer.from(item.sealed.nonce).equals(sealed.nonce) ||
    !Buffer.from(item.sealed.ciphertext).equals(sealed.ciphertext) ||
    !isDeepStrictEqual(item.pair, sealed.providerSubscriptionAccount)
  )
    return null;
  return item.reference;
}

function keyCheck(tx: StorageReadTx) {
  return (
    tx.get<SealedValue>(
      'SELECT format_version AS formatVersion, nonce, ciphertext FROM vault_key_check WHERE id=1'
    ) ?? null
  );
}

const migrationActor: ActorRef = { kind: 'system', id: 'core', responsibleUserId: null };

function moveOwner(ctx: StorageWriteContext, input: z.infer<typeof MoveMaterial>) {
  const unboundLogins: string[] = [];
  const moved: string[] = [];
  const now = new Date().toISOString();
  for (const { referenceId, version, locator, result } of input.entries) {
    const current = ctx.tx.get<{
      status: string;
      current_version: number;
      backend_locator: string | null;
      secret_kind: string;
    }>(
      `SELECT status,current_version,backend_locator,secret_kind FROM vault_references WHERE reference_id=?
       AND NOT EXISTS(SELECT 1 FROM vault_material WHERE reference_id=?)`,
      referenceId,
      referenceId
    );
    if (!current || current.current_version !== version || current.backend_locator !== locator)
      continue;
    if (result.kind === 'withdrawn') {
      if (current.status !== 'revoked' || current.secret_kind !== 'provider-subscription-oauth')
        continue;
      setSubscription(ctx.tx, referenceId, result.pair);
    } else {
      if (current.status !== 'active') continue;
      if (result.kind === 'damaged') {
        ctx.tx.run(
          "UPDATE vault_references SET status='unbound', updated_at=? WHERE reference_id=?",
          now,
          referenceId
        );
        const actor = JSON.stringify(migrationActor);
        if (ctx.scope === 'user') unboundLogins.push(referenceId);
        for (const grant of listVaultGrantsInTx(ctx.tx, input, {
          vaultReferenceId: referenceId,
          onlyTarget: true,
        })) {
          if (grant.status === 'active') endGrant(ctx.tx, grant.grantId, now, actor, 'unbound');
        }
        continue;
      }
      putMaterial(ctx.tx, referenceId, version, result.sealed, now);
    }
    ctx.tx.run(
      'UPDATE vault_references SET backend_locator=NULL WHERE reference_id=?',
      referenceId
    );
    moved.push(referenceId);
  }
  return { owner: ownerDbKey(input), moved, unboundLogins };
}

export const vaultStorageOperations = defineOwnerStorageOperations('Vault', {
  keyRead: {
    kind: 'read',
    op: 'vault.key.read',
    families: ['core'],
    validateInput: (value: unknown) => EmptyInputSchema.parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => SealedValueSchema.nullable().parse(value),
    handler: (ctx: StorageReadContext) => keyCheck(ctx.tx),
  },
  keyCreate: {
    kind: 'write',
    op: 'vault.key.create',
    families: ['core'],
    validateInput: (value: unknown) => SealedValueSchema.parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => SealedValueSchema.parse(value),
    answer: { requested: () => 'core', key: () => 'core' },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: SealedValue) => {
      ctx.tx.run(
        `INSERT INTO vault_key_check(id,format_version,nonce,ciphertext,created_at)
          VALUES(1,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        input.formatVersion,
        input.nonce,
        input.ciphertext,
        new Date().toISOString()
      );
      return keyCheck(ctx.tx)!;
    },
  },
  materialRead: {
    kind: 'read',
    op: 'vault.material.read',
    families: ['core', 'workspace', 'user'],
    validateInput: (value: unknown) => FindMaterial.parse(value),
    bindSubject: (input: z.infer<typeof FindMaterial>) => ownerDbKey(input),
    authorize: (ctx: StorageReadContext, input: z.infer<typeof FindMaterial>) => {
      assertTargetMatchesOwner(ctx, input);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultStoredItem[],
    handler: storedItems,
  },
  materialMove: {
    kind: 'write',
    op: 'vault.material.move',
    families: ['core', 'workspace', 'user'],
    whileArchived: true,
    validateInput: (value: unknown) => MoveMaterial.parse(value),
    bindSubject: (input: z.infer<typeof MoveMaterial>) => ownerDbKey(input),
    authorize: (ctx: StorageReadContext, input: z.infer<typeof MoveMaterial>) => {
      assertTargetMatchesOwner(ctx, input);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as ReturnType<typeof moveOwner>,
    answer: {
      requested: (_ctx: StorageReadContext, input: z.infer<typeof MoveMaterial>) =>
        ownerDbKey(input),
      key: (result: ReturnType<typeof moveOwner>) => result.owner,
    },
    receipt: { mode: 'none' },
    handler: moveOwner,
  },
  homesList: {
    kind: 'read',
    op: 'vault.homes.list',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof HomesSchema> => HomesSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultHomesInventory,
    handler: (ctx: StorageReadContext, input: z.infer<typeof HomesSchema>): VaultHomesInventory => {
      const workspaces = ctx.tx.all<{
        workspaceId: string;
        generation: number;
        lifecycleState: string;
      }>(
        `SELECT workspace_id AS workspaceId, active_db_generation AS generation, lifecycle_state AS lifecycleState
         FROM workspace_registry
         WHERE status = 'active' AND lifecycle_state IN ('active', 'archiving', 'archived')
           AND active_db_generation IS NOT NULL
         ORDER BY workspace_id ASC`
      );
      // Opening a User database for the first time creates it. Boot records the existing ones.
      const users = input.forMove
        ? ctx.tx.all<{ id: string }>(
            'SELECT id FROM users WHERE EXISTS (SELECT 1 FROM server_settings WHERE key = ? || users.id) ORDER BY id',
            userDatabaseRecordPrefix
          )
        : ctx.tx.all<{ id: string }>("SELECT id FROM users WHERE status = 'active' ORDER BY id");
      return {
        workspaces,
        userIds: users.map((row) => row.id),
      };
    },
  },

  referenceGet: {
    kind: 'read',
    op: 'vault.reference.get',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceGetInputSchema> =>
      ReferenceGetInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceGetInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceGetInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultReferenceRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceGetInputSchema>) =>
      readVaultReferenceInTx(ctx.tx, payload, payload.referenceId),
  },

  referenceList: {
    kind: 'read',
    op: 'vault.reference.list',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceListInputSchema> =>
      ReferenceListInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceListInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceListInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultReferenceRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceListInputSchema>) =>
      listVaultReferencesInTx(ctx.tx, payload, {
        status: payload.status,
        onlyLogin: payload.onlyLogin,
      }),
  },

  referenceCreate: {
    kind: 'write',
    op: 'vault.reference.create',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceCreateInputSchema> => {
      const parsed = ReferenceCreateInputSchema.parse(payload);
      try {
        assertVaultReferenceScope({
          referenceId: parsed.referenceId,
          ownerScope: parsed.ownerScope,
          workspaceId: parsed.workspaceId ?? null,
          userId: parsed.userId ?? null,
          ...(parsed.login ? { login: parsed.login } : {}),
        });
      } catch (cause) {
        refuse('invalid_request', 'reference-scope', 'validate', cause);
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof ReferenceCreateInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceCreateInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as CreateVaultReferenceResult,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceCreateInputSchema>) =>
        payload.referenceId,
      key: (result: CreateVaultReferenceResult) => result.reference.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceCreateInputSchema>
    ): CreateVaultReferenceResult => {
      const prior = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (prior) {
        if (
          prior.ownerScope !== payload.ownerScope ||
          prior.workspaceId !== (payload.workspaceId ?? null) ||
          prior.userId !== (payload.userId ?? null)
        ) {
          refuse('vault_reference_conflict', 'reference-owner-conflict');
        }
        return { inserted: false, reference: prior };
      }
      const timestamp = payload.now ?? new Date().toISOString();
      const inserted = ctx.tx.run(
        `INSERT OR IGNORE INTO vault_references (
          reference_id,
          display_name,
          secret_kind,
          status,
          current_version,
          login_provider,
          login_account_id,
          login_quarantined,
          created_by_json,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?)`,
        payload.referenceId,
        payload.displayName,
        payload.secretKind,
        payload.login?.provider ?? null,
        payload.login?.accountId ?? null,
        payload.login ? Number(payload.login.quarantined) : null,
        JSON.stringify(payload.actor),
        timestamp,
        timestamp
      );
      putMaterial(ctx.tx, payload.referenceId, 1, payload.sealed, timestamp);
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return { inserted: inserted.changes === 1, reference: stored };
    },
  },

  referenceAdvance: {
    kind: 'write',
    op: 'vault.reference.advance',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceAdvanceInputSchema> =>
      ReferenceAdvanceInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceAdvanceInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceAdvanceInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceAdvanceInputSchema>) =>
        payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceAdvanceInputSchema>
    ): VaultReferenceRecord => {
      const reference = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!reference) refuse('vault_reference_not_found', 'reference-exists');
      if (reference.login) refuse('vault_reference_conflict', 'login-advance-unavailable');
      const writer = vaultCredentialWriterOf(reference);
      if (
        writer.generation !== payload.expectedWriterGeneration ||
        (writer.mode !== 'core' && writer.state !== 'fenced')
      ) {
        refuse('credential_family_busy', 'writer-generation-check');
      }
      if (reference.status !== 'active') {
        refuse('vault_reference_inactive', 'reference-active');
      }
      if (payload.currentVersion === reference.currentVersion) {
        if (writer.state === 'fenced') refuse('credential_family_busy', 'writer-fenced');
        const [item] = storedItems(ctx, payload);
        if (!committedReference(item, payload.currentVersion, payload.sealed))
          refuse('vault_reference_conflict', 'different-value');
        return reference;
      }
      if (payload.currentVersion !== reference.currentVersion + 1) {
        refuse('vault_reference_conflict', 'version-step');
      }
      const timestamp = payload.now ?? new Date().toISOString();
      const updated = ctx.tx.run(
        `UPDATE vault_references
         SET backend_locator = NULL, current_version = ?, updated_at = ?
         WHERE reference_id = ? AND status = 'active' AND current_version = ?`,
        payload.currentVersion,
        timestamp,
        payload.referenceId,
        reference.currentVersion
      );
      if (updated.changes !== 1) {
        refuse('vault_reference_conflict', 'concurrent-version-change');
      }
      if (writer.state === 'fenced') {
        writeCredentialWriterInTx(
          ctx.tx,
          reference.referenceId,
          {
            generation: nextWriterGeneration(writer),
            mode: 'core',
            holder: null,
            state: 'active',
          },
          timestamp
        );
      }
      putMaterial(ctx.tx, payload.referenceId, payload.currentVersion, payload.sealed, timestamp);
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return stored;
    },
  },

  referenceRevoke: {
    kind: 'write',
    op: 'vault.reference.revoke',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceRevokeInputSchema> =>
      ReferenceRevokeInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceRevokeInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceRevokeInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly reference: VaultReferenceRecord;
        readonly revokedGrantIds: readonly string[];
        readonly origin: VaultSupplyOrigin;
        readonly stopRequestedLaunchIds: readonly string[];
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceRevokeInputSchema>) =>
        payload.referenceId,
      key: (result: { readonly reference: VaultReferenceRecord }) => result.reference.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof ReferenceRevokeInputSchema>) => {
      const reference = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!reference) refuse('vault_reference_not_found', 'reference-exists');
      if (payload.providerSubscriptionAccount) {
        if (ctx.scope !== 'core' || reference.secretKind !== 'provider-subscription-oauth')
          refuse('invalid_request', 'subscription-account-reference', 'validate');
        setSubscription(ctx.tx, payload.referenceId, payload.providerSubscriptionAccount);
      }
      const timestamp = payload.now ?? new Date().toISOString();
      const writer = vaultCredentialWriterOf(reference);
      if (writer.mode === 'gateway' && writer.state !== 'fenced') {
        writeCredentialWriterInTx(
          ctx.tx,
          reference.referenceId,
          {
            ...writer,
            generation: nextWriterGeneration(writer),
            state: 'fenced',
          },
          timestamp
        );
      }
      const actor = JSON.stringify(payload.actor);
      ctx.tx.run(
        `UPDATE vault_references SET status = 'revoked', updated_at = ?, ended_at = ?,
         ended_by_json = ?, ended_reason = 'withdrawn' WHERE reference_id = ? AND status <> 'revoked'`,
        timestamp,
        timestamp,
        actor,
        payload.referenceId
      );
      deleteVaultValue(ctx.tx, payload.referenceId);
      const targetGrants = listVaultGrantsInTx(ctx.tx, payload, {
        vaultReferenceId: payload.referenceId,
        onlyTarget: true,
      });
      const revokedGrantIds: string[] = [];
      for (const grant of targetGrants) {
        revokedGrantIds.push(grant.grantId);
        if (grant.status === 'active')
          endGrant(ctx.tx, grant.grantId, timestamp, actor, 'item-withdrawn');
      }
      let stopRequestedLaunchIds: readonly string[] = [];
      if (payload.markStopRequestedAt && ctx.scope !== 'user') {
        stopRequestedLaunchIds = markReferenceStopWishesInTx(ctx.tx, {
          referenceId: payload.referenceId,
          requestedAt: payload.markStopRequestedAt,
          excludePlans: payload.excludePlans,
          openLaunchIds: payload.openLaunchIds,
          markUsedAtOrAfter: payload.markUsedAtOrAfter,
        }).launchIds;
      }
      const origin = originFromContext(ctx, payload);
      // When revoking on Core (server scope), cascade plans, run-bound tokens, and receipts in the SAME tx.
      if (ctx.scope === 'core') {
        const nowDate = new Date(timestamp);
        for (const grantId of revokedGrantIds) {
          cascadeGrantRevocationInTx(ctx.tx, grantId, origin, nowDate);
        }
      }
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return { reference: stored, revokedGrantIds, origin, stopRequestedLaunchIds };
    },
  },

  referenceRebind: {
    kind: 'write',
    op: 'vault.reference.rebind',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceRebindInputSchema> =>
      ReferenceRebindInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceRebindInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceRebindInputSchema>) =>
        payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceRebindInputSchema>
    ): VaultReferenceRecord => {
      const owner: VaultOwnerScopeTarget = {
        ownerScope: 'workspace',
        workspaceId: payload.workspaceId,
      };
      const timestamp = payload.now ?? new Date().toISOString();
      const created = ctx.tx.run(
        `INSERT INTO vault_references (reference_id,display_name,secret_kind,status,current_version,
          created_at,updated_at,created_by_json,fields_json,workers_may_hold,people_may_see,
          destinations_json,expires_at)
         SELECT ?,display_name,secret_kind,'active',?,?,?,?,fields_json,workers_may_hold,
          people_may_see,destinations_json,expires_at FROM vault_references
         WHERE reference_id = ? AND status = 'unbound' AND ended_at IS NULL`,
        payload.referenceId,
        payload.currentVersion,
        timestamp,
        timestamp,
        JSON.stringify(payload.actor),
        payload.sourceReferenceId
      );
      if (created.changes !== 1) {
        if (!readVaultReferenceInTx(ctx.tx, owner, payload.sourceReferenceId))
          refuse('vault_reference_not_found', 'reference-exists');
        refuse('vault_reference_conflict', 'reference-not-unbound');
      }
      putMaterial(ctx.tx, payload.referenceId, payload.currentVersion, payload.sealed, timestamp);
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultReferenceInTx(ctx.tx, owner, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return stored;
    },
  },

  referenceWriter: {
    kind: 'write',
    op: 'vault.reference.writer',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceWriterInputSchema> =>
      ReferenceWriterInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceWriterInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceWriterInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceWriterInputSchema>) =>
        payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceWriterInputSchema>
    ): VaultReferenceRecord => {
      const reference = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (
        !reference ||
        reference.status !== 'active' ||
        reference.login !== undefined ||
        reference.secretKind === 'provider-subscription-oauth' ||
        reference.currentVersion !== payload.expectedVersion
      ) {
        refuse('credential_family_busy', 'writer-precondition');
      }
      const writer = vaultCredentialWriterOf(reference);
      if (writer.generation !== payload.expectedGeneration) {
        refuse('credential_family_busy', 'writer-generation');
      }
      const timestamp = payload.now ?? new Date().toISOString();
      if (payload.action === 'delegate') {
        if (writer.mode !== 'core') refuse('credential_family_busy', 'writer-already-delegated');
        if (ctx.scope === 'core' && readVaultReceiptInTx(ctx.tx, payload.receiptId)) {
          refuse('credential_family_busy', 'receipt-already-exists');
        }
        writeCredentialWriterInTx(
          ctx.tx,
          reference.referenceId,
          {
            generation: nextWriterGeneration(writer),
            mode: 'gateway',
            holder: payload.receiptId,
            state: 'pending',
            ...(payload.placement ? { placement: payload.placement } : {}),
          },
          timestamp
        );
      } else {
        if (
          writer.mode !== 'gateway' ||
          writer.state !== 'pending' ||
          writer.holder !== payload.receiptId ||
          payload.neverSentReceiptId !== payload.receiptId ||
          (ctx.scope === 'core' && readVaultReceiptInTx(ctx.tx, payload.receiptId))
        ) {
          refuse('credential_family_busy', 'writer-release-precondition');
        }
        writeCredentialWriterInTx(
          ctx.tx,
          reference.referenceId,
          {
            generation: nextWriterGeneration(writer),
            mode: 'core',
            holder: null,
            state: 'active',
          },
          timestamp
        );
      }
      const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return stored;
    },
  },

  referenceLoginState: {
    kind: 'write',
    op: 'vault.reference.login-state',
    families: ['user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceLoginStateInputSchema> =>
      ReferenceLoginStateInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceLoginStateInputSchema>) =>
      `user:${payload.userId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof ReferenceLoginStateInputSchema>
      ) => payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceLoginStateInputSchema>
    ): VaultReferenceRecord => {
      const owner: VaultOwnerScopeTarget = { ownerScope: 'user', userId: payload.userId };
      const reference = readVaultReferenceInTx(ctx.tx, owner, payload.referenceId);
      if (!reference?.login || reference.status !== 'active') {
        refuse('vault_reference_inactive', 'login-reference-active');
      }
      if (reference.login.quarantined !== payload.quarantined) {
        ctx.tx.run(
          'UPDATE vault_references SET login_quarantined = ?, updated_at = ? WHERE reference_id = ?',
          Number(payload.quarantined),
          payload.now ?? new Date().toISOString(),
          payload.referenceId
        );
      }
      const stored = readVaultReferenceInTx(ctx.tx, owner, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return stored;
    },
  },

  referenceLoginObserve: {
    kind: 'write',
    op: 'vault.reference.login-observe',
    families: ['user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceLoginObserveInputSchema> =>
      ReferenceLoginObserveInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceLoginObserveInputSchema>) =>
      `user:${payload.userId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof ReferenceLoginObserveInputSchema>
      ) => payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceLoginObserveInputSchema>
    ): VaultReferenceRecord => {
      const owner: VaultOwnerScopeTarget = { ownerScope: 'user', userId: payload.userId };
      const reference = readVaultReferenceInTx(ctx.tx, owner, payload.referenceId);
      if (
        !reference?.login ||
        reference.status !== 'active' ||
        reference.login.quarantined ||
        reference.login.accountId !== payload.accountId ||
        reference.currentVersion !== payload.materialGeneration
      ) {
        refuse('vault_reference_conflict', 'login-observe-precondition');
      }
      const previous = reference.login.observations;
      if (previous && payload.observations.observedAt <= previous.observedAt) {
        if (isDeepStrictEqual(payload.observations, previous)) return reference;
        refuse('vault_reference_conflict', 'login-observe-order');
      }
      if (previous?.state === 'exhausted' && payload.observations.state === 'unknown') {
        return reference;
      }
      const updated = ctx.tx.run(
        `UPDATE vault_references SET login_observations_json = ?, updated_at = ?
         WHERE reference_id = ? AND current_version = ? AND login_account_id = ?
           AND login_quarantined = 0 AND status = 'active'`,
        JSON.stringify(writeRetainedV1(payload.observations)),
        payload.now,
        payload.referenceId,
        payload.materialGeneration,
        payload.accountId
      );
      if (updated.changes !== 1) {
        refuse('vault_reference_conflict', 'login-observe-cas');
      }
      const stored = readVaultReferenceInTx(ctx.tx, owner, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return stored;
    },
  },

  grantGet: {
    kind: 'read',
    op: 'vault.grant.get',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantGetInputSchema> =>
      GrantGetInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof GrantGetInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof GrantGetInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultGrantRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof GrantGetInputSchema>) =>
      readVaultGrantInTx(ctx.tx, payload, payload.grantId),
  },

  grantList: {
    kind: 'read',
    op: 'vault.grant.list',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantListInputSchema> =>
      GrantListInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof GrantListInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof GrantListInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultGrantRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof GrantListInputSchema>) =>
      listVaultGrantsInTx(ctx.tx, payload, {
        vaultReferenceId: payload.vaultReferenceId,
        status: payload.status,
        onlyTarget: payload.onlyTarget,
      }),
  },

  grantCreate: {
    kind: 'write',
    op: 'vault.grant.create',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantCreateInputSchema> => {
      const parsed = GrantCreateInputSchema.parse(payload);
      if (!isEntityId('grant', parsed.grantId)) {
        refuse('invalid_request', 'grant-id-format', 'validate');
      }
      try {
        assertVaultGrantScope({
          grantId: parsed.grantId,
          vaultReferenceId: parsed.vaultReferenceId,
          ownerScope: parsed.ownerScope,
          workspaceId: parsed.workspaceId ?? null,
          userId: parsed.userId ?? null,
          allowedInjectionPaths: parsed.allowedInjectionPaths,
          lifetime: parsed.lifetime,
        });
        assertAllowedInjectionPaths(parsed.allowedInjectionPaths);
      } catch (cause) {
        refuse('invalid_request', 'grant-scope', 'validate', cause);
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof GrantCreateInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof GrantCreateInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultGrantRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof GrantCreateInputSchema>) =>
        payload.grantId,
      key: (result: VaultGrantRecord) => result.grantId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof GrantCreateInputSchema>
    ): VaultGrantRecord => insertGrantRecordInTx(ctx, payload, payload.grantId),
  },

  grantCreateCommand: {
    kind: 'write',
    op: 'vault.grant.create-command',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantCreateCommandInputSchema> => {
      const parsed = GrantCreateCommandInputSchema.parse(payload);
      const caller = parseStorageCaller(parsed.caller);
      assertActorIsCaller(parsed.actor, caller);
      if (!isUuidV7EntityId('grant', parsed.grantId)) {
        refuse('invalid_request', 'grant-id-format', 'validate');
      }
      try {
        assertVaultGrantScope({
          grantId: parsed.grantId,
          vaultReferenceId: parsed.vaultReferenceId,
          ownerScope: parsed.ownerScope,
          workspaceId: parsed.workspaceId ?? null,
          userId: parsed.userId ?? null,
          allowedInjectionPaths: parsed.allowedInjectionPaths,
          lifetime: parsed.lifetime,
        });
        assertAllowedInjectionPaths(parsed.allowedInjectionPaths);
      } catch (cause) {
        refuse('invalid_request', 'grant-scope', 'validate', cause);
      }
      return { ...parsed, caller };
    },
    bindSubject: (payload: z.infer<typeof GrantCreateCommandInputSchema>) => ownerDbKey(payload),
    authorize: authorizeGrantCommand,
    validateOutput: (value: unknown) => value as VaultGrantRecord,
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof GrantCreateCommandInputSchema>
      ) => payload.grantId,
      key: (result: VaultGrantRecord) => result.grantId,
      project: (
        tx: StorageReadTx,
        payload: z.infer<typeof GrantCreateCommandInputSchema>
      ): VaultGrantRecord => {
        const stored = readVaultGrantInTx(tx, payload, payload.grantId);
        if (!stored) refuse('recovery_required', 'grant-create-command-project');
        return stored;
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'vault.grant.create',
      allocatedIdField: 'grantId',
      keyFromInput: (payload: z.infer<typeof GrantCreateCommandInputSchema>) => {
        const actorId = commandActorId(payload);
        const ownerKey = ownerDbKey(payload);
        return {
          requestId: payload.requestId,
          scope: {
            commandName: payload.commandName,
            owner: ownerKey,
            actorId,
          },
          semanticInput: {
            commandName: payload.commandName,
            ownerScope: payload.ownerScope,
            workspaceId: payload.workspaceId ?? null,
            userId: payload.userId ?? null,
            vaultReferenceId: payload.vaultReferenceId,
            subjectSummary: payload.subjectSummary ?? null,
            targetAgentId: payload.targetAgentId ?? null,
            targetLaunchId: payload.targetLaunchId ?? null,
            targetCapabilityId: payload.targetCapabilityId ?? null,
            allowedInjectionPaths: [...payload.allowedInjectionPaths],
            lifetime: payload.lifetime,
            policyDecisionId: payload.policyDecisionId ?? null,
            approvalId: payload.approvalId ?? null,
            expiresAt: payload.expiresAt ?? null,
          },
          responseKind: 'vault-grant',
          responseId: payload.grantId,
        };
      },
      authorizeReplay: authorizeGrantCommand,
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: z.infer<typeof GrantCreateCommandInputSchema>,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) => {
        if (expiredReceipt && readVaultGrantInTx(tx, payload, expiredReceipt.responseId)) {
          refuse('recovery_required', 'grant-create-command-prior-expired');
        }
        if (readVaultGrantInTx(tx, payload, payload.grantId)) {
          refuse('recovery_required', 'grant-create-command-prior-id');
        }
        if (
          tx.get(
            `SELECT 1 FROM audit_events
             WHERE request_id = ? AND action = ? AND vault_grant_id IS NOT NULL
               AND json_extract(actor_json, '$.kind') = ? AND json_extract(actor_json, '$.id') = ?
             LIMIT 1`,
            payload.requestId,
            payload.commandName,
            payload.actor.kind,
            payload.actor.id
          ) !== undefined
        ) {
          refuse('recovery_required', 'grant-create-command-prior-audit');
        }
        if (
          payload.approvalId &&
          tx.get('SELECT 1 FROM vault_grants WHERE approval_id = ? LIMIT 1', payload.approvalId) !==
            undefined
        ) {
          refuse('recovery_required', 'grant-create-command-prior-approval');
        }
        if (
          payload.policyDecisionId &&
          tx.get(
            'SELECT 1 FROM vault_grants WHERE policy_decision_id = ? LIMIT 1',
            payload.policyDecisionId
          ) !== undefined
        ) {
          refuse('recovery_required', 'grant-create-command-prior-decision');
        }

        return 'never-happened';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof GrantCreateCommandInputSchema>
    ): void => {
      if (payload.expiresAt !== undefined && payload.expiresAt !== null) {
        const expiryMs = Date.parse(payload.expiresAt);
        if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
          refuse('invalid_request', 'grant-expiry-not-future', 'validate');
        }
      }
      insertGrantRecordInTx(ctx, payload, payload.grantId);
    },
  },

  grantRevoke: {
    kind: 'write',
    op: 'vault.grant.revoke',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantRevokeInputSchema> =>
      GrantRevokeInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof GrantRevokeInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof GrantRevokeInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as { readonly grant: VaultGrantRecord; readonly origin: VaultSupplyOrigin },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof GrantRevokeInputSchema>) =>
        payload.grantId,
      key: (result: { readonly grant: VaultGrantRecord }) => result.grant.grantId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof GrantRevokeInputSchema>) => {
      const grant = readVaultGrantInTx(ctx.tx, payload, payload.grantId);
      if (!grant) refuse('vault_grant_not_found', 'grant-exists');
      if (grant.status === 'active') {
        endGrant(
          ctx.tx,
          payload.grantId,
          payload.now ?? new Date().toISOString(),
          JSON.stringify(payload.actor),
          payload.reason ?? 'withdrawn'
        );
      }
      const origin = originFromContext(ctx, payload);
      if (ctx.scope === 'core') {
        const nowDate = payload.now ? new Date(payload.now) : new Date();
        cascadeGrantRevocationInTx(ctx.tx, payload.grantId, origin, nowDate);
      }
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultGrantInTx(ctx.tx, payload, payload.grantId);
      if (!stored) refuse('vault_grant_not_found', 'grant-readback');
      return { grant: stored, origin };
    },
  },

  grantNarrow: {
    kind: 'write',
    op: 'vault.grant.narrow',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantNarrowInputSchema> =>
      GrantNarrowInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof GrantNarrowInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof GrantNarrowInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly revokedGrant: VaultGrantRecord;
        readonly grant: VaultGrantRecord;
        readonly origin: VaultSupplyOrigin;
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof GrantNarrowInputSchema>) =>
        payload.replacementGrantId,
      key: (result: { readonly grant: VaultGrantRecord }) => result.grant.grantId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof GrantNarrowInputSchema>) =>
      narrowGrantRecordInTx(ctx, payload, payload.replacementGrantId),
  },

  grantNarrowCommand: {
    kind: 'write',
    op: 'vault.grant.narrow-command',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantNarrowCommandInputSchema> => {
      const parsed = GrantNarrowCommandInputSchema.parse(payload);
      const caller = parseStorageCaller(parsed.caller);
      assertActorIsCaller(parsed.actor, caller);
      if (!isUuidV7EntityId('grant', parsed.replacementGrantId)) {
        refuse('invalid_request', 'grant-id-format', 'validate');
      }
      return { ...parsed, caller };
    },
    bindSubject: (payload: z.infer<typeof GrantNarrowCommandInputSchema>) => ownerDbKey(payload),
    authorize: authorizeGrantCommand,
    validateOutput: (value: unknown) =>
      value as { readonly revokedGrant: VaultGrantRecord; readonly grant: VaultGrantRecord },
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof GrantNarrowCommandInputSchema>
      ) => payload.replacementGrantId,
      key: (result: { readonly grant: VaultGrantRecord }) => result.grant.grantId,
      project: (
        tx: StorageReadTx,
        payload: z.infer<typeof GrantNarrowCommandInputSchema>
      ): { readonly revokedGrant: VaultGrantRecord; readonly grant: VaultGrantRecord } => {
        const revokedGrant = readVaultGrantInTx(tx, payload, payload.grantId);
        const grant = readVaultGrantInTx(tx, payload, payload.replacementGrantId);
        if (!revokedGrant || !grant) refuse('recovery_required', 'grant-narrow-command-project');
        return { revokedGrant, grant };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'vault.grant.narrow',
      allocatedIdField: 'replacementGrantId',
      keyFromInput: (payload: z.infer<typeof GrantNarrowCommandInputSchema>) => {
        const actorId = commandActorId(payload);
        const ownerKey = ownerDbKey(payload);
        return {
          requestId: payload.requestId,
          scope: {
            commandName: payload.commandName,
            owner: ownerKey,
            actorId,
          },
          semanticInput: {
            commandName: payload.commandName,
            grantId: payload.grantId,
            constraints: payload.constraints,
          },
          responseKind: 'vault-grant',
          responseId: payload.replacementGrantId,
        };
      },
      authorizeReplay: authorizeGrantCommand,
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: z.infer<typeof GrantNarrowCommandInputSchema>,
        expiredReceipt: StoredIdempotencyReceipt | null
      ) => {
        if (expiredReceipt && readVaultGrantInTx(tx, payload, expiredReceipt.responseId)) {
          refuse('recovery_required', 'grant-narrow-command-prior-expired');
        }
        if (readVaultGrantInTx(tx, payload, payload.replacementGrantId)) {
          refuse('recovery_required', 'grant-narrow-command-prior-id');
        }
        if (
          tx.get(
            `SELECT 1 FROM audit_events
             WHERE request_id = ? AND action = ? AND vault_grant_id IS NOT NULL
               AND json_extract(actor_json, '$.kind') = ? AND json_extract(actor_json, '$.id') = ?
             LIMIT 1`,
            payload.requestId,
            payload.commandName,
            payload.actor.kind,
            payload.actor.id
          ) !== undefined
        ) {
          refuse('recovery_required', 'grant-narrow-command-prior-audit');
        }

        return 'never-happened';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof GrantNarrowCommandInputSchema>
    ): void => {
      narrowGrantRecordInTx(ctx, payload, payload.replacementGrantId);
    },
  },

  planSupplyRead: {
    kind: 'read',
    op: 'vault.plan.supply-read',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof PlanGetInputSchema> =>
      PlanGetInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as {
        readonly plan: VaultInjectionPlanRecord;
        readonly grantScope: 'server' | 'workspace' | 'user';
        readonly grantOwnerId: string;
        readonly grantGeneration: number;
        readonly materialVersion: number;
      } | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof PlanGetInputSchema>) => {
      const row = ctx.tx.get<
        VaultInjectionPlanRow & {
          readonly grant_scope: 'server' | 'workspace' | 'user';
          readonly grant_owner_id: string;
          readonly grant_generation: number;
          readonly material_version: number;
        }
      >(
        `SELECT ${PLAN_COLUMNS}, grant_scope, grant_owner_id, grant_generation, material_version
         FROM vault_injection_plans WHERE plan_id = ?`,
        payload.planId
      );
      if (!row) return null;
      return {
        plan: mapVaultInjectionPlanRow(row),
        grantScope: row.grant_scope,
        grantOwnerId: row.grant_owner_id,
        grantGeneration: row.grant_generation,
        materialVersion: row.material_version,
      };
    },
  },

  planGet: {
    kind: 'read',
    op: 'vault.plan.get',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof PlanGetInputSchema> =>
      PlanGetInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionPlanRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof PlanGetInputSchema>) =>
      readVaultPlanInTx(ctx.tx, payload.planId),
  },

  planList: {
    kind: 'read',
    op: 'vault.plan.list',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof PlanListInputSchema> =>
      PlanListInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionPlanRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof PlanListInputSchema>) => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (payload.grantId) {
        where.push('grant_id = ?');
        params.push(payload.grantId);
      }
      if (payload.capabilityId) {
        where.push('capability_id = ?');
        params.push(payload.capabilityId);
      }
      if (payload.packageSnapshotId) {
        where.push('package_snapshot_id = ?');
        params.push(payload.packageSnapshotId);
      }
      if (payload.status) {
        where.push('status = ?');
        params.push(payload.status);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = ctx.tx.all<VaultInjectionPlanRow>(
        `SELECT ${PLAN_COLUMNS} FROM vault_injection_plans ${clause} ORDER BY created_at ASC, plan_id ASC`,
        ...params
      );
      return rows.map(mapVaultInjectionPlanRow);
    },
  },

  planCreate: {
    kind: 'write',
    op: 'vault.plan.create',
    families: ['core'],
    readsOwnerOf: (payload: z.infer<typeof PlanCreateInputSchema>) =>
      ownerOfVaultOrigin(payload.grantOrigin),
    validateInput: (payload: unknown): z.infer<typeof PlanCreateInputSchema> => {
      const parsed = PlanCreateInputSchema.parse(payload);
      try {
        assertVaultInjectionPlanTargets({
          planId: parsed.planId,
          grantId: parsed.grantId,
          packageSnapshotId: parsed.packageSnapshotId ?? null,
          capabilityId: parsed.capabilityId ?? null,
          injectionVisibility: parsed.injectionVisibility,
          targetPath: parsed.targetPath ?? null,
          targetEnvVarName: parsed.targetEnvVarName ?? null,
          expirationBehavior: parsed.expirationBehavior,
          revocationBehavior: parsed.revocationBehavior,
          redactionRule: parsed.redactionRule,
          backendCapabilityRequirement: parsed.backendCapabilityRequirement,
        });
      } catch (cause) {
        refuse('invalid_request', 'plan-targets', 'validate', cause);
      }
      if (parsed.identityMaterial) {
        refuse('vault_feature_disabled', 'run-bound-token-disabled', 'validate');
      }
      return parsed;
    },
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionPlanRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof PlanCreateInputSchema>) =>
        payload.planId,
      key: (result: VaultInjectionPlanRecord) => result.planId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof PlanCreateInputSchema>
    ): VaultInjectionPlanRecord => {
      const previousRow = ctx.tx.get<
        VaultInjectionPlanRow & {
          readonly grant_scope: 'server' | 'workspace' | 'user';
          readonly grant_owner_id: string;
          readonly grant_generation: number;
          readonly material_version: number;
        }
      >(
        `SELECT ${PLAN_COLUMNS}, grant_scope, grant_owner_id, grant_generation, material_version
         FROM vault_injection_plans WHERE plan_id = ?`,
        payload.planId
      );
      const previous = previousRow ? mapVaultInjectionPlanRow(previousRow) : null;
      if (!previousRow) {
        const origin: VaultSupplyOrigin = payload.grantOrigin ?? {
          scope: 'server',
          id: 'server',
          generation: 1,
        };
        const { materialVersion } = assertLiveSupplyInTx(ctx.tx, ctx.ownerTx, {
          grantId: payload.grantId,
          origin,
          expectedMaterialVersion: payload.materialVersion,
        });
        const timestamp = payload.now ?? new Date().toISOString();
        ctx.tx.run(
          `INSERT OR IGNORE INTO vault_injection_plans (
            plan_id,
            grant_id,
            grant_scope,
            grant_owner_id,
            grant_generation,
            material_version,
            package_snapshot_id,
            capability_id,
            injection_visibility,
            target_path,
            target_env_var_name,
            expiration_behavior,
            revocation_behavior,
            redaction_rule,
            backend_capability_requirement,
            status,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
          payload.planId,
          payload.grantId,
          origin.scope,
          origin.id,
          origin.generation,
          materialVersion,
          payload.packageSnapshotId ?? null,
          payload.capabilityId ?? null,
          payload.injectionVisibility,
          payload.targetPath ?? null,
          payload.targetEnvVarName ?? null,
          payload.expirationBehavior,
          payload.revocationBehavior,
          payload.redactionRule,
          payload.backendCapabilityRequirement,
          timestamp
        );
      }
      const storedRow =
        previousRow ??
        ctx.tx.get<
          VaultInjectionPlanRow & {
            readonly grant_scope: 'server' | 'workspace' | 'user';
            readonly grant_owner_id: string;
            readonly grant_generation: number;
            readonly material_version: number;
          }
        >(
          `SELECT ${PLAN_COLUMNS}, grant_scope, grant_owner_id, grant_generation, material_version
           FROM vault_injection_plans WHERE plan_id = ?`,
          payload.planId
        );
      const stored = previous ?? (storedRow ? mapVaultInjectionPlanRow(storedRow) : null);
      if (!stored || !storedRow) refuse('vault_plan_not_found', 'plan-readback');
      if (
        stored.grantId !== payload.grantId ||
        stored.packageSnapshotId !== (payload.packageSnapshotId ?? null) ||
        stored.capabilityId !== (payload.capabilityId ?? null) ||
        stored.injectionVisibility !== payload.injectionVisibility ||
        stored.targetPath !== (payload.targetPath ?? null) ||
        stored.targetEnvVarName !== (payload.targetEnvVarName ?? null) ||
        stored.expirationBehavior !== payload.expirationBehavior ||
        stored.revocationBehavior !== payload.revocationBehavior ||
        stored.redactionRule !== payload.redactionRule ||
        stored.backendCapabilityRequirement !== payload.backendCapabilityRequirement ||
        (payload.materialVersion !== undefined &&
          storedRow.material_version !== payload.materialVersion) ||
        (payload.grantOrigin !== undefined &&
          (storedRow.grant_scope !== payload.grantOrigin.scope ||
            storedRow.grant_owner_id !== payload.grantOrigin.id ||
            storedRow.grant_generation !== payload.grantOrigin.generation))
      ) {
        refuse('vault_plan_conflict', 'plan-identity-conflict');
      }
      return stored;
    },
  },

  receiptGet: {
    kind: 'read',
    op: 'vault.receipt.get',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof ReceiptGetInputSchema> =>
      ReceiptGetInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionReceiptRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ReceiptGetInputSchema>) =>
      readVaultReceiptInTx(ctx.tx, payload.receiptId),
  },

  receiptList: {
    kind: 'read',
    op: 'vault.receipt.list',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof ReceiptListInputSchema> =>
      ReceiptListInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionReceiptRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ReceiptListInputSchema>) => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (payload.planId) {
        where.push('plan_id = ?');
        params.push(payload.planId);
      }
      if (payload.grantId) {
        where.push('grant_id = ?');
        params.push(payload.grantId);
      }
      if (payload.launchId) {
        where.push('launch_id = ?');
        params.push(payload.launchId);
      }
      if (payload.revocationStatus) {
        where.push('revocation_status = ?');
        params.push(payload.revocationStatus);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = ctx.tx.all<VaultInjectionReceiptRow>(
        `SELECT ${RECEIPT_COLUMNS} FROM vault_injection_receipts ${clause} ORDER BY injected_at ASC, receipt_id ASC`,
        ...params
      );
      return rows.map(mapVaultInjectionReceiptRow);
    },
  },

  /**
   * Plans and receipts in one read. A withdrawal updates both in one write, so two reads can pair
   * the plan from before it with the receipt from after it.
   */
  exportList: {
    kind: 'read',
    op: 'vault.injection.export-list',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof EmptyInputSchema> =>
      EmptyInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as {
        readonly plans: VaultInjectionPlanRecord[];
        readonly receipts: VaultInjectionReceiptRecord[];
      },
    handler: (
      ctx: StorageReadContext
    ): {
      readonly plans: VaultInjectionPlanRecord[];
      readonly receipts: VaultInjectionReceiptRecord[];
    } => ({
      plans: ctx.tx
        .all<VaultInjectionPlanRow>(
          `SELECT ${PLAN_COLUMNS} FROM vault_injection_plans ORDER BY created_at ASC, plan_id ASC`
        )
        .map(mapVaultInjectionPlanRow),
      receipts: ctx.tx
        .all<VaultInjectionReceiptRow>(
          `SELECT ${RECEIPT_COLUMNS} FROM vault_injection_receipts ORDER BY injected_at ASC, receipt_id ASC`
        )
        .map(mapVaultInjectionReceiptRow),
    }),
  },

  receiptCreate: {
    kind: 'write',
    op: 'vault.receipt.create',
    families: ['core'],
    readsOwnerOf: (payload: z.infer<typeof ReceiptCreateInputSchema>) =>
      ownerOfVaultOrigin(payload.grantOrigin),
    validateInput: (payload: unknown): z.infer<typeof ReceiptCreateInputSchema> =>
      ReceiptCreateInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultInjectionReceiptRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReceiptCreateInputSchema>) =>
        payload.receiptId,
      key: (result: VaultInjectionReceiptRecord) => result.receiptId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReceiptCreateInputSchema>
    ): VaultInjectionReceiptRecord => insertVaultReceiptInTx(ctx.tx, ctx.ownerTx, payload),
  },

  useGet: {
    kind: 'read',
    op: 'vault.use.get',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof UseGetInputSchema> =>
      UseGetInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseGetInputSchema>) => payload.dbKey,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultUseRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof UseGetInputSchema>) =>
      readVaultUseInTx(ctx.tx, payload.useId),
  },

  useList: {
    kind: 'read',
    op: 'vault.use.list',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof UseListInputSchema> =>
      UseListInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseListInputSchema>) => payload.dbKey,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultUseRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof UseListInputSchema>) => {
      const where: string[] = [];
      const params: unknown[] = [];
      if (payload.vaultReferenceId) {
        where.push('vault_reference_id = ?');
        params.push(payload.vaultReferenceId);
      }
      if (payload.grantId) {
        where.push('grant_id = ?');
        params.push(payload.grantId);
      }
      if (payload.planId) {
        where.push('plan_id = ?');
        params.push(payload.planId);
      }
      if (payload.receiptId) {
        where.push('receipt_id = ?');
        params.push(payload.receiptId);
      }
      if (payload.launchId) {
        where.push('launch_id = ?');
        params.push(payload.launchId);
      }
      if (payload.outcome) {
        where.push('outcome = ?');
        params.push(payload.outcome);
      }
      if (payload.openStopWishOnly) {
        where.push('stop_requested_at IS NOT NULL');
      }
      const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = ctx.tx.all<VaultUseRow>(
        `SELECT ${USE_COLUMNS} FROM vault_use_records ${clause} ORDER BY used_at ASC, use_id ASC`,
        ...params
      );
      return rows.map(mapVaultUseRow);
    },
  },

  useStopWish: {
    kind: 'write',
    op: 'vault.use.stop-wish',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof UseStopWishInputSchema> =>
      UseStopWishInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseStopWishInputSchema>) =>
      payload.ownerScope === 'workspace' && payload.workspaceId
        ? `workspace:${payload.workspaceId}`
        : 'core',
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UseStopWishInputSchema>) => {
      if (
        (payload.ownerScope === 'server' && ctx.scope !== 'core') ||
        (payload.ownerScope === 'workspace' && ctx.scope !== 'workspace')
      ) {
        refuse('invalid_request', 'use-stop-wish-scope-mismatch', 'validate');
      }
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof UseStopWishInputSchema>) => {
      if (payload.action === 'mark-plan-launch') {
        const result = ctx.tx.run(
          `UPDATE vault_use_records
           SET stop_requested_at = COALESCE(stop_requested_at, ?)
           WHERE plan_id = ? AND launch_id = ? AND outcome = 'succeeded'
             AND holder_end_proof IS NOT 'not-followed'`,
          payload.requestedAt,
          payload.planId,
          payload.launchId
        );
        return { markedCount: result.changes };
      }
      if (payload.action === 'mark-reference') {
        const { markedCount } = markReferenceStopWishesInTx(ctx.tx, {
          referenceId: payload.referenceId,
          requestedAt: payload.requestedAt,
          excludePlans: payload.excludePlans,
          openLaunchIds: payload.openLaunchIds,
          markUsedAtOrAfter: payload.markUsedAtOrAfter,
        });
        return { markedCount };
      }
      const uniqueLaunchIds = [...new Set(payload.launchIds)];
      const updated = ctx.tx.run(
        `UPDATE vault_use_records SET stop_requested_at = NULL
         WHERE stop_requested_at IS NOT NULL
           AND launch_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(uniqueLaunchIds)
      );
      return { clearedCount: updated.changes };
    },
  },

  useCreate: {
    kind: 'write',
    op: 'vault.use.create',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof UseCreateInputSchema> => {
      const parsed = UseCreateInputSchema.parse(payload);
      try {
        assertVaultUseIdentifiers({
          useId: parsed.useId,
          ownerScope: parsed.ownerScope,
          workspaceId: parsed.workspaceId ?? null,
          vaultReferenceId: parsed.vaultReferenceId,
          materialVersion: parsed.materialVersion ?? null,
          resolvingPath: parsed.resolvingPath,
          grantId: parsed.grantId ?? null,
          planId: parsed.planId ?? null,
          receiptId: parsed.receiptId ?? null,
          launchId: parsed.launchId ?? null,
          capabilityCallId: parsed.capabilityCallId ?? null,
          outcome: parsed.outcome,
          failureCode: parsed.failureCode ?? null,
          auditEventId: parsed.auditEventId ?? null,
          usedAt: parsed.usedAt,
        });
        assertVaultUseResolution({
          useId: parsed.useId,
          ownerScope: parsed.ownerScope,
          workspaceId: parsed.workspaceId ?? null,
          vaultReferenceId: parsed.vaultReferenceId,
          materialVersion: parsed.materialVersion ?? null,
          resolvingPath: parsed.resolvingPath,
          grantId: parsed.grantId ?? null,
          planId: parsed.planId ?? null,
          receiptId: parsed.receiptId ?? null,
          launchId: parsed.launchId ?? null,
          capabilityCallId: parsed.capabilityCallId ?? null,
          outcome: parsed.outcome,
          failureCode: parsed.failureCode ?? null,
          auditEventId: parsed.auditEventId ?? null,
          usedAt: parsed.usedAt,
        });
      } catch (cause) {
        refuse('invalid_request', 'use-record-validate', 'validate', cause);
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof UseCreateInputSchema>) =>
      payload.ownerScope === 'workspace' && payload.workspaceId
        ? `workspace:${payload.workspaceId}`
        : 'core',
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UseCreateInputSchema>) => {
      if (
        (payload.ownerScope === 'server' && ctx.scope !== 'core') ||
        (payload.ownerScope === 'workspace' && ctx.scope !== 'workspace')
      ) {
        refuse('invalid_request', 'use-scope-mismatch', 'validate');
      }
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultUseRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof UseCreateInputSchema>) =>
        payload.useId,
      key: (result: VaultUseRecord) => result.useId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UseCreateInputSchema>
    ): VaultUseRecord => {
      const existing = readVaultUseInTx(ctx.tx, payload.useId);
      if (existing) {
        if (
          existing.ownerScope !== payload.ownerScope ||
          existing.workspaceId !== (payload.workspaceId ?? null) ||
          existing.vaultReferenceId !== payload.vaultReferenceId ||
          existing.materialVersion !== (payload.materialVersion ?? null) ||
          existing.resolvingPath !== payload.resolvingPath ||
          existing.grantId !== (payload.grantId ?? null) ||
          existing.planId !== (payload.planId ?? null) ||
          existing.receiptId !== (payload.receiptId ?? null) ||
          existing.launchId !== (payload.launchId ?? null) ||
          existing.capabilityCallId !== (payload.capabilityCallId ?? null) ||
          existing.outcome !== payload.outcome ||
          existing.failureCode !== (payload.failureCode ?? null) ||
          existing.auditEventId !== (payload.auditEventId ?? null) ||
          existing.usedAt !== payload.usedAt
        ) {
          refuse('vault_use_conflict', 'use-identity-conflict');
        }
        return existing;
      }
      const inserted = ctx.tx.run(
        `INSERT INTO vault_use_records (
          use_id,
          owner_scope,
          workspace_id,
          vault_reference_id,
          material_version,
          resolving_path,
          grant_id,
          plan_id,
          receipt_id,
          launch_id,
          capability_call_id,
          outcome,
          failure_code,
          audit_event_id,
          used_at,
          stop_requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        payload.useId,
        payload.ownerScope,
        payload.workspaceId ?? null,
        payload.vaultReferenceId,
        payload.materialVersion ?? null,
        payload.resolvingPath,
        payload.grantId ?? null,
        payload.planId ?? null,
        payload.receiptId ?? null,
        payload.launchId ?? null,
        payload.capabilityCallId ?? null,
        payload.outcome,
        payload.failureCode ?? null,
        payload.auditEventId ?? null,
        payload.usedAt,
        payload.stopRequestedAt ?? null
      );
      if (inserted.changes !== 1) {
        refuse('vault_use_conflict', 'use-insert-conflict');
      }
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultUseInTx(ctx.tx, payload.useId);
      if (!stored) refuse('vault_use_not_found', 'use-readback');
      return stored;
    },
  },

  supplyCascadeGrant: {
    kind: 'write',
    op: 'vault.supply.cascade-grant',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof CascadeGrantInputSchema> =>
      CascadeGrantInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: () => null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof CascadeGrantInputSchema>) => {
      cascadeGrantRevocationInTx(
        ctx.tx,
        payload.grantId,
        payload.origin,
        payload.now ? new Date(payload.now) : new Date()
      );
      return null;
    },
  },

  threadLoginRead: {
    kind: 'read',
    op: 'vault.thread-login.read',
    families: ['workspace'],
    validateInput: (payload: unknown): z.infer<typeof ThreadLoginReadInputSchema> =>
      ThreadLoginReadInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ThreadLoginReadInputSchema>) =>
      `workspace:${payload.workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as { readonly revision: number; readonly login: NativeThreadLogin | null } | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof ThreadLoginReadInputSchema>) => {
      const thread = readThreadRow(
        ctx.tx,
        { kind: 'workspace', workspaceId: payload.workspaceId },
        payload.threadId
      );
      if (!thread) return null;
      return {
        revision: thread.revision,
        login: thread.login === undefined ? null : NativeThreadLoginSchema.parse(thread.login),
      };
    },
  },

  supplySealWorkspace: {
    kind: 'write',
    op: 'vault.supply.seal-workspace',
    families: ['core'],
    validateInput: (payload: unknown): z.infer<typeof SealWorkspaceInputSchema> =>
      SealWorkspaceInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: () => null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof SealWorkspaceInputSchema>) => {
      sealWorkspaceVaultInTx(
        ctx.tx,
        payload.workspaceId,
        payload.now ? new Date(payload.now) : new Date()
      );
      return null;
    },
  },

  bindingMutate: {
    kind: 'write',
    op: 'vault.binding.mutate',
    families: ['core'],
    readsOwnerOf: (
      payload: z.infer<typeof BindingMutateInputSchema>
    ): StorageRecordOwner | null => {
      if (payload.action === 'replace-complete') {
        return ownerOfVaultOrigin(payload.receipt.grantOrigin);
      }
      if (payload.action === 'mcp-receipts-complete') {
        const nonServer = payload.receipts
          .map((receipt) => ownerOfVaultOrigin(receipt.grantOrigin))
          .filter((owner): owner is StorageRecordOwner => owner !== null);
        return nonServer[0] ?? null;
      }
      return null;
    },
    validateInput: (payload: unknown): z.infer<typeof BindingMutateInputSchema> => {
      const parsed = BindingMutateInputSchema.parse(payload);
      if (parsed.action === 'mcp-receipts-complete') {
        const keys = new Set(
          parsed.receipts
            .map((receipt) => ownerOfVaultOrigin(receipt.grantOrigin))
            .filter((owner): owner is StorageRecordOwner => owner !== null)
            .map((owner) =>
              owner.scope === 'workspace'
                ? `workspace:${owner.workspaceId}`
                : owner.scope === 'user'
                  ? `user:${owner.userId}`
                  : owner.scope
            )
        );
        if (keys.size > 1) {
          refuse('invalid_request', 'binding-mutate-mixed-owners', 'validate');
        }
      }
      return parsed;
    },
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: () => null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof BindingMutateInputSchema>) => {
      switch (payload.action) {
        case 'revoke-withdraw-recovery': {
          ctx.tx.run(
            "UPDATE vault_injection_receipts SET revocation_status = 'stale-session' WHERE plan_id = ? AND launch_id = ? AND revocation_status = 'active'",
            payload.planId,
            payload.launchId
          );
          ctx.tx.run(
            "UPDATE vault_injection_plans SET status = 'revoked' WHERE plan_id = ? AND status = 'active'",
            payload.planId
          );
          return null;
        }
        case 'revoke-receipts-complete': {
          for (const receiptId of payload.receiptIds) {
            if (payload.exposureEndedAt !== undefined) {
              ctx.tx.run(
                `UPDATE vault_injection_receipts
                 SET revocation_status = ?, exposure_ended_at = COALESCE(exposure_ended_at, ?)
                 WHERE receipt_id = ? AND revocation_status = 'active'`,
                payload.revocationStatus,
                payload.exposureEndedAt,
                receiptId
              );
            } else {
              ctx.tx.run(
                `UPDATE vault_injection_receipts
                 SET revocation_status = ?
                 WHERE receipt_id = ? AND revocation_status = 'active'`,
                payload.revocationStatus,
                receiptId
              );
            }
          }
          return null;
        }
        case 'revoke-plan-complete': {
          ctx.tx.run(
            "UPDATE vault_injection_plans SET status = 'revoked' WHERE plan_id = ?",
            payload.planId
          );
          return null;
        }
        case 'replace-complete': {
          insertVaultReceiptInTx(ctx.tx, ctx.ownerTx, payload.receipt, true);
          const changed = ctx.tx.run(
            "UPDATE vault_injection_receipts SET revocation_status = 'revoked' WHERE receipt_id = ? AND revocation_status = 'active'",
            payload.previousReceiptId
          );
          if (changed.changes !== 1) {
            refuse('vault_receipt_conflict', 'binding-replace-previous');
          }
          return null;
        }
        case 'mcp-receipts-complete': {
          for (const receipt of payload.receipts) {
            const plan = readVaultPlanInTx(ctx.tx, receipt.planId);
            const revocationStatus =
              plan?.status === 'revoked' && plan.injectionVisibility === 'gateway-only'
                ? 'revoked'
                : receipt.revocationStatus;
            insertVaultReceiptInTx(ctx.tx, ctx.ownerTx, { ...receipt, revocationStatus });
          }
          return null;
        }
      }
    },
  },

  auditLookup: {
    kind: 'read',
    op: 'vault.audit.lookup',
    families: ['core', 'workspace'],
    validateInput: (payload: unknown): z.infer<typeof AuditLookupInputSchema> =>
      AuditLookupInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof AuditLookupInputSchema>) =>
      payload.kind === 'issued-grant-id' ? (payload.dbKey ?? 'core') : 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as boolean | string | null,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof AuditLookupInputSchema>
    ): boolean | string | null => {
      if (payload.kind === 'binding-revocation') {
        const rows = ctx.tx.all<Record<string, unknown>>(
          `SELECT * FROM audit_events
           WHERE workspace_id = ? AND request_id = ?
             AND action = 'vault.binding-revoke' AND outcome = 'succeeded' AND resource = ?`,
          payload.workspaceId,
          payload.requestId,
          payload.resource
        );
        return rows.some((row) => isDeepStrictEqual(auditEventFromRow(row).actor, payload.actor));
      }
      const rows = ctx.tx.all<Record<string, unknown>>(
        `SELECT * FROM audit_events WHERE action = 'vault.grant-issue' AND resource = ?`,
        `approval:${payload.requestId}`
      );
      if (rows.length === 0) return null;
      for (const row of rows) readAuditEventRowV1(row);
      const grantId = rows[0]?.vault_grant_id;
      if (rows.length !== 1 || typeof grantId !== 'string' || grantId.length === 0) {
        refuse('recovery_required', 'issued-grant-audit-lineage');
      }
      return grantId;
    },
  },
});

const vaultOps = vaultStorageOperations.ops;

export async function readVaultItem(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  referenceId: string
) {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  const [item] = await getCoreStorageClient(dataRoot).read(target, vaultOps.materialRead, {
    ownerScope: owner.ownerScope,
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    referenceId,
  });
  return item;
}

// ============================================================================
// Main-thread asynchronous helpers on the one off-Main storage path
// ============================================================================

export async function resolveVaultTarget(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  access: 'read' | 'write'
): Promise<StorageDbTarget<'core' | 'workspace' | 'user'>> {
  if (owner.ownerScope === 'server') {
    return coreTarget(dataRoot);
  }
  if (owner.ownerScope === 'workspace') {
    if (!owner.workspaceId) {
      throw new Error('Workspace Vault operation requires workspaceId.');
    }
    return workspaceTarget(dataRoot, owner.workspaceId, { access });
  }
  if (!owner.userId) {
    throw new Error('User Vault operation requires userId.');
  }
  return userTarget(dataRoot, owner.userId);
}

/**
 * Makes one write, and learns from what is stored whether it was made when its answer is lost. The read
 * waits in the same queue as the write, so what it finds is final. The end stays unknown only when
 * that read fails too.
 *
 * @param readStored Answers as the write would, or with null when it was not made.
 */
async function decidedWrite<T>(
  write: () => Promise<T>,
  readStored: () => Promise<T | null>
): Promise<T> {
  const [written] = await Promise.allSettled([write()]);
  if (written.status === 'fulfilled') return written.value;
  const error: unknown = written.reason;
  if (!(error instanceof ControlStoreWorkerError) || error.commit !== 'unknown') throw error;
  const [stored] = await Promise.allSettled([readStored()]);
  if (stored.status === 'fulfilled' && stored.value !== null) return stored.value;
  const isUnread = stored.status === 'rejected';
  throw new ControlStoreWorkerError(
    isUnread ? 'commit-unknown' : 'unavailable',
    isUnread ? 'unknown' : 'not-committed',
    undefined,
    undefined,
    null,
    { cause: isUnread ? new AggregateError([error, stored.reason]) : error }
  );
}

export async function listVaultHomesOffMain(
  dataRoot: string,
  forMove = false
): Promise<VaultHomesInventory> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.homesList, {
    forMove,
  });
}

export async function getVaultReferenceOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  referenceId: string
): Promise<VaultReferenceRecord | null> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  return getCoreStorageClient(dataRoot).read(target, vaultOps.referenceGet, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    referenceId,
  });
}

export async function listVaultReferencesOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  filter?: { readonly status?: 'active' | 'revoked' | 'unbound'; readonly onlyLogin?: boolean }
): Promise<VaultReferenceRecord[]> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  return getCoreStorageClient(dataRoot).read(target, vaultOps.referenceList, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    ...(filter?.status ? { status: filter.status } : {}),
    ...(filter?.onlyLogin !== undefined ? { onlyLogin: filter.onlyLogin } : {}),
  });
}

/** Finds one Vault reference across Core, active Workspaces, and active Users off Main. */
export async function findVaultReferenceOffMain(
  dataRoot: string,
  referenceId: string,
  hint?: VaultOwnerScopeTarget
): Promise<VaultReferenceRecord | null> {
  if (hint) {
    return getVaultReferenceOffMain(dataRoot, hint, referenceId);
  }
  const serverRef = await getVaultReferenceOffMain(dataRoot, { ownerScope: 'server' }, referenceId);
  if (serverRef) return serverRef;
  const homes = await listVaultHomesOffMain(dataRoot);
  for (const ws of homes.workspaces) {
    try {
      const found = await getVaultReferenceOffMain(
        dataRoot,
        { ownerScope: 'workspace', workspaceId: ws.workspaceId },
        referenceId
      );
      if (found) return found;
    } catch {
      // Unopened or archived Workspace without a readable generation is skipped.
    }
  }
  for (const userId of homes.userIds) {
    try {
      const found = await getVaultReferenceOffMain(
        dataRoot,
        { ownerScope: 'user', userId },
        referenceId
      );
      if (found) return found;
    } catch {
      // User DB may not exist until first User publication.
    }
  }
  return null;
}

export async function createVaultReferenceOffMain(
  dataRoot: string,
  input: CreateVaultReferenceInput & { readonly audit?: PreparedAuditEvent | undefined }
): Promise<CreateVaultReferenceResult> {
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.referenceCreate, {
        actor: changeActor(input),
        referenceId: input.referenceId,
        ownerScope: input.ownerScope,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        displayName: input.displayName,
        secretKind: input.secretKind,
        sealed: input.sealed,
        ...(input.login !== undefined ? { login: input.login } : {}),
        ...(input.now !== undefined
          ? { now: typeof input.now === 'function' ? input.now() : input.now }
          : {}),
        ...(input.audit !== undefined ? { audit: input.audit } : {}),
      }),
    async () => {
      const item = await readVaultItem(dataRoot, input, input.referenceId);
      const reference = committedReference(item, 1, input.sealed);
      return reference && { value: { inserted: true, reference } };
    }
  );
  return value;
}

export async function advanceVaultReferenceOffMain(
  dataRoot: string,
  input: AdvanceActiveVaultReferenceVersionInput & {
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultReferenceRecord> {
  const owner =
    input.owner ?? (await findVaultReferenceOffMain(dataRoot, input.referenceId)) ?? null;
  if (!owner) throw new Error(`Vault reference not found: ${input.referenceId}`);
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const nowStr =
    input.now !== undefined
      ? typeof input.now === 'function'
        ? input.now()
        : input.now
      : undefined;
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.referenceAdvance, {
        ownerScope: owner.ownerScope,
        ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
        ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
        referenceId: input.referenceId,
        currentVersion: input.currentVersion,
        expectedWriterGeneration: input.expectedWriterGeneration,
        sealed: input.sealed,
        ...(nowStr !== undefined ? { now: nowStr } : {}),
        ...(input.audit !== undefined ? { audit: input.audit } : {}),
      }),
    async () => {
      const item = await readVaultItem(dataRoot, owner, input.referenceId);
      const reference = committedReference(item, input.currentVersion, input.sealed);
      return reference && { value: reference };
    }
  );
  return value;
}

/** A withdrawal that is stored, although a later step of it failed in another database. */
export class VaultWithdrawalUnfinishedError extends Error {
  constructor(
    /** What the withdrawal answers when every step succeeds. */
    readonly stored: unknown,
    options: ErrorOptions
  ) {
    super('The withdrawal is stored, and a later step of it failed.', options);
    this.name = 'VaultWithdrawalUnfinishedError';
  }
}

/** Tries every step that follows a stored withdrawal, and says so when one of them failed. */
async function finishWithdrawal<T>(
  stored: T,
  steps: (attempt: (step: () => Promise<unknown>) => Promise<void>) => Promise<void>
): Promise<T> {
  const failures: unknown[] = [];
  const attempt = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  };
  await attempt(() => steps(attempt));
  if (failures.length > 0)
    throw new VaultWithdrawalUnfinishedError(stored, { cause: new AggregateError(failures) });
  return stored;
}

/**
 * The grants through which Workspaces use a credential of a person. A Workspace that cannot be read is
 * left out. Nothing in it can use the credential, because every use checks the credential itself, and
 * whoever withdraws a credential finds out separately whether a Worker there can still have it.
 */
async function workspaceGrantsOf(
  dataRoot: string,
  vaultReferenceId: string,
  availableOnly = false
): Promise<{ readonly grant: VaultGrantRecord; readonly origin: VaultSupplyOrigin }[]> {
  const found: { grant: VaultGrantRecord; origin: VaultSupplyOrigin }[] = [];
  for (const { workspaceId, generation, lifecycleState } of (await listVaultHomesOffMain(dataRoot))
    .workspaces) {
    if (availableOnly && lifecycleState !== 'active') continue;
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const filter = { vaultReferenceId, onlyTarget: true };
    let leave: (() => void) | undefined;
    try {
      if (availableOnly) leave = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
      const grants = await listVaultGrantsOffMain(dataRoot, owner, filter);
      const origin = { scope: 'workspace', id: workspaceId, generation } as const;
      for (const grant of grants) found.push({ grant, origin });
    } catch {
      // The login is already closed in the database of its owner.
    } finally {
      leave?.();
    }
  }
  return found;
}

/** Correct the grant lists that can be reached after the owner has closed a damaged Login. */
export async function endUnboundLoginGrants(dataRoot: string, referenceId: string): Promise<void> {
  for (const { grant, origin } of await workspaceGrantsOf(dataRoot, referenceId, true)) {
    if (grant.status !== 'active') continue;
    try {
      await revokeVaultGrantOffMain(dataRoot, {
        grantId: grant.grantId,
        owner: { ownerScope: 'workspace', workspaceId: origin.id },
        actor: migrationActor,
        reason: 'unbound',
      });
    } catch (error) {
      logRedactedErrorCause('vault_references_need_inspection', error, { referenceId });
    }
  }
}

export async function revokeVaultReferenceOffMain(
  dataRoot: string,
  input: {
    readonly providerSubscriptionAccount?: StoredMaterial['providerSubscriptionAccount'];
    readonly actor?: ActorRef | undefined;
    readonly referenceId: string;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly now?: (() => string) | string | undefined;
    readonly markStopRequestedAt?: string | undefined;
    readonly excludePlans?:
      | readonly { readonly planId: string; readonly grantId: string }[]
      | undefined;
    readonly openLaunchIds?: readonly string[] | undefined;
    readonly markUsedAtOrAfter?: string | undefined;
    readonly onStopWishMarkFailed?: ((error: unknown) => void) | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultReferenceRecord> {
  const owner =
    input.owner ?? (await findVaultReferenceOffMain(dataRoot, input.referenceId)) ?? null;
  if (!owner) throw new Error(`Vault reference not found: ${input.referenceId}`);
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const nowStr =
    input.now !== undefined
      ? typeof input.now === 'function'
        ? input.now()
        : input.now
      : undefined;
  const request = {
    providerSubscriptionAccount: input.providerSubscriptionAccount,
    actor: changeActor(input),
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    referenceId: input.referenceId,
    ...(nowStr !== undefined ? { now: nowStr } : {}),
    ...(input.markStopRequestedAt !== undefined
      ? { markStopRequestedAt: input.markStopRequestedAt }
      : {}),
    ...(input.excludePlans !== undefined ? { excludePlans: [...input.excludePlans] } : {}),
    ...(input.openLaunchIds !== undefined ? { openLaunchIds: [...input.openLaunchIds] } : {}),
    ...(input.markUsedAtOrAfter !== undefined
      ? { markUsedAtOrAfter: input.markUsedAtOrAfter }
      : {}),
  };
  const isDefiniteUncommittedWriteError = (error: unknown): boolean =>
    error instanceof ControlStoreWorkerError &&
    (error.code === 'sql-failed' || error.code === 'constraint') &&
    error.commit === 'not-committed';
  const writeRevoke = async (withAudit: boolean) => {
    const payload = {
      ...request,
      ...(withAudit && input.audit !== undefined ? { audit: input.audit } : {}),
    };
    try {
      return await getCoreStorageClient(dataRoot).write(target, vaultOps.referenceRevoke, payload);
    } catch (firstError) {
      if (request.markStopRequestedAt === undefined || !isDefiniteUncommittedWriteError(firstError))
        throw firstError;
      // The refused attempt committed nothing, so retry the combined write once so a transient
      // storage fault completes on the normal durable path before falling back.
      try {
        return await getCoreStorageClient(dataRoot).write(
          target,
          vaultOps.referenceRevoke,
          payload
        );
      } catch (secondError) {
        if (!isDefiniteUncommittedWriteError(secondError)) throw secondError;
        const {
          markStopRequestedAt: _omitWish,
          excludePlans: _omitExcl,
          openLaunchIds: _omitOpen,
          markUsedAtOrAfter: _omitAfter,
          ...revokeOnly
        } = payload;
        const result = await getCoreStorageClient(dataRoot).write(
          target,
          vaultOps.referenceRevoke,
          revokeOnly
        );
        // A damaged or unwritable vault_use_records table must never block revoking the secret and
        // its grants, and the failed stop-wish persistence must be logged and reported to the caller.
        logRedactedErrorCause('vault.stop_wish_mark_failed', secondError, {
          referenceId: input.referenceId,
        });
        input.onStopWishMarkFailed?.(secondError);
        return result;
      }
    }
  };
  const { value } = await decidedWrite(
    () => writeRevoke(true),
    async () =>
      (await getVaultReferenceOffMain(dataRoot, owner, input.referenceId))?.status === 'revoked'
        ? // It is stored with its record. The same write again only tells what follows from it.
          writeRevoke(false)
        : null
  );
  // The server database holds its grants, plans and receipts together, so that write did everything.
  if (owner.ownerScope === 'server') return value.reference;
  return finishWithdrawal(value.reference, async (attempt) => {
    for (const grantId of value.revokedGrantIds)
      await attempt(() => cascadeGrantRevocationOffMain(dataRoot, grantId, value.origin, nowStr));
    if (owner.ownerScope !== 'user') return;
    for (const { grant, origin } of await workspaceGrantsOf(dataRoot, input.referenceId))
      await attempt(() =>
        grant.status === 'revoked'
          ? cascadeGrantRevocationOffMain(dataRoot, grant.grantId, origin, nowStr)
          : revokeVaultGrantOffMain(dataRoot, {
              grantId: grant.grantId,
              actor: request.actor,
              owner: { ownerScope: 'workspace', workspaceId: origin.id },
              now: nowStr,
            })
      );
  });
}

export async function rebindWorkspaceVaultReferenceOffMain(
  dataRoot: string,
  input: RebindWorkspaceVaultReferenceInput & { readonly audit?: PreparedAuditEvent | undefined }
): Promise<VaultReferenceRecord> {
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.referenceRebind, {
        actor: input.actor,
        sourceReferenceId: input.sourceReferenceId,
        referenceId: input.referenceId,
        workspaceId: input.workspaceId,
        sealed: input.sealed,
        currentVersion: input.currentVersion,
        ...(input.now !== undefined
          ? { now: typeof input.now === 'function' ? input.now() : input.now }
          : {}),
        ...(input.audit !== undefined ? { audit: input.audit } : {}),
      }),
    async () => {
      const owner = { ownerScope: 'workspace', workspaceId: input.workspaceId } as const;
      const item = await readVaultItem(dataRoot, owner, input.referenceId);
      const reference = committedReference(item, input.currentVersion, input.sealed);
      return reference && { value: reference };
    }
  );
  return value;
}

export async function changeVaultCredentialWriterOffMain(
  dataRoot: string,
  input: {
    readonly referenceId: string;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly action: 'delegate' | 'release';
    readonly receiptId: string;
    readonly expectedGeneration: number;
    readonly expectedVersion: number;
    readonly placement?: z.infer<typeof VaultEpochPlacementSchema> | undefined;
    readonly neverSentReceiptId?: string | undefined;
    readonly now?: string | undefined;
  }
): Promise<VaultReferenceRecord> {
  const owner =
    input.owner ?? (await findVaultReferenceOffMain(dataRoot, input.referenceId)) ?? null;
  if (!owner) throw new Error(`Vault reference not found: ${input.referenceId}`);
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.referenceWriter, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    referenceId: input.referenceId,
    action: input.action,
    receiptId: input.receiptId,
    expectedGeneration: input.expectedGeneration,
    expectedVersion: input.expectedVersion,
    ...(input.placement !== undefined ? { placement: input.placement } : {}),
    ...(input.neverSentReceiptId !== undefined
      ? { neverSentReceiptId: input.neverSentReceiptId }
      : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  return value;
}

export async function setVaultLoginStateOffMain(
  dataRoot: string,
  input: {
    readonly userId: string;
    readonly referenceId: string;
    readonly quarantined: boolean;
    readonly now?: string | undefined;
  }
): Promise<VaultReferenceRecord> {
  const target = userTarget(dataRoot, input.userId);
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.referenceLoginState, {
        userId: input.userId,
        referenceId: input.referenceId,
        quarantined: input.quarantined,
        ...(input.now !== undefined ? { now: input.now } : {}),
      }),
    async () => {
      const owner = { ownerScope: 'user', userId: input.userId } as const;
      const reference = await getVaultReferenceOffMain(dataRoot, owner, input.referenceId);
      return reference?.login?.quarantined === input.quarantined ? { value: reference } : null;
    }
  );
  if (!input.quarantined) return value;
  return finishWithdrawal(value, async (attempt) => {
    for (const { grant, origin } of await workspaceGrantsOf(dataRoot, input.referenceId))
      await attempt(() =>
        cascadeGrantRevocationOffMain(dataRoot, grant.grantId, origin, input.now)
      );
  });
}

export async function observeVaultLoginOffMain(
  dataRoot: string,
  input: z.infer<typeof ReferenceLoginObserveInputSchema>
): Promise<VaultReferenceRecord> {
  const target = userTarget(dataRoot, input.userId);
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    vaultOps.referenceLoginObserve,
    input
  );
  return value;
}

export async function getVaultGrantOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  grantId: string
): Promise<VaultGrantRecord | null> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  return getCoreStorageClient(dataRoot).read(target, vaultOps.grantGet, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    grantId,
  });
}

export async function listVaultGrantsOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  filter?: {
    readonly vaultReferenceId?: string;
    readonly status?: 'active' | 'revoked' | 'expired';
    readonly onlyTarget?: boolean;
  }
): Promise<VaultGrantRecord[]> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  return getCoreStorageClient(dataRoot).read(target, vaultOps.grantList, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    ...(filter?.vaultReferenceId ? { vaultReferenceId: filter.vaultReferenceId } : {}),
    ...(filter?.status ? { status: filter.status } : {}),
    ...(filter?.onlyTarget !== undefined ? { onlyTarget: filter.onlyTarget } : {}),
  });
}

/** Finds one Vault grant across Core, active Workspaces, and active Users off Main. */
export async function findVaultGrantOffMain(
  dataRoot: string,
  grantId: string,
  hint?: VaultOwnerScopeTarget
): Promise<VaultGrantRecord | null> {
  if (hint) {
    return getVaultGrantOffMain(dataRoot, hint, grantId);
  }
  const serverGrant = await getVaultGrantOffMain(dataRoot, { ownerScope: 'server' }, grantId);
  if (serverGrant) return serverGrant;
  const homes = await listVaultHomesOffMain(dataRoot);
  for (const ws of homes.workspaces) {
    try {
      const found = await getVaultGrantOffMain(
        dataRoot,
        { ownerScope: 'workspace', workspaceId: ws.workspaceId },
        grantId
      );
      if (found) return found;
    } catch {
      // Skip unreadable workspace home.
    }
  }
  for (const userId of homes.userIds) {
    try {
      const found = await getVaultGrantOffMain(dataRoot, { ownerScope: 'user', userId }, grantId);
      if (found) return found;
    } catch {
      // Skip uninitialized user home.
    }
  }
  return null;
}

export async function createVaultGrantOffMain(
  dataRoot: string,
  input: CreateVaultGrantInput & {
    readonly referenceOrigin?: VaultSupplyOrigin | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultGrantRecord> {
  let referenceOrigin = input.referenceOrigin;
  // Cross-scope lookup (e.g. Workspace grant pointing to a User Login reference): resolve off Main first.
  if (!referenceOrigin) {
    const sameScopeRef = await getVaultReferenceOffMain(dataRoot, input, input.vaultReferenceId);
    if (!sameScopeRef) {
      const crossRef = await findVaultReferenceOffMain(dataRoot, input.vaultReferenceId);
      if (!crossRef) throw new Error(`Vault reference not found: ${input.vaultReferenceId}`);
      if (crossRef.status !== 'active') {
        throw new StorageOperationRefusalError('vault_reference_inactive', {
          owner: 'Vault',
          check: 'cross-scope-reference-active',
          stage: 'execute',
        });
      }
      if (crossRef.ownerScope === 'user' && crossRef.userId) {
        referenceOrigin = { scope: 'user', id: crossRef.userId, generation: 1 };
      } else if (crossRef.ownerScope === 'server') {
        referenceOrigin = { scope: 'server', id: 'server', generation: 1 };
      } else if (crossRef.ownerScope === 'workspace' && crossRef.workspaceId) {
        const refTarget = await workspaceTarget(dataRoot, crossRef.workspaceId, { access: 'read' });
        referenceOrigin = {
          scope: 'workspace',
          id: crossRef.workspaceId,
          generation: refTarget.generation ?? 1,
        };
      }
    }
  }
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.grantCreate, {
        grantId: input.grantId,
        vaultReferenceId: input.vaultReferenceId,
        ownerScope: input.ownerScope,
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(referenceOrigin !== undefined ? { referenceOrigin } : {}),
        ...(input.subjectSummary !== undefined ? { subjectSummary: input.subjectSummary } : {}),
        ...(input.targetAgentId !== undefined ? { targetAgentId: input.targetAgentId } : {}),
        ...(input.targetLaunchId !== undefined ? { targetLaunchId: input.targetLaunchId } : {}),
        ...(input.targetCapabilityId !== undefined
          ? { targetCapabilityId: input.targetCapabilityId }
          : {}),
        allowedInjectionPaths: [...input.allowedInjectionPaths],
        lifetime: input.lifetime,
        ...(input.policyDecisionId !== undefined
          ? { policyDecisionId: input.policyDecisionId }
          : {}),
        ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.now !== undefined
          ? { now: typeof input.now === 'function' ? input.now() : input.now }
          : {}),
        ...(input.audit !== undefined ? { audit: input.audit } : {}),
      }),
    async () => {
      const grant = await getVaultGrantOffMain(dataRoot, input, input.grantId);
      return grant && { value: grant };
    }
  );
  return value;
}

export async function revokeVaultGrantOffMain(
  dataRoot: string,
  input: {
    readonly actor?: ActorRef | undefined;
    readonly grantId: string;
    readonly reason?: 'unbound';
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly now?: (() => string) | string | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultGrantRecord> {
  const owner = input.owner ?? (await findVaultGrantOffMain(dataRoot, input.grantId)) ?? null;
  if (!owner) throw new Error(`Vault grant not found: ${input.grantId}`);
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const nowStr =
    input.now !== undefined
      ? typeof input.now === 'function'
        ? input.now()
        : input.now
      : undefined;
  const request = {
    actor: changeActor(input),
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    grantId: input.grantId,
    reason: input.reason,
    ...(nowStr !== undefined ? { now: nowStr } : {}),
  };
  const { value } = await decidedWrite(
    () =>
      getCoreStorageClient(dataRoot).write(target, vaultOps.grantRevoke, {
        ...request,
        ...(input.audit !== undefined ? { audit: input.audit } : {}),
      }),
    async () =>
      (await getVaultGrantOffMain(dataRoot, owner, input.grantId))?.status === 'revoked'
        ? // It is stored with its record. The same write again only tells what follows from it.
          getCoreStorageClient(dataRoot).write(target, vaultOps.grantRevoke, request)
        : null
  );
  if (owner.ownerScope === 'server') return value.grant;
  return finishWithdrawal(value.grant, (attempt) =>
    attempt(() => cascadeGrantRevocationOffMain(dataRoot, input.grantId, value.origin, nowStr))
  );
}

/** The database that a grant of a Workspace or a person lives in. */
const originOfGrant = (
  { workspaceId, userId }: VaultGrantRecord,
  target: StorageDbTarget
): VaultSupplyOrigin =>
  workspaceId
    ? { scope: 'workspace', id: workspaceId, generation: target.generation ?? 1 }
    : { scope: 'user', id: userId!, generation: 1 };

export async function narrowVaultGrantOffMain(
  dataRoot: string,
  input: {
    readonly actor?: ActorRef;
    readonly grantId: string;
    readonly replacementGrantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly now?: (() => string) | string | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<{ revokedGrant: VaultGrantRecord; grant: VaultGrantRecord }> {
  const sourceGrant = input.owner
    ? await getVaultGrantOffMain(dataRoot, input.owner, input.grantId)
    : await findVaultGrantOffMain(dataRoot, input.grantId);
  if (!sourceGrant) throw new VaultGrantNarrowingError(409);
  let referenceVerifiedActive = false;
  const sameScopeRef = await getVaultReferenceOffMain(
    dataRoot,
    sourceGrant,
    sourceGrant.vaultReferenceId
  );
  if (sameScopeRef) {
    referenceVerifiedActive = sameScopeRef.status === 'active';
  } else {
    const crossRef = await findVaultReferenceOffMain(dataRoot, sourceGrant.vaultReferenceId);
    referenceVerifiedActive = crossRef?.status === 'active';
  }
  const target = await resolveVaultTarget(dataRoot, sourceGrant, 'write');
  const nowStr =
    input.now !== undefined
      ? typeof input.now === 'function'
        ? input.now()
        : input.now
      : undefined;
  try {
    const request = {
      actor: changeActor(input),
      ownerScope: sourceGrant.ownerScope,
      ...(sourceGrant.workspaceId !== undefined ? { workspaceId: sourceGrant.workspaceId } : {}),
      ...(sourceGrant.userId !== undefined ? { userId: sourceGrant.userId } : {}),
      grantId: input.grantId,
      replacementGrantId: input.replacementGrantId,
      constraints: {
        ...(input.constraints.targetAgentId !== undefined
          ? { targetAgentId: input.constraints.targetAgentId }
          : {}),
        ...(input.constraints.targetLaunchId !== undefined
          ? { targetLaunchId: input.constraints.targetLaunchId }
          : {}),
        ...(input.constraints.targetCapabilityId !== undefined
          ? { targetCapabilityId: input.constraints.targetCapabilityId }
          : {}),
        ...(input.constraints.allowedInjectionPaths !== undefined
          ? { allowedInjectionPaths: [...input.constraints.allowedInjectionPaths] }
          : {}),
        ...(input.constraints.expiresAt !== undefined
          ? { expiresAt: input.constraints.expiresAt }
          : {}),
      },
      referenceVerifiedActive,
      ...(nowStr !== undefined ? { now: nowStr } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
    };
    const { value } = await decidedWrite(
      () => getCoreStorageClient(dataRoot).write(target, vaultOps.grantNarrow, request),
      async () => {
        const [revokedGrant, grant] = await Promise.all([
          getVaultGrantOffMain(dataRoot, sourceGrant, input.grantId),
          getVaultGrantOffMain(dataRoot, sourceGrant, input.replacementGrantId),
        ]);
        return revokedGrant && grant
          ? { value: { revokedGrant, grant, origin: originOfGrant(sourceGrant, target) } }
          : null;
      }
    );
    const narrowed = { revokedGrant: value.revokedGrant, grant: value.grant };
    if (sourceGrant.ownerScope === 'server') return narrowed;
    return await finishWithdrawal(narrowed, (attempt) =>
      attempt(() => cascadeGrantRevocationOffMain(dataRoot, input.grantId, value.origin, nowStr))
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'vault_grant_narrow_invalid') {
        throw new VaultGrantNarrowingError(400, { cause: error });
      }
      if (error.code === 'vault_grant_not_active') {
        throw new VaultGrantNarrowingError(409, { cause: error });
      }
    }
    throw error;
  }
}

export type VaultGrantCreateCommandParams = Omit<CreateVaultGrantInput, 'grantId'> & {
  readonly grantId?: string | undefined;
  readonly caller: StorageCaller;
  readonly actor: z.infer<typeof ActorRefSchema>;
  readonly commandName: string;
  readonly requestId: string;
  readonly referenceOrigin?: VaultSupplyOrigin | undefined;
  readonly audit?: PreparedAuditEvent | undefined;
};

function buildGrantCreateCommandPayload(input: VaultGrantCreateCommandParams) {
  return {
    grantId: input.grantId ?? allocateEntityId('grant'),
    caller: input.caller,
    actor: input.actor,
    commandName: input.commandName,
    requestId: input.requestId,
    vaultReferenceId: input.vaultReferenceId,
    ownerScope: input.ownerScope,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    ...(input.referenceOrigin !== undefined ? { referenceOrigin: input.referenceOrigin } : {}),
    ...(input.subjectSummary !== undefined ? { subjectSummary: input.subjectSummary } : {}),
    ...(input.targetAgentId !== undefined ? { targetAgentId: input.targetAgentId } : {}),
    ...(input.targetLaunchId !== undefined ? { targetLaunchId: input.targetLaunchId } : {}),
    ...(input.targetCapabilityId !== undefined
      ? { targetCapabilityId: input.targetCapabilityId }
      : {}),
    allowedInjectionPaths: [...input.allowedInjectionPaths],
    lifetime: input.lifetime,
    ...(input.policyDecisionId !== undefined ? { policyDecisionId: input.policyDecisionId } : {}),
    ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.now !== undefined
      ? { now: typeof input.now === 'function' ? input.now() : input.now }
      : {}),
    ...(input.audit !== undefined ? { audit: input.audit } : {}),
  };
}

/** Checks for a live replay (or conflict / prior effect) of one grant-creation command without mutating. */
export async function findVaultGrantCommandReplayOffMain(
  dataRoot: string,
  input: VaultGrantCreateCommandParams
): Promise<VaultGrantRecord | null> {
  const target = await resolveVaultTarget(dataRoot, input, 'read');
  const reply = await getCoreStorageClient(dataRoot).findReplay(
    target,
    vaultOps.grantCreateCommand,
    buildGrantCreateCommandPayload(input)
  );
  return reply ? reply.value : null;
}

export async function createVaultGrantCommandOffMain(
  dataRoot: string,
  input: VaultGrantCreateCommandParams
): Promise<VaultGrantRecord> {
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const payload = buildGrantCreateCommandPayload(input);
  const { value } = await decidedWrite(
    () => getCoreStorageClient(dataRoot).write(target, vaultOps.grantCreateCommand, payload),
    () => getCoreStorageClient(dataRoot).findReplay(target, vaultOps.grantCreateCommand, payload)
  );
  return value;
}

export async function narrowVaultGrantCommandOffMain(
  dataRoot: string,
  input: {
    readonly replacementGrantId?: string | undefined;
    readonly caller: StorageCaller;
    readonly actor: z.infer<typeof ActorRefSchema>;
    readonly commandName: string;
    readonly requestId: string;
    readonly grantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly now?: (() => string) | string | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<{ revokedGrant: VaultGrantRecord; grant: VaultGrantRecord }> {
  const sourceGrant = input.owner
    ? await getVaultGrantOffMain(dataRoot, input.owner, input.grantId)
    : await findVaultGrantOffMain(dataRoot, input.grantId);
  if (!sourceGrant) throw new VaultGrantNarrowingError(409);
  let referenceVerifiedActive = false;
  const sameScopeRef = await getVaultReferenceOffMain(
    dataRoot,
    sourceGrant,
    sourceGrant.vaultReferenceId
  );
  if (sameScopeRef) {
    referenceVerifiedActive = sameScopeRef.status === 'active';
  } else {
    const crossRef = await findVaultReferenceOffMain(dataRoot, sourceGrant.vaultReferenceId);
    referenceVerifiedActive = crossRef?.status === 'active';
  }
  const target = await resolveVaultTarget(dataRoot, sourceGrant, 'write');
  const nowStr =
    input.now !== undefined
      ? typeof input.now === 'function'
        ? input.now()
        : input.now
      : undefined;
  try {
    const request = {
      replacementGrantId: input.replacementGrantId ?? allocateEntityId('grant'),
      caller: input.caller,
      actor: input.actor,
      commandName: input.commandName,
      requestId: input.requestId,
      ownerScope: sourceGrant.ownerScope,
      ...(sourceGrant.workspaceId !== undefined ? { workspaceId: sourceGrant.workspaceId } : {}),
      ...(sourceGrant.userId !== undefined ? { userId: sourceGrant.userId } : {}),
      grantId: input.grantId,
      constraints: {
        ...(input.constraints.targetAgentId !== undefined
          ? { targetAgentId: input.constraints.targetAgentId }
          : {}),
        ...(input.constraints.targetLaunchId !== undefined
          ? { targetLaunchId: input.constraints.targetLaunchId }
          : {}),
        ...(input.constraints.targetCapabilityId !== undefined
          ? { targetCapabilityId: input.constraints.targetCapabilityId }
          : {}),
        ...(input.constraints.allowedInjectionPaths !== undefined
          ? { allowedInjectionPaths: [...input.constraints.allowedInjectionPaths] }
          : {}),
        ...(input.constraints.expiresAt !== undefined
          ? { expiresAt: input.constraints.expiresAt }
          : {}),
      },
      referenceVerifiedActive,
      ...(nowStr !== undefined ? { now: nowStr } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
    };
    const { value, replayed } = await decidedWrite<{
      readonly value: { revokedGrant: VaultGrantRecord; grant: VaultGrantRecord };
      readonly replayed: boolean;
    }>(
      () => getCoreStorageClient(dataRoot).write(target, vaultOps.grantNarrowCommand, request),
      async () => {
        const made = await getCoreStorageClient(dataRoot).findReplay(
          target,
          vaultOps.grantNarrowCommand,
          request
        );
        // It is this command itself, so what follows from it is still to be done.
        return made && { value: made.value, replayed: false };
      }
    );
    if (!replayed && sourceGrant.ownerScope !== 'server') {
      await cascadeGrantRevocationOffMain(
        dataRoot,
        input.grantId,
        originOfGrant(sourceGrant, target),
        nowStr
      );
    }
    return value;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'vault_grant_narrow_invalid') {
        throw new VaultGrantNarrowingError(400, { cause: error });
      }
      if (error.code === 'vault_grant_not_active') {
        throw new VaultGrantNarrowingError(409, { cause: error });
      }
    }
    throw error;
  }
}

export async function getVaultInjectionPlanOffMain(
  dataRoot: string,
  planId: string
): Promise<VaultInjectionPlanRecord | null> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.planGet, { planId });
}

export async function listVaultInjectionPlansOffMain(
  dataRoot: string,
  filter?: {
    readonly grantId?: string;
    readonly capabilityId?: string;
    readonly packageSnapshotId?: string;
    readonly status?: 'active' | 'revoked' | 'expired';
  }
): Promise<VaultInjectionPlanRecord[]> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.planList, filter ?? {});
}

export async function createVaultInjectionPlanOffMain(
  dataRoot: string,
  input: CreateVaultInjectionPlanInput & {
    readonly grantOwner?: VaultOwnerScopeTarget | undefined;
  }
): Promise<VaultInjectionPlanRecord> {
  let grantOrigin: VaultSupplyOrigin | undefined;
  let materialVersion: number | undefined;
  const existing = await getVaultInjectionPlanOffMain(dataRoot, input.planId);
  if (!existing) {
    const grant = input.grantOwner
      ? await getVaultGrantOffMain(dataRoot, input.grantOwner, input.grantId)
      : await findVaultGrantOffMain(dataRoot, input.grantId);
    if (!grant) throw new Error(`Vault grant not found: ${input.grantId}`);
    if (grant.issuance !== 'target') {
      throw new Error('Vault grant is portable-import history and cannot authorize effects.');
    }
    if (grant.ownerScope !== 'server') {
      const ref =
        (await getVaultReferenceOffMain(dataRoot, grant, grant.vaultReferenceId)) ??
        (await findVaultReferenceOffMain(dataRoot, grant.vaultReferenceId));
      if (
        grant.status !== 'active' ||
        !ref ||
        ref.status !== 'active' ||
        ref.login?.quarantined ||
        !Number.isSafeInteger(ref.currentVersion) ||
        ref.currentVersion < 1 ||
        (grant.expiresAt !== null && !(Date.parse(grant.expiresAt) > Date.now()))
      ) {
        throw new StorageOperationRefusalError('vault_grant_not_active', {
          owner: 'Vault',
          check: 'non-server-plan-supply-active',
          stage: 'execute',
        });
      }
      if (grant.ownerScope === 'workspace' && grant.workspaceId) {
        const wsTarget = await workspaceTarget(dataRoot, grant.workspaceId, { access: 'write' });
        grantOrigin = {
          scope: 'workspace',
          id: grant.workspaceId,
          generation: wsTarget.generation ?? 1,
        };
      } else if (grant.ownerScope === 'user' && grant.userId) {
        grantOrigin = { scope: 'user', id: grant.userId, generation: 1 };
      }
      materialVersion = ref.currentVersion;
    }
  }
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    vaultOps.planCreate,
    {
      planId: input.planId,
      grantId: input.grantId,
      ...(grantOrigin !== undefined ? { grantOrigin } : {}),
      ...(materialVersion !== undefined ? { materialVersion } : {}),
      ...(input.packageSnapshotId !== undefined
        ? { packageSnapshotId: input.packageSnapshotId }
        : {}),
      ...(input.capabilityId !== undefined ? { capabilityId: input.capabilityId } : {}),
      injectionVisibility: input.injectionVisibility,
      ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
      ...(input.targetEnvVarName !== undefined ? { targetEnvVarName: input.targetEnvVarName } : {}),
      expirationBehavior: input.expirationBehavior,
      revocationBehavior: input.revocationBehavior,
      redactionRule: input.redactionRule,
      backendCapabilityRequirement: input.backendCapabilityRequirement,
      ...(input.identityMaterial !== undefined ? { identityMaterial: input.identityMaterial } : {}),
      ...(input.now !== undefined
        ? { now: typeof input.now === 'function' ? input.now() : input.now }
        : {}),
    }
  );
  return value;
}

/** One plan with the version of the material that it was made for. */
export async function getVaultPlanSupplyOffMain(dataRoot: string, planId: string) {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.planSupplyRead, {
    planId,
  });
}

async function resolvePlanOriginOffMain(
  dataRoot: string,
  planId: string
): Promise<VaultSupplyOrigin | undefined> {
  const planSupply = await getVaultPlanSupplyOffMain(dataRoot, planId);
  if (!planSupply || planSupply.grantScope === 'server') return undefined;
  return {
    scope: planSupply.grantScope,
    id: planSupply.grantOwnerId,
    generation: planSupply.grantGeneration,
  };
}

export async function getVaultInjectionReceiptOffMain(
  dataRoot: string,
  receiptId: string
): Promise<VaultInjectionReceiptRecord | null> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.receiptGet, {
    receiptId,
  });
}

/** The plans and the receipts as one read, so a withdrawal cannot change only one of them. */
export async function listVaultInjectionExportOffMain(dataRoot: string): Promise<{
  readonly plans: VaultInjectionPlanRecord[];
  readonly receipts: VaultInjectionReceiptRecord[];
}> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.exportList, {});
}

export async function listVaultInjectionReceiptsOffMain(
  dataRoot: string,
  filter?: {
    readonly planId?: string;
    readonly grantId?: string;
    readonly launchId?: string;
    readonly revocationStatus?: 'active' | 'revoked' | 'expired' | 'stale-session';
  }
): Promise<VaultInjectionReceiptRecord[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    vaultOps.receiptList,
    filter ?? {}
  );
}

/** One receipt as storage takes it, with the origin of its grant. */
async function receiptInput(
  dataRoot: string,
  input: CreateVaultInjectionReceiptInput & { readonly expectedVersion?: number | undefined }
) {
  const grantOrigin =
    input.revocationStatus === 'active'
      ? await resolvePlanOriginOffMain(dataRoot, input.planId)
      : undefined;
  return {
    receiptId: input.receiptId,
    planId: input.planId,
    grantId: input.grantId,
    ...(grantOrigin !== undefined ? { grantOrigin } : {}),
    ...(input.launchId !== undefined ? { launchId: input.launchId } : {}),
    ...(input.capabilityCallId !== undefined ? { capabilityCallId: input.capabilityCallId } : {}),
    backendSummary: input.backendSummary,
    injectedAt: input.injectedAt,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.exposureClass !== undefined ? { exposureClass: input.exposureClass } : {}),
    revocationStatus: input.revocationStatus,
    ...(input.auditEventId !== undefined ? { auditEventId: input.auditEventId } : {}),
    ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
  };
}

export async function createVaultInjectionReceiptOffMain(
  dataRoot: string,
  input: CreateVaultInjectionReceiptInput & {
    readonly expectedVersion?: number | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultInjectionReceiptRecord> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    vaultOps.receiptCreate,
    {
      ...(await receiptInput(dataRoot, input)),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
    }
  );
  return value;
}

/** Stores the receipt of a newer version of a secret, and ends the one before it in the same write. */
export async function replaceVaultInjectionReceiptOffMain(
  dataRoot: string,
  {
    previousReceiptId,
    receipt,
  }: {
    readonly previousReceiptId: string;
    readonly receipt: CreateVaultInjectionReceiptInput & { readonly expectedVersion: number };
  }
): Promise<void> {
  const input = await receiptInput(dataRoot, receipt);
  await decidedWrite<true>(
    async () => {
      await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.bindingMutate, {
        action: 'replace-complete',
        previousReceiptId,
        receipt: input,
      });
      return true;
    },
    async () => ((await getVaultInjectionReceiptOffMain(dataRoot, receipt.receiptId)) ? true : null)
  );
}

/**
 * Revokes one use of a secret at the start of a Worker: its plan, and the one receipt that counts. The
 * receipt then says that the Worker had the secret, because this alone takes nothing out of a Sandbox.
 */
/** Ends those of these receipts that still count. A receipt that does not exist stays absent. */
export async function endVaultInjectionReceiptsOffMain(
  dataRoot: string,
  receiptIds: readonly string[],
  revocationStatus: 'revoked' | 'stale-session'
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.bindingMutate, {
    action: 'revoke-receipts-complete',
    receiptIds: [...receiptIds],
    revocationStatus,
  });
}

export async function getVaultUseRecordOffMain(
  dataRoot: string,
  owner: { readonly ownerScope: 'server' | 'workspace'; readonly workspaceId?: string | null },
  useId: string
): Promise<VaultUseRecord | null> {
  const target =
    owner.ownerScope === 'workspace' && owner.workspaceId
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read' })
      : coreTarget(dataRoot);
  return getCoreStorageClient(dataRoot).read(target, vaultOps.useGet, {
    dbKey: target.dbKey,
    useId,
  });
}

/** Closes a plan and all of its active receipts for one launch after crash recovery of a binding stop wish. */
export async function recoverRevokedVaultBindingOffMain(
  dataRoot: string,
  binding: { readonly planId: string; readonly launchId: string }
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.bindingMutate, {
    action: 'revoke-withdraw-recovery',
    planId: binding.planId,
    launchId: binding.launchId,
  });
}

/** Marks an open emergency stop wish on the Workspace or Core Vault use rows for one plan and launch. */
export async function markPlanLaunchStopRequestedOffMain(
  dataRoot: string,
  input: {
    readonly ownerScope: 'server' | 'workspace';
    readonly workspaceId?: string | null;
    readonly planId: string;
    readonly launchId: string;
    readonly requestedAt?: string;
  }
): Promise<{ readonly markedCount: number }> {
  const target =
    input.ownerScope === 'workspace' && input.workspaceId
      ? await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' })
      : coreTarget(dataRoot);
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'mark-plan-launch',
    ownerScope: input.ownerScope,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    planId: input.planId,
    launchId: input.launchId,
    requestedAt: input.requestedAt ?? new Date().toISOString(),
  });
  return value as { readonly markedCount: number };
}

/** Marks an open emergency stop wish on value-bearing Vault use rows for a secret in one owner database. */
export async function markReferenceStopRequestedOffMain(
  dataRoot: string,
  owner: { readonly ownerScope: 'server' | 'workspace'; readonly workspaceId?: string | null },
  input: {
    readonly referenceId: string;
    readonly requestedAt?: string;
    readonly excludePlans?: readonly { readonly planId: string; readonly grantId: string }[];
    readonly openLaunchIds?: readonly string[];
    readonly markUsedAtOrAfter?: string;
  }
): Promise<{ readonly markedCount: number }> {
  const target =
    owner.ownerScope === 'workspace' && owner.workspaceId
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'write' })
      : coreTarget(dataRoot);
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'mark-reference',
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    referenceId: input.referenceId,
    requestedAt: input.requestedAt ?? new Date().toISOString(),
    ...(input.excludePlans ? { excludePlans: [...input.excludePlans] } : {}),
    ...(input.openLaunchIds ? { openLaunchIds: [...input.openLaunchIds] } : {}),
    ...(input.markUsedAtOrAfter ? { markUsedAtOrAfter: input.markUsedAtOrAfter } : {}),
  });
  return value as { readonly markedCount: number };
}

/** Clears open stop wishes on proved-stopped launches in one owner database. */
export async function clearStopRequestedUsesOffMain(
  dataRoot: string,
  owner: { readonly ownerScope: 'server' | 'workspace'; readonly workspaceId?: string | null },
  launchIds: readonly string[]
): Promise<{ readonly clearedCount: number }> {
  if (launchIds.length === 0) return { clearedCount: 0 };
  const target =
    owner.ownerScope === 'workspace' && owner.workspaceId
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'write' })
      : coreTarget(dataRoot);
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'clear-launches',
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    launchIds: [...new Set(launchIds)],
  });
  return value as { readonly clearedCount: number };
}

/** Store whose open emergency stop wishes could not be read during a scan. */
export interface UnreadStopWishStore {
  readonly storeKey: string;
  readonly workspaceId: string | null;
  readonly error: unknown;
}

/** Lists every open stop wish across Core and all active/archiving/archived Workspaces. */
export async function listOpenStopRequestedUsesOffMain(dataRoot: string): Promise<{
  readonly uses: readonly VaultUseRecord[];
  readonly unread: readonly UnreadStopWishStore[];
}> {
  const uses: VaultUseRecord[] = [];
  const unread: UnreadStopWishStore[] = [];
  try {
    uses.push(
      ...(await listVaultUseRecordsOffMain(
        dataRoot,
        { ownerScope: 'server' },
        { openStopWishOnly: true }
      ))
    );
  } catch (error) {
    unread.push({ storeKey: 'server', workspaceId: null, error });
  }
  try {
    const homes = await listVaultHomesOffMain(dataRoot);
    for (const { workspaceId, lifecycleState } of homes.workspaces) {
      // Archived Workspaces cannot hold open Sandboxes and stay closed/clean at rest after boot migration.
      if (lifecycleState === 'archived') continue;
      try {
        uses.push(
          ...(await listVaultUseRecordsOffMain(
            dataRoot,
            { ownerScope: 'workspace', workspaceId },
            { openStopWishOnly: true }
          ))
        );
      } catch (error) {
        unread.push({ storeKey: `workspace:${workspaceId}`, workspaceId, error });
      }
    }
  } catch (error) {
    unread.push({ storeKey: 'workspaces', workspaceId: null, error });
  }
  return { uses, unread };
}

/** Returns whether a launch currently has an open emergency stop wish recorded in its Workspace or Core DB. */
export async function hasOpenStopRequestForLaunchOffMain(
  dataRoot: string,
  input: { readonly workspaceId?: string | null; readonly launchId: string }
): Promise<boolean> {
  if (input.workspaceId) {
    const workspaceUses = await listVaultUseRecordsOffMain(
      dataRoot,
      { ownerScope: 'workspace', workspaceId: input.workspaceId },
      { launchId: input.launchId, openStopWishOnly: true }
    );
    if (workspaceUses.length > 0) return true;
  }
  const coreUses = await listVaultUseRecordsOffMain(
    dataRoot,
    { ownerScope: 'server' },
    { launchId: input.launchId, openStopWishOnly: true }
  );
  return coreUses.length > 0;
}

export async function listVaultUseRecordsOffMain(
  dataRoot: string,
  owner: { readonly ownerScope: 'server' | 'workspace'; readonly workspaceId?: string | null },
  filter?: {
    readonly vaultReferenceId?: string;
    readonly grantId?: string;
    readonly planId?: string;
    readonly receiptId?: string;
    readonly launchId?: string;
    readonly outcome?: 'succeeded' | 'failed' | 'denied';
    readonly openStopWishOnly?: boolean;
  }
): Promise<VaultUseRecord[]> {
  const target =
    owner.ownerScope === 'workspace' && owner.workspaceId
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read' })
      : coreTarget(dataRoot);
  return getCoreStorageClient(dataRoot).read(target, vaultOps.useList, {
    ...(filter ?? {}),
    dbKey: target.dbKey,
  });
}

export async function createVaultUseRecordOffMain(
  dataRoot: string,
  input: CreateVaultUseRecordInput & { readonly audit?: PreparedAuditEvent | undefined }
): Promise<VaultUseRecord> {
  const target =
    input.ownerScope === 'workspace' && input.workspaceId
      ? await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' })
      : coreTarget(dataRoot);
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useCreate, {
    useId: input.useId,
    ownerScope: input.ownerScope,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    vaultReferenceId: input.vaultReferenceId,
    ...(input.materialVersion !== undefined ? { materialVersion: input.materialVersion } : {}),
    resolvingPath: input.resolvingPath,
    ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    ...(input.planId !== undefined ? { planId: input.planId } : {}),
    ...(input.receiptId !== undefined ? { receiptId: input.receiptId } : {}),
    ...(input.launchId !== undefined ? { launchId: input.launchId } : {}),
    ...(input.capabilityCallId !== undefined ? { capabilityCallId: input.capabilityCallId } : {}),
    outcome: input.outcome,
    ...(input.failureCode !== undefined ? { failureCode: input.failureCode } : {}),
    ...(input.auditEventId !== undefined ? { auditEventId: input.auditEventId } : {}),
    usedAt: input.usedAt,
    ...(input.stopRequestedAt !== undefined ? { stopRequestedAt: input.stopRequestedAt } : {}),
    ...(input.audit !== undefined ? { audit: input.audit } : {}),
  });
  return value;
}

export async function cascadeGrantRevocationOffMain(
  dataRoot: string,
  grantId: string,
  origin: VaultSupplyOrigin,
  now?: string
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.supplyCascadeGrant, {
    grantId,
    origin,
    ...(now !== undefined ? { now } : {}),
  });
}

export async function sealWorkspaceVaultOffMain(
  dataRoot: string,
  workspaceId: string,
  now?: string
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.supplySealWorkspace, {
    workspaceId,
    ...(now !== undefined ? { now } : {}),
  });
}

export async function readIssuedGrantIdOffMain(
  dataRoot: string,
  requestId: string,
  owner?: { readonly ownerScope: 'server' | 'workspace'; readonly workspaceId?: string | null }
): Promise<string | null> {
  const target =
    owner?.ownerScope === 'workspace' && owner.workspaceId
      ? await workspaceTarget(dataRoot, owner.workspaceId, { access: 'read' })
      : coreTarget(dataRoot);
  const result = await getCoreStorageClient(dataRoot).read(target, vaultOps.auditLookup, {
    kind: 'issued-grant-id',
    dbKey: target.dbKey,
    requestId,
  });
  return typeof result === 'string' ? result : null;
}
