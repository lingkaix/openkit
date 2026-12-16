import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { vi } from 'vitest';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import { createApp } from '../app.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { listSchedulerExecutionAttemptsForTurn } from '../runtime/execution-attempt-records.js';
import { listSchedulerAdmissionEntriesForTurn } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { admitDataRootForBoot, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { ensureLocalUser } from './local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';

export const RC3_SCHED_AGENT_ID = 'agent_codex_host';

const SIMULATOR_AGENT_MANIFEST = {
  schemaVersion: 1,
  requiredFeatures: [],
  id: RC3_SCHED_AGENT_ID,
  displayName: 'Codex Agent',
  runtime: {
    kind: 'codex',
    adapter: 'codex',
    version: 'test',
    image: {
      kind: 'reference',
      ref: 'openkit/worker-codex:dev',
      pullPolicy: 'if-not-present',
    },
    binaries: [
      { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
      { id: 'node', path: '/usr/local/bin/node' },
      { id: 'codex', path: '/usr/local/bin/codex' },
    ],
  },
  models: {
    preferredLogicalModelId: 'reasoning',
    allowedLogicalModelIds: ['reasoning'],
  },
  profiles: [{ id: 'default', instructionsRef: 'codex', skills: [] }],
  defaultProfileId: 'default',
  skills: [],
  mcp: [],
  sandbox: {
    backend: {
      allowedKinds: ['openshell'],
      preferred: 'openshell',
      requiredCapabilities: ['trusted-worker-inference-relay'],
    },
    credentialDeclarations: [],
    filesystem: [],
    network: [],
  },
} as const;

/**
 * Production-shape Main-thread fixture with no synchronous Workspace membership reader registered.
 * Mirrors `apps/nanocore/dist/index.js` where Workspace membership reads must go through the Storage Worker.
 */
export async function createMainThreadTaskDispatchFixture() {
  vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-rc3-sched-main-'));
  mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });
  mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'agents', 'codex.agent.jsonc'),
    `${JSON.stringify(SIMULATOR_AGENT_MANIFEST, null, 2)}\n`
  );
  writeFileSync(
    join(dataRoot, 'config', 'providers', 'agent-openrouter.provider.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'agent-openrouter',
        displayName: 'Agent OpenRouter test local',
        kind: 'local',
        defaultModel: 'openai/gpt-5.2',
        models: ['openai/gpt-5.2'],
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(dataRoot, 'config', 'gateway.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'simulator',
                providerProfileId: 'agent-openrouter',
                providerModel: 'openai/gpt-5.2',
              },
            ],
          },
        ],
        requiredFeatures: [],
        extensions: {},
      },
      null,
      2
    )}\n`
  );

  await admitDataRootForBoot(dataRoot);
  const coreDb = openCoreDb(dataRoot, { freshInitialization: true });
  applyMigrations(coreDb);
  const localUserId = ensureLocalUser(coreDb);
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const parsedManifest = AuthoredAgentConfigSchema.parse(SIMULATOR_AGENT_MANIFEST);
  await admitTestNativeEnvironmentForRoot(coreDb, parsedManifest);
  await recordTestNativeRuntimeTarget(coreDb);

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup unexpectedly registered a synchronous membership reader.');
  }

  const fileAdmission = new FileStorageAdmission(dataRoot, () => 1_000_000_000n);
  getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, fileAdmission);
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const turnExecutor = new SimulatedTurnExecutor({ coreDb, fileAdmission });
  const app = createApp({
    coreDb,
    dataRoot,
    mode: 'local',
    runtimeConfigManager,
    fileAdmission,
    turnExecutor,
    nanoHostStorage,
  });

  const postOperation = async (
    name: string,
    body: Record<string, unknown>
  ): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
    const response = await app.request(`http://127.0.0.1/api/app/operations/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(typeof body.requestId === 'string' ? { 'x-openkit-request-id': body.requestId } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text) as Record<string, unknown> };
  };

  const createdWorkspace = await postOperation('workspace.create', {
    requestId: randomUUID(),
    name: 'RC3 Sched Dispatch WS',
  });
  if (createdWorkspace.status < 200 || createdWorkspace.status >= 300) {
    throw new Error(
      `workspace.create failed (${createdWorkspace.status}): ${JSON.stringify(createdWorkspace.json)}`
    );
  }
  const workspaceId = createdWorkspace.json.id as string;

  const createdThread = await postOperation('thread.create', {
    requestId: randomUUID(),
    workspaceId,
    name: 'RC3 Sched Dispatch Thread',
    visibility: 'workspace',
  });
  if (createdThread.status < 200 || createdThread.status >= 300) {
    throw new Error(
      `thread.create failed (${createdThread.status}): ${JSON.stringify(createdThread.json)}`
    );
  }
  const threadId = createdThread.json.id as string;

  const waitForSettledAdmission = async (turnId: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const entries = listSchedulerAdmissionEntriesForTurn(coreDb, {
        workspaceId,
        threadId,
        turnId,
      });
      const entry = entries[0];
      if (entry && entry.status !== 'queued') {
        return entry;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Scheduler admission entry for ${turnId} stayed queued: ${JSON.stringify(entries)}`
        );
      }
      await delay(20);
    }
  };

  const waitForTurnCompleted = async (turnId: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const reply = await postOperation('turn.read', { workspaceId, threadId, turnId });
      if (reply.status !== 200) {
        throw new Error(`turn.read failed (${reply.status}): ${JSON.stringify(reply.json)}`);
      }
      const attempts = listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId,
        threadId,
        turnId,
      });
      if (
        (reply.json.status === 'completed' || reply.json.status === 'failed') &&
        attempts.every((attempt) => attempt.phase === 'closed')
      ) {
        return reply.json;
      }
      if (Date.now() >= deadline) {
        return reply.json;
      }
      await delay(25);
    }
  };

  return {
    coreDb,
    localUserId,
    workspaceId,
    threadId,
    postOperation,
    waitForSettledAdmission,
    waitForTurnCompleted,
    listAttempts: (turnId: string) =>
      listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId,
        threadId,
        turnId,
      }),
    close: async () => {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
