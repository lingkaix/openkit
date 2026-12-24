import { ProductOperationSchema } from '@openkit/config-schema/product-policy';
import {
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  GoalCommitmentSchema,
  GoalCompletionCandidateSchema,
  GoalEvidenceSchema,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { CascadeAffectedSummarySchema, CascadeConfirmationDigestSchema } from './cascade.js';
import type { OperationDefinition } from './operation-contract.js';

/** Shared Goal identities and compare-and-set revisions. */
const id = z.string().min(1).max(160);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(16_000);

/** The result that a Coordinator hands in. Core captures each digest that it leaves out. */
const GoalCompletionProposalSchema = GoalCompletionCandidateSchema.extend({
  evidence: z.array(GoalEvidenceSchema.partial({ digest: true })).max(200),
});

/** Authored domain bounds; native Goal capture supplies attribution, delegate and exact source. */
export const GoalDomainProposalSchema = z
  .object({
    id: PolicyDelegationV1Schema.shape.id,
    scope: PolicyDelegationV1Schema.shape.scope.extend({
      actions: z.array(ProductOperationSchema).min(1),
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
    outputSchema: GoalViewSchema.extend({
      affected: CascadeAffectedSummarySchema.optional(),
    }),
    description: 'Cancel a card and ask its linked Task owner to interrupt running work.',
    inputSchema: z
      .object({
        ...command,
        cardId: id,
        expectedRevision: revision,
        reason: text,
        confirmCascadeDigest: CascadeConfirmationDigestSchema.optional(),
      })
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
    outputSchema: GoalViewSchema.extend({
      affected: CascadeAffectedSummarySchema.optional(),
    }),
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Cancel a Goal and invalidate all its open Plan and completion requests.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
        reason: text,
        confirmCascadeDigest: CascadeConfirmationDigestSchema.optional(),
      })
      .strict(),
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
        candidate: GoalCompletionProposalSchema.optional(),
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
