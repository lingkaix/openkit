// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { recordWorkspaceEvidenceBundle } from '../files/evidence-bundle-records.js';
import { disposeCores, joinWorkspace, ok, startCore } from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { workspaceGenerationPath } from './fs-layout.js';

afterAll(disposeCores);

it('W4/W5 and W6 require public request identity and replay only for the current authority', async () => {
  const { dataRoot, workspaceId, owner, member } = await copyTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  for (const operation of ['workspace.archive', 'workspace.unarchive']) {
    const reply = await core.request(
      `/api/app/operations/${operation}`,
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId }) },
      owner.session
    );
    expect(reply.status).toBe(400);
    expect(reply.body.code).toBe('invalid_request');
  }
  const archive = randomUUID();
  const unarchive = randomUUID();
  expect(
    ok(await core.call('workspace.archive', { workspaceId }, owner.session, archive))
  ).toMatchObject({ workspaceId, state: 'archived' });
  expect(
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session, unarchive))
  ).toMatchObject({ workspaceId, state: 'active' });
  await core.kill();
  const next = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(
    (await next.call('workspace.archive', { workspaceId }, member.session, archive)).status
  ).toBe(403);
  expect(
    ok(await next.call('workspace.archive', { workspaceId }, owner.session, archive))
  ).toMatchObject({ workspaceId, state: 'active' });
  expect(
    (
      await next.call(
        'workspace.archive',
        { workspaceId, deleteAfter: true },
        owner.session,
        archive
      )
    ).status
  ).toBe(409);
  expect(ok(await next.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  expect(
    ok(await next.call('workspace.unarchive', { workspaceId }, owner.session, unarchive))
  ).toMatchObject({ workspaceId, state: 'archived' });
}, 60000);

it('Deleted discloses only the initiating person’s archive outcome', async () => {
  const { owner, administrator, workspaceId, dataRoot, member } = await copyTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const requestId = randomUUID();
  const input = { workspaceId, deleteAfter: true };
  const result = ok(await core.call('workspace.archive', input, owner.session, requestId));
  // The person also learns which backups are left. Core can have made one of its own meanwhile.
  const backups = await readdir(join(dataRoot, 'server', 'backups', 'workspaces', workspaceId));
  expect(backups).not.toEqual([]);
  const emptyAffected = {
    goals: [],
    cards: [],
    tasks: [],
    threads: [],
    turns: [],
    workers: [],
    pendingRequests: [],
    totalAffectedCount: 0,
    runningCount: 0,
    connectedChannelCount: 0,
    enabledAutomationCount: 0,
    hasRunningDescendants: false,
  };
  expect({ ...result, remainingBackupIds: result.remainingBackupIds.toSorted() }).toEqual({
    workspaceId,
    state: 'deleted',
    remainingBackupIds: backups.toSorted(),
    affected: emptyAffected,
  });
  const { affected: _firstAffected, ...replayedResult } = result;
  expect(ok(await core.call('workspace.archive', input, owner.session, requestId))).toEqual(
    replayedResult
  );
  for (const actor of [administrator, member]) {
    const denied = await core.call('workspace.archive', input, actor.session, requestId);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('workspace_access_denied');
  }
  expect((await core.call('workspace.archive', input, owner.session)).status).toBe(403);
  expect((await core.call('workspace.read', { workspaceId }, owner.session)).status).toBe(403);
}, 60000);

it('pending deletion is visible to the current owner and administrator, never to a former owner or another member', async () => {
  const { dataRoot, workspaceId, owner, member, administrator, outsider } = await copyTeam();
  const file = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  const hold = openWorkspaceDb(dataRoot, workspaceId);
  const id = `evb_${randomUUID()}`;
  try {
    recordWorkspaceEvidenceBundle(hold, {
      id,
      workspaceId,
      threadId: null,
      goalId: null,
      turnId: null,
      launchId: null,
      backendType: null,
      sourceKind: 'operator',
      summary: 'Active hold',
      rawEvidenceRefs: [],
      redactedEvidenceRefs: [],
      contentDigests: [],
      retentionClass: 'legal-hold',
      sensitivityClass: 'restricted',
      importStatus: 'promoted',
      requiredFeatures: [],
      createdAt: new Date().toISOString(),
    });
  } finally {
    hold.sqlite.close();
  }
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await joinWorkspace(core, workspaceId, owner, outsider);
  const { items } = ok(await core.call('workspace.list', {}, administrator.session));
  const revision = items.find(
    (row: { workspace: { id: string } }) => row.workspace.id === workspaceId
  ).registryRevision;
  ok(
    await core.call(
      'workspace.ownership-transfer',
      { workspaceId, targetUserId: member.userId, expectedRegistryRevision: revision },
      owner.session
    )
  );
  const requestId = randomUUID();
  const input = { workspaceId, deleteAfter: true };
  const pending = { workspaceId, state: 'archived', deletionPending: true };
  const emptyAffected = {
    goals: [],
    cards: [],
    tasks: [],
    threads: [],
    turns: [],
    workers: [],
    pendingRequests: [],
    totalAffectedCount: 0,
    runningCount: 0,
    connectedChannelCount: 0,
    enabledAutomationCount: 0,
    hasRunningDescendants: false,
  };
  expect(ok(await core.call('workspace.archive', input, administrator.session, requestId))).toEqual(
    { ...pending, affected: emptyAffected }
  );
  expect(ok(await core.call('workspace.archive', input, administrator.session, requestId))).toEqual(
    pending
  );
  for (const user of [member, administrator]) {
    expect(ok(await core.call('workspace.read', { workspaceId }, user.session))).toMatchObject({
      status: 'archived',
      deletionPending: true,
    });
    expect((await core.call('workspace.dashboard', { workspaceId }, user.session)).status).toBe(
      403
    );
    expect((await core.call('workspace.unarchive', { workspaceId }, user.session)).status).toBe(
      403
    );
  }
  const expectedRegistryRevision = revision + 3;
  const deletion = {
    workspaceId,
    expectedRegistryRevision,
    confirmation: `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`,
  };
  for (const user of [owner, outsider]) {
    expect((await core.call('workspace.read', { workspaceId }, user.session)).status).toBe(403);
    expect((await core.call('workspace.delete', deletion, user.session)).status).toBe(403);
    expect((await core.call('workspace.archive', input, user.session, requestId)).status).toBe(403);
  }
  expect((await core.call('workspace.delete', deletion, member.session)).body.code).toBe(
    'workspace_deletion_blocked'
  );
  await core.stop();
  const db = openCoreDb(dataRoot);
  try {
    expect(
      db.sqlite
        .prepare("UPDATE users SET status='disabled',disabled_at=? WHERE id=?")
        .run(Date.now(), administrator.userId).changes
    ).toBe(1);
  } finally {
    db.sqlite.close();
  }
  const release = new Database(file);
  try {
    expect(
      release.prepare('DELETE FROM evidence_bundles WHERE evidence_bundle_id=?').run(id).changes
    ).toBe(1);
  } finally {
    release.close();
  }
  const next = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(ok(await next.call('workspace.read', { workspaceId }, member.session))).toMatchObject({
    deletionPending: true,
  });
  expect(ok(await next.call('workspace.delete', deletion, member.session)).deletion).toMatchObject({
    workspaceId,
    status: 'deleted',
  });
}, 60000);
