import { isUtf8 } from 'node:buffer';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { type ActorRef, type AuditEvent, allocateEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { prepareAuditEvent } from '../audit-events.js';
import { readNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { listOpenExecutionSandboxesOffMain } from '../runtime/execution-turn-storage-ops.js';
import type {
  ProgramHolderPlace,
  VaultHolderEndProof,
  VaultHolderPlace,
  WorkerHolderPlace,
} from './program-place.js';
import {
  type VaultBackend,
  VaultBackendError,
  type VaultBackendErrorCode,
  vaultOwnerOf,
} from './vault-backend.js';
import {
  isKnownVaultFieldType,
  type VaultFieldDeclaration,
  type VaultReferenceRecord,
  type VaultUseRecord,
  vaultReferenceFieldsOf,
} from './vault-native-codecs.js';
import {
  backfillLegacyWorkerHoldersOffMain,
  claimVaultMaterialOffMain,
  type EndedStopWishUseSummary,
  listVaultHomesOffMain,
  type MarkVaultHolderEndedResult,
  markVaultHolderEndedOffMain,
  markVaultUseDecryptionFailedOffMain,
  markVaultUseDeliveredOffMain,
  type VaultClaimRefusalCode,
  type VaultOwnerScopeTarget,
} from './vault-storage.js';

/** Typed error thrown when `claimVaultValue` refuses a claim before releasing any bytes. */
export class VaultClaimError extends Error {
  public readonly refusalCode: VaultClaimRefusalCode;
  public readonly useId: string;

  public constructor(
    refusalCode: VaultClaimRefusalCode,
    message: string,
    useId: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'VaultClaimError';
    this.refusalCode = refusalCode;
    this.useId = useId;
  }

  /** Converts storage/backend refusals to `VaultBackendError` when a caller maps backend codes. */
  public toBackendError(): VaultBackendError | null {
    const code = mapClaimRefusalToBackendErrorCode(this.refusalCode);
    return code ? new VaultBackendError(code, this.message, { cause: this }) : null;
  }
}

export function mapClaimRefusalToBackendErrorCode(
  code: VaultClaimRefusalCode
): VaultBackendErrorCode | null {
  switch (code) {
    case 'vault-locked':
      return 'vault-locked';
    case 'reference-not-found':
      return 'reference-not-found';
    case 'reference-revoked':
    case 'reference-expired':
      return 'reference-revoked';
    case 'version-expired':
      return 'version-expired';
    case 'backend-unavailable':
      return 'backend-unavailable';
    default:
      return null;
  }
}

/** Input to `claimVaultValue`, the single seam through which all Vault values leave storage. */
export interface ClaimVaultValueInput {
  readonly dataRoot: string;
  readonly backend: VaultBackend;
  readonly owner: VaultOwnerScopeTarget;
  readonly consumerWorkspaceId?: string | null;
  readonly grantOwnerScope?: 'server' | 'workspace' | 'user';
  readonly referenceId: string;
  readonly resolvingPath: 'grant' | 'provider' | 'admin';
  readonly field?: string | null;
  readonly expectedVersion?: number;
  readonly grantId?: string | null;
  readonly injectionPath?: string | null;
  readonly helperProtocol?: 'git' | 'docker' | 'aws' | 'kubernetes' | 'google' | 'ssh-agent' | null;
  readonly target?: string | null;
  readonly destination?: string | null;
  readonly helperHost?: string | null;
  readonly connectorDigestVerified?: boolean;
  readonly connectionId?: string | null;
  readonly agentId?: string | null;
  readonly launchId?: string | null;
  readonly capabilityId?: string | null;
  readonly capabilityCallId?: string | null;
  readonly responsibleUserId?: string | null;
  readonly holderKind?: 'worker' | 'program' | null;
  readonly holderId?: string | null;
  readonly holderPlace?: VaultHolderPlace | null;
  readonly valueExpiresAt?: string | null;
  readonly expectedSubscriptionAccount?: {
    readonly subscriptionProviderId: import('@openkit/config-schema').SubscriptionProviderId;
    readonly accountSlotId: import('@openkit/config-schema').ProviderSubscriptionAccountSlotId;
  };
  readonly checkOnlyFileLeak?: boolean;
  readonly actor?: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly permissionDecisionId?: string | null;
  readonly auditEventId?: string | null;
  readonly now?: () => string;
  readonly createUseId?: () => string;
  /** Test seam invoked right between `vault.claim` commit and in-memory decryption. */
  readonly beforeDecrypt?: (useId: string) => void | Promise<void>;
}

/** Successful result of `claimVaultValue`. Caller owns and should wipe `value` after use. */
export interface ClaimVaultValueResult {
  readonly use: VaultUseRecord;
  readonly reference: VaultReferenceRecord;
  readonly field: VaultFieldDeclaration;
  readonly value: Buffer;
  readonly valueExpiresAt: string | null;
}

const backfilledOwners = new Map<string, Set<string>>();

function ownerCacheKey(owner: VaultOwnerScopeTarget): string {
  if (owner.ownerScope === 'workspace' && owner.workspaceId) {
    return `workspace:${owner.workspaceId}`;
  }
  if (owner.ownerScope === 'user' && owner.userId) {
    return `user:${owner.userId}`;
  }
  return 'core';
}

/** Clears the per-process backfill memo (used in tests simulating Core restarts). */
export function resetLegacyHolderBackfillCacheForTest(dataRoot?: string): void {
  if (dataRoot === undefined) {
    backfilledOwners.clear();
  } else {
    backfilledOwners.delete(dataRoot);
  }
}

/**
 * Ensures pre-upgrade non-tool Worker uses in `owner` have `holder_kind = 'unknown'` and their
 * Worker Sandbox place (`hostId`, `receiptStoreId`, `physicalEpoch`, `sandboxIncarnationId`)
 * populated on first database open before the first claim.
 */
export async function ensureLegacyWorkerHoldersBackfilledOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget
): Promise<{ readonly markedUnknown: number; readonly placesFilled: number }> {
  let set = backfilledOwners.get(dataRoot);
  if (!set) {
    set = new Set();
    backfilledOwners.set(dataRoot, set);
  }
  const key = ownerCacheKey(owner);
  if (set.has(key)) return { markedUnknown: 0, placesFilled: 0 };

  const placements: Array<{
    readonly launchId: string;
    readonly holderId: string | null;
    readonly place: WorkerHolderPlace;
  }> = [];
  try {
    const sandboxes = await listOpenExecutionSandboxesOffMain(dataRoot);
    const seen = new Set<string>();
    const receiptStoreByTarget = new Map<string, string | null>();
    for (const sandbox of sandboxes) {
      if (!sandbox.originPhysicalEpoch) continue;
      let receiptStoreId = receiptStoreByTarget.get(sandbox.runtimeTargetId);
      if (receiptStoreId === undefined) {
        const target = await readNanoHostRuntimeTargetOffMain(dataRoot, sandbox.runtimeTargetId);
        receiptStoreId = target?.receiptStoreId ?? null;
        receiptStoreByTarget.set(sandbox.runtimeTargetId, receiptStoreId);
      }
      if (!receiptStoreId) continue;
      const place: WorkerHolderPlace = {
        kind: 'worker',
        hostId: sandbox.runtimeTargetId,
        receiptStoreId,
        physicalEpoch: sandbox.originPhysicalEpoch,
        sandboxIncarnationId: sandbox.sandboxRuntimeId,
      };
      for (const member of sandbox.members) {
        if (seen.has(member.launchId)) continue;
        seen.add(member.launchId);
        placements.push({ launchId: member.launchId, holderId: member.attemptId, place });
      }
      for (const launchId of sandbox.historicalLaunchIds) {
        if (seen.has(launchId)) continue;
        seen.add(launchId);
        placements.push({ launchId, holderId: launchId, place });
      }
    }
  } catch (error) {
    logRedactedErrorCause('vault.legacy_holder_sandbox_lookup_failed', error, { owner: key });
  }
  const result = await backfillLegacyWorkerHoldersOffMain(dataRoot, owner, placements);
  set.add(key);
  return result;
}

/**
 * Claims one declared Vault field in a single serialized storage step and decrypts it in memory.
 *
 * If the Vault locks or decryption fails after the storage step commits, nothing leaves Core and
 * the recorded use is marked failed (`A-VLT-9`).
 */
export async function claimVaultValue(input: ClaimVaultValueInput): Promise<ClaimVaultValueResult> {
  return claim(input);
}

type PersonClaim = Omit<ClaimVaultValueInput, 'resolvingPath'> & {
  resolvingPath: 'person';
  recheck: () => Promise<void>;
};

export function showVaultValue(
  input: PersonClaim
): Promise<OperationOutput<'vault.secret-reveal'>> {
  return claim(input);
}

function claim(input: PersonClaim): Promise<OperationOutput<'vault.secret-reveal'>>;
function claim(input: ClaimVaultValueInput): Promise<ClaimVaultValueResult>;
async function claim(
  input: ClaimVaultValueInput | PersonClaim
): Promise<ClaimVaultValueResult | OperationOutput<'vault.secret-reveal'>> {
  await ensureLegacyWorkerHoldersBackfilledOffMain(input.dataRoot, input.owner);

  if (input.resolvingPath === 'person') await input.recheck();
  const explicitNow = input.now ? input.now() : undefined;
  const useId = (input.createUseId ?? (() => allocateEntityId('vu')))();
  const auditEventId = input.auditEventId ?? allocateEntityId('aud');
  const audit = !input.auditEventId
    ? prepareAuditEvent({
        action: 'vault.resolve',
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.delegatedBy ? { delegatedBy: input.delegatedBy } : {}),
        launchId: input.launchId ?? null,
        auditEventId,
        capabilityCallId: input.capabilityCallId ?? null,
        permissionDecisionId: input.permissionDecisionId ?? null,
        category: 'system',
        errorCode: null,
        outcome: 'succeeded',
        resource: `vault:${input.referenceId}`,
        severity: 'info',
        summary: 'Vault reference claimed.',
        vaultGrantId: input.grantId ?? null,
        workspaceId:
          input.owner.ownerScope === 'workspace'
            ? (input.owner.workspaceId ?? null)
            : input.owner.ownerScope === 'user'
              ? null
              : (input.consumerWorkspaceId ?? null),
        ...(explicitNow !== undefined ? { now: new Date(explicitNow) } : {}),
      })
    : undefined;

  const vaultLocked = input.backend.health().state !== 'available';
  const claimed = await claimVaultMaterialOffMain(input.dataRoot, {
    ownerScope: input.owner.ownerScope,
    ...(input.owner.workspaceId !== undefined ? { workspaceId: input.owner.workspaceId } : {}),
    ...(input.owner.userId !== undefined ? { userId: input.owner.userId } : {}),
    ...(input.consumerWorkspaceId !== undefined
      ? { consumerWorkspaceId: input.consumerWorkspaceId }
      : {}),
    ...(input.grantOwnerScope !== undefined ? { grantOwnerScope: input.grantOwnerScope } : {}),
    referenceId: input.referenceId,
    useId,
    resolvingPath: input.resolvingPath,
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    ...(input.injectionPath !== undefined ? { injectionPath: input.injectionPath } : {}),
    ...(input.helperProtocol !== undefined ? { helperProtocol: input.helperProtocol } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.destination !== undefined ? { destination: input.destination } : {}),
    ...(input.helperHost !== undefined ? { helperHost: input.helperHost } : {}),
    ...(input.connectorDigestVerified !== undefined
      ? { connectorDigestVerified: input.connectorDigestVerified }
      : {}),
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.launchId !== undefined ? { launchId: input.launchId } : {}),
    ...(input.capabilityId !== undefined ? { capabilityId: input.capabilityId } : {}),
    ...(input.capabilityCallId !== undefined ? { capabilityCallId: input.capabilityCallId } : {}),
    ...(input.responsibleUserId !== undefined
      ? { responsibleUserId: input.responsibleUserId }
      : {}),
    ...(input.holderKind !== undefined ? { holderKind: input.holderKind } : {}),
    ...(input.holderId !== undefined ? { holderId: input.holderId } : {}),
    ...(input.holderPlace !== undefined ? { holderPlace: input.holderPlace } : {}),
    ...(input.valueExpiresAt !== undefined ? { valueExpiresAt: input.valueExpiresAt } : {}),
    ...(input.expectedSubscriptionAccount !== undefined
      ? { expectedSubscriptionAccount: input.expectedSubscriptionAccount }
      : {}),
    ...(input.checkOnlyFileLeak !== undefined
      ? { checkOnlyFileLeak: input.checkOnlyFileLeak }
      : {}),
    ...(vaultLocked ? { vaultLocked: true } : {}),
    ...(explicitNow !== undefined ? { now: explicitNow } : {}),
    ...(audit ? { audit } : {}),
  });

  if (!claimed.ok) {
    throw new VaultClaimError(claimed.refusalCode, claimed.message, claimed.use.useId);
  }

  if (input.beforeDecrypt) {
    await input.beforeDecrypt(claimed.use.useId);
  }

  let value: Buffer;
  try {
    const opening = {
      referenceId: claimed.reference.referenceId,
      version: claimed.reference.currentVersion,
      owner: {
        ...vaultOwnerOf(claimed.reference),
        ...(claimed.pair ? { providerSubscriptionAccount: claimed.pair } : {}),
      },
      declarations: vaultReferenceFieldsOf(claimed.reference),
      sealed: claimed.sealed,
    };
    if (input.resolvingPath === 'person') {
      if (!input.backend.openClaimedFields)
        throw new VaultBackendError('backend-unavailable', 'The Vault value cannot be shown.');
      const values = input.backend.openClaimedFields(opening);
      try {
        return {
          fields: opening.declarations.map(({ id, type }) => {
            const bytes = values.get(id);
            if (!bytes || !isKnownVaultFieldType(type))
              throw new VaultBackendError(
                'backend-unavailable',
                'The Vault field cannot be shown.'
              );
            if (type === 'file' || !isUtf8(bytes))
              return { id, type, base64: bytes.toString('base64') };
            return { id, type, value: bytes.toString('utf8') };
          }),
        };
      } finally {
        for (const bytes of values.values()) bytes.fill(0);
      }
    }
    if (input.backend.openClaimedField) {
      value = input.backend.openClaimedField({ ...opening, fieldId: claimed.resolvedField.id });
    } else {
      const resolved = await input.backend.resolve({
        referenceId: claimed.reference.referenceId,
        version: claimed.reference.currentVersion,
        owner: {
          ...vaultOwnerOf(claimed.reference),
          ...(claimed.pair ? { providerSubscriptionAccount: claimed.pair } : {}),
        },
      });
      value = typeof resolved === 'string' ? Buffer.from(resolved) : Buffer.from(resolved);
    }
  } catch (error) {
    const failureCode: VaultClaimRefusalCode =
      error instanceof VaultBackendError && error.code === 'vault-locked'
        ? 'vault-locked'
        : 'backend-unavailable';
    await markVaultUseDecryptionFailedOffMain(
      input.dataRoot,
      input.owner,
      claimed.use.useId,
      failureCode
    ).catch((markErr) =>
      logRedactedErrorCause('vault.claim_decryption_fail_mark_error', markErr, {
        useId: claimed.use.useId,
      })
    );
    if (error instanceof VaultBackendError) throw error;
    throw new VaultBackendError('backend-unavailable', 'The Vault value cannot be opened.', {
      cause: error,
    });
  }

  return {
    use: claimed.use,
    reference: claimed.reference,
    field: claimed.resolvedField,
    value,
    valueExpiresAt: claimed.valueExpiresAt,
  };
}

/** Records proved arrival on one or more claimed uses. */
export async function recordVaultUseDeliveredOffMain(
  dataRoot: string,
  owner: VaultOwnerScopeTarget,
  input: {
    readonly useIds: readonly string[];
    readonly deliveredAt?: string;
    readonly deliveryProof?: Readonly<Record<string, unknown>> | null;
  }
): Promise<{ readonly updatedCount: number }> {
  return markVaultUseDeliveredOffMain(dataRoot, owner, input);
}

/** Closes open Worker holders across Core, Workspaces, and existing User DBs when a Host starts a later Epoch with the same receiptStoreId. */
export async function closeWorkerHoldersByLaterEpochOffMain(
  dataRoot: string,
  input: {
    readonly hostId: string;
    readonly receiptStoreId: string;
    readonly newPhysicalEpoch: string;
    readonly endedAt?: string;
  }
): Promise<{
  readonly endedCount: number;
  readonly endedStopWishUses: readonly EndedStopWishUseSummary[];
}> {
  const endedAt = input.endedAt ?? new Date().toISOString();
  let endedCount = 0;
  const endedStopWishUses: EndedStopWishUseSummary[] = [];
  const targets: VaultOwnerScopeTarget[] = [{ ownerScope: 'server' }];
  try {
    const homes = await listVaultHomesOffMain(dataRoot, true);
    for (const ws of homes.workspaces) {
      if (ws.lifecycleState === 'archived') continue;
      targets.push({ ownerScope: 'workspace', workspaceId: ws.workspaceId });
    }
    for (const userId of homes.userIds) {
      targets.push({ ownerScope: 'user', userId });
    }
  } catch (error) {
    logRedactedErrorCause('vault.later_epoch_homes_list_failed', error);
  }
  for (const owner of targets) {
    try {
      const res = await markVaultHolderEndedOffMain(dataRoot, owner, {
        mode: 'later-epoch',
        hostId: input.hostId,
        receiptStoreId: input.receiptStoreId,
        newPhysicalEpoch: input.newPhysicalEpoch,
        endedAt,
      });
      endedCount += res.endedCount;
      endedStopWishUses.push(...res.endedStopWishUses);
    } catch (error) {
      logRedactedErrorCause('vault.later_epoch_close_failed', error, {
        owner: ownerCacheKey(owner),
      });
    }
  }
  return { endedCount, endedStopWishUses };
}

/** Closes open non-restored program holders whose recorded place differs from the current Core place (`holder_end_proof = 'place'`). */
export async function closeProgramHoldersByPlaceOffMain(
  dataRoot: string,
  currentPlace: ProgramHolderPlace,
  endedAt?: string
): Promise<{
  readonly endedCount: number;
  readonly endedStopWishUses: readonly EndedStopWishUseSummary[];
}> {
  const now = endedAt ?? new Date().toISOString();
  let endedCount = 0;
  const endedStopWishUses: EndedStopWishUseSummary[] = [];
  const targets: VaultOwnerScopeTarget[] = [{ ownerScope: 'server' }];
  try {
    const homes = await listVaultHomesOffMain(dataRoot, true);
    for (const ws of homes.workspaces) {
      if (ws.lifecycleState === 'archived') continue;
      targets.push({ ownerScope: 'workspace', workspaceId: ws.workspaceId });
    }
    for (const userId of homes.userIds) {
      targets.push({ ownerScope: 'user', userId });
    }
  } catch (error) {
    logRedactedErrorCause('vault.program_place_homes_list_failed', error);
  }
  for (const owner of targets) {
    try {
      const res = await markVaultHolderEndedOffMain(dataRoot, owner, {
        mode: 'program-place',
        currentPlace,
        endedAt: now,
      });
      endedCount += res.endedCount;
      endedStopWishUses.push(...res.endedStopWishUses);
    } catch (error) {
      logRedactedErrorCause('vault.program_place_close_failed', error, {
        owner: ownerCacheKey(owner),
      });
    }
  }
  return { endedCount, endedStopWishUses };
}

/** Records proved or declared holder end for exact uses or launches in one owner database. */
export async function recordVaultHolderEndedOffMain(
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
): Promise<MarkVaultHolderEndedResult> {
  return markVaultHolderEndedOffMain(dataRoot, owner, input);
}

export {
  notifyVaultEnding,
  registerVaultEndingListener,
  type VaultEndingListener,
  type VaultEndingNotice,
  type VaultEndingOwnerTarget,
} from './vault-endings.js';
