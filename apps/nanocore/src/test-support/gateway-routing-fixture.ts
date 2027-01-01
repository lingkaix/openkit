// Test inputs for Gateway route layers §§1–3. Exercise each consumer independently of the
// authored reader. These are snapshots with the signed member union and chat strategy.
import { randomUUID } from 'node:crypto';
import type { GatewayConfig, ProviderProfile } from '@openkit/config-schema';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import {
  applyAdminRecoveryOffMain,
  listUsableDeploymentAdminsOffMain,
} from '../auth/identity-storage.js';
import { resolveLogicalModel } from '../llm/logical-models.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { publishServerPolicy } from './conversation-policy.js';
import { readSubscriptionBase } from './runtime-config.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

export const feature = 'gateway.routing.v1';
export const leaf = (
  providerProfileId: string,
  id = providerProfileId,
  providerModel = `native-${providerProfileId}`
) => ({ id, providerProfileId, providerModel });
export const link = (logicalModelId: string, id = logicalModelId) => ({ id, logicalModelId });
export function model(
  id: string,
  routes: Array<ReturnType<typeof leaf> | ReturnType<typeof link>>,
  strategy: 'order' | 'rotate' | 'manual' | 'smart' = 'order',
  pick?: string
) {
  return {
    id,
    displayName: id,
    contextManagement: [{ type: 'compaction' as const, compactThreshold: 8000 }],
    routing: { strategy, ...(pick === undefined ? {} : { pick }) },
    routes,
  };
}
export function gateway(
  root: ReturnType<typeof model>,
  ...others: ReturnType<typeof model>[]
): GatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [feature],
    defaultLogicalModelId: root.id,
    logicalModels: [root, ...others],
  } as unknown as GatewayConfig;
}
export function profile(id: string, native = `native-${id}`, context = 128_000): ProviderProfile {
  return {
    id,
    displayName: id,
    kind: 'custom',
    vendor: 'openai',
    models: [native],
    baseUrl: `https://${id}.example.invalid/v1`,
    modelMetadata: {
      [native]: {
        limit: { context, output: 4096 },
        modalities: { input: ['text'], output: ['text'] },
        tool_call: true,
        reasoning: true,
      },
    },
  };
}
export function subscription(
  id: string,
  family: 'openai-codex' | 'xai' = 'openai-codex'
): ProviderProfile {
  const { baseUrl: _, ...rest } = profile(id, family === 'xai' ? 'grok-4.7' : 'gpt-5.4');
  return {
    ...rest,
    kind: 'oauth',
    vendor: family,
    extensions: { openkit: { subscriptionAccount: { accountSlotId: id } } },
  };
}

export function supply(
  config: GatewayConfig,
  profiles: ProviderProfile[],
  accounts?: ProviderSubscriptionAccountManager
) {
  const registry = new ProviderRegistry(profiles);
  const resolve = (id = config.defaultLogicalModelId) => {
    const logicalModel = resolveLogicalModel(config, registry, id, accounts);
    if (!logicalModel) throw new Error(`Missing declared logical model ${id}`);
    return { logicalModel, registry };
  };
  const provider = (id: string): ResolvedLLMProviderConfig => {
    const p = registry.get(id);
    if (!p) throw new Error(`Undeclared provider ${id}`);
    const family = p.kind === 'oauth' && p.vendor === 'xai' ? 'xai' : 'openai-codex';
    return {
      id,
      displayName: id,
      adapterId: p.kind === 'oauth' ? family : 'openai',
      gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
      ...(p.kind === 'oauth' ? { subscriptionProviderId: family, accountSlotId: id } : {}),
      models: p.models,
      baseUrl: p.baseUrl ?? null,
      apiKey: null,
      requiresApiKey: false,
      ...(p.modelMetadata ? { modelMetadata: p.modelMetadata } : {}),
    };
  };
  return { resolve, provider, registry, accounts };
}

/** The same account, credential version and Vault owners serve login and quota tests. */
export async function subscriptions(now = () => new Date().toISOString()) {
  const fixture = await createWorkspaceFixture([allocateEntityId('usr')]);
  const dataRoot = fixture.dataRoot;
  const vault = createVaultUnlockState({
    dataRoot,
  });
  await vault.unlock({ masterKey: Buffer.alloc(32, 23) });
  const manager = new ProviderSubscriptionAccountManager({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    now,
    onReferenceRevoked: async () => {},
  });
  await manager.load();
  async function login(
    accountSlotId: string,
    subscriptionProviderId: 'openai-codex' | 'xai' = 'openai-codex'
  ) {
    const pair = { accountSlotId, subscriptionProviderId };
    await manager.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(dataRoot, pair),
    });
    const handle = await manager.getPairHandle(pair);
    const credential = (version: string) => ({
      type: 'oauth' as const,
      accountId: accountSlotId,
      access: `synthetic-${accountSlotId}-${version}`,
      refresh: `synthetic-refresh-${version}`,
      expires: Date.parse(now()) + 86_400_000,
    });
    let refreshCount = 0;
    let replaceCount = 0;
    if (subscriptionProviderId === 'xai')
      await manager.importXaiLogin(accountSlotId, credential('initial'));
    else await handle.credentials.modify(subscriptionProviderId, async () => credential('initial'));
    return {
      pair,
      handle,
      refresh: () =>
        handle.credentials.modify(subscriptionProviderId, async (current) => ({
          ...(current ?? credential('refresh')),
          access: `synthetic-${accountSlotId}-refreshed-${++refreshCount}`,
          expires: Date.parse(now()) + 86_400_000,
        })),
      replace: async () => {
        await manager.logout(pair);
        const next = credential(`replacement-${++replaceCount}`);
        if (subscriptionProviderId === 'xai') {
          await manager.importXaiLogin(accountSlotId, next);
        } else {
          await handle.credentials.modify(subscriptionProviderId, async () => next);
        }
      },
      reloginInPlace: async () => {
        const provider = handle.models.getProvider(subscriptionProviderId)!;
        const oauth = provider.auth.oauth!;
        const savedLogin = oauth.login;
        const next = credential(`relogin-${++replaceCount}`);
        let loginDone!: () => void;
        const finished = new Promise<void>((resolve) => {
          loginDone = resolve;
        });
        oauth.login = async (interaction) => {
          interaction.notify({
            type: 'device_code',
            userCode: 'TEST-CODE',
            verificationUri: 'https://auth.example.invalid/device',
            expiresInSeconds: 600,
          });
          queueMicrotask(loginDone);
          return next;
        };
        try {
          await manager.startLogin(pair);
          await finished;
          for (let i = 0; i < 50; i += 1) {
            const status = await manager.getStatus(pair);
            if (status.status !== 'pending') break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        } finally {
          oauth.login = savedLogin;
        }
      },
    };
  }
  return {
    dataRoot,
    coreDb: { dataRoot },
    fixture,
    manager,
    login,
    close: async () => {
      await shutdownFileWorker();
      await fixture.close();
    },
  };
}

/** Use a second fixture User to publish the policy, leaving the caller's authority unchanged. */
export async function publishGatewayPolicy(
  dataRoot: string,
  administratorId: string,
  document: PolicyDocumentV1
) {
  const personalWorkspaceId = await ensurePersonalWorkspace(dataRoot, administratorId);
  const now = Date.now();
  await applyAdminRecoveryOffMain(dataRoot, {
    requestId: randomUUID(),
    tokenId: allocateEntityId('tok'),
    ownerUserId: administratorId,
    tokenHash: policyDigest(randomUUID()),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
  });
  const administrators = await listUsableDeploymentAdminsOffMain(dataRoot, { serverMode: true });
  if (
    !administrators.some(
      (admin) =>
        admin.userId === administratorId && admin.personalWorkspaceId === personalWorkspaceId
    )
  ) {
    throw new Error('The publishing administrator needs an active personal Workspace.');
  }
  await publishServerPolicy(dataRoot, administratorId, document);
}
