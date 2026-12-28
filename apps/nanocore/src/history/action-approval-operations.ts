import { isDeepStrictEqual } from 'node:util';
import type { ActionLink } from '@openkit/app-api-schemas';
import { ConnectorDigestSchema } from '@openkit/config-schema/action-declaration';
import {
  ActorRefSchema,
  type AuditEvent,
  AuditEventIdSchema,
  CapabilityCallIdSchema,
  CapabilityCallStatusSchema,
  canonicalJsonText,
  ItemIdSchema,
  RequestIdSchema,
  responsibleUserIdForActor,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import {
  ActionReceiptTargetKeySchema,
  type CapabilityCallRow,
  capabilityAuditOutcome,
  findCapabilityCallByIdInTx,
  storedActionReceipt,
} from '../capability/gateway-storage.js';
import {
  ACTION_APPROVAL_NAMESPACES,
  actionApprovalIds,
  externalWriteOwner,
  otherExternalApprovalId,
  requestOfCall,
} from './action-request.js';

export {
  ACTION_APPROVAL_NAMESPACES,
  type ActionKey,
  actionApprovalIds,
  otherExternalApprovalId,
} from './action-request.js';

import { z } from 'zod';
import {
  type AuditPage,
  auditEventFromRow,
  readPage,
  type WorkspaceAuditPageRequest,
} from '../audit-events.js';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { UserStorageCaller } from '../storage/storage-caller.js';
import {
  createGateInTx,
  executionCallIdForGate,
  type GateRecord,
  gateCreationEffects,
  rowToGateRecord,
} from './gate.js';
import { selectGateRow } from './gate-records.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { createThread, createTurn, endTurn } from './history-turns.js';
import {
  audit,
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';
import { DEFAULT_THREAD_SEGMENTATION } from './thread-segmentation.js';

/** One exact Action that a person has to approve before Core runs it. */
export interface AskForActionInput extends ThreadCommandRequest {
  readonly userId: string;
  readonly appId: string;
  readonly operation?: 'action.call' | 'action.read' | undefined;
  readonly title: string;
  readonly description: string;
  readonly serverId: string;
  readonly canonicalArgumentsJson: string;
  readonly argumentsDigest: string;
  readonly catalogRevision?: string | undefined;
  readonly externallyInfluenced?: boolean | undefined;
  readonly intent: Readonly<Record<string, unknown>>;
}

const idsOf = ({ owner: { workspaceId }, appId, requestId, operation }: AskForActionInput) =>
  actionApprovalIds({ workspaceId, appId, requestId, operation });

function requireApproval(tx: StorageReadTx, approvalId: string): GateRecord {
  const row = selectGateRow(tx, approvalId);
  return row ? rowToGateRecord(row) : refuse('not_found', 'action-approval');
}

/** The same captured person and binding govern execution, review and Audit. */
export const ActionIntentSchema = z.strictObject({
  operation: z.enum(['action.call', 'action.read']),
  requester: z.strictObject({
    actorRef: ActorRefSchema,
    credential: z.strictObject({
      userId: z.string(),
      kind: z.enum(['local', 'session', 'token']),
      tokenId: z.string().exactOptional(),
      tokenScope: OpenKitAccessTokenScopeSchema.exactOptional(),
      tokenWorkspaceIds: z.array(z.string()).exactOptional(),
      adminTokenId: z.string().exactOptional(),
    }),
  }),
  requirement: z.strictObject({
    policyWrites: z.int().nonnegative(),
    conditions: z.array(z.strictObject({ id: z.string(), digest: z.string() })),
  }),
  binding: z
    .strictObject({
      version: z.string(),
      bindingRevision: z.int().nonnegative(),
      endpoint: z.string().min(1),
      accountId: z.string().nullable(),
      credentialVersions: z.array(
        z.strictObject({
          grantId: z.string().min(1),
          field: z.string().min(1),
          secretVersion: z.int().nonnegative(),
        })
      ),
    })
    .optional(),
});

const ReadResult = z.strictObject({
  result: z.json(),
  externallyInfluenced: z.literal(true).optional(),
  incomplete: z.literal(true).optional(),
});

type ActionGate = GateRecord & {
  readResult?: z.infer<typeof ReadResult>;
  workerRequestId?: string;
  requesterAuthentication?: AuditEvent['authentication'];
};

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ owner }: HistoryRequest) => historyDbKey(owner),
};

function toolFor(tx: StorageReadTx, id: string, gate: GateRecord) {
  const tool = findCapabilityCallByIdInTx(tx, id);
  if (
    !tool ||
    tool.family !== 'mcp' ||
    tool.operation !== 'tools/call' ||
    tool.capability_id !== `mcp.openkit-generative.${gate.toolName}` ||
    tool.workspace_id !== gate.workspaceId ||
    tool.thread_id !== gate.threadId ||
    tool.turn_id !== gate.raisingTurnId ||
    tool.agent_id !== gate.agentId ||
    tool.launch_id !== gate.launchId ||
    tool.package_snapshot_id !== gate.packageDigest
  )
    return null;
  const events = callEvents(tx, tool, 'capability.admit');
  const actor = events[0]?.actor;
  if (
    events.length !== 1 ||
    events[0]?.outcome !== 'unknown' ||
    actor?.kind !== 'agent' ||
    actor.id !== gate.agentId ||
    actor.responsibleUserId !== gate.responsibleUserId
  )
    return null;
  return { tool, actor, requestId: RequestIdSchema.parse(requestOfCall(id)) };
}

/** The originating Tool owns the request. Its approved continuation has a different Tool ID. */
function originalWorkerRequest(tx: StorageReadTx, gate: GateRecord) {
  if (
    !gate.agentId ||
    !gate.launchId ||
    !gate.packageDigest ||
    gate.serverId !== 'openkit-generative' ||
    (gate.toolName !== 'action_call' && gate.toolName !== 'action_read')
  )
    return null;
  const rows = tx.all<{ call_id: string }>(
    `SELECT call_id FROM capability_calls WHERE workspace_id=? AND thread_id=? AND turn_id=? AND item_id=? AND operation='tools/call' LIMIT 2`,
    gate.workspaceId,
    gate.threadId,
    gate.raisingTurnId,
    gate.requestItemId
  );
  const first = rows[0];
  if (!first || rows.length !== 1 || gate.requestId !== `ap_${first.call_id}`) return null;
  return toolFor(tx, first.call_id, gate);
}

function callEvents(
  tx: StorageReadTx,
  call: CapabilityCallRow,
  action: 'capability.admit' | 'capability.finish'
) {
  const events = tx
    .all(
      'SELECT * FROM audit_events WHERE capability_call_id=? AND action=? LIMIT 2',
      call.call_id,
      action
    )
    .map(auditEventFromRow);
  if (
    events.some(
      (event) =>
        event.workspaceId !== call.workspace_id ||
        event.threadId !== call.thread_id ||
        event.turnId !== call.turn_id ||
        event.agentId !== call.agent_id ||
        event.launchId !== call.launch_id ||
        event.resource !== `capability:${call.capability_id}`
    )
  )
    return [];
  return events;
}

const capturedInput = z.strictObject({
  key: ActionReceiptTargetKeySchema,
  version: ConnectorDigestSchema,
  bindingRevision: z.int().nonnegative(),
  requestId: RequestIdSchema,
  workspaceId: WorkspaceIdSchema,
  arguments: z.record(z.string(), z.json()),
});

/** Resolve the original request and its actor from a validated capture, never the Audit summary. */
function capturedAction(tx: StorageReadTx, gate: GateRecord) {
  if (gate.kind !== 'approval' || !gate.canonicalArgumentsJson || !gate.catalogRevision)
    return null;
  const raw = JSON.parse(gate.canonicalArgumentsJson);
  if (
    sha256CanonicalJson(raw) !== gate.argumentsDigest ||
    canonicalJsonText(raw) !== gate.canonicalArgumentsJson
  )
    return null;
  const worker = gate.requesterKind === 'worker' ? originalWorkerRequest(tx, gate) : null;
  if (gate.requesterKind === 'worker' && !worker) return null;
  if (worker && (Object.hasOwn(raw, 'workspaceId') || Object.hasOwn(raw, 'requestId'))) return null;
  const input = capturedInput.parse(
    worker ? { ...raw, workspaceId: gate.workspaceId, requestId: worker.requestId } : raw
  );
  const { key, workspaceId, requestId, version, bindingRevision } = input;
  if (
    key.origin !== 'connector' ||
    key.scope.kind !== 'server' ||
    key.version !== undefined ||
    key.bindingRevision !== undefined ||
    workspaceId !== gate.workspaceId
  )
    return null;
  const operation = worker
    ? gate.toolName === 'action_call'
      ? 'action.call'
      : 'action.read'
    : gate.toolName;
  if (operation !== 'action.call' && operation !== 'action.read') return null;
  const pin = { key, version, bindingRevision };
  const digest = `sha256:${sha256CanonicalJson(input.arguments)}`;
  if (worker) return { operation, requestId, actor: worker.actor, pin, digest } as const;
  if (gate.requesterKind !== 'person' || gate.serverId !== 'openkit-actions') return null;
  const intent = ActionIntentSchema.parse(gate.governedIntent);
  const ids = actionApprovalIds({
    workspaceId,
    operation,
    requestId,
    appId: ACTION_APPROVAL_NAMESPACES.connector,
  });
  if (
    gate.requestId !== ids.approvalId ||
    gate.threadId !== ids.threadId ||
    gate.raisingTurnId !== ids.turnId ||
    gate.requestItemId !== ids.itemId ||
    intent.operation !== operation ||
    !intent.binding ||
    intent.binding.version !== version ||
    intent.binding.bindingRevision !== bindingRevision ||
    intent.requester.credential.userId !== gate.responsibleUserId ||
    responsibleUserIdForActor(intent.requester.actorRef) !== gate.responsibleUserId
  )
    return null;
  const starts = tx
    .all(
      `SELECT * FROM audit_events WHERE workspace_id=? AND thread_id=? AND turn_id=? AND request_id=? AND action='turn.start' LIMIT 2`,
      workspaceId,
      gate.threadId,
      gate.raisingTurnId,
      requestId
    )
    .map(auditEventFromRow);
  if (
    starts.length !== 1 ||
    starts[0]?.outcome !== 'succeeded' ||
    starts[0].resource !== `turn:${ids.turnId}` ||
    !isDeepStrictEqual(starts[0].actor, intent.requester.actorRef)
  )
    return null;
  return { operation, requestId, actor: intent.requester.actorRef, pin, digest } as const;
}

/** Identified reads can share a request ID without sharing a call. Never choose the first. */
function actionAdmissions(
  tx: StorageReadTx,
  workspaceId: string,
  link: ActionLink,
  executionRequest: string
) {
  return tx.all<{ capability_call_id: string }>(
    `SELECT a.capability_call_id FROM audit_events a JOIN capability_calls c ON c.call_id=a.capability_call_id
     WHERE a.request_id=? AND a.action='capability.admit' AND c.workspace_id=? AND c.operation=? AND c.family='mcp'
       AND c.thread_id IS ? AND c.turn_id IS ? LIMIT 2`,
    executionRequest,
    workspaceId,
    link.operation,
    link.threadId,
    link.turnId
  );
}

function linkGate(
  tx: StorageReadTx,
  event: AuditEvent,
  gate: GateRecord,
  caller: UserStorageCaller
): ActionLink | null {
  if (
    event.workspaceId !== gate.workspaceId ||
    event.threadId !== gate.threadId ||
    event.turnId !== gate.raisingTurnId ||
    (!caller.isDeploymentAdministrator && caller.userId !== gate.responsibleUserId)
  )
    return null;
  const captured = capturedAction(tx, gate);
  if (!captured || gate.resolution === 'answered') return null;
  const { actor, requestId, operation, pin, digest } = captured;
  const link: ActionLink = {
    eventId: event.id,
    requestId,
    operation,
    actor,
    representedPerson: gate.responsibleUserId,
    threadId: gate.threadId,
    turnId: gate.raisingTurnId,
    pin,
  };
  const events = tx
    .all(
      `SELECT * FROM audit_events WHERE resource=? AND action IN ('gate.create','gate.respond') LIMIT 3`,
      `gate:${gate.requestId}`
    )
    .map(auditEventFromRow);
  if (
    events.some(
      (e) =>
        e.workspaceId !== gate.workspaceId ||
        e.threadId !== gate.threadId ||
        e.turnId !== gate.raisingTurnId ||
        e.itemId !== gate.requestItemId
    )
  )
    return null;
  const created = events.filter((e) => e.action === 'gate.create');
  const answers = events.filter((e) => e.action === 'gate.respond');
  if (created.length !== 1 || created[0]?.outcome !== 'succeeded' || answers.length > 1)
    return { ...link, incomplete: created.length === 0 ? 'missing' : 'ambiguous' };
  const answer = answers[0];
  if (gate.state === 'resolved' && !answer) return { ...link, incomplete: 'missing' };
  if (
    answer &&
    (gate.state !== 'resolved' ||
      !gate.resolution ||
      answer.actor?.kind !== 'user' ||
      answer.actor.id !== gate.decidingActorId ||
      gate.decidingActorKind !== 'user' ||
      answer.occurredAt !== gate.decidedAt ||
      answer.outcome !== (gate.resolution === 'granted' ? 'succeeded' : 'denied'))
  )
    return { ...link, incomplete: 'ambiguous' };
  link.gate = {
    approvalRequestId: gate.requestId,
    state: gate.state,
    resolution: gate.resolution,
    ending: gate.ending,
    disposition: gate.disposition,
    ...(answer?.actor ? { answer: { eventId: answer.id, actor: answer.actor } } : {}),
  };
  if (gate.resolution !== 'granted') return event.capabilityCallId ? null : link;
  let executionRequest = requestId;
  if (gate.requesterKind === 'worker') {
    if (!gate.executionCallId || gate.executionCallId !== executionCallIdForGate(gate.requestId))
      return { ...link, incomplete: 'missing' };
    const execution = toolFor(tx, gate.executionCallId, gate);
    if (!execution) return { ...link, incomplete: 'missing' };
    executionRequest = execution.requestId;
  }
  const admissions = actionAdmissions(tx, gate.workspaceId, link, executionRequest);
  if (!admissions.length) {
    if (event.capabilityCallId) return null;
    return gate.disposition === 'approved-executed' ? { ...link, incomplete: 'missing' } : link;
  }
  if (admissions.length !== 1) return { ...link, incomplete: 'ambiguous' };
  const call = findCapabilityCallByIdInTx(tx, admissions[0]!.capability_call_id);
  if (
    !call ||
    (event.capabilityCallId && event.capabilityCallId !== call.call_id) ||
    call.agent_id !== gate.agentId ||
    call.launch_id !== gate.launchId ||
    call.package_snapshot_id !== gate.packageDigest
  )
    return { ...link, incomplete: 'ambiguous' };
  return linkCall(tx, call, link, executionRequest, digest);
}

function linkCall(
  tx: StorageReadTx,
  call: CapabilityCallRow,
  link: ActionLink,
  executionRequest: string,
  digest?: string
): ActionLink {
  const missing = { ...link, incomplete: 'missing' } as const;
  const ambiguous = { ...link, incomplete: 'ambiguous' } as const;
  const admissions = callEvents(tx, call, 'capability.admit');
  const finishes = callEvents(tx, call, 'capability.finish');
  const admit = admissions[0];
  const finish = finishes[0];
  if (!admit || (call.completed_at && !finish)) return missing;
  if (
    admissions.length > 1 ||
    finishes.length > 1 ||
    admit.outcome !== 'unknown' ||
    admit.requestId !== executionRequest ||
    admit.threadId !== link.threadId ||
    admit.turnId !== link.turnId ||
    !isDeepStrictEqual(admit.actor, link.actor) ||
    call.operation !== link.operation ||
    (call.request_id !== null && call.request_id !== executionRequest) ||
    (link.pin &&
      call.capability_id !== `connector.${link.pin.key.entryId}.${link.pin.key.actionId}`)
  )
    return ambiguous;
  const status = CapabilityCallStatusSchema.parse(call.status);
  const open = status === 'running' || status === 'queued';
  if (open !== (call.completed_at === null) || open === !!finish) return ambiguous;
  if (
    finish &&
    !open &&
    (finish.requestId !== executionRequest ||
      !isDeepStrictEqual(admit.actor, finish.actor) ||
      finish.outcome !== capabilityAuditOutcome(status) ||
      finish.errorCode !== call.error_code)
  )
    return ambiguous;
  if (link.gate && status === 'succeeded' && link.gate.disposition !== 'approved-executed')
    return missing;
  const evidence: NonNullable<ActionLink['call']> = {
    capabilityCallId: call.call_id,
    admitEventId: admit.id,
    status,
    errorCode: call.error_code,
    ...(finish ? { finishEventId: finish.id } : {}),
  };
  if (link.operation === 'action.call') {
    if (call.request_id !== executionRequest) return missing;
    if (!call.extensions_json) return missing;
    let proof: ReturnType<typeof storedActionReceipt>;
    try {
      proof = storedActionReceipt(call);
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return { ...link, incomplete: 'unavailable' };
      throw error;
    }
    const { receipt, unverifiedObservation } = proof;
    const { version, bindingRevision, ...key } = receipt.targetKey;
    if (
      key.origin !== 'connector' ||
      key.scope.kind !== 'server' ||
      version === undefined ||
      bindingRevision === undefined
    )
      return missing;
    const pin = { key, version, bindingRevision };
    if (
      !isDeepStrictEqual(receipt.actorRef, link.actor) ||
      (digest && receipt.argumentsDigest !== digest) ||
      (link.pin && !isDeepStrictEqual(link.pin, pin)) ||
      call.capability_id !== `connector.${key.entryId}.${key.actionId}`
    )
      return ambiguous;
    if (status === 'succeeded' && receipt.result === undefined && !receipt.resultOmitted)
      return missing;
    if (status !== 'succeeded' && (receipt.result !== undefined || receipt.resultOmitted))
      return ambiguous;
    if (receipt.resultOmittedReason) evidence.resultOmittedReason = receipt.resultOmittedReason;
    if (unverifiedObservation) link.incomplete = 'unavailable';
    link.pin = pin;
  }
  return { ...link, call: evidence };
}

function actionLink(
  tx: StorageReadTx,
  event: AuditEvent,
  caller: UserStorageCaller
): ActionLink | null {
  try {
    return inspectAction(tx, event, caller);
  } catch (error) {
    // A damaged capture or receipt must not hide independent events on the same page.
    if (error instanceof z.ZodError || error instanceof SyntaxError) return null;
    throw error;
  }
}

function inspectAction(
  tx: StorageReadTx,
  event: AuditEvent,
  caller: UserStorageCaller
): ActionLink | null {
  const { workspaceId, threadId, turnId, requestId, actor } = event;
  if (!workspaceId) return null;
  if (event.action === 'gate.create' || event.action === 'gate.respond') {
    const rows = tx.all<{ request_id: string }>(
      `SELECT request_id FROM pending_requests WHERE workspace_id=? AND thread_id=? AND raising_turn_id=? AND request_item_id=? LIMIT 2`,
      workspaceId,
      threadId,
      turnId,
      event.itemId
    );
    if (rows.length !== 1 || event.resource !== `gate:${rows[0]!.request_id}`) return null;
    const row = selectGateRow(tx, rows[0]!.request_id);
    return row ? linkGate(tx, event, rowToGateRecord(row), caller) : null;
  }
  if (
    (event.action !== 'capability.admit' && event.action !== 'capability.finish') ||
    !event.capabilityCallId ||
    !actor ||
    !requestId
  )
    return null;
  const call = findCapabilityCallByIdInTx(tx, event.capabilityCallId);
  if (
    !call ||
    call.workspace_id !== workspaceId ||
    call.thread_id !== threadId ||
    call.turn_id !== turnId ||
    call.family !== 'mcp' ||
    (call.operation !== 'action.read' && call.operation !== 'action.call') ||
    !call.capability_id.startsWith('connector.')
  )
    return null;
  const representedPerson = responsibleUserIdForActor(actor);
  if (
    !representedPerson ||
    (representedPerson !== caller.userId && !caller.isDeploymentAdministrator)
  )
    return null;
  const operation = call.operation;
  const link = {
    eventId: event.id,
    requestId,
    operation,
    threadId,
    turnId,
    actor,
    representedPerson,
  } as const;
  if (call.agent_id) {
    const executionId = `cap_${requestId}`;
    const gates = tx.all<{ request_id: string }>(
      `SELECT request_id FROM pending_requests WHERE workspace_id=? AND thread_id=? AND raising_turn_id=? AND execution_call_id=? LIMIT 2`,
      workspaceId,
      threadId,
      turnId,
      executionId
    );
    if (gates.length > 1) return { ...link, incomplete: 'ambiguous' };
    if (gates[0]) {
      const row = selectGateRow(tx, gates[0].request_id);
      return row ? linkGate(tx, event, rowToGateRecord(row), caller) : null;
    }
    const tool = findCapabilityCallByIdInTx(tx, executionId);
    const toolAdmissions = tool && callEvents(tx, tool, 'capability.admit');
    if (
      !tool ||
      tool.family !== 'mcp' ||
      !threadId ||
      !turnId ||
      !call.launch_id ||
      !call.package_snapshot_id ||
      actor.kind !== 'agent' ||
      actor.id !== call.agent_id ||
      tool.workspace_id !== workspaceId ||
      tool.thread_id !== threadId ||
      tool.turn_id !== turnId ||
      tool.launch_id !== call.launch_id ||
      tool.agent_id !== call.agent_id ||
      tool.package_snapshot_id !== call.package_snapshot_id ||
      tool.operation !== 'tools/call' ||
      tool.capability_id !== `mcp.openkit-generative.${operation.replace('.', '_')}` ||
      tool.item_id ||
      tool.error_code === 'approval_required' ||
      toolAdmissions?.length !== 1 ||
      toolAdmissions[0]?.outcome !== 'unknown' ||
      !isDeepStrictEqual(toolAdmissions[0].actor, actor)
    )
      return null;
  } else {
    const ids = actionApprovalIds({
      workspaceId,
      requestId,
      operation,
      appId: ACTION_APPROVAL_NAMESPACES.connector,
    });
    const row = selectGateRow(tx, ids.approvalId);
    if (row) return linkGate(tx, event, rowToGateRecord(row), caller);
    if (threadId || turnId || call.launch_id || call.package_snapshot_id || actor.kind === 'agent')
      return { ...link, incomplete: 'missing' };
  }
  const admissions = actionAdmissions(tx, workspaceId, link, requestId);
  if (!admissions.length) return { ...link, incomplete: 'missing' };
  if (admissions.length !== 1 || admissions[0]?.capability_call_id !== call.call_id)
    return { ...link, incomplete: 'ambiguous' };
  return linkCall(tx, call, link, requestId);
}

const pagePosition = z.strictObject({
  filter: z.strictObject({
    turnId: TurnIdSchema.optional(),
    itemId: ItemIdSchema.optional(),
    capabilityCallId: CapabilityCallIdSchema.optional(),
  }),
  after: z.strictObject({ createdAt: z.string(), id: AuditEventIdSchema }).optional(),
  limit: z.int().positive().optional(),
});

export const actionApprovalOperations = defineOwnerStorageOperations('History', {
  /** Only the events that passed the Workspace Audit reader may anchor a link in this snapshot. */
  auditPage: {
    ...shared,
    kind: 'read',
    op: 'history.action.audit-page',
    validateInput: (value: unknown): WorkspaceAuditPageRequest => {
      const { owner, caller } = parseHistoryRequest(value);
      if (owner.kind !== 'workspace') return refuse('invalid_request', 'workspace');
      const { filter, after, limit } = value as WorkspaceAuditPageRequest;
      return { owner, caller, ...pagePosition.parse({ filter, after, limit }) };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as AuditPage,
    handler: ({ tx }: StorageReadContext, input: WorkspaceAuditPageRequest): AuditPage => {
      const page = readPage(tx, {
        ...input,
        dbKey: historyDbKey(input.owner),
        workspaceId: input.owner.workspaceId,
      });
      const actionLinks: ActionLink[] = [];
      if (input.caller.kind === 'user') {
        for (const event of page.events) {
          const link = actionLink(tx, event, input.caller);
          if (link) actionLinks.push(link);
        }
      }
      return { ...page, actionLinks };
    },
  },
  /**
   * Asks a person to approve one Action. It opens a private Thread of that person, so that nobody
   * else reads the proposed values, and leaves there one finished Turn with the request.
   */
  ask: {
    ...shared,
    kind: 'write',
    op: 'history.action.ask',
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: ({ tx }: StorageReadContext, input: AskForActionInput): LifecycleEffect[] => {
      const { approvalId, itemId, turnId } = idsOf(input);
      return selectGateRow(tx, approvalId)
        ? []
        : [
            { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
            ...gateCreationEffects({
              requestId: approvalId,
              requestItemId: itemId,
              blocking: false,
            }),
          ];
    },
    validateInput: (payload: unknown): AskForActionInput => {
      const request = parseCommand(payload);
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId)
        refuse('invalid_request', 'user');
      const { intent, externallyInfluenced, operation } = payload as Partial<AskForActionInput>;
      if (typeof intent !== 'object') return refuse('invalid_request', 'intent');
      if (operation !== undefined && operation !== 'action.call' && operation !== 'action.read') {
        refuse('invalid_request', 'operation');
      }
      return {
        ...request,
        userId,
        appId: text(payload, 'appId'),
        ...(operation !== undefined ? { operation } : {}),
        title: text(payload, 'title'),
        description: text(payload, 'description'),
        serverId: text(payload, 'serverId'),
        canonicalArgumentsJson: text(payload, 'canonicalArgumentsJson'),
        argumentsDigest: text(payload, 'argumentsDigest'),
        ...((payload as Partial<AskForActionInput>).catalogRevision !== undefined
          ? { catalogRevision: text(payload, 'catalogRevision') }
          : {}),
        ...(externallyInfluenced === true ? { externallyInfluenced: true } : {}),
        intent,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as GateRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: AskForActionInput) => idsOf(input).approvalId,
      key: (record: GateRecord) => record.requestId,
      project: (tx: StorageReadTx, input: AskForActionInput) =>
        requireApproval(tx, idsOf(input).approvalId),
    },
    // The approval itself is the record of the request: it holds the call and who asked for it.
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: AskForActionInput): void => {
      const { approvalId, itemId, threadId, turnId } = idsOf(input);
      const other = otherExternalApprovalId({
        workspaceId: input.owner.workspaceId,
        appId: input.appId,
        operation: input.operation,
        requestId: input.requestId,
      });
      if (other && input.operation !== 'action.read') {
        const { gates, call } = externalWriteOwner(
          ctx.tx,
          input.owner.workspaceId,
          input.requestId
        );
        if (gates.length > 1 || call) refuse('recovery_required', 'external-write-already-started');
        if (gates[0]?.request_id === other)
          refuse('idempotency_key_conflict', 'external-action-request');
      } else if (other && selectGateRow(ctx.tx, other)) {
        refuse('idempotency_key_conflict', 'external-action-request');
      }
      if (selectGateRow(ctx.tx, approvalId)) return;
      const { now } = ctx;
      const { owner, title, userId } = input;
      const writer = writerOf(ctx, input);
      createThread(writer, {
        id: threadId,
        owner,
        name: title,
        preview: title,
        status: 'active',
        entryPath: 'conversation',
        threadSource: 'conversation',
        visibility: 'private',
        privateOwnerUserId: userId,
        segment: 0,
        segmentation: DEFAULT_THREAD_SEGMENTATION,
        createdAt: now,
        updatedAt: now,
      });
      const { revision } = createTurn(writer, visibleThread(ctx.tx, input, threadId), {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: input.actor,
          error: null,
          configVersion: null,
          externallyInfluenced:
            input.externallyInfluenced === true || input.ingress === 'remote-mcp',
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: title,
        start: true,
        captureCoverage: null,
      });
      if (input.catalogRevision)
        audit(ctx, input, 'turn.start', threadId, 'Started an external Action approval.', turnId);
      const op = input.operation ?? 'action.call';
      createGateInTx(ctx, {
        requestId: approvalId,
        workspaceId: owner.workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: itemId,
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: userId,
        expectedGeneration: ctx.generation ?? refuse('recovery_required', 'workspace-generation'),
        expectedTurnRevision: revision,
        blocking: false,
        approval: { kind: 'permission', title, description: input.description },
        call: {
          serverId: input.serverId,
          toolName: op,
          catalogRevision: input.catalogRevision,
          canonicalArgumentsJson: input.canonicalArgumentsJson,
          argumentsDigest: input.argumentsDigest,
        },
        governedIntent: input.intent,
      });
      endTurn(writer, turnId, { outcome: 'completed' });
    },
  },
  /** Finds the approval that one key asked for, whoever asked. Only Core reads it like this. */
  find: {
    ...shared,
    kind: 'read',
    op: 'history.action.find-approval',
    authorize: (_ctx: StorageReadContext, { caller }: HistoryRequest) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      approvalId: text(payload, 'approvalId'),
      ...((payload as { otherApprovalId?: string }).otherApprovalId
        ? { otherApprovalId: text(payload, 'otherApprovalId') }
        : {}),
      ...((payload as { requestId?: string }).requestId !== undefined
        ? { requestId: text(payload, 'requestId') }
        : {}),
    }),
    validateOutput: (value: unknown) => value as ActionGate | null,
    handler: (
      { tx }: StorageReadContext,
      input: {
        readonly approvalId: string;
        readonly requestId?: string;
        readonly otherApprovalId?: string;
      }
    ): ActionGate | null => {
      const own = selectGateRow(tx, input.approvalId);
      const other = input.otherApprovalId ? selectGateRow(tx, input.otherApprovalId) : null;
      if (own && other) refuse('recovery_required', 'contradictory-external-action-gates');
      const row = own ?? other;
      if (!row) return null;
      const gate: ActionGate = rowToGateRecord(row);
      if (gate.requesterKind === 'worker') {
        const worker = originalWorkerRequest(tx, gate);
        return worker ? { ...gate, workerRequestId: worker.requestId } : null;
      }
      // This identifies the signing session; only fresh admission can authorize it.
      if (input.requestId && gate.catalogRevision) {
        const rows = tx.all(
          `SELECT * FROM audit_events WHERE workspace_id=? AND thread_id=? AND turn_id=? AND request_id=? AND action='turn.start' AND category='command' AND outcome='succeeded' LIMIT 2`,
          gate.workspaceId,
          gate.threadId,
          gate.raisingTurnId,
          input.requestId
        );
        if (rows.length === 1) {
          const event = auditEventFromRow(rows[0]);
          if (
            event.actor?.kind === 'user' &&
            event.actor.id === gate.responsibleUserId &&
            event.resource === `turn:${gate.raisingTurnId}`
          )
            gate.requesterAuthentication = event.authentication;
        }
      }
      if (
        gate.governedIntent?.operation !== 'action.read' ||
        gate.disposition !== 'approved-executed' ||
        !row.held_result_json
      )
        return gate;
      return { ...gate, readResult: ReadResult.parse(JSON.parse(row.held_result_json)) };
    },
  },
});
