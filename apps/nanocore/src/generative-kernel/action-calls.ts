import { isDeepStrictEqual } from 'node:util';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { isGeneralConnectorAction } from '@openkit/config-schema/action-declaration';
import { ActorRefSchema, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { findActionReceiptOffMain } from '../capability/gateway-storage.js';
import {
  ACTION_APPROVAL_NAMESPACES,
  type ActionKey,
  actionApprovalIds,
  actionApprovalOperations,
} from '../history/action-approval-operations.js';
import { type CapturedCall, changedNothing } from '../history/approved-commands.js';
import type { GateRecord } from '../history/gate.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import type { AdmittedOperationContext, ApprovalRequirement } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { inspectGeneralConnectorGrant } from '../runtime/team-tool-credentials.js';
import { requireMcpToolArguments } from '../runtime/team-tools.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type ActionDescription, describeAction } from './action-descriptions.js';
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
  findPinnedConnectorAction,
  findPinnedMcpAction,
  isPersonActionCaller,
  isWorkerConnectorActionCaller,
} from './external-actions.js';

type CallInput = OperationInput<'action.call'>;
type CallOutput = OperationOutput<'action.call'>;
type ReadInput = OperationInput<'action.read'>;
type ReadOutput = OperationOutput<'action.read'>;
type McpKey = Extract<CallInput['key'], { readonly origin: 'mcp' }>;
type ConnectorKey = Extract<ReadInput['key'], { readonly origin: 'connector' }>;

/** The server that an approval names for an Action. The Actions of Core are no outside server. */
const ACTION_SERVER = 'openkit-actions';

/**
 * Shared approval namespaces for external Action origins.
 * Omitting scope and serverId/entryId keeps approval identity equal to the `(workspaceId, requestId)` receipt.
 */
const MCP_ACTION_APPROVAL_APP_ID = ACTION_APPROVAL_NAMESPACES.mcp;
const CONNECTOR_ACTION_APPROVAL_APP_ID = ACTION_APPROVAL_NAMESPACES.connector;

/** Bound facts invalidated when ANY single fact changes between ask and execution. */
const ApprovalBindingSchema = z
  .strictObject({
    version: z.string(),
    bindingRevision: z.int().nonnegative(),
    endpoint: z.string().nullable().optional(),
    accountId: z.string().nullable().optional(),
    starterUserId: z.string().nullable().optional(),
    workerTurnId: z.string().nullable().optional(),
    credentialVersions: z
      .array(
        z.strictObject({
          grantId: z.string(),
          field: z.string(),
          secretVersion: z.int().nonnegative(),
        })
      )
      .optional(),
  })
  .optional();

/** What the one who asked was signed in with. It names a Token and never holds its value. */
const CredentialSchema = z.strictObject({
  userId: z.string(),
  kind: z.enum(['local', 'session', 'token']),
  tokenId: z.string().exactOptional(),
  tokenScope: OpenKitAccessTokenScopeSchema.exactOptional(),
  tokenWorkspaceIds: z.array(z.string()).exactOptional(),
  adminTokenId: z.string().exactOptional(),
});

/**
 * Who asked, under which Policy state, and bound to which exact target/credential facts.
 * External MCP/connector writes store `conditions: []` when admission asked by default under the
 * shipped Policy without an authored `require_approval` statement; Light App approvals and read
 * approvals require at least one authored Policy condition.
 */
const IntentSchema = z.strictObject({
  operation: z.enum(['action.call', 'action.read']),
  requester: z.strictObject({
    actorRef: ActorRefSchema,
    credential: CredentialSchema,
  }),
  requirement: z.strictObject({
    policyWrites: z.int().nonnegative(),
    conditions: z.array(z.strictObject({ id: z.string(), digest: z.string() })),
  }),
  binding: ApprovalBindingSchema,
});

/**
 * Parses one stored Action approval intent together with its call origin. Light App approvals and
 * read approvals require at least one Policy condition; external MCP/connector writes allow an
 * empty list when admission asked by default under the shipped Policy.
 */
function readGovernedIntent(governedIntent: unknown, origin: CallInput['key']['origin']) {
  const parsed = IntentSchema.parse(governedIntent);
  if (
    (parsed.operation === 'action.read' || (origin !== 'mcp' && origin !== 'connector')) &&
    parsed.requirement.conditions.length === 0
  ) {
    throw new OperationError(
      'invalid_approval',
      'This Action approval requires at least one Policy condition.',
      409
    );
  }
  return parsed;
}

/** Tells whether an approval is about an Action that this owner runs, and not a call of a Worker. */
export const isActionApproval = ({ serverId, governedIntent }: GateRecord): boolean =>
  serverId === ACTION_SERVER &&
  (governedIntent?.operation === 'action.call' || governedIntent?.operation === 'action.read');

export const actionNotFound = () =>
  new OperationError(
    'not_found',
    'Action not found. Search again for the Actions that you may call now.',
    404
  );

/** An App that is not there looks the same as an App without this Action. */
export function asUnknownAction(error: unknown): never {
  throw error instanceof OperationError && error.code === 'not_found' ? actionNotFound() : error;
}

/**
 * Words of an App or external server inside a sentence of OpenKit: in quotation marks that they
 * cannot close, on one line, and not longer than a person reads.
 */
function quoted(words: string, longest: number): string {
  const line = words
    .replace(/[\s\p{C}]+/gu, ' ')
    .replace(/["\u201c-\u201f\u00ab\u00bb]/gu, "'")
    .trim();
  const characters = [...line];
  return `"${characters.length > longest ? `${characters.slice(0, longest).join('')}…` : line}"`;
}

/** What a person reads before they decide about one call of an Action, whoever asks for it. */
export const actionApprovalWords = (appTitle: string, actionId: string, purpose: string) => ({
  title: `Run the Action ${actionId} of the App ${quoted(appTitle, 80)}`,
  description: `An agent asks to run this Action once, with exactly the values of this request. The App describes it as ${quoted(purpose, 512)}`,
});

/** What a person reads before deciding about one external MCP tool Action call. */
export const mcpActionApprovalWords = (serverId: string, toolName: string, purpose: string) => ({
  title: `Run the tool ${quoted(toolName, 80)} on the external server ${quoted(serverId, 80)}`,
  description: `An agent asks to run ${quoted(toolName, 80)} on the external server ${quoted(serverId, 80)} once, with exactly the values of this request. OpenKit cannot undo this change. The server describes it as ${quoted(purpose, 512)}`,
});

/** What a person reads before deciding about one external HTTP Connector Action call. */
export const connectorActionApprovalWords = (input: {
  readonly entryId: string;
  readonly actionId: string;
  readonly purpose: string;
  readonly effect?: 'read' | 'write' | undefined;
  readonly endpoint?: string | undefined;
  readonly accountId?: string | undefined;
}) => {
  const isRead = input.effect === 'read';
  const where = [
    input.endpoint ? `at ${quoted(input.endpoint, 120)}` : null,
    input.accountId ? `for account ${quoted(input.accountId, 80)}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const undoNote = isRead
    ? 'Policy requires approval before contacting this external system.'
    : 'OpenKit cannot undo this change.';
  return {
    title: `${isRead ? 'Read' : 'Run'} Action ${quoted(input.actionId, 80)} on connector ${quoted(input.entryId, 80)}`,
    description: `An agent asks to ${isRead ? 'read via' : 'run'} ${quoted(input.actionId, 80)} on connector ${quoted(input.entryId, 80)}${where ? ` ${where}` : ''} once, with exactly the values of this request. ${undoNote} The connector describes it as ${quoted(input.purpose, 512)}`,
  };
};

/** The same call for the storage of its App. */
function appCall(input: CallInput): ActionCall {
  const { key, workspaceId, requestId, version, bindingRevision } = input;
  if (key.origin !== 'app') throw actionNotFound();
  return {
    workspaceId,
    appId: key.appId,
    requestId,
    actionId: key.actionId,
    version,
    schemaRevision: bindingRevision,
    data: input.arguments,
  };
}

/** Approval and serialization key for a mutating Action call or an approval-gated read. */
function approvalKeyFor(
  input: {
    readonly workspaceId: string;
    readonly key: CallInput['key'];
    readonly requestId: string;
  },
  operation: 'action.call' | 'action.read' = 'action.call'
): ActionKey {
  if (input.key.origin === 'app') {
    return {
      workspaceId: input.workspaceId,
      appId: input.key.appId,
      requestId: input.requestId,
      operation,
    };
  }
  if (input.key.origin === 'mcp') {
    return {
      workspaceId: input.workspaceId,
      appId: MCP_ACTION_APPROVAL_APP_ID,
      requestId: input.requestId,
      operation,
    };
  }
  if (input.key.origin === 'connector') {
    return {
      workspaceId: input.workspaceId,
      appId: CONNECTOR_ACTION_APPROVAL_APP_ID,
      requestId: input.requestId,
      operation,
    };
  }
  throw actionNotFound();
}

/** Finds the App Action that a caller names, exactly as its App exports it now. */
async function findNamedAction(
  dataRoot: string,
  { workspaceId, key, version, bindingRevision }: OperationInput<'action.describe'>,
  context: AdmittedOperationContext
): Promise<{ readonly appTitle: string; readonly description: ActionDescription }> {
  if (key.origin !== 'app') throw actionNotFound();
  const access = lightAppAccess(dataRoot, workspaceId, context);
  for await (const actions of currentLightAppActions(access, key.appId))
    for (const action of actions)
      if (
        action.id === key.actionId &&
        action.definitionVersion === version &&
        action.schemaRevision === bindingRevision
      ) {
        const description = describeAction(action);
        if (description) return { appTitle: action.appTitle, description };
      }
  throw actionNotFound();
}

/** Describes the App Action that a caller names, exactly as its App exports it now. */
export const describeNamedAction = async (
  dataRoot: string,
  input: OperationInput<'action.describe'>,
  context: AdmittedOperationContext
): Promise<ActionDescription> => (await findNamedAction(dataRoot, input, context)).description;

/** Repeats each later check of a call with the conditions that it started or was approved with. */
function underRequirement(
  context: AdmittedOperationContext,
  expected: ApprovalRequirement | undefined
): AdmittedOperationContext {
  return {
    ...context,
    recheckAdmission: async () => {
      await context.recheckAdmission?.();
      if (!isDeepStrictEqual(context.approvalRequirement, expected))
        throw new OperationError(
          'policy_changed',
          'The rules of this Workspace for Actions changed. Send the call again with a new requestId.',
          409
        );
    },
  };
}

/** Tells why an approval gives no result. */
function withoutResult(approval: GateRecord): OperationError {
  const { requestId: approvalRequestId, workspaceId, threadId, raisingTurnId: turnId } = approval;
  const details = { approvalRequestId, workspaceId, threadId, turnId };
  const because = (code: string, message: string, reason?: string | null) =>
    new OperationError(code, message, 409, {
      details: reason ? { ...details, reason } : details,
    });
  if (approval.state === 'pending')
    return because(
      'approval_required',
      'A person has to approve this call in OpenKit, which then runs it once. Tell the person. Send the same call again to read what became of it.'
    );
  if (approval.resolution === 'granted' && approval.disposition === null)
    return because(
      'approval_running',
      'OpenKit started the approved call and has no end of it yet. Send the same call again to read it. If this does not change, inspect the target before sending a new call.'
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

/**
 * Runs one exact Action once for each request id of its App or Workspace MCP namespace.
 *
 * Where Policy asks for an approval, the call waits as an approval that holds it whole. The answer of
 * the person in OpenKit runs it, and only that: a repeat of the call reads what became of it.
 */
export function createActionCalls(
  owner: OperationAdmissionOwner,
  externalRuntime?: Omit<ExternalActionRuntime, 'dataRoot'>
) {
  const { dataRoot } = owner;
  const resolvedExternalRuntime: ExternalActionRuntime = {
    dataRoot,
    vault: externalRuntime?.vault,
    workerMcpGateway: externalRuntime?.workerMcpGateway,
    connectorExchange: externalRuntime?.connectorExchange,
  };
  /** In-flight `(workspaceId, requestId)` MCP writes currently executing inside this Core process. */
  const activeMcpWriteKeys = new Set<string>();

  const accessOf = ({ workspaceId }: ActionCall, context: AdmittedOperationContext) =>
    lightAppAccess(dataRoot, workspaceId, context);

  async function findApproval(key: ActionKey): Promise<GateRecord | null> {
    const { workspaceId } = key;
    return await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      actionApprovalOperations.ops.find,
      {
        owner: { kind: 'workspace', workspaceId },
        caller: CORE_CALLER,
        approvalId: actionApprovalIds(key).approvalId,
      }
    );
  }

  /** Replays or refuses an external MCP or Connector write from its unified `capability_calls` receipt. */
  async function replyFromExternalReceipt(
    input: CallInput & { readonly key: McpKey | ConnectorKey },
    context: AdmittedOperationContext
  ): Promise<CallOutput | null> {
    const found = await findActionReceiptOffMain(
      { scope: 'workspace', dataRoot, workspaceId: input.workspaceId },
      input.requestId
    );
    if (!found) return null;
    if (
      !isDeepStrictEqual(found.receipt.targetKey, input.key) ||
      found.receipt.argumentsDigest !== `sha256:${sha256CanonicalJson(input.arguments)}` ||
      !isDeepStrictEqual(found.receipt.actorRef, context.actorRef) ||
      (found.receipt.version !== undefined && found.receipt.version !== input.version) ||
      (found.receipt.bindingRevision !== undefined &&
        found.receipt.bindingRevision !== input.bindingRevision)
    ) {
      throw new OperationError(
        'idempotency_key_conflict',
        'This requestId was already used for another call.',
        409
      );
    }
    if (found.status === 'succeeded') {
      if (found.receipt.resultOmitted === true) {
        return {
          result: null,
          externallyInfluenced: true,
          resultOmitted: true,
          resultOmittedReason: 'result_too_large',
        };
      }
      return {
        result: found.receipt.result ?? null,
        externallyInfluenced: true,
      };
    }
    if (found.status === 'running') {
      const inFlightKey = JSON.stringify([input.workspaceId, input.requestId]);
      if (activeMcpWriteKeys.has(inFlightKey)) {
        throw new OperationError(
          'approval_running',
          'OpenKit started the call and has no end of it yet. Send the same call again to read it. If this does not change, inspect the external system before sending a new call.',
          409,
          { details: { capabilityCallId: found.callId } }
        );
      }
      throw new OperationError(
        'outcome_unknown',
        'It is not known how this call ended. Inspect the external system before sending a new call.',
        409,
        { details: { capabilityCallId: found.callId, reason: 'interrupted' } }
      );
    }
    if (found.status === 'failed' || found.status === 'denied') {
      throw new OperationError(
        'action_not_run',
        'The call did not run and never will. A new call needs a new requestId.',
        409,
        {
          details: {
            capabilityCallId: found.callId,
            ...(found.errorCode ? { reason: found.errorCode } : {}),
          },
        }
      );
    }
    throw new OperationError(
      'outcome_unknown',
      'It is not known how this call ended. Inspect the external system before sending a new call.',
      409,
      {
        details: {
          capabilityCallId: found.callId,
          ...(found.errorCode ? { reason: found.errorCode } : {}),
        },
      }
    );
  }

  /** Reads what became of an approval, for the one who asked with exactly this call. */
  async function resultOf(
    approval: GateRecord,
    input: CallInput,
    context: AdmittedOperationContext
  ): Promise<CallOutput> {
    const { requester } = readGovernedIntent(approval.governedIntent, input.key.origin);
    if (
      approval.canonicalArgumentsJson !== canonicalJsonText(input) ||
      !isDeepStrictEqual(requester.actorRef, context.actorRef)
    )
      throw new OperationError(
        'idempotency_key_conflict',
        'This requestId was already used for another call.',
        409
      );
    if (
      approval.disposition === 'approved-executed' ||
      approval.disposition === 'outcome-unknown'
    ) {
      if (input.key.origin === 'mcp' || input.key.origin === 'connector') {
        const replayed = await replyFromExternalReceipt(
          input as CallInput & { readonly key: McpKey | ConnectorKey },
          context
        );
        if (replayed) return replayed;
      } else {
        const call = appCall(input);
        const result = await findActionResult(accessOf(call, context), context, call);
        if (result) return { result };
      }
    }
    throw withoutResult(approval);
  }

  /** Asks the person of the caller to approve this call or gated read. Equal calls share one approval. */
  async function ask(
    input: CallInput | (ReadInput & { readonly requestId: string }),
    words: ReturnType<typeof actionApprovalWords>,
    context: AdmittedOperationContext,
    requirement: ApprovalRequirement,
    options?: {
      readonly operation?: 'action.call' | 'action.read' | undefined;
      readonly binding?: z.infer<typeof ApprovalBindingSchema> | undefined;
    }
  ): Promise<GateRecord> {
    if (context.kind !== 'public')
      throw new OperationError(
        'approval_unavailable',
        'A person has to approve this Action, and only a call of that person can ask for it.',
        403
      );
    const operation = options?.operation ?? 'action.call';
    // The approval can outlive a browser session. The membership of the person decides then.
    const { sessionId: _session, selfMemoryAccess: _memory, ...credential } = context.actor;
    const intent = readGovernedIntent(
      {
        operation,
        requester: { actorRef: context.actorRef, credential },
        requirement,
        ...(options?.binding ? { binding: options.binding } : {}),
      },
      input.key.origin
    );
    const { workspaceId, appId, requestId } = approvalKeyFor(input, operation);
    const target = await workspaceTarget(dataRoot, workspaceId, {
      access: 'write',
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    const mount = contentMount(dataRoot, { kind: 'workspace', workspaceId });
    const { value } = await getCoreStorageClient(dataRoot).write(
      target,
      actionApprovalOperations.ops.ask,
      {
        owner: { kind: 'workspace', workspaceId },
        caller: context.caller,
        contentRoot: mount.root,
        requestId,
        operation,
        actor: context.actorRef,
        authentication: context.authentication ?? null,
        ingress: context.ingress,
        userId: credential.userId,
        appId,
        ...words,
        serverId: ACTION_SERVER,
        canonicalArgumentsJson: canonicalJsonText(input),
        argumentsDigest: sha256CanonicalJson(input),
        ...(input.key.origin === 'mcp' || input.key.origin === 'connector'
          ? { externallyInfluenced: true }
          : {}),
        intent,
      },
      { signal: context.signal }
    );
    return value;
  }

  /** The last call under each request id. */
  const calls = new Map<string, Promise<unknown>>();

  /** Runs the calls under one request id one after the other: the target and approvals share it. */
  async function inTurn<T>(
    { workspaceId, appId, requestId }: ActionKey,
    run: () => Promise<T>
  ): Promise<T> {
    const id = JSON.stringify([workspaceId, appId, requestId]);
    const result = (calls.get(id) ?? Promise.resolve()).then(run, run);
    calls.set(id, result);
    try {
      return await result;
    } finally {
      if (calls.get(id) === result) calls.delete(id);
    }
  }

  async function callApp(input: CallInput, context: AdmittedOperationContext): Promise<CallOutput> {
    const named = appCall(input);
    // An approval whose end could not be stored still has its record in the App.
    const earlier = await findActionResult(accessOf(named, context), context, named);
    if (earlier) return { result: earlier };
    const asked = await findApproval(approvalKeyFor(input));
    if (asked) return await resultOf(asked, input, context);
    const requirement = context.approvalRequirement;
    const current = underRequirement(context, requirement);
    const { appTitle, description } = await findNamedAction(dataRoot, input, current);
    if (!requirement)
      return { result: await callLightAppAction(accessOf(named, current), current, named) };
    await checkLightAppAction(accessOf(named, current), named);
    const words = actionApprovalWords(appTitle, named.actionId, description.purpose);
    return await resultOf(await ask(input, words, current, requirement), input, context);
  }

  async function callMcp(
    input: CallInput & { readonly key: McpKey },
    context: AdmittedOperationContext
  ): Promise<CallOutput> {
    if (!isPersonActionCaller(context)) throw actionNotFound();
    const requirement = context.approvalRequirement;
    const writeExceptionVerified =
      (context as AdmittedOperationContext & { readonly actionWriteExceptionVerified?: boolean })
        .actionWriteExceptionVerified === true;
    // Proves admission decided for this write. Only M2's scoped Policy exception statement can
    // waive default confirmation; an absent decision always fails closed.
    if (!requirement && !writeExceptionVerified) {
      throw new OperationError(
        'internal_error',
        'Admission did not supply an approval decision for this external MCP write.',
        500
      );
    }
    // Receipt check runs FIRST so a finished or running call is never asked again.
    const fromReceipt = await replyFromExternalReceipt(input, context);
    if (fromReceipt) return fromReceipt;
    const asked = await findApproval(approvalKeyFor(input));
    if (asked) return await resultOf(asked, input, context);
    const current = underRequirement(context, requirement);
    const resolved = await findPinnedMcpAction(resolvedExternalRuntime, input, current);
    if (!resolved || resolved.tool.effect !== 'write') throw actionNotFound();
    try {
      requireMcpToolArguments(resolved.tool.definition.inputSchema, input.arguments);
    } catch (error) {
      if (error instanceof OperationError && error.code === 'mcp-invalid-arguments') {
        throw new OperationError('validation_failed', error.message, 400, { cause: error });
      }
      throw error;
    }
    if (!requirement && writeExceptionVerified) {
      return await executeMcpActionWrite(
        resolvedExternalRuntime,
        input,
        current,
        activeMcpWriteKeys
      );
    }
    const words = mcpActionApprovalWords(
      resolved.serverId,
      resolved.tool.name,
      resolved.description.purpose
    );
    return await resultOf(
      await ask(input, words, current, requirement!, {
        operation: 'action.call',
        binding: {
          version: resolved.version,
          bindingRevision: resolved.bindingRevision,
          endpoint: resolved.endpoint,
        },
      }),
      input,
      current
    );
  }

  async function callConnector(
    input: CallInput & { readonly key: ConnectorKey },
    context: AdmittedOperationContext
  ): Promise<CallOutput> {
    const isPerson = isPersonActionCaller(context);
    const isWorker = isWorkerConnectorActionCaller(context);
    if (!isPerson && !isWorker) throw actionNotFound();
    const requirement = context.approvalRequirement;
    const writeExceptionVerified =
      (context as AdmittedOperationContext & { readonly actionWriteExceptionVerified?: boolean })
        .actionWriteExceptionVerified === true;
    if (!requirement && !writeExceptionVerified) {
      throw new OperationError(
        'internal_error',
        'Admission did not supply an approval decision for this external connector write.',
        500
      );
    }
    const fromReceipt = await replyFromExternalReceipt(input, context);
    if (fromReceipt) return fromReceipt;
    const asked = await findApproval(approvalKeyFor(input));
    if (asked) return await resultOf(asked, input, context);
    const current = underRequirement(context, requirement);
    const resolved = await findPinnedConnectorAction(resolvedExternalRuntime, input, current);
    if (
      !resolved ||
      !isGeneralConnectorAction(resolved.pin) ||
      resolved.pin.action.effect !== 'write'
    ) {
      throw actionNotFound();
    }
    const audience = isWorker ? 'workers' : 'people';
    const grantInfo = await inspectGeneralConnectorGrant(
      dataRoot,
      resolvedExternalRuntime.vault,
      resolved.pin,
      audience
    );
    if (!grantInfo.usable) throw actionNotFound();

    if (!requirement && writeExceptionVerified) {
      return await executeConnectorActionWrite(
        resolvedExternalRuntime,
        input,
        current,
        activeMcpWriteKeys
      );
    }
    const words = connectorActionApprovalWords({
      entryId: resolved.pin.key.entryId,
      actionId: resolved.pin.key.actionId,
      purpose: resolved.pin.action.purpose,
      effect: 'write',
      endpoint: resolved.pin.connection.endpoint,
      accountId: resolved.pin.connection.accountId,
    });
    return await resultOf(
      await ask(input, words, current, requirement!, {
        operation: 'action.call',
        binding: {
          version: resolved.pin.version,
          bindingRevision: resolved.pin.bindingRevision,
          endpoint: resolved.pin.connection.endpoint,
          accountId: resolved.pin.connection.accountId,
          ...(grantInfo.grantId && grantInfo.secretVersion !== null
            ? {
                credentialVersions: [
                  {
                    grantId: grantInfo.grantId,
                    field:
                      resolved.pin.authentication.kind === 'header'
                        ? resolved.pin.authentication.headerName
                        : 'none',
                    secretVersion: grantInfo.secretVersion,
                  },
                ],
              }
            : {}),
        },
      }),
      input,
      current
    );
  }

  async function verifyConnectorBinding(
    input: Pick<ReadInput, 'workspaceId' | 'key' | 'version' | 'bindingRevision'> & {
      readonly key: ConnectorKey;
    },
    current: AdmittedOperationContext,
    binding: z.infer<typeof ApprovalBindingSchema>
  ): Promise<void> {
    if (!binding) return;
    const fresh = await findPinnedConnectorAction(resolvedExternalRuntime, input, current);
    if (!fresh || !isGeneralConnectorAction(fresh.pin)) throw actionNotFound();
    if (
      (binding.endpoint && fresh.pin.connection.endpoint !== binding.endpoint) ||
      (binding.accountId && fresh.pin.connection.accountId !== binding.accountId) ||
      fresh.pin.version !== binding.version ||
      fresh.pin.bindingRevision !== binding.bindingRevision
    ) {
      throw actionNotFound();
    }
    if (binding.credentialVersions && binding.credentialVersions.length > 0) {
      const audience = isWorkerConnectorActionCaller(current) ? 'workers' : 'people';
      const liveGrant = await inspectGeneralConnectorGrant(
        dataRoot,
        resolvedExternalRuntime.vault,
        fresh.pin,
        audience
      );
      const expected = binding.credentialVersions[0]!;
      if (
        !liveGrant.usable ||
        liveGrant.grantId !== expected.grantId ||
        liveGrant.secretVersion !== expected.secretVersion
      ) {
        throw actionNotFound();
      }
    }
  }

  /**
   * Runs the call or gated read that a person just approved. Every bound fact (principal, Policy
   * revision & conditions, endpoint, accountId, credential secretVersion, version, bindingRevision)
   * is rechecked before any outside contact.
   */
  const runApproved: CapturedCall = async (approval) => {
    try {
      const parsedInput = JSON.parse(approval.canonicalArgumentsJson ?? 'null') as CallInput;
      const { operation, requester, requirement, binding } = readGovernedIntent(
        approval.governedIntent,
        parsedInput?.key?.origin
      );
      if (operation === 'action.read') {
        const runRead = createOperationEngine(
          {
            'action.read': async (input: ReadInput, context: AdmittedOperationContext) => {
              const current = underRequirement(context, requirement);
              if (binding) {
                if (
                  input.version !== binding.version ||
                  input.bindingRevision !== binding.bindingRevision
                ) {
                  throw actionNotFound();
                }
              }
              if (input.key.origin === 'mcp') {
                if (binding?.endpoint) {
                  const fresh = await findPinnedMcpAction(
                    resolvedExternalRuntime,
                    input as ReadInput & { readonly key: McpKey },
                    current
                  );
                  if (!fresh || fresh.endpoint !== binding.endpoint) throw actionNotFound();
                }
                return await executeMcpActionRead(
                  resolvedExternalRuntime,
                  input as ReadInput & { readonly key: McpKey },
                  current
                );
              }
              if (input.key.origin === 'connector') {
                await verifyConnectorBinding(
                  input as ReadInput & { readonly key: ConnectorKey },
                  current,
                  binding
                );
                return await executeConnectorActionRead(
                  resolvedExternalRuntime,
                  input as ReadInput & { readonly key: ConnectorKey },
                  current
                );
              }
              throw actionNotFound();
            },
          },
          owner
        );
        const output = await runRead('action.read', parsedInput as unknown as ReadInput, {
          kind: 'public',
          actor: requester.credential,
          delivery: 'model',
        });
        return {
          disposition: 'approved-executed',
          reason: null,
          result: { result: output.result },
        };
      }
      const run = createOperationEngine(
        {
          'action.call': async (input: CallInput, context: AdmittedOperationContext) => {
            const current = underRequirement(context, requirement);
            if (input.key.origin === 'mcp') {
              if (binding?.endpoint) {
                const fresh = await findPinnedMcpAction(
                  resolvedExternalRuntime,
                  input as CallInput & { readonly key: McpKey },
                  current
                );
                if (!fresh || fresh.endpoint !== binding.endpoint) throw actionNotFound();
              }
              return await executeMcpActionWrite(
                resolvedExternalRuntime,
                input as CallInput & { readonly key: McpKey },
                current,
                activeMcpWriteKeys
              );
            }
            if (input.key.origin === 'connector') {
              await verifyConnectorBinding(
                input as CallInput & { readonly key: ConnectorKey },
                current,
                binding
              );
              return await executeConnectorActionWrite(
                resolvedExternalRuntime,
                input as CallInput & { readonly key: ConnectorKey },
                current,
                activeMcpWriteKeys
              );
            }
            const named = appCall(input);
            return { result: await callLightAppAction(accessOf(named, current), current, named) };
          },
        },
        owner
      );
      const output = await run('action.call', parsedInput, {
        kind: 'public',
        actor: requester.credential,
        delivery: 'model',
      });
      return {
        disposition: 'approved-executed',
        reason: null,
        // External MCP and connector write results stay in capability_calls receipts, never in pending_requests.
        result:
          parsedInput?.key?.origin === 'mcp' || parsedInput?.key?.origin === 'connector'
            ? null
            : (output.result as Readonly<Record<string, unknown>>),
      };
    } catch (error) {
      const outcomeUnknown = error instanceof OperationError && error.code === 'outcome_unknown';
      return {
        disposition:
          !outcomeUnknown && changedNothing(error) ? 'execution-error' : 'outcome-unknown',
        reason: error instanceof OperationError ? error.code : 'effect-unproven',
        result: null,
      };
    }
  };

  return {
    externalRuntime: resolvedExternalRuntime,
    read: async (input: ReadInput, context: AdmittedOperationContext): Promise<ReadOutput> => {
      // Open rule 1: when Policy requires approval for a read, wait before any outside contact.
      if (
        context.approvalRequirement &&
        (input.key.origin === 'mcp' || input.key.origin === 'connector')
      ) {
        const readRequestId = sha256CanonicalJson({
          op: 'action.read',
          workspaceId: input.workspaceId,
          actor: context.actorRef,
          input,
        }).slice(0, 36);
        const key = approvalKeyFor({ ...input, requestId: readRequestId }, 'action.read');
        const asked = await findApproval(key);
        if (asked) {
          if (
            asked.state === 'resolved' &&
            asked.resolution === 'granted' &&
            asked.disposition === 'approved-executed'
          ) {
            // Re-run disclosure check before returning.
            await context.recheckAdmission?.();
          } else {
            throw withoutResult(asked);
          }
        } else {
          const words =
            input.key.origin === 'mcp'
              ? mcpActionApprovalWords(
                  input.key.serverId,
                  input.key.toolName,
                  'Approval-gated read'
                )
              : connectorActionApprovalWords({
                  entryId: input.key.entryId,
                  actionId: input.key.actionId,
                  purpose: 'Approval-gated read',
                  effect: 'read',
                });
          const created = await ask(
            { ...input, requestId: readRequestId },
            words,
            context,
            context.approvalRequirement,
            {
              operation: 'action.read',
              binding: { version: input.version, bindingRevision: input.bindingRevision },
            }
          );
          throw withoutResult(created);
        }
      }
      if (input.key.origin === 'mcp') {
        return await executeMcpActionRead(
          resolvedExternalRuntime,
          input as ReadInput & { readonly key: McpKey },
          context
        ).catch(asUnknownAction);
      }
      if (input.key.origin === 'connector') {
        return await executeConnectorActionRead(
          resolvedExternalRuntime,
          input as ReadInput & { readonly key: ConnectorKey },
          context
        ).catch(asUnknownAction);
      }
      throw actionNotFound();
    },
    call: async (input: CallInput, context: AdmittedOperationContext): Promise<CallOutput> => {
      if (input.key.origin === 'mcp') {
        if (!isPersonActionCaller(context)) throw actionNotFound();
        const inFlightKey = JSON.stringify([input.workspaceId, input.requestId]);
        if (activeMcpWriteKeys.has(inFlightKey)) {
          const replayed = await replyFromExternalReceipt(
            input as CallInput & { readonly key: McpKey },
            context
          ).catch(asUnknownAction);
          if (replayed) return replayed;
        }
        return await inTurn(approvalKeyFor(input), () =>
          callMcp(input as CallInput & { readonly key: McpKey }, context)
        ).catch(asUnknownAction);
      }
      if (input.key.origin === 'connector') {
        if (!isPersonActionCaller(context) && !isWorkerConnectorActionCaller(context)) {
          throw actionNotFound();
        }
        const inFlightKey = JSON.stringify([input.workspaceId, input.requestId]);
        if (activeMcpWriteKeys.has(inFlightKey)) {
          const replayed = await replyFromExternalReceipt(
            input as CallInput & { readonly key: ConnectorKey },
            context
          ).catch(asUnknownAction);
          if (replayed) return replayed;
        }
        return await inTurn(approvalKeyFor(input), () =>
          callConnector(input as CallInput & { readonly key: ConnectorKey }, context)
        ).catch(asUnknownAction);
      }
      return await inTurn(approvalKeyFor(input), () => callApp(input, context)).catch(
        asUnknownAction
      );
    },
    runApproved,
  };
}
