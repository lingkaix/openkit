import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeRetrievalServices } from './retrieval-service.js';
import type { CoreDb } from './storage/db.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const retrievalKernelFault = vi.hoisted(() => ({ missingExecutable: '' }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const [command, argv, options] = args;
      if (retrievalKernelFault.missingExecutable && String(command).endsWith('retrieval-kernel')) {
        return actual.spawn(retrievalKernelFault.missingExecutable, argv, options);
      }
      return actual.spawn(...args);
    },
  };
});

const fixtures: { dataRoot: string; coreDb?: CoreDb }[] = [];

afterEach(async () => {
  retrievalKernelFault.missingExecutable = '';
  vi.restoreAllMocks();
  await closeRetrievalServices();
  for (const fixture of fixtures.splice(0)) {
    await disposeTestStore(fixture.dataRoot, ...(fixture.coreDb ? [fixture.coreDb] : []));
  }
});

describe('Task Knowledge retrieval failure operator cause', () => {
  it('keeps the fixed refusal while the operator log carries the inner error message', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'task-knowledge-retrieval-cause-'));
    const fixture: (typeof fixtures)[number] = { dataRoot };
    fixtures.push(fixture);
    retrievalKernelFault.missingExecutable = join(dataRoot, 'missing-retrieval-kernel');
    expect(existsSync(retrievalKernelFault.missingExecutable)).toBe(false);

    const coreDb = createTestCoreDb(dataRoot);
    fixture.coreDb = coreDb;
    ensureLocalUser(coreDb);
    const store = createTestStore({ dataRoot });
    const workspace = await store.createWorkspace('Task Knowledge retrieval witness');
    const thread = await store.createThread(workspace.id, 'Task Knowledge retrieval witness');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      workspaceId: workspace.id,
    });
    const setup = createTestAgentSetup();
    const app = createApp({
      coreDb,
      dataRoot,
      store,
      agentManifests: [setup.manifest],
    });
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await app.request(
      ...operationRequest(
        'task.start',
        { workspaceId: workspace.id, threadId: thread.id },
        {
          body: JSON.stringify({
            agentId: setup.manifest.id,
            input: 'Investigate the bounded retrieval failure witness.',
            requestId: '0190f4c8-0000-7000-8000-000000000971',
          }),
        }
      )
    );

    const body = await response.text();
    expect(response.status, body).toBe(409);
    expect(JSON.parse(body)).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'recovery_required',
      message: 'Task Knowledge retrieval could not establish one coherent selection.',
    });
    const operatorRecords = diagnostics.mock.calls.filter(
      ([event]) => event === 'task.knowledge.preparation_refused'
    );
    expect(operatorRecords).toHaveLength(1);
    const operatorLogText = inspect(operatorRecords[0]?.slice(1), { depth: 8 });
    expect(operatorLogText).toContain('Retrieval service unavailable.');
  });
});
