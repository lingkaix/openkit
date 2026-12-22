import {
  LaunchIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';

/** Product-safe file manifest summary attached to runtime evidence. */
const StoredRuntimeEvidenceManifestV1Schema = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative(),
    digest: z.string().min(1),
  })
  .strip();

/** Fixed retained v1 runtime evidence meaning; current wire objects admit new publications separately. */
export const StoredRuntimeEvidenceV1Schema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema.nullable(),
    turnId: TurnIdSchema.nullable(),
    goalId: z.string().min(1).nullable(),
    taskId: z.string().min(1).nullable(),
    launchId: LaunchIdSchema.nullable(),
    backendType: z.string().min(1).nullable(),
    backendVersion: z.string().min(1).nullable(),
    placement: z.enum(['local', 'remote', 'unknown']),
    phase: z.enum([
      'sandbox-create',
      'capability-negotiation',
      'policy-apply',
      'provider-attach',
      'heartbeat',
      'file-transfer',
      'transcript-collection',
      'workspace-change-collection',
      'checkpoint',
      'teardown',
      'backend-error',
    ]),
    summary: z.string().min(1),
    policyDigest: z.string().min(1).nullable(),
    workerImage: z.string().min(1).nullable(),
    sandboxSummary: z.string().min(1).nullable(),
    capabilitySummary: z.string().min(1).nullable(),
    uploadManifest: z.array(StoredRuntimeEvidenceManifestV1Schema),
    downloadManifest: z.array(StoredRuntimeEvidenceManifestV1Schema),
    transcriptSummary: z.string().min(1).nullable(),
    workspaceChangeSummary: z.string().min(1).nullable(),
    controlSummary: z.string().min(1).nullable(),
    outcome: z.enum(['succeeded', 'failed', 'cancelled', 'timed_out', 'unknown']),
    exitCode: z.number().int().nullable(),
    signal: z.string().min(1).nullable(),
    stopReason: z.string().min(1).nullable(),
    errorCode: z.string().min(1).nullable(),
    errorMessage: z.string().min(1).nullable(),
    redactedStdoutSummary: z.string().min(1).nullable(),
    redactedStderrSummary: z.string().min(1).nullable(),
    evidenceBundleIds: z.array(z.string().min(1)),
    contentDigests: z.array(z.string().min(1)),
    requiredFeatures: z.array(z.string().min(1)),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    collectedAt: z.string().datetime().nullable(),
  })
  .strip();

/** One record of what a Worker environment did, as readers get it. */
export type RuntimeEvidence = z.output<typeof StoredRuntimeEvidenceV1Schema>;

/** One stored record, with its columns as they are. */
export interface RuntimeEvidenceRow {
  readonly schemaVersion: unknown;
  readonly runtime_evidence_id: string;
  readonly workspace_id: string;
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly goal_id: string | null;
  readonly task_id: string | null;
  readonly launch_id: string | null;
  readonly backend_type: string | null;
  readonly backend_version: string | null;
  readonly placement: string;
  readonly phase: string;
  readonly summary: string;
  readonly policy_digest: string | null;
  readonly worker_image: string | null;
  readonly sandbox_summary: string | null;
  readonly capability_summary: string | null;
  readonly upload_manifest_json: string;
  readonly download_manifest_json: string;
  readonly transcript_summary: string | null;
  readonly workspace_change_summary: string | null;
  readonly control_summary: string | null;
  readonly outcome: string;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly stop_reason: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly redacted_stdout_summary: string | null;
  readonly redacted_stderr_summary: string | null;
  readonly evidence_bundle_ids_json: string;
  readonly content_digests_json: string;
  readonly required_features_json: string;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly collected_at: string | null;
}

/** Decodes one stored record. */
export function runtimeEvidenceFromRow(row: RuntimeEvidenceRow): RuntimeEvidence {
  readRetainedV1(row, () => undefined);
  return StoredRuntimeEvidenceV1Schema.parse({
    id: row.runtime_evidence_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    goalId: row.goal_id,
    taskId: row.task_id,
    launchId: row.launch_id,
    backendType: row.backend_type,
    backendVersion: row.backend_version,
    placement: row.placement,
    phase: row.phase,
    summary: row.summary,
    policyDigest: row.policy_digest,
    workerImage: row.worker_image,
    sandboxSummary: row.sandbox_summary,
    capabilitySummary: row.capability_summary,
    uploadManifest: JSON.parse(row.upload_manifest_json) as unknown,
    downloadManifest: JSON.parse(row.download_manifest_json) as unknown,
    transcriptSummary: row.transcript_summary,
    workspaceChangeSummary: row.workspace_change_summary,
    controlSummary: row.control_summary,
    outcome: row.outcome,
    exitCode: row.exit_code,
    signal: row.signal,
    stopReason: row.stop_reason,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    redactedStdoutSummary: row.redacted_stdout_summary,
    redactedStderrSummary: row.redacted_stderr_summary,
    evidenceBundleIds: JSON.parse(row.evidence_bundle_ids_json) as unknown,
    contentDigests: JSON.parse(row.content_digests_json) as unknown,
    requiredFeatures: JSON.parse(row.required_features_json) as unknown,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    collectedAt: row.collected_at,
  });
}

/** Stores one record in the transaction of what it describes. An exact repeat writes nothing. */
export function recordRuntimeEvidenceInTx(
  tx: StorageWriteTx,
  runtimeEvidence: RuntimeEvidence
): RuntimeEvidence {
  const existingRow = tx.get<RuntimeEvidenceRow>(
    'SELECT schema_version AS schemaVersion, * FROM runtime_evidence WHERE runtime_evidence_id = ?',
    runtimeEvidence.id
  );
  if (existingRow) {
    const existing = runtimeEvidenceFromRow(existingRow);
    if (JSON.stringify(existing) !== JSON.stringify(runtimeEvidence)) {
      throw new Error(`Runtime evidence replay conflict: ${runtimeEvidence.id}`);
    }
    return existing;
  }
  tx.run(
    `INSERT INTO runtime_evidence (
      schema_version,
      runtime_evidence_id,
      workspace_id,
      thread_id,
      turn_id,
      goal_id,
      task_id,
      launch_id,
      backend_type,
      backend_version,
      placement,
      phase,
      summary,
      policy_digest,
      worker_image,
      sandbox_summary,
      capability_summary,
      upload_manifest_json,
      download_manifest_json,
      transcript_summary,
      workspace_change_summary,
      control_summary,
      outcome,
      exit_code,
      signal,
      stop_reason,
      error_code,
      error_message,
      redacted_stdout_summary,
      redacted_stderr_summary,
      evidence_bundle_ids_json,
      content_digests_json,
      required_features_json,
      created_at,
      started_at,
      completed_at,
      collected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    writeRetainedV1({}).schemaVersion,
    runtimeEvidence.id,
    runtimeEvidence.workspaceId,
    runtimeEvidence.threadId,
    runtimeEvidence.turnId,
    runtimeEvidence.goalId,
    runtimeEvidence.taskId,
    runtimeEvidence.launchId,
    runtimeEvidence.backendType,
    runtimeEvidence.backendVersion,
    runtimeEvidence.placement,
    runtimeEvidence.phase,
    runtimeEvidence.summary,
    runtimeEvidence.policyDigest,
    runtimeEvidence.workerImage,
    runtimeEvidence.sandboxSummary,
    runtimeEvidence.capabilitySummary,
    JSON.stringify(runtimeEvidence.uploadManifest),
    JSON.stringify(runtimeEvidence.downloadManifest),
    runtimeEvidence.transcriptSummary,
    runtimeEvidence.workspaceChangeSummary,
    runtimeEvidence.controlSummary,
    runtimeEvidence.outcome,
    runtimeEvidence.exitCode,
    runtimeEvidence.signal,
    runtimeEvidence.stopReason,
    runtimeEvidence.errorCode,
    runtimeEvidence.errorMessage,
    runtimeEvidence.redactedStdoutSummary,
    runtimeEvidence.redactedStderrSummary,
    JSON.stringify(runtimeEvidence.evidenceBundleIds),
    JSON.stringify(runtimeEvidence.contentDigests),
    JSON.stringify(runtimeEvidence.requiredFeatures),
    runtimeEvidence.createdAt,
    runtimeEvidence.startedAt,
    runtimeEvidence.completedAt,
    runtimeEvidence.collectedAt
  );
  return runtimeEvidence;
}
