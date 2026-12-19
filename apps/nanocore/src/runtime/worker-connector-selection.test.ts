import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { connectorCatalog } from '../catalog/resource-catalog.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import {
  createDemoStore,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID as workspaceId,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadataAsync,
} from '../test-support/prepared-agent-environment.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import {
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';

const connection = {
  connectionId: 'group',
  corporationId: 'demo',
  region: 'SEA' as const,
  workspaceIds: [workspaceId],
  grants: {
    appKey: testEntityId('grant', 'application'),
    secretKey: testEntityId('grant', 'signing'),
  },
};

async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-environment-connectors-'));
  const store = await createDemoStore({ dataRoot });
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const triggerActor = { kind: 'user' as const, id: FIXTURE_LOCAL_USER_ID };
  const turn = await store.createTurn(
    workspaceId,
    DEMO_THREAD_ID,
    'Use the approved reporting connector',
    triggerActor
  );
  const input = {
    coreDb,
    agentSetup: createTestAgentSetup({ requiredCapabilities: ['trusted-worker-inference-relay'] }),
    launchId: testEntityId('launch', 'connector-selection'),
    backend: { kind: 'openshell' as const },
    captureCoverage: { scope: 'server', value: 'off' } as const,
    turn,
    triggerActor,
    workspaceRoots: [],
  };
  function catalog(scope: 'server' | 'workspace') {
    const owner = scope === 'server' ? { kind: scope } : { kind: scope, workspaceId };
    const base = { dataRoot, owner, entryId: 'reports' };
    const stage = (expectedRevision: number, purpose: string) => {
      const declaration = {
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
              required: ['list'],
              properties: {
                list: {
                  type: 'array',
                  maxItems: 100,
                  items: {
                    type: 'object',
                    required: ['shopId'],
                    properties: {
                      shopId: { type: 'string', maxLength: 64, dataClass: 'workspace' },
                    },
                  },
                },
              },
            },
            http: {
              method: 'POST',
              path: '/api/v1/bo/shop/queryShopList',
              response: 'biz-data',
              body: { corporationId: { from: 'connection', field: 'corporationId' } },
            },
          },
        ],
      };
      connectorCatalog.publishConnector({ ...base, kind: 'stage', expectedRevision, declaration });
      return connectorCatalog.compileConnector(declaration).digest;
    };
    const select = (expectedRevision: number, versionDigest: string, binding = connection) => {
      connectorCatalog.publishConnector({
        ...base,
        kind: 'select',
        expectedRevision,
        versionDigest,
        connection: binding,
        authorize: (review) =>
          review.version.digest === versionDigest && review.entryId === base.entryId,
      });
    };
    const version = stage(0, `List shops for ${scope}`);
    select(1, version);
    return {
      base,
      stage,
      select,
      pin: { scope, entryId: base.entryId, version, bindingRevision: 1 },
    };
  }
  const server = catalog('server');
  const local = catalog('workspace');
  const pins = [server.pin, local.pin];
  const selection = { workspaceId, threadId: turn.threadId, turnId: turn.id, connectors: pins };
  return {
    input,
    server,
    local,
    selection,
    pins,
    dataRoot,
    admitted: { ...input, connectorSelection: selection },
  };
}

// ENG-DESIGN-FORMAT-1219. Admission checks current selection. Historical reads never reselect.
it('pins only the admitted connector versions through preview, launch and retained readback', async () => {
  const { input, selection, admitted, pins, dataRoot, server } = await fixture();
  const preview = await resolveAgentEnvironmentPackageMetadataAsync(admitted);
  const environmentPackage = await resolveAgentEnvironmentPackage(admitted);
  const absent = await resolveAgentEnvironmentPackage(input);
  const empty = await resolveAgentEnvironmentPackage({
    ...input,
    connectorSelection: { ...selection, connectors: [] },
  });
  expect(absent.supply).not.toHaveProperty('connectors');
  expect(empty.supply).toEqual({ ...absent.supply, connectors: [] });
  expect(environmentPackage.supply).toEqual({ ...absent.supply, connectors: pins });
  expect(preview.supply).toEqual(environmentPackage.supply);
  const workspaceDb = createTestWorkspaceDb(dataRoot, workspaceId);
  try {
    const recorded = recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      createdAt: environmentPackage.createdAt,
      environmentPackage,
    });
    const expected = structuredClone(pins);
    connectorCatalog.publishConnector({ ...server.base, kind: 'remove', expectedRevision: 2 });
    await expect(resolveAgentEnvironmentPackage(admitted)).rejects.toThrow(/connector selection/i);
    pins[0]!.bindingRevision++;
    expect(environmentPackage.supply.connectors).toEqual(expected);
    expect(
      requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, recorded.snapshotId).snapshot
        .supply.connectors
    ).toEqual(expected);
  } finally {
    closeTestCoreDb(workspaceDb);
  }
});

it('rejects a replaced Workspace mapping and a changed Server binding even after preview', async () => {
  const { admitted, server, local, selection, input } = await fixture();
  const version = local.stage(2, 'List current shops');
  await resolveAgentEnvironmentPackageMetadataAsync(admitted);
  local.select(3, version);
  await expect(resolveAgentEnvironmentPackage(admitted)).rejects.toThrow(/connector selection/i);
  const current = { ...local.pin, version };
  const request = (bindingRevision: number) => ({
    ...input,
    connectorSelection: { ...selection, connectors: [{ ...server.pin, bindingRevision }, current] },
  });
  await resolveAgentEnvironmentPackageMetadataAsync(request(1));
  server.select(2, server.pin.version, { ...connection, connectionId: 'replacement' });
  await expect(resolveAgentEnvironmentPackage(request(1))).rejects.toThrow(/connector selection/i);
  expect((await resolveAgentEnvironmentPackage(request(2))).supply.connectors).toEqual(
    request(2).connectorSelection.connectors
  );
  server.select(3, server.pin.version, {
    ...connection,
    workspaceIds: [testEntityId('ws', 'other')],
  });
  await expect(resolveAgentEnvironmentPackageMetadataAsync(request(3))).rejects.toThrow(
    /connector selection/i
  );
  await expect(resolveAgentEnvironmentPackage(request(3))).rejects.toThrow(/connector selection/i);
  connectorCatalog.publishConnector({ ...local.base, expectedRevision: 4, kind: 'disable' });
  await expect(
    resolveAgentEnvironmentPackage({
      ...input,
      connectorSelection: { ...selection, connectors: [{ ...current, bindingRevision: 2 }] },
    })
  ).rejects.toThrow(/connector selection/i);
});
