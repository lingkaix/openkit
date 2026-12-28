import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { describe, expect, it } from 'vitest';
import { validateActionReceiptExtension } from '../capability/gateway-storage.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { actionRegistry } from './action-registry.js';
import { connectorCatalog, loadResourceCatalog } from './resource-catalog.js';

function sampleDeclaration(purpose: string): ConnectorDeclaration {
  return {
    kind: 'http',
    authentication: 'restosuite-signature',
    actions: [
      {
        id: 'list_shops',
        purpose,
        effect: 'read',
        objectType: 'Shop',
        targets: ['corporationId'],
        input: { type: 'object', properties: {}, required: [] },
        output: {
          type: 'object',
          properties: {
            list: {
              type: 'array',
              maxItems: 10,
              items: {
                type: 'object',
                properties: {
                  shopId: { type: 'string', dataClass: 'workspace', maxLength: 64 },
                },
                required: ['shopId'],
              },
            },
          },
          required: ['list'],
        },
        http: {
          method: 'POST',
          path: '/api/v1/bo/shop/queryShopList',
          response: 'biz-data',
          body: {
            corporationId: { from: 'connection', field: 'corporationId' },
          },
        },
      },
    ],
  };
}

describe('connector version switch and general Action write receipts', () => {
  it('increments binding revision across A -> B -> A version switches and rejects stale pins', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-connector-switch-'));
    const owner = { kind: 'server' as const };
    const workspaceId = testEntityId('ws', 'switch');
    const connection: ConnectorConnection = {
      connectionId: 'merchant-a',
      region: 'SEA',
      corporationId: 'corp-1',
      workspaceIds: [workspaceId],
      grants: {
        appKey: testEntityId('grant', 'app-key'),
        secretKey: testEntityId('grant', 'secret-key'),
      },
    };
    try {
      const stagedA = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: 0,
        entryId: 'pos-connector',
        kind: 'stage',
        declaration: sampleDeclaration('List shops v1'),
      });
      const stagedB = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: stagedA.revision,
        entryId: 'pos-connector',
        kind: 'stage',
        declaration: sampleDeclaration('List shops v2'),
      });
      expect(stagedA.versionDigest).toBeDefined();
      expect(stagedB.versionDigest).toBeDefined();
      expect(stagedA.versionDigest).not.toBe(stagedB.versionDigest);

      const selA1 = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: stagedB.revision,
        entryId: 'pos-connector',
        kind: 'select',
        versionDigest: stagedA.versionDigest!,
        connection,
        authorize: () => true,
      });
      const entryAfterA1 = selA1.connectors!.entries[0]!;
      expect(entryAfterA1.binding?.revision).toBe(1);

      const pinA1 = [
        ...actionRegistry.connectorActions(
          loadResourceCatalog(dataRoot, owner),
          owner,
          workspaceId
        ),
      ][0]!;
      expect(
        actionRegistry.connectorStillBound(() => loadResourceCatalog(dataRoot, owner), pinA1)
      ).toBe(true);

      // Idempotent repeat of the exact same enabled version and connection keeps revision 1.
      const selA1Repeat = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: selA1.revision,
        entryId: 'pos-connector',
        kind: 'select',
        versionDigest: stagedA.versionDigest!,
        connection,
        authorize: () => true,
      });
      expect(selA1Repeat.connectors!.entries[0]!.binding?.revision).toBe(1);

      // Switching A -> B bumps binding revision to 2.
      const selB = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: selA1Repeat.revision,
        entryId: 'pos-connector',
        kind: 'select',
        versionDigest: stagedB.versionDigest!,
        connection,
        authorize: () => true,
      });
      expect(selB.connectors!.entries[0]!.binding?.revision).toBe(2);
      expect(
        actionRegistry.connectorStillBound(() => loadResourceCatalog(dataRoot, owner), pinA1)
      ).toBe(false);

      // Switching B -> A bumps binding revision to 3 so prior pinA1 (revision 1) never revives.
      const selA2 = connectorCatalog.publishConnector({
        dataRoot,
        owner,
        expectedRevision: selB.revision,
        entryId: 'pos-connector',
        kind: 'select',
        versionDigest: stagedA.versionDigest!,
        connection,
        authorize: () => true,
      });
      expect(selA2.connectors!.entries[0]!.binding?.revision).toBe(3);
      expect(
        actionRegistry.connectorStillBound(() => loadResourceCatalog(dataRoot, owner), pinA1)
      ).toBe(false);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('validates unified Action write receipts for both MCP and connector origins', () => {
    const actorRef = { kind: 'user' as const, id: testEntityId('usr', 'caller') };
    const digest = `sha256:${'a'.repeat(64)}`;
    const version = `sha256:${'b'.repeat(64)}`;

    const mcpReceipt = validateActionReceiptExtension(
      {
        actorRef,
        argumentsDigest: digest,
        targetKey: {
          origin: 'mcp',
          scope: { kind: 'server' },
          serverId: 'notes',
          toolName: 'create_note',
          version,
          bindingRevision: 2,
        },
      },
      'write'
    );
    expect(mcpReceipt.targetKey.origin).toBe('mcp');
    expect(mcpReceipt.targetKey.version).toBe(version);
    expect(mcpReceipt.targetKey.bindingRevision).toBe(2);

    const connectorReceipt = validateActionReceiptExtension(
      {
        actorRef,
        argumentsDigest: digest,
        targetKey: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'crm-api',
          actionId: 'create_ticket',
          version,
          bindingRevision: 1,
        },
        result: { id: 'tkt_1' },
      },
      'write'
    );
    expect(connectorReceipt.targetKey.origin).toBe('connector');
    expect(connectorReceipt.targetKey.version).toBe(version);
    expect(connectorReceipt.targetKey.bindingRevision).toBe(1);
    expect(connectorReceipt.result).toEqual({ id: 'tkt_1' });

    // Keeps MCP-specific target check for MCP origin.
    expect(() =>
      validateActionReceiptExtension(
        {
          actorRef,
          argumentsDigest: digest,
          targetKey: {
            origin: 'mcp',
            scope: { kind: 'server' },
            entryId: 'notes',
            actionId: 'create_note',
            version,
            bindingRevision: 2,
          },
        },
        'write'
      )
    ).toThrow();
  });
});
