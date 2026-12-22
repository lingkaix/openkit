import { createReadStream } from 'node:fs';
import { posix } from 'node:path';
import { type CallToolResult, Server } from '@modelcontextprotocol/server';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  deriveEntityId,
  MAX_ARTIFACT_FILE_BYTES,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import { serveStatelessMcp } from '../mcp-stateless-http.js';
import {
  OperationError,
  WORKSPACE_ACCESS_DENIED,
  WorkerControlGatewayError,
} from '../operation-error.js';
import { readAdmittedPolicyDocumentOffMain } from '../policy/admitted-document.js';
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
import {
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
}

/** A Worker with a current token, and the person on whose authority it acts at this moment. */
interface CallingWorker {
  readonly environment: AgentEnvironmentPackage;
  readonly userId: string;
  readonly caller: StorageCaller;
}

type ToolRun = (
  worker: CallingWorker,
  value: unknown,
  signal: AbortSignal
) => Promise<Record<string, unknown>>;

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
): { readonly mountRoutes: (app: CoreApp) => void } {
  async function authenticate(authorization: string | null): Promise<CallingWorker> {
    const environment = await ports.gateway.authenticatePackageToken(authorization, {
      tokenFamily: 'capability',
    });
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const record = await ports.readWorkerAdmission({
      workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId: environment.snapshotId,
    });
    const userId = responsibleUserIdForActor(triggerActor);
    const authority =
      record &&
      (await withWorkerWorkspaceMembership(admission, selectorForSchedulerAdmission(record), () =>
        currentWorkerLineageWorkspaceAuthority(admission, record, triggerActor, 'tool.use', true)
      ));
    if (!userId || !authority) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    const isDeploymentAdministrator = authority === 'administrator';
    return { environment, userId, caller: { kind: 'user', userId, isDeploymentAdministrator } };
  }

  /** What the current Policy says about one Tool for this Worker. */
  async function toolConditions({ environment, userId }: CallingWorker) {
    const { mediation } = runtimeConfig.current().openKitConfig.policy ?? {};
    const document = await readAdmittedPolicyDocumentOffMain(dataRoot, mediation);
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

  const ask: ToolRun = async (worker, value, signal) => {
    const { requestId, prompt, questions } = parse(WorkRequestInputArgsSchema, value);
    if (questions.some(({ isSecret }) => isSecret))
      throw new OperationError(
        'secret_input_not_supported',
        'A question cannot ask for a secret. Ask the person to set it up in the Vault.',
        400
      );
    if (Buffer.byteLength(JSON.stringify({ prompt, questions })) > QUESTION_BYTES)
      throw new OperationError('invalid_request', 'The questions are too long.', 400);
    const { client, target, request } = await connect(worker, signal);
    await client.write(
      target,
      workerToolOperations.ops.ask,
      {
        ...request,
        requestId,
        requestItemId: deriveEntityId('it', [requestId, 'request']),
        launchId: worker.environment.scope.launchId,
        responsibleUserId: worker.userId,
        prompt,
        questions,
      },
      { signal }
    );
    return { status: 'pending-input', requestId };
  };

  const submit = async (
    worker: CallingWorker,
    value: unknown,
    signal: AbortSignal,
    recheck: () => Promise<CallingWorker>
  ) => {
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
      createSecretCheck(file.secrets)(Buffer.from(Object.values(submission).join('\n')));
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

  /** The Tools that work today. The others are not offered, so no agent plans with them. */
  const available = (recheck: () => Promise<CallingWorker>): ReadonlyMap<string, ToolRun> =>
    new Map<string, ToolRun>([
      ['work_input_request', ask],
      ['work_artifact_submit', (worker, value, signal) => submit(worker, value, signal, recheck)],
    ]);

  function createServer(
    worker: CallingWorker,
    recheck: () => Promise<CallingWorker>,
    signal: AbortSignal
  ): Server {
    const tools = available(recheck);
    const server = new Server(
      { name: `openkit-${OPENKIT_WORK_MCP_ID}`, version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    server.setRequestHandler('tools/list', async () => {
      const conditionsOf = await toolConditions(worker);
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
    server.setRequestHandler('tools/call', async ({ params }) => {
      const run = tools.get(params.name);
      const conditions = (await toolConditions(worker))(params.name);
      // Policy hides a Tool that it prohibits, so a call of it is answered like that of an unknown one.
      if (!run || conditions.includes('prohibit'))
        return refusal('tool_unavailable', 'This Tool is not available.');
      if (conditions.length > 0)
        return refusal(
          'approval_required',
          'A person has to approve each use of this Tool, and that is not possible for it yet.'
        );
      try {
        const result = await run(worker, params.arguments ?? {}, signal);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof OperationError) return refusal(error.code, error.message);
        console.warn('A Tool call of a Worker failed.', error);
        return refusal(
          'outcome_unknown',
          'The call failed, and it is not known whether it took effect. Repeat it with the same requestId.'
        );
      }
    });
    return server;
  }

  return {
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

const refusal = (code: string, message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ code, message }) }],
  structuredContent: { code, message },
});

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
