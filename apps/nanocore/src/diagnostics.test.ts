import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentManifest } from './agents/manifest.js';
import type { BetterAuthServer } from './auth/middleware.js';
import { computeBootReadinessSnapshot, computeCurrentReadiness } from './bootstrap/readiness.js';
import { ProviderRegistry } from './providers/registry.js';
import { listAppliedMigrationIds } from './storage/migrate.js';
import { resolveTelemetryConfiguration } from './telemetry.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { closeTestCoreDb, createTestCoreDb, initializeTestCore } from './test-support/store.js';

const fixtureCoreDbs: ReturnType<typeof createTestCoreDb>[] = [];
afterEach(() => {
  for (const coreDb of fixtureCoreDbs.splice(0)) closeTestCoreDb(coreDb);
});

/** Owns the current canonical facts used by explicit deployment diagnostics requests. */
function diagnosticsCore(dataRoot: string) {
  const coreDb = createTestCoreDb(dataRoot);
  fixtureCoreDbs.push(coreDb);
  ensureLocalUser(coreDb);
  return coreDb;
}

/**
 * Creates a minimal Better Auth stub for diagnostics tests.
 *
 * @param session Session payload returned by getSession.
 * @returns Better Auth-compatible test double.
 */
function createAuthStub(
  session: Awaited<ReturnType<BetterAuthServer['api']['getSession']>>
): BetterAuthServer {
  return {
    api: {
      getSession: async () => session,
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

/**
 * Creates an agent manifest aligned with the authored agent config.
 *
 * @param overrides Manifest fields to override.
 * @returns Agent manifest.
 */
function createAgentManifest(overrides: Partial<AgentManifest> = {}): AgentManifest {
  return {
    ...createTestAgentSetup().manifest,
    ...overrides,
  };
}

describe('Settings diagnostics app API', () => {
  it('exposes provider registry summaries without raw provider config', async () => {
    const providerRegistry = new ProviderRegistry([
      {
        baseUrl: 'https://FAKE_user:FAKE_password@example.com/v1',
        defaultModel: 'llama3.2',
        displayName: 'Ollama',
        id: 'ollama',
        kind: 'local',
        models: ['llama3.2'],
        secretRef: 'env:OLLAMA_API_KEY',
      },
    ]);
    const app = createApp({
      providerRegistry,
    });

    const res = await app.request(...operationRequest('diagnostics.app', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      service: 'nanocore',
      boot: {
        acceptingProductWork: true,
        overall: 'ready',
        subsystems: {
          config: { state: 'ready' },
          storage: { state: 'ready' },
          policy: { state: 'ready' },
          vault: { state: 'ready' },
          scheduler: { state: 'ready' },
          llmGateway: { state: 'ready' },
          knowledgeIndex: { state: 'ready' },
        },
      },
      gateway: {
        status: 'ok',
        endpoints: ['/health', '/v1/models', '/v1/chat/completions', '/v1/responses'],
      },
      providers: {
        registry: [
          {
            baseUrl: 'https://example.com/v1',
            defaultModel: 'llama3.2',
            displayName: 'Ollama',
            id: 'ollama',
            kind: 'local',
            models: ['llama3.2'],
          },
        ],
        diagnostics: [],
      },
    });
    expect(body).not.toHaveProperty('oauth');
    for (const provider of body.providers.registry) {
      expect(provider).not.toHaveProperty('dispatchFamily');
    }
    expect(body.providers.registry).not.toEqual([
      {
        providerId: 'ollama',
        status: 'healthy',
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('OLLAMA_API_KEY');
    expect(JSON.stringify(body)).not.toContain('FAKE_user:FAKE_password');
  });

  it('keeps provider diagnostics redacted for URL credentials and secret refs', async () => {
    const previousKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-FAKE_4904';

    try {
      const providerRegistry = new ProviderRegistry([
        {
          baseUrl: ['https://FAKE_user:FAKE_password', 'openrouter.ai/api/v1'].join('@'),
          displayName: 'OpenRouter',
          id: 'openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.1'],
          secretRef: 'env:OPENROUTER_API_KEY',
        },
      ]);
      const app = createApp({
        providerRegistry,
      });

      const res = await app.request(...operationRequest('diagnostics.app', {}));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(
        body.providers.registry.map(
          ({
            metadataKey,
            modelDetails,
            ...existing
          }: {
            metadataKey: string;
            modelDetails: unknown;
            [key: string]: unknown;
          }) => existing
        )
      ).toEqual([
        {
          baseUrl: 'https://openrouter.ai/api/v1',
          displayName: 'OpenRouter',
          gatewayCapabilities: {
            chatCompletions: 'native',
            responses: 'bridged',
            decisions: 'bridged',
          },
          id: 'openrouter',
          kind: 'llm-gateway',
          models: ['openai/gpt-5.1'],
        },
      ]);
      expect(body).not.toHaveProperty('oauth');
      expect(JSON.stringify(body)).not.toContain('OPENROUTER_API_KEY');
      expect(JSON.stringify(body)).not.toContain('sk-FAKE_4904');
      expect(JSON.stringify(body)).not.toContain('FAKE_user:FAKE_password');
    } finally {
      if (previousKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = previousKey;
      }
    }
  });

  it('preserves provider diagnostic fields through shared App API schema parsing', async () => {
    const app = createApp({
      providerDiagnostics: {
        redactedSnapshot: [],
        summaries: [
          {
            code: 'invalid-provider-profile',
            message: 'Provider profile could not be parsed.',
            profileId: 'provider_demo',
            source: 'config/providers/provider-demo.provider.jsonc',
            status: 'blocked',
          },
        ],
      },
    });

    const res = await app.request(...operationRequest('diagnostics.app', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.providers.diagnostics).toEqual([
      {
        code: 'invalid-provider-profile',
        message: 'Provider profile could not be parsed.',
        profileId: 'provider_demo',
        source: 'config/providers/provider-demo.provider.jsonc',
        status: 'blocked',
      },
    ]);
    expect(body.providers.diagnostics[0]).not.toHaveProperty('providerId');
    expect(body.providers.diagnostics[0]).not.toHaveProperty('checkedAt');
  });

  it('projects NanoHost listener certificate expiry through existing boot readiness reasons', async () => {
    const notAfter = '2026-12-15T00:00:00.000Z';
    const snapshot = computeBootReadinessSnapshot({ bootId: 'boot_certificate' });
    const readiness = computeCurrentReadiness({
      snapshot,
      dataRoot: '/tmp/openkit-certificate-readiness-test',
      vaultHealth: 'available',
      llmGatewayAvailable: true,
      nanoHostListenerCertificateNotAfter: notAfter,
      now: () => Date.parse('2026-12-01T00:00:00.000Z'),
    });
    const app = createApp({ getBootReadiness: () => readiness });

    const res = await app.request(...operationRequest('diagnostics.app', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty('nanoHostListenerCertificate');
    expect(body.boot.subsystems.config.reasons).toContainEqual(
      expect.objectContaining({
        code: 'config.nanohost_listener_certificate_warning',
        blocks: [],
      })
    );
    expect(
      body.boot.subsystems.config.reasons.find(
        (reason: { code: string }) => reason.code === 'config.nanohost_listener_certificate_warning'
      )?.message
    ).toContain(notAfter);
  });

  it('keeps generic internal-agent runtime state out of App Diagnostics', async () => {
    const app = createApp();
    const res = await app.request(...operationRequest('diagnostics.app', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty('internalAgents');
    expect(body).not.toHaveProperty('internalTasks');
  });

  it('samples the current process and nested process.telemetry flags for authorized callers', async () => {
    const app = createApp();
    const res = await app.request(...operationRequest('diagnostics.app', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.process.nodeVersion).toBe(process.version);
    expect(body.process.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.process.memory.rssBytes).toBeGreaterThanOrEqual(0);
    expect(body.process.memory.heapUsedBytes).toBeGreaterThanOrEqual(0);
    expect(body.process.memory.heapTotalBytes).toBeGreaterThanOrEqual(0);
    expect(typeof body.process.observedAt).toBe('string');
    expect(body.process.telemetry).toEqual(resolveTelemetryConfiguration());
    expect(body.process).not.toHaveProperty('hostHealthy');
    expect(body.process).not.toHaveProperty('buildId');
  });

  it('exposes the aggregate diagnostics snapshot in local mode', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-diagnostics-'));
    const coreDb = diagnosticsCore(dataRoot);
    const appliedMigrations = listAppliedMigrationIds(coreDb);
    const app = createApp({
      dataRoot,
      coreDb,
      providerRegistry: new ProviderRegistry([]),
      agentManifests: [],
    });

    const res = await app.request('/api/diagnostics');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      auth: { mode: 'local' },
      dataRoot: 'configured',
      migrations: { applied: appliedMigrations },
      mode: 'local',
      providers: [],
      agents: [],
    });
    expect(JSON.stringify(body)).not.toContain(dataRoot);
  });

  it('rejects signed-in sessions from deployment diagnostics without leaking session tokens', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-diagnostics-session-'));
    const coreDb = diagnosticsCore(dataRoot);
    const app = createApp({
      dataRoot,
      coreDb,
      auth: createAuthStub({
        session: { id: 'session_secret_value' },
        user: { id: ensureLocalUser(coreDb) },
      }),
      mode: 'server',
      providerRegistry: new ProviderRegistry([]),
      agentManifests: [],
    });

    const res = await app.request('/api/diagnostics');
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body).toMatchObject({ code: 'diagnostics_admin_forbidden' });
    expect(JSON.stringify(body)).not.toContain('session_secret_value');
  });

  it('exposes redacted setup diagnostics for server config, providers, and agent setup', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-diagnostics-'));
    initializeTestCore(dataRoot);
    const rawSecrets = ['sk-FAKE_b4df', 'ghp_FAKE_0dd8'];
    const providerRegistry = new ProviderRegistry([
      {
        baseUrl: `https://user:${rawSecrets[0]}@openrouter.ai/api/v1`,
        defaultModel: 'openai/gpt-5.2',
        displayName: 'Agent OpenRouter',
        id: 'agent-openrouter',
        kind: 'direct',
        models: ['openai/gpt-5.2'],
        secretRef: 'env:OPENROUTER_API_KEY',
        vendor: 'openrouter',
      },
    ]);
    const app = createApp({
      dataRoot,
      openKitConfig: {},
      providerRegistry,
      providerCredentialResolver: (secretRef) =>
        secretRef === 'env:OPENROUTER_API_KEY' ? rawSecrets[1] : null,
      agentManifests: [createAgentManifest()],
    });

    const res = await app.request(...operationRequest('diagnostics.setup', {}));
    const body = await res.json();
    const serialized = JSON.stringify(body);

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      service: 'nanocore',
      server: {
        mode: 'local',
        dataRoot: 'configured',
        config: {
          defaultAgentId: null,
          schemaVersion: null,
        },
      },
      providers: [
        {
          id: 'agent-openrouter',
          vendor: 'openrouter',
          role: 'available',
          secret: {
            configured: true,
            marker: 'secret-ref',
            ref: 'env:OPENROUTER_API_KEY',
          },
        },
      ],
      agents: [
        {
          id: 'agent_codex_host',
          readiness: { status: 'ready' },
          setup: {
            status: 'ready',
            deploymentMode: null,
            logicalModelId: 'openai/gpt-5.2',
          },
        },
      ],
    });
    expect(serialized).not.toContain(rawSecrets[0]);
    expect(serialized).not.toContain(rawSecrets[1]);
    expect(serialized).not.toMatch(/sk-[A-Za-z0-9_-]+/);
    expect(serialized).not.toMatch(/hf_[A-Za-z0-9_-]+/);
    expect(serialized).not.toMatch(/ghp_[A-Za-z0-9_-]+/);
    expect(serialized).not.toContain(dataRoot);
  });

  it('projects setup resolver blockers into agent readiness reasons', async () => {
    const app = createApp({
      providerRegistry: new ProviderRegistry([
        {
          baseUrl: 'https://openrouter.ai/api/v1',
          defaultModel: 'openai/gpt-5.2',
          displayName: 'Agent OpenRouter',
          id: 'agent-openrouter',
          kind: 'direct',
          models: ['openai/gpt-5.2'],
          secretRef: 'env:OPENROUTER_API_KEY',
          vendor: 'openrouter',
        },
      ]),
      providerCredentialResolver: (secretRef) =>
        secretRef === 'env:OPENROUTER_API_KEY' ? 'configured-test-credential' : null,
      agentManifests: [createAgentManifest({ requiredFeatures: ['workspace.mount.fuse'] })],
    });

    const res = await app.request(...operationRequest('diagnostics.setup', {}));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.agents[0]).toMatchObject({
      readiness: {
        status: 'blocked',
        reasons: ['Agent agent_codex_host requires unsupported feature: workspace.mount.fuse.'],
      },
      setup: {
        status: 'blocked',
        diagnostics: [
          expect.objectContaining({
            code: 'agent_setup.unsupported_required_feature',
          }),
        ],
      },
    });
  });
});

describe('product diagnostics cutover and support bindings', () => {
  it('retires both authorized legacy diagnostics routes while preserving owned results', async () => {
    const app = createApp();
    for (const [oldPath, id] of [
      ['/api/app/diagnostics', 'diagnostics.app'],
      ['/api/setup/diagnostics', 'diagnostics.setup'],
    ] as const) {
      const response = await app.request(...operationRequest(id, {}));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ service: 'nanocore' });
      expect((await app.request(oldPath)).status).toBe(404);
    }
  });

  it('serves unauthenticated metadata and health in server mode without product discovery', async () => {
    const app = createApp({ mode: 'server' });
    for (const path of ['/api/meta', '/health', '/api/health']) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toBeTypeOf('object');
    }
    expect((await app.request('/api/diagnostics')).status).toBe(401);
  });
});
