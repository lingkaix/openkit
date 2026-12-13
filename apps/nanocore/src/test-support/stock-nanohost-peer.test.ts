import { describe, expect, it, vi } from 'vitest';
import { createModeledNanoHostObjectExchange } from './stock-nanohost-peer.js';

/**
 * Modeled-peer recovery fidelity witnesses (repair A6/R3-F): recovery consumes the
 * settled outcome of the original operation as evidence and never re-enters the effect
 * handler — no new operations, no retirement hooks, no proofs synthesized from the
 * current Epoch, and no outcome served for an object or operation that never settled
 * (fault-tolerance.md 32/164, TA-4/TA-5).
 */
describe('createModeledNanoHostObjectExchange sandbox recovery', () => {
  const incarnationId = 'sbxi_01950000-0000-7000-8000-0000000000a1';
  const sandboxSpec = {
    operation: 'create' as const,
    incarnationId,
    sandboxId: incarnationId,
    leaseId: 'lease-1',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    createRequestId: 'c'.repeat(32),
    storage: { attachmentGeneration: 1 },
  };

  const createExchange = () => {
    const effect = vi.fn(async (request: { kind: string }) => {
      if (request.kind === 'sandbox.delete')
        return {
          state: 'deleted',
          proofKind: 'exact',
          incarnationId,
          sandboxId: incarnationId,
          originPhysicalEpoch: 'hepoch_test',
          observingPhysicalEpoch: 'hepoch_test',
        };
      if (request.kind === 'bridge.close') return { sandboxId: incarnationId, state: 'closed' };
      throw new Error(`unexpected effect ${request.kind}`);
    });
    return { effect, exchange: createModeledNanoHostObjectExchange({ effect }) };
  };

  it('recovery without a settled outcome refuses with zero effect invocations', async () => {
    const { effect, exchange } = createExchange();
    for (const operation of ['sandbox.delete', 'bridge.close'] as const) {
      const consumer = vi.fn();
      await expect(
        exchange.recoverSandboxObject({
          incarnationId,
          sandboxId: incarnationId,
          operation,
          deleteRequestId: 'd'.repeat(32),
          consumeResult: consumer,
        } as never)
      ).rejects.toMatchObject({ code: 'recovery_required' });
      expect(consumer).not.toHaveBeenCalled();
    }
    expect(effect).not.toHaveBeenCalled();
  });

  it('recovery with a settled outcome consumes it with the effect count unchanged', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(32),
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    expect(effect).toHaveBeenCalledTimes(1);
    const consumed: unknown[] = [];
    const recovered = (await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'sandbox.delete',
      deleteRequestId: 'd'.repeat(32),
      consumeResult: async (value: Readonly<Record<string, unknown>>) => {
        consumed.push(value);
      },
    } as never)) as Record<string, unknown>;
    expect(recovered.state).toBe('deleted');
    expect((recovered as { result?: unknown }).result).toBeUndefined();
    expect(consumed).toHaveLength(1);
    // Zero replay: recovery never re-enters the effect handler.
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('close recovery answers the close outcome, never the delete outcome of the same object', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(32),
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    await exchange.closeSandboxBridge({
      incarnationId,
      sandboxId: incarnationId,
      authorize: () => {},
    } as never);
    const recovered = (await exchange.recoverSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      operation: 'bridge.close',
      deleteRequestId: 'd'.repeat(32),
    } as never)) as Record<string, unknown>;
    expect(recovered.state).toBe('closed');
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it('an outcome settled on one object is never evidence for another', async () => {
    const { effect, exchange } = createExchange();
    await exchange.stopSandboxObject({
      incarnationId,
      sandboxId: incarnationId,
      deleteRequestId: 'd'.repeat(32),
      operationLabel: 'sandbox.delete',
      authorize: () => {},
    } as never);
    const other = 'sbxi_01950000-0000-7000-8000-0000000000a2';
    const consumer = vi.fn();
    await expect(
      exchange.recoverSandboxObject({
        incarnationId: other,
        sandboxId: other,
        operation: 'sandbox.delete',
        deleteRequestId: 'd'.repeat(32),
        consumeResult: consumer,
      } as never)
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(consumer).not.toHaveBeenCalled();
    expect(effect).toHaveBeenCalledTimes(1);
  });
});
