// openkit-test-platform: posix
/**
 * Proves docs/core/fault-tolerance.md "Continue committed work without replaying unknown effects"
 * across the real entry point: a Pending Request decided before a Core restart keeps its original
 * request identity through the restart — neither lost nor duplicated — and the restarted
 * successor delivers the outcome of that exact original request exactly once.
 *
 * Expected failure if that rule were absent (V-3): the original request row would stay
 * undelivered after the successor boots (delivery lost), a second boot would change the retained
 * publication or delivery Turn ids (delivery duplicated), or the row itself would vanish or
 * multiply across the restart.
 *
 * W-12: boot follows runtime/restart-interrupt-hold-contract.test.ts with the seed helpers of
 * test-support/b5-boot-recovery.ts. The request is raised and decided through the production
 * raiser and the public approval.respond operation at seed time with delivery never attempted
 * (services 'none' — the Core stopped before its delivery owner ran); every later observation is
 * the retained receipt of the real booted successor, whose listeners bind only after Boot joins
 * the recovery walk.
 */
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  cleanupB5BootRecovery,
  seedDecidedApprovals,
  seedRoot,
  startServer,
  stopServer,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  readPendingRecords,
  readPendingRow,
  readPublishedOutcomeFacts,
} from '../test-support/boot-walk-evidence.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { closeFixtureCore, recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb } from '../test-support/store.js';
import { requireSchedulerExecutionAttempt } from './execution-attempts.js';

describe('restart_request_continuity', () => {
  afterEach(cleanupB5BootRecovery);

  it('delivers the decided original request exactly once through the restarted successor', async () => {
    const root = await seedRoot(['Request continuity']);
    const [workspaceId] = root.workspaceIds as [string];
    const [seeded] = await withSeedStore(root, async (store) =>
      seedDecidedApprovals(store, root, [workspaceId], {
        requesterKind: 'person',
        decision: 'granted',
        governedIntent: true,
        services: 'none',
      })
    );
    const requestId = seeded!.requestIds[0]!;

    // The seeded predecessor state: decided, but the outcome delivery never ran. Exactly one
    // row carries the original request identity.
    const beforeBoot = readPendingRow(root.dataRoot, workspaceId, requestId);
    expect(beforeBoot, 'the seeded request exists before any boot').not.toBeNull();
    expect(beforeBoot).toMatchObject({ delivery: 'undelivered', publication_turn_id: null });

    // First boot through the real entry point: boot recovery delivers the decided outcome of
    // the exact original request.
    const first = await startServer(root);
    expect(first.listening, first.output()).toBe(true);
    const delivered = readPendingRow(root.dataRoot, workspaceId, requestId);
    expect(delivered).toMatchObject({
      delivery: 'delivered',
      publication_turn_id: expect.any(String),
      delivery_turn_id: expect.any(String),
    });
    expect(
      readPendingRecords(root.dataRoot, workspaceId).filter(
        (record) => record.requestId === requestId
      )
    ).toHaveLength(1);
    await stopServer(first);

    // Restart: the successor boot must neither lose nor duplicate the delivery. The retained
    // publication and delivery Turn ids are byte-identical — a second publication would write
    // new ones.
    const second = await startServer(root);
    expect(second.listening, second.output()).toBe(true);
    const afterRestart = readPendingRow(root.dataRoot, workspaceId, requestId);
    expect(afterRestart).toEqual(delivered);
    expect(
      readPendingRecords(root.dataRoot, workspaceId).filter(
        (record) => record.requestId === requestId
      )
    ).toHaveLength(1);
    await stopServer(second);
  }, 240_000);

  it('keeps exactly one durable published outcome across a maintenance pass and a reopen', async () => {
    const root = await seedRoot(['Outcome singularity']);
    const [workspaceId] = root.workspaceIds as [string];
    const [seeded] = await withSeedStore(root, async (store) =>
      seedDecidedApprovals(store, root, [workspaceId], {
        requesterKind: 'person',
        decision: 'granted',
        governedIntent: true,
        services: 'none',
      })
    );
    const requestId = seeded!.requestIds[0]!;
    // A dedicated control Thread and Turn carry the maintenance-proof attempt; they share
    // nothing with the request under observation.
    const control = await withSeedStore(root, async (store) => {
      const thread = await store.createThread(workspaceId, 'Maintenance control work');
      const turnId = allocateEntityId('tu');
      await store.createTurn(
        workspaceId,
        thread.id,
        'Maintenance control preparation',
        { kind: 'user', id: root.ownerUserId },
        null,
        { turnId }
      );
      return { threadId: thread.id, turnId };
    });

    // First boot: the successor delivers the decided outcome. Exactly one durable published
    // outcome exists for the original identity, and that singularity has two independent physical
    // forms, because the ledger indexes do not enforce one decision per request:
    // - entries: the entry rows whose Item ids the outcome publication roles derive from the
    //   exact original request id. A republication under the derived id can only appear as one
    //   more revision row of that id — the ledger indexes force that shape.
    // - decisions: the parsed approval-decision Items carrying the original request id, in any
    //   Turn. Production itself classifies two of them as two-resolutions; a policy grant may
    //   legitimately carry a non-derived Item id, so only this count sees that duplicate form.
    // The retained row status alone cannot exclude either form: a duplicate delivery writes the
    // same final status again, but it writes one more durable outcome artifact. What these
    // counts cannot see: a rewrite of the one existing entry in place leaving no additional
    // durable artifact — the schema makes the outcome append-only in practice — or a duplication
    // attempt the database constraint rejects, which leaves nothing to count. The seven-value
    // pending row comparison below (claim, disposition, disposition_reason, the three Turn
    // pointers and delivery — the columns readPendingRow selects) covers the retained pointers;
    // it is not a byte comparison of the physical row.
    const first = await startServer(root);
    expect(first.listening, first.output()).toBe(true);
    const delivered = readPendingRow(root.dataRoot, workspaceId, requestId);
    expect(delivered).toMatchObject({ delivery: 'delivered' });
    expect(readPublishedOutcomeFacts(root.dataRoot, workspaceId, requestId)).toEqual({
      decisions: 1,
      entries: 1,
    });

    // The maintenance-pass proof follows restart-interrupt-hold-contract.test.ts: a blind wait
    // cannot prove the pass ran, so a control attempt — open, preparation-expired, never
    // effectual — is injected into the live root. Only a scheduler maintenance pass transitions
    // it; once it is closed with cause preparation-deadline the pass has happened, and the
    // outcome count must still be exactly one.
    const controlAttemptId = await injectControlAttempt(
      root.dataRoot,
      workspaceId,
      control.threadId,
      control.turnId
    );
    const closedControl = await waitForControlClosed(root.dataRoot, controlAttemptId, 70_000);
    expect(closedControl.terminalCause).toBe('preparation-deadline');
    expect(readPublishedOutcomeFacts(root.dataRoot, workspaceId, requestId)).toEqual({
      decisions: 1,
      entries: 1,
    });
    expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toEqual(delivered);
    await stopServer(first);

    // The reopen: a second boot must neither lose nor duplicate the publication. Both outcome
    // counts for the original identity are still exactly one, and the seven selected row values
    // are unchanged.
    const second = await startServer(root);
    expect(second.listening, second.output()).toBe(true);
    expect(readPublishedOutcomeFacts(root.dataRoot, workspaceId, requestId)).toEqual({
      decisions: 1,
      entries: 1,
    });
    expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toEqual(delivered);
    expect(
      readPendingRecords(root.dataRoot, workspaceId).filter(
        (record) => record.requestId === requestId
      )
    ).toHaveLength(1);
    await stopServer(second);
  }, 300_000);
});

/**
 * Writes one open, preparation-expired, never-effectual control attempt through the fixture
 * owner — exactly the rows a crashed preparation leaves behind. Pattern and deadline
 * construction follow restart-interrupt-hold-contract.test.ts.
 */
async function injectControlAttempt(
  dataRoot: string,
  workspaceId: string,
  threadId: string,
  turnId: string
): Promise<string> {
  const coreDb = createTestCoreDb(dataRoot);
  try {
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: { kind: 'user', id: ensureLocalUser(coreDb) },
      queueEntryId: `queue_outcome_control_${turnId}`,
      requestId: `request_outcome_control_${turnId}`,
      requestedAgentId: 'agent_codex_host',
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Recover outcome control'),
      workspaceId,
      now: () => '2026-07-05T00:00:01.000Z',
    });
    const attempt = recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId: allocateEntityId('attempt'),
      launchId: testEntityId('launch', `outcome-control-${turnId}`),
      inputRef: `aepsnap_${turnId}_control`,
      bindingRef: `binding_${turnId}_control`,
      now: () => '2026-07-05T00:00:02.000Z',
    });
    return attempt.attemptId;
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
}

/**
 * Polls the retained attempt row until the maintenance pass closes it or the bounded wait
 * elapses. A missing close means no pass ran and the positive observation fails.
 */
async function waitForControlClosed(dataRoot: string, attemptId: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let last: { phase: string; terminalCause: string | null } | undefined;
  const coreDb = createTestCoreDb(dataRoot);
  try {
    while (Date.now() < deadline) {
      const record = requireSchedulerExecutionAttempt(coreDb, attemptId);
      last = { phase: record.phase, terminalCause: record.terminalCause };
      if (record.phase === 'closed') return record;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1_500);
        timer.unref?.();
      });
    }
  } finally {
    closeFixtureCore(coreDb);
    await shutdownControlStoreWorkerClient();
  }
  throw new Error(
    `control attempt not closed within ${timeoutMs} ms — no maintenance pass ran; last=${JSON.stringify(last)}`
  );
}
