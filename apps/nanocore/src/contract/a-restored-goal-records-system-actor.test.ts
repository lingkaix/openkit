// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  type Reply,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { type CoordinatorView, dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { seedWorkers } from '../test-support/outside-host.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const BUSY = ['workspace_frozen', 'capacity-exceeded'];

interface AuditRow {
  readonly action: string;
  readonly category?: string;
  readonly resource: string | null;
  readonly actor?: {
    readonly kind: string;
    readonly id: string;
    readonly responsibleUserId?: string | null;
  };
}

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  provider = await startModelProvider(() => ({ text: 'Acknowledged.' }));
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(setupCore, team.administrator.session, provider);
  await setupCore.stop();
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller,
  requestId = randomUUID()
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function listWorkspaceAudit(
  core: Core,
  workspaceId: string,
  person: Person
): Promise<AuditRow[]> {
  const events: AuditRow[] = [];
  let cursor: string | undefined;
  do {
    const { auditEvents, nextCursor } = ok(
      await call(
        core,
        'audit.workspace-list',
        { workspaceId, limit: 200, ...(cursor === undefined ? {} : { cursor }) },
        person.session
      )
    );
    events.push(...(auditEvents as AuditRow[]));
    cursor = (nextCursor as string | null) ?? undefined;
  } while (cursor);
  return events;
}

it('ends open Goals with the closed openkit-restore system actor on offline whole-deployment restore, preserves human attribution on single-Workspace restore and archive, records one Gate ending, and replays no work across restarts', async () => {
  // A-STO-32, A-POL-77, A-EVO-17
  const { workspaceId, owner, administrator } = team;
  const sourceCore = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

  // 1. Open Goal that will be paused (Blocked) for single-Workspace backup-capture (idle-cut requires no pending Gate).
  const pausedCreated = ok(
    await call(
      sourceCore,
      'goal.create',
      {
        workspaceId,
        intent: 'Publish paused coastal chart',
        completionEvidence: ['Signed chart'],
      },
      owner.session
    )
  );
  const pausedGoal = {
    workspaceId,
    threadId: pausedCreated.goal.threadId as string,
    goalId: pausedCreated.goal.goalId as string,
  };
  await expect
    .poll(
      async () => {
        const view = ok(await call(sourceCore, 'goal.read', pausedGoal, owner.session));
        return view.goal.consideredRevision === view.goal.changeRevision;
      },
      { timeout: 30_000, interval: 100 }
    )
    .toBe(true);
  const pausedRead = ok(await call(sourceCore, 'goal.read', pausedGoal, owner.session));
  ok(
    await call(
      sourceCore,
      'goal.pause',
      {
        ...pausedGoal,
        expectedRevision: pausedRead.goal.changeRevision,
        reason: 'Pause before Workspace backup.',
      },
      owner.session
    )
  );

  // 2. Already-terminal human-cancelled Goal (must stay byte-for-byte untouched across restore).
  const terminalCreated = ok(
    await call(
      sourceCore,
      'goal.create',
      {
        workspaceId,
        intent: 'Retired pre-backup coastal chart',
      },
      owner.session
    )
  );
  const terminalGoal = {
    workspaceId,
    threadId: terminalCreated.goal.threadId as string,
    goalId: terminalCreated.goal.goalId as string,
  };
  let cancelReply = await call(
    sourceCore,
    'goal.cancel',
    {
      ...terminalGoal,
      expectedRevision: terminalCreated.goal.changeRevision,
      reason: 'Superseded before backup.',
    },
    owner.session
  );
  if (
    cancelReply.status === 409 &&
    cancelReply.body?.code === 'cascade_confirmation_required' &&
    typeof cancelReply.body?.details?.confirmationDigest === 'string'
  ) {
    cancelReply = await call(
      sourceCore,
      'goal.cancel',
      {
        ...terminalGoal,
        expectedRevision: terminalCreated.goal.changeRevision,
        reason: 'Superseded before backup.',
        confirmCascadeDigest: cancelReply.body.details.confirmationDigest,
      },
      owner.session
    );
  }
  ok(cancelReply);
  await expect
    .poll(
      async () =>
        ok(await call(sourceCore, 'goal.read', terminalGoal, owner.session)).goal.disposition?.kind,
      { timeout: 30_000, interval: 100 }
    )
    .toBe('cancelled');
  const terminalBefore = ok(await call(sourceCore, 'goal.read', terminalGoal, owner.session));
  expect(terminalBefore.goal.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: owner.userId,
    reason: 'Superseded before backup.',
  });

  // 3a. Capture single-Workspace backup while pausedGoal is Blocked (idle cut succeeds).
  const wsBackupId = 'wsbak_01a29bf6-0000-7000-8000-000000000101';
  let wsCaptureReply = await call(
    sourceCore,
    'workspace.backup-capture',
    { workspaceId, backupId: wsBackupId, purpose: 'backup' },
    administrator.session
  );
  if (wsCaptureReply.status === 409) {
    await expect
      .poll(
        async () => {
          wsCaptureReply = await call(
            sourceCore,
            'workspace.backup-capture',
            { workspaceId, backupId: wsBackupId, purpose: 'backup' },
            administrator.session
          );
          return wsCaptureReply.status;
        },
        { timeout: 15_000, interval: 200 }
      )
      .toBe(200);
  }
  expect(ok(wsCaptureReply).disposition).toBe('sealed');

  // 3b. Add an Active open Goal with a selected card and a pending Gate, then capture whole-deployment backup.
  const activeCreated = ok(
    await call(
      sourceCore,
      'goal.create',
      {
        workspaceId,
        intent: 'Publish restored coastal chart',
        completionEvidence: ['Signed chart'],
      },
      owner.session
    )
  );
  const activeGoal = {
    workspaceId,
    threadId: activeCreated.goal.threadId as string,
    goalId: activeCreated.goal.goalId as string,
  };
  ok(
    await call(
      sourceCore,
      'goal.card.create',
      {
        ...activeGoal,
        description: 'Draft soundings table',
        disposition: 'selected',
      },
      owner.session
    )
  );
  const proposed = ok(
    await call(
      sourceCore,
      'goal.change.propose',
      {
        ...activeGoal,
        summary: 'Add tide verification card',
        applyDirectly: false,
        operations: [
          {
            op: 'card.create',
            description: 'Verify tide readings',
            disposition: 'selected',
          },
        ],
      },
      owner.session
    )
  );
  const pendingGate = proposed.requests.find(
    (req: { state: string; operation: string }) =>
      req.state === 'pending' && req.operation === 'goal.change.propose'
  ) as { requestId: string; turnId: string };
  expect(pendingGate).toBeDefined();

  const { backupId: deploymentBackupId } = ok(
    await call(sourceCore, 'backup.create', {}, administrator.session)
  ) as { backupId: string };
  const backupRoot = join(`${sourceCore.dataRoot}.backups`, deploymentBackupId);
  await sourceCore.stop();

  // 4. Whole-deployment offline openkit-restore: succeeds with closed system actor, one Gate ending, and zero replay across two restarts.
  const backupCopy = await copyRoot(backupRoot);
  const restoredRoot = join(dirname(backupCopy), 'restored-deployment');
  const restoreResult = await runRestoreCommand(
    '--backup-root',
    backupCopy,
    '--data-root',
    restoredRoot,
    '--replaces',
    sourceCore.dataRoot
  );
  expect(restoreResult.code, `openkit-restore output: ${restoreResult.output}`).toBe(0);

  const restoredCore1 = await startCore({
    dataRoot: restoredRoot,
    mode: 'server',
    identified: true,
  });
  const restoredOwner1 = await openSession(restoredCore1, 'owner');
  const restoredActive1 = ok(
    await call(restoredCore1, 'goal.read', activeGoal, restoredOwner1.session)
  );
  expect(restoredActive1.goal.stopping ?? null).toBeNull();
  expect(restoredActive1.goal.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actor: {
      kind: 'system',
      id: 'openkit-restore',
      responsibleUserId: null,
    },
  });
  expect(restoredActive1.goal.disposition).not.toHaveProperty('actorId');
  expect(restoredActive1.goal.disposition).not.toHaveProperty('unresolvedIds');
  expect(restoredActive1.requests.filter((r: { state: string }) => r.state === 'pending')).toEqual(
    []
  );

  // Both Active (G3_) and Blocked/paused (G4_) open Goals end Failed with openkit-restore system actor.
  const restoredPaused = ok(
    await call(restoredCore1, 'goal.read', pausedGoal, restoredOwner1.session)
  );
  expect(restoredPaused.goal.stopping ?? null).toBeNull();
  expect(restoredPaused.goal.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actor: {
      kind: 'system',
      id: 'openkit-restore',
      responsibleUserId: null,
    },
  });
  expect(restoredPaused.goal.disposition).not.toHaveProperty('actorId');
  expect(restoredPaused.goal.disposition).not.toHaveProperty('unresolvedIds');

  // Already-terminal Goal stays identical.
  const restoredTerminal = ok(
    await call(restoredCore1, 'goal.read', terminalGoal, restoredOwner1.session)
  );
  expect(restoredTerminal.goal.disposition).toEqual(terminalBefore.goal.disposition);

  // Count ALL gate.invalidate events for the request before checking actor (catches any duplicate invalidation by another actor too).
  const restoredAudit = await listWorkspaceAudit(restoredCore1, workspaceId, restoredOwner1);
  const allGateInvalidations = restoredAudit.filter(
    (ev) => ev.resource === `gate:${pendingGate.requestId}` && ev.action === 'gate.invalidate'
  );
  expect(allGateInvalidations).toHaveLength(1);
  expect(allGateInvalidations[0]?.actor).toMatchObject({
    kind: 'system',
    id: 'openkit-restore',
    responsibleUserId: null,
  });
  expect(allGateInvalidations.some((ev) => ev.actor?.id === 'archive')).toBe(false);

  const turnsAfterFirstStart = ok(
    await call(
      restoredCore1,
      'thread.items',
      { workspaceId, threadId: activeGoal.threadId },
      restoredOwner1.session
    )
  ).items.length;
  await restoredCore1.stop();

  // Second restart on the same restored Data Root launches zero Coordinator or Worker Turns.
  const restoredCore2 = await startCore({
    dataRoot: restoredRoot,
    mode: 'server',
    identified: true,
  });
  const restoredOwner2 = await openSession(restoredCore2, 'owner');
  const restoredActive2 = ok(
    await call(restoredCore2, 'goal.read', activeGoal, restoredOwner2.session)
  );
  expect(restoredActive2.goal.disposition).toEqual(restoredActive1.goal.disposition);
  const turnsAfterSecondStart = ok(
    await call(
      restoredCore2,
      'thread.items',
      { workspaceId, threadId: activeGoal.threadId },
      restoredOwner2.session
    )
  ).items.length;
  expect(turnsAfterSecondStart).toBe(turnsAfterFirstStart);
  await restoredCore2.stop();

  // 5. Single-Workspace backup restore by authenticated administrator attributes failed disposition to administrator.userId (NOT openkit-restore, NOT owner).
  const wsRestoreRoot = await copyRoot(team.dataRoot);
  const wsRestoreCore = await startCore({
    dataRoot: wsRestoreRoot,
    mode: 'server',
    identified: true,
  });
  const wsOwner = await openSession(wsRestoreCore, 'owner');
  const wsAdmin = await openSession(wsRestoreCore, 'administrator');
  // Control: ordinary Workspace archive by owner ends open Goal as human cancelled with owner.userId.
  let archiveReply = await call(
    wsRestoreCore,
    'workspace.archive',
    { workspaceId },
    wsOwner.session
  );
  if (
    archiveReply.status === 409 &&
    archiveReply.body?.code === 'cascade_confirmation_required' &&
    typeof archiveReply.body?.details?.confirmationDigest === 'string'
  ) {
    archiveReply = await call(
      wsRestoreCore,
      'workspace.archive',
      { workspaceId, confirmCascadeDigest: archiveReply.body.details.confirmationDigest },
      wsOwner.session
    );
  }
  expect(ok(archiveReply).state).toBe('archived');
  const archivedActive = ok(await call(wsRestoreCore, 'goal.read', activeGoal, wsOwner.session));
  expect(archivedActive.goal.disposition).toMatchObject({
    kind: 'cancelled',
    actorId: owner.userId,
  });
  expect(archivedActive.goal.disposition).not.toHaveProperty('actor');

  // Now restore the single-Workspace backup as administrator (contains pausedGoal in Blocked state).
  const wsRestoreChoice = await reviewedRestore(
    wsRestoreCore,
    workspaceId,
    wsBackupId,
    wsAdmin.session
  );
  const wsRestored = ok(
    await call(wsRestoreCore, 'workspace.backup-restore', wsRestoreChoice, wsAdmin.session)
  );
  expect(wsRestored).toBeDefined();
  const wsPaused = ok(await call(wsRestoreCore, 'goal.read', pausedGoal, wsOwner.session));
  expect(wsPaused.goal.stopping ?? null).toBeNull();
  expect(wsPaused.goal.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actorId: administrator.userId,
  });
  expect(wsPaused.goal.disposition).not.toHaveProperty('actor');
  expect(wsPaused.goal.disposition).not.toHaveProperty('unresolvedIds');

  const wsTerminal = ok(await call(wsRestoreCore, 'goal.read', terminalGoal, wsOwner.session));
  expect(wsTerminal.goal.disposition).toEqual(terminalBefore.goal.disposition);
  await wsRestoreCore.stop();
}, 180_000);

it('T4: whole-deployment restore of a backup captured with a running Worker preserves staged Execution claims into K6/G6_ Failed with cleanupSummary and no Host IDs, and fails closed without installing when staged NanoHost is missing', async () => {
  const workerProvider = await startModelProvider();
  try {
    const seed = await seedWorkers(workerProvider);
    const oneTask = (view: CoordinatorView) =>
      view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Survey the shoals.')
        : { text: 'Given.' };
    const goal = await openGoal(seed, workerProvider, oneTask);
    const { workspaceId, host } = goal;
    await goal.selectCard('Survey the shoals');
    await goal.worker();
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Given.');

    // Capture a live whole-deployment backup while the Goal Worker is actively running on NanoHost.
    const admin = await openSession(goal.core(), 'administrator');
    const { backupId } = ok(await call(goal.core(), 'backup.create', {}, admin.session)) as {
      backupId: string;
    };
    const backupRoot = join(`${goal.core().dataRoot}.backups`, backupId);
    const sourceRoot = goal.core().dataRoot;
    await host.disconnect();
    await goal.core().stop();

    // Sub-case A: staged NanoHost is present -> openkit-restore finishes K6/G6_ Failed with
    // cleanupSummary, retained historical cleanup_unresolved on the Task, and zero IDs in GoalView.
    const backupCopy = await copyRoot(backupRoot);
    const restoredRoot = join(dirname(backupCopy), 'restored-active-worker');
    const restoreOk = await runRestoreCommand(
      '--backup-root',
      backupCopy,
      '--data-root',
      restoredRoot,
      '--replaces',
      sourceRoot
    );
    expect(restoreOk.code, `openkit-restore output: ${restoreOk.output}`).toBe(0);
    expect(existsSync(restoredRoot)).toBe(true);

    const restoredCore = await startCore({
      dataRoot: restoredRoot,
      mode: 'server',
      identified: true,
    });
    try {
      const restoredOwner = await openSession(restoredCore, 'owner');
      const view = ok(
        await call(
          restoredCore,
          'goal.read',
          { workspaceId, ...goal.address },
          restoredOwner.session
        )
      );
      expect(view.goal.stopping ?? null).toBeNull();
      expect(view.goal.disposition).toMatchObject({
        kind: 'failed',
        reason: 'restored_from_snapshot',
        actor: {
          kind: 'system',
          id: 'openkit-restore',
          responsibleUserId: null,
        },
      });
      expect(view.cleanupSummary).toEqual({
        unconfirmedWorkerCount: 1,
        cleanupStillHeld: true,
      });
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('stand-in-host');
      expect(serialized).not.toContain('sbxi_');
      expect(serialized).not.toContain('sp_');
      expect(serialized).not.toContain('wst_');
      expect(serialized).not.toContain('unresolvedIds');

      // Public administrator cleanup view proves the staged non-stopped Sandbox claim survived restore.
      const restoredAdmin = await openSession(restoredCore, 'administrator');
      const cleanup = ok(
        await call(restoredCore, 'administration.cleanup-read', {}, restoredAdmin.session)
      );
      expect(
        (cleanup.hostCapacity as Array<{ occupiedSlots: number }>)?.some(
          (entry) => entry.occupiedSlots >= 1
        )
      ).toBe(true);
    } finally {
      await restoredCore.stop();
    }

    // Sub-case B: staged NanoHost missing while Core records storage.server-owner:nanohost ->
    // openkit-restore fails closed without installing targetRoot.
    const damagedBackup = await copyRoot(backupRoot);
    const stagedHostFile = join(damagedBackup, 'server', 'extensions', 'nanohost', 'state.sqlite');
    expect(existsSync(stagedHostFile)).toBe(true);
    // write-time-exception: simulate missing staged NanoHost store in a whole-deployment backup.
    rmSync(stagedHostFile, { force: true });
    const refusedTarget = join(dirname(damagedBackup), 'restored-missing-nanohost');
    const restoreRefused = await runRestoreCommand(
      '--backup-root',
      damagedBackup,
      '--data-root',
      refusedTarget,
      '--replaces',
      sourceRoot
    );
    expect(restoreRefused.code).not.toBe(0);
    expect(existsSync(refusedTarget)).toBe(false);
  } finally {
    await workerProvider.close();
  }
}, 240_000);
