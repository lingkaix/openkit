// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  disposeCores,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';

afterEach(stopCaseCores);

afterAll(disposeCores);

it('agent.list and agent.read expose only catalog facts; agent.start never creates a missing chat scope', async () => {
  const { owner, workspaceId, dataRoot } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const agentId = 'agent_codex_host';
  const list = ok(await core.call('agent.list', {}, owner.session));
  const entry = ok(await core.call('agent.read', { agentId }, owner.session));
  expect(list.items).toContainEqual(entry);
  expect(entry).toMatchObject({
    id: agentId,
    name: 'Codex Agent',
    kind: null,
    health: { status: 'unknown', checkedAt: null },
  });
  expect(entry).not.toHaveProperty('runtime');
  expect(entry).not.toHaveProperty('sandbox');
  const refreshed = ok(await core.call('agent.health-refresh', { workspaceId }, owner.session));
  expect(refreshed.items).toContainEqual(
    expect.objectContaining({ agentId, checkedAt: null, status: 'unknown' })
  );
  const scopeKey = JSON.stringify([workspaceId, 1, 'chat', allocateEntityId('th')]);
  const missing = await core.call(
    'agent.start',
    { scopeKey, workspaceId, expectedRevision: 1 },
    owner.session
  );
  expect(missing.status).toBe(403);
  expect(missing.body.code).toBe('workspace_access_denied');
});
