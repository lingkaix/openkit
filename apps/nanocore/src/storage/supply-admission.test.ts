import { randomUUID } from 'node:crypto';
import { OPERATION_DEFINITIONS, type OperationId } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, vi } from 'vitest';
import { callableOperations, type PublicEntry, prepareOperation } from '../operation-admission.js';
import { entryClasses } from '../policy/default-policy.js';
import { supplyCommands } from '../test-support/supply-commands.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

// Independent contract list of supply operations so removing an operation from SUPPLY_OPERATION_IDS fails both checks.
const EXPECTED_SUPPLY_OPERATION_IDS: readonly OperationId[] = [
  'vault.provider-api-key-set',
  'administration.connector-stage',
  'administration.connector-select',
  'administration.connector-disable',
  'administration.connector-remove',
  'administration.server-mcp-create',
  'administration.server-mcp-stage-version',
  'administration.server-mcp-select-version',
  'administration.server-mcp-update-binding',
  'administration.server-mcp-remove',
  'administration.mcp-discovery-preview',
  'catalog.mcp-create',
  'catalog.mcp-stage-version',
  'catalog.mcp-select',
  'catalog.mcp-remove',
  'catalog.mcp-binding',
  'catalog.plugin-import',
  'catalog.skill-import',
  'catalog.skill-remove',
  'catalog.skill-purge',
  'catalog.skill-select',
  'catalog.skill-pin',
  'catalog.light-app-import',
  'catalog.light-app-history-import',
  'catalog.light-app-select',
  'catalog.light-app-pin',
];

it('checks current supply authority in discovery and again before a write', async () => {
  const userId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId]);
  const { core, workspaceId, dataRoot } = fixture;
  const owner = {
    dataRoot,
    runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
    readers: {},
  };
  const time = '2026-12-22T00:00:00.000Z';
  try {
    seedFixtureUsers(fixture, [userId]);
    const seededSession = seedFixtureSession(dataRoot, userId, 'administrator');
    const session: PublicEntry = { kind: 'public', actor: seededSession.actor };
    initializeFixturePolicy(fixture);
    const commands = supplyCommands(workspaceId);
    const ids = [...new Set(commands.map(({ id }) => id))];
    expect(ids).toEqual(expect.arrayContaining([...EXPECTED_SUPPLY_OPERATION_IDS]));
    expect(await callableOperations(owner, session, ids)).toEqual(new Set(ids));
    const write = vi.fn();
    for (const { id, input } of commands) {
      const definition = OPERATION_DEFINITIONS[id];
      const operation = await prepareOperation(
        owner,
        definition,
        'requestId' in definition.inputSchema.shape ? { ...input, requestId: randomUUID() } : input,
        session
      );
      await operation.run(async ({ context }) => {
        if (context.kind !== 'public' || !context.recheckAdmission)
          throw new Error('Expected a public call.');
        await context.recheckAdmission();
        core
          .prepare("UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ?")
          .run(time);
        await expect(context.recheckAdmission().then(write), id).rejects.toMatchObject({
          status: 403,
        });
      });
      core.prepare("UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL").run();
    }
    expect(write).not.toHaveBeenCalled();
    core.prepare("UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ?").run(time);
    expect(await callableOperations(owner, session, ids)).toEqual(new Set());
  } finally {
    await fixture.close();
  }
}, 60_000);

it('excludes every model role from supply even when acting for an administrator', () => {
  const commands = supplyCommands(allocateEntityId('ws'));
  const ids = [...new Set(commands.map(({ id }) => id))];
  expect(ids).toEqual(expect.arrayContaining([...EXPECTED_SUPPLY_OPERATION_IDS]));
  for (const { id, input } of commands) {
    for (const modelRole of ['worker', 'coordinator', 'other'] as const) {
      const classes = entryClasses({
        operationId: id,
        policyOperation: OPERATION_DEFINITIONS[id].policyOperation,
        actor: { kind: 'session' },
        administrator: true,
        delegated: true,
        principal: 'user:admin',
        modelRole,
        input,
      });
      expect(classes, id).toContainEqual(['supply', false]);
    }
  }
});
