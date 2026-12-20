// Contract: docs/core/worker-runtime.md: accepted ready handle digests are recorded durably and
// offered as the resume pair to the successor launch, which receives fresh Turn authority and route
// tokens while rejecting the predecessor's bearer token.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { loadOpenKitConfig } from '../config/openkit-config.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { openWorkspaceReleaseReadDb } from '../storage/control-store-read-metadata.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import type { WorkerControlGateway } from './worker-control-gateway.js';

describe('Worker ready handle digest resume pair', () => {
  it('records the accepted ready handle digest and offers it as the successor resume pair', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ready-handle-resume-'));
    const coreDb = createTestCoreDb(dataRoot);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));

    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });

    const agentSetup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);

    const gatewayConfig = createTestGatewayConfig();
    const configuration = loadRuntimeConfig(dataRoot);
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot,
      captureCoverage: store,
      initialSnapshot: createInMemoryRuntimeConfigSnapshot({
        ...configuration,
        dataRoot,
        openKitConfig: loadOpenKitConfig(dataRoot),
        agentManifests: [agentSetup.manifest],
        workspaceConfigs: [
          ...configuration.workspaceConfigs.filter((entry) => entry.workspaceId !== workspaceId),
          {
            workspaceId,
            path: join(dataRoot, 'workspaces', workspaceId, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Ready handle digest resume fixture',
                agents: [{ agentId: agentSetup.manifest.id, credentialBindings: [] }],
              },
            }),
          },
        ],
        gatewayConfig,
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Ready handle digest resume provider',
            kind: 'local',
            baseUrl: 'http://127.0.0.1:0/v1',
            models: ['openai/gpt-5.2'],
          },
        ]),
      }),
    });

    const digest = 'a'.repeat(64);
    const registrations: ReturnType<WorkerControlGateway['registerSession']>[] = [];
    const opens: Array<{ launchId: unknown; resume: unknown }> = [];

    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => runtimeConfigManager.current(),
      requireTerminalSessionClose: () => true,
    });
    const register = native.workerControlGateway.registerSession.bind(native.workerControlGateway);
    vi.spyOn(native.workerControlGateway, 'registerSession').mockImplementation((...args) => {
      const registration = register(...args);
      registrations.push(registration);
      return registration;
    });
    const accept = native.runtime.acceptNanoHostHarnessCommand;
    vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand').mockImplementation(async (command) => {
      const wire = await accept(command);
      if (wire?.operation === 'session.open')
        opens.push({ launchId: wire.body.launchId, resume: wire.body.resume });
      return wire;
    });

    const firstLaunchId = testEntityId('launch', 'as_resume_first');
    const firstAttemptId = testEntityId('attempt', 'resume_first');
    const firstRequestId = '00000000-0000-4000-8000-000000000261';
    let firstAdmitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    try {
      const { turn: firstTurn } = await createNativeCommandTurn(
        store,
        { requestId: firstRequestId, agentId: agentSetup.manifest.id },
        workspaceId,
        threadId,
        'Resume turn 1',
        { kind: 'user', id: LOCAL_USER_ID },
        null,
        { status: 'pending', executorKind: 'worker' }
      );
      const firstEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:resume-first:${firstTurn.id}`,
        requestId: firstRequestId,
        requestedAgentId: agentSetup.manifest.id,
        workspaceId,
        threadId,
        turnId: firstTurn.id,
        text: 'Resume turn 1',
        triggerActor: firstTurn.triggerActor,
      });
      firstAdmitted = await native.admitTurn(firstEntry, {
        attemptId: firstAttemptId,
        launchId: firstLaunchId,
        candidateLaunchId: firstLaunchId,
      });
      const firstLaunch = native.executionFor(firstTurn.id);
      const firstToken = firstLaunch.workerControlToken;
      const firstLineage = {
        ...firstAdmitted.pkg.scope,
        packageSnapshotId: firstAdmitted.pkg.snapshotId,
      };
      await firstAdmitted.complete();

      const readResumeProof = () => {
        const wsDb = openWorkspaceReleaseReadDb(dataRoot, workspaceId);
        try {
          return readThreadResumeProof(wsDb, workspaceId, threadId);
        } finally {
          closeTestCoreDb(wsDb);
        }
      };

      expect(readResumeProof()).toMatchObject({
        launchId: firstLaunchId,
        nativeHandleDigest: digest,
      });
      // The first binding of a Thread starts a new native conversation.
      expect(opens).toEqual([{ launchId: firstLaunchId, resume: null }]);

      // Task completion stops its participant. The next launch resumes the reported pair.
      const successorId = testEntityId('launch', 'as_resume_successor');
      const successorAttemptId = testEntityId('attempt', 'resume_successor');
      const successorRequestId = '00000000-0000-4000-8000-000000000262';
      const { turn: secondTurn } = await createNativeCommandTurn(
        store,
        { requestId: successorRequestId, agentId: agentSetup.manifest.id },
        workspaceId,
        threadId,
        'Resume turn 2',
        { kind: 'user', id: LOCAL_USER_ID },
        null,
        { status: 'pending', executorKind: 'worker' }
      );
      const secondEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:resume-second:${secondTurn.id}`,
        requestId: successorRequestId,
        requestedAgentId: agentSetup.manifest.id,
        workspaceId,
        threadId,
        turnId: secondTurn.id,
        text: 'Resume turn 2',
        triggerActor: secondTurn.triggerActor,
      });
      const successorAdmitted = await native.admitTurn(secondEntry, {
        attemptId: successorAttemptId,
        launchId: successorId,
        candidateLaunchId: successorId,
      });
      try {
        // The resumed native conversation receives fresh Turn authority.
        const current = native.executionFor(secondTurn.id);
        const lineage = {
          ...successorAdmitted.pkg.scope,
          packageSnapshotId: successorAdmitted.pkg.snapshotId,
        };
        expect(successorAttemptId).not.toBe(firstAttemptId);
        expect(lineage.packageSnapshotId).not.toBe(firstLineage.packageSnapshotId);
        expect(lineage.turnId).not.toBe(firstLineage.turnId);
        await expect(
          native.workerControlGateway.authenticateRequest({
            authorization: `Bearer ${firstToken}`,
            lineage,
          })
        ).rejects.toThrow();
        await expect(
          native.workerControlGateway.authenticateRequest({
            authorization: `Bearer ${current.workerControlToken}`,
            lineage,
          })
        ).resolves.toMatchObject({ turnId: secondTurn.id, launchId: successorId });
        expect(registrations).toHaveLength(2);
        for (const key of [
          'workerControlTokenHash',
          'workerInferenceTokenHash',
          'workerCapabilityTokenHash',
        ] as const) {
          expect(registrations[1]![key] !== registrations[0]![key]).toBe(true);
        }
        await successorAdmitted.complete();
      } finally {
        await successorAdmitted.cleanup();
      }
      expect(opens.at(-1)).toEqual({
        launchId: successorId,
        resume: { digest, locator: firstLaunchId },
      });
      expect(readResumeProof()).toMatchObject({
        launchId: successorId,
        nativeHandleDigest: digest,
      });
    } finally {
      await firstAdmitted?.cleanup();
      await native.restore();
    }
  });
});
