// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { hashPassword } from 'better-auth/crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  type Person,
  runRestoreCommand,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  configureNewHost,
  endOfTask,
  enrollHost,
  firstRun,
  openBeforeTheHost,
  scheduleWork,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

import { coreDbPath } from './fs-layout.js';

// The stopped fixture issues fresh sign-in credentials without changing the three Users or their authority.
async function renewSignIn(root: string, people: readonly Person[]) {
  const password = randomUUID();
  const hash = await hashPassword(password);
  const db = new Database(coreDbPath(root), { fileMustExist: true });
  try {
    expect(db.prepare('SELECT count(*) FROM account').pluck().get()).toBe(0);
    const issue =
      db.prepare(`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
      VALUES (?, ?, 'credential', ?, ?, ?, ?)`);
    const now = Date.now();
    for (const { userId } of people)
      issue.run(allocateEntityId('acct'), userId, userId, hash, now, now);
  } finally {
    db.close();
  }
  return async (core: Core, person: Person): Promise<Person> => {
    const response = await core.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: person.email, password }),
    });
    expect(response.ok).toBe(true);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    return { ...person, session: { cookie } };
  };
}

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

describe('whole-deployment restore settles captured waiting work and pauses schedules', () => {
  it('replays waiting work on an ordinary restart, but settles queued direct/scheduled Turns and pauses active schedules on deployment restore (--replaces and --replaces none)', async () => {
    // A-STO-32, A-STO-22
    seed.needHost();
    const { core: initialCore, host: controlHost } = await openBeforeTheHost(seed);
    const { workspaceId, owner, member, administrator } = seed.team;

    const directThread = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Direct waiting before backup', visibility: 'workspace' },
        member.session
      )
    ).id as string;
    const scheduledThread = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Scheduled waiting before backup', visibility: 'workspace' },
        member.session
      )
    ).id as string;
    const futureThread = ok(
      await initialCore.call(
        'thread.create',
        { workspaceId, name: 'Future schedule before backup', visibility: 'workspace' },
        member.session
      )
    ).id as string;

    // 1. Queue a direct Worker Turn with no Host connected.
    const directStarted = ok(
      await initialCore.call(
        'turn.start',
        {
          workspaceId,
          threadId: directThread,
          input: 'Captured direct waiting work.',
          agentId: WORKER_AGENT,
        },
        member.session
      )
    );
    const directTask = { workspaceId, threadId: directThread, turnId: directStarted.id as string };

    // 2. Queue an Automation Turn whose due time has arrived while no Host is connected.
    const dueSchedule = await scheduleWork(
      initialCore,
      workspaceId,
      member,
      new Date(Date.now() + 1_000).toISOString(),
      scheduledThread
    );
    const plannedTask = await firstRun(initialCore, workspaceId, owner, dueSchedule);

    // 3. Create an enabled future schedule whose due time is shortly after restore boots.
    const futureDueAt = new Date(Date.now() + 4_000).toISOString();
    const futureSchedule = await scheduleWork(
      initialCore,
      workspaceId,
      member,
      futureDueAt,
      futureThread
    );

    // 4. Take a deployment backup capturing the queued direct Turn, queued Automation Turn, and active schedules.
    const { backupId } = ok(await initialCore.call('backup.create', {}, administrator.session)) as {
      backupId: string;
    };
    const sourceRoot = initialCore.dataRoot;
    const backupRoot = join(`${sourceRoot}.backups`, backupId);
    await initialCore.stop();

    // 5. Control (ordinary restart): starting Core on the un-restored Data Root and connecting the Host
    //    launches and completes both captured waiting Turns once.
    const controlCore = await startCore({ dataRoot: sourceRoot, mode: 'server', identified: true });
    await controlHost.connect();
    expect((await endOfTask(controlCore, controlHost, directTask, owner)).status).toBe('completed');
    expect((await endOfTask(controlCore, controlHost, plannedTask, owner)).status).toBe(
      'completed'
    );
    expect(controlHost.turns.map(({ lineage }) => lineage.turnId)).toEqual(
      expect.arrayContaining([directTask.turnId, plannedTask.turnId])
    );
    expect(controlHost.failure).toBeUndefined();
    await controlHost.disconnect();
    await controlCore.stop();

    // 6. Verify BOTH `--replaces <completed-root>` and `--replaces none` settle captured work & pause schedules.
    for (const mode of ['replaces', 'none'] as const) {
      const targetRoot =
        mode === 'replaces'
          ? await copyRoot(sourceRoot)
          : join(await fixtureRoot(), 'restored-none-work');
      const localBackup = await copyRoot(backupRoot);
      const restoreArgs =
        mode === 'replaces'
          ? ['--backup-root', localBackup, '--data-root', targetRoot]
          : ['--backup-root', localBackup, '--data-root', targetRoot, '--replaces', 'none'];
      const restored = await runRestoreCommand(...restoreArgs);
      expect(restored.code, restored.output).toBe(0);
      const summary = JSON.parse(restored.output) as {
        reconciliation: {
          counts: {
            settledRestoredTurns: number;
            settledSchedulerAttempts: number;
            cancelledSchedulerAdmissions: number;
            pausedAutomations: number;
          };
        };
      };
      expect(summary.reconciliation.counts.settledRestoredTurns).toBeGreaterThanOrEqual(2);
      expect(summary.reconciliation.counts.settledSchedulerAttempts).toBeGreaterThanOrEqual(1);
      expect(summary.reconciliation.counts.cancelledSchedulerAdmissions).toBeGreaterThanOrEqual(2);
      expect(summary.reconciliation.counts.pausedAutomations).toBeGreaterThanOrEqual(2);

      const renewed =
        mode === 'none' ? await renewSignIn(targetRoot, [administrator, owner, member]) : null;
      if (mode === 'none') {
        // Restore administrator authority after A-FLT-74 ended all Tokens so we can enroll a fresh Host.
        const recoveryOutput = join(await fixtureRoot(), 'recover-none-host.json');
        const recoveryExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
        await runOpenKitOperatorCli(
          [
            'admin',
            'recover-access',
            '--data-root',
            targetRoot,
            '--owner-user-id',
            administrator.userId,
            '--expires-at',
            recoveryExpiresAt,
            '--output',
            recoveryOutput,
            '--confirm',
            `issue-server-admin-token:${administrator.userId}:${recoveryExpiresAt}`,
          ],
          { write: () => undefined }
        );
      }

      // Boot restored Core, attach a fresh Host, wait past futureDueAt, and observe ZERO launches.
      const bootCore = await startCore({
        dataRoot: targetRoot,
        mode: 'server',
        identified: true,
      });
      const hostId = `restored-host-${mode}`;
      const { core: restoredCore, host: restoredHost } = await configureNewHost(bootCore, hostId);
      try {
        const adminAfter = renewed
          ? await renewed(restoredCore, administrator)
          : await openSession(restoredCore, 'administrator', 'sign-in');
        const ownerAfter = renewed
          ? await renewed(restoredCore, owner)
          : await openSession(restoredCore, 'owner', 'sign-in');
        const memberAfter = renewed
          ? await renewed(restoredCore, member)
          : await openSession(restoredCore, 'member', 'sign-in');
        const { restore } = ok(
          await restoredCore.call('vault.restore-status', {}, adminAfter.session)
        );
        ok(
          await restoredCore.call(
            'vault.restore-confirm',
            { restoreId: restore.restoreId },
            adminAfter.session
          )
        );
        await enrollHost(restoredCore, adminAfter, 86_400_000, hostId);
        await restoredHost.connect();

        // Captured direct & automation Turns are already settled with restored_from_snapshot.
        for (const task of [directTask, plannedTask]) {
          const turn = ok(
            await restoredCore.call(
              'turn.read',
              { workspaceId: task.workspaceId, threadId: task.threadId, turnId: task.turnId },
              ownerAfter.session
            )
          ) as { status: string; error?: { code?: string } | null };
          expect(turn.status).toBe('failed');
          expect(turn.error?.code).toBe('restored_from_snapshot');
        }

        // Both schedules read as paused with nextScheduledAt: null, and occurrence history is preserved.
        const listed = ok(await restoredCore.call('automation.list', {}, ownerAfter.session)) as {
          items: Array<{ id: string; status: string; nextScheduledAt: string | null }>;
        };
        for (const scheduleId of [dueSchedule.automationId, futureSchedule.automationId]) {
          expect(listed.items).toContainEqual(
            expect.objectContaining({ id: scheduleId, status: 'paused', nextScheduledAt: null })
          );
        }
        const dueHistory = ok(
          await restoredCore.call(
            'automation.history',
            { automationId: dueSchedule.automationId },
            ownerAfter.session
          )
        ) as {
          items: Array<{
            record: { turnId?: string | null; state?: string; publicationIssue?: string | null };
          }>;
        };
        expect(dueHistory.items.length).toBeGreaterThanOrEqual(1);
        expect(dueHistory.items[0]?.record.turnId).toBe(plannedTask.turnId);
        expect(dueHistory.items[0]?.record.state).toBe('expired');
        expect(dueHistory.items[0]?.record.publicationIssue).toBeNull();

        // Wait past futureDueAt (+ scan ticks) and confirm zero launches from the restored snapshot.
        const remainingMs = Math.max(0, Date.parse(futureDueAt) - Date.now()) + 1_500;
        await new Promise((resolve) => setTimeout(resolve, remainingMs));
        expect(restoredHost.turns).toHaveLength(0);
        const futureHistory = ok(
          await restoredCore.call(
            'automation.history',
            { automationId: futureSchedule.automationId },
            ownerAfter.session
          )
        ) as { items: unknown[] };
        expect(futureHistory.items).toHaveLength(0);

        // A fresh new request on the previously-queued direct Thread runs cleanly to completion,
        // proving scheduler claims and live-Thread exclusion were released.
        const freshStarted = ok(
          await restoredCore.call(
            'turn.start',
            {
              workspaceId,
              threadId: directThread,
              input: 'Fresh request after deployment restore.',
              agentId: WORKER_AGENT,
            },
            memberAfter.session
          )
        );
        const freshTask = {
          workspaceId,
          threadId: directThread,
          turnId: freshStarted.id as string,
        };
        expect((await endOfTask(restoredCore, restoredHost, freshTask, ownerAfter)).status).toBe(
          'completed'
        );
        expect(restoredHost.turns.map(({ lineage }) => lineage.turnId)).toEqual([freshTask.turnId]);
        expect(restoredHost.failure).toBeUndefined();
      } finally {
        await restoredHost.disconnect();
        await restoredCore.stop();
      }
    }
  }, 180_000);
});
