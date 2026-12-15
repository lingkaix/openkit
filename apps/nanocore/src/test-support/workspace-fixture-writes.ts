import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { CONTROL_RECEIPT_WRITERS } from '../storage/receipt-table-writes.js';
import { workspaceThreadAgentScopes } from '../storage/schema/work-product.js';
import {
  claimWorkspaceAgentTurn,
  initialWorkspaceAgentScope,
  writeAgentScopes,
} from '../storage/workspace-agent-native.js';
import { stopWorkspaceAgent } from '../storage/workspace-agent-transitions.js';
import {
  admitWorkspaceTask,
  beginWorkspaceTaskStop,
  captureTaskWorkspaceObligations,
  readWorkspaceTasks,
} from '../storage/workspace-task-native.js';

export const workspaceWrites = {
  idleChatAgent(
    sqlite: Database.Database,
    { workspaceId, threadId }: { workspaceId: string; threadId: string }
  ) {
    const { key, fact } = initialWorkspaceAgentScope(
      sqlite,
      workspaceId,
      { threadId, scopeKind: 'chat', scopeRef: threadId },
      'Active'
    );
    writeAgentScopes(sqlite, threadId, workspaceId, { [key]: fact });
    return key;
  },
  stopQueuedTask(
    sqlite: Database.Database,
    {
      scope,
      threadId,
      now,
    }: { scope: Parameters<typeof claimWorkspaceAgentTurn>[2]; threadId: string; now: string }
  ) {
    const binding = claimWorkspaceAgentTurn(sqlite, 'workspace', scope, 'next');
    admitWorkspaceTask(sqlite, 'workspace', scope, binding.scopeKey);
    sqlite
      .prepare(`INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
      VALUES ('next', ?, 'Queued', 1, 1, ?)`)
      .run(threadId, JSON.stringify({ agentScope: binding }));
    const [task] = readWorkspaceTasks(sqlite, 'workspace', threadId);
    beginWorkspaceTaskStop(
      sqlite,
      task!,
      {
        target: 'Cancelled',
        reason: 'Fixture cancel',
        originalKey: 'stop-command',
        timestamp: now,
        workspaceObligations: [],
      },
      CONTROL_RECEIPT_WRITERS
    );
  },
  stopBlockedGoalTask(
    sqlite: Database.Database,
    {
      workspaceId,
      threadId,
      timestamp,
    }: { workspaceId: string; threadId: string; timestamp: string }
  ) {
    const [taskB] = readWorkspaceTasks(sqlite, workspaceId, threadId);
    if (!taskB) throw new Error('Missing K4 task');
    const blockedTaskB = {
      ...taskB,
      state: 'Blocked' as const,
      revision: taskB.revision + 1,
    };
    drizzle(sqlite)
      .update(workspaceThreadAgentScopes)
      .set({ taskInstancesJson: JSON.stringify({ [blockedTaskB.taskId]: blockedTaskB }) })
      .where(
        and(
          eq(workspaceThreadAgentScopes.id, threadId),
          eq(workspaceThreadAgentScopes.workspaceId, workspaceId)
        )
      )
      .run();
    beginWorkspaceTaskStop(
      sqlite,
      blockedTaskB,
      {
        target: 'Cancelled',
        reason: 'Gate rejected under K4',
        originalKey: 'c5-k4-stop',
        timestamp,
        workspaceObligations: captureTaskWorkspaceObligations(sqlite, blockedTaskB),
      },
      CONTROL_RECEIPT_WRITERS
    );
    stopWorkspaceAgent(sqlite, undefined, {
      workspaceId,
      threadId,
      scopeKey: blockedTaskB.agentScopeKey,
      reason: 'Gate rejected under K4',
      originalKey: 'c5-k4-stop',
      timestamp,
    });

    return taskB;
  },
};
