import {
  type ActorRef,
  PolicyConfigurationCandidateSchema as candidate,
  type Item,
  PolicyConfigurationProposalSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  evaluateCoreAuthorizationInTx,
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
} from '../auth/identity-tx.js';
import {
  admitBoundAdministrationToolCallInTx,
  finishBoundAdministrationToolCallInTx,
  inspectBoundAdministrationToolCallInTx,
  verifyBoundAdministrationToolCallInTx,
} from '../capability/usage-ledger.js';
import { StoragePolicyActorSchema, toRuntimeActor } from '../policy/permission-decisions.js';
import {
  computePolicyProposalReviewInTx,
  extractReferencedWorkspaceIds,
  type ProposalOrigin,
  type ProposalRef,
} from '../policy/policy-proposal.js';
import { readActiveCompiledPolicyInTx } from '../policy/policy-revision-kind.js';
import { contentMount } from '../storage/content-body.js';
import {
  compareWithEarlier,
  defineOwnerStorageOperations,
  type StorageAnswerSource,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StoredIdempotencyReceipt,
} from '../storage/core-write-operation-table.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import {
  commandTurnId,
  presentInThread,
  presentingEffects,
  referenceEffect,
  refuseArtifact,
} from './artifact-storage-operations.js';
import { contentDigestOf, readInitialArtifactAcceptance } from './artifact-version-records.js';
import {
  artifactReference,
  artifactRequestShape,
  artifactStore,
  createArtifact,
  parseArtifactInput,
} from './artifacts.js';
import { conversationMessageId } from './core-run-turns.js';
import { decodeStoredItem, readStoredItem } from './history-events.js';
import { putItem } from './history-items.js';
import { readActiveTurnRow, readThreadRow, readTurnRow } from './history-records.js';
import {
  policyCandidateContent,
  policyInvocationInputHash,
  policyInvocationRequestId,
  policyProposalCommand,
  readAcceptedPolicyProposalInTx,
} from './policy-proposal-proof.js';
import { serverCallItemId } from './server-call-item.js';

const operation = 'administration.configuration.propose';
const base = {
  ...artifactRequestShape,
  threadId: ThreadIdSchema,
  credential: StoragePolicyActorSchema,
  serverMode: z.boolean(),
  request: PolicyConfigurationProposalSchema,
};
const Tool = z.strictObject({
  ...base,
  turnId: TurnIdSchema,
  callId: z.string().min(1),
  stepOrdinal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const acceptance = {
  preview: candidate,
  predecessorViews: z.array(
    z.strictObject({
      workspaceId: artifactRequestShape.workspaceId,
      expectedGeneration: z.number().int().positive(),
    })
  ),
};
const Settle = Tool.extend(acceptance);
const DirectCommand = z.strictObject({ ...base, requestId: RequestIdSchema });
const Direct = DirectCommand.extend(acceptance);
type Tool = z.output<typeof Tool>;
type Settle = z.output<typeof Settle>;
type Direct = z.output<typeof Direct>;
type DirectCommand = z.output<typeof DirectCommand>;
type Invocation = Tool | DirectCommand;
type Acceptance = Settle | Direct;

function owner(input: Invocation) {
  return { kind: 'workspace' as const, workspaceId: input.workspaceId };
}
function human(input: Invocation) {
  return { kind: 'user' as const, id: input.credential.userId };
}
function assistant(input: Tool) {
  return {
    kind: 'agent' as const,
    id: ADMINISTRATION_AGENT_ID,
    responsibleUserId: input.credential.userId,
  };
}
function requestId(input: Invocation) {
  return 'callId' in input
    ? policyInvocationRequestId(input.workspaceId, input.turnId, input.stepOrdinal)
    : input.requestId;
}
function toolIdentity(input: Tool) {
  return {
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    turnId: input.turnId,
    callId: input.callId,
    itemId: serverCallItemId(input.callId),
    requestId: requestId(input),
    stepOrdinal: input.stepOrdinal,
    invocationInputHash: policyInvocationInputHash(input.request),
    authorityActor: assistant(input),
    agentId: ADMINISTRATION_AGENT_ID,
  };
}
function identity(input: Invocation) {
  const home = { historyWorkspaceId: input.workspaceId, requestId: requestId(input) };
  return 'callId' in input
    ? {
        ...home,
        kind: 'tool' as const,
        proposer: { kind: 'agent' as const, id: ADMINISTRATION_AGENT_ID },
      }
    : {
        ...home,
        kind: 'direct' as const,
        proposer: { kind: 'human' as const, id: input.credential.userId },
      };
}
function command(input: Invocation) {
  return policyProposalCommand(identity(input));
}
function directTurn(input: DirectCommand) {
  return commandTurnId(operation, { ...input, actor: human(input) });
}
function origin(input: Acceptance): ProposalOrigin {
  const turnId = 'callId' in input ? input.turnId : directTurn(input);
  const common = {
    threadId: input.threadId,
    turnId,
    referenceItemId: artifactReferenceItemId(command(input).artifactId, turnId),
    responsibleUserId: input.credential.userId,
  };
  const source = identity(input);
  if (source.kind === 'direct') return { ...source, ...common };
  if (!('callId' in input)) return refuseArtifact('invalid_request', 'proposal-command');
  return {
    ...source,
    ...common,
    tool: operation,
    initiatingItemId: conversationMessageId(turnId),
    stepOrdinal: input.stepOrdinal,
    callId: input.callId,
    toolItemId: serverCallItemId(input.callId),
  };
}
function history(ctx: StorageReadContext, input: Invocation) {
  if (
    !ctx.dataRoot ||
    resolveDataRootPath(ctx.dataRoot, 'workspaces', input.workspaceId) !== input.workspaceRoot
  )
    refuseArtifact('recovery_required', 'proposal-root');
  return {
    tx: ctx.tx,
    owner: owner(input),
    contentRoot: contentMount(ctx.dataRoot, owner(input)).root,
  };
}
function item(ctx: StorageReadContext, input: Tool, id: string) {
  const row = readStoredItem(ctx.tx, id);
  if (!row || row.thread_id !== input.threadId || row.turn_id !== input.turnId)
    return refuseArtifact('recovery_required', 'proposal-item');
  return decodeStoredItem(history(ctx, input), row);
}

/** A personal Workspace and an Administration Thread are both required, even for an administrator. */
function authorizeHome(ctx: StorageReadContext, input: Invocation) {
  const core = ctx.coreTx;
  const { workspaceId, threadId, credential, caller } = input;
  if (
    !core ||
    caller.kind !== 'user' ||
    caller.userId !== credential.userId ||
    !caller.isDeploymentAdministrator
  )
    return refuseArtifact('forbidden', 'proposal-caller');
  history(ctx, input);
  const actor = toRuntimeActor(credential);
  const now = new Date();
  const home = core.get<{ kind: string }>(
    `SELECT u.kind FROM users u JOIN workspace_registry w ON w.workspace_id=u.personal_workspace_id WHERE u.id=? AND u.status='active' AND w.owner_user_id=u.id AND w.workspace_id=? AND w.lifecycle_state='active' AND w.status='active' AND w.active_db_generation=?`,
    actor.userId,
    workspaceId,
    ctx.generation
  );
  const personal = ctx.tx.get(
    `SELECT 1 FROM control_workspaces WHERE id=? AND json_extract(record_json, '$.kind')='personal'`,
    workspaceId
  );
  if (
    !home ||
    !personal ||
    (actor.kind === 'local' && (input.serverMode || home.kind !== 'local')) ||
    (actor.kind === 'session' && !actor.sessionId) ||
    !isCredentialUsableInTx(core, actor, now) ||
    !isCurrentDeploymentAdministratorInTx(core, actor, now)
  )
    return refuseArtifact('deployment_admin_required', 'proposal-administrator');
  const active = readActiveCompiledPolicyInTx(core, { kind: 'server' });
  if (
    evaluateCoreAuthorizationInTx(
      core,
      actor,
      { kind: 'server' },
      'workspace.configure',
      true,
      now,
      active.revision.document
    ).effect !== 'allow'
  )
    return refuseArtifact('forbidden', 'proposal-authority');
  const thread = readThreadRow(ctx.tx, owner(input), threadId)?.thread;
  if (
    !thread ||
    thread.status !== 'active' ||
    thread.entryPath !== 'administration' ||
    thread.visibility !== 'private' ||
    thread.privateOwnerUserId !== actor.userId ||
    !mayReadThreadRecord(thread, caller)
  )
    return refuseArtifact('not_found', 'proposal-private-thread');
  return { allowed: true as const, grant: caller };
}
function authorize(ctx: StorageReadContext, input: Invocation) {
  const grant = authorizeHome(ctx, input);
  if ('callId' in input) {
    const row = readTurnRow(ctx.tx, owner(input), input.turnId);
    const trigger = item(ctx, input, conversationMessageId(input.turnId));
    if (
      row?.state !== 'Running' ||
      row.turn.threadId !== input.threadId ||
      row.turn.agentId !== ADMINISTRATION_AGENT_ID ||
      row.turn.triggerSource?.kind !== 'user-input' ||
      row.turn.triggerActor.kind !== 'user' ||
      row.turn.triggerActor.id !== input.credential.userId ||
      trigger.type !== 'user-message' ||
      trigger.status !== 'completed' ||
      trigger.actor.kind !== 'user' ||
      trigger.actor.id !== input.credential.userId
    )
      return refuseArtifact('forbidden', 'proposal-trigger');
  }
  return grant;
}

function views(input: Acceptance) {
  return [
    ...input.predecessorViews,
    ...extractReferencedWorkspaceIds({ kind: 'server' }, input.preview.changes.proposed, [
      input.workspaceId,
    ]).map((workspaceId) => ({ workspaceId })),
  ];
}
function review(ctx: StorageReadContext, input: Acceptance) {
  const { preview, request } = input;
  const source = origin(input);
  if (
    request.scope?.kind === 'workspace' ||
    preview.scope?.kind === 'workspace' ||
    request.expectedRevision !== preview.expectedRevision ||
    policyDigest(request.changes) !== policyDigest(preview.originalEdit) ||
    policyDigest(source.proposer) !== policyDigest(preview.policyProposal.proposer) ||
    policyDigest(preview.policyProposal.proposed) !== policyDigest(preview.changes.proposed) ||
    preview.changes.rationale !== request.changes.rationale ||
    preview.changes.rollbackSourceRevisionId !== request.changes.rollbackSourceRevisionId ||
    (request.reviewContextDigest !== undefined &&
      request.reviewContextDigest !== preview.reviewContextDigest)
  )
    return refuseArtifact('conflict', 'proposal-reviewed-input');
  return computePolicyProposalReviewInTx(
    ctx,
    {
      origin: source,
      scope: { kind: 'server' },
      expectedHeadRevisionId: preview.expectedRevision,
      originalEdit: preview.originalEdit,
      edit: preview.changes,
    },
    preview.reviewContextDigest
  );
}
function verifyTool(
  ctx: StorageReadContext,
  input: Tool,
  status: 'running' | 'succeeded' | 'failed'
) {
  const key = toolIdentity(input);
  const call = verifyBoundAdministrationToolCallInTx(ctx.tx, { ...key, expectedStatus: status });
  const record = item(ctx, input, key.itemId);
  if (
    record.type !== 'tool-call' ||
    record.causationId !== key.callId ||
    record.tool !== operation ||
    record.status !==
      (status === 'running' ? 'in_progress' : status === 'succeeded' ? 'completed' : 'failed') ||
    record.createdAt !== call.startedAt ||
    record.completedAt !== call.completedAt
  )
    return refuseArtifact('recovery_required', 'proposal-tool-pair');
  return record;
}
function finish(ctx: StorageWriteContext, input: Tool, status: 'succeeded' | 'failed') {
  const open = verifyTool(ctx, input, 'running');
  const errorCode = status === 'failed' ? 'configuration_request_rejected' : null;
  const call = finishBoundAdministrationToolCallInTx(ctx.tx, {
    ...toolIdentity(input),
    status,
    errorCode,
    now: ctx.now,
  });
  if (!call.completedAt) return refuseArtifact('recovery_required', 'proposal-tool-finish');
  putItem(
    { ...history(ctx, input), tx: ctx.tx, now: ctx.now, requestId: requestId(input) },
    {
      ...open,
      status: status === 'succeeded' ? 'completed' : 'failed',
      completedAt: call.completedAt,
      error: errorCode,
      durationMs: Math.max(0, Date.parse(call.completedAt) - Date.parse(open.createdAt)),
    }
  );
}
function accept(ctx: StorageWriteContext, input: Acceptance) {
  const source = origin(input);
  const { artifactId, commandKey } = command(input);
  const inputHash = review(ctx, input);
  const { threadId, turnId, requestId } = source;
  const body = policyCandidateContent(input.preview);
  const producer: ActorRef = 'callId' in input ? assistant(input) : human(input);
  const artifact = createArtifact(
    ctx.tx,
    input,
    {
      artifactId,
      commandKey,
      inputHash,
      kind: 'report',
      title: 'Configuration candidate and outcome',
      content: { format: 'json', body },
      contentDigest: contentDigestOf(body),
      origin: { kind: 'turn-output', threadId, turnId, requestId },
      producer,
      authentication: auditAuthenticationFromActor(toRuntimeActor(input.credential)),
      ...('callId' in input
        ? { agentId: ADMINISTRATION_AGENT_ID, capabilityCallId: input.callId }
        : {}),
    },
    ctx.now
  );
  const reader = history(ctx, input);
  if ('callId' in input) {
    finish(ctx, input, 'succeeded');
    putItem(
      { ...reader, tx: ctx.tx, now: ctx.now, requestId },
      {
        ...artifactReference(artifact, { owner: reader.owner, threadId, turnId, at: ctx.now }),
        ingress: 'core',
      }
    );
  } else {
    presentInThread(
      ctx,
      { ...input, actor: human(input), contentRoot: reader.contentRoot },
      turnId,
      artifact
    );
  }
}
function reference(tx: StorageReadTx, input: Invocation): ProposalRef {
  const { artifactId, commandKey } = command(input);
  const first = readInitialArtifactAcceptance(artifactStore(tx, input), artifactId);
  if (!first || first.commandKey !== commandKey || !first.record)
    return refuseArtifact('recovery_required', 'proposal-original');
  return {
    historyWorkspaceId: input.workspaceId,
    artifactId,
    artifactVersion: 1,
    contentDigest: first.record.artifact.contentDigest,
  };
}
function verifyAcceptance(ctx: StorageReadContext, input: Acceptance) {
  authorize(ctx, input);
  const expected = review(ctx, input);
  const proof = readAcceptedPolicyProposalInTx(ctx, reference(ctx.tx, input));
  if (proof.originalReviewHash !== expected)
    return refuseArtifact('recovery_required', 'proposal-reciprocal');
}
const shared = {
  kind: 'write' as const,
  families: ['workspace'] as const,
  readsCore: true as const,
  bindSubject: (input: Invocation) => `workspace:${input.workspaceId}`,
  authorize,
};
const toolEffect = (input: Tool, end: 'Open' | 'Complete' | 'Incomplete'): LifecycleEffect => ({
  object: 'Item',
  subjectKey: { id: serverCallItemId(input.callId) },
  endsIn: [end],
});
/** The first Tool result marks a previously clear Turn as externally influenced. */
const influenceEffect = (input: Tool): LifecycleEffect => ({
  object: 'Turn',
  subjectKey: { id: input.turnId },
  endsIn: ['Running'],
  optional: true,
});
const artifactAnswer = {
  requested: (_ctx: StorageReadContext, input: Acceptance) => command(input).artifactId,
  key: (ref: ProposalRef) => ref.artifactId,
  project: reference,
};
const noReceipt = { mode: 'none' as const };
const dispatchAnswer = {
  requested: (_ctx: StorageReadContext, input: Tool) => input.callId,
  key: (answer: { callId: string }) => answer.callId,
};

/** Direct command replay is scoped to the person, never to the transient credential. */
function directMeaning(input: DirectCommand) {
  return {
    threadId: input.threadId,
    expectedRevision: input.request.expectedRevision,
    originalEdit: input.request.changes,
    scope: input.request.scope ?? { kind: 'server' },
    reviewContextDigest: input.request.reviewContextDigest ?? null,
  };
}
export const administrationInvocationOperations = defineOwnerStorageOperations('History', {
  inspect: {
    ...shared,
    kind: 'read',
    op: 'history.administration.inspect',
    authorize: authorizeHome,
    validateInput: (value: unknown) => parseArtifactInput(Tool, value),
    validateOutput: (value: unknown) => value as ProposalRef | 'failed' | 'absent',
    handler: (ctx: StorageReadContext, input: Tool) => {
      const { callId: _attempt, ...key } = toolIdentity(input);
      const result = inspectBoundAdministrationToolCallInTx(ctx.tx, key);
      if (result.kind === 'recovery_required')
        return refuseArtifact('recovery_required', 'proposal-uncertain');
      if (result.kind === 'absent') return 'absent' as const;
      const original = { ...input, callId: result.call.callId };
      const status = result.call.status;
      if (status !== 'succeeded' && status !== 'failed')
        return refuseArtifact('recovery_required', 'proposal-uncertain');
      const record = item(ctx, original, result.call.itemId);
      if (
        record.type !== 'tool-call' ||
        record.tool !== operation ||
        record.causationId !== original.callId ||
        record.createdAt !== result.call.startedAt ||
        record.completedAt !== result.call.completedAt ||
        record.status !== (status === 'succeeded' ? 'completed' : 'failed')
      )
        return refuseArtifact('recovery_required', 'proposal-terminal-item');
      const proof = status === 'succeeded' ? reference(ctx.tx, original) : null;
      if (proof)
        readAcceptedPolicyProposalInTx(
          { ...ctx, workspaceViews: new Map([[input.workspaceId, ctx.tx]]) },
          proof
        );
      if (result.kind === 'conflict')
        return refuseArtifact('idempotency_key_conflict', 'proposal-input');
      return proof ?? ('failed' as const);
    },
  },
  admit: {
    ...shared,
    op: 'history.administration.admit',
    lifecycleObjects: ['Item'],
    receipt: noReceipt,
    validateInput: (value: unknown) => parseArtifactInput(Tool, value),
    validateOutput: (value: unknown) => value as { callId: string },
    effects: (_ctx: StorageReadContext, input: Tool) => [toolEffect(input, 'Open')],
    answer: {
      ...dispatchAnswer,
      project: (tx: StorageReadTx, input: Tool, source: StorageAnswerSource) => {
        const key = toolIdentity(input);
        if (source.written !== input.callId)
          return refuseArtifact('recovery_required', 'proposal-not-inserted');
        verifyBoundAdministrationToolCallInTx(tx, { ...key, expectedStatus: 'running' });
        return { callId: input.callId };
      },
    },
    handler: (ctx: StorageWriteContext, input: Tool): string => {
      const key = toolIdentity(input);
      if (readStoredItem(ctx.tx, key.itemId))
        return refuseArtifact('recovery_required', 'proposal-prior-item');
      const { call, inserted } = admitBoundAdministrationToolCallInTx(ctx.tx, {
        ...key,
        authentication: auditAuthenticationFromActor(toRuntimeActor(input.credential)),
        now: ctx.now,
      });
      if (!inserted || call.callId !== input.callId)
        return refuseArtifact('recovery_required', 'proposal-not-inserted');
      const writer = { ...history(ctx, input), tx: ctx.tx, now: ctx.now, requestId: key.requestId };
      putItem(writer, {
        id: key.itemId,
        type: 'tool-call',
        ingress: 'tool',
        owner: writer.owner,
        threadId: input.threadId,
        turnId: input.turnId,
        status: 'in_progress',
        causationId: input.callId,
        createdAt: call.startedAt,
        completedAt: null,
        server: null,
        tool: operation,
        arguments: null,
        result: null,
        error: null,
        durationMs: null,
      } satisfies Item);
      return call.callId;
    },
    beforeCommit: (ctx: StorageReadContext, input: Tool) => {
      authorize(ctx, input);
      verifyTool(ctx, input, 'running');
    },
  },
  settle: {
    ...shared,
    op: 'history.administration.settle',
    lifecycleObjects: ['Turn', 'Item'],
    readsWorkspacesOf: views,
    receipt: noReceipt,
    validateInput: (value: unknown) => parseArtifactInput(Settle, value),
    validateOutput: (value: unknown) => value as ProposalRef,
    effects: (_ctx: StorageReadContext, input: Settle) => [
      influenceEffect(input),
      toolEffect(input, 'Complete'),
      referenceEffect(input.turnId, command(input).artifactId),
    ],
    answer: artifactAnswer,
    handler: (ctx: StorageWriteContext, input: Settle) => {
      verifyTool(ctx, input, 'running');
      accept(ctx, input);
    },
    beforeCommit: verifyAcceptance,
  },
  fail: {
    ...shared,
    op: 'history.administration.fail',
    lifecycleObjects: ['Turn', 'Item'],
    receipt: noReceipt,
    validateInput: (value: unknown) => parseArtifactInput(Tool, value),
    validateOutput: (value: unknown) => value as { callId: string },
    effects: (_ctx: StorageReadContext, input: Tool) => [
      influenceEffect(input),
      toolEffect(input, 'Incomplete'),
    ],
    answer: {
      ...dispatchAnswer,
      project: (tx: StorageReadTx, input: Tool) => ({
        callId: verifyBoundAdministrationToolCallInTx(tx, {
          ...toolIdentity(input),
          expectedStatus: 'failed',
        }).callId,
      }),
    },
    handler: (ctx: StorageWriteContext, input: Tool) => {
      finish(ctx, input, 'failed');
    },
    beforeCommit: (ctx: StorageReadContext, input: Tool) => {
      verifyTool(ctx, input, 'failed');
    },
  },
  direct: {
    ...shared,
    op: 'history.administration.direct',
    lifecycleObjects: ['Turn', 'Item'],
    readsWorkspacesOf: (input: Direct | DirectCommand) =>
      'preview' in input ? views(input) : [{ workspaceId: input.workspaceId }],
    validateInput: (value: unknown) => parseArtifactInput(z.union([Direct, DirectCommand]), value),
    validateOutput: (value: unknown) => value as ProposalRef,
    effects: (_ctx: StorageReadContext, input: Direct) =>
      presentingEffects(directTurn(input), command(input).artifactId),
    answer: artifactAnswer,
    receipt: {
      mode: 'required',
      commandName: operation,
      keyFromInput: (input: DirectCommand) => ({
        requestId: input.requestId,
        scope: { actor: human(input), workspaceId: input.workspaceId },
        semanticInput: directMeaning(input),
        responseKind: 'artifact',
        responseId: command(input).artifactId,
      }),
      authorizeReplay: (ctx: StorageReadContext, input: DirectCommand) => {
        const grant = authorize(ctx, input);
        readAcceptedPolicyProposalInTx(ctx, reference(ctx.tx, input));
        return grant;
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: DirectCommand,
        expired: StoredIdempotencyReceipt | null
      ) => {
        const { artifactId, commandKey } = command(input);
        const prior = readInitialArtifactAcceptance(artifactStore(tx, input), artifactId);
        if (!prior)
          return expired || readTurnRow(tx, owner(input), directTurn(input))
            ? 'unknown'
            : 'never-happened';
        const body = prior.record?.artifact.content;
        if (prior.commandKey !== commandKey || body?.format !== 'json') return 'unknown';
        const original = candidate.safeParse(JSON.parse(body.body));
        if (!original.success) return 'unknown';
        const { expectedRevision, originalEdit, reviewContextDigest } = original.data;
        return compareWithEarlier(
          artifactId,
          {
            threadId: prior.threadId,
            expectedRevision,
            originalEdit,
            scope: original.data.scope ?? { kind: 'server' },
            reviewContextDigest:
              input.request.reviewContextDigest === undefined ? null : reviewContextDigest,
          },
          directMeaning(input)
        );
      },
    },
    handler: (ctx: StorageWriteContext, input: Direct | DirectCommand) => {
      if (!('preview' in input))
        return refuseArtifact('invalid_request', 'proposal-review-required');
      if (readActiveTurnRow(ctx.tx, owner(input), input.threadId))
        refuseArtifact('conflict', 'proposal-thread-busy');
      accept(ctx, input);
    },
    beforeCommit: verifyAcceptance,
  },
});
