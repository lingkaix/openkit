// openkit-test-platform: posix

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readActiveCompiledPolicyInTx } from '../policy/policy-revision-kind.js';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  completeTurn,
  endOfTask,
  holdAnswer,
  openWorkers,
  restart,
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
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  createStagingReadTx,
  listAppliedNativeMigrationIds,
  SPLIT_STORAGE_DB_PATHS,
} from './migrate.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';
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

function activeWorkspaceGeneration(dataRoot: string, workspaceId: string): number {
  const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const row = coreDb
      .prepare('SELECT active_db_generation AS gen FROM workspace_registry WHERE workspace_id = ?')
      .get(workspaceId) as { readonly gen: number } | undefined;
    if (!row) throw new Error(`Workspace ${workspaceId} not found in registry.`);
    return row.gen;
  } finally {
    coreDb.close();
  }
}

function activeWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(
    workspaceLiveDir(dataRoot, workspaceId),
    workspaceId,
    activeWorkspaceGeneration(dataRoot, workspaceId)
  );
}

function openStopWishRows(
  dataRoot: string,
  workspaceId: string
): readonly {
  readonly use_id: string;
  readonly vault_reference_id: string;
  readonly launch_id: string | null;
  readonly stop_requested_at: string;
}[] {
  const wsDb = new Database(activeWorkspaceDbPath(dataRoot, workspaceId), { readonly: true });
  try {
    return wsDb
      .prepare(
        `SELECT use_id, vault_reference_id, launch_id, stop_requested_at
         FROM vault_use_records WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`
      )
      .all() as {
      readonly use_id: string;
      readonly vault_reference_id: string;
      readonly launch_id: string | null;
      readonly stop_requested_at: string;
    }[];
  } finally {
    wsDb.close();
  }
}

describe('durable emergency withdrawal stop wishes', () => {
  // Acceptance #12 (binding-revoke crash recovery, plain and with a file replacement in between):
  // Core stops after stop_requested_at is written in Workspace DB and before Core settles the stop wish.
  it.each(['plain', 'with-replacement'] as const)(
    'stops the Worker and settles the open stop wishes after crash between binding-revoke wish and settlement (%s)',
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

      const initialUses = ok(
        await core.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as {
        useId: string;
        launchId: string | null;
        outcome: string;
        deliveredAt: string | null;
      }[];
      const matchedUse = initialUses.find(
        (item) =>
          item.launchId === turn.lineage.launchId &&
          item.outcome === 'succeeded' &&
          item.deliveredAt !== null
      );
      expect(matchedUse).toBeDefined();
      let activeUseId = matchedUse!.useId;
      const launchId = matchedUse!.launchId!;

      if (variant === 'with-replacement') {
        ok(
          await core.call(
            'vault.secret-rotate',
            { workspaceId, referenceId: secret.referenceId, material: `rotated-${randomUUID()}` },
            administrator.session
          )
        );
        const replaceRequestId = randomUUID();
        const replaced = ok(
          await core.call(
            'vault.binding-replace',
            {
              workspaceId,
              bindingThreadId: task.threadId,
              useId: activeUseId,
              materialVersion: 2,
              requestId: replaceRequestId,
            },
            administrator.session,
            replaceRequestId
          )
        );
        activeUseId = replaced.useId;
      }

      // Simulate crash right after Workspace DB recorded stop_requested_at on the active use.
      await host.disconnect();
      await core.stop();
      const wsDb = new Database(activeWorkspaceDbPath(core.dataRoot, workspaceId));
      try {
        const updated = wsDb
          .prepare(
            `UPDATE vault_use_records SET stop_requested_at = ?
             WHERE use_id = ? AND launch_id = ? AND outcome = 'succeeded'`
          )
          .run(new Date().toISOString(), activeUseId, launchId);
        expect(updated.changes).toBeGreaterThan(0);
      } finally {
        wsDb.close();
      }

      // Restart Core and reconnect Host -> Core stops the Worker, records holder end, and preserves stop_requested_at.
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

      const wsDbAfter = new Database(activeWorkspaceDbPath(restarted.dataRoot, workspaceId), {
        readonly: true,
      });
      try {
        const row = wsDbAfter
          .prepare(
            'SELECT stop_requested_at, holder_ended_at, holder_end_proof FROM vault_use_records WHERE use_id = ?'
          )
          .get(activeUseId) as {
          stop_requested_at: string | null;
          holder_ended_at: string | null;
          holder_end_proof: string | null;
        };
        expect(row.stop_requested_at).not.toBeNull();
        expect(row.holder_ended_at).not.toBeNull();
        expect(row.holder_end_proof).toBe('release');
      } finally {
        wsDbAfter.close();
      }

      // The grant stays active after vault.binding-revoke: the next Worker of the same grant receives the secret.
      host.worker = async (turn) => {
        host.leave(turn, CLEAN);
        await completeTurn(turn);
      };
      const nextTask = await startTask(restarted, workspaceId, owner);
      expect(await endOfTask(restarted, host, nextTask, owner)).toMatchObject({
        status: 'completed',
      });
      const latestUses = ok(
        await restarted.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as {
        launchId: string | null;
        outcome: string;
        deliveredAt: string | null;
      }[];
      expect(
        latestUses.some(
          (item) =>
            item.launchId !== launchId && item.outcome === 'succeeded' && item.deliveredAt !== null
        )
      ).toBe(true);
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

    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const earlier = await reviewedRestore(core, workspaceId, olderBackupId, administrator.session);
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));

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
    const selected = await restorePreview(
      core,
      { workspaceId, backupId: olderBackupId },
      administrator.session
    );
    expect(selected.canRestore).toBe(false);
    expect(selected.blockers).toContainEqual(
      expect.objectContaining({ code: 'workspace_not_archived' })
    );

    expect(
      (await core.call('workspace.backup-restore', earlier, administrator.session)).status
    ).toBe(409);

    // Direct stored-data carryover proof: restoring an older Workspace DB (zero vault_use_records)
    // over a replaced live DB with an open stop_requested_at carries the open wish row over intact.
    const olderDb = new Database(':memory:');
    const liveDb = new Database(':memory:');
    try {
      applyNativeScopeMigrations(olderDb, 'workspace');
      applyNativeScopeMigrations(liveDb, 'workspace');
      const liveRow = openBeforeArchive[0]!;
      const generation = activeWorkspaceGeneration(core.dataRoot, workspaceId);
      const fullLiveDb = new Database(
        workspaceGenerationPath(
          workspaceLiveDir(core.dataRoot, workspaceId),
          workspaceId,
          generation
        ),
        { readonly: true }
      );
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
          liveRoot: core.dataRoot,
          channelsBlocked: false,
          targetGeneration: String(generation + 1),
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

  // Binding recovery retry and partial-index query plan proof.
  it('keeps stop_requested_at open when binding recovery fails once, retries on next pass, and uses the partial index', async () => {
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

    const uses = ok(await core.call('vault.use-list', { workspaceId }, administrator.session))
      .vaultUseRecords as {
      useId: string;
      launchId: string | null;
      outcome: string;
      deliveredAt: string | null;
    }[];
    const matched = uses.find(
      (item) =>
        item.launchId === turn.lineage.launchId &&
        item.outcome === 'succeeded' &&
        item.deliveredAt !== null
    );
    expect(matched).toBeDefined();
    const { useId } = matched!;
    const launchId = matched!.launchId!;

    // Simulate crash right after stop_requested_at was written on vault_use_records.
    await host.disconnect();
    await core.stop();
    const wsDbPath = activeWorkspaceDbPath(core.dataRoot, workspaceId);
    const wsDb = new Database(wsDbPath);
    try {
      const updated = wsDb
        .prepare(
          `UPDATE vault_use_records SET stop_requested_at = ?
           WHERE use_id = ? AND launch_id = ? AND outcome = 'succeeded'`
        )
        .run(new Date().toISOString(), useId, launchId);
      expect(updated.changes).toBeGreaterThan(0);

      // Verify both open stop-wish queries use the partial index on the real migrated Workspace DB.
      const listPlan = wsDb
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM vault_use_records WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL ORDER BY used_at ASC, use_id ASC'
        )
        .all() as { detail: string }[];
      expect(
        listPlan.some((row) => row.detail.includes('vault_use_records_open_stop_wish_idx'))
      ).toBe(true);
      const deliveryPlan = wsDb
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM vault_use_records WHERE launch_id = ? AND stop_requested_at IS NOT NULL AND holder_ended_at IS NULL ORDER BY used_at ASC, use_id ASC'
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
    // Install a transient holder-end write fault on Workspace vault_use_records before Host reconnects.
    const wsDbFault = new Database(activeWorkspaceDbPath(restarted.dataRoot, workspaceId));
    try {
      wsDbFault.exec(
        "CREATE TRIGGER block_holder_end BEFORE UPDATE ON vault_use_records WHEN NEW.holder_ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'holder_end_unwritable'); END"
      );
    } finally {
      wsDbFault.close();
    }
    await host.connect();
    // Sandbox stops, but because holder_ended_at write failed, the open stop wish stays open.
    await expect.poll(() => countOpenSandboxes(restarted, seed), PATIENCE).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(openStopWishRows(restarted.dataRoot, workspaceId).length).toBeGreaterThan(0);

    // Clear the transient fault without restarting Core -> next watcher pass settles holder_ended_at.
    const wsDbFix = new Database(activeWorkspaceDbPath(restarted.dataRoot, workspaceId));
    try {
      wsDbFix.exec('DROP TRIGGER block_holder_end');
    } finally {
      wsDbFix.close();
    }

    await expect
      .poll(() => openStopWishRows(restarted.dataRoot, workspaceId).length, PATIENCE)
      .toBe(0);
    const usesAfterRecovery = ok(
      await restarted.call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords as {
      useId: string;
      holderEndedAt: string | null;
      holderEndProof: string | null;
    }[];
    expect(usesAfterRecovery.find((item) => item.useId === useId)).toMatchObject({
      holderEndedAt: expect.any(String),
      holderEndProof: 'release',
    });
  }, 180_000);

  // A-VLT-13, A-VLT-22. One stop can complete more than one withdrawal.
  it.each(['plain', 'unreadable unrelated Workspace'])(
    'records each withdrawal once when two secrets share one Worker and the first Audit write fails (%s)',
    async (variant) => {
      const { workspaceId, owner, administrator } = seed.team;
      const { core, host, stored } = await openWorkersWithSecrets(seed, [
        {
          id: 'first-file',
          material: randomUUID(),
          way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
        },
        {
          id: 'second-file',
          material: randomUUID(),
          way: { visibility: 'runtime-file', targetPath: SECRET_FILE + '-second' },
        },
      ]);
      const first = stored.get('first-file')!.referenceId;
      const second = stored.get('second-file')!.referenceId;
      const other =
        variant === 'plain'
          ? undefined
          : ok(await core.call('workspace.create', { name: 'Unrelated' }, administrator.session))
              .id;
      const withdraw = (server: typeof core, referenceId: string) =>
        server
          .call(
            'vault.secret-emergency-revoke',
            { workspaceId, referenceId },
            administrator.session
          )
          .then(ok);
      async function audit(server: typeof core) {
        const events = ok(
          await server.call(
            'audit.workspace-list',
            { workspaceId, limit: 100 },
            administrator.session
          )
        ).auditEvents as {
          action: string;
          resource: string;
          outcome: string;
        }[];
        const count = (
          referenceId: string,
          outcome = 'succeeded',
          action = 'vault.holders-stopped'
        ) =>
          events.filter(
            (event) =>
              event.action === action &&
              event.resource === `vault-reference:${referenceId}` &&
              event.outcome === outcome
          ).length;
        return {
          first: count(first),
          second: count(second),
          unknown: count(first, 'unknown'),
          secondStored: count(second, 'succeeded', 'vault.secret-emergency-revoke'),
        };
      }

      const started = Promise.withResolvers<void>();
      const interrupted = Promise.withResolvers<void>();
      host.worker = async (turn) => {
        await turn.start();
        started.resolve();
        await interrupted.promise;
        accepted(await turn.finish(CANCELLED));
      };
      const task = await startTask(core, workspaceId, owner);
      await workerTurn(host, task);
      await started.promise;
      const holder = {
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      };
      await host.disconnect();
      expect((await withdraw(core, first)).stillMayHave).toEqual(holder);
      expect(await audit(core)).toMatchObject({ unknown: 1, first: 0, second: 0 });

      const path = activeWorkspaceDbPath(core.dataRoot, workspaceId);
      const db = new Database(path);
      try {
        db.exec(`CREATE TRIGGER refuse_first_success BEFORE INSERT ON audit_events
          WHEN NEW.action = 'vault.holders-stopped' AND NEW.outcome = 'succeeded'
            AND NEW.resource = 'vault-reference:${first}'
          BEGIN SELECT RAISE(ABORT, 'first_withdrawal_audit_unavailable'); END`); // write-time-exception: Refuse only the first withdrawal's success.
      } finally {
        db.close();
      }

      const stop = holdAnswer(host, 'turn.interrupt');
      await host.connect();
      await stop.asked;
      const pending = withdraw(core, second);
      try {
        await expect.poll(async () => (await audit(core)).secondStored, PATIENCE).toBe(1);
      } finally {
        stop.letGo();
        interrupted.resolve();
      }
      expect((await pending).stoppedTurns).toEqual(holder);
      expect(await audit(core)).toMatchObject({ first: 0, second: 1 });
      await host.disconnect();
      await core.stop();

      const repair = new Database(path);
      try {
        repair.exec('DROP TRIGGER refuse_first_success'); // write-time-exception: Restore Audit writes before recovery.
      } finally {
        repair.close();
      }
      if (other) {
        const damaged = new Database(activeWorkspaceDbPath(core.dataRoot, other));
        try {
          damaged.exec('ALTER TABLE vault_use_records RENAME TO vault_use_records_damaged'); // write-time-exception: Only an unrelated Workspace is unreadable.
        } finally {
          damaged.close();
        }
      }

      const recovered = await restart(core);
      await expect.poll(() => audit(recovered), PATIENCE).toMatchObject({ first: 1, second: 1 });
      expect(core.output().includes('vault.stop_wish_clear_failed')).toBe(true);
      await withdraw(recovered, first);
      await withdraw(recovered, second);
      expect(await audit(recovered)).toMatchObject({ first: 1, second: 1 });
      await recovered.stop();
      const again = await restart(recovered);
      expect(await audit(again)).toMatchObject({ first: 1, second: 1 });
    },
    180_000
  );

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
    const FILE_AGENT = 'codex-file-mixed';
    const sshAgentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    };
    const fileAgentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: FILE_AGENT,
    };
    const currentSshAgent = await readStandingConfig(setupCore, administrator.session, sshAgentKey);
    const sshAgentDoc = structuredClone(currentSshAgent.document);
    const fileAgentDoc = structuredClone(currentSshAgent.document);
    sshAgentDoc.sandbox = {
      ...sshAgentDoc.sandbox,
      credentialDeclarations: [
        {
          id: 'mixed-ssh',
          requirementId: 'mixed-cred',
          required: true,
          visibility: 'external-handle',
          consumer: 'ssh-agent',
          purpose: 'Sign SSH challenges without reading private key bytes.',
        },
      ],
    };
    fileAgentDoc.id = FILE_AGENT;
    fileAgentDoc.displayName = 'Codex File Mixed';
    fileAgentDoc.sandbox = {
      ...fileAgentDoc.sandbox,
      credentialDeclarations: [
        {
          id: 'mixed-file',
          requirementId: 'mixed-cred',
          required: true,
          visibility: 'runtime-file',
          targetPath: SECRET_FILE,
          purpose: 'Write key file into Sandbox.',
        },
      ],
    };
    await applyStandingConfig(
      setupCore,
      administrator.session,
      sshAgentKey,
      sshAgentDoc,
      currentSshAgent,
      'Declare external-handle SSH credential on Worker agent for mixed grant test.'
    );
    const currentFileAgent = await readStandingConfig(
      setupCore,
      administrator.session,
      fileAgentKey
    );
    await applyStandingConfig(
      setupCore,
      administrator.session,
      fileAgentKey,
      fileAgentDoc,
      currentFileAgent,
      'Create runtime-file Worker agent for mixed grant test.'
    );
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

    const { core, host } = await openWorkers({ ...seed, team: { ...seed.team, dataRoot: root } });
    const wsSettingsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const currentWsSettings = await readStandingConfig(core, administrator.session, wsSettingsKey);
    await applyStandingConfig(
      core,
      administrator.session,
      wsSettingsKey,
      {
        ...currentWsSettings.document,
        agents: [
          {
            agentId: WORKER_AGENT,
            credentialBindings: [{ requirementId: 'mixed-cred', vaultGrantId: grantId }],
          },
          {
            agentId: FILE_AGENT,
            credentialBindings: [{ requirementId: 'mixed-cred', vaultGrantId: grantId }],
          },
        ],
      },
      currentWsSettings,
      'Bind SSH-handle and runtime-file agents to the widened mixed grant.'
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
  // subsequent Core write must still stop the Worker and retry settling the stop wishes in the same Core process without restart or a second request.
  it('stops the Worker and retries settling the stop wishes in the same Core when binding-revoke fails after marking the wish', async () => {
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

    const usesBefore = ok(await core.call('vault.use-list', { workspaceId }, administrator.session))
      .vaultUseRecords as {
      useId: string;
      launchId: string | null;
      outcome: string;
      deliveredAt: string | null;
    }[];
    const activeUse = usesBefore.find(
      (item) => item.outcome === 'succeeded' && item.deliveredAt !== null
    );
    expect(activeUse).toBeDefined();
    const { useId } = activeUse!;

    // Block holder_ended_at recording in Workspace DB while vault.binding-revoke marks stop_requested_at and stops the Worker.
    const wsDbPath = activeWorkspaceDbPath(core.dataRoot, workspaceId);
    const blockWs = new Database(wsDbPath);
    try {
      blockWs.pragma('busy_timeout = 5000');
      blockWs.exec(
        "CREATE TRIGGER block_binding_holder_end BEFORE UPDATE ON vault_use_records WHEN NEW.holder_ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'holder_end_write_blocked'); END"
      );
    } finally {
      blockWs.close();
    }

    try {
      const requestId = randomUUID();
      const revoked = ok(
        await core.call(
          'vault.binding-revoke',
          {
            workspaceId,
            bindingThreadId: task.threadId,
            useId,
            requestId,
          },
          administrator.session,
          requestId
        )
      );
      expect(revoked).toMatchObject({ useId, state: 'removed' });
      // Even though holder_ended_at failed once, the Worker is stopped and the stop wish stays open until settled.
      await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
      expect(openStopWishRows(core.dataRoot, workspaceId).length).toBeGreaterThan(0);
    } finally {
      const unblockWs = new Database(wsDbPath);
      try {
        unblockWs.pragma('busy_timeout = 5000');
        unblockWs.exec('DROP TRIGGER IF EXISTS block_binding_holder_end');
      } finally {
        unblockWs.close();
      }
    }

    // Without restarting Core or sending another request, the same Core watcher settles holder_ended_at and preserves stop_requested_at.
    await expect.poll(() => openStopWishRows(core.dataRoot, workspaceId).length, PATIENCE).toBe(0);
    const usesAfter = ok(await core.call('vault.use-list', { workspaceId }, administrator.session))
      .vaultUseRecords as {
      useId: string;
      holderEndedAt: string | null;
      holderEndProof: string | null;
    }[];
    expect(usesAfter.find((item) => item.useId === useId)).toMatchObject({
      holderEndedAt: expect.any(String),
      holderEndProof: 'release',
    });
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

  // Archived-Workspace upgrade proof (A-VLT-13): an archived Workspace is migrated at Core startup
  // so vault.homes.list, the stop-wish watcher, and emergency withdrawal never hit an unread store
  // and return a complete answer.
  it('migrates an archived Workspace at startup and returns a complete withdrawal answer', async () => {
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

    // Keep the original owner, Policy and Vault while startup applies Workspace 0015.
    const archivedDbPath = activeWorkspaceDbPath(core.dataRoot, archivedWs.id);
    const archivedState = () => {
      const db = new Database(archivedDbPath, { fileMustExist: true, readonly: true });
      try {
        const tx = createStagingReadTx(db);
        expect(
          tx.get(
            'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
            archivedWs.id,
            administrator.userId
          )
        ).toEqual({ status: 'active' });
        const policy = readActiveCompiledPolicyInTx(tx, {
          kind: 'workspace',
          workspaceId: archivedWs.id,
        });
        const columns = db
          .prepare("SELECT name FROM pragma_table_info('capability_calls')")
          .pluck()
          .all();
        expect(
          db.prepare("SELECT name FROM pragma_table_info('vault_use_records')").pluck().all()
        ).toContain('stop_requested_at');
        return {
          migrations: listAppliedNativeMigrationIds(db, 'workspace'),
          head: policy.headRevisionId,
          digest: policy.revision.contentDigest,
          step: columns.includes('step_ordinal'),
          input: columns.includes('invocation_input_hash'),
          indexed: db
            .prepare("SELECT name FROM pragma_index_list('capability_calls')")
            .pluck()
            .all()
            .includes('capability_calls_turn_step_idx'),
        };
      } finally {
        db.close();
      }
    };
    const original = archivedState();
    expect(original.migrations[14]).toBe('workspace_0014_s2_runtime_config_spine');
    expect(original.migrations[15]).toBe('workspace_0015_administration_tool_invocation');
    expect(original).toMatchObject({ step: true, input: true, indexed: true });
    rewindSqliteDatabaseToMigration(archivedDbPath, {
      scope: 'workspace',
      throughTag: '0014_s2_runtime_config_spine',
    });
    expect(archivedState()).toEqual({
      ...original,
      migrations: original.migrations.slice(0, 15),
      step: false,
      input: false,
      indexed: false,
    });

    const restarted = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });

    expect(archivedState()).toEqual(original);

    // Reading uses on the archived Workspace succeeds while still archived.
    const archivedUses = ok(
      await restarted.call('vault.use-list', { workspaceId: archivedWs.id }, administrator.session)
    );
    expect(archivedUses.vaultUseRecords).toEqual([]);

    // Run a Worker in the active Workspace while the migrated Workspace stays archived; emergency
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
