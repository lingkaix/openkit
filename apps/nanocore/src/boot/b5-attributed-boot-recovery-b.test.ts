import { chmodSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deriveEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { recoverPendingRequestsAtBoot } from '../runtime/pending-request-flow.js';
import { validateCanonicalLoad } from '../runtime/pending-requests.js';
import * as productTurns from '../runtime/product-turn-start.js';
import { listSchedulerAdmissionEntriesForWorkspace } from '../scheduler-records.js';
import { closeWorkspaceProductReadHandles } from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { plannedRetainedProductJson } from '../storage/immutable-content.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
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
  expectNotHeld,
  expectServed,
  HISTORY_SOURCES,
  LARGE_ANSWER_BYTES,
  runUntilBootDecision,
  seedClaimedPending,
  seedDecidedApprovals,
  seedMcpCalls,
  seedRoot,
  startServer,
  stopServer,
  WORKER_AGENT_ID,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  capabilityCallCount,
  copyRetainedPendingHistory,
  readPendingRecords,
  readPendingRow,
  workspaceEvidence,
  writePendingDisposition,
} from '../test-support/boot-walk-evidence.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { closeTestCoreDb, createTestCoreDb, createTestStore } from '../test-support/store.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it.each(['original publication', 'derived invalidation'] as const)(
    'refuses a substituted Boot %s and recovers the original once',
    async (kind) => {
      const root = await seedRoot(['Original Pending publication']);
      const [workspaceId] = root.workspaceIds as [string];
      const [seeded] = await withSeedStore(root, async (store) => {
        const close = store.completeWorkspaceTurn.bind(store);
        const pause =
          kind === 'original publication'
            ? vi
                .spyOn(store, 'completeWorkspaceTurn')
                .mockImplementation(async (...args) =>
                  args[4]?.pending?.some((input) => input.action === 'delivery-prove')
                    ? store.getTurnById(args[2])
                    : close(...args)
                )
            : undefined;
        try {
          return await seedDecidedApprovals(store, root, [workspaceId], {
            requesterKind: 'person',
            decision: kind === 'original publication' ? 'denied' : 'granted',
            governedIntent: kind === 'derived invalidation',
            services: 'frozen',
          });
        } finally {
          pause?.mockRestore();
        }
      });
      const requestId = seeded!.requestIds[0]!;
      if (kind === 'derived invalidation')
        expect(
          writePendingDisposition(
            root.dataRoot,
            workspaceId,
            requestId,
            'denied-not-executed',
            'membership-revoked'
          )
        ).toBe(1);
      const row = readPendingRow(root.dataRoot, workspaceId, requestId)!;
      expect(row).toMatchObject({
        delivery: kind === 'original publication' ? 'frozen' : 'delivered',
        publication_turn_id: expect.any(String),
      });
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      const pending = {
        coreDb,
        agentAuthority: () => true,
        openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
      };
      let changes = 0;
      if (kind === 'derived invalidation') {
        const build = store.pendingServiceTurnGroups.bind(store);
        vi.spyOn(store, 'pendingServiceTurnGroups').mockImplementation(
          async (id, threadId, input, ownBody) => {
            const [command] = input.pending;
            if (command?.action !== 'associate-invalidation')
              return build(id, threadId, input, ownBody);
            changes++;
            const turnId = deriveEntityId('tu', ['unrelated invalidation', requestId]);
            return build(
              id,
              threadId,
              {
                ...input,
                turnId,
                pending: [{ ...command, turnId }],
                items: input.items.map((item) => ({ ...item, turnId })),
              },
              ownBody
            );
          }
        );
      }
      const publish = store.publishPendingPlan.bind(store);
      let refusal: unknown;
      vi.spyOn(store, 'publishPendingPlan').mockImplementationOnce(
        async (id, header, groups, turns) => {
          if (kind === 'original publication') {
            const group = groups.find(
              (value) => value.kind === 'pending' && value.input.input.action === 'delivery-prove'
            );
            if (group?.kind !== 'pending' || !group.input.terminal)
              throw new Error('Missing original local publication.');
            const terminal = group.input.terminal;
            const event = terminal.entries[0]!;
            const reference = event.content.reference;
            if (!('representation' in reference))
              throw new Error('Expected inline original completion.');
            const envelope = JSON.parse(reference.body);
            const triggerSource = {
              ...envelope.data.turn.triggerSource,
              summary: 'Unrelated summary',
            };
            terminal.turn.record.triggerSource = triggerSource;
            envelope.data.turn.triggerSource = triggerSource;
            const scope = nativeProductScope(root.dataRoot, { kind: 'workspace', workspaceId });
            terminal.entries[0] = {
              ...event,
              ...plannedRetainedProductJson(scope.contentMount, scope.owner, envelope),
            };
            changes++;
          }
          try {
            return await publish(id, header, groups, turns);
          } catch (error) {
            refusal = error;
            throw error;
          }
        }
      );
      try {
        store.startPendingRequestDelivery(pending);
        await recoverPendingRequestsAtBoot(store, pending);
        expect(changes).toBe(1);
        expect(refusal).toMatchObject({ code: 'precondition', commit: 'not-committed' });
      } finally {
        vi.restoreAllMocks();
        closeTestCoreDb(coreDb);
        closeWorkspaceProductReadHandles(root.dataRoot);
        await shutdownControlStoreWorkerClient();
      }
      expectEvidenceUnchanged(root.dataRoot, workspaceId, original);
      const server = await startServer(root);
      await expectNotHeld(server, workspaceId);
      await stopServer(server);
      expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
        delivery: 'delivered',
        publication_turn_id: row.publication_turn_id,
        ...(kind === 'derived invalidation'
          ? { invalidation_turn_id: deriveEntityId('tu', ['invalidation', requestId]) }
          : {}),
      });
    },
    CASE_TIMEOUT_MS
  );

  // V1-P vehicle gate, decide-then-link: A's person outcome close publishes a user-input answer
  // over the inline bound, so A's one grouped decision carries a new body. Its last group is
  // refused at the writer: A keeps every row, file and linked digest, and no private body stays.
  // The next Boot's committed decision links its new bodies, the answer's among them.

  it(
    'releases a file-backed Boot answer when its paired completion cannot be staged before posting',
    async () => {
      const root = await seedRoot(['Answer staging']);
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
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      const pending = {
        coreDb,
        agentAuthority: () => true,
        openWorkspace: (id: string) => openAdmittedWorkspaceReadDb(root.dataRoot, id),
      };
      const backend = join(root.dataRoot, 'workspaces', workspaceId, 'evidence', 'backend');
      const close = store.planTurnCompletion.bind(store);
      let refusal: unknown;
      const completion = vi
        .spyOn(store, 'planTurnCompletion')
        .mockImplementationOnce(async (...args) => {
          expect(readdirSync(backend).some((name) => name.endsWith('.tmp'))).toBe(true);
          chmodSync(backend, 0o500);
          try {
            return await close(...args);
          } catch (error) {
            refusal = error;
            throw error;
          } finally {
            chmodSync(backend, 0o700);
          }
        });
      const posts = vi.spyOn(store, 'publishPendingPlan');
      try {
        store.startPendingRequestDelivery(pending);
        await recoverPendingRequestsAtBoot(store, pending);
        expect(completion).toHaveBeenCalledTimes(1);
        expect(refusal).toMatchObject({ code: 'EACCES' });
        expect(posts).not.toHaveBeenCalled();
        expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(false);
      } finally {
        vi.restoreAllMocks();
        closeTestCoreDb(coreDb);
        closeWorkspaceProductReadHandles(root.dataRoot);
        await shutdownControlStoreWorkerClient();
      }
      expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
        delivery: 'undelivered',
      });
      expectEvidenceUnchanged(root.dataRoot, workspaceId, original);
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds the Workspace with a contradictory MCP Item before any write and fills each healthy missing Item once across two cold Boots',
    async () => {
      const root = await seedRoot(['Healthy before', 'Contradictory MCP', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const out = [];
        for (const id of root.workspaceIds)
          out.push(
            await seedMcpCalls(
              store,
              root,
              id,
              id === held
                ? [{ existing: false }, { existing: true, createdAt: '1999-01-01T00:00:00.000Z' }]
                : [{ existing: false }]
            )
          );
        return out;
      });
      const heldPublishable = seeded[1]!.calls[0]!;
      const heldConflict = seeded[1]!.calls[1]!;
      const callCounts = root.workspaceIds.map((id) => capabilityCallCount(root.dataRoot, id));
      const original = workspaceEvidence(root.dataRoot, held);

      const first = await startServer(root);
      await expectHeld(first, held, 'check=records; stage=mcp-item-backfill');
      await expectServed(first, [before, after], held);
      await stopServer(first);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      const filled = await withSeedStore(root, (store) =>
        [0, 2].map((index) => {
          const id = root.workspaceIds[index]!;
          const call = seeded[index]!.calls[0]!;
          const item = store.getThreadItem(id, seeded[index]!.threadId, call.itemId);
          expect(item).toMatchObject({
            id: call.itemId,
            causationId: call.callId,
            parentItemId: seeded[index]!.parentItemId,
            turnId: seeded[index]!.turnId,
            type: 'tool-call',
            status: 'completed',
            createdAt: COMPLETED_AT,
          });
          expect(
            store.listWorkspaceItemRevisions(id).filter((revision) => revision.id === call.itemId)
          ).toHaveLength(1);
          return item;
        })
      );
      await withSeedStore(root, (store) => {
        // No partial publication into A: the publishable row before the conflict stayed unwritten.
        expect(store.getItemLineage(held, heldPublishable.itemId)).toBeUndefined();
      });

      // A second cold Boot on the same root changes neither bytes nor revision count.
      const second = await startServer(root);
      await expectHeld(second, held, 'check=records; stage=mcp-item-backfill');
      await stopServer(second);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        for (const [position, index] of [0, 2].entries()) {
          const id = root.workspaceIds[index]!;
          const call = seeded[index]!.calls[0]!;
          expect(store.getThreadItem(id, seeded[index]!.threadId, call.itemId)).toEqual(
            filled[position]
          );
          expect(
            store.listWorkspaceItemRevisions(id).filter((revision) => revision.id === call.itemId)
          ).toHaveLength(1);
        }
        expect(store.getThreadItem(held, seeded[1]!.threadId, heldConflict.itemId)).toMatchObject({
          createdAt: '1999-01-01T00:00:00.000Z',
        });
      });
      // Zero upstream calls: the ledgers hold exactly the seeded calls.
      expect(root.workspaceIds.map((id) => capabilityCallCount(root.dataRoot, id))).toEqual(
        callCounts
      );
    },
    CASE_TIMEOUT_MS
  );

  it(
    'stops Boot without binding a listener when the Boot walk census cannot list the Workspaces',
    async () => {
      const root = await seedRoot(['Healthy before', 'Healthy after']);
      const fault: BootWalkFault = { census: 'walk', label: 'walk-census' };
      const outcome = await runUntilBootDecision(root, fault);
      expect(outcome.output).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expect(outcome.running).toBe(false);
      expect(outcome.exitCode).not.toBe(0);
      expect(outcome.output).toContain(
        'NanoCore boot failed during critical phase "scheduler-restart-recovery": EIO: i/o error, scandir'
      );
      expect(outcome.output).not.toContain('Boot recovery held Workspace');
      expect(outcome.output).not.toContain('App server is running');
      expect(outcome.output).not.toContain('NanoHost server is running');
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { decision: 'shared writer failure' },
    { decision: 'local pre-post refusal' },
    { decision: 'ACK with parked completion' },
    { decision: 'lost post ACK' },
  ] as const)(
    "keeps the listeners' startup join pending inside the first Core admission's native open, then settles it on its $decision",
    async ({ decision }) => {
      const root = await seedRoot(['Configured Worker']);
      const [workspaceId] = root.workspaceIds as [string];
      const [seeded] = await withSeedStore(root, (store) =>
        seedDecidedApprovals(store, root, [workspaceId], {
          requesterKind: 'worker',
          decision: 'denied',
          services: 'frozen',
        })
      );
      const requestId = seeded!.requestIds[0]!;
      const frozen = readPendingRow(root.dataRoot, workspaceId, requestId);
      expect(frozen).toMatchObject({ delivery: 'frozen', delivery_turn_id: expect.any(String) });
      const turnId = frozen.delivery_turn_id as string;
      const original = workspaceEvidence(root.dataRoot, workspaceId);
      const stack = () => {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 50;
        try {
          return String(new Error().stack);
        } finally {
          Error.stackTraceLimit = limit;
        }
      };
      vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
      const store = createTestStore({ dataRoot: root.dataRoot });
      const coreDb = createTestCoreDb(root.dataRoot);
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const parked = Promise.withResolvers<void>();
      // The original admission owner, captured before the spy replaces the export.
      const start = productTurns.startProductTurn;
      const admission = vi.spyOn(productTurns, 'startProductTurn');
      try {
        const manifest = createTestAgentSetup({ agentId: WORKER_AGENT_ID }).manifest;
        await recordTestNativeRuntimeTarget(coreDb);
        const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, manifest);
        const client = getControlStoreWorkerClient();
        const open = client.open.bind(client);
        let opened = 0;
        vi.spyOn(client, 'open').mockImplementation(async (...args) => {
          if (
            args[0].database.startsWith('core:') &&
            stack().includes('admitCoreScheduler') &&
            opened++ === 0
          ) {
            paused.resolve();
            await resume.promise;
            if (decision === 'shared writer failure')
              throw new ControlStoreWorkerError('unavailable', 'not-committed');
          }
          return open(...args);
        });
        if (decision === 'local pre-post refusal') {
          // After the open, the scheduler's final recheck reads the Workspace, and that read fails.
          const read = store.getWorkspace.bind(store);
          let failed = 0;
          vi.spyOn(store, 'getWorkspace').mockImplementation((...args) => {
            if (opened > 0 && stack().includes('admitCoreScheduler') && failed++ === 0)
              throw Object.assign(new Error('database disk image is malformed'), {
                code: 'SQLITE_CORRUPT',
              });
            return read(...args);
          });
        }
        if (decision === 'lost post ACK') {
          // The Core post commits and its acknowledgement is lost.
          const transition = client.transition.bind(client) as (...args: unknown[]) => unknown;
          let lost = 0;
          vi.spyOn(client, 'transition').mockImplementation((async (...args: unknown[]) => {
            const result = await transition(...args);
            if ((args[1] as { kind: string }).kind === 'scheduler-work' && lost++ === 0)
              throw new ControlStoreWorkerError('unavailable', 'unknown');
            return result;
          }) as never);
        }
        if (decision === 'ACK with parked completion') {
          // The Worker's completion is observed only after the decision settles.
          admission.mockImplementation((input) => {
            const run = start(input);
            return parked.promise.then(() => run);
          });
        }
        createSimulatedApp({
          coreDb,
          store,
          dataRoot: root.dataRoot,
          nanoHostStorage,
          agentManifests: [manifest],
        });
        const join = store.startupPendingDeliveryDecisions().then(
          () => 'settled',
          (error: unknown) => error
        );
        await paused.promise;
        // Paused inside the first Core admission's own open: the join Boot awaits is pending.
        // One bounded event-loop turn observes that state without a wall-clock wait.
        await new Promise((resolve) => setImmediate(resolve));
        expect(await Promise.race([join, Promise.resolve('pending')])).toBe('pending');
        resume.resolve();
        const settled = await join;
        const entries = () =>
          listSchedulerAdmissionEntriesForWorkspace(coreDb, {
            workspaceId,
            statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
          }).filter((entry) => entry.turnId === turnId);
        if (decision === 'shared writer failure') {
          // The original shared failure reaches Boot, which stops before either bind.
          expect(settled).toBeInstanceOf(ControlStoreWorkerError);
          expect(settled).toMatchObject({ code: 'unavailable', commit: 'not-committed' });
          expect(entries()).toEqual([]);
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(true);
        } else if (decision === 'local pre-post refusal') {
          // A Workspace-owned failure holds the Workspace and lets Boot bind.
          expect(settled).toBe('settled');
          expect(entries()).toEqual([]);
          expect(isScopeAdmitted(root.dataRoot, 'workspace', workspaceId)).toBe(false);
        } else if (decision === 'ACK with parked completion') {
          // The original admission ACK settles the decision while the completion is parked: no
          // release or unknown moved the batch, which stays frozen on the admitted Turn.
          expect(settled).toBe('settled');
          expect(entries()).toHaveLength(1);
          expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toEqual(frozen);
          parked.resolve();
          await expect(admission.mock.results[0]!.value).resolves.toMatchObject({
            turn: { id: turnId, status: 'completed' },
          });
          // The Worker's terminal then proves the batch delivered to that Turn.
          expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
            delivery: 'delivered',
            delivery_turn_id: turnId,
          });
        } else {
          // A possibly committed post never resends: the batch is unknown and the Turn failed.
          expect(settled).toBe('settled');
          expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toMatchObject({
            delivery: 'delivery-unknown',
            delivery_turn_id: turnId,
          });
          expect(store.getTurn(workspaceId, seeded!.threadId, turnId)).toMatchObject({
            status: 'failed',
            error: { code: 'delivery_unknown' },
          });
        }
        expect(admission).toHaveBeenCalledTimes(1);
      } finally {
        resume.resolve();
        parked.resolve();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        closeTestCoreDb(coreDb);
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(root.dataRoot);
      }
      if (decision === 'shared writer failure' || decision === 'local pre-post refusal') {
        // No release, unknown or terminal post reached the outcome Turn or its frozen batch.
        expectEvidenceUnchanged(root.dataRoot, workspaceId, original);
        expect(readPendingRow(root.dataRoot, workspaceId, requestId)).toEqual(frozen);
      }
    },
    CASE_TIMEOUT_MS
  );

  // V1-P: a clean preflight buys no authority over a changed dependency. A dependency the walk
  // proved changes after its proof and before A's first write; A's writer rechecks the plan's
  // inputs before it decides and refuses the whole grouped decision, so A is held with no prefix
  // and no file added. The unchanged control posts each publication it proved once.

  it(
    'settles one unfinished claim once beside 12,000 valid historical Pending sources and binds every Workspace',
    async () => {
      const root = await seedRoot(['Long history', 'Healthy']);
      const [long] = root.workspaceIds as [string, string];
      const { template, claims } = await withSeedStore(root, async (store) => {
        // A waiting request its completed Turn raised: the shape of every retained history row.
        const [template] = await seedDecidedApprovals(store, root, [long], {
          requesterKind: 'person',
          decision: null,
          services: 'none',
        });
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        return { template: template!, claims };
      });
      const history = [
        template.requestIds[0]!,
        ...copyRetainedPendingHistory(
          root.dataRoot,
          long,
          template.requestIds[0]!,
          HISTORY_SOURCES - 1
        ),
      ];
      // Every history row loads canonically, so each is a source of A's settlement census.
      await withSeedStore(root, (store) => {
        const turns = store
          .listThreads(long)
          .flatMap((thread) => store.listThreadTurns(long, thread.id));
        const records = readPendingRecords(root.dataRoot, long);
        expect(records).toHaveLength(HISTORY_SOURCES + 1);
        expect(records.filter((record) => validateCanonicalLoad(record, turns) !== null)).toEqual(
          []
        );
      });
      const sample = [history[0]!, history[HISTORY_SOURCES / 2]!, history.at(-1)!];
      const sampled = sample.map((requestId) => readPendingRow(root.dataRoot, long, requestId));

      const server = await startServer(root);
      await expectNotHeld(server, long);
      await expectServed(server, root.workspaceIds, null);
      await stopServer(server);
      expect(bootDecisionLines(server)).not.toContain('Boot recovery held Workspace');
      for (const [index, id] of root.workspaceIds.entries())
        expect(readPendingRow(root.dataRoot, id, claims[index]!.requestId)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
        });
      // The settlement moved only the claim: the history keeps its bytes.
      expect(sample.map((requestId) => readPendingRow(root.dataRoot, long, requestId))).toEqual(
        sampled
      );
      const settled = workspaceEvidence(root.dataRoot, long);

      // Once: the next Boot carries the same census and settles nothing more.
      const repeated = await startServer(root);
      await expectNotHeld(repeated, long);
      await stopServer(repeated);
      expect(bootDecisionLines(repeated)).not.toContain('Boot recovery held Workspace');
      expectEvidenceUnchanged(root.dataRoot, long, settled);
    },
    CASE_TIMEOUT_MS
  );
});
