import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1 } from '@openkit/protocol';
import type { WorkspaceReconciliationRecord } from '@openkit/protocol/retained';
import type { z } from 'zod';
import type { WorkspaceDb } from '../storage/db.js';
import {
  readRawWorkspaceCapture,
  readWorkspaceCollection,
  type StoredCollectionResultSchema,
  type WorkspaceCollectionIdentity,
  WorkspaceCollectionIdentitySchema,
} from './workspace-snapshot-chain.js';
import { StoredWorkspaceReconciliationRecordV1Schema } from './workspace-sync-outcomes-v1.js';

/**
 * Lists durable workspace reconciliation records for one workspace.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @returns Stored reconciliation records in newest-first order.
 */
export function listWorkspaceReconciliationRecords(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  workspaceId: string
): WorkspaceReconciliationRecord[] {
  return (
    workspaceDb.sqlite
      .prepare(
        `SELECT schema_version AS schemaVersion,payload_json
         FROM workspace_reconciliation_records
         WHERE workspace_id = ?
         ORDER BY started_at ASC, reconciliation_record_id ASC`
      )
      .all(workspaceId) as Array<{ schemaVersion: unknown; payload_json: string }>
  )
    .map((row) =>
      readRetainedV1(row, () =>
        StoredWorkspaceReconciliationRecordV1Schema.parse(JSON.parse(row.payload_json))
      )
    )
    .reverse();
}

/** Original backend facts that a destructive gate compares; a Native capture anchor carries them. */
interface WorkspaceCaptureGateAnchor {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly backendSessionId: string;
  readonly sandboxBindingRef: string;
}

/** Recognizes an already resolved original capture without requiring its publication owner. */
export function matchesCompletedWorkspaceCaptureRecovery(
  record: WorkspaceReconciliationRecord,
  anchor: WorkspaceCaptureGateAnchor,
  identity: WorkspaceCollectionIdentity,
  receipt: Pick<NonNullable<ReturnType<typeof readWorkspaceCollection>>, 'result'>
): boolean {
  const summary = record.backendHandleSummary;
  return (
    record.stateAfter === 'recovered' &&
    record.stateBefore === 'requires-human' &&
    record.requiredHumanDecision === null &&
    record.retentionDecision === 'teardown-backend' &&
    record.finishedAt === receipt.result.collectedAt &&
    record.workspaceId === identity.workspaceId &&
    [anchor.attemptId, anchor.launchId, anchor.packageSnapshotId].every((id) =>
      record.affectedRecordIds.includes(id)
    ) &&
    summary.attemptId === anchor.attemptId &&
    summary.backendSessionId === anchor.backendSessionId &&
    summary.sandboxBindingRef === anchor.sandboxBindingRef &&
    isDeepStrictEqual(WorkspaceCollectionIdentitySchema.parse(summary.identity), identity) &&
    (summary.candidateDigest === null ||
      (receipt.result.outcome === 'candidate' && summary.candidateDigest === receipt.result.sha256))
  );
}

/** One committed capture receipt that the destructive gate verified, for its original source check. */
export interface VerifiedWorkspaceCapture {
  readonly identity: WorkspaceCollectionIdentity;
  readonly result: z.output<typeof StoredCollectionResultSchema>;
}

/**
 * Verifies the committed capture receipts and continuations of one anchor at a destructive gate.
 * It composes the exact receipt and recovery readers and never mutates SQLite.
 * @param db Workspace connection of the anchor.
 * @param anchor Original backend identity of the captured attempt.
 * @param requiredBoundary Boundary that must have a verified receipt or its own durable abandon.
 * @param successorAttemptId Successor that the `successor` continuation must name.
 * @returns Verified receipts; the caller compares them with any raw source that still exists.
 * @throws For an absent, malformed, or conflicting receipt, continuation, or successor link.
 */
export function verifyWorkspaceCaptureAtGateInDb(
  db: WorkspaceDb,
  anchor: WorkspaceCaptureGateAnchor,
  requiredBoundary?: 'turn-end' | 'release' | 'successor' | 'launch',
  successorAttemptId?: string
): VerifiedWorkspaceCapture[] {
  const hash = createHash('sha256').update(anchor.packageSnapshotId).digest('hex');
  const records = listWorkspaceReconciliationRecords(db, anchor.workspaceId);
  const verified: VerifiedWorkspaceCapture[] = [];
  let satisfied = requiredBoundary === undefined;
  for (const boundary of ['turn-end', 'release', 'successor', 'launch'] as const) {
    const collectionId = `${boundary}-${hash}`;
    const prior = records.find((row) => row.id === `wrr_capture_${collectionId}`);
    const rows = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion, identity_json AS identity FROM workspace_snapshot_collections WHERE workspace_id=? AND collection_id=?'
      )
      .all(anchor.workspaceId, collectionId) as Array<{ schemaVersion: unknown; identity: string }>;
    if (rows.length > 1) throw new Error('Workspace capture has conflicting collection receipts.');
    const retained = rows[0];
    const recorded =
      prior?.backendHandleSummary.identity ??
      (retained && readRetainedV1(retained, () => JSON.parse(retained.identity) as unknown));
    if (recorded === undefined) continue;
    const identity = WorkspaceCollectionIdentitySchema.parse(recorded);
    if (
      identity.workspaceId !== anchor.workspaceId ||
      identity.launchId !== anchor.launchId ||
      identity.packageSnapshotId !== anchor.packageSnapshotId ||
      identity.collectionId !== collectionId ||
      (boundary === 'successor' &&
        successorAttemptId !== undefined &&
        prior?.backendHandleSummary.successorAttemptId !== successorAttemptId)
    )
      throw new Error('Workspace capture identity conflicts with its original anchor.');
    const receipt = readWorkspaceCollection(db, identity);
    // An abandon is a durable decision for its own boundary only.
    const abandoned =
      prior?.stateBefore === 'requires-human' &&
      prior.stateAfter === 'unrecoverable' &&
      prior.retentionDecision === 'teardown-backend' &&
      prior.requiredHumanDecision === null &&
      prior.finishedAt !== null &&
      prior.backendHandleSummary.attemptId === anchor.attemptId;
    if (!abandoned) {
      if (
        !receipt ||
        (prior && !matchesCompletedWorkspaceCaptureRecovery(prior, anchor, identity, receipt))
      )
        throw new Error('Workspace capture continuation or bytes failed verification at gate.');
      // `readWorkspaceCollection` parsed this result with `StoredCollectionResultSchema`.
      verified.push({ identity, result: receipt.result as VerifiedWorkspaceCapture['result'] });
    }
    if (boundary === requiredBoundary) satisfied = true;
  }
  if (!satisfied) throw new Error('Workspace capture receipt is required before destructive work.');
  return verified;
}

/**
 * Compares each verified receipt with its original raw source while that source exists.
 * The source reader verifies the source bytes against its own digest, so equal digests prove equal bytes.
 * @param dataRoot Data Root of the Workspace.
 * @param verified Receipts returned by `verifyWorkspaceCaptureAtGateInDb`.
 * @throws When a source exists and conflicts with its committed receipt, or the source is invalid.
 */
export async function verifyWorkspaceCaptureSourcesAtGate(
  dataRoot: string,
  verified: readonly VerifiedWorkspaceCapture[]
): Promise<void> {
  for (const { identity, result } of verified) {
    const source = await readRawWorkspaceCapture(dataRoot, identity);
    if (
      source &&
      ['head', 'previousHead', 'acceptedBase', 'unstable', 'sha256', 'byteLength'].some(
        (key) => !isDeepStrictEqual(result[key], source.result[key as keyof typeof source.result])
      )
    )
      throw new Error('Accepted Workspace capture conflicts with its original source.');
  }
}
