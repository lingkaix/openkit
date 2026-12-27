import { createReadStream } from 'node:fs';
import { posix } from 'node:path';
import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  operationToolName,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { deriveEntityId, MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import type { CoreServices } from '../composition/core-module.js';
import { MAX_ARTIFACT_MATERIAL_TEXT_BYTES } from '../files/file-records.js';
import { queryCardGraph } from '../goals/goal-board-check.js';
import { goalOperations } from '../goals/goal-commands.js';
import { projectGoalKnowledgePages } from '../goals/goal-knowledge-projection.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { answerTooLong } from '../knowledge/knowledge-answer.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { OPENKIT_WORK_MCP_ID } from './built-in-tool-servers.js';
import { createWorkPeerTools } from './openkit-work-peers.js';
import { createWorkSourceTools } from './openkit-work-sources.js';
import {
  OPENKIT_WORK_CATALOG_DIGEST,
  OPENKIT_WORK_TOOLS,
  parseToolArguments as parse,
  WorkEventAdmitArgsSchema,
  WorkGoalCardProposeArgsSchema,
  WorkGoalEntryAddArgsSchema,
  WorkGoalGraphArgsSchema,
  WorkGoalReadArgsSchema,
  WorkKnowledgeAskArgsSchema,
  WorkKnowledgeTellArgsSchema,
  WorkRequestInputArgsSchema,
  WorkSubmitArtifactArgsSchema,
} from './openkit-work-supply.js';
import { requireGivenMaterial } from './worker-context-record.js';
import { createSecretCheck } from './worker-file-secrets.js';
import { availableOperations, requestOfCall, workerEntry } from './worker-operation-entry.js';
import { workerToolOperations } from './worker-tool-operations.js';
import type {
  CallingWorker,
  CheckedCall,
  ToolResult,
  ToolServer,
  ToolUse,
} from './worker-tool-server.js';

/*
 * The Tools of OpenKit itself, with which a running Worker asks a person and hands in its results.
 * Everything that they do belongs to the running Turn.
 */

/** What a person can be asked in one request. */
const QUESTION_BYTES = 16 * 1024;

/** The operations of the Knowledge Manager that a Worker may use, by the name of their Tool. */
const KNOWLEDGE_TOOLS = new Map(
  (['knowledge.ask', 'knowledge.tell'] as const satisfies readonly JsonOperationId[]).map((id) => [
    operationToolName(id),
    id,
  ])
);

/** One finished file that the Host copied out of the Sandbox of a running Worker. */
export interface CapturedWorkerFile {
  readonly path: string;
  readonly byteLength: number;
  readonly contentDigest: string;
  /** The credentials that this Worker holds. They must not appear in the file. */
  readonly secrets: readonly string[];
  readonly remove: () => Promise<void>;
}

/** Copies one file of a running Worker, or answers null when the file does not exist. */
export type CaptureWorkerFile = (input: {
  readonly turnId: string;
  readonly requestId: string;
  /** Path below the directory of all Worker sessions in the Sandbox. */
  readonly relativePath: string;
  readonly maxByteLength: number;
  readonly signal: AbortSignal;
}) => Promise<CapturedWorkerFile | null>;

/** Refuses bytes that are no UTF-8 text. A person reads and edits a Material as text. */
function createTextCheck() {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const read = (bytes?: Buffer) => {
    try {
      decoder.decode(bytes, { stream: bytes !== undefined });
    } catch (cause) {
      throw new OperationError(
        'invalid_request',
        'A new revision of a Material has to be UTF-8 text.',
        400,
        { cause }
      );
    }
  };
  return { write: read, end: () => read() };
}

type Tool = (worker: CallingWorker, value: unknown, use: ToolUse) => CheckedCall;

/** The storage of the Workspace, and the start of each request that a Worker makes there. */
export async function connectWorker(
  dataRoot: string,
  { environment, caller }: CallingWorker,
  signal: AbortSignal
) {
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
}

/** Opens the Tools of OpenKit for the package of one Worker. */
export function createOpenkitWorkTools(
  services: CoreServices,
  captureFile: CaptureWorkerFile
): (environment: AgentEnvironmentPackage) => ToolServer {
  const { dataRoot } = services;
  const ask: Tool = (worker, value, { signal }) => {
    const { requestId, prompt, questions } = parse(WorkRequestInputArgsSchema, value);
    if (questions.some(({ isSecret }) => isSecret))
      throw new OperationError(
        'secret_input_not_supported',
        'A question cannot ask for a secret. Ask the person to set it up in the Vault.',
        400
      );
    if (Buffer.byteLength(JSON.stringify({ prompt, questions })) > QUESTION_BYTES)
      throw new OperationError('invalid_request', 'The questions are too long.', 400);
    const run = async (callId: string) => {
      const { client, target, request } = await connectWorker(dataRoot, worker, signal);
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
    return { run };
  };

  const submit: Tool = (worker, value, { signal, authorize }) => {
    const submission = parse(WorkSubmitArtifactArgsSchema, value);
    const { requestId, path, kind, title, mediaType, materialProposal } = submission;
    const relativePath = sessionPath(worker.environment, path);
    const { snapshotId, scope } = worker.environment;
    const artifactId = deriveEntityId('ar', [snapshotId, scope.turnId, requestId]);
    const meaning = sha256CanonicalJson(submission);
    const run = async (callId: string) => {
      await authorize('artifact.write');
      const { client, target, request } = await connectWorker(dataRoot, worker, signal);
      const { ops } = workerToolOperations;
      const known = { ...request, requestId, artifactId, meaning };
      if (await client.read(target, ops.submitted, known, { signal })) return { artifactId };
      const base =
        materialProposal &&
        (await requireGivenMaterial(
          { ...workspaceHistory(dataRoot, scope.workspaceId, worker.caller), signal },
          scope,
          materialProposal
        ));
      if (base && base.mediaType !== mediaType)
        throw new OperationError(
          'invalid_request',
          `A new revision of this Material needs the media type ${base.mediaType}.`,
          400
        );

      const { turnId } = scope;
      const maxByteLength = base ? MAX_ARTIFACT_MATERIAL_TEXT_BYTES : MAX_ARTIFACT_FILE_BYTES;
      const file = await captureFile({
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
        const text = base && createTextCheck();
        for await (const chunk of createReadStream(file.path, { signal })) {
          check(chunk as Buffer);
          text?.write(chunk as Buffer);
        }
        text?.end();
        // Copying a large file takes time, and the person can lose access meanwhile.
        const { caller } = await authorize('artifact.write');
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
            launchId: scope.launchId,
            capabilityCallId: callId,
            kind,
            title,
            mediaType,
            byteLength,
            contentDigest,
            payloadPath,
            materialProposal: materialProposal ?? null,
          },
          { signal }
        );
      } finally {
        await file.remove();
      }
      return { artifactId };
    };
    return { answer: { artifactId }, run };
  };

  const askKnowledge: Tool = ({ environment }, value, use) => {
    const input = parse(WorkKnowledgeAskArgsSchema, value);
    const run = async (callId: string) => {
      const definition = OPERATION_DEFINITIONS['knowledge.ask'];
      const entry = workerEntry(environment, definition, requestOfCall(callId), use);
      return await services.invoke('knowledge.ask', input, entry);
    };
    return { run, answersFromKnowledge: true, tooLong: answerTooLong };
  };

  const tellKnowledge: Tool = ({ environment }, value, use) => {
    const input = parse(WorkKnowledgeTellArgsSchema, value);
    const run = async (callId: string) => {
      const definition = OPERATION_DEFINITIONS['knowledge.tell'];
      const entry = workerEntry(environment, definition, requestOfCall(callId), use);
      return await services.invoke('knowledge.tell', input, entry);
    };
    return { run };
  };

  const admitEvent: Tool = ({ environment }, value, use) => {
    const input = parse(WorkEventAdmitArgsSchema, value);
    const run = async (callId: string) => {
      const definition = OPERATION_DEFINITIONS['automation.event-admit'];
      const entry = workerEntry(environment, definition, requestOfCall(callId), use);
      return await services.invoke('automation.event-admit', input, entry);
    };
    return { run };
  };

  const requireWorkerGoalContext = async (worker: CallingWorker, signal: AbortSignal) => {
    const { client, target, request } = await connectWorker(dataRoot, worker, signal);
    const goalCtx = await client.read(
      target,
      goalTaskOperations.ops.context,
      {
        workspaceId: request.workspaceId,
        threadId: request.threadId,
        turnId: request.turnId,
        caller: request.caller,
      },
      { signal }
    );
    if (!goalCtx) {
      throw new OperationError(
        'not_found',
        'This Worker Turn does not belong to an active Goal Task.',
        404
      );
    }
    return { client, target, request, goalCtx };
  };

  const projectWorkerGoalView = <T extends Parameters<typeof projectGoalKnowledgePages>[1]>(
    view: T,
    caller: CallingWorker['caller'],
    outputThreadId: string,
    signal: AbortSignal
  ) =>
    projectGoalKnowledgePages(dataRoot, view, caller, {
      outputThreadId,
      toModel: true,
      signal,
    });

  const goalRead: Tool = (worker, value, { signal }) => {
    parse(WorkGoalReadArgsSchema, value);
    const run = async (): Promise<ToolResult> => {
      const { client, target, request, goalCtx } = await requireWorkerGoalContext(worker, signal);
      const rawView = await client.read(
        target,
        goalOperations.ops.read,
        {
          outputThreadId: request.threadId,
          workspaceId: request.workspaceId,
          threadId: goalCtx.goalThreadId,
          goalId: goalCtx.goalId,
          caller: request.caller,
        },
        { signal }
      );
      const view = await projectWorkerGoalView(rawView, request.caller, request.threadId, signal);
      return { ...view };
    };
    return { run };
  };

  const goalGraph: Tool = (worker, value, { signal }) => {
    const { cardId } = parse(WorkGoalGraphArgsSchema, value);
    const run = async (): Promise<ToolResult> => {
      const { client, target, request, goalCtx } = await requireWorkerGoalContext(worker, signal);
      const rawView = await client.read(
        target,
        goalOperations.ops.read,
        {
          outputThreadId: request.threadId,
          workspaceId: request.workspaceId,
          threadId: goalCtx.goalThreadId,
          goalId: goalCtx.goalId,
          caller: request.caller,
        },
        { signal }
      );
      const view = await projectWorkerGoalView(rawView, request.caller, request.threadId, signal);
      const graph = queryCardGraph(view.cards, cardId ?? goalCtx.card.cardId);
      return { ...graph };
    };
    return { run };
  };

  const goalEntryAdd: Tool = (worker, value, { signal, authorize }) => {
    const { requestId, entry } = parse(WorkGoalEntryAddArgsSchema, value);
    const run = async (): Promise<ToolResult> => {
      const { client, target, request, goalCtx } = await requireWorkerGoalContext(worker, signal);
      // Bind goalId, cardId, targetThreadId, and targetTurnId strictly from Core's Task link.
      const boundEntry = {
        ...entry,
        goalId: goalCtx.goalId,
        cardId: goalCtx.card.cardId,
        cardRevision: goalCtx.card.revision,
      };
      const current = await authorize();
      const { value: result } = await client.write(
        target,
        goalOperations.ops['goal.entry.add'],
        {
          workspaceId: request.workspaceId,
          threadId: goalCtx.goalThreadId,
          goalId: goalCtx.goalId,
          requestId,
          caller: current.caller,
          actor: { userId: current.userId, kind: 'local' },
          workerIntentRevision: goalCtx.intentRevision,
          operation: 'goal.entry.add',
          contentRoot: contentMount(dataRoot, {
            kind: 'workspace',
            workspaceId: request.workspaceId,
          }).root,
          entry: boundEntry,
          workerTurnId: request.turnId,
          targetThreadId: request.threadId,
          targetTurnId: request.turnId,
        },
        { signal }
      );
      const projected = await projectWorkerGoalView(
        result,
        current.caller,
        request.threadId,
        signal
      );
      return { ...projected };
    };
    return { run };
  };

  const goalCardPropose: Tool = (worker, value, { signal, authorize }) => {
    const args = parse(WorkGoalCardProposeArgsSchema, value);
    const run = async () => {
      const { client, target, request, goalCtx } = await requireWorkerGoalContext(worker, signal);
      const current = await authorize();
      const { value: result } = await client.write(
        target,
        goalOperations.ops['goal.card.create'],
        {
          workspaceId: request.workspaceId,
          threadId: goalCtx.goalThreadId,
          goalId: goalCtx.goalId,
          requestId: args.requestId,
          caller: current.caller,
          actor: { userId: current.userId, kind: 'local' },
          workerIntentRevision: goalCtx.intentRevision,
          operation: 'goal.card.create',
          targetThreadId: request.threadId,
          workerTurnId: request.turnId,
          contentRoot: contentMount(dataRoot, {
            kind: 'workspace',
            workspaceId: request.workspaceId,
          }).root,
          description: args.description,
          // Point 21: Worker-proposed cards are always recorded as 'proposed', never selected.
          disposition: 'proposed',
          ...(args.acceptanceCriteria ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
          ...(args.line !== undefined ? { line: args.line } : {}),
          ...(args.labels ? { labels: args.labels } : {}),
          ...(args.parentCardId !== undefined ? { parentCardId: args.parentCardId } : {}),
          ...(args.dependsOn ? { dependsOn: args.dependsOn } : {}),
        },
        { signal }
      );
      return projectWorkerGoalView(result, current.caller, request.threadId, signal);
    };
    return { run };
  };

  const peers = createWorkPeerTools(services);
  const sources = createWorkSourceTools(services);
  const SOURCE_TOOLS = new Set(['work_source_read', 'work_source_search', 'work_source_view']);
  const GOAL_TOOLS = new Set([
    'work_goal_read',
    'work_goal_graph',
    'work_goal_entry_add',
    'work_goal_card_propose',
  ]);

  /** The Tools that work today. The others are not offered, so no agent plans with them. */
  const tools: ReadonlyMap<string, Tool> = new Map([
    ['work_input_request', ask],
    ['work_peer_list', peers.list],
    ['work_peer_read', peers.read],
    ['work_artifact_submit', submit],
    ['work_source_read', sources.read],
    ['work_source_search', sources.search],
    ['work_source_view', sources.view],
    ['work_goal_read', goalRead],
    ['work_goal_graph', goalGraph],
    ['work_goal_entry_add', goalEntryAdd],
    ['work_goal_card_propose', goalCardPropose],
    [operationToolName('knowledge.ask'), askKnowledge],
    [operationToolName('knowledge.tell'), tellKnowledge],
    [operationToolName('automation.event-admit'), admitEvent],
  ]);

  /**
   * The Tools that no administrator turned off. The Tools for sources are offered when the package of
   * the Worker has a source, and Goal Tools only when this Worker runs for a Goal Task.
   */
  async function offered(
    environment: AgentEnvironmentPackage,
    signal: AbortSignal
  ): Promise<ReadonlySet<string>> {
    const isGoalTask = await (async () => {
      try {
        const client = getCoreStorageClient(dataRoot);
        const target = await workspaceTarget(dataRoot, environment.scope.workspaceId, {
          access: 'read',
          signal,
        });
        const scope = await client.read(
          target,
          goalTaskOperations.ops.scope,
          {
            workspaceId: environment.scope.workspaceId,
            threadId: environment.scope.threadId,
            turnId: environment.scope.turnId,
            caller: { kind: 'core' },
          },
          { signal }
        );
        return scope !== null;
      } catch {
        return false;
      }
    })();
    const [available, hasSources] = await Promise.all([
      availableOperations(services, [...KNOWLEDGE_TOOLS.values(), 'automation.event-admit']),
      sources.hasSources(environment, signal),
    ]);
    const paused = Boolean(services.runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
    return new Set(
      [...tools.keys()].filter((name) => {
        if (SOURCE_TOOLS.has(name)) return hasSources;
        if (GOAL_TOOLS.has(name)) return isGoalTask;
        if (name === operationToolName('automation.event-admit'))
          return !paused && available.has('automation.event-admit');
        const operation = KNOWLEDGE_TOOLS.get(name);
        return !operation || available.has(operation);
      })
    );
  }

  return (environment) => ({
    id: OPENKIT_WORK_MCP_ID,
    catalogRevision: OPENKIT_WORK_CATALOG_DIGEST,
    needsRunningTurn: true,
    givesMcpResults: false,
    supplies: (toolName) => tools.has(toolName),
    describe: async ({ signal }) => ({
      transport: 'builtin',
      health: 'ready',
      toolNames: [...(await offered(environment, signal))],
    }),
    list: async ({ signal }) => {
      const names = await offered(environment, signal);
      return OPENKIT_WORK_TOOLS.filter(({ name }) => names.has(name)).map(
        ({ name, description, inputSchema }) => ({
          name,
          description:
            name === 'work_artifact_submit'
              ? `${description} ${eligibleRoots(environment)}`
              : description,
          inputSchema,
        })
      );
    },
    find: async (toolName, use) => {
      if (
        (toolName === operationToolName('automation.event-admit') ||
          SOURCE_TOOLS.has(toolName) ||
          GOAL_TOOLS.has(toolName)) &&
        !(await offered(environment, use.signal)).has(toolName)
      )
        return null;
      const tool = tools.get(toolName);
      return tool
        ? { schemaSnapshotId: null, check: (worker, input) => tool(worker, input, use) }
        : null;
    },
  });
}

/** What the agent gets for a request that waits for a person, or waited for one. */
export const pendingResult = (
  kind: 'approval' | 'user-input',
  requestId: string,
  endsWithTurn = false
): ToolResult => ({
  status: kind === 'approval' ? 'pending-approval' : 'pending-input',
  requestId,
  nextStep: `${WAITING_OPENING[kind]} ${endsWithTurn ? THIS_TURN : LATER_TURN}`,
});

/** The first thing the agent reads: nothing is done yet, and it must not say that it is. */
const WAITING_OPENING = {
  approval:
    'OpenKit did not run this call. It sent the call to a person for approval first. Do not report the call as done; say that it was sent for approval. This result does not tell you what the person decided.',
  'user-input':
    'OpenKit sent this question to a person. This result is not the answer. Do not report the question as answered; say that you asked it.',
} as const;

const LATER_TURN =
  'The outcome arrives as input of a later Turn. Continue with other work or finish this Turn. Do not wait, and do not call again to get it.';

const THIS_TURN =
  'This request ends when this Turn ends. If a person approves it before then, OpenKit runs the call itself, and the result arrives as input of a later Turn. Continue with other work of this Turn. Do not wait for the decision, and do not call again. When no other work is left, finish this Turn; a later Turn can ask again.';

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
