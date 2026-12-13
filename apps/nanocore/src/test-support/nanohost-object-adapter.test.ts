import { describe, expect, it, vi } from 'vitest';
import { nanoHostObjectExchangeFromEffects } from './nanohost-object-adapter.js';

/**
 * Adapter fidelity witnesses (repair A2/A3): the adapter must run the authorize,
 * beforeDelivery and consumeResult callbacks the way the production exchange does —
 * gates reject before the operation ever reaches the Native handler, consumption
 * failures propagate — and Sandbox recovery must answer the single-wrapped raw
 * outcome without replaying the operation.
 */
describe('nanoHostObjectExchangeFromEffects callback fidelity', () => {
  const exportSpec = {
    operation: 'export' as const,
    incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000a1',
    sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000a1',
    slot: 'output',
    relativePath: 'report.md',
    presence: 'optional' as const,
    purpose: 'artifact-submission' as const,
    maxByteLength: 1024,
  };

  it('an authorize rejection on image.inspect stops before the handler', async () => {
    const handler = vi.fn(async () => ({ state: 'inspected' }));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const refusal = new Error('grant revoked before inspect');
    await expect(
      exchange.runImageObject({
        objectId: 'a'.repeat(64),
        operation: 'image.inspect',
        spec: { operation: 'inspect', imageDigest: `sha256:${'b'.repeat(64)}` },
        authorize: async () => {
          throw refusal;
        },
      } as never)
    ).rejects.toBe(refusal);
    expect(handler).not.toHaveBeenCalled();
  });

  it('an authorize rejection on sandbox.create stops before the handler', async () => {
    const handler = vi.fn(async () => ({ state: 'created' }));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const refusal = new Error('grant revoked before create');
    await expect(
      exchange.startSandboxObject({
        spec: {
          operation: 'create',
          incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000a2',
          sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000a2',
          createRequestId: 'c'.repeat(64),
        },
        authorize: async () => {
          throw refusal;
        },
      } as never)
    ).rejects.toBe(refusal);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a beforeDelivery rejection on reference.import stops before the handler', async () => {
    const handler = vi.fn(async () => ({ state: 'imported' }));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const refusal = new Error('delivery allowance ended');
    await expect(
      exchange.runTransferObject({
        objectId: 'd'.repeat(64),
        operation: 'reference.import',
        spec: {
          operation: 'import',
          incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000a3',
          sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000a3',
          attachmentGeneration: 1,
          slot: 'runtime-credential',
          relativePath: 'openai.json',
          entryKind: 'file',
          executable: false,
          byteLength: 4,
          credentialSlot: true,
          hasProviderBinding: false,
        },
        beforeDelivery: async () => {
          throw refusal;
        },
      } as never)
    ).rejects.toBe(refusal);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a consumeResult rejection propagates after the handler answers', async () => {
    const handler = vi.fn(async () => ({ state: 'imported' }));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const refusal = new Error('consumption failed');
    await expect(
      exchange.runTransferObject({
        objectId: 'e'.repeat(64),
        operation: 'reference.import',
        spec: {
          operation: 'import',
          incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000a4',
          sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000a4',
          attachmentGeneration: 1,
          slot: 'references',
          relativePath: 'ref.txt',
          entryKind: 'file',
          executable: false,
          byteLength: 4,
          credentialSlot: false,
          hasProviderBinding: false,
        },
        consumeResult: async () => {
          throw refusal;
        },
      } as never)
    ).rejects.toBe(refusal);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('consumeResult is invoked exactly once with the handler result when the mock does not consume', async () => {
    const handler = vi.fn(async () => ({ state: 'exported', path: 'report.md' }));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const consumed: unknown[] = [];
    const result = await exchange.runTransferObject({
      objectId: 'f'.repeat(64),
      operation: 'file.export',
      spec: exportSpec,
      consumeResult: async (value) => {
        consumed.push(value);
      },
    } as never);
    expect(result).toMatchObject({ state: 'exported' });
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({ state: 'exported' });
  });

  it('a mock invoking consumeResult itself is not double-consumed', async () => {
    const handler = vi.fn(
      async (request: {
        consumeResult?: (value: Readonly<Record<string, unknown>>) => Promise<void>;
      }) => {
        const result = { state: 'exported' };
        await request.consumeResult?.(result);
        return result;
      }
    );
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const consumed: unknown[] = [];
    await exchange.runTransferObject({
      objectId: '1a'.repeat(32),
      operation: 'file.export',
      spec: exportSpec,
      consumeResult: async (value) => {
        consumed.push(value);
      },
    } as never);
    expect(consumed).toHaveLength(1);
  });
});
