import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId, formatReferenceUri } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import {
  assertValidMaskReason,
  computeSuppressionImpact,
  decidingHumanActor,
  indexActiveSuppressions,
  navigationLinksSuppressedPage,
  paginateNotebookMasks,
  SUPPRESSION_QUOTED_TEXT_NOTICE,
  stripSuppressedNavigationLinks,
} from '../knowledge/notebook-suppressions.js';
import {
  decideServerProposal,
  findServerNotebookPages,
  listServerNotebookMasksAsync,
  maskServerNotebookPageAsync,
  proposeMaintainedServerNotebook,
  readServerNotebookRevision,
  readServerProposal,
  restoreServerNotebookPagesAsync,
  unmaskServerNotebookPagesAsync,
} from '../knowledge/server-knowledge-service.js';
import {
  createUserMemoryOperationImplementations,
  draftUserMemoryProposalAsync,
  forgetUserMemoryPageDirectAsync,
  publishMaintainedMemory,
} from '../knowledge/user-memory-service.js';
import {
  createKnowledgeOperationImplementations,
  createKnowledgeReviewAttentionSource,
  listWorkspaceNotebookMasksAsync,
  maskWorkspaceNotebookPageAsync,
  unmaskWorkspaceNotebookPagesAsync,
} from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { userDbPath } from './fs-layout.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';

function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function makeWorkspacePage(
  workspaceId: string,
  title: string,
  body: string,
  sources: readonly string[] = []
): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(sources.map((resource) => ({ resource })))}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeUserPage(
  userId: string,
  title: string,
  body: string,
  sources: readonly string[] = []
): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(sources.map((resource) => ({ resource })))}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'user', userId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "confidential"',
    'x-openkit-freshness: "unknown"',
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeServerPage(title: string, body: string, sources: readonly string[] = []): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(sources.map((resource) => ({ resource })))}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    'x-openkit-scope: {"kind":"server"}',
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "accepted"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function makeHumanContext(
  userId: string,
  scope: AdmittedOperationContext['scope'],
  isDeploymentAdministrator = false
): AdmittedOperationContext {
  const actor: Actor = { kind: 'local', userId };
  const actorRef: ActorRef = { kind: 'user', id: userId };
  return {
    kind: 'public',
    actor,
    actorRef,
    caller: { kind: 'user', userId, isDeploymentAdministrator },
    modelRole: null,
    scope,
    delivery: 'human',
    signal: new AbortController().signal,
  };
}

function openWorkspaceHarness() {
  const ownerId = allocateEntityId('usr');
  const fixture = createStorageFixture([ownerId]);
  fixtures.push(fixture);
  const ops = createKnowledgeOperationImplementations({
    dataRoot: fixture.dataRoot,
    reviewRequiredPageIds: () => [],
  });
  const ctx = makeHumanContext(ownerId, { kind: 'workspace', workspaceId: fixture.workspaceId });
  const maskWithConfirm = async (
    pageId: string,
    baseRevision: string,
    reason: string,
    requestId = randomUUID()
  ) => {
    let confirmationDigest = '';
    try {
      await maskWorkspaceNotebookPageAsync(
        fixture.dataRoot,
        { workspaceId: fixture.workspaceId, requestId: randomUUID(), pageId, baseRevision, reason },
        ctx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({ status: 409, code: 'cascade_confirmation_required' });
      confirmationDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }
    const masked = await maskWorkspaceNotebookPageAsync(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        requestId,
        pageId,
        baseRevision,
        reason,
        confirmationDigest,
      },
      ctx
    );
    return { masked, confirmationDigest, requestId };
  };
  return { ownerId, fixture, ops, ctx, maskWithConfirm };
}

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  await shutdownFileWorker();
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

describe('notebook-suppressions single gateway', () => {
  it('strips suppressed links from index.md and log.md, resets empty root index, and validates mask reasons', () => {
    const rootIndex = [
      '---',
      'okf_version: "0.3"',
      'title: "Team Notebook"',
      '---',
      '# Notebook',
      '',
      '- [Secret](secret.md) — private note',
      '',
    ].join('\n');
    const log = [
      '# Log',
      '',
      '- Added [Secret](secret.md) and kept [Open](open.md)',
      '- Touched [Open](open.md)',
      '',
    ].join('\n');

    expect(navigationLinksSuppressedPage('index.md', rootIndex, new Set(['secret']))).toBe(true);
    expect(navigationLinksSuppressedPage('log.md', log, new Set(['secret']))).toBe(true);
    expect(navigationLinksSuppressedPage('log.md', log, new Set(['other']))).toBe(false);

    const stripped = stripSuppressedNavigationLinks(
      { 'index.md': rootIndex, 'log.md': log },
      new Set(['secret'])
    );
    expect(stripped.overviewEntriesRemoved).toBe(1);
    expect(stripped.logEntriesRemoved).toBe(1);
    expect(stripped.changed['index.md']).toBe(
      '---\nokf_version: "0.3"\ntitle: "Team Notebook"\n---\n# Notebook\n'
    );
    expect(stripped.changed['log.md']).toBe('# Log\n\n- Touched [Open](open.md)\n');

    expect(() => assertValidMaskReason('   ')).toThrow(OperationError);
    expect(() => assertValidMaskReason('x'.repeat(2049))).toThrow(OperationError);
    const syntheticCredential = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_');
    expect(() => assertValidMaskReason(`Contains token ${syntheticCredential}`)).toThrow(
      OperationError
    );
    expect(assertValidMaskReason('Removed outdated compliance statement.')).toBe(
      'Removed outdated compliance statement.'
    );

    const impact = computeSuppressionImpact({
      action: 'knowledge.notebook.mask',
      pageId: 'secret',
      lastRevision: 'a'.repeat(64),
      pageDigest: `sha256:${'b'.repeat(64)}`,
      files: {
        'index.md': rootIndex,
        'log.md': log,
        'open.md': makeWorkspacePage(
          'ws_01a29bf6-0000-7000-8000-000000000001',
          'Open',
          'See [Secret](secret.md).'
        ),
      },
      pageScopeId: 'page/workspace/ws_01a29bf6-0000-7000-8000-000000000001/kb_1',
    });
    expect(impact.affected).toEqual({
      citingPageIds: ['open'],
      overviewEntriesRemoved: 1,
      logEntriesRemoved: 1,
    });
    expect(impact.notice).toBe(SUPPRESSION_QUOTED_TEXT_NOTICE);
    expect(impact.confirmationDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('distinguishes masks from forgets, honors precomputed contentDigest, and blocks navigation links in blocksWrite', () => {
    const sharedSource = `source:ks_${'1'.repeat(64)}@sha256:${'2'.repeat(64)}`;
    const hiddenDigest = digestOf('hidden-bytes');
    const record = {
      suppressionId: allocateEntityId('ksup'),
      knowledgeBaseId: allocateEntityId('kb'),
      pageId: 'hidden',
      kind: 'mask' as const,
      lastRevision: 'a'.repeat(64),
      pageDigest: hiddenDigest,
      sourceReferences: [sharedSource],
      actorId: allocateEntityId('usr'),
      requestId: randomUUID(),
      reason: 'Superseded policy.',
      createdAt: '2026-12-25T00:00:00.000Z',
      liftedAt: null,
      liftedBy: null,
      liftedRequestId: null,
    };

    const wsMask = indexActiveSuppressions('workspace', [record]);
    expect(wsMask.hidesPage('hidden')).toBe(true);
    expect(wsMask.hidesPage('sibling', undefined, [sharedSource])).toBe(false);
    expect(wsMask.blocksWrite('hidden.md', 'other')).toBe(true);
    expect(wsMask.blocksWrite('copy.md', 'hidden-bytes')).toBe(true);
    expect(wsMask.blocksWrite('index.md', '# Notebook\n\n- [Hidden](hidden.md)\n')).toBe(true);
    expect(wsMask.blocksWrite('index.md', '# Notebook\n\n- [Open](open.md)\n')).toBe(false);
    expect(wsMask.blocksWrite('sibling.md', 'fresh', [sharedSource])).toBe(false);
    expect(wsMask.requiresPersonForSourceRefs([sharedSource])).toBe(true);

    const userForget = indexActiveSuppressions('user', [
      { ...record, kind: 'forget', reason: null },
    ]);
    expect(userForget.hidesPage('hidden')).toBe(true);
    expect(userForget.hidesPage('sibling', undefined, [sharedSource])).toBe(true);
    expect(userForget.hidesPage('copy', undefined, [], hiddenDigest)).toBe(true);
    expect(userForget.blocksWrite('sibling.md', 'fresh', [sharedSource])).toBe(true);
    expect(userForget.blocksWrite('index.md', '# Notebook\n\n- [Hidden](hidden.md)\n')).toBe(true);
    expect(userForget.requiresPersonForSourceRefs([sharedSource])).toBe(false);
  });

  it('refuses non-user actorRef in decidingHumanActor even when caller is a user', () => {
    const userId = allocateEntityId('usr');
    const humanCtx = makeHumanContext(userId, { kind: 'server' }, true);
    expect(decidingHumanActor(humanCtx)).toEqual({ kind: 'user', id: userId });

    const tokenAgentCtx: AdmittedOperationContext = {
      ...humanCtx,
      actorRef: { kind: 'integration', id: 'tok_123', responsibleUserId: userId },
    };
    expect(() => decidingHumanActor(tokenAgentCtx)).toThrow(OperationError);
  });

  it('paginates masks with limit and cursor and refuses mismatched scope or includeLifted cursors', () => {
    const kbId = allocateEntityId('kb');
    const actorId = allocateEntityId('usr');
    const rows = ['a', 'b', 'c'].map((pageId, index) => ({
      suppressionId: `ksup_${String(index + 1)
        .repeat(64)
        .slice(0, 32)}`,
      knowledgeBaseId: kbId,
      pageId,
      kind: 'mask' as const,
      lastRevision: 'a'.repeat(64),
      pageDigest: digestOf(pageId),
      sourceReferences: [],
      actorId,
      requestId: randomUUID(),
      reason: `Reason ${pageId}`,
      createdAt: `2026-12-25T00:00:0${index}.000Z`,
      liftedAt: null,
      liftedBy: null,
      liftedRequestId: null,
    }));

    const first = paginateNotebookMasks(rows, {
      scopeKey: 'server-knowledge',
      includeLifted: false,
      limit: 2,
    });
    expect(first.masks.map((m) => m.pageId)).toEqual(['a', 'b']);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = paginateNotebookMasks(rows, {
      scopeKey: 'server-knowledge',
      includeLifted: false,
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.masks.map((m) => m.pageId)).toEqual(['c']);
    expect(second.nextCursor).toBeNull();

    expect(() =>
      paginateNotebookMasks(rows, {
        scopeKey: 'workspace:other',
        includeLifted: false,
        cursor: first.nextCursor!,
      })
    ).toThrow(OperationError);
    expect(() =>
      paginateNotebookMasks(rows, {
        scopeKey: 'server-knowledge',
        includeLifted: true,
        cursor: first.nextCursor!,
      })
    ).toThrow(OperationError);
  });

  it('masks a Workspace page after confirmation, strips index.md, marks history unavailable, and records neutral Audit', async () => {
    const { fixture, ops, ctx } = openWorkspaceHarness();
    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const createdSecret = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'secret.md',
        summary: 'Add secret',
        content: makeWorkspacePage(fixture.workspaceId, 'Secret Policy', 'Confidential policy.'),
      },
      ctx
    );
    const withIndex = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: createdSecret.notebookRevision,
        changes: [
          {
            path: 'index.md',
            content: '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Secret Policy](secret.md)\n',
          },
          {
            path: 'guide.md',
            content: makeWorkspacePage(fixture.workspaceId, 'Guide', 'See [Secret](secret.md).'),
          },
        ],
        summary: 'Link secret',
      },
      ctx
    );

    let confirmationDigest = '';
    try {
      await maskWorkspaceNotebookPageAsync(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          pageId: 'secret',
          baseRevision: withIndex.notebookRevision,
          reason: 'Contains retracted partner terms.',
        },
        ctx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({
        status: 409,
        code: 'cascade_confirmation_required',
        details: {
          action: 'knowledge.notebook.mask',
          affected: { citingPageIds: ['guide'], overviewEntriesRemoved: 1, logEntriesRemoved: 0 },
          notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
        },
      });
      confirmationDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }

    const maskReqId = randomUUID();
    const masked = await maskWorkspaceNotebookPageAsync(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        requestId: maskReqId,
        pageId: 'secret',
        baseRevision: withIndex.notebookRevision,
        reason: 'Contains retracted partner terms.',
        confirmationDigest,
      },
      ctx
    );
    expect(masked.suppression.suppressionId).toMatch(/^ksup_/);

    const maskAudit = fixture.workspace
      .prepare(
        `SELECT action, resource, resource_revision, summary FROM audit_events WHERE request_id = ? AND action = 'knowledge.notebook.mask'`
      )
      .get(maskReqId);
    expect(maskAudit).toEqual({
      action: 'knowledge.notebook.mask',
      resource: `knowledge-suppression:${masked.suppression.suppressionId}`,
      resource_revision: null,
      summary: 'A Workspace Knowledge page was masked.',
    });

    const listed = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    expect(listed.pages.map((p) => p.id)).toEqual(['guide']);
    const history = await ops['knowledge.notebook.history'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const byRev = new Map(history.revisions.map((r) => [r.revision, r.availability]));
    expect(byRev.get(createdSecret.notebookRevision)).toBe('unavailable');
    expect(byRev.get(withIndex.notebookRevision)).toBe('unavailable');
    await expect(
      ops['knowledge.notebook.diff'](
        {
          workspaceId: fixture.workspaceId,
          baseRevision: init.notebookRevision,
          fromRevision: createdSecret.notebookRevision,
          pageIds: ['secret'],
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 403 });

    // index.md stays editable after masking.
    const indexEdited = await ops['knowledge.notebook.update'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: masked.notebookRevision,
        changes: [
          {
            path: 'index.md',
            content: '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Guide](guide.md)\n',
          },
        ],
        summary: 'Update overview after mask',
      },
      ctx
    );
    expect(indexEdited.outcome).toBe('published');
  });

  it('refuses masking when baseRevision disagrees with current head on the target page', async () => {
    const { fixture, ops, ctx } = openWorkspaceHarness();
    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'secret.md',
        summary: 'Add secret',
        content: makeWorkspacePage(fixture.workspaceId, 'Secret', 'Original.'),
      },
      ctx
    );
    await expect(
      maskWorkspaceNotebookPageAsync(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          pageId: 'secret',
          baseRevision: init.notebookRevision,
          reason: 'Stale base mask.',
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(created.notebookRevision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('hides an open Proposal citing a masked page behind a reject-only attention row and refuses read or accept', async () => {
    const { fixture, ops, ctx, maskWithConfirm } = openWorkspaceHarness();
    const attention = createKnowledgeReviewAttentionSource(fixture.dataRoot);
    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'secret.md',
        summary: 'Add secret',
        content: makeWorkspacePage(fixture.workspaceId, 'Secret Policy', 'Private text.'),
      },
      ctx
    );
    const secretListed = (
      await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx)
    ).pages.find((p) => p.id === 'secret')!;
    const secretUri = formatReferenceUri(
      {
        scopeId: `page/workspace/${fixture.workspaceId}/${init.knowledgeBaseId}`,
        objectId: 'secret',
      },
      secretListed.contentDigest
    );
    const followupBytes = makeWorkspacePage(fixture.workspaceId, 'Followup', 'Built on secret.', [
      secretUri,
    ]);
    const drafted = await ops['knowledge.proposal.draft'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        knowledgePageId: 'followup',
        canonicalPageBytes: followupBytes,
        contentDigest: digestOf(followupBytes),
        sourceReferences: [secretUri],
        rationale: 'Secret rationale that must not leak.',
        confidence: 0.8,
      },
      ctx
    );
    const preview = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: drafted.proposal.id, offset: 0 },
      ctx
    );

    await maskWithConfirm('secret', created.notebookRevision, 'Retracted partner terms.');

    const rows = await attention({ workspaceId: fixture.workspaceId, context: ctx });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actions).toEqual([
      { kind: 'reject_knowledge', label: 'Reject', method: 'POST' },
    ]);
    const serialized = JSON.stringify(rows[0]);
    expect(serialized).not.toContain('Secret Policy');
    expect(serialized).not.toContain('Secret rationale');
    expect(serialized).not.toContain('Retracted partner terms');

    await expect(
      ops['knowledge.proposal.read'](
        { workspaceId: fixture.workspaceId, proposalId: drafted.proposal.id, offset: 0 },
        ctx
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      ops['knowledge.proposal.decide'](
        {
          workspaceId: fixture.workspaceId,
          proposalId: drafted.proposal.id,
          requestId: randomUUID(),
          decision: 'accepted',
          candidateRevision: preview.candidateRevision,
        },
        ctx
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict' },
    });

    const rejected = await ops['knowledge.proposal.decide'](
      {
        workspaceId: fixture.workspaceId,
        proposalId: drafted.proposal.id,
        requestId: randomUUID(),
        decision: 'rejected',
        candidateRevision: preview.candidateRevision,
      },
      ctx
    );
    expect(rejected.review.decision).toBe('rejected');
  });

  it('masks a deleted Workspace page from history without advancing head and repeats identically after receipt expiry', async () => {
    const { fixture, ops, ctx, maskWithConfirm } = openWorkspaceHarness();
    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const created = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'obsolete.md',
        summary: 'Add obsolete',
        content: makeWorkspacePage(fixture.workspaceId, 'Obsolete', 'Old note.'),
      },
      ctx
    );
    const obsolete = (
      await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx)
    ).pages.find((p) => p.id === 'obsolete')!;
    const deleted = await ops['knowledge.notebook.delete'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: created.notebookRevision,
        path: 'obsolete.md',
        expectedContentDigest: obsolete.contentDigest,
        confirmRemoval: true,
        summary: 'Delete obsolete',
      },
      ctx
    );

    const { masked, confirmationDigest, requestId } = await maskWithConfirm(
      'obsolete',
      deleted.notebookRevision,
      'Hide historical obsolete page.'
    );
    expect(masked.suppression.pageId).toBe('obsolete');
    expect(masked.notebookRevision).toBe(deleted.notebookRevision);

    // Advance HEAD after the history-only mask AND expire the idempotency receipt.
    const later = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: deleted.notebookRevision,
        path: 'newer.md',
        summary: 'Advance head after history mask',
        content: makeWorkspacePage(fixture.workspaceId, 'Newer', 'Later page.'),
      },
      ctx
    );
    expect(later.notebookRevision).not.toBe(deleted.notebookRevision);
    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(requestId);

    // Repeating the same history-only mask after receipt expiry returns the original revision, not the newer head.
    const replayed = await maskWorkspaceNotebookPageAsync(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        requestId,
        pageId: 'obsolete',
        baseRevision: deleted.notebookRevision,
        reason: 'Hide historical obsolete page.',
        confirmationDigest,
      },
      ctx
    );
    expect(replayed.notebookRevision).toBe(deleted.notebookRevision);
    expect(replayed.suppression.suppressionId).toBe(masked.suppression.suppressionId);
  });

  it('refuses restoring while masked, then bulk unmasks and restores the exact Workspace page text', async () => {
    const { fixture, ops, ctx, maskWithConfirm } = openWorkspaceHarness();
    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const c1 = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'alpha.md',
        summary: 'Add alpha',
        content: makeWorkspacePage(fixture.workspaceId, 'Alpha', 'Exact alpha text.'),
      },
      ctx
    );
    const c2 = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: c1.notebookRevision,
        path: 'beta.md',
        summary: 'Add beta',
        content: makeWorkspacePage(fixture.workspaceId, 'Beta', 'Exact beta text.'),
      },
      ctx
    );
    const beforeMaskAlpha = (
      await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx)
    ).pages.find((p) => p.id === 'alpha')!;
    expect(beforeMaskAlpha.content).toContain('Exact alpha text.');

    const m1 = await maskWithConfirm('alpha', c2.notebookRevision, 'Hide alpha');
    const m2 = await maskWithConfirm('beta', m1.masked.notebookRevision, 'Hide beta');

    await expect(
      ops['knowledge.notebook.restore'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          baseRevision: m2.masked.notebookRevision,
          fromRevision: m1.masked.suppression.lastRevision,
          pageIds: ['alpha'],
          summary: 'Attempt restore while masked',
          confirmRemoval: true,
        },
        ctx
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict', pageIds: ['alpha'] },
    });

    const active = await listWorkspaceNotebookMasksAsync(
      fixture.dataRoot,
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(active.masks.map((m) => m.pageId).sort()).toEqual(['alpha', 'beta']);

    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      fixture.dataRoot,
      { workspaceId: fixture.workspaceId, requestId: randomUUID(), pageIds: ['alpha', 'beta'] },
      ctx
    );
    expect(unmasked.lifted.map((m) => m.pageId).sort()).toEqual(['alpha', 'beta']);

    const restored = await ops['knowledge.notebook.restore'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: m2.masked.notebookRevision,
        fromRevision: m1.masked.suppression.lastRevision,
        pageIds: ['alpha'],
        summary: 'Restore alpha after unmask',
        confirmRemoval: true,
      },
      ctx
    );
    expect(restored.changedPageIds).toEqual(['alpha']);
    const listed = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const restoredAlpha = listed.pages.find((p) => p.id === 'alpha');
    expect(restoredAlpha?.content).toBe(beforeMaskAlpha.content);
    expect(restoredAlpha?.contentDigest).toBe(beforeMaskAlpha.contentDigest);
  });

  it('masks, unmasks, and restores Server Knowledge pages and creates nothing on unused mask list', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    const adminCtx = makeHumanContext(adminId, { kind: 'server' }, true);
    const agentCtx: AdmittedOperationContext = {
      ...adminCtx,
      actorRef: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: adminId },
    };

    expect(await listServerNotebookMasksAsync(fixture.dataRoot, {}, adminCtx)).toEqual({
      masks: [],
      nextCursor: null,
    });
    expect(existsSync(join(fixture.dataRoot, 'server', 'knowledge'))).toBe(false);

    const serverScope = {
      dataRoot: fixture.dataRoot,
      caller: adminCtx.caller,
      signal: adminCtx.signal,
    };
    const baseRev = await readServerNotebookRevision(serverScope);
    const drafted = await proposeMaintainedServerNotebook(fixture.dataRoot, {
      requestId: randomUUID(),
      baseRevision: baseRev,
      summary: 'Add runbook',
      changes: { 'runbook.md': makeServerPage('Runbook', 'Restart the queue service.') },
      context: agentCtx,
    });
    const preview = await readServerProposal(serverScope, {
      proposalId: drafted.proposalId,
      offset: 0,
    });
    const accepted = await decideServerProposal(
      fixture.dataRoot,
      {
        proposalId: drafted.proposalId,
        requestId: randomUUID(),
        candidateRevision: preview.candidateRevision,
        decision: 'accepted',
      },
      adminCtx
    );
    const headRev = accepted.notebookRevision!;

    let confirmDigest = '';
    try {
      await maskServerNotebookPageAsync(
        fixture.dataRoot,
        {
          requestId: randomUUID(),
          pageId: 'runbook',
          baseRevision: headRev,
          reason: 'Outdated runbook step.',
        },
        adminCtx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({
        status: 409,
        code: 'cascade_confirmation_required',
        details: { action: 'knowledge.server.mask', notice: SUPPRESSION_QUOTED_TEXT_NOTICE },
      });
      confirmDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }

    const masked = await maskServerNotebookPageAsync(
      fixture.dataRoot,
      {
        requestId: randomUUID(),
        pageId: 'runbook',
        baseRevision: headRev,
        reason: 'Outdated runbook step.',
        confirmationDigest: confirmDigest,
      },
      adminCtx
    );
    expect([...((await findServerNotebookPages(serverScope))?.pages.keys() ?? [])]).toEqual([]);

    await expect(
      restoreServerNotebookPagesAsync(
        fixture.dataRoot,
        {
          requestId: randomUUID(),
          baseRevision: masked.notebookRevision,
          fromRevision: masked.suppression.lastRevision,
          pageIds: ['runbook'],
          summary: 'Attempt restore while masked',
          confirmRemoval: true,
        },
        adminCtx
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict' },
    });

    const lifted = await unmaskServerNotebookPagesAsync(
      fixture.dataRoot,
      { requestId: randomUUID(), pageIds: ['runbook'] },
      adminCtx
    );
    expect(lifted.lifted).toHaveLength(1);
    const restored = await restoreServerNotebookPagesAsync(
      fixture.dataRoot,
      {
        requestId: randomUUID(),
        baseRevision: masked.notebookRevision,
        fromRevision: masked.suppression.lastRevision,
        pageIds: ['runbook'],
        summary: 'Restore runbook after unmask',
        confirmRemoval: true,
      },
      adminCtx
    );
    expect(restored.changedPageIds).toEqual(['runbook']);
    expect([...((await findServerNotebookPages(serverScope))?.pages.keys() ?? [])]).toEqual([
      'runbook',
    ]);
  });

  it('directly forgets a User Memory page with confirmation, unfreezes index.md, and marks old index revision unavailable', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    const ops = createUserMemoryOperationImplementations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
    });
    const ctx = makeHumanContext(aliceId, { kind: 'user' });

    const c1 = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'diary',
        content: makeUserPage(aliceId, 'Diary', 'Personal diary note.'),
        summary: 'Create diary',
      },
      ctx
    );
    const agentCtx: AdmittedOperationContext = {
      ...ctx,
      actorRef: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: aliceId },
    };
    const delegation = {
      authority: {
        kind: 'delegated' as const,
        settingReference: 'user-memory-maintenance',
        settingDigest: digestOf('user-memory-maintenance'),
      },
      assertCurrent: () => undefined,
    };
    const withNav = await publishMaintainedMemory(
      fixture.dataRoot,
      {
        userId: aliceId,
        requestId: randomUUID(),
        baseRevision: c1.notebookRevision,
        changes: {
          'index.md': '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Diary](diary.md)\n',
        },
        summary: 'Add diary to overview',
        context: agentCtx,
      },
      delegation
    );

    let confirmDigest = '';
    try {
      await forgetUserMemoryPageDirectAsync(
        fixture.dataRoot,
        { requestId: randomUUID(), pageId: 'diary', baseRevision: withNav.notebookRevision },
        ctx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({
        status: 409,
        code: 'cascade_confirmation_required',
        details: {
          action: 'memory.forget',
          affected: { citingPageIds: [], overviewEntriesRemoved: 1, logEntriesRemoved: 0 },
          notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
        },
      });
      confirmDigest = ((error as OperationError).details as { confirmationDigest: string })
        .confirmationDigest;
    }

    const forgotten = await forgetUserMemoryPageDirectAsync(
      fixture.dataRoot,
      {
        requestId: randomUUID(),
        pageId: 'diary',
        baseRevision: withNav.notebookRevision,
        confirmationDigest: confirmDigest,
      },
      ctx
    );
    expect(forgotten.receiptRef.operation).toBe('memory.forget');
    expect((await ops['memory.read']({ pageId: 'diary' }, ctx)).page).toBeNull();

    const hist = await ops['memory.notebook.history']({}, ctx);
    expect(hist.revisions.find((r) => r.revision === withNav.notebookRevision)?.availability).toBe(
      'unavailable'
    );

    const indexUpdated = await publishMaintainedMemory(
      fixture.dataRoot,
      {
        userId: aliceId,
        requestId: randomUUID(),
        baseRevision: forgotten.notebookRevision,
        changes: { 'index.md': '---\nokf_version: "0.3"\n---\n# Notebook\n' },
        summary: 'Update overview after forget',
        context: agentCtx,
      },
      delegation
    );
    expect(indexUpdated.notebookRevision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('accepts an agent kind=forget Memory Proposal atomically with suppression and Audit', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    const ops = createUserMemoryOperationImplementations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
    });
    const ctx = makeHumanContext(aliceId, { kind: 'user' });

    const c1 = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: null,
        pageId: 'temp-note',
        content: makeUserPage(aliceId, 'Temp', 'Agent proposes forgetting this.'),
        summary: 'Create temp note',
      },
      ctx
    );
    const draftedForget = await draftUserMemoryProposalAsync({
      dataRoot: fixture.dataRoot,
      userId: aliceId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: c1.notebookRevision,
      changes: { 'temp-note.md': null },
      kind: 'forget',
      summary: 'Forget temp note on request',
      producer: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: aliceId },
    });
    // Inject a failure on the memory.forget Audit append to prove decision, suppression, head, and Audit roll back together.
    const faultDb = new Database(userDbPath(fixture.dataRoot, aliceId));
    try {
      faultDb.exec(`
        CREATE TRIGGER fail_memory_forget_audit
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'memory.forget'
        BEGIN
          SELECT RAISE(ABORT, 'injected_memory_forget_audit_failure');
        END;
      `);
    } finally {
      faultDb.close();
    }

    const failedDecideReqId = randomUUID();
    await expect(
      ops['memory.proposal.decide'](
        {
          proposalId: draftedForget.proposalId,
          requestId: failedDecideReqId,
          candidateRevision: draftedForget.candidateRevision,
          decision: 'accepted',
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 503, code: 'storage_unavailable' });

    // None of the three effects may commit when the memory.forget Audit fails.
    expect((await ops['memory.read']({ pageId: 'temp-note' }, ctx)).page?.content).toContain(
      'Agent proposes forgetting this.'
    );
    const rollbackDb = new Database(userDbPath(fixture.dataRoot, aliceId));
    try {
      expect(rollbackDb.prepare('SELECT page_id FROM notebook_suppressions').all()).toEqual([]);
      expect(
        rollbackDb
          .prepare('SELECT decision_id FROM notebook_decisions WHERE proposal_id = ?')
          .all(draftedForget.proposalId)
      ).toEqual([]);
      expect(
        rollbackDb.prepare(`SELECT action FROM audit_events WHERE action = 'memory.forget'`).all()
      ).toEqual([]);
      rollbackDb.exec('DROP TRIGGER fail_memory_forget_audit');
    } finally {
      rollbackDb.close();
    }

    const decideReqId = randomUUID();
    const acceptedForget = await ops['memory.proposal.decide'](
      {
        proposalId: draftedForget.proposalId,
        requestId: decideReqId,
        candidateRevision: draftedForget.candidateRevision,
        decision: 'accepted',
      },
      ctx
    );
    expect(acceptedForget.status).toBe('accepted');
    expect((await ops['memory.read']({ pageId: 'temp-note' }, ctx)).page).toBeNull();

    const db = new Database(userDbPath(fixture.dataRoot, aliceId), { readonly: true });
    try {
      const supRows = db
        .prepare(`SELECT page_id, kind FROM notebook_suppressions ORDER BY page_id`)
        .all();
      expect(supRows).toEqual([{ page_id: 'temp-note', kind: 'forget' }]);
      const forgetAudit = db
        .prepare(
          `SELECT action, resource FROM audit_events WHERE request_id = ? AND action = 'memory.forget'`
        )
        .get(decideReqId) as { action: string; resource: string } | undefined;
      expect(forgetAudit?.action).toBe('memory.forget');
      expect(forgetAudit?.resource).toMatch(/^knowledge-suppression:ksup_/);
    } finally {
      db.close();
    }
  });
});
