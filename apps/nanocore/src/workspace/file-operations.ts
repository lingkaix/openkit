import type {
  ResourceCatalogDocument,
  WorkspaceDataSourcesConfigV2,
  WorkspaceExportManifest,
  WorkspaceMcpServerCatalog,
  WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
} from '@openkit/protocol/retained';
import type { PolicyRestoreLoss, PolicyRestorePlan } from '../policy/policy-revision-sql.js';
import { defineOwnerFileOperations } from '../storage/file-worker-protocol.js';
import type { workspaceFileHandlers } from './file-handlers.js';
import type {
  ServerWorkspaceBackupManifest,
  ServerWorkspaceBackupRequestBinding,
} from './workspace-backup-bundle.js';
import type { WorkspaceClosureCoreRecords } from './workspace-deletion-evidence.js';

/** The copy that a restore kept of the Workspace that it replaced, as the restore recorded it. */
export interface FileWorkerKeptWorkspace {
  readonly backupId: string;
  readonly sourceGeneration: number;
  readonly manifestDigest?: string | undefined;
  readonly admission?: {
    readonly revision: number;
    readonly request: ServerWorkspaceBackupRequestBinding;
  };
}

/** The replaced Workspace is removed only after its kept copy is proved to be complete. */
export type FileWorkerRetireRestoreSlotInput = {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
} & (
  | { readonly victim: 'candidate' }
  | { readonly victim: 'predecessor'; readonly kept: FileWorkerKeptWorkspace }
);

/** Where one export of a Workspace is, whether or not it has its place yet. */
export interface FileWorkerExportPlace {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly exportId: string;
}

export interface FileWorkerWriteExportInput extends FileWorkerExportPlace {
  readonly createdAt: string;
  /** What only Core knows of the Workspace. */
  readonly workspace: { readonly lifecycleState: string; readonly ownerUserId: string };
  /** When the Workspace copy was taken. */
  readonly copiedAt: string;
}

/** Pre-flight byte forecast computed off-Main across the whole Workspace root before backup admission. */
export interface FileWorkerWorkspaceBackupEstimateResult {
  readonly totalPublicationBytes: number;
  readonly maxFileBytes: number;
}

/** Result of off-Main Workspace operational backup capture or verification. */
export interface FileWorkerWorkspaceBackupVerifyResult {
  readonly bundleDir: string;
  readonly manifest: ServerWorkspaceBackupManifest;
  readonly manifestDigest: string;
  readonly manifestSha256: string;
  readonly sealSha256: string;
  readonly manifestByteLength: number;
  readonly sealByteLength: number;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/** What the check of a closed Workspace found, when it proves that something is damaged. */
export interface FileWorkerWorkspaceDamage {
  /** Stands for the state and its failed checks. Another state has another digest. */
  readonly damageDigest: string;
  /** What cannot be read, in words for a person. */
  readonly failedChecks: readonly string[];
  /** The room that a copy of the state needs. */
  readonly keptBytes: number;
}

/** A sound Workspace can still have losses that its preservation backup must name. */
export interface FileWorkerWorkspaceLoss {
  readonly observationDigest: string;
}

/** A damaged state that a person accepted, and the identity of the copy that keeps it. */
export interface FileWorkerKeepAsFoundInput
  extends Pick<FileWorkerWorkspaceDamage, 'damageDigest' | 'failedChecks'> {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly sourceGeneration: number;
  readonly capturedRevision: number;
  readonly purpose: 'preservation';
  readonly request: ServerWorkspaceBackupRequestBinding;
  readonly createdAt: string;
}

/** Result of off-Main whole-root candidate staging inside `workspaces/.restore/<ws>/<w7Rev>/candidate`. */
export interface FileWorkerStageWorkspaceRestoreResult {
  readonly stageDir: string;
  /** Digest of every file and directory of the restore. The placed tree must have the same one. */
  readonly inventoryDigest: string;
  readonly totalBytes: number;
  readonly fileCount: number;
  readonly interruptedTurnIds: readonly string[];
  readonly vault: WorkspaceRestoreVault;
  readonly knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
  readonly closedWorkAllowGrantIds?: readonly string[] | undefined;
  readonly workAllowClosureAuditEventId?: string | null | undefined;
  readonly serverPolicyNarrowing?:
    | {
        readonly loss: PolicyRestoreLoss;
        readonly plan: PolicyRestorePlan;
      }
    | undefined;
}

/** Result of atomic whole-root swap (`L -> P`, `S -> L`). */
export interface FileWorkerSwapWorkspaceRestoreResult {
  readonly liveDir: string;
  readonly predecessorDir: string;
}

/** Result of deterministic three-layout restore reversal before W2. An inspection moves nothing. */
export interface FileWorkerReverseWorkspaceRestoreResult {
  readonly outcome: 'predecessor-at-live' | 'reversible';
  readonly hasCandidateStage: boolean;
}

/** Boot can identify a held Workspace even when it cannot read a single revision. */
export interface FileWorkerWorkspaceRestoreScan {
  readonly failures: readonly { readonly workspaceId: string; readonly message: string }[];
  readonly slots: readonly FileWorkerWorkspaceRestoreSlotEntry[];
}

/** A null list means the selected Workspace's restore directory could not be inspected. */
export type FileWorkerWorkspaceRestoreSlots = readonly FileWorkerWorkspaceRestoreSlotEntry[] | null;

/** One leftover restore slot discovered under `workspaces/.restore/` on boot. */
export interface FileWorkerWorkspaceRestoreSlotEntry {
  readonly workspaceId: string;
  readonly w7Revision: number;
  /** A known slot can be listed even when a child cannot be inspected. */
  readonly hasCandidate: boolean | null;
  readonly hasPredecessor: boolean | null;
}

/** O(1) uninterrupted placement proof returned by the file worker for W1 publication. */
export interface FileWorkerRestorePlacementProof {
  readonly w7Revision: number;
  readonly sourceManifestDigest: string;
  readonly placedInventoryDigest: string;
  readonly liveDev: string;
  readonly liveIno: string;
  readonly dbDev: string;
  readonly dbIno: string;
  readonly dbSize: number;
  readonly predecessorDbDev: string | null;
  readonly predecessorDbIno: string | null;
}

/** Result of off-Main final post-swap inventory and reference-closure proof before W1. */
export interface FileWorkerVerifyPlacedRestoreResult {
  readonly placedInventoryDigest: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly placementProof: FileWorkerRestorePlacementProof;
}

/** Off-Main verified and pre-sorted tar stream plan for `workspace.backup-download`. */
export interface FileWorkerBackupDownloadPlan {
  readonly streamId: string;
  readonly orderedDirs: readonly { readonly path: string; readonly mode: number }[];
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly mode: number;
  }[];
}

/** One bounded chunk read and verified off-Main for `workspace.backup-download`. */
export interface FileWorkerBackupDownloadChunkResult {
  readonly chunk: Uint8Array;
  readonly done: boolean;
}

/**
 * Typed restored Workspace S2 SQLite configuration read strictly off-Main under restore freeze
 * (`537b87c3`). Carries only the validated configuration documents needed by
 * `RuntimeConfigManager.reloadRecoveredWorkspaceFromSql`, with zero raw database bytes on Main.
 */
export interface FileWorkerRestoredWorkspaceSqlConfigResult {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly generation: number;
  readonly workspaceSettings: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly document: WorkspaceSettingsConfigV2;
  };
  readonly workspaceDataSources: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly document: WorkspaceDataSourcesConfigV2;
  } | null;
  readonly workspaceMcpCatalog: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly catalog: WorkspaceMcpServerCatalog;
    readonly entryIdentities: ReadonlyMap<
      string,
      Pick<
        ResourceCatalogDocument['mcp']['entries'][number],
        'availability' | 'currentVersionDigest'
      > & { bindingRevision: number | null }
    >;
  } | null;
}

/** What the closure of a Workspace takes from Core, and what identifies it. */
export interface FileWorkerSealClosureInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly originalOwnerUserId: string;
  readonly sourceRegistryRevision: number;
  readonly sourceGeneration: number;
  readonly closureId: string;
  readonly cutoffTimestamp: string;
  readonly recoveryBackupId: string;
  readonly recoveryBackupManifestDigest: string;
  readonly core: WorkspaceClosureCoreRecords;
}

/** A Workspace that Core deleted, and what has to be whole before Core removes the rest of it. */
export type DeletedWorkspace =
  | {
      readonly edge: 'W8';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly retiredGeneration: number;
      readonly finalBackupId: string;
      readonly finalManifestDigest: string;
      readonly closureId: string;
      readonly closureDigest: string;
    }
  /** Its creation failed, so it never had content or a copy. */
  | { readonly edge: 'W3'; readonly dataRoot: string; readonly workspaceId: string };

/** It is gone when Core has recorded that nothing of it is left at its place. */
export type FileWorkerDeletedWorkspace = DeletedWorkspace & { readonly isGone: boolean };

/** Result of off-Main Workspace export verification before archive streaming. */
export interface FileWorkerWorkspaceExportVerifyResult {
  readonly manifest: WorkspaceExportManifest;
  readonly manifestByteLength: number;
  readonly manifestDigest: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly checkedFiles: readonly string[];
  readonly deploymentId: string;
  readonly predecessorDeploymentId?: string | undefined;
}

export const workspaceFiles = defineOwnerFileOperations<typeof workspaceFileHandlers>({
  'copy-workspace-for-export': true,
  'measure-workspace-export': false,
  'write-workspace-export': true,
  'open-workspace-export': true,
  'remove-staged-workspace-export': true,
  'list-staged-workspace-exports': false,
  'estimate-workspace-backup': false,
  'capture-workspace-backup': true,
  'list-workspace-backups': false,
  'remove-workspace-backup': true,
  'capture-data-root': true,
  'seal-data-root-backup': true,
  'verify-data-root-backup': false,
  'read-workspace-restore-copy': false,
  'read-closed-workspace-inventory': false,
  'find-workspace-damage': false,
  'keep-workspace-as-found': true,
  'verify-workspace-backup': false,
  'stage-workspace-restore-tree': true,
  'swap-workspace-restore-roots': true,
  'inspect-and-reverse-workspace-restore': true,
  'verify-kept-workspace': true,
  'retire-workspace-restore-slot': true,
  'scan-workspace-restore-slots': false,
  'list-workspace-restore-slots': false,
  'verify-placed-workspace-restore': false,
  'find-unsupported-workspace-record': false,
  'read-restored-workspace-sql-config': false,
  'prepare-backup-download-stream': false,
  'read-backup-download-chunk': false,
  'close-backup-download-stream': false,
  'remove-unused-deletion-copies': true,
  'seal-workspace-deletion-closure': true,
  'remove-deleted-workspace': true,
  'inspect-data-root-backup-posture': false,
  'inspect-workspace-backup-posture': false,
});
