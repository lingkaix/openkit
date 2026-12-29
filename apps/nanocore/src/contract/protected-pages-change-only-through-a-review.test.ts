// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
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

it('activates a newly created Workspace immediately across create and exact replay without restarting Core', async () => {
  const createRequestId = randomUUID();
  const created = ok(
    await core.call(
      'workspace.create',
      { requestId: createRequestId, name: 'Studio' },
      team.owner.session,
      createRequestId
    )
  );

  // Observe public settings-dependent activation immediately on the first eligible operation,
  // before any exact replay or config.apply (protect).
  const read = ok(
    await core.call('workspace.read', { workspaceId: created.id }, team.owner.session)
  );
  expect(read.id).toBe(created.id);
  const settings = ok(
    await core.call(
      'config.read',
      {
        key: {
          scopeKind: 'workspace',
          ownerId: created.id,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
      },
      team.administrator.session
    )
  );
  expect(settings.currentRevisionId).toBeTruthy();

  const studioNotebook = openNotebook(() => core, created.id, team.owner);
  ok(await studioNotebook.create('charter', studioNotebook.text('charter', 'Original charter.')));
  ok(await studioNotebook.update('charter', studioNotebook.text('charter', 'First edit live.')));
  expect((await studioNotebook.list()).find(({ id }) => id === 'charter')?.content).toContain(
    'First edit live.'
  );

  const replayed = ok(
    await core.call(
      'workspace.create',
      { requestId: createRequestId, name: 'Studio' },
      team.owner.session,
      createRequestId
    )
  );
  expect(replayed.id).toBe(created.id);

  await protect(created.id, 'charter');
  const before = await studioNotebook.revision();
  const direct = await studioNotebook.update(
    'charter',
    studioNotebook.text('charter', 'Bypass review.')
  );
  expect(refusal(direct), direct.raw).toEqual({ status: 409, code: 'review_required' });
  expect(await studioNotebook.revision()).toBe(before);
});

it('enforces protected-page review immediately after unarchive and exact unarchive replay following a restart while archived', async () => {
  const createRequestId = randomUUID();
  const created = ok(
    await core.call(
      'workspace.create',
      { requestId: createRequestId, name: 'Vaulted' },
      team.owner.session,
      createRequestId
    )
  );
  const vaultedNotebook = openNotebook(() => core, created.id, team.owner);
  ok(
    await vaultedNotebook.create(
      'protected-guide',
      vaultedNotebook.text('protected-guide', 'Keep reviewed.')
    )
  );
  await protect(created.id, 'protected-guide');

  const archiveRequestId = randomUUID();
  expect(
    ok(
      await core.call(
        'workspace.archive',
        { workspaceId: created.id },
        team.owner.session,
        archiveRequestId
      )
    ).state
  ).toBe('archived');
  await core.stop();
  core = await start();

  const unarchiveRequestId = randomUUID();
  const unarchived = ok(
    await core.call(
      'workspace.unarchive',
      { workspaceId: created.id },
      team.owner.session,
      unarchiveRequestId
    )
  );
  expect(unarchived).toMatchObject({ workspaceId: created.id, state: 'active' });

  // Observe protected-page review enforcement immediately after the first unarchive, before replay.
  const beforeFirst = await vaultedNotebook.revision();
  const directBeforeReplay = await vaultedNotebook.update(
    'protected-guide',
    vaultedNotebook.text('protected-guide', 'Bypass after first unarchive.')
  );
  expect(refusal(directBeforeReplay), directBeforeReplay.raw).toEqual({
    status: 409,
    code: 'review_required',
  });
  expect(await vaultedNotebook.revision()).toBe(beforeFirst);

  const replayed = ok(
    await core.call(
      'workspace.unarchive',
      { workspaceId: created.id },
      team.owner.session,
      unarchiveRequestId
    )
  );
  expect(replayed).toMatchObject({ workspaceId: created.id, state: 'active' });

  const beforeAfterReplay = await vaultedNotebook.revision();
  const directAfterReplay = await vaultedNotebook.update(
    'protected-guide',
    vaultedNotebook.text('protected-guide', 'Bypass after unarchive replay.')
  );
  expect(refusal(directAfterReplay), directAfterReplay.raw).toEqual({
    status: 409,
    code: 'review_required',
  });
  expect(await vaultedNotebook.revision()).toBe(beforeAfterReplay);
});

it('restores a same-name Workspace onto a fresh generation across restore and exact replay while keeping protected-page review isolated from a same-name sibling', async () => {
  const targetCreateReqId = randomUUID();
  const target = ok(
    await core.call(
      'workspace.create',
      { requestId: targetCreateReqId, name: 'Harbor' },
      team.owner.session,
      targetCreateReqId
    )
  );
  const targetNotebook = openNotebook(() => core, target.id, team.owner);
  ok(
    await targetNotebook.create(
      'protected-guide',
      targetNotebook.text('protected-guide', 'Protected in backup.')
    )
  );
  await protect(target.id, 'protected-guide');

  const backupId = allocateEntityId('wsbak');
  const captureReqId = randomUUID();
  expect(
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId: target.id, backupId, purpose: 'backup' },
        team.administrator.session,
        captureReqId
      )
    ).disposition
  ).toBe('sealed');

  const siblingCreateReqId = randomUUID();
  const sibling = ok(
    await core.call(
      'workspace.create',
      { requestId: siblingCreateReqId, name: 'Harbor' },
      team.owner.session,
      siblingCreateReqId
    )
  );
  expect(sibling.id).not.toBe(target.id);
  const siblingNotebook = openNotebook(() => core, sibling.id, team.owner);
  ok(
    await siblingNotebook.create(
      'protected-guide',
      siblingNotebook.text('protected-guide', 'Unprotected sibling copy.')
    )
  );

  // Remove protection on target before archiving so only the restored generation enforces review.
  await protect(target.id);
  const archiveReqId = randomUUID();
  expect(
    ok(
      await core.call(
        'workspace.archive',
        { workspaceId: target.id },
        team.owner.session,
        archiveReqId
      )
    ).state
  ).toBe('archived');
  await core.stop();
  core = await start();

  const choice = await reviewedRestore(core, target.id, backupId, team.administrator.session);
  const restoreReqId = randomUUID();
  const firstRestore = ok(
    await core.call(
      'workspace.backup-restore',
      { ...choice, requestId: restoreReqId },
      team.administrator.session,
      restoreReqId
    )
  );
  expect(firstRestore.disposition).toBe('restored');
  expect(firstRestore.state).toBe('completed');
  expect(firstRestore.outcome.kind).toBe('completed');
  expect(firstRestore.outcome.toGeneration).toBeGreaterThanOrEqual(2);

  // Observe protected-page review enforcement immediately after the first restore, before replay,
  // while the same-name active sibling remains isolated and directly writable.
  const targetBeforeFirst = await targetNotebook.revision();
  const targetDirectBeforeReplay = await targetNotebook.update(
    'protected-guide',
    targetNotebook.text('protected-guide', 'Bypass after first restore.')
  );
  expect(refusal(targetDirectBeforeReplay), targetDirectBeforeReplay.raw).toEqual({
    status: 409,
    code: 'review_required',
  });
  expect(await targetNotebook.revision()).toBe(targetBeforeFirst);
  ok(
    await siblingNotebook.update(
      'protected-guide',
      siblingNotebook.text('protected-guide', 'Updated sibling after first restore.')
    )
  );

  const replayedRestore = ok(
    await core.call(
      'workspace.backup-restore',
      { ...choice, requestId: restoreReqId },
      team.administrator.session,
      restoreReqId
    )
  );
  expect(replayedRestore.disposition).toBe('restored');
  expect(replayedRestore.state).toBe('completed');
  expect(replayedRestore.outcome.kind).toBe('completed');
  expect(replayedRestore.outcome.toGeneration).toBe(firstRestore.outcome.toGeneration);

  // Restored Workspace continues enforcing review after exact replay without restart or config write.
  const targetBeforeAfterReplay = await targetNotebook.revision();
  const targetDirectAfterReplay = await targetNotebook.update(
    'protected-guide',
    targetNotebook.text('protected-guide', 'Bypass after restore replay.')
  );
  expect(refusal(targetDirectAfterReplay), targetDirectAfterReplay.raw).toEqual({
    status: 409,
    code: 'review_required',
  });
  expect(await targetNotebook.revision()).toBe(targetBeforeAfterReplay);

  // Same-name active sibling stays isolated and allows direct update of its own unprotected page.
  ok(
    await siblingNotebook.update(
      'protected-guide',
      siblingNotebook.text('protected-guide', 'Updated sibling directly.')
    )
  );
  expect(
    (await siblingNotebook.list()).find(({ id }) => id === 'protected-guide')?.content
  ).toContain('Updated sibling directly.');
});
