import assert from 'node:assert/strict';

/** Open a fresh Workspace and Thread through the normal App operations used by the real Worker fixtures. */
export async function openTaskModeWorkerThread(operation, workspaceName, threadName) {
  const workspace = await operation('workspace.create', { name: workspaceName });
  const workspaceId = workspace.id;
  assert.ok(
    typeof workspaceId === 'string' && workspaceId.length > 0,
    'Workspace id was not returned.'
  );
  const thread = await operation('thread.create', { name: threadName, workspaceId });
  const threadId = thread.id;
  assert.ok(typeof threadId === 'string' && threadId.length > 0, 'Thread id was not returned.');
  return { workspaceId, threadId };
}
