import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { dispatchLogicalModel } from '../llm/gateway-routes.js';
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import {
  feature,
  gateway,
  leaf,
  model,
  profile,
  subscriptions,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import * as runtime from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

function rootWith(text?: string) {
  const root = mkdtempSync(join(tmpdir(), 'gateway-startup-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'server', 'runtime'), { recursive: true });
  mkdirSync(join(root, 'config'), { recursive: true });
  const path = join(root, 'config', 'gateway.jsonc');
  if (text !== undefined) writeFileSync(path, text);
  return { root, path, read: () => readFileSync(path, 'utf8') };
}

it('keeps both manual routes and never contacts the backup when the first is offline', async () => {
  const routes = [leaf('offline'), leaf('ready')];
  const f = rootWith(JSON.stringify(gateway(model('writing', routes, 'manual'))));
  const { gatewayConfig } = runtime.loadRuntimeConfig(f.root);
  const ready = supply(gatewayConfig, [profile('ready')]);
  const attempt = vi.fn(async () => 'unexpected');
  await expect(
    dispatchLogicalModel({
      logicalModel: ready.resolve().logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: ready.provider,
      attempt,
    })
  ).rejects.toMatchObject({ code: 'gateway_logical_model_unavailable' });
  expect(attempt).not.toHaveBeenCalled();
  expect(gatewayConfig.logicalModels[0]?.routes).toEqual(routes);
  expect(gatewayConfig.logicalModels[0]?.routing).toEqual({ strategy: 'manual' });
  expect(gatewayConfig.requiredFeatures).toContain(feature);
});

it('uses the marked empty inventory for missing-file defaults without creating a file', () => {
  const f = rootWith();
  const fromDisk = runtime.loadRuntimeConfig(f.root);
  const fromEmptyTree = runtime.loadRuntimeConfigFromTree(f.root, {
    server: null,
    modelCatalog: null,
    modelPresets: null,
    gateway: null,
    internalRoleProfiles: null,
    providers: [],
    agents: [],
    users: [],
    workspaces: [],
    workspaceSkillIds: {},
  });
  for (const snapshot of [fromDisk, fromEmptyTree]) {
    expect(snapshot.gatewayConfig).toMatchObject({
      requiredFeatures: expect.arrayContaining([feature]),
      logicalModels: [],
      enabled: true,
    });
  }
  expect(existsSync(f.path)).toBe(false);
});

it('a subscription login leaves the marked first-install template byte for byte unchanged', async () => {
  const accounts = await subscriptions();
  onTestFinished(accounts.close);
  ensureConfigTemplateSurface(accounts.dataRoot);
  const path = join(accounts.dataRoot, 'config', 'gateway.jsonc');
  const original = readFileSync(path);
  const { pair } = await accounts.login('template-login', 'xai');
  expect(await accounts.manager.getStatus(pair)).toMatchObject({ status: 'logged_in' });
  const snapshot = runtime.loadRuntimeConfig(accounts.dataRoot, {
    subscriptionAccounts: accounts.manager,
  });
  expect(readFileSync(path)).toEqual(original);
  expect(snapshot.gatewayConfig.requiredFeatures).toContain(feature);
});

it('validation reports one info for an empty logical model while loading and safe reload stay quiet and read-only', async () => {
  const f = rootWith();
  mkdirSync(join(f.root, 'config', 'providers'));
  writeFileSync(
    join(f.root, 'config', 'providers', 'ready.provider.jsonc'),
    JSON.stringify({ schemaVersion: 1, ...profile('ready') })
  );
  const manager = runtime.createRuntimeConfigManager({ dataRoot: f.root });
  const files = new RuntimeConfigFileService({
    dataRoot: f.root,
    userId: allocateEntityId('usr'),
    workspaceIds: [],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const content = JSON.stringify(
    gateway(model('writing', [leaf('ready')]), model('empty-pool', []))
  );
  const draft = files.validate({ files: [{ id: 'gateway.jsonc', content }], mode: 'safe' });
  expect(draft.valid).toBe(true);
  expect(draft.diagnostics.filter((d) => d.fileId === 'gateway.jsonc')).toEqual([
    expect.objectContaining({ severity: 'info', message: expect.stringContaining('empty-pool') }),
  ]);
  expect(existsSync(f.path)).toBe(false);
  writeFileSync(f.path, content);
  expect((await manager.reload({ mode: 'safe', dryRun: false })).status).toBe('applied');
  for (const snapshot of [runtime.loadRuntimeConfig(f.root), manager.current()]) {
    expect(snapshot.gatewayConfig.logicalModels.map((m) => m.id)).toContain('empty-pool');
    expect(snapshot.diagnostics.filter((d) => d.source.endsWith('gateway.jsonc'))).toEqual([]);
  }
  expect(f.read()).toBe(content);
});

const unmarked = JSON.stringify({ schemaVersion: 1, logicalModels: [] });
const invalidGateway = /gateway\.jsonc[\s\S]*requiredFeatures/;

it('names the file and missing field at startup and leaves the bytes alone', () => {
  const f = rootWith(unmarked);
  expect(() => runtime.loadRuntimeConfig(f.root)).toThrow(invalidGateway);
  expect(f.read()).toBe(unmarked);
});

it('rejects an unmarked file on reload and retains the previous snapshot', async () => {
  const f = rootWith(JSON.stringify(gateway(model('writing', [leaf('ready')]))));
  const manager = runtime.createRuntimeConfigManager({ dataRoot: f.root });
  const previous = manager.current();
  writeFileSync(f.path, unmarked);
  const result = await manager.reload({ mode: 'safe', dryRun: false });
  expect(result.status).toBe('failed');
  expect(result.plan.rejected[0]?.summary).toMatch(invalidGateway);
  expect(manager.current()).toBe(previous);
  expect(f.read()).toBe(unmarked);
});

it('leaves a gateway.jsonc that already declares routes: "preset" byte for byte unchanged on startup', () => {
  const authored = [
    '// Authored preset tier comment stays intact.',
    '{',
    '  "schemaVersion": 1,',
    '  "requiredFeatures": ["gateway.routing.v1"],',
    '  "defaultLogicalModelId": "core",',
    '  "logicalModels": [',
    '    {',
    '      "id": "core",',
    '      "displayName": "Core",',
    '      "contextManagement": [{ "type": "compaction", "compactThreshold": 48000 }],',
    '      "routes": "preset"',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const f = rootWith(authored);
  runtime.loadRuntimeConfig(f.root);
  expect(f.read()).toBe(authored);
});

it('refuses legacy routes: "shipped" on startup naming the file, path, and accepted value', () => {
  const legacy = [
    '{',
    '  "schemaVersion": 1,',
    '  "requiredFeatures": ["gateway.routing.v1"],',
    '  "defaultLogicalModelId": "core",',
    '  "logicalModels": [',
    '    {',
    '      "id": "core",',
    '      "displayName": "Core",',
    '      "contextManagement": [{ "type": "compaction", "compactThreshold": 48000 }],',
    '      "routes": "shipped"',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const f = rootWith(legacy);
  let thrown = '';
  try {
    runtime.loadRuntimeConfig(f.root);
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  }
  expect(thrown).toContain('gateway.jsonc');
  expect(thrown).toContain('logicalModels[0].routes');
  expect(thrown).toContain('"shipped"');
  expect(thrown).toContain('"preset"');
  expect(f.read()).toBe(legacy);
});

it('loads 257 direct routes on startup', () => {
  const flatRoutes = Array.from({ length: 257 }, (_, i) => ({
    id: `r${i}`,
    providerProfileId: 'ready',
    providerModel: `m${i}`,
  }));
  const f = rootWith(JSON.stringify(gateway(model('writing', flatRoutes))));
  const snapshot = runtime.loadRuntimeConfig(f.root);
  expect(snapshot.gatewayConfig.requiredFeatures).toContain(feature);
  expect(snapshot.gatewayConfig.logicalModels[0]?.routes).toHaveLength(257);
});

it('names the file and missing field when validating an unmarked draft', () => {
  const f = rootWith();
  const manager = runtime.createRuntimeConfigManager({ dataRoot: f.root });
  const files = new RuntimeConfigFileService({
    dataRoot: f.root,
    userId: allocateEntityId('usr'),
    workspaceIds: [],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const draft = files.validate({
    files: [{ id: 'gateway.jsonc', content: unmarked }],
    mode: 'safe',
  });
  expect(draft.valid).toBe(false);
  expect(draft.diagnostics[0]).toMatchObject({
    fileId: 'gateway.jsonc',
    message: expect.stringContaining('requiredFeatures'),
  });
  expect(existsSync(f.path)).toBe(false);
});
