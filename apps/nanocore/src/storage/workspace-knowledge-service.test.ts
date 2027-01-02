import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  allocateEntityId,
  formatReferenceUri,
  KnowledgeContentReferenceSchema,
} from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithWorkspaceMembershipContext } from '../auth/workspace-membership-context.js';
import { createAppSearchOperation } from '../entry/app-search.js';
import { appendThreadMessage, openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import { knowledgeProposalId } from '../knowledge/knowledge-records.js';
import { searchWorkspaceKnowledge } from '../knowledge/knowledge-search.js';
import {
  NOTEBOOK_ADMISSION_AUDIT_QUERIES,
  workspaceNotebookStorageOperations,
} from '../knowledge/knowledge-storage-operations.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { extractOkfGenerated, parseOkfDocument } from '../knowledge/okf.js';
import { serializeSourcePointer } from '../knowledge/source-pointers.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
  proposeMaintainedNotebook,
} from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { withAdmittedPolicySnapshot } from '../policy/admitted-document.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { controlStoreFor } from './control-store.js';
import { CoreStorageClient, getCoreStorageClient } from './core-write-entry.js';
import {
  fileWorkerExists,
  fileWorkerSearchKnowledgePages,
  shutdownFileWorker,
} from './file-worker-client.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  addWorkspace,
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

// A check of a whole notebook parses every page. It belongs to the file worker, which this mock does not reach.
vi.mock('../knowledge/notebook-validation.js', async (original) => ({
  ...(await original<typeof import('../knowledge/notebook-validation.js')>()),
  validateNotebookCandidate: () => {
    throw new Error('A notebook was validated on the main thread.');
  },
}));

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  await shutdownFileWorker();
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
    'status: "stable"',
    'sources: []',
    `generated: ${JSON.stringify({ by: 'human:fixture', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    `x-openkit-review-state: ${JSON.stringify(reviewState)}`,
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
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
    modelRole: null,
    actor: {
      kind: 'session',
      sessionId: allocateEntityId('auth'),
      userId,
      role: isDeploymentAdministrator ? 'admin' : 'member',
      fresh: true,
    },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator, closed: EMPTY_CLOSED_THREADS },
    scope: { kind: 'workspace', workspaceId },
  } as AdmittedOperationContext;
}

function initializeSearchPolicy({ core, workspace, workspaceId }: StorageFixture) {
  controlStoreFor(core).write((tx) => ensureInitialPolicyRevisionInTx(tx, { kind: 'server' }));
  controlStoreFor(workspace).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
  );
}

// The Worker can remove an expired receipt between calls. Its surviving evidence must have the same age.
function ageNotebookRequest(
  { workspace: db, workspaceId }: StorageFixture,
  requestId: string,
  action: 'knowledge.notebook.update' | 'knowledge.source.register' | 'knowledge.proposal.decide'
) {
  const created = '2019-12-25T00:00:00.000Z';
  const expires = '2020-01-01T00:00:00.000Z';
  db.transaction(() => {
    expect(
      db
        .prepare(
          'UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?'
        )
        .run(created, expires, requestId).changes
    ).toBe(1);
    expect(
      db
        .prepare(
          `UPDATE audit_events SET created_at = ? WHERE workspace_id = ? AND request_id = ? AND action IN ('knowledge.notebook.admit', ?)`
        )
        .run(created, workspaceId, requestId, action).changes
    ).toBe(2);
    if (action === 'knowledge.proposal.decide') {
      // Change only the accepted decision in this fixture and restore its trigger before commit.
      const trigger = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'notebook_decisions_no_update'"
        )
        .pluck()
        .get();
      if (typeof trigger !== 'string') throw new Error('Missing notebook decision guard.');
      db.exec('DROP TRIGGER notebook_decisions_no_update');
      expect(
        db
          .prepare(
            "UPDATE notebook_decisions SET decided_at = ? WHERE request_id = ? AND decision = 'accepted'"
          )
          .run(created, requestId).changes
      ).toBe(1);
      db.exec(trigger);
    }
  }).immediate();
  return created;
}

/** Binds membership authority and the Policy snapshot, the two that every production admission loads. */
const runInAdmission = <T>(
  dataRoot: string,
  workspaceId: string | undefined,
  loadAuthority: Parameters<typeof runWithWorkspaceMembershipContext>[2],
  fn: () => T | Promise<T>
): Promise<T> =>
  runWithWorkspaceMembershipContext(dataRoot, workspaceId, loadAuthority, () =>
    withAdmittedPolicySnapshot(dataRoot, fn)
  );

describe('Workspace Knowledge service on shared off-Main storage path', () => {
  it('supports notebook CRUD, concurrent CAS (A-FLT-58), history, diff, restore, and archived read-only source reads (RG-TA-8)', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const listed0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    expect(listed0.pages).toEqual([]);
    expect(listed0.knowledgeBaseId).toMatch(/^kb_/);

    // Concurrent creates of the same page from the same baseRevision: exactly one succeeds and one conflicts (A-FLT-58, A-KNW-4).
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
          path: 'first.md',
          summary: 'Add conflicting first page',
          content: makePage('First conflicting', 'Body second', fixture.workspaceId),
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

    // RG-TA-8: Archive Workspace through its owner; knowledge.source.read MUST succeed read-only.
    seedFixtureUsers(fixture);
    fixture.workspace.close();
    const archived = await archiveWorkspaceOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller: ctx.caller,
      requestId: randomUUID(),
      modelRole: null,
    });
    expect(archived.state).toBe('archived');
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
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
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
    const afterLaunch = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const launchPage = afterLaunch.pages.find((p) => p.id === 'launch')!;
    const sourceUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      launchPage.contentDigest
    );
    const proposalText = makePage(
      'Proposal',
      'Proposed guidance',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: sourceUri }])}`);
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
        expectedContentDigest: draft.proposal.contentDigest,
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

  it('A1: refuses Proposal reversal after a later edit to the proposed page, while permitting reversal after edits to another page', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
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
      ctx
    );
    const afterLaunch = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const launchPage = afterLaunch.pages.find((p) => p.id === 'launch')!;
    const launchUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      launchPage.contentDigest
    );

    // Draft and accept a Proposal creating guided.md.
    const guidedText = makePage(
      'Guided',
      'Initial proposed guidance',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const draft1 = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'guided',
        canonicalPageBytes: guidedText,
        contentDigest: digestOf(guidedText),
        sourceReferences: [launchUri],
        rationale: 'Add guided page.',
        confidence: 0.9,
      },
      ctx
    );
    const preview1 = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: draft1.proposal.id, offset: 0 },
      ctx
    );
    const accepted1 = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft1.proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        candidateRevision: preview1.candidateRevision,
      },
      ctx
    );

    // Human edits guided.md after acceptance.
    const editedGuided = makePage(
      'Guided',
      'Later human edit that must survive',
      fixture.workspaceId
    );
    const updated = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: accepted1.application!.notebookRevision,
        changes: [{ path: 'guided.md', content: editedGuided }],
        summary: 'Human edits guided page',
      },
      ctx
    );

    // Reversal with the new head and new digest MUST conflict and keep the human edit intact.
    const afterUpdateList = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const currentGuided = afterUpdateList.pages.find((p) => p.id === 'guided')!;
    await expect(
      ops['knowledge.proposal.reverse'](
        {
          workspaceId: fixture.workspaceId,
          proposalId: draft1.proposal.id,
          requestId: randomUUID(),
          baseRevision: updated.notebookRevision,
          reviewId: accepted1.review.reviewId,
          knowledgePageId: 'guided',
          expectedContentDigest: currentGuided.contentDigest,
          confirmRemoval: true,
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    const stillEdited = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(stillEdited.pages.find((p) => p.id === 'guided')?.content).toContain(
      'Later human edit that must survive'
    );

    // Now draft & accept a second Proposal (second-prop.md), then edit a DIFFERENT page (unrelated.md).
    const secondPropText = makePage(
      'SecondProp',
      'Proposed second page',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const draft2 = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: updated.notebookRevision,
        knowledgePageId: 'second-prop',
        canonicalPageBytes: secondPropText,
        contentDigest: digestOf(secondPropText),
        sourceReferences: [launchUri],
        rationale: 'Add second proposed page.',
        confidence: 0.9,
      },
      ctx
    );
    const preview2 = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: draft2.proposal.id, offset: 0 },
      ctx
    );
    const accepted2 = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft2.proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        candidateRevision: preview2.candidateRevision,
      },
      ctx
    );
    const unrelated = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: accepted2.application!.notebookRevision,
        path: 'unrelated.md',
        summary: 'Add unrelated page',
        content: makePage('Unrelated', 'Independent page', fixture.workspaceId),
      },
      ctx
    );

    // Reversal of second-prop.md MUST still succeed because second-prop.md itself was untouched.
    const revReqId = randomUUID();
    const reversed2 = await ops['knowledge.proposal.reverse'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft2.proposal.id,
        requestId: revReqId,
        baseRevision: unrelated.notebookRevision,
        reviewId: accepted2.review.reviewId,
        knowledgePageId: 'second-prop',
        expectedContentDigest: draft2.proposal.contentDigest,
        confirmRemoval: true,
      },
      ctx
    );
    expect(reversed2.application.present).toBe(false);
    // Replay of the reversal returns the same committed result.
    const replayedReverse = await ops['knowledge.proposal.reverse'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: draft2.proposal.id,
        requestId: revReqId,
        baseRevision: unrelated.notebookRevision,
        reviewId: accepted2.review.reviewId,
        knowledgePageId: 'second-prop',
        expectedContentDigest: draft2.proposal.contentDigest,
        confirmRemoval: true,
      },
      ctx
    );
    expect(replayedReverse).toEqual(reversed2);

    const afterRev2 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(afterRev2.pages.map((p) => p.id)).toEqual(['guided', 'launch', 'unrelated']);
  });

  it('A2: requires matching Audit evidence on replay and fails closed with recovery_required before stale-base conflict on receipt miss', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const c1 = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'doc.md',
        summary: 'Create doc',
        content: makePage('Doc', 'v1', fixture.workspaceId),
      },
      ctx
    );

    // Commit update #1 and verify normal replay succeeds.
    const req1 = randomUUID();
    const u1Input = {
      workspaceId: fixture.workspaceId,
      requestId: req1,
      baseRevision: c1.notebookRevision,
      changes: [{ path: 'doc.md', content: makePage('Doc', 'v2', fixture.workspaceId) }],
      summary: 'Update to v2',
    };
    const u1 = await ops['knowledge.notebook.update'](u1Input, ctx);
    expect(await ops['knowledge.notebook.update'](u1Input, ctx)).toEqual(u1);

    // Delete ONLY the two Audit rows for req1 -> replay MUST fail with recovery_required.
    fixture.workspace
      .prepare('DELETE FROM audit_events WHERE workspace_id = ? AND request_id = ?')
      .run(fixture.workspaceId, req1);
    await expect(ops['knowledge.notebook.update'](u1Input, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // Commit update #2, then advance head with update #3, then delete ONLY receipt for update #2.
    const req2 = randomUUID();
    const u2Input = {
      workspaceId: fixture.workspaceId,
      requestId: req2,
      baseRevision: u1.notebookRevision,
      changes: [{ path: 'doc.md', content: makePage('Doc', 'v3', fixture.workspaceId) }],
      summary: 'Update to v3',
    };
    const u2 = await ops['knowledge.notebook.update'](u2Input, ctx);
    const u3 = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: u2.notebookRevision,
        changes: [{ path: 'doc.md', content: makePage('Doc', 'v4', fixture.workspaceId) }],
        summary: 'Update to v4',
      },
      ctx
    );
    expect(u3.outcome).toBe('published');
    fixture.workspace.prepare('DELETE FROM idempotency_requests WHERE request_id = ?').run(req2);

    // Repeating req2 against stale baseRevision MUST report recovery_required (NOT 409 conflict).
    await expect(ops['knowledge.notebook.update'](u2Input, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // Accepted proposal.decide replay MUST also fail closed if its admission Audit row is deleted.
    const afterU3 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const docPage = afterU3.pages.find((p) => p.id === 'doc')!;
    const docUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'doc',
      },
      docPage.contentDigest
    );
    const propBytes = makePage('Checked', 'Body', fixture.workspaceId, 'accepted').replace(
      'sources: []',
      `sources: ${JSON.stringify([{ resource: docUri }])}`
    );
    const drafted = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: u3.notebookRevision,
        knowledgePageId: 'checked',
        canonicalPageBytes: propBytes,
        contentDigest: digestOf(propBytes),
        sourceReferences: [docUri],
        rationale: 'Verify decision audit proof.',
        confidence: 0.9,
      },
      ctx
    );
    const preview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: drafted.proposal.id, offset: 0 },
      ctx
    );
    const decideReqId = randomUUID();
    const decideInput = {
      workspaceId: fixture.workspaceId,
      proposalId: drafted.proposal.id,
      requestId: decideReqId,
      decision: 'accepted' as const,
      candidateRevision: preview.candidateRevision,
    };
    const decided = await ops['knowledge.proposal.decide'](decideInput, ctx);
    expect(await ops['knowledge.proposal.decide'](decideInput, ctx)).toEqual(decided);
    fixture.workspace
      .prepare(
        `DELETE FROM audit_events WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.notebook.admit'`
      )
      .run(fixture.workspaceId, decideReqId);
    await expect(ops['knowledge.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
  });

  it('a crash between Git objects and SQL commit never blocks retry for a person draft or maintenance run, and a changed retry gets idempotency_key_conflict', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const launchText = makePage('Launch', 'Base', fixture.workspaceId);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'launch.md',
        summary: 'Add launch',
        content: launchText,
      },
      ctx
    );
    const afterLaunch = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const launchPage = afterLaunch.pages.find((p) => p.id === 'launch')!;
    const launchUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      launchPage.contentDigest
    );
    const draftReqId = randomUUID();
    const proposalId = knowledgeProposalId(
      { kind: 'workspace', workspaceId: fixture.workspaceId },
      nb0.knowledgeBaseId,
      ctx.actorRef,
      draftReqId
    );

    // 1. Direct knowledge.proposal.draft: simulate an orphan ref + crash right before SQL commit.
    const repoPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'knowledge',
      'notebook.git'
    );
    const nb = new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: created.notebookRevision,
    });
    const stalePage = makePage(
      'Stale',
      'Crashed prior attempt text',
      fixture.workspaceId,
      'accepted'
    );
    const staleRev = await nb.prepareAsync({
      baseRevision: created.notebookRevision,
      changes: { 'candidate.md': stalePage },
      metadata: {
        summary: 'Prior interrupted draft',
        changeRequest: { requestId: draftReqId, inputDigest: digestOf('prior') },
        producer: ctx.actorRef,
        authority: { kind: 'proposal', proposalId },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await nb.syncProposalRefAsync({
      proposalId,
      versionNumber: 1,
      proposedRevision: staleRev,
    });

    const newPage = makePage(
      'Candidate',
      'New draft text',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const draftInput = {
      workspaceId: fixture.workspaceId,
      requestId: draftReqId,
      baseRevision: created.notebookRevision,
      knowledgePageId: 'candidate',
      canonicalPageBytes: newPage,
      contentDigest: digestOf(newPage),
      sourceReferences: [launchUri],
      rationale: 'Retry draft after interrupted prior attempt.',
      confidence: 0.85,
    };

    const origWrite = CoreStorageClient.prototype.write;
    let failedDirectOnce = false;
    const directSpy = vi.spyOn(CoreStorageClient.prototype, 'write').mockImplementation(function (
      this: CoreStorageClient,
      target,
      op,
      payload,
      options
    ) {
      if (!failedDirectOnce && op.op === workspaceNotebookStorageOperations.ops.draftProposal.op) {
        failedDirectOnce = true;
        return Promise.reject(new Error('Simulated crash before SQL commit'));
      }
      return origWrite.call(this, target, op, payload, options);
    });
    await expect(ops['knowledge.proposal.draft'](draftInput, ctx)).rejects.toMatchObject({
      status: 503,
    });
    directSpy.mockRestore();
    expect(failedDirectOnce).toBe(true);

    // Retry with the SAME requestId succeeds cleanly, creating ONE Proposal with the retried text.
    const retried = await ops['knowledge.proposal.draft'](draftInput, ctx);
    expect(retried.proposal.id).toBe(proposalId);
    const preview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId, path: 'candidate.md', offset: 0 },
      ctx
    );
    expect(preview.after).toContain('New draft text');
    expect(preview.after).not.toContain('Crashed prior attempt text');
    expect(
      fixture.workspace
        .prepare('SELECT COUNT(*) AS count FROM notebook_proposals WHERE proposal_id = ?')
        .get(proposalId)
    ).toEqual({ count: 1 });

    // Retry with the SAME requestId and DIFFERENT text gets 409 idempotency_key_conflict.
    const mutatedPage = makePage(
      'Candidate',
      'Different text on same key',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    await expect(
      ops['knowledge.proposal.draft'](
        {
          ...draftInput,
          canonicalPageBytes: mutatedPage,
          contentDigest: digestOf(mutatedPage),
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

    // 2. Maintenance run (proposeMaintainedNotebook): crash after Git prepare before SQL commit,
    //    followed by a retry after a clock tick (so Core stamps a new generated.at timestamp and
    //    different Git bytes/SHA) succeeds cleanly with one Proposal, and a changed retry conflicts.
    const maintReqId = randomUUID();
    const maintPage = makePage(
      'Maintained',
      'Maintenance synthesis.',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const maintInput = {
      workspaceId: fixture.workspaceId,
      requestId: maintReqId,
      baseRevision: created.notebookRevision,
      summary: 'Maintenance proposal',
      changes: { 'maintained.md': maintPage },
      context: ctx,
    };
    let failedMaintOnce = false;
    const maintSpy = vi.spyOn(CoreStorageClient.prototype, 'write').mockImplementation(function (
      this: CoreStorageClient,
      target,
      op,
      payload,
      options
    ) {
      if (!failedMaintOnce && op.op === workspaceNotebookStorageOperations.ops.draftProposal.op) {
        failedMaintOnce = true;
        return Promise.reject(new Error('Simulated maintenance crash before SQL commit'));
      }
      return origWrite.call(this, target, op, payload, options);
    });
    await expect(proposeMaintainedNotebook(fixture.dataRoot, maintInput)).rejects.toThrow(
      /Simulated maintenance crash/
    );
    maintSpy.mockRestore();
    expect(failedMaintOnce).toBe(true);

    // Advance past the crashed attempt's millisecond so Core's generated.at stamp differs on retry.
    const crashedAt = Date.now();
    while (Date.now() === crashedAt) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const maintRetried = await proposeMaintainedNotebook(fixture.dataRoot, maintInput);
    expect(
      fixture.workspace
        .prepare('SELECT COUNT(*) AS count FROM notebook_proposals WHERE proposal_id = ?')
        .get(maintRetried.proposalId)
    ).toEqual({ count: 1 });
    // Exact repeat replays the committed Proposal cleanly.
    expect(await proposeMaintainedNotebook(fixture.dataRoot, maintInput)).toEqual(maintRetried);
    // Changed maintenance content under the same requestId refuses with idempotency_key_conflict.
    await expect(
      proposeMaintainedNotebook(fixture.dataRoot, {
        ...maintInput,
        changes: {
          'maintained.md': makePage(
            'Maintained',
            'Changed maintenance text.',
            fixture.workspaceId,
            'accepted'
          ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`),
        },
      })
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
  });

  it('distinct actors share a requestId without Proposal collision, and reversing with the same requestId as accept writes reversed without decision_id collision', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);

    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'launch.md',
        summary: 'Add launch',
        content: makePage('Launch', 'Base', fixture.workspaceId),
      },
      ownerCtx
    );
    const afterLaunch = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const launchPage = afterLaunch.pages.find((p) => p.id === 'launch')!;
    const launchUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      launchPage.contentDigest
    );
    const sharedDraftReqId = randomUUID();
    const ownerPage = makePage('OwnerNote', 'By owner.', fixture.workspaceId, 'accepted').replace(
      'sources: []',
      `sources: ${JSON.stringify([{ resource: launchUri }])}`
    );
    const memberPage = makePage(
      'MemberNote',
      'By member.',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);

    // K6: two distinct actors drafting with the exact same requestId get two distinct Proposals.
    const ownerDraft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: sharedDraftReqId,
        baseRevision: created.notebookRevision,
        knowledgePageId: 'owner-note',
        canonicalPageBytes: ownerPage,
        contentDigest: digestOf(ownerPage),
        sourceReferences: [launchUri],
        rationale: 'Owner draft.',
        confidence: 0.9,
      },
      ownerCtx
    );
    const memberDraft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: sharedDraftReqId,
        baseRevision: created.notebookRevision,
        knowledgePageId: 'member-note',
        canonicalPageBytes: memberPage,
        contentDigest: digestOf(memberPage),
        sourceReferences: [launchUri],
        rationale: 'Member draft.',
        confidence: 0.9,
      },
      memberCtx
    );
    expect(ownerDraft.proposal.id).not.toBe(memberDraft.proposal.id);

    // Accept with sharedDecisionReqId, then reverse with the same requestId.
    const preview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: ownerDraft.proposal.id, offset: 0 },
      ownerCtx
    );
    const sharedDecisionReqId = randomUUID();
    const accepted = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: ownerDraft.proposal.id,
        requestId: sharedDecisionReqId,
        decision: 'accepted',
        candidateRevision: preview.candidateRevision,
      },
      ownerCtx
    );
    expect(accepted.review.decision).toBe('accepted');

    const reverseInput = {
      workspaceId: fixture.workspaceId,
      proposalId: ownerDraft.proposal.id,
      requestId: sharedDecisionReqId,
      baseRevision: accepted.application!.notebookRevision,
      reviewId: accepted.review.reviewId,
      knowledgePageId: 'owner-note',
      expectedContentDigest: ownerDraft.proposal.contentDigest,
      confirmRemoval: true as const,
    };
    const reversed = await ops['knowledge.proposal.reverse'](reverseInput, ownerCtx);
    expect(reversed.application.present).toBe(false);
    // Exact replay of reverse returns the exact same reversal.
    expect(await ops['knowledge.proposal.reverse'](reverseInput, ownerCtx)).toEqual(reversed);
    // Decisions table holds BOTH accepted and reversed rows with distinct decision_ids.
    const decisionRows = fixture.workspace
      .prepare(
        'SELECT decision_id, decision FROM notebook_decisions WHERE proposal_id = ? ORDER BY rowid'
      )
      .all(ownerDraft.proposal.id) as Array<{ decision_id: string; decision: string }>;
    expect(decisionRows.map((row) => row.decision)).toEqual(['accepted', 'reversed']);
    expect(decisionRows[0]!.decision_id).not.toBe(decisionRows[1]!.decision_id);
    // A second reversal under a fresh requestId is refused with 409 conflict.
    await expect(
      ops['knowledge.proposal.reverse'](
        {
          ...reverseInput,
          requestId: randomUUID(),
          baseRevision: reversed.application.notebookRevision,
        },
        ownerCtx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });

  it.each([
    'knowledge.source.register',
    'knowledge.notebook.create',
    'knowledge.proposal.draft',
  ] as const)(
    'A4: %s changes no file while its Workspace is frozen, and is done only after that',
    async (change) => {
      const ownerId = allocateEntityId('usr');
      const fixture = createStorageFixture([ownerId]);
      fixtures.push(fixture);
      const ops = createKnowledgeOperationImplementations({
        dataRoot: fixture.dataRoot,
        reviewRequiredPageIds: () => [],
      });
      const ctx = makeContext(fixture.workspaceId, ownerId);
      const { workspaceId } = fixture;
      const empty = await ops['knowledge.notebook.list']({ workspaceId }, ctx);
      const source = makePage('Source', 'Body', workspaceId);
      const { notebookRevision } = await ops['knowledge.notebook.create'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: empty.notebookRevision,
          path: 'source.md',
          summary: 'Add the source',
          content: source,
        },
        ctx
      );
      const afterSource = await ops['knowledge.notebook.list']({ workspaceId }, ctx);
      const sourcePage = afterSource.pages.find((p) => p.id === 'source')!;
      const sourceUri = formatReferenceUri(
        { scopeId: `page/workspace/${workspaceId}/${empty.knowledgeBaseId}`, objectId: 'source' },
        sourcePage.contentDigest
      );
      // A freeze closes the database clean, which an open handle of the fixture prevents.
      fixture.workspace.close();
      const home = join(fixture.dataRoot, 'workspaces', workspaceId);
      const files = () =>
        Object.fromEntries(
          readdirSync(home, { recursive: true, withFileTypes: true })
            .map((entry) => ({ entry, path: join(entry.parentPath, entry.name) }))
            .map(({ entry, path }) => [
              path,
              entry.isFile() ? digestOf(readFileSync(path).toString('base64')) : 'directory',
            ])
        );
      const command = { workspaceId, requestId: randomUUID() };
      const proposed = makePage('Proposed', 'Body', workspaceId, 'accepted').replace(
        'sources: []',
        `sources: ${JSON.stringify([{ resource: sourceUri }])}`
      );
      const start = {
        'knowledge.source.register': () =>
          ops['knowledge.source.register'](
            { ...command, kind: 'document', title: 'Source', content: 'Text' },
            ctx
          ),
        'knowledge.notebook.create': () =>
          ops['knowledge.notebook.create'](
            {
              ...command,
              baseRevision: notebookRevision,
              path: 'waited.md',
              summary: 'Add a page',
              content: makePage('Waited', 'Body', workspaceId),
            },
            ctx
          ),
        'knowledge.proposal.draft': () =>
          ops['knowledge.proposal.draft'](
            {
              ...command,
              baseRevision: notebookRevision,
              knowledgePageId: 'proposed',
              canonicalPageBytes: proposed,
              contentDigest: digestOf(proposed),
              sourceReferences: [sourceUri],
              rationale: 'Drafted during a freeze.',
              confidence: 0.5,
            },
            ctx
          ),
      }[change];

      const order: string[] = [];
      let done: Promise<unknown> | undefined;
      const client = getCoreStorageClient(fixture.dataRoot);
      await client.withWorkspaceFreeze(workspaceId, async () => {
        const found = files();
        done = Promise.resolve(start()).finally(() => order.push('the change'));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(files()).toEqual(found);
        order.push('the freeze');
      });
      await done;
      expect(order).toEqual(['the freeze', 'the change']);
      if (change === 'knowledge.source.register')
        expect(
          Object.keys(files()).some((path) => path.includes(join('knowledge', 'raw', 'sources')))
        ).toBe(true);
      const attention = createKnowledgeReviewAttentionSource(fixture.dataRoot);
      expect(await attention({ workspaceId, context: ctx })).toHaveLength(
        change === 'knowledge.proposal.draft' ? 1 : 0
      );
      const { pages } = await ops['knowledge.notebook.list']({ workspaceId }, ctx);
      expect(pages.map(({ path }) => path)).toEqual(
        change === 'knowledge.notebook.create' ? ['source.md', 'waited.md'] : ['source.md']
      );
    }
  );

  it('keeps a deferred Proposal in attention as deferred, isolates damaged Proposals to Workspace administrators without fabricated fields, and tolerates backward clocks on decisions', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const attention = createKnowledgeReviewAttentionSource(fixture.dataRoot);
    const ctx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const launchText = makePage('Launch', 'Base', fixture.workspaceId);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'launch.md',
        summary: 'Add launch',
        content: launchText,
      },
      ctx
    );
    const afterLaunch = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const launchPage = afterLaunch.pages.find((p) => p.id === 'launch')!;
    const launchUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'launch',
      },
      launchPage.contentDigest
    );
    const healthyBytes = makePage(
      'HealthyTarget',
      'Healthy body',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const damagedBytes = makePage(
      'DamagedTarget',
      'Damaged body',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const sqlDamagedBytes = makePage(
      'SqlDamagedTarget',
      'SQL damaged body',
      fixture.workspaceId,
      'accepted'
    ).replace('sources: []', `sources: ${JSON.stringify([{ resource: launchUri }])}`);
    const healthyDraft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'healthy-target',
        canonicalPageBytes: healthyBytes,
        contentDigest: digestOf(healthyBytes),
        sourceReferences: [launchUri],
        rationale: 'Healthy proposal.',
        confidence: 0.9,
      },
      ctx
    );
    const damagedDraft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'damaged-target',
        canonicalPageBytes: damagedBytes,
        contentDigest: digestOf(damagedBytes),
        sourceReferences: [launchUri],
        rationale: 'Damaged proposal.',
        confidence: 0.9,
      },
      ctx
    );
    const sqlDamagedDraft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'sql-damaged-target',
        canonicalPageBytes: sqlDamagedBytes,
        contentDigest: digestOf(sqlDamagedBytes),
        sourceReferences: [launchUri],
        rationale: 'SQL damaged proposal.',
        confidence: 0.9,
      },
      ctx
    );
    const healthyPreview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: healthyDraft.proposal.id, offset: 0 },
      ctx
    );

    // Deferring keeps the Proposal visible in attention with status 'deferred'.
    await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: healthyDraft.proposal.id,
        requestId: randomUUID(),
        decision: 'deferred',
        candidateRevision: healthyPreview.candidateRevision,
      },
      ctx
    );

    // Corrupt the second Proposal's proposed_revision to a nonexistent commit, and corrupt the
    // third Proposal's actor_json so SQLite decoding flags it in damagedProposalIds.
    const propUpdateTriggerSql = (
      fixture.workspace
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'notebook_proposals_no_update'"
        )
        .get() as { sql: string }
    ).sql;
    fixture.workspace.exec('DROP TRIGGER notebook_proposals_no_update');
    fixture.workspace
      .prepare('UPDATE notebook_proposals SET proposed_revision = ? WHERE proposal_id = ?')
      .run('f'.repeat(64), damagedDraft.proposal.id);
    fixture.workspace
      .prepare('UPDATE notebook_proposals SET actor_json = ? WHERE proposal_id = ?')
      .run('{}', sqlDamagedDraft.proposal.id);
    fixture.workspace.exec(propUpdateTriggerSql);

    const ownerRows = await attention({ workspaceId: fixture.workspaceId, context: ctx });
    const healthyRow = ownerRows.find(
      (r) => r.id === `knowledge-proposal:${healthyDraft.proposal.id}`
    );
    const damagedRow = ownerRows.find(
      (r) => r.id === `knowledge-proposal:${damagedDraft.proposal.id}`
    );
    const sqlDamagedRow = ownerRows.find(
      (r) => r.id === `knowledge-proposal:${sqlDamagedDraft.proposal.id}`
    );
    expect(healthyRow?.source).toMatchObject({ type: 'knowledge', status: 'deferred' });
    expect(damagedRow?.source).toEqual({
      type: 'knowledge',
      ownerScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
      knowledgeProposalId: damagedDraft.proposal.id,
      workspaceId: fixture.workspaceId,
      status: 'recovery_required',
    });
    expect(damagedRow?.actions).toEqual([]);
    expect(sqlDamagedRow?.source).toEqual({
      type: 'knowledge',
      ownerScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
      knowledgeProposalId: sqlDamagedDraft.proposal.id,
      workspaceId: fixture.workspaceId,
      status: 'recovery_required',
    });
    expect(sqlDamagedRow?.createdAt).toBeUndefined();
    expect(sqlDamagedRow?.actions).toEqual([]);

    // A regular Workspace member who does not administer the Workspace sees only healthy Proposals
    // and learns nothing about damaged Proposals.
    const memberRows = await attention({ workspaceId: fixture.workspaceId, context: memberCtx });
    expect(memberRows.map((r) => r.id)).toEqual([`knowledge-proposal:${healthyDraft.proposal.id}`]);

    // The healthy deferred Proposal can still be accepted cleanly despite the damaged siblings.
    const accepted = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: healthyDraft.proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        candidateRevision: healthyPreview.candidateRevision,
      },
      ctx
    );
    expect(accepted.review.decision).toBe('accepted');

    // Reversing the accepted Proposal still reads as reversed even when the host clock steps back
    // so deferred (:05) > accepted (:03) > reversed (:01).
    const reversed = await ops['knowledge.proposal.reverse'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: healthyDraft.proposal.id,
        requestId: randomUUID(),
        baseRevision: accepted.application!.notebookRevision,
        reviewId: accepted.review.reviewId,
        knowledgePageId: 'healthy-target',
        expectedContentDigest: accepted.review.contentDigest,
        confirmRemoval: true,
      },
      ctx
    );
    expect(reversed.application.present).toBe(false);
    const decUpdateTriggerSql = (
      fixture.workspace
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'notebook_decisions_no_update'"
        )
        .get() as { sql: string }
    ).sql;
    fixture.workspace.exec('DROP TRIGGER notebook_decisions_no_update');
    fixture.workspace
      .prepare(
        "UPDATE notebook_decisions SET decided_at = ? WHERE proposal_id = ? AND decision = 'deferred'"
      )
      .run('2026-12-25T10:00:05.000Z', healthyDraft.proposal.id);
    fixture.workspace
      .prepare(
        "UPDATE notebook_decisions SET decided_at = ? WHERE proposal_id = ? AND decision = 'accepted'"
      )
      .run('2026-12-25T10:00:03.000Z', healthyDraft.proposal.id);
    fixture.workspace
      .prepare(
        "UPDATE notebook_decisions SET decided_at = ? WHERE proposal_id = ? AND decision = 'reversed'"
      )
      .run('2026-12-25T10:00:01.000Z', healthyDraft.proposal.id);
    fixture.workspace.exec(decUpdateTriggerSql);
    fixture.workspace
      .prepare('UPDATE audit_events SET created_at = ? WHERE request_id = ?')
      .run('2026-12-25T10:00:03.000Z', accepted.review.requestId);
    const readBack = await getCoreStorageClient(fixture.dataRoot).read(
      {
        dbKey: `workspace:${fixture.workspaceId}`,
        dbPath: join(
          fixture.dataRoot,
          'workspaces',
          fixture.workspaceId,
          'db',
          `ws_${fixture.workspaceId}.gen_1.sqlite`
        ),
        scope: 'workspace',
        generation: 1,
      },
      workspaceNotebookStorageOperations.ops.read,
      { workspaceId: fixture.workspaceId, caller: ctx.caller, proposalId: healthyDraft.proposal.id }
    );
    expect(readBack.proposal?.status).toBe('reversed');
    expect(readBack.proposal?.decisions.map((d) => d.decision)).toEqual([
      'deferred',
      'accepted',
      'reversed',
    ]);

    // A damaged Audit row on an old accepted Proposal leaves notebook pages readable while flagging
    // that Proposal for recovery.
    fixture.workspace
      .prepare(
        `DELETE FROM audit_events WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.proposal.decide'`
      )
      .run(fixture.workspaceId, accepted.review.requestId);
    const listedPages = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(listedPages.pages.some((p) => p.id === 'launch')).toBe(true);
    await expect(
      ops['knowledge.proposal.read'](
        { workspaceId: fixture.workspaceId, proposalId: healthyDraft.proposal.id, offset: 0 },
        ctx
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });
    const ownerAfterOldAuditLoss = await attention({
      workspaceId: fixture.workspaceId,
      context: ctx,
    });
    expect(
      ownerAfterOldAuditLoss.find((r) => r.id === `knowledge-proposal:${healthyDraft.proposal.id}`)
        ?.source
    ).toEqual({
      type: 'knowledge',
      ownerScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
      knowledgeProposalId: healthyDraft.proposal.id,
      workspaceId: fixture.workspaceId,
      status: 'recovery_required',
    });

    // SQLite CHECK constraints use case-sensitive GLOB for usr_ actors and sha256: digests.
    expect(() =>
      fixture.workspace
        .prepare(
          `INSERT INTO notebook_suppressions
             (suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
              source_references_json, actor_id, request_id, reason, created_at, schema_version)
           VALUES (?, ?, 'bad-actor', 'mask', ?, ?, '[]', 'usrXabc', ?, 'reason', ?, 1)`
        )
        .run(
          'ksup_00000000-0000-5000-8000-000000000001',
          nb0.knowledgeBaseId,
          created.notebookRevision,
          `sha256:${'a'.repeat(64)}`,
          randomUUID(),
          '2026-12-25T10:00:00.000Z'
        )
    ).toThrow(/CHECK constraint/);
    expect(() =>
      fixture.workspace
        .prepare(
          `INSERT INTO notebook_suppressions
             (suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
              source_references_json, actor_id, request_id, reason, created_at, schema_version)
           VALUES (?, ?, 'bad-upper', 'mask', ?, ?, '[]', 'USR_abc', ?, 'reason', ?, 1)`
        )
        .run(
          'ksup_00000000-0000-5000-8000-000000000002',
          nb0.knowledgeBaseId,
          created.notebookRevision,
          `sha256:${'a'.repeat(64)}`,
          randomUUID(),
          '2026-12-25T10:00:00.000Z'
        )
    ).toThrow(/CHECK constraint/);
    expect(() =>
      fixture.workspace
        .prepare(
          `INSERT INTO notebook_suppressions
             (suppression_id, knowledge_base_id, page_id, kind, last_revision, page_digest,
              source_references_json, actor_id, request_id, reason, created_at, schema_version)
           VALUES (?, ?, 'bad-digest', 'mask', ?, ?, '[]', ?, ?, 'reason', ?, 1)`
        )
        .run(
          'ksup_00000000-0000-5000-8000-000000000003',
          nb0.knowledgeBaseId,
          created.notebookRevision,
          `SHA256:${'a'.repeat(64)}`,
          ownerId,
          randomUUID(),
          '2026-12-25T10:00:00.000Z'
        )
    ).toThrow(/CHECK constraint/);
  });

  it('A5 + CoreModule.search: searches Knowledge pages off-Main with Policy/lineage filtering', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    initializeSearchPolicy(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);
    const search = searchWorkspaceKnowledge(fixture.dataRoot);

    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const closedThread = await createThread(
      {
        dataRoot: fixture.dataRoot,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        caller: ownerCtx.caller,
      },
      {
        id: allocateEntityId('th'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Search thread',
        preview: 'Search thread',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      }
    );
    const privateSource = await ops['knowledge.source.register'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Private heron dossier',
        content: 'Sensitive heron note',
        originatingThreadId: closedThread.id,
      },
      ownerCtx
    );
    const afterSrc = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    let rev = afterSrc.notebookRevision;
    const publicPage = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: rev,
        path: 'marsh.md',
        summary: 'Add marsh notes',
        content: makePage(
          'Marsh Guide',
          'A blue heron visits the northern reedbed.',
          fixture.workspaceId
        ),
      },
      ownerCtx
    );
    rev = publicPage.notebookRevision;
    const privateRef = `source:${privateSource.source.id}@${privateSource.source.contentDigest}`;
    const privateDerived = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: rev,
        path: 'private-heron.md',
        summary: 'Add page backed by private source',
        content: makePage(
          'Private Heron',
          'Private heron sighting details.',
          fixture.workspaceId
        ).replace('sources: []', `sources: ${JSON.stringify([{ resource: privateRef }])}`),
      },
      ownerCtx
    );
    rev = privateDerived.notebookRevision;
    expect(nb0.knowledgeBaseId).toMatch(/^kb_/);

    // Run Knowledge search under loaded membership authority snapshots for owner and member.
    const authoritySnapshot = (ctx: AdmittedOperationContext) => {
      const userId = ctx.actorRef.id;
      const sessionId = ctx.actor.kind === 'session' ? ctx.actor.sessionId : '';
      return {
        snapshots: [
          {
            dataRoot: fixture.dataRoot,
            workspaceId: fixture.workspaceId,
            generation: 1,
            members: [ownerId, memberId].map((id) => ({
              workspace_id: fixture.workspaceId,
              user_id: id,
              status: 'active' as const,
              invitation_id: null,
              joined_at: '2026-12-22T00:00:00.000Z',
              removed_at: null,
              revision: 1,
              created_at: '2026-12-22T00:00:00.000Z',
              updated_at: '2026-12-22T00:00:00.000Z',
            })),
            invitations: [],
          },
        ],
        authority: {
          dataRoot: fixture.dataRoot,
          mode: 'workspace' as const,
          targetWorkspaceId: fixture.workspaceId,
          workspaces: {
            [fixture.workspaceId]: {
              workspaceId: fixture.workspaceId,
              ownerUserId: ownerId,
              status: 'active' as const,
              lifecycleState: 'active' as const,
              generation: 1,
              deleteAfter: 0 as const,
              revision: 1,
            },
          },
          workspacesComplete: true,
          actor: { kind: 'session' as const, userId, sessionId },
          presentedSession: {
            userId,
            expiresAt: Date.now() + 60_000,
          },
          users: {
            [ownerId]: { active: true, kind: 'human' },
            [memberId]: { active: true, kind: 'human' },
          },
          tokensById: {},
        },
      };
    };

    const ownerHits = await runInAdmission(
      fixture.dataRoot,
      fixture.workspaceId,
      async () => authoritySnapshot(ownerCtx),
      () => search({ workspaceId: fixture.workspaceId, query: 'heron', context: ownerCtx })
    );
    expect(ownerHits.items.map((r) => `${r.kind}:${r.id}`).sort()).toEqual([
      'knowledge:marsh',
      'knowledge:private-heron',
    ]);

    // A Policy that closes the Thread to the member later also closes the page that came from it.
    const threadIds = [closedThread.id];
    const closed = { threadIds, restrictedThreadIds: threadIds, workspaceIds: [] };
    const closedCtx = { ...memberCtx, caller: { ...memberCtx.caller, closed } };
    const memberHits = await runInAdmission(
      fixture.dataRoot,
      fixture.workspaceId,
      async () => authoritySnapshot(memberCtx),
      () => search({ workspaceId: fixture.workspaceId, query: 'heron', context: closedCtx })
    );
    expect(memberHits.items.map((r) => `${r.kind}:${r.id}`)).toEqual(['knowledge:marsh']);

    const outsiderId = allocateEntityId('usr');
    const outsiderCtx = makeContext(fixture.workspaceId, outsiderId);
    const outsiderHits = await runInAdmission(
      fixture.dataRoot,
      fixture.workspaceId,
      async () => {
        const base = authoritySnapshot(outsiderCtx);
        return {
          ...base,
          authority: {
            ...base.authority,
            users: {
              ...base.authority.users,
              [outsiderId]: { active: true, kind: 'human' },
            },
          },
        };
      },
      () => search({ workspaceId: fixture.workspaceId, query: 'heron', context: outsiderCtx })
    );
    expect(outsiderHits.items).toEqual([]);
  });

  it('R2-A1: keeps Workspace admission until an aborted cold file-worker mutation finishes and isolates replacement worker tasks', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    // Initialize Notebook, then close direct SQLite handle and stop the idle file worker so the write cold-starts.
    await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    fixture.workspace.close();
    await shutdownFileWorker();

    const controller = new AbortController();
    const originalPost = Worker.prototype.postMessage;
    let sawWriteAtomic = false;
    const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      value: unknown,
      ...rest: unknown[]
    ) {
      (originalPost as (...args: unknown[]) => unknown).apply(this, [value, ...rest]);
      if (
        !sawWriteAtomic &&
        value &&
        typeof value === 'object' &&
        (value as { kind?: unknown }).kind === 'write-atomic'
      ) {
        sawWriteAtomic = true;
        controller.abort();
      }
    });

    try {
      await expect(
        ops['knowledge.source.register'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            kind: 'document',
            title: 'Cold worker abort probe',
            content: 'Raw bytes that must settle before freeze enters',
          },
          { ...ctx, signal: controller.signal }
        )
      ).rejects.toMatchObject({ code: 'recovery_required' });
    } finally {
      spy.mockRestore();
    }
    expect(sawWriteAtomic).toBe(true);

    // Immediately take a real Workspace freeze: neither directories nor original file bytes may appear or change during the freeze callback.
    const rawSourcesDir = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'knowledge',
      'raw',
      'sources'
    );
    const snapshotRawSources = () =>
      existsSync(rawSourcesDir)
        ? Object.fromEntries(
            readdirSync(rawSourcesDir, { recursive: true, withFileTypes: true })
              .map((entry) => ({ entry, path: join(entry.parentPath, entry.name) }))
              .map(({ entry, path }): [string, string] => [
                path,
                entry.isFile() ? digestOf(readFileSync(path).toString('base64')) : 'directory',
              ])
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          )
        : {};
    const client = getCoreStorageClient(fixture.dataRoot);
    await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
      const atStart = snapshotRawSources();
      await fileWorkerExists(rawSourcesDir);
      // Full negative-invariant window after a file-worker round-trip confirms no straggling write modifies raw source files during the freeze.
      await new Promise((res) => setTimeout(res, 250));
      const atEnd = snapshotRawSources();
      expect(atEnd).toEqual(atStart);
    });

    // Replacement worker isolation: shutting down worker #1 while launching a task on worker #2 never fails worker #2.
    await fileWorkerExists(fixture.dataRoot);
    const shutdownPromise = shutdownFileWorker();
    const replacementExists = await fileWorkerExists(fixture.dataRoot);
    await shutdownPromise;
    expect(replacementExists).toBe(true);
  });

  it('R2-A2: allows distinct Notebook operations and distinct actors to reuse the same requestId without colliding', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);

    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const docCreated = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'doc.md',
        summary: 'Create doc',
        content: makePage('Doc', 'v1', fixture.workspaceId),
      },
      ownerCtx
    );

    const sharedRequestId = randomUUID();
    const updateInput = {
      workspaceId: fixture.workspaceId,
      requestId: sharedRequestId,
      baseRevision: docCreated.notebookRevision,
      changes: [{ path: 'doc.md', content: makePage('Doc', 'v2', fixture.workspaceId) }],
      summary: 'Update doc with shared requestId',
    };
    const updated = await ops['knowledge.notebook.update'](updateInput, ownerCtx);
    expect(await ops['knowledge.notebook.update'](updateInput, ownerCtx)).toEqual(updated);

    // Distinct command (notebook.create) by the SAME actor with the SAME requestId MUST succeed.
    const createInput = {
      workspaceId: fixture.workspaceId,
      requestId: sharedRequestId,
      baseRevision: updated.notebookRevision,
      path: 'other.md',
      summary: 'Create other page with shared requestId',
      content: makePage('Other', 'other v1', fixture.workspaceId),
    };
    const createdOther = await ops['knowledge.notebook.create'](createInput, ownerCtx);
    expect(createdOther.outcome).toBe('published');
    expect(createdOther.changedPageIds).toEqual(['other']);

    // Same command (notebook.update) by a DIFFERENT actor with the SAME requestId MUST succeed.
    const memberUpdateInput = {
      workspaceId: fixture.workspaceId,
      requestId: sharedRequestId,
      baseRevision: createdOther.notebookRevision,
      changes: [{ path: 'other.md', content: makePage('Other', 'other v2', fixture.workspaceId) }],
      summary: 'Member update with shared requestId',
    };
    const memberUpdate = await ops['knowledge.notebook.update'](memberUpdateInput, memberCtx);
    expect(memberUpdate.outcome).toBe('published');
    expect(memberUpdate.notebookRevision).not.toBe(updated.notebookRevision);
    expect(memberUpdate.notebookRevision).not.toBe(createdOther.notebookRevision);
    expect(memberUpdate.changedPageIds).toEqual(['other']);
    const listedAfterMember = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    expect(listedAfterMember.notebookRevision).toBe(memberUpdate.notebookRevision);
    expect(listedAfterMember.pages.find((p) => p.id === 'other')?.content).toContain('other v2');
    expect(listedAfterMember.pages.find((p) => p.id === 'doc')?.content).toContain('v2');

    // Both owner replays and the member replay still return their own exact committed revisions.
    expect(await ops['knowledge.notebook.update'](updateInput, ownerCtx)).toEqual(updated);
    expect(await ops['knowledge.notebook.create'](createInput, ownerCtx)).toEqual(createdOther);
    expect(await ops['knowledge.notebook.update'](memberUpdateInput, memberCtx)).toEqual(
      memberUpdate
    );
  });

  it('R2-A3: answers expired receipts from verified Audit evidence (same input -> original result, changed input -> 409 idempotency_key_conflict) while keeping missing-receipt and incomplete-Audit refusals', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const c1 = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'doc.md',
        summary: 'Create doc',
        content: makePage('Doc', 'v1', fixture.workspaceId),
      },
      ctx
    );

    const reqUpdate = randomUUID();
    const updateInput = {
      workspaceId: fixture.workspaceId,
      requestId: reqUpdate,
      baseRevision: c1.notebookRevision,
      changes: [{ path: 'doc.md', content: makePage('Doc', 'v2', fixture.workspaceId) }],
      summary: 'Update doc to v2',
    };
    const u1 = await ops['knowledge.notebook.update'](updateInput, ctx);

    // Advance head so u1's baseRevision is stale.
    const u2 = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: u1.notebookRevision,
        changes: [{ path: 'doc.md', content: makePage('Doc', 'v3', fixture.workspaceId) }],
        summary: 'Update doc to v3',
      },
      ctx
    );
    expect(u2.outcome).toBe('published');

    ageNotebookRequest(fixture, reqUpdate, 'knowledge.notebook.update');

    // Exact repeat after expiry returns the original published result.
    expect(await ops['knowledge.notebook.update'](updateInput, ctx)).toEqual(u1);

    // Changed page content under the same key after expiry returns 409 idempotency_key_conflict without mutating head.
    await expect(
      ops['knowledge.notebook.update'](
        {
          ...updateInput,
          changes: [{ path: 'doc.md', content: makePage('Doc', 'changed!', fixture.workspaceId) }],
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
    const headAfterConflict = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(headAfterConflict.notebookRevision).toBe(u2.notebookRevision);

    // Deleting one of the two Audits while receipt is expired STILL fails closed with recovery_required.
    fixture.workspace
      .prepare(
        `DELETE FROM audit_events
         WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.notebook.update'`
      )
      .run(fixture.workspaceId, reqUpdate);
    await expect(ops['knowledge.notebook.update'](updateInput, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // Source register with aged receipt: exact repeat returns original source; changed content returns 409 conflict.
    const reqSource = randomUUID();
    const sourceInput = {
      workspaceId: fixture.workspaceId,
      requestId: reqSource,
      kind: 'document' as const,
      title: 'Aged source',
      content: 'Original source text',
    };
    const src = await ops['knowledge.source.register'](sourceInput, ctx);
    ageNotebookRequest(fixture, reqSource, 'knowledge.source.register');
    expect(await ops['knowledge.source.register'](sourceInput, ctx)).toEqual(src);
    await expect(
      ops['knowledge.source.register']({ ...sourceInput, content: 'Different source text' }, ctx)
    ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });
  });

  it('answers a repeated decision about a Proposal after its receipt expired, refuses another decision with the same request id, and asks for recovery when the receipt is lost before its time', async () => {
    const decide = async () => {
      const ownerId = allocateEntityId('usr');
      const fixture = createStorageFixture([ownerId]);
      fixtures.push(fixture);
      const { workspaceId } = fixture;
      const ops = createKnowledgeOperationImplementations({
        dataRoot: fixture.dataRoot,
        reviewRequiredPageIds: () => [],
      });
      const ctx = makeContext(workspaceId, ownerId);
      const create = async (path: string, title: string) => {
        const { notebookRevision } = await ops['knowledge.notebook.list']({ workspaceId }, ctx);
        const content = makePage(title, 'Body', workspaceId);
        return ops['knowledge.notebook.create'](
          {
            workspaceId,
            requestId: randomUUID(),
            baseRevision: notebookRevision,
            path,
            summary: `Create ${title}`,
            content,
          },
          ctx
        );
      };
      await create('doc.md', 'Doc');
      const { knowledgeBaseId, notebookRevision, pages } = await ops['knowledge.notebook.list'](
        { workspaceId },
        ctx
      );
      const source = formatReferenceUri(
        { scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`, objectId: 'doc' },
        pages.find(({ id }) => id === 'doc')!.contentDigest
      );
      const content = makePage('Agreed', 'Body', workspaceId, 'accepted').replace(
        'sources: []',
        `sources: ${JSON.stringify([{ resource: source }])}`
      );
      const { proposal } = await ops['knowledge.proposal.draft'](
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: notebookRevision,
          knowledgePageId: 'agreed',
          canonicalPageBytes: content,
          contentDigest: digestOf(content),
          sourceReferences: [source],
          rationale: 'A page to decide about.',
          confidence: 0.9,
        },
        ctx
      );
      const read = await ops['knowledge.proposal.read'](
        { workspaceId, proposalId: proposal.id, offset: 0 },
        ctx
      );
      const accept = {
        workspaceId,
        proposalId: proposal.id,
        requestId: randomUUID(),
        decision: 'accepted' as const,
        candidateRevision: read.candidateRevision,
      };
      const accepted = await ops['knowledge.proposal.decide'](accept, ctx);
      const later = await create('later.md', 'Later');

      return { fixture, workspaceId, ops, ctx, accept, accepted, later };
    };
    {
      const { fixture, workspaceId, ops, ctx, accept, accepted, later } = await decide();
      const decidedAt = ageNotebookRequest(fixture, accept.requestId, 'knowledge.proposal.decide');
      expect(await ops['knowledge.proposal.decide'](accept, ctx)).toEqual({
        ...accepted,
        review: { ...accepted.review, decidedAt },
      });
      await expect(
        ops['knowledge.proposal.decide']({ ...accept, decision: 'rejected' }, ctx)
      ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_conflict' });

      expect((await ops['knowledge.notebook.list']({ workspaceId }, ctx)).notebookRevision).toBe(
        later.notebookRevision
      );
    }
    // Lose a different, still-live receipt. Its decision and both Audit events remain recent.
    const { fixture, workspaceId, ops, ctx, accept, later } = await decide();
    expect(
      fixture.workspace
        .prepare('DELETE FROM idempotency_requests WHERE request_id = ? AND expires_at > ?')
        .run(accept.requestId, new Date().toISOString()).changes
    ).toBe(1);
    await expect(ops['knowledge.proposal.decide'](accept, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect((await ops['knowledge.notebook.list']({ workspaceId }, ctx)).notebookRevision).toBe(
      later.notebookRevision
    );
  });

  it('R2-A4: refuses replay with recovery_required when completion Audit notebookAdmission disagrees with admission Audit', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const c1 = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: nb0.notebookRevision,
        path: 'doc.md',
        summary: 'Create doc',
        content: makePage('Doc', 'v1', fixture.workspaceId),
      },
      ctx
    );

    const reqId = randomUUID();
    const updateInput = {
      workspaceId: fixture.workspaceId,
      requestId: reqId,
      baseRevision: c1.notebookRevision,
      changes: [{ path: 'doc.md', content: makePage('Doc', 'v2', fixture.workspaceId) }],
      summary: 'Update doc',
    };
    const committed = await ops['knowledge.notebook.update'](updateInput, ctx);
    expect(await ops['knowledge.notebook.update'](updateInput, ctx)).toEqual(committed);

    // Tamper ONLY with inputDigest inside notebook_admission_json on the completion Audit row.
    const row = fixture.workspace
      .prepare(
        `SELECT audit_event_id, notebook_admission_json FROM audit_events
         WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.notebook.update'`
      )
      .get(fixture.workspaceId, reqId) as {
      audit_event_id: string;
      notebook_admission_json: string;
    };
    const parsed = JSON.parse(row.notebook_admission_json) as Record<string, unknown>;
    parsed.inputDigest = `sha256:${'f'.repeat(64)}`;
    fixture.workspace
      .prepare('UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?')
      .run(JSON.stringify(parsed), row.audit_event_id);

    await expect(ops['knowledge.notebook.update'](updateInput, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });

    // Same check on accepted proposal.decide completion Audit row.
    const docList = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const docPage = docList.pages.find((p) => p.id === 'doc')!;
    const docUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${nb0.knowledgeBaseId}`,
        objectId: 'doc',
      },
      docPage.contentDigest
    );
    const propBytes = makePage('Agreed', 'Body', fixture.workspaceId, 'accepted').replace(
      'sources: []',
      `sources: ${JSON.stringify([{ resource: docUri }])}`
    );
    const draft = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: committed.notebookRevision,
        knowledgePageId: 'agreed',
        canonicalPageBytes: propBytes,
        contentDigest: digestOf(propBytes),
        sourceReferences: [docUri],
        rationale: 'Verify proposal decide completion evidence.',
        confidence: 0.9,
      },
      ctx
    );
    const preview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: draft.proposal.id, offset: 0 },
      ctx
    );
    const decideReq = randomUUID();
    const decideInput = {
      workspaceId: fixture.workspaceId,
      proposalId: draft.proposal.id,
      requestId: decideReq,
      decision: 'accepted' as const,
      candidateRevision: preview.candidateRevision,
    };
    const decided = await ops['knowledge.proposal.decide'](decideInput, ctx);
    expect(await ops['knowledge.proposal.decide'](decideInput, ctx)).toEqual(decided);

    const decideRow = fixture.workspace
      .prepare(
        `SELECT audit_event_id, notebook_admission_json FROM audit_events
         WHERE workspace_id = ? AND request_id = ? AND action = 'knowledge.proposal.decide'`
      )
      .get(fixture.workspaceId, decideReq) as {
      audit_event_id: string;
      notebook_admission_json: string;
    };
    const decideParsed = JSON.parse(decideRow.notebook_admission_json) as Record<string, unknown>;
    decideParsed.inputDigest = `sha256:${'e'.repeat(64)}`;
    fixture.workspace
      .prepare('UPDATE audit_events SET notebook_admission_json = ? WHERE audit_event_id = ?')
      .run(JSON.stringify(decideParsed), decideRow.audit_event_id);

    await expect(ops['knowledge.proposal.decide'](decideInput, ctx)).rejects.toMatchObject({
      code: 'recovery_required',
    });
  });

  it('R2-B1: fails closed on an unparseable Knowledge page during search and isolates damaged Workspaces at app.search boundary', async () => {
    const ownerId = allocateEntityId('usr');
    const damaged = createStorageFixture([ownerId]);
    fixtures.push(damaged);
    const healthyWorkspaceId = addWorkspace(damaged, [ownerId]);
    initializeSearchPolicy(damaged);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: damaged.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(damaged.workspaceId, ownerId);

    const nb0 = await ops['knowledge.notebook.list']({ workspaceId: damaged.workspaceId }, ctx);
    // Inject a malformed Markdown page directly into Git and advance head to simulate damaged page storage.
    const repoPath = join(
      damaged.dataRoot,
      'workspaces',
      damaged.workspaceId,
      'knowledge',
      'notebook.git'
    );
    const notebook = new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: nb0.notebookRevision,
    });
    const brokenRev = await notebook.prepareAsync({
      baseRevision: nb0.notebookRevision,
      changes: {
        'broken.md': '---\ntitle: [unterminated\n---\nSecret unparseable needle-broken-page text\n',
      },
      metadata: {
        summary: 'Damaged page fixture',
        changeRequest: { requestId: randomUUID(), inputDigest: digestOf('broken') },
        producer: ctx.actorRef,
        authority: { kind: 'direct', instructionReference: 'test:broken' },
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    await notebook.syncPublishedRefAsync(brokenRev);
    damaged.workspace
      .prepare('UPDATE notebook_heads SET notebook_commit = ? WHERE knowledge_base_id = ?')
      .run(brokenRev, nb0.knowledgeBaseId);

    // Direct Knowledge search MUST fail closed with recovery_required instead of returning unfiltered raw content.
    const search = searchWorkspaceKnowledge(damaged.dataRoot);
    const authoritySnapshot = {
      snapshots: [
        {
          dataRoot: damaged.dataRoot,
          workspaceId: damaged.workspaceId,
          generation: 1,
          members: [
            {
              workspace_id: damaged.workspaceId,
              user_id: ownerId,
              status: 'active' as const,
              invitation_id: null,
              joined_at: '2026-12-22T00:00:00.000Z',
              removed_at: null,
              revision: 1,
              created_at: '2026-12-22T00:00:00.000Z',
              updated_at: '2026-12-22T00:00:00.000Z',
            },
          ],
          invitations: [],
        },
      ],
      authority: {
        dataRoot: damaged.dataRoot,
        mode: 'workspace' as const,
        targetWorkspaceId: damaged.workspaceId,
        workspaces: {
          [damaged.workspaceId]: {
            workspaceId: damaged.workspaceId,
            ownerUserId: ownerId,
            status: 'active' as const,
            lifecycleState: 'active' as const,
            generation: 1,
            deleteAfter: 0 as const,
            revision: 1,
          },
        },
        workspacesComplete: true,
        actor: {
          kind: 'session' as const,
          userId: ownerId,
          sessionId: ctx.actor.kind === 'session' ? ctx.actor.sessionId : '',
        },
        presentedSession: {
          userId: ownerId,
          expiresAt: Date.now() + 60_000,
        },
        users: {
          [ownerId]: { active: true, kind: 'human' },
        },
        tokensById: {},
      },
    };

    await expect(
      runInAdmission(
        damaged.dataRoot,
        damaged.workspaceId,
        async () => authoritySnapshot,
        () =>
          search({ workspaceId: damaged.workspaceId, query: 'needle-broken-page', context: ctx })
      )
    ).rejects.toMatchObject({ status: 503, code: 'recovery_required' });

    // Seed a healthy sibling Workspace in the same Data Root so app.search must isolate the damaged Workspace and still return healthy matches.
    const healthyDb = new Database(
      workspaceGenerationPath(
        join(damaged.dataRoot, 'workspaces', healthyWorkspaceId),
        healthyWorkspaceId,
        1
      )
    );
    try {
      controlStoreFor(healthyDb).write((tx) =>
        ensureInitialPolicyRevisionInTx(tx, {
          kind: 'workspace',
          workspaceId: healthyWorkspaceId,
        })
      );
    } finally {
      healthyDb.close();
    }
    const healthyCtx = makeContext(healthyWorkspaceId, ownerId);
    const healthyInit = await ops['knowledge.notebook.list'](
      { workspaceId: healthyWorkspaceId },
      healthyCtx
    );
    await ops['knowledge.notebook.create'](
      {
        workspaceId: healthyWorkspaceId,
        requestId: randomUUID(),
        baseRevision: healthyInit.notebookRevision,
        path: 'healthy-match.md',
        summary: 'Add healthy match page',
        content: makePage(
          'Healthy Match',
          'Healthy page containing needle-broken-page text.',
          healthyWorkspaceId
        ),
      },
      healthyCtx
    );

    const combinedAuthoritySnapshot = {
      snapshots: [
        ...authoritySnapshot.snapshots,
        {
          dataRoot: damaged.dataRoot,
          workspaceId: healthyWorkspaceId,
          generation: 1,
          members: [
            {
              workspace_id: healthyWorkspaceId,
              user_id: ownerId,
              status: 'active' as const,
              invitation_id: null,
              joined_at: '2026-12-22T00:00:00.000Z',
              removed_at: null,
              revision: 1,
              created_at: '2026-12-22T00:00:00.000Z',
              updated_at: '2026-12-22T00:00:00.000Z',
            },
          ],
          invitations: [],
        },
      ],
      authority: {
        ...authoritySnapshot.authority,
        mode: 'all' as const,
        targetWorkspaceId: undefined,
        workspaces: {
          ...authoritySnapshot.authority.workspaces,
          [healthyWorkspaceId]: {
            workspaceId: healthyWorkspaceId,
            ownerUserId: ownerId,
            status: 'active' as const,
            lifecycleState: 'active' as const,
            generation: 1,
            deleteAfter: 0 as const,
            revision: 1,
          },
        },
      },
    };

    // Through app.search, the damaged Workspace fails at the Workspace boundary with zero leaked results while the healthy Workspace still returns its hit.
    const appSearch = createAppSearchOperation([search]);
    const searchCtx: AdmittedOperationContext = {
      ...ctx,
      scope: {
        kind: 'authorized-workspace-set',
        workspaceIds: [damaged.workspaceId, healthyWorkspaceId],
      },
    };
    const result = await runInAdmission(
      damaged.dataRoot,
      undefined,
      async () => combinedAuthoritySnapshot,
      () => appSearch['app.search']({ query: 'needle-broken-page' }, searchCtx)
    );
    expect(result.items).toEqual([
      {
        kind: 'knowledge',
        id: 'healthy-match',
        title: 'Healthy Match',
        workspaceId: healthyWorkspaceId,
      },
    ]);
  });

  it('keeps one-pass app.search exact across two readers, withdrawal, multi-page damage, and cancellation', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    initializeSearchPolicy(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);
    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );

    const ownerHist = workspaceHistory(fixture.dataRoot, fixture.workspaceId, ownerCtx.caller);
    const privateThread = await openThread(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      userId: ownerId,
      visibility: 'private',
      name: 'Private Search Source',
    });
    const sharedThread = await openThread(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      userId: ownerId,
      visibility: 'workspace',
      name: 'Shared Search Source',
    });
    const privMsg = await appendThreadMessage(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      threadId: privateThread.id,
      text: 'Private source note.',
    });
    const sharedMsg = await appendThreadMessage(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      threadId: sharedThread.id,
      text: 'Shared source note.',
    });

    const repoPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'knowledge',
      'notebook.git'
    );
    const makeSourcePage = (title: string, body: string, sourceRef: string) =>
      makePage(title, body, fixture.workspaceId).replace(
        'sources: []',
        `sources: ${JSON.stringify([{ resource: sourceRef }])}`
      );
    const publish = (baseRevision: string, changes: Record<string, string | null>) => {
      const nb = new KnowledgeNotebook({
        repositoryPath: repoPath,
        selectedRevision: baseRevision,
      });
      const rev = nb.prepareAndPublishSync({
        baseRevision,
        changes,
        metadata: {
          summary: 'Seed search access test',
          changeRequest: { requestId: randomUUID(), inputDigest: digestOf(randomUUID()) },
          producer: ownerCtx.actorRef,
          authority: { kind: 'direct', instructionReference: 'test:search-access' },
          sourceReferences: [],
          externallyInfluenced: false,
        },
      });
      fixture.workspace
        .prepare('UPDATE notebook_heads SET notebook_commit = ? WHERE knowledge_base_id = ?')
        .run(rev, nb0.knowledgeBaseId);
      return rev;
    };

    // 60 private-source pages (page-000..page-059) followed by 50 shared-source pages (page-060..page-109).
    const initialPages: Record<string, string> = {};
    for (let i = 0; i < 110; i++) {
      const id = `page-${String(i).padStart(3, '0')}`;
      initialPages[`${id}.md`] = makeSourcePage(
        `Lantern ${i}`,
        `Common lantern word on page ${i}.`,
        i < 60 ? `item:${privMsg.itemId}` : `item:${sharedMsg.itemId}`
      );
    }
    const rev1 = publish(nb0.notebookRevision, initialPages);

    const makeSnapshot = (actorUserId: string, sessionId: string) => ({
      snapshots: [
        {
          dataRoot: fixture.dataRoot,
          workspaceId: fixture.workspaceId,
          generation: 1,
          members: [ownerId, memberId].map((userId) => ({
            workspace_id: fixture.workspaceId,
            user_id: userId,
            status: 'active' as const,
            invitation_id: null,
            joined_at: '2026-12-22T00:00:00.000Z',
            removed_at: null,
            revision: 1,
            created_at: '2026-12-22T00:00:00.000Z',
            updated_at: '2026-12-22T00:00:00.000Z',
          })),
          invitations: [],
        },
      ],
      authority: {
        dataRoot: fixture.dataRoot,
        mode: 'workspace' as const,
        targetWorkspaceId: fixture.workspaceId,
        workspaces: {
          [fixture.workspaceId]: {
            workspaceId: fixture.workspaceId,
            ownerUserId: ownerId,
            status: 'active' as const,
            lifecycleState: 'active' as const,
            generation: 1,
            deleteAfter: 0 as const,
            revision: 1,
          },
        },
        workspacesComplete: true,
        actor: { kind: 'session' as const, userId: actorUserId, sessionId },
        presentedSession: { userId: actorUserId, expiresAt: Date.now() + 60_000 },
        users: {
          [ownerId]: { active: true, kind: 'human' as const },
          [memberId]: { active: true, kind: 'human' as const },
        },
        tokensById: {},
      },
    });

    const search = searchWorkspaceKnowledge(fixture.dataRoot);
    const appSearch = createAppSearchOperation([search]);
    const runSearch = (ctx: AdmittedOperationContext, userId: string) =>
      runInAdmission(
        fixture.dataRoot,
        fixture.workspaceId,
        async () =>
          makeSnapshot(userId, ctx.actor.kind === 'session' ? (ctx.actor.sessionId ?? '') : ''),
        () =>
          appSearch['app.search'](
            { query: 'lantern' },
            {
              ...ctx,
              scope: { kind: 'authorized-workspace-set', workspaceIds: [fixture.workspaceId] },
            }
          )
      );
    const runDirectSearch = (ctx: AdmittedOperationContext, userId: string) =>
      runInAdmission(
        fixture.dataRoot,
        fixture.workspaceId,
        async () =>
          makeSnapshot(userId, ctx.actor.kind === 'session' ? (ctx.actor.sessionId ?? '') : ''),
        () => search({ workspaceId: fixture.workspaceId, query: 'lantern', context: ctx })
      );

    // Owner sees first 50 pages + truncated: true; member sees exact 50 shared pages with truncated omitted.
    const ownerRes = await runSearch(ownerCtx, ownerId);
    expect(ownerRes.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `page-${String(i).padStart(3, '0')}`)
    );
    expect(ownerRes.truncated).toBe(true);

    const memberRes = await runSearch(memberCtx, memberId);
    expect(memberRes.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `page-${String(i + 60).padStart(3, '0')}`)
    );
    expect(memberRes.truncated).toBeUndefined();

    // Withdrawing one shared page immediately removes it from the member's next search.
    const rev2 = publish(rev1, { 'page-060.md': null });
    const afterWithdraw = await runSearch(memberCtx, memberId);
    expect(afterWithdraw.items).toHaveLength(49);
    expect(afterWithdraw.items.map(({ id }) => id)).not.toContain('page-060');

    // A cancelled request aborts cleanly without reporting recovery_required.
    const cancelled = new AbortController();
    cancelled.abort(new Error('search-cancelled'));
    await expect(runSearch({ ...ownerCtx, signal: cancelled.signal }, ownerId)).rejects.toThrow(
      'search-cancelled'
    );

    // Adding one unparseable page alongside many healthy matching pages fails closed on the source and withholds the damaged Workspace in app.search.
    publish(rev2, {
      'page-999-broken.md': '---\ntitle: [unterminated\n---\nUnparseable lantern body\n',
    });
    await expect(runDirectSearch(ownerCtx, ownerId)).rejects.toMatchObject({
      status: 503,
      code: 'recovery_required',
    });
    expect((await runSearch(ownerCtx, ownerId)).items).toEqual([]);
  });

  it('search checks the same pages for every word with distinct registered Source pointers', async () => {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    initializeSearchPolicy(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ownerCtx = makeContext(fixture.workspaceId, ownerId);
    const memberCtx = makeContext(fixture.workspaceId, memberId);
    const ownerScope = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };

    const ownerHist = workspaceHistory(fixture.dataRoot, fixture.workspaceId, ownerCtx.caller);
    const privateThread = await openThread(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      userId: ownerId,
      visibility: 'private',
      name: 'Private registered source thread',
    });
    const sharedThread = await openThread(ownerHist, {
      actor: ownerCtx.actorRef,
      authentication: null,
      requestId: randomUUID(),
      userId: ownerId,
      visibility: 'workspace',
      name: 'Shared registered source thread',
    });

    const nb0 = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ownerCtx
    );
    const repoPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'knowledge',
      'notebook.git'
    );
    const notebook = new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: nb0.notebookRevision,
    });
    const scopeSchemaText = notebook.readScopeSchema(nb0.notebookRevision);
    const now = '2026-12-01T00:00:00.000Z';

    const changes: Record<string, string> = {};
    const sourcePointers: Record<string, string> = {};
    let firstPrivateSourceId = '';
    for (let i = 0; i < 130; i++) {
      const isPrivate = i < 120;
      const sourceId = allocateEntityId('ks');
      if (i === 0) firstPrivateSourceId = sourceId;
      const raw = `Registered source content ${i}`;
      const contentDigest = digestOf(raw);
      const threadId = isPrivate ? privateThread.id : sharedThread.id;
      sourcePointers[sourceId] = serializeSourcePointer({
        ownerScope,
        knowledgeBaseId: nb0.knowledgeBaseId,
        scopeSchemaText,
        source: {
          id: sourceId,
          kind: 'transcript',
          title: `Source ${i}`,
          uri: null,
          contentDigest,
          originatingThreadId: threadId,
          originatingTurnId: null,
          originatingFileId: null,
          capturedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        fields: {
          uri: null,
          capturedAt: now,
          originatingThreadId: threadId,
          originatingTurnId: null,
          originatingFileId: null,
          contentRef: KnowledgeContentReferenceSchema.parse({
            knowledgeBaseId: nb0.knowledgeBaseId,
            contentDigest,
            range: null,
            availability: 'available',
            locator: { ownerScope, mount: 'managed', path: `sources/${sourceId}.txt` },
          }),
          byteLength: Buffer.byteLength(raw, 'utf8'),
          mediaType: 'text/plain',
          sourceKind: 'transcript',
          captureChannel: 'knowledge.source.register',
        },
      });
      const id = `src-page-${String(i).padStart(3, '0')}`;
      const marker = isPrivate ? 'obsidian vaultnote' : 'shared beacon vaultnote';
      changes[`${id}.md`] = makePage(
        `Registered Page ${i}`,
        `Entry ${i} carrying ${marker}.`,
        fixture.workspaceId
      ).replace(
        'sources: []',
        `sources: ${JSON.stringify([{ resource: `source:${sourceId}@${contentDigest}` }])}`
      );
    }

    const rev1 = notebook.prepareAndPublishSync({
      baseRevision: nb0.notebookRevision,
      changes,
      sourcePointers,
      metadata: {
        summary: 'Seed 120 private + 10 shared distinct registered source pages',
        changeRequest: { requestId: randomUUID(), inputDigest: digestOf(randomUUID()) },
        producer: { kind: 'user', id: ownerId },
        authority: { kind: 'direct', instructionReference: 'test:distinct-sources' },
        sourceReferences: [],
      },
    });
    fixture.workspace
      .prepare('UPDATE notebook_heads SET notebook_commit = ? WHERE knowledge_base_id = ?')
      .run(rev1, nb0.knowledgeBaseId);

    const makeSnapshot = (actorUserId: string, sessionId: string) => ({
      snapshots: [
        {
          dataRoot: fixture.dataRoot,
          workspaceId: fixture.workspaceId,
          generation: 1,
          members: [ownerId, memberId].map((id) => ({
            workspace_id: fixture.workspaceId,
            user_id: id,
            status: 'active' as const,
            invitation_id: null,
            joined_at: '2026-12-22T00:00:00.000Z',
            removed_at: null,
            revision: 1,
            created_at: '2026-12-22T00:00:00.000Z',
            updated_at: '2026-12-22T00:00:00.000Z',
          })),
          invitations: [],
        },
      ],
      authority: {
        dataRoot: fixture.dataRoot,
        mode: 'workspace' as const,
        targetWorkspaceId: fixture.workspaceId,
        workspaces: {
          [fixture.workspaceId]: {
            workspaceId: fixture.workspaceId,
            ownerUserId: ownerId,
            status: 'active' as const,
            lifecycleState: 'active' as const,
            generation: 1,
            deleteAfter: 0 as const,
            revision: 1,
          },
        },
        workspacesComplete: true,
        actor: { kind: 'session' as const, userId: actorUserId, sessionId },
        presentedSession: { userId: actorUserId, expiresAt: Date.now() + 60_000 },
        users: {
          [ownerId]: { active: true, kind: 'human' },
          [memberId]: { active: true, kind: 'human' },
        },
        tokensById: {},
      },
    });

    const search = searchWorkspaceKnowledge(fixture.dataRoot);
    const runQuery = (ctx: AdmittedOperationContext, userId: string, query: string) =>
      runInAdmission(
        fixture.dataRoot,
        fixture.workspaceId,
        async () =>
          makeSnapshot(userId, ctx.actor.kind === 'session' ? (ctx.actor.sessionId ?? '') : ''),
        () => search({ workspaceId: fixture.workspaceId, query, context: ctx })
      );

    // Search checks the same pages for every word before filtering by match.
    const identity = {
      ownerScope,
      knowledgeBaseId: nb0.knowledgeBaseId,
      scopeSchemaText,
    };
    const absentRows = await fileWorkerSearchKnowledgePages({
      repoPath,
      revision: rev1,
      query: 'nonexistent-quasar-term',
      identity,
    });
    const presentRows = await fileWorkerSearchKnowledgePages({
      repoPath,
      revision: rev1,
      query: 'obsidian',
      identity,
    });
    expect(absentRows).toHaveLength(130);
    expect(presentRows).toHaveLength(130);
    expect(absentRows.map(({ id, origins }) => ({ id, origins }))).toEqual(
      presentRows.map(({ id, origins }) => ({ id, origins }))
    );
    expect(absentRows.filter(({ matched }) => matched)).toHaveLength(0);
    expect(presentRows.filter(({ matched }) => matched)).toHaveLength(120);

    expect(await runQuery(memberCtx, memberId, 'nonexistent-quasar-term')).toEqual({ items: [] });
    expect(await runQuery(memberCtx, memberId, 'obsidian')).toEqual({ items: [] });
    const ownerPriv = await runQuery(ownerCtx, ownerId, 'obsidian');
    expect(ownerPriv.items).toHaveLength(50);
    expect(ownerPriv.truncated).toBe(true);
    const memberMixed = await runQuery(memberCtx, memberId, 'vaultnote');
    expect(memberMixed.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `src-page-${String(i + 120).padStart(3, '0')}`)
    );
    expect(memberMixed.truncated).toBeUndefined();

    // Access rights are checked live on every search.
    const closedSharedCtx: AdmittedOperationContext = {
      ...memberCtx,
      caller: {
        kind: 'user',
        userId: memberId,
        isDeploymentAdministrator: false,
        closed: {
          threadIds: [sharedThread.id],
          restrictedThreadIds: [sharedThread.id],
          workspaceIds: [],
        },
      },
    };
    expect(await runQuery(closedSharedCtx, memberId, 'vaultnote')).toEqual({ items: [] });

    // Aborting a search cancels cleanly without reporting recovery_required.
    const cancelled = new AbortController();
    cancelled.abort(new Error('registered-source-search-cancelled'));
    await expect(
      runQuery({ ...memberCtx, signal: cancelled.signal }, memberId, 'obsidian')
    ).rejects.toThrow('registered-source-search-cancelled');

    // A damaged registered Source pointer fails closed consistently across queries.
    const objects = await notebook.objectsAsync(rev1);
    const targetBlob = objects[`@sources/${firstPrivateSourceId}.md`]!;
    unlinkSync(join(repoPath, 'objects', targetBlob.slice(0, 2), targetBlob.slice(2)));
    await expect(runQuery(ownerCtx, ownerId, 'obsidian')).rejects.toMatchObject({
      status: 503,
      code: 'recovery_required',
    });
    await expect(runQuery(memberCtx, memberId, 'nonexistent-quasar-term')).rejects.toMatchObject({
      status: 503,
      code: 'recovery_required',
    });
  });

  it('lists nested notebook pages with the digest and the updated time of each', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);
    const listed0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const content = makePage('Nested', 'Body nested', fixture.workspaceId);
    await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: listed0.notebookRevision,
        path: 'guides/nested.md',
        summary: 'Add nested page',
        content,
      },
      ctx
    );
    const listed = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const parsedListed = parseOkfDocument({
      path: 'guides/nested.md',
      content: listed.pages[0]!.content,
    });
    expect(parsedListed.ok).toBe(true);
    const generatedAt = parsedListed.ok ? extractOkfGenerated(parsedListed.document)?.at : null;
    expect(generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(generatedAt).not.toBe('2026-12-01T00:00:00.000Z');
    expect(listed.pages).toEqual([
      expect.objectContaining({
        id: 'guides/nested',
        path: 'guides/nested.md',
        content: expect.stringContaining('Body nested'),
        contentDigest: digestOf(listed.pages[0]!.content),
        updatedAt: generatedAt,
      }),
    ]);
    expect(listed.pages[0]!.content).toContain(`by: human:${ownerId}`);
    // Wait until wall clock advances past the page's generated.at and verify a subsequent list keeps the stored page time.
    const generatedMs = Date.parse(generatedAt!);
    while (Date.now() <= generatedMs) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const listedAgain = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(listedAgain.pages[0]!.updatedAt).toBe(generatedAt);
  });

  it('refuses a notebook page that cannot be read, and stores nothing', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const ctx = makeContext(fixture.workspaceId, ownerId);
    const listed0 = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    await expect(
      ops['knowledge.notebook.create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          baseRevision: listed0.notebookRevision,
          path: 'broken.md',
          summary: 'Add a broken page',
          content: 'No section heading',
        },
        ctx
      )
    ).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const listed = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    expect(listed.pages).toEqual([]);
    expect(listed.notebookRevision).toBe(listed0.notebookRevision);
  });

  it('uses the partial admission index for head and prior-admission queries across all three notebook baselines', () => {
    const baselines = [
      { name: 'user', path: '../../drizzle/user/0000_baseline.sql', workspaceId: null },
      {
        name: 'workspace',
        path: '../../drizzle/workspace/0000_baseline.sql',
        workspaceId: allocateEntityId('ws'),
      },
      {
        name: 'server-knowledge',
        path: '../../drizzle/services/server-knowledge/0000_baseline.sql',
        workspaceId: null,
      },
    ] as const;

    const rev = 'a'.repeat(64);
    const resource = `knowledge-notebook:${rev}`;
    for (const baseline of baselines) {
      const db = new Database(':memory:');
      try {
        const sql = readFileSync(fileURLToPath(new URL(baseline.path, import.meta.url)), 'utf8');
        for (const stmt of sql.split('--> statement-breakpoint')) {
          const trimmed = stmt.trim();
          if (trimmed) db.exec(trimmed);
        }
        const headPlan = (
          baseline.workspaceId === null
            ? db
                .prepare(`EXPLAIN QUERY PLAN ${NOTEBOOK_ADMISSION_AUDIT_QUERIES.headNullWorkspace}`)
                .all(rev, resource)
            : db
                .prepare(`EXPLAIN QUERY PLAN ${NOTEBOOK_ADMISSION_AUDIT_QUERIES.headWorkspace}`)
                .all(baseline.workspaceId, rev, resource)
        ) as Array<{ readonly detail: string }>;
        const priorPlan = (
          baseline.workspaceId === null
            ? db
                .prepare(
                  `EXPLAIN QUERY PLAN ${NOTEBOOK_ADMISSION_AUDIT_QUERIES.priorNullWorkspace}`
                )
                .all()
            : db
                .prepare(`EXPLAIN QUERY PLAN ${NOTEBOOK_ADMISSION_AUDIT_QUERIES.priorWorkspace}`)
                .all(baseline.workspaceId)
        ) as Array<{ readonly detail: string }>;

        for (const [label, plan] of [
          ['head', headPlan],
          ['prior', priorPlan],
        ] as const) {
          const details = plan.map((row) => row.detail).join(' | ');
          expect(details, `${baseline.name} ${label}`).toContain(
            'USING INDEX audit_events_notebook_admit_candidate_idx'
          );
          expect(details, `${baseline.name} ${label}`).not.toContain('SCAN audit_events');
          expect(details, `${baseline.name} ${label}`).not.toContain('audit_events_workspace_idx');
        }
      } finally {
        db.close();
      }
    }
  });
});
