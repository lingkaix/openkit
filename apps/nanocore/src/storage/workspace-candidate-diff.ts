import { isUtf8 } from 'node:buffer';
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
  WorkspaceRelativePathSchema,
  type WorkspaceSyncReviewPatchPayload,
  WorkspaceSyncReviewPatchPayloadSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { readThreadRow } from '../runtime/history-records.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-binding-records.js';
import { sameWorkspaceSnapshot } from '../runtime/workspace-collect-wire.js';
import {
  readWorkspaceSnapshotCursor,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
  type WorkspaceCollectionOutcome,
} from '../runtime/workspace-snapshot-chain.js';
import { artifactOriginThread } from './artifacts/artifact-version-records.js';
import type { StorageReadTx, StorageWriteTx } from './core-write-operation-table.js';
import type { WorkspaceDb } from './db.js';
import { mayReadThreadRecord, type StorageCaller } from './storage-caller.js';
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

const MODE_DELTA_HEADER = Buffer.from('openkit-full-mode-delta\n');
const TEXT_PATCH_BYTE_LIMIT = 1024 * 1024;

function deterministicId(prefix: string, parts: readonly string[]): string {
  return `${prefix}_${sha256CanonicalJson([prefix, ...parts]).slice(0, 24)}`;
}

export interface CandidatePathFingerprint {
  readonly path: string;
  readonly status: WorkspaceChangedPath['status'];
  readonly binary: boolean;
  readonly postBlobId: string | null;
  readonly oldPermissions?: string | undefined;
  readonly newPermissions?: string | undefined;
}

export interface ParsedCandidateDiff {
  readonly changedPaths: readonly WorkspaceChangedPath[];
  readonly pathFingerprints: ReadonlyMap<string, CandidatePathFingerprint>;
  readonly additions: number;
  readonly deletions: number;
  readonly patchBytes: Buffer;
  readonly patchPayload: WorkspaceSyncReviewPatchPayload | null;
}

interface MutablePathEntry {
  path: string;
  status: WorkspaceChangedPath['status'];
  binary: boolean;
  postBlobId: string | null;
  diffLines: string[];
  oldPermissions?: string | undefined;
  newPermissions?: string | undefined;
  hasContentChange: boolean;
}

function normalizeGitMode(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (/^[0-7]{6}$/.test(trimmed)) return `0${trimmed.slice(-3)}`;
  if (/^[0-7]{4}$/.test(trimmed)) return trimmed;
  return undefined;
}

/** Unescapes a Git C-quoted path token (without outer quotes). */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < quoted.length; i += 1) {
    const ch = quoted[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = quoted[i + 1];
    if (next === undefined) break;
    if (next >= '0' && next <= '7' && i + 3 < quoted.length) {
      const oct = quoted.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
        continue;
      }
    }
    i += 1;
    switch (next) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      default:
        bytes.push(...Buffer.from(next, 'utf8'));
        break;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffGitHeader(line: string): string | null {
  const rest = line.slice('diff --git '.length);
  if (!rest) return null;
  let aPath: string;
  let bPath: string;
  if (rest.startsWith('"')) {
    let i = 1;
    let escaped = false;
    for (; i < rest.length; i += 1) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (rest[i] === '\\') {
        escaped = true;
        continue;
      }
      if (rest[i] === '"') break;
    }
    aPath = unquoteGitPath(rest.slice(1, i));
    const tail = rest.slice(i + 1).trimStart();
    if (tail.startsWith('"') && tail.endsWith('"') && tail.length >= 2) {
      bPath = unquoteGitPath(tail.slice(1, -1));
    } else {
      bPath = tail;
    }
  } else {
    const marker = ' b/';
    const splitAt = rest.indexOf(marker);
    if (splitAt === -1) return null;
    aPath = rest.slice(0, splitAt);
    bPath = rest.slice(splitAt + 1);
  }
  const normalized = bPath.startsWith('b/')
    ? bPath.slice(2)
    : aPath.startsWith('a/')
      ? aPath.slice(2)
      : bPath;
  const parsed = WorkspaceRelativePathSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

/** Splits optional trailing `openkit-full-mode-delta` block from unified git diff bytes. */
function splitModeDelta(candidate: Buffer): {
  readonly diffBytes: Buffer;
  readonly modeRecords: readonly {
    readonly oldPermissions?: string | undefined;
    readonly newPermissions: string;
    readonly path: string;
  }[];
} {
  let start = -1;
  if (candidate.subarray(0, MODE_DELTA_HEADER.length).equals(MODE_DELTA_HEADER)) {
    start = 0;
  } else {
    const marker = Buffer.concat([Buffer.from('\n'), MODE_DELTA_HEADER]);
    const idx = candidate.lastIndexOf(marker);
    if (idx !== -1) start = idx + 1;
  }
  if (start === -1) return { diffBytes: candidate, modeRecords: [] };

  const records: {
    oldPermissions?: string | undefined;
    newPermissions: string;
    path: string;
  }[] = [];
  let cursor = start + MODE_DELTA_HEADER.length;
  while (cursor < candidate.length) {
    const lineEnd = candidate.indexOf(0x0a, cursor);
    if (lineEnd === -1) return { diffBytes: candidate, modeRecords: [] };
    // Format: `<prev:4> <mode:4> <len> <path bytes>\n` (path itself may contain 0x0a).
    const firstSpace = candidate.indexOf(0x20, cursor);
    const secondSpace = firstSpace === -1 ? -1 : candidate.indexOf(0x20, firstSpace + 1);
    const thirdSpace = secondSpace === -1 ? -1 : candidate.indexOf(0x20, secondSpace + 1);
    if (firstSpace === -1 || secondSpace === -1 || thirdSpace === -1) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const prevRaw = candidate.subarray(cursor, firstSpace).toString('ascii');
    const nextRaw = candidate.subarray(firstSpace + 1, secondSpace).toString('ascii');
    const lenRaw = candidate.subarray(secondSpace + 1, thirdSpace).toString('ascii');
    if (
      !(prevRaw === '----' || /^[0-7]{4}$/.test(prevRaw)) ||
      !/^[0-7]{4}$/.test(nextRaw) ||
      !/^\d+$/.test(lenRaw)
    ) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const byteLen = Number.parseInt(lenRaw, 10);
    const pathStart = thirdSpace + 1;
    const pathEnd = pathStart + byteLen;
    if (pathEnd >= candidate.length || candidate[pathEnd] !== 0x0a) {
      return { diffBytes: candidate, modeRecords: [] };
    }
    const rawPath = candidate.subarray(pathStart, pathEnd).toString('utf8');
    const checkedPath = WorkspaceRelativePathSchema.safeParse(rawPath);
    if (checkedPath.success) {
      records.push({
        ...(prevRaw !== '----' ? { oldPermissions: prevRaw } : {}),
        newPermissions: nextRaw,
        path: checkedPath.data,
      });
    }
    cursor = pathEnd + 1;
  }

  return { diffBytes: candidate.subarray(0, start), modeRecords: records };
}

/**
 * Parses NanoHost's collected unified git diff (plus optional `openkit-full-mode-delta` trailer)
 * into product-safe changed paths, line counts, and patch payload.
 */
export function parseWorkspaceCandidateDiff(candidate: Buffer): ParsedCandidateDiff {
  const { diffBytes, modeRecords } = splitModeDelta(candidate);
  const byPath = new Map<string, MutablePathEntry>();
  let additions = 0;
  let deletions = 0;

  if (diffBytes.length > 0) {
    const text = diffBytes.toString('utf8');
    const lines = text.split('\n');
    let current: MutablePathEntry | null = null;
    let inHunk = false;

    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('diff --git ')) {
        const path = parseDiffGitHeader(line);
        inHunk = false;
        if (!path) {
          current = null;
          continue;
        }
        current = byPath.get(path) ?? {
          path,
          status: 'modified',
          binary: false,
          postBlobId: null,
          diffLines: [],
          hasContentChange: false,
        };
        byPath.set(path, current);
        continue;
      }
      if (!current) continue;
      current.diffLines.push(line);
      if (!inHunk) {
        if (line.startsWith('index ')) {
          const token = line.slice('index '.length).trim().split(' ')[0] ?? '';
          const dotDot = token.indexOf('..');
          if (dotDot > 0) {
            const post = token.slice(dotDot + 2);
            if (post.length > 0) current.postBlobId = post;
          }
          continue;
        }
        if (line.startsWith('new file mode ')) {
          current.status = 'added';
          current.newPermissions = normalizeGitMode(line.slice('new file mode '.length));
          continue;
        }
        if (line.startsWith('deleted file mode ')) {
          current.status = 'deleted';
          current.oldPermissions = normalizeGitMode(line.slice('deleted file mode '.length));
          continue;
        }
        if (line.startsWith('old mode ')) {
          current.oldPermissions = normalizeGitMode(line.slice('old mode '.length));
          continue;
        }
        if (line.startsWith('new mode ')) {
          current.newPermissions = normalizeGitMode(line.slice('new mode '.length));
          continue;
        }
        if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
          current.binary = true;
          current.hasContentChange = true;
          continue;
        }
        if (line.startsWith('@@ ')) {
          inHunk = true;
          current.hasContentChange = true;
          continue;
        }
        continue;
      }
      if (line.startsWith('@@ ')) continue;
      if (line.startsWith('+') && !line.startsWith('+++ ')) {
        additions += 1;
      } else if (line.startsWith('-') && !line.startsWith('--- ')) {
        deletions += 1;
      }
    }
  }

  for (const record of modeRecords) {
    const existing = byPath.get(record.path);
    if (existing) {
      if (record.oldPermissions) existing.oldPermissions = record.oldPermissions;
      existing.newPermissions = record.newPermissions;
    } else {
      byPath.set(record.path, {
        path: record.path,
        status: record.oldPermissions ? 'mode_changed' : 'added',
        binary: false,
        postBlobId: null,
        diffLines: [],
        oldPermissions: record.oldPermissions,
        newPermissions: record.newPermissions,
        hasContentChange: false,
      });
    }
  }

  const pathFingerprints = new Map<string, CandidatePathFingerprint>();
  const changedPaths: WorkspaceChangedPath[] = [...byPath.values()]
    .sort((left, right) => compareCodeUnits(left.path, right.path))
    .map((entry) => {
      const status =
        entry.status === 'modified' &&
        !entry.hasContentChange &&
        entry.oldPermissions &&
        entry.newPermissions &&
        entry.oldPermissions !== entry.newPermissions
          ? 'mode_changed'
          : entry.status;
      const postBlobId =
        entry.postBlobId ??
        (entry.diffLines.length > 0 ? sha256Hex(Buffer.from(entry.diffLines.join('\n'))) : null);
      pathFingerprints.set(entry.path, {
        path: entry.path,
        status,
        binary: entry.binary,
        postBlobId,
        ...(entry.oldPermissions ? { oldPermissions: entry.oldPermissions } : {}),
        ...(entry.newPermissions ? { newPermissions: entry.newPermissions } : {}),
      });
      return WorkspaceChangedPathSchema.parse({
        path: entry.path,
        status,
        binary: entry.binary,
        ...(entry.oldPermissions ? { oldPermissions: entry.oldPermissions } : {}),
        ...(entry.newPermissions ? { newPermissions: entry.newPermissions } : {}),
      });
    });

  const patchBytes = diffBytes.length > 0 ? diffBytes : candidate;
  const patchPayload =
    changedPaths.length > 0 && patchBytes.length <= TEXT_PATCH_BYTE_LIMIT
      ? buildPatchPayload(patchBytes)
      : null;

  return { changedPaths, pathFingerprints, additions, deletions, patchBytes, patchPayload };
}

function buildPatchPayload(patchBytes: Buffer): WorkspaceSyncReviewPatchPayload {
  const digest = `sha256:${sha256Hex(patchBytes)}`;
  if (isUtf8(patchBytes)) {
    return WorkspaceSyncReviewPatchPayloadSchema.parse({
      mediaType: 'text/x-diff',
      text: patchBytes.toString('utf8'),
      digest,
      bytes: patchBytes.length,
    });
  }
  return WorkspaceSyncReviewPatchPayloadSchema.parse({
    mediaType: 'text/x-diff',
    text: patchBytes.toString('base64'),
    encoding: 'base64',
    digest,
    bytes: patchBytes.length,
  });
}

function formatRiskSummary(
  filesChanged: number,
  additions: number,
  deletions: number,
  hasBinary: boolean
): string {
  const noun = filesChanged === 1 ? 'file' : 'files';
  const binaryNote = hasBinary ? ' Includes binary changes.' : '';
  return `Worker changed ${filesChanged} ${noun} (+${additions} / -${deletions}).${binaryNote}`;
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
  const existingLink = tx.get<{ readonly change_set_id: string | null }>(
    `SELECT change_set_id FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?`,
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId
  );
  if (existingLink?.change_set_id) return;

  const parsed = parseWorkspaceCandidateDiff(candidate);
  if (parsed.changedPaths.length === 0) return;

  const collectedAt =
    typeof result.collectedAt === 'string' ? result.collectedAt : new Date().toISOString();
  const acceptedCommit = typeof result.acceptedCommit === 'string' ? result.acceptedCommit : null;
  const isGit = acceptedCommit !== null;
  const strategy = isGit ? 'git' : 'filesystem';
  const resourceKind = isGit ? 'git_repository' : 'filesystem';
  const acceptedBase = result.acceptedBase as { readonly tree: string; readonly manifest: string };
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
    changedPaths: [...parsed.changedPaths],
    patch: parsed.patchPayload
      ? {
          ref: `collection://${identity.collectionId}`,
          digest: parsed.patchPayload.digest,
          bytes: parsed.patchPayload.bytes,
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

  tx.run(
    `UPDATE workspace_snapshot_collections
     SET change_set_id = ?
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ? AND collection_id = ?`,
    changeSetId,
    identity.workspaceId,
    identity.storageRef,
    identity.workSlot,
    identity.collectionId
  );

  if (isGit) {
    recordWorkerOutputManifest(db, {
      id: `wom_${changeSetId}`,
      workspaceId: identity.workspaceId,
      materializationRecordId,
      inputSnapshotId,
      workerSessionId: identity.sandboxId,
      backendKind: 'openshell',
      strategy: 'git',
      changedPaths: [...parsed.changedPaths],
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
      filesChanged: parsed.changedPaths.length,
      additions: parsed.additions,
      deletions: parsed.deletions,
    },
    riskSummary: formatRiskSummary(
      parsed.changedPaths.length,
      parsed.additions,
      parsed.deletions,
      parsed.changedPaths.some((path) => path.binary)
    ),
    validation: [],
    actionCenterRowId: `workspace-review:${reviewId}`,
    createdAt: collectedAt,
    updatedAt: collectedAt,
  });

  recordWorkspaceSyncReview(db, {
    item: {
      artifactId,
      changeSet,
      patchPayload: parsed.patchPayload,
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
 * Correction A1 + N4-A1 + N4-B3 single-step slot-collection guard run inside `files.review.finish`
 * (`readsCore` + `readsNanoHost`): refuses advancing `acceptedBase` when any live collect transfer
 * or uncollected attempt in the current Workspace DB generation can still deliver files to this
 * slot. Attempts from before the current DB generation, purged/lost Volumes (`Deleted` / `Lost`),
 * and terminally `Fenced` Hosts cannot bring files any more and do not block; unreadable stored
 * storage choices fail closed (N4-B3).
 */
export function findBlockingSlotCollectionInCore(
  workspaceTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  nanohostTx: StorageReadTx | undefined,
  workspaceId: string,
  storageRef: string,
  workSlot: string
): { readonly blockingTurnId: string | null; readonly blockingThreadId: string | null } | null {
  if (!coreTx) return { blockingTurnId: null, blockingThreadId: null };

  const workspaceRow = coreTx.get<{ readonly active_db_generation: number | null }>(
    `SELECT active_db_generation
     FROM workspace_registry
     WHERE workspace_id = ?`,
    workspaceId
  );
  const activeDbGeneration = workspaceRow?.active_db_generation ?? null;
  if (activeDbGeneration === null) {
    return { blockingTurnId: null, blockingThreadId: null };
  }

  const currentWorkspaceTurnIds = new Set(
    workspaceTx
      .all<{ readonly id: string }>(
        `SELECT t.id
         FROM control_turns t
         JOIN control_threads th ON th.id = t.thread_id
         WHERE th.workspace_id = ?`,
        workspaceId
      )
      .map((row) => row.id)
  );

  const isHostFenced = (targetId: string | null | undefined): boolean => {
    if (!nanohostTx || !targetId) return false;
    const host = nanohostTx.get<{ readonly lifecycle_state: string }>(
      `SELECT lifecycle_state
       FROM nanohost_runtime_targets
       WHERE target_id = ?`,
      targetId
    );
    return host?.lifecycle_state === 'Fenced';
  };

  const isStoragePermanentlyGone = (targetStorageRef: string | null | undefined): boolean => {
    if (!nanohostTx || !targetStorageRef) return false;
    const volume = nanohostTx.get<{
      readonly state: string;
      readonly runtime_target_id: string | null;
    }>(
      `SELECT state, runtime_target_id
       FROM worker_storage_bindings
       WHERE storage_ref = ?`,
      targetStorageRef
    );
    if (!volume) return false;
    if (volume.state === 'purged' || volume.state === 'unknown') return true;
    return isHostFenced(volume.runtime_target_id);
  };

  const slotStoragePermanentlyGone = isStoragePermanentlyGone(storageRef);

  // (i) Any open collect transfer for this (storageRef, workSlot) keeps its original acceptedBase,
  // unless its Host is terminally Fenced or the slot's Volume is terminally purged/lost.
  const openTransfers = coreTx.all<{ readonly target_id: string; readonly spec_json: string }>(
    `SELECT target_id, spec_json
     FROM host_desired_objects
     WHERE kind = 'transfer' AND settled_at IS NULL AND forgotten_at IS NULL`
  );
  for (const row of openTransfers) {
    try {
      const spec = JSON.parse(row.spec_json) as {
        readonly operation?: unknown;
        readonly storageRef?: unknown;
        readonly workSlot?: unknown;
      };
      if (
        spec.operation === 'collect' &&
        spec.storageRef === storageRef &&
        spec.workSlot === workSlot
      ) {
        if (!slotStoragePermanentlyGone && !isHostFenced(row.target_id)) {
          return { blockingTurnId: null, blockingThreadId: null };
        }
      }
    } catch {
      return { blockingTurnId: null, blockingThreadId: null };
    }
  }

  // (ii) Collect all recorded files outcomes (by launchId) and every Thread with any record on this
  // slot (including `unavailable` rows).
  const recordedLaunchIds = new Set<string>();
  const threadsWithRecordOnSlot = new Set<string>();
  const collectionRows = workspaceTx.all<{
    readonly schemaVersion: unknown;
    readonly storage_ref: string;
    readonly work_slot: string;
    readonly identity_json: string;
  }>(
    `SELECT schema_version AS schemaVersion, storage_ref, work_slot, identity_json
     FROM workspace_snapshot_collections
     WHERE workspace_id = ?`,
    workspaceId
  );
  for (const row of collectionRows) {
    const identity = readRetainedV1(row, () =>
      WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
    );
    recordedLaunchIds.add(identity.launchId);
    if (row.storage_ref === storageRef && row.work_slot === workSlot) {
      threadsWithRecordOnSlot.add(identity.threadId);
    }
  }

  // (iii) Any Thread for which ANY current-generation admission entry chose this storage
  // (`kind: 'selected'`). A stored choice `fresh` never proves a Worker is elsewhere, and a
  // damaged stored choice refuses fail-closed (N4-B3).
  const threadsThatChoseStorage = new Set<string>();
  const admissionRows = coreTx.all<{
    readonly thread_id: string;
    readonly turn_id: string;
    readonly worker_storage_choice_json: string;
  }>(
    `SELECT thread_id, turn_id, worker_storage_choice_json
     FROM scheduler_admission_entries
     WHERE workspace_id = ? AND worker_storage_choice_json IS NOT NULL`,
    workspaceId
  );
  for (const row of admissionRows) {
    if (!currentWorkspaceTurnIds.has(row.turn_id)) continue;
    let choice: { readonly kind?: unknown; readonly storageRef?: unknown };
    try {
      const parsed = JSON.parse(row.worker_storage_choice_json) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        return { blockingTurnId: null, blockingThreadId: null };
      }
      choice = parsed as { readonly kind?: unknown; readonly storageRef?: unknown };
    } catch {
      return { blockingTurnId: null, blockingThreadId: null };
    }
    if (choice.kind !== 'fresh' && choice.kind !== 'selected') {
      return { blockingTurnId: null, blockingThreadId: null };
    }
    if (choice.kind === 'selected') {
      if (typeof choice.storageRef !== 'string' || choice.storageRef.length === 0) {
        return { blockingTurnId: null, blockingThreadId: null };
      }
      if (choice.storageRef === storageRef) {
        threadsThatChoseStorage.add(row.thread_id);
      }
    }
  }

  // (iv) Any attempt in this Workspace that may have worked (`disposition !== 'not_accepted'`)
  // without a recorded files outcome whose Thread belongs to this slot in the current DB generation.
  const attempts = coreTx.all<{
    readonly attempt_id: string;
    readonly thread_id: string;
    readonly turn_id: string;
    readonly launch_id: string | null;
  }>(
    `SELECT attempt_id, thread_id, turn_id, launch_id
     FROM scheduler_execution_attempts
     WHERE workspace_id = ? AND disposition <> 'not_accepted'
     ORDER BY rowid ASC`,
    workspaceId
  );
  for (const attempt of attempts) {
    if (attempt.launch_id !== null && recordedLaunchIds.has(attempt.launch_id)) {
      continue;
    }
    // A Turn that does not exist in the current restored Workspace DB belongs to an earlier generation.
    if (!currentWorkspaceTurnIds.has(attempt.turn_id)) {
      continue;
    }
    if (slotStoragePermanentlyGone) {
      continue;
    }
    if (nanohostTx) {
      const participants = nanohostTx.all<{
        readonly db_generation: number;
        readonly storage_ref: string | null;
        readonly work_slot_ref: string | null;
        readonly sandbox_incarnation: string;
      }>(
        `SELECT db_generation, storage_ref, work_slot_ref, sandbox_incarnation
         FROM sandbox_participants
         WHERE workspace_id = ? AND attempt_id = ?`,
        workspaceId,
        attempt.attempt_id
      );
      if (participants.length > 0) {
        const currentGenParticipants = participants.filter(
          (p) => p.db_generation === activeDbGeneration
        );
        // Every recorded participant for this attempt belonged to a prior DB generation -> cannot
        // touch this generation's storage.
        if (currentGenParticipants.length === 0) {
          continue;
        }
        // If every current-generation participant ran on a different storage/slot, it cannot write here.
        const anyOnThisSlot = currentGenParticipants.some(
          (p) =>
            p.storage_ref === null ||
            (p.storage_ref === storageRef &&
              (p.work_slot_ref === null || p.work_slot_ref === workSlot))
        );
        if (!anyOnThisSlot) {
          continue;
        }
        // If every current-generation participant on this slot ran on purged/lost storage or a Fenced Host,
        // no files can ever arrive from it.
        const allParticipantsGone = currentGenParticipants.every((p) => {
          if (p.storage_ref && isStoragePermanentlyGone(p.storage_ref)) return true;
          const sandbox = nanohostTx.get<{ readonly runtime_target_id: string | null }>(
            `SELECT runtime_target_id
             FROM sandbox_runtime_records
             WHERE sandbox_runtime_id = ?`,
            p.sandbox_incarnation
          );
          return isHostFenced(sandbox?.runtime_target_id);
        });
        if (allParticipantsGone) {
          continue;
        }
      }
    }
    const belongsToSlot =
      threadsWithRecordOnSlot.has(attempt.thread_id) ||
      threadsThatChoseStorage.has(attempt.thread_id) ||
      workSlot === workerStorageDefaultWorkSlotRef(workspaceId, attempt.thread_id);
    if (belongsToSlot) {
      return { blockingTurnId: attempt.turn_id, blockingThreadId: attempt.thread_id };
    }
  }

  return null;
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

export interface ReviewProjectionMeta {
  readonly superseded: boolean;
  readonly comparisonScope?: 'since_last_accepted' | 'since_work_start' | undefined;
  readonly previouslyRefused?: PreviouslyRefusedChanges | undefined;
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
 * earlier refused (`rejected`) review on the same slot sharing the same `acceptedBase` (B-4).
 * Never written into stored `riskSummary`.
 */
export function computePreviouslyRefusedChanges(
  tx: StorageReadTx,
  workspaceId: string,
  slot: {
    readonly rowid: number;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly acceptedBase: { readonly tree: string; readonly manifest: string };
  },
  currentFingerprints: ReadonlyMap<string, CandidatePathFingerprint>,
  canReadThread: (threadId: string) => boolean
): PreviouslyRefusedChanges {
  if (currentFingerprints.size === 0) return { paths: [], reviewIds: [] };
  const rows = tx.all<{
    readonly schemaVersion: unknown;
    readonly review_id: string;
    readonly identity_json: string;
    readonly result_json: string;
    readonly candidate: Buffer | null;
  }>(
    `SELECT c.schema_version AS schemaVersion, r.review_id, c.identity_json, c.result_json, c.candidate
     FROM workspace_snapshot_collections c
     JOIN staged_workspace_reviews r
       ON r.workspace_id = c.workspace_id AND r.change_set_id = c.change_set_id
     WHERE c.workspace_id = ?
       AND c.storage_ref = ?
       AND c.work_slot = ?
       AND c.rowid < ?
       AND r.status = 'rejected'
     ORDER BY c.rowid ASC`,
    workspaceId,
    slot.storageRef,
    slot.workSlot,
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
    if (!baseParsed.success || !sameWorkspaceSnapshot(baseParsed.data, slot.acceptedBase)) {
      continue;
    }
    let earlierThreadId: string | null = null;
    try {
      earlierThreadId = readRetainedV1(row, () =>
        WorkspaceCollectionIdentitySchema.parse(JSON.parse(row.identity_json))
      ).threadId;
    } catch {
      earlierThreadId = null;
    }
    const canNameReview = earlierThreadId !== null && canReadThread(earlierThreadId);
    const earlierFingerprints = parseWorkspaceCandidateDiff(row.candidate).pathFingerprints;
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
  const comparisonScope: 'since_last_accepted' | 'since_work_start' =
    origin.acceptedCommit !== null ? 'since_work_start' : 'since_last_accepted';
  const row = tx.get<{ readonly candidate: Buffer | null }>(
    `SELECT candidate FROM workspace_snapshot_collections
     WHERE workspace_id = ? AND rowid = ?`,
    workspaceId,
    origin.rowid
  );
  const previouslyRefused =
    origin.acceptedCommit === null && row?.candidate
      ? computePreviouslyRefusedChanges(
          tx,
          workspaceId,
          origin,
          parseWorkspaceCandidateDiff(row.candidate).pathFingerprints,
          canReadThread
        )
      : { paths: [], reviewIds: [] };
  return { superseded, comparisonScope, previouslyRefused };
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
    readonly fingerprints: ReadonlyMap<string, CandidatePathFingerprint>;
  },
  canReadThread: (threadId: string) => boolean
): {
  readonly turnAttribution: 'exact' | 'unavailable_prior_turn';
  readonly turnChangedPaths: TurnAttributedPath[];
} {
  if (current.outcome === 'no_new_head') {
    return { turnAttribution: 'exact', turnChangedPaths: [] };
  }
  // Read lightweight metadata first so older candidate blobs are never loaded into memory (N6-B1).
  const priorRows = tx.all<{
    readonly rowid: number;
    readonly schemaVersion: unknown;
    readonly identity_json: string;
    readonly result_json: string;
  }>(
    `SELECT rowid, schema_version AS schemaVersion, identity_json, result_json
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
        sameWorkspaceSnapshot(priorBase.data, current.acceptedBase) &&
        priorOutcome === 'candidate'
      ) {
        const blobRow = tx.get<{ readonly candidate: Buffer | null }>(
          `SELECT candidate
           FROM workspace_snapshot_collections
           WHERE workspace_id = ? AND rowid = ?`,
          workspaceId,
          prior.rowid
        );
        if (blobRow?.candidate) {
          priorCandidateFingerprints = parseWorkspaceCandidateDiff(
            blobRow.candidate
          ).pathFingerprints;
          try {
            priorThreadId = readRetainedV1(prior, () =>
              WorkspaceCollectionIdentitySchema.parse(JSON.parse(prior.identity_json))
            ).threadId;
          } catch {
            priorThreadId = null;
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
  canReadThread: (threadId: string) => boolean
): number {
  const row = tx.get<{
    readonly rowid: number;
    readonly storage_ref: string;
    readonly work_slot: string;
    readonly result_json: string;
    readonly candidate: Buffer | null;
  }>(
    `SELECT rowid, storage_ref, work_slot, result_json, candidate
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
        fingerprints: new Map(),
      },
      canReadThread
    ).turnChangedPaths.length;
  }
  if (outcome !== 'candidate' || !row.candidate) return 0;
  const parsed = parseWorkspaceCandidateDiff(row.candidate);
  const attribution = computeTurnAttribution(
    tx,
    workspaceId,
    {
      rowid: row.rowid,
      storageRef: row.storage_ref,
      workSlot: row.work_slot,
      outcome: 'candidate',
      acceptedBase,
      fingerprints: parsed.pathFingerprints,
    },
    canReadThread
  );
  return attribution.turnAttribution === 'exact'
    ? attribution.turnChangedPaths.length
    : parsed.changedPaths.length;
}

export interface StoredTurnWorkspaceChanges {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly status: 'changed' | 'unchanged' | 'unavailable' | 'none';
  readonly sourceKind: 'git' | 'non_git' | null;
  readonly comparisonScope: 'since_last_accepted' | 'since_work_start' | null;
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
  canReadThread: (threadId: string) => boolean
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
  const comparisonScope: 'since_last_accepted' | 'since_work_start' =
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
        fingerprints: new Map(),
      },
      canReadThread
    );
    return {
      workspaceId,
      threadId,
      turnId,
      status: attribution.turnChangedPaths.length > 0 ? 'changed' : 'unchanged',
      sourceKind,
      comparisonScope,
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
    return {
      workspaceId,
      threadId,
      turnId,
      status: 'unchanged',
      sourceKind,
      comparisonScope,
      turnAttribution: 'exact',
      unavailableCause: null,
      collectionId: identity.collectionId,
      turnChangedPaths: [],
      changedPaths: [],
      diffSummary: null,
      patchPayload: null,
      review: null,
    };
  }

  const parsed = parseWorkspaceCandidateDiff(row.candidate);
  const attribution = computeTurnAttribution(
    tx,
    workspaceId,
    {
      rowid: row.rowid,
      storageRef: row.storage_ref,
      workSlot: row.work_slot,
      outcome: 'candidate',
      acceptedBase,
      fingerprints: parsed.pathFingerprints,
    },
    canReadThread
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
            acceptedBase,
          },
          parsed.pathFingerprints,
          canReadThread
        )
      : { paths: [], reviewIds: [] };

  let changedPaths: WorkspaceChangedPath[] = [...parsed.changedPaths];
  let patchPayload = parsed.patchPayload;
  let diffSummary =
    changedPaths.length > 0
      ? {
          filesChanged: changedPaths.length,
          additions: parsed.additions,
          deletions: parsed.deletions,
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
