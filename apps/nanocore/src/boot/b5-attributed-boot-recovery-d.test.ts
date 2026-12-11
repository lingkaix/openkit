import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PENDING_PROJECTION_ROLES, pendingRequestItemId } from '../runtime/pending-requests.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import type { BootWalkFault } from '../test-support/b5-boot-recovery.js';
import {
  ACTIVE_TURN_SQL,
  bootDecisionLines,
  CASE_TIMEOUT_MS,
  CLOSED_OUT_ITEMS,
  cleanupB5BootRecovery,
  expectEvidenceUnchanged,
  expectHeld,
  expectListening,
  expectNotHeld,
  expectServed,
  PENDING_BOOT_POSTS,
  PENDING_PAGE_SQL,
  runUntilBootDecision,
  seedClaimedPending,
  seedDecidedApprovals,
  seedOrphanAssistantTurn,
  seedPendingBootPost,
  seedRoot,
  startServer,
  stopServer,
  TURN_SELECTOR_SQL,
  WORKSPACE_RECORD_SQL,
  WRITER_THREAD_SQL,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import { readPendingRow, workspaceEvidence } from '../test-support/boot-walk-evidence.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it(
    'HP19 interrupts an orphaned private Administration Turn in the personal Workspace while holding an unreadable sibling Workspace',
    async () => {
      const root = await seedRoot(['Healthy before', 'Unreadable sibling', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const seeded = await withSeedStore(root, async (store, coreDb) => {
        const projectOrphans = await Promise.all(
          root.workspaceIds.map((id) => seedOrphanAssistantTurn(store, root, id))
        );
        const personal = await store.ensureQuickChatWorkspace(root.ownerUserId);
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: root.ownerUserId,
          workspaceId: personal.id,
        });
        const adminThread = await store.createThread(
          personal.id,
          'Administration',
          undefined,
          'administration',
          { visibility: 'private', privateOwnerUserId: root.ownerUserId }
        );
        const adminTurn = await store.createTurn(
          personal.id,
          adminThread.id,
          'Inspect configuration before restart.',
          root.actor,
          null,
          { agentId: 'assistant', status: 'running' }
        );
        return {
          projectOrphans,
          personalWorkspaceId: personal.id,
          adminThreadId: adminThread.id,
          adminTurnId: adminTurn.id,
        };
      });
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: ACTIVE_TURN_SQL,
        label: 'hp19-unreadable-sibling',
      };
      const heldOriginal = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=assistant-turn-recovery');
      await expectNotHeld(server, seeded.personalWorkspaceId);
      await expectServed(server, [before, after], held);
      await stopServer(server);

      expectEvidenceUnchanged(root.dataRoot, held, heldOriginal);
      await withSeedStore(root, (store) => {
        expect(store.getTurnById(seeded.projectOrphans[1]!.turnId).status).toBe('running');
        for (const index of [0, 2]) {
          expect(store.getTurnById(seeded.projectOrphans[index]!.turnId)).toMatchObject({
            status: 'interrupted',
            error: { code: 'recovery_required' },
          });
        }
        expect(
          store.getTurn(seeded.personalWorkspaceId, seeded.adminThreadId, seeded.adminTurnId)
        ).toMatchObject({
          id: seeded.adminTurnId,
          status: 'interrupted',
          error: { code: 'recovery_required' },
        });
        expect(
          store
            .getTurnEvents(seeded.adminTurnId)
            .filter((event) => event.event === 'turn.completed')
        ).toHaveLength(1);
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    "closes the idle tail's 17 denials out on one completed Turn with every original association, exactly once across restart",
    async () => {
      const root = await seedRoot(['Healthy', 'Grouped closeout']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const { claims, denials } = await withSeedStore(root, async (store) => {
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        const denials = [
          ...(await seedDecidedApprovals(store, root, [healthy], {
            requesterKind: 'worker',
            decision: 'denied',
            services: 'none',
          })),
          ...(await seedDecidedApprovals(store, root, [held], {
            count: 17,
            requesterKind: 'worker',
            decision: 'denied',
            services: 'none',
          })),
        ];
        return { claims, denials };
      });
      // Each denial resolved while its Thread was busy, so none was delivered.
      for (const [index, id] of root.workspaceIds.entries())
        for (const requestId of denials[index]!.requestIds)
          expect(readPendingRow(root.dataRoot, id, requestId)).toMatchObject({
            delivery: 'undelivered',
          });
      expect(readPendingRow(root.dataRoot, held, claims[1]!.requestId)).toMatchObject({
        claim: 'claimed',
        disposition: null,
      });

      const server = await startServer(root);
      await expectNotHeld(server, held);
      await expectServed(server, root.workspaceIds, null);
      await stopServer(server);
      expect(bootDecisionLines(server)).not.toContain('Boot recovery held Workspace');
      for (const [index, id] of root.workspaceIds.entries())
        expect(readPendingRow(root.dataRoot, id, claims[index]!.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
        });
      expect(readPendingRow(root.dataRoot, healthy, denials[0]!.requestIds[0]!)).toMatchObject({
        delivery: 'closed-out',
      });
      // Every one of A's 17 denials closed out on the same one Turn of its own Thread.
      const closed = denials[1]!.requestIds.map((requestId) =>
        readPendingRow(root.dataRoot, held, requestId)
      );
      const closeoutTurnId = closed[0]!.publication_turn_id as string;
      expect(closeoutTurnId).toEqual(expect.any(String));
      for (const row of closed)
        expect(row).toMatchObject({ delivery: 'closed-out', publication_turn_id: closeoutTurnId });
      await withSeedStore(root, (store) => {
        const turn = store.getTurn(held, denials[1]!.threadId, closeoutTurnId);
        expect(turn).toMatchObject({ status: 'completed', threadId: denials[1]!.threadId });
        // The Turn carries exactly each denial's own outcome Items, once each.
        const own = new Set(
          denials[1]!.requestIds.flatMap((requestId) =>
            PENDING_PROJECTION_ROLES.map((role) => pendingRequestItemId(requestId, role))
          )
        );
        expect(turn.items).toHaveLength(CLOSED_OUT_ITEMS);
        expect(new Set(turn.items.map((item) => item.id)).size).toBe(CLOSED_OUT_ITEMS);
        for (const item of turn.items) expect(own.has(item.id), item.id).toBe(true);
      });
      const closedOut = workspaceEvidence(root.dataRoot, held);

      // Exactly once: the next Boot decides nothing more for A.
      const repeated = await startServer(root);
      await expectNotHeld(repeated, held);
      await stopServer(repeated);
      expect(bootDecisionLines(repeated)).not.toContain('Boot recovery held Workspace');
      expectEvidenceUnchanged(root.dataRoot, held, closedOut);
    },
    CASE_TIMEOUT_MS
  );

  it(
    'stops Boot without binding a listener when Core authority or the Workspace census is untrustworthy',
    async () => {
      const coreRoot = await seedRoot(['Healthy']);
      writeFileSync(join(coreRoot.dataRoot, 'server', 'db', 'core.sqlite'), 'not a database');
      const core = await runUntilBootDecision(coreRoot);
      expect(core.running).toBe(false);
      expect(core.exitCode).not.toBe(0);
      expect(core.output).toContain(
        'NanoCore boot failed during critical phase "data-root-admission": file is not a database'
      );
      expect(core.output).not.toContain('App server is running');
      expect(core.output).not.toContain('NanoHost server is running');

      const censusRoot = await seedRoot(['Healthy']);
      const workspaces = join(censusRoot.dataRoot, 'workspaces');
      chmodSync(workspaces, 0o000);
      try {
        const census = await runUntilBootDecision(censusRoot);
        expect(census.running).toBe(false);
        expect(census.exitCode).not.toBe(0);
        expect(census.output).toMatch(/EACCES/);
        expect(census.output).not.toContain('App server is running');
        expect(census.output).not.toContain('NanoHost server is running');
      } finally {
        chmodSync(workspaces, 0o700);
      }
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { read: 'record', fail: WORKSPACE_RECORD_SQL, within: ['resumeFrozenPendingDelivery'] },
    { read: 'census', fail: PENDING_PAGE_SQL, within: ['resumeFrozenPendingDelivery'] },
    {
      read: 'selector',
      fail: TURN_SELECTOR_SQL,
      within: ['resumeFrozenPendingDelivery', 'deliverWorkerOutcome', 'startTurn'],
      // Only a new Turn's identity check reads every sibling.
      outside: ['createTurnPublication'],
      // The delivery owner's refusal bookkeeping may finish after the listeners bind.
      live: ['deliverWorkerOutcome'],
    },
  ] as const)(
    'hands the healthy frozen Worker outcome to its delivery owner before the listeners bind while a sibling $read read fails',
    async ({ read, ...rest }) => {
      const root = await seedRoot(['Unreadable sibling', 'Healthy frozen']);
      const [unreadable, healthy] = root.workspaceIds as [string, string];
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
        return row.delivery_turn_id as string;
      });
      const fault: BootWalkFault = {
        workspaceId: unreadable,
        ...rest,
        label: `pending-resume-sibling-${read}`,
      };

      const server = await startServer(root, fault);
      expectListening(server);
      if (read !== 'selector') {
        expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
        await expectHeld(server, unreadable, 'check=records; stage=pending-request-recovery');
      }
      await expectNotHeld(server, healthy);
      // The real delivery owner took the healthy outcome and refused it with its own result:
      // Boot's configuration does not declare the agent, so the batch is released and closed out.
      await vi.waitFor(
        () =>
          expect(readPendingRow(root.dataRoot, healthy, seeded[1]!.requestIds[0]!)).toMatchObject({
            delivery: 'closed-out',
          }),
        { timeout: 60_000, interval: 250 }
      );
      await expectServed(server, [healthy], read === 'selector' ? null : unreadable);
      await stopServer(server);
      await withSeedStore(root, (store) => {
        expect(store.getTurn(healthy, seeded[1]!.threadId, frozen[1]!)).toMatchObject({
          status: 'failed',
          error: { code: 'agent_not_found' },
        });
        if (read !== 'selector') {
          // The held sibling keeps its own frozen outcome for the Boot that admits it again.
          expect(
            readPendingRow(root.dataRoot, unreadable, seeded[0]!.requestIds[0]!)
          ).toMatchObject({ delivery: 'frozen', delivery_turn_id: frozen[0] });
          expect(store.getTurn(unreadable, seeded[0]!.threadId, frozen[0]!).status).toBe('pending');
        }
      });
      if (read === 'selector') {
        // After the result: the handoff named its Workspace and Thread and read no sibling.
        expect(server.output()).not.toContain('[boot-walk-fault] hit');
        expect(bootDecisionLines(server)).not.toContain('Boot recovery held Workspace');
      }
    },
    CASE_TIMEOUT_MS
  );

  it.each(PENDING_BOOT_POSTS)(
    'stops Boot without binding a listener when the Workspace writer is busy during the Pending $write',
    async ({ write, seed, writerAfter }) => {
      const root = await seedRoot(['Healthy before', 'Busy writer', 'Healthy after']);
      await seedPendingBootPost(root, seed);
      const fault: BootWalkFault = {
        workspaceId: root.workspaceIds[1]!,
        writer: 'busy',
        writerSql: WRITER_THREAD_SQL,
        writerWithin: 'applyProducts',
        writerAfter,
        label: `pending-writer-busy-${write.replaceAll(' ', '-')}`,
      };
      const outcome = await runUntilBootDecision(root, fault);
      expect(outcome.output).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expect(outcome.running).toBe(false);
      expect(outcome.exitCode).not.toBe(0);
      expect(outcome.output).toContain(
        'NanoCore boot failed during critical phase "scheduler-restart-recovery": Control database writer operation failed.'
      );
      // The shared writer result is not attributed to the Workspace whose post was current.
      expect(outcome.output).not.toContain('Boot recovery held Workspace');
      expect(outcome.output).not.toContain('App server is running');
      expect(outcome.output).not.toContain('NanoHost server is running');
    },
    CASE_TIMEOUT_MS
  );
});
