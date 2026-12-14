import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { recoverPendingRequestsAtBoot } from '../runtime/pending-request-flow.js';
import { pendingRequestItemId } from '../runtime/pending-requests.js';
import * as productTurns from '../runtime/product-turn-start.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp as createSimulatedApp } from '../test-support/app.js';
import type { BootWalkFault } from '../test-support/b5-boot-recovery.js';
import {
  ACTIVE_TURN_SQL,
  bootDecisionLines,
  CASE_TIMEOUT_MS,
  COMPLETED_AT,
  cleanupB5BootRecovery,
  expectEvidenceUnchanged,
  expectHeld,
  expectListening,
  expectNotHeld,
  expectServed,
  runUntilBootDecision,
  seedClaimedPending,
  seedDecidedApprovals,
  seedOrphanAssistantTurn,
  seedPendingBootPost,
  seedRoot,
  startServer,
  stopServer,
  TURN_RECORD_SQL,
  TURN_TIMELINE_SQL,
  trackB5Root,
  WORKER_AGENT_ID,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  hideWorkspaceTurnSelector,
  readPendingRecord,
  readPendingRow,
  removeTrailingPublicationItem,
  touchPendingRow,
  workspaceEvidence,
  writePendingDisposition,
  writePendingPublication,
} from '../test-support/boot-walk-evidence.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it(
    'holds only the Workspace whose Assistant Turn history is unreadable and interrupts its healthy siblings',
    async () => {
      const root = await seedRoot(['Healthy before', 'Unreadable history', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const orphans = await withSeedStore(root, (store) =>
        Promise.all(root.workspaceIds.map((id) => seedOrphanAssistantTurn(store, root, id)))
      );
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: ACTIVE_TURN_SQL,
        label: 'assistant-history',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=assistant-turn-recovery');
      await expectServed(server, [before, after], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        for (const [index, id] of root.workspaceIds.entries()) {
          const turn = store.getTurnById(orphans[index]!.turnId);
          if (id === held) expect(turn.status).toBe('running');
          else
            expect(turn).toMatchObject({
              status: 'interrupted',
              error: { code: 'recovery_required' },
            });
        }
      });

      // Repeat Boot with the fault present: the same owner revalidates and refuses again.
      const repeated = await startServer(root, fault);
      await expectHeld(repeated, held, 'check=records; stage=assistant-turn-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Remove the injected read fault: the next Boot revalidates A and the hold is gone.
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      await withSeedStore(root, (store) => {
        expect(store.getTurnById(orphans[1]!.turnId)).toMatchObject({
          status: 'interrupted',
          error: { code: 'recovery_required' },
        });
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds A before any write when an owner read fails while proving a request usable, instead of skipping that request',
    async () => {
      const root = await seedRoot(['Healthy', 'Usability read fails']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const pending = await withSeedStore(root, async (store) => {
        const seeded: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds)
          for (let index = 0; index < 2; index++)
            seeded.push(await seedClaimedPending(store, root, id));
        return seeded;
      });
      const requests = { [healthy]: pending.slice(0, 2), [held]: pending.slice(2) };
      // A's first usability proof cannot read its Turn timeline; the row itself decodes.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: TURN_TIMELINE_SQL,
        within: 'canonicalRecordIsUsable',
        times: 1,
        label: 'pending-usability-read',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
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
    },
    CASE_TIMEOUT_MS
  );

  it(
    "proves the idle tail's derived invalidation publication before the restart settlement, holds A unchanged until a verified restore while stopped, then recovers it",
    async () => {
      const root = await seedRoot(['Healthy', 'Invalidation conflict']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const claimed = await withSeedStore(root, (store) => seedClaimedPending(store, root, held));
      const [invalidated] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [held], {
          services: 'none',
          requesterKind: 'person',
          decision: 'granted',
          governedIntent: true,
        })
      );
      const requestId = invalidated!.requestIds[0]!;
      expect(
        writePendingDisposition(
          root.dataRoot,
          held,
          requestId,
          'denied-not-executed',
          'membership-revoked'
        )
      ).toBe(1);
      // The operator's verified recovery source: A's stopped bytes at this consistency point.
      const workspaceRoot = join(root.dataRoot, 'workspaces', held);
      const source = mkdtempSync(join(tmpdir(), 'openkit-b5-restore-'));
      trackB5Root(source);
      cpSync(workspaceRoot, join(source, held), { recursive: true });
      const sourceEvidence = workspaceEvidence(root.dataRoot, held);
      // A later retained fact on another Thread holds the tail's derived invalidation Turn ID.
      const derived = deriveEntityId('tu', ['invalidation', requestId]);
      await withSeedStore(root, async (store) => {
        const other = await store.createThread(held, 'Earlier work');
        await store.createTurn(held, other.id, 'Earlier', root.actor, null, { turnId: derived });
        await store.updateTurn(derived, { status: 'completed', completedAt: COMPLETED_AT });
      });
      const original = workspaceEvidence(root.dataRoot, held);
      const claim = readPendingRow(root.dataRoot, held, claimed.requestId);
      expect(claim).toMatchObject({ claim: 'claimed', disposition: null });

      const server = await startServer(root, {
        workspaceId: held,
        writerWatch: true,
        label: 'tail-invalidation',
      });
      await expectHeld(server, held, 'check=records; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // A's own proof of the tail's publication refused it: nothing of A's walk committed, so the
      // unfinished claim and the conflicting Turn keep their stopped bytes.
      expect(bootDecisionLines(server)).toContain(
        'Pending service publication requires its original Core-local Turn.'
      );
      // The intact preflight refuses before A's writer: no write entered A's database.
      expect(server.output()).not.toContain('[boot-walk-fault] writer-entered');
      expect(readPendingRow(root.dataRoot, held, claimed.requestId)).toEqual(claim);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // A restart alone repeats the same hold on the same evidence.
      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=records; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // The exit: restore A from its verified recovery source while stopped, then restart.
      rmSync(workspaceRoot, { recursive: true });
      cpSync(join(source, held), workspaceRoot, { recursive: true });
      expectEvidenceUnchanged(root.dataRoot, held, sourceEvidence);
      const restored = await startServer(root);
      await expectNotHeld(restored, held);
      await expectServed(restored, root.workspaceIds, null);
      await stopServer(restored);
      // Exact revalidation recovered A once: the claim settled and the invalidation published.
      expect(readPendingRow(root.dataRoot, held, claimed.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
      expect(readPendingRow(root.dataRoot, held, requestId)).toMatchObject({
        invalidation_turn_id: derived,
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    // The Worker batch's Turn ended before delivery: the Boot walk posts delivery-unknown.
    { action: 'unknown', requesterKind: 'worker', settled: 'delivery-unknown' },
    // The person batch's close was interrupted: the Boot walk resumes its Core-local publication.
    { action: 'prove', requesterKind: 'person', settled: 'delivered' },
    // The Worker batch's Turn is pending: the startup handoff's refusal releases the batch.
    { action: 'release', requesterKind: 'worker', settled: 'closed-out' },
  ] as const)(
    "proves the delivery $action move on every frozen row before A's first write, and holds A unchanged when a readable row names another Turn's publication",
    async ({ action, requesterKind, settled }) => {
      const root = await seedRoot(['Healthy', 'Contradicting batch row']);
      const [healthy, held] = root.workspaceIds as [string, string];
      // The startup handoff decides after the Boot walk, so only a walk entry carries a claim.
      const walk = action !== 'release';
      const seeded = await withSeedStore(root, async (store) => {
        const claims: (Awaited<ReturnType<typeof seedClaimedPending>> | null)[] = [];
        for (const id of root.workspaceIds)
          claims.push(walk ? await seedClaimedPending(store, root, id) : null);
        // A person batch's close is the write after its freeze: the seeding Core stops before it.
        const close = store.completeWorkspaceTurn.bind(store);
        const stop = vi
          .spyOn(store, 'completeWorkspaceTurn')
          .mockImplementation(async (...args) =>
            args[4]?.pending?.some((command) => command.action === 'delivery-prove')
              ? store.getTurnById(args[2])
              : close(...args)
          );
        const outcomes = await seedDecidedApprovals(store, root, root.workspaceIds, {
          count: 2,
          requesterKind,
          decision: 'denied',
          services: 'frozen',
        });
        stop.mockRestore();
        return root.workspaceIds.map((workspaceId, index) => {
          const { requestIds, threadId, raisingTurnId } = outcomes[index]!;
          const rows = requestIds.map((requestId) =>
            readPendingRow(root.dataRoot, workspaceId, requestId)
          );
          // One batch: both requests are frozen on the same delivery Turn.
          expect(rows[0]).toMatchObject({
            delivery: 'frozen',
            delivery_turn_id: expect.any(String),
          });
          expect(rows[1]!.delivery_turn_id).toBe(rows[0]!.delivery_turn_id);
          return {
            workspaceId,
            requestIds,
            threadId,
            raisingTurnId,
            deliveryTurnId: rows[0]!.delivery_turn_id as string,
            claim: claims[index]!,
          };
        });
      });
      // Stopped retained state: each Worker outcome Turn ended before its delivery was recorded.
      if (action === 'unknown')
        await withSeedStore(root, async (store) => {
          for (const entry of seeded) {
            await store.updateTurn(entry.deliveryTurnId, { status: 'running' });
            await store.updateTurn(entry.deliveryTurnId, {
              status: 'completed',
              completedAt: COMPLETED_AT,
            });
          }
        });
      // Stopped retained-row fault: A's second row names the other real Turn of its own Thread.
      const target = seeded[1]!;
      const contradicted = target.requestIds[1]!;
      const publication = readPendingRow(root.dataRoot, held, contradicted).publication_turn_id as
        | string
        | null;
      const other =
        publication === target.raisingTurnId ? target.deliveryTurnId : target.raisingTurnId;
      await withSeedStore(root, (store) => {
        expect(store.getTurn(held, target.threadId, other).threadId).toBe(target.threadId);
      });
      expect(writePendingPublication(root.dataRoot, held, contradicted, other)).toBe(1);
      const frozen = target.requestIds.map((id) => readPendingRow(root.dataRoot, held, id));
      const claim = target.claim && readPendingRow(root.dataRoot, held, target.claim.requestId);
      if (claim) expect(claim).toMatchObject({ claim: 'claimed', disposition: null });
      const original = workspaceEvidence(root.dataRoot, held);
      // A walk entry's refusal precedes A's first dependent write: nothing enters A's writer.
      const watch: BootWalkFault | undefined = walk
        ? { workspaceId: held, writerWatch: true, label: `delivery-${action}-contradiction` }
        : undefined;
      const healthyServed = async () =>
        vi.waitFor(
          () => {
            for (const requestId of seeded[0]!.requestIds)
              expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({
                delivery: settled,
              });
          },
          { timeout: 60_000, interval: 250 }
        );

      const server = await startServer(root, watch);
      await expectHeld(server, held, 'check=recovery; stage=pending-request-recovery');
      await expectNotHeld(server, healthy);
      await healthyServed();
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expect(server.output()).not.toContain('[boot-walk-fault] writer-entered');
      // A's earlier claim and every frozen row stay byte-identical, with no new file.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      for (const [index, id] of target.requestIds.entries())
        expect(readPendingRow(root.dataRoot, held, id)).toEqual(frozen[index]);
      if (claim)
        expect(readPendingRow(root.dataRoot, held, target.claim!.requestId)).toEqual(claim);
      if (!walk)
        await withSeedStore(root, (store) => {
          // No release, unknown or terminal post reached A's pending outcome Turn.
          expect(store.getTurn(held, target.threadId, target.deliveryTurnId).status).toBe(
            'pending'
          );
        });

      const repeated = await startServer(root, watch);
      await expectHeld(repeated, held, 'check=recovery; stage=pending-request-recovery');
      await stopServer(repeated);
      expect(repeated.output()).not.toContain('[boot-walk-fault] writer-entered');
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Restoring the row's verified original publication while stopped recovers A once.
      expect(writePendingPublication(root.dataRoot, held, contradicted, publication)).toBe(1);
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await vi.waitFor(
        () => {
          for (const requestId of target.requestIds)
            expect(readPendingRow(root.dataRoot, held, requestId)).toMatchObject({
              delivery: settled,
            });
        },
        { timeout: 60_000, interval: 250 }
      );
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      if (claim)
        expect(readPendingRow(root.dataRoot, held, target.claim!.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
        });
    },
    CASE_TIMEOUT_MS
  );

  // V1-P release witness, cold-Boot input 2: a busy Worker Thread's 16 denials resolve without
  // delivery and their requester loses authority before restart. The idle closeout carries a
  // decision and a denied-disposition Item per row plus the completion event, 33 entries past the
  // terminal writer's 32-entry packet; A's one grouped decision carries the earlier entries in
  // bounded groups, so the idle tail closes every denial out on one Core-local Turn and the next
  // Boot finds nothing left to decide.

  it(
    'commits no Pending settlement in a held Workspace when a Turn read after its association check fails',
    async () => {
      const root = await seedRoot(['Valid first', 'Healthy']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const pending = await withSeedStore(root, async (store) => [
        await seedClaimedPending(store, root, held),
        await seedClaimedPending(store, root, healthy),
      ]);
      // Settlement is valid for A; its next own Turn read after the association check fails.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: TURN_RECORD_SQL,
        within: 'recoverPendingRequestsAtBoot',
        // Association and usability checks read the same Turn records before settlement.
        outside: ['assertPendingAssociations', 'canonicalRecordIsUsable'],
        label: 'pending-turn-after-association',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=recovery; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, pending[0]!.requestId)).toMatchObject({
        claim: 'claimed',
        disposition: null,
      });
      expect(readPendingRow(root.dataRoot, healthy, pending[1]!.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    "stops Boot before either listener binds when the startup handoff's first decision fails on a shared owner, with no release, unknown or terminal post",
    async () => {
      const root = await seedRoot(['Shared failure']);
      const [held] = root.workspaceIds as [string];
      const [seeded] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [held], {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const frozen = readPendingRow(root.dataRoot, held, seeded!.requestIds[0]!);
      expect(frozen).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
      // The first decision reads the outcome Turn for its failed-terminal proof. That read fails
      // and every Core read after it fails too, so the common owners cannot exclude a shared cause.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: TURN_RECORD_SQL,
        within: 'proveWorkspaceTurnCompletion',
        shared: true,
        label: 'startup-decision-shared',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const decision = await runUntilBootDecision(root, fault);
      expect(decision.running, decision.output).toBe(false);
      expect(decision.exitCode).not.toBe(0);
      expect(decision.output).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expect(decision.output).toContain('[boot-walk-fault] core-refused');
      expect(decision.output).not.toMatch(/(App|NanoHost) server is running on http:\/\//);
      // No release, unknown or terminal post reached the outcome Turn or its frozen batch.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded!.requestIds[0]!)).toEqual(frozen);
    },
    CASE_TIMEOUT_MS
  );

  it(
    'admits the configured Worker outcome through its real App owner and keeps the lifecycle observer in that Workspace while a sibling cannot answer a Turn selector',
    async () => {
      const root = await seedRoot(['Unreadable sibling', 'Configured Worker']);
      const [sibling, healthy] = root.workspaceIds as [string, string];
      const [seeded] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [healthy], {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const requestId = seeded!.requestIds[0]!;
      const frozen = readPendingRow(root.dataRoot, healthy, requestId);
      expect(frozen).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
      const turnId = frozen.delivery_turn_id as string;
      let restore = () => {};
      const original = productTurns.startProductTurn;
      const admission = vi.spyOn(productTurns, 'startProductTurn').mockImplementation((input) =>
        original({
          ...input,
          onTurnCreated: async (...args) => {
            restore();
            await input.onTurnCreated?.(...args);
          },
        })
      );
      const failures = vi.spyOn(console, 'error');
      // The packaged self-check executor records the simulated Worker run through its Native owner.
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      try {
        const manifest = createTestAgentSetup({ agentId: WORKER_AGENT_ID }).manifest;
        await recordTestNativeRuntimeTarget(coreDb);
        const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifest);
        // The sibling cannot answer any Turn selector until B's original admission ACK.
        restore = hideWorkspaceTurnSelector(root.dataRoot, sibling);
        // App's startup resume hands the frozen outcome to the declared Worker's real admission.
        createSimulatedApp({
          coreDb,
          store,
          dataRoot: root.dataRoot,
          nanoHostStorage,
          agentManifests: [manifest],
        });
        await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1), {
          timeout: 30_000,
          interval: 100,
        });
        // The lifecycle result: the original completion resolves with the terminal Worker Turn.
        await expect(admission.mock.results[0]!.value).resolves.toMatchObject({
          turn: { id: turnId, status: 'completed' },
        });
        expect(store.getTurn(healthy, seeded!.threadId, turnId).status).toBe('completed');
        // The original ACK: the frozen batch was delivered to this admitted Turn.
        expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({
          delivery: 'delivered',
          delivery_turn_id: turnId,
        });
        expect(failures).not.toHaveBeenCalledWith(
          `Pending outcome Worker ${turnId} failed.`,
          expect.anything()
        );
        // No owner read the sibling, so nothing held it.
        expect(isScopeAdmitted(root.dataRoot, 'workspace', sibling)).toBe(true);
      } finally {
        restore();
        admission.mockRestore();
        failures.mockRestore();
        vi.unstubAllEnvs();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { read: 'Workspace', method: 'getWorkspace', within: 'startProductTurn' },
    { read: 'Thread', method: 'readThreadNavigationFacts', within: 'requireAvailableThread' },
    { read: 'final recheck', method: 'getWorkspace', within: 'admitCoreScheduler' },
  ] as const)(
    "holds only the Workspace whose configured Worker outcome fails its owner's $read read before the Core post at startup, with no submission",
    async ({ method, within }) => {
      const root = await seedRoot(['Pre-post read fails', 'Configured Worker']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, root.workspaceIds, {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const frozen = root.workspaceIds.map((id, index) =>
        readPendingRow(root.dataRoot, id, seeded[index]!.requestIds[0]!)
      );
      for (const row of frozen)
        expect(row).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
      const [heldTurn, healthyTurn] = frozen.map((row) => row.delivery_turn_id as string) as [
        string,
        string,
      ];
      await withSeedStore(root, (seed) => {
        expect(seed.getTurn(held, seeded[0]!.threadId, heldTurn).status).toBe('pending');
      });
      const original = workspaceEvidence(root.dataRoot, held);
      const admission = vi.spyOn(productTurns, 'startProductTurn');
      const warnings = vi.spyOn(console, 'warn');
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      // After the scan and App's prepareTurn, A's own scoped read fails once; the post is later.
      let hits = 0;
      const read = store[method].bind(store) as (...args: unknown[]) => unknown;
      vi.spyOn(store, method).mockImplementation(((...args: unknown[]) => {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 50;
        const stack = String(new Error().stack);
        Error.stackTraceLimit = limit;
        if (
          args[0] === held &&
          hits === 0 &&
          stack.includes(within) &&
          (within === 'admitCoreScheduler' || !stack.includes('admitCoreScheduler'))
        ) {
          hits++;
          throw Object.assign(new Error('database disk image is malformed'), {
            code: 'SQLITE_CORRUPT',
          });
        }
        return read(...args);
      }) as never);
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
        await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(2), {
          timeout: 30_000,
          interval: 100,
        });
        await vi.waitFor(
          () => expect(isScopeAdmitted(root.dataRoot, 'workspace', held)).toBe(false),
          { timeout: 30_000, interval: 100 }
        );
        expect(hits).toBe(1);
        expect(warnings).toHaveBeenCalledWith(
          `Boot recovery held Workspace ${held} during pending-request-recovery.`,
          'database disk image is malformed'
        );
        // The sibling progresses through its own original admission, delivery and terminal.
        const sibling = admission.mock.calls.findIndex(
          ([input]) => input.reservedTurnId === healthyTurn
        );
        await expect(admission.mock.results[sibling]!.value).resolves.toMatchObject({
          turn: { id: healthyTurn, status: 'completed' },
        });
        expect(readPendingRow(root.dataRoot, healthy, seeded[1]!.requestIds[0]!)).toMatchObject({
          delivery: 'delivered',
          delivery_turn_id: healthyTurn,
        });
        expect(isScopeAdmitted(root.dataRoot, 'workspace', healthy)).toBe(true);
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
      // No release, unknown or terminal post reached A: every table still holds its seeded bytes,
      // so its frozen batch and pending Turn remain for the Boot that admits A again.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded[0]!.requestIds[0]!)).toEqual(frozen[0]);
    },
    CASE_TIMEOUT_MS
  );

  // Each interpolated value stays under vitest's 40-character display limit, so titles are whole.

  it.each([
    // Each interpolated value stays within vitest's 40-character title limit.
    { dependency: 'changed', outcome: 'holds A with no prefix when one changed' },
    { dependency: 'unchanged', outcome: 'posts each proof once when none changed' },
  ] as const)(
    "rechecks A's proved Pending dependencies at its writer before the first write and $outcome",
    async ({ dependency }) => {
      const root = await seedRoot(['Changed dependency']);
      const [workspaceId] = root.workspaceIds as [string];
      const claim = await withSeedStore(root, (store) =>
        seedClaimedPending(store, root, workspaceId)
      );
      // A waiting Worker approval whose agent Boot no longer declares: the idle tail closes it out.
      const [waiting] = await seedPendingBootPost(root, 'agent-removed');
      const waitingId = waiting!.requestIds[0]!;
      const claimRow = readPendingRow(root.dataRoot, workspaceId, claim.requestId);
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      const pending = {
        coreDb,
        agentAuthority: () => false,
        openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
      };
      const prove = store.provePendingRequestServiceTurn.bind(store);
      const proved: string[] = [];
      let touched = 0;
      vi.spyOn(store, 'provePendingRequestServiceTurn').mockImplementation(async (...args) => {
        const terminal = await prove(...args);
        proved.push(args[2].turnId);
        // After the walk's first proof, the waiting row changes while the walk still plans.
        if (dependency === 'changed' && touched === 0) {
          touched++;
          expect(
            touchPendingRow(root.dataRoot, workspaceId, waitingId, new Date().toISOString())
          ).toBe(1);
        }
        return terminal;
      });
      const plans = vi.spyOn(store, 'publishPendingPlan');
      const warnings = vi.spyOn(console, 'warn');
      try {
        await recoverPendingRequestsAtBoot(store, pending);
        if (dependency === 'changed') {
          expect(touched).toBe(1);
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(false);
          // The one plan reached A's writer, which refused it on its own input recheck.
          expect(plans).toHaveBeenCalledTimes(1);
          expect(warnings).toHaveBeenCalledWith(
            `Boot recovery held Workspace ${workspaceId} during pending-request-recovery.`,
            'The Workspace writer refused Boot recovery.'
          );
          // The zero prefix below: neither the settlement nor the closeout committed.
        } else {
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
          expect(warnings).not.toHaveBeenCalledWith(
            `Boot recovery held Workspace ${workspaceId} during pending-request-recovery.`,
            expect.anything()
          );
          // One grouped decision carries every publication the walk proved, each once, and
          // nothing unproved.
          expect(plans).toHaveBeenCalledTimes(1);
          const published = plans.mock.calls[0]![2].flatMap((group) =>
            group.kind === 'terminal'
              ? [String(group.input.turn.record.id)]
              : group.kind === 'pending' && group.input.terminal
                ? [String(group.input.terminal.turn.record.id)]
                : []
          );
          expect(published.length).toBeGreaterThan(0);
          expect(new Set(published).size).toBe(published.length);
          expect(new Set(published)).toEqual(new Set(proved));
        }
      } finally {
        vi.restoreAllMocks();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
      if (dependency === 'changed') {
        // Zero prefix: the earlier claim keeps its bytes, and no file was added.
        expect(readPendingRow(root.dataRoot, workspaceId, claim.requestId)).toEqual(claimRow);
        expect(workspaceEvidence(root.dataRoot, workspaceId).files).toEqual(original.files);
      } else {
        // The same walk settles the claim and closes the waiting approval out once.
        expect(readPendingRow(root.dataRoot, workspaceId, claim.requestId)).not.toEqual(claimRow);
        expect(readPendingRow(root.dataRoot, workspaceId, waitingId)).toMatchObject({
          delivery: 'closed-out',
        });
      }
    },
    CASE_TIMEOUT_MS
  );

  // A8 FIX 3 item 1: a Worker denial decided while its Thread was busy is ready on restart with its
  // authority unchanged. When Boot's wall clock reads just before that decision, the Worker outcome
  // Turn the walk would create starts before it, and the freeze writer refuses that delivery. The
  // writer decides that freeze inside A's one grouped decision, so A is held with the earlier
  // claim unsettled; on the unshifted clock the same walk admits the same batch.

  it(
    'restores the missing Pending disposition Item on its original Worker Turn once across Boot replay',
    async () => {
      const root = await seedRoot(['Worker publication']);
      const [workspaceId] = root.workspaceIds as [string];
      const [seeded] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [workspaceId], {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const requestId = seeded!.requestIds[0]!;
      const itemId = pendingRequestItemId(requestId, 'disposition-status');
      const frozen = readPendingRecord(root.dataRoot, workspaceId, requestId)!;
      expect(frozen).toMatchObject({ delivery: 'frozen', publicationTurnId: expect.any(String) });
      const original = await withSeedStore(root, (store) =>
        store.getThreadItem(workspaceId, seeded!.threadId, itemId)
      );
      expect(original).toMatchObject({
        type: 'status',
        turnId: frozen.publicationTurnId,
      });
      // Retain the earlier decision Item and simulate a publication missing its trailing role.
      expect(
        removeTrailingPublicationItem(root.dataRoot, workspaceId, frozen.publicationTurnId!, itemId)
      ).toBe(1);

      const recover = () =>
        withSeedStore(root, async (store, coreDb) => {
          const pending = {
            coreDb,
            agentAuthority: () => true,
            openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
          };
          store.startPendingRequestDelivery(pending);
          await recoverPendingRequestsAtBoot(store, pending);
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
          const restored = store.getThreadItem(workspaceId, seeded!.threadId, itemId);
          expect(restored).toEqual({
            ...original,
            createdAt: expect.any(String),
            completedAt: expect.any(String),
          });
          expect(
            store.listWorkspaceItemRevisions(workspaceId).filter(({ id }) => id === itemId)
          ).toHaveLength(1);
          expect(readPendingRecord(root.dataRoot, workspaceId, requestId)).toEqual(frozen);
        });

      await recover();
      const recovered = workspaceEvidence(root.dataRoot, workspaceId);
      await recover();
      expectEvidenceUnchanged(root.dataRoot, workspaceId, recovered);
    },
    CASE_TIMEOUT_MS
  );
});
