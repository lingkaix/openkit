import { createHash, randomUUID } from 'node:crypto';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createPendingRequestOperationImplementations } from '../pending-request-operations.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from '../test-support/storage-fixture.js';
import {
  checkMemoryForgetCommandIntent,
  createUserMemoryOperationImplementations,
} from './user-memory-service.js';

function makeUserMemoryPage(
  userId: string,
  title: string,
  body: string,
  sourceRefs: string[] = []
) {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'schema_version: "openkit-scope-knowledge-schema-v1"',
    'openkit_status: "active"',
    'status: "stable"',
    `scope: ${JSON.stringify({ kind: 'user', userId })}`,
    'required_features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    `source_refs: ${JSON.stringify(sourceRefs)}`,
    'review_state: "user-authored"',
    'sensitivity: "confidential"',
    'freshness: "current"',
    `created_at: "${authored}"`,
    `updated_at: "${authored}"`,
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeUserContext(
  userId: string,
  delivery: 'human' | 'model' = 'human'
): AdmittedOperationContext {
  const actor: Actor = { kind: 'local', userId };
  const actorRef: ActorRef = { kind: 'user', id: userId };
  return {
    kind: 'public',
    actor,
    actorRef,
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    delivery,
    requestId: randomUUID(),
    signal: new AbortController().signal,
  };
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

describe('user-memory-service (off-Main User Memory operations)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('supports fresh create, read, list, update, source register/list/read, history/diff/restore, replay, validation, and cross-user isolation', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const aliceCtx = makeUserContext(aliceId);
    const bobCtx = makeUserContext(bobId);

    // 1. Missing frontmatter must fail with 400 invalid_request (never 503).
    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: null,
          pageId: 'bad-page',
          content: 'Just plain markdown without frontmatter',
          summary: 'Bad page',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    // 2. Fresh first save (`baseRevision: null`) + exact replay + conflict refusal.
    const createReqId = randomUUID();
    const styleV1 = makeUserMemoryPage(aliceId, 'Style', 'Prefer concise notes.');
    const created = await ops['memory.create'](
      {
        requestId: createReqId,
        baseRevision: null,
        pageId: 'style',
        content: styleV1,
        summary: 'Remember my style',
      },
      aliceCtx
    );
    expect(created.outcome).toBe('published');
    expect(created.baseRevision).toBeNull();
    expect(created.changedPageIds).toEqual(['style']);
    expect(created.ownerScope).toEqual({ kind: 'user', userId: aliceId });

    // Replay returns the exact same revision.
    const replayed = await ops['memory.create'](
      {
        requestId: createReqId,
        baseRevision: null,
        pageId: 'style',
        content: styleV1,
        summary: 'Remember my style',
      },
      aliceCtx
    );
    expect(replayed).toEqual(created);

    // Reusing requestId with different content fails with 409 idempotency_key_conflict.
    await expect(
      ops['memory.create'](
        {
          requestId: createReqId,
          baseRevision: null,
          pageId: 'style',
          content: makeUserMemoryPage(aliceId, 'Style', 'Different body.'),
          summary: 'Different summary',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // 3. Read & list return the page for Alice; Bob sees empty / null (complete user isolation).
    const readAlice = await ops['memory.read']({ pageId: 'style' }, aliceCtx);
    expect(readAlice.page?.id).toBe('style');
    expect(readAlice.page?.content).toContain('Prefer concise notes.');

    const listedAlice = await ops['memory.list']({}, aliceCtx);
    expect(listedAlice.pages.map((p) => p.id)).toEqual(['style']);

    const readBob = await ops['memory.read']({ pageId: 'style' }, bobCtx);
    expect(readBob.page).toBeNull();
    const listedBob = await ops['memory.list']({}, bobCtx);
    expect(listedBob.pages).toEqual([]);

    // 4. Register a literal Source, list/read it, and reference it in an update.
    const srcReqId = randomUUID();
    const registered = await ops['memory.source.register'](
      {
        requestId: srcReqId,
        kind: 'document',
        title: 'Style Guide',
        content: 'Use active voice.',
      },
      aliceCtx
    );
    expect(registered.source.ownerScope).toEqual({ kind: 'user', userId: aliceId });
    expect(registered.source.kind).toBe('document');

    const srcList = await ops['memory.source.list']({}, aliceCtx);
    expect(srcList.items.map((item) => item.id)).toEqual([registered.source.id]);

    const srcRead = await ops['memory.source.read']({ sourceId: registered.source.id }, aliceCtx);
    expect(srcRead.source?.content).toBe('Use active voice.');

    // Source is invisible to Bob.
    expect(
      (await ops['memory.source.read']({ sourceId: registered.source.id }, bobCtx)).source
    ).toBeNull();

    // 5. Update page with source_refs, inspect history/diff, and restore prior revision.
    const headAfterSource = (await ops['memory.list']({}, aliceCtx)).notebookRevision;
    const styleV2 = makeUserMemoryPage(aliceId, 'Style', 'Prefer active voice and concise notes.', [
      `source:${registered.source.id}@${registered.source.contentDigest}`,
    ]);
    const updated = await ops['memory.update'](
      {
        requestId: randomUUID(),
        baseRevision: headAfterSource,
        pageId: 'style',
        content: styleV2,
        summary: 'Add active voice rule',
      },
      aliceCtx
    );
    expect(updated.changedPageIds).toEqual(['style']);

    const history = await ops['memory.notebook.history']({}, aliceCtx);
    expect(history.revisions.length).toBeGreaterThanOrEqual(2);
    expect(history.revisions[0]?.availability).toBe('available');

    const diff = await ops['memory.notebook.diff'](
      { baseRevision: updated.notebookRevision, fromRevision: created.notebookRevision },
      aliceCtx
    );
    expect(diff.changes.some((c) => c.path === 'style.md')).toBe(true);

    const restored = await ops['memory.notebook.restore'](
      {
        requestId: randomUUID(),
        baseRevision: updated.notebookRevision,
        fromRevision: created.notebookRevision,
        pageIds: ['style'],
        summary: 'Restore concise style',
      },
      aliceCtx
    );
    expect(restored.changedPageIds).toEqual(['style']);
    const afterRestore = await ops['memory.read']({ pageId: 'style' }, aliceCtx);
    expect(afterRestore.page?.content).toContain('Prefer concise notes.');

    // 6. Forget flow: prepare -> approval.respond (granted) -> memory.forget -> suppressed everywhere!
    const forgetReqId = randomUUID();
    const targetPage = (await ops['memory.read']({ pageId: 'style' }, aliceCtx)).page!;
    const prepared = await ops['memory.forget.prepare'](
      {
        requestId: forgetReqId,
        workspaceId: fixture.workspaceId,
        pageId: 'style',
        notebookRevision: targetPage.notebookRevision,
        digest: targetPage.digest,
      },
      aliceCtx
    );
    expect(prepared.pendingRequestId).toBe(forgetReqId);
    expect(prepared.pageId).toBe('style');

    // Memory forget before approval fails with approval_required.
    await expect(
      ops['memory.forget'](
        {
          requestId: forgetReqId,
          pendingRequestId: prepared.pendingRequestId,
          workspaceId: fixture.workspaceId,
          threadId: prepared.threadId,
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'approval_required', status: 409 });

    // Approve via real pending-request handler with our `checkMemoryForgetCommandIntent`.
    const pendingOps = createPendingRequestOperationImplementations({
      dataRoot,
      resolveWorkspaceTarget: async (workspaceId) =>
        workspaceTarget(dataRoot, workspaceId, { access: 'write' }),
      evaluateActorAuthority: async () => ({
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'test',
      }),
      checkCommandIntent: checkMemoryForgetCommandIntent({ dataRoot, runtimeConfig }),
    });
    await pendingOps['approval.respond'](
      {
        requestId: randomUUID(),
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
        turnId: prepared.turnId,
        approvalRequestId: prepared.pendingRequestId,
        decision: 'granted',
      },
      aliceCtx
    );

    // Apply memory.forget + verify suppression hides the page from read, list, history, and restore!
    const forgotten = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pendingRequestId: prepared.pendingRequestId,
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
      },
      aliceCtx
    );
    expect(forgotten.outcome).toBe('published');
    expect(forgotten.changedPageIds).toEqual(['style']);

    // Replaying memory.forget returns the exact recorded publication.
    const forgottenReplay = await ops['memory.forget'](
      {
        requestId: forgetReqId,
        pendingRequestId: prepared.pendingRequestId,
        workspaceId: fixture.workspaceId,
        threadId: prepared.threadId,
      },
      aliceCtx
    );
    expect(forgottenReplay).toEqual(forgotten);

    expect((await ops['memory.read']({ pageId: 'style' }, aliceCtx)).page).toBeNull();
    expect((await ops['memory.list']({}, aliceCtx)).pages).toEqual([]);

    // History marks revisions touching the forgotten page as unavailable (no descriptive leak).
    const postForgetHistory = await ops['memory.notebook.history']({}, aliceCtx);
    expect(postForgetHistory.revisions.some((rev) => rev.availability === 'unavailable')).toBe(
      true
    );

    // Attempting to resurrect a suppressed pageId fails with 404 memory_unavailable.
    await expect(
      ops['memory.create'](
        {
          requestId: randomUUID(),
          baseRevision: forgotten.notebookRevision,
          pageId: 'style',
          content: makeUserMemoryPage(aliceId, 'Style', 'Resurrected.'),
          summary: 'Try to resurrect',
        },
        aliceCtx
      )
    ).rejects.toMatchObject({ code: 'memory_unavailable', status: 404 });

    // Search works on the private Assistant Timeline and omits forgotten pages.
    const extraPage = makeUserMemoryPage(aliceId, 'Workflow', 'Use deterministic builds.');
    const created2 = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: forgotten.notebookRevision,
        pageId: 'workflow',
        content: extraPage,
        summary: 'Add workflow note',
      },
      aliceCtx
    );
    expect(created2.changedPageIds).toEqual(['workflow']);
    const searched = await ops['memory.search'](
      {
        workspaceId: fixture.workspaceId,
        query: 'deterministic builds',
        limit: 5,
        pinnedReferences: [],
        states: ['active'],
      },
      aliceCtx
    );
    expect(searched.selected.map((hit) => hit.reference.objectId)).toEqual(['workflow']);
    expect(searched.selected[0]?.contentDigest).toBe(sha256(extraPage));
  });

  it('refuses cross-user storage access even if caller does not match userId', async () => {
    const aliceId = allocateEntityId('usr');
    const bobId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId, bobId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    addUserDatabase(fixture, bobId);
    const { dataRoot } = fixture;
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const ops = createUserMemoryOperationImplementations({ dataRoot, runtimeConfig });
    const mismatchedCtx: AdmittedOperationContext = {
      ...makeUserContext(aliceId),
      caller: { kind: 'user', userId: bobId, isDeploymentAdministrator: false },
    };
    await expect(ops['memory.list']({}, mismatchedCtx)).rejects.toThrow(OperationError);
  });
});
