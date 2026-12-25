// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SUPPRESSION_QUOTED_TEXT_NOTICE } from '../knowledge/notebook-suppressions.js';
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
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { closeAgents, issueToken } from '../test-support/outside-agent.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Masking, unmasking, direct Memory forgetting, and restoring pages across Workspace, Server, and
 * Memory scopes are decided by a signed-in person with the governing Policy right, and never by an
 * agent Token or an ordinary Workspace member. (A-KNW-6, A-KNW-12, A-KNW-30)
 */

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let provider: ModelProvider;
let adminWorkspaceId: string;

const call = (
  operation: string,
  input: object,
  caller: Caller = team.administrator.session,
  requestId?: string
) => core.call(operation, input as Readonly<Record<string, unknown>>, caller, requestId);

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  adminWorkspaceId = ok(await call('workspace.list', {}, team.administrator.session)).items[0]
    .workspace.id;
});

beforeEach(async () => {
  core = await runningCore(core);
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

async function tokenCaller(person: Person, scope: 'user' | 'server-admin'): Promise<Caller> {
  const { token } = await issueToken(core, team.administrator, person, {
    scope,
    ...(scope === 'server-admin' ? { workspaceIds: [] } : {}),
  });
  return { authorization: `Bearer ${token}` };
}

describe('Masking, unmasking, direct forget, and Server restore over public HTTP operations', () => {
  it('enforces administrator-only knowledge.mask and human-only decision entry classes for Workspace Knowledge', async () => {
    const ws = team.workspaceId;
    const init = ok(await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session));
    const created = ok(
      await call(
        'knowledge.notebook.create',
        {
          workspaceId: ws,
          baseRevision: init.notebookRevision,
          path: 'ledger.md',
          content: page('Ledger', 'Sensitive ledger entry 9812.', {
            kind: 'workspace',
            workspaceId: ws,
          }),
          summary: 'Create ledger',
        },
        team.owner.session
      )
    );
    const rev = created.notebookRevision as string;

    // Neither a Workspace member nor the Workspace owner (non-administrator) may mask, unmask, or list masks.
    for (const person of [team.member, team.owner]) {
      expect(
        await call(
          'knowledge.notebook.mask',
          { workspaceId: ws, pageId: 'ledger', baseRevision: rev, reason: 'No right' },
          person.session
        )
      ).toMatchObject({ status: 403 });
      expect(
        await call('knowledge.notebook.masks', { workspaceId: ws }, person.session)
      ).toMatchObject({ status: 403 });
      expect(
        await call(
          'knowledge.notebook.unmask',
          { workspaceId: ws, pageIds: ['ledger'] },
          person.session
        )
      ).toMatchObject({ status: 403 });
    }

    // Even a server-admin bearer Token of the administrator is refused on person-only mask/unmask/restore.
    const adminToken = await tokenCaller(team.administrator, 'server-admin');
    expect(
      await call(
        'knowledge.notebook.mask',
        { workspaceId: ws, pageId: 'ledger', baseRevision: rev, reason: 'Token attempt' },
        adminToken
      )
    ).toMatchObject({ status: 403 });
    expect(
      await call('knowledge.notebook.unmask', { workspaceId: ws, pageIds: ['ledger'] }, adminToken)
    ).toMatchObject({ status: 403 });
    expect(
      await call(
        'knowledge.notebook.restore',
        {
          workspaceId: ws,
          baseRevision: rev,
          fromRevision: rev,
          pageIds: ['ledger'],
          summary: 'Token restore',
        },
        adminToken
      )
    ).toMatchObject({ status: 403 });

    // Signed-in administrator previews, confirms mask, lists masks without page text, unmasks, and restores.
    const preview = await call('knowledge.notebook.mask', {
      workspaceId: ws,
      pageId: 'ledger',
      baseRevision: rev,
      reason: 'Remove sensitive partner note.',
    });
    expect(preview.status).toBe(409);
    expect(preview.body).toMatchObject({
      code: 'cascade_confirmation_required',
      details: {
        action: 'knowledge.notebook.mask',
        notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
      },
    });
    const confirmationDigest = preview.body.details.confirmationDigest as string;
    const masked = ok(
      await call('knowledge.notebook.mask', {
        workspaceId: ws,
        pageId: 'ledger',
        baseRevision: rev,
        reason: 'Remove sensitive partner note.',
        confirmationDigest,
      })
    );
    expect(masked.mask.pageId).toBe('ledger');
    expect(masked.mask.reason).toBe('Remove sensitive partner note.');

    const listAfterMask = ok(
      await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session)
    );
    expect(listAfterMask.pages.map(({ id }: { id: string }) => id)).not.toContain('ledger');

    const masks = ok(await call('knowledge.notebook.masks', { workspaceId: ws }));
    expect(masks.masks).toHaveLength(1);
    expect(JSON.stringify(masks)).not.toContain('9812');

    const unmasked = ok(
      await call('knowledge.notebook.unmask', { workspaceId: ws, pageIds: ['ledger'] })
    );
    expect(unmasked.lifted).toHaveLength(1);
    expect(unmasked.lifted[0].lastRevision).toBe(rev);

    const restored = ok(
      await call('knowledge.notebook.restore', {
        workspaceId: ws,
        baseRevision: masked.notebookRevision,
        fromRevision: unmasked.lifted[0].lastRevision,
        pageIds: ['ledger'],
        summary: 'Restore ledger after unmask',
      })
    );
    expect(restored.changedPageIds).toEqual(['ledger']);
    const listAfterRestore = ok(
      await call('knowledge.notebook.list', { workspaceId: ws }, team.owner.session)
    );
    expect(
      listAfterRestore.pages.find(({ id }: { id: string }) => id === 'ledger')?.content
    ).toContain('9812');
  });

  it('masks, lists masks, unmasks, and restores Server Knowledge pages for a signed-in administrator only', async () => {
    provider.answer = (request) => ({
      toolCalls: [
        lastToolResult(request) === undefined
          ? {
              name: 'knowledge_notebook_edit',
              arguments: {
                changes: [
                  {
                    path: 'runbook.md',
                    content: page('Runbook', 'Drain queue node-42 cleanly.', { kind: 'server' }),
                  },
                ],
              },
            }
          : { name: 'knowledge_notebook_update', arguments: { summary: 'Add runbook.' } },
      ],
    });
    const maintained = ok(await call('knowledge.server.maintain', { instruction: 'Add runbook.' }));
    const readProp = ok(
      await call('knowledge.server.proposal.read', { proposalId: maintained.proposalId })
    );
    const accepted = ok(
      await call('knowledge.server.proposal.decide', {
        proposalId: maintained.proposalId,
        candidateRevision: readProp.candidateRevision,
        decision: 'accepted',
      })
    );
    const headRev = accepted.notebookRevision as string;

    const adminToken = await tokenCaller(team.administrator, 'server-admin');
    expect(
      await call(
        'knowledge.server.mask',
        { pageId: 'runbook', baseRevision: headRev, reason: 'Token mask' },
        adminToken
      )
    ).toMatchObject({ status: 403 });
    expect(
      await call('knowledge.server.unmask', { pageIds: ['runbook'] }, adminToken)
    ).toMatchObject({ status: 403 });
    expect(
      await call(
        'knowledge.server.restore',
        {
          baseRevision: headRev,
          fromRevision: headRev,
          pageIds: ['runbook'],
          summary: 'Token restore',
        },
        adminToken
      )
    ).toMatchObject({ status: 403 });

    const preview = await call('knowledge.server.mask', {
      pageId: 'runbook',
      baseRevision: headRev,
      reason: 'Superseded procedure.',
    });
    expect(preview.status).toBe(409);
    expect(preview.body).toMatchObject({
      code: 'cascade_confirmation_required',
      details: {
        action: 'knowledge.server.mask',
        notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
      },
    });
    const masked = ok(
      await call('knowledge.server.mask', {
        pageId: 'runbook',
        baseRevision: headRev,
        reason: 'Superseded procedure.',
        confirmationDigest: preview.body.details.confirmationDigest,
      })
    );
    expect(
      ok(
        await call('knowledge.retrieval', {
          workspaceId: adminWorkspaceId,
          query: 'node-42',
          sourceScope: 'server',
        })
      ).selected
    ).toEqual([]);

    const masks = ok(await call('knowledge.server.masks', {}));
    expect(masks.masks.map(({ pageId }: { pageId: string }) => pageId)).toEqual(['runbook']);
    expect(JSON.stringify(masks)).not.toContain('node-42');

    const unmasked = ok(await call('knowledge.server.unmask', { pageIds: ['runbook'] }));
    expect(unmasked.lifted[0].lastRevision).toBe(headRev);

    const restored = ok(
      await call('knowledge.server.restore', {
        baseRevision: masked.notebookRevision,
        fromRevision: headRev,
        pageIds: ['runbook'],
        summary: 'Restore runbook after unmask',
      })
    );
    expect(restored.changedPageIds).toEqual(['runbook']);
    expect(
      ok(
        await call('knowledge.retrieval', {
          workspaceId: adminWorkspaceId,
          query: 'node-42',
          sourceScope: 'server',
        })
      ).selected.map(({ reference }: { reference: { objectId: string } }) => reference.objectId)
    ).toEqual(['runbook']);
  });

  it('refuses a user bearer Token on memory.forget and memory.notebook.restore while allowing the signed-in person', async () => {
    const created = ok(
      await call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'coffee',
          content: page('Coffee', 'Prefers dark roast.', {
            kind: 'user',
            userId: team.owner.userId,
          }),
          summary: 'Remember coffee',
        },
        team.owner.session
      )
    );
    const rev = created.notebookRevision as string;
    const ownerToken = await tokenCaller(team.owner, 'user');

    expect(
      await call('memory.forget', { pageId: 'coffee', baseRevision: rev }, ownerToken)
    ).toMatchObject({ status: 403 });
    expect(
      await call(
        'memory.notebook.restore',
        { baseRevision: rev, fromRevision: rev, pageIds: ['coffee'], summary: 'Token restore' },
        ownerToken
      )
    ).toMatchObject({ status: 403 });

    const preview = await call(
      'memory.forget',
      { pageId: 'coffee', baseRevision: rev },
      team.owner.session
    );
    expect(preview.status).toBe(409);
    expect(preview.body.details.notice).toBe(SUPPRESSION_QUOTED_TEXT_NOTICE);
    const forgotten = ok(
      await call(
        'memory.forget',
        {
          pageId: 'coffee',
          baseRevision: rev,
          confirmationDigest: preview.body.details.confirmationDigest,
        },
        team.owner.session,
        randomUUID()
      )
    );
    expect(forgotten.receiptRef.operation).toBe('memory.forget');
    expect(ok(await call('memory.read', { pageId: 'coffee' }, team.owner.session)).page).toBeNull();
  });
});
