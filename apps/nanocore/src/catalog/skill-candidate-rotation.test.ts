import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../app.js';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { FsStore } from '../lib/store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

import { createCatalogOperationImplementations } from './catalog-operations.js';

// A-IDN-4, A-IDN-5 and Audit Data Safety. Rotation changes the credential evidence only.
it('attributes Skill candidate admission and completion to the same Workspace client after rotation', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'skill-rotation-'));
  const coreDb = createTestCoreDb(dataRoot);
  const administrator = await createTestOperationsAdministrator(coreDb);
  const owner = await administrator.signInOwner();
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const { id: workspaceId } = await store.createWorkspace('Candidate authors');
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
  const db = createTestWorkspaceDb(dataRoot, workspaceId);
  const app = createApp({ coreDb, dataRoot, store, mode: 'server', auth: owner.auth });
  const submit = 'catalog.skill-candidate-submit';
  function call(operation: string, body: object, bearer?: string, requestId?: string) {
    return app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : owner.headers),
        ...(requestId ? { 'x-openkit-request-id': requestId } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  try {
    const issue = () =>
      call('token.create', {
        ownerUserId: userId,
        scope: 'workspace',
        workspaceIds: [workspaceId],
        forMcpClient: true,
        expiresAt: '2099-01-01T00:00:00Z',
      });
    const issued = await issue();
    expect(issued.status).toBe(201);
    const first = await issued.json();
    const principal = first.record.tokenId;
    const candidate = (skillId: string, expectedRevision: number) => ({
      workspaceId,
      skillId,
      expectedRevision,
      baseDigest: null,
      summary: 'Candidate from a Workspace client',
      tree: [
        {
          path: 'SKILL.md',
          kind: 'file' as const,
          executable: false,
          contentBase64: Buffer.from(
            `---\nname: ${skillId}\ndescription: A proposed Skill.\n---\nDraft instructions.\n`
          ).toString('base64'),
        },
      ],
    });
    async function propose(client: typeof first, skillId: string, expectedRevision: number) {
      const requestId = randomUUID();
      const result = await call(
        submit,
        candidate(skillId, expectedRevision),
        client.token,
        requestId
      );
      expect(result.status, skillId).toBe(201);
      const events = listWorkspaceAuditEvents(db, workspaceId).filter(
        (e) => e.requestId === requestId
      );
      for (const action of [`${submit}.admit`, submit]) {
        expect(events.find((e) => e.action === action)).toMatchObject({
          workspaceId,
          actor: { kind: 'integration', id: principal, responsibleUserId: userId },
          authentication: { credentialKind: 'token', credentialId: client.record.tokenId },
          outcome: 'succeeded',
        });
      }
      return (await result.json()).revision;
    }
    const revision = await propose(first, 'first-proposal', 0);
    const rotated = await call('token.rotate', { tokenId: principal, graceSeconds: 0 });
    expect(rotated.status).toBe(200);
    const next = await rotated.json();
    expect(next.record.tokenId).not.toBe(principal);
    expect((await call('catalog.read', { workspaceId }, first.token)).status).toBe(401);
    const published = await propose(next, 'second-proposal', revision);

    // The Catalog owner must reject a mixed admission even when both clients belong to one User.
    const sibling = await issue();
    expect(sibling.status).toBe(201);
    const other = (await sibling.json()).record.tokenId;
    const operations = createCatalogOperationImplementations({
      dataRoot,
      coreDb,
      store,
      repositoryWorkspaceDb: (id) => createTestWorkspaceDb(dataRoot, id),
      inflightCommands: new WeakMap(),
    });
    for (const { id, responsibleUserId, credentialId } of [
      { id: other, responsibleUserId: userId, credentialId: next.record.tokenId },
      {
        id: principal,
        responsibleUserId: administrator.actor.userId,
        credentialId: next.record.tokenId,
      },
      { id: principal, responsibleUserId: userId, credentialId: principal },
    ]) {
      const requestId = randomUUID();
      await expect(
        operations[submit](
          { ...candidate('mixed-proposal', published), requestId },
          {
            kind: 'public',
            actor: {
              kind: 'token',
              tokenId: next.record.tokenId,
              userId,
              tokenScope: 'workspace',
              tokenWorkspaceIds: [workspaceId],
            },
            actorRef: { kind: 'integration', id, responsibleUserId },
            authentication: { credentialKind: 'token', credentialId },
            scope: { kind: 'workspace', workspaceId },
          }
        )
      ).rejects.toMatchObject({ status: 403, code: 'catalog_forbidden' });
      expect(listWorkspaceAuditEvents(db, workspaceId).some((e) => e.requestId === requestId)).toBe(
        false
      );
    }
    const read = await call('catalog.read', { workspaceId }, next.token);
    expect(read.status).toBe(200);
    expect((await read.json()).revision).toBe(published);
  } finally {
    await disposeTestStore(dataRoot, db, coreDb);
  }
});
