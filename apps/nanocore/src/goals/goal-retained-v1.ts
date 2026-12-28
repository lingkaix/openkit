import {
  AccessTokenIdSchema,
  PolicyDelegationV1Schema,
  RequestIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  GoalAcceptedCardRefSchema,
  GoalAttemptSchema,
  GoalCardArchivedSchema,
  GoalCardDispositionSchema,
  GoalClaimedScopeSchema,
  GoalModeSchema,
  GoalSettingsSchema,
  GoalUpstreamInputSchema,
  OpenKitAccessTokenScopeSchema,
  refineGoalCardInvariants,
} from '@openkit/protocol/retained';
import { z } from 'zod';

// SQL owns each row's marker. These fixed payload schemas run only after native marker admission
// and enforce the exact same closed-core invariants as the wire schemas (no contradictory rows).
const id = z.string().min(1).max(160);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(16_000);
const label = z.string().trim().min(1).max(120);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const isoDatetimeWithOffset = z.iso.datetime({ offset: true });
const goalTimestamp = TimestampSchema.refine(
  (value) => isoDatetimeWithOffset.safeParse(value).success,
  'Timestamp must be a valid ISO-8601 datetime with offset.'
);

/** Exact stored delegation statement inside Goal intent history (directly reuses PolicyDelegationV1Schema). */
export const StoredGoalDelegationV1Schema = PolicyDelegationV1Schema;

/** Closed system actor stored only when offline whole-deployment restore ends an open Goal. */
const StoredGoalRestoreSystemActorSchema = z
  .object({
    kind: z.literal('system'),
    id: z.literal('openkit-restore'),
    responsibleUserId: z.null(),
  })
  .strict();

const hasDefinedField = (value: Record<string, unknown>, field: string) =>
  field in value && value[field] !== undefined;

/** A human choice, ordered with the reviews on the same Goal. Null cardId covers every card. */
const allowance = z
  .object({
    changeRevision: revision,
    actorId: UserIdSchema,
    cardId: id.nullable(),
    maxReturnsBeforeStop: GoalSettingsSchema.shape.maxReturnsBeforeStop,
  })
  .passthrough()
  .refine(
    (value) => !hasDefinedField(value, 'actor'),
    'Human return allowance must not carry actor.'
  );

export function returnAllowance(
  goal: { returnAllowanceChanges: readonly z.output<typeof allowance>[] },
  cardId: string | null = null
) {
  const latest = goal.returnAllowanceChanges.findLast(
    (entry) => entry.cardId === null || entry.cardId === cardId
  );
  if (!latest) throw new Error('Goal has no initial return allowance.');
  return latest;
}

/** Frozen completion evidence retains annotations without granting them execution meaning. */
export const StoredGoalCompletionCandidateV1Schema = z
  .object({
    intentRevision: revision,
    intent: text,
    evidence: z
      .array(
        z
          .object({
            kind: z.enum([
              'item',
              'artifact',
              'capability-call',
              'evidence-bundle',
              'knowledge-source',
            ]),
            id,
            digest,
          })
          .passthrough()
      )
      .max(200),
    acceptedCards: z.array(GoalAcceptedCardRefSchema),
    unresolvedWork: z.array(text),
    summary: text,
  })
  .passthrough();

/** Goal history retains inert additions across native intent, delegation, settings, pause, wake and disposition updates. */
export const StoredGoalV1Schema = z
  .object({
    goalId: id,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    responsibleUserId: UserIdSchema,
    goalMode: GoalModeSchema,
    intent: text,
    intentRevision: revision,
    responsibleActorContext: z
      .object({
        userId: UserIdSchema,
        kind: z.enum(['local', 'session', 'token']),
        tokenId: AccessTokenIdSchema.optional(),
        tokenScope: OpenKitAccessTokenScopeSchema.optional(),
        tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
        adminTokenId: AccessTokenIdSchema.optional(),
      })
      .passthrough(),
    intentHistory: z.array(
      z
        .object({
          revision,
          intent: text,
          actorId: UserIdSchema,
          at: goalTimestamp,
          commandRequestId: RequestIdSchema,
          delegation: StoredGoalDelegationV1Schema.nullable(),
        })
        .passthrough()
        .refine(
          (value) => !hasDefinedField(value, 'actor'),
          'Human Goal intent history entry must not carry actor.'
        )
    ),
    delegationRevision: revision.nullable(),
    settings: GoalSettingsSchema.omit({ maxReturnsBeforeStop: true }),
    returnAllowanceChanges: z.array(allowance).min(1),
    paused: z
      .object({
        reason: text,
        actorId: UserIdSchema,
        at: goalTimestamp,
      })
      .strict()
      .nullable(),
    completionEvidence: z.array(text).max(100),
    lastCadenceTickAt: goalTimestamp.nullable(),
    stopping: z
      .union([
        z
          .object({
            reason: text,
            actorId: UserIdSchema,
            at: goalTimestamp,
            target_terminal: z.enum(['Completed', 'Failed', 'Cancelled']).optional(),
            completion: z
              .object({ candidate: StoredGoalCompletionCandidateV1Schema, pendingRequestId: id })
              .strict()
              .optional(),
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actor'),
            'Human Goal stopping must not carry a system actor.'
          ),
        z
          .object({
            reason: z.literal('restored_from_snapshot'),
            actor: StoredGoalRestoreSystemActorSchema,
            at: goalTimestamp,
            target_terminal: z.literal('Failed'),
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actorId') && !hasDefinedField(value, 'completion'),
            'System restore Goal stopping must not carry actorId or completion.'
          ),
      ])
      .nullable()
      .optional(),
    disposition: z
      .union([
        z
          .object({
            kind: z.literal('cancelled'),
            reason: text,
            actorId: UserIdSchema,
            at: goalTimestamp,
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actor') && !hasDefinedField(value, 'unresolvedIds'),
            'Cancelled Goal disposition must carry only human actorId.'
          ),
        z
          .object({
            kind: z.literal('failed'),
            reason: text,
            actorId: UserIdSchema,
            at: goalTimestamp,
            unresolvedIds: z.array(id).optional(),
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actor'),
            'Human failed Goal disposition must not carry a system actor.'
          ),
        z
          .object({
            kind: z.literal('failed'),
            reason: z.literal('restored_from_snapshot'),
            actor: StoredGoalRestoreSystemActorSchema,
            at: goalTimestamp,
            unresolvedIds: z.array(id).optional(),
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actorId'),
            'System restore failed Goal disposition must not carry actorId.'
          ),
        z
          .object({
            kind: z.literal('accepted'),
            candidate: StoredGoalCompletionCandidateV1Schema,
            pendingRequestId: id,
            actorId: UserIdSchema,
            at: goalTimestamp,
          })
          .passthrough()
          .refine(
            (value) => !hasDefinedField(value, 'actor') && !hasDefinedField(value, 'unresolvedIds'),
            'Accepted Goal disposition must carry only human actorId.'
          ),
      ])
      .nullable(),
    changeRevision: revision,
    consideredRevision: revision,
    createdAt: goalTimestamp,
    updatedAt: goalTimestamp,
  })
  .passthrough()
  .refine(
    ({ returnAllowanceChanges: changes, changeRevision }) =>
      changes.every(
        (entry, i) =>
          entry.changeRevision <= changeRevision &&
          (i === 0
            ? entry.cardId === null && entry.changeRevision === 1
            : entry.changeRevision > changes[i - 1]!.changeRevision)
      ),
    'Goal return allowance changes must be in committed revision order.'
  );

/** Board card enforces the same closed-core invariants as GoalCardSchema on every read, write, and copy. */
export const StoredGoalCardV1Schema = z
  .object({
    cardId: id,
    goalId: id,
    description: text,
    boardOrder: z.number().int(),
    revision,
    requirementRevision: revision,
    acceptanceCriteria: z.array(text).max(50),
    line: label.nullable(),
    wave: label.nullable(),
    labels: z.array(label).max(20),
    archived: GoalCardArchivedSchema.nullable(),
    disposition: GoalCardDispositionSchema,
    dispositionReason: text.nullable(),
    parentCardId: id.nullable(),
    dependsOn: z.array(id).max(50),
    replacedBy: z.array(id).max(50),
    claimedScopes: z.array(GoalClaimedScopeSchema).max(50),
    startAt: goalTimestamp.nullable(),
    dueAt: goalTimestamp.nullable(),
    dueAtRequired: z.boolean(),
    upstreamInputs: z.array(GoalUpstreamInputSchema).max(50),
    // Closed intervals end at the last revision before replacement. The open interval is upstreamInputs.
    inputRevisions: z
      .array(
        z
          .object({
            throughRevision: revision,
            upstreamInputs: z.array(GoalUpstreamInputSchema).max(50),
          })
          .passthrough()
      )
      .default([]),
    designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50),
    stopping: z
      .object({ reason: text, at: goalTimestamp, actorId: UserIdSchema })
      .passthrough()
      .refine(
        (value) => !hasDefinedField(value, 'actor'),
        'Human card stopping must not carry a system actor.'
      )
      .nullable()
      .optional(),
    createdAt: goalTimestamp,
    updatedAt: goalTimestamp,
  })
  .passthrough()
  .superRefine(refineGoalCardInvariants)
  .refine(
    ({ revision, inputRevisions }) =>
      inputRevisions.every(
        ({ throughRevision }, i) =>
          throughRevision < revision &&
          throughRevision > (inputRevisions[i - 1]?.throughRevision ?? -1)
      ),
    'Goal input revisions must be strictly ordered before the current revision.'
  );

/** A Task association is an admission citation with durable per-card order, never a second Task lifecycle. */
export const StoredGoalCardTaskV1Schema = z
  .object({
    goalId: id,
    cardId: id,
    threadId: ThreadIdSchema,
    attempts: z.array(GoalAttemptSchema.passthrough()).min(1),
  })
  .passthrough()
  .refine(({ attempts }) => {
    const turns = new Set<string>();
    return attempts.every((attempt, index) => {
      const prior = attempts[index - 1];
      if (
        turns.has(attempt.turnId) ||
        attempt.continuesTurnId !== (prior?.turnId ?? null) ||
        (prior && attempt.taskSequence <= prior.taskSequence)
      )
        return false;
      turns.add(attempt.turnId);
      return (
        new Set(attempt.dependencies.map((dep) => dep.cardId)).size === attempt.dependencies.length
      );
    });
  }, 'Goal Task attempts must form one ordered continuation chain.');
