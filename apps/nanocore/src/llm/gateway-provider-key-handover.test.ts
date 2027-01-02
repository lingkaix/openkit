// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { ProviderProfile } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import { listCapabilityCallsOffMain } from '../capability/gateway-storage.js';
import type { RuntimeConfigManager, RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { listTurnObservations } from '../history/turn-observations.js';
import { getThread, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { isProviderProfileDispatchable } from '../providers/profile-capabilities.js';
import { ProviderRegistry, resolveEnvSecretRef } from '../providers/registry.js';
import {
  createProviderCredentialAuthorityChecker,
  createProviderCredentialConfigured,
  createVaultProviderCredentialResolver,
} from '../providers/vault-credential-resolver.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { gateway, leaf, model, profile } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { vaultCredentialWriterOf } from '../vault/vault-native-codecs.js';
import { revokeVaultReference, type VaultReferenceRecord } from '../vault/vault-references.js';
import {
  advanceVaultReferenceOffMain,
  createVaultReferenceOffMain,
  listVaultUseRecordsOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { clearGatewayRouteCooldown, GatewayAttemptFailure } from './gateway-execution.js';
import { registerLlmGatewayRoutes } from './gateway-routes.js';
import { resolveLogicalModelSupply } from './logical-models.js';
import { OpenAICompatibleProviderError } from './openai-compatible-client.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

import { ProviderSubscriptionAccountManager } from './provider-subscription-accounts.js';
import { createThreadNames } from './title-generation.js';

interface UpstreamHandlerContext {
  readonly index: number;
  readonly authorization: string | undefined;
  readonly url: string;
  readonly writeSse: (payload: string) => void;
  readonly finishJson: (status: number, body: unknown, headers?: Record<string, string>) => void;
  readonly finishSse: () => void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearGatewayRouteCooldown('primary', 'native-primary');
  clearGatewayRouteCooldown('backup', 'native-backup');
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  await shutdownFileWorker();
});

async function startControlledUpstream(
  onRequest: (ctx: UpstreamHandlerContext) => Promise<void> | void
) {
  const authorizations: Array<string | undefined> = [];
  let requestIndex = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      void raw;
      requestIndex += 1;
      const authorization = req.headers.authorization;
      authorizations.push(authorization);
      let sseStarted = false;
      const ctx: UpstreamHandlerContext = {
        index: requestIndex,
        authorization,
        url: req.url ?? '/',
        writeSse(payload: string) {
          if (!sseStarted) {
            sseStarted = true;
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
            });
          }
          res.write(payload);
        },
        finishJson(status: number, body: unknown, headers: Record<string, string> = {}) {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(JSON.stringify(body));
        },
        finishSse() {
          if (!sseStarted) {
            sseStarted = true;
            res.writeHead(200, { 'content-type': 'text/event-stream' });
          }
          res.end();
        },
      };
      Promise.resolve(onRequest(ctx)).catch(() => {
        if (!res.writableEnded) res.end();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Upstream stub has no port.');
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    authorizations,
  };
}

function writeStreamStart(ctx: UpstreamHandlerContext, id: string, modelId: string, text: string) {
  if (ctx.url.includes('/responses')) {
    ctx.writeSse(
      `data: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          id: `msg_${id}`,
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      })}\n\n` +
        `data: ${JSON.stringify({
          type: 'response.output_text.delta',
          output_index: 0,
          content_index: 0,
          delta: text,
        })}\n\n`
    );
    return;
  }
  ctx.writeSse(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`
  );
}

function writeStreamChunk(ctx: UpstreamHandlerContext, id: string, modelId: string, text: string) {
  if (ctx.url.includes('/responses')) {
    ctx.writeSse(
      `data: ${JSON.stringify({
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        delta: text,
      })}\n\n`
    );
    return;
  }
  ctx.writeSse(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`
  );
}

function writeStreamEnd(
  ctx: UpstreamHandlerContext,
  id: string,
  modelId: string,
  fullText: string
) {
  if (ctx.url.includes('/responses')) {
    ctx.writeSse(
      `data: ${JSON.stringify({
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: `msg_${id}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: fullText }],
        },
      })}\n\n` +
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: `resp_${id}`,
            status: 'completed',
            output: [
              {
                id: `msg_${id}`,
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: fullText }],
              },
            ],
            usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
          },
        })}\n\n`
    );
    ctx.finishSse();
    return;
  }
  ctx.writeSse(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    })}\n\ndata: [DONE]\n\n`
  );
  ctx.finishSse();
}

function writeCompleteText(ctx: UpstreamHandlerContext, id: string, modelId: string, text: string) {
  writeStreamStart(ctx, id, modelId, text);
  writeStreamEnd(ctx, id, modelId, text);
}

async function createKeyHandoverHarness(baseUrl: string, routes = [leaf('primary')]) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  const { dataRoot, workspaceId } = fixture;
  const vault = createVaultUnlockState({
    dataRoot,
  });
  await vault.unlock({ masterKey: Buffer.alloc(32, 17) });
  cleanups.push(async () => {
    vault.lock();
    await fixture.close();
  });

  const vaultActor = { kind: 'system', id: 'core', responsibleUserId: null } as const;
  const storeServerKey = async (material: string): Promise<VaultReferenceRecord> => {
    const referenceId = allocateEntityId('vault');
    let record!: VaultReferenceRecord;
    await vault
      .backend()
      .store({ referenceId, material, metadata: { ownerScope: 'server' } }, async (_v, sealed) => {
        const { reference } = await createVaultReferenceOffMain(dataRoot, {
          referenceId,
          ownerScope: 'server',
          displayName: 'Provider API key',
          secretKind: 'provider-api-key',
          sealed,
          actor: vaultActor,
        });
        record = reference;
        return reference;
      });
    await vault.backend().refreshKnownSecrets();
    return record;
  };

  const rotateServerKey = async (
    reference: VaultReferenceRecord,
    material: string
  ): Promise<VaultReferenceRecord> => {
    let updated!: VaultReferenceRecord;
    await vault.backend().rotate({ reference, material }, async (currentVersion, sealed) => {
      updated = await advanceVaultReferenceOffMain(dataRoot, {
        referenceId: reference.referenceId,
        currentVersion,
        expectedWriterGeneration: vaultCredentialWriterOf(reference).generation,
        sealed,
      });
      return updated;
    });
    await vault.backend().refreshKnownSecrets();
    return updated;
  };

  const revokeServerKey = async (referenceId: string): Promise<void> => {
    await revokeVaultReference({ dataRoot }, { referenceId, actor: vaultActor });
  };

  const initialRef = await storeServerKey(`fixture-provider-key-old-${randomUUID()}`);
  const makeProfile = (secretRef: string): ProviderProfile => ({
    ...profile('primary', 'native-primary'),
    baseUrl,
    secretRef,
  });

  let liveProfiles: ProviderProfile[] = [makeProfile(`vault://${initialRef.referenceId}`)];
  const gwConfig = gateway(model('core', routes, 'order'));

  const currentSnapshot = (): RuntimeConfigSnapshot =>
    ({
      gatewayConfig: gwConfig,
      providerRegistry: new ProviderRegistry(liveProfiles),
      openKitConfig: { schemaVersion: 1 },
      workspaceConfigs: [
        {
          workspaceId,
          path: 'workspace.jsonc',
          config: {
            schemaVersion: 1,
            workspace: { id: workspaceId, displayName: 'Handover', agents: [] },
          },
        },
      ],
    }) as unknown as RuntimeConfigSnapshot;

  const providerCredentialAuthority = createProviderCredentialAuthorityChecker({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) => resolveEnvSecretRef(secretRef),
  });
  const providerCredentialConfigured = createProviderCredentialConfigured({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) =>
      secretRef.startsWith('vault://') ? null : resolveEnvSecretRef(secretRef),
  });
  const providerCredentialResolver = createVaultProviderCredentialResolver({
    coreDb: { dataRoot },
    vaultBackend: () => vault.backend(),
    fallback: (secretRef) => resolveEnvSecretRef(secretRef),
  });

  const resolveGatewayProvider = (
    providerId: string,
    modelId: string,
    context: Parameters<typeof providerCredentialResolver>[1],
    registry: ProviderRegistry
  ) => {
    const found = registry.get(providerId);
    if (!found) {
      throw new OpenAICompatibleProviderError({
        code: 'provider_not_configured',
        message: 'Configured provider is unavailable.',
        status: 400,
        type: 'provider_error',
      });
    }
    if (!isProviderProfileDispatchable(found)) {
      throw new OpenAICompatibleProviderError({
        code: 'provider_not_dispatchable',
        message: 'Configured provider is not dispatchable.',
        status: 503,
        type: 'provider_error',
      });
    }
    if (!found.models.includes(modelId)) {
      throw new OpenAICompatibleProviderError({
        code: 'model_not_configured',
        message: 'Requested model is not configured for this provider.',
        status: 400,
        type: 'invalid_request_error',
      });
    }
    return resolveProviderProfileToLLMConfig(
      found,
      (secretRef) => providerCredentialResolver(secretRef, context),
      modelId
    );
  };

  const dispatcher = new LLMGatewayProviderDispatcher({
    piAiClient: new PiAiGatewayClient(),
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot },
    isOn: async () => true,
    runtimeConfig: currentSnapshot,
    providerCredentialAuthority,
    providerCredentialConfigured,
    resolveGatewayProvider,
    llmGatewayDispatcher: dispatcher,
  });

  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'user' as const, id: userId };
  const owner = { kind: 'workspace' as const, workspaceId };

  async function openCapturedTurn(captureValue: 'on' | 'off' = 'on') {
    const nowIso = new Date().toISOString();
    const thread = await createThread(workspaceHistory(dataRoot, workspaceId, caller), {
      id: allocateEntityId('th'),
      owner,
      name: 'Key Handover',
      preview: 'Key Handover',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const turn = await createTurn(workspaceHistory(dataRoot, workspaceId, caller), {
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
      preview: 'Key Handover Turn',
      start: true,
      captureCoverage: { scope: 'server', value: captureValue },
    });
    return {
      threadId: thread.id,
      turnId: turn.id,
      metadata: () => ({
        openkit: { workspaceId, threadId: thread.id, turnId: turn.id, requestId: randomUUID() },
      }),
      finish: () =>
        endTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), turn.id, {
          outcome: 'completed',
        }),
    };
  }

  return {
    app,
    dataRoot,
    workspaceId,
    caller,
    actor,
    vault,
    initialRef,
    dispatcher,
    currentSnapshot,
    providerCredentialAuthority,
    providerCredentialConfigured,
    resolveGatewayProvider,
    makeProfile,
    storeServerKey,
    rotateServerKey,
    revokeServerKey,
    setLiveProfiles(next: ProviderProfile[]) {
      liveProfiles = next;
    },
    openCapturedTurn,
    listVaultUses: (referenceId: string) =>
      listVaultUseRecordsOffMain(
        dataRoot,
        { ownerScope: 'server' },
        { vaultReferenceId: referenceId }
      ),
    countVaultUses: async (referenceId: string) =>
      (
        await listVaultUseRecordsOffMain(
          dataRoot,
          { ownerScope: 'server' },
          { vaultReferenceId: referenceId }
        )
      ).length,
  };
}

type HandoverHarness = Awaited<ReturnType<typeof createKeyHandoverHarness>>;

function callAgent(
  h: HandoverHarness,
  onContact: (
    provider: Parameters<LLMGatewayProviderDispatcher['createResponses']>[0]
  ) => Promise<typeof completed>
) {
  const resolve = () =>
    resolveLogicalModelSupply(
      h.currentSnapshot(),
      'core',
      undefined,
      h.providerCredentialConfigured
    );
  const { logicalModel } = resolve()!;
  const call = createInternalAgentGatewayProvider({
    capture: {
      owner: { scope: 'workspace', dataRoot: h.dataRoot, workspaceId: h.workspaceId },
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
    },
    logicalModel,
    resolveLogicalModelSupply: resolve,
    dispatcher: {
      async createResponses(provider, request, context) {
        await context!.transport!.finalRequestAdmission!({
          payload: request,
          contextWindowTokens: 128000,
          outputReserveTokens: 4096,
        });
        return onContact(provider);
      },
    },
    getLiveProviderRegistry: () => h.currentSnapshot().providerRegistry,
    providerCredentialAuthority: h.providerCredentialAuthority,
    resolveGatewayProvider: h.resolveGatewayProvider,
    promptCacheScope: { sessionId: randomUUID() },
    usageEndpoint: 'responses',
  });
  return call({
    systemPrompt: 'Reply briefly.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    tools: [],
    model: {
      logicalModelId: 'core',
      capabilities: ['tool-calling'],
      modelFamilyId: logicalModel.modelFamilyId,
    },
    signal: new AbortController().signal,
  });
}

const completed = {
  id: 'completed',
  object: 'response',
  status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }],
};

describe('provider authority at admission and completion', () => {
  it.each(['reference', 'endpoint', 'adapter', 'context', 'output', 'tools', 'unchanged'] as const)(
    'checks the selected member on retry with a change to %s',
    async (change) => {
      const h = await createKeyHandoverHarness('https://primary.example.invalid/v1');
      const original = h.currentSnapshot().providerRegistry.get('primary')!;
      const material = randomUUID();
      const replacement = await h.storeServerKey(material);
      const refs: boolean[] = [];
      const result = callAgent(h, async (provider) => {
        refs.push(
          provider.secretRef === `vault://${replacement.referenceId}` &&
            provider.apiKey === material
        );
        if (refs.length === 1) {
          const metadata = original.modelMetadata!['native-primary']!;
          const changes = {
            reference: { secretRef: `vault://${replacement.referenceId}` },
            endpoint: { baseUrl: 'https://changed.example.invalid/v1' },
            adapter: { vendor: 'changed' },
            context: {
              modelMetadata: {
                'native-primary': { ...metadata, limit: { context: 16384, output: 4096 } },
              },
            },
            output: {
              modelMetadata: {
                'native-primary': { ...metadata, limit: { context: 128000, output: 512 } },
              },
            },
            tools: { modelMetadata: { 'native-primary': { ...metadata, tool_call: false } } },
            unchanged: {},
          };
          h.setLiveProfiles([{ ...original, ...changes[change] }]);
          throw new GatewayAttemptFailure({ kind: 'rate_limited', settled: true, retryAfter: '0' });
        }
        return completed;
      });
      if (change === 'reference' || change === 'unchanged') {
        await expect(result).resolves.toHaveProperty('message');
        expect(refs).toEqual([false, change === 'reference']);
      } else {
        await expect(result).rejects.toThrow();
        expect(refs).toEqual([false]);
      }
    }
  );

  it.each(['endpoint', 'tools', 'unchanged'] as const)(
    'checks a backup before first contact after %s',
    async (change) => {
      const h = await createKeyHandoverHarness('https://primary.example.invalid/v1', [
        leaf('primary'),
        leaf('backup'),
      ]);
      const primary = h.currentSnapshot().providerRegistry.get('primary')!;
      const backup = profile('backup');
      h.setLiveProfiles([primary, backup]);
      const contacts: string[] = [];
      const result = callAgent(h, async (provider) => {
        contacts.push(provider.id);
        if (provider.id === 'primary') {
          const changed = structuredClone(backup);
          if (change === 'endpoint') changed.baseUrl = 'https://changed.example.invalid/v1';
          if (change === 'tools') changed.modelMetadata!['native-backup']!.tool_call = false;
          h.setLiveProfiles([primary, changed]);
          throw new GatewayAttemptFailure({ kind: 'auth_rejected', settled: true });
        }
        return completed;
      });
      if (change === 'unchanged') {
        await expect(result).resolves.toHaveProperty('message');
        expect(contacts).toEqual(['primary', 'backup']);
      } else {
        await expect(result).rejects.toThrow();
        expect(contacts).toEqual(['primary']);
      }
    }
  );

  it.each(['deleted', 'disabled', 'removed model', 'locked', 'rotated'] as const)(
    'checks a completed Agent reply once the provider is %s',
    async (change) => {
      const h = await createKeyHandoverHarness('https://primary.example.invalid/v1', [
        leaf('primary'),
        leaf('backup'),
      ]);
      const primary = h.currentSnapshot().providerRegistry.get('primary')!;
      const backup = profile('backup');
      h.setLiveProfiles([primary, backup]);
      const contacts: string[] = [];
      const result = callAgent(h, async (provider) => {
        contacts.push(provider.id);
        if (change === 'deleted') h.setLiveProfiles([backup]);
        if (change === 'disabled')
          h.setLiveProfiles([{ ...primary, readiness: { status: 'disabled' } }, backup]);
        if (change === 'removed model') h.setLiveProfiles([{ ...primary, models: [] }, backup]);
        if (change === 'locked') h.vault.lock();
        if (change === 'rotated') await h.rotateServerKey(h.initialRef, randomUUID());
        return completed;
      });
      if (change === 'rotated') await expect(result).resolves.toHaveProperty('message');
      else await expect(result).rejects.toThrow();
      expect(contacts).toEqual(['primary']);
    }
  );

  it.each(['before contact', 'before completion', 'rotation'] as const)(
    'checks title authority during generation (%s)',
    async (change) => {
      const h = await createKeyHandoverHarness('https://primary.example.invalid/v1');
      const { dataRoot, workspaceId, actor } = h;
      const turn = await h.openCapturedTurn('off');
      const runtimeConfig = {
        current: () => {
          const snapshot = h.currentSnapshot();
          return {
            ...snapshot,
            gatewayConfig: { ...snapshot.gatewayConfig, titleLogicalModelId: 'core' },
          };
        },
      } as RuntimeConfigManager;
      let contacts = 0;
      vi.spyOn(h.dispatcher, 'createChatCompletion').mockImplementation(
        async (_provider, request, context) => {
          if (change === 'before contact') h.setLiveProfiles([]);
          await context!.transport!.finalRequestAdmission!({
            payload: request,
            contextWindowTokens: 128000,
            outputReserveTokens: 32,
          });
          contacts++;
          if (change === 'before completion') h.vault.lock();
          if (change === 'rotation') await h.rotateServerKey(h.initialRef, randomUUID());
          return {
            id: 'title',
            object: 'chat.completion',
            model: request.model,
            created: 1,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'A generated title' },
                finish_reason: 'stop',
              },
            ],
          };
        }
      );
      const name = createThreadNames(
        {
          dataRoot,
          runtimeConfig,
          admission: { dataRoot, runtimeConfig, readers: {} },
          shutdown: new AbortController().signal,
        },
        {
          ...h,
          providerSubscriptionAccountManager: new ProviderSubscriptionAccountManager({
            coreDb: { dataRoot },
            vaultBackend: () => h.vault.backend(),
            now: () => new Date().toISOString(),
            onReferenceRevoked: async () => {},
          }),
        }
      );
      name({ workspaceId, threadId: turn.threadId, actor, words: 'Give this a title' });
      const history = workspaceHistory(dataRoot, workspaceId, h.caller);
      await vi.waitFor(
        async () => {
          const calls = await listCapabilityCallsOffMain({
            scope: 'workspace',
            dataRoot,
            workspaceId,
          });
          const call = calls.find((c) => c.operation === 'llm.title_generation');
          expect(call?.status).toBe(change === 'rotation' ? 'succeeded' : 'failed');
          if (call?.status === 'succeeded')
            expect((await getThread(history, turn.threadId)).name).toBe('A generated title');
        },
        { timeout: 5000 }
      );
      expect(h.dispatcher.createChatCompletion).toHaveBeenCalledTimes(1);
      expect(contacts).toBe(change === 'before contact' ? 0 : 1);
      expect((await getThread(history, turn.threadId)).name).toBe(
        change === 'rotation' ? 'A generated title' : 'Key Handover'
      );
      await turn.finish();
    }
  );
});

describe('provider API key handover during running answers (#893)', () => {
  it('lets a running streamed answer finish after in-place key rotation without extra vault_uses during chunks, and uses the new key on the next call in the same Turn', async () => {
    const oldKey = `fixture-provider-key-old-${randomUUID()}`;
    const newKey = `fixture-provider-key-new-${randomUUID()}`;
    let releaseRest!: () => void;
    const waitRest = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    let chunk1Sent!: () => void;
    const waitChunk1 = new Promise<void>((resolve) => {
      chunk1Sent = resolve;
    });

    const upstream = await startControlledUpstream(async (ctx) => {
      if (ctx.index === 1) {
        writeStreamStart(ctx, 'chatcmpl_1', 'native-primary', 'part-1 ');
        chunk1Sent();
        await waitRest;
        writeStreamChunk(ctx, 'chatcmpl_1', 'native-primary', 'part-2 ');
        writeStreamChunk(ctx, 'chatcmpl_1', 'native-primary', 'part-3');
        writeStreamEnd(ctx, 'chatcmpl_1', 'native-primary', 'part-1 part-2 part-3');
        return;
      }
      writeCompleteText(ctx, 'chatcmpl_2', 'native-primary', 'next-turn-call');
    });

    const h = await createKeyHandoverHarness(upstream.baseUrl);
    const ref = await h.rotateServerKey(h.initialRef, oldKey);
    const turn = await h.openCapturedTurn('off');

    const response1 = await h.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        stream: true,
        messages: [{ role: 'user', content: 'Stream while key rotates.' }],
        metadata: turn.metadata(),
      }),
    });
    expect(response1.status).toBe(200);
    const reader = response1.body!.getReader();
    const decoder = new TextDecoder();
    await waitChunk1;
    let body1 = '';
    while (!body1.includes('part-1')) {
      const next = await reader.read();
      expect(next.done).toBe(false);
      body1 += decoder.decode(next.value, { stream: true });
    }
    const usesBeforeRotation = await h.countVaultUses(ref.referenceId);
    expect(usesBeforeRotation).toBe(1);

    // Rotate key in place while the stream is open, then release remaining chunks.
    await h.rotateServerKey(ref, newKey);
    releaseRest();

    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      body1 += decoder.decode(next.value, { stream: true });
    }
    expect(body1).toContain('part-1 ');
    expect(body1).toContain('part-2 ');
    expect(body1).toContain('part-3');
    expect(body1).toContain('data: [DONE]');
    expect(body1).not.toContain('"error"');
    // Zero extra decryptions or vault_uses rows written during streaming chunks.
    expect(await h.countVaultUses(ref.referenceId)).toBe(1);

    // Next call inside the SAME Turn uses the new key immediately.
    const response2 = await h.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        stream: true,
        messages: [{ role: 'user', content: 'Follow-up in same Turn.' }],
        metadata: turn.metadata(),
      }),
    });
    expect(response2.status).toBe(200);
    const body2 = await response2.text();
    expect(body2).toContain('next-turn-call');
    expect(body2).toContain('data: [DONE]');
    expect(body2).not.toContain('"error"');
    expect(upstream.authorizations).toEqual([`Bearer ${oldKey}`, `Bearer ${newKey}`]);
    await turn.finish();
  });

  it('stops a running streamed answer when its key is withdrawn, the Vault is locked, or the provider profile is deleted', async () => {
    for (const mode of ['revoke-key', 'lock-vault', 'delete-profile'] as const) {
      let releaseSecond!: () => void;
      const waitSecond = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let chunk1Sent!: () => void;
      const waitChunk1 = new Promise<void>((resolve) => {
        chunk1Sent = resolve;
      });

      const upstream = await startControlledUpstream(async (ctx) => {
        writeStreamStart(ctx, 'chatcmpl_stop', 'native-primary', 'first-piece ');
        chunk1Sent();
        await waitSecond;
        writeStreamChunk(ctx, 'chatcmpl_stop', 'native-primary', 'MUST-NOT-REACH-CLIENT');
        writeStreamEnd(ctx, 'chatcmpl_stop', 'native-primary', 'first-piece MUST-NOT-REACH-CLIENT');
      });

      const h = await createKeyHandoverHarness(upstream.baseUrl);
      const turn = await h.openCapturedTurn('off');
      const response = await h.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'core',
          stream: true,
          messages: [{ role: 'user', content: `Stop on ${mode}.` }],
          metadata: turn.metadata(),
        }),
      });
      expect(response.status, mode).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      await waitChunk1;
      let output = '';
      while (!output.includes('first-piece')) {
        const next = await reader.read();
        expect(next.done, mode).toBe(false);
        output += decoder.decode(next.value, { stream: true });
      }

      if (mode === 'revoke-key') {
        await h.revokeServerKey(h.initialRef.referenceId);
      } else if (mode === 'lock-vault') {
        h.vault.lock();
      } else {
        h.setLiveProfiles([]);
      }
      releaseSecond();

      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        output += decoder.decode(next.value, { stream: true });
      }
      expect(output, mode).not.toContain('MUST-NOT-REACH-CLIENT');
      expect(output, mode).toContain('"error"');
      await turn.finish();
    }
  });

  it('uses the new key on retry after key change and excludes the echoed new key from ModelCapture', async () => {
    const oldKey = `fixture-provider-key-retry-old-${randomUUID()}`;
    const newKey = `fixture-provider-key-retry-new-${randomUUID()}`;
    let rotateDuringRetry!: () => Promise<void>;

    const upstream = await startControlledUpstream(async (ctx) => {
      if (ctx.index === 1) {
        await rotateDuringRetry();
        ctx.finishJson(
          429,
          {
            error: {
              message: 'rate_limit_exceeded: temporary limit',
              type: 'rate_limit_exceeded',
              code: 'rate_limit_exceeded',
            },
          },
          { 'retry-after': '0' }
        );
        return;
      }
      writeCompleteText(
        ctx,
        'retry_ok',
        'native-primary',
        `Retry succeeded but echoed ${newKey} in body.`
      );
    });

    const h = await createKeyHandoverHarness(upstream.baseUrl);
    const ref = await h.rotateServerKey(h.initialRef, oldKey);
    rotateDuringRetry = async () => {
      await h.rotateServerKey(ref, newKey);
    };
    const turn = await h.openCapturedTurn('on');

    const response = await h.app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        input: 'Retry after rotation.',
        metadata: turn.metadata(),
      }),
    });
    expect(response.status).toBe(200);
    expect(upstream.authorizations).toEqual([`Bearer ${oldKey}`, `Bearer ${newKey}`]);

    const observed = await listTurnObservations(
      workspaceHistory(h.dataRoot, h.workspaceId, h.caller),
      turn.turnId
    );
    expect(observed).not.toBeNull();
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain(newKey);
    expect(serialized).not.toContain(oldKey);
    const modelEvents = observed!.observations.filter((obs) => obs.type === 'model.observed');
    const requestAttempts = modelEvents
      .filter((obs) => (obs.payload as { direction?: string }).direction === 'request')
      .map((obs) => (obs.payload as { attempt?: number }).attempt);
    expect(requestAttempts).toEqual([0, 1]);
    const retryResponse = modelEvents.find(
      (obs) =>
        (obs.payload as { direction?: string; attempt?: number }).direction === 'response' &&
        (obs.payload as { attempt?: number }).attempt === 1
    );
    expect(retryResponse).toBeDefined();
    expect((retryResponse!.payload as { content?: unknown }).content).toEqual({
      state: 'unavailable',
      reason: 'credential-excluded',
    });
    expect(retryResponse!.body).toBeUndefined();
    await turn.finish();
  });

  it('never retries with a withdrawn key after a transient upstream failure', async () => {
    const oldKey = `fixture-provider-key-withdraw-${randomUUID()}`;
    let revokeDuringRetry!: () => Promise<void>;

    const upstream = await startControlledUpstream(async (ctx) => {
      if (ctx.index === 1) {
        await revokeDuringRetry();
        ctx.finishJson(
          429,
          {
            error: {
              message: 'rate_limit_exceeded: temporary limit',
              type: 'rate_limit_exceeded',
              code: 'rate_limit_exceeded',
            },
          },
          { 'retry-after': '0' }
        );
        return;
      }
      writeCompleteText(ctx, 'withdraw_fail', 'native-primary', 'MUST-NOT-HAPPEN');
    });

    const h = await createKeyHandoverHarness(upstream.baseUrl);
    const ref = await h.rotateServerKey(h.initialRef, oldKey);
    revokeDuringRetry = async () => {
      await h.revokeServerKey(ref.referenceId);
    };
    const turn = await h.openCapturedTurn('off');

    const response = await h.app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'core',
        input: 'Retry after withdrawal.',
        metadata: turn.metadata(),
      }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    // Upstream must NEVER receive a second request carrying the withdrawn key, and Attempt 2
    // must have checked Vault preflight and failed closed with reference-revoked.
    expect(upstream.authorizations).toEqual([`Bearer ${oldKey}`]);
    const uses = await h.listVaultUses(ref.referenceId);
    expect(uses.map((u) => ({ outcome: u.outcome, failureCode: u.failureCode }))).toEqual([
      { outcome: 'succeeded', failureCode: null },
      { outcome: 'failed', failureCode: 'reference-revoked' },
    ]);
    await turn.finish();
  });

  it('re-resolves the new key on retry for internal Agents and excludes the echoed new key from ModelCapture', async () => {
    const oldKey = `fixture-provider-key-ia-old-${randomUUID()}`;
    const newKey = `fixture-provider-key-ia-new-${randomUUID()}`;
    let rotateDuringRetry!: () => Promise<void>;

    const upstream = await startControlledUpstream(async (ctx) => {
      if (ctx.index === 1) {
        await rotateDuringRetry();
        ctx.finishJson(
          429,
          {
            error: {
              message: 'rate_limit_exceeded: temporary limit',
              type: 'rate_limit_exceeded',
              code: 'rate_limit_exceeded',
            },
          },
          { 'retry-after': '0' }
        );
        return;
      }
      writeCompleteText(
        ctx,
        'ia_retry_ok',
        'native-primary',
        `Internal agent retry echoed ${newKey}.`
      );
    });

    const h = await createKeyHandoverHarness(upstream.baseUrl);
    const ref = await h.rotateServerKey(h.initialRef, oldKey);
    rotateDuringRetry = async () => {
      await h.rotateServerKey(ref, newKey);
    };
    const turn = await h.openCapturedTurn('on');
    const supply = resolveLogicalModelSupply(
      h.currentSnapshot(),
      'core',
      undefined,
      h.providerCredentialConfigured
    );
    expect(supply).not.toBeNull();

    const callModel = createInternalAgentGatewayProvider({
      capture: {
        owner: { scope: 'workspace', dataRoot: h.dataRoot, workspaceId: h.workspaceId },
        threadId: turn.threadId,
        turnId: turn.turnId,
      },
      logicalModel: supply!.logicalModel,
      resolveLogicalModelSupply: (logicalModelId) =>
        resolveLogicalModelSupply(
          h.currentSnapshot(),
          logicalModelId,
          undefined,
          h.providerCredentialConfigured
        ),
      dispatcher: h.dispatcher,
      getLiveProviderRegistry: () => h.currentSnapshot().providerRegistry,
      providerCredentialAuthority: h.providerCredentialAuthority,
      resolveGatewayProvider: h.resolveGatewayProvider,
      promptCacheScope: { sessionId: `ia:${turn.threadId}`, workspaceId: h.workspaceId },
      usageEndpoint: 'responses',
      callContext: {
        authorityActor: h.actor,
        agentId: 'assistant',
        workspaceId: h.workspaceId,
        family: 'llm',
        operation: 'assistant_reply',
        capabilityId: 'inference.local.assistant_reply',
        providerRef: null,
        requestId: null,
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        summary: 'Internal agent key handover.',
      },
    });

    const result = await callModel({
      systemPrompt: 'Answer briefly.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Test retry.' }] }],
      tools: [],
      model: {
        logicalModelId: 'core',
        capabilities: supply!.logicalModel.capabilities,
        modelFamilyId: supply!.logicalModel.modelFamilyId,
      },
      signal: new AbortController().signal,
    });
    expect(result.message.content.some((part) => part.type === 'text')).toBe(true);
    expect(upstream.authorizations).toEqual([`Bearer ${oldKey}`, `Bearer ${newKey}`]);

    const observed = await listTurnObservations(
      workspaceHistory(h.dataRoot, h.workspaceId, h.caller),
      turn.turnId
    );
    expect(observed).not.toBeNull();
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain(newKey);
    expect(serialized).not.toContain(oldKey);
    const modelEvents = observed!.observations.filter((obs) => obs.type === 'model.observed');
    const requestAttempts = modelEvents
      .filter((obs) => (obs.payload as { direction?: string }).direction === 'request')
      .map((obs) => (obs.payload as { attempt?: number }).attempt);
    expect(requestAttempts).toEqual([0, 1]);
    const retryResponse = modelEvents.find(
      (obs) =>
        (obs.payload as { direction?: string; attempt?: number }).direction === 'response' &&
        (obs.payload as { attempt?: number }).attempt === 1
    );
    expect(retryResponse).toBeDefined();
    expect((retryResponse!.payload as { content?: unknown }).content).toEqual({
      state: 'unavailable',
      reason: 'credential-excluded',
    });
    expect(retryResponse!.body).toBeUndefined();
    await turn.finish();
  });

  it('lets a running streamed answer finish after swapping to another active secretRef, while revoking the old secretRef stops it', async () => {
    for (const revokeOld of [false, true] as const) {
      const oldKey = `fixture-provider-key-swap-old-${randomUUID()}`;
      const newKey = `fixture-provider-key-swap-new-${randomUUID()}`;
      let releaseRest!: () => void;
      const waitRest = new Promise<void>((resolve) => {
        releaseRest = resolve;
      });
      let chunk1Sent!: () => void;
      const waitChunk1 = new Promise<void>((resolve) => {
        chunk1Sent = resolve;
      });

      const upstream = await startControlledUpstream(async (ctx) => {
        if (ctx.index === 1) {
          writeStreamStart(ctx, 'chatcmpl_swap', 'native-primary', 'swap-1 ');
          chunk1Sent();
          await waitRest;
          writeStreamChunk(ctx, 'chatcmpl_swap', 'native-primary', 'swap-2');
          writeStreamEnd(ctx, 'chatcmpl_swap', 'native-primary', 'swap-1 swap-2');
          return;
        }
        writeCompleteText(ctx, 'chatcmpl_swap2', 'native-primary', 'after-swap');
      });

      const h = await createKeyHandoverHarness(upstream.baseUrl);
      const oldRef = await h.rotateServerKey(h.initialRef, oldKey);
      const newRef = await h.storeServerKey(newKey);
      const turn = await h.openCapturedTurn('off');

      const response1 = await h.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'core',
          stream: true,
          messages: [{ role: 'user', content: `Swap secretRef (revokeOld=${revokeOld}).` }],
          metadata: turn.metadata(),
        }),
      });
      expect(response1.status).toBe(200);
      const reader = response1.body!.getReader();
      const decoder = new TextDecoder();
      await waitChunk1;
      let output1 = '';
      while (!output1.includes('swap-1')) {
        const next = await reader.read();
        expect(next.done).toBe(false);
        output1 += decoder.decode(next.value, { stream: true });
      }

      // Point the live provider profile at the new active secretRef.
      h.setLiveProfiles([h.makeProfile(`vault://${newRef.referenceId}`)]);
      if (revokeOld) {
        await h.revokeServerKey(oldRef.referenceId);
      }
      releaseRest();

      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        output1 += decoder.decode(next.value, { stream: true });
      }

      if (revokeOld) {
        expect(output1).not.toContain('swap-2');
        expect(output1).toContain('"error"');
      } else {
        expect(output1).toContain('swap-2');
        expect(output1).toContain('data: [DONE]');
        expect(output1).not.toContain('"error"');
        const response2 = await h.app.request('/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'core',
            stream: true,
            messages: [{ role: 'user', content: 'Next call after secretRef swap.' }],
            metadata: turn.metadata(),
          }),
        });
        expect(response2.status).toBe(200);
        expect(await response2.text()).toContain('after-swap');
        expect(upstream.authorizations).toEqual([`Bearer ${oldKey}`, `Bearer ${newKey}`]);
      }
      await turn.finish();
    }
  });
});
