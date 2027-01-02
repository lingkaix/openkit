import { isDeepStrictEqual } from 'node:util';
import type { ConfigProviderKeyBinding } from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ActorRefSchema,
  AuditEventIdSchema,
  allocateEntityId,
  CapabilityCallIdSchema,
  deriveEntityId,
  isEntityId,
  KernelAuditEventSchema,
  UserIdSchema,
  VaultGrantIdSchema,
  VaultReferenceIdSchema,
  VaultUseIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import {
  appendAuditEvent,
  auditEventFromRow,
  listWorkspaceAuditEvents,
  type PreparedAuditEvent,
  prepareAuditEvent,
} from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  isKeylessApiKeyProvider,
  providerKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { hasConfigTables, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { readThreadRow } from '../history/history-records.js';
import {
  readSubscriptionAccountObservationInTx,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-observations.js';
import {
  type StoragePolicyActor,
  StoragePolicyActorSchema,
} from '../policy/permission-decisions.js';
import { requireVaultReplacementAuthorityInTx } from '../policy/policy-revision-kind.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import {
  type ProvedWorkerHolderEnd,
  readWorkerHolderEndProofsOffMain,
  type WorkerHolderEndProofQuery,
  workerReleasesInTx,
} from '../runtime/execution-turn-storage-ops.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type CoreStorageClient,
  getCoreStorageClient,
  type StorageDbTarget,
} from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
  type StorageAnswerSource,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageRecordOwner,
  type StorageWriteContext,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeServerCaller,
  authorizeWorkspaceCaller,
  CORE_CALLER,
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
import {
  canonicalIsoOrNull,
  earliestIso,
  grantUseRefusal,
  liveExpiry,
  materialRefusal,
  sessionExpiry,
} from './grant-use.js';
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
} from './program-place.js';
import { restoreOperations } from './restore-history.js';
import {
  isServerConnectorCapabilityId,
  isServerMcpGrant,
  isServerMcpReference,
} from './server-mcp-authority.js';
import {
  appendServerRotation,
  assertLiveRotationLinks,
  checkRotationReceipt,
  invalidHistory,
  ROTATE_SERVER,
  serverRotationEvidence,
  serverRotationHistory,
} from './server-rotation-history.js';
import { notifyVaultEnding } from './vault-endings.js';
import {
  type AdvanceActiveVaultReferenceVersionInput,
  assertAllowedInjectionPaths,
  assertVaultGrantScope,
  assertVaultReferenceScope,
  assertVaultUseIdentifiers,
  assertVaultUseResolution,
  type CreateVaultGrantInput,
  type CreateVaultReferenceInput,
  type CreateVaultReferenceResult,
  type CreateVaultUseRecordInput,
  HarnessLoginMetadataSchema,
  HarnessLoginObservationsSchema,
  isKnownVaultFieldType,
  mapVaultGrantRow,
  mapVaultReferenceRow,
  mapVaultUseRow,
  type NarrowVaultGrantConstraints,
  REPLACEMENT_COLUMNS,
  type RebindWorkspaceVaultReferenceInput,
  resolveVaultFieldDeclaration,
  type SealedValue,
  SealedValueSchema,
  type ServerProviderKeyWriteGuard,
  ServerProviderKeyWriteGuardSchema,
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
  type VaultReferenceRecord,
  type VaultReferenceRow,
  type VaultReplacement,
  VaultReplacementSchema,
  type VaultSession,
  type VaultSessionRow,
  type VaultUseRecord,
  type VaultUseRow,
  validateAuthoredVaultFieldDeclarations,
  vaultCredentialWriterOf,
  vaultReferenceFieldsOf,
  vaultReferencePeopleMaySee,
  vaultReferenceWorkersMayHold,
  vaultUseSelectSql,
} from './vault-native-codecs.js';
import {
  deleteVaultValue,
  invalidateVaultValue,
  readVaultSession,
  SESSION_COLUMNS,
  VALID_SEALED_VALUE,
  writeVaultValue,
} from './vault-value-rows.js';

/** Scope identity of a Vault home database (server=core, workspace, or user). */
export interface VaultOwnerScopeTarget {
  readonly ownerScope: 'server' | 'workspace' | 'user';
  readonly workspaceId?: string | null | undefined;
  readonly userId?: string | null | undefined;
}

/** Origin coordinates persisted on grants to bind a record to its home generation. */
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

function isUuidV7EntityId(prefix: 'grant' | 'vault', value: string): boolean {
  return isEntityId(prefix, value) && value.split('_')[1]?.[14] === '7';
}

const StorageCallerSchema = z.unknown().transform(parseStorageCaller);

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

const SubscriptionObservationUpdateSchema = z
  .object({
    pair: SubscriptionPairSchema,
    status: z.enum(['logged_out', 'pending', 'logged_in', 'unavailable', 'error']),
    nowIso: z.string().min(1),
    accountLabel: z.string().min(1).nullable().optional(),
    planLabel: z.string().min(1).nullable().optional(),
    message: z.string().min(1).nullable().optional(),
  })
  .strict();

export type SubscriptionObservationUpdateInput = z.infer<
  typeof SubscriptionObservationUpdateSchema
>;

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
  subscriptionObservation: SubscriptionObservationUpdateSchema.optional(),
  providerKeyBinding: ServerProviderKeyWriteGuardSchema.optional(),
  now: z.string().min(1).optional(),
  audit: PreparedAuditSchema.optional(),
}).strict();

const ConnectorGrantCheck = z.strictObject({
  grantId: z.string().min(1),
  targetCapabilityId: z.string().regex(/^server-connector:[0-9a-f]{64}$/),
  destination: z.string().min(1),
  expectedVersion: z.number().int().positive().optional(),
});
export type ServerConnectorGrantCheck = z.infer<typeof ConnectorGrantCheck>;
export interface ServerConnectorGrantEligibility {
  readonly loginRequired?: true;
  readonly field: string;
  readonly secretVersion: number;
  readonly referenceId: string;
}
const serverReplacement = z.strictObject({
  expectedVersion: z.number().int().positive(),
  confirmedAccounts: z.array(ConnectorGrantCheck.omit({ expectedVersion: true })),
});
const creationIdentity = {
  caller: StorageCallerSchema,
  actor: ActorRefSchema,
  requestId: z.uuid(),
};
const ReferenceCommand = ReferenceCreateInputSchema.omit({
  login: true,
  now: true,
  providerKeyBinding: true,
}).extend({
  ...creationIdentity,
  sealed: StoredMaterialSchema.optional(),
});
type ReferenceCommandInput = z.infer<typeof ReferenceCommand>;

const ReferenceAdvanceInputSchema = VaultOwnerTargetSchema.extend({
  serverReplacement: serverReplacement.optional(),
  actor: ActorRefSchema.optional(),
  sealed: StoredMaterialSchema,
  referenceId: z.string().min(1),
  currentVersion: z.number().int().positive(),
  expectedWriterGeneration: z.number().int().nonnegative(),
  workersMayHold: z.boolean().optional(),
  peopleMaySee: z.boolean().optional(),
  destinations: z.array(z.string().min(1)).nullable().optional(),
  expiresAt: z.string().min(1).nullable().optional(),
  subscriptionObservation: SubscriptionObservationUpdateSchema.optional(),
  providerKeyBinding: ServerProviderKeyWriteGuardSchema.optional(),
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

const ReferenceRevokeInputSchema = VaultOwnerTargetSchema.extend({
  providerSubscriptionAccount: SubscriptionPairSchema.optional(),
  subscriptionObservation: SubscriptionObservationUpdateSchema.optional(),
  actor: ActorRefSchema,
  referenceId: z.string().min(1),
  now: z.string().min(1).optional(),
  markStopRequestedAt: z.string().min(1).optional(),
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
  replacement: VaultReplacementSchema.optional(),
  authorizingActor: StoragePolicyActorSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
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

const UseGetInputSchema = z.object({ dbKey: z.string().min(1), useId: z.string().min(1) }).strict();
const UseListInputSchema = z
  .object({
    dbKey: z.string().min(1),
    vaultReferenceId: z.string().min(1).optional(),
    grantId: z.string().min(1).optional(),
    launchId: z.string().min(1).optional(),
    connectionId: z.string().min(1).optional(),
    holderKind: z.enum(['worker', 'program']).optional(),
    outcome: z.enum(['succeeded', 'failed', 'denied']).optional(),
    openStopWishOnly: z.boolean().optional(),
    openHolderOnly: z.boolean().optional(),
  })
  .strict();

/** Only a committed release after a Host fence lets a use stay open across W5 or W8. */
export function hasBlockingWorkerEndInTx(
  workspace: StorageReadTx,
  core: StorageReadTx,
  host: StorageReadTx | undefined,
  workspaceId: string,
  generation: number
): boolean {
  const open = workspace
    .all<VaultUseRow>(`${vaultUseSelectSql()} WHERE outcome='succeeded' AND holder_kind='worker'`)
    .map(mapVaultUseRow)
    .filter(isOpenWorkerUse);
  if (!open.length) return false;
  if (!host || open.some((use) => use.workspaceId !== workspaceId)) return true;
  const releases = workerReleasesInTx(
    host,
    open.map((use) => workerEndQuery(use, generation)),
    core
  );
  return classifyWorkerEnds(open, releases) !== 'clear';
}

export function classifyWorkerEnds(
  uses: readonly VaultUseRecord[],
  { ends, fenced }: ReturnType<typeof workerReleasesInTx>
) {
  const released = new Set(fenced);
  let needsWrite = false;
  for (const use of uses) {
    if (!use.holderId || (use.holderPlace && use.holderPlace.kind !== 'worker')) return 'unknown';
    if (released.has(use.useId) && use.holderEndProof == null && use.holderEndedAt == null)
      continue;
    const end = ends[use.useId];
    if (!end || (use.holderEndProof != null && use.holderEndProof !== end.proof)) return 'unknown';
    needsWrite = true;
  }
  return needsWrite ? 'unrecorded' : 'clear';
}

export function isOpenWorkerUse(use: VaultUseRecord): boolean {
  return use.outcome === 'succeeded' && use.holderKind === 'worker' && isHolderOpenHere(use);
}

/** Join a Worker use to the same Execution evidence on reads and at commit. */
export function workerEndQuery(
  use: VaultUseRecord,
  generation?: number
): WorkerHolderEndProofQuery {
  const place = use.holderPlace?.kind === 'worker' ? use.holderPlace : null;
  const snapshot = use.deliveryProof?.packageSnapshotId;
  return {
    key: use.useId,
    launchId: use.launchId,
    workspaceId: use.consumerWorkspaceId ?? use.workspaceId,
    attemptId: use.holderId,
    dbGeneration: generation,
    packageSnapshotId: typeof snapshot === 'string' ? snapshot : undefined,
    sandboxIncarnationId: place?.sandboxIncarnationId,
    hostId: place?.hostId,
    physicalEpoch: place?.physicalEpoch,
    receiptStoreId: place?.receiptStoreId,
  };
}

const withdrawalScope = z.strictObject({
  identity: z.string(),
  binding: z.enum(['requested', 'answered', 'none']),
  whole: z.boolean(),
});
type WithdrawalScope = z.infer<typeof withdrawalScope>;

const workerEndSelection = z.strictObject({
  scope: withdrawalScope.nullable(),
  useId: VaultUseIdSchema,
  stopRequestedAt: z.string().nullable(),
});
const workspaceEndInput = z.strictObject({
  ownerScope: z.literal('workspace'),
  workspaceId: WorkspaceIdSchema,
  uses: z.array(workerEndSelection).min(1),
});
const externalEndInput = z.strictObject({
  action: z.literal('settle-workers'),
  pendingLogins: z.array(PreparedAuditSchema).optional(),
  ownerScope: z.enum(['user', 'server']),
  userId: UserIdSchema.optional(),
  uses: z
    .array(
      workerEndSelection.extend({
        identity: z.string(),
        proof: z.enum(['release', 'later-epoch']),
        endedAt: z.string().min(1),
      })
    )
    .min(1),
});
type WorkerEnds = z.output<typeof workspaceEndInput> | z.output<typeof externalEndInput>;

// A User write cannot hold the Host view. Compare the exact row that the proof reader used.
function useIdentity({ userId: _userId, ...row }: VaultUseRecord) {
  return sha256CanonicalJson(row);
}

const resultAction = 'vault.holders-stopped';

const measuredResult = VaultOwnerTargetSchema.extend({
  action: z.literal('measure'),
  inheritedAttempts: z.array(AuditEventIdSchema).optional(),
  pendingLogins: z.array(PreparedAuditSchema).optional(),
  event: PreparedAuditSchema,
  proved: z.array(
    z.strictObject({
      useId: VaultUseIdSchema,
      identity: z.string(),
      proof: z.enum(['release', 'later-epoch']),
      endedAt: z.string(),
      scope: withdrawalScope.nullable(),
    })
  ),
  newQuarantine: z.boolean(),
  personalBinding: z.boolean(),
}).strict();

function hasResult(tx: StorageReadTx, resource: string, id?: string): boolean {
  const rows = tx.all(
    `SELECT * FROM audit_events WHERE action=? AND resource=? AND outcome='succeeded'`,
    resultAction,
    resource
  );
  return rows.some((row) => {
    const event = auditEventFromRow(row);
    // Older delayed binding events also named the whole reference. They cannot
    // discharge a later withdrawal of that reference.
    return !id || event.id === id || event.actor?.kind !== 'system';
  });
}

/** One use, or all holders of one reference. Only the owner of the result appends it. */
function recordWithdrawalInTx(
  ctx: StorageWriteContext,
  owner: VaultOwnerScopeTarget,
  resource: string,
  options: {
    measured?: z.infer<typeof measuredResult>;
    closedMark?: boolean;
    pendingLogins?: PreparedAuditEvent[];
    incomplete?: boolean;
  } = {}
) {
  const { measured, closedMark, incomplete, pendingLogins = measured?.pendingLogins } = options;
  const binding = resource.startsWith('vault-use:');
  const key = resource.slice(resource.indexOf(':') + 1);
  const workspaceId = owner.workspaceId ?? null;
  if (
    owner.ownerScope === 'server' ||
    ctx.dbKey !== ownerDbKey(owner) ||
    (!binding && !resource.startsWith('vault-reference:')) ||
    (measured &&
      (measured.event.action !== resultAction || measured.event.workspaceId !== workspaceId))
  )
    refuse('invalid_request', 'withdrawal-scope');

  const rows = ctx.tx
    .all<VaultUseRow>(
      `${vaultUseSelectSql()} WHERE ${binding ? 'use_id' : 'vault_reference_id'}=?
       AND outcome='succeeded' AND holder_kind IS NOT NULL`,
      key
    )
    .map(mapVaultUseRow);
  const reference = binding ? null : readVaultReferenceInTx(ctx.readTx, owner, key);
  if (!binding && !reference) refuse('recovery_required', 'worker-end-reference');
  if (
    (pendingLogins || measured?.inheritedAttempts) &&
    (!reference?.login || owner.ownerScope !== 'user')
  )
    refuse('recovery_required', 'withdrawal-login-result');
  const open = rows.filter(isHolderOpenHere);
  const complete = !open.length && (!binding || rows.length === 1 || measured?.personalBinding);
  const history = reference?.login
    ? ctx.tx
        .all('SELECT * FROM audit_events WHERE action=? AND resource=?', resultAction, resource)
        .map(auditEventFromRow)
    : [];
  // A quarantine can finish after release. Pair its result with the decision
  // that asked for the stop, never with a release seen at settlement.
  const ids = new Set<string>();
  if (reference?.login) {
    const successFor = (decision: string) =>
      deriveEntityId('aud', [resultAction, resource, decision]);
    const successes = new Set(
      history.filter((event) => event.outcome === 'succeeded').map((event) => event.id)
    );
    for (const event of history) {
      if (event.outcome !== 'unknown' || !event.permissionDecisionId) continue;
      const id = successFor(event.permissionDecisionId);
      if (!successes.has(id)) ids.add(id);
    }
    // Stored and refused observations name the same decision on a retry.
    // When the last mark closes, keep each unknown that cannot yet be answered.
    if (pendingLogins?.length) {
      if (!measured && open.some((use) => use.stopRequestedAt)) return;
      for (const event of pendingLogins) {
        if (
          event.resource !== resource ||
          event.workspaceId !== null ||
          event.action !== resultAction ||
          !event.permissionDecisionId
        )
          refuse('recovery_required', 'withdrawal-login-result');
        const id = successFor(event.permissionDecisionId);
        if (successes.has(id) || ids.has(id)) continue;
        if (incomplete || !complete || (measured && measured.event.outcome !== 'succeeded')) {
          if (event.outcome === 'unknown') appendAuditEvent(ctx.tx, event);
        }
        ids.add(id);
      }
      if (incomplete || (!measured && !ids.size)) return;
      if (
        measured &&
        !measured.newQuarantine &&
        (measured.event.outcome !== 'succeeded' || !complete)
      )
        return;
    }
    if (measured?.newQuarantine && measured.event.permissionDecisionId) {
      const id = successFor(measured.event.permissionDecisionId);
      if (!successes.has(id)) ids.add(id);
    }
    // After restart even a complete command history in this User store cannot
    // exclude another quarantine. Record only the present observation. A lost
    // reply may already have committed it together with all identified results.
    const confirmed = complete && measured?.event.outcome === 'succeeded';
    if (measured?.inheritedAttempts && confirmed) {
      if (!measured.inheritedAttempts.some((id) => successes.has(id))) {
        appendAuditEvent(ctx.tx, {
          ...measured.event,
          permissionDecisionId: null,
          summary:
            'Core confirmed that all credential holders stopped. This observation is not attributed to an earlier decision.',
        });
      }
      if (!ids.size) return true;
    }
    if (!ids.size) {
      if (measured && !closedMark && successes.size && !open.length) return confirmed;
      // A failed first Audit write can leave only the marked uses. The last
      // one still commits with its result. A release does not change the set.
      const marks = rows
        .filter((use) => use.stopRequestedAt)
        .map((use) => use.useId)
        .sort();
      const id = successFor(sha256CanonicalJson(marks));
      if (successes.has(id)) return confirmed;
      ids.add(id);
    }
  } else {
    const id = deriveEntityId('aud', [resultAction, resource]);
    if (hasResult(ctx.readTx, resource, id)) return;
    ids.add(id);
  }
  if (measured && (measured.event.outcome !== 'succeeded' || !complete)) {
    // An incomplete repeat observes the inherited quarantine. It does not
    // create another withdrawal for a later success to answer.
    const event =
      measured.inheritedAttempts && !measured.newQuarantine
        ? { ...measured.event, permissionDecisionId: null }
        : measured.event;
    if (
      reference?.login &&
      !measured.newQuarantine &&
      history.some(
        (row) =>
          row.outcome === 'unknown' &&
          row.permissionDecisionId &&
          ids.has(deriveEntityId('aud', [resultAction, resource, row.permissionDecisionId]))
      )
    )
      return;
    appendAuditEvent(
      ctx.tx,
      event.outcome !== 'succeeded'
        ? event
        : {
            ...event,
            outcome: 'unknown',
            severity: 'warning',
            summary: 'Credential holders may remain after emergency withdrawal.',
          }
    );
    return;
  }
  if (!complete) return;
  const count = new Set(rows.filter((row) => row.stopRequestedAt).map((row) => row.launchId)).size;
  for (const id of ids) {
    appendAuditEvent(
      ctx.tx,
      measured
        ? { ...measured.event, id }
        : prepareAuditEvent({
            auditEventId: id,
            actor: { kind: 'system', id: 'vault.credential-withdrawal', responsibleUserId: null },
            workspaceId,
            vaultGrantId: binding && workspaceId ? (rows[0]?.grantId ?? null) : null,
            category: 'system',
            action: resultAction,
            outcome: 'succeeded',
            severity: 'info',
            resource,
            summary: `All credential holders stopped (${count} stopped, 0 remaining).`,
          })
    );
  }
  return true;
}

/** The last Worker mark remains recoverable until its due result commits. */
function recordHolderEndInTx(
  ctx: StorageWriteContext,
  owner: VaultOwnerScopeTarget,
  use: VaultUseRecord,
  endedAt: string,
  proof: string,
  scope: WithdrawalScope | null,
  measuring?: string
) {
  if (scope && useIdentity(use) !== scope.identity)
    refuse('recovery_required', 'withdrawal-use-changed');
  const result = ctx.tx.run(
    `UPDATE vault_use_records SET holder_ended_at=?, holder_end_proof=? WHERE use_id=? AND ${OPEN_HOLDER_SQL}`,
    endedAt,
    proof,
    use.useId
  );
  if (result.changes !== 1) refuse('recovery_required', 'worker-end-unrecorded');
  if (
    !scope ||
    use.holderKind !== 'worker' ||
    !use.stopRequestedAt ||
    owner.ownerScope === 'server'
  )
    return;
  const binding = `vault-use:${use.useId}`;
  const whole = `vault-reference:${use.vaultReferenceId}`;
  // An ordinary revocation changes the reference status, never the scope of an
  // existing emergency request. A measured answer can outlive its command write.
  const requestedHere = (resource: string, action: string) =>
    !!ctx.tx.get(
      `SELECT 1 FROM audit_events WHERE resource=? AND
      ((action=? AND outcome='succeeded') OR (action=? AND outcome='unknown'))`,
      resource,
      action,
      resultAction
    );
  if (
    binding !== measuring &&
    scope.binding !== 'answered' &&
    (scope.binding === 'requested' ||
      (owner.ownerScope === 'workspace' && requestedHere(binding, 'vault.binding-revoke')))
  ) {
    recordWithdrawalInTx(ctx, owner, binding);
  }
  if (
    whole !== measuring &&
    (scope.whole || requestedHere(whole, 'vault.secret-emergency-revoke'))
  ) {
    recordWithdrawalInTx(ctx, owner, whole);
  }
}

/** Consume only a proved use. The last wish and its local Audit event commit together. */
function settleWorkerEndsInTx(ctx: StorageWriteContext, input: WorkerEnds): boolean[] {
  if (ctx.dbKey !== ownerDbKey(input)) refuse('invalid_request', 'worker-end-owner', 'authorize');
  const selected = new Map<string, VaultUseRecord>();
  const scopes = new Map<string, WithdrawalScope | null>();
  const ends = new Map<string, ProvedWorkerHolderEnd>();
  for (const item of input.uses) {
    const use = readVaultUseInTx(ctx.readTx, item.useId);
    if (
      !use ||
      use.ownerScope !== input.ownerScope ||
      (input.ownerScope === 'workspace' && use.workspaceId !== input.workspaceId) ||
      !isOpenWorkerUse(use) ||
      !use.holderId ||
      !use.launchId ||
      (use.holderPlace && use.holderPlace.kind !== 'worker') ||
      use.stopRequestedAt !== item.stopRequestedAt
    )
      continue;
    scopes.set(item.useId, item.scope);
    if ('identity' in item) {
      if (item.identity !== useIdentity(use)) continue;
      ends.set(item.useId, item);
    }
    selected.set(use.useId, use);
  }
  if (input.ownerScope === 'workspace') {
    if (!ctx.nanohostTx) refuse('recovery_required', 'worker-end-host-view', 'execute');
    const { ends: proved } = workerReleasesInTx(
      ctx.nanohostTx,
      [...selected.values()].map((use) => workerEndQuery(use, ctx.generation)),
      ctx.coreTx
    );
    for (const [id, end] of Object.entries(proved)) ends.set(id, end);
  }
  const recorded = new Set<string>();
  // Include proved ordinary siblings before deciding whether the last wish is complete.
  for (const use of [...selected.values()].sort(
    (a, b) => Number(!!a.stopRequestedAt) - Number(!!b.stopRequestedAt)
  )) {
    const end = ends.get(use.useId);
    if (!end || (use.holderEndProof != null && use.holderEndProof !== end.proof)) continue;
    const scope = scopes.get(use.useId) ?? null;
    const pendingLogins = 'pendingLogins' in input ? input.pendingLogins : undefined;
    const login =
      pendingLogins?.length && use.stopRequestedAt
        ? `vault-reference:${use.vaultReferenceId}`
        : undefined;
    recordHolderEndInTx(ctx, input, use, end.endedAt, end.proof, scope, login);
    if (login && pendingLogins)
      recordWithdrawalInTx(ctx, input, login, { pendingLogins, incomplete: !scope?.whole });
    recorded.add(use.useId);
  }
  return input.uses.map((item) => recorded.has(item.useId));
}

const UseStopWishInputSchema = z.discriminatedUnion('action', [
  externalEndInput,
  measuredResult,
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
      openLaunchIds: z.array(z.string().min(1)).optional(),
      markUsedAtOrAfter: z.string().min(1).optional(),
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
    resolvingPath: z.enum(['grant', 'admin', 'provider', 'person']),
    grantId: z.string().nullable().optional(),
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
    holderKind: z.enum(['worker', 'program']).nullable().optional(),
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
  | 'login-required'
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
  | 'holder-mismatch'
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

const SessionDelivery = z.strictObject({
  owner: VaultOwnerTargetSchema,
  referenceId: VaultReferenceIdSchema,
  materialVersion: z.int().positive(),
  grantId: VaultGrantIdSchema,
  capabilityCallId: CapabilityCallIdSchema,
  useId: VaultUseIdSchema,
});
type SessionDelivery = z.infer<typeof SessionDelivery>;

function requireSessionDelivery(input: SessionDelivery, use: VaultUseRecord | null) {
  if (
    !use ||
    use.useId !== input.useId ||
    use.ownerScope !== input.owner.ownerScope ||
    use.workspaceId !== (input.owner.workspaceId ?? null) ||
    use.vaultReferenceId !== input.referenceId ||
    use.materialVersion !== input.materialVersion ||
    use.grantId !== input.grantId ||
    use.capabilityCallId !== input.capabilityCallId ||
    use.resolvingPath !== 'grant' ||
    use.injectionPath !== 'gateway-only' ||
    !use.field ||
    use.outcome !== 'succeeded' ||
    use.failureCode !== null ||
    !canonicalIsoOrNull(use.deliveredAt)
  )
    refuse('vault_use_conflict', 'session-delivery');
}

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
    scopes: z.array(withdrawalScope.nullable()),
    useIds: z.array(z.string().min(1)).min(1),
    endedAt: z.string().min(1),
    proof: z.string().min(1),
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
  }).strict(),
]);

const ConnectionRemoveInputSchema = VaultOwnerTargetSchema.extend({
  actor: ActorRefSchema,
  connectionId: z.string().min(1),
  now: z.string().min(1).optional(),
}).strict();

const ThreadLoginReadInputSchema = z
  .object({
    workspaceId: z.string().min(1),
    threadId: z.string().min(1),
  })
  .strict();

const AuditLookupInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('withdrawal-command'),
    workspaceId: WorkspaceIdSchema.nullable(),
    userId: UserIdSchema.nullable(),
    useId: VaultUseIdSchema,
    grantId: VaultGrantIdSchema.nullable(),
    referenceId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('binding-result'),
    userId: UserIdSchema,
    workspaceId: WorkspaceIdSchema,
    useId: VaultUseIdSchema,
    grantId: VaultGrantIdSchema,
  }),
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
  ${REPLACEMENT_COLUMNS},
  ${ownerScope === 'workspace' ? 'share_id' : 'NULL AS share_id'},
  ended_at,
  ended_by_json,
  ended_reason
`;
}

const OPEN_HOLDER_SQL = "holder_ended_at IS NULL AND holder_end_proof IS NOT 'not-followed'";

/** Request a stop only for launches with an open Worker holder. */
function markReferenceStopWishesInTx(
  tx: StorageWriteTx,
  input: {
    readonly referenceId: string;
    readonly requestedAt: string;
    readonly openLaunchIds?: readonly string[] | undefined;
    readonly markUsedAtOrAfter?: string | undefined;
  }
): { readonly markedCount: number; readonly launchIds: readonly string[] } {
  const openLaunches = input.openLaunchIds ? new Set(input.openLaunchIds) : null;
  const rows = tx.all<{
    readonly use_id: string;
    readonly launch_id: string;
    readonly used_at: string;
  }>(
    `SELECT use_id, launch_id, used_at
     FROM vault_use_records
     WHERE vault_reference_id = ?
       AND outcome = 'succeeded'
       AND launch_id IS NOT NULL
       AND holder_kind = 'worker'
       AND ${OPEN_HOLDER_SQL}`,
    input.referenceId
  );
  let markedCount = 0;
  const launchIds = new Set<string>();
  for (const row of rows) {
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
  table: 'vault_references' | 'vault_grants' | 'vault_use_records' | 'vault_shares',
  row: Record<string, unknown>
) {
  const [insert, key] = {
    vault_references: ['INSERT INTO vault_references', 'reference_id'],
    vault_grants: ['INSERT INTO vault_grants', 'grant_id'],
    vault_use_records: ['INSERT INTO vault_use_records', 'use_id'],
    vault_shares: ['INSERT INTO vault_shares', 'share_id'],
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

export function endRestoredShares(tx: StorageWriteTx, restoreId: string, now: string) {
  tx.run(
    `UPDATE vault_shares SET ended_reason='restore', ended_at=?, ended_by_json=? WHERE ended_at IS NULL`,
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

export function ownerDbKey(owner: VaultOwnerScopeTarget): string {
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
  grantId: string,
  origin?: VaultSupplyOrigin
): VaultGrantRecord | null {
  const row = tx.get<Omit<VaultGrantRow, 'owner_scope' | 'workspace_id' | 'user_id'>>(
    `SELECT ${grantSelectColumns(owner.ownerScope)} FROM vault_grants WHERE grant_id = ?`,
    grantId
  );
  if (
    !row ||
    (origin &&
      (row.reference_scope !== origin.scope ||
        row.reference_owner_id !== origin.id ||
        row.reference_generation !== origin.generation))
  )
    return null;
  return mapVaultGrantRow(stampOwner(row, owner));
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

function readVaultUseInTx(tx: StorageReadTx, useId: string): VaultUseRecord | null {
  const row = tx.get<VaultUseRow>(`${vaultUseSelectSql()} WHERE use_id = ?`, useId);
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

function assertGrantMatchesCreatePayload(
  existing: VaultGrantRecord,
  payload: Omit<z.infer<typeof GrantCreateInputSchema>, 'grantId'> & {
    replacement?: VaultReplacement | undefined;
  }
): void {
  if (existing.issuance !== 'target') {
    refuse('vault_grant_not_active', 'imported-grant-immutable');
  }
  if (
    !isDeepStrictEqual(existing.replacement, payload.replacement) ||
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

/** The grant command and its replay both require a current person and the exact reviewed item. */
function authorizeGrantCreation(
  ctx: StorageReadContext,
  input: z.infer<typeof GrantCreateCommandInputSchema>
) {
  const decision = authorizeGrantCommand(ctx, input);
  if (!decision.allowed || !input.replacement) return decision;
  const { replacement, authorizingActor } = input;
  if (
    !authorizingActor ||
    input.caller.kind !== 'user' ||
    input.actor.kind !== 'user' ||
    input.actor.id !== replacement.author ||
    input.caller.userId !== replacement.author
  )
    refuse('forbidden', 'replacement-human', 'authorize');
  requireVaultReplacementAuthorityInTx(ctx, input, replacement.author, {
    kind: 'grant',
    actor: authorizingActor,
  });
  const now = Date.now();
  const [item] = storedItems(ctx, {
    ownerScope: input.ownerScope,
    workspaceId: input.workspaceId,
    userId: input.userId,
    referenceId: input.vaultReferenceId,
    metadataOnly: true,
  });
  if (
    !item ||
    !liveExpiry(input.expiresAt, now) ||
    materialRefusal(item, now) ||
    item.materialVersion !== input.expectedVersion ||
    item.session?.verifiedAccount !== replacement.account ||
    !selectUnderstandableVaultField(item.reference, input.field ?? null).ok ||
    !input.destination ||
    !isDestinationAllowedByItem(item.reference.destinations ?? null, input.destination)
  )
    refuse('forbidden', 'replacement-item', 'authorize');
  // Only the Catalog association inside this decision can establish the current program and release.
  // An admitted request alone cannot prove that the selection is still installed.
  refuse('forbidden', 'replacement-current-selection', 'authorize');
}

function commandActorId(payload: {
  readonly caller: StorageCaller;
  readonly actor: { readonly id: string };
}): string {
  return payload.caller.kind === 'user' ? payload.caller.userId : payload.actor.id;
}

const ShareCreate = z.strictObject({
  ...creationIdentity,
  userId: UserIdSchema,
  workspaceId: WorkspaceIdSchema,
  shareId: z.union([z.uuid(), z.literal('pending')]),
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
  payload: Omit<z.infer<typeof GrantCreateInputSchema>, 'grantId'> & {
    replacement?: VaultReplacement | undefined;
  },
  grantId: string,
  creation?: CreationProof
): VaultGrantRecord {
  const existing = readVaultGrantInTx(ctx.tx, payload, grantId);
  if (existing) {
    if (creation) refuse('recovery_required', 'creation-collision');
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
  const timestamp = creation ? ctx.now : (payload.now ?? new Date().toISOString());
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
  const workspace = ctx.scope === 'workspace';
  const purpose = payload.replacement;
  const inserted = ctx.tx.run(
    `INSERT INTO vault_grants (
      schema_version, grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
      reference_generation, subject_summary, target_agent_id, target_launch_id, target_capability_id,
      allowed_injection_paths, lifetime, policy_decision_id, approval_id, status, created_at,
      expires_at, field, destination, connection_id, ${REPLACEMENT_COLUMNS}
      ${workspace ? ', share_id, creation_request_json' : ''}
    ) VALUES (?, ?, 'target', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      ${workspace ? ', ?, ?' : ''})`,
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
    purpose?.program ?? null,
    purpose?.release ?? null,
    purpose?.connection ?? null,
    purpose?.account ?? null,
    purpose?.author ?? null,
    ...(workspace ? [payload.shareId ?? null, creation ? JSON.stringify(creation) : null] : [])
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
    original.replacement ||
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
  return { revokedGrant, grant };
}

function insertVaultUseRowInTx(
  tx: StorageWriteTx,
  row: {
    readonly useId: string;
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly vaultReferenceId: string;
    readonly materialVersion: number | null;
    readonly resolvingPath: 'grant' | 'admin' | 'provider' | 'person';
    readonly grantId: string | null;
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
    readonly holderKind?: 'worker' | 'program' | null;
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
    row.ownerScope === 'workspace' ? row.workspaceId : null,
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

export function deliversValueToWorker(
  injectionPath: string | null | undefined,
  helperProtocol: string | null | undefined
): boolean {
  return (
    injectionPath === 'runtime-file' ||
    injectionPath === 'runtime-env' ||
    (injectionPath === 'runtime-token' && helperProtocol !== 'ssh-agent')
  );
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

function generalGrant(grant: VaultGrantRecord) {
  return (
    isServerMcpGrant(grant) &&
    grant.issuance === 'target' &&
    isServerConnectorCapabilityId(grant.targetCapabilityId) &&
    !!grant.destination &&
    normalizeExactOrigin(grant.destination) === grant.destination
  );
}

function connectorItem(
  tx: StorageReadTx,
  referenceId: string,
  destination: string,
  field: string | null,
  nowMs: number,
  expectedVersion?: number,
  purpose: 'use' | 'inspect' | 'confirm-account' = 'use'
) {
  const [item] = storedItems(
    { tx, scope: 'core' },
    { ownerScope: 'server', referenceId, metadataOnly: true }
  );
  if (!item || !isServerMcpReference(item.reference)) return null;
  const { reference } = item;
  const refusal = materialRefusal(item, nowMs);
  if (
    (refusal && !(purpose !== 'use' && refusal === 'login-required')) ||
    (expectedVersion !== undefined && reference.currentVersion !== expectedVersion) ||
    !isDestinationAllowedByItem(reference.destinations ?? null, destination)
  )
    return null;
  const selection = selectUnderstandableVaultField(reference, field);
  if (!selection.ok) return null;
  const restore = tx.get<{ confirmed_at: string | null }>(
    "SELECT confirmed_at FROM vault_restores WHERE kind='whole' ORDER BY restored_at DESC,rowid DESC LIMIT 1"
  );
  if (restore && restore.confirmed_at === null) return null;
  return {
    field: selection.field.id,
    secretVersion: reference.currentVersion,
    referenceId,
    ...(refusal === 'login-required' ? { loginRequired: true as const } : {}),
  };
}

/** One Core snapshot proves eligibility, not a reservation. Claim must check the observed version again. */
export function inspectServerConnectorGrantInTx(
  tx: StorageReadTx,
  input: ServerConnectorGrantCheck,
  nowMs: number
): ServerConnectorGrantEligibility | null {
  return serverConnectorGrantInTx(tx, input, nowMs, 'use');
}

function serverConnectorGrantInTx(
  tx: StorageReadTx,
  input: ServerConnectorGrantCheck,
  nowMs: number,
  purpose: 'use' | 'inspect' | 'confirm-account'
) {
  const grant = readVaultGrantInTx(tx, { ownerScope: 'server' }, input.grantId);
  if (
    !grant ||
    !generalGrant(grant) ||
    grant.targetAgentId != null ||
    grant.targetLaunchId != null ||
    grant.referenceUserId ||
    grant.shareId != null ||
    grant.targetCapabilityId !== input.targetCapabilityId ||
    grant.destination !== input.destination ||
    grantUseRefusal(grant, nowMs)
  )
    return null;
  return connectorItem(
    tx,
    grant.vaultReferenceId,
    input.destination,
    grant.field ?? null,
    nowMs,
    input.expectedVersion,
    purpose
  );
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
    insertVaultUseRowInTx(ctx.tx, {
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
    const use = readVaultUseInTx(ctx.tx, payload.useId);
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
  const { reference, pair, sealed } = item;
  const refusal = materialRefusal(item, nowMs);
  if (refusal === 'reference-revoked') return refuseClaim(refusal, 'Vault reference is revoked.');
  if (refusal === 'reference-expired') return refuseClaim(refusal, 'Vault item has expired.');
  if (
    payload.expectedVersion !== undefined &&
    reference.currentVersion !== payload.expectedVersion
  ) {
    return refuseClaim('version-expired', 'Vault material generation changed.');
  }
  if (!sealed || refusal === 'backend-unavailable') {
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
      grantUseRefusal(grant, nowMs) ||
      grant.vaultReferenceId !== reference.referenceId ||
      grantOriginRow?.reference_scope !== payload.ownerScope ||
      grantOriginRow?.reference_owner_id !== expectedOwnerId ||
      (payload.ownerScope === 'workspace' &&
        ctx.generation !== undefined &&
        grantOriginRow?.reference_generation !== ctx.generation)
    ) {
      return refuseClaim('grant-inactive', 'Vault grant is not active.');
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
    if (payload.injectionPath === 'gateway-only') {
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
          if (!liveExpiry(share.expires_at, nowMs)) {
            return refuseClaim('share-inactive', 'Vault share has expired.', {
              shareId: grant.shareId,
            });
          }
          shareExpiresAt = share.expires_at;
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

  const recipient = payload.checkOnlyFileLeak
    ? null
    : payload.injectionPath === 'core-connection'
      ? 'program'
      : deliversValueToWorker(payload.injectionPath, payload.helperProtocol)
        ? 'worker'
        : null;
  if ((payload.holderKind ?? null) !== recipient) {
    return refuseClaim('holder-mismatch', 'The holder must match the delivery path.');
  }

  // Only a caller entitled to this field and destination may learn that a login has ended.
  if (!payload.checkOnlyFileLeak) {
    if (refusal === 'login-required') {
      return refuseClaim(refusal, 'This connection requires a new login.', {
        shareId: grant?.shareId ?? null,
        field: resolvedField.id,
      });
    }
    if (!liveExpiry(payload.valueExpiresAt, nowMs)) {
      return refuseClaim('version-expired', 'Vault delivery has expired.');
    }
  }

  // 8. Record succeeded use + linked Audit event atomically and return sealed material.
  const valueExpiresAt = earliestIso([
    reference.expiresAt,
    sessionExpiry(item.session),
    grant?.expiresAt,
    shareExpiresAt,
    payload.valueExpiresAt,
  ]);
  const inserted = insertVaultUseRowInTx(ctx.tx, {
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
  const use = readVaultUseInTx(ctx.tx, payload.useId);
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

/** Sealed Vault storage operations registered in the storage worker (`storage-worker-entry.ts`). */
const HomesSchema = z.strictObject({ existingUsersOnly: z.boolean().optional() });
const FindMaterial = VaultOwnerTargetSchema.extend({
  referenceId: z.string().min(1).optional(),
  metadataOnly: z.literal(true).optional(),
  inspectGrant: z
    .strictObject({
      grantId: z.string().min(1),
      consumerWorkspaceId: WorkspaceIdSchema.optional(),
      responsibleUserId: UserIdSchema.nullable().optional(),
    })
    .optional(),
});
export interface VaultStoredItem {
  inspectedGrant?: VaultGrantRecord;
  session: VaultSession | null;
  reference: VaultReferenceRecord;
  materialVersion: number | null;
  pair: StoredMaterial['providerSubscriptionAccount'];
  sealed?: SealedValue;
}

/** Revoke the reference and dependent grants in the transaction that owns the change. */
export function revokeVaultReferenceInTx(
  ctx: StorageWriteContext,
  payload: z.infer<typeof ReferenceRevokeInputSchema>
) {
  const reference = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
  if (!reference) refuse('vault_reference_not_found', 'reference-exists');
  if (payload.providerSubscriptionAccount) {
    if (ctx.scope !== 'core' || reference.secretKind !== 'provider-subscription-oauth')
      refuse('invalid_request', 'subscription-account-reference', 'validate');
    setSubscription(ctx.tx, payload.referenceId, payload.providerSubscriptionAccount, false);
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
    stopRequestedLaunchIds = markReferenceStopWishesInTx(ctx.tx, {
      referenceId: payload.referenceId,
      requestedAt: payload.markStopRequestedAt,
      openLaunchIds: payload.openLaunchIds,
      markUsedAtOrAfter: payload.markUsedAtOrAfter,
    }).launchIds;
  }
  if (payload.subscriptionObservation) {
    applySubscriptionObservationInTx(
      ctx,
      reference.secretKind,
      payload.providerSubscriptionAccount,
      payload.subscriptionObservation
    );
  }
  if (payload.audit) {
    appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
  }
  const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
  if (!stored) refuse('vault_reference_not_found', 'reference-readback');
  return { reference: stored, revokedGrantIds, stopRequestedLaunchIds };
}

function setSubscription(
  tx: StorageWriteTx,
  referenceId: string,
  pair: NonNullable<VaultStoredItem['pair']>,
  requireUniqueActive = true
) {
  if (requireUniqueActive) {
    const competing = tx.get<{ readonly reference_id: string }>(
      `SELECT reference_id FROM vault_references
       WHERE status <> 'revoked'
         AND subscription_provider_id = ?
         AND subscription_account_slot_id = ?
         AND reference_id <> ?
       LIMIT 1`,
      pair.subscriptionProviderId,
      pair.accountSlotId,
      referenceId
    );
    if (competing) refuse('vault_reference_conflict', 'subscription-account-binding-conflict');
  }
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

function applySubscriptionObservationInTx(
  ctx: StorageWriteContext,
  secretKind: string,
  boundPair: VaultStoredItem['pair'],
  observation: SubscriptionObservationUpdateInput
) {
  if (ctx.scope !== 'core' || secretKind !== 'provider-subscription-oauth') {
    refuse('invalid_request', 'subscription-account-reference', 'validate');
  }
  if (
    boundPair &&
    (boundPair.subscriptionProviderId !== observation.pair.subscriptionProviderId ||
      boundPair.accountSlotId !== observation.pair.accountSlotId)
  ) {
    refuse('invalid_request', 'subscription-account-mismatch', 'validate');
  }
  const sql = {
    get: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      ctx.tx.get<T>(query, ...params),
    all: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      ctx.tx.all<T>(query, ...params),
    run: (query: string, ...params: unknown[]) => ({
      changes: ctx.tx.run(query, ...params).changes,
    }),
  };
  const existing = readSubscriptionAccountObservationInTx(sql, observation.pair);
  if (!existing) {
    refuse('invalid_request', 'subscription-account-missing', 'validate');
  }
  upsertSubscriptionAccountObservationInTx(sql, {
    pair: observation.pair,
    nowIso: observation.nowIso,
    status: observation.status,
    accountLabel: observation.accountLabel ?? null,
    planLabel: observation.planLabel ?? null,
    message: observation.message ?? null,
  });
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
  const includeValue = one && !input.metadataOnly;
  const version = input.metadataOnly
    ? `CASE WHEN ${VALID_SEALED_VALUE} THEN m.material_version END AS material_version`
    : 'm.material_version';
  const rows = ctx.tx.all<
    VaultReferenceRow &
      VaultSessionRow & {
        material_version: number | null;
        subscription_provider_id?: string | null;
        subscription_account_slot_id?: string | null;
        format_version: number;
        nonce: Uint8Array;
        ciphertext: Uint8Array;
      }
  >(
    `SELECT r.*, ${version}, ${SESSION_COLUMNS} ${pair} ${includeValue ? ', m.format_version, m.nonce, m.ciphertext' : ''}
    FROM vault_references r LEFT JOIN vault_material m USING(reference_id)
    ${one ? 'WHERE r.reference_id=?' : ''}`,
    ...(one ? [input.referenceId] : [])
  );
  return rows.map((row) => ({
    reference: mapVaultReferenceRow(stampOwner(row, input)),
    materialVersion: row.material_version,
    session: readVaultSession(ctx.tx, row.reference_id, row),
    pair:
      row.subscription_provider_id == null
        ? undefined
        : SubscriptionPairSchema.parse({
            subscriptionProviderId: row.subscription_provider_id,
            accountSlotId: row.subscription_account_slot_id,
          }),
    ...(includeValue && row.material_version !== null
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

export function carryVaultKeyCheck(copy: StorageWriteTx, replaced: StorageReadTx) {
  const check = replaced.get<{
    format_version: number;
    nonce: Buffer;
    ciphertext: Buffer;
    created_at: string;
  }>('SELECT format_version,nonce,ciphertext,created_at FROM vault_key_check WHERE id=1');
  if (check)
    copy.run(
      'INSERT INTO vault_key_check (id,format_version,nonce,ciphertext,created_at) VALUES (1,?,?,?,?) ON CONFLICT(id) DO NOTHING',
      check.format_version,
      check.nonce,
      check.ciphertext,
      check.created_at
    );
}

/** A program on the replacement machine is not proof that a previous holder ended. */
export function stampRestoredPrograms(tx: StorageWriteTx, restoreId: string) {
  tx.run(
    `UPDATE vault_use_records SET holder_place_json=json_set(holder_place_json,'$.restoreId',?)
    WHERE holder_kind='program' AND holder_ended_at IS NULL AND holder_place_json IS NOT NULL`,
    restoreId
  );
}

function keyCheck(tx: StorageReadTx) {
  return (
    tx.get<SealedValue>(
      'SELECT format_version AS formatVersion, nonce, ciphertext FROM vault_key_check WHERE id=1'
    ) ?? null
  );
}

const coreActor: ActorRef = { kind: 'system', id: 'core', responsibleUserId: null };

const vaultOperations = {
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
    readsCore: true,
    readsOwnerOf: (input: z.infer<typeof FindMaterial>) =>
      input.ownerScope === 'user' && input.inspectGrant?.consumerWorkspaceId
        ? { scope: 'workspace' as const, workspaceId: input.inspectGrant.consumerWorkspaceId }
        : null,
    families: ['core', 'workspace', 'user'],
    validateInput: (value: unknown) => FindMaterial.parse(value),
    bindSubject: (input: z.infer<typeof FindMaterial>) => ownerDbKey(input),
    authorize: (ctx: StorageReadContext, input: z.infer<typeof FindMaterial>) => {
      assertTargetMatchesOwner(ctx, input);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as VaultStoredItem[],
    handler: (ctx: StorageReadContext, input: z.infer<typeof FindMaterial>): VaultStoredItem[] => {
      const selection = input.inspectGrant;
      if (!selection) return storedItems(ctx, input);
      if (!input.referenceId || !input.metadataOnly) return [];
      const workspaceId = selection.consumerWorkspaceId;
      const grantOwner = workspaceId ? { ownerScope: 'workspace' as const, workspaceId } : input;
      const tx = workspaceId ? ctx.ownerTx : ctx.tx;
      if (!tx) return [];
      const grant = readVaultGrantInTx(
        tx,
        grantOwner,
        selection.grantId,
        originFromContext(ctx, input)
      );
      if (
        !grant ||
        grant.vaultReferenceId !== input.referenceId ||
        grantUseRefusal(grant, Date.now())
      )
        return [];
      if (workspaceId) {
        if (!input.userId || grant.referenceUserId !== input.userId || !grant.shareId) return [];
        const share = ctx.tx.get<ShareRow>(
          'SELECT * FROM vault_shares WHERE share_id=?',
          grant.shareId
        );
        if (
          !share ||
          share.workspace_id !== workspaceId ||
          share.vault_reference_id !== input.referenceId ||
          shareStatus(ctx, input.userId, share) !== 'active' ||
          (selection.responsibleUserId !== undefined &&
            share.audience !== 'workspace' &&
            selection.responsibleUserId !== input.userId)
        )
          return [];
      } else if (grant.shareId || grant.referenceUserId) return [];
      const [item] = storedItems(ctx, input);
      return item && !item.reference.login?.quarantined ? [{ ...item, inspectedGrant: grant }] : [];
    },
  },
  inspectServerConnector: {
    kind: 'read',
    op: 'vault.grant.inspect-server-connector',
    families: ['core'],
    validateInput: (value: unknown) => ConnectorGrantCheck.parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as ServerConnectorGrantEligibility | null,
    handler: (ctx: StorageReadContext, input: ServerConnectorGrantCheck) =>
      serverConnectorGrantInTx(ctx.tx, input, Date.now(), 'inspect'),
  },

  providerConfigHead: {
    kind: 'read',
    op: 'vault.provider.config-head',
    families: ['core'],
    validateInput: (value: unknown) => z.string().min(1).parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) =>
      value as {
        readonly revisionId: string;
        readonly credentialSourceKind: string;
        readonly secretRef: string | null;
        readonly keylessApiKeyProvider: boolean;
      } | null,
    handler: (ctx: StorageReadContext, providerId: string) =>
      readServerProviderKeyHeadInTx(ctx.tx, providerId),
  },
  providerRemovalCheck: {
    kind: 'read',
    op: 'vault.provider.removal-check',
    families: ['core'],
    validateInput: (value: unknown) => VaultReferenceIdSchema.parse(value),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => z.enum(['absent', 'present']).parse(value),
    handler: (ctx: StorageReadContext, referenceId: string) => {
      const [item] = storedItems(ctx, { ownerScope: 'server', referenceId });
      if (!item) {
        // The inventory starts from references. A value without its record is not an unused key.
        if (ctx.tx.get('SELECT 1 FROM vault_material WHERE reference_id = ?', referenceId))
          refuse('recovery_required', 'provider-key-without-reference');
        return 'absent' as const;
      }
      const { reference, materialVersion } = item;
      if (
        reference.secretKind !== 'provider-api-key' ||
        item.pair ||
        !(
          (reference.status === 'active' &&
            reference.endedAt == null &&
            materialVersion === reference.currentVersion) ||
          (reference.status === 'revoked' && materialVersion === null)
        )
      )
        refuse('recovery_required', 'provider-key-state');
      return 'present' as const;
    },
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
      const [item] = storedItems(ctx, {
        ownerScope: 'server',
        referenceId: input.referenceId,
        metadataOnly: true,
      });
      const reference = item?.reference;
      if (
        !reference ||
        reference.referenceId !== input.referenceId ||
        reference.ownerScope !== 'server' ||
        reference.status === 'unbound'
      ) {
        return { authorized: false, code: 'reference-not-found' };
      }
      const now = input.now ?? new Date().toISOString();
      const nowMs = Date.parse(now);
      if (!Number.isFinite(nowMs)) {
        refuse('invalid_request', 'provider-check-now-invalid', 'validate');
      }
      const refusal = materialRefusal(item, nowMs);
      if (refusal)
        return {
          authorized: false,
          code: refusal === 'login-required' ? 'reference-expired' : refusal,
        };
      const fieldSelection = selectUnderstandableVaultField(reference, null);
      if (!fieldSelection.ok) {
        return { authorized: false, code: fieldSelection.code };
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
      const users = input.existingUsersOnly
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
      payload: z.infer<typeof ReferenceCreateInputSchema> & { creation?: CreationProof }
    ): CreateVaultReferenceResult => {
      if (payload.providerKeyBinding) {
        assertServerProviderKeyBindingInTx(ctx, payload.referenceId, payload.providerKeyBinding);
      }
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
          updated_at,
          creation_request_json
        ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        timestamp,
        payload.creation ? JSON.stringify(payload.creation) : null
      );
      putMaterial(ctx.tx, payload.referenceId, 1, payload.sealed, timestamp);
      if (payload.subscriptionObservation) {
        applySubscriptionObservationInTx(
          ctx,
          payload.secretKind,
          payload.sealed.providerSubscriptionAccount,
          payload.subscriptionObservation
        );
      }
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
    readsCore: true,
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof ReferenceAdvanceInputSchema> =>
      ReferenceAdvanceInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof ReferenceAdvanceInputSchema>) => ownerDbKey(payload),
    authorize: (ctx: StorageReadContext, payload: z.infer<typeof ReferenceAdvanceInputSchema>) => {
      assertTargetMatchesOwner(ctx, payload);
      if (
        payload.serverReplacement ||
        (ctx.scope === 'core' &&
          isServerMcpReference(readVaultReferenceInTx(ctx.tx, payload, payload.referenceId)))
      )
        refuse('invalid_request', 'server-rotation-command-required');
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as RotationResult,
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceAdvanceInputSchema>) =>
        payload.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof ReferenceAdvanceInputSchema>
    ): RotationResult => {
      if (payload.providerKeyBinding) {
        assertServerProviderKeyBindingInTx(ctx, payload.referenceId, payload.providerKeyBinding);
      }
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
      const replacement = payload.serverReplacement;
      if (replacement) {
        if (ctx.scope !== 'core' || !isServerMcpReference(reference))
          refuse('invalid_request', 'server-replacement-owner');
        if (replacement.expectedVersion !== reference.currentVersion)
          refuse('vault_reference_conflict', 'reviewed-version');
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
      const confirmed = new Set<string>();
      for (const check of replacement?.confirmedAccounts ?? []) {
        if (
          confirmed.has(check.grantId) ||
          serverConnectorGrantInTx(ctx.tx, check, nowMs, 'confirm-account')?.referenceId !==
            reference.referenceId ||
          !isDestinationAllowedByItem(
            payload.destinations === undefined
              ? (reference.destinations ?? null)
              : payload.destinations,
            check.destination
          )
        )
          refuse('invalid_request', 'connector-account-confirmation');
        confirmed.add(check.grantId);
      }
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
      const endedConnectorGrantIds: string[] = [];
      if (wasExpired || replacement) {
        // Replacing an already-expired item ends all existing grants and shares in the same transaction
        // so expired permissions never wake up (`A-VLT-32`).
        const actorJson = JSON.stringify(payload.actor ?? payload.audit?.actor ?? coreActor);
        for (const grant of listVaultGrantsInTx(ctx.tx, payload, {
          vaultReferenceId: payload.referenceId,
          onlyTarget: true,
        })) {
          if (grant.status !== 'active') continue;
          const affected = !!replacement && generalGrant(grant);
          if (!wasExpired && (!affected || confirmed.has(grant.grantId))) continue;
          const ended = endGrant(
            ctx.tx,
            grant.grantId,
            timestamp,
            actorJson,
            wasExpired ? 'replaced-after-expiry' : 'account-not-confirmed'
          );
          if (ended.changes !== 1) refuse('recovery_required', 'connector-grant-ending');
          if (affected) endedConnectorGrantIds.push(grant.grantId);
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
      if (payload.subscriptionObservation) {
        applySubscriptionObservationInTx(
          ctx,
          reference.secretKind,
          payload.sealed.providerSubscriptionAccount,
          payload.subscriptionObservation
        );
      }
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultReferenceInTx(ctx.tx, payload, payload.referenceId);
      if (!stored) refuse('vault_reference_not_found', 'reference-readback');
      return replacement ? { ...stored, endedConnectorGrantIds } : stored;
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
        readonly stopRequestedLaunchIds: readonly string[];
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: z.infer<typeof ReferenceRevokeInputSchema>) =>
        payload.referenceId,
      key: (result: { readonly reference: VaultReferenceRecord }) => result.reference.referenceId,
    },
    receipt: { mode: 'none' },
    handler: revokeVaultReferenceInTx,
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
        if (ctx.scope === 'core' && readVaultUseInTx(ctx.tx, payload.receiptId)) {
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
          (ctx.scope === 'core' && readVaultUseInTx(ctx.tx, payload.receiptId))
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
    validateInput: (input: unknown) => {
      const parsed = ShareCreate.parse(input);
      assertActorIsCaller(parsed.actor, parsed.caller);
      return parsed;
    },
    bindSubject: shareSubject,
    authorize: (ctx: StorageReadContext, input: z.infer<typeof ShareCreate>) => {
      const owner = { ownerScope: 'user' as const, userId: input.userId };
      return authorizeGrantCommand(ctx, { ...owner, caller: input.caller });
    },
    validateOutput: (value: unknown) => value as string,
    answer: {
      requested: shareAnswer.requested,
      key: (id: string) => id,
      project: (tx: StorageReadTx, input: z.infer<typeof ShareCreate>) => {
        if (
          !tx.get(
            'SELECT 1 FROM vault_shares WHERE share_id=? AND workspace_id=? AND vault_reference_id=?',
            input.shareId,
            input.workspaceId,
            input.referenceId
          )
        )
          refuse('recovery_required', 'share-create-proof');
        return input.shareId;
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'vault.share-create',
      allocatedIdField: 'shareId',
      keyFromInput: (input: z.infer<typeof ShareCreate>) => ({
        requestId: input.requestId,
        scope: {
          userId: input.userId,
          workspaceId: input.workspaceId,
          actorKind: input.actor.kind,
          actorId: input.actor.id,
        },
        semanticInput: {
          referenceId: input.referenceId,
          audience: input.audience,
          workersMayHold: input.workersMayHold,
          expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        },
        responseKind: 'vault-share',
        responseId: input.shareId,
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: z.infer<typeof ShareCreate>,
        receipt: StoredIdempotencyReceipt | null
      ) => {
        const decision = authorizeGrantCommand(ctx, {
          ownerScope: 'user',
          userId: input.userId,
          caller: input.caller,
        });
        if (decision.allowed && receipt)
          checkCreationReceipt(ctx.tx, { kind: 'share', workspaceId: input.workspaceId }, receipt);
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: z.infer<typeof ShareCreate>,
        expired: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest =>
        earlierCreation(
          tx,
          { kind: 'share', workspaceId: input.workspaceId },
          shareProof(input),
          expired,
          nowMs
        ),
    },
    handler: (ctx: StorageWriteContext, input: z.infer<typeof ShareCreate>) => {
      const { workspaceId, userId, referenceId, shareId } = input;
      if (shareId === 'pending') refuse('invalid_request', 'share-create-id');
      const member = membershipId(ctx.ownerTx, workspaceId, userId);
      if (!member) refuse('workspace_access_denied', 'share-membership', 'authorize');
      const now = new Date(ctx.now);
      const ref = sharedItem(ctx.readTx, userId, referenceId, now.getTime());
      if (
        !ref ||
        workspaceStatus(ctx.coreTx!, workspaceId) !== 'active' ||
        !currentShareOwner(ctx.coreTx!, userId) ||
        (input.workersMayHold && !vaultReferenceWorkersMayHold(ref)) ||
        (input.expiresAt && Date.parse(input.expiresAt) <= now.getTime())
      )
        refuse('invalid_request', 'share-limits');
      ctx.tx.run(
        'INSERT INTO vault_shares (share_id,vault_reference_id,workspace_id,audience,workers_may_hold,membership_id,created_at,expires_at,creation_request_json) VALUES (?,?,?,?,?,?,?,?,?)',
        shareId,
        referenceId,
        workspaceId,
        input.audience,
        Number(input.workersMayHold),
        member,
        now.toISOString(),
        input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        JSON.stringify(shareProof(input))
      );
      return shareId;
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
    readsCore: true,
    readsOwnerOf: (payload: z.infer<typeof GrantCreateCommandInputSchema>) =>
      payload.ownerScope === 'workspace' && payload.referenceOrigin?.scope === 'user'
        ? { scope: 'user' as const, userId: payload.referenceOrigin.id }
        : null,
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof GrantCreateCommandInputSchema> => {
      const parsed = GrantCreateCommandInputSchema.parse(payload);
      const caller = parseStorageCaller(parsed.caller);
      assertActorIsCaller(parsed.actor, caller);
      if (
        !!parsed.replacement !== !!parsed.authorizingActor ||
        (parsed.replacement &&
          (!parsed.expectedVersion ||
            parsed.referenceOrigin ||
            parsed.targetAgentId != null ||
            parsed.targetLaunchId != null ||
            !parsed.targetCapabilityId ||
            !parsed.destination ||
            parsed.connectionId != null ||
            parsed.shareId != null ||
            parsed.lifetime !== parsed.ownerScope ||
            parsed.allowedInjectionPaths.length !== 1 ||
            parsed.allowedInjectionPaths[0] !== 'gateway-only'))
      )
        refuse('invalid_request', 'replacement-grant-shape', 'validate');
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
    authorize: authorizeGrantCreation,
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
            ...(payload.commandName === 'vault.grant-create'
              ? { actorKind: payload.actor.kind, actorId: payload.actor.id }
              : { actorId }),
          },
          semanticInput: {
            ...grantCreationTerms(payload.commandName, payload),
            ...(payload.expectedVersion !== undefined
              ? { expectedVersion: payload.expectedVersion }
              : {}),
          },
          responseKind: 'vault-grant',
          responseId: payload.grantId,
        };
      },
      authorizeReplay: (
        ctx: StorageReadContext,
        input: z.infer<typeof GrantCreateCommandInputSchema>,
        receipt: StoredIdempotencyReceipt | null
      ) => {
        const decision = authorizeGrantCreation(ctx, input);
        if (decision.allowed && input.commandName === 'vault.grant-create' && receipt)
          checkCreationReceipt(ctx.tx, { kind: 'grant', owner: input }, receipt);
        return decision;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        payload: z.infer<typeof GrantCreateCommandInputSchema>,
        expiredReceipt: StoredIdempotencyReceipt | null,
        nowMs: number
      ) => {
        if (payload.commandName === 'vault.grant-create')
          return earlierCreation(
            tx,
            { kind: 'grant', owner: payload },
            grantProof(payload),
            expiredReceipt,
            nowMs
          );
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

        return 'never-happened' as const;
      },
    },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof GrantCreateCommandInputSchema>
    ): void => {
      if (!payload.replacement && payload.expectedVersion !== undefined) {
        if (
          ctx.scope !== 'core' ||
          !payload.destination ||
          !isServerConnectorCapabilityId(payload.targetCapabilityId)
        )
          refuse('invalid_request', 'connector-grant-owner');
        const reference = readVaultReferenceInTx(ctx.tx, payload, payload.vaultReferenceId);
        if (!reference) refuse('vault_reference_not_found', 'reference-exists');
        if (reference.currentVersion !== payload.expectedVersion)
          refuse('vault_reference_conflict', 'reviewed-version');
        if (
          !connectorItem(
            ctx.tx,
            payload.vaultReferenceId,
            payload.destination,
            payload.field ?? null,
            Date.parse(ctx.now),
            payload.expectedVersion
          )
        )
          refuse('vault_reference_inactive', 'connector-grant-item');
      }
      if (payload.expiresAt !== undefined && payload.expiresAt !== null) {
        const expiryMs = Date.parse(payload.expiresAt);
        if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
          refuse('invalid_request', 'grant-expiry-not-future', 'validate');
        }
      }
      insertGrantRecordInTx(
        ctx,
        payload,
        payload.grantId,
        payload.commandName === 'vault.grant-create' ? grantProof(payload) : undefined
      );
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
    validateOutput: (value: unknown) => value as { readonly grant: VaultGrantRecord },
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
      if (payload.audit) {
        appendAuditEvent(ctx.tx, payload.audit as PreparedAuditEvent);
      }
      const stored = readVaultGrantInTx(ctx.tx, payload, payload.grantId);
      if (!stored) refuse('vault_grant_not_found', 'grant-readback');
      return { grant: stored };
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

        return 'never-happened' as const;
      },
    },
    handler: (
      ctx: StorageWriteContext,
      payload: z.infer<typeof GrantNarrowCommandInputSchema>
    ): void => {
      narrowGrantRecordInTx(ctx, payload, payload.replacementGrantId);
    },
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

  sessionInvalidate: {
    kind: 'write',
    op: 'vault.session.invalidate',
    families: ['core', 'workspace', 'user'],
    validateInput: (value: unknown) => SessionDelivery.parse(value),
    bindSubject: (input: SessionDelivery) => ownerDbKey(input.owner),
    authorize: (ctx: StorageReadContext, input: SessionDelivery) => {
      assertTargetMatchesOwner(ctx, input.owner);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => value as 'ended' | 'stale',
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: SessionDelivery): 'ended' | 'stale' => {
      requireSessionDelivery(input, readVaultUseInTx(ctx.tx, input.useId));
      const [item] = storedItems(ctx, {
        ...input.owner,
        referenceId: input.referenceId,
        metadataOnly: true,
      });
      if (
        !item ||
        item.reference.status !== 'active' ||
        item.reference.currentVersion !== input.materialVersion
      )
        return 'stale';
      if (item.materialVersion !== input.materialVersion)
        refuse('recovery_required', 'session-material');
      if (
        !item.session?.invalidatedAt &&
        !invalidateVaultValue(ctx.tx, input.referenceId, input.materialVersion, ctx.now)
      )
        refuse('recovery_required', 'session-invalidation');
      return 'ended';
    },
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
    // The value left the Vault before the archive began. Its use still needs its record.
    whileArchiving: true,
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
      if ('proof' in parsed && parseHolderEndProof(parsed.proof) === null) {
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
      const markRowEnded = (useId: string, proof: string, scope: WithdrawalScope | null = null) => {
        const use = readVaultUseInTx(ctx.readTx, useId);
        if (!use || !isHolderOpenHere(use)) return 0;
        if (
          isOpenWorkerUse(use) &&
          use.stopRequestedAt &&
          payload.ownerScope !== 'server' &&
          !scope
        )
          refuse('recovery_required', 'withdrawal-declaration-changed');
        recordHolderEndInTx(ctx, payload, use, payload.endedAt, proof, scope);
        return 1;
      };
      if (payload.mode === 'use-ids') {
        let endedCount = 0;
        for (const [i, useId] of payload.useIds.entries()) {
          endedCount += markRowEnded(useId, payload.proof, payload.scopes[i]);
        }
        return { ownerKey, endedCount };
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
        return { ownerKey, endedCount };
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
      return { ownerKey, endedCount };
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
      const timestamp = ctx.now;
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
        if (!liveExpiry(existing.expiresAt, Date.parse(timestamp))) {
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
          const prior = readVaultReferenceInTx(ctx.tx, payload, priorRefId);
          if (prior && !liveExpiry(prior.expiresAt, Date.parse(timestamp))) {
            revokeVaultReferenceInTx(ctx, { ...payload, referenceId: priorRefId, now: timestamp });
            continue;
          }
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
      readVaultUseInTx(ctx.tx, payload.useId),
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
        `${vaultUseSelectSql()} ${clause} ORDER BY used_at ASC, use_id ASC`,
        ...params
      );
      return rows.map(mapVaultUseRow);
    },
  },

  settleWorkerEnds: {
    kind: 'write',
    op: 'vault.use.settle-worker-ends',
    readsCore: true,
    families: ['workspace'],
    whileArchiving: true,
    readsNanoHost: true,
    validateInput: (payload: unknown) => workspaceEndInput.parse(payload),
    bindSubject: (input: z.infer<typeof workspaceEndInput>) => ownerDbKey(input),
    authorize: (ctx: StorageReadContext, input: z.infer<typeof workspaceEndInput>) => {
      assertTargetMatchesOwner(ctx, input);
      return { allowed: true as const, grant: null };
    },
    validateOutput: (value: unknown) => z.array(z.boolean()).parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, input: z.infer<typeof workspaceEndInput>) =>
      settleWorkerEndsInTx(ctx, input),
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
      if (payload.action === 'measure') {
        const resource = payload.event.resource ?? '';
        let closedMark = false;
        // The local result cannot survive refusal of its last end. A personal
        // binding instead has an ordered consumer result and separate User end.
        if (payload.event.outcome === 'succeeded' && !payload.personalBinding) {
          for (const entry of payload.proved) {
            const use = readVaultUseInTx(ctx.readTx, entry.useId);
            if (!use || !isOpenWorkerUse(use)) continue;
            if (
              useIdentity(use) !== entry.identity ||
              (resource !== `vault-use:${use.useId}` &&
                resource !== `vault-reference:${use.vaultReferenceId}`)
            )
              refuse('recovery_required', 'withdrawal-measurement-changed');
            if (use.stopRequestedAt) closedMark = true;
            recordHolderEndInTx(
              ctx,
              payload,
              use,
              entry.endedAt,
              entry.proof,
              entry.scope,
              resource
            );
          }
        }
        return (
          recordWithdrawalInTx(ctx, payload, resource, { measured: payload, closedMark }) === true
        );
      }
      if (payload.action === 'settle-workers') return settleWorkerEndsInTx(ctx, payload);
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
        const { markedCount } = markReferenceStopWishesInTx(ctx.tx, {
          referenceId: payload.referenceId,
          requestedAt: payload.requestedAt,
          openLaunchIds: payload.openLaunchIds,
          markUsedAtOrAfter: payload.markUsedAtOrAfter,
        });
        return { markedCount };
      }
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
      const existing = readVaultUseInTx(ctx.tx, payload.useId);
      if (existing) {
        if (
          existing.ownerScope !== payload.ownerScope ||
          existing.workspaceId !== (payload.workspaceId ?? null) ||
          existing.vaultReferenceId !== payload.vaultReferenceId ||
          existing.materialVersion !== (payload.materialVersion ?? null) ||
          existing.resolvingPath !== payload.resolvingPath ||
          existing.grantId !== (payload.grantId ?? null) ||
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
      const inserted = insertVaultUseRowInTx(ctx.tx, {
        useId: payload.useId,
        ownerScope: payload.ownerScope,
        workspaceId: payload.workspaceId ?? null,
        vaultReferenceId: payload.vaultReferenceId,
        materialVersion: payload.materialVersion ?? null,
        resolvingPath: payload.resolvingPath,
        grantId: payload.grantId ?? null,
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
      const stored = readVaultUseInTx(ctx.tx, payload.useId);
      if (!stored) refuse('vault_use_not_found', 'use-readback');
      return stored;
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

  auditLookup: {
    kind: 'read',
    op: 'vault.audit.lookup',
    families: ['core', 'workspace', 'user'],
    validateInput: (payload: unknown): z.infer<typeof AuditLookupInputSchema> =>
      AuditLookupInputSchema.parse(payload),
    bindSubject: (payload: z.infer<typeof AuditLookupInputSchema>) =>
      payload.kind === 'binding-result'
        ? ownerDbKey({ ownerScope: 'user', userId: payload.userId })
        : payload.kind === 'issued-grant-id'
          ? (payload.dbKey ?? 'core')
          : 'core',
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => value as boolean | string | null,
    handler: (
      ctx: StorageReadContext,
      payload: z.infer<typeof AuditLookupInputSchema>
    ): boolean | string | null => {
      if (payload.kind === 'binding-result') {
        const use = readVaultUseInTx(ctx.tx, payload.useId);
        if (
          ctx.dbKey !== ownerDbKey({ ownerScope: 'user', userId: payload.userId }) ||
          use?.ownerScope !== 'user' ||
          use.grantId !== payload.grantId ||
          use.consumerWorkspaceId !== payload.workspaceId
        )
          refuse('recovery_required', 'withdrawal-binding-owner');
        return hasResult(ctx.tx, `vault-use:${payload.useId}`);
      }
      if (ctx.dbKey.startsWith('user:')) refuse('invalid_request', 'withdrawal-result-only');
      if (payload.kind === 'withdrawal-command') {
        if (ctx.dbKey !== 'core') refuse('invalid_request', 'withdrawal-command-owner');
        const binding =
          !!payload.workspaceId &&
          !!payload.grantId &&
          !!ctx.tx.get(
            `SELECT 1 FROM audit_events WHERE workspace_id=? AND vault_grant_id=?
           AND action='vault.binding-revoke' AND outcome='succeeded' AND resource=?`,
            payload.workspaceId,
            payload.grantId,
            `vault-use:${payload.useId}`
          );
        const whole =
          !!payload.userId &&
          ctx.tx
            .all(
              `SELECT * FROM audit_events WHERE action='vault.user-secret-emergency-revoke'
           AND outcome='succeeded' AND resource=?`,
              `vault-reference:${payload.referenceId}`
            )
            .some((row) => {
              const subject = auditEventFromRow(row).subject;
              return subject?.kind === 'user' && subject.id === payload.userId;
            });
        return binding ? (whole ? 'both' : 'binding') : whole ? 'whole' : 'none';
      }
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
} as const;

function referenceCommand(owner: VaultOwnerScopeTarget) {
  if (owner.ownerScope === 'server') return 'vault.server-mcp-secret-create';
  if (owner.ownerScope === 'user') return 'vault.user-secret-create';
  return 'vault.secret-create';
}

/** Only the non-secret descriptor used by the ordinary receipt contributes to these two facts. */
const creationDigest = z.string().regex(/^[0-9a-f]{64}$/);
const CreationProof = z.object({ requestKey: creationDigest, inputHash: creationDigest }).strict();
type CreationProof = z.infer<typeof CreationProof>;
function creationProof(
  commandName: string,
  descriptor: {
    requestId: string;
    scope: Readonly<Record<string, unknown>>;
    semanticInput: unknown;
  }
): CreationProof {
  return {
    requestKey: storageIdempotencyKey(commandName, descriptor.requestId, descriptor.scope),
    inputHash: sha256CanonicalJson(descriptor.semanticInput),
  };
}
function shareProof(input: z.infer<typeof ShareCreate>): CreationProof {
  const receipt = vaultOperations.shareCreate.receipt;
  return creationProof(receipt.commandName, receipt.keyFromInput(input));
}
function grantProof(input: z.infer<typeof GrantCreateCommandInputSchema>): CreationProof {
  const receipt = vaultOperations.grantCreateCommand.receipt;
  return creationProof(receipt.commandName, receipt.keyFromInput(input));
}
function referenceProof(input: ReferenceCommandInput): CreationProof {
  return creationProof('vault.reference.create', referenceKey(input));
}
const creationSources = {
  reference:
    'SELECT reference_id AS id,created_at,creation_request_json FROM vault_references WHERE creation_request_json IS NOT NULL',
  grant:
    'SELECT grant_id AS id,created_at,creation_request_json FROM vault_grants WHERE creation_request_json IS NOT NULL',
  share:
    'SELECT share_id AS id,created_at,creation_request_json FROM vault_shares WHERE creation_request_json IS NOT NULL',
};
function grantCreationTerms(
  commandName: string,
  payload: z.infer<typeof GrantCreateInputSchema> | VaultGrantRecord
) {
  return {
    commandName,
    ...('replacement' in payload && payload.replacement
      ? { replacement: payload.replacement }
      : {}),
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
  };
}

type CreationSource =
  | 'reference'
  | { kind: 'grant'; owner: VaultOwnerScopeTarget }
  | { kind: 'share'; workspaceId: string };
/** Endings can change. Narrowing issues a different grant; the original terms stay fixed. */
function checkCreationTerms(tx: StorageReadTx, source: CreationSource, id: string, hash: string) {
  if (source === 'reference') return;
  if (source.kind === 'grant') {
    const grant = readVaultGrantInTx(tx, source.owner, id);
    if (
      !grant ||
      grant.issuance !== 'target' ||
      sha256CanonicalJson(grantCreationTerms('vault.grant-create', grant)) !== hash
    )
      refuse('recovery_required', 'grant-creation-terms');
    return;
  }
  const row = tx.get<ShareRow>(
    'SELECT vault_reference_id,workspace_id,audience,workers_may_hold,expires_at FROM vault_shares WHERE share_id=?',
    id
  );
  if (
    !row ||
    row.workspace_id !== source.workspaceId ||
    sha256CanonicalJson({
      referenceId: row.vault_reference_id,
      audience: row.audience,
      workersMayHold: row.workers_may_hold === 1,
      expiresAt: row.expires_at,
    }) !== hash
  )
    refuse('recovery_required', 'share-creation-terms');
}
/** A malformed key could name this request. A second match cannot elect a winner. */
function creationRow(tx: StorageReadTx, source: CreationSource, key: string) {
  let found: { id: string; createdAt: number; inputHash: string } | undefined;
  for (const row of tx.all<{ id: string; created_at: string; creation_request_json: string }>(
    creationSources[source === 'reference' ? source : source.kind]
  )) {
    let proof: CreationProof;
    try {
      proof = CreationProof.parse(JSON.parse(row.creation_request_json));
    } catch {
      refuse('recovery_required', 'creation-evidence');
    }
    if (proof.requestKey !== key) continue;
    const createdAt = Date.parse(row.created_at);
    if (found || !Number.isFinite(createdAt)) refuse('recovery_required', 'creation-identity');
    checkCreationTerms(tx, source, row.id, proof.inputHash);
    found = { id: row.id, createdAt, inputHash: proof.inputHash };
  }
  return found;
}
function checkCreationReceipt(
  tx: StorageReadTx,
  source: CreationSource,
  receipt: StoredIdempotencyReceipt
) {
  const row = creationRow(tx, source, receipt.requestKey);
  const receiptStart = Date.parse(receipt.createdAt);
  if (
    !row ||
    row.id !== receipt.responseId ||
    row.inputHash !== receipt.inputHash ||
    !Number.isFinite(receiptStart) ||
    row.createdAt !== receiptStart
  )
    refuse('recovery_required', 'creation-receipt');
}
function earlierCreation(
  tx: StorageReadTx,
  source: CreationSource,
  proof: CreationProof,
  expired: StoredIdempotencyReceipt | null,
  nowMs: number
): EarlierRequest {
  const row = creationRow(tx, source, proof.requestKey);
  if (!row) return expired ? 'unknown' : 'never-happened';
  if (row.createdAt + DEFAULT_IDEMPOTENCY_TTL_MS > nowMs) return 'unknown';
  return row.inputHash === proof.inputHash ? { repeats: row.id } : 'key-used';
}

function referenceKey(input: ReferenceCommandInput) {
  return {
    requestId: input.requestId,
    scope: {
      commandName: referenceCommand(input),
      owner: ownerDbKey(input),
      actorKind: input.actor.kind,
      actorId: input.actor.id,
    },
    semanticInput: {
      displayName: input.displayName,
      secretKind: input.secretKind,
      fields: input.fields ?? SINGLE_CONCEALED_VALUE_FIELDS,
      workersMayHold: input.workersMayHold ?? input.ownerScope === 'workspace',
      peopleMaySee: input.peopleMaySee ?? false,
      destinations: input.destinations ?? null,
      expiresAt: input.expiresAt ?? null,
    },
    responseKind: 'vault-reference',
    responseId: input.referenceId,
  };
}
const ServerRotationCommand = ReferenceAdvanceInputSchema.omit({
  now: true,
  userId: true,
  workspaceId: true,
}).extend({
  ...creationIdentity,
  ownerScope: z.literal('server'),
  serverReplacement,
  fields: VaultFieldDeclarationsSchema,
  sealed: StoredMaterialSchema.optional(),
  currentVersion: z.number().int().positive().optional(),
  expectedWriterGeneration: z.number().int().nonnegative().optional(),
});
type ServerRotationInput = z.infer<typeof ServerRotationCommand>;
export type ServerRotationRequest = Omit<
  ServerRotationInput,
  'sealed' | 'audit' | 'currentVersion' | 'expectedWriterGeneration'
>;
type RotationAnswer = RotationResult & { originalVersion: number; receiptExpired: boolean };

function rotationKey(input: ServerRotationInput) {
  const { expectedVersion, confirmedAccounts } = input.serverReplacement;
  return {
    requestId: input.requestId,
    scope: {
      owner: ownerDbKey(input),
      actorKind: input.actor.kind,
      actorId: input.actor.id,
      referenceId: input.referenceId,
    },
    semanticInput: {
      expectedVersion,
      confirmedAccounts: [...confirmedAccounts].sort((a, b) =>
        a.grantId < b.grantId ? -1 : a.grantId > b.grantId ? 1 : 0
      ),
      fields: input.fields,
      ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
      ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
      ...(input.destinations !== undefined
        ? { destinations: input.destinations && [...input.destinations].sort() }
        : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    },
    responseKind: 'vault-reference',
    responseId: input.referenceId,
  };
}

function rotationResult(tx: StorageReadTx, input: ServerRotationInput) {
  const proof = creationProof(ROTATE_SERVER, rotationKey(input));
  const row = serverRotationHistory(tx, input.referenceId).find(
    (row) => row.requestKey === proof.requestKey
  );
  if (!row?.createdAt || !row.inputHash) invalidHistory();
  return row;
}

const serverRotationCommand = {
  kind: 'write',
  op: 'vault.reference.rotate-server-command',
  families: ['core'],
  validateInput: (value: unknown) => {
    const input = ServerRotationCommand.parse(value);
    assertActorIsCaller(input.actor, input.caller);
    return input;
  },
  bindSubject: (input: ServerRotationInput) => ownerDbKey(input),
  authorize: authorizeGrantCommand,
  validateOutput: (value: unknown) => value as RotationAnswer,
  answer: {
    requested: (_ctx: StorageReadContext, input: ServerRotationInput) => input.referenceId,
    key: (result: RotationAnswer) => result.referenceId,
    freshWriteField: 'endedConnectorGrantIds',
    project: (tx: StorageReadTx, input: ServerRotationInput, source: StorageAnswerSource) => {
      const item = readVaultReferenceInTx(tx, input, input.referenceId);
      if (!item) invalidHistory();
      const row = rotationResult(tx, input);
      return { ...item, originalVersion: row.version, receiptExpired: source.receipt === null };
    },
  },
  receipt: {
    mode: 'required',
    commandName: ROTATE_SERVER,
    keyFromInput: rotationKey,
    authorizeReplay: (
      ctx: StorageReadContext,
      input: ServerRotationInput,
      receipt: StoredIdempotencyReceipt | null
    ) => {
      const auth = authorizeGrantCommand(ctx, input);
      if (auth.allowed && receipt) {
        const row = rotationResult(ctx.tx, input);
        checkRotationReceipt(ctx.tx, row, receipt);
      }
      return auth;
    },
    checkPriorEffectOnMiss: (
      tx: StorageReadTx,
      input: ServerRotationInput,
      expired: StoredIdempotencyReceipt | null,
      nowMs: number
    ): EarlierRequest => {
      if (!authorizeServerCaller(input.caller).allowed) refuse('forbidden', 'server-rotation');
      const proof = creationProof(ROTATE_SERVER, rotationKey(input));
      assertLiveRotationLinks(tx, nowMs, input.referenceId);
      const { rows, receipts } = serverRotationEvidence(tx, input.referenceId, nowMs);
      const row = rows.find((row) => row.requestKey === proof.requestKey);
      if (!row) {
        if (
          expired ||
          tx.get('SELECT 1 FROM vault_server_rotations WHERE request_key=?', proof.requestKey)
        )
          return 'unknown';
        return 'never-happened';
      }
      if (receipts.some((r) => r.requestKey === proof.requestKey)) return 'unknown';
      return row.inputHash === proof.inputHash ? { repeats: input.referenceId } : 'key-used';
    },
  },
  handler: (ctx: StorageWriteContext, input: ServerRotationInput) => {
    if (!input.audit || input.currentVersion !== input.serverReplacement.expectedVersion + 1)
      refuse('invalid_request', 'server-rotation');
    const payload = ReferenceAdvanceInputSchema.strip().parse({ ...input, now: ctx.now });
    const stored = vaultOperations.referenceAdvance.handler(ctx, payload);
    const proof = creationProof(ROTATE_SERVER, rotationKey(input));
    appendServerRotation(ctx.tx, {
      referenceId: input.referenceId,
      version: stored.currentVersion,
      ...proof,
      createdAt: ctx.now,
    });
    return stored.endedConnectorGrantIds;
  },
} as const;

export const vaultStorageOperations = defineOwnerStorageOperations('Vault', {
  ...vaultOperations,
  ...restoreOperations,
  serverRotationCommand,
  referenceCreateCommand: {
    kind: 'write',
    op: 'vault.reference.create-command',
    families: ['core', 'workspace', 'user'],
    validateInput: (value: unknown) => {
      const input = ReferenceCommand.parse(value);
      assertActorIsCaller(input.actor, input.caller);
      return input;
    },
    bindSubject: (input: ReferenceCommandInput) => ownerDbKey(input),
    authorize: authorizeGrantCommand,
    validateOutput: (value: unknown) => value as VaultReferenceRecord & { receiptExpired: boolean },
    answer: {
      requested: (_ctx: StorageReadContext, input: ReferenceCommandInput) => input.referenceId,
      key: (result: VaultReferenceRecord) => result.referenceId,
      project: (tx: StorageReadTx, input: ReferenceCommandInput, source: StorageAnswerSource) => {
        const item = readVaultReferenceInTx(tx, input, input.referenceId);
        if (!item) refuse('recovery_required', 'creation-reference');
        // An owner-only replay is the only answer without a live receipt. Keep this decision across the private comparison.
        return { ...item, receiptExpired: source.receipt === null };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'vault.reference.create',
      allocatedIdField: 'referenceId',
      keyFromInput: referenceKey,
      authorizeReplay: (
        ctx: StorageReadContext,
        input: ReferenceCommandInput,
        receipt: StoredIdempotencyReceipt | null
      ) => {
        const auth = authorizeGrantCommand(ctx, input);
        if (auth.allowed && receipt) checkCreationReceipt(ctx.tx, 'reference', receipt);
        return auth;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: ReferenceCommandInput,
        expired: StoredIdempotencyReceipt | null,
        nowMs: number
      ): EarlierRequest => earlierCreation(tx, 'reference', referenceProof(input), expired, nowMs),
    },
    handler: (ctx: StorageWriteContext, input: ReferenceCommandInput) => {
      if (!input.sealed || !isUuidV7EntityId('vault', input.referenceId))
        refuse('invalid_request', 'creation-reference');
      const payload = vaultOperations.referenceCreate.validateInput(
        ReferenceCreateInputSchema.strip().parse({ ...input, now: ctx.now })
      );
      assertTargetMatchesOwner(ctx, payload);
      if (
        !vaultOperations.referenceCreate.handler(ctx, {
          ...payload,
          creation: referenceProof(input),
        }).inserted
      )
        refuse('recovery_required', 'creation-collision');
    },
  },
});

const vaultOps = vaultStorageOperations.ops;

export function readRestoreStatus(dataRoot: string, actor: Actor) {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.restoreStatus, {
    actor,
  });
}

export async function confirmWholeRestore(dataRoot: string, actor: Actor, restoreId: string) {
  return (
    await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.restoreConfirm, {
      actor,
      restoreId,
    })
  ).value;
}

type PlaceOwner = Exclude<StorageRecordOwner, { scope: 'nanohost' }> | null;

export async function readEarlierPlaces(dataRoot: string, actor: Actor, restoreId: string) {
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  const homes = await listVaultHomesOffMain(dataRoot, true);
  const archived = new Set(
    homes.workspaces.filter((ws) => ws.lifecycleState === 'archived').map((ws) => ws.workspaceId)
  );
  const owners: PlaceOwner[] = [
    null,
    ...homes.workspaces.map(({ workspaceId }) => ({ scope: 'workspace' as const, workspaceId })),
    ...homes.userIds.map((userId) => ({ scope: 'user' as const, userId })),
  ];
  const results = [];
  for (const owner of owners) {
    try {
      const places = await client.read(target, vaultOps.places, { actor, restoreId, owner });
      for (const entry of places) results.push({ ...entry, owner });
    } finally {
      if (owner?.scope === 'workspace' && archived.has(owner.workspaceId))
        await client.closeDb(`workspace:${owner.workspaceId}`);
    }
  }
  return results;
}

export async function declareEarlierPlace(
  dataRoot: string,
  actor: Actor,
  restoreId: string,
  placeId: string,
  owner: PlaceOwner
) {
  return (
    await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), vaultOps.declarePlace, {
      actor,
      restoreId,
      placeId,
      owner,
    })
  ).value;
}

export function wholeRestorePending(dataRoot: string) {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.restorePending, {});
}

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

/** Reads the active S2 SQLite Provider head for `vault.provider-api-key-set` off-Main. */
export function readServerProviderKeyHeadOffMain(dataRoot: string, providerId: string) {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    vaultOps.providerConfigHead,
    providerId
  );
}

/** Only a consistent Server item or a confirmed absence permits removing a Provider. */
export function checkProviderKeyForRemoval(dataRoot: string, referenceId: string) {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    vaultOps.providerRemovalCheck,
    referenceId
  );
}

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
  existingUsersOnly = false
): Promise<VaultHomesInventory> {
  return getCoreStorageClient(dataRoot).read(coreTarget(dataRoot), vaultOps.homesList, {
    existingUsersOnly,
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

export type VaultReferenceCommand = Omit<
  CreateVaultReferenceInput,
  'referenceId' | 'sealed' | 'now' | 'login'
> & {
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly actor: z.infer<typeof ActorRefSchema>;
};
export async function runReferenceCommand(
  dataRoot: string,
  command: VaultReferenceCommand,
  write?: {
    referenceId: string;
    sealed: CreateVaultReferenceInput['sealed'];
    audit?: PreparedAuditEvent;
  }
) {
  const target = await resolveVaultTarget(dataRoot, command, write ? 'write' : 'read');
  const input = {
    ...command,
    fields: command.fields ? [...command.fields] : undefined,
    destinations: command.destinations ? [...command.destinations] : command.destinations,
    referenceId: write?.referenceId ?? 'pending',
    ...write,
  };
  const client = getCoreStorageClient(dataRoot);
  const replay = () => client.findReplay(target, vaultOps.referenceCreateCommand, input);
  return write
    ? decidedWrite(() => client.write(target, vaultOps.referenceCreateCommand, input), replay)
    : replay();
}

export async function createVaultReferenceOffMain(
  dataRoot: string,
  input: CreateVaultReferenceInput & {
    readonly subscriptionObservation?: SubscriptionObservationUpdateInput | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
  }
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
        ...(input.subscriptionObservation !== undefined
          ? { subscriptionObservation: input.subscriptionObservation }
          : {}),
        ...(input.providerKeyBinding !== undefined
          ? { providerKeyBinding: input.providerKeyBinding }
          : {}),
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

type RotationResult = VaultReferenceRecord & { readonly endedConnectorGrantIds?: string[] };
export function findServerRotation(dataRoot: string, request: ServerRotationRequest) {
  return getCoreStorageClient(dataRoot).findReplay(
    coreTarget(dataRoot),
    vaultOps.serverRotationCommand,
    request
  );
}

/** A competing commit won after the backend read. Only the unlocked Vault may decide equality. */
export class ServerRotationReplay extends Error {
  constructor(readonly answer: RotationAnswer) {
    super('The original Server rotation needs a private comparison.');
  }
}

async function commitServerRotation(
  dataRoot: string,
  request: ServerRotationRequest,
  input: AdvanceActiveVaultReferenceVersionInput & {
    readonly audit?: PreparedAuditEvent | undefined;
  }
) {
  const target = coreTarget(dataRoot);
  const client = getCoreStorageClient(dataRoot);
  const result = await decidedWrite<{ value: RotationAnswer; replayed: boolean }>(
    () =>
      client.write(target, vaultOps.serverRotationCommand, {
        ...request,
        currentVersion: input.currentVersion,
        expectedWriterGeneration: input.expectedWriterGeneration,
        sealed: input.sealed,
        audit: input.audit,
      }),
    async () => {
      const prior = await findServerRotation(dataRoot, request);
      const item = await readVaultItem(dataRoot, request, request.referenceId);
      if (!prior) {
        if (!item || item.reference.currentVersion !== request.serverReplacement.expectedVersion)
          throw new Error('Unknown Server rotation result.');
        return null;
      }
      if (!committedReference(item, input.currentVersion, input.sealed))
        throw new Error('Unconfirmed Server rotation result.');
      return { value: prior.value, replayed: false };
    }
  );
  if (result.replayed) throw new ServerRotationReplay(result.value);
  return result;
}

export async function advanceVaultReferenceOffMain(
  dataRoot: string,
  input: AdvanceActiveVaultReferenceVersionInput & {
    readonly serverRotation?: ServerRotationRequest;
    readonly actor?: ActorRef | undefined;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly workersMayHold?: boolean | undefined;
    readonly peopleMaySee?: boolean | undefined;
    readonly destinations?: readonly string[] | null | undefined;
    readonly expiresAt?: string | null | undefined;
    readonly subscriptionObservation?: SubscriptionObservationUpdateInput | undefined;
    readonly audit?: PreparedAuditEvent | undefined;
    readonly onEndingDispatchFailed?: (() => void) | undefined;
  }
): Promise<RotationResult> {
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
  let value: RotationResult;
  try {
    ({ value } = input.serverRotation
      ? await commitServerRotation(dataRoot, input.serverRotation, input)
      : await decidedWrite(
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
              ...(input.workersMayHold !== undefined
                ? { workersMayHold: input.workersMayHold }
                : {}),
              ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
              ...(input.destinations !== undefined
                ? { destinations: input.destinations === null ? null : [...input.destinations] }
                : {}),
              ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
              ...(input.subscriptionObservation !== undefined
                ? { subscriptionObservation: input.subscriptionObservation }
                : {}),
              ...(input.providerKeyBinding !== undefined
                ? { providerKeyBinding: input.providerKeyBinding }
                : {}),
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
  vaultReferenceId: string
): Promise<VaultGrantRecord[]> {
  const found: VaultGrantRecord[] = [];
  for (const { workspaceId } of (await listVaultHomesOffMain(dataRoot)).workspaces) {
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const filter = { vaultReferenceId, onlyTarget: true };
    try {
      found.push(...(await listVaultGrantsOffMain(dataRoot, owner, filter)));
    } catch {
      // The login is already closed in the database of its owner.
    }
  }
  return found;
}

export async function revokeVaultReferenceOffMain(
  dataRoot: string,
  input: {
    readonly providerSubscriptionAccount?: StoredMaterial['providerSubscriptionAccount'];
    readonly subscriptionObservation?: SubscriptionObservationUpdateInput | undefined;
    readonly actor?: ActorRef | undefined;
    readonly referenceId: string;
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly now?: (() => string) | string | undefined;
    readonly markStopRequestedAt?: string | undefined;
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
    ...(input.subscriptionObservation !== undefined
      ? { subscriptionObservation: input.subscriptionObservation }
      : {}),
    actor: changeActor(input),
    ownerScope: owner.ownerScope,
    ...(owner.workspaceId !== undefined ? { workspaceId: owner.workspaceId } : {}),
    ...(owner.userId !== undefined ? { userId: owner.userId } : {}),
    referenceId: input.referenceId,
    ...(nowStr !== undefined ? { now: nowStr } : {}),
    ...(input.markStopRequestedAt !== undefined
      ? { markStopRequestedAt: input.markStopRequestedAt }
      : {}),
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
  if (owner.ownerScope !== 'user') return value.reference;
  return finishWithdrawal(value.reference, async (attempt) => {
    for (const grant of await workspaceGrantsOf(dataRoot, input.referenceId)) {
      if (grant.status !== 'revoked') {
        await attempt(() =>
          revokeVaultGrantOffMain(dataRoot, {
            grantId: grant.grantId,
            actor: request.actor,
            owner: { ownerScope: 'workspace', workspaceId: grant.workspaceId! },
            now: nowStr,
          })
        );
      }
    }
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
  return value;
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

export async function inspectServerConnectorGrant(
  dataRoot: string,
  input: ServerConnectorGrantCheck
): Promise<ServerConnectorGrantEligibility | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    vaultOps.inspectServerConnector,
    input
  );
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

export async function currentConsent(
  dataRoot: string,
  input: Omit<z.infer<typeof ShareCreate>, 'shareId'>,
  shareId: string
) {
  const [stored] = await getCoreStorageClient(dataRoot).read(
    userTarget(dataRoot, input.userId),
    vaultOps.shareList,
    { userId: input.userId, shareId, workspaceId: input.workspaceId }
  );
  if (!stored) refuse('recovery_required', 'share-create-readback');
  return stored;
}
export async function findShareCreation(
  dataRoot: string,
  input: Omit<z.infer<typeof ShareCreate>, 'shareId'>
) {
  const result = await getCoreStorageClient(dataRoot).findReplay(
    userTarget(dataRoot, input.userId),
    vaultOps.shareCreate,
    { ...input, shareId: 'pending' }
  );
  return result ? { shareId: result.value } : null;
}
export async function createVaultShareOffMain(
  dataRoot: string,
  input: z.infer<typeof ShareCreate>
) {
  const client = getCoreStorageClient(dataRoot);
  const target = userTarget(dataRoot, input.userId);
  const { value } = await decidedWrite(
    () => client.write(target, vaultOps.shareCreate, input),
    () => client.findReplay(target, vaultOps.shareCreate, input)
  );
  return { shareId: value };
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
  const result = await inspectSession(dataRoot, grant, responsibleUserId);
  return result?.status === 'usable' ? result.reference : null;
}

/** Internal selection only. The caller checks its exact use and audience before disclosing a reason. */
export async function inspectSession(
  dataRoot: string,
  selected: VaultGrantRecord,
  responsibleUserId?: string | null
) {
  if (grantUseRefusal(selected, Date.now())) return null;
  const owner = grantedItemOwner(selected);
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  const [item] = await getCoreStorageClient(dataRoot).read(target, vaultOps.materialRead, {
    ...owner,
    referenceId: selected.vaultReferenceId,
    metadataOnly: true,
    inspectGrant: {
      grantId: selected.grantId,
      responsibleUserId,
      ...(selected.referenceUserId && selected.workspaceId
        ? { consumerWorkspaceId: selected.workspaceId }
        : {}),
    },
  });
  const now = Date.now();
  if (!item || !isDeepStrictEqual(item.inspectedGrant, selected) || grantUseRefusal(selected, now))
    return null;
  const refusal = materialRefusal(item, now);
  if (refusal && refusal !== 'login-required') return null;
  return { status: refusal ?? ('usable' as const), reference: item.reference };
}

/** The Gateway has proved a definite end. Never repeat the exchange to settle a lost answer. */
export async function invalidateSession(dataRoot: string, input: SessionDelivery) {
  const target = await resolveVaultTarget(dataRoot, input.owner, 'write');
  const client = getCoreStorageClient(dataRoot);
  return decidedWrite(
    async () => (await client.write(target, vaultOps.sessionInvalidate, input)).value,
    async () => {
      const use = await client.read(target, vaultOps.useGet, {
        dbKey: target.dbKey,
        useId: input.useId,
      });
      requireSessionDelivery(input, use);
      const [item] = await client.read(target, vaultOps.materialRead, {
        ...input.owner,
        referenceId: input.referenceId,
        metadataOnly: true,
      });
      if (
        item?.materialVersion !== input.materialVersion ||
        item.reference.currentVersion !== input.materialVersion
      )
        throw new Error('The observed Vault version is no longer available for inspection.');
      return item.session?.invalidatedAt ? ('ended' as const) : null;
    }
  );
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
  let value: { readonly grant: VaultGrantRecord };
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
  return value.grant;
}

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
    };
    try {
      ({ value } = await decidedWrite(
        () => getCoreStorageClient(dataRoot).write(target, vaultOps.grantNarrow, request),
        async () => {
          const [revokedGrant, grant] = await Promise.all([
            getVaultGrantOffMain(dataRoot, sourceGrant, input.grantId),
            getVaultGrantOffMain(dataRoot, sourceGrant, input.replacementGrantId),
          ]);
          return revokedGrant && grant ? { value: { revokedGrant, grant } } : null;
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
    return { revokedGrant: value.revokedGrant, grant: value.grant };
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
} & (
    | {
        readonly replacement?: never;
        readonly authorizingActor?: never;
        readonly expectedVersion?: number;
      }
    | {
        readonly replacement: VaultReplacement;
        readonly authorizingActor: StoragePolicyActor;
        readonly expectedVersion: number;
      }
  );

function buildGrantCreateCommandPayload(input: VaultGrantCreateCommandParams) {
  return {
    ...(input.replacement
      ? { replacement: input.replacement, authorizingActor: input.authorizingActor }
      : {}),
    ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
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
    try {
      ({ value } = await decidedWrite<{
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
  // Resolve the selected generation even during an archive drain; the worker enforces `whileArchiving`.
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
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

export interface MarkVaultHolderEndedResult {
  readonly ownerKey: string;
  readonly endedCount: number;
}

// A personal binding can have its result in the consumer Workspace or the User
// store. Order the other-store read and the write together for each affected use.
// Reserve the full set before waiting. No Host wait is inside this order.
const bindingWrites = new WeakMap<CoreStorageClient, Map<string, Promise<void>>>();

async function withBindingResults<T>(
  dataRoot: string,
  useIds: readonly string[],
  decide: () => Promise<T>
): Promise<T> {
  if (!useIds.length) return decide();
  const client = getCoreStorageClient(dataRoot);
  const writes = bindingWrites.get(client) ?? new Map<string, Promise<void>>();
  bindingWrites.set(client, writes);
  const preceding = useIds.map((id) => writes.get(id));
  const { promise, resolve } = Promise.withResolvers<void>();
  for (const id of useIds) writes.set(id, promise);
  try {
    await Promise.all(preceding);
    return await decide();
  } finally {
    resolve();
    for (const id of useIds) if (writes.get(id) === promise) writes.delete(id);
  }
}

/** Resolve the original request before any path consumes its mark. A binding
 * result can be in the consumer Workspace even after ordinary revocation. */
async function withdrawalOf(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  use: VaultUseRecord
): Promise<WithdrawalScope | null> {
  if (owner.ownerScope === 'server' || !isOpenWorkerUse(use) || !use.stopRequestedAt) return null;
  const identity = useIdentity(use);
  if (use.injectionPath === 'runtime-token') return { identity, binding: 'none', whole: true };
  const workspaceId = use.consumerWorkspaceId ?? use.workspaceId;
  const command = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    vaultOps.auditLookup,
    {
      kind: 'withdrawal-command',
      workspaceId,
      userId: owner.userId ?? null,
      useId: use.useId,
      grantId: use.grantId,
      referenceId: use.vaultReferenceId,
    }
  );
  if (command !== 'none' && command !== 'both' && command !== 'binding' && command !== 'whole')
    refuse('recovery_required', 'withdrawal-command');
  const whole = command === 'whole' || command === 'both';
  let binding: WithdrawalScope['binding'] =
    command === 'binding' || command === 'both' ? 'requested' : 'none';
  if (
    owner.ownerScope === 'user' &&
    workspaceId &&
    use.grantId &&
    (binding === 'requested' || !whole) &&
    (use.injectionPath === 'runtime-env' || use.injectionPath === 'runtime-file')
  ) {
    const events = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    for (const event of events) {
      if (
        event.action !== resultAction ||
        event.resource !== `vault-use:${use.useId}` ||
        event.vaultGrantId !== use.grantId
      )
        continue;
      if (event.outcome === 'succeeded') {
        binding = 'answered';
        break;
      }
      if (event.outcome === 'unknown') binding = 'requested';
    }
  }
  return { identity, binding, whole };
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
        readonly mode: 'program-place';
        readonly currentPlace: z.infer<typeof ProgramHolderPlaceSchema>;
        readonly endedAt?: string;
      }
): Promise<MarkVaultHolderEndedResult> {
  const bindings = owner.ownerScope === 'user' && input.mode === 'use-ids' ? input.useIds : [];
  return withBindingResults(dataRoot, bindings, async () => {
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
            mode: input.mode,
            scopes: await Promise.all(
              input.useIds.map(async (id) => {
                const use = await getVaultUseRecordOffMain(dataRoot, owner, id);
                return use ? withdrawalOf(dataRoot, owner, use) : null;
              })
            ),
            useIds: [...input.useIds],
            proof: encodeHolderEndProof(input.proof),
          }
        : { ...base, mode: input.mode, currentPlace: input.currentPlace };
    const { value } = await getCoreStorageClient(dataRoot).write(
      target,
      vaultOps.useMarkHolderEnded,
      payload
    );
    return value;
  });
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
    ...(input.openLaunchIds ? { openLaunchIds: [...input.openLaunchIds] } : {}),
    ...(input.markUsedAtOrAfter ? { markUsedAtOrAfter: input.markUsedAtOrAfter } : {}),
  });
  return value as { readonly markedCount: number };
}

/** Recheck the exact affected uses before the measured answer. A stop-wish scan
 * finds launches to stop. It is never the inventory that decides this result. */
export async function recordWithdrawalOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  event: PreparedAuditEvent,
  newQuarantine = false,
  pendingLogins?: PreparedAuditEvent[],
  inheritedAttempts?: string[]
) {
  const resource = event.resource!;
  const client = getCoreStorageClient(dataRoot);
  const target = await resolveVaultTarget(dataRoot, owner, 'write');
  const proved: z.infer<typeof measuredResult>['proved'] = [];
  let personalBinding = false;
  let uses: VaultUseRecord[] = [];
  let result = event;
  const incomplete = (error: unknown) => {
    logRedactedErrorCause('vault.withdrawal_inspection_incomplete', error);
    result = {
      ...event,
      outcome: 'unknown',
      severity: 'warning',
      summary: 'Credential holders may remain after emergency withdrawal.',
    };
  };
  if (event.outcome === 'succeeded' && !event.vaultGrantId) {
    try {
      uses = (await openWorkerUsesOffMain(dataRoot, owner)).filter(
        (use) => resource === `vault-reference:${use.vaultReferenceId}`
      );
    } catch (error) {
      incomplete(error);
    }
  }
  const bindings = event.vaultGrantId
    ? [resource.slice('vault-use:'.length)]
    : owner.ownerScope === 'user'
      ? uses.map((use) => use.useId)
      : [];
  return withBindingResults(dataRoot, bindings, async () => {
    if (result.outcome === 'succeeded') {
      try {
        if (event.vaultGrantId && owner.workspaceId) {
          const useId = resource.slice('vault-use:'.length);
          const grant = await getVaultGrantOffMain(dataRoot, owner, event.vaultGrantId);
          if (!grant) refuse('recovery_required', 'withdrawal-grant');
          const supplier: VaultOwnerScopeTarget = grant.referenceUserId
            ? { ownerScope: 'user', userId: grant.referenceUserId }
            : owner;
          const use = await getVaultUseRecordOffMain(dataRoot, supplier, useId);
          if (
            !use ||
            use.grantId !== grant.grantId ||
            use.vaultReferenceId !== grant.vaultReferenceId ||
            (use.consumerWorkspaceId ?? use.workspaceId) !== owner.workspaceId
          )
            refuse('recovery_required', 'withdrawal-use');
          if (grant.referenceUserId) {
            const home = await resolveVaultTarget(dataRoot, supplier, 'read');
            const covered = await client.read(home, vaultOps.auditLookup, {
              kind: 'binding-result',
              userId: grant.referenceUserId,
              useId,
              grantId: grant.grantId,
              workspaceId: owner.workspaceId,
            });
            if (covered === true) return;
            if (covered !== false) refuse('recovery_required', 'withdrawal-binding-result');
            personalBinding = true;
          }
          uses = isOpenWorkerUse(use) ? [use] : [];
        }
        const ends = await readWorkerHolderEndProofsOffMain(
          dataRoot,
          uses.map((use) => workerEndQuery(use))
        );
        for (const use of uses) {
          const end = ends.get(use.useId);
          if (!end) refuse('recovery_required', 'withdrawal-unproved');
          if (!personalBinding)
            proved.push({
              useId: use.useId,
              identity: useIdentity(use),
              scope: await withdrawalOf(dataRoot, owner, use),
              ...end,
            });
        }
      } catch (error) {
        incomplete(error);
      }
    }
    const { value } = await client.write(target, vaultOps.useStopWish, {
      ...owner,
      action: 'measure',
      inheritedAttempts,
      event: result,
      pendingLogins,
      newQuarantine,
      proved,
      personalBinding,
    });
    return value === true;
  });
}

/** Record only the selected uses. A lost reply must be checked against this owner before retry. */
export async function commitWorkerEndsOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  uses: readonly VaultUseRecord[],
  mayReport = false,
  pendingLogins?: PreparedAuditEvent[]
): Promise<string[]> {
  if (!uses.length) return [];
  const bindings = owner.ownerScope === 'user' ? uses.map((use) => use.useId) : [];
  return withBindingResults(dataRoot, bindings, async () => {
    const target = await resolveVaultTarget(dataRoot, owner, 'read');
    const client = getCoreStorageClient(dataRoot);
    const selection = await Promise.all(
      uses.map(async (use) => ({
        useId: use.useId,
        stopRequestedAt: use.stopRequestedAt,
        scope: mayReport ? await withdrawalOf(dataRoot, owner, use) : null,
      }))
    );
    const write = async () => {
      if (owner.ownerScope === 'workspace' && owner.workspaceId) {
        const { value } = await client.write(target, vaultOps.settleWorkerEnds, {
          ownerScope: 'workspace',
          workspaceId: owner.workspaceId,
          uses: selection,
        });
        return selection.filter((_, index) => value[index]).map((item) => item.useId);
      }
      if (owner.ownerScope === 'workspace') return [];
      const proved = await readWorkerHolderEndProofsOffMain(
        dataRoot,
        uses.map((use) => workerEndQuery(use))
      );
      const entries: z.infer<typeof externalEndInput>['uses'] = [];
      for (const [index, use] of uses.entries()) {
        const end = proved.get(use.useId);
        if (!end) continue;
        entries.push({ ...selection[index]!, identity: useIdentity(use), ...end });
      }
      if (!entries.length) return [];
      const { value } = await client.write(target, vaultOps.useStopWish, {
        action: 'settle-workers',
        pendingLogins,
        ownerScope: owner.ownerScope,
        userId: owner.userId ?? undefined,
        uses: entries,
      });
      const decisions = z.array(z.boolean()).length(entries.length).parse(value);
      return entries.filter((_, index) => decisions[index]).map((item) => item.useId);
    };
    return decidedWrite(write, async () => {
      const ended: string[] = [];
      for (const use of uses) {
        const row = await client.read(target, vaultOps.useGet, {
          dbKey: target.dbKey,
          useId: use.useId,
        });
        if (
          !row ||
          row.launchId !== use.launchId ||
          row.holderId !== use.holderId ||
          !isDeepStrictEqual(row.holderPlace, use.holderPlace) ||
          row.stopRequestedAt !== use.stopRequestedAt ||
          row.vaultReferenceId !== use.vaultReferenceId ||
          !row.holderEndedAt ||
          (row.holderEndProof !== 'release' && row.holderEndProof !== 'later-epoch')
        )
          return null;
        ended.push(row.useId);
      }
      return ended;
    });
  });
}

export async function openWorkerUsesOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget
): Promise<VaultUseRecord[]> {
  const target = await resolveVaultTarget(dataRoot, owner, 'read');
  const rows = await getCoreStorageClient(dataRoot).read(target, vaultOps.useList, {
    dbKey: target.dbKey,
    holderKind: 'worker',
    outcome: 'succeeded',
  });
  return rows
    .filter(isOpenWorkerUse)
    .map((row) => (owner.userId ? { ...row, userId: owner.userId } : row));
}

/** Store whose open emergency stop wishes could not be read during a scan. */
export interface UnreadStopWishStore {
  readonly storeKey: string;
  readonly workspaceId: string | null;
  readonly error: unknown;
}

/** Lists every open stop wish (`stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`) across Core, Workspaces, and existing User DBs. */
export async function listOpenStopRequestedUsesOffMain(
  dataRoot: string,
  includeOrdinary = false
): Promise<{
  readonly uses: readonly VaultUseRecord[];
  readonly unread: readonly UnreadStopWishStore[];
}> {
  const read = (owner: VaultOwnerScopeTarget) =>
    includeOrdinary
      ? openWorkerUsesOffMain(dataRoot, owner)
      : listVaultUseRecordsOffMain(dataRoot, owner, { openStopWishOnly: true });
  const uses: VaultUseRecord[] = [];
  const unread: UnreadStopWishStore[] = [];
  try {
    uses.push(...(await read({ ownerScope: 'server' })));
  } catch (error) {
    unread.push({ storeKey: 'server', workspaceId: null, error });
  }
  try {
    const homes = await listVaultHomesOffMain(dataRoot, true);
    for (const { workspaceId, lifecycleState } of homes.workspaces) {
      // Archived Workspaces cannot hold open Sandboxes and stay closed/clean at rest after boot migration.
      if (lifecycleState === 'archived') continue;
      try {
        uses.push(...(await read({ ownerScope: 'workspace', workspaceId })));
      } catch (error) {
        unread.push({ storeKey: `workspace:${workspaceId}`, workspaceId, error });
      }
    }
    for (const userId of homes.userIds) {
      try {
        uses.push(...(await read({ ownerScope: 'user', userId })));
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
    readonly launchId?: string;
    readonly connectionId?: string;
    readonly holderKind?: 'worker' | 'program';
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

  // A normal read repairs ordinary releases without consuming an emergency stop request.
  if (!filter?.openStopWishOnly) {
    const candidates = rows.filter((use) => use.stopRequestedAt === null && isOpenWorkerUse(use));
    if (candidates.length) {
      const ended = await commitWorkerEndsOffMain(dataRoot, owner, candidates).catch(() => []);
      if (ended.length) {
        const current = await getCoreStorageClient(dataRoot).read(target, vaultOps.useList, {
          ...(filter ?? {}),
          dbKey: target.dbKey,
        });
        return owner.userId ? current.map((row) => ({ ...row, userId: owner.userId })) : current;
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

const SAFE_SERVER_PROVIDER_KEY_REF_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SERVER_PROVIDER_KEY_SECRET_REF = /^vault:\/\/[A-Za-z0-9_-]{1,128}$/;

function readServerProviderKeyHeadInTx(
  tx: StorageReadTx,
  providerId: string
): {
  readonly revisionId: string;
  readonly credentialSourceKind: string;
  readonly secretRef: string | null;
  readonly keylessApiKeyProvider: boolean;
} | null {
  const hasBodies =
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'config_provider_bodies'`
    )?.ok === 1;
  if (!hasConfigTables(tx) || !hasBodies) {
    refuse('recovery_required', 'provider-config-tables-missing');
  }

  const sql: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      tx.get<T>(query, ...params),
    all: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      tx.all<T>(query, ...params),
    run: () => {
      refuse('invalid_request', 'provider-config-readonly-tx', 'execute');
    },
  };
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider' as const,
    instanceId: providerId,
  };

  let head: ReturnType<
    typeof readConfigHeadInTx<import('@openkit/config-schema').ProviderConfigV2>
  >;
  try {
    head = readConfigHeadInTx(sql, providerKindDescriptor, key);
  } catch (cause) {
    refuse('recovery_required', 'provider-config-body-invalid', 'execute', cause);
  }
  if (!head || head.removed) return null;
  if (!head.document || head.document.id !== providerId) {
    refuse('recovery_required', 'provider-config-body-invalid');
  }
  const cs = head.document.credentialSource;
  return {
    revisionId: head.revisionId,
    credentialSourceKind: cs.kind,
    secretRef: cs.kind === 'vault-key' ? cs.secretRef : null,
    keylessApiKeyProvider: isKeylessApiKeyProvider(head.document),
  };
}

function assertServerProviderKeyBindingInTx(
  ctx: StorageWriteContext,
  referenceId: string,
  guard: ServerProviderKeyWriteGuard
): void {
  if (ctx.scope !== 'core') {
    refuse('invalid_request', 'provider-key-binding-scope', 'validate');
  }
  const expectedRefId = parseServerProviderKeySecretRef(guard.expectedSecretRef);
  if (expectedRefId !== referenceId) {
    refuse('invalid_request', 'provider-key-binding-reference-mismatch', 'validate');
  }
  const head = readServerProviderKeyHeadInTx(ctx.tx, guard.providerId);
  if (!head) {
    refuse('not_found', 'provider-key-profile-removed');
  }
  if (head.revisionId !== guard.expectedRevisionId || head.secretRef !== guard.expectedSecretRef) {
    refuse('vault_reference_conflict', 'provider-key-profile-changed');
  }
}

/** Worker-safe runtime validator matching `@openkit/app-api-schemas` `ConfigProviderKeyBindingSchema`. */
const ServerProviderKeyBindingSchema = z.discriminatedUnion('state', [
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF),
      state: z.literal('active'),
      materialVersion: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF),
      state: z.literal('revoked'),
    })
    .strict(),
  z
    .object({
      secretRef: z.string().regex(SERVER_PROVIDER_KEY_SECRET_REF),
      state: z.literal('absent'),
    })
    .strict(),
]);

/** Result of withdrawing or confirming a Server `provider-api-key` inside the winning Core tx. */
export interface WithdrawServerProviderKeyResult {
  readonly referenceId: string;
  readonly secretRef: string;
  readonly previousState: 'active' | 'revoked' | 'absent';
  readonly previousMaterialVersion: number | null;
  readonly withdrewActiveKey: boolean;
  readonly revokedGrantIds: readonly string[];
}

/** Extracts and validates a `vault://<id>` Server provider API-key reference ID. */
export function parseServerProviderKeySecretRef(secretRef: string): string {
  if (!secretRef.startsWith('vault://')) {
    refuse('invalid_request', 'provider-key-secret-ref-invalid', 'validate');
  }
  const referenceId = secretRef.slice('vault://'.length);
  if (!isEntityId('vault', referenceId) || !SAFE_SERVER_PROVIDER_KEY_REF_ID.test(referenceId)) {
    refuse('invalid_request', 'provider-key-secret-ref-invalid', 'validate');
  }
  return referenceId;
}

/**
 * Synchronous Core-transaction Vault owner inspection for one Server `provider-api-key` reference
 * (Decision 9022 / S2 §§4.7–4.8). Validates Vault tables, exact Server scope, exact
 * `provider-api-key` kind, absence of subscription pairing, and matching sealed material; handles
 * proved absence and proved revocation separately from damaged/malformed owner state.
 */
export function inspectServerProviderKeyBindingInTx(
  tx: StorageReadTx,
  secretRef: string
): ConfigProviderKeyBinding {
  const referenceId = parseServerProviderKeySecretRef(secretRef);
  const hasReferencesTable =
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'vault_references'`
    )?.ok === 1;
  const hasMaterialTable =
    tx.get<{ readonly ok: number }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'vault_material'`
    )?.ok === 1;
  if (!hasReferencesTable || !hasMaterialTable) {
    refuse('recovery_required', 'provider-key-vault-tables-missing');
  }

  const rawScope = tx.get<{
    readonly owner_scope: string;
    readonly workspace_id: string | null;
    readonly user_id: string | null;
    readonly subscription_provider_id: string | null;
    readonly subscription_account_slot_id: string | null;
  }>(
    `SELECT owner_scope, workspace_id, user_id, subscription_provider_id, subscription_account_slot_id
     FROM vault_references WHERE reference_id = ?`,
    referenceId
  );

  if (!rawScope) {
    if (tx.get('SELECT 1 AS ok FROM vault_material WHERE reference_id = ?', referenceId)) {
      refuse('recovery_required', 'provider-key-without-reference');
    }
    return { secretRef, state: 'absent' };
  }

  if (
    rawScope.owner_scope !== 'server' ||
    rawScope.workspace_id !== null ||
    rawScope.user_id !== null
  ) {
    refuse('recovery_required', 'provider-key-owner-scope');
  }
  if (
    rawScope.subscription_provider_id !== null ||
    rawScope.subscription_account_slot_id !== null
  ) {
    refuse('recovery_required', 'provider-key-state');
  }

  let item: VaultStoredItem | undefined;
  try {
    [item] = storedItems({ tx, scope: 'core' }, { ownerScope: 'server', referenceId });
  } catch {
    refuse('recovery_required', 'provider-key-state');
  }
  if (
    !item ||
    item.reference.referenceId !== referenceId ||
    item.reference.secretKind !== 'provider-api-key' ||
    item.pair !== undefined
  ) {
    refuse('recovery_required', 'provider-key-state');
  }

  const { reference, materialVersion, sealed } = item;
  if (reference.status === 'active') {
    if (
      reference.endedAt !== null ||
      !Number.isInteger(reference.currentVersion) ||
      reference.currentVersion <= 0 ||
      materialVersion !== reference.currentVersion ||
      sealed === undefined
    ) {
      refuse('recovery_required', 'provider-key-state');
    }
    return {
      secretRef,
      state: 'active',
      materialVersion: reference.currentVersion,
    };
  }

  if (reference.status === 'revoked') {
    if (
      materialVersion !== null ||
      tx.get('SELECT 1 AS ok FROM vault_material WHERE reference_id = ?', referenceId)
    ) {
      refuse('recovery_required', 'provider-key-state');
    }
    return { secretRef, state: 'revoked' };
  }

  refuse('recovery_required', 'provider-key-state');
}

/**
 * Synchronous Core-transaction Vault owner withdrawal executed inside the winning Provider removal
 * transaction (Decision 9022 / S2 §§4.7–4.8). Re-verifies the reviewed non-secret binding against
 * exact current Vault state and material version (refusing completed rotation with `conflict`),
 * revokes the reference and deletes its `vault_material` atomically when active, and leaves
 * proved absent or already-revoked states unchanged with zero Vault writes.
 */
export function withdrawServerProviderKeyInTx(
  tx: StorageWriteTx,
  args: {
    readonly secretRef: string;
    readonly expectedBinding: ConfigProviderKeyBinding;
    readonly actor: ActorRef;
    readonly now: string;
  }
): WithdrawServerProviderKeyResult {
  const parsedBinding = ServerProviderKeyBindingSchema.safeParse(args.expectedBinding);
  if (!parsedBinding.success) {
    refuse('invalid_request', 'provider-key-binding-invalid', 'validate');
  }
  const parsedActor = ActorRefSchema.safeParse(args.actor);
  if (!parsedActor.success) {
    refuse('invalid_request', 'provider-key-actor-invalid', 'validate');
  }
  const referenceId = parseServerProviderKeySecretRef(args.secretRef);
  if (parsedBinding.data.secretRef !== args.secretRef) {
    refuse('conflict', 'provider-key-binding-mismatch', 'validate');
  }

  const actual = inspectServerProviderKeyBindingInTx(tx, args.secretRef);
  if (actual.state !== parsedBinding.data.state) {
    refuse('conflict', 'provider-key-state-changed', 'validate');
  }
  if (
    actual.state === 'active' &&
    parsedBinding.data.state === 'active' &&
    actual.materialVersion !== parsedBinding.data.materialVersion
  ) {
    refuse('conflict', 'provider-key-version-changed', 'validate');
  }

  if (actual.state === 'absent') {
    return {
      referenceId,
      secretRef: args.secretRef,
      previousState: 'absent',
      previousMaterialVersion: null,
      withdrewActiveKey: false,
      revokedGrantIds: [],
    };
  }
  if (actual.state === 'revoked') {
    return {
      referenceId,
      secretRef: args.secretRef,
      previousState: 'revoked',
      previousMaterialVersion: null,
      withdrewActiveKey: false,
      revokedGrantIds: [],
    };
  }

  const serverOwner: VaultOwnerScopeTarget = { ownerScope: 'server' };
  const reference = readVaultReferenceInTx(tx, serverOwner, referenceId);
  if (
    !reference ||
    reference.status !== 'active' ||
    reference.currentVersion !== actual.materialVersion
  ) {
    refuse('recovery_required', 'provider-key-state');
  }

  const writer = vaultCredentialWriterOf(reference);
  if (writer.mode === 'gateway' && writer.state !== 'fenced') {
    writeCredentialWriterInTx(
      tx,
      referenceId,
      {
        ...writer,
        generation: nextWriterGeneration(writer),
        state: 'fenced',
      },
      args.now
    );
  }

  const actorJson = JSON.stringify(parsedActor.data);
  const updated = tx.run(
    `UPDATE vault_references SET status = 'revoked', updated_at = ?, ended_at = ?,
     ended_by_json = ?, ended_reason = 'withdrawn'
     WHERE reference_id = ? AND status = 'active' AND current_version = ?`,
    args.now,
    args.now,
    actorJson,
    referenceId,
    actual.materialVersion
  );
  if (updated.changes !== 1) {
    refuse('conflict', 'provider-key-version-changed');
  }

  deleteVaultValue(tx, referenceId);
  if (tx.get('SELECT 1 AS ok FROM vault_material WHERE reference_id = ?', referenceId)) {
    refuse('recovery_required', 'provider-key-material-erase-incomplete');
  }

  const targetGrants = listVaultGrantsInTx(tx, serverOwner, {
    vaultReferenceId: referenceId,
    onlyTarget: true,
  });
  const revokedGrantIds: string[] = [];
  for (const grant of targetGrants) {
    revokedGrantIds.push(grant.grantId);
    if (grant.status === 'active') {
      endGrant(tx, grant.grantId, args.now, actorJson, 'item-withdrawn');
    }
  }

  return {
    referenceId,
    secretRef: args.secretRef,
    previousState: 'active',
    previousMaterialVersion: actual.materialVersion,
    withdrewActiveKey: true,
    revokedGrantIds,
  };
}

/** Result of provisioning one initial Server `provider-api-key` inside the winning Core tx. */
export interface ProvisionServerProviderKeyResult {
  readonly referenceId: string;
  readonly secretRef: string;
  readonly materialVersion: 1;
  readonly reference: VaultReferenceRecord;
}

/**
 * Synchronous Core-transaction Vault owner creation for a brand-new Server `provider-api-key`
 * reference paired with initial `vault-key` Provider creation (Decision 9062).
 * Refuses existing active or revoked references with `conflict`, refuses damaged or missing Vault
 * tables with `recovery_required`, and inserts `vault_references` + `vault_material` v1 atomically
 * inside the caller's Core write transaction without persisting plaintext or digests.
 */
export function provisionServerProviderKeyInTx(
  tx: StorageWriteTx,
  args: {
    readonly secretRef: string;
    readonly sealed: StoredMaterial;
    readonly actor: ActorRef;
    readonly now: string;
  }
): ProvisionServerProviderKeyResult {
  const parsedActor = ActorRefSchema.safeParse(args.actor);
  if (!parsedActor.success) {
    refuse('invalid_request', 'provider-key-actor-invalid', 'validate');
  }
  const parsedSealed = StoredMaterialSchema.safeParse(args.sealed);
  if (!parsedSealed.success || parsedSealed.data.providerSubscriptionAccount !== undefined) {
    refuse('invalid_request', 'provider-key-sealed-invalid', 'validate');
  }
  const referenceId = parseServerProviderKeySecretRef(args.secretRef);

  const actual = inspectServerProviderKeyBindingInTx(tx, args.secretRef);
  if (actual.state !== 'absent') {
    refuse('conflict', 'provider-key-already-exists', 'validate');
  }

  const inserted = tx.run(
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
      updated_at,
      creation_request_json
    ) VALUES (?, 'Provider API key', 'provider-api-key', 'active', 1, ?, 0, 0, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL)`,
    referenceId,
    JSON.stringify(SINGLE_CONCEALED_VALUE_FIELDS),
    JSON.stringify(parsedActor.data),
    args.now,
    args.now
  );
  if (inserted.changes !== 1) {
    refuse('conflict', 'provider-key-already-exists');
  }

  putMaterial(tx, referenceId, 1, parsedSealed.data, args.now);

  const verified = inspectServerProviderKeyBindingInTx(tx, args.secretRef);
  if (verified.state !== 'active' || verified.materialVersion !== 1) {
    refuse('recovery_required', 'provider-key-provision-incomplete');
  }
  const serverOwner: VaultOwnerScopeTarget = { ownerScope: 'server' };
  const stored = readVaultReferenceInTx(tx, serverOwner, referenceId);
  if (!stored || stored.status !== 'active' || stored.currentVersion !== 1) {
    refuse('recovery_required', 'provider-key-provision-incomplete');
  }
  return {
    referenceId,
    secretRef: args.secretRef,
    materialVersion: 1,
    reference: stored,
  };
}
