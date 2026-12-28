import {
  ActorRefSchema,
  ApprovalRequestIdSchema,
  AuditEventIdSchema,
  AuditEventSchema,
  CapabilityCallIdSchema,
  CapabilityCallStatusSchema,
  PendingRequestDispositionSchema,
  PendingRequestEndingSchema,
  PendingRequestStateSchema,
  PermissionDecisionIdSchema,
  PolicyDecisionV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ConnectorPinSchema, DestinationObservationSchema } from './action-operations.js';

const PermissionDecisionResultSchema = z.enum([
  'allow',
  'deny',
  'require_approval',
  'require_escalation',
  'defer',
  'not_applicable',
  'error',
]);

/** Redacted workspace permission decision exposed through the App API. */
export const WorkspacePermissionDecisionSchema = z
  .object({
    decisionId: PermissionDecisionIdSchema,
    ownerScope: z.literal('workspace'),
    workspaceId: WorkspaceIdSchema,
    policyEngineVersion: z.string().min(1),
    policySnapshotId: z.string().min(1),
    subjectSummary: z.unknown(),
    action: z.string().min(1),
    resourceSummary: z.unknown(),
    contextSummary: z.unknown(),
    result: PermissionDecisionResultSchema,
    reasonCode: z.string().min(1),
    enforcementPoint: z.string().min(1),
    mediation: PolicyDecisionV1Schema.optional(),
    requiredApprovalKind: z.string().min(1).nullable(),
    approvalId: z.string().min(1).nullable(),
    auditEventId: AuditEventIdSchema.nullable(),
    createdAt: z.string().datetime(),
  })
  .strict();

/** How a Policy statement that a decision named compares with the admitted Policy of this moment. */
export const PermissionDecisionRuleSchema = z
  .object({
    /** Which Policy document supplied the statement; absent on legacy records without `evaluatedRules`. */
    document: z.enum(['server', 'workspace']).optional(),
    statementId: z.string().min(1),
    /**
     * `decided` gave the result and may also have spent a use, `consumed` only spent one, and `matched` applied while
     * something else gave the result.
     */
    role: z.enum(['decided', 'consumed', 'matched']),
    /**
     * `not_comparable` means that the decision recorded only the name of the statement, and `unknown`
     * that the present Policy could not be read now.
     */
    state: z.enum(['same', 'changed', 'gone', 'not_comparable', 'unknown']),
  })
  .strict();

/** One Workspace permission decision as its list gives it, compared with the present Policy for a Server administrator only. */
export const ReadWorkspacePermissionDecisionResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    permissionDecision: WorkspacePermissionDecisionSchema,
    /**
     * Each Policy statement that the decision names, the deciding one first. Empty when no statement
     * took part, null when the record cannot tell which ones did, for example because the rule of a
     * gate is in the earlier decision of that gate, and absent for a reader who may not administer
     * Policy.
     */
    rules: z.array(PermissionDecisionRuleSchema).nullable().optional(),
    /**
     * Whether the recorded rule list hit the storage cap (`true`) or is complete (`false`).
     * Absent on legacy rows without recorded evaluated rules and for readers who may not administer
     * Policy.
     */
    rulesTruncated: z.boolean().optional(),
  })
  .strict();

/** Redacted server permission decision exposed through the App API. */
export const ServerPermissionDecisionSchema = z
  .object({
    decisionId: PermissionDecisionIdSchema,
    ownerScope: z.literal('server'),
    workspaceId: z.null(),
    policyEngineVersion: z.string().min(1),
    policySnapshotId: z.string().min(1),
    subjectSummary: z.unknown(),
    action: z.string().min(1),
    resourceSummary: z.unknown(),
    contextSummary: z.unknown(),
    result: PermissionDecisionResultSchema,
    reasonCode: z.string().min(1),
    enforcementPoint: z.string().min(1),
    mediation: PolicyDecisionV1Schema.optional(),
    requiredApprovalKind: z.string().min(1).nullable(),
    approvalId: z.string().min(1).nullable(),
    auditEventId: AuditEventIdSchema.nullable(),
    createdAt: z.string().datetime(),
  })
  .strict();

/** Redacted owner evidence anchored to one visible Workspace event, never a result payload. */
export const ActionLinkSchema = z.strictObject({
  eventId: AuditEventIdSchema,
  requestId: RequestIdSchema,
  operation: z.enum(['action.read', 'action.call']),
  threadId: ThreadIdSchema.nullable(),
  turnId: TurnIdSchema.nullable(),
  actor: ActorRefSchema,
  representedPerson: UserIdSchema,
  pin: ConnectorPinSchema.optional(),
  targetKeys: z.array(z.string()).optional(),
  gate: z
    .strictObject({
      approvalRequestId: ApprovalRequestIdSchema,
      state: PendingRequestStateSchema,
      resolution: z.enum(['granted', 'denied']).nullable(),
      ending: PendingRequestEndingSchema.nullable(),
      disposition: PendingRequestDispositionSchema.nullable(),
      answer: z.strictObject({ eventId: AuditEventIdSchema, actor: ActorRefSchema }).optional(),
    })
    .optional(),
  call: z
    .strictObject({
      capabilityCallId: CapabilityCallIdSchema,
      admitEventId: AuditEventIdSchema,
      finishEventId: AuditEventIdSchema.optional(),
      status: CapabilityCallStatusSchema,
      errorCode: z.string().nullable(),
      resultOmittedReason: z.literal('result_too_large').optional(),
      destinationObservation: DestinationObservationSchema.optional(),
    })
    .optional(),
  incomplete: z.enum(['missing', 'ambiguous', 'unavailable']).optional(),
});
export type ActionLink = z.infer<typeof ActionLinkSchema>;

/** Read-only workspace audit event ledger for one workspace. */
export const ListWorkspaceAuditEventsResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    actionLinks: z.array(ActionLinkSchema),
    auditEvents: z.array(AuditEventSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

/** Read-only server audit event ledger. */
export const ListServerAuditEventsResponseSchema = z
  .object({
    auditEvents: z.array(AuditEventSchema),
    nextCursor: z.string().nullable().optional(),
  })
  .strict();

/** Read-only workspace audit event ledger for one workspace. */
export type ListWorkspaceAuditEventsResponse = z.infer<
  typeof ListWorkspaceAuditEventsResponseSchema
>;
/** Read-only server audit event ledger. */
export type ListServerAuditEventsResponse = z.infer<typeof ListServerAuditEventsResponseSchema>;

/** Read-only server permission decision ledger. */
export const ListServerPermissionDecisionsResponseSchema = z
  .object({
    permissionDecisions: z.array(ServerPermissionDecisionSchema),
    nextCursor: z.string().nullable().optional(),
  })
  .strict();

/** Read-only workspace permission decision ledger for one workspace. */
export const ListWorkspacePermissionDecisionsResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    permissionDecisions: z.array(WorkspacePermissionDecisionSchema),
    nextCursor: z.string().nullable().optional(),
  })
  .strict();

/** How a Policy statement that a decision named compares with the admitted Policy of this moment. */
export type PermissionDecisionRule = z.infer<typeof PermissionDecisionRuleSchema>;
/** One Workspace permission decision as its list gives it, compared with the present Policy for a Server administrator only. */
export type ReadWorkspacePermissionDecisionResponse = z.infer<
  typeof ReadWorkspacePermissionDecisionResponseSchema
>;
/** Redacted workspace permission decision. */
export type WorkspacePermissionDecision = z.infer<typeof WorkspacePermissionDecisionSchema>;
/** Redacted server permission decision. */
export type ServerPermissionDecision = z.infer<typeof ServerPermissionDecisionSchema>;
/** Read-only server permission decision ledger. */
export type ListServerPermissionDecisionsResponse = z.infer<
  typeof ListServerPermissionDecisionsResponseSchema
>;
/** Read-only workspace permission decision ledger for one workspace. */
export type ListWorkspacePermissionDecisionsResponse = z.infer<
  typeof ListWorkspacePermissionDecisionsResponseSchema
>;
