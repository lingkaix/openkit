import { afterEach, describe, expect, it } from 'vitest';
import type { BootWalkFault } from '../test-support/b5-boot-recovery.js';
import {
  bootDecisionLines,
  CASE_TIMEOUT_MS,
  cleanupB5BootRecovery,
  expectEvidenceUnchanged,
  expectHeld,
  expectListening,
  expectNotHeld,
  expectServed,
  PENDING_BOOT_POSTS,
  runUntilBootDecision,
  seedClaimedPending,
  seedDecidedApprovals,
  seedMcpCalls,
  seedOrphanAssistantTurn,
  seedPendingBootPost,
  seedRoot,
  startServer,
  stopServer,
  TURN_RECORD_SQL,
  WORKSPACE_RECORD_SQL,
  WRITER_THREAD_SQL,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  readPendingRow,
  removeGoal,
  seedEndedGoalTask,
  workspaceEvidence,
} from '../test-support/boot-walk-evidence.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it.each([
    {
      post: 'authority-loss closeout publication',
      // A waiting Worker approval whose agent Boot's configuration no longer declares.
      approval: { requesterKind: 'worker', decision: null },
      delivery: 'closed-out',
    },
    {
      post: 'person outcome close',
      // A denied person approval whose outcome the tail admits and closes at Boot.
      approval: { requesterKind: 'person', decision: 'denied' },
      delivery: 'delivered',
    },
  ] as const)(
    "proves the idle tail's $post before the restart settlement, and holds A unchanged when its Task's Goal is gone",
    async ({ approval, delivery }) => {
      const root = await seedRoot(['Healthy', 'Tail Task Goal gone']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        const approvals = await seedDecidedApprovals(store, root, root.workspaceIds, {
          services: 'none',
          ...approval,
        });
        return approvals.map((seed, index) => ({ ...seed, claim: claims[index]! }));
      });
      // A's tail Thread is a Goal card Task of an ended Goal whose row is gone while stopped.
      const goalThreadId = await withSeedStore(
        root,
        async (store) => (await store.createThread(held, 'Goal coordination')).id
      );
      const goalId = seedEndedGoalTask(root.dataRoot, held, {
        taskThreadId: seeded[1]!.threadId,
        goalThreadId,
        userId: root.actor.id,
      });
      const repair = removeGoal(root.dataRoot, held, goalId);
      const original = workspaceEvidence(root.dataRoot, held);
      const claim = readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId);
      expect(claim).toMatchObject({ claim: 'claimed', disposition: null });

      const watch: BootWalkFault = {
        workspaceId: held,
        writerWatch: true,
        label: 'tail-task-fact',
      };
      const server = await startServer(root, watch);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expect(bootDecisionLines(server)).toContain(
        'Task terminal fact requires its linked Goal owner'
      );
      // The intact preflight refuses before A's writer: no write entered A's database.
      expect(server.output()).not.toContain('[boot-walk-fault] writer-entered');
      // The sibling's post took the same tail of the same walk.
      for (const requestId of seeded[0]!.requestIds)
        expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({ delivery });
      // A's tail terminal would refuse after the settlement: neither committed.
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toEqual(claim);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=records; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Restoring the Goal row while stopped lets the next Boot recover A once.
      repair();
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      for (const requestId of seeded[1]!.requestIds)
        expect(readPendingRow(root.dataRoot, held, requestId)).toMatchObject({ delivery });
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
    },
    CASE_TIMEOUT_MS
  );

  // V1-P vehicle gate: only the Task's Goal changes after Main planned A's grouped decision, inside
  // A's writer before it decides. The Task owner itself accepts a changed Goal payload, so only the
  // decision's recheck of its planned inputs refuses: A is held and only that Goal row differs.

  it(
    'holds the Workspace whose own record read fails after the census before any interruption',
    async () => {
      const root = await seedRoot(['Healthy before', 'Unreadable record']);
      const [before, held] = root.workspaceIds as [string, string];
      const orphans = await withSeedStore(root, (store) =>
        Promise.all(root.workspaceIds.map((id) => seedOrphanAssistantTurn(store, root, id)))
      );
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: WORKSPACE_RECORD_SQL,
        within: 'recoverWorkspaceAssistantTurns',
        label: 'assistant-workspace-record',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=assistant-turn-recovery');
      await expectServed(server, [before], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        expect(store.getTurnById(orphans[1]!.turnId).status).toBe('running');
        expect(store.getTurnById(orphans[0]!.turnId)).toMatchObject({
          status: 'interrupted',
          error: { code: 'recovery_required' },
        });
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    'stops Boot without binding a listener when the Workspace writer is busy during MCP Item publication',
    async () => {
      const root = await seedRoot(['Healthy before', 'Busy writer', 'Healthy after']);
      const busy = root.workspaceIds[1]!;
      await withSeedStore(root, async (store) => {
        for (const id of root.workspaceIds)
          await seedMcpCalls(store, root, id, [{ existing: false }]);
      });
      const fault: BootWalkFault = { workspaceId: busy, writer: 'busy', label: 'mcp-writer-busy' };
      const outcome = await runUntilBootDecision(root, fault);
      expect(outcome.output).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expect(outcome.running).toBe(false);
      expect(outcome.exitCode).not.toBe(0);
      expect(outcome.output).toContain('ControlStoreWorkerError');
      // The shared writer result is not attributed to the Workspace whose publication was current.
      expect(outcome.output).not.toContain('Boot recovery held Workspace');
      expect(outcome.output).not.toContain('App server is running');
      expect(outcome.output).not.toContain('NanoHost server is running');
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds the Workspace whose own Turn history misses at its terminal write instead of reading a sibling',
    async () => {
      const root = await seedRoot(['Missing history', 'Healthy']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const orphans = await withSeedStore(root, (store) =>
        Promise.all(root.workspaceIds.map((id) => seedOrphanAssistantTurn(store, root, id)))
      );
      // The selected owner's own history read observes no row once, inside the terminal write.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: TURN_RECORD_SQL,
        within: 'completeTurnPublication',
        miss: true,
        times: 1,
        label: 'assistant-terminal-history-miss',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      await expectHeld(server, held, 'check=records; stage=assistant-turn-recovery');
      expect(server.output()).toContain(`Turn not found: ${orphans[0]!.turnId}`);
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        expect(store.getTurn(held, orphans[0]!.threadId, orphans[0]!.turnId).status).toBe(
          'running'
        );
        expect(store.getTurn(healthy, orphans[1]!.threadId, orphans[1]!.turnId)).toMatchObject({
          status: 'interrupted',
          error: { code: 'recovery_required' },
        });
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each(PENDING_BOOT_POSTS)(
    'holds only the Workspace whose own writer refuses its Pending $write at Boot with a definite precondition',
    async ({ write, seed, writerAfter }) => {
      const root = await seedRoot(['Healthy before', 'Writer refusal', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const seeded = await seedPendingBootPost(root, seed);
      const rows = () =>
        root.workspaceIds.map((id, index) =>
          seeded[index]!.requestIds.map((requestId) => readPendingRow(root.dataRoot, id, requestId))
        );
      const seededRows = rows();
      // The walk's own Pending post reaches A's writer, which then observes no Thread record.
      const fault: BootWalkFault = {
        workspaceId: held,
        writer: 'missing-head',
        writerSql: WRITER_THREAD_SQL,
        writerWithin: 'applyProducts',
        writerAfter,
        label: `pending-writer-${write.replaceAll(' ', '-')}`,
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [before, after], held);
      await stopServer(server);
      const settled = rows();
      // The refused group is one group of A's one grouped decision, after its earlier groups
      // decided when writerAfter > 0: A's rows, files and linked digests are all unchanged.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(settled[1]).toEqual(seededRows[1]);
      expect(server.output()).toMatch(/writer-stack [^\n]*applyControlPendingPlan/);
      // The outcome close is the decision's last group.
      if (write === 'outcome close')
        expect(server.output()).toMatch(/writer-stack [^\n]*applyControlTerminal/);
      for (const index of [0, 2])
        for (const row of settled[index]!)
          if (seed === 'agent-removed') expect(row).toMatchObject({ delivery: 'closed-out' });
          else if (seed === 'invalidated')
            expect(row.invalidation_turn_id).toEqual(expect.any(String));
          else expect(row).toMatchObject({ delivery: 'delivered' });
    },
    CASE_TIMEOUT_MS
  );
});
