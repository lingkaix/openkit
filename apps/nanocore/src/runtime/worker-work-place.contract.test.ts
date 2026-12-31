// openkit-test-platform: posix
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_DIRECTORY } from '../files/workspace-collect-wire.js';
import { arrangePolicy, switchOf } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import hostCandidates from '../test-support/host-workspace-candidates.json' with { type: 'json' };
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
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
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const shipped = await readStandingConfig(core, administrator.session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  });
  if (!shipped.currentRevisionId || !shipped.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const otherKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: OTHER_AGENT,
  };
  const otherPrior = await readStandingConfig(core, administrator.session, otherKey);
  await applyStandingConfig(
    core,
    administrator.session,
    otherKey,
    { ...shipped.document, id: OTHER_AGENT, displayName: 'Other Worker' },
    otherPrior,
    'Publish a second Worker Agent for work-place cases.'
  );
  await core.stop();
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
};

function asDataSource(source: Record<string, unknown>) {
  const locator = source.locator as { url: string; commit: string };
  return {
    id: source.id,
    kind: 'git',
    displayName: source.displayName,
    status: source.status === 'disabled' ? 'disabled' : 'active',
    access: source.access,
    sensitivity: source.sensitivity,
    allowedSlotKinds: source.allowedSlotKinds,
    repository: {
      role: 'primary',
      worktreeMode: 'public-readonly',
    },
    locator: { kind: 'git', url: locator.url, commit: locator.commit },
    ...(typeof source.vaultGrantRef === 'string' ? { vaultGrantRef: source.vaultGrantRef } : {}),
  };
}

/** Publishes the sources of the Workspace through standing configuration. */
async function attachSources(core: Core, ...sources: Record<string, unknown>[]) {
  const { workspaceId, administrator } = seed.team;
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const current = await readStandingConfig(core, administrator.session, key);
  await applyStandingConfig(
    core,
    administrator.session,
    key,
    { schemaVersion: 2, sources: sources.map(asDataSource) },
    current,
    'Attach the Workspace repository sources.'
  );
}

/** A person gives a Thread one more Task. A refusal shows what the Turns before it still hold. */
async function goOn(core: Core, host: OutsideHost, threadId: string, more: object = {}) {
  const { workspaceId, administrator, owner } = seed.team;
  const input = { workspaceId, threadId, input: 'Go on.', ...more };
  const reply = await core.call('task.start', input, owner.session);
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
async function work(core: Core, host: OutsideHost, threadId?: string, more: object = {}) {
  const { workspaceId, owner } = seed.team;
  const task = threadId
    ? await goOn(core, host, threadId, more)
    : await startTask(core, workspaceId, owner);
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

/**
 * One Core with one Host for the cases of a group. Each case works in Threads of its own, and finds the
 * Host as it was at first. A case that starts Core again, or gives the Host another size, opens its own.
 */
function sharedWorkers() {
  let opened: Awaited<ReturnType<typeof openWorkers>>;
  let atFirst: Partial<OutsideHost>;
  beforeAll(async () => {
    opened = await openWorkers(seed);
    const { answer, collected, conversesAtStart, creates, image, worker } = opened.host;
    atFirst = { answer, collected, conversesAtStart, creates, image, worker };
  });
  beforeEach(() => {
    const { host } = opened;
    expect(host.failure).toBeUndefined();
    Object.assign(host, atFirst);
    host.turns.length = 0;
    host.commands.length = 0;
  });
  return () => opened;
}

describe('the directory of a Worker', () => {
  const workers = sharedWorkers();

  it('is the one whose files Core collects', async () => {
    const { core, host } = workers();
    const { end, turn } = await work(core, host);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(turn.package.runtime.command.workingDirectory).toBe(directoryOf(turn));
  });

  it('is empty at first, or the Worker does not start', async () => {
    const { core, host } = workers();
    const head = { tree: 'e'.repeat(40), manifest: 'f'.repeat(40) };
    host.collected = () => ({ outcome: 'baseline', head });
    const { end } = await work(core, host);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'recovery_required' } });
    expect(host.turns).toEqual([]);
  });

  it('refuses a capture result as the initial baseline even with an empty head', async () => {
    const { core, host } = workers();
    const capture = {
      outcome: 'empty',
      head: EMPTY_DIRECTORY,
      acceptedBase: EMPTY_DIRECTORY,
      previousHead: { tree: 'a'.repeat(40), manifest: 'b'.repeat(40) },
      unstable: false,
    };
    host.collected = (mode) => (mode === 'baseline' ? capture : undefined);
    const { end } = await work(core, host);
    expect(end).toMatchObject({ status: 'failed', error: { code: 'workspace_collection_failed' } });
    expect(host.turns).toEqual([]);
  });

  it('is another one, in other storage, for another Thread', async () => {
    const { core, host } = workers();
    const first = await work(core, host);
    const second = await work(core, host);
    expect(second.end.status).toBe('completed');
    expect(storageOf(second.turn)).not.toBe(storageOf(first.turn));
    expect(resumeOf(second.turn)).toBeNull();
  });
});

describe('the conversation of a Thread', () => {
  const workers = sharedWorkers();

  it.each([true, false])(
    'goes on in the same directory with each later Task (known at the start: %s)',
    async (conversesAtStart) => {
      const { core, host } = workers();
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
    const { core, host } = workers();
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
    const { core, host } = workers();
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
    const { core, host } = workers();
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
    const { core, host } = workers();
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
  const workers = sharedWorkers();

  /** The next image has one more directory that stays, or it is the ordinary image again. */
  const useImage = (host: OutsideHost, ...more: string[]) => {
    const { storageLayout } = host.image as { storageLayout: { targets: { target: string }[] } };
    const ordinary = storageLayout.targets.filter(({ target }) => target !== '/cache');
    const targets = [...more.map((target) => ({ target })), ...ordinary];
    host.image = { ...host.image, storageLayout: { ...storageLayout, targets } };
  };
  const UNAVAILABLE = { status: 'failed', error: { code: 'worker_storage_unavailable' } };

  it('is not replaced by an empty one when the Host lost it', async () => {
    const { core, host } = workers();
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
    const { core, host } = workers();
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
    const { core, host } = workers();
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

  it('wakes on a fresh Sandbox incarnation with the retained durable Volume after sleep and refuses stale pre-sleep authority (A-SBX-67..70, A-FLT-42)', async () => {
    const { core, host } = await openWorkers(seed);
    await attachSources(core, attached);
    const { workspaceId } = seed.team;
    // The Host's second patch contains edits to tracked files and a new, untracked file.
    const changes = Buffer.from(hostCandidates.find(({ name }) => name === 'second')!.patch);
    const captures: unknown[] = [];
    host.beforeReport = async (status) => {
      if (
        status.kind === 'transfer' &&
        status.phase === 'succeeded' &&
        'outcome' in status.result
      ) {
        if (status.result.outcome !== 'baseline') captures.push(status.result);
      }
    };
    host.worker = async (turn) => {
      expect((await turn.infer('Before sleep')).status).toBe(200);
      host.leave(turn, changes);
      await completeTurn(turn);
    };
    const first = await work(core, host);
    expect(first.end).toMatchObject({ status: 'completed', error: null });
    expect(captures).toMatchObject([
      { outcome: 'candidate', sha256: `sha256:${sha256Hex(changes)}` },
    ]);
    const firstSandboxId = first.turn.place.spec.sandboxId;
    const firstGeneration = first.turn.place.spec.storage.attachmentGeneration;

    // Sleep boundary: the first incarnation ended while the durable Volume stays retained on the Host.
    captures.length = 0;
    host.worker = async (turn) => {
      expect([401, 403]).toContain((await first.turn.infer('After sleep')).status);
      expect((await turn.infer('After sleep')).status).toBe(200);
      await completeTurn(turn);
    };
    const woken = await work(core, host, first.threadId);
    expect(woken.end).toMatchObject({ status: 'completed', error: null });
    // Without a second write, the Host hashes the retained bytes against the first capture.
    expect(captures).toMatchObject([{ outcome: 'no_new_head', unstable: false }]);
    expect(woken.turn.place.spec.sandboxId).not.toBe(firstSandboxId);
    expect(storageOf(woken.turn)).toBe(storageOf(first.turn));
    expect(woken.turn.place.spec.storage.attachmentGeneration).toBeGreaterThan(firstGeneration);
    expect(resumeOf(woken.turn)).toMatchObject({ locator: first.turn.lineage.launchId });

    // Separately, a fabricated human session cannot start a Task.
    const refusedWake = await core.call(
      'task.start',
      { workspaceId, threadId: first.threadId, input: 'Attempt wake with stale session.' },
      { cookie: 'better-auth.session_token=stale-session-cookie-value' }
    );
    expect(refusedWake.status).toBe(401);
    expect(host.turns).toHaveLength(2);
  });
});

describe('the repository of a Workspace', () => {
  const workers = sharedWorkers();

  it('is checked out in the directory of the Worker at the attached commit', async () => {
    const { core, host } = await openWorkers(seed);
    await attachSources(core, attached);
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

  // One such rule in the Server Policy is enough to take a source away, so one document has them all.
  it('is there also while the Server Policy has rules that take no source away', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
    const workspace = {
      ...{ owner: { kind: 'workspace' as const, workspaceId }, kind: 'workspace' as const },
      id: workspaceId,
    };
    const person = (id: string) => [{ kind: 'human' as const, id }];
    const { core, host } = await openWorkers(seed, (dataRoot) =>
      arrangePolicy(dataRoot, administrator.userId, [
        {
          ...{ id: 'gives-a-right', effect: 'allow' },
          scope: {
            subjects: person(administrator.userId),
            actions: ['workspace.configure'],
            resources: [
              {
                kind: 'container',
                container: { owner: server.owner, kind: 'context-preset', id: 'owner-direct' },
              },
            ],
          },
          lifetime: { anchor: server },
        },
        {
          ...{ id: 'restricts-a-tool', effect: 'prohibit' },
          scope: {
            subjects: person(owner.userId),
            actions: ['tool.use'],
            resources: [
              {
                ...{ kind: 'mcp-tool', workspaceId, serverId: 'openkit-work' },
                toolName: 'work_artifact_submit',
              },
            ],
          },
          lifetime: { anchor: workspace },
        },
        {
          ...{ id: 'restricts-the-actions', effect: 'prohibit' },
          scope: {
            subjects: person(owner.userId),
            actions: ['action.execute'],
            resources: [{ kind: 'container', container: workspace }],
          },
          lifetime: { anchor: workspace },
        },
        switchOf(administrator.userId, 'automation'),
      ])
    );
    await attachSources(core, attached);
    const { end, turn } = await work(core, host);
    expect(end).toMatchObject({ status: 'completed', error: null });
    expect(turn.package.workspace.inputs).toContainEqual(
      expect.objectContaining({ source: expect.objectContaining({ url: REPOSITORY }) })
    );
  });

  it('is not accepted at another commit', async () => {
    const { core, host } = workers();
    await attachSources(core, attached);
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
    const { core, host } = workers();
    await attachSources(core, { ...attached, ...change });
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
    await attachSources(core, ...(sources as Record<string, unknown>[]));
    await core.stop();
    await host.disconnect();
    return startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  }

  const other = { ...attached, locator: { url: REPOSITORY, commit: 'b'.repeat(40) } };
  const blocked = { status: 'failed', error: { code: 'workspace_data_source_blocked' } };

  it.each([
    ['came', [], [attached]],
    ['changed', [attached], [other]],
    ['went', [attached], []],
  ])('cannot replace what a Thread works on when it %s', async (_, before, after) => {
    const { core, host } = workers();
    await attachSources(core, ...(before as Record<string, unknown>[]));
    const { threadId } = await work(core, host);
    await attachSources(core, ...(after as Record<string, unknown>[]));
    expect((await work(core, host, threadId)).end).toMatchObject(blocked);
    expect(host.turns).toHaveLength(1);
    expect((await work(core, host)).end.status).toBe('completed');
  });

  it.each([
    ['came', [], [attached]],
    ['changed', [attached], [other]],
    ['went', [attached], []],
  ])(
    'is the one that a waiting Task was accepted with, also when it %s',
    async (_, before, after) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      await attachSources(core, ...(before as Record<string, unknown>[]));
      await host.disconnect();
      const task = await startTask(core, workspaceId, owner);
      const next = await withOtherSources(core, host, ...(after as unknown[]));
      await host.connect();
      // S2 pins the admitted Turn to the sources it was accepted with, so a later live change
      // cannot replace that source and the waiting Task still launches on the accepted one.
      expect(await endOfTask(next, host, task, owner)).toMatchObject({
        status: 'completed',
        error: null,
      });
      expect(host.turns).toHaveLength(1);
      const inputs = host.turns[0]!.package.workspace.inputs.filter(
        ({ kind }: { kind: string }) => kind === 'directory'
      );
      if ((before as unknown[]).length === 0) {
        expect(inputs).toEqual([]);
      } else {
        expect(inputs).toEqual([
          expect.objectContaining({
            source: expect.objectContaining({ url: REPOSITORY, commit: COMMIT }),
          }),
        ]);
      }
    }
  );
});
