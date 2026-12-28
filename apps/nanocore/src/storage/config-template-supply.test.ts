import { execFileSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { BootConfigError } from '../config/mode.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { prepareDatabases } from './boot-preparation.js';
import { ensureConfigTemplateSurface, ensureLayout } from './fs-layout.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const roots: string[] = [];
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-first-config-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('does not publish the layout marker when initial configuration fails', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  mkdirSync(join(root, 'config'));
  writeFileSync(agents, 'not a directory');
  expect(() => ensureLayout(root)).toThrow();
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  rmSync(agents);
  ensureLayout(root);
  expect(existsSync(join(agents, 'pi.agent.jsonc'))).toBe(true);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(true);
});

it('completes an interrupted first copy and preserves every published file on restart', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  const providers = join(root, 'config', 'providers');
  const snapshot = () =>
    [agents, providers].flatMap((directory) =>
      readdirSync(directory)
        .sort()
        .map((name) => {
          const path = join(directory, name);
          return { path, content: readFileSync(path, 'utf8') };
        })
    );
  ensureConfigTemplateSurface(root);
  const initial = snapshot();
  const partial = [
    join(agents, 'pi.agent.jsonc'),
    join(providers, 'openrouter-default.provider.jsonc'),
    join(providers, 'openai-codex-subscription.provider.jsonc.example'),
  ];
  for (const path of partial) rmSync(path);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  ensureLayout(root);
  const supplied = snapshot();
  expect(supplied.map(({ path }) => path)).toEqual(initial.map(({ path }) => path));
  for (const { path, content } of initial)
    if (!partial.includes(path)) expect(readFileSync(path, 'utf8') === content).toBe(true);
  ensureConfigTemplateSurface(root);
  ensureLayout(root);
  expect(snapshot()).toEqual(supplied);
});

it('keeps empty Agent and provider directories empty including examples after initial supply', () => {
  const root = freshRoot();
  ensureLayout(root);
  const directories = ['agents', 'providers'].map((name) => join(root, 'config', name));
  for (const directory of directories) {
    const files = readdirSync(directory);
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) rmSync(join(directory, name));
  }
  ensureConfigTemplateSurface(root);
  ensureLayout(root);
  for (const directory of directories) expect(readdirSync(directory)).toEqual([]);
});

it.each(['team.agent.jsonc', 'pi.agent.jsonc'])(
  'respects an operator-provided %s on first start',
  (name) => {
    const reference = freshRoot();
    ensureConfigTemplateSurface(reference);
    const supplied = join(reference, 'config', 'agents');
    const root = freshRoot();
    const agents = join(root, 'config', 'agents');
    mkdirSync(agents, { recursive: true });
    const authored = join(agents, name);
    const content = `// Team Agent\n${readFileSync(join(supplied, 'pi.agent.jsonc'), 'utf8')}`;
    writeFileSync(authored, content);
    ensureConfigTemplateSurface(root);
    ensureLayout(root);
    expect(readdirSync(agents).sort()).toEqual(
      name === 'team.agent.jsonc' ? [name] : readdirSync(supplied).sort()
    );
    expect(readFileSync(authored, 'utf8')).toBe(content);
    expect(existsSync(join(root, 'config', 'providers', 'openrouter-default.provider.jsonc'))).toBe(
      true
    );
  }
);

it('withholds the marker while an Agent directory sync fails even after the files are visible', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  const last = join(agents, 'pi.agent.jsonc');
  const marker = join(root, 'server', 'layout.json');
  const sync = fs.fsyncSync;
  const fault = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (existsSync(last) && fs.fstatSync(fd).ino === fs.statSync(agents).ino)
      throw new Error('Agent directory sync failed');
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => ensureLayout(root)).toThrow('Agent directory sync failed');
      expect(existsSync(last)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  ensureLayout(root);
  expect(existsSync(marker)).toBe(true);
});

it('does not recreate deleted root config files after server/layout.json exists', () => {
  const root = freshRoot();
  ensureLayout(root);
  const configDir = join(root, 'config');
  const rootFiles = [
    'server.jsonc',
    'gateway.jsonc',
    'internal-role-profiles.jsonc',
    'model-catalog.jsonc',
  ] as const;
  for (const name of rootFiles) {
    expect(existsSync(join(configDir, name))).toBe(true);
    rmSync(join(configDir, name));
  }
  ensureConfigTemplateSurface(root);
  ensureLayout(root);
  for (const name of rootFiles) {
    expect(existsSync(join(configDir, name))).toBe(false);
  }
});

it('fails closed when server.jsonc is absent after initialization and reports other absent root files without recreating them', async () => {
  const root = freshRoot();
  ensureLayout(root);
  const initialSnapshot = loadRuntimeConfig(root);
  const manager = createRuntimeConfigManager({ dataRoot: root, initialSnapshot });

  // Deleting server.jsonc after layout.json stops boot and rejects reload while keeping live snapshot.
  const serverPath = join(root, 'config', 'server.jsonc');
  const savedServer = readFileSync(serverPath, 'utf8');
  rmSync(serverPath);

  let bootError: unknown;
  try {
    loadRuntimeConfig(root);
  } catch (error) {
    bootError = error;
  }
  expect(bootError).toBeInstanceOf(BootConfigError);
  expect((bootError as BootConfigError).code).toBe('missing_server_config');
  expect((bootError as BootConfigError).message).toContain('DATA_ROOT/config/server.jsonc');

  const failedReload = await manager.reload({ mode: 'safe', dryRun: false });
  expect(failedReload.status).toBe('failed');
  expect(manager.current().version).toBe(initialSnapshot.version);

  // Restore server.jsonc and delete the remaining root config files: they stay absent and report diagnostics.
  writeFileSync(serverPath, savedServer, 'utf8');
  rmSync(join(root, 'config', 'gateway.jsonc'));
  rmSync(join(root, 'config', 'internal-role-profiles.jsonc'));
  rmSync(join(root, 'config', 'model-catalog.jsonc'));

  ensureConfigTemplateSurface(root);
  expect(existsSync(join(root, 'config', 'gateway.jsonc'))).toBe(false);
  expect(existsSync(join(root, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
  expect(existsSync(join(root, 'config', 'model-catalog.jsonc'))).toBe(false);

  const snapshot = loadRuntimeConfig(root);
  expect(snapshot.gatewayConfig.logicalModels).toEqual([]);
  expect(snapshot.internalRoleProfiles.profiles).toEqual([]);
  expect(snapshot.modelCatalog.providers).toEqual({});
  expect(snapshot.diagnostics.map((entry) => entry.code)).toEqual(
    expect.arrayContaining([
      'config.gateway_missing',
      'config.internal_role_profiles_missing',
      'config.model_catalog_missing',
    ])
  );
  expect(snapshot.diagnostics.every((entry) => entry.severity === 'warning')).toBe(true);
});

it('never reaches server.jsonc absent during normal first start, whole-deployment restore, or container installation', async () => {
  // 1. Normal first start supplies server.jsonc before writing server/layout.json.
  const firstStartRoot = freshRoot();
  ensureConfigTemplateSurface(firstStartRoot);
  expect(existsSync(join(firstStartRoot, 'config', 'server.jsonc'))).toBe(true);
  ensureLayout(firstStartRoot);
  expect(existsSync(join(firstStartRoot, 'server', 'layout.json'))).toBe(true);
  expect(loadRuntimeConfig(firstStartRoot).diagnostics).toEqual([]);

  // 2. Whole-deployment backup and restore preserves server.jsonc alongside server/layout.json.
  const container = freshRoot();
  const sourceRoot = join(container, 'source');
  const backupRoot = join(container, 'backup');
  const restoredRoot = join(freshRoot(), 'restored');
  await prepareDatabases(sourceRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const captured = await captureDataRoot({
    dataRoot: sourceRoot,
    backupRoot,
    earlier: null,
    isHeld: true,
  });
  await sealDataRootBackup({
    backupId: 'drb_00000000-0000-72d0-89a7-67474a8170dc',
    backupRoot,
    captured,
    startedAt: '2026-12-27T00:00:00.000Z',
  });
  await restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot, replaces: 'none' });
  expect(existsSync(join(restoredRoot, 'server', 'layout.json'))).toBe(true);
  expect(existsSync(join(restoredRoot, 'config', 'server.jsonc'))).toBe(true);
  expect(loadRuntimeConfig(restoredRoot).diagnostics).toEqual([]);

  // 3. Container installation (run-app.sh seed-only) writes server.jsonc before layout.json,
  //    and refuses if an operator deletes server.jsonc after layout.json exists.
  const dockerRoot = join(freshRoot(), 'docker-data');
  execFileSync('bash', [join(REPO_ROOT, 'scripts/docker/run-app.sh')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      OPENKIT_APP_DATA_ROOT: dockerRoot,
      OPENKIT_APP_SEED_ONLY: '1',
    },
    stdio: 'pipe',
  });
  expect(existsSync(join(dockerRoot, 'config', 'server.jsonc'))).toBe(true);
  ensureLayout(dockerRoot);
  expect(existsSync(join(dockerRoot, 'server', 'layout.json'))).toBe(true);
  expect(loadRuntimeConfig(dockerRoot).diagnostics).toEqual([]);

  rmSync(join(dockerRoot, 'config', 'server.jsonc'));
  expect(() =>
    execFileSync('bash', [join(REPO_ROOT, 'scripts/docker/run-app.sh')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        OPENKIT_APP_DATA_ROOT: dockerRoot,
        OPENKIT_APP_SEED_ONLY: '1',
      },
      stdio: 'pipe',
    })
  ).toThrow();
  expect(existsSync(join(dockerRoot, 'config', 'server.jsonc'))).toBe(false);
});
