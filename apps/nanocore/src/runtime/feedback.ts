import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  type SubmitTurnFeedbackRequest,
  type TurnFeedbackResponse,
  TurnFeedbackResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  AutomationIdSchema,
  readRetainedV1,
  TurnIdSchema,
  UserIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { z } from 'zod';
import { writeFileAtomicAsync } from '../storage/canonical-write-capacity.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { getTurnMetadata, type WorkspaceHistoryScope } from './work-history.js';

// Frozen feedback meaning stays separate from the current response projection.
const StoredFeedbackActorV1Schema = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }).strict(),
  z
    .object({
      kind: z.enum(['agent', 'integration', 'system']),
      id: z.string().min(1),
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('automation'),
      id: AutomationIdSchema,
      responsibleUserId: UserIdSchema.nullable(),
    })
    .strict(),
]);
const StoredFeedbackRatingV1Schema = z.enum(['good', 'bad']).nullable();
/** Owned disk annotations survive rewrites; public responses use the known-field projection. */
const StoredTurnFeedbackV1Schema = z
  .object({
    turnId: TurnIdSchema,
    agentId: z.string().min(1).nullable(),
    rating: StoredFeedbackRatingV1Schema,
    note: z.string().nullable(),
    createdAt: z.string().min(1),
    history: z.array(
      z
        .object({
          actor: StoredFeedbackActorV1Schema,
          submittedAt: z.string().min(1),
          rating: StoredFeedbackRatingV1Schema,
          note: z.string().nullable(),
        })
        .passthrough()
    ),
  })
  .passthrough();

/** The last submission for each feedback file, so that two submissions never replace each other. */
const submissions = new Map<string, Promise<unknown>>();

/**
 * Adds one submission to the feedback of a Turn that the caller may see, and makes it the current one.
 *
 * Every earlier submission stays in the history with its author.
 */
export async function submitTurnFeedback(
  scope: WorkspaceHistoryScope,
  turnId: string,
  { rating, note }: SubmitTurnFeedbackRequest,
  actor: ActorRef
): Promise<TurnFeedbackResponse> {
  const turn = await getTurnMetadata(scope, turnId);
  const path = resolveDataRootPath(
    scope.dataRoot,
    'workspaces',
    scope.owner.workspaceId,
    'threads',
    turn.threadId,
    'turns',
    turn.id,
    'feedback.json'
  );
  const submit = async (): Promise<TurnFeedbackResponse> => {
    const submittedAt = new Date().toISOString();
    const current = (await readFeedback(path, turn.id)) ?? {
      createdAt: submittedAt,
      turnId: turn.id,
      agentId: turn.agentId ?? null,
      history: [],
    };
    const updated = {
      ...current,
      note,
      rating,
      history: [...current.history, { actor, submittedAt, rating, note }],
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomicAsync(path, `${JSON.stringify(writeRetainedV1(updated), null, 2)}\n`);
    return TurnFeedbackResponseSchema.parse(updated);
  };
  const submission = (submissions.get(path) ?? Promise.resolve()).then(submit, submit);
  submissions.set(path, submission);
  try {
    return await submission;
  } finally {
    if (submissions.get(path) === submission) submissions.delete(path);
  }
}

async function readFeedback(path: string, turnId: string) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const feedback = readRetainedV1(JSON.parse(text), (value) =>
    StoredTurnFeedbackV1Schema.parse(value)
  );
  if (feedback.turnId !== turnId)
    throw new Error('Feedback Turn identity does not match its owner.');
  return feedback;
}
