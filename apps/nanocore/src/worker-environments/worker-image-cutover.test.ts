// openkit-test-platform: posix
import { afterAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  activateImage,
  completeTurn,
  configureNewHost,
  endOfTask,
  enrollHost,
  eventually,
  type OutsideHost,
  preparationOfTheImage,
  prepareImage,
  readTask,
  startTask,
  WORKER_AGENT,
  workerTurn,
} from '../test-support/outside-host.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const sha = (digit: string) => `sha256:${digit.repeat(64)}`;
const previous = sha('d');
const next = sha('e');
const repository = 'ghcr.io/example/openkit-worker-runtimes';
const original = {
  kind: 'reference',
  pullPolicy: 'if-not-present',
  ref: `${repository}@${sha('a')}`,
};
const releaseIdentity = {
  sourceCommit: '1'.repeat(40),
  releaseTag: 'v0.2.0-rc.10',
  workerImage: {
    reference: `${repository}@${sha('b')}`,
    platforms: [
      { platform: 'linux/amd64', digest: next },
      { platform: 'linux/arm64', digest: sha('f') },
    ],
  },
};

function permission(person: Person) {
  const author = { kind: 'human', id: person.userId };
  const container = { owner: { kind: 'server' }, kind: 'agent', id: WORKER_AGENT };
  return {
    id: 'select-image',
    kind: 'permission',
    grant: { kind: 'worker-environment-maintenance' },
    state: 'active',
    effect: 'allow',
    author,
    authority: { kind: 'human', userId: person.userId },
    authoredAt: new Date().toISOString(),
    lifetime: { anchor: container },
    scope: {
      subjects: [author],
      actions: ['worker-environment.maintenance-apply'],
      resources: [{ kind: 'container', container }],
    },
  };
}

function images(host: OutsideHost) {
  for (const [reference, digest, identity] of [
    [original.ref, previous, { sourceCommit: '0'.repeat(40), releaseTag: 'v0.2.0-rc.9' }],
    [
      `${repository}@${next}`,
      next,
      { sourceCommit: releaseIdentity.sourceCommit, releaseTag: releaseIdentity.releaseTag },
    ],
  ] as const) {
    const image = { ...host.image, digest, releaseIdentity: identity };
    host.imagesByReference.set(reference, image);
    host.images.set(digest, image);
  }
}

async function rollback(core: Core, host: OutsideHost, person: Person) {
  const input = await preparationOfTheImage(core, person);
  const { workspaceId, turnId } = ok(
    await core.call(
      'worker-environment.prepare',
      { ...input, declaration: original },
      person.session
    )
  );
  const ready = await eventually(
    'the previous image',
    async () => {
      const { preparation } = ok(
        await core.call(
          'turn.read',
          { workspaceId, turnId, threadId: input.administrationThreadId },
          person.session
        )
      );
      return preparation?.state && preparation.state !== 'pending' ? preparation : undefined;
    },
    host
  );
  expect(ready.state).toBe('resolved');
  ok(await activateImage(core, person, ready.result));
}

async function diagnostics(core: Core, person: Person) {
  const setup = ok(await core.call('diagnostics.setup', {}, person.session));
  return setup.agents.find((agent: { id: string }) => agent.id === WORKER_AGENT);
}

afterAll(disposeCores);

it('keeps the current Turn on its image, selects the paired image for the next Turn and respects a manual rollback on restart', async () => {
  const provider = await startModelProvider();
  try {
    const { administrator, owner, workspaceId, dataRoot } = await seedTeam();
    await placeVaultKey(dataRoot);
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    };
    const readAgent = async (at: Core) =>
      (await readStandingConfig(at, administrator.session, agentKey)).document;
    const base = { dataRoot, mode: 'server' as const, identified: true };
    const first = await configureNewHost(await startCore(base), 'paired-image');
    try {
      await configureModelProvider(first.core, administrator.session, provider);
      const currentAgent = await readStandingConfig(first.core, administrator.session, agentKey);
      await applyStandingConfig(
        first.core,
        administrator.session,
        agentKey,
        {
          ...currentAgent.document,
          runtime: { ...(currentAgent.document?.runtime ?? {}), image: original },
        },
        currentAgent,
        'Set initial Worker image declaration.'
      );
      await enrollHost(first.core, administrator);
      images(first.host);
      await first.host.connect();
      const prepared = await prepareImage(first.core, first.host, administrator);
      expect(prepared.state).toBe('resolved');
      ok(await activateImage(first.core, administrator, prepared.result));
      expect((await readAgent(first.core)).runtime.image.ref).toBe(previous);
      const proposal = await proposePolicy(first.core, provider, administrator, (document) => ({
        ...document,
        statements: [...document.statements, permission(administrator)],
      }));
      expect(
        ok(
          await first.core.call(
            'administration.configuration-apply',
            proposal,
            administrator.session
          )
        )
      ).toMatchObject({ persisted: true, reload: 'applied' });
    } finally {
      await first.host.disconnect();
      await first.core.stop();
    }
    const core = await startCore({ ...base, releaseIdentity });
    const host = first.host.secondConnection();
    const finish = Promise.withResolvers<void>();
    try {
      images(host);
      host.imagesByReference.set(`${repository}@${next}`, null);
      host.worker = async (turn) => {
        await turn.start();
        await finish.promise;
        turn.say('Done.');
        accepted(await turn.finish());
      };
      await host.connect();
      const firstTask = await startTask(core, workspaceId, owner);
      const running = await eventually(
        'the first Turn while the release pull is pending',
        async () => {
          const turn = await readTask(core, firstTask, owner);
          if (turn.completedAt)
            throw new Error(
              `First Turn ended before the pull: ${turn.status} (${turn.error?.code}).`
            );
          return host.turns.find(({ lineage }) => lineage.turnId === firstTask.turnId);
        },
        host
      );
      expect(running.place.spec.imageDigest).toBe(previous);
      images(host);
      const selected = await eventually(
        'the selection of the paired Worker image',
        async () => {
          const ref = (await readAgent(core)).runtime.image.ref;
          if (ref === next) return ref;
          const agent = await diagnostics(core, administrator);
          return agent.setup.diagnostics.find((entry: { code: string }) =>
            entry.code.startsWith('worker_image_update_')
          );
        },
        host
      );
      expect(selected).toBe(next);
      finish.resolve();
      expect(await endOfTask(core, host, firstTask, owner)).toMatchObject({ status: 'completed' });
      host.worker = completeTurn;
      const later = await startTask(core, workspaceId, owner, firstTask.threadId);
      const following = await workerTurn(host, later);
      expect(following.place.spec.imageDigest).toBe(next);
      expect(following.place.spec.storage.storageRef).toBe(running.place.spec.storage.storageRef);
      await endOfTask(core, host, later, owner);
      await rollback(core, host, administrator);
      expect((await readAgent(core)).runtime.image.ref).toBe(previous);
    } finally {
      finish.resolve();
      await host.disconnect();
      await core.stop();
    }
    const restarted = await startCore({ ...base, releaseIdentity });
    const connected = host.secondConnection();
    try {
      images(connected);
      await connected.connect();
      const after = await eventually(
        'the reason for keeping the earlier image',
        async () => {
          const agent = await diagnostics(restarted, administrator);
          return agent.setup.diagnostics.some((entry: { code: string }) =>
            entry.code.startsWith('worker_image_update_')
          )
            ? agent
            : undefined;
        },
        connected
      );
      expect(after.readiness.status).toBe('ready');
      expect(after.setup.diagnostics).toContainEqual(
        expect.objectContaining({
          severity: 'info',
          code: 'worker_image_update_already_selected_previously',
        })
      );
      expect((await readAgent(restarted)).runtime.image.ref).toBe(previous);
    } finally {
      await connected.disconnect();
      await restarted.stop();
    }
  } finally {
    await provider.close();
  }
});
