import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { recoverPendingRequestsAtBoot } from '../runtime/pending-request-flow.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import {
  findWorkspaceQueueInputRef,
  readWorkspaceQueueInput,
} from '../storage/workspace-queue-inputs.js';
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
  MCP_WALK_SQL,
  seedClaimedPending,
  seedDecidedApprovals,
  seedMcpCalls,
  seedRoot,
  startServer,
  stopServer,
  TURN_RECORD_SQL,
  TURN_TIMELINE_SQL,
  WORKER_AGENT_ID,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  contradictTurnCompletionStopReason,
  contradictTurnRecord,
  readPendingRecord,
  readPendingRow,
  removeGoal,
  seedEndedGoalTask,
  workspaceEvidence,
  writePendingPublication,
} from '../test-support/boot-walk-evidence.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it(
    'holds only the Workspace whose Pending record names a wrong-Thread publication and settles its healthy siblings',
    async () => {
      const root = await seedRoot(['Healthy before', 'Wrong publication', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const pending = await withSeedStore(root, async (store) => {
        const seeded = [];
        for (const id of root.workspaceIds) seeded.push(await seedClaimedPending(store, root, id));
        return seeded;
      });
      const foreignTurnId = await withSeedStore(root, async (store) => {
        const thread = await store.createThread(held, 'Other Thread');
        const turn = await store.createTurn(held, thread.id, 'Other', root.actor, null);
        await store.updateTurn(turn.id, { status: 'completed', completedAt: COMPLETED_AT });
        return turn.id;
      });
      const heldRequest = pending[1]!;
      const originalPublication = readPendingRow(root.dataRoot, held, heldRequest.requestId)
        .publication_turn_id as string;
      expect(originalPublication).toEqual(expect.any(String));
      // Stopped retained-record fault: the record now names a Turn in another Thread of A.
      expect(
        writePendingPublication(root.dataRoot, held, heldRequest.requestId, foreignTurnId)
      ).toBe(1);
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=recovery; stage=pending-request-recovery');
      await expectServed(server, [before, after], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      for (const [index, id] of root.workspaceIds.entries()) {
        const row = readPendingRow(root.dataRoot, id, pending[index]!.requestId);
        if (id === held) expect(row).toMatchObject({ claim: 'claimed', disposition: null });
        else
          expect(row).toMatchObject({
            claim: 'finished',
            disposition: 'outcome-unknown',
            disposition_reason: 'restart',
          });
      }

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=recovery; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Restore the original verified evidence while stopped; the next Boot settles A.
      expect(
        writePendingPublication(root.dataRoot, held, heldRequest.requestId, originalPublication)
      ).toBe(1);
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      expect(readPendingRow(root.dataRoot, held, heldRequest.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { position: 'first', contradiction: 'record', only: '' },
    { position: 'last', contradiction: 'record', only: '' },
    { position: 'last', contradiction: 'stop reason', only: ' only in its stop reason' },
  ] as const)(
    'proves every service publication before the restart settlement and holds A unchanged when its $position publication contradicts its completion$only',
    async ({ position, contradiction }) => {
      const root = await seedRoot(['Healthy', 'Contradicted publication']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const pending = await withSeedStore(root, async (store) => {
        const seeded: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds)
          for (let index = 0; index < 2; index++)
            seeded.push(await seedClaimedPending(store, root, id));
        return seeded;
      });
      const requests = { [healthy]: pending.slice(0, 2), [held]: pending.slice(2) };
      const publications = requests[held]!.map(
        (request) =>
          readPendingRow(root.dataRoot, held, request.requestId).publication_turn_id as string
      );
      expect(new Set(publications).size).toBe(2);
      // Stopped retained fault: one sealed service Turn no longer matches its completion, either in
      // its record or only in the completion's stop reason, which the writer maps to the status.
      const contradicted = publications[position === 'first' ? 0 : 1]!;
      const restore =
        contradiction === 'record'
          ? contradictTurnRecord(root.dataRoot, held, contradicted, 'durationMs', 987_654)
          : contradictTurnCompletionStopReason(root.dataRoot, held, contradicted, 'error');
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // No settlement or publication reached A: its rows, Items and files are the stopped ones.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      for (const request of requests[held]!)
        expect(readPendingRow(root.dataRoot, held, request.requestId)).toMatchObject({
          claim: 'claimed',
          disposition: null,
        });
      for (const request of requests[healthy]!)
        expect(readPendingRow(root.dataRoot, healthy, request.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
        });
      // The refusal is A's own proof of that publication, not its writer's later refusal.
      expect(bootDecisionLines(server)).toContain(
        `Turn ${contradicted} is terminal and the publication conflicts with the already-decided record.`
      );

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=records; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Repairing the original record while stopped lets the next Boot recover A once.
      restore();
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      for (const request of requests[held]!)
        expect(readPendingRow(root.dataRoot, held, request.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
        });
    },
    CASE_TIMEOUT_MS
  );

  it(
    "proves a Worker outcome's delivery bookkeeping before a later service publication refuses, and holds A unchanged",
    async () => {
      const root = await seedRoot(['Healthy', 'Contradicted publication']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        // The claims come first: the freeze is the last seeded effect, as a stopped Core leaves it.
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        const outcomes = await seedDecidedApprovals(store, root, root.workspaceIds, {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        });
        return root.workspaceIds.map((workspaceId, index) => {
          const requestId = outcomes[index]!.requestIds[0]!;
          const row = readPendingRow(root.dataRoot, workspaceId, requestId);
          expect(row).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
          return {
            workspaceId,
            requestId,
            threadId: outcomes[index]!.threadId,
            deliveryTurnId: row.delivery_turn_id as string,
            claim: claims[index]!,
          };
        });
      });
      // Stopped retained state: each Worker outcome Turn ended before its delivery was recorded.
      await withSeedStore(root, async (store) => {
        for (const entry of seeded) {
          await store.updateTurn(entry.deliveryTurnId, { status: 'running' });
          await store.updateTurn(entry.deliveryTurnId, {
            status: 'completed',
            completedAt: COMPLETED_AT,
          });
        }
      });
      // Stopped retained-record fault: A's later service Turn no longer matches its completion.
      const publication = readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)
        .publication_turn_id as string;
      const restore = contradictTurnRecord(root.dataRoot, held, publication, 'durationMs', 987_654);
      const original = workspaceEvidence(root.dataRoot, held);
      const heldOutcome = readPendingRow(root.dataRoot, held, seeded[1]!.requestId);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // The same walk takes the delivery bookkeeping branch in the healthy sibling.
      expect(readPendingRow(root.dataRoot, healthy, seeded[0]!.requestId)).toMatchObject({
        delivery: 'delivery-unknown',
      });
      // The bookkeeping did not reach A ahead of its refused publication.
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.requestId)).toEqual(heldOutcome);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toMatchObject({
        claim: 'claimed',
        disposition: null,
      });
      expect(bootDecisionLines(server)).toContain(
        `Turn ${publication} is terminal and the publication conflicts with the already-decided record.`
      );

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=records; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Repairing the original record while stopped lets the next Boot recover A once.
      restore();
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      for (const entry of seeded) {
        expect(readPendingRow(root.dataRoot, entry.workspaceId, entry.requestId)).toMatchObject({
          delivery: 'delivery-unknown',
        });
        expect(
          readPendingRow(root.dataRoot, entry.workspaceId, entry.claim.requestId)
        ).toMatchObject({ claim: 'finished', disposition: 'outcome-unknown' });
      }
    },
    CASE_TIMEOUT_MS
  );

  it(
    "proves a person outcome's Core-local publication Task terminal fact before the restart settlement, and holds A unchanged when its Task's Goal is gone",
    async () => {
      const root = await seedRoot(['Healthy', 'Task Goal gone']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        // The person batch's close is the write after its freeze: the seeding Core stops before it.
        const close = store.completeWorkspaceTurn.bind(store);
        const stop = vi
          .spyOn(store, 'completeWorkspaceTurn')
          .mockImplementation(async (...args) =>
            args[4]?.pending?.some((command) => command.action === 'delivery-prove')
              ? store.getTurnById(args[2])
              : close(...args)
          );
        const outcomes = await seedDecidedApprovals(store, root, root.workspaceIds, {
          requesterKind: 'person',
          decision: 'denied',
          services: 'frozen',
        });
        stop.mockRestore();
        return root.workspaceIds.map((workspaceId, index) => {
          const requestIds = outcomes[index]!.requestIds;
          const deliveryTurnId = readPendingRow(root.dataRoot, workspaceId, requestIds[0]!)
            .delivery_turn_id as string;
          return {
            requestIds,
            threadId: store.getTurnById(deliveryTurnId).threadId,
            claim: claims[index]!,
          };
        });
      });
      // A's outcome Thread is a Goal card Task of an ended Goal whose row is gone while stopped.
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

      const watch: BootWalkFault = { workspaceId: held, writerWatch: true, label: 'task-fact' };
      const server = await startServer(root, watch);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expect(bootDecisionLines(server)).toContain(
        'Task terminal fact requires its linked Goal owner'
      );
      // The intact preflight refuses before A's writer: no write entered A's database.
      expect(server.output()).not.toContain('[boot-walk-fault] writer-entered');
      // The sibling's publication took the same branch of the same walk.
      for (const requestId of seeded[0]!.requestIds)
        expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({
          delivery: 'delivered',
        });
      // A's publication terminal would refuse after the settlement: neither committed.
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
        expect(readPendingRow(root.dataRoot, held, requestId)).toMatchObject({
          delivery: 'delivered',
        });
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds only the Workspace whose own writer refuses its MCP Item publication with a definite precondition',
    async () => {
      const root = await seedRoot(['Healthy before', 'Writer refusal', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const out = [];
        for (const id of root.workspaceIds)
          out.push(await seedMcpCalls(store, root, id, [{ existing: false }]));
        return out;
      });
      // The walk's own publication request reaches A's writer, which observes no Turn head.
      const fault: BootWalkFault = {
        workspaceId: held,
        writer: 'missing-head',
        label: 'mcp-writer-missing-head',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=mcp-item-backfill');
      await expectServed(server, [before, after], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        for (const [index, id] of root.workspaceIds.entries()) {
          const call = seeded[index]!.calls[0]!;
          if (id === held) expect(store.getItemLineage(id, call.itemId)).toBeUndefined();
          else
            expect(store.getThreadItem(id, seeded[index]!.threadId, call.itemId)).toMatchObject({
              causationId: call.callId,
              parentItemId: seeded[index]!.parentItemId,
              status: 'completed',
            });
        }
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    ['first', 0],
    ['last', 1],
  ] as const)(
    'fills the healthy Workspace scanned %s without consulting a sibling whose timeline is unreadable',
    async (_order, healthyIndex) => {
      const root = await seedRoot(['First', 'Second']);
      const healthy = root.workspaceIds[healthyIndex]!;
      const unreadable = root.workspaceIds[1 - healthyIndex]!;
      const seeded = await withSeedStore(root, async (store) => {
        // A settled Turn gives the sibling a timeline that no other Boot walk rewrites.
        const thread = await store.createThread(unreadable, 'Settled conversation');
        const turn = await store.createTurn(unreadable, thread.id, 'Hello', root.actor, null);
        await store.updateTurn(turn.id, { status: 'completed', completedAt: COMPLETED_AT });
        return seedMcpCalls(store, root, healthy, [{ existing: false }]);
      });
      const fault: BootWalkFault = {
        workspaceId: unreadable,
        fail: TURN_TIMELINE_SQL,
        arm: MCP_WALK_SQL,
        label: 'mcp-sibling-timeline',
      };
      const original = workspaceEvidence(root.dataRoot, unreadable);

      const server = await startServer(root, fault);
      const output = server.output();
      // Armed by the MCP walk's own read, then disarmed when the App listener binds after Boot.
      expect(output.indexOf('[boot-walk-fault] armed')).toBeGreaterThanOrEqual(0);
      expect(output.indexOf('[boot-walk-fault] disarmed')).toBeGreaterThan(
        output.indexOf('[boot-walk-fault] armed')
      );
      await expectNotHeld(server, healthy);
      await expectServed(server, [healthy], null);
      await stopServer(server);
      expect(server.output()).not.toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectEvidenceUnchanged(root.dataRoot, unreadable, original);
      await withSeedStore(root, (store) => {
        expect(
          store.getThreadItem(healthy, seeded.threadId, seeded.calls[0]!.itemId)
        ).toMatchObject({ causationId: seeded.calls[0]!.callId, status: 'completed' });
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    "holds only the Workspace whose frozen Worker outcome fails its owner's pre-submit read at startup and leaves that outcome untouched",
    async () => {
      const root = await seedRoot(['Pre-submit read fails', 'Healthy frozen']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, root.workspaceIds, {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const frozen = root.workspaceIds.map((id, index) => {
        const row = readPendingRow(root.dataRoot, id, seeded[index]!.requestIds[0]!);
        expect(row).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
        return row;
      });
      // The scan reads the held outcome successfully; only the owner's own proof read then fails.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: TURN_RECORD_SQL,
        within: ['prepareTurn'],
        live: ['prepareTurn'],
        label: 'pending-handoff-presubmit',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectNotHeld(server, healthy);
      // The sibling still progresses: its own owner refuses it, so its batch is closed out.
      await vi.waitFor(
        () =>
          expect(readPendingRow(root.dataRoot, healthy, seeded[1]!.requestIds[0]!)).toMatchObject({
            delivery: 'closed-out',
          }),
        { timeout: 60_000, interval: 250 }
      );
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // No release, unknown or terminal post reached the held Workspace: its bytes are the seeded ones.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded[0]!.requestIds[0]!)).toEqual(frozen[0]);
      await withSeedStore(root, (store) => {
        expect(
          store.getTurn(held, seeded[0]!.threadId, frozen[0]!.delivery_turn_id as string).status
        ).toBe('pending');
        expect(
          store.getTurn(healthy, seeded[1]!.threadId, frozen[1]!.delivery_turn_id as string)
        ).toMatchObject({ status: 'failed', error: { code: 'agent_not_found' } });
      });
    },
    CASE_TIMEOUT_MS
  );

  // V1-P release witness, input 3 at the entry: Boot joins each startup handoff's first decision
  // before either listener binds. A shared failure inside that decision, before any Core post,
  // stops Boot with neither listener bound and no release, unknown or terminal post.

  // A Worker call claim a restart left unfinished settles as outcome-unknown, so the same walk's
  // tail finds it ready for its Worker. A's one grouped decision settles it and freezes it on one
  // admitted Worker outcome Turn; the writer derives that Turn's input from the settled row the
  // earlier group produced, not from the claimed row the plan was read on.
  it(
    "settles A's unfinished Worker call claim and freezes its settled outcome on one admitted Worker Turn in one grouped decision",
    async () => {
      const root = await seedRoot(['Worker settlement']);
      const [workspaceId] = root.workspaceIds as [string];
      const call = await withSeedStore(root, async (store) => {
        const [seeded] = await seedDecidedApprovals(store, root, [workspaceId], {
          requesterKind: 'worker',
          decision: null,
          services: 'none',
        });
        const requestId = seeded!.requestIds[0]!;
        // The grant's own external execution reservation, as the approval route posts it after
        // its preflights; the restart then leaves the reserved call unfinished.
        const source = readPendingRecord(root.dataRoot, workspaceId, requestId)!;
        const reserved = await store.applyPendingRequestCommand(workspaceId, {
          action: 'claim',
          workspaceId,
          threadId: seeded!.threadId,
          requestId,
          actor: { kind: 'user', id: root.ownerUserId },
          now: new Date().toISOString(),
          decisionContext: { kind: 'local', userId: root.ownerUserId },
          expected: [{ requestId, sourceHash: commandInputHash(source) }],
        });
        expect(reserved.applied).toBe('claimed');
        return { ...seeded!, requestId };
      });
      expect(readPendingRecord(root.dataRoot, workspaceId, call.requestId)).toMatchObject({
        resolution: 'granted',
        claim: 'claimed',
        disposition: null,
      });
      expect(readPendingRow(root.dataRoot, workspaceId, call.requestId)).toMatchObject({
        delivery: 'undelivered',
      });
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      // Boot's configuration still declares the Worker agent: the requester keeps its authority.
      const pending = {
        coreDb,
        agentAuthority: () => true,
        openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
      };
      const plans = vi.spyOn(store, 'publishPendingPlan');
      try {
        store.startPendingRequestDelivery(pending);
        await recoverPendingRequestsAtBoot(store, pending);
        expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
        // One plan carries the settlement and the Worker freeze that selects the settled row.
        expect(plans).toHaveBeenCalledTimes(1);
        const commands = plans.mock.calls[0]![2].flatMap((group) =>
          group.kind === 'pending'
            ? [group.input.input]
            : group.kind === 'products'
              ? (group.transition.pending ?? [])
              : []
        );
        expect(commands).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ action: 'settle-unfinished' }),
            expect.objectContaining({
              action: 'freeze',
              executor: 'worker',
              expectedSelection: [call.requestId],
            }),
          ])
        );
        const row = readPendingRow(root.dataRoot, workspaceId, call.requestId);
        expect(row).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
          delivery: 'frozen',
          delivery_turn_id: expect.any(String),
        });
        const turnId = row.delivery_turn_id as string;
        const admitted = store
          .listThreadTurns(workspaceId, call.threadId)
          .filter((turn) => turn.agentId === WORKER_AGENT_ID && turn.id !== call.raisingTurnId);
        expect(admitted.map((turn) => turn.id)).toEqual([turnId]);
        // The admitted Turn's frozen input is the settled outcome, with its original association.
        const scope = { workspaceId, threadId: call.threadId, turnId };
        const manifestRef = findWorkspaceQueueInputRef(root.dataRoot, scope, {
          inputId: turnId,
          originalInvocationId: turnId,
        });
        const manifest = JSON.parse(
          readWorkspaceQueueInput(root.dataRoot, scope, manifestRef!)!.text
        ) as { inputId: string; digest: string }[];
        expect(manifest).toHaveLength(1);
        const member = readWorkspaceQueueInput(root.dataRoot, scope, {
          owner: { kind: 'workspace', workspaceId },
          ...manifest[0]!,
        });
        expect(JSON.parse(member!.text)).toMatchObject({
          requestId: call.requestId,
          publicationTurnId: turnId,
          resolution: 'granted',
          disposition: 'outcome-unknown',
          reason: 'restart',
        });
      } finally {
        vi.restoreAllMocks();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
    },
    CASE_TIMEOUT_MS
  );
});
