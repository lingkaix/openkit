import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type AppApproval,
  AppApprovalSchema,
  ConnectorApprovalSchema,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { canonicalJsonText, responsibleUserIdForActor } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { LightAppAdmittedSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { findActionReceiptOffMain } from '../capability/usage-ledger.js';
import { prepareConnectorCall } from '../catalog/connector-compiler.js';
import {
  ACTION_APPROVAL_NAMESPACES,
  ActionIntentSchema,
  type ActionKey,
  actionApprovalIds,
  actionApprovalOperations,
  otherExternalApprovalId,
} from '../history/action-approval-operations.js';
import { type CapturedCall, changedNothing } from '../history/approved-commands.js';
import type { GateRecord } from '../history/gate.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import type { AdmittedOperationContext, ApprovalRequirement } from '../operation-contract.js';
import { ActionLoginRequiredError, OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { requireMcpToolArguments } from '../runtime/team-tools.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { sessionApprovalBinding } from '../vault/vault-port.js';
import { decideAction } from './action-decision.js';
import { type ActionDescription, describeAction } from './action-descriptions.js';
import { lightAppRoot, readVerifiedAppDefinitionSchema } from './app-db.js';
import type { ActionCall } from './app-operations.js';
import {
  callLightAppAction,
  checkLightAppAction,
  currentLightAppActions,
  findActionResult,
  lightAppAccess,
} from './commands.js';
import {
  type ExternalActionRuntime,
  executeConnectorActionRead,
  executeConnectorActionWrite,
  executeMcpActionRead,
  executeMcpActionWrite,
  externalTarget,
  findPinnedConnectorAction,
  findPinnedMcpAction,
  isPersonActionCaller,
  isWorkerConnectorActionCaller,
  previewExternalAction,
} from './external-actions.js';

type CallInput = OperationInput<'action.call'>;
type CallOutput = OperationOutput<'action.call'>;
type ReadInput = OperationInput<'action.read'>;
type ReadOutput = OperationOutput<'action.read'>;
type Operation = 'action.call' | 'action.read';
const ACTION_SERVER = 'openkit-actions';

type Intent = ReturnType<typeof ActionIntentSchema.parse>;
function readGovernedIntent(value: unknown, origin: CallInput['key']['origin']) {
  const parsed = ActionIntentSchema.parse(value);
  if (
    (parsed.operation === 'action.read' || origin === 'app') &&
    !parsed.requirement.conditions.length
  )
    throw new OperationError(
      'invalid_approval',
      'This Action approval requires at least one Policy condition.',
      409
    );
  return parsed;
}
export const isActionApproval = ({ serverId, governedIntent }: GateRecord): boolean =>
  serverId === ACTION_SERVER &&
  (governedIntent?.operation === 'action.call' || governedIntent?.operation === 'action.read');
export const actionNotFound = () =>
  new OperationError(
    'not_found',
    'Action not found. Search again for the Actions that you may call now.',
    404
  );
export function asUnknownAction(error: unknown): never {
  throw error instanceof OperationError && error.code === 'not_found' ? actionNotFound() : error;
}
const conflict = () =>
  new OperationError(
    'idempotency_key_conflict',
    'This requestId was already used for another call.',
    409
  );
const recoveryDetails = [
  'recovery_required',
  'The original write cannot be proved. Inspect the external system before making a new request.',
  409,
] as const;
const recovery = () => new OperationError(...recoveryDetails);
const stale = () =>
  new OperationError(
    'policy_changed',
    'The authority or target of this Action changed. Review it again with a new requestId.',
    409
  );

function quoted(words: string, longest: number): string {
  const line = words
    .replace(/[\s\p{C}]+/gu, ' ')
    .replace(/["\u201c-\u201f\u00ab\u00bb]/gu, "'")
    .trim();
  const characters = [...line];
  return `"${characters.length > longest ? `${characters.slice(0, longest).join('')}…` : line}"`;
}
export const actionApprovalWords = (appTitle: string, actionId: string, purpose: string) => ({
  title: `Run the Action ${actionId} of the App ${quoted(appTitle, 80)}`,
  description: `An agent asks to run this Action once, with exactly the values of this request. The App describes it as ${quoted(purpose, 512)}`,
});
export const mcpActionApprovalWords = (serverId: string, toolName: string, purpose: string) => ({
  title: `Run the tool ${quoted(toolName, 80)} on the external server ${quoted(serverId, 80)}`,
  description: `An agent asks to run ${quoted(toolName, 80)} on the external server ${quoted(serverId, 80)} once, with exactly the values of this request. OpenKit cannot undo this change. The server describes it as ${quoted(purpose, 512)}`,
});
export const connectorActionApprovalWords = (input: {
  entryId: string;
  actionId: string;
  purpose: string;
  effect?: 'read' | 'write';
}) => {
  const read = input.effect === 'read';
  const note = read
    ? 'Policy requires approval before contacting this external system.'
    : 'OpenKit cannot undo this change.';
  return {
    title: `${read ? 'Read' : 'Run'} Action ${quoted(input.actionId, 80)} on connector ${quoted(input.entryId, 80)}`,
    description: `An agent asks to ${read ? 'read via' : 'run'} ${quoted(input.actionId, 80)} on connector ${quoted(input.entryId, 80)} once, with exactly the values of this request. ${note} The connector describes it as ${quoted(input.purpose, 512)}`,
  };
};

function appCall({
  key,
  workspaceId,
  requestId,
  version,
  bindingRevision,
  arguments: data,
}: CallInput): ActionCall {
  if (key.origin !== 'app') throw actionNotFound();
  return {
    workspaceId,
    appId: key.appId,
    requestId,
    actionId: key.actionId,
    version,
    schemaRevision: bindingRevision,
    data,
  };
}
function approvalKeyFor(
  { workspaceId, key, requestId }: CallInput,
  operation: Operation = 'action.call'
): ActionKey {
  return {
    workspaceId,
    requestId,
    operation,
    appId: key.origin === 'app' ? key.appId : ACTION_APPROVAL_NAMESPACES[key.origin],
  };
}
const APP_ACTION_CONSEQUENCE = 'Runs this Action once with exactly the values of this request.';

async function previewAppActionApproval(
  dataRoot: string,
  gate: GateRecord,
  captured: CallInput
): Promise<AppApproval | null> {
  if (captured.key.origin !== 'app') return null;
  const appKey = captured.key;
  if (!z.string().uuid().safeParse(appKey.appId).success) return null;
  const worker = gate.serverId === 'openkit-generative';
  if (worker && gate.toolName !== 'action_call') return null;
  if (!worker && (gate.serverId !== ACTION_SERVER || gate.toolName !== 'action.call')) {
    return null;
  }
  if (captured.workspaceId !== undefined && captured.workspaceId !== gate.workspaceId) {
    return null;
  }
  if (!worker && captured.workspaceId !== gate.workspaceId) return null;

  let actor: AppApproval['actor'];
  let requestId: string;
  let requiredApprover: AppApproval['requiredApprover'];
  if (worker) {
    if (!gate.agentId || !gate.launchId || !gate.packageDigest || !gate.raisingTurnId) {
      return null;
    }
    const original = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, gate.workspaceId, { access: 'read' }),
      actionApprovalOperations.ops.find,
      {
        owner: { kind: 'workspace', workspaceId: gate.workspaceId },
        caller: CORE_CALLER,
        approvalId: gate.requestId,
      }
    );
    if (
      !original?.workerRequestId ||
      original.argumentsDigest !== gate.argumentsDigest ||
      original.catalogRevision !== gate.catalogRevision
    ) {
      return null;
    }
    requestId = original.workerRequestId;
    actor = { kind: 'agent', id: gate.agentId, responsibleUserId: gate.responsibleUserId };
    requiredApprover = {
      kind: 'responsible-person-or-admin',
      responsibleUserId: gate.responsibleUserId,
    };
  } else {
    let intent: Intent;
    try {
      intent = readGovernedIntent(gate.governedIntent, 'app');
    } catch {
      return null;
    }
    const ids = actionApprovalIds(approvalKeyFor(captured, 'action.call'));
    if (
      intent.operation !== 'action.call' ||
      ids.approvalId !== gate.requestId ||
      ids.threadId !== gate.threadId ||
      ids.turnId !== gate.raisingTurnId ||
      intent.requester.credential.userId !== gate.responsibleUserId ||
      responsibleUserIdForActor(intent.requester.actorRef) !== gate.responsibleUserId
    ) {
      return null;
    }
    actor = intent.requester.actorRef;
    requestId = captured.requestId;
    requiredApprover = {
      kind: 'responsible-person',
      responsibleUserId: gate.responsibleUserId,
    };
  }

  let schema: LightAppAdmittedSchema;
  try {
    schema = readVerifiedAppDefinitionSchema(
      lightAppRoot(dataRoot, gate.workspaceId, appKey.appId),
      captured.version
    );
  } catch {
    return null;
  }
  if (schema.appId !== appKey.appId || schema.schemaRevision !== captured.bindingRevision) {
    return null;
  }
  const exportedAction = schema.exports?.find((item) => item.id === appKey.actionId);
  if (!exportedAction) return null;

  const parsed = AppApprovalSchema.safeParse({
    key: appKey,
    version: captured.version,
    bindingRevision: captured.bindingRevision,
    requestId,
    turnId: gate.raisingTurnId,
    actor,
    representedPerson: gate.responsibleUserId,
    requiredApprover,
    effect: 'write',
    appTitle: schema.title,
    purpose: exportedAction.purpose,
    arguments: captured.arguments,
    consequence: APP_ACTION_CONSEQUENCE,
  });
  return parsed.success ? parsed.data : null;
}

/** Authorized detail only. The public request and the Worker Tool have distinct capture owners. */
export async function previewActionApproval(dataRoot: string, gate: GateRecord) {
  const { serverId, toolName, canonicalArgumentsJson, argumentsDigest, workspaceId } = gate;
  if (!canonicalArgumentsJson) return null;
  const captured = JSON.parse(canonicalArgumentsJson) as CallInput;
  if (
    canonicalJsonText(captured) !== canonicalArgumentsJson ||
    sha256CanonicalJson(captured) !== argumentsDigest
  )
    return null;
  const plain = { serverId, toolName, argumentsDigest, arguments: captured };
  if (captured.key.origin === 'app') {
    const action = await previewAppActionApproval(dataRoot, gate, captured);
    return action ? { detail: plain, action } : { detail: plain };
  }
  if (!gate.catalogRevision) return null;
  const worker = serverId === 'openkit-generative';
  const operation = worker
    ? toolName === 'action_read'
      ? 'action.read'
      : 'action.call'
    : toolName;
  if (operation !== 'action.read' && operation !== 'action.call') return null;
  const effect = operation === 'action.read' ? 'read' : 'write';
  const input = { ...captured, workspaceId };
  let actor:
    | Intent['requester']['actorRef']
    | { agentId: string; turnId: string; launchId: string };
  let binding: Intent['binding'];
  let requestId = input.requestId;
  if (worker) {
    if (
      !gate.agentId ||
      !gate.launchId ||
      !gate.packageDigest ||
      !gate.raisingTurnId ||
      captured.key.origin !== 'connector'
    )
      return null;
    const original = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      actionApprovalOperations.ops.find,
      { owner: { kind: 'workspace', workspaceId }, caller: CORE_CALLER, approvalId: gate.requestId }
    );
    if (
      !original?.workerRequestId ||
      original.argumentsDigest !== argumentsDigest ||
      original.catalogRevision !== gate.catalogRevision
    )
      return null;
    requestId = original.workerRequestId;
    actor = { agentId: gate.agentId, turnId: gate.raisingTurnId, launchId: gate.launchId };
  } else {
    const intent = readGovernedIntent(gate.governedIntent, input.key.origin);
    binding = intent.binding;
    const ids = actionApprovalIds(approvalKeyFor(input, operation));
    if (
      intent.operation !== operation ||
      !binding ||
      captured.workspaceId !== workspaceId ||
      ids.approvalId !== gate.requestId ||
      ids.threadId !== gate.threadId ||
      ids.turnId !== gate.raisingTurnId ||
      intent.requester.credential.userId !== gate.responsibleUserId ||
      responsibleUserIdForActor(intent.requester.actorRef) !== gate.responsibleUserId ||
      binding.version !== input.version ||
      binding.bindingRevision !== input.bindingRevision
    )
      return null;
    actor = intent.requester.actorRef;
    if (intent.requester.credential.kind === 'session') {
      const original = await getCoreStorageClient(dataRoot).read(
        await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
        actionApprovalOperations.ops.find,
        {
          owner: { kind: 'workspace', workspaceId },
          caller: CORE_CALLER,
          approvalId: gate.requestId,
          requestId: input.requestId,
        }
      );
      if (
        original?.requesterAuthentication?.credentialKind !== 'session' ||
        !original.requesterAuthentication.credentialId
      )
        return null;
    }
  }
  const destination = await previewExternalAction(dataRoot, input, effect, worker);
  if (
    !destination ||
    (binding &&
      (binding.endpoint !== destination.endpoint ||
        (binding.accountId !== null && binding.accountId !== destination.accountId)))
  )
    return null;
  const representedPerson = gate.responsibleUserId;
  const consequence =
    effect === 'write'
      ? 'OpenKit cannot undo this change.'
      : 'The destination receives the supplied values.';
  const detail = { ...plain, actor, representedPerson, effect, destination, consequence };
  if (!('constants' in destination)) return { detail };
  return {
    detail,
    action: ConnectorApprovalSchema.parse({
      requestId,
      turnId: gate.raisingTurnId,
      actor: worker
        ? { kind: 'agent', id: gate.agentId, responsibleUserId: representedPerson }
        : actor,
      representedPerson,
      requiredApprover: {
        kind: 'responsible-person-or-admin',
        responsibleUserId: representedPerson,
      },
      key: input.key,
      version: input.version,
      bindingRevision: input.bindingRevision,
      effect,
      accountId: destination.accountId,
      endpoint: destination.endpoint,
      url: destination.url,
      method: destination.method,
      targets: destination.targets,
      constants: destination.constants,
      arguments: input.arguments,
      conditionalWrite: destination.conditionalWrite,
      consequence,
    }),
  };
}

async function findNamedAction(
  dataRoot: string,
  { workspaceId, key, version, bindingRevision }: OperationInput<'action.describe'>,
  context: AdmittedOperationContext
): Promise<{ appTitle: string; description: ActionDescription }> {
  if (key.origin !== 'app') throw actionNotFound();
  for await (const actions of currentLightAppActions(
    lightAppAccess(dataRoot, workspaceId, context),
    key.appId
  )) {
    for (const action of actions) {
      if (
        action.id !== key.actionId ||
        action.definitionVersion !== version ||
        action.schemaRevision !== bindingRevision
      )
        continue;
      const description = describeAction(action);
      if (description) return { appTitle: action.appTitle, description };
    }
  }
  throw actionNotFound();
}
export const describeNamedAction = async (
  dataRoot: string,
  input: OperationInput<'action.describe'>,
  context: AdmittedOperationContext
): Promise<ActionDescription> => (await findNamedAction(dataRoot, input, context)).description;
function underRequirement(
  context: AdmittedOperationContext,
  expected: ApprovalRequirement | undefined
): AdmittedOperationContext {
  return {
    ...context,
    recheckAdmission: async () => {
      await context.recheckAdmission?.();
      if (!isDeepStrictEqual(context.approvalRequirement, expected)) throw stale();
    },
  };
}
function withoutResult(approval: GateRecord): OperationError {
  const { requestId: approvalRequestId, workspaceId, threadId, raisingTurnId: turnId } = approval;
  const details = { approvalRequestId, workspaceId, threadId, turnId };
  const because = (code: string, message: string, reason?: string | null) =>
    new OperationError(code, message, 409, { details: reason ? { ...details, reason } : details });
  if (approval.state === 'pending')
    return because(
      'approval_required',
      approval.governedIntent?.binding
        ? 'A person must approve this call. Inspect the original request in the Workspace. Do not send it again.'
        : 'A person has to approve this call in OpenKit, which then runs it once. Tell the person. Send the same call again to read what became of it.'
    );
  if (approval.resolution === 'granted' && approval.disposition === null)
    return because(
      'approval_running',
      approval.governedIntent?.binding
        ? 'The approved call has no confirmed outcome. Inspect the original request in the Workspace. Do not send it again.'
        : 'OpenKit started the approved call and has no end of it yet. Send the same call again to read it. If this does not change, inspect the target before sending a new call.'
    );
  const reason = approval.dispositionReason ?? approval.invalidatingEvent;
  return approval.disposition === 'outcome-unknown' || approval.disposition === 'approved-executed'
    ? because(
        'outcome_unknown',
        'It is not known how the approved call ended. Inspect the target before sending a new call.',
        reason
      )
    : because(
        'action_not_run',
        'The call did not run and never will. A new call needs a new requestId.',
        reason
      );
}

export type ActionCalls = ReturnType<typeof createActionCalls>;

/** A resolved catalog entry and its current Policy decision are one proposal. No credential is opened here. */
async function proposal(
  runtime: ExternalActionRuntime,
  input: CallInput,
  operation: Operation,
  context: AdmittedOperationContext,
  reviewed?: Intent['binding']
) {
  const { key, workspaceId, version, bindingRevision } = input;
  const resolved =
    key.origin === 'connector'
      ? await findPinnedConnectorAction(runtime, { ...input, key }, context)
      : key.origin === 'mcp'
        ? await findPinnedMcpAction(runtime, { ...input, key }, context)
        : null;
  const effect = operation === 'action.read' ? 'read' : 'write';
  if (!resolved || resolved.description.effect !== effect) throw actionNotFound();
  const target = externalTarget(workspaceId, resolved, context);
  const decision = await decideAction(
    context,
    target,
    effect === 'read' ? 'action.read' : 'action.execute'
  );
  const requirement = decision.approvalRequirement && {
    policyWrites: decision.approvalRequirement.policyWrites,
    conditions: decision.approvalRequirement.conditions,
  };
  const endpoint = 'pin' in resolved ? resolved.pin.connection.endpoint : resolved.endpoint;
  const identity = { version, bindingRevision, endpoint, accountId: target.accountId ?? null };
  if (reviewed) {
    const { credentialVersions, ...original } = reviewed;
    if (
      !isDeepStrictEqual(original, identity) ||
      credentialVersions.length !== resolved.credentials.length
    )
      throw stale();
  }
  const binding = {
    ...identity,
    credentialVersions: resolved.credentials.map((slot, index) => {
      const pin = sessionApprovalBinding(
        slot,
        slot.secretVersion,
        reviewed?.credentialVersions[index]
      );
      if (!pin) throw stale();
      return pin;
    }),
  };
  // Neither supported binding supplies an interactive selection. The connection hash and
  // single-credential fact therefore retain the exact inspected versions used by Policy.
  const facts = decision.invalidatingFacts;
  const words =
    'pin' in resolved
      ? connectorActionApprovalWords({
          entryId: resolved.pin.key.entryId,
          actionId: target.actionId,
          purpose: resolved.description.purpose,
          effect,
        })
      : effect === 'read'
        ? {
            title: `Read ${quoted(target.actionId, 80)} on ${quoted(resolved.serverId, 80)}`,
            description: 'Policy requires approval before contacting this external system.',
          }
        : mcpActionApprovalWords(resolved.serverId, target.actionId, resolved.description.purpose);
  return { resolved, requirement, binding, words, decision, facts };
}
function validateArguments({ resolved }: Awaited<ReturnType<typeof proposal>>, input: CallInput) {
  try {
    if ('tool' in resolved)
      requireMcpToolArguments(resolved.tool.definition.inputSchema, input.arguments);
    else prepareConnectorCall(resolved.pin, input.arguments);
  } catch (error) {
    throw new OperationError('validation_failed', 'Invalid Action arguments.', 400, {
      cause: error,
    });
  }
}

export function createActionCalls(
  owner: OperationAdmissionOwner,
  externalRuntime?: Omit<ExternalActionRuntime, 'dataRoot'>
) {
  const { dataRoot } = owner;
  const runtime: ExternalActionRuntime = { ...externalRuntime, dataRoot };
  const activeWrites = new Set<string>();
  const accessOf = ({ workspaceId }: ActionCall, context: AdmittedOperationContext) =>
    lightAppAccess(dataRoot, workspaceId, context);
  const calls = new Map<string, Promise<unknown>>();
  async function inTurn<T>(
    { workspaceId, appId, requestId, operation }: ActionKey,
    run: () => Promise<T>
  ): Promise<T> {
    const id = JSON.stringify([
      workspaceId,
      appId.startsWith('origin:') ? null : appId,
      operation,
      requestId,
    ]);
    const result = (calls.get(id) ?? Promise.resolve()).then(run, run);
    calls.set(id, result);
    try {
      return await result;
    } finally {
      if (calls.get(id) === result) calls.delete(id);
    }
  }
  async function findApproval(key: ActionKey) {
    const { workspaceId } = key;
    const otherApprovalId = otherExternalApprovalId(key);
    return await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      actionApprovalOperations.ops.find,
      {
        owner: { kind: 'workspace', workspaceId },
        caller: CORE_CALLER,
        approvalId: actionApprovalIds(key).approvalId,
        ...(otherApprovalId ? { otherApprovalId } : {}),
        requestId: key.requestId,
      }
    );
  }
  async function ask(
    input: CallInput,
    operation: Operation,
    words: ReturnType<typeof actionApprovalWords>,
    context: AdmittedOperationContext,
    requirement: ApprovalRequirement,
    binding?: Intent['binding'],
    catalogRevision?: string
  ): Promise<GateRecord> {
    if (context.kind !== 'public')
      throw new OperationError(
        'approval_unavailable',
        'Only the original person can request this approval.',
        403
      );
    const { sessionId: _session, selfMemoryAccess: _memory, ...credential } = context.actor;
    const intent = readGovernedIntent(
      {
        operation,
        requester: { actorRef: context.actorRef, credential },
        requirement,
        ...(binding ? { binding } : {}),
      },
      input.key.origin
    );
    const { workspaceId, appId, requestId } = approvalKeyFor(input, operation);
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'write',
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    const { value } = await getCoreStorageClient(dataRoot).write(
      target,
      actionApprovalOperations.ops.ask,
      {
        owner: { kind: 'workspace', workspaceId },
        caller: context.caller,
        contentRoot: contentMount(dataRoot, { kind: 'workspace', workspaceId }).root,
        requestId,
        operation,
        actor: context.actorRef,
        authentication: context.authentication ?? null,
        ingress: context.ingress,
        userId: credential.userId,
        appId,
        ...words,
        serverId: ACTION_SERVER,
        catalogRevision,
        canonicalArgumentsJson: canonicalJsonText(input),
        argumentsDigest: sha256CanonicalJson(input),
        ...(input.key.origin === 'app' ? {} : { externallyInfluenced: true }),
        intent,
      },
      { signal: context.signal }
    );
    return value;
  }
  function sameRequest(approval: GateRecord, input: CallInput, context: AdmittedOperationContext) {
    const intent = readGovernedIntent(approval.governedIntent, input.key.origin);
    if (
      approval.canonicalArgumentsJson !== canonicalJsonText(input) ||
      !isDeepStrictEqual(intent.requester.actorRef, context.actorRef)
    )
      throw conflict();
    return intent;
  }
  async function callApp(
    input: CallInput,
    context: AdmittedOperationContext,
    approved?: Intent
  ): Promise<CallOutput> {
    const named = appCall(input);
    const requirement = approved?.requirement ?? context.approvalRequirement;
    const current = underRequirement(context, requirement);
    const access = accessOf(named, current);
    if (approved) return { result: await callLightAppAction(access, current, named) };
    const earlier = await findActionResult(access, context, named);
    if (earlier) return { result: earlier };
    let gate = await findApproval(approvalKeyFor(input));
    if (!gate) {
      const { appTitle, description } = await findNamedAction(dataRoot, input, current);
      if (!requirement) return { result: await callLightAppAction(access, current, named) };
      await checkLightAppAction(access, named);
      gate = await ask(
        input,
        'action.call',
        actionApprovalWords(appTitle, named.actionId, description.purpose),
        current,
        requirement
      );
    }
    sameRequest(gate, input, context);
    if (gate.disposition === 'approved-executed' || gate.disposition === 'outcome-unknown') {
      const result = await findActionResult(access, context, named);
      if (result) return { result };
    }
    throw withoutResult(gate);
  }

  async function receipt(
    input: CallInput,
    context: AdmittedOperationContext
  ): Promise<CallOutput | null> {
    const found = await findActionReceiptOffMain(
      { scope: 'workspace', dataRoot, workspaceId: input.workspaceId },
      input.requestId
    );
    if (!found) return null;
    const { receipt, status, callId } = found;
    // A-PRT-106 takes precedence over a mismatch, including a change of origin.
    const running =
      status === 'running' &&
      activeWrites.has(JSON.stringify([input.workspaceId, input.requestId]));
    if (!running && status !== 'succeeded' && status !== 'failed' && status !== 'denied')
      throw recovery();
    if (status === 'succeeded' && receipt.result === undefined && !receipt.resultOmitted)
      throw recovery();
    const { version, bindingRevision, ...key } = receipt.targetKey;
    const gate = await findApproval(approvalKeyFor(input));
    if (gate) {
      if (
        !gate.canonicalArgumentsJson ||
        gate.resolution !== 'granted' ||
        gate.toolName !== 'action.call' ||
        gate.serverId !== ACTION_SERVER ||
        (status === 'succeeded' && gate.disposition !== 'approved-executed') ||
        (running && gate.claim !== 'claimed') ||
        gate.disposition === 'outcome-unknown'
      )
        throw recovery();
      const original = JSON.parse(gate.canonicalArgumentsJson) as CallInput;
      const requester = gate.governedIntent?.requester as Intent['requester'] | undefined;
      if (
        gate.argumentsDigest !== sha256CanonicalJson(original) ||
        original.requestId !== input.requestId ||
        original.workspaceId !== input.workspaceId ||
        gate.requestId !== actionApprovalIds(approvalKeyFor(original)).approvalId ||
        !isDeepStrictEqual(key, original.key) ||
        !isDeepStrictEqual(receipt.actorRef, requester?.actorRef) ||
        gate.responsibleUserId !== requester?.credential?.userId ||
        receipt.argumentsDigest !== `sha256:${sha256CanonicalJson(original.arguments)}` ||
        (version === undefined
          ? !!gate.catalogRevision || !!gate.governedIntent?.binding
          : version !== original.version || bindingRevision !== original.bindingRevision)
      )
        throw recovery();
      if (gate.canonicalArgumentsJson !== canonicalJsonText(input)) throw conflict();
    } else if (version === undefined) {
      // Pre-pin MCP results cannot prove equality without the original approval.
      throw conflict();
    }
    if (
      !isDeepStrictEqual(key, input.key) ||
      !isDeepStrictEqual(receipt.actorRef, context.actorRef) ||
      receipt.argumentsDigest !== `sha256:${sha256CanonicalJson(input.arguments)}` ||
      (version !== undefined &&
        (version !== input.version || bindingRevision !== input.bindingRevision))
    )
      throw conflict();
    const details = {
      capabilityCallId: callId,
      ...(found.errorCode ? { reason: found.errorCode } : {}),
    };
    if (running)
      throw new OperationError(
        'approval_running',
        'The call has no confirmed outcome. Inspect the original request in the Workspace. Do not send it again.',
        409,
        { details }
      );
    if (status === 'failed' && found.errorCode === 'precondition_failed')
      throw new OperationError(
        'precondition_failed',
        'The destination rejected the original precondition.',
        409,
        { details }
      );
    if (status === 'failed' || status === 'denied')
      throw new OperationError(
        'action_not_run',
        'The call did not run and never will. A new call needs a new requestId.',
        409,
        { details }
      );
    const live = await proposal(runtime, input, 'action.call', context);
    if (live.resolved.loginRequired) throw new ActionLoginRequiredError('unknown');
    return receipt.resultOmitted
      ? {
          result: null,
          externallyInfluenced: true,
          resultOmitted: true,
          resultOmittedReason: 'result_too_large',
        }
      : { result: receipt.result ?? null, externallyInfluenced: true };
  }

  /** Both approval resumption and direct invocation pass the same last check before contact. */
  async function external(
    input: CallInput,
    operation: Operation,
    context: AdmittedOperationContext,
    approved?: GateRecord,
    identified = true,
    onWriteRecorded?: () => void
  ): Promise<CallOutput | ReadOutput> {
    const { key } = input;
    if (
      key.origin === 'app' ||
      (!isPersonActionCaller(context) &&
        !(key.origin === 'connector' && isWorkerConnectorActionCaller(context)))
    )
      throw actionNotFound();
    if (operation === 'action.call' && !context.checkAction && key.origin === 'mcp')
      throw new OperationError(
        'internal_error',
        'Admission did not supply an approval decision for this external MCP write.',
        500
      );
    if (operation === 'action.call') {
      const stored = await receipt(input, context);
      if (stored) return stored;
    }
    const gate =
      !approved && identified && context.kind === 'public'
        ? await findApproval(approvalKeyFor(input, operation))
        : null;
    // A finished or uncertain approval without its write receipt is not an unused key.
    if (
      operation === 'action.call' &&
      (gate?.disposition === 'outcome-unknown' || gate?.disposition === 'approved-executed')
    )
      throw recovery();
    const captured = gate ?? approved;
    const previous = captured ? sameRequest(captured, input, context) : undefined;
    // A refused or failed request stays terminal even if its target no longer exists.
    if (gate && gate.state !== 'pending' && gate.disposition !== 'approved-executed')
      throw withoutResult(gate);
    const first = await proposal(runtime, input, operation, context, previous?.binding);
    const { binding, requirement, decision, words, facts } = first;
    const catalogRevision = `sha256:${sha256CanonicalJson({ operation, input, subject: decision.decisionEvidence.subject, facts, requirement })}`;
    if (
      previous &&
      (!previous.binding ||
        captured?.catalogRevision !== catalogRevision ||
        !isDeepStrictEqual(previous.requirement, requirement))
    )
      throw stale();
    if (first.resolved.loginRequired && context.kind !== 'worker')
      throw new ActionLoginRequiredError('failed');
    if (gate) {
      if (
        operation === 'action.read' &&
        gate.disposition === 'approved-executed' &&
        gate.readResult
      )
        return gate.readResult;
      throw withoutResult(gate);
    }
    validateArguments(first, input);
    const reviewWorker = (loginRequired?: boolean) => {
      if (context.kind !== 'worker' || !context.reviewAction) throw actionNotFound();
      const { requestId: _transport, ...effect } = input;
      return context.reviewAction({
        digest: sha256CanonicalJson({
          operation,
          effect,
          actor: context.actorRef,
          lineage: context.lineage,
          binding,
          requirement,
          facts,
          subject: decision.decisionEvidence.subject,
        }),
        required: !!requirement,
        ...(loginRequired ? { loginRequired: true as const } : {}),
        words,
      });
    };
    let writeRecorded = false;
    // An adapter may reduce an admission refusal to a generic denial. Keep only our own stop.
    let loginStopped = false;
    const checkCurrent = async () => {
      context.signal?.throwIfAborted();
      const live = await proposal(runtime, input, operation, context, binding);
      if (
        !isDeepStrictEqual(live.facts, facts) ||
        !isDeepStrictEqual(
          live.decision.decisionEvidence.subject,
          decision.decisionEvidence.subject
        ) ||
        !isDeepStrictEqual(live.requirement, requirement) ||
        live.decision.decisionEvidence.matchedExceptionStatementId !==
          decision.decisionEvidence.matchedExceptionStatementId
      )
        throw stale();
      if (live.resolved.loginRequired) {
        if (context.kind === 'worker') await reviewWorker(true);
        loginStopped = true;
        throw new ActionLoginRequiredError(writeRecorded ? 'unknown' : 'failed');
      }
    };
    const current = {
      ...context,
      recheckAdmission: async () => {
        try {
          await checkCurrent();
        } catch (error) {
          // Withholding a recorded write cannot turn its winning receipt into a failed call.
          if (writeRecorded && !(error instanceof ActionLoginRequiredError))
            throw new OperationError(...recoveryDetails, { cause: error });
          throw error;
        }
      },
    };
    let approvalId = approved?.requestId;
    if (context.kind === 'worker') {
      approvalId = await reviewWorker(first.resolved.loginRequired);
      if (first.resolved.loginRequired) throw new ActionLoginRequiredError('failed');
    } else if (!approved && requirement) {
      if (!identified)
        throw new OperationError(
          'invalid_request',
          'Provide a requestId for a read that requires approval.',
          400
        );
      const asked = await ask(
        input,
        operation,
        words,
        current,
        requirement,
        binding,
        catalogRevision
      );
      sameRequest(asked, input, context);
      if (asked.catalogRevision !== catalogRevision) throw stale();
      throw withoutResult(asked);
    }
    const lineage = context.kind === 'worker' ? context.lineage : null;
    const evidence = {
      operation,
      effect: first.resolved.description.effect,
      key,
      version: input.version,
      bindingRevision: input.bindingRevision,
      approvalId: approvalId ?? null,
      representedPerson:
        context.actorRef.kind === 'user' ? context.actorRef.id : context.actorRef.responsibleUserId,
    };
    // Only declaration field names belong in Audit. The values stay in authorized detail.
    const targetKeys = 'pin' in first.resolved ? first.resolved.pin.action.targets : [];
    const summary = canonicalJsonText({ ...evidence, targetKeys });
    const audited = {
      ...current,
      actionAudit: {
        summary: Buffer.byteLength(summary) <= 2048 ? summary : canonicalJsonText(evidence),
        threadId: approved?.threadId ?? lineage?.threadId ?? null,
        turnId: approved?.raisingTurnId ?? lineage?.turnId ?? null,
        ...(identified && operation === 'action.read' ? { commandRequestId: input.requestId } : {}),
        onWriteRecorded: () => {
          writeRecorded = true;
          onWriteRecorded?.();
        },
      },
    };
    await current.recheckAdmission();
    const result = await (operation === 'action.read'
      ? key.origin === 'mcp'
        ? executeMcpActionRead(runtime, { ...input, key }, audited)
        : executeConnectorActionRead(runtime, { ...input, key }, audited)
      : key.origin === 'mcp'
        ? executeMcpActionWrite(
            runtime,
            { ...input, key },
            audited,
            activeWrites,
            approved?.requestId
          )
        : executeConnectorActionWrite(
            runtime,
            { ...input, key },
            audited,
            activeWrites,
            approved?.requestId
          )
    ).catch(async (error: unknown) => {
      if (!loginStopped && !(error instanceof ActionLoginRequiredError)) throw error;
      // A wrapped refusal during discovery still precedes the write. Only the Action's
      // dispatch decision can establish an uncertain effect after a local stop.
      const unknown =
        operation === 'action.call' &&
        (writeRecorded ||
          (error instanceof OperationError &&
            (error.code === 'outcome_unknown' || error.code === 'recovery_required')));
      try {
        await current.recheckAdmission();
      } catch (refusal) {
        if (refusal instanceof ActionLoginRequiredError)
          throw new ActionLoginRequiredError(unknown ? 'unknown' : 'failed', { cause: refusal });
        if (!unknown) throw refusal;
      }
      throw unknown ? recovery() : stale();
    });
    await current.recheckAdmission();
    return result;
  }

  const runApproved: CapturedCall = async (approval) => {
    let completedWrite = false;
    try {
      const input = JSON.parse(approval.canonicalArgumentsJson ?? 'null') as CallInput;
      const intent = readGovernedIntent(approval.governedIntent, input.key.origin);
      const { operation, requester } = intent;
      if (
        !isActionApproval(approval) ||
        approval.claim !== 'claimed' ||
        approval.resolution !== 'granted' ||
        approval.toolName !== operation ||
        approval.requestId !== actionApprovalIds(approvalKeyFor(input, operation)).approvalId ||
        approval.argumentsDigest !== sha256CanonicalJson(input)
      )
        throw stale();
      const actor: typeof requester.credential & { sessionId?: string } = {
        ...requester.credential,
      };
      if (input.key.origin !== 'app' && actor.kind === 'session') {
        const original = await findApproval(approvalKeyFor(input, operation));
        const authentication = original?.requesterAuthentication;
        if (
          original?.requestId !== approval.requestId ||
          authentication?.credentialKind !== 'session' ||
          !authentication.credentialId
        )
          throw stale();
        actor.sessionId = authentication.credentialId;
      }
      const run = createOperationEngine(
        {
          'action.call': async (call: CallInput, ctx: AdmittedOperationContext) => {
            sameRequest(approval, call, ctx);
            return call.key.origin === 'app'
              ? callApp(call, ctx, intent)
              : external(call, 'action.call', ctx, approval, true, () => {
                  completedWrite = true;
                });
          },
          'action.read': async (read: ReadInput, ctx: AdmittedOperationContext) => {
            if (!read.requestId) throw stale();
            const call = { ...read, requestId: read.requestId };
            sameRequest(approval, call, ctx);
            return external(call, 'action.read', ctx, approval);
          },
        },
        owner
      );
      const output = await run(operation, input, {
        kind: 'public',
        actor,
        delivery: 'model',
      });
      return {
        disposition: 'approved-executed',
        reason: null,
        result:
          operation === 'action.read'
            ? output
            : input.key.origin === 'app'
              ? (output.result as Readonly<Record<string, unknown>>)
              : null,
      };
    } catch (error) {
      // A refusal to disclose a recorded result cannot undo the external effect.
      if (completedWrite) return { disposition: 'approved-executed', reason: null, result: null };
      const unknown =
        error instanceof OperationError &&
        (error.code === 'outcome_unknown' || error.code === 'recovery_required');
      return {
        disposition: !unknown && changedNothing(error) ? 'execution-error' : 'outcome-unknown',
        reason: error instanceof OperationError ? error.code : 'effect-unproven',
        result: error instanceof ActionLoginRequiredError ? error.details : null,
      };
    }
  };

  return {
    externalRuntime: runtime,
    read: async (input: ReadInput, context: AdmittedOperationContext): Promise<ReadOutput> => {
      const requestId = context.kind === 'worker' ? context.requestId : input.requestId;
      const call = { ...input, requestId: requestId ?? randomUUID() };
      return inTurn(approvalKeyFor(call, 'action.read'), () =>
        external(call, 'action.read', context, undefined, requestId !== undefined)
      ).catch(asUnknownAction);
    },
    call: async (input: CallInput, context: AdmittedOperationContext): Promise<CallOutput> => {
      if (
        input.key.origin !== 'app' &&
        activeWrites.has(JSON.stringify([input.workspaceId, input.requestId]))
      ) {
        const stored = await receipt(input, context);
        if (stored) return stored;
      }
      return inTurn(approvalKeyFor(input), () =>
        input.key.origin === 'app'
          ? callApp(input, context)
          : external(input, 'action.call', context)
      ).catch(asUnknownAction);
    },
    runApproved,
  };
}
