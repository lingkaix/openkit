// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  disposeCores,
  ok,
  snapshotDataRoot,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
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
  type StoredGrant,
  takeSecretFromAgent,
} from '../test-support/worker-secret.js';

/*
 * A restore takes the records of a Workspace back, and not the directories of its Workers. A Worker
 * that ran after the backup can have left a secret in a directory that a person chooses again. The
 * restore keeps the active item but ends its grants. A Worker can start there again only when new
 * grants let Core check the files for the earlier secrets. Files with those secrets stay unpublished.
 * The anchors are A-VLT-3, A-VLT-15 and A-VLT-30 in docs/core/vault.md.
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
  return { threadId: task.threadId, turnId: task.turnId, end };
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
  readonly stored: ReadonlyMap<string, StoredGrant>;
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
  const { core, host, stored } = await openWorkersWithSecrets(seed, secrets);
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
  const { storageRef } = directoryOf(host.turns.at(-1)!);

  ok(await core.call('workspace.archive', { workspaceId }, owner.session));
  await asAdministrator(
    core,
    'workspace.backup-restore',
    await reviewedRestore(core, workspaceId, backupId, administrator.session)
  );
  await host.disconnect();
  await core.stop();
  await takeSecretFromAgent(core, seed);
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  await host.connect();
  host.worker = completeTurn;
  return {
    ...{ core: again, host, stored },
    async runInEarlierDirectory() {
      const { items } = await asAdministrator(again, 'worker-environment.list');
      const { revision } = items.find(
        (item: { readonly storageRef: string }) => item.storageRef === storageRef
      );
      const choice = { kind: 'selected', purpose: 'work', storageRef, expectedRevision: revision };
      const input = { workspaceId, threadId, input: 'Go on.', workerStorageChoice: choice };
      const { turn } = ok(await again.call('task.start', input, owner.session));
      const task = { workspaceId, threadId, turnId: turn.id };
      const ended = await endOfTask(again, host, task, owner);
      await released(again);
      return { threadId, turnId: turn.id, end: ended };
    },
  };
}

/** Whether Core stores this text anywhere under its Data Root. */
async function isStored(core: Core, text: string): Promise<boolean> {
  return snapshotDataRoot(core).files.some(({ bytes }) => bytes.includes(text));
}

const deliveries = [
  ['at its start', IN_FILE, async () => {}],
  ['when a program asked for it', ASKED, askGit],
] as const;

function directoryOf(turn: WorkerTurn) {
  const slots = turn.package.extensions.openkit.sessionWorkspace.layout.slots as readonly {
    readonly kind: string;
    readonly path: string;
  }[];
  const worktree = slots.find((slot) => slot.kind === 'worktree');
  if (!worktree) throw new Error('The Worker has no worktree.');
  return { storageRef: turn.place.spec.storage.storageRef, path: worktree.path };
}

async function grantFileAgain(core: Core, original: StoredGrant) {
  const { grantId } = await asAdministrator(core, 'vault.grant-create', {
    referenceId: original.referenceId,
    injectionPath: 'runtime-file',
  });
  expect(grantId).toBeTypeOf('string');
  expect(grantId).not.toBe(original.grantId);
}

/** The owner requests the helper grant again; the administrator approves the same terms. */
async function grantGitAgain(core: Core, original: StoredGrant) {
  const { workspaceId, owner, administrator } = seed.team;
  const thread = { workspaceId, name: 'Grant after restore', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const requestId = randomUUID();
  const terms = {
    referenceId: original.referenceId,
    ownerScope: 'workspace',
    injectionPath: 'runtime-token',
    lifetime: 'workspace',
  };
  const request = { workspaceId, threadId, requestId, terms };
  const { approvalRequestId, raisingTurnId: turnId } = ok(
    await core.call('vault.grant-request', request, owner.session, requestId)
  );
  const asked = { workspaceId, threadId, approvalRequestId };
  const decisionId = randomUUID();
  const decision = { ...asked, turnId, requestId: decisionId, decision: 'granted' };
  ok(await core.call('approval.respond', decision, administrator.session, decisionId));
  const { grantId } = ok(await core.call('vault.grant-issue', asked, administrator.session));
  expect(grantId).toBeTypeOf('string');
  expect(grantId).not.toBe(original.grantId);
}

it.each(deliveries)(
  'starts a Worker in the directory where a Worker got a secret %s after the backup only after new grants',
  async (_way, secret, get) => {
    const { core, host, stored, runInEarlierDirectory } = await restoreAfter(async (turn) => {
      await get(turn);
      return secret;
    }, 'worker_files_contain_secret');
    const earlier = host.turns.at(-1)!;
    const directory = directoryOf(earlier);
    expect(directory).toEqual({ storageRef: expect.any(String), path: expect.any(String) });
    expect(directory).toEqual(directoryOf(host.turns[0]!));
    expect(earlier.place.secretFiles.has(SECRET_FILE)).toBe(true);

    // The restore ended both grants. With the file secret granted again, only the secret that the program
    // asked for can keep the directory closed.
    if (get === askGit) await grantFileAgain(core, stored.get('file')!);
    const beforeRefusal = host.turns.length;
    const closed = { status: 'failed', error: { code: 'worker-secret-unavailable' } };
    expect((await runInEarlierDirectory()).end).toMatchObject(closed);
    expect(host.turns).toHaveLength(beforeRefusal);
    expect(await isStored(core, `TOKEN=${secret}`)).toBe(false);

    // Another Task works in a directory of its own, also while this grant is missing.
    expect((await runTask(core, host)).end).toMatchObject({ status: 'completed' });
    expect(directoryOf(host.turns.at(-1)!).storageRef).not.toBe(directory.storageRef);

    const before = host.turns.length;
    if (get === askGit) await grantGitAgain(core, stored.get('git')!);
    else await grantFileAgain(core, stored.get('file')!);
    const { threadId, turnId, end } = await runInEarlierDirectory();
    expect(host.turns.length).toBe(before + 1);
    const started = host.turns[before]!;
    expect(threadId).toBe(earlier.lineage.threadId);
    expect(started.lineage).toMatchObject({ threadId, turnId });
    expect(directoryOf(started)).toEqual(directory);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'worker_files_contain_secret' } });
    expect(await isStored(core, `TOKEN=${secret}`)).toBe(false);
  },
  240_000
);

it('goes on in the directory when no Worker after the backup got a secret', async () => {
  const { core, host, runInEarlierDirectory } = await restoreAfter(async () => 'a name', null, [
    SECRETS[1]!,
  ]);
  expect((await runInEarlierDirectory()).end).toMatchObject({ status: 'completed' });
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([]);
  expect(await isStored(core, 'TOKEN=a name')).toBe(true);
}, 180_000);
