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
import {
  RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from '../config/runtime-config-files.js';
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

const tempRoots: string[] = [];
const fixtures: StorageFixture[] = [];

function createFixtureRoot(): {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: string;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-config-off-main-'));
  tempRoots.push(dataRoot);
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000011';
  const userId = 'usr_00000000-0000-7000-8000-000000000012';
  mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
  mkdirSync(join(dataRoot, 'workspaces', workspaceId, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'server.jsonc'),
    `${JSON.stringify({ schemaVersion: 1 }, null, 2)}\n`
  );
  writeFileSync(
    join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
    `${JSON.stringify({ schemaVersion: 1, workspace: { name: 'Off-Main Workspace', roots: [] } }, null, 2)}\n`
  );
  return { dataRoot, workspaceId, userId };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

afterAll(async () => {
  await fileWorkerClient.shutdownFileWorker();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Serving configuration file operations execute off Main via the shared file worker', () => {
  it('routes list, read, create, update, validate, delete, and reload through the shared file worker without creating overlay temp trees', async () => {
    const { dataRoot, workspaceId, userId } = createFixtureRoot();
    const manager = createRuntimeConfigManager({ dataRoot });
    const service = new RuntimeConfigFileService({
      dataRoot,
      workspaceIds: [workspaceId],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const asyncFiles = service.asyncView();

    const listSpy = vi.spyOn(fileWorkerClient, 'fileWorkerListConfigFiles');
    const readSpy = vi.spyOn(fileWorkerClient, 'fileWorkerReadConfigFile');
    const treeSpy = vi.spyOn(fileWorkerClient, 'fileWorkerReadConfigTree');
    const saveSpy = vi.spyOn(fileWorkerClient, 'fileWorkerSaveConfigFile');
    const deleteSpy = vi.spyOn(fileWorkerClient, 'fileWorkerDeleteConfigFile');

    const listed = await asyncFiles.listFiles();
    expect(listed.files.some((file) => file.id === 'server.jsonc')).toBe(true);
    expect(listSpy).toHaveBeenCalledTimes(1);

    const readServer = await asyncFiles.readFile('server.jsonc');
    expect(readServer.file.id).toBe('server.jsonc');
    expect(readSpy).toHaveBeenCalledTimes(1);

    const providerId = 'providers/offmain.provider.jsonc';
    const providerContent = `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'offmain',
        displayName: 'Off-Main Provider',
        kind: 'custom',
        baseUrl: 'https://openrouter.ai/api/v1',
        models: ['openai/gpt-5.1'],
        defaultModel: 'openai/gpt-5.1',
      },
      null,
      2
    )}\n`;
    const created = await asyncFiles.createFile({
      id: providerId,
      kind: 'provider',
      content: providerContent,
    });
    expect(created.file.revision).toBeTruthy();
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Draft validation reads the config tree off Main and overlays in memory with zero temp trees.
    const overlaysBefore = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('openkit-config-overlay-')
    );
    const updatedProviderContent = providerContent.replace(
      'Off-Main Provider',
      'Off-Main Provider v2'
    );
    const validated = await asyncFiles.validate({
      files: [{ id: providerId, content: updatedProviderContent }],
      mode: 'safe',
    });
    const overlaysAfter = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('openkit-config-overlay-')
    );
    expect(validated.valid).toBe(true);
    expect(overlaysAfter).toEqual(overlaysBefore);
    expect(treeSpy).toHaveBeenCalled();

    // Update enforces CAS revision off Main; stale revision fails closed with 409.
    const updated = await asyncFiles.updateFile({
      id: providerId,
      kind: 'provider',
      expectedRevision: created.file.revision,
      content: updatedProviderContent,
    });
    expect(updated.file.revision).not.toBe(created.file.revision);
    await expect(
      asyncFiles.updateFile({
        id: providerId,
        kind: 'provider',
        expectedRevision: created.file.revision,
        content: updatedProviderContent,
      })
    ).rejects.toMatchObject({ code: 'config_revision_conflict', status: 409 });

    // Workspace policy edits via generic file update are refused atomically inside the CAS turn.
    const wsId = `workspaces/${workspaceId}/workspace.jsonc`;
    const wsRead = await asyncFiles.readFile(wsId);
    await expect(
      asyncFiles.updateFile(
        {
          id: wsId,
          kind: 'workspace',
          expectedRevision: wsRead.file.revision,
          content: JSON.stringify({
            schemaVersion: 1,
            workspace: {
              name: 'Off-Main Workspace',
              roots: [],
              policy: { mediation: { schemaVersion: 1, statements: [] } },
            },
          }),
        },
        { requireUnchangedWorkspacePolicy: true }
      )
    ).rejects.toMatchObject({ code: 'resource_policy_confirmation_required', status: 409 });

    // Reload also loads the tree through the shared off-Main file worker.
    const treeCountBeforeReload = treeSpy.mock.calls.length;
    const reloaded = await manager.reload({ dryRun: false, mode: 'safe' });
    expect(reloaded.status).toBe('applied');
    expect(treeSpy.mock.calls.length).toBeGreaterThan(treeCountBeforeReload);

    // Delete runs through the shared off-Main file worker and rechecks revision.
    await expect(
      asyncFiles.deleteFile({
        id: providerId,
        kind: 'provider',
        expectedRevision: created.file.revision!,
      })
    ).rejects.toMatchObject({ code: 'config_revision_conflict', status: 409 });
    await asyncFiles.deleteFile({
      id: providerId,
      kind: 'provider',
      expectedRevision: updated.file.revision!,
    });
    expect(deleteSpy).toHaveBeenCalled();
  });

  it('preserves a concurrent revision edit that lands while Provider delete awaits Vault revocation', async () => {
    const { dataRoot, workspaceId, userId } = createFixtureRoot();
    const manager = createRuntimeConfigManager({ dataRoot });
    const providerId = 'providers/revoked.provider.jsonc';
    const providerPath = join(dataRoot, 'config', providerId);
    const initialContent = `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'revoked',
        displayName: 'Revoked Provider',
        kind: 'custom',
        baseUrl: 'https://openrouter.ai/api/v1',
        models: ['openai/gpt-5.1'],
        defaultModel: 'openai/gpt-5.1',
        secretRef: 'vault://vault_00000000-0000-7000-8000-000000000099',
      },
      null,
      2
    )}\n`;
    const concurrentContent = initialContent.replace('Revoked Provider', 'Concurrently Edited');
    const writer = new RuntimeConfigFileService({
      dataRoot,
      workspaceIds: [workspaceId],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const created = await writer.createFile({
      id: providerId,
      kind: 'provider',
      content: initialContent,
    });

    // Nobody knows whether its key was revoked, so the file stays and the caller learns it.
    await expect(
      new RuntimeConfigFileService({
        dataRoot,
        workspaceIds: [workspaceId],
        userId,
        runtimeConfigManager: manager,
        readRuntimeConfigStatus: () => manager.status(),
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        revokeProviderSecret: async () => {
          throw new VaultChangeUnknownError({});
        },
      }).deleteFile({
        id: providerId,
        kind: 'provider',
        expectedRevision: created.file.revision!,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(readFileSync(providerPath, 'utf8')).toBe(initialContent);

    const deleter = new RuntimeConfigFileService({
      dataRoot,
      workspaceIds: [workspaceId],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      revokeProviderSecret: async () => {
        await writer.updateFile({
          id: providerId,
          kind: 'provider',
          expectedRevision: created.file.revision,
          content: concurrentContent,
        });
      },
    });

    let caught: unknown;
    try {
      await deleter.deleteFile({
        id: providerId,
        kind: 'provider',
        expectedRevision: created.file.revision!,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimeConfigFileServiceError);
    expect(caught).toMatchObject({ code: 'config_revision_conflict', status: 409 });
    expect(readFileSync(providerPath, 'utf8')).toBe(concurrentContent);
  });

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
    mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
    mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });
    mkdirSync(join(dataRoot, 'workspaces', workspaceId, 'config'), { recursive: true });
    writeFileSync(
      join(dataRoot, 'config', 'server.jsonc'),
      `${JSON.stringify(writeRetainedV1({}), null, 2)}\n`
    );
    writeFileSync(
      join(dataRoot, 'config', 'providers', 'tool-provider.provider.jsonc'),
      `${JSON.stringify(
        writeRetainedV1({
          id: 'tool-provider',
          displayName: 'Tool Provider',
          kind: 'custom',
          baseUrl: 'https://openrouter.ai/api/v1',
          models: ['openai/gpt-5.1'],
          defaultModel: 'openai/gpt-5.1',
        }),
        null,
        2
      )}\n`
    );
    writeFileSync(
      join(dataRoot, 'config', 'gateway.jsonc'),
      `${JSON.stringify(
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
        null,
        2
      )}\n`
    );
    writeFileSync(
      join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
      `${JSON.stringify({ schemaVersion: 1, workspace: { name: 'Policy WS', roots: [] } }, null, 2)}\n`
    );

    const manager = createRuntimeConfigManager({ dataRoot });
    await manager.reload({ dryRun: false, mode: 'safe' });

    const actor: Actor = {
      kind: 'local',
      userId: adminId,
    };
    const syncListSpy = vi.spyOn(RuntimeConfigFileService.prototype, 'listFiles');
    const syncReadSpy = vi.spyOn(RuntimeConfigFileService.prototype, 'readFile');
    const syncValidateSpy = vi.spyOn(RuntimeConfigFileService.prototype, 'validate');
    const workerReadSpy = vi.spyOn(fileWorkerClient, 'fileWorkerReadConfigFile');
    const workerTreeSpy = vi.spyOn(fileWorkerClient, 'fileWorkerReadConfigTree');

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
      files: new RuntimeConfigFileService({
        dataRoot,
        workspaceIds: [],
        userId: adminId,
        runtimeConfigManager: manager,
        readRuntimeConfigStatus: () => manager.status(),
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      }).asyncView(),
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

    expect(syncListSpy).not.toHaveBeenCalled();
    expect(syncReadSpy).not.toHaveBeenCalled();
    expect(syncValidateSpy).not.toHaveBeenCalled();
    expect(workerReadSpy).toHaveBeenCalled();
    expect(workerTreeSpy).toHaveBeenCalled();
  });
});
