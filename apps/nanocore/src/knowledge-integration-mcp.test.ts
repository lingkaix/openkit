// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationToolName } from '@openkit/app-api-schemas';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { ensureServerBootstrapToken } from './auth/bootstrap-token.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './config/runtime-config.js';
import { parseOkfDocument, updateOkfFrontmatter } from './knowledge/okf.js';
import type { LLMGatewayProviderDispatcher } from './llm/provider-dispatcher.js';
import { ProviderRegistry } from './providers/registry.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { createTestGatewayConfig } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { createPlacementTestAccount } from './test-support/workspace-membership-location.js';
import { readTestWorkspaceNotebookSelection } from './test-support/workspace-notebook.js';

type TransportRequest = Parameters<LLMGatewayProviderDispatcher['createResponses']>[1];
type ProviderResponse = Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>;

const expiresAt = '2099-01-01T00:00:00.000Z';

function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function pageBytes(
  workspaceId: string,
  title: string,
  content: string,
  sourceReferences: string[] = [],
  reviewState: 'user-authored' | 'delegated' | 'accepted' = 'user-authored'
): string {
  const base = serializeKnowledgePageFixture(
    {
      title,
      content,
      sourceReferences,
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    },
    { kind: 'workspace', workspaceId }
  );
  return reviewState === 'user-authored'
    ? base
    : updateOkfFrontmatter({
        path: 'knowledge/pages/candidate.md',
        content: base,
        updates: { review_state: reviewState },
      });
}

function toolCall(
  name: string,
  args: Record<string, unknown>,
  callId = `call-${name}-${randomUUID()}`
): ProviderResponse {
  return {
    id: randomUUID(),
    object: 'response',
    output: [
      {
        type: 'function_call',
        call_id: callId,
        name: operationToolName(name),
        arguments: JSON.stringify(args),
      },
    ],
  };
}

interface McpCallResult {
  readonly httpStatus: number;
  readonly isError: boolean;
  readonly body: Record<string, unknown>;
}

async function fixture(options?: {
  readonly reviewRequiredPageIds?: readonly string[];
  readonly maintenanceEnabled?: boolean;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'hub-u2-knowledge-mcp-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(async () => {
    await closeRetrievalServices();
    await disposeTestStore(dataRoot, coreDb);
  });

  const ownerUserId = allocateEntityId('usr');
  const bootstrap = ensureServerBootstrapToken(coreDb)!;
  const store = createTestStore({ dataRoot });
  const createResponses = vi.fn(
    async (_provider: unknown, _request: TransportRequest): Promise<ProviderResponse> =>
      toolCall('knowledge.result', { summary: 'No-op.' })
  );
  const modelMetadata = { tool_call: true, limit: { context: 64_000, output: 2_000 } };
  const providerRegistry = new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'Fixture inference provider',
      id: 'agent-openrouter',
      vendor: 'openai',
      kind: 'local',
      baseUrl: 'https://provider.invalid/v1',
      models: ['openai/gpt-5.2'],
      modelMetadata: { 'openai/gpt-5.2': modelMetadata },
    },
  ]);
  const baseGatewayConfig = createTestGatewayConfig();
  const gatewayConfig = {
    ...baseGatewayConfig,
    logicalModels: baseGatewayConfig.logicalModels.map((model) => ({
      ...model,
      contextManagement: [{ type: 'compaction' as const, compactThreshold: 32_000 }],
    })),
  };
  const internalRoleProfiles = {
    schemaVersion: 1 as const,
    profiles: [
      {
        id: 'workspace-knowledge',
        roleId: 'knowledge-manager' as const,
        preferredLogicalModelId: 'openai/gpt-5.2',
        compatibleLogicalModelIds: [],
        requiredLogicalModelCapabilities: ['responses' as const, 'tool-calling' as const],
        limits: { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 120_000 },
      },
    ],
  };
  const baseRuntimeConfigManager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      gatewayConfig,
      providerRegistry,
      internalRoleProfiles,
    }),
  });
  let configuredWorkspaceId: string | undefined;
  const runtimeConfigManager: typeof baseRuntimeConfigManager = {
    ...baseRuntimeConfigManager,
    current: () => {
      const snapshot = baseRuntimeConfigManager.current();
      if (!configuredWorkspaceId) return snapshot;
      return {
        ...snapshot,
        workspaceConfigs: [
          ...snapshot.workspaceConfigs.filter(
            (entry) => entry.workspaceId !== configuredWorkspaceId
          ),
          {
            workspaceId: configuredWorkspaceId,
            path: join(dataRoot, 'workspaces', configuredWorkspaceId, 'workspace.jsonc'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: 'Shared Knowledge Hub',
                internalRoles: [{ roleId: 'knowledge-manager', profileId: 'workspace-knowledge' }],
                knowledgeMaintenance: {
                  enabled: options?.maintenanceEnabled ?? false,
                  reviewRequiredPageIds: [...(options?.reviewRequiredPageIds ?? [])],
                },
              },
            }),
          },
        ],
      };
    },
  };

  const app = createApp({
    mode: 'server',
    coreDb,
    dataRoot,
    store,
    runtimeConfigManager,
    providerRegistry,
    gatewayConfig,
    llmGatewayDispatcher: {
      createResponses,
    } as unknown as NonNullable<
      NonNullable<Parameters<typeof createApp>[0]>['llmGatewayDispatcher']
    >,
    auth: {
      api: {
        getSession: async ({ headers }) => {
          const user = headers.get('x-test-session-user');
          return user ? { user: { id: user } } : null;
        },
      },
      handler: async () => new Response(null, { status: 404 }),
    },
  });

  function callApp(
    operation: string,
    input: Record<string, unknown>,
    auth?: { readonly bearer?: string; readonly sessionUserId?: string }
  ) {
    const { requestId, ...body } = input;
    return app.request(`http://127.0.0.1/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth?.bearer
          ? { authorization: `Bearer ${auth.bearer}` }
          : auth?.sessionUserId
            ? { 'x-test-session-user': auth.sessionUserId }
            : {}),
        ...(typeof requestId === 'string' ? { 'x-openkit-request-id': requestId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function callMcp(
    bearer: string,
    toolName: 'openkit_call' | 'openkit_read',
    operation: string,
    input: Record<string, unknown>
  ): Promise<McpCallResult> {
    const response = await app.request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { operation, input },
        },
      }),
    });
    if (response.status !== 200) {
      let body: Record<string, unknown> = {};
      try {
        body = (await response.json()) as Record<string, unknown>;
      } catch {
        // Non-JSON transport denial still returns its exact HTTP status.
      }
      return { httpStatus: response.status, isError: true, body };
    }
    const envelope = (await response.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    return {
      httpStatus: response.status,
      isError: envelope.result.isError === true,
      body: JSON.parse(envelope.result.content[0]!.text) as Record<string, unknown>,
    };
  }

  const booted = await callApp('bootstrap.consume', {
    ownerUserId,
    token: bootstrap.token,
    displayName: 'Owner',
    email: 'owner@example.invalid',
    password: randomUUID(),
    tokenExpiresAt: expiresAt,
  });
  expect(booted.status).toBe(201);

  const ops = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  expect(
    (
      await callApp(
        'token.set-delegation',
        { tokenId: ops.tokenId, enabled: true },
        { sessionUserId: ownerUserId }
      )
    ).status
  ).toBe(200);

  const issueUserToken = async (targetUserId: string, issuerBearer = ops.secret) => {
    const issued = await callApp(
      'token.create',
      { scope: 'user', forMcpClient: true, ownerUserId: targetUserId, expiresAt },
      { bearer: issuerBearer }
    );
    expect(issued.status).toBe(201);
    const json = (await issued.json()) as {
      token: string;
      record: { tokenId: string; ownerUserId: string };
    };
    return { secret: json.token, tokenId: json.record.tokenId, userId: json.record.ownerUserId };
  };

  const issueReadOnlyWorkspaceToken = async (targetUserId: string, workspaceId: string) => {
    const issued = await callApp(
      'token.create',
      {
        scope: 'workspace-readonly',
        forMcpClient: true,
        ownerUserId: targetUserId,
        workspaceIds: [workspaceId],
        expiresAt,
      },
      { sessionUserId: ownerUserId }
    );
    expect(issued.status).toBe(201);
    const json = (await issued.json()) as {
      token: string;
      record: { tokenId: string; ownerUserId: string };
    };
    return { secret: json.token, tokenId: json.record.tokenId, userId: json.record.ownerUserId };
  };

  const issueFixedWritableWorkspaceToken = async (targetUserId: string, workspaceId: string) => {
    const issued = await callApp(
      'token.create',
      {
        scope: 'workspace',
        forMcpClient: true,
        ownerUserId: targetUserId,
        workspaceIds: [workspaceId],
        expiresAt,
      },
      { sessionUserId: ownerUserId }
    );
    expect(issued.status).toBe(201);
    const json = (await issued.json()) as {
      token: string;
      record: { tokenId: string; ownerUserId: string };
    };
    return { secret: json.token, tokenId: json.record.tokenId, userId: json.record.ownerUserId };
  };

  const workspaceResponse = await callApp(
    'workspace.create',
    { name: 'Shared Knowledge Hub', requestId: randomUUID() },
    { sessionUserId: ownerUserId }
  );
  expect(workspaceResponse.status).toBe(201);
  const workspaceId = ((await workspaceResponse.json()) as { id: string }).id;
  configuredWorkspaceId = workspaceId;

  const user1Token = await issueUserToken(ownerUserId);
  const user2Account = createPlacementTestAccount(coreDb);
  const user2Token = await issueUserToken(user2Account.userId);

  const inviteAndJoin = async (
    invitee: { readonly userId: string; readonly email: string },
    inviteeBearer: string
  ) => {
    const invited = await callApp(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: invitee.email, requestId: randomUUID() },
      { bearer: ops.secret }
    );
    expect(invited.status).toBe(201);
    const { invitation } = (await invited.json()) as {
      invitation: { invitationId: string; revision: number };
    };
    const accepted = await callMcp(
      inviteeBearer,
      'openkit_call',
      'workspace.my-invitation-accept',
      {
        invitationId: invitation.invitationId,
        expectedRevision: invitation.revision,
        requestId: randomUUID(),
      }
    );
    expect(accepted.isError).toBe(false);
  };

  const headRevision = () =>
    readTestWorkspaceNotebookSelection(dataRoot, workspaceId).notebook.publishedRevision();

  return {
    dataRoot,
    coreDb,
    store,
    workspaceId,
    ownerUserId,
    ops,
    user1Token,
    user2Account,
    user2Token,
    createResponses,
    callApp,
    callMcp,
    inviteAndJoin,
    issueReadOnlyWorkspaceToken,
    issueFixedWritableWorkspaceToken,
    headRevision,
  };
}

describe('desktop integration Knowledge contributions through /mcp with User Tokens', () => {
  it('supports direct Source registration and Page authorship without a Knowledge Manager run, cross-User retrieval, read-only refusal, removal, attribution, and issuer revocation', async () => {
    const f = await fixture();
    const expectedProducer: ActorRef = {
      kind: 'integration',
      id: f.user1Token.tokenId,
      responsibleUserId: f.ownerUserId,
    };

    // 1. Direct Source registration through /mcp with User 1's User Token.
    const sourceText = 'Cobalt release checklist uses deterministic builds and signed artifacts.';
    const registered = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.source.register',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Release checklist source',
        content: sourceText,
      }
    );
    expect(registered.httpStatus).toBe(200);
    expect(registered.isError).toBe(false);
    const registeredSource = registered.body.source as { id: string; contentDigest: string };
    expect(registeredSource.id).toMatch(/^ks_/);
    const sourceRef = `source:${registeredSource.id}@${registeredSource.contentDigest}`;

    // 2. Direct Page creation through /mcp without any Knowledge Manager run.
    // Even if the caller submits review_state: accepted, publication normalizes it to delegated.
    const createBase = f.headRevision();
    const createInput = {
      workspaceId: f.workspaceId,
      requestId: randomUUID(),
      baseRevision: createBase,
      path: 'cobalt-release.md',
      content: pageBytes(
        f.workspaceId,
        'Cobalt release checklist',
        'Deterministic cobalt builds produce signed release artifacts.',
        [sourceRef],
        'accepted'
      ),
      summary: 'Create cobalt release checklist page from desktop integration.',
    };
    const created = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.notebook.create',
      createInput
    );
    expect(created.httpStatus).toBe(200);
    expect(created.isError).toBe(false);
    const createdRevision = created.body.notebookRevision as string;
    expect(created.body.changedPageIds).toEqual(['cobalt-release']);

    // Replaying the same integration create request returns the exact committed revision.
    const replayedCreate = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.notebook.create',
      createInput
    );
    expect(replayedCreate.isError).toBe(false);
    expect(replayedCreate.body.notebookRevision).toBe(createdRevision);

    // 3. Direct Page update through /mcp without any Knowledge Manager run.
    const updated = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.notebook.update',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        baseRevision: createdRevision,
        changes: [
          {
            path: 'cobalt-release.md',
            content: pageBytes(
              f.workspaceId,
              'Cobalt release checklist',
              'Deterministic cobalt builds produce signed release artifacts and verified checksums.',
              [sourceRef],
              'user-authored'
            ),
          },
        ],
        summary: 'Add checksum verification note from desktop integration.',
      }
    );
    expect(updated.httpStatus).toBe(200);
    expect(updated.isError).toBe(false);
    const updatedRevision = updated.body.notebookRevision as string;

    // No Knowledge Manager run was needed for direct authorship.
    expect(f.createResponses).not.toHaveBeenCalled();

    // Verify published bytes carry delegated review_state and externallyInfluenced provenance.
    const { notebook } = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspaceId);
    const updatedDoc = parseOkfDocument({
      path: 'cobalt-release.md',
      content: notebook.readRevision(updatedRevision, ['cobalt-release.md']).files[
        'cobalt-release.md'
      ]!,
    });
    expect(updatedDoc.ok).toBe(true);
    expect(updatedDoc.document!.frontmatter.review_state).toBe('delegated');
    expect(notebook.inspectRevision(updatedRevision).metadata.externallyInfluenced).toBe(true);
    expect(notebook.inspectRevision(updatedRevision).metadata.producer).toEqual(expectedProducer);

    // 4. Non-member User 2 is refused before joining the Workspace.
    const nonMemberRetrieval = await f.callMcp(
      f.user2Token.secret,
      'openkit_call',
      'knowledge.retrieval',
      { workspaceId: f.workspaceId, query: 'cobalt signed artifacts' }
    );
    expect(nonMemberRetrieval.isError).toBe(true);
    expect(nonMemberRetrieval.body.status).toBe(403);

    // 5. Invite User 2 and accept through /mcp; User 2 retrieves the published content and attribution.
    await f.inviteAndJoin(f.user2Account, f.user2Token.secret);

    const retrieved = await f.callMcp(f.user2Token.secret, 'openkit_call', 'knowledge.retrieval', {
      workspaceId: f.workspaceId,
      query: 'cobalt checksums',
    });
    expect(retrieved.httpStatus).toBe(200);
    expect(retrieved.isError, JSON.stringify(retrieved.body)).toBe(false);
    const selected = retrieved.body.selected as Array<{ reference: { objectId: string } }>;
    expect(selected.map((entry) => entry.reference.objectId)).toContain('cobalt-release');

    const listed = await f.callMcp(f.user2Token.secret, 'openkit_read', 'knowledge.notebook.list', {
      workspaceId: f.workspaceId,
    });
    expect(listed.isError).toBe(false);
    const listedPages = listed.body.pages as Array<{ id: string; content: string }>;
    expect(listedPages.find((page) => page.id === 'cobalt-release')?.content).toContain(
      'verified checksums'
    );

    const sourceRead = await f.callMcp(
      f.user2Token.secret,
      'openkit_read',
      'knowledge.source.read',
      { workspaceId: f.workspaceId, sourceId: registeredSource.id }
    );
    expect(sourceRead.isError).toBe(false);
    expect((sourceRead.body.source as { id: string }).id).toBe(registeredSource.id);

    // Attribution reads back as the exact integration under its User across Source and Page commits.
    const history = await f.callMcp(
      f.user2Token.secret,
      'openkit_read',
      'knowledge.notebook.history',
      { workspaceId: f.workspaceId }
    );
    expect(history.isError).toBe(false);
    const revisions = history.body.revisions as Array<{
      revision: string;
      availability: string;
      producer?: ActorRef;
      changedPaths?: string[];
    }>;
    const sourceCommit = revisions.find((entry) =>
      entry.changedPaths?.includes(`@sources/${registeredSource.id}.md`)
    );
    const createCommit = revisions.find((entry) => entry.revision === createdRevision);
    const updateCommit = revisions.find((entry) => entry.revision === updatedRevision);
    expect(sourceCommit?.producer).toEqual(expectedProducer);
    expect(createCommit?.producer).toEqual(expectedProducer);
    expect(updateCommit?.producer).toEqual(expectedProducer);

    // Audit also retains the integration identity under its responsible User.
    const audit = await f.callMcp(f.user2Token.secret, 'openkit_read', 'audit.workspace-list', {
      workspaceId: f.workspaceId,
    });
    expect(audit.isError).toBe(false);
    const auditItems = audit.body.auditEvents as Array<{ action: string; actor?: ActorRef }>;
    expect(
      auditItems.some(
        (event) =>
          event.action === 'knowledge.source.register' &&
          event.actor?.kind === 'integration' &&
          event.actor.id === f.user1Token.tokenId &&
          event.actor.responsibleUserId === f.ownerUserId
      )
    ).toBe(true);
    expect(
      auditItems.some(
        (event) =>
          event.action === 'knowledge.notebook.create' &&
          event.actor?.kind === 'integration' &&
          event.actor.id === f.user1Token.tokenId &&
          event.actor.responsibleUserId === f.ownerUserId
      )
    ).toBe(true);

    // 6. A read-only member credential is refused on all Knowledge writes, while reads still succeed.
    const readOnlyToken = await f.issueReadOnlyWorkspaceToken(f.user2Account.userId, f.workspaceId);
    const roList = await f.callMcp(
      readOnlyToken.secret,
      'openkit_read',
      'knowledge.notebook.list',
      { workspaceId: f.workspaceId }
    );
    expect(roList.isError).toBe(false);

    for (const [operation, input] of [
      [
        'knowledge.source.register',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          kind: 'document',
          title: 'Denied source',
          content: 'Should not register.',
        },
      ],
      [
        'knowledge.notebook.create',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          path: 'denied.md',
          content: pageBytes(f.workspaceId, 'Denied', 'Should not publish.'),
          summary: 'Denied create',
        },
      ],
      [
        'knowledge.notebook.update',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          changes: [
            {
              path: 'cobalt-release.md',
              content: pageBytes(f.workspaceId, 'Cobalt release checklist', 'Tampered', [
                sourceRef,
              ]),
            },
          ],
          summary: 'Denied update',
        },
      ],
      [
        'knowledge.proposal.draft',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          knowledgePageId: 'denied-proposal',
          canonicalPageBytes: pageBytes(
            f.workspaceId,
            'Denied proposal',
            'Should not propose.',
            [sourceRef],
            'accepted'
          ),
          contentDigest: sha256(
            pageBytes(
              f.workspaceId,
              'Denied proposal',
              'Should not propose.',
              [sourceRef],
              'accepted'
            )
          ),
          sourceReferences: [sourceRef],
          rationale: 'Denied proposal draft',
          confidence: 0.7,
        },
      ],
      [
        'knowledge.tell',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          content: 'Denied tell input.',
          sources: [],
        },
      ],
    ] as const) {
      const denied = await f.callMcp(
        readOnlyToken.secret,
        'openkit_call',
        operation,
        input as Record<string, unknown>
      );
      expect(denied.isError, `Expected read-only refusal for ${operation}`).toBe(true);
      expect(denied.body.status, `Expected 403 for ${operation}`).toBe(403);
    }

    // 6b. A server-admin Token (even with delegation enabled) is NOT admitted as a desktop Knowledge contributor or threadless reader.
    const adminMcpWrite = await f.callMcp(
      f.ops.secret,
      'openkit_call',
      'knowledge.source.register',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Admin denied source',
        content: 'Server-admin bearer must not contribute Knowledge.',
      }
    );
    expect(adminMcpWrite.httpStatus).toBe(403);
    const adminAppSource = await f.callApp(
      'knowledge.source.register',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Admin denied source via app api',
        content: 'Server-admin bearer must not contribute Knowledge.',
      },
      { bearer: f.ops.secret }
    );
    expect(adminAppSource.status).toBe(403);
    const adminAppCreate = await f.callApp(
      'knowledge.notebook.create',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        baseRevision: updatedRevision,
        path: 'admin-denied.md',
        content: pageBytes(f.workspaceId, 'Admin denied', 'Should not publish.'),
        summary: 'Admin denied create',
      },
      { bearer: f.ops.secret }
    );
    expect(adminAppCreate.status).toBe(403);
    const adminAppRetrieval = await f.callApp(
      'knowledge.retrieval',
      {
        workspaceId: f.workspaceId,
        query: 'cobalt release',
        limit: 5,
      },
      { bearer: f.ops.secret }
    );
    expect(adminAppRetrieval.status).toBe(400);

    // 6c. A fixed writable Workspace integration Token (scope=workspace) for the same eligible owner is NOT admitted as a Knowledge producer (reads still work; zero Source, Page or proposal created).
    const fixedWritableToken = await f.issueFixedWritableWorkspaceToken(
      f.ownerUserId,
      f.workspaceId
    );
    const fixedList = await f.callMcp(
      fixedWritableToken.secret,
      'openkit_read',
      'knowledge.notebook.list',
      { workspaceId: f.workspaceId }
    );
    expect(fixedList.isError).toBe(false);
    const fixedRetrieval = await f.callMcp(
      fixedWritableToken.secret,
      'openkit_call',
      'knowledge.retrieval',
      { workspaceId: f.workspaceId, query: 'cobalt release', limit: 5 }
    );
    expect(fixedRetrieval.isError).toBe(false);

    const sourcesBeforeFixed = (
      (
        await f.callMcp(f.user2Token.secret, 'openkit_read', 'knowledge.source.list', {
          workspaceId: f.workspaceId,
        })
      ).body.items as Array<{ id: string }>
    ).length;
    const revisionBeforeFixed = f.headRevision();
    const proposalsBeforeFixed = f.store.listKnowledgeProposals(f.workspaceId).length;

    for (const [operation, input] of [
      [
        'knowledge.source.register',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          kind: 'document',
          title: 'Fixed scope denied source',
          content: 'Fixed Workspace token must not register a Source.',
        },
      ],
      [
        'knowledge.notebook.create',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          path: 'fixed-denied.md',
          content: pageBytes(f.workspaceId, 'Fixed denied', 'Should not publish.'),
          summary: 'Fixed scope denied create',
        },
      ],
      [
        'knowledge.notebook.update',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          changes: [
            {
              path: 'cobalt-release.md',
              content: pageBytes(f.workspaceId, 'Cobalt release checklist', 'Fixed tampered', [
                sourceRef,
              ]),
            },
          ],
          summary: 'Fixed scope denied update',
        },
      ],
      [
        'knowledge.proposal.draft',
        {
          workspaceId: f.workspaceId,
          requestId: randomUUID(),
          baseRevision: updatedRevision,
          knowledgePageId: 'fixed-denied-proposal',
          canonicalPageBytes: pageBytes(
            f.workspaceId,
            'Fixed denied proposal',
            'Should not propose.',
            [sourceRef],
            'accepted'
          ),
          contentDigest: sha256(
            pageBytes(
              f.workspaceId,
              'Fixed denied proposal',
              'Should not propose.',
              [sourceRef],
              'accepted'
            )
          ),
          sourceReferences: [sourceRef],
          rationale: 'Fixed scope denied proposal draft',
          confidence: 0.7,
        },
      ],
    ] as const) {
      const denied = await f.callMcp(
        fixedWritableToken.secret,
        'openkit_call',
        operation,
        input as Record<string, unknown>
      );
      expect(denied.isError, `Expected fixed workspace-scope refusal for ${operation}`).toBe(true);
      expect(
        [400, 403],
        `Expected 400 or 403 for fixed workspace-scope ${operation}, got ${JSON.stringify(denied.body)}`
      ).toContain(denied.body.status);
    }

    const sourcesAfterFixed = (
      (
        await f.callMcp(f.user2Token.secret, 'openkit_read', 'knowledge.source.list', {
          workspaceId: f.workspaceId,
        })
      ).body.items as Array<{ id: string }>
    ).length;
    const proposalsAfterFixed = f.store.listKnowledgeProposals(f.workspaceId).length;
    expect(sourcesAfterFixed).toBe(sourcesBeforeFixed);
    expect(f.headRevision()).toBe(revisionBeforeFixed);
    expect(proposalsAfterFixed).toBe(proposalsBeforeFixed);

    // 7. Once removed from the Workspace, User 2 can no longer retrieve or read Knowledge.
    const removed = await f.callApp(
      'workspace.member-remove',
      {
        workspaceId: f.workspaceId,
        targetUserId: f.user2Account.userId,
        expectedRevision: 1,
        requestId: randomUUID(),
      },
      { sessionUserId: f.ownerUserId }
    );
    expect(removed.status).toBe(200);

    for (const [toolName, operation, input] of [
      ['openkit_call', 'knowledge.retrieval', { workspaceId: f.workspaceId, query: 'cobalt' }],
      ['openkit_read', 'knowledge.notebook.list', { workspaceId: f.workspaceId }],
      ['openkit_read', 'knowledge.notebook.history', { workspaceId: f.workspaceId }],
      ['openkit_read', 'knowledge.source.list', { workspaceId: f.workspaceId }],
      [
        'openkit_read',
        'knowledge.source.read',
        { workspaceId: f.workspaceId, sourceId: registeredSource.id },
      ],
    ] as const) {
      const denied = await f.callMcp(
        f.user2Token.secret,
        toolName,
        operation,
        input as Record<string, unknown>
      );
      expect(denied.isError, `Expected removed-member refusal for ${operation}`).toBe(true);
      expect(denied.body.status, `Expected 403 after removal for ${operation}`).toBe(403);
    }

    // 8. Revoking User 1's issuer Token immediately stops User 1's integration from writing.
    revokeOpenKitAccessTokenRecord(f.coreDb, f.ops.tokenId);
    const revokedWrite = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.source.register',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'After issuer revocation',
        content: 'Must be refused.',
      }
    );
    expect(revokedWrite.httpStatus).toBe(401);
    expect(revokedWrite.isError).toBe(true);
  });

  it('keeps Human Review required where configured, preserves integration producer on proposal publication, and refuses human-only decisions from integrations', async () => {
    const f = await fixture({ reviewRequiredPageIds: ['guarded-policy'] });
    await f.inviteAndJoin(f.user2Account, f.user2Token.secret);
    const expectedProducer: ActorRef = {
      kind: 'integration',
      id: f.user1Token.tokenId,
      responsibleUserId: f.ownerUserId,
    };

    const policySource = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.source.register',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Deployment policy memo',
        content: 'All production deployments require two human reviewers.',
      }
    );
    expect(policySource.isError, JSON.stringify(policySource.body)).toBe(false);
    const registeredPolicySource = policySource.body.source as {
      id: string;
      contentDigest: string;
    };
    const policySourceRef = `source:${registeredPolicySource.id}@${registeredPolicySource.contentDigest}`;

    const baseRevision = f.headRevision();
    const candidateBytes = pageBytes(
      f.workspaceId,
      'Guarded policy',
      'All production deployments require two human reviewers.',
      [policySourceRef],
      'accepted'
    );

    // Direct create on a review-required page is refused with review_required.
    const directBlocked = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.notebook.create',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        baseRevision,
        path: 'guarded-policy.md',
        content: candidateBytes,
        summary: 'Attempt direct publish on guarded page.',
      }
    );
    expect(directBlocked.isError).toBe(true);
    expect(directBlocked.body.code).toBe('review_required');
    expect(directBlocked.body.status).toBe(409);

    // Drafting a Proposal through /mcp succeeds and attributes the integration producer.
    const drafted = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.proposal.draft',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        baseRevision,
        knowledgePageId: 'guarded-policy',
        canonicalPageBytes: candidateBytes,
        contentDigest: sha256(candidateBytes),
        sourceReferences: [policySourceRef],
        rationale: 'Propose deployment review rule from desktop integration.',
        confidence: 0.9,
      }
    );
    expect(drafted.httpStatus).toBe(200);
    expect(drafted.isError, JSON.stringify(drafted.body)).toBe(false);
    const proposal = drafted.body.proposal as {
      id: string;
      baseRevision: string;
      candidateRevision: string;
      producer: ActorRef;
    };
    expect(proposal.producer).toEqual(expectedProducer);

    // An integration cannot approve its own Proposal or delete Notebook pages.
    const proposalDigest = f.store.knowledgeProposalDigest(f.workspaceId, proposal.id);
    const selfDecide = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.proposal.decide',
      {
        workspaceId: f.workspaceId,
        proposalId: proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        proposalDigest,
        baseRevision: proposal.baseRevision,
        candidateRevision: proposal.candidateRevision,
      }
    );
    expect(selfDecide.isError).toBe(true);
    expect(selfDecide.body.status).toBe(403);

    // Human owner approves the Proposal through the App session; publication keeps the integration producer.
    const approved = await f.callApp(
      'knowledge.proposal.decide',
      {
        workspaceId: f.workspaceId,
        proposalId: proposal.id,
        requestId: randomUUID(),
        decision: 'accepted',
        proposalDigest,
        baseRevision: proposal.baseRevision,
        candidateRevision: proposal.candidateRevision,
      },
      { sessionUserId: f.ownerUserId }
    );
    expect(approved.status).toBe(200);

    // Human-only delete stays refused for an integration.
    const publishedRevision = f.headRevision();
    const deleteAttempt = await f.callMcp(
      f.user1Token.secret,
      'openkit_call',
      'knowledge.notebook.delete',
      {
        workspaceId: f.workspaceId,
        requestId: randomUUID(),
        baseRevision: publishedRevision,
        path: 'guarded-policy.md',
        expectedContentDigest: sha256(candidateBytes),
        confirmRemoval: true,
        summary: 'Attempt delete from integration.',
      }
    );
    expect(deleteAttempt.isError).toBe(true);
    expect(deleteAttempt.body.status).toBe(403);

    // User 2 retrieves the reviewed page and reads back the integration producer in history.
    const retrieved = await f.callMcp(f.user2Token.secret, 'openkit_call', 'knowledge.retrieval', {
      workspaceId: f.workspaceId,
      query: 'two human reviewers',
    });
    expect(retrieved.isError).toBe(false);
    expect(
      (retrieved.body.selected as Array<{ reference: { objectId: string } }>).map(
        (entry) => entry.reference.objectId
      )
    ).toContain('guarded-policy');

    const history = await f.callMcp(
      f.user2Token.secret,
      'openkit_read',
      'knowledge.notebook.history',
      { workspaceId: f.workspaceId }
    );
    expect(history.isError).toBe(false);
    const publishedCommit = (
      history.body.revisions as Array<{ revision: string; producer?: ActorRef }>
    ).find((entry) => entry.revision === publishedRevision);
    expect(publishedCommit?.producer).toEqual(expectedProducer);
    expect(f.createResponses).not.toHaveBeenCalled();
  });

  it('routes knowledge.tell with new supplied text from an integration through the shared Source capture path with integration attribution', async () => {
    const f = await fixture({ maintenanceEnabled: true });
    await f.inviteAndJoin(f.user2Account, f.user2Token.secret);
    const expectedProducer: ActorRef = {
      kind: 'integration',
      id: f.user1Token.tokenId,
      responsibleUserId: f.ownerUserId,
    };

    const suppliedText =
      'Quartz staging clusters rotate ephemeral certificates every 24 hours via the local CA.';
    let step = 0;
    f.createResponses.mockImplementation(async (_provider, request) => {
      if (step === 0) {
        step += 1;
        const firstInput = JSON.stringify(request.input);
        const match = /(source:ks_[0-9a-f-]+@sha256:[0-9a-f]{64})/.exec(firstInput);
        expect(
          match,
          'Expected tell input to include the captured Source reference'
        ).not.toBeNull();
        const ref = match![1]!;
        const page = pageBytes(
          f.workspaceId,
          'Quartz certificate rotation',
          'Quartz staging clusters rotate ephemeral certificates every 24 hours via the local CA.',
          [ref],
          'delegated'
        );
        return toolCall('knowledge.notebook-workspace.update', {
          script: `cat > quartz-certs.md <<'PAGE'\n${page}PAGE\nprintf '\\n[Quartz certificate rotation](quartz-certs.md)\\n' >> index.md`,
        });
      }
      if (step === 1) {
        step += 1;
        return toolCall('knowledge.notebook.update', {
          summary: 'Integrate quartz certificate rotation knowledge.',
        });
      }
      step += 1;
      return toolCall('knowledge.result', {
        summary: 'Published quartz certificate rotation page.',
      });
    });

    const told = await f.callMcp(f.user1Token.secret, 'openkit_call', 'knowledge.tell', {
      workspaceId: f.workspaceId,
      requestId: randomUUID(),
      content: suppliedText,
      sources: [],
    });
    expect(told.httpStatus).toBe(200);
    expect(told.isError, JSON.stringify(told.body)).toBe(false);
    expect(told.body.outcome, JSON.stringify(told.body)).toBe('published');
    expect(f.createResponses).toHaveBeenCalledTimes(3);

    // Captured Source is visible to User 2 and its capture commit keeps the integration producer (not agent).
    const sourcesList = await f.callMcp(
      f.user2Token.secret,
      'openkit_read',
      'knowledge.source.list',
      { workspaceId: f.workspaceId }
    );
    expect(sourcesList.isError).toBe(false);
    const sources = sourcesList.body.items as Array<{ id: string; contentDigest: string }>;
    const captured = sources.find((item) => item.contentDigest === sha256(suppliedText));
    expect(captured).toBeDefined();

    const history = await f.callMcp(
      f.user2Token.secret,
      'openkit_read',
      'knowledge.notebook.history',
      { workspaceId: f.workspaceId }
    );
    expect(history.isError).toBe(false);
    const revisions = history.body.revisions as Array<{
      revision: string;
      producer?: ActorRef;
      changedPaths?: string[];
    }>;
    const captureCommit = revisions.find((entry) =>
      entry.changedPaths?.includes(`@sources/${captured!.id}.md`)
    );
    expect(captureCommit?.producer).toEqual(expectedProducer);
    const { notebook } = readTestWorkspaceNotebookSelection(f.dataRoot, f.workspaceId);
    expect(notebook.inspectRevision(captureCommit!.revision).metadata.externallyInfluenced).toBe(
      true
    );

    // User 2 retrieves the published Knowledge page through /mcp.
    const retrieved = await f.callMcp(f.user2Token.secret, 'openkit_call', 'knowledge.retrieval', {
      workspaceId: f.workspaceId,
      query: 'quartz ephemeral certificates',
    });
    expect(retrieved.isError).toBe(false);
    expect(
      (retrieved.body.selected as Array<{ reference: { objectId: string } }>).map(
        (entry) => entry.reference.objectId
      )
    ).toContain('quartz-certs');

    // Control: a fixed writable Workspace Token (scope=workspace) for the same eligible owner cannot capture fresh supplied text via knowledge.tell.
    const fixedWritableToken = await f.issueFixedWritableWorkspaceToken(
      f.ownerUserId,
      f.workspaceId
    );
    const sourcesBeforeFixedTell = (
      (
        await f.callMcp(f.user2Token.secret, 'openkit_read', 'knowledge.source.list', {
          workspaceId: f.workspaceId,
        })
      ).body.items as Array<{ id: string }>
    ).length;
    const revisionBeforeFixedTell = f.headRevision();
    const responsesBeforeFixedTell = f.createResponses.mock.calls.length;
    const fixedTell = await f.callMcp(fixedWritableToken.secret, 'openkit_call', 'knowledge.tell', {
      workspaceId: f.workspaceId,
      requestId: randomUUID(),
      content: 'Fixed workspace-scope tell input must not be captured as a Source.',
      sources: [],
    });
    expect(
      fixedTell.isError || fixedTell.body.outcome === 'failed',
      `Expected fixed workspace-scope tell refusal/failure, got ${JSON.stringify(fixedTell.body)}`
    ).toBe(true);
    expect(f.createResponses).toHaveBeenCalledTimes(responsesBeforeFixedTell);
    const sourcesAfterFixedTell = (
      (
        await f.callMcp(f.user2Token.secret, 'openkit_read', 'knowledge.source.list', {
          workspaceId: f.workspaceId,
        })
      ).body.items as Array<{ id: string }>
    ).length;
    expect(sourcesAfterFixedTell).toBe(sourcesBeforeFixedTell);
    expect(f.headRevision()).toBe(revisionBeforeFixedTell);
  });
});
