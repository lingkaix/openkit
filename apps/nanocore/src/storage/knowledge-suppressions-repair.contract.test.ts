// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  decideServerProposal,
  proposeMaintainedServerNotebook,
  publishMaintainedServerNotebook,
  readServerNotebookRevision,
  readServerProposal,
} from '../knowledge/server-knowledge-service.js';
import { draftUserMemoryProposalAsync } from '../knowledge/user-memory-service.js';
import { proposeMaintainedNotebook } from '../knowledge/workspace-knowledge-service.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { closeAgents, issueToken } from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Suppression boundary invariants across Workspace Knowledge, Server Knowledge, and User Memory:
 * non-administrator Server refusal, masked-page restore refusal for members, editing pages that
 * still link a masked page, agent Source re-derivation review_required, overview link blocking in
 * Server Knowledge, history-only Memory forget, and cursor-paginated mask lists.
 * (A-KNW-6, A-KNW-12, A-KNW-28, A-KNW-30)
 */

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;

const call = (
  operation: string,
  input: object,
  caller: Caller = team.administrator.session,
  requestId?: string
) => core.call(operation, input as Readonly<Record<string, unknown>>, caller, requestId);

function sha256Of(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function makeServerPage(title: string, body: string): string {
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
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

async function tokenCaller(person: Person, scope: 'user' | 'server-admin'): Promise<Caller> {
  const { token } = await issueToken(core, team.administrator, person, {
    scope,
    ...(scope === 'server-admin' ? { workspaceIds: [] } : {}),
  });
  return { authorization: `Bearer ${token}` };
}

async function maskWorkspacePage(
  workspaceId: string,
  pageId: string,
  baseRevision: string,
  reason: string
) {
  const preview = await call(
    'knowledge.notebook.mask',
    { workspaceId, pageId, baseRevision, reason },
    team.administrator.session
  );
  expect(preview.status).toBe(409);
  expect(preview.body.code).toBe('cascade_confirmation_required');
  const confirmationDigest = preview.body.details.confirmationDigest as string;
  return ok(
    await call(
      'knowledge.notebook.mask',
      { workspaceId, pageId, baseRevision, reason, confirmationDigest },
      team.administrator.session
    )
  );
}

beforeAll(async () => {
  team = await seedTeam();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});

beforeEach(async () => {
  core = await runningCore(core);
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

describe('Suppression boundary invariants over public operations', () => {
  it('refuses a non-administrator signed-in person on all four Server mask and restore operations', async () => {
    const rev = await readServerNotebookRevision({
      dataRoot: team.dataRoot,
      caller: { kind: 'user', userId: team.administrator.userId, isDeploymentAdministrator: true },
    });

    for (const nonAdmin of [team.owner, team.member]) {
      expect((await call('knowledge.server.masks', {}, nonAdmin.session)).status).toBe(403);
      expect(
        (
          await call(
            'knowledge.server.mask',
            { pageId: 'runbook', baseRevision: rev, reason: 'Attempt non-admin mask' },
            nonAdmin.session
          )
        ).status
      ).toBe(403);
      expect(
        (await call('knowledge.server.unmask', { pageIds: ['runbook'] }, nonAdmin.session)).status
      ).toBe(403);
      expect(
        (
          await call(
            'knowledge.server.restore',
            {
              baseRevision: rev,
              fromRevision: rev,
              pageIds: ['runbook'],
              summary: 'Attempt non-admin restore',
            },
            nonAdmin.session
          )
        ).status
      ).toBe(403);
    }
  });

  it('refuses a Workspace member restoring a masked page via knowledge.notebook.restore before unmasking', async () => {
    const ws = team.workspaceId;
    const init = ok(await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session));
    const created = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: init.notebookRevision,
          path: 'restricted-restore.md',
          content: page('Restricted', 'Confidential text.', { kind: 'workspace', workspaceId: ws }),
          summary: 'Create page for mask-restore refusal',
        },
        team.owner.session
      )
    );
    const masked = await maskWorkspacePage(
      ws,
      'restricted-restore',
      created.notebookRevision,
      'Hidden from members'
    );

    const attempt = await call(
      'knowledge.notebook.restore',
      {
        workspaceId: ws,
        baseRevision: masked.notebookRevision,
        fromRevision: masked.mask.lastRevision,
        pageIds: ['restricted-restore'],
        summary: 'Member attempts to restore masked page',
        confirmRemoval: true,
      },
      team.member.session
    );
    expect(attempt.status).toBe(409);
    expect(attempt.body).toMatchObject({
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict', pageIds: ['restricted-restore'] },
    });
  });

  it('lets a person edit a Workspace page that keeps a Markdown link to a masked page', async () => {
    const ws = team.workspaceId;
    const init = ok(await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session));
    const c1 = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: init.notebookRevision,
          path: 'masked-target.md',
          content: page('Masked Target', 'Will be masked.', { kind: 'workspace', workspaceId: ws }),
          summary: 'Add target',
        },
        team.owner.session
      )
    );
    const c2 = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: c1.notebookRevision,
          path: 'linking-guide.md',
          content: page('Guide', 'See [Masked Target](masked-target.md).', {
            kind: 'workspace',
            workspaceId: ws,
          }),
          summary: 'Add linking guide',
        },
        team.owner.session
      )
    );
    const masked = await maskWorkspacePage(
      ws,
      'masked-target',
      c2.notebookRevision,
      'Mask target while keeping link in guide'
    );

    const edited = ok(
      await call(
        'knowledge.notebook.update',
        {
          workspaceId: ws,
          baseRevision: masked.notebookRevision,
          changes: [
            {
              path: 'linking-guide.md',
              content: page(
                'Guide',
                'Updated text, still referencing [Masked Target](masked-target.md).',
                {
                  kind: 'workspace',
                  workspaceId: ws,
                }
              ),
            },
          ],
          summary: 'Edit linking page after target was masked',
        },
        team.owner.session
      )
    );
    expect(edited.outcome).toBe('published');
  });

  it('requires human review when an agent Token creates a Workspace page citing a masked page Source', async () => {
    const ws = team.workspaceId;
    ok(await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session));
    const registered = ok(
      await call(
        'knowledge.source.register',
        {
          workspaceId: ws,
          kind: 'document',
          title: 'Vendor memo',
          content: 'Retracted vendor clause.',
        },
        team.owner.session
      )
    );
    const afterRegister = ok(
      await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session)
    );
    const sourceRef = `source:${registered.source.id}@${registered.source.contentDigest}`;
    const created = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: afterRegister.notebookRevision,
          path: 'vendor-summary.md',
          content: page(
            'Vendor Summary',
            'Summary of memo.',
            { kind: 'workspace', workspaceId: ws },
            [sourceRef]
          ),
          summary: 'Create page citing source',
        },
        team.owner.session
      )
    );
    const masked = await maskWorkspacePage(
      ws,
      'vendor-summary',
      created.notebookRevision,
      'Mask vendor summary'
    );

    const agentToken = await tokenCaller(team.owner, 'user');
    const agentAttempt = await call(
      'knowledge.notebook.create',
      {
        workspaceId: ws,
        baseRevision: masked.notebookRevision,
        path: 'vendor-rederived.md',
        content: page(
          'Vendor Rederived',
          'Fresh page from same source.',
          {
            kind: 'workspace',
            workspaceId: ws,
          },
          [sourceRef]
        ),
        summary: 'Agent tries to write from masked source',
      },
      agentToken
    );
    expect(agentAttempt.status).toBe(409);
    expect(agentAttempt.body.code).toBe('review_required');

    // A signed-in person may still write a new page from the registered Source.
    const humanWrite = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: masked.notebookRevision,
          path: 'vendor-human.md',
          content: page(
            'Vendor Human',
            'Human rewrite from source.',
            {
              kind: 'workspace',
              workspaceId: ws,
            },
            [sourceRef]
          ),
          summary: 'Human writes from source',
        },
        team.owner.session
      )
    );
    expect(humanWrite.outcome).toBe('published');
  });

  it('refuses a delegated Server Knowledge edit that writes an overview link to a masked page', async () => {
    const adminCtx: AdmittedOperationContext = {
      kind: 'public',
      actor: { kind: 'local', userId: team.administrator.userId },
      actorRef: { kind: 'user', id: team.administrator.userId },
      caller: {
        kind: 'user',
        userId: team.administrator.userId,
        isDeploymentAdministrator: true,
      },
      modelRole: null,
      scope: { kind: 'server' },
      delivery: 'human',
      signal: new AbortController().signal,
    };
    const agentCtx: AdmittedOperationContext = {
      ...adminCtx,
      actorRef: {
        kind: 'agent',
        id: 'knowledge-manager',
        responsibleUserId: team.administrator.userId,
      },
    };
    const serverScope = { dataRoot: team.dataRoot, caller: adminCtx.caller };
    const baseRev = await readServerNotebookRevision(serverScope);
    const drafted = await proposeMaintainedServerNotebook(team.dataRoot, {
      requestId: randomUUID(),
      baseRevision: baseRev,
      summary: 'Seed Server page',
      changes: { 'server-secret.md': makeServerPage('Server Secret', 'Hidden runbook.') },
      context: agentCtx,
    });
    const preview = await readServerProposal(serverScope, {
      proposalId: drafted.proposalId,
      offset: 0,
    });
    const accepted = await decideServerProposal(
      team.dataRoot,
      {
        proposalId: drafted.proposalId,
        requestId: randomUUID(),
        candidateRevision: preview.candidateRevision,
        decision: 'accepted',
      },
      adminCtx
    );
    const headRev = accepted.notebookRevision!;

    const maskPreview = await call(
      'knowledge.server.mask',
      { pageId: 'server-secret', baseRevision: headRev, reason: 'Mask Server page' },
      team.administrator.session
    );
    expect(maskPreview.status).toBe(409);
    const masked = ok(
      await call(
        'knowledge.server.mask',
        {
          pageId: 'server-secret',
          baseRevision: headRev,
          reason: 'Mask Server page',
          confirmationDigest: maskPreview.body.details.confirmationDigest,
        },
        team.administrator.session
      )
    );

    await expect(
      publishMaintainedServerNotebook(
        team.dataRoot,
        {
          requestId: randomUUID(),
          baseRevision: masked.notebookRevision,
          summary: 'Attempt overview link to masked page',
          changes: {
            'index.md':
              '---\nokf_version: "0.3"\n---\n# Server Notebook\n\n- [Server Secret](server-secret.md)\n',
          },
          context: agentCtx,
        },
        {
          authority: {
            kind: 'delegated',
            settingReference: 'server-knowledge-maintenance',
            settingDigest: sha256Of('server-knowledge-maintenance'),
          },
          assertCurrent: () => undefined,
        }
      )
    ).rejects.toMatchObject({
      code: 'conflict',
      details: { reason: 'suppressed_page_conflict', pageIds: ['index'] },
    });
  });

  it('forgets a history-only User Memory page removed earlier by an accepted Proposal and hides it from diff', async () => {
    const owner = team.owner;
    const c1 = ok(
      await call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'kept-note',
          content: page('Kept Note', 'Stays in memory.', { kind: 'user', userId: owner.userId }),
          summary: 'Seed kept note',
        },
        owner.session
      )
    );
    const c2 = ok(
      await call(
        'memory.create',
        {
          baseRevision: c1.notebookRevision,
          pageId: 'removed-earlier',
          content: page('Removed Earlier', 'Secret phrase zeta-history-only.', {
            kind: 'user',
            userId: owner.userId,
          }),
          summary: 'Add page to be removed by ordinary Proposal',
        },
        owner.session
      )
    );

    // Ordinary edit Proposal removes removed-earlier.md (not a forget).
    const drafted = await draftUserMemoryProposalAsync({
      dataRoot: team.dataRoot,
      userId: owner.userId,
      caller: { kind: 'user', userId: owner.userId, isDeploymentAdministrator: false },
      requestId: randomUUID(),
      baseRevision: c2.notebookRevision,
      changes: { 'removed-earlier.md': null },
      kind: 'edit',
      summary: 'Remove page in normal upkeep',
      producer: { kind: 'agent', id: 'knowledge-manager', responsibleUserId: owner.userId },
    });
    ok(
      await call(
        'memory.proposal.decide',
        {
          proposalId: drafted.proposalId,
          candidateRevision: drafted.candidateRevision,
          decision: 'accepted',
        },
        owner.session
      )
    );
    const headAfterRemoval = ok(await call('memory.list', {}, owner.session))
      .notebookRevision as string;

    // Before forgetting, diff still shows the removed page.
    const diffBefore = ok(
      await call(
        'memory.notebook.diff',
        { baseRevision: c1.notebookRevision, fromRevision: c2.notebookRevision },
        owner.session
      )
    );
    expect(JSON.stringify(diffBefore)).toContain('zeta-history-only');

    // Now forget the history-only page via direct memory.forget.
    const preview = await call(
      'memory.forget',
      { pageId: 'removed-earlier', baseRevision: headAfterRemoval },
      owner.session
    );
    expect(preview.status).toBe(409);
    expect(preview.body.code).toBe('cascade_confirmation_required');

    const forgotten = ok(
      await call(
        'memory.forget',
        {
          pageId: 'removed-earlier',
          baseRevision: headAfterRemoval,
          confirmationDigest: preview.body.details.confirmationDigest,
        },
        owner.session
      )
    );
    expect(forgotten.notebookRevision).toBe(headAfterRemoval);

    // Diff for that revision is now refused and history hides it.
    const diffAfter = await call(
      'memory.notebook.diff',
      {
        baseRevision: c1.notebookRevision,
        fromRevision: c2.notebookRevision,
        pageIds: ['removed-earlier'],
      },
      owner.session
    );
    expect(diffAfter.status).toBe(404);
  });

  it('paginates Workspace and Server mask lists with limit/cursor and refuses mismatched cursors', async () => {
    const ws = team.workspaceId;
    const list0 = ok(
      await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session)
    );
    let rev = list0.notebookRevision as string;
    for (const id of ['page-p1', 'page-p2', 'page-p3']) {
      rev = ok(
        await call(
          'knowledge.notebook.create',
          {
            workspaceId: ws,
            baseRevision: rev,
            path: `${id}.md`,
            content: page(id, `Body ${id}`, { kind: 'workspace', workspaceId: ws }),
            summary: `Add ${id}`,
          },
          team.owner.session
        )
      ).notebookRevision;
    }
    for (const id of ['page-p1', 'page-p2', 'page-p3']) {
      rev = (await maskWorkspacePage(ws, id, rev, `Mask ${id}`)).notebookRevision;
    }

    const page1 = ok(
      await call(
        'knowledge.notebook.masks',
        { workspaceId: ws, limit: 2 },
        team.administrator.session
      )
    );
    expect(page1.masks).toHaveLength(2);
    expect(typeof page1.nextCursor).toBe('string');

    const collected: string[] = page1.masks.map((m: { pageId: string }) => m.pageId);
    let cursor: string | null = page1.nextCursor;
    let pagesFetched = 1;
    while (cursor !== null) {
      const next = ok(
        await call(
          'knowledge.notebook.masks',
          { workspaceId: ws, limit: 2, cursor },
          team.administrator.session
        )
      );
      expect(next.masks.length).toBeGreaterThanOrEqual(1);
      expect(next.masks.length).toBeLessThanOrEqual(2);
      for (const entry of next.masks as Array<{ pageId: string }>) {
        collected.push(entry.pageId);
      }
      cursor = next.nextCursor;
      pagesFetched += 1;
      expect(pagesFetched).toBeLessThan(20);
    }
    expect(new Set(collected).size).toBe(collected.length);
    for (const id of ['page-p1', 'page-p2', 'page-p3']) {
      expect(collected).toContain(id);
    }

    // Using the Workspace cursor with includeLifted=true or against Server masks fails with 400.
    expect(
      (
        await call(
          'knowledge.notebook.masks',
          { workspaceId: ws, includeLifted: true, cursor: page1.nextCursor },
          team.administrator.session
        )
      ).status
    ).toBe(400);
    expect(
      (
        await call(
          'knowledge.server.masks',
          { cursor: page1.nextCursor },
          team.administrator.session
        )
      ).status
    ).toBe(400);
  });

  it('accepts a Workspace Proposal that removes a page while another page is actively masked', async () => {
    const ws = team.workspaceId;
    const list0 = ok(
      await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session)
    );
    const added = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: list0.notebookRevision,
          path: 'to-remove-by-proposal.md',
          content: page('To Remove', 'Will be removed by a Proposal.', {
            kind: 'workspace',
            workspaceId: ws,
          }),
          summary: 'Add page for removal Proposal',
        },
        team.owner.session
      )
    );
    const agentCtx: AdmittedOperationContext = {
      kind: 'public',
      actor: { kind: 'local', userId: team.owner.userId },
      actorRef: {
        kind: 'agent',
        id: 'knowledge-manager',
        responsibleUserId: team.owner.userId,
      },
      caller: {
        kind: 'user',
        userId: team.owner.userId,
        isDeploymentAdministrator: false,
      },
      modelRole: null,
      scope: { kind: 'workspace', workspaceId: ws },
      delivery: 'human',
      signal: new AbortController().signal,
    };
    const drafted = await proposeMaintainedNotebook(team.dataRoot, {
      workspaceId: ws,
      requestId: randomUUID(),
      baseRevision: added.notebookRevision,
      summary: 'Remove obsolete page while masks exist',
      changes: { 'to-remove-by-proposal.md': null },
      context: agentCtx,
    });
    const preview = ok(
      await call(
        'knowledge.proposal.read',
        { workspaceId: ws, proposalId: drafted.proposalId, offset: 0 },
        team.owner.session
      )
    );
    const decided = ok(
      await call(
        'knowledge.proposal.decide',
        {
          workspaceId: ws,
          proposalId: drafted.proposalId,
          candidateRevision: preview.candidateRevision,
          decision: 'accepted',
        },
        team.owner.session
      )
    );
    expect(decided.review.decision).toBe('accepted');
  });

  it('forgets a User Memory page that another Memory page links to and lets the person edit the linking page', async () => {
    const owner = team.owner;
    const current = ok(await call('memory.list', {}, owner.session));
    const c1 = ok(
      await call(
        'memory.create',
        {
          baseRevision: current.notebookRevision,
          pageId: 'linked-secret',
          content: page('Linked Secret', 'Secret to be forgotten.', {
            kind: 'user',
            userId: owner.userId,
          }),
          summary: 'Create linked secret',
        },
        owner.session
      )
    );
    const c2 = ok(
      await call(
        'memory.create',
        {
          baseRevision: c1.notebookRevision,
          pageId: 'memory-guide',
          content: page('Memory Guide', 'Points to [Linked Secret](linked-secret.md).', {
            kind: 'user',
            userId: owner.userId,
          }),
          summary: 'Create guide linking to secret',
        },
        owner.session
      )
    );

    const preview = await call(
      'memory.forget',
      { pageId: 'linked-secret', baseRevision: c2.notebookRevision },
      owner.session
    );
    expect(preview.status).toBe(409);
    expect(preview.body.details.affected.citingPageIds).toContain('memory-guide');

    const forgotten = ok(
      await call(
        'memory.forget',
        {
          pageId: 'linked-secret',
          baseRevision: c2.notebookRevision,
          confirmationDigest: preview.body.details.confirmationDigest,
        },
        owner.session
      )
    );

    const edited = ok(
      await call(
        'memory.update',
        {
          baseRevision: forgotten.notebookRevision,
          pageId: 'memory-guide',
          content: page(
            'Memory Guide',
            'Updated guide still mentioning [Linked Secret](linked-secret.md).',
            {
              kind: 'user',
              userId: owner.userId,
            }
          ),
          summary: 'Edit guide keeping link to forgotten page',
        },
        owner.session
      )
    );
    expect(edited.outcome).toBe('published');
  });
});
