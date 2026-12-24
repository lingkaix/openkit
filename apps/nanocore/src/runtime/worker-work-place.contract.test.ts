// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { workerEnvironmentPurgeConfirmation } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  arrangeActionRules,
  arrangeConversationPolicy,
  arrangeSwitchedOff,
  arrangeToolRestriction,
} from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';

/*
 * What a Worker works on: its directory, the repository of the Workspace, and the conversation that the
 * Thread already had. The stand-in Host refuses a directory that no session made, as the real one does.
 */

const OTHER_AGENT = 'agent_other_worker';
const REPOSITORY = 'https://github.com/example/widgets.git';
const COMMIT = 'a'.repeat(40);

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const agents = join(seed.team.dataRoot, 'config', 'agents');
  const agent = JSON.parse(await readFile(join(agents, 'codex.agent.jsonc'), 'utf8'));
  const other = { ...agent, id: OTHER_AGENT, displayName: 'Other Worker' };
  await writeFile(join(agents, 'other.agent.jsonc'), JSON.stringify(other));
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const NO_CONVERSATION = {
  nativeHandleDigest: null,
  nativeHandleState: 'pending',
  childState: 'absent',
  cleanupState: 'clean',
  state: 'open',
};

/** The repository that a person attached to the Workspace. */
const attached = {
  id: 'workspace-repository',
  kind: 'git',
  displayName: 'example/widgets',
  locator: { url: REPOSITORY, commit: COMMIT },
  access: 'read-write',
  sensitivity: 'public',
  allowedSlotKinds: ['worktree'],
  status: 'active',
  extensions: { 'openkit.workspace-repository': 1 },
};

/** Writes the sources of the Workspace, as an operator does. */
const withSources =
  (...sources: unknown[]) =>
  async (dataRoot: string) => {
    const { workspaceId } = seed.team;
    const path = join(dataRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schemaVersion: 1, sources }));
  };

/** A person gives a Thread one more Task. A refusal shows what the Turns before it still hold. */
async function goOn(
  core: Core,
  host: OutsideHost,
  threadId: string,
  more: object = {},
  person = seed.team.owner
) {
  const { workspaceId, administrator } = seed.team;
  const input = { workspaceId, threadId, input: 'Go on.', ...more };
  const reply = await core.call('task.start', input, person.session);
  if (reply.status > 299) {
    const held = await core.call('administration.cleanup-read', {}, administrator.session);
    const did = host.reported.slice(-12).join(', ');
    const facts = JSON.stringify({ refused: reply.body, held: held.body });
    expect.fail(`Core refused the Task: ${facts} The Host did: ${did}`);
  }
  return { workspaceId, threadId, turnId: ok(reply).turn.id } satisfies WorkerTask;
}

/** The end of a Task, and what its Worker got. */
async function outcomeOf(core: Core, host: OutsideHost, task: WorkerTask) {
  const end = await endOfTask(core, host, task, seed.team.owner);
  const turn = host.turns.find(({ lineage }) => lineage.turnId === task.turnId);
  return { threadId: task.threadId, end, turn: turn as WorkerTurn };
}

/** A person gives one more Task, in the same Thread when the case names one, and waits for its end. */
async function work(
  core: Core,
  host: OutsideHost,
  threadId?: string,
  more: object = {},
  person = seed.team.owner
) {
  const task = threadId
    ? await goOn(core, host, threadId, more, person)
    : await startTask(core, seed.team.workspaceId, person);
  return outcomeOf(core, host, task);
}

/** A person stops a Task whose Worker did not start yet. */
async function stopBeforeItsWorker(core: Core, host: OutsideHost, task: WorkerTask) {
  ok(await core.call('turn.interrupt', { ...task }, seed.team.owner.session));
  expect((await outcomeOf(core, host, task)).end.status).toBe('cancelled');
}

const directoryOf = ({ package: { extensions } }: WorkerTurn): string =>
  extensions.openkit.sessionWorkspace.layout.slots.find(
    ({ kind }: { kind: string }) => kind === 'worktree'
  ).path;
const storageOf = ({ place }: WorkerTurn): string => place.spec.storage.storageRef;
const resumeOf = ({ place }: WorkerTurn) => place.session.resume;

describe('the directory of a Worker', () => {
  it('is the one whose files Core collects', async () => {
    const { core, host } = await openWorkers(seed);
    const { end, turn } = await work(core, host);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(turn.package.runtime.command.workingDirectory).toBe(directoryOf(turn));
  });

  it('is empty at first, or the Worker does not start', async () => {
    const { core, host } = await openWorkers(seed);
    const head = { tree: 'e'.repeat(40), manifest: 'f'.repeat(40) };
    host.collected = () => ({ outcome: 'baseline', head });
    const { end } = await work(core, host);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'recovery_required' } });
    expect(host.turns).toEqual([]);
  });

  it('is another one, in other storage, for another Thread', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);
    const second = await work(core, host);
    expect(second.end.status).toBe('completed');
    expect(storageOf(second.turn)).not.toBe(storageOf(first.turn));
    expect(resumeOf(second.turn)).toBeNull();
  });
});

describe('the conversation of a Thread', () => {
  it.each([true, false])(
    'goes on in the same directory with each later Task (known at the start: %s)',
    async (conversesAtStart) => {
      const { core, host } = await openWorkers(seed);
      host.conversesAtStart = conversesAtStart;
      const first = await work(core, host);
      expect(resumeOf(first.turn)).toBeNull();
      let before = first.turn;
      for (const _ of [2, 3]) {
        const { end, turn } = await work(core, host, first.threadId);
        expect(end.status).toBe('completed');
        expect(resumeOf(turn)).toMatchObject({ locator: before.lineage.launchId });
        expect(storageOf(turn)).toBe(storageOf(first.turn));
        expect(directoryOf(turn)).toBe(directoryOf(first.turn));
        before = turn;
      }
    }
  );

  it('goes on after Core started again', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);
    await core.stop();
    await host.disconnect();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const { end, turn } = await work(next, host, first.threadId);
    expect(end.status).toBe('completed');
    expect(resumeOf(turn)).toMatchObject({ locator: first.turn.lineage.launchId });
  });

  it('is never replaced by a new one when the Worker cannot open it', async () => {
    const { core, host } = await openWorkers(seed);
    const { threadId } = await work(core, host);
    host.answer = ({ operation, body }) =>
      operation === 'session.open' && body.resume
        ? { body: { reasonCode: 'missing' }, disposition: 'refused' }
        : undefined;
    const { end } = await work(core, host, threadId);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'recovery_required' } });
    expect(host.turns).toHaveLength(1);

    host.answer = () => undefined;
    expect((await work(core, host, threadId)).end.status).toBe('completed');
  });

  it('cannot move to new storage', async () => {
    const { core, host } = await openWorkers(seed);
    const { threadId } = await work(core, host);
    const choice = { workerStorageChoice: { kind: 'fresh' } };
    const { end } = await work(core, host, threadId, choice);
    expect(end).toMatchObject({
      status: 'failed',
      error: { code: 'worker_storage_choice_conflict' },
    });
    expect(host.turns).toHaveLength(1);
  });

  it('is not there after a Worker that left none, so the next one gets new storage', async () => {
    const { core, host } = await openWorkers(seed);
    host.answer = ({ operation }) =>
      operation === 'session.inspect'
        ? { body: NO_CONVERSATION, disposition: 'succeeded' }
        : undefined;
    host.conversesAtStart = false;
    const first = await work(core, host);
    const second = await work(core, host, first.threadId);
    expect(second.end.status).toBe('completed');
    expect(resumeOf(second.turn)).toBeNull();
    expect(storageOf(second.turn)).not.toBe(storageOf(first.turn));
  });

  it('starts anew with another Agent', async () => {
    const { core, host } = await openWorkers(seed);
    const { threadId } = await work(core, host);
    for (const agentId of [OTHER_AGENT, WORKER_AGENT]) {
      const { end, turn } = await work(core, host, threadId, { agentId });
      expect(end.status).toBe('completed');
      expect(turn.package.agent.agentId).toBe(agentId);
      expect(resumeOf(turn)).toBeNull();
    }
  });
});

describe('the storage of a Thread', () => {
  /** The next image has one more directory that stays, or it is the ordinary image again. */
  const useImage = (host: OutsideHost, ...more: string[]) => {
    const { storageLayout } = host.image as { storageLayout: { targets: { target: string }[] } };
    const ordinary = storageLayout.targets.filter(({ target }) => target !== '/cache');
    const targets = [...more.map((target) => ({ target })), ...ordinary];
    host.image = { ...host.image, storageLayout: { ...storageLayout, targets } };
  };
  const UNAVAILABLE = { status: 'failed', error: { code: 'worker_storage_unavailable' } };

  it('is not replaced by an empty one when the Host lost it', async () => {
    const { core, host } = await openWorkers(seed);
    const { threadId } = await work(core, host);
    host.loseStorage();
    for (const _ of [1, 2]) {
      const { end } = await work(core, host, threadId);
      expect(end).toMatchObject(UNAVAILABLE);
      expect(end.error?.message).toContain('does not have the storage of this Thread any more');
    }
    expect(host.turns).toHaveLength(1);
    // Another Thread has nothing to lose.
    expect((await work(core, host)).end.status).toBe('completed');
  });

  it('stays usable after a Sandbox with one more directory that the Host did not make', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);
    host.creates = false;
    useImage(host, '/cache');
    for (const _ of [1, 2])
      expect((await work(core, host, first.threadId)).end.status).toBe('failed');
    expect(host.turns).toHaveLength(1);

    host.creates = true;
    useImage(host);
    const { end, turn } = await work(core, host, first.threadId);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(storageOf(turn)).toBe(storageOf(first.turn));
    expect(resumeOf(turn)).toMatchObject({ locator: first.turn.lineage.launchId });
  });

  /** A Thread whose storage the Host has, and for which Core planned Sandboxes that were never made. */
  async function withSandboxesNeverMade(planned: number, person = seed.team.owner) {
    const { core, host } = await openWorkers(seed);
    const { threadId } = await work(core, host, undefined, {}, person);
    host.creates = false;
    for (let count = 0; count < planned; count += 1)
      expect((await work(core, host, threadId, {}, person)).end.status).toBe('failed');
    expect(host.turns).toHaveLength(1);
    expect(host.storages).toBe(1);
    return { core, host };
  }

  /** The owner of a Workspace archives it and deletes it for good. */
  async function deleteWorkspace(core: Core) {
    const { workspaceId, owner } = seed.team;
    const call = async (operation: string, input: object = {}) =>
      ok(await core.call(operation, input, owner.session));
    await call('workspace.archive', { workspaceId });
    const { items } = await call('workspace.list');
    const { registryRevision: expectedRegistryRevision } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
    );
    const confirmation = `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`;
    await call('workspace.delete', { workspaceId, expectedRegistryRevision, confirmation });
  }

  /** The Host removes the storage of the deleted Workspace, before Core stops to ask for it. */
  const isGone = (host: OutsideHost) =>
    expect.poll(() => host.storages, { timeout: 60_000 }).toBe(0);

  it.each([0, 1, 2])(
    'can be read and removed after %i Sandboxes that the Host never made',
    async (planned) => {
      // A-FLT-50, A-POL-69
      const { workspaceId, administrator } = seed.team;
      const { core, host } = await withSandboxesNeverMade(planned, administrator);
      const call = async (operation: string, input: object = {}) =>
        ok(await core.call(operation, { workspaceId, ...input }, administrator.session));
      const { items } = await call('worker-environment.list');
      expect(items).toHaveLength(1);
      const [{ storageRef, revision: expectedRevision }] = items;
      const { storage } = await call('worker-environment.status', { storageRef });
      expect(storage).toMatchObject({ state: 'available', attachment: null });
      expect(storage.targets).not.toHaveLength(0);

      const confirmation = workerEnvironmentPurgeConfirmation({ storageRef, expectedRevision });
      const requestId = randomUUID();
      const purge = { workspaceId, storageRef, expectedRevision, confirmation, requestId };
      const session = administrator.session;
      for (const _ of ['the request', 'its repeat']) {
        const reply = await core.call('worker-environment.purge', purge, session, requestId);
        expect(ok(reply)).toMatchObject({ outcome: 'purged', environment: null });
      }
      expect(host.storages).toBe(0);
      expect((await call('worker-environment.list')).items).toEqual([]);
    }
  );

  it.each([0, 1])(
    'is removed from the Host with its Workspace, after %i Sandboxes that the Host never made',
    async (planned) => {
      // W8, V5, V7
      const { core, host } = await withSandboxesNeverMade(planned);
      await deleteWorkspace(core);
      await isGone(host);
    },
    120_000
  );

  it('is removed from a Host that was away when a person deleted the Workspace', async () => {
    // W8, V5, V7
    const { core, host } = await withSandboxesNeverMade(0);
    await host.disconnect();
    await deleteWorkspace(core);
    await host.connect();
    await isGone(host);
  }, 120_000);

  it('is removed also when Core stopped before the Host could remove it', async () => {
    // W8, V5, V7
    const { core, host } = await withSandboxesNeverMade(0);
    await host.disconnect();
    await deleteWorkspace(core);
    await core.stop();
    await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    await isGone(host);
  }, 120_000);

  it('is free again after a Turn that ended while it waited for the Host', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);

    /** A person starts a Turn and stops it when the Host got the question that it leaves open. */
    const stopWhile = async (isWaiting: () => boolean) => {
      const task = await goOn(core, host, first.threadId);
      await expect.poll(isWaiting, { timeout: 20_000 }).toBe(true);
      await stopBeforeItsWorker(core, host, task);
    };
    host.answersImages = false;
    await stopWhile(() => host.openImages > 0);
    host.answersImages = true;
    host.answersStorage = false;
    await stopWhile(() => host.openStorage === 1);
    host.answersStorage = true;
    host.room = 'full';
    await stopWhile(() => host.waiting === 1);

    // The Host gives up a Sandbox that waited too long.
    host.room = 'full for too long';
    expect((await work(core, host, first.threadId)).end.status).toBe('failed');
    expect(host.turns).toHaveLength(1);

    host.room = 'free';
    const { end, turn } = await work(core, host, first.threadId);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(storageOf(turn)).toBe(storageOf(first.turn));
    expect(resumeOf(turn)).toMatchObject({ locator: first.turn.lineage.launchId });
  });

  it('is free again after a stopped Turn on a Host that has room for another Sandbox', async () => {
    const { core, host } = await openWorkers(seed);
    await host.disconnect();
    host.capacity = 2;
    await host.connect();
    const first = await work(core, host);
    host.answersStorage = false;
    const stopped = await goOn(core, host, first.threadId);
    await expect.poll(() => host.openStorage, { timeout: 20_000 }).toBe(1);
    await stopBeforeItsWorker(core, host, stopped);
    host.answersStorage = true;
    const { end, turn } = await work(core, host, first.threadId);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(storageOf(turn)).toBe(storageOf(first.turn));
    expect(resumeOf(turn)).toMatchObject({ locator: first.turn.lineage.launchId });
  });

  it('is free for the next Turn while the Host is away and a person stops the one before', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);
    await host.disconnect();
    const stopped = await goOn(core, host, first.threadId);
    // The Turn waits for the Host now, and no longer in the queue of Core.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await stopBeforeItsWorker(core, host, stopped);
    const next = await goOn(core, host, first.threadId);
    await host.connect();
    const { end, turn } = await outcomeOf(core, host, next);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(resumeOf(turn)).toMatchObject({ locator: first.turn.lineage.launchId });
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([
      first.turn.lineage.turnId,
      next.turnId,
    ]);
  });

  it('keeps a directory that a later image does not name', async () => {
    const { core, host } = await openWorkers(seed);
    const first = await work(core, host);
    const targetsOf = ({ place }: WorkerTurn) => place.spec.storage.targets;
    const used: unknown[] = [];
    for (const more of [['/cache'], [], ['/cache']]) {
      useImage(host, ...more);
      const { end, turn } = await work(core, host, first.threadId);
      expect(end).toMatchObject({ status: 'completed', error: null });
      expect(storageOf(turn)).toBe(storageOf(first.turn));
      used.push(targetsOf(turn));
    }
    expect(used).toEqual([used[2], targetsOf(first.turn), used[0]]);
    expect(used[0]).toContainEqual(expect.objectContaining({ target: '/cache' }));
  });
});

describe('the repository of a Workspace', () => {
  it('is checked out in the directory of the Worker at the attached commit', async () => {
    const { core, host } = await openWorkers(seed, withSources(attached));
    const first = await work(core, host);
    expect(first.end.status).toBe('completed');
    const sourcesOf = ({ package: { workspace } }: WorkerTurn) =>
      workspace.inputs.filter(({ kind }: { kind: string }) => kind === 'directory');
    const inputs = sourcesOf(first.turn);
    expect(inputs).toEqual([
      {
        id: expect.stringMatching(/^workspace-repository-[0-9a-f]{64}$/),
        kind: 'directory',
        target: directoryOf(first.turn),
        access: 'read-write',
        materialization: { strategy: 'git' },
        source: {
          kind: 'git',
          sourceId: attached.id,
          sourceRef: attached.id,
          catalogEntryDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          sensitivity: 'public',
          url: REPOSITORY,
          commit: COMMIT,
        },
      },
    ]);
    // The later Task finds the same checkout, with what the Worker changed in it.
    const second = await work(core, host, first.threadId);
    expect(second.end.status).toBe('completed');
    expect(sourcesOf(second.turn)).toEqual(inputs);

    // A person can see which repository each Worker had, at which commit, and where. Also later.
    const { workspaceId, owner } = seed.team;
    const listed = async (from: Core) => {
      const list = async (operation: string): Promise<any[]> =>
        ok(await from.call(operation, { workspaceId }, owner.session)).items;
      return {
        given: await list('sync.input-snapshot-list'),
        placed: await list('sync.materialization-list'),
      };
    };
    const told = await listed(core);
    for (const { turn } of [first, second]) {
      const { launchId, packageSnapshotId } = turn.lineage;
      const placed = told.placed.filter((one) => one.packageSnapshotId === packageSnapshotId);
      expect(placed, launchId).toHaveLength(Number(turn.package.workspace.inputs.length));
      const checkout = placed.find(({ strategy }) => strategy === 'git');
      const base = { commit: COMMIT, contentDigest: null };
      expect(checkout).toMatchObject({
        base,
        sourceId: attached.id,
        materializedRootRef: directoryOf(turn),
      });
      expect(told.given).toContainEqual(
        expect.objectContaining({
          id: checkout.inputSnapshotId,
          resourceKind: 'git_repository',
          resourceId: inputs[0]?.id,
          writableRoots: [inputs[0]?.id],
          base,
        })
      );
    }
    await host.disconnect();
    await core.stop();
    const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await listed(later)).toEqual(told);
  });

  const person = () => ({
    workspaceId: seed.team.workspaceId,
    userId: seed.team.owner.userId,
    effect: 'prohibit' as const,
  });
  it.each<[string, (dataRoot: string, administratorId: string) => Promise<void>]>([
    ['gives a right', arrangeConversationPolicy],
    [
      'restricts a Tool',
      (dataRoot, administratorId) => {
        const tool = { ...person(), serverId: 'openkit-work', toolName: 'work_artifact_submit' };
        return arrangeToolRestriction(dataRoot, administratorId, tool);
      },
    ],
    [
      'restricts the Actions of the Apps',
      (dataRoot, administratorId) => {
        const rule = { ...person(), right: 'action.execute' as const };
        return arrangeActionRules(dataRoot, administratorId, [rule]);
      },
    ],
    [
      'switches a setting off',
      (dataRoot, administratorId) => arrangeSwitchedOff(dataRoot, administratorId, 'automation'),
    ],
  ])('is there also while the Server Policy %s', async (_, arrange) => {
    const { core, host } = await openWorkers(seed, async (dataRoot) => {
      await withSources(attached)(dataRoot);
      await arrange(dataRoot, seed.team.administrator.userId);
    });
    const { end, turn } = await work(core, host);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(turn.package.workspace.inputs).toContainEqual(
      expect.objectContaining({ source: expect.objectContaining({ url: REPOSITORY }) })
    );
  });

  it('is not accepted at another commit', async () => {
    const { core, host } = await openWorkers(seed, withSources(attached));
    host.answer = ({ operation }) =>
      operation === 'session.open'
        ? {
            body: {
              nativeHandleDigest: null,
              nativeHandleState: 'pending',
              maxActiveTurns: 1,
              state: 'open',
              workspaceGitBaseline: { commit: 'b'.repeat(40), tree: 'c'.repeat(40) },
            },
            disposition: 'succeeded',
          }
        : undefined;
    const { end } = await work(core, host);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'recovery_required' } });
    expect(host.turns).toEqual([]);
  });

  it.each([
    ['needs a credential', { vaultGrantRef: 'grant_00000000-0000-70f3-9fb5-882dd7cf73ef' }],
    ['is not a public one', { sensitivity: 'internal' }],
    ['is switched off', { status: 'disabled' }],
  ])('stops the Task with its reason when it %s', async (_, change) => {
    const { core, host } = await openWorkers(seed, withSources({ ...attached, ...change }));
    const { end } = await work(core, host);
    expect(end).toMatchObject({
      status: 'failed',
      error: {
        code: 'workspace_data_source_blocked',
        message: expect.stringContaining('Settings → Configuration'),
      },
    });
    expect(host.commands).toEqual([]);
  });

  /** Starts Core again after an operator changed the sources of the Workspace. */
  async function withOtherSources(core: Core, host: OutsideHost, ...sources: unknown[]) {
    await core.stop();
    await host.disconnect();
    await withSources(...sources)(core.dataRoot);
    return startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  }

  const other = { ...attached, locator: { url: REPOSITORY, commit: 'b'.repeat(40) } };
  const blocked = { status: 'failed', error: { code: 'workspace_data_source_blocked' } };

  it.each([
    ['came', [], [attached]],
    ['changed', [attached], [other]],
    ['went', [attached], []],
  ])('cannot replace what a Thread works on when it %s', async (_, before, after) => {
    const { core, host } = await openWorkers(seed, withSources(...before));
    const { threadId } = await work(core, host);
    const next = await withOtherSources(core, host, ...after);
    await host.connect();
    expect((await work(next, host, threadId)).end).toMatchObject(blocked);
    expect(host.turns).toHaveLength(1);
    expect((await work(next, host)).end.status).toBe('completed');
  });

  it.each([
    ['came', [], [attached]],
    ['changed', [attached], [other]],
    ['went', [attached], []],
  ])(
    'is the one that a waiting Task was accepted with, also when it %s',
    async (_, before, after) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed, withSources(...before));
      await host.disconnect();
      const task = await startTask(core, workspaceId, owner);
      const next = await withOtherSources(core, host, ...after);
      await host.connect();
      expect(await endOfTask(next, host, task, owner)).toMatchObject(blocked);
      expect(host.turns).toEqual([]);
    }
  );
});
