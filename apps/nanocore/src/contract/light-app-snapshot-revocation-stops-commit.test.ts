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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, owner, member } = team;
    const { appId } = await seedPopulatedApp(core);
    const before = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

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

    await sleep(15);
    await removeMember(core, workspaceId, owner, member);
    const revokedAt = performance.now();
    const atRevoke = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
    const { reply, finishedAt } = await updatePromise;

    expect(revokedAt).toBeGreaterThan(startedAt);
    expect(
      atRevoke.appRevision,
      'revocation must complete before the snapshot update commits'
    ).toBe(before.appRevision);
    expect(finishedAt, 'revocation must finish while snapshot update is in flight').toBeGreaterThan(
      revokedAt
    );
    expect([401, 403], reply.raw).toContain(reply.status);
    const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
    expect(after.appRevision).toBe(before.appRevision);
    expect(after.schemaRevision).toBe(before.schemaRevision);
  });

  it('stops kernel.snapshots.rollback when the user is disabled while the snapshot is in flight', async () => {
    // A-POL-23, A-POL-26, A-IDN-6
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, administrator, owner, member } = team;
    const { appId, snapshotId } = await seedPopulatedApp(core);
    const before = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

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

    await sleep(15);
    ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
    const revokedAt = performance.now();
    const atRevoke = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
    const { reply, finishedAt } = await rollbackPromise;

    expect(revokedAt).toBeGreaterThan(startedAt);
    expect(atRevoke.appRevision, 'disable must complete before the snapshot rollback commits').toBe(
      before.appRevision
    );
    expect(finishedAt, 'disable must finish while snapshot rollback is in flight').toBeGreaterThan(
      revokedAt
    );
    expect([401, 403], reply.raw).toContain(reply.status);
    const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
    expect(after.appRevision).toBe(before.appRevision);
  });

  it('stops kernel.schema.update and kernel.snapshots.rollback when a token is revoked during snapshot creation', async () => {
    // A-POL-23, A-POL-26, A-IDN-6
    const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { workspaceId, administrator, owner, member } = team;
    const { appId, snapshotId } = await seedPopulatedApp(core);

    // Measure one unrevoked snapshot update so delays stay inside the snapshot copy phase.
    const measureBefore = ok(
      await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
    );
    const measureStart = performance.now();
    ok(
      await core.call(
        'kernel.schema.update',
        {
          workspaceId,
          appId,
          expectedAppRevision: measureBefore.appRevision,
          expectedSchemaRevision: measureBefore.schemaRevision,
          schema: {
            ...DEFINITION,
            collections: measureBefore.schema.collections,
            purpose: 'Baseline timing measurement',
          },
        },
        owner.session
      )
    );
    const baselineMs = Math.max(40, Math.round(performance.now() - measureStart));

    let inFlightSchemaUpdates = 0;
    let inFlightRollbacks = 0;
    const offsets = [
      0,
      Math.round(baselineMs * 0.2),
      Math.round(baselineMs * 0.4),
      Math.round(baselineMs * 0.6),
    ];
    for (const [index, delayMs] of offsets.entries()) {
      const issued = await issueToken(core, administrator, member, {
        scope: 'workspace',
        workspaceIds: [workspaceId],
      });
      const bearer = { authorization: `Bearer ${issued.token}` };
      const before = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));
      const doRollback = index % 2 === 1;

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
                  purpose: `Token race offset ${index} (${delayMs}ms)`,
                },
              },
              bearer
            )
      ).then((reply) => ({ reply, finishedAt: performance.now() }));

      if (delayMs > 0) await sleep(delayMs);
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: issued.tokenId },
          administrator.session
        )
      );
      const revokedAt = performance.now();
      const atRevoke = ok(
        await core.call('kernel.apps.get', { workspaceId, appId }, owner.session)
      );
      const { reply, finishedAt } = await mutationPromise;
      const after = ok(await core.call('kernel.apps.get', { workspaceId, appId }, owner.session));

      if (atRevoke.appRevision === before.appRevision) {
        // The mutation had definitively not committed when revocation completed; any later commit is a defect.
        if (revokedAt > startedAt && revokedAt < finishedAt) {
          if (doRollback) inFlightRollbacks += 1;
          else inFlightSchemaUpdates += 1;
        }
        expect(
          [401, 403],
          `offset=${delayMs}ms (baseline=${baselineMs}ms, ${doRollback ? 'rollback' : 'schema.update'}) was uncommitted at revoke and finished ${(finishedAt - revokedAt).toFixed(1)}ms later with ${reply.status}: ${reply.raw}`
        ).toContain(reply.status);
        expect(after.appRevision).toBe(before.appRevision);
      } else {
        // The mutation had already committed before revocation completed; 200 is the only consistent answer.
        expect(reply.status, reply.raw).toBe(200);
        expect(after.appRevision).toBe(before.appRevision + 1);
      }
    }

    expect(inFlightSchemaUpdates).toBeGreaterThan(0);
    expect(inFlightRollbacks).toBeGreaterThan(0);
  });
});
