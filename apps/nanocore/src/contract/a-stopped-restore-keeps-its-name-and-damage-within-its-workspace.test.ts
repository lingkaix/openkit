// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join, relative } from 'node:path';
import type {
  WorkspaceRestoreAttemptSelection,
  WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';

/*
 * A stopped restore names its request only when an authorized administrator proves that restore's
 * own key with a stale version (A-POL-75, A-POL-76), and a damaged restore folder in one Workspace
 * holds only that Workspace across a restart while the server and other Workspaces continue and
 * recover (A-FLT-64, A-FLT-65, A-FLT-68).
 */

const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const BACKUP_A = 'wsbak_01a29bf6-0000-7000-8000-000000000011';
const BACKUP_B = 'wsbak_01a29bf6-0000-7000-8000-000000000022';
const EARLIER = 'Written before the backup';
const LATER = 'Written after the backup';
const RECOVERY_STEPS = ['inspect', 'finish', 'abandon'] as const;
type RecoveryStep = (typeof RECOVERY_STEPS)[number];
type Moment = 'candidate' | 'predecessor';

let team: Awaited<ReturnType<typeof seedTeam>>;
let workspaceA: string;
let workspaceB: string;
/** A stopped deployment where Workspaces A and B both have a backup, a later Thread and are archived. */
let archivedRoot: string;
/** Paths whose permissions a case narrowed and `afterEach` opens again for cleanup. */
const closedPaths: string[] = [];

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller = team.administrator.session,
  requestId = input.requestId as string | undefined
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });

const restoreDirOf = (dataRoot: string, workspaceId: string) =>
  join(dataRoot, 'workspaces', '.restore', workspaceId);

async function restoreInput(
  core: Core,
  workspaceId: string,
  backupId: string,
  caller: Caller = team.administrator.session
) {
  const choice = await reviewedRestore(core, workspaceId, backupId, caller);
  return { ...choice, requestId: randomUUID() };
}

function selectAttempt({
  restoreOriginalKey,
  w7Revision,
}: WorkspaceRestoreResult['attempt']): WorkspaceRestoreAttemptSelection {
  return { kind: 'attempt', restoreOriginalKey, w7Revision };
}

function recover(
  core: Core,
  workspaceId: string,
  step: RecoveryStep,
  selection: WorkspaceRestoreAttemptSelection,
  caller: Caller = team.administrator.session,
  requestId?: string
): Promise<Reply> {
  return call(core, `workspace.recovery-${step}`, { workspaceId, selection }, caller, requestId);
}

async function threadNames(core: Core, workspaceId: string): Promise<string[]> {
  const { items } = ok(await call(core, 'thread.list', { workspaceId }, team.owner.session));
  return items.map((item: { name: string }) => item.name);
}

async function auditOf(core: Core, action: string, caller: Caller = team.administrator.session) {
  const { auditEvents } = ok(await call(core, 'audit.server-list', { limit: 100 }, caller));
  return auditEvents.filter((item: { action: string }) => item.action === action);
}

/** Ends Core during a restore of `workspaceId` so its `.restore/<workspaceId>/<rev>` slot stays on disk. */
async function interruptRestoreOn(
  workspaceId: string,
  backupId: string,
  moment: Moment = 'candidate',
  source = archivedRoot
) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const core = await start(await copyRoot(source));
    const input = await restoreInput(core, workspaceId, backupId);
    let answered = false;
    const reply = core
      .call('workspace.backup-restore', input, team.administrator.session, input.requestId)
      .catch(() => undefined)
      .finally(() => {
        answered = true;
      });
    const wsSlots = restoreDirOf(core.dataRoot, workspaceId);
    const find = async () => {
      const [revision] = await readdir(wsSlots).catch(() => [] as string[]);
      const slot = revision && join(wsSlots, revision);
      return slot && revision && (await stat(join(slot, moment)).catch(() => undefined))
        ? { slot, revision: Number(revision) }
        : undefined;
    };
    while (!answered && !(await find()));
    await core.kill();
    await reply;
    const found = await find();
    if (found)
      return { dataRoot: core.dataRoot, input, slot: found.slot, revision: found.revision };
  }
  throw new Error(`No attempt ended Core during a restore of ${workspaceId}.`);
}

/** Prepares one stopped Data Root where both Workspace A and Workspace B have interrupted restores on disk. */
async function interruptBothRestores(momentA: Moment = 'candidate', momentB: Moment = 'candidate') {
  const first = await interruptRestoreOn(workspaceA, BACKUP_A, momentA);
  const stashedA = join(first.dataRoot, '..', `stashed-restore-a-${randomUUID()}`);
  await rename(restoreDirOf(first.dataRoot, workspaceA), stashedA);
  try {
    const second = await interruptRestoreInPlace(first.dataRoot, workspaceB, BACKUP_B, momentB);
    await mkdir(join(second.dataRoot, 'workspaces', '.restore'), { recursive: true, mode: 0o700 });
    const restoredPathA = restoreDirOf(second.dataRoot, workspaceA);
    await rename(stashedA, restoredPathA);
    return {
      dataRoot: second.dataRoot,
      first: {
        input: first.input,
        revision: first.revision,
        slot: join(restoredPathA, String(first.revision)),
      },
      second: {
        input: second.input,
        revision: second.revision,
        slot: second.slot,
      },
    };
  } finally {
    await rm(stashedA, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Interrupts a restore on an already prepared `dataRoot` without discarding earlier state on that root. */
async function interruptRestoreInPlace(
  dataRoot: string,
  workspaceId: string,
  backupId: string,
  moment: Moment = 'candidate'
) {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidateRoot = await copyRoot(dataRoot);
    const core = await start(candidateRoot);
    const input = await restoreInput(core, workspaceId, backupId);
    let answered = false;
    const reply = core
      .call('workspace.backup-restore', input, team.administrator.session, input.requestId)
      .catch(() => undefined)
      .finally(() => {
        answered = true;
      });
    const wsSlots = restoreDirOf(core.dataRoot, workspaceId);
    const find = async () => {
      const entries = (await readdir(wsSlots).catch(() => [] as string[])).sort(
        (left, right) => Number(right) - Number(left)
      );
      const [revision] = entries;
      const slot = revision && join(wsSlots, revision);
      return slot && revision && (await stat(join(slot, moment)).catch(() => undefined))
        ? { slot, revision: Number(revision) }
        : undefined;
    };
    while (!answered && !(await find()));
    await core.kill();
    await reply;
    const found = await find();
    if (found)
      return { dataRoot: core.dataRoot, input, slot: found.slot, revision: found.revision };
  }
  throw new Error(`No in-place attempt ended Core during a restore of ${workspaceId}.`);
}

async function inspectStoppedByAdmission(
  core: Core,
  workspaceId: string,
  requestId: string,
  caller: Caller = team.administrator.session
) {
  const { attempt } = ok(
    await call(
      core,
      'workspace.recovery-inspect',
      { workspaceId, selection: { kind: 'admission', requestId } },
      caller
    )
  );
  expect(attempt).toMatchObject({
    requestId,
    requestedBy: team.administrator.userId,
    restoreOriginalKey: expect.any(String),
    w7Revision: expect.any(Number),
  });
  return selectAttempt(attempt);
}

/** Stops a restore of `workspaceId` so Core leaves it stopped across startup. */
async function stopRestoreOn(
  workspaceId: string,
  backupId: string,
  moment: Moment = 'candidate',
  source = archivedRoot
) {
  const { dataRoot, input, slot } = await interruptRestoreOn(workspaceId, backupId, moment, source);
  closedPaths.push(slot);
  await chmod(slot, 0o000);
  const core = await start(dataRoot);
  const selection = await inspectStoppedByAdmission(core, workspaceId, input.requestId);
  return { core, input, selection, slot, repair: () => chmod(slot, 0o700) };
}

interface TreeEntrySnapshot {
  readonly path: string;
  readonly kind: 'dir' | 'file' | 'other';
  readonly mode: number;
  readonly bytesBase64: string | null;
}

type TreeSnapshotLabel = 'live' | 'restore';
type TreeSnapshotDiffField = 'length' | 'path' | 'kind' | 'mode' | 'bytesBase64';

interface TreeSnapshotMismatch {
  readonly label: TreeSnapshotLabel;
  readonly field: TreeSnapshotDiffField;
  readonly index: number;
}

/**
 * Compares two tree snapshots for exact index-by-index equality without passing snapshot payloads,
 * paths, or raw bytes to any test matcher or failure output (S-3, A-FLT-64).
 */
function firstSnapshotMismatch(
  label: TreeSnapshotLabel,
  expected: readonly TreeEntrySnapshot[],
  actual: readonly TreeEntrySnapshot[]
): TreeSnapshotMismatch | null {
  const sharedLength = Math.min(expected.length, actual.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const left = expected[index]!;
    const right = actual[index]!;
    if (left.path !== right.path) return { label, field: 'path', index };
    if (left.kind !== right.kind) return { label, field: 'kind', index };
    if (left.mode !== right.mode) return { label, field: 'mode', index };
    if (left.bytesBase64 !== right.bytesBase64) return { label, field: 'bytesBase64', index };
  }
  if (expected.length !== actual.length) {
    return { label, field: 'length', index: sharedLength };
  }
  return null;
}

function assertSnapshotsEqual(
  label: TreeSnapshotLabel,
  expected: readonly TreeEntrySnapshot[],
  actual: readonly TreeEntrySnapshot[]
): void {
  const mismatch = firstSnapshotMismatch(label, expected, actual);
  if (mismatch !== null) {
    expect.fail(
      `snapshot mismatch label=${mismatch.label} field=${mismatch.field} index=${mismatch.index}`
    );
  }
}

/** Captures every entry, permission mode and file payload under `target` so any mutation is detected. */
async function snapshotPath(target: string): Promise<readonly TreeEntrySnapshot[]> {
  const rootInfo = await lstat(target).catch(() => null);
  if (!rootInfo) return [];
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return [
      {
        path: '.',
        kind: rootInfo.isFile() ? 'file' : 'other',
        mode: rootInfo.mode & 0o777,
        bytesBase64: rootInfo.isFile() ? (await readFile(target)).toString('base64') : null,
      },
    ];
  }
  const out: TreeEntrySnapshot[] = [
    { path: '.', kind: 'dir', mode: rootInfo.mode & 0o777, bytesBase64: null },
  ];
  const entries = (await readdir(target, { recursive: true, withFileTypes: true })).sort((a, b) =>
    join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name))
  );
  for (const entry of entries) {
    const full = join(entry.parentPath, entry.name);
    const info = await lstat(full);
    const rel = relative(target, full);
    out.push({
      path: rel,
      kind: info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other',
      mode: info.mode & 0o777,
      bytesBase64: info.isFile() ? (await readFile(full)).toString('base64') : null,
    });
  }
  return out;
}

beforeAll(async () => {
  team = await seedTeam();
  workspaceA = team.workspaceId;
  const { owner, member } = team;
  const core = await start(team.dataRoot);
  workspaceB = ok(await call(core, 'workspace.create', { name: 'Second' }, owner.session)).id;
  await joinWorkspace(core, workspaceB, owner, member);

  for (const [workspaceId, backupId] of [
    [workspaceA, BACKUP_A],
    [workspaceB, BACKUP_B],
  ] as const) {
    ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: EARLIER, visibility: 'workspace' },
        owner.session
      )
    );
    ok(
      await call(core, 'workspace.backup-capture', {
        workspaceId,
        backupId,
        purpose: 'backup',
      })
    );
    ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: LATER, visibility: 'workspace' },
        owner.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
  }
  await core.stop();
  archivedRoot = core.dataRoot;
});

afterEach(async () => {
  for (const path of closedPaths.splice(0).reverse()) {
    await chmod(path, 0o700).catch(() => undefined);
  }
});

afterAll(disposeCores);

/** No restore has this key and version for this caller. */
const NOT_FOUND = { status: 404, body: { code: 'not_found' } };
/** Core keeps the Workspace closed until a person has looked at its restore folder. */
const HELD = { status: 409, body: { code: 'recovery_required' } };

describe('the name of a stopped restore', () => {
  /** One stopped restore for the two cases that only ask for its name and change nothing. */
  let blocked: Awaited<ReturnType<typeof stopRestoreOn>>;
  beforeAll(async () => {
    blocked = await stopRestoreOn(workspaceA, BACKUP_A);
    // `afterEach` would open the damaged slot after the first case, and the second case needs it closed.
    closedPaths.splice(closedPaths.indexOf(blocked.slot), 1);
  }, 180_000);
  afterAll(() => blocked?.repair());

  it('is given by inspect, finish and abandon when an administrator brings its own key with a stale version', async () => {
    // A-POL-75, A-POL-76
    const { core, selection, input } = blocked;
    const staleVersions = [
      selection.w7Revision + 1,
      ...(selection.w7Revision > 1 ? [selection.w7Revision - 1] : []),
    ];
    for (const w7Revision of staleVersions) {
      const staleSelection: WorkspaceRestoreAttemptSelection = {
        ...selection,
        w7Revision,
      };
      for (const step of RECOVERY_STEPS) {
        const reply = await recover(core, workspaceA, step, staleSelection);
        expect(reply, `${step} at revision ${w7Revision}`).toMatchObject(NOT_FOUND);
        expect(reply.body?.message, `${step} at revision ${w7Revision}`).toContain(input.requestId);
      }
    }
    const stillStopped = ok(await recover(core, workspaceA, 'inspect', selection));
    expect(stillStopped).toMatchObject({
      disposition: 'quarantined',
      attempt: { requestId: input.requestId },
    });
  });

  it('is never given by inspect, finish or abandon for an unrelated key of the same Workspace', async () => {
    // A-POL-75, A-POL-76
    const { core, selection, input } = blocked;
    const unrelatedKeys: readonly WorkspaceRestoreAttemptSelection[] = [
      {
        kind: 'attempt',
        restoreOriginalKey: `workspace-w7:${workspaceA}:${team.administrator.userId}:${randomUUID()}`,
        w7Revision: selection.w7Revision,
      },
      {
        kind: 'attempt',
        restoreOriginalKey: `workspace-w7:${workspaceA}:${team.administrator.userId}:${randomUUID()}`,
        w7Revision: selection.w7Revision + 1,
      },
      {
        kind: 'attempt',
        restoreOriginalKey: `workspace-w7:${workspaceA}:${team.owner.userId}:${input.requestId}`,
        w7Revision: selection.w7Revision,
      },
    ];
    for (const wrong of unrelatedKeys) {
      for (const step of RECOVERY_STEPS) {
        const reply = await recover(core, workspaceA, step, wrong);
        expect(reply, `${step} for ${wrong.restoreOriginalKey}`).toMatchObject(NOT_FOUND);
        expect(reply.raw, `${step} leaked stopped request ID`).not.toContain(input.requestId);
        expect(reply.raw, `${step} leaked stopped key`).not.toContain(selection.restoreOriginalKey);
      }
    }
    expect(ok(await recover(core, workspaceA, 'inspect', selection)).attempt.requestId).toBe(
      input.requestId
    );
  });

  it('is never given by inspect, finish or abandon for the key of another Workspace that has its own stopped restore', async () => {
    // A-POL-75, A-POL-76
    const { dataRoot, first, second } = await interruptBothRestores('candidate', 'candidate');
    closedPaths.push(first.slot, second.slot);
    await chmod(first.slot, 0o000);
    await chmod(second.slot, 0o000);

    const core = await start(dataRoot);
    const selectionA = await inspectStoppedByAdmission(core, workspaceA, first.input.requestId);
    const selectionB = await inspectStoppedByAdmission(core, workspaceB, second.input.requestId);

    const crossChecks = [
      {
        targetWorkspace: workspaceB,
        foreignKey: selectionA.restoreOriginalKey,
        revisions: [selectionB.w7Revision, selectionA.w7Revision, selectionB.w7Revision + 1],
      },
      {
        targetWorkspace: workspaceA,
        foreignKey: selectionB.restoreOriginalKey,
        revisions: [selectionA.w7Revision, selectionB.w7Revision, selectionB.w7Revision + 1],
      },
    ] as const;

    for (const { targetWorkspace, foreignKey, revisions } of crossChecks) {
      for (const w7Revision of revisions) {
        const crossSelection: WorkspaceRestoreAttemptSelection = {
          kind: 'attempt',
          restoreOriginalKey: foreignKey,
          w7Revision,
        };
        for (const step of RECOVERY_STEPS) {
          const reply = await recover(core, targetWorkspace, step, crossSelection);
          expect(reply, `${step} on ${targetWorkspace}`).toMatchObject(NOT_FOUND);
          expect(reply.raw, `${step} leaked Workspace A stopped request`).not.toContain(
            first.input.requestId
          );
          expect(reply.raw, `${step} leaked Workspace B stopped request`).not.toContain(
            second.input.requestId
          );
        }
      }
    }

    expect(ok(await recover(core, workspaceA, 'inspect', selectionA)).attempt.requestId).toBe(
      first.input.requestId
    );
    expect(ok(await recover(core, workspaceB, 'inspect', selectionB)).attempt.requestId).toBe(
      second.input.requestId
    );
  });

  it('is never given by inspect, finish or abandon to somebody who lost the administrator right', async () => {
    // A-POL-75, A-POL-76
    const { core, selection, input } = await stopRestoreOn(workspaceA, BACKUP_A);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

    const keeperIssued = ok(
      await call(core, 'token.create', {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: team.owner.userId,
        expiresAt,
      })
    );
    const keeperCaller: Caller = { authorization: `Bearer ${keeperIssued.token}` };

    const temporaryIssued = ok(
      await call(core, 'token.create', {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: team.member.userId,
        expiresAt,
      })
    );
    const temporaryBearer: Caller = { authorization: `Bearer ${temporaryIssued.token}` };
    expect(
      ok(await recover(core, workspaceA, 'inspect', selection, temporaryBearer)).attempt.requestId
    ).toBe(input.requestId);

    // Revoke both the temporary bearer token (via its owner's Web session) and the setup token backing the administrator Web session.
    ok(
      await call(
        core,
        'credential.revoke',
        { kind: 'access-token', id: temporaryIssued.record.tokenId },
        team.member.session
      )
    );
    ok(
      await call(
        core,
        'credential.revoke',
        { kind: 'access-token', id: team.setup.record.tokenId },
        team.administrator.session
      )
    );

    const staleSelection: WorkspaceRestoreAttemptSelection = {
      ...selection,
      w7Revision: selection.w7Revision + 1,
    };
    for (const formerAdmin of [temporaryBearer, team.administrator.session]) {
      for (const candidate of [selection, staleSelection]) {
        for (const step of RECOVERY_STEPS) {
          const reply = await recover(core, workspaceA, step, candidate, formerAdmin);
          expect(reply, step).toMatchObject(
            formerAdmin === temporaryBearer
              ? { status: 401, body: { code: 'core.auth.unauthenticated' } }
              : { status: 403, body: { code: 'deployment_admin_required' } }
          );
          expect(reply.raw).not.toContain(input.requestId);
          expect(reply.raw).not.toContain(selection.restoreOriginalKey);
        }
      }
    }

    expect(
      ok(await recover(core, workspaceA, 'inspect', selection, keeperCaller)).attempt.requestId
    ).toBe(input.requestId);
  });

  it('is never given as a successor restore that stopped after the queried restore ended or between reads', async () => {
    // A-POL-75, A-POL-76
    const first = await stopRestoreOn(workspaceA, BACKUP_A);
    await first.repair();
    const staleFirst: WorkspaceRestoreAttemptSelection = {
      ...first.selection,
      w7Revision: first.selection.w7Revision + 1,
    };

    // End the first restore while concurrent stale-version calls run against the first key.
    const inFlightDuringAbandon = Promise.all(
      RECOVERY_STEPS.map((step) => recover(first.core, workspaceA, step, staleFirst))
    );
    expect(ok(await recover(first.core, workspaceA, 'abandon', first.selection)).disposition).toBe(
      'abandoned'
    );
    const duringReplies = await inFlightDuringAbandon;
    await first.core.stop();

    // Now a successor restore stops on the same Workspace.
    const second = await stopRestoreOn(workspaceA, BACKUP_A, 'candidate', first.core.dataRoot);
    expect(second.input.requestId).not.toBe(first.input.requestId);
    expect(second.selection.w7Revision).not.toBe(first.selection.w7Revision);

    for (const reply of duringReplies) {
      expect(reply.raw).not.toContain(second.input.requestId);
    }

    for (const w7Revision of [
      first.selection.w7Revision + 1,
      second.selection.w7Revision,
      second.selection.w7Revision + 1,
    ]) {
      const firstKeyWithWrongVersion: WorkspaceRestoreAttemptSelection = {
        kind: 'attempt',
        restoreOriginalKey: first.selection.restoreOriginalKey,
        w7Revision,
      };
      for (const step of RECOVERY_STEPS) {
        const reply = await recover(second.core, workspaceA, step, firstKeyWithWrongVersion);
        expect(reply, `${step} at revision ${w7Revision}`).toMatchObject(NOT_FOUND);
        expect(reply.raw, `${step} named successor restore`).not.toContain(second.input.requestId);
        expect(reply.raw, `${step} leaked successor key`).not.toContain(
          second.selection.restoreOriginalKey
        );
      }
    }

    expect(
      ok(await recover(second.core, workspaceA, 'inspect', second.selection)).attempt.requestId
    ).toBe(second.input.requestId);
  });
});

describe('a restart with a damaged restore folder in one Workspace', () => {
  /** Stopped roots that no Core opens again. Each case damages its own copy. */
  let interrupted: Awaited<ReturnType<typeof interruptBothRestores>>;
  let completed: { root: string; selection: WorkspaceRestoreAttemptSelection };
  beforeAll(async () => {
    interrupted = await interruptBothRestores('predecessor', 'predecessor');
    const core = await start(await copyRoot(archivedRoot));
    const input = await restoreInput(core, workspaceA, BACKUP_A);
    const { attempt } = ok(await call(core, 'workspace.backup-restore', input));
    completed = { root: core.dataRoot, selection: selectAttempt(attempt) };
    await core.stop();
  }, 240_000);

  it.each([
    'unreadable-workspace-restore-folder',
    'file-at-numeric-restore-slot',
    'file-at-workspace-restore-folder',
  ] as const)(
    'holds Workspace A for inspection without changing its bytes while the server accepts requests and Workspace B is recovered and usable (%s)',
    async (damageKind) => {
      // A-FLT-64, A-FLT-65, A-FLT-68
      const stoppedA = interrupted.first;
      const dataRoot = await copyRoot(interrupted.dataRoot);
      const wsRestoreA = restoreDirOf(dataRoot, workspaceA);
      const slotA = join(wsRestoreA, String(stoppedA.revision));

      if (damageKind === 'file-at-numeric-restore-slot') {
        await rm(slotA, { recursive: true, force: true });
        await writeFile(slotA, 'damaged-numeric-slot-entry');
      } else if (damageKind === 'file-at-workspace-restore-folder') {
        await rm(wsRestoreA, { recursive: true, force: true });
        await writeFile(wsRestoreA, 'damaged-workspace-restore-entry');
      }

      const livePathA = join(dataRoot, 'workspaces', workspaceA);
      const beforeLiveA = await snapshotPath(livePathA);
      const beforeRestoreA = await snapshotPath(wsRestoreA);

      if (damageKind === 'unreadable-workspace-restore-folder') {
        closedPaths.push(wsRestoreA);
        await chmod(wsRestoreA, 0o000);
      }
      const beforeRestoreMode = (await lstat(wsRestoreA)).mode & 0o777;

      const core = await start(dataRoot);

      // The server accepts requests and attributes the hold to Workspace A only.
      const diagnostics = ok(await call(core, 'diagnostics.app', {}));
      expect(diagnostics.boot.acceptingProductWork).toBe(true);
      expect(JSON.stringify(diagnostics.boot.subsystems.storage)).toContain(
        `workspace:${workspaceA}`
      );
      expect(JSON.stringify(diagnostics.boot.subsystems.storage)).not.toContain(
        `workspace:${workspaceB}`
      );
      ok(await call(core, 'administration.cleanup-read', {}));

      // Workspace A stays held against ordinary operations.
      for (const operation of ['workspace.unarchive', 'thread.list', 'workspace.dashboard']) {
        const heldReply = await call(
          core,
          operation,
          { workspaceId: workspaceA },
          team.owner.session
        );
        expect(heldReply, `${operation} on held Workspace A`).toMatchObject(HELD);
      }

      // Workspace A can be inspected, reports quarantined/unreadable state, and refuses finish or abandon without recording an action.
      const inspectedA = ok(
        await call(core, 'workspace.recovery-inspect', {
          workspaceId: workspaceA,
          selection: { kind: 'admission', requestId: stoppedA.input.requestId },
        })
      );
      expect(inspectedA).toMatchObject({
        command: 'inspect',
        disposition: 'quarantined',
        nextAction: 'inspect',
        attempt: { requestId: stoppedA.input.requestId },
        outcome: { hasCandidateStage: null, hasPredecessorStage: null },
        currentState: {
          unreadableState: expect.arrayContaining(['Restore slot contents']),
        },
      });
      const attemptA = selectAttempt(inspectedA.attempt);
      for (const step of ['finish', 'abandon'] as const) {
        expect(await recover(core, workspaceA, step, attemptA), step).toMatchObject(HELD);
      }
      expect(await auditOf(core, 'workspace.recovery-finish')).toEqual([]);
      expect(await auditOf(core, 'workspace.recovery-abandon')).toEqual([]);

      // Workspace B was recovered at boot from its interrupted restore and remains usable and restorable.
      ok(await call(core, 'workspace.unarchive', { workspaceId: workspaceB }, team.owner.session));
      expect(await threadNames(core, workspaceB)).toEqual(expect.arrayContaining([EARLIER, LATER]));
      ok(
        await call(
          core,
          'thread.create',
          { workspaceId: workspaceB, name: 'Added while A is held', visibility: 'workspace' },
          team.owner.session
        )
      );
      expect(await threadNames(core, workspaceB)).toContain('Added while A is held');
      ok(await call(core, 'workspace.archive', { workspaceId: workspaceB }, team.owner.session));
      const restoredB = ok(
        await call(core, 'workspace.backup-restore', await restoreInput(core, workspaceB, BACKUP_B))
      );
      expect(restoredB.disposition).toBe('restored');
      expect(await threadNames(core, workspaceB)).toContain(EARLIER);
      expect(await threadNames(core, workspaceB)).not.toContain(LATER);

      await core.stop();

      // Nothing in Workspace A or its damaged restore folder was changed.
      expect((await lstat(wsRestoreA)).mode & 0o777).toBe(beforeRestoreMode);
      if (damageKind === 'unreadable-workspace-restore-folder') {
        await chmod(wsRestoreA, 0o700);
      }
      assertSnapshotsEqual('live', beforeLiveA, await snapshotPath(livePathA));
      assertSnapshotsEqual('restore', beforeRestoreA, await snapshotPath(wsRestoreA));
    }
  );

  it.each(['file-at-numeric-restore-slot', 'file-at-workspace-restore-folder'] as const)(
    'holds Workspace A across restart when an unexplained regular file (%s) remains in its restore folder after a completed restore while Workspace B works',
    async (postRestoreDamage) => {
      // A-FLT-64, A-FLT-68
      const selectionA = completed.selection;
      const dataRoot = await copyRoot(completed.root);
      const wsRestoreA = restoreDirOf(dataRoot, workspaceA);
      await mkdir(join(dataRoot, 'workspaces', '.restore'), { recursive: true, mode: 0o700 });
      if (postRestoreDamage === 'file-at-numeric-restore-slot') {
        await mkdir(wsRestoreA, { recursive: true, mode: 0o700 });
        await writeFile(
          join(wsRestoreA, String(selectionA.w7Revision)),
          'unexpected-file-after-restore'
        );
      } else {
        await rm(wsRestoreA, { recursive: true, force: true });
        await writeFile(wsRestoreA, 'unexpected-workspace-restore-file-after-restore');
      }

      const livePathA = join(dataRoot, 'workspaces', workspaceA);
      const beforeLiveA = await snapshotPath(livePathA);
      const beforeRestoreA = await snapshotPath(wsRestoreA);

      const core = await start(dataRoot);

      const held = await call(core, 'thread.list', { workspaceId: workspaceA }, team.owner.session);
      expect(held).toMatchObject(HELD);
      const inspectedA = ok(await recover(core, workspaceA, 'inspect', selectionA));
      expect(inspectedA.attempt.w7Revision).toBe(selectionA.w7Revision);
      expect(inspectedA.disposition).toBe('quarantined');
      expect(await recover(core, workspaceA, 'finish', selectionA)).toMatchObject(HELD);

      ok(await call(core, 'workspace.unarchive', { workspaceId: workspaceB }, team.owner.session));
      expect(await threadNames(core, workspaceB)).toEqual(expect.arrayContaining([EARLIER, LATER]));

      await core.stop();
      assertSnapshotsEqual('live', beforeLiveA, await snapshotPath(livePathA));
      assertSnapshotsEqual('restore', beforeRestoreA, await snapshotPath(wsRestoreA));
    }
  );

  it('compares tree snapshots with bounded non-sensitive mismatch facts', () => {
    const dirEntry: TreeEntrySnapshot = {
      path: '.',
      kind: 'dir',
      mode: 0o700,
      bytesBase64: null,
    };
    const fileEntry: TreeEntrySnapshot = {
      path: 'a.bin',
      kind: 'file',
      mode: 0o600,
      bytesBase64: 'AA==',
    };
    const otherEntry: TreeEntrySnapshot = {
      path: 'b.link',
      kind: 'other',
      mode: 0o777,
      bytesBase64: null,
    };

    // Equal cases.
    expect(firstSnapshotMismatch('live', [], [])).toBeNull();
    expect(
      firstSnapshotMismatch(
        'restore',
        [dirEntry, fileEntry, otherEntry],
        [{ ...dirEntry }, { ...fileEntry }, { ...otherEntry }]
      )
    ).toBeNull();
    assertSnapshotsEqual('live', [dirEntry, fileEntry], [{ ...dirEntry }, { ...fileEntry }]);

    // Unequal length.
    expect(firstSnapshotMismatch('live', [dirEntry], [dirEntry, fileEntry])).toEqual({
      label: 'live',
      field: 'length',
      index: 1,
    });
    expect(firstSnapshotMismatch('restore', [dirEntry], [])).toEqual({
      label: 'restore',
      field: 'length',
      index: 0,
    });

    // Unequal path, kind, mode, bytesBase64 (value and null vs string).
    expect(
      firstSnapshotMismatch('live', [dirEntry, fileEntry], [dirEntry, { ...fileEntry, path: 'z' }])
    ).toEqual({ label: 'live', field: 'path', index: 1 });
    expect(
      firstSnapshotMismatch(
        'restore',
        [dirEntry, fileEntry],
        [dirEntry, { ...fileEntry, kind: 'other' }]
      )
    ).toEqual({ label: 'restore', field: 'kind', index: 1 });
    expect(
      firstSnapshotMismatch(
        'live',
        [dirEntry, fileEntry],
        [dirEntry, { ...fileEntry, mode: 0o644 }]
      )
    ).toEqual({ label: 'live', field: 'mode', index: 1 });
    expect(
      firstSnapshotMismatch(
        'restore',
        [dirEntry, fileEntry],
        [dirEntry, { ...fileEntry, bytesBase64: 'AQ==' }]
      )
    ).toEqual({ label: 'restore', field: 'bytesBase64', index: 1 });
    expect(firstSnapshotMismatch('live', [dirEntry], [{ ...dirEntry, bytesBase64: '' }])).toEqual({
      label: 'live',
      field: 'bytesBase64',
      index: 0,
    });

    // Assertion failure emits ONLY fixed label, field enum, and numeric index (no path or payload).
    let failureMessage = '';
    try {
      assertSnapshotsEqual(
        'restore',
        [dirEntry, fileEntry],
        [dirEntry, { ...fileEntry, bytesBase64: 'AQ==' }]
      );
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
    }
    expect(failureMessage).toBe('snapshot mismatch label=restore field=bytesBase64 index=1');
    expect(failureMessage).not.toContain('a.bin');
    expect(failureMessage).not.toContain('AA==');
    expect(failureMessage).not.toContain('AQ==');
  });
});
