import { randomUUID } from 'node:crypto';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { historyReadOperations, isViewerWaitingOnTurnInTx } from '../history/history-operations.js';
import { readViewerTurnOutcomesInTx } from '../history/work-lineage.js';
import {
  createStorageOperationRegistry,
  executeRegisteredStorageRead,
} from './core-write-operation-table.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const OWNER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER_ID = 'usr_00000000-0000-7000-8000-000000000002';

let fixture: StorageFixture;

beforeEach(() => {
  fixture = createStorageFixture([OWNER_ID, MEMBER_ID]);
});

afterEach(() => fixture.close());

describe('#644 turn-outcome cursor (B-2) and unified viewer involvement (N5)', () => {
  it('B-2: paginates past 200 outcomes without skipping rows and resets since > head to head', () => {
    const { workspace, workspaceId } = fixture;
    const threadId = allocateEntityId('th');
    const now = '2026-12-24T12:00:00.000Z';
    const ownerCaller = {
      kind: 'user' as const,
      userId: OWNER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };

    workspace
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        threadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            name: 'Busy thread',
            preview: 'Busy thread',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );

    const insertTurn = workspace.prepare(
      `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
       VALUES (?, ?, 'Completed', ?, 1, 1, ?)`
    );
    const insertEvent = workspace.prepare(
      `INSERT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, is_current,
         schema_version, content_json, identity_json, read_metadata_json
       ) VALUES ('event', ?, 1, ?, 1, 1, 1, ?, ?, '{}')`
    );

    const turnIds: string[] = [];
    for (let i = 1; i <= 205; i++) {
      const turnId = allocateEntityId('tu');
      turnIds.push(turnId);
      insertTurn.run(
        turnId,
        threadId,
        i,
        JSON.stringify(
          writeRetainedV1({
            id: turnId,
            threadId,
            owner: { kind: 'workspace', workspaceId },
            triggerActor: { kind: 'user', id: OWNER_ID },
            error: null,
            configVersion: null,
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            completedAt: now,
            durationMs: 1,
          })
        )
      );
      insertEvent.run(
        turnId,
        `ev_${randomUUID()}`,
        JSON.stringify({ inline: '{}' }),
        JSON.stringify({ type: 'turn-completed' })
      );
    }

    const tx = {
      get: <T>(sql: string, ...params: unknown[]) =>
        workspace.prepare(sql).get(...params) as T | undefined,
      all: <T>(sql: string, ...params: unknown[]) => workspace.prepare(sql).all(...params) as T[],
    };

    const head = tx.get<{ head: number }>(
      `SELECT coalesce(max(rowid), 0) AS head FROM control_product_entries WHERE kind = 'event'`
    )!.head;

    // 1. Page 1 reads the first 200 outcomes and stops its cursor at row 200 (never jumping to head).
    const page1 = readViewerTurnOutcomesInTx(tx, { workspaceId, afterCursor: 0 }, ownerCaller);
    expect(page1.events).toHaveLength(200);
    expect(page1.cursor).toBeLessThan(head);
    expect(page1.cursor).toBe(page1.events[199]!.cursor);

    // 2. Page 2 resumes from page1.cursor and delivers the remaining 5 outcomes up to head.
    const page2 = readViewerTurnOutcomesInTx(
      tx,
      { workspaceId, afterCursor: page1.cursor },
      ownerCaller
    );
    expect(page2.events).toHaveLength(5);
    expect(page2.cursor).toBe(head);
    expect([...page1.events, ...page2.events].map((e) => e.turnId)).toEqual(turnIds);

    // 3. A stale cursor above current head (e.g. after restore or VACUUM) resets to head.
    const afterRestore = readViewerTurnOutcomesInTx(
      tx,
      { workspaceId, afterCursor: head + 500 },
      ownerCaller
    );
    expect(afterRestore.events).toEqual([]);
    expect(afterRestore.cursor).toBe(head);
  });

  it('N5: history.turn.starts and readViewerTurnOutcomesInTx agree on viewerWaitsOn for last speaker and uninvolved member', () => {
    const { workspace, workspaceId } = fixture;
    const threadId = allocateEntityId('th');
    const now = '2026-12-24T12:00:00.000Z';
    const ownerCaller = {
      kind: 'user' as const,
      userId: OWNER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const memberCaller = {
      kind: 'user' as const,
      userId: MEMBER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };

    workspace
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        threadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            name: 'Shared thread',
            preview: 'Shared thread',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );

    // Turn 1: OWNER posts a user-message in the Thread.
    const turn1Id = allocateEntityId('tu');
    workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
         VALUES (?, ?, 'Completed', 1, 1, 1, ?)`
      )
      .run(
        turn1Id,
        threadId,
        JSON.stringify(
          writeRetainedV1({
            id: turn1Id,
            threadId,
            owner: { kind: 'workspace', workspaceId },
            triggerActor: { kind: 'user', id: OWNER_ID },
            error: null,
            configVersion: null,
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            completedAt: now,
            durationMs: 1,
          })
        )
      );
    const userMessageBody = JSON.stringify({
      type: 'user-message',
      actor: { kind: 'user', id: OWNER_ID },
      text: 'Run this for me',
    });
    const userMessageId = allocateEntityId('it');
    workspace
      .prepare(
        `INSERT INTO control_product_entries (
           kind, turn_id, sequence, id, revision, is_current,
           turn_admission_order, item_order,
           schema_version, content_json, identity_json, read_metadata_json
         ) VALUES ('item', ?, 1, ?, 1, 1, 1, 1, 1, ?, ?, '{}')`
      )
      .run(
        turn1Id,
        userMessageId,
        JSON.stringify({
          reference: {
            representation: 'inline',
            body: userMessageBody,
            contentDigest: `sha256:${sha256Hex(Buffer.from(userMessageBody, 'utf8'))}`,
            ownerScope: { kind: 'workspace', workspaceId },
          },
          byteLength: Buffer.byteLength(userMessageBody, 'utf8'),
          mediaType: 'application/json',
        }),
        JSON.stringify({
          id: userMessageId,
          workspaceId,
          threadId,
          turnId: turn1Id,
          type: 'user-message',
          actor: { kind: 'user', id: OWNER_ID },
        })
      );

    // Turn 2: an agent/system triggers a follow-up Turn that fails (viewerStartedRun is null/false,
    // yet OWNER last spoke in this Thread so viewerWaitsOn MUST be true for OWNER and false for MEMBER).
    const turn2Id = allocateEntityId('tu');
    workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
         VALUES (?, ?, 'Failed', 2, 1, 1, ?)`
      )
      .run(
        turn2Id,
        threadId,
        JSON.stringify(
          writeRetainedV1({
            id: turn2Id,
            threadId,
            owner: { kind: 'workspace', workspaceId },
            triggerActor: { kind: 'agent', id: 'goal-coordinator', responsibleUserId: MEMBER_ID },
            error: { code: 'worker_failed', message: 'boom' },
            configVersion: null,
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            completedAt: now,
            durationMs: 1,
          })
        )
      );
    workspace
      .prepare(
        `INSERT INTO control_product_entries (
           kind, turn_id, sequence, id, revision, is_current,
           schema_version, content_json, identity_json, read_metadata_json
         ) VALUES ('event', ?, 1, ?, 1, 1, 1, ?, ?, '{}')`
      )
      .run(
        turn2Id,
        `ev_${randomUUID()}`,
        JSON.stringify({ inline: '{}' }),
        JSON.stringify({ type: 'turn-failed' })
      );

    const registry = createStorageOperationRegistry([historyReadOperations]);
    const ownerStarts = executeRegisteredStorageRead<
      readonly { readonly turnId: string; readonly viewerWaitsOn?: boolean }[]
    >(registry, workspace, `workspace:${workspaceId}`, 'workspace', 1, 'history.turn.starts', {
      owner: { kind: 'workspace', workspaceId },
      caller: ownerCaller,
      turnIds: [turn2Id],
      includeViewerWaitsOn: true,
    });
    const memberStarts = executeRegisteredStorageRead<
      readonly { readonly turnId: string; readonly viewerWaitsOn?: boolean }[]
    >(registry, workspace, `workspace:${workspaceId}`, 'workspace', 1, 'history.turn.starts', {
      owner: { kind: 'workspace', workspaceId },
      caller: memberCaller,
      turnIds: [turn2Id],
      includeViewerWaitsOn: true,
    });

    expect(ownerStarts[0]?.viewerWaitsOn).toBe(true);
    expect(memberStarts[0]?.viewerWaitsOn).toBe(false);

    const tx = {
      get: <T>(sql: string, ...params: unknown[]) =>
        workspace.prepare(sql).get(...params) as T | undefined,
      all: <T>(sql: string, ...params: unknown[]) => workspace.prepare(sql).all(...params) as T[],
    };
    const ownerOutcomes = readViewerTurnOutcomesInTx(
      tx,
      { workspaceId, afterCursor: 0 },
      ownerCaller
    );
    const memberOutcomes = readViewerTurnOutcomesInTx(
      tx,
      { workspaceId, afterCursor: 0 },
      memberCaller
    );
    expect(ownerOutcomes.events.map((e) => e.turnId)).toEqual([turn2Id]);
    expect(memberOutcomes.events).toEqual([]);
  });

  it('N8-B2: resolves last-speaker sender from identity_json via control_items_thread_read_idx and skips viewerWaitsOn when not requested', () => {
    const { workspace, workspaceId } = fixture;
    const threadId = allocateEntityId('th');
    const now = '2026-12-24T12:00:00.000Z';
    const ownerCaller = {
      kind: 'user' as const,
      userId: OWNER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const memberCaller = {
      kind: 'user' as const,
      userId: MEMBER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };

    workspace
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        threadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            name: 'Long message thread',
            preview: 'Long message thread',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );

    // Turn 1 has triggerActor = MEMBER_ID, but its offloaded (non-inline) user-message Item
    // carries sender actor = OWNER_ID in identity_json. Reading identity_json must return OWNER_ID
    // without falling back to triggerActor or scanning content_json.
    const turn1Id = allocateEntityId('tu');
    workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
         VALUES (?, ?, 'Completed', 1, 1, 1, ?)`
      )
      .run(
        turn1Id,
        threadId,
        JSON.stringify(
          writeRetainedV1({
            id: turn1Id,
            threadId,
            owner: { kind: 'workspace', workspaceId },
            triggerActor: { kind: 'user', id: MEMBER_ID },
            error: null,
            configVersion: null,
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            completedAt: now,
            durationMs: 1,
          })
        )
      );
    const longItemId = allocateEntityId('it');
    workspace
      .prepare(
        `INSERT INTO control_product_entries (
           kind, turn_id, sequence, id, revision, is_current,
           turn_admission_order, item_order,
           schema_version, content_json, identity_json, read_metadata_json
         ) VALUES ('item', ?, 1, ?, 1, 1, 1, 1, 1, ?, ?, '{}')`
      )
      .run(
        turn1Id,
        longItemId,
        JSON.stringify({
          reference: {
            representation: 'file',
            relativePath: 'items/offloaded.json',
            contentDigest: `sha256:${'a'.repeat(64)}`,
            ownerScope: { kind: 'workspace', workspaceId },
          },
          byteLength: 100_000,
          mediaType: 'application/json',
        }),
        JSON.stringify({
          id: longItemId,
          workspaceId,
          threadId,
          turnId: turn1Id,
          type: 'user-message',
          actor: { kind: 'user', id: OWNER_ID },
        })
      );

    const turn2Id = allocateEntityId('tu');
    workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
         VALUES (?, ?, 'Failed', 2, 1, 1, ?)`
      )
      .run(
        turn2Id,
        threadId,
        JSON.stringify(
          writeRetainedV1({
            id: turn2Id,
            threadId,
            owner: { kind: 'workspace', workspaceId },
            triggerActor: { kind: 'agent', id: 'goal-coordinator', responsibleUserId: MEMBER_ID },
            error: { code: 'worker_failed', message: 'boom' },
            configVersion: null,
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            completedAt: now,
            durationMs: 1,
          })
        )
      );

    // Capture SQL statements executed by isViewerWaitingOnTurnInTx to verify index usage.
    const executedSql: string[] = [];
    const tx = {
      get: <T>(sql: string, ...params: unknown[]) => {
        executedSql.push(sql);
        return workspace.prepare(sql).get(...params) as T | undefined;
      },
      all: <T>(sql: string, ...params: unknown[]) => {
        executedSql.push(sql);
        return workspace.prepare(sql).all(...params) as T[];
      },
    };

    expect(
      isViewerWaitingOnTurnInTx(
        tx,
        workspaceId,
        threadId,
        { kind: 'agent', id: 'goal-coordinator' },
        ownerCaller
      )
    ).toBe(true);
    expect(
      isViewerWaitingOnTurnInTx(
        tx,
        workspaceId,
        threadId,
        { kind: 'agent', id: 'goal-coordinator' },
        memberCaller
      )
    ).toBe(false);

    const itemQuery = executedSql.find((sql) => sql.includes('control_product_entries'));
    expect(itemQuery).toContain('INDEXED BY control_items_thread_read_idx');
    const plan = workspace.prepare(`EXPLAIN QUERY PLAN ${itemQuery!}`).all(threadId) as Array<{
      detail: string;
    }>;
    expect(plan.some((row) => row.detail.includes('control_items_thread_read_idx'))).toBe(true);

    // thread.dashboard calls history.turn.starts without includeViewerWaitsOn -> viewerWaitsOn is omitted.
    const registry = createStorageOperationRegistry([historyReadOperations]);
    const dashboardStarts = executeRegisteredStorageRead<
      readonly { readonly turnId: string; readonly viewerWaitsOn?: boolean }[]
    >(registry, workspace, `workspace:${workspaceId}`, 'workspace', 1, 'history.turn.starts', {
      owner: { kind: 'workspace', workspaceId },
      caller: ownerCaller,
      turnIds: [turn2Id],
    });
    expect(dashboardStarts[0]?.viewerWaitsOn).toBeUndefined();
  });
});
