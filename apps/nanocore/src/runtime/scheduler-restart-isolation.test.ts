import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import * as attempts from './execution-attempt-records.js';
import { closeSchedulerExecutionAttemptWithoutEffects } from './execution-attempts.js';

import { runSchedulerRecoveryMaintenance } from './scheduler-restart-recovery.js';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const now = () => '2026-07-05T00:01:00.000Z';
const databases: CoreDb[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) await disposeTestStore(db.dataRoot, db);
});

/** Creates genuine admitted attempt owners, with no external runtime or launch. */
async function fixture() {
  const db = createTestCoreDb(mkdtempSync(join(tmpdir(), 'openkit-boot-isolation-')));
  databases.push(db);
  ensureLocalUser(db);
  const store = await createDemoStore({ dataRoot: db.dataRoot });
  recordWorkspaceOwnerMembership({ coreDb: db, ownerUserId: FIXTURE_LOCAL_USER_ID, workspaceId });
  const input: RunNanoHostAttemptRecoveryInput = {
    executionBackend: new SimulatedTurnExecutor({ coreDb: db }),
    now,
    projectRecoveredTurn: vi.fn(async () => ({ status: 'failed' as const })),
    reconcileExecutions: vi.fn(async () => {}),
    cleanupBackendSession: vi.fn(async () => {}),
    prepareBackendCleanup: vi.fn(() => false),
    restoreBackendSession: vi.fn(async () => {}),
    reconcileAcceptedFinalStatus: vi.fn(async () => {}),
  };
  return { db, store, input };
}

/** Uses the admission and attempt owners; native preparation adds no accepted effect. */
function isolationAdmission(
  db: CoreDb,
  suffix: string,
  backendId = 'nanohost',
  workspace = workspaceId
) {
  return createSchedulerAdmissionEntry(db, {
    backendId,
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    queueEntryId: `queue_${suffix}`,
    requestId: `request_${suffix}`,
    requestedAgentId: 'agent_codex_host',
    threadId: testEntityId('th', suffix),
    turnId: testEntityId('tu', suffix),
    inputRef: schedulerFixtureInput(
      workspace,
      testEntityId('tu', suffix),
      'Recover original attempt'
    ),
    workspaceId: workspace,
    now: () => '2026-07-05T00:00:01.000Z',
  });
}

function attempt(db: CoreDb, suffix: string, submitted = false, backendId = 'nanohost') {
  const entry = isolationAdmission(db, suffix, backendId);
  return recordTestExecutionAttempt(db, {
    entry,
    attemptId: testEntityId('attempt', suffix),
    agentSessionId: testEntityId('as', suffix),
    inputRef: `aepsnap_${entry.turnId}_${testEntityId('as', suffix)}`,
    bindingRef: `binding_${suffix}`,
    sessionCompatibilityKey: 'sha256:boot-isolation',
    now: () => '2026-07-05T00:00:02.000Z',
    ...(submitted ? { operationId: `operation_${suffix}` } : {}),
  });
}

/** Retains the original submitted Native lease used by isolation's recovery censuses. */
function _retainedLease(
  db: CoreDb,
  suffix: string,
  workspace: string,
  backendId = 'nanohost',
  workerControlTokenHash = 'a'.repeat(64)
) {
  const admission = isolationAdmission(db, suffix, backendId, workspace);
  const agentSessionId = testEntityId('as', suffix);
  return submitTestNanoHostWorkerLease(
    db,
    admission,
    `binding_${suffix}`,
    {
      agentSessionId,
      packageSnapshotId: `aepsnap_${admission.turnId}_${agentSessionId}`,
      workerControlTokenHash,
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    },
    { attemptId: testEntityId('attempt', suffix), observedAt: '2026-07-05T00:00:02.000Z' }
  );
}

describe('restart classification fault isolation (T4)', () => {
  it('skips product publication for a closed no-effect attempt belonging to a different backend', async () => {
    const { db, input } = await fixture();
    const foreign = attempt(db, 'closed-foreign-backend', false, 'unavailable-backend');
    await closeSchedulerExecutionAttemptWithoutEffects(db, {
      attemptId: foreign.attemptId,
      noOutstandingEffects: true,
      cause: 'restart-before-effects',
      now,
    });
    const before = attempts.requireSchedulerExecutionAttempt(db, foreign.attemptId);
    await runSchedulerRecoveryMaintenance(db, input);
    expect(input.projectRecoveredTurn).not.toHaveBeenCalled();
    expect(attempts.requireSchedulerExecutionAttempt(db, foreign.attemptId)).toEqual(before);
  });
});
