import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from './audit-events.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { FsStore } from './lib/store.js';
import { createAppWithLocalIdentity } from './test-support/app.js';
import { createTestOperationsAdministrator } from './test-support/operations-delegation.js';
import { createTestCoreDb, createTestWorkspaceDb, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

// Identity and Audit Data Safety. First publication survives replay and history transfer.
// Each Catalog command still belongs to the presenting integration.
it('keeps the original Light App producer across two operators of the same User', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'light-app-publisher-'));
  const coreDb = createTestCoreDb(dataRoot);
  const { token: author, actor, grantOperations } = await createTestOperationsAdministrator(coreDb);
  const ownerUserId = actor.userId;
  const importer = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00Z',
  });
  const store = new FsStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Publisher history');
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
  const app = createAppWithLocalIdentity({ coreDb, dataRoot, store, mode: 'server' });
  const db = createTestWorkspaceDb(dataRoot, workspaceId);
  const submit = 'catalog.light-app-import';
  const history = 'catalog.light-app-history-import';
  const call = async (
    operator: typeof author,
    operation: string,
    input: object,
    status: number
  ) => {
    const response = await app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${operator.secret}`,
        'content-type': 'application/json',
        ...('requestId' in input ? { 'x-openkit-request-id': String(input.requestId) } : {}),
      },
      body: JSON.stringify({ workspaceId, ...input }),
    });
    expect(response.status).toBe(status);
    return response.json();
  };
  const checkPublication = (
    operation: typeof submit | typeof history,
    requestId: string,
    operator: typeof author
  ) => {
    const scope = { workspaceId, actorId: operator.tokenId };
    expect(store.getCommandRequest(operation, requestId, scope, db)?.scope).toEqual(scope);
    expect(
      store.getCommandRequest(operation, requestId, { workspaceId, actorId: ownerUserId }, db)
    ).toBeNull();
    const events = listWorkspaceAuditEvents(db, workspaceId).filter(
      (event) => event.action === operation && event.requestId === requestId
    );
    expect(events).toEqual([
      expect.objectContaining({
        actor: { kind: 'integration', id: operator.tokenId, responsibleUserId: ownerUserId },
        authentication: { credentialKind: 'token', credentialId: operator.tokenId },
        outcome: 'succeeded',
      }),
    ]);
  };
  try {
    const entryId = 'notes';
    const input = {
      entryId,
      displayName: 'Notes',
      expectedRevision: 0,
      requestId: randomUUID(),
      selectDefault: true,
      definition: {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Notes',
        purpose: 'Notes for review.',
        collections: [
          {
            name: 'records',
            type: 'base',
            description: 'Notes.',
            fields: [{ name: 'value', type: 'text', required: false, description: 'Text.' }],
            indexes: [],
          },
        ],
      },
    };
    await call(importer, submit, input, 403);
    const first = await call(author, submit, input, 201);
    expect(first.version.producer).toEqual({ kind: 'integration', id: author.tokenId });
    expect(await call(author, submit, input, 201)).toEqual(first);
    checkPublication(submit, input.requestId, author);
    await grantOperations(importer.tokenId);
    const same = {
      ...input,
      requestId: randomUUID(),
      expectedRevision: first.revision,
      definition: JSON.parse(first.version.definitionJson),
    };
    const retained = await call(importer, submit, same, 201);
    expect(retained.version).toEqual(first.version);
    checkPublication(submit, same.requestId, importer);
    const exported = await call(importer, 'catalog.light-app-export', { entryId }, 200);
    expect(exported.versions).toEqual([first.version]);
    const copy = {
      expectedRevision: retained.revision,
      entryId: 'copy',
      requestId: randomUUID(),
      export: exported,
    };
    await call(
      importer,
      history,
      {
        ...copy,
        requestId: randomUUID(),
        export: {
          ...exported,
          versions: [{ ...first.version, producer: { kind: 'unknown', id: author.tokenId } }],
        },
      },
      400
    );
    const copied = await call(importer, history, copy, 201);
    expect(await call(importer, history, copy, 201)).toEqual(copied);
    checkPublication(history, copy.requestId, importer);
    const output = await call(author, 'catalog.light-app-export', { entryId: copy.entryId }, 200);
    expect(output.versions).toEqual([{ ...first.version, entryId: copy.entryId }]);
    const next = {
      ...same,
      requestId: randomUUID(),
      expectedRevision: copied.revision,
      parentDigest: first.version.digest,
      definition: { ...same.definition, title: 'New notes' },
    };
    const revised = await call(importer, submit, next, 201);
    expect(revised.version.producer).toEqual({ kind: 'integration', id: importer.tokenId });
    expect(revised.version.parentDigest).toBe(first.version.digest);
    checkPublication(submit, next.requestId, importer);
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});
