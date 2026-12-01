import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  CONTROL_WORKER_VERSION,
  isControlWorkerReply,
  isControlWorkerRequest,
} from './control-store-worker-protocol.js';
import { openUserDb } from './db.js';
import { userDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { readThreadReadReceiptByteSize } from './thread-read-membership-native.js';
import { advanceThreadReadReceipt, readThreadReadReceipt } from './thread-read-receipts.js';

const userId = 'usr_019a0000-0000-7000-8000-000000000001';
const workspaceId = 'ws_019a0000-0000-7000-8000-000000000002';
const threadId = 'th_019a0000-0000-7000-8000-000000000003';
const earlierItemId = 'it_019a0000-0000-5000-8000-000000000004';
const laterItemId = 'it_019a0000-0000-5000-8000-000000000005';
const otherItemId = 'it_019a0000-0000-5000-8000-000000000006';

function receiptRows(userDb: ReturnType<typeof openUserDb>) {
  return userDb.sqlite
    .prepare(
      `SELECT rowid AS rowid, workspace_id AS workspaceId, thread_id AS threadId,
         item_id AS itemId, schema_version AS schemaVersion
       FROM thread_read_receipts ORDER BY workspace_id, thread_id, item_id`
    )
    .all() as Array<{
    rowid: number;
    workspaceId: string;
    threadId: string;
    itemId: string;
    schemaVersion: number;
  }>;
}

describe('User-owned Thread read receipts', () => {
  it('stores indexed rows and returns a bounded empty acknowledgement across devices and reopen', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-thread-read-'));
    const firstDevice = openUserDb(dataRoot, userId);
    applyScopedMigrations(firstDevice);
    const secondDevice = openUserDb(dataRoot, userId);
    const tableSql = firstDevice.sqlite
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'thread_read_receipts'"
      )
      .pluck()
      .get() as string;
    expect(tableSql).toContain('`item_id` text NOT NULL');
    expect(tableSql).toContain('PRIMARY KEY (`workspace_id`, `thread_id`, `item_id`)');
    expect(tableSql).not.toContain('item_ids_json');

    try {
      try {
        expect(readThreadReadReceipt(firstDevice, workspaceId, threadId)).toEqual([]);
        await expect(
          Promise.resolve(advanceThreadReadReceipt(firstDevice, workspaceId, threadId, []))
        ).resolves.toBeUndefined();
        expect(firstDevice.sqlite.prepare('SELECT * FROM thread_read_receipts').all()).toEqual([]);
        const database = `user:${userDbPath(dataRoot, userId)}`;
        const content = new TextEncoder().encode(JSON.stringify([laterItemId]))
          .buffer as ArrayBuffer;
        const nativeRequest = {
          version: CONTROL_WORKER_VERSION,
          id: 0,
          database,
          operation: 'thread-read-membership' as const,
          input: { userId, workspaceId, threadId, byteLength: content.byteLength },
          content,
        };
        expect(isControlWorkerRequest(nativeRequest)).toBe(true);
        expect(
          isControlWorkerRequest({
            ...nativeRequest,
            input: { ...nativeRequest.input, byteLength: content.byteLength + 1 },
          })
        ).toBe(false);
        expect(
          isControlWorkerRequest({
            ...nativeRequest,
            input: { ...nativeRequest.input, futureRequiredSemantics: true },
          })
        ).toBe(false);
        const nativeReply = {
          version: CONTROL_WORKER_VERSION,
          id: 0,
          status: 'ok' as const,
          operation: 'thread-read-membership' as const,
        };
        expect(isControlWorkerReply(nativeReply)).toBe(true);
        expect(isControlWorkerReply({ ...nativeReply, itemIds: [] })).toBe(false);
        expect(isControlWorkerReply({ ...nativeReply, itemIds: [laterItemId] })).toBe(false);
        const resumeNativeWrites =
          await getControlStoreWorkerClient().pauseForDataRootBackup(database);
        let settled = false;
        const firstAdvance = Promise.resolve(
          advanceThreadReadReceipt(firstDevice, workspaceId, threadId, [laterItemId, laterItemId])
        ).then((membership) => {
          settled = true;
          return membership;
        });
        try {
          await new Promise((resolve) => setImmediate(resolve));
          expect.soft(settled).toBe(false);
          expect
            .soft(firstDevice.sqlite.prepare('SELECT * FROM thread_read_receipts').all())
            .toEqual([]);
        } finally {
          resumeNativeWrites();
        }
        await expect(firstAdvance).resolves.toBeUndefined();
        expect(readThreadReadReceipt(secondDevice, workspaceId, threadId)).toEqual([laterItemId]);
        await expect(
          Promise.resolve(
            advanceThreadReadReceipt(secondDevice, workspaceId, threadId, [earlierItemId])
          )
        ).resolves.toBeUndefined();
        await expect(
          Promise.resolve(
            advanceThreadReadReceipt(firstDevice, workspaceId, threadId, [laterItemId])
          )
        ).resolves.toBeUndefined();
        expect(
          readThreadReadReceipt(firstDevice, workspaceId, 'th_019a0000-0000-7000-8000-000000000006')
        ).toEqual([]);
        expect(
          readThreadReadReceipt(firstDevice, 'ws_019a0000-0000-7000-8000-000000000007', threadId)
        ).toEqual([]);
      } finally {
        await shutdownControlStoreWorkerClient();
        firstDevice.sqlite.close();
        secondDevice.sqlite.close();
      }

      const reopened = openUserDb(dataRoot, userId);
      try {
        applyScopedMigrations(reopened);
        expect(readThreadReadReceipt(reopened, workspaceId, threadId)).toEqual([
          earlierItemId,
          laterItemId,
        ]);
        await expect(
          Promise.resolve(advanceThreadReadReceipt(reopened, workspaceId, threadId, []))
        ).resolves.toBeUndefined();
        expect(receiptRows(reopened)).toEqual([
          expect.objectContaining({
            workspaceId,
            threadId,
            itemId: earlierItemId,
            schemaVersion: 1,
          }),
          expect.objectContaining({
            workspaceId,
            threadId,
            itemId: laterItemId,
            schemaVersion: 1,
          }),
        ]);
      } finally {
        await shutdownControlStoreWorkerClient();
        reopened.sqlite.close();
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('inserts selected identities idempotently without rewriting existing rows', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-thread-read-idempotent-'));
    const userDb = openUserDb(dataRoot, userId);
    try {
      applyScopedMigrations(userDb);
      await expect(
        Promise.resolve(
          advanceThreadReadReceipt(userDb, workspaceId, threadId, [
            laterItemId,
            earlierItemId,
            laterItemId,
          ])
        )
      ).resolves.toBeUndefined();
      const before = receiptRows(userDb);
      expect(before).toHaveLength(2);
      expect(before.map((row) => row.itemId)).toEqual([earlierItemId, laterItemId]);

      await expect(
        Promise.resolve(advanceThreadReadReceipt(userDb, workspaceId, threadId, [laterItemId]))
      ).resolves.toBeUndefined();
      expect(receiptRows(userDb)).toEqual(before);
      expect(readThreadReadReceiptByteSize(userDb, workspaceId, threadId)).toBe(
        Buffer.byteLength(earlierItemId) + Buffer.byteLength(laterItemId)
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      userDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('reads full Thread rows beyond one spread argument batch', () => {
    const rowCount = 130000;
    const rows = Array.from({ length: rowCount }, (_, index) => {
      const first = index.toString(16).padStart(8, '0');
      const last = index.toString(16).padStart(12, '0');
      return { schemaVersion: 1, itemId: `it_${first}-0000-7000-8000-${last}` };
    });
    const userDb = {
      sqlite: { prepare: () => ({ all: () => rows }) },
    } as unknown as ReturnType<typeof openUserDb>;

    const membership = readThreadReadReceipt(userDb, workspaceId, threadId);
    expect(membership).toHaveLength(rowCount);
    expect(membership[0]).toBe(rows[0]!.itemId);
    expect(membership.at(-1)).toBe(rows.at(-1)!.itemId);
  });

  it('point-queries selected membership without decoding unrelated rows', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-thread-read-point-'));
    const userDb = openUserDb(dataRoot, userId);
    try {
      applyScopedMigrations(userDb);
      await advanceThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId, laterItemId]);
      userDb.sqlite
        .prepare(
          'UPDATE thread_read_receipts SET schema_version = 2 WHERE workspace_id = ? AND thread_id = ? AND item_id = ?'
        )
        .run(workspaceId, threadId, laterItemId);

      expect(readThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId])).toEqual([
        earlierItemId,
      ]);
      expect(readThreadReadReceipt(userDb, workspaceId, threadId, [otherItemId])).toEqual([]);
      expect(() => readThreadReadReceipt(userDb, workspaceId, threadId)).toThrow(
        'Thread read receipt storage content is invalid'
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      userDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses an unknown selected row version without repair', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-thread-read-version-'));
    const userDb = openUserDb(dataRoot, userId);
    try {
      applyScopedMigrations(userDb);
      await advanceThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId]);
      userDb.sqlite
        .prepare('UPDATE thread_read_receipts SET schema_version = 2 WHERE item_id = ?')
        .run(earlierItemId);

      let failure: unknown;
      try {
        readThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId]);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({
        message: 'Thread read receipt storage content is invalid.',
        cause: { name: 'TypeError', message: 'Unsupported retained record format.' },
      });
      await expect(
        Promise.resolve().then(() =>
          advanceThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId])
        )
      ).rejects.toThrow('Thread read receipt storage content is invalid');
      expect(receiptRows(userDb)).toEqual([
        expect.objectContaining({ itemId: earlierItemId, schemaVersion: 2 }),
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      userDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses invalid required row content without repairing or replacing it', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-thread-read-invalid-'));
    const userDb = openUserDb(dataRoot, userId);
    applyScopedMigrations(userDb);
    try {
      await advanceThreadReadReceipt(userDb, workspaceId, threadId, [earlierItemId]);
      await expect(
        Promise.resolve().then(() =>
          advanceThreadReadReceipt(userDb, workspaceId, threadId, [laterItemId, ''])
        )
      ).rejects.toThrow();
      expect(readThreadReadReceipt(userDb, workspaceId, threadId)).toEqual([earlierItemId]);

      userDb.sqlite
        .prepare(
          'INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id, schema_version) VALUES (?, ?, ?, ?)'
        )
        .run(workspaceId, threadId, 'not-an-item', 1);
      expect(() => readThreadReadReceipt(userDb, workspaceId, threadId)).toThrow(
        'Thread read receipt storage content is invalid'
      );
      expect(receiptRows(userDb)).toEqual([
        expect.objectContaining({ itemId: earlierItemId, schemaVersion: 1 }),
        expect.objectContaining({ itemId: 'not-an-item', schemaVersion: 1 }),
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      userDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
