import type { Turn } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { recordEvidenceBundleInTx } from '../storage/evidence-bundle-records.js';
import { type HistoryWriter, refuseHistoryConflict } from './history-events.js';
import { readTurnRow } from './history-records.js';
import { recordRuntimeEvidenceInTx } from './runtime-evidence-v1.js';

/** The files that a Worker wrote about its Turn, and whether they agree with its live reports. */
export interface WorkerTranscriptCheck {
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly contentDigests: readonly string[];
  readonly verified: boolean;
}

/**
 * Keeps what Core found when it checked the transcript of an ended Worker Turn.
 *
 * It is stored in the transaction that ends the Turn, so an ended Turn never waits for its evidence.
 * What the transcript says is in the Items of the Turn. The files themselves are not kept, so their
 * digests name what was checked and nobody can check it again.
 */
export function recordTranscriptCheck(
  writer: HistoryWriter,
  turnId: string,
  {
    transcript,
    error,
  }: {
    readonly transcript?: WorkerTranscriptCheck | undefined;
    readonly error?: Turn['error'] | undefined;
  }
): void {
  const turn = readTurnRow(writer.tx, writer.owner, turnId)?.turn;
  if (!turn || !transcript || writer.owner.kind !== 'workspace')
    refuseHistoryConflict('transcript-owner');
  const { launchId, packageSnapshotId, verified } = transcript;
  const contentDigests = [...transcript.contentDigests];
  // One package starts one Worker for one Turn, so it names both records.
  const idOf = (kind: string, prefix: string) =>
    `${prefix}_${sha256Hex(`${kind}:${packageSnapshotId}`).slice(0, 24)}`;
  const summary = verified
    ? 'The transcript of the Worker agrees with what it reported while it ran.'
    : 'The transcript of the Worker does not agree with what it reported while it ran.';
  const lineage = {
    workspaceId: writer.owner.workspaceId,
    threadId: turn.threadId,
    turnId,
    goalId: null,
    launchId,
    backendType: 'nanohost',
  };
  const bundle = recordEvidenceBundleInTx(writer.tx, {
    ...lineage,
    id: idOf('worker-transcript', 'evb'),
    sourceKind: 'worker-transcript',
    summary,
    rawEvidenceRefs: [],
    redactedEvidenceRefs: [],
    contentDigests,
    retentionClass: 'turn-evidence',
    sensitivityClass: 'product-safe',
    importStatus: verified ? 'verified' : 'quarantined',
    requiredFeatures: ['evidence.bundle.v1'],
    createdAt: writer.now,
  });
  recordRuntimeEvidenceInTx(writer.tx, {
    ...lineage,
    id: idOf('worker-transcript', 'rte'),
    taskId: null,
    backendVersion: null,
    placement: 'unknown',
    phase: 'transcript-collection',
    summary,
    policyDigest: null,
    workerImage: null,
    sandboxSummary: null,
    capabilitySummary: null,
    uploadManifest: [],
    downloadManifest: [],
    transcriptSummary: summary,
    workspaceChangeSummary: null,
    controlSummary: null,
    outcome: verified ? 'succeeded' : 'failed',
    exitCode: null,
    signal: null,
    stopReason: null,
    errorCode: verified ? null : (error?.code ?? null),
    errorMessage: verified ? null : (error?.message ?? null),
    redactedStdoutSummary: null,
    redactedStderrSummary: null,
    evidenceBundleIds: [bundle.id],
    contentDigests,
    requiredFeatures: ['runtime.evidence.v1'],
    createdAt: writer.now,
    startedAt: null,
    completedAt: null,
    collectedAt: writer.now,
  });
}
