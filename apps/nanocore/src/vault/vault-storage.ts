import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  ActorRefSchema,
  allocateEntityId,
  isEntityId,
  KernelAuditEventSchema,
  UserIdSchema,
  VaultReferenceIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  handsOutSecretValue,
  InjectionVisibilitySchema,
  VaultCredentialExposureClassSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, auditEventFromRow, type PreparedAuditEvent } from '../audit-events.js';
import { revokeOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { readThreadRow } from '../history/history-records.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import {
  readWorkerHolderEndProofsOffMain,
  type WorkerHolderEndProofQuery,
} from '../runtime/execution-turn-storage-ops.js';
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
import {
  isDestinationAllowedByItem,
  isDestinationListStrictlyNarrower,
  isHelperHostAllowedByItem,
  normalizeDestination,
  normalizeExactOrigin,
  normalizeItemDestinations,
} from './destination.js';
import { type NativeThreadLogin, NativeThreadLoginSchema } from './native-thread-login.js';
import {
  encodeHolderEndProof,
  isHolderOpenHere,
  isProgramPlaceEndedByRestart,
  ProgramHolderPlaceSchema,
  parseHolderEndProof,
  type VaultHolderEndProof,
  type VaultHolderPlace,
  VaultHolderPlaceSchema,
  WorkerHolderPlaceSchema,
} from './program-place.js';
import { notifyVaultEnding } from './vault-endings.js';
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
  isKnownVaultFieldType,
  mapVaultGrantRow,
  mapVaultInjectionPlanRow,
  mapVaultInjectionReceiptRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type NarrowVaultGrantConstraints,
  type RebindWorkspaceVaultReferenceInput,
  resolveVaultFieldDeclaration,
  type SealedValue,
  SealedValueSchema,
  SINGLE_CONCEALED_VALUE_FIELDS,
  type StoredMaterial,
  StoredMaterialSchema,
  SubscriptionPairSchema,
  type VaultCredentialWriter,
  VaultCredentialWriterSchema,
  VaultEpochPlacementSchema,
  type VaultFieldDeclaration,
  VaultFieldDeclarationsSchema,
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
  validateAuthoredVaultFieldDeclarations,
  vaultCredentialWriterOf,
  vaultReferenceFieldsOf,
  vaultReferencePeopleMaySee,
  vaultReferenceWorkersMayHold,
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
  fields: VaultFieldDeclarationsSchema.optional(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(z.string().min(1)).nullable().optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  login: HarnessLoginMetadataSchema.optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ReferenceAdvanceInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema.optional(),
  sealed: StoredMaterialSchema,
  referenceId: z.string().min(1),
  currentVersion: z.number().int().positive(),
  expectedWriterGeneration: z.number().int().nonnegative(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(z.string().min(1)).nullable().optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ReferenceEditInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema,
  referenceId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(z.string().min(1)).nullable().optional(),
  expiresAt: z.string().min(1).nullable().optional(),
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
  lifetime: z.enum(['capability-call', 'turn', 'launch', 'workspace', 'server', 'user']),
  policyDecisionId: z.string().nullable().optional(),
  approvalId: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  field: z.string().min(1).nullable().optional(),
  destination: z.string().min(1).nullable().optional(),
  connectionId: z.string().min(1).nullable().optional(),
  shareId: z.string().min(1).nullable().optional(),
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
  referenceUserId: UserIdSchema.optional(),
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
    connectionId: z.string().min(1).optional(),
    holderKind: z.enum(['worker', 'program', 'unknown']).optional(),
    outcome: z.enum(['succeeded', 'failed', 'denied']).optional(),
    openStopWishOnly: z.boolean().optional(),
    openHolderOnly: z.boolean().optional(),
  })
  .strict();

const UseStopWishInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('mark-plan-launch'),
      ownerScope: z.enum(['server', 'workspace', 'user']),
      workspaceId: z.string().min(1).optional(),
      userId: z.string().min(1).optional(),
      planId: z.string().min(1),
      launchId: z.string().min(1),
      requestedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('mark-use-ids'),
      ownerScope: z.enum(['server', 'workspace', 'user']),
      workspaceId: z.string().min(1).optional(),
      userId: z.string().min(1).optional(),
      useIds: z.array(z.string().min(1)).min(1),
      requestedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('mark-reference'),
      ownerScope: z.enum(['server', 'workspace', 'user']),
      workspaceId: z.string().min(1).optional(),
      userId: z.string().min(1).optional(),
      referenceId: z.string().min(1),
      requestedAt: z.string().min(1),
      excludePlans: z.array(ExcludedMediatedPlanSchema).optional(),
      openLaunchIds: z.array(z.string().min(1)).optional(),
      markUsedAtOrAfter: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('clear-use-ids'),
      ownerScope: z.enum(['server', 'workspace', 'user']),
      workspaceId: z.string().min(1).optional(),
      userId: z.string().min(1).optional(),
      useIds: z.array(z.string().min(1)).min(1),
      endedAt: z.string().min(1).optional(),
      proof: z.string().min(1),
    })
    .strict(),
]);

const UseCreateInputSchema = z
  .object({
    useId: z.string().min(1),
    ownerScope: z.enum(['server', 'workspace', 'user']),
    workspaceId: z.string().nullable().optional(),
    userId: z.string().nullable().optional(),
    vaultReferenceId: z.string().min(1),
    materialVersion: z.number().int().positive().nullable().optional(),
    resolvingPath: z.enum(['grant', 'plan', 'admin', 'provider', 'person']),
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
    consumerWorkspaceId: z.string().min(1).nullable().optional(),
    shareId: z.string().min(1).nullable().optional(),
    field: z.string().min(1).nullable().optional(),
    injectionPath: z.string().min(1).nullable().optional(),
    target: z.string().min(1).nullable().optional(),
    connectionId: z.string().min(1).nullable().optional(),
    holderKind: z.enum(['worker', 'program', 'unknown']).nullable().optional(),
    holderId: z.string().min(1).nullable().optional(),
    holderPlace: VaultHolderPlaceSchema.nullable().optional(),
    deliveredAt: z.string().min(1).nullable().optional(),
    deliveryProof: z.record(z.string(), z.unknown()).nullable().optional(),
    valueExpiresAt: z.string().min(1).nullable().optional(),
    holderEndedAt: z.string().min(1).nullable().optional(),
    holderEndProof: z.string().min(1).nullable().optional(),
    audit: PreparedAuditSchema.optional(),
  })
  .strict();

export type VaultClaimRefusalCode =
  | 'vault-locked'
  | 'reference-not-found'
  | 'reference-revoked'
  | 'reference-expired'
  | 'version-expired'
  | 'backend-unavailable'
  | 'owner-disabled'
  | 'workspace-closed'
  | 'restore-confirmation-required'
  | 'field-invalid'
  | 'field-type-unsupported'
  | 'workers-may-not-hold'
  | 'people-may-not-see'
  | 'destination-mismatch'
  | 'destination-unsupported-path'
  | 'grant-not-found'
  | 'grant-inactive'
  | 'grant-destination-missing'
  | 'connection-mismatch'
  | 'share-required'
  | 'share-inactive'
  | 'membership-inactive'
  | 'audience-mismatch'
  | 'launch-stop-requested';

export type VaultClaimStorageResult =
  | {
      readonly ok: true;
      readonly use: VaultUseRecord;
      readonly reference: VaultReferenceRecord;
      readonly sealed: SealedValue;
      readonly pair?: StoredMaterial['providerSubscriptionAccount'];
      readonly resolvedField: VaultFieldDeclaration;
      readonly valueExpiresAt: string | null;
    }
  | {
      readonly ok: false;
      readonly refusalCode: VaultClaimRefusalCode;
      readonly message: string;
      readonly use: VaultUseRecord;
    };

const VaultClaimInputSchema = VaultOwnerTargetSchema.extend({
  consumerWorkspaceId: z.string().min(1).nullable().optional(),
  grantOwnerScope: VaultOwnerScopeSchema.optional(),
  referenceId: z.string().min(1),
  useId: z.string().min(1),
  resolvingPath: z.enum(['grant', 'provider', 'admin', 'person']),
  field: z.string().min(1).nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
  grantId: z.string().min(1).nullable().optional(),
  injectionPath: z.string().min(1).nullable().optional(),
  helperProtocol: z
    .enum(['git', 'docker', 'aws', 'kubernetes', 'google', 'ssh-agent'])
    .nullable()
    .optional(),
  target: z.string().min(1).nullable().optional(),
  destination: z.string().min(1).nullable().optional(),
  helperHost: z.string().min(1).nullable().optional(),
  connectorDigestVerified: z.boolean().optional(),
  connectionId: z.string().min(1).nullable().optional(),
  agentId: z.string().min(1).nullable().optional(),
  launchId: z.string().min(1).nullable().optional(),
  capabilityId: z.string().min(1).nullable().optional(),
  capabilityCallId: z.string().min(1).nullable().optional(),
  responsibleUserId: z.string().min(1).nullable().optional(),
  holderKind: z.enum(['worker', 'program']).nullable().optional(),
  holderId: z.string().min(1).nullable().optional(),
  holderPlace: VaultHolderPlaceSchema.nullable().optional(),
  valueExpiresAt: z.string().min(1).nullable().optional(),
  expectedSubscriptionAccount: SubscriptionPairSchema.optional(),
  checkOnlyFileLeak: z.boolean().optional(),
  vaultLocked: z.boolean().optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const UseMarkDecryptionFailedInputSchema = VaultOwnerTargetSchema.extend({
  useId: z.string().min(1),
  failureCode: z.string().min(1),
}).strict();

const UseMarkDeliveredInputSchema = VaultOwnerTargetSchema.extend({
  useIds: z.array(z.string().min(1)).optional(),
  programSession: z
    .object({
      sessionId: z.string().min(1),
      connectionId: z.string().min(1),
    })
    .strict()
    .optional(),
  deliveredAt: z.string().min(1),
  deliveryProof: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

const UseMarkHolderEndedInputSchema = z.discriminatedUnion('mode', [
  VaultOwnerTargetSchema.extend({
    mode: z.literal('use-ids'),
    useIds: z.array(z.string().min(1)).min(1),
    endedAt: z.string().min(1),
    proof: z.string().min(1),
  }).strict(),
  VaultOwnerTargetSchema.extend({
    mode: z.literal('launches'),
    launchIds: z.array(z.string().min(1)).min(1),
    sandboxIncarnationId: z.string().min(1).optional(),
    endedAt: z.string().min(1),
    proof: z.string().min(1),
  }).strict(),
  VaultOwnerTargetSchema.extend({
    mode: z.literal('later-epoch'),
    hostId: z.string().min(1),
    receiptStoreId: z.string().min(1),
    newPhysicalEpoch: z.string().min(1),
    endedAt: z.string().min(1),
  }).strict(),
  VaultOwnerTargetSchema.extend({
    mode: z.literal('program-place'),
    currentPlace: ProgramHolderPlaceSchema,
    endedAt: z.string().min(1),
  }).strict(),
  VaultOwnerTargetSchema.extend({
    mode: z.literal('program-session'),
    sessionId: z.string().min(1),
    connectionId: z.string().min(1),
    endedAt: z.string().min(1),
    proof: z.string().min(1),
  }).strict(),
]);

const ConnectionStoreInputSchema = z.discriminatedUnion('mode', [
  VaultOwnerTargetSchema.extend({
    mode: z.literal('create'),
    actor: ActorRefSchema,
    connectionId: z.string().min(1),
    displayName: z.string().min(1),
    referenceId: z.string().min(1),
    expectedReferenceId: z.string().min(1).optional(),
    expectedVersion: z.number().int().positive().optional(),
    fields: VaultFieldDeclarationsSchema,
    destinationsByField: z.record(z.string().min(1), z.string().min(1)),
    grantIdsByField: z.record(z.string().min(1), z.string().min(1)),
    expiresAt: z.string().min(1).nullable().optional(),
    sealed: StoredMaterialSchema,
    now: z.string().min(1).optional(),
  }).strict(),
  VaultOwnerTargetSchema.extend({
    mode: z.literal('replace'),
    actor: ActorRefSchema,
    connectionId: z.string().min(1),
    displayName: z.string().min(1),
    referenceId: z.string().min(1),
    expectedVersion: z.number().int().positive(),
    fields: VaultFieldDeclarationsSchema,
    destinationsByField: z.record(z.string().min(1), z.string().min(1)),
    expiresAt: z.string().min(1).nullable().optional(),
    sealed: StoredMaterialSchema,
    now: z.string().min(1).optional(),
  }).strict(),
]);

const ConnectionRemoveInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema,
  connectionId: z.string().min(1),
  now: z.string().min(1).optional(),
}).strict();

const LegacyWorkerPlacementEntrySchema = z
  .object({
    launchId: z.string().min(1),
    holderId: z.string().min(1).nullable().optional(),
    place: WorkerHolderPlaceSchema,
    endedAt: z.string().min(1).nullable().optional(),
  })
  .strict();

const UseBackfillLegacyHoldersInputSchema = VaultOwnerTargetSchema.extend({
  placements: z.array(LegacyWorkerPlacementEntrySchema),
}).strict();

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
  fields_json,
  workers_may_hold,
  people_may_see,
  destinations_json,
  expires_at,
  created_by_json,
  ended_at,
  ended_by_json,
  ended_reason,
  login_provider,
  login_account_id,
  login_quarantined,
  login_observations_json,
  credential_writer_json,
  created_at,
  updated_at
`;

function grantSelectColumns(ownerScope: 'server' | 'workspace' | 'user'): string {
  return `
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
  expires_at,
  field,
  destination,
  connection_id,
  ${ownerScope === 'workspace' ? 'share_id' : 'NULL AS share_id'},
  ended_at,
  ended_by_json,
  ended_reason
`;
}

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

function useSelectColumns(scope: 'core' | 'workspace' | 'user' | 'server'): string {
  const hasLegacyPlanCols = scope !== 'user';
  return `
  use_id,
  owner_scope,
  workspace_id,
  vault_reference_id,
  material_version,
  resolving_path,
  grant_id,
  ${hasLegacyPlanCols ? 'plan_id, receipt_id,' : 'NULL AS plan_id, NULL AS receipt_id,'}
  launch_id,
  capability_call_id,
  outcome,
  failure_code,
  audit_event_id,
  used_at,
  stop_requested_at,
  consumer_workspace_id,
  share_id,
  field,
  injection_path,
  target,
  connection_id,
  holder_kind,
  holder_id,
  holder_place_json,
  delivered_at,
  delivery_proof_json,
  value_expires_at,
  holder_ended_at,
  holder_end_proof
`;
}

const OPEN_HOLDER_SQL = "holder_ended_at IS NULL AND holder_end_proof IS NOT 'not-followed'";

/**
 * Marks `stop_requested_at` on every succeeded launch-linked use of a reference except uses whose
 * recorded injection plan is proven to use the secret only through OpenKit (`excludePlans`).
 * Uses the same plan-level decision as `findCredentialHolders`; unreadable or missing plans are
 * not excluded and fail closed as value holders. Missing `vault_use_records` fails closed.
 */
function markReferenceStopWishesInTx(
  tx: StorageWriteTx,
  scope: 'core' | 'workspace' | 'user',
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
  const planCol = scope === 'user' ? 'NULL AS plan_id' : 'plan_id';
  const rows = tx.all<{
    readonly use_id: string;
    readonly grant_id: string | null;
    readonly plan_id: string | null;
    readonly launch_id: string;
    readonly capability_call_id: string | null;
    readonly used_at: string;
    readonly injection_path: string | null;
    readonly holder_kind: string | null;
  }>(
    `SELECT use_id, grant_id, ${planCol}, launch_id, capability_call_id, used_at, injection_path, holder_kind
     FROM vault_use_records
     WHERE vault_reference_id = ?
       AND outcome = 'succeeded'
       AND launch_id IS NOT NULL
       AND ${OPEN_HOLDER_SQL}`,
    input.referenceId
  );
  let markedCount = 0;
  const launchIds = new Set<string>();
  for (const row of rows) {
    // Mediated uses that stayed inside Core never handed secret bytes to a Worker.
    if (
      row.holder_kind === null &&
      ((row.injection_path !== null && !handsOutSecretValue(row.injection_path)) ||
        (row.injection_path === null && row.capability_call_id !== null))
    ) {
      continue;
    }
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
    `SELECT ${grantSelectColumns(owner.ownerScope)} FROM vault_grants WHERE grant_id = ?`,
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
    `SELECT ${grantSelectColumns(owner.ownerScope)} FROM vault_grants ${clause} ORDER BY created_at ASC, grant_id ASC`,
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

function readVaultUseInTx(
  tx: StorageReadTx,
  useId: string,
  scope: 'core' | 'workspace' | 'user' = 'core'
): VaultUseRecord | null {
  const row = tx.get<VaultUseRow>(
    `SELECT ${useSelectColumns(scope)} FROM vault_use_records WHERE use_id = ?`,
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
    existing.expiresAt !== (payload.expiresAt ?? null) ||
    (existing.field ?? null) !== (payload.field ?? null) ||
    (existing.destination ?? null) !== (payload.destination ?? null) ||
    (existing.connectionId ?? null) !== (payload.connectionId ?? null) ||
    (existing.shareId ?? null) !== (payload.shareId ?? null)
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

const ShareCreate = z.strictObject({
  userId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  shareId: z.uuid(),
  referenceId: VaultReferenceIdSchema,
  audience: z.enum(['own-work', 'workspace']),
  workersMayHold: z.boolean(),
  expiresAt: z.string().datetime().optional(),
});
const ShareRevoke = z.strictObject({
  userId: UserIdSchema,
  shareId: z.string().min(1),
  actor: ActorRefSchema,
  workspaceId: WorkspaceIdSchema.optional(),
  referenceId: VaultReferenceIdSchema.optional(),
});
const ShareList = z.strictObject({
  userId: UserIdSchema,
  workspaceId: WorkspaceIdSchema.optional(),
  shareId: z.string().min(1).optional(),
});
type ShareRow = {
  share_id: string;
  vault_reference_id: string;
  workspace_id: string;
  audience: 'own-work' | 'workspace';
  workers_may_hold: number;
  membership_id: string;
  created_at: string;
  expires_at: string | null;
  ended_at: string | null;
  ended_reason: string | null;
};
type ShareStatus = 'active' | 'ended' | 'workspace-deleted' | 'unavailable';

function shareRecord(row: ShareRow, userId: string, status: ShareStatus) {
  return {
    userId,
    shareId: row.share_id,
    referenceId: row.vault_reference_id,
    workspaceId: row.workspace_id,
    audience: row.audience,
    workersMayHold: row.workers_may_hold === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    endedAt: row.ended_at,
    endedReason: row.ended_reason,
    status,
  };
}
type ShareRecord = ReturnType<typeof shareRecord>;

function membershipId(tx: StorageReadTx | undefined, workspaceId: string, userId: string) {
  return tx?.get<{ membership_id: string }>(
    "SELECT membership_id FROM workspace_members WHERE workspace_id=? AND user_id=? AND status='active'",
    workspaceId,
    userId
  )?.membership_id;
}
function currentShareOwner(core: StorageReadTx, userId: string) {
  return (
    core.get<{ status: string }>('SELECT status FROM users WHERE id=?', userId)?.status === 'active'
  );
}
function workspaceStatus(core: StorageReadTx, workspaceId: string): ShareStatus {
  const ws = core.get<{ status: string; lifecycle_state: string }>(
    'SELECT status,lifecycle_state FROM workspace_registry WHERE workspace_id=?',
    workspaceId
  );
  if (!ws || ws.status === 'deleted' || ws.lifecycle_state === 'deleted')
    return 'workspace-deleted';
  return ws.status === 'active' && ws.lifecycle_state === 'active' ? 'active' : 'unavailable';
}
function liveExpiry(expiresAt: string | null | undefined, now: number) {
  return expiresAt == null || (!!canonicalIsoOrNull(expiresAt) && Date.parse(expiresAt) > now);
}
function sharedItem(tx: StorageReadTx, userId: string, referenceId: string, now: number) {
  const ref = readVaultReferenceInTx(tx, { ownerScope: 'user', userId }, referenceId);
  return ref?.status === 'active' && liveExpiry(ref.expiresAt, now) ? ref : null;
}
function shareStatus(ctx: StorageReadContext, userId: string, row: ShareRow): ShareStatus {
  const ws = workspaceStatus(ctx.coreTx!, row.workspace_id);
  if (ws === 'workspace-deleted') return ws;
  const now = Date.now();
  if (
    row.ended_at !== null ||
    !liveExpiry(row.expires_at, now) ||
    !currentShareOwner(ctx.coreTx!, userId) ||
    !sharedItem(ctx.tx, userId, row.vault_reference_id, now)
  )
    return 'ended';
  if (ws !== 'active' || !ctx.ownerTx) return 'unavailable';
  return membershipId(ctx.ownerTx, row.workspace_id, userId) === row.membership_id
    ? 'active'
    : 'ended';
}

function checkSharedGrant(
  ctx: StorageWriteContext,
  userId: string,
  workspaceId: string,
  referenceId: string,
  shareId: string | null | undefined,
  paths: readonly string[],
  now: number
) {
  const tx = ctx.ownerTx;
  if (
    !tx ||
    !shareId ||
    !ctx.coreTx ||
    !currentShareOwner(ctx.coreTx, userId) ||
    workspaceStatus(ctx.coreTx, workspaceId) !== 'active'
  )
    refuse('vault_grant_not_active', 'share-required');
  const share = tx.get<ShareRow>('SELECT * FROM vault_shares WHERE share_id=?', shareId);
  const reference = sharedItem(tx, userId, referenceId, now);
  if (
    !share ||
    share.workspace_id !== workspaceId ||
    share.vault_reference_id !== referenceId ||
    share.ended_at !== null ||
    !liveExpiry(share.expires_at, now) ||
    membershipId(ctx.readTx, workspaceId, userId) !== share.membership_id ||
    !reference ||
    reference.login?.quarantined ||
    (reference.login && paths.some((path) => path !== 'runtime-token')) ||
    (paths.some((path) =>
      injectionPathRequiresWorkersMayHold(
        path,
        undefined,
        reference.login?.provider === 'codex',
        undefined
      )
    ) &&
      (!vaultReferenceWorkersMayHold(reference) || share.workers_may_hold !== 1))
  )
    refuse('vault_grant_not_active', 'share-inactive');
}

const shareSubject = ({ userId }: { userId: string }) => `user:${userId}`;
const shareAuthority = (ctx: StorageReadContext) => {
  assertTargetMatchesOwner(ctx, { ownerScope: 'user' });
  return { allowed: true as const, grant: null };
};
const shareAnswer = {
  requested: (_ctx: StorageReadContext, input: { shareId: string }) => input.shareId,
  key: (result: ShareRecord) => result.shareId,
};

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
  const isConnectionGrant = payload.allowedInjectionPaths.includes('core-connection');
  if (isConnectionGrant) {
    if (
      payload.allowedInjectionPaths.length !== 1 ||
      !payload.connectionId ||
      !payload.destination
    ) {
      refuse('invalid_request', 'core-connection-grant-shape', 'validate');
    }
  } else if (payload.connectionId != null) {
    refuse('invalid_request', 'connection-id-forbidden', 'validate');
  }
  if (ctx.scope === 'workspace' && referenceOrigin.scope === 'user') {
    checkSharedGrant(
      ctx,
      referenceOrigin.id,
      payload.workspaceId!,
      payload.vaultReferenceId,
      payload.shareId,
      payload.allowedInjectionPaths,
      Date.parse(timestamp)
    );
  } else if (payload.shareId != null) {
    refuse('invalid_request', 'share-id-user-item-only', 'validate');
  }
  let normalizedDestination: string | null = null;
  if (payload.destination != null) {
    try {
      normalizedDestination = isConnectionGrant
        ? normalizeDestination(payload.destination)
        : normalizeExactOrigin(payload.destination);
    } catch (cause) {
      refuse('invalid_request', 'grant-destination-invalid', 'validate', cause);
    }
  }
  const inserted =
    ctx.scope === 'workspace'
      ? ctx.tx.run(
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
      expires_at,
      field,
      destination,
      connection_id,
      share_id
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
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
          payload.expiresAt ?? null,
          payload.field ?? null,
          normalizedDestination,
          payload.connectionId ?? null,
          payload.shareId ?? null
        )
      : ctx.tx.run(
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
      expires_at,
      field,
      destination,
      connection_id
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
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
          payload.expiresAt ?? null,
          payload.field ?? null,
          normalizedDestination,
          payload.connectionId ?? null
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
  if (ctx.scope === 'workspace' && refRow.reference_scope === 'user') {
    if (payload.referenceUserId !== refRow.reference_owner_id)
      refuse('vault_grant_not_active', 'share-owner');
    checkSharedGrant(
      ctx,
      payload.referenceUserId,
      payload.workspaceId!,
      original.vaultReferenceId,
      original.shareId,
      paths,
      currentTime
    );
  }
  const inserted =
    ctx.scope === 'workspace'
      ? ctx.tx.run(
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
      expires_at,
      field,
      destination,
      connection_id,
      share_id
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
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
          constraints.expiresAt ?? original.expiresAt,
          original.field ?? null,
          original.destination ?? null,
          original.connectionId ?? null,
          original.shareId ?? null
        )
      : ctx.tx.run(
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
      expires_at,
      field,
      destination,
      connection_id
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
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
          constraints.expiresAt ?? original.expiresAt,
          original.field ?? null,
          original.destination ?? null,
          original.connectionId ?? null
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

function insertVaultUseRowInTx(
  tx: StorageWriteTx,
  scope: 'core' | 'workspace' | 'user',
  row: {
    readonly useId: string;
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly vaultReferenceId: string;
    readonly materialVersion: number | null;
    readonly resolvingPath: 'grant' | 'plan' | 'admin' | 'provider' | 'person';
    readonly grantId: string | null;
    readonly planId?: string | null;
    readonly receiptId?: string | null;
    readonly launchId: string | null;
    readonly capabilityCallId: string | null;
    readonly outcome: 'succeeded' | 'failed' | 'denied';
    readonly failureCode: string | null;
    readonly auditEventId: string | null;
    readonly usedAt: string;
    readonly stopRequestedAt?: string | null;
    readonly consumerWorkspaceId?: string | null;
    readonly shareId?: string | null;
    readonly field?: string | null;
    readonly injectionPath?: string | null;
    readonly target?: string | null;
    readonly connectionId?: string | null;
    readonly holderKind?: 'worker' | 'program' | 'unknown' | null;
    readonly holderId?: string | null;
    readonly holderPlace?: VaultHolderPlace | null;
    readonly deliveredAt?: string | null;
    readonly deliveryProof?: Readonly<Record<string, unknown>> | null;
    readonly valueExpiresAt?: string | null;
    readonly holderEndedAt?: string | null;
    readonly holderEndProof?: string | null;
  }
) {
  const holderPlaceJson = row.holderPlace ? JSON.stringify(row.holderPlace) : null;
  const deliveryProofJson = row.deliveryProof ? JSON.stringify(row.deliveryProof) : null;
  if (scope === 'user') {
    return tx.run(
      `INSERT INTO vault_use_records (
        use_id, owner_scope, workspace_id, vault_reference_id, material_version,
        resolving_path, grant_id, launch_id, capability_call_id, outcome,
        failure_code, audit_event_id, used_at, stop_requested_at,
        consumer_workspace_id, share_id, field, injection_path, target, connection_id,
        holder_kind, holder_id, holder_place_json, delivered_at, delivery_proof_json,
        value_expires_at, holder_ended_at, holder_end_proof
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.useId,
      row.ownerScope,
      null,
      row.vaultReferenceId,
      row.materialVersion,
      row.resolvingPath,
      row.grantId,
      row.launchId,
      row.capabilityCallId,
      row.outcome,
      row.failureCode,
      row.auditEventId,
      row.usedAt,
      row.stopRequestedAt ?? null,
      row.consumerWorkspaceId ?? null,
      row.shareId ?? null,
      row.field ?? null,
      row.injectionPath ?? null,
      row.target ?? null,
      row.connectionId ?? null,
      row.holderKind ?? null,
      row.holderId ?? null,
      holderPlaceJson,
      row.deliveredAt ?? null,
      deliveryProofJson,
      row.valueExpiresAt ?? null,
      row.holderEndedAt ?? null,
      row.holderEndProof ?? null
    );
  }
  return tx.run(
    `INSERT INTO vault_use_records (
      use_id, owner_scope, workspace_id, vault_reference_id, material_version,
      resolving_path, grant_id, plan_id, receipt_id, launch_id, capability_call_id, outcome,
      failure_code, audit_event_id, used_at, stop_requested_at,
      consumer_workspace_id, share_id, field, injection_path, target, connection_id,
      holder_kind, holder_id, holder_place_json, delivered_at, delivery_proof_json,
      value_expires_at, holder_ended_at, holder_end_proof
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.useId,
    row.ownerScope,
    row.ownerScope === 'workspace' ? row.workspaceId : null,
    row.vaultReferenceId,
    row.materialVersion,
    row.resolvingPath,
    row.grantId,
    row.planId ?? null,
    row.receiptId ?? null,
    row.launchId,
    row.capabilityCallId,
    row.outcome,
    row.failureCode,
    row.auditEventId,
    row.usedAt,
    row.stopRequestedAt ?? null,
    row.consumerWorkspaceId ?? null,
    row.shareId ?? null,
    row.field ?? null,
    row.injectionPath ?? null,
    row.target ?? null,
    row.connectionId ?? null,
    row.holderKind ?? null,
    row.holderId ?? null,
    holderPlaceJson,
    row.deliveredAt ?? null,
    deliveryProofJson,
    row.valueExpiresAt ?? null,
    row.holderEndedAt ?? null,
    row.holderEndProof ?? null
  );
}

function hasOpenStopWishForLaunchInTx(tx: StorageReadTx, launchId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM vault_use_records
       WHERE launch_id = ? AND stop_requested_at IS NOT NULL AND ${OPEN_HOLDER_SQL}
       LIMIT 1`,
      launchId
    ) !== undefined
  );
}

function canonicalIsoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  const iso = new Date(parsed).toISOString();
  return iso === value ? iso : null;
}

function earliestIso(values: readonly (string | null | undefined)[]): string | null {
  let earliestMs: number | undefined;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    earliestMs = earliestMs === undefined ? ms : Math.min(earliestMs, ms);
  }
  return earliestMs === undefined ? null : new Date(earliestMs).toISOString();
}

function injectionPathRequiresWorkersMayHold(
  injectionPath: string | null | undefined,
  helperProtocol: string | null | undefined,
  isCodexLogin: boolean,
  checkOnlyFileLeak: boolean | undefined
): boolean {
  if (checkOnlyFileLeak) return false;
  if (injectionPath === 'runtime-file' || injectionPath === 'runtime-env') return true;
  if (injectionPath === 'runtime-token') {
    if (isCodexLogin && !helperProtocol) return false;
    return true;
  }
  if (
    helperProtocol === 'git' ||
    helperProtocol === 'docker' ||
    helperProtocol === 'aws' ||
    helperProtocol === 'kubernetes' ||
    helperProtocol === 'google'
  ) {
    return true;
  }
  return false;
}

const BACKEND_FAILURE_REFUSALS = new Set<VaultClaimRefusalCode>([
  'vault-locked',
  'reference-not-found',
  'reference-revoked',
  'version-expired',
  'backend-unavailable',
]);

/** Selects and validates one declared Vault field identically for claim and non-opening checks. */
function selectUnderstandableVaultField(
  reference: VaultReferenceRecord,
  effectiveFieldId: string | null
):
  | { readonly ok: true; readonly field: VaultFieldDeclaration }
  | {
      readonly ok: false;
      readonly code: 'field-invalid' | 'field-type-unsupported';
      readonly message: string;
      readonly field: string | null;
    } {
  let resolvedField: VaultFieldDeclaration;
  try {
    resolvedField = resolveVaultFieldDeclaration(
      vaultReferenceFieldsOf(reference),
      effectiveFieldId
    );
  } catch (error) {
    return {
      ok: false,
      code: 'field-invalid',
      message: error instanceof Error ? error.message : 'Vault field is invalid.',
      field: effectiveFieldId,
    };
  }
  if (!isKnownVaultFieldType(resolvedField.type)) {
    return {
      ok: false,
      code: 'field-type-unsupported',
      message: `Vault field "${resolvedField.id}" has an unsupported field type and cannot be delivered.`,
      field: resolvedField.id,
    };
  }
  return { ok: true, field: resolvedField };
}

function executeVaultClaimInTx(
  ctx: StorageWriteContext,
  payload: z.infer<typeof VaultClaimInputSchema>
): VaultClaimStorageResult {
  const scope = ctx.scope as 'core' | 'workspace' | 'user';
  const coreDb: StorageReadTx = scope === 'core' ? ctx.readTx : ctx.coreTx!;
  const consumerWsDb: StorageReadTx | undefined = scope === 'workspace' ? ctx.readTx : ctx.ownerTx;
  const now = payload.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    refuse('invalid_request', 'claim-now-invalid', 'validate');
  }

  const writeUseAudit = (
    outcome: 'succeeded' | 'failed' | 'denied',
    failureCode: string | null,
    summary: string
  ) => {
    if (!payload.audit) return;
    const base = payload.audit as PreparedAuditEvent;
    appendAuditEvent(ctx.tx, {
      ...base,
      ...(payload.now === undefined ? { createdAt: now, occurredAt: now } : {}),
      ...(scope === 'user' ? { workspaceId: null } : {}),
      outcome,
      errorCode: failureCode,
      severity: outcome === 'succeeded' ? 'info' : 'error',
      summary,
      vaultGrantId: payload.grantId ?? base.vaultGrantId ?? null,
    });
  };

  const refuseClaim = (
    refusalCode: VaultClaimRefusalCode,
    message: string,
    extra?: { readonly shareId?: string | null; readonly field?: string | null }
  ): VaultClaimStorageResult => {
    const outcome = BACKEND_FAILURE_REFUSALS.has(refusalCode) ? 'failed' : 'denied';
    insertVaultUseRowInTx(ctx.tx, scope, {
      useId: payload.useId,
      ownerScope: payload.ownerScope,
      workspaceId: payload.ownerScope === 'workspace' ? (payload.workspaceId ?? null) : null,
      vaultReferenceId: payload.referenceId,
      materialVersion: payload.expectedVersion ?? null,
      resolvingPath: payload.resolvingPath,
      grantId: payload.grantId ?? null,
      launchId: payload.launchId ?? null,
      capabilityCallId: payload.capabilityCallId ?? null,
      outcome,
      failureCode: refusalCode,
      auditEventId: payload.audit?.id ?? null,
      usedAt: now,
      consumerWorkspaceId: payload.consumerWorkspaceId ?? null,
      shareId: extra?.shareId ?? null,
      field: extra?.field ?? payload.field ?? null,
      injectionPath: payload.injectionPath ?? null,
      target: payload.target ?? payload.destination ?? payload.helperHost ?? null,
      connectionId: payload.connectionId ?? null,
      holderKind: null,
      holderId: null,
      holderPlace: null,
    });
    writeUseAudit(outcome, refusalCode, message);
    const use = readVaultUseInTx(ctx.tx, payload.useId, scope);
    if (!use) refuse('vault_use_not_found', 'claim-refusal-readback');
    return { ok: false, refusalCode, message, use };
  };

  if (payload.vaultLocked) {
    return refuseClaim('vault-locked', 'Vault is locked.');
  }

  // 1. Owner and consuming Workspace liveness via Core.
  if (payload.ownerScope === 'user' && payload.userId) {
    const userRow = coreDb.get<{ readonly status: string }>(
      'SELECT status FROM users WHERE id = ?',
      payload.userId
    );
    if (userRow?.status !== 'active') {
      return refuseClaim('owner-disabled', 'Vault owner account is not active.');
    }
  }
  if (payload.ownerScope === 'workspace' && payload.workspaceId) {
    const ws = coreDb.get<{
      readonly status: string;
      readonly lifecycle_state: string;
      readonly active_db_generation: number | null;
    }>(
      `SELECT status, lifecycle_state, active_db_generation
       FROM workspace_registry WHERE workspace_id = ?`,
      payload.workspaceId
    );
    if (
      !ws ||
      ws.status !== 'active' ||
      ws.lifecycle_state !== 'active' ||
      (ctx.generation !== undefined && ws.active_db_generation !== ctx.generation)
    ) {
      return refuseClaim('workspace-closed', 'Workspace is not active.');
    }
  }
  if (payload.consumerWorkspaceId && payload.ownerScope !== 'workspace') {
    const ws = coreDb.get<{
      readonly status: string;
      readonly lifecycle_state: string;
    }>(
      `SELECT status, lifecycle_state FROM workspace_registry WHERE workspace_id = ?`,
      payload.consumerWorkspaceId
    );
    if (!ws || ws.status !== 'active' || ws.lifecycle_state !== 'active' || !consumerWsDb) {
      return refuseClaim('workspace-closed', 'Consuming Workspace is not active.');
    }
  }

  // 2. Restore confirmation checks (whole restore for provider & person; workspace restore for person).
  if (payload.resolvingPath === 'provider' || payload.resolvingPath === 'person') {
    const wholeRestore = coreDb.get<{ readonly confirmed_at: string | null }>(
      `SELECT confirmed_at FROM vault_restores WHERE kind = 'whole'
       ORDER BY restored_at DESC, rowid DESC LIMIT 1`
    );
    if (wholeRestore && wholeRestore.confirmed_at === null) {
      return refuseClaim(
        'restore-confirmation-required',
        'Administrator confirmation is required after a whole-deployment restore.'
      );
    }
    if (
      payload.resolvingPath === 'person' &&
      payload.ownerScope === 'workspace' &&
      payload.workspaceId
    ) {
      const wsRestore = coreDb.get<{ readonly confirmed_at: string | null }>(
        `SELECT confirmed_at FROM vault_restores
         WHERE kind = 'workspace' AND workspace_id = ?
         ORDER BY restored_at DESC, rowid DESC LIMIT 1`,
        payload.workspaceId
      );
      if (wsRestore && wsRestore.confirmed_at === null) {
        return refuseClaim(
          'restore-confirmation-required',
          'Confirmation is required after restoring a Workspace whose replaced Vault could not be read.'
        );
      }
    }
  }

  // 3. Read item + encrypted material in one snapshot of ctx.tx.
  const [item] = storedItems(ctx, {
    ownerScope: payload.ownerScope,
    workspaceId: payload.workspaceId,
    userId: payload.userId,
    referenceId: payload.referenceId,
  });
  if (!item || item.reference.status === 'unbound') {
    return refuseClaim('reference-not-found', 'Vault reference was not found.');
  }
  const { reference, materialVersion, pair, sealed } = item;
  if (reference.status !== 'active' || reference.endedAt != null) {
    return refuseClaim('reference-revoked', 'Vault reference is revoked.');
  }
  if (reference.expiresAt != null) {
    const refExp = canonicalIsoOrNull(reference.expiresAt);
    if (!refExp || Date.parse(refExp) <= nowMs) {
      return refuseClaim('reference-expired', 'Vault item has expired.');
    }
  }
  if (
    payload.expectedVersion !== undefined &&
    reference.currentVersion !== payload.expectedVersion
  ) {
    return refuseClaim('version-expired', 'Vault material generation changed.');
  }
  if (!sealed || materialVersion !== reference.currentVersion) {
    return refuseClaim('backend-unavailable', 'Vault material is unavailable.');
  }
  if (
    payload.expectedSubscriptionAccount &&
    (!pair ||
      pair.subscriptionProviderId !== payload.expectedSubscriptionAccount.subscriptionProviderId ||
      pair.accountSlotId !== payload.expectedSubscriptionAccount.accountSlotId)
  ) {
    return refuseClaim(
      'backend-unavailable',
      'Subscription credential account pair does not match.'
    );
  }

  // 4. Grant and share validation when resolvingPath === 'grant'.
  let grant: VaultGrantRecord | null = null;
  let shareExpiresAt: string | null = null;
  let shareWorkersMayHold: boolean | null = null;
  if (payload.resolvingPath === 'grant') {
    if (!payload.grantId) {
      return refuseClaim('grant-not-found', 'Grant is required.');
    }
    const grantOwnerScope =
      payload.grantOwnerScope ??
      (payload.ownerScope === 'user' && payload.consumerWorkspaceId
        ? 'workspace'
        : payload.ownerScope);
    const grantDb =
      grantOwnerScope === payload.ownerScope
        ? ctx.readTx
        : grantOwnerScope === 'workspace'
          ? consumerWsDb
          : undefined;
    if (!grantDb) {
      return refuseClaim('grant-not-found', 'Grant store is unavailable.');
    }
    const grantOwnerTarget: VaultOwnerScopeTarget =
      grantOwnerScope === 'workspace'
        ? {
            ownerScope: 'workspace',
            workspaceId: payload.consumerWorkspaceId ?? payload.workspaceId ?? null,
          }
        : grantOwnerScope === 'user'
          ? { ownerScope: 'user', userId: payload.userId ?? null }
          : { ownerScope: 'server' };
    grant = readVaultGrantInTx(grantDb, grantOwnerTarget, payload.grantId);
    if (!grant) {
      return refuseClaim('grant-not-found', 'Vault grant was not found.');
    }
    const grantOriginRow = grantDb.get<{
      readonly reference_scope: string | null;
      readonly reference_owner_id: string | null;
      readonly reference_generation: number | null;
    }>(
      'SELECT reference_scope, reference_owner_id, reference_generation FROM vault_grants WHERE grant_id = ?',
      grant.grantId
    );
    const expectedOwnerId =
      payload.ownerScope === 'workspace'
        ? payload.workspaceId
        : payload.ownerScope === 'user'
          ? payload.userId
          : 'server';
    if (
      grant.issuance !== 'target' ||
      !isTargetIssuedEffectAuthority(grant.grantId) ||
      (grant.approvalId !== null &&
        (!isTargetIssuedEffectAuthority(grant.approvalId) || grant.policyDecisionId === null)) ||
      grant.status !== 'active' ||
      grant.endedAt != null ||
      grant.vaultReferenceId !== reference.referenceId ||
      grantOriginRow?.reference_scope !== payload.ownerScope ||
      grantOriginRow?.reference_owner_id !== expectedOwnerId ||
      (payload.ownerScope === 'workspace' &&
        ctx.generation !== undefined &&
        grantOriginRow?.reference_generation !== ctx.generation)
    ) {
      return refuseClaim('grant-inactive', 'Vault grant is not active.');
    }
    if (grant.expiresAt !== null) {
      const grantExp = canonicalIsoOrNull(grant.expiresAt);
      if (!grantExp || Date.parse(grantExp) <= nowMs) {
        return refuseClaim('grant-inactive', 'Vault grant has expired.');
      }
    }
    if (payload.injectionPath && !grant.allowedInjectionPaths.includes(payload.injectionPath)) {
      return refuseClaim('grant-inactive', 'Vault grant does not allow this injection path.');
    }
    // `core-connection` strict isolation (`A-VLT-33`).
    if (payload.injectionPath === 'core-connection') {
      if (
        !payload.connectionId ||
        grant.connectionId !== payload.connectionId ||
        grant.allowedInjectionPaths.length !== 1 ||
        grant.allowedInjectionPaths[0] !== 'core-connection'
      ) {
        return refuseClaim('connection-mismatch', 'Grant does not authorize this connection.');
      }
      if (!grant.destination || !payload.destination) {
        return refuseClaim(
          'destination-mismatch',
          'Connection grant and claim both require an exact destination.'
        );
      }
      try {
        if (normalizeDestination(grant.destination) !== normalizeDestination(payload.destination)) {
          return refuseClaim(
            'destination-mismatch',
            'Connection destination does not match the approved grant.'
          );
        }
      } catch {
        return refuseClaim('destination-mismatch', 'Connection destination is invalid.');
      }
    } else if (grant.connectionId != null) {
      return refuseClaim(
        'connection-mismatch',
        'A core-connection grant cannot be used outside its connection.'
      );
    }

    // Tool-server exact origin destination enforcement (`A-VLT-33`).
    if (payload.injectionPath === 'gateway-only' && !payload.connectorDigestVerified) {
      if (grant.destination == null) {
        return refuseClaim(
          'grant-destination-missing',
          'This tool-server grant has no approved destination and must be re-approved.'
        );
      }
      if (!payload.destination) {
        return refuseClaim('destination-mismatch', 'Tool-server request requires an exact origin.');
      }
      try {
        if (normalizeExactOrigin(grant.destination) !== normalizeExactOrigin(payload.destination)) {
          return refuseClaim(
            'destination-mismatch',
            'Tool-server destination does not match the approved grant.'
          );
        }
      } catch {
        return refuseClaim('destination-mismatch', 'Tool-server destination is invalid.');
      }
    }

    // Target agent / launch / capability match.
    if (grant.targetAgentId !== null && grant.targetAgentId !== (payload.agentId ?? null)) {
      return refuseClaim('grant-inactive', 'Vault grant is restricted to another Agent.');
    }
    if (grant.targetLaunchId !== null && grant.targetLaunchId !== (payload.launchId ?? null)) {
      return refuseClaim('grant-inactive', 'Vault grant is restricted to another launch.');
    }
    if (
      grant.targetCapabilityId !== null &&
      grant.targetCapabilityId !== (payload.capabilityId ?? null)
    ) {
      return refuseClaim('grant-inactive', 'Vault grant is restricted to another capability.');
    }

    // Cross-owner User-to-Workspace share & login checks.
    if (payload.ownerScope === 'user' && grantOwnerScope === 'workspace') {
      if (reference.login?.quarantined) {
        return refuseClaim('reference-revoked', 'Login credential is quarantined.');
      }
      if (grant.shareId != null) {
        const share = ctx.tx.get<ShareRow>(
          'SELECT * FROM vault_shares WHERE share_id = ?',
          grant.shareId
        );
        if (
          !share ||
          share.vault_reference_id !== reference.referenceId ||
          share.workspace_id !== payload.consumerWorkspaceId ||
          share.ended_at !== null
        ) {
          return refuseClaim('share-inactive', 'Vault share is not active.', {
            shareId: grant.shareId,
          });
        }
        if (share.expires_at !== null) {
          const shareExp = canonicalIsoOrNull(share.expires_at);
          if (!shareExp || Date.parse(shareExp) <= nowMs) {
            return refuseClaim('share-inactive', 'Vault share has expired.', {
              shareId: grant.shareId,
            });
          }
          shareExpiresAt = shareExp;
        }
        if (
          membershipId(consumerWsDb, share.workspace_id, payload.userId!) !== share.membership_id
        ) {
          return refuseClaim('membership-inactive', 'Workspace membership for this share ended.', {
            shareId: grant.shareId,
          });
        }
        if (share.audience === 'own-work' && payload.responsibleUserId !== payload.userId) {
          return refuseClaim('audience-mismatch', 'Share is restricted to the owner’s own work.', {
            shareId: grant.shareId,
          });
        }
        shareWorkersMayHold = share.workers_may_hold === 1;
      } else {
        return refuseClaim('share-required', 'User items require an active Workspace share.');
      }
    }
  }

  // 5. Resolve field & verify field type (`A-VLT-32`).
  const grantField = grant?.field ?? null;
  if (grantField !== null && payload.field != null && payload.field !== grantField) {
    return refuseClaim('field-invalid', 'Requested field does not match the approved grant.');
  }
  const fields = vaultReferenceFieldsOf(reference);
  const showing = payload.resolvingPath === 'person';
  if (showing && fields.some((field) => !isKnownVaultFieldType(field.type)))
    return refuseClaim('field-type-unsupported', 'A Vault field cannot be shown.');
  const effectiveFieldId = showing
    ? (fields[0]?.id ?? null)
    : (grantField ?? payload.field ?? null);
  const fieldSelection = selectUnderstandableVaultField(reference, effectiveFieldId);
  if (!fieldSelection.ok) {
    return refuseClaim(fieldSelection.code, fieldSelection.message, {
      shareId: grant?.shareId ?? null,
      field: fieldSelection.field,
    });
  }
  const resolvedField = fieldSelection.field;

  // 6. Item limits (`people_may_see`, `workers_may_hold`, `destinations_json`).
  if (payload.resolvingPath === 'person') {
    if (
      payload.ownerScope === 'server' ||
      !vaultReferencePeopleMaySee(reference) ||
      payload.holderKind != null ||
      payload.holderId != null ||
      payload.holderPlace != null
    ) {
      return refuseClaim('people-may-not-see', 'This Vault item cannot be shown to people.', {
        field: resolvedField.id,
      });
    }
  }
  const requiresWorkerHold = injectionPathRequiresWorkersMayHold(
    payload.injectionPath,
    payload.helperProtocol,
    reference.login?.provider === 'codex',
    payload.checkOnlyFileLeak
  );
  if (requiresWorkerHold) {
    if (!vaultReferenceWorkersMayHold(reference) || shareWorkersMayHold === false) {
      return refuseClaim(
        'workers-may-not-hold',
        'This Vault item does not allow Workers to hold its value.',
        { shareId: grant?.shareId ?? null, field: resolvedField.id }
      );
    }
  }

  const itemDestinations = reference.destinations;
  if (itemDestinations != null && !showing && !payload.checkOnlyFileLeak) {
    const evidence = { shareId: grant?.shareId ?? null, field: resolvedField.id };
    if (
      payload.resolvingPath === 'grant' &&
      payload.injectionPath === 'runtime-token' &&
      (payload.helperProtocol === 'git' || payload.helperProtocol === 'docker')
    ) {
      if (!payload.helperHost || !isHelperHostAllowedByItem(itemDestinations, payload.helperHost)) {
        return refuseClaim(
          'destination-mismatch',
          'Declared helper host is not in this Vault item’s allowed destinations.',
          evidence
        );
      }
    } else if (
      payload.helperProtocol == null &&
      (payload.resolvingPath === 'provider' ||
        (payload.resolvingPath === 'grant' &&
          (payload.injectionPath === 'gateway-only' ||
            payload.injectionPath === 'core-connection')))
    ) {
      if (
        !payload.destination ||
        !isDestinationAllowedByItem(itemDestinations, payload.destination)
      ) {
        return refuseClaim(
          'destination-mismatch',
          payload.resolvingPath === 'provider'
            ? 'Provider endpoint is not in this Vault item’s allowed destinations.'
            : 'Destination is not in this Vault item’s allowed destinations.',
          evidence
        );
      }
    } else {
      return refuseClaim(
        'destination-unsupported-path',
        'Items with a destination list cannot be used on this delivery path. Use an item without a destination list if you accept this.',
        evidence
      );
    }
  }

  // 7. Open stop-wish refusal for a launch asked to stop (`A-VLT-13`).
  if (payload.launchId && !payload.checkOnlyFileLeak) {
    const stopOpen =
      hasOpenStopWishForLaunchInTx(ctx.readTx, payload.launchId) ||
      (scope !== 'core' && hasOpenStopWishForLaunchInTx(coreDb, payload.launchId)) ||
      (consumerWsDb !== undefined &&
        scope !== 'workspace' &&
        hasOpenStopWishForLaunchInTx(consumerWsDb, payload.launchId));
    if (stopOpen) {
      return refuseClaim(
        'launch-stop-requested',
        'This Worker launch was requested to stop and cannot claim credentials.',
        { shareId: grant?.shareId ?? null, field: resolvedField.id }
      );
    }
  }

  // 8. Record succeeded use + linked Audit event atomically and return sealed material.
  const valueExpiresAt = earliestIso([
    reference.expiresAt,
    grant?.expiresAt,
    shareExpiresAt,
    payload.valueExpiresAt,
  ]);
  const inserted = insertVaultUseRowInTx(ctx.tx, scope, {
    useId: payload.useId,
    ownerScope: payload.ownerScope,
    workspaceId: payload.ownerScope === 'workspace' ? (payload.workspaceId ?? null) : null,
    vaultReferenceId: reference.referenceId,
    materialVersion: reference.currentVersion,
    resolvingPath: payload.resolvingPath,
    grantId: payload.grantId ?? null,
    launchId: payload.launchId ?? null,
    capabilityCallId: payload.capabilityCallId ?? null,
    outcome: 'succeeded',
    failureCode: null,
    auditEventId: payload.audit?.id ?? null,
    usedAt: now,
    consumerWorkspaceId: payload.consumerWorkspaceId ?? null,
    shareId: grant?.shareId ?? null,
    field: showing ? null : resolvedField.id,
    injectionPath: payload.injectionPath ?? null,
    target: payload.target ?? payload.destination ?? payload.helperHost ?? null,
    connectionId: payload.connectionId ?? null,
    holderKind: payload.holderKind ?? null,
    holderId: payload.holderId ?? null,
    holderPlace: payload.holderPlace ?? null,
    valueExpiresAt,
  });
  if (inserted.changes !== 1) {
    refuse('vault_use_conflict', 'claim-use-insert');
  }
  writeUseAudit('succeeded', null, 'Vault reference claimed.');
  const use = readVaultUseInTx(ctx.tx, payload.useId, scope);
  if (!use) refuse('vault_use_not_found', 'claim-use-readback');
  return {
    ok: true,
    use,
    reference,
    sealed,
    ...(pair ? { pair } : {}),
    resolvedField,
    valueExpiresAt,
  };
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
  providerMetadataCheck: {
    kind: 'read',
    op: 'vault.provider.metadata-check',
    families: ['core'],
    validateInput: (value: unknown) =>
      z
        .object({
          referenceId: z.string().min(1),
          destination: z.string().min(1).optional(),
          now: z.string().min(1).optional(),
        })
        .strict()
        .parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ServerProviderVaultEligibilityResult,
    handler: (
      ctx: StorageReadContext,
      input: {
        readonly referenceId: string;
        readonly destination?: string | undefined;
        readonly now?: string | undefined;
      }
    ): ServerProviderVaultEligibilityResult => {
      const wholeRestore = ctx.tx.get<{ readonly confirmed_at: string | null }>(
        `SELECT confirmed_at FROM vault_restores WHERE kind = 'whole'
         ORDER BY restored_at DESC, rowid DESC LIMIT 1`
      );
      if (wholeRestore && wholeRestore.confirmed_at === null) {
        return { authorized: false, code: 'restore-confirmation-required' };
      }
      const [item] = storedItems(ctx, { ownerScope: 'server', referenceId: input.referenceId });
      const reference = item?.reference;
      if (
        !reference ||
        reference.referenceId !== input.referenceId ||
        reference.ownerScope !== 'server' ||
        reference.status === 'unbound'
      ) {
        return { authorized: false, code: 'reference-not-found' };
      }
      if (reference.status !== 'active' || reference.endedAt != null) {
        return { authorized: false, code: 'reference-revoked' };
      }
      const now = input.now ?? new Date().toISOString();
      const nowMs = Date.parse(now);
      if (!Number.isFinite(nowMs)) {
        refuse('invalid_request', 'provider-check-now-invalid', 'validate');
      }
      if (reference.expiresAt != null) {
        const refExp = canonicalIsoOrNull(reference.expiresAt);
        if (!refExp || Date.parse(refExp) <= nowMs) {
          return { authorized: false, code: 'reference-expired' };
        }
      }
      const fieldSelection = selectUnderstandableVaultField(reference, null);
      if (!fieldSelection.ok) {
        return { authorized: false, code: fieldSelection.code };
      }
      if (!item.sealed || item.materialVersion !== reference.currentVersion) {
        return { authorized: false, code: 'backend-unavailable' };
      }
      const itemDestinations = reference.destinations ?? null;
      if (itemDestinations !== null) {
        if (
          !input.destination ||
          !isDestinationAllowedByItem(itemDestinations, input.destination)
        ) {
          return { authorized: false, code: 'destination-mismatch' };
        }
      }
      return { authorized: true };
    },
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
      let validatedFields = SINGLE_CONCEALED_VALUE_FIELDS;
      if (payload.fields !== undefined) {
        try {
          validatedFields = validateAuthoredVaultFieldDeclarations(payload.fields);
        } catch (cause) {
          refuse('invalid_request', 'reference-fields-invalid', 'validate', cause);
        }
      }
      let normalizedDestinations: readonly string[] | null = null;
      if (payload.destinations !== undefined && payload.destinations !== null) {
        try {
          normalizedDestinations = normalizeItemDestinations(payload.destinations);
        } catch (cause) {
          refuse('invalid_request', 'reference-destinations-invalid', 'validate', cause);
        }
      }
      if (payload.expiresAt !== undefined && payload.expiresAt !== null) {
        const exp = canonicalIsoOrNull(payload.expiresAt);
        if (!exp) refuse('invalid_request', 'reference-expiry-invalid', 'validate');
      }
      const workersMayHold = payload.workersMayHold ?? payload.ownerScope === 'workspace';
      const peopleMaySee = payload.peopleMaySee ?? false;
      const inserted = ctx.tx.run(
        `INSERT OR IGNORE INTO vault_references (
          reference_id,
          display_name,
          secret_kind,
          status,
          current_version,
          fields_json,
          workers_may_hold,
          people_may_see,
          destinations_json,
          expires_at,
          login_provider,
          login_account_id,
          login_quarantined,
          created_by_json,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        payload.referenceId,
        payload.displayName,
        payload.secretKind,
        JSON.stringify(validatedFields),
        Number(workersMayHold),
        Number(peopleMaySee),
        normalizedDestinations === null ? null : JSON.stringify(normalizedDestinations),
        payload.expiresAt ?? null,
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
      const nowMs = Date.parse(timestamp);
      const wasExpired =
        reference.expiresAt != null &&
        Number.isFinite(Date.parse(reference.expiresAt)) &&
        Date.parse(reference.expiresAt) <= nowMs;
      let nextDestinationsJson: string | null =
        reference.destinations == null ? null : JSON.stringify(reference.destinations);
      if (payload.destinations !== undefined) {
        if (payload.destinations === null) {
          nextDestinationsJson = null;
        } else {
          try {
            nextDestinationsJson = JSON.stringify(normalizeItemDestinations(payload.destinations));
          } catch (cause) {
            refuse('invalid_request', 'reference-destinations-invalid', 'validate', cause);
          }
        }
      }
      if (payload.expiresAt !== undefined && payload.expiresAt !== null) {
        const exp = canonicalIsoOrNull(payload.expiresAt);
        if (!exp) refuse('invalid_request', 'reference-expiry-invalid', 'validate');
      }
      const nextWorkersMayHold = payload.workersMayHold ?? vaultReferenceWorkersMayHold(reference);
      const nextPeopleMaySee = payload.peopleMaySee ?? vaultReferencePeopleMaySee(reference);
      const nextExpiresAt =
        payload.expiresAt !== undefined ? payload.expiresAt : (reference.expiresAt ?? null);
      const updated = ctx.tx.run(
        `UPDATE vault_references
         SET backend_locator = NULL,
             current_version = ?,
             workers_may_hold = ?,
             people_may_see = ?,
             destinations_json = ?,
             expires_at = ?,
             updated_at = ?
         WHERE reference_id = ? AND status = 'active' AND current_version = ?`,
        payload.currentVersion,
        Number(nextWorkersMayHold),
        Number(nextPeopleMaySee),
        nextDestinationsJson,
        nextExpiresAt,
        timestamp,
        payload.referenceId,
        reference.currentVersion
      );
      if (updated.changes !== 1) {
        refuse('vault_reference_conflict', 'concurrent-version-change');
      }
      if (wasExpired) {
        // Replacing an already-expired item ends all existing grants and shares in the same transaction
        // so expired permissions never wake up (`A-VLT-32`).
        const actorJson = JSON.stringify(payload.actor ?? payload.audit?.actor ?? migrationActor);
        for (const grant of listVaultGrantsInTx(ctx.tx, payload, {
          vaultReferenceId: payload.referenceId,
          onlyTarget: true,
        })) {
          if (grant.status === 'active') {
            endGrant(ctx.tx, grant.grantId, timestamp, actorJson, 'replaced-after-expiry');
          }
        }
        if (ctx.scope === 'user') {
          ctx.tx.run(
            `UPDATE vault_shares
             SET ended_at = ?, ended_by_json = ?, ended_reason = 'replaced-after-expiry'
             WHERE vault_reference_id = ? AND ended_at IS NULL`,
            timestamp,
            actorJson,
            payload.referenceId
          );
        }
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

  referenceEdit: {
    kind: 'write',
    op: 'vault.reference.edit',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceEditInputSchema> =>
      ReferenceEditInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceEditInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceEditInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultReferenceRecord,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceEditInputSchema>) =>
        payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceEditInputSchema>
    ): VaultReferenceRecord => {
      const reference = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!reference) refuse('vault_reference_not_found', 'reference-exists');
      if (reference.status !== 'active' || reference.endedAt != null) {
        refuse('vault_reference_inactive', 'reference-active');
      }
      const timestamp = payload.now ?? new Date().toISOString();
      const currentWorkers = vaultReferenceWorkersMayHold(reference);
      const currentPeople = vaultReferencePeopleMaySee(reference);
      const currentDestinations = reference.destinations ?? null;
      const currentExpiresAt = reference.expiresAt ?? null;

      // Strict narrowing without a new value; equal or wider values require full replacement (`A-VLT-32`).
      if (
        payload.displayName === undefined &&
        payload.workersMayHold === undefined &&
        payload.peopleMaySee === undefined &&
        payload.destinations === undefined &&
        payload.expiresAt === undefined
      ) {
        refuse('invalid_request', 'edit-empty', 'validate');
      }
      if (payload.workersMayHold !== undefined && (payload.workersMayHold || !currentWorkers)) {
        refuse(
          'vault_reference_edit_widening_forbidden',
          'cannot-widen-workers-may-hold',
          'validate'
        );
      }
      if (payload.peopleMaySee !== undefined && (payload.peopleMaySee || !currentPeople)) {
        refuse(
          'vault_reference_edit_widening_forbidden',
          'cannot-widen-people-may-see',
          'validate'
        );
      }
      let nextDestinations: readonly string[] | null = currentDestinations;
      if (payload.destinations !== undefined) {
        if (payload.destinations === null) {
          refuse(
            'vault_reference_edit_widening_forbidden',
            'cannot-widen-destinations',
            'validate'
          );
        }
        let normalized: readonly string[] | null;
        try {
          normalized = normalizeItemDestinations(payload.destinations);
        } catch (cause) {
          refuse('invalid_request', 'reference-destinations-invalid', 'validate', cause);
        }
        if (!isDestinationListStrictlyNarrower(currentDestinations, normalized)) {
          refuse(
            'vault_reference_edit_widening_forbidden',
            'cannot-widen-destinations',
            'validate'
          );
        }
        nextDestinations = normalized;
      }
      let nextExpiresAt: string | null = currentExpiresAt;
      if (payload.expiresAt !== undefined) {
        if (payload.expiresAt === null) {
          refuse('vault_reference_edit_widening_forbidden', 'cannot-widen-expiry', 'validate');
        }
        const nextIso = canonicalIsoOrNull(payload.expiresAt);
        if (!nextIso) refuse('invalid_request', 'reference-expiry-invalid', 'validate');
        if (currentExpiresAt !== null && Date.parse(nextIso) >= Date.parse(currentExpiresAt)) {
          refuse('vault_reference_edit_widening_forbidden', 'cannot-widen-expiry', 'validate');
        }
        nextExpiresAt = nextIso;
      }

      ctx.tx.run(
        `UPDATE vault_references
         SET display_name = ?,
             workers_may_hold = ?,
             people_may_see = ?,
             destinations_json = ?,
             expires_at = ?,
             updated_at = ?
         WHERE reference_id = ? AND status = 'active'`,
        payload.displayName ?? reference.displayName,
        Number(payload.workersMayHold ?? currentWorkers),
        Number(payload.peopleMaySee ?? currentPeople),
        nextDestinations === null ? null : JSON.stringify(nextDestinations),
        nextExpiresAt,
        timestamp,
        payload.referenceId
      );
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
      if (ctx.scope === 'user') {
        ctx.tx.run(
          `UPDATE vault_shares
           SET ended_at = ?, ended_by_json = ?, ended_reason = 'item-withdrawn'
           WHERE vault_reference_id = ? AND ended_at IS NULL`,
          timestamp,
          actor,
          payload.referenceId
        );
      }
      let stopRequestedLaunchIds: readonly string[] = [];
      if (payload.markStopRequestedAt) {
        stopRequestedLaunchIds = markReferenceStopWishesInTx(
          ctx.tx,
          ctx.scope as 'core' | 'workspace' | 'user',
          {
            referenceId: payload.referenceId,
            requestedAt: payload.markStopRequestedAt,
            excludePlans: payload.excludePlans,
            openLaunchIds: payload.openLaunchIds,
            markUsedAtOrAfter: payload.markUsedAtOrAfter,
          }
        ).launchIds;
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

  shareCreate: {
    kind: 'write',
    op: 'vault.share.create',
    families: ['user'],
    readsCore: true,
    readsOwnerOf: (input: z.infer<typeof ShareCreate>) => ({
      scope: 'workspace' as const,
      workspaceId: input.workspaceId,
    }),
    validateInput: (input: unknown) => ShareCreate.parse(input),
    bindSubject: shareSubject,
    authorize: shareAuthority,
    validateOutput: (value: unknown) => value as ShareRecord,
    answer: shareAnswer,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: z.infer<typeof ShareCreate>) => {
      const { workspaceId, userId, referenceId, shareId } = input;
      const member = membershipId(ctx.ownerTx, workspaceId, userId);
      const now = new Date();
      const ref = sharedItem(ctx.readTx, userId, referenceId, now.getTime());
      if (
        !member ||
        !ref ||
        workspaceStatus(ctx.coreTx!, workspaceId) !== 'active' ||
        !currentShareOwner(ctx.coreTx!, userId) ||
        (input.workersMayHold && !vaultReferenceWorkersMayHold(ref)) ||
        (input.expiresAt && Date.parse(input.expiresAt) <= now.getTime())
      )
        refuse('invalid_request', 'share-limits');
      ctx.tx.run(
        'INSERT INTO vault_shares (share_id,vault_reference_id,workspace_id,audience,workers_may_hold,membership_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)',
        shareId,
        referenceId,
        workspaceId,
        input.audience,
        Number(input.workersMayHold),
        member,
        now.toISOString(),
        input.expiresAt ? new Date(input.expiresAt).toISOString() : null
      );
      return shareRecord(
        ctx.tx.get<ShareRow>('SELECT * FROM vault_shares WHERE share_id=?', shareId)!,
        userId,
        'active'
      );
    },
  },
  shareRevoke: {
    kind: 'write',
    op: 'vault.share.revoke',
    families: ['user'],
    validateInput: (input: unknown) => ShareRevoke.parse(input),
    bindSubject: shareSubject,
    authorize: shareAuthority,
    validateOutput: (value: unknown) => value as ShareRecord,
    answer: shareAnswer,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: z.infer<typeof ShareRevoke>) => {
      const row = ctx.tx.get<ShareRow>(
        'SELECT * FROM vault_shares WHERE share_id=?',
        input.shareId
      );
      if (
        !row ||
        (input.referenceId && input.referenceId !== row.vault_reference_id) ||
        (input.workspaceId && input.workspaceId !== row.workspace_id)
      )
        refuse('invalid_request', 'share-missing');
      if (row.ended_at === null) {
        row.ended_at = new Date().toISOString();
        row.ended_reason = 'withdrawn';
        ctx.tx.run(
          'UPDATE vault_shares SET ended_at=?,ended_by_json=?,ended_reason=? WHERE share_id=?',
          row.ended_at,
          JSON.stringify(input.actor),
          row.ended_reason,
          input.shareId
        );
      }
      return shareRecord(row, input.userId, 'ended');
    },
  },
  shareList: {
    kind: 'read',
    op: 'vault.share.list',
    families: ['user'],
    readsCore: true,
    readsOwnerOf: (input: z.infer<typeof ShareList>) =>
      input.workspaceId ? { scope: 'workspace' as const, workspaceId: input.workspaceId } : null,
    validateInput: (input: unknown) => ShareList.parse(input),
    bindSubject: shareSubject,
    authorize: shareAuthority,
    validateOutput: (value: unknown) => value as ShareRecord[],
    handler: (ctx: StorageReadContext, input: z.infer<typeof ShareList>) =>
      ctx.tx
        .all<ShareRow>(
          'SELECT * FROM vault_shares WHERE (? IS NULL OR workspace_id=?) AND (? IS NULL OR share_id=?) ORDER BY created_at DESC,share_id',
          input.workspaceId ?? null,
          input.workspaceId ?? null,
          input.shareId ?? null,
          input.shareId ?? null
        )
        .map((row) => shareRecord(row, input.userId, shareStatus(ctx, input.userId, row))),
  },
  grantCreate: {
    kind: 'write',
    op: 'vault.grant.create',
    readsCore: true,
    readsOwnerOf: (payload: z.infer<typeof GrantCreateInputSchema>) =>
      payload.ownerScope === 'workspace' && payload.referenceOrigin?.scope === 'user'
        ? { scope: 'user' as const, userId: payload.referenceOrigin.id }
        : null,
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
            field: payload.field ?? null,
            destination: payload.destination ?? null,
            connectionId: payload.connectionId ?? null,
            shareId: payload.shareId ?? null,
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
    readsCore: true,
    readsOwnerOf: (payload: z.infer<typeof GrantNarrowInputSchema>) =>
      payload.ownerScope === 'workspace' && payload.referenceUserId
        ? { scope: 'user' as const, userId: payload.referenceUserId }
        : null,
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

  claim: {
    kind: 'write',
    op: 'vault.claim',
    families: ['core', 'workspace', 'user'],
    readsCore: true,
    readsOwnerOf: (payload: z.infer<typeof VaultClaimInputSchema>): StorageRecordOwner | null => {
      if (payload.ownerScope === 'workspace' || !payload.consumerWorkspaceId) {
        return null;
      }
      return { scope: 'workspace', workspaceId: payload.consumerWorkspaceId };
    },
    validateInput: (payload: unknown): z.infer<typeof VaultClaimInputSchema> => {
      const parsed = VaultClaimInputSchema.parse(payload);
      if (!isEntityId('vu', parsed.useId) || !isEntityId('vault', parsed.referenceId)) {
        refuse('invalid_request', 'claim-id-format', 'validate');
      }
      if (
        parsed.ownerScope === 'workspace' &&
        parsed.consumerWorkspaceId != null &&
        parsed.consumerWorkspaceId !== parsed.workspaceId
      ) {
        refuse('invalid_request', 'claim-cross-workspace', 'validate');
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof VaultClaimInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof VaultClaimInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultClaimStorageResult,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof VaultClaimInputSchema>) =>
        payload.useId,
      key: (result: VaultClaimStorageResult) => result.use.useId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof VaultClaimInputSchema>
    ): VaultClaimStorageResult => executeVaultClaimInTx(ctx, payload),
  },

  useMarkDecryptionFailed: {
    kind: 'write',
    op: 'vault.use.mark-decryption-failed',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseMarkDecryptionFailedInputSchema> =>
      UseMarkDecryptionFailedInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseMarkDecryptionFailedInputSchema>) =>
      ownerDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof UseMarkDecryptionFailedInputSchema>
    ) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as { readonly updated: boolean },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UseMarkDecryptionFailedInputSchema>
    ) => {
      const updated = ctx.tx.run(
        `UPDATE vault_use_records
         SET outcome = 'failed',
             failure_code = ?,
             holder_kind = NULL,
             holder_id = NULL,
             holder_place_json = NULL
         WHERE use_id = ? AND outcome = 'succeeded' AND delivered_at IS NULL`,
        payload.failureCode,
        payload.useId
      );
      return { updated: updated.changes > 0 };
    },
  },

  useMarkDelivered: {
    kind: 'write',
    op: 'vault.use.mark-delivered',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseMarkDeliveredInputSchema> =>
      UseMarkDeliveredInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseMarkDeliveredInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UseMarkDeliveredInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as { readonly updatedCount: number },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof UseMarkDeliveredInputSchema>) => {
      const proofJson =
        payload.deliveryProof !== undefined && payload.deliveryProof !== null
          ? JSON.stringify(payload.deliveryProof)
          : null;
      let updatedCount = 0;
      if (payload.programSession) {
        const res = ctx.tx.run(
          `UPDATE vault_use_records
           SET delivered_at = COALESCE(delivered_at, ?),
               delivery_proof_json = COALESCE(delivery_proof_json, ?)
           WHERE holder_kind = 'program'
             AND holder_id = ?
             AND connection_id = ?
             AND outcome = 'succeeded'`,
          payload.deliveredAt,
          proofJson,
          payload.programSession.sessionId,
          payload.programSession.connectionId
        );
        updatedCount += res.changes;
      }
      for (const useId of [...new Set(payload.useIds ?? [])]) {
        const res = ctx.tx.run(
          `UPDATE vault_use_records
           SET delivered_at = COALESCE(delivered_at, ?),
               delivery_proof_json = COALESCE(delivery_proof_json, ?)
           WHERE use_id = ? AND outcome = 'succeeded'`,
          payload.deliveredAt,
          proofJson,
          useId
        );
        updatedCount += res.changes;
      }
      return { updatedCount };
    },
  },

  useMarkHolderEnded: {
    kind: 'write',
    op: 'vault.use.mark-holder-ended',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseMarkHolderEndedInputSchema> => {
      const parsed = UseMarkHolderEndedInputSchema.parse(payload);
      if (
        (parsed.mode === 'use-ids' ||
          parsed.mode === 'launches' ||
          parsed.mode === 'program-session') &&
        parseHolderEndProof(parsed.proof) === null
      ) {
        refuse('invalid_request', 'holder-end-proof-unknown', 'validate');
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof UseMarkHolderEndedInputSchema>) => ownerDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof UseMarkHolderEndedInputSchema>
    ) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as MarkVaultHolderEndedResult,
    answer: {
      requested: (
        _ctx: StorageReadContext,
        payload: z.infer<typeof UseMarkHolderEndedInputSchema>
      ) => ownerDbKey(payload),
      key: (result: MarkVaultHolderEndedResult) => result.ownerKey,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UseMarkHolderEndedInputSchema>
    ): MarkVaultHolderEndedResult => {
      // Never clears `stop_requested_at`: the record preserves both the wish and the proved end.
      const ownerKey = ownerDbKey(payload);
      const endedStopWishUses: EndedStopWishUseSummary[] = [];
      const markRowEnded = (useId: string, proof: string): number => {
        const openStopWish = ctx.tx.get<{
          readonly use_id: string;
          readonly vault_reference_id: string;
          readonly owner_scope: 'server' | 'workspace' | 'user';
          readonly workspace_id: string | null;
          readonly launch_id: string | null;
        }>(
          `SELECT use_id, vault_reference_id, owner_scope, workspace_id, launch_id
           FROM vault_use_records
           WHERE use_id = ? AND ${OPEN_HOLDER_SQL} AND stop_requested_at IS NOT NULL`,
          useId
        );
        const res = ctx.tx.run(
          `UPDATE vault_use_records
           SET holder_ended_at = COALESCE(holder_ended_at, ?),
               holder_end_proof = COALESCE(holder_end_proof, ?)
           WHERE use_id = ? AND ${OPEN_HOLDER_SQL}`,
          payload.endedAt,
          proof,
          useId
        );
        if (res.changes > 0 && openStopWish) {
          endedStopWishUses.push({
            useId: openStopWish.use_id,
            vaultReferenceId: openStopWish.vault_reference_id,
            ownerScope: openStopWish.owner_scope,
            workspaceId: openStopWish.workspace_id,
            userId: payload.ownerScope === 'user' ? (payload.userId ?? null) : null,
            launchId: openStopWish.launch_id,
          });
        }
        return res.changes;
      };
      if (payload.mode === 'use-ids') {
        let endedCount = 0;
        for (const useId of [...new Set(payload.useIds)]) {
          endedCount += markRowEnded(useId, payload.proof);
        }
        return { ownerKey, endedCount, endedStopWishUses };
      }
      if (payload.mode === 'launches') {
        let endedCount = 0;
        for (const launchId of [...new Set(payload.launchIds)]) {
          const rows = ctx.tx.all<{
            readonly use_id: string;
            readonly holder_place_json: string | null;
          }>(
            `SELECT use_id, holder_place_json FROM vault_use_records
             WHERE launch_id = ? AND ${OPEN_HOLDER_SQL}`,
            launchId
          );
          for (const row of rows) {
            if (payload.sandboxIncarnationId && row.holder_place_json) {
              try {
                const place = VaultHolderPlaceSchema.parse(JSON.parse(row.holder_place_json));
                if (
                  place.kind === 'worker' &&
                  place.sandboxIncarnationId !== payload.sandboxIncarnationId
                ) {
                  continue;
                }
              } catch {
                // Unparseable place does not block release proof for the matching launch.
              }
            }
            endedCount += markRowEnded(row.use_id, payload.proof);
          }
        }
        return { ownerKey, endedCount, endedStopWishUses };
      }
      if (payload.mode === 'later-epoch') {
        // Later Epoch proves end ONLY for open Worker holders on the SAME hostId AND receiptStoreId
        // with a different physicalEpoch (`A-VLT-10`).
        const rows = ctx.tx.all<{
          readonly use_id: string;
          readonly holder_place_json: string | null;
        }>(
          `SELECT use_id, holder_place_json FROM vault_use_records
           WHERE outcome = 'succeeded'
             AND holder_kind IN ('worker', 'unknown')
             AND ${OPEN_HOLDER_SQL}
             AND holder_place_json IS NOT NULL`
        );
        let endedCount = 0;
        for (const row of rows) {
          if (!row.holder_place_json) continue;
          let place: VaultHolderPlace;
          try {
            place = VaultHolderPlaceSchema.parse(JSON.parse(row.holder_place_json));
          } catch {
            continue;
          }
          if (
            place.kind === 'worker' &&
            place.hostId === payload.hostId &&
            place.receiptStoreId === payload.receiptStoreId &&
            place.physicalEpoch !== payload.newPhysicalEpoch
          ) {
            endedCount += markRowEnded(row.use_id, 'later-epoch');
          }
        }
        return { ownerKey, endedCount, endedStopWishUses };
      }
      if (payload.mode === 'program-session') {
        const rows = ctx.tx.all<{ readonly use_id: string }>(
          `SELECT use_id FROM vault_use_records
           WHERE holder_kind = 'program'
             AND holder_id = ?
             AND connection_id = ?
             AND ${OPEN_HOLDER_SQL}`,
          payload.sessionId,
          payload.connectionId
        );
        let endedCount = 0;
        for (const row of rows) {
          endedCount += markRowEnded(row.use_id, payload.proof);
        }
        return { ownerKey, endedCount, endedStopWishUses };
      }
      // mode === 'program-place'
      const rows = ctx.tx.all<{
        readonly use_id: string;
        readonly holder_place_json: string | null;
      }>(
        `SELECT use_id, holder_place_json FROM vault_use_records
         WHERE outcome = 'succeeded'
           AND holder_kind = 'program'
           AND ${OPEN_HOLDER_SQL}
           AND holder_place_json IS NOT NULL`
      );
      let endedCount = 0;
      for (const row of rows) {
        if (!row.holder_place_json) continue;
        let place: VaultHolderPlace;
        try {
          place = VaultHolderPlaceSchema.parse(JSON.parse(row.holder_place_json));
        } catch {
          continue;
        }
        if (place.kind === 'program' && isProgramPlaceEndedByRestart(place, payload.currentPlace)) {
          endedCount += markRowEnded(row.use_id, 'place');
        }
      }
      return { ownerKey, endedCount, endedStopWishUses };
    },
  },

  connectionStore: {
    kind: 'write',
    op: 'vault.connection.store',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ConnectionStoreInputSchema> => {
      const parsed = ConnectionStoreInputSchema.parse(payload);
      const fieldIds = new Set(parsed.fields.map((f) => f.id));
      const destKeys = Object.keys(parsed.destinationsByField);
      if (destKeys.length !== fieldIds.size || destKeys.some((k) => !fieldIds.has(k))) {
        refuse('invalid_request', 'connection-destinations-mismatch', 'validate');
      }
      if (parsed.mode === 'create') {
        const grantKeys = Object.keys(parsed.grantIdsByField);
        if (grantKeys.length !== fieldIds.size || grantKeys.some((k) => !fieldIds.has(k))) {
          refuse('invalid_request', 'connection-grant-ids-mismatch', 'validate');
        }
      }
      for (const dest of Object.values(parsed.destinationsByField)) {
        try {
          normalizeDestination(dest);
        } catch (cause) {
          refuse('invalid_request', 'connection-destination-invalid', 'validate', cause);
        }
      }
      if (parsed.expiresAt !== undefined && parsed.expiresAt !== null) {
        if (!canonicalIsoOrNull(parsed.expiresAt)) {
          refuse('invalid_request', 'connection-expiry-invalid', 'validate');
        }
      }
      return parsed;
    },
    bindSubject: (payload: z.infer<typeof ConnectionStoreInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ConnectionStoreInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly reference: VaultReferenceRecord;
        readonly version: number;
        readonly grantIdsByField: Readonly<Record<string, string>>;
        readonly replacedPrior: boolean;
        readonly priorReferenceIds: readonly string[];
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ConnectionStoreInputSchema>) =>
        payload.referenceId,
      key: (result: { readonly reference: VaultReferenceRecord }) => result.reference.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof ConnectionStoreInputSchema>) => {
      const scope = ctx.scope as 'core' | 'workspace' | 'user';
      const timestamp = payload.now ?? new Date().toISOString();
      const actorJson = JSON.stringify(payload.actor);
      const normalizedByField: Record<string, string> = {};
      const uniqueDestinations: string[] = [];
      const seenDest = new Set<string>();
      for (const field of payload.fields) {
        const normalized = normalizeDestination(payload.destinationsByField[field.id]!);
        normalizedByField[field.id] = normalized;
        if (!seenDest.has(normalized)) {
          seenDest.add(normalized);
          uniqueDestinations.push(normalized);
        }
      }

      if (payload.mode === 'replace') {
        const existing = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
        if (!existing || existing.status !== 'active') {
          refuse('vault_reference_inactive', 'connection-replace-inactive');
        }
        if (existing.currentVersion !== payload.expectedVersion) {
          refuse('vault_reference_conflict', 'connection-replace-version');
        }
        if (
          existing.expiresAt != null &&
          Number.isFinite(Date.parse(existing.expiresAt)) &&
          Date.parse(existing.expiresAt) <= Date.parse(timestamp)
        ) {
          refuse('vault_reference_inactive', 'connection-replace-expired');
        }
        const activeGrants = ctx.tx.all<{
          readonly grant_id: string;
          readonly field: string | null;
          readonly destination: string | null;
        }>(
          `SELECT grant_id, field, destination FROM vault_grants
           WHERE connection_id = ? AND vault_reference_id = ? AND status = 'active'`,
          payload.connectionId,
          payload.referenceId
        );
        const grantIdsByField: Record<string, string> = {};
        for (const row of activeGrants) {
          if (row.field) grantIdsByField[row.field] = row.grant_id;
        }
        for (const field of payload.fields) {
          const matching = activeGrants.find((g) => g.field === field.id);
          if (
            !matching ||
            !matching.destination ||
            normalizeDestination(matching.destination) !== normalizedByField[field.id]
          ) {
            refuse('vault_grant_conflict', 'connection-replace-grants-changed');
          }
        }
        const nextVersion = payload.expectedVersion + 1;
        ctx.tx.run(
          `UPDATE vault_references
           SET current_version = ?,
               display_name = ?,
               destinations_json = ?,
               expires_at = ?,
               updated_at = ?
           WHERE reference_id = ? AND status = 'active' AND current_version = ?`,
          nextVersion,
          payload.displayName,
          JSON.stringify(uniqueDestinations),
          payload.expiresAt ?? null,
          timestamp,
          payload.referenceId,
          payload.expectedVersion
        );
        putMaterial(ctx.tx, payload.referenceId, nextVersion, payload.sealed, timestamp);
        const updated = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
        if (!updated) refuse('vault_reference_not_found', 'connection-replace-readback');
        return {
          reference: updated,
          version: nextVersion,
          grantIdsByField,
          replacedPrior: true,
          priorReferenceIds: [payload.referenceId],
        };
      }

      // mode === 'create': end any existing active core-connection grants & sole-use references for this connectionId.
      const priorGrants = ctx.tx.all<{
        readonly grant_id: string;
        readonly vault_reference_id: string;
      }>(
        `SELECT grant_id, vault_reference_id FROM vault_grants
         WHERE connection_id = ? AND status = 'active'`,
        payload.connectionId
      );
      const priorRefIds = [...new Set(priorGrants.map((g) => g.vault_reference_id))];
      if (payload.expectedReferenceId !== undefined || payload.expectedVersion !== undefined) {
        if (!payload.expectedReferenceId || payload.expectedVersion === undefined) {
          refuse('invalid_request', 'connection-expected-incomplete', 'validate');
        }
        if (priorRefIds.length !== 1 || priorRefIds[0] !== payload.expectedReferenceId) {
          refuse('vault_reference_conflict', 'connection-expected-reference');
        }
        const expectedExisting = readVaultReferenceInTx(
          ctx.tx,
          payload,
          payload.expectedReferenceId
        );
        if (!expectedExisting || expectedExisting.status !== 'active') {
          refuse('vault_reference_inactive', 'connection-expected-inactive');
        }
        if (expectedExisting.currentVersion !== payload.expectedVersion) {
          refuse('vault_reference_conflict', 'connection-expected-version');
        }
      }
      if (priorGrants.length > 0) {
        ctx.tx.run(
          `UPDATE vault_grants
           SET status = 'revoked',
               ended_at = COALESCE(ended_at, ?),
               ended_by_json = COALESCE(ended_by_json, ?),
               ended_reason = COALESCE(ended_reason, 'replaced')
           WHERE connection_id = ? AND status = 'active'`,
          timestamp,
          actorJson,
          payload.connectionId
        );
        for (const priorRefId of priorRefIds) {
          const remaining = ctx.tx.get<{ readonly count: number }>(
            `SELECT COUNT(*) AS count FROM vault_grants
             WHERE vault_reference_id = ? AND status = 'active'`,
            priorRefId
          );
          if ((remaining?.count ?? 0) === 0) {
            ctx.tx.run(
              `UPDATE vault_references
               SET status = 'revoked',
                   ended_at = COALESCE(ended_at, ?),
                   ended_by_json = COALESCE(ended_by_json, ?),
                   ended_reason = COALESCE(ended_reason, 'replaced'),
                   updated_at = ?
               WHERE reference_id = ? AND status = 'active'`,
              timestamp,
              actorJson,
              timestamp,
              priorRefId
            );
            deleteVaultValue(ctx.tx, priorRefId);
          }
        }
      }

      // Insert new custom item (workers_may_hold = 0, people_may_see = 0) + material + sole core-connection grants.
      ctx.tx.run(
        `INSERT INTO vault_references (
          reference_id,
          display_name,
          secret_kind,
          status,
          current_version,
          fields_json,
          workers_may_hold,
          people_may_see,
          destinations_json,
          expires_at,
          created_by_json,
          created_at,
          updated_at
        ) VALUES (?, ?, 'custom', 'active', 1, ?, 0, 0, ?, ?, ?, ?, ?)`,
        payload.referenceId,
        payload.displayName,
        JSON.stringify(payload.fields),
        JSON.stringify(uniqueDestinations),
        payload.expiresAt ?? null,
        actorJson,
        timestamp,
        timestamp
      );
      putMaterial(ctx.tx, payload.referenceId, 1, payload.sealed, timestamp);

      const refOrigin: VaultSupplyOrigin =
        scope === 'core'
          ? { scope: 'server', id: 'server', generation: 1 }
          : scope === 'workspace'
            ? { scope: 'workspace', id: payload.workspaceId!, generation: ctx.generation ?? 1 }
            : { scope: 'user', id: payload.userId!, generation: 1 };
      const lifetime = payload.ownerScope;
      const grantIdsByField: Record<string, string> = {};
      for (const field of payload.fields) {
        const grantId = payload.grantIdsByField[field.id]!;
        grantIdsByField[field.id] = grantId;
        if (scope === 'workspace') {
          ctx.tx.run(
            `INSERT INTO vault_grants (
              schema_version, grant_id, issuance, vault_reference_id,
              reference_scope, reference_owner_id, reference_generation,
              subject_summary, target_agent_id, target_launch_id, target_capability_id,
              allowed_injection_paths, lifetime, policy_decision_id, approval_id,
              status, created_at, expires_at, field, destination, connection_id, share_id
            ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, NULL, NULL, NULL, '["core-connection"]', ?, NULL, NULL, 'active', ?, ?, ?, ?, ?, NULL)`,
            writeRetainedV1({}).schemaVersion,
            grantId,
            payload.referenceId,
            refOrigin.scope,
            refOrigin.id,
            refOrigin.generation,
            `Core connection ${payload.connectionId} (${field.id})`,
            lifetime,
            timestamp,
            payload.expiresAt ?? null,
            field.id,
            normalizedByField[field.id]!,
            payload.connectionId
          );
        } else {
          ctx.tx.run(
            `INSERT INTO vault_grants (
              schema_version, grant_id, issuance, vault_reference_id,
              reference_scope, reference_owner_id, reference_generation,
              subject_summary, target_agent_id, target_launch_id, target_capability_id,
              allowed_injection_paths, lifetime, policy_decision_id, approval_id,
              status, created_at, expires_at, field, destination, connection_id
            ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, NULL, NULL, NULL, '["core-connection"]', ?, NULL, NULL, 'active', ?, ?, ?, ?, ?)`,
            writeRetainedV1({}).schemaVersion,
            grantId,
            payload.referenceId,
            refOrigin.scope,
            refOrigin.id,
            refOrigin.generation,
            `Core connection ${payload.connectionId} (${field.id})`,
            lifetime,
            timestamp,
            payload.expiresAt ?? null,
            field.id,
            normalizedByField[field.id]!,
            payload.connectionId
          );
        }
      }
      const created = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!created) refuse('vault_reference_not_found', 'connection-create-readback');
      return {
        reference: created,
        version: 1,
        grantIdsByField,
        replacedPrior: priorGrants.length > 0,
        priorReferenceIds: priorRefIds,
      };
    },
  },

  connectionRemove: {
    kind: 'write',
    op: 'vault.connection.remove',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ConnectionRemoveInputSchema> =>
      ConnectionRemoveInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ConnectionRemoveInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ConnectionRemoveInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as {
        readonly connectionId: string;
        readonly revokedGrantCount: number;
        readonly revokedReferenceIds: readonly string[];
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ConnectionRemoveInputSchema>) =>
        payload.connectionId,
      key: (result: { readonly connectionId: string }) => result.connectionId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof ConnectionRemoveInputSchema>) => {
      const timestamp = payload.now ?? new Date().toISOString();
      const actorJson = JSON.stringify(payload.actor);
      const activeGrants = ctx.tx.all<{
        readonly grant_id: string;
        readonly vault_reference_id: string;
      }>(
        `SELECT grant_id, vault_reference_id FROM vault_grants
         WHERE connection_id = ? AND status = 'active'`,
        payload.connectionId
      );
      const revokedGrants = ctx.tx.run(
        `UPDATE vault_grants
         SET status = 'revoked',
             ended_at = COALESCE(ended_at, ?),
             ended_by_json = COALESCE(ended_by_json, ?),
             ended_reason = COALESCE(ended_reason, 'withdrawn')
         WHERE connection_id = ? AND status = 'active'`,
        timestamp,
        actorJson,
        payload.connectionId
      );
      const refIds = [...new Set(activeGrants.map((g) => g.vault_reference_id))];
      const revokedReferenceIds: string[] = [];
      for (const refId of refIds) {
        const res = ctx.tx.run(
          `UPDATE vault_references
           SET status = 'revoked',
               ended_at = COALESCE(ended_at, ?),
               ended_by_json = COALESCE(ended_by_json, ?),
               ended_reason = COALESCE(ended_reason, 'withdrawn'),
               updated_at = ?
           WHERE reference_id = ? AND status = 'active'`,
          timestamp,
          actorJson,
          timestamp,
          refId
        );
        if (res.changes > 0) {
          deleteVaultValue(ctx.tx, refId);
          revokedReferenceIds.push(refId);
        }
      }
      ctx.tx.run(
        `UPDATE vault_use_records
         SET stop_requested_at = COALESCE(stop_requested_at, ?)
         WHERE connection_id = ?
           AND holder_kind = 'program'
           AND ${OPEN_HOLDER_SQL}`,
        timestamp,
        payload.connectionId
      );
      return {
        connectionId: payload.connectionId,
        revokedGrantCount: revokedGrants.changes,
        revokedReferenceIds,
      };
    },
  },

  useBackfillLegacyHolders: {
    kind: 'write',
    op: 'vault.use.backfill-legacy-holders',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseBackfillLegacyHoldersInputSchema> =>
      UseBackfillLegacyHoldersInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseBackfillLegacyHoldersInputSchema>) =>
      ownerDbKey(payload),
    authorize: (
      ctx: StorageReadContext,
      payload: z.infer<typeof UseBackfillLegacyHoldersInputSchema>
    ) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) =>
      value as { readonly markedUnknown: number; readonly placesFilled: number },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof UseBackfillLegacyHoldersInputSchema>
    ) => {
      // Mark pre-upgrade non-tool Worker uses as `holder_kind = 'unknown'`.
      // Tool calls carry `capability_call_id IS NOT NULL` and new Core-only claims carry `injection_path IS NOT NULL`.
      const marked = ctx.tx.run(
        `UPDATE vault_use_records
         SET holder_kind = 'unknown'
         WHERE outcome = 'succeeded'
           AND launch_id IS NOT NULL
           AND capability_call_id IS NULL
           AND injection_path IS NULL
           AND holder_kind IS NULL
           AND ${OPEN_HOLDER_SQL}`
      );
      let placesFilled = 0;
      if (payload.placements.length > 0) {
        const byLaunch = new Map(payload.placements.map((entry) => [entry.launchId, entry]));
        const openUnknown = ctx.tx.all<{
          readonly use_id: string;
          readonly launch_id: string;
        }>(
          `SELECT use_id, launch_id FROM vault_use_records
           WHERE outcome = 'succeeded'
             AND holder_kind = 'unknown'
             AND launch_id IS NOT NULL
             AND holder_place_json IS NULL
             AND ${OPEN_HOLDER_SQL}`
        );
        for (const row of openUnknown) {
          const match = byLaunch.get(row.launch_id);
          if (!match) continue;
          const res = ctx.tx.run(
            `UPDATE vault_use_records
             SET holder_id = COALESCE(holder_id, ?),
                 holder_place_json = ?,
                 holder_ended_at = COALESCE(holder_ended_at, ?),
                 holder_end_proof = CASE
                   WHEN holder_ended_at IS NULL AND ? IS NOT NULL THEN COALESCE(holder_end_proof, 'release')
                   ELSE holder_end_proof
                 END
             WHERE use_id = ? AND holder_place_json IS NULL`,
            match.holderId ?? row.launch_id,
            JSON.stringify(match.place),
            match.endedAt ?? null,
            match.endedAt ?? null,
            row.use_id
          );
          placesFilled += res.changes;
        }
      }
      return { markedUnknown: marked.changes, placesFilled };
    },
  },

  useGet: {
    kind: 'read',
    op: 'vault.use.get',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseGetInputSchema> =>
      UseGetInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseGetInputSchema>) => payload.dbKey,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultUseRecord | null,
    handler: (ctx: StorageReadContext, payload: z.infer<typeof UseGetInputSchema>) =>
      readVaultUseInTx(ctx.tx, payload.useId, ctx.scope as 'core' | 'workspace' | 'user'),
  },

  useList: {
    kind: 'read',
    op: 'vault.use.list',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseListInputSchema> =>
      UseListInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseListInputSchema>) => payload.dbKey,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as VaultUseRecord[],
    handler: (ctx: StorageReadContext, payload: z.infer<typeof UseListInputSchema>) => {
      const scope = ctx.scope as 'core' | 'workspace' | 'user';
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
      if (payload.planId && scope !== 'user') {
        where.push('plan_id = ?');
        params.push(payload.planId);
      }
      if (payload.receiptId && scope !== 'user') {
        where.push('receipt_id = ?');
        params.push(payload.receiptId);
      }
      if (payload.launchId) {
        where.push('launch_id = ?');
        params.push(payload.launchId);
      }
      if (payload.connectionId) {
        where.push('connection_id = ?');
        params.push(payload.connectionId);
      }
      if (payload.holderKind) {
        where.push('holder_kind = ?');
        params.push(payload.holderKind);
      }
      if (payload.outcome) {
        where.push('outcome = ?');
        params.push(payload.outcome);
      }
      if (payload.openStopWishOnly) {
        where.push(`stop_requested_at IS NOT NULL AND ${OPEN_HOLDER_SQL}`);
      }
      if (payload.openHolderOnly) {
        where.push(`outcome = 'succeeded' AND holder_kind IS NOT NULL AND ${OPEN_HOLDER_SQL}`);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = ctx.tx.all<VaultUseRow>(
        `SELECT ${useSelectColumns(scope)} FROM vault_use_records ${clause} ORDER BY used_at ASC, use_id ASC`,
        ...params
      );
      return rows.map(mapVaultUseRow);
    },
  },

  useStopWish: {
    kind: 'write',
    op: 'vault.use.stop-wish',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof UseStopWishInputSchema> =>
      UseStopWishInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof UseStopWishInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UseStopWishInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: z.infer<typeof UseStopWishInputSchema>) => {
      if (payload.action === 'mark-plan-launch') {
        if (ctx.scope === 'user') return { markedCount: 0 };
        const result = ctx.tx.run(
          `UPDATE vault_use_records
           SET stop_requested_at = COALESCE(stop_requested_at, ?)
           WHERE plan_id = ? AND launch_id = ? AND outcome = 'succeeded' AND ${OPEN_HOLDER_SQL}`,
          payload.requestedAt,
          payload.planId,
          payload.launchId
        );
        return { markedCount: result.changes };
      }
      if (payload.action === 'mark-use-ids') {
        let markedCount = 0;
        for (const useId of [...new Set(payload.useIds)]) {
          const res = ctx.tx.run(
            `UPDATE vault_use_records
             SET stop_requested_at = COALESCE(stop_requested_at, ?)
             WHERE use_id = ? AND outcome = 'succeeded' AND ${OPEN_HOLDER_SQL}`,
            payload.requestedAt,
            useId
          );
          markedCount += res.changes;
        }
        return { markedCount };
      }
      if (payload.action === 'mark-reference') {
        const { markedCount } = markReferenceStopWishesInTx(
          ctx.tx,
          ctx.scope as 'core' | 'workspace' | 'user',
          {
            referenceId: payload.referenceId,
            requestedAt: payload.requestedAt,
            excludePlans: payload.excludePlans,
            openLaunchIds: payload.openLaunchIds,
            markUsedAtOrAfter: payload.markUsedAtOrAfter,
          }
        );
        return { markedCount };
      }
      // Preserves `stop_requested_at`: settling a proved stop requires an explicit positive proof.
      const uniqueUseIds = [...new Set(payload.useIds)];
      const endedAt = payload.endedAt ?? new Date().toISOString();
      const proof = payload.proof;
      if (parseHolderEndProof(proof) === null) {
        refuse('invalid_request', 'holder-end-proof-unknown', 'validate');
      }
      const updated = ctx.tx.run(
        `UPDATE vault_use_records
         SET holder_ended_at = COALESCE(holder_ended_at, ?),
             holder_end_proof = COALESCE(holder_end_proof, ?)
         WHERE stop_requested_at IS NOT NULL
           AND ${OPEN_HOLDER_SQL}
           AND use_id IN (SELECT value FROM json_each(?))`,
        endedAt,
        proof,
        JSON.stringify(uniqueUseIds)
      );
      return { clearedCount: updated.changes };
    },
  },

  useCreate: {
    kind: 'write',
    op: 'vault.use.create',
    families: ['core', 'workspace', 'user'],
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
    bindSubject: (payload: z.infer<typeof UseCreateInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof UseCreateInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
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
      const scope = ctx.scope as 'core' | 'workspace' | 'user';
      const existing = readVaultUseInTx(ctx.tx, payload.useId, scope);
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
      const inserted = insertVaultUseRowInTx(ctx.tx, scope, {
        useId: payload.useId,
        ownerScope: payload.ownerScope,
        workspaceId: payload.workspaceId ?? null,
        vaultReferenceId: payload.vaultReferenceId,
        materialVersion: payload.materialVersion ?? null,
        resolvingPath: payload.resolvingPath,
        grantId: payload.grantId ?? null,
        planId: payload.planId ?? null,
        receiptId: payload.receiptId ?? null,
        launchId: payload.launchId ?? null,
        capabilityCallId: payload.capabilityCallId ?? null,
        outcome: payload.outcome,
        failureCode: payload.failureCode ?? null,
        auditEventId: payload.auditEventId ?? null,
        usedAt: payload.usedAt,
        stopRequestedAt: payload.stopRequestedAt ?? null,
        consumerWorkspaceId: payload.consumerWorkspaceId ?? null,
        shareId: payload.shareId ?? null,
        field: payload.field ?? null,
        injectionPath: payload.injectionPath ?? null,
        target: payload.target ?? null,
        connectionId: payload.connectionId ?? null,
        holderKind: payload.holderKind ?? null,
        holderId: payload.holderId ?? null,
        holderPlace: payload.holderPlace ?? null,
        deliveredAt: payload.deliveredAt ?? null,
        deliveryProof: payload.deliveryProof ?? null,
        valueExpiresAt: payload.valueExpiresAt ?? null,
        holderEndedAt: payload.holderEndedAt ?? null,
        holderEndProof: payload.holderEndProof ?? null,
      });
      if (inserted.changes !== 1) {
        refuse('vault_use_conflict', 'use-insert-conflict');
      }
      if (payload.audit) {
        const base = payload.audit as PreparedAuditEvent;
        appendAuditEvent(ctx.tx, scope === 'user' ? { ...base, workspaceId: null } : base);
      }
      const stored = readVaultUseInTx(ctx.tx, payload.useId, scope);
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

/** Non-secret eligibility result for one server provider Vault item, matching claim rules. */
export type ServerProviderVaultEligibilityResult =
  | { readonly authorized: true }
  | {
      readonly authorized: false;
      readonly code:
        | 'backend-unavailable'
        | 'reference-not-found'
        | 'reference-revoked'
        | 'reference-expired'
        | 'field-invalid'
        | 'field-type-unsupported'
        | 'destination-mismatch'
        | 'restore-confirmation-required';
    };

/**
 * Checks non-secret server provider item eligibility (restore confirmation, status, expiry,
 * field selection, material version, destination) in one Core read transaction without opening
 * values or writing a use. Live calls omit `now` so expiry is judged inside the storage handler.
 */
export async function checkServerProviderVaultEligibilityOffMain(
  dataRoot: string,
  input: {
    readonly referenceId: string;
    readonly destination?: string | undefined;
    readonly now?: string | undefined;
  }
): Promise<ServerProviderVaultEligibilityResult> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.providerMetadataCheck, {
    referenceId: input.referenceId,
    ...(input.destination ? { destination: input.destination } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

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
        ...(input.fields !== undefined ? { fields: [...input.fields] } : {}),
        ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
        ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
        ...(input.destinations !== undefined
          ? { destinations: input.destinations === null ? null : [...input.destinations] }
          : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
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
    readonly actor?: ActorRef | undefined;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly workersMayHold?: boolean | undefined;
    readonly peopleMaySee?: boolean | undefined;
    readonly destinations?: readonly string[] | null | undefined;
    readonly expiresAt?: string | null | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
    readonly onEndingDispatchFailed?: (() => void) | undefined;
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
  let value: VaultReferenceRecord;
  try {
    ({ value } = await decidedWrite(
      () =>
        getCoreStorageClient(dataRoot).write(target, vaultOps.referenceAdvance, {
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
          ownerScope: owner.ownerScope,
          ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
          ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
          referenceId: input.referenceId,
          currentVersion: input.currentVersion,
          expectedWriterGeneration: input.expectedWriterGeneration,
          sealed: input.sealed,
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(input.destinations !== undefined
            ? { destinations: input.destinations === null ? null : [...input.destinations] }
            : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          ...(nowStr !== undefined ? { now: nowStr } : {}),
          ...(input.audit !== undefined ? { audit: input.audit } : {}),
        }),
      async () => {
        const item = await readVaultItem(dataRoot, owner, input.referenceId);
        const reference = committedReference(item, input.currentVersion, input.sealed);
        return reference && { value: reference };
      }
    ));
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      const dispatch = await notifyVaultEnding(dataRoot, {
        kind: 'reference-replaced',
        owner,
        referenceId: input.referenceId,
        outcome: 'unknown',
      });
      if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
    }
    throw error;
  }
  const dispatch = await notifyVaultEnding(dataRoot, {
    kind: 'reference-replaced',
    owner,
    referenceId: input.referenceId,
    outcome: 'stored',
  });
  if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
  return value;
}

export async function editVaultReferenceOffMain(
  dataRoot: string,
  input: {
    readonly owner: VaultOwnerScopeTarget;
    readonly actor: ActorRef;
    readonly referenceId: string;
    readonly displayName?: string | undefined;
    readonly workersMayHold?: boolean | undefined;
    readonly peopleMaySee?: boolean | undefined;
    readonly destinations?: readonly string[] | null | undefined;
    readonly expiresAt?: string | null | undefined;
    readonly now?: string | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
    readonly onEndingDispatchFailed?: (() => void) | undefined;
  }
): Promise<VaultReferenceRecord> {
  const target = await resolveVaultTarget(dataRoot, input.owner, 'write');
  const narrowsLimits =
    input.workersMayHold !== undefined ||
    input.peopleMaySee !== undefined ||
    input.destinations !== undefined ||
    input.expiresAt !== undefined;
  let value: VaultReferenceRecord;
  try {
    ({ value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.referenceEdit, {
      ownerScope: input.owner.ownerScope,
      ...(input.owner.workspaceId !== undefined ? { workspaceId: input.owner.workspaceId } : {}),
      ...(input.owner.userId !== undefined ? { userId: input.owner.userId } : {}),
      actor: input.actor,
      referenceId: input.referenceId,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
      ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
      ...(input.destinations !== undefined
        ? { destinations: input.destinations === null ? null : [...input.destinations] }
        : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.audit !== undefined ? { audit: input.audit } : {}),
    }));
  } catch (error) {
    if (narrowsLimits && error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      const dispatch = await notifyVaultEnding(dataRoot, {
        kind: 'reference-narrowed',
        owner: input.owner,
        referenceId: input.referenceId,
        outcome: 'unknown',
      });
      if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
    }
    throw error;
  }
  if (narrowsLimits) {
    const dispatch = await notifyVaultEnding(dataRoot, {
      kind: 'reference-narrowed',
      owner: input.owner,
      referenceId: input.referenceId,
      outcome: 'stored',
    });
    if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
  }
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
    readonly onEndingDispatchFailed?: (() => void) | undefined;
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
  let value: {
    readonly reference: VaultReferenceRecord;
    readonly revokedGrantIds: readonly string[];
    readonly origin: VaultSupplyOrigin;
  };
  try {
    ({ value } = await decidedWrite(
      () => writeRevoke(true),
      async () =>
        (await getVaultReferenceOffMain(dataRoot, owner, input.referenceId))?.status === 'revoked'
          ? // It is stored with its record. The same write again only tells what follows from it.
            writeRevoke(false)
          : null
    ));
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      const dispatch = await notifyVaultEnding(dataRoot, {
        kind: 'reference-ended',
        owner,
        referenceId: input.referenceId,
        outcome: 'unknown',
      });
      if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
    }
    throw error;
  }
  const dispatch = await notifyVaultEnding(dataRoot, {
    kind: 'reference-ended',
    owner,
    referenceId: input.referenceId,
    outcome: 'stored',
  });
  if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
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

export async function createVaultShareOffMain(
  dataRoot: string,
  input: z.infer<typeof ShareCreate>
) {
  const client = getCoreStorageClient(dataRoot);
  const target = userTarget(dataRoot, input.userId);
  const { value } = await decidedWrite(
    () => client.write(target, vaultOps.shareCreate, input),
    async () => {
      const [stored] = await client.read(target, vaultOps.shareList, {
        userId: input.userId,
        shareId: input.shareId,
        workspaceId: input.workspaceId,
      });
      return stored ? { value: stored } : null;
    }
  );
  return value;
}
export async function revokeVaultShareOffMain(
  dataRoot: string,
  input: z.infer<typeof ShareRevoke>
) {
  const client = getCoreStorageClient(dataRoot);
  const target = userTarget(dataRoot, input.userId);
  const { value } = await decidedWrite(
    () => client.write(target, vaultOps.shareRevoke, input),
    async () => {
      const [stored] = await client.read(target, vaultOps.shareList, {
        userId: input.userId,
        shareId: input.shareId,
      });
      return stored?.endedAt ? { value: stored } : null;
    }
  );
  return value;
}

/** The User inventory survives an unreadable Workspace. Only a checked membership yields active consent. */
export async function listVaultSharesOffMain(
  dataRoot: string,
  userId: string,
  workspaceId?: string
): Promise<ShareRecord[]> {
  const client = getCoreStorageClient(dataRoot);
  const target = userTarget(dataRoot, userId);
  const read = (id?: string) =>
    client.read(target, vaultOps.shareList, { userId, workspaceId: id });
  if (workspaceId) return read(workspaceId);
  const items = await read();
  const checked = new Map<string, ShareRecord>();
  for (const id of new Set(
    items.filter((item) => item.status === 'unavailable').map((item) => item.workspaceId)
  )) {
    for (const row of await read(id).catch(() => [])) checked.set(row.shareId, row);
  }
  return items.map((row) => checked.get(row.shareId) ?? row);
}

/** A Workspace owns its grant. The recorded item owner stores the value and every use. */
export function grantedItemOwner(grant: VaultGrantRecord): VaultOwnerScopeTarget {
  if (grant.ownerScope === 'workspace')
    return grant.referenceUserId
      ? { ownerScope: 'user', userId: grant.referenceUserId }
      : { ownerScope: 'workspace', workspaceId: grant.workspaceId };
  return grant.ownerScope === 'server'
    ? { ownerScope: 'server' }
    : { ownerScope: 'user', userId: grant.userId };
}

export async function isGrantShareCurrentOffMain(
  dataRoot: string,
  grant: VaultGrantRecord,
  responsibleUserId?: string | null
): Promise<boolean> {
  if (grant.ownerScope !== 'workspace' || (!grant.shareId && !grant.referenceUserId)) return true;
  if (!grant.shareId || !grant.workspaceId || !grant.referenceUserId) return false;
  const [share] = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, grant.referenceUserId),
    vaultOps.shareList,
    {
      userId: grant.referenceUserId,
      workspaceId: grant.workspaceId,
      shareId: grant.shareId,
    }
  );
  return (
    share?.status === 'active' &&
    share.referenceId === grant.vaultReferenceId &&
    (responsibleUserId === undefined ||
      share.audience === 'workspace' ||
      responsibleUserId === share.userId)
  );
}

/** Check live consent during preparation and again before delivery. The claim repeats the check in storage. */
export async function getGrantedReferenceOffMain(
  dataRoot: string,
  grant: VaultGrantRecord,
  responsibleUserId?: string | null
): Promise<VaultReferenceRecord | null> {
  if (!(await isGrantShareCurrentOffMain(dataRoot, grant, responsibleUserId))) return null;
  return getVaultReferenceOffMain(dataRoot, grantedItemOwner(grant), grant.vaultReferenceId);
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
        ...(input.field !== undefined ? { field: input.field } : {}),
        ...(input.destination !== undefined ? { destination: input.destination } : {}),
        ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
        ...(input.shareId !== undefined ? { shareId: input.shareId } : {}),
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
    readonly onEndingDispatchFailed?: (() => void) | undefined;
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
  let value: { readonly grant: VaultGrantRecord; readonly origin: VaultSupplyOrigin };
  try {
    ({ value } = await decidedWrite(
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
    ));
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      const dispatch = await notifyVaultEnding(dataRoot, {
        kind: 'grant-ended',
        owner,
        grantId: input.grantId,
        outcome: 'unknown',
      });
      if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
    }
    throw error;
  }
  const dispatch = await notifyVaultEnding(dataRoot, {
    kind: 'grant-ended',
    owner,
    grantId: input.grantId,
    referenceId: value.grant.vaultReferenceId,
    connectionId: value.grant.connectionId ?? null,
    outcome: 'stored',
  });
  if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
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
    readonly onEndingDispatchFailed?: (() => void) | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<{ revokedGrant: VaultGrantRecord; grant: VaultGrantRecord }> {
  const sourceGrant = input.owner
    ? await getVaultGrantOffMain(dataRoot, input.owner, input.grantId)
    : await findVaultGrantOffMain(dataRoot, input.grantId);
  if (!sourceGrant) throw new VaultGrantNarrowingError(409);
  let referenceUserId: string | undefined;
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
    if (crossRef?.ownerScope === 'user' && crossRef.userId) referenceUserId = crossRef.userId;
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
      ...(referenceUserId ? { referenceUserId } : {}),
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
    let value: {
      readonly revokedGrant: VaultGrantRecord;
      readonly grant: VaultGrantRecord;
      readonly origin: VaultSupplyOrigin;
    };
    try {
      ({ value } = await decidedWrite(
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
      ));
    } catch (error) {
      if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
        const dispatch = await notifyVaultEnding(dataRoot, {
          kind: 'grant-ended',
          owner: sourceGrant,
          grantId: input.grantId,
          referenceId: sourceGrant.vaultReferenceId,
          connectionId: sourceGrant.connectionId ?? null,
          outcome: 'unknown',
        });
        if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
      }
      throw error;
    }
    const dispatch = await notifyVaultEnding(dataRoot, {
      kind: 'grant-ended',
      owner: sourceGrant,
      grantId: input.grantId,
      referenceId: sourceGrant.vaultReferenceId,
      connectionId: sourceGrant.connectionId ?? null,
      outcome: 'stored',
    });
    if (dispatch.failedOrTimedOut) input.onEndingDispatchFailed?.();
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
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.destination !== undefined ? { destination: input.destination } : {}),
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    ...(input.shareId !== undefined ? { shareId: input.shareId } : {}),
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
    readonly onEndingDispatchFailed?: (() => void) | undefined;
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
    let value: { revokedGrant: VaultGrantRecord; grant: VaultGrantRecord };
    let replayed: boolean;
    try {
      ({ value, replayed } = await decidedWrite<{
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
      ));
    } catch (error) {
      if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
        const dispatch = await notifyVaultEnding(dataRoot, {
          kind: 'grant-ended',
          owner: sourceGrant,
          grantId: input.grantId,
          referenceId: sourceGrant.vaultReferenceId,
          connectionId: sourceGrant.connectionId ?? null,
          outcome: 'unknown',
        });
        if (!dispatch.allConfirmed) {
          input.onEndingDispatchFailed?.();
        }
      }
      throw error;
    }
    const dispatch = await notifyVaultEnding(dataRoot, {
      kind: 'grant-ended',
      owner: sourceGrant,
      grantId: input.grantId,
      referenceId: sourceGrant.vaultReferenceId,
      connectionId: sourceGrant.connectionId ?? null,
      outcome: 'stored',
    });
    if (!dispatch.allConfirmed) {
      input.onEndingDispatchFailed?.();
    }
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

export type VaultClaimMaterialInput = Omit<z.infer<typeof VaultClaimInputSchema>, 'now'> & {
  readonly now?: string | undefined;
};

/** Executes the single-step `vault.claim` storage write operation on the serialized storage thread. */
export async function claimVaultMaterialOffMain(
  dataRoot: string,
  input: VaultClaimMaterialInput
): Promise<VaultClaimStorageResult> {
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.claim, input);
  return value;
}

/** Stamps a failed post-claim decryption (for example Vault locked right after claim) on the use record. */
export async function markVaultUseDecryptionFailedOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  useId: string,
  failureCode: string
): Promise<{ readonly updated: boolean }> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    vaultOps.useMarkDecryptionFailed,
    {
      ownerScope: owner.ownerScope,
      ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
      ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
      useId,
      failureCode,
    }
  );
  return value;
}

/** Records arrival (`delivered_at` + optional proof) on succeeded `vault_use_records` rows. */
export async function markVaultUseDeliveredOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input: {
    readonly useIds: readonly string[];
    readonly deliveredAt?: string;
    readonly deliveryProof?: Readonly<Record<string, unknown>> | null;
  }
): Promise<{ readonly updatedCount: number }> {
  if (input.useIds.length === 0) return { updatedCount: 0 };
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useMarkDelivered, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    useIds: [...input.useIds],
    deliveredAt: input.deliveredAt ?? new Date().toISOString(),
    ...(input.deliveryProof !== undefined ? { deliveryProof: input.deliveryProof } : {}),
  });
  return value;
}

export interface EndedStopWishUseSummary {
  readonly useId: string;
  readonly vaultReferenceId: string;
  readonly ownerScope: 'server' | 'workspace' | 'user';
  readonly workspaceId: string | null;
  readonly userId: string | null;
  readonly launchId: string | null;
}

export interface MarkVaultHolderEndedResult {
  readonly ownerKey: string;
  readonly endedCount: number;
  readonly endedStopWishUses: readonly EndedStopWishUseSummary[];
}

/** Records a proved or declared holder end without clearing `stop_requested_at`. */
export async function markVaultHolderEndedOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input:
    | {
        readonly mode: 'use-ids';
        readonly useIds: readonly string[];
        readonly endedAt?: string;
        readonly proof: VaultHolderEndProof;
      }
    | {
        readonly mode: 'launches';
        readonly launchIds: readonly string[];
        readonly sandboxIncarnationId?: string;
        readonly endedAt?: string;
        readonly proof: VaultHolderEndProof;
      }
    | {
        readonly mode: 'later-epoch';
        readonly hostId: string;
        readonly receiptStoreId: string;
        readonly newPhysicalEpoch: string;
        readonly endedAt?: string;
      }
    | {
        readonly mode: 'program-place';
        readonly currentPlace: z.infer<typeof ProgramHolderPlaceSchema>;
        readonly endedAt?: string;
      }
): Promise<MarkVaultHolderEndedResult> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const base = {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    endedAt: input.endedAt ?? new Date().toISOString(),
  };
  const payload =
    input.mode === 'use-ids'
      ? {
          ...base,
          mode: 'use-ids' as const,
          useIds: [...input.useIds],
          proof: encodeHolderEndProof(input.proof),
        }
      : input.mode === 'launches'
        ? {
            ...base,
            mode: 'launches' as const,
            launchIds: [...input.launchIds],
            ...(input.sandboxIncarnationId !== undefined
              ? { sandboxIncarnationId: input.sandboxIncarnationId }
              : {}),
            proof: encodeHolderEndProof(input.proof),
          }
        : input.mode === 'later-epoch'
          ? {
              ...base,
              mode: 'later-epoch' as const,
              hostId: input.hostId,
              receiptStoreId: input.receiptStoreId,
              newPhysicalEpoch: input.newPhysicalEpoch,
            }
          : {
              ...base,
              mode: 'program-place' as const,
              currentPlace: input.currentPlace,
            };
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    vaultOps.useMarkHolderEnded,
    payload
  );
  return value;
}

/** Backfills pre-upgrade non-tool Worker uses with `holder_kind = 'unknown'` and Sandbox place facts. */
export async function backfillLegacyWorkerHoldersOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  placements: readonly z.infer<typeof LegacyWorkerPlacementEntrySchema>[]
): Promise<{ readonly markedUnknown: number; readonly placesFilled: number }> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    vaultOps.useBackfillLegacyHolders,
    {
      ownerScope: owner.ownerScope,
      ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
      ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
      placements: [...placements],
    }
  );
  return value;
}

export async function getVaultUseRecordOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  useId: string
): Promise<VaultUseRecord | null> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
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
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId?: string | null;
    readonly userId?: string | null;
    readonly planId: string;
    readonly launchId: string;
    readonly requestedAt?: string;
  }
): Promise<{ readonly markedCount: number }> {
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'mark-plan-launch',
    ownerScope: input.ownerScope,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
    planId: input.planId,
    launchId: input.launchId,
    requestedAt: input.requestedAt ?? new Date().toISOString(),
  });
  return value as { readonly markedCount: number };
}

/** Marks an open emergency stop wish on exact `vault_use_records` rows (`vault.binding-revoke`). */
export async function markUseIdsStopRequestedOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  useIds: readonly string[],
  requestedAt?: string
): Promise<{ readonly markedCount: number }> {
  if (useIds.length === 0) return { markedCount: 0 };
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'mark-use-ids',
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId ? { userId: owner.userId } : {}),
    useIds: [...useIds],
    requestedAt: requestedAt ?? new Date().toISOString(),
  });
  return value as { readonly markedCount: number };
}

/** Marks an open emergency stop wish on value-bearing Vault use rows for a secret in one owner database. */
export async function markReferenceStopRequestedOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input: {
    readonly referenceId: string;
    readonly requestedAt?: string;
    readonly excludePlans?: readonly { readonly planId: string; readonly grantId: string }[];
    readonly openLaunchIds?: readonly string[];
    readonly markUsedAtOrAfter?: string;
  }
): Promise<{ readonly markedCount: number }> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'mark-reference',
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId ? { userId: owner.userId } : {}),
    referenceId: input.referenceId,
    requestedAt: input.requestedAt ?? new Date().toISOString(),
    ...(input.excludePlans ? { excludePlans: [...input.excludePlans] } : {}),
    ...(input.openLaunchIds ? { openLaunchIds: [...input.openLaunchIds] } : {}),
    ...(input.markUsedAtOrAfter ? { markUsedAtOrAfter: input.markUsedAtOrAfter } : {}),
  });
  return value as { readonly markedCount: number };
}

/**
 * Records proved holder end on exact stop-requested `use_id` rows in one owner database without
 * clearing `stop_requested_at`. Requires an explicit positive end proof.
 */
export async function clearStopRequestedUsesOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  useIds: readonly string[],
  options: {
    readonly endedAt?: string;
    readonly proof: VaultHolderEndProof;
  }
): Promise<{ readonly clearedCount: number }> {
  if (useIds.length === 0) return { clearedCount: 0 };
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useStopWish, {
    action: 'clear-use-ids',
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId ? { userId: owner.userId } : {}),
    useIds: [...new Set(useIds)],
    ...(options.endedAt ? { endedAt: options.endedAt } : {}),
    proof: encodeHolderEndProof(options.proof),
  });
  return value as { readonly clearedCount: number };
}

/** Store whose open emergency stop wishes could not be read during a scan. */
export interface UnreadStopWishStore {
  readonly storeKey: string;
  readonly workspaceId: string | null;
  readonly error: unknown;
}

/** Lists every open stop wish (`stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`) across Core, Workspaces, and existing User DBs. */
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
    const homes = await listVaultHomesOffMain(dataRoot, true);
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
    for (const userId of homes.userIds) {
      try {
        uses.push(
          ...(await listVaultUseRecordsOffMain(
            dataRoot,
            { ownerScope: 'user', userId },
            { openStopWishOnly: true }
          ))
        );
      } catch (error) {
        unread.push({ storeKey: `user:${userId}`, workspaceId: null, error });
      }
    }
  } catch (error) {
    unread.push({ storeKey: 'workspaces', workspaceId: null, error });
  }
  return { uses, unread };
}

/** Returns whether a launch currently has an open emergency stop wish recorded in its Workspace, User, or Core DB. */
export async function hasOpenStopRequestForLaunchOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId?: string | null;
    readonly userId?: string | null;
    readonly launchId: string;
  }
): Promise<boolean> {
  if (input.workspaceId) {
    const workspaceUses = await listVaultUseRecordsOffMain(
      dataRoot,
      { ownerScope: 'workspace', workspaceId: input.workspaceId },
      { launchId: input.launchId, openStopWishOnly: true }
    );
    if (workspaceUses.length > 0) return true;
  }
  if (input.userId) {
    const userUses = await listVaultUseRecordsOffMain(
      dataRoot,
      { ownerScope: 'user', userId: input.userId },
      { launchId: input.launchId, openStopWishOnly: true }
    );
    if (userUses.length > 0) return true;
  }
  const coreUses = await listVaultUseRecordsOffMain(
    dataRoot,
    { ownerScope: 'server' },
    { launchId: input.launchId, openStopWishOnly: true }
  );
  return coreUses.length > 0;
}

function isUnreconciledWorkerHolderUse(row: VaultUseRecord): boolean {
  if (row.outcome !== 'succeeded') return false;
  if (row.holderEndedAt != null || row.holderEndProof != null) return false;
  if (
    row.resolvingPath === 'admin' ||
    row.resolvingPath === 'provider' ||
    row.resolvingPath === 'person'
  ) {
    return false;
  }
  if (row.holderKind === 'program') return false;
  if (row.holderKind === 'worker' || row.holderKind === 'unknown') return true;
  if (row.launchId === null) return false;
  if (row.injectionPath !== null && row.injectionPath !== undefined) {
    return handsOutSecretValue(row.injectionPath);
  }
  return row.capabilityCallId === null;
}

/** Uses stay with the item, including after consent ends. A Workspace can see only its own deliveries. */
export async function listWorkspaceWorkerUsesOffMain(
  dataRoot: string,
  workspaceId: string,
  filter: { launchId: string } | { useId: string }
): Promise<VaultUseRecord[]> {
  const local = { ownerScope: 'workspace', workspaceId } as const;
  const read = async (owner: VaultOwnerScopeTarget) => {
    if ('launchId' in filter)
      return listVaultUseRecordsOffMain(dataRoot, owner, {
        launchId: filter.launchId,
        outcome: 'succeeded',
      });
    const row = await getVaultUseRecordOffMain(dataRoot, owner, filter.useId);
    return row?.outcome === 'succeeded' && row.holderEndProof !== 'not-followed' ? [row] : [];
  };
  const uses = await read(local);
  if ('useId' in filter && uses.length) return uses;
  const grants = await listVaultGrantsOffMain(dataRoot, local, { onlyTarget: true });
  const shared = new Map(
    grants.filter((g) => g.referenceUserId && g.shareId).map((g) => [g.grantId, g])
  );
  for (const userId of new Set([...shared.values()].map((g) => g.referenceUserId!))) {
    for (const use of await read({ ownerScope: 'user', userId })) {
      if (use.consumerWorkspaceId !== workspaceId || !use.grantId) continue;
      const grant = shared.get(use.grantId);
      if (
        grant?.referenceUserId === userId &&
        grant.shareId === use.shareId &&
        grant.vaultReferenceId === use.vaultReferenceId
      )
        uses.push({ ...use, userId });
    }
  }
  return uses;
}

export async function listVaultUseRecordsOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  filter?: {
    readonly vaultReferenceId?: string;
    readonly grantId?: string;
    readonly planId?: string;
    readonly receiptId?: string;
    readonly launchId?: string;
    readonly connectionId?: string;
    readonly holderKind?: 'worker' | 'program' | 'unknown';
    readonly outcome?: 'succeeded' | 'failed' | 'denied';
    readonly openStopWishOnly?: boolean;
    readonly openHolderOnly?: boolean;
  }
): Promise<VaultUseRecord[]> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  const rawRows = await getCoreStorageClient(dataRoot).read(target, vaultOps.useList, {
    ...(filter ?? {}),
    dbKey: target.dbKey,
  });
  const rows =
    owner.ownerScope === 'user' && owner.userId
      ? rawRows.map((row) => ({ ...row, userId: owner.userId }))
      : rawRows;

  // Reconcile missed proved Worker holder ends on normal reads from retained NanoHost release
  // or later-epoch proofs (e.g. interruption between complete-stop and Vault write). Stop-wish
  // scans (`openStopWishOnly`) settle through `settleProvedStopWishesOffMain` with delayed audit.
  if (!filter?.openStopWishOnly) {
    const candidates = rows.filter(
      (row) => row.stopRequestedAt == null && isUnreconciledWorkerHolderUse(row)
    );
    if (candidates.length > 0) {
      const queries: WorkerHolderEndProofQuery[] = candidates.map((row) => {
        const place = row.holderPlace?.kind === 'worker' ? row.holderPlace : null;
        return {
          key: row.useId,
          launchId: row.launchId ?? null,
          sandboxIncarnationId: place?.sandboxIncarnationId ?? null,
          hostId: place?.hostId ?? null,
          receiptStoreId: place?.receiptStoreId ?? null,
          physicalEpoch: place?.physicalEpoch ?? null,
        };
      });
      let proved: ReadonlyMap<
        string,
        { readonly proof: 'release' | 'later-epoch'; readonly endedAt: string }
      > = new Map();
      try {
        proved = await readWorkerHolderEndProofsOffMain(dataRoot, queries);
      } catch {
        return rows;
      }
      if (proved.size > 0) {
        const grouped = new Map<
          string,
          {
            readonly proof: 'release' | 'later-epoch';
            readonly endedAt: string;
            readonly useIds: string[];
          }
        >();
        for (const [useId, end] of proved) {
          const groupKey = `${end.proof}\0${end.endedAt}`;
          let entry = grouped.get(groupKey);
          if (!entry) {
            entry = { proof: end.proof, endedAt: end.endedAt, useIds: [] };
            grouped.set(groupKey, entry);
          }
          entry.useIds.push(useId);
        }
        const persisted = new Map<
          string,
          { readonly proof: 'release' | 'later-epoch'; readonly endedAt: string }
        >();
        for (const { proof, endedAt, useIds } of grouped.values()) {
          try {
            await markVaultHolderEndedOffMain(dataRoot, owner, {
              mode: 'use-ids',
              useIds,
              endedAt,
              proof: { kind: proof },
            });
            for (const useId of useIds) persisted.set(useId, { proof, endedAt });
          } catch {
            // Read-only or temporarily unavailable owner DB: keep row unclosed rather than diverging from disk.
          }
        }
        if (persisted.size > 0) {
          const reconciled = rows.map((row) => {
            const hit = persisted.get(row.useId);
            return hit ? { ...row, holderEndedAt: hit.endedAt, holderEndProof: hit.proof } : row;
          });
          return filter?.openHolderOnly ? reconciled.filter(isHolderOpenHere) : reconciled;
        }
      }
    }
  }

  return rows;
}

export async function createVaultUseRecordOffMain(
  dataRoot: string,
  input: CreateVaultUseRecordInput & {
    readonly userId?: string | null;
    readonly audit?: PreparedAuditEvent | undefined;
  }
): Promise<VaultUseRecord> {
  const target = await resolveVaultTarget(dataRoot, input, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useCreate, {
    useId: input.useId,
    ownerScope: input.ownerScope,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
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
    ...(input.consumerWorkspaceId !== undefined
      ? { consumerWorkspaceId: input.consumerWorkspaceId }
      : {}),
    ...(input.shareId !== undefined ? { shareId: input.shareId } : {}),
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.injectionPath !== undefined ? { injectionPath: input.injectionPath } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    ...(input.holderKind !== undefined ? { holderKind: input.holderKind } : {}),
    ...(input.holderId !== undefined ? { holderId: input.holderId } : {}),
    ...(input.holderPlace !== undefined ? { holderPlace: input.holderPlace } : {}),
    ...(input.deliveredAt !== undefined ? { deliveredAt: input.deliveredAt } : {}),
    ...(input.deliveryProof !== undefined ? { deliveryProof: input.deliveryProof } : {}),
    ...(input.valueExpiresAt !== undefined ? { valueExpiresAt: input.valueExpiresAt } : {}),
    ...(input.holderEndedAt !== undefined ? { holderEndedAt: input.holderEndedAt } : {}),
    ...(input.holderEndProof !== undefined ? { holderEndProof: input.holderEndProof } : {}),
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
  try {
    await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.supplySealWorkspace, {
      workspaceId,
      ...(now !== undefined ? { now } : {}),
    });
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      await notifyVaultEnding(dataRoot, {
        kind: 'workspace-closed',
        workspaceId,
        reason: 'deleted',
        outcome: 'unknown',
      });
    }
    throw error;
  }
  await notifyVaultEnding(dataRoot, {
    kind: 'workspace-closed',
    workspaceId,
    reason: 'deleted',
    outcome: 'stored',
  });
}

/** Stores or replaces a connection's secret item and `core-connection` grant(s) atomically. */
export async function storeConnectionSecretOffMain(
  dataRoot: string,
  input: z.infer<typeof ConnectionStoreInputSchema>
): Promise<{
  readonly reference: VaultReferenceRecord;
  readonly version: number;
  readonly grantIdsByField: Readonly<Record<string, string>>;
  readonly replacedPrior: boolean;
  readonly endingDispatchUnproved: boolean;
}> {
  const owner: VaultOwnerScopeTarget = {
    ownerScope: input.ownerScope,
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  };
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  let value: {
    readonly reference: VaultReferenceRecord;
    readonly version: number;
    readonly grantIdsByField: Readonly<Record<string, string>>;
    readonly replacedPrior: boolean;
    readonly priorReferenceIds: readonly string[];
  };
  try {
    ({ value } = await getCoreStorageClient(dataRoot).write(
      target,
      vaultOps.connectionStore,
      input
    ));
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      await notifyVaultEnding(dataRoot, {
        kind: 'reference-replaced',
        owner,
        referenceId:
          input.mode === 'create' && input.expectedReferenceId
            ? input.expectedReferenceId
            : input.referenceId,
        connectionId: input.connectionId,
        outcome: 'unknown',
      });
    }
    throw error;
  }
  let endingDispatchUnproved = false;
  if (value.replacedPrior) {
    for (const priorRefId of value.priorReferenceIds) {
      const dispatch = await notifyVaultEnding(dataRoot, {
        kind: 'reference-replaced',
        owner,
        referenceId: priorRefId,
        connectionId: input.connectionId,
        outcome: 'stored',
      });
      if (dispatch.failedOrTimedOut) {
        endingDispatchUnproved = true;
      }
    }
  }
  return {
    reference: value.reference,
    version: value.version,
    grantIdsByField: value.grantIdsByField,
    replacedPrior: value.replacedPrior,
    endingDispatchUnproved,
  };
}

/** Ends a connection's active grants and secret item atomically and wakes active sessions. */
export async function removeConnectionSecretsOffMain(
  dataRoot: string,
  input: {
    readonly owner: VaultOwnerScopeTarget;
    readonly actor: ActorRef;
    readonly connectionId: string;
    readonly now?: string | undefined;
  }
): Promise<{
  readonly revokedGrantCount: number;
  readonly revokedReferenceIds: readonly string[];
  readonly endingDispatchUnproved: boolean;
}> {
  const target = await resolveVaultTarget(dataRoot, input.owner, 'write');
  const payload = {
    ownerScope: input.owner.ownerScope,
    ...(input.owner.workspaceId !== undefined ? { workspaceId: input.owner.workspaceId } : {}),
    ...(input.owner.userId !== undefined ? { userId: input.owner.userId } : {}),
    actor: input.actor,
    connectionId: input.connectionId,
    ...(input.now !== undefined ? { now: input.now } : {}),
  };
  let value: {
    readonly revokedGrantCount: number;
    readonly revokedReferenceIds: readonly string[];
  };
  try {
    ({ value } = await decidedWrite(
      () => getCoreStorageClient(dataRoot).write(target, vaultOps.connectionRemove, payload),
      async () => {
        const grants = await listVaultGrantsOffMain(dataRoot, input.owner, { status: 'active' });
        const remaining = grants.filter((g) => g.connectionId === input.connectionId);
        return remaining.length === 0
          ? {
              replayed: false,
              value: {
                connectionId: input.connectionId,
                revokedGrantCount: 0,
                revokedReferenceIds: [],
              },
            }
          : null;
      }
    ));
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      await notifyVaultEnding(dataRoot, {
        kind: 'connection-removed',
        owner: input.owner,
        connectionId: input.connectionId,
        outcome: 'unknown',
      });
    }
    throw error;
  }
  const dispatch = await notifyVaultEnding(dataRoot, {
    kind: 'connection-removed',
    owner: input.owner,
    connectionId: input.connectionId,
    outcome: 'stored',
  });
  return {
    ...value,
    endingDispatchUnproved: dispatch.failedOrTimedOut,
  };
}

/** Records history-only arrival (`delivered_at`) for all open uses of one connection program session. */
export async function markProgramSessionDeliveredOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input: {
    readonly sessionId: string;
    readonly connectionId: string;
    readonly deliveredAt?: string | undefined;
  }
): Promise<{ readonly updatedCount: number }> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(target, vaultOps.useMarkDelivered, {
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    programSession: {
      sessionId: input.sessionId,
      connectionId: input.connectionId,
    },
    deliveredAt: input.deliveredAt ?? new Date().toISOString(),
  });
  return value;
}

/** Records OS-verified process exit (`holder_end_proof = 'exit'`) for one connection program session. */
export async function markProgramSessionExitedOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input: {
    readonly sessionId: string;
    readonly connectionId: string;
    readonly endedAt?: string | undefined;
  }
): Promise<{ readonly endedCount: number }> {
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const { value } = await getCoreStorageClient(dataRoot).write(
    target,
    vaultOps.useMarkHolderEnded,
    {
      mode: 'program-session',
      ownerScope: owner.ownerScope,
      ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
      ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      endedAt: input.endedAt ?? new Date().toISOString(),
      proof: encodeHolderEndProof({ kind: 'exit' }),
    }
  );
  return value;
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
