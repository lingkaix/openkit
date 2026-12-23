import { listArtifactReviewRecords } from '../artifact-review-storage-operations.js';
import { parseCandidateSetRow } from '../evaluation/evaluation-storage.js';
import {
  listArtifactVersions,
  listCurrentArtifacts,
  readArtifactVersion,
} from '../storage/artifacts/artifact-version-records.js';
import { verifyArtifactFileDigest } from '../storage/artifacts/file-records.js';
import {
  assertEvidenceBundleDirectoryId,
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../storage/evidence-bundle-records.js';
import { readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  readPayload,
  type WorkspaceCopy,
  type WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { rowToGateRecord } from './gate.js';
import {
  StoredGoalCardTaskV1Schema,
  StoredGoalCardV1Schema,
  StoredGoalPlanVersionV1Schema,
} from './goal-retained-v1.js';
import {
  type HistoryReader,
  readStoredItemBody,
  type StoredItemColumns,
} from './history-events.js';
import {
  decodeEventBody,
  decodeItemBody,
  decodeThreadRow,
  decodeTurnRow,
  historyIntegrityError,
} from './history-records.js';
import { type RuntimeEvidenceRow, runtimeEvidenceFromRow } from './runtime-evidence-v1.js';
import type { ObservationRow } from './turn-observation-records.js';
import { readKeptObservation } from './turn-observations.js';
import { settleRestoredWork } from './workspace-drain.js';

const EVIDENCE = 'evidence/backend';

const historyOf = ({ tx, owner, root }: WorkspaceCopy): HistoryReader => ({
  tx,
  owner,
  contentRoot: `${root}/${EVIDENCE}`,
});

/** Threads, Turns, what happened in them, and the requests that wait for a person. */
const conversations: WorkspaceRecords = {
  name: 'conversations',
  tables: [
    'control_threads',
    'control_turns',
    'control_product_entries',
    'control_work_observations',
    'pending_requests',
  ],
  // Texts that are too long for their rows.
  paths: [`${EVIDENCE}/sha256`],
  // Nothing that ran when the backup was made still runs. What it did outside stays unknown.
  restore: ({ copy, now, restoredBy, interruptedTurnIds }) => {
    const writer = { ...historyOf(copy), tx: copy.tx, now, requestId: null };
    interruptedTurnIds.push(...settleRestoredWork(writer, copy.workspaceId, restoredBy.userId));
  },
  verify: (copy) => {
    const history = historyOf(copy);
    for (const row of copy.rows<Parameters<typeof decodeThreadRow>[1]>('control_threads'))
      decodeThreadRow(copy.owner, row);
    const threadOf = new Map<string, string>();
    for (const row of copy.rows<Parameters<typeof decodeTurnRow>[1]>('control_turns')) {
      decodeTurnRow(copy.owner, row);
      threadOf.set(row.id, row.thread_id);
    }
    for (const row of copy.rows<
      Omit<StoredItemColumns, 'thread_id'> & { readonly kind: string; readonly sequence: number }
    >('control_product_entries')) {
      const thread_id = threadOf.get(row.turn_id);
      if (!thread_id) throw historyIntegrityError('entry-turn');
      const { id, turn_id: turnId, sequence } = row;
      const identity = { id, turnId, threadId: thread_id, sequence };
      const body = readStoredItemBody(history, { ...row, thread_id });
      if (row.kind === 'event') {
        decodeEventBody(copy.owner, body, identity);
        continue;
      }
      const item = decodeItemBody(copy.owner, body, identity);
      if (
        item.type === 'artifact-reference' &&
        !copy.tx.get(
          'SELECT 1 FROM artifact_version_heads WHERE artifact_id = ? AND accepted_version_id = ?',
          item.artifactId,
          item.artifactVersion
        )
      )
        throw historyIntegrityError('item-artifact');
    }
    for (const row of copy.rows<ObservationRow>('control_work_observations'))
      readKeptObservation(history, row);
    for (const row of copy.rows<StoredGateRow>('pending_requests')) rowToGateRecord(row);
  },
};

type StoredPayload = Parameters<typeof readPayload>[0];

const goals: WorkspaceRecords = {
  name: 'Goals',
  tables: ['goals', 'goal_cards', 'goal_card_tasks', 'goal_plan_versions'],
  paths: [],
  verify: (copy) => {
    const { workspaceId } = copy;
    for (const { goal_id: goalId } of copy.rows<{ readonly goal_id: string }>('goals'))
      readGoal(copy.tx, { workspaceId, goalId });
    for (const row of copy.rows<StoredPayload>('goal_cards'))
      readPayload(row, StoredGoalCardV1Schema);
    for (const row of copy.rows<StoredPayload>('goal_card_tasks'))
      readPayload(row, StoredGoalCardTaskV1Schema);
    for (const row of copy.rows<StoredPayload>('goal_plan_versions'))
      readPayload(row, StoredGoalPlanVersionV1Schema);
  },
};

const artifacts: WorkspaceRecords = {
  name: 'Artifacts',
  tables: ['artifact_version_heads', 'artifact_reviews'],
  paths: ['artifacts'],
  verify: (copy) => {
    const store = { tx: copy.tx, workspaceId: copy.workspaceId, workspaceRoot: copy.root };
    for (const { artifactId } of listCurrentArtifacts(copy.tx))
      for (const { artifact } of listArtifactVersions(store, artifactId))
        if (artifact.content.format === 'file')
          verifyArtifactFileDigest({
            workspaceRoot: copy.root,
            artifactId,
            version: artifact.version,
            byteLength: artifact.content.byteLength,
            contentDigest: artifact.contentDigest,
          });
    for (const { artifactId, artifactVersion } of listArtifactReviewRecords(copy.tx))
      if (!readArtifactVersion(store, artifactId, artifactVersion))
        throw historyIntegrityError('review-artifact');
  },
};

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
};

/**
 * What Core keeps to prove what a Worker did. The kinds that keep files of their own describe them
 * in different ways, so each is read as its producer wrote it.
 */
const evidence: WorkspaceRecords = {
  name: 'evidence',
  tables: ['evidence_bundles', 'runtime_evidence'],
  // One directory for each bundle.
  paths: [`${EVIDENCE}/evb_*`],
  verify: (copy) => {
    const known = new Set<string>();
    for (const row of copy.rows<EvidenceBundleRow>('evidence_bundles')) {
      const bundle = evidenceBundleFromRow(row);
      assertEvidenceBundleDirectoryId(bundle.id);
      if (bundle.workspaceId !== copy.workspaceId) throw historyIntegrityError('evidence-owner');
      known.add(bundle.id);
      // Expired evidence says that its files are gone.
      if (bundle.importStatus === 'expired' || bundle.retentionClass !== 'restricted-raw') continue;
      // A capture is one file with a description beside it. The file changes read the description.
      if (bundle.sourceKind === 'workspace-capture-raw') {
        for (const { ref } of bundle.rawEvidenceRefs)
          if (ref.endsWith('/complete'))
            copy.requireBytes(ref, { contentDigest: bundle.contentDigests[0]! });
          else copy.requireFile(ref);
        continue;
      }
      if (bundle.rawEvidenceRefs.length !== bundle.contentDigests.length)
        throw historyIntegrityError('evidence-files');
      bundle.rawEvidenceRefs.forEach(({ ref }, index) => {
        copy.requireBytes(`${EVIDENCE}/${bundle.id}/${ref}`, {
          contentDigest: bundle.contentDigests[index]!,
        });
      });
    }
    for (const row of copy.rows<RuntimeEvidenceRow>(
      'runtime_evidence',
      '*, schema_version AS schemaVersion'
    ))
      for (const id of runtimeEvidenceFromRow(row).evidenceBundleIds)
        if (!known.has(id)) throw historyIntegrityError('runtime-evidence-bundle');
  },
};

export const historyCopy: readonly WorkspaceRecords[] = [
  conversations,
  goals,
  artifacts,
  evaluations,
  evidence,
];
