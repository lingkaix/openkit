// wave2-followups-1228 S3 finding 3 (40ecb690, S3 §4.4): link actual required-gate stored
// PermissionDecision to the capability call, preserve post-gate refusal link, verify direct
// proof readback, attribution, Thread timeline display, replay, and withdrawn gate/policy cases.
import { randomUUID } from 'node:crypto';
import { ThreadTimelineResponseSchema } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readCapabilityAdmissionProofOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import { pendingRequestAttention } from '../history/history-attention.js';
import { createThreadOperations } from '../history/thread-operations.js';
import { mayReadItem, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { DeterministicPolicyParticipant } from '../policy/interception.js';
import { listWorkspacePermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { recordAgentEnvironmentPackageSnapshotOffMain } from '../runtime/aep-snapshot-store.js';
import { toolDefinitionDigest } from '../runtime/tool-definition-review.js';
import { createWorkerTools } from '../runtime/worker-tools.js';
import { publishGatewayPolicy } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { workspaceDbPath } from './db.js';
import { withReadOnlyTxInWorker } from './migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const BASE_TIME = '2026-12-28T00:00:00.000Z';
const SERVER_ID = 'team-echo';
const AGENT_ID = 'worker-agent';
const CATALOG_DIGEST = `sha256:${'c'.repeat(64)}`;
const GATE_ID = 'required-echo-gate';
const GATE_VERSION = policyDigest({ gate: GATE_ID });
const ECHO_TOOL_DEF = {
  name: 'echo',
  description: 'Echo one message.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
  },
} as const;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function externalActionAllowStatement(
  adminId: string,
  userId: string,
  workspaceId: string
): PolicyDocumentV1['statements'][number] {
  return {
    id: 'allow-echo-write-exception',
    kind: 'permission',
    state: 'active',
    effect: 'allow',
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: BASE_TIME,
    grant: { kind: 'ordinary' },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId },
        kind: 'workspace',
        id: workspaceId,
      },
    },
    scope: {
      subjects: [{ kind: 'human', id: userId }],
      actions: ['action.execute'],
      resources: [
        {
          kind: 'external-action',
          workspaceId,
          actionOrigin: 'mcp',
          connectionId: CATALOG_DIGEST,
          actionId: 'echo',
          actionVersion: `sha256:${toolDefinitionDigest(ECHO_TOOL_DEF)}`,
        },
      ],
    },
  };
}

function requiredGateStatement(
  adminId: string,
  userId: string,
  workspaceId: string,
  participantVersion = GATE_VERSION
): PolicyDocumentV1['statements'][number] {
  const scope = {
    subjects: [{ kind: 'human' as const, id: userId }],
    actions: ['tool.use'],
    resources: [{ kind: 'mcp-tool' as const, workspaceId, serverId: SERVER_ID, toolName: 'echo' }],
  };
  return {
    id: GATE_ID,
    kind: 'binding',
    state: 'active',
    operation: 'mcp.call-tool',
    stage: 'decide',
    mode: 'gate',
    participant: {
      kind: 'deterministic',
      id: GATE_ID,
      version: participantVersion,
    },
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: BASE_TIME,
    scope,
    inputDisclosure: scope,
    order: 0,
    timeoutMs: 1_000,
    failure: 'error',
    circuit: { failures: 3, recoveryAfterMs: 60_000 },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId },
        kind: 'workspace',
        id: workspaceId,
      },
    },
  };
}

function serverProhibitionStatement(
  adminId: string,
  userId: string,
  workspaceId: string,
  statementId: string
): PolicyDocumentV1['statements'][number] {
  return {
    id: statementId,
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    author: { kind: 'human', id: adminId },
    authority: { kind: 'human', userId: adminId },
    authoredAt: BASE_TIME,
    grant: { kind: 'ordinary' },
    lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    scope: {
      subjects: [{ kind: 'human', id: userId }],
      actions: ['tool.use'],
      resources: [
        {
          kind: 'container',
          container: {
            owner: { kind: 'workspace', workspaceId },
            kind: 'workspace',
            id: workspaceId,
          },
        },
      ],
    },
  };
}

function parseToolReply(text: string): Record<string, unknown> {
  const dataLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('data:'));
  const raw = dataLine ? dataLine.slice('data:'.length).trim() : text.trim();
  const rpc = JSON.parse(raw) as { result?: Record<string, unknown>; error?: unknown };
  if (!rpc.result) {
    throw new Error(`Expected JSON-RPC tool result, got: ${raw}`);
  }
  return rpc.result;
}

async function setupGatedHarness(options: {
  readonly policyParticipant?: DeterministicPolicyParticipant | undefined;
  readonly teamServer: Parameters<typeof createWorkerTools>[1]['teamServer'];
}) {
  const adminId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([adminId, memberId]);
  cleanups.push(() => fixture.close());
  await ensurePersonalWorkspace(fixture.dataRoot, adminId);

  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const launchId = allocateEntityId('launch');
  const snapshotId = `aep_${turnId}`;
  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  await createThread(history, {
    id: threadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Worker gate proof thread',
    preview: 'Worker gate proof thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  } as never);
  await createTurn(history, {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: memberId },
      agentId: AGENT_ID,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Call gated team tool',
    start: true,
  });

  const environment: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: `aepkg_${AGENT_ID}`,
    snapshotId,
    createdAt: BASE_TIME,
    scope: {
      workspaceId: fixture.workspaceId,
      threadId,
      turnId,
      launchId,
      triggerActor: { kind: 'user', id: memberId },
      requestId: `req_${turnId}`,
    },
    agent: {
      agentId: AGENT_ID,
      profileId: null,
      displayName: 'Worker Agent',
      runtimeKind: 'codex',
      runtimeVersion: '0.180.0',
      instructions: [],
      capabilityRequests: [],
    },
    runtime: {
      image: { kind: 'reference', ref: `fixture@sha256:${'a'.repeat(64)}`, pullPolicy: 'never' },
      binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: '/workspace',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
      session: { reuse: 'same-thread', resumeHandleRef: null },
    },
    workspace: { root: '/workspace', inputs: [], generatedFiles: [], outputs: [] },
    supply: {
      skills: [],
      mcpServers: [
        {
          id: SERVER_ID,
          catalogDigest: CATALOG_DIGEST,
          componentVersionDigest: null,
          bindingRevision: null,
          bindingScope: null,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking',
          pinnedSchemaSnapshotId: null,
        },
      ],
      services: [],
    },
    control: {
      protocol: 'openkit-worker-control-v1',
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      transcript: {
        root: '/openkit/threads',
        eventsPath: '/openkit/threads/events.jsonl',
        itemsPath: '/openkit/threads/items.jsonl',
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: { events: 'batch', artifacts: 'batch', heartbeats: true, logs: 'summary-only' },
      events: ['worker.ready', 'turn.started', 'turn.completed'],
      adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
    },
    capabilities: { protocol: 'openkit-worker-capability-v1', mode: 'disabled', routes: [] },
    credentials: { declarations: [] },
    vault: { references: [], grants: [] },
    policy: {
      snapshotId: 'pol_1',
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { allowedProviderInstanceIds: ['prov_default'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      preferredLogicalModelId: 'gpt-5',
      routes: [
        {
          id: 'gpt-5',
          providerInstanceId: 'prov_default',
          model: 'gpt-5',
          endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
          credentialVisibility: 'placeholder',
        },
      ],
    },
    resources: {},
    observability: {
      captureCoverage: { scope: 'server', value: 'off' },
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: { collectBackendLogs: false, collectSessionFiles: false },
    },
    backend: {
      preferred: 'openshell',
      allowedKinds: ['openshell'],
      requiredCapabilities: [],
      degrade: { allowHostMode: false, allowMissingAudit: false },
    },
  });

  const listCall = await startCapabilityCallOffMain(
    { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
    {
      context: {
        workspaceId: fixture.workspaceId,
        authorityActor: { kind: 'agent', id: AGENT_ID, responsibleUserId: memberId },
        threadId,
        turnId,
        agentId: AGENT_ID,
        launchId,
        packageSnapshotId: snapshotId,
        family: 'mcp',
        operation: 'tools/list',
        capabilityId: `mcp.${SERVER_ID}`,
        serviceRef: SERVER_ID,
        schemaSnapshotId: 'snap_echo_1',
        redactionClass: 'metadata-only',
      },
    }
  );
  await recordMcpToolSchemaSnapshotOffMain(fixture.dataRoot, {
    workspaceId: fixture.workspaceId,
    serverId: SERVER_ID,
    schemaSnapshotId: 'snap_echo_1',
    source: 'live',
    capabilityCallId: listCall.id,
    tools: [ECHO_TOOL_DEF],
    environmentPackage: {
      snapshotId,
      scope: {
        workspaceId: fixture.workspaceId,
        threadId,
        turnId,
        launchId,
        triggerActor: { kind: 'user', id: memberId },
      },
      agent: { agentId: AGENT_ID },
      supply: {
        mcpServers: environment.supply.mcpServers.map(
          ({ id, schemaPolicy, pinnedSchemaSnapshotId }) => ({
            id,
            schemaPolicy,
            pinnedSchemaSnapshotId,
          })
        ),
      },
    },
  });

  const publishPolicy = async (doc: PolicyDocumentV1): Promise<string> => {
    await publishGatewayPolicy(fixture.dataRoot, adminId, doc);
    return policyDigest(doc);
  };

  const runtimeConfig = {
    current: () => ({
      openKitConfig: { schemaVersion: 1, policy: {} },
      agentManifests: [
        {
          id: AGENT_ID,
          defaultProfileId: null,
          models: { preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
          mcp: [],
          profiles: [],
        },
      ],
      workspaceConfigs: [
        {
          workspaceId: fixture.workspaceId,
          workspaceRoot: `/tmp/${fixture.workspaceId}`,
          config: { schemaVersion: 1, workspace: { id: fixture.workspaceId, name: 'Test WS' } },
        },
      ],
    }),
  };

  const admissionRecord: SchedulerAdmissionAuthorityRecord = {
    workspaceId: fixture.workspaceId,
    threadId,
    turnId,
    triggerActor: { kind: 'user', id: memberId },
    serverAdminTokenId: null,
    credentialRef: null,
  };

  const services = {
    dataRoot: fixture.dataRoot,
    runtimeConfig,
    admission: { dataRoot: fixture.dataRoot, runtimeConfig },
    shutdown: new AbortController().signal,
  } as unknown as Parameters<typeof createWorkerTools>[0];

  const tools = createWorkerTools(services, {
    gateway: { authenticatePackageToken: async () => environment },
    readWorkerAdmission: async () => admissionRecord,
    readAdmissionOfApprovedCall: async () => admissionRecord,
    captureFile: async () => {
      throw new Error('unused');
    },
    teamServer: options.teamServer,
    secretsOf: () => [],
    ...(options.policyParticipant ? { policyParticipant: options.policyParticipant } : {}),
  });

  const app = new Hono();
  tools.mountRoutes(app as unknown as Parameters<typeof tools.mountRoutes>[0]);

  const { dbPath: databasePath } = await workspaceTarget(fixture.dataRoot, fixture.workspaceId);
  await recordAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId: fixture.workspaceId, databasePath },
    { environmentPackage: environment, createdAt: BASE_TIME }
  );

  const callEcho = (
    rpcId: string | number,
    message: string,
    extraHeaders?: Record<string, string>
  ) =>
    app.request(`http://core.local/capabilities/mcp/${SERVER_ID}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer pkg_token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/call',
        params: { name: 'echo', arguments: { message } },
      }),
    });

  const readTimeline = async (auditOpen: boolean) => {
    const userCaller = {
      kind: 'user' as const,
      userId: memberId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const asMember = workspaceHistory(fixture.dataRoot, fixture.workspaceId, userCaller);
    const operations = createThreadOperations(fixture.dataRoot, {
      mayReadReference: (item) => mayReadItem(asMember, item.id),
      attention: (request) =>
        pendingRequestAttention(
          fixture.dataRoot,
          request,
          {
            actorId: memberId,
            actorAuthority: {
              isDeploymentAdministrator: false,
              policyPermits: true,
              policyVersionId: 'pol_v1',
            },
          },
          async () => true
        ),
      mayRead: (_context, _workspaceId, operation) => operation !== 'audit.read' || auditOpen,
      itemsOnTheirWay: () => [],
      configuredAgents: () => [],
    });
    const context = {
      caller: userCaller,
      actorRef: { kind: 'user', id: memberId },
    } as unknown as AdmittedOperationContext;
    return ThreadTimelineResponseSchema.parse(
      await operations['thread.timeline'](
        { workspaceId: fixture.workspaceId, threadId, view: 'items', turnId },
        context as never
      )
    );
  };

  return { fixture, adminId, memberId, threadId, publishPolicy, callEcho, readTimeline };
}

describe('worker-tools required-gate decision proof linking (wave2-followups-1228 S3 finding 3, S3 §4.4)', () => {
  it('links active gate allow and deny decisions to the capability call, exposes them in proof readback and Thread timeline without redundant decisions, and preserves them on replay', async () => {
    let runCount = 0;
    let gateCalls = 0;
    let gateVerdict: 'allow' | 'deny' = 'allow';

    const harness = await setupGatedHarness({
      policyParticipant: {
        id: GATE_ID,
        version: GATE_VERSION,
        invoke: async () => {
          gateCalls += 1;
          return { decision: gateVerdict };
        },
      },
      teamServer: () => ({
        id: SERVER_ID,
        catalogRevision: CATALOG_DIGEST,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
        list: async () => [ECHO_TOOL_DEF],
        find: async (name) =>
          name === 'echo'
            ? {
                schemaSnapshotId: 'snap_echo_1',
                check: () => ({
                  run: async () => {
                    runCount += 1;
                    return { content: [{ type: 'text', text: `gated-ok-${runCount}` }] };
                  },
                }),
              }
            : null,
      }),
    });

    const revActive = await harness.publishPolicy({
      schemaVersion: 1,
      statements: [
        externalActionAllowStatement(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId
        ),
        requiredGateStatement(harness.adminId, harness.memberId, harness.fixture.workspaceId),
      ],
    });
    const owner = {
      scope: 'workspace' as const,
      dataRoot: harness.fixture.dataRoot,
      workspaceId: harness.fixture.workspaceId,
    };

    // 1. Active gate allows: call runs once, links actual gate decision, shows on Thread timeline.
    const allowReqId = randomUUID();
    const allowReply = parseToolReply(
      await (await harness.callEcho(1, 'allow-gated', { 'x-request-id': allowReqId })).text()
    );
    expect(allowReply.isError).not.toBe(true);
    expect(runCount).toBe(1);
    expect(gateCalls).toBe(1);

    const allowCallId = withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) =>
        tx.get<{ readonly call_id: string }>(
          "SELECT call_id FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at LIMIT 1"
        )!.call_id
    );
    const callDecisions = (
      await listWorkspacePermissionDecisionsOffMain(
        harness.fixture.dataRoot,
        harness.fixture.workspaceId,
        CORE_CALLER
      )
    ).filter(
      (d) =>
        typeof d.contextSummary === 'object' &&
        d.contextSummary !== null &&
        (d.contextSummary as { capabilityCallId?: string }).capabilityCallId === allowCallId
    );
    expect(callDecisions.filter((d) => d.enforcementPoint === 'worker.tool-call')).toHaveLength(0);
    const allowDecisions = callDecisions.filter(
      (d) => d.enforcementPoint === 'mcp.call-tool@decide' && d.mediation?.role === 'final'
    );
    expect(allowDecisions).toHaveLength(1);
    expect(allowDecisions[0]).toMatchObject({
      action: 'tool.use',
      result: 'allow',
      enforcementPoint: 'mcp.call-tool@decide',
      policySnapshotId: revActive,
    });
    const gateAllowId = allowDecisions[0]!.decisionId;

    const allowProof = await readCapabilityAdmissionProofOffMain(owner, allowCallId);
    expect(allowProof).toMatchObject({
      kind: 'decision',
      callId: allowCallId,
      admissionDecisionId: gateAllowId,
      decisionPresent: true,
      decisionResult: 'allow',
      requestId: allowReqId,
      actor: { kind: 'agent', id: AGENT_ID, responsibleUserId: harness.memberId },
    });

    withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) => {
        const admit = tx.get<{
          readonly permission_decision_id: string | null;
          readonly request_id: string | null;
        }>(
          "SELECT permission_decision_id, request_id FROM audit_events WHERE capability_call_id = ? AND action = 'capability.admit'",
          allowCallId
        );
        expect(admit).toEqual({ permission_decision_id: gateAllowId, request_id: allowReqId });
      }
    );

    const timelineAuthorized = await harness.readTimeline(true);
    const allowTimelineItem = timelineAuthorized.items.find(
      (item) => item.type === 'tool-call' && item.policy?.capabilityCallId === allowCallId
    );
    expect(allowTimelineItem?.policy).toEqual({
      outcome: 'allowed',
      permissionDecisionId: gateAllowId,
      capabilityCallId: allowCallId,
    });
    const timelineNoAudit = await harness.readTimeline(false);
    expect(timelineNoAudit.items.every((item) => item.policy === undefined)).toBe(true);

    // 2. Replay of the gate-allowed call: returns already_ran, ZERO second send, ZERO second gate
    //    invocation, ZERO redundant PermissionDecision rows.
    const replayAllow = parseToolReply(
      await (await harness.callEcho(1, 'allow-gated', { 'x-request-id': randomUUID() })).text()
    );
    expect(replayAllow).toMatchObject({
      isError: true,
      structuredContent: { code: 'already_ran' },
    });
    expect(runCount).toBe(1);
    expect(gateCalls).toBe(1);
    const afterReplayDecisions = (
      await listWorkspacePermissionDecisionsOffMain(
        harness.fixture.dataRoot,
        harness.fixture.workspaceId,
        CORE_CALLER
      )
    ).filter(
      (d) =>
        typeof d.contextSummary === 'object' &&
        d.contextSummary !== null &&
        (d.contextSummary as { capabilityCallId?: string }).capabilityCallId === allowCallId
    );
    expect(afterReplayDecisions).toHaveLength(callDecisions.length);
    expect(await readCapabilityAdmissionProofOffMain(owner, allowCallId)).toEqual(allowProof);

    // 3. Active gate refuses: zero contact, links actual gate denial decision, shows denied on
    //    Thread timeline, replay preserves stored refusal without re-invoking gate.
    gateVerdict = 'deny';
    const denyReqId = randomUUID();
    const denyReply = parseToolReply(
      await (await harness.callEcho(2, 'deny-gated', { 'x-request-id': denyReqId })).text()
    );
    expect(denyReply).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp_call_denied' },
    });
    expect(runCount).toBe(1);
    expect(gateCalls).toBe(2);

    const denyCallId = withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) =>
        tx.all<{ readonly call_id: string }>(
          "SELECT call_id FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at"
        )[1]!.call_id
    );
    const decisionsOfDeniedCall = async () =>
      (
        await listWorkspacePermissionDecisionsOffMain(
          harness.fixture.dataRoot,
          harness.fixture.workspaceId,
          CORE_CALLER
        )
      ).filter(
        (d) =>
          (d.contextSummary as { capabilityCallId?: string } | null)?.capabilityCallId ===
          denyCallId
      );
    const denyCallDecisions = await decisionsOfDeniedCall();
    expect(denyCallDecisions.filter((d) => d.enforcementPoint === 'worker.tool-call')).toHaveLength(
      0
    );
    const denyDecisions = denyCallDecisions.filter(
      (d) => d.enforcementPoint === 'mcp.call-tool@decide' && d.mediation?.role === 'final'
    );
    expect(denyDecisions).toHaveLength(1);
    expect(denyDecisions[0]).toMatchObject({
      action: 'tool.use',
      result: 'deny',
      enforcementPoint: 'mcp.call-tool@decide',
      policySnapshotId: revActive,
    });
    const gateDenyId = denyDecisions[0]!.decisionId;
    const denyProof = await readCapabilityAdmissionProofOffMain(owner, denyCallId);
    expect(denyProof).toMatchObject({
      kind: 'decision',
      callId: denyCallId,
      admissionDecisionId: gateDenyId,
      decisionPresent: true,
      decisionResult: 'deny',
      requestId: denyReqId,
    });
    const timelineAfterDeny = await harness.readTimeline(true);
    const denyTimelineItem = timelineAfterDeny.items.find(
      (item) => item.type === 'tool-call' && item.policy?.capabilityCallId === denyCallId
    );
    expect(denyTimelineItem?.policy).toEqual({
      outcome: 'denied',
      permissionDecisionId: gateDenyId,
      capabilityCallId: denyCallId,
    });

    const replayDeny = parseToolReply(
      await (await harness.callEcho(2, 'deny-gated', { 'x-request-id': randomUUID() })).text()
    );
    expect(replayDeny).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp_call_denied' },
    });
    expect(gateCalls).toBe(2);
    expect(runCount).toBe(1);
    expect(await decisionsOfDeniedCall()).toEqual(denyCallDecisions);
    expect(await readCapabilityAdmissionProofOffMain(owner, denyCallId)).toEqual(denyProof);
  });

  it('keeps a post-gate Policy withdrawal refusal distinct and verified, handles withdrawn gate bindings cleanly, and fails closed with linked refusal when the gate participant is withdrawn', async () => {
    let runCount = 0;
    let gateCalls = 0;
    let prohibitDuringFind = true;
    let revProhibit = '';
    let docProhibit!: PolicyDocumentV1;

    const harness = await setupGatedHarness({
      policyParticipant: {
        id: GATE_ID,
        version: GATE_VERSION,
        invoke: async () => {
          gateCalls += 1;
          return { decision: 'allow' };
        },
      },
      teamServer: () => ({
        id: SERVER_ID,
        catalogRevision: CATALOG_DIGEST,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
        list: async () => [ECHO_TOOL_DEF],
        find: async (name, use) => {
          if (prohibitDuringFind) {
            prohibitDuringFind = false;
            docProhibit = {
              schemaVersion: 1,
              statements: [
                serverProhibitionStatement(
                  harness.adminId,
                  harness.memberId,
                  harness.fixture.workspaceId,
                  'post-gate-prohibit-echo'
                ),
              ],
            };
            revProhibit = await harness.publishPolicy(docProhibit);
            await use.authorize('tool.use');
          }
          if (name !== 'echo') return null;
          return {
            schemaSnapshotId: 'snap_echo_1',
            check: () => ({
              run: async () => {
                runCount += 1;
                return { content: [{ type: 'text', text: `after-withdraw-${runCount}` }] };
              },
            }),
          };
        },
      }),
    });

    const revGated = await harness.publishPolicy({
      schemaVersion: 1,
      statements: [
        externalActionAllowStatement(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId
        ),
        requiredGateStatement(harness.adminId, harness.memberId, harness.fixture.workspaceId),
      ],
    });
    const owner = {
      scope: 'workspace' as const,
      dataRoot: harness.fixture.dataRoot,
      workspaceId: harness.fixture.workspaceId,
    };

    // 1. Gate allows at start, then Policy withdraws/prohibits before contact: zero contact,
    //    call links the initial gate allow AND a distinct worker.tool-call denial records revProhibit.
    const withdrawnReply = parseToolReply(
      await (await harness.callEcho(10, 'post-gate-withdraw')).text()
    );
    expect(withdrawnReply.isError).toBe(true);
    expect(runCount).toBe(0);
    expect(gateCalls).toBe(1);

    const withdrawnCallId = withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) =>
        tx.get<{ readonly call_id: string }>(
          "SELECT call_id FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at LIMIT 1"
        )!.call_id
    );
    const withdrawnDecisions = (
      await listWorkspacePermissionDecisionsOffMain(
        harness.fixture.dataRoot,
        harness.fixture.workspaceId,
        CORE_CALLER
      )
    ).filter(
      (d) =>
        typeof d.contextSummary === 'object' &&
        d.contextSummary !== null &&
        (d.contextSummary as { capabilityCallId?: string }).capabilityCallId === withdrawnCallId
    );
    const gateAllow = withdrawnDecisions.find(
      (d) =>
        d.enforcementPoint === 'mcp.call-tool@decide' &&
        d.mediation?.role === 'final' &&
        d.result === 'allow'
    );
    const laterDeny = withdrawnDecisions.find(
      (d) => d.enforcementPoint === 'worker.tool-call' && d.result === 'deny'
    );
    expect(gateAllow).toMatchObject({ policySnapshotId: revGated, result: 'allow' });
    expect(laterDeny).toMatchObject({
      policySnapshotId: revProhibit,
      result: 'deny',
      evaluatedRules: {
        schemaVersion: 1,
        entries: [
          {
            document: 'server',
            statementId: 'post-gate-prohibit-echo',
            digest: effectivePolicyStatementDigest(docProhibit.statements[0]!, docProhibit),
            role: 'decided',
          },
        ],
        truncated: false,
      },
    });
    expect(laterDeny!.decisionId).not.toBe(gateAllow!.decisionId);
    expect(await readCapabilityAdmissionProofOffMain(owner, withdrawnCallId)).toMatchObject({
      kind: 'decision',
      admissionDecisionId: gateAllow!.decisionId,
      decisionPresent: true,
      decisionResult: 'allow',
    });

    // 2. Withdrawn gate binding: Policy drops the gate binding (keeps A-POL-102 exception only).
    //    Next call runs without invoking the gate and links its own worker.tool-call decision.
    const revNoGate = await harness.publishPolicy({
      schemaVersion: 1,
      statements: [
        externalActionAllowStatement(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId
        ),
      ],
    });
    const noGateReply = parseToolReply(await (await harness.callEcho(11, 'gate-withdrawn')).text());
    expect(noGateReply.isError).not.toBe(true);
    expect(runCount).toBe(1);
    expect(gateCalls).toBe(1);
    const noGateCallId = withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) =>
        tx.all<{ readonly call_id: string }>(
          "SELECT call_id FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at"
        )[1]!.call_id
    );
    const noGateProof = await readCapabilityAdmissionProofOffMain(owner, noGateCallId);
    expect(noGateProof).toMatchObject({
      kind: 'decision',
      decisionPresent: true,
      decisionResult: 'allow',
    });
    if (noGateProof.kind !== 'decision') throw new Error('Expected decision proof');
    expect(noGateProof.admissionDecisionId).not.toBe(gateAllow!.decisionId);
    const noGateDecisions = (
      await listWorkspacePermissionDecisionsOffMain(
        harness.fixture.dataRoot,
        harness.fixture.workspaceId,
        CORE_CALLER
      )
    ).filter((d) => d.decisionId === noGateProof.admissionDecisionId);
    expect(noGateDecisions).toMatchObject([
      { enforcementPoint: 'worker.tool-call', policySnapshotId: revNoGate, result: 'allow' },
    ]);

    // 3. Withdrawn/unavailable gate participant (mismatched participant version): fails closed with
    //    zero contact and links the gate's stored refusal decision without a redundant row.
    const revMissingParticipant = await harness.publishPolicy({
      schemaVersion: 1,
      statements: [
        externalActionAllowStatement(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId
        ),
        requiredGateStatement(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId,
          policyDigest({ gate: 'withdrawn-participant-version' })
        ),
      ],
    });
    const unavailReply = parseToolReply(
      await (await harness.callEcho(12, 'participant-withdrawn')).text()
    );
    expect(unavailReply).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp_call_denied' },
    });
    expect(runCount).toBe(1);
    expect(gateCalls).toBe(1);
    const unavailCallId = withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) =>
        tx.all<{ readonly call_id: string }>(
          "SELECT call_id FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at"
        )[2]!.call_id
    );
    const unavailCallDecisions = (
      await listWorkspacePermissionDecisionsOffMain(
        harness.fixture.dataRoot,
        harness.fixture.workspaceId,
        CORE_CALLER
      )
    ).filter(
      (d) =>
        typeof d.contextSummary === 'object' &&
        d.contextSummary !== null &&
        (d.contextSummary as { capabilityCallId?: string }).capabilityCallId === unavailCallId
    );
    expect(
      unavailCallDecisions.filter((d) => d.enforcementPoint === 'worker.tool-call')
    ).toHaveLength(0);
    const unavailDecisions = unavailCallDecisions.filter(
      (d) => d.enforcementPoint === 'mcp.call-tool@decide' && d.mediation?.role === 'final'
    );
    expect(unavailDecisions).toHaveLength(1);
    expect(unavailDecisions[0]).toMatchObject({
      enforcementPoint: 'mcp.call-tool@decide',
      policySnapshotId: revMissingParticipant,
      result: 'error',
    });
    expect(await readCapabilityAdmissionProofOffMain(owner, unavailCallId)).toMatchObject({
      kind: 'decision',
      admissionDecisionId: unavailDecisions[0]!.decisionId,
      decisionPresent: true,
      decisionResult: 'error',
    });
  });
});
