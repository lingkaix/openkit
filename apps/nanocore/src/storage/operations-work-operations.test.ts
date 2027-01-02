// openkit-test-platform: posix
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import {
  operationsWorkerImageRequestId,
  operationsWorkerImageTurnId,
  operationsWorkOperations,
  SERVER_ADMINISTRATION_THREAD_ID,
  SERVER_ADMINISTRATION_THREAD_NAME,
} from '../administration/operations-work-operations.js';
import { listUnfinishedCoreTurns } from '../history/conversation-turns.js';
import { getThread, listThreadTurns, serverHistory } from '../history/work-history.js';
import { cancelTurn, endTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const fixtures: StorageFixture[] = [];
const TARGET_A = `sha256:${'a'.repeat(64)}`;
const TARGET_B = `sha256:${'b'.repeat(64)}`;

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()?.close();
  }
});

/** Moves both times of one receipt back, so that it has expired and keeps its valid length. */
function expireReceipt(fixture: StorageFixture, requestId: string): void {
  const row = fixture.core
    .prepare('SELECT created_at, expires_at FROM idempotency_requests WHERE request_id = ?')
    .get(requestId) as { created_at: string; expires_at: string };
  const shiftMs = 7 * 24 * 60 * 60 * 1000;
  fixture.core
    .prepare('UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?')
    .run(
      new Date(Date.parse(row.created_at) - shiftMs).toISOString(),
      new Date(Date.parse(row.expires_at) - shiftMs).toISOString(),
      requestId
    ); // write-time-exception: no operation changes the time of a stored receipt
}

describe('operations-work storage invariants (Server-owned administration Thread & idempotency)', () => {
  it('uses deterministic Thread/Turn IDs without administrator ID, survives receipt expiry, and counts failed/interrupted Turns as handled', async () => {
    const adminA = allocateEntityId('usr');
    const adminB = allocateEntityId('usr');
    const fixture = createStorageFixture([adminA, adminB]);
    fixtures.push(fixture);
    const { dataRoot } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = coreTarget(dataRoot);
    const contentRoot = contentMount(dataRoot, { kind: 'server' }).root;

    // Seed an unrelated Server administration Thread with the SAME display name to prove lookup is strictly by ID.
    const decoyId = deriveEntityId('th', ['decoy-server-admin-thread']);
    fixture.core
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, NULL, 'active', 1, 1, ?)`
      )
      .run(
        decoyId,
        JSON.stringify({
          schemaVersion: 1,
          id: decoyId,
          owner: { kind: 'server' },
          name: SERVER_ADMINISTRATION_THREAD_NAME,
          preview: 'Decoy',
          status: 'active',
          entryPath: 'administration',
          threadSource: 'conversation',
          visibility: 'server',
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
        })
      );

    const first = await client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
      agentId: 'codex',
      targetDigest: TARGET_A,
      reason: 'defaults_or_layout_changed',
      contentRoot,
      actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: adminA },
      delegatedBy: [{ kind: 'user', id: adminA }],
      summary: 'Defaults changed for codex.',
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(first.replayed).toBe(false);
    expect(first.value.threadId).toBe(SERVER_ADMINISTRATION_THREAD_ID);
    expect(first.value.id).toBe(
      operationsWorkerImageTurnId({
        agentId: 'codex',
        targetDigest: TARGET_A,
        reason: 'defaults_or_layout_changed',
      })
    );
    expect(first.value.triggerActor).toEqual({
      kind: 'agent',
      id: ADMINISTRATION_AGENT_ID,
      responsibleUserId: adminA,
    });
    expect(first.value.externallyInfluenced).toBe(true);

    // Unfinished Core-run Server administration Turn is recognized by listUnfinishedCoreTurns for restart recovery.
    const unfinished = await listUnfinishedCoreTurns(serverHistory(dataRoot, CORE_CALLER));
    expect(unfinished.turns.map((t) => t.id)).toContain(first.value.id);

    // Repeating with a DIFFERENT administrator ID replays the exact same Turn (receipt scope omits administrator ID).
    const secondAdmin = await client.write(
      target,
      operationsWorkOperations.ops.startWorkerImageTurn,
      {
        agentId: 'codex',
        targetDigest: TARGET_A,
        reason: 'defaults_or_layout_changed',
        contentRoot,
        actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: adminB },
        delegatedBy: [{ kind: 'user', id: adminB }],
        summary: 'Defaults changed for codex (different administrator).',
        captureCoverage: { scope: 'server', value: 'off' },
      }
    );
    expect(secondAdmin.replayed).toBe(true);
    expect(secondAdmin.value.id).toBe(first.value.id);

    // End the Turn as failed (simulating an interrupted/stopped run), then expire the receipt.
    await endTurn(serverHistory(dataRoot, CORE_CALLER), first.value.id, {
      outcome: 'failed',
      error: { code: 'operations_authority_lost', message: 'Stopped.' },
    });
    const requestId = operationsWorkerImageRequestId({
      agentId: 'codex',
      targetDigest: TARGET_A,
      reason: 'defaults_or_layout_changed',
    });
    expireReceipt(fixture, requestId);

    // After receipt expiry and administrator change, the failed Turn STILL replays as already handled (no failure refusal, no second Turn).
    const afterExpiry = await client.write(
      target,
      operationsWorkOperations.ops.startWorkerImageTurn,
      {
        agentId: 'codex',
        targetDigest: TARGET_A,
        reason: 'defaults_or_layout_changed',
        contentRoot,
        actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: adminB },
        delegatedBy: [{ kind: 'user', id: adminB }],
        summary: 'Retry after expiry.',
        captureCoverage: { scope: 'server', value: 'off' },
      }
    );
    expect(afterExpiry.replayed).toBe(true);
    expect(afterExpiry.value.id).toBe(first.value.id);
    expect(afterExpiry.value.status).toBe('failed');

    const thread = await getThread(
      serverHistory(dataRoot, CORE_CALLER),
      SERVER_ADMINISTRATION_THREAD_ID
    );
    expect(thread.entryPath).toBe('administration');
    expect(thread.visibility).toBe('server');
    const turns = await listThreadTurns(
      serverHistory(dataRoot, CORE_CALLER),
      SERVER_ADMINISTRATION_THREAD_ID
    );
    expect(turns).toHaveLength(1);

    // An interrupted Turn counts as handled too.
    const other = {
      agentId: 'codex',
      targetDigest: TARGET_B,
      reason: 'defaults_or_layout_changed' as const,
    };
    const startOther = () =>
      client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
        ...other,
        contentRoot,
        actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: adminB },
        delegatedBy: [{ kind: 'user', id: adminB }],
        summary: 'Defaults changed again.',
        captureCoverage: { scope: 'server', value: 'off' },
      });
    const second = await startOther();
    await cancelTurn(serverHistory(dataRoot, CORE_CALLER), second.value.id, {
      outcome: 'interrupted',
    });
    expireReceipt(fixture, operationsWorkerImageRequestId(other));
    const handled = await startOther();
    expect(handled.replayed).toBe(true);
    expect(handled.value.id).toBe(second.value.id);
  });

  it('leaves nothing behind when the Server administration Thread is busy or archived so the case retries cleanly', async () => {
    const admin = allocateEntityId('usr');
    const fixture = createStorageFixture([admin]);
    fixtures.push(fixture);
    const { dataRoot } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = coreTarget(dataRoot);
    const contentRoot = contentMount(dataRoot, { kind: 'server' }).root;

    // Start case A so the Thread is busy.
    const caseA = await client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
      agentId: 'codex',
      targetDigest: TARGET_A,
      reason: 'defaults_or_layout_changed',
      contentRoot,
      actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: admin },
      delegatedBy: [{ kind: 'user', id: admin }],
      summary: 'Case A.',
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(caseA.replayed).toBe(false);

    // Case B while busy refuses with thread_busy and commits neither Turn nor receipt.
    await expect(
      client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
        agentId: 'codex',
        targetDigest: TARGET_B,
        reason: 'defaults_or_layout_changed',
        contentRoot,
        actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: admin },
        delegatedBy: [{ kind: 'user', id: admin }],
        summary: 'Case B.',
        captureCoverage: { scope: 'server', value: 'off' },
      })
    ).rejects.toMatchObject({ code: 'thread_busy' });

    const caseBRequestId = operationsWorkerImageRequestId({
      agentId: 'codex',
      targetDigest: TARGET_B,
      reason: 'defaults_or_layout_changed',
    });
    expect(
      fixture.core
        .prepare('SELECT 1 FROM idempotency_requests WHERE request_id = ?')
        .get(caseBRequestId)
    ).toBeUndefined();

    // End case A and archive the Thread; case B refuses with conflict and still leaves nothing behind.
    await endTurn(serverHistory(dataRoot, CORE_CALLER), caseA.value.id, { outcome: 'completed' });
    const row = fixture.core
      .prepare('SELECT record_json FROM control_threads WHERE id = ?')
      .get(SERVER_ADMINISTRATION_THREAD_ID) as { record_json: string };
    const archivedRecord = { ...JSON.parse(row.record_json), status: 'archived' };
    fixture.core
      .prepare(`UPDATE control_threads SET status = 'archived', record_json = ? WHERE id = ?`)
      .run(JSON.stringify(archivedRecord), SERVER_ADMINISTRATION_THREAD_ID);

    await expect(
      client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
        agentId: 'codex',
        targetDigest: TARGET_B,
        reason: 'defaults_or_layout_changed',
        contentRoot,
        actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: admin },
        delegatedBy: [{ kind: 'user', id: admin }],
        summary: 'Case B while archived.',
        captureCoverage: { scope: 'server', value: 'off' },
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.code === 'conflict'
    );
    expect(
      fixture.core
        .prepare('SELECT 1 FROM idempotency_requests WHERE request_id = ?')
        .get(caseBRequestId)
    ).toBeUndefined();

    // Restore Thread to active: case B now starts cleanly.
    const activeRecord = { ...archivedRecord, status: 'active' };
    fixture.core
      .prepare(`UPDATE control_threads SET status = 'active', record_json = ? WHERE id = ?`)
      .run(JSON.stringify(activeRecord), SERVER_ADMINISTRATION_THREAD_ID);
    const caseB = await client.write(target, operationsWorkOperations.ops.startWorkerImageTurn, {
      agentId: 'codex',
      targetDigest: TARGET_B,
      reason: 'defaults_or_layout_changed',
      contentRoot,
      actor: { kind: 'agent', id: ADMINISTRATION_AGENT_ID, responsibleUserId: admin },
      delegatedBy: [{ kind: 'user', id: admin }],
      summary: 'Case B after restore.',
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(caseB.replayed).toBe(false);
    expect(caseB.value.id).toBe(
      operationsWorkerImageTurnId({
        agentId: 'codex',
        targetDigest: TARGET_B,
        reason: 'defaults_or_layout_changed',
      })
    );
  });
});
