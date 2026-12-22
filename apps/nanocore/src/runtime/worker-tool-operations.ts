import {
  ArtifactIdSchema,
  ArtifactMediaTypeSchema,
  LaunchIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  UserInputQuestionSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';
import { createArtifactReview } from '../artifact-review-storage-operations.js';
import {
  artifactReference,
  artifactRequestShape,
  createArtifact,
  parseArtifactInput,
} from '../artifact-storage-operations.js';
import { artifactReferenceItemId } from '../lib/artifact-reference-id.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { createGateInTx, gateCreationEffects } from './gate.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { putItems } from './history-items.js';
import { readItemEntry, readThreadRow, readTurnRow, type TurnRow } from './history-records.js';

/*
 * What a running Worker adds to its Thread with a Tool of OpenKit.
 *
 * Each write runs on the current authority of the person that the Worker acts for, and only while the
 * Turn of that Worker runs. A Worker repeats a call whose answer it did not get, so the record itself
 * tells whether a call is a repeat.
 */

const workerTurnShape = {
  ...artifactRequestShape,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  agentId: z.string().min(1),
  requestId: z.string().min(1).max(128),
};
const SubmitInput = z.strictObject({
  ...workerTurnShape,
  contentRoot: z.string().min(1),
  artifactId: ArtifactIdSchema,
  kind: z.enum(['report', 'diff', 'file', 'summary']),
  title: z.string().min(1),
  mediaType: ArtifactMediaTypeSchema,
  /** The complete request of the Worker. It tells a repeat from another request. */
  meaning: z.string(),
  byteLength: z.number().int().nonnegative(),
  contentDigest: z.string(),
  payloadPath: z.string().min(1),
});
const SubmittedInput = z.strictObject({
  ...workerTurnShape,
  artifactId: ArtifactIdSchema,
  meaning: z.string(),
});
const AskInput = z.strictObject({
  ...workerTurnShape,
  /** Names the question everywhere, so it has to be unique. */
  requestId: RequestIdSchema,
  requestItemId: z.string().min(1),
  launchId: LaunchIdSchema,
  responsibleUserId: UserIdSchema,
  prompt: z.string().min(1),
  questions: z.array(UserInputQuestionSchema).min(1),
});
const ApprovalInput = z.strictObject({
  ...workerTurnShape,
  requestItemId: z.string().min(1),
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  responsibleUserId: UserIdSchema,
  serverId: z.string().min(1),
  catalogRevision: z.string().min(1),
  toolName: z.string().min(1),
  canonicalArgumentsJson: z.string().min(2),
  argumentsDigest: z.string().min(1),
});
type Approval = z.output<typeof ApprovalInput>;
type Submit = z.output<typeof SubmitInput>;
type Submitted = z.output<typeof SubmittedInput>;
type Ask = z.output<typeof AskInput>;
export type SubmitWorkerArtifactInput = z.input<typeof SubmitInput>;
export type AskWorkerQuestionInput = z.input<typeof AskInput>;

type InTurn = Pick<Submit, 'workspaceId' | 'threadId' | 'turnId' | 'agentId'>;

function refuse(code: ApprovedStorageRefusalCode, check: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' });
}

const ownerOf = ({ workspaceId }: InTurn) => ({ kind: 'workspace' as const, workspaceId });

/** The Turn of the Worker that calls. A Worker adds nothing to a Turn that does not run. */
function requireRunningTurn(tx: StorageReadTx, input: InTurn): TurnRow {
  const row = readTurnRow(tx, ownerOf(input), input.turnId);
  if (row?.turn.threadId !== input.threadId || row.turn.agentId !== input.agentId)
    refuse('not_found', 'worker-turn');
  if (row.state !== 'Running') refuse('turn_not_active', 'worker-turn-running');
  return row;
}

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ workspaceId }: InTurn) => `workspace:${workspaceId}`,
  /** The person has to be a current member who can still read the Thread. */
  authorize: (ctx: StorageReadContext, input: InTurn & { readonly caller: StorageCaller }) => {
    const thread = readThreadRow(ctx.tx, ownerOf(input), input.threadId);
    return thread && mayReadThreadRecord(thread.thread, input.caller)
      ? authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller)
      : { allowed: false as const, refusal: 'not_found' as const };
  },
};

/** Tells whether this request made the Artifact before. Another use of its id is a conflict. */
function isSubmitted(tx: StorageReadTx, { artifactId, meaning }: Submitted | Submit): boolean {
  const row = tx.get<{ readonly inputHash: string }>(
    `SELECT input_hash AS inputHash FROM artifact_version_heads
     WHERE artifact_id = ? AND accepted_version_id = 1`,
    artifactId
  );
  if (row && row.inputHash !== meaning) refuse('idempotency_key_conflict', 'artifact-request');
  return row !== undefined;
}

/** Tells whether this Turn asked this before. Any other request with the id is a conflict. */
function isAsked(tx: StorageReadTx, input: Ask): boolean {
  const gate = tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`,
    input.requestId
  );
  if (!gate) return false;
  // The Item of a question is short, so it is always in the database.
  const entry = readItemEntry(tx, ownerOf(input), gate.request_item_id)?.entry;
  const item = entry && 'value' in entry ? entry.value : undefined;
  const asked = (prompt: unknown, questions: unknown, turnId: string) =>
    sha256CanonicalJson({ prompt, questions, turnId });
  if (
    item?.type !== 'user-input-request' ||
    asked(item.prompt, item.questions, gate.raising_turn_id) !==
      asked(input.prompt, input.questions, input.turnId)
  )
    refuse('idempotency_key_conflict', 'question-request');
  return true;
}

/**
 * The request that already holds this exact call: the one that the same call raised before, or one
 * that still waits for a person. An approved or refused call does not decide about a later one.
 */
function heldApproval(tx: StorageReadTx, input: Approval): string | null {
  const isSameCall = (gate: StoredGateRow) =>
    gate.server_id === input.serverId &&
    gate.catalog_revision === input.catalogRevision &&
    gate.tool_name === input.toolName &&
    gate.arguments_digest === input.argumentsDigest &&
    gate.agent_id === input.agentId &&
    gate.responsible_user_id === input.responsibleUserId;
  const gates = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE request_id = ? OR (thread_id = ? AND state = 'pending' AND server_id IS NOT NULL)
     ORDER BY request_id`,
    input.requestId,
    input.threadId
  );
  const raised = gates.find(({ request_id }) => request_id === input.requestId);
  if (raised && !isSameCall(raised)) refuse('idempotency_key_conflict', 'approval-request');
  return (raised ?? gates.find(isSameCall))?.request_id ?? null;
}

export const workerToolOperations = defineOwnerStorageOperations('History', {
  /** Answers a repeat before the file is read again, because it can have changed since. */
  submitted: {
    ...shared,
    kind: 'read',
    op: 'history.worker-tool.artifact-submitted',
    validateInput: (payload: unknown) => parseArtifactInput(SubmittedInput, payload),
    validateOutput: (value: unknown) => value as boolean,
    handler: (ctx: StorageReadContext, input: Submitted): boolean => {
      requireRunningTurn(ctx.tx, input);
      return isSubmitted(ctx.tx, input);
    },
  },
  /** Stores a finished file as an Artifact, shows it in the Turn, and opens its Review. */
  submit: {
    ...shared,
    kind: 'write',
    op: 'history.worker-tool.artifact-submit',
    lifecycleObjects: ['Item'],
    effects: (ctx: StorageReadContext, input: Submit): LifecycleEffect[] =>
      isSubmitted(ctx.tx, input)
        ? []
        : [
            {
              object: 'Item',
              subjectKey: { id: artifactReferenceItemId(input.artifactId, input.turnId) },
              endsIn: ['Complete'],
            },
          ],
    validateInput: (payload: unknown) => parseArtifactInput(SubmitInput, payload),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Submit): null => {
      const { turn } = requireRunningTurn(ctx.tx, input);
      if (isSubmitted(ctx.tx, input)) return null;
      const { artifactId, threadId, turnId, requestId, mediaType, byteLength } = input;
      const owner = ownerOf(input);
      const artifact = createArtifact(
        ctx.tx,
        input,
        {
          artifactId,
          kind: input.kind,
          title: input.title,
          content: { format: 'file', mediaType, byteLength },
          contentDigest: input.contentDigest,
          origin: { kind: 'turn-output', threadId, turnId, requestId },
          producer: turn.triggerActor,
          payloadPath: input.payloadPath,
          inputHash: input.meaning,
        },
        ctx.now
      );
      const { contentRoot } = input;
      putItems({ tx: ctx.tx, owner, contentRoot, requestId, now: ctx.now }, turnId, [
        {
          ...artifactReference(artifact, { owner, threadId, turnId, at: ctx.now }),
          ingress: 'tool',
        },
      ]);
      createArtifactReview(ctx.tx, input, {
        record: { artifact, version: { actor: turn.triggerActor, threadId, turnId } },
        agentId: input.agentId,
        proposal: null,
      });
      return null;
    },
  },
  /** Finds the request that holds one call which a person has to approve. */
  heldApproval: {
    ...shared,
    kind: 'read',
    op: 'history.worker-tool.held-approval',
    validateInput: (payload: unknown) => parseArtifactInput(ApprovalInput, payload),
    validateOutput: (value: unknown) => value as string | null,
    handler: (ctx: StorageReadContext, input: Approval) => heldApproval(ctx.tx, input),
  },
  /** Asks a person to approve one exact call of a Tool. Nothing of the call happens before. */
  requestApproval: {
    ...shared,
    kind: 'write',
    op: 'history.worker-tool.request-approval',
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: Approval): LifecycleEffect[] =>
      heldApproval(ctx.tx, input) ? [] : gateCreationEffects({ ...input, blocking: false }),
    validateInput: (payload: unknown) => parseArtifactInput(ApprovalInput, payload),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Approval): null => {
      const { revision } = requireRunningTurn(ctx.tx, input);
      if (heldApproval(ctx.tx, input)) return null;
      const { workspaceId, threadId, toolName } = input;
      createGateInTx(ctx, {
        requestId: input.requestId,
        workspaceId,
        threadId,
        raisingTurnId: input.turnId,
        requestItemId: input.requestItemId,
        kind: 'approval',
        requesterKind: 'worker',
        responsibleUserId: input.responsibleUserId,
        expectedGeneration: ctx.generation ?? refuse('recovery_required', 'workspace-generation'),
        expectedTurnRevision: revision,
        blocking: false,
        agentId: input.agentId,
        launchId: input.launchId,
        approval: {
          kind: 'permission',
          title: `Allow one use of ${toolName}`,
          description: `The Agent asks to use the Tool ${toolName} once, with exactly the arguments of this request.`,
        },
        call: {
          serverId: input.serverId,
          catalogRevision: input.catalogRevision,
          toolName,
          canonicalArgumentsJson: input.canonicalArgumentsJson,
          argumentsDigest: input.argumentsDigest,
          // The id of the frozen package. The approved call runs with this package.
          packageDigest: input.packageSnapshotId,
        },
      });
      return null;
    },
  },
  /** Records a question for the person. The Worker goes on; the answer comes with a later Turn. */
  ask: {
    ...shared,
    kind: 'write',
    op: 'history.worker-tool.ask',
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: Ask): LifecycleEffect[] =>
      isAsked(ctx.tx, input) ? [] : gateCreationEffects({ ...input, blocking: false }),
    validateInput: (payload: unknown) => parseArtifactInput(AskInput, payload),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Ask): null => {
      const { revision } = requireRunningTurn(ctx.tx, input);
      if (isAsked(ctx.tx, input)) return null;
      const { workspaceId, threadId, turnId, requestId } = input;
      createGateInTx(ctx, {
        requestId,
        workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: input.requestItemId,
        kind: 'user-input',
        requesterKind: 'worker',
        responsibleUserId: input.responsibleUserId,
        expectedGeneration: ctx.generation ?? refuse('recovery_required', 'workspace-generation'),
        expectedTurnRevision: revision,
        blocking: false,
        agentId: input.agentId,
        launchId: input.launchId,
        prompt: input.prompt,
        questions: input.questions,
      });
      return null;
    },
  },
});
