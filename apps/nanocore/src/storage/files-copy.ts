import {
  StagedWorkspaceReviewReaderSchema,
  WorkspaceChangeSetReaderSchema,
  WorkspaceSyncReviewPatchPayloadSchema,
} from '@openkit/protocol/retained';
import { createFilesystemStagingPayloadFromJson } from '../runtime/workspace-filesystem-staging.js';
import { listWorkspaceQuarantineRecords } from '../runtime/workspace-quarantine-records.js';
import {
  readRawWorkspaceCaptureAt,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';
import { StoredWorkspaceReconciliationRecordV1Schema } from '../runtime/workspace-sync-outcomes-v1.js';
import { listWorkspaceMaterialRevisions, listWorkspaceMaterials } from '../workspace-materials.js';
import { readStoredApplyPlanV1 } from './workspace-apply-plan-records.js';
import {
  mapWorkspaceApplyResultRow,
  type WorkspaceApplyResultRow,
} from './workspace-apply-result-records.js';
import { readPayload, WorkspaceCopyFileError, type WorkspaceRecords } from './workspace-copy.js';
import { readWorkspaceWorkInputInTx } from './workspace-work-inputs-storage-ops.js';

type StoredPayload = Parameters<typeof readPayload>[0];
const CAPTURES = 'evidence/backend/workspace-capture';

const materials: WorkspaceRecords = {
  name: 'files and Materials',
  tables: ['workspace_materials', 'workspace_material_revisions', 'thread_material_bindings'],
  // People and Workers put files here. Core keeps no record of what they should hold.
  paths: ['files'],
  verify: (copy) => {
    for (const { materialId } of listWorkspaceMaterials(copy))
      listWorkspaceMaterialRevisions(copy, materialId);
  },
};

/** What Workers changed in the files of the Workspace, and what people decided about it. */
const changes: WorkspaceRecords = {
  name: 'file changes',
  tables: [
    'staged_workspace_reviews',
    'workspace_apply_plans',
    'workspace_apply_results',
    'workspace_capture_records',
    'workspace_change_sets',
    'workspace_filesystem_staging_roots',
    'workspace_quarantine_records',
    'workspace_reconciliation_records',
    'workspace_snapshot_collections',
    'workspace_snapshot_cursors',
    'workspace_work_inputs',
  ],
  paths: [CAPTURES],
  verify: async (copy) => {
    const { workspaceId } = copy;
    for (const row of copy.rows<StoredPayload>('workspace_change_sets'))
      readPayload(row, WorkspaceChangeSetReaderSchema);
    for (const row of copy.rows<StoredPayload & { readonly patch_payload_json: string | null }>(
      'staged_workspace_reviews'
    )) {
      readPayload(row, StagedWorkspaceReviewReaderSchema);
      if (row.patch_payload_json)
        WorkspaceSyncReviewPatchPayloadSchema.parse(JSON.parse(row.patch_payload_json));
    }
    for (const row of copy.rows<Parameters<typeof readStoredApplyPlanV1>[0]>(
      'workspace_apply_plans',
      '*, schema_version AS schemaVersion'
    ))
      readStoredApplyPlanV1(row);
    for (const row of copy.rows<WorkspaceApplyResultRow>(
      'workspace_apply_results',
      '*, schema_version AS schemaVersion'
    ))
      mapWorkspaceApplyResultRow(row);
    for (const row of copy.rows<{ readonly before_manifest_json: string }>(
      'workspace_filesystem_staging_roots'
    ))
      createFilesystemStagingPayloadFromJson(row.before_manifest_json);
    listWorkspaceQuarantineRecords(copy.tx, workspaceId);

    for (const row of copy.rows<{
      readonly storage_ref: string;
      readonly work_slot: string;
    }>('workspace_snapshot_cursors'))
      readWorkspaceSnapshotCursor(copy.tx, {
        workspaceId,
        storageRef: row.storage_ref,
        workSlot: row.work_slot,
      });
    for (const { identity_json } of copy.rows<{ readonly identity_json: string }>(
      'workspace_snapshot_collections',
      'identity_json'
    ))
      readWorkspaceCollection(
        copy.tx,
        WorkspaceCollectionIdentitySchema.parse(JSON.parse(identity_json))
      );
    // A capture whose acceptance is not known yet has its bytes in files, and a record names them.
    for (const row of copy.rows<StoredPayload>('workspace_reconciliation_records')) {
      const { backendHandleSummary, evidenceBundleIds } = readPayload(
        row,
        StoredWorkspaceReconciliationRecordV1Schema
      );
      const identity = WorkspaceCollectionIdentitySchema.safeParse(
        (backendHandleSummary as { readonly identity?: unknown } | null)?.identity
      );
      if (!identity.success || evidenceBundleIds.length === 0) continue;
      if (!(await readRawWorkspaceCaptureAt(copy.root, identity.data)))
        throw new WorkspaceCopyFileError(`${CAPTURES}/${identity.data.collectionId} is missing.`);
    }
    for (const row of copy.rows<{
      readonly input_id: string;
      readonly input_digest: string;
      readonly thread_id: string;
      readonly turn_id: string;
    }>('workspace_work_inputs', 'input_id, input_digest, thread_id, turn_id')) {
      const input = readWorkspaceWorkInputInTx(
        copy.tx,
        { workspaceId, threadId: row.thread_id, turnId: row.turn_id },
        {
          owner: { kind: 'workspace', workspaceId },
          inputId: row.input_id,
          digest: row.input_digest,
        }
      );
      if (!input) throw new Error('A work input does not match its digest.');
    }
  },
};

export const filesCopy: readonly WorkspaceRecords[] = [materials, changes];
