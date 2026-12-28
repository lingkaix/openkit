// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as identity from '../auth/identity-storage.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import * as access from '../history/thread-access.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import { OperationError } from '../operation-error-core.js';
import { readActiveCompiledPolicyInTx } from '../policy/policy-revision-kind.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { copyRoot, disposeCores, startCore } from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, WORKER_AGENT, type WorkerSeed } from '../test-support/outside-host.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { controlStoreFor } from './control-store.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { openWorkspaceDbBesideCore } from './test-support/databases-beside-core.js';

const STORE_ID = '0'.repeat(64);
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

let provider: ModelProvider;
let seed: WorkerSeed;

let restrictedThreadId: string;
let openRevisionId: string;
let restrictedRevisionId: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, owner } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    restrictedThreadId = await restrictThread(core, workspaceId, owner);
  } finally {
    await core.stop();
  }

  // A stopped copy has lost its Policy head but retains both genuine revisions.
  const { sqlite } = openWorkspaceDbBesideCore(dataRoot, workspaceId);
  try {
    const { revision } = controlStoreFor(sqlite).read((tx) =>
      readActiveCompiledPolicyInTx(tx, { kind: 'workspace', workspaceId })
    );
    if (!revision.predecessorRevisionId)
      throw new Error('Expected a published Thread restriction.');
    openRevisionId = revision.predecessorRevisionId;
    restrictedRevisionId = revision.revisionId;
    sqlite.transaction(() => {
      const trigger = sqlite
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='policy_heads_no_delete'"
        )
        .pluck()
        .get();
      if (typeof trigger !== 'string') throw new Error('Expected the Policy head deletion guard.');
      sqlite.exec('DROP TRIGGER policy_heads_no_delete');
      expect(
        sqlite
          .prepare(
            "DELETE FROM policy_heads WHERE scope_kind='workspace' AND scope_id=? AND revision_id=?"
          )
          .run(workspaceId, restrictedRevisionId).changes
      ).toBe(1);
      sqlite.exec(trigger);
    })();
  } finally {
    sqlite.close();
  }
});

function restoreOpenHead(dataRoot: string) {
  const { workspaceId } = seed.team;
  const { sqlite } = openWorkspaceDbBesideCore(dataRoot, workspaceId);
  try {
    sqlite
      .prepare(
        "INSERT INTO policy_heads (scope_kind, scope_id, revision_id) VALUES ('workspace', ?, ?)"
      )
      .run(workspaceId, openRevisionId);
  } finally {
    sqlite.close();
  }
}

function applyRestriction(dataRoot: string) {
  const { workspaceId } = seed.team;
  const { sqlite } = openWorkspaceDbBesideCore(dataRoot, workspaceId);
  try {
    expect(
      sqlite
        .prepare(
          "UPDATE policy_heads SET revision_id=? WHERE scope_kind='workspace' AND scope_id=? AND revision_id=?"
        )
        .run(restrictedRevisionId, workspaceId, openRevisionId).changes
    ).toBe(1);
  } finally {
    sqlite.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

async function setupSeededRunner(
  options: {
    readonly dataRoot?: string | undefined;
    readonly onMissingHead?: () => void;
    readonly restrictAtSync?: boolean;
  } = {}
) {
  seed.needHost();
  const dataRoot = options.dataRoot ?? (await copyRoot(seed.team.dataRoot));
  const { workspaceId, owner } = seed.team;
  const runtimeConfig = createRuntimeConfigManager({ dataRoot });

  const target = await readNanoHostRuntimeTargetOffMain(dataRoot);
  if (!target) throw new Error('Seeded NanoHost target missing.');
  const agent = runtimeConfig.current().agentManifests.find((item) => item.id === WORKER_AGENT);
  if (!agent || agent.runtime.kind === 'assistant') {
    throw new Error('Seeded Worker agent manifest missing.');
  }
  const pinnedDigest =
    agent.runtime.image.kind === 'reference' &&
    /^sha256:[0-9a-f]{64}$/.test(agent.runtime.image.ref)
      ? agent.runtime.image.ref
      : null;
  const imageEnv = await readWorkerImageEnvironmentOffMain(dataRoot, {
    imageDigest: pinnedDigest,
    inputDigest: commandInputHash(materializeRuntimeImage(agent.runtime.image)),
    mode: 'defaults',
  });
  if (!imageEnv.defaults) throw new Error('Seeded Worker image environment defaults missing.');

  const now = new Date().toISOString();
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    observedAt: now,
  });
  const connectionGeneration = target.connectionGeneration + 1;
  const physicalEpoch = allocateEntityId('hepoch');
  const receiptStoreId = target.receiptStoreId ?? STORE_ID;
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    connectionGeneration,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId,
    hostSequence: 1,
    observedAt: now,
    slotCount: 2,
  });

  const shutdown = new AbortController();

  if (options.onMissingHead) {
    const read = identity.readWorkspaceMembershipOffMain;
    vi.spyOn(identity, 'readWorkspaceMembershipOffMain').mockImplementation(async (root, input) => {
      try {
        return await read(root, input);
      } catch (error) {
        if (
          root === dataRoot &&
          input.workspaceId === workspaceId &&
          error instanceof OperationError &&
          error.storageCheck === 'policy-head-missing-with-revisions'
        ) {
          options.onMissingHead?.();
        }
        throw error;
      }
    });
  }
  if (options.restrictAtSync) restoreOpenHead(dataRoot);
  let restricted = false;
  const readiness = {
    targetId: target.targetId,
    deploymentId: target.deploymentId,
    physicalEpoch,
    receiptStoreId,
    connectionGeneration,
    transportRevision: 5,
    readySince: now,
    maxSlots: 2,
    supportedFeatures: [],
  };

  const gateway = {
    dispatcher: {} as never,
    providerCredentialConfigured: () => true,
    observeSupply: async () => ({
      providerCredentialConfigured: () => true,
      subscriptionAccounts: undefined,
    }),
    workerMcpGateway: {
      listServersForWorkspace: async () => [],
    },
  } as unknown as GatewayModule;

  const broker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });

  const inspectImageSpy = vi.fn(async () => ({
    imageDigest: imageEnv.defaults!.imageDigest,
    layout: LAYOUT,
    layoutDigest: workerStorageLayoutDigest(LAYOUT),
    environmentDefaults: {
      defaultsDigest: imageEnv.defaults!.defaultsDigest,
      values: imageEnv.defaults!.values,
    },
  }));

  const startSandboxSpy = vi.fn(async () => {
    throw new Error('Test stops before Sandbox creation.');
  });

  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: async () => {
          if (options.restrictAtSync && !restricted) {
            applyRestriction(dataRoot);
            restricted = true;
          }
        },
        startSandboxObject: startSandboxSpy,
        stopSandboxObject: vi.fn(async () => {
          throw new Error('Test stops before Sandbox deletion.');
        }),
      },
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: {
      inspectImage: inspectImageSpy,
      inspectStorage: vi.fn(),
    },
    broker,
    vault: {} as never,
    shutdown: shutdown.signal,
  });

  await runner.recover();
  runner.start();

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function enqueueTurn(label: string, existingThreadId?: string) {
    const ts = new Date().toISOString();
    const threadId =
      existingThreadId ??
      (
        await createThread(scope, {
          id: allocateEntityId('th'),
          owner: threadOwner,
          name: label,
          preview: label,
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: ts,
          updatedAt: ts,
        } as never)
      ).id;
    const turnId = allocateEntityId('tu');
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: threadOwner,
        threadId,
        triggerActor: { kind: 'user', id: owner.userId },
        agentId: WORKER_AGENT,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: label,
      start: false,
      captureCoverage: { scope: 'server', value: 'on' },
    });
    await recordTurn(scope, turnId, {
      items: [
        {
          id: workerInputId(turnId),
          owner: threadOwner,
          threadId,
          turnId,
          type: 'user-message',
          status: 'completed',
          createdAt: ts,
          completedAt: ts,
          actor: { kind: 'user', id: owner.userId },
          text: label,
        } as never,
      ],
    });
    await runner.turnExecution.begin(
      { workspaceId, threadId, turnId },
      {
        requestId: randomUUID(),
        modelId: null,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId, turnId };
  }

  return {
    dataRoot,
    scope,
    inspectImageSpy,
    startSandboxSpy,
    enqueueTurn,
    restrictionApplied: () => restricted,
    abortShutdown: () => shutdown.abort(),
    stopOnly: async () => {
      shutdown.abort();
      await runner.stop();
    },
    close: async () => {
      shutdown.abort();
      await runner.stop();
      await shutdownAllCoreStorageClients({ drain: true });
    },
  };
}

describe('a Turn waits and retries when launch authority facts are unreadable', () => {
  it('keeps the Turn waiting while facts are temporarily unreadable and proceeds once readable', async () => {
    // A-POL-67, A-POL-104
    let hiddenReads = 0;
    const ctx = await setupSeededRunner({
      onMissingHead: () => {
        hiddenReads += 1;
      },
    });

    try {
      const turn = await ctx.enqueueTurn('Temporary unreadable facts');
      await expect.poll(() => hiddenReads, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      const waitingMeta = await getTurnMetadata(ctx.scope, turn.turnId);
      expect(waitingMeta?.status).toBe('pending');
      expect(waitingMeta?.error).toBeNull();

      restoreOpenHead(ctx.dataRoot);
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it('ends the Turn as unavailable after the retry bound without launching and unblocks the Thread', async () => {
    // A-POL-67, A-POL-104
    let hiddenReads = 0;
    const ctx = await setupSeededRunner({
      onMissingHead: () => {
        hiddenReads += 1;
      },
    });

    try {
      const first = await ctx.enqueueTurn('Persistent unreadable facts');
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, first.turnId))?.status, {
          timeout: 25_000,
        })
        .toBe('failed');
      expect(hiddenReads).toBeGreaterThanOrEqual(2);
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      const failedMeta = await getTurnMetadata(ctx.scope, first.turnId);
      expect(failedMeta?.error?.code).toBe('operation_unavailable');
      expect(failedMeta?.error?.code).not.toBe('workspace_access_denied');

      restoreOpenHead(ctx.dataRoot);
      await ctx.enqueueTurn('Follow-up after facts recover', first.threadId);
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
    } finally {
      await ctx.close();
    }
  }, 45_000);

  it('does not launch when Core stops while facts cannot be read, and gives the Turn its true end after restart', async () => {
    // A-POL-67, A-POL-104
    let hiddenReads = 0;
    const firstRunner = await setupSeededRunner({
      onMissingHead: () => {
        hiddenReads += 1;
      },
    });

    let restartedRunner: Awaited<ReturnType<typeof setupSeededRunner>> | null = null;
    try {
      const turn = await firstRunner.enqueueTurn(
        'Waiting across Core stop while unreadable',
        restrictedThreadId
      );
      await expect.poll(() => hiddenReads, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
      expect(firstRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(firstRunner.startSandboxSpy).not.toHaveBeenCalled();

      await firstRunner.stopOnly();
      expect(firstRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(firstRunner.startSandboxSpy).not.toHaveBeenCalled();
      expect((await getTurnMetadata(firstRunner.scope, turn.turnId))?.status).toBe('pending');

      // After Core restarts with facts readable and the Thread closed, the Turn gets its true refused end.
      restoreOpenHead(firstRunner.dataRoot);
      applyRestriction(firstRunner.dataRoot);
      restartedRunner = await setupSeededRunner({ dataRoot: firstRunner.dataRoot });
      await expect
        .poll(async () => (await getTurnMetadata(restartedRunner!.scope, turn.turnId))?.status, {
          timeout: 10_000,
        })
        .toBe('failed');
      const ended = await getTurnMetadata(restartedRunner.scope, turn.turnId);
      expect(ended?.error?.code).toBe('workspace_access_denied');
      expect(restartedRunner.inspectImageSpy).not.toHaveBeenCalled();
      expect(restartedRunner.startSandboxSpy).not.toHaveBeenCalled();
    } finally {
      if (restartedRunner) await restartedRunner.close();
      else await firstRunner.close();
    }
  });

  it('records a proved refusal even when Core stops during the permission check, without launching', async () => {
    // A-POL-67, A-POL-104
    let abortedDuringRefusal = false;
    const ctx = await setupSeededRunner({ restrictAtSync: true });
    // Stop after the real authority read proves refusal, before checkLaunchPermission returns it.
    const evaluate = access.evaluateTurnStartAuthority;
    vi.spyOn(access, 'evaluateTurnStartAuthority').mockImplementation(async (...args) => {
      const decision = await evaluate(...args);
      if (
        args[0].dataRoot === ctx.dataRoot &&
        ctx.restrictionApplied() &&
        decision === null &&
        !abortedDuringRefusal
      ) {
        abortedDuringRefusal = true;
        ctx.abortShutdown();
      }
      return decision;
    });

    try {
      const turn = await ctx.enqueueTurn('Refused while Core stops', restrictedThreadId);
      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turn.turnId))?.status, {
          timeout: 10_000,
        })
        .toBe('failed');
      expect(abortedDuringRefusal).toBe(true);
      const ended = await getTurnMetadata(ctx.scope, turn.turnId);
      expect(ended?.error?.code).toBe('workspace_access_denied');
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
      expect(ctx.startSandboxSpy).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  });
});
