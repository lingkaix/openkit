// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { withCanonicalFileWriteAdmission } from '../storage/canonical-write-capacity.js';
import {
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
  seedDemoWorkspace,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { commandInputHash } from './idempotent-command.js';
import {
  createWorkerCheckpointContextDiagnostics,
  getWorkerCheckpoint,
  upsertWorkerCheckpoint,
} from './worker-checkpoints.js';
import { prepareWorkerTurnContextPackage } from './worker-governance-turn-executor.js';

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

describe('Context Package marker publication vs Turn-start authority decision (SUP-B1-A1-RULING-1221)', () => {
  it('Probe (A1): revoking Thread source authority while package.json rename is held causes Turn-start post-write checks to refuse without reaching worker handoff', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'probe-a1-marker-authority-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    await seedDemoWorkspace(store, LOCAL_USER_ID);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    const workspaceDb = createTestWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    onTestFinished(() => disposeTestStore(dataRoot, workspaceDb, coreDb));

    const requestId = '00000000-0000-4000-8000-00000000a101';
    const turnId = testEntityId('tu', 'probe-a1-turn');
    const contextItemId = testEntityId('it', 'probe-a1-context-item');
    const launchId = testEntityId('launch', 'probe-a1-launch');
    const startedAt = '2026-12-21T00:00:00.000Z';
    const actor = { kind: 'user' as const, id: LOCAL_USER_ID };
    const admission = new FileStorageAdmission(dataRoot, () => 0n);

    const artifactId = allocateEntityId('ar');
    const artifactBody = 'Selected artifact content for A1 marker authority probe.';
    const artifactDigest = `sha256:${createHash('sha256').update(artifactBody, 'utf8').digest('hex')}`;
    const selectedArtifact = withCanonicalFileWriteAdmission(admission, () =>
      store.createArtifact({
        id: artifactId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: null,
        turnId: null,
        kind: 'file',
        title: 'A1 probe artifact',
        status: 'ready',
        summary: null,
        version: 1,
        content: { format: 'text', body: artifactBody },
        contentDigest: artifactDigest,
        lastMutationRequestId: artifactId,
        origin: {
          kind: 'imported',
          sourceKind: 'direct-import',
          sourceId: artifactId,
          sourceDigest: artifactDigest,
          actor,
          requestId: artifactId,
          recordedAt: startedAt,
        },
        createdAt: startedAt,
        updatedAt: startedAt,
      })
    );

    const workerRequest = JSON.stringify({
      schemaVersion: 1,
      objective: 'Verify Turn-start post-write authority check refuses after marker rename.',
      acceptanceCriteria: ['Refuse when authority drops during package.json rename.'],
      contextRefs: [
        { kind: 'item', id: contextItemId },
        { kind: 'artifact', id: selectedArtifact.id, artifactVersion: selectedArtifact.version },
      ],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens: 12000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Inspect refusal.' }],
      reviewPolicy: {
        required: false,
        reviewers: ['human'],
        instructions: 'None.',
      },
      escalationConditions: [],
      reviewContext: null,
    });

    const turn = await store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'Prepare worker context',
      actor,
      null,
      { turnId }
    );
    await store.updateTurn(turn.id, {
      status: 'running',
      agentId: 'agent_codex_host',
    });
    await store.createItem({
      completedAt: startedAt,
      createdAt: startedAt,
      id: contextItemId,
      status: 'completed',
      text: 'Existing Thread context.',
      threadId: DEMO_THREAD_ID,
      turnId,
      type: 'assistant-message',
      owner: { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
    });

    await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-a1', {
      deploymentId: 'deployment_a1_probe',
      identityId: 'identity_a1_probe',
      allocationAt: '2026-12-21T00:00:00.000Z',
      readyAt: '2026-12-21T00:00:01.000Z',
    });
    const queueEntry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: actor,
      profileRef: 'profile_worker',
      queueEntryId: `queue_${turnId}`,
      requestId,
      requestedAgentId: 'agent_codex_host',
      threadId: DEMO_THREAD_ID,
      turnId,
      text: workerRequest,
      workspaceId: DEMO_WORKSPACE_ID,
      now: () => '2026-12-21T00:00:01.000Z',
    });
    recordTestExecutionAttempt(coreDb, {
      entry: queueEntry,
      attemptId: testEntityId('attempt', `lease_${turnId}`),
      launchId,
      inputRef: `aepsnap_${turnId}_${launchId}`,
      bindingRef: 'lease-binding:probe-a1',
      sessionCompatibilityKey: 'probe-a1-compat',
      now: () => '2026-12-21T00:00:02.000Z',
    });

    await upsertWorkerCheckpoint(workspaceDb, {
      goalId: 'gl_00000000-0000-7000-8000-00000000a101',
      taskId: 'tk_00000000-0000-7000-8000-00000000a101',
      iteration: 0,
      requestId,
      requestInputHash: commandInputHash({}),
      stage: 'preparing',
      threadId: DEMO_THREAD_ID,
      turnId,
      workspaceId: DEMO_WORKSPACE_ID,
      diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
        knowledgeSelectionInput: null,
        contextBudgetTokens: 12000,
        knowledgeExclusions: [],
        materialExclusions: [],
      }),
    });

    const workspaceRoot = join(dataRoot, 'workspaces', DEMO_WORKSPACE_ID);
    const turnDir = join(workspaceRoot, 'threads', DEMO_THREAD_ID, 'turns', turnId);
    const packageRoot = join(turnDir, 'context-package');
    const markerPath = join(packageRoot, 'package.json');
    const tracePath = join(turnDir, 'context-package.json');

    let renameReached!: () => void;
    const waitingAtRename = new Promise<void>((resolve) => {
      renameReached = resolve;
    });
    let releaseRename!: () => void;
    const holdRename = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });

    let intercepted = 0;
    const realRename = fsPromises.rename.bind(fsPromises);
    vi.spyOn(fsPromises, 'rename').mockImplementation((async (oldPath, newPath) => {
      if (String(newPath) === markerPath && intercepted === 0) {
        intercepted += 1;
        renameReached();
        await holdRename;
      }
      return realRename(oldPath, newPath);
    }) as typeof fsPromises.rename);
    syncBuiltinESMExports();

    let reachedWorkerHandoff = false;
    const preparation = prepareWorkerTurnContextPackage(
      coreDb,
      workspaceDb,
      store,
      getWorkerCheckpoint(workspaceDb, DEMO_WORKSPACE_ID, DEMO_THREAD_ID, turnId)!,
      {
        launchId,
        requestId,
        threadId: DEMO_THREAD_ID,
        turnId,
        workerRequest,
        workspaceId: DEMO_WORKSPACE_ID,
      },
      admission
    ).then((prepared) => {
      reachedWorkerHandoff = true;
      return prepared;
    });
    void preparation.catch(() => {});

    try {
      // Hold right at the real .package.json.tmp -> package.json rename boundary.
      await waitingAtRename;
      // Revoke the Turn caller's Thread read policy via Workspace policy config while rename is in flight.
      writeManagedThreadPolicyFixture({
        dataRoot,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        userId: LOCAL_USER_ID,
        operations: [],
      });
    } finally {
      releaseRename();
    }

    // Turn-start post-write checks (worker-governance-turn-executor.ts:972-975) must refuse synchronously.
    await expect(preparation).rejects.toThrow();
    expect(intercepted).toBe(1);
    expect(reachedWorkerHandoff).toBe(false);
    // Marker may exist on disk only as undisclosed Turn-private residue; no trace or worker handoff occurred.
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(tracePath)).toBe(false);
  });
});
