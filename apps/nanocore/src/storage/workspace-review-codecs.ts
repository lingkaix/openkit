import { ActorRefSchema, AuditEventSchema } from '@openkit/protocol';
import {
  StagedWorkspaceReviewSchema,
  WorkspaceApplyResultSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { WorkspaceSnapshotPairSchema } from '../runtime/workspace-collect-wire.js';

/** Exact original nonaccepted decision facts; no SQL, callback or authority decision crosses the wire. */
export const ControlWorkspaceReviewDecisionSchema = z
  .object({
    actor: ActorRefSchema.optional(),
    authentication: AuditEventSchema.shape.authentication.optional(),
    workspaceId: StagedWorkspaceReviewSchema.shape.workspaceId,
    reviewId: StagedWorkspaceReviewSchema.shape.id,
    status: z.enum(['needs_refinement', 'rejected', 'blocked']),
    requestId: z.string().min(1),
    updatedAt: StagedWorkspaceReviewSchema.shape.updatedAt,
  })
  .strict();
/** Original Review/Audit tuple input, admitted by the current Main command owner. */
export type ControlWorkspaceReviewDecision = z.infer<typeof ControlWorkspaceReviewDecisionSchema>;

/** Fixed native categories; original identifier-bearing messages are reconstructed locally. */
export const WORKSPACE_REVIEW_REFUSALS = {
  review_absent: { message: 'Workspace synchronization review not found.', status: 404 },
  change_set_absent: { message: 'Workspace change set not found.', status: 404 },
  base_changed: { message: 'Workspace snapshot accepted base changed during apply.', status: 409 },
  resolved: { message: 'Workspace synchronization review is already resolved.', status: 404 },
  unsupported_retained_format: { message: 'Unsupported retained record format.', status: 409 },
} as const;
/** One private translation of an existing owned refusal, never an arbitrary native diagnostic. */
export class WorkspaceReviewDecisionRefusal extends Error {
  constructor(readonly code: keyof typeof WORKSPACE_REVIEW_REFUSALS) {
    super(WORKSPACE_REVIEW_REFUSALS[code].message);
  }
}

/** Exact existing accepted finish; authorization stays with the current Main effect owner. */
export const ControlWorkspaceReviewFinishSchema = ControlWorkspaceReviewDecisionSchema.omit({
  status: true,
})
  .extend({
    result: WorkspaceApplyResultSchema,
    advanceCursor: z
      .object({
        storageRef: z.string().min(1),
        workSlot: z.string().min(1),
        expectedAcceptedBase: WorkspaceSnapshotPairSchema,
        nextAcceptedBase: WorkspaceSnapshotPairSchema,
      })
      .strict()
      .optional(),
  })
  .strict();
/** Original Result/ApplyAudit/Evidence/accepted-base/terminalReview/ReviewAudit tuple. */
export type ControlWorkspaceReviewFinish = z.infer<typeof ControlWorkspaceReviewFinishSchema>;
