import {
  BackendWorkspaceHandleSchema,
  RuntimeEvidenceRecordSchema,
} from '@openkit/app-api-schemas';
import { SandboxIncarnationIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { ProjectWorkerBackendCleanupInput } from './worker-backend-cleanup-projection.js';

/** The writer loads the exact immutable package in its own Workspace scope. */
export type ProjectWorkerBackendCleanupCommand = Omit<
  ProjectWorkerBackendCleanupInput,
  'environmentPackage'
> & { readonly packageDigest: string };

/** Bounded native cleanup request; the whole SQL body verifies its package digest and lineage. */
export const ProjectWorkerBackendCleanupCommandSchema: z.ZodType<ProjectWorkerBackendCleanupCommand> =
  z
    .object({
      agentSessionId: z.string().min(1),
      backendType: z.string().min(1),
      backendVersion: z.string().nullable(),
      completedAt: z.string().datetime(),
      outcome: z.literal('succeeded'),
      packageSnapshotId: z.string().min(1),
      placement: RuntimeEvidenceRecordSchema.shape.placement,
      threadId: z.string().min(1),
      turnId: z.string().min(1),
      workerImage: z.string().nullable(),
      workspaceId: z.string().min(1),
      packageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      backendSessionId: SandboxIncarnationIdSchema,
      workspaceHandoffState: z.enum(['pending', 'complete']),
      materializationNotPublished: z.boolean().optional(),
    })
    .strict();

/** Closed durable acknowledgement projection, not a physical release or a second cleanup record. */
export const WorkerBackendCleanupProjectionResultSchema = z
  .object({
    handles: z.array(BackendWorkspaceHandleSchema),
    evidence: RuntimeEvidenceRecordSchema,
    workspaceHandoffComplete: z.boolean(),
  })
  .strict();
