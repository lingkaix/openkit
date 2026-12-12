import { expect, it } from 'vitest';
import { scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { verifyAndMigrateExistingScopedDatabases } from '../storage/workspace-storage-migration.js';
import { fixture } from '../test-support/goal-task-runtime-policy.fixture.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import {
  closeWorkspaceProductReadHandles,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { reconcileWorkerMcpItems } from '../worker-mcp-routes.js';

it('admits the Workspace on reopen after a Task MCP call escalates to the Goal Coordinator', async () => {
  const f = await fixture({ taskGrant: false, uses: 2 });
  const mcp = await f.setupMcp();
  expect(await mcp.call()).toMatchObject({ isError: true });
  const call = listWorkspaceCapabilityCalls(f.db, f.scope.workspaceId).find(
    (row) => row.operation === 'mcp.call-tool' && row.turnId === mcp.turn.id
  )!;
  expect(call).toMatchObject({ status: 'denied', errorCode: 'policy_requires_escalation' });
  expect(mcp.gateway.callTool).not.toHaveBeenCalled();

  await shutdownTestStoreWorker();
  closeWorkspaceProductReadHandles(f.dataRoot);
  await verifyAndMigrateExistingScopedDatabases(f.dataRoot);
  const reopened = await createTestServerWorkStore(f.coreDb);
  expect(await reconcileWorkerMcpItems(f.dataRoot, reopened)).toBe(0);
  expect(scopeAdmissionFailures(f.dataRoot)).toEqual([]);
  expect(reopened.listAllItems().find((item) => item.id === call.itemId)).toMatchObject({
    status: 'declined',
    error: call.errorCode,
  });
});
