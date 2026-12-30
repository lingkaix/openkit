// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { ConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { afterAll, describe, expect, it } from 'vitest';
import { computeConnectorProposalDigest } from '../catalog/connector-compiler.js';
import { prepareOperation } from '../operation-admission.js';
import { openBoundMcpCredentials } from '../runtime/team-tool-credentials.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { eventually } from '../test-support/outside-host.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  type RegisteredTool,
  registerTool,
} from '../test-support/stored-credentials.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createServerMcpOperationImplementations } from './server-mcp-operations.js';

let upstream: McpHttpStub | undefined;

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

const RECORDS_ENDPOINT = 'https://records.example.invalid/api';
const RECORDS_CONNECTOR_DECLARATION: ConnectorDeclaration = {
  kind: 'http-openapi',
  authentication: { kind: 'none' },
  connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
  actions: [
    {
      id: 'records',
      purpose: 'Read record data',
      effect: 'read',
      objectType: 'Record',
      targets: ['orgSlug'],
      dataClass: 'workspace',
      openapi: {
        method: 'GET',
        path: '/orgs/{org}/records',
        parameters: [
          { name: 'org', in: 'path', required: true, schema: { connectionField: 'orgSlug' } },
        ],
        response: {
          successStatus: [200],
          schema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                maxItems: 5,
                items: {
                  type: 'object',
                  properties: {
                    recordId: { type: 'string', maxLength: 64 },
                  },
                  required: ['recordId'],
                },
              },
            },
            required: ['items'],
          },
        },
      },
    },
  ],
};

type PreviewCredentialBinding = {
  readonly slot: string;
  readonly vaultGrantId: string;
  readonly sink: { readonly kind: 'header'; readonly name: string };
  readonly presentation?: 'bearer';
};

type PreviewUseRecord = {
  readonly materialVersion: number | null;
  readonly grantId: string | null;
  readonly deliveredAt?: string | null;
  readonly outcome: string;
};

type PreviewAuditEvent = {
  readonly action: string;
  readonly outcome: string;
  readonly summary: string;
};

function expectSameRequestCredentialFields(
  headers: readonly Headers[],
  token: string,
  session: string
): void {
  const credentialed = headers.filter(
    (entry) => entry.get('authorization') !== null || entry.get('x-session') !== null
  );
  expect(credentialed.length).toBeGreaterThan(0);
  for (const entry of credentialed) {
    expect(entry.get('authorization')).toBe(`Bearer ${token}`);
    expect(entry.get('x-session')).toBe(session);
  }
}

function expectDeliveredGrant(
  records: readonly PreviewUseRecord[],
  grantId: string,
  version: number
): void {
  expect(
    records.filter(
      (record) =>
        record.grantId === grantId &&
        record.materialVersion === version &&
        record.outcome === 'succeeded' &&
        record.deliveredAt != null
    ).length
  ).toBeGreaterThan(0);
}

async function expectTemporarySessionClosed(upstream: McpHttpStub, before: number): Promise<void> {
  const sessionIds = [
    ...new Set(
      upstream.observedHeaders
        .slice(before)
        .map((headers) => headers.get('mcp-session-id'))
        .filter((id): id is string => Boolean(id))
    ),
  ];
  expect(sessionIds.length).toBeGreaterThan(0);
  for (const sessionId of sessionIds) {
    const reply = await fetch(upstream.url, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(reply.status).toBe(404);
  }
}

async function previewDiscovery(
  core: Core,
  caller: Caller,
  upstream: McpHttpStub,
  tool: RegisteredTool,
  credentialBindings: readonly PreviewCredentialBinding[],
  overrides: {
    readonly expectedReadSet?: RegisteredTool['readSet'];
    readonly timeoutMs?: number;
  } = {}
): Promise<{ readonly reply: Reply; readonly presented: readonly (string | null)[] }> {
  const before = upstream.observedHeaders.length;
  const reply = await core.call(
    'administration.mcp-discovery-preview',
    {
      catalogScope: tool.scope,
      mcpId: tool.mcpId,
      versionDigest: tool.versionDigest,
      expectedReadSet: overrides.expectedReadSet ?? tool.readSet,
      expectedBindingRevision: null,
      credentialBindings,
      timeoutMs: overrides.timeoutMs ?? 10_000,
    },
    caller
  );
  const presented = upstream.observedHeaders
    .slice(before)
    .map((headers) => headers.get('authorization'));
  return { reply, presented };
}

const stageReviewFields = (entryId: string, declaration = RECORDS_CONNECTOR_DECLARATION) => ({
  proposedEndpoint: RECORDS_ENDPOINT,
  expectedProposalDigest: computeConnectorProposalDigest({
    entryId,
    endpoint: RECORDS_ENDPOINT,
    declaration,
  }),
});

describe('Workspace-scoped administration MCP preview and connector operations (A-VLT-13, A-POL-23)', () => {
  it('runs Workspace and Server connector stage/inspect, Server/shared MCP catalog ops, and Workspace MCP preview off-Main without 503, and refuses after Workspace archive', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    upstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, owner, administrator } = team;
    const operator = await openOperator(core, administrator);

    const workspaceScope = { kind: 'workspace', workspaceId } as const;
    const serverScope = { kind: 'server' } as const;

    // 1. Workspace connector inspect (missing) and Workspace-scoped http-openapi stage refusal (Server-only guard).
    const missingWsConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: workspaceScope, entryId: 'records-ws' },
      operator
    );
    expect(missingWsConnector.status, missingWsConnector.raw).toBe(404);

    const workspaceBase = ok(await core.call('catalog.read', { workspaceId }, operator)).readSet;
    const refusedWsStageWithReview = await core.call(
      'administration.connector-stage',
      {
        catalogScope: workspaceScope,
        entryId: 'records-ws',
        expectedReadSet: workspaceBase,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-ws'),
      },
      operator
    );
    expect(refusedWsStageWithReview.status, refusedWsStageWithReview.raw).toBe(400);
    expect(refusedWsStageWithReview.body?.code).toBe('invalid_request');

    const refusedWsStage = await core.call(
      'administration.connector-stage',
      {
        catalogScope: workspaceScope,
        entryId: 'records-ws',
        expectedReadSet: workspaceBase,
        declaration: RECORDS_CONNECTOR_DECLARATION,
      },
      operator
    );
    expect(refusedWsStage.status, refusedWsStage.raw).toBe(409);
    expect(refusedWsStage.body?.code).toBe('conflict');

    const wsAfterRefusedStage = ok(await core.call('catalog.read', { workspaceId }, operator));
    expect(wsAfterRefusedStage.revision).toBe(0);
    const stillMissingWsConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: workspaceScope, entryId: 'records-ws' },
      operator
    );
    expect(stillMissingWsConnector.status, stillMissingWsConnector.raw).toBe(404);

    // 2. Server connector control: missing -> stage at revision 0 -> inspect at revision 1 (A2).
    const missingServerConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: serverScope, entryId: 'records-srv' },
      operator
    );
    expect(missingServerConnector.status, missingServerConnector.raw).toBe(404);

    const stagedServer = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: serverScope,
          entryId: 'records-srv',
          expectedReadSet: ok(await core.call('administration.server-mcp-list', {}, operator))
            .readSet,
          declaration: RECORDS_CONNECTOR_DECLARATION,
          ...stageReviewFields('records-srv'),
        },
        operator
      )
    );
    expect(stagedServer.revision).toBe(1);
    const inspectedServer = ok(
      await core.call(
        'administration.connector-inspect',
        { catalogScope: serverScope, entryId: 'records-srv' },
        operator
      )
    );
    expect(inspectedServer.revision).toBe(1);
    expect(inspectedServer.entry.id).toBe('records-srv');

    // 3. Server MCP create/read + Workspace shared-mcp list/set-disabled run cleanly off-Main (A2).
    const serverTool = await registerTool(core, operator, serverScope, upstream.url);
    const serverRead = ok(
      await core.call('administration.server-mcp-read', { mcpId: serverTool.mcpId }, operator)
    );
    expect(serverRead.entry.id).toBe(serverTool.mcpId);
    const sharedBefore = ok(
      await core.call('catalog.shared-mcp-list', { workspaceId }, owner.session)
    );
    expect(sharedBefore.revision).toBe(0);
    expect(sharedBefore.items.some((item: { id: string }) => item.id === serverTool.mcpId)).toBe(
      true
    );
    const sharedDisabled = ok(
      await core.call(
        'catalog.shared-mcp-set-disabled',
        {
          workspaceId,
          mcpId: serverTool.mcpId,
          expectedReadSet: sharedBefore.readSet,
          disabled: true,
        },
        operator
      )
    );
    expect(sharedDisabled.revision).toBe(1);

    // 4. Active Workspace MCP preview succeeds through real admission and delivers the Workspace secret.
    const wsTool = await registerTool(core, operator, workspaceScope, upstream.url);
    const { referenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'mcp-credential', material: 'ws-preview-secret' },
        operator
      )
    );
    const { grantId } = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId,
          injectionPath: 'gateway-only',
          destination: new URL(upstream.url).origin,
        },
        operator
      )
    );
    const activePreview = await presentCredential(core, operator, upstream, wsTool, grantId);
    expect(activePreview.reply.status, activePreview.reply.raw).toBe(200);
    expect(activePreview.presented).toContain('Bearer ws-preview-secret');

    // 5. Archived Workspace refuses preview, connector stage, and connector inspect cleanly (never 503).
    const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
    await eventually('workspace archive', async () =>
      (await archive()).body?.state === 'archived' ? true : undefined
    );
    const archivedPreview = await presentCredential(core, operator, upstream, wsTool, grantId);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).toBeGreaterThanOrEqual(400);
    expect(archivedPreview.reply.status, archivedPreview.reply.raw).not.toBe(503);
    expect(archivedPreview.presented).toEqual([]);

    const archivedStage = await core.call(
      'administration.connector-stage',
      {
        catalogScope: workspaceScope,
        entryId: 'records-ws-after-archive',
        expectedReadSet: wsTool.readSet,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-ws-after-archive'),
      },
      operator
    );
    expect(archivedStage.status, archivedStage.raw).toBeGreaterThanOrEqual(400);
    expect(archivedStage.status, archivedStage.raw).not.toBe(503);
  });

  it('keeps preview admission, same-version delivery, temporary cleanup, Audit, and safe errors', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const localUpstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { workspaceId, administrator, member } = team;
      const operator = await openOperator(core, administrator);
      const workspaceScope = { kind: 'workspace', workspaceId } as const;
      const origin = new URL(localUpstream.url).origin;
      const firstToken = `preview-token-${randomUUID()}`;
      const firstSession = `preview-session-${randomUUID()}`;
      const beforeRegistration = ok(
        await core.call('catalog.read', { workspaceId }, operator)
      ).readSet;
      const wsTool = await registerTool(core, operator, workspaceScope, localUpstream.url);
      const created = ok(
        await core.call(
          'vault.secret-create',
          {
            workspaceId,
            secretKind: 'mcp-credential',
            fields: [
              { id: 'token', type: 'concealed', value: firstToken },
              { id: 'session', type: 'concealed', value: firstSession },
            ],
            destinations: [origin],
          },
          administrator.session
        )
      );
      expect(created.currentVersion).toBe(1);
      const tokenGrant = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: created.referenceId,
            field: 'token',
            injectionPath: 'gateway-only',
            destination: origin,
          },
          administrator.session
        )
      );
      const sessionGrant = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: created.referenceId,
            field: 'session',
            injectionPath: 'gateway-only',
            destination: origin,
          },
          administrator.session
        )
      );
      const bindings: readonly PreviewCredentialBinding[] = [
        {
          slot: 'token',
          vaultGrantId: tokenGrant.grantId,
          sink: { kind: 'header', name: 'Authorization' },
          presentation: 'bearer',
        },
        {
          slot: 'session',
          vaultGrantId: sessionGrant.grantId,
          sink: { kind: 'header', name: 'X-Session' },
        },
      ];

      const memberPreview = await previewDiscovery(
        core,
        member.session,
        localUpstream,
        wsTool,
        bindings
      );
      expect(memberPreview.reply.status, memberPreview.reply.raw).toBe(403);
      expect(memberPreview.presented).toEqual([]);
      expect(memberPreview.reply.raw).not.toContain(firstToken);
      expect(memberPreview.reply.raw).not.toContain(firstSession);

      const stalePreview = await previewDiscovery(core, operator, localUpstream, wsTool, bindings, {
        expectedReadSet: beforeRegistration,
      });
      expect(stalePreview.reply.status, stalePreview.reply.raw).toBe(409);
      expect(stalePreview.reply.body?.code).toBe('conflict');
      expect(stalePreview.presented).toEqual([]);
      expect(stalePreview.reply.raw).not.toContain(firstToken);
      expect(stalePreview.reply.raw).not.toContain(firstSession);

      const beforeSuccess = localUpstream.observedHeaders.length;
      const firstPreview = await previewDiscovery(core, operator, localUpstream, wsTool, bindings);
      expect(firstPreview.reply.status, firstPreview.reply.raw).toBe(200);
      expectSameRequestCredentialFields(
        localUpstream.observedHeaders.slice(beforeSuccess),
        firstToken,
        firstSession
      );
      expect(firstPreview.reply.raw).not.toContain(firstToken);
      expect(firstPreview.reply.raw).not.toContain(firstSession);
      await expectTemporarySessionClosed(localUpstream, beforeSuccess);

      const firstUses = ok(
        await core.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as PreviewUseRecord[];
      expectDeliveredGrant(firstUses, tokenGrant.grantId, 1);
      expectDeliveredGrant(firstUses, sessionGrant.grantId, 1);

      const audit = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
      ).auditEvents as PreviewAuditEvent[];
      expect(audit).toContainEqual(
        expect.objectContaining({
          action: 'administration.mcp-discovery-preview',
          outcome: 'succeeded',
          summary: 'Explicit temporary MCP discovery started; no tool execution is authorized.',
        })
      );
      expect(audit).toContainEqual(
        expect.objectContaining({
          action: 'administration.mcp-discovery-preview',
          outcome: 'succeeded',
          summary: 'Temporary MCP discovery completed and its connection closed; no tool executed.',
        })
      );
      expect(
        audit.filter(
          (event) =>
            event.action === 'administration.mcp-discovery-preview.delivery' &&
            event.outcome === 'succeeded'
        ).length
      ).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(audit)).not.toContain(firstToken);
      expect(JSON.stringify(audit)).not.toContain(firstSession);

      const secondToken = `preview-token-${randomUUID()}`;
      const secondSession = `preview-session-${randomUUID()}`;
      const rotated = ok(
        await core.call(
          'vault.secret-rotate',
          {
            workspaceId,
            referenceId: created.referenceId,
            fields: [
              { id: 'token', type: 'concealed', value: secondToken },
              { id: 'session', type: 'concealed', value: secondSession },
            ],
          },
          administrator.session
        )
      );
      expect(rotated.currentVersion).toBe(2);
      const beforeRotatePreview = localUpstream.observedHeaders.length;
      const secondPreview = await previewDiscovery(core, operator, localUpstream, wsTool, bindings);
      expect(secondPreview.reply.status, secondPreview.reply.raw).toBe(200);
      expectSameRequestCredentialFields(
        localUpstream.observedHeaders.slice(beforeRotatePreview),
        secondToken,
        secondSession
      );
      expect(
        localUpstream.observedHeaders
          .slice(beforeRotatePreview)
          .some((headers) => headers.get('authorization') === `Bearer ${firstToken}`)
      ).toBe(false);
      expect(
        localUpstream.observedHeaders
          .slice(beforeRotatePreview)
          .some((headers) => headers.get('x-session') === firstSession)
      ).toBe(false);
      await expectTemporarySessionClosed(localUpstream, beforeRotatePreview);
      const secondUses = ok(
        await core.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as PreviewUseRecord[];
      expectDeliveredGrant(secondUses, tokenGrant.grantId, 2);
      expectDeliveredGrant(secondUses, sessionGrant.grantId, 2);
    } finally {
      await localUpstream.close();
    }
  });

  it('withholds the complete credential set when one field is invalidated after admission and before delivery', async () => {
    const team = await seedTeam();
    const keyFilePath = await placeVaultKey(team.dataRoot);
    const localUpstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, administrator } = team;
    const { token: operatorSecret, record: operatorRecord } = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'token.set-delegation',
        { tokenId: operatorRecord.tokenId, enabled: true },
        administrator.session
      )
    );
    const operator = { authorization: `Bearer ${operatorSecret}` };
    const workspaceScope = { kind: 'workspace', workspaceId } as const;
    const origin = new URL(localUpstream.url).origin;
    const token = `late-token-${randomUUID()}`;
    const session = `late-session-${randomUUID()}`;
    const wsTool = await registerTool(core, operator, workspaceScope, localUpstream.url);
    const tokenSecret = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'mcp-credential',
          fields: [{ id: 'token', type: 'concealed', value: token }],
          destinations: [origin],
        },
        administrator.session
      )
    );
    const sessionSecret = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'mcp-credential',
          fields: [{ id: 'session', type: 'concealed', value: session }],
          destinations: [origin],
        },
        administrator.session
      )
    );
    expect(tokenSecret.currentVersion).toBe(1);
    expect(sessionSecret.currentVersion).toBe(1);
    const tokenGrant = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: tokenSecret.referenceId,
          field: 'token',
          injectionPath: 'gateway-only',
          destination: origin,
        },
        administrator.session
      )
    );
    const sessionGrant = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: sessionSecret.referenceId,
          field: 'session',
          injectionPath: 'gateway-only',
          destination: origin,
        },
        administrator.session
      )
    );
    const bindings: PreviewCredentialBinding[] = [
      {
        slot: 'token',
        vaultGrantId: tokenGrant.grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
      {
        slot: 'session',
        vaultGrantId: sessionGrant.grantId,
        sink: { kind: 'header', name: 'X-Session' },
      },
    ];
    await core.stop();

    const vault = createVaultUnlockState({ dataRoot: team.dataRoot });
    await vault.unlock({ keyFilePath });
    const runtimeConfig = await openRuntimeConfig({ dataRoot: team.dataRoot, mode: 'server' });
    const vaultOps = createVaultOperationImplementations({
      dataRoot: team.dataRoot,
      vaultUnlockState: vault,
      runtimeConfigManager: runtimeConfig,
    });
    const rotate = vaultOps['vault.secret-rotate'];
    if (!rotate) throw new Error('Vault rotate operation is unavailable.');
    let admittedContext: Parameters<typeof rotate>[1] | undefined;
    const previewOps = createServerMcpOperationImplementations({
      dataRoot: team.dataRoot,
      vaultUnlockState: vault,
      openBoundMcpCredentials: async (dataRoot, input) => {
        const credentials = await openBoundMcpCredentials(dataRoot, input);
        if (!admittedContext) throw new Error('Preview admission is missing.');
        await rotate(
          {
            workspaceId,
            referenceId: sessionSecret.referenceId,
            fields: [{ id: 'session', type: 'concealed', value: `late-session-${randomUUID()}` }],
          },
          admittedContext
        );
        return credentials;
      },
    });
    const preview = previewOps['administration.mcp-discovery-preview'];
    if (!preview) throw new Error('Preview operation is unavailable.');
    const before = localUpstream.observedHeaders.length;
    try {
      const admission = await prepareOperation(
        { dataRoot: team.dataRoot, runtimeConfig, readers: {} },
        OPERATION_DEFINITIONS['administration.mcp-discovery-preview'],
        {
          catalogScope: wsTool.scope,
          mcpId: wsTool.mcpId,
          versionDigest: wsTool.versionDigest,
          expectedReadSet: wsTool.readSet,
          expectedBindingRevision: null,
          credentialBindings: bindings,
          timeoutMs: 10_000,
        },
        {
          kind: 'public',
          actor: {
            kind: 'token',
            userId: administrator.userId,
            tokenId: operatorRecord.tokenId,
            tokenScope: 'server-admin',
          },
        }
      );
      await expect(
        admission.run(async ({ context }) => {
          if (context.kind !== 'public') throw new Error('Expected a public preview call.');
          admittedContext = context;
          return await preview(
            {
              catalogScope: wsTool.scope,
              mcpId: wsTool.mcpId,
              versionDigest: wsTool.versionDigest,
              expectedReadSet: wsTool.readSet,
              expectedBindingRevision: null,
              credentialBindings: bindings,
              timeoutMs: 10_000,
            },
            context
          );
        })
      ).rejects.toEqual(
        expect.objectContaining({
          status: 403,
          code: 'forbidden',
          message: 'MCP preview material changed.',
        })
      );
      expect(localUpstream.observedHeaders.slice(before)).toEqual([]);
    } finally {
      vault.lock();
      await shutdownCoreStorageClient(team.dataRoot);
      await shutdownFileWorker();
      await localUpstream.close();
    }

    const restarted = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const references = ok(
        await restarted.call('vault.reference-list', { workspaceId }, administrator.session)
      ).items as { readonly referenceId: string; readonly currentVersion: number }[];
      expect(
        references.find((item) => item.referenceId === tokenSecret.referenceId)?.currentVersion
      ).toBe(1);
      expect(
        references.find((item) => item.referenceId === sessionSecret.referenceId)?.currentVersion
      ).toBe(2);
      const uses = ok(
        await restarted.call('vault.use-list', { workspaceId }, administrator.session)
      ).vaultUseRecords as PreviewUseRecord[];
      expect(
        uses.filter(
          (record) =>
            (record.grantId === tokenGrant.grantId || record.grantId === sessionGrant.grantId) &&
            record.deliveredAt != null
        )
      ).toEqual([]);
      const audit = ok(
        await restarted.call(
          'audit.workspace-list',
          { workspaceId, limit: 100 },
          administrator.session
        )
      ).auditEvents as PreviewAuditEvent[];
      expect(
        audit.filter((event) => event.action === 'administration.mcp-discovery-preview.delivery')
      ).toEqual([]);
      expect(JSON.stringify(audit)).not.toContain(token);
      expect(JSON.stringify(audit)).not.toContain(session);
    } finally {
      await restarted.stop();
    }
  });

  it('derives omitted Server MCP IDs consistently, preserves completed receipts across replay and restart, rejects conflicts, and rechecks authority on replay (A1, A2)', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const localUpstream = await createMcpHttpStub();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { workspaceId, owner, administrator } = team;
      const { token: operatorSecret, record: operatorRecord } = ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            workspaceIds: [],
            ownerUserId: administrator.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      );
      ok(
        await core.call(
          'token.set-delegation',
          { tokenId: operatorRecord.tokenId, enabled: true },
          administrator.session
        )
      );
      const operator = { authorization: `Bearer ${operatorSecret}` };
      const workspaceScope = { kind: 'workspace', workspaceId } as const;
      const serverScope = { kind: 'server' } as const;

      // A1: Omit `id` on `administration.server-mcp-create` — must derive `team-tool` before
      // dispatch/publication, succeed with 200, read back, replay 200, and reject changed input 409.
      const createReqId = randomUUID();
      const createInput = {
        requestId: createReqId,
        displayName: 'Team tool',
        allowedTools: [],
        declaration: { kind: 'http' as const, endpoint: localUpstream.url },
        expectedReadSet: ok(await core.call('administration.server-mcp-list', {}, operator))
          .readSet,
      };
      const created = ok(
        await core.call('administration.server-mcp-create', createInput, operator, createReqId)
      );
      expect(created.entry.id).toBe('team-tool');
      expect(created.revision).toBe(1);
      expect(created.versionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const readBack = ok(
        await core.call('administration.server-mcp-read', { mcpId: 'team-tool' }, operator)
      );
      expect(readBack.entry.id).toBe('team-tool');
      expect(readBack.revision).toBe(1);
      expect(readBack.versions[0]?.digest).toBe(created.versionDigest);

      // Exact repeat (lost success reply) returns 200 with the same result and revision 1.
      const replayedCreate = ok(
        await core.call('administration.server-mcp-create', createInput, operator, createReqId)
      );
      expect(replayedCreate).toEqual(created);
      expect(ok(await core.call('administration.server-mcp-list', {}, operator)).revision).toBe(1);

      // Changed displayName under the same requestId returns 409 idempotency_key_conflict (not recovery_required).
      const conflictingCreate = await core.call(
        'administration.server-mcp-create',
        { ...createInput, displayName: 'Different tool' },
        operator,
        createReqId
      );
      expect(conflictingCreate.status, conflictingCreate.raw).toBe(409);
      expect(conflictingCreate.body?.code).toBe('idempotency_key_conflict');
      expect(ok(await core.call('administration.server-mcp-list', {}, operator)).revision).toBe(1);

      // Fresh requestId with stale revision still returns 409 conflict.
      const staleCreateReqId = randomUUID();
      const staleCreate = await core.call(
        'administration.server-mcp-create',
        { ...createInput, requestId: staleCreateReqId, displayName: 'Fresh tool' },
        operator,
        staleCreateReqId
      );
      expect(staleCreate.status, staleCreate.raw).toBe(409);
      expect(staleCreate.body?.code).toBe('conflict');

      // A2: Workspace-scoped http-openapi connector stage is refused (Server-only guard) without changing revision.
      const wsStageReqId = randomUUID();
      const wsStageInput = {
        requestId: wsStageReqId,
        catalogScope: workspaceScope,
        entryId: 'records-ws-receipt',
        expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-ws-receipt'),
      };
      const wsStageRefused = await core.call(
        'administration.connector-stage',
        wsStageInput,
        operator,
        wsStageReqId
      );
      expect(wsStageRefused.status, wsStageRefused.raw).toBe(400);
      expect(wsStageRefused.body?.code).toBe('invalid_request');
      expect(ok(await core.call('catalog.read', { workspaceId }, operator)).revision).toBe(0);

      const changedDeclaration: ConnectorDeclaration = {
        ...RECORDS_CONNECTOR_DECLARATION,
        actions: [
          {
            ...RECORDS_CONNECTOR_DECLARATION.actions[0]!,
            purpose: 'Read updated record data',
          },
        ],
      };

      // A2: Server connector stage completed receipt, replay, and conflict.
      const srvStageReqId = randomUUID();
      const srvStageInput = {
        requestId: srvStageReqId,
        catalogScope: serverScope,
        entryId: 'records-srv-receipt',
        expectedReadSet: readBack.readSet,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-srv-receipt'),
      };
      const srvStaged = ok(
        await core.call('administration.connector-stage', srvStageInput, operator, srvStageReqId)
      );
      expect(srvStaged.revision).toBe(2);
      expect(
        ok(
          await core.call('administration.connector-stage', srvStageInput, operator, srvStageReqId)
        )
      ).toEqual(srvStaged);
      const srvConflicting = await core.call(
        'administration.connector-stage',
        {
          ...srvStageInput,
          declaration: changedDeclaration,
          ...stageReviewFields('records-srv-receipt', changedDeclaration),
        },
        operator,
        srvStageReqId
      );
      expect(srvConflicting.status, srvConflicting.raw).toBe(409);
      expect(srvConflicting.body?.code).toBe('idempotency_key_conflict');

      // A2: Workspace `catalog.shared-mcp-set-disabled` completed receipt, replay, and conflict.
      const disableReqId = randomUUID();
      const disableInput = {
        requestId: disableReqId,
        workspaceId,
        mcpId: 'team-tool',
        expectedReadSet: ok(await core.call('catalog.shared-mcp-list', { workspaceId }, operator))
          .readSet,
        disabled: true,
      };
      const disabled = ok(
        await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId)
      );
      expect(disabled.revision).toBe(1);
      expect(
        ok(await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId))
      ).toEqual(disabled);
      const disableConflict = await core.call(
        'catalog.shared-mcp-set-disabled',
        { ...disableInput, disabled: false },
        operator,
        disableReqId
      );
      expect(disableConflict.status, disableConflict.raw).toBe(409);
      expect(disableConflict.body?.code).toBe('idempotency_key_conflict');

      // A2: Full Core restart preserves receipts and replays exact results without advancing revisions.
      await core.stop();
      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

      expect(
        ok(await core.call('administration.server-mcp-create', createInput, operator, createReqId))
      ).toEqual(created);
      expect(
        ok(
          await core.call('administration.connector-stage', srvStageInput, operator, srvStageReqId)
        )
      ).toEqual(srvStaged);
      expect(
        ok(await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId))
      ).toEqual(disabled);

      // A-PRT-105..106 (round 4 A1): later valid edits keep earlier replays valid while losing
      // either scope's canonical catalog.json refuses replay with 409 recovery_required without
      // republishing the missing catalog file.
      const srvDisableReqId = randomUUID();
      const srvDisabled = ok(
        await core.call(
          'administration.connector-disable',
          {
            requestId: srvDisableReqId,
            catalogScope: { kind: 'server' },
            entryId: 'records-srv-receipt',
            expectedReadSet: srvStaged.readSet,
          },
          operator,
          srvDisableReqId
        )
      );
      expect(srvDisabled.revision).toBe(3);
      const wsReEnableReqId = randomUUID();
      const wsReEnabled = ok(
        await core.call(
          'catalog.shared-mcp-set-disabled',
          {
            requestId: wsReEnableReqId,
            workspaceId,
            mcpId: 'team-tool',
            expectedReadSet: ok(
              await core.call('catalog.shared-mcp-list', { workspaceId }, operator)
            ).readSet,
            disabled: false,
          },
          operator,
          wsReEnableReqId
        )
      );
      expect(wsReEnabled.revision).toBe(2);

      // Legitimate later edits in both scopes preserve exact replays of earlier commands.
      expect(
        ok(
          await core.call('administration.connector-stage', srvStageInput, operator, srvStageReqId)
        )
      ).toEqual(srvStaged);
      expect(
        ok(await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId))
      ).toEqual(disabled);

      // A2: Authority recheck on replay — archived Workspace refuses Workspace replay; revoked operator
      // credential refuses Server replay.
      const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
      await eventually('workspace archive for replay authority check', async () =>
        (await archive()).body?.state === 'archived' ? true : undefined
      );
      const archivedWsReplay = await core.call(
        'catalog.shared-mcp-set-disabled',
        disableInput,
        operator,
        disableReqId
      );
      expect(archivedWsReplay.status, archivedWsReplay.raw).toBeGreaterThanOrEqual(400);
      expect(archivedWsReplay.status, archivedWsReplay.raw).not.toBe(503);

      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: operatorRecord.tokenId },
          administrator.session
        )
      );
      const revokedServerReplay = await core.call(
        'administration.server-mcp-create',
        createInput,
        operator,
        createReqId
      );
      expect([401, 403]).toContain(revokedServerReplay.status);
    } finally {
      await localUpstream.close();
    }
  });

  it('refuses retired stdio on Server MCP public operations without disclosing commands while HTTP siblings work (A-SUP-22)', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const localUpstream = await createMcpHttpStub();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { workspaceId, administrator } = team;
      const { token: operatorSecret, record: operatorRecord } = ok(
        await core.call(
          'token.create',
          {
            scope: 'server-admin',
            workspaceIds: [],
            ownerUserId: administrator.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      );
      ok(
        await core.call(
          'token.set-delegation',
          { tokenId: operatorRecord.tokenId, enabled: true },
          administrator.session
        )
      );
      const operator = { authorization: `Bearer ${operatorSecret}` };

      // 1. Write refusal: retired stdio declaration is refused on administration.server-mcp-create
      //    without disclosing the retired command or arguments.
      const serverBase = ok(
        await core.call('administration.server-mcp-list', {}, operator)
      ).readSet;
      const retiredArg = 'old server.js';
      const writeReqId = randomUUID();
      const writeRefusal = await core.call(
        'administration.server-mcp-create',
        {
          requestId: writeReqId,
          displayName: 'Retired Stdio Tool',
          allowedTools: ['read'],
          declaration: { kind: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
          expectedReadSet: serverBase,
        },
        operator,
        writeReqId
      );
      expect(writeRefusal.status, writeRefusal.raw).toBe(400);
      expect(writeRefusal.raw).not.toContain(retiredArg);
      expect(writeRefusal.raw).not.toContain('--offline');

      // 2. Unrelated HTTP Server MCP entry and HTTP Workspace MCP entry continue to work cleanly.
      const httpServerReqId = randomUUID();
      const httpServer = ok(
        await core.call(
          'administration.server-mcp-create',
          {
            requestId: httpServerReqId,
            displayName: 'Healthy HTTP Tool',
            allowedTools: ['ping'],
            declaration: { kind: 'http', endpoint: localUpstream.url },
            expectedReadSet: serverBase,
          },
          operator,
          httpServerReqId
        )
      );
      expect(httpServer.entry.transportKind).toBe('http');
      const wsHttpReqId = randomUUID();
      const wsHttp = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId,
            requestId: wsHttpReqId,
            displayName: 'Workspace HTTP Tool',
            allowedTools: ['ping'],
            declaration: { kind: 'http', endpoint: localUpstream.url },
            expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
          },
          operator,
          wsHttpReqId
        )
      );
      expect(wsHttp.entry.transportKind).toBe('http');

      // Predecessor SQLite retired-stdio refusal across administration.server-mcp-list,
      // administration.server-mcp-read, and catalog.read is proven directly against live SQLite in
      // apps/nanocore/src/storage/supply-storage.contract.test.ts (storage-owner test root).
      const wsCatalog = ok(await core.call('catalog.read', { workspaceId }, operator));
      expect(wsCatalog.mcp.map((entry: { id: string }) => entry.id)).toContain(wsHttp.entry.id);
      expect(
        wsCatalog.mcp.every((entry: { transportKind: string }) => entry.transportKind === 'http')
      ).toBe(true);
    } finally {
      await localUpstream.close();
    }
  });

  async function previewWithGrant(localUpstream: McpHttpStub) {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

    const { workspaceId, administrator } = team;
    const operator = await openOperator(core, administrator);
    const origin = new URL(localUpstream.url).origin;
    const token = `preview-token-${randomUUID()}`;
    const wsTool = await registerTool(
      core,
      operator,
      { kind: 'workspace', workspaceId },
      localUpstream.url
    );
    const created = ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'mcp-credential',
          fields: [{ id: 'token', type: 'concealed', value: token }],
          destinations: [origin],
        },
        administrator.session
      )
    );
    const grant = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: created.referenceId,
          field: 'token',
          injectionPath: 'gateway-only',
          destination: origin,
        },
        administrator.session
      )
    );
    const bindings: PreviewCredentialBinding[] = [
      {
        slot: 'token',
        vaultGrantId: grant.grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ];
    const revoke = async () => {
      ok(
        await core.call(
          'vault.grant-revoke',
          { workspaceId, grantId: grant.grantId },
          administrator.session
        )
      );
    };
    const preview = (options?: { timeoutMs: number }) =>
      previewDiscovery(core, operator, localUpstream, wsTool, bindings, options);
    return { token, preview, revoke };
  }

  it('refuses a later credentialed preview after grant withdrawal and sends no new material', async () => {
    const localUpstream = await createMcpHttpStub();
    try {
      const { preview, revoke, token } = await previewWithGrant(localUpstream);
      const first = await preview();
      expect(first.reply.status).toBe(200);
      await revoke();
      const before = localUpstream.observedHeaders.length;
      const refused = await preview();
      expect(refused.reply.status).toBeGreaterThanOrEqual(400);
      expect(refused.presented.some(Boolean)).toBe(false);
      expect(
        localUpstream.observedHeaders
          .slice(before)
          .some((headers) => headers.get('authorization') === `Bearer ${token}`)
      ).toBe(false);
      expect(refused.reply.raw.includes(token)).toBe(false);
    } finally {
      await localUpstream.close();
    }
  });

  it('closes a preview locally when remote DELETE cannot be proved and reports unconfirmed cleanup', async () => {
    const localUpstream = await createMcpHttpStub({ hangDelete: true });
    try {
      const { preview, token } = await previewWithGrant(localUpstream);
      const { reply } = await preview({ timeoutMs: 1_000 });
      expect(reply.status).toBe(409);
      expect(reply.raw.includes('Inspect before another invocation')).toBe(true);
      expect(reply.raw.includes(token)).toBe(false);
    } finally {
      await localUpstream.close();
    }
  });

  it('refuses a credentialed preview DELETE after grant withdrawal and sends no later material', async () => {
    let revoke: () => Promise<void>;
    let withdrawn = false;
    const localUpstream = await createMcpHttpStub({
      beforeList: async () => {
        await revoke();
        withdrawn = true;
      },
    });
    try {
      const prepared = await previewWithGrant(localUpstream);
      const { token, preview } = prepared;
      revoke = prepared.revoke;
      const before = localUpstream.observed.length;
      const { reply } = await preview();
      expect(withdrawn).toBe(true);
      const sent = localUpstream.observed.slice(before);
      expect(sent.some((entry) => entry === `Bearer ${token}||POST|tools/list`)).toBe(true);
      expect(
        sent.some((entry) => entry.includes('|DELETE|') && entry.startsWith(`Bearer ${token}|`))
      ).toBe(false);
      expect(reply.status).toBe(409);
      expect(reply.body.code).toBe('recovery_required');
      expect(reply.raw.includes(token)).toBe(false);
    } finally {
      await localUpstream.close();
    }
  });
});
