import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BootV1Schema } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { workspaceTarget } from './workspace-target.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const smokeScript = join(repoRoot, 'scripts', 'docker', 'app-persistence-smoke.sh');

/**
 * Creates a host-mounted data-root fixture that matches the target persistence contract.
 *
 * @param workspaceId Workspace id to create under the canonical Workspace root.
 * @returns Temporary data root, and the owners' answers that the assertion-only mode needs.
 */
async function createMountedDataRootFixture(): Promise<{
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly localUserId: string;
  readonly workspaceDb: string;
}> {
  const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-app-smoke-'));

  for (const directory of [
    join(dataRoot, 'config', 'providers'),
    join(dataRoot, 'config', 'agents'),
    join(dataRoot, 'server', 'files'),
    join(dataRoot, 'server', 'db'),
    join(dataRoot, 'server', 'evidence'),
    join(dataRoot, 'server', 'exports'),
    join(dataRoot, 'server', 'logs'),
    join(dataRoot, 'server', 'runtime', 'config'),
    join(dataRoot, 'server', 'runtime', 'agents', 'agent_codex_host', 'resolved'),
    join(dataRoot, 'server', 'runtime', 'sessions'),
    join(dataRoot, 'server', 'migrations'),
    join(dataRoot, 'server', 'vendor', 'models.dev'),
  ]) {
    mkdirSync(directory, { recursive: true });
  }

  const coreDb = openCoreDb(dataRoot);
  let localUserId: string;
  try {
    applyMigrations(coreDb);
    localUserId = ensureLocalUser(coreDb);
  } finally {
    coreDb.sqlite.close();
  }
  const workspace = await createWorkspaceOffMain(dataRoot, {
    caller: { kind: 'user', userId: localUserId, isDeploymentAdministrator: true },
    name: 'App Smoke',
    requestId: randomUUID(),
  });
  const workspaceId = workspace.id;
  const { dbPath } = await workspaceTarget(dataRoot, workspaceId);
  await shutdownCoreStorageClient(dataRoot, { drain: true });

  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  for (const directory of [
    join(dataRoot, 'users', localUserId, 'files'),
    join(dataRoot, 'users', localUserId, 'data'),
    join(dataRoot, 'users', localUserId, 'db'),
    join(dataRoot, 'users', localUserId, 'logs'),
    join(dataRoot, 'users', localUserId, 'config'),
    join(workspaceRoot, 'files'),
    join(workspaceRoot, 'data'),
    join(workspaceRoot, 'db'),
    join(workspaceRoot, 'logs'),
    join(workspaceRoot, 'artifacts'),
    join(workspaceRoot, 'knowledge'),
    join(workspaceRoot, 'sources'),
    join(workspaceRoot, 'threads'),
    join(workspaceRoot, 'runtime'),
    join(workspaceRoot, 'reviews'),
    join(workspaceRoot, 'evidence'),
    join(workspaceRoot, 'indexes'),
    join(workspaceRoot, 'config'),
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(
    join(dataRoot, 'config', 'boot.jsonc'),
    '{ "schemaVersion": 1, "mode": "local" }\n'
  );
  writeFileSync(
    join(dataRoot, 'server', 'runtime', 'agents', 'agent_codex_host', 'resolved', 'latest.json'),
    '{ "agentId": "agent_codex_host" }\n'
  );
  writeFileSync(join(dataRoot, 'server', 'logs', 'app-smoke.log'), 'ok\n');
  writeFileSync(join(workspaceRoot, 'logs', 'app-smoke.log'), 'ok\n');

  return { dataRoot, workspaceId, localUserId, workspaceDb: relative(dataRoot, dbPath) };
}

/**
 * Runs the app persistence smoke in assertion-only mode.
 *
 * @param fixture Data root and the identities that its layout has to hold.
 * @returns Completed child process result.
 */
function runAssertOnlySmoke({
  dataRoot,
  workspaceId,
  localUserId,
  workspaceDb,
}: Awaited<ReturnType<typeof createMountedDataRootFixture>>): ReturnType<typeof spawnSync> {
  return spawnSync('bash', [smokeScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OPENKIT_APP_SMOKE_ASSERT_ONLY: '1',
      OPENKIT_APP_SMOKE_DATA_ROOT: dataRoot,
      OPENKIT_APP_SMOKE_WORKSPACE_ID: workspaceId,
      OPENKIT_APP_SMOKE_USER_ID: localUserId,
      OPENKIT_APP_SMOKE_WORKSPACE_DB: workspaceDb,
    },
  });
}

describe('app persistence smoke script', () => {
  it('seeds a server config accepted by the current strict schema', () => {
    const source = readFileSync(smokeScript, 'utf8');
    const seededConfig = source.match(/cat >"\$\{config_path\}" <<'JSON'\n([\s\S]*?)\nJSON/);

    expect(seededConfig?.[1]).toBeDefined();
    expect(() => BootV1Schema.parse(JSON.parse(seededConfig?.[1] ?? ''))).not.toThrow();
  });

  it('passes with the canonical layout and no obsolete Workspace record projection', async () => {
    const fixture = await createMountedDataRootFixture();
    const { dataRoot, workspaceId } = fixture;

    const result = runAssertOnlySmoke(fixture);

    expect(existsSync(join(dataRoot, 'workspaces', workspaceId, 'workspace-record.json'))).toBe(
      false
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('PASS data-root server/db/core.sqlite');
    expect(result.stdout).toContain('PASS data-root config/boot.jsonc');
    expect(result.stdout).toContain('PASS data-root server/files');
    expect(result.stdout).toContain('PASS data-root server/runtime');
    expect(result.stdout).toContain('PASS data-root server/vendor');
    expect(result.stdout).toContain(`PASS data-root workspaces/${workspaceId}/runtime`);
    expect(result.stdout).toContain('OpenKit app persistence smoke PASS');
  });

  it('fails when a required canonical subtree is missing', async () => {
    const fixture = await createMountedDataRootFixture();
    rmSync(join(fixture.dataRoot, 'server', 'runtime'), { recursive: true });

    const result = runAssertOnlySmoke(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('FAIL data-root server/runtime');
    expect(output).toContain('OpenKit app persistence smoke FAIL');
  });
});
