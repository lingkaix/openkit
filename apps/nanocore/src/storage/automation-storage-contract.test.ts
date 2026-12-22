import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { AutomationMutationError, AutomationStore } from '../lib/automation-store.js';
import { automationStorageOps } from './automation-storage-ops.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { CoreDb } from './db.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import { userTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createAutomationFixture(): {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly coreDb: CoreDb;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-auto-contract-'));
  roots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const userId = allocateEntityId('usr');
  const threadId = allocateEntityId('th');

  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const core = new Database(corePath);
  core.pragma('journal_mode = WAL');
  core.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/core/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  core.pragma('foreign_keys = OFF');
  core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
    )
    .run(workspaceId, userId);
  core.close();

  const wsPath = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  mkdirSync(dirname(wsPath), { recursive: true });
  const ws = new Database(wsPath);
  ws.pragma('journal_mode = WAL');
  ws.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/workspace/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  ws.close();

  const uPath = userDbPath(dataRoot, userId);
  mkdirSync(dirname(uPath), { recursive: true });
  const udb = new Database(uPath);
  udb.pragma('journal_mode = WAL');
  udb.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/user/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  udb.close();

  // Pass a minimal CoreDb-compatible object with dataRoot only — proves AutomationStore touches zero Main SQLite!
  const coreDb = { dataRoot } as CoreDb;
  return { dataRoot, workspaceId, userId, threadId, coreDb };
}

describe('Execution Automation & idempotency shared off-Main storage contract', () => {
  it('runs schedule create, enable, scan, event dedup, outcome settle, history, audit, and delete off-Main', async () => {
    let clock = '2026-12-22T01:00:00.000Z';
    const { dataRoot, workspaceId, userId, threadId, coreDb } = createAutomationFixture();
    const store = new AutomationStore(coreDb, () => clock);

    // 1. Create starts paused and records atomic Workspace audit event.
    const created = await store.createAutomation(userId, {
      workspaceId,
      name: 'Morning brief',
      threadId,
      intervalSeconds: 300,
      prompt: 'Summarize recent activity.',
    });
    expect(created.status).toBe('paused');
    expect(created.revision).toBe(1);
    expect(created.authorization).toBeNull();

    const lineage = await store.getAutomationLineage(created.id);
    expect(lineage).toEqual({ workspaceId, ownerUserId: userId });

    // 2. Enabling without scheduledAt fails closed with AutomationMutationError; stale revision also fails closed.
    await expect(
      store.updateAutomation(userId, created.id, { expectedRevision: 1, status: 'active' })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    await expect(
      store.updateAutomation(userId, created.id, {
        expectedRevision: 99,
        status: 'active',
        scheduledAt: '2026-12-22T01:00:00.000Z',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);

    // 3. Enable with exact scheduledAt binds authorization and nextScheduledAt.
    clock = '2026-12-22T01:01:00.000Z';
    const active = await store.updateAutomation(userId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    expect(active.status).toBe('active');
    expect(active.revision).toBe(2);
    expect(active.authorization).toEqual({ userId, revision: 2 });

    const listed = await store.listAuthorizedAutomations([workspaceId]);
    expect(listed.map((s) => s.id)).toEqual([created.id]);

    // 4. Scan at 01:20 collapses missed slots prior to deadline (01:00, 01:05) into an expired range and emits due live slots.
    const candidates = await store.collectScanCandidates('2026-12-22T01:20:00.000Z');
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const first = candidates[0]!;
    expect(first.source.kind).toBe('slot');
    expect(first.outcome).toBeNull();

    // 5. Settle occurrence outcome idempotently.
    const settled = await store.settle(first, {
      kind: 'accepted',
      at: '2026-12-22T01:20:05.000Z',
    });
    expect(settled.outcome).toEqual({ kind: 'accepted', at: '2026-12-22T01:20:05.000Z' });
    const reRead = await store.occurrence(workspaceId, { queueEntryId: first.queueEntryId });
    expect(reRead?.outcome?.kind).toBe('accepted');

    // 6. External event occurrence deduplicates idempotently on (scheduleId, eventKey).
    const eventThreadId = allocateEntityId('th');
    const sourceTurnId = allocateEntityId('tu');
    const ev1 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId,
      queueEntryId: first.queueEntryId,
      threadId: eventThreadId,
      prompt: 'Handle PR #42',
    });
    const ev2 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId,
      queueEntryId: first.queueEntryId,
      threadId: allocateEntityId('th'),
      prompt: 'Duplicate PR #42',
    });
    expect(ev2.id).toBe(ev1.id);
    expect(ev2.snapshot.threadId).toBe(eventThreadId);

    // 7. History returns expired range + occurrences with turnPublished flag.
    const history = await store.listHistory(created.id, 50, undefined, workspaceId);
    expect(history.items.some((e) => e.kind === 'expired-range')).toBe(true);
    expect(history.items.some((e) => e.kind === 'occurrence' && e.record.id === ev1.id)).toBe(true);

    // 8. Delete tombstones schedule, clears active list, and appends audit event.
    clock = '2026-12-22T01:25:00.000Z';
    await store.deleteAutomation(userId, created.id);
    expect(await store.listAuthorizedAutomations([workspaceId])).toEqual([]);

    const audits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(audits.map((a) => a.action)).toEqual([
      'automation.create',
      'automation.update',
      'automation.delete',
    ]);
  });

  it('reads unexpired user idempotency receipts off-Main and ignores expired receipts', async () => {
    const { dataRoot, userId } = createAutomationFixture();
    const udb = new Database(userDbPath(dataRoot, userId));
    udb
      .prepare(
        `INSERT INTO idempotency_requests (
           request_key, command_name, request_id, scope_json, input_hash,
           response_kind, response_id, response_json, created_at, expires_at
         ) VALUES
         ('k_live', 'test.cmd', 'req_1', '{}', 'h1', 'item', 'it_1', NULL, '2026-12-22T00:00:00.000Z', '2099-01-01T00:00:00.000Z'),
         ('k_old', 'test.cmd', 'req_2', '{}', 'h2', 'item', 'it_2', NULL, '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z')`
      )
      .run();
    udb.close();

    const target = userTarget(dataRoot, userId);
    const live = await getCoreStorageClient(dataRoot).read(
      target,
      automationStorageOps.idempotencyReceiptGet,
      { dbKey: target.dbKey, requestKey: 'k_live', nowIso: '2026-12-22T01:00:00.000Z' }
    );
    expect(live?.responseId).toBe('it_1');

    const expired = await getCoreStorageClient(dataRoot).read(
      target,
      automationStorageOps.idempotencyReceiptGet,
      { dbKey: target.dbKey, requestKey: 'k_old', nowIso: '2026-12-22T01:00:00.000Z' }
    );
    expect(expired).toBeNull();
  });
});
