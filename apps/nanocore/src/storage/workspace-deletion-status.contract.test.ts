// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { recordWorkspaceEvidenceBundle } from '../files/evidence-bundle-records.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { openWorkspaceDb } from './db.js';

afterAll(disposeCores);

it('A-IDN-22, A-POL-74/75: a pending Workspace shows its status, not content, and checks current administrator authority after restart', async () => {
  const { dataRoot, workspaceId, administrator, owner, member, setup } = await copyTeam();
  const db = openWorkspaceDb(dataRoot, workspaceId);
  try {
    recordWorkspaceEvidenceBundle(db, {
      id: `evb_${randomUUID()}`,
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
    db.sqlite.close();
  }
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const core = await start();
  const thread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Not deletion metadata', visibility: 'private' },
      owner.session
    )
  );
  const before = ok(await core.call('workspace.read', { workspaceId }, owner.session));
  expect(before.counts.threadCount).toBeGreaterThan(0);
  expect(
    ok(
      await core.call(
        'workspace.archive',
        { workspaceId, deleteAfter: true },
        owner.session,
        randomUUID()
      )
    )
  ).toMatchObject({ state: 'archived', deletionPending: true });
  for (const [user, accessCause] of [
    [owner, 'membership'],
    [administrator, 'administrator'],
  ] as const) {
    const pending = ok(await core.call('workspace.read', { workspaceId }, user.session));
    expect(pending).toMatchObject({
      id: workspaceId,
      name: before.name,
      status: 'archived',
      deletionPending: true,
      accessCause,
      ownerUserId: owner.userId,
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: null },
    });
    expect(pending).not.toHaveProperty('repositorySupply');
    expect(
      (await core.call('thread.read', { workspaceId, threadId: thread.id }, user.session)).status
    ).toBe(403);
  }
  expect((await core.call('workspace.read', { workspaceId }, member.session)).status).toBe(403);
  ok(
    await core.call(
      'credential.revoke',
      { kind: 'access-token', id: setup.record.tokenId },
      administrator.session
    )
  );
  expect((await core.call('workspace.read', { workspaceId }, administrator.session)).status).toBe(
    403
  );
  await core.stop();
  const next = await start();
  expect((await next.call('workspace.read', { workspaceId }, administrator.session)).status).toBe(
    403
  );
  expect(ok(await next.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
    deletionPending: true,
    membershipStatus: 'active',
    accessCause: 'membership',
  });
});
