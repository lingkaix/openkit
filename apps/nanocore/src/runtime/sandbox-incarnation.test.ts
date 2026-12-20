import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { entityIdPattern } from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig, type RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { testNanoHostRecoveryJoins } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { fixtureSandboxIdentity } from '../test-support/sandbox-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  CreateReceiptLiveResultSchema,
  liveCreateReceiptOutcome,
} from './nanohost-create-receipt.js';
import {
  createNanoHostEffectRequest,
  nanoHostIncarnationIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import {
  NanoHostEffectNotEnqueuedError,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';

const id = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
describe('Core-issued Sandbox identity', () => {
  it('addresses the original by full ID across packages and replays the same command', () => {
    const issue = (packageSnapshotId: string) =>
      createNanoHostEffectRequest(
        {
          backendSessionId: id,
          packageSnapshotId,
        },
        'attempt',
        'bridge.close',
        { sandboxId: id, attachmentGeneration: 2 }
      );
    const original = issue('first');
    expect(original.input).toMatchObject({
      incarnationId: id,
      sandboxId: id,
      backendSessionId: id,
    });
    expect(issue('first')).toEqual(original);
    expect(issue('second').requestId).not.toEqual(original.requestId);
  });
  it('accepts only the full Core identity and rejects package suffixes and locators', () => {
    expect(nanoHostIncarnationIdFromBackendSessionId(id)).toBe(id);
    for (const invalid of [
      id + '-0123456789abcdef',
      'nh-keplbp5c6sa3ohuf',
      id + '-xxx',
      id.toUpperCase(),
    ])
      expect(() => nanoHostIncarnationIdFromBackendSessionId(invalid)).toThrow();
  });

  it('rejects prerelease Close identities even with a matching original placement', () => {
    const sandboxId = 'nh-keplbp5c6sa3ohuf';
    const legacy = {
      backendSessionId: `${id}-4ee8b09a747f9257`,
      packageSnapshotId: 'snapshot_producer_pin',
      originalPlacement: { incarnationId: id, sandboxId },
    };
    const close = (backend: typeof legacy, subject: string) =>
      createNanoHostEffectRequest(backend, 'attempt', 'bridge.close', {
        sandboxId: subject,
        attachmentGeneration: 2,
      });
    expect(() => close(legacy, id)).toThrow();
    expect(() => close(legacy, sandboxId)).toThrow();
    expect(() => close({ ...legacy, backendSessionId: id }, sandboxId)).toThrow();
  });
  it('reads receipt diagnostics without copying either Host address to Core settlement', () => {
    const outcomeDigest = 'sha256:' + 'a'.repeat(64);
    const result = CreateReceiptLiveResultSchema.parse({
      requestId: 'b'.repeat(64),
      state: 'created',
      outcomeDigest,
      hostBinding: {
        mappingVersion: 1,
        locator: 'nh-keplbp5c6sa3ohuf',
        backendSessionId: `${id}-4ee8b09a747f9257`,
      },
    });
    expect(liveCreateReceiptOutcome(result)).toEqual({ kind: 'created', outcomeDigest });
  });

  it('binds distinct DNS-1123 Sandbox locators to durable incarnations before Create', async () => {
    const sandboxIds: string[] = [];
    const agentSetup = createTestAgentSetup();
    agentSetup.manifest.runtime.binaries.push({ id: 'curl', path: '/usr/bin/curl' });
    const policy = {
      filesystem: {
        default: 'deny' as const,
        rules: [
          { access: 'read-only' as const, workerPath: '/workspace/vendor-sdk' },
          { access: 'read-write' as const, workerPath: '/sandbox/.cache/npm' },
        ],
      },
      network: {
        default: 'deny' as const,
        enforcement: 'openshell' as const,
        rules: [
          {
            access: 'read-only' as const,
            action: 'allow' as const,
            binaries: ['/usr/bin/curl'],
            host: 'api.example.com',
            id: 'artifact-api',
            port: 443,
            protocol: 'rest' as const,
          },
        ],
      },
      process: { default: 'deny' as const, rules: [] },
      snapshotId: 'policy_factory_dns_sandbox',
    };

    for (const [launchId, snapshotId] of [
      [testEntityId('launch', 'as_wp5_gate_r3'), 'aepsnap_factory_dns_lower'],
      [testEntityId('launch', 'as_wp5_gate_r3_second'), 'aepsnap_factory_dns_upper'],
    ] as const) {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-sandbox-incarnation-'));
      const coreDb = createTestCoreDb(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      onTestFinished(async () => {
        await disposeTestStore(dataRoot);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });
      const sandboxCreates: NanoHostSessionEffectRequest[] = [];
      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        if (request.kind === 'image.acquire') return { digest: `sha256:${'b'.repeat(64)}` };
        if (request.kind === 'image.inspect') {
          return {
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            digest: request.input.imageDigest,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              values: {},
            },
            platform: { architecture: 'amd64', os: 'linux' },
            storageLayout: {
              family: 'openkit-worker',
              gid: 1000,
              targets: [
                { target: '/openkit/threads' },
                { target: '/sandbox' },
                { target: '/workspace' },
              ],
              uid: 1000,
              version: '1',
              workingDirectory: '/tmp/openkit-bootstrap',
            },
          };
        }
        if (request.kind === 'sandbox.create') {
          sandboxCreates.push(request);
          throw new NanoHostEffectNotEnqueuedError(
            'sandbox.create',
            request.requestId!,
            'first sandbox.create reached'
          );
        }
        throw new Error(`Unexpected NanoHost effect ${request.kind}.`);
      };
      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('Unexpected semantic route.');
        },
      };
      const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      await recordTestNativeRuntimeTarget(coreDb, 'target_factory_dns_sandbox', {
        identityId: 'identity_factory_dns_sandbox',
        allocationAt: '2026-08-10T00:00:00.000Z',
        readyAt: '2026-08-10T00:00:00.000Z',
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      });
      const workspaceId = testEntityId('ws', `ws_${snapshotId}`);
      const threadId = testEntityId('th', `thread_${snapshotId}`);
      const turnId = testEntityId('tu', `turn_${snapshotId}`);
      const attemptId = testEntityId('attempt', `lease-${snapshotId}`);
      const sandboxBindingRef = `lease-binding:${attemptId}`;
      const fixture = createDemoWorkspaceForUser(userId);
      await store.importWorkspaceSnapshot({
        workspace: {
          ...fixture.workspace,
          id: workspaceId,
          counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
        },
        threads: [{ ...fixture.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
        turns: [],
        knowledge: [],
        artifacts: [],
        itemRevisions: [],
        turnEvents: [],
        ...notebookImportFixture({ workspaceId, knowledge: [], userId }),
      });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const currentConfig: RuntimeConfigSnapshot = loadRuntimeConfig(coreDb.dataRoot);
      await publishNativeTaskFixturePolicy(coreDb, currentConfig);

      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
        readRuntimeConfig: () => currentConfig,
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend & {
            requireAttemptId(packageSnapshotId: string): string;
          };
        }
      ).backend;
      backend.requireAttemptId = (id) => testEntityId('attempt', `lease-${id}`);

      const basePackage = await resolveAgentEnvironmentPackage({
        coreDb,
        captureCoverage: { scope: 'server', value: 'off' },
        launchId,
        agentSetup,
        backend: { kind: 'openshell' },
        createdAt: '2026-08-21T00:00:00.000Z',
        requestId: `request:${turnId}`,
        triggerActor: { kind: 'user', id: userId },
        turn: {
          completedAt: null,
          configVersion: null,
          durationMs: null,
          error: null,
          id: turnId,
          items: [],
          startedAt: '2026-08-21T00:00:00.000Z',
          status: 'running',
          threadId,
          triggerActor: { kind: 'user', id: userId },
          owner: { kind: 'workspace', workspaceId },
        },
        turnInput: 'Run fixture',
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      delete basePackage.runtime.environment;
      const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
        ...basePackage,
        policy,
        runtime: {
          ...basePackage.runtime,
          image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/worker:test' },
        },
        snapshotId,
      });

      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: environmentPackage.scope.requestId,
        requestedAgentId: environmentPackage.agent.agentId,
        workspaceId,
        threadId,
        turnId,
        text: 'Run fixture',
        triggerActor: { kind: 'user', id: userId },
      });
      await store.createTurn(
        workspaceId,
        threadId,
        'Run fixture',
        { kind: 'user', id: userId },
        null,
        {
          turnId,
          status: 'pending',
          agentId: environmentPackage.agent.agentId,
          executorKind: 'worker',
          captureCoverage: { scope: 'server', value: 'off' },
          agentAdmission: {
            threadId,
            scopeKind: 'chat',
            scopeRef: threadId,
            originalKey: `chat:${turnId}`,
          },
        }
      );
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId, listMembers: true },
        async () => {
          recordTestExecutionAttempt(coreDb, {
            attemptId,
            backendId: 'nanohost',
            bindingRef: sandboxBindingRef,
            deadline: '2099-01-01T00:00:00.000Z',
            entry,
            inputRef: snapshotId,
            launchId,
            now: () => new Date().toISOString(),
          });
        }
      );
      const planned = await backend.planSession(environmentPackage);
      const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          environmentPackage,
          createdAt: environmentPackage.createdAt,
        });
        const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
        const journalIntents = await prepareWorkerTurnJournalIntents(
          workspaceDb,
          environmentPackage,
          attempt,
          {
            backendKind: planned.backendKind,
            targetId: planned.runtimeTargetId,
            allocationRef: attempt.bindingRef,
          }
        );
        await store.updateTurn(
          turnId,
          { agentId: environmentPackage.agent.agentId },
          { journalIntents }
        );
      } finally {
        closeTestCoreDb(workspaceDb);
      }
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: planned,
        backendVersion: '0.0.99',
        backendLineage: { kind: 'reference', imageRef: 'openkit/worker:test' },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });
      const firstPlan = await backend.planSession(environmentPackage);
      const secondPlan = await backend.planSession(environmentPackage);
      expect(secondPlan.backendSessionId).toBe(firstPlan.backendSessionId);

      const incarnationId = nanoHostIncarnationIdFromBackendSessionId(firstPlan.backendSessionId);
      const sandboxId = fixtureSandboxIdentity(incarnationId);
      await expect(
        backend.materialize(environmentPackage, {
          sandboxBindingRef,
          workspaceRoots: [],
        })
      ).rejects.toThrow('first sandbox.create reached');
      const sandboxCreate = sandboxCreates.at(-1);
      expect(sandboxCreate?.input).toMatchObject({
        backendSessionId: firstPlan.backendSessionId,
        environment: {},
        imageDigest: `sha256:${'b'.repeat(64)}`,
        leaseId: attemptId,
        packageSnapshotId: snapshotId,
        policyIntent: {
          additionalFilesystemGrants: [
            { access: 'read-only', path: '/workspace/vendor-sdk' },
            { access: 'read-write', path: '/sandbox/.cache/npm' },
          ],
          additionalNetworkEndpoints: [
            {
              access: 'read-only',
              binaries: ['/usr/bin/curl'],
              host: 'api.example.com',
              name: 'artifact_api',
              port: 443,
              protocol: 'rest',
            },
          ],
        },
        incarnationId,
        sandboxId,
        storage: {
          attachmentGeneration: 1,
          layoutDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          scopeDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          storageRef: expect.stringMatching(entityIdPattern('wst')),
          targets: [
            {
              target: '/openkit/threads',
              volumeRef: expect.stringMatching(/^wsv_[0-9a-f]{32}$/),
            },
            {
              target: '/sandbox',
              volumeRef: expect.stringMatching(/^wsv_[0-9a-f]{32}$/),
            },
            {
              target: '/workspace',
              volumeRef: expect.stringMatching(/^wsv_[0-9a-f]{32}$/),
            },
          ],
        },
      });
      expect(sandboxCreate?.kind).toBe('sandbox.create');
      expect(incarnationId).toMatch(entityIdPattern('sbxi'));
      expect(sandboxId).toBe(incarnationId);
      expect(sandboxId).toMatch(entityIdPattern('sbxi'));
      sandboxIds.push(sandboxId);
      expect(
        closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId,
          cause: 'turn-start-failed',
          noOutstandingEffects: true,
        })
      ).toMatchObject({ phase: 'closed', disposition: 'not_accepted' });
    }

    expect(new Set(sandboxIds).size).toBe(sandboxIds.length);
  });
});
