import { createReadStream } from 'node:fs';
import { posix } from 'node:path';
import { Server } from '@modelcontextprotocol/server';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  MAX_ARTIFACT_FILE_BYTES,
  type PolicyDocumentV1,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  finishCapabilityCallOffMain,
  mcpToolContactUsage,
  type StartedCapabilityCall,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import { serveStatelessMcp } from '../mcp-stateless-http.js';
import {
  OperationError,
  WORKSPACE_ACCESS_DENIED,
  WorkerControlGatewayError,
} from '../operation-error.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
import {
  type PreparedControlPermissionDecision,
  recordPermissionDecisionOffMain,
} from '../policy/policy-storage.js';
import { selectHumanToolConditions } from '../policy/statements.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import type { CapturedCall } from './approved-commands.js';
import {
  OPENKIT_WORK_CATALOG_DIGEST,
  OPENKIT_WORK_MCP_ID,
  OPENKIT_WORK_TOOLS,
  WorkRequestInputArgsSchema,
  WorkSubmitArtifactArgsSchema,
} from './openkit-work-supply.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import { createSecretCheck } from './worker-file-secrets.js';
import { workerToolOperations } from './worker-tool-operations.js';

/** A request can carry a question or the description of a file, never the file itself. */
const REQUEST_BYTES = 512 * 1024;
/** What a person can be asked in one request. */
const QUESTION_BYTES = 16 * 1024;

/** One finished file that the Host copied out of the Sandbox of a running Worker. */
export interface CapturedWorkerFile {
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
  /** The credentials that this Worker holds. They must not appear in the file. */
  readonly secrets: readonly string[];
  readonly remove: () => Promise<void>;
}

/** Live objects of Execution that a Tool call needs. */
export interface WorkerToolPorts {
  readonly gateway: Pick<WorkerControlGateway, 'authenticatePackageToken'>;
  readonly readWorkerAdmission: (scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }) => Promise<SchedulerAdmissionAuthorityRecord | null>;
  /** Copies one file of a running Worker, or answers null when the file does not exist. */
  readonly captureFile: (input: {
    readonly turnId: string;
    readonly requestId: string;
    /** Path below the directory of all Worker sessions in the Sandbox. */
    readonly relativePath: string;
    readonly maxByteLength: number;
    readonly signal: AbortSignal;
  }) => Promise<CapturedWorkerFile | null>;
  /** The credentials that the running Worker of a Turn holds. */
  readonly secretsOf: (turnId: string) => readonly string[];
}

/** A Worker with a current token, and the person on whose authority it acts at this moment. */
interface CallingWorker {
  readonly environment: AgentEnvironmentPackage;
  readonly userId: string;
  readonly caller: StorageCaller;
}

type ToolResult = Readonly<Record<string, unknown>>;

/** One call whose arguments are right. */
interface CheckedCall {
  /** What the call answers once it succeeded, when its arguments alone tell it. */
  readonly answer?: ToolResult;
  /** Has the effect. It runs at most once for a call, and only when the call may run. */
  readonly use: (context: {
    readonly callId: string;
    readonly signal: AbortSignal;
    /** Proves the authority of the Worker again, after something that took long. */
    readonly recheck: () => Promise<CallingWorker>;
  }) => Promise<ToolResult>;
}

/** Checks what the model sent. */
type Tool = (worker: CallingWorker, value: unknown) => CheckedCall;

/** How one call ended: for the agent, for its record and for the person who approved it. */
interface CallEnd {
  readonly status: 'succeeded' | 'denied' | 'failed' | 'unknown';
  readonly code: string | null;
  readonly result: ToolResult;
}

/** One call as the Worker sent it. */
interface ToolCall {
  readonly id: string;
  readonly toolName: string;
  readonly input: unknown;
}

/** What the checks before a call decided: who may do what, or how the call ends without an effect. */
type CallCheck = { readonly policyRevision: string } & (
  | { readonly refusal: CallEnd }
  | {
      readonly refusal?: undefined;
      readonly worker: CallingWorker;
      readonly call: CheckedCall;
      readonly needsApproval: boolean;
    }
);

/** The method of the protocol that all these calls use. */
const TOOL_CALL = 'tools/call';

/** The decision about an approved call is stored when it runs, under the identity of its request. */
const APPROVED_CALL_ENGINE = 'nanocore-workspace-role-policy:v1';

const LATER_TURN =
  'The outcome arrives as input of a later Turn. Continue with other work or finish this Turn. Do not wait, and do not call again to get it.';

/**
 * Serves the Tools of OpenKit to a running Worker, as one MCP server over HTTP.
 *
 * The token of the Worker names its Turn; nothing that the model sends does. Before each call Core
 * checks the token, the person that the Worker acts for and the Policy again, and the storage
 * operation checks the membership and the Turn once more in its own transaction. A refusal that the
 * agent can act on is the result of the Tool. A Worker without authority gets no Tool at all.
 */
export function createWorkerTools(
  { admission, dataRoot, runtimeConfig, shutdown }: CoreServices,
  ports: WorkerToolPorts
): { readonly mountRoutes: (app: CoreApp) => void; readonly capturedCall: CapturedCall } {
  const authenticate = async (authorization: string | null): Promise<CallingWorker> =>
    actingFor(
      await ports.gateway.authenticatePackageToken(authorization, { tokenFamily: 'capability' })
    );

  /** Proves that the person of this Worker may still act here, and that the Worker may act for them. */
  async function actingFor(environment: AgentEnvironmentPackage): Promise<CallingWorker> {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const record = await ports.readWorkerAdmission({
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId: environment.snapshotId,
    });
    if (!record) throw turnIsOver();
    const userId = responsibleUserIdForActor(triggerActor);
    const authority = await withWorkerWorkspaceMembership(
      admission,
      selectorForSchedulerAdmission(record),
      () =>
        currentWorkerLineageWorkspaceAuthority(admission, record, triggerActor, 'tool.use', true)
    );
    if (!userId || !authority) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    const isDeploymentAdministrator = authority === 'administrator';
    return { environment, userId, caller: { kind: 'user', userId, isDeploymentAdministrator } };
  }

  const readPolicy = () =>
    readAdmittedPolicyDocumentOffMain(
      dataRoot,
      runtimeConfig.current().openKitConfig.policy?.mediation
    );

  /** What the current Policy says about one Tool for this Worker. */
  function toolConditions({ environment, userId }: CallingWorker, document: PolicyDocumentV1) {
    const { workspaceId, threadId, turnId, triggerActor } = environment.scope;
    return (toolName: string) =>
      selectHumanToolConditions({
        document,
        proposal: {
          workspaceId,
          serverId: OPENKIT_WORK_MCP_ID,
          toolName,
          subject: {
            principal: { kind: 'human', id: userId },
            onBehalfOf: null,
            actor: triggerActor,
            process: { workspaceId, threadId, turnId },
            credentialKind: 'worker-package',
            responsibleHumanId: userId,
          },
          restrictingPrincipals: [{ kind: 'agent', id: environment.agent.agentId }],
        },
        // A restriction stays in force when its author later loses the right to write one.
        authorCurrent: () => true,
      }).map(({ effect }) => effect);
  }

  const connect = async ({ environment, caller }: CallingWorker, signal: AbortSignal) => {
    const { workspaceId, threadId, turnId } = environment.scope;
    const { agentId } = environment.agent;
    return {
      client: getCoreStorageClient(dataRoot),
      target: await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
      request: {
        workspaceId,
        threadId,
        turnId,
        agentId,
        caller,
        workspaceRoot: resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
      },
    };
  };

  const ask: Tool = (worker, value) => {
    const { requestId, prompt, questions } = parse(WorkRequestInputArgsSchema, value);
    if (questions.some(({ isSecret }) => isSecret))
      throw new OperationError(
        'secret_input_not_supported',
        'A question cannot ask for a secret. Ask the person to set it up in the Vault.',
        400
      );
    if (Buffer.byteLength(JSON.stringify({ prompt, questions })) > QUESTION_BYTES)
      throw new OperationError('invalid_request', 'The questions are too long.', 400);
    const use: CheckedCall['use'] = async ({ callId, signal }) => {
      const { client, target, request } = await connect(worker, signal);
      const { value: held } = await client.write(
        target,
        workerToolOperations.ops.ask,
        {
          ...request,
          callId,
          requestId,
          requestItemId: deriveEntityId('it', [requestId, 'request']),
          launchId: worker.environment.scope.launchId,
          responsibleUserId: worker.userId,
          prompt,
          questions,
        },
        { signal }
      );
      return pendingResult('user-input', held);
    };
    return { use };
  };

  const submit: Tool = (worker, value) => {
    const submission = parse(WorkSubmitArtifactArgsSchema, value);
    const { requestId, path, kind, title, mediaType, materialProposal } = submission;
    // A proposal has to start from a revision that the Worker received, and none receives any yet.
    if (materialProposal)
      throw new OperationError(
        'invalid_request',
        'This Turn received no Material, so it cannot propose a new revision of one.',
        400
      );
    const relativePath = sessionPath(worker.environment, path);
    const { snapshotId, scope } = worker.environment;
    const artifactId = deriveEntityId('ar', [snapshotId, scope.turnId, requestId]);
    const meaning = sha256CanonicalJson(submission);
    const use: CheckedCall['use'] = async ({ signal, recheck }) => {
      const { client, target, request } = await connect(worker, signal);
      const { ops } = workerToolOperations;
      const known = { ...request, requestId, artifactId, meaning };
      if (await client.read(target, ops.submitted, known, { signal })) return { artifactId };

      const { turnId } = scope;
      const maxByteLength = MAX_ARTIFACT_FILE_BYTES;
      const file = await ports.captureFile({
        turnId,
        requestId,
        relativePath,
        maxByteLength,
        signal,
      });
      if (!file)
        throw new OperationError('not_found', 'There is no finished file at this path.', 404);
      try {
        const check = createSecretCheck(file.secrets);
        for await (const chunk of createReadStream(file.path, { signal })) check(chunk as Buffer);
        // Copying a large file takes time, and the person can lose access meanwhile.
        const { caller } = await recheck();
        const { byteLength, contentDigest, path: payloadPath } = file;
        const contentRoot = contentMount(dataRoot, {
          kind: 'workspace',
          workspaceId: scope.workspaceId,
        }).root;
        await client.write(
          target,
          ops.submit,
          {
            ...known,
            caller,
            contentRoot,
            kind,
            title,
            mediaType,
            byteLength,
            contentDigest,
            payloadPath,
          },
          { signal }
        );
      } finally {
        await file.remove();
      }
      return { artifactId };
    };
    return { answer: { artifactId }, use };
  };

  /** The Tools that work today. The others are not offered, so no agent plans with them. */
  const tools: ReadonlyMap<string, Tool> = new Map([
    ['work_input_request', ask],
    ['work_artifact_submit', submit],
  ]);

  /** Asks the person to approve this exact call, unless an equal call already waits for them. */
  async function requestApproval(
    worker: CallingWorker,
    call: ToolCall,
    signal: AbortSignal
  ): Promise<ToolResult> {
    const { client, target, request } = await connect(worker, signal);
    const requestId = `ap_${call.id}`;
    const { value: held } = await client.write(
      target,
      workerToolOperations.ops.requestApproval,
      {
        ...request,
        callId: call.id,
        requestId,
        requestItemId: deriveEntityId('it', [requestId, 'request']),
        launchId: worker.environment.scope.launchId,
        packageSnapshotId: worker.environment.snapshotId,
        responsibleUserId: worker.userId,
        serverId: OPENKIT_WORK_MCP_ID,
        catalogRevision: OPENKIT_WORK_CATALOG_DIGEST,
        toolName: call.toolName,
        canonicalArgumentsJson: canonicalJsonText(call.input),
        argumentsDigest: sha256CanonicalJson(call.input),
      },
      { signal }
    );
    return pendingResult('approval', held);
  }

  /**
   * Answers a call that was started before. Its effect never runs a second time: the answer comes
   * from the request that the call raised or joined, or from how the call ended.
   */
  async function repeated(
    worker: CallingWorker,
    { id, ended: end }: Pick<StartedCapabilityCall, 'id' | 'ended'>,
    { answer }: CheckedCall,
    signal: AbortSignal
  ): Promise<CallEnd> {
    const { client, target, request } = await connect(worker, signal);
    const { held } = workerToolOperations.ops;
    const known = await client.read(target, held, { ...request, callId: id }, { signal });
    if (known) {
      const result = pendingResult(known.kind, known.requestId);
      return known.kind === 'approval'
        ? { status: 'denied', code: 'approval_required', result }
        : { status: 'succeeded', code: null, result };
    }
    if (end?.status === 'succeeded' && answer)
      return { status: 'succeeded', code: null, result: answer };
    if (end?.status === 'failed' || end?.status === 'denied')
      return ended(
        end.status,
        end.errorCode ?? 'call_failed',
        'This call ended before without success, and it did not run again. Make a new call to try again.'
      );
    return unknownOutcome();
  }

  /**
   * Answers one call of a Tool and records it. Its start is stored before anything happens, and only
   * the call that stored it has the effect.
   *
   * @param approval The request in which a person approved this exact call, or null. Everything else
   * is still checked, and what these checks decide is stored with the start of the call.
   */
  async function callTool(
    environment: AgentEnvironmentPackage,
    { id, toolName, input }: ToolCall,
    authorize: () => Promise<CallingWorker>,
    approval: { readonly requestId: string; readonly responsibleUserId: string } | null,
    signal: AbortSignal
  ): Promise<CallEnd> {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const { agentId } = environment.agent;
    const owner = { scope: 'workspace', dataRoot, workspaceId } as const;
    const tool = tools.get(toolName);
    const server = `mcp.${OPENKIT_WORK_MCP_ID}`;
    const check = async (): Promise<CallCheck> => {
      let policyRevision = 'unknown';
      try {
        const worker = await authorize();
        const document = await readPolicy();
        policyRevision = policyDigest(document);
        const conditions = toolConditions(worker, document)(toolName);
        // Policy hides a Tool that it prohibits, so a call of it is answered like that of an unknown one.
        if (!tool || conditions.includes('prohibit')) {
          const refusal = ended('denied', 'tool_unavailable', 'This Tool is not available.');
          return { policyRevision, refusal };
        }
        createSecretCheck(ports.secretsOf(turnId))(Buffer.from(textsIn(input).join('\n')));
        const needsApproval = conditions.length > 0;
        return { policyRevision, worker, call: tool(worker, input), needsApproval };
      } catch (error) {
        return { policyRevision, refusal: endFor(error) };
      }
    };
    /** The decision about an approved call, under the identity that its approval gives it. */
    const decisionOf = (
      { policyRevision, refusal }: CallCheck,
      { requestId, responsibleUserId }: NonNullable<typeof approval>,
      isFirst: boolean
    ): PreparedControlPermissionDecision => ({
      decisionId: isFirst
        ? deriveEntityId('pd', ['pending_execution', requestId])
        : allocateEntityId('pd'),
      action: 'tool.use',
      result: refusal ? 'deny' : 'allow',
      reasonCode: refusal ? 'mcp_approval_submission_refused' : 'mcp_approval_grant_reauthorized',
      // One decision settles an approval. A later refusal only names the request.
      approvalId: isFirst ? requestId : null,
      auditActor: { kind: 'user', id: responsibleUserId },
      subjectSummary: { responsibleUserId, agentId },
      resourceSummary: { serverId: OPENKIT_WORK_MCP_ID, toolName },
      contextSummary: {
        capabilityCallId: id,
        humanApprovalRequestId: requestId,
        threadId,
        turnId,
        packageSnapshotId: environment.snapshotId,
        ...(refusal ? { upstreamContacted: false, refusalReason: refusal.code } : {}),
      },
      enforcementPoint: 'approval.respond',
      policyEngineVersion: APPROVED_CALL_ENGINE,
      policySnapshotId: policyRevision,
      now: new Date().toISOString(),
    });
    const first = await check();
    const started = await startCapabilityCallOffMain(owner, {
      callId: id,
      context: {
        workspaceId,
        authorityActor: triggerActor,
        threadId,
        turnId,
        agentId,
        launchId,
        packageSnapshotId: environment.snapshotId,
        family: 'mcp',
        operation: TOOL_CALL,
        // A name that is no Tool comes from the model, so it does not go into the record.
        capabilityId: tool ? `${server}.${toolName}` : server,
        serviceRef: OPENKIT_WORK_MCP_ID,
        redactionClass: 'metadata-only',
      },
      ...(approval ? { decision: decisionOf(first, approval, true) } : {}),
    });
    if (!started.inserted)
      return first.refusal ?? repeated(first.worker, started, first.call, signal);
    let used = false;
    const end =
      first.refusal ??
      (await endOf(async () => {
        // What allowed the call can have changed while its start was written.
        const now = await check();
        if (now.refusal) {
          if (approval)
            await recordPermissionDecisionOffMain(
              dataRoot,
              await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
              { ownerScope: 'workspace', workspaceId, decision: decisionOf(now, approval, false) }
            );
          return now.refusal;
        }
        const { worker, call, needsApproval } = now;
        if (needsApproval && !approval) {
          const result = await requestApproval(worker, { id, toolName, input }, signal);
          return { status: 'denied', code: 'approval_required', result };
        }
        used = true;
        const result = await call.use({ callId: id, signal, recheck: authorize });
        return { status: 'succeeded', code: null, result };
      }));
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: end.status,
      errorCode: end.code,
      ...(used
        ? { usage: { call: started, ...mcpToolContactUsage(new Date().toISOString()) } }
        : {}),
    });
    return end;
  }

  /**
   * Runs a call that a person approved, with the package that its Worker had. The Tools of today all
   * add to the running Turn, so a call that is approved later ends without an effect.
   */
  const capturedCall: CapturedCall = async (request) => {
    const { workspaceId, serverId, launchId, packageDigest, executionCallId, toolName } = request;
    const end = await endOf(async () => {
      if (serverId !== OPENKIT_WORK_MCP_ID || !toolName || !request.canonicalArgumentsJson)
        return ended('denied', 'tool-left-supply', 'This Tool is not available any more.');
      const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId);
      const stored =
        launchId && packageDigest
          ? await findAgentEnvironmentPackageSnapshotOffMain(
              { workspaceId, databasePath },
              { launchId, snapshotId: packageDigest },
              shutdown
            )
          : null;
      if (!stored || !executionCallId) throw turnIsOver();
      const environment = stored.snapshot;
      const input: unknown = JSON.parse(request.canonicalArgumentsJson);
      return callTool(
        environment,
        { id: executionCallId, toolName, input },
        () => actingFor(environment),
        request,
        shutdown
      );
    });
    return {
      disposition:
        end.status === 'succeeded'
          ? 'approved-executed'
          : end.status === 'unknown'
            ? 'outcome-unknown'
            : 'execution-error',
      reason: end.code,
      result: end.result,
    };
  };

  function createServer(
    worker: CallingWorker,
    recheck: () => Promise<CallingWorker>,
    signal: AbortSignal
  ): Server {
    const server = new Server(
      { name: `openkit-${OPENKIT_WORK_MCP_ID}`, version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler('tools/list', async () => {
      const conditionsOf = toolConditions(worker, await readPolicy());
      return {
        tools: OPENKIT_WORK_TOOLS.filter(
          ({ name }) => tools.has(name) && !conditionsOf(name).includes('prohibit')
        ).map(({ name, description, inputSchema }) => ({
          name,
          description:
            name === 'work_artifact_submit'
              ? `${description} ${eligibleRoots(worker.environment)}`
              : description,
          inputSchema: { ...inputSchema, type: 'object' as const },
        })),
      };
    });
    server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
      const { environment } = worker;
      const call = { toolName: params.name, input: params.arguments ?? {} };
      const id = deriveEntityId('cap', [
        'mcp',
        environment.snapshotId,
        OPENKIT_WORK_MCP_ID,
        TOOL_CALL,
        mcpReq.id,
        // A client that starts again counts from the start, so the number alone names no call.
        sha256CanonicalJson(call),
      ]);
      const { status, result } = await endOf(() =>
        callTool(environment, { id, ...call }, recheck, null, signal)
      );
      return {
        ...(status === 'succeeded' ? {} : { isError: true }),
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    });
    return server;
  }

  return {
    capturedCall,
    mountRoutes(app) {
      app.post('/capabilities/mcp/:serverId', bodyLimit({ maxSize: REQUEST_BYTES }), async (c) => {
        const authorization = c.req.header('authorization') ?? null;
        const recheck = () => authenticate(authorization);
        try {
          const worker = await recheck();
          const { mcpServers } = worker.environment.supply;
          const serverId = c.req.param('serverId');
          if (serverId !== OPENKIT_WORK_MCP_ID || !mcpServers.some(({ id }) => id === serverId))
            throw new OperationError('not_found', 'This Turn has no such MCP server.', 404);
          const body: unknown = await c.req.raw
            .clone()
            .json()
            .catch(() => null);
          const signal = AbortSignal.any([c.req.raw.signal, shutdown]);
          return await serveStatelessMcp(c.req.raw, body, () =>
            createServer(worker, recheck, signal)
          );
        } catch (error) {
          if (!(error instanceof OperationError || error instanceof WorkerControlGatewayError))
            throw error;
          const { code, message, status } = error;
          return c.json({ code, message }, status as ContentfulStatusCode);
        }
      });
    },
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const { success, data, error } = schema.safeParse(value);
  if (success) return data;
  const fields = [...new Set(error.issues.map(({ path }) => path.join('.')))].join(', ');
  throw new OperationError('invalid_request', `These arguments are not valid: ${fields}.`, 400);
}

const ended = (status: CallEnd['status'], code: string, message: string): CallEnd => ({
  status,
  code,
  result: { code, message },
});

/** Turns an error into the end of a call. The agent can act on each of them. */
async function endOf(act: () => Promise<CallEnd>): Promise<CallEnd> {
  try {
    return await act();
  } catch (error) {
    return endFor(error);
  }
}

function endFor(error: unknown): CallEnd {
  if (error instanceof OperationError) return ended('failed', error.code, error.message);
  console.warn('A Tool call of a Worker failed.', error);
  return unknownOutcome();
}

const unknownOutcome = () =>
  ended(
    'unknown',
    'outcome_unknown',
    'It is not known whether this call took effect. Make a new call with the same requestId.'
  );

/** What the agent gets for a request that waits for a person, or waited for one. */
const pendingResult = (kind: 'approval' | 'user-input', requestId: string): ToolResult => ({
  status: kind === 'approval' ? 'pending-approval' : 'pending-input',
  requestId,
  nextStep: LATER_TURN,
});

/** Every text that the model sent, at any depth. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, member]) => [key, ...textsIn(member)])
    : [];
}

const turnIsOver = () =>
  new OperationError('turn_not_active', 'The Turn of this Worker does not run any more.', 409);

const outputRoots = ({ workspace }: AgentEnvironmentPackage) =>
  workspace.outputs
    .filter(({ registerAsArtifacts }) => registerAsArtifacts)
    .map(({ path }) => path);

const eligibleRoots = (environment: AgentEnvironmentPackage) =>
  `Eligible roots: ${outputRoots(environment).join(', ')}.`;

/**
 * Where one file that a Worker names is, below the directory of the sessions.
 *
 * The file has to be inside a directory that this Turn may hand in, under its canonical name.
 */
function sessionPath(environment: AgentEnvironmentPackage, path: string): string {
  const isInside = (root: string) => path.startsWith(`${root}/`) && path.length > root.length + 1;
  if (
    posix.normalize(path) !== path ||
    path.endsWith('/') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a name with one is refused.
    /[\\\u0000-\u001f\u007f]/.test(path) ||
    !outputRoots(environment).some(isInside)
  )
    throw new OperationError(
      'invalid_request',
      `Name one file inside an eligible root. ${eligibleRoots(environment)} Copy the file there and use a new requestId.`,
      400
    );
  const { root } = workerSessionInputPaths(environment.scope.launchId);
  return posix.relative(posix.dirname(root), path);
}
