import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceWorkersResponseSchema } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { WorkspaceResourcesResponseSchema } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import * as usageLedger from '../capability/usage-ledger.js';
import { recordUsage, startCapabilityCall } from '../capability/usage-ledger.js';
import { FsStore } from '../lib/store.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { upsertWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { stageTestResidentWorker } from '../test-support/poll-worker.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { workspaceMembershipDecisionFixture } from '../test-support/resource-policy.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { acceptWorkspaceInvitation, createWorkspaceInvitation } from '../workspace-sharing.js';

const timestamp = '2026-09-17T02:00:00.000Z';
const digest = `sha256:${'a'.repeat(64)}`;

/**
 * Opens a migrated Core database for current Worker operation tests.
 *
 * @returns Migrated Core database handle.
 */
function createCoreDb(): CoreDb {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-workspace-workers-')));
  applyMigrations(coreDb);
  return coreDb;
}

/**
 * Opens a migrated workspace database for current Worker operation tests.
 *
 * @param coreDb Core database whose data root owns the workspace database.
 * @returns Migrated workspace database handle.
 */
function openTestWorkspaceDb(coreDb: CoreDb): WorkspaceDb {
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/**
 * Authorizes the local actor and returns a NanoCore app for the fixture store.
 *
 * @param coreDb Core database that owns authorization facts.
 * @param store Test store whose Workspaces need canonical owner membership.
 * @param agentId Optional catalog Agent id to project as configured supply.
 * @returns NanoCore test app with local Workspace access.
 */
function createAuthorizedApp(
  coreDb: CoreDb,
  store: FsStore,
  agentId = 'agent_codex_host'
): ReturnType<typeof createApp> {
  ensureLocalUser(coreDb);
  for (const workspace of store.listWorkspaces()) {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
  }
  return createApp({
    agentManifests: [
      createTestAgentSetup({
        agentId,
        displayName: 'Codex',
        logicalModelId: 'openai/gpt-catalog',
      }).manifest,
    ],
    coreDb,
    store,
  });
}

/** Publish Worker inventory from the original launch and NanoHost participant. */
async function createCurrentWorker(
  coreDb: CoreDb,
  store: FsStore,
  input: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly occupied?: boolean;
    readonly publishLater?: boolean;
    readonly historyOnly?: boolean;
    readonly threadId: string;
    readonly turnId: string;
  }
) {
  const turn = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    input.threadId,
    'Worker turn',
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    },
    null,
    {
      startedAt: timestamp,
      turnId: input.turnId,
      status: 'pending',
      agentId: input.agentId,
      executorKind: 'worker',
    }
  );
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: ensureLocalUser(coreDb),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const publish = async (packageSnapshotId = `aepsnap_${turn.id}`) => {
    admitTestWorkerTurn(store, turn, input.sessionId, {
      environmentPackageSnapshotId: packageSnapshotId,
    });
    if (input.occupied === false || input.historyOnly)
      await store.updateTurn(turn.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    if (!input.historyOnly)
      await stageTestResidentWorker(coreDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: input.threadId,
        turnId: turn.id,
        principalId: 'usr_00000000-0000-7000-8000-000000000001',
        agentId: input.agentId,
        launchId: input.sessionId,
        packageSnapshotId,
        occupied: input.occupied ?? true,
      });
  };
  if (!input.publishLater) await publish();
  return { id: input.sessionId, publish };
}

/**
 * Records one exact current package snapshot for a Worker session.
 *
 * @param workspaceDb Workspace database that owns the snapshot.
 * @param input Session, Turn, and product-safe package fields.
 * @returns Recorded package snapshot id.
 */
async function recordWorkerPackage(
  workspaceDb: WorkspaceDb,
  input: {
    readonly agentId: string;
    readonly displayName: string;
    readonly omitProcess?: boolean;
    readonly preferredLogicalModelId: string;
    readonly sessionId: string;
    readonly threadId: string;
    readonly turnId: string;
  }
): Promise<string> {
  const setup = createTestAgentSetup({
    agentId: input.agentId,
    displayName: input.displayName,
    logicalModelId: input.preferredLogicalModelId,
  });
  const environmentPackage = AgentEnvironmentPackageSchema.parse({
    ...(await resolveAgentEnvironmentPackage({
      agent: {
        capabilities: [],
        config: {
          adapterType: 'codex',
          baseUrl: null,
          capabilities: [],
          command: null,
          environment: { OPENAI_API_KEY: ['s', 'k-secret-must-not-leak'].join('') },
          workspaceRoot: '/secret/host/path',
        },
        defaultProfileId: 'default',
        health: { checkedAt: null, message: null, status: 'unknown' },
        id: input.agentId,
        kind: 'coder',
        modelId: 'openai/gpt-catalog',
        name: input.displayName,
        profiles: [
          {
            capabilityIds: [],
            displayName: 'Default',
            id: 'default',
            instructionsRef: null,
            modelId: null,
            skillIds: [],
          },
        ],
        sandboxSummary: null,
        skillIds: [],
        status: 'enabled',
      },
      agentSetup: setup,
      launchId: input.sessionId,
      backend: { kind: 'openshell' },
      requestId: `req_${input.turnId}`,
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      turn: {
        completedAt: null,
        configVersion: null,
        durationMs: null,
        error: null,
        id: input.turnId,
        items: [],
        startedAt: timestamp,
        status: 'running',
        threadId: input.threadId,
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      },
      turnInput: 'Run the Worker',
      workspaceCwd: '/secret/host/path',
      workspaceRoots: [],
    })),
    supply: {
      mcpServers: [
        {
          allowedTools: ['list_issues'],
          catalogDigest: digest,
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          bindingScope: 'workspace',
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          id: 'github',
          pinnedSchemaSnapshotId: null,
          schemaPolicy: 'pinned',
        },
      ],
      services: [],
      skills: [],
    },
  } satisfies AgentEnvironmentPackage);
  if (input.omitProcess) {
    delete environmentPackage.policy.process;
  }
  await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
    createdAt: timestamp,
    environmentPackage,
  });
  return environmentPackage.snapshotId;
}

/**
 * Records one LLM usage row for a Worker session.
 *
 * @param workspaceDb Workspace database that owns the ledger.
 * @param input Session, Turn, and model attribution.
 */
async function recordSessionLlmUsage(
  workspaceDb: WorkspaceDb,
  input: {
    readonly agentId: string;
    readonly callId: string;
    readonly family?: 'llm' | 'mcp';
    readonly modelId: string | null;
    readonly recordedAt: string;
    readonly requestId: string;
    readonly sessionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly usageId: string;
  }
): Promise<void> {
  const call = await startCapabilityCall({
    agentId: input.agentId,
    launchId: input.sessionId,
    authorityActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    callId: input.callId,
    capabilityId: 'llm.responses',
    family: input.family ?? 'llm',
    now: new Date(input.recordedAt),
    operation: 'responses.create',
    redactionClass: 'metadata-only',
    requestId: input.requestId,
    threadId: input.threadId,
    turnId: input.turnId,
    workspaceDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  await recordUsage({
    call,
    now: new Date(input.recordedAt),
    records: [
      {
        category: 'llm',
        modelId: input.modelId,
        quantity: 8,
        source: 'provider-reported',
        unit: 'tokens',
        usageId: input.usageId,
      },
    ],
    workspaceDb,
  });
}

describe('worker.list operation', () => {
  it('keeps catalog-only supply and internal-role Turns out of current Worker inventory', async () => {
    const coreDb = createCoreDb();
    await openAdmittedTestNanoHost(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Assistant conversation'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Hello',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    await store.updateTurn(turn.id, { agentId: 'quick-chat' });
    const app = createAuthorizedApp(coreDb, store);

    try {
      const workersRes = await app.request(
        ...operationRequest(
          'worker.list',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
          }
        )
      );
      const resourcesRes = await app.request('/api/app/operations/workspace.resources', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
      });
      const workers = WorkspaceWorkersResponseSchema.parse(await workersRes.json());
      const resources = WorkspaceResourcesResponseSchema.parse(await resourcesRes.json());

      expect(workersRes.status).toBe(200);
      expect(workers).toEqual({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        items: [],
      });
      expect(resources.agents.map((agent) => agent.id)).toContain('agent_codex_host');
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('projects occupied and released Workers from exact launch evidence after catalog removal', async () => {
    let coreDb = createCoreDb();
    let store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const liveThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      ['Removed catalog Worker g', 'hp_publicFixture'].join('')
    );
    const closedThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Closed predecessor'
    );
    const idleThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Idle Worker'
    );
    const prelaunchThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Prelaunch Worker'
    );
    const halfNullThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Half null Worker'
    );
    const liveSession = await createCurrentWorker(coreDb, store, {
      publishLater: true,
      agentId: 'agent_removed_codex',
      sessionId: 'launch_00000000-0000-7285-8900-19db303a73c0',
      threadId: liveThread.id,
      turnId: 'tu_00000000-0000-70ac-880b-8087adbcb6c1',
    });
    await createCurrentWorker(coreDb, store, {
      agentId: 'agent_removed_codex',
      sessionId: 'launch_00000000-0000-70b4-8d5f-3842173f113d',
      threadId: closedThread.id,
      turnId: 'tu_00000000-0000-70b4-8d5f-3842173f113d',
      historyOnly: true,
    });
    const idleSession = await createCurrentWorker(coreDb, store, {
      agentId: 'agent_removed_codex',
      sessionId: 'launch_00000000-0000-780a-a435-d0f1f7a9c9b2',
      occupied: false,
      threadId: idleThread.id,
      turnId: 'tu_00000000-0000-7e72-a456-0270c65934a6',
    });
    const prelaunchSession = await createCurrentWorker(coreDb, store, {
      agentId: 'agent_removed_codex',
      sessionId: 'launch_00000000-0000-70f1-aa0b-7c49c5a815d5',
      threadId: prelaunchThread.id,
      turnId: 'tu_00000000-0000-7a5b-bdc1-1800ee3a79ba',
    });
    const halfNullSession = await createCurrentWorker(coreDb, store, {
      agentId: 'agent_removed_codex',
      sessionId: 'launch_00000000-0000-7176-8240-cb8e2db56a9b',
      threadId: halfNullThread.id,
      turnId: 'tu_00000000-0000-7420-9535-a55451a2a2f3',
    });
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      const snapshotId = await recordWorkerPackage(workspaceDb, {
        agentId: 'agent_removed_codex',
        displayName: 'Retired Codex',
        omitProcess: true,
        preferredLogicalModelId: 'openai/gpt-preferred',
        sessionId: liveSession.id,
        threadId: liveThread.id,
        turnId: 'tu_00000000-0000-70ac-880b-8087adbcb6c1',
      });
      await liveSession.publish(snapshotId);
      await upsertWorkerCheckpoint(workspaceDb, {
        goalId: 'goal_removed',
        iteration: 1,
        now: () => timestamp,
        requestId: '00000000-0000-4000-8000-000000000304',
        requestInputHash: digest,
        stage: 'running_worker',
        taskId: 'task_removed',
        threadId: liveThread.id,
        turnId: 'tu_00000000-0000-70ac-880b-8087adbcb6c1',
        workerSessionId: liveSession.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      await upsertWorkerCheckpoint(workspaceDb, {
        goalId: 'goal_prelaunch',
        iteration: 1,
        now: () => timestamp,
        requestId: '00000000-0000-4000-8000-000000000305',
        requestInputHash: digest,
        stage: 'preparing',
        taskId: 'task_prelaunch',
        threadId: prelaunchThread.id,
        turnId: 'tu_00000000-0000-7a5b-bdc1-1800ee3a79ba',
        workerSessionId: null,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      await upsertWorkerCheckpoint(workspaceDb, {
        goalId: 'goal_half',
        iteration: 1,
        now: () => timestamp,
        requestId: '00000000-0000-4000-8000-000000000306',
        requestInputHash: digest,
        stage: 'running_worker',
        taskId: null,
        threadId: halfNullThread.id,
        turnId: 'tu_00000000-0000-7420-9535-a55451a2a2f3',
        workerSessionId: halfNullSession.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
    } finally {
      workspaceDb.sqlite.close();
    }
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    coreDb = openCoreDb(coreDb.dataRoot);
    await openAdmittedTestNanoHost(coreDb);
    store = new FsStore({ dataRoot: coreDb.dataRoot });
    const app = createApp({
      agentManifests: [
        createTestAgentSetup({
          agentId: 'agent_other_supply',
          displayName: 'Other Supply',
        }).manifest,
      ],
      coreDb,
      store,
    });

    try {
      const response = await app.request(
        ...operationRequest(
          'worker.list',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
          }
        )
      );
      const body = WorkspaceWorkersResponseSchema.parse(await response.json());
      const byThread = Object.fromEntries(body.items.map((item) => [item.threadId, item]));

      expect(response.status).toBe(200);
      expect(store.getThread('ws_00000000-0000-7000-8000-000000000001', liveThread.id).name).toBe(
        ['Removed catalog Worker g', 'hp_publicFixture'].join('')
      );
      expect(byThread[liveThread.id]).toMatchObject({
        agentId: 'agent_removed_codex',
        agentName: 'Retired Codex',
        threadTitle: ['Removed catalog Worker g', 'hp_publicFixture'].join(''),
        work: {
          goalId: 'goal_removed',
          kind: 'goal',
          taskId: 'task_removed',
          turnId: 'tu_00000000-0000-70ac-880b-8087adbcb6c1',
        },
      });
      expect(byThread[closedThread.id]).toBeUndefined();
      expect(byThread[liveThread.id]?.packageDetails).toMatchObject({
        kind: 'available',
        process: null,
      });
      expect(byThread[idleThread.id]).toMatchObject({
        work: { kind: 'none' },
        participantState: 'claimed',
        turnOccupied: false,
      });
      expect(byThread[prelaunchThread.id]).toMatchObject({
        work: { kind: 'unavailable' },
        participantState: 'claimed',
        turnOccupied: true,
      });
      expect(byThread[halfNullThread.id]?.work).toEqual({ kind: 'unavailable' });
      expect(idleSession.id).toBe('launch_00000000-0000-780a-a435-d0f1f7a9c9b2');
      expect(prelaunchSession.id).toBe('launch_00000000-0000-70f1-aa0b-7c49c5a815d5');
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('reports missing Turns and conflicting checkpoint session lineage as unavailable', async () => {
    for (const [turnId, workerSessionId] of [
      ['tu_00000000-0000-76d4-be96-fe2dccab50f4', 'launch_00000000-0000-70c0-addb-3f25fbfb971f'],
      ['tu_00000000-0000-7ac3-97b3-02904dd64098', 'launch_00000000-0000-7436-9246-ac6dd3ca3fe4'],
    ]) {
      const coreDb = createCoreDb();
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const thread = await store.createThread(
        'ws_00000000-0000-7000-8000-000000000001',
        'Incomplete worker'
      );
      await createCurrentWorker(coreDb, store, {
        agentId: 'agent_codex_host',
        sessionId: 'launch_00000000-0000-70c0-addb-3f25fbfb971f',
        threadId: thread.id,
        turnId: 'tu_00000000-0000-7ac3-97b3-02904dd64098',
      });
      const app = createAuthorizedApp(coreDb, store);
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        await upsertWorkerCheckpoint(workspaceDb, {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: thread.id,
          turnId: turnId!,
          workerSessionId: workerSessionId!,
          goalId: null,
          taskId: null,
          iteration: 1,
          stage: 'running_worker',
          requestId: '00000000-0000-4000-8000-000000000398',
          requestInputHash: digest,
        });
        const response = await app.request(
          ...operationRequest(
            'worker.list',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
            }
          )
        );
        expect(response.status).toBe(200);
        const body = WorkspaceWorkersResponseSchema.parse(await response.json());
        expect(body.items.find((item) => item.threadId === thread.id)?.work).toEqual({
          kind: 'unavailable',
        });
      } finally {
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  });

  it('labels current-session model usage for an active readonly member and refuses it after removal', async () => {
    const coreDb = createCoreDb();
    // Import inert completed history; this grants no native execution or release authority.
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const predecessorThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Predecessor Worker'
    );
    const predecessorSession = await createCurrentWorker(coreDb, store, {
      historyOnly: true,
      threadId: predecessorThread.id,
      agentId: 'agent_codex_host',
      turnId: 'tu_00000000-0000-7b64-ab5a-4855db181098',
      sessionId: 'launch_00000000-0000-7c5d-93c5-ea2808ca86f8',
    });
    const [predecessorTurn] = store.listThreadTurns(
      'ws_00000000-0000-7000-8000-000000000001',
      predecessorThread.id
    );
    expect(predecessorTurn!.status).toBe('completed');
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Model Worker'
    );
    const session = await createCurrentWorker(coreDb, store, {
      publishLater: true,
      agentId: 'agent_codex_host',
      sessionId: 'launch_00000000-0000-7c5d-93c5-ea2808ca86f7',
      occupied: false,
      threadId: thread.id,
      turnId: 'tu_00000000-0000-7b64-ab5a-4855db181097',
    });
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      const snapshotId = await recordWorkerPackage(workspaceDb, {
        agentId: 'agent_codex_host',
        displayName: 'Codex',
        preferredLogicalModelId: 'openai/gpt-preferred',
        sessionId: session.id,
        threadId: thread.id,
        turnId: 'tu_00000000-0000-7b64-ab5a-4855db181097',
      });
      await session.publish(snapshotId);
      await recordSessionLlmUsage(workspaceDb, {
        agentId: 'agent_codex_host',
        callId: 'cap_00000000-0000-7682-9329-8d28c3eddeef',
        modelId: 'openai/gpt-last-used',
        recordedAt: '2026-09-17T02:01:00.000Z',
        requestId: '00000000-0000-4000-8000-000000000201',
        sessionId: session.id,
        threadId: thread.id,
        turnId: 'tu_00000000-0000-7b64-ab5a-4855db181097',
        usageId: 'use_00000000-0000-720e-a059-ea2496d083a3',
      });
      await recordSessionLlmUsage(workspaceDb, {
        agentId: 'agent_codex_host',
        callId: 'cap_00000000-0000-70c7-8f0b-db044f2644fa',
        modelId: 'openai/gpt-predecessor',
        recordedAt: '2026-09-17T02:02:00.000Z',
        requestId: '00000000-0000-4000-8000-000000000202',
        sessionId: predecessorSession.id,
        threadId: predecessorThread.id,
        turnId: predecessorTurn!.id,
        usageId: 'use_00000000-0000-7dc9-9cba-0a11208bcfd3',
      });
    } finally {
      workspaceDb.sqlite.close();
    }
    const ownerApp = createAuthorizedApp(coreDb, store);
    const viewerEmail = ['viewer-workers', 'example.com'].join('@');
    const viewer = await createBetterAuth(coreDb, {
      openKitConfig: { auth: { signup: { enabled: true } } },
      env: {},
      mode: 'local',
    }).api.signUpEmail({
      body: {
        name: 'Viewer',
        email: viewerEmail,
        password: randomUUID(),
      },
    });
    const viewerId = viewer.user.id;
    const membership = coreDb.sqlite.transaction(() => {
      const invited = createWorkspaceInvitation({
        authorization: workspaceMembershipDecisionFixture(
          coreDb,
          'usr_00000000-0000-7000-8000-000000000001',
          'ws_00000000-0000-7000-8000-000000000001'
        ),
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        inviterUserId: 'usr_00000000-0000-7000-8000-000000000001',
        inviteeEmail: viewerEmail,
      });
      if (invited.kind !== 'created') throw new Error('Expected a real Viewer invitation.');
      const accepted = acceptWorkspaceInvitation({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        invitationId: invited.invitation.invitationId,
        inviteeUserId: viewerId,
        expectedRevision: invited.invitation.revision,
      });
      if (accepted.kind !== 'accepted') throw new Error('Expected real Viewer membership.');
      return accepted.member;
    })();
    const viewerToken = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: viewerId,
      scope: 'workspace-readonly',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    });
    const viewerApp = createApp({
      agentManifests: [
        createTestAgentSetup({
          agentId: 'agent_codex_host',
          displayName: 'Codex',
        }).manifest,
      ],
      auth: {
        api: { getSession: async () => null },
        handler: async () => new Response(null, { status: 404 }),
      },
      coreDb,
      dataRoot: coreDb.dataRoot,
      mode: 'server',
      store,
    });
    const usageSpy = vi.spyOn(usageLedger, 'readLatestCurrentLaunchLlmUsage');

    try {
      const ownerRes = await ownerApp.request(
        ...operationRequest(
          'worker.list',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
          }
        )
      );
      const ownerBody = WorkspaceWorkersResponseSchema.parse(await ownerRes.json());
      const ownerWorker = ownerBody.items.find((item) => item.threadId === thread.id);
      usageSpy.mockClear();
      const viewerRes = await viewerApp.request(
        ...operationRequest(
          'worker.list',
          {},
          {
            method: 'POST',
            headers: {
              ...{ authorization: `Bearer ${viewerToken.secret}` },
              'content-type': 'application/json',
            },
            body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
          }
        )
      );
      const viewerBody = WorkspaceWorkersResponseSchema.parse(await viewerRes.json());
      const viewerWorker = viewerBody.items.find((item) => item.threadId === thread.id);
      const publicJson = JSON.stringify([ownerBody, viewerBody]);

      expect(ownerRes.status).toBe(200);
      expect(ownerWorker?.packageDetails).toMatchObject({
        kind: 'available',
        preferredLogicalModelId: 'openai/gpt-preferred',
        mcpServers: [
          {
            allowedTools: ['list_issues'],
            id: 'github',
          },
        ],
        filesystem: { default: 'deny', enforcement: 'openshell' },
        network: { default: 'deny', enforcement: 'openshell' },
        process: { default: 'allow', enforcement: 'openshell', ruleCount: 0 },
      });
      expect(ownerWorker?.lastUsedModel).toEqual({
        kind: 'available',
        modelId: 'openai/gpt-last-used',
        recordedAt: '2026-09-17T02:01:00.000Z',
      });
      expect(publicJson).not.toContain('openai/gpt-catalog');
      expect(publicJson).not.toContain('openai/gpt-predecessor');
      expect(publicJson).not.toContain(['s', 'k-secret-must-not-leak'].join(''));
      expect(publicJson).not.toContain('/secret/host/path');
      expect(publicJson).not.toContain('catalogDigest');
      expect(publicJson).not.toContain('schemaPolicy');
      expect(viewerRes.status).toBe(200);
      expect(viewerWorker?.lastUsedModel).toEqual({
        kind: 'available',
        modelId: 'openai/gpt-last-used',
        recordedAt: '2026-09-17T02:01:00.000Z',
      });
      expect(usageSpy).toHaveBeenCalledWith(expect.anything(), {
        launchId: session.id,
        threadId: thread.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const removed = await ownerApp.request(
        ...operationRequest(
          'workspace.member-remove',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            targetUserId: viewerId,
          },
          {
            body: JSON.stringify({
              expectedRevision: membership.revision,
              requestId: '00000000-0000-4000-8000-000000000203',
            }),
          }
        )
      );
      expect(removed.status).toBe(200);
      usageSpy.mockClear();
      const revoked = await viewerApp.request(
        ...operationRequest(
          'worker.list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          { headers: { authorization: `Bearer ${viewerToken.secret}` } }
        )
      );
      expect(revoked.status).toBe(403);
      expect(usageSpy).not.toHaveBeenCalled();
    } finally {
      usageSpy.mockRestore();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });
});

it('admits current administrators to foreign private Threads under the accepted rule with HTTP and MCP Worker field parity', async () => {
  const coreDb = createCoreDb();
  const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
  const foreign = await store.createThread(
    'ws_00000000-0000-7000-8000-000000000001',
    'Foreign private Worker',
    undefined,
    'conversation',
    { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7ed5-9b62-226e0a66887f' }
  );
  await createCurrentWorker(coreDb, store, {
    agentId: 'agent_codex_host',
    sessionId: 'launch_00000000-0000-7a52-acda-ab0e51b27751',
    threadId: foreign.id,
    turnId: 'tu_00000000-0000-75a4-a0e0-d617a6fe00cb',
  });
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const app = createApp({
    coreDb,
    dataRoot: coreDb.dataRoot,
    store,
    mode: 'server',
    auth: {
      api: { getSession: async () => null },
      handler: async () => new Response(null, { status: 404 }),
    },
    agentManifests: [createTestAgentSetup().manifest],
  });
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const member = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'workspace',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  try {
    const http = async (secret: string) =>
      app.request(
        ...operationRequest(
          'worker.list',
          {},
          {
            headers: { authorization: `Bearer ${secret}` },
            body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
          }
        )
      );
    const hidden = await http(member.secret);
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toEqual({
      items: [],
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const visible = await http(admin.secret);
    expect(visible.status).toBe(200);
    const expected = WorkspaceWorkersResponseSchema.parse(await visible.json());
    expect(expected.items).toEqual([
      expect.objectContaining({
        threadId: foreign.id,
        threadTitle: 'Foreign private Worker',
        agentId: 'agent_codex_host',
        packageDetails: { kind: 'unavailable' },
        lastUsedModel: { kind: 'unavailable' },
        work: { kind: 'unavailable' },
      }),
    ]);
    const remote = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${admin.secret}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'openkit_read',
          arguments: {
            operation: 'worker.list',
            input: { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          },
        },
      }),
    });
    expect(remote.status).toBe(200);
    const body = await remote.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).not.toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toEqual(expected);
  } finally {
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
  }
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
