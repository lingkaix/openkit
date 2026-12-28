// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  WorkspaceRestoreAttemptSelection,
  WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { storageIdempotencyKey } from './core-write-operation-table.js';
import { coreDbPath } from './fs-layout.js';

const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000002';

describe('NC5 recovery request binding evidence (A-PRT-101..107, A-EVD-4/7-9, S3 §4.5)', () => {
  const closedPaths: string[] = [];

  afterEach(async () => {
    for (const path of closedPaths.splice(0)) await chmod(path, 0o700).catch(() => undefined);
  });

  afterAll(async () => {
    await disposeCores();
  });

  async function call(
    core: Core,
    operation: string,
    input: Readonly<Record<string, unknown>>,
    caller: Caller,
    requestId = input.requestId as string | undefined
  ): Promise<Reply> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const reply = await core.call(operation, input, caller, requestId);
      if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  function selectAttempt({
    restoreOriginalKey,
    w7Revision,
  }: WorkspaceRestoreResult['attempt']): WorkspaceRestoreAttemptSelection {
    return { kind: 'attempt', restoreOriginalKey, w7Revision };
  }

  function expireReceipts(dataRoot: string, requestIds: readonly string[]): void {
    const day = 86_400_000;
    const created = Date.now() - 8 * day;
    const db = new Database(coreDbPath(dataRoot));
    try {
      for (const requestId of requestIds) {
        expect(
          db
            .prepare(
              'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
            )
            .run(
              new Date(created).toISOString(),
              new Date(created + 7 * day).toISOString(),
              requestId
            ).changes
        ).toBe(1);
      }
    } finally {
      db.close();
    }
  }

  async function listServerAudit(
    core: Core,
    caller: Caller
  ): Promise<
    readonly {
      readonly action: string;
      readonly outcome: string;
      readonly requestId: string | null;
      readonly resource: string | null;
    }[]
  > {
    const { auditEvents } = ok(await call(core, 'audit.server-list', { limit: 200 }, caller));
    return auditEvents;
  }

  async function seedArchivedWithBackup() {
    const team = await seedTeam();
    const { workspaceId, owner, administrator } = team;
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId: BACKUP, purpose: 'backup' },
        administrator.session
      )
    );
    const archivedRoot = core.dataRoot;
    await core.stop();
    return { team, archivedRoot };
  }

  async function stopRestore(team: Awaited<ReturnType<typeof seedTeam>>, source: string) {
    const { workspaceId, administrator } = team;
    const slots = (root: string) => join(root, 'workspaces', '.restore', workspaceId);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const core = await startCore({
        dataRoot: await copyRoot(source),
        mode: 'server',
        identified: true,
      });
      const choice = await reviewedRestore(core, workspaceId, BACKUP, administrator.session);
      const requestId = randomUUID();
      let answered = false;
      const reply = core
        .call(
          'workspace.backup-restore',
          { ...choice, requestId },
          administrator.session,
          requestId
        )
        .catch(() => undefined)
        .finally(() => {
          answered = true;
        });
      const find = async () => {
        const [revision] = await readdir(slots(core.dataRoot)).catch(() => [] as string[]);
        const slot = revision && join(slots(core.dataRoot), revision);
        return slot && (await stat(join(slot, 'candidate')).catch(() => undefined))
          ? slot
          : undefined;
      };
      while (!answered && !(await find()));
      await core.kill();
      await reply;
      const slot = await find();
      if (slot) {
        closedPaths.push(slot);
        await chmod(slot, 0o000);
        const restarted = await startCore({
          dataRoot: core.dataRoot,
          mode: 'server',
          identified: true,
        });
        const inspected = ok(
          await call(
            restarted,
            'workspace.recovery-inspect',
            { workspaceId, selection: { kind: 'admission', requestId } },
            administrator.session
          )
        );
        return {
          core: restarted,
          dataRoot: core.dataRoot,
          selection: selectAttempt(inspected.attempt),
          repair: () => chmod(slot, 0o700),
        };
      }
    }
    throw new Error('No attempt ended Core during a restore.');
  }

  it('records request binding as *.request (outcome unknown), keeps one succeeded completion per real change, leaves zero succeeded opposite Audit on refused directions, and enforces key-used vs recovery_required on expiry and incomplete proof', async () => {
    const { team, archivedRoot } = await seedArchivedWithBackup();
    const { workspaceId, administrator, owner } = team;

    // Direction 1: finish a pending restore -> one workspace.recovery-finish (succeeded),
    // unchanged no-change finish -> zero extra succeeded events, refused opposite abandon ->
    // 409 + zero workspace.recovery-abandon (succeeded), live replay/conflict, expired key-used,
    // and incomplete/contradictory proof refusal (409 recovery_required).
    const first = await stopRestore(team, archivedRoot);
    await first.repair();
    const finishReq = randomUUID();
    expect(
      ok(
        await call(
          first.core,
          'workspace.recovery-finish',
          { workspaceId, selection: first.selection },
          administrator.session,
          finishReq
        )
      ).disposition
    ).toBe('restored');

    // No-change finish on the already-finished restore: binds request as *.request (unknown),
    // writes zero additional workspace.recovery-finish (succeeded) events.
    const finishNoChangeReq = randomUUID();
    expect(
      ok(
        await call(
          first.core,
          'workspace.recovery-finish',
          { workspaceId, selection: first.selection },
          administrator.session,
          finishNoChangeReq
        )
      ).disposition
    ).toBe('restored');

    // Refused opposite direction: abandon on an already-finished restore refuses (409) and
    // leaves ZERO workspace.recovery-abandon (succeeded) events while keeping *.request proof.
    const refusedAbandonReq = randomUUID();
    const refusedAbandon = await call(
      first.core,
      'workspace.recovery-abandon',
      { workspaceId, selection: first.selection },
      administrator.session,
      refusedAbandonReq
    );
    expect(refusedAbandon.status).toBe(409);

    const events1 = await listServerAudit(first.core, administrator.session);
    expect(events1.filter((e) => e.action === 'workspace.recovery-finish')).toEqual([
      expect.objectContaining({
        action: 'workspace.recovery-finish',
        outcome: 'succeeded',
        requestId: finishReq,
      }),
    ]);
    expect(events1.filter((e) => e.action === 'workspace.recovery-abandon')).toHaveLength(0);
    expect(
      events1.filter(
        (e) => e.action === 'workspace.recovery-finish.request' && e.requestId === finishNoChangeReq
      )
    ).toEqual([
      expect.objectContaining({
        action: 'workspace.recovery-finish.request',
        outcome: 'unknown',
        requestId: finishNoChangeReq,
        resource: `workspace_restore:${first.selection.restoreOriginalKey}`,
      }),
    ]);
    expect(
      events1.filter(
        (e) =>
          e.action === 'workspace.recovery-abandon.request' && e.requestId === refusedAbandonReq
      )
    ).toEqual([
      expect.objectContaining({
        action: 'workspace.recovery-abandon.request',
        outcome: 'unknown',
        requestId: refusedAbandonReq,
        resource: `workspace_restore:${first.selection.restoreOriginalKey}`,
      }),
    ]);

    // Live replay of unchanged request succeeds; changed target conflicts with 409 idempotency_key_conflict.
    expect(
      ok(
        await call(
          first.core,
          'workspace.recovery-finish',
          { workspaceId, selection: first.selection },
          administrator.session,
          finishNoChangeReq
        )
      ).disposition
    ).toBe('restored');

    ok(await call(first.core, 'workspace.archive', { workspaceId }, owner.session));
    const choice2 = await reviewedRestore(first.core, workspaceId, BACKUP, administrator.session);
    const adm2 = randomUUID();
    const restored2 = ok(
      await call(
        first.core,
        'workspace.backup-restore',
        { ...choice2, requestId: adm2 },
        administrator.session,
        adm2
      )
    );
    const sel2 = selectAttempt(restored2.attempt);
    expect(sel2.restoreOriginalKey).not.toBe(first.selection.restoreOriginalKey);

    const liveChanged = await call(
      first.core,
      'workspace.recovery-finish',
      { workspaceId, selection: sel2 },
      administrator.session,
      finishNoChangeReq
    );
    expect([liveChanged.status, liveChanged.body.code]).toEqual([409, 'idempotency_key_conflict']);

    // Expire receipts for finishReq, finishNoChangeReq, and refusedAbandonReq: durable W1 and
    // *.request Audit + intact W7 proof keep every key spent -> 409 idempotency_key_conflict.
    await first.core.stop();
    expireReceipts(first.dataRoot, [finishReq, finishNoChangeReq, refusedAbandonReq]);

    // Also plant:
    //  - contradictory multiple restore resources for one request ID -> 409 recovery_required
    //  - request Audit pointing at a missing W7 restore key -> 409 recovery_required
    //  - expired receipt without any W1/W2 or Audit proof -> 409 recovery_required
    //  - legacy pre-fix action = 'workspace.recovery-finish' Audit -> 409 idempotency_key_conflict
    const conflictReq = randomUUID();
    const brokenProofReq = randomUUID();
    const orphanExpiredReq = randomUUID();
    const legacyAuditReq = randomUUID();
    const db1 = new Database(coreDbPath(first.dataRoot));
    try {
      const tx1 = {
        get: <T>(sql: string, ...params: unknown[]) =>
          db1.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) => db1.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => {
          const info = db1.prepare(sql).run(...params);
          return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
        },
      };
      const appendRecoveryAudit = (action: string, resource: string, requestId: string) =>
        appendAuditEvent(
          tx1,
          prepareAuditEvent({
            workspaceId,
            action,
            category: 'command',
            actor: { kind: 'user', id: administrator.userId },
            requestId,
            outcome: action.endsWith('.request') ? 'unknown' : 'succeeded',
            resource,
            severity: 'info',
            summary: 'Planted recovery request evidence.',
          })
        );
      appendRecoveryAudit(
        'workspace.recovery-finish.request',
        `workspace_restore:${first.selection.restoreOriginalKey}`,
        conflictReq
      );
      appendRecoveryAudit(
        'workspace.recovery-finish.request',
        `workspace_restore:${sel2.restoreOriginalKey}`,
        conflictReq
      );
      appendRecoveryAudit(
        'workspace.recovery-finish.request',
        'workspace_restore:wsrestore_missing_w7_key',
        brokenProofReq
      );
      appendRecoveryAudit(
        'workspace.recovery-finish',
        `workspace_restore:${first.selection.restoreOriginalKey}`,
        legacyAuditReq
      );
    } finally {
      db1.close();
    }

    const core1 = await startCore({
      dataRoot: first.dataRoot,
      mode: 'server',
      identified: true,
    });
    // Plant an expired receipt with zero W1/W2 or Audit proof after boot so startup audit writes
    // do not prune it before the deciding repeat runs.
    const orphanDb = new Database(coreDbPath(first.dataRoot));
    try {
      const day = 86_400_000;
      const created = Date.now() - 8 * day;
      const scope = { workspaceId, actorId: administrator.userId };
      orphanDb
        .prepare(
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'workspace.recovery-finish', ?, ?, ?, 'workspace_restore', ?, ?, ?)`
        )
        .run(
          storageIdempotencyKey('workspace.recovery-finish', orphanExpiredReq, scope),
          orphanExpiredReq,
          JSON.stringify(scope),
          '0'.repeat(64),
          first.selection.restoreOriginalKey,
          new Date(created).toISOString(),
          new Date(created + 7 * day).toISOString()
        );
    } finally {
      orphanDb.close();
    }
    for (const [label, op, reqId, target, expectedCode] of [
      [
        'orphan-expired-receipt',
        'workspace.recovery-finish',
        orphanExpiredReq,
        sel2,
        'recovery_required',
      ],
      [
        'expired-finish-w1',
        'workspace.recovery-finish',
        finishReq,
        sel2,
        'idempotency_key_conflict',
      ],
      [
        'expired-nochange-same',
        'workspace.recovery-finish',
        finishNoChangeReq,
        first.selection,
        'idempotency_key_conflict',
      ],
      [
        'expired-nochange-diff',
        'workspace.recovery-finish',
        finishNoChangeReq,
        sel2,
        'idempotency_key_conflict',
      ],
      [
        'expired-refused-abandon',
        'workspace.recovery-abandon',
        refusedAbandonReq,
        sel2,
        'idempotency_key_conflict',
      ],
      [
        'legacy-audit',
        'workspace.recovery-finish',
        legacyAuditReq,
        sel2,
        'idempotency_key_conflict',
      ],
      [
        'conflicting-request-audits',
        'workspace.recovery-finish',
        conflictReq,
        sel2,
        'recovery_required',
      ],
      ['broken-w7-proof', 'workspace.recovery-finish', brokenProofReq, sel2, 'recovery_required'],
    ] as const) {
      const reply = await call(
        core1,
        op,
        { workspaceId, selection: target },
        administrator.session,
        reqId
      );
      expect([label, reply.status, reply.body.code]).toEqual([label, 409, expectedCode]);
    }
    await core1.stop();

    // Direction 2: abandon a pending restore -> one workspace.recovery-abandon (succeeded),
    // refused opposite finish -> 409 + zero workspace.recovery-finish (succeeded) completion
    // events while keeping workspace.recovery-finish.request (outcome: 'unknown') proof.
    const second = await stopRestore(team, archivedRoot);
    await second.repair();
    const abandonReq = randomUUID();
    expect(
      ok(
        await call(
          second.core,
          'workspace.recovery-abandon',
          { workspaceId, selection: second.selection },
          administrator.session,
          abandonReq
        )
      ).disposition
    ).toBe('abandoned');

    const refusedFinishReq = randomUUID();
    const refusedFinish = await call(
      second.core,
      'workspace.recovery-finish',
      { workspaceId, selection: second.selection },
      administrator.session,
      refusedFinishReq
    );
    expect(refusedFinish.status).toBe(409);

    const events2 = await listServerAudit(second.core, administrator.session);
    expect(events2.filter((e) => e.action === 'workspace.recovery-abandon')).toEqual([
      expect.objectContaining({
        action: 'workspace.recovery-abandon',
        outcome: 'succeeded',
        requestId: abandonReq,
      }),
    ]);
    expect(events2.filter((e) => e.action === 'workspace.recovery-finish')).toHaveLength(0);
    expect(
      events2.filter(
        (e) => e.action === 'workspace.recovery-finish.request' && e.requestId === refusedFinishReq
      )
    ).toEqual([
      expect.objectContaining({
        action: 'workspace.recovery-finish.request',
        outcome: 'unknown',
        requestId: refusedFinishReq,
        resource: `workspace_restore:${second.selection.restoreOriginalKey}`,
      }),
    ]);
    await second.core.stop();
  }, 180_000);
});
