// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeToolRestriction } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  openSession,
  type Person,
  partOfSetup,
  startCore,
} from '../test-support/core-process.js';
import { DiscordSender } from '../test-support/discord-sender.js';
import { restrictThread } from '../test-support/governed-change.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  answerQuestion,
  askQuestion,
  completeTurn,
  endOfTask,
  eventually,
  firstRun,
  type OutsideHost,
  openBeforeTheHost,
  preparationOfTheImage,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerTask,
} from '../test-support/outside-host.js';
import {
  openOperator,
  presentCredential,
  registerTool,
} from '../test-support/stored-credentials.js';
import { reportOf, SUBMIT } from '../test-support/worker-tools.js';
import {
  contentDigest,
  page,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

/** One public read, and a text by which its reply shows the record that a case wrote. */
interface Kept {
  readonly operation: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly reader: Caller;
  readonly marker: string;
  /** How a later reply may differ: Core adds to some records by itself, and some lists promise no order. */
  readonly may?: 'grow' | 'reorder' | undefined;
  /** A request that Core had accepted before is sent again, and gets its first answer. */
  readonly requestId?: string;
}

/** Writes one group of records through public operations, and tells how they are read. */
type Write = () => Promise<readonly Kept[]>;

const REPOSITORY = 'https://github.com/example/launch.git';

let core: Core;
let host: OutsideHost;
/** Throws where a case needs the Host and Core did not let it in. */
let needHost: () => void;
/** The Task whose Worker asked a question that is still open at the crash. */
let open: { readonly task: WorkerTask; readonly requestId: string };
let provider: ModelProvider;
let upstream: McpHttpStub;
let workspaceId: string;
let administrator: Person;
let owner: Person;
let member: Person;
let operator: Caller;
const discord = new DiscordSender();

const call = async (operation: string, input: object, caller: Caller) =>
  ok(await core.call(operation, input as Readonly<Record<string, unknown>>, caller));

/** Reads the same Workspace as its owner. */
const keeper =
  (kept: Kept[], { session }: Person = owner) =>
  (operation: string, marker: string, input: object = {}, may?: Kept['may']) =>
    kept.push({
      operation,
      input: { workspaceId, ...input },
      reader: session,
      marker,
      may,
    });

/**
 * Checks that Core lists each input that the Worker of a Turn was given, and no other: what it was,
 * where the Worker had it, and what Core has to clean up. Answers how each list shows it.
 */
async function inputsOfTheWorker(turnId: string): Promise<readonly (readonly [string, string])[]> {
  const list = async (operation: string) =>
    (await call(operation, { workspaceId }, owner.session)).items as Record<string, unknown>[];
  const launches = (await list('environment.snapshot-list')) as unknown as {
    readonly turnId: string;
    readonly snapshotId: string;
    readonly snapshot: { readonly workspace: { readonly inputs: readonly unknown[] } };
  }[];
  const [launch] = launches.filter((item) => item.turnId === turnId);
  if (!launch) throw new Error('Core lists no environment for the Worker.');
  const { inputs } = launch.snapshot.workspace;
  const placed = (await list('sync.materialization-list')).filter(
    ({ packageSnapshotId }) => packageSnapshotId === launch.snapshotId
  );
  expect(placed).toHaveLength(inputs.length);
  const given = (await list('sync.input-snapshot-list')).map(({ id }) => id);
  expect(given).toEqual(
    expect.arrayContaining(placed.map(({ inputSnapshotId }) => inputSnapshotId))
  );
  const handles = (await list('sync.backend-handle-list')).map(
    ({ materializationRecordId }) => materializationRecordId
  );
  expect(handles).toEqual(expect.arrayContaining(placed.map(({ id }) => id)));
  // A Worker without inputs leaves the lists empty, and they stay so.
  return [
    ['sync.materialization-list', String(placed[0]?.id ?? '"items":[]')],
    ['sync.input-snapshot-list', String(placed[0]?.inputSnapshotId ?? '"items":[]')],
    ['sync.backend-handle-list', String(placed[0]?.id ?? '"items":[]')],
  ];
}

const GROUPS: Readonly<Record<string, Write>> = {
  'the content of a Workspace': async () => {
    // Workspace and Thread records, Materials, files and the decision on a restriction.
    const kept: Kept[] = [];
    const keep = keeper(kept);
    for (const { operation, input, marker } of await writeWorkspaceContent(
      core,
      workspaceId,
      owner
    ))
      keep(operation, marker, input);
    keep('workspace.member-list', member.userId);
    // The member finds every shared Thread but the restricted one.
    await restrictThread(core, workspaceId, owner);
    keeper(kept, member)('thread.list', 'Shared launch heron');
    return kept;
  },

  'Knowledge and its proposals': async () => {
    const kept: Kept[] = [];
    const keep = keeper(kept);
    for (const { operation, input, marker } of await writeKnowledge(core, workspaceId, owner))
      keep(operation, marker, input);
    const { knowledgeBaseId, notebookRevision } = await call(
      'knowledge.notebook.list',
      { workspaceId },
      owner.session
    );
    const scope = { kind: 'workspace', workspaceId } as const;
    const source = formatReferenceUri(
      { scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`, objectId: 'launch' },
      contentDigest(page('Launch', 'Page lapwing', scope))
    );
    const text = page('Proposal', 'Page dunlin', scope)
      .replace('source_refs: []', `source_refs: ${JSON.stringify([source])}`)
      .replace('user-authored', 'accepted');
    const draft = await call(
      'knowledge.proposal.draft',
      {
        workspaceId,
        baseRevision: notebookRevision,
        knowledgePageId: 'proposal',
        canonicalPageBytes: text,
        contentDigest: contentDigest(text),
        sourceReferences: [source],
        rationale: 'It helps the launch.',
        confidence: 0.8,
      },
      owner.session
    );
    keep('knowledge.proposal.read', 'proposal.md', {
      proposalId: draft.proposalId ?? draft.id ?? draft.proposal.id,
      offset: 0,
    });
    keep('knowledge.notebook.history', 'Record the launch decision');
    return kept;
  },

  'the memory of a person': async () => {
    const { session: reader, userId } = owner;
    const requestId = randomUUID();
    const input = {
      baseRevision: null,
      pageId: 'style',
      summary: 'Remember my style',
      content: page('Style', 'Memory wagtail', { kind: 'user', userId }),
    };
    ok(await core.call('memory.create', input, reader, requestId));
    return [
      {
        operation: 'memory.read',
        input: { pageId: input.pageId },
        reader,
        marker: 'Memory wagtail',
      },
      { operation: 'memory.create', input, reader, requestId, marker: 'style' },
    ];
  },

  'a Goal': async () => {
    const kept: Kept[] = [];
    const intent = 'Launch the curlew';
    const { goal } = await call('goal.create', { workspaceId, intent }, owner.session);
    const scope = { workspaceId, threadId: goal.threadId, goalId: goal.goalId };
    const card = { ...scope, description: 'Write the notes', priority: 1 };
    await call('goal.card.create', card, owner.session);
    keeper(kept)('goal.read', intent, scope);
    keeper(kept)('goal.read', card.description, scope);
    return kept;
  },

  'a Light App and its earlier form': async () => {
    const kept: Kept[] = [];
    const field = (name: string, required: boolean) => ({
      name,
      type: 'text',
      required,
      description: name,
    });
    const definition = {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Birds',
      purpose: 'Count birds.',
    };
    const birds = { name: 'birds', type: 'base', description: 'Birds.', indexes: [] };
    const collections = [{ ...birds, fields: [field('note', true)] }];
    const create = { workspaceId, ...definition, collections };
    const { appId } = await call('kernel.apps.create', create, owner.session);
    const record = { workspaceId, appId, collection: 'birds', schemaRevision: 1 };
    const data = { note: 'Record siskin' };
    await call('kernel.records.create', { ...record, data }, owner.session);
    const app = await call('kernel.apps.get', { workspaceId, appId }, owner.session);
    const stored = (app.schema ?? app.definition).collections[0];
    const update = {
      workspaceId,
      appId,
      expectedAppRevision: app.appRevision,
      expectedSchemaRevision: app.schemaRevision,
      schema: {
        ...definition,
        collections: [{ ...stored, fields: [...stored.fields, field('place', false)] }],
      },
    };
    await call('kernel.schema.update', update, owner.session);
    const keep = keeper(kept);
    keep('kernel.apps.get', 'place', { appId });
    keep('kernel.records.list', data.note, { ...record, schemaRevision: 2 });
    keep('kernel.snapshots.list', 'definition-migration', { appId });
    return kept;
  },

  'the work of a Worker': async () => {
    // Turns with their Items, usage, evidence, the captured setup, a presentation, a report and an open question.
    needHost();
    const kept: Kept[] = [];
    const requestId = randomUUID();
    let presentationId = '';
    host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from('# Report\n') : turn.transcript(path);
    host.worker = async (turn) => {
      await turn.start();
      accepted(await turn.infer('Which bird?'));
      accepted(await turn.tool('openkit-work', SUBMIT, reportOf(turn, { title: 'Report wigeon' })));
      const surfaceId = 'view';
      const { threadId, turnId } = turn.lineage;
      const components = [{ id: 'root', component: 'Text', text: { path: '/text' } }];
      const version = 'v0.9';
      const catalogId = 'urn:openkit:a2ui:catalog:native:v1';
      const publication = {
        workspaceId,
        threadId,
        turnId,
        title: 'View',
        fallbackText: 'View teal',
        messages: [
          { version, createSurface: { surfaceId, catalogId, sendDataModel: false } },
          { version, updateComponents: { surfaceId, components } },
        ],
        source: { kind: 'answer', text: 'Answer teal' },
        actions: [],
      };
      ({ id: presentationId } = await call('generative-ui.publish', publication, owner.session));
      await askQuestion(turn, requestId);
      turn.say('Work gadwall');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    const end = await endOfTask(core, host, task, owner);
    host.worker = completeTurn;
    const { threadId, turnId } = task;
    const isAnswer = ({ type }: { type: string }) => type === 'assistant-message';
    const itemIds = [end.items.find(isAnswer).id];
    open = { task, requestId };
    await call('thread.mark-read', { workspaceId, threadId, itemIds }, owner.session);

    const keep = keeper(kept);
    keep('turn.read', 'Work gadwall', { threadId, turnId });
    keep('thread.items', 'Work gadwall', { threadId, limit: 100 });
    keep('thread.timeline', 'Work gadwall', { threadId });
    keep('thread.read-state', itemIds[0], { threadId, itemIds });
    keep('artifact.list', 'Report wigeon', {}, 'reorder');
    keep('generative-ui.get', 'View teal', { presentationId });
    keep('attention.list', requestId);
    kept.push({
      operation: 'notification.list',
      input: {},
      reader: owner.session,
      marker: requestId,
    });
    keep('usage.read', turnId, {}, 'grow');
    keep('audit.workspace-list', turnId, {}, 'grow');
    for (const operation of [
      'environment.snapshot-list',
      'evidence.bundle-list',
      'evidence.runtime-list',
    ])
      keep(operation, turnId);
    for (const [operation, marker] of await inputsOfTheWorker(turnId)) keep(operation, marker);
    return kept;
  },

  'the decision about a call that a person allowed': async () => {
    needHost();
    let approvalRequestId = '';
    host.worker = async (turn) => {
      await turn.start();
      const { text } = await turn.tool('openkit-work', SUBMIT, reportOf(turn));
      approvalRequestId = JSON.parse(text).result.structuredContent.requestId;
      const { threadId, turnId } = turn.lineage;
      const requestId = randomUUID();
      const request = { workspaceId, threadId, turnId, approvalRequestId, requestId };
      const answer = { ...request, decision: 'granted' };
      ok(await core.call('approval.respond', answer, member.session, requestId));
      accepted(await turn.finish());
      // Core tells the Worker the outcome in a Turn of its own.
      host.worker = completeTurn;
    };
    const task = await startTask(core, workspaceId, member);
    await endOfTask(core, host, task, member);
    const later = await eventually(
      'the Turn that takes the outcome',
      async () =>
        host.turns.find(
          ({ lineage }) => lineage.threadId === task.threadId && lineage.turnId !== task.turnId
        ),
      host
    );
    await endOfTask(core, host, { ...task, turnId: later.lineage.turnId }, member);
    const kept: Kept[] = [];
    const keep = keeper(kept, member);
    keep('permission.workspace-list', approvalRequestId);
    keep('thread.items', approvalRequestId, { threadId: task.threadId, limit: 100 });
    return kept;
  },

  'a schedule and its past runs': async () => {
    needHost();
    const scheduledAt = new Date(Date.now() + 2000).toISOString();
    const scheduled = await scheduleWork(core, workspaceId, owner, scheduledAt);
    const { automationId } = scheduled;
    const run = await firstRun(core, workspaceId, owner, scheduled);
    const { turnId } = run;
    await endOfTask(core, host, run, owner);
    const { session: reader } = owner;
    return [
      { operation: 'automation.list', input: {}, reader, marker: 'Daily knot' },
      { operation: 'automation.history', input: { automationId }, reader, marker: turnId },
    ];
  },

  'secrets, their grants and their use': async () => {
    const kept: Kept[] = [];
    const secret = { secretKind: 'api-key', material: `fixture-secret-${randomUUID()}` };
    const { referenceId } = await call(
      'vault.secret-create',
      { workspaceId, ...secret },
      administrator.session
    );
    await call('vault.grant-create', { workspaceId, referenceId }, administrator.session);
    const keep = keeper(kept, administrator);
    keep('vault.reference-list', referenceId);
    keep('vault.grant-list', referenceId);

    const tool = await registerTool(core, operator, { kind: 'server' }, upstream.url);
    const material = `fixture-secret-${randomUUID()}`;
    const stored = await call('vault.server-mcp-secret-create', { material }, operator);
    const { grantId } = await call(
      'vault.server-mcp-grant-create',
      { referenceId: stored.referenceId },
      operator
    );
    ok((await presentCredential(core, operator, upstream, tool, grantId)).reply);
    for (const operation of [
      'vault.server-mcp-grant-list',
      'vault.server-use-list',
      'vault.server-mcp-injection-plan-list',
      'vault.server-mcp-injection-receipt-list',
    ])
      kept.push({ operation, input: {}, reader: administrator.session, marker: grantId });
    for (const operation of ['permission.server-list', 'audit.server-list'])
      kept.push({
        operation,
        input: {},
        reader: administrator.session,
        marker: 'vault',
        may: 'grow',
      });
    return kept;
  },

  'a prepared Worker image': async () => {
    needHost();
    const input = await preparationOfTheImage(core, administrator);
    const { session: reader } = administrator;
    const operation = 'worker-environment.prepare';
    const requestId = randomUUID();
    const { workspaceId: personal, turnId } = ok(
      await core.call(operation, input, reader, requestId)
    );
    const turn = { workspaceId: personal, threadId: input.administrationThreadId, turnId };
    await eventually(
      'the prepared image',
      async () => {
        const { preparation } = await call('turn.read', turn, reader);
        return preparation?.state === 'resolved' ? true : undefined;
      },
      host
    );
    return [
      { operation, input, reader, requestId, marker: turnId },
      { operation: 'turn.read', input: turn, reader, marker: 'resolved' },
    ];
  },

  'a paired Discord account and what it was told': async () => {
    const account = '4200';
    const { challenge } = await call('channel.discord.pair', {}, owner.session);
    ok(await discord.deliver(core, discord.command(account, 'pair', { challenge })));
    return [
      {
        operation: 'channel.discord.status',
        input: {},
        reader: owner.session,
        marker: account,
      },
    ];
  },
};

const read = async ({ operation, input, reader, marker, requestId }: Kept) => {
  const reply = await core.call(operation, input, reader, requestId);
  ok(reply);
  expect(reply.raw.includes(marker), `${operation}: ${reply.raw}`).toBe(true);
  // The age of an open request is a clock, not a record.
  return JSON.parse(JSON.stringify(reply.body), (name, value) =>
    name === 'ageSeconds' ? undefined : value
  );
};

/** For each group: how its records are read and what the reads gave before the crash, or why it could not be written. */
const before = new Map<
  string,
  { kept: readonly Kept[]; replies: unknown[] } | { error: unknown }
>();

beforeAll(async () => {
  provider = await startModelProvider();
  upstream = await createMcpHttpStub();
  const seed = await seedWorkers(provider);
  const { dataRoot } = seed.team;
  workspaceId = seed.team.workspaceId;
  await discord.configure(dataRoot);
  await arrangeToolRestriction(dataRoot, seed.team.administrator.userId, {
    workspaceId,
    userId: seed.team.member.userId,
    serverId: 'openkit-work',
    toolName: SUBMIT,
    effect: 'require_approval',
  });

  ({ core, host } = await openBeforeTheHost(seed));
  needHost = await partOfSetup(async () => {
    seed.needHost();
    await host.connect();
  });
  // The public HTTPS address of a deployment with Discord needs new Web sessions.
  administrator = await openSession(core, 'administrator');
  owner = await openSession(core, 'owner');
  member = await openSession(core, 'member');
  operator = await openOperator(core, administrator);
  const kept = new Map<string, readonly Kept[]>();
  for (const [name, write] of Object.entries(GROUPS))
    try {
      kept.set(name, await write());
    } catch (error) {
      before.set(name, { error });
    }
  await host.disconnect();
  for (const [name, reads] of kept)
    try {
      const replies: unknown[] = [];
      for (const one of reads) replies.push(await read(one));
      before.set(name, { kept: reads, replies });
    } catch (error) {
      before.set(name, { error });
    }
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
}, 300_000);

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
  await provider?.close();
});

describe('a deployment that starts again after a crash', () => {
  it.each(Object.keys(GROUPS))('answers the same about %s', async (name) => {
    // A-FLT-57, A-STO-12, A-EVO-25
    const known = before.get(name)!;
    if ('error' in known) throw known.error;
    for (const [index, one] of known.kept.entries()) {
      const [earlier, now] = [known.replies[index], await read(one)] as [object, object];
      if (!one.may) expect(now, one.operation).toEqual(earlier);
      for (const [name, records] of one.may ? Object.entries(earlier) : []) {
        if (!Array.isArray(records)) continue;
        expect(now, one.operation).toHaveProperty(name, expect.arrayContaining(records));
        if (one.may === 'reorder') expect(now).toHaveProperty(`${name}.length`, records.length);
      }
    }
  });

  it('lets the known Host finish the open work without a new enrollment', async () => {
    // A-FLT-57, A-PRT-67
    needHost();
    let input = '';
    host.worker = async (turn) => {
      input = turn.input;
      await completeTurn(turn);
    };
    await host.connect();
    ok(await answerQuestion(core, owner, open.task, open.requestId, 'Left, exactly'));
    await eventually('the answered Worker', async () => input || undefined, host);
    expect(input).toContain('Left, exactly');
  });

  it('still shows the repository that the stored catalog of a Workspace names', async () => {
    // A-STO-12, A-EVO-25
    // The operation that supplies a repository asks GitHub for its commit, so the case writes the stored catalog.
    const { dataRoot } = core;
    await host.disconnect();
    await core.stop();
    const catalog = join(dataRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc');
    await mkdir(dirname(catalog), { recursive: true });
    const source = {
      id: 'workspace-repository',
      kind: 'git',
      displayName: 'launch',
      locator: { url: REPOSITORY, commit: 'a'.repeat(40) },
      access: 'read-write',
      sensitivity: 'public',
      allowedSlotKinds: ['worktree'],
      status: 'active',
      extensions: { 'openkit.workspace-repository': 1 },
    };
    await writeFile(catalog, JSON.stringify({ schemaVersion: 1, sources: [source] }));

    core = await startCore({ dataRoot, mode: 'server', identified: true });
    const workspace = await core.call('workspace.read', { workspaceId }, owner.session);
    expect(workspace.raw).toContain(REPOSITORY);
  });
});
