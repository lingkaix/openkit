import {
  type ArtifactVersionRecord,
  deriveEntityId,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type ArtifactMaterialProposal,
  type ArtifactReviewDecision,
  type ArtifactReviewRangeFeedback,
  type JudgementRecord,
  JudgementRecordSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import {
  getWorkspaceMaterial,
  getWorkspaceMaterialRevision,
  mapMaterialErrorToStorageRefusal,
} from '../files/materials.js';
import {
  type ApprovedStorageRefusalCode,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { StoredArtifactReviewV1Schema } from './artifact-review-v1.js';
import type { ArtifactRequest } from './artifacts.js';

type Artifact = ArtifactVersionRecord['artifact'];

/** One stored Review, with the request that decided it and with every field that a reader ignores. */
export type ArtifactReviewRecord = z.output<typeof StoredArtifactReviewV1Schema> & {
  readonly decisionRequestId: string | null;
};

interface ReviewRow {
  readonly schemaVersion: number;
  readonly proposalMaterialId: string | null;
  readonly proposalBaseRevisionId: string | null;
  readonly proposalBaseContentDigest: string | null;
  readonly rangeFeedbackJson: string | null;
  readonly judgementsJson: string;
  readonly decisionRequestId: string | null;
  readonly [column: string]: string | number | null;
}

const SELECT_REVIEW = `SELECT schema_version AS schemaVersion,
  workspace_id AS workspaceId, review_id AS reviewId, artifact_id AS artifactId,
  artifact_version AS artifactVersion, content_digest AS contentDigest,
  source_thread_id AS sourceThreadId, source_turn_id AS sourceTurnId,
  source_agent_id AS sourceAgentId, proposal_material_id AS proposalMaterialId,
  proposal_base_revision_id AS proposalBaseRevisionId,
  proposal_base_content_digest AS proposalBaseContentDigest,
  decision, decision_actor_id AS decisionActorId, decision_request_id AS decisionRequestId,
  feedback, range_feedback AS rangeFeedbackJson, judgements AS judgementsJson,
  decided_at AS decidedAt, follow_up_turn_id AS followUpTurnId,
  applied_material_revision_id AS appliedMaterialRevisionId, created_at AS createdAt
FROM artifact_reviews`;

/** The receipts, Artifacts and Turns of an applied configuration are found by this name. */
export const CONFIGURATION_OUTCOME = 'administration.configuration.apply.outcome';

/** Refuses with a code that a person can act on, and a check that tells an operator where. */
export function loadRefusal(
  code: ApprovedStorageRefusalCode,
  check: string,
  options?: ErrorOptions
): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' }, options);
}

export function ownerOf({ workspaceId }: Pick<ArtifactRequest, 'workspaceId'>) {
  return { kind: 'workspace' as const, workspaceId };
}

/** Reads a stored Review. A row that no longer has the shape of a Review needs recovery. */
function readRow(row: ReviewRow): ArtifactReviewRecord {
  try {
    const { rangeFeedbackJson, judgementsJson, decisionRequestId, ...columns } = row;
    readRetainedV1(row, (value) => value);
    const review = StoredArtifactReviewV1Schema.parse({
      ...columns,
      materialProposal:
        row.proposalMaterialId === null
          ? null
          : {
              materialId: row.proposalMaterialId,
              baseRevisionId: row.proposalBaseRevisionId,
              baseContentDigest: row.proposalBaseContentDigest,
            },
      rangeFeedback: rangeFeedbackJson === null ? null : JSON.parse(rangeFeedbackJson),
      judgements: JSON.parse(judgementsJson),
    });
    return { ...review, decisionRequestId };
  } catch (cause) {
    return loadRefusal('recovery_required', 'artifact-review-row', { cause });
  }
}

/** Lists every Review of the Workspace, for its owner's own work and for an export. */
export function listArtifactReviewRecords(tx: StorageReadTx): ArtifactReviewRecord[] {
  return tx.all<ReviewRow>(`${SELECT_REVIEW} ORDER BY artifact_id, artifact_version`).map(readRow);
}

/** Lists every Review of one Artifact in version order. */
export function listArtifactReviewsForArtifact(
  tx: StorageReadTx,
  artifactId: string
): ArtifactReviewRecord[] {
  return tx
    .all<ReviewRow>(`${SELECT_REVIEW} WHERE artifact_id = ? ORDER BY artifact_version`, artifactId)
    .map(readRow);
}

/** Iterates every undecided Review of the Workspace, oldest first, decoding one row at a time. */
export function* iterateOpenArtifactReviewRecords(
  tx: StorageReadTx
): IterableIterator<ArtifactReviewRecord> {
  for (const row of tx.all<ReviewRow>(
    `${SELECT_REVIEW} WHERE decision IS NULL ORDER BY created_at, review_id`
  ))
    yield readRow(row);
}

/** Reads the Review of one exact version, or null when that version has none. */
export function readArtifactReview(
  tx: StorageReadTx,
  artifactId: string,
  artifactVersion: number
): ArtifactReviewRecord | null {
  const row = tx.get<ReviewRow>(
    `${SELECT_REVIEW} WHERE artifact_id = ? AND artifact_version = ?`,
    artifactId,
    artifactVersion
  );
  return row ? readRow(row) : null;
}

export function reviewIdOf(
  workspaceId: string,
  { artifactId, artifactVersion }: { readonly artifactId: string; readonly artifactVersion: number }
): string {
  return deriveEntityId('arev', [workspaceId, artifactId, artifactVersion]);
}

function mediaTypeOf({ content }: Artifact): string {
  switch (content.format) {
    case 'file':
      return content.mediaType;
    case 'markdown':
      return 'text/markdown';
    case 'text':
      return 'text/plain';
    case 'json':
      return 'application/json';
  }
}

/** Calls the Material owner; its refusals keep their meaning. */
export function withMaterial<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return mapMaterialErrorToStorageRefusal(error, 'load');
  }
}

/**
 * Opens the Review of a version that was accepted in the same transaction, or that already exists.
 *
 * A proposal is checked here, once: its base revision must exist with that digest, and the version
 * must have the media type of the Material. Neither can change later. The caller proves that the
 * Turn received that base revision.
 */
export function createArtifactReview(
  tx: StorageWriteTx,
  { workspaceId }: ArtifactRequest,
  input: {
    readonly record: ArtifactVersionRecord;
    readonly agentId: string | null;
    readonly proposal: ArtifactMaterialProposal | null;
  }
): void {
  const { artifact, version } = input.record;
  const { proposal } = input;
  if (proposal) {
    const materials = { tx, workspaceId };
    const [material, base] = withMaterial(() => [
      getWorkspaceMaterial(materials, proposal.materialId),
      getWorkspaceMaterialRevision(materials, proposal.materialId, proposal.baseRevisionId),
    ]);
    if (
      base.contentDigest !== proposal.baseContentDigest ||
      mediaTypeOf(artifact) !== (material.kind === 'markdown' ? 'text/markdown' : 'text/plain')
    )
      loadRefusal('invalid_request', 'material-proposal');
  }
  tx.run(
    `INSERT INTO artifact_reviews (
       schema_version, workspace_id, review_id, artifact_id, artifact_version, content_digest,
       source_thread_id, source_turn_id, source_agent_id,
       proposal_material_id, proposal_base_revision_id, proposal_base_content_digest, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    workspaceId,
    reviewIdOf(workspaceId, { artifactId: artifact.id, artifactVersion: artifact.version }),
    artifact.id,
    artifact.version,
    artifact.contentDigest,
    version.threadId,
    version.turnId,
    input.agentId,
    proposal?.materialId ?? null,
    proposal?.baseRevisionId ?? null,
    proposal?.baseContentDigest ?? null,
    artifact.updatedAt
  );
}

/** Adds a person's assessment to the Review of the version that it names. */
export function addReviewJudgement(tx: StorageWriteTx, judgement: JudgementRecord): void {
  const { target } = judgement;
  if (target.kind !== 'artifact-version') loadRefusal('invalid_request', 'judgement-target');
  const added = tx.run(
    `UPDATE artifact_reviews SET judgements = json_insert(judgements, '$[#]', json(?))
      WHERE artifact_id = ? AND artifact_version = ? AND content_digest = ?`,
    JSON.stringify(JudgementRecordSchema.parse(judgement)),
    target.artifactId,
    target.artifactVersion,
    target.contentDigest
  );
  if (added.changes !== 1) loadRefusal('stale', 'artifact-review');
}

/** Records the first human decision on an open Review in the caller's write transaction. */
export function recordArtifactReviewDecision(
  tx: StorageWriteTx,
  input: {
    readonly artifactId: string;
    readonly artifactVersion: number;
    readonly decision: ArtifactReviewDecision;
    readonly decisionActorId: string;
    readonly decisionRequestId: string;
    readonly feedback: string | null;
    readonly rangeFeedback: ArtifactReviewRangeFeedback | null;
    readonly decidedAt: string;
    readonly appliedMaterialRevisionId: string | null;
    readonly followUpTurnId: string | null;
  }
): void {
  tx.run(
    `UPDATE artifact_reviews SET
       decision = ?, decision_actor_id = ?, decision_request_id = ?, feedback = ?,
       range_feedback = ?, decided_at = ?, applied_material_revision_id = ?, follow_up_turn_id = ?
     WHERE artifact_id = ? AND artifact_version = ? AND decision IS NULL`,
    input.decision,
    input.decisionActorId,
    input.decisionRequestId,
    input.feedback,
    input.rangeFeedback && JSON.stringify(input.rangeFeedback),
    input.decidedAt,
    input.appliedMaterialRevisionId,
    input.followUpTurnId,
    input.artifactId,
    input.artifactVersion
  );
}
