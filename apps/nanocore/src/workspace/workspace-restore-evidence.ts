import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceRecoveryReport } from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
  WorkspaceSnapshotReport,
} from '@openkit/protocol/retained';
import { isScopeAdmitted, scopeAuthorityFailure } from '../bootstrap/readiness.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerFindWorkspaceDamage,
  fileWorkerListWorkspaceBackups,
  fileWorkerListWorkspaceRestoreSlots,
  fileWorkerReadClosedWorkspaceInventory,
  fileWorkerReadRestoreCopy,
  fileWorkerVerifyWorkspaceBackup,
} from '../storage/file-worker-client.js';
import type { UserStorageCaller } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type CoreWorkspaceRegistryRecord,
  type WorkspaceRestoreCanonicalChoice,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import {
  abandonWorkspaceRestoreAttemptCore,
  finishWorkspaceRestoreAttemptCore,
} from './workspace-recovery-service.js';
import type { WorkspaceInventorySnapshot } from './workspace-restore-inventory.js';
import type { ReloadRestoredWorkspace } from './workspace-restore-steps.js';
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
    | 'live_damage_unaccepted'
    | 'live_damage_inspection_failed';
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

/** Effective access projection for a Workspace restore (M2 owns the policy/membership evaluator). */
export interface WorkspaceRestoreAccessProjection {
  readonly valid: boolean;
  readonly ownerUserId: string | null;
  readonly ownerActiveInCapturedMembership: boolean;
  readonly ownerActiveOnServer: boolean;
  readonly capturedActiveMemberIds: readonly string[];
  readonly liveActiveMemberIds: readonly string[] | null;
  readonly resultingActiveMemberIds: readonly string[];
  readonly gainedMemberIds: readonly string[] | null;
  readonly lostMemberIds: readonly string[] | null;
  readonly droppedInactiveServerUserIds: readonly string[];
  readonly pendingInvitationCount: number;
  readonly policyChanged: boolean | 'unknown';
  readonly knowledgeMaskChange: {
    readonly capturedMaskPageIds: readonly string[];
    readonly liveMaskPageIds: readonly string[] | null;
    readonly lostLaterMaskPageIds: readonly string[] | null;
    readonly restoredMaskPageIds: readonly string[] | null;
  };
  readonly blockingIssues: readonly WorkspaceRestoreBlocker[];
}

/** Pluggable M2 access projector so M2 supplies unified Policy/Identity evaluation when wired. */
export type WorkspaceRestoreAccessProjector = (input: {
  readonly workspaceId: string;
  readonly record: CoreWorkspaceRegistryRecord;
  readonly serverUsers: readonly { readonly userId: string; readonly status: string }[];
  readonly backup: WorkspaceInventorySnapshot;
  readonly live: WorkspaceInventorySnapshot;
}) => WorkspaceRestoreAccessProjection | Promise<WorkspaceRestoreAccessProjection>;

/**
 * M2's sole authority projection shape (`M2-interface.md` @ `8bfa55fdfd`, `auth/membership-copy.ts`).
 * M1 never creates a second authority engine when M2 is supplied; `'blocked'` and `'unknown'`
 * both stop publication.
 */
export interface M2WorkspaceRestoreAuthorityProjection {
  readonly scope: 'workspace';
  readonly workspaceId: string;
  readonly status: 'allowed' | 'blocked' | 'unknown';
  readonly blockingIssues: readonly {
    readonly code: string;
    readonly workspaceId?: string | undefined;
    readonly subjectId?: string | undefined;
    readonly message: string;
  }[];
  readonly ownerTransfer: {
    readonly ownerUserId: string | null;
    readonly presentAtCapture: boolean;
    readonly activeAtCapture: boolean;
  };
  readonly resultingMembers: readonly {
    readonly userId: string;
    readonly effectiveAccess: boolean;
  }[];
  readonly accessDiff: {
    readonly gainedUserIds: readonly string[];
    readonly lostUserIds: readonly string[];
    readonly retainedUserIds: readonly string[];
  } | null;
  readonly revokedPendingInvitationIds: readonly string[];
  readonly managedAudiences: readonly {
    readonly threadId: string;
    readonly managed: boolean;
    readonly allowedHumanIds: readonly string[];
  }[];
}

/**
 * Adapts M2's `projectWorkspaceRestoreAuthority` result into M1's `WorkspaceRestoreAccessProjection`
 * without overriding M2's decision. Both `'blocked'` and `'unknown'` from M2 produce `valid: false`
 * with explicit blockers so incomplete authority never releases publication.
 */
export function adaptM2WorkspaceRestoreAuthority(input: {
  readonly projection: M2WorkspaceRestoreAuthorityProjection;
  readonly record: CoreWorkspaceRegistryRecord;
  readonly serverUsers: readonly { readonly userId: string; readonly status: string }[];
  readonly backup: WorkspaceInventorySnapshot;
  readonly live: WorkspaceInventorySnapshot;
}): WorkspaceRestoreAccessProjection {
  const { projection, record, serverUsers, backup, live } = input;
  const activeServerUsers = new Set(
    serverUsers.filter((u) => u.status === 'active').map((u) => u.userId)
  );
  const ownerUserId =
    projection.ownerTransfer.ownerUserId && projection.ownerTransfer.ownerUserId.trim().length > 0
      ? projection.ownerTransfer.ownerUserId
      : projection.status === 'allowed'
        ? record.ownerUserId
        : null;
  const ownerActiveOnServer = ownerUserId !== null && activeServerUsers.has(ownerUserId);
  const capturedActiveMemberIds = backup.membership.members
    .filter((m) => m.status === 'active')
    .map((m) => m.userId)
    .sort(compareCodeUnits);
  const liveActiveMemberIds = live.readable
    ? live.membership.members
        .filter((m) => m.status === 'active')
        .map((m) => m.userId)
        .sort(compareCodeUnits)
    : null;
  const resultingActiveMemberIds = projection.resultingMembers
    .filter((m) => m.effectiveAccess)
    .map((m) => m.userId)
    .sort(compareCodeUnits);
  const droppedInactiveServerUserIds = capturedActiveMemberIds.filter(
    (userId) => !activeServerUsers.has(userId)
  );
  const capturedMasks = backup.knowledge.activeMasks.map((m) => m.pageId).sort(compareCodeUnits);
  const liveMasks = live.readable
    ? live.knowledge.activeMasks.map((m) => m.pageId).sort(compareCodeUnits)
    : null;
  const liveMaskSet = liveMasks ? new Set(liveMasks) : null;
  const capturedMaskSet = new Set(capturedMasks);
  const blockingIssues: WorkspaceRestoreBlocker[] = projection.blockingIssues.map((issue) => ({
    code:
      issue.code === 'owner_not_active_at_capture'
        ? 'owner_not_active_in_captured_membership'
        : issue.code === 'owner_inactive_on_server'
          ? 'owner_inactive_on_server'
          : 'access_reference_invalid',
    message: issue.message,
    details: {
      m2Code: issue.code,
      ...(issue.subjectId ? { subjectId: issue.subjectId } : {}),
    },
  }));
  if (projection.status !== 'allowed' && blockingIssues.length === 0) {
    blockingIssues.push({
      code: 'access_reference_invalid',
      message: `M2 restore authority returned ${projection.status}; publication is blocked.`,
      details: { m2Status: projection.status },
    });
  }
  return {
    valid: projection.status === 'allowed' && blockingIssues.length === 0,
    ownerUserId,
    ownerActiveInCapturedMembership: projection.ownerTransfer.activeAtCapture,
    ownerActiveOnServer,
    capturedActiveMemberIds,
    liveActiveMemberIds,
    resultingActiveMemberIds,
    gainedMemberIds: projection.accessDiff
      ? [...projection.accessDiff.gainedUserIds].sort(compareCodeUnits)
      : null,
    lostMemberIds: projection.accessDiff
      ? [...projection.accessDiff.lostUserIds].sort(compareCodeUnits)
      : null,
    droppedInactiveServerUserIds,
    pendingInvitationCount: projection.revokedPendingInvitationIds.length,
    policyChanged:
      !live.readable || !backup.readable
        ? 'unknown'
        : backup.settings.policyStatementsDigest !== live.settings.policyStatementsDigest,
    knowledgeMaskChange: {
      capturedMaskPageIds: capturedMasks,
      liveMaskPageIds: liveMasks,
      lostLaterMaskPageIds: liveMasks
        ? liveMasks.filter((pageId) => !capturedMaskSet.has(pageId))
        : null,
      restoredMaskPageIds: liveMaskSet
        ? capturedMasks.filter((pageId) => !liveMaskSet.has(pageId))
        : null,
    },
    blockingIssues,
  };
}

/**
 * M3's sole catalog tool & connector reset projection shape (`M3-interface.md` @ `89037608f8`,
 * `catalog/supply-copy.ts`: `projectCatalogToolResetInTx`).
 */
export interface M3CatalogToolResetProjection {
  readonly available: boolean;
  readonly reason: string;
  readonly catalogRevision: number | null;
  readonly enabledTargets: readonly {
    readonly targetKind: 'mcp' | 'connector';
    readonly targetId: string;
    readonly audiences: { readonly workers: boolean; readonly people: boolean };
    readonly action: 'disable' | 'keep';
  }[];
  readonly disabledTargets: readonly {
    readonly targetKind: 'mcp' | 'connector';
    readonly targetId: string;
    readonly audiences: { readonly workers: boolean; readonly people: boolean };
    readonly action: 'disable';
  }[];
}

/** Pluggable M3 catalog reset provider so M3 supplies the sole catalog disable/keep projection. */
export type WorkspaceRestoreCatalogResetProvider = (input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
}) => M3CatalogToolResetProjection | Promise<M3CatalogToolResetProjection>;

/** Pluggable P Channel-refusal reader for one Workspace (keeps either refusal including unknown live). */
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
export interface WorkspaceRestoreComparisonEvidence {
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
        readonly hasCandidateStage: boolean;
        readonly hasPredecessorStage: boolean;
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
export interface WorkspaceRestoreAttemptInventories {
  readonly workspaceId: string;
  readonly attempt: {
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string | null;
    readonly requestedBy: string | null;
  };
  readonly source: WorkspaceHistoricalSideInventory;
  readonly predecessor: WorkspaceHistoricalSideInventory;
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
    readonly hasCandidate: boolean;
    readonly hasPredecessor: boolean;
  }[];
  readonly unreadableState: readonly string[];
}

/** Default M1 access projector enforcing P0 point-in-time membership + A-IDN-22 active owner check. */
export function defaultProjectWorkspaceRestoreAccess(input: {
  readonly workspaceId: string;
  readonly record: CoreWorkspaceRegistryRecord;
  readonly serverUsers: readonly { readonly userId: string; readonly status: string }[];
  readonly backup: WorkspaceInventorySnapshot;
  readonly live: WorkspaceInventorySnapshot;
}): WorkspaceRestoreAccessProjection {
  const { record, serverUsers, backup, live } = input;
  const activeServerUsers = new Set(
    serverUsers.filter((u) => u.status === 'active').map((u) => u.userId)
  );
  const ownerUserId = record.ownerUserId;
  const ownerActiveOnServer = activeServerUsers.has(ownerUserId);

  const blockingIssues: WorkspaceRestoreBlocker[] = [];
  if (!backup.readable || backup.unreadableFamilies.includes('members and invitations')) {
    blockingIssues.push({
      code: 'access_reference_invalid',
      message: 'Captured Workspace membership cannot be read from the backup.',
    });
  }

  const capturedActiveMemberIds = backup.membership.members
    .filter((m) => m.status === 'active')
    .map((m) => m.userId)
    .sort(compareCodeUnits);
  const capturedActiveSet = new Set(capturedActiveMemberIds);
  const ownerActiveInCapturedMembership = capturedActiveSet.has(ownerUserId);

  if (!ownerActiveOnServer) {
    blockingIssues.push({
      code: 'owner_inactive_on_server',
      message:
        'The current Workspace owner is not an active Server User. Transfer ownership before restoring.',
      details: { ownerUserId },
    });
  }
  // M0 ownership counterexample (A-IDN-22): preserve present ownership ONLY if the current owner
  // was already an active member at capture; never fabricate membership or restore an old owner.
  if (!ownerActiveInCapturedMembership) {
    blockingIssues.push({
      code: 'owner_not_active_in_captured_membership',
      message:
        'The current Workspace owner was not an active member when this backup was captured. Transfer ownership to a captured active member before restoring.',
      details: { ownerUserId },
    });
  }

  const resultingActiveMemberIds = capturedActiveMemberIds.filter((id) =>
    activeServerUsers.has(id)
  );
  const droppedInactiveServerUserIds = capturedActiveMemberIds.filter(
    (id) => !activeServerUsers.has(id)
  );

  const liveMembersReadable =
    live.readable && !live.unreadableFamilies.includes('members and invitations');
  const liveActiveMemberIds = liveMembersReadable
    ? live.membership.members
        .filter((m) => m.status === 'active' && activeServerUsers.has(m.userId))
        .map((m) => m.userId)
        .sort(compareCodeUnits)
    : null;
  const liveActiveSet = liveActiveMemberIds ? new Set(liveActiveMemberIds) : null;
  const resultingSet = new Set(resultingActiveMemberIds);
  const gainedMemberIds = liveActiveSet
    ? resultingActiveMemberIds.filter((id) => !liveActiveSet.has(id))
    : null;
  const lostMemberIds = liveActiveMemberIds
    ? liveActiveMemberIds.filter((id) => !resultingSet.has(id))
    : null;

  const pendingInvitationCount = backup.membership.invitations.filter(
    (inv) => inv.status === 'pending'
  ).length;

  const settingsReadableBoth =
    backup.readable &&
    live.readable &&
    !backup.unreadableFamilies.includes('settings') &&
    !live.unreadableFamilies.includes('settings');
  const policyChanged: boolean | 'unknown' = settingsReadableBoth
    ? backup.settings.policyStatementsDigest !== live.settings.policyStatementsDigest
    : 'unknown';

  const capturedMaskPageIds = backup.knowledge.activeMasks
    .map((m) => m.pageId)
    .sort(compareCodeUnits);
  const liveMasksReadable = live.readable && !live.unreadableFamilies.includes('Knowledge masks');
  const liveMaskPageIds = liveMasksReadable
    ? live.knowledge.activeMasks.map((m) => m.pageId).sort(compareCodeUnits)
    : null;
  const capturedMaskSet = new Set(capturedMaskPageIds);
  const liveMaskSet = liveMaskPageIds ? new Set(liveMaskPageIds) : null;

  return {
    valid: blockingIssues.length === 0,
    ownerUserId,
    ownerActiveInCapturedMembership,
    ownerActiveOnServer,
    capturedActiveMemberIds,
    liveActiveMemberIds,
    resultingActiveMemberIds,
    gainedMemberIds,
    lostMemberIds,
    droppedInactiveServerUserIds,
    pendingInvitationCount,
    policyChanged,
    knowledgeMaskChange: {
      capturedMaskPageIds,
      liveMaskPageIds,
      lostLaterMaskPageIds: liveMaskPageIds
        ? liveMaskPageIds.filter((pageId) => !capturedMaskSet.has(pageId))
        : null,
      restoredMaskPageIds: liveMaskSet
        ? capturedMaskPageIds.filter((pageId) => !liveMaskSet.has(pageId))
        : null,
    },
    blockingIssues,
  };
}

/** Computes the canonical choice bound into the existing command request hash (no elapsed age). */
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
  readonly access: WorkspaceRestoreAccessProjection;
  readonly coverage: WorkspaceRestoreCoverageFacts;
  readonly resets: WorkspaceRestoreResetFacts;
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
    backupSchedules: input.backupInventory.schedules,
    liveSchedules: input.liveInventory.schedules,
    backupVaultMetadata: input.backupInventory.vaultMetadata,
    liveVaultMetadata: input.liveInventory.vaultMetadata,
  })}`;
  const accessChangesDigest = `sha256:${sha256CanonicalJson({
    ownerUserId: input.access.ownerUserId,
    ownerActiveInCapturedMembership: input.access.ownerActiveInCapturedMembership,
    resultingActiveMemberIds: input.access.resultingActiveMemberIds,
    gainedMemberIds: input.access.gainedMemberIds,
    lostMemberIds: input.access.lostMemberIds,
    droppedInactiveServerUserIds: input.access.droppedInactiveServerUserIds,
    pendingInvitationCount: input.access.pendingInvitationCount,
    policyChanged: input.access.policyChanged,
    knowledgeMaskChange: input.access.knowledgeMaskChange,
  })}`;
  const unknownsDigest = `sha256:${sha256CanonicalJson({
    backupReadable: input.backupInventory.readable,
    liveReadable: input.liveInventory.readable,
    omittedVolumes: input.coverage.omittedVolumes,
    lostWorkerFiles: input.coverage.lostWorkerFiles,
    backupUnreadableFamilies: input.coverage.backupUnreadableFamilies,
    liveUnreadableFamilies: input.coverage.liveUnreadableFamilies,
    liveDamage: input.coverage.liveDamage,
    unknowns: input.coverage.unknowns,
  })}`;
  const resetsDigest = `sha256:${sha256CanonicalJson(input.resets)}`;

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
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceRestoreCandidateList> {
  requireAdministratorCaller(input.caller);
  try {
    const listed = await fileWorkerListWorkspaceBackups(
      { dataRoot, workspaceId: input.workspaceId },
      input.signal
    );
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
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, () =>
    compareClosedWorkspace(dataRoot, input)
  );
}

async function compareClosedWorkspace(
  dataRoot: string,
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly acceptDamagedState?: string | undefined;
    readonly accessProjector?: WorkspaceRestoreAccessProjector | undefined;
    readonly catalogResetProvider?: WorkspaceRestoreCatalogResetProvider | undefined;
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
): Promise<WorkspaceRestoreComparisonEvidence> {
  requireAdministratorCaller(input.caller);
  try {
    const client = getCoreStorageClient(dataRoot);
    const readControl = () =>
      client.read(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.restoreInventoryRead,
        { caller: input.caller, query: { workspaceId: input.workspaceId } },
        { signal: input.signal }
      );
    const read = await readControl();
    if (!read.record) {
      throw new OperationError('not_found', 'Workspace was not found.', 404);
    }
    const { record } = read;
    const side = { dataRoot, workspaceId: input.workspaceId, caller: input.caller };
    const backup = await fileWorkerReadRestoreCopy(
      { ...side, backupId: input.backupId },
      input.signal
    );
    if (backup.status === 'gone')
      throw new OperationError('not_found', 'Workspace backup was not found.', 404);
    if (backup.status === 'damaged' && backup.asFound) {
      throw new OperationError(
        'conflict',
        'A sealed damaged original is not a restorable backup.',
        409
      );
    }
    if (backup.status !== 'verified')
      throw new OperationError('recovery_required', 'Workspace backup could not be verified.', 409);
    const closed =
      record.lifecycleState === 'archived' ||
      (record.lifecycleState === 'restoring' && input.overrideTargetGeneration !== undefined);
    const effectiveGeneration = closed
      ? (input.overrideTargetGeneration ?? record.activeDbGeneration)
      : null;
    const live = await fileWorkerReadClosedWorkspaceInventory(
      { ...side, generation: effectiveGeneration },
      input.signal
    );
    const effectiveRevision = input.overrideTargetRegistryRevision ?? record.registryRevision;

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
        const inspectDamage =
          input.damageInspector ?? ((req) => fileWorkerFindWorkspaceDamage(req, input.signal));
        const damage = await inspectDamage({
          dataRoot,
          workspaceId: input.workspaceId,
          sourceGeneration: effectiveGeneration,
        });
        if (damage) {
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

    const projector = input.accessProjector ?? defaultProjectWorkspaceRestoreAccess;
    const access = await projector({
      workspaceId: input.workspaceId,
      record,
      serverUsers: read.serverUsers,
      backup: backup.inventory,
      live,
    });

    const channelFact = input.channelRefusalProvider
      ? await input.channelRefusalProvider({
          dataRoot,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
        })
      : {
          sourceRefused: 'unknown' as const,
          liveRefused: 'unknown' as const,
          effectiveRefused: true,
          addedRefusal: false,
        };

    const vaultHistoryUnreadable =
      !live.readable ||
      live.unreadableFamilies.includes('Vault history') ||
      liveDamage.failedChecks.includes('Vault history');

    const catalogReset = input.catalogResetProvider
      ? await input.catalogResetProvider({
          dataRoot,
          workspaceId: input.workspaceId,
          backupId: input.backupId,
        })
      : null;

    const resets: WorkspaceRestoreResetFacts = {
      stage: 'planned',
      schedules: {
        status: backup.inventory.readable ? 'planned' : 'unknown',
        activeScheduleIdsToPause: backup.inventory.schedules
          .filter((s) => s.status === 'active')
          .map((s) => s.scheduleId),
      },
      inFlightWork: {
        status: backup.inventory.readable ? 'planned' : 'unknown',
        interruptedTurnIds: backup.inventory.inFlightWork.unfinishedTurnIds,
        unknownEffectTurnIds: backup.inventory.inFlightWork.unknownEffectTurnIds,
        unknownEffectsNote:
          'Restore interrupts captured in-flight work without replay; external calls sent before capture or after capture cannot be proved unsent from local backup bytes alone.',
      },
      toolsAndConnectors: catalogReset
        ? {
            status: catalogReset.available ? 'planned' : 'unknown',
            targetsToDisable: catalogReset.disabledTargets.map((target) => ({
              targetKind: target.targetKind,
              targetId: target.targetId,
              hasPersonActions: target.audiences.people,
            })),
          }
        : {
            status: backup.inventory.readable ? 'planned' : 'unknown',
            targetsToDisable: backup.inventory.settings.enabledSupplyTargets,
          },
      vaultGrants: {
        status: backup.inventory.readable ? 'planned' : 'unknown',
        activeGrantCountToEnd: live.readable
          ? live.vaultMetadata.activeGrantIds.length +
            backup.inventory.vaultMetadata.activeGrantIds.length
          : null,
        requiresOwnerReview: vaultHistoryUnreadable,
        unknownSince: vaultHistoryUnreadable ? backup.capturedAt : null,
      },
      channelRefusal: {
        status: input.channelRefusalProvider ? 'planned' : 'unknown',
        ...channelFact,
        reconnectRequiresPerson: true,
      },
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
    if (!input.channelRefusalProvider) {
      unknowns.push(
        'Channel refusal state was not supplied to this read-only comparison; Channels stay blocked until the Channels owner confirms.'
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

    const blockers: WorkspaceRestoreBlocker[] = [...access.blockingIssues];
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
    if (live.readable && live.inFlightWork.unfinishedTurnIds.length > 0) {
      blockers.push({
        code: 'running_work_active',
        message: 'Unfinished work blocks restoring this Workspace.',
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

    const canonicalChoice =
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
            access,
            coverage,
            resets,
          })
        : null;

    // The short control read also rechecks the caller after every file and projection await.
    if (!isDeepStrictEqual(read, await readControl())) {
      throw new OperationError(
        'conflict',
        'Workspace identity or authority changed during inspection.',
        409,
        { details: { reason: 'restore_choice_changed' } }
      );
    }
    return {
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
      resets,
      canonicalChoice,
      canRestore: blockers.length === 0 && canonicalChoice !== null,
      blockers,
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
  input: {
    readonly caller: UserStorageCaller;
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
    const lookup = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      {
        caller: input.caller,
        query: {
          workspaceId,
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
    if (!lookup.record) {
      throw new OperationError('not_found', 'Workspace was not found.', 404);
    }
    if (!lookup.w7) {
      throw new OperationError(
        'not_found',
        'No matching Workspace restore attempt was recorded for this selector.',
        404
      );
    }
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
      preservationManifestDigest: w1?.preservationManifestDigest ?? null,
      kind: predecessorKind,
    };

    if (w1) {
      return {
        workspaceId,
        attempt,
        state: 'completed',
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
        source,
        predecessor,
        outcome: {
          kind: 'abandoned',
          restoredToGeneration: w2.fromGeneration,
          toRevision: w2.toRevision,
        },
      };
    }

    const slots = await fileWorkerListWorkspaceRestoreSlots({ dataRoot }, signal).catch(() => []);
    const slot = slots.find(
      (entry) => entry.workspaceId === workspaceId && entry.w7Revision === w7.toRevision
    );
    const isCurrentStopped =
      lookup.record.lifecycleState === 'restoring' &&
      lookup.record.registryRevision === w7.toRevision;
    let needsNewReview: {
      readonly required: boolean;
      readonly reason: 'legacy_choice_less' | 'evidence_unreadable' | null;
    };
    if (!w7.request || !w7.sourceBackupId) {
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
      source,
      predecessor,
      outcome: {
        kind: isCurrentStopped ? 'stopped' : 'uncertain',
        reason: isCurrentStopped
          ? 'Restore stopped after W7 and before W1 or W2 committed; inspect, finish, or abandon explicitly.'
          : 'No W1 or W2 completion record matches this W7 attempt and the Workspace is no longer at that W7 revision.',
        hasCandidateStage: slot?.hasCandidate ?? false,
        hasPredecessorStage: slot?.hasPredecessor ?? false,
        needsNewReview,
      },
    };
  } catch (error) {
    mapBackupWorkerError(error);
  }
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
  input: {
    readonly caller: UserStorageCaller;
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
          { caller: input.caller, query: { workspaceId, restoreOriginalKey, w7Revision } },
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
        source = await fileWorkerReadRestoreCopy(
          {
            dataRoot,
            workspaceId,
            caller: input.caller,
            backupId: sourceBackupId,
            expectedManifestDigest: sourceExpectedDigest,
          },
          signal
        );
      }

      const predecessorBackupId = w1?.preservationBackupId ?? w7.preservationBackupId;
      const predecessorRecordedDigest = w1?.preservationManifestDigest ?? null;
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
      const current = await readAttempt();
      if (
        !isDeepStrictEqual(current.w7, w7) ||
        !isDeepStrictEqual(current.w1, w1) ||
        !isDeepStrictEqual(current.w2, lookup.w2) ||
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
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly compareToGeneration?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<WorkspaceCurrentHoldsEvidence> {
  requireAdministratorCaller(input.caller);
  try {
    const sampledAt = new Date().toISOString();
    const holds = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreCurrentHoldsRead,
      {
        caller: input.caller,
        query: { dataRoot, workspaceId: input.workspaceId },
      },
      { signal: input.signal }
    );
    const slots = await fileWorkerListWorkspaceRestoreSlots({ dataRoot }, input.signal).catch(
      () => []
    );
    const workspaceSlots = slots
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
      unreadableState: holds.unreadableState,
    };
  } catch (error) {
    mapBackupWorkerError(error);
  }
}

/**
 * Executes a choice-bound Workspace restore: binds `confirmedChoice` into the existing request hash
 * (no new stored field), re-evaluates comparison + A-IDN-22 ownership under writer exclusion before
 * W7, and returns the exact attempt identity alongside the restore report.
 */
export async function restoreWorkspaceWithChoice(
  dataRoot: string,
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly confirmedChoice: WorkspaceRestoreCanonicalChoice;
    readonly acceptDamagedState?: string | undefined;
    readonly accessProjector?: WorkspaceRestoreAccessProjector | undefined;
    readonly catalogResetProvider?: WorkspaceRestoreCatalogResetProvider | undefined;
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
    caller: input.caller,
    workspaceId: input.workspaceId,
    backupId: input.backupId,
    requestId: input.requestId,
    acknowledgeLostSafety: true,
    acceptDamagedState: input.acceptDamagedState,
    confirmedChoice: input.confirmedChoice,
    replayWithoutSourceBackup: true,
    recomputeChoiceUnderExclusion: async () => {
      const fresh = await compareClosedWorkspace(dataRoot, {
        caller: input.caller,
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        acceptDamagedState: input.acceptDamagedState,
        accessProjector: input.accessProjector,
        catalogResetProvider: input.catalogResetProvider,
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
      if (!fresh.access.valid) {
        const first = fresh.access.blockingIssues[0]!;
        throw new OperationError('conflict', first.message, 409, {
          details: { reason: first.code, ...first.details },
        });
      }
      if (!fresh.canonicalChoice) {
        throw new OperationError(
          'recovery_required',
          'Restore choice cannot be recomputed under writer exclusion because required evidence is missing.',
          409
        );
      }
      return fresh.canonicalChoice;
    },
    fileAdmission: input.fileAdmission,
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
    caller: input.caller,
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
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
    readonly requestId: string;
    readonly accessProjector?: WorkspaceRestoreAccessProjector | undefined;
    readonly catalogResetProvider?: WorkspaceRestoreCatalogResetProvider | undefined;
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
    caller: input.caller,
    workspaceId: input.workspaceId,
    restoreOriginalKey: input.restoreOriginalKey,
    w7Revision: input.w7Revision,
    requestId: input.requestId,
    fileAdmission: input.fileAdmission,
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
      const fresh = await compareClosedWorkspace(dataRoot, {
        caller: input.caller,
        workspaceId,
        backupId,
        acceptDamagedState,
        accessProjector: input.accessProjector,
        catalogResetProvider: input.catalogResetProvider,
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
      if (!fresh.access.valid) {
        const first = fresh.access.blockingIssues[0]!;
        throw new OperationError('conflict', first.message, 409, {
          details: { reason: first.code, ...first.details },
        });
      }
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
    caller: input.caller,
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
  input: {
    readonly caller: UserStorageCaller;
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
    caller: input.caller,
    workspaceId: input.workspaceId,
    selector: {
      restoreOriginalKey: result.attemptKey.restoreOriginalKey,
      w7Revision: result.attemptKey.w7Revision,
    },
    signal: input.signal,
  });
  return { ...result, attempt };
}
