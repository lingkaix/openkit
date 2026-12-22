import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId, formatReferenceUri } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { createThread } from '../runtime/work-history-writes.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
} from './workspace-knowledge-service.js';

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function makePage(title: string, body: string, workspaceId: string, reviewState = 'user-authored') {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'schema_version: "openkit-scope-knowledge-schema-v1"',
    'openkit_status: "active"',
    'status: "stable"',
    `scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'required_features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'source_refs: []',
    `review_state: ${JSON.stringify(reviewState)}`,
    'sensitivity: "normal"',
    'freshness: "current"',
    `created_at: "${authored}"`,
    `updated_at: "${authored}"`,
    '---',
    body,
    '',
  ].join('\n');
}

function makeContext(
  workspaceId: string,
  userId: string,
  isDeploymentAdministrator = false
): AdmittedOperationContext {
  return {
    kind: 'public',
    actor: {
      kind: 'session',
      sessionId: allocateEntityId('auth'),
      userId,
      role: isDeploymentAdministrator ? 'admin' : 'member',
      fresh: true,
    },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator },
    scope: { kind: 'workspace', workspaceId },
  } as AdmittedOperationContext;
}

describe('Workspace Knowledge service on shared off-Main storage path', () => {
  it('supports notebook CRUD, concurrent CAS (A-FLT-58), history, diff, restore, and archived read-only source reads (RG-TA-8)', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({ dataRoot: fixture.dataRoot });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const listed0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    expect(listed0.pages).toEqual([]);
    expect(listed0.knowledgeBaseId).toMatch(/^kb_/);

    // Concurrent creates from the same baseRevision: exactly one succeeds and one conflicts (A-FLT-58).
    const settled = await Promise.allSettled([
      ops['knowledge.notebook.create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          baseRevision: listed0.notebookRevision,
          path: 'first.md',
          summary: 'Add first page',
          content: makePage('First', 'Body first', fixture.workspaceId),
        },
        ctx
      ),
      ops['knowledge.notebook.create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          baseRevision: listed0.notebookRevision,
          path: 'second.md',
          summary: 'Add second page',
          content: makePage('Second', 'Body second', fixture.workspaceId),
        },
        ctx
      ),
    ]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(OperationError);
    expect(((rejected[0] as PromiseRejectedResult).reason as OperationError).status).toBe(409);

    const afterCreate = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(afterCreate.pages).toHaveLength(1);
    const createdPage = afterCreate.pages[0]!;

    // Update page.
    const updatedContent = makePage('First updated', 'Body v2', fixture.workspaceId);
    const updated = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: afterCreate.notebookRevision,
        changes: [{ path: createdPage.path, content: updatedContent }],
        summary: 'Update page to v2',
      },
      ctx
    );
    expect(updated.outcome).toBe('published');

    // History and diff.
    const hist = await ops['knowledge.notebook.history']({ workspaceId: fixture.workspaceId }, ctx);
    expect(hist.revisions.length).toBeGreaterThanOrEqual(3);
    const diff = await ops['knowledge.notebook.diff'](
      {
        workspaceId: fixture.workspaceId,
        baseRevision: updated.notebookRevision,
        fromRevision: afterCreate.notebookRevision,
        pageIds: [createdPage.id],
        forRestore: true,
      },
      ctx
    );
    expect(diff.changes).toHaveLength(1);
    expect(diff.changes[0]!.after).toContain('Body first');

    // Restore back to first revision.
    const restored = await ops['knowledge.notebook.restore'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: updated.notebookRevision,
        fromRevision: afterCreate.notebookRevision,
        pageIds: [createdPage.id],
        summary: 'Restore v1',
      },
      ctx
    );
    expect(restored.outcome).toBe('published');
    const afterRestore = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(afterRestore.pages[0]!.content).toContain('Body first');

    // Register a source with idempotent replay & conflict refusal.
    const srcReqId = randomUUID();
    const reg1 = await ops['knowledge.source.register'](
      {
        workspaceId: fixture.workspaceId,
        requestId: srcReqId,
        kind: 'document',
        title: 'Launch spec',
        content: 'Source text alpha',
      },
      ctx
    );
    const reg2 = await ops['knowledge.source.register'](
      {
        workspaceId: fixture.workspaceId,
        requestId: srcReqId,
        kind: 'document',
        title: 'Launch spec',
        content: 'Source text alpha',
      },
      ctx
    );
    expect(reg2).toEqual(reg1);
    await expect(
      ops['knowledge.source.register'](
        {
          workspaceId: fixture.workspaceId,
          requestId: srcReqId,
          kind: 'document',
          title: 'Different title',
          content: 'Different text',
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // RG-TA-8: Mark Workspace archived in Core registry; knowledge.source.read MUST succeed read-only.
    fixture.core
      .prepare(`UPDATE workspace_registry SET lifecycle_state = 'archived' WHERE workspace_id = ?`)
      .run(fixture.workspaceId);
    const archivedRead = await ops['knowledge.source.read'](
      { workspaceId: fixture.workspaceId, sourceId: reg1.source.id },
      ctx
    );
    expect(archivedRead.source.id).toBe(reg1.source.id);
    expect(archivedRead.source.title).toBe('Launch spec');
  });

  it('hides private-Thread Sources from other members and runs Proposal draft/read/attention/decide/reverse', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({ dataRoot: fixture.dataRoot });
    const attention = createKnowledgeReviewAttentionSource(fixture.dataRoot);
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);

    // Create a private Thread owned by ownerId.
    const privateThread = await createThread(
      {
        dataRoot: fixture.dataRoot,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        caller: ownerCtx.caller,
      },
      {
        id: allocateEntityId('th'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Private notes',
        preview: 'Private notes',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'private',
        privateOwnerUserId: ownerId,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      }
    );

    // Register a Source originating in the private Thread.
    const privateSrc = await ops['knowledge.source.register'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Secret memo',
        content: 'Confidential private text',
        originatingThreadId: privateThread.id,
      },
      ownerCtx
    );
    // Owner sees it; non-owner member does not see it in list and receives 403 on read.
    const ownerList = await ops['knowledge.source.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    expect(ownerList.items.map((s) => s.id)).toContain(privateSrc.source.id);
    const memberList = await ops['knowledge.source.list'](
      { workspaceId: fixture.workspaceId },
      memberCtx
    );
    expect(memberList.items.map((s) => s.id)).not.toContain(privateSrc.source.id);
    await expect(
      ops['knowledge.source.read'](
        { workspaceId: fixture.workspaceId, sourceId: privateSrc.source.id },
        memberCtx
      )
    ).rejects.toMatchObject({ status: 403 });

    // Create base page, then draft -> read -> attention -> defer -> accept -> reverse a Proposal.
    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const launchText = makePage('Launch', 'Base launch text', fixture.workspaceId);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'launch.md',
        summary: 'Add launch',
        content: launchText,
      },
      ownerCtx
    );
    const sourceUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      digestOf(launchText)
    );
    const proposalText = makePage(
      'Proposal',
      'Proposed guidance',
      fixture.workspaceId,
      'accepted'
    ).replace('source_refs: []', `source_refs: ${JSON.stringify([sourceUri])}`);
    const draft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'proposal',
        canonicalPageBytes: proposalText,
        contentDigest: digestOf(proposalText),
        sourceReferences: [sourceUri],
        rationale: 'Add guidance page.',
        confidence: 0.9,
      },
      ownerCtx
    );

    const preview = await ops['knowledge.proposal.read'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft.proposal.id,
        path: 'proposal.md',
        offset: 0,
      },
      ownerCtx
    );
    expect(preview.paths).toEqual(['proposal.md']);
    expect(preview.before).toBeNull();
    expect(preview.after).toContain('Proposed guidance');

    // Pending proposal shows up in attention source.
    const pendingRows = await attention({ workspaceId: fixture.workspaceId, context: ownerCtx });
    expect(pendingRows.map((r) => r.id)).toContain(`knowledge-proposal:${draft.proposal.id}`);

    // Defer, then accept.
    const deferred = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft.proposal.id,
        requestId: randomUUID(),
        decision: 'deferred',
        proposalDigest: preview.proposalDigest,
        baseRevision: preview.baseRevision,
        candidateRevision: preview.candidateRevision,
      },
      ownerCtx
    );
    expect(deferred.review.decision).toBe('deferred');
    expect(deferred.application).toBeNull();

    const accepted = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft.proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        proposalDigest: preview.proposalDigest,
        baseRevision: preview.baseRevision,
        candidateRevision: preview.candidateRevision,
      },
      ownerCtx
    );
    expect(accepted.review.decision).toBe('accepted');
    expect(accepted.application?.present).toBe(true);
    expect(accepted.review.targetAbsentAtDecision).toBe(true);

    // Accepted proposal disappears from attention.
    const afterAcceptRows = await attention({
      workspaceId: fixture.workspaceId,
      context: ownerCtx,
    });
    expect(afterAcceptRows.map((r) => r.id)).not.toContain(
      `knowledge-proposal:${draft.proposal.id}`
    );

    // Reverse the accepted creation with confirmRemoval: true.
    const reversed = await ops['knowledge.proposal.reverse'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft.proposal.id,
        requestId: randomUUID(),
        baseRevision: accepted.application!.notebookRevision,
        reviewId: accepted.review.reviewId,
        knowledgePageId: 'proposal',
        expectedContentDigest: digestOf(proposalText),
        confirmRemoval: true,
      },
      ownerCtx
    );
    expect(reversed.application.present).toBe(false);
    const finalNb = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    expect(finalNb.pages.map((p) => p.id)).toEqual(['launch']);
  });
});
