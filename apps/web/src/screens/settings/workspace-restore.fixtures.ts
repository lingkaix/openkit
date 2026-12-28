import type { WorkspaceRestorePreview, WorkspaceRestoreResult } from '@openkit/app-api-schemas';

export const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000101';
export const BACKUP_ID = 'wsbak_00000000-0000-7000-8000-000000000202';
const DIGEST = `sha256:${'a'.repeat(64)}`;
export const DAMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;

export const CANONICAL_CHOICE = {
  scope: 'workspace' as const,
  workspaceId: WORKSPACE_ID,
  backupId: BACKUP_ID,
  sourceManifestDigest: DIGEST,
  backupCapturedAt: '2026-12-20T10:00:00.000Z',
  targetGeneration: 1,
  targetRegistryRevision: 6,
  predecessorStatus: 'sound' as const,
  lossesDigest: DIGEST,
  accessChangesDigest: DIGEST,
  unknownsDigest: DIGEST,
  resetsDigest: DIGEST,
};

export function makeListPreview(): WorkspaceRestorePreview {
  return {
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Garden',
    candidates: {
      restorable: [
        {
          backupId: BACKUP_ID,
          kind: 'daily',
          purpose: 'backup',
          capturedAt: '2026-12-20T10:00:00.000Z',
          capturedRevision: 4,
          manifestDigest: DIGEST,
          ageLabel: '7 days old',
          verified: true,
          lostWorkerFiles: 0,
        },
      ],
      nonRestorableBackupIds: [],
      unreadableBackupIds: [],
    },
    selected: null,
  };
}

export function makeExample1Preview(): WorkspaceRestorePreview {
  return {
    ...makeListPreview(),
    selected: {
      backup: {
        backupId: BACKUP_ID,
        kind: 'daily',
        purpose: 'backup',
        capturedAt: '2026-12-20T10:00:00.000Z',
        capturedRevision: 4,
        sourceDeploymentId: 'dep_00000000-0000-7000-8000-000000000303',
        manifestDigest: DIGEST,
        ageLabel: '7 days old',
        verified: true,
        asFound: false,
      },
      live: {
        lifecycleState: 'archived',
        status: 'active',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000010',
        generation: 1,
        registryRevision: 6,
        readable: true,
      },
      comesBack: [
        { kind: 'conversation', change: 'returns', label: 'deleted conversation "Seed plan"' },
      ],
      willBeLost: [
        {
          kind: 'knowledge-page',
          change: 'equal-length-edit-lost',
          label: 'edits to page "planting-guide"',
        },
        {
          kind: 'knowledge-mask',
          change: 'mask-lost',
          label: 'the decision to hide page "notes"',
        },
      ],
      access: {
        valid: true,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000010',
        ownerDisplayName: 'Jo',
        ownerActiveInCapturedMembership: true,
        ownerActiveOnServer: true,
        resultingMembers: [
          { userId: 'usr_00000000-0000-7000-8000-000000000010', displayName: 'Jo' },
        ],
        gainedMembers: [{ userId: 'usr_00000000-0000-7000-8000-000000000010', displayName: 'Jo' }],
        lostMembers: [{ userId: 'usr_00000000-0000-7000-8000-000000000011', displayName: 'Lee' }],
        droppedInactiveServerUsers: [],
        pendingInvitationCount: 0,
        policyChanged: false,
        lostLaterMaskPageIds: ['notes'],
        restoredMaskPageIds: [],
      },
      notInCopy: {
        omittedVolumes: ['vol_1'],
        omittedProjections: [],
        lostWorkerFiles: [],
        externalDependencies: [],
      },
      unknowns: [],
      resets: {
        stage: 'planned',
        schedules: { status: 'planned', activeScheduleIdsToPause: ['sch_1'] },
        inFlightWork: {
          status: 'planned',
          interruptedTurnIds: [],
          unknownEffectTurnIds: [],
          unknownEffectsNote: 'None',
        },
        toolsAndConnectors: { status: 'planned', targetsToDisable: [] },
        vaultGrants: {
          status: 'planned',
          activeGrantCountToEnd: 1,
          requiresOwnerReview: false,
          unknownSince: null,
        },
        channelRefusal: {
          status: 'unknown',
          sourceRefused: 'unknown',
          liveRefused: 'unknown',
          effectiveRefused: true,
          addedRefusal: false,
          reconnectRequiresPerson: true,
        },
      },
      kept: {
        kind: 'backup',
        damageDigest: null,
        failedChecks: [],
        requiresDamageAcceptance: false,
        damageAcceptanceLabel: null,
      },
      blockers: [],
      canRestore: true,
      canonicalChoice: CANONICAL_CHOICE,
      presentation: {
        header: 'Garden · copy from 20 Dec 2026 10:00 UTC · 7 days old · checked',
        comesBack: 'Garden\'s saved work (deleted conversation "Seed plan").',
        willBeLost: 'Edits to page "planting-guide" and the decision to hide page "notes".',
        whoCanSeeIt:
          'When Garden reopens, Jo regains access and Lee loses it. Members can read the hidden page again.',
        notInThisCopy: 'One work drive.',
        notKnown: null,
        willBeReset:
          'Messaging with outside services stays blocked. Schedules pause. Permissions to use saved secrets end.',
        savedSecrets: 'Saved secrets stay as they are now.',
        kept: "Today's Garden is saved as a backup.",
        damageConfirmationPrompt: null,
        cancelButtonLabel: 'Cancel',
        confirmButtonLabel: 'Replace Garden and lose later changes',
      },
    },
  };
}

export function makeExample1Result(): WorkspaceRestoreResult {
  return {
    command: 'restore',
    disposition: 'restored',
    workspaceId: WORKSPACE_ID,
    workspaceName: 'Garden',
    currentRevision: 8,
    attempt: {
      restoreOriginalKey: `workspace-w7:${WORKSPACE_ID}:usr_admin:req_1`,
      w7Revision: 7,
      requestId: '63ce66ae-ec8b-4e58-a9db-38df9dd87947',
      requestedBy: 'usr_00000000-0000-7000-8000-000000000001',
      finishedBy: null,
    },
    state: 'completed',
    source: {
      backupId: BACKUP_ID,
      manifestDigest: DIGEST,
      capturedAt: '2026-12-20T10:00:00.000Z',
      capturedRevision: 4,
      currentlyAvailable: true,
    },
    predecessor: {
      fromGeneration: 1,
      preservationBackupId: 'wsbak_00000000-0000-7000-8000-000000000404',
      preservationManifestDigest: DIGEST,
      kind: 'backup',
    },
    outcome: {
      kind: 'completed',
      toGeneration: 2,
      toRevision: 8,
      placedInventoryDigest: DIGEST,
      interruptedTurnIds: [],
      vault: null,
      knowledgeSchemaChange: null,
    },
    currentState: {
      sampledAt: '2026-12-27T10:00:00.000Z',
      workspaceId: WORKSPACE_ID,
      workspaceExists: true,
      lifecycleState: 'active',
      status: 'active',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000010',
      currentGeneration: 2,
      currentRegistryRevision: 8,
      supersededByLaterGeneration: false,
      scopeAdmitted: true,
      admissionFailureCheck: null,
      runningWorkCount: 0,
      legalHoldRecordIds: [],
      pendingVaultConfirmations: [],
      activeRestoringRequestId: null,
      leftoverRestoreSlots: [],
      unreadableState: [],
    },
    nextAction: 'check-and-reopen',
    nextStep: {
      actor: 'administrator',
      summary:
        'Administrator, check the restored pages, schedules, and connections before restarting work.',
      actions: ['Check restored Knowledge pages and masks.'],
    },
    presentation: {
      header: 'Garden · copy from 20 Dec 2026 10:00 UTC',
      state: "Garden is ready. Today's backup was saved before replacement.",
      cameBack: 'Saved work from revision 4 (3 files).',
      notRestored:
        'Later work after the copy and the omitted work drive. Those files may still exist elsewhere.',
      savedSecrets: 'Saved secrets stay as they are now.',
      reset:
        'Schedules are paused. Permissions to use saved secrets ended. Messaging with outside services stays blocked until confirmed.',
      nextStep:
        'Administrator, check the restored pages, schedules, and connections before restarting work.',
    },
  };
}
