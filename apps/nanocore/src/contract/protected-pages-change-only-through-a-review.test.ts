// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openNotebook } from '../test-support/notebook.js';

/* The people of a Workspace name pages that nobody changes without a Review. */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebook: ReturnType<typeof openNotebook>;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server' });

beforeAll(async () => {
  team = await seedTeam();
  core = await start();
  notebook = openNotebook(() => core, team.workspaceId, team.owner);
});

// A case that changes the protection starts Core again, and that Core ends with the case.
beforeEach(async () => {
  core = await runningCore(core);
});

afterAll(disposeCores);

async function protect(workspaceId: string, ...reviewRequiredPageIds: string[]) {
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings' as const,
    instanceId: 'default',
  };
  const current = ok(await core.call('config.read', { key }, team.administrator.session));
  // The protection holds for people also while the Knowledge Manager may not publish.
  const nextDocument = {
    ...current.document,
    schemaVersion: 2,
    knowledgeMaintenance: { enabled: false, reviewRequiredPageIds },
  };
  const requestId = randomUUID();
  ok(
    await core.call(
      'config.apply',
      {
        requestId,
        key,
        targetGeneration: current.targetGeneration,
        expectedRevisionId: current.currentRevisionId,
        text: JSON.stringify(nextDocument),
        remove: false,
        reason: 'Configure review-required notebook pages',
      },
      team.administrator.session,
      requestId
    )
  );
}

const refusal = ({ status, body }: Reply) => ({ status, code: body?.error?.code ?? body?.code });

it('Proposal Review, Application, And Reversal: refuses each direct change of a protected page, and an accepted Proposal goes through', async () => {
  const { text } = notebook;
  const source = await notebook.source(await notebook.thread('workspace'));
  async function accept(id: string, content: string) {
    const { proposal } = ok(await notebook.propose(id, content, [source]));
    const read = ok(await notebook.call('knowledge.proposal.read', { proposalId: proposal.id }));
    return { read, review: ok(await notebook.accept(read)).review };
  }
  ok(await notebook.create('rules', text('rules', 'Knock twice.')));
  const first = await notebook.revision();
  const { read, review } = await accept('rules', text('rules', 'Knock once.'));
  await protect(team.workspaceId, 'rules', 'vows');

  const before = await notebook.revision();
  const page = (await notebook.list()).find(({ id }) => id === 'rules')!;
  const direct = {
    create: await notebook.create('vows', text('vows', 'Never shout.')),
    update: await notebook.update('rules', text('rules', 'Walk in.')),
    delete: await notebook.remove('rules', page.contentDigest),
    restore: await notebook.restore('rules', first),
    reverse: await notebook.call('knowledge.proposal.reverse', {
      proposalId: read.proposalId,
      reviewId: review.reviewId,
      baseRevision: before,
      knowledgePageId: 'rules',
      expectedContentDigest: page.contentDigest,
    }),
  };
  for (const [name, reply] of Object.entries(direct))
    expect(refusal(reply), `${name}: ${reply.raw}`).toEqual({
      status: 409,
      code: 'review_required',
    });
  expect(await notebook.revision()).toBe(before);

  ok(await notebook.create('hints', text('hints', 'Any page else is free.')));
  await accept('rules', text('rules', 'Ring the bell.'));
  expect((await notebook.list()).find(({ id }) => id === 'rules')!.content).toContain('Ring');
});

it('Proposal Review, Application, And Reversal: refuses a Knowledge package that brings a protected page', async () => {
  const from = ok(await core.call('workspace.create', { name: 'Old' }, team.owner.session)).id;
  const old = openNotebook(() => core, from, team.owner);
  ok(await old.create('rules', old.text('rules', 'Knock twice.')));
  const response = await core.send(
    `/api/app/operations/knowledge.package.export?workspaceId=${from}`,
    { method: 'POST' },
    team.owner.session
  );
  const body = await response.arrayBuffer();
  expect(response.status).toBe(200);

  const into = ok(await core.call('workspace.create', { name: 'New' }, team.owner.session)).id;
  const fresh = openNotebook(() => core, into, team.owner);
  const load = () =>
    core.request(
      `/api/app/operations/knowledge.package.import?workspaceId=${into}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-tar', 'x-openkit-request-id': randomUUID() },
        body,
      },
      team.owner.session
    );
  await protect(into, 'rules');
  const reply = await load();
  expect(refusal(reply), reply.raw).toEqual({ status: 409, code: 'review_required' });
  expect(await fresh.ids()).toEqual([]);
  await protect(into, 'vows');
  ok(await load());
  expect(await fresh.ids()).toEqual(['rules']);
});
