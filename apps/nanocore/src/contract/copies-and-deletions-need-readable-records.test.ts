// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  readLiveFile,
  snapshotDataRoot,
  startCore,
  stopCores,
  walkLiveTree,
} from '../test-support/core-process.js';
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

/** What Core makes again from the records. No copy of a Workspace has it, and it changes meanwhile. */
const MADE_AGAIN = /^(?:indexes|logs|projections)\//;

/** The records in the files of a Workspace, without its databases, which SQLite checks by itself. */
async function filesIn(place: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await walkLiveTree(place)) {
    const { path } = entry;
    if (entry.kind !== 'file' || /-(?:wal|shm|journal)$/.test(path)) continue;
    if (MADE_AGAIN.test(relative(place, path))) continue;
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

/** What Git writes into a new repository and does not need, so nothing is lost with it. */
const SPARE_OF_GIT =
  /^knowledge\/notebook\.git\/(?:description|info\/exclude|refs\/heads|hooks\/.+)$/;
/** What Core keeps of the work of a Worker. A backup without it names the Turn (`A-STO-30`). */
const OF_WORKERS = /^(?:evidence\/backend|threads\/[^/]+\/turns)\//;
/** How Core names the records of each other part of a Workspace. */
const RECORDS: Readonly<Record<string, string>> = {
  artifacts: 'Artifacts',
  knowledge: 'Knowledge',
  'light-apps': 'Light Apps',
  runtime: 'Worker records',
};
/** One file of each kind of record without which there is no whole copy of the Workspace. */
const NEEDED = [
  /^artifacts\/.+\/payload$/,
  /^artifacts\/.+\/version-record\.json$/,
  /^knowledge\/notebook\.git\/objects\//,
  /^knowledge\/raw\//,
  /^light-apps\//,
  /^runtime\//,
];

/** Parts the files of the Workspace by whether a copy without this content is still whole. */
async function filesByNeed(place: string, how: string, isSpare: (path: string) => boolean) {
  // Git reads only that this file is there, because the names of the revisions are in another one.
  const isUnread = (path: string) => how === 'changed' && path === 'knowledge/notebook.git/HEAD';
  const spare: string[] = [];
  const needed: string[] = [];
  for (const file of await filesIn(place)) {
    const path = relative(place, file);
    (isSpare(path) || isUnread(path) ? spare : needed).push(file);
  }
  expect(spare).not.toEqual([]);
  const parts = new Set(needed.map((file) => relative(place, file).split('/')[0]));
  expect([...parts]).toEqual(expect.arrayContaining(Object.keys(RECORDS)));
  return { spare, needed };
}

async function neededFile(place: string, kind: RegExp): Promise<string> {
  const file = (await filesIn(place)).find((path) => kind.test(relative(place, path)));
  if (!file) throw new Error(`The Workspace has no file of the kind ${kind}.`);
  return file;
}

/** Ends Core at a moment of a request that has not answered yet. */
async function killDuring(core: Core, request: Promise<unknown>, moment: () => Promise<boolean>) {
  let answered = false;
  const ended = request
    .catch(() => undefined)
    .finally(() => {
      answered = true;
    });
  while (!answered && !(await moment()));
  expect(answered, 'The request ended before the crash.').toBe(false);
  await core.kill();
  await ended;
}

const namesIn = (path: string) => readdir(path).catch(() => [] as string[]);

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
    async (how, fault) => {
      // A-STO-30, A-STO-43, A-FLT-57
      const core = await start(await copyRoot(written));
      const place = await placeOf(core);
      const { spare, needed } = await filesByNeed(
        place,
        how,
        (path) => SPARE_OF_GIT.test(path) || OF_WORKERS.test(path)
      );
      for (const file of needed) {
        const path = relative(place, file);
        const refused = await whileDamaged(file, fault, () => capture(core));
        expect(refused, path).toMatchObject({
          status: 409,
          body: {
            code: 'recovery_required',
            message: expect.stringContaining(RECORDS[path.split('/')[0]!]!),
          },
        });
      }

      // The other files are all damaged now, and the backup still gives everything back.
      const backupId = newBackupId();
      const taken = spare.reduceRight(
        (work, path) => () => whileDamaged(path, fault, work),
        () => capture(core, backupId)
      );
      const names = spare.map((path) => relative(place, path)).join('\n');
      expect((await taken()).status, names).toBe(200);
      await archive(core);
      const { workspaceId, owner } = team;
      const restored = await call(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, team.administrator.session)
      );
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

    let core = await start(before.dataRoot);
    const place = await placeOf(core);
    const leave = async () => {
      for (const path of [join(accepted, 'versions', '2'), join(fresh, 'versions', '1')])
        await cp(join(moved, 'artifacts', path), join(place, 'artifacts', path), {
          recursive: true,
        });
    };
    const holds = async (text: string) => {
      const found: string[] = [];
      for (const { path, bytes } of snapshotDataRoot(core).files) {
        if (/-(?:wal|shm|journal)$/.test(path)) continue;
        if (bytes.subarray(0, 15).toString() !== 'SQLite format 3' && bytes.includes(text))
          found.push(relative(core.dataRoot, path));
      }
      return found.sort();
    };
    await leave();
    expect(await holds('Lost osprey')).not.toEqual([]);
    const backupId = newBackupId();
    expect(ok(await capture(core, backupId)).disposition).toBe('sealed');
    expect(await holds('Lost osprey')).toEqual([]);
    await archive(core);
    const restore = await reviewedRestore(core, workspaceId, backupId, team.administrator.session);
    expect(ok(await call(core, 'workspace.backup-restore', restore)).disposition).toBe('restored');
    expect(await holds('Lost osprey')).toEqual([]);
    const listed = JSON.stringify(ok(await asOwner(core, 'artifact.list', {})));
    expect(listed).toContain(accepted);
    expect(listed).not.toContain(fresh);

    await leave();
    await core.kill();
    core = await start(core.dataRoot);
    expect(await holds('Lost osprey')).toEqual([]);
    expect(await holds('Accepted merlin')).not.toEqual([]);
  }, 120_000);
});

/** Every file that one export wrote, except its own description. */
async function filesOf(core: Core, { exportId }: { readonly exportId: string }) {
  const files = new Map<string, string>();
  const root = join(exportsOf(core), exportId);
  for (const { kind, path } of await walkLiveTree(root)) {
    if (kind !== 'file') continue;
    const text = await readFile(path, 'utf8');
    if (!text.includes(exportId)) files.set(relative(root, path), text);
  }
  expect(files.size).toBeGreaterThan(0);
  return files;
}

/** The lines that a later export does not have in the same file. Each export also adds its own records. */
function lostLines(whole: ReadonlyMap<string, string>, later: ReadonlyMap<string, string>) {
  return [...whole].flatMap(([path, text]) => {
    const kept = new Set(later.get(path)?.split('\n'));
    return text
      .split('\n')
      .filter((line) => !kept.has(line))
      .map((line) => `${path}: ${line}`);
  });
}

describe('an export of a Workspace', () => {
  /** One deployment for the cases that only add exports to it. */
  let exporting: Core;
  beforeAll(async () => {
    exporting = await start(await copyRoot(written));
  });
  // Every copy of the deployment has the port of the same Host, so only one can run.
  afterAll(stopCores);

  it.each(FAULTS)(
    'is refused or complete when a file was %s before it',
    async (how, fault) => {
      // A-POL-25, A-STO-95
      const core = exporting;
      const place = await placeOf(core);
      const send = () => exportUnder(core, randomUUID());
      const whole = await filesOf(core, ok(await send()));
      const { spare, needed } = await filesByNeed(place, how, (path) => SPARE_OF_GIT.test(path));
      for (const file of needed)
        expect(await whileDamaged(file, fault, send), relative(place, file)).toMatchObject({
          status: 503,
          body: { code: 'workspace_export_unavailable' },
        });
      const complete = spare.reduceRight(
        (work, path) => () => whileDamaged(path, fault, work),
        send
      );
      expect(lostLines(whole, await filesOf(core, ok(await complete())))).toEqual([]);
    },
    300_000
  );

  it('needs a request of its own', async () => {
    // A-PRT-101
    const core = exporting;
    const before = await exportsIn(core);
    const reply = await core.request(
      '/api/app/operations/workspace.export',
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: team.workspaceId }),
      },
      team.administrator.session
    );
    expect(reply.status).toBe(400);
    expect(await exportsIn(core)).toEqual(before);
  });

  it('is one export, also for a person who leaves and asks again', async () => {
    // A-PRT-104, A-FLT-60
    const core = exporting;
    const before = await exportsIn(core);
    const made: string[] = [];
    for (const part of EXPORT_PARTS) {
      const requestId = randomUUID();
      const left = new AbortController();
      let answered = false;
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
        .then(() => {
          answered = true;
        })
        .catch(() => undefined);
      while (!answered && !(await isStaged(core, part)));
      expect(answered, 'The export ended before the person left.').toBe(false);
      left.abort();
      await first;
      const { exportId } = ok(await exportUnder(core, requestId));
      expect(ok(await exportUnder(core, requestId)).exportId).toBe(exportId);
      made.push(exportId);
    }
    expect(await exportsIn(core)).toEqual([...before, ...made].sort());
  });

  it('is one export under one request, wherever a crash interrupts it', async () => {
    // A-PRT-104, A-FLT-57, A-FLT-60
    let core = exporting;
    const earlier = ok(await exportUnder(core, randomUUID()));
    const before = await exportsIn(core);
    const requestId = randomUUID();
    for (const part of EXPORT_PARTS) {
      await killDuring(core, exportUnder(core, requestId), () => isStaged(core, part));
      core = await start(core.dataRoot);
    }
    const { exportId } = ok(await exportUnder(core, requestId));
    await core.kill();
    // A crash can also come when Core has recorded the export and has not put it at its place yet.
    const staged = join(stagedExportsOf(core), exportId);
    await mkdir(staged, { recursive: true, mode: 0o700 });
    await rename(join(exportsOf(core), exportId), join(staged, 'export'));
    core = await start(core.dataRoot);

    expect(ok(await exportUnder(core, requestId)).exportId).toBe(exportId);
    expect(await exportsIn(core)).toEqual([...before, exportId].sort());
    expect(lostLines(await filesOf(core, earlier), await filesOf(core, { exportId }))).toEqual([]);
    expect(await readAll(core)).toEqual(original);
  });
});

/** The directories of an export that is not finished: the copy that it reads, and what it writes. */
const EXPORT_PARTS = ['source', 'export'] as const;

const exportsOf = ({ dataRoot }: Core) =>
  join(dataRoot, 'server', 'exports', 'workspaces', team.workspaceId);
const stagedExportsOf = ({ dataRoot }: Core) =>
  join(dataRoot, 'server', 'exports', '.staging', 'workspaces', team.workspaceId);

async function isStaged(core: Core, part: (typeof EXPORT_PARTS)[number]): Promise<boolean> {
  for (const exportId of await namesIn(stagedExportsOf(core)))
    if ((await namesIn(join(stagedExportsOf(core), exportId))).includes(part)) return true;
  return false;
}

/** Asks for an export of the Workspace under one request. */
const exportUnder = (core: Core, requestId: string) =>
  call(core, 'workspace.export', { workspaceId: team.workspaceId }, undefined, requestId);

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
    const revision = await archive(core);
    for (const kind of NEEDED) {
      const file = await neededFile(place, kind);
      const refused = await whileDamaged(file, change, () => remove(core, revision));
      expect(refused, String(kind)).toMatchObject({
        status: 409,
        body: { code: 'recovery_required' },
      });
      expect(await readAll(core), String(kind)).toEqual(original);
    }
    // Once everything can be read, a new request ends it.
    ok(await remove(core, revision));
    const { items } = ok(await call(core, 'workspace.list', {}, team.owner.session));
    expect(JSON.stringify(items)).not.toContain(team.workspaceId);
  }, 300_000);

  it('is complete under one request, wherever a crash interrupts it', async () => {
    // A-FLT-57, A-FLT-58
    const first = await start(await copyRoot(written));
    const revision = await archive(first);
    await first.stop();
    const below = ({ dataRoot }: Core, ...path: readonly string[]) =>
      namesIn(join(dataRoot, 'server', ...path, team.workspaceId));
    /** What Core makes or removes, one after the other. A new state of it is the moment of the crash. */
    const steps: Readonly<Record<string, (core: Core, place: string) => Promise<string[]>>> = {
      'the last copy': (core) => below(core, 'backups', 'workspaces'),
      'the closure': (core) => below(core, 'exports', 'workspace-closures'),
      'the removal of the files': (_core, place) => namesIn(place),
    };
    for (const [what, step] of Object.entries(steps)) {
      let core = await start(await copyRoot(first.dataRoot));
      const place = await placeOf(core);
      const before = (await step(core, place)).length;
      const requestId = randomUUID();
      await killDuring(
        core,
        remove(core, revision, requestId),
        async () => (await step(core, place)).length !== before
      );
      core = await start(core.dataRoot);
      const { deletion } = ok(await remove(core, revision, requestId));
      expect(deletion.status, what).toBe('deleted');
      await expect
        .poll(() => stat(place).catch(() => undefined), { message: what })
        .toBeUndefined();
      await core.stop();
    }
  });
});

/** Bytes that stand for damage. They are found again wherever Core keeps what it found. */
const DAMAGE = 'What a failing disk left behind';

/** The files of the Data Root that hold the damage. */
async function filesWithDamage(core: Core): Promise<string[]> {
  return snapshotDataRoot(core)
    .files.filter(({ bytes }) => bytes.includes(DAMAGE))
    .map(({ path }) => path);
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

function preview(core: Core, backupId: string, acceptDamagedState?: string) {
  return restorePreview(
    core,
    {
      workspaceId: team.workspaceId,
      backupId,
      ...(acceptDamagedState ? { acceptDamagedState } : {}),
    },
    team.administrator.session
  );
}

describe('a damaged Workspace', () => {
  it.each(['a file', 'the database'] as const)(
    'is replaced by a good backup once a person accepts the damage of %s',
    async (what) => {
      // A-FLT-64, A-STO-101
      let core = await start(await copyRoot(written));
      const backupId = newBackupId();
      ok(await capture(core, backupId));
      await archive(core);
      const path =
        what === 'a file'
          ? await neededFile(await placeOf(core), NEEDED[0]!)
          : await databaseIn(core);
      await core.stop();
      await damage(path);
      core = await start(core.dataRoot);

      // Core says what is damaged and what happens to it. It changes nothing before a person agrees.
      const offer = await preview(core, backupId);
      expect(offer.canRestore).toBe(false);
      expect(offer.blockers).toContainEqual(
        expect.objectContaining({ code: 'live_damage_unaccepted' })
      );
      const { failedChecks, damageDigest } = offer.kept;
      expect(failedChecks.length).toBeGreaterThan(0);
      expect(damageDigest).toMatch(/^sha256:/);
      expect(offer.kept).toMatchObject({
        kind: 'sealed_damaged_original',
        requiresDamageAcceptance: true,
        damageAcceptanceLabel:
          'I understand that nobody can open, download or restore the damaged original.',
      });
      const wrongDigest = `sha256:${'0'.repeat(64)}`;
      expect(wrongDigest).not.toBe(damageDigest);
      const other = await preview(core, backupId, wrongDigest);
      expect(other.canRestore).toBe(false);
      expect(other.kept).toEqual(offer.kept);
      expect(await filesWithDamage(core)).toEqual([path]);

      const { workspaceId } = team;
      const input = await reviewedRestore(
        core,
        workspaceId,
        backupId,
        team.administrator.session,
        damageDigest
      );
      const refused = await call(
        core,
        'workspace.backup-restore',
        {
          ...input,
          acceptDamagedState: wrongDigest,
        },
        team.administrator.session,
        randomUUID()
      );
      expect(refused).toMatchObject({
        status: 409,
        body: { code: 'workspace_damaged', details: { damageDigest, failedChecks } },
      });
      expect(await filesWithDamage(core)).toEqual([path]);
      const restored = await call(
        core,
        'workspace.backup-restore',
        input,
        team.administrator.session,
        randomUUID()
      );
      expect(ok(restored).disposition).toBe('restored');
      await core.stop();
      core = await start(core.dataRoot);
      // A-KNW-28 and A-POL-35 use the masks and membership of the copy.
      expect(await readAll(core)).toEqual(original);
      const memberHasAccess = await sees(core, team.member.session);

      // What Core found is kept once, and no operation reads it or restores it.
      const kept = await filesWithDamage(core);
      expect(kept).toHaveLength(1);
      const keptId = /wsbak_[^/]+/.exec(kept[0]!)?.[0];
      expect(keptId).toBeDefined();
      const revision = await archive(core);
      for (const operation of ['workspace.backup-verify', 'workspace.backup-download']) {
        const reply = await call(core, operation, { workspaceId, backupId: keptId });
        expect(reply, operation).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
        expect(reply.raw).not.toContain(DAMAGE);
      }
      const { candidates } = ok(
        await call(core, 'workspace.backup-restore-preview', { workspaceId })
      );
      expect(candidates.nonRestorableBackupIds).toContain(keptId);
      expect(candidates.restorable).not.toContainEqual(
        expect.objectContaining({ backupId: keptId })
      );
      const sealed = await call(core, 'workspace.backup-restore-preview', {
        workspaceId,
        backupId: keptId,
      });
      expect(sealed).toMatchObject({ status: 409, body: { code: 'conflict' } });
      expect(sealed.body.selected).toBeUndefined();

      // A choice reviewed for the good backup cannot authorize the sealed original.
      const reviewed = await reviewedRestore(
        core,
        workspaceId,
        backupId,
        team.administrator.session
      );
      const substituted = await call(core, 'workspace.backup-restore', {
        ...reviewed,
        backupId: keptId,
      });
      expect(substituted).toMatchObject({
        status: 409,
        body: { code: 'conflict', details: { reason: 'restore_choice_changed' } },
      });
      expect(await filesWithDamage(core)).toEqual(kept);
      expect(memberHasAccess).toBe(true);

      // It is a part of the Workspace, and ends with it.
      ok(await remove(core, revision));
      expect(await filesWithDamage(core)).toEqual([]);
    },
    300_000
  );

  it('is not replaced when more is damaged than the person accepted', async () => {
    // A-FLT-64
    const core = await start(await copyRoot(written));
    const backupId = newBackupId();
    ok(await capture(core, backupId));
    const place = await placeOf(core);
    const [first, second] = [
      await neededFile(place, NEEDED[0]!),
      await neededFile(place, NEEDED[3]!),
    ];
    await archive(core);
    await damage(first);
    const { kept } = await preview(core, backupId);
    expect(kept).toMatchObject({
      kind: 'sealed_damaged_original',
      damageDigest: expect.stringMatching(/^sha256:/),
    });
    const input = await reviewedRestore(
      core,
      team.workspaceId,
      backupId,
      team.administrator.session,
      kept.damageDigest
    );
    await damage(second);
    const later = await call(core, 'workspace.backup-restore', input);
    expect(later).toMatchObject({
      status: 409,
      body: { code: 'conflict', details: { reason: 'restore_choice_changed' } },
    });
    const changed = await preview(core, backupId);
    expect(changed.canRestore).toBe(false);
    expect(changed.kept.damageDigest).toMatch(/^sha256:/);
    expect(changed.kept.damageDigest).not.toBe(kept.damageDigest);
    expect((await filesWithDamage(core)).sort()).toEqual([first, second].sort());
  }, 300_000);
});
