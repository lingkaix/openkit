import {
  ArtifactIdSchema,
  ArtifactMediaTypeSchema,
  CapabilityCallIdSchema,
  LaunchIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  UserInputQuestionSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { ArtifactMaterialProposalSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  linkCapabilityCallInTx,
  readMcpToolDefinitionAdmissionInTx,
} from '../capability/gateway-storage.js';
import { artifactReferenceItemId } from '../history/artifact-reference-id.js';
import { createArtifactReview } from '../history/artifact-review-storage-operations.js';
import {
  artifactReference,
  artifactRequestShape,
  createArtifact,
  parseArtifactInput,
} from '../history/artifact-storage-operations.js';
import { createGateInTx, gateCreationEffects, isResponsibleUserCurrent } from '../history/gate.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import { putItems } from '../history/history-items.js';
import {
  readItemEntry,
  readThreadRow,
  readTurnRow,
  type TurnRow,
} from '../history/history-records.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  DECIDABLE_TURN_STATES,
  type StoredGateRow,
} from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import {
  authorizeWorkspaceCaller,
  mayReadThreadRecord,
  type StorageCaller,
} from '../storage/storage-caller.js';
import {
  DEFINITION_REVIEW,
  type DefinitionReview,
  definitionReviewOf,
  readServerToolDefinitions,
  type ServerToolDefinitions,
} from './tool-definition-review.js';

/*
 * What a running Worker adds to its Thread with a Tool of OpenKit.
 *
 * Each write runs on the current authority of the person that the Worker acts for, and only while the
 * Turn of that Worker runs. A Worker repeats a call whose answer it did not get, so the record itself
 * tells whether a call is a repeat.
 *
 * A call that asks for something which already waits for the person joins that request. The record of
 * the call keeps the Item of its request, so a repeat finds the same request after the decision too.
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
  launchId: LaunchIdSchema,
  capabilityCallId: CapabilityCallIdSchema,
  artifactId: ArtifactIdSchema,
  kind: z.enum(['report', 'diff', 'file', 'summary']),
  title: z.string().min(1),
  mediaType: ArtifactMediaTypeSchema,
  /** The complete request of the Worker. It tells a repeat from another request. */
  meaning: z.string(),
  byteLength: z.number().int().nonnegative(),
  contentDigest: z.string(),
  payloadPath: z.string().min(1),
  /** The revision of a Material that this file shall follow. Its Turn received exactly that one. */
  materialProposal: ArtifactMaterialProposalSchema.nullable(),
});
const SubmittedInput = z.strictObject({
  ...workerTurnShape,
  artifactId: ArtifactIdSchema,
  meaning: z.string(),
});
const HeldInput = z.strictObject({ ...workerTurnShape, callId: z.string().min(1) }).omit({
  requestId: true,
});
const AskInput = z.strictObject({
  ...workerTurnShape,
  callId: z.string().min(1),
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
  callId: z.string().min(1),
  requestItemId: z.string().min(1),
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  responsibleUserId: UserIdSchema,
  serverId: z.string().min(1),
  catalogRevision: z.string().min(1),
  /** The stored definitions of an outside server that this call was checked with. */
  schemaSnapshotId: z.string().min(1).nullable(),
  toolName: z.string().min(1),
  canonicalArgumentsJson: z.string().min(2),
  argumentsDigest: z.string().min(1),
  /** What the person reads. Without it, the request names the Tool. */
  words: z.strictObject({ title: z.string().min(1), description: z.string().min(1) }).nullable(),
});
const ReviewInput = z.strictObject({
  ...workerTurnShape,
  requestItemId: z.string().min(1),
  responsibleUserId: UserIdSchema,
  serverId: z.string().min(1),
  catalogDigest: z.string().min(1),
});
const DefinitionsInput = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  caller: artifactRequestShape.caller,
  serverId: z.string().min(1),
});
type Approval = z.output<typeof ApprovalInput>;
type Review = z.output<typeof ReviewInput>;
type Submit = z.output<typeof SubmitInput>;
type Submitted = z.output<typeof SubmittedInput>;
type Ask = z.output<typeof AskInput>;
type Held = z.output<typeof HeldInput>;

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

/** A request that holds a call: the one that it raised, or an equal one that it joined. */
type HoldingRequest = Pick<StoredGateRow, 'request_id' | 'request_item_id' | 'kind'>;

/** The request that this call already has, whatever a person decided about it since. */
function requestOfCall(tx: StorageReadTx, input: Pick<Held, 'callId' | 'threadId'>) {
  return (
    tx.get<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ?
         AND request_item_id = (SELECT item_id FROM capability_calls WHERE call_id = ?)`,
      input.threadId,
      input.callId
    ) ?? null
  );
}

/** What a stored question asks. Its Item is short, so it is always in the database. */
function isSameQuestion(tx: StorageReadTx, input: Ask, itemId: string): boolean {
  const entry = readItemEntry(tx, ownerOf(input), itemId)?.entry;
  const item = entry && 'value' in entry ? entry.value : undefined;
  const asked = ({ prompt, questions }: Pick<Ask, 'prompt' | 'questions'>) =>
    sha256CanonicalJson({ prompt, questions });
  return item?.type === 'user-input-request' && asked(item) === asked(input);
}

/**
 * The request that holds this question: the one that its request id named before, or an equal one of
 * the Agent that still waits. The same id for another question or in another Turn is a conflict.
 */
function heldQuestion(
  tx: StorageReadTx,
  input: Ask
): (HoldingRequest & { readonly named: boolean }) | null {
  const named = tx.get<HoldingRequest & { readonly turn_id: string }>(
    `SELECT request_id, request_item_id, kind, raising_turn_id AS turn_id
     FROM pending_requests WHERE request_id = ?
     UNION ALL
     SELECT p.request_id, p.request_item_id, p.kind, c.turn_id
     FROM capability_calls c JOIN pending_requests p ON p.request_item_id = c.item_id
     WHERE c.workspace_id = ? AND c.request_id = ? AND c.family = 'mcp'
     LIMIT 1`,
    input.requestId,
    input.workspaceId,
    input.requestId
  );
  if (named) {
    if (named.turn_id !== input.turnId || !isSameQuestion(tx, input, named.request_item_id))
      refuse('idempotency_key_conflict', 'question-request');
    return { ...named, named: true };
  }
  const waiting = tx.all<HoldingRequest>(
    `SELECT request_id, request_item_id, kind FROM pending_requests
     WHERE thread_id = ? AND agent_id = ? AND state = 'pending' AND kind = 'user-input'
     ORDER BY request_id`,
    input.threadId,
    input.agentId
  );
  const equal = waiting.find((gate) => isSameQuestion(tx, input, gate.request_item_id));
  return equal ? { ...equal, named: false } : null;
}

/**
 * The request that holds this exact call: the one that the same call has, or an equal one that still
 * waits for a person. An approved or refused call does not decide about a later one.
 */
function heldApproval(tx: StorageReadTx, input: Approval): HoldingRequest | null {
  const own = requestOfCall(tx, input);
  if (own) return own;
  const waiting = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE thread_id = ? AND state = 'pending' AND server_id IS NOT NULL
     ORDER BY request_id`,
    input.threadId
  );
  return (
    waiting.find(
      (gate) =>
        gate.server_id === input.serverId &&
        gate.catalog_revision === input.catalogRevision &&
        gate.schema_snapshot_id === input.schemaSnapshotId &&
        gate.tool_name === input.toolName &&
        gate.arguments_digest === input.argumentsDigest &&
        gate.agent_id === input.agentId &&
        gate.responsible_user_id === input.responsibleUserId
    ) ?? null
  );
}

/** The review that the current definitions of a server need, unless one that can be decided waits. */
function neededReview(tx: StorageReadTx, input: Review): DefinitionReview | null {
  const { workspaceId, serverId, catalogDigest } = input;
  const current = readMcpToolDefinitionAdmissionInTx(tx, workspaceId, serverId);
  if (!current || current.approvedSchemaDigest === current.contentDigest) return null;
  const waits = tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE workspace_id = ? AND state = 'pending' AND server_id IS NULL
         AND json_extract(governed_intent_json, '$.operation') = ?`,
      workspaceId,
      DEFINITION_REVIEW
    )
    .some((gate) => {
      const review = definitionReviewOf(gate);
      const raisedBy = readTurnRow(tx, ownerOf(input), gate.raising_turn_id);
      return (
        review?.catalogEntryId === serverId &&
        review.catalogDigest === catalogDigest &&
        review.schemaSnapshotId === current.schemaSnapshotId &&
        review.acceptedDigest === current.approvedSchemaDigest &&
        raisedBy !== null &&
        DECIDABLE_TURN_STATES.has(raisedBy.state) &&
        isResponsibleUserCurrent(tx, gate)
      );
    });
  return waits
    ? null
    : {
        operation: DEFINITION_REVIEW,
        catalogEntryId: serverId,
        catalogDigest,
        schemaSnapshotId: current.schemaSnapshotId,
        schemaDigest: current.contentDigest,
        acceptedDigest: current.approvedSchemaDigest,
      };
}

/** Binds the answer of a raising write to the request that the call has once it is written. */
const answersRequest = <T extends Pick<Ask, 'requestId' | 'callId' | 'threadId'>>(
  held: (tx: StorageReadTx, input: T) => HoldingRequest | null
) => ({
  requested: (ctx: StorageReadContext, input: T) =>
    held(ctx.tx, input)?.request_id ?? input.requestId,
  key: (requestId: string) => requestId,
  project: (tx: StorageReadTx, input: T) =>
    requestOfCall(tx, input)?.request_id ?? refuse('recovery_required', 'call-request'),
});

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
          agentId: input.agentId,
          launchId: input.launchId,
          capabilityCallId: input.capabilityCallId,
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
        proposal: input.materialProposal,
      });
      return null;
    },
  },
  /** Finds the request that one call already has. */
  held: {
    ...shared,
    kind: 'read',
    op: 'history.worker-tool.held',
    validateInput: (payload: unknown) => parseArtifactInput(HeldInput, payload),
    validateOutput: (value: unknown) =>
      value as { readonly requestId: string; readonly kind: StoredGateRow['kind'] } | null,
    handler: (ctx: StorageReadContext, input: Held) => {
      const request = requestOfCall(ctx.tx, input);
      return request && { requestId: request.request_id, kind: request.kind };
    },
  },
  /** The definitions of a server, with what is accepted now and what was accepted first. */
  toolDefinitions: {
    ...shared,
    kind: 'read',
    op: 'history.worker-tool.definitions',
    validateInput: (payload: unknown) => parseArtifactInput(DefinitionsInput, payload),
    validateOutput: (value: unknown) => value as ServerToolDefinitions | null,
    handler: (
      { tx }: StorageReadContext,
      { workspaceId, serverId }: z.output<typeof DefinitionsInput>
    ) => readServerToolDefinitions(tx, workspaceId, serverId),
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
    validateOutput: (value: unknown) => value as string,
    answer: answersRequest(heldApproval),
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Approval): void => {
      const { revision } = requireRunningTurn(ctx.tx, input);
      const held = heldApproval(ctx.tx, input);
      if (held) {
        if (!requestOfCall(ctx.tx, input))
          linkCapabilityCallInTx(ctx.tx, input.callId, { itemId: held.request_item_id });
        return;
      }
      const { workspaceId, threadId, serverId, toolName } = input;
      // A server of the team is an outside one, and the person has to see which.
      const what = input.schemaSnapshotId ? `${toolName} of the server ${serverId}` : toolName;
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
          ...(input.words ?? {
            title: `Allow one use of ${what}`,
            description: `The Agent asks to use the Tool ${what} once, with exactly the arguments of this request.`,
          }),
        },
        call: {
          serverId,
          catalogRevision: input.catalogRevision,
          schemaSnapshotId: input.schemaSnapshotId,
          toolName,
          canonicalArgumentsJson: input.canonicalArgumentsJson,
          argumentsDigest: input.argumentsDigest,
          // The id of the frozen package. The approved call runs with this package.
          packageDigest: input.packageSnapshotId,
        },
      });
      linkCapabilityCallInTx(ctx.tx, input.callId, { itemId: input.requestItemId });
    },
  },
  /**
   * Asks an administrator to accept the changed definitions of a server. One request serves the
   * Workspace, because the decision is about the server and not about one Thread.
   */
  requestDefinitionReview: {
    ...shared,
    kind: 'write',
    op: 'history.worker-tool.request-definition-review',
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: (ctx: StorageReadContext, input: Review): LifecycleEffect[] =>
      neededReview(ctx.tx, input) ? gateCreationEffects({ ...input, blocking: false }) : [],
    validateInput: (payload: unknown) => parseArtifactInput(ReviewInput, payload),
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Review): null => {
      const { revision } = requireRunningTurn(ctx.tx, input);
      const review = neededReview(ctx.tx, input);
      if (!review) return null;
      const { workspaceId, threadId, serverId } = input;
      createGateInTx(ctx, {
        requestId: input.requestId,
        workspaceId,
        threadId,
        raisingTurnId: input.turnId,
        requestItemId: input.requestItemId,
        kind: 'approval',
        // Core asks because of what it read. The Agent did not, so the decision starts no work of it.
        requesterKind: 'automation',
        responsibleUserId: input.responsibleUserId,
        expectedGeneration: ctx.generation ?? refuse('recovery_required', 'workspace-generation'),
        expectedTurnRevision: revision,
        blocking: false,
        approval: {
          kind: 'permission',
          title: `Accept the changed Tools of ${serverId}`,
          description: `The tool server ${serverId} describes its Tools in another way than an administrator accepted. No Agent gets a changed Tool until an administrator accepts exactly these definitions. That permits no use of a Tool.`,
        },
        governedIntent: review,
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
      heldQuestion(ctx.tx, input) ? [] : gateCreationEffects({ ...input, blocking: false }),
    validateInput: (payload: unknown) => parseArtifactInput(AskInput, payload),
    validateOutput: (value: unknown) => value as string,
    answer: answersRequest(heldQuestion),
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: Ask): void => {
      const { revision } = requireRunningTurn(ctx.tx, input);
      const held = heldQuestion(ctx.tx, input);
      if (held) {
        linkCapabilityCallInTx(ctx.tx, input.callId, {
          itemId: held.request_item_id,
          // The next call with this request id finds the request that this one joined.
          ...(held.named ? {} : { requestId: input.requestId }),
        });
        return;
      }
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
      linkCapabilityCallInTx(ctx.tx, input.callId, { itemId: input.requestItemId });
    },
  },
});
