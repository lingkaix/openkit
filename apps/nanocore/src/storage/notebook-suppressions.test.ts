import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId, formatReferenceUri } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import {
  assertValidMaskReason,
  computeSuppressionImpact,
  indexActiveSuppressions,
  navigationLinksSuppressedPage,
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

  it('distinguishes Workspace/Server masks (page-only hiding + agent source review) from User Memory forgets (transitive source hiding)', () => {
    const sharedSource = `source:ks_${'1'.repeat(64)}@sha256:${'2'.repeat(64)}`;
    const record = {
      suppressionId: allocateEntityId('ksup'),
      knowledgeBaseId: allocateEntityId('kb'),
      pageId: 'hidden',
      kind: 'mask' as const,
      lastRevision: 'a'.repeat(64),
      pageDigest: digestOf('hidden-bytes'),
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
    expect(wsMask.blocksWrite('sibling.md', 'fresh', [sharedSource])).toBe(false);
    expect(wsMask.requiresPersonForSourceRefs([sharedSource])).toBe(true);

    const userForget = indexActiveSuppressions('user', [
      { ...record, kind: 'forget', reason: null },
    ]);
    expect(userForget.hidesPage('hidden')).toBe(true);
    expect(userForget.hidesPage('sibling', undefined, [sharedSource])).toBe(true);
    expect(userForget.blocksWrite('sibling.md', 'fresh', [sharedSource])).toBe(true);
    expect(userForget.requiresPersonForSourceRefs([sharedSource])).toBe(false);
  });

  it('masks, hides across reads/history/diff/attention, rejects stale base, unmasks, and restores Workspace pages (live and history-only)', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const ops = createKnowledgeOperationImplementations({
      dataRoot: fixture.dataRoot,
      reviewRequiredPageIds: () => [],
    });
    const attention = createKnowledgeReviewAttentionSource(fixture.dataRoot);
    const ctx = makeHumanContext(ownerId, { kind: 'workspace', workspaceId: fixture.workspaceId });

    const init = await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx);
    const secretText = makeWorkspacePage(
      fixture.workspaceId,
      'Secret Policy',
      'Confidential policy details.'
    );
    const createdSecret = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: init.notebookRevision,
        path: 'secret.md',
        summary: 'Add secret',
        content: secretText,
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
            content: makeWorkspacePage(
              fixture.workspaceId,
              'Guide',
              'See [Secret Policy](secret.md) for context.'
            ),
          },
        ],
        summary: 'Link secret in index and guide',
      },
      ctx
    );

    // Draft a Proposal citing secret.md before masking it.
    const listedBefore = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    const secretListed = listedBefore.pages.find((p) => p.id === 'secret')!;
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
        baseRevision: withIndex.notebookRevision,
        knowledgePageId: 'followup',
        canonicalPageBytes: followupBytes,
        contentDigest: digestOf(followupBytes),
        sourceReferences: [secretUri],
        rationale: 'Secret rationale that must not leak after masking.',
        confidence: 0.8,
      },
      ctx
    );
    const previewBeforeMask = await ops['knowledge.proposal.read'](
      { workspaceId: fixture.workspaceId, proposalId: drafted.proposal.id, offset: 0 },
      ctx
    );

    // First mask call without confirmationDigest returns 409 cascade_confirmation_required + notice.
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
          affected: {
            citingPageIds: ['guide'],
            overviewEntriesRemoved: 1,
            logEntriesRemoved: 0,
          },
          notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
        },
      });
      confirmationDigest = (error as OperationError).details?.confirmationDigest as string;
    }

    // Stale baseRevision where secret.md did not exist yet is refused with 409 conflict.
    await expect(
      maskWorkspaceNotebookPageAsync(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          pageId: 'secret',
          baseRevision: init.notebookRevision,
          reason: 'Stale base mask.',
          confirmationDigest,
        },
        ctx
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // Confirmed mask succeeds, removes secret.md, strips index.md, and records ksup_ Audit without page name.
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
    expect(masked.suppression.pageId).toBe('secret');
    expect(masked.suppression.kind).toBe('mask');

    const maskAudit = fixture.workspace
      .prepare(
        `SELECT action, resource, resource_revision, summary FROM audit_events WHERE request_id = ? AND action = 'knowledge.notebook.mask'`
      )
      .get(maskReqId) as {
      action: string;
      resource: string;
      resource_revision: number | null;
      summary: string;
    };
    expect(maskAudit).toEqual({
      action: 'knowledge.notebook.mask',
      resource: `knowledge-suppression:${masked.suppression.suppressionId}`,
      resource_revision: null,
      summary: 'A Workspace Knowledge page was masked.',
    });

    // Masked page disappears from list, history marks affected revisions (including index.md link) unavailable, diff refuses it.
    const listedAfter = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(listedAfter.pages.map((p) => p.id)).toEqual(['guide']);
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

    // index.md is editable after masking.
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

    // Open Proposal citing the masked page appears as safe reject-only row without title/rationale/reason,
    // cannot be read or accepted, and CAN be rejected.
    const attentionRows = await attention({
      workspaceId: fixture.workspaceId,
      context: ctx,
    });
    expect(attentionRows).toHaveLength(1);
    expect(attentionRows[0]!.actions).toEqual([{ kind: 'reject_knowledge', label: 'Reject' }]);
    const serializedRow = JSON.stringify(attentionRows[0]);
    expect(serializedRow).not.toContain('Secret Policy');
    expect(serializedRow).not.toContain('Secret rationale');
    expect(serializedRow).not.toContain('retracted partner terms');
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
          proposalDigest: previewBeforeMask.proposalDigest,
          baseRevision: previewBeforeMask.baseRevision,
          candidateRevision: previewBeforeMask.candidateRevision,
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
        proposalDigest: previewBeforeMask.proposalDigest,
        baseRevision: previewBeforeMask.baseRevision,
        candidateRevision: previewBeforeMask.candidateRevision,
      },
      ctx
    );
    expect(rejected.review.decision).toBe('rejected');

    // Restoring masked page is refused while active mask holds.
    await expect(
      ops['knowledge.notebook.restore'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          baseRevision: indexEdited.notebookRevision,
          fromRevision: createdSecret.notebookRevision,
          pageIds: ['secret'],
          summary: 'Attempt restore while masked',
          confirmRemoval: true,
        },
        ctx
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict' },
    });

    // History-only mask: create and delete obsolete.md first, then mask it from history without advancing head.
    const createdObsolete = await ops['knowledge.notebook.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: indexEdited.notebookRevision,
        path: 'obsolete.md',
        summary: 'Add obsolete page',
        content: makeWorkspacePage(
          fixture.workspaceId,
          'Obsolete',
          'Old note to delete then mask.'
        ),
      },
      ctx
    );
    const obsoleteBeforeDelete = (
      await ops['knowledge.notebook.list']({ workspaceId: fixture.workspaceId }, ctx)
    ).pages.find((p) => p.id === 'obsolete')!;
    const deletedObsolete = await ops['knowledge.notebook.delete'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: createdObsolete.notebookRevision,
        path: 'obsolete.md',
        expectedContentDigest: obsoleteBeforeDelete.contentDigest,
        confirmRemoval: true,
        summary: 'Delete obsolete',
      },
      ctx
    );
    let obsoleteConfirm = '';
    try {
      await maskWorkspaceNotebookPageAsync(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          pageId: 'obsolete',
          baseRevision: deletedObsolete.notebookRevision,
          reason: 'Hide historical obsolete page.',
        },
        ctx
      );
      expect.unreachable('Expected cascade_confirmation_required for history-only mask');
    } catch (error) {
      expect(error).toMatchObject({ status: 409, code: 'cascade_confirmation_required' });
      obsoleteConfirm = (error as OperationError).details?.confirmationDigest as string;
    }
    const historyMasked = await maskWorkspaceNotebookPageAsync(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        pageId: 'obsolete',
        baseRevision: deletedObsolete.notebookRevision,
        reason: 'Hide historical obsolete page.',
        confirmationDigest: obsoleteConfirm,
      },
      ctx
    );
    expect(historyMasked.suppression.pageId).toBe('obsolete');
    expect(historyMasked.notebookRevision).toBe(deletedObsolete.notebookRevision);

    // Administrator lists active masks (both secret and obsolete) without page text, then bulk unmasks both.
    const activeMasks = await listWorkspaceNotebookMasksAsync(
      fixture.dataRoot,
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(activeMasks.masks.map((m) => m.pageId).sort()).toEqual(['obsolete', 'secret']);
    const unmasked = await unmaskWorkspaceNotebookPagesAsync(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        pageIds: ['secret', 'obsolete'],
      },
      ctx
    );
    expect(unmasked.lifted.map((m) => m.pageId).sort()).toEqual(['obsolete', 'secret']);

    // Restoring secret after unmasking brings back its exact text.
    const restored = await ops['knowledge.notebook.restore'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        baseRevision: historyMasked.notebookRevision,
        fromRevision: masked.suppression.lastRevision,
        pageIds: ['secret'],
        summary: 'Restore secret after unmask',
        confirmRemoval: true,
      },
      ctx
    );
    expect(restored.changedPageIds).toEqual(['secret']);
    const afterRestore = await ops['knowledge.notebook.list'](
      { workspaceId: fixture.workspaceId },
      ctx
    );
    expect(afterRestore.pages.find((p) => p.id === 'secret')?.content).toContain(
      'Confidential policy details.'
    );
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

    // Unused Server Knowledge mask list returns empty and creates no files.
    expect(await listServerNotebookMasksAsync(fixture.dataRoot, {}, adminCtx)).toEqual({
      masks: [],
    });
    expect(existsSync(join(fixture.dataRoot, 'server', 'knowledge'))).toBe(false);

    // Seed Server Knowledge via Proposal + accept.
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
      changes: {
        'runbook.md': makeServerPage('Runbook', 'Restart the queue service.'),
      },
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
        proposalDigest: preview.proposalDigest,
        baseRevision: preview.baseRevision,
        candidateRevision: preview.candidateRevision,
        decision: 'accepted',
      },
      adminCtx
    );
    const headRev = accepted.notebookRevision!;

    // Pre-confirmation returns cascade_confirmation_required with notice.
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
        details: {
          action: 'knowledge.server.mask',
          notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
        },
      });
      confirmDigest = (error as OperationError).details?.confirmationDigest as string;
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
    const pagesAfterMask = await findServerNotebookPages(serverScope);
    expect([...(pagesAfterMask?.pages.keys() ?? [])]).toEqual([]);

    // Restore refused while masked.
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

    // Unmask and restore brings back the exact page bytes.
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
    const pagesAfterRestore = await findServerNotebookPages(serverScope);
    expect([...(pagesAfterRestore?.pages.keys() ?? [])]).toEqual(['runbook']);
  });

  it('directly forgets a User Memory page with confirmation, unfreezes index.md, and accepts an agent forget Proposal atomically', async () => {
    const aliceId = allocateEntityId('usr');
    const fixture = createStorageFixture([aliceId]);
    fixtures.push(fixture);
    addUserDatabase(fixture, aliceId);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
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
    const c2 = await ops['memory.create'](
      {
        requestId: randomUUID(),
        baseRevision: c1.notebookRevision,
        pageId: 'temp-note',
        content: makeUserPage(aliceId, 'Temp', 'Agent will propose forgetting this.'),
        summary: 'Create temp note',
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
        baseRevision: c2.notebookRevision,
        changes: {
          'index.md':
            '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Diary](diary.md)\n- [Temp](temp-note.md)\n',
        },
        summary: 'Add diary and temp to overview',
        context: agentCtx,
      },
      delegation
    );

    // Direct forget without confirmationDigest -> 409 cascade_confirmation_required + notice.
    let confirmDigest = '';
    try {
      await forgetUserMemoryPageDirectAsync(
        fixture.dataRoot,
        {
          requestId: randomUUID(),
          pageId: 'diary',
          baseRevision: withNav.notebookRevision,
        },
        ctx
      );
      expect.unreachable('Expected cascade_confirmation_required');
    } catch (error) {
      expect(error).toMatchObject({
        status: 409,
        code: 'cascade_confirmation_required',
        details: {
          action: 'memory.forget',
          affected: {
            citingPageIds: [],
            overviewEntriesRemoved: 1,
            logEntriesRemoved: 0,
          },
          notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
        },
      });
      confirmDigest = (error as OperationError).details?.confirmationDigest as string;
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

    // Older index.md revision linking to diary.md is marked unavailable in history.
    const hist = await ops['memory.notebook.history']({}, ctx);
    const navRev = hist.revisions.find((r) => r.revision === withNav.notebookRevision);
    expect(navRev?.availability).toBe('unavailable');

    // index.md is editable after forgetting (unfrozen).
    const indexUpdated = await publishMaintainedMemory(
      fixture.dataRoot,
      {
        userId: aliceId,
        requestId: randomUUID(),
        baseRevision: forgotten.notebookRevision,
        changes: {
          'index.md': '---\nokf_version: "0.3"\n---\n# Notebook\n\n- [Temp](temp-note.md)\n',
        },
        summary: 'Update overview after forget',
        context: agentCtx,
      },
      delegation
    );
    expect(indexUpdated.notebookRevision).toMatch(/^[a-f0-9]{64}$/);

    // Agent drafts a kind='forget' Proposal; accepting it atomically records suppression + memory.forget Audit.
    const draftedForget = await draftUserMemoryProposalAsync({
      dataRoot: fixture.dataRoot,
      userId: aliceId,
      caller: ctx.caller,
      requestId: randomUUID(),
      baseRevision: indexUpdated.notebookRevision,
      changes: { 'temp-note.md': null },
      kind: 'forget',
      summary: 'Forget temp note on request',
      producer: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: aliceId },
    });
    const decideReqId = randomUUID();
    const acceptedForget = await ops['memory.proposal.decide'](
      {
        proposalId: draftedForget.proposalId,
        requestId: decideReqId,
        proposalDigest: draftedForget.proposalDigest,
        baseRevision: draftedForget.baseRevision,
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
        .all() as Array<{ page_id: string; kind: string }>;
      expect(supRows).toEqual([
        { page_id: 'diary', kind: 'forget' },
        { page_id: 'temp-note', kind: 'forget' },
      ]);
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
