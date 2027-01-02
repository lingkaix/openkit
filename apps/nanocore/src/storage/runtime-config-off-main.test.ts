// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { ConfigReadSet } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createAdministrationConfigurationTools } from '../administration/configuration-tools.js';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createPolicyModule } from '../composition/policy.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import { submitConversationTurn } from '../history/conversation-turns.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { requireAdministratorOperation } from '../policy/operation-authorizer.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { coreTarget } from './workspace-target.js';

describe('Configuration read and proposal placement', () => {
  it('serves administration Tools and Policy resource-access requests off Main', async ({
    onTestFinished,
  }) => {
    const fixture = await createLocalWorkspaceFixture();
    onTestFinished(async () => {
      vi.restoreAllMocks();
      await fixture.close();
    });
    const { dataRoot } = fixture;
    const adminId = fixture.memberIds[0]!;
    const workspaceId = await ensurePersonalWorkspace(dataRoot, adminId);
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

    const actor = {
      kind: 'local' as const,
      userId: adminId,
    };
    const client = getCoreStorageClient(dataRoot);
    const storage = configStorageOperations.ops;
    const target = coreTarget(dataRoot);
    for (const [kind, instanceId, document] of [
      [
        'provider',
        'tool-provider',
        {
          schemaVersion: 2,
          id: 'tool-provider',
          displayName: 'Tool Provider',
          kind: 'custom',
          baseUrl: 'https://openrouter.ai/api/v1',
          models: ['openai/gpt-5.1'],
          defaultModel: 'openai/gpt-5.1',
          credentialSource: { kind: 'none' },
        },
      ],
      [
        'gateway',
        'default',
        {
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          logicalModels: [
            {
              id: 'default',
              displayName: 'Default Model',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                {
                  id: 'primary',
                  providerProfileId: 'tool-provider',
                  providerModel: 'openai/gpt-5.1',
                },
              ],
            },
          ],
          defaultLogicalModelId: 'default',
        },
      ],
    ] as const) {
      const key = { scopeKind: 'server', ownerId: 'server', kind, instanceId } as const;
      const { currentRevisionId: expectedRevisionId } = await client.read(
        target,
        storage.readHeadOrRevisionWithGenerationCore,
        { key }
      );
      const input = { key, expectedRevisionId, text: JSON.stringify(document), remove: false };
      const { readSet } = await client.read(target, storage.validateTextCore, {
        ...input,
        allowChannelRefusalRemoval: true,
      });
      await client.write(target, storage.applyTextCore, {
        key,
        text: input.text,
        remove: false,
        actor,
        actorRef: { kind: 'user', id: adminId },
        caller: { kind: 'user', userId: adminId, isDeploymentAdministrator: true },
        requestId: randomUUID(),
        reason: 'Configure the Administration Tools model',
        serverMode: false,

        expectedReadSet: readSet!,
      });
    }
    const manager = await openRuntimeConfig({ dataRoot, mode: 'local' });
    const reads = vi.spyOn(client, 'read');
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
    expect(reads.mock.calls.map(([, op]) => op)).toContain(
      storage.readHeadOrRevisionWithGenerationCore
    );
    const parsedRead = JSON.parse((readRes.content[0] as { text: string }).text) as {
      expectedRevision: string;
      readSet: ConfigReadSet;
    };
    expect(parsedRead.expectedRevision).toBeTruthy();

    const proposeRes = await proposeTool.execute(
      {
        targetFamily: 'provider',
        targetId: 'tool-provider',
        expectedRevision: parsedRead.expectedRevision,
        readSet: parsedRead.readSet,
        changes: { displayName: 'Tool Provider Renamed' },
      },
      toolCtx
    );
    expect(proposeRes.isError).toBeFalsy();
    expect(reads.mock.calls.map(([, op]) => op)).toContain(storage.validateTextCore);

    // Also exercise Policy read and proposal through the same administration Tools.
    const readsBeforePolicyRead = reads.mock.calls.length;
    const policyReadRes = await readTool.execute(
      {
        targetFamily: 'policy',
        targetId: 'server',
      },
      toolCtx
    );
    expect(policyReadRes.isError).toBeFalsy();
    const policyReadOps = reads.mock.calls
      .slice(readsBeforePolicyRead)
      .map(([, op]) => (op as { readonly op?: string }).op);
    expect(policyReadOps.some((name) => name?.includes('policy'))).toBe(true);
    const parsedPolicyRead = JSON.parse((policyReadRes.content[0] as { text: string }).text) as {
      expectedRevision: string;
    };
    const readsBeforePolicyPropose = reads.mock.calls.length;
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
    const policyProposeOps = reads.mock.calls
      .slice(readsBeforePolicyPropose)
      .map(([, op]) => (op as { readonly op?: string }).op);
    expect(policyProposeOps.some((name) => name?.includes('policy'))).toBe(true);

    // Open the request through the composed Policy module.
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
    const readsBeforeResourceRequest = reads.mock.calls.length;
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
    const resourcePolicyReadCalls = reads.mock.calls
      .slice(readsBeforeResourceRequest)
      .filter(
        ([callTarget, op]) =>
          (callTarget as { readonly scope?: string }).scope === 'workspace' &&
          (op as { readonly op?: string }).op === 'config-revision.policy.workspace.head.read'
      );
    expect(resourcePolicyReadCalls.length).toBeGreaterThan(0);
  });
});
