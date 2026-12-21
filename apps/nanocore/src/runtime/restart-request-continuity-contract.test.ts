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
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupB5BootRecovery,
  seedDecidedApprovals,
  seedRoot,
  startServer,
  stopServer,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import { readPendingRecords, readPendingRow } from '../test-support/boot-walk-evidence.js';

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
});
