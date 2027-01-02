import { createHash } from 'node:crypto';
import {
  type CallToolResult,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
} from '@modelcontextprotocol/server';
import {
  type AgentEnvironmentPackage,
  isBoundedMcpJsonSchema,
  isKnownMcpPersonActionEffect,
  resolveWorkspaceMcpServer,
} from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  ConnectorDigestSchema,
  canonicalJsonText,
  deriveEntityId,
  PolicyActionResourceV1Schema,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  PolicySubjectV1Schema,
  RequestIdSchema,
  responsibleUserIdForActor,
} from '@openkit/protocol';
import {
  effectivePolicyStatementDigest,
  policyDigest,
  sha256CanonicalJson,
} from '@openkit/protocol/digest';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { boundedJsonText } from '../bounded-read-text.js';
import {
  type McpToolDefinitionAdmission,
  readMcpToolSchemaSnapshotOffMain,
} from '../capability/mcp-tool-definitions.js';
import {
  finishCapabilityCallOffMain,
  mcpToolContactUsage,
  readCapabilityAdmissionProofOffMain,
  type StartedCapabilityCall,
  startCapabilityCallOffMain,
} from '../capability/usage-ledger.js';
import {
  MCP_RESULT_MAX_BYTES,
  MCP_RESULT_TOO_LARGE_MESSAGE,
  mcpCallFailure,
  WorkerMcpGatewayCallError,
} from '../capability/worker-mcp-gateway.js';
import {
  hiddenServerMcpIds,
  projectEffectiveWorkspaceMcpCatalog,
} from '../catalog/resource-catalog.js';
import {
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
} from '../catalog/supply-storage.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import { type GoalTaskScope, goalTaskOperations } from '../goals/goal-task-operations.js';
import { evaluateGoalTaskEnvelopeEffect } from '../goals/goal-task-plan.js';
import type { CapturedCall } from '../history/approved-commands.js';
import type { GateRecord } from '../history/gate.js';
import { type ShownCall, serverCallDecisionId } from '../history/server-call-item.js';
import { closedThreadsOf, policyAuthorFacts } from '../history/thread-access.js';
import { redactInternalAgentBeginning, redactInternalAgentText } from '../lib/redaction.js';
import { serveStatelessMcp } from '../mcp-stateless-http.js';
import {
  ActionLoginRequiredError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
  WorkerControlGatewayError,
} from '../operation-error.js';
import {
  readAdmittedPolicyDocumentOffMain,
  resolveAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import { type DeterministicPolicyParticipant, PolicyInterception } from '../policy/interception.js';
import {
  currentWorkspaceAuthority,
  isCurrentServerPolicyAuthor,
  type WorkspaceAuthority,
  type WorkspaceAuthorityOptions,
} from '../policy/operation-authorizer.js';
import {
  type PreparedControlPermissionDecision,
  recordPermissionDecisionOffMain,
} from '../policy/permission-decisions.js';
import {
  type PolicyProposal,
  selectExternalActionWriteExceptions,
  selectHumanActionConditions,
  selectHumanToolConditions,
  selectPolicyBindings,
} from '../policy/statements.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
  type TurnDecisionSubject,
  turnDecisionSubject,
} from '../policy/worker-lineage-authorizer.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
} from '../policy/workspace-access.js';
import { requireRouteOn } from '../route-exposure.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { type ClosedThreads, CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { findAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import {
  OPENKIT_GENERATIVE_MCP_ID,
  OPENKIT_WORK_MCP_ID,
  toolCallNeedsRunningTurn,
} from './built-in-tool-servers.js';
import { createOpenkitGenerativeTools } from './openkit-generative-tools.js';
import {
  type CaptureWorkerFile,
  connectWorker,
  createOpenkitWorkTools,
  pendingResult,
} from './openkit-work-tools.js';
import { toolServersNotSupplied } from './team-tools.js';
import { toolDefinitionDigest } from './tool-definition-review.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';
import { createSecretCheck } from './worker-file-secrets.js';
import {
  DISCOVERY_CALL,
  DISCOVERY_MCP_ID,
  DISCOVERY_TOOLS,
  discoveryNumber,
  readDiscoveryRequest,
  refusingServer,
} from './worker-tool-discovery.js';
import { workerToolOperations } from './worker-tool-operations.js';
import {
  type ApprovalWords,
  type CallingWorker,
  type CheckedCall,
  type ToolDescription,
  type ToolOperation,
  type ToolResult,
  type ToolServer,
  type ToolUse,
  UnknownToolOutcomeError,
} from './worker-tool-server.js';

/** A request can carry a question or the description of a file, never the file itself. */
const REQUEST_BYTES = 512 * 1024;

/**
 * How much of the arguments and of the result of a call its Thread keeps, each. Every later reader of
 * the Thread gets them, also a model, so a long result is there for the Worker alone.
 */
const SHOWN_BYTES = 16 * 1024;
/** How much of a call is made ready for that, so that no secret ends behind what is shown. */
const READ_FOR_SHOWN = 2 * SHOWN_BYTES;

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
  /** The same for a call that a person approved. It also answers when the Turn is over. */
  readonly readAdmissionOfApprovedCall: WorkerToolPorts['readWorkerAdmission'];
  readonly captureFile: CaptureWorkerFile;
  /** Opens one tool server that the team registered, for a Worker whose package has it. */
  readonly teamServer: (
    environment: AgentEnvironmentPackage,
    supplied: AgentEnvironmentPackage['supply']['mcpServers'][number]
  ) => ToolServer;
  /** The credentials that the running Worker of a Turn holds. */
  readonly secretsOf: (turnId: string) => readonly string[];
  /** Optional deterministic participant used by required Policy gates. */
  readonly policyParticipant?: DeterministicPolicyParticipant | undefined;
}

/** A Worker with the decision about what its person may do here and its canonical mediation subject. */
interface PolicyWorker extends CallingWorker {
  readonly kernel: PolicyDecision;
  readonly goal: GoalTaskScope | null;
  readonly decisionSubject: Pick<TurnDecisionSubject, 'subject' | 'restrictingPrincipals'>;
  /** Admitted Server Policy revision whose human authors were checked in this authority snapshot. */
  readonly policyAuthorSnapshotRevision: string | null;
  /** Human author IDs verified as current Server administrators in this authority snapshot (A-POL-93). */
  readonly currentServerPolicyAuthors: ReadonlySet<string>;
}
/** Why a server of the Workspace is missing here. The Agent repeats it to the person who asked. */
const NOT_GIVEN =
  "This server was on in this Workspace when this Turn started, but was not given to this Agent. A person who may configure the Workspace can add it under the Workspace's connections; the Agent then has it from its next Turn.";
type AuthorizeWorker = (operation?: ToolOperation) => Promise<PolicyWorker>;
/** What a person, or the Goal of a Worker, says about one Tool. No condition means that it is free. */
type ToolCondition = 'prohibit' | ReturnType<typeof selectHumanToolConditions>[number]['effect'];

/** How one call ended: for the agent, for its record and for the person who approved it. */
interface CallEnd {
  readonly status: 'succeeded' | 'denied' | 'failed' | 'unknown';
  readonly code: string | null;
  readonly result: ToolResult;
  /** Whether the call has a result that nobody gets. */
  readonly isWithheld?: boolean;
  /** Whether `result` is already a complete result of MCP. */
  readonly isMcpResult?: boolean;
}

/** One call as the Worker sent it. */
interface ToolCall {
  readonly id: string;
  readonly requestId?: string | undefined;
  readonly toolName: string;
  readonly input: unknown;
}

/** Derives a deterministic RFC 4122 v5 UUID for calls whose MCP id is not a UUID, preserving replay matching. */
function resolveWorkerCallRequestId(
  candidate: unknown,
  headerRequestId: string | undefined,
  stableSeed: string
): string {
  if (typeof candidate === 'string' && RequestIdSchema.safeParse(candidate).success) {
    return candidate;
  }
  if (headerRequestId && RequestIdSchema.safeParse(headerRequestId).success) {
    return headerRequestId;
  }
  const bytes = createHash('sha256').update(`openkit-worker-tool-request:${stableSeed}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** What a check before a call decided: what the call can use, or how it ends without an effect. */
type Checked<T> = {
  readonly policyRevision: string;
  readonly evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
} & (
  | {
      readonly refusal: CallEnd;
      /** True when Policy or the person's authority refused. Other ends are of the call. */
      readonly decided: boolean;
    }
  | ({ readonly refusal?: undefined; readonly decided?: undefined } & T)
);
/** A call that this Worker may ask for, as far as Core knows without the server. */
type AdmittedCall = Checked<{ readonly worker: CallingWorker; readonly needsApproval: boolean }>;
/** A call that can run now. */
type RunnableCall = Checked<{
  readonly worker: CallingWorker;
  readonly needsApproval: boolean;
  readonly call: CheckedCall;
  readonly schemaSnapshotId: string | null;
}>;

/** The method of the protocol that all these calls use. */
const TOOL_CALL = 'tools/call';

/** The decision about an approved call is stored when it runs, under the identity of its request. */
const APPROVED_CALL_ENGINE = 'nanocore-workspace-role-policy:v1';

/**
 * Serves tool servers to a running Worker over HTTP: the Tools of OpenKit, and the servers of the team.
 *
 * The token of the Worker names its Turn; nothing that the model sends does. Before each call Core
 * checks the token, the person that the Worker acts for and the Policy again, and the storage
 * operation checks the membership and the Turn once more in its own transaction. A server of the team
 * is contacted only after the same checks. A refusal that the agent can act on is the result of the
 * Tool. A Worker without authority gets no Tool at all.
 */
export function createWorkerTools(
  services: CoreServices,
  ports: WorkerToolPorts
): { readonly mountRoutes: (app: CoreApp) => void; readonly capturedCall: CapturedCall } {
  const { admission, dataRoot, runtimeConfig, shutdown } = services;
  const interception = new PolicyInterception(ports.policyParticipant);
  const builtIn = new Map([
    [OPENKIT_WORK_MCP_ID, createOpenkitWorkTools(services, ports.captureFile)],
    [OPENKIT_GENERATIVE_MCP_ID, createOpenkitGenerativeTools(services)],
  ]);

  /** The server of this name, when the package of the Worker has it. */
  function serverOf(environment: AgentEnvironmentPackage, serverId: string): ToolServer | null {
    const supplied = environment.supply.mcpServers.find(({ id }) => id === serverId);
    if (!supplied) return null;
    const open = builtIn.get(serverId);
    return open ? open(environment) : ports.teamServer(environment, supplied);
  }

  /** Proves the token of a running Worker, and that it may still act for its person. */
  const authenticate =
    (authorization: string | null): AuthorizeWorker =>
    async (operation) =>
      actingFor(
        await ports.gateway.authenticatePackageToken(authorization, { tokenFamily: 'capability' }),
        operation
      );

  const isAgentCurrent = (agentId: string) =>
    runtimeConfig.current().agentManifests.some((manifest) => manifest.id === agentId);

  /** Evaluates current Server administrator authority for active Server Policy authors inside an authority snapshot. */
  function collectCurrentServerPolicyAuthors(): {
    readonly policyAuthorSnapshotRevision: string | null;
    readonly currentServerPolicyAuthors: ReadonlySet<string>;
  } {
    const document = resolveAdmittedPolicySnapshot(dataRoot)?.serverPolicy?.document;
    if (!document) {
      return { policyAuthorSnapshotRevision: null, currentServerPolicyAuthors: new Set() };
    }
    const current = new Set<string>();
    const seen = new Set<string>();
    for (const statement of document.statements) {
      if (statement.author.kind !== 'human') continue;
      const authorId = statement.author.id;
      if (seen.has(authorId)) continue;
      seen.add(authorId);
      try {
        if (isCurrentServerPolicyAuthor(admission, authorId)) {
          current.add(authorId);
        }
      } catch {
        // Fail closed: an author whose current Server admin authority cannot be proved never activates an allow exception.
      }
    }
    return {
      policyAuthorSnapshotRevision: policyDigest(document),
      currentServerPolicyAuthors: current,
    };
  }

  async function readGoalScope(
    workspaceId: string,
    threadId: string,
    turnId: string
  ): Promise<GoalTaskScope | null> {
    return getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalTaskOperations.ops.scope,
      { workspaceId, threadId, turnId, caller: CORE_CALLER }
    );
  }

  /** Proves that the person of this Worker may still act here, and that the Worker may act for them. */
  async function actingFor(
    environment: AgentEnvironmentPackage,
    operation: ToolOperation = 'tool.use',
    readAdmission = ports.readWorkerAdmission
  ): Promise<PolicyWorker> {
    await requireRouteOn(admission, 'POST /capabilities/mcp/:serverId');
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const [record, goal] = await Promise.all([
      readAdmission({
        workspaceId,
        threadId,
        turnId,
        launchId,
        packageSnapshotId: environment.snapshotId,
      }),
      readGoalScope(workspaceId, threadId, turnId),
    ]);
    if (!record) throw turnIsOver();
    let decisionSubject: TurnDecisionSubject | null = null;
    let closed: ClosedThreads | undefined;
    let policyAuthors: ReturnType<typeof collectCurrentServerPolicyAuthors> = {
      policyAuthorSnapshotRevision: null,
      currentServerPolicyAuthors: new Set(),
    };
    const person = selectorForSchedulerAdmission(record);
    const authors = policyAuthorFacts(admission, workspaceId);
    const extraUserIds = [
      ...new Set([...(person.extraUserIds ?? []), ...(authors.extraUserIds ?? [])]),
    ];
    const worker = await callingWorker(
      environment,
      responsibleUserIdForActor(triggerActor),
      (options) =>
        withWorkerWorkspaceMembership(
          admission,
          {
            ...person,
            ...authors,
            ...(extraUserIds.length > 0 ? { extraUserIds } : {}),
          },
          async () => {
            decisionSubject = turnDecisionSubject(admission, record, environment.agent.agentId, {
              goalTask: goal !== null,
              isAgentCurrent,
            });
            if (!decisionSubject) return null;
            const authority = currentWorkerLineageWorkspaceAuthority(
              admission,
              record,
              triggerActor,
              operation,
              true,
              options
            );
            if (!authority) return null;
            policyAuthors = collectCurrentServerPolicyAuthors();
            closed = await closedThreadsOf(
              admission,
              {
                kind: 'worker',
                actor: triggerActor,
                lineage: {
                  workspaceId,
                  threadId,
                  turnId,
                  launchId,
                  packageSnapshotId: environment.snapshotId,
                },
                requestId: launchId,
                bindings: {},
              },
              [workspaceId],
              { agentId: environment.agent.agentId }
            );
            return authority;
          }
        ),
      () => closed
    );
    if (!decisionSubject) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    return { ...worker, goal, decisionSubject, ...policyAuthors };
  }

  /**
   * Proves that the person who is responsible for an approved call may still have it done. The Worker
   * that asked can be gone by then.
   */
  async function approvedFor(
    environment: AgentEnvironmentPackage,
    userId: string,
    operation: ToolOperation = 'tool.use'
  ): Promise<PolicyWorker> {
    await requireRouteOn(admission, 'POST /capabilities/mcp/:serverId');
    const { workspaceId, threadId, turnId } = environment.scope;
    const { agentId } = environment.agent;
    if (!isAgentCurrent(agentId)) {
      const { code, message, status } = WORKSPACE_ACCESS_DENIED;
      throw new OperationError(code, message, status);
    }
    const goal = await readGoalScope(workspaceId, threadId, turnId);
    let closed: ClosedThreads | undefined;
    let policyAuthors: ReturnType<typeof collectCurrentServerPolicyAuthors> = {
      policyAuthorSnapshotRevision: null,
      currentServerPolicyAuthors: new Set(),
    };
    const authors = policyAuthorFacts(admission, workspaceId);
    const worker = await callingWorker(
      environment,
      userId,
      (options) =>
        withWorkerWorkspaceMembership(
          admission,
          {
            mode: 'workspace',
            workspaceId,
            ...authors,
            memberUserIds: [userId],
            extraUserIds: [...new Set([userId, ...(authors.extraUserIds ?? [])])],
          },
          async () => {
            const authority = currentWorkspaceAuthority(
              admission,
              workspaceId,
              { kind: 'user', id: userId },
              operation,
              true,
              undefined,
              options
            );
            if (!authority) return null;
            policyAuthors = collectCurrentServerPolicyAuthors();
            closed = await closedThreadsOf(
              admission,
              { kind: 'public', actor: { kind: 'local', userId } },
              [workspaceId],
              { agentId }
            );
            return authority;
          }
        ),
      () => closed
    );
    const subject = PolicySubjectV1Schema.parse({
      principal: { kind: 'agent', id: agentId },
      actor: { kind: 'agent', id: agentId, responsibleUserId: userId },
      process: { workspaceId, threadId, turnId },
      onBehalfOf: goal !== null ? null : userId,
      credentialKind: 'worker-package',
      responsibleHumanId: userId,
    });
    return {
      ...worker,
      goal,
      decisionSubject: {
        subject,
        restrictingPrincipals: [{ kind: 'human', id: userId }],
      },
      ...policyAuthors,
    };
  }

  /** Builds the canonical `mcp.call-tool` mediation proposal from one resolved PolicyWorker. */
  function workerToolProposal(
    worker: PolicyWorker,
    server: Pick<ToolServer, 'id' | 'catalogRevision'>,
    toolName: string,
    callId: string,
    input: unknown
  ): PolicyProposal {
    const { workspaceId } = worker.environment.scope;
    return {
      operation: 'mcp.call-tool',
      workspaceId,
      resource: {
        kind: 'mcp-tool',
        workspaceId,
        serverId: server.id,
        toolName,
      },
      inputReferences: {
        argumentsDigest: policyDigest(input),
        catalogRevision: server.catalogRevision,
        packageSnapshotId: worker.environment.snapshotId,
        schemaDigest: null,
      },
      inputAttributes: { contract: 'mcp-tool-summary-v1' },
      capabilityCallId: callId,
      subject: worker.decisionSubject.subject,
      restrictingPrincipals: worker.decisionSubject.restrictingPrincipals,
    };
  }

  /** What limits the Tools of this Worker now: the Policy, and the Goal that it works for. */
  async function readToolLimits({ environment, kernel, goal, decisionSubject }: PolicyWorker) {
    const { workspaceId } = environment.scope;
    const document = await readAdmittedPolicyDocumentOffMain(dataRoot);
    /** The Worker of a Task may use what its message names, and only as far as the Plan gives it. */
    const isInTask = (serverId: string, toolName: string) =>
      !goal ||
      evaluateGoalTaskEnvelopeEffect(goal, {
        subject: decisionSubject.subject,
        operation: 'tool.use',
        resource: { kind: 'mcp-tool', workspaceId, serverId, toolName },
        humanKernel: kernel,
      }).kernel.effect === 'allow';
    const matchedStatementsOf = (serverId: string) => (toolName: string) => {
      const sourceScope = environment.supply.mcpServers.find(
        (server) => server.id === serverId
      )?.bindingScope;
      return selectHumanToolConditions({
        document,
        proposal: {
          workspaceId,
          serverId,
          toolName,
          ...(sourceScope ? { sourceScope } : {}),
          subject: decisionSubject.subject,
          restrictingPrincipals: decisionSubject.restrictingPrincipals,
        },
      });
    };
    return {
      document,
      policyRevision: policyDigest(document),
      isInTask,
      matchedStatementsOf,
      conditionsOf:
        (serverId: string) =>
        (toolName: string): readonly ToolCondition[] => {
          const conditions = matchedStatementsOf(serverId)(toolName).map(({ effect }) => effect);
          return isInTask(serverId, toolName) ? conditions : [...conditions, 'prohibit'];
        },
      evaluatedRulesOf: (
        serverId: string,
        toolName: string,
        outcome: 'allow' | 'deny' | 'require_approval' | 'other_deny'
      ): PolicyEvaluatedRulesV1 | undefined => {
        const kernelRules = evaluatedRulesOfKernelDecision(kernel);
        if (kernelRules === undefined) return undefined;
        const entries: PolicyEvaluatedRuleV1[] = [];
        for (const entry of kernelRules) {
          entries.push({
            ...entry,
            role:
              entry.role === 'decided' &&
              ((outcome === 'allow' && kernel.effect !== 'allow') ||
                (outcome === 'deny' && kernel.effect !== 'deny') ||
                outcome === 'require_approval' ||
                outcome === 'other_deny')
                ? 'matched'
                : entry.role,
          });
        }
        for (const statement of matchedStatementsOf(serverId)(toolName)) {
          const decidedByStatement =
            (statement.effect === 'prohibit' && outcome === 'deny') ||
            (statement.effect === 'require_approval' && outcome === 'require_approval');
          entries.push({
            document: 'server',
            statementId: statement.id,
            digest: effectivePolicyStatementDigest(statement, document),
            role: decidedByStatement ? 'decided' : 'matched',
          });
        }
        return buildEvaluatedRulesOrUndefined(entries);
      },
    };
  }

  /**
   * Resolves the administrator's read classification from the confirmed catalog and this Turn's
   * bound tool definition for an outside MCP server (SUP-MCP-WORKER-ASK-DEFAULT-1228).
   *
   * Unknown, missing, shadowed, drifted, or self-declared-only tools count as outside writes.
   */
  async function readOutsideMcpToolFacts(
    environment: AgentEnvironmentPackage,
    serverId: string,
    toolName: string,
    signal: AbortSignal
  ): Promise<{
    readonly classifiedRead: boolean;
    readonly boundTool: McpToolDefinitionAdmission['tools'][number] | null;
  }> {
    const supplied = environment.supply.mcpServers.find(({ id }) => id === serverId);
    if (!supplied) return { classifiedRead: false, boundTool: null };
    const { workspaceId, threadId, turnId, launchId } = environment.scope;
    let boundTool: McpToolDefinitionAdmission['tools'][number] | null = null;
    try {
      const bound = (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
        kind: 'turn',
        workspaceId,
        catalogEntryId: serverId,
        threadId,
        turnId,
        launchId,
        packageSnapshotId: environment.snapshotId,
        schemaPolicy: supplied.schemaPolicy,
        pinnedSchemaSnapshotId: supplied.pinnedSchemaSnapshotId,
      })) as Pick<McpToolDefinitionAdmission, 'tools'> | null;
      boundTool = bound?.tools.find((tool) => tool.name === toolName) ?? null;
    } catch {
      return { classifiedRead: false, boundTool: null };
    }
    const workspaceCatalog = await readWorkspaceCatalogOffMain(
      dataRoot,
      workspaceId,
      CORE_CALLER,
      signal,
      { confirmedTargetKinds: ['mcp', 'shared-mcp-disable'] }
    );
    if (supplied.bindingScope === 'server' && hiddenServerMcpIds(workspaceCatalog).has(serverId)) {
      return { classifiedRead: false, boundTool };
    }
    const catalog =
      supplied.bindingScope === 'server'
        ? await readServerCatalogOffMain(dataRoot, CORE_CALLER, signal, {
            confirmedTargetKinds: ['mcp'],
          })
        : workspaceCatalog;
    const entry = catalog.mcp.entries.find(
      (item) => item.id === serverId && item.availability === 'available'
    );
    const binding = catalog.mcp.bindings.find((item) => item.entryId === serverId && item.enabled);
    const versionRecord = catalog.mcp.versions.find(
      (item) => item.entryId === serverId && item.digest === entry?.currentVersionDigest
    );
    if (
      !entry ||
      !binding ||
      !versionRecord ||
      versionRecord.declaration.kind !== 'http' ||
      !binding.allowedTools.includes(toolName) ||
      (supplied.componentVersionDigest !== undefined &&
        versionRecord.digest !== supplied.componentVersionDigest)
    ) {
      return { classifiedRead: false, boundTool };
    }
    let currentCatalogDigest: string;
    try {
      currentCatalogDigest = resolveWorkspaceMcpServer({
        catalog: projectEffectiveWorkspaceMcpCatalog(catalog),
        serverId,
      }).catalogDigest;
    } catch {
      return { classifiedRead: false, boundTool };
    }
    if (currentCatalogDigest !== supplied.catalogDigest) {
      return { classifiedRead: false, boundTool };
    }
    const matching = (binding.personActions?.tools ?? []).filter((item) => item.name === toolName);
    const classified = matching.length === 1 ? matching[0] : undefined;
    if (
      !classified ||
      classified.definition.name !== toolName ||
      !isKnownMcpPersonActionEffect(classified.effect) ||
      classified.effect !== 'read' ||
      !isBoundedMcpJsonSchema(classified.definition.inputSchema)
    ) {
      return { classifiedRead: false, boundTool };
    }
    if (
      boundTool &&
      toolDefinitionDigest(boundTool) !== toolDefinitionDigest(classified.definition)
    ) {
      return { classifiedRead: false, boundTool };
    }
    return { classifiedRead: true, boundTool };
  }

  /**
   * Evaluates one outside MCP tool call under A-POL-102 and SUP-MCP-WORKER-ASK-DEFAULT-1228:
   * administrator-classified reads default to run (unless restricted by Policy), unknown/write
   * tools default to ask unless an exact A-POL-102 external-action Policy exception matches while
   * stronger restrictions, Goal envelope limits, and author authority remain independent.
   */
  async function evaluateOutsideMcpCall(
    worker: PolicyWorker,
    limits: Awaited<ReturnType<typeof readToolLimits>>,
    server: Pick<ToolServer, 'id' | 'catalogRevision'>,
    toolName: string,
    signal: AbortSignal
  ) {
    const { workspaceId } = worker.environment.scope;
    const supplied = worker.environment.supply.mcpServers.find(({ id }) => id === server.id);
    const { classifiedRead, boundTool } = await readOutsideMcpToolFacts(
      worker.environment,
      server.id,
      toolName,
      signal
    );
    const humanUserIds = [
      ...new Set([
        ...(worker.decisionSubject.subject.responsibleHumanId
          ? [worker.decisionSubject.subject.responsibleHumanId]
          : []),
        ...worker.decisionSubject.restrictingPrincipals
          .filter((p): p is { readonly kind: 'human'; readonly id: string } => p.kind === 'human')
          .map((p) => p.id),
      ]),
    ];
    const member =
      supplied !== undefined
        ? PolicyActionResourceV1Schema.safeParse({
            kind: 'action',
            workspaceId,
            sourceKind: 'mcp',
            sourceScope: supplied.bindingScope,
            sourceId: server.id,
            memberName: toolName,
          })
        : null;
    const actionConditionStatements =
      humanUserIds.length > 0
        ? selectHumanActionConditions({
            document: limits.document,
            workspaceId,
            userIds: humanUserIds,
            action: classifiedRead ? 'action.read' : 'action.execute',
            ...(member?.success ? { member: member.data } : {}),
            agentId: worker.environment.agent.agentId,
          })
        : [];
    const seenConditionIds = new Set<string>();
    const combinedStatements = [
      ...limits.matchedStatementsOf(server.id)(toolName),
      ...actionConditionStatements,
    ].filter((statement) => {
      if (seenConditionIds.has(statement.id)) return false;
      seenConditionIds.add(statement.id);
      return true;
    });
    const baseConditions: ToolCondition[] = combinedStatements.map(({ effect }) => effect);
    const conditions: readonly ToolCondition[] = limits.isInTask(server.id, toolName)
      ? baseConditions
      : [...baseConditions, 'prohibit'];
    const writeExceptions =
      !classifiedRead &&
      conditions.length === 0 &&
      boundTool !== null &&
      humanUserIds.length > 0 &&
      ConnectorDigestSchema.safeParse(server.catalogRevision).success
        ? selectExternalActionWriteExceptions({
            document: limits.document,
            target: {
              workspaceId,
              actionOrigin: 'mcp',
              connectionId: server.catalogRevision,
              actionId: toolName,
              actionVersion: `sha256:${toolDefinitionDigest(boundTool)}`,
            },
            userIds: humanUserIds,
            authorCurrent: (authorId) =>
              worker.policyAuthorSnapshotRevision === limits.policyRevision &&
              worker.currentServerPolicyAuthors.has(authorId),
          })
        : [];
    const needsApproval =
      conditions.includes('require_approval') || (!classifiedRead && writeExceptions.length === 0);
    const evaluatedRulesOf = (
      outcome: 'allow' | 'deny' | 'require_approval' | 'other_deny'
    ): PolicyEvaluatedRulesV1 | undefined => {
      const kernelRules = evaluatedRulesOfKernelDecision(worker.kernel);
      if (kernelRules === undefined) return undefined;
      const entries: PolicyEvaluatedRuleV1[] = [];
      for (const entry of kernelRules) {
        entries.push({
          ...entry,
          role:
            entry.role === 'decided' &&
            ((outcome === 'allow' && worker.kernel.effect !== 'allow') ||
              (outcome === 'deny' && worker.kernel.effect !== 'deny') ||
              outcome === 'require_approval' ||
              outcome === 'other_deny')
              ? 'matched'
              : entry.role,
        });
      }
      for (const statement of combinedStatements) {
        const decidedByStatement =
          (statement.effect === 'prohibit' && outcome === 'deny') ||
          (statement.effect === 'require_approval' && outcome === 'require_approval');
        entries.push({
          document: 'server',
          statementId: statement.id,
          digest: effectivePolicyStatementDigest(statement, limits.document),
          role: decidedByStatement ? 'decided' : 'matched',
        });
      }
      for (const exception of writeExceptions) {
        entries.push({
          document: 'server',
          statementId: exception.id,
          digest: effectivePolicyStatementDigest(exception, limits.document),
          role: outcome === 'allow' ? 'decided' : 'matched',
        });
      }
      return buildEvaluatedRulesOrUndefined(entries);
    };
    return { conditions, needsApproval, classifiedRead, evaluatedRulesOf };
  }

  /**
   * Asks each saved gate of `mcp.call-tool` before a team Tool runs. No binding leaves the existing
   * permission check. An unresolved required gate stops the call.
   */
  async function askRequiredGate(
    environment: AgentEnvironmentPackage,
    server: ToolServer,
    toolName: string,
    callId: string,
    input: unknown,
    authorize: AuthorizeWorker,
    signal: AbortSignal
  ): Promise<{
    readonly recorded: boolean;
    readonly decisionId?: string | undefined;
    readonly refusal: CallEnd | null;
    readonly policyRevision: string;
    readonly evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
  }> {
    if (server.needsRunningTurn)
      return {
        recorded: false,
        refusal: null,
        policyRevision: 'unknown',
        evaluatedRules: undefined,
      };
    const worker = await authorize();
    const { workspaceId, threadId, turnId } = environment.scope;
    const document = await readAdmittedPolicyDocumentOffMain(dataRoot);
    const proposal = workerToolProposal(worker, server, toolName, callId, input);
    // Required gates survive author authority loss via statementAuthorApplies; any non-restriction
    // or agent accountability check fails closed here without an author snapshot.
    const authorCurrent = () => false;
    const anchorCurrent = (anchor: {
      readonly owner: { readonly kind: string; readonly workspaceId?: string };
      readonly kind: string;
      readonly id: string;
    }) =>
      anchor.owner.kind === 'workspace' &&
      anchor.owner.workspaceId === workspaceId &&
      (anchor.kind === 'workspace'
        ? anchor.id === workspaceId
        : anchor.kind === 'turn' && anchor.id === turnId);
    const bindings = selectPolicyBindings({
      document,
      proposal,
      stage: 'decide',
      now: Date.now(),
      authorCurrent,
      anchorCurrent,
    });
    const policyRevision = policyDigest(document);
    if (bindings.length === 0)
      return { recorded: false, refusal: null, policyRevision, evaluatedRules: undefined };
    const refused = ended(
      'denied',
      'mcp_call_denied',
      'A required gate did not allow this Tool call.'
    );
    try {
      const decision = await interception.decide({
        workspaceDb: { scope: 'workspace', dataRoot, workspaceId },
        document,
        documentScope: 'server',
        proposal,
        ...(environment.scope.delegatedBy === undefined
          ? {}
          : { auditDelegatedBy: environment.scope.delegatedBy }),
        authorizationRevision: policyDigest({ kernel: worker.kernel, policyRevision }),
        resourceSummary: { serverId: server.id, toolName },
        contextSummary: { threadId, turnId, packageSnapshotId: environment.snapshotId },
        authorCurrent,
        anchorCurrent,
        participantAuthorized: (binding) =>
          binding.author.kind === 'human' && binding.participant.kind !== 'agent',
        stillCurrent: () => !signal.aborted,
        finalKernel: () =>
          worker.goal
            ? evaluateGoalTaskEnvelopeEffect(worker.goal, {
                subject: worker.decisionSubject.subject,
                operation: 'tool.use',
                resource: proposal.resource,
                humanKernel: worker.kernel,
              })
            : worker.kernel,
      });
      const decisionId = decision.routineBaselineCallAllow ? undefined : decision.decisionId;
      const recorded = decisionId !== undefined;
      const current = policyDigest(await readAdmittedPolicyDocumentOffMain(dataRoot));
      if (current !== policyRevision || signal.aborted)
        return recorded && decision.result !== 'allow'
          ? {
              recorded: true,
              decisionId,
              refusal: refused,
              policyRevision: current,
              evaluatedRules: undefined,
            }
          : {
              recorded: false,
              refusal: refused,
              policyRevision: current,
              evaluatedRules: undefined,
            };
      if (decision.result !== 'allow')
        return {
          recorded,
          ...(decisionId ? { decisionId } : {}),
          refusal: refused,
          policyRevision,
          evaluatedRules: decision.evaluatedRules,
        };
      return {
        recorded,
        ...(decisionId ? { decisionId } : {}),
        refusal: null,
        policyRevision,
        evaluatedRules: decision.evaluatedRules,
      };
    } catch {
      return { recorded: false, refusal: refused, policyRevision, evaluatedRules: undefined };
    }
  }

  /** Asks the person to approve this exact call, unless an equal call already waits for them. */
  async function requestApproval(
    worker: CallingWorker,
    server: ToolServer,
    schemaSnapshotId: string | null,
    call: ToolCall,
    words: ApprovalWords | null,
    signal: AbortSignal
  ): Promise<ToolResult> {
    const { client, target, request } = await connectWorker(dataRoot, worker, signal);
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
        serverId: server.id,
        catalogRevision: server.catalogRevision,
        schemaSnapshotId,
        toolName: call.toolName,
        canonicalArgumentsJson: canonicalJsonText(call.input),
        argumentsDigest: sha256CanonicalJson(call.input),
        words,
      },
      { signal }
    );
    return pendingResult('approval', held, toolCallNeedsRunningTurn(server.id, call.toolName));
  }

  /**
   * Answers a call that was started before. Its effect never runs a second time: the answer comes
   * from the request that the call raised or joined, or from how the call ended.
   *
   * @param answerOf Reads what the arguments of a call that succeeded tell about its result.
   */
  async function repeated(
    worker: CallingWorker,
    { id, ended: end }: Pick<StartedCapabilityCall, 'id' | 'ended'>,
    endsWithTurn: boolean,
    answerOf: () => Promise<ToolResult | undefined>,
    signal: AbortSignal
  ): Promise<CallEnd> {
    const { client, target, request } = await connectWorker(dataRoot, worker, signal);
    const { held } = workerToolOperations.ops;
    const known = await client.read(target, held, { ...request, callId: id }, { signal });
    if (known) {
      const result = pendingResult(
        known.kind,
        known.requestId,
        known.kind === 'approval' && endsWithTurn
      );
      return known.kind === 'approval'
        ? { status: 'denied', code: 'approval_required', result }
        : { status: 'succeeded', code: null, result };
    }
    if (end?.status === 'succeeded') {
      const answer = await answerOf();
      return answer
        ? { status: 'succeeded', code: null, result: answer }
        : ended(
            'denied',
            'already_ran',
            'This call succeeded before, and it did not run again. Its result was given then and is not kept.'
          );
    }
    if (end?.status === 'failed' || end?.status === 'denied')
      return ended(
        end.status,
        end.errorCode ?? 'call_failed',
        'This call ended before without success, and it did not run again. Make a new call to try again.'
      );
    return unknownOutcome();
  }

  /**
   * Answers one call of a Tool and records it. Its start is stored before a server can be contacted,
   * also to find the Tool, and only the call that stored it goes on.
   *
   * @param approval The request in which a person approved this exact call, or null. Everything else
   * is still checked. An approved call stores that approval decision with its start. A call to a
   * server of the team stores what this check decided, unless it waits for a person.
   */
  async function callTool(
    environment: AgentEnvironmentPackage,
    server: ToolServer,
    { id, requestId, toolName, input }: ToolCall,
    authorize: AuthorizeWorker,
    approval: Pick<
      GateRecord,
      'requestId' | 'responsibleUserId' | 'decidingActorId' | 'catalogRevision'
    > | null,
    signal: AbortSignal
  ): Promise<CallEnd> {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const { agentId } = environment.agent;
    const owner = { scope: 'workspace', dataRoot, workspaceId } as const;
    let isSending = false;
    let mcpEffect: 'read' | 'write' = 'write';
    /** What the Thread may show of this call. Nothing in it is a credential that Core knows. */
    const shownOf = ({ status, result, isWithheld }: CallEnd): ShownCall => {
      const checked = (value: Record<string, unknown>) => {
        try {
          createSecretCheck(ports.secretsOf(turnId))(Buffer.from(textsIn(value).join('\n')));
          return redactInternalAgentBeginning(value, READ_FOR_SHOWN);
        } catch {
          return null;
        }
      };
      const asked = isRecord(input) && jsonBytes(input) <= SHOWN_BYTES ? checked(input) : null;
      const answer = status === 'succeeded' && !isWithheld ? checked(result) : null;
      return {
        arguments:
          asked?.isWhole && isRecord(asked.shown) && jsonBytes(asked.shown) <= SHOWN_BYTES
            ? asked.shown
            : null,
        result:
          answer && beginningOf(JSON.stringify(answer.shown), answer.isWhole, jsonBytes(result)),
        error:
          status === 'succeeded'
            ? null
            : redactInternalAgentText(
                result.status === 'login-required' ? 'Login required.' : String(result.message)
              ),
      };
    };
    const decidedRefusal = Symbol('decided');
    const refuseByDecision = (error: unknown): never => {
      if (error && typeof error === 'object')
        Object.defineProperty(error, decidedRefusal, { value: true });
      throw error;
    };
    const isDecisionRefusal = (error: unknown) =>
      Boolean(error && typeof error === 'object' && decidedRefusal in error);
    const turnMayBeOver = Boolean(approval && server.worksAfterTurn?.(toolName));
    const isOutsideMcpServer = !server.needsRunningTurn && !builtIn.has(server.id);
    const connector =
      server.id === OPENKIT_GENERATIVE_MCP_ID &&
      (toolName === 'action_call' || toolName === 'action_read') &&
      isRecord(input) &&
      isRecord(input.key) &&
      input.key.origin === 'connector';
    let pendingAction: ToolResult | undefined;
    let checkingAction = connector;
    const use: ToolUse = {
      signal,
      ...(connector
        ? {
            reviewAction: async ({ digest, required, words, loginRequired }) => {
              const worker = await authorize();
              const limits = await readToolLimits(worker);
              const conditions = limits.conditionsOf(server.id)(toolName);
              if (conditions.includes('prohibit'))
                throw new OperationError('tool_unavailable', 'This Tool is not available.', 403);
              // One captured call, including the accepted Turn, selected Connection and both current Policy checks.
              const catalogRevision = `sha256:${sha256CanonicalJson({ catalog: server.catalogRevision, request: approval?.requestId ?? `ap_${id}`, policy: limits.policyRevision, digest })}`;
              checkingAction = false;
              if (approval && approval.catalogRevision !== catalogRevision)
                throw new OperationError(
                  'policy_changed',
                  'The approved Worker Action changed. Request a fresh review.',
                  409
                );
              if (loginRequired) return undefined;
              if (approval) return approval.requestId;
              if (required || conditions.length) {
                pendingAction = await requestApproval(
                  worker,
                  { ...server, catalogRevision },
                  null,
                  { id, toolName, input },
                  words,
                  signal
                );
                throw new OperationError(
                  'approval_required',
                  'The Action is waiting for a decision.',
                  409
                );
              }
              return undefined;
            },
          }
        : {}),
      authorize: async (operation) => {
        try {
          const worker = await authorize(operation);
          if (!isSending) return worker;
          const refuseIfHeld = async (limits: Awaited<ReturnType<typeof readToolLimits>>) => {
            const outside = isOutsideMcpServer
              ? await evaluateOutsideMcpCall(worker, limits, server, toolName, signal)
              : null;
            const conditions = outside
              ? outside.conditions
              : limits.conditionsOf(server.id)(toolName);
            const needsApprovalNow = outside ? outside.needsApproval : conditions.length > 0;
            if (
              conditions.includes('prohibit') ||
              (needsApprovalNow && !approval && !checkingAction)
            ) {
              const error = new OperationError(
                'tool_unavailable',
                'The Policy of this Tool changed before the call was sent, so nothing was sent.',
                409
              );
              const outcome = conditions.includes('prohibit') ? 'deny' : 'require_approval';
              attachDecisionEvidence(error, {
                policyRevision: limits.policyRevision,
                evaluatedRules: outside
                  ? outside.evaluatedRulesOf(outcome)
                  : limits.evaluatedRulesOf(server.id, toolName, outcome),
              });
              throw error;
            }
            if (outside) mcpEffect = outside.classifiedRead ? 'read' : 'write';
          };
          let limits = await readToolLimits(worker);
          await refuseIfHeld(limits);
          if (!server.needsRunningTurn && gateRevision !== limits.policyRevision) {
            const gate = await askRequiredGate(
              environment,
              server,
              toolName,
              id,
              input,
              authorize,
              signal
            );
            if (gate.recorded) gateRecorded = true;
            gateRevision = gate.policyRevision;
            if (gate.refusal) {
              const error = new OperationError(
                'mcp_call_denied',
                'A required gate did not allow this Tool call.',
                409
              );
              attachDecisionEvidence(error, {
                policyRevision: gate.policyRevision,
                evaluatedRules: gate.evaluatedRules,
              });
              throw error;
            }
            if (gate.policyRevision !== limits.policyRevision) {
              limits = await readToolLimits(worker);
              await refuseIfHeld(limits);
              if (gate.policyRevision !== limits.policyRevision) {
                const error = new OperationError(
                  'tool_unavailable',
                  'The Policy of this Tool changed before the call was sent, so nothing was sent.',
                  409
                );
                attachDecisionEvidence(error, {
                  policyRevision: limits.policyRevision,
                  evaluatedRules: limits.evaluatedRulesOf(server.id, toolName, 'other_deny'),
                });
                throw error;
              }
            }
          }
          return worker;
        } catch (error) {
          return refuseByDecision(error);
        }
      },
      approvedBy: approval && {
        kind: 'user',
        id: approval.decidingActorId ?? approval.responsibleUserId,
      },
      turnMayBeOver,
    };
    let observedSubject: PolicyProposal['subject'] | undefined;
    /** Checks what Core knows itself. No tool server is contacted. */
    const admit = async (): Promise<AdmittedCall> => {
      let policyRevision = 'unknown';
      try {
        const worker = await authorize();
        observedSubject = worker.decisionSubject.subject;
        const limits = await readToolLimits(worker);
        policyRevision = limits.policyRevision;
        const outside = isOutsideMcpServer
          ? await evaluateOutsideMcpCall(worker, limits, server, toolName, signal)
          : null;
        const conditions = outside ? outside.conditions : limits.conditionsOf(server.id)(toolName);
        const evaluatedRulesFor = (
          outcome: 'allow' | 'deny' | 'require_approval' | 'other_deny'
        ) =>
          outside
            ? outside.evaluatedRulesOf(outcome)
            : limits.evaluatedRulesOf(server.id, toolName, outcome);
        if (server.refusal) {
          const { code, message } = server.refusal;
          return {
            policyRevision,
            evaluatedRules: evaluatedRulesFor('allow'),
            refusal: ended('denied', code, message),
            decided: false,
          };
        }
        // Policy hides a Tool that it prohibits, so a call of it is answered like that of an unknown one.
        if (!server.supplies(toolName) || conditions.includes('prohibit')) {
          const refusal = ended('denied', 'tool_unavailable', 'This Tool is not available.');
          return {
            policyRevision,
            evaluatedRules: evaluatedRulesFor(
              conditions.includes('prohibit') ? 'deny' : 'other_deny'
            ),
            refusal,
            decided: true,
          };
        }
        createSecretCheck(ports.secretsOf(turnId))(Buffer.from(textsIn(input).join('\n')));
        const needsApproval = outside ? outside.needsApproval : conditions.length > 0;
        return {
          policyRevision,
          evaluatedRules: evaluatedRulesFor(
            needsApproval && !approval ? 'require_approval' : 'allow'
          ),
          worker,
          needsApproval,
        };
      } catch (error) {
        const evidence = decisionEvidenceOf(error);
        return {
          policyRevision: evidence ? evidence.policyRevision : policyRevision,
          evaluatedRules: evidence?.evaluatedRules,
          refusal: endFor(error),
          decided: true,
        };
      }
    };
    /** Checks everything. A running Turn that uses a server first makes Core read its definitions. */
    const check = async (): Promise<RunnableCall> => {
      const admitted = await admit();
      if (admitted.refusal) return admitted;
      try {
        const tool = await server.find(toolName, use);
        const again = await admit();
        if (again.refusal) return again;
        if (!tool) {
          return {
            policyRevision: again.policyRevision,
            evaluatedRules: again.evaluatedRules,
            refusal: approval
              ? leftSupply()
              : ended('denied', 'tool_unavailable', 'This Tool is not available now.'),
            decided: false,
          };
        }
        return {
          policyRevision: again.policyRevision,
          evaluatedRules: again.evaluatedRules,
          worker: again.worker,
          needsApproval: again.needsApproval,
          call: tool.check(again.worker, input),
          schemaSnapshotId: tool.schemaSnapshotId,
        };
      } catch (error) {
        const again = await admit();
        if (again.refusal) return again;
        const decided = isDecisionRefusal(error);
        const evidence = decided ? decisionEvidenceOf(error) : undefined;
        return {
          policyRevision: decided ? (evidence?.policyRevision ?? 'unknown') : again.policyRevision,
          evaluatedRules: decided ? evidence?.evaluatedRules : again.evaluatedRules,
          refusal: endFor(error),
          decided,
        };
      }
    };
    const responsibleUserId = responsibleUserIdForActor(triggerActor);
    const workerActor = responsibleUserId
      ? ({ kind: 'agent' as const, id: agentId, responsibleUserId } as const)
      : triggerActor;
    const workerDelegatedBy = environment.scope.delegatedBy;
    const subjectSummaryOf = (fallbackHumanId: string | null) =>
      observedSubject
        ? {
            principal: observedSubject.principal,
            actor: observedSubject.actor,
            process: observedSubject.process,
            onBehalfOf: observedSubject.onBehalfOf,
            credentialKind: observedSubject.credentialKind,
            responsibleHumanId: observedSubject.responsibleHumanId,
          }
        : {
            principal: { kind: 'agent' as const, id: agentId },
            actor: workerActor,
            process: { workspaceId, threadId, turnId },
            onBehalfOf: null,
            credentialKind: 'worker-package' as const,
            responsibleHumanId: fallbackHumanId,
          };
    /** The decision about an approved call, under the identity that its approval gives it. */
    const decisionOf = (
      { policyRevision, evaluatedRules, refusal }: Checked<unknown>,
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
      subjectSummary: subjectSummaryOf(responsibleUserId),
      resourceSummary: { serverId: server.id, toolName },
      contextSummary: {
        capabilityCallId: id,
        humanApprovalRequestId: requestId,
        threadId,
        turnId,
        packageSnapshotId: environment.snapshotId,
        ...(refusal ? { upstreamContacted: false, refusalReason: refusal.code } : {}),
      },
      enforcementPoint: 'approval.respond',
      ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
      policyEngineVersion: APPROVED_CALL_ENGINE,
      policySnapshotId: policyRevision,
      now: new Date().toISOString(),
    });
    /** What Policy decided about a call to a server of the team, without arguments or a secret. */
    const decidedOf = (
      { policyRevision, evaluatedRules, refusal }: Checked<unknown>,
      isFirst: boolean
    ): PreparedControlPermissionDecision => ({
      decisionId: isFirst ? serverCallDecisionId(id) : allocateEntityId('pd'),
      action: 'tool.use',
      result: refusal ? 'deny' : 'allow',
      reasonCode: refusal ? (refusal.code ?? 'mcp_call_denied') : 'workspace_role_allows_tool_use',
      auditActor: workerActor,
      ...(workerDelegatedBy ? { auditDelegatedBy: workerDelegatedBy } : {}),
      subjectSummary: subjectSummaryOf(responsibleUserId),
      resourceSummary: { serverId: server.id, toolName },
      contextSummary: {
        capabilityCallId: id,
        threadId,
        turnId,
        packageSnapshotId: environment.snapshotId,
        ...(refusal
          ? { upstreamContacted: false, refusalReason: refusal.code ?? 'mcp_call_denied' }
          : {}),
      },
      enforcementPoint: 'worker.tool-call',
      ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
      policyEngineVersion: APPROVED_CALL_ENGINE,
      policySnapshotId: policyRevision,
      now: new Date().toISOString(),
    });
    const storeLater = async (decision: PreparedControlPermissionDecision) =>
      recordPermissionDecisionOffMain(
        dataRoot,
        await workspaceTarget(dataRoot, workspaceId, { access: 'write', signal }),
        { ownerScope: 'workspace', workspaceId, decision }
      );
    const recordsTeamDecision = !server.needsRunningTurn && !approval;
    // The decision about an approved call is stored with its start, and finding its Tool contacts nobody.
    const approved = approval && (await check());
    let first = approved ?? (await admit());
    let gateRecorded = false;
    let gateDecisionId: string | undefined;
    let gateRevision: string | undefined;
    if (!first.refusal && !server.needsRunningTurn) {
      const existingProof = await readCapabilityAdmissionProofOffMain(owner, id);
      const alreadyStarted =
        existingProof.kind !== 'missing' || existingProof.reason !== 'call-not-found';
      if (!alreadyStarted) {
        const gate = await askRequiredGate(
          environment,
          server,
          toolName,
          id,
          input,
          authorize,
          signal
        );
        gateRecorded = gate.recorded;
        gateDecisionId = gate.decisionId;
        gateRevision = gate.policyRevision;
        if (gate.refusal)
          first = {
            policyRevision: gate.policyRevision,
            evaluatedRules: gate.evaluatedRules,
            refusal: gate.refusal,
            decided: true,
          };
      }
    }
    const waitsForPerson = !first.refusal && first.needsApproval;
    // S3 §4.4: A routine baseline allow (final, successful built-in baseline with proved empty,
    // non-truncated authored-rule list, no approval, no gate, no finite use) relies on the call
    // admission record + `capability.admit` Audit without writing a redundant `permission_decisions`
    // row. Any refusal, approval, authored rule, truncated explanation, or unknown provenance retains
    // its linked immutable PermissionDecision.
    const isRoutineBaselineAllow =
      !approval &&
      !first.refusal &&
      !waitsForPerson &&
      !gateRecorded &&
      first.evaluatedRules !== undefined &&
      first.evaluatedRules.entries.length === 0 &&
      !first.evaluatedRules.truncated;
    const startDecision = approval
      ? decisionOf(first, approval, true)
      : recordsTeamDecision && !waitsForPerson && !gateRecorded && !isRoutineBaselineAllow
        ? decidedOf(
            first.refusal && !first.decided
              ? { policyRevision: first.policyRevision, evaluatedRules: first.evaluatedRules }
              : first,
            true
          )
        : undefined;
    const gateAllowedStart =
      recordsTeamDecision && !first.refusal && !waitsForPerson && gateDecisionId !== undefined;
    const startWasAllowed =
      startDecision?.result === 'allow' || isRoutineBaselineAllow || gateAllowedStart;
    let allowRecorded = startWasAllowed;
    const baselineAdmissionProof =
      isRoutineBaselineAllow && recordsTeamDecision
        ? ({
            kind: 'baseline',
            policySnapshotId: first.policyRevision,
            enforcementPoint: 'worker.tool-call',
          } as const)
        : undefined;
    const gateAdmissionProof =
      recordsTeamDecision &&
      !approval &&
      !startDecision &&
      !baselineAdmissionProof &&
      !waitsForPerson &&
      gateDecisionId
        ? ({
            kind: 'decision',
            admissionDecisionId: gateDecisionId,
          } as const)
        : undefined;
    const admissionProof = baselineAdmissionProof ?? gateAdmissionProof;
    const validCommandRequestId =
      requestId && RequestIdSchema.safeParse(requestId).success ? requestId : undefined;
    const started = await startCapabilityCallOffMain(owner, {
      callId: id,
      context: {
        workspaceId,
        authorityActor: workerActor,
        ...(workerDelegatedBy ? { delegatedBy: workerDelegatedBy } : {}),
        threadId,
        turnId,
        agentId,
        launchId,
        packageSnapshotId: environment.snapshotId,
        family: 'mcp',
        operation: TOOL_CALL,
        // A name that is no Tool comes from the model, so it does not go into the record.
        capabilityId: `mcp.${server.id}${server.supplies(toolName) ? `.${toolName}` : ''}`,
        serviceRef: server.id,
        schemaSnapshotId: approved && !approved.refusal ? approved.schemaSnapshotId : null,
        redactionClass: 'metadata-only',
      },
      ...(validCommandRequestId
        ? { auditLineage: { commandRequestId: validCommandRequestId } }
        : {}),
      ...(startDecision ? { decision: startDecision } : {}),
      ...(admissionProof ? { admissionProof } : {}),
    });
    if (!started.inserted)
      return (
        first.refusal ??
        repeated(
          first.worker,
          started,
          toolCallNeedsRunningTurn(server.id, toolName),
          async () => {
            // Only a Tool of OpenKit has such an answer, and finding one contacts nobody.
            const now = server.needsRunningTurn ? await check() : null;
            return now && !now.refusal ? now.call.answer : undefined;
          },
          signal
        )
      );
    let used = false;
    let deliveredKnowledgeAnswer: string | undefined;
    let schemaSnapshotId: string | null = null;
    let end =
      first.refusal ??
      (await endOf(async () => {
        // What allowed the call can have changed while its start was written.
        const now = await check();
        if (now.refusal) {
          if (approval) await storeLater(decisionOf(now, approval, false));
          else if (recordsTeamDecision && now.decided && (startWasAllowed || waitsForPerson))
            await storeLater(
              decidedOf(
                now,
                waitsForPerson && !startDecision && !baselineAdmissionProof && !gateRecorded
              )
            );
          return now.refusal;
        }
        const { worker, call, needsApproval } = now;
        schemaSnapshotId = now.schemaSnapshotId;
        if (!server.needsRunningTurn && !(gateRecorded && gateRevision === now.policyRevision)) {
          const gate = await askRequiredGate(
            environment,
            server,
            toolName,
            id,
            input,
            authorize,
            signal
          );
          const priorGateRecorded = gateRecorded;
          if (gate.recorded) gateRecorded = true;
          gateRevision = gate.policyRevision;
          if (gate.refusal) {
            if (approval)
              await storeLater(
                decisionOf(
                  {
                    policyRevision: gate.policyRevision,
                    evaluatedRules: gate.evaluatedRules,
                    refusal: gate.refusal,
                    decided: true,
                  },
                  approval,
                  false
                )
              );
            else if (recordsTeamDecision && (startWasAllowed || (waitsForPerson && !gate.recorded)))
              await storeLater(
                decidedOf(
                  {
                    policyRevision: gate.policyRevision,
                    evaluatedRules: gate.evaluatedRules,
                    refusal: gate.refusal,
                    decided: true,
                  },
                  waitsForPerson && !startDecision && !baselineAdmissionProof && !priorGateRecorded
                )
              );
            return gate.refusal;
          }
        }
        if (needsApproval && !approval && !connector) {
          if (recordsTeamDecision && startWasAllowed)
            await storeLater(
              decidedOf(
                {
                  policyRevision: now.policyRevision,
                  evaluatedRules: now.evaluatedRules,
                  refusal: ended(
                    'denied',
                    'approval_required',
                    'This call waits for a person, so it did not run.'
                  ),
                  decided: true,
                },
                false
              )
            );
          const result = await requestApproval(
            worker,
            server,
            schemaSnapshotId,
            { id, toolName, input },
            (await call.approvalWords?.()) ?? null,
            signal
          );
          return { status: 'denied', code: 'approval_required', result };
        }
        const nowIsRoutineBaselineAllow =
          !approval &&
          !needsApproval &&
          !gateRecorded &&
          now.evaluatedRules !== undefined &&
          now.evaluatedRules.entries.length === 0 &&
          !now.evaluatedRules.truncated;
        if (
          recordsTeamDecision &&
          !startDecision &&
          !gateRecorded &&
          (!nowIsRoutineBaselineAllow || !baselineAdmissionProof)
        ) {
          await storeLater(decidedOf(now, true));
          allowRecorded = true;
        }
        try {
          isSending = true;
          const result = await call.run(id);
          used = true;
          const end: CallEnd = {
            status: 'succeeded',
            code: null,
            result,
            ...(server.givesMcpResults || call.givesMcpResult ? { isMcpResult: true } : {}),
          };
          // The gateway already checked what a server of the team answered.
          if (server.needsRunningTurn && jsonBytes(asMcpResult(end)) > MCP_RESULT_MAX_BYTES) {
            if (call.tooLong) throw call.tooLong();
            return ended(
              'succeeded',
              'result_too_large',
              'This call took effect, but its result is too long to be shown. Read what it changed.'
            );
          }
          if (call.answersFromKnowledge) deliveredKnowledgeAnswer = resultText(result);
          return end;
        } catch (error) {
          if (pendingAction)
            return { status: 'denied', code: 'approval_required', result: pendingAction };
          const failure =
            error instanceof WorkerMcpGatewayCallError ? mcpCallFailure(error, mcpEffect) : null;
          used = failure
            ? !failure.notContacted
            : server.needsRunningTurn || !(error instanceof OperationError);
          if (recordsTeamDecision && isDecisionRefusal(error) && allowRecorded) {
            const evidence = decisionEvidenceOf(error);
            await storeLater(
              decidedOf(
                {
                  policyRevision: evidence?.policyRevision ?? 'unknown',
                  evaluatedRules: evidence?.evaluatedRules,
                  refusal: endFor(error),
                  decided: true,
                },
                false
              )
            );
          }
          const refusal = endFor(error, failure);
          if (refusal.result.status === 'login-required') {
            try {
              createSecretCheck(ports.secretsOf(turnId))(Buffer.from(resultText(refusal.result)));
              if (jsonBytes(asResult(refusal)) <= MCP_RESULT_MAX_BYTES) return refusal;
            } catch {
              // A refused label or result must not reach the Turn or deferred delivery.
            }
            return refusal.status === 'unknown' ? unknownOutcome() : leftSupply();
          }
          return refusal;
        }
      }));
    // What a server answered is only for a person who may still use it.
    if (used && end.status === 'succeeded' && !server.needsRunningTurn)
      try {
        await authorize();
      } catch {
        end = {
          ...ended(
            'succeeded',
            'authority-changed-after-execution',
            'This call ran, but its result cannot be shown any more.'
          ),
          isWithheld: true,
        };
      }
    await finishCapabilityCallOffMain(owner, {
      callId: started.id,
      status: end.status,
      errorCode: end.code,
      ...(server.needsRunningTurn ? {} : { shown: shownOf(end) }),
      ...(deliveredKnowledgeAnswer ? { deliveredKnowledgeAnswer } : {}),
      ...(schemaSnapshotId ? { schemaSnapshotId } : {}),
      ...(used
        ? { usage: { call: started, ...mcpToolContactUsage(new Date().toISOString()) } }
        : {}),
    });
    return end;
  }

  /**
   * Runs a call that a person approved, with the package that its Worker had. When the Turn is over, a
   * Tool of OpenKit that adds to it ends without an effect.
   */
  const capturedCall: CapturedCall = async (request) => {
    const { workspaceId, serverId, launchId, packageDigest, executionCallId, toolName } = request;
    const end = await endOf(async () => {
      if (!serverId || !toolName || !request.canonicalArgumentsJson) return leftSupply();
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
      const server = serverOf(environment, serverId);
      if (!server) return leftSupply();
      const input: unknown = JSON.parse(request.canonicalArgumentsJson);
      const readAdmission = server.worksAfterTurn?.(toolName)
        ? ports.readAdmissionOfApprovedCall
        : ports.readWorkerAdmission;
      const callRequestId = resolveWorkerCallRequestId(
        request.requestId,
        undefined,
        executionCallId
      );
      return callTool(
        environment,
        server,
        { id: executionCallId, requestId: callRequestId, toolName, input },
        (operation) =>
          server.needsRunningTurn
            ? actingFor(environment, operation, readAdmission)
            : approvedFor(environment, request.responsibleUserId, operation),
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
      result: end.isWithheld ? null : end.result,
    };
  };

  /** One Worker that is connected now. Its authority is read again for each thing that it does. */
  interface Connection {
    readonly worker: PolicyWorker;
    readonly authorize: AuthorizeWorker;
    readonly signal: AbortSignal;
    readonly requestId?: string | undefined;
  }

  /** The Tools of a server that this Worker may use now, without what Policy prohibits. */
  async function toolsOf({ worker, ...use }: Connection, server: ToolServer): Promise<Tool[]> {
    const conditionsOf = (await readToolLimits(worker)).conditionsOf(server.id);
    const offered = await server.list({ ...use, approvedBy: null, turnMayBeOver: false });
    return offered.filter(({ name }) => !conditionsOf(name).includes('prohibit')).map(asTool);
  }

  /** Runs one call that the Worker numbered, whichever way it came. */
  async function numberedCall(
    { worker: { environment }, authorize, signal, requestId: headerRequestId }: Connection,
    server: ToolServer,
    protocolId: string | number | ReturnType<typeof discoveryNumber>,
    call: Omit<ToolCall, 'id'>
  ): Promise<CallToolResult> {
    const id = deriveEntityId('cap', [
      'mcp',
      environment.snapshotId,
      server.id,
      TOOL_CALL,
      protocolId,
      // A client that starts again counts from the start, so the number alone names no call.
      sha256CanonicalJson(call),
    ]);
    const callRequestId = resolveWorkerCallRequestId(protocolId, headerRequestId, id);
    return asMcpResult(
      await endOf(() =>
        callTool(
          environment,
          server,
          { id, requestId: callRequestId, ...call },
          authorize,
          null,
          signal
        )
      )
    );
  }

  /** Serves one server of the package as an MCP server of its own. */
  function createServer(connection: Connection, server: ToolServer): Server {
    return mcpServer(
      server.id,
      () => toolsOf(connection, server),
      (toolName, input, id) => numberedCall(connection, server, id, { toolName, input })
    );
  }

  /** Serves the fixed Tools with which an Agent finds the other servers of its package. */
  function createDiscovery(connection: Connection): Server {
    const { worker, authorize, signal } = connection;
    const { environment } = worker;
    /** The servers of the Workspace that this Agent does not have, while its person may read the Workspace. */
    const notAvailable = async () => {
      const ids = toolServersNotSupplied(environment);
      if (!ids?.length) return {};
      const mayRead = await authorize('workspace.read').then(
        () => true,
        (error: unknown) => {
          if (error instanceof OperationError && error.status === 403) return false;
          throw error;
        }
      );
      return mayRead ? { notAvailable: ids.map((id) => ({ id, reason: NOT_GIVEN })) } : {};
    };
    const listServers = async () => {
      const limits = await readToolLimits(worker);
      const servers = await Promise.all(
        environment.supply.mcpServers.map(async ({ id }) => {
          const summary = await serverOf(environment, id)?.describe({
            signal,
            authorize,
            approvedBy: null,
            turnMayBeOver: false,
          });
          if (!summary) return [];
          const { transport, health, toolNames } = summary;
          const conditionsOf = limits.conditionsOf(id);
          const names = toolNames.filter((name) => !conditionsOf(name).includes('prohibit'));
          return [{ id, transport, health, toolNames: names }];
        })
      );
      return { servers: servers.flat(), ...(await notAvailable()) };
    };
    const answer = async (name: string, input: unknown, id: string | number) => {
      /** Refuses a request. A refused call is recorded like every other call. */
      const refuse = (code: string, message: string, status: number) => {
        if (name !== DISCOVERY_CALL) throw new OperationError(code, message, status);
        const call = { toolName: name, input };
        return numberedCall(connection, refusingServer(code, message), discoveryNumber(id), call);
      };
      const parsed = readDiscoveryRequest(name, input);
      if (!parsed.ok) return refuse('mcp-invalid-arguments', parsed.message, 400);
      const asked = parsed.request;
      if (asked.kind === 'servers') return asText(await listServers());
      const server = serverOf(environment, asked.serverId);
      if (!server)
        return refuse(
          'mcp-server-unavailable',
          'This Turn has no tool server of this name. Read mcp.list-servers.',
          404
        );
      if (asked.kind === 'tools') return asText({ tools: await toolsOf(connection, server) });
      const call = { toolName: asked.toolName, input: asked.arguments };
      return numberedCall(connection, server, discoveryNumber(id), call);
    };
    return mcpServer(
      'discovery',
      async () => DISCOVERY_TOOLS.map(asTool),
      async (name, input, id) => {
        try {
          return await answer(name, input, id);
        } catch (error) {
          return asResult(endFor(error));
        }
      }
    );
  }

  return {
    capturedCall,
    mountRoutes(app) {
      app.post('/capabilities/mcp/:serverId', bodyLimit({ maxSize: REQUEST_BYTES }), async (c) => {
        const authorization = c.req.header('authorization') ?? null;
        const authorize = authenticate(authorization);
        try {
          const worker = await authorize();
          const serverId = c.req.param('serverId');
          const server =
            serverId === DISCOVERY_MCP_ID ? null : serverOf(worker.environment, serverId);
          if (!server && serverId !== DISCOVERY_MCP_ID)
            throw new OperationError('not_found', 'This Turn has no such MCP server.', 404);
          const body: unknown = await c.req.raw
            .clone()
            .json()
            .catch(() => null);
          const signal = AbortSignal.any([c.req.raw.signal, shutdown]);
          const rawHeaderRequestId = c.req.header('x-request-id');
          const headerRequestId =
            rawHeaderRequestId && RequestIdSchema.safeParse(rawHeaderRequestId).success
              ? rawHeaderRequestId
              : undefined;
          const connection = { worker, authorize, signal, requestId: headerRequestId };
          return await serveStatelessMcp(c.req.raw, body, () =>
            server ? createServer(connection, server) : createDiscovery(connection)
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

/**
 * A wire error whose data crosses to the caller unchanged while the failure that
 * caused it stays on this side of the MCP boundary in the usual cause chain.
 */
class WorkerToolProtocolError extends ProtocolError {
  constructor(code: number, message: string, data?: unknown, options?: ErrorOptions) {
    super(code, message, data);
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Speaks MCP for one set of Tools. */
function mcpServer(
  name: string,
  list: () => Promise<Tool[]>,
  call: (toolName: string, input: unknown, id: string | number) => Promise<CallToolResult>
): Server {
  const server = new Server(
    { name: `openkit-${name}`, version: '1.0.0' },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler('tools/list', async () => {
    try {
      return { tools: await list() };
    } catch (error) {
      const { code, result } = endFor(error);
      throw new WorkerToolProtocolError(
        ProtocolErrorCode.InternalError,
        String(result.message),
        {
          code,
        },
        { cause: error }
      );
    }
  });
  server.setRequestHandler('tools/call', ({ params }, { mcpReq }) =>
    call(params.name, params.arguments ?? {}, mcpReq.id)
  );
  return server;
}

const asTool = ({ name, description, inputSchema }: ToolDescription): Tool => ({
  name,
  ...(description === undefined ? {} : { description }),
  inputSchema: { ...inputSchema, type: 'object' },
});

/** The text of a result as the agent gets it. */
const resultText = (result: ToolResult): string => JSON.stringify(result);

/** The facts of a call as an agent gets them, whether it reads the text or the structure. */
const asResult = ({ status, result }: CallEnd): CallToolResult => ({
  ...(status === 'succeeded' ? {} : { isError: true }),
  content: [{ type: 'text', text: resultText(result) }],
  structuredContent: result,
});

/** Exactly what the agent gets for a call. */
const asMcpResult = (end: CallEnd): CallToolResult =>
  end.isMcpResult ? (end.result as CallToolResult) : asResult(end);

/** What an agent reads as reference. A list that is too long is refused, never shortened. */
function asText(value: unknown): CallToolResult {
  const result = { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
  if (Buffer.byteLength(JSON.stringify(result)) > MCP_RESULT_MAX_BYTES)
    throw new OperationError('mcp-result-too-large', MCP_RESULT_TOO_LARGE_MESSAGE, 502);
  return result;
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

function endFor(
  error: unknown,
  failure = error instanceof WorkerMcpGatewayCallError ? mcpCallFailure(error, 'read') : null
): CallEnd {
  const login = error instanceof UnknownToolOutcomeError ? error.login : error;
  if (login instanceof ActionLoginRequiredError)
    return { status: login.details.outcome, code: login.code, result: login.details };
  if (error instanceof UnknownToolOutcomeError || failure?.status === 'unknown')
    return unknownOutcome();
  if (error instanceof OperationError || error instanceof WorkerControlGatewayError)
    return ended('failed', error.code, error.message);
  console.warn('A Tool call of a Worker failed.', error);
  return unknownOutcome();
}

const unknownOutcome = () =>
  ended(
    'unknown',
    'outcome_unknown',
    'It is not known whether this call took effect, and it does not run again. Look at its effect before you make a new call.'
  );

const leftSupply = () =>
  ended('denied', 'tool-left-supply', 'This Tool is not available any more.');

const decisionEvidenceSymbol = Symbol('decisionEvidence');

/** Immutable Policy revision and evaluated rules captured together from one evaluation. */
interface DecisionEvidence {
  readonly policyRevision: string;
  readonly evaluatedRules: PolicyEvaluatedRulesV1 | undefined;
}

const attachDecisionEvidence = (error: object, evidence: DecisionEvidence): void => {
  Object.defineProperty(error, decisionEvidenceSymbol, { value: evidence });
};

const decisionEvidenceOf = (error: unknown): DecisionEvidence | undefined =>
  error && typeof error === 'object' && decisionEvidenceSymbol in error
    ? ((error as Record<symbol, unknown>)[decisionEvidenceSymbol] as DecisionEvidence)
    : undefined;

/** Reads the current authority of the person of a Worker, and keeps the decision that gave it. */
async function callingWorker(
  environment: AgentEnvironmentPackage,
  userId: string | null,
  read: (options: WorkspaceAuthorityOptions) => Promise<WorkspaceAuthority | null>,
  readClosed: () => ClosedThreads | undefined
): Promise<CallingWorker & { readonly kernel: PolicyDecision }> {
  let kernel: PolicyDecision | undefined;
  let policyRevision: string | undefined;
  const authority = await read({
    onEvaluation: ({ decision, policyRevision: evaluatedRevision }) => {
      kernel = decision;
      policyRevision = evaluatedRevision;
    },
  });
  if (!userId || !authority || !kernel) {
    const { code, message, status } = WORKSPACE_ACCESS_DENIED;
    const error = new OperationError(code, message, status);
    if (kernel) {
      attachDecisionEvidence(error, {
        policyRevision: policyRevision ?? 'unknown',
        evaluatedRules: buildEvaluatedRulesOrUndefined(evaluatedRulesOfKernelDecision(kernel)),
      });
    }
    throw error;
  }
  const isDeploymentAdministrator = authority === 'administrator';
  const closed = readClosed();
  return {
    environment,
    userId,
    caller: {
      kind: 'user',
      userId,
      isDeploymentAdministrator,
      ...(closed ? { closed } : {}),
    },
    kernel,
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** A text as far as a Thread keeps it. It says when something is missing. */
function beginningOf(text: string, isWhole: boolean, byteLength: number): string {
  const beginning = boundedJsonText(text, SHOWN_BYTES);
  return isWhole && beginning === text
    ? text
    : `${beginning}\n[The rest of this result is not kept. It has ${byteLength} bytes.]`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every text in the arguments or the result of a call, at any depth. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, member]) => [key, ...textsIn(member)])
    : [];
}

const turnIsOver = () =>
  new OperationError('turn_not_active', 'The Turn of this Worker does not run any more.', 409);
