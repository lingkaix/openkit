import { JudgementRecordReaderSchema } from '@openkit/protocol/retained';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';

export { appendMaterialJudgement, readMaterialJudgement } from './material-range-corrections.js';
export {
  assertWorkspaceMaterialRange,
  executeControlMaterialCommand,
  getWorkspaceMaterial,
  getWorkspaceMaterialRevision,
  getWorkspaceMaterialRevisionAsync,
  mapMaterialErrorToStorageRefusal,
  type QueuedThreadMaterial,
  queueProposalBase,
  readQueuedThreadMaterial,
  readWorkspaceMaterialSensitivity,
  saveWorkspaceMaterialRevision,
} from './workspace-materials.js';

/** Evaluation checks request reuse across all targets, including earlier Material revisions. */
export function* listMaterialJudgementsInTx(tx: StorageReadTx, workspaceId: string) {
  const materialRows = tx.all<{ readonly judgements: string }>(
    `SELECT judgements
     FROM workspace_material_revisions
     WHERE workspace_id = ?
     ORDER BY material_id, revision_id`,
    workspaceId
  );
  for (const row of materialRows) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.judgements);
    } catch (cause) {
      throw new StorageOperationRefusalError(
        'recovery_required',
        { owner: 'History', check: 'material-judgements-json', stage: 'load' },
        { cause }
      );
    }
    const parsed = JudgementRecordReaderSchema.array().safeParse(raw);
    if (!parsed.success) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'History',
        check: 'material-judgements-shape',
        stage: 'load',
      });
    }
    yield* parsed.data;
  }
}
