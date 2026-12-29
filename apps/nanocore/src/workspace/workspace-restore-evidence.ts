import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceRecoveryReport } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
  WorkspaceSnapshotReport,
} from '@openkit/protocol/retained';
import type { JoinedWorkspaceRestoreAccessProjection } from '../auth/membership-copy.js';
import { isScopeAdmitted, scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import { decisions } from '../policy/policy-copy.js';
import {
  type PolicyRestoreLoss,
  type PolicyRestorePlan,
  planPolicyRestoreNarrowing,
} from '../policy/policy-revision-sql.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerFindWorkspaceDamage,
  fileWorkerListWorkspaceBackups,
  fileWorkerListWorkspaceRestoreSlots,
  fileWorkerReadClosedWorkspaceInventory,
  fileWorkerReadRestoreCopy,
  fileWorkerVerifyWorkspaceBackup,
} from '../storage/file-worker-client.js';
import type { FileWorkerWorkspaceLoss } from '../storage/file-worker-protocol.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type WorkspaceRestoreCanonicalChoice,
  workspaceRestoreAccessDigest,
  workspaceRestoreCommand,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import {
  compareVaultReferenceMetadataSnapshots,
  type WorkspaceSavedSecrets,
} from '../vault/vault-port.js';
import { DATABASE_CHECK } from './workspace-backup-bundle.js';
import {
  abandonWorkspaceRestoreAttemptCore,
  finishWorkspaceRestoreAttemptCore,
  restoreAttemptNotFound,
} from './workspace-recovery-service.js';
import type {
  InspectedRestoreCopy,
  WorkspaceInventorySnapshot,
} from './workspace-restore-inventory.js';
import {
  type ReloadRestoredWorkspace,
  type RestoreAdmission,
  readRestoreServerAuthorityWithHead,
  recheckRestore,
  restorePrincipal,
} from './workspace-restore-steps.js';
import {
  mapBackupWorkerError,
  requireAdministratorCaller,
  restoreWorkspaceBackupOffMain,
  withWorkspacePublisherGate,
} from './workspace-snapshot-service.js';

/**
 * M1 read-only evidence & choice-bound switch contract for Workspace restore (`line-m-restore-facts-1227.md`).
 *
 * Supplies the five owner-backed facts to P's `workspace/restore-report.ts`:
 *   1. Consistent copy & live item-keyed inventory (identity + revision/content digests, omissions & unknowns)
 *   2. Effective access projection (backed by M2's access evaluator + A-IDN-22 ownership check)
 *   3. Planned vs proved external resets (schedules, in-flight work, supply, Vault grants, Channel refusal)
 *   4. Exact predecessor & attempt outcome (no latest-match fallback, no stage-only reconstruction, survives source removal)
 *   5. Separately sampled current holds & availability (never conflated with historical outcome)
 */

/** Candidate backup summary returned before choosing a copy. */
export interface WorkspaceRestoreCandidate {
  readonly backupId: string;
  readonly kind: 'daily' | 'manual' | 'preservation';
  readonly purpose: 'backup' | 'preservation';
  readonly capturedAt: string;
  readonly capturedRevision: number;
  readonly manifestDigest: string;
  readonly lostWorkerFiles: number;
}

export interface WorkspaceRestoreCandidateList {
  readonly workspaceId: string;
  readonly candidates: readonly WorkspaceRestoreCandidate[];
  readonly nonRestorableBackupIds: readonly string[];
  readonly unreadableBackupIds: readonly string[];
}

/** Blocking issue that stops publication before any mutation. */
export interface WorkspaceRestoreBlocker {
  readonly code:
    | 'workspace_not_found'
    | 'workspace_not_archived'
    | 'workspace_delete_pending'
    | 'restore_in_progress'
    | 'legal_hold_active'
    | 'running_work_active'
    | 'backup_not_restorable'
    | 'backup_unreadable'
    | 'owner_not_active_in_captured_membership'
    | 'owner_inactive_on_server'
    | 'access_reference_invalid'
    | 'saved_secrets_unknown'
    | 'live_damage_unaccepted'
    | 'live_damage_inspection_failed';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

/** Effective access projection for a Workspace restore (M2 owns the policy/membership evaluator). */
export type WorkspaceRestoreAccessProjection = Omit<
  JoinedWorkspaceRestoreAccessProjection,
  'authorityProjection'
>;

export type WorkspaceRestoreChannelRefusalProvider = (input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
}) =>
  | {
      readonly sourceRefused: boolean | 'unknown';
      readonly liveRefused: boolean | 'unknown';
      readonly effectiveRefused: boolean;
      readonly addedRefusal: boolean;
    }
  | Promise<{
      readonly sourceRefused: boolean | 'unknown';
      readonly liveRefused: boolean | 'unknown';
      readonly effectiveRefused: boolean;
      readonly addedRefusal: boolean;
    }>;

/** External reset evidence: explicitly distinguishes `'planned'` (pre-choice) from `'proved'` (post-W1). */
export interface WorkspaceRestoreResetFacts {
  readonly stage: 'planned' | 'proved';
  readonly schedules: {
    readonly status: 'planned' | 'proved' | 'unknown';
    readonly activeScheduleIdsToPause: readonly string[];
  };
  readonly inFlightWork: {
    readonly status: 'planned' | 'proved' | 'unknown';
    readonly interruptedTurnIds: readonly string[];
    readonly unknownEffectTurnIds: readonly string[];
    readonly unknownEffectsNote: string;
  };
  readonly toolsAndConnectors: {
    readonly status: 'planned' | 'proved' | 'unknown';
    readonly targetsToDisable: readonly {
      readonly targetKind: 'mcp' | 'connector';
      readonly targetId: string;
      readonly hasPersonActions: boolean;
    }[];
  };
  readonly vaultGrants: {
    readonly status: 'planned' | 'proved' | 'unknown';
    readonly activeGrantCountToEnd: number | null;
    readonly requiresOwnerReview: boolean;
    readonly unknownSince: string | null;
  };
  readonly channelRefusal: {
    readonly status: 'planned' | 'proved' | 'unknown';
    readonly sourceRefused: boolean | 'unknown';
    readonly liveRefused: boolean | 'unknown';
    readonly effectiveRefused: boolean;
    readonly addedRefusal: boolean;
    readonly reconnectRequiresPerson: true;
  };
  readonly authorityNarrowing?: {
    readonly status: 'not_needed' | 'planned' | 'blocked' | 'unknown';
    readonly lostPolicyHistory: boolean;
    readonly lostGatewayHistory: boolean;
    readonly closedWorkAllowGrantIds: readonly string[];
    readonly removedServerPolicyStatements: PolicyRestorePlan['removed'];
    readonly blockedServerPolicyStatements: PolicyRestorePlan['blocked'];
  };
}

/** Explicit coverage, omissions, and unknowns of a restore comparison. */
export interface WorkspaceRestoreCoverageFacts {
  readonly omittedVolumes: readonly string[];
  readonly omittedProjections: readonly string[];
  readonly lostWorkerFiles: readonly {
    readonly turnId: string;
    readonly path: string;
    readonly state: 'missing' | 'damaged';
  }[];
  readonly externalDependencies: readonly {
    readonly kind: 'vault' | 'worker-volume' | 'channels';
    readonly reference: string;
    readonly availability: 'encrypted-without-key' | 'omitted' | 'excluded';
  }[];
  readonly backupUnreadableFamilies: readonly string[];
  readonly liveUnreadableFamilies: readonly string[];
  readonly liveDamage: {
    readonly status: 'clean' | 'damaged' | 'inspection_failed';
    readonly damaged: boolean;
    readonly damageDigest: string | null;
    readonly failedChecks: readonly string[];
    readonly inspectionFailureReason: string | null;
  };
  readonly unknowns: readonly string[];
}

/** Complete read-only comparison result supplied to P before the administrator confirms. */
export interface WorkspaceRestoreComparisonEvidence extends WorkspaceSavedSecrets {
  readonly workspaceId: string;
  readonly backup: {
    readonly backupId: string;
    readonly purpose: 'backup' | 'move' | 'preservation' | 'final';
    readonly capturedAt: string;
    readonly capturedRevision: number;
    readonly sourceDeploymentId: string;
    readonly manifestDigest: string;
    readonly asFound: boolean;
    readonly inventory: WorkspaceInventorySnapshot;
  };
  readonly live: {
    readonly lifecycleState: string;
    readonly status: string;
    readonly ownerUserId: string;
    readonly generation: number | null;
    readonly registryRevision: number;
    readonly inventory: WorkspaceInventorySnapshot;
  };
  readonly coverage: WorkspaceRestoreCoverageFacts;
  readonly access: WorkspaceRestoreAccessProjection;
  readonly vaultChanges: ReturnType<typeof vaultChanges>;
  readonly resets: WorkspaceRestoreResetFacts;
  /** Canonical choice bound into the existing command request hash (excludes elapsed age). */
  readonly canonicalChoice: WorkspaceRestoreCanonicalChoice | null;
  readonly canRestore: boolean;
  readonly blockers: readonly WorkspaceRestoreBlocker[];
}

/** Exact attempt selector: prefers `(restoreOriginalKey, w7Revision)` and rejects ambiguity. */
export interface WorkspaceRestoreAttemptSelector {
  readonly restoreOriginalKey?: string | undefined;
  readonly w7Revision?: number | undefined;
  readonly requestId?: string | undefined;
  readonly actorUserId?: string | undefined;
  readonly backupId?: string | undefined;
}

/** Fact 4: exact historical attempt outcome, separate from current availability. */
export interface WorkspaceRestoreAttemptEvidence {
  readonly savedSecrets: WorkspaceSavedSecrets['savedSecrets'];
  readonly workspaceId: string;
  readonly attempt: {
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string | null;
    readonly requestedBy: string | null;
    readonly finishedBy: { readonly id: string; readonly requestId: string } | null;
  };
  readonly state: 'completed' | 'abandoned' | 'stopped' | 'uncertain';
  readonly source: {
    readonly backupId: string | null;
    readonly manifestDigest: string | null;
    readonly capturedAt: string | null;
    readonly capturedRevision: number | null;
    readonly currentlyAvailable: boolean;
  };
  readonly predecessor: {
    readonly fromGeneration: number;
    readonly preservationBackupId: string | null;
    readonly preservationManifestDigest: string | null;
    readonly kind: 'backup' | 'as_found' | 'unknown';
  };
  readonly outcome:
    | {
        readonly kind: 'completed';
        readonly toGeneration: number;
        readonly toRevision: number;
        readonly placedInventoryDigest: string | null;
        readonly interruptedTurnIds: readonly string[];
        readonly vault: WorkspaceRestoreVault | null;
        readonly knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChange | null;
      }
    | {
        readonly kind: 'abandoned';
        readonly restoredToGeneration: number;
        readonly toRevision: number;
      }
    | {
        readonly kind: 'stopped' | 'uncertain';
        readonly reason: string;
        readonly hasCandidateStage: boolean | null;
        readonly hasPredecessorStage: boolean | null;
        readonly needsNewReview: {
          readonly required: boolean;
          readonly reason: 'legacy_choice_less' | 'evidence_unreadable' | null;
        };
      };
}

/** Per-side Fact 4 historical inventory verified against exact attempt identity and digest. */
export type WorkspaceHistoricalSideInventory =
  | {
      readonly status: 'verified';
      readonly backupId: string;
      readonly purpose: 'backup' | 'move' | 'preservation' | 'final';
      readonly capturedAt: string;
      readonly capturedRevision: number;
      readonly sourceDeploymentId: string;
      readonly manifestDigest: string;
      readonly asFound: false;
      readonly omittedVolumes: readonly string[];
      readonly omittedProjections: readonly string[];
      readonly lostWorkerFiles: readonly {
        readonly turnId: string;
        readonly path: string;
        readonly state: 'missing' | 'damaged';
      }[];
      readonly inventory: WorkspaceInventorySnapshot;
    }
  | {
      readonly status: 'gone';
      readonly backupId: string;
      readonly expectedManifestDigest: string | null;
      readonly reason: string;
    }
  | {
      readonly status: 'damaged';
      readonly backupId: string;
      readonly expectedManifestDigest: string | null;
      readonly asFound: boolean;
      readonly reason: string;
    }
  | {
      readonly status: 'digest_mismatch';
      readonly backupId: string;
      readonly expectedManifestDigest: string | null;
      readonly actualManifestDigest: string | null;
      readonly reason: string;
    }
  | {
      readonly status: 'unknown';
      readonly backupId: string | null;
      readonly expectedManifestDigest: string | null;
      readonly reason: string;
    };

/** Fact 4 public historical inventories for both verified source and kept predecessor of an exact attempt. */
export interface WorkspaceRestoreAttemptInventories extends WorkspaceSavedSecrets {
  readonly workspaceId: string;
  readonly attempt: {
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string | null;
    readonly requestedBy: string | null;
  };
  readonly source: WorkspaceHistoricalSideInventory;
  readonly predecessor: WorkspaceHistoricalSideInventory;
  readonly effectiveAccess: {
    readonly resultingActiveMemberIds: readonly string[];
    readonly gainedMemberIds: readonly string[] | null;
    readonly lostMemberIds: readonly string[] | null;
  } | null;
  readonly vaultChanges: ReturnType<typeof vaultChanges>;
}

/** Fact 5: separately sampled current Workspace availability and holds. */
export interface WorkspaceCurrentHoldsEvidence {
  /** Sampling timestamp for display only; never included in any choice hash. */
  readonly sampledAt: string;
  readonly workspaceId: string;
  readonly workspaceExists: boolean;
  readonly lifecycleState: string | null;
  readonly status: string | null;
  readonly ownerUserId: string | null;
  readonly currentGeneration: number | null;
  readonly currentRegistryRevision: number | null;
  readonly supersededByLaterGeneration: boolean | null;
  readonly scopeAdmitted: boolean;
  readonly admissionFailureCheck: string | null;
  readonly runningWorkCount: number | 'unknown';
  readonly legalHoldRecordIds: readonly string[] | 'unknown';
  readonly pendingVaultConfirmations: readonly {
    readonly restoreId: string;
    readonly backupStartedAt: string;
  }[];
  readonly activeRestoringRequestId: string | null;
  readonly leftoverRestoreSlots: readonly {
    readonly w7Revision: number;
    readonly hasCandidate: boolean | null;
    readonly hasPredecessor: boolean | null;
  }[];
  readonly unreadableState: readonly string[];
}

function vaultChanges(backup: WorkspaceInventorySnapshot, live: WorkspaceInventorySnapshot) {
  if (
    !backup.readable ||
    !live.readable ||
    backup.unreadableFamilies.includes('Vault history') ||
    live.unreadableFamilies.includes('Vault history')
  )
    return null;
  const {
    addedAfterCaptureReferenceIds,
    rotatedAfterCaptureReferenceIds,
    withdrawnAfterCaptureReferenceIds,
  } = compareVaultReferenceMetadataSnapshots({
    backup: backup.vaultMetadata.references,
    live: live.vaultMetadata.references,
  });
  return {
    addedAfterCaptureReferenceIds,
    rotatedAfterCaptureReferenceIds,
    withdrawnAfterCaptureReferenceIds,
  };
}

// The W1 writer requires confirmation exactly on the unreadable database or Vault branch.
// Neither absent rows nor an unbound reference prove that branch.
function publishedSecrets(
  w1: { vault?: WorkspaceRestoreVault | undefined } | null,
  damaged: boolean
): WorkspaceSavedSecrets['savedSecrets'] {
  if (!w1?.vault) return 'unknown';
  if (w1.vault.confirmation) return damaged ? 'copy' : 'unknown';
  return 'current';
}

function unprovedCounts(
  savedSecrets: WorkspaceSavedSecrets['savedSecrets']
): WorkspaceSavedSecrets {
  return {
    savedSecrets,
    hasCopiedSecretContent: null,
    usableCopyOnlySecretCount: null,
    missingCopySecretContentCount: null,
    regainedSecretContentCount: null,
    withdrawnByCopySecretCount: null,
    replacedByCopySecretCount: null,
    missingCurrentSecretContentCount: null,
  };
}

type VerifiedSide = Extract<WorkspaceHistoricalSideInventory, { status: 'verified' }>;
const unknownChannelState = {
  sourceRefused: 'unknown' as const,
  liveRefused: 'unknown' as const,
  effectiveRefused: true,
  addedRefusal: false,
} as const;

function comparisonFacts(
  backup: VerifiedSide,
  live: WorkspaceInventorySnapshot,
  liveDamage: WorkspaceRestoreCoverageFacts['liveDamage'],
  channelFact: Awaited<ReturnType<WorkspaceRestoreChannelRefusalProvider>>,
  hasChannelEvidence: boolean,
  grants: InspectedRestoreCopy['grants'],
  authorityNarrowing?: NonNullable<WorkspaceRestoreResetFacts['authorityNarrowing']>
) {
  const vaultHistoryUnreadable =
    !backup.inventory.readable ||
    backup.inventory.unreadableFamilies.includes('Vault history') ||
    !live.readable ||
    live.unreadableFamilies.includes('Vault history') ||
    liveDamage.failedChecks.includes('Vault history');

  const resets: WorkspaceRestoreResetFacts = {
    stage: 'planned',
    schedules: {
      status: backup.inventory.readable ? 'planned' : 'unknown',
      activeScheduleIdsToPause: backup.inventory.schedules
        .filter((s) => s.status === 'active')
        .map((s) => s.scheduleId),
    },
    inFlightWork: {
      status: backup.inventory.inFlightWork.unfinishedCount !== null ? 'planned' : 'unknown',
      interruptedTurnIds: backup.inventory.inFlightWork.unfinishedTurnIds,
      unknownEffectTurnIds: backup.inventory.inFlightWork.unknownEffectTurnIds,
      unknownEffectsNote:
        'Restore interrupts captured in-flight work without replay; external calls sent before capture or after capture cannot be proved unsent from local backup bytes alone.',
    },
    toolsAndConnectors: {
      status:
        backup.inventory.settings.catalogRevision !== null &&
        !backup.inventory.unreadableFamilies.includes('catalog')
          ? 'planned'
          : 'unknown',
      targetsToDisable: backup.inventory.settings.enabledSupplyTargets,
    },
    vaultGrants: {
      status: !vaultHistoryUnreadable && grants ? 'planned' : 'unknown',
      activeGrantCountToEnd: vaultHistoryUnreadable
        ? null
        : (grants?.activeGrantCountToEnd ?? null),
      requiresOwnerReview: vaultHistoryUnreadable,
      unknownSince: vaultHistoryUnreadable ? backup.capturedAt : null,
    },
    channelRefusal: {
      status: hasChannelEvidence ? 'planned' : 'unknown',
      ...channelFact,
      reconnectRequiresPerson: true,
    },
    ...(authorityNarrowing && authorityNarrowing.status !== 'not_needed'
      ? { authorityNarrowing }
      : {}),
  };

  const unknowns: string[] = [];
  if (backup.omittedVolumes.length > 0) {
    unknowns.push(
      `Worker retained volumes are outside the backup and may hold older or newer files: ${backup.omittedVolumes.join(', ')}.`
    );
  }
  if (backup.lostWorkerFiles.length > 0) {
    unknowns.push(
      `${backup.lostWorkerFiles.length} kept Worker file(s) were already missing or damaged at capture and will not return.`
    );
  }
  if (!live.readable) {
    unknowns.push(
      'The live Workspace database cannot be read, so later changes, access differences, masks, and Vault withdrawals after capture are unknown.'
    );
  } else if (live.unreadableFamilies.length > 0) {
    unknowns.push(
      `Some live Workspace records could not be read (${live.unreadableFamilies.join(', ')}), so differences in those records are unknown.`
    );
  }
  if (!hasChannelEvidence) {
    unknowns.push(
      'This preview could not check Channel refusals. Channels can remain allowed if both the backup and the current Workspace allow them. A refusal, an unfinished request to refuse Channels, or missing or unreadable current settings or history makes the restored Workspace refuse Channels.'
    );
  }

  const coverage: WorkspaceRestoreCoverageFacts = {
    omittedVolumes: backup.omittedVolumes,
    omittedProjections: backup.omittedProjections,
    lostWorkerFiles: backup.lostWorkerFiles,
    externalDependencies: [
      {
        kind: 'vault',
        reference: 'workspace-vault',
        availability: 'encrypted-without-key',
      },
      {
        kind: 'channels',
        reference: 'channel-connections',
        availability: 'excluded',
      },
      ...backup.omittedVolumes.map((volumeRef) => ({
        kind: 'worker-volume' as const,
        reference: volumeRef,
        availability: 'omitted' as const,
      })),
    ],
    backupUnreadableFamilies: backup.inventory.unreadableFamilies,
    liveUnreadableFamilies: live.unreadableFamilies,
    liveDamage,
    unknowns,
  };

  return { coverage, resets };
}

export function buildWorkspaceRestoreCanonicalChoice(input: {
  readonly workspaceId: string;
  readonly backupId: string;
  readonly sourceManifestDigest: string;
  readonly backupCapturedAt: string;
  readonly targetGeneration: number;
  readonly targetRegistryRevision: number;
  readonly predecessorStatus: 'sound' | 'damaged';
  readonly backupInventory: WorkspaceInventorySnapshot;
  readonly liveInventory: WorkspaceInventorySnapshot;
  readonly accessChangesDigest: string;
  readonly coverage: WorkspaceRestoreCoverageFacts;
  readonly liveWorkerLossDigest?: string | undefined;
  readonly resets: WorkspaceRestoreResetFacts;
  readonly serverPolicyHeadRevisionId?: string | null | undefined;
  readonly serverPolicyNarrowingDigest?: string | null | undefined;
}): WorkspaceRestoreCanonicalChoice {
  const lossesDigest = `sha256:${sha256CanonicalJson({
    backupConversations: input.backupInventory.conversations,
    liveConversations: input.liveInventory.conversations,
    backupMaterials: input.backupInventory.materials,
    liveMaterials: input.liveInventory.materials,
    backupFiles: input.backupInventory.files,
    liveFiles: input.liveInventory.files,
    backupExternalLinks: input.backupInventory.externalLinks,
    liveExternalLinks: input.liveInventory.externalLinks,
    backupKnowledge: input.backupInventory.knowledge,
    liveKnowledge: input.liveInventory.knowledge,
    backupAppData: input.backupInventory.appData,
    liveAppData: input.liveInventory.appData,
    backupSettings: input.backupInventory.settings,
    liveSettings: input.liveInventory.settings,
    backupMembership: input.backupInventory.membership,
    liveMembership: input.liveInventory.membership,
    backupSchedules: input.backupInventory.schedules,
    liveSchedules: input.liveInventory.schedules,
    backupVaultMetadata: input.backupInventory.vaultMetadata,
    liveVaultMetadata: input.liveInventory.vaultMetadata,
  })}`;
  const { accessChangesDigest } = input;
  const unknownsDigest = `sha256:${sha256CanonicalJson({
    backupReadable: input.backupInventory.readable,
    liveReadable: input.liveInventory.readable,
    omittedVolumes: input.coverage.omittedVolumes,
    omittedProjections: input.coverage.omittedProjections,
    externalDependencies: input.coverage.externalDependencies,
    lostWorkerFiles: input.coverage.lostWorkerFiles,
    backupUnreadableFamilies: input.coverage.backupUnreadableFamilies,
    liveUnreadableFamilies: input.coverage.liveUnreadableFamilies,
    liveDamage: input.coverage.liveDamage,
    ...(input.liveWorkerLossDigest ? { liveWorkerLossDigest: input.liveWorkerLossDigest } : {}),
    unknowns: input.coverage.unknowns,
  })}`;
  const resetsDigest = `sha256:${sha256CanonicalJson({
    resets: input.resets,
    liveWork: input.liveInventory.inFlightWork,
    ...(input.serverPolicyHeadRevisionId
      ? { serverPolicyHeadRevisionId: input.serverPolicyHeadRevisionId }
      : {}),
    ...(input.serverPolicyNarrowingDigest
      ? { serverPolicyNarrowingDigest: input.serverPolicyNarrowingDigest }
      : {}),
  })}`;

  return {
    scope: 'workspace',
    workspaceId: input.workspaceId,
    backupId: input.backupId,
    sourceManifestDigest: input.sourceManifestDigest,
    backupCapturedAt: input.backupCapturedAt,
    targetGeneration: input.targetGeneration,
    targetRegistryRevision: input.targetRegistryRevision,
    predecessorStatus: input.predecessorStatus,
    lossesDigest,
    accessChangesDigest,
    unknownsDigest,
    resetsDigest,
  };
}

/** Lists candidate backups of one Workspace without modifying anything. */
export async function listWorkspaceRestoreCandidates(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceRestoreCandidateList> {
  requireAdministratorCaller(input.caller);
  try {
    await recheckRestore(dataRoot, input);
    const listed = await fileWorkerListWorkspaceBackups(
      { dataRoot, workspaceId: input.workspaceId },
      input.signal
    );
    await recheckRestore(dataRoot, input);
    const candidates: WorkspaceRestoreCandidate[] = [];
    const nonRestorableBackupIds: string[] = [];
    for (const stored of listed.backups) {
      if (stored.asFound || (stored.purpose !== 'backup' && stored.purpose !== 'preservation')) {
        nonRestorableBackupIds.push(stored.backupId);
        continue;
      }
      const kind: WorkspaceRestoreCandidate['kind'] =
        stored.purpose === 'preservation'
          ? 'preservation'
          : stored.request?.command === 'workspace.backup-daily'
            ? 'daily'
            : 'manual';
      candidates.push({
        backupId: stored.backupId,
        kind,
        purpose: stored.purpose,
        capturedAt: stored.createdAt,
        capturedRevision: stored.capturedRevision,
        manifestDigest: stored.manifestDigest,
        lostWorkerFiles: stored.lostWorkerFiles,
      });
    }
    return {
      workspaceId: input.workspaceId,
      candidates,
      nonRestorableBackupIds,
      unreadableBackupIds: listed.unreadable,
    };
  } catch (error) {
    mapBackupWorkerError(error);
  }
}

/**
 * Facts 1–3: read-only pre-choice comparison of a candidate backup against the live Workspace.
 * Changes nothing on disk or in Core and holds no write gate across human review.
 */
export async function inspectWorkspaceRestoreComparison(
  dataRoot: string,
  input: Omit<
    Parameters<typeof compareClosedWorkspace>[1],
    'overrideTargetGeneration' | 'overrideTargetRegistryRevision'
  >
): Promise<WorkspaceRestoreComparisonEvidence> {
  requireAdministratorCaller(input.caller);
  return withWorkspacePublisherGate(
    dataRoot,
    input.workspaceId,
    async () => (await compareClosedWorkspace(dataRoot, input)).comparison
  );
}

async function compareClosedWorkspace(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly acceptDamagedState?: string | undefined;
    readonly channelRefusalProvider?: WorkspaceRestoreChannelRefusalProvider | undefined;
    readonly damageInspector?:
      | ((input: {
          readonly dataRoot: string;
          readonly workspaceId: string;
          readonly sourceGeneration: number;
        }) => Promise<{
          readonly damageDigest: string;
          readonly failedChecks: readonly string[];
        } | null>)
      | undefined;
    /** Used strictly under exclusion during stopped-restore fresh choice reconstruction. */
    readonly overrideTargetGeneration?: number | undefined;
    readonly overrideTargetRegistryRevision?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly comparison: WorkspaceRestoreComparisonEvidence;
  readonly liveWorkerLossDigest: string | null;
  readonly serverPolicyHeadRevisionId: string | null;
  readonly serverPolicyNarrowingDigest: string | null;
}> {
  requireAdministratorCaller(input.caller);
  try {
    const client = getCoreStorageClient(dataRoot);
    const readControl = () =>
      client.read(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.restoreInventoryRead,
        { ...restorePrincipal(input), query: { workspaceId: input.workspaceId } },
        { signal: input.signal }
      );
    const read = await readControl();
    if (!read.record) {
      throw new OperationError('not_found', 'Workspace was not found.', 404);
    }
    const { record } = read;
    const side = { dataRoot, workspaceId: input.workspaceId, caller: input.caller };
    const closed =
      record.lifecycleState === 'archived' ||
      (record.lifecycleState === 'restoring' && input.overrideTargetGeneration !== undefined);
    const effectiveGeneration = closed
      ? (input.overrideTargetGeneration ?? record.activeDbGeneration)
      : null;
    const { inventory: live, liveAuthority } = await fileWorkerReadClosedWorkspaceInventory(
      { ...side, generation: effectiveGeneration },
      input.signal
    );
    const { authority: server, headRevisionId: serverPolicyHeadRevisionId } =
      await readRestoreServerAuthorityWithHead(
        dataRoot,
        input.caller,
        record.ownerUserId,
        read.serverUsers,
        input.signal
      );
    let liveWorkerLoss: FileWorkerWorkspaceLoss | undefined;
    let liveDamage: WorkspaceRestoreCoverageFacts['liveDamage'] = {
      status: 'clean',
      damaged: false,
      damageDigest: null,
      failedChecks: [],
      inspectionFailureReason: null,
    };
    // Always run the Workspace integrity probe whenever a live generation exists (`A-FLT-64`):
    // a readable SQLite database and readable family tables do NOT prove Workspace files have
    // intact bytes. Inspection failure still fails closed and blocks replacement.
    if (effectiveGeneration !== null) {
      try {
        const target = {
          dataRoot,
          workspaceId: input.workspaceId,
          sourceGeneration: effectiveGeneration,
        };
        const damage = input.damageInspector
          ? await input.damageInspector(target)
          : await fileWorkerFindWorkspaceDamage(
              { ...target, includeWorkerLoss: true },
              input.signal
            );
        if (damage && 'observationDigest' in damage) {
          liveWorkerLoss = damage;
        } else if (damage) {
          liveDamage = {
            status: 'damaged',
            damaged: true,
            damageDigest: damage.damageDigest,
            failedChecks: damage.failedChecks,
            inspectionFailureReason: null,
          };
        }
      } catch {
        // An inspection failure proves neither clean state nor damage; fail closed and block mutation.
        liveDamage = {
          status: 'inspection_failed',
          damaged: false,
          damageDigest: null,
          failedChecks: [],
          inspectionFailureReason:
            'Live Workspace damage inspection failed; replacement is blocked until storage is readable.',
        };
      }
    }

    const inspected = await fileWorkerReadRestoreCopy(
      {
        ...side,
        backupId: input.backupId,
        vaultCurrent:
          liveDamage.status === 'inspection_failed' || effectiveGeneration === null
            ? undefined
            : liveDamage.failedChecks.includes(DATABASE_CHECK) ||
                liveDamage.failedChecks.includes('Vault history')
              ? null
              : live.readable
                ? { kind: 'closed', generation: effectiveGeneration }
                : undefined,
        preview: {
          server,
          live: {
            ...liveAuthority,
            members:
              liveDamage.failedChecks.includes(DATABASE_CHECK) ||
              liveDamage.failedChecks.includes('members and invitations')
                ? null
                : liveAuthority.members,
          },
          liveMaskPageIds:
            live.readable && !live.unreadableFamilies.includes('Knowledge masks')
              ? live.knowledge.activeMasks.map((m) => m.pageId).sort(compareCodeUnits)
              : null,
        },
      },
      input.signal
    );
    if (inspected.status === 'gone')
      throw new OperationError('not_found', 'Workspace backup was not found.', 404);
    if (inspected.status === 'damaged' && inspected.asFound) {
      throw new OperationError(
        'conflict',
        'A sealed damaged original is not a restorable backup.',
        409
      );
    }
    if (inspected.status !== 'verified')
      throw new OperationError('recovery_required', 'Workspace backup could not be verified.', 409);
    const { projection, grants, secrets = unprovedCounts('unknown'), ...backup } = inspected;
    if (!projection)
      throw new OperationError(
        'recovery_required',
        'Workspace authority could not be verified.',
        409
      );
    const { access } = projection;
    const effectiveRevision = input.overrideTargetRegistryRevision ?? record.registryRevision;

    const channelFact = input.channelRefusalProvider
      ? await input.channelRefusalProvider({
          dataRoot,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
        })
      : unknownChannelState;

    const gatewayHistoryFamilyName = gatewayCopy[0]!.name;
    const narrowingBlockers: WorkspaceRestoreBlocker[] = [];
    if (!serverPolicyHeadRevisionId) {
      narrowingBlockers.push({
        code: 'access_reference_invalid',
        message: 'Current Server Policy revision head could not be verified before restore.',
      });
    }
    let serverPolicyNarrowingDigest: string | null = null;
    let authorityNarrowing: NonNullable<WorkspaceRestoreResetFacts['authorityNarrowing']>;
    if (effectiveGeneration === null || liveDamage.status === 'inspection_failed') {
      authorityNarrowing = {
        status: 'unknown',
        lostPolicyHistory: false,
        lostGatewayHistory: false,
        closedWorkAllowGrantIds: [],
        removedServerPolicyStatements: [],
        blockedServerPolicyStatements: [],
      };
    } else {
      const lostPolicyHistory =
        !live.readable ||
        live.unreadableFamilies.includes(decisions.name) ||
        liveDamage.failedChecks.includes(DATABASE_CHECK) ||
        liveDamage.failedChecks.includes(decisions.name);
      const lostGatewayHistory =
        !live.readable ||
        live.unreadableFamilies.includes(gatewayHistoryFamilyName) ||
        liveDamage.failedChecks.includes(DATABASE_CHECK) ||
        liveDamage.failedChecks.includes(gatewayHistoryFamilyName);
      if (!lostPolicyHistory && !lostGatewayHistory) {
        serverPolicyNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
          { finite: [], writes: [] },
          { removed: [], blocked: [] }
        );
        authorityNarrowing = {
          status: 'not_needed',
          lostPolicyHistory: false,
          lostGatewayHistory: false,
          closedWorkAllowGrantIds: [],
          removedServerPolicyStatements: [],
          blockedServerPolicyStatements: [],
        };
      } else if (!server.currentServerPolicy || 'unreadable' in server.currentServerPolicy) {
        narrowingBlockers.push({
          code: 'access_reference_invalid',
          message:
            'Current Server Policy is unreadable; continuity narrowing cannot be planned before restore.',
        });
        authorityNarrowing = {
          status: 'unknown',
          lostPolicyHistory,
          lostGatewayHistory,
          closedWorkAllowGrantIds: [],
          removedServerPolicyStatements: [],
          blockedServerPolicyStatements: [],
        };
      } else {
        const loss: PolicyRestoreLoss = {
          finite: lostPolicyHistory ? [{ kind: 'workspace', workspaceId: input.workspaceId }] : [],
          writes: lostGatewayHistory ? [{ workspaceId: input.workspaceId }] : [],
        };
        const plan = planPolicyRestoreNarrowing(
          server.currentServerPolicy,
          loss,
          input.workspaceId
        );
        serverPolicyNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(loss, plan);
        const closedWorkAllowGrantIds = lostPolicyHistory
          ? backup.inventory.capturedLiveWorkAllowGrantIds
          : [];
        if (lostPolicyHistory && closedWorkAllowGrantIds === null) {
          narrowingBlockers.push({
            code: 'backup_unreadable',
            message:
              'Backup permission and audit history could not be read to determine captured work-scoped permissions to close.',
          });
        }
        if (plan.blocked.length > 0) {
          narrowingBlockers.push({
            code: 'access_reference_invalid',
            message: `Server Policy rules affecting this Workspace also cover another Workspace or the Server and cannot be narrowed by a single-Workspace restore (${plan.blocked.map((s) => s.id).join(', ')}). A Server administrator must change those rules first or run a whole-deployment restore.`,
            details: {
              reason: 'policy_narrowing_blocked',
              blockedStatementIds: plan.blocked.map((s) => s.id),
            },
          });
          authorityNarrowing = {
            status: 'blocked',
            lostPolicyHistory,
            lostGatewayHistory,
            closedWorkAllowGrantIds: closedWorkAllowGrantIds ?? [],
            removedServerPolicyStatements: plan.removed,
            blockedServerPolicyStatements: plan.blocked,
          };
        } else {
          authorityNarrowing = {
            status: 'planned',
            lostPolicyHistory,
            lostGatewayHistory,
            closedWorkAllowGrantIds: closedWorkAllowGrantIds ?? [],
            removedServerPolicyStatements: plan.removed,
            blockedServerPolicyStatements: [],
          };
        }
      }
    }

    const { coverage, resets } = comparisonFacts(
      backup,
      live,
      liveDamage,
      channelFact,
      !!input.channelRefusalProvider,
      grants,
      authorityNarrowing
    );

    const blockers: WorkspaceRestoreBlocker[] = [...access.blockingIssues, ...narrowingBlockers];
    if (backup.asFound || (backup.purpose !== 'backup' && backup.purpose !== 'preservation')) {
      blockers.push({
        code: 'backup_not_restorable',
        message: 'This bundle cannot be restored as a Workspace backup.',
      });
    }
    if (!backup.inventory.readable) {
      blockers.push({
        code: 'backup_unreadable',
        message: backup.inventory.unreadableReason ?? 'Backup contents could not be read.',
      });
    }
    if (record.lifecycleState === 'restoring') {
      blockers.push({
        code: 'restore_in_progress',
        message: 'A restore of this Workspace is already in progress or stopped.',
        details: { activeRestoringRequestId: read.activeRestoringRequestId },
      });
    } else if (record.lifecycleState !== 'archived') {
      blockers.push({
        code: 'workspace_not_archived',
        message: `Workspace must be archived before restore (current state: ${record.lifecycleState}).`,
      });
    }
    if (record.deleteAfter) {
      blockers.push({
        code: 'workspace_delete_pending',
        message: 'Workspace is marked for deletion and cannot be restored.',
      });
    }
    if (live.legalHoldRecordIds && live.legalHoldRecordIds.length > 0) {
      blockers.push({
        code: 'legal_hold_active',
        message: 'Active legal holds block restoring this Workspace.',
        details: { holdRecordIds: live.legalHoldRecordIds },
      });
    }
    if (live.readable && live.inFlightWork.unfinishedCount !== 0) {
      blockers.push({
        code: 'running_work_active',
        message:
          live.inFlightWork.unfinishedCount === null
            ? 'Core cannot verify that all work has stopped.'
            : 'Unfinished work blocks restoring this Workspace.',
        details: { unfinishedTurnIds: live.inFlightWork.unfinishedTurnIds },
      });
    }
    if (liveDamage.status === 'inspection_failed') {
      blockers.push({
        code: 'live_damage_inspection_failed',
        message:
          liveDamage.inspectionFailureReason ??
          'Live Workspace damage inspection failed; replacement is blocked until storage is readable.',
      });
    } else if (liveDamage.damaged && input.acceptDamagedState !== liveDamage.damageDigest) {
      blockers.push({
        code: 'live_damage_unaccepted',
        message:
          'The live Workspace is damaged and requires explicit acceptance of damageDigest before replacing it.',
        details: {
          damageDigest: liveDamage.damageDigest,
          failedChecks: liveDamage.failedChecks,
        },
      });
    }

    if (secrets.savedSecrets === 'unknown')
      blockers.push({
        code: 'saved_secrets_unknown',
        message: 'The saved secrets could not be verified.',
      });
    const canonicalChoice =
      !blockers.some((blocker) => blocker.code === 'running_work_active') &&
      effectiveGeneration !== null &&
      backup.inventory.readable &&
      liveDamage.status !== 'inspection_failed'
        ? buildWorkspaceRestoreCanonicalChoice({
            workspaceId: input.workspaceId,
            backupId: backup.backupId,
            sourceManifestDigest: backup.manifestDigest,
            backupCapturedAt: backup.capturedAt,
            targetGeneration: effectiveGeneration,
            targetRegistryRevision: effectiveRevision,
            predecessorStatus: liveDamage.damaged ? 'damaged' : 'sound',
            backupInventory: backup.inventory,
            liveInventory: live,
            accessChangesDigest: workspaceRestoreAccessDigest(
              projection.digest,
              secrets,
              grants ?? null
            ),
            coverage,
            liveWorkerLossDigest: liveWorkerLoss?.observationDigest,
            resets,
            serverPolicyHeadRevisionId,
            serverPolicyNarrowingDigest,
          })
        : null;

    // The short control read also rechecks the caller after every file and projection await.
    await input.recheck();
    if (!isDeepStrictEqual(read, await readControl())) {
      throw new OperationError(
        'conflict',
        'Workspace identity or authority changed during inspection.',
        409,
        { details: { reason: 'restore_choice_changed' } }
      );
    }
    const comparison: WorkspaceRestoreComparisonEvidence = {
      workspaceId: input.workspaceId,
      backup,
      live: {
        lifecycleState: record.lifecycleState,
        status: record.status,
        ownerUserId: record.ownerUserId,
        generation: effectiveGeneration,
        registryRevision: effectiveRevision,
        inventory: live,
      },
      coverage,
      access,
      ...secrets,
      // Reference rows can be readable even when other Vault records require owner review.
      vaultChanges: vaultChanges(backup.inventory, live),
      resets,
      canonicalChoice,
      canRestore: blockers.length === 0 && canonicalChoice !== null,
      blockers,
    };
    return {
      comparison,
      liveWorkerLossDigest: liveWorkerLoss?.observationDigest ?? null,
      serverPolicyHeadRevisionId,
      serverPolicyNarrowingDigest,
    };
  } catch (error) {
    mapBackupWorkerError(error);
  }
}

/**
 * Fact 4: exact historical attempt outcome and predecessor proof.
 * Never uses a latest-match fallback and never reconstructs completion from stage presence alone.
 */
export async function inspectWorkspaceRestoreAttempt(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly selector: WorkspaceRestoreAttemptSelector;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceRestoreAttemptEvidence> {
  requireAdministratorCaller(input.caller);
  try {
    const { workspaceId, selector, signal } = input;
    const selection =
      selector.restoreOriginalKey !== undefined
        ? undefined
        : selector.requestId !== undefined
          ? ({ kind: 'admission', requestId: selector.requestId } as const)
          : selector.backupId !== undefined
            ? ({ kind: 'capture', backupId: selector.backupId } as const)
            : undefined;
    const readAttempt = () =>
      getCoreStorageClient(dataRoot).read(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.restoreOriginalLookup,
        {
          ...restorePrincipal(input),
          query: {
            workspaceId,
            historicalInventory: true,
            ...(selector.restoreOriginalKey !== undefined
              ? { restoreOriginalKey: selector.restoreOriginalKey }
              : {}),
            ...(selector.w7Revision !== undefined ? { w7Revision: selector.w7Revision } : {}),
            ...(selector.actorUserId !== undefined ? { actorUserId: selector.actorUserId } : {}),
            ...(selection !== undefined ? { selection } : {}),
          },
        },
        { signal }
      );
    const lookup = await readAttempt();
    if (!lookup.record) {
      throw new OperationError('not_found', 'Workspace was not found.', 404);
    }
    if (!lookup.w7) throw restoreAttemptNotFound(lookup.stoppedRequestId);
    const { w7, w1, w2 } = lookup;
    const sourceBackupId = w1?.sourceBackupId ?? w7.sourceBackupId;
    let verifiedSourceManifest: {
      readonly createdAt: string;
      readonly capturedRevision: number;
    } | null = null;
    const sourceDigest = w1?.sourceManifestDigest ?? w7.sourceManifestDigest;
    if (sourceBackupId && sourceDigest) {
      verifiedSourceManifest = await fileWorkerVerifyWorkspaceBackup(
        {
          dataRoot,
          workspaceId,
          backupId: sourceBackupId,
          expectedPurposes: ['backup', 'preservation'],
        },
        signal
      )
        .then((verified) =>
          verified.manifestDigest === sourceDigest
            ? {
                createdAt: verified.manifest.createdAt,
                capturedRevision: verified.manifest.capturedRevision,
              }
            : null
        )
        .catch(() => null);
    }

    signal?.throwIfAborted();
    const slots =
      w1 || w2 ? [] : await fileWorkerListWorkspaceRestoreSlots({ dataRoot, workspaceId }, signal);
    await input.recheck();
    if (!isDeepStrictEqual(lookup, await readAttempt()))
      throw new OperationError('conflict', 'The restore changed during inspection.', 409);
    const attempt = {
      restoreOriginalKey: w7.originalKey,
      w7Revision: w7.toRevision,
      requestId: w7.requestId,
      requestedBy: w7.requestedBy,
      finishedBy: w1?.finishedBy ?? null,
    };
    const source = {
      backupId: sourceBackupId,
      manifestDigest: w1?.sourceManifestDigest ?? w7.sourceManifestDigest,
      capturedAt: verifiedSourceManifest?.createdAt ?? null,
      capturedRevision: verifiedSourceManifest?.capturedRevision ?? null,
      currentlyAvailable: verifiedSourceManifest !== null,
    };
    const predecessorKind: 'backup' | 'as_found' | 'unknown' = w7.request?.acceptDamagedState
      ? 'as_found'
      : w7.preservationBackupId
        ? 'backup'
        : 'unknown';
    const predecessor = {
      fromGeneration: w7.fromGeneration,
      preservationBackupId: w1?.preservationBackupId ?? w7.preservationBackupId,
      preservationManifestDigest:
        w1?.preservationManifestDigest ?? lookup.unconfirmedPreservationDigest,
      kind: predecessorKind,
    };

    if (w1) {
      return {
        workspaceId,
        attempt,
        state: 'completed',
        savedSecrets: w2 ? 'unknown' : publishedSecrets(w1, !!w7.request?.acceptDamagedState),
        source,
        predecessor,
        outcome: {
          kind: 'completed',
          toGeneration: w1.toGeneration,
          toRevision: w1.toRevision,
          placedInventoryDigest: w1.placedInventoryDigest,
          interruptedTurnIds: w1.interruptedTurnIds,
          vault: w1.vault ?? null,
          knowledgeSchemaChange: w1.knowledgeSchemaChange ?? null,
        },
      };
    }

    if (w2) {
      return {
        workspaceId,
        attempt,
        state: 'abandoned',
        savedSecrets: 'unknown',
        source,
        predecessor,
        outcome: {
          kind: 'abandoned',
          restoredToGeneration: w2.fromGeneration,
          toRevision: w2.toRevision,
        },
      };
    }

    const slot = slots?.find(
      (entry) => entry.workspaceId === workspaceId && entry.w7Revision === w7.toRevision
    );
    const isCurrentStopped =
      lookup.record.lifecycleState === 'restoring' &&
      lookup.record.registryRevision === w7.toRevision;
    let needsNewReview: {
      readonly required: boolean;
      readonly reason: 'legacy_choice_less' | 'evidence_unreadable' | null;
    };
    if (lookup.unconfirmedPreservationDigest || !w7.request || !w7.sourceBackupId) {
      needsNewReview = { required: true, reason: 'evidence_unreadable' };
    } else {
      const legacyBaseCommand = {
        workspaceId,
        backupId: w7.sourceBackupId,
        acknowledgeLostSafety: true as const,
        ...(w7.request.acceptDamagedState
          ? { acceptDamagedState: w7.request.acceptDamagedState }
          : {}),
      };
      needsNewReview =
        w7.request.inputHash === sha256CanonicalJson(legacyBaseCommand)
          ? { required: true, reason: 'legacy_choice_less' }
          : { required: false, reason: null };
    }
    return {
      workspaceId,
      attempt,
      state: isCurrentStopped ? 'stopped' : 'uncertain',
      savedSecrets: 'unknown',
      source,
      predecessor,
      outcome: {
        kind: isCurrentStopped ? 'stopped' : 'uncertain',
        reason: isCurrentStopped
          ? 'Restore stopped after W7 and before W1 or W2 committed; inspect, finish, or abandon explicitly.'
          : 'The recorded result disagrees with the request receipt. Recovery is required.',
        hasCandidateStage: slots === null ? null : slot ? slot.hasCandidate : false,
        hasPredecessorStage: slots === null ? null : slot ? slot.hasPredecessor : false,
        needsNewReview,
      },
    };
  } catch (error) {
    input.signal?.throwIfAborted();
    mapBackupWorkerError(error);
  }
}

/**
 * Prove only the direct membership change between two sound sides. The one common active
 * member is the only possible unchanged owner in this case. Never consult today's Server
 * Users or Policy. Any other authority outcome, missing field or old command stays unknown.
 */
function provedDirectAccess(
  workspaceId: string,
  source: VerifiedSide,
  predecessor: VerifiedSide,
  secrets: WorkspaceSavedSecrets,
  grants: InspectedRestoreCopy['grants'],
  admission: {
    fromGeneration: number;
    fromRevision: number;
    inputHash: string;
    serverPolicyHeadRevisionId?: string | null | undefined;
    serverPolicyNarrowingDigest?: string | null | undefined;
  }
): WorkspaceRestoreAttemptInventories['effectiveAccess'] {
  const backup = source.inventory;
  const live = predecessor.inventory;
  if (
    !backup.readable ||
    !live.readable ||
    [backup, live].some((side) => side.unreadableFamilies.includes('members and invitations'))
  )
    return null;
  const active = (side: WorkspaceInventorySnapshot) =>
    new Set(
      side.membership.members.filter((row) => row.status === 'active').map((row) => row.userId)
    );
  const before = active(live);
  const after = active(backup);
  const retainedUserIds = [...after].filter((id) => before.has(id));
  if (retainedUserIds.length !== 1 || after.size !== backup.membership.members.length) return null;
  const ownerUserId = retainedUserIds[0]!;
  const gainedUserIds = [...after].filter((id) => !before.has(id)).sort();
  const lostUserIds = [...before].filter((id) => !after.has(id)).sort();
  // Check this single proposition against the complete, actor-bound command. W1 also
  // checked the staged authority projection against this digest before publication.
  const direct: JoinedWorkspaceRestoreAccessProjection['authorityProjection'] = {
    scope: 'workspace',
    workspaceId,
    status: 'allowed',
    blockingIssues: [],
    ownerTransfer: { ownerUserId, presentAtCapture: true, activeAtCapture: true },
    resultingMembers: backup.membership.members.map((member) => ({
      userId: member.userId,
      membershipId: member.membershipId,
      capturedStatus: member.status,
      currentServerUserStatus: 'active',
      isRegistryOwner: member.userId === ownerUserId,
      effectiveAccess: true,
    })),
    accessDiff: { gainedUserIds, lostUserIds, retainedUserIds },
    revokedPendingInvitationIds: backup.membership.invitations
      .filter((inv) => inv.status === 'pending')
      .map((inv) => inv.invitationId)
      .sort(),
    managedAudiences: [],
  };
  const facts = comparisonFacts(
    source,
    live,
    {
      status: 'clean',
      damaged: false,
      damageDigest: null,
      failedChecks: [],
      inspectionFailureReason: null,
    },
    unknownChannelState,
    false,
    grants
  );
  const confirmedChoice = buildWorkspaceRestoreCanonicalChoice({
    workspaceId,
    backupId: source.backupId,
    sourceManifestDigest: source.manifestDigest,
    backupCapturedAt: source.capturedAt,
    targetGeneration: admission.fromGeneration,
    targetRegistryRevision: admission.fromRevision,
    predecessorStatus: 'sound',
    backupInventory: backup,
    liveInventory: live,
    accessChangesDigest: workspaceRestoreAccessDigest(
      `sha256:${sha256CanonicalJson(direct)}`,
      secrets,
      grants ?? null
    ),
    ...facts,
    serverPolicyHeadRevisionId: admission.serverPolicyHeadRevisionId,
    serverPolicyNarrowingDigest: admission.serverPolicyNarrowingDigest,
  });
  const command = workspaceRestoreCommand({
    workspaceId,
    backupId: source.backupId,
    acknowledgeLostSafety: true,
    confirmedChoice,
  });
  if (sha256CanonicalJson(command) !== admission.inputHash) return null;
  return {
    resultingActiveMemberIds: [...after].sort(),
    gainedMemberIds: gainedUserIds,
    lostMemberIds: lostUserIds,
  };
}

/**
 * Fact 4 public historical inventory read for one exact `(workspaceId, restoreOriginalKey, w7Revision)`
 * restore attempt. Independently verifies and extracts both the source backup and the kept
 * predecessor against their recorded identities and digests, separating `gone`, `damaged`,
 * `digest_mismatch`, and `unknown`, returning zero inventory on non-verified states, and never
 * falling back to live Workspace state or writing new facts.
 */
export async function inspectWorkspaceRestoreAttemptInventories(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceRestoreAttemptInventories> {
  requireAdministratorCaller(input.caller);
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      const { workspaceId, restoreOriginalKey, w7Revision, signal } = input;
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);
      const readAttempt = () =>
        client.read(
          core,
          workspaceStorageOperations.ops.restoreOriginalLookup,
          {
            ...restorePrincipal(input),
            query: { workspaceId, restoreOriginalKey, w7Revision, historicalInventory: true },
          },
          { signal }
        );
      const lookup = await readAttempt();
      if (!lookup.record) {
        throw new OperationError('not_found', 'Workspace was not found.', 404);
      }
      if (!lookup.w7) {
        throw new OperationError(
          'not_found',
          'No matching Workspace restore attempt was recorded for this exact attempt key and revision.',
          404
        );
      }
      const { w7, w1 } = lookup;

      const predecessorBackupId = w1?.preservationBackupId ?? w7.preservationBackupId;
      const predecessorRecordedDigest =
        w1?.preservationManifestDigest ?? lookup.unconfirmedPreservationDigest;
      let predecessor: WorkspaceHistoricalSideInventory;
      if (!predecessorBackupId || !predecessorRecordedDigest) {
        predecessor = {
          status: 'unknown',
          backupId: predecessorBackupId,
          expectedManifestDigest: predecessorRecordedDigest,
          reason: 'The attempt does not record both the identity and digest of the kept original.',
        };
      } else {
        predecessor = await fileWorkerReadRestoreCopy(
          {
            dataRoot,
            workspaceId,
            caller: input.caller,
            backupId: predecessorBackupId,
            expectedManifestDigest: predecessorRecordedDigest,
            predecessorGeneration: w7.fromGeneration,
          },
          signal
        );
      }
      const savedSecrets = lookup.w2
        ? 'unknown'
        : publishedSecrets(w1, !!w7.request?.acceptDamagedState);
      let secrets = unprovedCounts(savedSecrets);
      let grants: InspectedRestoreCopy['grants'];
      const sourceBackupId = w1?.sourceBackupId ?? w7.sourceBackupId;
      const sourceExpectedDigest = w1?.sourceManifestDigest ?? w7.sourceManifestDigest;
      let source: WorkspaceHistoricalSideInventory;
      if (!sourceBackupId || !sourceExpectedDigest) {
        source = {
          status: 'unknown',
          backupId: sourceBackupId,
          expectedManifestDigest: sourceExpectedDigest,
          reason: 'Recorded attempt does not name both a source backup identity and digest.',
        };
      } else {
        const result = await fileWorkerReadRestoreCopy(
          {
            dataRoot,
            workspaceId,
            caller: input.caller,
            backupId: sourceBackupId,
            expectedManifestDigest: sourceExpectedDigest,
            vaultCurrent:
              savedSecrets === 'copy'
                ? null
                : savedSecrets === 'current' && predecessor.status === 'verified'
                  ? {
                      kind: 'preservation',
                      backupId: predecessor.backupId,
                      manifestDigest: predecessor.manifestDigest,
                      generation: w7.fromGeneration,
                    }
                  : undefined,
          },
          signal
        );
        const { secrets: observed, grants: observedGrants, ...side } = result;
        grants = observedGrants;
        source = side;
        if (observed && observed.savedSecrets === savedSecrets) secrets = observed;
      }

      await input.recheck();
      const current = await readAttempt();
      if (
        !isDeepStrictEqual(current.w7, w7) ||
        !isDeepStrictEqual(current.w1, w1) ||
        !isDeepStrictEqual(current.w2, lookup.w2) ||
        current.unconfirmedPreservationDigest !== lookup.unconfirmedPreservationDigest ||
        !isDeepStrictEqual(current.record, lookup.record)
      ) {
        throw new OperationError('conflict', 'Restore evidence changed during inspection.', 409, {
          details: { reason: 'restore_choice_changed' },
        });
      }
      return {
        workspaceId,
        attempt: {
          restoreOriginalKey: w7.originalKey,
          w7Revision: w7.toRevision,
          requestId: w7.requestId,
          requestedBy: w7.requestedBy,
        },
        source,
        predecessor,
        ...secrets,
        effectiveAccess:
          w1 &&
          w7.request &&
          !w7.request.acceptDamagedState &&
          w7.fromRevision !== null &&
          source.status === 'verified' &&
          predecessor.status === 'verified'
            ? provedDirectAccess(workspaceId, source, predecessor, secrets, grants, {
                fromGeneration: w7.fromGeneration,
                fromRevision: w7.fromRevision,
                inputHash: w7.request.inputHash,
                serverPolicyHeadRevisionId: w7.serverPolicyHeadRevisionId,
                serverPolicyNarrowingDigest: w7.serverPolicyNarrowingDigest,
              })
            : null,
        vaultChanges:
          source.status === 'verified' && predecessor.status === 'verified'
            ? vaultChanges(source.inventory, predecessor.inventory)
            : null,
      };
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}

/**
 * Fact 5: separately sampled current Workspace availability, generation, and holds.
 * A completed historical restore never implies the Workspace is currently open or on that generation.
 */
export async function inspectWorkspaceCurrentHolds(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly compareToGeneration?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceCurrentHoldsEvidence> {
  requireAdministratorCaller(input.caller);
  try {
    const sampledAt = new Date().toISOString();
    input.signal?.throwIfAborted();
    const slots = await fileWorkerListWorkspaceRestoreSlots(
      { dataRoot, workspaceId: input.workspaceId },
      input.signal
    );
    await input.recheck();
    const unreadableSlots =
      slots === null ||
      slots.some((slot) => slot.hasCandidate === null || slot.hasPredecessor === null);
    // Even a query-only open can create SQLite sidecars beside a held generation.
    const omitLive =
      unreadableSlots ||
      scopeAuthorityFailure(dataRoot, 'workspace', input.workspaceId)?.check === 'recovery';
    const holds = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreCurrentHoldsRead,
      {
        ...restorePrincipal(input),
        query: { dataRoot, workspaceId: input.workspaceId, omitLive },
      },
      { signal: input.signal }
    );
    const workspaceSlots = (slots ?? [])
      .filter((slot) => slot.workspaceId === input.workspaceId)
      .map(({ w7Revision, hasCandidate, hasPredecessor }) => ({
        w7Revision,
        hasCandidate,
        hasPredecessor,
      }));
    const admissionFailure = scopeAuthorityFailure(dataRoot, 'workspace', input.workspaceId);
    const { record } = holds;
    return {
      sampledAt,
      workspaceId: input.workspaceId,
      workspaceExists: record !== null,
      lifecycleState: record?.lifecycleState ?? null,
      status: record?.status ?? null,
      ownerUserId: record?.ownerUserId ?? null,
      currentGeneration: record?.activeDbGeneration ?? null,
      currentRegistryRevision: record?.registryRevision ?? null,
      supersededByLaterGeneration:
        input.compareToGeneration !== undefined && record?.activeDbGeneration !== null && record
          ? record.activeDbGeneration !== input.compareToGeneration
          : null,
      scopeAdmitted: isScopeAdmitted(dataRoot, 'workspace', input.workspaceId),
      admissionFailureCheck: admissionFailure?.check ?? null,
      runningWorkCount: holds.runningWorkCount ?? 'unknown',
      legalHoldRecordIds: holds.legalHoldRecordIds ?? 'unknown',
      pendingVaultConfirmations: holds.pendingVaultConfirmations,
      activeRestoringRequestId: holds.activeRestoringRequestId,
      leftoverRestoreSlots: workspaceSlots,
      unreadableState: unreadableSlots
        ? [...holds.unreadableState, 'Restore slot contents']
        : holds.unreadableState,
    };
  } catch (error) {
    input.signal?.throwIfAborted();
    mapBackupWorkerError(error);
  }
}

/** Only the already selected W7 is expected on finish. No other blocker is advisory. */
function assertRestoreUnblocked(fresh: WorkspaceRestoreComparisonEvidence, finishing: boolean) {
  const blocker = fresh.blockers.find(({ code }) => !(finishing && code === 'restore_in_progress'));
  if (blocker)
    throw new OperationError('conflict', blocker.message, 409, {
      details: {
        reason: blocker.code === 'live_damage_unaccepted' ? 'restore_choice_changed' : blocker.code,
        ...blocker.details,
      },
    });
}

/**
 * Executes a choice-bound Workspace restore: binds `confirmedChoice` into the existing request hash
 * (no new stored field), re-evaluates comparison + A-IDN-22 ownership under writer exclusion before
 * W7, and returns the exact attempt identity alongside the restore report.
 */
export async function restoreWorkspaceWithChoice(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly confirmedChoice: WorkspaceRestoreCanonicalChoice;
    readonly acceptDamagedState?: string | undefined;
    readonly channelRefusalProvider?: WorkspaceRestoreChannelRefusalProvider | undefined;
    readonly damageInspector?:
      | ((input: {
          readonly dataRoot: string;
          readonly workspaceId: string;
          readonly sourceGeneration: number;
        }) => Promise<{
          readonly damageDigest: string;
          readonly failedChecks: readonly string[];
        } | null>)
      | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly channelsBlocked?: (() => boolean) | undefined;
    readonly publishActiveWorkspace?: ((workspaceId: string) => Promise<void>) | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
    readonly restoreBudgetMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly report: WorkspaceSnapshotReport;
  readonly attemptKey: {
    readonly workspaceId: string;
    readonly requestedBy: string;
    readonly requestId: string;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
  };
  readonly attempt: WorkspaceRestoreAttemptEvidence;
}> {
  const report = await restoreWorkspaceBackupOffMain(dataRoot, {
    ...restorePrincipal(input),
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    backupId: input.backupId,
    requestId: input.requestId,
    acknowledgeLostSafety: true,
    acceptDamagedState: input.acceptDamagedState,
    confirmedChoice: input.confirmedChoice,
    replayWithoutSourceBackup: true,
    recomputeChoiceUnderExclusion: async () => {
      const {
        comparison: fresh,
        liveWorkerLossDigest,
        serverPolicyHeadRevisionId,
        serverPolicyNarrowingDigest,
      } = await compareClosedWorkspace(dataRoot, {
        ...restorePrincipal(input),
        recheck: input.recheck,
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        acceptDamagedState: input.acceptDamagedState,
        channelRefusalProvider: input.channelRefusalProvider,
        damageInspector: input.damageInspector,
        signal: input.signal,
      });
      if (fresh.coverage.liveDamage.status === 'inspection_failed') {
        throw new OperationError(
          'recovery_required',
          fresh.coverage.liveDamage.inspectionFailureReason ??
            'Live Workspace damage inspection failed; replacement is blocked.',
          409,
          { details: { reason: 'live_damage_inspection_failed' } }
        );
      }
      if (fresh.savedSecrets === 'unknown')
        throw new OperationError('conflict', 'The saved secrets could not be verified.', 409, {
          details: { reason: 'saved_secrets_unknown' },
        });
      if (!fresh.access.valid) {
        const first = fresh.access.blockingIssues[0]!;
        throw new OperationError('conflict', first.message, 409, {
          details: { reason: first.code, ...first.details },
        });
      }
      // A reviewed comparison is not consent. Report the current damage only if that exact choice still holds.
      if (isDeepStrictEqual(input.confirmedChoice, fresh.canonicalChoice)) {
        const damage = fresh.blockers.find(({ code }) => code === 'live_damage_unaccepted');
        if (damage)
          throw new OperationError('workspace_damaged', damage.message, 409, {
            details: damage.details,
          });
      }
      assertRestoreUnblocked(fresh, false);
      if (!fresh.canonicalChoice || !serverPolicyHeadRevisionId || !serverPolicyNarrowingDigest) {
        throw new OperationError(
          'recovery_required',
          'Restore choice cannot be recomputed under writer exclusion because required evidence is missing.',
          409
        );
      }
      return {
        choice: fresh.canonicalChoice,
        liveWorkerLossDigest,
        serverPolicyHeadRevisionId,
        serverPolicyNarrowingDigest,
      };
    },
    fileAdmission: input.fileAdmission,
    channelsBlocked: input.channelsBlocked,
    publishActiveWorkspace: input.publishActiveWorkspace,
    reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
    restoreBudgetMs: input.restoreBudgetMs,
    signal: input.signal,
  });

  const restoreOriginalKey = workspaceRestoreW7OriginalKey(
    input.workspaceId,
    input.caller.userId,
    input.requestId
  );
  const attempt = await inspectWorkspaceRestoreAttempt(dataRoot, {
    ...restorePrincipal(input),
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    selector: { restoreOriginalKey },
    signal: input.signal,
  });

  return {
    report,
    attemptKey: {
      workspaceId: input.workspaceId,
      requestedBy: input.caller.userId,
      requestId: input.requestId,
      restoreOriginalKey,
      w7Revision: attempt.attempt.w7Revision,
    },
    attempt,
  };
}

/**
 * Exact attempt-pinned finish write port for F1 (`restore-report.ts`):
 * pins `(workspaceId, restoreOriginalKey, w7Revision)` under exclusion, keeps executing
 * administrator separate, resolves completed W1 first, and reconstructs fresh canonicalChoice
 * from verified source + kept predecessor + original W7 revision + current checks before replacing.
 */
export async function finishWorkspaceRestoreAttempt(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string;
    readonly channelRefusalProvider?: WorkspaceRestoreChannelRefusalProvider | undefined;
    readonly damageInspector?:
      | ((input: {
          readonly dataRoot: string;
          readonly workspaceId: string;
          readonly sourceGeneration: number;
        }) => Promise<{
          readonly damageDigest: string;
          readonly failedChecks: readonly string[];
        } | null>)
      | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly channelsBlocked?: (() => boolean) | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly report: WorkspaceRecoveryReport;
  readonly attemptKey: {
    readonly workspaceId: string;
    readonly requestedBy: string | null;
    readonly requestId: string | null;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
  };
  readonly finishedBy: { readonly userId: string; readonly requestId: string };
  readonly attempt: WorkspaceRestoreAttemptEvidence;
}> {
  const result = await finishWorkspaceRestoreAttemptCore(dataRoot, {
    ...restorePrincipal(input),
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    restoreOriginalKey: input.restoreOriginalKey,
    w7Revision: input.w7Revision,
    requestId: input.requestId,
    fileAdmission: input.fileAdmission,
    channelsBlocked: input.channelsBlocked,
    reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
    signal: input.signal,
    reconstructFreshChoice: async ({
      workspaceId,
      backupId,
      fromGeneration,
      fromRevision,
      acceptDamagedState,
      signal,
    }) => {
      const { comparison: fresh } = await compareClosedWorkspace(dataRoot, {
        ...restorePrincipal(input),
        recheck: input.recheck,
        workspaceId,
        backupId,
        acceptDamagedState,
        channelRefusalProvider: input.channelRefusalProvider,
        damageInspector: input.damageInspector,
        overrideTargetGeneration: fromGeneration,
        overrideTargetRegistryRevision: fromRevision,
        signal,
      });
      if (fresh.coverage.liveDamage.status === 'inspection_failed') {
        throw new OperationError(
          'recovery_required',
          fresh.coverage.liveDamage.inspectionFailureReason ??
            'Live Workspace damage inspection failed; replacement is blocked.',
          409,
          { details: { reason: 'live_damage_inspection_failed' } }
        );
      }
      if (fresh.savedSecrets === 'unknown')
        throw new OperationError('conflict', 'The saved secrets could not be verified.', 409, {
          details: { reason: 'saved_secrets_unknown' },
        });
      if (!fresh.access.valid) {
        const first = fresh.access.blockingIssues[0]!;
        throw new OperationError('conflict', first.message, 409, {
          details: { reason: first.code, ...first.details },
        });
      }
      assertRestoreUnblocked(fresh, true);
      if (!fresh.canonicalChoice) {
        throw new OperationError(
          'recovery_required',
          'Fresh restore choice cannot be reconstructed under writer exclusion; abandon and review again.',
          409
        );
      }
      return fresh.canonicalChoice;
    },
  });

  const attempt = await inspectWorkspaceRestoreAttempt(dataRoot, {
    ...restorePrincipal(input),
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    selector: {
      restoreOriginalKey: result.attemptKey.restoreOriginalKey,
      w7Revision: result.attemptKey.w7Revision,
    },
    signal: input.signal,
  });

  return { ...result, attempt };
}

/**
 * Exact attempt-pinned abandon write port for F1 (`restore-report.ts`):
 * pins `(workspaceId, restoreOriginalKey, w7Revision)` under exclusion and keeps acting
 * administrator separate from the original W7 requester.
 */
export async function abandonWorkspaceRestoreAttempt(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly report: WorkspaceRecoveryReport;
  readonly attemptKey: {
    readonly workspaceId: string;
    readonly requestedBy: string | null;
    readonly requestId: string | null;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
  };
  readonly abandonedBy: { readonly userId: string; readonly requestId: string };
  readonly attempt: WorkspaceRestoreAttemptEvidence;
}> {
  const result = await abandonWorkspaceRestoreAttemptCore(dataRoot, input);
  const attempt = await inspectWorkspaceRestoreAttempt(dataRoot, {
    ...restorePrincipal(input),
    recheck: input.recheck,
    workspaceId: input.workspaceId,
    selector: {
      restoreOriginalKey: result.attemptKey.restoreOriginalKey,
      w7Revision: result.attemptKey.w7Revision,
    },
    signal: input.signal,
  });
  return { ...result, attempt };
}
