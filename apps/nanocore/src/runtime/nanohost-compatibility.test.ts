import { rmSync } from 'node:fs';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished } from 'vitest';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  currentAdmittedTestNanoHostOwner,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { TEST_NANOHOST_PHYSICAL_EPOCH } from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { nanoHostSandboxCompatibilityKey } from './nanohost-compatibility.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { openShellFilesystemGrantsFromPackagePolicy } from './worker-governance-backend.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

const packageFor = (
  turnId: string,
  overrides: {
    readonly actorId?: string;
    readonly mountLabel?: string;
    readonly sensitivity?: string;
  } = {}
) =>
  ({
    agent: { runtimeKind: 'codex', runtimeVersion: '0.153.4' },
    backend: {},
    capabilities: {},
    control: { adapter: { targetRuntime: 'codex' } },
    credentials: { declarations: [] },
    extensions: {
      openkit: {
        workerStorage: {
          workSlotRef: 'work-slot-fixture',
        },
      },
    },
    llm: {},
    policy: {
      filesystem: {
        rules: [
          {
            access: 'read-only',
            id: 'openkit-context-package',
            workerPath: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/context`,
          },
        ],
      },
    },
    resources: {},
    runtime: { image: { kind: 'reference', ref: 'openkit/worker:test' } },
    schemaVersion: 1,
    scope: {
      launchId: testEntityId('launch', `agent-session-${turnId}`),
      threadId: testEntityId('th', `thread-${turnId}`),
      triggerActor: {
        kind: 'user',
        id: overrides.actorId ?? 'usr_00000000-0000-762e-acbb-d80b6f0e8f34',
      },
      turnId: testEntityId('tu', `turn-${turnId}`),
      workspaceId: 'ws_00000000-0000-7b28-a22f-e9264be03c98',
    },
    snapshotId: `snapshot-${turnId}`,
    supply: { services: [] },
    vault: {},
    workspace: {
      generatedFiles: [
        {
          access: 'read-only',
          contentRef: `agent-environment-package://snapshot-${turnId}`,
          id: 'agent-environment-package',
          target: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/config/package.json`,
        },
      ],
      inputs: [
        {
          access: 'read-only',
          id: `context_${testEntityId('tu', `turn-${turnId}`)}`,
          kind: 'generated',
          materialization: {
            contentDigest: `sha256:${turnId.repeat(64).slice(0, 64)}`,
            slotId: 'context',
            strategy: 'filesystem',
          },
          source: {
            kind: 'generated',
            pathRef: `threads/${testEntityId('th', `thread-${turnId}`)}/turns/${testEntityId('tu', `turn-${turnId}`)}/context-package`,
          },
          target: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/context`,
        },
        {
          access: 'read-only',
          id: 'workspace-source',
          kind: 'directory',
          mount: { label: overrides.mountLabel ?? 'primary' },
          source: {
            kind: 'workspace-dir',
            pathRef: 'workspace-root://source',
            sensitivity: overrides.sensitivity ?? 'internal',
          },
          target: '/workspace/inputs/source',
        },
      ],
      outputs: [
        {
          id: 'turn-output-root',
          path: `/openkit/sessions/${testEntityId('launch', `agent-session-${turnId}`)}/outputs`,
          registerAsArtifacts: true,
          retention: 'sync-on-turn-end',
        },
      ],
      root: '/workspace',
    },
  }) as AgentEnvironmentPackage;

describe('Sandbox compatibility with unprovable required inputs', () => {
  it('refuses a missing isolation identity', () => {
    const pkg = packageFor('a');
    pkg.scope.launchId = '';
    expect(() => nanoHostSandboxCompatibilityKey(pkg)).toThrow(
      'exact AgentSession and Thread identities'
    );
  });

  it('keeps the sequential envelope across Threads and users only within the Workspace', () => {
    const first = packageFor('a');
    const second = packageFor('b', { actorId: testEntityId('usr', 'successor') });
    // Equality is not a co-residency grant. The native one-member admission owns that decision.
    expect(nanoHostSandboxCompatibilityKey(first)).toBe(nanoHostSandboxCompatibilityKey(second));
    second.scope.workspaceId = testEntityId('ws', 'foreign');
    expect(nanoHostSandboxCompatibilityKey(first)).not.toBe(
      nanoHostSandboxCompatibilityKey(second)
    );
  });

  it('refuses a missing Thread isolation identity', () => {
    const pkg = packageFor('a');
    pkg.scope.threadId = '';
    expect(() => nanoHostSandboxCompatibilityKey(pkg)).toThrow(
      'exact AgentSession and Thread identities'
    );
  });

  it('keeps sequential same-Thread successors in the same physical scope', () => {
    const first = packageFor('a');
    const successorId = testEntityId('launch', 'successor');
    const next = JSON.parse(
      JSON.stringify(first).replaceAll(first.scope.launchId, successorId)
    ) as AgentEnvironmentPackage;
    next.snapshotId = 'successor-package';
    expect(nanoHostSandboxCompatibilityKey(first)).toBe(nanoHostSandboxCompatibilityKey(next));
  });

  it('keeps the physical key across new grants and mediated permission changes', () => {
    const first = packageFor('a');
    const next = structuredClone(first);
    next.credentials.declarations.push({
      id: 'successor-secret',
      vaultGrantId: testEntityId('grant', 'successor'),
      visibility: 'runtime-env',
      targetEnvVarName: 'TEST_TOKEN',
    });
    next.policy.snapshotId = 'successor-policy';
    next.policy.inference = { route: 'successor-route' };
    next.policy.secrets = { credentialUse: 'successor-only' };
    expect(nanoHostSandboxCompatibilityKey(next)).toBe(nanoHostSandboxCompatibilityKey(first));

    next.policy.network = { rules: [{ host: 'egress.example.invalid' }] };
    expect(nanoHostSandboxCompatibilityKey(next)).not.toBe(nanoHostSandboxCompatibilityKey(first));
  });

  it('keeps the mounted file target, not the resolved grant, in the physical key', () => {
    const first = packageFor('a');
    const grant = testEntityId('grant', 'initial-file');
    first.credentials.declarations.push({
      id: 'old-file',
      vaultGrantId: grant,
      visibility: 'runtime-file',
      targetPath: '/run/openkit/credentials/current',
    });
    const next = structuredClone(first);
    const key = nanoHostSandboxCompatibilityKey(first);
    next.credentials.declarations[0] = {
      id: 'new-file',
      vaultGrantId: testEntityId('grant', 'replacement-file'),
      visibility: 'runtime-file',
      targetPath: '/run/openkit/credentials/current',
    };
    expect(nanoHostSandboxCompatibilityKey(next)).toBe(key);
    next.credentials.declarations[0].targetPath = '/run/openkit/credentials/new-target';
    expect(nanoHostSandboxCompatibilityKey(next)).not.toBe(key);
  });

  it('retains the same binding across ordinary Turn changes', () => {
    const first = packageFor('a');
    const next = structuredClone(first);
    next.scope.turnId = testEntityId('tu', 'next-turn');
    next.snapshotId = 'snapshot-next';
    next.workspace.inputs[0]!.id = `context_${next.scope.turnId}`;
    next.workspace.inputs[0]!.source.pathRef =
      `threads/${next.scope.threadId}/turns/${next.scope.turnId}/context-package`;
    expect(nanoHostSandboxCompatibilityKey(first)).toBe(nanoHostSandboxCompatibilityKey(next));
  });

  it('isolates unproved co-residency while retaining static inputs and private Context namespaces', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-nanohost-compat-');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    await recordTestNativeRuntimeTarget(coreDb, 'target_factory_compatibility', {
      identityId: 'identity_factory_compatibility',
      deploymentId: 'deployment_factory_compatibility',
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
      readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
      env: {},
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);
    const plannedPackageFor = (
      turnId: string,
      overrides: {
        readonly actorId?: string;
        readonly mountLabel?: string;
        readonly sensitivity?: string;
      } = {}
    ): AgentEnvironmentPackage => {
      const pkg = packageFor(turnId, overrides);
      return {
        ...pkg,
        extensions: {
          ...pkg.extensions,
          openkit: {
            workerStorage: {
              workSlotRef: workerStorageDefaultWorkSlotRef(
                'ws_00000000-0000-7b28-a22f-e9264be03c98',
                `${testEntityId('th', `thread-${turnId}`)}`
              ),
            },
          },
        },
      } as AgentEnvironmentPackage;
    };
    const planFor = async (environmentPackage: AgentEnvironmentPackage) =>
      (await backend.planSession(environmentPackage)).backendSessionId;
    const keyFor = async (environmentPackage: AgentEnvironmentPackage) =>
      nanoHostIncarnationIdFromBackendSessionId(await planFor(environmentPackage));
    const baselinePackage = plannedPackageFor('a');
    const baseline = await keyFor(baselinePackage);

    expect(await keyFor(plannedPackageFor('b'))).not.toBe(baseline);
    expect(await planFor(plannedPackageFor('b'))).not.toBe(await planFor(baselinePackage));
    expect(
      await keyFor(plannedPackageFor('a', { actorId: 'usr_00000000-0000-7de9-993f-8088d6e797b7' }))
    ).not.toBe(baseline);
    expect(await keyFor(plannedPackageFor('a', { mountLabel: 'secondary' }))).not.toBe(baseline);
    expect(await keyFor(plannedPackageFor('a', { sensitivity: 'restricted' }))).not.toBe(baseline);
    expect(
      await keyFor({ ...baselinePackage, resources: { cpu: { limitMillicores: 1000 } } })
    ).not.toBe(baseline);
    expect(
      await keyFor({
        ...baselinePackage,
        runtime: { ...baselinePackage.runtime, process: { user: 'worker' } },
      })
    ).not.toBe(baseline);

    expect(openShellFilesystemGrantsFromPackagePolicy(baselinePackage)).toEqual([
      { access: 'read-only', path: '/openkit/sessions' },
    ]);
    for (const change of [
      (value: AgentEnvironmentPackage) => {
        value.policy.filesystem!.rules[0] = {
          access: 'read-only',
          id: 'other-rule',
          workerPath: value.workspace.inputs[0]!.target,
        };
      },
      (value: AgentEnvironmentPackage) => {
        value.workspace.generatedFiles[0]!.target = value.workspace.inputs[0]!.target;
      },
      (value: AgentEnvironmentPackage) => {
        value.workspace.inputs[0]!.source.pathRef = `other/${value.scope.turnId}`;
      },
    ]) {
      const first = plannedPackageFor('a');
      const second = plannedPackageFor('b');
      change(first);
      change(second);
      expect(await keyFor(first)).not.toBe(await keyFor(second));
    }
  });
});
