import { compareCodeUnits, deriveEntityId, readRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  StagedWorkspaceReviewSchema,
  type WorkspaceChangedPath,
  WorkspaceChangedPathSchema,
  type WorkspaceChangeSet,
  WorkspaceChangeSetSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceMaterializationRecordSchema,
  type WorkspaceSyncReviewPatchPayload,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { readThreadRow } from '../runtime/history-records.js';
import { EMPTY_DIRECTORY, sameWorkspaceSnapshot } from '../runtime/workspace-collect-wire.js';
import {
  linkCollectionToChangeSet,
  readWorkspaceSnapshotCursor,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
  type WorkspaceCollectionOutcome,
} from '../runtime/workspace-snapshot-chain.js';
import {
  type CollectedFiles,
  readAcceptedFilesState,
  readCollectedFiles,
} from './accepted-workspace-files.js';
import { artifactOriginThread } from './artifacts/artifact-version-records.js';
import type { StorageReadTx, StorageWriteTx } from './core-write-operation-table.js';
import type { WorkspaceDb } from './db.js';
import {
  listAttachedWorkersInTx,
  readCommittedNoNewHeadSpecInTx,
} from './execution-turn-storage-ops.js';
import { mayReadThreadRecord, type StorageCaller } from './storage-caller.js';
import type { CandidatePathFingerprint } from './workspace-candidate-parser.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from './workspace-materialization-records.js';
import { getWorkspaceSyncReview, requireWorkspaceChangeSet } from './workspace-review-records.js';
import {
  recordWorkerOutputManifest,
  recordWorkspaceChangeSet,
  recordWorkspaceSyncReview,
} from './workspace-stage-review-records.js';

function deterministicId(prefix: string, parts: readonly string[]): string {
  return `${prefix}_${sha256CanonicalJson([prefix, ...parts]).slice(0, 24)}`;
}

function formatRiskSummary(files: CollectedFiles): string {
  const { changedPaths, additions, deletions, comparedBy, sameCount } = files;
  const binaryNote = changedPaths.some(({ binary }) => binary) ? ' Includes binary changes.' : '';
  if (comparedBy === 'nobody')
    return `The directory has ${countFiles(changedPaths.length)}. OpenKit cannot read which files were accepted earlier, so it cannot tell which of them are new and which files are gone.${binaryNote}`;
  const summary = `Worker changed ${countFiles(changedPaths.length)} (+${additions} / -${deletions}).${binaryNote}`;
  return comparedBy === 'core'
    ? `${summary} OpenKit compared the directory with the files that were accepted earlier: ${countFiles(sameCount)} without a change ${sameCount === 1 ? 'is' : 'are'} not listed, and the numbers count the lines of new files only.`
    : summary;
}

function countFiles(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

/**
 * Turns a newly committed candidate capture into a durable change set and (for non-Git sources)
 * one pending staged review, atomically inside `files.capture.publish`'s write transaction.
 * Idempotent on replay: once linked via `change_set_id`, never modifies or reopens a review.
 */
export function stageCapturedCandidateInDb(
  db: WorkspaceDb,
  tx: StorageWriteTx,
  outcome: WorkspaceCollectionOutcome
): void {
  if (outcome.result.outcome !== 'candidate' || !outcome.candidate) return;
  const { identity, result, candidate } = outcome;
  const stored = tx.get<{ readonly rowid: number; readonly change_set_id: string | null }>(
    `SELECT rowid, change_set_id FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?`,
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId
  );
  if (!stored || stored.change_set_id) return;

  const acceptedBase = SnapshotPairSchema.parse(result.acceptedBase);
  const files = readCollectedFiles(tx, identity, { rowid: stored.rowid, acceptedBase, candidate });
  if (files.changedPaths.length === 0) return;

  const collectedAt =
    typeof result.collectedAt === 'string' ? result.collectedAt : new Date().toISOString();
  const acceptedCommit = typeof result.acceptedCommit === 'string' ? result.acceptedCommit : null;
  const isGit = acceptedCommit !== null;
  const strategy = isGit ? 'git' : 'filesystem';
  const resourceKind = isGit ? 'git_repository' : 'filesystem';
  const head = result.head as { readonly tree: string; readonly manifest: string };

  const inputSnapshotId = deterministicId('wis', [
    'capture-input',
    identity.workspaceId,
    identity.collectionId,
  ]);
  const materializationRecordId = deterministicId('wmr', [
    'capture-mat',
    identity.workspaceId,
    identity.collectionId,
  ]);
  const changeSetId = deterministicId('wcs', [
    'capture-cs',
    identity.workspaceId,
    identity.collectionId,
  ]);
  const reviewId = deterministicId('wsr', [
    'capture-review',
    identity.workspaceId,
    identity.collectionId,
  ]);
  const artifactId = deriveEntityId('ar', [
    'workspace-review',
    identity.workspaceId,
    identity.collectionId,
  ]);
  const resourceId = `work-slot:${identity.workSlot}`;

  recordWorkspaceInputSnapshot(
    tx,
    WorkspaceInputSnapshotSchema.parse({
      id: inputSnapshotId,
      workspaceId: identity.workspaceId,
      resourceId,
      resourceKind,
      strategy,
      pathScope: [],
      writableRoots: [],
      ignoredPaths: [],
      generatedFiles: [],
      base: { commit: acceptedCommit, contentDigest: acceptedBase.tree },
      backend: {
        kind: 'openshell',
        label: 'NanoHost Sandbox',
        capabilitySummary: ['workspace-collect'],
      },
      createdAt: collectedAt,
    })
  );

  recordWorkspaceMaterializationRecord(
    tx,
    WorkspaceMaterializationRecordSchema.parse({
      id: materializationRecordId,
      inputSnapshotId,
      workspaceId: identity.workspaceId,
      backendKind: 'openshell',
      packageSnapshotId: identity.packageSnapshotId,
      workerSessionId: identity.sandboxId,
      strategy,
      materializedRootRef: `work-slot://${identity.storageRef}/${identity.workSlot}`,
      base: { commit: acceptedCommit, contentDigest: acceptedBase.tree },
      policyDigest: identity.scopeDigest,
      readinessEvidence: [{ kind: 'workspace-collection', ref: identity.collectionId }],
      createdAt: collectedAt,
    })
  );

  const changeSet: WorkspaceChangeSet = WorkspaceChangeSetSchema.parse({
    id: changeSetId,
    materializationRecordId,
    inputSnapshotId,
    workspaceId: identity.workspaceId,
    resourceId,
    strategy,
    base: { commit: acceptedCommit, contentDigest: acceptedBase.tree },
    head: { commit: null, contentDigest: head.tree },
    changedPaths: [...files.changedPaths],
    patch: files.patchPayload
      ? {
          ref: `collection://${identity.collectionId}`,
          digest: files.patchPayload.digest,
          bytes: files.patchPayload.bytes,
        }
      : null,
    bundle: {
      ref: `collection://${identity.collectionId}`,
      digest: `sha256:${sha256Hex(candidate)}`,
      bytes: candidate.length,
    },
    artifactIds: isGit ? [] : [artifactId],
    evidenceRefs: [
      { kind: 'workspace-collection', ref: identity.collectionId },
      { kind: 'thread', ref: identity.threadId },
      { kind: 'turn', ref: identity.turnId },
    ],
    redaction: { status: 'no-sensitive-content-found', notes: [] },
    createdAt: collectedAt,
  });

  linkCollectionToChangeSet(tx, identity, changeSetId);

  if (isGit) {
    recordWorkerOutputManifest(db, {
      id: `wom_${changeSetId}`,
      workspaceId: identity.workspaceId,
      materializationRecordId,
      inputSnapshotId,
      workerSessionId: identity.sandboxId,
      backendKind: 'openshell',
      strategy: 'git',
      changedPaths: [...files.changedPaths],
      artifactIds: [],
      logRefs: [],
      testOutputRefs: [],
      ignoredOutputs: [],
      evidenceRefs: changeSet.evidenceRefs,
      collectedAt,
    });
    recordWorkspaceChangeSet(db, changeSet);
    return;
  }

  const review = StagedWorkspaceReviewSchema.parse({
    id: reviewId,
    changeSetId,
    workspaceId: identity.workspaceId,
    status: 'pending',
    staging: {
      strategy: 'filesystem_staging',
      ref: `collection://${identity.collectionId}`,
    },
    diffSummary: {
      filesChanged: files.changedPaths.length,
      additions: files.additions,
      deletions: files.deletions,
    },
    riskSummary: formatRiskSummary(files),
    validation: [],
    actionCenterRowId: `workspace-review:${reviewId}`,
    createdAt: collectedAt,
    updatedAt: collectedAt,
  });

  recordWorkspaceSyncReview(db, {
    item: {
      artifactId,
      changeSet,
      patchPayload: files.patchPayload,
      review,
    },
    producer: {
      actor: null,
      agentId: null,
      launchId: identity.launchId,
      requestId: null,
      threadId: identity.threadId,
      turnId: identity.turnId,
    },
  });
}

export interface CollectionChangeSetOrigin {
  readonly rowid: number;
  readonly storageRef: string;
  readonly workSlot: string;
  readonly collectionId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly acceptedBase: { readonly tree: string; readonly manifest: string };
  readonly head: { readonly tree: string; readonly manifest: string };
  readonly acceptedCommit: string | null;
}

const SnapshotPairSchema = z.object({
  tree: z.string().regex(/^[0-9a-f]{40}$/),
  manifest: z.string().regex(/^[0-9a-f]{40}$/),
});

/** Reads the exact collection lineage that produced one change set, if any. */
export function readCollectionByChangeSetId(
  tx: StorageReadTx,
  workspaceId: string,
  changeSetId: string
): CollectionChangeSetOrigin | null {
  const row = tx.get<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly storage_ref: string;
    readonly work_slot: string;
    readonly collection_id: string;
    readonly identity_json: string;
    readonly result_json: string;
  }>(
    `SELECT rowid, schema_version AS schemaVersion, storage_ref, work_slot, collection_id, identity_json, result_json
     FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND change_set_id = ?
     ORDER BY rowid DESC LIMIT 1`,
    workspaceId,
    changeSetId
  );
  if (!row) return null;
  const identity = readRetainedV1(row, () =>
    WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
  );
  const result = JSON.parse(row.result_json) as Record<string, unknown>;
  if (result.outcome !== 'candidate') return null;
  const acceptedBase = SnapshotPairSchema.parse(result.acceptedBase);
  const head = SnapshotPairSchema.parse(result.head);
  return {
    rowid: row.rowid,
    storageRef: row.storage_ref,
    workSlot: row.work_slot,
    collectionId: row.collection_id,
    threadId: identity.threadId,
    turnId: identity.turnId,
    acceptedBase,
    head,
    acceptedCommit: typeof result.acceptedCommit === 'string' ? result.acceptedCommit : null,
  };
}

/**
 * Derives whether a collection-backed review was superseded on its work slot without mutating
 * stored review statuses (Q1): true when the slot's cursor head or acceptedBase has moved, or when
 * a later candidate or empty-revert collection was recorded on the same slot.
 */
export function isCollectionReviewSuperseded(
  tx: StorageReadTx,
  workspaceId: string,
  origin: CollectionChangeSetOrigin
): boolean {
  const cursor = readWorkspaceSnapshotCursor(tx, {
    workspaceId,
    storageRef: origin.storageRef,
    workSlot: origin.workSlot,
  });
  if (!cursor) return true;
  if (!sameWorkspaceSnapshot(cursor.head, origin.head)) return true;
  if (!sameWorkspaceSnapshot(cursor.acceptedBase, origin.acceptedBase)) return true;
  const laterRows = tx.all<{ readonly result_json: string }>(
    `SELECT result_json
     FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND is_link = 1 AND rowid > ?`,
    workspaceId,
    origin.storageRef,
    origin.workSlot,
    origin.rowid
  );
  for (const later of laterRows) {
    try {
      const parsed = JSON.parse(later.result_json) as { readonly outcome?: unknown };
      if (parsed.outcome === 'candidate' || parsed.outcome === 'empty') return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Derives whether one change set's collection-backed review is superseded on its work slot. */
export function isChangeSetSuperseded(
  tx: StorageReadTx,
  workspaceId: string,
  changeSetId: string
): boolean {
  const origin = readCollectionByChangeSetId(tx, workspaceId, changeSetId);
  if (!origin) return false;
  return isCollectionReviewSuperseded(tx, workspaceId, origin);
}

/**
 * One read-transaction visibility filter for workspace sync records, delegating every Thread check
 * directly to `mayReadThreadRecord`.
 *
 * Every real record in the workspace sync tables (collections, change sets, reviews, apply plans,
 * apply results, output manifests, input snapshots, and materializations) is produced by a Worker
 * Turn on a Thread. For confidentiality (S-2), any non-Core read of a record whose producing Thread
 * cannot be determined fails closed.
 */
export function createWorkspaceSyncVisibilityFilter(
  tx: StorageReadTx,
  workspaceId: string,
  caller: StorageCaller
) {
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadVisibility = new Map<string, boolean>();
  const addToSetMap = (map: Map<string, Set<string>>, key: string, value: string) => {
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(value);
  };

  const turnThreadCache = new Map<string, string | null>();
  let collectionMaps:
    | {
        readonly threadsByChangeSetId: ReadonlyMap<string, ReadonlySet<string>>;
        readonly threadsByCollectionId: ReadonlyMap<string, ReadonlySet<string>>;
        readonly threadsByPackageSnapshotId: ReadonlyMap<string, ReadonlySet<string>>;
      }
    | undefined;
  let changeSetMaps:
    | {
        readonly allIds: ReadonlySet<string>;
        readonly byInputSnapshotId: ReadonlyMap<string, readonly string[]>;
        readonly byMaterializationId: ReadonlyMap<string, readonly string[]>;
        readonly evidenceRefsByChangeSetId: ReadonlyMap<
          string,
          readonly { readonly kind: string; readonly ref: string }[]
        >;
      }
    | undefined;
  let materializationMaps:
    | {
        readonly allIds: ReadonlySet<string>;
        readonly evidenceById: ReadonlyMap<
          string,
          readonly { readonly kind: string; readonly ref: string }[]
        >;
        readonly packageSnapshotById: ReadonlyMap<string, string>;
        readonly idsByInputSnapshotId: ReadonlyMap<string, readonly string[]>;
      }
    | undefined;
  let packageThreadMaps:
    | {
        readonly threadsByPackageSnapshotId: ReadonlyMap<string, ReadonlySet<string>>;
        readonly threadsByInputSnapshotId: ReadonlyMap<string, ReadonlySet<string>>;
        readonly threadsByMaterializationId: ReadonlyMap<string, ReadonlySet<string>>;
      }
    | undefined;
  let reviewById:
    | ReadonlyMap<string, { readonly changeSetId: string; readonly artifactId: string }>
    | undefined;

  const canReadThread = (threadId: string): boolean => {
    if (caller.kind === 'core') return true;
    const cached = threadVisibility.get(threadId);
    if (cached !== undefined) return cached;
    const thread = readThreadRow(tx, owner, threadId)?.thread;
    const allowed = thread !== undefined && mayReadThreadRecord(thread, caller);
    threadVisibility.set(threadId, allowed);
    return allowed;
  };

  const lookupTurnThread = (turnId: string): string | null => {
    if (!turnId) return null;
    const cached = turnThreadCache.get(turnId);
    if (cached !== undefined) return cached;
    const row = tx.get<{ readonly thread_id: string }>(
      `SELECT t.thread_id
       FROM control_turns t
       JOIN control_threads th ON th.id = t.thread_id
       WHERE t.id = ? AND th.workspace_id = ?`,
      turnId,
      workspaceId
    );
    const threadId = row?.thread_id ?? null;
    turnThreadCache.set(turnId, threadId);
    return threadId;
  };

  const resolveTurnThreadsFromId = (
    id: string,
    kind: 'resource' | 'wis' | 'wmr' | 'package'
  ): readonly string[] => {
    if (kind === 'resource') {
      if (!id.startsWith('context_')) return [];
      const threadId = lookupTurnThread(id.slice('context_'.length));
      return threadId ? [threadId] : [];
    }
    if (kind === 'wis' || kind === 'wmr') {
      const prefix = kind === 'wis' ? 'wis_' : 'wmr_';
      if (!id.startsWith(prefix)) return [];
      const markerIdx = id.lastIndexOf('_context_');
      if (markerIdx === -1) return [];
      const threadId = lookupTurnThread(id.slice(markerIdx + '_context_'.length));
      return threadId ? [threadId] : [];
    }
    if (!id.startsWith('aepsnap_')) return [];
    const rest = id.slice('aepsnap_'.length);
    const found: string[] = [];
    const direct = lookupTurnThread(rest);
    if (direct) found.push(direct);
    let idx = rest.indexOf('_');
    while (idx !== -1) {
      const threadId = lookupTurnThread(rest.slice(0, idx));
      if (threadId) found.push(threadId);
      idx = rest.indexOf('_', idx + 1);
    }
    return found;
  };

  const loadCollections = () => {
    if (collectionMaps) return collectionMaps;
    const threadsByChangeSetId = new Map<string, Set<string>>();
    const threadsByCollectionId = new Map<string, Set<string>>();
    const threadsByPackageSnapshotId = new Map<string, Set<string>>();
    const rows = tx.all<{
      readonly schemaVersion: unknown;
      readonly collection_id: string;
      readonly change_set_id: string | null;
      readonly identity_json: string;
    }>(
      `SELECT schema_version AS schemaVersion, collection_id, change_set_id, identity_json
       FROM workspace_snapshot_collections
       WHERE workspace_id = ?`,
      workspaceId
    );
    for (const row of rows) {
      const identity = readRetainedV1(row, () =>
        WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
      );
      addToSetMap(threadsByCollectionId, row.collection_id, identity.threadId);
      addToSetMap(threadsByPackageSnapshotId, identity.packageSnapshotId, identity.threadId);
      if (row.change_set_id) {
        addToSetMap(threadsByChangeSetId, row.change_set_id, identity.threadId);
      }
    }
    collectionMaps = { threadsByChangeSetId, threadsByCollectionId, threadsByPackageSnapshotId };
    return collectionMaps;
  };

  const loadChangeSets = () => {
    if (changeSetMaps) return changeSetMaps;
    const allIds = new Set<string>();
    const byInputSnapshotId = new Map<string, string[]>();
    const byMaterializationId = new Map<string, string[]>();
    const evidenceRefsByChangeSetId = new Map<
      string,
      readonly { readonly kind: string; readonly ref: string }[]
    >();
    const rows = tx.all<{
      readonly schemaVersion: unknown;
      readonly change_set_id: string;
      readonly input_snapshot_id: string;
      readonly materialization_record_id: string;
      readonly payload_json: string;
    }>(
      `SELECT schema_version AS schemaVersion, change_set_id, input_snapshot_id, materialization_record_id, payload_json
       FROM workspace_change_sets
       WHERE workspace_id = ?`,
      workspaceId
    );
    for (const row of rows) {
      allIds.add(row.change_set_id);
      const byInput = byInputSnapshotId.get(row.input_snapshot_id) ?? [];
      byInput.push(row.change_set_id);
      byInputSnapshotId.set(row.input_snapshot_id, byInput);
      const byMat = byMaterializationId.get(row.materialization_record_id) ?? [];
      byMat.push(row.change_set_id);
      byMaterializationId.set(row.materialization_record_id, byMat);
      const parsed = readRetainedV1(
        row,
        () =>
          JSON.parse(row.payload_json) as {
            readonly evidenceRefs?: readonly { readonly kind: string; readonly ref: string }[];
          }
      );
      if (Array.isArray(parsed.evidenceRefs) && parsed.evidenceRefs.length > 0) {
        evidenceRefsByChangeSetId.set(row.change_set_id, parsed.evidenceRefs);
      }
    }
    changeSetMaps = { allIds, byInputSnapshotId, byMaterializationId, evidenceRefsByChangeSetId };
    return changeSetMaps;
  };

  const loadMaterializations = () => {
    if (materializationMaps) return materializationMaps;
    const allIds = new Set<string>();
    const evidenceById = new Map<
      string,
      readonly { readonly kind: string; readonly ref: string }[]
    >();
    const packageSnapshotById = new Map<string, string>();
    const idsByInputSnapshotId = new Map<string, string[]>();
    const rows = tx.all<{
      readonly schemaVersion: unknown;
      readonly materialization_record_id: string;
      readonly input_snapshot_id: string;
      readonly package_snapshot_id: string;
      readonly payload_json: string;
    }>(
      `SELECT schema_version AS schemaVersion, materialization_record_id, input_snapshot_id, package_snapshot_id, payload_json
       FROM workspace_materialization_records
       WHERE workspace_id = ?`,
      workspaceId
    );
    for (const row of rows) {
      allIds.add(row.materialization_record_id);
      packageSnapshotById.set(row.materialization_record_id, row.package_snapshot_id);
      const list = idsByInputSnapshotId.get(row.input_snapshot_id) ?? [];
      list.push(row.materialization_record_id);
      idsByInputSnapshotId.set(row.input_snapshot_id, list);
      const parsed = readRetainedV1(
        row,
        () =>
          JSON.parse(row.payload_json) as {
            readonly readinessEvidence?: readonly { readonly kind: string; readonly ref: string }[];
          }
      );
      if (Array.isArray(parsed.readinessEvidence) && parsed.readinessEvidence.length > 0) {
        evidenceById.set(row.materialization_record_id, parsed.readinessEvidence);
      }
    }
    materializationMaps = { allIds, evidenceById, packageSnapshotById, idsByInputSnapshotId };
    return materializationMaps;
  };

  const loadPackageThreads = () => {
    if (packageThreadMaps) return packageThreadMaps;
    const threadsByPackageSnapshotId = new Map<string, Set<string>>();
    const threadsByInputSnapshotId = new Map<string, Set<string>>();
    const threadsByMaterializationId = new Map<string, Set<string>>();

    for (const [pkgId, threads] of loadCollections().threadsByPackageSnapshotId) {
      for (const threadId of threads) {
        addToSetMap(threadsByPackageSnapshotId, pkgId, threadId);
      }
    }

    const { idsByInputSnapshotId, packageSnapshotById, evidenceById } = loadMaterializations();

    const inputRows = tx.all<{
      readonly input_snapshot_id: string;
      readonly resource_id: string;
    }>(
      `SELECT input_snapshot_id, resource_id
       FROM workspace_input_snapshots
       WHERE workspace_id = ?`,
      workspaceId
    );
    for (const row of inputRows) {
      const resolved = new Set<string>([
        ...resolveTurnThreadsFromId(row.resource_id, 'resource'),
        ...resolveTurnThreadsFromId(row.input_snapshot_id, 'wis'),
      ]);
      for (const threadId of resolved) {
        addToSetMap(threadsByInputSnapshotId, row.input_snapshot_id, threadId);
        for (const matId of idsByInputSnapshotId.get(row.input_snapshot_id) ?? []) {
          addToSetMap(threadsByMaterializationId, matId, threadId);
          const pkgId = packageSnapshotById.get(matId);
          if (pkgId) addToSetMap(threadsByPackageSnapshotId, pkgId, threadId);
        }
      }
    }

    for (const [matId, pkgId] of packageSnapshotById) {
      const resolved = new Set<string>([
        ...resolveTurnThreadsFromId(matId, 'wmr'),
        ...resolveTurnThreadsFromId(pkgId, 'package'),
        ...threadIdsFromEvidence(evidenceById.get(matId)),
      ]);
      for (const threadId of resolved) {
        addToSetMap(threadsByMaterializationId, matId, threadId);
        addToSetMap(threadsByPackageSnapshotId, pkgId, threadId);
      }
    }

    const callRows = tx.all<{
      readonly package_snapshot_id: string;
      readonly thread_id: string;
    }>(
      `SELECT DISTINCT package_snapshot_id, thread_id
       FROM capability_calls
       WHERE workspace_id = ? AND package_snapshot_id IS NOT NULL`,
      workspaceId
    );
    for (const row of callRows) {
      addToSetMap(threadsByPackageSnapshotId, row.package_snapshot_id, row.thread_id);
    }

    packageThreadMaps = {
      threadsByPackageSnapshotId,
      threadsByInputSnapshotId,
      threadsByMaterializationId,
    };
    return packageThreadMaps;
  };

  const loadReviews = () => {
    if (reviewById) return reviewById;
    const map = new Map<string, { readonly changeSetId: string; readonly artifactId: string }>();
    const rows = tx.all<{
      readonly review_id: string;
      readonly change_set_id: string;
      readonly artifact_id: string;
    }>(
      `SELECT review_id, change_set_id, artifact_id
       FROM staged_workspace_reviews
       WHERE workspace_id = ?`,
      workspaceId
    );
    for (const row of rows) {
      map.set(row.review_id, { changeSetId: row.change_set_id, artifactId: row.artifact_id });
    }
    reviewById = map;
    return reviewById;
  };

  const threadIdsFromEvidence = (
    evidenceRefs?: readonly { readonly kind: string; readonly ref: string }[]
  ): string[] => {
    if (!evidenceRefs || evidenceRefs.length === 0) return [];
    const { threadsByCollectionId } = loadCollections();
    const found: string[] = [];
    for (const ref of evidenceRefs) {
      if (ref.kind === 'thread' && ref.ref) {
        found.push(ref.ref);
      } else if (ref.kind === 'workspace-collection' && ref.ref) {
        for (const threadId of threadsByCollectionId.get(ref.ref) ?? []) {
          found.push(threadId);
        }
      }
    }
    return found;
  };

  const resolveThreadIds = (
    changeSetId: string | null | undefined,
    artifactIds?: readonly (string | null | undefined)[],
    evidenceRefs?: readonly { readonly kind: string; readonly ref: string }[]
  ): ReadonlySet<string> => {
    const found = new Set<string>();
    if (changeSetId) {
      for (const threadId of loadCollections().threadsByChangeSetId.get(changeSetId) ?? []) {
        found.add(threadId);
      }
    }
    if (artifactIds) {
      for (const artifactId of artifactIds) {
        if (!artifactId) continue;
        const origin = artifactOriginThread(tx, artifactId);
        if (typeof origin === 'string' && origin.length > 0) found.add(origin);
      }
    }
    for (const threadId of threadIdsFromEvidence(evidenceRefs)) {
      found.add(threadId);
    }
    if (changeSetId) {
      for (const threadId of threadIdsFromEvidence(
        loadChangeSets().evidenceRefsByChangeSetId.get(changeSetId)
      )) {
        found.add(threadId);
      }
    }
    return found;
  };

  const canReadAllThreads = (threads: ReadonlySet<string>): boolean => {
    if (threads.size === 0) return false;
    for (const threadId of threads) {
      if (!canReadThread(threadId)) return false;
    }
    return true;
  };

  const canReadChangeSet = (
    changeSetId: string,
    artifactIds?: readonly (string | null | undefined)[],
    evidenceRefs?: readonly { readonly kind: string; readonly ref: string }[]
  ): boolean => {
    if (caller.kind === 'core') return true;
    const threads = resolveThreadIds(changeSetId, artifactIds, evidenceRefs);
    return canReadAllThreads(threads);
  };

  const canReadReview = (
    reviewId: string,
    changeSetId?: string | null,
    artifactId?: string | null
  ): boolean => {
    if (caller.kind === 'core') return true;
    const stored = loadReviews().get(reviewId);
    const resolvedChangeSetId = changeSetId ?? stored?.changeSetId ?? null;
    const resolvedArtifactId = artifactId ?? stored?.artifactId ?? null;
    const threads = resolveThreadIds(resolvedChangeSetId, [resolvedArtifactId]);
    return canReadAllThreads(threads);
  };

  const canReadKnownChangeSetIds = (ids: readonly string[] | undefined): boolean => {
    if (caller.kind === 'core') return true;
    if (!ids || ids.length === 0) return false;
    return ids.every((id) => canReadChangeSet(id));
  };

  const canReadMaterialization = (
    materializationRecordId: string,
    readinessEvidence?: readonly { readonly kind: string; readonly ref: string }[]
  ): boolean => {
    if (caller.kind === 'core') return true;
    const linkedIds = loadChangeSets().byMaterializationId.get(materializationRecordId);
    const directThreads = new Set<string>(threadIdsFromEvidence(readinessEvidence));
    const pkgThreads = loadPackageThreads();
    for (const threadId of pkgThreads.threadsByMaterializationId.get(materializationRecordId) ??
      []) {
      directThreads.add(threadId);
    }
    const pkgId = loadMaterializations().packageSnapshotById.get(materializationRecordId);
    if (pkgId) {
      for (const threadId of pkgThreads.threadsByPackageSnapshotId.get(pkgId) ?? []) {
        directThreads.add(threadId);
      }
    }
    if ((!linkedIds || linkedIds.length === 0) && directThreads.size === 0) {
      return false;
    }
    if (linkedIds && linkedIds.length > 0 && !linkedIds.every((id) => canReadChangeSet(id))) {
      return false;
    }
    for (const threadId of directThreads) {
      if (!canReadThread(threadId)) return false;
    }
    return true;
  };

  return {
    canReadThread,
    canReadChangeSet,
    canReadReview,
    canReadInputSnapshot: (inputSnapshotId: string): boolean => {
      if (caller.kind === 'core') return true;
      const linkedChangeSets = loadChangeSets().byInputSnapshotId.get(inputSnapshotId);
      const directThreads = loadPackageThreads().threadsByInputSnapshotId.get(inputSnapshotId);
      const linkedMats = loadMaterializations().idsByInputSnapshotId.get(inputSnapshotId);
      if (
        (!linkedChangeSets || linkedChangeSets.length === 0) &&
        (!directThreads || directThreads.size === 0) &&
        (!linkedMats || linkedMats.length === 0)
      ) {
        return false;
      }
      if (
        linkedChangeSets &&
        linkedChangeSets.length > 0 &&
        !canReadKnownChangeSetIds(linkedChangeSets)
      ) {
        return false;
      }
      if (directThreads && directThreads.size > 0 && !canReadAllThreads(directThreads)) {
        return false;
      }
      if (linkedMats && linkedMats.length > 0) {
        const evidenceMap = loadMaterializations().evidenceById;
        if (!linkedMats.every((matId) => canReadMaterialization(matId, evidenceMap.get(matId)))) {
          return false;
        }
      }
      return true;
    },
    canReadMaterialization,
    canReadOutputManifest: (manifest: {
      readonly inputSnapshotId: string;
      readonly materializationRecordId: string;
      readonly artifactIds: readonly string[];
      readonly evidenceRefs: readonly { readonly kind: string; readonly ref: string }[];
    }): boolean => {
      if (caller.kind === 'core') return true;
      const matIds = loadChangeSets().byMaterializationId.get(manifest.materializationRecordId);
      const inputIds = loadChangeSets().byInputSnapshotId.get(manifest.inputSnapshotId);
      const artifactThreads = manifest.artifactIds
        .map((artifactId) => artifactOriginThread(tx, artifactId))
        .filter((origin): origin is string => typeof origin === 'string' && origin.length > 0);
      const evidenceThreads = threadIdsFromEvidence(manifest.evidenceRefs);
      const hasAnyLineage =
        (matIds !== undefined && matIds.length > 0) ||
        (inputIds !== undefined && inputIds.length > 0) ||
        artifactThreads.length > 0 ||
        evidenceThreads.length > 0;
      if (!hasAnyLineage) return false;
      if (matIds && matIds.length > 0 && !matIds.every((id) => canReadChangeSet(id))) return false;
      if (inputIds && inputIds.length > 0 && !inputIds.every((id) => canReadChangeSet(id))) {
        return false;
      }
      return artifactThreads.every(canReadThread) && evidenceThreads.every(canReadThread);
    },
    canReadBackendHandle: (handle: { readonly materializationRecordId: string }): boolean => {
      if (caller.kind === 'core') return true;
      const mats = loadMaterializations();
      if (!mats.allIds.has(handle.materializationRecordId)) return false;
      return canReadMaterialization(
        handle.materializationRecordId,
        mats.evidenceById.get(handle.materializationRecordId)
      );
    },
    canReadReconciliation: (record: {
      readonly id: string;
      readonly backendHandleSummary: Readonly<Record<string, unknown>>;
      readonly affectedRecordIds: readonly string[];
      readonly collectedOutputManifestIds: readonly string[];
    }): boolean => {
      if (caller.kind === 'core') return true;
      const threads = new Set<string>();
      const changeSetIds = new Set<string>();

      const identityObj = record.backendHandleSummary.identity;
      if (
        identityObj &&
        typeof identityObj === 'object' &&
        typeof (identityObj as { readonly threadId?: unknown }).threadId === 'string' &&
        (identityObj as { readonly threadId: string }).threadId.length > 0
      ) {
        threads.add((identityObj as { readonly threadId: string }).threadId);
      }
      if (
        typeof record.backendHandleSummary.threadId === 'string' &&
        record.backendHandleSummary.threadId.length > 0
      ) {
        threads.add(record.backendHandleSummary.threadId);
      }

      const collections = loadCollections();
      if (record.id.startsWith('wrr_capture_')) {
        for (const colThread of collections.threadsByCollectionId.get(
          record.id.slice('wrr_capture_'.length)
        ) ?? []) {
          threads.add(colThread);
        }
      }

      const csMaps = loadChangeSets();
      const reviews = loadReviews();
      for (const refId of [...record.affectedRecordIds, ...record.collectedOutputManifestIds]) {
        for (const fromCol of collections.threadsByCollectionId.get(refId) ?? []) {
          threads.add(fromCol);
        }
        for (const fromCs of collections.threadsByChangeSetId.get(refId) ?? []) {
          threads.add(fromCs);
        }
        if (csMaps.allIds.has(refId)) changeSetIds.add(refId);
        for (const csId of csMaps.byMaterializationId.get(refId) ?? []) changeSetIds.add(csId);
        for (const csId of csMaps.byInputSnapshotId.get(refId) ?? []) changeSetIds.add(csId);
        const rev = reviews.get(refId);
        if (rev) changeSetIds.add(rev.changeSetId);
        if (refId.startsWith('wom_')) changeSetIds.add(refId.slice('wom_'.length));
      }

      if (threads.size === 0 && changeSetIds.size === 0) return false;
      for (const threadId of threads) {
        if (!canReadThread(threadId)) return false;
      }
      for (const csId of changeSetIds) {
        if (!canReadChangeSet(csId)) return false;
      }
      return true;
    },
    canReadQuarantine: (record: { readonly lifecycleRecordIds: readonly string[] }): boolean => {
      if (caller.kind === 'core') return true;
      const collections = loadCollections();
      const csMaps = loadChangeSets();
      const reviews = loadReviews();
      const threads = new Set<string>();
      const changeSetIds = new Set<string>();
      for (const refId of record.lifecycleRecordIds) {
        for (const fromCol of collections.threadsByCollectionId.get(refId) ?? []) {
          threads.add(fromCol);
        }
        for (const fromCs of collections.threadsByChangeSetId.get(refId) ?? []) {
          threads.add(fromCs);
        }
        if (csMaps.allIds.has(refId)) changeSetIds.add(refId);
        for (const csId of csMaps.byMaterializationId.get(refId) ?? []) changeSetIds.add(csId);
        for (const csId of csMaps.byInputSnapshotId.get(refId) ?? []) changeSetIds.add(csId);
        const rev = reviews.get(refId);
        if (rev) changeSetIds.add(rev.changeSetId);
      }
      if (threads.size === 0 && changeSetIds.size === 0) return false;
      for (const threadId of threads) {
        if (!canReadThread(threadId)) return false;
      }
      for (const csId of changeSetIds) {
        if (!canReadChangeSet(csId)) return false;
      }
      return true;
    },
  };
}

/** Maps changeSetId -> `{ threadId, turnId }` for all collection-backed change sets in a Workspace. */
export function listCollectionOriginsByChangeSetIds(
  tx: StorageReadTx,
  workspaceId: string
): Record<string, { readonly threadId: string; readonly turnId: string }> {
  const rows = tx.all<{
    readonly schemaVersion: unknown;
    readonly change_set_id: string;
    readonly identity_json: string;
  }>(
    `SELECT schema_version AS schemaVersion, change_set_id, identity_json
     FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND change_set_id IS NOT NULL`,
    workspaceId
  );
  const origins: Record<string, { readonly threadId: string; readonly turnId: string }> = {};
  for (const row of rows) {
    const identity = readRetainedV1(row, () =>
      WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
    );
    origins[row.change_set_id] = { threadId: identity.threadId, turnId: identity.turnId };
  }
  return origins;
}

export interface TurnAttributedPath {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed' | 'mode_changed' | 'reverted';
  readonly binary: boolean;
  readonly oldPermissions?: string | undefined;
  readonly newPermissions?: string | undefined;
}

export interface PreviouslyRefusedChanges {
  readonly paths: string[];
  readonly reviewIds: string[];
}

export type TurnComparisonScope =
  | 'since_last_accepted'
  | 'since_work_start'
  | 'accepted_before_restore'
  | 'accepted_unknown';

export interface ReviewProjectionMeta {
  readonly superseded: boolean;
  readonly comparisonScope?: TurnComparisonScope | undefined;
  readonly unchangedAcceptedCount?: number | null | undefined;
  readonly previouslyRefused?: PreviouslyRefusedChanges | undefined;
}

export interface TurnChangesExtraReads {
  readonly coreTx?: StorageReadTx | undefined;
  readonly nanohostTx?: StorageReadTx | undefined;
  readonly nanohostUnavailable?: boolean | undefined;
}

function comparisonScopeOf(
  sourceKind: 'git' | 'non_git',
  comparedBy: CollectedFiles['comparedBy']
): TurnComparisonScope {
  if (sourceKind === 'git') return 'since_work_start';
  if (comparedBy === 'core') return 'accepted_before_restore';
  if (comparedBy === 'nobody') return 'accepted_unknown';
  return 'since_last_accepted';
}

function readAttachmentGeneration(identityJson: string): number | null {
  try {
    const parsed = JSON.parse(identityJson) as { readonly attachmentGeneration?: unknown };
    return typeof parsed.attachmentGeneration === 'number' &&
      Number.isInteger(parsed.attachmentGeneration) &&
      parsed.attachmentGeneration > 0
      ? parsed.attachmentGeneration
      : null;
  } catch {
    return null;
  }
}

type EmptiedDirectoryOutcome =
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'known';
      readonly changedPaths: WorkspaceChangedPath[];
      readonly fingerprints: ReadonlyMap<string, CandidatePathFingerprint>;
    };

/**
 * Checks whether a non-Git `no_new_head` collection represents an emptied directory when files
 * were accepted earlier. Uses ONLY the stored transfer request in `core.sqlite:host_desired_objects`
 * (requiring BOTH `acceptedBase` and `lastCaptured` to equal `EMPTY_DIRECTORY`), never the cursor.
 */
function readEmptiedDirectoryOutcome(
  tx: StorageReadTx,
  extra: TurnChangesExtraReads | undefined,
  row: {
    readonly rowid: number;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sandboxId: string;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly collectionId: string;
  }
): EmptiedDirectoryOutcome | null {
  if (!extra?.coreTx) return null;
  // Cheap Workspace check first: without an earlier accepted review, an emptied directory has no missing accepted files.
  const hasPriorAccepted = tx.get<{ readonly found: 1 }>(
    `SELECT 1 AS found
     FROM workspace_snapshot_collections c
     JOIN staged_workspace_reviews r
       ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id
     WHERE c.workspace_id = ?
       AND c.storage_ref = ?
       AND c.work_slot = ?
       AND c.rowid < ?
       AND r.status = 'accepted'
     LIMIT 1`,
    row.workspaceId,
    row.storageRef,
    row.workSlot,
    row.rowid
  );
  if (!hasPriorAccepted) return null;
  const spec = readCommittedNoNewHeadSpecInTx(
    extra.coreTx,
    {
      workspaceId: row.workspaceId,
      threadId: row.threadId,
      turnId: row.turnId,
      launchId: row.launchId,
      packageSnapshotId: row.packageSnapshotId,
      sandboxId: row.sandboxId,
      storageRef: row.storageRef,
      workSlot: row.workSlot,
      collectionId: row.collectionId,
    },
    extra.nanohostTx
  );
  if (
    !spec ||
    !sameWorkspaceSnapshot(spec.acceptedBase, EMPTY_DIRECTORY) ||
    !sameWorkspaceSnapshot(spec.lastCaptured, EMPTY_DIRECTORY)
  ) {
    return null;
  }
  const acceptedState = readAcceptedFilesState(
    tx,
    { workspaceId: row.workspaceId, storageRef: row.storageRef, workSlot: row.workSlot },
    row.rowid
  );
  if (acceptedState.kind === 'none') return null;
  if (acceptedState.kind === 'unknown') return { kind: 'unknown' };
  if (acceptedState.accepted.files.size === 0) return null;
  const fingerprints = new Map<string, CandidatePathFingerprint>();
  const changedPaths: WorkspaceChangedPath[] = [...acceptedState.accepted.files.entries()]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([path, file]) => {
      fingerprints.set(path, {
        path,
        status: 'deleted',
        binary: file.binary,
        postBlobId: null,
        ...(file.permissions ? { oldPermissions: file.permissions } : {}),
      });
      return WorkspaceChangedPathSchema.parse({
        path,
        status: 'deleted',
        binary: file.binary,
        ...(file.permissions ? { oldPermissions: file.permissions } : {}),
      });
    });
  return { kind: 'known', changedPaths, fingerprints };
}

function samePathPostImage(a: CandidatePathFingerprint, b: CandidatePathFingerprint): boolean {
  return (
    a.status === b.status &&
    a.postBlobId === b.postBlobId &&
    (a.newPermissions ?? null) === (b.newPermissions ?? null)
  );
}

/**
 * Computes live which paths in `currentFingerprints` still carry the exact post-image of an
 * earlier refused (`rejected`) review on the same slot that has no later accepted review (B-4).
 * Never written into stored `riskSummary`.
 */
export function computePreviouslyRefusedChanges(
  tx: StorageReadTx,
  workspaceId: string,
  slot: {
    readonly rowid: number;
    readonly storageRef: string;
    readonly workSlot: string;
  },
  currentFingerprints: ReadonlyMap<string, CandidatePathFingerprint>,
  canReadThread: (threadId: string) => boolean
): PreviouslyRefusedChanges {
  if (currentFingerprints.size === 0) return { paths: [], reviewIds: [] };
  const lastAccepted = tx.get<{ readonly rowid: number | null }>(
    `SELECT MAX(c.rowid) AS rowid
     FROM workspace_snapshot_collections c
     JOIN staged_workspace_reviews r
       ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id
     WHERE c.workspace_id = ?
       AND c.storage_ref = ?
       AND c.work_slot = ?
       AND c.rowid < ?
       AND r.status = 'accepted'`,
    workspaceId,
    slot.storageRef,
    slot.workSlot,
    slot.rowid
  );
  const afterRowid = lastAccepted?.rowid ?? 0;
  const rows = tx.all<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly review_id: string;
    readonly identity_json: string;
    readonly result_json: string;
    readonly candidate: Buffer | null;
  }>(
    `SELECT c.rowid AS rowid, c.schema_version AS schemaVersion, r.review_id, c.identity_json, c.result_json, c.candidate
     FROM workspace_snapshot_collections c
     JOIN staged_workspace_reviews r
       ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id
     WHERE c.workspace_id = ?
       AND c.storage_ref = ?
       AND c.work_slot = ?
       AND c.rowid > ?
       AND c.rowid < ?
       AND r.status = 'rejected'
     ORDER BY c.rowid ASC`,
    workspaceId,
    slot.storageRef,
    slot.workSlot,
    afterRowid,
    slot.rowid
  );
  const matchedPaths = new Set<string>();
  const matchedReviewIds = new Set<string>();
  for (const row of rows) {
    if (!row.candidate) continue;
    let parsedResult: Record<string, unknown>;
    try {
      parsedResult = JSON.parse(row.result_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const baseParsed = SnapshotPairSchema.safeParse(parsedResult.acceptedBase);
    let earlierThreadId: string | null = null;
    try {
      earlierThreadId = readRetainedV1(row, () =>
        WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
      ).threadId;
    } catch {
      earlierThreadId = null;
    }
    const canNameReview = earlierThreadId !== null && canReadThread(earlierThreadId);
    const { pathFingerprints: earlierFingerprints } = readCollectedFiles(
      tx,
      { ...slot, workspaceId },
      {
        rowid: row.rowid,
        acceptedBase: baseParsed.success ? baseParsed.data : null,
        candidate: row.candidate,
      }
    );
    for (const [path, currentFp] of currentFingerprints) {
      const earlierFp = earlierFingerprints.get(path);
      if (earlierFp && samePathPostImage(currentFp, earlierFp)) {
        matchedPaths.add(path);
        if (canNameReview) matchedReviewIds.add(row.review_id);
      }
    }
  }
  return {
    paths: [...matchedPaths].sort(compareCodeUnits),
    reviewIds: [...matchedReviewIds].sort(compareCodeUnits),
  };
}

/** Reads derived read-time review metadata (superseded, comparisonScope, previouslyRefused). */
export function readReviewProjectionMeta(
  tx: StorageReadTx,
  workspaceId: string,
  changeSetId: string,
  reviewStatus: string,
  canReadThread: (threadId: string) => boolean
): ReviewProjectionMeta {
  const origin = readCollectionByChangeSetId(tx, workspaceId, changeSetId);
  if (!origin) return { superseded: false };
  const superseded =
    reviewStatus === 'pending' && isCollectionReviewSuperseded(tx, workspaceId, origin);
  const row = tx.get<{ readonly candidate: Buffer | null }>(
    `SELECT candidate FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND rowid = ?`,
    workspaceId,
    origin.rowid
  );
  const sourceKind: 'git' | 'non_git' = origin.acceptedCommit !== null ? 'git' : 'non_git';
  const collected = row?.candidate
    ? readCollectedFiles(tx, { ...origin, workspaceId }, { ...origin, candidate: row.candidate })
    : null;
  const comparisonScope = comparisonScopeOf(sourceKind, collected?.comparedBy ?? 'host');
  const unchangedAcceptedCount =
    sourceKind === 'non_git' && collected?.comparedBy === 'core' ? collected.sameCount : null;
  const previouslyRefused =
    origin.acceptedCommit === null && collected
      ? computePreviouslyRefusedChanges(
          tx,
          workspaceId,
          origin,
          collected.pathFingerprints,
          canReadThread
        )
      : { paths: [], reviewIds: [] };
  return { superseded, comparisonScope, unchangedAcceptedCount, previouslyRefused };
}

/**
 * Derives per-Turn attributed paths (B2 + B-1) by comparing the current collection against the
 * immediately preceding state on the same slot (handling intervening accepts and full `empty`
 * reverts, and reporting `unavailable_prior_turn` when an earlier Turn's files were unavailable).
 */
function computeTurnAttribution(
  tx: StorageReadTx,
  workspaceId: string,
  current: {
    readonly rowid: number;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly outcome: string;
    readonly acceptedBase: { readonly tree: string; readonly manifest: string } | null;
    readonly attachmentGeneration?: number | null | undefined;
    readonly comparedBy?: CollectedFiles['comparedBy'] | undefined;
    readonly fingerprints: ReadonlyMap<string, CandidatePathFingerprint>;
  },
  canReadThread: (threadId: string) => boolean,
  extra?: TurnChangesExtraReads
): {
  readonly turnAttribution: 'exact' | 'unavailable_prior_turn';
  readonly turnChangedPaths: TurnAttributedPath[];
} {
  // Read lightweight metadata first so older candidate blobs are never loaded into memory (N6-B1).
  const priorRows = tx.all<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly identity_json: string;
    readonly result_json: string;
    readonly isAccepted: 0 | 1;
  }>(
    `SELECT rowid, schema_version AS schemaVersion, identity_json, result_json,
            EXISTS (
              SELECT 1 FROM staged_workspace_reviews r
              WHERE r.workspace_id = workspace_snapshot_collections.workspace_id
                AND r.change_set_id = workspace_snapshot_collections.change_set_id
                AND r.status = 'accepted'
            ) AS isAccepted
     FROM workspace_snapshot_collections
     WHERE workspace_id = ?
       AND storage_ref = ?
       AND work_slot = ?
       AND rowid < ?
     ORDER BY rowid DESC`,
    workspaceId,
    current.storageRef,
    current.workSlot,
    current.rowid
  );

  // A lost or unreadable Host store keeps Threads open, but attribution cannot claim exactness (A-STO-25).
  if (extra?.nanohostUnavailable) {
    return { turnAttribution: 'unavailable_prior_turn', turnChangedPaths: [] };
  }

  // Check whether any unrecorded Worker may have worked in this directory between the preceding
  // recorded collection and this one (e.g. after a restore), even when the Host still has both states.
  if (
    extra?.coreTx &&
    extra?.nanohostTx &&
    current.attachmentGeneration !== undefined &&
    current.attachmentGeneration !== null
  ) {
    const afterGeneration = priorRows[0]
      ? (readAttachmentGeneration(priorRows[0].identity_json) ?? 0)
      : 0;
    if (current.attachmentGeneration > afterGeneration) {
      let unrecorded: ReturnType<typeof listAttachedWorkersInTx>;
      try {
        unrecorded = listAttachedWorkersInTx(
          extra.coreTx,
          extra.nanohostTx,
          {
            workspaceId,
            storageRef: current.storageRef,
            workSlot: current.workSlot,
            afterGeneration,
            beforeGeneration: current.attachmentGeneration,
          },
          { onUnknownAttempt: 'include' }
        );
      } catch {
        return { turnAttribution: 'unavailable_prior_turn', turnChangedPaths: [] };
      }
      if (unrecorded.length > 0) {
        // Exclude every launch that already has its own collection row (e.g. out-of-order collection).
        const recordedLaunchIds = new Set<string>();
        const allSlotRows = tx.all<{ readonly identity_json: string }>(
          `SELECT identity_json
           FROM workspace_snapshot_collections
           WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?`,
          workspaceId,
          current.storageRef,
          current.workSlot
        );
        for (const slotRow of allSlotRows) {
          try {
            const parsedId = JSON.parse(slotRow.identity_json) as { readonly launchId?: unknown };
            if (typeof parsedId.launchId === 'string') recordedLaunchIds.add(parsedId.launchId);
          } catch {
            // Ignore malformed rows; they cannot match a recorded launch.
          }
        }
        if (unrecorded.some((worker) => !recordedLaunchIds.has(worker.launchId))) {
          return { turnAttribution: 'unavailable_prior_turn', turnChangedPaths: [] };
        }
      }
    }
  }

  if (current.outcome === 'no_new_head') {
    return { turnAttribution: 'exact', turnChangedPaths: [] };
  }

  let priorCandidateFingerprints: ReadonlyMap<string, CandidatePathFingerprint> | null = null;
  let priorThreadId: string | null = null;
  for (const prior of priorRows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(prior.result_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const priorOutcome = String(parsed.outcome ?? '');
    if (priorOutcome === 'unavailable') {
      return { turnAttribution: 'unavailable_prior_turn', turnChangedPaths: [] };
    }
    if (priorOutcome === 'candidate' || priorOutcome === 'empty') {
      const priorBase = SnapshotPairSchema.safeParse(parsed.acceptedBase);
      if (
        current.acceptedBase &&
        priorBase.success &&
        priorOutcome === 'candidate' &&
        // The base can be the empty directory again after an accept, when the Host lost the files.
        prior.isAccepted === 0
      ) {
        const sameBase = sameWorkspaceSnapshot(priorBase.data, current.acceptedBase);
        if (sameBase || current.comparedBy !== 'nobody') {
          const blobRow = tx.get<{ readonly candidate: Buffer | null }>(
            `SELECT candidate
             FROM workspace_snapshot_collections
             WHERE workspace_id = ? AND rowid = ?`,
            workspaceId,
            prior.rowid
          );
          if (blobRow?.candidate) {
            const priorFiles = readCollectedFiles(
              tx,
              { ...current, workspaceId },
              { rowid: prior.rowid, acceptedBase: priorBase.data, candidate: blobRow.candidate }
            );
            if (sameBase || priorFiles.comparedBy !== 'nobody') {
              priorCandidateFingerprints = priorFiles.pathFingerprints;
              try {
                priorThreadId = readRetainedV1(prior, () =>
                  WorkspaceCollectionIdentitySchema.parse(JSON.parse(prior.identity_json))
                ).threadId;
              } catch {
                priorThreadId = null;
              }
            }
          }
        }
      }
      // If an accept moved acceptedBase in between (or prior was 'empty'), the preceding state
      // relative to current.acceptedBase is empty (priorCandidateFingerprints stays null).
      break;
    }
  }

  const attributed: TurnAttributedPath[] = [];
  for (const [path, cur] of current.fingerprints) {
    const prev = priorCandidateFingerprints?.get(path);
    if (!prev || !samePathPostImage(cur, prev)) {
      attributed.push({
        path,
        status: cur.status,
        binary: cur.binary,
        ...(cur.oldPermissions ? { oldPermissions: cur.oldPermissions } : {}),
        ...(cur.newPermissions ? { newPermissions: cur.newPermissions } : {}),
      });
    }
  }
  const canShowPriorReverted = priorThreadId !== null && canReadThread(priorThreadId);
  if (priorCandidateFingerprints && canShowPriorReverted) {
    for (const [path, prev] of priorCandidateFingerprints) {
      if (!current.fingerprints.has(path)) {
        attributed.push({
          path,
          status: 'reverted',
          binary: prev.binary,
          ...(prev.oldPermissions ? { oldPermissions: prev.oldPermissions } : {}),
          ...(prev.newPermissions ? { newPermissions: prev.newPermissions } : {}),
        });
      }
    }
  }
  attributed.sort((left, right) => compareCodeUnits(left.path, right.path));
  return { turnAttribution: 'exact', turnChangedPaths: attributed };
}

/** Counts files attributed to one Turn for timeline run statistics (N2 + N4-B2). */
export function countTurnCollectedFilesInTx(
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string,
  canReadThread: (threadId: string) => boolean,
  extra?: TurnChangesExtraReads
): number {
  const row = tx.get<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly storage_ref: string;
    readonly work_slot: string;
    readonly collection_id: string;
    readonly identity_json: string;
    readonly result_json: string;
    readonly candidate: Buffer | null;
  }>(
    `SELECT rowid, schema_version AS schemaVersion, storage_ref, work_slot, collection_id, identity_json, result_json, candidate
     FROM workspace_snapshot_collections
     WHERE workspace_id = ?
       AND json_extract(identity_json, '$.threadId') = ?
       AND json_extract(identity_json, '$.turnId') = ?
     ORDER BY rowid DESC LIMIT 1`,
    workspaceId,
    threadId,
    turnId
  );
  if (!row) return 0;
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(row.result_json) as Record<string, unknown>;
  } catch {
    return 0;
  }
  const outcome = String(result.outcome ?? '');
  const parsedBase = SnapshotPairSchema.safeParse(result.acceptedBase);
  const acceptedBase = parsedBase.success ? parsedBase.data : null;
  const attachmentGeneration = readAttachmentGeneration(row.identity_json);
  if (outcome === 'empty') {
    return computeTurnAttribution(
      tx,
      workspaceId,
      {
        rowid: row.rowid,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
        outcome: 'empty',
        acceptedBase,
        attachmentGeneration,
        fingerprints: new Map(),
      },
      canReadThread,
      extra
    ).turnChangedPaths.length;
  }
  if (outcome === 'no_new_head' && typeof result.acceptedCommit !== 'string') {
    let parsedIdentity: z.infer<typeof WorkspaceCollectionIdentitySchema> | null = null;
    try {
      parsedIdentity = readRetainedV1(row, () =>
        WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
      );
    } catch {
      parsedIdentity = null;
    }
    const emptied = parsedIdentity
      ? readEmptiedDirectoryOutcome(tx, extra, {
          rowid: row.rowid,
          workspaceId,
          threadId: parsedIdentity.threadId,
          turnId: parsedIdentity.turnId,
          launchId: parsedIdentity.launchId,
          packageSnapshotId: parsedIdentity.packageSnapshotId,
          sandboxId: parsedIdentity.sandboxId,
          storageRef: row.storage_ref,
          workSlot: row.work_slot,
          collectionId: row.collection_id,
        })
      : null;
    if (emptied?.kind !== 'known') return 0;
    const attribution = computeTurnAttribution(
      tx,
      workspaceId,
      {
        rowid: row.rowid,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
        outcome: 'candidate',
        acceptedBase: EMPTY_DIRECTORY,
        attachmentGeneration,
        comparedBy: 'core',
        fingerprints: emptied.fingerprints,
      },
      canReadThread,
      extra
    );
    return attribution.turnAttribution === 'exact'
      ? attribution.turnChangedPaths.length
      : emptied.changedPaths.length;
  }
  if (outcome !== 'candidate' || !row.candidate) return 0;
  const files = readCollectedFiles(
    tx,
    { workspaceId, storageRef: row.storage_ref, workSlot: row.work_slot },
    { rowid: row.rowid, acceptedBase, candidate: row.candidate }
  );
  const attribution = computeTurnAttribution(
    tx,
    workspaceId,
    {
      rowid: row.rowid,
      storageRef: row.storage_ref,
      workSlot: row.work_slot,
      outcome: 'candidate',
      acceptedBase,
      attachmentGeneration,
      comparedBy: files.comparedBy,
      fingerprints: files.pathFingerprints,
    },
    canReadThread,
    extra
  );
  return attribution.turnAttribution === 'exact'
    ? attribution.turnChangedPaths.length
    : files.changedPaths.length;
}

export interface StoredTurnWorkspaceChanges {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly status: 'changed' | 'unchanged' | 'unavailable' | 'none';
  readonly sourceKind: 'git' | 'non_git' | null;
  readonly comparisonScope: TurnComparisonScope | null;
  readonly unchangedAcceptedCount: number | null;
  readonly isDirectoryEmpty?: boolean | undefined;
  readonly turnAttribution: 'exact' | 'unavailable_prior_turn' | null;
  readonly unavailableCause: string | null;
  readonly collectionId: string | null;
  readonly turnChangedPaths: TurnAttributedPath[];
  readonly changedPaths: WorkspaceChangedPath[];
  readonly diffSummary: {
    readonly filesChanged: number;
    readonly additions: number;
    readonly deletions: number;
  } | null;
  readonly patchPayload: WorkspaceSyncReviewPatchPayload | null;
  readonly review: {
    readonly reviewId: string;
    readonly changeSetId: string;
    readonly artifactId: string;
    readonly status: 'pending' | 'accepted' | 'needs_refinement' | 'rejected' | 'blocked';
    readonly superseded: boolean;
    readonly canDecide: boolean;
    readonly previouslyRefused: PreviouslyRefusedChanges;
    readonly updatedAt: string;
  } | null;
}

/** Reads collected file changes and optional non-Git review for one Turn. */
export function readTurnWorkspaceChangesInDb(
  db: Pick<WorkspaceDb, 'sqlite'>,
  tx: StorageReadTx,
  workspaceId: string,
  threadId: string,
  turnId: string,
  canReadThread: (threadId: string) => boolean,
  extra?: TurnChangesExtraReads
): StoredTurnWorkspaceChanges {
  const row = tx.get<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly storage_ref: string;
    readonly work_slot: string;
    readonly collection_id: string;
    readonly identity_json: string;
    readonly result_json: string;
    readonly candidate: Buffer | null;
    readonly change_set_id: string | null;
  }>(
    `SELECT rowid, schema_version AS schemaVersion, storage_ref, work_slot, collection_id, identity_json, result_json, candidate, change_set_id
     FROM workspace_snapshot_collections
     WHERE workspace_id = ?
       AND json_extract(identity_json, '$.threadId') = ?
       AND json_extract(identity_json, '$.turnId') = ?
     ORDER BY rowid DESC LIMIT 1`,
    workspaceId,
    threadId,
    turnId
  );

  if (!row) {
    return {
      workspaceId,
      threadId,
      turnId,
      status: 'none',
      sourceKind: null,
      comparisonScope: null,
      unchangedAcceptedCount: null,
      turnAttribution: null,
      unavailableCause: null,
      collectionId: null,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  const identity: WorkspaceCollectionIdentity = readRetainedV1(row, () =>
    WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
  );
  const result = JSON.parse(row.result_json) as Record<string, unknown>;
  const outcome = String(result.outcome ?? '');

  if (outcome === 'unavailable') {
    return {
      workspaceId,
      threadId,
      turnId,
      status: 'unavailable',
      sourceKind: null,
      comparisonScope: null,
      unchangedAcceptedCount: null,
      turnAttribution: null,
      unavailableCause: typeof result.cause === 'string' ? result.cause : 'unknown',
      collectionId: identity.collectionId,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  const sourceKind: 'git' | 'non_git' =
    typeof result.acceptedCommit === 'string' ? 'git' : 'non_git';
  const defaultScope: TurnComparisonScope =
    sourceKind === 'git' ? 'since_work_start' : 'since_last_accepted';
  const parsedAcceptedBase = SnapshotPairSchema.safeParse(result.acceptedBase);
  const acceptedBase = parsedAcceptedBase.success ? parsedAcceptedBase.data : null;

  if (outcome === 'empty') {
    const attribution = computeTurnAttribution(
      tx,
      workspaceId,
      {
        rowid: row.rowid,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
        outcome: 'empty',
        acceptedBase,
        attachmentGeneration: identity.attachmentGeneration,
        fingerprints: new Map(),
      },
      canReadThread,
      extra
    );
    return {
      workspaceId,
      threadId,
      turnId,
      status: attribution.turnChangedPaths.length > 0 ? 'changed' : 'unchanged',
      sourceKind,
      comparisonScope: defaultScope,
      unchangedAcceptedCount: null,
      turnAttribution: attribution.turnAttribution,
      unavailableCause: null,
      collectionId: identity.collectionId,
      turnChangedPaths: attribution.turnChangedPaths,
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  if (outcome !== 'candidate' || !row.candidate) {
    if (outcome === 'no_new_head' && sourceKind === 'non_git') {
      const emptied = readEmptiedDirectoryOutcome(tx, extra, {
        rowid: row.rowid,
        workspaceId,
        threadId: identity.threadId,
        turnId: identity.turnId,
        launchId: identity.launchId,
        packageSnapshotId: identity.packageSnapshotId,
        sandboxId: identity.sandboxId,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
        collectionId: row.collection_id,
      });
      if (emptied?.kind === 'known') {
        const attribution = computeTurnAttribution(
          tx,
          workspaceId,
          {
            rowid: row.rowid,
            storageRef: row.storage_ref,
            workSlot: row.work_slot,
            outcome: 'candidate',
            acceptedBase: EMPTY_DIRECTORY,
            attachmentGeneration: identity.attachmentGeneration,
            comparedBy: 'core',
            fingerprints: emptied.fingerprints,
          },
          canReadThread,
          extra
        );
        return {
          workspaceId,
          threadId,
          turnId,
          status: 'changed',
          sourceKind,
          comparisonScope: 'accepted_before_restore',
          unchangedAcceptedCount: 0,
          isDirectoryEmpty: true,
          turnAttribution: attribution.turnAttribution,
          unavailableCause: null,
          collectionId: identity.collectionId,
          turnChangedPaths: attribution.turnChangedPaths,
          changedPaths: emptied.changedPaths,
          diffSummary: {
            filesChanged: emptied.changedPaths.length,
            additions: 0,
            deletions: 0,
          },
          patchPayload: null,
          review: null,
        };
      }
      if (emptied?.kind === 'unknown') {
        const attribution = computeTurnAttribution(
          tx,
          workspaceId,
          {
            rowid: row.rowid,
            storageRef: row.storage_ref,
            workSlot: row.work_slot,
            outcome: 'no_new_head',
            acceptedBase: EMPTY_DIRECTORY,
            attachmentGeneration: identity.attachmentGeneration,
            comparedBy: 'nobody',
            fingerprints: new Map(),
          },
          canReadThread,
          extra
        );
        return {
          workspaceId,
          threadId,
          turnId,
          status: 'changed',
          sourceKind,
          comparisonScope: 'accepted_unknown',
          unchangedAcceptedCount: null,
          isDirectoryEmpty: true,
          turnAttribution: attribution.turnAttribution,
          unavailableCause: null,
          collectionId: identity.collectionId,
          turnChangedPaths: [],
          changedPaths: [],
          diffSummary: null,
          patchPayload: null,
          review: null,
        };
      }
    }
    const attribution = computeTurnAttribution(
      tx,
      workspaceId,
      {
        rowid: row.rowid,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
        outcome: 'no_new_head',
        acceptedBase,
        attachmentGeneration: identity.attachmentGeneration,
        fingerprints: new Map(),
      },
      canReadThread,
      extra
    );
    return {
      workspaceId,
      threadId,
      turnId,
      status: 'unchanged',
      sourceKind,
      comparisonScope: defaultScope,
      unchangedAcceptedCount: null,
      turnAttribution: attribution.turnAttribution,
      unavailableCause: null,
      collectionId: identity.collectionId,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  const files = readCollectedFiles(
    tx,
    { workspaceId, storageRef: row.storage_ref, workSlot: row.work_slot },
    { rowid: row.rowid, acceptedBase, candidate: row.candidate }
  );
  const comparisonScope = comparisonScopeOf(sourceKind, files.comparedBy);
  const unchangedAcceptedCount =
    sourceKind === 'non_git' && files.comparedBy === 'core' ? files.sameCount : null;
  const attribution = computeTurnAttribution(
    tx,
    workspaceId,
    {
      rowid: row.rowid,
      storageRef: row.storage_ref,
      workSlot: row.work_slot,
      outcome: 'candidate',
      acceptedBase,
      attachmentGeneration: identity.attachmentGeneration,
      comparedBy: files.comparedBy,
      fingerprints: files.pathFingerprints,
    },
    canReadThread,
    extra
  );
  const previouslyRefused =
    sourceKind === 'non_git' && acceptedBase
      ? computePreviouslyRefusedChanges(
          tx,
          workspaceId,
          {
            rowid: row.rowid,
            storageRef: row.storage_ref,
            workSlot: row.work_slot,
          },
          files.pathFingerprints,
          canReadThread
        )
      : { paths: [], reviewIds: [] };

  let changedPaths: WorkspaceChangedPath[] = [...files.changedPaths];
  let patchPayload = files.patchPayload;
  let diffSummary =
    changedPaths.length > 0
      ? {
          filesChanged: changedPaths.length,
          additions: files.additions,
          deletions: files.deletions,
        }
      : null;
  let reviewSummary: StoredTurnWorkspaceChanges['review'] = null;

  if (row.change_set_id) {
    const storedChangeSet = requireWorkspaceChangeSet(db, workspaceId, row.change_set_id);
    changedPaths = [...storedChangeSet.changedPaths];
    const reviewRow = tx.get<{ readonly review_id: string }>(
      `SELECT review_id FROM staged_workspace_reviews
       WHERE workspace_id = ? AND change_set_id = ?
       ORDER BY updated_at DESC, review_id DESC LIMIT 1`,
      workspaceId,
      row.change_set_id
    );
    if (reviewRow) {
      const reviewItem = getWorkspaceSyncReview(db, workspaceId, reviewRow.review_id);
      if (reviewItem) {
        patchPayload = reviewItem.patchPayload;
        diffSummary = reviewItem.review.diffSummary;
        const superseded =
          reviewItem.review.status === 'pending' &&
          isChangeSetSuperseded(tx, workspaceId, reviewItem.changeSet.id);
        reviewSummary = {
          reviewId: reviewItem.review.id,
          changeSetId: reviewItem.changeSet.id,
          artifactId: reviewItem.artifactId,
          status: reviewItem.review.status,
          superseded,
          canDecide: false,
          previouslyRefused,
          updatedAt: reviewItem.review.updatedAt,
        };
      }
    }
  }

  if (changedPaths.length === 0 && attribution.turnChangedPaths.length === 0) {
    return {
      workspaceId,
      threadId,
      turnId,
      status: 'unchanged',
      sourceKind,
      comparisonScope,
      unchangedAcceptedCount,
      turnAttribution: attribution.turnAttribution,
      unavailableCause: null,
      collectionId: identity.collectionId,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  return {
    workspaceId,
    threadId,
    turnId,
    status: 'changed',
    sourceKind,
    comparisonScope,
    unchangedAcceptedCount,
    turnAttribution: attribution.turnAttribution,
    unavailableCause: null,
    collectionId: identity.collectionId,
    turnChangedPaths: attribution.turnChangedPaths,
    changedPaths,
    diffSummary,
    patchPayload,
    review: reviewSummary,
  };
}
