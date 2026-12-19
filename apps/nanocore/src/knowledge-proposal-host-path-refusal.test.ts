// Contract: docs/core/security.md (host details never cross the boundary) and docs/core/knowledge.md (proposal admission).
import { describe, expect, it } from 'vitest';
import { knowledgeOperationRequest } from './test-support/knowledge-operation.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './test-support/local-user.js';
import {
  artifactDigest,
  createApp,
  createCoreDb,
  createDemoStore,
  fixtureNotebook,
  knowledgeProposalRequestId,
  useServerRouteFixtures,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

useServerRouteFixtures();

describe('host-path refusal in Knowledge proposals', () => {
  it('rejects host-path-bearing proposal text without durable mutation', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const app = await createApp({ coreDb, store }, true);
    const sourceResponse = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.source.register',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: knowledgeProposalRequestId('knowledge-source-unsafe-proposal'),
            kind: 'document',
            title: 'Unsafe proposal input source',
            uri: 'file://unsafe-proposal-source.md',
            content: 'Authoritative source without unsafe proposal text.',
          }),
        }
      )
    );
    expect(sourceResponse.status, await sourceResponse.clone().text()).toBe(200);
    const source = (await sourceResponse.json()) as {
      source: { id: string; contentDigest: string };
    };
    const sourceReference = `source:${source.source.id}@${source.source.contentDigest}`;

    for (const [index, unsafe] of [
      {
        candidateSuffix: '\nHost source: /Users/example/openkit/private.md',
        rationale: 'Preserve a bounded reusable lesson.',
        canary: '/Users/example/openkit/private.md',
      },
      {
        candidateSuffix: '',
        rationale: 'Preserve the lesson from /Users/example/openkit/private.md.',
        canary: '/Users/example/openkit/private.md',
      },
    ].entries()) {
      const knowledgePageId = `unsafe-proposal-${index}`;
      const canonicalPageBytes = [
        '---',
        'type: "KnowledgePage"',
        `title: "Unsafe proposal ${index}"`,
        'schema_version: "openkit-scope-knowledge-schema-v1"',
        'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
        'openkit_status: "active"',
        'status: "stable"',
        `scope: ${JSON.stringify({ kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })}`,
        `openkit_entry_id: "${knowledgePageId}"`,
        `source_refs: ${JSON.stringify([sourceReference])}`,
        'review_state: "accepted"',
        'sensitivity: "normal"',
        'freshness: "current"',
        'created_at: "2026-07-19T00:00:00.000Z"',
        'updated_at: "2026-07-19T00:00:00.000Z"',
        '---',
        `Candidate lesson ${index}.${unsafe.candidateSuffix}`,
        '',
      ].join('\n');
      const response = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.proposal.draft',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: knowledgeProposalRequestId(`unsafe-proposal-${index}`),
              baseRevision: fixtureNotebook(store).publishedRevision(),
              knowledgePageId,
              canonicalPageBytes,
              contentDigest: artifactDigest(canonicalPageBytes),
              sourceReferences: [sourceReference],
              rationale: unsafe.rationale,
              confidence: 0.8,
            }),
          }
        )
      );
      const body = await response.text();

      expect(response.status).toBe(400);
      expect(JSON.parse(body)).toMatchObject({ code: 'invalid_request' });
      expect(body).not.toContain(unsafe.canary);
    }

    expect(store.listKnowledgeProposals('ws_00000000-0000-7000-8000-000000000001')).toEqual([]);
    closeTestCoreDb(coreDb);
  });
});
