/**
 * Test-support adapter translating object-exchange calls back into the effect-shaped
 * request vocabulary that pre-sprint mock dispatches were written against.
 *
 * The Core side is the real `createNanoHostObjectExchange` backed by the real Native
 * desired-object store (`modeled-nanohost-exchange.ts`); only the Host side is simulated
 * through the caller's effect handler.
 */
import type { NanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import { createRealBackedModeledNanoHostExchange } from './modeled-nanohost-exchange.js';

export type NanoHostMockEffectHandler = (
  request: NanoHostSessionEffectRequest
) => Promise<unknown> | unknown;

const imageInput = (
  operation: string,
  spec: Record<string, unknown>,
  dockerfileBody?: Buffer
): Record<string, unknown> => {
  const { operation: _specOperation, ...rest } = spec;
  if (operation !== 'image.build') return rest;
  return {
    ...rest,
    ...(dockerfileBody ? { dockerfile: dockerfileBody.toString('utf8') } : {}),
  };
};

const objectInput = (spec: Record<string, unknown>): Record<string, unknown> => {
  const { operation: _specOperation, ...rest } = spec;
  return rest;
};

/**
 * Builds the `objectExchange` surface of a modeled session dispatch from one
 * effect-shaped handler over the real `createNanoHostObjectExchange` and Native
 * desired-object store.
 */
export function nanoHostObjectExchangeFromEffects(
  handler: NanoHostMockEffectHandler,
  sharedLifecycle?: Parameters<typeof createRealBackedModeledNanoHostExchange>[0]['sharedLifecycle']
): NanoHostObjectExchange {
  return createRealBackedModeledNanoHostExchange({
    effect: handler,
    ...(sharedLifecycle ? { sharedLifecycle } : {}),
    buildImageEffectInput: (request) =>
      imageInput(
        request.operation,
        request.spec as unknown as Record<string, unknown>,
        request.dockerfileBody
      ),
    buildSandboxCreateEffectInput: (spec) => {
      const createInput = (spec.createInput ?? {}) as Record<string, unknown>;
      const input: Record<string, unknown> = {
        ...createInput,
        sandboxId: spec.sandboxId,
      };
      const generation = (spec.storage as { attachmentGeneration?: number } | undefined)
        ?.attachmentGeneration;
      if (generation !== undefined) input.attachmentGeneration = generation;
      return input;
    },
    buildBridgeOpenEffectRequest: (request) => ({
      input: { incarnationId: request.incarnationId, sandboxId: request.incarnationId },
      kind: 'bridge.open',
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildBridgeCloseEffectRequest: (request) => ({
      input: {
        incarnationId: request.incarnationId,
        sandboxId: request.sandboxId ?? request.incarnationId,
      },
      kind: 'bridge.close',
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildSandboxStopEffectRequest: (request) => {
      const satisfiedAdmit = () => {};
      const effectiveSandboxId = request.sandboxId ?? request.incarnationId;
      return {
        cleanupCarriage: {
          admit: satisfiedAdmit,
          target: {
            ...(request.originPhysicalEpoch ? { physicalEpoch: request.originPhysicalEpoch } : {}),
          },
        },
        input: {
          incarnationId: request.incarnationId,
          ...(request.originPhysicalEpoch ? { physicalEpoch: request.originPhysicalEpoch } : {}),
          sandboxId: effectiveSandboxId,
        },
        kind: request.operationLabel ?? 'sandbox.delete',
        ...(request.deleteRequestId ? { requestId: request.deleteRequestId } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      } as unknown as NanoHostSessionEffectRequest;
    },
    buildStorageEffectRequest: (request) => ({
      input: objectInput(request.spec as unknown as Record<string, unknown>),
      kind: request.operation,
      requestId: request.objectId,
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildTransferEffectRequest: (request, consumePass) => ({
      input: objectInput(request.spec as unknown as Record<string, unknown>),
      kind: request.operation,
      requestId: request.objectId,
      ...(consumePass ? { consumeResult: consumePass } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    }),
  });
}

/**
 * Mutates a modeled carriage-era session dispatch in place, deriving its objectExchange
 * surface from its `effect` implementation through the translation adapter, and returns it.
 * Use to wrap inline dispatch literals without restructuring them. A dispatch that already
 * carries objectExchange is returned unchanged.
 */
export function withNanoHostObjectExchange<T extends object>(dispatch: T): T {
  const record = dispatch as {
    effect?: (request: unknown) => Promise<unknown>;
    objectExchange?: unknown;
  };
  if (!record.objectExchange && typeof record.effect === 'function') {
    const effect = record.effect;
    record.objectExchange = nanoHostObjectExchangeFromEffects((request) => effect(request));
  }
  return dispatch;
}
