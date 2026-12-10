import { readRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { ControlWorkerOperationCommand } from '../storage/worker-control-record-codecs.js';
import {
  ControlWorkerArtifactNoticeReaderSchema,
  ControlWorkerSupplyAckReaderSchema,
} from '../storage/worker-control-record-codecs.js';
import type {
  WorkerControlArtifactNotice,
  WorkerControlSupplyRefreshAck,
} from './worker-control-gateway.js';

/** Reads the original descriptive receipt, if retained. This does not admit a replay. */
export function readWorkerControlDuplicateReceipt(
  owner: { readonly sqlite: Database.Database },
  lineage: Pick<ControlWorkerOperationCommand['lineage'], 'agentSessionId' | 'packageSnapshotId'>,
  operation: 'artifact_notice' | 'supply_refresh_ack',
  recordKey: string
): WorkerControlArtifactNotice | WorkerControlSupplyRefreshAck | undefined {
  const row = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, record_json AS recordJson FROM worker_control_records
        WHERE agent_session_id = ? AND package_snapshot_id = ? AND operation = ? AND record_key = ?`)
    .get(lineage.agentSessionId, lineage.packageSnapshotId, operation, recordKey) as
    | { schemaVersion: unknown; recordJson: string }
    | undefined;
  if (!row) return undefined;
  return readRetainedV1(row, () => {
    const value: unknown = JSON.parse(row.recordJson);
    return operation === 'artifact_notice'
      ? ControlWorkerArtifactNoticeReaderSchema.parse(value)
      : ControlWorkerSupplyAckReaderSchema.parse(value);
  });
}
