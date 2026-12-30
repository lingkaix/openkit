import { randomUUID } from 'node:crypto';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, deriveEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import {
  effectivePolicyStatementDigest,
  policyDigest,
  sha256CanonicalJson,
} from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAdminRecoveryOffMain } from '../auth/identity-storage.js';
import {
  finishCapabilityCallOffMain,
  readMcpToolSchemaSnapshotOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import { readCapabilityAdmissionProofOffMain } from '../capability/usage-ledger.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import {
  createMcpOffMain,
  readWorkspaceCatalogOffMain,
  updateMcpBindingOffMain,
} from '../catalog/supply-storage.js';
import type { GateRecord } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import { listWorkspacePermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { recordAgentEnvironmentPackageSnapshotOffMain } from './aep-snapshot-store.js';
import { readTeamToolSupply } from './team-tools.js';
import { definitionSnapshotId } from './tool-definition-review.js';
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

const echo = { name: 'echo', inputSchema: { type: 'object' as const } };
const schemaSnapshotId = definitionSnapshotId(SERVER_ID, sha256CanonicalJson([echo]));

async function arrangeEcho(
  dataRoot: string,
  workspaceId: string,
  adminId: string,
  classifiedRead: boolean
) {
  await ensurePersonalWorkspace(dataRoot, adminId);
  const now = Date.now();
  await applyAdminRecoveryOffMain(dataRoot, {
    requestId: randomUUID(),
    tokenId: allocateEntityId('tok'),
    ownerUserId: adminId,
    tokenHash: policyDigest(randomUUID()),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
  });

  const caller = {
    kind: 'user' as const,
    userId: adminId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const sender = { actor: { kind: 'user' as const, id: adminId } };
  await createMcpOffMain(dataRoot, {
    caller,
    sender,
    command: {
      workspaceId,
      requestId: randomUUID(),
      id: SERVER_ID,
      displayName: 'Team Echo',
      allowedTools: [],
      declaration: { kind: 'http', endpoint: 'https://mcp.example.test/v1' },
      expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, workspaceId, CORE_CALLER))
        .readSet,
    },
  });
  await updateMcpBindingOffMain(dataRoot, {
    caller,
    sender,
    reviewPolicy: readSupplyPolicy,
    command: {
      workspaceId,
      requestId: randomUUID(),
      mcpId: SERVER_ID,
      expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, workspaceId, CORE_CALLER))
        .readSet,
      bindingRevision: 0,
      allowedTools: ['echo'],
      enabled: true,
      schemaPolicy: 'tracking',
      timeoutMs: 10_000,
      credentialBindings: [],
      ...(classifiedRead
        ? {
            personActions: {
              tools: [{ name: 'echo', effect: 'read' as const, definition: echo }],
              credentialBindings: [],
            },
          }
        : {}),
    },
  });
  const catalog = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, CORE_CALLER, undefined, {
    confirmedTargetKinds: ['mcp'],
  });
  const binding = catalog.mcp.bindings.find((b) => b.entryId === SERVER_ID);
  expect(binding).toMatchObject({ enabled: true, allowedTools: ['echo'] });
  expect(binding?.personActions?.tools ?? []).toEqual(
    classifiedRead ? [{ name: 'echo', effect: 'read', definition: echo }] : []
  );
  const [server] = await readTeamToolSupply(
    dataRoot,
    workspaceId,
    [SERVER_ID],
    new AbortController().signal
  );
  if (!server) throw new Error('Missing team server.');
  return server;
}

async function setupWorkerToolHarness(
  initialPolicy: PolicyDocumentV1,
  teamServerFactory: Parameters<typeof createWorkerTools>[1]['teamServer'],
  classification: 'read' | 'unclassified' = 'unclassified'
) {
  const adminId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([adminId, memberId]);
  cleanups.push(() => fixture.close());

  const { dataRoot, workspaceId } = fixture;
  const server = await arrangeEcho(dataRoot, workspaceId, adminId, classification === 'read');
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
      mcpServers: [server],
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

  async function activeRevision(document: PolicyDocumentV1) {
    const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    const digest = policyDigest(document);
    expect(active).toMatchObject({
      initialized: true,
      headRevisionId: expect.any(String),
      contentDigest: digest,
      document,
    });
    return digest;
  }
  const initialRevision = await activeRevision(initialPolicy);
  const setPolicy = async (document: PolicyDocumentV1) => {
    await publishServerPolicy(dataRoot, adminId, document);
    return activeRevision(document);
  };

  const runtimeConfig = {
    current: () => ({
      openKitConfig: { schemaVersion: 1 },
      agentManifests: [
        {
          id: AGENT_ID,
          defaultProfileId: null,
          models: { preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
          mcp: [{ id: SERVER_ID }],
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

  // Like team-tools.observe, bind the definition to this Turn through its list call.
  if (classification === 'read') {
    const owner = { scope: 'workspace' as const, dataRoot, workspaceId };
    const triggerActor = environment.scope.triggerActor;
    const { id: callId } = await startCapabilityCallOffMain(owner, {
      callId: allocateEntityId('cap'),
      context: {
        workspaceId,
        authorityActor: triggerActor,
        threadId,
        turnId,
        agentId: AGENT_ID,
        launchId,
        packageSnapshotId: snapshotId,
        family: 'mcp',
        operation: 'tools/list',
        capabilityId: `mcp.${SERVER_ID}`,
        serviceRef: SERVER_ID,
        redactionClass: 'metadata-only',
      },
    });
    const { id, schemaPolicy, pinnedSchemaSnapshotId } = server;
    await recordMcpToolSchemaSnapshotOffMain(dataRoot, {
      workspaceId,
      serverId: id,
      schemaSnapshotId,
      source: 'live',
      capabilityCallId: callId,
      tools: [echo],
      environmentPackage: {
        snapshotId,
        scope: { workspaceId, threadId, turnId, launchId, triggerActor },
        agent: { agentId: AGENT_ID },
        supply: { mcpServers: [{ id, schemaPolicy, pinnedSchemaSnapshotId }] },
      },
    });
    await finishCapabilityCallOffMain(owner, { callId, status: 'succeeded', errorCode: null });
    expect(
      await readMcpToolSchemaSnapshotOffMain(dataRoot, {
        kind: 'turn',
        workspaceId,
        catalogEntryId: id,
        threadId,
        turnId,
        launchId,
        packageSnapshotId: snapshotId,
        schemaPolicy,
        pinnedSchemaSnapshotId,
      })
    ).toEqual({ schemaSnapshotId, tools: [echo] });
  }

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
      catalogRevision: server.catalogDigest,
      schemaSnapshotId,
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
    callId: (rpcId: number) =>
      deriveEntityId('cap', [
        'mcp',
        snapshotId,
        SERVER_ID,
        'tools/call',
        rpcId,
        sha256CanonicalJson({ toolName: 'echo', input: { message: 'hello' } }),
      ]),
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
    let contacts = 0;

    const harness = await setupWorkerToolHarness(
      emptyDoc,
      (_environment, supplied) => ({
        id: SERVER_ID,
        catalogRevision: supplied.catalogDigest,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({
          transport: 'http',
          health: 'ready',
          toolNames: ['echo'],
        }),
        list: async () => [echo],
        find: async (name, use) =>
          name === 'echo'
            ? {
                schemaSnapshotId,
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
                    contacts += 1;
                    return { ok: true };
                  },
                }),
              }
            : null,
      }),
      'read'
    );
    const revA = harness.initialRevision;
    const response = await harness.callEcho(1);
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain('isError');
    expect(bodyText).toMatch(/"isError"\s*:\s*true/);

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
    expect(contacts).toBe(0);
    expect(allowRow).toBeUndefined();
    expect(decisions.filter((row) => row.enforcementPoint === 'worker.tool-call')).toHaveLength(1);
    const callId = harness.callId(1);
    const proof = await readCapabilityAdmissionProofOffMain(
      {
        scope: 'workspace',
        dataRoot: harness.fixture.dataRoot,
        workspaceId: harness.fixture.workspaceId,
      },
      callId
    );
    expect(proof).toMatchObject({
      kind: 'baseline',
      callId,
      family: 'mcp',
      operation: 'tools/call',
      capabilityId: `mcp.${SERVER_ID}.echo`,
      serviceRef: SERVER_ID,
      actor: { kind: 'agent', id: AGENT_ID, responsibleUserId: harness.memberId },
      enforcementPoint: 'worker.tool-call',
      policySnapshotId: revA,
      auditEventId: expect.any(String),
    });
    expect(denyRow?.contextSummary).toMatchObject({
      capabilityCallId: callId,
      upstreamContacted: false,
    });
    expect(revB).toBe(policyDigest(docB));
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

    // Replacing B with unrelated C keeps the actual discovery refusal under B.
    const harnessKeepB = await setupWorkerToolHarness(emptyDoc, (_environment, supplied) => ({
      id: SERVER_ID,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [echo],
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
          // C removes the prohibition before re-admission. The unclassified call still needs approval.
          revC = await harnessKeepB.setPolicy(docC);
          throw error;
        }
        return null;
      },
    }));

    const resKeepB = await harnessKeepB.callEcho(2);
    expect(resKeepB.status).toBe(200);
    expect(await resKeepB.text()).toMatch(/"isError"\s*:\s*true/);
    const keepBRows = await listWorkspacePermissionDecisionsOffMain(
      harnessKeepB.fixture.dataRoot,
      harnessKeepB.fixture.workspaceId,
      CORE_CALLER
    );
    expect(keepBRows.filter((row) => row.enforcementPoint === 'worker.tool-call')).toMatchObject([
      {
        result: 'deny',
        contextSummary: { capabilityCallId: harnessKeepB.callId(2), upstreamContacted: false },
      },
    ]);
    const keepBDeny = keepBRows.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(revB).toBe(policyDigest(docB));
    expect(revC).toBe(policyDigest(docC));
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
    let earlyRevB = '';
    let freshRevC = '';
    let freshDocC!: PolicyDocumentV1;
    const harnessSupersede = await setupWorkerToolHarness(emptyDoc, (_environment, supplied) => ({
      id: SERVER_ID,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [echo],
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
        earlyRevB = await harnessSupersede.setPolicy(earlyDocB);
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
    expect(await resSupersede.text()).toMatch(/"isError"\s*:\s*true/);
    const supersedeRows = await listWorkspacePermissionDecisionsOffMain(
      harnessSupersede.fixture.dataRoot,
      harnessSupersede.fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      supersedeRows.filter((row) => row.enforcementPoint === 'worker.tool-call')
    ).toMatchObject([
      {
        result: 'deny',
        contextSummary: { capabilityCallId: harnessSupersede.callId(3), upstreamContacted: false },
      },
    ]);
    const supersedeDeny = supersedeRows.find(
      (row) => row.enforcementPoint === 'worker.tool-call' && row.result === 'deny'
    );
    expect(earlyRevB).not.toBe('');
    expect(freshRevC).toBe(policyDigest(freshDocC));
    expect(freshRevC).not.toBe(earlyRevB);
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
    const harness = await setupWorkerToolHarness(emptyDoc, (_environment, supplied) => ({
      id: SERVER_ID,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [echo],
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
    expect(revC).toBe(policyDigest(docC));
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
    const harness = await setupWorkerToolHarness(emptyDoc, (_environment, supplied) => ({
      id: SERVER_ID,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({
        transport: 'http',
        health: 'ready',
        toolNames: ['echo'],
      }),
      list: async () => [echo],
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
              schemaSnapshotId,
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
    expect(revC).toBe(policyDigest(docC));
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
