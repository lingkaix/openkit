import { randomUUID } from 'node:crypto';
import type { OperationInput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefinitionOperations } from '../generative-kernel/light-app-commands.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  readFixtureSupplySet,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

let fixture: StorageFixture | null = null;

afterEach(async () => {
  if (fixture) {
    const active = fixture;
    fixture = null;
    await active.close();
  }
});

describe('Light App history import replay after later selection (A-PRT-105, A-GEN-22)', () => {
  it('returns the original history-import revision and authorized current projection after a later select without writing a second revision or changing selection', async () => {
    const adminUserId = allocateEntityId('usr');
    const memberUserId = allocateEntityId('usr');
    fixture = createStorageFixture([adminUserId, memberUserId]);
    seedFixtureUsers(fixture);
    initializeFixturePolicy(fixture);
    const { workspaceId, dataRoot, workspace } = fixture;

    const adminTokenId = allocateEntityId('tok');
    const adminCaller: AdmittedOperationContext = {
      kind: 'public',
      modelRole: null,
      authentication: { credentialKind: 'token', credentialId: adminTokenId },
      actor: {
        kind: 'token',
        userId: adminUserId,
        tokenScope: 'server-admin',
        tokenId: adminTokenId,
      },
      actorRef: { kind: 'user', id: adminUserId },
      caller: { kind: 'user', userId: adminUserId, isDeploymentAdministrator: true },
      scope: { kind: 'workspace', workspaceId },
    };
    const unauthorizedMember: AdmittedOperationContext = {
      kind: 'public',
      modelRole: null,
      actor: { kind: 'session', userId: memberUserId },
      actorRef: { kind: 'user', id: memberUserId },
      caller: { kind: 'user', userId: memberUserId, isDeploymentAdministrator: false },
      scope: { kind: 'workspace', workspaceId },
    };

    const ops = createDefinitionOperations(dataRoot);
    const baseDefinition: OperationInput<'catalog.light-app-import'>['definition'] = {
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
    };

    // Revisions 1 -> 2 -> 3 mirror light-app-commands.test.ts:127-195 so history import lands at rev 4
    // and the later selection advances the catalog to rev 5.
    const initial = await ops['catalog.light-app-import'](
      {
        workspaceId,
        requestId: randomUUID(),
        entryId: 'notes',
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        selectDefault: true,
        displayName: 'Notes',
        definition: baseDefinition,
      },
      adminCaller
    );
    expect(initial.revision).toBe(1);

    const next = await ops['catalog.light-app-import'](
      {
        workspaceId,
        requestId: randomUUID(),
        entryId: 'notes',
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        selectDefault: true,
        displayName: 'Notes',
        definition: { ...baseDefinition, title: 'Notebook' },
      },
      adminCaller
    );
    expect(next.revision).toBe(2);

    const pinned = await ops['catalog.light-app-pin'](
      {
        workspaceId,
        entryId: 'notes',
        digest: initial.version.digest,
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        expectedPinDigest: null,
        requestId: randomUUID(),
      },
      adminCaller
    );
    expect(pinned).toEqual({ revision: 3 });

    const history = await ops['catalog.light-app-export'](
      { workspaceId, entryId: 'notes' },
      adminCaller
    );

    const historyImportRequest: OperationInput<'catalog.light-app-history-import'> = {
      workspaceId,
      entryId: 'copy',
      expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
      requestId: randomUUID(),
      export: history,
    };
    const firstImport = await ops['catalog.light-app-history-import'](
      historyImportRequest,
      adminCaller
    );
    expect(firstImport).toMatchObject({
      revision: 4,
      entry: { id: 'copy', currentDigest: null },
    });

    // Advance the catalog with a later selection on the imported entry (revision 5).
    const selected = await ops['catalog.light-app-select'](
      {
        workspaceId,
        entryId: 'copy',
        expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        requestId: randomUUID(),
        expectedCurrentDigest: null,
        digest: next.version.digest,
      },
      adminCaller
    );
    expect(selected).toEqual({ revision: 5 });

    const headBefore = workspace
      .prepare(
        `SELECT revision_id FROM config_heads WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
      )
      .pluck()
      .get(workspaceId);
    const revCountBefore = workspace
      .prepare(
        `SELECT count(*) FROM config_revisions WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
      )
      .pluck()
      .get(workspaceId);
    const auditCountBefore = workspace.prepare('SELECT count(*) FROM audit_events').pluck().get();
    const receiptCountBefore = workspace
      .prepare('SELECT count(*) FROM idempotency_requests')
      .pluck()
      .get();

    // Unauthorized caller cannot replay the completed history import.
    await expect(
      ops['catalog.light-app-history-import'](historyImportRequest, unauthorizedMember)
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Authorized repeat after revision 5 returns the original history-import revision (4) with the
    // authorized current projection, performing no second write and leaving revision 5 selected.
    const replayed = await ops['catalog.light-app-history-import'](
      historyImportRequest,
      adminCaller
    );
    expect(replayed).toMatchObject({
      revision: 4,
      entry: {
        id: 'copy',
        currentDigest: next.version.digest,
      },
    });

    // No second config revision, head update, Audit event, or idempotency receipt was written.
    expect(
      workspace
        .prepare(
          `SELECT revision_id FROM config_heads WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
        )
        .pluck()
        .get(workspaceId)
    ).toBe(headBefore);
    expect(
      workspace
        .prepare(
          `SELECT count(*) FROM config_revisions WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
        )
        .pluck()
        .get(workspaceId)
    ).toBe(revCountBefore);
    expect(workspace.prepare('SELECT count(*) FROM audit_events').pluck().get()).toBe(
      auditCountBefore
    );
    expect(workspace.prepare('SELECT count(*) FROM idempotency_requests').pluck().get()).toBe(
      receiptCountBefore
    );

    // Selected catalog revision and active selection remain unchanged at revision 5.
    const listedAfter = await ops['catalog.light-app-list']({ workspaceId }, adminCaller);
    expect(listedAfter.revision).toBe(5);
    const readAfter = await ops['catalog.light-app-read'](
      { workspaceId, entryId: 'copy' },
      adminCaller
    );
    expect(readAfter).toMatchObject({
      revision: 5,
      entry: { id: 'copy', currentDigest: next.version.digest },
      pin: null,
      versions: [{ digest: initial.version.digest }, { digest: next.version.digest }],
    });
  }, 20000);
});
