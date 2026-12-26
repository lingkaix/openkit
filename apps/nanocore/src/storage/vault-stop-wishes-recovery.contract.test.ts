// openkit-test-platform: posix
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  type DeclaredSecret,
  openWorkersWithSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  storeSecret,
} from '../test-support/worker-secret.js';
import { vaultCopy } from '../vault/vault-copy.js';
import { controlStoreFor } from './control-store.js';
import { coreDbPath } from './fs-layout.js';
import { applyNativeScopeMigrations, SPLIT_STORAGE_DB_PATHS } from './migrate.js';
import { restoreWorkspaceRecords } from './workspace-copy.js';

/*
 * Storage recovery, crash resilience, Workspace restore carryover, pre-interrupt delivery refusal,
 * and partial-index query-plan proofs for durable emergency stop wishes (`vault_use_records.stop_requested_at`).
 * Anchors: A-VLT-13, A-VLT-21, A-VLT-22, A-VLT-30 in docs/core/vault.md; A-SBX-29, A-SBX-46 in docs/core/sandbox.md.
 */

const PATIENCE = { timeout: 45_000, interval: 100 };
const CLEAN = Buffer.from('OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:clean work\n');

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function activeWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
  const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const row = coreDb
      .prepare('SELECT active_db_generation AS gen FROM workspace_registry WHERE workspace_id = ?')
      .get(workspaceId) as { readonly gen: number } | undefined;
    if (!row) throw new Error(`Workspace ${workspaceId} not found in registry.`);
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      'db',
      `ws_${workspaceId}.gen_${row.gen}.sqlite`
    );
  } finally {
    coreDb.close();
  }
}

function openStopWishRows(
  dataRoot: string,
  workspaceId: string
): readonly {
  readonly use_id: string;
  readonly vault_reference_id: string;
  readonly plan_id: string | null;
  readonly launch_id: string | null;
  readonly stop_requested_at: string;
}[] {
  const wsDb = new Database(activeWorkspaceDbPath(dataRoot, workspaceId), { readonly: true });
  try {
    return wsDb
      .prepare(
        `SELECT use_id, vault_reference_id, plan_id, launch_id, stop_requested_at
         FROM vault_use_records WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`
      )
      .all() as {
      readonly use_id: string;
      readonly vault_reference_id: string;
      readonly plan_id: string | null;
      readonly launch_id: string | null;
      readonly stop_requested_at: string;
    }[];
  } finally {
    wsDb.close();
  }
}

describe('durable emergency withdrawal stop wishes', () => {
  // Acceptance #12 (binding-revoke crash recovery, plain and with a file replacement in between):
  // Core stops after stop_requested_at is written in Workspace DB and before Core closes plan/receipt.
  it.each(['plain', 'with-replacement'] as const)(
    'stops the Worker and closes plan and all active receipts after crash between binding-revoke wish and plan close (%s)',
    async (variant) => {
      const secretVal = `binding-crash-${variant}-${randomUUID()}`;
      const secret = await storeSecret(seed, secretVal, 'runtime-file');
      const { core, host } = await openWorkersWithSecret(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;

      let running = () => {};
      const workerStarted = new Promise<void>((resolve) => {
        running = resolve;
      });
      host.worker = async (turn) => {
        await turn.start();
        running();
        await new Promise(() => {});
      };

      const task = await startTask(core, workspaceId, owner);
      const turn = await workerTurn(host, task);
      await workerStarted;

      const initialReceipts = ok(
        await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
      ).items as {
        planId: string;
        receiptId: string;
        launchId: string;
        revocationStatus: string;
      }[];
      const matchedReceipt = initialReceipts.find(
        (item) => item.launchId === turn.lineage.launchId && item.revocationStatus === 'active'
      );
      expect(matchedReceipt).toBeDefined();
      const { planId, receiptId, launchId } = matchedReceipt!;

      if (variant === 'with-replacement') {
        ok(
          await core.call(
            'vault.secret-rotate',
            { workspaceId, referenceId: secret.referenceId, material: `rotated-${randomUUID()}` },
            administrator.session
          )
        );
        const replaceRequestId = randomUUID();
        ok(
          await core.call(
            'vault.binding-replace',
            {
              workspaceId,
              bindingThreadId: task.threadId,
              planId,
              expectedReceiptId: receiptId,
              materialVersion: 2,
              requestId: replaceRequestId,
            },
            administrator.session,
            replaceRequestId
          )
        );
      }

      // Simulate crash right after Workspace DB recorded stop_requested_at and before Core closed plan/receipt.
      await host.disconnect();
      await core.stop();
      const wsDb = new Database(activeWorkspaceDbPath(core.dataRoot, workspaceId));
      try {
        const updated = wsDb
          .prepare(
            `UPDATE vault_use_records SET stop_requested_at = ?
             WHERE plan_id = ? AND launch_id = ? AND outcome = 'succeeded'`
          )
          .run(new Date().toISOString(), planId, launchId);
        expect(updated.changes).toBeGreaterThan(0);
      } finally {
        wsDb.close();
      }

      // Restart Core and reconnect Host -> Core stops the Worker and closes plan + ALL active receipts.
      const restarted = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
      });
      await host.connect();
      await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
      await expect
        .poll(() => openStopWishRows(restarted.dataRoot, workspaceId).length, PATIENCE)
        .toBe(0);

      const plans = ok(
        await restarted.call('vault.injection-plan-list', { workspaceId }, administrator.session)
      ).items as { planId: string; status: string }[];
      expect(plans.find((item) => item.planId === planId)?.status).toBe('revoked');

      const receipts = ok(
        await restarted.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
      ).items as { planId: string; launchId: string; revocationStatus: string }[];
      const activeForBinding = receipts.filter(
        (item) =>
          item.planId === planId && item.launchId === launchId && item.revocationStatus === 'active'
      );
      expect(activeForBinding).toEqual([]);

      // The grant stays active after vault.binding-revoke: the next Worker of the same grant receives the secret.
      host.worker = async (turn) => {
        host.leave(turn, CLEAN);
        await completeTurn(turn);
      };
      const nextTask = await startTask(restarted, workspaceId, owner);
      expect(await endOfTask(restarted, host, nextTask, owner)).toMatchObject({
        status: 'completed',
      });
      const latestReceipts = ok(
        await restarted.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
      ).items as { planId: string; launchId: string }[];
      expect(latestReceipts.some((item) => item.launchId !== launchId)).toBe(true);
    },
    180_000
  );

  // Acceptance #8 + Workspace restore carryover:
  // (1) Runtime proof: while a holder Sandbox is open on an unreachable Host, workspace.archive stays
  //     in archiving and workspace.backup-restore is refused (409) until the Host proves the stop.
  // (2) Stored-data carryover proof: vault-copy.ts carries over every live vault_use_records row with
  //     non-null stop_requested_at from replaced into a restored DB even when the backup predates it.
  it('blocks Workspace restore while an unproved holder Sandbox is open and carries over open stop wishes in vault-copy restore', async () => {
    const secretVal = `restore-wish-${randomUUID()}`;
    const secret = await storeSecret(seed, secretVal, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    // Capture a Workspace backup BEFORE the Worker runs and records its Vault use.
    const olderBackupId = allocateEntityId('wsbak');
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId: olderBackupId, purpose: 'backup' },
        administrator.session
      )
    );

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await workerInterrupted;
      host.leave(turn, CLEAN);
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    // Host unreachable -> emergency withdrawal stores open stop_requested_at and returns stillMayHave.
    await host.disconnect();
    const emergency = ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(emergency.stillMayHave).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    const openBeforeArchive = openStopWishRows(core.dataRoot, workspaceId);
    expect(openBeforeArchive.length).toBeGreaterThan(0);

    // Confirming archive while Host is offline cannot reach archived (W5), and backup-restore is refused.
    const unconfirmed = await core.call(
      'workspace.archive',
      { workspaceId },
      administrator.session,
      randomUUID()
    );
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.code).toBe('cascade_confirmation_required');
    const confirmCascadeDigest = (
      unconfirmed.body.details as { readonly confirmationDigest: string }
    ).confirmationDigest;
    const archiving = await core.call(
      'workspace.archive',
      { workspaceId, confirmCascadeDigest },
      administrator.session,
      randomUUID()
    );
    expect(archiving.status).toBe(409);
    const restoreWhileHeld = await core.call(
      'workspace.backup-restore',
      { workspaceId, backupId: olderBackupId, acknowledgeLostSafety: true },
      administrator.session
    );
    expect(restoreWhileHeld.status).toBe(409);

    // Direct stored-data carryover proof: restoring an older Workspace DB (zero vault_use_records)
    // over a replaced live DB with an open stop_requested_at carries the open wish row over intact.
    const olderDb = new Database(':memory:');
    const liveDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(olderDb, 'workspace');
      applyNativeScopeMigrations(liveDb, 'workspace');
      const liveRow = openBeforeArchive[0]!;
      const fullLiveDb = new Database(activeWorkspaceDbPath(core.dataRoot, workspaceId), {
        readonly: true,
      });
      let fullRow: Record<string, unknown>;
      let workspaceRow: Record<string, unknown>;
      try {
        workspaceRow = fullLiveDb
          .prepare('SELECT * FROM control_workspaces WHERE id = ?')
          .get(workspaceId) as Record<string, unknown>;
        fullRow = fullLiveDb
          .prepare('SELECT * FROM vault_use_records WHERE use_id = ?')
          .get(liveRow.use_id) as Record<string, unknown>;
      } finally {
        fullLiveDb.close();
      }
      const wsCols = Object.keys(workspaceRow);
      const insertWsSql = `INSERT INTO control_workspaces (${wsCols.join(', ')}) VALUES (${wsCols.map(() => '?').join(', ')})`;
      olderDb.prepare(insertWsSql).run(...Object.values(workspaceRow));
      liveDb.prepare(insertWsSql).run(...Object.values(workspaceRow));
      const cols = Object.keys(fullRow);
      liveDb
        .prepare(
          `INSERT INTO vault_use_records (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
        )
        .run(...Object.values(fullRow));

      const olderStore = controlStoreFor(olderDb);
      const liveStore = controlStoreFor(liveDb);
      liveStore.read((replaced) => {
        restoreWorkspaceRecords(vaultCopy, (change) => olderStore.write(change), {
          workspaceId,
          root: core.dataRoot,
          files: new Set(),
          replaced: { tx: replaced, root: core.dataRoot, isReadable: () => true },
          ownerUserId: owner.userId,
          now: new Date().toISOString(),
          restoredBy: { userId: administrator.userId, requestId: randomUUID() },
          interruptedTurnIds: [],
        });
      });

      const carried = olderDb
        .prepare('SELECT use_id, launch_id, stop_requested_at FROM vault_use_records')
        .all() as {
        readonly use_id: string;
        readonly launch_id: string | null;
        readonly stop_requested_at: string | null;
      }[];
      expect(carried).toEqual([
        {
          use_id: liveRow.use_id,
          launch_id: liveRow.launch_id,
          stop_requested_at: liveRow.stop_requested_at,
        },
      ]);
    } finally {
      olderDb.close();
      liveDb.close();
    }

    // Reconnect Host -> holder is proved stopped and open Sandbox reaches 0.
    await host.connect();
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
  }, 180_000);

  // Open-wish delivery refusal: a launch with an open stop_requested_at gets no secret value any more,
  // even for an unrelated still-active credential while its run is still open.
  it('refuses credential delivery to a launch that has an open stop_requested_at wish', async () => {
    const gitPassword = `git-active-${randomUUID()}`;
    const declared: readonly DeclaredSecret[] = [
      {
        id: 'file-cred',
        material: `stop-wish-file-${randomUUID()}`,
        way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
      },
      {
        id: 'active-git',
        material: JSON.stringify({
          username: 'bot',
          password: gitPassword,
        }),
        way: {
          visibility: 'runtime-token',
          consumer: 'credential-helper',
          helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
        },
      },
    ];
    const { core, host, stored } = await openWorkersWithSecrets(seed, declared);
    const fileRefId = stored.get('file-cred')!.referenceId;
    const { workspaceId, owner, administrator } = seed.team;
    const askGit = {
      protocol: 'git',
      operation: 'get',
      attributes: { protocol: 'https', host: 'git.example.test' },
    };

    let workerError: unknown;
    let workerReady = () => {};
    const started = new Promise<void>((resolve) => {
      workerReady = resolve;
    });
    let tryAgain = () => {};
    const askAfterWish = new Promise<void>((resolve) => {
      tryAgain = resolve;
    });
    let firstReply = null as { readonly status: number; readonly text: string } | null;
    let secondReply = null as { readonly status: number; readonly text: string } | null;
    let askedSecond = () => {};
    const gotSecondReply = new Promise<void>((resolve) => {
      askedSecond = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      try {
        await turn.start();
        firstReply = await turn.control('credential-helper', {
          lineage: turn.lineage,
          declarationId: 'active-git',
          request: askGit,
        });
        workerReady();
        await askAfterWish;
        secondReply = await turn.control('credential-helper', {
          lineage: turn.lineage,
          declarationId: 'active-git',
          request: askGit,
        });
        askedSecond();
        await workerInterrupted;
        accepted(await turn.finish());
      } catch (error) {
        workerError = error;
        workerReady();
        askedSecond();
      }
    };

    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    await started;
    if (workerError) throw workerError;
    expect(firstReply?.status, firstReply?.text).toBe(200);

    // Record an open stop_requested_at wish on this launch while the run is still open.
    const wsDb = new Database(activeWorkspaceDbPath(core.dataRoot, workspaceId));
    try {
      const updated = wsDb
        .prepare(
          `UPDATE vault_use_records SET stop_requested_at = ?
           WHERE vault_reference_id = ? AND launch_id = ? AND outcome = 'succeeded'`
        )
        .run(new Date().toISOString(), fileRefId, turn.lineage.launchId);
      expect(updated.changes).toBeGreaterThan(0);
    } finally {
      wsDb.close();
    }
    expect(openStopWishRows(core.dataRoot, workspaceId).length).toBeGreaterThan(0);

    // Asking for the unrelated STILL-ACTIVE git secret on the same launch must be refused without material.
    tryAgain();
    await gotSecondReply;
    if (workerError) throw workerError;
    expect(secondReply!.status).toBe(403);
    expect(JSON.parse(secondReply!.text)).toEqual({
      code: 'credential_helper_unavailable',
      message: 'Credential unavailable.',
    });
    expect(secondReply!.text).not.toContain(gitPassword);

    // Emergency withdrawal then stops the Worker and clears the stop wish cleanly.
    ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: fileRefId },
        administrator.session
      )
    );
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);
  }, 180_000);

  // Binding plan recovery retry and partial-index query plan proof.
  it('keeps stop_requested_at open when binding plan recovery fails once, retries on next pass, and uses the partial index', async () => {
    const secretVal = `binding-retry-${randomUUID()}`;
    const secret = await storeSecret(seed, secretVal, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      running();
      await new Promise(() => {});
    };

    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    await workerStarted;

    const receipts = ok(
      await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items as { planId: string; launchId: string; revocationStatus: string }[];
    const matched = receipts.find(
      (item) => item.launchId === turn.lineage.launchId && item.revocationStatus === 'active'
    );
    expect(matched).toBeDefined();
    const { planId, launchId } = matched!;

    // Simulate crash after stop_requested_at was written and before Core closed plan/receipt.
    await host.disconnect();
    await core.stop();
    const wsDb = new Database(activeWorkspaceDbPath(core.dataRoot, workspaceId));
    try {
      const updated = wsDb
        .prepare(
          `UPDATE vault_use_records SET stop_requested_at = ?
           WHERE plan_id = ? AND launch_id = ? AND outcome = 'succeeded'`
        )
        .run(new Date().toISOString(), planId, launchId);
      expect(updated.changes).toBeGreaterThan(0);

      // Verify both stop-wish queries use the partial index on the real migrated Workspace DB.
      const listPlan = wsDb
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM vault_use_records WHERE stop_requested_at IS NOT NULL ORDER BY used_at ASC, use_id ASC'
        )
        .all() as { detail: string }[];
      expect(
        listPlan.some((row) => row.detail.includes('vault_use_records_open_stop_wish_idx'))
      ).toBe(true);
      const deliveryPlan = wsDb
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM vault_use_records WHERE launch_id = ? AND stop_requested_at IS NOT NULL ORDER BY used_at ASC, use_id ASC'
        )
        .all(launchId) as { detail: string }[];
      expect(
        deliveryPlan.some((row) => row.detail.includes('vault_use_records_open_stop_wish_idx'))
      ).toBe(true);
    } finally {
      wsDb.close();
    }

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    // Install the transient Core vault_injection_plans write fault after startup schema admission
    // and before the Host reconnects and proves the Sandbox stopped.
    const coreDb = new Database(coreDbPath(restarted.dataRoot));
    try {
      coreDb.exec(
        "CREATE TRIGGER block_plan_close BEFORE UPDATE ON vault_injection_plans BEGIN SELECT RAISE(ABORT, 'plan_unwritable'); END"
      );
    } finally {
      coreDb.close();
    }
    await host.connect();
    // Sandbox stops, but because plan close failed, stop_requested_at MUST stay open and plan stays active.
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(openStopWishRows(restarted.dataRoot, workspaceId).length).toBeGreaterThan(0);
    const plansWhileBlocked = ok(
      await restarted.call('vault.injection-plan-list', { workspaceId }, administrator.session)
    ).items as { planId: string; status: string }[];
    expect(plansWhileBlocked.find((item) => item.planId === planId)?.status).toBe('active');

    // Clear the transient fault without restarting Core -> next retry closes plan/receipt and clears wish.
    const coreDb2 = new Database(coreDbPath(restarted.dataRoot));
    try {
      coreDb2.exec('DROP TRIGGER block_plan_close');
    } finally {
      coreDb2.close();
    }

    await expect
      .poll(() => openStopWishRows(restarted.dataRoot, workspaceId).length, PATIENCE)
      .toBe(0);
    const plansAfterRecovery = ok(
      await restarted.call('vault.injection-plan-list', { workspaceId }, administrator.session)
    ).items as { planId: string; status: string }[];
    expect(plansAfterRecovery.find((item) => item.planId === planId)?.status).toBe('revoked');
    const receiptsAfterRecovery = ok(
      await restarted.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items as { planId: string; launchId: string; revocationStatus: string }[];
    expect(
      receiptsAfterRecovery.filter(
        (item) =>
          item.planId === planId && item.launchId === launchId && item.revocationStatus === 'active'
      )
    ).toEqual([]);
  }, 180_000);

  // f82875b8 #1: a failing read of open execution Sandboxes inside the stop-wish watcher loop
  // must never become an unhandled rejection that terminates Core; Core lives and stops the Worker.
  it('survives a failing open-Sandbox read in the stop-wish loop and stops the Worker afterwards', async () => {
    const secret = await storeSecret(seed, `sandbox-read-fault-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interruptSeen = () => {};
    const gotInterrupt = new Promise<void>((resolve) => {
      interruptSeen = resolve;
    });
    let allowFinish = () => {};
    const mayFinish = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interruptSeen();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await mayFinish;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    // Disconnect Host so emergency withdrawal returns immediately with an open wish and arms the watcher.
    await host.disconnect();
    ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(openStopWishRows(core.dataRoot, workspaceId).length).toBeGreaterThan(0);

    // Reconnect Host cleanly first so the watcher is online and actively polling while the Worker holds the Sandbox.
    await host.connect();
    await gotInterrupt;

    // Now break open-Sandbox reads while the watcher loop is active -> listOpenExecutionSandboxesOffMain rejects!
    const nanohostDbPath = join(core.dataRoot, SPLIT_STORAGE_DB_PATHS.nanohost);
    const nhDb = new Database(nanohostDbPath);
    try {
      nhDb.pragma('busy_timeout = 5000');
      nhDb.exec('ALTER TABLE sandbox_runtime_records RENAME TO sandbox_runtime_records_fault');
    } finally {
      nhDb.close();
    }

    try {
      // Wait longer than the initial 1s backoff pause so at least one watcher pass hits the failing read.
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      // Core must still be alive and responsive after the failing watcher pass.
      expect((await core.call('vault.status', {}, administrator.session)).status).toBe(200);
    } finally {
      const restoreDb = new Database(nanohostDbPath);
      try {
        restoreDb.pragma('busy_timeout = 5000');
        const exists = restoreDb
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sandbox_runtime_records_fault'"
          )
          .get();
        if (exists) {
          restoreDb.exec(
            'ALTER TABLE sandbox_runtime_records_fault RENAME TO sandbox_runtime_records'
          );
        }
      } finally {
        restoreDb.close();
      }
    }

    // Reconnect the mock Host if the transient nanohost DB fault dropped its bridge, then release
    // the Worker and confirm the surviving watcher finishes stopping and clears the stop wish.
    await host.disconnect().catch(() => {});
    await host.connect();
    allowFinish();
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);
  }, 180_000);

  // f82875b8 #2: a temporarily unreadable Workspace database (both while Core runs and at Core
  // start) must never cause Core to forget its open stop wishes; Core retries and stops the Worker.
  it.each(['while-running', 'at-start'] as const)(
    'keeps retrying and stops the Worker after a Workspace database is unreadable for one pass (%s)',
    async (phase) => {
      const secret = await storeSecret(seed, `ws-unread-${phase}-${randomUUID()}`, 'runtime-file');
      const { core, host } = await openWorkersWithSecret(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;

      let running = () => {};
      const workerStarted = new Promise<void>((resolve) => {
        running = resolve;
      });
      let interrupted = () => {};
      const workerInterrupted = new Promise<void>((resolve) => {
        interrupted = resolve;
      });
      host.answer = ({ operation }) => {
        if (operation === 'turn.interrupt') interrupted();
        return undefined;
      };
      host.worker = async (turn) => {
        await turn.start();
        running();
        await workerInterrupted;
        accepted(await turn.finish());
      };

      const task = await startTask(core, workspaceId, owner);
      await workerTurn(host, task);
      await workerStarted;

      await host.disconnect();
      ok(
        await core.call(
          'vault.secret-emergency-revoke',
          { workspaceId, referenceId: secret.referenceId },
          administrator.session
        )
      );
      expect(openStopWishRows(core.dataRoot, workspaceId).length).toBeGreaterThan(0);

      const wsDbPath = activeWorkspaceDbPath(core.dataRoot, workspaceId);
      let activeCore = core;
      if (phase === 'at-start') {
        await core.stop();
      }

      const breakDb = new Database(wsDbPath);
      try {
        breakDb.pragma('busy_timeout = 5000');
        breakDb.exec('ALTER TABLE vault_use_records RENAME TO vault_use_records_fault');
      } finally {
        breakDb.close();
      }

      try {
        if (phase === 'at-start') {
          activeCore = await startCore({
            dataRoot: core.dataRoot,
            mode: 'server',
            identified: true,
          });
        }
        await host.connect();
        // Let at least one full unread pass execute while vault_use_records is missing.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      } finally {
        const restoreDb = new Database(wsDbPath);
        try {
          restoreDb.pragma('busy_timeout = 5000');
          const exists = restoreDb
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_use_records_fault'"
            )
            .get();
          if (exists) {
            restoreDb.exec('ALTER TABLE vault_use_records_fault RENAME TO vault_use_records');
          }
        } finally {
          restoreDb.close();
        }
      }

      // Once readable again, Core must still stop the Worker and clear the wish with no new request.
      await expect.poll(() => countOpenSandboxes(activeCore, seed), PATIENCE).toBe(0);
      await expect
        .poll(() => openStopWishRows(activeCore.dataRoot, workspaceId).length, PATIENCE)
        .toBe(0);
    },
    180_000
  );

  // f82875b8 #4: an unrelated damaged Workspace must not suppress the delayed `vault.holders-stopped`
  // Audit event for a Workspace secret whose own database is readable.
  it('writes delayed vault.holders-stopped Audit event even when an unrelated Workspace is damaged', async () => {
    const secret = await storeSecret(seed, `unrelated-ws-audit-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    // Create a second unrelated Workspace and damage its vault_use_records table.
    const otherWs = ok(
      await core.call(
        'workspace.create',
        { name: 'Damaged Unrelated Workspace' },
        administrator.session
      )
    ) as { readonly id: string };
    const otherWsDbPath = activeWorkspaceDbPath(core.dataRoot, otherWs.id);

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await workerInterrupted;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    // Disconnect Host and run emergency withdrawal -> stop wish stays open.
    await host.disconnect();
    ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );

    // Damage the unrelated Workspace right before Host reconnect settles Workspace 1's stop wish.
    const otherDb = new Database(otherWsDbPath);
    try {
      otherDb.pragma('busy_timeout = 5000');
      otherDb.exec('ALTER TABLE vault_use_records RENAME TO vault_use_records_damaged');
    } finally {
      otherDb.close();
    }

    await host.connect();
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);

    // Workspace 1's delayed `vault.holders-stopped` (outcome: succeeded) must still be recorded.
    await expect
      .poll(async () => {
        const audit = ok(
          await core.call('audit.workspace-list', { workspaceId }, administrator.session)
        ).auditEvents as { action: string; outcome: string; summary: string }[];
        return audit.find(
          (event) => event.action === 'vault.holders-stopped' && event.outcome === 'succeeded'
        );
      }, PATIENCE)
      .toMatchObject({
        action: 'vault.holders-stopped',
        outcome: 'succeeded',
        summary: expect.stringContaining('1 stopped, 0 remaining'),
      });
  }, 180_000);

  // a33b1823 #6: a grant allowing both `external-handle` (SSH signing) and `runtime-file` (value
  // delivery) with one Worker of each kind -> preview names ONLY the file Worker, and emergency
  // withdrawal marks and stops ONLY that Worker while leaving the SSH-only Worker running.
  it('marks and stops only the value-holding Worker under a mixed grant allowing SSH signing and file delivery', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pemKey = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const { dataRoot, workspaceId, owner, administrator } = seed.team;
    const root = await copyRoot(dataRoot);
    const setupCore = await startCore({ dataRoot: root, mode: 'server', identified: true });
    const { referenceId } = ok(
      await setupCore.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'mixed-ssh-and-file', material: pemKey },
        administrator.session
      )
    ) as { readonly referenceId: string };
    const { grantId } = ok(
      await setupCore.call(
        'vault.grant-create',
        { workspaceId, referenceId, injectionPath: 'runtime-file' },
        administrator.session
      )
    ) as { readonly grantId: string };
    await setupCore.stop();

    // Widen the single grant to allow both external-handle (SSH signing) and runtime-file.
    const wsDb = new Database(activeWorkspaceDbPath(root, workspaceId));
    try {
      wsDb
        .prepare('UPDATE vault_grants SET allowed_injection_paths = ? WHERE grant_id = ?')
        .run(JSON.stringify(['external-handle', 'runtime-file']), grantId);
    } finally {
      wsDb.close();
    }

    const FILE_AGENT = 'codex-file-mixed';
    const { core, host } = await openWorkers(
      { ...seed, team: { ...seed.team, dataRoot: root } },
      async (place) => {
        const sshAgentPath = join(place, 'config', 'agents', 'codex.agent.jsonc');
        const sshAgent = JSON.parse(await readFile(sshAgentPath, 'utf8'));
        const fileAgent = structuredClone(sshAgent);
        sshAgent.sandbox.credentialDeclarations = [
          {
            id: 'mixed-ssh',
            requirementId: 'mixed-cred',
            required: true,
            visibility: 'external-handle',
            consumer: 'ssh-agent',
            purpose: 'Sign SSH challenges without reading private key bytes.',
          },
        ];
        fileAgent.id = FILE_AGENT;
        fileAgent.displayName = 'Codex File Mixed';
        fileAgent.sandbox.credentialDeclarations = [
          {
            id: 'mixed-file',
            requirementId: 'mixed-cred',
            required: true,
            visibility: 'runtime-file',
            targetPath: SECRET_FILE,
            purpose: 'Write key file into Sandbox.',
          },
        ];
        await writeFile(sshAgentPath, JSON.stringify(sshAgent));
        await writeFile(
          join(place, 'config', 'agents', `${FILE_AGENT}.agent.jsonc`),
          JSON.stringify(fileAgent)
        );
        const wsConfigPath = join(place, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
        const wsConfig = JSON.parse(await readFile(wsConfigPath, 'utf8'));
        wsConfig.workspace.agents = [
          {
            agentId: WORKER_AGENT,
            credentialBindings: [{ requirementId: 'mixed-cred', vaultGrantId: grantId }],
          },
          {
            agentId: FILE_AGENT,
            credentialBindings: [{ requirementId: 'mixed-cred', vaultGrantId: grantId }],
          },
        ];
        await writeFile(wsConfigPath, JSON.stringify(wsConfig));
      }
    );

    await host.disconnect();
    host.capacity = 2;
    await host.connect();

    let sshWorkerReady = () => {};
    const gotSshUse = new Promise<void>((resolve) => {
      sshWorkerReady = resolve;
    });
    let fileWorkerReady = () => {};
    const gotFileUse = new Promise<void>((resolve) => {
      fileWorkerReady = resolve;
    });
    let finishSshWorker = () => {};
    const letSshEnd = new Promise<void>((resolve) => {
      finishSshWorker = resolve;
    });
    const interruptedByTurn = new Map<string, () => void>();
    let sshWorkerInterrupted = false;
    host.answer = ({ operation, body }) => {
      if (operation === 'turn.interrupt' && typeof body.turnId === 'string') {
        interruptedByTurn.get(body.turnId)?.();
      }
      return undefined;
    };

    const sshThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'SSH Mixed', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    const fileThread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'File Mixed', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    let sshTurnId = '';
    host.worker = async (turn) => {
      await turn.start();
      if (turn.lineage.turnId === sshTurnId) {
        const reply = await turn.control('credential-helper', {
          lineage: turn.lineage,
          declarationId: 'mixed-ssh',
          request: { protocol: 'ssh-agent', operation: 'identities' },
        });
        expect(reply.status, reply.text).toBe(200);
        sshWorkerReady();
        interruptedByTurn.set(turn.lineage.turnId, () => {
          sshWorkerInterrupted = true;
          finishSshWorker();
        });
        await letSshEnd;
        accepted(await turn.finish());
        return;
      }
      fileWorkerReady();
      await new Promise<void>((resolve) => interruptedByTurn.set(turn.lineage.turnId, resolve));
      accepted(await turn.finish());
    };

    const sshStart = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: sshThread, input: 'Use SSH signing.', agentId: WORKER_AGENT },
        owner.session
      )
    );
    sshTurnId = sshStart.turn.id as string;
    await workerTurn(host, { workspaceId, threadId: sshThread, turnId: sshTurnId });
    await gotSshUse;

    const fileStart = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: fileThread, input: 'Use key file.', agentId: FILE_AGENT },
        owner.session
      )
    );
    const fileTurnId = fileStart.turn.id as string;
    await workerTurn(host, { workspaceId, threadId: fileThread, turnId: fileTurnId });
    await gotFileUse;

    // Preview must name ONLY the file Worker in workersWithValue and the SSH Worker in workersUsingThroughOpenKit.
    const preview = ok(
      await core.call(
        'vault.withdrawal-preview',
        { workspaceId, referenceId },
        administrator.session
      )
    );
    expect(preview.workersWithValue).toEqual({
      turns: [{ threadId: fileThread, turnId: fileTurnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(preview.workersUsingThroughOpenKit).toEqual({
      turns: [{ threadId: sshThread, turnId: sshTurnId }],
      hiddenCount: 0,
      complete: true,
    });

    // Emergency withdrawal must stop ONLY the file Worker and leave the SSH-only Worker running.
    const emergency = ok(
      await core.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId },
        administrator.session
      )
    );
    expect(emergency.stoppedTurns).toEqual({
      turns: [{ threadId: fileThread, turnId: fileTurnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(emergency.stillMayHave).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });
    expect(sshWorkerInterrupted).toBe(false);
    expect(await countOpenSandboxes(core, seed)).toBe(1);

    // Let the SSH-only Worker complete normally.
    finishSshWorker();
    expect(
      await endOfTask(core, host, { workspaceId, threadId: sshThread, turnId: sshTurnId }, owner)
    ).toMatchObject({ status: 'completed' });
  }, 180_000);

  // RDQ #7: in vault.binding-revoke, once Workspace DB commits stop_requested_at, a failure of the
  // subsequent Core plan/receipt write must still stop the Worker and retry closing the plan and
  // active receipts in the same Core process without restart or a second request.
  it('stops the Worker and retries closing plan and receipts in the same Core when binding-revoke fails after marking the wish', async () => {
    const secretVal = `binding-second-write-fail-${randomUUID()}`;
    const secret = await storeSecret(seed, secretVal, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await workerInterrupted;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    const receiptsBefore = ok(
      await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items as { planId: string; launchId: string; receiptId: string; revocationStatus: string }[];
    const activeReceipt = receiptsBefore.find((item) => item.revocationStatus === 'active');
    expect(activeReceipt).toBeDefined();
    const { planId, launchId, receiptId } = activeReceipt!;

    // Block Core plan/receipt revocation write AFTER Workspace stop_requested_at succeeds.
    const dbPath = coreDbPath(core.dataRoot);
    const blockCore = new Database(dbPath);
    try {
      blockCore.pragma('busy_timeout = 5000');
      blockCore.exec(
        "CREATE TRIGGER block_binding_plan_close BEFORE UPDATE ON vault_injection_plans BEGIN SELECT RAISE(ABORT, 'core_plan_write_blocked'); END"
      );
    } finally {
      blockCore.close();
    }

    try {
      const requestId = randomUUID();
      const revoked = await core.call(
        'vault.binding-revoke',
        {
          workspaceId,
          bindingThreadId: task.threadId,
          planId,
          expectedReceiptId: receiptId,
          requestId,
        },
        administrator.session,
        requestId
      );
      expect(revoked.status).toBe(409);
      expect(revoked.body).toMatchObject({ code: 'recovery_required' });
      // Even though the Core plan write failed, the Worker MUST already be stopped!
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    } finally {
      const unblockCore = new Database(dbPath);
      try {
        unblockCore.pragma('busy_timeout = 5000');
        unblockCore.exec('DROP TRIGGER IF EXISTS block_binding_plan_close');
      } finally {
        unblockCore.close();
      }
    }

    // Without restarting Core or sending another request, the same Core watcher closes plan & receipts and clears the wish.
    await expect
      .poll(async () => {
        const plans = ok(
          await core.call('vault.injection-plan-list', { workspaceId }, administrator.session)
        ).items as { planId: string; status: string }[];
        return plans.find((item) => item.planId === planId)?.status;
      }, PATIENCE)
      .toBe('revoked');
    await expect
      .poll(async () => {
        const receipts = ok(
          await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
        ).items as { planId: string; launchId: string; revocationStatus: string }[];
        return receipts.filter(
          (item) =>
            item.planId === planId &&
            item.launchId === launchId &&
            item.revocationStatus === 'active'
        ).length;
      }, PATIENCE)
      .toBe(0);
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);
  }, 180_000);

  // A-VLT-13: when both combined withdrawal+stop-request writes fail on vault_use_records
  // with the Host away and Core falls back to storing the withdrawal alone, the running Core keeps
  // the open launch, stores stop_requested_at automatically as soon as storage is healthy again,
  // and stops the Worker when the Host returns — without a second request from the person.
  it('stores the missing stop request once storage recovers and stops the Worker on Host return after fallback emergency commit', async () => {
    const secretVal = `fallback-same-core-${randomUUID()}`;
    const secret = await storeSecret(seed, secretVal, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await workerInterrupted;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    // Disconnect Host and block both combined stop-wish write attempts on vault_use_records.
    await host.disconnect();
    const wsDbPath = activeWorkspaceDbPath(core.dataRoot, workspaceId);
    const blockDb = new Database(wsDbPath);
    try {
      blockDb.pragma('busy_timeout = 5000');
      blockDb.exec(
        "CREATE TRIGGER block_fallback_wish BEFORE UPDATE ON vault_use_records BEGIN SELECT RAISE(ABORT, 'wish_write_blocked'); END"
      );
    } finally {
      blockDb.close();
    }

    try {
      const emergency = ok(
        await core.call(
          'vault.secret-emergency-revoke',
          { workspaceId, referenceId: secret.referenceId },
          administrator.session
        )
      );
      expect(emergency.status).toBe('revoked');
      expect(emergency.stillMayHave.complete).toBe(false);
      expect(emergency.stillMayHave.turns).toEqual([
        { threadId: task.threadId, turnId: task.turnId },
      ]);
      expect(openStopWishRows(core.dataRoot, workspaceId)).toEqual([]);
    } finally {
      const unblockDb = new Database(wsDbPath);
      try {
        unblockDb.pragma('busy_timeout = 5000');
        unblockDb.exec('DROP TRIGGER IF EXISTS block_fallback_wish');
      } finally {
        unblockDb.close();
      }
    }

    // With storage healthy again and Host still away, the existing watcher backfills stop_requested_at by itself.
    await expect
      .poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE)
      .toBeGreaterThan(0);

    // Reconnect Host with no second request: Core stops the Worker and clears the stop wish.
    await host.connect();
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);
  }, 180_000);

  // A-VLT-13: when Core stops immediately after a fallback emergency commit without
  // stop_requested_at and starts healthy with the Host away, the Sandbox ends automatically when
  // the Host returns — both for an active Worker and for a launch held after its final status
  // and before session.close (which stays unstopped until release proof).
  it.each(['active-worker', 'held-after-final-status'] as const)(
    'ends the Sandbox on Host return after crash directly following fallback commit (%s)',
    async (phase) => {
      const secretVal = `fallback-restart-${phase}-${randomUUID()}`;
      const secret = await storeSecret(seed, secretVal, 'runtime-file');
      const { core, host } = await openWorkersWithSecret(seed, secret);
      const { workspaceId, owner, administrator } = seed.team;

      let running = () => {};
      const workerStarted = new Promise<void>((resolve) => {
        running = resolve;
      });
      let interrupted = () => {};
      const workerInterrupted = new Promise<void>((resolve) => {
        interrupted = resolve;
      });
      let collectSeen = () => {};
      const gotCollect = new Promise<void>((resolve) => {
        collectSeen = resolve;
      });
      let releaseCollect = () => {};
      const mayReleaseCollect = new Promise<void>((resolve) => {
        releaseCollect = resolve;
      });
      let holdCollect = phase === 'held-after-final-status';
      host.answer = ({ operation }) => {
        if (operation === 'turn.interrupt') interrupted();
        return undefined;
      };
      host.beforeChecks = async (mode) => {
        if (mode === 'capture' && holdCollect) {
          collectSeen();
          await mayReleaseCollect;
          throw new Error('Host disconnected while holding collection before session close.');
        }
      };
      host.worker = async (turn) => {
        await turn.start();
        running();
        if (phase === 'held-after-final-status') {
          host.leave(turn, CLEAN);
          accepted(await turn.finish());
          return;
        }
        await workerInterrupted;
        accepted(await turn.finish());
      };

      try {
        const task = await startTask(core, workspaceId, owner);
        await workerTurn(host, task);
        await workerStarted;
        if (phase === 'held-after-final-status') {
          await gotCollect;
          // Confirm the Sandbox is held open after final status (not yet closed or stopping).
          const nhDbPath = join(core.dataRoot, SPLIT_STORAGE_DB_PATHS.nanohost);
          const db = new Database(nhDbPath, { readonly: true });
          try {
            const row = db
              .prepare(
                "SELECT lifecycle_state FROM sandbox_runtime_records WHERE lifecycle_state = 'open' LIMIT 1"
              )
              .get() as { readonly lifecycle_state: string } | undefined;
            expect(row?.lifecycle_state).toBe('open');
          } finally {
            db.close();
          }
        }

        // Disconnect Host while collection is held, unblocking beforeChecks to fail without delivering files.
        const disconnecting = host.disconnect();
        releaseCollect();
        await disconnecting;
        holdCollect = false;

        const wsDbPath = activeWorkspaceDbPath(core.dataRoot, workspaceId);
        const blockDb = new Database(wsDbPath);
        try {
          blockDb.pragma('busy_timeout = 5000');
          blockDb.exec(
            "CREATE TRIGGER block_fallback_restart_wish BEFORE UPDATE ON vault_use_records BEGIN SELECT RAISE(ABORT, 'wish_write_blocked'); END"
          );
        } finally {
          blockDb.close();
        }

        try {
          const emergency = ok(
            await core.call(
              'vault.secret-emergency-revoke',
              { workspaceId, referenceId: secret.referenceId },
              administrator.session
            )
          );
          expect(emergency.status).toBe('revoked');
          expect(emergency.stillMayHave.turns).toEqual([
            { threadId: task.threadId, turnId: task.turnId },
          ]);
          expect(openStopWishRows(core.dataRoot, workspaceId)).toEqual([]);
          await core.stop();
        } finally {
          const unblockDb = new Database(wsDbPath);
          try {
            unblockDb.pragma('busy_timeout = 5000');
            unblockDb.exec('DROP TRIGGER IF EXISTS block_fallback_restart_wish');
          } finally {
            unblockDb.close();
          }
        }

        // Restart Core healthy while Host is still away.
        const restarted = await startCore({
          dataRoot: core.dataRoot,
          mode: 'server',
          identified: true,
        });

        // For a held Sandbox, recover() keeps lifecycle_state='open' for bounded collection,
        // and BEFORE the Host returns and proves physical release it counts as NOT stopped!
        if (phase === 'held-after-final-status') {
          const nhDbPath = join(restarted.dataRoot, SPLIT_STORAGE_DB_PATHS.nanohost);
          const db = new Database(nhDbPath, { readonly: true });
          try {
            const row = db
              .prepare(
                "SELECT lifecycle_state FROM sandbox_runtime_records WHERE lifecycle_state = 'open' LIMIT 1"
              )
              .get() as { readonly lifecycle_state: string } | undefined;
            expect(row?.lifecycle_state).toBe('open');
          } finally {
            db.close();
          }
        }
        expect(await countOpenSandboxes(restarted, seed)).toBe(1);
        const previewBeforeReturn = ok(
          await restarted.call(
            'vault.withdrawal-preview',
            { workspaceId, referenceId: secret.referenceId },
            administrator.session
          )
        );
        expect(previewBeforeReturn.workersWithValue.turns).toEqual([
          { threadId: task.threadId, turnId: task.turnId },
        ]);

        // Reconnect Host with no new request: Sandbox finishes collection and ends to proof.
        await host.connect();
        await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
        const previewAfterProof = ok(
          await restarted.call(
            'vault.withdrawal-preview',
            { workspaceId, referenceId: secret.referenceId },
            administrator.session
          )
        );
        expect(previewAfterProof.workersWithValue).toEqual({
          turns: [],
          hiddenCount: 0,
          complete: true,
        });
      } finally {
        holdCollect = false;
        releaseCollect();
      }
    },
    180_000
  );

  // Archived-Workspace upgrade proof (A-VLT-13): a Workspace archived before migration 0002 is
  // migrated at Core startup so vault.homes.list, the stop-wish watcher, and emergency withdrawal
  // never hit an unread store and return a complete answer.
  it('migrates a Workspace archived before migration 0002 at startup and returns a complete withdrawal answer', async () => {
    const secret = await storeSecret(seed, `archived-ws-upgrade-${randomUUID()}`, 'runtime-file');
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, administrator } = seed.team;

    const archivedWs = ok(
      await core.call(
        'workspace.create',
        { name: 'Archived Before Upgrade Workspace' },
        administrator.session
      )
    ) as { readonly id: string };
    const archivedSecret = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId: archivedWs.id,
          secretKind: 'archived-pre-upgrade-token',
          material: `archived-secret-${randomUUID()}`,
        },
        administrator.session
      )
    ) as { readonly referenceId: string };
    ok(await core.call('workspace.archive', { workspaceId: archivedWs.id }, administrator.session));
    await core.stop();
    await host.disconnect();

    // Rewind the archived Workspace database to pre-0002 (no stop_requested_at, vault_material, or membership_id).
    const archivedDbPath = activeWorkspaceDbPath(core.dataRoot, archivedWs.id);
    const workspaceDrizzleDir = fileURLToPath(new URL('../../drizzle/workspace/', import.meta.url));
    const baselineStatements = readFileSync(join(workspaceDrizzleDir, '0000_baseline.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter(Boolean);
    const guardStatements = readFileSync(
      join(workspaceDrizzleDir, '0001_scope_owner_guards_and_drop_unused.sql'),
      'utf8'
    )
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => /\bON\s+`vault_use_records`/i.test(statement));
    const rewindDb = new Database(archivedDbPath);
    try {
      rewindDb.pragma('busy_timeout = 5000');
      rewindDb.pragma('foreign_keys = OFF');
      rewindDb.exec('BEGIN');
      rewindDb.exec('DROP TABLE IF EXISTS `vault_material`');
      rewindDb.exec('DROP INDEX IF EXISTS `vault_use_records_open_stop_wish_idx`');
      for (const tableName of [
        'vault_references',
        'vault_grants',
        'vault_use_records',
        'workspace_members',
      ] as const) {
        const backupName = `__rewind_${tableName}`;
        const oldColumns = (
          rewindDb.prepare(`PRAGMA table_info(\`${tableName}\`)`).all() as Array<{
            readonly name: string;
          }>
        ).map((column) => column.name);
        const createSql = baselineStatements.find((statement) =>
          new RegExp(`CREATE\\s+TABLE\\s+[\\\`"]?${tableName}[\\\`"]?\\s*\\(`, 'i').test(statement)
        )!;
        rewindDb.exec(`ALTER TABLE \`${tableName}\` RENAME TO \`${backupName}\``);
        rewindDb.exec(createSql);
        const newColumns = (
          rewindDb.prepare(`PRAGMA table_info(\`${tableName}\`)`).all() as Array<{
            readonly name: string;
          }>
        ).map((column) => column.name);
        const oldSet = new Set(oldColumns);
        const copyColumns = newColumns.filter(
          (column) => oldSet.has(column) || column === 'backend_kind'
        );
        const selectList = copyColumns
          .map((column) => (oldSet.has(column) ? `\`${column}\`` : `'encrypted-file'`))
          .join(', ');
        const targetList = copyColumns.map((column) => `\`${column}\``).join(', ');
        rewindDb.exec(
          `INSERT INTO \`${tableName}\` (${targetList}) SELECT ${selectList} FROM \`${backupName}\``
        );
        rewindDb.exec(`DROP TABLE \`${backupName}\``);
        for (const followup of baselineStatements.filter((statement) =>
          new RegExp(
            `CREATE\\s+(?:(?:UNIQUE\\s+)?INDEX|TRIGGER)\\s+[^;]*?\\bON\\s+[\\\`"]?${tableName}[\\\`"]?\\b`,
            'i'
          ).test(statement)
        )) {
          rewindDb.exec(followup);
        }
      }
      for (const triggerSql of guardStatements) {
        rewindDb.exec(triggerSql);
      }
      rewindDb.exec('DELETE FROM __drizzle_migrations WHERE created_at >= 1798350000000');
      rewindDb.exec('COMMIT');
      rewindDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      rewindDb.close();
    }

    const beforeCheck = new Database(archivedDbPath, { readonly: true });
    try {
      const cols = beforeCheck.prepare('PRAGMA table_info(`vault_use_records`)').all() as {
        readonly name: string;
      }[];
      expect(cols.some((c) => c.name === 'stop_requested_at')).toBe(false);
    } finally {
      beforeCheck.close();
    }

    // Restart Core: boot preparation migrates the archived Workspace through 0002 before serving.
    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });

    const afterCheck = new Database(archivedDbPath, { readonly: true });
    try {
      const cols = afterCheck.prepare('PRAGMA table_info(`vault_use_records`)').all() as {
        readonly name: string;
      }[];
      expect(cols.some((c) => c.name === 'stop_requested_at')).toBe(true);
    } finally {
      afterCheck.close();
    }

    // Reading uses on the archived Workspace succeeds while still archived.
    const archivedUses = ok(
      await restarted.call('vault.use-list', { workspaceId: archivedWs.id }, administrator.session)
    );
    expect(archivedUses.vaultUseRecords).toEqual([]);

    // Run a Worker in the active Workspace while the pre-0002 Workspace stays archived; emergency
    // withdrawal and the stop-wish watcher scan all Vault homes and complete cleanly.
    let running = () => {};
    const workerStarted = new Promise<void>((resolve) => {
      running = resolve;
    });
    let interrupted = () => {};
    const workerInterrupted = new Promise<void>((resolve) => {
      interrupted = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupted();
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      running();
      await workerInterrupted;
      accepted(await turn.finish());
    };
    await host.connect();
    const task = await startTask(restarted, workspaceId, owner);
    await workerTurn(host, task);
    await workerStarted;

    const preview = ok(
      await restarted.call(
        'vault.withdrawal-preview',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(preview.workersWithValue).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });

    const emergency = ok(
      await restarted.call(
        'vault.secret-emergency-revoke',
        { workspaceId, referenceId: secret.referenceId },
        administrator.session
      )
    );
    expect(emergency.status).toBe('revoked');
    expect(emergency.stoppedTurns).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(emergency.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
    expect(await countOpenSandboxes(restarted, seed)).toBe(0);

    // Unarchiving the migrated Workspace and withdrawing its pre-upgrade secret also completes cleanly.
    ok(
      await restarted.call(
        'workspace.unarchive',
        { workspaceId: archivedWs.id },
        administrator.session
      )
    );
    const archivedEmergency = ok(
      await restarted.call(
        'vault.secret-emergency-revoke',
        { workspaceId: archivedWs.id, referenceId: archivedSecret.referenceId },
        administrator.session
      )
    );
    expect(archivedEmergency.status).toBe('revoked');
    expect(archivedEmergency.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
  }, 180_000);
});
