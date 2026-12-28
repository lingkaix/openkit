// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  projectWholeDeploymentRestoreAuthority,
  readWorkspaceMembershipForRestoreInTx,
} from '../auth/membership-copy.js';
import { readServerCatalogOffMain } from '../catalog/supply-storage.js';
import {
  copyRoot,
  disposeCores,
  ok,
  openSession,
  PASSWORD,
  runRestoreCommand,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceDbPath } from './fs-layout.js';
import { createStagingReadTx } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let backupId: string;

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const requestId = randomUUID();
  ok(
    await core.call(
      'user.disable',
      { targetUserId: team.owner.userId, requestId },
      team.administrator.session,
      requestId
    )
  );
  backupId = ok(await core.call('backup.create', {}, team.administrator.session)).backupId;
  await core.stop();
});

afterAll(disposeCores);

it('keeps an unchanged connector declaration but requires a new human selection after deployment restore (A-FLT-71)', async () => {
  const { dataRoot, administrator } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const admin = administrator.session;
  const workspaceId = ok(await core.call('workspace.create', { name: 'Orders' }, admin)).id;
  const entryId = 'orders';
  const endpoint = 'https://orders.example.test';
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
          ],
          response: {
            successStatus: [200],
            schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          },
        },
      },
    ],
  };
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
  const review = ok(
    await core.call(
      'action.connector-check',
      { entryId, workspaceId, endpoint, declaration, connection },
      admin
    )
  );
  const checked = {
    catalogScope: { kind: 'server' },
    entryId,
    expectedPolicyWrites: review.policyWrites,
    expectedProposalDigest: review.proposalDigest,
  };
  const stageId = randomUUID();
  const selectId = randomUUID();
  const staged = ok(
    await core.call(
      'administration.connector-stage',
      {
        ...checked,
        requestId: stageId,
        declaration,
        proposedEndpoint: endpoint,
        expectedRevision: review.catalogRevision,
      },
      admin,
      stageId
    )
  );
  ok(
    await core.call(
      'administration.connector-select',
      {
        ...checked,
        connection,
        versionDigest: staged.versionDigest,
        expectedRevision: staged.revision,
        confirmedVersionHeaders: [],
        requestId: selectId,
      },
      admin,
      selectId
    )
  );
  const { backupId } = ok(await core.call('backup.create', {}, admin));
  await core.stop();
  const read = async () => {
    try {
      return (await readServerCatalogOffMain(dataRoot, CORE_CALLER)).connectors;
    } finally {
      await shutdownCoreStorageClient(dataRoot, { drain: true });
    }
  };
  const before = await read();
  expect(before?.entries.find(({ id }) => id === entryId)?.binding?.enabled).toBe(true);
  const run = await runRestoreCommand(
    '--backup-root',
    join(`${dataRoot}.backups`, backupId),
    '--data-root',
    dataRoot
  );
  expect(run.code, run.output).toBe(0);
  const restored = await read();
  expect(restored?.versions).toEqual(before?.versions);
  expect(restored?.entries.find(({ id }) => id === entryId)).toMatchObject({
    currentDigest: staged.versionDigest,
    binding: { enabled: false },
  });
});

it('keeps a disabled owner and active membership until an administrator explicitly recovers ownership (A-IDN-22, A-FLT-98)', async () => {
  const { dataRoot, workspaceId, owner, administrator } = team;
  const run = await runRestoreCommand(
    '--backup-root',
    join(`${dataRoot}.backups`, backupId),
    '--data-root',
    dataRoot
  );
  expect(run.code, run.output).toBe(0);
  const { notices } = JSON.parse(run.output) as { notices: string[] };
  expect(
    notices.some(
      (notice) => notice.includes(workspaceId) && notice.includes('workspace.access-recover')
    )
  ).toBe(true);

  const db = new Database(workspaceDbPath(dataRoot, workspaceId), { readonly: true });
  try {
    const captured = readWorkspaceMembershipForRestoreInTx(createStagingReadTx(db), workspaceId);
    const projection = projectWholeDeploymentRestoreAuthority({
      capturedUsers: new Map([
        [owner.userId, 'disabled'],
        [team.member.userId, 'active'],
      ]),
      capturedServerPolicy: { schemaVersion: 1, statements: [] },
      capturedWorkspaces: [
        {
          workspaceId,
          capturedOwnerUserId: owner.userId,
          captured,
          capturedWorkspacePolicy: { schemaVersion: 1, statements: [] },
        },
      ],
      outsideEvidence: {
        outsideComparisonReadable: false,
        matchedAccessTokenIds: [],
        unprovedAccessTokenIds: [],
      },
    });
    expect(projection.status).toBe('allowed');
    expect(projection.workspaces[0]?.resultingMembers).toContainEqual(
      expect.objectContaining({
        userId: owner.userId,
        capturedStatus: 'active',
        isRegistryOwner: true,
        effectiveAccess: false,
      })
    );
  } finally {
    db.close();
  }
  const core = await startCore({ dataRoot, mode: 'server' });
  const login = await core.send('/api/auth/sign-in/email', {
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify({ email: owner.email, password: PASSWORD }),
  });
  expect(login.ok).toBe(false);
  const member = await openSession(core, 'member');
  expect(ok(await core.call('workspace.read', { workspaceId }, member.session)).ownerUserId).toBe(
    owner.userId
  );
  const admin = await openSession(core, 'administrator');
  const { recovery } = ok(
    await core.call('workspace.access-recovery-read', { workspaceId }, admin.session)
  );
  expect(recovery.ownerUserId).toBe(owner.userId);
  const request = {
    workspaceId,
    action: 'transfer-ownership-to-self',
    expectedRegistryRevision: recovery.registryRevision,
    requestId: randomUUID(),
  };
  expect(
    (await core.call('workspace.access-recover', request, member.session, request.requestId)).status
  ).toBe(403);
  const requestId = randomUUID();
  const result = ok(
    await core.call('workspace.access-recover', { ...request, requestId }, admin.session, requestId)
  );
  expect(result.recovery.ownerUserId).toBe(administrator.userId);
  await core.stop();

  const restarted = await startCore({ dataRoot, mode: 'server' });
  expect(
    ok(await restarted.call('workspace.read', { workspaceId }, admin.session)).ownerUserId
  ).toBe(administrator.userId);
  await restarted.stop();
});

it.each([
  ['missing owner membership', 'owner_not_active_at_capture'],
  ['missing referenced User', 'captured_member_user_missing'],
] as const)('blocks a captured %s before publication (A-FLT-98)', async (_, code) => {
  const { workspaceId, owner, member } = team;
  const stagingRoot = await copyRoot(join(`${team.dataRoot}.backups`, backupId));
  const database = new Database(workspaceDbPath(stagingRoot, workspaceId), { fileMustExist: true });
  try {
    const move = database.prepare('UPDATE workspace_members SET user_id = ? WHERE user_id = ?');
    const result =
      code === 'owner_not_active_at_capture'
        ? move.run(team.outsider.userId, owner.userId)
        : move.run('missing', member.userId);
    expect(result.changes).toBe(1);
  } finally {
    database.close();
  }
  await expect(
    reconcileStagedRestoreEndings({
      stagingRoot,
      replacesSource: { mode: 'none', replacedPath: null, lockDistinctPath: null, notices: [] },
      backupId,
      backupCreatedAt: '2026-12-27T00:00:00.000Z',
    })
  ).rejects.toMatchObject({
    issues: expect.arrayContaining([expect.objectContaining({ code, workspaceId })]),
  });
});
