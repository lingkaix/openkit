import { type CallToolResult, Server } from '@modelcontextprotocol/server';
import {
  NON_API_EXPOSURE_DEFINITIONS,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { RequestIdSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { z } from 'zod';
import { asOperationError } from './api-errors.js';
import type { Actor } from './auth/identity.js';
import type { CoreApp, CoreServices } from './composition/core-module.js';
import { serveStatelessMcp } from './mcp-stateless-http.js';
import { stillDecided } from './operation-admission.js';
import type { AnswerDecision, OperationInvocationContext } from './operation-contract.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from './operation-error.js';
import { bindRequestId } from './operation-json-routes.js';
import { PolicyInterception } from './policy/interception.js';
import { type RemoteMcpRequestRecord, recordRemoteMcpRequest } from './remote-mcp-audit.js';
import { REMOTE_MCP_GUIDE, REMOTE_MCP_INSTRUCTIONS } from './remote-mcp-guide.js';
import {
  callInput,
  describeInput,
  describeOperation,
  guideInput,
  type IsCallable,
  knownOperation,
  nativeOperation,
  type OfferedOperation,
  rank,
  readInput,
  requireCallable,
  requireEffect,
  requireFallback,
  requireOffered,
  searchInput,
  searchOperations,
  toolsFor,
} from './remote-mcp-tools.js';
import { createWorkContext, usableSkill } from './remote-mcp-work-context.js';

/** How many Workspaces one search for Skills reads at the same time. */
const CATALOGS_AT_ONCE = 4;

/** How often Core answers one call when the access of its person changes again and again meanwhile. */
const ANSWERS = 3;

const asText = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value) });

/** Follows the result of a call that was done, when it is not known whether the Audit has it. */
const RECORD_UNKNOWN = {
  auditRecord: 'unknown',
  message:
    'The call was done, and its result is above. Its Audit record is not confirmed. Do not repeat the call.',
};

/**
 * Registers `/mcp`, where a person connects an agent of their own with a Token.
 *
 * Authentication verified the Token of this request before. The entry keeps no session: each message
 * is a request of its own, and each Tool call is an ordinary call of that person, which the same
 * admission decides again. The answers go to a model, so Core refuses what only a person may decide.
 */
export function registerRemoteMcpRoutes(app: CoreApp, services: CoreServices): void {
  const { admission, callable, invoke, readiness, releaseIdentity, runtimeConfig } = services;
  const workContext = createWorkContext(services);

  const exposure = () => ({
    coreDb: admission,
    policy: runtimeConfig.current().openKitConfig.policy?.mediation,
    exposure: NON_API_EXPOSURE_DEFINITIONS['ALL /mcp'].exposure,
  });
  const requireExposure = (isAvailable: boolean) => {
    if (!isAvailable)
      throw new OperationError('route_group_unavailable', 'MCP resource is unavailable.', 403);
  };

  app.post('/mcp', async (c) => {
    const actor = c.get('actor');
    const record = (facts: RemoteMcpRequestRecord) =>
      recordRemoteMcpRequest(admission, actor, facts);
    try {
      requireExposure(await PolicyInterception.isExposureAvailableOffMain(exposure()));
    } catch (error) {
      const refusal = projectOperationError(error);
      await record({
        outcome: refusal?.status === 403 ? 'denied' : 'failed',
        errorCode: refusal?.code,
      });
      return asOperationError(error, refusal, actor);
    }

    let calls = 0;
    const server = new Server(
      { name: 'openkit', version: releaseIdentity.releaseTag ?? 'unreleased' },
      { capabilities: { tools: {} }, instructions: REMOTE_MCP_INSTRUCTIONS }
    );
    const entry = entryOf(actor, c.req.raw.signal);
    server.setRequestHandler('tools/list', async () => {
      calls += 1;
      // Written first, so that nothing waits between what the person may call and the reply.
      await record({ outcome: 'succeeded' });
      return { tools: toolsFor(await callableNow(entry)) };
    });
    server.setRequestHandler('tools/call', async ({ params }) => {
      calls += 1;
      return await answerCall(params, entry, record);
    });
    const response = await serveStatelessMcp(c.req.raw, undefined, () => server);
    if (calls === 0) await record({ outcome: response.ok ? 'succeeded' : 'failed' });
    return response;
  });

  // There is no session, so there is no stream to open and nothing to end.
  app.all('/mcp', (c) => {
    c.header('Allow', 'POST');
    return c.json({ error: { code: 'method_not_allowed', message: 'Send a POST request.' } }, 405);
  });

  const entryOf = (actor: Actor, signal: AbortSignal) =>
    ({
      kind: 'public',
      actor,
      delivery: 'model',
      ingress: 'remote-mcp',
      signal,
      // It runs with the authority facts of the call, so a switch that turns off counts at once.
      recheckEntry: () => requireExposure(PolicyInterception.isExposureAvailable(exposure())),
    }) as const satisfies OperationInvocationContext;
  type ModelEntry = ReturnType<typeof entryOf> &
    Pick<OperationInvocationContext, 'observeDecision'>;
  type ToolCall = { name: string; arguments?: Record<string, unknown> | undefined };

  const acceptsChange = ({ definition }: OfferedOperation) =>
    !definition.mutating || readiness().acceptingProductWork;

  /** What this person may call now, which is all that the agent is told about. */
  const callableNow = async (entry: ModelEntry): Promise<IsCallable> => {
    const ids = await callable(entry);
    return (operation) => ids.has(operation.id) && acceptsChange(operation);
  };

  /**
   * Runs one Tool call and records it. A refusal is a Tool result, so that the agent can read it.
   *
   * The record makes the reply wait. The last step therefore asks admission once about everything that
   * the answer rests on, and an answer that would be another one now is not given: Core answers again.
   * A change observes no decision, so it runs once and its outcome is told as it is.
   */
  async function answerCall(
    call: ToolCall,
    caller: ModelEntry,
    record: (facts: RemoteMcpRequestRecord) => Promise<void>
  ): Promise<CallToolResult> {
    /** Records how the call ended. A lost record goes to the operator and never changes that end. */
    const isRecorded = (facts: RemoteMcpRequestRecord) =>
      record(facts).then(
        () => true,
        (lost: unknown) => {
          logRedactedErrorCause('remote_mcp_audit_lost', lost);
          return false;
        }
      );
    for (let turn = 0; turn < ANSWERS; turn += 1) {
      const decisions: AnswerDecision[] = [];
      const entry = {
        ...caller,
        observeDecision: (decision: AnswerDecision) => void decisions.push(decision),
      };
      const { target, content, refusal } = await answer(call, entry, caller);
      const hasRecord = await isRecorded(
        refusal
          ? { ...target, outcome: outcomeOf(refusal), errorCode: refusal.code }
          : { ...target, outcome: 'succeeded' }
      );
      if (!(await stillDecided(admission, caller, decisions))) continue;
      if (refusal) return { isError: true, content: [asText(refusal)] };
      return { content: hasRecord ? content : [...content, asText(RECORD_UNKNOWN)] };
    }
    const errorCode = 'access_changing';
    await isRecorded({ outcome: 'failed', errorCode });
    const message = 'Your access changed while Core answered. Send the call again.';
    return {
      isError: true,
      content: [asText(refusalOf(new OperationError(errorCode, message, 503)))],
    };
  }

  /** Runs one Tool call. A read reports to `entry` what it rests on, and a change does not. */
  async function answer(
    { name, arguments: args = {} }: ToolCall,
    entry: ModelEntry,
    changing: ModelEntry
  ) {
    /** Only an id of the catalog and a UUID go to the Audit, never what the agent wrote. */
    const target: { operationId?: string; requestId?: string } = {};

    const run = async (
      operation: OfferedOperation,
      input: Record<string, unknown>,
      named?: string
    ) => {
      const { id, definition } = operation;
      // What identifies the request can stand beside the input or, where the operation has it, in it.
      const requestId = named ?? RequestIdSchema.safeParse(input.requestId).data;
      if (requestId) target.requestId = requestId;
      if (!acceptsChange(operation))
        throw new OperationError(
          'product_work_unavailable',
          'NanoCore is not accepting product work during the current boot readiness state.',
          503
        );
      const bound = requestId ? bindRequestId(id, definition, input, requestId) : input;
      return await invoke(id, bound as OperationInput<typeof id>, {
        ...(definition.mutating ? changing : entry),
        ...(requestId ? { publicRequestId: requestId } : {}),
      });
    };

    const use = (id: string): OfferedOperation => {
      const operation = knownOperation(id);
      target.operationId = operation.id;
      requireOffered(operation);
      return operation;
    };

    const tell = async (): Promise<CallToolResult['content']> => {
      switch (name) {
        case 'openkit_search': {
          const wanted = searchInput.parse(args);
          return [
            asText(
              wanted.kind === 'skill'
                ? await searchSkills(wanted, entry)
                : searchOperations(wanted.query, await callableNow(entry))
            ),
          ];
        }
        case 'openkit_guide': {
          const { workspaceId } = guideInput.parse(args);
          const guide = { type: 'text' as const, text: REMOTE_MCP_GUIDE };
          const context = await workContext(entry, workspaceId);
          return context ? [guide, { type: 'text', text: context }] : [guide];
        }
        case 'openkit_describe': {
          const operation = knownOperation(describeInput.parse(args).operation);
          requireOffered(operation);
          requireCallable(operation, await callableNow(entry));
          requireFallback(operation);
          return [asText(describeOperation(operation))];
        }
        case 'openkit_read': {
          const { operation: id, input } = readInput.parse(args);
          const operation = use(id);
          requireFallback(operation);
          requireEffect(operation, false);
          return [asText(await run(operation, input))];
        }
        case 'openkit_call': {
          const { operation: id, input, requestId } = callInput.parse(args);
          const operation = use(id);
          requireFallback(operation);
          requireEffect(operation, true);
          return [asText(await run(operation, input, requestId))];
        }
        default: {
          const id = nativeOperation(name);
          if (!id) throw new OperationError('unsupported_operation', 'Unknown Tool.', 400);
          const result = await run(use(id), args);
          return id === 'catalog.skill-content-read' && args.path === 'SKILL.md'
            ? await readableSkill(args, result as SkillContent, entry)
            : [asText(result)];
        }
      }
    };

    try {
      return { target, content: await tell() };
    } catch (error) {
      return { target, refusal: refusalOf(error) };
    }
  }

  type SkillContent = OperationOutput<'catalog.skill-content-read'>;

  /** Adds to the exact bytes of a Skill document its text and the names of its other files. */
  async function readableSkill(
    { workspaceId, skillId, digest }: Record<string, unknown>,
    document: SkillContent,
    entry: ModelEntry
  ): Promise<CallToolResult['content']> {
    const { version } = await invoke(
      'catalog.skill-version-read',
      { workspaceId, skillId, digest } as OperationInput<'catalog.skill-version-read'>,
      entry
    );
    if (version.contentState !== 'retained')
      throw new OperationError(
        'resource_unavailable',
        'The content of this Skill version is not available.',
        503
      );
    return [
      asText(document),
      { type: 'text', text: Buffer.from(document.contentBase64, 'base64').toString('utf8') },
      asText({ inventory: version.inventory.filter(({ kind }) => kind === 'file') }),
    ];
  }

  /** Finds Skills by what their Workspaces list. Each Workspace is read as an ordinary call. */
  async function searchSkills(
    { query, workspaceId }: z.output<typeof searchInput>,
    entry: ModelEntry
  ) {
    const workspaceIds = workspaceId
      ? [workspaceId]
      : (await invoke('workspace.list', {}, entry)).items.map(({ workspace }) => workspace.id);
    const skillsOf = async (id: string) => {
      const { skills } = await invoke('catalog.read', { workspaceId: id }, entry).catch(
        (error: unknown) => {
          // The access to one of all Workspaces can end during the search. It then has no Skill here.
          if (
            !workspaceId &&
            error instanceof OperationError &&
            error.code === WORKSPACE_ACCESS_DENIED.code
          )
            return { skills: [] };
          throw error;
        }
      );
      return skills.flatMap((skill) => {
        const usable = usableSkill(skill);
        if (!usable) return [];
        const { skillId, name, description } = usable;
        return [
          {
            id: skillId,
            text: `${name} ${description ?? ''}`,
            row: { workspaceId: id, ...usable },
          },
        ];
      });
    };
    const found: Awaited<ReturnType<typeof skillsOf>> = [];
    for (let from = 0; from < workspaceIds.length; from += CATALOGS_AT_ONCE) {
      const batch = workspaceIds.slice(from, from + CATALOGS_AT_ONCE);
      found.push(...(await Promise.all(batch.map(skillsOf))).flat());
    }
    return rank(query, found);
  }
}

const outcomeOf = ({ status }: { readonly status: number }) =>
  status === 401 || status === 403 ? 'denied' : 'failed';

/** What the agent reads about a failure. An unexpected one tells nothing about its cause. */
function refusalOf(error: unknown) {
  const refusal = projectOperationError(error);
  if (refusal) return refusal;
  if (error instanceof z.ZodError)
    return {
      code: 'invalid_request',
      message: 'Invalid Tool input.',
      status: 400,
      details: { issues: error.issues.map(({ path, message }) => ({ path, message })) },
    };
  logRedactedErrorCause('remote_mcp_call_failed', error);
  return {
    code: 'operation_failed',
    message: 'Operation failed. Inspect the owner outcome before retrying.',
    status: 500,
  };
}
