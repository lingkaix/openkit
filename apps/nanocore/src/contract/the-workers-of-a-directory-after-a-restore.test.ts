// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore, stopCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  type OutsideHost,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  type DeclaredSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  takeSecretFromAgent,
} from '../test-support/worker-secret.js';

/*
 * A restore takes the records of a Workspace back, and not the directories of its Workers. A Worker
 * that ran after the backup can have left a secret in a directory that a person chooses again. The
 * restore also takes the value from the Vault, so nobody can look for it, and no Worker starts there.
 * The anchors are A-VLT-3 and A-VLT-15 in docs/core/vault.md.
 */

const IN_FILE = 'value-in-a-secret-file-52c8';
const ASKED = 'value-behind-the-git-program-7c21';
const git = (password: string) => JSON.stringify({ username: 'the-build-user', password });
const SECRETS: readonly DeclaredSecret[] = [
  {
    id: 'file',
    material: IN_FILE,
    way: { visibility: 'runtime-file', targetPath: SECRET_FILE },
  },
  {
    id: 'git',
    material: git(ASKED),
    way: {
      visibility: 'runtime-token',
      consumer: 'credential-helper',
      helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
    },
  },
];
const CLEAN = Buffer.from('OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:clean\n');
const PATIENCE = { timeout: 45_000, interval: 100 };

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const asAdministrator = async (core: Core, operation: string, input = {}) => {
  const { workspaceId, administrator } = seed.team;
  return ok(await core.call(operation, { workspaceId, ...input }, administrator.session));
};
const released = (core: Core) =>
  expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);

/** Runs one Task to its end and to the end of its Sandbox. */
async function runTask(core: Core, host: OutsideHost, threadId?: string) {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner, threadId);
  const end = await endOfTask(core, host, task, owner);
  await released(core);
  return { threadId: task.threadId, end };
}

/** Lets each Worker leave these files. */
const leaves = (host: OutsideHost, files: Buffer) => {
  host.worker = async (turn) => {
    host.leave(turn, files);
    await completeTurn(turn);
  };
};

/** Asks for the Git credential as the Worker software does for a program in its Sandbox. */
async function askGit(turn: WorkerTurn) {
  const { status } = await turn.control('credential-helper', {
    lineage: turn.lineage,
    declarationId: 'git',
    request: {
      ...{ protocol: 'git', operation: 'get' },
      attributes: { protocol: 'https', host: 'git.example.test' },
    },
  });
  expect(status).toBe(200);
}

interface Restored {
  readonly core: Core;
  readonly host: OutsideHost;
  /** Starts a Task of the same Thread in the directory that the Workers had before the restore. */
  readonly runInEarlierDirectory: () => ReturnType<typeof runTask>;
}

/**
 * One Worker leaves clean files. After a backup `work` runs in the same directory and gives what it
 * leaves there. Then the Workspace goes back to that backup, and the Agent loses its secrets.
 */
async function restoreAfter(
  work: (turn: WorkerTurn) => Promise<string>,
  problem: string | null,
  secrets = SECRETS
): Promise<Restored> {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openWorkersWithSecrets(seed, secrets);
  leaves(host, CLEAN);
  const { threadId, end } = await runTask(core, host);
  expect(end).toMatchObject({ status: 'completed' });
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  const backup = { workspaceId, backupId, purpose: 'backup' };
  await expect
    .poll(
      async () =>
        (await core.call('workspace.backup-capture', backup, administrator.session)).body
          .disposition,
      PATIENCE
    )
    .toBe('sealed');

  let failure: unknown;
  host.worker = async (turn) => {
    await turn.start();
    const leaked = await work(turn).catch((error: unknown) => {
      failure = error;
      return '';
    });
    host.leave(turn, Buffer.from(`OPENKIT_ARCHIVE_V1\nfile:.env\ncontent:TOKEN=${leaked}\n`));
    accepted(await turn.finish());
  };
  const { end: last } = await runTask(core, host, threadId);
  if (failure) throw failure;
  expect(last.error?.code ?? null).toBe(problem);

  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  await asAdministrator(core, 'workspace.backup-restore', {
    backupId,
    acknowledgeLostSafety: true,
  });
  await host.disconnect();
  await core.stop();
  await takeSecretFromAgent(core, seed);
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  await host.connect();
  host.worker = completeTurn;
  return {
    ...{ core: again, host },
    async runInEarlierDirectory() {
      const { items } = await asAdministrator(again, 'worker-environment.list');
      const [{ storageRef, revision }] = items;
      const choice = { kind: 'selected', purpose: 'work', storageRef, expectedRevision: revision };
      const input = { workspaceId, threadId, input: 'Go on.', workerStorageChoice: choice };
      const { turn } = ok(await again.call('task.start', input, owner.session));
      const task = { workspaceId, threadId, turnId: turn.id };
      const ended = await endOfTask(again, host, task, owner);
      await released(again);
      return { threadId, end: ended };
    },
  };
}

/** Whether Core stores this text anywhere under its Data Root. */
async function isStored(core: Core, text: string): Promise<boolean> {
  const names = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  const files = names.filter((entry) => entry.isFile());
  const contents = await Promise.all(
    files.map(({ parentPath, name }) => readFile(join(parentPath, name)))
  );
  return contents.some((content) => content.includes(text));
}

it.each([
  ['at its start', IN_FILE, async () => {}],
  ['when a program asked for it', ASKED, askGit],
] as const)(
  'starts no Worker where a Worker got a secret %s after the backup',
  async (_way, secret, get) => {
    const { core, host, runInEarlierDirectory } = await restoreAfter(async (turn) => {
      await get(turn);
      return secret;
    }, 'worker_files_contain_secret');
    const before = host.turns.length;
    const closed = {
      status: 'failed',
      error: {
        code: 'worker-secret-unavailable',
        message: expect.stringContaining('Make a new Task, which works in a new directory'),
      },
    };
    expect((await runInEarlierDirectory()).end).toMatchObject(closed);
    expect(host.turns).toHaveLength(before);
    expect(await isStored(core, `TOKEN=${secret}`)).toBe(false);
    expect((await runTask(core, host)).end).toMatchObject({ status: 'completed' });
  },
  180_000
);

it('goes on in the directory when no Worker after the backup got a secret', async () => {
  const { core, host, runInEarlierDirectory } = await restoreAfter(async () => 'a name', null, [
    SECRETS[1]!,
  ]);
  expect((await runInEarlierDirectory()).end).toMatchObject({ status: 'completed' });
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([]);
  expect(await isStored(core, 'TOKEN=a name')).toBe(true);
}, 180_000);
