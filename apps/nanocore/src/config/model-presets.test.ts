import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigurationCandidateArtifactSchema } from '@openkit/app-api-schemas';
import {
  canonicalPresetModel,
  GATEWAY_PRESET_TIER_IDS,
  type GatewayConfig,
  type ModelPresetsConfig,
  ModelPresetsConfigSchema,
  type ProviderProfile,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import {
  listCapabilityCallsOffMain,
  startCapabilityCallOffMain,
  writeGatewayRouteLineageOffMain,
} from '../capability/gateway-storage.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { registerLlmGatewayRoutes } from '../llm/gateway-routes.js';
import {
  resolveEffectiveModelMetadata,
  resolveLogicalModelCatalog,
} from '../llm/logical-models.js';
import { modelOutputReserveTokens } from '../llm/model-request-admission.js';
import { PiAiGatewayClient } from '../llm/pi-ai-client.js';
import { expandPresetTierRoutes } from '../llm/preset-tier-expansion.js';
import { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { normalizeProviderId, readProviderAdapterId } from '../providers/profile-capabilities.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createProviderCredentialConfigured } from '../providers/vault-credential-resolver.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { ensureConfigTemplateSurface, ensureLayout } from '../storage/fs-layout.js';
import { EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { subscriptions } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { sealDataRootBackup, verifyDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import {
  type CandidateFileService,
  catalogChangeSchema,
  proposeConfiguration,
  readCatalogConfiguration,
} from './configuration-candidate.js';
import {
  findSuppliedModelPresetsTemplatePath,
  parseModelPresetsFromText,
  parseModelPresetsJsonc,
  readSuppliedModelPresetsTemplate,
} from './model-presets.js';
import { createRuntimeConfigManager, loadRuntimeConfig } from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const PROVIDERS_TEMPLATE_DIR = join(
  REPO_ROOT,
  'apps',
  'nanocore',
  'data-templates',
  'config',
  'providers'
);

const tempRoots: string[] = [];

function createTempDir(prefix = 'openkit-model-presets-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createFreshDataRoot(): string {
  const root = createTempDir();
  ensureConfigTemplateSurface(root);
  return root;
}

function makeFileService(dataRoot: string, manager = createRuntimeConfigManager({ dataRoot })) {
  return new RuntimeConfigFileService({
    dataRoot,
    userId: allocateEntityId('usr'),
    workspaceIds: [],
    runtimeConfigManager: manager,
    readRuntimeConfigStatus: () => manager.status(),
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('supplied model-presets.jsonc data file', () => {
  it('validates against the schema, keeps openai-codex before openai, fits tier thresholds, and matches supplied provider files', () => {
    const templatePath = findSuppliedModelPresetsTemplatePath();
    expect(templatePath).not.toBeNull();
    const rawText = readSuppliedModelPresetsTemplate();
    const presets = parseModelPresetsFromText(rawText, templatePath!)!;
    expect(ModelPresetsConfigSchema.safeParse(presets).success).toBe(true);

    const gatewayRaw = parse(
      readFileSync(
        join(REPO_ROOT, 'apps', 'nanocore', 'data-templates', 'config', 'gateway.jsonc'),
        'utf8'
      )
    ) as {
      logicalModels: Array<{ id: string; contextManagement: Array<{ compactThreshold: number }> }>;
    };
    const thresholdByTier = new Map(
      gatewayRaw.logicalModels.map((model) => [
        model.id,
        model.contextManagement[0]?.compactThreshold ?? 0,
      ])
    );

    const suppliedProviders = readdirSync(PROVIDERS_TEMPLATE_DIR)
      .filter(
        (name) => name.endsWith('.provider.jsonc') || name.endsWith('.provider.jsonc.example')
      )
      .map((name) => {
        const parsed = parse(
          readFileSync(join(PROVIDERS_TEMPLATE_DIR, name), 'utf8')
        ) as ProviderProfile;
        return {
          name,
          key: normalizeProviderId(readProviderAdapterId(parsed) ?? parsed.vendor ?? parsed.id),
          profile: parsed,
        };
      });

    const currentCatalog = createRequire(import.meta.url)(
      '@openkit/models-dev-catalog/snapshots/2026-12-25/api.json'
    ) as Record<
      string,
      {
        readonly models: Record<
          string,
          {
            readonly tool_call?: boolean;
            readonly status?: string;
            readonly limit?: { readonly context?: number; readonly output?: number };
            readonly modalities?: { readonly input?: readonly string[] };
          }
        >;
      }
    >;

    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const entries = presets.tiers[tier];
      expect(entries.length, tier).toBeGreaterThan(0);
      const compactThreshold = thresholdByTier.get(tier)!;
      expect(compactThreshold, tier).toBeGreaterThan(0);

      // Subscription openai-codex must precede paid openai for every shared model.
      const firstOpenAiByModel = new Map<string, number>();
      for (const [index, entry] of entries.entries()) {
        const bare = canonicalPresetModel(entry.provider, entry.model);
        if (entry.provider === 'openai' && !firstOpenAiByModel.has(bare)) {
          firstOpenAiByModel.set(bare, index);
        }
        if (entry.provider === 'openai-codex') {
          const paidIndex = firstOpenAiByModel.get(bare);
          expect(paidIndex, `${tier}:${entry.model} openai-codex after openai`).toBeUndefined();
        }

        // Preserve the former shipped-model-tiers.test.ts current-catalog guard:
        // every supplied preset entry must exist in the current catalog (not retired-only)
        // with tool_call, text input, positive limits, and no deprecated/unready status.
        const catalogVendor = entry.provider === 'openai-codex' ? 'openai' : entry.provider;
        const catalogKnown = currentCatalog[catalogVendor]?.models[entry.model];
        expect(
          catalogKnown,
          `${tier}:${entry.provider}/${entry.model} in current catalog`
        ).toBeDefined();
        expect(catalogKnown?.tool_call, `${tier}:${entry.model} tool_call`).toBe(true);
        expect(
          catalogKnown?.limit?.context,
          `${tier}:${entry.model} catalog context`
        ).toBeGreaterThan(0);
        expect(
          catalogKnown?.limit?.output,
          `${tier}:${entry.model} catalog output`
        ).toBeGreaterThan(0);
        expect(catalogKnown?.modalities?.input, `${tier}:${entry.model} text input`).toContain(
          'text'
        );
        expect(catalogKnown, `${tier}:${entry.model} status`).not.toHaveProperty('status');

        // Every entry must be listed in a matching supplied provider file or example.
        const matchingProvider = suppliedProviders.find(
          (p) => p.key === normalizeProviderId(entry.provider)
        );
        expect(matchingProvider, `supplied provider for ${entry.provider}`).toBeDefined();
        const listedModel = matchingProvider!.profile.models.find(
          (candidate) =>
            candidate === entry.model ||
            candidate === bare ||
            candidate === `${entry.provider}/${bare}`
        );
        expect(
          listedModel,
          `${entry.provider}/${entry.model} missing from ${matchingProvider!.name}`
        ).toBeDefined();

        // Every entry must resolve known context and output limits fitting the tier threshold.
        const metadata = resolveEffectiveModelMetadata(matchingProvider!.profile, listedModel!);
        const context = metadata.limit?.context ?? 0;
        const output = metadata.limit?.output;
        expect(context, `${tier}:${entry.provider}/${entry.model} context`).toBeGreaterThan(0);
        expect(output, `${tier}:${entry.provider}/${entry.model} output`).toBeGreaterThan(0);
        const reserve = modelOutputReserveTokens(context, output) ?? 0;
        expect(compactThreshold + reserve).toBeLessThanOrEqual(context);
      }
    }
  });
});

describe('duplicate JSONC control keys rejected before object decoding', () => {
  const duplicateCases = [
    {
      label: 'duplicate root schemaVersion',
      expectedPath: '$.schemaVersion',
      content: `{
  "schemaVersion": 2,
  "schemaVersion": 1,
  "tiers": {
    "pro": [],
    "core": [{ "provider": "openai", "model": "gpt-6.2-sol" }],
    "flash": [],
    "lite": []
  }
}`,
    },
    {
      label: 'duplicate root requiredFeatures',
      expectedPath: '$.requiredFeatures',
      content: `{
  "schemaVersion": 1,
  "requiredFeatures": ["future.unsupported.v99"],
  "requiredFeatures": [],
  "tiers": {
    "pro": [],
    "core": [{ "provider": "openai", "model": "gpt-6.2-sol" }],
    "flash": [],
    "lite": []
  }
}`,
    },
    {
      label: 'duplicate root tiers including Unicode-escaped key',
      expectedPath: '$.tiers',
      content: `{
  "schemaVersion": 1,
  "tiers": {
    "pro": [],
    "core": [{ "provider": "openai", "model": "gpt-6.2-sol" }],
    "flash": [],
    "lite": []
  },
  "ti\\u0065rs": {
    "pro": [],
    "core": [],
    "flash": [],
    "lite": []
  }
}`,
    },
    {
      label: 'duplicate tier key inside tiers',
      expectedPath: '$.tiers.core',
      content: `{
  "schemaVersion": 1,
  "tiers": {
    "pro": [],
    "core": [{ "provider": "openai", "model": "gpt-6.2-sol" }],
    "core": [],
    "flash": [],
    "lite": []
  }
}`,
    },
    {
      label: 'duplicate entry key inside tier list',
      expectedPath: '$.tiers.core[0].model',
      content: `{
  "schemaVersion": 1,
  "tiers": {
    "pro": [],
    "core": [{ "provider": "openai", "model": "gpt-6.3-astra", "model": "gpt-6.2-sol" }],
    "flash": [],
    "lite": []
  }
}`,
    },
  ] as const;

  it.each(duplicateCases)(
    'rejects $label with file and location across boot, validate, save, and reload while preserving disk and live snapshot',
    async ({ content, expectedPath }) => {
      // 1. Direct AST parser error names file, path, and 1-based line/column.
      let directError = '';
      try {
        parseModelPresetsJsonc(content, 'DATA_ROOT/config/model-presets.jsonc');
      } catch (error) {
        directError = error instanceof Error ? error.message : String(error);
      }
      expect(directError).toContain('model-presets.jsonc');
      expect(directError).toContain(expectedPath);
      expect(directError).toMatch(/line \d+, column \d+/);

      // 2. Live server: validate, updateFile, and reload all fail and preserve disk & live snapshot.
      const dataRoot = createFreshDataRoot();
      const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');
      const originalBytes = readFileSync(presetsPath, 'utf8');
      const manager = createRuntimeConfigManager({ dataRoot });
      const previousSnapshot = manager.current();
      const files = makeFileService(dataRoot, manager);

      const validation = files.validate({
        files: [{ id: 'model-presets.jsonc', content }],
        mode: 'safe',
      });
      expect(validation.valid).toBe(false);
      expect(validation.diagnostics[0]?.message).toContain(expectedPath);

      const currentRead = files.readFile('model-presets.jsonc');
      await expect(
        files.updateFile({
          id: 'model-presets.jsonc',
          kind: 'model-preset',
          expectedRevision: currentRead.file.revision,
          content,
        })
      ).rejects.toThrow(expectedPath);
      expect(readFileSync(presetsPath, 'utf8')).toBe(originalBytes);

      // Corrupt disk directly and reload: reload is rejected and previous live snapshot stays active.
      writeFileSync(presetsPath, content);
      const reload = await manager.reload({ mode: 'safe', dryRun: false });
      expect(reload.status).toBe('rejected');
      expect(reload.plan.rejected[0]?.summary).toContain(expectedPath);
      expect(manager.current()).toBe(previousSnapshot);

      // 3. Boot on the damaged duplicate-key file stops startup and leaves disk untouched.
      expect(() => loadRuntimeConfig(dataRoot)).toThrow(expectedPath);
      expect(readFileSync(presetsPath, 'utf8')).toBe(content);
    }
  );

  it('reports exact root token range and location for a non-object root across validate, update, reload, and boot', async () => {
    const content = '// comment\n  []';
    const dataRoot = createFreshDataRoot();
    const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');
    const originalBytes = readFileSync(presetsPath, 'utf8');
    const manager = createRuntimeConfigManager({ dataRoot });
    const previousSnapshot = manager.current();
    const files = makeFileService(dataRoot, manager);

    const validation = files.validate({
      files: [{ id: 'model-presets.jsonc', content }],
      mode: 'safe',
    });
    expect(validation.valid).toBe(false);
    expect(validation.diagnostics[0]).toEqual(
      expect.objectContaining({
        code: 'invalid_jsonc_object',
        source: 'DATA_ROOT/config/model-presets.jsonc',
        jsonPath: '$',
        range: { startLine: 2, startColumn: 3, endLine: 2, endColumn: 5 },
      })
    );
    expect(validation.diagnostics[0]?.message).toContain('DATA_ROOT/config/model-presets.jsonc');
    expect(validation.diagnostics[0]?.message).toContain('$');
    expect(validation.diagnostics[0]?.message).toContain('line 2, column 3');

    const currentRead = files.readFile('model-presets.jsonc');
    await expect(
      files.updateFile({
        id: 'model-presets.jsonc',
        kind: 'model-preset',
        expectedRevision: currentRead.file.revision,
        content,
      })
    ).rejects.toThrow(/DATA_ROOT\/config\/model-presets\.jsonc.*\$ \(line 2, column 3\)/);
    expect(readFileSync(presetsPath, 'utf8')).toBe(originalBytes);

    writeFileSync(presetsPath, content);
    const reload = await manager.reload({ mode: 'safe', dryRun: false });
    expect(reload.status).toBe('rejected');
    expect(reload.plan.rejected[0]?.summary).toContain('DATA_ROOT/config/model-presets.jsonc');
    expect(reload.plan.rejected[0]?.summary).toContain('$ (line 2, column 3)');
    expect(manager.current()).toBe(previousSnapshot);

    expect(() => loadRuntimeConfig(dataRoot)).toThrow(
      /DATA_ROOT\/config\/model-presets\.jsonc.*\$ \(line 2, column 3\)/
    );
  });
});

describe('edited cross-key subscription priority and presetEntries status', () => {
  it('rejects inverted openai/openai-codex shared pairs (including prefixed spellings), allows distinct reordering, and enforces defense-in-depth at expansion', async () => {
    const dataRoot = createFreshDataRoot();
    const manager = createRuntimeConfigManager({ dataRoot });
    const files = makeFileService(dataRoot, manager);
    const read = files.readFile('model-presets.jsonc');

    const invertedPrefixed = JSON.stringify(
      {
        schemaVersion: 1,
        tiers: {
          pro: [],
          core: [
            { provider: 'openai', model: 'openai/gpt-6.2-sol' },
            { provider: 'openai-codex', model: 'openai-codex/gpt-6.2-sol' },
          ],
          flash: [],
          lite: [],
        },
      },
      null,
      2
    );
    expect(
      files.validate({
        files: [{ id: 'model-presets.jsonc', content: invertedPrefixed }],
        mode: 'safe',
      }).valid
    ).toBe(false);
    await expect(
      files.updateFile({
        id: 'model-presets.jsonc',
        kind: 'model-preset',
        expectedRevision: read.file.revision,
        content: invertedPrefixed,
      })
    ).rejects.toThrow(/openai-codex.*before.*openai/i);

    // Distinct models may be reordered freely, and either member of a shared pair may be removed.
    const distinctReordered = JSON.stringify(
      {
        schemaVersion: 1,
        tiers: {
          pro: [],
          core: [
            { provider: 'openai', model: 'gpt-6.1-terra' },
            { provider: 'openai-codex', model: 'gpt-6.2-sol' },
          ],
          flash: [{ provider: 'openai', model: 'gpt-6.2-sol' }],
          lite: [],
        },
      },
      null,
      2
    );
    const saved = await files.updateFile({
      id: 'model-presets.jsonc',
      kind: 'model-preset',
      expectedRevision: read.file.revision,
      content: distinctReordered,
    });
    expect(saved.file.revision).not.toBe(read.file.revision);
    expect((await manager.reload({ mode: 'safe', dryRun: false })).status).toBe('applied');

    // Defense-in-depth at expansion time: even a constructed inverted pair still puts openai-codex first.
    const subs = await subscriptions();
    onTestFinished(subs.close);
    await subs.login('codex-slot', 'openai-codex');
    const registry = new ProviderRegistry([
      {
        id: 'openai-paid',
        displayName: 'OpenAI',
        kind: 'direct',
        vendor: 'openai',
        models: ['gpt-6.2-sol', 'gpt-6.1-terra'],
      },
      {
        id: 'codex-sub',
        displayName: 'Codex',
        kind: 'oauth',
        vendor: 'openai-codex',
        models: ['openai-codex/gpt-6.2-sol'],
        extensions: { openkit: { subscriptionAccount: { accountSlotId: 'codex-slot' } } },
      },
    ]);
    const rawInvertedPresets: ModelPresetsConfig = {
      schemaVersion: 1,
      tiers: {
        pro: [],
        core: [
          { provider: 'openai', model: 'gpt-6.1-terra' },
          { provider: 'openai', model: 'openai/gpt-6.2-sol' },
          { provider: 'openai-codex', model: 'openai-codex/gpt-6.2-sol' },
        ],
        flash: [],
        lite: [],
      },
    };
    const expanded = expandPresetTierRoutes({
      tierId: 'core',
      modelPresets: rawInvertedPresets,
      providers: registry,
      inspectProfileSupply: () => ({ state: 'available' }),
      isModelDispatchable: (profile, providerModel) =>
        resolveEffectiveModelMetadata(profile, providerModel).limit?.context !== undefined,
      doesModelFit: (profile, providerModel) => {
        const metadata = resolveEffectiveModelMetadata(profile, providerModel);
        const context = metadata.limit?.context ?? 0;
        const reserve = modelOutputReserveTokens(context, metadata.limit?.output) ?? 0;
        return 48_000 + reserve <= context;
      },
    });
    expect(expanded.members.map((m) => [m.providerProfileId, m.providerModel])).toEqual([
      ['openai-paid', 'gpt-6.1-terra'],
      ['codex-sub', 'openai-codex/gpt-6.2-sol'],
      ['openai-paid', 'gpt-6.2-sol'],
    ]);
  });

  it('computes presetEntries in the same pass as active routes and picks the closest-to-working unused reason across multiple profiles', () => {
    const profiles: ProviderProfile[] = [
      // OpenAI has both a non-official proxy AND an official profile that serves gpt-6.2-sol -> active.
      {
        id: 'openai-proxy',
        displayName: 'Proxy',
        kind: 'direct',
        vendor: 'openai',
        baseUrl: 'https://proxy.example.invalid/v1',
        models: ['gpt-6.2-sol'],
      },
      {
        id: 'openai-official',
        displayName: 'OpenAI',
        kind: 'direct',
        vendor: 'openai',
        models: ['gpt-6.2-sol', 'custom-tiny-model', 'custom-unknown-ctx'],
        modelMetadata: {
          'custom-tiny-model': {
            limit: { context: 16_000, output: 4_096 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
        secretRef: 'vault://vault_openai',
      },
      // Anthropic has a non-official endpoint AND a disconnected official profile -> non_official beats not_connected.
      {
        id: 'anthropic-disconnected',
        displayName: 'Anthropic Off',
        kind: 'direct',
        vendor: 'anthropic',
        models: ['claude-sonnet-4-6'],
        secretRef: 'vault://vault_missing',
      },
      {
        id: 'anthropic-proxy',
        displayName: 'Anthropic Proxy',
        kind: 'direct',
        vendor: 'anthropic',
        baseUrl: 'https://proxy.anthropic.invalid/v1',
        models: ['claude-sonnet-4-6'],
        secretRef: 'vault://vault_anthropic_proxy',
      },
      // Google has an official connected profile that does not list the preset model -> model_not_listed.
      {
        id: 'google-official',
        displayName: 'Google',
        kind: 'direct',
        vendor: 'google',
        models: ['gemini-other'],
        secretRef: 'vault://vault_google',
      },
    ];
    const registry = new ProviderRegistry(profiles);
    const connected = (ref: string | undefined) => ref !== 'vault://vault_missing';
    const presets: ModelPresetsConfig = {
      schemaVersion: 1,
      tiers: {
        pro: [],
        core: [
          { provider: 'openai', model: 'gpt-6.2-sol' },
          { provider: 'openai', model: 'custom-tiny-model' },
          { provider: 'openai', model: 'custom-unknown-ctx' },
          { provider: 'google', model: 'gemini-3-flash' },
          { provider: 'anthropic', model: 'claude-sonnet-4-6' },
          { provider: 'xai', model: 'grok-4.7' },
        ],
        flash: [],
        lite: [],
      },
    };
    const expanded = expandPresetTierRoutes({
      tierId: 'core',
      modelPresets: presets,
      providers: registry,
      inspectProfileSupply: (profile) =>
        connected(profile.secretRef) ? { state: 'available' } : { state: 'unavailable' },
      isModelDispatchable: (profile, providerModel) =>
        resolveEffectiveModelMetadata(profile, providerModel).limit?.context !== undefined,
      doesModelFit: (profile, providerModel) => {
        const metadata = resolveEffectiveModelMetadata(profile, providerModel);
        const context = metadata.limit?.context ?? 0;
        const reserve = modelOutputReserveTokens(context, metadata.limit?.output) ?? 0;
        return 48_000 + reserve <= context;
      },
    });
    expect(expanded.members.map((m) => [m.providerProfileId, m.providerModel])).toEqual([
      ['openai-official', 'gpt-6.2-sol'],
    ]);
    expect(expanded.presetEntries).toEqual([
      { provider: 'openai', model: 'gpt-6.2-sol', status: 'active' },
      {
        provider: 'openai',
        model: 'custom-tiny-model',
        status: 'unused',
        reason: 'model_context_too_small',
      },
      {
        provider: 'openai',
        model: 'custom-unknown-ctx',
        status: 'unused',
        reason: 'model_context_unknown',
      },
      {
        provider: 'google',
        model: 'gemini-3-flash',
        status: 'unused',
        reason: 'model_not_listed',
      },
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        status: 'unused',
        reason: 'provider_non_official_endpoint',
      },
      {
        provider: 'xai',
        model: 'grok-4.7',
        status: 'unused',
        reason: 'provider_not_connected',
      },
    ]);
    // Verify adapter resolution sanity on all official profiles used above.
    expect(readProviderAdapterId(profiles[1]!)).toBe('openai');
  });
});

describe('lifecycle, recovery, backup/restore, history, and administration target boundaries', () => {
  it('handles absent at start, damaged at start, and file disappearance while running before reload', async () => {
    const dataRoot = createFreshDataRoot();
    const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');

    // 1. Running server whose model-presets.jsonc disappears before reload rejects reload and keeps live settings.
    const manager = createRuntimeConfigManager({ dataRoot });
    const previous = manager.current();
    expect(previous.modelPresets).not.toBeNull();
    unlinkSync(presetsPath);
    const rejectedReload = await manager.reload({ mode: 'safe', dryRun: false });
    expect(rejectedReload.status).toBe('rejected');
    expect(rejectedReload.plan.rejected[0]?.summary).toContain('model-presets.jsonc');
    expect(manager.current()).toBe(previous);

    // 2. Absent at start gives a running server with empty tiers and no fallback list in code.
    const noKeys = createProviderCredentialConfigured({ fallback: () => null });
    const absentSnapshot = loadRuntimeConfig(dataRoot, { providerCredentialConfigured: noKeys });
    expect(absentSnapshot.modelPresets).toBeNull();
    const openaiProfile = absentSnapshot.providerRegistry.get('openai')!;
    const absentCatalog = resolveLogicalModelCatalog(
      absentSnapshot.gatewayConfig,
      absentSnapshot.providerRegistry,
      undefined,
      (ref) => ref === openaiProfile.secretRef,
      absentSnapshot.modelPresets
    );
    expect(absentCatalog.every((m) => m.routes.length === 0)).toBe(true);
    expect(absentCatalog.every((m) => m.preset?.missingPreset === true)).toBe(true);
    expect(absentCatalog[0]?.preset?.emptyReason).toContain('model-presets.jsonc');

    // Online repair from absent state via createFile + reload succeeds.
    const absentManager = createRuntimeConfigManager({ dataRoot });
    const absentFiles = makeFileService(dataRoot, absentManager);
    await absentFiles.createFile({ id: 'model-presets.jsonc', kind: 'model-preset' });
    const repairedReload = await absentManager.reload({ mode: 'safe', dryRun: false });
    expect(repairedReload.status).toBe('applied');
    expect(absentManager.current().modelPresets).not.toBeNull();

    // 3. Damaged file or unsupported schemaVersion at start stops boot naming file and JSON path.
    writeFileSync(
      presetsPath,
      '{ "schemaVersion": 99, "tiers": { "pro": [], "core": [], "flash": [], "lite": [] } }'
    );
    expect(() => loadRuntimeConfig(dataRoot)).toThrow(/\$\.schemaVersion/);
    writeFileSync(presetsPath, '{ "schemaVersion": 1, "tiers": "broken" }');
    expect(() => loadRuntimeConfig(dataRoot)).toThrow(/DATA_ROOT\/config\/model-presets\.jsonc/);
    expect(() => loadRuntimeConfig(dataRoot)).toThrow(/\$\.tiers/);
  });

  it('recovers cleanly from an interrupted first start between writing model-presets.jsonc and layout.json without overwriting', () => {
    const dataRoot = createTempDir('openkit-interrupted-init-');
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    const existingPreset = `// Pre-existing operator preset before layout.json\n${JSON.stringify(
      {
        schemaVersion: 1,
        tiers: {
          pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
          core: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
          flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
          lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
        },
      },
      null,
      2
    )}\n`;
    const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');
    writeFileSync(presetsPath, existingPreset);
    expect(existsSync(join(dataRoot, 'server', 'layout.json'))).toBe(false);

    // Next start finishes initialization without EEXIST and without overwriting the existing file.
    ensureLayout(dataRoot);
    expect(existsSync(join(dataRoot, 'server', 'layout.json'))).toBe(true);
    expect(readFileSync(presetsPath, 'utf8')).toBe(existingPreset);
    const snapshot = loadRuntimeConfig(dataRoot);
    expect(snapshot.modelPresets?.tiers.core).toEqual([
      { provider: 'openai', model: 'gpt-6.1-terra' },
    ]);
  });

  it('backs up and restores edited model-presets.jsonc byte-for-byte, and restores a pre-preset backup into the named missing state', async () => {
    // 1. Deployment with edited model-presets.jsonc restores byte-for-byte.
    const dataRoot = createTempDir('openkit-preset-backup-src-');
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    await shutdownAllCoreStorageClients();
    const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');
    const customPresetBytes = `// Operator custom preset comment preserved in backup\n${JSON.stringify(
      {
        schemaVersion: 1,
        tiers: {
          pro: [{ provider: 'anthropic', model: 'claude-opus-4-7' }],
          core: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
          flash: [{ provider: 'google', model: 'gemini-3-flash' }],
          lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
        },
      },
      null,
      2
    )}\n`;
    writeFileSync(presetsPath, customPresetBytes);

    const backupRoot = join(createTempDir('openkit-preset-backup-'), 'backup');
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot,
      earlier: null,
      isHeld: true,
    });
    await sealDataRootBackup({
      backupId: 'drb_00000000-0000-72d0-89a7-67474a8170aa',
      backupRoot,
      captured,
      startedAt: '2026-12-27T00:00:00.000Z',
    });
    await verifyDataRootBackup(backupRoot);

    const restoredRoot = join(createTempDir('openkit-preset-restored-'), 'restored');
    await restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot, replaces: 'none' });
    expect(readFileSync(join(restoredRoot, 'config', 'model-presets.jsonc'), 'utf8')).toBe(
      customPresetBytes
    );

    // 2. Pre-preset backup (layout.json present, model-presets.jsonc absent) restores without inventing a supplied file.
    const prePresetRoot = createTempDir('openkit-pre-preset-src-');
    await prepareDatabases(prePresetRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    await shutdownAllCoreStorageClients();
    unlinkSync(join(prePresetRoot, 'config', 'model-presets.jsonc'));
    const preBackupRoot = join(createTempDir('openkit-pre-preset-backup-'), 'backup');
    const preCaptured = await captureDataRoot({
      dataRoot: prePresetRoot,
      backupRoot: preBackupRoot,
      earlier: null,
      isHeld: true,
    });
    await sealDataRootBackup({
      backupId: 'drb_00000000-0000-72d0-89a7-67474a8170bb',
      backupRoot: preBackupRoot,
      captured: preCaptured,
      startedAt: '2026-12-27T00:00:00.000Z',
    });
    const preRestoredRoot = join(createTempDir('openkit-pre-preset-restored-'), 'restored');
    await restoreDataRootBackup({
      backupRoot: preBackupRoot,
      dataRoot: preRestoredRoot,
      replaces: 'none',
    });
    // Running boot layout check on the restored pre-preset deployment must NOT recreate model-presets.jsonc.
    ensureLayout(preRestoredRoot);
    expect(existsSync(join(preRestoredRoot, 'config', 'model-presets.jsonc'))).toBe(false);
    const preSnapshot = loadRuntimeConfig(preRestoredRoot);
    expect(preSnapshot.modelPresets).toBeNull();
    expect(preSnapshot.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'gateway.model_preset_missing',
        source: 'DATA_ROOT/config/model-presets.jsonc',
      })
    );
  });

  it('warns without throwing on Object.prototype provider names like constructor and toString while keeping valid routes active', () => {
    const dataRoot = createFreshDataRoot();
    const presetsPath = join(dataRoot, 'config', 'model-presets.jsonc');
    writeFileSync(
      presetsPath,
      JSON.stringify({
        schemaVersion: 1,
        tiers: {
          pro: [],
          core: [
            { provider: 'constructor', model: 'example/proto-1' },
            { provider: 'toString', model: 'example/proto-2' },
            { provider: 'openai', model: 'gpt-6.2-sol' },
          ],
          flash: [],
          lite: [],
        },
      })
    );
    const snapshot = loadRuntimeConfig(dataRoot);
    const unknownWarnings = snapshot.diagnostics.filter(
      (entry) => entry.code === 'model_presets.unknown_provider'
    );
    expect(unknownWarnings).toHaveLength(2);
    expect(unknownWarnings[0]?.message).toContain('$.tiers.core[0].provider');
    expect(unknownWarnings[1]?.message).toContain('$.tiers.core[1].provider');

    const openaiProfile = snapshot.providerRegistry.get('openai')!;
    const catalog = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
      undefined,
      (ref) => ref === openaiProfile.secretRef,
      snapshot.modelPresets
    );
    const core = catalog.find((model) => model.id === 'core')!;
    expect(core.routes).toHaveLength(1);
    expect(core.routes[0]).toMatchObject({
      providerProfileId: 'openai',
      providerModel: 'gpt-6.2-sol',
      available: true,
    });
  });

  it('reads historical capability call routeLineage with legacy shipped:... routeMemberId without conversion', async () => {
    const userId = allocateEntityId('usr');
    const fixture = await createWorkspaceFixture([userId]);
    onTestFinished(fixture.close);
    const owner = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
    const caller = {
      kind: 'user' as const,
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'user' as const, id: userId };
    const nowIso = new Date().toISOString();
    const thread = await createThread(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
      {
        id: allocateEntityId('th'),
        owner,
        name: 'Legacy shipped history',
        preview: 'Legacy shipped history',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: nowIso,
        updatedAt: nowIso,
      }
    );
    const turn = await createTurn(workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: thread.id,
        triggerActor: actor,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Historical shipped call',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    const callId = allocateEntityId('cap');
    await startCapabilityCallOffMain(
      {
        scope: 'workspace',
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
      },
      {
        callId,
        context: {
          workspaceId: fixture.workspaceId,
          authorityActor: actor,
          threadId: thread.id,
          turnId: turn.id,
          itemId: null,
          agentId: null,
          launchId: null,
          packageSnapshotId: null,
          schemaSnapshotId: null,
          runtimeOriginRef: null,
          runtimeCacheLineageRef: null,
          requestId: randomUUID(),
          sourceIds: [],
          family: 'llm',
          operation: 'responses',
          capabilityId: 'llm.responses',
          summary: 'Historical shipped call',
          providerRef: 'openai',
          serviceRef: null,
          redactionClass: 'metadata-only',
        },
        now: nowIso,
      }
    );
    await writeGatewayRouteLineageOffMain(
      {
        scope: 'workspace',
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
      },
      {
        callId,
        logicalModelId: 'core',
        entry: {
          kind: 'attempt',
          routeMemberId: 'shipped:openai:gpt-6.2-sol',
          providerProfileId: 'openai',
          providerModel: 'gpt-6.2-sol',
          selectionReason: 'order',
          attemptOrder: 0,
          retryIndex: 0,
          outputBegan: false,
          terminalResult: 'succeeded',
        },
      }
    );
    const calls = await listCapabilityCallsOffMain({
      scope: 'workspace',
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    });
    const found = calls.find((c) => c.id === callId);
    expect(found?.extensions?.['openkit.gateway/routeLineage']?.entries).toEqual([
      expect.objectContaining({
        routeMemberId: 'shipped:openai:gpt-6.2-sol',
      }),
    ]);
  });

  it('keeps administration target gateway/model-presets distinct from a logical model of the same name and names model-presets.jsonc in the candidate', async () => {
    const dataRoot = createFreshDataRoot();
    // Add a logical model literally named "model-presets" inside gateway.jsonc.
    const gatewayPath = join(dataRoot, 'config', 'gateway.jsonc');
    const gatewayDoc = parse(readFileSync(gatewayPath, 'utf8')) as GatewayConfig;
    gatewayDoc.logicalModels.push({
      id: 'model-presets',
      displayName: 'Logical Model Named Model Presets',
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: [],
    });
    writeFileSync(gatewayPath, `${JSON.stringify(gatewayDoc, null, 2)}\n`);

    const manager = createRuntimeConfigManager({ dataRoot });
    const syncFiles = makeFileService(dataRoot, manager);
    const asyncFiles: CandidateFileService = {
      listFiles: async () => syncFiles.listFiles(),
      readFile: async (id) => syncFiles.readFile(id),
      validate: async (input) => syncFiles.validate(input),
    };
    const actor = {
      kind: 'session' as const,
      userId: allocateEntityId('usr'),
      isDeploymentAdministrator: true,
    };
    const owner = {
      dataRoot,
      actor,
      mode: 'server' as const,
      files: asyncFiles,
      runtimeConfig: () => manager.current(),
      readTurn: async () => {
        throw new Error('readTurn not used for gateway targets');
      },
    };

    const readPresetTarget = await readCatalogConfiguration(owner, 'gateway', 'model-presets');
    if (!('configuration' in readPresetTarget)) {
      throw new Error('Expected single target read result for gateway/model-presets.');
    }
    expect(readPresetTarget.fileId).toBe('model-presets.jsonc');
    expect(readPresetTarget.configuration).toHaveProperty('tiers');
    expect(readPresetTarget.configuration).not.toHaveProperty('logicalModels');

    // Sending logicalModels changes to targetId 'model-presets' is refused (cannot alter gateway.jsonc).
    await expect(
      proposeConfiguration(
        owner,
        {
          targetFamily: 'gateway',
          targetId: 'model-presets',
          expectedRevision: readPresetTarget.expectedRevision,
          changes: { logicalModels: [] },
        },
        async () => ({
          artifactId: 'art_unused',
          artifactVersion: 1,
          contentDigest: `sha256:${'a'.repeat(64)}`,
        })
      )
    ).rejects.toThrow();

    // Valid tiers change produces a candidate naming fileId: 'model-presets.jsonc'.
    let publishedText = '';
    const proposal = await proposeConfiguration(
      owner,
      {
        targetFamily: 'gateway',
        targetId: 'model-presets',
        expectedRevision: readPresetTarget.expectedRevision,
        changes: {
          tiers: {
            pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
            core: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
            flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
            lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
          },
        },
      },
      async (text) => {
        publishedText = text;
        return {
          artifactId: 'art_preset_candidate',
          artifactVersion: 1,
          contentDigest: `sha256:${'b'.repeat(64)}`,
        };
      }
    );
    expect(proposal.preview).toMatchObject({
      targetFamily: 'gateway',
      targetId: 'model-presets',
      fileId: 'model-presets.jsonc',
    });
    const parsedPublished = JSON.parse(publishedText);
    expect(parsedPublished).toMatchObject({
      targetFamily: 'gateway',
      targetId: 'model-presets',
      fileId: 'model-presets.jsonc',
    });
    // Schema read for gateway/model-presets exposes tiers matching what propose accepts.
    const presetSchema = catalogChangeSchema('gateway', 'model-presets');
    expect(presetSchema.fileId).toBe('model-presets.jsonc');
    expect(
      (presetSchema.schema as { properties?: Record<string, unknown> }).properties
    ).toHaveProperty('tiers');
    // Positive & negative saved artifact checks: literal fileId required ONLY on gateway/model-presets.
    expect(ConfigurationCandidateArtifactSchema.safeParse(parsedPublished).success).toBe(true);
    const { fileId: _omitted, ...missingFileId } = parsedPublished as Record<string, unknown>;
    expect(ConfigurationCandidateArtifactSchema.safeParse(missingFileId).success).toBe(false);
    expect(
      ConfigurationCandidateArtifactSchema.safeParse({
        ...parsedPublished,
        fileId: 'gateway.jsonc',
      }).success
    ).toBe(false);
    const readGatewayTarget = await readCatalogConfiguration(owner, 'gateway', 'gateway');
    if (!('configuration' in readGatewayTarget)) {
      throw new Error('Expected single target read result for gateway/gateway.');
    }
    const gatewayProposal = await proposeConfiguration(
      owner,
      {
        targetFamily: 'gateway',
        targetId: 'gateway',
        expectedRevision: readGatewayTarget.expectedRevision,
        changes: { defaultLogicalModelId: 'pro' },
      },
      async () => ({
        artifactId: 'art_gateway_candidate',
        artifactVersion: 1,
        contentDigest: `sha256:${'c'.repeat(64)}`,
      })
    );
    expect('fileId' in gatewayProposal.preview).toBe(false);
    expect(
      ConfigurationCandidateArtifactSchema.safeParse({
        ...gatewayProposal.preview,
        fileId: 'gateway.jsonc',
      }).success
    ).toBe(false);
  });

  it('routes a live model call to the edited preset model after save and reload, and preserves the edit across restart', async () => {
    const requestedModels: string[] = [];
    const stubServer: Server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        if (body.model) requestedModels.push(body.model);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          { type: 'response.created', response: { id: 'resp_live', status: 'in_progress' } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'msg_live',
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'msg_live',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'ok' }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_live',
              status: 'completed',
              output: [
                {
                  id: 'msg_live',
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'ok' }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            },
          },
        ];
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      })().catch((error: unknown) => res.destroy(error as Error));
    });
    onTestFinished(async () => {
      stubServer.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        stubServer.close((error) => (error ? reject(error) : resolve()))
      );
    });
    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const addr = stubServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Stub failed');
    const stubBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const userId = allocateEntityId('usr');
    const fixture = await createWorkspaceFixture([userId]);
    onTestFinished(fixture.close);
    const dataRoot = fixture.dataRoot;
    ensureConfigTemplateSurface(dataRoot);

    const openaiSecretRef = loadRuntimeConfig(dataRoot).providerRegistry.get('openai')!.secretRef;
    const onlyOpenAi = (ref: string | undefined) => ref !== undefined && ref === openaiSecretRef;
    let manager = createRuntimeConfigManager({
      dataRoot,
      providerCredentialConfigured: onlyOpenAi,
    });
    const dispatcher = new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() });

    const buildApp = () => {
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
      registerLlmGatewayRoutes({
        app,
        coreDb: { dataRoot },
        isOn: async () => true,
        runtimeConfig: () => manager.current(),
        providerCredentialConfigured: onlyOpenAi,
        resolveGatewayProvider: async (id, nativeModel, _ctx, reg) => ({
          ...(await resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel)),
          baseUrl: stubBaseUrl,
        }),
        llmGatewayDispatcher: dispatcher,
      });
      return app;
    };

    const app = buildApp();
    // 1. Initial call hits the supplied first OpenAI model for core (gpt-6.2-sol).
    const firstRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        input: 'First preset call',
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
      }),
    });
    expect(firstRes.status).toBe(200);
    expect(requestedModels).toEqual(['gpt-6.2-sol']);

    // 2. Edit model-presets.jsonc to put gpt-6.1-terra first for core, save, and reload.
    const files = makeFileService(dataRoot, manager);
    const read = files.readFile('model-presets.jsonc');
    const editedDoc = {
      schemaVersion: 1,
      tiers: {
        pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
        core: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
      },
    };
    await files.updateFile({
      id: 'model-presets.jsonc',
      kind: 'model-preset',
      expectedRevision: read.file.revision,
      content: `${JSON.stringify(editedDoc, null, 2)}\n`,
    });
    expect((await manager.reload({ mode: 'safe', dryRun: false })).status).toBe('applied');

    // 3. Next call hits the new model (gpt-6.1-terra) at the test provider.
    const secondRes = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        input: 'Second preset call after edit',
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
      }),
    });
    expect(secondRes.status).toBe(200);
    expect(requestedModels).toEqual(['gpt-6.2-sol', 'gpt-6.1-terra']);

    // 4. Restart / update on the same Data Root preserves the edit and still routes to gpt-6.1-terra.
    ensureConfigTemplateSurface(dataRoot);
    manager = createRuntimeConfigManager({
      dataRoot,
      providerCredentialConfigured: onlyOpenAi,
    });
    const restartedApp = buildApp();
    const thirdRes = await restartedApp.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        input: 'Third preset call after restart',
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
      }),
    });
    expect(thirdRes.status).toBe(200);
    expect(requestedModels).toEqual(['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-terra']);
  });
});
