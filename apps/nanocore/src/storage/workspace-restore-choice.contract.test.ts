// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Actor, actorFromSession } from '../auth/identity.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { prepareOperation } from '../operation-admission.js';
import { createOperationEngine } from '../operation-invocation.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  type Reply,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openNotebook } from '../test-support/notebook.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { contentDigest } from '../test-support/workspace-content.js';
import { removeWorkspaceBackup } from '../workspace/backup-removal.js';
import {
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import { findWorkspaceDamage } from '../workspace/workspace-damage.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOperations } from '../workspace/workspace-operations.js';
import * as recovery from '../workspace/workspace-recovery-service.js';
import * as evidence from '../workspace/workspace-restore-evidence.js';
import {
  finishWorkspaceRestoreAttempt,
  inspectWorkspaceCurrentHolds,
  inspectWorkspaceRestoreAttempt,
  inspectWorkspaceRestoreComparison,
  listWorkspaceRestoreCandidates,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { admittedServerPolicyWithHead } from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import {
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { coreTarget } from './workspace-target.js';

// A-STO-57, A-FLT-57, A-IDN-22 and ENG-RESTORE-WORDS-FP-1227.
// One stopped deployment per case. Only the caller at the owner boundary supplies current authority.
const preview = 'workspace.backup-restore-preview';
const replace = 'workspace.backup-restore';
const inspect = 'workspace.recovery-inspect';
const backupId = allocateEntityId('wsbak');
function issue(dataRoot: string, userId: string) {
  return seedRestoreActor(dataRoot, { kind: 'user', userId, isDeploymentAdministrator: true });
}

function withdraw(root: string, actor: ReturnType<typeof issue>) {
  const db = new Database(coreDbPath(root), { fileMustExist: true });
  try {
    const changed = db
      .prepare(
        "UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ? AND status = 'active'"
      )
      .run(new Date().toISOString(), actor.tokenId);
    expect(changed.changes).toBe(1);
  } finally {
    db.close();
  }
}

async function sessionActor(core: Core, person: Person) {
  const current = ok(await core.call('credential.list', {}, person.session)).items.find(
    (item: { kind: string; current?: boolean }) => item.kind === 'auth-session' && item.current
  );
  const actor = actorFromSession({ user: { id: person.userId }, session: { id: current.id } });
  expect(actor.sessionId).toBeTruthy();
  return actor;
}

// Obtain even the non-administrator caller from admission of a real request they may make.
async function admitted(dataRoot: string, actor: Actor) {
  const session = actor.kind === 'session';
  const admission = await prepareOperation(
    { dataRoot, runtimeConfig: await openRuntimeConfig({ dataRoot }), readers: {} },
    OPERATION_DEFINITIONS[session ? 'credential.list' : preview],
    session ? {} : { workspaceId },
    { kind: 'public', actor }
  );
  return admission.run(({ context }) => {
    if (context.kind !== 'public' || context.caller.kind !== 'user' || !context.recheckAdmission)
      throw new Error('Expected an admitted person with a current authority check.');
    return { caller: context.caller, actor, recheck: context.recheckAdmission };
  });
}

let team: Awaited<ReturnType<typeof seedTeam>>;
let workspaceId: string;
let jo: string;
let lee: string;
let admin: ReturnType<typeof issue>;
let other: ReturnType<typeof issue>;
let sessions: Record<'owner' | 'member' | 'outsider', Actor>;

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });
const target = () => ({ workspaceId, backupId });
const read = async (root: string) =>
  inspectWorkspaceRestoreComparison(root, { ...target(), ...(await admitted(root, admin)) });
const holds = async (root: string, compareToGeneration?: number) =>
  inspectWorkspaceCurrentHolds(root, {
    workspaceId,
    ...(await admitted(root, admin)),
    compareToGeneration,
  });
const candidates = async (root: string) =>
  listWorkspaceRestoreCandidates(root, { workspaceId, ...(await admitted(root, admin)) });
const attempt = async (root: string, restoreOriginalKey: string) =>
  inspectWorkspaceRestoreAttempt(root, {
    workspaceId,
    ...(await admitted(root, admin)),
    selector: { restoreOriginalKey },
  });

// Restart both persistent workers before any observation in the next lifetime.
async function restart() {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
}

async function choice(root: string, actor = admin, requestId: string = randomUUID()) {
  const access = await admitted(root, actor);
  const review = await inspectWorkspaceRestoreComparison(root, { ...target(), ...access });
  expect(review.canRestore).toBe(true);
  expect(review.canonicalChoice).toBeTruthy();
  return { ...target(), ...access, requestId, confirmedChoice: review.canonicalChoice! };
}

async function archiveAgain(root: string, actor: typeof admin) {
  await archiveWorkspaceOffMain(root, {
    workspaceId,
    caller: (await admitted(root, actor)).caller,
    modelRole: null,
    requestId: randomUUID(),
  });
}

async function removeCopy(root: string) {
  const removed = await removeWorkspaceBackup(root, {
    ...target(),
    caller: (await admitted(root, admin)).caller,
    requestId: randomUUID(),
    confirmation: `permanently-remove-workspace-backup:${backupId}`,
  });
  expect(removed.disposition).toBe('removed');
}

async function archive(core: Core) {
  expect(ok(await core.call('workspace.archive', { workspaceId }, team.owner.session)).state).toBe(
    'archived'
  );
}

beforeAll(async () => {
  team = await seedTeam();
  const { administrator, owner, member, dataRoot } = team;
  const core = await start(dataRoot);
  const former = await openSession(core, 'Jo', 'sign-up');
  const current = await openSession(core, 'Lee', 'sign-up');
  jo = former.userId;
  lee = current.userId;
  workspaceId = ok(await core.call('workspace.create', { name: 'Garden' }, owner.session)).id;
  await joinWorkspace(core, workspaceId, owner, former);
  const book = openNotebook(() => core, workspaceId, owner);
  ok(await book.create('planting-guide', book.text('Planting guide', 'Plant in April')));
  expect(
    ok(
      await core.call(
        'workspace.backup-capture',
        { ...target(), purpose: 'backup' },
        administrator.session
      )
    ).disposition
  ).toBe('sealed');
  ok(await book.update('planting-guide', book.text('Planting guide', 'Plant in March')));
  await removeMember(core, workspaceId, owner, former);
  await joinWorkspace(core, workspaceId, owner, current);
  await archive(core);
  sessions = {
    owner: await sessionActor(core, owner),
    member: await sessionActor(core, member),
    outsider: await sessionActor(core, team.outsider),
  };
  await core.stop();
  admin = issue(dataRoot, administrator.userId);
  other = issue(dataRoot, member.userId);
});

afterEach(restart);
afterAll(disposeCores);

describe('the administrator decides what one Workspace restore replaces', () => {
  // A-STO-19, A-FLT-64. Preview must check an earlier generation without upgrading it in place.
  it.each(['WAL', 'DELETE'] as const)(
    'previews an earlier %s Workspace after adding the preview_thread index without changing either copy',
    async (mode) => {
      const root = await copyRoot(team.dataRoot);
      const live = workspaceLiveDir(root, workspaceId);
      const source = workspaceGenerationPath(live, workspaceId, 1);
      const bundle = workspaceBackupDir(root, workspaceId, backupId);
      const snapshot = join(bundle, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
      if (mode === 'DELETE') {
        const db = new Database(source, { fileMustExist: true });
        try {
          db.pragma('wal_checkpoint(TRUNCATE)');
          db.pragma('journal_mode = DELETE'); // write-time-exception: pair the archived WAL with SQLite's portable rollback format.
        } finally {
          db.close();
        }
      }
      expect([...(await readFile(source)).subarray(18, 20)]).toEqual(
        mode === 'WAL' ? [2, 2] : [1, 1]
      );

      // Only this preview sees a newer journal. Both databases came from the shipped writer.
      const next = await fixtureRoot();
      await cp(new URL('../../drizzle/', import.meta.url), join(next, 'drizzle'), {
        recursive: true,
      });
      const scope = join(next, 'drizzle', 'workspace');
      const path = join(scope, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8'));
      const idx = journal.entries.length;
      const tag = `${String(idx).padStart(4, '0')}_preview_thread`;
      const last = journal.entries.at(-1);
      journal.entries.push({ ...last, idx, tag, when: last.when + 60_000 });
      await writeFile(path, JSON.stringify(journal));
      await writeFile(
        join(scope, `${tag}.sql`),
        'CREATE INDEX preview_thread ON control_threads (id);'
      );

      const evidence = async () => {
        for (const file of [source, snapshot]) {
          expect(existsSync(`${file}-wal`)).toBe(false);
          expect(existsSync(`${file}-shm`)).toBe(false);
        }
        return {
          source: contentDigest(await readFile(source)),
          snapshot: contentDigest(await readFile(snapshot)),
          manifest: contentDigest(await readFile(join(bundle, WORKSPACE_BACKUP_MANIFEST_FILE))),
          seal: contentDigest(await readFile(join(bundle, WORKSPACE_BACKUP_SEAL_FILE))),
          liveFiles: (await readdir(live, { recursive: true })).sort(),
          savedFiles: (await readdir(bundle, { recursive: true })).sort(),
        };
      };
      const before = await evidence();
      const previous = process.cwd();
      process.chdir(next);
      try {
        // Preview reports a failed inspection as a blocker. Check the cause at its owner first.
        expect(
          await findWorkspaceDamage({ dataRoot: root, workspaceId, sourceGeneration: 1 })
        ).toBeNull();
        const review = await read(root);
        expect(review.live.inventory.readable).toBe(true);
        expect(review.coverage.liveDamage.status).toBe('clean');
        expect(review.canRestore).toBe(true);
        const saved = review.backup.inventory.knowledge.pages;
        const current = review.live.inventory.knowledge.pages;
        expect(saved).toMatchObject([{ pageId: 'planting-guide' }]);
        expect(current).toMatchObject([{ pageId: 'planting-guide' }]);
        expect(current[0]!.contentDigest).not.toBe(saved[0]!.contentDigest);
      } finally {
        process.chdir(previous);
      }
      expect(await evidence()).toEqual(before);
    }
  );

  it('leaves the edited guide, membership, generation and backups alone on Cancel', async () => {
    const root = await copyRoot(team.dataRoot);
    const before = await candidates(root);
    const review = await read(root);
    expect(review.canRestore).toBe(true);
    const saved = review.backup.inventory.knowledge.pages;
    const live = review.live.inventory.knowledge.pages;
    expect(saved).toHaveLength(1);
    expect(live).toHaveLength(1);
    expect(saved[0]).toMatchObject({ pageId: 'planting-guide', bytes: live[0]!.bytes });
    expect(saved[0]!.contentDigest).not.toBe(live[0]!.contentDigest);
    // Cancel sends no command. Reopening must still offer exactly the original decision.
    await restart();
    expect(await candidates(root)).toEqual(before);
    expect(await holds(root)).toMatchObject({
      lifecycleState: 'archived',
      currentGeneration: review.live.generation,
    });
    const reopened = await read(root);
    expect(reopened.live).toEqual(review.live);
    expect(reopened.canonicalChoice).toEqual(review.canonicalChoice);
  });

  it('refuses the old blanket acknowledgement even for an administrator', async () => {
    const root = await copyRoot(team.dataRoot);
    const core = await start(root);
    const requestId = randomUUID();
    const reply = await core.call(
      replace,
      { ...target(), requestId, acknowledgeLostSafety: true },
      team.administrator.session,
      requestId
    );
    await core.stop();
    expect.soft(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.status).toBeLessThan(500);
    expect(await holds(root)).toMatchObject({ lifecycleState: 'archived', currentGeneration: 1 });
  });

  it('requires a fresh comparison after another equal-length edit and preserves the newer work', async () => {
    const root = await copyRoot(team.dataRoot);
    const reviewed = await choice(root);
    await restart();
    const core = await start(root);
    ok(await core.call('workspace.unarchive', { workspaceId }, team.owner.session));
    const book = openNotebook(() => core, workspaceId, team.owner);
    ok(await book.update('planting-guide', book.text('Planting guide', 'Plant in June!')));
    await archive(core);
    await core.stop();
    const changed = await read(root);
    expect(changed.canonicalChoice?.lossesDigest).not.toBe(reviewed.confirmedChoice.lossesDigest);
    await expect(restoreWorkspaceWithChoice(root, reviewed)).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'restore_choice_changed' },
    });
    await restart();
    expect((await read(root)).live).toEqual(changed.live);
    expect(await holds(root)).toMatchObject({ lifecycleState: 'archived', currentGeneration: 1 });
  });

  it('separates two administrators sharing a request id and a copy, even after a later restore', async () => {
    const root = await copyRoot(team.dataRoot);
    const first = await choice(root);
    const a = await restoreWorkspaceWithChoice(root, first);
    expect(a.report.disposition).toBe('restored');
    await restart();
    await archiveAgain(root, other);
    const second = await choice(root, other, first.requestId);
    const b = await restoreWorkspaceWithChoice(root, second);
    expect(b.report.disposition).toBe('restored');
    expect(b.attemptKey.restoreOriginalKey).not.toBe(a.attemptKey.restoreOriginalKey);
    await restart();
    for (const selector of [{ requestId: first.requestId }, { backupId }]) {
      await expect(
        inspectWorkspaceRestoreAttempt(root, {
          ...(await admitted(root, admin)),
          workspaceId,
          selector,
        })
      ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    }
    expect(await attempt(root, a.attemptKey.restoreOriginalKey)).toMatchObject({
      state: 'completed',
      predecessor: { fromGeneration: 1, kind: 'backup' },
      outcome: { toGeneration: 2 },
    });
    expect(await attempt(root, b.attemptKey.restoreOriginalKey)).toMatchObject({
      state: 'completed',
      predecessor: { fromGeneration: 2 },
      outcome: { toGeneration: 3 },
    });
    expect(await holds(root, 2)).toMatchObject({
      currentGeneration: 3,
      supersededByLaterGeneration: true,
    });
    expect((await holds(root, 3)).supersededByLaterGeneration).toBe(false);
    await expect(
      restoreWorkspaceWithChoice(root, { ...second, ...(await admitted(root, admin)) })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
  });

  it('lets another administrator finish a stopped restore without creating a second replacement', async () => {
    const root = await copyRoot(team.dataRoot);
    const first = await choice(root);
    let interrupted = false;
    await expect(
      restoreWorkspaceWithChoice(root, {
        ...first,
        reloadRecoveredWorkspace: () => {
          interrupted = true;
          throw new Error('Interrupted before reopening');
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(interrupted).toBe(true);
    await restart();
    const { attempt: stopped } = await inspectWorkspaceRestoreAttempt(root, {
      ...(await admitted(root, other)),
      workspaceId,
      selector: { requestId: first.requestId },
    });
    const { report: finished } = await finishWorkspaceRestoreAttempt(root, {
      ...(await admitted(root, other)),
      workspaceId,
      restoreOriginalKey: stopped.restoreOriginalKey,
      w7Revision: stopped.w7Revision,
      requestId: randomUUID(),
    });
    expect(finished.disposition).toBe('restored');
    await restart();
    const retry = await restoreWorkspaceWithChoice(root, first);
    expect(retry.report.disposition).toBe('restored');
    expect(await attempt(root, retry.attemptKey.restoreOriginalKey)).toMatchObject({
      state: 'completed',
      source: { backupId },
      outcome: { toGeneration: 2 },
    });
    expect(await holds(root)).toMatchObject({
      currentGeneration: 2,
      lifecycleState: 'active',
      scopeAdmitted: true,
    });
  });

  it('replays only the confirmed attempt when the source copy has gone', async () => {
    const root = await copyRoot(team.dataRoot);
    const first = await choice(root);
    const saved = await restoreWorkspaceWithChoice(root, first);
    await removeCopy(root);
    await restart();
    const replay = await restoreWorkspaceWithChoice(root, first);
    expect(replay.attemptKey).toEqual(saved.attemptKey);
    expect(saved.report.capture).toMatchObject({
      backupId,
      manifestDigest: first.confirmedChoice.sourceManifestDigest,
    });
    expect(replay.report.disposition).toBe('restored');
    expect(replay.report.capture).toBeUndefined();
    expect(await attempt(root, saved.attemptKey.restoreOriginalKey)).toMatchObject({
      state: 'completed',
      source: {
        backupId,
        currentlyAvailable: false,
        manifestDigest: first.confirmedChoice.sourceManifestDigest,
      },
      outcome: { kind: 'completed', toGeneration: 2 },
    });
    await expect(
      restoreWorkspaceWithChoice(root, { ...first, ...(await admitted(root, other)) })
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect((await holds(root)).currentGeneration).toBe(2);
  });
});

// The response field mapping is the only part that depends on the presentation schema.
function report(reply: Reply) {
  expect(reply.status).toBe(200);
  const { selected, currentState, ...attempt } = reply.body;
  const presentation = selected?.presentation ?? attempt.presentation;
  return {
    line(label: string): string | undefined {
      return presentation[
        label
          .replace(/ (\w)/g, (_, initial: string) => initial.toUpperCase())
          .replace(/^./, (initial) => initial.toLowerCase())
      ];
    },
    canonicalChoice: selected?.canonicalChoice,
    blockers: selected?.blockers,
    attempt,
    current: currentState,
  };
}

describe('workspace.backup-restore-preview and workspace.recovery-inspect', () => {
  it('names the edited guide and both directions of access, then reports that exact replacement after restart', async () => {
    const root = await copyRoot(team.dataRoot);
    const { session } = team.administrator;
    const facts = await read(root);
    expect(facts.access.resultingActiveMemberIds).toContain(jo);
    expect(facts.access.resultingActiveMemberIds).not.toContain(lee);
    await restart();
    let core = await start(root);
    const before = report(await core.call(preview, target(), session));
    expect(before.line('Will be lost')).toMatch(/edits to the planting guide/i);
    expect(before.line('Who can see it')).toContain('Jo regains access and Lee loses it');
    expect(before.line('Kept')).toBe("today's Garden is saved as a backup.");
    expect(before.blockers).toEqual([]);
    expect(before.canonicalChoice).toEqual(facts.canonicalChoice);
    await core.stop();
    core = await start(root);
    const requestId = randomUUID();
    const input = { ...target(), requestId, confirmedChoice: before.canonicalChoice };
    ok(await core.call(replace, input, session, requestId));
    await core.stop();
    core = await start(root);
    const selection = { kind: 'admission', requestId };
    const after = report(await core.call(inspect, { workspaceId, selection }, session));
    expect(after.line('State')).toBe('Garden is ready.');
    expect(after.line('Came back')).toContain('Jo has access again, Lee does not.');
    expect(after.line('Next step')).toMatch(/^Administrator:/);
    expect(after.attempt).toMatchObject({
      state: 'completed',
      source: { backupId },
      outcome: { toGeneration: 2 },
    });
    expect(after.current).toMatchObject({
      currentGeneration: 2,
      supersededByLaterGeneration: false,
    });
    const members = ok(
      await core.call('workspace.member-list', { workspaceId }, team.owner.session)
    ).items;
    expect(members).toContainEqual(expect.objectContaining({ userId: jo, status: 'active' }));
    expect(members).not.toContainEqual(expect.objectContaining({ userId: lee, status: 'active' }));
  });

  it('reports the earlier success with a missing copy separately from the current Workspace', async () => {
    const root = await copyRoot(team.dataRoot);
    const first = await choice(root);
    const saved = await restoreWorkspaceWithChoice(root, first);
    expect(saved.report.disposition).toBe('restored');
    await restart();
    await archiveAgain(root, admin);
    const second = await choice(root);
    expect((await restoreWorkspaceWithChoice(root, second)).report.disposition).toBe('restored');
    await removeCopy(root);
    await restart();
    const core = await start(root);
    const selection = { kind: 'admission', requestId: first.requestId };
    const result = report(
      await core.call(inspect, { workspaceId, selection }, team.administrator.session)
    );
    expect(result.attempt).toMatchObject({
      state: 'completed',
      source: { backupId, currentlyAvailable: false },
      outcome: { toGeneration: 2 },
    });
    expect(result.current).toMatchObject({
      currentGeneration: 3,
      supersededByLaterGeneration: true,
    });
  });

  it('keeps unreadable access and permission history unknown and requires separate agreement to seal', async () => {
    const root = await copyRoot(team.dataRoot);
    const file = workspaceGenerationPath(workspaceLiveDir(root, workspaceId), workspaceId, 1);
    const { mode } = await stat(file);
    await chmod(file, 0o600);
    await writeFile(file, 'Unreadable Workspace');
    await chmod(file, mode);
    const damaged = await read(root);
    expect(damaged.live.inventory.readable).toBe(false);
    expect(damaged.canRestore).toBe(false);
    expect(damaged.coverage.unknowns.length).toBeGreaterThan(0);
    expect(damaged.resets.vaultGrants.requiresOwnerReview).toBe(true);
    await restart();
    const core = await start(root);
    const before = report(await core.call(preview, target(), team.administrator.session));
    expect(before.line('Who can see it')).toContain(
      'We cannot compare this with the present access list.'
    );
    expect(before.line('Not known')).toContain('there may be other losses.');
    expect(before.line('Kept')).toBe('the damaged original is sealed.');
    const requestId = randomUUID();
    expect(before.canonicalChoice).toMatchObject({ predecessorStatus: 'damaged' });
    const refusal = await core.call(
      replace,
      { ...target(), requestId, confirmedChoice: before.canonicalChoice },
      team.administrator.session,
      requestId
    );
    expect(refusal.status).toBeGreaterThanOrEqual(400);
    expect(refusal.status).toBeLessThan(500);
    await core.stop();
    expect((await read(root)).coverage.liveDamage.damageDigest).toBe(
      damaged.coverage.liveDamage.damageDigest
    );
    expect((await holds(root)).currentGeneration).toBe(1);
  });

  it.each(['owner', 'outsider'] as const)(
    'gives the %s the same denial for a real and an absent copy',
    async (role) => {
      const root = await copyRoot(team.dataRoot);
      const core = await start(root);
      const caller = team[role].session;
      const id = randomUUID();
      const denied = await core.call(preview, target(), caller, id);
      const missing = await core.call(
        preview,
        { workspaceId, backupId: allocateEntityId('wsbak') },
        caller,
        id
      );
      expect(denied.status).toBe(403);
      expect(missing.status).toBe(403);
      expect(denied.body.code).toBe('deployment_admin_required');
      expect(denied.body).toEqual(missing.body);
      expect(denied.body.details).toBeUndefined();
      for (const value of [
        backupId,
        jo,
        lee,
        'Garden',
        'planting-guide',
        'canonicalChoice',
        'inventory',
      ]) {
        expect(denied.raw.includes(value)).toBe(false);
      }
    }
  );
});

describe('administrator authority at every restore entry', () => {
  it.each(['owner', 'outsider', 'revoked administrator'] as const)(
    'denies the %s before comparison, replacement, replay and lookup',
    async (role) => {
      const root = await copyRoot(team.dataRoot);
      const revoked = role === 'revoked administrator';
      const reviewed = await choice(root, revoked ? other : admin);
      const session = sessions[revoked ? 'member' : role];
      if (revoked) {
        expect(reviewed.caller.isDeploymentAdministrator).toBe(true);
        withdraw(root, other);
      }
      const access = await admitted(root, session);
      expect(access.caller.isDeploymentAdministrator).toBe(false);
      await restart();
      async function denied(request: Promise<unknown>) {
        await expect(request).rejects.toMatchObject({
          code: 'deployment_admin_required',
          status: 403,
        });
        const error = await request.catch((reason: Error & { details?: unknown }) => reason);
        expect(error).not.toHaveProperty('details', expect.anything());
        const text = String(error);
        for (const value of [workspaceId, backupId, jo, lee, 'Garden', 'planting-guide'])
          expect(text.includes(value)).toBe(false);
      }
      await denied(listWorkspaceRestoreCandidates(root, { workspaceId, ...access }));
      await denied(inspectWorkspaceRestoreComparison(root, { ...target(), ...access }));
      await denied(restoreWorkspaceWithChoice(root, { ...reviewed, ...access }));
      expect((await holds(root)).currentGeneration).toBe(1);
      // Complete the original person's request under a new grant, then withdraw it before replay.
      const grant = revoked ? issue(root, other.userId) : admin;
      const done = await restoreWorkspaceWithChoice(root, {
        ...reviewed,
        ...(await admitted(root, grant)),
      });
      if (revoked) withdraw(root, grant);
      await restart();
      const replay = await admitted(root, session);
      expect(replay.caller.isDeploymentAdministrator).toBe(false);
      if (revoked) expect(replay.caller.userId).toBe(reviewed.caller.userId);
      await denied(restoreWorkspaceWithChoice(root, { ...reviewed, ...replay }));
      await denied(
        inspectWorkspaceRestoreAttempt(root, { workspaceId, ...replay, selector: done.attemptKey })
      );
      await denied(inspectWorkspaceCurrentHolds(root, { workspaceId, ...replay }));
      expect((await holds(root)).currentGeneration).toBe(2);
    }
  );
});

// Stop at W7 with a verified predecessor and the exact choice needed for either recovery command.
async function stoppedSelection(root: string) {
  const { caller, actor } = await admitted(root, admin);
  const preservationBackupId = allocateEntityId('wsbak');
  const comparison = await read(root);
  expect(comparison.canRestore).toBe(true);
  const requestId = randomUUID();
  const command = {
    workspaceId,
    backupId,
    acknowledgeLostSafety: true as const,
    confirmedChoice: comparison.canonicalChoice!,
  };
  const client = getCoreStorageClient(root);
  await client.withWorkspaceFreeze(workspaceId, async (withinFreeze) => {
    const predecessor = await captureWorkspaceBackupOffMain(root, {
      caller: CORE_CALLER,
      workspaceId,
      backupId: preservationBackupId,
      purpose: 'preservation',
      requestBinding: {
        command: 'workspace.backup-restore',
        requestId,
        actorId: caller.userId,
        inputHash: sha256CanonicalJson(command),
      },
      withinFreeze,
    });
    const serverPolicy = await admittedServerPolicyWithHead(root);
    expect(serverPolicy.headRevisionId).not.toBeNull();
    await client.write(coreTarget(root), workspaceStorageOperations.ops.restoreStartCommit, {
      caller,
      actor,
      start: {
        ...command,
        dataRoot: root,
        expectedRegistryRevision: comparison.live.registryRevision,
        requestId,
        sourceManifestDigest: comparison.backup.manifestDigest,
        preservationBackupId,
        preservationManifestDigest: predecessor.capture!.manifestDigest,
        expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
        serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
          { finite: [], writes: [] },
          { removed: [], blocked: [] }
        ),
      },
    });
  });
  const stopped = await inspectWorkspaceRestoreAttempt(root, {
    ...(await admitted(root, admin)),
    workspaceId,
    selector: { requestId },
  });
  expect(stopped.state).toBe('stopped');
  const { restoreOriginalKey, w7Revision } = stopped.attempt;
  return { kind: 'attempt' as const, restoreOriginalKey, w7Revision };
}

async function completedSelection(root: string) {
  const {
    attemptKey: { restoreOriginalKey, w7Revision },
  } = await restoreWorkspaceWithChoice(root, await choice(root));
  return { kind: 'attempt' as const, restoreOriginalKey, w7Revision };
}

async function publicOperations(dataRoot: string) {
  const runtimeConfig = await openRuntimeConfig({ dataRoot });
  return createOperationEngine(
    createWorkspaceOperations({
      dataRoot,
      runtimeConfig,
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }),
    { dataRoot, runtimeConfig, readers: {} }
  );
}

describe('A-POL-75, A-POL-79 and A-POL-80: authority withdrawn after public admission', () => {
  it.each([
    'listWorkspaceRestoreCandidates',
    'inspectWorkspaceRestoreAttempt',
    'inspectWorkspaceRestoreAttemptInventories',
    'inspectWorkspaceCurrentHolds',
    'inspectWorkspaceRecovery',
    'finishWorkspaceRestoreAttempt',
    'abandonWorkspaceRestoreAttempt',
  ] as const)('refuses the original credential at %s', async (port) => {
    const root = await copyRoot(team.dataRoot);
    const actor = issue(root, admin.userId);
    const invoke = await publicOperations(root);
    const finish = port === 'finishWorkspaceRestoreAttempt';
    const abandon = port === 'abandonWorkspaceRestoreAttempt';
    const operation = finish
      ? 'workspace.recovery-finish'
      : abandon
        ? 'workspace.recovery-abandon'
        : port === 'listWorkspaceRestoreCandidates'
          ? preview
          : inspect;
    const stopped = finish || abandon || port === 'inspectWorkspaceRecovery';
    const selection = stopped
      ? await stoppedSelection(root)
      : operation === preview
        ? undefined
        : await completedSelection(root);
    const input = selection ? { workspaceId, selection } : { workspaceId };
    const requestId = randomUUID();
    const call = (credential: Actor) =>
      invoke(operation, input, { kind: 'public', actor: credential, publicRequestId: requestId });

    // Interpose only the withdrawal. A final presentation check alone cannot protect a write.
    let withdrawn = false;
    let answered = false;
    function interrupt<A extends unknown[], R>(run: (...args: A) => Promise<R>) {
      return async (...args: A) => {
        withdraw(root, actor);
        withdrawn = true;
        const answer = await run(...args);
        answered = true;
        return answer;
      };
    }
    try {
      if (port === 'inspectWorkspaceRecovery') {
        const run = interrupt(recovery.inspectWorkspaceRecovery);
        vi.spyOn(recovery, port).mockImplementationOnce(run);
      } else {
        const runs = {
          listWorkspaceRestoreCandidates: interrupt(evidence.listWorkspaceRestoreCandidates),
          inspectWorkspaceRestoreAttempt: interrupt(evidence.inspectWorkspaceRestoreAttempt),
          inspectWorkspaceRestoreAttemptInventories: interrupt(
            evidence.inspectWorkspaceRestoreAttemptInventories
          ),
          inspectWorkspaceCurrentHolds: interrupt(evidence.inspectWorkspaceCurrentHolds),
          finishWorkspaceRestoreAttempt: interrupt(evidence.finishWorkspaceRestoreAttempt),
          abandonWorkspaceRestoreAttempt: interrupt(evidence.abandonWorkspaceRestoreAttempt),
        };
        vi.spyOn(evidence, port).mockImplementationOnce(runs[port]);
      }
      await expect(call(actor)).rejects.toMatchObject({ status: expect.toBeOneOf([401, 403]) });
      expect(withdrawn).toBe(true);
      expect.soft(answered, 'The storage operation must refuse before returning').toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
    await restart();
    if (stopped && selection) {
      expect(await attempt(root, selection.restoreOriginalKey)).toMatchObject({
        state: 'stopped',
        attempt: { w7Revision: selection.w7Revision },
      });
    }
    // A different credential of the same active human still reaches the exact result.
    if (operation === preview) {
      expect(await call(admin)).toMatchObject({
        candidates: { restorable: expect.arrayContaining([expect.objectContaining({ backupId })]) },
      });
    } else {
      expect(await call(admin)).toMatchObject({
        disposition: abandon ? 'abandoned' : stopped && !finish ? 'pending' : 'restored',
        attempt: {
          restoreOriginalKey: selection!.restoreOriginalKey,
          w7Revision: selection!.w7Revision,
        },
      });
    }
  });
});
