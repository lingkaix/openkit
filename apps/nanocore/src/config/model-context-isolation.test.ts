import { GatewayConfigV1Schema, ProviderProfileSchema } from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import { executeGatewayPlan, planLogicalModel } from '../llm/gateway-execution.js';
import { resolveLogicalModelCatalog } from '../llm/logical-models.js';
import { ProviderRegistry } from '../providers/registry.js';

/** Keep a healthy sibling when another model has no metadata. */
function fixture(context?: number) {
  const providerRegistry = new ProviderRegistry([
    ProviderProfileSchema.parse({
      schemaVersion: 1,
      id: 'mixed',
      displayName: 'Mixed metadata',
      kind: 'custom',
      vendor: 'openrouter',
      baseUrl: 'http://127.0.0.1:9/v1',
      models: ['openai/gpt-5.1', 'handwritten/metadata-lost'],

      ...(context === undefined
        ? {}
        : { modelMetadata: { 'handwritten/metadata-lost': { limit: { context } } } }),
    }),
  ]);
  const gatewayConfig = GatewayConfigV1Schema.parse({
    schemaVersion: 1,
    enabled: true,
    defaultLogicalModelId: 'healthy',
    requiredFeatures: ['gateway.routing.v1'],
    logicalModels: ['healthy', 'metadata-lost'].map((id) => ({
      id,
      displayName: id,
      contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
      routes: [
        {
          id: 'primary',
          providerProfileId: 'mixed',
          providerModel: id === 'healthy' ? 'openai/gpt-5.1' : 'handwritten/metadata-lost',
        },
      ],
    })),
  });
  return resolveLogicalModelCatalog(gatewayConfig, providerRegistry);
}

describe('unknown model context isolation', () => {
  it('dispatches the healthy route and refuses the model without context before dispatch', async () => {
    const models = fixture();
    const healthy = models.find((model) => model.id === 'healthy')!;
    const unavailable = models.find((model) => model.id === 'metadata-lost')!;
    expect(healthy.routes[0]).toMatchObject({ available: true, unavailableReason: null });
    expect(unavailable.routes[0]).toMatchObject({
      available: false,
      unavailableReason: 'provider_not_dispatchable',
    });
    expect(unavailable.contract?.context).toBeNull();
    const contact = vi.fn(async () => 'healthy response');
    await expect(
      executeGatewayPlan({
        selections: planLogicalModel(healthy, [], () => true),
        logicalModelId: healthy.id,
        signal: new AbortController().signal,
        attempt: contact,
      })
    ).resolves.toBe('healthy response');
    contact.mockClear();
    await expect(
      executeGatewayPlan({
        selections: planLogicalModel(unavailable, [], () => true),
        logicalModelId: unavailable.id,
        signal: new AbortController().signal,
        attempt: contact,
      })
    ).rejects.toMatchObject({ code: 'gateway_logical_model_unavailable', status: 503 });
    expect(contact).not.toHaveBeenCalled();
  });

  it('continues rejecting a known context bound that cannot fit its authored compaction policy', () => {
    expect(() => fixture(7_000)).toThrow(
      'Logical model context management exceeds a route limit: metadata-lost.'
    );
  });
});
