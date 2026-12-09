import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { recoverPendingRequestsAtBoot } from '../runtime/pending-request-flow.js';
import * as productTurns from '../runtime/product-turn-start.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { rebuildInvalidExistingWorkspaceDerivedIndexes } from '../storage/index-rebuild.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp as createSimulatedApp } from '../test-support/app.js';
import type { BootWalkFault } from '../test-support/b5-boot-recovery.js';
import {
  bootDecisionLines,
  CASE_TIMEOUT_MS,
  COMPLETED_AT,
  cleanupB5BootRecovery,
  expectEvidenceUnchanged,
  expectHeld,
  expectListening,
  expectNotHeld,
  expectServed,
  INDEXED_SOURCES,
  LARGE_ANSWER_BYTES,
  PENDING_ASSOCIATION_SQL,
  PENDING_WALK_SQL,
  runUntilBootDecision,
  seedClaimedPending,
  seedDecidedApprovals,
  seedMcpCalls,
  seedRoot,
  startServer,
  stopServer,
  TURN_SELECTOR_SQL,
  WORKER_AGENT_ID,
  WRITER_THREAD_SQL,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  copyRetainedPendingHistory,
  readPendingRecord,
  readPendingRow,
  removeGoal,
  seedEndedGoalTask,
  workspaceEvidence,
  writeCapabilityCallColumn,
  writePendingHeldResult,
} from '../test-support/boot-walk-evidence.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it.each([
    {
      post: 'authority-loss closeout',
      approval: { requesterKind: 'worker', decision: null },
      delivery: 'closed-out',
    },
    {
      post: 'person outcome close',
      approval: { requesterKind: 'person', decision: 'denied' },
      delivery: 'delivered',
    },
  ] as const)(
    "refuses A's grouped $post at its writer when only the Task's Goal changed after planning, then recovers A once",
    async ({ approval, delivery }) => {
      const root = await seedRoot(['Healthy', 'Goal changed']);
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
      // A's tail Thread is a Goal card Task of an ended Goal.
      const goalThreadId = await withSeedStore(
        root,
        async (store) => (await store.createThread(held, 'Goal coordination')).id
      );
      const goalId = seedEndedGoalTask(root.dataRoot, held, {
        taskThreadId: seeded[1]!.threadId,
        goalThreadId,
        userId: root.actor.id,
      });
      const original = workspaceEvidence(root.dataRoot, held);
      const claim = readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId);
      expect(claim).toMatchObject({ claim: 'claimed', disposition: null });
      const fault: BootWalkFault = { workspaceId: held, writerGoal: goalId, label: 'goal-changed' };

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] goal-changed ${fault.label} 1`);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      for (const requestId of seeded[0]!.requestIds)
        expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({ delivery });
      // Zero prefix: A's earlier claim, every other row and every file are unchanged.
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toEqual(claim);
      const refused = workspaceEvidence(root.dataRoot, held);
      expect(refused.files).toEqual(original.files);
      const { goals: plannedGoal, ...plannedRest } = original.content;
      const { goals: changedGoal, ...refusedRest } = refused.content;
      expect(changedGoal).not.toBe(plannedGoal);
      expect(refusedRest).toEqual(plannedRest);

      // The next Boot plans on the changed Goal and recovers A once.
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

  // V1-P vehicle gate (A8 3): a valid long history drains through bounded reads. 12,000 retained
  // requests and one unfinished claim give A a settlement census larger than one writer frame; it
  // travels in staging, the claim settles once and every Workspace binds.

  // The same census on one indexed history: A's walk validates every source on the Items it
  // indexed once, never by scanning the whole history again for each source. A scan per source
  // makes the 12,000-source Boot quadratic in its history.
  it("validates A's whole Boot census on one indexed history, reading each Turn's Items once per walk", async () => {
    const root = await seedRoot(['Indexed history']);
    const [workspaceId] = root.workspaceIds as [string];
    const { template, claim } = await withSeedStore(root, async (store) => {
      const [template] = await seedDecidedApprovals(store, root, [workspaceId], {
        requesterKind: 'person',
        decision: null,
        services: 'none',
      });
      return { template: template!, claim: await seedClaimedPending(store, root, workspaceId) };
    });
    copyRetainedPendingHistory(
      root.dataRoot,
      workspaceId,
      template.requestIds[0]!,
      INDEXED_SOURCES - 1
    );
    // Boot's derived-index owner fills the copies' indexes before any walk.
    rebuildInvalidExistingWorkspaceDerivedIndexes(root.dataRoot);
    const store = createTestStore({ dataRoot: root.dataRoot });
    const coreDb = createTestCoreDb(root.dataRoot);
    const pending = {
      coreDb,
      openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
    };
    // Every read of a listed Turn's Items counts, wherever the walk reads them.
    let reads = 0;
    const listThreadTurns = store.listThreadTurns.bind(store);
    vi.spyOn(store, 'listThreadTurns').mockImplementation((...args) =>
      listThreadTurns(...args).map((turn) =>
        Object.defineProperty({ ...turn }, 'items', {
          enumerable: true,
          get: () => {
            reads++;
            return turn.items;
          },
        })
      )
    );
    try {
      store.startPendingRequestDelivery(pending);
      await recoverPendingRequestsAtBoot(store, pending);
      expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
      expect(readPendingRow(root.dataRoot, workspaceId, claim.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
      expect(reads).toBeLessThan(INDEXED_SOURCES);
    } finally {
      vi.restoreAllMocks();
      closeTestCoreDb(coreDb);
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(root.dataRoot);
    }
  });

  it(
    "keeps A's new answer body unlinked and private when its grouped decision's last group is refused, then links it on the next Boot",
    async () => {
      const root = await seedRoot(['Large answer']);
      const [workspaceId] = root.workspaceIds as [string];
      const [seeded] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [workspaceId], {
          requesterKind: 'person',
          decision: null,
          answer: 'x'.repeat(LARGE_ANSWER_BYTES),
          services: 'none',
        })
      );
      const requestId = seeded!.requestIds[0]!;
      // Answered while its Turn ran, so the answer waits undelivered for Boot.
      expect(readPendingRecord(root.dataRoot, workspaceId, requestId)).toMatchObject({
        resolution: 'answered',
        delivery: 'undelivered',
      });
      const row = readPendingRow(root.dataRoot, workspaceId, requestId);
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const fault: BootWalkFault = {
        workspaceId,
        writer: 'missing-head',
        writerSql: WRITER_THREAD_SQL,
        writerWithin: 'applyProducts',
        writerAfter: 3,
        label: 'pending-writer-large-outcome-close',
      };

      const refused = await startServer(root, fault);
      expect(refused.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      await expectHeld(refused, workspaceId, 'check=records; stage=pending-request-recovery');
      await stopServer(refused);
      // The refused group is the decision's last: the close's terminal.
      expect(refused.output()).toMatch(/writer-stack [^\n]*applyControlTerminal/);
      expectEvidenceUnchanged(root.dataRoot, workspaceId, original);
      expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toEqual(row);

      const published = await startServer(root);
      await expectNotHeld(published, workspaceId);
      await stopServer(published);
      expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
        delivery: 'delivered',
      });
      // The committed decision linked new bodies the refused one held back, and left no private
      // body; beside them only the outcome Turn's post-acknowledgement feedback projection.
      const added = Object.keys(workspaceEvidence(root.dataRoot, workspaceId).files).filter(
        (path) => !(path in original.files)
      );
      const bodies = added.filter((path) => /^evidence\/backend\/sha256\/[0-9a-f]{64}$/.test(path));
      expect(bodies.length).toBeGreaterThan(0);
      expect(added.filter((path) => !bodies.includes(path))).toEqual([
        expect.stringMatching(/\/feedback\.json$/),
      ]);
    },
    CASE_TIMEOUT_MS
  );

  it(
    'publishes no MCP Item into a held Workspace when a later missing Item names a Turn outside its Thread',
    async () => {
      const root = await seedRoot(['Two missing Items', 'Healthy']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const heldCalls = await seedMcpCalls(store, root, held, [
          { existing: false },
          { existing: false },
        ]);
        const thread = await store.createThread(held, 'Other Thread');
        const other = await store.createTurn(held, thread.id, 'Other', root.actor, null);
        await store.updateTurn(other.id, { status: 'completed', completedAt: COMPLETED_AT });
        const healthyCalls = await seedMcpCalls(store, root, healthy, [{ existing: false }]);
        return { heldCalls, otherTurnId: other.id, healthyCalls };
      });
      // Stopped retained-record fault: the later Call names a Turn in another Thread of A.
      expect(
        writeCapabilityCallColumn(
          root.dataRoot,
          held,
          seeded.heldCalls.calls[1]!.callId,
          'turn_id',
          seeded.otherTurnId
        )
      ).toBe(1);
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=records; stage=mcp-item-backfill');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        // The valid first Item stayed unwritten too.
        for (const call of seeded.heldCalls.calls)
          expect(store.getItemLineage(held, call.itemId)).toBeUndefined();
        expect(
          store.getThreadItem(
            healthy,
            seeded.healthyCalls.threadId,
            seeded.healthyCalls.calls[0]!.itemId
          )
        ).toMatchObject({ causationId: seeded.healthyCalls.calls[0]!.callId });
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    {
      owner: 'Core authority',
      fault: (current: string): BootWalkFault => ({
        workspaceId: current,
        fail: PENDING_WALK_SQL,
        shared: true,
        label: 'pending-shared-core',
      }),
      marker: '[boot-walk-fault] core-refused',
      cause: '[boot-walk-fault] Core authority is unavailable.',
    },
    {
      owner: 'Workspace census',
      fault: (current: string): BootWalkFault => ({
        workspaceId: current,
        fail: PENDING_WALK_SQL,
        census: 'lost',
        label: 'pending-census-lost',
      }),
      marker: '[boot-walk-fault] census-refused',
      cause: 'EIO: i/o error, scandir',
    },
  ])(
    'stops Boot without binding a listener when the $owner fails while a Workspace walk is current',
    async ({ fault, marker, cause }) => {
      const root = await seedRoot(['Healthy before', 'Current', 'Healthy after']);
      const current = root.workspaceIds[1]!;
      await withSeedStore(root, async (store) => {
        for (const id of root.workspaceIds) await seedClaimedPending(store, root, id);
      });
      const injected = fault(current);
      const outcome = await runUntilBootDecision(root, injected);
      expect(outcome.output).toContain(`[boot-walk-fault] hit ${injected.label}`);
      expect(outcome.output).toContain(marker);
      expect(outcome.running).toBe(false);
      expect(outcome.exitCode).not.toBe(0);
      expect(outcome.output).toContain(
        `NanoCore boot failed during critical phase "scheduler-restart-recovery": ${cause}`
      );
      // The shared cause is not attributed to the Workspace whose walk was current.
      expect(outcome.output).not.toContain('Boot recovery held Workspace');
      expect(outcome.output).not.toContain('App server is running');
      expect(outcome.output).not.toContain('NanoHost server is running');
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    {
      site: 'outcome close, transcript, executor and acknowledgement',
      // The whole window from the Pending walk to the bind: the close's terminal publication and
      // its acknowledgement run on the writer queue, whose stack no longer names the walk.
      within: undefined,
      outside: ['assertNewTurnIdentity'],
      sibling: 'served',
    },
    { site: 'creation identity', within: ['assertNewTurnIdentity'], sibling: 'held' },
  ] as const)(
    'proves the healthy person outcome at Boot from its own Workspace while a sibling Turn selector is unreadable ($site)',
    async ({ within, sibling, ...rest }) => {
      const root = await seedRoot(['Healthy outcome', 'Unreadable selector']);
      const [healthy, unreadable] = root.workspaceIds as [string, string];
      const [seeded] = await withSeedStore(root, async (store) => {
        // An unassociated active Turn makes the association check read its admitted executor.
        const other = await store.createThread(healthy, 'Other conversation');
        await store.createTurn(healthy, other.id, 'Still running', root.actor, null);
        return seedDecidedApprovals(store, root, [healthy], {
          requesterKind: 'person',
          decision: 'denied',
          services: 'none',
        });
      });
      const requestId = seeded!.requestIds[0]!;
      expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({
        delivery: 'undelivered',
        delivery_turn_id: null,
      });
      // Global owner discovery would read this selector in the sibling for the healthy outcome.
      const fault: BootWalkFault = {
        workspaceId: unreadable,
        fail: TURN_SELECTOR_SQL,
        arm: PENDING_ASSOCIATION_SQL,
        ...(within ? { within } : {}),
        ...('outside' in rest ? { outside: rest.outside } : {}),
        label: `pending-outcome-sibling-${sibling}`,
      };
      const original = workspaceEvidence(root.dataRoot, unreadable);

      const server = await startServer(root, fault);
      expectListening(server);
      // Entry marker: the Pending walk ran its own read before the outcome was admitted.
      expect(server.output()).toContain('[boot-walk-fault] armed');
      if (sibling === 'held') {
        // Only the creation identity needs every sibling's answer; one that cannot answer is held.
        expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
        await expectHeld(server, unreadable, 'check=database; stage=scope-admission');
      }
      await expectNotHeld(server, healthy);
      await expectServed(server, [healthy], sibling === 'held' ? unreadable : null);
      await stopServer(server);
      const row = readPendingRow(root.dataRoot, healthy, requestId);
      expect(row).toMatchObject({ delivery: 'delivered' });
      await withSeedStore(root, (store) => {
        expect(
          store.getTurn(healthy, seeded!.threadId, row.delivery_turn_id as string)
        ).toMatchObject({ status: 'completed', threadId: seeded!.threadId });
      });
      expectEvidenceUnchanged(root.dataRoot, unreadable, original);
      if (sibling === 'served') {
        // After the result: no step of the healthy outcome read the sibling's selector.
        expect(server.output()).not.toContain('[boot-walk-fault] hit');
        expect(bootDecisionLines(server)).not.toContain('Boot recovery held Workspace');
      }
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { proof: 'every frozen batch row', fault: 'one no longer decodes' },
    { proof: 'the failed terminal', fault: "its Task's Goal is gone" },
  ] as const)(
    "proves $proof of a configured Worker outcome on its writer's own rules before the Core post at startup, and holds A with no submission when $fault",
    async ({ fault }) => {
      const root = await seedRoot(['Startup proof fails', 'Configured Worker']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, root.workspaceIds, {
          count: 2,
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const frozen = root.workspaceIds.map((id, index) =>
        readPendingRow(root.dataRoot, id, seeded[index]!.requestIds[0]!)
      );
      const [heldTurn, healthyTurn] = frozen.map((row) => row.delivery_turn_id as string) as [
        string,
        string,
      ];
      if (fault === 'one no longer decodes')
        // Stopped retained-row fault: A's second batch row no longer decodes; the scan skips it.
        writePendingHeldResult(root.dataRoot, held, seeded[0]!.requestIds[1]!, '{');
      else {
        // A's outcome Thread is a Goal card Task whose Goal row is gone while stopped: a refused
        // or uncertain post would be followed by a failed terminal its Task owner refuses.
        const goalThreadId = await withSeedStore(
          root,
          async (store) => (await store.createThread(held, 'Goal coordination')).id
        );
        const goalId = seedEndedGoalTask(root.dataRoot, held, {
          taskThreadId: seeded[0]!.threadId,
          goalThreadId,
          userId: root.actor.id,
        });
        removeGoal(root.dataRoot, held, goalId);
      }
      const original = workspaceEvidence(root.dataRoot, held);
      const admission = vi.spyOn(productTurns, 'startProductTurn');
      const warnings = vi.spyOn(console, 'warn');
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      try {
        const manifest = createTestAgentSetup({ agentId: WORKER_AGENT_ID }).manifest;
        await recordTestNativeRuntimeTarget(coreDb);
        const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifest);
        createSimulatedApp({
          coreDb,
          store,
          dataRoot: root.dataRoot,
          nanoHostStorage,
          agentManifests: [manifest],
        });
        // Both proofs run in the outcome's first decision, before its Core post.
        await vi.waitFor(
          () => expect(isScopeAdmitted(root.dataRoot, 'workspace', held)).toBe(false),
          { timeout: 30_000, interval: 100 }
        );
        expect(warnings).toHaveBeenCalledWith(
          `Boot recovery held Workspace ${held} during pending-request-recovery.`,
          fault === 'one no longer decodes'
            ? expect.any(String)
            : 'Task terminal fact requires its linked Goal owner.'
        );
        // The sibling progresses through its own original admission, delivery and terminal.
        await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1), {
          timeout: 30_000,
          interval: 100,
        });
        expect(admission.mock.calls[0]![0].reservedTurnId).toBe(healthyTurn);
        await expect(admission.mock.results[0]!.value).resolves.toMatchObject({
          turn: { id: healthyTurn, status: 'completed' },
        });
        expect(readPendingRow(root.dataRoot, healthy, seeded[1]!.requestIds[0]!)).toMatchObject({
          delivery: 'delivered',
          delivery_turn_id: healthyTurn,
        });
        expect(admission).toHaveBeenCalledTimes(1);
        // Nothing reached Core for A: no scheduler admission names its outcome Turn.
        expect(
          listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId: held,
            statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          }).filter((entry) => entry.turnId === heldTurn)
        ).toEqual([]);
      } finally {
        admission.mockRestore();
        warnings.mockRestore();
        vi.unstubAllEnvs();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
      // A's frozen batch and pending Turn remain for the Boot that admits A again.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded[0]!.requestIds[0]!)).toEqual(frozen[0]);
    },
    CASE_TIMEOUT_MS
  );

  // V1-P release witness, input 3: the startup handoff's first Core admission pauses inside its
  // actual native open. Boot awaits `startupPendingDeliveryDecisions()` before either bind, so that
  // join stays pending while paused. A shared writer failure then rejects it with no submission and
  // no release, unknown or terminal post; each control ends the first decision another way.

  it.each([
    { clock: 'stepped back', outcome: 'holds A with no prefix' },
    { clock: 'unshifted', outcome: 'admits the same batch' },
  ] as const)(
    "decides a Worker outcome freeze on its planned Turn inside A's grouped decision when the clock is $clock and $outcome",
    async ({ clock }) => {
      const root = await seedRoot(['Freeze clock']);
      const [workspaceId] = root.workspaceIds as [string];
      const { claim, denial } = await withSeedStore(root, async (store) => ({
        claim: await seedClaimedPending(store, root, workspaceId),
        denial: (
          await seedDecidedApprovals(store, root, [workspaceId], {
            requesterKind: 'worker',
            decision: 'denied',
            services: 'none',
          })
        )[0]!,
      }));
      const denialId = denial.requestIds[0]!;
      const claimRow = readPendingRow(root.dataRoot, workspaceId, claim.requestId);
      const denialRow = readPendingRow(root.dataRoot, workspaceId, denialId);
      // Decided while its Thread was busy, so the denial waits undelivered for Boot.
      expect(denialRow).toMatchObject({ delivery: 'undelivered' });
      const decided = (requestId: string) =>
        readPendingRecord(root.dataRoot, workspaceId, requestId)!;
      const decision = decided(denialId);
      expect(decision).toMatchObject({ resolution: 'denied', decidedAt: expect.any(String) });
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      // Boot's configuration still declares the Worker agent: the requester keeps its authority.
      const pending = {
        coreDb,
        agentAuthority: () => true,
        openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
      };
      const plans = vi.spyOn(store, 'publishPendingPlan');
      const warnings = vi.spyOn(console, 'warn');
      try {
        store.startPendingRequestDelivery(pending);
        if (clock === 'stepped back') {
          // After the claim's decision and one millisecond before the denial's.
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(Date.parse(decision.decidedAt!) - 1);
          expect(Date.parse(decided(claim.requestId).decidedAt!)).toBeLessThan(Date.now());
        }
        await recoverPendingRequestsAtBoot(store, pending);
        if (clock === 'stepped back') {
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(false);
          // The one plan reached A's writer, whose freeze decision refused it.
          expect(plans).toHaveBeenCalledTimes(1);
          expect(warnings).toHaveBeenCalledWith(
            `Boot recovery held Workspace ${workspaceId} during pending-request-recovery.`,
            'The decided Pending tuple has invalid canonical Items: delivery-association.'
          );
          // The zero prefix below: neither the settlement nor the outcome admission committed.
        } else {
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
          // One grouped decision admitted one Worker outcome Turn and froze the denial on it.
          expect(plans).toHaveBeenCalledTimes(1);
          const row = readPendingRow(root.dataRoot, workspaceId, denialId);
          expect(row).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
          const admitted = store
            .listThreadTurns(workspaceId, denial.threadId)
            .filter((turn) => turn.agentId === WORKER_AGENT_ID && turn.id !== denial.raisingTurnId);
          expect(admitted.map((turn) => turn.id)).toEqual([row.delivery_turn_id]);
        }
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
      if (clock === 'stepped back') {
        // Zero prefix: the earlier claim and the denial keep their bytes, and no file was added.
        expect(readPendingRow(root.dataRoot, workspaceId, claim.requestId)).toEqual(claimRow);
        expect(readPendingRow(root.dataRoot, workspaceId, denialId)).toEqual(denialRow);
        expect(workspaceEvidence(root.dataRoot, workspaceId).files).toEqual(original.files);
      } else {
        expect(readPendingRow(root.dataRoot, workspaceId, claim.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
        });
      }
    },
    CASE_TIMEOUT_MS
  );
});
