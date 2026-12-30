// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

async function publishVaultBackedProvider(
  core: Core,
  session: { readonly cookie?: string; readonly authorization?: string },
  vaultRefId: string
): Promise<void> {
  const vaultKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'vault-api',
  };
  const prior = await readStandingConfig(core, session, vaultKey);
  if (prior.currentRevisionId) return;
  const document = {
    schemaVersion: 2,
    id: 'vault-api',
    displayName: 'Vault API',
    kind: 'llm-gateway',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-5'],
    modelMetadata: { 'gpt-5': { limit: { context: 128_000, output: 16_000 } } },
    credentialSource: { kind: 'vault-key', secretRef: `vault://${vaultRefId}` },
  };
  const text = JSON.stringify(document);
  const validated = await core.call(
    'config.validate',
    {
      key: vaultKey,
      expectedRevisionId: prior.currentRevisionId,
      text,
      remove: false,
    },
    session
  );
  const expectedReadSet = selectReviewedWriteReadSet(prior.readSet, ok(validated));
  const requestId = randomUUID();
  ok(
    await core.call(
      'config.apply',
      {
        requestId,
        key: vaultKey,
        expectedReadSet,
        text,
        remove: false,
        reason: 'Publish the Vault-backed provider with its initial key.',
        initialProviderApiKey: 'fixture-provider-api-key-value',
      },
      session,
      requestId
    )
  );
}

async function publishSubscriptionProvider(
  core: Core,
  session: { readonly cookie?: string; readonly authorization?: string }
): Promise<void> {
  const subKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'codex-sub',
  };
  const created = ok(
    await core.call(
      'provider-subscription.account-create',
      {
        expectedReadSet: (
          await readStandingConfig(core, session, {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'subscription',
            instanceId: formatSubscriptionInstanceId('openai-codex', 'primary'),
          })
        ).readSet,
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
        displayName: 'Codex primary',
      },
      session
    )
  );
  await applyStandingConfig(
    core,
    session,
    subKey,
    {
      schemaVersion: 2,
      id: 'codex-sub',
      displayName: 'Codex Subscription',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-5-codex'],
      modelMetadata: { 'gpt-5-codex': { limit: { context: 128_000, output: 16_000 } } },
      credentialSource: {
        kind: 'subscription',
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
    },
    await readStandingConfig(core, session, subKey),
    'Publish the subscription provider.'
  );
  ok(
    await core.call(
      'provider-subscription.account-delete',
      {
        expectedReadSet: created.readSet,
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
      session
    )
  );
}

async function publishConfiguredProviderAndAgentTree(
  core: Core,
  session: { readonly cookie?: string; readonly authorization?: string },
  options: {
    readonly vaultRefId: string;
    readonly includeSubscriptionModel: boolean;
    readonly allowedLogicalModelIds?: 'all' | readonly string[];
  }
): Promise<void> {
  await publishVaultBackedProvider(core, session, options.vaultRefId);
  if (options.includeSubscriptionModel) {
    await publishSubscriptionProvider(core, session);
  }

  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gateway = await readStandingConfig(core, session, gatewayKey);
  if (!gateway.currentRevisionId || !gateway.document) {
    throw new Error('Expected selected Server gateway configuration.');
  }
  const gatewayDocument = { ...gateway.document };
  delete gatewayDocument.titleLogicalModelId;
  await applyStandingConfig(
    core,
    session,
    gatewayKey,
    {
      ...gatewayDocument,
      defaultLogicalModelId: 'vault-smart',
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
    gateway,
    'Route diagnostics models through the published providers.'
  );

  const shipped = await readStandingConfig(core, session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_codex_host',
  });
  if (!shipped.currentRevisionId || !shipped.document) {
    throw new Error('Expected selected Server Agent configuration for agent_codex_host.');
  }
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'default',
  };
  await applyStandingConfig(
    core,
    session,
    agentKey,
    {
      ...shipped.document,
      id: 'default',
      displayName: 'Default Worker',
      models: {
        preferredLogicalModelId: 'vault-smart',
        allowedLogicalModelIds: options.allowedLogicalModelIds ?? 'all',
      },
    },
    await readStandingConfig(core, session, agentKey),
    'Publish the Default Worker that references the Vault-backed model.'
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
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator } = team;
      await publishConfiguredProviderAndAgentTree(core, administrator.session, {
        vaultRefId,
        includeSubscriptionModel: false,
      });

      // S2 publishes a new Vault-backed provider together with its key; diagnostics must show that live supply.
      const afterApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(
        afterApp.gateway.models.find((m: { id: string }) => m.id === 'vault-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });

      const operator = await openOperator(core, administrator);
      ok(
        await core.call(
          'vault.provider-api-key-set',
          {
            providerId: 'vault-api',
            expectedSecretRef: `vault://${vaultRefId}`,
            apiKey: 'fixture-provider-api-key-rotated',
          },
          operator,
          randomUUID()
        )
      );

      const rotatedApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(
        rotatedApp.gateway.models.find((m: { id: string }) => m.id === 'vault-smart')?.routes[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });

      const vaultSetup = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(vaultSetup.providers.map((p: { id: string }) => p.id)).toEqual(
        expect.arrayContaining(['vault-api'])
      );
      const defaultAgent = vaultSetup.agents.find((a: { id: string }) => a.id === 'default');
      expect(defaultAgent).toBeDefined();
      expect(defaultAgent?.readiness.status).toBe('ready');

      await publishConfiguredProviderAndAgentTree(core, administrator.session, {
        vaultRefId,
        includeSubscriptionModel: true,
      });
      const subscriptionApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(
        subscriptionApp.gateway.models.find((m: { id: string }) => m.id === 'vault-smart')
          ?.routes[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });
      expect(
        subscriptionApp.gateway.models.find((m: { id: string }) => m.id === 'codex-smart')
          ?.routes[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_account_absent',
      });
      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.providers.map((p: { id: string }) => p.id)).toEqual(
        expect.arrayContaining(['codex-sub', 'vault-api'])
      );
      const mixedAgent = setupDiag.agents.find((a: { id: string }) => a.id === 'default');
      expect(mixedAgent).toBeDefined();
      expect(mixedAgent?.readiness.status).toBe('ready');
    } finally {
      await core.stop();
    }
  });
});
