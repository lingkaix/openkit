import { randomUUID } from 'node:crypto';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, vi } from 'vitest';
import { callableOperations, type PublicEntry, prepareOperation } from '../operation-admission.js';
import { entryClasses } from '../policy/default-policy.js';
import { supplyCommands } from '../test-support/supply-commands.js';
import { createStorageFixture, initializeFixturePolicy } from './test-support/storage-fixture.js';

it('checks current supply authority in discovery and again before a write', async () => {
  const userId = allocateEntityId('usr');
  const adminTokenId = allocateEntityId('tok');
  const fixture = createStorageFixture([userId]);
  const { core, workspaceId, dataRoot } = fixture;
  const owner = {
    dataRoot,
    runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
    readers: {},
  };
  const session: PublicEntry = { kind: 'public', actor: { kind: 'session', userId, adminTokenId } };
  const time = '2026-12-22T00:00:00.000Z';
  try {
    core
      .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
      .run(userId, 'Person', `${userId}@example.test`);
    core
      .prepare(`INSERT INTO openkit_access_tokens
      (token_id, token_hash, owner_user_id, scope, status, issued_at, expires_at)
      VALUES (?, 'hash', ?, 'server-admin', 'active', ?, '2099-01-01T00:00:00.000Z')`)
      .run(adminTokenId, userId, time);
    initializeFixturePolicy(fixture);
    const commands = supplyCommands(workspaceId);
    const ids = [...new Set(commands.map(({ id }) => id))];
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
  for (const { id, input } of supplyCommands(allocateEntityId('ws'))) {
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
