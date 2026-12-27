// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  readLiveFile,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { findLiveFiles } from '../test-support/live-data-root.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  type ContentRead,
  contentDigest,
  page,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedWorkers>>['team'];
/** A stopped deployment whose Workspace has something of each kind that people and Workers write. */
let written: string;
let reads: readonly Omit<ContentRead, 'marker'>[];
let original: ReadonlyMap<string, unknown>;

const start = (dataRoot: string): Promise<Core> =>
  startCore({ dataRoot, mode: 'server', identified: true });

/** Calls one operation, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller = team.administrator.session,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Everything that the owner reads of the Workspace. */
async function readAll(core: Core): Promise<Map<string, unknown>> {
  const { workspaceId, owner } = team;
  const seen = new Map<string, unknown>();
  for (const { name, operation, input } of reads)
    seen.set(name, ok(await call(core, operation, input, owner.session)));
  const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
  const isIt = ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId;
  seen.set('the name of the Workspace', items.find(isIt).workspace.name);
  return seen;
}

/** A new identity for a backup. */
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;

const capture = (core: Core, backupId = newBackupId()) =>
  call(core, 'workspace.backup-capture', {
    workspaceId: team.workspaceId,
    backupId,
    purpose: 'backup',
  });

async function archive(core: Core): Promise<number> {
  const { workspaceId, owner } = team;
  await expect
    .poll(
      async () =>
        (await call(core, 'workspace.archive', { workspaceId }, owner.session)).body?.state,
      { timeout: 30_000 }
    )
    .toBe('archived');
  const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
  const isIt = ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId;
  return items.find(isIt).registryRevision;
}

const remove = (core: Core, revision: number, requestId?: string) =>
  call(
    core,
    'workspace.delete',
    {
      workspaceId: team.workspaceId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${team.workspaceId}:${revision}`,
    },
    undefined,
    requestId
  );

/** The directory that holds the files of the Workspace, found by its name. */
async function placeOf({ dataRoot }: Core): Promise<string> {
  const entries = await walkLiveTree(dataRoot);
  const places = entries
    .filter((entry) => entry.kind === 'directory' && entry.name === team.workspaceId)
    .map(({ path }) => path);
  const holdsContent = async (place: string) => (await filesIn(place)).length > 0;
  for (const place of places) if (await holdsContent(place)) return place;
  throw new Error('The Data Root has no directory of the Workspace.');
}

/** The files of a directory, without the databases, which SQLite checks by itself. */
async function filesIn(place: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await walkLiveTree(place)) {
    const { path } = entry;
    if (entry.kind !== 'file' || /-(?:wal|shm|journal)$/.test(path)) continue;
    const bytes = await readLiveFile(path);
    if (bytes && bytes.subarray(0, 15).toString() !== 'SQLite format 3') found.push(path);
  }
  return found.sort();
}

/** Changes one bit in the middle of a file, as a failing disk does. */
async function change(path: string): Promise<void> {
  const bytes = await readFile(path);
  bytes[bytes.length >> 1]! ^= 1;
  await writeFile(path, bytes);
}

const FAULTS = [
  ['changed', change],
  ['missing', (path: string) => rm(path)],
] as const;

/** Damages one file while `work` runs, and then gives the original back. */
async function whileDamaged<T>(
  path: string,
  fault: (path: string) => Promise<void>,
  work: () => Promise<T>
): Promise<T> {
  const place = dirname(path);
  const [mode, placeMode] = [(await stat(path)).mode, (await stat(place)).mode];
  // Core keeps some files read-only, and a copy of the original stays outside the Workspace.
  await chmod(place, 0o700);
  const aside = `${team.dataRoot}.${randomUUID()}`;
  await writeFile(aside, await readFile(path));
  await chmod(path, 0o600);
  await fault(path);
  await chmod(path, mode).catch(() => undefined);
  await chmod(place, placeMode);
  try {
    return await work();
  } finally {
    await chmod(place, 0o700);
    await rename(aside, path);
    await chmod(path, mode);
    await chmod(place, placeMode);
  }
}

beforeAll(async () => {
  provider = await startModelProvider();
  const seed = await seedWorkers(provider);
  team = seed.team;
  const { workspaceId, owner } = team;
  const { core, host } = await openWorkers(seed);
  const written_ = [
    ...(await writeWorkspaceContent(core, workspaceId, owner)),
    ...(await writeKnowledge(core, workspaceId, owner)),
  ];
  // A second edit makes the first one history, which people can still read and compare.
  const revisionOfNow = async (): Promise<string> =>
    ok(await core.call('knowledge.notebook.list', { workspaceId }, owner.session)).notebookRevision;
  const first = await revisionOfNow();
  ok(
    await core.call(
      'knowledge.notebook.update',
      {
        workspaceId,
        baseRevision: first,
        summary: 'Move the launch',
        changes: [
          {
            path: 'launch.md',
            content: page('Launch', 'Page plover', { kind: 'workspace', workspaceId }),
          },
        ],
      },
      owner.session
    )
  );

  host.exported = (path, turn) =>
    path.endsWith('report.md') ? Buffer.from('Report egret') : turn.transcript(path);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const turn = await workerTurn(host, task);
  accepted(await turn.tools('openkit-work'));
  accepted(
    await turn.tool('openkit-work', 'work_artifact_submit', {
      requestId: randomUUID(),
      path: `/openkit/sessions/${turn.lineage.launchId}/outputs/report.md`,
      kind: 'report',
      title: 'Report',
      mediaType: 'text/markdown',
    })
  );
  turn.say('The answer of the Worker');
  accepted(await turn.finish());
  expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  await host.disconnect();

  reads = [
    ...written_,
    {
      name: 'the Knowledge history',
      operation: 'knowledge.notebook.history',
      input: { workspaceId },
    },
    {
      name: 'the first form of the page',
      operation: 'knowledge.notebook.diff',
      input: { workspaceId, baseRevision: await revisionOfNow(), fromRevision: first },
    },
    { name: 'the files', operation: 'artifact.list', input: { workspaceId } },
    { name: 'the evidence', operation: 'evidence.bundle-list', input: { workspaceId } },
    { name: 'the work', operation: 'turn.read', input: { ...task } },
  ];
  original = await readAll(core);
  await core.stop();
  written = core.dataRoot;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('a backup of a Workspace that Core calls good', () => {
  it.each(FAULTS)(
    'gives everything back, also when a file was %s before it',
    async (_how, fault) => {
      // A-STO-30, A-STO-43, A-FLT-57
      const core = await start(await copyRoot(written));
      const place = await placeOf(core);
      expect(ok(await capture(core)).disposition).toBe('sealed');

      // Core may refuse a backup for a damaged file, or know that nobody needs the file.
      const unneeded: string[] = [];
      let refused = 0;
      for (const path of await filesIn(place)) {
        const reply = await whileDamaged(path, fault, () => capture(core));
        if (reply.status < 300) unneeded.push(path);
        else {
          expect(reply.status, `${relative(place, path)}: ${reply.raw}`).not.toBe(500);
          refused += 1;
        }
      }
      expect(refused).toBeGreaterThan(0);

      // The files that nobody needs are all damaged now, and the backup still gives everything back.
      const backupId = newBackupId();
      const taken = unneeded.reduceRight(
        (work, path) => () => whileDamaged(path, fault, work),
        () => capture(core, backupId)
      );
      const names = unneeded.map((path) => relative(place, path)).join('\n');
      expect((await taken()).status, names).toBe(200);
      await archive(core);
      const { workspaceId, owner } = team;
      const restored = await call(core, 'workspace.backup-restore', {
        workspaceId,
        backupId,
        acknowledgeLostSafety: true,
      });
      expect(ok(restored).disposition, names).toBe('restored');
      await core.stop();
      const later = await start(core.dataRoot);
      expect(await readAll(later), names).toEqual(original);
      // People can go on working with what came back.
      const { notebookRevision } = ok(
        await call(later, 'knowledge.notebook.list', { workspaceId }, owner.session)
      );
      const next = {
        workspaceId,
        baseRevision: notebookRevision,
        path: 'later.md',
        summary: 'Go on',
        content: page('Later', 'Page wren', { kind: 'workspace', workspaceId }),
      };
      ok(await call(later, 'knowledge.notebook.create', next, owner.session));
    },
    300_000
  );

  it('holds nothing of an Artifact whose write did not commit', async () => {
    const { workspaceId, owner } = team;
    const asOwner = (core: Core, operation: string, input: object) =>
      call(core, operation, { workspaceId, ...input }, owner.session);
    const importText = async (core: Core, text: string): Promise<string> =>
      ok(
        await asOwner(core, 'artifact.import-inline', {
          title: text,
          mediaType: 'text/plain',
          byteLength: Buffer.byteLength(text),
          contentDigest: contentDigest(text),
          contentBase64: Buffer.from(text).toString('base64'),
        })
      ).artifactId;
    const before = await start(await copyRoot(written));
    const accepted = await importText(before, 'Accepted merlin');
    const thread = ok(await asOwner(before, 'thread.create', { name: 'Edits' }));
    await before.stop();

    // The writes commit in one copy of the deployment. The other one has only what Core moves to its
    // place before that: the next version of an Artifact, and a new one.
    const other = await start(await copyRoot(before.dataRoot));
    ok(
      await asOwner(other, 'artifact.version-commit', {
        threadId: thread.id,
        artifactId: accepted,
        expectedArtifactVersion: 1,
        title: 'Lost osprey',
        summary: null,
        content: { format: 'text', body: 'Lost osprey, second version' },
      })
    );
    const fresh = await importText(other, 'Lost osprey, new');
    const moved = await placeOf(other);
    await other.stop();

    const core = await start(before.dataRoot);
    const place = await placeOf(core);
    const leave = async () => {
      for (const path of [join(accepted, 'versions', '2'), join(fresh, 'versions', '1')])
        await cp(join(moved, 'artifacts', path), join(place, 'artifacts', path), {
          recursive: true,
        });
    };
    const holds = (text: string, forbidden = false) => {
      return findLiveFiles(
        core.dataRoot,
        (bytes) => {
          if (bytes.subarray(0, 15).toString() === 'SQLite format 3') return false;
          const found = bytes.includes(text);
          if (forbidden) expect(found).toBe(false);
          return found;
        },
        { selectFile: (name) => !/-(?:wal|shm|journal)$/.test(name) }
      )
        .map((path) => relative(core.dataRoot, path))
        .sort();
    };
    await leave();
    expect(holds('Lost osprey')).not.toEqual([]);
    const backupId = newBackupId();
    expect(ok(await capture(core, backupId)).disposition).toBe('sealed');
    expect(holds('Lost osprey', true)).toEqual([]);
    await archive(core);
    const restore = { workspaceId, backupId, acknowledgeLostSafety: true };
    expect(ok(await call(core, 'workspace.backup-restore', restore)).disposition).toBe('restored');
    expect(holds('Lost osprey', true)).toEqual([]);
    const listed = JSON.stringify(ok(await asOwner(core, 'artifact.list', {})));
    expect(listed).toContain(accepted);
    expect(listed).not.toContain(fresh);

    await leave();
    await core.kill();
    await start(core.dataRoot);
    expect(holds('Lost osprey', true)).toEqual([]);
    expect(holds('Accepted merlin')).not.toEqual([]);
  }, 120_000);
});

/** Every line of every file that one export wrote, except its own description. */
async function linesOf(core: Core, { exportId }: { readonly exportId: string }): Promise<string[]> {
  const lines = new Set<string>();
  for (const entry of await walkLiveTree(core.dataRoot)) {
    const { path } = entry;
    if (entry.kind !== 'file' || !path.includes(exportId)) continue;
    const text = await readFile(path, 'utf8');
    if (!text.includes(exportId)) for (const line of text.split('\n')) lines.add(line);
  }
  return [...lines];
}

describe('an export of a Workspace', () => {
  it.each(FAULTS)(
    'is refused or complete when a file was %s before it',
    async (_how, fault) => {
      // A-POL-25, A-STO-95
      const core = await start(await copyRoot(written));
      const place = await placeOf(core);
      const send = () => call(core, 'workspace.export', { workspaceId: team.workspaceId });
      const whole = await linesOf(core, ok(await send()));
      for (const path of await filesIn(place)) {
        const reply = await whileDamaged(path, fault, send);
        const what = `${relative(place, path)}: ${reply.raw}`;
        if (reply.status >= 300) expect(reply.status, what).not.toBe(500);
        else {
          const lines = new Set(await linesOf(core, reply.body));
          expect(
            whole.filter((line) => !lines.has(line)),
            what
          ).toEqual([]);
        }
      }
    },
    300_000
  );

  it('needs a request of its own', async () => {
    // A-PRT-101
    const core = await start(await copyRoot(written));
    const reply = await core.request(
      '/api/app/operations/workspace.export',
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: team.workspaceId }),
      },
      team.administrator.session
    );
    expect(reply.status).toBe(400);
    expect(await exportsIn(core)).toEqual([]);
  });

  it('is one export, also for a person who leaves and asks again', async () => {
    // A-PRT-104, A-FLT-60
    const core = await start(await copyRoot(written));
    const { exportId, took } = await timedExport(core);
    const seen = new Set<string>([exportId]);
    for (let tenth = 1; tenth < 10; tenth += 1) {
      const requestId = randomUUID();
      const left = new AbortController();
      const first = core
        .send(
          '/api/app/operations/workspace.export',
          {
            headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
            body: JSON.stringify({ workspaceId: team.workspaceId }),
            signal: left.signal,
          },
          team.administrator.session
        )
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, (took * tenth) / 10));
      left.abort();
      await first;
      seen.add(ok(await exportUnder(core, requestId)).exportId);
      expect(ok(await exportUnder(core, requestId)).exportId).toBe([...seen].at(-1));
    }
    expect(seen.size).toBe(10);
    await expect.poll(() => exportsIn(core)).toEqual([...seen].sort());
  }, 300_000);

  it('is one export under one request, wherever a crash interrupts it', async () => {
    // A-PRT-104, A-FLT-57, A-FLT-60
    let core = await start(await copyRoot(written));
    const { exportId: earlier, took } = await timedExport(core);
    const requestId = randomUUID();
    for (let tenth = 1; tenth < 10; tenth += 1) {
      const reply = exportUnder(core, requestId).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, (took * tenth) / 10));
      await core.kill();
      await reply;
      core = await start(core.dataRoot);
    }
    const { exportId } = ok(await exportUnder(core, requestId));
    await expect.poll(() => exportsIn(core)).toEqual([earlier, exportId].sort());
    expect(await readAll(core)).toEqual(original);
  }, 300_000);
});

/** Asks for an export of the Workspace under one request. */
const exportUnder = (core: Core, requestId: string) =>
  call(core, 'workspace.export', { workspaceId: team.workspaceId }, undefined, requestId);

/** One export, and how long it took in milliseconds. */
async function timedExport(core: Core): Promise<{ exportId: string; took: number }> {
  const begin = Date.now();
  const { exportId } = ok(await exportUnder(core, randomUUID()));
  return { exportId, took: Date.now() - begin };
}

/** The exports that the Data Root has a directory of, whether or not somebody got them. */
async function exportsIn({ dataRoot }: Core): Promise<string[]> {
  const names = (await walkLiveTree(dataRoot)).map((entry) => basename(entry.path));
  return [...new Set(names.filter((name) => name.startsWith('wsexp_')))].sort();
}

describe('the deletion of a Workspace', () => {
  it('does not end the Workspace while a record of it cannot be read', async () => {
    // A-STO-101, A-FLT-57
    const core = await start(await copyRoot(written));
    const place = await placeOf(core);
    // One file of each kind for which Core refuses a backup.
    const kinds = new Map<string, string>();
    for (const path of await filesIn(place)) {
      const kind = relative(place, path).split('/').slice(0, 2).join('/');
      if (kinds.has(kind)) continue;
      const reply = await whileDamaged(path, change, () => capture(core));
      if (reply.status >= 300) kinds.set(kind, path);
    }
    expect(kinds.size).toBeGreaterThan(0);

    const revision = await archive(core);
    for (const [kind, path] of kinds) {
      const reply = await whileDamaged(path, change, () => remove(core, revision));
      expect(reply.status, `${kind}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
      expect(await readAll(core), kind).toEqual(original);
    }
    // Once everything can be read, a new request ends it.
    ok(await remove(core, revision));
    const { items } = ok(await call(core, 'workspace.list', {}, team.owner.session));
    expect(JSON.stringify(items)).not.toContain(team.workspaceId);
  }, 300_000);

  it('is complete under one request, wherever a crash interrupts it', async () => {
    // A-FLT-57, A-FLT-58
    let core = await start(await copyRoot(written));
    const place = await placeOf(core);
    const revision = await archive(core);
    const requestId = randomUUID();
    for (let delay = 200; delay <= 1400; delay += 400) {
      const reply = remove(core, revision, requestId).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, delay));
      await core.kill();
      await reply;
      core = await start(core.dataRoot);
    }
    expect(ok(await remove(core, revision, requestId)).deletion.status).toBe('deleted');
    await expect.poll(() => stat(place).catch(() => undefined)).toBeUndefined();
  }, 300_000);

  it('removes nothing that somebody puts at its place later', async () => {
    // A-STO-101
    let core = await start(await copyRoot(written));
    const place = await placeOf(core);
    ok(await remove(core, await archive(core)));
    await expect.poll(() => stat(place).catch(() => undefined)).toBeUndefined();
    await core.stop();

    await mkdir(place);
    const file = join(place, 'unexpected.txt');
    await writeFile(file, 'Kept by an operator');
    // Core removes leftovers of a deletion when it starts.
    for (let count = 0; count < 2; count += 1) {
      core = await start(core.dataRoot);
      ok(await call(core, 'workspace.list', {}));
      await core.stop();
    }
    expect(await readFile(file, 'utf8')).toBe('Kept by an operator');
  });
});

/** Bytes that stand for damage. They are found again wherever Core keeps what it found. */
const DAMAGE = 'What a failing disk left behind';

/** The files of the Data Root that hold the damage. */
function filesWithDamage({ dataRoot }: Core, expected: readonly string[] | 'backup'): string[] {
  const observed = new Set<string>();
  return findLiveFiles(dataRoot, (bytes, path) => {
    if (!bytes.includes(DAMAGE)) return false;
    observed.add(path);
    if (expected === 'backup') {
      expect(/wsbak_[^/]+/.test(path)).toBe(true);
      expect(observed.size).toBe(1);
    } else {
      expect(expected).toContain(path);
    }
    return true;
  });
}

/** Writes the damage over a file, for good. */
async function damage(path: string): Promise<void> {
  const place = dirname(path);
  const placeMode = (await stat(place)).mode;
  const { mode } = await stat(path);
  await chmod(place, 0o700);
  await chmod(path, 0o600);
  await writeFile(path, DAMAGE);
  await chmod(path, mode);
  await chmod(place, placeMode);
}

/** One file for which Core refuses a backup, of each of the first kinds. */
async function neededFiles(core: Core, count: number): Promise<string[]> {
  const place = await placeOf(core);
  const kinds = new Map<string, string>();
  for (const path of await filesIn(place)) {
    const kind = relative(place, path).split('/').slice(0, 2).join('/');
    if (kinds.has(kind) || kinds.size === count) continue;
    const reply = await whileDamaged(path, change, () => capture(core));
    if (reply.status >= 300) kinds.set(kind, path);
  }
  expect(kinds.size).toBe(count);
  return [...kinds.values()];
}

/** The database of the Workspace, found by the name that every such file starts with. */
async function databaseIn(core: Core): Promise<string> {
  const database = join(await placeOf(core), 'db');
  for (const name of await readdir(database)) {
    const path = join(database, name);
    if ((await readFile(path)).subarray(0, 15).toString() === 'SQLite format 3') return path;
  }
  throw new Error('The Workspace has no database.');
}

/** Whether a person finds the Workspace in their list. */
async function sees(core: Core, person: Caller): Promise<boolean> {
  const { items } = ok(await call(core, 'workspace.list', {}, person));
  return JSON.stringify(items).includes(team.workspaceId);
}

const restore = (core: Core, backupId: string, acceptDamagedState?: string) =>
  call(core, 'workspace.backup-restore', {
    workspaceId: team.workspaceId,
    backupId,
    acknowledgeLostSafety: true,
    ...(acceptDamagedState ? { acceptDamagedState } : {}),
  });

describe('a damaged Workspace', () => {
  it.each(['a file', 'the database'] as const)(
    'is replaced by a good backup once a person accepts the damage of %s',
    async (what) => {
      // A-FLT-64, A-STO-101
      let core = await start(await copyRoot(written));
      const backupId = newBackupId();
      ok(await capture(core, backupId));
      const [file] = await neededFiles(core, 1);
      await archive(core);
      const path = what === 'a file' ? file! : await databaseIn(core);
      await core.stop();
      await damage(path);
      core = await start(core.dataRoot);

      // Core says what is damaged and what happens to it. It changes nothing before a person agrees.
      const offer = await restore(core, backupId);
      expect(offer.status, offer.raw).toBe(409);
      expect(offer.body.code, offer.raw).toBe('workspace_damaged');
      const { failedChecks, damageDigest } = offer.body.details;
      expect(failedChecks.length).toBeGreaterThan(0);
      expect(offer.body.message).toMatch(/only as it was found.*nobody can restore/i);
      const other = await restore(core, backupId, `sha256:${'0'.repeat(64)}`);
      expect(other.body.code, other.raw).toBe('workspace_damaged');
      expect(other.body.details).toEqual(offer.body.details);
      expect(filesWithDamage(core, [path])).toEqual([path]);

      expect(ok(await restore(core, backupId, damageDigest)).disposition).toBe('restored');
      await core.stop();
      core = await start(core.dataRoot);
      const { workspaceId } = team;
      if (what === 'a file') {
        expect(await readAll(core)).toEqual(original);
      } else {
        // When the live database cannot be read, neither masks nor the live notebook can be read,
        // so all backup Knowledge pages come back masked until an administrator unmasks them (A-KNW-28),
        // while all other records come back intact.
        for (const { name, operation, input } of reads) {
          if (operation.startsWith('knowledge.notebook.')) continue;
          expect(ok(await call(core, operation, input, team.owner.session)), name).toEqual(
            original.get(name)
          );
        }
        expect(
          ok(await call(core, 'knowledge.notebook.list', { workspaceId }, team.owner.session)).pages
        ).toEqual([]);
      }
      // Who belongs to the Workspace now is one of its records. Nobody returns on an old one.
      expect(await sees(core, team.member.session)).toBe(what === 'a file');

      // What Core found is kept once, and no operation reads it or restores it.
      const kept = filesWithDamage(core, 'backup');
      expect(kept).toHaveLength(1);
      const keptId = /wsbak_[^/]+/.exec(kept[0]!)?.[0];
      expect(keptId).toBeDefined();
      const revision = await archive(core);
      for (const operation of ['workspace.backup-verify', 'workspace.backup-download']) {
        const reply = await call(core, operation, { workspaceId, backupId: keptId });
        expect(reply.status, `${operation}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
        expect(reply.raw).not.toContain(DAMAGE);
      }
      expect((await restore(core, keptId!)).status).toBeGreaterThanOrEqual(400);

      // It is a part of the Workspace, and ends with it.
      ok(await remove(core, revision));
      expect(filesWithDamage(core, [])).toEqual([]);
    },
    300_000
  );

  it('is not replaced when more is damaged than the person accepted', async () => {
    // A-FLT-64
    const core = await start(await copyRoot(written));
    const backupId = newBackupId();
    ok(await capture(core, backupId));
    const [first, second] = await neededFiles(core, 2);
    await archive(core);
    await damage(first!);
    const { details } = (await restore(core, backupId)).body;
    await damage(second!);
    const later = await restore(core, backupId, details.damageDigest);
    expect(later.body.code, later.raw).toBe('workspace_damaged');
    expect(later.body.details.damageDigest).not.toBe(details.damageDigest);
    expect(filesWithDamage(core, [first!, second!]).sort()).toEqual([first!, second!].sort());
  }, 300_000);
});
