import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import { parseCandidateSetRow } from './evaluation-storage.js';

const evaluations: WorkspaceRecords = {
  name: 'evaluations',
  tables: ['evaluation_candidate_sets'],
  paths: [],
  verify: (copy) => {
    for (const row of copy.rows<{ readonly candidateSetId: string; readonly payloadJson: string }>(
      'evaluation_candidate_sets',
      'candidate_set_id AS candidateSetId, payload_json AS payloadJson'
    ))
      parseCandidateSetRow(copy.workspaceId, row);
  },
  exports: { rows: ['evaluation_candidate_sets'] },
};

/** Evaluation candidate sets kept by a Workspace for backup, restore, and export. */
export const evaluationCopy: readonly WorkspaceRecords[] = [evaluations];
