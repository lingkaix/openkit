// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import { createRuntimeConfigManager } from './runtime-config.js';
import { RuntimeConfigFileService, RuntimeConfigFileServiceError } from './runtime-config-files.js';

const tempRoots: string[] = [];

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

afterEach(() => {
  vi.restoreAllMocks();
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
    });
    const created = await writer.createFile({
      id: providerId,
      kind: 'provider',
      content: initialContent,
    });

    const deleter = new RuntimeConfigFileService({
      dataRoot,
      workspaceIds: [workspaceId],
      userId,
      runtimeConfigManager: manager,
      readRuntimeConfigStatus: () => manager.status(),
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
});
