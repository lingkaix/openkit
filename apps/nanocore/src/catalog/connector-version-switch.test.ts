import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SupplyCatalogConfigV2 } from '@openkit/config-schema';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateActionReceiptExtension } from '../capability/gateway-storage.js';
import {
  type ConfigSqlHandle,
  publishConfigRevisionInTx,
  readConfigHeadIdInTx,
} from '../config/config-spine-sql.js';
import type { StorageReadTx } from '../storage/control-store.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { actionRegistry } from './action-registry.js';
import { connectorCatalog } from './resource-catalog.js';
import {
  convertLegacyCatalogDocumentToSupplyV2,
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from './supply-catalog-sql.js';

let template: { dataRoot: string; userId: `usr_${string}` };

beforeAll(async () => {
  const fixture = await createLocalWorkspaceFixture();
  await shutdownCoreStorageClient(fixture.dataRoot);
  template = {
    dataRoot: fixture.dataRoot,
    userId: fixture.memberIds[0]! as `usr_${string}`,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { force: true, recursive: true });
});

function cloneDataRoot(prefix: string): string {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  return dataRoot;
}

function readServerCatalog(dataRoot: string) {
  return withReadOnlyTxInWorker(coreDbPath(dataRoot), (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'server' })
  );
}

function toReadOnlyConfigSql(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Read-only config SQL handle cannot mutate.');
    },
  };
}

function readServerHeadId(dataRoot: string): string | null {
  return withReadOnlyTxInWorker(coreDbPath(dataRoot), (tx) =>
    readConfigHeadIdInTx(toReadOnlyConfigSql(tx), supplyCatalogConfigKey({ kind: 'server' }))
  );
}

function publishServerStep(
  dataRoot: string,
  step: (
    baseCatalog: ReturnType<typeof readServerCatalog>
  ) => ReturnType<typeof connectorCatalog.publishConnector>
) {
  const owner = { kind: 'server' as const };
  return withStagedDatabaseWrite(coreDbPath(dataRoot), 'core', (tx) => {
    const current = readSupplyCatalogHeadStateInTx(tx, owner);
    const base = readSupplyCatalogDocumentInTx(tx, owner);
    const next = step(base);
    const published = publishSupplyCatalogDocumentInTx(tx, {
      owner,
      document: next,
      proposer: { kind: 'user', id: template.userId },
      reason: 'test server connector switch',
      decisionId: `dec_${randomUUID()}`,
      auditEventId: `aud_${randomUUID()}`,
      publishedAt: '2026-12-28T00:00:00.000Z',
      expectedReadSet: {
        expectedRevision: current.revisionId,
        targetGeneration: 'gen-connector-switch',
        dependencies: [],
      },
      resolvedDependencies: [],
      targetGeneration: 'gen-connector-switch',
      requestKey: `req_${randomUUID()}`,
      inputHash: `sha256:${'0'.repeat(64)}`,
    });
    return { ...published.catalog, versionDigest: next.versionDigest };
  });
}

function sampleDeclaration(purpose: string): ConnectorDeclaration {
  return {
    kind: 'http-openapi',
    authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
    connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'list_records',
        purpose,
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
                  maxItems: 10,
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
}

describe('connector version switch and Action write receipts', () => {
  it('increments binding revision across A -> B -> A version switches and rejects stale pins', () => {
    const dataRoot = cloneDataRoot('openkit-connector-switch-');
    const owner = { kind: 'server' as const };
    const workspaceId = testEntityId('ws', 'switch');
    const connection: ConnectorConnection = {
      kind: 'http-openapi',
      connectionId: 'ledger-a',
      endpoint: 'https://ledger.example.invalid/api',
      accountId: 'acct-1',
      connectionValues: { orgSlug: 'org-1' },
      workspaceIds: [workspaceId],
      audiences: { people: true, workers: false },
      grants: {
        people: { secret: testEntityId('grant', 'people-secret') },
      },
    };
    try {
      const stagedA = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: 0,
          entryId: 'ledger-connector',
          kind: 'stage',
          declaration: sampleDeclaration('List records v1'),
        })
      );
      const stagedB = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: stagedA.revision,
          entryId: 'ledger-connector',
          kind: 'stage',
          declaration: sampleDeclaration('List records v2'),
        })
      );
      expect(stagedA.versionDigest).toBeDefined();
      expect(stagedB.versionDigest).toBeDefined();
      expect(stagedA.versionDigest).not.toBe(stagedB.versionDigest);

      const selA1 = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: stagedB.revision,
          entryId: 'ledger-connector',
          kind: 'select',
          versionDigest: stagedA.versionDigest!,
          connection,
          authorize: () => true,
        })
      );
      const entryAfterA1 = selA1.connectors!.entries[0]!;
      expect(entryAfterA1.binding?.revision).toBe(1);

      const pinA1 = [
        ...actionRegistry.connectorActions(readServerCatalog(dataRoot), owner, workspaceId),
      ][0]!;
      expect(actionRegistry.connectorStillBound(() => readServerCatalog(dataRoot), pinA1)).toBe(
        true
      );

      // Idempotent repeat of the exact same enabled version and connection keeps revision 1.
      const selA1Repeat = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: selA1.revision,
          entryId: 'ledger-connector',
          kind: 'select',
          versionDigest: stagedA.versionDigest!,
          connection,
          authorize: () => true,
        })
      );
      expect(selA1Repeat.connectors!.entries[0]!.binding?.revision).toBe(1);

      // Switching A -> B bumps binding revision to 2.
      const selB = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: selA1Repeat.revision,
          entryId: 'ledger-connector',
          kind: 'select',
          versionDigest: stagedB.versionDigest!,
          connection,
          authorize: () => true,
        })
      );
      expect(selB.connectors!.entries[0]!.binding?.revision).toBe(2);
      expect(actionRegistry.connectorStillBound(() => readServerCatalog(dataRoot), pinA1)).toBe(
        false
      );

      // Switching B -> A bumps binding revision to 3 so prior pinA1 (revision 1) never revives.
      const selA2 = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: selB.revision,
          entryId: 'ledger-connector',
          kind: 'select',
          versionDigest: stagedA.versionDigest!,
          connection,
          authorize: () => true,
        })
      );
      expect(selA2.connectors!.entries[0]!.binding?.revision).toBe(3);
      expect(actionRegistry.connectorStillBound(() => readServerCatalog(dataRoot), pinA1)).toBe(
        false
      );
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('refuses a stored catalog containing the removed http connector kind, naming the entry without changing the file', () => {
    const dataRoot = cloneDataRoot('openkit-removed-connector-');
    const owner = { kind: 'server' as const };
    try {
      const staged = publishServerStep(dataRoot, (baseCatalog) =>
        connectorCatalog.publishConnector({
          baseCatalog,
          dataRoot,
          owner,
          expectedRevision: 0,
          entryId: 'healthy-ledger',
          kind: 'stage',
          declaration: sampleDeclaration('Healthy entry'),
        })
      );
      const standing = convertLegacyCatalogDocumentToSupplyV2(staged);
      const damaged = {
        ...standing,
        connectors: {
          entries: [
            ...standing.connectors.entries,
            {
              id: 'retired-entry',
              removed: false,
              currentDigest: staged.versionDigest!,
              binding: null,
            },
          ],
          versions: [
            ...standing.connectors.versions,
            {
              entryId: 'retired-entry',
              digest: staged.versionDigest!,
              createdAt: '2026-12-28T00:00:00.000Z',
              declaration: { kind: 'http', authentication: 'custom', actions: [] },
            },
          ],
        },
      } as unknown as SupplyCatalogConfigV2;
      const plantedHeadId = withStagedDatabaseWrite(coreDbPath(dataRoot), 'core', (tx) => {
        const current = readSupplyCatalogHeadStateInTx(tx, owner);
        // write-time-exception: stored by an earlier build with removed http connector kind
        const published = publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
          key: current.key,
          document: damaged,
          proposer: { kind: 'user', id: template.userId },
          reason: 'plant removed http connector kind',
          recordDecision: () => ({
            decisionId: `dec_${randomUUID()}`,
            auditEventId: `aud_${randomUUID()}`,
          }),
          publishedAt: '2026-12-28T00:00:00.000Z',
          expectedReadSet: {
            expectedRevision: current.revisionId,
            targetGeneration: 'gen-connector-switch',
            dependencies: [],
          },
          resolvedDependencies: [],
          targetGeneration: 'gen-connector-switch',
          requestKey: `req_${randomUUID()}`,
          inputHash: `sha256:${'0'.repeat(64)}`,
        });
        return published.revision.revisionId;
      });

      expect(() => readServerCatalog(dataRoot)).toThrow(/retired-entry/);
      expect(() => readServerCatalog(dataRoot)).toThrow(/removed.*http.*connector kind/i);
      expect(readServerHeadId(dataRoot)).toBe(plantedHeadId);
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
