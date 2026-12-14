import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  parseWorkspaceDataSourceCatalog,
  parseWorkspaceExportManifest,
  parseWorkspacePolicyDocument,
  type RequiredFeatureId,
  WORKSPACE_EXPORT_FORMAT_VERSION,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
  type WorkspaceExportManifest,
} from '@openkit/config-schema';
import {
  type ArtifactVersionRecord,
  compareCodeUnits,
  type ItemSchema,
  KnowledgeNotebookPageSchema,
  readRetainedV1,
  ThreadSchema,
  type TurnSchema,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { copyPortableOriginalFile } from '@openkit/storage';
import { z } from 'zod';
import type { ResolvedAgentSetupRecord } from '../agents/setup-ledger.js';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  emptyPortableAgentResourceCatalog,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
  type WorkspaceCatalogExportProjection,
} from '../catalog/catalog-portability.js';
import { parseJsoncObject } from '../config/jsonc.js';
import type { WorkspaceNotebookSelection } from '../knowledge/notebook-workspace-selection.js';
import { exportWorkspaceSources } from '../knowledge/source-workspace-portability.js';
import { artifactReferenceItemId } from '../lib/artifact-reference-id.js';
import { assertPortableResourcePolicy } from '../policy/resource-policy-portability.js';
import { retainPermissionDecision } from '../policy/retained-records-v1.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import {
  assertWorkspaceDeletionRecoveryExportAuthority,
  type WorkspaceDeletionRecoveryExportContext,
} from '../workspace-deletion-request.js';
import {
  artifactVersionRecordPath,
  readArtifactVersionRecord,
} from './artifacts/artifact-version-records.js';
import { artifactFilePayloadPath } from './artifacts/file-records.js';
import { reserveCanonicalFileWrite, writeFileAtomic } from './canonical-write-capacity.js';
import {
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
  type RecurringPortableHistory,
  readRecurringPortableFiles,
  readRecurringPortableHistory,
} from './recurring-portable-history.js';
import {
  StoredTurnSnapshotV1Schema,
  THREAD_REQUIRED_FEATURES,
  ThreadRequiredFeaturesV1Schema,
} from './retained-work-events-v1.js';
import { StoredItemPayloadV1Schema } from './retained-work-items-v1.js';
import { StoredTurnPayloadV1Shape } from './retained-work-metadata-v1.js';
import {
  assertReapObservationPrefix,
  NATIVE_OBSERVATION_BYTES,
  type ObservationTruncation,
  ObservationTruncationSchema,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from './work-observation-collection.js';
import {
  isSupportedWorkObservationType,
  parseWorkObservationRecord,
  type WorkObservationRecord,
} from './work-observations.js';
import { assertWorkspaceArchiveFilePath } from './workspace-archive.js';
import {
  artifactContentFileName,
  assertSafeWorkspacePathSegment,
  type CaptureCoverageBinding,
  CaptureCoverageBindingSchema,
  listUnresolvedUserInputRequestItemIds,
  measureCanonicalFile,
  parseCanonicalWorkspaceHistory,
  projectWorkspaceSystemRecord,
  readCanonicalFile,
  readCanonicalTextFile,
  turnFilePayloadPath,
  verifyTurnFileInputs,
} from './workspace-file-records.js';
import {
  parseWorkspaceRetrievalTraceFile,
  type WorkspacePortableFileState,
  writeWorkspacePortableExportState,
} from './workspace-portable-file-state.js';

/** File name for the root workspace export manifest. */
export const WORKSPACE_EXPORT_MANIFEST_FILE = 'openkit-workspace-export.json';

/** Retired record paths rejected by the current workspace export format. */
export const UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS = [
  'records/injection-plans.jsonl',
  'records/injection-receipts.jsonl',
  'catalog/catalog.json',
  'records/knowledge-retrieval-traces.jsonl',
  'records/knowledge-observations.jsonl',
  'records/knowledge-claims.jsonl',
  'records/knowledge-conflicts.jsonl',
  'records/knowledge-proposals.jsonl',
  'records/knowledge-proposal-reviews.jsonl',
  'records/workspace.json',
  'workspace.json',
  'workspace-files/workspace.json',
] as const;

/** Workspace SQLite tables with a row family in the logical export. */
export const WORKSPACE_EXPORT_PORTABLE_WORKSPACE_SQLITE_TABLES = [
  'control_workspaces',
  'control_threads',
  'control_turns',
  'control_product_entries',
  'control_work_observations',
  'knowledge_notebook_heads',
  'knowledge_notebook_proposals',
  'goals',
  'goal_cards',
  'goal_plan_versions',
  'goal_card_tasks',
  'artifact_reviews',
  'artifact_version_heads',
  'evaluation_candidate_sets',
  'audit_events',
  'backend_workspace_handles',
  'capability_calls',
  'evidence_bundles',
  'generative_presentations',
  'mcp_tool_schema_snapshots',
  'permission_decisions',
  'recurring_occurrences',
  'recurring_schedules',
  'resolved_agent_setups',
  'runtime_evidence',
  'usage_records',
  'vault_grants',
  'vault_references',
  'vault_use_records',
  'worker_output_manifests',
  'workspace_apply_plans',
  'worker_turn_checkpoints',
  'workspace_apply_results',
  'workspace_change_sets',
  'workspace_input_snapshots',
  'workspace_materialization_records',
  'workspace_quarantine_records',
  'workspace_reconciliation_records',
  'staged_workspace_reviews',
  'thread_material_bindings',
  'workspace_material_revisions',
  'workspace_materials',
] as const;

/** Workspace SQLite tables intentionally excluded from the logical export. */
export const WORKSPACE_EXPORT_NON_PORTABLE_WORKSPACE_SQLITE_TABLES = [
  {
    table: 'idempotency_requests',
    reason: 'short-lived request replay state is local to the source workspace',
  },
  {
    table: 'receipt_prune_horizon',
    reason: 'receipt pruning horizon is local to the source workspace',
  },
  {
    table: 'pending_requests',
    reason:
      'pending-request lifecycle stays in the workspace database and has no portable export family',
  },
  {
    table: 'workspace_filesystem_staging_roots',
    reason: 'host-local apply staging paths are not portable export history',
  },
  {
    table: 'workspace_snapshot_collections',
    reason:
      'exact collection replay and private candidate bytes belong to the source storage attachment',
  },
  {
    table: 'workspace_snapshot_cursors',
    reason:
      'accepted snapshot and capture cursor require the source storage attachment and private scan store',
  },
  {
    table: 'workspace_capture_records',
    reason:
      'capture lifecycle belongs to Workspace backup coordination, not portable Workspace product history',
  },
  {
    table: 'control_executions',
    reason:
      'non-portable execution control state; operational backup and MOVE retain Workspace database bytes',
  },
  {
    table: 'control_execution_steps',
    reason:
      'non-portable execution control state; operational backup and MOVE retain Workspace database bytes',
  },
  {
    table: 'lifecycle_original_commits',
    reason: 'original lifecycle decisions and replay receipts belong to the source Workspace',
  },
  {
    table: 'workspace_invitations',
    reason: 'invitations address existing accounts on the source deployment',
  },
  {
    table: 'workspace_members',
    reason: 'membership records bind access to accounts on the source deployment',
  },
  {
    table: 'workspace_work_inputs',
    reason:
      'original scheduler input bytes are retained in operational backup and MOVE as Workspace database state',
  },
] as const;

/** Input for offline workspace export verification. */
export interface VerifyWorkspaceExportTreeInput {
  /** Export root directory to verify. */
  exportRoot: string;
  /** Required-feature ids supported by the verifier. */
  supportedFeatures?: readonly string[];
}

/** Result returned by offline workspace export verification. */
export interface VerifiedWorkspaceExportTree {
  /** Parsed export manifest. */
  manifest: WorkspaceExportManifest;
  /** Exact manifest text parsed by this verification. */
  manifestText: string;
  /** Inventory files whose bytes and digests were checked. */
  checkedFiles: string[];
  /** Exact inventory file contents consumed by import after this verification. */
  fileContents: ReadonlyMap<string, string>;
  /** Exact restricted original bytes, kept separate from canonical UTF-8 records. */
  binaryFileContents: ReadonlyMap<string, Uint8Array>;
  /** Verified original payload paths for Artifacts, Sources, Turn inputs and Context Packages; never loaded into UTF-8 or binary body maps. */
  artifactPayloadFiles: ReadonlyMap<string, string>;
  /** Digest of the exact manifest bytes parsed by this verification. */
  manifestDigest: string;
}

/** Input for writing one workspace export tree. */
export interface WriteWorkspaceExportTreeInput {
  /** Current source root required when canonical Artifacts own file-backed originals. */
  sourceWorkspaceRoot?: string;
  /** Exact SQL selection supplied by the same admitted source snapshot owner. */
  sourceNotebookSelection?: WorkspaceNotebookSelection;
  /** Exact internal deletion owner, revalidated before preserving private history. */
  deletionRecoveryContext?: WorkspaceDeletionRecoveryExportContext;
  /** Export root directory to populate. */
  exportRoot: string;
  /** Stable export record id. */
  exportId: string;
  /** Source deployment id recorded in the manifest lineage. */
  sourceDeploymentId: string;
  /** Export creation timestamp. */
  createdAt: string;
  /** Workspace record to export. */
  workspace: { id: string; [key: string]: unknown };
  /** Thread records to export. */
  threads: readonly unknown[];
  /** Turn records to export. */
  turns: readonly unknown[];
  /** Knowledge records to export. */
  knowledge: readonly unknown[];
  /** Full append-order item revision history to export. */
  itemRevisions: readonly unknown[];
  /** Artifacts to export with metadata and content kept in separate files. */
  artifacts: readonly unknown[];
  /** Artifact review decisions to export. */
  artifactReviews: readonly unknown[];
  /** Raw Workspace-owned candidate membership and its attributable judgement history. */
  evaluationCandidateSets?: readonly unknown[];
  /** Raw Thread-to-Material binding owners including private request proof. */
  threadMaterialBindings: readonly unknown[];
  /** Raw immutable Material revision owners including private request proof. */
  workspaceMaterialRevisions: readonly unknown[];
  /** Raw Workspace Material owners including private request proof. */
  workspaceMaterials: readonly unknown[];
  /** Retained turn event logs keyed by turn id. */
  turnEvents: readonly (readonly [string, readonly unknown[]])[];
  /** Authoritative workspace files not owned by canonical protocol records. */
  portableFileState?: WorkspacePortableFileState;
  /** Captured inert Core and imported recurrence history, already stripped of local payload paths. */
  recurringHistory?: RecurringPortableHistory;
  /** Current pinned Source metadata used to validate canonical pointer closure. */
  knowledgeSources?: readonly unknown[];
  /** Non-secret workspace vault reference records to export. */
  vaultReferences?: readonly unknown[];
  /** Non-secret workspace vault grant records to export. */
  vaultGrants?: readonly unknown[];
  /** Non-secret injection plan records linked to workspace vault grants. */
  vaultInjectionPlans?: readonly unknown[];
  /** Non-secret injection receipt records linked to exported injection plans. */
  vaultInjectionReceipts?: readonly unknown[];
  /** Non-secret workspace vault use records to export. */
  vaultUseRecords?: readonly unknown[];
  /** Workspace-scoped audit events to export as line-oriented records. */
  auditEvents?: readonly unknown[];
  /** Workspace-scoped capability calls to export as line-oriented records. */
  capabilityCalls?: readonly unknown[];
  /** Workspace-scoped evidence bundles to export as line-oriented records. */
  evidenceBundles?: readonly unknown[];
  /** Committed restricted originals keyed by bundle id and relative evidence path. */
  restrictedEvidenceFiles?: ReadonlyMap<string, Uint8Array>;
  /** Workspace-scoped runtime evidence to export as line-oriented records. */
  runtimeEvidence?: readonly unknown[];
  /** Product-safe normalized runtime provenance indexes keyed by source bundle id. */
  runtimeProvenanceIndexes?: ReadonlyMap<string, string>;
  /** Committed Turn observation JSONL keyed by its owning Turn id. */
  turnObservations?: ReadonlyMap<string, string>;
  turnObservationTruncations?: ReadonlyMap<string, ObservationTruncation>;
  /** Immutable historical capture bindings, separate from public Turn projections. */
  turnCaptureCoverage?: ReadonlyMap<string, CaptureCoverageBinding>;
  /** Workspace-scoped usage records to export as line-oriented records. */
  usageRecords?: readonly unknown[];
  /** Workspace-owned data source catalog to export. */
  dataSourceCatalog?: unknown;
  /** Workspace-scoped Git push records to export as line-oriented records. */
  gitPushRecords?: readonly unknown[];
  /** Resolved agent setup records to export as line-oriented records. */
  resolvedAgentSetups?: readonly unknown[];
  /** Redacted Agent Environment Package snapshots to export as line-oriented records. */
  agentEnvironmentPackageSnapshots?: readonly unknown[];
  /** Workspace repository resources to export as unbound metadata. */
  workspaceRepositories?: readonly unknown[];
  /** Durable workspace sync input snapshots to export as line-oriented records. */
  workspaceInputSnapshots?: readonly unknown[];
  /** Durable workspace sync materialization records to export as line-oriented records. */
  workspaceMaterializationRecords?: readonly unknown[];
  /** Durable workspace sync backend handles to export as line-oriented records. */
  backendWorkspaceHandles?: readonly unknown[];
  /** Durable worker output manifests to export as line-oriented records. */
  workerOutputManifests?: readonly unknown[];
  /** Durable workspace sync change sets to export as line-oriented records. */
  workspaceChangeSets?: readonly unknown[];
  /** Durable staged workspace review rows to export as line-oriented records. */
  stagedWorkspaceReviews?: readonly unknown[];
  /** Durable workspace apply plan rows to export as line-oriented records. */
  workspaceApplyPlans?: readonly unknown[];
  /** Durable workspace apply result rows to export as line-oriented records. */
  workspaceApplyResults?: readonly unknown[];
  /** Durable workspace reconciliation rows to export as line-oriented records. */
  workspaceReconciliationRecords?: readonly unknown[];
  /** Durable workspace quarantine rows to export as line-oriented records. */
  workspaceQuarantineRecords?: readonly unknown[];
  /** Workspace-scoped permission decision rows to export as line-oriented records. */
  permissionDecisions?: readonly unknown[];
  /** Current Goal and Task-terminal records, separate from local Pending Request authority. */
  goalState?: unknown;
  /** Worker checkpoint rows to export as line-oriented records. */
  workerCheckpoints?: readonly unknown[];
  /** MCP tool schema snapshots to export as line-oriented records. */
  mcpToolSchemaSnapshots?: readonly unknown[];
  /** Portable Light App identity rows. */
  lightApps?: readonly unknown[];
  /** Portable Light App definition rows. */
  lightAppDefinitions?: readonly unknown[];
  /** Portable Light App record rows. */
  lightAppRecords?: readonly unknown[];
  /** Portable Generative UI presentation rows. */
  generativePresentations?: readonly unknown[];
  /** Portable Skill/MCP/plugin catalog projection and retained Skill payloads. */
  agentResourceCatalog?: WorkspaceCatalogExportProjection;
}

/**
 * Writes one workspace export tree and verifies the result offline.
 *
 * @param input Workspace records and export destination.
 * @returns Parsed manifest plus checked inventory paths.
 * @throws Error when the written tree fails offline verification.
 */
export function writeWorkspaceExportTree(
  input: WriteWorkspaceExportTreeInput
): VerifiedWorkspaceExportTree {
  if (input.deletionRecoveryContext) {
    if (
      input.deletionRecoveryContext.workspaceId !== input.workspace.id ||
      input.deletionRecoveryContext.exportId !== input.exportId
    ) {
      throw new Error('Workspace deletion recovery export target is inconsistent.');
    }
    assertWorkspaceDeletionRecoveryExportAuthority(input.deletionRecoveryContext);
  }
  const history = parseCanonicalWorkspaceHistory({
    workspace: input.workspace,
    threads: input.threads,
    turns: input.turns,
    itemRevisions: input.itemRevisions,
    artifacts: input.artifacts,
    knowledgeSources: input.knowledgeSources,
    turnEvents: input.turnEvents,
  });
  const recurringHistory = readRecurringPortableHistory(
    input.recurringHistory ?? { schedules: [], occurrences: [], expiredRanges: [] },
    {
      workspaceId: history.workspace.id,
      threadIds: new Set(history.threads.map((thread) => thread.id)),
      turns: new Map(history.turns.map((turn) => [turn.id, turn.threadId])),
    }
  );
  const knowledge = input.knowledge.map((record) => KnowledgeNotebookPageSchema.parse(record));
  const portableFileState = input.portableFileState;
  if (!portableFileState?.workspaceConfig) {
    throw new Error('Workspace export requires config/workspace.jsonc.');
  }
  const workspaceConfig = readRetainedV1(
    parseJsoncObject(portableFileState.workspaceConfig, 'config/workspace.jsonc'),
    (record) => WorkspaceConfigSchema.parse(record)
  );
  const resourcePolicy = parseWorkspacePolicyDocument(
    history.workspace.id,
    workspaceConfig.workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT
  );
  assertPortableResourcePolicy(resourcePolicy, history.threads);
  if (workspaceConfig.workspace.name !== history.workspace.name) {
    throw new Error('Workspace config name does not match the public Workspace projection.');
  }
  const unresolvedUserInputRequestIds = listUnresolvedUserInputRequestItemIds(
    history.itemRevisions
  );

  if (unresolvedUserInputRequestIds.length > 0) {
    throw new Error(
      `Workspace export is blocked by unresolved user-input-request Items: ${unresolvedUserInputRequestIds.join(', ')}.`
    );
  }

  for (const artifact of history.artifacts) {
    assertSafeWorkspacePathSegment(artifact.id, 'Artifact id');
  }
  for (const source of history.knowledgeSources) {
    assertSafeWorkspacePathSegment(source.id, 'Knowledge source id');
  }

  const rootMetadata = lstatSync(input.exportRoot, { throwIfNoEntry: false });
  if (rootMetadata) {
    throw new Error(`Export root must not already exist: ${input.exportRoot}`);
  }
  const parent = dirname(input.exportRoot);
  const parentMetadata = lstatSync(parent, { throwIfNoEntry: false });
  if (!parentMetadata || parentMetadata.isSymbolicLink() || !parentMetadata.isDirectory()) {
    throw new Error(`Export root parent must be a real directory: ${parent}`);
  }
  mkdirSync(input.exportRoot);
  const publishedObservationBundles = new Set<string>();

  try {
    const recordsRoot = join(input.exportRoot, 'records');

    mkdirSync(recordsRoot, { recursive: true });
    for (const [family, path] of Object.entries(RECURRING_PORTABLE_PATHS)) {
      writeJsonl(
        join(input.exportRoot, path),
        recurringHistory[family as keyof typeof RECURRING_PORTABLE_PATHS]
      );
    }
    writeJson(
      join(recordsRoot, 'workspace-record.json'),
      writeRetainedV1(projectWorkspaceSystemRecord(history.workspace))
    );
    writeJsonl(
      join(recordsRoot, 'threads.jsonl'),
      history.threads.map((thread) => ({
        ...portableWorkRecord(thread),
        requiredFeatures: [...THREAD_REQUIRED_FEATURES],
      }))
    );
    writeJsonl(
      join(recordsRoot, 'turns.jsonl'),
      history.turns.map((turn) => {
        const binding = input.turnCaptureCoverage?.get(turn.id);
        const truncation = input.turnObservationTruncations?.get(turn.id);
        return writeRetainedV1({
          ...portableWorkRecord(turn),
          ...(binding ? { captureCoverage: CaptureCoverageBindingSchema.parse(binding) } : {}),
          ...(input.turnObservations?.has(turn.id)
            ? {
                requiredFeatures: [
                  'openkit.work-observations.v1',
                  ...(truncation ? [WORK_OBSERVATION_TRUNCATION_FEATURE] : []),
                ],
              }
            : {}),
          ...(truncation ? { observationTruncation: truncation } : {}),
        });
      })
    );
    for (const turn of history.turns) {
      if (!turn.fileInputs?.length) continue;
      if (!input.sourceWorkspaceRoot) throw new Error('Turn input payload source is unavailable.');
      verifyTurnFileInputs(input.sourceWorkspaceRoot, turn);
      for (const ordinal of turn.fileInputs.keys()) {
        const target = turnFilePayloadPath(input.exportRoot, turn.threadId, turn.id, ordinal);
        mkdirSync(dirname(target), { recursive: true });
        copyPortableOriginal(
          turnFilePayloadPath(input.sourceWorkspaceRoot, turn.threadId, turn.id, ordinal),
          target,
          turn.fileInputs[ordinal]!.sizeBytes
        );
      }
    }
    for (const [turnId, text] of input.turnObservations ?? []) {
      const turn = history.turns.find((candidate) => candidate.id === turnId);
      if (!turn) {
        throw new Error(`Work observations reference missing exported Turn: ${turnId}`);
      }
      if (!input.turnCaptureCoverage?.has(turnId)) {
        throw new Error('Work observation export requires historical capture coverage.');
      }
      const summary = input.turnObservationTruncations?.get(turnId);
      const rows = parsePortableWorkObservations(text, turnId, {
        summary,
        live: turn.status === 'pending' || turn.status === 'running' || !turn.completedAt,
      });
      for (const row of rows) {
        for (const ref of row.refs ?? []) {
          if (
            ref.kind === 'evidence-bundle' &&
            ref.edge === 'publication' &&
            ref.scope.workspaceId === history.workspace.id
          )
            publishedObservationBundles.add(ref.locator);
        }
      }
      const path = join(
        input.exportRoot,
        'workspace-files',
        'threads',
        turn.threadId,
        'turns',
        turnId,
        'observations.jsonl'
      );
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, rows.length ? text.slice(0, text.lastIndexOf('\n') + 1) : '');
    }
    writeJsonl(join(recordsRoot, 'knowledge.jsonl'), knowledge);
    writeJsonl(
      join(recordsRoot, 'item-revisions.jsonl'),
      history.itemRevisions.map((item) => writeRetainedV1(item)),
      true
    );
    writeJsonl(join(recordsRoot, 'artifact-reviews.jsonl'), input.artifactReviews);
    writeJsonl(
      join(recordsRoot, 'evaluation-candidate-sets.jsonl'),
      input.evaluationCandidateSets ?? []
    );
    writeJsonl(join(recordsRoot, 'thread-material-bindings.jsonl'), input.threadMaterialBindings);
    writeJsonl(
      join(recordsRoot, 'workspace-material-revisions.jsonl'),
      input.workspaceMaterialRevisions
    );
    writeJsonl(join(recordsRoot, 'workspace-materials.jsonl'), input.workspaceMaterials);
    writeJsonl(
      join(recordsRoot, 'turn-events.jsonl'),
      history.turnEvents.flatMap(([, events]) =>
        events.map((event) => {
          const data = { ...event.data };
          if ('turn' in data && data.turn) data.turn = portableWorkRecord(data.turn);
          if ('thread' in data && data.thread) data.thread = portableWorkRecord(data.thread);
          return writeRetainedV1({ ...event, data });
        })
      )
    );
    writeWorkspacePortableExportState(input.exportRoot, portableFileState);
    const artifactVersions: ArtifactVersionRecord[] = [];
    for (const artifact of history.artifacts) {
      if (!input.sourceWorkspaceRoot) throw new Error('Artifact history source is unavailable.');
      const versionRoot = dirname(
        dirname(artifactVersionRecordPath(input.sourceWorkspaceRoot, artifact.id, 1))
      );
      if (
        readdirSync(versionRoot).some(
          (name) =>
            /^\d+$/.test(name) &&
            (String(Number(name)) !== name || Number(name) < 1 || Number(name) > artifact.version)
        )
      ) {
        throw new Error('Artifact export has an unacknowledged version.');
      }
      for (let version = 1; version <= artifact.version; version += 1) {
        const record = readArtifactVersionRecord(input.sourceWorkspaceRoot, artifact.id, version);
        artifactVersions.push(record);
        const source = artifactFilePayloadPath(input.sourceWorkspaceRoot, artifact.id, version);
        const target = artifactFilePayloadPath(input.exportRoot, artifact.id, version);
        mkdirSync(dirname(target), { recursive: true });
        copyPortableOriginal(source, target, measureCanonicalFile(source).byteLength);
        writeFileAtomic(
          artifactVersionRecordPath(input.exportRoot, artifact.id, version),
          readCanonicalTextFile(
            artifactVersionRecordPath(input.sourceWorkspaceRoot, artifact.id, version)
          )
        );
      }
    }
    assertPortableArtifactHistory(
      history.artifacts,
      artifactVersions,
      history.turns,
      history.itemRevisions
    );
    for (const artifact of history.artifacts) {
      const artifactRoot = join(input.exportRoot, 'artifacts', artifact.id);
      if (artifact.content.format === 'file') {
        writeJson(join(artifactRoot, 'artifact.json'), writeRetainedV1(artifact));
        continue;
      }
      const filesRoot = join(artifactRoot, 'files');

      mkdirSync(filesRoot, { recursive: true });
      writeJson(
        join(artifactRoot, 'artifact.json'),
        writeRetainedV1({
          ...artifact,
          content: { format: artifact.content.format },
        })
      );
      writeFileAtomic(
        join(filesRoot, artifactContentFileName(artifact.content.format)),
        artifact.content.body
      );
    }
    if (input.sourceWorkspaceRoot && portableFileState.notebookRevision) {
      if (!input.sourceNotebookSelection)
        throw new Error('Source export requires its exact SQL Notebook selection.');
      exportWorkspaceSources({
        workspaceRoot: input.sourceWorkspaceRoot,
        workspaceId: history.workspace.id,
        revision: portableFileState.notebookRevision,
        exportRoot: input.exportRoot,
        sources: history.knowledgeSources,
        selection: input.sourceNotebookSelection,
        mounts: workspaceConfig.workspace.knowledgeMounts,
      });
    } else if (history.knowledgeSources.length) {
      throw new Error('Source export requires the pinned canonical Notebook.');
    }
    if (input.auditEvents?.length) {
      writeJsonl(
        join(recordsRoot, 'audit-events.jsonl'),
        input.auditEvents.map((event) => {
          if (!isRecord(event)) throw new TypeError('Audit export requires an object record.');
          return writeRetainedV1(event);
        })
      );
    }
    if (input.capabilityCalls?.length) {
      writeJsonl(join(recordsRoot, 'capability-calls.jsonl'), input.capabilityCalls);
    }
    const evidenceBundles = (input.evidenceBundles ?? []).filter(
      (record) =>
        !isRecord(record) ||
        record.sourceKind !== 'work-observation-body' ||
        (typeof record.id === 'string' &&
          publishedObservationBundles.has(record.id) &&
          (record.importStatus === 'promoted' || record.importStatus === 'expired'))
    );
    if (evidenceBundles.length) {
      writeJsonl(join(recordsRoot, 'evidence-bundles.jsonl'), evidenceBundles);
    }
    for (const [path, bytes] of input.restrictedEvidenceFiles ?? []) {
      assertWorkspaceArchiveFilePath(path);
      const slash = path.indexOf('/');
      const bundleId = path.slice(0, slash);
      const ref = path.slice(slash + 1);
      const bundle = evidenceBundles.find((record) => isRecord(record) && record.id === bundleId);
      if (
        !isRestrictedPortableEvidenceBundle(bundle) ||
        bundle.importStatus === 'expired' ||
        !Array.isArray(bundle.rawEvidenceRefs) ||
        !bundle.rawEvidenceRefs.some((value) => isRecord(value) && value.ref === ref)
      ) {
        throw new Error(`Restricted export content has no retained owner: ${path}`);
      }
      const target = join(input.exportRoot, 'workspace-files', 'evidence', 'backend', path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileAtomic(target, bytes);
    }
    if (input.runtimeEvidence?.length) {
      writeJsonl(join(recordsRoot, 'runtime-evidence.jsonl'), input.runtimeEvidence);
    }
    for (const [bundleId, text] of input.runtimeProvenanceIndexes ?? []) {
      assertSafeWorkspacePathSegment(bundleId, 'Evidence bundle id');
      const bundle = evidenceBundles.find(
        (record): record is Record<string, unknown> =>
          isRecord(record) &&
          record.id === bundleId &&
          record.sourceKind === 'worker-runtime-provenance-index'
      );
      if (
        !bundle ||
        !Array.isArray(bundle.contentDigests) ||
        bundle.contentDigests.length !== 1 ||
        bundle.contentDigests[0] !== digestText(text)
      ) {
        throw new Error(`Runtime provenance index does not match its evidence bundle: ${bundleId}`);
      }
      const path = join(
        input.exportRoot,
        'workspace-files',
        'evidence',
        'bundles',
        bundleId,
        'runtime-origin-index.jsonl'
      );
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, text);
    }
    if (input.usageRecords?.length) {
      writeJsonl(join(recordsRoot, 'usage-records.jsonl'), input.usageRecords);
    }
    if (input.vaultReferences?.length) {
      writeJsonl(join(recordsRoot, 'vault-references.jsonl'), input.vaultReferences);
    }
    if (input.vaultGrants?.length) {
      writeJsonl(join(recordsRoot, 'vault-grants.jsonl'), input.vaultGrants);
    }
    writeJsonl(join(recordsRoot, 'vault-injection-plans.jsonl'), input.vaultInjectionPlans ?? []);
    writeJsonl(
      join(recordsRoot, 'vault-injection-receipts.jsonl'),
      input.vaultInjectionReceipts ?? []
    );
    if (input.vaultUseRecords?.length) {
      writeJsonl(join(recordsRoot, 'vault-use-records.jsonl'), input.vaultUseRecords);
    }
    if (input.dataSourceCatalog) {
      writeJson(
        join(recordsRoot, 'data-sources.json'),
        parseWorkspaceDataSourceCatalog(input.dataSourceCatalog)
      );
    }
    if (input.gitPushRecords?.length) {
      writeJsonl(join(recordsRoot, 'git-push-records.jsonl'), input.gitPushRecords);
    }
    if (input.resolvedAgentSetups?.length) {
      writeJsonl(
        join(recordsRoot, 'resolved-agent-setups.jsonl'),
        input.resolvedAgentSetups.map(toExportedResolvedAgentSetupRecord)
      );
    }
    if (input.agentEnvironmentPackageSnapshots?.length) {
      writeJsonl(
        join(recordsRoot, 'agent-environment-package-snapshots.jsonl'),
        input.agentEnvironmentPackageSnapshots.map((value) => {
          const record = value as { snapshot?: unknown; retainedSnapshot?: unknown };
          return Object.getOwnPropertyDescriptor(record, 'retainedSnapshot')?.enumerable === false
            ? { ...record, snapshot: record.retainedSnapshot }
            : value;
        })
      );
    }
    if (input.workspaceRepositories?.length) {
      writeJsonl(join(recordsRoot, 'workspace-repositories.jsonl'), input.workspaceRepositories);
    }
    if (input.workspaceInputSnapshots?.length) {
      writeJsonl(
        join(recordsRoot, 'workspace-input-snapshots.jsonl'),
        input.workspaceInputSnapshots
      );
    }
    if (input.workspaceMaterializationRecords?.length) {
      writeJsonl(
        join(recordsRoot, 'workspace-materialization-records.jsonl'),
        input.workspaceMaterializationRecords
      );
    }
    if (input.backendWorkspaceHandles?.length) {
      writeJsonl(
        join(recordsRoot, 'backend-workspace-handles.jsonl'),
        input.backendWorkspaceHandles
      );
    }
    if (input.workerOutputManifests?.length) {
      writeJsonl(join(recordsRoot, 'worker-output-manifests.jsonl'), input.workerOutputManifests);
    }
    if (input.workspaceChangeSets?.length) {
      writeJsonl(join(recordsRoot, 'workspace-change-sets.jsonl'), input.workspaceChangeSets);
    }
    if (input.stagedWorkspaceReviews?.length) {
      writeJsonl(join(recordsRoot, 'staged-workspace-reviews.jsonl'), input.stagedWorkspaceReviews);
    }
    if (input.workspaceApplyPlans?.length) {
      writeJsonl(join(recordsRoot, 'workspace-apply-plans.jsonl'), input.workspaceApplyPlans);
    }
    if (input.workspaceApplyResults?.length) {
      writeJsonl(join(recordsRoot, 'workspace-apply-results.jsonl'), input.workspaceApplyResults);
    }
    if (input.workspaceReconciliationRecords?.length) {
      writeJsonl(
        join(recordsRoot, 'workspace-reconciliation-records.jsonl'),
        input.workspaceReconciliationRecords
      );
    }
    if (input.workspaceQuarantineRecords?.length) {
      writeJsonl(
        join(recordsRoot, 'workspace-quarantine-records.jsonl'),
        input.workspaceQuarantineRecords
      );
    }
    if (input.permissionDecisions?.length) {
      writeJsonl(
        join(recordsRoot, 'permission-decisions.jsonl'),
        input.permissionDecisions.map((decision) => {
          if (!isRecord(decision))
            throw new TypeError('PermissionDecision export requires an object record.');
          return writeRetainedV1(retainPermissionDecision(decision));
        })
      );
    }
    if (input.goalState) writeJson(join(recordsRoot, 'goal-state.json'), input.goalState);
    if (input.workerCheckpoints?.length) {
      writeJsonl(join(recordsRoot, 'worker-turn-checkpoints.jsonl'), input.workerCheckpoints);
    }
    if (input.mcpToolSchemaSnapshots?.length) {
      writeJsonl(
        join(recordsRoot, 'mcp-tool-schema-snapshots.jsonl'),
        input.mcpToolSchemaSnapshots
      );
    }
    if (input.lightApps?.length) {
      writeJsonl(join(recordsRoot, 'light-apps.jsonl'), input.lightApps);
    }
    if (input.lightAppDefinitions?.length) {
      writeJsonl(join(recordsRoot, 'light-app-definitions.jsonl'), input.lightAppDefinitions);
    }
    if (input.lightAppRecords?.length) {
      writeJsonl(join(recordsRoot, 'light-app-records.jsonl'), input.lightAppRecords);
    }
    if (input.generativePresentations?.length) {
      writeJsonl(
        join(recordsRoot, 'generative-presentations.jsonl'),
        input.generativePresentations
      );
    }
    const catalogExport = input.agentResourceCatalog ?? {
      catalog: emptyPortableAgentResourceCatalog(),
      payloads: [],
    };
    writeJson(join(recordsRoot, 'agent-resource-catalog.json'), catalogExport.catalog);
    for (const captured of catalogExport.payloads) {
      assertWorkspaceArchiveFilePath(captured.path);
      const payloadPath = join(input.exportRoot, captured.path);
      mkdirSync(dirname(payloadPath), { recursive: true });
      writeJson(payloadPath, captured.payload);
    }

    const contentInventory = listRegularExportFiles(input.exportRoot)
      .filter((path) => path !== WORKSPACE_EXPORT_MANIFEST_FILE)
      .map((path) => {
        assertWorkspaceArchiveFilePath(path);
        const filePath = join(input.exportRoot, path);
        const measured = measureCanonicalFile(filePath);
        return {
          path,
          digest: measured.contentDigest,
          bytes: measured.byteLength,
        };
      })
      .sort((left, right) => compareCodeUnits(left.path, right.path));
    const requiredFeatures: RequiredFeatureId[] = [
      WORKSPACE_EXPORT_CATALOG_FEATURE,
      RECURRING_PORTABLE_FEATURE,
      ...THREAD_REQUIRED_FEATURES,
    ];
    if (resourcePolicy.statements.length) requiredFeatures.push(WORKSPACE_RESOURCE_POLICY_FEATURE);
    if (
      input.lightApps?.length ||
      input.lightAppDefinitions?.length ||
      input.lightAppRecords?.length
    ) {
      requiredFeatures.push('workspace.generative-kernel.v1');
    }
    if (input.generativePresentations?.length) {
      requiredFeatures.push('workspace.generative-ui.native-v1');
    }
    if (input.turnObservations?.size) {
      requiredFeatures.push('openkit.work-observations.v1');
    }
    if (input.turnObservationTruncations?.size)
      requiredFeatures.push(WORK_OBSERVATION_TRUNCATION_FEATURE);
    const manifest: WorkspaceExportManifest = {
      schemaVersion: 1,
      recordType: 'workspace-export',
      id: input.exportId,
      ownerScope: 'workspace',
      lineage: { workspaceId: history.workspace.id },
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      contentDigest: digestText(JSON.stringify(contentInventory)),
      redactionLevel: 'metadata',
      sensitivity: 'internal',
      requiredFeatures,
      extensions: {},
      sourceDeploymentId: input.sourceDeploymentId,
      ...(portableFileState?.notebookRevision === undefined
        ? {}
        : { knowledgeNotebookRevision: portableFileState.notebookRevision }),
      workspaceId: history.workspace.id,
      exportCreatedAt: input.createdAt,
      exportFormatVersion: WORKSPACE_EXPORT_FORMAT_VERSION,
      contentInventory,
    };

    writeJson(join(input.exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE), manifest);
    return verifyWorkspaceExportTree({
      exportRoot: input.exportRoot,
      supportedFeatures: [
        WORKSPACE_EXPORT_CATALOG_FEATURE,
        RECURRING_PORTABLE_FEATURE,
        ...THREAD_REQUIRED_FEATURES,
        WORKSPACE_RESOURCE_POLICY_FEATURE,
        'workspace.generative-kernel.v1',
        'workspace.generative-ui.native-v1',
        'openkit.work-observations.v1',
        WORK_OBSERVATION_TRUNCATION_FEATURE,
      ],
    });
  } catch (error) {
    rmSync(input.exportRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Proves complete retained history against the acknowledged head and exact publication Items. */
export function assertPortableArtifactHistory(
  artifacts: readonly ArtifactVersionRecord['artifact'][],
  versions: readonly ArtifactVersionRecord[],
  turns: readonly z.infer<typeof TurnSchema>[],
  items: readonly z.infer<typeof ItemSchema>[]
): void {
  for (const artifact of artifacts) {
    const history = versions.filter((record) => record.artifact.id === artifact.id);
    if (history.length !== artifact.version) {
      throw new Error('Artifact export history is incomplete.');
    }
    for (const [index, record] of history.entries()) {
      const publication = record.version;
      if (
        record.artifact.version !== index + 1 ||
        record.artifact.workspaceId !== artifact.workspaceId ||
        record.artifact.threadId !== artifact.threadId ||
        record.artifact.turnId !== artifact.turnId ||
        record.artifact.createdAt !== artifact.createdAt ||
        !isDeepStrictEqual(record.artifact.origin, artifact.origin)
      ) {
        throw new Error('Artifact export immutable lineage is contradictory.');
      }
      if (publication.turnId !== null) {
        const turn = turns.find((candidate) => candidate.id === publication.turnId);
        if (
          !turn ||
          workspaceIdForOwner(turn.owner) !== artifact.workspaceId ||
          turn.threadId !== publication.threadId ||
          !isDeepStrictEqual(turn.triggerActor, publication.actor) ||
          !items.some(
            (item) =>
              item.type === 'artifact-reference' &&
              item.id === artifactReferenceItemId(artifact.id, publication.turnId!) &&
              item.status === 'completed' &&
              workspaceIdForOwner(item.owner) === artifact.workspaceId &&
              item.threadId === publication.threadId &&
              item.turnId === publication.turnId &&
              item.artifactId === artifact.id &&
              item.artifactVersion === record.artifact.version &&
              item.lastMutationRequestId === record.artifact.lastMutationRequestId &&
              item.title === record.artifact.title &&
              item.summary === record.artifact.summary
          )
        ) {
          throw new Error('Artifact export history lacks its exact publication Item.');
        }
      }
    }
    const retained = history.at(-1)!.artifact;
    if (
      !isDeepStrictEqual(
        { ...retained, status: artifact.status, updatedAt: artifact.updatedAt },
        artifact
      )
    ) {
      throw new Error('Artifact export current-head projection is contradictory.');
    }
  }
}

/** Identifies the retained original families admitted by portable evidence policy. */
function isRestrictedPortableEvidenceBundle(record: unknown): record is Record<string, unknown> {
  return (
    isRecord(record) &&
    (record.sourceKind === 'worker-runtime-provenance-raw' ||
      record.sourceKind === 'work-observation-body')
  );
}

/** Validates committed portable rows through the owning schema without interpreting torn tails. */
export function parsePortableWorkObservations(
  text: string,
  turnId: string,
  turn?: { readonly summary?: ObservationTruncation | undefined; readonly live: boolean }
): WorkObservationRecord[] {
  const committed = text.slice(0, text.lastIndexOf('\n') + 1);
  const rows: WorkObservationRecord[] = [];
  const ids = new Set<string>();
  let reap: WorkObservationRecord | undefined;
  for (const line of committed.split('\n').slice(0, -1)) {
    if (Buffer.byteLength(line) > NATIVE_OBSERVATION_BYTES)
      throw new Error('Portable observation exceeds the retained row bound.');
    const row = parseWorkObservationRecord(JSON.parse(line));
    if (!isSupportedWorkObservationType(row.type)) {
      throw new Error(`Unsupported work observation type: ${row.type}`);
    }
    if (row.turnId !== turnId || row.seq !== rows.length + 1 || ids.has(row.id)) {
      throw new Error('Invalid portable work observation sequence or ownership.');
    }
    if (row.type === 'turn.reap') {
      if (
        (turn?.summary !== undefined || row.payload.truncation !== undefined) &&
        (reap || !isDeepStrictEqual(row.payload.truncation, turn?.summary))
      )
        throw new Error('Invalid portable observation truncation declaration or prefix.');
      reap = row;
    }
    ids.add(row.id);
    rows.push(row);
  }
  const prefix = !turn?.summary || !reap ? rows : rows.slice(0, reap.seq - 1);
  assertReapObservationPrefix(
    prefix.map((record) => ({ record })),
    turn?.summary,
    reap,
    turn?.live
  );
  return rows;
}

/** Returns whether one unknown value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Verifies one workspace export tree without consulting source deployment state.
 *
 * @param input Export root and supported feature set.
 * @returns Parsed manifest plus checked file paths.
 * @throws Error when the manifest, inventory, digest, bytes, or file set is invalid.
 */
export function verifyWorkspaceExportTree(
  input: VerifyWorkspaceExportTreeInput
): VerifiedWorkspaceExportTree {
  const rootMetadata = lstatSync(input.exportRoot, { throwIfNoEntry: false });
  if (!rootMetadata || rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
    throw new Error(`Export root must be a real directory: ${input.exportRoot}`);
  }
  const manifestPath = join(input.exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE);
  const manifestText = readCanonicalTextFile(manifestPath);
  const originalManifest = JSON.parse(manifestText);
  const manifest = parseWorkspaceExportManifest(originalManifest, {
    supportedFeatures: [
      WORKSPACE_EXPORT_CATALOG_FEATURE,
      RECURRING_PORTABLE_FEATURE,
      ...THREAD_REQUIRED_FEATURES,
      WORKSPACE_RESOURCE_POLICY_FEATURE,
      'workspace.generative-kernel.v1',
      'workspace.generative-ui.native-v1',
      'openkit.work-observations.v1',
      WORK_OBSERVATION_TRUNCATION_FEATURE,
      ...(input.supportedFeatures ?? []),
    ],
  });
  const hasRecurringFeature = manifest.requiredFeatures.includes(RECURRING_PORTABLE_FEATURE);
  const recurringPaths = Object.values(RECURRING_PORTABLE_PATHS);
  for (const path of recurringPaths) {
    const included = manifest.contentInventory.some((entry) => entry.path === path);
    if (included !== hasRecurringFeature)
      throw new Error('Recurring portable files require their feature and all three families.');
  }
  for (const entry of manifest.contentInventory) {
    if (
      /^workspace-files\/threads\/[^/]+\/turns\/[^/]+\/observations\.jsonl$/.test(entry.path) &&
      !manifest.requiredFeatures.includes('openkit.work-observations.v1')
    ) {
      throw new Error('Work observations require the portable required-feature declaration.');
    }
  }
  for (const unsupportedPath of UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS) {
    if (manifest.contentInventory.some((entry) => entry.path === unsupportedPath)) {
      throw new Error(`Unsupported workspace export record path: ${unsupportedPath}`);
    }
  }
  if (
    manifest.contentInventory.some(
      (entry) =>
        entry.path.startsWith('catalog/plugin-snapshots/') ||
        entry.path.startsWith('catalog/mcp-data/')
    )
  ) {
    throw new Error('Workspace export must not include original plugin roots or MCP package data.');
  }
  if (
    manifest.requiredFeatures.includes(WORKSPACE_EXPORT_CATALOG_FEATURE) &&
    !manifest.contentInventory.some((entry) => entry.path === AGENT_RESOURCE_CATALOG_EXPORT_PATH)
  ) {
    throw new Error('Workspace export is missing records/agent-resource-catalog.json.');
  }
  if (
    !manifest.contentInventory.some(
      (entry) => entry.path === 'workspace-files/config/workspace.jsonc'
    )
  ) {
    throw new Error('Workspace export is missing workspace-files/config/workspace.jsonc.');
  }
  if (manifest.contentDigest !== digestText(JSON.stringify(originalManifest.contentInventory))) {
    throw new Error('Workspace export manifest content digest does not match its inventory.');
  }
  const expected = new Map(manifest.contentInventory.map((entry) => [entry.path, entry]));
  const fileContents = new Map<string, string>();
  const binaryFileContents = new Map<string, Uint8Array>();
  const artifactPayloadFiles = new Map<string, string>();
  const actual = listRegularExportFiles(input.exportRoot).filter(
    (path) => path !== WORKSPACE_EXPORT_MANIFEST_FILE
  );
  for (const entry of manifest.contentInventory) {
    assertWorkspaceArchiveFilePath(entry.path);
  }
  for (const path of actual) {
    assertWorkspaceArchiveFilePath(path);
  }

  for (const path of actual) {
    if (!expected.has(path)) {
      throw new Error(`Export file missing from inventory: ${path}`);
    }
  }

  for (const entry of manifest.contentInventory) {
    if (
      /^artifacts\/[^/]+\/versions\/[1-9][0-9]*\/payload$/.test(entry.path) ||
      entry.path.startsWith('workspace-files/knowledge/raw/') ||
      /^workspace-files\/threads\/[^/]+\/turns\/[^/]+\/context-package\/originals\/.+/.test(
        entry.path
      ) ||
      /^threads\/[^/]+\/turns\/[^/]+\/inputs\/(0|[1-9][0-9]*)\/payload$/.test(entry.path)
    ) {
      const path = join(input.exportRoot, entry.path);
      const measured = measureCanonicalFile(path);
      if (measured.byteLength !== entry.bytes || measured.contentDigest !== entry.digest) {
        throw new Error('Artifact export payload integrity is inconsistent.');
      }
      artifactPayloadFiles.set(entry.path, path);
      continue;
    }
    const bytes = readCanonicalFile(join(input.exportRoot, entry.path));
    if (bytes.byteLength !== entry.bytes) {
      throw new Error(`Size mismatch for export file ${entry.path}`);
    }
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== entry.digest) {
      throw new Error(`Digest mismatch for export file ${entry.path}`);
    }
    if (entry.path.startsWith('workspace-files/evidence/backend/')) {
      binaryFileContents.set(entry.path, bytes);
    } else {
      const text = bytes.toString('utf8');
      if (!Buffer.from(text).equals(bytes))
        throw new Error(`Invalid UTF-8 canonical export file: ${entry.path}`);
      fileContents.set(entry.path, text);
    }
  }
  const workspaceRecordText = fileContents.get('records/workspace-record.json');
  if (workspaceRecordText !== undefined) {
    const workspaceRecord: unknown = JSON.parse(workspaceRecordText);
    if (!isRecord(workspaceRecord)) {
      throw new Error('Workspace export system record must be an object.');
    }
    if (
      'name' in workspaceRecord ||
      'defaultAgentId' in workspaceRecord ||
      'defaults' in workspaceRecord
    ) {
      throw new Error(
        'Workspace export system record must not contain moved name, defaultAgentId, or defaults fields.'
      );
    }
  }
  const workspaceConfigText = fileContents.get('workspace-files/config/workspace.jsonc');
  if (workspaceConfigText !== undefined) {
    const parsedConfig = parseJsoncObject(
      workspaceConfigText,
      'workspace-files/config/workspace.jsonc'
    );
    const configWorkspace: unknown = parsedConfig.workspace;
    if (
      !isRecord(configWorkspace) ||
      typeof configWorkspace.name !== 'string' ||
      configWorkspace.name.trim().length === 0
    ) {
      throw new Error('Workspace export config must contain the required workspace name.');
    }
    readRetainedV1(parsedConfig, (record) => WorkspaceConfigSchema.parse(record));
  }
  // Check required semantics before Thread payload projections can strip them.
  for (const row of fileContents.has('records/threads.jsonl')
    ? readJsonlForVerification(fileContents, 'records/threads.jsonl')
    : []) {
    if (
      row &&
      typeof row === 'object' &&
      'requiredFeatures' in row &&
      !ThreadRequiredFeaturesV1Schema.safeParse(row.requiredFeatures).success
    )
      throw new Error('Unsupported required Thread semantics.');
  }
  verifyPortableRetrievalTraceFiles(fileContents, manifest.workspaceId);
  if (hasRecurringFeature) {
    const readRows = (path: string) =>
      (fileContents.get(path) ?? '')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const threads = readRows('records/threads.jsonl').map((row) => ThreadSchema.parse(row));
    const turns = readRows('records/turns.jsonl').map((row) =>
      readRetainedV1(row, StoredTurnSnapshotV1Schema.parse)
    );
    readRecurringPortableFiles(fileContents, {
      workspaceId: manifest.workspaceId,
      threadIds: new Set(threads.map((thread) => thread.id)),
      turns: new Map(turns.map((turn) => [turn.id, turn.threadId])),
    });
  }

  const itemRevisionText = fileContents.get('records/item-revisions.jsonl');
  const itemRevisions =
    itemRevisionText === undefined || itemRevisionText.length === 0
      ? []
      : itemRevisionText
          .trimEnd()
          .split('\n')
          .map((line) => readRetainedV1(JSON.parse(line), StoredItemPayloadV1Schema.parse));
  const unresolvedUserInputRequestIds = listUnresolvedUserInputRequestItemIds(itemRevisions);
  const inputPaths = new Set<string>();
  const observationPaths = new Set<string>();
  let hasTruncation = false;
  for (const value of (fileContents.get('records/turns.jsonl') ?? '').split('\n').filter(Boolean)) {
    const raw = JSON.parse(value);
    const turn = readRetainedV1(raw, StoredTurnSnapshotV1Schema.parse);
    const features = StoredTurnPayloadV1Shape.requiredFeatures.parse(raw.requiredFeatures);
    const observationPath = `workspace-files/threads/${turn.threadId}/turns/${turn.id}/observations.jsonl`;
    const observations = fileContents.get(observationPath);
    const truncated = features?.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) === true;
    const summary = ObservationTruncationSchema.optional().parse(raw.observationTruncation);
    if (truncated !== (summary !== undefined))
      throw new Error(
        'Portable Turn observation truncation requires its exact feature and summary.'
      );
    if (observations !== undefined) {
      if (!features?.includes('openkit.work-observations.v1'))
        throw new Error('Portable observations lack their Turn required feature.');
      parsePortableWorkObservations(observations, turn.id, {
        summary,
        live: turn.status === 'pending' || turn.status === 'running' || !turn.completedAt,
      });
      observationPaths.add(observationPath);
    } else if (truncated)
      throw new Error('Portable Turn lacks its required observation truncation file.');
    hasTruncation ||= truncated;
    verifyTurnFileInputs(input.exportRoot, turn);
    for (const ordinal of (turn.fileInputs ?? []).keys()) {
      inputPaths.add(`threads/${turn.threadId}/turns/${turn.id}/inputs/${ordinal}/payload`);
    }
  }
  if (hasTruncation !== manifest.requiredFeatures.includes(WORK_OBSERVATION_TRUNCATION_FEATURE))
    throw new Error('Portable observation truncation feature does not match its Turns.');
  for (const path of fileContents.keys())
    if (
      /^workspace-files\/threads\/[^/]+\/turns\/[^/]+\/observations\.jsonl$/.test(path) &&
      !observationPaths.has(path)
    )
      throw new Error('Export has unowned Turn observations.');
  for (const path of artifactPayloadFiles.keys()) {
    if (path.startsWith('threads/') && !inputPaths.has(path))
      throw new Error('Export has an unowned Turn input payload.');
  }

  if (unresolvedUserInputRequestIds.length > 0) {
    throw new Error(
      `Workspace export verification found unresolved user-input-request Items: ${unresolvedUserInputRequestIds.join(', ')}.`
    );
  }

  return {
    manifest,
    manifestText,
    checkedFiles: manifest.contentInventory.map((entry) => entry.path).sort(),
    fileContents,
    binaryFileContents,
    artifactPayloadFiles,
    manifestDigest: digestText(manifestText),
  };
}

/** Copies an original only into this export's unpublished tree, retaining admission if cleanup fails. */
function copyPortableOriginal(source: string, target: string, byteLength: number): void {
  const reservation = reserveCanonicalFileWrite(byteLength);
  copyPortableOriginalFile(source, target, byteLength, reservation);
}

/** Validates every query-owned trace path against the exported canonical Thread and Turn graph. */
function verifyPortableRetrievalTraceFiles(
  files: ReadonlyMap<string, string>,
  workspaceId: string
): void {
  const traceFiles = [...files].filter(([path]) => path.includes('/retrieval-traces/'));
  if (traceFiles.length === 0) return;
  const threadOwnerSchema = z
    .object({
      id: ThreadSchema.shape.id,
      owner: ThreadSchema.shape.owner,
      workspaceId: z.never().optional(),
    })
    .strip();
  const turnOwnerSchema = z
    .object({
      id: StoredTurnSnapshotV1Schema.shape.id,
      threadId: StoredTurnSnapshotV1Schema.shape.threadId,
      owner: StoredTurnSnapshotV1Schema.shape.owner,
      workspaceId: z.never().optional(),
    })
    .strip();
  const threads = readJsonlForVerification(files, 'records/threads.jsonl').map((value) =>
    threadOwnerSchema.parse(value)
  );
  const turns = readJsonlForVerification(files, 'records/turns.jsonl').map((value) =>
    readRetainedV1(value, turnOwnerSchema.parse)
  );
  if (
    threads.some((thread) => workspaceIdForOwner(thread.owner) !== workspaceId) ||
    turns.some((turn) => workspaceIdForOwner(turn.owner) !== workspaceId)
  )
    throw new Error('Portable retrieval trace has contradictory work ownership.');
  const threadIds = new Set(threads.map((thread) => thread.id));
  const turnsById = new Map(turns.map((turn) => [turn.id, turn] as const));
  for (const [exportPath, text] of traceFiles) {
    const match =
      /^workspace-files\/(threads\/[^/]+\/(?:turns\/[^/]+\/)?retrieval-traces\/[^/]+\.json)$/.exec(
        exportPath
      );
    if (!match) throw new Error(`Invalid portable retrieval trace path: ${exportPath}`);
    const relativePath = match[1]!;
    parseWorkspaceRetrievalTraceFile(relativePath, text, workspaceId);
    const parts = relativePath.split('/');
    const threadId = parts[1]!;
    if (!threadIds.has(threadId)) {
      throw new Error('Portable retrieval trace has no exported Thread owner.');
    }
    if (parts[2] === 'turns') {
      const turn = turnsById.get(parts[3]!);
      if (!turn || turn.threadId !== threadId || workspaceIdForOwner(turn.owner) !== workspaceId) {
        throw new Error('Portable retrieval trace has no exported Turn owner.');
      }
    }
  }
}

/** Parses one required JSONL family from the verified byte map without reopening files. */
function readJsonlForVerification(files: ReadonlyMap<string, string>, path: string): unknown[] {
  const text = files.get(path);
  if (text === undefined) throw new Error(`Workspace export is missing ${path}.`);
  return text.length === 0
    ? []
    : text
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
}

/**
 * Maps a resolved setup ledger record to its workspace export wire format.
 *
 * @param value Resolved setup ledger record.
 * @returns Export record whose runtime capability list does not collide with export feature guards.
 */
function toExportedResolvedAgentSetupRecord(value: unknown): unknown {
  const record = value as ResolvedAgentSetupRecord;

  return {
    id: record.id,
    workspaceId: record.workspaceId,
    turnId: record.turnId,
    requestId: record.requestId,
    agentId: record.agentId,
    logicalModelId: record.logicalModelId,
    runtimeKind: record.runtimeKind,
    runtimeAdapter: record.runtimeAdapter,
    setupRequiredFeatures: record.requiredFeatures,
    setup: record.setup,
    createdAt: record.createdAt,
  };
}

/**
 * Lists regular files under one export root using slash-separated relative paths.
 *
 * @param root Export root.
 * @param directory Current directory during recursion.
 * @returns Sorted relative file paths.
 */
function listRegularExportFiles(root: string, directory: string = root): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    const relativePath = relative(root, path).split(sep).join('/');
    const stat = lstatSync(path);

    if (stat.isSymbolicLink()) {
      throw new Error(`Export tree must not contain symlinks: ${relativePath}`);
    }
    if (stat.isDirectory()) {
      files.push(...listRegularExportFiles(root, path));
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Export tree contains unsupported file type: ${relativePath}`);
    }
    files.push(relativePath);
  }

  return files.sort();
}

/** Writes one JSON file with a trailing newline. */
function writeJson(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Returns one exact file captured by export verification.
 *
 * @param files Verified export contents keyed by inventory path.
 * @param exportPath Required export-relative path.
 * @returns Verified file text.
 * @throws Error when the required path was not inventoried.

/**
 * Writes line-oriented JSON records.
 *
 * @param path Destination file path.
 * @param records Records to serialize.
 * @param preserveOrder Whether append order is authoritative.
 */
function writeJsonl(path: string, records: readonly unknown[], preserveOrder = false): void {
  const ordered = preserveOrder
    ? records
    : [...records].sort((left, right) =>
        compareCodeUnits(recordSortKey(left), recordSortKey(right))
      );
  const lines = ordered.map((record) => JSON.stringify(record));
  writeFileAtomic(path, lines.length > 0 ? `${lines.join('\n')}\n` : '');
}

/** Returns a stable-enough sort key for exported JSONL records. */
function recordSortKey(record: unknown): string {
  if (typeof record !== 'object' || record === null) {
    return JSON.stringify(record);
  }
  if ('id' in record) {
    return String((record as { id?: unknown }).id ?? '');
  }
  if ('turnId' in record && 'sequence' in record) {
    const event = record as { turnId?: unknown; sequence?: unknown };
    return `${String(event.turnId ?? '')}:${String(event.sequence ?? '').padStart(16, '0')}`;
  }
  return JSON.stringify(record);
}

/** Computes a SHA-256 content digest for one text payload. */
function digestText(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** A portable history has no live Thread binding, launch cursor or attachment authority. */
export function portableWorkRecord<T extends object>(record: T): T {
  const result = { ...record };
  for (const key of [
    'threadBinding',
    'participantClaimRef',
    'sessionRef',
    'priorRunReport',
    'currentRun',
    'runOccurrenceId',
    'launchId',
    'storageLocator',
    'retainedStorage',
    'nativeHandleDigest',
    'storageRef',
    'workSlotRef',
    'attachmentGeneration',
  ])
    Reflect.deleteProperty(result, key);
  return result;
}
