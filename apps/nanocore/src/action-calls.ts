import { isDeepStrictEqual } from 'node:util';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ActorRefSchema, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { type ActionDescription, describeAction } from './action-descriptions.js';
import type { ActionCall } from './generative-kernel/app-operations.js';
import {
  callLightAppAction,
  checkLightAppAction,
  currentLightAppActions,
  findActionResult,
  lightAppAccess,
} from './generative-kernel/commands.js';
import type { OperationAdmissionOwner } from './operation-admission.js';
import type { AdmittedOperationContext, ApprovalRequirement } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { createOperationEngine } from './operation-invocation.js';
import {
  actionApprovalIds,
  actionApprovalOperations,
} from './runtime/action-approval-operations.js';
import { type CapturedCall, changedNothing } from './runtime/approved-commands.js';
import type { GateRecord } from './runtime/gate.js';
import { contentMount } from './storage/content-body.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { CORE_CALLER } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';

type CallInput = OperationInput<'action.call'>;
type CallOutput = OperationOutput<'action.call'>;

/** The server that an approval names for an Action. The Actions of Core are no outside server. */
const ACTION_SERVER = 'openkit-actions';

/** What the one who asked was signed in with. It names a Token and never holds its value. */
const CredentialSchema = z.strictObject({
  userId: z.string(),
  kind: z.enum(['local', 'session', 'token']),
  tokenId: z.string().exactOptional(),
  tokenScope: OpenKitAccessTokenScopeSchema.exactOptional(),
  tokenWorkspaceIds: z.array(z.string()).exactOptional(),
  adminTokenId: z.string().exactOptional(),
});

/** Who asked, and under which conditions. The approved call runs only while both still hold. */
const IntentSchema = z.strictObject({
  operation: z.literal('action.call'),
  requester: z.strictObject({
    actorRef: ActorRefSchema,
    credential: CredentialSchema,
  }),
  requirement: z.strictObject({
    policyWrites: z.int().nonnegative(),
    conditions: z.array(z.strictObject({ id: z.string(), digest: z.string() })).min(1),
  }),
});

/** Tells whether an approval is about an Action that this owner runs, and not a call of a Worker. */
export const isActionApproval = ({ serverId, governedIntent }: GateRecord): boolean =>
  serverId === ACTION_SERVER && governedIntent?.operation === 'action.call';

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
 * Words of an App inside a sentence of OpenKit: in quotation marks that they cannot close, on one line,
 * and not longer than a person reads. An Agent can have written them to look like words of OpenKit.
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

/** The same call for the storage of its App. Only Apps have Actions. */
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

/** Finds the Action that a caller names, exactly as its App exports it now. */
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

/** Describes the Action that a caller names, exactly as its App exports it now. */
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
      'OpenKit started the approved call and has no end of it yet. Send the same call again to read it. If this does not change, look at the App before you send a new call.'
    );
  const reason = approval.dispositionReason ?? approval.invalidatingEvent;
  return approval.disposition === 'outcome-unknown'
    ? because(
        'outcome_unknown',
        'It is not known how the approved call ended. The App shows no record of it now. Look at the App before you send a new call.',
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
 * Runs one exact Action once for each request id of its App.
 *
 * Where Policy asks for an approval, the call waits as an approval that holds it whole. The answer of
 * the person in OpenKit runs it, and only that: a repeat of the call reads what became of it.
 */
export function createActionCalls(owner: OperationAdmissionOwner) {
  const { dataRoot } = owner;

  const accessOf = ({ workspaceId }: ActionCall, context: AdmittedOperationContext) =>
    lightAppAccess(dataRoot, workspaceId, context);

  async function findApproval(key: ActionCall): Promise<GateRecord | null> {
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

  /** Reads what became of an approval, for the one who asked with exactly this call. */
  async function resultOf(
    approval: GateRecord,
    input: CallInput,
    context: AdmittedOperationContext
  ): Promise<CallOutput> {
    const { requester } = IntentSchema.parse(approval.governedIntent);
    if (
      approval.canonicalArgumentsJson !== canonicalJsonText(input) ||
      !isDeepStrictEqual(requester.actorRef, context.actorRef)
    )
      throw new OperationError(
        'idempotency_key_conflict',
        'This requestId was already used for another call.',
        409
      );
    // After an unknown end, the App still tells whether the record exists.
    if (
      approval.disposition === 'approved-executed' ||
      approval.disposition === 'outcome-unknown'
    ) {
      const call = appCall(input);
      const result = await findActionResult(accessOf(call, context), context, call);
      if (result) return { result };
    }
    throw withoutResult(approval);
  }

  /** Asks the person of the caller to approve this call. Equal calls share one approval. */
  async function ask(
    input: CallInput,
    words: ReturnType<typeof actionApprovalWords>,
    context: AdmittedOperationContext,
    requirement: ApprovalRequirement
  ): Promise<GateRecord> {
    if (context.kind !== 'public')
      throw new OperationError(
        'approval_unavailable',
        'A person has to approve this Action, and only a call of that person can ask for it.',
        403
      );
    // The approval can outlive a browser session. The membership of the person decides then.
    const { sessionId: _session, selfMemoryAccess: _memory, ...credential } = context.actor;
    const call = appCall(input);
    const { workspaceId, appId, requestId } = call;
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
        actor: context.actorRef,
        authentication: context.authentication ?? null,
        ingress: context.ingress,
        userId: credential.userId,
        appId,
        ...words,
        serverId: ACTION_SERVER,
        canonicalArgumentsJson: canonicalJsonText(input),
        argumentsDigest: sha256CanonicalJson(input),
        intent: IntentSchema.parse({
          operation: 'action.call',
          requester: { actorRef: context.actorRef, credential },
          requirement,
        }),
      },
      { signal: context.signal }
    );
    return value;
  }

  /** The last call under each request id. */
  const calls = new Map<string, Promise<unknown>>();

  /** Runs the calls under one request id one after the other: the App and the approvals share it. */
  async function inTurn<T>(
    { workspaceId, appId, requestId }: ActionCall,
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

  async function call(input: CallInput, context: AdmittedOperationContext): Promise<CallOutput> {
    const named = appCall(input);
    // An approval whose end could not be stored still has its record in the App.
    const earlier = await findActionResult(accessOf(named, context), context, named);
    if (earlier) return { result: earlier };
    const asked = await findApproval(named);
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

  /**
   * Runs the call that a person just approved. The one who asked is admitted again as now, and the
   * conditions must be the ones that the person approved under.
   */
  const runApproved: CapturedCall = async (approval) => {
    try {
      const { requester, requirement } = IntentSchema.parse(approval.governedIntent);
      const run = createOperationEngine(
        {
          'action.call': async (input: CallInput, context: AdmittedOperationContext) => {
            const named = appCall(input);
            const current = underRequirement(context, requirement);
            return { result: await callLightAppAction(accessOf(named, current), current, named) };
          },
        },
        owner
      );
      const { result } = await run(
        'action.call',
        JSON.parse(approval.canonicalArgumentsJson ?? 'null'),
        { kind: 'public', actor: requester.credential, delivery: 'model' }
      );
      return {
        disposition: 'approved-executed',
        reason: null,
        result: result as Readonly<Record<string, unknown>>,
      };
    } catch (error) {
      return {
        disposition: changedNothing(error) ? 'execution-error' : 'outcome-unknown',
        reason: error instanceof OperationError ? error.code : 'effect-unproven',
        result: null,
      };
    }
  };

  return {
    call: async (input: CallInput, context: AdmittedOperationContext) =>
      await inTurn(appCall(input), () => call(input, context)).catch(asUnknownAction),
    runApproved,
  };
}
