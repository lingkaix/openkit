// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ConnectorDeclaration } from '@openkit/config-schema/action-declaration';
import { afterAll, describe, expect, it } from 'vitest';
import { computeConnectorProposalDigest } from '../catalog/connector-compiler.js';
import { resourceCatalogDocumentPath } from '../catalog/resource-catalog.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { eventually } from '../test-support/outside-host.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  registerTool,
} from '../test-support/stored-credentials.js';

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
const stageReviewFields = (entryId: string, declaration = RECORDS_CONNECTOR_DECLARATION) => ({
  proposedEndpoint: RECORDS_ENDPOINT,
  expectedProposalDigest: computeConnectorProposalDigest({
    entryId,
    endpoint: RECORDS_ENDPOINT,
    declaration,
  }),
  expectedPolicyWrites: 0,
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

    // 1. Workspace connector inspect (missing) -> stage at revision 0 -> inspect at revision 1 (A1 + A2).
    const missingWsConnector = await core.call(
      'administration.connector-inspect',
      { catalogScope: workspaceScope, entryId: 'records-ws' },
      operator
    );
    expect(missingWsConnector.status, missingWsConnector.raw).toBe(404);

    const stagedWs = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: workspaceScope,
          entryId: 'records-ws',
          expectedRevision: 0,
          declaration: RECORDS_CONNECTOR_DECLARATION,
          ...stageReviewFields('records-ws'),
        },
        operator
      )
    );
    expect(stagedWs.revision).toBe(1);
    expect(typeof stagedWs.versionDigest).toBe('string');

    const inspectedWs = ok(
      await core.call(
        'administration.connector-inspect',
        { catalogScope: workspaceScope, entryId: 'records-ws' },
        operator
      )
    );
    expect(inspectedWs.revision).toBe(1);
    expect(inspectedWs.entry.id).toBe('records-ws');
    expect(inspectedWs.versions).toHaveLength(1);
    expect(inspectedWs.versions[0].digest).toBe(stagedWs.versionDigest);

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
          expectedRevision: 0,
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
    expect(sharedBefore.revision).toBe(1);
    expect(sharedBefore.items.some((item: { id: string }) => item.id === serverTool.mcpId)).toBe(
      true
    );
    const sharedDisabled = ok(
      await core.call(
        'catalog.shared-mcp-set-disabled',
        {
          workspaceId,
          mcpId: serverTool.mcpId,
          expectedRevision: sharedBefore.revision,
          disabled: true,
        },
        operator
      )
    );
    expect(sharedDisabled.revision).toBe(2);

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
        expectedRevision: wsTool.revision,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-ws-after-archive'),
      },
      operator
    );
    expect(archivedStage.status, archivedStage.raw).toBeGreaterThanOrEqual(400);
    expect(archivedStage.status, archivedStage.raw).not.toBe(503);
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
        expectedRevision: 0,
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

      // A2: Workspace connector stage completed receipt, replay, conflict, and stale revision.
      const wsStageReqId = randomUUID();
      const wsStageInput = {
        requestId: wsStageReqId,
        catalogScope: workspaceScope,
        entryId: 'records-ws-receipt',
        expectedRevision: 0,
        declaration: RECORDS_CONNECTOR_DECLARATION,
        ...stageReviewFields('records-ws-receipt'),
      };
      const wsStaged = ok(
        await core.call('administration.connector-stage', wsStageInput, operator, wsStageReqId)
      );
      expect(wsStaged.revision).toBe(1);
      const wsReplayed = ok(
        await core.call('administration.connector-stage', wsStageInput, operator, wsStageReqId)
      );
      expect(wsReplayed).toEqual(wsStaged);

      const changedDeclaration: ConnectorDeclaration = {
        ...RECORDS_CONNECTOR_DECLARATION,
        actions: [
          {
            ...RECORDS_CONNECTOR_DECLARATION.actions[0]!,
            purpose: 'Read updated record data',
          },
        ],
      };
      const wsConflicting = await core.call(
        'administration.connector-stage',
        {
          ...wsStageInput,
          declaration: changedDeclaration,
          ...stageReviewFields('records-ws-receipt', changedDeclaration),
        },
        operator,
        wsStageReqId
      );
      expect(wsConflicting.status, wsConflicting.raw).toBe(409);
      expect(wsConflicting.body?.code).toBe('idempotency_key_conflict');

      const wsStaleReqId = randomUUID();
      const wsStale = await core.call(
        'administration.connector-stage',
        { ...wsStageInput, requestId: wsStaleReqId },
        operator,
        wsStaleReqId
      );
      expect(wsStale.status, wsStale.raw).toBe(409);
      expect(wsStale.body?.code).toBe('conflict');

      // A2: Server connector stage completed receipt, replay, and conflict.
      const srvStageReqId = randomUUID();
      const srvStageInput = {
        requestId: srvStageReqId,
        catalogScope: serverScope,
        entryId: 'records-srv-receipt',
        expectedRevision: 1,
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
        expectedRevision: 1,
        disabled: true,
      };
      const disabled = ok(
        await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId)
      );
      expect(disabled.revision).toBe(2);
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
        ok(await core.call('administration.connector-stage', wsStageInput, operator, wsStageReqId))
      ).toEqual(wsStaged);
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
            expectedRevision: 2,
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
            expectedRevision: 2,
            disabled: false,
          },
          operator,
          wsReEnableReqId
        )
      );
      expect(wsReEnabled.revision).toBe(3);

      // Legitimate later edits in both scopes preserve exact replays of earlier commands.
      expect(
        ok(
          await core.call('administration.connector-stage', srvStageInput, operator, srvStageReqId)
        )
      ).toEqual(srvStaged);
      expect(
        ok(await core.call('catalog.shared-mcp-set-disabled', disableInput, operator, disableReqId))
      ).toEqual(disabled);

      // Moving ONLY the Server catalog file offline refuses Server connector/MCP replays without
      // republishing the file, while Workspace inspection stays intact.
      const serverCatalogPath = resourceCatalogDocumentPath(team.dataRoot, { kind: 'server' });
      const serverBackupPath = `${serverCatalogPath}.offline`;
      renameSync(serverCatalogPath, serverBackupPath);
      try {
        // Missing catalog.json after committed Server publications refuses recovery_required
        // instead of treating the missing file as an empty catalog (CR-SUPPLY-REPLAY-1222, A-STO-12).
        const inspectMissingServer = await core.call(
          'administration.connector-inspect',
          { catalogScope: { kind: 'server' }, entryId: 'records-srv-receipt' },
          operator
        );
        expect(inspectMissingServer.status, inspectMissingServer.raw).toBe(409);
        expect(inspectMissingServer.body?.code).toBe('recovery_required');

        const missingSrvStageReplay = await core.call(
          'administration.connector-stage',
          srvStageInput,
          operator,
          srvStageReqId
        );
        expect(missingSrvStageReplay.status, missingSrvStageReplay.raw).toBe(409);
        expect(missingSrvStageReplay.body?.code).toBe('recovery_required');

        const missingSrvDisableReplay = await core.call(
          'administration.connector-disable',
          {
            requestId: srvDisableReqId,
            catalogScope: { kind: 'server' },
            entryId: 'records-srv-receipt',
            expectedRevision: 2,
          },
          operator,
          srvDisableReqId
        );
        expect(missingSrvDisableReplay.status, missingSrvDisableReplay.raw).toBe(409);
        expect(missingSrvDisableReplay.body?.code).toBe('recovery_required');

        const missingSrvMcpReplay = await core.call(
          'administration.server-mcp-create',
          createInput,
          operator,
          createReqId
        );
        expect(missingSrvMcpReplay.status, missingSrvMcpReplay.raw).toBe(409);
        expect(missingSrvMcpReplay.body?.code).toBe('recovery_required');
        expect(existsSync(serverCatalogPath)).toBe(false);
      } finally {
        renameSync(serverBackupPath, serverCatalogPath);
      }

      // Moving ONLY the Workspace catalog file offline refuses Workspace connector and shared-MCP
      // disablement replays without republishing the file.
      const wsCatalogPath = resourceCatalogDocumentPath(team.dataRoot, {
        kind: 'workspace',
        workspaceId,
      });
      const wsBackupPath = `${wsCatalogPath}.offline`;
      renameSync(wsCatalogPath, wsBackupPath);
      try {
        // Missing Workspace catalog.json after committed publications refuses recovery_required
        // instead of treating the missing file as an empty catalog (CR-SUPPLY-REPLAY-1222, A-STO-12).
        const inspectMissingWs = await core.call(
          'administration.connector-inspect',
          { catalogScope: { kind: 'workspace', workspaceId }, entryId: 'records-ws-receipt' },
          operator
        );
        expect(inspectMissingWs.status, inspectMissingWs.raw).toBe(409);
        expect(inspectMissingWs.body?.code).toBe('recovery_required');

        const missingWsStageReplay = await core.call(
          'administration.connector-stage',
          wsStageInput,
          operator,
          wsStageReqId
        );
        expect(missingWsStageReplay.status, missingWsStageReplay.raw).toBe(409);
        expect(missingWsStageReplay.body?.code).toBe('recovery_required');

        const missingDisableReplay = await core.call(
          'catalog.shared-mcp-set-disabled',
          disableInput,
          operator,
          disableReqId
        );
        expect(missingDisableReplay.status, missingDisableReplay.raw).toBe(409);
        expect(missingDisableReplay.body?.code).toBe('recovery_required');
        expect(existsSync(wsCatalogPath)).toBe(false);
      } finally {
        renameSync(wsBackupPath, wsCatalogPath);
      }

      // After restoring both canonical files, exact replays succeed again.
      expect(
        ok(await core.call('administration.connector-stage', wsStageInput, operator, wsStageReqId))
      ).toEqual(wsStaged);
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
        'administration.connector-stage',
        wsStageInput,
        operator,
        wsStageReqId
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
      const retiredArg = 'old server.js';
      const writeReqId = randomUUID();
      const writeRefusal = await core.call(
        'administration.server-mcp-create',
        {
          requestId: writeReqId,
          displayName: 'Retired Stdio Tool',
          allowedTools: ['read'],
          declaration: { kind: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
          expectedRevision: 0,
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
            expectedRevision: 0,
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
            expectedRevision: 0,
          },
          operator,
          wsHttpReqId
        )
      );
      expect(wsHttp.entry.transportKind).toBe('http');

      // 3. Retained Server catalog containing a retired stdio MCP version stays unavailable on BOTH
      //    administration.server-mcp-list and administration.server-mcp-read with zero command/arg disclosure,
      //    while the unrelated Workspace HTTP catalog continues to work.
      const serverCatalogPath = resourceCatalogDocumentPath(team.dataRoot, { kind: 'server' });
      const originalServerCatalog = readFileSync(serverCatalogPath, 'utf8');
      const mutated = JSON.parse(originalServerCatalog) as {
        mcp: {
          entries: Array<Record<string, unknown>>;
          versions: Array<Record<string, unknown>>;
        };
      };
      const retiredDigest = `sha256:${'f'.repeat(64)}`;
      mutated.mcp.entries.push({
        availability: 'available',
        currentVersionDigest: retiredDigest,
        displayName: 'Legacy Stdio',
        id: 'legacy-stdio',
      });
      mutated.mcp.versions.push({
        createdAt: '2026-10-16T12:00:00Z',
        declaration: { kind: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
        digest: retiredDigest,
        digestFormat: 'openkit-mcp-config-v1',
        entryId: 'legacy-stdio',
        packageRootDigest: null,
        pluginVersionDigest: null,
        provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
        publisherLabel: null,
      });
      writeFileSync(serverCatalogPath, JSON.stringify(mutated));
      try {
        const listResult = await core.call('administration.server-mcp-list', {}, operator);
        expect(listResult.status, listResult.raw).toBeGreaterThanOrEqual(400);
        expect(listResult.raw).not.toContain(retiredArg);
        expect(listResult.raw).not.toContain('--offline');

        const readResult = await core.call(
          'administration.server-mcp-read',
          { mcpId: 'legacy-stdio' },
          operator
        );
        expect(readResult.status, readResult.raw).toBeGreaterThanOrEqual(400);
        expect(readResult.raw).not.toContain(retiredArg);
        expect(readResult.raw).not.toContain('--offline');

        // Unrelated HTTP Workspace entry continues to work on catalog.read.
        const wsCatalog = ok(await core.call('catalog.read', { workspaceId }, operator));
        expect(wsCatalog.mcp.map((entry: { id: string }) => entry.id)).toContain(wsHttp.entry.id);
        expect(
          wsCatalog.mcp.every((entry: { transportKind: string }) => entry.transportKind === 'http')
        ).toBe(true);
      } finally {
        writeFileSync(serverCatalogPath, originalServerCatalog);
      }
    } finally {
      await localUpstream.close();
    }
  });
});
