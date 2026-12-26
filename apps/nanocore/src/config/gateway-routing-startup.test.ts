// Gateway route layers §§1, 4 and format condition 5. Startup needs an owner before either config reader.
// Runtime-config export: prepareGatewayConfigForStartup(dataRoot, { bootId })
// returns the retained DataRootLock (lock) and removed conflict JSONPaths (removedPaths).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { parse } from 'jsonc-parser';
import { expect, it, onTestFinished, vi } from 'vitest';
import { acquireDataRootLock, type DataRootLock, DataRootLockError } from '../bootstrap/lock.js';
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

type Preparation = {
  migrated?: boolean;
  lock?: DataRootLock | null;
  removedPaths?: readonly string[];
};
async function prepare(dataRoot: string, bootId: string): Promise<Preparation> {
  const owner = Reflect.get(runtime, 'prepareGatewayConfigForStartup') as
    | ((root: string, options: { bootId: string }) => Preparation | Promise<Preparation>)
    | undefined;
  return owner ? await owner(dataRoot, { bootId }) : {};
}
function rootWith(text?: string) {
  const root = mkdtempSync(join(tmpdir(), 'gateway-startup-'));
  onTestFinished(() => {
    try {
      chmodSync(join(root, 'config'), 0o755);
      chmodSync(join(root, 'config', 'gateway.jsonc'), 0o644);
    } catch {
      // Ignore cleanup mode errors when files do not exist.
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'server', 'runtime'), { recursive: true });
  mkdirSync(join(root, 'config'), { recursive: true });
  const path = join(root, 'config', 'gateway.jsonc');
  if (text !== undefined) writeFileSync(path, text);
  return { root, path, read: () => readFileSync(path, 'utf8') };
}
const routes = [leaf('offline'), leaf('ready')];
const legacyModel = {
  id: 'writing',
  displayName: 'Writing',
  routes,
  contextManagement: [{ type: 'compaction', compactThreshold: 8900 }],
};
function legacy(autoFailover?: boolean) {
  return JSON.stringify({
    schemaVersion: 1,
    defaultLogicalModelId: 'writing',
    titleLogicalModelId: 'writing',
    logicalModels: [
      { ...legacyModel, ...(autoFailover === undefined ? {} : { routing: { autoFailover } }) },
    ],
  });
}

it('migrates false to manual with both routes retained and never contacts the backup when the first is offline', async () => {
  const f = rootWith(legacy(false));
  const { lock } = await prepare(f.root, 'manual');
  try {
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
  } finally {
    lock?.release();
  }
});

it.each([true, undefined])(
  'migrates autoFailover %s to order before the manager takes its snapshot',
  async (value) => {
    const f = rootWith(legacy(value));
    const { lock } = await prepare(f.root, 'order');
    try {
      const config = runtime
        .createRuntimeConfigManager({ dataRoot: f.root })
        .current().gatewayConfig;
      expect(config.logicalModels[0]).toMatchObject({
        ...legacyModel,
        routing: { strategy: 'order' },
      });
      expect(config.logicalModels[0]?.routing).not.toHaveProperty('autoFailover');
      expect(config.requiredFeatures).toContain(feature);
    } finally {
      lock?.release();
    }
  }
);

it('removes conflicting single-line JSONC keys with their locations and preserves comments, extensions and bindings across restarts', async () => {
  const source = legacy(false)
    .replace(
      '"autoFailover":false',
      '"strategy":"smart",/*retain me*/"pick":"ready","autoFailover":false,"annotation":"retained",'
    )
    .replace('"id":"offline"', '"id":"offline","logicalModelId":"stale"')
    .replace(/}$/, ',"extensions":{"example":{"preserve":true}},}');
  const f = rootWith(source);
  const first = await prepare(f.root, 'first');
  let migrated: string;
  try {
    migrated = f.read();
    expect(first.removedPaths).toEqual(
      expect.arrayContaining([
        '$.logicalModels[0].routing.strategy',
        '$.logicalModels[0].routing.pick',
        '$.logicalModels[0].routes[0].logicalModelId',
      ])
    );
    expect(migrated).toContain('/*retain me*/');
    const decoded = parse(migrated, [], { allowTrailingComma: true });
    expect(decoded).toMatchObject({
      requiredFeatures: expect.arrayContaining([feature]),
      defaultLogicalModelId: 'writing',
      titleLogicalModelId: 'writing',
      extensions: { example: { preserve: true } },
      logicalModels: [legacyModel],
    });
    expect(decoded.logicalModels[0].routing).toEqual({
      strategy: 'manual',
      annotation: 'retained',
    });
    expect(decoded.logicalModels[0].routes).toEqual(routes);
    expect(runtime.loadRuntimeConfig(f.root).gatewayConfig.logicalModels[0]?.routing).toEqual({
      strategy: 'manual',
    });
  } finally {
    first.lock?.release();
  }
  const second = await prepare(f.root, 'second');
  try {
    runtime.loadRuntimeConfig(f.root);
    expect(f.read()).toBe(migrated);
  } finally {
    second.lock?.release();
  }
});

it('a competing startup cannot migrate under another instance lock and the migrating holder keeps ownership', async () => {
  const original = legacy(true);
  const f = rootWith(original);
  const incumbent = acquireDataRootLock(f.root, { bootId: 'incumbent' });
  try {
    await expect(
      prepare(f.root, 'competitor').then((result) => result.lock?.release())
    ).rejects.toBeInstanceOf(DataRootLockError);
    expect(f.read()).toBe(original);
  } finally {
    incumbent.release();
  }
  const { lock } = await prepare(f.root, 'winner');
  try {
    expect(runtime.loadRuntimeConfig(f.root).gatewayConfig.requiredFeatures).toContain(feature);
    expect(() => acquireDataRootLock(f.root, { bootId: 'late' }).release()).toThrow(
      DataRootLockError
    );
  } finally {
    lock?.release();
  }
  acquireDataRootLock(f.root, { bootId: 'after-exit' }).release();
});

it('uses the marked empty inventory for missing-file defaults without creating a file', () => {
  const f = rootWith();
  const fromDisk = runtime.loadRuntimeConfig(f.root);
  const fromEmptyTree = runtime.loadRuntimeConfigFromTree(f.root, {
    server: null,
    modelCatalog: null,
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

// Format condition 5 deciding cases.
it('refuses an unmigrated invalid legacy file without rewriting bytes and keeps the original schema refusal', async () => {
  const invalid = JSON.stringify({
    schemaVersion: 1,
    logicalModels: [{ id: 'broken', displayName: 'Broken', routes: [] }],
  });
  const f = rootWith(invalid);
  await expect(prepare(f.root, 'invalid')).rejects.toThrow(/Invalid runtime config/);
  expect(f.read()).toBe(invalid);
});

it('fails clearly with the file name and exact manual edits when legacy gateway.jsonc cannot be written', async () => {
  const original = legacy(false);
  const f = rootWith(original);
  chmodSync(join(f.root, 'config'), 0o555);
  try {
    await expect(prepare(f.root, 'readonly')).rejects.toThrow(
      /config\/gateway\.jsonc[\s\S]*not changed[\s\S]*gateway\.routing\.v1[\s\S]*strategy[\s\S]*manual/i
    );
    expect(f.read()).toBe(original);
  } finally {
    chmodSync(join(f.root, 'config'), 0o755);
  }
});

it('refuses reload of an unmigrated legacy gateway.jsonc and explains that a restart migrates it', async () => {
  const f = rootWith(JSON.stringify(gateway(model('writing', [leaf('ready')]))));
  const manager = runtime.createRuntimeConfigManager({ dataRoot: f.root });
  const oldText = legacy(false);
  writeFileSync(f.path, oldText);
  const result = await manager.reload({ mode: 'safe', dryRun: false });
  expect(result.status).toBe('failed');
  expect(result.plan.rejected[0]?.summary).toMatch(/restart/i);
  expect(f.read()).toBe(oldText);
});

it('migrates a restored backup containing a legacy gateway.jsonc on the next startup', async () => {
  const f = rootWith(JSON.stringify(gateway(model('writing', [leaf('ready')]))));
  const restoredLegacy = legacy(false);
  writeFileSync(f.path, restoredLegacy);
  const { lock } = await prepare(f.root, 'after-restore');
  try {
    const snapshot = runtime.loadRuntimeConfig(f.root);
    expect(snapshot.gatewayConfig.requiredFeatures).toContain(feature);
    expect(snapshot.gatewayConfig.logicalModels[0]?.routing).toEqual({ strategy: 'manual' });
  } finally {
    lock?.release();
  }
});

it('leaves a gateway.jsonc that already declares routes: "shipped" byte for byte unchanged on startup', async () => {
  const authored = [
    '// Authored shipped tier comment stays intact.',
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
  const f = rootWith(authored);
  const result = await prepare(f.root, 'shipped-already-migrated');
  try {
    expect(result.migrated).toBe(false);
    expect(result.lock).toBeNull();
    expect(f.read()).toBe(authored);
  } finally {
    result.lock?.release();
  }
});

it('migrates legacy gateway.jsonc with comments before commas and commas inside comments while keeping all comments', async () => {
  const samples = [
    ['{"autoFailover": true /* why */ , "note": "n"}', 'order', ['/* why */']],
    ['{"autoFailover": true // why\n , "note": "n"}', 'order', ['// why']],
    ['{"autoFailover": true /* why */,}', 'order', ['/* why */']],
    ['{"note": "n", // a, b\n"autoFailover": true}', 'order', ['// a, b']],
    ['{"note": "n" /* a, b */ ,"autoFailover": true}', 'order', ['/* a, b */']],
    ['{"autoFailover": true // why\n ,"pick": "ready"}', 'order', ['// why']],
    ['{"pick": "ready" /* p */ ,"autoFailover": false}', 'manual', ['/* p */']],
  ] as const;

  for (const [routingText, expectedStrategy, expectedComments] of samples) {
    const source = `{\n  "schemaVersion": 1,\n  "defaultLogicalModelId": "writing",\n  "logicalModels": [{\n    "id": "writing",\n    "displayName": "Writing",\n    "contextManagement": [{"type": "compaction", "compactThreshold": 48000}],\n    "routing": ${routingText},\n    "routes": [{"id": "ready", "providerProfileId": "ready", "providerModel": "native-ready"}]\n  }]\n}\n`;
    const f = rootWith(source);
    const first = await prepare(f.root, 'comment-sample');
    let migrated: string;
    try {
      migrated = f.read();
      for (const token of expectedComments) expect(migrated).toContain(token);
      const snapshot = runtime.loadRuntimeConfig(f.root);
      expect(snapshot.gatewayConfig.requiredFeatures).toContain(feature);
      expect(snapshot.gatewayConfig.logicalModels[0]?.routing).toEqual({
        strategy: expectedStrategy,
      });
    } finally {
      first.lock?.release();
    }
    const second = await prepare(f.root, 'comment-sample-again');
    try {
      expect(f.read()).toBe(migrated);
    } finally {
      second.lock?.release();
    }
  }
});

it('migrates an old flat gateway.jsonc with 257 direct routes and starts cleanly', async () => {
  const flatRoutes = Array.from({ length: 257 }, (_, i) => ({
    id: `r${i}`,
    providerProfileId: 'ready',
    providerModel: `m${i}`,
  }));
  const source = JSON.stringify({
    schemaVersion: 1,
    defaultLogicalModelId: 'flat-legacy',
    logicalModels: [
      {
        id: 'flat-legacy',
        displayName: 'Flat Legacy',
        contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
        routing: { autoFailover: true },
        routes: flatRoutes,
      },
    ],
  });
  const f = rootWith(source);
  const { lock } = await prepare(f.root, 'flat-257');
  try {
    const snapshot = runtime.loadRuntimeConfig(f.root);
    expect(snapshot.gatewayConfig.requiredFeatures).toContain(feature);
    expect(snapshot.gatewayConfig.logicalModels[0]?.routes).toHaveLength(257);
  } finally {
    lock?.release();
  }
});

it('tells a pasted legacy draft what gateway.routing.v1 fields it needs', () => {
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
    files: [{ id: 'gateway.jsonc', content: legacy(false) }],
    mode: 'safe',
  });
  expect(draft.valid).toBe(false);
  expect(draft.diagnostics[0]?.message).toMatch(/gateway\.routing\.v1[\s\S]*routing\.strategy/i);
});
