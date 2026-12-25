// Gateway route layers §§2–4 and nested access checks.
// Admin diagnostics use the authored routing object and direct member targets.
// Product discovery exposes only logical models and their common contract.
import { AppDiagnosticsResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AuthoredAgentConfig } from '../agents/manifest.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import { computeBootReadinessSnapshot } from '../bootstrap/readiness.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { compileServerPolicy, registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { ProviderRegistry } from '../providers/registry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  gateway,
  leaf,
  link,
  model,
  profile,
  subscription,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { dispatchLogicalModel, registerLlmGatewayRoutes } from './gateway-routes.js';
import { resolveHarnessLogicalModelCatalog, resolveLogicalModel } from './logical-models.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

const writing = model('writing', [leaf('active')]);
const empty = model('empty-pool', []);
const available = new ProviderRegistry([profile('active')]);

function agentManifest(overrides: Partial<AuthoredAgentConfig> = {}): AuthoredAgentConfig {
  return {
    schemaVersion: 1,
    id: 'agent_codex_host',
    displayName: 'Codex Agent',
    models: {
      preferredLogicalModelId: writing.id,
      allowedLogicalModelIds: [writing.id],
    },
    runtime: {
      kind: 'codex',
      adapter: 'codex-app-server',
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'codex', path: '/usr/local/bin/codex' },
      ],
      image: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'ghcr.io/openkit/worker-codex:test',
      },
      version: '0.130.0',
    },
    extensions: {},
    ...overrides,
  } as AuthoredAgentConfig;
}

it('accepts an explicit allowlist with a declared empty route and offers only the supplied choice', () => {
  const config = agentManifest({
    models: { preferredLogicalModelId: writing.id, allowedLogicalModelIds: [writing.id, empty.id] },
  });
  const deps = { gatewayConfig: gateway(writing, empty), providerRegistry: available };
  const result = resolveAgentSetup(config, deps);
  expect(result.diagnostics).toEqual([]);
  expect(result.setup?.logicalModels.preferredLogicalModelId).toBe(writing.id);
  expect(result.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([writing.id]);
  const selected = resolveAgentSetup(config, { ...deps, requestedLogicalModelId: empty.id });
  expect(selected.setup).toBeNull();
  expect(selected.diagnostics).not.toContainEqual(
    expect.objectContaining({ code: 'agent_setup.logical_model_not_found' })
  );
  expect(selected.diagnostics).toContainEqual(
    expect.objectContaining({ message: expect.stringContaining(empty.id) })
  );
});

it('native all skips empty and mixed groups and keeps recursively unambiguous Codex mappings', () => {
  const native = (id: string) => leaf(id, id, 'gpt-5.4');
  const config = gateway(
    model('mixed', [link('pure'), leaf('other')]),
    empty,
    model('pure', [link('inner'), native('east')]),
    model('inner', [native('west')])
  );
  const registry = new ProviderRegistry([
    subscription('east'),
    subscription('west'),
    profile('other'),
  ]);
  expect(
    resolveHarnessLogicalModelCatalog(config, registry, 'all')
      .map((m) => m.id)
      .sort()
  ).toEqual(['inner', 'pure']);
  expect(() => resolveHarnessLogicalModelCatalog(config, registry, ['mixed'])).toThrow(/mixed/);
});

it('intersects the known 64k and 128k leaves including offline supply, excluding a leaf without context', () => {
  const small = {
    ...profile('small', 'native-small', 64000),
    kind: 'direct' as const,
    secretRef: 'test:missing',
  };
  const unknown = {
    id: 'unknown',
    displayName: 'Unknown',
    kind: 'custom' as const,
    models: ['native-unknown'],
  };
  const config = gateway(
    model('combined', [link('known'), leaf('unknown')]),
    model('known', [leaf('small'), leaf('large')])
  );
  const registry = new ProviderRegistry([small, profile('large'), unknown]);
  const root = resolveLogicalModel(config, registry, 'combined', undefined, () => false);
  expect(root?.contract?.context).toBe(64000);
  expect(root?.capabilities).toContain('tool-calling');
  expect(root?.routes).toContainEqual(
    expect.objectContaining({
      providerProfileId: 'unknown',
      available: false,
      unavailableReason: 'provider_not_dispatchable',
    })
  );
});

async function publicRoutes(config: ReturnType<typeof gateway>, registry = available) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  const resolveGatewayProvider = vi.fn(() => {
    throw new Error('No provider contact expected');
  });
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => snapshot,
    resolveGatewayProvider,
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
  });
  return { app, fixture, userId, resolveGatewayProvider };
}

it('an authorized direct request names the unavailable root in a 503 without an attempt cause', async () => {
  const { app, fixture, resolveGatewayProvider } = await publicRoutes(gateway(writing, empty));
  const response = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: empty.id,
      input: 'Hello',
      metadata: { openkit: { workspaceId: fixture.workspaceId } },
    }),
  });
  const body = await response.json();
  expect(response.status).toBe(503);
  expect(body.error).toMatchObject({
    code: 'gateway_logical_model_unavailable',
    message: expect.stringContaining(empty.id),
  });
  expect(body.error).not.toHaveProperty('cause');
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});

it('product discovery includes the supplied parent without exposing concrete targets or an empty sibling', async () => {
  const parent = model('editor', [link('writing', 'private-hop')]);
  const { app, resolveGatewayProvider } = await publicRoutes(gateway(parent, writing, empty));
  const response = await app.request('/v1/models');
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data.map((m: { id: string }) => m.id).sort()).toEqual(['editor', 'writing']);
  expect(JSON.stringify(body)).not.toMatch(
    /private-hop|active|native-active|providerProfileId|providerModel|"routes"/
  );
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});

it('diagnostics.app returns the strategy and both direct target kinds under the strict response schema', async () => {
  const parent = model('editor', [link('writing', 'pool'), leaf('spare')], 'manual', 'pool');
  const config = gateway(parent, writing);
  const registry = new ProviderRegistry([profile('active'), profile('spare')]);
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    providerDiagnostics: { summaries: [] },
    agentManifests: [],
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  const impl = createDiagnosticsOperationImplementations({
    dataRoot: null,
    mode: 'local',
    releaseIdentity: { releaseTag: null, sourceCommit: null },
    runtimeConfig: () => snapshot,
    runtimeConfigManager: {
      status: () => ({
        currentVersion: 1,
        loadedAt: new Date().toISOString(),
        lastReload: null,
        lastFailedReload: null,
        pendingRestart: [],
      }),
    },
    getBootReadiness: () => computeBootReadinessSnapshot({ bootId: 'boot_test' }),
    gatewayUsageTracker: { snapshot: () => ({ summaries: [] }) },
    observeSupply: async () => ({
      modelsAvailable: true,
      providerCredentialConfigured: () => true,
      subscriptionAccounts: { gatewayUnavailableReason: () => null },
    }),
    readinessPorts: () => ({
      dataRoot: null,
      updateState: 'unconfigured',
      isIdle: () => true,
      hasOpenMaintenanceWork: () => false,
      readExecutionHost: async () => ({
        state: 'unconfigured',
        observedAt: null,
        observationAgeMs: null,
        liveProbe: false,
        freshEmpty: null,
      }),
    }),
  });
  const raw = await impl['diagnostics.app']({}, {
    caller: CORE_CALLER,
    signal: new AbortController().signal,
  } as never);
  const body = AppDiagnosticsResponseSchema.parse(raw);
  const row = body.gateway.models.find((m) => m.id === 'editor');
  expect(row).toMatchObject({
    routing: { strategy: 'manual', pick: 'pool' },
    routes: [
      expect.objectContaining({ id: 'pool', logicalModelId: 'writing' }),
      expect.objectContaining({ id: 'spare', providerProfileId: 'spare' }),
    ],
  });
  expect(row).not.toHaveProperty('autoFailover');
});

// Access rule for nested logical model names.
it('enforces Agent allowedLogicalModelIds on nested names so a wrapper cannot reach a forbidden logical model', async () => {
  const forbidden = model('forbidden', [leaf('restricted')]);
  const wrapperOnly = model('wrapper-only', [link('forbidden')]);
  const wrapperWithBackup = model('wrapper-with-backup', [link('forbidden'), leaf('allowed')]);
  const config = gateway(wrapperOnly, wrapperWithBackup, forbidden);
  const registry = new ProviderRegistry([profile('restricted'), profile('allowed')]);

  const bothAllowedSetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-only',
        allowedLogicalModelIds: ['wrapper-only', 'forbidden'],
      },
    }),
    { gatewayConfig: config, providerRegistry: registry }
  );
  expect(bothAllowedSetup.diagnostics).toEqual([]);
  expect(bothAllowedSetup.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([
    'wrapper-only',
    'forbidden',
  ]);

  const onlySetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-only',
        allowedLogicalModelIds: ['wrapper-only'],
      },
    }),
    { gatewayConfig: config, providerRegistry: registry }
  );
  expect(onlySetup.setup).toBeNull();
  expect(onlySetup.diagnostics).toContainEqual(
    expect.objectContaining({ code: 'agent_setup.logical_model_not_allowed' })
  );

  const backupSetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-with-backup',
        allowedLogicalModelIds: ['wrapper-with-backup'],
      },
    }),
    { gatewayConfig: config, providerRegistry: registry }
  );
  expect(backupSetup.diagnostics).toEqual([]);
  expect(backupSetup.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([
    'wrapper-with-backup',
  ]);

  const routes = supply(config, [profile('restricted'), profile('allowed')]);
  const contacted: string[] = [];
  const answer = await dispatchLogicalModel({
    logicalModel: routes.resolve('wrapper-with-backup').logicalModel,
    signal: new AbortController().signal,
    resolveGatewayProvider: routes.provider,
    isLogicalModelAllowed: (id) => id === 'wrapper-with-backup',
    attempt: async ({ provider }) => {
      contacted.push(provider.id);
      return provider.id;
    },
  });
  expect(answer).toBe('allowed');
  expect(contacted).toEqual(['allowed']);
});

it('enforces Server Policy llm.gateway.use prohibition on nested logical model wrappers and discovery', async () => {
  const nested = model('outer', [link('writing')]);
  const { app, fixture, userId, resolveGatewayProvider } = await publicRoutes(
    gateway(nested, writing)
  );
  const adminId = allocateEntityId('usr');
  const compiled = compileServerPolicy({
    schemaVersion: 1,
    statements: [
      {
        id: 'prohibit-user-gateway',
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: new Date().toISOString(),
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['llm.gateway.use'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ],
  });
  expect(compiled.invalidError).toBeUndefined();
  await recordProductPermissionDecision({
    coreDb: { dataRoot: fixture.dataRoot },
    decisionId: allocateEntityId('pd'),
    ownerScope: 'server',
    policyEngineVersion: 'openkit-policy-kernel:v1',
    policySnapshotId: compiled.revision,
    subjectSummary: { kind: 'human', id: adminId },
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy-document', policyRevision: compiled.revision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'policy_write_admitted',
    enforcementPoint: 'administration.configuration.apply',
  });
  onTestFinished(registerLoadedServerPolicy(fixture.dataRoot, () => compiled));
  const directRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'writing', input: 'Hello' }),
  });
  const nestedRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'outer', input: 'Hello' }),
  });
  const modelsRes = await app.request('/v1/models');
  expect(directRes.status).toBe(403);
  expect(nestedRes.status).toBe(403);
  expect(modelsRes.status).toBe(403);
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});
