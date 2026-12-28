// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

function writeConfiguredProviderAndAgentTree(
  dataRoot: string,
  options: {
    readonly vaultRefId: string;
    readonly includeSubscriptionModel: boolean;
    readonly allowedLogicalModelIds?: 'all' | readonly string[];
  }
): void {
  mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
  mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });

  writeFileSync(
    join(dataRoot, 'config', 'providers', 'vault-api.provider.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'vault-api',
        displayName: 'Vault API',
        kind: 'llm-gateway',
        vendor: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        secretRef: `vault://${options.vaultRefId}`,
        models: ['gpt-5'],
        modelMetadata: { 'gpt-5': { limit: { context: 128_000, output: 16_000 } } },
      },
      null,
      2
    )}\n`
  );

  if (options.includeSubscriptionModel) {
    writeFileSync(
      join(dataRoot, 'config', 'providers', 'codex-sub.provider.jsonc'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: 'codex-sub',
          displayName: 'Codex Subscription',
          kind: 'oauth',
          vendor: 'openai-codex',
          models: ['gpt-5-codex'],
          modelMetadata: { 'gpt-5-codex': { limit: { context: 128_000, output: 16_000 } } },
          extensions: {
            openkit: {
              subscriptionAccount: {
                accountSlotId: 'primary',
              },
            },
          },
        },
        null,
        2
      )}\n`
    );
  }

  writeFileSync(
    join(dataRoot, 'config', 'gateway.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'vault-smart',
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'vault-smart',
            displayName: 'Vault Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'vault-primary',
                providerProfileId: 'vault-api',
                providerModel: 'gpt-5',
              },
            ],
          },
          ...(options.includeSubscriptionModel
            ? [
                {
                  id: 'codex-smart',
                  displayName: 'Codex Smart',
                  contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
                  routes: [
                    {
                      id: 'codex-primary',
                      providerProfileId: 'codex-sub',
                      providerModel: 'gpt-5-codex',
                    },
                  ],
                },
              ]
            : []),
        ],
      },
      null,
      2
    )}\n`
  );

  writeFileSync(
    join(dataRoot, 'config', 'agents', 'default.agent.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'default',
        displayName: 'Default Worker',
        requiredFeatures: [],
        runtime: {
          kind: 'codex',
          adapter: 'codex',
          version: '0.180.0',
          image: {
            kind: 'reference',
            ref: 'openkit/worker-runtimes:dev',
            pullPolicy: 'if-not-present',
          },
          binaries: [
            { id: 'node', path: '/usr/local/bin/node' },
            { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
            { id: 'git', path: '/usr/bin/git' },
          ],
        },
        models: {
          preferredLogicalModelId: 'vault-smart',
          allowedLogicalModelIds: options.allowedLogicalModelIds ?? 'all',
        },
        profiles: [{ id: 'default' }],
        defaultProfileId: 'default',
        skills: [],
        mcp: [],
        workspace: { root: '.' },
        sandbox: { filesystem: [], network: [] },
      },
      null,
      2
    )}\n`
  );
}

describe('Diagnostics contract (legacy:docs/specs/20260704-nanocore_bootstrap_readiness.md, legacy:docs/specs/20260910-app_update_delivery.md)', () => {
  afterAll(async () => {
    await disposeCores();
  });

  it('serves diagnostics.app and diagnostics.setup for administrators over HTTP and refuses non-administrators', async () => {
    const team = await copyTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator, member } = team;

      const appDiag = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(appDiag.service).toBe('nanocore');
      expect(appDiag.boot.acceptingProductWork).toBe(true);
      expect(appDiag.readiness).toMatchObject({
        serviceAvailability: 'available',
        productWork: 'ready',
        update: { state: 'unconfigured', qualification: 'prepare-required' },
        maintenanceSafety: {
          state: 'idle',
          observation: {
            state: 'idle',
            counts: {
              runningTurns: 0,
              pendingTurns: 0,
              queuedAdmissions: 0,
              openAttempts: 0,
              closingAttempts: 0,
              inFlightCommands: 0,
            },
          },
        },
        executionHost: {
          state: 'unconfigured',
          observedAt: null,
          observationAgeMs: null,
          liveProbe: false,
          freshEmpty: null,
        },
      });
      expect(appDiag.gateway.status).toBe('ok');
      expect(appDiag.capabilities).toContain('core.stream.replay');
      expect(appDiag.process.nodeVersion).toBeTruthy();

      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.service).toBe('nanocore');
      expect(setupDiag.server.mode).toBe('server');
      expect(setupDiag.server.dataRoot).toBe('configured');
      expect(Array.isArray(setupDiag.providers)).toBe(true);
      expect(Array.isArray(setupDiag.agents)).toBe(true);

      const memberApp = await core.call('diagnostics.app', {}, member.session);
      expect(memberApp.status, memberApp.raw).toBe(403);
      expect(memberApp.body?.code).toBe('deployment_admin_required');

      const memberSetup = await core.call('diagnostics.setup', {}, member.session);
      expect(memberSetup.status, memberSetup.raw).toBe(403);
      expect(memberSetup.body?.code).toBe('deployment_admin_required');
    } finally {
      await core.stop();
    }
  });

  it('projects configured Vault-backed and subscription models and a referencing Agent over HTTP across diagnostics.app and diagnostics.setup', async () => {
    const team = await copyTeam();
    await placeVaultKey(team.dataRoot);
    const vaultRefId = allocateEntityId('vault');
    writeConfiguredProviderAndAgentTree(team.dataRoot, {
      vaultRefId,
      includeSubscriptionModel: true,
    });

    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator } = team;

      // Before storing the Vault key, both configured routes report their exact unavailable reasons.
      const beforeApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(beforeApp.boot.subsystems.llmGateway.state).toBe('degraded');
      expect(
        beforeApp.gateway.models.find((m: { id: string }) => m.id === 'vault-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: false,
        unavailableReason: 'provider_api_key_missing',
      });
      expect(
        beforeApp.gateway.models.find((m: { id: string }) => m.id === 'codex-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_account_absent',
      });

      // Store the server Vault API key through the public operation; diagnostics must reflect live supply immediately.
      const operator = await openOperator(core, administrator);
      ok(
        await core.call(
          'vault.provider-api-key-set',
          {
            providerId: 'vault-api',
            expectedSecretRef: `vault://${vaultRefId}`,
            apiKey: 'fixture-provider-api-key-value',
          },
          operator,
          randomUUID()
        )
      );

      const afterApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(
        afterApp.gateway.models.find((m: { id: string }) => m.id === 'vault-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });
      expect(
        afterApp.gateway.models.find((m: { id: string }) => m.id === 'codex-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_account_absent',
      });

      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.providers.map((p: { id: string }) => p.id)).toEqual(
        expect.arrayContaining(['codex-sub', 'vault-api'])
      );
      const defaultAgent = setupDiag.agents.find((a: { id: string }) => a.id === 'default');
      expect(defaultAgent).toBeDefined();
      expect(defaultAgent?.readiness.status).toBe('ready');
    } finally {
      await core.stop();
    }
  });
});
