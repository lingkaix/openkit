import {
  AccessTokenIdSchema,
  PendingRequestClaimSchema,
  PendingRequestDispositionSchema,
  PendingRequestResolutionSchema,
  PendingRequestStateSchema,
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { OpenKitAccessTokenScopeSchema } from './auth.js';
import type { OperationDefinition } from './operation-contract.js';

/** Shared Goal identities and compare-and-set revisions. */
const id = z.string().min(1).max(160);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(16_000);
/** Authored domain bounds; native Goal capture supplies attribution, delegate and exact source. */
export const GoalDomainProposalSchema = z
  .object({
    id: PolicyDelegationV1Schema.shape.id,
    scope: PolicyDelegationV1Schema.shape.scope.extend({
      // Keep browser imports neutral; NanoCore checks exact parity with the native Policy registry.
      actions: z
        .array(
          z.enum([
            'api.call',
            'administration.configuration.apply',
            'approval.respond',
            'artifact.read',
            'artifact.write',
            'audit.read',
            'deployment.recover',
            'invitation.respond',
            'knowledge.propose',
            'knowledge.read',
            'knowledge.write',
            'llm.gateway.use',
            'membership.manage',
            'network.egress',
            'review.apply',
            'runtime.launch',
            'thread.read',
            'tool.grant',
            'tool.use',
            'turn.run',
            'vault.admin',
            'vault.delegate-refresh',
            'vault.use',
            'workspace.configure',
            'workspace.export',
            'workspace.leave',
            'workspace.lifecycle',
            'workspace.read',
            'workspace.write',
          ])
        )
        .min(1),
      resources: z
        .array(
          z.union([
            z
              .object({
                kind: z.literal('container'),
                container: z.discriminatedUnion('kind', [
                  z
                    .object({
                      kind: z.literal('goal'),
                      id,
                      owner: z
                        .object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema })
                        .strict(),
                    })
                    .strict(),
                  z
                    .object({
                      kind: z.literal('workspace'),
                      id: WorkspaceIdSchema,
                      owner: z
                        .object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema })
                        .strict(),
                    })
                    .strict(),
                  z
                    .object({
                      kind: z.literal('thread'),
                      id: ThreadIdSchema,
                      owner: z
                        .object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema })
                        .strict(),
                    })
                    .strict(),
                  z
                    .object({
                      kind: z.literal('turn'),
                      id: TurnIdSchema,
                      owner: z
                        .object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema })
                        .strict(),
                    })
                    .strict(),
                ]),
              })
              .strict(),
            PolicyResourceV1Schema.options[1],
          ])
        )
        .min(1),
    }),
    lifetime: PolicyDelegationV1Schema.shape.lifetime,
  })
  .strict();
/** The exact authorizing commitment; these historical revisions are not current-state fences. */
export const GoalCommitmentSchema = z.object({
  intentBasis: z.object({ revision, intent: text }),
  cards: z
    .array(z.object({ cardId: id, revision, description: text, priority: z.number().int() }))
    .max(200),
  permittedAdjustments: text,
  completionEvidence: z.array(text).min(1).max(100),
  boundaries: text,
});
/** Exact owner evidence named by a completion candidate. */
export const GoalEvidenceSchema = z.object({
  kind: z.enum(['item', 'artifact', 'capability-call', 'evidence-bundle', 'knowledge-source']),
  id,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
/** Captured accept-completion intent; unresolved work remains explicit. */
export const GoalCompletionCandidateSchema = z.object({
  intentRevision: revision,
  intent: text,
  planVersionId: id,
  evidence: z.array(GoalEvidenceSchema).max(200),
  unresolvedWork: z.array(text).max(100),
  summary: text,
});
/** Terminal Goal disposition records the actual human decider. */
export const GoalDispositionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cancelled'), reason: text, actorId: UserIdSchema, at: z.string() }),
  z.object({
    kind: z.literal('failed'),
    reason: text,
    actorId: UserIdSchema,
    at: z.string(),
    unresolvedIds: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('accepted'),
    candidate: GoalCompletionCandidateSchema,
    pendingRequestId: id,
    actorId: UserIdSchema,
    at: z.string(),
  }),
]);
/** Non-secret originating credential identity, retained solely for current authority re-evaluation. */
export const GoalActorContextSchema = z.object({
  userId: UserIdSchema,
  kind: z.enum(['local', 'session', 'token']),
  tokenId: AccessTokenIdSchema.optional(),
  tokenScope: OpenKitAccessTokenScopeSchema.optional(),
  tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
  adminTokenId: AccessTokenIdSchema.optional(),
});
/** Core-owned outcome, intent history, pointers, and the two-field wake marker. */
export const GoalRecordSchema = z.object({
  goalId: id,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  responsibleUserId: UserIdSchema,
  intent: text,
  intentRevision: revision,
  responsibleActorContext: GoalActorContextSchema,
  intentHistory: z.array(
    z.object({ revision, intent: text, actorId: UserIdSchema, at: z.string() })
  ),
  proposedPlanVersionId: id.nullable(),
  activePlanVersionId: id.nullable(),
  stopping: z
    .object({
      reason: text,
      actorId: UserIdSchema,
      at: z.string(),
      target_terminal: z.enum(['Completed', 'Failed', 'Cancelled']).optional(),
    })
    .nullable()
    .optional(),
  disposition: GoalDispositionSchema.nullable(),
  changeRevision: revision,
  consideredRevision: revision,
  createdAt: z.string(),
  updatedAt: z.string(),
});
/** Desired contribution; observed Task state is projected separately. */
export const GoalCardSchema = z.object({
  cardId: id,
  goalId: id,
  description: text,
  priority: z.number().int(),
  revision,
  cancelled: z.boolean(),
  cancellationReason: text.nullable(),
  stopping: z.object({ reason: text, at: z.string(), actorId: UserIdSchema }).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
/** Immutable commitment bytes and their fixed-format SHA-256 identity. */
export const GoalPlanVersionSchema = z.object({
  planVersionId: id,
  goalId: id,
  sequence: revision,
  bytes: z.string(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  commitment: GoalCommitmentSchema,
  pendingRequestId: id,
  createdAt: z.string(),
});
/** A retained ordinary Task association, with authority at its reservation boundary. */
export const GoalTaskLinkSchema = z.object({
  goalId: id,
  cardId: id,
  threadId: ThreadIdSchema,
  planVersionId: id,
  cardRevision: revision,
});
/** One read journey joins records without creating a second Task lifecycle. */
export const GoalViewSchema = z.object({
  goal: GoalRecordSchema.nullable(),
  cards: z.array(GoalCardSchema),
  versions: z.array(GoalPlanVersionSchema),
  tasks: z.array(
    GoalTaskLinkSchema.extend({
      /** First ordinary Task Turn admission time; a reservation alone supplies no time. */
      admittedAt: z.string().nullable(),
      missing: z.boolean(),
      turns: z.array(
        z.object({ turnId: id, status: z.string(), completedAt: z.string().nullable() })
      ),
    })
  ),
  requests: z.array(
    z.object({
      requestId: id,
      operation: z.string(),
      state: PendingRequestStateSchema,
      resolution: PendingRequestResolutionSchema.nullable(),
      reason: z.string().nullable(),
      decidingActorId: id.nullable(),
      claim: PendingRequestClaimSchema,
      disposition: PendingRequestDispositionSchema.nullable(),
      exactIntent: z.record(z.string(), z.unknown()),
    })
  ),
});

const publicCredentials = [
  'local-user',
  'user-session',
  'user-bearer',
  'deployment-administrator',
  'coordinator',
] as const;
const scoped = { workspaceId: WorkspaceIdSchema, threadId: ThreadIdSchema, goalId: id };
const command = { ...scoped, requestId: RequestIdSchema };
const scope = { kind: 'body-workspace', field: 'workspaceId' } as const;
const target = { kind: 'addressed-thread', threadField: 'threadId', missing: 'not-found' } as const;
const write = {
  credentials: publicCredentials,
  scope,
  target,
  policyOperation: 'workspace.write',
  mutating: true,
  outputSchema: GoalViewSchema,
} as const;
/** Sole declarative contract for the ten Goal operations; all executable behavior stays with NanoCore. */
export const GOAL_OPERATION_DEFINITIONS = {
  'goal.create': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Create one continuous Goal and its Coordinator Thread; authorize no worker.',
    target: { kind: 'workspace' },
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        requestId: RequestIdSchema,
        intent: text,
        originThreadId: ThreadIdSchema.optional(),
      })
      .strict(),
  },
  'goal.intent.revise': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Revise current intent, preserving its history and approved commitment.',
    inputSchema: z.object({ ...command, expectedRevision: revision, intent: text }).strict(),
  },
  'goal.card.create': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description: 'Create a desired contribution without starting work.',
    inputSchema: z
      .object({ ...command, description: text, priority: z.number().int().default(0) })
      .strict(),
  },
  'goal.card.edit': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description: 'Edit a card at its current revision without rewriting admitted Task input.',
    inputSchema: z
      .object({
        ...command,
        cardId: id,
        expectedRevision: revision,
        description: text,
        priority: z.number().int(),
      })
      .strict(),
  },
  'goal.card.cancel': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description: 'Cancel a card and ask its linked Task owner to interrupt running work.',
    inputSchema: z
      .object({ ...command, cardId: id, expectedRevision: revision, reason: text })
      .strict(),
  },
  'goal.plan.propose': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description: 'Propose exact immutable Plan bytes and a typed domain in one Pending Request.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
        commitment: GoalCommitmentSchema,
        goalDomain: GoalDomainProposalSchema,
      })
      .strict(),
  },
  'goal.plan.approve': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description:
      'Resolve the exact Plan Pending Request; activate only when its owner consumes the grant.',
    inputSchema: z
      .object({ ...command, pendingRequestId: id, decision: z.enum(['granted', 'denied']) })
      .strict(),
  },
  'goal.cancel': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Cancel a Goal and invalidate all its open Plan and completion requests.',
    inputSchema: z.object({ ...command, expectedRevision: revision, reason: text }).strict(),
  },
  'goal.completion.accept': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description:
      'Capture a Coordinator completion candidate, or resolve its exact human acceptance request.',
    inputSchema: z
      .object({
        ...command,
        candidate: GoalCompletionCandidateSchema.optional(),
        pendingRequestId: id.optional(),
        decision: z.enum(['granted', 'denied']).optional(),
      })
      .strict(),
  },
  'goal.read': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    credentials: publicCredentials,
    scope,
    target,
    policyOperation: 'thread.read',
    mutating: false,
    description: 'Read current intent, immutable Plans, cards, ordinary Tasks and decisions.',
    inputSchema: z.object({ ...scoped, goalId: id.optional() }).strict(),
    outputSchema: GoalViewSchema,
  },
} as const satisfies Record<string, OperationDefinition>;
/** Types are inferred from the browser-safe owning shapes. */
export type GoalRecord = z.infer<typeof GoalRecordSchema>;
export type GoalCard = z.infer<typeof GoalCardSchema>;
export type GoalPlanVersion = z.infer<typeof GoalPlanVersionSchema>;
export type GoalCompletionCandidate = z.infer<typeof GoalCompletionCandidateSchema>;
export type GoalView = z.infer<typeof GoalViewSchema>;
