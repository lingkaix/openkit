import { randomUUID } from 'node:crypto';
import type { OperationInput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accessTokenActor, auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  getOpenKitAccessTokenRecordInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
  revokeOpenKitAccessTokenRecordInTx,
  setOperationsDelegationInTx,
} from '../auth/identity-tx.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createDefinitionOperations } from '../generative-kernel/light-app-commands.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { removeWorkspaceMemberOffMain } from '../workspace/workspace-provisioning.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  readFixtureSupplySet,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

const userId = allocateEntityId('usr');
const memberId = allocateEntityId('usr');
let fixture: StorageFixture;
let caller: ReturnType<typeof signedIn>;
let ops: ReturnType<typeof createDefinitionOperations> & ReturnType<typeof createKernelOperations>;
let proposal: OperationInput<'catalog.light-app-import'>;

function signedIn(id: string, role: 'administrator' | 'member') {
  return {
    ...seedFixtureSession(fixture.dataRoot, id, role),
    scope: { kind: 'workspace', workspaceId: fixture.workspaceId },
  } as const;
}

function operatorWithDelegation(session: ReturnType<typeof signedIn>, delegated: boolean) {
  const tokenId = session.actor.adminTokenId;
  if (!tokenId) throw new Error('Expected an administrator grant.');
  const token = controlStoreFor(fixture.core).write((tx) => {
    if (!setOperationsDelegationInTx(tx, session.actor, tokenId, delegated))
      throw new Error('Operations delegation refused.');
    return getOpenKitAccessTokenRecordInTx(tx, tokenId);
  });
  if (!token) throw new Error('Missing administrator token.');
  const actor = {
    kind: 'token' as const,
    userId: token.ownerUserId,
    tokenId: token.tokenId,
    tokenScope: token.scope,
    tokenWorkspaceIds: token.workspaceIds,
  };
  return {
    ...session,
    actor,
    actorRef: accessTokenActor(token),
    authentication: auditAuthenticationFromActor(actor),
  };
}

function endAdminGrant(session: ReturnType<typeof signedIn>) {
  const { adminTokenId, ...actor } = session.actor;
  if (!adminTokenId) throw new Error('Expected an administrator grant.');
  const current = controlStoreFor(fixture.core).write((tx) => {
    revokeOpenKitAccessTokenRecordInTx(tx, adminTokenId);
    return resolveSessionDeploymentAdminTokenIdInTx(tx, actor.userId);
  });
  return {
    ...session,
    actor: current ? { ...actor, adminTokenId: current } : actor,
    caller: { ...session.caller, isDeploymentAdministrator: current !== null },
  };
}

beforeEach(async () => {
  fixture = createStorageFixture([userId, memberId]);
  seedFixtureUsers(fixture);
  initializeFixturePolicy(fixture);
  const { workspaceId, dataRoot } = fixture;
  caller = signedIn(userId, 'administrator');
  ops = {
    ...createDefinitionOperations(dataRoot),
    ...createKernelOperations(dataRoot, () => false),
  };
  proposal = {
    workspaceId,
    requestId: randomUUID(),
    entryId: 'notes',
    expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
    selectDefault: true,
    displayName: 'Notes',
    definition: {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Notes',
      purpose: 'Track notes.',
      references: [],
      collections: [
        {
          name: 'entries',
          type: 'base',
          description: 'Entries.',
          fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
          indexes: [],
        },
      ],
    },
  };
});
afterEach(() => fixture.close());

it('A-PRT-102: create and instantiate use distinct app identities for one request ID', async () => {
  const { workspaceId, entryId, definition } = proposal;
  await ops['catalog.light-app-import'](proposal, caller);
  const requestId = randomUUID();
  const instance = await ops['kernel.apps.instantiate'](
    { workspaceId, entryId, requestId },
    caller
  );
  const authored = await ops['kernel.apps.create'](
    { ...definition, workspaceId, requestId },
    caller
  );
  expect(instance.appId).not.toBe(authored.appId);
  expect((await ops['kernel.apps.list']({ workspaceId }, caller)).totalItems).toBe(2);
});

it('a member without delegated Supply authority cannot publish or replay a template', async () => {
  const member = signedIn(memberId, 'member');
  const publish = () => ops['catalog.light-app-import'](proposal, member);
  await expect(publish()).rejects.toMatchObject({ code: 'forbidden' });
  expect(
    (await ops['catalog.light-app-list']({ workspaceId: fixture.workspaceId }, member)).revision
  ).toBe(0);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM audit_events WHERE request_id=?')
      .pluck()
      .get(proposal.requestId)
  ).toBe(0);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
      .pluck()
      .get(proposal.requestId)
  ).toBe(0);
  const administrator = signedIn(memberId, 'administrator');
  const submit = (delegated: boolean) =>
    ops['catalog.light-app-import'](proposal, operatorWithDelegation(administrator, delegated));
  await expect(submit(false)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(submit(true)).resolves.toMatchObject({ revision: 1 });
  endAdminGrant(administrator);
  await expect(publish()).rejects.toMatchObject({ code: 'forbidden' });
  expect(
    (await ops['catalog.light-app-list']({ workspaceId: fixture.workspaceId }, member)).revision
  ).toBe(1);
});

it('A-GEN-20/22: a template changes only future instances until an explicit, recoverable activation', async () => {
  const { workspaceId, entryId } = proposal;
  const key = { workspaceId, entryId };
  const initial = await ops['catalog.light-app-import'](proposal, caller);
  expect(initial).toMatchObject({
    revision: 1,
    version: { producer: { kind: 'user', id: userId }, parentDigest: null },
  });
  const instantiate = { ...key, requestId: randomUUID() };
  const app = await ops['kernel.apps.instantiate'](instantiate, caller);
  expect(app.definitionSource).toEqual({ entryId, digest: initial.version.digest });
  const target = { workspaceId, appId: app.appId };
  const record = await ops['kernel.records.create'](
    {
      ...target,
      collection: 'entries',
      schemaRevision: 1,
      requestId: randomUUID(),
      data: { note: 'business data' },
    },
    caller
  );
  const next = await ops['catalog.light-app-import'](
    {
      ...proposal,
      expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
      requestId: randomUUID(),
      definition: { ...proposal.definition, title: 'Notebook' },
    },
    caller
  );
  expect(next.version.parentDigest).toBe(initial.version.digest);
  expect((await ops['catalog.light-app-import'](proposal, caller)).version).toEqual(
    initial.version
  );
  expect(await ops['kernel.apps.instantiate'](instantiate, caller)).toEqual(app);
  expect((await ops['kernel.apps.get'](target, caller)).title).toBe('Notes');
  const nextInstance = await ops['kernel.apps.instantiate'](
    { ...key, requestId: randomUUID() },
    caller
  );
  expect(nextInstance.appId).not.toBe(app.appId);
  expect(nextInstance.title).toBe('Notebook');
  expect(nextInstance.definitionSource).toEqual({ entryId, digest: next.version.digest });
  const pin = {
    ...key,
    digest: initial.version.digest,
    expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
    expectedPinDigest: null,
    requestId: randomUUID(),
  };
  expect(await ops['catalog.light-app-pin'](pin, caller)).toEqual({ revision: 3 });
  expect(await ops['catalog.light-app-pin'](pin, caller)).toEqual({ revision: 3 });
  const pinned = await ops['kernel.apps.instantiate']({ ...key, requestId: randomUUID() }, caller);
  expect(pinned.definitionSource).toEqual(app.definitionSource);
  const activate = {
    ...key,
    appId: app.appId,
    requestId: randomUUID(),
    expectedAppRevision: 1,
    expectedSchemaRevision: 1,
    digest: next.version.digest,
  };
  const edited = await ops['kernel.schema.activate'](activate, caller);
  expect(edited).toMatchObject({
    schemaRevision: 2,
    appRevision: 2,
    title: 'Notebook',
    definitionSource: { entryId, digest: next.version.digest },
  });
  expect(await ops['kernel.schema.activate'](activate, caller)).toEqual(edited);
  expect(
    await ops['kernel.records.get'](
      { ...target, collection: 'entries', recordId: record.id, schemaRevision: 2 },
      caller
    )
  ).toMatchObject({ data: { note: 'business data' } });
  const { snapshots } = await ops['kernel.snapshots.list'](target, caller);
  expect(snapshots).toHaveLength(1);
  const restored = await ops['kernel.snapshots.rollback'](
    {
      ...target,
      requestId: randomUUID(),
      expectedAppRevision: 2,
      snapshotId: snapshots[0]!.snapshotId,
    },
    caller
  );
  expect(restored.definitionSource).toEqual(app.definitionSource);
  const history = await ops['catalog.light-app-export'](key, caller);
  expect(JSON.stringify(history)).not.toContain('business data');
  const copied = await ops['catalog.light-app-history-import'](
    {
      workspaceId,
      entryId: 'copy',
      expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
      requestId: randomUUID(),
      export: history,
    },
    caller
  );
  expect(copied).toMatchObject({ revision: 4, entry: { id: 'copy', currentDigest: null } });
  const copy = { workspaceId, entryId: 'copy' };
  expect(await ops['catalog.light-app-read'](copy, caller)).toMatchObject({
    pin: null,
    versions: [{ digest: initial.version.digest }, { digest: next.version.digest }],
  });
  await expect(
    ops['kernel.apps.instantiate']({ ...copy, requestId: randomUUID() }, caller)
  ).rejects.toMatchObject({ code: 'not_found' });
  expect(
    await ops['catalog.light-app-select'](
      {
        ...copy,
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        requestId: randomUUID(),
        expectedCurrentDigest: null,
        digest: next.version.digest,
      },
      caller
    )
  ).toEqual({ revision: 5 });
}, 20000);

it('A-GEN-22: refuses stale, tampered or unauthorized catalog changes without publishing', async () => {
  const { workspaceId, entryId } = proposal;
  const { version } = await ops['catalog.light-app-import'](proposal, caller);
  const history = await ops['catalog.light-app-export']({ workspaceId, entryId }, caller);
  const modified = {
    ...history,
    versions: [{ ...version, definitionJson: version.definitionJson.replace('Notes', 'Other') }],
  };
  await expect(
    ops['catalog.light-app-history-import'](
      {
        workspaceId,
        requestId: randomUUID(),
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        entryId: 'other',
        export: modified,
      },
      caller
    )
  ).rejects.toMatchObject({ code: 'validation_failed' });
  await expect(
    ops['catalog.light-app-select'](
      {
        workspaceId,
        entryId,
        requestId: randomUUID(),
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        digest: version.digest,
        expectedCurrentDigest: null,
      },
      caller
    )
  ).rejects.toMatchObject({ code: 'revision_conflict' });
  await expect(
    ops['catalog.light-app-import']({ ...proposal, requestId: randomUUID() }, caller)
  ).rejects.toMatchObject({ code: 'revision_conflict', details: { revision: 1 } });
  expect(await ops['catalog.light-app-export']({ workspaceId, entryId }, caller)).toEqual(history);
  const member = signedIn(memberId, 'member');
  await removeWorkspaceMemberOffMain(fixture.dataRoot, {
    caller: caller.caller,
    mode: 'remove',
    workspaceId,
    memberUserId: memberId,
    requestId: randomUUID(),
    expectedRevision: 1,
  });
  await expect(ops['catalog.light-app-import'](proposal, member)).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
  await expect(ops['catalog.light-app-list']({ workspaceId }, member)).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
});

it('A-GEN-22: a failed Audit before publication leaves no catalog effect', async () => {
  fixture.workspace.exec(
    `CREATE TRIGGER refuse_catalog BEFORE INSERT ON audit_events WHEN NEW.action='catalog.light-app-import' BEGIN SELECT RAISE(ABORT,'audit failed'); END`
  );
  await expect(ops['catalog.light-app-import'](proposal, caller)).rejects.toMatchObject({
    commit: 'not-committed',
  });
  expect(await ops['catalog.light-app-list']({ workspaceId: fixture.workspaceId }, caller)).toEqual(
    { revision: 0, entries: [], readSet: proposal.expectedReadSet }
  );
  fixture.workspace.exec('DROP TRIGGER refuse_catalog');
  await expect(ops['catalog.light-app-import'](proposal, caller)).resolves.toMatchObject({
    revision: 1,
  });
});

function expectImportRecords(count: 0 | 1) {
  expect(
    fixture.workspace
      .prepare(
        "SELECT count(*) FROM audit_events WHERE request_id=? AND action='catalog.light-app-import'"
      )
      .pluck()
      .get(proposal.requestId)
  ).toBe(count);
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
      .pluck()
      .get(proposal.requestId)
  ).toBe(count);
}

async function expectOnePublication() {
  expect(
    await ops['catalog.light-app-list']({ workspaceId: fixture.workspaceId }, caller)
  ).toMatchObject({ revision: 1, entries: [{ id: 'notes' }] });
  expectImportRecords(1);
}

it('A-PRT-106: a failed receipt rolls back publication and the same request can publish once', async () => {
  // A trigger on this protected table would fail connection admission before the write. An expression index evaluates only at INSERT.
  fixture.workspace.exec(
    `CREATE INDEX refuse_receipt ON idempotency_requests(json_extract(command_name,'$.name')) WHERE command_name='catalog.light-app-import'`
  );
  const publish = () => ops['catalog.light-app-import'](proposal, caller);
  await expect(publish()).rejects.toMatchObject({ commit: 'not-committed' });
  expect(await ops['catalog.light-app-list']({ workspaceId: fixture.workspaceId }, caller)).toEqual(
    { revision: 0, entries: [], readSet: proposal.expectedReadSet }
  );
  expectImportRecords(0);
  fixture.workspace.exec('DROP INDEX refuse_receipt');
  const first = await publish();
  expect(first.revision).toBe(1);
  await expectOnePublication();
  expect(await publish()).toEqual(first);
  await expect(
    ops['catalog.light-app-import']({ ...proposal, requestId: randomUUID() }, caller)
  ).rejects.toMatchObject({
    code: 'revision_conflict',
    details: { revision: 1 },
  });
  await expectOnePublication();
});

it('A-PRT-106: a lost reply after commit is unknown and retry cannot publish twice', async () => {
  const client = getCoreStorageClient(fixture.dataRoot);
  const write = client.write.bind(client);
  const publish = () => ops['catalog.light-app-import'](proposal, caller);
  const lost = new ControlStoreWorkerError('commit-unknown', 'unknown');
  let committed: unknown;
  const dropReply = vi.spyOn(client, 'write').mockImplementationOnce(async (...args) => {
    expect(args[1].op).toBe('catalog.light-app-import');
    committed = await write(...args);
    throw lost;
  });
  try {
    await expect(publish()).rejects.toMatchObject({
      code: 'commit-unknown',
      commit: 'unknown',
      cause: lost,
    });
  } finally {
    dropReply.mockRestore();
  }
  await expectOnePublication();
  const recovered = await publish();
  expect(recovered.revision).toBe(1);
  expect(committed).toEqual({
    replayed: false,
    value: { entryId: proposal.entryId, revision: 1, digest: recovered.version.digest },
  });
  expect(await publish()).toEqual(recovered);
  await expectOnePublication();
});

it('records the signed-in administrator and checks authority again on replay', async () => {
  const session = caller;
  const publish = (context: AdmittedOperationContext) =>
    ops['catalog.light-app-import'](proposal, context);
  const first = await publish(session);
  expect(first.revision).toBe(1);
  expect(await publish(session)).toEqual(first);
  const row = fixture.workspace
    .prepare(
      'SELECT actor_json, authentication_json, delegated_by_json FROM audit_events WHERE request_id=?'
    )
    .get(proposal.requestId) as {
    actor_json: string;
    authentication_json: string;
    delegated_by_json: string | null;
  };
  expect(JSON.parse(row.actor_json)).toEqual(session.actorRef);
  expect(JSON.parse(row.authentication_json)).toEqual(session.authentication);
  expect(row.delegated_by_json).toBeNull();

  await expect(publish(endAdminGrant(session))).rejects.toMatchObject({
    code: 'forbidden',
    status: 403,
  });
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM audit_events WHERE request_id=?')
      .pluck()
      .get(proposal.requestId)
  ).toBe(1);
});

it('requires matching authentication for a Light App catalog write', async () => {
  const { authentication, ...rest } = caller;
  const operator = operatorWithDelegation(caller, true);
  const token = operator.authentication;
  const publish = (context: AdmittedOperationContext) =>
    ops['catalog.light-app-import'](proposal, context);
  await expect(publish(rest)).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(publish({ ...caller, authentication: token })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(publish({ ...operator, authentication })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(
    publish({
      ...operator,
      authentication: { credentialKind: 'token', credentialId: allocateEntityId('tok') },
    })
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    publish({
      ...caller,
      actorRef: { kind: 'agent', id: 'worker', responsibleUserId: userId },
    })
  ).rejects.toMatchObject({ code: 'forbidden' });
});
