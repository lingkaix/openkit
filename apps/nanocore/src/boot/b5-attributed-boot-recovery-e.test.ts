import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FsStore } from '../lib/store.js';
import { pendingRequestItemId } from '../runtime/pending-requests.js';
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
  ITEM_SELECTOR_SQL,
  nanoHostPost,
  seedClaimedPending,
  seedDecidedApprovals,
  seedMcpCalls,
  seedMcpCallsAcrossTurns,
  seedOrphanAssistantTurn,
  seedPendingBootPost,
  seedRoot,
  startServer,
  stopServer,
  TURN_SELECTOR_SQL,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  capabilityCallCount,
  readPendingRow,
  workspaceEvidence,
  writeCapabilityCallColumn,
  writePendingHeldResult,
} from '../test-support/boot-walk-evidence.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it(
    'holds A at its first write when a retained Pending outcome Item contradicts its record and keeps the healthy exact Item as published',
    async () => {
      const root = await seedRoot(['Healthy', 'Contradictory outcome Item']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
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
            itemId: pendingRequestItemId(requestId, 'disposition-status'),
          };
        });
      });
      // The freeze published each denial's disposition Item with its outcome Turn. A's Item gets a
      // later revision whose level its record does not render. The usability check skips that
      // field; the settlement's own decided-tuple check refuses it at the walk's first write.
      const healthyItem = await withSeedStore(root, async (store) => {
        await store.publishSettledTurnItem(seeded[1]!.itemId, { level: 'info' });
        const items = store
          .getTurn(healthy, seeded[0]!.threadId, seeded[0]!.deliveryTurnId)
          .items.filter((item) => item.id === seeded[0]!.itemId);
        expect(items).toEqual([expect.objectContaining({ type: 'status', level: 'warning' })]);
        return items[0];
      });
      const original = workspaceEvidence(root.dataRoot, held);
      const heldOutcome = readPendingRow(root.dataRoot, held, seeded[1]!.requestId);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=recovery; stage=pending-request-recovery');
      await expectNotHeld(server, healthy);
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.requestId)).toEqual(heldOutcome);
      expect(bootDecisionLines(server)).toContain(
        'The decided Pending tuple does not match its exact projected Item.'
      );

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=recovery; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      // The healthy exact Item stays the published one: no second append, no rewrite.
      await withSeedStore(root, (store) => {
        expect(
          store
            .getTurn(healthy, seeded[0]!.threadId, seeded[0]!.deliveryTurnId)
            .items.filter((item) => item.id === seeded[0]!.itemId)
        ).toEqual([healthyItem]);
        // Repair A's Item through its own revision writer while stopped.
        return store.publishSettledTurnItem(seeded[1]!.itemId, { level: 'warning' });
      });
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds both missing MCP Items when two Turns claim the same Item and fills each once after repair',
    async () => {
      const root = await seedRoot(['Healthy', 'Conflicting MCP Items']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const result: Awaited<ReturnType<typeof seedMcpCallsAcrossTurns>>[] = [];
        for (const id of root.workspaceIds)
          result.push(await seedMcpCallsAcrossTurns(store, root, id));
        return result;
      });
      // Fault after settlement. The second ledger row claims the first Turn's still missing Item.
      const [first, second] = seeded[1]!.calls;
      const setItem = (itemId: string) =>
        expect(
          writeCapabilityCallColumn(root.dataRoot, held, second!.callId, 'item_id', itemId)
        ).toBe(1);
      setItem(first!.itemId);
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root);
      await expectHeld(server, held, 'check=records; stage=mcp-item-backfill');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // Neither Item reached A: its first Item is not committed ahead of the refused second one.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(bootDecisionLines(server)).toContain(
        `MCP boot backfill conflicts with already-decided Item: ${first!.itemId}`
      );

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=records; stage=mcp-item-backfill');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      // The same walk fills both missing Items in the healthy sibling.
      const published = (store: FsStore, workspaceId: string, index: number) =>
        seeded[index]!.calls.map((call) =>
          store
            .getTurn(workspaceId, seeded[index]!.threadId, call.turnId)
            .items.some((item) => item.id === call.itemId)
        );
      await withSeedStore(root, (store) => {
        expect(published(store, healthy, 0)).toEqual([true, true]);
      });

      setItem(second!.itemId);
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      await withSeedStore(root, (store) => {
        expect(published(store, held, 1)).toEqual([true, true]);
      });
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    // A Worker batch whose Turn ended before delivery: the walk posts delivery-unknown for it.
    { executor: 'Worker', requesterKind: 'worker', settled: 'delivery-unknown' },
    // A person batch whose close was interrupted: the walk resumes its Core-local publication.
    { executor: 'person', requesterKind: 'person', settled: 'delivered' },
  ] as const)(
    "proves every row of a $executor outcome's frozen batch on the delivery writer's rule before the restart settlement, and holds A unchanged when one no longer decodes",
    async ({ requesterKind, settled }) => {
      const root = await seedRoot(['Healthy', 'Undecodable batch row']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        // The claims come first: the freeze is the last seeded effect, as a stopped Core leaves it.
        const claims: Awaited<ReturnType<typeof seedClaimedPending>>[] = [];
        for (const id of root.workspaceIds) claims.push(await seedClaimedPending(store, root, id));
        // A person batch's close is the write after its freeze: the seeding Core stops before it,
        // so that write never reaches the disk.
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
          const requestIds = outcomes[index]!.requestIds;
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
            deliveryTurnId: rows[0]!.delivery_turn_id as string,
            claim: claims[index]!,
          };
        });
      });
      // Stopped retained state: each Worker outcome Turn ended before its delivery was recorded.
      if (requesterKind === 'worker')
        await withSeedStore(root, async (store) => {
          for (const entry of seeded) {
            await store.updateTurn(entry.deliveryTurnId, { status: 'running' });
            await store.updateTurn(entry.deliveryTurnId, {
              status: 'completed',
              completedAt: COMPLETED_AT,
            });
          }
        });
      // Stopped retained-row fault: A's second batch row no longer decodes; the walk skips it.
      const repair = writePendingHeldResult(root.dataRoot, held, seeded[1]!.requestIds[1]!, '{');
      const original = workspaceEvidence(root.dataRoot, held);
      const claim = readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId);
      expect(claim).toMatchObject({ claim: 'claimed', disposition: null });

      const server = await startServer(root);
      await expectHeld(server, held, 'check=recovery; stage=pending-request-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      // The sibling's whole batch took the same branch of the same walk.
      for (const requestId of seeded[0]!.requestIds)
        expect(readPendingRow(root.dataRoot, healthy, requestId)).toMatchObject({
          delivery: settled,
        });
      // A's delivery writer would refuse that row after the settlement: neither committed.
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toEqual(claim);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      const repeated = await startServer(root);
      await expectHeld(repeated, held, 'check=recovery; stage=pending-request-recovery');
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      // Repairing the row's original bytes while stopped lets the next Boot recover A once.
      repair();
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      for (const requestId of seeded[1]!.requestIds)
        expect(readPendingRow(root.dataRoot, held, requestId)).toMatchObject({
          delivery: settled,
        });
      expect(readPendingRow(root.dataRoot, held, seeded[1]!.claim.requestId)).toMatchObject({
        claim: 'finished',
        disposition: 'outcome-unknown',
        disposition_reason: 'restart',
      });
    },
    CASE_TIMEOUT_MS
  );

  // V1-P release witness, input 1: A's second frozen row still decodes and names a real Turn of its
  // own Thread as its publication, while its decision Item stays on the original Turn. Each Boot
  // entry of the delivery writer proves its move on every row frozen on the Turn, including the row
  // its selection skipped, before A's first write.

  it(
    "keeps A's committed person outcome when its feedback file cannot be projected after the terminal acknowledgement",
    async () => {
      const root = await seedRoot(['Healthy', 'Feedback unwritable']);
      const [healthy, held] = root.workspaceIds as [string, string];
      const seeded = await seedPendingBootPost(root, 'outcome');
      // Stopped retained-state fault: A's Thread can no longer create a Turn feedback file.
      const turns = join(
        root.dataRoot,
        'workspaces',
        held,
        'threads',
        seeded[1]!.threadId,
        'turns'
      );
      chmodSync(turns, 0o500);
      try {
        const server = await startServer(root);
        expect(server.output()).toContain('EACCES');
        // The acknowledged close stands: A is served, not held as if its close never committed.
        await expectNotHeld(server, held);
        await expectServed(server, [healthy, held], null);
        await stopServer(server);
        const rows = root.workspaceIds.map((id, index) =>
          readPendingRow(root.dataRoot, id, seeded[index]!.requestIds[0]!)
        );
        for (const row of rows)
          expect(row).toMatchObject({
            delivery: 'delivered',
            delivery_turn_id: expect.any(String),
          });
        const committed = workspaceEvidence(root.dataRoot, held);

        // A repeated Boot writes nothing again: no repeated terminal write or outcome.
        const repeated = await startServer(root);
        await expectNotHeld(repeated, held);
        await stopServer(repeated);
        expectEvidenceUnchanged(root.dataRoot, held, committed);
        await withSeedStore(root, (store) => {
          expect(
            store.getTurn(held, seeded[1]!.threadId, rows[1]!.delivery_turn_id as string)
          ).toMatchObject({ status: 'completed' });
        });
      } finally {
        chmodSync(turns, 0o700);
      }
    },
    CASE_TIMEOUT_MS
  );

  it.each([
    { walk: 'Assistant', within: 'recoverWorkspaceAssistantTurns', fail: TURN_SELECTOR_SQL },
    { walk: 'Pending', within: 'recoverPendingRequestsAtBoot', fail: TURN_SELECTOR_SQL },
    { walk: 'MCP', within: 'reconcileWorkerMcpItems', fail: ITEM_SELECTOR_SQL },
  ] as const)(
    'recovers the Workspace scanned first from its own records while a later sibling owner selector is unreadable ($walk)',
    async ({ walk, within, fail }) => {
      const root = await seedRoot(['Healthy first', 'Unreadable selector']);
      const [healthy, unreadable] = root.workspaceIds as [string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const out: {
          readonly turnId: string;
          readonly threadId: string;
          readonly requestId?: string;
          readonly calls?: readonly { readonly callId: string; readonly itemId: string }[];
        }[] = [];
        for (const id of root.workspaceIds)
          out.push(
            walk === 'Assistant'
              ? await seedOrphanAssistantTurn(store, root, id)
              : walk === 'Pending'
                ? await seedClaimedPending(store, root, id)
                : await seedMcpCalls(store, root, id, [{ existing: false }])
          );
        return out;
      });
      // Owner discovery would read this selector in every Workspace, including the sibling.
      const fault: BootWalkFault = {
        workspaceId: unreadable,
        fail,
        within,
        label: `${walk.toLowerCase()}-sibling-selector`,
      };

      const server = await startServer(root, fault);
      expectListening(server);
      await expectNotHeld(server, healthy);
      await expectServed(server, [healthy], null);
      await stopServer(server);
      const own = seeded[0]!;
      if (walk === 'Pending')
        expect(readPendingRow(root.dataRoot, healthy, own.requestId!)).toMatchObject({
          claim: 'finished',
          disposition: 'outcome-unknown',
          disposition_reason: 'restart',
        });
      else
        await withSeedStore(root, (store) => {
          if (walk === 'Assistant')
            expect(store.getTurnById(own.turnId)).toMatchObject({
              status: 'interrupted',
              error: { code: 'recovery_required' },
            });
          else
            expect(store.getThreadItem(healthy, own.threadId, own.calls![0]!.itemId)).toMatchObject(
              { causationId: own.calls![0]!.callId, status: 'completed' }
            );
        });
    },
    CASE_TIMEOUT_MS
  );

  it(
    'holds the Workspace whose MCP ledger names another owner, fills it once after correction and keeps the live duplicate refused',
    async () => {
      const root = await seedRoot(['Healthy before', 'Contradicting owner', 'Healthy after']);
      const [before, held, after] = root.workspaceIds as [string, string, string];
      const seeded = await withSeedStore(root, async (store) => {
        const out = [];
        for (const id of root.workspaceIds)
          out.push(await seedMcpCalls(store, root, id, [{ existing: false }, { existing: true }]));
        return out;
      });
      const missing = seeded[1]!.calls[0]!;
      // Stopped retained-record fault: A's Call names a sibling as its owner.
      expect(
        writeCapabilityCallColumn(root.dataRoot, held, missing.callId, 'workspace_id', before)
      ).toBe(1);
      const published = await withSeedStore(root, (store) =>
        root.workspaceIds.map((id, index) =>
          store.getThreadItem(id, seeded[index]!.threadId, seeded[index]!.calls[1]!.itemId)
        )
      );
      const callCounts = root.workspaceIds.map((id) => capabilityCallCount(root.dataRoot, id));
      const original = workspaceEvidence(root.dataRoot, held);

      const first = await startServer(root);
      await expectHeld(first, held, 'check=records; stage=mcp-item-backfill');
      await expectServed(first, [before, after], held);
      await stopServer(first);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        expect(store.getItemLineage(held, missing.itemId)).toBeUndefined();
        expect(store.getItemLineage(before, missing.itemId)).toBeUndefined();
        for (const index of [0, 2]) {
          const id = root.workspaceIds[index]!;
          const { threadId, calls, parentItemId } = seeded[index]!;
          // The filled Item names the retained AEP's decided parent; the published body is kept.
          expect(store.getThreadItem(id, threadId, calls[0]!.itemId)).toMatchObject({
            causationId: calls[0]!.callId,
            parentItemId,
          });
          expect(store.getThreadItem(id, threadId, calls[1]!.itemId)).toEqual(published[index]);
        }
      });

      // Correct the owner column while stopped: the next Boot fills A's Item once and serves A.
      expect(
        writeCapabilityCallColumn(root.dataRoot, held, missing.callId, 'workspace_id', held)
      ).toBe(1);
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      // A duplicate of the settled call through the Worker's live capability route keeps the
      // existing refusal: the call's Turn is terminal and no Worker session survives the restart.
      const duplicate = await nanoHostPost(
        corrected.nanoHostPort,
        '/capabilities/mcp/echo',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'echo', arguments: {} },
        })
      );
      expect(duplicate.status, duplicate.body).toBe(409);
      expect(JSON.parse(duplicate.body)).toMatchObject({
        code: 'nanohost_transport_effect_rejected',
      });
      await stopServer(corrected);
      await withSeedStore(root, (store) => {
        expect(store.getThreadItem(held, seeded[1]!.threadId, missing.itemId)).toMatchObject({
          causationId: missing.callId,
          parentItemId: seeded[1]!.parentItemId,
          status: 'completed',
        });
        expect(
          store
            .listWorkspaceItemRevisions(held)
            .filter((revision) => revision.id === missing.itemId)
        ).toHaveLength(1);
        expect(store.getThreadItem(held, seeded[1]!.threadId, seeded[1]!.calls[1]!.itemId)).toEqual(
          published[1]
        );
      });
      // Zero upstream calls: the ledgers hold exactly the seeded calls.
      expect(root.workspaceIds.map((id) => capabilityCallCount(root.dataRoot, id))).toEqual(
        callCounts
      );
    },
    CASE_TIMEOUT_MS
  );
});
