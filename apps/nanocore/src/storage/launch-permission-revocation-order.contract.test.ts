// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as identity from '../auth/identity-storage.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { EMPTY_DIRECTORY } from '../files/workspace-collect-wire.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { readWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import type { NanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { OperationError } from '../operation-error-core.js';
import * as launchPermissionModule from '../runtime/launch-permission.js';
import { checkLaunchPermission, type WaitingLaunch } from '../runtime/launch-permission.js';
import * as workerContextModule from '../runtime/worker-context.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import {
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { copyRoot, disposeCores, joinWorkspace, ok } from '../test-support/core-process.js';
import { dispatchFor, workerDelegation } from '../test-support/goal-work.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  eventually,
  openBeforeTheHost,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { openWorkersWithSecret, storeSecret } from '../test-support/worker-secret.js';
import { vaultCredentialWriterOf } from '../vault/vault-native-codecs.js';
import * as vaultStorage from '../vault/vault-storage.js';
import { createVaultUnlockState, type VaultUnlockState } from '../vault/vault-unlock-state.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { commandInputHash } from './control-store-input.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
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
let queuedDataRoot: string;
let queuedWorkspaceId: string;
let queuedTaskThreadId: string;
let queuedTurnId: string;
let queuedGoalId: string;
let queuedCardId: string;
let adminUserId: string;
let revocableAdminTokenId: string;

/** The class and the code of a failure. Its message can hold a path or a private word. */
function failureClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  return `${error.name} ${'code' in error ? String(error.code) : 'without code'}`;
}

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { workspaceId, owner, administrator } = seed.team;
  queuedWorkspaceId = workspaceId;
  adminUserId = administrator.userId;

  const { core: heldCore } = await openBeforeTheHost(seed);
  queuedDataRoot = heldCore.dataRoot;
  await joinWorkspace(heldCore, workspaceId, owner, administrator);
  const { token: revocableAdminToken, tokenId } = await issueToken(
    heldCore,
    administrator,
    administrator,
    { scope: 'server-admin' }
  );
  revocableAdminTokenId = tokenId;

  const goalScript = (view: {
    readonly record: Parameters<typeof dispatchFor>[0] & {
      readonly cards: readonly unknown[];
      readonly tasks: readonly unknown[];
    };
    readonly results: readonly unknown[];
  }) =>
    view.record.cards.length > 0 && view.record.tasks.length + view.results.length === 0
      ? dispatchFor(view.record, 'Write the administrator guide.')
      : { text: 'Given.' };

  const heldReqId = randomUUID();
  queuedGoalId = `g_${heldReqId}`;
  const previousAnswer = provider.answer;
  provider.answer = (request) => {
    const userMessage = request.body.messages.findLast(
      ({ role }: { role: string }) => role === 'user'
    );
    const content =
      typeof userMessage?.content === 'string'
        ? userMessage.content
        : userMessage?.content?.map(({ text = '' }: { text?: string }) => text).join('');
    try {
      const parsed = JSON.parse(content ?? '') as { goal?: { goalId?: string } };
      if (parsed.goal?.goalId === queuedGoalId) {
        const results = request.body.messages
          .filter(({ role }: { role: string }) => role === 'tool')
          .map(({ content: toolContent }: { content: string | { text?: string }[] }) => {
            const text =
              typeof toolContent === 'string'
                ? toolContent
                : toolContent.map(({ text: part = '' }) => part).join('');
            try {
              return JSON.parse(text);
            } catch {
              return text;
            }
          });
        return goalScript({ record: parsed as never, results });
      }
    } catch {
      // Not a Goal Coordinator prompt.
    }
    return previousAnswer(request);
  };

  try {
    const { goal: heldGoal } = ok(
      await heldCore.call(
        'goal.create',
        {
          workspaceId,
          intent: 'Deterministic launch permission split-read control',
          delegation: workerDelegation(workspaceId, queuedGoalId),
        },
        { authorization: `Bearer ${revocableAdminToken}` },
        heldReqId
      )
    );
    const heldAddress = { workspaceId, goalId: heldGoal.goalId, threadId: heldGoal.threadId };
    ok(
      await heldCore.call(
        'goal.card.create',
        { ...heldAddress, description: 'Write the guide', disposition: 'selected' },
        administrator.session
      )
    );
    const queuedView = await eventually('queued Task before Core stop', async () => {
      const view = ok(await heldCore.call('goal.read', heldAddress, administrator.session));
      const task = view.tasks[0] as
        | { readonly threadId: string; readonly turns: readonly { readonly turnId: string }[] }
        | undefined;
      const firstCard = view.cards[0] as { readonly cardId: string } | undefined;
      const taskTurnId = task?.turns[0]?.turnId;
      if (!task || !firstCard || !taskTurnId) return undefined;
      const { items } = ok(
        await heldCore.call(
          'thread.items',
          { workspaceId, threadId: heldGoal.threadId },
          administrator.session
        )
      ) as {
        readonly items: readonly {
          readonly type?: string;
          readonly turnId?: string;
          readonly goalHandoff?: { readonly turnId?: string };
        }[];
      };
      const handoff = items.find(
        (item) => item.type === 'agent-handoff' && item.goalHandoff?.turnId === taskTurnId
      );
      if (!handoff?.turnId) return undefined;
      const coordinatorTurn = ok(
        await heldCore.call(
          'turn.read',
          { workspaceId, threadId: heldGoal.threadId, turnId: handoff.turnId },
          administrator.session
        )
      ) as { readonly status?: string; readonly completedAt?: string | null };
      if (coordinatorTurn.status !== 'completed' || !coordinatorTurn.completedAt) return undefined;
      const queuedTurn = ok(
        await heldCore.call(
          'turn.read',
          { workspaceId, threadId: task.threadId, turnId: taskTurnId },
          administrator.session
        )
      ) as { readonly startWait?: { readonly reason?: string } };
      if (queuedTurn.startWait?.reason !== 'no_host_connected') return undefined;
      return { task, cardId: firstCard.cardId };
    });
    queuedCardId = queuedView.cardId;
    queuedTaskThreadId = queuedView.task.threadId;
    queuedTurnId = queuedView.task.turns[0]!.turnId;
  } finally {
    provider.answer = previousAnswer;
    await heldCore.stop();
  }
}, 240_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients();
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

function waitingLaunch(): WaitingLaunch {
  return {
    turn: {
      workspaceId: queuedWorkspaceId,
      threadId: queuedTaskThreadId,
      turnId: queuedTurnId,
    },
    storedTurn: {
      triggerActor: {
        kind: 'agent',
        id: GOAL_COORDINATOR_AGENT_ID,
        responsibleUserId: adminUserId,
      },
      agentId: WORKER_AGENT,
    },
    start: {
      credential: { kind: 'token', id: revocableAdminTokenId },
      serverAdminTokenId: revocableAdminTokenId,
    },
    queueEntryId: '',
  };
}

async function revokeAdminToken(dataRoot: string): Promise<void> {
  const result = await identity.applyAccessTokenLifecycleOffMain(dataRoot, {
    kind: 'revoke',
    actor: {
      kind: 'session',
      userId: adminUserId,
      adminTokenId: revocableAdminTokenId,
    },
    tokenId: revocableAdminTokenId,
  });
  expect(result.kind).toBe('revoke');
}

/** A runner of Worker Turns on this Data Root, as Core has it, with a ready Host that `exchange` stands for. */
async function openRunner(
  dataRoot: string,
  runtimeConfig: Awaited<ReturnType<typeof openRuntimeConfig>>,
  exchange: object,
  vault: VaultUnlockState = {} as never
) {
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
  const physicalEpoch = allocateEntityId('hepoch');
  const connectionGeneration = target.connectionGeneration + 1;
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
  const inspectImage = async () => ({
    imageDigest: imageEnv.defaults!.imageDigest,
    layout: LAYOUT,
    layoutDigest: workerStorageLayoutDigest(LAYOUT),
    environmentDefaults: {
      defaultsDigest: imageEnv.defaults!.defaultsDigest,
      values: imageEnv.defaults!.values,
    },
  });
  const shutdown = new AbortController();
  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => readiness,
      watchEpochEnd: () => () => {},
      objectExchange: exchange,
    } as unknown as HostsCoreModule,
    gateway,
    runtimeConfig,
    runtimeEffects: { inspectImage, inspectStorage: vi.fn() },
    broker,
    vault,
    shutdown: shutdown.signal,
  });
  const stop = async () => {
    shutdown.abort();
    await runner.stop();
  };
  return { runner, broker, stop };
}

describe('Launch permission authority ordering across Goal task scope reads (A-POL-74, 2bcd5a13)', () => {
  it('returns workspace_access_denied when the initiating server-admin Token is revoked deterministically between Read 1 (authority) and Read 2 (goal task scope)', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const client = getCoreStorageClient(dataRoot);
    const originalRead = client.read.bind(client);
    let revokedBetweenReads = false;

    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, options) => {
      if (op === goalTaskOperations.ops.scope && !revokedBetweenReads) {
        revokedBetweenReads = true;
        await revokeAdminToken(dataRoot);
      }
      return originalRead(target, op, payload, options);
    });

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(revokedBetweenReads).toBe(true);
    expect(permission).toMatchObject({
      kind: 'refused',
      refusal: { code: 'workspace_access_denied' },
    });
  });

  it('returns workspace_access_denied when the initiating server-admin Token is revoked before Read 1', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    await revokeAdminToken(dataRoot);

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission).toMatchObject({
      kind: 'refused',
      refusal: { code: 'workspace_access_denied' },
    });
  });

  it('preserves goal_task_not_allowed when caller authority remains valid but the Goal delegation has expired', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const { sqlite } = openWorkspaceDbBesideCore(dataRoot, queuedWorkspaceId);
    try {
      const changed = sqlite
        .prepare(`UPDATE work_policy_statements SET not_after_ms = ? WHERE anchor_id = ?`)
        .run(Date.parse('2020-01-01T00:00:00.000Z'), queuedGoalId).changes;
      expect(changed).toBeGreaterThan(0);
    } finally {
      sqlite.close();
    }

    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission).toMatchObject({
      kind: 'refused',
      refusal: { code: 'goal_task_not_allowed' },
    });
  });

  it('returns unavailable rather than masking an unavailable authority recheck after lost delegation', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const client = getCoreStorageClient(dataRoot);
    const originalRead = client.read.bind(client);
    const originalMembershipRead = identity.readWorkspaceMembershipOffMain;
    let revokedBetweenReads = false;

    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, options) => {
      if (op === goalTaskOperations.ops.scope && !revokedBetweenReads) {
        revokedBetweenReads = true;
        await revokeAdminToken(dataRoot);
      }
      return originalRead(target, op, payload, options);
    });

    vi.spyOn(identity, 'readWorkspaceMembershipOffMain').mockImplementation(async (root, input) => {
      if (revokedBetweenReads && root === dataRoot) {
        throw new OperationError(
          'operation_unavailable',
          'Simulated authority storage outage during recheck.',
          503
        );
      }
      return originalMembershipRead(root, input);
    });

    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(revokedBetweenReads).toBe(true);
    expect(permission.kind).toBe('unavailable');
  });

  it('keeps non-delegation refusals like card_cancelled intact without reclassifying or masking them', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const { sqlite } = openWorkspaceDbBesideCore(dataRoot, queuedWorkspaceId);
    try {
      const row = sqlite
        .prepare(`SELECT payload_json FROM goal_cards WHERE goal_id = ? AND card_id = ?`)
        .get(queuedGoalId, queuedCardId) as { readonly payload_json: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.payload_json) as Record<string, unknown>;
      parsed.stopping = {
        reason: 'Card cancelled in control test.',
        at: '2026-12-28T00:00:00.000Z',
        actorId: adminUserId,
      };
      sqlite
        .prepare(`UPDATE goal_cards SET payload_json = ? WHERE goal_id = ? AND card_id = ?`)
        .run(JSON.stringify(parsed), queuedGoalId, queuedCardId);
    } finally {
      sqlite.close();
    }

    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const membershipSpy = vi.spyOn(identity, 'readWorkspaceMembershipOffMain');
    const permission = await checkLaunchPermission(
      { dataRoot, runtimeConfig, automationStore: undefined },
      waitingLaunch()
    );

    expect(permission).toMatchObject({ kind: 'refused', refusal: { code: 'card_cancelled' } });
    // Initial evaluateTurnStartAuthority + workspaceUserCaller read membership; no lost-delegation recheck.
    expect(membershipSpy).toHaveBeenCalledTimes(2);
  });

  it('refuses with workspace_access_denied and starts zero Host turns when Token revocation lands after checkLaunchPermission returns allowed and before readerOf reads live authority (A-POL-74, 710f17d5)', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });

    const startSandboxSpy = vi.fn(async () => {
      throw new Error('No Host Turn should start after Token revocation.');
    });

    /** What each check of the permission decided, or how it failed. A failed case prints it. */
    const decisions: string[] = [];
    let revokedBeforeReaderOf = false;
    const origCheck = launchPermissionModule.checkLaunchPermission;
    vi.spyOn(launchPermissionModule, 'checkLaunchPermission').mockImplementation(
      async (...args) => {
        try {
          const result = await origCheck(...args);
          const reason =
            result.kind === 'refused'
              ? ` ${result.refusal.code}`
              : result.kind === 'unavailable'
                ? ` ${failureClass(result.cause)}`
                : '';
          decisions.push(`${result.kind}${reason}`);
          return result;
        } catch (error) {
          decisions.push(`threw ${failureClass(error)}`);
          throw error;
        }
      }
    );

    const origReaderOf = workerContextModule.readerOf;
    vi.spyOn(workerContextModule, 'readerOf').mockImplementation(async (owner, run) => {
      if (decisions.includes('allowed') && !revokedBeforeReaderOf) {
        revokedBeforeReaderOf = true;
        await revokeAdminToken(dataRoot);
      }
      return origReaderOf(owner, run);
    });

    const { runner, stop } = await openRunner(dataRoot, runtimeConfig, {
      waitForSessionReady: async () => {},
      startSandboxObject: startSandboxSpy,
      stopSandboxObject: vi.fn(async () => {}),
    });

    try {
      await runner.recover();
      runner.start();

      const scope = workspaceHistory(dataRoot, queuedWorkspaceId, CORE_CALLER);
      const ended = await eventually(
        'recovered Goal Turn fails after revocation before readerOf',
        async () => {
          const meta = await getTurnMetadata(scope, queuedTurnId);
          return meta?.status === 'failed' ? meta : undefined;
        }
      );

      // No Host start, whatever the Turn ended with. Then one comparison, so that a failure shows all three.
      expect(startSandboxSpy).not.toHaveBeenCalled();
      expect({ decisions, revokedBeforeReaderOf, endedAs: ended.error?.code }).toEqual({
        decisions: expect.arrayContaining(['allowed']),
        revokedBeforeReaderOf: true,
        endedAs: 'workspace_access_denied',
      });
    } finally {
      await stop();
    }
  });

  it('preserves authorized intact readerOf and keeps still-authorized missing Thread as source_unavailable (710f17d5)', async () => {
    const dataRoot = await copyRoot(queuedDataRoot);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });

    const runFor = (threadId: string) => ({
      workspaceId: queuedWorkspaceId,
      turn: {
        id: queuedTurnId,
        threadId,
        triggerActor: {
          kind: 'agent' as const,
          id: GOAL_COORDINATOR_AGENT_ID,
          responsibleUserId: adminUserId,
        },
      },
      agentId: WORKER_AGENT,
      launchId: `wl_${randomUUID()}`,
      packageSnapshotId: `wps_${randomUUID()}`,
      requestId: randomUUID(),
      authority: {
        workspaceId: queuedWorkspaceId,
        triggerActor: {
          kind: 'agent' as const,
          id: GOAL_COORDINATOR_AGENT_ID,
          responsibleUserId: adminUserId,
        },
        credentialRef: { kind: 'token' as const, id: revocableAdminTokenId },
        serverAdminTokenId: revocableAdminTokenId,
      },
    });

    // Intact authorized control: live Token + real Thread succeeds.
    const liveReader = await workerContextModule.readerOf(
      { dataRoot, runtimeConfig },
      runFor(queuedTaskThreadId)
    );
    expect(liveReader.caller.kind).toBe('user');
    if (liveReader.caller.kind === 'user') {
      expect(liveReader.caller.isDeploymentAdministrator).toBe(true);
    }

    // Still-authorized missing Thread control: live Token + missing Thread stays source_unavailable (409).
    let missingErr: unknown;
    try {
      await workerContextModule.readerOf(
        { dataRoot, runtimeConfig },
        runFor(allocateEntityId('th'))
      );
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(OperationError);
    expect((missingErr as OperationError).code).toBe('source_unavailable');
    expect((missingErr as OperationError).status).toBe(409);
  });
});

describe('A secret file on its way while nobody knows whether its Workspace is archived', () => {
  // A-VLT-13
  const FIRST = `synthetic-first-${randomUUID()}`;
  const SECOND = `synthetic-second-${randomUUID()}`;
  const STARTED = ['session.open', 'turn.start'];
  let root: string;
  let task: WorkerTask;
  let referenceId: string;

  beforeAll(async () => {
    const secret = await storeSecret(seed, FIRST, 'runtime-file');
    ({ referenceId } = secret);
    const { core, host } = await openWorkersWithSecret(seed, secret);
    await host.disconnect();
    const { workspaceId, owner } = seed.team;
    task = await startTask(core, workspaceId, owner);
    await eventually('the Turn to wait for a Host', async () => {
      const { startWait } = await readTask(core, task, owner);
      return startWait?.reason === 'no_host_connected' ? true : undefined;
    });
    root = core.dataRoot;
    await core.stop();
  }, 120_000);

  /** Core checks the secret when it offers the file to the Host, and again when the Host fetches it. */
  type Moment = 'offers the file' | 'gives its bytes';
  const MOMENTS: readonly Moment[] = ['offers the file', 'gives its bytes'];

  /**
   * Starts the waiting Turn on a Host that proves each secret file, with a Worker that works until it is
   * asked to end. Core cannot end the first check of the secret at the moment that the case names.
   */
  async function startWithHeldCheck(slot: string, held: Moment) {
    const dataRoot = await copyRoot(root);
    const runtimeConfig = await openRuntimeConfig({ dataRoot });
    const vault = createVaultUnlockState({ dataRoot });
    const { keyFilePath } = runtimeConfig.current().openKitConfig.vault?.encryptedFile ?? {};
    await vault.unlock({ keyFilePath: keyFilePath! });

    const check = Promise.withResolvers<void>();
    const checkMayEnd = Promise.withResolvers<void>();
    let isHeldCheck = false;
    const readReference = vaultStorage.getGrantedReferenceOffMain;
    vi.spyOn(vaultStorage, 'getGrantedReferenceOffMain').mockImplementation(async (...args) => {
      const reference = await readReference(...args);
      if (isHeldCheck) {
        isHeldCheck = false;
        check.resolve();
        await checkMayEnd.promise;
      }
      return reference;
    });

    const secretFiles: string[] = [];
    const removals: string[] = [];
    let protection: unknown;
    const exchange: Partial<NanoHostObjectExchange> = {
      waitForSessionReady: async () => {},
      startSandboxObject: async ({ spec }) => {
        const { credentialBindings } = spec.createInput as {
          credentialBindings: { requiredProtection: unknown }[];
        };
        protection = credentialBindings[0]!.requiredProtection;
        return { state: 'created' };
      },
      awaitSandboxBridgeOpen: async () => ({}),
      closeSandboxBridge: async () => ({}),
      stopSandboxObject: async ({ incarnationId, originPhysicalEpoch }) => {
        removals.push(incarnationId);
        return {
          ...{ state: 'deleted', proofKind: 'exact', incarnationId, sandboxId: incarnationId },
          ...{ originPhysicalEpoch, observingPhysicalEpoch: originPhysicalEpoch },
        };
      },
      // As the real exchange: it asks at both moments, a refusal of the bytes reaches the caller only as a
      // failed transfer, and the mark of the handover comes right before the bytes.
      runTransferObject: async ({ spec, importPayload, beforeDelivery }) => {
        if (spec.operation === 'collect') return { outcome: 'baseline', head: EMPTY_DIRECTORY };
        const isSecret = spec.operation === 'import' && spec.credentialSlot === true;
        const isHeldFile = isSecret && spec.slot === slot;
        isHeldCheck = isHeldFile && held === 'offers the file';
        await (await beforeDelivery?.())?.();
        try {
          let handOver: (() => void) | undefined;
          isHeldCheck = isHeldFile && held === 'gives its bytes';
          const recheck = await beforeDelivery?.((mark) => {
            handOver = mark;
          });
          await recheck?.();
          handOver?.();
        } catch {
          throw new Error('The Host did not get the bytes of this file.');
        }
        if (!isSecret) return {};
        secretFiles.push(Buffer.from(importPayload!.body!).toString('utf8'));
        return { credentialProtection: protection };
      },
    };
    const { runner, broker, stop } = await openRunner(dataRoot, runtimeConfig, exchange, vault);
    onTestFinished(stop);
    const commands: string[] = [];
    let launchId = '';
    const untilAborted = (signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
    vi.spyOn(broker, 'waitForCompatiblePoll').mockResolvedValue(undefined);
    vi.spyOn(broker, 'waitForFinalStatus').mockImplementation((_snapshot, signal) =>
      untilAborted(signal)
    );
    vi.spyOn(broker, 'sendHarnessCommand').mockImplementation(
      async (_sandbox, operation, body, signal) => {
        commands.push(operation);
        const handle = { nativeHandleDigest: null, nativeHandleState: 'pending' };
        if (operation === 'session.open') {
          ({ launchId } = body as { launchId: string });
          const opened = { ...handle, state: 'open', maxActiveTurns: 1 };
          return { disposition: 'succeeded', body: opened } as never;
        }
        if (operation === 'turn.start')
          return { disposition: 'succeeded', body: { ...handle, state: 'started' } } as never;
        return untilAborted(signal);
      }
    );

    const { workspaceId, threadId, turnId } = task;
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    /** What the Host and the Worker got from Core, and how the Turn ended. */
    const seen = async () => {
      const turn = await getTurnMetadata(history, turnId);
      const ending = turn?.completedAt ? (turn.error?.code ?? turn.status) : null;
      return {
        secretFiles: [...secretFiles],
        commands: [...commands],
        removals: removals.length,
        ending,
      };
    };
    /** Nobody decides about the archive yet, and the check ends. Core must then only wait. */
    const undecided = async (work: Promise<unknown>) => {
      await Promise.race([
        check.promise,
        work.then(() => {
          throw new Error('Core did not check the secret.');
        }),
      ]);
      const before = await seen();
      tell('pending', 1);
      checkMayEnd.resolve();
      // A runner that does not wait needs less time than this to go on or to give up.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(await seen()).toEqual({ ...before, removals: 0, ending: null });
      return before;
    };
    const tell = (state: 'pending' | 'active' | 'archiving', revision: number) =>
      runner.workspaceArchive(workspaceId, 1, state, revision);
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const actor = { kind: 'user', id: adminUserId } as const;
    const changeSecret = async (material: string) => {
      const reference = await vaultStorage.getVaultReferenceOffMain(dataRoot, owner, referenceId);
      await vault.backend().rotate({ reference: reference!, material }, (currentVersion, sealed) =>
        vaultStorage.advanceVaultReferenceOffMain(dataRoot, {
          ...{ owner, actor, referenceId, currentVersion, sealed },
          expectedWriterGeneration: vaultCredentialWriterOf(reference!).generation,
        })
      );
    };
    const withdrawSecret = () =>
      vaultStorage.revokeVaultReferenceOffMain(dataRoot, { owner, actor, referenceId });
    /** Gives the running Worker the second version of its file. */
    const replaceFile = async () => {
      const [use] = await vaultStorage.listWorkspaceWorkerUsesOffMain(dataRoot, workspaceId, {
        launchId,
      });
      const replacement = { useId: use!.useId, materialVersion: 2, requestId: randomUUID() };
      return runner.replaceSecretFile(
        { workspaceId, threadId, launchId },
        replacement,
        async () => {}
      );
    };
    await runner.recover();
    runner.start();
    return { seen, tell, undecided, changeSecret, withdrawSecret, replaceFile };
  }

  /** A Turn whose first secret file is on its way. */
  async function undecidedBeforeTheStart(held: Moment) {
    const started = await startWithHeldCheck('runtime-credential', held);
    const ended = eventually('the end of the Turn', async () =>
      (await started.seen()).ending === null ? undefined : true
    );
    ended.catch(() => undefined);
    const before = await started.undecided(ended);
    expect(before).toMatchObject({ secretFiles: [], commands: [] });
    return started;
  }

  /** A Worker at work with the first version, whose second version is on its way. */
  async function undecidedDuringAReplacement(held: Moment) {
    const started = await startWithHeldCheck('runtime-credential-replace', held);
    const atWork = { secretFiles: [FIRST], commands: STARTED, removals: 0, ending: null };
    await expect.poll(started.seen, { timeout: 30_000 }).toEqual(atWork);
    await started.changeSecret(SECOND);
    const replaced = started.replaceFile();
    replaced.catch(() => undefined);
    expect(await started.undecided(replaced)).toEqual(atWork);
    return { ...started, atWork, replaced };
  }

  it.each(MOMENTS)(
    'hands the file over once and starts the Worker when the Workspace stays active (Core %s)',
    async (moment) => {
      const { seen, tell } = await undecidedBeforeTheStart(moment);
      tell('active', 1);
      await expect
        .poll(seen, { timeout: 30_000 })
        .toEqual({ secretFiles: [FIRST], commands: STARTED, removals: 0, ending: null });
    },
    60_000
  );

  it.each(MOMENTS)(
    'never hands the file over and removes the Sandbox when the Workspace is archived (Core %s)',
    async (moment) => {
      const { seen, tell } = await undecidedBeforeTheStart(moment);
      tell('archiving', 2);
      await expect
        .poll(seen, { timeout: 30_000 })
        .toEqual({ secretFiles: [], commands: [], removals: 1, ending: 'turn_interrupted' });
    },
    60_000
  );

  it.each(MOMENTS)(
    'never hands the file over when its secret was withdrawn before the Workspace stays active (Core %s)',
    async (moment) => {
      const { seen, tell, withdrawSecret } = await undecidedBeforeTheStart(moment);
      await withdrawSecret();
      tell('active', 1);
      await expect
        .poll(seen, { timeout: 30_000 })
        .toEqual({ secretFiles: [], commands: [], removals: 1, ending: expect.any(String) });
    },
    60_000
  );

  it.each(MOMENTS)(
    'gives a running Worker the new version once when the Workspace stays active (Core %s)',
    async (moment) => {
      const { seen, tell, atWork, replaced } = await undecidedDuringAReplacement(moment);
      tell('active', 1);
      expect(await replaced).toMatchObject({ materialVersion: 2 });
      expect(await seen()).toEqual({ ...atWork, secretFiles: [FIRST, SECOND] });
    },
    60_000
  );

  it.each(MOMENTS)(
    'leaves a running Worker its file when a newer version came before the Workspace stays active (Core %s)',
    async (moment) => {
      const { seen, tell, atWork, replaced, changeSecret } =
        await undecidedDuringAReplacement(moment);
      await changeSecret(`synthetic-third-${randomUUID()}`);
      tell('active', 1);
      await expect(replaced).rejects.toMatchObject({ code: 'credential_material_changed' });
      expect(await seen()).toEqual(atWork);
    },
    60_000
  );
});
