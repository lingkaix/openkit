import { randomUUID } from 'node:crypto';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { GateRecord } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import { compileServerPolicy, registerLoadedServerPolicy } from '../policy/admitted-document.js';
import {
  listWorkspacePermissionDecisionsOffMain,
  recordProductPermissionDecision,
} from '../policy/permission-decisions.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { recordAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import { createWorkerTools } from './worker-tools.js';

const BASE_TIME = '2026-12-26T00:00:00.000Z';
const SERVER_ID = 'team-echo';
const AGENT_ID = 'worker-agent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeServerProhibitionDoc(
  adminId: string,
  userId: string,
  workspaceId: string,
  statementId: string,
  action: 'tool.use' | 'workspace.write' = 'tool.use'
): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: [
      {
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
          actions: [action],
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
      },
    ],
  };
}

function makeToolApprovalDoc(
  adminId: string,
  userId: string,
  workspaceId: string,
  statementId: string
): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: [
      {
        id: statementId,
        kind: 'permission',
        state: 'active',
        effect: 'require_approval',
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: BASE_TIME,
        grant: { kind: 'ordinary' },
        lifetime: {
          anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
        },
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['tool.use'],
          resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER_ID, toolName: 'echo' }],
        },
      },
    ],
  };
}

async function admitServerPolicyInCore(
  dataRoot: string,
  document: PolicyDocumentV1,
  adminId: string
): Promise<string> {
  const revision = policyDigest(document);
  await recordProductPermissionDecision({
    coreDb: { dataRoot },
    decisionId: allocateEntityId('pd'),
    ownerScope: 'server',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: revision,
    subjectSummary: { principal: { kind: 'human', id: adminId }, responsibleHumanId: adminId },
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy', policyRevision: revision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'granted',
    enforcementPoint: 'policy.write@decide',
    now: new Date(BASE_TIME),
  });
  return revision;
}

async function setupWorkerToolHarness(
  initialPolicy: PolicyDocumentV1,
  teamServerFactory: Parameters<typeof createWorkerTools>[1]['teamServer']
) {
  const adminId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([adminId, memberId]);
  cleanups.push(() => fixture.close());

  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const launchId = allocateEntityId('launch');
  const snapshotId = `aep_${turnId}`;
  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  await createThread(history, {
    id: threadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Worker decision revision thread',
    preview: 'Worker decision revision thread',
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
    preview: 'Call team tool',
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
      runtimeVersion: '0.169.0',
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
          catalogDigest: `sha256:${'c'.repeat(64)}`,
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

  let currentDoc: PolicyDocumentV1 = initialPolicy;
  let currentCompiled = compileServerPolicy(currentDoc);
  const unregister = registerLoadedServerPolicy(fixture.dataRoot, () => currentCompiled);
  cleanups.push(async () => unregister());

  const setPolicy = async (doc: PolicyDocumentV1): Promise<string> => {
    const rev = await admitServerPolicyInCore(fixture.dataRoot, doc, adminId);
    currentDoc = doc;
    currentCompiled = compileServerPolicy(doc);
    return rev;
  };
  const initialRevision = await setPolicy(initialPolicy);

  const runtimeConfig = {
    current: () => ({
      openKitConfig: { schemaVersion: 1, policy: { mediation: currentDoc } },
      compiledServerPolicy: currentCompiled,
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
    gateway: {
      authenticatePackageToken: async () => environment,
    },
    readWorkerAdmission: async () => admissionRecord,
    readAdmissionOfApprovedCall: async () => admissionRecord,
    captureFile: async () => {
      throw new Error('unused');
    },
    teamServer: teamServerFactory,
    secretsOf: () => [],
  });

  const app = new Hono();
  tools.mountRoutes(app as unknown as Parameters<typeof tools.mountRoutes>[0]);

  const callEcho = (rpcId: number) =>
    app.request(`http://core.local/capabilities/mcp/${SERVER_ID}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer pkg_token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/call',
        params: { name: 'echo', arguments: { message: 'hello' } },
      }),
    });

  const { dbPath: databasePath } = await workspaceTarget(fixture.dataRoot, fixture.workspaceId);
  await recordAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId: fixture.workspaceId, databasePath },
    { environmentPackage: environment, createdAt: BASE_TIME }
  );

  const runApprovedEcho = () => {
    const requestId = `req_${randomUUID()}`;
    const request: GateRecord = {
      requestId,
      workspaceId: fixture.workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      agentId: AGENT_ID,
      launchId,
      responsibleUserId: memberId,
      state: 'resolved',
      resolution: 'granted',
      decidingActorKind: 'user',
      decidingActorId: memberId,
      decidingActorContext: null,
      decidedAt: BASE_TIME,
      answerMap: null,
      ending: null,
      invalidatingEvent: null,
      endingActorKind: null,
      endingActorId: null,
      endedAt: null,
      serverId: SERVER_ID,
      catalogRevision: 'rev-1',
      schemaSnapshotId: 'snap_1',
      toolName: 'echo',
      canonicalArgumentsJson: JSON.stringify({ message: 'hello' }),
      argumentsDigest: `sha256:${'d'.repeat(64)}`,
      packageDigest: snapshotId,
      policyDecisionId: null,
      approvalKind: 'permission',
      title: 'Approve echo',
      description: 'Approve echo call',
      questions: null,
      governedIntent: null,
      expiresAt: null,
      claim: 'claimed',
      executionCallId: allocateEntityId('cap'),
      disposition: null,
      dispositionReason: null,
      delivery: 'undelivered',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    };
    return tools.capturedCall(request);
  };

  return {
    fixture,
    adminId,
    memberId,
    initialRevision,
    setPolicy,
    callEcho,
    runApprovedEcho,
  };
}

describe('worker-tools per-evaluation Policy revision and rule attribution (REVIEW Point 3)', () => {
  it('records revision B and B rules together when Policy changes from A to B between start and pre-contact refusal', async () => {
    const emptyDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    let revB = '';
    let docB!: PolicyDocumentV1;

    const harness = await setupWorkerToolHarness(emptyDoc, () => ({
      id: SERVER_ID,
      catalogRevision: 'rev-1',
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }],
      find: async (name, use) =>
        name === 'echo'
          ? {
              schemaSnapshotId: 'snap_1',
              check: () => ({
                run: async () => {
                  docB = makeServerProhibitionDoc(
                    harness.adminId,
                    harness.memberId,
                    harness.fixture.workspaceId,
                    'late-block-tool',
                    'tool.use'
                  );
                  revB = await harness.setPolicy(docB);
                  await use.authorize('tool.use');
                  return { ok: true };
                },
              }),
            }
          : null,
    }));
    const revA = harness.initialRevision;
    const response = await harness.callEcho(1);
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain('isError');

    const decisions = await listWorkspacePermissionDecisionsOffMain(
      harness.fixture.dataRoot,
      harness.fixture.workspaceId,
      CORE_CALLER
    );
    const allowRow = decisions.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'allow'
    );
    const denyRow = decisions.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(allowRow?.policySnapshotId).toBe(revA);
    expect(revB).not.toBe(revA);
    expect(denyRow?.policySnapshotId).toBe(revB);
    expect(denyRow?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'late-block-tool',
          digest: effectivePolicyStatementDigest(docB.statements[0]!, docB),
          role: 'decided',
        },
      ],
      truncated: false,
    });
  });

  it('keeps revision B with B rules on a discovery refusal even when re-admission succeeds under C', async () => {
    const emptyDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    let revB = '';
    let revC = '';
    let docB!: PolicyDocumentV1;
    let docC!: PolicyDocumentV1;

    // Discovery refusal under B followed by rollback to C (allows): stored denial keeps B's revision and B's rule.
    const harnessKeepB = await setupWorkerToolHarness(emptyDoc, () => ({
      id: SERVER_ID,
      catalogRevision: 'rev-1',
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }],
      find: async (_name, use) => {
        docB = makeServerProhibitionDoc(
          harnessKeepB.adminId,
          harnessKeepB.memberId,
          harnessKeepB.fixture.workspaceId,
          'find-block-tool',
          'tool.use'
        );
        docC = makeServerProhibitionDoc(
          harnessKeepB.adminId,
          harnessKeepB.memberId,
          harnessKeepB.fixture.workspaceId,
          'unrelated-write-only',
          'workspace.write'
        );
        revB = await harnessKeepB.setPolicy(docB);
        try {
          await use.authorize('tool.use');
        } catch (error) {
          // Policy moves to C (which allows tool.use) before check()'s catch calls admit() again.
          revC = await harnessKeepB.setPolicy(docC);
          throw error;
        }
        return null;
      },
    }));

    const resKeepB = await harnessKeepB.callEcho(2);
    expect(resKeepB.status).toBe(200);
    const keepBRows = await listWorkspacePermissionDecisionsOffMain(
      harnessKeepB.fixture.dataRoot,
      harnessKeepB.fixture.workspaceId,
      CORE_CALLER
    );
    const keepBDeny = keepBRows.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(revC).not.toBe(revB);
    expect(keepBDeny?.policySnapshotId).toBe(revB);
    expect(keepBDeny?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'find-block-tool',
          digest: effectivePolicyStatementDigest(docB.statements[0]!, docB),
          role: 'decided',
        },
      ],
      truncated: false,
    });
  });

  it('lets a fresh refusal under C supersede an earlier discovery refusal under B', async () => {
    const emptyDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    let freshRevC = '';
    let freshDocC!: PolicyDocumentV1;
    const harnessSupersede = await setupWorkerToolHarness(emptyDoc, () => ({
      id: SERVER_ID,
      catalogRevision: 'rev-1',
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }],
      find: async (_name, use) => {
        const earlyDocB = makeServerProhibitionDoc(
          harnessSupersede.adminId,
          harnessSupersede.memberId,
          harnessSupersede.fixture.workspaceId,
          'early-block-tool',
          'tool.use'
        );
        freshDocC = makeServerProhibitionDoc(
          harnessSupersede.adminId,
          harnessSupersede.memberId,
          harnessSupersede.fixture.workspaceId,
          'fresh-block-tool',
          'tool.use'
        );
        await harnessSupersede.setPolicy(earlyDocB);
        try {
          await use.authorize('tool.use');
        } catch (error) {
          freshRevC = await harnessSupersede.setPolicy(freshDocC);
          throw error;
        }
        return null;
      },
    }));

    const resSupersede = await harnessSupersede.callEcho(3);
    expect(resSupersede.status).toBe(200);
    const supersedeRows = await listWorkspacePermissionDecisionsOffMain(
      harnessSupersede.fixture.dataRoot,
      harnessSupersede.fixture.workspaceId,
      CORE_CALLER
    );
    const supersedeDeny = supersedeRows.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(supersedeDeny?.policySnapshotId).toBe(freshRevC);
    expect(supersedeDeny?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'fresh-block-tool',
          digest: effectivePolicyStatementDigest(freshDocC.statements[0]!, freshDocC),
          role: 'decided',
        },
      ],
      truncated: false,
    });
  });

  it('keeps revision C and C rules on an approved call when Tool discovery fails outside Policy', async () => {
    const emptyDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    let revC = '';
    let docC!: PolicyDocumentV1;
    const harness = await setupWorkerToolHarness(emptyDoc, () => ({
      id: SERVER_ID,
      catalogRevision: 'rev-1',
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }],
      find: async () => {
        docC = makeToolApprovalDoc(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId,
          'approve-echo-discovery-outage'
        );
        revC = await harness.setPolicy(docC);
        throw new OperationError('mcp_server_unavailable', 'Tool server unreachable.', 503);
      },
    }));

    const outcome = await harness.runApprovedEcho();
    expect(outcome.disposition).toBe('execution-error');
    const rows = await listWorkspacePermissionDecisionsOffMain(
      harness.fixture.dataRoot,
      harness.fixture.workspaceId,
      CORE_CALLER
    );
    const approvalRow = rows.find((row) => row.enforcementPoint === 'approval.respond');
    expect(approvalRow?.policySnapshotId).toBe(revC);
    expect(approvalRow?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'approve-echo-discovery-outage',
          digest: effectivePolicyStatementDigest(docC.statements[0]!, docC),
          role: 'matched',
        },
      ],
      truncated: false,
    });
  });

  it('keeps revision C and C rules on an approved call when Tool input validation fails outside Policy', async () => {
    const emptyDoc: PolicyDocumentV1 = { schemaVersion: 1, statements: [] };
    let revC = '';
    let docC!: PolicyDocumentV1;
    const harness = await setupWorkerToolHarness(emptyDoc, () => ({
      id: SERVER_ID,
      catalogRevision: 'rev-1',
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }],
      find: async (name) => {
        docC = makeToolApprovalDoc(
          harness.adminId,
          harness.memberId,
          harness.fixture.workspaceId,
          'approve-echo-bad-input'
        );
        revC = await harness.setPolicy(docC);
        return name === 'echo'
          ? {
              schemaSnapshotId: 'snap_1',
              check: () => {
                throw new OperationError('invalid_arguments', 'Bad tool arguments.', 400);
              },
            }
          : null;
      },
    }));

    const outcome = await harness.runApprovedEcho();
    expect(outcome.disposition).toBe('execution-error');
    const rows = await listWorkspacePermissionDecisionsOffMain(
      harness.fixture.dataRoot,
      harness.fixture.workspaceId,
      CORE_CALLER
    );
    const approvalRow = rows.find((row) => row.enforcementPoint === 'approval.respond');
    expect(approvalRow?.policySnapshotId).toBe(revC);
    expect(approvalRow?.evaluatedRules).toEqual({
      schemaVersion: 1,
      entries: [
        {
          document: 'server',
          statementId: 'approve-echo-bad-input',
          digest: effectivePolicyStatementDigest(docC.statements[0]!, docC),
          role: 'matched',
        },
      ],
      truncated: false,
    });
  });
});
