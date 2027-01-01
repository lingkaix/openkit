// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  WorkspaceRestoreAttemptSelection,
  WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Reply,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { holdDatabase } from './test-support/held-database.js';

const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
const LATER = 'Written after the backup';
const LATER_AGENT = 'agent_chosen_after_the_backup';

let team: Awaited<ReturnType<typeof seedTeam>>;
/** A stopped deployment with an archived Workspace and a backup of it. */
let archived: string;
/** Directories that a case made unreadable. */
const closedPaths: string[] = [];
/** The administrator signed in again to a Core that starts after the first session ended. */
const laterSessions = new WeakMap<Core, Caller>();

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller = laterSessions.get(core) ?? team.administrator.session,
  requestId = input.requestId as string | undefined
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function start(dataRoot: string, daysLater = 0): Promise<Core> {
  const core = await startCore({ dataRoot, mode: 'server', identified: true, daysLater });
  if (daysLater) laterSessions.set(core, (await openSession(core, 'administrator')).session);
  return core;
}

const slots = (dataRoot: string) => join(dataRoot, 'workspaces', '.restore', team.workspaceId);

async function restoreInput(core: Core) {
  const caller = laterSessions.get(core) ?? team.administrator.session;
  const choice = await reviewedRestore(core, team.workspaceId, BACKUP, caller);
  return { ...choice, requestId: randomUUID() };
}

function selectAttempt({
  restoreOriginalKey,
  w7Revision,
}: WorkspaceRestoreResult['attempt']): WorkspaceRestoreAttemptSelection {
  return { kind: 'attempt', restoreOriginalKey, w7Revision };
}

/** Resolve the interrupted admission once. All later actions address this exact attempt. */
async function stoppedAttempt(core: Core, requestId: string) {
  const { attempt } = ok(
    await call(core, 'workspace.recovery-inspect', {
      workspaceId: team.workspaceId,
      selection: { kind: 'admission', requestId },
    })
  );
  expect(attempt).toMatchObject({
    requestId,
    requestedBy: team.administrator.userId,
    restoreOriginalKey: expect.any(String),
    w7Revision: expect.any(Number),
  });
  return selectAttempt(attempt);
}

function recover(
  core: Core,
  step: 'inspect' | 'finish' | 'abandon',
  selection: WorkspaceRestoreAttemptSelection,
  caller?: Caller,
  requestId?: string
): Promise<Reply> {
  return call(
    core,
    `workspace.recovery-${step}`,
    { workspaceId: team.workspaceId, selection },
    caller,
    requestId
  );
}

async function threadNames(core: Core): Promise<string[]> {
  const { workspaceId, owner } = team;
  const { items } = ok(await call(core, 'thread.list', { workspaceId }, owner.session));
  return items.map((item: { name: string }) => item.name);
}

/** What Core uses of the Workspace is what it had after the backup: its records and its settings. */
async function expectAsBefore(core: Core): Promise<void> {
  const { workspaceId, owner } = team;
  expect(await threadNames(core)).toContain(LATER);
  const { defaultContext } = ok(
    await call(core, 'workspace.dashboard', { workspaceId }, owner.session)
  );
  expect(defaultContext).toEqual({ agentId: LATER_AGENT });
}

async function auditOf(core: Core, action: string) {
  const { auditEvents } = ok(await call(core, 'audit.server-list', { limit: 100 }));
  return auditEvents.filter((item: { action: string }) => item.action === action);
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  );

/** The moments of a restore: its copy is being built, or it has just taken the live place. */
type Moment = 'candidate' | 'predecessor';

/** Where the crash left the copy that the restore built, after it had moved the Workspace away. */
const COPY_PLACES = ['beside the Workspace', 'at the place of the Workspace'] as const;

/** Puts the copy where a crash a moment earlier or later would have left it. */
async function placeCopy(dataRoot: string, slot: string, place: (typeof COPY_PLACES)[number]) {
  const live = join(dataRoot, 'workspaces', team.workspaceId);
  const copy = join(slot, 'candidate');
  const [from, to] = place === COPY_PLACES[0] ? [live, copy] : [copy, live];
  if (!(await exists(to))) await rename(from, to);
  expect([await exists(from), await exists(to)]).toEqual([false, true]);
}

/** The copy that the restore made of the Workspace, identified by its preservation manifest rather than directory-entry count. */
async function keptCopy(dataRoot: string, requestId?: string): Promise<string> {
  const backupsDir = join(dataRoot, 'server', 'backups', 'workspaces', team.workspaceId);
  const matched: string[] = [];
  for (const name of await readdir(backupsDir)) {
    const raw = await readFile(join(backupsDir, name, 'manifest.json'), 'utf8').catch(
      () => undefined
    );
    if (!raw) continue;
    const manifest = JSON.parse(raw) as {
      readonly backupId?: string;
      readonly purpose?: string;
      readonly request?: { readonly command?: string; readonly requestId?: string } | null;
    };
    if (
      manifest.purpose === 'preservation' &&
      manifest.request?.command === 'workspace.backup-restore' &&
      (requestId === undefined || manifest.request.requestId === requestId)
    ) {
      expect(manifest.backupId).toBe(name);
      matched.push(join(backupsDir, name));
    }
  }
  expect(matched).toHaveLength(1);
  return matched[0]!;
}

/** Ends Core as soon as the restore slot holds this directory. Finds nothing when the request ended first. */
async function killAt(core: Core, moment: Moment, request: Promise<unknown>) {
  let answered = false;
  const reply = request
    .catch(() => undefined)
    .finally(() => {
      answered = true;
    });
  const find = async () => {
    const [revision] = await readdir(slots(core.dataRoot)).catch(() => [] as string[]);
    return revision !== undefined && (await exists(join(slots(core.dataRoot), revision, moment)))
      ? revision
      : undefined;
  };
  while (!answered && !(await find()));
  const isInProgress = !answered;
  await core.kill();
  await reply;
  return isInProgress ? await find() : undefined;
}

/** Ends Core at one moment of a restore, so that the Workspace stays in the restore. */
async function interruptRestore(moment: Moment, source: string, daysLater = 0) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const core = await start(await copyRoot(source), daysLater);
    const input = await restoreInput(core);
    const caller = laterSessions.get(core) ?? team.administrator.session;
    const request = core.call('workspace.backup-restore', input, caller, input.requestId);
    const revision = await killAt(core, moment, request);
    if (!revision) continue;
    // A copy that is still being built has not moved the Workspace away.
    const slot = join(slots(core.dataRoot), revision);
    if (moment === 'candidate' && (await exists(join(slot, 'predecessor')))) continue;
    return { dataRoot: core.dataRoot, input, revision };
  }
  throw new Error('No attempt ended Core during a restore.');
}

/** One interrupted restore for each moment. A case works on its own copy of what the crash left. */
const interrupted = new Map<Moment, ReturnType<typeof interruptRestore>>();
async function interruptedRestore(moment: Moment) {
  const known = interrupted.get(moment) ?? interruptRestore(moment, archived);
  interrupted.set(moment, known);
  const { dataRoot: source, input, revision } = await known;
  const dataRoot = await copyRoot(source);
  return { dataRoot, input, slot: join(slots(dataRoot), revision) };
}

/** The start of Core cannot read what the interrupted restore left, so it cannot undo it. */
async function stopRestore(
  moment: Moment = 'candidate',
  {
    copyPlace,
    after,
  }: {
    readonly copyPlace?: (typeof COPY_PLACES)[number];
    /** A stopped deployment that restores again, this many days later. */
    readonly after?: { readonly dataRoot: string; readonly daysLater: number };
  } = {}
) {
  const left = after
    ? await interruptRestore(moment, after.dataRoot, after.daysLater)
    : await interruptedRestore(moment);
  const { dataRoot, input } = left;
  const slot = 'slot' in left ? left.slot : join(slots(dataRoot), left.revision);
  if (copyPlace) await placeCopy(dataRoot, slot, copyPlace);
  closedPaths.push(slot);
  await chmod(slot, 0o000);
  const core = await start(dataRoot, after?.daysLater);
  const selection = await stoppedAttempt(core, input.requestId);
  return { core, input, selection, slot, repair: () => chmod(slot, 0o700) };
}

beforeAll(async () => {
  team = await seedTeam();
  const { workspaceId, owner } = team;
  const core = await start(team.dataRoot);
  // The first token of the administrator ends after an hour. Some cases go on eight days later.
  ok(
    await call(core, 'token.create', {
      scope: 'server-admin',
      workspaceIds: [],
      ownerUserId: team.administrator.userId,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    })
  );
  const thread = (name: string) =>
    call(core, 'thread.create', { workspaceId, name, visibility: 'workspace' }, owner.session);
  ok(await thread('First'));
  ok(
    await call(core, 'workspace.backup-capture', {
      workspaceId,
      backupId: BACKUP,
      purpose: 'backup',
    })
  );
  ok(await thread(LATER));
  const settingsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const settings = await readStandingConfig(core, team.administrator.session, settingsKey);
  if (!settings.currentRevisionId || !settings.document) {
    throw new Error('Expected selected Workspace settings after the backup.');
  }
  await applyStandingConfig(
    core,
    team.administrator.session,
    settingsKey,
    { ...settings.document, defaultAgentId: LATER_AGENT },
    settings,
    'Choose a later default Agent after the backup.'
  );
  ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
  await core.stop();
  archived = core.dataRoot;
});

afterEach(async () => {
  for (const path of closedPaths.splice(0)) await chmod(path, 0o700).catch(() => undefined);
});

afterAll(disposeCores);

describe('a restore that stopped', () => {
  it('is shown with its reason, and gives the backup when a person finishes it', async () => {
    // A-FLT-57, A-FLT-64
    const stopped = await stopRestore('predecessor');
    const { input, selection, repair } = stopped;
    let { core } = stopped;
    expect(ok(await recover(core, 'inspect', selection))).toMatchObject({
      command: 'inspect',
      disposition: 'quarantined',
      nextAction: 'inspect',
      reason: expect.stringContaining('Everything is kept'),
      outcome: { hasCandidateStage: null, hasPredecessorStage: null },
      currentState: {
        leftoverRestoreSlots: [
          { w7Revision: selection.w7Revision, hasCandidate: null, hasPredecessor: null },
        ],
        unreadableState: expect.arrayContaining(['Restore slot contents']),
      },
      presentation: { state: expect.stringMatching(/Not known:[^.]*files kept for this restore/) },
    });
    expect((await recover(core, 'finish', selection)).status).toBe(409);
    expect((await recover(core, 'abandon', selection)).status).toBe(409);

    await repair();
    expect(ok(await recover(core, 'inspect', selection))).toMatchObject({
      disposition: 'pending',
      nextAction: 'finish',
      reason: expect.stringContaining('abandon it'),
    });
    const done = {
      disposition: 'restored',
      outcome: { kind: 'completed' },
      attempt: { requestId: input.requestId },
      nextAction: 'check-and-reopen',
      nextStep: { actor: 'administrator' },
    };
    expect(ok(await recover(core, 'finish', selection))).toMatchObject({
      ...done,
      command: 'finish',
      capture: { backupId: BACKUP },
    });
    expect(await threadNames(core)).toContain('First');
    expect(await threadNames(core)).not.toContain(LATER);
    expect(await auditOf(core, 'workspace.recovery-finish')).toHaveLength(1);

    // Every later question gets the same truth, also after a crash and from the first requester.
    for (let round = 0; round < 2; round += 1) {
      expect(ok(await recover(core, 'inspect', selection))).toMatchObject(done);
      expect(ok(await recover(core, 'finish', selection))).toMatchObject(done);
      expect((await recover(core, 'abandon', selection)).status).toBe(409);
      const repeated = await call(core, 'workspace.backup-restore', input);
      expect(ok(repeated)).toMatchObject(done);
      if (round === 0) {
        await core.kill();
        core = await start(core.dataRoot);
      }
    }
    expect(await threadNames(core)).not.toContain(LATER);
    expect(await auditOf(core, 'workspace.recovery-finish')).toHaveLength(1);
  });

  it.each(COPY_PLACES)('is undone by the next start when its copy is %s', async (copyPlace) => {
    // A-FLT-57
    const { dataRoot, slot } = await interruptedRestore('predecessor');
    await placeCopy(dataRoot, slot, copyPlace);
    if (copyPlace === COPY_PLACES[0]) {
      // The crash can also end the copy in the middle of a record.
      const turn = join(slot, 'candidate', 'threads', 'thread_half', 'turns', 'turn_half');
      await mkdir(turn, { recursive: true });
      await writeFile(join(turn, 'turn.json'), '{"id":');
    }
    const core = await start(dataRoot);
    const { workspaceId, owner } = team;
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    await expectAsBefore(core);
  });

  it.each(COPY_PLACES)(
    'leaves the Workspace as it was when a person abandons it, also when its copy is %s',
    async (copyPlace) => {
      // A-FLT-57
      const { core, selection, repair } = await stopRestore('predecessor', { copyPlace });
      await repair();
      const done = {
        disposition: 'abandoned',
        outcome: { kind: 'abandoned' },
        nextAction: 'inspect',
        nextStep: { actor: 'administrator' },
      };
      for (let round = 0; round < 2; round += 1)
        expect(ok(await recover(core, 'abandon', selection))).toMatchObject(done);
      expect(ok(await recover(core, 'inspect', selection))).toMatchObject(done);
      expect((await recover(core, 'finish', selection)).status).toBe(409);
      expect(await auditOf(core, 'workspace.recovery-abandon')).toHaveLength(1);
      expect(await readdir(slots(core.dataRoot)).catch(() => [])).toEqual([]);

      const { workspaceId, owner } = team;
      ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
      await expectAsBefore(core);
      ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
      const again = await call(core, 'workspace.backup-restore', await restoreInput(core));
      expect(ok(again).disposition).toBe('restored');
    }
  );

  it.each(
    (
      [
        ['its settings cannot be read', 'settings'],
        [
          'one of its records is half written',
          ['threads', 'thread_half', 'turns', 'turn_half', 'turn.json'],
        ],
      ] as const
    ).flatMap(([what, path]) =>
      (['the start of Core', 'a person'] as const).map((by) => [by, what, path] as const)
    )
  )(
    'keeps the Workspace closed after %s undid the restore when %s, now and after the next start',
    async (by, _what, path) => {
      // A-FLT-64, A-FLT-65
      const { workspaceId, owner } = team;
      const expectClosed = async (core: Core) => {
        for (const operation of ['workspace.unarchive', 'workspace.dashboard'])
          expect(await call(core, operation, { workspaceId }, owner.session)).toMatchObject({
            status: 409,
            body: { code: 'recovery_required' },
          });
      };
      const { dataRoot, input, slot } = await interruptedRestore('predecessor');
      await placeCopy(dataRoot, slot, COPY_PLACES[1]);
      if (path === 'settings') {
        await shutdownAllCoreStorageClients({ drain: true });
        const workspaceRoot = join(slot, 'predecessor');
        const dbDir = join(workspaceRoot, 'db');
        let changed = 0;
        for (const name of await readdir(dbDir)) {
          const match = /^ws_.*\.gen_(\d+)\.sqlite$/.exec(name);
          if (!match) continue;
          const db = new Database(
            workspaceGenerationPath(workspaceRoot, workspaceId, Number(match[1]))
          );
          try {
            db.pragma('wal_checkpoint(TRUNCATE)');
            const head = db
              .prepare(
                `SELECT revision_id FROM config_heads
                 WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings'
                   AND instance_id = 'default'`
              )
              .get(workspaceId) as { revision_id: string } | undefined;
            if (!head) continue;
            db.prepare(
              `UPDATE config_workspace_settings_bodies
               SET required_features_json = '{ not valid json !!!'
               WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings'
                 AND instance_id = 'default' AND revision_id = ?`
            ).run(workspaceId, head.revision_id); // write-time-exception: damage selected workspace.settings/default so recovery cannot read settings
            changed += Number(db.prepare('SELECT changes()').pluck().get());
            db.pragma('wal_checkpoint(TRUNCATE)');
          } finally {
            db.close();
          }
        }
        expect(changed).toBeGreaterThan(0);
      } else {
        const damaged = join(slot, 'predecessor', ...path);
        await mkdir(dirname(damaged), { recursive: true });
        await writeFile(damaged, '{"id":');
      }
      if (by === 'a person') {
        closedPaths.push(slot);
        await chmod(slot, 0o000);
      }
      let core = await start(dataRoot);
      if (by === 'a person') {
        await chmod(slot, 0o700);
        const selection = await stoppedAttempt(core, input.requestId);
        for (let round = 0; round < 2; round += 1)
          expect(ok(await recover(core, 'abandon', selection)).disposition).toBe('abandoned');
      }
      await expectClosed(core);
      await core.kill();
      core = await start(dataRoot);
      await expectClosed(core);
    }
  );

  it('stays the restore of its requester when another administrator finishes it', async () => {
    // A-PRT-103, A-FLT-57
    const { core, selection, input, repair } = await stopRestore();
    await repair();
    const { userId } = team.member;
    const { token } = ok(
      await call(core, 'token.create', {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    );
    const second = { authorization: `Bearer ${token}` };
    const finishId = randomUUID();
    const completed = ok(await recover(core, 'finish', selection, second, finishId));
    expect(completed).toMatchObject({
      disposition: 'restored',
      attempt: {
        requestId: input.requestId,
        requestedBy: team.administrator.userId,
        finishedBy: { id: userId, requestId: finishId },
      },
    });
    const [finished] = await auditOf(core, 'workspace.recovery-finish');
    expect(finished.actor).toMatchObject({ kind: 'user', id: userId });
    const again = ok(await call(core, 'workspace.backup-restore', input));
    expect(again.disposition).toBe('restored');
    expect(again.attempt).toEqual(completed.attempt);
  });

  it('can be finished or undone after a crash interrupts the finish as well', async () => {
    // A-FLT-57, A-FLT-58
    const { core: first, selection, slot, repair } = await stopRestore();
    await repair();
    expect(await exists(join(slot, 'predecessor'))).toBe(false);
    // The finish has moved the Workspace away, and has not ended yet.
    expect(await killAt(first, 'predecessor', recover(first, 'finish', selection))).toBeDefined();
    const core = await start(first.dataRoot);
    const { disposition } = ok(await recover(core, 'inspect', selection));
    expect(['abandoned', 'restored']).toContain(disposition);
    const { workspaceId, owner } = team;
    if (disposition === 'abandoned')
      ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const names = await threadNames(core);
    expect(names).toContain('First');
    expect(names.includes(LATER)).toBe(disposition === 'abandoned');
  });

  it('keeps the Workspace closed after the restore while files stay that Core cannot explain', async () => {
    // A-FLT-64
    let core = await start(await copyRoot(archived));
    const { attempt } = ok(await call(core, 'workspace.backup-restore', await restoreInput(core)));
    const selection = selectAttempt(attempt);
    await core.stop();
    const unexplained = join(slots(core.dataRoot), String(selection.w7Revision), 'candidate');
    await mkdir(unexplained, { recursive: true, mode: 0o700 });
    core = await start(core.dataRoot);
    const { workspaceId, owner } = team;
    const read = () => call(core, 'thread.list', { workspaceId }, owner.session);
    expect((await read()).status).toBe(409);
    expect(ok(await recover(core, 'inspect', selection))).toMatchObject({
      disposition: 'pending',
      nextAction: 'finish',
      reason: expect.any(String),
    });
    expect((await recover(core, 'finish', selection)).status).toBe(409);
    expect((await stat(unexplained)).isDirectory()).toBe(true);
    expect((await read()).status).toBe(409);

    await rm(join(unexplained, '..'), { recursive: true });
    await rm(slots(core.dataRoot), { recursive: true });
    expect(ok(await recover(core, 'finish', selection)).disposition).toBe('restored');
    expect((await read()).status).toBe(200);
  });

  it.each([
    ['finish', 'restored', 'live'],
    ['finish', 'restored', 'expired'],
    ['abandon', 'abandoned', 'live'],
    ['abandon', 'abandoned', 'expired'],
  ] as const)(
    '%s (%s) acts once, and a repeat with a receipt that is %s never reaches a later restore',
    async (step, disposition, receipt) => {
      // A-PRT-103, A-PRT-104, A-PRT-105, A-PRT-109
      const { workspaceId, owner } = team;
      const first = await stopRestore();
      await first.repair();
      const request = randomUUID();
      expect(
        ok(await recover(first.core, step, first.selection, undefined, request)).disposition
      ).toBe(disposition);
      const [audited] = await auditOf(first.core, `workspace.recovery-${step}`);
      expect(audited.requestId).toBe(request);
      // This one finds the restore already done, so it changes nothing. It still means that restore.
      const noChange = randomUUID();
      expect(
        ok(await recover(first.core, step, first.selection, undefined, noChange)).disposition
      ).toBe(disposition);
      if (step === 'finish')
        ok(await call(first.core, 'workspace.archive', { workspaceId }, owner.session));
      await first.core.stop();

      // A receipt lives for seven days.
      const { core, selection, repair } = await stopRestore('candidate', {
        after: { dataRoot: first.core.dataRoot, daysLater: receipt === 'expired' ? 8 : 0 },
      });
      await repair();
      expect(selection.restoreOriginalKey).not.toBe(first.selection.restoreOriginalKey);
      expect(selection.w7Revision).not.toBe(first.selection.w7Revision);
      const mismatched = { ...selection, w7Revision: first.selection.w7Revision };
      for (const repeated of [request, noChange]) {
        for (const target of [first.selection, selection, mismatched]) {
          const reply = await recover(core, step, target, undefined, repeated);
          if (receipt === 'live' && target === first.selection) {
            const replay = ok(reply);
            expect(replay.disposition).toBe(disposition);
            expect(selectAttempt(replay.attempt)).toEqual(first.selection);
            continue;
          }
          // Both spent IDs stay proved after expiry (A-PRT-103); every other repeat conflicts.
          expect([reply.status, reply.body.code]).toEqual([409, 'idempotency_key_conflict']);
        }
      }
      const ambiguous = await call(core, 'workspace.recovery-inspect', {
        workspaceId,
        selection: { kind: 'capture', backupId: BACKUP },
      });
      expect([ambiguous.status, ambiguous.body.code]).toEqual([409, 'conflict']);
      expect(ok(await recover(core, 'inspect', selection)).disposition).toBe('pending');
      expect(await auditOf(core, `workspace.recovery-${step}`)).toHaveLength(1);
      expect(ok(await recover(core, step, selection)).disposition).toBe(disposition);
      expect(ok(await recover(core, 'inspect', selection)).disposition).toBe(disposition);
    }
  );

  it('keeps the replaced Workspace while its kept copy is not complete', async () => {
    // A-FLT-64, A-STO-37
    const { core, input, selection, slot, repair } = await stopRestore('predecessor');
    await repair();
    const database = join(await keptCopy(core.dataRoot, input.requestId), 'db', 'workspace.sqlite');
    const aside = join(core.dataRoot, 'aside.sqlite');
    await rename(database, aside);
    expect(ok(await recover(core, 'inspect', selection))).toMatchObject({
      disposition: 'pending',
      nextAction: 'abandon',
    });
    expect((await recover(core, 'finish', selection)).status).toBe(409);
    expect((await stat(join(slot, 'predecessor'))).isDirectory()).toBe(true);
    await rename(aside, database);
    expect(ok(await recover(core, 'finish', selection)).disposition).toBe('restored');
    expect(await readdir(slots(core.dataRoot)).catch(() => [])).toEqual([]);
  });

  it('keeps the replaced Workspace also after the restore, until its kept copy is complete', async () => {
    // A-FLT-64, A-STO-37
    let core = await start(await copyRoot(archived));
    const input = await restoreInput(core);
    const { attempt } = ok(await call(core, 'workspace.backup-restore', input));
    const selection = selectAttempt(attempt);
    await core.stop();
    const left = join(slots(core.dataRoot), String(selection.w7Revision), 'predecessor');
    await cp(join(archived, 'workspaces', team.workspaceId), left, { recursive: true });
    const work = () => readFile(workspaceGenerationPath(left, team.workspaceId, 1), 'base64');
    const before = await work();
    const database = join(await keptCopy(core.dataRoot, input.requestId), 'db', 'workspace.sqlite');
    const aside = join(core.dataRoot, 'aside.sqlite');
    await rename(database, aside);
    core = await start(core.dataRoot);
    expect(ok(await recover(core, 'inspect', selection))).toMatchObject({
      disposition: 'quarantined',
      nextAction: 'inspect',
    });
    expect((await recover(core, 'finish', selection)).status).toBe(409);
    expect((await work()) === before).toBe(true);
    await rename(aside, database);
    expect(ok(await recover(core, 'inspect', selection)).nextAction).toBe('finish');
    expect(ok(await recover(core, 'finish', selection)).disposition).toBe('restored');
    expect(await readdir(slots(core.dataRoot)).catch(() => [])).toEqual([]);
    expect(await threadNames(core)).toContain('First');
  });

  it('names the request of the stopped restore, and answers only an administrator', async () => {
    // A-POL-76
    const { core, selection, input } = await stopRestore();
    const otherAttempt = { ...selection, w7Revision: selection.w7Revision + 1 };
    for (const step of ['inspect', 'finish', 'abandon'] as const) {
      const other = await recover(core, step, otherAttempt);
      expect(other.status, step).toBe(404);
      expect(other.body.message).toContain(input.requestId);
      for (const { session } of [team.owner, team.member]) {
        const refused = await recover(core, step, selection, session);
        expect(refused.status, step).toBe(403);
        expect(refused.raw).not.toContain(input.requestId);
      }
    }
    const byBackup = ok(
      await call(core, 'workspace.recovery-inspect', {
        workspaceId: team.workspaceId,
        selection: { kind: 'capture', backupId: BACKUP },
      })
    );
    const exact = ok(await recover(core, 'inspect', selection));
    expect(byBackup.currentRevision).toBe(exact.currentRevision);
    expect(byBackup.attempt).toEqual(exact.attempt);
  });
});

describe('a Workspace that Core cannot trust', () => {
  it('is set aside for good by an administrator, with every byte kept', async () => {
    // A-STO-100, A-FLT-64
    const { workspaceId, owner, administrator } = team;
    let core = await start(await copyRoot(archived));
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const { id: healthy } = ok(
      await call(core, 'workspace.create', { name: 'Healthy' }, owner.session)
    );
    await core.stop();
    const root = join(core.dataRoot, 'workspaces', workspaceId);
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    for (const path of files)
      if ((await readFile(path)).subarray(0, 15).toString() === 'SQLite format 3') {
        const file = await open(path, 'r+');
        await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
        await file.close();
      }
    const bytes = () => Promise.all(files.map((path) => readFile(path, 'base64')));
    const before = await bytes();

    core = await start(core.dataRoot);
    const held = async () => {
      const { items } = ok(await call(core, 'administration.cleanup-read', {}));
      return items.find(
        ({ target }: { target: { kind: string; workspaceId: string } }) =>
          target.kind === 'workspace-registry' && target.workspaceId === workspaceId
      )?.state;
    };
    const { registryRevision, quarantineCheck } = await held();
    expect(quarantineCheck).toBe('database');
    const request = (id: string, revision: number) => ({
      workspaceId: id,
      requestId: randomUUID(),
      expectedRegistryRevision: revision,
      confirmation: `retire-quarantined-workspace:${id}:${revision}`,
    });
    const retire = (input: object, caller?: Caller) =>
      call(core, 'workspace.retire-quarantined', { ...input }, caller);
    const input = request(workspaceId, registryRevision);

    expect((await retire(input, owner.session)).status).toBe(403);
    expect((await retire({ ...input, confirmation: 'yes' })).status).toBe(400);
    const late = await retire(request(workspaceId, registryRevision + 1));
    expect(late.status).toBe(409);
    const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
    const { registryRevision: current } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === healthy
    );
    const refused = await retire(request(healthy, current));
    expect([refused.status, refused.body.code]).toEqual([409, 'workspace_not_quarantined']);

    const retired = ok(await retire(input));
    expect(retired).toEqual({
      retirement: {
        workspaceId,
        ownerUserId: owner.userId,
        registryRevision: registryRevision + 1,
        status: 'retired',
        dataRetained: true,
        storageReclaimed: false,
      },
    });
    for (let round = 0; round < 2; round += 1) {
      expect(ok(await retire(input))).toEqual(retired);
      expect((await retire({ ...input, requestId: randomUUID() })).status).toBe(409);
      expect((await held()).registryStatus).toBe('retired');
      for (const { session } of [owner, administrator])
        for (const operation of ['thread.list', 'workspace.archive', 'workspace.unarchive']) {
          const reply = await call(core, operation, { workspaceId }, session);
          expect([403, 404, 409], `${operation}: ${reply.raw}`).toContain(reply.status);
        }
      expect(ok(await call(core, 'workspace.list', {}, owner.session)).items).toHaveLength(
        items.length
      );
      expect(await auditOf(core, 'workspace.retire-quarantined')).toHaveLength(1);
      expect(await bytes()).toEqual(before);
      if (round === 0) {
        await core.kill();
        core = await start(core.dataRoot);
      }
    }
  });

  it('omits an unavailable Workspace from quarantined cleanup and refuses retirement with workspace_not_quarantined', async () => {
    const { workspaceId, owner } = team;
    let core = await start(await copyRoot(archived));
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const { id: healthy } = ok(
      await call(core, 'workspace.create', { name: 'Healthy sibling' }, owner.session)
    );
    const { items: beforeItems } = ok(await call(core, 'workspace.list', {}, owner.session));
    const { registryRevision } = beforeItems.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
    );
    await core.stop();

    const dbPath = workspaceGenerationPath(
      join(core.dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const beforeBytes = await readFile(dbPath);

    const release = holdDatabase(dbPath);
    core = await start(core.dataRoot);
    const diag = ok(await call(core, 'diagnostics.app', {}));
    expect(diag.boot.subsystems.storage.reasons).toEqual([
      {
        code: 'storage.scope-unavailable',
        message: expect.stringContaining(workspaceId),
        blocks: [`workspace:${workspaceId}`],
      },
    ]);
    const heldRead = await call(core, 'thread.list', { workspaceId }, owner.session);
    expect([heldRead.status, heldRead.body.code]).toEqual([503, 'operation_storage_unavailable']);

    const { items: cleanupItems } = ok(await call(core, 'administration.cleanup-read', {}));
    expect(
      cleanupItems.find(
        ({ target }: { target: { kind: string; workspaceId?: string } }) =>
          target.kind === 'workspace-registry' && target.workspaceId === workspaceId
      )
    ).toBeUndefined();

    const refused = await call(core, 'workspace.retire-quarantined', {
      workspaceId,
      requestId: randomUUID(),
      expectedRegistryRevision: registryRevision,
      confirmation: `retire-quarantined-workspace:${workspaceId}:${registryRevision}`,
    });
    expect([refused.status, refused.body.code]).toEqual([409, 'workspace_not_quarantined']);
    expect(
      ok(await call(core, 'thread.list', { workspaceId: healthy }, owner.session)).items
    ).toEqual([]);
    release();
    await core.stop();
    expect((await readFile(dbPath)).equals(beforeBytes)).toBe(true);
  });
});
