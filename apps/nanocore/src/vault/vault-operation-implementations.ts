import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type {
  CredentialHolders,
  EmergencyRevokeWorkspaceVaultSecretResponse,
  OperationInput,
  OperationOutput,
  QuarantineVaultLoginResponse,
  RevokeWorkspaceVaultGrantResponse,
  RevokeWorkspaceVaultSecretResponse,
  VaultAdminWorkspaceReference,
  VaultLoginView,
  WithdrawalPreviewResponse,
  WorkspaceVaultGrant,
} from '@openkit/app-api-schemas';
import {
  grantValueDisclosure,
  handsOutSecretValue,
  ProviderApiKeyProfileIdSchema,
  providerRevocationUrlForSecretKind,
  VAULT_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  isEntityId,
  POLICY_OPERATION_REFERENCE_INPUT_V1,
  type PolicyDocumentV1,
  PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import {
  type PreparedAuditEvent,
  prepareAuditEvent,
  recordServerAuditEvent,
} from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { classifyDataRootConfigAuthority } from '../config/boot-config.js';
import { loadProviderProfiles } from '../config/providers-loader.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedPolicyDocument } from '../policy/admitted-document.js';
import { statementAuthorApplies } from '../policy/default-policy.js';
import type { InterceptionInput, PolicyInterception } from '../policy/interception.js';
import {
  type AuthorityDataRoot,
  evaluateOwnedUserOperation,
  isCanonicalUserActive,
  isCurrentServerPolicyAuthor,
} from '../policy/operation-authorizer.js';
import type { PolicyProposal } from '../policy/statements.js';
import { readVaultReferenceId } from '../providers/vault-credential-resolver.js';
import {
  listOpenExecutionSandboxesOffMain,
  openSandboxLaunchesOf,
  type ProvedWorkerHolderEnd,
  readWorkerHolderEndProofsOffMain,
  type WorkerHolderEndProofQuery,
} from '../runtime/execution-turn-storage-ops.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { fileWorkerListWorkspaceBackups } from '../storage/file-worker-client.js';
import { refreshCodexLoginMaterial } from './codex-login-refresh.js';
import {
  buildWithdrawalPreview,
  type CredentialHolderTarget,
  type CredentialHolderViewer,
  findCredentialHolders,
  reconcileEmergencyHolders,
} from './credential-holders.js';
import { assertCoreMayRotateCredentialFamily } from './credential-writer.js';
import {
  normalizeExactOrigin,
  normalizeItemDestinations,
  originOfEndpoint,
  VaultGrantLimitError,
  validateGrantFieldAndDestination,
} from './destination.js';
import {
  isVaultRefusal,
  type RecordVaultChange,
  recordVaultChange,
  VaultChangeUnrecordedError,
} from './recorded-vault-change.js';
import { restoreReview } from './restore-operations.js';
import { actionMcpCapability } from './server-mcp-authority.js';
import { isUsableSecret } from './usable-secret.js';
import {
  prepareVaultAdminAudit,
  recordVaultAdminAuditEvent,
  recordVaultAuditEvent,
} from './vault-admin-audit-events.js';
import { isUnknownVaultEnd, VaultBackendError, VaultChangeUnknownError } from './vault-backend.js';
import { showVaultValue, VaultClaimError } from './vault-claim.js';
import { createPublicVaultItem, withVaultCreation } from './vault-creation.js';
import {
  createVaultGrantRequestImplementations,
  type GovernReviewedGrantIssue,
} from './vault-grant-requests.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import {
  type AuthoredSecretFieldInput,
  prepareCreateVaultFields,
  prepareRotateVaultFields,
} from './vault-material.js';
import type {
  ControlVaultMainInputMap,
  CreateVaultReferenceInput,
  CreateVaultReferenceResult,
  RebindWorkspaceVaultReferenceInput,
  VaultGrantRecord,
  VaultReferenceRecord,
  VaultUseRecord,
} from './vault-native-codecs.js';
import {
  vaultCredentialWriterOf,
  vaultReferenceFieldsOf,
  vaultReferencePeopleMaySee,
  vaultReferenceWorkersMayHold,
} from './vault-native-codecs.js';
import { reserveProviderKeyWrite } from './vault-references.js';
import { settleProvedStopWishesOffMain } from './vault-stop-wishes.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantCommandOffMain,
  createVaultReferenceOffMain,
  createVaultShareOffMain,
  currentConsent,
  editVaultReferenceOffMain,
  findShareCreation,
  findVaultGrantCommandReplayOffMain,
  findVaultGrantOffMain,
  findVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  listOpenStopRequestedUsesOffMain,
  listVaultGrantsOffMain,
  listVaultHomesOffMain,
  listVaultReferencesOffMain,
  listVaultSharesOffMain,
  listVaultUseRecordsOffMain,
  markReferenceStopRequestedOffMain,
  narrowVaultGrantOffMain,
  readServerProviderKeyHeadOffMain,
  rebindWorkspaceVaultReferenceOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  revokeVaultShareOffMain,
  setVaultLoginStateOffMain,
  type VaultGrantCreateCommandParams,
  VaultWithdrawalUnfinishedError,
} from './vault-storage.js';
import type { VaultUnlockState } from './vault-unlock-state.js';
import {
  type ReplaceSecretFile,
  readSecretDelivery,
  replaceSecretBinding,
  revokeSecretBinding,
} from './worker-secret-bindings.js';
import { governWorkspaceVaultEffect } from './workspace-vault-policy.js';

const VAULT_UNLOCK_FAILURE_LIMIT = 5;
const VAULT_UNLOCK_FAILURE_WINDOW_MS = 60_000;
const SAFE_PROVIDER_API_KEY_REFERENCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The unlock limit applies across requests and entry points. */
const unlockFailures = new WeakMap<VaultUnlockState, Map<string, number[]>>();

/** What a withdrawal ended. Another grant can still give the same credential to Workers. */
const endedBy = (credential: WithdrawnCredential, verb: 'gets' | 'has') =>
  'useId' in credential
    ? `The use of the secret ${credential.useId} is revoked.`
    : 'grantId' in credential
      ? `The grant ${credential.grantId} is withdrawn, and no Worker ${verb} the credential through it any more.`
      : `The credential is withdrawn, and no Worker ${verb} it any more.`;

const SAME_REQUEST = 'Send the same request again';
/** Another change of this secret came first. */
const isEarlierChange = (error: unknown) =>
  error instanceof VaultBackendError && error.code === 'version-expired';

/** Outcome reported per launch by `StopWorkersOf`: proved stopped or still unproved after the wait. */
export type StopWorkerOutcome = 'proved' | 'unproved';

/** A stop-wish mark that could not be persisted during emergency withdrawal and must be retried by the watcher. */
export interface PendingStopWishMark {
  readonly referenceId: string;
  readonly ownerScope: 'workspace' | 'user' | 'all-workspaces';
  readonly workspaceId?: string;
  readonly userId?: string;
  readonly requestedAt: string;
  readonly openLaunchIds?: readonly string[];
  readonly markUsedAtOrAfter?: string;
}

/** Optional extra facts handed from an emergency withdrawal to the Execution stop watcher. */
export interface StopWorkersOfOptions {
  readonly pendingMarks?: readonly PendingStopWishMark[];
  readonly knownPlaces?: readonly WorkerHolderEndProofQuery[];
}

/**
 * Stops the Workers of these launches, and waits up to the bounded proof window for them to stop.
 * Returns per-launch stop proof outcomes rather than throwing when the wait ends or the Host is offline.
 * Execution owns it.
 */
export type StopWorkersOf = (
  launchIds: readonly string[],
  options?: StopWorkersOfOptions
) => Promise<ReadonlyMap<string, StopWorkerOutcome>>;

/** What was withdrawn: a grant, a credential with all its grants, or its use at the start of one Worker. */
export type WithdrawnCredential = CredentialHolderTarget;

type MutationResult =
  | VaultAdminWorkspaceReference
  | WorkspaceVaultGrant
  | RevokeWorkspaceVaultSecretResponse
  | RevokeWorkspaceVaultGrantResponse;

const INCOMPLETE_HOLDERS: CredentialHolders = { turns: [], hiddenCount: 0, complete: false };

/**
 * Ordinary withdrawal cleanup: closes shared Gateway sessions of the credential without stopping any
 * Worker, and returns the uniform holder list of Workers that already have or may have the value
 * (A-VLT-13). Unreadable Workspace or use records mark `complete: false` rather than failing the
 * withdrawal.
 */
export async function closeRevokedCredentialBindings(
  dependencies: {
    readonly coreDb?: AuthorityDataRoot | undefined;
    readonly dataRoot?: string | undefined;
    readonly stopWorkersOf?: StopWorkersOf | undefined;
    readonly closeMcpCredentialGrants?:
      | ((grantIds: readonly string[]) => Promise<void>)
      | undefined;
  },
  credential: WithdrawnCredential,
  viewer?: CredentialHolderViewer
): Promise<CredentialHolders> {
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  if (!dataRoot) {
    throw new OperationError(
      'recovery_required',
      'Vault revocation requires runtime inspection before a new request.',
      409,
      { cause: new Error('Data root is unavailable for revocation inspection.') }
    );
  }
  const isOneUse = 'useId' in credential;
  const inspected = await findCredentialHolders(dataRoot, credential, viewer);
  if (
    !isOneUse &&
    !('referenceId' in credential && credential.loginQuarantine && !inspected.gatewayExposure)
  ) {
    if (dependencies.closeMcpCredentialGrants) {
      try {
        await dependencies.closeMcpCredentialGrants([...inspected.grantIds]);
      } catch (cause) {
        if (cause instanceof OperationError) throw cause;
        throw new OperationError(
          'recovery_required',
          'Vault revocation requires runtime inspection before a new request.',
          409,
          { cause }
        );
      }
    } else if (inspected.gatewayExposure) {
      throw new OperationError(
        'recovery_required',
        'Vault revocation requires runtime inspection before a new request.',
        409,
        { cause: new Error('Gateway credential revocation is unavailable.') }
      );
    }
  }
  return inspected.withValue;
}

/** Joins Vault administration and redacted governance to their existing off-Main owners. */
export function createVaultOperationImplementations(dependencies: {
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly dataRoot?: string | undefined;
  readonly stopWorkersOf?: StopWorkersOf | undefined;
  readonly replaceSecretFile?: ReplaceSecretFile | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
  readonly runtimeConfigManager: RuntimeConfigManager;
  readonly policyInterception?: PolicyInterception | undefined;
  readonly readRuntimePolicy?: (() => PolicyDocumentV1 | undefined) | undefined;
  readonly closeMcpCredentialGrants?: ((grantIds: readonly string[]) => Promise<void>) | undefined;
}) {
  const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
  const coreDb: AuthorityDataRoot | undefined =
    dependencies.coreDb ?? (dataRoot ? { dataRoot } : undefined);
  const { vaultUnlockState } = dependencies;
  const revocationDeps = {
    coreDb,
    dataRoot,
    stopWorkersOf: dependencies.stopWorkersOf,
    closeMcpCredentialGrants: dependencies.closeMcpCredentialGrants,
  };
  const priorFailures = vaultUnlockState && unlockFailures.get(vaultUnlockState);
  const vaultUnlockFailuresByActor = priorFailures ?? new Map<string, number[]>();
  if (vaultUnlockState && !priorFailures)
    unlockFailures.set(vaultUnlockState, vaultUnlockFailuresByActor);

  async function reveal(
    referenceId: string,
    owner:
      | { ownerScope: 'user'; userId: string }
      | { ownerScope: 'workspace'; workspaceId: string },
    c: AdmittedOperationContext
  ) {
    if (!coreDb || !vaultUnlockState || !c.recheckAdmission) return vaultAdminUnavailableError();
    try {
      return await showVaultValue({
        dataRoot: coreDb.dataRoot,
        backend: vaultUnlockState.backend(),
        referenceId,
        owner,
        actor: c.actorRef,
        responsibleUserId: publicOperationActor(c).userId,
        resolvingPath: 'person',
        recheck: c.recheckAdmission,
      });
    } catch (error) {
      if (error instanceof VaultClaimError) {
        if (error.refusalCode === 'restore-confirmation-required')
          return vaultFailure(
            'Confirm the restore before showing a value.',
            'restore_confirmation_required',
            409
          );
        if (error.refusalCode === 'vault-locked')
          return vaultFailure('Unlock the Vault before showing a value.', 'vault_locked', 423);
        return vaultFailure('This value cannot be shown.', 'vault_reveal_refused', 403);
      }
      if (error instanceof VaultBackendError)
        return vaultFailure('This value cannot be opened.', 'vault_backend_unavailable', 503);
      throw error;
    }
  }

  const viewerOf = (context: AdmittedOperationContext): CredentialHolderViewer => ({
    context,
    runtimeConfig: dependencies.runtimeConfigManager,
  });

  type HoldersAuditScope =
    | {
        readonly kind: 'workspace';
        readonly workspaceId: string;
        readonly resource: string;
        readonly grantId?: string;
      }
    | { readonly kind: 'user'; readonly userId: string; readonly resource: string };

  /** Records the second emergency-withdrawal Audit fact with counts only and no Thread names. */
  async function recordHoldersStoppedAudit(
    context: AdmittedOperationContext,
    scope: HoldersAuditScope,
    stoppedTurns: CredentialHolders,
    stillMayHave: CredentialHolders
  ): Promise<void> {
    if (!coreDb) return;
    const allGone =
      stillMayHave.turns.length === 0 && stillMayHave.hiddenCount === 0 && stillMayHave.complete;
    const stoppedCount = stoppedTurns.turns.length + stoppedTurns.hiddenCount;
    const remainingCount = stillMayHave.turns.length + stillMayHave.hiddenCount;
    const summary = allGone
      ? `All credential holders stopped (${stoppedCount} stopped, 0 remaining).`
      : `Credential holders may remain after emergency withdrawal (${stoppedCount} stopped, ${remainingCount} remaining${stillMayHave.complete ? '' : ', holder list incomplete'}).`;
    const common = {
      actor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(context.authentication ? { authentication: context.authentication } : {}),
      category: 'system' as const,
      action: 'vault.holders-stopped',
      outcome: allGone ? ('succeeded' as const) : ('unknown' as const),
      severity: allGone ? ('info' as const) : ('warning' as const),
      resource: scope.resource,
      summary,
    };
    if (scope.kind === 'workspace') {
      await recordVaultAuditEvent({
        workspaceDb: { dataRoot: coreDb.dataRoot, workspaceId: scope.workspaceId },
        workspaceId: scope.workspaceId,
        ...(scope.grantId ? { vaultGrantId: scope.grantId } : {}),
        ...common,
      });
    } else {
      await recordVaultAuditEvent({
        userDb: { scope: 'user', dataRoot: coreDb.dataRoot, userId: scope.userId },
        ...common,
      });
    }
  }

  /**
   * Ordinary withdrawal: stores the withdrawal, closes shared Gateway sessions, optionally erases
   * stored material, and returns who already holds the value. Stops no Worker (A-VLT-13).
   */
  async function withdrawOrdinary<T>(
    credential: WithdrawnCredential,
    store: () => Promise<T>,
    {
      record,
      erase,
      viewer,
      endingDispatchUnproved,
      askAgain = SAME_REQUEST,
    }: {
      readonly record?: RecordVaultChange;
      readonly erase?: () => Promise<boolean>;
      readonly viewer?: CredentialHolderViewer;
      readonly endingDispatchUnproved?: () => boolean;
      readonly askAgain?: string;
    } = {}
  ): Promise<{
    readonly value: T;
    readonly keptByTurns: CredentialHolders;
    readonly storedValueErased: boolean;
  }> {
    const storing = store().then(
      (value) => ({ value, unfinished: null as unknown }),
      (error: unknown) => {
        if (error instanceof VaultWithdrawalUnfinishedError)
          return { value: error.stored as T, unfinished: error as unknown };
        throw error;
      }
    );
    const [changed, stored, contained, erased] = await Promise.allSettled([
      record ? recordVaultChange(() => storing, record, { isUnrecorded: isVaultRefusal }) : storing,
      storing,
      storing
        .then(
          () => true,
          (error: unknown) => isUnknownVaultEnd(error)
        )
        .then((isNeeded) =>
          isNeeded
            ? closeRevokedCredentialBindings(revocationDeps, credential, viewer)
            : { turns: [], hiddenCount: 0, complete: true }
        ),
      storing.then(() => (erase ? erase() : false)),
    ]);
    if (stored.status === 'rejected' && !isUnknownVaultEnd(stored.reason))
      throw changed.status === 'rejected' ? changed.reason : stored.reason;
    const unfinished = [
      ...(stored.status === 'fulfilled' && stored.value.unfinished
        ? [stored.value.unfinished]
        : []),
      ...[changed, contained].flatMap((step) => (step.status === 'rejected' ? [step.reason] : [])),
    ];
    if (
      stored.status === 'fulfilled' &&
      contained.status === 'fulfilled' &&
      unfinished.length === 0
    ) {
      return {
        value: stored.value.value,
        keptByTurns: endingDispatchUnproved?.()
          ? { ...contained.value, complete: false }
          : contained.value,
        storedValueErased: erased.status === 'fulfilled' ? erased.value : false,
      };
    }
    const cause = new AggregateError(unfinished);
    logRedactedErrorCause('vault.withdrawal_unfinished', cause);
    if (stored.status === 'rejected')
      throw new VaultChangeUnknownError(
        { cause },
        `OpenKit does not know whether the withdrawal is stored, so a Worker can still get the credential. ${askAgain} to make sure of it.`
      );
    if (contained.status === 'rejected' && contained.reason instanceof OperationError)
      throw new OperationError(
        contained.reason.code,
        contained.reason.message,
        contained.reason.status,
        { cause }
      );
    throw new OperationError(
      'recovery_required',
      `${endedBy(credential, 'gets')} A later step or the record of the withdrawal is missing. ${askAgain} to complete it.`,
      409,
      { cause }
    );
  }

  /**
   * Emergency withdrawal: stores the withdrawal, closes Gateway sessions, asks Execution to stop
   * every Worker that has or may have the value, waits up to the bounded window, records the
   * holder-containment Audit fact, and returns HTTP 200 with `stoppedTurns` and `stillMayHave`
   * even when stops are not proved yet (A-VLT-13).
   */
  async function withdrawEmergency<T>(
    credential: WithdrawnCredential,
    store: () => Promise<T>,
    {
      record,
      erase,
      viewer,
      context,
      auditScope,
      stopWishMarkOutcome,
      endingDispatchUnproved,
      askAgain = SAME_REQUEST,
    }: {
      readonly record?: RecordVaultChange;
      readonly erase?: () => Promise<boolean>;
      readonly viewer?: CredentialHolderViewer;
      readonly context: AdmittedOperationContext;
      readonly auditScope: HoldersAuditScope;
      readonly stopWishMarkOutcome?: () => {
        readonly homesFailed: boolean;
        readonly failedWorkspaces: ReadonlySet<string>;
        readonly pendingMarks?: readonly PendingStopWishMark[];
      };
      readonly endingDispatchUnproved?: () => boolean;
      readonly askAgain?: string;
    }
  ): Promise<{
    readonly value: T;
    readonly storedValueErased: boolean;
    readonly stoppedTurns: CredentialHolders;
    readonly stillMayHave: CredentialHolders;
  }> {
    const storing = store().then(
      (value) => ({ value, unfinished: null as unknown }),
      (error: unknown) => {
        if (error instanceof VaultWithdrawalUnfinishedError)
          return { value: error.stored as T, unfinished: error as unknown };
        throw error;
      }
    );
    const isOneUse = 'useId' in credential;
    const stopAndMeasure = async (): Promise<{
      readonly stoppedTurns: CredentialHolders;
      readonly stillMayHave: CredentialHolders;
      readonly gatewayError?: unknown;
    }> => {
      if (!dataRoot) {
        return {
          stoppedTurns: INCOMPLETE_HOLDERS,
          stillMayHave: INCOMPLETE_HOLDERS,
          gatewayError: new Error('Data root is unavailable for emergency revocation inspection.'),
        };
      }
      const knownPlaces: WorkerHolderEndProofQuery[] = [];
      const observeWorkerUse = ({ launchId, useId, holderPlace }: VaultUseRecord) => {
        if (!launchId || holderPlace?.kind !== 'worker') return;
        const { kind: _kind, ...place } = holderPlace;
        knownPlaces.push({ key: useId, launchId, ...place });
      };
      const before = await findCredentialHolders(dataRoot, credential, viewer, observeWorkerUse);
      let gatewayError: unknown;
      let stopUnavailable = false;
      let stopOutcomes: ReadonlyMap<string, StopWorkerOutcome> = new Map();
      const targetLaunchIds = new Set<string>(before.withValueLaunchIds);
      if ('useId' in credential) targetLaunchIds.add(credential.launchId);
      const { uses: openWishUses } = await listOpenStopRequestedUsesOffMain(dataRoot).catch(() => ({
        uses: [] as const,
        unread: [] as const,
      }));
      for (const use of openWishUses) {
        if (!use.launchId) continue;
        if ('useId' in credential) {
          if (use.useId === credential.useId && use.launchId === credential.launchId)
            targetLaunchIds.add(use.launchId);
        } else if ('referenceId' in credential) {
          if (use.vaultReferenceId === credential.referenceId) targetLaunchIds.add(use.launchId);
        }
      }
      for (const use of openWishUses) {
        if (use.launchId && targetLaunchIds.has(use.launchId)) observeWorkerUse(use);
      }
      const markOutcome = stopWishMarkOutcome?.();
      const pendingMarks = markOutcome?.pendingMarks ?? [];
      const [gatewayResult] = await Promise.allSettled([
        (async () => {
          if (isOneUse) return;
          if ('referenceId' in credential && credential.loginQuarantine && !before.gatewayExposure)
            return;
          if (dependencies.closeMcpCredentialGrants) {
            await dependencies.closeMcpCredentialGrants([...before.grantIds]);
          } else if (before.gatewayExposure) {
            throw new Error('Gateway credential revocation is unavailable.');
          }
        })(),
        (async () => {
          if (targetLaunchIds.size === 0 && pendingMarks.length === 0) return;
          if (!dependencies.stopWorkersOf) {
            if (targetLaunchIds.size > 0) stopUnavailable = true;
            return;
          }
          try {
            stopOutcomes =
              pendingMarks.length || knownPlaces.length
                ? await dependencies.stopWorkersOf([...targetLaunchIds], {
                    ...(pendingMarks.length ? { pendingMarks } : {}),
                    ...(knownPlaces.length ? { knownPlaces } : {}),
                  })
                : await dependencies.stopWorkersOf([...targetLaunchIds]);
          } catch (error) {
            stopUnavailable = true;
            logRedactedErrorCause('vault.emergency_stop_wait_ended', error);
          }
        })(),
      ]);
      if (gatewayResult.status === 'rejected') gatewayError = gatewayResult.reason;
      const after = await findCredentialHolders(dataRoot, credential, viewer);
      const provedLaunchIds = [...targetLaunchIds].filter(
        (id) => stopOutcomes.get(id) === 'proved' && !after.openWithValueLaunchIds.has(id)
      );
      if (provedLaunchIds.length > 0 && openWishUses.length > 0) {
        const stillOpenLaunches = new Set<string>(after.openWithValueLaunchIds);
        for (const [id, status] of stopOutcomes) {
          if (status === 'unproved') stillOpenLaunches.add(id);
        }
        const relevantWishes = openWishUses.filter(
          (use) => use.launchId !== null && provedLaunchIds.includes(use.launchId)
        );
        const provedEnds = await readWorkerHolderEndProofsOffMain(
          dataRoot,
          relevantWishes.map((use) => {
            const place = use.holderPlace?.kind === 'worker' ? use.holderPlace : null;
            return {
              key: use.useId,
              launchId: use.launchId ?? null,
              sandboxIncarnationId: place?.sandboxIncarnationId ?? null,
              hostId: place?.hostId ?? null,
              receiptStoreId: place?.receiptStoreId ?? null,
              physicalEpoch: place?.physicalEpoch ?? null,
            };
          })
        ).catch(() => new Map<string, ProvedWorkerHolderEnd>());
        await settleProvedStopWishesOffMain(dataRoot, {
          openUses: relevantWishes,
          openSandboxLaunches: stillOpenLaunches,
          activeStopWaits: new Set(),
          provedEnds,
          emitDelayedAudit: false,
        }).catch((error) => logRedactedErrorCause('vault.stop_wish_sync_clear_failed', error));
      }
      const stopWishMarkIncomplete = Boolean(
        markOutcome &&
          (markOutcome.homesFailed ||
            (markOutcome.failedWorkspaces.size > 0 &&
              (!after.openSandboxesReadable ||
                [...markOutcome.failedWorkspaces].some((wsId) =>
                  after.openSandboxWorkspaceIds.has(wsId)
                ))))
      );
      const { stoppedTurns, stillMayHave } = reconcileEmergencyHolders(
        before,
        after,
        stopOutcomes,
        {
          stopUnavailable,
          stopWishMarkIncomplete,
          endingDispatchUnproved: endingDispatchUnproved?.() ?? false,
        }
      );
      return {
        stoppedTurns,
        stillMayHave,
        ...(gatewayError !== undefined ? { gatewayError } : {}),
      };
    };

    const [changed, stored, contained, erased] = await Promise.allSettled([
      record ? recordVaultChange(() => storing, record, { isUnrecorded: isVaultRefusal }) : storing,
      storing,
      storing
        .then(
          () => true,
          (error: unknown) => isUnknownVaultEnd(error)
        )
        .then((isNeeded) => (isNeeded ? stopAndMeasure() : null)),
      storing.then(() => (erase ? erase() : false)),
    ]);

    if (stored.status === 'rejected' && !isUnknownVaultEnd(stored.reason))
      throw changed.status === 'rejected' ? changed.reason : stored.reason;

    if (stored.status === 'rejected') {
      const unfinished = [
        stored.reason,
        ...[changed, contained].flatMap((step) =>
          step.status === 'rejected' ? [step.reason] : []
        ),
      ];
      const cause = new AggregateError(unfinished);
      logRedactedErrorCause('vault.withdrawal_unfinished', cause);
      throw new VaultChangeUnknownError(
        { cause },
        `OpenKit does not know whether the withdrawal is stored, so a Worker can still get the credential. ${askAgain} to make sure of it.`
      );
    }

    const measured =
      contained.status === 'fulfilled' && contained.value !== null
        ? contained.value
        : { stoppedTurns: INCOMPLETE_HOLDERS, stillMayHave: INCOMPLETE_HOLDERS };

    await recordHoldersStoppedAudit(
      context,
      auditScope,
      measured.stoppedTurns,
      measured.stillMayHave
    ).catch((error) => logRedactedErrorCause('vault.holders_stopped_audit_failed', error));

    const unfinished = [
      ...(stored.value.unfinished ? [stored.value.unfinished] : []),
      ...(changed.status === 'rejected' ? [changed.reason] : []),
      ...(contained.status === 'rejected' ? [contained.reason] : []),
      ...('gatewayError' in measured && measured.gatewayError !== undefined
        ? [measured.gatewayError]
        : []),
    ];
    if (unfinished.length > 0) {
      const cause = new AggregateError(unfinished);
      logRedactedErrorCause('vault.withdrawal_unfinished', cause);
      const allStopped =
        measured.stillMayHave.turns.length === 0 &&
        measured.stillMayHave.hiddenCount === 0 &&
        (measured.stillMayHave.programs?.length ?? 0) === 0 &&
        measured.stillMayHave.complete;
      throw new OperationError(
        'recovery_required',
        `${endedBy(credential, allStopped ? 'has' : 'gets')} A later step or the record of the withdrawal is missing. ${askAgain} to complete it.`,
        409,
        { cause }
      );
    }

    return {
      value: stored.value.value,
      storedValueErased: erased.status === 'fulfilled' ? erased.value : false,
      stoppedTurns: measured.stoppedTurns,
      stillMayHave: measured.stillMayHave,
    };
  }

  /** Submits public metadata mutations off Main through Vault's registered storage operations. */
  async function publicMutation(
    kind: 'reference-create',
    record: ControlVaultMainInputMap['reference-create'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<CreateVaultReferenceResult>;
  async function publicMutation(
    kind: 'reference-advance',
    record: ControlVaultMainInputMap['reference-advance'] & {
      readonly workersMayHold?: boolean | undefined;
      readonly peopleMaySee?: boolean | undefined;
      readonly destinations?: readonly string[] | null | undefined;
      readonly expiresAt?: string | null | undefined;
    },
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'reference-revoke',
    record: ControlVaultMainInputMap['reference-revoke'] & {
      readonly audit?: PreparedAuditEvent | undefined;
      readonly markStopRequestedAt?: string | undefined;
      readonly openLaunchIds?: readonly string[] | undefined;
      readonly markUsedAtOrAfter?: string | undefined;
      readonly onStopWishMarkFailed?: ((error: unknown) => void) | undefined;
      readonly onEndingDispatchFailed?: (() => void) | undefined;
    },
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'reference-rebind',
    record: ControlVaultMainInputMap['reference-rebind'],
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultReferenceRecord>;
  async function publicMutation(
    kind: 'grant-revoke',
    record: ControlVaultMainInputMap['grant-revoke'] & {
      readonly onEndingDispatchFailed?: (() => void) | undefined;
    },
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<VaultGrantRecord>;
  async function publicMutation(
    kind:
      | 'reference-create'
      | 'reference-advance'
      | 'reference-revoke'
      | 'reference-rebind'
      | 'grant-revoke',
    record: unknown,
    context: AdmittedOperationContext,
    reference?: VaultReferenceRecord
  ): Promise<CreateVaultReferenceResult | VaultReferenceRecord | VaultGrantRecord> {
    await context.recheckAdmission?.();
    const ownerHint =
      reference ??
      (context.scope.kind === 'workspace'
        ? { ownerScope: 'workspace' as const, workspaceId: context.scope.workspaceId }
        : undefined);
    switch (kind) {
      case 'reference-create':
        return createVaultReferenceOffMain(coreDb!.dataRoot, {
          ...(record as CreateVaultReferenceInput),
          actor: context.actorRef,
        });
      case 'reference-advance': {
        const input = record as ControlVaultMainInputMap['reference-advance'] & {
          readonly workersMayHold?: boolean | undefined;
          readonly peopleMaySee?: boolean | undefined;
          readonly destinations?: readonly string[] | null | undefined;
          readonly expiresAt?: string | null | undefined;
        };
        return advanceVaultReferenceOffMain(coreDb!.dataRoot, {
          actor: context.actorRef,
          referenceId: input.referenceId,
          currentVersion: input.currentVersion,
          sealed: input.sealed,
          expectedWriterGeneration: input.expectedWriterGeneration,
          ...(input.providerKeyBinding !== undefined
            ? { providerKeyBinding: input.providerKeyBinding }
            : {}),
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(input.destinations !== undefined ? { destinations: input.destinations } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          ...(ownerHint ? { owner: ownerHint } : {}),
        });
      }
      case 'reference-revoke': {
        const input = record as ControlVaultMainInputMap['reference-revoke'] & {
          readonly audit?: PreparedAuditEvent | undefined;
          readonly markStopRequestedAt?: string | undefined;
          readonly openLaunchIds?: readonly string[] | undefined;
          readonly markUsedAtOrAfter?: string | undefined;
          readonly onStopWishMarkFailed?: ((error: unknown) => void) | undefined;
          readonly onEndingDispatchFailed?: (() => void) | undefined;
        };
        return revokeVaultReferenceOffMain(coreDb!.dataRoot, {
          actor: context.actorRef,
          referenceId: input.referenceId,
          ...(ownerHint ? { owner: ownerHint } : {}),
          ...(input.markStopRequestedAt !== undefined
            ? { markStopRequestedAt: input.markStopRequestedAt }
            : {}),
          ...(input.openLaunchIds !== undefined ? { openLaunchIds: input.openLaunchIds } : {}),
          ...(input.markUsedAtOrAfter !== undefined
            ? { markUsedAtOrAfter: input.markUsedAtOrAfter }
            : {}),
          ...(input.onStopWishMarkFailed !== undefined
            ? { onStopWishMarkFailed: input.onStopWishMarkFailed }
            : {}),
          ...(input.onEndingDispatchFailed !== undefined
            ? { onEndingDispatchFailed: input.onEndingDispatchFailed }
            : {}),
          ...(input.audit !== undefined ? { audit: input.audit } : {}),
        });
      }
      case 'reference-rebind':
        return rebindWorkspaceVaultReferenceOffMain(
          coreDb!.dataRoot,
          record as RebindWorkspaceVaultReferenceInput
        );
      case 'grant-revoke': {
        const input = record as ControlVaultMainInputMap['grant-revoke'] & {
          readonly onEndingDispatchFailed?: (() => void) | undefined;
        };
        return revokeVaultGrantOffMain(coreDb!.dataRoot, {
          actor: context.actorRef,
          grantId: input.grantId,
          ...(ownerHint ? { owner: ownerHint } : {}),
          ...(input.onEndingDispatchFailed !== undefined
            ? { onEndingDispatchFailed: input.onEndingDispatchFailed }
            : {}),
        });
      }
    }
  }

  /**
   * Returns the redacted vault admin status payload.
   *
   * @returns App API vault status payload.
   */
  function vaultAdminStatus() {
    if (!vaultUnlockState) {
      return {
        diagnostic: 'Vault is not configured.',
        state: 'unavailable' as const,
      };
    }

    const health = vaultUnlockState.backend().health();

    return {
      diagnostic: health.diagnostic,
      state: health.state,
    };
  }

  /**
   * Returns an unavailable vault admin API error when no unlock state exists.
   *
   * @throws OperationError with the fixed unavailable refusal.
   */
  function vaultAdminUnavailableError(): never {
    return vaultFailure('Vault is not configured.', 'vault_backend_unavailable', 503);
  }

  /**
   * Returns the actor-scoped key used for vault unlock rate limiting.
   *
   * @param c Trusted admitted operation context.
   * @returns Stable actor key for this process.
   */
  function vaultUnlockActorKey(c: AdmittedOperationContext): string {
    const actor = publicOperationActor(c);

    return `${actor.kind}:${actor.userId}`;
  }

  /**
   * Returns active failed unlock attempts for the actor.
   *
   * @param c Trusted admitted operation context.
   * @returns Mutable active attempt timestamps.
   */
  function activeVaultUnlockFailures(c: AdmittedOperationContext): number[] {
    const key = vaultUnlockActorKey(c);
    const cutoff = Date.now() - VAULT_UNLOCK_FAILURE_WINDOW_MS;
    const active = (vaultUnlockFailuresByActor.get(key) ?? []).filter((at) => at >= cutoff);

    vaultUnlockFailuresByActor.set(key, active);

    return active;
  }

  /**
   * Checks whether the actor has exhausted failed unlock attempts.
   *
   * @param c Trusted admitted operation context.
   * @returns True when the next unlock request should be denied.
   */
  function isVaultUnlockRateLimited(c: AdmittedOperationContext): boolean {
    return activeVaultUnlockFailures(c).length >= VAULT_UNLOCK_FAILURE_LIMIT;
  }

  /**
   * Adds one failed unlock attempt to the actor's process-local window.
   *
   * @param c Trusted admitted operation context.
   */
  function rememberVaultUnlockFailure(c: AdmittedOperationContext): void {
    activeVaultUnlockFailures(c).push(Date.now());
  }

  /**
   * Clears failed unlock attempts after a successful unlock.
   *
   * @param c Trusted admitted operation context.
   */
  function clearVaultUnlockFailures(c: AdmittedOperationContext): void {
    vaultUnlockFailuresByActor.delete(vaultUnlockActorKey(c));
  }

  /**
   * Records a vault admin audit event when server storage is configured.
   *
   * @param c Trusted admitted operation context.
   * @param input Redacted audit fields.
   */
  async function recordVaultAdminAudit(
    c: AdmittedOperationContext,
    input: {
      readonly action:
        | 'vault.unlock'
        | 'vault.lock'
        | 'vault.bootstrap_codex_auth_json'
        | 'vault.set_provider_api_key'
        | 'vault.rebind_workspace_reference';
      readonly outcome: 'succeeded' | 'failed' | 'denied' | 'unknown';
      readonly summary: string;
      readonly errorCode?: string;
    }
  ): Promise<void> {
    if (!coreDb) {
      return;
    }

    await recordVaultAdminAuditEvent({
      action: input.action,
      actor: publicOperationActor(c),
      coreDb: coreDb,
      errorCode: input.errorCode ?? null,
      outcome: input.outcome,
      summary: input.summary,
    });
  }

  /** Returns one redacted provider API-key error after recording the failed mutation. */
  async function providerApiKeyError(
    c: AdmittedOperationContext,
    message: string,
    errorCode: string,
    status: 400 | 404 | 409 | 423,
    outcome: 'failed' | 'denied' = 'failed',
    cause?: unknown
  ): Promise<never> {
    await recordVaultAdminAudit(c, {
      action: 'vault.set_provider_api_key',
      errorCode,
      outcome,
      summary:
        outcome === 'denied'
          ? 'Provider API-key configuration denied.'
          : 'Provider API-key configuration failed.',
    });
    return vaultFailure(message, errorCode, status, cause);
  }

  /** Same actual-caller User Policy/decision/Audit owner for personal Vault lifecycle actions. */
  async function governedUserVaultOperation<
    F extends { kernel: ReturnType<typeof evaluateOwnedUserOperation> },
    T,
  >(
    operation:
      | 'vault.bootstrap-codex-auth'
      | 'vault.grant-withdraw'
      | 'vault.login-list'
      | 'vault.login-quarantine'
      | 'vault.login-release',
    context: AdmittedOperationContext,
    readFacts: (actor: Actor) => Promise<F> | F,
    references: (selected: F) => Record<string, string>,
    effect: (
      selected: F,
      actor: Actor,
      beforeSubmit: () => Promise<void>,
      decisionId: string
    ) => Promise<T>,
    lineage?: Pick<InterceptionInput, 'decisionLineage' | 'contextSummary'>
  ): Promise<T> {
    const withdrawal = operation === 'vault.grant-withdraw';
    if (
      context.kind !== 'public' ||
      !coreDb ||
      !dependencies.policyInterception ||
      !context.recheckAdmission ||
      (!dependencies.readRuntimePolicy && !dependencies.runtimeConfigManager)
    )
      throw new OperationError(
        withdrawal ? 'vault_withdrawal_unavailable' : 'vault_login_unavailable',
        withdrawal ? 'Vault withdrawal is unavailable.' : 'Login metadata is unavailable.',
        503
      );
    const actor = publicOperationActor(context);
    const userId = actor.userId;
    const subject = PolicySubjectV1Schema.parse({
      principal: { kind: 'human', id: userId },
      onBehalfOf: null,
      actor: context.actorRef,
      process: null,
      credentialKind: actor.kind,
      responsibleHumanId: userId,
    });
    const selected = await readFacts(actor);
    const inputReferences = references(selected);
    const resource =
      operation === 'vault.login-quarantine' && inputReferences.referenceId
        ? `vault-reference:${inputReferences.referenceId}`
        : inputReferences.grantId
          ? `vault-grant:${inputReferences.grantId}`
          : inputReferences.referenceId
            ? `vault-reference:${inputReferences.referenceId}`
            : `user:${userId}:vault-logins`;
    const auditGrant = inputReferences.grantId ? { vaultGrantId: inputReferences.grantId } : {};
    const userDb = { scope: 'user' as const, dataRoot: coreDb.dataRoot, userId };
    const { policyInterception } = dependencies;
    const { recheckAdmission } = context;
    let decisionId: string | undefined;
    const change = async () => {
      await recheckAdmission();
      const readPolicy =
        dependencies.readRuntimePolicy ??
        (() => dependencies.runtimeConfigManager!.current().openKitConfig.policy?.mediation);
      const document = readAdmittedPolicyDocument(coreDb, readPolicy());
      const policyRevision = policyDigest(document);
      const authorityRevision = policyDigest(selected);
      const userCurrent = (id: string) => isCanonicalUserActive(coreDb, id);
      const authorCurrent = (id: string) =>
        userCurrent(id) && (id === userId || isCurrentServerPolicyAuthor(coreDb, id));
      const proposal: PolicyProposal = {
        operation,
        workspaceId: null,
        capabilityCallId: null,
        resource: {
          kind: 'container',
          container: { kind: 'user', id: userId, owner: { kind: 'user', userId } },
        },
        subject,
        inputReferences,
        inputAttributes: { contract: POLICY_OPERATION_REFERENCE_INPUT_V1 },
      };
      const policyInput: InterceptionInput = {
        userDb,
        document,
        documentScope: 'server',
        proposal,
        ...(context.delegatedBy === undefined ? {} : { auditDelegatedBy: context.delegatedBy }),
        authorizationRevision: authorityRevision,
        resourceSummary: withdrawal
          ? { grantId: inputReferences.grantId!, referenceId: inputReferences.referenceId! }
          : inputReferences,
        ...lineage,
        authorCurrent,
        anchorCurrent: (anchor) =>
          anchor.owner.kind === 'user' &&
          anchor.owner.userId === userId &&
          anchor.kind === 'user' &&
          anchor.id === userId &&
          userCurrent(userId),
        participantAuthorized: (binding) =>
          binding.participant.kind === 'deterministic' &&
          binding.author.kind === 'human' &&
          statementAuthorApplies(binding, authorCurrent),
        stillCurrent: () =>
          !context.signal?.aborted &&
          policyDigest(readAdmittedPolicyDocument(coreDb, readPolicy())) === policyRevision &&
          userCurrent(userId),
        finalKernel: () => selected.kernel,
      };
      const decision = await policyInterception.decide(policyInput);
      if (decision.result !== 'allow') vaultWorkspaceAccessDenied();
      await recheckAdmission();
      const refreshed = await readFacts(actor);
      if (!policyInput.stillCurrent() || policyDigest(refreshed) !== authorityRevision)
        vaultWorkspaceAccessDenied();
      const beforeSubmit = async () => {
        await recheckAdmission();
        const latest = await readFacts(actor);
        if (!policyInput.stillCurrent() || policyDigest(latest) !== authorityRevision)
          vaultWorkspaceAccessDenied();
      };
      decisionId = decision.decisionId;
      const result = await effect(selected, actor, beforeSubmit, decisionId);
      const observe = () =>
        policyInterception.observe({
          ...policyInput,
          stillCurrent: () =>
            !context.signal?.aborted &&
            policyDigest(readAdmittedPolicyDocument(coreDb, readPolicy())) === policyRevision &&
            userCurrent(userId),
        });
      return { result, observe };
    };
    const record: RecordVaultChange = async (outcome) => {
      if (withdrawal) return; // The share write records its own intent and outcome in Core.
      const isDone = outcome === 'succeeded';
      await recordVaultAuditEvent({
        userDb,
        actor: context.actorRef,
        ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        ...(context.authentication ? { authentication: context.authentication } : {}),
        action: operation,
        outcome,
        resource,
        ...auditGrant,
        ...(isDone && decisionId ? { permissionDecisionId: decisionId } : {}),
        summary: `Personal Login metadata operation ${isDone ? 'completed' : 'did not complete'}.`,
      });
    };
    const code = withdrawal ? 'vault_withdrawal_incomplete' : 'vault_login_incomplete';
    try {
      const { result, observe } = await recordVaultChange(change, record);
      await observe().catch(() => undefined);
      return result;
    } catch (cause) {
      if (cause instanceof VaultChangeUnrecordedError)
        throw new OperationError(
          code,
          `${withdrawal ? 'The credential withdrawal' : 'The Login operation'} is done, but its Audit event is missing. Inspect its current state before another request.`,
          409,
          { cause }
        );
      if (cause instanceof OperationError) throw cause;
      throw new OperationError(
        code,
        withdrawal
          ? 'Credential withdrawal did not complete. Inspect its current state before another request.'
          : 'Login metadata operation did not complete. Inspect its current state before another request.',
        409,
        { cause }
      );
    }
  }

  /** Reviewed grant issuance runs the one actual mediated Policy decision off Main before effect commit. */
  const governReviewedGrantIssue: GovernReviewedGrantIssue = async (
    input,
    context,
    readReference,
    effect
  ) => {
    const selected = await readReference();
    const references = {
      referenceId: selected.referenceId,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      approvalId: input.requestId,
    };
    const lineage = {
      decisionLineage: { requestId: input.requestId, approvalId: input.requestId },
      contextSummary: {
        requestId: input.requestId,
        approvalRequestId: input.requestId,
        threadId: input.threadId,
        turnId: input.turnId,
        issuingActorId: publicOperationActor(context).userId,
        decidingActorId: input.decidingActorId,
        requesterId: input.requesterId,
      },
    };
    return governWorkspaceVaultEffect({ ...dependencies, coreDb }, context, {
      operation: 'vault.grant-issue',
      right: 'vault.admin',
      workspaceId: input.workspaceId,
      references,
      lineage,
      unavailable: {
        code: 'vault_request_unavailable',
        message: 'Reviewed Vault grant issuance requires Policy interception.',
      },
      readFacts: async () => {
        const { referenceId, ownerScope, workspaceId, currentVersion, status } =
          await readReference();
        // A secret of another owner needs another decision.
        if (referenceId !== selected.referenceId || ownerScope !== selected.ownerScope)
          vaultWorkspaceAccessDenied();
        return { referenceId, ownerScope, workspaceId, currentVersion, status };
      },
      run: (decisionId, beforeSubmit) => {
        const issue = () => effect(decisionId, beforeSubmit);
        if (selected.ownerScope !== 'user') return issue();
        if (!selected.userId || !dataRoot) return vaultAdminUnavailableError();
        const userDb = { scope: 'user' as const, dataRoot, userId: selected.userId };
        // The Workspace records success with the grant. The User keeps the outcome of a lost or failed write.
        return recordVaultChange(issue, async (outcome) => {
          if (outcome === 'succeeded') return;
          await recordVaultAuditEvent({
            userDb,
            actor: context.actorRef,
            ...(context.delegatedBy ? { delegatedBy: context.delegatedBy } : {}),
            ...(context.authentication ? { authentication: context.authentication } : {}),
            action: 'vault.grant-issue',
            resource: `vault-reference:${selected.referenceId}`,
            requestId: input.requestId,
            permissionDecisionId: decisionId,
            outcome,
            summary: `Personal Vault grant issuance ${outcome}.`,
          });
        });
      },
    });
  };

  async function takeBack(
    shareId: string,
    c: AdmittedOperationContext,
    action: 'vault.share-revoke' | 'vault.grant-withdraw',
    expected?: { referenceId: string; workspaceId: string; grantId: string }
  ) {
    if (!dataRoot) return vaultAdminUnavailableError();
    const userId = publicOperationActor(c).userId;
    const ended = await personalChange(
      c,
      userId,
      action,
      `vault-share:${shareId}`,
      () =>
        revokeVaultShareOffMain(dataRoot, {
          userId,
          actor: c.actorRef,
          shareId,
          ...(expected
            ? { referenceId: expected.referenceId, workspaceId: expected.workspaceId }
            : {}),
        }),
      expected?.grantId
    );
    const keptByTurns = await closeRevokedCredentialBindings(
      revocationDeps,
      {
        referenceId: ended.referenceId,
        owner: { ownerScope: 'user', userId },
        share: { shareId, workspaceId: ended.workspaceId },
      },
      viewerOf(c)
    );
    return { ...ended, keptByTurns };
  }

  /** Withdraws personal reference consent without manufacturing Workspace membership. */
  async function withdrawOwnedGrant(
    input: { workspaceId: string; grantId: string },
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'vault.grant-withdraw'>> {
    return governedUserVaultOperation(
      'vault.grant-withdraw',
      context,
      async (actor) => {
        if (!coreDb) vaultWorkspaceAccessDenied();
        const grant = await getVaultGrantOffMain(
          coreDb.dataRoot,
          { ownerScope: 'workspace', workspaceId: input.workspaceId },
          input.grantId
        );
        if (!grant || grant.ownerScope !== 'workspace' || grant.workspaceId !== input.workspaceId) {
          vaultWorkspaceAccessDenied();
        }
        const reference = await findVaultReferenceOffMain(coreDb.dataRoot, grant.vaultReferenceId);
        if (
          !grant.shareId ||
          !reference?.login ||
          reference.ownerScope !== 'user' ||
          reference.userId !== actor.userId
        ) {
          vaultWorkspaceAccessDenied();
        }
        const kernel = evaluateOwnedUserOperation(
          coreDb,
          actor,
          reference.userId,
          'vault.admin',
          true
        );
        if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
        return { grant, reference, kernel };
      },
      (selected) => ({
        grantId: input.grantId,
        referenceId: selected.reference.referenceId,
        workspaceId: input.workspaceId,
      }),
      async ({ grant }, _actor, beforeSubmit) => {
        await beforeSubmit();
        const { keptByTurns, endedAt, endedReason } = await takeBack(
          grant.shareId!,
          context,
          'vault.grant-withdraw',
          {
            referenceId: grant.vaultReferenceId,
            workspaceId: input.workspaceId,
            grantId: grant.grantId,
          }
        );
        return {
          ...projectGrant(grant),
          status: 'revoked' as const,
          endedAt,
          endedReason,
          keptByTurns,
        };
      }
    );
  }

  /** Public Login quarantine requires the current User owner. */
  const quarantineLogin: FamilyImplementations<
    typeof VAULT_OPERATION_DEFINITIONS
  >['vault.login-quarantine'] = (input, context) =>
    personalLoginOperation('vault.login-quarantine', input, context);

  function personalLoginOperation(
    operation: 'vault.login-list',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'vault.login-list'>>;
  function personalLoginOperation(
    operation: 'vault.login-quarantine',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ): Promise<QuarantineVaultLoginResponse>;
  function personalLoginOperation(
    operation: 'vault.login-release',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ): Promise<VaultLoginView>;
  /** Uses the same User governance for own-only inventory and exact owner/admin Login restrictions. */
  async function personalLoginOperation(
    operation: 'vault.login-list' | 'vault.login-quarantine' | 'vault.login-release',
    input: { referenceId?: string },
    context: AdmittedOperationContext
  ) {
    return governedUserVaultOperation(
      operation,
      context,
      async (actor) => {
        if (operation === 'vault.login-list') {
          const kernel = evaluateOwnedUserOperation(
            coreDb!,
            actor,
            actor.userId,
            'vault.admin',
            VAULT_OPERATION_DEFINITIONS[operation].mutating
          );
          if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
          const items = (
            await listVaultReferencesOffMain(
              coreDb!.dataRoot,
              { ownerScope: 'user', userId: actor.userId },
              { onlyLogin: true }
            )
          ).filter((reference) => reference.login);
          return {
            kernel,
            items,
            reference: null,
          };
        }
        const reference = await findVaultReferenceOffMain(coreDb!.dataRoot, input.referenceId!);
        if (
          !reference?.login ||
          reference.status !== 'active' ||
          reference.ownerScope !== 'user' ||
          !reference.userId
        )
          vaultWorkspaceAccessDenied();
        const kernel = evaluateOwnedUserOperation(
          coreDb!,
          actor,
          reference.userId,
          'vault.admin',
          VAULT_OPERATION_DEFINITIONS[operation].mutating
        );
        if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
        return { kernel, items: null, reference };
      },
      (): Record<string, string> => (input.referenceId ? { referenceId: input.referenceId } : {}),
      async (selected, _actor, beforeSubmit) => {
        if (operation === 'vault.login-list') return { items: selected.items!.map(projectLogin) };
        await beforeSubmit();
        const { userId, referenceId } = selected.reference!;
        const quarantined = operation === 'vault.login-quarantine';
        let homesFailed = false;
        const failedMarkWorkspaces = new Set<string>();
        const pendingMarks: PendingStopWishMark[] = [];
        const retryOnce = async <R>(work: () => Promise<R>): Promise<R> => {
          try {
            return await work();
          } catch {
            return await work();
          }
        };
        const store = async () => {
          homesFailed = false;
          failedMarkWorkspaces.clear();
          pendingMarks.length = 0;
          const updated = await setVaultLoginStateOffMain(coreDb!.dataRoot, {
            userId: userId!,
            referenceId,
            quarantined,
          });
          if (quarantined) {
            const requestedAt = new Date().toISOString();
            const markUsedAtOrAfter = new Date(Date.now() - 1_000).toISOString();
            const openSandboxes = await listOpenExecutionSandboxesOffMain(coreDb!.dataRoot).catch(
              (error) => {
                logRedactedErrorCause('vault.login_quarantine_open_sandboxes_read_failed', error, {
                  referenceId,
                });
                return null;
              }
            );
            const openLaunchIds = openSandboxes
              ? [...new Set(openSandboxes.flatMap(openSandboxLaunchesOf))]
              : undefined;
            const markPayload = {
              referenceId,
              requestedAt,
              ...(openLaunchIds !== undefined ? { openLaunchIds, markUsedAtOrAfter } : {}),
            };
            // Mark User-DB login uses first (owner database), then any pre-upgrade Workspace uses.
            try {
              await retryOnce(() =>
                markReferenceStopRequestedOffMain(
                  coreDb!.dataRoot,
                  { ownerScope: 'user', userId: userId! },
                  markPayload
                )
              );
            } catch (error) {
              homesFailed = true;
              pendingMarks.push({ ownerScope: 'user', userId: userId!, ...markPayload });
              logRedactedErrorCause('vault.login_quarantine_user_stop_wish_failed', error, {
                userId: userId!,
                referenceId,
              });
            }
            let homes: Awaited<ReturnType<typeof listVaultHomesOffMain>> | null = null;
            try {
              homes = await retryOnce(() => listVaultHomesOffMain(coreDb!.dataRoot));
            } catch (error) {
              homesFailed = true;
              pendingMarks.push({ ownerScope: 'all-workspaces', ...markPayload });
              logRedactedErrorCause('vault.login_quarantine_homes_read_failed', error, {
                referenceId,
              });
            }
            if (homes) {
              for (const { workspaceId, lifecycleState } of homes.workspaces) {
                if (lifecycleState === 'archived') continue;
                try {
                  await retryOnce(() =>
                    markReferenceStopRequestedOffMain(
                      coreDb!.dataRoot,
                      { ownerScope: 'workspace', workspaceId },
                      markPayload
                    )
                  );
                } catch (error) {
                  failedMarkWorkspaces.add(workspaceId);
                  pendingMarks.push({ ownerScope: 'workspace', workspaceId, ...markPayload });
                  logRedactedErrorCause('vault.login_quarantine_stop_wish_failed', error, {
                    workspaceId,
                    referenceId,
                  });
                }
              }
            }
          }
          return updated;
        };
        const owner = { ownerScope: 'user', userId: userId! } as const;
        if (quarantined) {
          const { value, stoppedTurns, stillMayHave } = await withdrawEmergency(
            { referenceId, owner, loginQuarantine: true },
            store,
            {
              viewer: viewerOf(context),
              context,
              auditScope: {
                kind: 'user',
                userId: userId!,
                resource: `vault-reference:${referenceId}`,
              },
              stopWishMarkOutcome: () => ({
                homesFailed,
                failedWorkspaces: failedMarkWorkspaces,
                pendingMarks,
              }),
            }
          );
          return { ...projectLogin(value), stoppedTurns, stillMayHave };
        }
        return projectLogin(await store());
      }
    );
  }

  /** Executes the existing Vault lifecycle and awaits required runtime revocation outside SQL. */

  function userOwner(input: { targetUserId?: string | undefined }, c: AdmittedOperationContext) {
    return {
      ownerScope: 'user' as const,
      userId: input.targetUserId ?? publicOperationActor(c).userId,
    };
  }

  async function userItem(owner: ReturnType<typeof userOwner>, referenceId: string) {
    if (!dataRoot) return vaultAdminUnavailableError();
    const reference = await getVaultReferenceOffMain(dataRoot, owner, referenceId);
    if (!reference || reference.ownerScope !== 'user' || reference.userId !== owner.userId)
      return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
    return reference;
  }

  function personalReference(reference: VaultReferenceRecord) {
    return {
      ...projectReference(reference),
      ownerScope: 'user' as const,
      workspaceId: null,
      userId: reference.userId!,
    };
  }

  /** The User write and Core Audit are separate commits. Correlate intent and outcome even for a lost reply. */
  async function personalChange<T>(
    c: AdmittedOperationContext,
    userId: string,
    action: string,
    resource: string,
    change: () => Promise<T>,
    vaultGrantId?: string
  ) {
    if (!dataRoot) return vaultAdminUnavailableError();
    const requestId = c.publicRequestId ?? randomUUID();
    const record: RecordVaultChange = async (outcome) => {
      await recordServerAuditEvent(dataRoot, {
        requestId,
        actor: c.actorRef,
        subject: { kind: 'user', id: userId },
        ...(vaultGrantId ? { vaultGrantId } : {}),
        resource,
        action,
        category: 'system',
        outcome,
        ...(c.delegatedBy ? { delegatedBy: c.delegatedBy } : {}),
        ...(c.authentication ? { authentication: c.authentication } : {}),
        summary: `Personal Vault change ${outcome}.`,
      });
    };
    await c.recheckAdmission?.();
    await record('unknown');
    try {
      return await recordVaultChange(change, record);
    } catch (error) {
      if (
        error instanceof VaultChangeUnknownError &&
        (action === 'vault.share-revoke' || action === 'vault.grant-withdraw')
      ) {
        // Keep the unknown outcome and its cause. A share end is safe to repeat by ID.
        error.message = `OpenKit does not know whether the share ended. ${SAME_REQUEST} to make sure it ends.`;
      }
      if (error instanceof OperationError) throw error;
      if (error instanceof StorageOperationRefusalError) {
        if (action === 'vault.share-create' && error.code === WORKSPACE_ACCESS_DENIED.code)
          vaultWorkspaceAccessDenied();
        return vaultFailure('This Vault change is not allowed.', 'invalid_request', 400, error);
      }
      return vaultFailure(
        'Check the personal Vault before trying again.',
        'vault_mutation_failed',
        409,
        error
      );
    }
  }

  async function savePersonal(
    input: OperationInput<'vault.user-secret-create'> | OperationInput<'vault.user-secret-rotate'>,
    c: AdmittedOperationContext
  ) {
    if (!vaultUnlockState) return vaultAdminUnavailableError();
    const owner = userOwner(input, c);
    const reference = 'referenceId' in input ? await userItem(owner, input.referenceId) : undefined;
    if (!reference) return personalReference(await saveItem(input, owner, c));
    return personalChange(
      c,
      owner.userId,
      'vault.user-secret-rotate',
      `vault-reference:${reference.referenceId}`,
      async () => personalReference(await saveItem(input, owner, c, reference))
    );
  }

  async function withdrawPersonal(
    input: OperationInput<'vault.user-secret-revoke'>,
    c: AdmittedOperationContext,
    emergency: boolean
  ) {
    if (!vaultUnlockState || !dataRoot) return vaultAdminUnavailableError();
    const owner = userOwner(input, c);
    const { referenceId } = input;
    const reference = await userItem(owner, referenceId);
    const resource = `vault-reference:${referenceId}`;
    const backend = vaultUnlockState.backend();
    const target = { referenceId, owner };
    let endingFailed = false;
    const pendingMarks: PendingStopWishMark[] = [];
    const store = async () => {
      const requestedAt = new Date().toISOString();
      const markUsedAtOrAfter = new Date(Date.now() - 1000).toISOString();
      const sandboxes = emergency
        ? await listOpenExecutionSandboxesOffMain(dataRoot).catch(() => null)
        : null;
      const launchInfo = sandboxes
        ? {
            openLaunchIds: [...new Set(sandboxes.flatMap(openSandboxLaunchesOf))],
            markUsedAtOrAfter,
          }
        : {};
      return personalChange(
        c,
        owner.userId,
        emergency ? 'vault.user-secret-emergency-revoke' : 'vault.user-secret-revoke',
        resource,
        () =>
          publicMutation(
            'reference-revoke',
            {
              referenceId,
              ...(emergency
                ? {
                    markStopRequestedAt: requestedAt,
                    ...launchInfo,
                    onStopWishMarkFailed: () => {
                      pendingMarks.push({ ...owner, referenceId, requestedAt, ...launchInfo });
                    },
                  }
                : {}),
              onEndingDispatchFailed: () => {
                endingFailed = true;
              },
            },
            c,
            reference
          )
      );
    };
    const options = {
      viewer: viewerOf(c),
      erase: () => backend.erase(target),
      endingDispatchUnproved: () => endingFailed,
    };
    const result = emergency
      ? await withdrawEmergency(target, store, {
          ...options,
          context: c,
          auditScope: { kind: 'user', userId: owner.userId, resource },
          stopWishMarkOutcome: () => ({
            homesFailed: pendingMarks.length > 0,
            failedWorkspaces: new Set<string>(),
            pendingMarks,
          }),
        })
      : await withdrawOrdinary(target, store, options);
    const { value, ...facts } = result;
    return {
      ...personalReference(value),
      ...facts,
      providerRevocationUrl: providerRevocationUrlForSecretKind(value.secretKind),
    };
  }

  /** Both Vaults seal the same fields and commit their metadata beside the encrypted version. */
  async function saveItem(
    input: {
      material?: string | undefined;
      fields?: readonly AuthoredSecretFieldInput[] | undefined;
      secretKind?: string;
      displayName?: string | undefined;
      destinations?: readonly string[] | null | undefined;
      expiresAt?: string | null | undefined;
      workersMayHold?: boolean | undefined;
      peopleMaySee?: boolean | undefined;
    },
    owner:
      | { ownerScope: 'user'; userId: string }
      | { ownerScope: 'workspace'; workspaceId: string },
    c: AdmittedOperationContext,
    reference?: VaultReferenceRecord,
    onCreate?: (
      id: string,
      save: () => Promise<VaultReferenceRecord>
    ) => Promise<VaultReferenceRecord>
  ) {
    const backend = vaultUnlockState!.backend();
    if (reference && backend.health().state !== 'available')
      return vaultFailure('Vault backend is not available.', 'vault_backend_not_available', 423);
    if (reference) assertCoreMayRotateCredentialFamily(reference);
    let normalizedDestinations: readonly string[] | null | undefined;
    if (input.destinations !== undefined) {
      try {
        normalizedDestinations = normalizeItemDestinations(input.destinations);
      } catch (error) {
        return vaultFailure(
          error instanceof Error ? error.message : 'Invalid destination list.',
          'invalid_request',
          400,
          error
        );
      }
    }
    let expiresAtIso: string | null | undefined;
    if (input.expiresAt !== undefined) {
      if (input.expiresAt === null) {
        expiresAtIso = null;
      } else {
        const expMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(expMs) || (reference && expMs <= Date.now())) {
          return vaultFailure('Vault item expiry must be in the future.', 'invalid_request', 400);
        }
        expiresAtIso = new Date(expMs).toISOString();
      }
    }
    if (!reference) {
      let prepared: ReturnType<typeof prepareCreateVaultFields>;
      try {
        prepared = prepareCreateVaultFields({ material: input.material, fields: input.fields });
      } catch (error) {
        return vaultFailure(
          error instanceof Error ? error.message : 'Invalid Vault fields.',
          'invalid_request',
          400,
          error
        );
      }
      return createPublicVaultItem({
        dataRoot: coreDb!.dataRoot,
        backend,
        context: c,
        prepared,
        material: input.material,
        command: {
          requestId: c.publicRequestId ?? '',
          actor: c.actorRef,
          caller: c.caller,
          ...owner,
          secretKind: input.secretKind!,
          displayName: input.displayName ?? input.secretKind!,
          fields: prepared.declarations,
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(normalizedDestinations !== undefined ? { destinations: normalizedDestinations } : {}),
          ...(expiresAtIso !== undefined ? { expiresAt: expiresAtIso } : {}),
        },
        create: (referenceId, save) => {
          if (owner.ownerScope === 'user')
            return personalChange(
              c,
              owner.userId,
              'vault.user-secret-create',
              `vault-reference:${referenceId}`,
              () => save()
            );
          if (!onCreate)
            throw new OperationError(
              'recovery_required',
              'Workspace Vault change owner is unavailable.',
              409
            );
          return onCreate(referenceId, save);
        },
      });
    }
    let prepared: ReturnType<typeof prepareRotateVaultFields>;
    try {
      prepared = prepareRotateVaultFields(vaultReferenceFieldsOf(reference), {
        material: input.material,
        fields: input.fields,
      });
    } catch (error) {
      return vaultFailure(
        error instanceof Error ? error.message : 'Invalid Vault replacement fields.',
        'invalid_request',
        400,
        error
      );
    }
    const commitRotate = (
      currentVersion: number,
      sealed: Parameters<Parameters<typeof backend.rotate>[1]>[1]
    ) =>
      publicMutation(
        'reference-advance',
        {
          sealed,
          referenceId: reference.referenceId,
          currentVersion,
          expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(normalizedDestinations !== undefined ? { destinations: normalizedDestinations } : {}),
          ...(expiresAtIso !== undefined ? { expiresAt: expiresAtIso } : {}),
        },
        c,
        reference
      );
    try {
      const result =
        (input.fields !== undefined || prepared.declarations.length > 1) && backend.rotateFields
          ? await backend.rotateFields({ reference, fields: prepared.values }, commitRotate)
          : await backend.rotate({ reference, material: input.material! }, commitRotate);
      return result;
    } finally {
      for (const entry of prepared.values) {
        if (Buffer.isBuffer(entry.value)) entry.value.fill(0);
      }
    }
  }
  function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string;
      secretKind?: string;
      expiresAt?: string | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
    },
    c: AdmittedOperationContext,
    action: 'revoke-grant'
  ): Promise<RevokeWorkspaceVaultGrantResponse>;
  function mutate(
    input: { workspaceId: string; referenceId: string },
    c: AdmittedOperationContext,
    action: 'revoke'
  ): Promise<RevokeWorkspaceVaultSecretResponse>;
  function mutate(
    input: OperationInput<'vault.grant-create'>,
    c: AdmittedOperationContext,
    action: 'grant'
  ): Promise<WorkspaceVaultGrant>;
  function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string | undefined;
      fields?: readonly AuthoredSecretFieldInput[] | undefined;
      displayName?: string | undefined;
      workersMayHold?: boolean | undefined;
      peopleMaySee?: boolean | undefined;
      destinations?: readonly string[] | null | undefined;
      secretKind?: string;
      expiresAt?: string | null | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      field?: string | undefined;
      destination?: string | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
    },
    c: AdmittedOperationContext,
    action: 'create' | 'rotate'
  ): Promise<VaultAdminWorkspaceReference>;
  async function mutate(
    input: {
      workspaceId: string;
      referenceId?: string;
      grantId?: string;
      material?: string | undefined;
      fields?: readonly AuthoredSecretFieldInput[] | undefined;
      displayName?: string | undefined;
      workersMayHold?: boolean | undefined;
      peopleMaySee?: boolean | undefined;
      destinations?: readonly string[] | null | undefined;
      secretKind?: string;
      expiresAt?: string | null | undefined;
      injectionPath?: 'gateway-only' | 'runtime-env' | 'runtime-file' | undefined;
      field?: string | undefined;
      destination?: string | undefined;
      targetAgentId?: string | undefined;
      targetLaunchId?: string | undefined;
      targetCapabilityId?: string | undefined;
      shareId?: string | undefined;
      actionMcpTarget?: OperationInput<'vault.grant-create'>['actionMcpTarget'];
    },
    c: AdmittedOperationContext,
    action: 'create' | 'rotate' | 'revoke' | 'grant' | 'revoke-grant'
  ): Promise<MutationResult> {
    if (!coreDb || !vaultUnlockState)
      return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
    const workspaceId = input.workspaceId;

    const backend = vaultUnlockState.backend();
    /** A replay projects the prior result, never another creation event. */
    const recordOutcome = (outcome: Parameters<RecordVaultChange>[0], creationResource?: string) =>
      recordVaultAdminAuditEvent({
        ...(creationResource && c.publicRequestId
          ? { resource: creationResource, requestId: c.publicRequestId }
          : {}),
        coreDb,
        actor: publicOperationActor(c),
        action: `vault.workspace_${action}`,
        outcome,
        errorCode: outcome === 'unknown' ? 'recovery_required' : null,
        summary: {
          succeeded: 'Workspace Vault mutation succeeded.',
          failed: 'Workspace Vault mutation failed.',
          unknown: 'Nobody knows whether this Workspace Vault mutation was made.',
        }[outcome],
        workspaceId,
      });
    const record: RecordVaultChange = (outcome) => recordOutcome(outcome);
    const change = async (): Promise<MutationResult> => {
      if (action === 'revoke-grant') {
        const grant = await getVaultGrantOffMain(
          coreDb.dataRoot,
          { ownerScope: 'workspace', workspaceId },
          input.grantId!
        );
        if (!grant || grant.ownerScope !== 'workspace' || grant.workspaceId !== workspaceId)
          return vaultFailure('Vault grant not found.', 'vault_grant_not_found', 404);
        const { grantId } = grant;
        let endingDispatchUnproved = false;
        const { value, keptByTurns } = await withdrawOrdinary(
          { grantId, workspaceId },
          () =>
            publicMutation(
              'grant-revoke',
              {
                grantId,
                onEndingDispatchFailed: () => {
                  endingDispatchUnproved = true;
                },
              },
              c
            ),
          { record, viewer: viewerOf(c), endingDispatchUnproved: () => endingDispatchUnproved }
        );
        return { ...projectGrant(value), keptByTurns };
      }
      if (action === 'rotate' && backend.health().state !== 'available')
        return vaultFailure('Vault backend is not available.', 'vault_backend_not_available', 423);
      if (action === 'create')
        return projectReference(
          await saveItem(
            input,
            { ownerScope: 'workspace', workspaceId },
            c,
            undefined,
            (id, save) =>
              recordVaultChange(
                save,
                (outcome) => recordOutcome(outcome, `vault-reference:${id}`),
                {
                  isUnrecorded: isVaultRefusal,
                }
              )
          )
        );
      const referenceId = input.referenceId!;
      const workspace = { ownerScope: 'workspace', workspaceId } as const;
      const shared = action === 'grant' && input.shareId !== undefined;
      const readReference = async () => {
        const reference = shared
          ? await findVaultReferenceOffMain(coreDb.dataRoot, referenceId)
          : await getVaultReferenceOffMain(coreDb.dataRoot, workspace, referenceId);
        if (
          !reference ||
          (shared
            ? reference.ownerScope !== 'user'
            : reference.ownerScope !== 'workspace' || reference.workspaceId !== workspaceId)
        )
          return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
        // A repeated revocation or withdrawal of an unbound secret is accepted.
        if (
          reference.status !== 'active' &&
          !(
            action === 'revoke' &&
            (reference.status === 'revoked' || reference.status === 'unbound')
          )
        )
          return vaultFailure('Vault reference is not active.', 'vault_reference_not_active', 409);
        return reference;
      };
      if (action === 'revoke') {
        const reference = await readReference();
        const owner = { ownerScope: 'workspace', workspaceId } as const;
        let endingDispatchUnproved = false;
        const { value, keptByTurns, storedValueErased } = await withdrawOrdinary(
          { referenceId, owner },
          () =>
            publicMutation(
              'reference-revoke',
              {
                referenceId,
                onEndingDispatchFailed: () => {
                  endingDispatchUnproved = true;
                },
              },
              c,
              reference
            ),
          {
            record,
            erase: () => backend.erase({ referenceId, owner }),
            viewer: viewerOf(c),
            endingDispatchUnproved: () => endingDispatchUnproved,
          }
        );
        return {
          ...projectReference(value),
          ...(await retainedBackups(coreDb.dataRoot, workspaceId)),
          storedValueErased,
          providerRevocationUrl: providerRevocationUrlForSecretKind(value.secretKind),
          keptByTurns,
        };
      }
      if (action === 'grant') {
        const workerVisible =
          input.injectionPath === 'runtime-env' || input.injectionPath === 'runtime-file';
        if (workerVisible && input.targetCapabilityId !== undefined)
          return vaultFailure(
            'Worker-visible credential grants cannot prove a capability target.',
            'invalid_request',
            400
          );
        const actionTarget = input.actionMcpTarget;
        const effectiveInjectionPath = actionTarget
          ? 'gateway-only'
          : (input.injectionPath ?? 'gateway-only');
        // The original grant can outlive its item. Normalize caller terms without consulting fresh limits.
        let destination: string | null;
        try {
          const supplied =
            input.destination === undefined ? null : normalizeExactOrigin(input.destination);
          destination = actionTarget ? originOfEndpoint(actionTarget.endpoint) : supplied;
          if (supplied !== null && supplied !== destination)
            throw new Error('Grant destination differs from the Action endpoint.');
        } catch (error) {
          return vaultFailure('Invalid grant destination.', 'invalid_request', 400, error);
        }
        const grant = await withVaultCreation(c, c.publicRequestId, async (requestId) => {
          const command: VaultGrantCreateCommandParams = {
            commandName: 'vault.grant-create',
            requestId,
            actor: c.actorRef,
            caller: c.caller,
            vaultReferenceId: referenceId,
            ...(input.shareId ? { shareId: input.shareId } : {}),
            ownerScope: 'workspace',
            workspaceId,
            allowedInjectionPaths: [effectiveInjectionPath],
            targetAgentId: actionTarget ? null : (input.targetAgentId ?? null),
            targetLaunchId: actionTarget ? null : (input.targetLaunchId ?? null),
            targetCapabilityId: actionTarget
              ? actionMcpCapability({ scope: { kind: 'workspace', workspaceId }, ...actionTarget })
              : (input.targetCapabilityId ?? null),
            lifetime: 'workspace',
            subjectSummary: actionTarget
              ? 'Workspace MCP person Action Gateway-only credential'
              : input.injectionPath === 'runtime-file'
                ? 'High-risk static Worker file'
                : workerVisible
                  ? 'Worker GitHub CLI'
                  : 'Gateway-only credential',
            expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
            field: input.field ?? null,
            destination,
          };
          const prior = await findVaultGrantCommandReplayOffMain(coreDb.dataRoot, command);
          if (prior) return prior;
          if (backend.health().state !== 'available')
            return vaultFailure(
              'Vault backend is not available.',
              'vault_backend_not_available',
              423
            );
          const reference = await readReference();
          if (!(await isUsableSecret(backend, reference)))
            return vaultFailure(
              'Vault storage requires inspection.',
              'vault_recovery_required',
              409
            );
          if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now())
            return vaultFailure('Grant expiry must be in the future.', 'invalid_request', 400);
          if (input.injectionPath === 'runtime-env' && reference.secretKind !== 'github-token')
            return vaultFailure(
              'Worker GitHub grant requires a GitHub token.',
              'invalid_request',
              400
            );
          try {
            validateGrantFieldAndDestination({
              reference,
              injectionPath: effectiveInjectionPath,
              field: input.field,
              destination: input.destination,
              actionMcpEndpoint: actionTarget?.endpoint,
            });
          } catch (error) {
            if (error instanceof VaultGrantLimitError)
              return vaultFailure(error.message, error.code, error.status, error);
            throw error;
          }
          const grantId = allocateEntityId('grant');
          await c.recheckAdmission?.();
          return recordVaultChange(
            () =>
              createVaultGrantCommandOffMain(coreDb.dataRoot, {
                ...command,
                grantId,
                ...(shared && reference.userId
                  ? {
                      referenceOrigin: {
                        scope: 'user' as const,
                        id: reference.userId,
                        generation: 1,
                      },
                    }
                  : {}),
              }),
            (outcome) => recordOutcome(outcome, `vault-grant:${grantId}`),
            { isUnrecorded: isVaultRefusal }
          );
        });
        return projectGrant(grant);
      }
      return projectReference(
        await saveItem(input, { ownerScope: 'workspace', workspaceId }, c, await readReference())
      );
    };
    const isWithdrawal = action === 'revoke' || action === 'revoke-grant';
    try {
      // Creates record only fresh attempts. A withdrawal records its own change before waiting.
      return isWithdrawal || action === 'create' || action === 'grant'
        ? await change()
        : await recordVaultChange(change, record, {
            isUnrecorded: (error) => isVaultRefusal(error) || isEarlierChange(error),
          });
    } catch (error) {
      if (isEarlierChange(error))
        return vaultFailure(
          'Vault storage requires inspection.',
          'vault_recovery_required',
          409,
          error
        );
      if (error instanceof OperationError) throw error;
      return vaultFailure(
        'Vault mutation failed; inspect inventory before a new request.',
        'vault_mutation_failed',
        409,
        error
      );
    }
  }

  return {
    ...createVaultGrantRequestImplementations(
      {
        coreDb,
        dataRoot,
        vaultUnlockState,
        runtimeConfig: dependencies.runtimeConfigManager,
      },
      governReviewedGrantIssue
    ),
    'vault.binding-deliver': (input, context) =>
      readSecretDelivery({ ...dependencies, coreDb }, input, context),
    'vault.binding-replace': (input, context) =>
      replaceSecretBinding({ ...dependencies, coreDb }, input, context),
    'vault.binding-revoke': (input, context) =>
      revokeSecretBinding(
        {
          ...{ ...dependencies, coreDb },
          withdrawFromWorker: async (use, store, record, ctx, auditScope) => {
            const { stoppedTurns, stillMayHave } = await withdrawEmergency(use, store, {
              record,
              viewer: viewerOf(ctx),
              context: ctx,
              auditScope: { kind: 'workspace', ...auditScope },
            });
            return { stoppedTurns, stillMayHave };
          },
        },
        input,
        context
      ),
    ...restoreReview(dataRoot, dependencies.runtimeConfigManager),
    'vault.status': () => {
      return vaultAdminStatus();
    },
    'vault.provider-api-key-set': async (input, c) => {
      if (!vaultUnlockState || !coreDb || !dataRoot) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const providerId = input.providerId;
      const safeProviderId = ProviderApiKeyProfileIdSchema.safeParse(providerId);

      if (!safeProviderId.success) {
        return providerApiKeyError(
          c,
          'Provider id is not supported for API-key configuration.',
          'provider_api_key_not_supported',
          400
        );
      }
      const response = { configured: true as const, providerId };
      const { expectedSecretRef } = input;
      const authority = classifyDataRootConfigAuthority(dataRoot, {
        hasActiveS2Config: dependencies.runtimeConfigManager.hasActiveS2Config(),
      });
      if (authority !== 's2-sqlite') {
        return providerApiKeyError(
          c,
          'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.',
          'unconverted_root_requires_stopped_conversion',
          409
        );
      }

      let currentSecretRef: string | null;
      let selectedRevisionId: string | undefined;
      let providerKeyBinding:
        | {
            readonly providerId: string;
            readonly expectedRevisionId: string;
            readonly expectedSecretRef: string;
          }
        | undefined;
      if (authority === 's2-sqlite') {
        let head: Awaited<ReturnType<typeof readServerProviderKeyHeadOffMain>>;
        try {
          head = await readServerProviderKeyHeadOffMain(coreDb.dataRoot, providerId);
        } catch (error) {
          if (
            error instanceof OperationError &&
            (error.storageCheck === 'provider-config-tables-missing' ||
              error.storageCheck === 'provider-config-body-invalid')
          ) {
            return providerApiKeyError(
              c,
              'Provider profile configuration is invalid.',
              'provider_configuration_invalid',
              409,
              'failed',
              error
            );
          }
          throw error;
        }
        if (!head) {
          return providerApiKeyError(c, 'Provider profile not found.', 'provider_not_found', 404);
        }
        selectedRevisionId = head.revisionId;
        currentSecretRef = head.secretRef ?? null;
      } else {
        let loaded: ReturnType<typeof loadProviderProfiles>;
        try {
          loaded = loadProviderProfiles(dataRoot);
        } catch (error) {
          if (error instanceof OperationError) throw error;
          return providerApiKeyError(
            c,
            'Provider profile configuration is invalid.',
            'provider_configuration_invalid',
            409,
            'failed',
            error
          );
        }
        const matchingProfiles = loaded.profiles.filter((candidate) => candidate.id === providerId);
        const hasProfileDiagnostic = loaded.diagnostics.some(
          (diagnostic) => diagnostic.profileId === providerId
        );

        if (matchingProfiles.length === 0 && !hasProfileDiagnostic) {
          return providerApiKeyError(c, 'Provider profile not found.', 'provider_not_found', 404);
        }
        if (matchingProfiles.length !== 1 || hasProfileDiagnostic) {
          return providerApiKeyError(
            c,
            'Provider profile configuration is invalid.',
            'provider_configuration_invalid',
            409
          );
        }
        currentSecretRef = matchingProfiles[0]!.secretRef ?? null;
      }

      if (currentSecretRef !== expectedSecretRef) {
        return providerApiKeyError(
          c,
          `The secret reference for provider "${providerId}" changed. Reload the provider before saving the API key.`,
          'provider_api_key_reference_changed',
          409
        );
      }
      const referenceId = expectedSecretRef ? readVaultReferenceId(expectedSecretRef) : null;

      if (
        !expectedSecretRef ||
        !referenceId ||
        !isEntityId('vault', referenceId) ||
        !SAFE_PROVIDER_API_KEY_REFERENCE_ID.test(referenceId)
      ) {
        return providerApiKeyError(
          c,
          'Provider profile does not use a supported Vault API-key reference.',
          'provider_api_key_not_supported',
          400
        );
      }
      if (authority === 's2-sqlite' && selectedRevisionId) {
        providerKeyBinding = {
          providerId,
          expectedRevisionId: selectedRevisionId,
          expectedSecretRef,
        };
      }
      const release = reserveProviderKeyWrite(dataRoot, expectedSecretRef);
      if (!release) {
        return providerApiKeyError(
          c,
          'The provider key is being updated or removed. Reload the provider before saving the key.',
          'provider_api_key_update_active',
          409,
          'denied'
        );
      }

      const mapWriteGuardError = async (error: unknown): Promise<never> => {
        if (error instanceof OperationError) {
          if (error.storageCheck === 'provider-key-profile-removed') {
            return providerApiKeyError(
              c,
              'Provider profile not found.',
              'provider_not_found',
              404,
              'failed',
              error
            );
          }
          if (error.storageCheck === 'provider-key-profile-changed') {
            return providerApiKeyError(
              c,
              `The secret reference for provider "${providerId}" changed. Reload the provider before saving the API key.`,
              'provider_api_key_reference_changed',
              409,
              'failed',
              error
            );
          }
          if (
            error.storageCheck === 'provider-config-tables-missing' ||
            error.storageCheck === 'provider-config-body-invalid'
          ) {
            return providerApiKeyError(
              c,
              'Provider profile configuration is invalid.',
              'provider_configuration_invalid',
              409,
              'failed',
              error
            );
          }
        }
        throw error;
      };

      const change = async () => {
        const backend = vaultUnlockState.backend();

        if (backend.health().state !== 'available') {
          return providerApiKeyError(
            c,
            'Vault backend is not available.',
            'vault_backend_not_available',
            423
          );
        }

        const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
        if (!reference) {
          await backend.store(
            { material: input.apiKey, metadata: { ownerScope: 'server' }, referenceId },
            async (_version, sealed) => {
              let created: CreateVaultReferenceResult;
              try {
                created = await publicMutation(
                  'reference-create',
                  {
                    sealed,
                    displayName: 'Provider API key',
                    ownerScope: 'server',
                    referenceId,
                    secretKind: 'provider-api-key',
                    ...(providerKeyBinding ? { providerKeyBinding } : {}),
                  },
                  c
                );
              } catch (error) {
                return mapWriteGuardError(error);
              }
              if (!created.inserted)
                throw new Error('Provider API-key Vault reference already exists.');
              return created.reference;
            }
          );
          return;
        }
        const isServerProviderApiKeyReference =
          reference.ownerScope === 'server' &&
          reference.workspaceId === null &&
          reference.userId === null &&
          reference.displayName === 'Provider API key' &&
          reference.secretKind === 'provider-api-key';
        if (isServerProviderApiKeyReference && reference.status !== 'active')
          return providerApiKeyError(
            c,
            'This provider API-key Vault reference was removed and cannot be reused. Assign a new secretRef on the provider profile and save the key again.',
            'provider_api_key_reference_removed',
            409
          );
        if (!isServerProviderApiKeyReference)
          return providerApiKeyError(
            c,
            'Provider API-key storage requires recovery.',
            'provider_api_key_recovery_required',
            409
          );
        assertCoreMayRotateCredentialFamily(reference);
        await backend.rotate(
          { reference, material: input.apiKey },
          async (currentVersion, sealed) => {
            try {
              return await publicMutation(
                'reference-advance',
                {
                  sealed,
                  currentVersion,
                  expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
                  referenceId,
                  ...(providerKeyBinding ? { providerKeyBinding } : {}),
                },
                c,
                reference
              );
            } catch (error) {
              return mapWriteGuardError(error);
            }
          }
        );
      };
      const failureCode = (isUnknown: boolean) =>
        isUnknown ? 'provider_api_key_recovery_required' : 'provider_api_key_persistence_failed';
      const record: RecordVaultChange = (outcome) =>
        recordVaultAdminAudit(c, {
          action: 'vault.set_provider_api_key',
          outcome,
          ...(outcome === 'succeeded' ? {} : { errorCode: failureCode(outcome === 'unknown') }),
          summary: {
            succeeded: 'Provider API-key configuration succeeded.',
            failed: 'Provider API-key configuration failed.',
            unknown: 'Nobody knows whether this Provider API-key configuration was made.',
          }[outcome],
        });

      try {
        await recordVaultChange(change, record, { isUnrecorded: isVaultRefusal });
        return response;
      } catch (error) {
        const isUnknown = isUnknownVaultEnd(error);
        if (error instanceof OperationError && !isUnknown) throw error;
        return failureCode(isUnknown) === 'provider_api_key_recovery_required'
          ? vaultFailure(
              'Provider API-key storage requires recovery.',
              'provider_api_key_recovery_required',
              409,
              error
            )
          : vaultFailure(
              'Provider API-key configuration failed.',
              'provider_api_key_persistence_failed',
              500,
              error
            );
      } finally {
        release();
      }
    },
    'vault.server-use-list': async () => {
      try {
        if (!coreDb) {
          return vaultFailure('Core DB is not available.', 'not_found', 404);
        }

        return {
          vaultUseRecords: (
            await listVaultUseRecordsOffMain(coreDb.dataRoot, {
              ownerScope: 'server',
            })
          ).map(projectUseRecord),
        } as OperationOutput<'vault.server-use-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.unlock': async (_input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }

      if (isVaultUnlockRateLimited(c)) {
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          errorCode: 'vault_unlock_rate_limited',
          outcome: 'denied',
          summary: 'Vault unlock denied because recent failed attempts exceeded the limit.',
        });

        return vaultFailure('Vault unlock rate limit exceeded.', 'vault_unlock_rate_limited', 429);
      }

      // Attempts that arrive together each count from their start.
      rememberVaultUnlockFailure(c);
      try {
        const keyFilePath =
          dependencies.runtimeConfigManager.current().openKitConfig.vault?.encryptedFile
            ?.keyFilePath;
        if (!keyFilePath) throw new Error('Vault unlock source is unavailable.');
        await unlockState.unlock({ keyFilePath });
        clearVaultUnlockFailures(c);
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          outcome: 'succeeded',
          summary: 'Vault unlock succeeded.',
        });

        return vaultAdminStatus();
      } catch (error) {
        if (error instanceof OperationError) throw error;
        await recordVaultAdminAudit(c, {
          action: 'vault.unlock',
          errorCode: 'vault_unlock_failed',
          outcome: 'failed',
          summary: 'Vault unlock failed.',
        });

        return vaultFailure(
          error instanceof VaultBackendError ? error.reason : 'Vault unlock failed.',
          'vault_unlock_failed',
          400,
          error
        );
      }
    },
    'vault.bootstrap-codex-auth': async (input, c) => {
      if (c.delivery !== 'human') vaultWorkspaceAccessDenied();
      const referenceId = allocateEntityId('vault');
      return governedUserVaultOperation(
        'vault.bootstrap-codex-auth',
        c,
        (actor) => {
          const kernel = evaluateOwnedUserOperation(
            coreDb!,
            actor,
            actor.userId,
            'vault.admin',
            true
          );
          if (kernel.effect !== 'allow') vaultWorkspaceAccessDenied();
          return { kernel };
        },
        () => ({ referenceId }),
        async (_selected, actor, beforeSubmit) => {
          const backend = vaultUnlockState?.backend();
          if (!backend || backend.health().state !== 'available')
            return vaultFailure(
              'Vault backend is not available.',
              'vault_backend_not_available',
              423
            );

          // Only the stock provider refresh is trusted to establish account equality.
          // Submitted account metadata is checked against that result, never used as authority.
          let material: string;
          let accountId: string;
          try {
            const refreshed = await refreshCodexLoginMaterial(
              Buffer.from(input.authJsonBase64, 'base64').toString('utf8'),
              c.signal ?? new AbortController().signal
            );
            accountId = refreshed.accountId;
            material = refreshed.material;
          } catch (cause) {
            return vaultFailure(
              'Codex auth JSON bootstrap failed.',
              'vault_codex_auth_json_bootstrap_failed',
              400,
              cause
            );
          }

          // Refresh, private material storage and native metadata publication remain separate effects.
          // Recheck the same accepted decision at both existing effect boundaries.
          await beforeSubmit();
          if (vaultUnlockState?.backend() !== backend || backend.health().state !== 'available')
            return vaultFailure(
              'Vault backend is not available.',
              'vault_backend_not_available',
              423
            );
          const reference = await backend.store(
            {
              material,
              referenceId,
              metadata: { ownerScope: 'user', userId: actor.userId },
            },
            async (_version, sealed) => {
              await beforeSubmit();
              const result = await createVaultReferenceOffMain(coreDb!.dataRoot, {
                sealed,
                referenceId,
                ownerScope: 'user',
                userId: actor.userId,
                actor: c.actorRef,
                displayName: 'Codex harness Login',
                secretKind: 'codex-auth-json',
                login: { provider: 'codex', accountId, quarantined: false },
              });
              return result.reference;
            }
          );
          return projectLogin(reference);
        }
      );
    },
    'vault.reference-rebind': async (input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }
      if (!coreDb) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const workspaceId = input.workspaceId;
      const referenceId = input.referenceId;

      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);

      if (!reference) {
        return vaultFailure(
          'Workspace vault reference not found.',
          'vault_reference_not_found',
          404
        );
      }
      if (reference.workspaceId !== workspaceId) vaultWorkspaceAccessDenied();
      if (reference.ownerScope !== 'workspace' || reference.workspaceId !== workspaceId) {
        return vaultFailure(
          'Workspace vault reference not found.',
          'vault_reference_not_found',
          404
        );
      }
      if (reference.status !== 'unbound') {
        return vaultFailure(
          'Workspace vault reference is not unbound.',
          'vault_reference_not_unbound',
          409
        );
      }

      const backend = unlockState.backend();
      const health = backend.health();

      if (health.state !== 'available') {
        await recordVaultAdminAudit(c, {
          action: 'vault.rebind_workspace_reference',
          errorCode: 'vault_backend_not_available',
          outcome: 'failed',
          summary:
            'Workspace vault reference rebind failed because the vault backend is not available.',
        });

        return vaultFailure('Vault backend is not available.', 'vault_backend_not_available', 423);
      }

      const newReferenceId = allocateEntityId('vault');
      const rebind = () =>
        backend.store(
          {
            material: Buffer.from(input.materialBase64, 'base64'),
            metadata: { ownerScope: 'workspace', workspaceId },
            referenceId: newReferenceId,
          },
          (currentVersion, sealed) =>
            publicMutation(
              'reference-rebind',
              {
                sealed,
                currentVersion,
                actor: c.actorRef,
                sourceReferenceId: referenceId,
                referenceId: newReferenceId,
                workspaceId,
              },
              c,
              reference
            )
        );
      const record: RecordVaultChange = (outcome) =>
        recordVaultAdminAudit(c, {
          action: 'vault.rebind_workspace_reference',
          outcome,
          ...{
            succeeded: { summary: 'Workspace vault reference rebind succeeded.' },
            failed: {
              errorCode: 'vault_reference_rebind_failed',
              summary: 'Workspace vault reference rebind failed.',
            },
            unknown: {
              errorCode: 'recovery_required',
              summary: 'Nobody knows whether this Workspace vault reference rebind was made.',
            },
          }[outcome],
        });

      try {
        const rebound = await recordVaultChange(rebind, record, { isUnrecorded: isVaultRefusal });
        return {
          currentVersion: rebound.currentVersion,
          ownerScope: rebound.ownerScope,
          referenceId: rebound.referenceId,
          secretKind: rebound.secretKind,
          status: rebound.status,
          workspaceId: rebound.workspaceId,
        } as OperationOutput<'vault.reference-rebind'>;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        return vaultFailure(
          'Workspace vault reference rebind failed.',
          'vault_reference_rebind_failed',
          400,
          error
        );
      }
    },
    'vault.secret-reveal': (input, c) =>
      reveal(input.referenceId, { ownerScope: 'workspace', workspaceId: input.workspaceId }, c),

    'vault.share-create': async (input, c) => {
      if (!dataRoot) return vaultAdminUnavailableError();
      const { userId } = userOwner(input, c);
      return withVaultCreation(c, c.publicRequestId, async (requestId) => {
        const command = {
          requestId,
          actor: c.actorRef,
          caller: c.caller,
          userId,
          referenceId: input.referenceId,
          workspaceId: input.workspaceId,
          audience: input.audience ?? ('own-work' as const),
          workersMayHold: input.workersMayHold ?? false,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        };
        const prior = await findShareCreation(dataRoot, command);
        const shareId = prior?.shareId ?? randomUUID();
        const committed =
          prior ??
          (await personalChange(c, userId, 'vault.share-create', `vault-share:${shareId}`, () =>
            createVaultShareOffMain(dataRoot, { ...command, shareId })
          ));
        // The write and its Audit outcome are decided. A later status read cannot undo consent.
        await c.recheckAdmission?.();
        try {
          return await currentConsent(dataRoot, command, committed.shareId);
        } catch (cause) {
          throw new OperationError(
            'recovery_required',
            'Consent was recorded but the current share status is unavailable. Retry the same request.',
            409,
            { cause }
          );
        }
      });
    },
    'vault.share-revoke': (input, c) => takeBack(input.shareId, c, 'vault.share-revoke'),
    'vault.share-list': async (input, c) => {
      if (!dataRoot) return vaultAdminUnavailableError();
      return { items: await listVaultSharesOffMain(dataRoot, userOwner(input, c).userId) };
    },
    'vault.workspace-share-list': async ({ workspaceId }) => {
      if (!dataRoot) return vaultAdminUnavailableError();
      const items: OperationOutput<'vault.workspace-share-list'>['items'] = [];
      // Only existing User databases can have shares. Opening a new one would create it.
      for (const userId of (await listVaultHomesOffMain(dataRoot, true)).userIds) {
        const shares = await listVaultSharesOffMain(dataRoot, userId, workspaceId);
        items.push(...shares.filter((share) => share.status === 'active'));
      }
      return { items };
    },
    'vault.user-reference-list': async (input, c) => {
      if (!dataRoot) return vaultAdminUnavailableError();
      return {
        items: (await listVaultReferencesOffMain(dataRoot, userOwner(input, c))).map(
          personalReference
        ),
      };
    },
    'vault.user-use-list': async (input, c) => {
      if (!dataRoot) return vaultAdminUnavailableError();
      const records = await listVaultUseRecordsOffMain(dataRoot, userOwner(input, c));
      return {
        vaultUseRecords: records.map((record) => ({
          ...projectUseRecord(record),
          ownerScope: 'user' as const,
          workspaceId: null,
        })),
      } as OperationOutput<'vault.user-use-list'>;
    },
    'vault.user-secret-create': savePersonal,
    'vault.user-secret-rotate': savePersonal,
    'vault.user-secret-edit': async (input, c) => {
      const owner = userOwner(input, c);
      const { targetUserId: _, ...edits } = input;
      await userItem(owner, input.referenceId);
      return personalChange(
        c,
        owner.userId,
        'vault.user-secret-edit',
        `vault-reference:${input.referenceId}`,
        async () => {
          await c.recheckAdmission?.();
          return personalReference(
            await editVaultReferenceOffMain(dataRoot!, { ...edits, owner, actor: c.actorRef })
          );
        }
      );
    },
    'vault.user-secret-revoke': (input, c) =>
      withdrawPersonal(input, c, false) as Promise<OperationOutput<'vault.user-secret-revoke'>>,
    'vault.user-secret-emergency-revoke': (input, c) =>
      withdrawPersonal(input, c, true) as Promise<
        OperationOutput<'vault.user-secret-emergency-revoke'>
      >,
    'vault.user-withdrawal-preview': async (input, c) => {
      const owner = userOwner(input, c);
      await userItem(owner, input.referenceId);
      const inspected = await findCredentialHolders(
        dataRoot!,
        { owner, referenceId: input.referenceId },
        viewerOf(c)
      );
      return {
        workersWithValue: inspected.withValue,
        workersUsingThroughOpenKit: inspected.mediated,
      };
    },
    'vault.user-secret-reveal': (input, c) =>
      reveal(
        input.referenceId,
        { ownerScope: 'user', userId: input.targetUserId ?? publicOperationActor(c).userId },
        c
      ),
    'vault.reference-list': async (input) => {
      if (!coreDb) {
        return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
      }

      const workspaceId = input.workspaceId;
      const items = (
        await listVaultReferencesOffMain(coreDb.dataRoot, {
          ownerScope: 'workspace',
          workspaceId,
        })
      ).map(projectReference);

      return {
        items,
        workspaceId,
      } as OperationOutput<'vault.reference-list'>;
    },
    'vault.use-list': async (input) => {
      try {
        if (!coreDb) {
          return vaultFailure('Vault storage is not configured.', 'vault_storage_unavailable', 503);
        }
        const workspaceId = input.workspaceId;
        return {
          workspaceId,
          vaultUseRecords: (
            await listVaultUseRecordsOffMain(coreDb.dataRoot, {
              ownerScope: 'workspace',
              workspaceId,
            })
          ).map(projectUseRecord),
        } as OperationOutput<'vault.use-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.lock': async (_input, c) => {
      const unlockState = vaultUnlockState;

      if (!unlockState) {
        return vaultAdminUnavailableError();
      }

      if (unlockState.lockAndNotify) {
        await unlockState.lockAndNotify();
      } else {
        unlockState.lock();
      }
      await recordVaultAdminAudit(c, {
        action: 'vault.lock',
        outcome: 'succeeded',
        summary: 'Vault lock succeeded.',
      });

      return vaultAdminStatus();
    },
    'vault.grant-list': async (input) => {
      try {
        const workspaceId = input.workspaceId;
        if (!coreDb) {
          return vaultFailure('Core DB is not available.', 'not_found', 404);
        }

        const items = await listVaultGrantsOffMain(
          coreDb.dataRoot,
          { ownerScope: 'workspace', workspaceId },
          { onlyTarget: true }
        );
        return {
          workspaceId,
          items: items.map((grant) => ({
            ...projectGrant(grant),
            handsOutSecretValue: grant.allowedInjectionPaths.some(handsOutSecretValue),
            valueDisclosure: grantValueDisclosure(grant.allowedInjectionPaths),
          })),
        } as OperationOutput<'vault.grant-list'>;
      } catch (error) {
        vaultReadFailure(error);
      }
    },
    'vault.secret-create': (input, c) => mutate(input, c, 'create'),
    'vault.secret-rotate': (input, c) => mutate(input, c, 'rotate'),
    'vault.secret-edit': async (input, c) => {
      if (!coreDb || !vaultUnlockState)
        return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
      const { workspaceId, referenceId } = input;
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== workspaceId
      )
        return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
      if (reference.status !== 'active')
        return vaultFailure('Vault reference is not active.', 'vault_reference_not_active', 409);
      const audit = prepareAuditEvent({
        auditEventId: allocateEntityId('aud'),
        workspaceId,
        actor: c.actorRef,
        ...(c.delegatedBy === undefined ? {} : { delegatedBy: c.delegatedBy }),
        ...(c.authentication ? { authentication: c.authentication } : {}),
        category: 'system',
        action: 'vault.secret-edit',
        outcome: 'succeeded',
        resource: `vault-reference:${referenceId}`,
        summary: 'Workspace Vault item metadata or limits were updated.',
      });
      await c.recheckAdmission?.();
      try {
        const updated = await editVaultReferenceOffMain(coreDb.dataRoot, {
          owner: { ownerScope: 'workspace', workspaceId },
          actor: c.actorRef,
          referenceId,
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          ...(input.workersMayHold !== undefined ? { workersMayHold: input.workersMayHold } : {}),
          ...(input.peopleMaySee !== undefined ? { peopleMaySee: input.peopleMaySee } : {}),
          ...(input.destinations !== undefined ? { destinations: input.destinations } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          audit,
        });
        return projectReference(updated);
      } catch (error) {
        if (error instanceof OperationError || error instanceof StorageOperationRefusalError) {
          if (error.code === 'vault_reference_edit_widening_forbidden') {
            return vaultFailure(error.message, 'invalid_request', 400, error);
          }
          if (error.code === 'vault_reference_not_found') {
            return vaultFailure(
              'Vault reference not found.',
              'vault_reference_not_found',
              404,
              error
            );
          }
          if (error.code === 'vault_reference_inactive') {
            return vaultFailure(
              'Vault reference is not active.',
              'vault_reference_not_active',
              409,
              error
            );
          }
        }
        throw error;
      }
    },
    'vault.secret-revoke': (input, c) => mutate(input, c, 'revoke'),
    'vault.secret-emergency-revoke': async (
      input,
      c
    ): Promise<EmergencyRevokeWorkspaceVaultSecretResponse> => {
      if (!coreDb || !vaultUnlockState)
        return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
      const { workspaceId, referenceId } = input;
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== workspaceId
      )
        return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
      const owner = { ownerScope: 'workspace', workspaceId } as const;
      const backend = vaultUnlockState.backend();
      const auditEventId = allocateEntityId('aud');
      const audit = prepareAuditEvent({
        auditEventId,
        workspaceId,
        actor: c.actorRef,
        ...(c.delegatedBy === undefined ? {} : { delegatedBy: c.delegatedBy }),
        ...(c.authentication ? { authentication: c.authentication } : {}),
        category: 'system',
        action: 'vault.secret-emergency-revoke',
        outcome: 'succeeded',
        resource: `vault-reference:${referenceId}`,
        summary: 'Emergency withdrawal of a Workspace secret was stored.',
      });
      const record: RecordVaultChange = async (outcome) => {
        // The withdrawal transaction already wrote the succeeded event under auditEventId.
        if (outcome === 'succeeded') return;
        await recordVaultAuditEvent({
          workspaceDb: { dataRoot: coreDb.dataRoot, workspaceId },
          workspaceId,
          auditEventId,
          actor: c.actorRef,
          ...(c.delegatedBy === undefined ? {} : { delegatedBy: c.delegatedBy }),
          ...(c.authentication ? { authentication: c.authentication } : {}),
          category: 'system',
          action: 'vault.secret-emergency-revoke',
          outcome,
          severity: outcome === 'unknown' ? 'warning' : 'error',
          errorCode: outcome === 'unknown' ? 'recovery_required' : 'vault_withdrawal_failed',
          resource: `vault-reference:${referenceId}`,
          summary:
            outcome === 'unknown'
              ? 'Nobody knows whether the emergency withdrawal of this Workspace secret was stored.'
              : 'Emergency withdrawal of this Workspace secret failed. Nothing changed.',
        });
      };
      const failedMarkWorkspaces = new Set<string>();
      const pendingMarks: PendingStopWishMark[] = [];
      let endingDispatchUnproved = false;
      const { value, storedValueErased, stoppedTurns, stillMayHave } = await withdrawEmergency(
        { referenceId, owner },
        async () => {
          failedMarkWorkspaces.clear();
          pendingMarks.length = 0;
          endingDispatchUnproved = false;
          const requestedAt = new Date().toISOString();
          const markUsedAtOrAfter = new Date(Date.now() - 1_000).toISOString();
          const openSandboxes = await listOpenExecutionSandboxesOffMain(coreDb.dataRoot).catch(
            () => null
          );
          const openLaunchIds = openSandboxes
            ? [...new Set(openSandboxes.flatMap(openSandboxLaunchesOf))]
            : undefined;
          return publicMutation(
            'reference-revoke',
            {
              referenceId,
              audit,
              markStopRequestedAt: requestedAt,
              ...(openLaunchIds !== undefined ? { openLaunchIds, markUsedAtOrAfter } : {}),
              onStopWishMarkFailed: () => {
                failedMarkWorkspaces.add(workspaceId);
                pendingMarks.push({
                  referenceId,
                  ownerScope: 'workspace',
                  workspaceId,
                  requestedAt,
                  ...(openLaunchIds !== undefined ? { openLaunchIds, markUsedAtOrAfter } : {}),
                });
              },
              onEndingDispatchFailed: () => {
                endingDispatchUnproved = true;
              },
            },
            c,
            reference
          );
        },
        {
          record,
          erase: () => backend.erase({ referenceId, owner }),
          viewer: viewerOf(c),
          context: c,
          auditScope: {
            kind: 'workspace',
            workspaceId,
            resource: `vault-reference:${referenceId}`,
          },
          stopWishMarkOutcome: () => ({
            homesFailed: false,
            failedWorkspaces: failedMarkWorkspaces,
            pendingMarks,
          }),
          endingDispatchUnproved: () => endingDispatchUnproved,
        }
      );
      return {
        ...projectReference(value),
        ...(await retainedBackups(coreDb.dataRoot, workspaceId)),
        storedValueErased,
        stoppedTurns,
        stillMayHave,
        providerRevocationUrl: providerRevocationUrlForSecretKind(value.secretKind),
      };
    },
    'vault.withdrawal-preview': async (input, c): Promise<WithdrawalPreviewResponse> => {
      if (!coreDb)
        return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
      const { workspaceId, referenceId, grantId } = input;
      if (referenceId) {
        const reference = await findVaultReferenceOffMain(coreDb.dataRoot, referenceId);
        if (
          !reference ||
          reference.ownerScope !== 'workspace' ||
          reference.workspaceId !== workspaceId
        )
          return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
        return buildWithdrawalPreview({
          dataRoot: coreDb.dataRoot,
          workspaceId,
          targetKind: 'secret',
          reference,
          grantId: null,
          status: reference.status,
          viewer: viewerOf(c),
        });
      }
      const grant = await getVaultGrantOffMain(
        coreDb.dataRoot,
        { ownerScope: 'workspace', workspaceId },
        grantId!
      );
      if (!grant || grant.ownerScope !== 'workspace' || grant.workspaceId !== workspaceId)
        return vaultFailure('Vault grant not found.', 'vault_grant_not_found', 404);
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, grant.vaultReferenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== workspaceId
      )
        return vaultFailure('Vault reference not found.', 'vault_reference_not_found', 404);
      return buildWithdrawalPreview({
        dataRoot: coreDb.dataRoot,
        workspaceId,
        targetKind: 'grant',
        reference,
        grantId: grant.grantId,
        status: grant.status,
        viewer: viewerOf(c),
      });
    },
    'vault.grant-create': (input, c) => mutate(input, c, 'grant'),
    'vault.grant-withdraw': (input, c) => withdrawOwnedGrant(input, c),
    'vault.login-list': (input, c) =>
      personalLoginOperation('vault.login-list', input, c) as Promise<
        OperationOutput<'vault.login-list'>
      >,
    'vault.login-quarantine': quarantineLogin,
    'vault.login-release': (input, c) =>
      personalLoginOperation('vault.login-release', input, c) as Promise<
        OperationOutput<'vault.login-release'>
      >,
    'vault.grant-narrow': async (input, c) => {
      const actor = publicOperationActor(c);
      if (!coreDb || !vaultUnlockState)
        return vaultFailure('Vault storage is unavailable.', 'vault_storage_unavailable', 503);
      const source = await findVaultGrantOffMain(coreDb.dataRoot, input.grantId);
      if (!source || source.ownerScope !== 'workspace' || source.workspaceId !== input.workspaceId)
        return vaultFailure('Vault grant not found.', 'vault_grant_not_found', 404);
      const reference = await findVaultReferenceOffMain(coreDb.dataRoot, source.vaultReferenceId);
      if (
        !reference ||
        reference.ownerScope !== 'workspace' ||
        reference.workspaceId !== input.workspaceId ||
        reference.userId !== null
      )
        return vaultFailure('Vault reference is not current.', 'vault_reference_not_active', 409);
      if (
        source.lifetime !== 'workspace' ||
        source.userId !== null ||
        source.allowedInjectionPaths.length !== 1 ||
        !['gateway-only', 'runtime-env', 'runtime-file'].includes(
          source.allowedInjectionPaths[0]!
        ) ||
        (source.allowedInjectionPaths[0] === 'runtime-env' &&
          (reference.secretKind !== 'github-token' ||
            input.constraints.targetCapabilityId !== undefined ||
            source.targetCapabilityId !== null)) ||
        (source.allowedInjectionPaths[0] === 'runtime-file' &&
          (input.constraints.targetCapabilityId !== undefined ||
            source.targetCapabilityId !== null)) ||
        (source.targetCapabilityId !== null &&
          !['mcp.list-tools', 'mcp.call-tool'].includes(source.targetCapabilityId))
      )
        return vaultFailure('Grant shape is not supported for narrowing.', 'invalid_request', 400);
      try {
        const replacementGrantId = allocateEntityId('grant');
        const evidence = prepareVaultAdminAudit({
          actor,
          action: 'vault.workspace_narrow-grant',
          outcome: 'succeeded',
          summary:
            'Workspace Vault grant narrowed through replacement. Explicit binding update is required.',
          workspaceId: input.workspaceId,
          resource: `vault-grant:${source.grantId}`,
          vaultGrantId: replacementGrantId,
        });
        await c.recheckAdmission?.();
        const { grantId } = source;
        const { workspaceId } = input;
        let endingDispatchUnproved = false;
        const { value, keptByTurns } = await withdrawOrdinary(
          { grantId, workspaceId },
          () =>
            narrowVaultGrantOffMain(coreDb.dataRoot, {
              grantId,
              replacementGrantId,
              constraints: input.constraints,
              owner: { ownerScope: 'workspace', workspaceId },
              audit: evidence.audit,
              onEndingDispatchFailed: () => {
                endingDispatchUnproved = true;
              },
            }),
          {
            viewer: viewerOf(c),
            endingDispatchUnproved: () => endingDispatchUnproved,
            askAgain: `Revoke the earlier grant ${grantId}`,
          }
        );
        return {
          revokedGrant: projectGrant(value.revokedGrant),
          grant: projectGrant(value.grant),
          keptByTurns,
        } as OperationOutput<'vault.grant-narrow'>;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        if (error instanceof VaultGrantNarrowingError)
          return vaultFailure(
            error.message,
            error.status === 400 ? 'invalid_request' : 'vault_grant_not_active',
            error.status,
            error
          );
        return vaultFailure(
          'Vault grant narrowing failed; inspect inventory before a new request.',
          'vault_mutation_failed',
          409,
          error
        );
      }
    },
    'vault.grant-revoke': (input, c) => mutate(input, c, 'revoke-grant'),
  } satisfies FamilyImplementations<typeof VAULT_OPERATION_DEFINITIONS>;
}
/** Public Login projection deliberately omits account equality, backend metadata and material. */
function projectLogin(reference: VaultReferenceRecord): VaultLoginView {
  if (!reference.login) vaultWorkspaceAccessDenied();
  return {
    referenceId: reference.referenceId,
    provider: reference.login.provider,
    status: reference.status,
    currentVersion: reference.currentVersion,
    quarantined: reference.login.quarantined,
    observations: null,
  };
}

async function retainedBackups(dataRoot: string, workspaceId: string) {
  try {
    const { backups, unreadable } = await fileWorkerListWorkspaceBackups({ dataRoot, workspaceId });
    return {
      backups: backups.flatMap(({ backupId, createdAt, purpose, asFound }) =>
        purpose === 'backup' || purpose === 'preservation'
          ? [{ backupId, createdAt, kind: asFound ? ('asFound' as const) : purpose }]
          : []
      ),
      backupInventoryComplete: unreadable.length === 0,
    };
  } catch (error) {
    logRedactedErrorCause('workspace.backup_inventory_unavailable', error);
    return { backups: [], backupInventoryComplete: false };
  }
}

/** Select public metadata explicitly, excluding backend locators and display content; native Workspace creation and ownership checks establish the narrower type, and shared framing validates it. */
function projectReference(reference: VaultReferenceRecord) {
  const { currentVersion, ownerScope, referenceId, secretKind, status, workspaceId } = reference;
  return {
    currentVersion,
    ownerScope,
    referenceId,
    secretKind,
    status,
    workspaceId,
    displayName: reference.displayName,
    fields: vaultReferenceFieldsOf(reference).map((field) => ({ id: field.id, type: field.type })),
    workersMayHold: vaultReferenceWorkersMayHold(reference),
    peopleMaySee: vaultReferencePeopleMaySee(reference),
    destinations: reference.destinations ? [...reference.destinations] : null,
    expiresAt: reference.expiresAt ?? null,
    endedAt: reference.endedAt ?? null,
    endedReason: reference.endedReason ?? null,
  } as VaultAdminWorkspaceReference;
}

/** Projects public Workspace grant fields explicitly so private storage columns never cross strict App API schemas. */
function projectGrant(grant: import('./vault-native-codecs.js').VaultGrantRecord) {
  return {
    issuance: grant.issuance,
    grantId: grant.grantId,
    shareId: grant.shareId ?? null,
    vaultReferenceId: grant.vaultReferenceId,
    ownerScope: grant.ownerScope,
    workspaceId: grant.workspaceId,
    userId: grant.userId,
    subjectSummary: grant.subjectSummary,
    targetAgentId: grant.targetAgentId,
    targetLaunchId: grant.targetLaunchId,
    targetCapabilityId: grant.targetCapabilityId,
    allowedInjectionPaths: [...grant.allowedInjectionPaths],
    lifetime: grant.lifetime,
    policyDecisionId: grant.policyDecisionId,
    approvalId: grant.approvalId,
    status: grant.status,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    field: grant.field ?? null,
    destination: grant.destination ?? null,
    connectionId: grant.connectionId ?? null,
    endedAt: grant.endedAt ?? null,
    endedReason: grant.endedReason ?? null,
  } as WorkspaceVaultGrant;
}

/** Projects public Vault use record fields explicitly, keeping holder place and internal stop-wish columns private. */
function projectUseRecord(record: import('./vault-native-codecs.js').VaultUseRecord) {
  return {
    useId: record.useId,
    ownerScope: record.ownerScope,
    workspaceId: record.workspaceId,
    vaultReferenceId: record.vaultReferenceId,
    materialVersion: record.materialVersion,
    resolvingPath: record.resolvingPath,
    grantId: record.grantId,
    launchId: record.launchId,
    capabilityCallId: record.capabilityCallId,
    outcome: record.outcome,
    failureCode: record.failureCode,
    auditEventId: record.auditEventId,
    usedAt: record.usedAt,
    consumerWorkspaceId: record.consumerWorkspaceId ?? null,
    shareId: record.shareId ?? null,
    field: record.field ?? null,
    injectionPath: record.injectionPath ?? null,
    target: record.target ?? null,
    connectionId: record.connectionId ?? null,
    holderKind: record.holderKind ?? null,
    holderId: record.holderId ?? null,
    deliveredAt: record.deliveredAt ?? null,
    deliveryProof: record.deliveryProof ?? null,
    valueExpiresAt: record.valueExpiresAt ?? null,
    holderEndedAt: record.holderEndedAt ?? null,
    holderEndProof: record.holderEndProof ?? null,
  };
}

/** Uses the existing Vault failure owner for every non-enumerating Workspace access refusal. */
function vaultWorkspaceAccessDenied(): never {
  vaultFailure(
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** Publishes only fixed Vault refusal fields; backend causes stay inside their existing safe boundary. */
function vaultFailure(message: string, code: string, status: number, cause?: unknown): never {
  throw new OperationError(code, message, status, cause === undefined ? {} : { cause });
}
/** Classifies only retained decoder and unavailable-record failures; unexpected read failures escape. */
function vaultReadFailure(error: unknown): never {
  if (error instanceof SyntaxError || error instanceof z.ZodError)
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  if (error instanceof StoreRecordNotFoundError)
    throw new OperationError('not_found', error.message, 404, { cause: error });
  throw error;
}
