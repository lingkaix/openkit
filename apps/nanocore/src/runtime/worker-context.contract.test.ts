// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { contentDigest, importFile, page } from '../test-support/workspace-content.js';

/*
 * What a Worker can read before it works: the message, the notebook of its Workspace, the Material of
 * its Thread and the Artifacts that the person pointed to.
 */

const LOST = { status: 409, body: { code: 'recovery_required' } };

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator, workspaceId } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const path = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.workspace.defaultAgentId = WORKER_AGENT;
  await writeFile(path, JSON.stringify(config));
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The files of the package that one Worker got, by path. */
function packageOf({ lineage, place }: WorkerTurn) {
  const root = `context/${workerSessionInputPaths(lineage.launchId).contextRelativePath}/`;
  const files = new Map(
    [...place.files].flatMap(([path, bytes]) =>
      path.startsWith(root) ? [[path.slice(root.length), bytes] as const] : []
    )
  );
  const text = (path: string) => files.get(path)?.toString('utf8');
  const manifest = JSON.parse(text('package.json') ?? 'null');
  const original = (digest: string) => text(`originals/${digest.replace('sha256:', '')}`);
  return { files, text, manifest, original, overview: text('knowledge-overview.md') ?? '' };
}

/** A person who gives work to Workers in one shared Thread. */
async function openThread(core: Core, host: OutsideHost) {
  const { workspaceId, owner } = seed.team;
  const call = async (operation: string, input: object = {}) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session, randomUUID()));
  const { id: threadId } = await call('thread.create', { name: 'Work', visibility: 'workspace' });
  /** What a Worker of this Thread gets, or one of a new Task when the person points to Artifacts. */
  const work = async (input: string, artifactRefs?: readonly object[]) => {
    const { turn } = artifactRefs
      ? await call('conversation.submit', {
          ...{ threadId, targetRef: 'new-task-worker', input, artifactRefs },
        })
      : await call('task.start', { threadId, input });
    const task = { workspaceId, threadId: turn.threadId, turnId: turn.id };
    const end = await endOfTask(core, host, task, owner);
    expect(end).toMatchObject({ status: 'completed', error: null });
    const worker = host.turns.find(({ lineage }) => lineage.turnId === turn.id) as WorkerTurn;
    return { worker, turnId: turn.id as string, given: packageOf(worker) };
  };
  const file = (path: string) =>
    readFile(join(core.dataRoot, 'workspaces', workspaceId, 'threads', threadId, path), 'utf8');
  /** What Core keeps beside the package of one Turn. */
  const record = async (turnId: string) =>
    JSON.parse(await file(`turns/${turnId}/context-package.json`));
  return { workspaceId, threadId, call, work, file, record };
}

type Conversation = Awaited<ReturnType<typeof openThread>>;

/** A person writes one page of the notebook. */
async function writePage({ call, workspaceId }: Conversation, title: string, body: string) {
  const { notebookRevision } = await call('knowledge.notebook.list');
  return call('knowledge.notebook.create', {
    baseRevision: notebookRevision,
    path: `${title.toLowerCase()}.md`,
    summary: `Write ${title}`,
    content: page(title, body, { kind: 'workspace', workspaceId }),
  });
}

/** A person attaches a Material with one text to the Thread. */
async function attach({ call, threadId }: Conversation, content: string, sensitivity = 'internal') {
  const { materialId } = await call('material.create', {
    title: 'Plan',
    kind: 'markdown',
    sensitivity,
  });
  let expectedRevisionId: string | null = null;
  const save = async (text: string) => {
    const saved = await call('material.revision-save', {
      materialId,
      expectedRevisionId,
      content: text,
      contentDigest: contentDigest(text),
    });
    expectedRevisionId = saved.revisionId;
    return saved.revisionId as string;
  };
  const revisionId = await save(content);
  await call('material.bind', { threadId, materialId, expectedBindingState: 'not_bound' });
  const queued = async () =>
    (await call('material.thread-read', { threadId })).material?.latestQueuedRevisionId;
  return { materialId, revisionId, save, queued };
}

describe('a Worker', () => {
  it('learns where its context is before the exact words of the person', async () => {
    const { core, host } = await openWorkers(seed);
    const { work } = await openThread(core, host);
    const { worker, given } = await work('Paint the door.');
    const { contextRoot } = workerSessionInputPaths(worker.lineage.launchId);
    expect(worker.input.endsWith('\n\nThe request of the person:\nPaint the door.')).toBe(true);
    expect(worker.input).toContain(contextRoot);
    expect(given.text('instructions.md')).toBe('Paint the door.');
    expect(worker.package.workspace.inputs).toEqual([
      expect.objectContaining({ kind: 'generated', target: contextRoot, access: 'read-only' }),
    ]);
  });

  it('gets the overview of the notebook and the pages that fit its message', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    await writePage(conversation, 'Door', 'The door of the pavilion is painted with walnut oil.');
    await writePage(conversation, 'Lunch', 'Soup is served at noon.');
    const { given } = await conversation.work('Which oil is for the door of the pavilion?');
    const selected = given.manifest.knowledgeSelections.find(
      ({ knowledgePageId }: { knowledgePageId: string }) => knowledgePageId === 'door'
    );
    expect(given.text(selected?.packagePath)).toContain('walnut oil');
    expect(given.overview).toMatch(/^<knowledge_overviews>.*<\/knowledge_overviews>$/s);
    expect(given.overview).toContain('"truncated":false');
  });

  it('A-POL-59: tells the Assistant that an answer of a Worker rests on an overview that says something else', async () => {
    const { core, host } = await openWorkers(seed);
    const { call, work } = await openThread(core, host);
    const writeOverview = async (line: string) => {
      const { notebookRevision: baseRevision } = await call('knowledge.notebook.list');
      const content = `---\nokf_version: "0.3"\n---\n# Overview\n\n${line}\n`;
      const changes = [{ path: 'index.md', content }];
      await call('knowledge.notebook.update', { baseRevision, summary: 'Change it.', changes });
    };
    const talk = await call('thread.create', { name: 'Talk', visibility: 'private' });
    /** What the Assistant finds of the answer when a person asks for it. */
    const found = async () => {
      let result: unknown;
      provider.answer = (request) => {
        result = lastToolResult(request);
        const query = 'cobalt';
        return result === undefined
          ? { toolCalls: [{ name: 'thread_history_read', arguments: { query } }] }
          : { text: 'Read.' };
      };
      await call('conversation.submit', {
        ...{ threadId: talk.id, targetRef: 'internal-role:assistant', input: 'What color is it?' },
      });
      const { items } = result as { items: { text: string; knowledge?: object }[] };
      return items.map(({ text, knowledge }) => ({ text, knowledge }));
    };

    await writeOverview('The gate is painted in cobalt.');
    const works = host.worker;
    host.worker = async (turn) => {
      await turn.start();
      turn.say('The gate is cobalt.');
      await turn.finish();
    };
    const { given } = await work('Which color has the gate?');
    host.worker = works;
    expect(given.overview).toContain('cobalt');
    const text = 'The gate is cobalt.';
    expect(await found()).toEqual([{ text }]);
    await writeOverview('The gate is not painted.');
    const pages = [{ notebook: 'workspace', pageId: 'index', state: 'changed' }];
    expect(await found()).toEqual([{ text, knowledge: { pages } }]);
  });

  it('gets nothing of a closed conversation through the notebook', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { call, workspaceId } = conversation;
    const secret = await openThread(core, host);
    const { turnId } = await secret.work('The pavilion has a hidden door.');
    const { notebookRevision } = await call('knowledge.notebook.list');
    await call('knowledge.notebook.create', {
      baseRevision: notebookRevision,
      path: 'hidden.md',
      summary: 'Write what was said',
      content: page(
        'Hidden',
        'The pavilion has a hidden door.',
        { kind: 'workspace', workspaceId },
        [`turn:${turnId}`]
      ),
    });
    // The person who asks may still read it. Not everybody who reads the work of this Worker may.
    const { owner } = seed.team;
    await restrictThread(core, workspaceId, owner, { target: secret.threadId, readers: [owner] });
    const { given } = await conversation.work('Where is the hidden door of the pavilion?');
    expect(given.manifest.knowledgeSelections).toEqual([]);
    expect([...given.files.values()].join('\n')).not.toContain('The pavilion has a hidden door.');
  });
});

describe('an Artifact that the person points to', () => {
  it('comes with its beginning, and complete beside it', async () => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, work } = await openThread(core, host);
    const { owner } = seed.team;
    const bytes = `${'The door is blue. 门是蓝色的。\n'.repeat(400)}The end.`;
    const file = { title: 'Notes', bytes };
    const { artifactId } = ok(await importFile(core, workspaceId, file, owner.session));
    const { given } = await work('Read this.', [{ artifactId, artifactVersion: 1 }]);
    const [source] = given.manifest.sourceFiles;
    expect(source).toMatchObject({
      source: { kind: 'artifact', artifactVersion: 1, reference: { objectId: artifactId } },
      name: 'Notes',
      originalDigest: contentDigest(bytes),
      projection: { kind: 'excerpt', truncated: true, availability: 'incomplete' },
    });
    const beginning = given.text(source.packagePath) as string;
    expect(beginning.length).toBeGreaterThan(500);
    expect(bytes.startsWith(beginning)).toBe(true);
    expect(given.original(source.originalDigest)).toBe(bytes);
  });
});

describe('the Material of a Thread', () => {
  it('goes to one Worker, and its next revision to the next', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { revisionId, save, queued } = await attach(conversation, 'Use walnut oil.');
    const first = await conversation.work('Do the plan.');
    expect(first.given.manifest.materialSelections).toMatchObject([
      { revisionId, inclusionReason: 'thread_binding', sensitivityDecision: 'included' },
    ]);
    const [{ packagePath }] = first.given.manifest.materialSelections;
    expect(first.given.text(packagePath)).toBe('Use walnut oil.');
    expect(await queued()).toBeNull();

    const second = await conversation.work('Go on.');
    expect(second.given.manifest.materialSelections).toEqual([]);

    const next = await save('Use linseed oil.');
    const third = await conversation.work('Go on.');
    expect(third.given.manifest.materialSelections).toMatchObject([{ revisionId: next }]);
  });

  it('comes completely, also when it is larger than one part that the Host takes', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const text = 'a'.repeat(65_537);
    await attach(conversation, text);
    const message = 'b'.repeat(70_000);
    const { given, worker } = await conversation.work(message);
    const [source] = given.manifest.sourceFiles;
    expect(given.original(source.originalDigest)).toBe(text);
    expect(given.text('instructions.md')).toBe(message);
    expect(worker.input.endsWith(`\n\nThe request of the person:\n${message}`)).toBe(true);
  });

  it('is shown to the person as the revision that the last Worker got, and that the one at work has', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { call, threadId, workspaceId } = conversation;
    const { save, revisionId } = await attach(conversation, 'Use walnut oil.');
    const shown = async () => {
      const { material } = await call('material.thread-read', { threadId });
      return [material.lastWorkerSeenRevisionId, material.currentTurnRevisionId];
    };
    expect(await shown()).toEqual([null, null]);
    const ordinary = host.worker;
    const during: unknown[] = [];
    host.worker = async (turn) => {
      during.push(await shown());
      await ordinary(turn);
    };
    const first = await conversation.work('Do the plan.');
    expect(during).toEqual([[revisionId, revisionId]]);
    expect(await shown()).toEqual([revisionId, null]);

    // A Worker that starts without a new revision changes nothing, and a saved one only waits.
    await conversation.work('Go on.');
    const next = await save('Use linseed oil.');
    expect(await shown()).toEqual([revisionId, null]);
    await conversation.work('Do it again.');
    expect(during).toEqual([
      [revisionId, revisionId],
      [revisionId, null],
      [next, next],
    ]);
    expect(await shown()).toEqual([next, null]);

    // Core does not fall back to an earlier Worker when it lost what the last one got.
    const { turnId } = await conversation.work('And now?');
    expect(turnId).not.toBe(first.turnId);
    const kept = join(core.dataRoot, 'workspaces', workspaceId, 'threads', threadId, 'turns');
    await rm(join(kept, turnId, 'context-package.json'));
    expect(
      await core.call('material.thread-read', { workspaceId, threadId }, seed.team.owner.session)
    ).toMatchObject(LOST);
  });

  it('is not shown as given when Core lost what the Worker got', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { workspaceId, threadId } = conversation;
    const { save, revisionId } = await attach(conversation, 'Use walnut oil.');
    await conversation.work('Do the plan.');
    const next = await save('Use linseed oil.');
    const second = await conversation.work('Do it again.');
    const shown = { status: 200, body: { material: { lastWorkerSeenRevisionId: next } } };
    const read = () =>
      core.call('material.thread-read', { workspaceId, threadId }, seed.team.owner.session);
    expect(await read()).toMatchObject(shown);

    const kept = join(
      ...[core.dataRoot, 'workspaces', workspaceId, 'threads', threadId, 'turns', second.turnId]
    );
    const [selected] = second.given.manifest.materialSelections;
    const { packagePath } = second.given.manifest.sourceFiles.find(
      ({ originalDigest }: { originalDigest: string }) =>
        originalDigest === contentDigest('Use linseed oil.')
    );
    expect(selected.revisionId).toBe(next);
    const file = join(kept, 'context-package', packagePath);
    const words = await readFile(file);
    await writeFile(file, Buffer.from(words).fill(0x78, 0, 4));
    expect(await read()).toMatchObject(LOST);
    await rm(file);
    expect(await read()).toMatchObject(LOST);
    await writeFile(file, words);
    expect(await read()).toMatchObject(shown);
    expect(revisionId).not.toBe(next);
  });

  it.each(['restricted', 'excluded'])('stays out and keeps waiting when it is %s', async (why) => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { materialId, revisionId, queued } = await attach(
      conversation,
      'The combination is QUARTZ-VAULT-4711.',
      why === 'restricted' ? 'restricted' : 'internal'
    );
    if (why === 'excluded')
      await conversation.call('material.exclude', {
        threadId: conversation.threadId,
        materialId,
        expectedBindingState: 'bound',
        expectedInclusionState: 'included',
        expectedQueuedRevisionId: revisionId,
      });
    const { given, turnId } = await conversation.work('Do the plan.');
    expect([...given.files.values()].join('\n')).not.toContain('QUARTZ-VAULT-4711');
    expect(await queued()).toBe(revisionId);
    const reason = why === 'restricted' ? 'sensitive_content' : 'explicit_scope_excluded';
    expect((await conversation.record(turnId)).materialExclusions).toEqual([
      expect.objectContaining({ materialId, revisionId, reason }),
    ]);
  });

  it('stays in the queue, as the notebook stays out, when the rules of the Thread let its Agent read neither', async () => {
    const { core, host } = await openWorkers(seed);
    const conversation = await openThread(core, host);
    const { workspaceId, owner } = seed.team;
    await writePage(conversation, 'Gate', 'The gate of the garden is painted green.');
    const { materialId, revisionId, queued } = await attach(
      conversation,
      'The combination is QUARTZ-VAULT-4711.'
    );
    const readers = [owner];
    await restrictThread(core, workspaceId, owner, {
      ...{ target: conversation.threadId, readers },
      actions: [
        ...['thread.read', 'turn.run', 'runtime.launch', 'workspace.read'],
        ...['workspace.write', 'llm.gateway.use'],
      ],
      agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
    });
    const { given, turnId } = await conversation.work('Which colour has the gate of the garden?');
    expect(given.text('instructions.md')).toBe('Which colour has the gate of the garden?');
    expect([...given.files.values()].join('\n')).not.toContain('QUARTZ-VAULT-4711');
    expect(await queued()).toBe(revisionId);
    // Core knows why it stayed there. The Worker learns nothing of it.
    expect((await conversation.record(turnId)).materialExclusions).toEqual([
      { materialId, revisionId, sensitivity: 'internal', reason: 'policy_excluded' },
    ]);
    expect([...given.files.values()].join('\n')).not.toContain(materialId);
    // Its rules do not let it read the Workspace either.
    expect([...given.files.values()].join('\n')).not.toContain('painted green');
  });
});

it.each(['before its Host connected', 'while its Host made room for the Sandbox'])(
  'is not given when the person of the work lost the Thread %s, also when its Agent keeps it',
  async (when) => {
    const isConnected = when !== 'before its Host connected';
    const { core, host } = await (isConnected ? openWorkers(seed) : openBeforeTheHost(seed));
    const { workspaceId, owner, member } = seed.team;
    if (isConnected) host.room = 'full';
    const words = 'The key is under the third pot.';
    const task = await startTask(core, workspaceId, member, undefined, words);
    if (isConnected) await expect.poll(() => host.waiting, { timeout: 20_000 }).toBe(1);
    // The rules give the Agent of the member all of it, and take only the reading from the member.
    const actions = [
      ...['turn.run', 'runtime.launch', 'workspace.read', 'workspace.write', 'llm.gateway.use'],
    ];
    await restrictThread(core, workspaceId, owner, {
      ...{ target: task.threadId, readers: [member], actions },
      agent: { agentId: WORKER_AGENT, actions: ['thread.read', ...actions] },
    });
    if (isConnected) host.room = 'free';
    else await host.connect();
    const other = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, other, owner)).toMatchObject({ status: 'completed' });
    // Nobody can read this Thread now, so its owner opens it again to see how the work ended.
    await restrictThread(core, workspaceId, owner, { target: task.threadId, readers: [owner] });
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      status: 'failed',
      error: { code: 'source_unavailable' },
    });
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([other.turnId]);
    expect(host.given.some(({ path }) => path.endsWith('instructions.md'))).toBe(true);
    expect(host.given.filter(({ bytes }) => bytes.includes(words))).toEqual([]);
  }
);

it('is on record exactly as the Worker got it, without a second copy of an original', async () => {
  const { core, host } = await openWorkers(seed);
  const conversation = await openThread(core, host);
  await attach(conversation, 'Use walnut oil.');
  const { given, turnId, worker } = await conversation.work('Do the plan.');
  const place = `turns/${turnId}/context-package`;
  for (const [path, bytes] of given.files) {
    if (path.startsWith('originals/'))
      await expect(conversation.file(`${place}/${path}`)).rejects.toThrow('ENOENT');
    else expect(await conversation.file(`${place}/${path}`)).toBe(bytes.toString('utf8'));
  }
  const record = await conversation.record(turnId);
  const { threadId, call } = conversation;
  const { contextPackageDigest, startedAt } = await call('turn.read', { threadId, turnId });
  expect(record).toMatchObject({
    contextPackageId: `ctxpkg_${turnId}`,
    contextPackageDigest,
    launchId: worker.lineage.launchId,
  });
  expect(contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);

  // The two records that it names say where the Worker had these files.
  const base = {
    commit: null,
    contentDigest: worker.package.workspace.inputs[0].materialization.contentDigest,
  };
  const { items: inputs } = await call('sync.input-snapshot-list');
  expect(inputs).toContainEqual(
    expect.objectContaining({ id: record.workspaceInputSnapshotId, writableRoots: [], base })
  );
  const { items: placed } = await call('sync.materialization-list');
  expect(placed).toContainEqual(
    expect.objectContaining({
      id: record.workspaceMaterializationRecordId,
      inputSnapshotId: record.workspaceInputSnapshotId,
      materializedRootRef: workerSessionInputPaths(worker.lineage.launchId).contextRoot,
      createdAt: startedAt,
      base,
    })
  );
});

it('is not on record as given when the Worker did not get a place', async () => {
  const { core, host } = await openWorkers(seed);
  const { workspaceId, threadId, call } = await openThread(core, host);
  host.collected = (mode) => (mode === 'baseline' ? { outcome: 'credential_hit' } : undefined);
  const { turn } = await call('task.start', { threadId, input: 'Do the plan.' });
  const task = { workspaceId, threadId, turnId: turn.id };
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({ status: 'failed' });
  expect(await call('turn.read', { threadId, turnId: turn.id })).toMatchObject({
    contextPackageDigest: null,
  });
  expect((await call('sync.materialization-list')).items).toEqual([]);
});

it('ends the Turn with the reason when the message alone is more than a Worker can take', async () => {
  const { core, host } = await openWorkers(seed);
  const { workspaceId, threadId, call } = await openThread(core, host);
  const { turn } = await call('task.start', { threadId, input: 'a'.repeat(720_000) });
  const task = { workspaceId, threadId, turnId: turn.id };
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
    status: 'failed',
    error: { code: 'worker_context_too_large' },
  });
  expect(host.turns).toEqual([]);
});

it('counts the notebook overview toward the budget and counts Thread Material once near the limit', async () => {
  const { core, host } = await openWorkers(seed);
  const conversation = await openThread(core, host);
  const { workspaceId, threadId, call } = conversation;
  const { notebookRevision: baseRevision } = await call('knowledge.notebook.list');
  await call('knowledge.notebook.update', {
    baseRevision,
    summary: 'Write sized overview.',
    changes: [
      {
        path: 'index.md',
        content: `---\nokf_version: "0.3"\n---\n# Overview\n\n${'o'.repeat(3_000)}\n`,
      },
    ],
  });
  const { revisionId } = await attach(conversation, 'm'.repeat(2_048));

  // Total byte budget is 707,712 bytes ((240,000 - 4,096) * 3). With a ~3,450-byte overview,
  // 701,500 bytes of instructions leaves ~2,762 bytes: enough for one 2,048-byte Material preview,
  // and too little if Material were counted twice (4,096 bytes).
  const { given } = await conversation.work('a'.repeat(701_500));
  expect(Buffer.byteLength(given.overview, 'utf8')).toBeGreaterThan(3_000);
  expect(given.manifest.materialSelections).toMatchObject([{ revisionId }]);

  // 706,000 bytes of instructions fits alone (<= 707,712), but crosses the budget once the ~3,450-byte
  // overview is counted, refusing with worker_context_too_large before launching a Worker.
  const turnsBefore = host.turns.length;
  const { turn } = await call('task.start', { threadId, input: 'b'.repeat(706_000) });
  const task = { workspaceId, threadId, turnId: turn.id };
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
    status: 'failed',
    error: { code: 'worker_context_too_large' },
  });
  expect(host.turns).toHaveLength(turnsBefore);
});
