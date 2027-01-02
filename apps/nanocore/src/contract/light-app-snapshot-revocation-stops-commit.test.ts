// openkit-test-platform: posix
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { waitForSnapshotStage } from '../test-support/light-app-snapshot-stage.js';
import { issueToken } from '../test-support/outside-agent.js';

const DEFINITION = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Notes',
  purpose: 'Store notes.',
  collections: [
    {
      name: 'notes',
      type: 'base',
      description: 'Notes.',
      fields: [{ name: 'body', type: 'text', required: true, description: 'Body.' }],
      indexes: [],
    },
  ],
};

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
});

afterAll(disposeCores);

const MAX_RACE_ATTEMPTS = 5;

/** Creates a populated Light App with one existing snapshot so updates and rollbacks run `withSnapshot`. */
async function seedPopulatedApp(core: Core) {
  const { workspaceId, owner } = team;
  const created = ok(
    await core.call('kernel.apps.create', { workspaceId, ...DEFINITION }, owner.session)
  );
  const appId = created.appId as string;
  const chunk = 'x'.repeat(2048);
  for (let i = 0; i < 6; i++) {
    ok(
      await core.call(
        'kernel.records.batch',
        {
          workspaceId,
          appId,
          schemaRevision: 1,
          requests: Array.from({ length: 20 }, (_, j) => ({
            method: 'POST',
            url: '/api/collections/notes/records',
            body: { data: { body: `${i}-${j}-${chunk}` } },
          })),
        },
        owner.session
      )
    );
  }
  const initial = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
  ok(
    await core.call(
      'kernel.schema.update',
      {
        workspaceId,
        appId,
        expectedAppRevision: initial.appRevision,
        expectedSchemaRevision: initial.schemaRevision,
        schema: {
          ...DEFINITION,
          collections: initial.schema.collections,
          purpose: 'Snapshot seed revision.',
        },
      },
      owner.session
    )
  );
  const { snapshots } = ok(
    await core.call('kernel.snapshots.list', { workspaceId, appId }, owner.session)
  );
  expect(snapshots).toHaveLength(1);
  return { appId, snapshotId: snapshots[0].snapshotId as string };
}

describe('revocation while a Light App snapshot is being made stops commit', () => {
  it('stops kernel.schema.update when membership is removed while the snapshot is in flight', async () => {
    // A-POL-23, A-POL-26
    const { workspaceId, owner, member } = team;
    let hitWindow = false;
    for (let attempt = 0; attempt < MAX_RACE_ATTEMPTS && !hitWindow; attempt += 1) {
      const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
      try {
        const { appId } = await seedPopulatedApp(core);
        const before = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );

        const stage = waitForSnapshotStage(core.dataRoot, workspaceId);
        const startedAt = performance.now();
        const updatePromise = core
          .call(
            'kernel.schema.update',
            {
              workspaceId,
              appId,
              expectedAppRevision: before.appRevision,
              expectedSchemaRevision: before.schemaRevision,
              schema: {
                ...DEFINITION,
                collections: before.schema.collections,
                purpose: 'Should not commit after member-remove.',
              },
            },
            member.session
          )
          .then((reply) => ({ reply, finishedAt: performance.now() }));

        try {
          await stage.entered;
        } finally {
          stage.close();
        }
        const revokeStartedAt = performance.now();
        await removeMember(core, workspaceId, owner, member);
        const atRevoke = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );
        const { reply, finishedAt } = await updatePromise;
        const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

        expect(revokeStartedAt).toBeGreaterThan(startedAt);
        if (atRevoke.appRevision !== before.appRevision) {
          // The snapshot update committed before revocation finished; verify consistency and retry on a fresh Core.
          expect(reply.status, reply.raw).toBe(200);
          expect(after.appRevision).toBe(before.appRevision + 1);
          continue;
        }
        expect(
          finishedAt,
          'snapshot update must still be in flight when membership removal starts'
        ).toBeGreaterThan(revokeStartedAt);
        expect([401, 403], reply.raw).toContain(reply.status);
        expect(after.appRevision).toBe(before.appRevision);
        expect(after.schemaRevision).toBe(before.schemaRevision);
        hitWindow = true;
      } finally {
        await core.stop();
      }
    }
    expect(hitWindow, 'member removal never landed before snapshot commit').toBe(true);
  });

  it('stops kernel.snapshots.rollback when the user is disabled while the snapshot is in flight', async () => {
    // A-POL-23, A-POL-26, A-IDN-6
    const { workspaceId, administrator, owner, member } = team;
    let hitWindow = false;
    for (let attempt = 0; attempt < MAX_RACE_ATTEMPTS && !hitWindow; attempt += 1) {
      const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
      try {
        const { appId, snapshotId } = await seedPopulatedApp(core);
        const before = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );

        const stage = waitForSnapshotStage(core.dataRoot, workspaceId);
        const startedAt = performance.now();
        const rollbackPromise = core
          .call(
            'kernel.snapshots.rollback',
            {
              workspaceId,
              appId,
              expectedAppRevision: before.appRevision,
              snapshotId,
            },
            member.session
          )
          .then((reply) => ({ reply, finishedAt: performance.now() }));

        try {
          await stage.entered;
        } finally {
          stage.close();
        }
        const revokeStartedAt = performance.now();
        ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
        const atRevoke = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );
        const { reply, finishedAt } = await rollbackPromise;
        const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

        expect(revokeStartedAt).toBeGreaterThan(startedAt);
        if (atRevoke.appRevision !== before.appRevision) {
          // The rollback committed before user disable finished; verify consistency and retry on a fresh Core.
          expect(reply.status, reply.raw).toBe(200);
          expect(after.appRevision).toBe(before.appRevision + 1);
          continue;
        }
        expect(
          finishedAt,
          'snapshot rollback must still be in flight when user disable starts'
        ).toBeGreaterThan(revokeStartedAt);
        expect([401, 403], reply.raw).toContain(reply.status);
        expect(after.appRevision).toBe(before.appRevision);
        hitWindow = true;
      } finally {
        await core.stop();
      }
    }
    expect(hitWindow, 'user disable never landed before snapshot rollback commit').toBe(true);
  });

  it('stops kernel.schema.update and kernel.snapshots.rollback when a token is revoked during snapshot creation', async () => {
    // A-POL-23, A-POL-26, A-IDN-6
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, administrator, owner, member } = team;
    const { appId, snapshotId } = await seedPopulatedApp(core);

    for (const doRollback of [false, true]) {
      let hitWindow = false;
      for (let attempt = 0; attempt < MAX_RACE_ATTEMPTS && !hitWindow; attempt += 1) {
        const issued = await issueToken(core, administrator, member, {
          scope: 'workspace',
          workspaceIds: [workspaceId],
        });
        const bearer = { authorization: `Bearer ${issued.token}` };
        const before = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );
        const stage = waitForSnapshotStage(core.dataRoot, workspaceId);

        const startedAt = performance.now();
        const mutationPromise = (
          doRollback
            ? core.call(
                'kernel.snapshots.rollback',
                {
                  workspaceId,
                  appId,
                  expectedAppRevision: before.appRevision,
                  snapshotId,
                },
                bearer
              )
            : core.call(
                'kernel.schema.update',
                {
                  workspaceId,
                  appId,
                  expectedAppRevision: before.appRevision,
                  expectedSchemaRevision: before.schemaRevision,
                  schema: {
                    ...DEFINITION,
                    collections: before.schema.collections,
                    purpose: `Token revoked during snapshot creation (${attempt})`,
                  },
                },
                bearer
              )
        ).then((reply) => ({ reply, finishedAt: performance.now() }));

        try {
          await stage.entered;
        } finally {
          stage.close();
        }
        const revokeStartedAt = performance.now();
        ok(
          await core.call(
            'credential.revoke',
            { kind: 'access-token', id: issued.tokenId },
            administrator.session
          )
        );
        const atRevoke = ok(
          await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
        );
        const { reply, finishedAt } = await mutationPromise;
        const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

        expect(revokeStartedAt).toBeGreaterThan(startedAt);
        if (atRevoke.appRevision !== before.appRevision) {
          // The mutation committed before revocation completed; verify consistency and retry on the next revision.
          expect(reply.status, reply.raw).toBe(200);
          expect(after.appRevision).toBe(before.appRevision + 1);
          continue;
        }
        expect(
          finishedAt,
          `${doRollback ? 'rollback' : 'schema.update'} snapshot must still be in flight when token revocation starts`
        ).toBeGreaterThan(revokeStartedAt);
        expect([401, 403], reply.raw).toContain(reply.status);
        expect(after.appRevision).toBe(before.appRevision);
        hitWindow = true;
      }
      expect(
        hitWindow,
        `token revocation never landed before ${doRollback ? 'rollback' : 'schema.update'} commit`
      ).toBe(true);
    }
  });
});
