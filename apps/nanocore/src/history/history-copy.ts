import { relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertEvidenceBundleDirectoryId,
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from '../files/evidence-bundle-records.js';
import { artifactFilePayloadPath, verifyArtifactFileDigest } from '../files/file-records.js';
import {
  StoredGoalCardTaskV1Schema,
  StoredGoalCardV1Schema,
  StoredGoalPlanVersionV1Schema,
} from '../goals/goal-retained-v1.js';
import { expectWorkerFile } from '../runtime/kept-worker-files.js';
import { type RuntimeEvidenceRow, runtimeEvidenceFromRow } from '../runtime/runtime-evidence-v1.js';
import { readGoal } from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  projected,
  readPayload,
  type WorkspaceCopy,
  type WorkspaceExportWriter,
  type WorkspaceRecords,
} from '../storage/workspace-copy.js';
import { settleRestoredWork } from '../workspace/workspace-drain.js';
import { listArtifactReviewRecords } from './artifact-review-storage-operations.js';
import {
  listArtifactVersions,
  listCurrentArtifacts,
  readArtifactVersion,
  removeUnacceptedVersions,
  requireAcceptedVersions,
} from './artifact-version-records.js';
import {
  hasTurnFeedbackTableInTx,
  listTurnFeedbackRowsInTx,
  restoreTurnFeedbackInTx,
  verifyTurnFeedbackTableInTx,
} from './feedback.js';
import { rowToGateRecord } from './gate.js';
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
  readTurnRow,
  type TurnRow,
} from './history-records.js';
import { THREAD_REQUIRED_FEATURES } from './retained-work-events-v1.js';
import { GIVEN_TURN_FILES_FEATURE, TURN_KNOWLEDGE_FEATURE } from './retained-work-metadata-v1.js';
import { removeFilesWithoutTurn, turnFilePath } from './turn-files.js';
import { OBSERVATION_RECORDS, type ObservationRow } from './turn-observation-records.js';
import { readKeptObservation, readObservationCutoff } from './turn-observations.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from './work-observation-collection.js';

const EVIDENCE = 'evidence/backend';

const historyOf = ({ tx, owner, root }: WorkspaceCopy): HistoryReader => ({
  tx,
  owner,
  contentRoot: `${root}/${EVIDENCE}`,
});

type StoredEntry = Omit<StoredItemColumns, 'thread_id'> & {
  readonly kind: string;
  readonly revision: number;
  readonly sequence: number;
  readonly is_current: number;
};

async function exportConversations(copy: WorkspaceCopy, out: WorkspaceExportWriter): Promise<void> {
  const { owner } = copy;
  const history = historyOf(copy);
  await out.lines(
    'records/threads.jsonl',
    projected(
      copy.rows<Parameters<typeof decodeThreadRow>[1]>('control_threads'),
      (row) => decodeThreadRow(owner, row).thread
    )
  );
  out.requires(...THREAD_REQUIRED_FEATURES);

  const threadOf = new Map<string, string>();
  let isCut = false;
  await out.lines(
    'records/turns.jsonl',
    projected(copy.rows<Parameters<typeof decodeTurnRow>[1]>('control_turns'), (row) => {
      const turn = decodeTurnRow(owner, row);
      threadOf.set(row.id, row.thread_id);
      const cutoff = readObservationCutoff(turn);
      const { fileInputsTurn } = turn.stored;
      // An export says what happened. It does not carry the list that a later run of Core relies on.
      const requiredFeatures = (turn.stored.requiredFeatures ?? []).filter(
        (feature) => feature !== TURN_KNOWLEDGE_FEATURE
      );
      const facts = {
        ...turn.turn,
        ...(fileInputsTurn ? { fileInputsTurn, requiredFeatures } : {}),
      };
      if (fileInputsTurn) out.requires(GIVEN_TURN_FILES_FEATURE);
      if (!cutoff) return facts;
      isCut = true;
      // The Turn says how much its record of observations omits. What it omits stays private.
      return {
        ...facts,
        observationTruncation: cutoff.summary,
        requiredFeatures,
      };
    })
  );

  const entries = <T>(project: (row: StoredEntry, threadId: string, body: string) => T) =>
    projected(copy.rows<StoredEntry>('control_product_entries'), (row) => {
      const thread_id = threadOf.get(row.turn_id)!;
      return project(row, thread_id, readStoredItemBody(history, { ...row, thread_id }));
    });
  const identityOf = ({ id, turn_id: turnId, sequence }: StoredEntry, threadId: string) => ({
    turnId,
    threadId,
    sequence,
    id,
  });
  const itemOf = (row: StoredEntry, threadId: string, body: string) =>
    decodeItemBody(owner, body, identityOf(row, threadId));
  await out.lines(
    'records/items.jsonl',
    entries((row, threadId, body) =>
      row.kind === 'item' && row.is_current === 1 ? itemOf(row, threadId, body) : undefined
    )
  );
  await out.lines(
    'records/item-revisions.jsonl',
    entries((row, threadId, body) =>
      row.kind === 'item'
        ? {
            ...identityOf(row, threadId),
            revision: row.revision,
            isCurrent: row.is_current === 1,
            item: itemOf(row, threadId, body),
          }
        : undefined
    )
  );
  await out.lines(
    'records/turn-events.jsonl',
    entries((row, threadId, body) =>
      row.kind === 'event'
        ? {
            ...identityOf(row, threadId),
            revision: row.revision,
            event: decodeEventBody(owner, body, identityOf(row, threadId)),
          }
        : undefined
    )
  );

  const observations = function* () {
    for (const { id } of copy.rows<{ readonly id: string }>('control_turns', 'id'))
      for (const row of copy.tx.all<ObservationRow>(
        `${OBSERVATION_RECORDS} WHERE turn_id = ? ORDER BY sequence`,
        id
      ))
        yield readKeptObservation(history, row);
  };
  await out.lines('records/turn-observations.jsonl', observations(), isCut);
  if (isCut || copy.tx.get('SELECT 1 FROM control_work_observations LIMIT 1'))
    out.requires('openkit.work-observations.v1');
  if (isCut) out.requires(WORK_OBSERVATION_TRUNCATION_FEATURE);
  if (hasTurnFeedbackTableInTx(copy.tx)) {
    await out.lines('records/turn-feedback.jsonl', listTurnFeedbackRowsInTx(copy.tx));
  }
}

/** The Turn that keeps the files which a Turn names: itself, or the one that its message came from. */
function keeperOfFiles(
  copy: WorkspaceCopy,
  { stored, turn }: Pick<TurnRow, 'stored' | 'turn'>
): Pick<TurnRow['turn'], 'id' | 'threadId'> {
  const { fileInputsTurn: named } = stored;
  if (!named) return turn;
  const keeper = readTurnRow(copy.tx, copy.owner, named.id);
  if (
    keeper?.turn.threadId !== named.threadId ||
    keeper.stored.fileInputsTurn ||
    !isDeepStrictEqual(keeper.turn.fileInputs, turn.fileInputs)
  )
    throw historyIntegrityError('turn-files');
  return named;
}

/** Threads, Turns, what happened in them, and the requests that wait for a person. */
const conversations: WorkspaceRecords = {
  name: 'conversations',
  tables: [
    'control_threads',
    'control_turns',
    'control_product_entries',
    'control_work_observations',
    'pending_requests',
    'turn_feedback',
  ],
  // Texts that are too long for their rows.
  paths: [`${EVIDENCE}/sha256`],
  removeUnaccepted: removeFilesWithoutTurn,
  // Nothing that ran when the backup was made still runs. What it did outside stays unknown.
  restore: ({ copy, replaced, now, restoredBy, interruptedTurnIds }) => {
    const writer = { ...historyOf(copy), tx: copy.tx, now, requestId: null };
    interruptedTurnIds.push(...settleRestoredWork(writer, copy.workspaceId, restoredBy.userId));
    if (
      replaced?.isReadable(conversations.name) &&
      hasTurnFeedbackTableInTx(copy.tx) &&
      hasTurnFeedbackTableInTx(replaced.tx)
    ) {
      restoreTurnFeedbackInTx(copy.tx, replaced.tx);
    }
  },
  verify: (copy) => {
    const history = historyOf(copy);
    for (const row of copy.rows<Parameters<typeof decodeThreadRow>[1]>('control_threads'))
      decodeThreadRow(copy.owner, row);
    const threadOf = new Map<string, string>();
    for (const row of copy.rows<Parameters<typeof decodeTurnRow>[1]>('control_turns')) {
      const { stored, turn } = decodeTurnRow(copy.owner, row);
      threadOf.set(row.id, row.thread_id);
      const keeper = keeperOfFiles(copy, { stored, turn });
      for (const [ordinal, file] of (turn.fileInputs ?? []).entries())
        copy.requireBytes(turnFilePath(keeper, ordinal), {
          byteLength: file.sizeBytes,
          contentDigest: file.contentDigest,
        });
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
    if (hasTurnFeedbackTableInTx(copy.tx)) {
      verifyTurnFeedbackTableInTx(copy.tx);
    }
  },
  exports: {
    written: [
      'control_threads',
      'control_turns',
      'control_product_entries',
      'control_work_observations',
      'turn_feedback',
      `${EVIDENCE}/sha256`,
    ],
    write: exportConversations,
    leftOut: { pending_requests: 'The Item holds the question and the answer.' },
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
  exports: { rows: ['goals', 'goal_cards', 'goal_card_tasks', 'goal_plan_versions'] },
};

const artifacts: WorkspaceRecords = {
  name: 'Artifacts',
  tables: ['artifact_version_heads', 'artifact_reviews'],
  paths: ['artifacts'],
  removeUnaccepted: removeUnacceptedVersions,
  verify: (copy) => {
    const store = { tx: copy.tx, workspaceId: copy.workspaceId, workspaceRoot: copy.root };
    requireAcceptedVersions(copy.tx, copy.root);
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
  exports: {
    rows: ['artifact_reviews'],
    written: ['artifact_version_heads', 'artifacts'],
    write: async (copy, out) => {
      const store = { tx: copy.tx, workspaceId: copy.workspaceId, workspaceRoot: copy.root };
      const ids = listCurrentArtifacts(copy.tx).map(({ artifactId }) => artifactId);
      const versions = function* () {
        for (const id of ids) yield* listArtifactVersions(store, id);
      };
      await out.lines('records/artifact-versions.jsonl', versions());
      for (const { artifact } of versions()) {
        if (artifact.content.format !== 'file') continue;
        const { id, version } = artifact;
        const source = artifactFilePayloadPath(copy.root, id, version);
        await out.file(
          `artifacts/${id}/versions/${version}/payload`,
          relative(copy.root, source).replaceAll(sep, '/')
        );
      }
    },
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
      const { sourceKind, turnId } = bundle;
      bundle.rawEvidenceRefs.forEach(({ ref }, index) => {
        const path = `${EVIDENCE}/${bundle.id}/${ref}`;
        const expected = { contentDigest: bundle.contentDigests[index]! };
        if (sourceKind === 'worker-transcript' && turnId)
          expectWorkerFile(copy, turnId, path, copy.stateOf(path, expected));
        else copy.requireBytes(path, expected);
      });
    }
    for (const row of copy.rows<RuntimeEvidenceRow>(
      'runtime_evidence',
      '*, schema_version AS schemaVersion'
    ))
      for (const id of runtimeEvidenceFromRow(row).evidenceBundleIds)
        if (!known.has(id)) throw historyIntegrityError('runtime-evidence-bundle');
  },
  exports: {
    rows: ['evidence_bundles', 'runtime_evidence'],
    written: [`${EVIDENCE}/evb_*`],
    write: async (copy, out) => {
      for (const path of copy.files)
        if (path.startsWith(`${EVIDENCE}/evb_`)) await out.file(`workspace-files/${path}`, path);
    },
  },
};

export const historyCopy: readonly WorkspaceRecords[] = [conversations, goals, artifacts, evidence];
