import { z } from 'zod';
import { LaunchIdSchema, ThreadIdSchema, TurnIdSchema, WorkspaceIdSchema } from '../common/ids.js';

/** Product-safe file manifest summary attached to runtime evidence. */
export const RuntimeEvidenceManifestEntrySchema = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative(),
    digest: z.string().min(1),
  })
  .strict();

/** Durable workspace runtime evidence read model. */
export const RuntimeEvidenceRecordSchema = z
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
    uploadManifest: z.array(RuntimeEvidenceManifestEntrySchema),
    downloadManifest: z.array(RuntimeEvidenceManifestEntrySchema),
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
  .strict();

/** Product-safe reference to evidence material included in an evidence bundle. */
export const EvidenceBundleRefSchema = z
  .object({
    kind: z.string().min(1),
    ref: z.string().min(1),
  })
  .strict();

/** Durable workspace evidence bundle read model. */
export const EvidenceBundleRecordSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema.nullable(),
    goalId: z.string().min(1).nullable(),
    turnId: TurnIdSchema.nullable(),
    launchId: LaunchIdSchema.nullable(),
    backendType: z.string().min(1).nullable(),
    sourceKind: z.string().min(1),
    summary: z.string().min(1),
    rawEvidenceRefs: z.array(EvidenceBundleRefSchema),
    redactedEvidenceRefs: z.array(EvidenceBundleRefSchema),
    contentDigests: z.array(z.string().min(1)),
    retentionClass: z.enum([
      'ephemeral-diagnostic',
      'turn-evidence',
      'workspace-audit',
      'restricted-raw',
      'legal-hold',
    ]),
    sensitivityClass: z.enum(['product-safe', 'restricted', 'secret']),
    importStatus: z.enum([
      'collected',
      'verified',
      'normalized',
      'promoted',
      'quarantined',
      'expired',
    ]),
    requiredFeatures: z.array(z.string().min(1)),
    createdAt: z.string().datetime(),
  })
  .strict();

/** Server-owned evidence in the existing bundle family, with no Workspace anchor. */
export const ServerEvidenceBundleRecordSchema = EvidenceBundleRecordSchema.extend({
  workspaceId: z.never().optional(),
  owner: z.object({ kind: z.literal('server') }).strict(),
});

/** Product-safe file manifest summary attached to runtime evidence. */
export type RuntimeEvidenceManifestEntry = z.infer<typeof RuntimeEvidenceManifestEntrySchema>;
/** Durable workspace runtime evidence read model. */
export type RuntimeEvidenceRecord = z.infer<typeof RuntimeEvidenceRecordSchema>;
/** Product-safe reference to evidence material included in an evidence bundle. */
export type EvidenceBundleRef = z.infer<typeof EvidenceBundleRefSchema>;
/** Durable workspace evidence bundle read model. */
export type EvidenceBundleRecord = z.infer<typeof EvidenceBundleRecordSchema>;
/** Server-owned evidence bundle read model. */
export type ServerEvidenceBundleRecord = z.infer<typeof ServerEvidenceBundleRecordSchema>;
