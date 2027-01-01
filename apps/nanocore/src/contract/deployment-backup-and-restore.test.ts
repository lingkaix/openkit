// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, renameSync } from 'node:fs';
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  type Reply,
  readStandingConfig,
  runRestoreCommand,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { openThreeNotebooks, THREE_NOTEBOOKS } from '../test-support/three-notebooks.js';
import {
  type ContentRead,
  IMPORTED_BYTES,
  page,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];
let original: readonly unknown[];
let knowledge: { readonly reads: readonly ContentRead[]; readonly bodies: readonly unknown[] };
/** A complete backup next to its stopped deployment, which changed after the backup. */
let made: { readonly dataRoot: string; readonly backupRoot: string };

function start(dataRoot: string): Promise<Core> {
  return startCore({ dataRoot, mode: 'server' });
}

/** Calls one operation, and waits while a backup that Core takes by itself holds the storage. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller = team.administrator.session
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller);
    if (reply.body?.code !== 'workspace_frozen' || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readContent(
  core: Core,
  reads = content,
  caller: Caller = team.administrator.session
): Promise<unknown[]> {
  const bodies: unknown[] = [];
  for (const { operation, input, marker } of reads) {
    const reply = await call(core, operation, input, caller);
    expect(ok(reply) && reply.raw).toContain(marker);
    bodies.push(reply.body);
  }
  return bodies;
}

/** Copies the backup to a place of its own and gives a new deployment path next to it. */
async function workCopy() {
  const backupRoot = await copyRoot(made.backupRoot);
  return { backupRoot, dataRoot: join(dirname(backupRoot), 'restored') };
}

const restore = ({
  backupRoot,
  dataRoot,
  replaces,
}: {
  backupRoot: string;
  dataRoot: string;
  replaces?: string;
}) =>
  runRestoreCommand(
    '--backup-root',
    backupRoot,
    '--data-root',
    dataRoot,
    ...(replaces === undefined ? [] : ['--replaces', replaces])
  );

/** Every file below a directory, which may not exist. */
async function filesIn(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name));
}

/** The largest database of a backup, and the file that holds the bytes of the imported file. */
async function contentFiles(root: string): Promise<string[]> {
  const largest = new Map<boolean, { readonly path: string; readonly size: number }>();
  for (const path of await filesIn(root)) {
    const bytes = await readFile(path);
    const database = bytes.subarray(0, 15).toString() === 'SQLite format 3';
    if (!database && !bytes.includes(IMPORTED_BYTES)) continue;
    if (bytes.length > (largest.get(database)?.size ?? -1))
      largest.set(database, { path: relative(root, path), size: bytes.length });
  }
  expect([...largest.keys()].sort(), 'a database and a file with imported bytes').toEqual([
    false,
    true,
  ]);
  return [...largest.values()].map(({ path }) => path);
}

beforeAll(async () => {
  provider = await startModelProvider();
  team = await seedTeam();
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner);
  const reads = await writeKnowledge(core, workspaceId, owner);
  knowledge = { reads, bodies: await readContent(core, reads) };
  await core.stop();
  core = await start(team.dataRoot);
  original = await readContent(core);
  const { backupId } = ok(await call(core, 'backup.create', {}));
  ok(await call(core, 'backup.verify', { backupId }));
  const serverAudit = ok(await call(core, 'audit.server-list', { limit: 100 }));
  expect(serverAudit.auditEvents).toContainEqual(
    expect.objectContaining({
      action: 'backup.create',
      outcome: 'succeeded',
      resource: `data-root-backup:${backupId}`,
      summary: 'Data-root backup created.',
    })
  );
  ok(await call(core, 'workspace.create', { name: 'Created after the backup' }));
  await core.stop();
  made = {
    dataRoot: core.dataRoot,
    backupRoot: join(`${core.dataRoot}.backups`, backupId),
  };
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('a backup of the whole deployment', () => {
  it('gives back all accepted content and every account on an empty place, without later changes', async () => {
    // A-FLT-57, A-STO-31
    const target = await workCopy();
    const manifest = JSON.parse(
      await readFile(join(target.backupRoot, 'openkit-data-root-backup.json'), 'utf8')
    ) as { backupCompletedAt: string };
    const { code, output } = await restore({ ...target, replaces: made.dataRoot });
    expect(code, output).toBe(0);
    const report = JSON.parse(output) as {
      backupCreatedAt: string;
      notice: string;
      restored: boolean;
    };
    expect(report.restored).toBe(true);
    expect(report.backupCreatedAt).toBe(manifest.backupCompletedAt);
    expect(report.notice).toContain(manifest.backupCompletedAt);
    expect(report.notice).toContain(
      'Every forget and mask made after this backup was lost and must be made again.'
    );
    let core = await start(target.dataRoot);
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await start(target.dataRoot);
      }
      const restoredAdmin = await openSession(core, 'administrator', 'sign-in');
      expect(await readContent(core, content, restoredAdmin.session)).toEqual(original);
      expect(await readContent(core, knowledge.reads, restoredAdmin.session)).toEqual(
        knowledge.bodies
      );
      const { workspaceId, owner, member, outsider } = team;
      for (const [name, person] of Object.entries({ owner, member, outsider })) {
        const { userId, session } = await openSession(core, name);
        expect(userId).toBe(person.userId);
        const { status } = await core.call('workspace.read', { workspaceId }, session);
        expect(status, name).toBe(name === 'outsider' ? 403 : 200);
      }
      const listed = await call(core, 'workspace.list', {}, restoredAdmin.session);
      expect(ok(listed) && listed.raw).not.toContain('Created after the backup');
    }
  });

  it('gives back the text of each notebook and what waits for a decision', async () => {
    // A-FLT-57, A-KNW-26
    const dataRoot = await copyRoot(made.dataRoot);
    await arrangeConversationPolicy(dataRoot, team.administrator.userId);
    const open = (root: string) => startCore({ dataRoot: root, mode: 'server', identified: true });
    let core = await open(dataRoot);
    await configureModelProvider(core, team.administrator.session, provider);
    // Memory is used from a private conversation of its person.
    const mine = { workspaceId: team.workspaceId, name: 'Mine' };
    ok(await core.call('thread.create', mine, team.owner.session));
    const notebooks = openThreeNotebooks({ core: () => core, provider, team });
    const waiting = new Map<string, Awaited<ReturnType<typeof notebooks.Memory.propose>>>();
    for (const name of THREE_NOTEBOOKS) {
      const notebook = notebooks[name];
      const first = await notebook.propose({ crane: 'Lifts granite.' });
      ok(await notebook.decide(first, 'accepted'));
      waiting.set(name, await notebook.propose({ crane: 'Lifts timber.' }));
    }
    const { backupId } = ok(await call(core, 'backup.create', {}));
    for (const name of THREE_NOTEBOOKS)
      ok(await notebooks[name].decide(waiting.get(name)!, 'rejected'));
    await core.stop();

    const restored = join(dirname(dataRoot), 'restored');
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const { code, output } = await restore({ backupRoot, dataRoot: restored, replaces: dataRoot });
    expect(code, output).toBe(0);
    core = await open(restored);
    const restoredTeam = {
      ...team,
      administrator: await openSession(core, 'administrator', 'sign-in'),
      owner: await openSession(core, 'owner', 'sign-in'),
    };
    const restoredNotebooks = openThreeNotebooks({
      core: () => core,
      provider,
      team: restoredTeam,
    });
    for (const name of THREE_NOTEBOOKS) {
      const notebook = restoredNotebooks[name];
      const seen = waiting.get(name)!;
      expect(await notebook.holding('granite'), name).toEqual(['crane']);
      expect(await notebook.read(seen.proposalId), name).toEqual(seen);
      ok(await notebook.decide(seen, 'accepted'));
      expect(await notebook.holding('timber'), name).toEqual(['crane']);
    }
  });

  it.each(['changed', 'missing'])('is refused when one of its files is %s', async (how) => {
    // A-FLT-58, A-STO-31
    const paths = await contentFiles(made.backupRoot);
    for (const path of paths) {
      const target = await workCopy();
      const file = join(target.backupRoot, path);
      await (how === 'changed' ? appendFile(file, 'x') : unlink(file));
      const { code, output } = await restore({ ...target, replaces: 'none' });
      expect(code, `${path}: ${output}`).not.toBe(0);
      expect(await filesIn(target.dataRoot)).toEqual([]);
      // The refusal does not stand in the way of an intact backup.
      const retry = await restore({
        backupRoot: made.backupRoot,
        dataRoot: target.dataRoot,
        replaces: made.dataRoot,
      });
      expect(retry.code, retry.output).toBe(0);
    }
  });

  it('is not called intact by the running server when one of its files is changed or missing', async () => {
    // A-FLT-58
    const core = await start(await copyRoot(made.dataRoot));
    const backupId = basename(made.backupRoot);
    const backupRoot = join(`${core.dataRoot}.backups`, backupId);
    await cp(made.backupRoot, backupRoot, { recursive: true, preserveTimestamps: true });
    const verify = () => call(core, 'backup.verify', { backupId });
    ok(await verify());
    for (const path of await contentFiles(backupRoot)) {
      const file = join(backupRoot, path);
      const original = await readFile(file);
      for (const damage of [() => appendFile(file, 'x'), () => unlink(file)]) {
        await damage();
        expect(await verify(), path).toMatchObject({
          status: 400,
          body: { code: 'data_root_backup_verify_failed' },
        });
        await writeFile(file, original);
        ok(await verify());
      }
    }
  });

  it('is not made of a deployment with a damaged database, and the refusal names what is damaged', async () => {
    // A-STO-34, A-STO-30
    const { workspaceId } = team;
    const dataRoot = await copyRoot(made.dataRoot);
    const databases = (await filesIn(join(dataRoot, 'workspaces', workspaceId))).filter((path) =>
      path.endsWith('.sqlite')
    );
    expect(databases).not.toEqual([]);
    for (const path of databases) {
      const original = await readFile(path);
      const middle = Math.floor(original.length / 2 / 4096) * 4096;
      for (const at of [0, middle]) {
        await writeFile(path, Buffer.from(original).fill(0xa5, at, at + 4096));
        const core = await start(dataRoot);
        const { status, body } = await call(core, 'backup.create', {});
        const left = await filesIn(`${dataRoot}.backups`);
        await core.stop();
        expect(status, path).toBe(400);
        expect(body.message).toContain(workspaceId);
        expect(left).toEqual([]);
        await writeFile(path, original);
      }
    }
    const core = await start(dataRoot);
    ok(await call(core, 'backup.create', {}));
    await core.stop();
  });

  it('does not touch a deployment that is running', async () => {
    // A-FLT-58, A-STO-33
    const { backupRoot } = await workCopy();
    const dataRoot = await copyRoot(made.dataRoot);
    const core = await start(dataRoot);
    const { code, output } = await restore({ backupRoot, dataRoot });
    expect(code, output).not.toBe(0);
    expect(output).toContain('while NanoCore appears to be running');
    const listed = await call(core, 'workspace.list', {});
    expect(ok(listed) && listed.raw).toContain('Created after the backup');
    await core.stop();
  });

  it('is one moment of the deployment, while people go on working', async () => {
    // A-STO-34, A-FLT-57
    const dataRoot = await copyRoot(made.dataRoot);
    await placeVaultKey(dataRoot);
    await arrangeConversationPolicy(dataRoot, team.administrator.userId);
    let core = await start(dataRoot);
    await configureModelProvider(core, team.administrator.session, provider);
    /** What Core accepted so far: how it is read again, and what the answer shows. */
    const accepted: { operation: string; input: object; reader: Caller; marker: string }[] = [];
    let atWork = true;
    /** How many changes of each kind Core accepted. */
    const changes: number[] = [];
    const work = async (write: (turn: number) => Promise<void>) => {
      const kind = changes.push(0) - 1;
      for (let turn = 0; atWork; turn += 1) {
        await write(turn);
        changes[kind] = turn + 1;
      }
    };
    /** Waits until Core accepted one more change of every kind. */
    const everybodyWrote = async () => {
      const before = [...changes];
      const isWritten = () => changes.every((count, kind) => count > before[kind]!);
      await expect.poll(isWritten, { timeout: 60_000 }).toBe(true);
    };
    const { administrator, owner, member, outsider, workspaceId } = team;
    const remember = ({ session, userId }: Person) => {
      let baseRevision: string | null = null;
      return work(async (turn) => {
        const pageId = `page-${turn}`;
        const marker = `Fact ${turn} of ${userId}`;
        const content = page('Fact', marker, { kind: 'user', userId });
        const input = { baseRevision, pageId, summary: 'Remember it', content };
        baseRevision = ok(await core.call('memory.create', input, session)).notebookRevision;
        accepted.push({ operation: 'memory.read', input: { pageId }, reader: session, marker });
      });
    };
    const keepSecrets = work(async () => {
      const material = `fixture-secret-${randomUUID()}`;
      const { session: reader } = administrator;
      const secret = { workspaceId, secretKind: 'api-key', material };
      const { referenceId: marker } = ok(await call(core, 'vault.secret-create', secret, reader));
      const operation = 'vault.reference-list';
      accepted.push({ operation, input: { workspaceId }, reader, marker });
    });
    // The Knowledge Manager of the server adds one page in each run.
    const { id: place } = ok(await call(core, 'workspace.create', { name: 'Administration' }));
    const upkeep = work(async (turn) => {
      const marker = `harbour-${turn}`;
      const file = { path: `${marker}.md`, content: page('Harbour', marker, { kind: 'server' }) };
      provider.answer = (request) => ({
        toolCalls: [
          lastToolResult(request) === undefined
            ? { name: 'knowledge_notebook_edit', arguments: { changes: [file] } }
            : { name: 'knowledge_notebook_update', arguments: { summary: `Add ${marker}.` } },
        ],
      });
      const { session: reader } = administrator;
      const server = async (operation: string, given: Readonly<Record<string, unknown>>) =>
        ok(await core.call(`knowledge.server.${operation}`, given, reader));
      const { proposalId } = await server('maintain', { instruction: `Add ${marker}.` });
      const { candidateRevision } = await server('proposal.read', {
        proposalId,
      });
      const proposal = { proposalId, candidateRevision };
      await server('proposal.decide', { ...proposal, decision: 'accepted' });
      const input = { workspaceId: place, query: marker, sourceScope: 'server' };
      accepted.push({ operation: 'knowledge.retrieval', input, reader, marker });
    });
    // A change of the configuration is published through config.apply, and Core keeps its Audit in a database.
    /** How many changes of the configuration the Audit of a deployment names. */
    const recordedChanges = async (from: Core, caller: Caller) => {
      let count = 0;
      for (let cursor: string | undefined; ; ) {
        const input = { limit: 100, ...(cursor === undefined ? {} : { cursor }) };
        const listed = ok(await call(from, 'audit.server-list', input, caller));
        const actions = listed.auditEvents.map(({ action }: { action: string }) => action);
        count += actions.filter((action: string) => action === 'config.apply').length;
        if (!listed.nextCursor) return count;
        cursor = listed.nextCursor;
      }
    };
    const initialChanges = await recordedChanges(core, administrator.session);
    const configure = work(async (turn) => {
      const origin = `https://web-${turn}.example.invalid`;
      const { session } = administrator;
      const current = await readStandingConfig(core, session, SERVER_RUNTIME_KEY);
      const server = {
        ...(current.document?.server ?? {}),
        cors: { origins: [WEB_ORIGIN, origin] },
      };
      await applyStandingConfig(
        core,
        session,
        SERVER_RUNTIME_KEY,
        { ...current.document, server },
        current,
        `Allow origin ${origin}`
      );
    });
    const people = Promise.all([
      keepSecrets,
      upkeep,
      configure,
      ...[owner, member, outsider].map(remember),
    ]);
    const backups: { backupId: string; before: typeof accepted }[] = [];
    try {
      for (let round = 0; round < 2; round += 1) {
        await everybodyWrote();
        const before = [...accepted];
        const { backupId } = ok(await call(core, 'backup.create', {}));
        backups.push({ backupId, before });
      }
    } finally {
      atWork = false;
      await people;
      await core.stop();
    }
    for (const { backupId, before } of backups) {
      const restored = join(dirname(dataRoot), `restored-${backupId}`);
      const backupRoot = join(`${dataRoot}.backups`, backupId);
      const { code, output } = await restore({
        backupRoot,
        dataRoot: restored,
        replaces: dataRoot,
      });
      expect(code, output).toBe(0);
      core = await start(restored);
      const reopenedSessions = new Map<Caller, Caller>([
        [administrator.session, (await openSession(core, 'administrator', 'sign-in')).session],
        [owner.session, (await openSession(core, 'owner', 'sign-in')).session],
        [member.session, (await openSession(core, 'member', 'sign-in')).session],
        [outsider.session, (await openSession(core, 'outsider', 'sign-in')).session],
      ]);
      const reopenedAdmin = reopenedSessions.get(administrator.session)!;
      for (const { operation, input, reader, marker } of before) {
        const reply = await core.call(
          operation,
          { ...input },
          reopenedSessions.get(reader) ?? reader
        );
        expect(ok(reply) && reply.raw).toContain(marker);
      }
      const { document: restoredServerRuntime } = await readStandingConfig(
        core,
        reopenedAdmin,
        SERVER_RUNTIME_KEY
      );
      const last = /web-(\d+)\.example/.exec(JSON.stringify(restoredServerRuntime));
      expect((await recordedChanges(core, reopenedAdmin)) - initialChanges).toBe(
        Number(last?.[1]) + 1
      );
      await core.stop();
    }
  });

  it('that a crash interrupts is refused by a restore, and does not stop the next start', async () => {
    // A-FLT-57, A-FLT-59
    const dataRoot = await copyRoot(made.dataRoot);
    let core = await start(dataRoot);
    let hasAnswered = false;
    const answer = call(core, 'backup.create', {})
      .catch(() => undefined)
      .finally(() => {
        hasAnswered = true;
      });
    // Files of the copy are there, and the manifest, which Core writes last, is not.
    let copied: string[] = [];
    while (!hasAnswered && copied.length === 0) {
      await new Promise(setImmediate);
      copied = await filesIn(`${dataRoot}.backups`);
    }
    expect(hasAnswered, 'Core answered before the crash.').toBe(false);
    await core.kill();
    expect(await answer).toBeUndefined();
    const [name, ...others] = await readdir(`${dataRoot}.backups`);
    expect(others).toEqual([]);
    const backupRoot = join(`${dataRoot}.backups`, name!);
    expect(await readdir(backupRoot)).not.toContain('openkit-data-root-backup.json');

    const target = join(dirname(dataRoot), 'restored');
    const { code, output } = await restore({ backupRoot, dataRoot: target, replaces: dataRoot });
    expect(code, output).not.toBe(0);
    expect(output).toContain('openkit-data-root-backup.json');
    expect(await filesIn(target)).toEqual([]);

    core = await start(dataRoot);
    expect(await readContent(core)).toEqual(original);
    ok(await call(core, 'backup.create', {}));
  });

  it('that a crash follows at once is restored whole, and does not stop the next start', async () => {
    // A-FLT-57, A-FLT-59
    const dataRoot = await copyRoot(made.dataRoot);
    let core = await start(dataRoot);
    const { backupId } = ok(await call(core, 'backup.create', {}));
    await core.kill();
    core = await start(dataRoot);
    expect(await readContent(core)).toEqual(original);
    await core.stop();
    const target = join(dirname(dataRoot), 'restored');
    const { code, output } = await restore({
      backupRoot: join(`${dataRoot}.backups`, backupId),
      dataRoot: target,
      replaces: dataRoot,
    });
    expect(code, output).toBe(0);
    core = await start(target);
    const reopenedAdmin = await openSession(core, 'administrator', 'sign-in');
    expect(await readContent(core, content, reopenedAdmin.session)).toEqual(original);
  });

  it('refuses a deployment backup when a closed User database was replaced on disk (A-STO-34, A3)', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    const core = await start(dataRoot);
    try {
      const { owner } = team;
      expect((await core.call('memory.list', {}, owner.session)).status).toBe(200);
      const first = ok(await call(core, 'backup.create', {}));
      const backupsDir = `${dataRoot}.backups`;
      const beforeBackups = (await readdir(backupsDir)).sort();
      expect(beforeBackups).toContain(first.backupId);

      // Move the closed User database aside and copy it back under the same name (new inode).
      const userDb = join(dataRoot, 'users', owner.userId, 'db', 'user.sqlite');
      renameSync(userDb, `${userDb}.away`);
      copyFileSync(`${userDb}.away`, userDb);

      const refusedRead = await core.call('memory.list', {}, owner.session);
      expect(refusedRead.status).toBe(503);

      const refusedBackup = await call(core, 'backup.create', {});
      expect(refusedBackup.status).toBe(400);
      expect(refusedBackup.body.code).toBe('data_root_backup_failed');
      expect((await readdir(backupsDir)).sort()).toEqual(beforeBackups);
      const failureAudit = ok(await call(core, 'audit.server-list', { limit: 100 }));
      expect(failureAudit.auditEvents).toContainEqual(
        expect.objectContaining({
          action: 'backup.create',
          outcome: 'failed',
          errorCode: 'data_root_backup_failed',
          summary: 'Data-root backup failed.',
        })
      );

      // Putting the original file back restores both memory.list and backup.create.
      renameSync(`${userDb}.away`, userDb);
      expect((await core.call('memory.list', {}, owner.session)).status).toBe(200);
      const second = ok(await call(core, 'backup.create', {}));
      expect(second.backupId).not.toBe(first.backupId);
    } finally {
      await core.stop();
    }
  });

  it('restores a pre-Server-Knowledge backup over a deployment that used Server Knowledge, and refuses a backup missing a recorded Server Knowledge store even on an empty target', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    await arrangeConversationPolicy(dataRoot, team.administrator.userId);
    let core = await start(dataRoot);
    await configureModelProvider(core, team.administrator.session, provider);
    // The backup does not hold every Workspace of this list, and the order of the list says nothing.
    const { workspace: inTheBackup } = ok(await call(core, 'workspace.list', {})).items.find(
      ({ workspace }: { workspace: { name: string } }) =>
        workspace.name !== 'Created after the backup'
    );
    provider.answer = (request) => ({
      toolCalls: [
        lastToolResult(request) === undefined
          ? {
              name: 'knowledge_notebook_edit',
              arguments: {
                changes: [
                  {
                    path: 'beacon.md',
                    content: page('Beacon', 'The beacon flashes twice.', { kind: 'server' }),
                  },
                ],
              },
            }
          : { name: 'knowledge_notebook_update', arguments: { summary: 'Add beacon.' } },
      ],
    });
    const maintained = ok(
      await call(core, 'knowledge.server.maintain', { instruction: 'Add beacon.' })
    );
    const proposal = ok(
      await call(core, 'knowledge.server.proposal.read', { proposalId: maintained.proposalId })
    );
    ok(
      await call(core, 'knowledge.server.proposal.decide', {
        proposalId: maintained.proposalId,
        candidateRevision: proposal.candidateRevision,
        decision: 'accepted',
      })
    );
    const { backupId: postUseBackupId } = ok(await call(core, 'backup.create', {}));
    await core.stop();
    expect(existsSync(join(dataRoot, 'server', 'knowledge', 'knowledge.sqlite'))).toBe(true);
    const liveMissingSk = await copyRoot(dataRoot);

    // 1. Restoring the earlier backup (taken before Server Knowledge was ever used) over the
    //    live deployment that used Server Knowledge succeeds and leaves Server Knowledge unused.
    const preUseRestore = await restore({ backupRoot: made.backupRoot, dataRoot });
    expect(preUseRestore.code, preUseRestore.output).toBe(0);
    expect(existsSync(join(dataRoot, 'server', 'knowledge', 'knowledge.sqlite'))).toBe(false);
    core = await start(dataRoot);
    const reopenedAdmin = await openSession(core, 'administrator', 'sign-in');
    const retrieval = ok(
      await call(
        core,
        'knowledge.retrieval',
        {
          workspaceId: inTheBackup.id,
          query: 'beacon',
          sourceScope: 'server',
        },
        reopenedAdmin.session
      )
    );
    expect(retrieval.selected).toEqual([]);
    expect(retrieval.notebookRevision).toBeNull();
    ok(await call(core, 'audit.server-list', { limit: 10 }, reopenedAdmin.session));
    expect(existsSync(join(dataRoot, 'server', 'knowledge', 'knowledge.sqlite'))).toBe(false);
    await core.stop();

    // 2. A backup whose core.sqlite records Server Knowledge but whose tree omits
    //    server/knowledge/knowledge.sqlite is refused even when restoring onto an empty target.
    const postUseBackupCopy = await copyRoot(join(`${dataRoot}.backups`, postUseBackupId));
    const manifestPath = join(postUseBackupCopy, 'openkit-data-root-backup.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      contentInventory: Array<{ path: string; bytes: number; digest: string }>;
      contentDigest: string;
    };
    const dropped = manifest.contentInventory.filter((entry) =>
      entry.path.startsWith('server/knowledge/knowledge.sqlite')
    );
    expect(dropped.length).toBeGreaterThan(0);
    for (const entry of dropped) {
      await unlink(join(postUseBackupCopy, entry.path));
    }
    manifest.contentInventory = manifest.contentInventory.filter(
      (entry) => !entry.path.startsWith('server/knowledge/knowledge.sqlite')
    );
    manifest.contentDigest = `sha256:${createHash('sha256')
      .update(JSON.stringify(manifest.contentInventory))
      .digest('hex')}`;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const emptyTarget = join(dirname(postUseBackupCopy), 'restored-missing-sk');
    const refused = await restore({
      backupRoot: postUseBackupCopy,
      dataRoot: emptyTarget,
      replaces: 'none',
    });
    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain('server/knowledge/knowledge.sqlite');
    expect(refused.output).not.toContain('server/db/core.sqlite');
    expect(await filesIn(emptyTarget)).toEqual([]);

    // 3. Creating a backup when a recorded Server Knowledge database file is missing refuses with
    //    the missing Server Knowledge path rather than blaming core.sqlite.
    await unlink(join(liveMissingSk, 'server', 'knowledge', 'knowledge.sqlite'));
    const missingSkCore = await start(liveMissingSk);
    try {
      const createRefused = await call(missingSkCore, 'backup.create', {});
      expect(createRefused.status).not.toBe(200);
      expect(createRefused.raw).toContain('server/knowledge/knowledge.sqlite');
      expect(createRefused.raw).not.toContain('server/db/core.sqlite');
    } finally {
      await missingSkCore.stop();
    }
  });

  it('refuses deployment backups made by an earlier version with a plain message before any change, keeping the backup intact', async () => {
    const target = await workCopy();
    const archive = fileURLToPath(
      new URL('../test-support/older-data-roots/v0.2.0-rc.4.tar.gz', import.meta.url)
    );
    const { stdout: earlierCoreBytes } = await promisify(execFile)(
      'tar',
      ['-xOzf', archive, './server/db/core.sqlite'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }
    );
    const coreDbFile = join(target.backupRoot, 'server', 'db', 'core.sqlite');
    await writeFile(coreDbFile, earlierCoreBytes);
    const coreDigest = `sha256:${createHash('sha256').update(earlierCoreBytes).digest('hex')}`;
    const manifestPath = join(target.backupRoot, 'openkit-data-root-backup.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      contentInventory: Array<{ path: string; bytes: number; digest: string }>;
      contentDigest: string;
    };
    const coreEntry = manifest.contentInventory.find(
      (entry) => entry.path === 'server/db/core.sqlite'
    );
    expect(coreEntry).toBeDefined();
    coreEntry!.bytes = earlierCoreBytes.byteLength;
    coreEntry!.digest = coreDigest;
    manifest.contentDigest = `sha256:${createHash('sha256')
      .update(JSON.stringify(manifest.contentInventory))
      .digest('hex')}`;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestBefore = await readFile(manifestPath);

    const refused = await restore({ ...target, replaces: 'none' });
    expect(refused.code, refused.output).not.toBe(0);
    expect(refused.output).toContain(
      'This backup was made by a different version of OpenKit and this version cannot restore it.'
    );
    expect(await filesIn(target.dataRoot)).toEqual([]);
    expect((await readFile(manifestPath)).equals(manifestBefore)).toBe(true);
    expect((await readFile(coreDbFile)).equals(earlierCoreBytes)).toBe(true);
  });

  it('is refused before sealing when config/server.jsonc appears after boot, leaving no backup behind', async () => {
    // A-STO-43, A-STO-31
    const dataRoot = await copyRoot(made.dataRoot);
    const core = await start(dataRoot);
    try {
      await mkdir(join(dataRoot, 'config'), { recursive: true });
      await writeFile(join(dataRoot, 'config', 'server.jsonc'), '{}\n', 'utf8'); // write-time-exception: inject post-boot earlier-release marker fault

      const refused = await call(core, 'backup.create', {});
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('data_root_backup_failed');
      expect(refused.body.message).toMatch(/Core made no backup\./);
      expect(refused.body.message).toMatch(/This Data Root comes from an earlier release/i);
      expect(refused.body.message).toMatch(/Nothing was changed/i);
      expect(await filesIn(`${dataRoot}.backups`)).toEqual([]);

      const failureAudit = ok(await call(core, 'audit.server-list', { limit: 100 }));
      expect(failureAudit.auditEvents).toContainEqual(
        expect.objectContaining({
          action: 'backup.create',
          outcome: 'failed',
          errorCode: 'data_root_backup_failed',
          summary: 'Data-root backup failed.',
        })
      );

      // Removing the marker restores backup creation and verification.
      await unlink(join(dataRoot, 'config', 'server.jsonc'));
      const created = ok(await call(core, 'backup.create', {}));
      ok(await call(core, 'backup.verify', { backupId: created.backupId }));
    } finally {
      await core.stop();
    }
  });

  it('refuses a copied backup whose manifest sourceDeploymentId was changed during backup.verify and restore without altering the target or intact backup', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    const core = await start(dataRoot);
    const backupsDir = `${dataRoot}.backups`;
    let intactBackupId = '';
    let tamperedBackupId = '';
    let tamperedManifestPath = '';
    let tamperedManifestBytes = Buffer.alloc(0);
    let refusedTarget = '';
    let restoredTarget = '';
    try {
      intactBackupId = ok(await call(core, 'backup.create', {})).backupId;
      ok(await call(core, 'backup.verify', { backupId: intactBackupId }));

      tamperedBackupId = `${intactBackupId}-wrong-deployment`;
      const intactBackupRoot = join(backupsDir, intactBackupId);
      const tamperedBackupRoot = join(backupsDir, tamperedBackupId);
      await cp(intactBackupRoot, tamperedBackupRoot, { recursive: true });
      // The new name of the copy is no reason to refuse it.
      ok(await call(core, 'backup.verify', { backupId: tamperedBackupId }));

      tamperedManifestPath = join(tamperedBackupRoot, 'openkit-data-root-backup.json');
      const manifest = JSON.parse(await readFile(tamperedManifestPath, 'utf8')) as {
        sourceDeploymentId: string;
      };
      const differentDeploymentId =
        manifest.sourceDeploymentId === 'dep_01960000-0000-7000-8000-000000000000'
          ? 'dep_01960000-0000-7000-8000-000000000001'
          : 'dep_01960000-0000-7000-8000-000000000000';
      manifest.sourceDeploymentId = differentDeploymentId;
      await writeFile(tamperedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      tamperedManifestBytes = await readFile(tamperedManifestPath);

      const verifyRefused = await call(core, 'backup.verify', { backupId: tamperedBackupId });
      expect(verifyRefused.status).toBe(400);
      expect(verifyRefused.body.code).toBe('data_root_backup_verify_failed');
      expect((await readFile(tamperedManifestPath)).equals(tamperedManifestBytes)).toBe(true);

      // The original intact backup still verifies cleanly.
      ok(await call(core, 'backup.verify', { backupId: intactBackupId }));
    } finally {
      await core.stop();
    }

    const intactBackupRoot = join(backupsDir, intactBackupId);
    const tamperedBackupRoot = join(backupsDir, tamperedBackupId);
    const restoreSandbox = await mkdtemp(join(tmpdir(), 'openkit-backup-deploy-id-restore-'));
    try {
      refusedTarget = join(restoreSandbox, 'restored-wrong-deployment');
      restoredTarget = join(restoreSandbox, 'restored-intact-deployment');

      const refusedRestore = await restore({
        backupRoot: tamperedBackupRoot,
        dataRoot: refusedTarget,
        replaces: dataRoot,
      });
      expect(refusedRestore.code, refusedRestore.output).not.toBe(0);
      expect(refusedRestore.output).toContain('manifest deployment does not match');
      expect(await filesIn(refusedTarget)).toEqual([]);
      expect((await readFile(tamperedManifestPath)).equals(tamperedManifestBytes)).toBe(true);

      const intactRestore = await restore({
        backupRoot: intactBackupRoot,
        dataRoot: restoredTarget,
        replaces: dataRoot,
      });
      expect(intactRestore.code, intactRestore.output).toBe(0);
      const restoredCore = await start(restoredTarget);
      try {
        const restoredAdmin = await openSession(restoredCore, 'administrator', 'sign-in');
        expect(await readContent(restoredCore, content, restoredAdmin.session)).toEqual(original);
      } finally {
        await restoredCore.stop();
      }
    } finally {
      await rm(restoreSandbox, { recursive: true, force: true });
    }
  });

  it('refuses whole-deployment backup creation, verification, and restore when a registered active or archived Workspace is missing, while keeping siblings, earlier backups, intact archived Workspaces, and deleted Workspaces working', async () => {
    const dataRoot = await copyRoot(made.dataRoot);
    const backupsDir = `${dataRoot}.backups`;
    const cleanupDirs: string[] = [];
    let activeMissingId = '';
    let archivedId = '';
    let deletedId = '';
    let intactBackupId = '';
    let missingWsBackupId = '';

    const core = await start(dataRoot);
    try {
      activeMissingId = ok(await call(core, 'workspace.create', { name: 'Active Missing' })).id;
      archivedId = ok(await call(core, 'workspace.create', { name: 'Archived Control' })).id;
      deletedId = ok(await call(core, 'workspace.create', { name: 'Deleted Control' })).id;

      ok(await call(core, 'workspace.archive', { workspaceId: archivedId }));
      ok(await call(core, 'workspace.archive', { workspaceId: deletedId }));
      const listed = ok(await call(core, 'workspace.list', {})) as {
        items: Array<{ workspace: { id: string }; registryRevision: number }>;
      };
      const deletedEntry = listed.items.find((entry) => entry.workspace.id === deletedId);
      expect(deletedEntry).toBeDefined();
      ok(
        await call(core, 'workspace.delete', {
          workspaceId: deletedId,
          expectedRegistryRevision: deletedEntry!.registryRevision,
          confirmation: `permanently-delete-workspace:${deletedId}:${deletedEntry!.registryRevision}`,
        })
      );

      // Intact control with active sibling, intact archived Workspace, and legitimately deleted Workspace.
      intactBackupId = ok(await call(core, 'backup.create', {})).backupId;
      ok(await call(core, 'backup.verify', { backupId: intactBackupId }));

      // A copied backup whose inventory omits a registered active Workspace (with recomputed digest) is refused by backup.verify.
      missingWsBackupId = `${intactBackupId}-missing-workspace`;
      const missingWsBackupRoot = join(backupsDir, missingWsBackupId);
      await cp(join(backupsDir, intactBackupId), missingWsBackupRoot, { recursive: true });
      const missingWsManifestPath = join(missingWsBackupRoot, 'openkit-data-root-backup.json');
      const missingWsManifest = JSON.parse(await readFile(missingWsManifestPath, 'utf8')) as {
        contentInventory: Array<{ path: string; bytes: number; digest: string }>;
        contentDigest: string;
      };
      const dropped = missingWsManifest.contentInventory.filter((entry) =>
        entry.path.startsWith(`workspaces/${activeMissingId}/`)
      );
      expect(dropped.length).toBeGreaterThan(0);
      for (const entry of dropped) {
        await unlink(join(missingWsBackupRoot, entry.path));
      }
      missingWsManifest.contentInventory = missingWsManifest.contentInventory.filter(
        (entry) => !entry.path.startsWith(`workspaces/${activeMissingId}/`)
      );
      missingWsManifest.contentDigest = `sha256:${createHash('sha256')
        .update(JSON.stringify(missingWsManifest.contentInventory))
        .digest('hex')}`;
      await writeFile(
        missingWsManifestPath,
        `${JSON.stringify(missingWsManifest, null, 2)}\n`,
        'utf8'
      );

      const verifyMissing = await call(core, 'backup.verify', { backupId: missingWsBackupId });
      expect(verifyMissing.status).toBe(400);
      expect(verifyMissing.body.code).toBe('data_root_backup_verify_failed');
      ok(await call(core, 'backup.verify', { backupId: intactBackupId }));
    } finally {
      await core.stop();
    }

    try {
      const restoreSandbox = await mkdtemp(join(tmpdir(), 'openkit-backup-ws-coverage-restore-'));
      cleanupDirs.push(restoreSandbox);

      // Stopped restore refuses the backup missing the registered Workspace without modifying target.
      const refusedTarget = join(restoreSandbox, 'restored-missing-ws');
      const refusedRestore = await restore({
        backupRoot: join(backupsDir, missingWsBackupId),
        dataRoot: refusedTarget,
        replaces: dataRoot,
      });
      expect(refusedRestore.code, refusedRestore.output).not.toBe(0);
      expect(refusedRestore.output).toContain(activeMissingId);
      expect(await filesIn(refusedTarget)).toEqual([]);

      // Intact control restores cleanly through stopped restore with intact archived and deleted Workspaces.
      const intactTarget = join(restoreSandbox, 'restored-intact-ws-states');
      const intactRestore = await restore({
        backupRoot: join(backupsDir, intactBackupId),
        dataRoot: intactTarget,
        replaces: dataRoot,
      });
      expect(intactRestore.code, intactRestore.output).toBe(0);
      const restoredCore = await start(intactTarget);
      try {
        const restoredAdmin = await openSession(restoredCore, 'administrator', 'sign-in');
        expect(
          (
            await call(
              restoredCore,
              'workspace.read',
              { workspaceId: team.workspaceId },
              restoredAdmin.session
            )
          ).status
        ).toBe(200);
        expect(
          (
            await call(
              restoredCore,
              'workspace.read',
              { workspaceId: archivedId },
              restoredAdmin.session
            )
          ).status
        ).toBe(200);
      } finally {
        await restoredCore.stop();
      }

      // Moving a registered active Workspace directory aside on a stopped copy makes backup.create refuse while sibling and earlier backup stay healthy.
      const missingActiveRoot = await copyRoot(dataRoot);
      const missingActiveBackupsDir = `${missingActiveRoot}.backups`;
      await mkdir(missingActiveBackupsDir, { recursive: true });
      await cp(join(backupsDir, intactBackupId), join(missingActiveBackupsDir, intactBackupId), {
        recursive: true,
      });
      const movedActiveDir = join(dirname(missingActiveRoot), 'moved-active-workspace');
      cleanupDirs.push(movedActiveDir);
      renameSync(join(missingActiveRoot, 'workspaces', activeMissingId), movedActiveDir);

      const missingActiveCore = await start(missingActiveRoot);
      try {
        expect(
          (await call(missingActiveCore, 'workspace.read', { workspaceId: team.workspaceId }))
            .status
        ).toBe(200);
        ok(await call(missingActiveCore, 'backup.verify', { backupId: intactBackupId }));

        const createRefused = await call(missingActiveCore, 'backup.create', {});
        expect(createRefused.status).toBe(400);
        expect(createRefused.body.code).toBe('data_root_backup_failed');
        expect((await readdir(missingActiveBackupsDir)).sort()).toEqual([intactBackupId]);
        ok(await call(missingActiveCore, 'backup.verify', { backupId: intactBackupId }));
      } finally {
        await missingActiveCore.stop();
      }

      // Moving a registered archived Workspace directory aside on a stopped copy also makes backup.create refuse.
      const missingArchivedRoot = await copyRoot(dataRoot);
      const movedArchivedDir = join(dirname(missingArchivedRoot), 'moved-archived-workspace');
      cleanupDirs.push(movedArchivedDir);
      renameSync(join(missingArchivedRoot, 'workspaces', archivedId), movedArchivedDir);

      const missingArchivedCore = await start(missingArchivedRoot);
      try {
        const createArchivedRefused = await call(missingArchivedCore, 'backup.create', {});
        expect(createArchivedRefused.status).toBe(400);
        expect(createArchivedRefused.body.code).toBe('data_root_backup_failed');
        expect(await filesIn(`${missingArchivedRoot}.backups`)).toEqual([]);
      } finally {
        await missingArchivedCore.stop();
      }
    } finally {
      for (const dir of cleanupDirs) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
});
