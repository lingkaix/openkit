import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

const dataRoots: string[] = [];

afterEach(() => {
  for (const root of dataRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-internal-role-write-'));
  dataRoots.push(dataRoot);
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const files = new RuntimeConfigFileService({
    dataRoot,
    userId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceIds: [],
    runtimeConfigManager,
    readRuntimeConfigStatus: () => runtimeConfigManager.status(),
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  return { dataRoot, files };
}

function profileDocument(deadlineMs: number): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      profiles: [
        {
          id: 'assistant-explicit',
          roleId: 'assistant',
          limits: { maxModelTurns: 4, maxToolCalls: 8, deadlineMs },
        },
      ],
    },
    null,
    2
  )}\n`;
}

describe('internal-role write admission', () => {
  it('rejects a new write below the objective-derived deadline floor while the retained reader preserves it', async () => {
    const { dataRoot, files } = fixture();
    const content = profileDocument(119_999);

    const validation = files.validate({
      files: [{ id: 'internal-role-profiles.jsonc', content }],
      mode: 'safe',
    });
    expect(validation.valid).toBe(false);
    expect(validation.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'invalid_internal-role_config',
        severity: 'error',
        fileId: 'internal-role-profiles.jsonc',
      })
    );
    await expect(
      files.createFile({ id: 'internal-role-profiles.jsonc', kind: 'internal-role', content })
    ).rejects.toMatchObject({ code: 'config_file_invalid' });
    expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);

    writeFileSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'), content);
    expect(loadRuntimeConfig(dataRoot).internalRoleProfiles.profiles[0]?.limits.deadlineMs).toBe(
      119_999
    );
  });

  it('admits the exact objective-derived deadline floor for a new write', async () => {
    const { files } = fixture();
    await expect(
      files.createFile({
        id: 'internal-role-profiles.jsonc',
        kind: 'internal-role',
        content: profileDocument(120_000),
      })
    ).resolves.toMatchObject({ file: { id: 'internal-role-profiles.jsonc' } });
  });
});
