import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceReconciliationRecord } from '@openkit/app-api-schemas';
import { readRetainedV1 } from '@openkit/protocol';
import type { WorkspaceDb } from '../storage/db.js';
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

/** Verifies committed capture bytes and continuation at a destructive gate without mutating SQLite. */
export function verifyWorkspaceCaptureAtGateInDb(
  workspaceDb: Pick<WorkspaceDb, 'sqlite'>,
  anchor: {
    readonly attemptId: string;
    readonly workspaceId: string;
    readonly agentSessionId: string;
    readonly packageSnapshotId: string;
    readonly backendSessionId: string;
    readonly sandboxBindingRef: string | null;
  },
  requiredBoundary?: 'turn-end' | 'release' | 'successor'
): void {
  const hash = createHash('sha256').update(anchor.packageSnapshotId).digest('hex');
  const records = listWorkspaceReconciliationRecords(workspaceDb, anchor.workspaceId);
  const boundaries = ['turn-end', 'release', 'successor'] as const;
  const isAbandoned = (record: WorkspaceReconciliationRecord | undefined) =>
    record !== undefined &&
    record.stateBefore === 'requires-human' &&
    record.stateAfter === 'unrecoverable' &&
    record.retentionDecision === 'teardown-backend' &&
    record.requiredHumanDecision === null &&
    record.finishedAt !== null &&
    record.backendHandleSummary.attemptId === anchor.attemptId;
  const abandoned = boundaries.some((boundary) =>
    isAbandoned(records.find((row) => row.id === `wrr_capture_${boundary}-${hash}`))
  );

  let requiredSatisfied = requiredBoundary === undefined || abandoned;
  for (const boundary of boundaries) {
    const collectionId = `${boundary}-${hash}`;
    const prior = records.find((row) => row.id === `wrr_capture_${collectionId}`);
    const rows = workspaceDb.sqlite
      .prepare(
        `SELECT schema_version AS schemaVersion, identity_json AS identityJson,
                result_json AS resultJson, candidate, is_link AS isLink
         FROM workspace_snapshot_collections
         WHERE workspace_id = ? AND collection_id = ?`
      )
      .all(anchor.workspaceId, collectionId) as Array<{
      schemaVersion: unknown;
      identityJson: string;
      resultJson: string;
      candidate: Buffer | null;
      isLink: number;
    }>;
    if (!prior && rows.length === 0) continue;
    if (rows.length > 1) throw new Error('Workspace capture has conflicting collection receipts.');
    const row = rows[0];
    let verified:
      | {
          readonly identity: Record<string, unknown>;
          readonly result: Record<string, unknown>;
          readonly candidate: Buffer | null;
        }
      | undefined;
    if (row) {
      readRetainedV1(row, () => undefined);
      const identity = JSON.parse(row.identityJson) as Record<string, unknown>;
      const result = JSON.parse(row.resultJson) as Record<string, unknown>;
      if (
        identity.workspaceId !== anchor.workspaceId ||
        identity.agentSessionId !== anchor.agentSessionId ||
        identity.packageSnapshotId !== anchor.packageSnapshotId ||
        identity.collectionId !== collectionId
      )
        throw new Error('Workspace capture identity conflicts with its original anchor.');
      const expectedLink = result.outcome === 'no_new_head' && result.unstable === false ? 0 : 1;
      if (row.isLink !== expectedLink)
        throw new Error('Workspace collection link evidence is invalid.');
      if (result.outcome === 'candidate') {
        if (
          !row.candidate ||
          row.candidate.length !== result.byteLength ||
          `sha256:${createHash('sha256').update(row.candidate).digest('hex')}` !== result.sha256
        )
          throw new Error('Workspace collection committed candidate identity is invalid.');
      } else if (row.candidate !== null) {
        throw new Error('Workspace collection committed candidate identity is invalid.');
      }
      verified = { identity, result, candidate: row.candidate };
    }
    if (prior) {
      if (!isAbandoned(prior)) {
        const summary = prior.backendHandleSummary;
        if (
          !verified ||
          prior.stateAfter !== 'recovered' ||
          prior.stateBefore !== 'requires-human' ||
          prior.requiredHumanDecision !== null ||
          prior.retentionDecision !== 'teardown-backend' ||
          prior.finishedAt !== verified.result.collectedAt ||
          summary.attemptId !== anchor.attemptId ||
          summary.backendSessionId !== anchor.backendSessionId ||
          summary.sandboxBindingRef !== anchor.sandboxBindingRef ||
          !isDeepStrictEqual(summary.identity, verified.identity) ||
          (summary.candidateDigest !== null &&
            (!verified.candidate || summary.candidateDigest !== verified.result.sha256))
        )
          throw new Error('Workspace capture continuation or bytes failed verification at gate.');
      }
    } else if (!verified) {
      throw new Error('Workspace capture receipt is unavailable at gate.');
    }
    if (boundary === requiredBoundary && verified) requiredSatisfied = true;
  }
  if (!requiredSatisfied)
    throw new Error('Workspace capture receipt is required before destructive work.');
}
