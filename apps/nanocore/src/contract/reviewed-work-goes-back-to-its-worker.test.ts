// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, readStandingConfig, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';
import { contentDigest } from '../test-support/workspace-content.js';

/*
 * Contract of `A-PRT-105` for the work of a Worker: it hands in a version, also as the next revision of
 * a Material that it was given. A person accepts it, or sends it back to the Agent that made it.
 */

const BASE = 'Use walnut oil. Keep the oil dark.';
const NEXT = 'Use linseed oil.';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
}, 300_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** What the package of a Worker says about its files, and the files themselves. */
function packageOf({ lineage, place }: WorkerTurn) {
  const root = `context/${workerSessionInputPaths(lineage.launchId).contextRelativePath}/`;
  const text = (path: string) => place.files.get(`${root}${path}`)?.toString('utf8');
  const manifest = JSON.parse(text('package.json') ?? 'null');
  return {
    materials: manifest.materialSelections,
    /** The complete bytes of the Artifact version that the Turn points to. */
    artifact: (artifactId: string, artifactVersion: number) => {
      const source = manifest.sourceFiles.find(
        ({ source }: { source: { kind: string; reference?: { objectId: string } } }) =>
          source.kind === 'artifact' && source.reference?.objectId === artifactId
      );
      expect(source).toMatchObject({ source: { artifactVersion } });
      return text(`originals/${source.originalDigest.replace('sha256:', '')}`);
    },
  };
}

/** One shared Thread whose Worker hands in one file. */
async function openWork() {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const send = (operation: string, input: object, requestId: string = randomUUID()) =>
    core.call(operation, { workspaceId, ...input }, owner.session, requestId);
  const call = async (operation: string, input: object = {}) => ok(await send(operation, input));
  const { id: threadId } = await call('thread.create', { name: 'Work', visibility: 'workspace' });
  const start = async () =>
    workerTurn(host, await startTask(core, workspaceId, owner, threadId, 'Do the plan.'));
  const submit = (worker: WorkerTurn, text: string | Buffer, over: object = {}) => {
    host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from(text) : turn.transcript(path);
    return useTool(worker, SUBMIT, reportOf(worker, { ...over }));
  };
  const end = async (worker: WorkerTurn) => {
    worker.say('Here it is.');
    accepted(await worker.finish());
    const { turnId } = worker.lineage;
    return endOfTask(core, host, { workspaceId, threadId, turnId }, owner);
  };
  /** Hands in one file and ends the Turn. */
  const handIn = async (worker: WorkerTurn, text: string, over: object = {}) => {
    const { artifactId } = await submit(worker, text, over);
    expect(await end(worker)).toMatchObject({ status: 'completed' });
    return { artifactId: artifactId as string, artifactVersion: 1 };
  };
  const review = async ({ artifactId }: { artifactId: string }) =>
    (await call('artifact.review-list', { artifactId })).reviews[0];
  const workOf = (turnId: string) => workerTurn(host, { workspaceId, threadId, turnId });
  const messages = async () =>
    (await call('thread.items', { threadId })).items.filter(
      ({ type }: { type: string }) => type === 'user-message'
    );
  /** Attaches one Material to the Thread. */
  const attach = async () => {
    const { materialId } = await call('material.create', {
      ...{ title: 'Plan', kind: 'markdown', sensitivity: 'internal' },
    });
    const save = async (content: string, expectedRevisionId: string | null) =>
      (
        await call('material.revision-save', {
          ...{ materialId, expectedRevisionId, content, contentDigest: contentDigest(content) },
        })
      ).revisionId as string;
    const revisionId = await save(BASE, null);
    await call('material.bind', { threadId, materialId, expectedBindingState: 'not_bound' });
    return { materialId, revisionId, save };
  };
  return {
    ...{ core, host, workspaceId, threadId, owner, send, call, start, submit, end, handIn },
    ...{ review, workOf, messages, attach },
  };
}

/** What a Worker copies from its package to propose the next revision of the Material. */
const proposalOf = (worker: WorkerTurn) => {
  const [{ materialId, revisionId, contentDigest: digest }] = packageOf(worker).materials;
  return {
    materialProposal: { materialId, baseRevisionId: revisionId, baseContentDigest: digest },
  };
};

describe('a version that a person sends back', () => {
  it.each([
    ['needs_refinement', 'Improve "Report", version 1.'],
    ['redo', 'Do this work again: "Report", version 1.'],
  ])(
    'starts its Agent again once, with the feedback and the exact version (%s)',
    async (decision, words) => {
      const work = await openWork();
      const { host, threadId, send, review, messages, workOf } = work;
      const first = await work.start();
      const version = await work.handIn(first, 'The door is blue.');
      const back = { ...version, decision, feedback: 'Say which blue.' };
      const requestId = randomUUID();
      const answer = ok(await send('artifact.review.decide', back, requestId));
      expect(answer).toMatchObject({ ...version, decision, followUpTurnId: expect.any(String) });
      const again = await workOf(answer.followUpTurnId);
      expect(again.lineage.threadId).toBe(threadId);
      expect(again.input).toContain(words);
      expect(again.input).toContain('Say which blue.');
      expect(packageOf(again).artifact(version.artifactId, 1)).toBe('The door is blue.');
      expect(await review(version)).toMatchObject({
        ...{ decision, feedback: 'Say which blue.', followUpTurnId: answer.followUpTurnId },
      });

      expect(ok(await send('artifact.review.decide', back, requestId))).toEqual(answer);
      expect(
        await send('artifact.review.decide', { ...back, feedback: 'Another word.' }, requestId)
      ).toMatchObject({ status: 409, body: { code: 'idempotency_key_conflict' } });
      expect(await send('artifact.review.decide', back)).toMatchObject({
        ...{ status: 409, body: { code: 'stale' } },
      });
      expect(await work.end(again)).toMatchObject({
        ...{ status: 'completed', agentId: WORKER_AGENT },
      });
      expect(ok(await send('artifact.review.decide', back, requestId))).toEqual(answer);
      expect(await messages()).toHaveLength(2);
      expect(host.turns).toHaveLength(2);
    },
    240_000
  );

  it('stays open while its Thread is busy, and without feedback', async () => {
    const work = await openWork();
    const { send, review } = work;
    const version = await work.handIn(await work.start(), 'The door is blue.');
    const back = { ...version, decision: 'needs_refinement', feedback: 'Say which blue.' };
    const requestId = randomUUID();
    const busy = await work.start();
    expect(await send('artifact.review.decide', back, requestId)).toMatchObject({
      ...{ status: 409, body: { code: 'thread_busy' } },
    });
    expect(await send('artifact.review.decide', { ...version, decision: 'redo' })).toMatchObject({
      ...{ status: 400 },
    });
    expect(await review(version)).toMatchObject({ decision: null, followUpTurnId: null });
    await work.end(busy);
    const { followUpTurnId } = ok(await send('artifact.review.decide', back, requestId));
    await work.workOf(followUpTurnId);
  }, 240_000);

  it.each(['redo', 'accepted'])(
    'stays open when its stored file was changed (%s)',
    async (decision) => {
      const work = await openWork();
      const { core, workspaceId, send, review } = work;
      const text = 'The door is blue.';
      const version = await work.handIn(await work.start(), text);
      const root = join(core.dataRoot, 'workspaces', workspaceId, 'artifacts');
      const files = (await readdir(root, { recursive: true })).filter(
        (path) => path.includes(version.artifactId) && path.endsWith('payload')
      );
      expect(files).toHaveLength(1);
      const file = join(root, files[0]!);
      await chmod(file, 0o600);
      await writeFile(file, text.replace('blue', 'gray'));
      const answer = await send('artifact.review.decide', {
        ...{ ...version, decision, feedback: 'Say which blue.' },
      });
      expect(answer).toMatchObject({ status: 409, body: { code: 'recovery_required' } });
      expect(await review(version)).toMatchObject({ decision: null, followUpTurnId: null });
      expect(await work.messages()).toHaveLength(1);

      // The Review can still be decided when the file is whole again.
      await writeFile(file, text);
      ok(await send('artifact.review.decide', { ...version, decision: 'accepted' }));
    },
    240_000
  );

  it('stays open when its Agent is not enabled any more', async () => {
    const work = await openWork();
    const { core, host, workspaceId, owner } = work;
    const version = await work.handIn(await work.start(), 'The door is blue.');
    await host.disconnect();
    const administrator = seed.team.administrator;
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    };
    const current = await readStandingConfig(core, administrator.session, agentKey);
    if (!current.currentRevisionId || !current.document) {
      throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
    }
    const validated = ok(
      await core.call(
        'config.validate',
        {
          key: agentKey,
          expectedRevisionId: current.currentRevisionId,
          text: null,
          remove: true,
        },
        administrator.session
      )
    );
    if (!validated.valid) {
      throw new Error(`Expected Agent removal to validate: ${JSON.stringify(validated.errors)}`);
    }
    const requestId = randomUUID();
    ok(
      await core.call(
        'config.apply',
        {
          requestId,
          key: agentKey,
          targetGeneration: validated.targetGeneration ?? current.targetGeneration,
          expectedRevisionId: current.currentRevisionId,
          ...(validated.readSet ? { expectedReadSet: validated.readSet } : {}),
          text: null,
          remove: true,
          reason: `Remove ${WORKER_AGENT} before a redo.`,
        },
        administrator.session,
        requestId
      )
    );
    await core.stop();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const back = { workspaceId, ...version, decision: 'redo', feedback: 'Say which blue.' };
    expect(await next.call('artifact.review.decide', back, owner.session)).toMatchObject({
      ...{ status: 409, body: { code: 'stale' } },
    });
    const { artifactId } = version;
    const { reviews } = ok(
      await next.call('artifact.review-list', { workspaceId, artifactId }, owner.session)
    );
    expect(reviews).toMatchObject([{ decision: null, followUpTurnId: null }]);
  }, 240_000);
});

describe('the next revision of a Material', () => {
  it('comes from the Worker that got the current one, after a person accepted it', async () => {
    const work = await openWork();
    const { materialId, revisionId } = await work.attach();
    const worker = await work.start();
    const proposal = proposalOf(worker);
    expect(proposal.materialProposal).toMatchObject({ materialId, baseRevisionId: revisionId });
    const version = await work.handIn(worker, NEXT, proposal);
    expect(await work.review(version)).toMatchObject(proposal);
    const read = async () => (await work.call('material.read', { materialId })).material;
    expect(await read()).toMatchObject({ currentRevisionId: revisionId });

    await work.call('artifact.review.decide', { ...version, decision: 'accepted' });
    const { appliedMaterialRevisionId } = await work.review(version);
    expect(await read()).toMatchObject({ currentRevisionId: appliedMaterialRevisionId });
    expect(
      await work.call('material.revision-read', {
        ...{ materialId, revisionId: appliedMaterialRevisionId },
      })
    ).toMatchObject({ revision: { content: NEXT, contentDigest: contentDigest(NEXT) } });
  }, 240_000);

  it('is not taken from a Worker that did not get its base, nor as anything but its kind of text', async () => {
    const work = await openWork();
    const { revisionId, save } = await work.attach();
    const worker = await work.start();
    const { materialProposal } = proposalOf(worker);
    const newer = await save(NEXT, revisionId);
    const refused = { code: 'invalid_request' };
    const propose = (over: object, text: string | Buffer = 'Use no oil.', file: object = {}) =>
      work.submit(worker, text, {
        ...{ requestId: randomUUID(), materialProposal: { ...materialProposal, ...over } },
        ...file,
      });
    // The Worker can learn of a revision without having got it.
    expect(
      await propose({ baseRevisionId: newer, baseContentDigest: contentDigest(NEXT) })
    ).toMatchObject(refused);
    expect(await propose({ baseContentDigest: contentDigest(NEXT) })).toMatchObject(refused);
    expect(await propose({}, 'Use no oil.', { mediaType: 'text/plain' })).toMatchObject(refused);
    expect(await propose({}, Buffer.from([0x23, 0xff, 0xfe]))).toMatchObject(refused);
    expect((await work.call('artifact.list')).items).toEqual([]);
    await work.end(worker);

    // The next Worker of the Thread gets the newer revision, and nothing for the older one.
    const next = await work.start();
    expect(packageOf(next).materials).toMatchObject([{ revisionId: newer }]);
    expect(
      await work.submit(next, 'Use no oil.', { ...{ requestId: 'old', materialProposal } })
    ).toMatchObject(refused);
  }, 240_000);

  it('can be proposed again when a person sends the proposal back', async () => {
    const work = await openWork();
    const { materialId, revisionId, save } = await work.attach();
    const version = await work.handIn(...(await proposed(work)));
    const back = { ...version, decision: 'needs_refinement', feedback: 'Name the brand.' };
    // The same word stands there twice, and the person means the second one.
    const start = BASE.lastIndexOf('oil');
    const place = { start, end: start + 'oil'.length };
    const rangeFeedback = {
      ...{ materialId, revisionId, contentDigest: contentDigest(BASE) },
      ...{ ...place, originalText: 'oil' },
    };
    const { followUpTurnId } = ok(
      await work.send('artifact.review.decide', { ...back, rangeFeedback })
    );
    const again = await work.workOf(followUpTurnId);
    expect(again.input).toContain(`from position ${place.start} to ${place.end}`);
    expect(packageOf(again).artifact(version.artifactId, 1)).toBe(NEXT);
    expect(packageOf(again).materials).toMatchObject([{ revisionId }]);
    const second = await work.handIn(again, 'Use linseed oil of Smith.', proposalOf(again));
    expect(await work.review(second)).toMatchObject(proposalOf(again));

    // Nobody can work on after a base that a person has replaced meanwhile.
    await save('Use wax.', revisionId);
    expect(await work.send('artifact.review.decide', { ...back, ...second })).toMatchObject({
      status: 409,
      body: { code: 'conflict' },
    });
    expect(await work.review(second)).toMatchObject({ decision: null });
  }, 240_000);

  it('is still named when the Thread has another Material by now', async () => {
    const work = await openWork();
    const { materialId, revisionId } = await work.attach();
    const [worker, text, proposal] = await proposed(work);
    const { baseContentDigest } = proposal.materialProposal;
    const version = await work.handIn(worker, text, proposal);
    const { threadId } = work;
    await work.call('material.unbind', { threadId, materialId, expectedBindingState: 'bound' });
    const other = await work.attach();
    const back = { ...version, decision: 'redo', feedback: 'Name the brand.' };
    const { followUpTurnId } = ok(await work.send('artifact.review.decide', back));
    const again = await work.workOf(followUpTurnId);
    expect(again.input).toContain(
      `the Material ${materialId}, after its revision ${revisionId} with the content digest ${baseContentDigest}`
    );
    expect(packageOf(again).materials).toMatchObject([{ materialId: other.materialId }]);
  }, 240_000);
});

/** A Worker with the Material, and the proposal that it hands in. */
async function proposed(work: Awaited<ReturnType<typeof openWork>>) {
  const worker = await work.start();
  return [worker, NEXT, proposalOf(worker)] as const;
}
