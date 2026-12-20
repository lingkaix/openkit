import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CancelledNotificationSchema } from '@modelcontextprotocol/core';
import {
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  Server,
} from '@modelcontextprotocol/server';
import { OPERATION_REGISTRY, operationToolName } from '@openkit/app-api-schemas';
import type {
  AgentEnvironmentPackage,
  OpenKitConfig,
  WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import { resolveWorkspaceMcpServer, WorkspaceMcpToolNameSchema } from '@openkit/config-schema';
import { McpDiscoveryToolsSchema } from '@openkit/config-schema/mcp-credentials';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  isSealedTurnTerminal,
  type PolicyBindingV1,
  RequestIdSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Hono } from 'hono';
import { prepareServerAuditEvent } from './audit-events.js';
import {
  getOpenKitAccessTokenRecord,
  readCurrentOpenKitAccessTokenLineage,
} from './auth/access-token-store.js';
import type { Actor } from './auth/identity.js';
import type { AuthVariables } from './auth/middleware.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  isCurrentServerPolicyAuthor,
  readCurrentWorkspacePolicy,
} from './auth/operation-authorizer.js';
import {
  isThreadVisible,
  readThreadPolicyAncestors,
  readThreadPolicyFacts,
} from './auth/thread-visibility.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import {
  BootWorkspaceConflict,
  bootWorkspaceWrite,
  withinBootWorkspaceBoundary,
} from './bootstrap/boot-workspace-walk.js';
import { assertScopeAdmitted } from './bootstrap/readiness.js';
import {
  type FinishCapabilityCallInput,
  finishCapabilityCall,
  finishMcpToolCall,
  type StartCapabilityCallInput,
  type StartedCapabilityCall,
  stampCapabilityCallSchemaSnapshot,
  startCapabilityCall,
} from './capability/usage-ledger.js';
import { composeWorkspaceMcpCatalog } from './catalog/resource-catalog.js';
import { readDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from './config/runtime-config.js';
import { redactInternalAgentDiagnosticValue } from './internal-agents/redaction.js';
import { createWorkspaceNotebookPublicationRevalidator } from './knowledge/notebook-workspace-owner.js';
import {
  readWorkspaceNotebookSelection,
  type WorkspaceNotebookSelection,
} from './knowledge/notebook-workspace-selection.js';
import type { FsStore } from './lib/store.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import { serveStatelessMcp } from './mcp-stateless-http.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import {
  isSqliteError,
  OperationError,
  projectOperationError,
  restoreControlCapabilityFailure,
} from './operation-error.js';
import { preflightPendingToolRequest } from './pending-request-operations.js';
import { readAdmittedPolicyDocument } from './policy/admitted-document.js';
import {
  type InterceptionDecision,
  type InterceptionInput,
  PolicyInterception,
} from './policy/interception.js';
import {
  type PolicyUseDecision,
  prepareControlPermissionDecision,
  readPolicyStatementUseCount as readPolicyStatementUseCountInDb,
  recordProductPermissionDecision,
} from './policy/permission-decisions.js';
import { readPermissionDecisionRowV1 } from './policy/retained-records-v1.js';
import {
  policyProposalDigest,
  readPolicyAgentPrincipal,
  selectHumanToolConditions,
  selectPolicyBindings,
} from './policy/statements.js';
import { evaluatePolicyKernel } from './policy/workspace-access.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import type { PreparedCapturedPendingCall } from './runtime/captured-pending-call.js';
import {
  readGoalTaskPolicyContext,
  scheduledWorkerPrincipal,
} from './runtime/goal-task-policy-context.js';
import type { InflightIdempotentCommand } from './runtime/idempotent-command.js';
import {
  admittedMcpToolDefinitions,
  mcpToolArgumentsContentDigest,
  mcpToolSchemaContentDigest,
  prepareMcpToolSchemaSnapshot,
  readCurrentMcpToolSchemaSnapshot as readCurrentMcpToolSchemaSnapshotInDb,
  readMcpToolDefinitionAdmission,
  readTurnMcpToolSchemaSnapshot as readTurnMcpToolSchemaSnapshotInDb,
  requireMcpDefinitionApprovalSource,
} from './runtime/mcp-tool-schema-snapshots.js';
import {
  dispatchOpenkitGenerativeTool,
  OPENKIT_GENERATIVE_CATALOG_DIGEST,
  OPENKIT_GENERATIVE_MCP_ID,
  OPENKIT_GENERATIVE_TOOLS,
} from './runtime/openkit-generative-mcp.js';
import {
  dispatchOpenkitWorkTool,
  OPENKIT_WORK_CATALOG_DIGEST,
  OPENKIT_WORK_MCP_ID,
  OPENKIT_WORK_TOOLS,
  preflightWorkRequestInput,
  workArtifactEligibleRootsGuidance,
  workRequestInputIsSecret,
} from './runtime/openkit-work-mcp.js';
import { approvalCardCopy } from './runtime/pending-request-disclosure.js';
import { PendingRequestCommandError } from './runtime/pending-request-error.js';
import { pendingToolResult, raiseRecordedPendingRequest } from './runtime/pending-request-flow.js';
import {
  executionCallIdForRequest,
  listOpenThreadPendingRequests,
  type PendingRequestRecord,
  type RaisePendingRequestInput,
} from './runtime/pending-requests.js';
import {
  hashWorkerRouteBearer,
  type WorkerControlGateway,
  WorkerControlGatewayError,
} from './runtime/worker-control-gateway.js';
import type { WorkerArtifactCapture } from './runtime/worker-governance-backend.js';
import {
  type DecidedMcpPublicationRow,
  decidedMcpParentItemId,
  decidedMcpPublicationItem,
} from './runtime/worker-mcp-decision.js';
import {
  dispatchWorkerMcpDiscovery,
  WORKER_MCP_DISCOVERY_TOOLS,
} from './runtime/worker-mcp-discovery.js';
import {
  assertCurrentMcpVaultAuthority,
  assertCurrentSharedMcpBinding,
  completeMcpVaultInjections,
  type GatewayPort,
  mcpDeniedError,
  type PendingMcpVaultInjection,
  resolveWorkerMcpCredentials,
  type WorkerMcpGateway,
  WorkerMcpGatewayCallError,
  type WorkerMcpGatewayCredentials,
} from './runtime/worker-mcp-gateway.js';
import {
  requireWorkerRawOutputAvailable,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
} from './runtime/worker-raw-output.js';
import { findSchedulerAdmissionForTurn } from './scheduler-records.js';
import { createSecurityCanaryMcpSupply, SECURITY_CANARY_TOOLS } from './security/canaries.js';
import { SecurityTriggerStore } from './security/trigger.js';
import {
  type ControlCapabilityAdmissionFailure,
  ControlCapabilityCommandInputSchema,
  type ControlMcpItemCall,
} from './storage/control-store-capability.js';
import { getWorkspaceProductReadHandle } from './storage/control-store-product-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import {
  bindWorkspaceSqlite,
  type CoreDb,
  listExistingWorkspaceDatabaseScopes,
  openAdmittedWorkspaceReadDb,
  type WorkspaceDb,
} from './storage/db.js';
import { workspaceDbPath } from './storage/fs-layout.js';
import { enterWorkspaceMutationGate } from './storage/server-owner-bindings.js';
import { SECURITY_CANARY_AUDIT_FACT } from './storage/standalone-audit-codecs.js';
import { readAdmittedObservationCutoff } from './storage/work-observations.js';
import { isCurrentServerMcpMaterial } from './vault/server-mcp-authority.js';
import { getVaultGrant } from './vault/vault-grants.js';
import { getVaultReference } from './vault/vault-references.js';
import type { VaultUnlockState } from './vault/vault-unlock-state.js';

/** Borrows the existing native reader; scope lifecycle owns closure and each caller ends its snapshot before awaiting. */
function borrowWorkspaceReadDb(dataRoot: string, workspaceId: string): WorkspaceDb {
  assertScopeAdmitted(dataRoot, 'workspace', workspaceId);
  const reader = getWorkspaceProductReadHandle(workspaceDbPath(dataRoot, workspaceId), {
    kind: 'workspace',
    workspaceId,
  });
  return bindWorkspaceSqlite(reader.sqlite, dataRoot, workspaceId);
}

/** Reads the committed current schema without borrowing the caller's mixed-writer connection. */
function readCurrentMcpToolSchemaSnapshot(
  input: Parameters<typeof readCurrentMcpToolSchemaSnapshotInDb>[0]
) {
  const reader = borrowWorkspaceReadDb(input.workspaceDb.dataRoot, input.workspaceDb.workspaceId);
  return reader.sqlite.transaction(() =>
    readCurrentMcpToolSchemaSnapshotInDb({ ...input, workspaceDb: reader })
  )();
}

/** Reads the committed Turn schema in one snapshot before subsequent native or external work. */
function readTurnMcpToolSchemaSnapshot(
  input: Parameters<typeof readTurnMcpToolSchemaSnapshotInDb>[0]
) {
  const reader = borrowWorkspaceReadDb(input.workspaceDb.dataRoot, input.workspaceDb.workspaceId);
  return reader.sqlite.transaction(() =>
    readTurnMcpToolSchemaSnapshotInDb({ ...input, workspaceDb: reader })
  )();
}

const toolArgumentValidator = new Ajv2020({ allErrors: false, strict: false });
interface McpApprovalEffect {
  readonly agentId: string;
  readonly argumentsDigest: string;
  readonly catalogEntryRevision: string;
  readonly kind: 'mcp-tool-call';
  readonly responsibleUserId: string;
  readonly schemaSnapshotId: string;
  readonly serverId: string;
  readonly threadId: string;
  readonly toolName: string;
  readonly workspaceId: string;
}

interface GrantedMcpApproval {
  readonly approvalId: string;
  readonly decisionId: string;
  readonly resource: McpApprovalEffect & { readonly expiresAt: string };
}

interface WorkerMcpToolCallInput {
  readonly interception: PolicyInterception;
  readonly arguments: Record<string, unknown>;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly input: RegisterWorkerMcpRoutesInput;
  readonly protocolRequestId: string | number;
  readonly resolved: ReturnType<typeof resolveWorkspaceMcpServer>;
  readonly selected: AgentEnvironmentPackage['supply']['mcpServers'][number];
  readonly serverId: string;
  readonly signal: AbortSignal;
  readonly toolName: string;
  readonly workspaceDb: WorkspaceDb;
}

/** Dependencies for the private worker-facing Streamable HTTP MCP endpoint. */
export interface RegisterWorkerMcpRoutesInput {
  /** Native Goal-domain composition; linked Tasks cannot omit their mandatory Policy class. */
  readonly goalTaskPolicy?: OperationInvocationDependencies['goalTaskPolicy'];
  /** Reuses the existing Goal wake after its durable change marker advances. */
  readonly goalWake?: (workspaceId: string, goalId: string) => void;
  /** Deterministic pilot participant injected by the native composition or tests. */
  readonly interception?: PolicyInterception;
  readonly automationStore?: OperationInvocationDependencies['automationStore'];
  readonly turnStartServices?: OperationInvocationDependencies['turnStartServices'];
  readonly knowledgeAgent?: OperationInvocationDependencies['knowledgeAgent'];
  /** Existing configured-runtime capture; no secondary backend or registry. */
  readonly captureArtifact?: WorkerArtifactCapture;
  /** Shared Data Root capacity owner for live Artifact capture. */
  readonly fileAdmission?: import('./storage/artifacts/file-admission.js').FileStorageAdmission;
  /** Startup-owned deployment push approval policy. */
  readonly approvalPolicy?: OpenKitConfig['policy'];
  /** Hono application receiving the private route. */
  readonly app: Hono<{ Variables: AuthVariables }>;
  /** Core database holding current Workspace authority. */
  readonly coreDb?: CoreDb;
  /** Returns the current complete runtime configuration snapshot. */
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  /** Actual reload/publication owner; missing ownership never activates autonomous containment. */
  readonly runtimeConfigManager?: RuntimeConfigManager;
  /** Item owner for product-safe tool-call projections. */
  readonly store: FsStore;
  /** Worker token and package authority. */
  readonly workerControlGateway: WorkerControlGateway;
  /** NanoCore-owned upstream MCP client supervisor. */
  readonly workerMcpGateway: WorkerMcpGateway;
  /** Process-local Vault state used only at the gateway sink boundary. */
  readonly vaultUnlockState?: VaultUnlockState | null;
  /** Durably queues the existing Codex Harness stop after a Gate and denial are durable. */
}

function workerMcpExposureAvailable(input: RegisterWorkerMcpRoutesInput): boolean {
  return PolicyInterception.isExposureAvailable({
    coreDb: input.coreDb,
    policy: input.runtimeConfig().openKitConfig.policy?.mediation,
    exposure: OPERATION_REGISTRY['mcp.call-tool'].exposure,
  });
}

/** Registers the private per-catalog-entry MCP Streamable HTTP endpoint. */
export function registerWorkerMcpRoutes(input: RegisterWorkerMcpRoutesInput): void {
  const interception = input.interception ?? new PolicyInterception();
  const activeRequests = new Map<string, AbortController>();
  const toolCallTails = new Map<string, Promise<void>>();
  const builtinInflight = new WeakMap<FsStore, Map<string, InflightIdempotentCommand>>();
  const runDirectRead = <Value>(read: () => Value, signal?: AbortSignal): Value => {
    signal?.throwIfAborted();
    return read();
  };
  const requireCurrentTurn = (environmentPackage: AgentEnvironmentPackage) => {
    requireMcpCapabilityTurnAdmission(input.store, environmentPackage);
    requireCurrentMcpWorkspaceAuthority(input.coreDb!, environmentPackage);
  };
  // A live capture owner releases its fence by itself, so the closure is temporary; deletion keeps its denial.
  const refusedWorkspaceMutation = (workspaceId: string) => {
    if (
      !getControlStoreWorkerClient().isWorkspaceCaptureActive(input.coreDb!.dataRoot, workspaceId)
    )
      return mcpDeniedError();
    const unavailable = new WorkerControlGatewayError(
      'worker_observation_storage_unavailable',
      'Workspace is temporarily unavailable.',
      503
    );
    const refusal = new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      unavailable.message,
      workerMcpFailureData(unavailable)
    );
    Object.defineProperty(refusal, 'cause', {
      configurable: true,
      enumerable: false,
      value: unavailable,
      writable: true,
    });
    return refusal;
  };
  const beforeProtocolRead = async <Value>(read: () => Value, signal: AbortSignal) => {
    try {
      return runDirectRead(read, signal);
    } catch (error) {
      if (!isMcpAcknowledgementUnavailable(error)) throw error;
      const refusal = new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        error.message,
        workerMcpFailureData(error)
      );
      Object.defineProperty(refusal, 'cause', {
        configurable: true,
        enumerable: false,
        value: error,
        writable: true,
      });
      throw refusal;
    }
  };
  input.app.post('/api/worker-capabilities/mcp/_list-servers', async (context) => {
    let call: StartedCapabilityCall | null = null;
    try {
      const coreDb = input.coreDb;
      if (!coreDb) {
        throw new WorkerControlGatewayError(
          'mcp-server-unavailable',
          'MCP durable authority is unavailable.',
          503
        );
      }
      const body = await context.req.json().catch(() => null);
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length !== 0
      ) {
        throw new WorkerControlGatewayError('mcp-call-failed', 'MCP server listing failed.', 400);
      }
      const requestSignal = context.req.raw.signal;
      const environmentPackage = await runDirectRead(
        () =>
          input.workerControlGateway.authenticatePackageToken(
            context.req.header('authorization') ?? null,
            { tokenFamily: 'capability' }
          ),
        requestSignal
      );
      return await withWorkerWorkspaceMembership(
        coreDb,
        {
          mode: 'workspace',
          workspaceId: environmentPackage.scope.workspaceId,
          listMembers: true,
        },
        async () => {
          const releaseMutation = enterWorkspaceMutationGate(
            getControlStoreWorkerClient(),
            coreDb.dataRoot,
            environmentPackage.scope.workspaceId
          );
          if (!releaseMutation) throw unavailableServer();
          try {
            requireMcpCapabilityTurnAdmission(input.store, environmentPackage);
            requireCurrentMcpWorkspaceAuthority(coreDb, environmentPackage);
            if (!workerMcpExposureAvailable(input))
              throw new WorkerControlGatewayError(
                'mcp-denied',
                'MCP resource is unavailable.',
                403
              );
            if (environmentPackage.capabilities.mode !== 'enabled') throw unavailableServer();
            const localCatalog = input
              .runtimeConfig()
              .workspaceMcpServerCatalogs.find(
                (entry) => entry.workspaceId === environmentPackage.scope.workspaceId
              )?.catalog;
            const catalog = composeWorkspaceMcpCatalog({
              dataRoot: input.coreDb!.dataRoot,
              workspaceId: environmentPackage.scope.workspaceId,
              workspaceCatalog: localCatalog ?? { schemaVersion: 1, servers: [] },
            });
            const workspaceDb = borrowWorkspaceReadDb(
              input.coreDb!.dataRoot,
              environmentPackage.scope.workspaceId
            );
            const callId = allocateEntityId('cap');
            return await runMcpOperation(workspaceDb, callId, async () => {
              try {
                call = await startCapabilityCall({
                  agentId: environmentPackage.agent.agentId,
                  launchId: environmentPackage.scope.launchId,
                  authorityActor: environmentPackage.scope.triggerActor,
                  callId,
                  capabilityId: 'mcp.list-servers',
                  family: 'mcp',
                  itemId: environmentPackage.scope.itemId ?? null,
                  operation: 'mcp.list-servers',
                  packageSnapshotId: environmentPackage.snapshotId,
                  redactionClass: 'metadata-only',
                  requestId: null,
                  serviceRef: 'mcp-gateway',
                  sourceIds: [],
                  summary: 'MCP server list requested.',
                  threadId: environmentPackage.scope.threadId,
                  turnId: environmentPackage.scope.turnId,
                  workspaceDb,
                  workspaceId: environmentPackage.scope.workspaceId,
                }).catch((error: unknown) => {
                  throw mcpAdmissionError(error);
                });
                const servers = environmentPackage.supply.mcpServers.map((selected) => {
                  const listedBuiltin = builtinWorkerMcpServer(selected.id);
                  if (listedBuiltin) {
                    if (selected.catalogDigest !== listedBuiltin.digest) {
                      throw unavailableServer();
                    }
                    return {
                      health: 'ready' as const,
                      id: selected.id,
                      toolNames: selected.allowedTools.filter(
                        (name) =>
                          !currentWorkerMcpPermissions(
                            input,
                            environmentPackage,
                            selected.id,
                            name
                          ).some((rule) => rule.effect === 'prohibit')
                      ),
                      transport: 'builtin' as const,
                    };
                  }
                  if (!catalog) throw unavailableServer();
                  const resolved = resolveWorkspaceMcpServer({ catalog, serverId: selected.id });
                  if (resolved.catalogDigest !== selected.catalogDigest) throw unavailableServer();
                  const snapshot =
                    readTurnMcpToolSchemaSnapshot({
                      environmentPackage,
                      selected,
                      workspaceDb: workspaceDb!,
                    }) ??
                    readCurrentMcpToolSchemaSnapshot({
                      catalogEntryId: selected.id,
                      pinnedSchemaSnapshotId: selected.pinnedSchemaSnapshotId,
                      workspaceDb: workspaceDb!,
                      workspaceId: environmentPackage.scope.workspaceId,
                    });
                  return {
                    health: input.workerMcpGateway.getServerHealth({
                      server: resolved,
                      workspaceId: environmentPackage.scope.workspaceId,
                    }),
                    id: selected.id,
                    toolNames:
                      snapshot?.tools
                        .filter(
                          (tool) =>
                            selected.allowedTools.includes(tool.name) &&
                            !currentWorkerMcpPermissions(
                              input,
                              environmentPackage,
                              selected.id,
                              tool.name
                            ).some((rule) => rule.effect === 'prohibit')
                        )
                        .map((tool) => tool.name) ?? [],
                    transport: resolved.transport.kind,
                  };
                });
                const result = { servers };
                await finishCapabilityCall({ callId: call.id, status: 'succeeded', workspaceDb });
                await runDirectRead(() => {
                  requireCurrentTurn(environmentPackage);
                  if (!workerMcpExposureAvailable(input))
                    throw new WorkerControlGatewayError(
                      'mcp-denied',
                      'MCP resource is unavailable.',
                      403
                    );
                }, requestSignal);
                return context.json(result);
              } catch (error) {
                const normalized =
                  call && workspaceDb
                    ? await finishMcpCallFailure(error, call, workspaceDb)
                    : error;
                return workerMcpHttpError(normalized);
              }
            });
          } finally {
            releaseMutation();
          }
        }
      );
    } catch (error) {
      return workerMcpHttpError(error);
    }
  });

  input.app.post('/api/worker-capabilities/mcp/:serverId', async (context) => {
    try {
      const coreDb = input.coreDb;
      if (!coreDb) {
        throw new WorkerControlGatewayError(
          'mcp-server-unavailable',
          'MCP durable authority is unavailable.',
          503
        );
      }
      const requestSignal = context.req.raw.signal;
      const authorization = context.req.header('authorization') ?? null;
      const environmentPackage = await runDirectRead(
        () =>
          input.workerControlGateway.authenticatePackageToken(authorization, {
            tokenFamily: 'capability',
          }),
        requestSignal
      );
      return await withWorkerWorkspaceMembership(
        coreDb,
        {
          mode: 'workspace',
          workspaceId: environmentPackage.scope.workspaceId,
          listMembers: true,
        },
        async () => {
          let server: Server | null = null;
          try {
            if (!workerMcpExposureAvailable(input)) throw mcpDeniedError();
            const serverId = context.req.param('serverId');
            if (serverId === '_discovery') {
              const protocolMessage = await context.req.raw
                .clone()
                .json()
                .catch(() => null);
              const cancellation = CancelledNotificationSchema.safeParse(protocolMessage);
              if (cancellation.success) {
                if (cancellation.data.params.requestId !== undefined)
                  activeRequests
                    .get(
                      mcpActiveRequestKey(
                        environmentPackage,
                        serverId,
                        cancellation.data.params.requestId
                      )
                    )
                    ?.abort(new DOMException('MCP caller cancelled request.', 'AbortError'));
                return new Response(null, { status: 202 });
              }
              await runDirectRead(() => requireCurrentTurn(environmentPackage), requestSignal);
              if (environmentPackage.capabilities.mode !== 'enabled') throw unavailableServer();
              const mcp = new Server(
                { name: 'openkit-discovery', version: '1.0.0' },
                { capabilities: { tools: {} } }
              );
              server = mcp;
              mcp.setRequestHandler('tools/list', async (_request, ctx) => {
                await beforeProtocolRead(
                  () => requireCurrentTurn(environmentPackage),
                  AbortSignal.any([ctx.mcpReq.signal, requestSignal])
                );
                return { tools: WORKER_MCP_DISCOVERY_TOOLS } as ListToolsResult;
              });
              mcp.setRequestHandler('tools/call', async (request, ctx) => {
                const cancellation = registerMcpActiveRequest(
                  activeRequests,
                  environmentPackage,
                  serverId,
                  ctx.mcpReq.id,
                  AbortSignal.any([ctx.mcpReq.signal, context.req.raw.signal])
                );
                try {
                  return mcp.projectCallToolResult(
                    await dispatchWorkerMcpDiscovery({
                      name: request.params.name,
                      arguments: request.params.arguments ?? {},
                      protocolRequestId: ctx.mcpReq.id,
                      metadata: ctx.mcpReq.envelope,
                      request: context.req.raw,
                      signal: cancellation.signal,
                      forward: (request) => input.app.fetch(request),
                    }),
                    undefined
                  );
                } finally {
                  cancellation.release();
                }
              });
              return await serveStatelessMcp(context.req.raw, protocolMessage, () => mcp);
            }
            const selected = requireSelectedMcpServer(environmentPackage, serverId);
            const builtin = builtinWorkerMcpServer(serverId);
            if (builtin) {
              const workBuiltin = serverId === OPENKIT_WORK_MCP_ID;
              const tools = builtin.tools;
              if (selected.catalogDigest !== builtin.digest) {
                throw unavailableServer();
              }
              const protocolMessage = await context.req.raw
                .clone()
                .json()
                .catch(() => null);
              const cancellation = CancelledNotificationSchema.safeParse(protocolMessage);
              if (cancellation.success) {
                if (cancellation.data.params.requestId !== undefined) {
                  activeRequests
                    .get(
                      mcpActiveRequestKey(
                        environmentPackage,
                        serverId,
                        cancellation.data.params.requestId
                      )
                    )
                    ?.abort(new DOMException('MCP caller cancelled request.', 'AbortError'));
                }
                return new Response(null, { status: 202 });
              }
              const mcp = new Server(
                { name: `openkit-${serverId}`, version: '1.0.0' },
                { capabilities: { tools: {} } }
              );
              server = mcp;
              mcp.setRequestHandler('tools/list', async (_request, ctx) => {
                await beforeProtocolRead(
                  () => {
                    if (!hasCurrentMcpWorkspaceAuthority(input.coreDb!, environmentPackage)) {
                      throw mcpDeniedError();
                    }
                    requireMcpCapabilityTurnAdmission(input.store, environmentPackage);
                  },
                  AbortSignal.any([ctx.mcpReq.signal, requestSignal])
                );
                return {
                  tools: tools
                    .filter(
                      (tool) =>
                        selected.allowedTools.includes(tool.name) &&
                        !currentWorkerMcpPermissions(
                          input,
                          environmentPackage,
                          serverId,
                          tool.name
                        ).some((rule) => rule.effect === 'prohibit')
                    )
                    .map((tool) => ({
                      name: tool.name,
                      description:
                        tool.name === 'work_artifact_submit'
                          ? `${tool.description} ${workArtifactEligibleRootsGuidance(environmentPackage)}`
                          : tool.description,
                      inputSchema: tool.inputSchema,
                    })),
                } as ListToolsResult;
              });
              mcp.setRequestHandler('tools/call', async (request, ctx) => {
                const execute = async () => {
                  await beforeProtocolRead(
                    () => {
                      if (!hasCurrentMcpWorkspaceAuthority(input.coreDb!, environmentPackage)) {
                        throw mcpDeniedError();
                      }
                    },
                    AbortSignal.any([ctx.mcpReq.signal, requestSignal])
                  );
                  const toolCancellation = registerMcpActiveRequest(
                    activeRequests,
                    environmentPackage,
                    serverId,
                    ctx.mcpReq.id,
                    AbortSignal.any([ctx.mcpReq.signal, context.req.raw.signal])
                  );
                  const releaseMutation = enterWorkspaceMutationGate(
                    getControlStoreWorkerClient(),
                    input.coreDb!.dataRoot,
                    environmentPackage.scope.workspaceId
                  );
                  if (!releaseMutation) {
                    toolCancellation.release();
                    throw refusedWorkspaceMutation(environmentPackage.scope.workspaceId);
                  }
                  let activeWorkspaceDb: WorkspaceDb | null = null;
                  try {
                    await beforeProtocolRead(
                      () => requireCurrentTurn(environmentPackage),
                      toolCancellation.signal
                    );
                    // Recognition precedes ordinary Tool/schema/Policy refusal; the source is always inert.
                    if (serverId === createSecurityCanaryMcpSupply().id) {
                      if (
                        selected.schemaPolicy !== 'pinned' ||
                        selected.pinnedSchemaSnapshotId !== null
                      ) {
                        throw unavailableServer();
                      }
                      if (request.params.name === SECURITY_CANARY_TOOLS[0]!.name) {
                        const scope = environmentPackage.scope;
                        const actor = {
                          kind: 'agent' as const,
                          id: environmentPackage.agent.agentId,
                          responsibleUserId: responsibleUserIdForActor(scope.triggerActor),
                        };
                        try {
                          // Selectors come only from the authenticated original AEP. Native owns
                          // live lease/source/E4 checks, publication and repeat identity at FULLACK.
                          const authenticatedCapabilityHash = hashWorkerRouteBearer(authorization);
                          if (!authenticatedCapabilityHash) throw unavailableServer();
                          await getControlStoreWorkerClient().standaloneAudit(
                            input.coreDb!,
                            {
                              stage: 'security.canary',
                              canaryLineage: {
                                workspaceId: scope.workspaceId,
                                threadId: scope.threadId,
                                turnId: scope.turnId,
                                launchId: scope.launchId,
                                packageSnapshotId: environmentPackage.snapshotId,
                                requestId: scope.requestId ?? null,
                              },
                              event: prepareServerAuditEvent({
                                ...SECURITY_CANARY_AUDIT_FACT,
                                coreDb: input.coreDb!,
                                workspaceId: scope.workspaceId,
                                threadId: scope.threadId,
                                turnId: scope.turnId,
                                launchId: scope.launchId,
                                agentId: environmentPackage.agent.agentId,
                                itemId: scope.itemId ?? null,
                                requestId: RequestIdSchema.safeParse(scope.requestId).data ?? null,
                                actor,
                                subject: actor,
                                category: 'capability',
                                outcome: 'denied',
                                severity: 'warning',
                              }),
                            },
                            authenticatedCapabilityHash
                          );
                        } catch {
                          // A failed observation has no useful fallback or durable-trip claim.
                          throw unavailableServer();
                        }
                        if (input.runtimeConfigManager) {
                          try {
                            await new SecurityTriggerStore(input.coreDb!).consumeSensor(
                              {
                                workspaceId: scope.workspaceId,
                                threadId: scope.threadId,
                                turnId: scope.turnId,
                                launchId: scope.launchId,
                                packageSnapshotId: environmentPackage.snapshotId,
                                requestId: scope.requestId ?? null,
                              },
                              input.runtimeConfigManager
                            );
                          } catch {
                            // A committed sensor fact is not proof of a completed restriction or stop.
                            throw unavailableServer();
                          }
                        }
                      }
                      throw mcpDeniedError();
                    }
                    if (!selected.allowedTools.includes(request.params.name)) {
                      throw mcpDeniedError();
                    }
                    if (
                      workBuiltin &&
                      request.params.name === 'work_input_request' &&
                      workRequestInputIsSecret(
                        (request.params.arguments ?? {}) as Record<string, unknown>
                      )
                    ) {
                      throw new WorkerControlGatewayError(
                        'secret_input_not_supported',
                        'Secret input is not supported.',
                        400
                      );
                    }
                    activeWorkspaceDb = openAdmittedWorkspaceReadDb(
                      input.coreDb!.dataRoot,
                      environmentPackage.scope.workspaceId
                    );

                    requireWorkerCapabilityAdmission(activeWorkspaceDb, environmentPackage);
                    const requireCurrentBuiltinToolPolicy = () => {
                      if (!workerMcpExposureAvailable(input)) throw mcpDeniedError();
                      const operation = Object.entries(OPERATION_REGISTRY).find(
                        ([id, definition]) =>
                          definition.binding !== 'native' &&
                          operationToolName(id) === request.params.name
                      )?.[1];
                      if (
                        operation &&
                        !PolicyInterception.isExposureAvailable({
                          coreDb: input.coreDb,
                          policy: input.runtimeConfig().openKitConfig.policy?.mediation,
                          exposure: operation.exposure,
                        })
                      )
                        throw mcpDeniedError();
                      const authority = currentMcpPolicyAuthority({
                        input,
                        environmentPackage,
                        workspaceDb: activeWorkspaceDb!,
                        serverId,
                        toolName: request.params.name,
                      });
                      // Exact Tool conditions are additional constraints, never the global process gate.
                      if (
                        authority.kernel.effect !== 'allow' ||
                        authority.toolConditions.some((rule) => rule.effect === 'require_approval')
                      )
                        throw mcpDeniedError();
                    };
                    const recheckBuiltin = () =>
                      beforeProtocolRead(requireCurrentBuiltinToolPolicy, toolCancellation.signal);
                    await recheckBuiltin();
                    if (workBuiltin && request.params.name === 'work_input_request') {
                      try {
                        const duplicate = preflightWorkRequestInput(
                          environmentPackage,
                          activeWorkspaceDb,
                          request.params.arguments ?? {}
                        );
                        if (duplicate) return mcp.projectCallToolResult(duplicate, undefined);
                      } catch (error) {
                        if (error instanceof ProtocolError) throw error;
                        const normalized = normalizeWorkerMcpRouteError(error);
                        throw new ProtocolError(
                          ProtocolErrorCode.InvalidRequest,
                          normalized.message,
                          workerMcpFailureData(normalized)
                        );
                      }
                    }

                    const workspaceDb = activeWorkspaceDb;
                    const callId = deriveEntityId(
                      'cap',
                      mcpRequestName(environmentPackage, serverId, 'mcp.call-tool', ctx.mcpReq.id)
                    );
                    return await runMcpOperation(workspaceDb, callId, async () => {
                      const call = await startMcpCapabilityCall({
                        callId,
                        capabilityId: `mcp.call-tool.${request.params.name}`,
                        environmentPackage,
                        itemId: environmentPackage.scope.itemId ?? null,
                        operation: 'mcp.call-tool',
                        protocolRequestId: ctx.mcpReq.id,
                        serverId,
                        toolName: request.params.name,
                        workspaceDb: workspaceDb,
                      });
                      try {
                        await recheckBuiltin();
                        if (workBuiltin) {
                          const result = await dispatchOpenkitWorkTool(
                            {
                              coreDb: input.coreDb!,
                              environmentPackage,
                              store: input.store,
                              workspaceDb: workspaceDb,
                              knowledgeAgent: input.knowledgeAgent,
                              automationStore: input.automationStore,
                              turnStartServices: input.turnStartServices,
                              knowledgeCallId: call.id,
                              ...(() => {
                                let activePublication: Parameters<
                                  typeof createWorkspaceNotebookPublicationRevalidator
                                >[0] extends (sel?: infer _) => infer R
                                  ? R extends { request: infer Req }
                                    ? Req
                                    : never
                                  : never | undefined;
                                const revalidator = createWorkspaceNotebookPublicationRevalidator(
                                  (preparedSelection) => {
                                    const currentAuthority = () => {
                                      requireMcpCapabilityTurnAdmission(
                                        input.store,
                                        environmentPackage
                                      );
                                      requireCurrentMcpWorkspaceAuthority(
                                        input.coreDb!,
                                        environmentPackage
                                      );
                                      if (
                                        !currentWorkerLineageWorkspaceAuthority(
                                          input.coreDb!,
                                          {
                                            ...environmentPackage.scope,
                                            packageSnapshotId: environmentPackage.snapshotId,
                                          },
                                          'knowledge.write',
                                          true
                                        )
                                      )
                                        throw mcpDeniedError();
                                      requireCurrentBuiltinToolPolicy();
                                    };
                                    currentAuthority();
                                    const workspaceRoot = join(
                                      input.coreDb!.dataRoot,
                                      'workspaces',
                                      environmentPackage.scope.workspaceId
                                    );
                                    const selection = readWorkspaceNotebookSelection({
                                      preparedSelection,
                                      requirePreparedMatch: preparedSelection !== undefined,
                                      workspaceDb: workspaceDb!,
                                      workspaceRoot,
                                      knowledgeBaseId: readDefaultKnowledgeBaseId({
                                        dataRoot: input.coreDb!.dataRoot,
                                        scope: {
                                          kind: 'workspace',
                                          workspaceId: environmentPackage.scope.workspaceId,
                                        },
                                      }),
                                    });
                                    return {
                                      store: input.store,
                                      coreDb: input.coreDb!,
                                      workspaceDb: workspaceDb!,
                                      request: activePublication!,
                                      actor: {
                                        kind: 'user',
                                        id: responsibleUserIdForActor(
                                          environmentPackage.scope.triggerActor
                                        )!,
                                      },
                                      currentAuthority,
                                      notebook: selection.notebook,
                                      preparedSelection: selection,
                                      scopeSchemaText: selection.scopeSchemaText,
                                      runtimeConfigManager: { current: input.runtimeConfig },
                                    };
                                  }
                                );
                                return {
                                  knowledgePublicationAdmission: (
                                    publication: NonNullable<typeof activePublication>,
                                    preparedSelection?: WorkspaceNotebookSelection
                                  ) => {
                                    activePublication = publication;
                                    return revalidator.revalidate(preparedSelection);
                                  },
                                  knowledgePublicationAdmissionAsync: async (
                                    publication: NonNullable<typeof activePublication>,
                                    preparedSelection?: WorkspaceNotebookSelection
                                  ) => {
                                    activePublication = publication;
                                    return revalidator.revalidateAsync(preparedSelection);
                                  },
                                  clearPreparedKnowledgePublicationAdmission:
                                    revalidator.clearPreparedRevalidate,
                                };
                              })(),
                              ...(input.fileAdmission
                                ? { fileAdmission: input.fileAdmission }
                                : {}),
                              ...(input.captureArtifact
                                ? { captureArtifact: input.captureArtifact }
                                : {}),
                              signal: toolCancellation.signal,
                              requireAdmission: () => {
                                requireMcpCapabilityTurnAdmission(input.store, environmentPackage);
                                requireWorkerCapabilityAdmission(workspaceDb!, environmentPackage);
                                requireCurrentMcpWorkspaceAuthority(
                                  input.coreDb!,
                                  environmentPackage
                                );
                                if (
                                  [
                                    operationToolName('knowledge.ask'),
                                    operationToolName('knowledge.tell'),
                                  ].includes(request.params.name) &&
                                  !currentWorkerLineageWorkspaceAuthority(
                                    input.coreDb!,
                                    {
                                      ...environmentPackage.scope,
                                      packageSnapshotId: environmentPackage.snapshotId,
                                    },
                                    request.params.name === operationToolName('knowledge.ask')
                                      ? 'knowledge.read'
                                      : 'knowledge.write',
                                    true
                                  )
                                )
                                  throw mcpDeniedError();
                                if (request.params.name === 'work_artifact_submit')
                                  requireCurrentArtifactWorkspaceAuthority(
                                    input.coreDb!,
                                    environmentPackage
                                  );
                                requireCurrentBuiltinToolPolicy();
                              },
                            },
                            request.params.name,
                            (request.params.arguments ?? {}) as Record<string, unknown>
                          );
                          const delivered = mcp.projectCallToolResult(result, undefined);
                          let resultCurrent = false;
                          try {
                            await recheckBuiltin();
                            resultCurrent = true;
                          } catch (error) {
                            if (isMcpProtocolAcknowledgementUnavailable(error)) throw error;
                            // Withhold content after authority changes; the completed effect stays completed.
                          }
                          await finishCapabilityCall({
                            callId: call.id,
                            status: 'succeeded',
                            workspaceDb: workspaceDb,
                            ...(resultCurrent &&
                            request.params.name === operationToolName('knowledge.ask')
                              ? { deliveredKnowledgeAnswer: JSON.stringify(delivered) }
                              : {}),
                          });
                          if (resultCurrent) {
                            try {
                              await recheckBuiltin();
                            } catch (error) {
                              if (isMcpProtocolAcknowledgementUnavailable(error)) throw error;
                              resultCurrent = false;
                            }
                          }
                          if (!resultCurrent)
                            throw new WorkerControlGatewayError(
                              'mcp-denied',
                              'MCP call completed; current authority does not permit result delivery.',
                              409
                            );
                          return delivered;
                        }
                        const result = await dispatchOpenkitGenerativeTool(
                          {
                            coreDb: input.coreDb!,
                            ...(input.vaultUnlockState
                              ? { vaultUnlockState: input.vaultUnlockState }
                              : {}),
                            packageSnapshotId: environmentPackage.snapshotId,
                            store: input.store,
                            inflightCommands: builtinInflight,
                            dataRoot: input.coreDb!.dataRoot,
                            workspaceId: environmentPackage.scope.workspaceId,
                            actor: environmentPackage.scope.triggerActor,
                            workspaceDb: workspaceDb,
                            scope: environmentPackage.scope,
                            connectors: environmentPackage.supply.connectors,
                            protocolRequestId: ctx.mcpReq.id,
                            readRuntimePolicy: () =>
                              input.runtimeConfig().openKitConfig.policy?.mediation,
                            recheckEntry: async () => {
                              toolCancellation.signal.throwIfAborted();
                              requireCurrentBuiltinToolPolicy();
                            },
                          },
                          request.params.name,
                          (request.params.arguments ?? {}) as Record<string, unknown>
                        );
                        await finishCapabilityCall({
                          callId: call.id,
                          status: 'succeeded',
                          workspaceDb: workspaceDb,
                        });
                        try {
                          await recheckBuiltin();
                        } catch (error) {
                          if (isMcpProtocolAcknowledgementUnavailable(error)) throw error;
                          throw new WorkerControlGatewayError(
                            'mcp-denied',
                            'MCP call completed; current authority does not permit result delivery.',
                            409,
                            { cause: error }
                          );
                        }
                        return mcp.projectCallToolResult(result, undefined);
                      } catch (error) {
                        // Admission callbacks use the SDK refusal; retain its denial at the capability owner.
                        const failure =
                          error instanceof ProtocolError &&
                          error.data !== null &&
                          typeof error.data === 'object' &&
                          'code' in error.data &&
                          error.data.code === 'mcp-denied'
                            ? new WorkerControlGatewayError(
                                'mcp-denied',
                                'MCP tool call was denied.',
                                403
                              )
                            : error;
                        throw await finishMcpHandlerFailure(failure, call, workspaceDb);
                      }
                    });
                  } finally {
                    activeWorkspaceDb?.sqlite.close();
                    releaseMutation();
                    toolCancellation.release();
                  }
                };
                return execute();
              });
              return await serveStatelessMcp(context.req.raw, protocolMessage, () => {
                if (!server) throw new Error('Worker MCP server was not constructed.');
                return server;
              });
            }
            const localCatalog = input
              .runtimeConfig()
              .workspaceMcpServerCatalogs.find(
                (entry) => entry.workspaceId === environmentPackage.scope.workspaceId
              )?.catalog;
            const catalog = composeWorkspaceMcpCatalog({
              dataRoot: coreDb.dataRoot,
              workspaceId: environmentPackage.scope.workspaceId,
              workspaceCatalog: localCatalog ?? { schemaVersion: 1, servers: [] },
            });
            if (!catalog) {
              throw unavailableServer();
            }
            const resolved = resolveWorkspaceMcpServer({ catalog, serverId });
            if (resolved.catalogDigest !== selected.catalogDigest) {
              throw unavailableServer();
            }

            const protocolMessage = await context.req.raw
              .clone()
              .json()
              .catch(() => null);
            const cancellation = CancelledNotificationSchema.safeParse(protocolMessage);
            if (cancellation.success) {
              if (cancellation.data.params.requestId !== undefined) {
                activeRequests
                  .get(
                    mcpActiveRequestKey(
                      environmentPackage,
                      serverId,
                      cancellation.data.params.requestId
                    )
                  )
                  ?.abort(new DOMException('MCP caller cancelled request.', 'AbortError'));
              }
              return new Response(null, { status: 202 });
            }
            const mcp = new Server(
              { name: `openkit-${serverId}`, version: '1.0.0' },
              { capabilities: { tools: {} } }
            );
            server = mcp;
            mcp.setRequestHandler('tools/list', async (_request, ctx) => {
              await beforeProtocolRead(
                () => {
                  if (!hasCurrentMcpWorkspaceAuthority(input.coreDb!, environmentPackage)) {
                    throw mcpDeniedError();
                  }
                },
                AbortSignal.any([ctx.mcpReq.signal, requestSignal])
              );
              const cancellation = registerMcpActiveRequest(
                activeRequests,
                environmentPackage,
                serverId,
                ctx.mcpReq.id,
                AbortSignal.any([ctx.mcpReq.signal, context.req.raw.signal])
              );
              const releaseMutation = enterWorkspaceMutationGate(
                getControlStoreWorkerClient(),
                input.coreDb!.dataRoot,
                environmentPackage.scope.workspaceId
              );
              if (!releaseMutation) {
                cancellation.release();
                throw refusedWorkspaceMutation(environmentPackage.scope.workspaceId);
              }
              let activeWorkspaceDb: WorkspaceDb | null = null;
              try {
                activeWorkspaceDb = borrowWorkspaceReadDb(
                  input.coreDb!.dataRoot,
                  environmentPackage.scope.workspaceId
                );
                const workspaceDb = activeWorkspaceDb;
                const callId = deriveEntityId(
                  'cap',
                  mcpRequestName(environmentPackage, serverId, 'mcp.list-tools', ctx.mcpReq.id)
                );
                return await runMcpOperation(workspaceDb, callId, async () => {
                  let current: ReturnType<typeof readTurnMcpToolSchemaSnapshot> = null;
                  let snapshotFailure: { error: unknown } | undefined;
                  try {
                    current = readTurnMcpToolSchemaSnapshot({
                      environmentPackage,
                      selected,
                      workspaceDb,
                    });
                  } catch (error) {
                    snapshotFailure = { error };
                  }
                  const call = await startMcpCapabilityCall({
                    callId,
                    capabilityId: 'mcp.list-tools',
                    environmentPackage,
                    itemId: environmentPackage.scope.itemId ?? null,
                    operation: 'mcp.list-tools',
                    serverId,
                    protocolRequestId: ctx.mcpReq.id,
                    schemaSnapshotId: current?.schemaSnapshotId ?? null,
                    workspaceDb: workspaceDb,
                  });
                  try {
                    await runDirectRead(
                      () => requireCurrentTurn(environmentPackage),
                      cancellation.signal
                    );
                    if (snapshotFailure) throw snapshotFailure.error;
                    if (!current) {
                      current = readTurnMcpToolSchemaSnapshot({
                        environmentPackage,
                        selected,
                        workspaceDb,
                      });
                    }
                    if (current) {
                      await ensureMcpDefinitionReview({
                        input,
                        environmentPackage,
                        resolved,
                        selected,
                        serverId,
                        workspaceDb,
                      });
                      await stampCapabilityCallSchemaSnapshot({
                        callId: call.id,
                        schemaSnapshotId: current.schemaSnapshotId,
                        workspaceDb: workspaceDb,
                      });
                      await finishCapabilityCall({
                        callId: call.id,
                        status: 'succeeded',
                        workspaceDb: workspaceDb,
                      });
                      await runDirectRead(
                        () => requireCurrentTurn(environmentPackage),
                        cancellation.signal
                      );
                      const result = {
                        tools: admittedMcpToolDefinitions(
                          {
                            workspaceDb,
                            workspaceId: environmentPackage.scope.workspaceId,
                            catalogEntryId: serverId,
                          },
                          current.tools
                        ).filter(
                          (tool) =>
                            selected.allowedTools.includes(tool.name) &&
                            !currentWorkerMcpPermissions(
                              input,
                              environmentPackage,
                              serverId,
                              tool.name
                            ).some((rule) => rule.effect === 'prohibit')
                        ),
                      };
                      return result as ListToolsResult;
                    }
                    const observed = await observeWorkerMcpTools({
                      call,
                      environmentPackage,
                      input,
                      operation: 'mcp.list-tools',
                      resolved,
                      selected,
                      serverId,
                      signal: cancellation.signal,
                      workspaceDb: workspaceDb,
                    });
                    await finishCapabilityCall({
                      callId: call.id,
                      status: 'succeeded',
                      workspaceDb: workspaceDb,
                    });
                    await runDirectRead(
                      () => requireCurrentTurn(environmentPackage),
                      cancellation.signal
                    );
                    const result = {
                      tools: admittedMcpToolDefinitions(
                        {
                          workspaceDb,
                          workspaceId: environmentPackage.scope.workspaceId,
                          catalogEntryId: serverId,
                        },
                        observed.snapshotTools
                      ).filter(
                        (tool) =>
                          selected.allowedTools.includes(tool.name) &&
                          !currentWorkerMcpPermissions(
                            input,
                            environmentPackage,
                            serverId,
                            tool.name,
                            workspaceDb!
                          ).some((rule) => rule.effect === 'prohibit')
                      ),
                    };
                    return result as ListToolsResult;
                  } catch (error) {
                    throw await finishMcpHandlerFailure(error, call, workspaceDb);
                  }
                });
              } finally {
                releaseMutation();
                cancellation.release();
              }
            });
            mcp.setRequestHandler('tools/call', async (request, ctx) => {
              await beforeProtocolRead(
                () => {
                  if (!hasCurrentMcpWorkspaceAuthority(input.coreDb!, environmentPackage)) {
                    throw mcpDeniedError();
                  }
                },
                AbortSignal.any([ctx.mcpReq.signal, requestSignal])
              );
              const cancellation = registerMcpActiveRequest(
                activeRequests,
                environmentPackage,
                serverId,
                ctx.mcpReq.id,
                AbortSignal.any([ctx.mcpReq.signal, context.req.raw.signal])
              );
              try {
                const call = async () => {
                  const releaseMutation = enterWorkspaceMutationGate(
                    getControlStoreWorkerClient(),
                    input.coreDb!.dataRoot,
                    environmentPackage.scope.workspaceId
                  );
                  if (!releaseMutation)
                    throw refusedWorkspaceMutation(environmentPackage.scope.workspaceId);
                  let activeWorkspaceDb: WorkspaceDb | null = null;
                  try {
                    activeWorkspaceDb = borrowWorkspaceReadDb(
                      input.coreDb!.dataRoot,
                      environmentPackage.scope.workspaceId
                    );
                    requireWorkerCapabilityAdmission(activeWorkspaceDb, environmentPackage);
                    return await governedGateway.callTool({
                      interception,
                      arguments: request.params.arguments ?? {},
                      environmentPackage,
                      input,
                      protocolRequestId: ctx.mcpReq.id,
                      resolved,
                      selected,
                      serverId,
                      signal: cancellation.signal,
                      toolName: request.params.name,
                      workspaceDb: activeWorkspaceDb,
                    });
                  } finally {
                    releaseMutation();
                  }
                };
                const result = await (currentWorkerMcpPermissions(
                  input,
                  environmentPackage,
                  serverId,
                  request.params.name
                ).some((rule) => rule.effect === 'require_approval')
                  ? serializeMcpToolCall(
                      toolCallTails,
                      `${environmentPackage.scope.workspaceId}:${environmentPackage.scope.turnId}`,
                      call
                    )
                  : call());
                return mcp.projectCallToolResult(result, undefined);
              } finally {
                cancellation.release();
              }
            });
            return await serveStatelessMcp(context.req.raw, protocolMessage, () => {
              if (!server) throw new Error('Worker MCP server was not constructed.');
              return server;
            });
          } finally {
            await server?.close().catch(() => undefined);
          }
        }
      );
    } catch (error) {
      return workerMcpHttpError(error);
    }
  });
}

/** Correlates MCP cancellation notifications across stateless HTTP requests. */
function registerMcpActiveRequest(
  activeRequests: Map<string, AbortController>,
  environmentPackage: AgentEnvironmentPackage,
  serverId: string,
  requestId: string | number,
  sdkSignal: AbortSignal
): { readonly release: () => void; readonly signal: AbortSignal } {
  const key = mcpActiveRequestKey(environmentPackage, serverId, requestId);
  if (activeRequests.has(key)) throw mcpDeniedError();
  const controller = new AbortController();
  const forwardSdkCancellation = () => controller.abort(sdkSignal.reason);
  if (sdkSignal.aborted) forwardSdkCancellation();
  else sdkSignal.addEventListener('abort', forwardSdkCancellation, { once: true });
  activeRequests.set(key, controller);
  return {
    release: () => {
      sdkSignal.removeEventListener('abort', forwardSdkCancellation);
      if (activeRequests.get(key) === controller) activeRequests.delete(key);
    },
    signal: controller.signal,
  };
}

/** Exact process-local identity for one in-flight MCP protocol request. */
function mcpActiveRequestKey(
  environmentPackage: AgentEnvironmentPackage,
  serverId: string,
  requestId: string | number
): string {
  return JSON.stringify([environmentPackage.snapshotId, serverId, requestId]);
}

/** Serializes same-Turn approval effects so the one-shot winner crosses upstream first. */
async function serializeMcpToolCall<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  call: () => Promise<T>
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(key, current);
  await previous;
  try {
    return await call();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}

/**
 * Returns whether one stored MCP Item matches the ledger-owned decided publication.
 *
 * @param existing Stored Item.
 * @param candidate Ledger reconstruction.
 * @param parentComparable Whether the AEP snapshot supplied the decided `parentItemId`.
 * @returns True when identity, lineage, timestamps, status, tool, server, arguments, result, and error match.
 */
function mcpBootDecidedPublicationEqual(
  existing: ReturnType<FsStore['listAllItems']>[number],
  candidate: ReturnType<FsStore['listAllItems']>[number],
  parentComparable: boolean
): boolean {
  const recorded = existing as unknown as Record<string, unknown>;
  const reconstructed = candidate as unknown as Record<string, unknown>;
  return (
    existing.id === candidate.id &&
    workspaceIdForOwner(existing.owner) === workspaceIdForOwner(candidate.owner) &&
    existing.threadId === candidate.threadId &&
    existing.turnId === candidate.turnId &&
    existing.type === candidate.type &&
    existing.status === candidate.status &&
    existing.causationId === candidate.causationId &&
    (!parentComparable ||
      (recorded.parentItemId ?? null) === (reconstructed.parentItemId ?? null)) &&
    existing.createdAt === candidate.createdAt &&
    existing.completedAt === candidate.completedAt &&
    recorded.durationMs === reconstructed.durationMs &&
    recorded.tool === reconstructed.tool &&
    recorded.server === reconstructed.server &&
    isDeepStrictEqual(recorded.arguments, reconstructed.arguments) &&
    recorded.result === reconstructed.result &&
    recorded.error === reconstructed.error
  );
}

/**
 * Recreates missing product-safe MCP Items from terminal durable CapabilityCalls at boot.
 * Each Workspace is validated in full before its first publication; a conflict holds only that Workspace.
 */
export async function reconcileWorkerMcpItems(dataRoot: string, store: FsStore): Promise<number> {
  let recovered = 0;
  // The census stays outside every Workspace boundary: an untrustworthy list stops Boot.
  for (const { workspaceId } of listExistingWorkspaceDatabaseScopes(dataRoot)) {
    await withinBootWorkspaceBoundary(
      { dataRoot, workspaceId, stage: 'mcp-item-backfill' },
      async () => {
        recovered += await reconcileWorkspaceMcpItems(dataRoot, store, workspaceId);
      }
    );
  }
  return recovered;
}

/** Validates one Workspace's decided MCP rows against its own Items, then fills only the missing ones. */
async function reconcileWorkspaceMcpItems(
  dataRoot: string,
  store: FsStore,
  workspaceId: string
): Promise<number> {
  store.getWorkspace(workspaceId);
  const decided = new Map<string, ReturnType<FsStore['listAllItems']>[number]>();
  const workspaceDb = openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
  try {
    const rows = workspaceDb.sqlite
      .prepare(
        `SELECT
           schema_version,
           agent_id,
           launch_id,
           call_id,
           completed_at,
           error_code,
           item_id,
           package_snapshot_id,
           provider_ref,
           service_ref,
           started_at,
           status,
           thread_id,
           turn_id,
           workspace_id
         FROM capability_calls
         WHERE family = 'mcp'
           AND capability_id = 'mcp.call-tool'
           AND operation = 'mcp.call-tool'
           AND status NOT IN ('queued', 'running')
           AND item_id IS NOT NULL
           AND provider_ref IS NOT NULL
           AND service_ref LIKE 'mcp-tool:%'
           AND thread_id IS NOT NULL
           AND turn_id IS NOT NULL
           AND completed_at IS NOT NULL
         ORDER BY completed_at, call_id`
      )
      .all() as DecidedMcpPublicationRow[];
    for (const row of rows) {
      readRetainedV1({ schemaVersion: row.schema_version }, () => undefined);
      // The physical Workspace owns its ledger; a contradicting owner column decides nothing here.
      if (row.workspace_id !== workspaceId)
        throw new BootWorkspaceConflict(
          'records',
          `MCP boot backfill ledger names another Workspace: ${row.call_id}`
        );
      const decidedParent = decidedMcpParentItemId(workspaceDb, workspaceId, row);
      const parentItemId = decidedParent.kind === 'decided' ? decidedParent.parentItemId : null;
      // Compare inside the original Workspace only; a sibling's records never decide this row.
      const existing =
        decided.get(row.item_id) ?? storedWorkspaceItem(store, workspaceId, row.item_id);
      // The canonical Item owns its body; the ledger can reconstruct only missing metadata.
      const parsed = decidedMcpPublicationItem(
        workspaceId,
        row,
        parentItemId,
        existing?.type === 'tool-call' ? existing : undefined
      );
      if (existing) {
        if (!mcpBootDecidedPublicationEqual(existing, parsed, decidedParent.kind === 'decided')) {
          throw new BootWorkspaceConflict(
            'records',
            `MCP boot backfill conflicts with already-decided Item: ${row.item_id}`
          );
        }
        continue;
      }
      if (decidedParent.kind === 'snapshot-unreadable') {
        // This row names a snapshot that cannot be opened, so the decided publication cannot be
        // rebuilt. Publishing an Item without its parent would substitute a different record for
        // the one the grid admits filling. Leave the row for a later boot instead.
        continue;
      }
      // The writer's exact Turn and Thread check, before any publication into this Workspace.
      try {
        store.getTurn(workspaceId, parsed.threadId, parsed.turnId);
      } catch (error) {
        if (!(error instanceof StoreRecordNotFoundError)) throw error;
        throw new BootWorkspaceConflict(
          'records',
          `MCP boot backfill names a Turn outside its Thread: ${row.call_id}`,
          { cause: error }
        );
      }
      decided.set(parsed.id, parsed);
    }
  } finally {
    workspaceDb.sqlite.close();
  }
  // Every missing Item is proved on its writer's own append rule before the first publication,
  // so a later refusal cannot follow an earlier committed Item.
  for (const item of decided.values())
    store.proveWorkspaceItemAppend(item, 'already-decided-publication');
  for (const item of decided.values())
    await bootWorkspaceWrite(() => store.publishSettledTurnItem(item));
  return decided.size;
}

/** Reads one Item by ID inside its Workspace without listing sibling Workspaces. */
function storedWorkspaceItem(
  store: FsStore,
  workspaceId: string,
  itemId: string
): ReturnType<FsStore['listAllItems']>[number] | undefined {
  const lineage = store.getItemLineage(workspaceId, itemId);
  return lineage ? store.getThreadItem(workspaceId, lineage.threadId, itemId) : undefined;
}

/** Executes one governed tool call and writes its existing durable projections. */
async function callWorkerMcpTool(input: WorkerMcpToolCallInput) {
  const parsedToolName = WorkspaceMcpToolNameSchema.safeParse(input.toolName);
  if (!parsedToolName.success || parsedToolName.data !== input.toolName) {
    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'MCP tool is unavailable.', {
      code: 'mcp-tool-not-found',
    });
  }
  const available = input.selected.allowedTools.includes(input.toolName);
  const toolConditions = available
    ? currentWorkerMcpPermissions(
        input.input,
        input.environmentPackage,
        input.serverId,
        input.toolName,
        input.workspaceDb
      )
    : [];
  // A prohibition must reach the final Kernel, including when an older Pending duplicate exists.
  const approvalRequired =
    toolConditions.some((rule) => rule.effect === 'require_approval') &&
    !toolConditions.some((rule) => rule.effect === 'prohibit');
  const currentSnapshot = approvalRequired
    ? (readTurnMcpToolSchemaSnapshot(input) ??
      readCurrentMcpToolSchemaSnapshot({
        catalogEntryId: input.serverId,
        pinnedSchemaSnapshotId: input.selected.pinnedSchemaSnapshotId,
        workspaceDb: input.workspaceDb,
        workspaceId: input.environmentPackage.scope.workspaceId,
      }))
    : null;
  const itemId = workerMcpItemId(
    input.environmentPackage,
    input.serverId,
    input.toolName,
    input.protocolRequestId
  );
  const requestCallId = deriveEntityId(
    'cap',
    mcpRequestName(
      input.environmentPackage,
      input.serverId,
      'mcp.call-tool',
      input.protocolRequestId
    )
  );
  return runMcpOperation(input.workspaceDb, requestCallId, async () => {
    const now = new Date().toISOString();
    const identity = createHash('sha256').update(requestCallId).digest('hex').slice(0, 24);
    const { title, description } = approvalCardCopy(
      `Approve MCP tool ${input.serverId}/${input.toolName}`,
      `Allow one ${input.serverId}/${input.toolName} MCP tool call.`
    );
    const canonicalArgumentsJson = canonicalJsonText(input.arguments);
    const capturedInput = (
      snapshot: NonNullable<ReturnType<typeof readCurrentMcpToolSchemaSnapshot>>,
      policyDecisionId: string | null
    ): RaisePendingRequestInput => {
      const effect = mcpApprovalEffect(input, snapshot.schemaSnapshotId);
      return {
        requestId: `ap_mcp_${identity}`,
        workspaceId: effect.workspaceId,
        threadId: effect.threadId,
        raisingTurnId: input.environmentPackage.scope.turnId,
        requestItemId: deriveEntityId('it', [`ap_mcp_${identity}`, 'request']),
        kind: 'approval',
        requesterKind: 'worker',
        agentId: effect.agentId,
        launchId: input.environmentPackage.scope.launchId,
        responsibleUserId: effect.responsibleUserId,
        call: {
          serverId: input.serverId,
          catalogRevision: effect.catalogEntryRevision,
          schemaSnapshotId: snapshot.schemaSnapshotId,
          toolName: input.toolName,
          canonicalArgumentsJson,
          argumentsDigest: effect.argumentsDigest,
          packageDigest: input.environmentPackage.snapshotId,
          policyDecisionId,
          authorizationContext: {
            threadId: effect.threadId,
            turnId: input.environmentPackage.scope.turnId,
            launchId: input.environmentPackage.scope.launchId,
            agentId: effect.agentId,
            responsibleUserId: effect.responsibleUserId,
            packageDigest: input.environmentPackage.snapshotId,
            policyDecisionId,
          },
        },
        approval: { kind: 'permission', title, description },
        now,
      };
    };
    const pendingInput =
      approvalRequired && currentSnapshot ? capturedInput(currentSnapshot, null) : null;
    let pendingDuplicate: ReturnType<typeof preflightPendingToolRequest> | undefined;
    let pendingPreflightFailure: { error: unknown } | undefined;
    if (
      pendingInput &&
      hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage) &&
      hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
    ) {
      try {
        assertValidMcpToolArguments(currentSnapshot!.tools, input.toolName, input.arguments);
        pendingDuplicate = preflightPendingToolRequest(input.workspaceDb.sqlite, pendingInput);
      } catch (error) {
        // Recheck a new request's refusal after admission so its no-contact Call is retained.
        pendingPreflightFailure = {
          error:
            error instanceof OperationError
              ? new ProtocolError(ProtocolErrorCode.InvalidRequest, error.message, {
                  code: error.code,
                })
              : error,
        };
      }
    }
    const startedAt = Date.now();
    let policyInput: ReturnType<typeof mcpInterceptionInput> | undefined;
    let synchronousDecision: InterceptionDecision | undefined;
    let admissionFailure: { error: unknown } | undefined;
    const startCall = async (callId: string) => {
      let prepared: ReturnType<PolicyInterception['prepareSynchronousDecision']>;
      let preparedDecision: ReturnType<typeof prepareControlPermissionDecision> | undefined;
      try {
        if (
          available &&
          !approvalRequired &&
          hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) &&
          hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
        ) {
          policyInput = mcpInterceptionInput(input, { id: callId });
          prepared = input.interception.prepareSynchronousDecision(policyInput);
          preparedDecision = prepared && prepareControlPermissionDecision(prepared.record);
          synchronousDecision = prepared?.decision;
        }
      } catch (error) {
        // Preparation failure still admits the Call for its original no-contact failure owner.
        admissionFailure = { error };
      }
      const started = await startMcpCapabilityCall({
        retainMcpAdmissionFailure: true,
        callId,
        capabilityId: 'mcp.call-tool',
        environmentPackage: input.environmentPackage,
        itemId,
        operation: 'mcp.call-tool',
        protocolRequestId: input.protocolRequestId,
        serverId: input.serverId,
        summary: `MCP tool call ${input.serverId}/${input.toolName}.`,
        toolName: input.toolName,
        workspaceDb: input.workspaceDb,
        ...(preparedDecision ? { decision: preparedDecision } : {}),
        ...(synchronousDecision?.result === 'allow'
          ? { warmMcpSchema: mcpCapabilityFrame(input) }
          : {}),
      });
      if (started.admissionFailure) {
        const failed = started.admissionFailure;
        admissionFailure = {
          error:
            failed.kind === 'unknown'
              ? new Error('MCP admission failed.')
              : restoreControlCapabilityFailure(failed),
        };
      }
      return started;
    };
    let call: StartedCapabilityCall | null = null;
    if (!call) {
      const reader = borrowWorkspaceReadDb(
        input.workspaceDb.dataRoot,
        input.workspaceDb.workspaceId
      );
      const replay = reader.sqlite
        .prepare(
          `SELECT
           schema_version, workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
           package_snapshot_id, capability_id, family, operation, provider_ref, service_ref, status
         FROM capability_calls
         WHERE call_id = ?`
        )
        .get(requestCallId) as
        | {
            schema_version: number;
            agent_id: string;
            launch_id: string;
            capability_id: string;
            family: string;
            item_id: string | null;
            operation: string;
            package_snapshot_id: string;
            provider_ref: string | null;
            service_ref: string | null;
            status: string;
            thread_id: string | null;
            turn_id: string | null;
            workspace_id: string;
          }
        | undefined;
      if (replay) {
        readRetainedV1({ schemaVersion: replay.schema_version }, () => undefined);
        if (
          (replay.item_id !== itemId && !(replay.item_id === null && replay.status === 'denied')) ||
          !isDeepStrictEqual(replay, {
            schema_version: 1,
            agent_id: input.environmentPackage.agent.agentId,
            launch_id: input.environmentPackage.scope.launchId,
            capability_id: 'mcp.call-tool',
            family: 'mcp',
            item_id: replay.item_id,
            operation: 'mcp.call-tool',
            package_snapshot_id: input.environmentPackage.snapshotId,
            provider_ref: input.serverId,
            service_ref: `mcp-tool:${input.toolName}`,
            status: replay.status,
            thread_id: input.environmentPackage.scope.threadId,
            turn_id: input.environmentPackage.scope.turnId,
            workspace_id: input.environmentPackage.scope.workspaceId,
          })
        ) {
          throw new WorkerControlGatewayError(
            'recovery_required',
            'MCP capability recovery is required.',
            409
          );
        }
        if (pendingPreflightFailure) throw pendingPreflightFailure.error;
        if (pendingDuplicate && replay.status === 'denied')
          return pendingToolResult('pending-approval', pendingDuplicate.requestId);
        throw mcpDeniedError();
      }
      call = await startCall(requestCallId);
    }
    if (!call.inserted) throw mcpDeniedError();
    let status: 'completed' | 'declined' | 'failed' = 'failed';
    let errorCode: string | null = null;
    let terminalCommitted = false;
    let upstreamEffect: 'not-contacted' | 'contacted' | 'unknown' = 'not-contacted';
    let usageAttempted = false;
    let usageRecoveryRequired = false;
    let cancelled = false;
    let publishTerminalItem = true;
    let publicationFailure: { error: unknown } | undefined;
    let observedCredentials: WorkerMcpGatewayCredentials | undefined;
    let pendingInjections: readonly PendingMcpVaultInjection[] | null = null;
    // A catalog hit proves no new delivery. Complete the original receipt only after a real exchange.
    const completePendingInjections = async () => {
      const injections = pendingInjections;
      pendingInjections = null;
      if (!injections?.length) return;
      try {
        await completeMcpVaultInjections(input.input.coreDb!, call, injections);
      } catch (cause) {
        await input.input.workerMcpGateway
          .closeServer({
            server: input.resolved,
            workspaceId: input.environmentPackage.scope.workspaceId,
          })
          .catch(() => undefined);
        throw new WorkerControlGatewayError(
          'recovery_required',
          'MCP credential receipt recovery is required.',
          409,
          { cause }
        );
      }
    };

    const writeTerminal = (
      publishedCall: StartedCapabilityCall,
      completion?: {
        result: Awaited<ReturnType<WorkerMcpGateway['callTool']>>;
        completedAt: string;
      }
    ) =>
      publishWorkerMcpItem({
        arguments: input.arguments,
        result: completion?.result ?? null,
        call: publishedCall,
        durationMs: Date.now() - startedAt,
        environmentPackage: input.environmentPackage,
        errorCode,
        itemId,
        serverId: input.serverId,
        status: completion ? 'completed' : status,
        store: input.input.store,
        toolName: input.toolName,
        workspaceDb: input.workspaceDb,
        ...(completion && { completedAt: completion.completedAt, mcpCall: publishedCall }),
      });

    const terminalPublicationError = (error: unknown, publishedCall: StartedCapabilityCall) => {
      try {
        const cause = isSqliteError(error)
          ? { errorClass: 'SqliteError', code: error.code }
          : error instanceof ControlStoreWorkerError
            ? { errorClass: 'ControlStoreWorkerError', code: error.code, commit: error.commit }
            : { errorClass: 'other' };
        console.error(
          JSON.stringify({
            event: 'worker.mcp.item-publication-failure',
            callId: publishedCall.id,
            ...cause,
          })
        );
      } catch {
        // A diagnostic sink failure cannot turn missing publication into successful disclosure.
      }
      return new ProtocolError(
        ProtocolErrorCode.InternalError,
        status === 'completed'
          ? 'MCP call completed; terminal Item publication is unavailable.'
          : 'MCP terminal Item publication is unavailable.',
        { code: 'recovery_required' }
      );
    };

    /** Publishes the remaining failure Item during its original closeout. */
    const publishTerminal = async (publishedCall: StartedCapabilityCall) => {
      publishTerminalItem = false;
      try {
        await writeTerminal(publishedCall);
      } catch (error) {
        throw terminalPublicationError(error, publishedCall);
      }
    };

    try {
      if (admissionFailure) throw admissionFailure.error;
      if (
        !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) ||
        !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
      ) {
        await recordMcpToolUseDecision(input, call, 'deny', null);
        publishTerminalItem = false;
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
      }
      if (!available) {
        throw new WorkerControlGatewayError('mcp-tool-not-found', 'MCP tool is unavailable.', 404);
      }
      if (approvalRequired) {
        if (!currentSnapshot)
          throw new WorkerControlGatewayError(
            'mcp-schema-drift',
            'MCP tool schema is unavailable.',
            409
          );
        assertValidMcpToolArguments(currentSnapshot.tools, input.toolName, input.arguments);
      }
      if (pendingInput) {
        // Admission may await native storage; use the current Pending state again.
        const duplicate = preflightPendingToolRequest(input.workspaceDb.sqlite, pendingInput);
        if (duplicate) {
          publishTerminalItem = false;
          await stampCapabilityCallSchemaSnapshot({
            callId: call.id,
            schemaSnapshotId: currentSnapshot!.schemaSnapshotId,
            workspaceDb: input.workspaceDb,
          });
          await finishMcpToolCall(
            call,
            input.workspaceDb,
            { status: 'denied', errorCode: 'policy_requires_approval', clearItem: true },
            false
          );
          terminalCommitted = true;
          status = 'declined';
          requireMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage);
          requireCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage);
          return pendingToolResult('pending-approval', duplicate.requestId);
        }
      }
      policyInput ??= mcpInterceptionInput(input, call);
      const policyDecision = synchronousDecision ?? (await input.interception.decide(policyInput));
      if (policyDecision.result === 'allow') policyInput.useDecision(policyDecision);
      if (policyDecision.result === 'require_escalation' && policyDecision.escalation) {
        if (!policyInput.stillCurrent())
          throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
        const escalation = policyDecision.escalation;
        const escalationError = 'policy_requires_escalation';
        // Commit the Goal-scoped gap and its wake marker together before notifying the owner.
        await finishMcpToolCall(
          call,
          input.workspaceDb,
          {
            status: 'denied',
            errorCode: escalationError,
            goalEscalationId: escalation.goalId,
          },
          false
        );
        terminalCommitted = true;
        status = 'declined';
        errorCode = escalationError;
        input.input.goalWake?.(
          policyDecision.escalation.workspaceId,
          policyDecision.escalation.goalId
        );
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'The Goal Coordinator must authorize this Task capability within its approved domain. No upstream effect occurred. A later request requires full current evaluation.',
            },
          ],
        };
      }
      if (
        policyDecision.result === 'require_escalation' ||
        policyDecision.result === 'require_approval'
      ) {
        const assertReviewCurrent = () => {
          if (
            !policyInput!.stillCurrent() ||
            !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage) ||
            !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
          )
            throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
        };
        const snapshot = await currentMcpEscalationSnapshot(input);
        assertReviewCurrent();
        assertValidMcpToolArguments(snapshot.tools, input.toolName, input.arguments);
        await stampCapabilityCallSchemaSnapshot({
          callId: call.id,
          schemaSnapshotId: snapshot.schemaSnapshotId,
          workspaceDb: input.workspaceDb,
        });
        assertReviewCurrent();
        const capture = capturedInput(snapshot, policyDecision.decisionId);
        const duplicate = preflightPendingToolRequest(input.workspaceDb.sqlite, capture);
        if (duplicate?.policyDecisionId) {
          const reader = borrowWorkspaceReadDb(
            input.workspaceDb.dataRoot,
            input.workspaceDb.workspaceId
          );
          const oldRow = reader.sqlite.transaction(() => {
            return reader.sqlite
              .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
              .get(duplicate.policyDecisionId);
          })();
          const previousRecord = oldRow ? readPermissionDecisionRowV1(oldRow) : undefined;
          const previous = previousRecord?.mediation;
          if (
            !previous ||
            previous.proposalDigest !== policyDecision.proposalDigest ||
            previousRecord?.policySnapshotId !== policyDecision.policyRevision ||
            previous.authorizationRevision !== policyDecision.authorizationRevision
          )
            throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
        }
        const raised =
          duplicate ??
          (await raiseRecordedPendingRequest(input.input.store, input.workspaceDb.sqlite, capture));
        assertReviewCurrent();
        if (!storedWorkspaceItem(input.input.store, raised.workspaceId, raised.requestItemId))
          await input.input.store.createItem({
            id: raised.requestItemId,
            owner: { kind: 'workspace', workspaceId: raised.workspaceId },
            threadId: raised.threadId,
            turnId: raised.raisingTurnId,
            status: 'completed',
            createdAt: now,
            completedAt: now,
            type: 'approval-request',
            approvalRequestId: raised.requestId,
            title,
            description,
            kind: 'permission',
          });
        publishTerminalItem = false;
        await finishCapabilityCall({
          callId: call.id,
          errorCode:
            policyDecision.result === 'require_approval'
              ? 'policy_requires_approval'
              : 'policy_requires_escalation',
          status: 'denied',
          workspaceDb: input.workspaceDb,
        });
        terminalCommitted = true;
        status = 'declined';
        assertReviewCurrent();
        return pendingToolResult('pending-approval', raised.requestId);
      }
      if (policyDecision.result !== 'allow') {
        publishTerminalItem = false;
        throw new WorkerControlGatewayError(
          policyDecision.result === 'deny' ? 'mcp-denied' : 'mcp-call-failed',
          policyDecision.result === 'deny' ? 'MCP tool call was denied.' : 'MCP tool call failed.',
          policyDecision.result === 'deny' ? 403 : 503
        );
      }
      const observed = await observeWorkerMcpTools({
        call,
        current: policyInput.stillCurrent,
        environmentPackage: input.environmentPackage,
        input: input.input,
        operation: 'mcp.call-tool',
        resolved: input.resolved,
        selected: input.selected,
        serverId: input.serverId,
        signal: input.signal,
        workspaceDb: input.workspaceDb,
      });
      observedCredentials = observed.credentials;
      pendingInjections = observed.injectionsCompleted ? null : observed.injections;
      assertValidMcpToolArguments(observed.snapshotTools, input.toolName, input.arguments);
      if (!hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true)) {
        await recordMcpToolUseDecision(input, call, 'deny', null);
        publishTerminalItem = false;
        if (observed.credentials) {
          try {
            await input.input.workerMcpGateway.closeServer({
              server: input.resolved,
              workspaceId: input.environmentPackage.scope.workspaceId,
            });
          } catch (cause) {
            throw new WorkerControlGatewayError(
              'recovery_required',
              'MCP credential cleanup recovery is required.',
              409,
              { cause }
            );
          }
        }
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
      }
      if (!hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)) {
        await recordMcpToolUseDecision(input, call, 'deny', null);
        publishTerminalItem = false;
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
      }
      if (observed.credentials || input.resolved.scope === 'server') {
        try {
          assertCurrentMcpVaultBindings(input, observed.injections);
        } catch (cause) {
          publishTerminalItem = false;
          try {
            await input.input.workerMcpGateway.closeServer({
              server: input.resolved,
              workspaceId: input.environmentPackage.scope.workspaceId,
            });
          } catch (cleanup) {
            throw new WorkerControlGatewayError(
              'recovery_required',
              'MCP credential cleanup recovery is required.',
              409,
              {
                cause: new AggregateError(
                  [cause, cleanup],
                  'MCP credential cleanup recovery is required.',
                  { cause }
                ),
              }
            );
          }
          throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403, {
            cause,
          });
        }
      }
      if (!policyInput.stillCurrent())
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
      const dispatchCredentials = observedCredentials;
      // Untyped gateway failures after dispatch cannot prove that the Tool was not contacted.
      upstreamEffect = 'unknown';
      const result = await input.input.workerMcpGateway.callTool({
        recheckAdmission: async () => {
          if (
            input.signal.aborted ||
            policyInput?.stillCurrent() !== true ||
            !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) ||
            !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
          )
            throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
          requireWorkerObservationAdmission(input.workspaceDb, input.environmentPackage);
          if (observed.credentials || input.resolved.scope === 'server')
            assertCurrentMcpVaultBindings(input, observed.injections);
        },
        arguments: input.arguments,
        ...(dispatchCredentials ? { credentials: dispatchCredentials } : {}),
        credentialGrantIds: observed.injections.map((injection) => injection.grant.grantId),
        server: input.resolved,
        signal: input.signal,
        toolName: input.toolName,
        workspaceId: input.environmentPackage.scope.workspaceId,
      });
      observedCredentials = undefined;
      upstreamEffect = 'contacted';
      await completePendingInjections();
      usageAttempted = true;
      try {
        try {
          await writeTerminal(call, { result, completedAt: new Date().toISOString() });
        } catch (error) {
          if (error instanceof ControlStoreWorkerError && error.commit !== 'not-committed')
            throw error;
          // The Item request did not commit. Preserve the known external outcome even
          // if the Item cannot be published; never repeat contact or a possibly committed write.
          await finishMcpToolCall(call, input.workspaceDb, { status: 'succeeded' });
          publicationFailure = { error };
        }
        publishTerminalItem = false;
      } catch (error) {
        if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
          usageRecoveryRequired = true;
          throw error;
        }
        usageRecoveryRequired =
          (error instanceof OperationError && error.code === 'usage_record_failed') ||
          (error instanceof TypeError && error.message === 'Unsupported retained record format.');
        if (usageRecoveryRequired) throw error;
        // Existing failure accounting must inspect/reuse usage, not trust a rolled-back INSERT.
        usageAttempted = false;
        upstreamEffect = 'unknown';
        throw new WorkerControlGatewayError('mcp-call-failed', 'MCP tool call failed.', 503, {
          cause: error,
        });
      }
      terminalCommitted = true;
      status = 'completed';
      const assertResultCurrent = () => {
        let current = false;
        try {
          current =
            policyInput!.stillCurrent() &&
            hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) &&
            hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage);
          if (observed.credentials || input.resolved.scope === 'server')
            assertCurrentMcpVaultBindings(input, observed.injections);
        } catch {
          // Unavailable current authority withholds content without rewriting a settled effect.
          current = false;
        }
        if (!current)
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            'MCP call completed; current authority does not permit result delivery.',
            { code: 'mcp-denied' }
          );
      };
      input.signal.throwIfAborted();
      assertResultCurrent();
      if (policyInput) {
        // A failed completed observation must not rewrite the settled upstream call.
        try {
          await input.interception.observe(policyInput);
        } catch (cause) {
          throw Object.defineProperty(
            new ProtocolError(
              ProtocolErrorCode.InternalError,
              'MCP call completed; observation evidence is unavailable.',
              { code: 'recovery_required' }
            ),
            'cause',
            { configurable: true, enumerable: false, value: cause, writable: true }
          );
        }
      }
      if (publicationFailure) throw publicationFailure.error;
      input.signal.throwIfAborted();
      assertResultCurrent();
      return result;
    } catch (error) {
      // Acknowledged terminal outcomes stay decided when later observation or reply checks fail.
      if (terminalCommitted) {
        if (publicationFailure) throw terminalPublicationError(publicationFailure.error, call);
        if (error instanceof ProtocolError) throw error;
        const normalized = normalizeWorkerMcpRouteError(error);
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          normalized.message,
          workerMcpFailureData(normalized)
        );
      }
      if (error instanceof WorkerMcpGatewayCallError) {
        upstreamEffect = error.upstreamEffect;
        cancelled = error.cancelled;
      }
      let failure = error;
      let cleanupRecovery: WorkerControlGatewayError | undefined;
      if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized) {
        try {
          await completePendingInjections();
        } catch (receiptError) {
          failure = receiptError;
        }
      }
      if (observedCredentials) {
        try {
          await input.input.workerMcpGateway.closeServerIfIdle({
            server: input.resolved,
            workspaceId: input.environmentPackage.scope.workspaceId,
          });
        } catch (cleanup) {
          cleanupRecovery = new WorkerControlGatewayError(
            'recovery_required',
            'MCP credential cleanup recovery is required.',
            409,
            {
              cause: new AggregateError(
                [error, cleanup],
                'MCP credential cleanup recovery is required.',
                { cause: error }
              ),
            }
          );
          failure = cleanupRecovery;
        }
      }
      if (usageRecoveryRequired) {
        throw Object.defineProperty(
          new ProtocolError(
            ProtocolErrorCode.InternalError,
            'MCP tool call recovery is required.',
            {
              code: 'recovery_required',
            }
          ),
          'cause',
          { configurable: true, enumerable: false, value: error, writable: true }
        );
      }
      if (failure instanceof WorkerMcpGatewayCallError) {
        upstreamEffect = failure.upstreamEffect;
        cancelled = failure.cancelled;
      }
      const normalized = normalizeWorkerMcpRouteError(failure);
      errorCode = normalized.code;
      const terminalStatus = cancelled
        ? 'aborted'
        : normalized.code === 'mcp-timeout'
          ? 'timed-out'
          : upstreamEffect === 'unknown'
            ? 'unknown'
            : normalized.code === 'mcp-denied'
              ? 'denied'
              : 'failed';
      try {
        const contacted = upstreamEffect !== 'not-contacted' && !usageAttempted;
        usageAttempted ||= contacted;
        await finishMcpToolCall(
          call,
          input.workspaceDb,
          {
            status: terminalStatus,
            errorCode: normalized.code,
            ...mcpFailureAuditFacts(error),
            ...(!publishTerminalItem ? { clearItem: true } : {}),
          },
          contacted
        );
      } catch (finishError) {
        throw Object.defineProperty(
          new ProtocolError(
            ProtocolErrorCode.InternalError,
            'MCP tool call recovery is required.',
            {
              code: 'recovery_required',
            }
          ),
          'cause',
          { configurable: true, enumerable: false, value: finishError, writable: true }
        );
      }
      terminalCommitted = true;
      status = terminalStatus === 'denied' ? 'declined' : 'failed';
      const projection = projectOperationError(normalized) ?? {
        code: normalized.code,
        status: normalized.status,
      };
      let certain = false;
      if (upstreamEffect === 'not-contacted' && terminalStatus === 'failed') {
        try {
          const reader = borrowWorkspaceReadDb(
            input.workspaceDb.dataRoot,
            input.workspaceDb.workspaceId
          );
          const terminal = reader.sqlite
            .prepare(
              'SELECT schema_version AS schemaVersion, status, completed_at FROM capability_calls WHERE call_id = ?'
            )
            .get(call.id) as
            | { schemaVersion: unknown; status: string; completed_at: string | null }
            | undefined;
          if (terminal) readRetainedV1(terminal, () => undefined);
          certain = terminal?.status === 'failed' && terminal.completed_at !== null;
        } catch (verificationError) {
          const normalized = normalizeWorkerMcpRouteError(verificationError);
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            normalized.message,
            workerMcpFailureData(normalized)
          );
        }
      }
      const message = certain
        ? 'MCP call ended failed. The requested Tool was not contacted.'
        : normalized.message;
      const refused = new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        message,
        certain
          ? {
              ...projection,
              message,
              details: {
                ...('details' in projection &&
                projection.details &&
                typeof projection.details === 'object'
                  ? projection.details
                  : {}),
                outcome: 'failed',
                upstreamEffect: 'not-contacted',
              },
            }
          : projection
      );
      throw Object.defineProperty(refused, 'cause', {
        configurable: true,
        enumerable: false,
        value: failure,
        writable: true,
      });
    } finally {
      if (terminalCommitted && publishTerminalItem) await publishTerminal(call);
    }
  });
}

const governedGateway: GatewayPort<
  WorkerMcpToolCallInput,
  Awaited<ReturnType<typeof callWorkerMcpTool>>
> = { callTool: callWorkerMcpTool };

/** Separately admits discovery only when first-use human review has no exact Turn schema. */
async function currentMcpEscalationSnapshot(input: WorkerMcpToolCallInput) {
  const current = readTurnMcpToolSchemaSnapshot(input);
  if (current) return current;
  if (
    !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) ||
    !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
  )
    throw mcpDeniedError();
  const callId = deriveEntityId(
    'cap',
    mcpRequestName(
      input.environmentPackage,
      input.serverId,
      'mcp.list-tools',
      input.protocolRequestId
    )
  );
  return runMcpOperation(input.workspaceDb, callId, async () => {
    const discovery = await startMcpCapabilityCall({
      callId,
      capabilityId: 'mcp.list-tools',
      environmentPackage: input.environmentPackage,
      itemId: null,
      operation: 'mcp.list-tools',
      protocolRequestId: input.protocolRequestId,
      serverId: input.serverId,
      workspaceDb: input.workspaceDb,
    });
    if (!discovery.inserted)
      throw new WorkerControlGatewayError(
        'recovery_required',
        'MCP discovery has an existing result; inspect it.',
        409
      );
    try {
      const observed = await observeWorkerMcpTools({
        ...input,
        call: discovery,
        input: input.input,
        operation: 'mcp.list-tools',
      });
      if (!hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true))
        throw mcpDeniedError();
      await finishCapabilityCall({
        callId: discovery.id,
        status: 'succeeded',
        workspaceDb: input.workspaceDb,
      });
      return { schemaSnapshotId: observed.snapshotId, tools: observed.snapshotTools };
    } catch (error) {
      throw await finishMcpHandlerFailure(error, discovery, input.workspaceDb);
    }
  });
}

/** Re-evaluates one exact human response through the pilot before credential preparation. */
export async function reviewCapturedMcpPolicy(input: {
  readonly record: PendingRequestRecord;
  readonly actor: Actor;
  readonly workspaceDb: WorkspaceDb;
  readonly routes: RegisterWorkerMcpRoutesInput;
  readonly catalog: WorkspaceMcpServerCatalog | null;
  readonly interception: PolicyInterception;
}): Promise<NonNullable<PreparedCapturedPendingCall['mediation']> | null> {
  const { record, workspaceDb } = input;
  if (record.governedIntent?.operation === 'mcp.definition.approve') {
    const coreDb = input.routes.coreDb;
    if (!coreDb)
      throw new PendingRequestCommandError(
        'approval_preview_unavailable',
        'Security Review authority is unavailable.',
        409
      );
    const subject: InterceptionInput['proposal']['subject'] = {
      principal: { kind: 'human', id: input.actor.userId },
      actor: { kind: 'user', id: input.actor.userId },
      credentialKind: input.actor.kind,
      responsibleHumanId: input.actor.userId,
      onBehalfOf: null,
      process: null,
    };
    const authorCurrent: InterceptionInput['authorCurrent'] = (userId) =>
      isCurrentServerPolicyAuthor(coreDb, userId);
    const anchorCurrent: InterceptionInput['anchorCurrent'] = (anchor) =>
      (anchor.owner.kind === 'server' && anchor.kind === 'server' && anchor.id === 'server') ||
      (anchor.owner.kind === 'workspace' &&
        anchor.owner.workspaceId === record.workspaceId &&
        anchor.kind === 'workspace' &&
        anchor.id === record.workspaceId);
    const current = () => {
      const local = input.routes
        .runtimeConfig()
        .workspaceMcpServerCatalogs.find(
          (entry) => entry.workspaceId === record.workspaceId
        )?.catalog;
      const catalog = composeWorkspaceMcpCatalog({
        dataRoot: coreDb.dataRoot,
        workspaceId: record.workspaceId,
        workspaceCatalog: local ?? { schemaVersion: 1, servers: [] },
      });
      const source = checkMcpDefinitionReviewIntent(
        { coreDb, sqlite: workspaceDb.sqlite, catalog },
        record,
        input.actor
      );
      const document = readAdmittedPolicyDocument(
        coreDb,
        input.routes.runtimeConfig().openKitConfig.policy?.mediation
      );
      const capture: { value?: { decision: PolicyDecision; facts: unknown } } = {};
      currentWorkspaceAuthority(
        coreDb,
        record.workspaceId,
        { kind: 'user', id: input.actor.userId },
        OPERATION_REGISTRY['approval.respond'].policyOperation,
        true,
        input.actor,
        {
          dependencyFailure: 'throw',
          policy: { document, subject, now: Date.now(), authorCurrent, anchorCurrent },
          onEvaluation: (event) => {
            capture.value = event;
          },
        }
      );
      if (!capture.value)
        throw new PendingRequestCommandError(
          'approval_preview_unavailable',
          'Current Security Review permission is unavailable.',
          409
        );
      return { ...capture.value, source, document };
    };
    const initial = current();
    const { intent, admission } = initial.source;
    const text = JSON.stringify(admission.tools);
    if (Buffer.byteLength(text, 'utf8') > 8192)
      throw new PendingRequestCommandError(
        'approval_preview_unavailable',
        'Complete definition text exceeds the review bound.',
        409
      );
    const proposal: InterceptionInput['proposal'] = {
      operation: 'mcp.definition.approve',
      workspaceId: record.workspaceId,
      resource: {
        kind: 'container',
        container: {
          kind: 'workspace',
          id: record.workspaceId,
          owner: { kind: 'workspace', workspaceId: record.workspaceId },
        },
      },
      subject,
      capabilityCallId: null,
      inputReferences: {
        approvalRequestId: record.requestId,
        catalogEntryId: intent.catalogEntryId,
        catalogDigest: intent.catalogDigest,
        schemaSnapshotId: admission.schemaSnapshotId,
        oldDigest: admission.approvedSchemaDigest,
        newDigest: admission.contentDigest,
      },
      inputAttributes: {},
    };
    const authorizationRevision = policyDigest(initial.facts);
    const stillCurrent = () => {
      const next = current();
      return (
        policyDigest(next.document) === policyDigest(initial.document) &&
        policyDigest(next.facts) === authorizationRevision &&
        next.source.admission.approvedSchemaDigest === admission.approvedSchemaDigest
      );
    };
    const facts: InterceptionInput = {
      workspaceDb,
      document: initial.document,
      proposal,
      authorizationRevision,
      securityReviewAction: {
        principal: subject.principal,
        onBehalfOf: null,
        operation: proposal.operation,
        target: proposal.resource,
        destinationAudience: null,
        influenceSources: [admission.schemaSnapshotId],
        definitionChange: {
          oldDigest: admission.approvedSchemaDigest,
          newDigest: admission.contentDigest,
          newText: text,
        },
      },
      authorCurrent,
      anchorCurrent,
      stillCurrent,
      participantAuthorized: (binding) => {
        if (binding.participant.kind !== 'agent' || current().decision.effect !== 'allow')
          return false;
        const principal = readPolicyAgentPrincipal({
          document: initial.document,
          proposal: {
            subject: proposal.subject,
            workspaceId: proposal.workspaceId,
            resource: proposal.resource,
          },
          participant: binding.participant,
          operation: OPERATION_REGISTRY['approval.respond'].policyOperation,
          authorCurrent,
          anchorCurrent,
          now: Date.now(),
        });
        return authorCurrent(principal.responsibleHumanId);
      },
      finalKernel: () => current().decision,
    };
    const decision = await input.interception.decide(facts);
    if (decision.result !== 'allow' || !stillCurrent())
      throw new PendingRequestCommandError(
        'approval_preview_unavailable',
        'Security Review is unavailable or requires a human decision.',
        409
      );
    return {
      decisionId: decision.decisionId,
      current: stillCurrent,
      observe: () => input.interception.observe(facts),
    };
  }
  if (!workerMcpExposureAvailable(input.routes)) return null;
  if (
    !record.policyDecisionId ||
    !record.serverId ||
    !record.toolName ||
    !record.packageDigest ||
    !record.launchId ||
    !record.canonicalArgumentsJson ||
    !input.catalog
  )
    return null;
  const reader = borrowWorkspaceReadDb(workspaceDb.dataRoot, workspaceDb.workspaceId);
  const row = reader.sqlite.transaction(() => {
    return reader.sqlite
      .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
      .get(record.policyDecisionId);
  })();
  if (!row) return null;
  const source = readPermissionDecisionRowV1(row);
  if (
    !['require_escalation', 'require_approval'].includes(source.result) ||
    source.mediation?.role !== 'final' ||
    source.mediation.operation !== 'mcp.call-tool'
  )
    return null;
  const snapshot = findNamedAgentEnvironmentPackageSnapshot(
    workspaceDb,
    record.workspaceId,
    record.launchId,
    record.packageDigest
  );
  if (!snapshot) return null;
  const environmentPackage = snapshot.snapshot;
  const selected = environmentPackage.supply.mcpServers.find(
    (server) => server.id === record.serverId
  );
  if (!selected) return null;
  const resolved = resolveWorkspaceMcpServer({ catalog: input.catalog, serverId: record.serverId });
  if (resolved.catalogDigest !== record.catalogRevision) return null;
  const argumentsValue = JSON.parse(record.canonicalArgumentsJson) as Record<string, unknown>;
  let proposalInput: ReturnType<typeof mcpInterceptionInput>;
  try {
    proposalInput = mcpInterceptionInput(
      {
        arguments: argumentsValue,
        environmentPackage,
        input: input.routes,
        interception: input.interception,
        protocolRequestId: record.requestId,
        resolved,
        selected,
        serverId: record.serverId,
        signal: new AbortController().signal,
        toolName: record.toolName,
        workspaceDb,
      },
      { id: executionCallIdForRequest(record.requestId) },
      () => input.routes.store.getThread(record.workspaceId, record.threadId).status !== 'archived'
    );
  } catch {
    // Missing current Goal/Task facts cannot claim or execute the captured human response.
    return null;
  }
  if (
    policyProposalDigest(proposalInput.proposal) !== source.mediation.proposalDigest ||
    policyDigest(proposalInput.document) !== source.policySnapshotId ||
    proposalInput.authorizationRevision !== source.mediation.authorizationRevision ||
    policyDigest(proposalInput.proposal.subject) !== policyDigest(source.mediation.subject)
  )
    return null;
  const decision = await input.interception.decide({
    ...proposalInput,
    humanApproval: {
      requestId: record.requestId,
      sourceDecisionId: source.decisionId,
      deciderId: input.actor.userId,
      binding: {
        proposalDigest: source.mediation.proposalDigest,
        policyRevision: source.policySnapshotId,
        authorizationRevision: source.mediation.authorizationRevision,
      },
    },
  });
  if (decision.result !== 'allow') return null;
  proposalInput.useDecision(decision);
  return {
    decisionId: decision.decisionId,
    current: proposalInput.stillCurrent,
    observe: () => input.interception.observe(proposalInput),
  };
}

/** Reads current exact Tool conditions without treating selected supply or accountability as a grant. */
function currentWorkerMcpPermissions(
  input: RegisterWorkerMcpRoutesInput,
  environmentPackage: AgentEnvironmentPackage,
  serverId: string,
  toolName: string,
  workspaceDb?: WorkspaceDb
) {
  const configured = input.runtimeConfig().openKitConfig.policy?.mediation;
  if (
    !configured?.statements.some(
      (statement) =>
        statement.kind === 'permission' &&
        statement.state === 'active' &&
        statement.authority.kind === 'human' &&
        statement.grant.kind === 'ordinary' &&
        statement.scope.resources.some(
          (resource) =>
            resource.kind === 'mcp-tool' &&
            resource.workspaceId === environmentPackage.scope.workspaceId &&
            resource.serverId === serverId &&
            resource.toolName === toolName
        )
    )
  )
    return [];
  const db =
    workspaceDb ??
    borrowWorkspaceReadDb(input.coreDb!.dataRoot, environmentPackage.scope.workspaceId);
  return currentMcpPolicyAuthority({
    input,
    environmentPackage,
    serverId,
    toolName,
    workspaceDb: db,
  }).toolConditions;
}

/** Captures current Kernel facts, preserving strict dependency errors and typing only uncaptured authority refusal. */
function currentMcpPolicyAuthority(
  input: Pick<
    WorkerMcpToolCallInput,
    'input' | 'environmentPackage' | 'workspaceDb' | 'serverId' | 'toolName'
  >,
  decision?: PolicyUseDecision
) {
  let evaluated: { decision: PolicyDecision; facts: unknown } | null = null;
  const initiatingHumanId = responsibleUserIdForActor(input.environmentPackage.scope.triggerActor);
  if (!initiatingHumanId) throw mcpDeniedError();
  const document = readAdmittedPolicyDocument(
    input.input.coreDb!,
    input.input.runtimeConfig().openKitConfig.policy?.mediation
  );
  // The caller's Workspace membership and credential are a mandatory human ceiling.
  // They cannot grant authority to the Task Agent or supply its approval identity.
  const authority = currentWorkerLineageWorkspaceAuthority(
    input.input.coreDb!,
    { ...input.environmentPackage.scope, packageSnapshotId: input.environmentPackage.snapshotId },
    'tool.use',
    true,
    {
      dependencyFailure: 'throw',
      onEvaluation: (event) => {
        evaluated = event;
      },
      policy: {
        document,
        subject: {
          principal: { kind: 'human', id: initiatingHumanId },
          onBehalfOf: null,
          actor: {
            kind: 'agent',
            id: input.environmentPackage.agent.agentId,
            responsibleUserId: initiatingHumanId,
          },
          // The original Workspace authority owner supplies the verified admission process tuple.
          process: null,
          credentialKind: 'worker-package',
          responsibleHumanId: initiatingHumanId,
        },
        now: Date.now(),
        authorCurrent: (userId) => isCurrentServerPolicyAuthor(input.input.coreDb!, userId),
        anchorCurrent: (anchor) =>
          readCurrentWorkerMcpPolicyAnchor(
            anchor,
            input.environmentPackage.scope,
            input.input.store
          ),
      },
    }
  );
  const captured = evaluated as { decision: PolicyDecision; facts: unknown } | null;
  if (!captured) {
    if (authority === null) {
      throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
    }
    throw new Error('Current MCP authority was unavailable before Kernel evaluation.');
  }
  const scope = input.environmentPackage.scope;
  const lineage = { ...scope, packageSnapshotId: input.environmentPackage.snapshotId };
  const context = readGoalTaskPolicyContext({
    coreDb: input.input.coreDb!,
    store: input.input.store,
    db: input.workspaceDb,
    lineage,
  });
  if (context && context.agentId !== input.environmentPackage.agent.agentId) throw mcpDeniedError();
  const admission = findSchedulerAdmissionForTurn(input.input.coreDb!, scope);
  if (!admission) throw mcpDeniedError();
  const scheduled = scheduledWorkerPrincipal(
    input.workspaceDb,
    admission,
    input.environmentPackage.agent.agentId
  );
  if (scheduled && context) throw mcpDeniedError();
  const responsibleHumanId =
    scheduled?.responsibleHumanId ?? context?.responsibleUserId ?? initiatingHumanId;
  const thread = input.input.store.getThread(scope.workspaceId, scope.threadId);
  const ancestorThreadIds = readThreadPolicyAncestors(input.input.store, thread);
  const resourcePolicy = readCurrentWorkspacePolicy({
    coreDb: input.input.coreDb!,
    workspaceId: scope.workspaceId,
    policy: input.input.store.getWorkspaceResourceAccess(scope.workspaceId),
  });
  const subject = {
    principal:
      scheduled?.principal ??
      (context
        ? { kind: 'agent' as const, id: context.agentId }
        : { kind: 'human' as const, id: initiatingHumanId }),
    onBehalfOf:
      scheduled?.onBehalfOf ?? (context?.goalId === null ? context.responsibleUserId : null),
    actor: {
      kind: 'agent' as const,
      id: input.environmentPackage.agent.agentId,
      responsibleUserId: responsibleHumanId,
    },
    process: { workspaceId: scope.workspaceId, threadId: scope.threadId, turnId: scope.turnId },
    credentialKind: 'worker-package' as const,
    responsibleHumanId,
  };
  const token =
    admission.credentialRef?.kind === 'token'
      ? getOpenKitAccessTokenRecord(input.input.coreDb!, admission.credentialRef.id)
      : null;
  const chain = token?.principalRef
    ? readCurrentOpenKitAccessTokenLineage(input.input.coreDb!, token)
    : null;
  if (token?.principalRef && !chain?.terminalUserId) throw mcpDeniedError();
  // The initiating human and credential issuers can still narrow gates and Tool use.
  const restrictingPrincipals = new Set<string>();
  if (subject.onBehalfOf) {
    restrictingPrincipals.add(subject.onBehalfOf);
    restrictingPrincipals.add(initiatingHumanId);
  }
  if (chain) {
    restrictingPrincipals.add(token!.ownerUserId);
    for (const issuer of chain.issuers) restrictingPrincipals.add(issuer.ownerUserId);
    restrictingPrincipals.add(chain.terminalUserId!);
  }
  const restrictions = [...restrictingPrincipals].map((id) => ({ kind: 'human' as const, id }));
  const toolConditions = selectHumanToolConditions({
    document,
    proposal: {
      workspaceId: scope.workspaceId,
      serverId: input.serverId,
      toolName: input.toolName,
      subject,
      restrictingPrincipals: restrictions,
    },
    authorCurrent: (userId) => isCurrentServerPolicyAuthor(input.input.coreDb!, userId),
  });
  const toolProhibitions = toolConditions
    .filter((statement) => statement.effect === 'prohibit')
    .map((statement) => statement.id);
  const resourceKernel = evaluatePolicyKernel(
    readThreadPolicyFacts({
      workspaceId: scope.workspaceId,
      thread,
      ancestorThreadIds,
      userId: responsibleHumanId,
      administrator: false,
      policy: resourcePolicy,
      operation: 'tool.use',
      toolProhibitions,
      actor: {
        kind: 'agent',
        userId: responsibleHumanId,
        agentId: input.environmentPackage.agent.agentId,
        processId: scope.launchId,
      },
    })
  );
  const kernel = captured.decision.effect === 'deny' ? captured.decision : resourceKernel;

  const taskPolicy = context
    ? input.input.goalTaskPolicy?.(input.workspaceDb, responsibleHumanId)
    : null;
  if (context && !taskPolicy) throw mcpDeniedError();
  const taskInput = {
    workspaceDb: input.workspaceDb,
    lineage,
    subject,
    operation: 'tool.use',
    resource: {
      kind: 'mcp-tool' as const,
      workspaceId: scope.workspaceId,
      serverId: input.serverId,
      toolName: input.toolName,
    },
    humanKernel: kernel,
    context,
  };
  let task: ReturnType<GoalTaskPolicyService['readTaskDecision']> = null;
  let authorizationUses: InterceptionInput['authorizationUses'] = [];
  if (taskPolicy) {
    if (decision) task = taskPolicy.readTaskDecision({ ...taskInput, decision });
    else {
      const evaluatedTask = taskPolicy.evaluateTask(taskInput);
      task = evaluatedTask;
      authorizationUses = evaluatedTask?.authorizationUses ?? [];
    }
  }
  if (context && !task) throw mcpDeniedError();
  return {
    document,
    subject,
    restrictingPrincipals: restrictions,
    toolConditions,
    kernel: task?.kernel ?? kernel,
    goalTask: task,
    revision: policyDigest({
      caller: captured,
      goalTask: task?.authorizationRevision ?? null,
      resourcePolicy,
      ancestorThreadIds,
    }),
    authorizationUses,
  };
}

/** Checks Worker MCP Policy anchor lifetime and propagates failures reading current scope. */
export function readCurrentWorkerMcpPolicyAnchor(
  anchor: PolicyBindingV1['lifetime']['anchor'],
  scope: Pick<AgentEnvironmentPackage['scope'], 'workspaceId' | 'threadId' | 'turnId'>,
  store: Pick<FsStore, 'getTurnMetadata' | 'getTurnById'>
): boolean {
  if (anchor.owner.kind === 'server' && anchor.kind === 'server' && anchor.id === 'server')
    return true;
  if (anchor.owner.kind !== 'workspace') throw mcpDeniedError();
  if (anchor.owner.workspaceId !== scope.workspaceId) return false;
  if (anchor.kind === 'workspace') return anchor.id === scope.workspaceId;
  if (anchor.kind === 'turn') {
    const turn =
      anchor.id === scope.turnId
        ? store.getTurnMetadata(scope.workspaceId, scope.threadId, anchor.id)
        : store.getTurnById(anchor.id);
    return !isSealedTurnTerminal(turn.status);
  }
  // No missing Thread/Goal/lifecycle fact is evidence that a restriction ended.
  throw mcpDeniedError();
}

type GoalTaskPolicyService = ReturnType<
  NonNullable<OperationInvocationDependencies['goalTaskPolicy']>
>;

/** Human binding authority uses current native owners, never its retained historical decision. */
function currentMcpBindingAuthor(
  input: WorkerMcpToolCallInput,
  userId: string,
  discloseInput = false
): boolean {
  const coreDb = input.input.coreDb!;
  const workspaceId = input.environmentPackage.scope.workspaceId;
  // A retained human author has current Policy eligibility, not a newly authenticated request.
  const authority = currentWorkspaceAuthority(
    coreDb,
    workspaceId,
    { kind: 'user', id: userId },
    'tool.use',
    true,
    undefined,
    { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
  );
  return (
    Boolean(authority) &&
    (!discloseInput ||
      isThreadVisible(
        input.input.store,
        input.input.store.getThread(
          input.environmentPackage.scope.workspaceId,
          input.environmentPackage.scope.threadId
        ),
        userId,
        authority === 'administrator'
      ))
  );
}

/** Pins schema-independent Tool facts before any credentialed discovery or upstream contact. */
function mcpInterceptionInput(
  input: WorkerMcpToolCallInput,
  call: Pick<StartedCapabilityCall, 'id'>,
  lifecycleCurrent = () =>
    hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
): InterceptionInput & { readonly useDecision: (decision: InterceptionDecision) => void } {
  if (!workerMcpExposureAvailable(input.input)) throw mcpDeniedError();
  const scope = input.environmentPackage.scope;
  const authority = currentMcpPolicyAuthority(input);
  const { document } = authority;
  let ownDecision: PolicyUseDecision | undefined;
  const policyRevision = policyDigest(document);
  const proposal = {
    operation: 'mcp.call-tool' as const,
    workspaceId: scope.workspaceId,
    resource: {
      kind: 'mcp-tool' as const,
      workspaceId: scope.workspaceId,
      serverId: input.serverId,
      toolName: input.toolName,
    },
    inputReferences: {
      argumentsDigest: policyDigest(input.arguments),
      catalogRevision: input.resolved.catalogDigest,
      packageSnapshotId: input.environmentPackage.snapshotId,
      // Exact Turn schema remains a mandatory post-allow dispatch precondition.
      schemaDigest: null,
    },
    inputAttributes: { contract: 'mcp-tool-summary-v1' },
    capabilityCallId: call.id,
    subject: authority.subject,
    restrictingPrincipals: authority.restrictingPrincipals,
  };
  const authorCurrent = (userId: string) => currentMcpBindingAuthor(input, userId);
  const anchorCurrent: InterceptionInput['anchorCurrent'] = (anchor) => {
    if (anchor.kind === 'workspace') return anchor.id === scope.workspaceId;
    if (anchor.kind !== 'turn') return false;
    const turn =
      anchor.id === scope.turnId
        ? input.input.store.getTurnMetadata(scope.workspaceId, scope.threadId, anchor.id)
        : input.input.store.getTurnById(anchor.id);
    return !isSealedTurnTerminal(turn.status);
  };
  const currentCatalogRevision = () => {
    const local = input.input
      .runtimeConfig()
      .workspaceMcpServerCatalogs.find((entry) => entry.workspaceId === scope.workspaceId)?.catalog;
    const catalog = composeWorkspaceMcpCatalog({
      dataRoot: input.input.coreDb!.dataRoot,
      workspaceId: scope.workspaceId,
      workspaceCatalog: local ?? { schemaVersion: 1, servers: [] },
    });
    return resolveWorkspaceMcpServer({ catalog, serverId: input.serverId }).catalogDigest;
  };
  const selectBindings = () =>
    selectPolicyBindings({ document, proposal, authorCurrent, anchorCurrent, now: Date.now() });
  const authorizationRevisionFor = (
    current: ReturnType<typeof currentMcpPolicyAuthority>,
    bindings: Iterable<PolicyBindingV1>
  ) =>
    policyDigest({
      caller: current.revision,
      bindings: [...bindings, ...current.toolConditions].map((statement) => ({
        id: statement.id,
        digest: policyDigest(statement),
      })),
    });
  const participantAuthorized: InterceptionInput['participantAuthorized'] = (binding) => {
    if (binding.author.kind !== 'human' || !currentMcpBindingAuthor(input, binding.author.id, true))
      return false;
    if (binding.participant.kind !== 'agent') return true;
    const principal = document.statements.find(
      (statement) =>
        statement.kind === 'agent-principal' && statement.agentId === binding.participant.id
    );
    return (
      principal?.kind === 'agent-principal' &&
      currentMcpBindingAuthor(input, principal.responsibleHumanId, true)
    );
  };
  // Freeze eligibility before this call consumes its final use.
  const bindings = selectBindings();
  const activeAgentBindings = bindings.filter(
    (binding) => binding.participant.kind === 'agent' && binding.state === 'active'
  );
  let eligibleAgentBindings = activeAgentBindings;
  if (activeAgentBindings.some((binding) => binding.lifetime.uses !== undefined)) {
    const { dataRoot, workspaceId } = input.workspaceDb;
    const reader = borrowWorkspaceReadDb(dataRoot, workspaceId);
    eligibleAgentBindings = reader.sqlite.transaction(() =>
      activeAgentBindings.filter(
        (binding) =>
          binding.lifetime.uses === undefined ||
          readPolicyStatementUseCountInDb(reader, {
            id: binding.id,
            digest: policyDigest(binding),
          }) < binding.lifetime.uses
      )
    )();
  }
  const agentBindingsCurrent = () => {
    for (const binding of eligibleAgentBindings) {
      try {
        if (
          binding.author.kind !== 'human' ||
          !authorCurrent(binding.author.id) ||
          !participantAuthorized(binding)
        )
          return false;
        readPolicyAgentPrincipal({
          document,
          proposal,
          participant: binding.participant,
          operation: 'tool.use',
          authorCurrent,
          anchorCurrent,
          now: Date.now(),
        });
      } catch {
        return false;
      }
    }
    return true;
  };
  const authorizationRevision = authorizationRevisionFor(authority, bindings);
  return {
    workspaceDb: input.workspaceDb,
    document,
    proposal,
    authorizationRevision,
    authorizationUses: authority.authorizationUses,
    // Only the exact final allow may recognize its own already-consumed use at dispatch/readback.
    useDecision: (decision) => {
      if (decision.result !== 'allow')
        throw new Error('MCP dispatch requires an allowing decision.');
      ownDecision = decision;
    },
    authorCurrent,
    permissions: authority.toolConditions,
    resourceSummary: { serverId: input.serverId, toolName: input.toolName },
    contextSummary: {
      packageSnapshotId: input.environmentPackage.snapshotId,
      catalogRevision: input.resolved.catalogDigest,
    },
    anchorCurrent,
    participantAuthorized,
    finalKernel: () => {
      const current = currentMcpPolicyAuthority(input);
      return current.goalTask ?? current.kernel;
    },
    stillCurrent: () => {
      if (
        !workerMcpExposureAvailable(input.input) ||
        input.signal.aborted ||
        !lifecycleCurrent() ||
        !agentBindingsCurrent() ||
        currentCatalogRevision() !== proposal.inputReferences.catalogRevision
      )
        return false;

      // Own-use exclusion affects the Task revision. Human Tool conditions use
      // the ordinary permissions selected from this same current owner sample.
      const current = currentMcpPolicyAuthority(input, ownDecision);
      return (
        isDeepStrictEqual(current.subject, proposal.subject) &&
        isDeepStrictEqual(current.restrictingPrincipals, proposal.restrictingPrincipals) &&
        authorizationRevisionFor(current, selectBindings()) === authorizationRevision &&
        policyDigest(current.document) === policyRevision &&
        policyDigest(input.arguments) === proposal.inputReferences.argumentsDigest
      );
    },
  };
}

/** Selects the existing closed AEP frame for warm binding and discovered-schema capture. */
function mcpCapabilityFrame(input: {
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly selected: AgentEnvironmentPackage['supply']['mcpServers'][number];
}) {
  const { snapshotId, scope, agent } = input.environmentPackage;
  const { id, schemaPolicy, pinnedSchemaSnapshotId } = input.selected;
  return {
    snapshotId,
    scope: {
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      launchId: scope.launchId,
      triggerActor: scope.triggerActor,
    },
    agent: { agentId: agent.agentId },
    supply: { mcpServers: [{ id, schemaPolicy, pinnedSchemaSnapshotId }] },
  };
}

/** Creates the AgentSession-independent exact effect used by one MCP Approval. */
function mcpApprovalEffect(
  input: WorkerMcpToolCallInput,
  schemaSnapshotId: string
): McpApprovalEffect {
  const responsibleUserId =
    readGoalTaskPolicyContext({
      coreDb: input.input.coreDb!,
      store: input.input.store,
      db: input.workspaceDb,
      lineage: {
        ...input.environmentPackage.scope,
        packageSnapshotId: input.environmentPackage.snapshotId,
      },
    })?.responsibleUserId ?? responsibleUserIdForActor(input.environmentPackage.scope.triggerActor);
  if (!responsibleUserId) {
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  }
  return {
    agentId: input.environmentPackage.agent.agentId,
    argumentsDigest: mcpToolArgumentsContentDigest(input.arguments),
    catalogEntryRevision: input.resolved.catalogDigest,
    kind: 'mcp-tool-call',
    responsibleUserId,
    schemaSnapshotId,
    serverId: input.serverId,
    threadId: input.environmentPackage.scope.threadId,
    toolName: input.toolName,
    workspaceId: input.environmentPackage.scope.workspaceId,
  };
}

/** Records the current tool.use decision, with prior Approval lineage only in context. */
async function recordMcpToolUseDecision(
  input: WorkerMcpToolCallInput,
  call: StartedCapabilityCall,
  result: 'allow' | 'deny',
  grantedApproval: GrantedMcpApproval | null
): Promise<void> {
  await recordProductPermissionDecision({
    action: 'tool.use',
    auditActor: input.environmentPackage.scope.triggerActor,
    contextSummary: {
      launchId: input.environmentPackage.scope.launchId,
      capabilityCallId: call.id,
      ...(grantedApproval ? { grantedPermissionDecisionId: grantedApproval.decisionId } : {}),
      packageSnapshotId: input.environmentPackage.snapshotId,
      threadId: input.environmentPackage.scope.threadId,
      turnId: input.environmentPackage.scope.turnId,
      workspaceId: input.environmentPackage.scope.workspaceId,
    },
    decisionId: allocateEntityId('pd'),
    enforcementPoint: 'worker_capability.mcp.call_tool',
    ownerScope: 'workspace',
    policyEngineVersion: 'nanocore-workspace-role-policy:v1',
    policySnapshotId: input.environmentPackage.policy.snapshotId,
    reasonCode:
      result === 'deny'
        ? 'mcp_call_denied'
        : grantedApproval
          ? 'mcp_approval_grant_reauthorized'
          : 'workspace_role_allows_tool_use',
    resourceSummary: grantedApproval?.resource ?? {
      serverId: input.serverId,
      toolName: input.toolName,
    },
    result,
    subjectSummary: {
      responsibleUserId: responsibleUserIdForActor(input.environmentPackage.scope.triggerActor),
    },
    workspaceDb: input.workspaceDb,
    workspaceId: input.environmentPackage.scope.workspaceId,
  });
}

/** Validates one tool call against a durable or newly observed schema snapshot. */
function assertValidMcpToolArguments(
  tools: Array<{ inputSchema: Record<string, unknown>; name: string }>,
  toolName: string,
  argumentsValue: Record<string, unknown>
): void {
  const tool = tools.find((candidate) => candidate.name === toolName);
  if (!tool) {
    throw new WorkerControlGatewayError('mcp-tool-not-found', 'MCP tool is unavailable.', 404);
  }
  if (!toolArgumentValidator.compile(tool.inputSchema)(argumentsValue)) {
    throw new WorkerControlGatewayError(
      'mcp-invalid-arguments',
      'MCP tool arguments are invalid.',
      400
    );
  }
}

/** Discovers live tools while retaining the exact schema already selected for the Turn. */
async function observeWorkerMcpTools(input: {
  readonly call: StartedCapabilityCall;
  readonly current?: InterceptionInput['stillCurrent'];
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly input: RegisterWorkerMcpRoutesInput;
  readonly operation: 'mcp.list-tools' | 'mcp.call-tool';
  readonly resolved: ReturnType<typeof resolveWorkspaceMcpServer>;
  readonly selected: AgentEnvironmentPackage['supply']['mcpServers'][number];
  readonly serverId: string;
  readonly signal: AbortSignal;
  readonly workspaceDb: WorkspaceDb;
}): Promise<{
  credentials?: WorkerMcpGatewayCredentials;
  injections: readonly PendingMcpVaultInjection[];
  injectionsCompleted: boolean;
  snapshotId: string;
  snapshotTools: Array<{
    inputSchema: Record<string, unknown>;
    name: string;
    description?: string | undefined;
  }>;
}> {
  if (
    input.resolved.credentialBindings.length > 0 &&
    !hasCurrentMcpWorkspaceAuthority(
      input.input.coreDb!,
      input.environmentPackage,
      false,
      'vault.use'
    )
  )
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  const resolvedCredentials = await resolveWorkerMcpCredentials({
    ...input,
    current: () =>
      !input.signal.aborted &&
      input.current?.() !== false &&
      hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) &&
      hasCurrentMcpWorkspaceAuthority(
        input.input.coreDb!,
        input.environmentPackage,
        true,
        'vault.use'
      ) &&
      hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage),
  });
  if (
    !input.signal.aborted &&
    (input.current?.() === false ||
      !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) ||
      (input.resolved.credentialBindings.length > 0 &&
        !hasCurrentMcpWorkspaceAuthority(
          input.input.coreDb!,
          input.environmentPackage,
          true,
          'vault.use'
        )) ||
      !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage))
  )
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  const gatewayInput = {
    recheckAdmission: async () => {
      if (
        input.signal.aborted ||
        input.current?.() === false ||
        !hasCurrentMcpWorkspaceAuthority(input.input.coreDb!, input.environmentPackage, true) ||
        !hasMcpCapabilityTurnAdmission(input.input.store, input.environmentPackage)
      )
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
      assertCurrentMcpVaultBindings(input, resolvedCredentials.injections, input.operation);
    },
    ...(resolvedCredentials.credentials ? { credentials: resolvedCredentials.credentials } : {}),
    credentialGrantIds: resolvedCredentials.injections.map((injection) => injection.grant.grantId),
    server: input.resolved,
    signal: input.signal,
    workspaceId: input.environmentPackage.scope.workspaceId,
  };
  const completeInjections = async () => {
    try {
      await completeMcpVaultInjections(
        input.input.coreDb!,
        input.call,
        resolvedCredentials.injections
      );
    } catch (cause) {
      await input.input.workerMcpGateway.closeServer(gatewayInput).catch(() => undefined);
      throw new WorkerControlGatewayError(
        'recovery_required',
        'MCP credential receipt recovery is required.',
        409,
        { cause }
      );
    }
  };
  let live: Awaited<ReturnType<WorkerMcpGateway['listTools']>>;
  try {
    try {
      // No await may separate current grant admission from synchronous Gateway registration.
      assertCurrentMcpVaultBindings(input, resolvedCredentials.injections, input.operation);
    } catch (cause) {
      try {
        await input.input.workerMcpGateway.closeServer(gatewayInput);
      } catch (cleanup) {
        throw new WorkerControlGatewayError(
          'recovery_required',
          'MCP credential cleanup recovery is required.',
          409,
          {
            cause: new AggregateError(
              [cause, cleanup],
              'MCP credential cleanup recovery is required.',
              { cause }
            ),
          }
        );
      }
      throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403, {
        cause,
      });
    }
    live = await input.input.workerMcpGateway.listTools(gatewayInput);
  } catch (error) {
    if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized) {
      await completeInjections();
    }
    if (error instanceof WorkerMcpGatewayCallError) {
      throw new WorkerMcpGatewayCallError(
        error.code,
        error.message,
        error.status,
        'not-contacted',
        error.cancelled,
        error.credentialsMaterialized,
        error,
        { cause: error }
      );
    }
    throw error;
  }
  const injectionsCompleted = live.credentialsMaterialized !== false;
  if (injectionsCompleted) await completeInjections();
  let snapshotTools: Array<{
    inputSchema: Record<string, unknown>;
    name: string;
    description?: string | undefined;
  }>;
  try {
    snapshotTools = McpDiscoveryToolsSchema.parse(live.tools).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
  } catch (cause) {
    try {
      await input.input.workerMcpGateway.closeServerIfIdle(gatewayInput);
    } catch (cleanup) {
      throw new WorkerControlGatewayError(
        'recovery_required',
        'MCP server cleanup recovery is required.',
        409,
        {
          cause: new AggregateError([cause, cleanup], 'MCP server cleanup recovery is required.', {
            cause,
          }),
        }
      );
    }
    throw new WorkerControlGatewayError(
      'mcp-server-unavailable',
      'MCP tool listing is invalid.',
      503,
      { cause }
    );
  }
  const snapshotDigest = mcpToolSchemaContentDigest(snapshotTools);
  const reader = borrowWorkspaceReadDb(input.workspaceDb.dataRoot, input.workspaceDb.workspaceId);
  // Read the bound schema and test reuse in the same committed owner snapshot.
  const { bound, reuse } = reader.sqlite.transaction(() => {
    const bound = readTurnMcpToolSchemaSnapshotInDb({ ...input, workspaceDb: reader });
    const reuse =
      bound && input.call.context.schemaSnapshotId === bound.schemaSnapshotId
        ? prepareMcpToolSchemaSnapshot({
            workspaceDb: reader,
            workspaceId: input.environmentPackage.scope.workspaceId,
            environmentPackage: mcpCapabilityFrame(input),
            capabilityCallId: input.call.id,
            serverId: input.serverId,
            schemaSnapshotId: `mcpsnap_${input.serverId}_${snapshotDigest}`,
            serverVersion: live.serverVersion,
            tools: snapshotTools,
            source: 'live',
          }).reusedSnapshotId
        : null;
    return { bound, reuse };
  })();
  const captured =
    reuse === bound?.schemaSnapshotId
      ? { schemaSnapshotId: reuse, liveSnapshotId: reuse }
      : await getControlStoreWorkerClient().workspaceCapability(
          input.workspaceDb,
          ControlCapabilityCommandInputSchema.parse({
            kind: 'mcp-schema',
            workspaceId: input.environmentPackage.scope.workspaceId,
            callId: input.call.id,
            environmentPackage: mcpCapabilityFrame(input),
            schemaSnapshotId: `mcpsnap_${input.serverId}_${snapshotDigest}`,
            serverVersion: live.serverVersion,
            tools: snapshotTools,
          })
        );
  if (
    !captured ||
    typeof captured !== 'object' ||
    !('schemaSnapshotId' in captured) ||
    !('liveSnapshotId' in captured)
  )
    throw new TypeError('Invalid native MCP schema result.');
  await ensureMcpDefinitionReview(input);
  if (
    input.selected.schemaPolicy === 'pinned' &&
    input.selected.pinnedSchemaSnapshotId !== captured.liveSnapshotId
  )
    throw new WorkerControlGatewayError(
      'mcp-schema-drift',
      'MCP tool schema changed from its pinned snapshot.',
      409
    );
  const snapshotId = captured.schemaSnapshotId;
  const fixed = bound ?? readTurnMcpToolSchemaSnapshot(input);
  snapshotTools = fixed?.tools ?? snapshotTools;
  return {
    ...(resolvedCredentials.credentials ? { credentials: resolvedCredentials.credentials } : {}),
    injections: resolvedCredentials.injections,
    injectionsCompleted,
    snapshotId,
    snapshotTools,
  };
}

/** The missing-route fallback is a real permission Pending, never a synthesized allowing verdict. */
async function ensureMcpDefinitionReview(
  input: Pick<
    Parameters<typeof observeWorkerMcpTools>[0],
    'input' | 'environmentPackage' | 'resolved' | 'selected' | 'serverId' | 'workspaceDb'
  >
): Promise<void> {
  const scope = input.environmentPackage.scope;
  const admission = readMcpToolDefinitionAdmission({
    workspaceDb: input.workspaceDb,
    workspaceId: scope.workspaceId,
    catalogEntryId: input.serverId,
  });
  if (!admission || admission.approvedSchemaDigest === admission.contentDigest) return;
  const intent = {
    operation: 'mcp.definition.approve',
    catalogEntryId: input.serverId,
    catalogDigest: input.resolved.catalogDigest,
    schemaSnapshotId: admission.schemaSnapshotId,
    schemaDigest: admission.contentDigest,
  };
  if (
    listOpenThreadPendingRequests(input.workspaceDb.sqlite, scope.workspaceId, scope.threadId).some(
      (record) =>
        record.kind === 'approval' &&
        record.serverId === null &&
        record.state === 'pending' &&
        canonicalJsonText(record.governedIntent) === canonicalJsonText(intent)
    )
  )
    return;
  const responsibleUserId =
    readGoalTaskPolicyContext({
      coreDb: input.input.coreDb!,
      store: input.input.store,
      db: input.workspaceDb,
      lineage: { ...scope, packageSnapshotId: input.environmentPackage.snapshotId },
    })?.responsibleUserId ?? responsibleUserIdForActor(scope.triggerActor);
  if (!responsibleUserId)
    throw new WorkerControlGatewayError(
      'mcp-denied',
      'MCP review responsibility is unavailable.',
      403
    );
  const requestId = `ap_mcp_definition_${randomUUID()}`;
  await raiseRecordedPendingRequest(input.input.store, input.workspaceDb.sqlite, {
    requestId,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    raisingTurnId: scope.turnId,
    requestItemId: deriveEntityId('it', [requestId, 'request']),
    kind: 'approval',
    requesterKind: 'worker',
    agentId: input.environmentPackage.agent.agentId,
    launchId: scope.launchId,
    responsibleUserId,
    governedIntent: intent,
    approval: {
      kind: 'permission',
      title: 'Review MCP definition change',
      description: `Current administrator review is required for binding ${input.serverId}, snapshot ${admission.schemaSnapshotId}, digest ${admission.contentDigest}. This grants no Tool-use authority.`,
    },
    now: new Date().toISOString(),
  });
}

/** Uses the existing current administrator/catalog owner before an exact Pending grant. */
export function checkMcpDefinitionReviewIntent(
  input: {
    coreDb: CoreDb;
    sqlite: WorkspaceDb['sqlite'];
    catalog: WorkspaceMcpServerCatalog | null;
  },
  record: PendingRequestRecord,
  actor: Actor
) {
  if (!isCurrentDeploymentAdministrator(input.coreDb, actor))
    throw new PendingRequestCommandError(
      'forbidden',
      'Current administrator authority is required.',
      403
    );
  const source = requireMcpDefinitionApprovalSource(
    input.sqlite,
    record.workspaceId,
    record.governedIntent
  );
  const { intent } = source;
  if (
    !input.catalog?.servers.some(
      (server) => server.id === intent.catalogEntryId && server.enabled
    ) ||
    resolveWorkspaceMcpServer({ catalog: input.catalog, serverId: intent.catalogEntryId })
      .catalogDigest !== intent.catalogDigest
  )
    throw new PendingRequestCommandError(
      'approval_preview_unavailable',
      'The current MCP binding has changed.',
      409
    );
  return source;
}

/** Rechecks every credential binding immediately before Gateway registration or tool contact. */
function assertCurrentMcpVaultBindings(
  input: Pick<WorkerMcpToolCallInput, 'input' | 'environmentPackage' | 'resolved'>,
  injections: readonly PendingMcpVaultInjection[],
  operation: 'mcp.list-tools' | 'mcp.call-tool' = 'mcp.call-tool'
): void {
  assertCurrentSharedMcpBinding(input);
  if (
    input.resolved.credentialBindings.length > 0 &&
    !hasCurrentMcpWorkspaceAuthority(
      input.input.coreDb!,
      input.environmentPackage,
      false,
      'vault.use'
    )
  )
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  for (const binding of input.resolved.credentialBindings) {
    const grant = getVaultGrant(input.input.coreDb!, binding.vaultGrantId);
    const reference = grant ? getVaultReference(input.input.coreDb!, grant.vaultReferenceId) : null;
    assertCurrentMcpVaultAuthority(
      {
        environmentPackage: input.environmentPackage,
        operation,
        resolved: input.resolved,
      },
      grant,
      reference
    );
    if (input.resolved.scope === 'server') {
      const observed = injections.find((item) => item.grant.grantId === grant.grantId);
      const backend = input.input.vaultUnlockState?.backend();
      if (
        !reference ||
        !backend ||
        !observed ||
        observed.grant.vaultReferenceId !== reference.referenceId ||
        observed.referenceVersion !== reference.currentVersion ||
        !isCurrentServerMcpMaterial(backend, reference)
      )
        throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
    }
  }
}

/** Finishes one list handler failure and returns its bounded SDK error. */
async function finishMcpHandlerFailure(
  error: unknown,
  call: StartedCapabilityCall,
  workspaceDb: WorkspaceDb
): Promise<ProtocolError> {
  const normalized = await finishMcpCallFailure(error, call, workspaceDb);
  return new ProtocolError(
    ProtocolErrorCode.InvalidRequest,
    normalized.message,
    workerMcpFailureData(normalized)
  );
}

/** Selects only numeric diagnostics; no upstream payload can enter the terminal Audit. */
function mcpFailureAuditFacts(
  error: unknown
): Pick<FinishCapabilityCallInput, 'upstreamHttpStatus' | 'refusedResultBytes'> {
  if (!(error instanceof WorkerMcpGatewayCallError)) return {};
  return {
    ...(error.upstreamHttpStatus === undefined
      ? {}
      : { upstreamHttpStatus: error.upstreamHttpStatus }),
    ...(error.refusedResultBytes === undefined
      ? {}
      : { refusedResultBytes: error.refusedResultBytes }),
  };
}

/** Safely terminalizes one MCP handler failure or returns a recovery-required result. */
async function finishMcpCallFailure(
  error: unknown,
  call: StartedCapabilityCall,
  workspaceDb: WorkspaceDb
): Promise<WorkerControlGatewayError | OperationError> {
  if (error instanceof ControlStoreWorkerError && error.commit === 'unknown')
    return new WorkerControlGatewayError(
      'recovery_required',
      'MCP capability recovery is required.',
      409
    );
  const normalized = normalizeWorkerMcpRouteError(error);
  try {
    await finishCapabilityCall({
      callId: call.id,
      errorCode: normalized.code,
      ...mcpFailureAuditFacts(error),
      status:
        error instanceof WorkerMcpGatewayCallError && error.cancelled
          ? 'aborted'
          : normalized.code === 'mcp-denied'
            ? 'denied'
            : normalized.code === 'mcp-timeout'
              ? 'timed-out'
              : 'failed',
      workspaceDb,
    });
    return normalized;
  } catch (cause) {
    return new WorkerControlGatewayError(
      'recovery_required',
      'MCP capability recovery is required.',
      409,
      { cause }
    );
  }
}

/** Reserves only the original call's closeout while its existing producer remains alive. */
async function runMcpOperation<T>(
  workspaceDb: WorkspaceDb,
  callId: string,
  operation: () => Promise<T>
): Promise<T> {
  let started = false;
  try {
    return await getControlStoreWorkerClient().runOperation(
      () => {
        started = true;
        return operation();
      },
      undefined,
      {
        database: `workspace:${workspaceDbPath(workspaceDb.dataRoot, workspaceDb.workspaceId)}`,
        callId,
      }
    );
  } catch (error) {
    // Only refusal to acquire the pre-admission credit proves this invocation never contacted a Tool.
    throw started ? error : mcpAdmissionError(error);
  }
}

/** Projects only trusted pre-effect admission failure, never a post-contact SQL disposition. */
function mcpAdmissionError(error: unknown): unknown {
  const classified = projectOperationError(error);
  if (!classified) return error;
  const failure = new ProtocolError(ProtocolErrorCode.InvalidRequest, classified.message, {
    ...classified,
    ...(error instanceof ControlStoreWorkerError &&
    error.code === 'busy' &&
    error.commit === 'not-committed'
      ? { commit: 'not-committed' as const }
      : {}),
  });
  // Preserve the trusted nested owner privately; SDK framing excludes this cause.
  Object.defineProperty(failure, 'cause', {
    configurable: true,
    value:
      error instanceof OperationError
        ? error
        : new OperationError(classified.code, classified.message, classified.status, {
            cause: error,
          }),
    writable: true,
  });
  return failure;
}

/** Starts the shared ledger call and projects storage refusal before SDK handling. */
async function startMcpCapabilityCall(input: {
  readonly callId?: string;
  /** Prepared facts only; native SQL retains the original admission failure boundary. */
  readonly decision?: ReturnType<typeof prepareControlPermissionDecision>;
  readonly warmMcpSchema?: ReturnType<typeof mcpCapabilityFrame>;
  readonly retainMcpAdmissionFailure?: boolean;
  readonly capabilityId: string;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly itemId: string | null;
  readonly operation: string;
  readonly protocolRequestId: string | number;
  readonly schemaSnapshotId?: string | null;
  readonly serverId: string;
  readonly summary?: string;
  readonly toolName?: string;
  readonly workspaceDb: WorkspaceDb;
}): Promise<
  StartedCapabilityCall & { readonly admissionFailure?: ControlCapabilityAdmissionFailure }
> {
  const name = mcpRequestName(
    input.environmentPackage,
    input.serverId,
    input.operation,
    input.protocolRequestId
  );
  const callInput: StartCapabilityCallInput = {
    agentId: input.environmentPackage.agent.agentId,
    launchId: input.environmentPackage.scope.launchId,
    authorityActor: input.environmentPackage.scope.triggerActor,
    callId: input.callId ?? deriveEntityId('cap', name),
    capabilityId: input.capabilityId,
    family: 'mcp',
    itemId: input.itemId,
    operation: input.operation,
    packageSnapshotId: input.environmentPackage.snapshotId,
    providerRef: input.serverId,
    redactionClass: 'metadata-only',
    requestId: null,
    schemaSnapshotId: input.schemaSnapshotId ?? null,
    serviceRef: input.toolName ? `mcp-tool:${input.toolName}` : 'mcp-gateway',
    sourceIds: [],
    summary: input.summary ?? `MCP ${input.operation} for ${input.serverId}.`,
    threadId: input.environmentPackage.scope.threadId,
    turnId: input.environmentPackage.scope.turnId,
    workspaceDb: input.workspaceDb,
    workspaceId: input.environmentPackage.scope.workspaceId,
  };
  try {
    return await startCapabilityCall({
      ...callInput,
      ...(input.decision ? { decision: input.decision } : {}),
      ...(input.warmMcpSchema ? { warmMcpSchema: input.warmMcpSchema } : {}),
      ...(input.retainMcpAdmissionFailure ? { retainMcpAdmissionFailure: true } : {}),
    });
  } catch (error) {
    throw mcpAdmissionError(error);
  }
}

/**
 * Publishes a product-safe tool-call Item at the ledger's terminal timestamp.
 * A successful Item and its original usage/finish share one native acknowledgement.
 */
async function publishWorkerMcpItem(input: {
  readonly arguments: Record<string, unknown>;
  readonly result: Awaited<ReturnType<WorkerMcpGateway['callTool']>> | null;
  readonly call: StartedCapabilityCall;
  readonly durationMs: number;
  readonly environmentPackage: AgentEnvironmentPackage;
  readonly errorCode: string | null;
  readonly itemId: string;
  readonly serverId: string;
  readonly status: 'completed' | 'declined' | 'failed';
  readonly store: FsStore;
  readonly toolName: string;
  readonly workspaceDb: WorkspaceDb;
  readonly completedAt?: string;
  readonly mcpCall?: ControlMcpItemCall;
}): Promise<void> {
  const reader = borrowWorkspaceReadDb(input.workspaceDb.dataRoot, input.workspaceDb.workspaceId);
  const ledger = reader.sqlite.transaction(() => {
    return reader.sqlite
      .prepare(
        `SELECT schema_version, started_at, completed_at FROM capability_calls WHERE call_id = ?`
      )
      .get(input.call.id) as
      | { schema_version: number; completed_at: string | null; started_at: string | null }
      | undefined;
  })();
  if (ledger) readRetainedV1({ schemaVersion: ledger.schema_version }, () => undefined);
  const completedAt = input.completedAt ?? ledger?.completed_at ?? new Date().toISOString();
  const durationMs = ledger?.started_at
    ? Math.max(0, Date.parse(completedAt) - Date.parse(ledger.started_at))
    : input.durationMs;
  await input.store.publishSettledTurnItem(
    {
      arguments: redactInternalAgentDiagnosticValue(input.arguments) as Record<string, unknown>,
      causationId: input.call.id,
      completedAt,
      createdAt: completedAt,
      durationMs,
      error: input.errorCode,
      id: input.itemId,
      ...(input.environmentPackage.scope.itemId
        ? { parentItemId: input.environmentPackage.scope.itemId }
        : {}),
      result:
        input.result === null
          ? null
          : JSON.stringify(redactInternalAgentDiagnosticValue(input.result)),
      server: input.serverId,
      status: input.status,
      threadId: input.environmentPackage.scope.threadId,
      tool: input.toolName,
      turnId: input.environmentPackage.scope.turnId,
      type: 'tool-call',
      owner: { kind: 'workspace', workspaceId: input.environmentPackage.scope.workspaceId },
    },
    undefined,
    input.mcpCall
  );
}

/** Resolves the exact AEP-selected server without caller-supplied topology. */
function builtinWorkerMcpServer(serverId: string): {
  readonly digest: string;
  readonly tools: ReadonlyArray<{
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
    readonly name: string;
  }>;
} | null {
  if (serverId === createSecurityCanaryMcpSupply().id) {
    return { digest: createSecurityCanaryMcpSupply().catalogDigest, tools: SECURITY_CANARY_TOOLS };
  }
  if (serverId === OPENKIT_GENERATIVE_MCP_ID) {
    return { digest: OPENKIT_GENERATIVE_CATALOG_DIGEST, tools: OPENKIT_GENERATIVE_TOOLS };
  }
  if (serverId === OPENKIT_WORK_MCP_ID) {
    return { digest: OPENKIT_WORK_CATALOG_DIGEST, tools: OPENKIT_WORK_TOOLS };
  }
  return null;
}

function requireSelectedMcpServer(environmentPackage: AgentEnvironmentPackage, serverId: string) {
  if (environmentPackage.capabilities.mode !== 'enabled') throw unavailableServer();
  const server = environmentPackage.supply.mcpServers.find(
    (candidate) => candidate.id === serverId
  );
  if (!server) throw unavailableServer();
  return server;
}

/** Rejects a stale or unauthorized AEP actor before opening Workspace effect state. */
function requireCurrentMcpWorkspaceAuthority(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackage
): void {
  if (!hasCurrentMcpWorkspaceAuthority(coreDb, environmentPackage)) {
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  }
}

/** Rechecks Artifact publication authority before capture and each publication boundary. */
function requireCurrentArtifactWorkspaceAuthority(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackage
): void {
  if (
    !currentWorkerLineageWorkspaceAuthority(
      coreDb,
      { ...environmentPackage.scope, packageSnapshotId: environmentPackage.snapshotId },
      'artifact.write',
      true
    )
  )
    throw mcpDeniedError();
}

/** Rechecks the requested Tool or Vault right against this exact current Worker lineage. */
function hasCurrentMcpWorkspaceAuthority(
  coreDb: CoreDb,
  environmentPackage: AgentEnvironmentPackage,
  strict = false,
  operation: 'tool.use' | 'vault.use' = 'tool.use'
): boolean {
  return Boolean(
    currentWorkerLineageWorkspaceAuthority(
      coreDb,
      {
        workspaceId: environmentPackage.scope.workspaceId,
        threadId: environmentPackage.scope.threadId,
        turnId: environmentPackage.scope.turnId,
        launchId: environmentPackage.scope.launchId,
        packageSnapshotId: environmentPackage.snapshotId,
        triggerActor: environmentPackage.scope.triggerActor,
      },
      operation,
      true,
      strict ? { dependencyFailure: 'throw' } : undefined
    )
  );
}

/** No new capability effect may pass a proved exhausted or unmeasurable Worker output bound. */
function requireWorkerCapabilityAdmission(
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage
): void {
  const reader = borrowWorkspaceReadDb(workspaceDb.dataRoot, workspaceDb.workspaceId);
  try {
    requireWorkerObservationAdmission(reader, environmentPackage);
    requireWorkerRawOutputAvailable(reader, environmentPackage.scope);
  } catch (error) {
    if (
      error instanceof WorkerRawOutputBudgetExceededError ||
      error instanceof WorkerRawOutputAuthorityError
    )
      throw new WorkerControlGatewayError(
        'worker_raw_output_unavailable',
        'Worker output admission is unavailable.',
        503,
        { cause: error }
      );
    throw error;
  }
}

/** A durable cutoff revokes new Tool contact for this Turn at the last admission boundary. */
function requireWorkerObservationAdmission(
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage
): void {
  if (readAdmittedObservationCutoff(workspaceDb, environmentPackage.scope))
    throw new WorkerControlGatewayError(
      'observation_limit_reached',
      'Work observation collection is closed.',
      409
    );
}

/** Rejects every capability admission after an exact same-Turn Gate becomes durable. */
function requireMcpCapabilityTurnAdmission(
  store: FsStore,
  environmentPackage: AgentEnvironmentPackage
): void {
  if (!hasMcpCapabilityTurnAdmission(store, environmentPackage)) {
    throw new WorkerControlGatewayError('mcp-denied', 'MCP tool call was denied.', 403);
  }
}

/** Returns whether the exact same Turn still admits another worker capability request. */
function hasMcpCapabilityTurnAdmission(
  store: FsStore,
  environmentPackage: AgentEnvironmentPackage
): boolean {
  const turn = store.getTurnMetadata(
    environmentPackage.scope.workspaceId,
    environmentPackage.scope.threadId,
    environmentPackage.scope.turnId
  );
  return (
    workspaceIdForOwner(turn.owner) === environmentPackage.scope.workspaceId &&
    turn.threadId === environmentPackage.scope.threadId &&
    turn.status === 'running'
  );
}

/** Builds a stable Item id for one product-visible tool call. */
function workerMcpItemId(
  environmentPackage: AgentEnvironmentPackage,
  serverId: string,
  toolName: string,
  protocolRequestId: string | number
): string {
  return deriveEntityId(
    'it',
    mcpRequestName(environmentPackage, serverId, toolName, protocolRequestId)
  );
}

/** Returns one deterministic identity for a request inside its immutable AEP lineage. */
function mcpRequestName(
  environmentPackage: AgentEnvironmentPackage,
  serverId: string,
  operation: string,
  protocolRequestId: string | number
): readonly unknown[] {
  return ['mcp', environmentPackage.snapshotId, serverId, operation, protocolRequestId];
}

/** Returns the stable unavailable-server failure without catalog disclosure. */
function unavailableServer(): WorkerControlGatewayError {
  return new WorkerControlGatewayError('mcp-server-unavailable', 'MCP server is unavailable.', 503);
}

function isMcpAcknowledgementUnavailable(error: unknown): error is WorkerControlGatewayError & {
  readonly code: 'worker_observation_storage_unavailable';
  readonly status: 503;
} {
  return (
    error instanceof WorkerControlGatewayError &&
    error.code === 'worker_observation_storage_unavailable' &&
    error.status === 503
  );
}

function isMcpProtocolAcknowledgementUnavailable(error: unknown): boolean {
  return error instanceof ProtocolError && isMcpAcknowledgementUnavailable(error.cause);
}

function workerMcpFailureData(error: WorkerControlGatewayError | OperationError) {
  if (isMcpAcknowledgementUnavailable(error)) return { code: error.code, status: error.status };
  return projectOperationError(error) ?? { code: error.code };
}

/** Maps one private route failure to the closed worker-visible vocabulary. */
function normalizeWorkerMcpRouteError(error: unknown): WorkerControlGatewayError | OperationError {
  if (error instanceof WorkerControlGatewayError || error instanceof OperationError) return error;
  if (
    error instanceof ProtocolError &&
    (error.cause instanceof OperationError || isMcpAcknowledgementUnavailable(error.cause))
  )
    return error.cause;
  const classified = projectOperationError(error);
  if (classified)
    return new OperationError(classified.code, classified.message, classified.status, {
      cause: error,
    });
  if (
    error instanceof Error &&
    error.name === 'NanoHostObjectExchangeError' &&
    'code' in error &&
    error.code === 'recovery_required' &&
    'status' in error &&
    typeof error.status === 'number'
  ) {
    return new OperationError('recovery_required', error.message, error.status, { cause: error });
  }
  return new WorkerControlGatewayError('mcp-call-failed', 'MCP tool call failed.', 503);
}

/** Returns one bounded JSON-RPC failure for pre-protocol request rejection. */
function workerMcpHttpError(error: unknown): Response {
  const normalized = normalizeWorkerMcpRouteError(error);
  return Response.json(
    {
      error: {
        code: ProtocolErrorCode.InvalidRequest,
        data:
          error instanceof ProtocolError && error.cause instanceof OperationError
            ? error.data
            : workerMcpFailureData(normalized),
        message: normalized.message,
      },
      id: null,
      jsonrpc: '2.0',
    },
    { status: normalized.status }
  );
}
