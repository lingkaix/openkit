// worker-decision-repair-1228 (S3-SPRINT): Worker Tool replay identity via call_id, command
// requestId on Audit via auditLineage, and refusing Policy decision persistence for waiting calls.
import { randomUUID } from 'node:crypto';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import {
  recordMcpToolSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import {
  createDefaultWorkerMcpGateway,
  mcpCallFailure,
  WorkerMcpGatewayCallError,
} from '../capability/worker-mcp-gateway.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import { listWorkspacePermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { recordAgentEnvironmentPackageSnapshotOffMain } from '../runtime/aep-snapshot-store.js';
import { toolDefinitionDigest } from '../runtime/tool-definition-review.js';
import { createWorkerTools } from '../runtime/worker-tools.js';
import { publishGatewayPolicy } from '../test-support/gateway-routing-fixture.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { workspaceDbPath } from './db.js';
import { withReadOnlyTxInWorker } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const BASE_TIME = '2026-12-28T00:00:00.000Z';
const SERVER_ID = 'team-echo';
const AGENT_ID = 'worker-agent';
const CATALOG_DIGEST = `sha256:${'c'.repeat(64)}`;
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

function makeExternalActionAllowDoc(
  adminId: string,
  userId: string,
  workspaceId: string
): PolicyDocumentV1 {
  return {
    schemaVersion: 1,
    statements: [
      {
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
      },
    ],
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

async function setupHarness(
  teamServerFactory: Parameters<typeof createWorkerTools>[1]['teamServer'],
  options?: { readonly bindEchoAllowException?: boolean }
) {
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
    name: 'Worker replay and refusal thread',
    preview: 'Worker replay and refusal thread',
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

  const publishPolicy = async (doc: PolicyDocumentV1): Promise<string> => {
    await publishGatewayPolicy(fixture.dataRoot, adminId, doc);
    return policyDigest(doc);
  };

  if (options?.bindEchoAllowException) {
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
    await publishPolicy(makeExternalActionAllowDoc(adminId, memberId, fixture.workspaceId));
  } else {
    await publishPolicy({ schemaVersion: 1, statements: [] });
  }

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
    teamServer: teamServerFactory,
    secretsOf: () => [],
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

  return { fixture, adminId, memberId, publishPolicy, callEcho };
}

describe('worker-tools replay identity, auditLineage requestId, and waiting-call refusal decisions (worker-decision-repair-1228)', () => {
  it('preserves call_id replay identity for same call, distinct calls sharing a transport/client UUID, unknown outcome, and discovery failure while keeping validated commandRequestId on Audit', async () => {
    let runCount = 0;
    let findCount = 0;
    let mode: 'ok' | 'unknown' | 'unavailable' = 'ok';

    const harness = await setupHarness(
      () => ({
        id: SERVER_ID,
        catalogRevision: CATALOG_DIGEST,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({
          transport: 'http',
          health: 'ready',
          toolNames: ['echo'],
        }),
        list: async () => [ECHO_TOOL_DEF],
        find: async (name) => {
          findCount += 1;
          if (mode === 'unavailable') {
            throw new OperationError('mcp-server-unavailable', 'Server unavailable.', 503);
          }
          if (name !== 'echo') return null;
          return {
            schemaSnapshotId: 'snap_echo_1',
            check: () => ({
              run: async () => {
                runCount += 1;
                if (mode === 'unknown') {
                  throw new Error('connection dropped mid-flight');
                }
                return { content: [{ type: 'text', text: `ran-${runCount}` }] };
              },
            }),
          };
        },
      }),
      { bindEchoAllowException: true }
    );

    // 1. Same call repeated after Item-linked success returns already_ran without a second send,
    //    keeps capability_calls.request_id NULL, and puts the validated x-request-id on Audit.
    const headerReqId = randomUUID();
    const first = parseToolReply(
      await (await harness.callEcho(1, 'same-call', { 'x-request-id': headerReqId })).text()
    );
    expect(first.isError).not.toBe(true);
    expect(runCount).toBe(1);

    const repeatedSame = parseToolReply(
      await (await harness.callEcho(1, 'same-call', { 'x-request-id': randomUUID() })).text()
    );
    expect(repeatedSame).toMatchObject({
      isError: true,
      structuredContent: { code: 'already_ran' },
    });
    expect(runCount).toBe(1);

    // 1b. A deliberate new call with the exact same input but a different protocol ID MUST run.
    const sameInputDifferentId = parseToolReply(
      await (await harness.callEcho(4, 'same-call', { 'x-request-id': randomUUID() })).text()
    );
    expect(sameInputDifferentId.isError).not.toBe(true);
    expect(runCount).toBe(2);

    // 2. Two distinct calls sharing the exact same client UUID AND transport x-request-id MUST
    //    both execute (request_id never overrides call_id).
    const sharedUuid = randomUUID();
    const sharedHeader = randomUUID();
    const distinctA = parseToolReply(
      await (await harness.callEcho(sharedUuid, 'msg-a', { 'x-request-id': sharedHeader })).text()
    );
    const distinctB = parseToolReply(
      await (await harness.callEcho(sharedUuid, 'msg-b', { 'x-request-id': sharedHeader })).text()
    );
    expect(distinctA.isError).not.toBe(true);
    expect(distinctB.isError).not.toBe(true);
    expect(runCount).toBe(4);

    // 3. Earlier unknown outcome returns outcome_unknown on repeat without a second send.
    mode = 'unknown';
    const unknownFirst = parseToolReply(await (await harness.callEcho(2, 'drop-call')).text());
    expect(unknownFirst).toMatchObject({
      isError: true,
      structuredContent: { code: 'outcome_unknown' },
    });
    expect(runCount).toBe(5);
    const unknownRepeat = parseToolReply(await (await harness.callEcho(2, 'drop-call')).text());
    expect(unknownRepeat).toMatchObject({
      isError: true,
      structuredContent: { code: 'outcome_unknown' },
    });
    expect(runCount).toBe(5);

    // 4. Discovery failure (mcp-server-unavailable) returns the stored error code on repeat
    //    without contacting server.find a second time.
    mode = 'unavailable';
    const findsBefore = findCount;
    const unavailFirst = parseToolReply(await (await harness.callEcho(3, 'list-fail')).text());
    expect(unavailFirst).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp-server-unavailable' },
    });
    expect(findCount).toBe(findsBefore + 1);
    const unavailRepeat = parseToolReply(await (await harness.callEcho(3, 'list-fail')).text());
    expect(unavailRepeat).toMatchObject({
      isError: true,
      structuredContent: { code: 'mcp-server-unavailable' },
    });
    expect(findCount).toBe(findsBefore + 1);

    // Verify stored rows: all 6 distinct calls kept request_id NULL and linked their Thread Item,
    // while capability.admit & capability.finish Audits retained the validated commandRequestId.
    withReadOnlyTxInWorker(
      workspaceDbPath(harness.fixture.dataRoot, harness.fixture.workspaceId),
      (tx) => {
        const calls = tx.all<{
          readonly call_id: string;
          readonly request_id: string | null;
          readonly item_id: string | null;
          readonly status: string;
        }>(
          "SELECT call_id, request_id, item_id, status FROM capability_calls WHERE operation = 'tools/call' ORDER BY started_at"
        );
        expect(calls).toHaveLength(6);
        expect(calls[0]!.call_id).not.toBe(calls[1]!.call_id);
        for (const call of calls) {
          expect(call.request_id).toBeNull();
          expect(call.item_id).toBeTruthy();
        }
        const firstAudits = tx.all<{ readonly action: string; readonly request_id: string | null }>(
          `SELECT action, request_id FROM audit_events
           WHERE capability_call_id = ? AND action IN ('capability.admit', 'capability.finish')
           ORDER BY action`,
          calls[0]!.call_id
        );
        expect(firstAudits).toEqual([
          { action: 'capability.admit', request_id: headerReqId },
          { action: 'capability.finish', request_id: headerReqId },
        ]);
        const sharedAudits = tx.all<{
          readonly capability_call_id: string;
          readonly action: string;
          readonly request_id: string | null;
        }>(
          `SELECT capability_call_id, action, request_id FROM audit_events
           WHERE capability_call_id IN (?, ?) AND action IN ('capability.admit', 'capability.finish')
           ORDER BY capability_call_id, action`,
          calls[2]!.call_id,
          calls[3]!.call_id
        );
        expect(sharedAudits).toHaveLength(4);
        for (const row of sharedAudits) {
          expect(row.request_id).toBe(sharedUuid);
        }
      }
    );
  });

  it('records the exact refusing Policy revision and linked decision once when an unclassified waiting call is prohibited after admission (576 keep-B and 643 supersede-with-C)', async () => {
    // Case 576: unclassified echo waits for person; Policy B prohibits during find, then C allows
    // before re-admission -> refuses with zero contact and stores ONE denial at revision B.
    let runCountB = 0;
    let revB = '';
    let revCAllow = '';
    let docB!: PolicyDocumentV1;
    const harnessB = await setupHarness(() => ({
      id: SERVER_ID,
      catalogRevision: CATALOG_DIGEST,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
      list: async () => [ECHO_TOOL_DEF],
      find: async (_name, use) => {
        docB = makeServerProhibitionDoc(
          harnessB.adminId,
          harnessB.memberId,
          harnessB.fixture.workspaceId,
          'find-block-waiting',
          'tool.use'
        );
        const docCAllow = makeServerProhibitionDoc(
          harnessB.adminId,
          harnessB.memberId,
          harnessB.fixture.workspaceId,
          'unrelated-write-only',
          'workspace.write'
        );
        revB = await harnessB.publishPolicy(docB);
        try {
          await use.authorize('tool.use');
        } catch (error) {
          revCAllow = await harnessB.publishPolicy(docCAllow);
          throw error;
        }
        return {
          schemaSnapshotId: 'snap_echo_1',
          check: () => ({
            run: async () => {
              runCountB += 1;
              return { ok: true };
            },
          }),
        };
      },
    }));

    const replyB = parseToolReply(await (await harnessB.callEcho(10, 'waiting-b')).text());
    expect(replyB.isError).toBe(true);
    expect(runCountB).toBe(0);
    expect(revCAllow).not.toBe(revB);

    const replyB2 = parseToolReply(await (await harnessB.callEcho(12, 'waiting-b-second')).text());
    expect(replyB2.isError).toBe(true);
    expect(runCountB).toBe(0);

    const decisionsB = await listWorkspacePermissionDecisionsOffMain(
      harnessB.fixture.dataRoot,
      harnessB.fixture.workspaceId,
      CORE_CALLER
    );
    const toolDecisionsB = decisionsB.filter((d) => d.enforcementPoint === 'worker.tool-call');
    expect(toolDecisionsB).toHaveLength(2);
    expect(toolDecisionsB[0]!.decisionId).toMatch(/^pd_/);
    expect(toolDecisionsB[1]!.decisionId).toMatch(/^pd_/);
    expect(toolDecisionsB[0]!.decisionId).not.toBe(toolDecisionsB[1]!.decisionId);
    for (const decision of toolDecisionsB) {
      expect(decision).toMatchObject({
        result: 'deny',
        policySnapshotId: revB,
        evaluatedRules: {
          schemaVersion: 1,
          entries: [
            {
              document: 'server',
              statementId: 'find-block-waiting',
              digest: effectivePolicyStatementDigest(docB.statements[0]!, docB),
              role: 'decided',
            },
          ],
          truncated: false,
        },
      });
    }
    withReadOnlyTxInWorker(
      workspaceDbPath(harnessB.fixture.dataRoot, harnessB.fixture.workspaceId),
      (tx) => {
        const calls = tx.all<{ readonly call_id: string }>(
          'SELECT call_id FROM capability_calls ORDER BY started_at'
        );
        expect(calls).toHaveLength(2);
        const linkedCallIds = new Set<string>();
        for (const decision of toolDecisionsB) {
          const decisionCallId = (decision.contextSummary as { capabilityCallId?: string } | null)
            ?.capabilityCallId;
          expect(decisionCallId).toBeTruthy();
          const audit = tx.get<{ readonly capability_call_id: string | null }>(
            'SELECT capability_call_id FROM audit_events WHERE permission_decision_id = ?',
            decision.decisionId
          );
          expect(audit?.capability_call_id).toBe(decisionCallId);
          linkedCallIds.add(audit!.capability_call_id!);
        }
        expect(linkedCallIds).toEqual(new Set(calls.map((c) => c.call_id)));
      }
    );

    // Case 643: unclassified echo waits for person; Policy B prohibits during find, then fresh
    // Policy C ALSO prohibits before re-admission -> refuses with zero contact and stores ONE
    // denial at revision C (superseding B).
    let runCountC = 0;
    let revC = '';
    let docC!: PolicyDocumentV1;
    const harnessC = await setupHarness(() => ({
      id: SERVER_ID,
      catalogRevision: CATALOG_DIGEST,
      needsRunningTurn: false,
      givesMcpResults: false,
      supplies: (name) => name === 'echo',
      describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
      list: async () => [ECHO_TOOL_DEF],
      find: async (_name, use) => {
        const docBEarly = makeServerProhibitionDoc(
          harnessC.adminId,
          harnessC.memberId,
          harnessC.fixture.workspaceId,
          'early-block-waiting',
          'tool.use'
        );
        docC = makeServerProhibitionDoc(
          harnessC.adminId,
          harnessC.memberId,
          harnessC.fixture.workspaceId,
          'fresh-block-waiting',
          'tool.use'
        );
        await harnessC.publishPolicy(docBEarly);
        try {
          await use.authorize('tool.use');
        } catch (error) {
          revC = await harnessC.publishPolicy(docC);
          throw error;
        }
        return {
          schemaSnapshotId: 'snap_echo_1',
          check: () => ({
            run: async () => {
              runCountC += 1;
              return { ok: true };
            },
          }),
        };
      },
    }));

    const replyC = parseToolReply(await (await harnessC.callEcho(11, 'waiting-c')).text());
    expect(replyC.isError).toBe(true);
    expect(runCountC).toBe(0);

    const decisionsC = await listWorkspacePermissionDecisionsOffMain(
      harnessC.fixture.dataRoot,
      harnessC.fixture.workspaceId,
      CORE_CALLER
    );
    const toolDecisionsC = decisionsC.filter((d) => d.enforcementPoint === 'worker.tool-call');
    expect(toolDecisionsC).toHaveLength(1);
    expect(toolDecisionsC[0]).toMatchObject({
      result: 'deny',
      policySnapshotId: revC,
      evaluatedRules: {
        schemaVersion: 1,
        entries: [
          {
            document: 'server',
            statementId: 'fresh-block-waiting',
            digest: effectivePolicyStatementDigest(docC.statements[0]!, docC),
            role: 'decided',
          },
        ],
        truncated: false,
      },
    });
    withReadOnlyTxInWorker(
      workspaceDbPath(harnessC.fixture.dataRoot, harnessC.fixture.workspaceId),
      (tx) => {
        const call = tx.get<{ readonly call_id: string }>(
          'SELECT call_id FROM capability_calls LIMIT 1'
        );
        expect(call).toBeDefined();
        expect(toolDecisionsC[0]!.decisionId).toMatch(/^pd_/);
        expect(
          tx.get<{ readonly capability_call_id: string | null }>(
            'SELECT capability_call_id FROM audit_events WHERE permission_decision_id = ?',
            toolDecisionsC[0]!.decisionId
          )
        ).toEqual({ capability_call_id: call!.call_id });
      }
    );
  });

  it('distinguishes upstream MCP 429 rate limits from 503 unavailability across tools/list, reads, and pre- vs post-contact Worker writes', async () => {
    const fault = { method: '', status: 200 };
    const stub = await createMcpHttpStub({
      toolNames: ['echo'],
      httpFailure: fault,
    });
    cleanups.push(() => stub.close());

    const gateway = createDefaultWorkerMcpGateway();
    cleanups.push(() => gateway.close());

    const serverInput = (workspaceId: string, idSuffix: string) => ({
      workspaceId,
      server: {
        id: `${SERVER_ID}-${idSuffix}`,
        transport: { kind: 'http' as const, endpoint: stub.url, headers: {} },
        timeoutMs: 5_000,
        packageRootDigest: CATALOG_DIGEST,
        catalogDigest: CATALOG_DIGEST,
      },
    });

    // 1. tools/list: upstream 429 -> 429 mcp-rate-limited, upstream 503 -> 503 mcp-server-unavailable.
    fault.method = 'tools/list';
    fault.status = 429;
    await expect(gateway.listTools(serverInput('ws_list_429', 'list-429'))).rejects.toMatchObject({
      code: 'mcp-rate-limited',
      status: 429,
      upstreamEffect: 'contacted',
      upstreamHttpStatus: 429,
    });

    fault.status = 503;
    await expect(gateway.listTools(serverInput('ws_list_503', 'list-503'))).rejects.toMatchObject({
      code: 'mcp-server-unavailable',
      status: 503,
      upstreamEffect: 'contacted',
      upstreamHttpStatus: 503,
    });

    // 2. Read-only callTool: upstream 429 -> 429 mcp-rate-limited (status: 'failed'), 503 -> 503 mcp-call-failed.
    fault.method = 'tools/call';
    fault.status = 429;
    let readRateLimitError: unknown;
    try {
      await gateway.callTool({
        ...serverInput('ws_read_429', 'read-429'),
        toolName: 'echo',
        arguments: { message: 'read-429' },
      });
    } catch (error) {
      readRateLimitError = error;
    }
    expect(readRateLimitError).toBeInstanceOf(WorkerMcpGatewayCallError);
    expect(readRateLimitError).toMatchObject({
      code: 'mcp-rate-limited',
      status: 429,
      upstreamEffect: 'contacted',
      upstreamHttpStatus: 429,
    });
    expect(mcpCallFailure(readRateLimitError, 'read')).toEqual({
      status: 'failed',
      notContacted: false,
    });

    fault.status = 503;
    await expect(
      gateway.callTool({
        ...serverInput('ws_read_503', 'read-503'),
        toolName: 'echo',
        arguments: { message: 'read-503' },
      })
    ).rejects.toMatchObject({
      code: 'mcp-call-failed',
      status: 503,
      upstreamEffect: 'contacted',
      upstreamHttpStatus: 503,
    });

    // 3. Mutating Worker tool call (effect: 'write'): pre-contact initialize 429 -> mcp-rate-limited with zero tools/call,
    //    post-contact tools/call 429 -> outcome_unknown with one tools/call and no retry suggestion.
    const callsBeforeWrite = stub.observed.filter((entry) =>
      entry.endsWith('|POST|tools/call')
    ).length;
    const preContactHarness = await setupHarness(
      () => ({
        id: SERVER_ID,
        catalogRevision: CATALOG_DIGEST,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
        list: async () => [ECHO_TOOL_DEF],
        find: async (_name, use) => {
          await use.authorize('tool.use');
          return {
            schemaSnapshotId: 'snap_echo_1',
            check: () => ({
              run: async () =>
                gateway.callTool({
                  ...serverInput(preContactHarness.fixture.workspaceId, 'write-init-429'),
                  toolName: 'echo',
                  arguments: { message: 'pre-contact-429' },
                }),
            }),
          };
        },
      }),
      { bindEchoAllowException: true }
    );
    fault.method = 'initialize';
    fault.status = 429;
    const preContactReply = parseToolReply(
      await (await preContactHarness.callEcho(21, 'pre-contact-429')).text()
    );
    expect(preContactReply.isError).toBe(true);
    const preContactPayload = JSON.parse(
      ((preContactReply.content as Array<{ text: string }>)[0] ?? { text: '{}' }).text
    ) as { code: string; message: string };
    expect(preContactPayload).toEqual({
      code: 'mcp-rate-limited',
      message: 'MCP server rate-limited the request. Wait before retrying.',
    });
    expect(stub.observed.filter((entry) => entry.endsWith('|POST|tools/call')).length).toBe(
      callsBeforeWrite
    );

    const postContactHarness = await setupHarness(
      () => ({
        id: SERVER_ID,
        catalogRevision: CATALOG_DIGEST,
        needsRunningTurn: false,
        givesMcpResults: false,
        supplies: (name) => name === 'echo',
        describe: async () => ({ transport: 'http', health: 'ready', toolNames: ['echo'] }),
        list: async () => [ECHO_TOOL_DEF],
        find: async (_name, use) => {
          await use.authorize('tool.use');
          return {
            schemaSnapshotId: 'snap_echo_1',
            check: () => ({
              run: async () =>
                gateway.callTool({
                  ...serverInput(postContactHarness.fixture.workspaceId, 'write-call-429'),
                  toolName: 'echo',
                  arguments: { message: 'post-contact-429' },
                }),
            }),
          };
        },
      }),
      { bindEchoAllowException: true }
    );
    fault.method = 'tools/call';
    fault.status = 429;
    const postContactReply = parseToolReply(
      await (await postContactHarness.callEcho(22, 'post-contact-429')).text()
    );
    expect(postContactReply.isError).toBe(true);
    const postContactPayload = JSON.parse(
      ((postContactReply.content as Array<{ text: string }>)[0] ?? { text: '{}' }).text
    ) as { code: string; message: string };
    expect(postContactPayload.code).toBe('outcome_unknown');
    expect(postContactPayload.message).not.toMatch(/wait before retrying|try again/i);
    expect(stub.observed.filter((entry) => entry.endsWith('|POST|tools/call')).length).toBe(
      callsBeforeWrite + 1
    );
  });
});
