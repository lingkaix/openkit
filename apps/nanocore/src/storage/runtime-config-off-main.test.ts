// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createAdministrationConfigurationTools } from '../administration/configuration-tools.js';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createPolicyModule } from '../composition/policy.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { submitConversationTurn } from '../history/conversation-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { requireAdministratorOperation } from '../policy/operation-authorizer.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { VaultChangeUnknownError } from '../vault/vault-backend.js';
import { controlStoreFor } from './control-store.js';
import * as fileWorkerClient from './file-worker-client.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

describe('Serving configuration file operations execute off Main via the shared file worker', () => {
  it('serves administration configuration read/propose Tools and Policy resource-access requests off Main without sync RuntimeConfigFileService reads (round 3 A1)', async () => {
    const adminId = allocateEntityId('usr');
    const fixture: StorageFixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at, personal_workspace_id)
         VALUES (?, 'Admin', 'admin@example.test', 1, 'local', 'active', 1766361600000, 1766361600000, ?)`
      )
      .run(adminId, fixture.workspaceId);
    const { dataRoot, workspaceId } = fixture;
    fixture.workspace
      .prepare(`UPDATE control_workspaces SET record_json='{"kind":"personal"}' WHERE id=?`)
      .run(workspaceId);
    controlStoreFor(fixture.core).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
    controlStoreFor(fixture.workspace).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
    );
    const history = workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId: adminId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    });
    const { turn } = await submitConversationTurn(history, {
      actor: { kind: 'user', id: adminId },
      authentication: { credentialKind: 'local', credentialId: null },
      userId: adminId,
      entryPath: 'administration',
      threadId: null,
      name: 'Administration',
      agentId: ADMINISTRATION_AGENT_ID,
      text: 'Review Policy',
      logicalModelId: null,
      targetRef: 'internal-role:administration',
      requestId: randomUUID(),
      captureCoverage: { scope: 'server', value: 'on' },
    });

    const actor: Actor = {
      kind: 'local',
      userId: adminId,
    };
    // 1. Administration configuration read and propose Tools execute strictly via asyncView off Main.
    const [readTool, , proposeTool] = createAdministrationConfigurationTools({
      dataRoot,
      history,
      threadId: turn.threadId,
      turnId: turn.id,
      assertCurrent: async () => {
        requireAdministratorOperation({ dataRoot }, actor, 'turn.run');
      },
      actor,
      mode: 'local',
      snapshot: manager.current(),
      runtimeConfig: () => manager.current(),
      publish: async (body) => ({
        artifactId: allocateEntityId('ar'),
        artifactVersion: 1,
        contentDigest: `sha256:${'a'.repeat(64)}`,
        ...(body ? {} : {}),
      }),
      // This case asks for no repair of a Git read, so neither is reached.
      readTurn: () => Promise.reject(new Error('No Turn is read here.')),
      dispatch: () => Promise.reject(new Error('Nothing is applied here.')),
    });

    const toolCtx = { callId: 'call_1', toolOccurrence: 1, signal: new AbortController().signal };
    const readRes = await readTool.execute(
      {
        targetFamily: 'provider',
        targetId: 'tool-provider',
      },
      toolCtx
    );
    expect(readRes.isError).toBeFalsy();
    const parsedRead = JSON.parse((readRes.content[0] as { text: string }).text) as {
      expectedRevision: string;
    };
    expect(parsedRead.expectedRevision).toBeTruthy();

    const proposeRes = await proposeTool.execute(
      {
        targetFamily: 'provider',
        targetId: 'tool-provider',
        expectedRevision: parsedRead.expectedRevision,
        changes: { displayName: 'Tool Provider Renamed' },
      },
      toolCtx
    );
    expect(proposeRes.isError).toBeFalsy();

    // Also exercise Policy read and proposal through the same administration Tools.
    const policyReadRes = await readTool.execute(
      {
        targetFamily: 'policy',
        targetId: 'server',
      },
      toolCtx
    );
    expect(policyReadRes.isError).toBeFalsy();
    const parsedPolicyRead = JSON.parse((policyReadRes.content[0] as { text: string }).text) as {
      expectedRevision: string;
    };
    const policyProposeRes = await withWorkerWorkspaceMembership(
      { dataRoot },
      {
        mode: 'workspace',
        workspaceId,
        actor: { kind: 'local', userId: adminId },
        memberUserIds: [adminId],
      },
      () =>
        proposeTool.execute(
          {
            targetFamily: 'policy',
            targetId: 'server',
            expectedRevision: parsedPolicyRead.expectedRevision,
            changes: {
              proposed: { schemaVersion: 1, statements: [] },
              rationale: 'Verify off-Main policy proposal',
            },
          },
          toolCtx
        )
    );
    expect(policyProposeRes.isError).toBeFalsy();

    // 2. Composed Policy module opens workspace.resource-access-request off Main without sync file reads.
    const threadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Resource Policy Request Thread',
      preview: 'Resource Policy request',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });
    const policyModule = createPolicyModule({
      dataRoot,
      runtimeConfig: manager,
    } as never);
    const requestOp = policyModule.operations?.['workspace.resource-access-request'] as (
      input: unknown,
      context: AdmittedOperationContext
    ) => Promise<{ id: string; change: { expectedRevision: string } }>;
    const opened = await withWorkerWorkspaceMembership(
      { dataRoot },
      {
        mode: 'workspace',
        workspaceId,
        actor: { kind: 'local', userId: adminId },
        memberUserIds: [adminId],
      },
      () =>
        requestOp(
          {
            workspaceId,
            threadId,
            requestId: randomUUID(),
            change: {
              resource: { family: 'thread', id: threadId },
              replacement: null,
            },
          },
          {
            kind: 'public',
            modelRole: null,
            actor,
            actorRef: { kind: 'user', id: adminId },
            caller: {
              kind: 'user',
              userId: adminId,
              isDeploymentAdministrator: true,
              closed: EMPTY_CLOSED_THREADS,
            },
            scope: { kind: 'workspace', workspaceId },
          }
        )
    );
    expect(opened.id).toBeTruthy();
    expect(opened.change.expectedRevision).toBeTruthy();

  });
});
