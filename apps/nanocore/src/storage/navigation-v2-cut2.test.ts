import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { navigationFixture } from '../test-support/nav-oracle.fixture.js';
import { markThreadRead } from '../thread-read-state.js';
import { openUserDb } from './db.js';

/** Counterfaults preserve receipt row shape and exact User/Workspace/Thread identity, not source-history provenance. */
async function installReceiptCounterfault(
  f: Awaited<ReturnType<typeof navigationFixture>>,
  reply: string,
  members: number,
  corruptUnselected = false
) {
  await markThreadRead({
    store: f.store,
    coreDb: f.coreDb,
    userId: f.actor.id,
    workspaceId: f.workspaceId,
    threadId: f.thread.id,
    itemIds: [reply],
  });
  const ids = [reply, ...Array.from({ length: members - 1 }, () => allocateEntityId('it'))].sort();
  const db = openUserDb(f.dataRoot, f.actor.id);
  try {
    // Labelled retained-state counterfault after real owner publication. No competing writer is active.
    const insert = db.sqlite.prepare(
      'INSERT OR IGNORE INTO thread_read_receipts (workspace_id, thread_id, item_id, schema_version) VALUES (?, ?, ?, 1)'
    );
    db.sqlite
      .transaction(() => {
        for (const itemId of ids) insert.run(f.workspaceId, f.thread.id, itemId);
      })
      .immediate();
    if (corruptUnselected)
      db.sqlite
        .prepare(
          'UPDATE thread_read_receipts SET schema_version = 2 WHERE workspace_id = ? AND thread_id = ? AND item_id <> ?'
        )
        .run(f.workspaceId, f.thread.id, reply);
  } finally {
    db.sqlite.close();
  }
  return { itemIds: ids, bytes: ids.reduce((total, id) => total + Buffer.byteLength(id), 0) };
}

/** Isolates receipt overflow from candidate and body overflow through the real route. */
describe('navigation v2 receipt proof', () => {
  it('does not decode oversized membership even for one small already-read message', async () => {
    const f = await navigationFixture();
    const reply = await f.message('Small already-read message.');
    const membership = await installReceiptCounterfault(f, reply, 1700, true);
    expect(membership.bytes).toBeGreaterThan(65536);
    expect(f.store.listThreadItems(f.workspaceId, f.thread.id)).toHaveLength(1);
    expect(
      Buffer.byteLength(JSON.stringify(f.store.getThreadItem(f.workspaceId, f.thread.id, reply)))
    ).toBeLessThan(1024);
    // The unknown row version makes a bypassing full decode fail instead of passing invisibly.
    expect((await f.row()).unreadCount).toBeNull();
  });

  it('shares one byte allowance between a fitting receipt and a fitting body', async () => {
    const f = await navigationFixture();
    const seed = await f.message('An earlier actually displayed reply.');
    const text = 'x'.repeat(30000);
    const reply = await f.message(text);
    expect((await f.row()).unreadCount).toBe(2);
    const membership = await installReceiptCounterfault(f, seed, 1000);
    const bodyBytes = Buffer.byteLength(
      JSON.stringify(f.store.getThreadItem(f.workspaceId, f.thread.id, reply))
    );
    expect(membership.bytes).toBeLessThan(65536);
    expect(bodyBytes).toBeLessThan(65536);
    // Text alone plus receipt already exceeds the allowance, independent of retained envelope overhead.
    expect(Buffer.byteLength(text) + membership.bytes).toBeGreaterThan(65536);
    expect(f.store.listThreadItems(f.workspaceId, f.thread.id)).toHaveLength(2);
    expect(membership.itemIds).not.toContain(reply);
    expect((await f.row()).unreadCount).toBeNull();
  });
});
