// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
beforeAll(async () => {
  team = await seedTeam();
}, 120_000);
afterAll(disposeCores);

const declaration = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  connectionFields: [],
  actions: [
    {
      id: 'lookup',
      effect: 'read',
      purpose: 'Find one order.',
      objectType: 'order',
      targets: ['orderId'],
      dataClass: 'workspace',
      openapi: {
        method: 'GET',
        path: '/orders/{orderId}',
        parameters: [
          {
            name: 'orderId',
            in: 'path',
            required: true,
            schema: { type: 'string', maxLength: 20 },
          },
          { name: 'X-Api-Version', in: 'header', required: true, schema: { const: '2026-01' } },
        ],
        response: {
          successStatus: [200],
          schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        },
      },
    },
  ],
};
const catalogScope = { kind: 'server' };
const entryId = 'orders';
const endpoint = 'https://orders.example.test';

it('A-MED-12, A-POL-124: the Server publishes only the exact checked proposal and reports actual progress after lost replies', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot, mode: 'server' });
  try {
    const admin = team.administrator.session;
    const workspaceId = ok(await core.call('workspace.create', { name: 'Orders' }, admin)).id;
    const connection = {
      kind: 'http-openapi',
      connectionId: 'orders-east',
      endpoint,
      accountId: 'east',
      connectionValues: {},
      workspaceIds: [workspaceId],
      audiences: { people: true, workers: false },
      grants: {},
    };
    const proposal = { entryId, endpoint, declaration };
    const check = async () =>
      ok(
        await core.call('action.connector-check', { ...proposal, workspaceId, connection }, admin)
      );
    const ordinary = async () =>
      ok(
        await core.call(
          'action.connector-check',
          { ...proposal, workspaceId: team.workspaceId },
          team.member.session
        )
      );
    const review = await check();
    expect(review).toMatchObject({
      catalogRevision: expect.any(Number),
      policyWrites: expect.any(Number),
      currentSelection: null,
    });
    const changedPolicy = (set: import('@openkit/app-api-schemas').ConfigReadSet) => ({
      ...set,
      dependencies: set.dependencies.map((dependency) =>
        dependency.kind === 'policy'
          ? { ...dependency, revisionId: 'sha256:' + 'a'.repeat(64) }
          : dependency
      ),
    });
    const stage = {
      expectedReadSet: review.readSet,
      catalogScope,
      entryId,
      declaration,
      expectedProposalDigest: review.proposalDigest,
      proposedEndpoint: endpoint,
      requestId: randomUUID(),
    };
    const stageWith = (changes: object) => {
      const requestId = randomUUID();
      return core.call(
        'administration.connector-stage',
        { ...stage, requestId, ...changes },
        admin,
        requestId
      );
    };
    for (const changes of [
      { proposedEndpoint: 'https://other.example.test' },
      { expectedProposalDigest: undefined },
      { expectedReadSet: changedPolicy(review.readSet) },
    ]) {
      expect((await stageWith(changes)).status).toBeGreaterThanOrEqual(400);
    }
    expect(
      (
        await core.call(
          'administration.connector-stage',
          stage,
          team.member.session,
          stage.requestId
        )
      ).status
    ).toBe(403);
    const stageOnce = () =>
      core.call('administration.connector-stage', stage, admin, stage.requestId);
    const staged = ok(await stageOnce());
    expect(ok(await stageOnce())).toEqual(staged);
    expect((await stageWith({})).status).toBe(409);
    expect(await check()).toMatchObject({
      catalogRevision: staged.revision,
      readSet: staged.readSet,
      currentSelection: null,
      activationSteps: expect.arrayContaining([{ step: 'stage', status: 'committed' }]),
    });
    const select = {
      expectedReadSet: staged.readSet,
      catalogScope,
      entryId,
      expectedProposalDigest: review.proposalDigest,
      confirmedVersionHeaders: [{ name: 'X-Api-Version', value: '2026-01' }],
      connection,
      versionDigest: staged.versionDigest,
      requestId: randomUUID(),
    };
    for (const changes of [
      { connection: { ...connection, endpoint: 'https://other.example.test' } },
      { confirmedVersionHeaders: [] },
      { confirmedVersionHeaders: undefined },
      { expectedReadSet: changedPolicy(staged.readSet) },
      { expectedProposalDigest: undefined },
    ]) {
      const requestId = randomUUID();
      const result = await core.call(
        'administration.connector-select',
        { ...select, requestId, ...changes },
        admin,
        requestId
      );
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(result.status).toBeLessThan(500);
    }
    expect((await check()).currentSelection).toBeNull();
    const selectOnce = () =>
      core.call('administration.connector-select', select, admin, select.requestId);
    const selected = ok(await selectOnce());
    expect(ok(await selectOnce())).toEqual(selected);
    expect(ok(await core.call('administration.connector-list', {}, admin))).toMatchObject({
      revision: selected.revision,
      entries: [{ id: entryId, currentDigest: staged.versionDigest }],
    });
    expect((await core.call('administration.connector-list', {}, team.member.session)).status).toBe(
      403
    );
    expect(await check()).toMatchObject({
      catalogRevision: selected.revision,
      currentSelection: {
        versionDigest: staged.versionDigest,
        endpoint,
        accountId: connection.accountId,
        bindingRevision: 1,
      },
      activationSteps: expect.arrayContaining([{ step: 'select', status: 'committed' }]),
    });
    expect(await ordinary()).toMatchObject({
      catalogRevision: null,
      readSet: null,
      policyWrites: null,
      currentSelection: null,
      usableGrants: [],
      affectedRestrictions: [],
    });
    const renamed = {
      ...declaration,
      actions: declaration.actions.map((action) => ({ ...action, id: 'replacement' })),
    };
    const renamedReview = async () =>
      ok(
        await core.call(
          'action.connector-check',
          { ...proposal, workspaceId, declaration: renamed, connection },
          admin
        )
      );
    const beforePolicy = await renamedReview();
    await core.stop();
    const anchor = {
      kind: 'workspace' as const,
      owner: { kind: 'workspace' as const, workspaceId },
      id: workspaceId,
    };
    const sibling = await copyRoot(dataRoot);
    await arrangePolicy(sibling, team.administrator.userId, []);
    core = await startCore({ dataRoot: sibling, mode: 'server' });
    const sameCount = await renamedReview();
    await core.stop();
    await arrangePolicy(dataRoot, team.administrator.userId, [
      {
        id: 'restricted-lookup',
        effect: 'prohibit',
        lifetime: { anchor },
        scope: {
          subjects: [{ kind: 'human', id: team.administrator.userId }],
          actions: ['action.read', 'action.execute'],
          resources: [
            {
              kind: 'action',
              workspaceId,
              sourceId: entryId,
              sourceKind: 'connector',
              sourceScope: 'server',
              memberName: 'lookup',
            },
          ],
        },
      },
    ]);
    core = await startCore({ dataRoot, mode: 'server' });
    const held = await renamedReview();
    expect(held.policyWrites).toBeGreaterThan(beforePolicy.policyWrites);
    expect(held.affectedRestrictions).toContainEqual(
      expect.objectContaining({ statementId: 'restricted-lookup', holdsSelection: true })
    );
    expect(sameCount.policyWrites).toBe(held.policyWrites);
    expect(sameCount.readSet.expectedRevision).toBe(held.readSet.expectedRevision);
    expect(sameCount.readSet.targetGeneration).toBe(held.readSet.targetGeneration);
    expect(sameCount.readSet.dependencies).not.toEqual(held.readSet.dependencies);
    const change = {
      declaration: renamed,
      expectedProposalDigest: held.proposalDigest,
    };
    expect((await stageWith({ ...change, expectedReadSet: beforePolicy.readSet })).status).toBe(
      409
    );
    const requestId = randomUUID();
    expect((await stageWith({ ...change, expectedReadSet: sameCount.readSet })).status).toBe(409);
    const candidate = ok(await stageWith({ ...change, expectedReadSet: held.readSet }));
    const denied = await core.call(
      'administration.connector-select',
      {
        ...select,
        requestId,
        expectedReadSet: candidate.readSet,
        versionDigest: candidate.versionDigest,
        expectedProposalDigest: held.proposalDigest,
      },
      admin,
      requestId
    );
    expect(denied.status).toBe(403);
    expect((await check()).currentSelection).toMatchObject({
      versionDigest: staged.versionDigest,
      bindingRevision: 1,
    });
  } finally {
    await core.stop();
  }
}, 90_000);
