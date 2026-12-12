// openkit-test-platform: posix
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { notebookWritingContextInfluence } from '../security/notebook-influence.js';
import { DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestServerWorkDemoStore } from '../test-support/server-work-store.js';
import {
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';

it.each([true, false, undefined])(
  'inherits the reported Turn influence (%s) across launches using the reporting run',
  async (influence) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'turn-influence-'));
    const core = createTestCoreDb(dataRoot);
    const actor = { kind: 'user' as const, id: ensureLocalUser(core) };
    const store = await createTestServerWorkDemoStore(core);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = (await store.createThread(workspaceId, 'Influence')).id;
    const db = createTestWorkspaceDb(dataRoot, workspaceId);
    const launch = async (key: string, externallyInfluenced?: boolean) => {
      const timestamp = new Date().toISOString();
      await store.createAgentSession({
        id: testEntityId('as', key),
        workspaceId,
        threadId,
        agentId: 'agent_opencode_server',
        status: 'ready',
        message: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        externallyInfluenced: false,
      });
      const turn = await store.createTurn(workspaceId, threadId, 'Next', actor, null, {
        status: 'pending',
        agentId: 'agent_opencode_server',
        ...(externallyInfluenced === undefined ? {} : { externallyInfluenced }),
        agentAdmission: { threadId, scopeKind: 'chat', scopeRef: threadId, originalKey: key },
      });
      const run = admitTestThreadRun(db, threadId, turn.id, testEntityId('as', key), {
        environmentPackageSnapshotId: key,
        retainedStorage: {
          storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
          workSlotRef: key,
          attachmentGeneration: 1,
        },
      });
      return { ...run, turnId: turn.id };
    };
    try {
      const prior = await launch('first', influence);
      prior.report('a'.repeat(64));
      prior.finish();
      await store.updateAgentSession(testEntityId('as', 'first'), { status: 'closed' });
      const next = await launch('next', false);
      expect(store.getTurnById(next.turnId).externallyInfluenced).toBe(influence !== false);
      expect(
        notebookWritingContextInfluence({ store, producer: actor, sourceTurnId: next.turnId })
      ).toBe(influence !== false);
    } finally {
      await disposeTestStore(dataRoot, db, core);
    }
  }
);
