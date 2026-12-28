import type {
  AgentEnvironmentPackage,
  ResourceCatalogDocument,
  WorkspaceDataSourcesConfigV2,
  WorkspaceExportManifest,
  WorkspaceMcpServerCatalog,
  WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
} from '@openkit/protocol/retained';
import type {
  ConfigDeleteInput,
  ConfigListInput,
  ConfigReadInput,
  ConfigReadTreeInput,
  ConfigSaveInput,
  RawWorkspaceConfigFiles,
} from '../config/runtime-config-file-ops.js';
import type {
  MatchedExcerptMessage,
  MatchedToolMessage,
} from '../history/history-message-search.js';
import type { FileBackedEntry } from '../history/history-records.js';
import type { WorkSources } from '../history/source-lineage-read.js';
import type {
  KnowledgePackageFile,
  KnowledgePackageLimits,
  KnowledgePackageMetadata,
} from '../knowledge/knowledge-package/format.js';
import type { KnowledgePackageContent } from '../knowledge/knowledge-package-remint.js';
import type { NotebookCommitMetadata } from '../knowledge/notebook.js';
import type { NotebookPageEdits } from '../knowledge/notebook-edit.js';
import type { NotebookErrorCode } from '../knowledge/notebook-error.js';
import type { NotebookComparison, NotebookIdentity } from '../knowledge/notebook-origins.js';
import type {
  KnowledgeConformance,
  KnowledgeValidationError,
  OkfDocument,
} from '../knowledge/okf.js';
import type { PolicyRestoreLoss, PolicyRestorePlan } from '../policy/policy-revision-sql.js';
import type { SerializedAepSnapshotRecord } from '../runtime/aep-snapshot-worker-ops.js';
import type { ReadTranscriptInput } from '../runtime/worker-transcript-reading.js';
import type { VaultStep } from '../vault/vault-steps.js';
import type { SealDataRootBackupInput } from '../workspace/data-root-backup.js';
import type { CaptureDataRootInput } from '../workspace/data-root-capture.js';
import type {
  ServerWorkspaceBackupManifest,
  ServerWorkspaceBackupPurpose,
  ServerWorkspaceBackupRequestBinding,
} from '../workspace/workspace-backup-bundle.js';
import type { WorkspaceClosureCoreRecords } from '../workspace/workspace-deletion-evidence.js';
import type {
  ClosedWorkspaceInput,
  RestoreCopyInput,
  RestoreServerAuthority,
} from '../workspace/workspace-restore-inventory.js';
import type { ContentOwner } from './content-body.js';
import type { WorkspaceSettingsEdit } from './workspace-settings-file.js';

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

/**
 * Closed typed request/reply envelope for the shared off-Main file worker thread.
 *
 * File, config, hashing, directory-sync, Knowledge-body search, and notebook list parse
 * run on this worker so the Main event loop never executes synchronous filesystem or
 * heavy body-scanning work.
 */
export type FileWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'write-atomic';
      readonly path: string;
      readonly bytes: Uint8Array;
      /** Refuses with `conflict` when the file exists already, and leaves it as it is. */
      readonly createOnly?: boolean | undefined;
      readonly createDirs?: boolean | undefined;
      readonly dirSync?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'write-content-verified';
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly expectedDigest: string;
      readonly createDirs?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-verified';
      readonly root: string;
      readonly relativePath: string;
      readonly expectedByteLength?: number | undefined;
      readonly expectedDigest?: string | undefined;
      readonly maxBytes?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-text';
      readonly path: string;
      readonly optional?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'exists';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'sync-tree';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'ensure-workspace-kb-config';
      readonly workspaceRoot: string;
      readonly workspaceId: string;
      /** Reuse a carried-over mask's Knowledge Base ID when restoring a pre-notebook backup. */
      readonly preferredKnowledgeBaseId?: string | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'search-knowledge-pages';
      readonly repoPath: string;
      readonly revision: string;
      readonly query: string;
      readonly identity: NotebookIdentity;
    }
  | {
      readonly id: number;
      readonly kind: 'list-notebook-pages';
      readonly repoPath: string;
      readonly revision: string;
      readonly identity: NotebookIdentity;
    }
  | {
      readonly id: number;
      readonly kind: 'list-notebook-page-origins';
      readonly repoPath: string;
      readonly revision: string;
      readonly identity: NotebookIdentity;
    }
  | {
      readonly id: number;
      readonly kind: 'read-pinned-notebook-page';
      readonly repoPath: string;
      readonly revision: string;
      readonly identity: NotebookIdentity;
      readonly objectId: string;
      readonly contentDigest: string;
    }
  | {
      readonly id: number;
      readonly kind: 'read-notebook-origins';
      readonly repoPath: string;
      readonly identity: NotebookIdentity;
      readonly comparisons: readonly NotebookComparison[];
    }
  | {
      readonly id: number;
      readonly kind: 'read-notebook-pages';
      readonly repoPath: string;
      readonly revision: string;
      readonly ownerKind: KnowledgeOwnerScope['kind'];
      readonly ownerScope?: KnowledgeOwnerScope | undefined;
      readonly scopeSchemaText: string;
      readonly paths?: readonly string[] | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'parse-scope-schema';
      readonly scopeSchemaText: string;
    }
  | ({ readonly id: number; readonly kind: 'attribute-notebook-pages' } & NotebookPageEdits)
  | {
      readonly id: number;
      readonly kind: 'validate-notebook-candidate';
      readonly checkCredentials?: true;
      readonly ownerScope: KnowledgeOwnerScope;
      readonly pageScopeId?: string;
      readonly baseFiles: Readonly<Record<string, string>>;
      readonly candidateFiles: Readonly<Record<string, string>>;
      readonly scopeSchemaText: string;
      readonly registeredSources: Readonly<Record<string, string | null>>;
      readonly resolvedReferences: Readonly<Record<string, readonly string[]>>;
      readonly suppressedPageIds?: readonly string[];
    }
  | {
      readonly id: number;
      readonly kind: 'validate-memory-candidate';
      readonly userId: string;
      readonly pageScopeId: string;
      readonly baseFiles: Readonly<Record<string, string>>;
      readonly candidateFiles: Readonly<Record<string, string>>;
      readonly scopeSchemaText: string;
      /** Digest of each Source that this memory registers. Pages may cite only these. */
      readonly sourceDigests: ReadonlyMap<string, string>;
      /** Verified personal-conversation Item ids this candidate may cite as `item:<id>`. */
      readonly allowedItemIds?: readonly string[] | undefined;
      readonly suppressedPageIds?: readonly string[] | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'compute-suppression-impact';
      readonly action: 'memory.forget' | 'knowledge.notebook.mask' | 'knowledge.server.mask';
      readonly pageId: string;
      readonly lastRevision: string;
      readonly pageDigest: string;
      readonly files: Readonly<Record<string, string>>;
      readonly pageScopeId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'remint-knowledge-package';
      readonly content: KnowledgePackageContent;
    }
  | {
      readonly id: number;
      readonly kind: 'config-list';
      readonly input: ConfigListInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-read';
      readonly input: ConfigReadInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-read-tree';
      readonly input: ConfigReadTreeInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-save';
      readonly input: ConfigSaveInput;
    }
  | {
      readonly id: number;
      readonly kind: 'config-delete';
      readonly input: ConfigDeleteInput;
    }
  | {
      readonly id: number;
      readonly kind: 'append-text-durable';
      readonly parentDir: string;
      readonly dir: string;
      readonly fileName: string;
      readonly text: string;
    }
  | {
      readonly id: number;
      readonly kind: 'read-jsonl-dir';
      readonly parentDir: string;
      readonly dir: string;
      readonly filePattern: string;
    }
  | {
      readonly id: number;
      readonly kind: 'user-kb-config';
      readonly configPath: string;
      readonly memoryRoot: string;
      readonly ensure: boolean;
    }
  | {
      readonly id: number;
      readonly kind: 'read-workspace-knowledge-mounts';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'dir-is-empty';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'assert-canonical-dirs';
      readonly paths: readonly string[];
    }
  | {
      readonly id: number;
      readonly kind: 'measure-derived-tree';
      readonly root: string;
      /** Creates the root when it is missing. */
      readonly ensure: boolean;
      /** The count stops as soon as it is above this number. */
      readonly stopAfterBytes: number;
    }
  | {
      readonly id: number;
      readonly kind: 'write-derived-text';
      readonly directory: string;
      readonly name: string;
      readonly text: string;
      readonly byteLength: number;
      readonly contentDigest: string;
      /** The write stops when the clock is past this time. */
      readonly deadlineAt: number;
    }
  | {
      readonly id: number;
      readonly kind: 'write-derived-texts';
      readonly directory: string;
      readonly files: readonly FileWorkerDerivedTextInput[];
      /** The batch stops when the clock is past this time. */
      readonly deadlineAt: number;
    }
  | {
      readonly id: number;
      readonly kind: 'remove-derived-tree';
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly kind: 'measure-files';
      readonly paths: readonly string[];
    }
  | {
      readonly id: number;
      readonly kind: 'install-package-files';
      readonly workspaceRoot: string;
      readonly files: readonly {
        readonly relativePath: string;
        readonly sourcePath: string;
        readonly expectedByteLength: number;
        readonly expectedDigest: string;
      }[];
    }
  | {
      readonly id: number;
      readonly kind: 'remove-package-files';
      readonly copied: readonly string[];
      readonly createdDirectories: readonly string[];
    }
  | {
      readonly id: number;
      readonly kind: 'exec-notebook-git';
      readonly repositoryPath: string;
      readonly args: readonly string[];
      readonly input?: string | undefined;
      readonly author: string;
      readonly maxBuffer: number;
      readonly mutating: boolean;
    }
  | {
      readonly id: number;
      readonly kind: 'find-notebook-introducing-commits';
      readonly repositoryPath: string;
      readonly revision: string;
      readonly expectedBlobs: Readonly<Record<string, string>>;
    }
  | {
      readonly id: number;
      readonly kind: 'write-knowledge-package-format';
      readonly directory: string;
      readonly limits: KnowledgePackageLimits;
      readonly metadata: KnowledgePackageMetadata;
      readonly inlineFiles: readonly {
        readonly path: string;
        readonly content: string;
      }[];
      readonly rawFiles: readonly KnowledgePackageFile[];
      readonly canonicalDirs: readonly string[];
    }
  | {
      readonly id: number;
      readonly kind: 'verify-knowledge-package-format';
      readonly directory: string;
      readonly limits: KnowledgePackageLimits;
    }
  | ({
      readonly id: number;
      readonly kind: 'copy-workspace-for-export';
      readonly sourceGeneration: number;
      readonly maxAllowedBytes: number;
    } & FileWorkerExportPlace)
  | ({
      readonly id: number;
      readonly kind: 'measure-workspace-export';
    } & FileWorkerWriteExportInput)
  | ({
      readonly id: number;
      readonly kind: 'write-workspace-export';
      readonly maxAllowedBytes: number;
    } & FileWorkerWriteExportInput)
  | ({
      readonly id: number;
      readonly kind: 'open-workspace-export' | 'remove-staged-workspace-export';
    } & FileWorkerExportPlace)
  | {
      readonly id: number;
      readonly kind: 'list-staged-workspace-exports';
      readonly dataRoot: string;
      readonly workspaceId?: string | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'estimate-workspace-backup';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly sourceGeneration: number;
    }
  | {
      readonly id: number;
      readonly kind: 'capture-workspace-backup';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly sourceGeneration: number;
      readonly capturedRevision: number;
      readonly purpose: ServerWorkspaceBackupPurpose;
      readonly request: ServerWorkspaceBackupRequestBinding | null;
      readonly knowledgeBaseIds?: readonly string[] | undefined;
      readonly omittedVolumes?: readonly string[] | undefined;
      readonly createdAt: string;
      readonly expectedWorkerLossDigest?: string | null | undefined;
      readonly maxAllowedBytes?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'list-workspace-backups';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'remove-workspace-backup';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
    }
  | ({ readonly id: number; readonly kind: 'capture-data-root' } & CaptureDataRootInput)
  | ({ readonly id: number; readonly kind: 'seal-data-root-backup' } & SealDataRootBackupInput)
  | {
      readonly id: number;
      readonly kind: 'verify-data-root-backup';
      readonly backupRoot: string;
    }
  | {
      readonly id: number;
      readonly kind: 'read-workspace-restore-copy';
      readonly input: RestoreCopyInput;
    }
  | {
      readonly id: number;
      readonly kind: 'read-closed-workspace-inventory';
      readonly input: ClosedWorkspaceInput;
    }
  | {
      readonly id: number;
      readonly kind: 'find-workspace-damage';
      readonly includeWorkerLoss?: boolean;
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly sourceGeneration: number;
    }
  | ({
      readonly id: number;
      readonly kind: 'keep-workspace-as-found';
    } & FileWorkerKeepAsFoundInput)
  | {
      readonly id: number;
      readonly kind: 'verify-workspace-backup';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
      readonly expectedSourceGeneration?: number | undefined;
      readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'stage-workspace-restore-tree';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly w7Revision: number;
      readonly previousGeneration: number;
      readonly nextGeneration: number;
      readonly ownerUserId: string;
      readonly server: RestoreServerAuthority;
      readonly accessChangesDigest: string | undefined;
      /** Checks that the replaced live Workspace failed; empty when healthy. */
      readonly failedChecks: readonly string[];
      readonly restoredBy: { readonly userId: string; readonly requestId: string };
      readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
      /** A refusal of Channels that the running Core holds and the present file does not have yet. */
      readonly channelsBlocked: boolean;
      readonly maxAllowedBytes?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'swap-workspace-restore-roots';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly w7Revision: number;
      readonly previousGeneration: number;
      readonly nextGeneration: number;
    }
  | {
      readonly id: number;
      readonly kind: 'inspect-and-reverse-workspace-restore';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly w7Revision: number;
      readonly predecessorGeneration: number;
      readonly candidateGeneration: number;
      readonly inspectOnly?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'verify-kept-workspace';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly kept: FileWorkerKeptWorkspace;
    }
  | ({
      readonly id: number;
      readonly kind: 'retire-workspace-restore-slot';
    } & FileWorkerRetireRestoreSlotInput)
  | {
      readonly id: number;
      readonly kind: 'list-workspace-restore-slots';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'scan-workspace-restore-slots';
      readonly dataRoot: string;
    }
  | {
      readonly id: number;
      readonly kind: 'verify-placed-workspace-restore';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly w7Revision: number;
      readonly predecessorGeneration: number;
      readonly nextGeneration: number;
      readonly expectedManifestDigest: string;
      readonly expectedInventoryDigest: string;
      readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
    }
  | {
      readonly id: number;
      readonly kind: 'find-unsupported-workspace-record';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'read-workspace-config-files';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly rootDir?: string | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-restored-workspace-sql-config';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly generation: number;
    }
  | {
      readonly id: number;
      readonly kind: 'prepare-backup-download-stream';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly backupId: string;
      readonly streamId?: string | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-backup-download-chunk';
      readonly streamId: string;
      readonly fileIndex: number;
      readonly maxBytes: number;
    }
  | {
      readonly id: number;
      readonly kind: 'close-backup-download-stream';
      readonly streamId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'record-aep-snapshot';
      readonly workspaceId: string;
      readonly databasePath: string;
      readonly environmentPackage: AgentEnvironmentPackage;
      readonly createdAt: string;
    }
  | {
      readonly id: number;
      readonly kind: 'find-aep-snapshot';
      readonly workspaceId: string;
      readonly databasePath: string;
      readonly launchId: string;
      readonly snapshotId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'list-aep-snapshots';
      readonly workspaceId: string;
      readonly databasePath: string;
      readonly threadIds?: readonly string[] | undefined;
      readonly turnId?: string | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read-aep-snapshot-by-id';
      readonly workspaceId: string;
      readonly databasePath: string;
      readonly threadIds?: readonly string[] | undefined;
      readonly snapshotId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'sync-workspace-config';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly edit: WorkspaceSettingsEdit;
      readonly expectedBaseDigest: string;
    }
  | {
      readonly id: number;
      readonly kind: 'remove-unused-deletion-copies';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly registryRevision: number;
    }
  | ({
      readonly id: number;
      readonly kind: 'seal-workspace-deletion-closure';
    } & FileWorkerSealClosureInput)
  | ({
      readonly id: number;
      readonly kind: 'remove-deleted-workspace';
    } & FileWorkerDeletedWorkspace)
  | {
      readonly id: number;
      readonly kind: 'read-worker-transcript';
      readonly transcript: ReadTranscriptInput;
    }
  | {
      readonly id: number;
      readonly kind: 'inspect-data-root-backup-posture';
      readonly dataRoot: string;
      readonly deploymentId: string;
    }
  | {
      readonly id: number;
      readonly kind: 'inspect-workspace-backup-posture';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | { readonly id: number; readonly kind: 'vault'; readonly step: VaultStep }
  | {
      readonly id: number;
      readonly kind: 'match-history-items';
      readonly dataRoot: string;
      readonly owner: ContentOwner;
      readonly query: string;
      readonly entries: readonly FileBackedEntry[];
      readonly projection: 'excerpt' | 'tool';
      readonly excludeTurnId?: string | undefined;
      readonly maxTextBytes?: number | undefined;
      readonly limit?: number | undefined;
    };

/** One file-backed message matched and projected inside the file worker. */
export type FileWorkerMatchedHistoryItem =
  | {
      readonly index: number;
      readonly kind: 'excerpt';
      readonly match: MatchedExcerptMessage;
    }
  | {
      readonly index: number;
      readonly kind: 'tool';
      readonly match: MatchedToolMessage;
    };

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

/** Result of post-commit CAS projection of a Workspace rename into `workspace.jsonc`. */
export type FileWorkerSyncWorkspaceConfigResult =
  | { readonly synced: true; readonly changed: boolean }
  | { readonly synced: false; readonly reason: 'base-changed' };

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

export type { RawWorkspaceConfigFiles, SerializedAepSnapshotRecord };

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

/** Result of off-Main Knowledge package original installation (always includes partial tracking). */
export interface FileWorkerInstallPackageFilesResult {
  readonly ok: boolean;
  readonly copied: readonly string[];
  readonly createdDirectories: readonly string[];
  readonly totalBytesWritten: number;
  readonly code?: FileWorkerErrorCode | undefined;
  readonly message?: string | undefined;
}

/** One searchable Knowledge page projected strictly inside the file worker (no page body on Main). */
export interface FileWorkerKnowledgeSearchMatch {
  readonly id: string;
  readonly title: string;
  readonly matched: boolean;
  readonly origins: WorkSources;
}

/** Cooperative cancellation signal sent from Main to abort an in-flight worker task. */
export interface FileWorkerCancelMessage {
  readonly kind: 'cancel-task';
  readonly targetId: number;
}

/** Messages accepted by the shared off-Main file worker. */
export type FileWorkerMessage = FileWorkerRequest | FileWorkerCancelMessage;

/** The validation of one notebook candidate, done inside the file worker. */
export interface FileWorkerNotebookValidation {
  /** Present only for a valid candidate that requested a credential check. */
  readonly reviewRequired?: boolean;
  readonly changedPaths: readonly string[];
  readonly removedPaths: readonly string[];
  readonly sourceReferences: readonly string[];
  readonly errors: readonly {
    readonly pageId: string;
    readonly code: string;
    readonly target?: string;
  }[];
  readonly diagnosticsTruncated: boolean;
}

/** Off-Main suppression impact analysis (citing pages, navigation rewrites, confirmation digest). */
export interface FileWorkerSuppressionImpact {
  readonly action: 'memory.forget' | 'knowledge.notebook.mask' | 'knowledge.server.mask';
  readonly affected: {
    readonly citingPageIds: readonly string[];
    readonly overviewEntriesRemoved: number;
    readonly logEntriesRemoved: number;
  };
  readonly notice: string;
  readonly confirmationDigest: string;
  readonly navigationChanges: Readonly<Record<string, string>>;
}

/** Content that its owner refuses. The asking thread throws the same Notebook error. */
export interface FileWorkerNotebookRefusal {
  readonly refused: NotebookErrorCode;
}

/** One stored notebook page, parsed and hashed inside the file worker. */
export interface FileWorkerStoredNotebookPage {
  readonly id: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly document: OkfDocument | null;
  readonly sensitivity: string | null;
  readonly isSensitive: boolean;
  readonly sourceReferences: readonly string[];
  readonly textRanges: readonly { readonly start: number; readonly end: number }[];
  readonly conformance: KnowledgeConformance;
  readonly validationErrors: readonly KnowledgeValidationError[];
}

/** The pages of one notebook revision, read inside the file worker. */
export interface FileWorkerStoredNotebook {
  readonly pages: readonly FileWorkerStoredNotebookPage[];
  readonly pointerTexts: Readonly<Record<string, string>>;
  readonly metadata: NotebookCommitMetadata;
  readonly navigationIds: readonly string[];
  /** Present and false when selected paths violated notebook file limits or path rules. */
  readonly filesValid?: boolean | undefined;
}

/** The paths of one published revision and the work each page came from. The bytes stay in the worker. */
export interface FileWorkerNotebookPageOrigin {
  readonly path: string;
  readonly origins: WorkSources;
}

/** One page whose stored digest matches a pin, or nothing when no revision of that page does. */
export interface FileWorkerPinnedNotebookPage {
  readonly content: string | null;
  readonly origins: WorkSources | null;
}

/** One listed notebook page, parsed and hashed inside the file worker. */
export interface FileWorkerNotebookListPage {
  readonly id: string;
  readonly path: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly updatedAt: string | null;
  /** The work that the page came from. It decides who may see the page and is never shown. */
  readonly origins: WorkSources;
}

/** One derived text entry written into a temporary transport directory. */
export interface FileWorkerDerivedTextInput {
  readonly name: string;
  readonly text: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Per-entry outcome for batched derived-text writes; capacity or deadline degrades one entry only. */
export type FileWorkerDerivedTextOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'storage_capacity_unavailable' };

export type FileWorkerErrorCode =
  | 'restore_choice_changed'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'idempotency_key_conflict'
  | 'recovery_required'
  | 'storage_capacity_unavailable'
  | 'io_error';

export type FileWorkerReply =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: FileWorkerErrorCode;
      readonly message: string;
    };
