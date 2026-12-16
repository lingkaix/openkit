import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempts.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { NanoHostRecoveryRefusal } from '../storage/nanohost-recovery-native.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { cleanupNanoHostPreparation } from './nanohost-recovery.js';

describe('cleanupNanoHostPreparation refusal witnesses', () => {
  it('refuses a restart-before-effects attempt when unused-preparation evidence is unproved', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-recovery-refusal-'));
    const coreDb = createTestCoreDb(dataRoot);
    onTestFinished(async () => {
      await disposeTestStore(dataRoot, coreDb);
    });
    ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      workspaceId: DEMO_WORKSPACE_ID,
    });
    const admitted = await openAdmittedTestNanoHost(coreDb);

    const suffix = 'unused_unproved';
    const turnId = testEntityId('tu', suffix);
    const launchId = testEntityId('launch', suffix);
    const attemptId = testEntityId('attempt', suffix);
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
      queueEntryId: `queue_${suffix}`,
      requestId: `request_${suffix}`,
      requestedAgentId: 'agent_codex_host',
      threadId: testEntityId('th', suffix),
      turnId,
      inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turnId, 'Unproved unused preparation'),
      workspaceId: DEMO_WORKSPACE_ID,
      now: () => '2026-12-16T00:00:01.000Z',
    });
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      launchId,
      inputRef: `aepsnap_${turnId}_${launchId}`,
      bindingRef: `binding_${suffix}`,
      sessionCompatibilityKey: 'sha256:recovery-witness',
      now: () => '2026-12-16T00:00:02.000Z',
    });
    await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId,
      noOutstandingEffects: true,
      cause: 'restart-before-effects',
      now: () => '2026-12-16T00:00:03.000Z',
    });
    const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
    expect(attempt.terminalCause).toBe('restart-before-effects');

    let caught: unknown;
    try {
      await cleanupNanoHostPreparation(
        coreDb,
        {
          readSnapshot: admitted.value.owner.readSnapshot,
          commitCleanupOnly: admitted.value.owner.commitCleanupOnly,
          writeStorageTransition: async () => {
            throw new Error('Unexpected storage transition on unproved unused preparation.');
          },
        },
        attempt,
        () => {
          throw new Error('Unexpected operation selection on unproved unused preparation.');
        },
        async () => {
          throw new Error('Unexpected cleanup dispatch on unproved unused preparation.');
        },
        () => '2026-12-16T00:00:04.000Z'
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(NanoHostRecoveryRefusal);
    const refusal = caught as NanoHostRecoveryRefusal;
    expect(refusal.reason).toBe('unused-preparation-unproved');
    expect(refusal.message).toBe(
      'NanoHost unused preparation requires original no-effect evidence.'
    );
  });
});
