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
  it('sandbox.delete recovery returns the raw outcome once-wrapped at the boundary, with the consumer fed and zero replay', async () => {
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000b1';
    const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000b1';
    const proof = {
      state: 'deleted',
      proofKind: 'exact',
      incarnationId,
      sandboxId: incarnationId,
      originPhysicalEpoch: epoch,
      observingPhysicalEpoch: epoch,
    };
    const handler = vi.fn(async () => proof);
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const deleteRequestId = '2b'.repeat(32);
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId,
      originPhysicalEpoch: epoch,
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    expect(handler).toHaveBeenCalledTimes(1);

    // Recovery through the production boundary shape: the adapter returns the raw
    // outcome (outer state = deleted), and nanohost-sandbox-objects wraps it once.
    const consumed: unknown[] = [];
    const recovered = (await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'sandbox.delete',
      deleteRequestId,
      consumeResult: async (value) => {
        consumed.push(value);
      },
    } as never)) as Record<string, unknown>;
    expect(recovered.state).toBe('deleted');
    expect((recovered as { result?: unknown }).result).toBeUndefined();
    expect(consumed).toHaveLength(1);
    expect((consumed[0] as Record<string, unknown>).state).toBe('deleted');
    // Zero replay: recovery never re-invokes the handler.
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('bridge.close recovery answers the cached close outcome by operation and incarnation without replay', async () => {
    const closed = { sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000c1', state: 'closed' };
    const handler = vi.fn(async () => closed);
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000c1';
    await exchange.closeSandboxBridge({
      incarnationId,
      sandboxId: incarnationId,
      authorize: () => {},
    } as never);
    expect(handler).toHaveBeenCalledTimes(1);
    const recovered = (await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'bridge.close',
      deleteRequestId: 'unrelated-carriage-request-id',
    } as never)) as Record<string, unknown>;
    expect(recovered.state).toBe('closed');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('recovery keyed to another object refuses even when the request id matches a settled delete', async () => {
    // R3 probe matrix: S1's settled Delete is never evidence for S2, even when recovery
    // presents S1's deleteRequestId (fault-tolerance.md 32/164).
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000e1';
    const s1 = 'sbxi_01950000-0000-7000-8000-0000000000e1';
    const s2 = 'sbxi_01950000-0000-7000-8000-0000000000e2';
    const proof = {
      state: 'deleted',
      proofKind: 'exact',
      incarnationId: s1,
      sandboxId: s1,
      originPhysicalEpoch: epoch,
      observingPhysicalEpoch: epoch,
    };
    const handler = vi.fn(async () => proof);
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const deleteRequestId = '3c'.repeat(32);
    await exchange.stopSandboxObject({
      incarnationId: s1,
      sandboxId: s1,
      deleteRequestId,
      originPhysicalEpoch: epoch,
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    for (const operation of ['sandbox.delete', 'bridge.close'] as const) {
      const consumer = vi.fn();
      await expect(
        exchange.recoverSandboxObject({
          incarnationId: s2,
          sandboxId: s2,
          operation,
          deleteRequestId,
          consumeResult: consumer,
        } as never)
      ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      expect(consumer).not.toHaveBeenCalled();
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('close recovery projects the close outcome even when the delete request id is presented', async () => {
    // R3 probe matrix: with both operations settled on S1, recovering S1's Close while
    // presenting S1's deleteRequestId must answer `closed`, never the delete's `deleted`.
    const epoch = 'hepoch_01950000-0000-7000-8000-0000000000f1';
    const s1 = 'sbxi_01950000-0000-7000-8000-0000000000f1';
    const handler = vi.fn(async (request: { kind: string }) =>
      request.kind === 'bridge.close'
        ? { sandboxId: s1, state: 'closed' }
        : {
            state: 'deleted',
            proofKind: 'exact',
            incarnationId: s1,
            sandboxId: s1,
            originPhysicalEpoch: epoch,
            observingPhysicalEpoch: epoch,
          }
    );
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    const deleteRequestId = '4d'.repeat(32);
    await exchange.stopSandboxObject({
      incarnationId: s1,
      sandboxId: s1,
      deleteRequestId,
      originPhysicalEpoch: epoch,
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    await exchange.closeSandboxBridge({
      incarnationId: s1,
      sandboxId: s1,
      authorize: () => {},
    } as never);
    const recovered = (await exchange.recoverSandboxObject({
      incarnationId: s1,
      sandboxId: s1,
      operation: 'bridge.close',
      deleteRequestId,
    } as never)) as Record<string, unknown>;
    expect(recovered.state).toBe('closed');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('recovery without cached evidence refuses rather than inventing an outcome', async () => {
    const handler = vi.fn(async () => ({}));
    const exchange = nanoHostObjectExchangeFromEffects(handler);
    await expect(
      exchange.recoverSandboxObject({
        incarnationId: 'sbxi_01950000-0000-7000-8000-0000000000d1',
        sandboxId: 'sbxi_01950000-0000-7000-8000-0000000000d1',
        operation: 'sandbox.delete',
        deleteRequestId: 'never-seen',
      } as never)
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(handler).not.toHaveBeenCalled();
  });
});
