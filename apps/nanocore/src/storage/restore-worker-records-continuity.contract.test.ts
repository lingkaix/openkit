// openkit-test-platform: posix
// Contract test: restoring a Workspace after post-backup Worker Turns recorded mediated gateway
// `capability_calls` carrying post-backup `package_snapshot_id` values must keep those carried
// usage-history rows without failing `Worker records` verification, allow a real continuation
// Worker Turn and subsequent backup, and still refuse corrupted copies whose in-copy Worker
// package snapshots are missing. Traces to A-STO-34, A-STO-43, A-FLT-64, DA-1, DA-2.

import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

async function captureBackup(
  core: Core,
  workspaceId: string,
  session: Readonly<Record<string, string>>
) {
  const backupId = newBackupId();
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      session
    );
    if (reply.body?.code !== 'workspace_frozen' || Date.now() > deadline) {
      return { backupId, ...reply };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function archiveWorkspace(
  core: Core,
  workspaceId: string,
  session: Readonly<Record<string, string>>
) {
  const requestId = randomUUID();
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call('workspace.archive', { workspaceId }, session, requestId);
    if (reply.status === 200 && reply.body?.state === 'archived') return;
    if (Date.now() > deadline) {
      throw new Error(`Archive timed out: ${reply.status} ${JSON.stringify(reply.body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('restoring Worker records across carried post-backup capability calls (A-STO-34, A-STO-43, A-FLT-64)', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;

  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  }, 180_000);

  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  it('restores after post-backup Worker gateway calls, preserves carried usage history, continues with a real Worker Turn, and seals a later backup', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const seenPackages: string[] = [];

    host.worker = async (turn) => {
      seenPackages.push(turn.lineage.packageSnapshotId);
      await turn.start();
      const inferReply = await turn.infer('Perform one mediated inference call.');
      expect(inferReply.status, inferReply.text).toBe(200);
      expect((await turn.finish()).status).toBe(200);
    };

    // 1. Complete initial Worker Turn 1 (with mediated gateway inference) and seal backup B1.
    const turn1 = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, turn1, owner)).toMatchObject({ status: 'completed' });
    const backup1 = await captureBackup(core, workspaceId, administrator.session);
    expect(backup1.status, JSON.stringify(backup1.body)).toBe(200);
    expect(backup1.body.disposition).toBe('sealed');

    // 2. Run a post-backup Worker Turn 2 (golden restore-advance analogue) that records a
    //    capability_calls row carrying Turn 2's post-backup package_snapshot_id.
    const turn2 = await startTask(core, workspaceId, owner, turn1.threadId);
    expect(await endOfTask(core, host, turn2, owner)).toMatchObject({ status: 'completed' });
    const postBackupPackageId = seenPackages[1]!;
    expect(postBackupPackageId).toBeTruthy();
    expect(postBackupPackageId).not.toBe(seenPackages[0]);

    // 3. Archive, preview B1, and restore B1 through the real public API.
    await archiveWorkspace(core, workspaceId, administrator.session);
    const preview = ok(
      await core.call(
        'workspace.backup-restore-preview',
        { workspaceId, backupId: backup1.backupId },
        administrator.session
      )
    );
    expect(preview.selected.canRestore).toBe(true);
    const restoreRequestId = randomUUID();
    const restored = await core.call(
      'workspace.backup-restore',
      {
        workspaceId,
        backupId: backup1.backupId,
        requestId: restoreRequestId,
        confirmedChoice: preview.selected.canonicalChoice,
      },
      administrator.session,
      restoreRequestId
    );
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.disposition).toBe('restored');

    // 4. Continue with a real Worker Turn 3 on the restored Workspace and seal a follow-up backup B2!
    const turn3 = await startTask(core, workspaceId, owner, turn1.threadId);
    expect(await endOfTask(core, host, turn3, owner)).toMatchObject({ status: 'completed' });
    const backup2 = await captureBackup(core, workspaceId, administrator.session);
    expect(backup2.status, JSON.stringify(backup2.body)).toBe(200);
    expect(backup2.body.disposition).toBe('sealed');

    await host.disconnect();
    await core.stop();

    // 5. Verify gen-2 SQLite retained the carried post-backup capability_calls row for Turn 2
    //    while Turn 2 itself remains rolled back (absent from control_turns).
    const gen2Db = new Database(
      workspaceGenerationPath(workspaceLiveDir(core.dataRoot, workspaceId), workspaceId, 2),
      { readonly: true }
    );
    try {
      const carriedCalls = gen2Db
        .prepare(
          `SELECT call_id, turn_id, package_snapshot_id FROM capability_calls WHERE package_snapshot_id = ?`
        )
        .all(postBackupPackageId) as Array<{
        call_id: string;
        turn_id: string | null;
        package_snapshot_id: string;
      }>;
      expect(carriedCalls.length).toBeGreaterThan(0);
      expect(
        gen2Db.prepare(`SELECT id FROM control_turns WHERE id = ?`).get(turn2.turnId)
      ).toBeUndefined();
    } finally {
      gen2Db.close();
    }
  }, 180_000);

  it('still refuses backup when an in-copy Worker package snapshot file is deleted (corrupted copy)', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    host.worker = async (turn) => {
      await turn.start();
      const inferReply = await turn.infer('Record an in-copy Worker package.');
      expect(inferReply.status, inferReply.text).toBe(200);
      expect((await turn.finish()).status).toBe(200);
    };

    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();

    // Delete the in-copy AEP snapshot file under runtime/launches/<launch>/aep-snapshots/!
    const launchesDir = join(workspaceLiveDir(core.dataRoot, workspaceId), 'runtime', 'launches');
    let deletedCount = 0;
    for (const launchEntry of readdirSync(launchesDir, { withFileTypes: true })) {
      if (!launchEntry.isDirectory()) continue;
      const aepDir = join(launchesDir, launchEntry.name, 'aep-snapshots');
      for (const snap of readdirSync(aepDir)) {
        if (snap.endsWith('.json')) {
          rmSync(join(aepDir, snap));
          deletedCount += 1;
        }
      }
    }
    expect(deletedCount).toBeGreaterThan(0);

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const refused = await captureBackup(restarted, workspaceId, administrator.session);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('recovery_required');
      expect(String(refused.body.message)).toMatch(/Worker records/i);
    } finally {
      await restarted.stop();
    }
  }, 180_000);

  it('refuses a corrupted in-copy capability_calls package_snapshot_id while accepting a carried post-backup retry launch on an in-backup Turn', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    host.worker = async (turn) => {
      await turn.start();
      const inferReply = await turn.infer('Record an in-copy Worker package for retry check.');
      expect(inferReply.status, inferReply.text).toBe(200);
      expect((await turn.finish()).status).toBe(200);
    };

    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();

    const dbPath = workspaceGenerationPath(
      workspaceLiveDir(core.dataRoot, workspaceId),
      workspaceId,
      1
    );

    // 1. Insert a carried post-backup retry call on the SAME in-backup Turn with a rolled-back
    //    launch_id (not in worker_turn_checkpoints) and rolled-back package_snapshot_id: backup MUST succeed!
    const retryCallId = allocateEntityId('cap');
    const db1 = new Database(dbPath);
    try {
      const existing = db1
        .prepare(`SELECT * FROM capability_calls WHERE turn_id = ? LIMIT 1`)
        .get(task.turnId) as Record<string, unknown>;
      expect(existing).toBeDefined();
      const retryRow: Record<string, unknown> = {
        ...existing,
        call_id: retryCallId,
        request_id: randomUUID(),
        launch_id: allocateEntityId('launch'),
        package_snapshot_id: `aep_${randomUUID()}`,
      };
      const cols = Object.keys(retryRow);
      db1
        .prepare(
          `INSERT INTO capability_calls (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
        )
        .run(...cols.map((c) => retryRow[c]));
    } finally {
      db1.close();
    }

    const afterRetry = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const okBackup = await captureBackup(afterRetry, workspaceId, administrator.session);
      expect(okBackup.status, JSON.stringify(okBackup.body)).toBe(200);
      expect(okBackup.body.disposition).toBe('sealed');
    } finally {
      await afterRetry.stop();
    }

    // 2. Now corrupt an IN-COPY capability_calls row (matching the in-copy launch_id in
    //    worker_turn_checkpoints) to point at a missing package_snapshot_id: backup MUST refuse 409!
    const db2 = new Database(dbPath);
    try {
      const updated = db2
        .prepare(
          `UPDATE capability_calls
           SET package_snapshot_id = ?
           WHERE turn_id = ? AND call_id != ?`
        )
        .run(`aep_${randomUUID()}`, task.turnId, retryCallId);
      expect(updated.changes).toBeGreaterThan(0);
    } finally {
      db2.close();
    }

    const afterCorrupt = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const refused = await captureBackup(afterCorrupt, workspaceId, administrator.session);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('recovery_required');
      expect(String(refused.body.message)).toMatch(/Worker records/i);
    } finally {
      await afterCorrupt.stop();
    }
  }, 180_000);

  it('accepts carried post-capture capability calls for a Turn that was still queued (no T1 commit) at capture (Finding 1)', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    host.worker = async (turn) => {
      await turn.start();
      const inferReply = await turn.infer('Seed baseline Turn before queued-Turn capture test.');
      expect(inferReply.status, inferReply.text).toBe(200);
      expect((await turn.finish()).status).toBe(200);
    };

    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();

    // Simulate a Workspace restored from a hot whole-deployment capture where a second Turn was
    // still Queued (present in control_turns, NO T1 commit in lifecycle_original_commits, NO
    // worker_turn_checkpoints row, settled to terminal on restore), and restoreGatewayHistoryInTx
    // carried its post-capture capability_calls row referencing a post-capture launch + package.
    const dbPath = workspaceGenerationPath(
      workspaceLiveDir(core.dataRoot, workspaceId),
      workspaceId,
      1
    );
    const queuedTurnId = allocateEntityId('tu');
    const carriedCallId = allocateEntityId('cap');
    const db = new Database(dbPath);
    try {
      const existingTurn = db
        .prepare(`SELECT * FROM control_turns WHERE id = ?`)
        .get(task.turnId) as Record<string, unknown>;
      expect(existingTurn).toBeDefined();
      const existingTurnRecord = JSON.parse(String(existingTurn.record_json)) as Record<
        string,
        unknown
      >;
      const queuedTurnRow: Record<string, unknown> = {
        ...existingTurn,
        id: queuedTurnId,
        admission_order: Number(existingTurn.admission_order) + 1,
        record_json: JSON.stringify({
          ...existingTurnRecord,
          id: queuedTurnId,
        }),
      };
      const turnCols = Object.keys(queuedTurnRow);
      db.prepare(
        `INSERT INTO control_turns (${turnCols.join(', ')}) VALUES (${turnCols.map(() => '?').join(', ')})`
      ).run(...turnCols.map((c) => queuedTurnRow[c]));

      // Confirm no T1 commit and no checkpoint exist for queuedTurnId.
      expect(
        db
          .prepare(
            `SELECT 1 FROM lifecycle_original_commits WHERE edge_id = 'T1' AND original_key GLOB ?`
          )
          .get(`turn:T1:${queuedTurnId}:*`)
      ).toBeUndefined();

      const existingCall = db
        .prepare(`SELECT * FROM capability_calls WHERE turn_id = ? LIMIT 1`)
        .get(task.turnId) as Record<string, unknown>;
      expect(existingCall).toBeDefined();
      const carriedRow: Record<string, unknown> = {
        ...existingCall,
        call_id: carriedCallId,
        turn_id: queuedTurnId,
        request_id: randomUUID(),
        launch_id: allocateEntityId('launch'),
        package_snapshot_id: `aep_${randomUUID()}`,
      };
      const callCols = Object.keys(carriedRow);
      db.prepare(
        `INSERT INTO capability_calls (${callCols.join(', ')}) VALUES (${callCols.map(() => '?').join(', ')})`
      ).run(...callCols.map((c) => carriedRow[c]));
    } finally {
      db.close();
    }

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const okBackup = await captureBackup(restarted, workspaceId, administrator.session);
      expect(okBackup.status, JSON.stringify(okBackup.body)).toBe(200);
      expect(okBackup.body.disposition).toBe('sealed');
    } finally {
      await restarted.stop();
    }
  }, 180_000);

  it('still refuses backup when a started Turn has an unbound checkpoint (null launch) and its package file is missing (Finding 2)', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const { core, host } = await openWorkers(seed);

    host.worker = async (turn) => {
      await turn.start();
      const inferReply = await turn.infer('Record a started Turn whose checkpoint stayed unbound.');
      expect(inferReply.status, inferReply.text).toBe(200);
      expect((await turn.finish()).status).toBe(200);
    };

    const task = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await host.disconnect();
    await core.stop();

    const dbPath = workspaceGenerationPath(
      workspaceLiveDir(core.dataRoot, workspaceId),
      workspaceId,
      1
    );
    const db = new Database(dbPath);
    try {
      // Confirm T1 start commit exists for task.turnId.
      expect(
        db
          .prepare(
            `SELECT 1 FROM lifecycle_original_commits WHERE owner_module = 'History' AND object_name = 'Turn' AND edge_id = 'T1' AND original_key GLOB ?`
          )
          .get(`turn:T1:${task.turnId}:*`)
      ).toBeDefined();

      // Simulate worker_context_unbound: checkpoint row exists with worker_session_id = NULL,
      // and no workspace_materialization_records row masks the missing package check.
      const unbound = db
        .prepare(`UPDATE worker_turn_checkpoints SET worker_session_id = NULL WHERE turn_id = ?`)
        .run(task.turnId);
      expect(unbound.changes).toBeGreaterThan(0);
      db.prepare(`DELETE FROM workspace_materialization_records`).run();
      db.prepare(`DELETE FROM runtime_evidence WHERE turn_id = ?`).run(task.turnId);
    } finally {
      db.close();
    }

    // Delete the in-copy AEP snapshot file!
    const launchesDir = join(workspaceLiveDir(core.dataRoot, workspaceId), 'runtime', 'launches');
    let deletedCount = 0;
    for (const launchEntry of readdirSync(launchesDir, { withFileTypes: true })) {
      if (!launchEntry.isDirectory()) continue;
      const aepDir = join(launchesDir, launchEntry.name, 'aep-snapshots');
      for (const snap of readdirSync(aepDir)) {
        if (snap.endsWith('.json')) {
          rmSync(join(aepDir, snap));
          deletedCount += 1;
        }
      }
    }
    expect(deletedCount).toBeGreaterThan(0);

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const refused = await captureBackup(restarted, workspaceId, administrator.session);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('recovery_required');
      expect(String(refused.body.message)).toMatch(/Worker records/i);
    } finally {
      await restarted.stop();
    }
  }, 180_000);
});
