import { ProductOperationSchema } from '@openkit/config-schema/product-policy';
import {
  GoalEntryCommandSchema,
  PolicyDelegationV1Schema,
  PolicyResourceV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  GoalBoardChangeOpSchema,
  GoalClaimedScopeSchema,
  GoalCompletionCandidateSchema,
  GoalEvidenceSchema,
  GoalModeSchema,
  GoalSettingsSchema,
  GoalUpstreamInputSchema,
  GoalViewSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { CascadeAffectedSummarySchema, CascadeConfirmationDigestSchema } from './cascade.js';
import type { OperationDefinition } from './operation-contract.js';

/** Shared Goal identities and compare-and-set revisions. */
const id = z.string().min(1).max(160);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(16_000);
const label = z.string().trim().min(1).max(120);
const isoDatetimeWithOffset = z.iso.datetime({ offset: true });
const goalTimestamp = TimestampSchema.refine(
  (value) => isoDatetimeWithOffset.safeParse(value).success,
  'Timestamp must be a valid ISO-8601 datetime with offset.'
);

/** The result that a Coordinator hands in. Core captures each digest that it leaves out. */
const GoalCompletionProposalSchema = GoalCompletionCandidateSchema.omit({
  acceptedCards: true,
}).extend({
  evidence: z.array(GoalEvidenceSchema.partial({ digest: true })).max(200),
});

/** Authored Goal delegation bounds; native Goal capture supplies attribution, delegate and exact source. */
export const GoalDelegationProposalSchema = z
  .object({
    id: PolicyDelegationV1Schema.shape.id.optional(),
    /** Required explicit scope: null = whole Goal, card ID = that card and its current descendants. */
    rootCardId: id.nullable(),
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
    notAfter: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

const optionalCardFields = {
  acceptanceCriteria: z.array(text).max(50).optional(),
  line: label.nullable().optional(),
  wave: label.nullable().optional(),
  labels: z.array(label).max(20).optional(),
  disposition: z.enum(['proposed', 'backlog', 'selected', 'parked']).optional(),
  dispositionReason: text.nullable().optional(),
  parentCardId: id.nullable().optional(),
  dependsOn: z.array(id).max(50).optional(),
  claimedScopes: z.array(GoalClaimedScopeSchema).max(50).optional(),
  startAt: goalTimestamp.nullable().optional(),
  dueAt: goalTimestamp.nullable().optional(),
  dueAtRequired: z.boolean().optional(),
  upstreamInputs: z.array(GoalUpstreamInputSchema).max(50).optional(),
  designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
};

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

const GoalGraphViewSchema = z.object({
  blockers: z.array(id),
  ancestors: z.array(id),
  descendants: z.array(id),
  replacedChain: z.array(id),
});

/** Sole declarative contract for the Goal operations; all executable behavior stays with NanoCore. */
export const GOAL_OPERATION_DEFINITIONS = {
  'goal.create': {
    stability: 'settled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description:
      'Create an active Goal and its Coordinator Thread with optional human delegation and editable settings.',
    target: { kind: 'workspace' },
    inputSchema: z
      .object({
        workspaceId: WorkspaceIdSchema,
        requestId: RequestIdSchema,
        intent: text,
        goalMode: GoalModeSchema.optional(),
        settings: GoalSettingsSchema.optional(),
        delegation: GoalDelegationProposalSchema.optional(),
        completionEvidence: z.array(text).max(100).optional(),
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
    description:
      'Revise current intent and optionally replace or withdraw human delegation, preserving history.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
        intent: text,
        delegation: GoalDelegationProposalSchema.nullable().optional(),
        completionEvidence: z.array(text).max(100).optional(),
      })
      .strict(),
  },
  'goal.settings.update': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Update editable governance settings on an active Goal.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
        settings: GoalSettingsSchema,
        continueCardId: id.optional(),
      })
      .strict(),
  },
  'goal.pause': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Pause an active Goal and stop dispatching new work until resumed.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
        reason: text,
      })
      .strict(),
  },
  'goal.resume': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Resume a paused Goal so ready cards can continue.',
    inputSchema: z
      .object({
        ...command,
        expectedRevision: revision,
      })
      .strict(),
  },
  'goal.card.create': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description:
      'Create a board card with optional line, wave, labels, order, dependencies and claimed scopes.',
    inputSchema: z
      .object({
        ...command,
        description: text,
        boardOrder: z.number().int().optional(),
        ...optionalCardFields,
      })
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
        boardOrder: z.number().int().optional(),
        ...optionalCardFields,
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
  'goal.change.propose': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description:
      'Propose or directly apply an atomic batch of living-board card changes, or resolve a pending board change request.',
    inputSchema: z
      .object({
        ...command,
        summary: text.optional(),
        operations: z.array(GoalBoardChangeOpSchema).min(1).max(100).optional(),
        applyDirectly: z.boolean().optional(),
        pendingRequestId: id.optional(),
        decision: z.enum(['granted', 'denied']).optional(),
      })
      .strict(),
  },
  'goal.entry.add': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    description:
      'Record a typed card or Goal entry (note, decision, review, measurement, or summary) with stable role mentions.',
    inputSchema: z
      .object({
        ...command,
        entry: GoalEntryCommandSchema,
        targetThreadId: ThreadIdSchema.optional(),
        targetTurnId: TurnIdSchema.optional(),
      })
      .strict(),
  },
  'goal.conversation.link': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    ...write,
    credentials: publicCredentials.filter((credential) => credential !== 'coordinator'),
    description: 'Create or verify a parallel human conversation Thread linked to a Goal.',
    inputSchema: z
      .object({
        ...command,
        conversationThreadId: ThreadIdSchema.optional(),
        title: text.optional(),
      })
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
    description: 'Cancel a Goal and invalidate all its open board change and completion requests.',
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
    description:
      'Read the current Goal and optionally the readable inputs of one exact card revision.',
    inputSchema: z
      .object({
        ...scoped,
        goalId: id.optional(),
        inputAt: z.strictObject({ cardId: id, revision }).optional(),
      })
      .strict(),
    outputSchema: GoalViewSchema,
  },
  'goal.graph': {
    stability: 'release-coupled',
    binding: 'json',
    returnsOneTimeSecret: false,
    successStatus: 200,
    credentials: publicCredentials,
    scope,
    target,
    policyOperation: 'thread.read',
    mutating: false,
    description:
      'Query blockers, parent ancestors, descendants, and replacement chain for one card on a Goal.',
    inputSchema: z.object({ ...scoped, cardId: id }).strict(),
    outputSchema: GoalGraphViewSchema,
  },
} as const satisfies Record<string, OperationDefinition>;
