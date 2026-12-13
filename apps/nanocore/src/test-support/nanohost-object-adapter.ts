/**
 * Test-support adapter translating object-exchange calls back into the effect-shaped
 * request vocabulary that pre-sprint mock dispatches were written against.
 *
 * The object contract deliberately loses information the old carriage carried
 * (secret import bytes never enter durable spec_json, R6). The reconstruction here
 * is therefore exact for the image family and approximate for transfer and sandbox
 * families: mocks must only read fields the durable spec retains.
 */
import type { NanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';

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
 * effect-shaped handler. Every object call reaches the handler as the effect-shaped
 * request it translates to, so assertions on exact kind order stay valid across the
 * migration.
 *
 * Sandbox teardown (`bridge.close`, `sandbox.delete`) arrives after production's
 * `authorize` composition already admitted the cleanup carriage; the adapter runs
 * that authorize before the handler so ordering assertions still observe admission
 * before the effect answer.
 *
 * Unimplemented members fail loudly with their exact name; read-only observers that
 * production may consult incidentally answer empty rather than throw.
 */
export function nanoHostObjectExchangeFromEffects(
  handler: NanoHostMockEffectHandler
): NanoHostObjectExchange {
  const resultsByRequestId = new Map<string, unknown>();
  const invoke = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    const result = await handler(request);
    if (request.requestId) resultsByRequestId.set(request.requestId, result);
    return result;
  };
  const unimplemented = (name: string) => () => {
    throw new Error(`Object-exchange adapter does not implement ${name}.`);
  };
  /**
   * Production admit order (nanohost-object-exchange.ts): `authorize` gates first, then
   * `beforeDelivery` (whose optional post function runs immediately). Both rejections
   * stop the call before the Native ever sees the operation.
   */
  const gateDelivery = async (request: {
    authorize?: () => unknown;
    beforeDelivery?: () => unknown;
  }) => {
    if (request.authorize) await request.authorize();
    if (request.beforeDelivery) {
      const post = await request.beforeDelivery();
      if (typeof post === 'function') post();
    }
  };
  /**
   * Exactly-once result consumption matching the production exchange: the consumer
   * travels inside the effect-shaped request for carriage-era mock compatibility, but
   * when the mock never invokes it the adapter consumes after the handler answers.
   * Consumption failures propagate either way.
   */
  const trackConsume = (consumeResult?: (value: Readonly<Record<string, unknown>>) => unknown) => {
    let consumed = false;
    const pass = consumeResult
      ? async (value: Readonly<Record<string, unknown>>) => {
          consumed = true;
          await consumeResult(value);
        }
      : undefined;
    const settle = async (result: unknown) => {
      if (consumeResult && !consumed)
        await consumeResult(result as Readonly<Record<string, unknown>>);
    };
    return { pass, settle };
  };
  const exchange = {
    admitImageObject: unimplemented('admitImageObject'),
    admitSandboxObject: unimplemented('admitSandboxObject'),
    admitStorageObject: unimplemented('admitStorageObject'),
    admitTransferObject: unimplemented('admitTransferObject'),
    advanceDesiredWant: unimplemented('advanceDesiredWant'),
    awaitSandboxBridgeOpen: async ({
      authorize,
      incarnationId,
      signal,
    }: {
      authorize?: () => unknown;
      incarnationId: string;
      signal?: AbortSignal;
    }) => {
      if (authorize) await authorize();
      return invoke({
        input: { incarnationId, sandboxId: incarnationId },
        kind: 'bridge.open',
        ...(signal ? { signal } : {}),
      });
    },
    closeSandboxBridge: async ({
      authorize,
      incarnationId,
      signal,
    }: {
      authorize: () => unknown;
      incarnationId: string;
      signal?: AbortSignal;
    }) => {
      await authorize();
      return invoke({
        input: { incarnationId, sandboxId: incarnationId },
        kind: 'bridge.close',
        // The object surface carries no request id for bridge close; the adapter keys the
        // operation by its original object so recovery can answer without replaying.
        requestId: `bridge.close:${incarnationId}`,
        ...(signal ? { signal } : {}),
      });
    },
    createNodeDriver: unimplemented('createNodeDriver'),
    exchange: unimplemented('exchange'),
    fetchBuildInput: unimplemented('fetchBuildInput'),
    fetchTransferCollectChecks: unimplemented('fetchTransferCollectChecks'),
    fetchTransferImportBytes: unimplemented('fetchTransferImportBytes'),
    readDesiredObject: () => null,
    readDesiredSet: () => ({ objects: [], revision: 0 }),
    readImageObjectStatus: () => null,
    readSandboxObjectStatus: () => null,
    readStorageObjectStatus: () => null,
    readTransferObjectStatus: () => null,
    receiveTransferCollectCandidate: unimplemented('receiveTransferCollectCandidate'),
    receiveTransferExportBytes: unimplemented('receiveTransferExportBytes'),
    reconcileDurableDesiredObjects: async () => ({ derived: 0, forgotten: 0, withdrawn: 0 }),
    recoverImageObject: async ({ objectId }: { objectId: string }) => {
      if (!resultsByRequestId.has(objectId))
        throw new Error('NanoHost original image outcome needs evidence.');
      return resultsByRequestId.get(objectId) as Record<string, unknown>;
    },
    recoverSandboxObject: async ({
      consumeResult,
      deleteRequestId,
      incarnationId,
      operation,
    }: {
      consumeResult?: (value: Readonly<Record<string, unknown>>) => unknown;
      deleteRequestId: string;
      incarnationId?: string;
      operation: 'bridge.close' | 'sandbox.delete';
    }) => {
      // The modeled Native performed the teardown when the original object call was
      // answered; recovery returns that same durably-cached outcome without replaying.
      // Production keys recovery by the durable object; the adapter keys by the original
      // request id (sandbox.delete) with the operation/incarnation key as the bridge.close
      // fallback. The raw outcome is returned exactly once-wrapped by the production
      // boundary (nanohost-sandbox-objects.ts), never double-wrapped here.
      const fallbackKey = incarnationId ? `${operation}:${incarnationId}` : undefined;
      const key = resultsByRequestId.has(deleteRequestId)
        ? deleteRequestId
        : fallbackKey && resultsByRequestId.has(fallbackKey)
          ? fallbackKey
          : undefined;
      if (!key) throw new Error(`NanoHost original ${operation} outcome needs evidence.`);
      const cached = resultsByRequestId.get(key);
      if (consumeResult) await consumeResult(cached as Record<string, unknown>);
      return cached as Record<string, unknown>;
    },
    registerStatusConsumer: () => {},
    runImageObject: async ({
      authorize,
      beforeDelivery,
      consumeResult,
      dockerfileBody,
      objectId,
      operation,
      signal,
      spec,
    }: {
      authorize?: () => unknown;
      beforeDelivery?: () => unknown;
      consumeResult?: (value: Readonly<Record<string, unknown>>) => Promise<void>;
      dockerfileBody?: Buffer;
      objectId: string;
      operation: 'image.acquire' | 'image.build' | 'image.inspect';
      signal?: AbortSignal;
      spec: Record<string, unknown>;
    }) => {
      await gateDelivery({
        ...(authorize ? { authorize } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
      });
      const consume = trackConsume(consumeResult);
      const result = await invoke({
        input: imageInput(operation, spec, dockerfileBody),
        kind: operation,
        requestId: objectId,
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
        ...(signal ? { signal } : {}),
      });
      await consume.settle(result);
      return result;
    },
    runStorageObject: async ({
      authorize,
      beforeDelivery,
      consumeResult,
      objectId,
      operation,
      signal,
      spec,
    }: {
      authorize?: () => unknown;
      beforeDelivery?: () => unknown;
      consumeResult?: (value: Readonly<Record<string, unknown>>) => Promise<void>;
      objectId: string;
      operation: string;
      signal?: AbortSignal;
      spec: Record<string, unknown>;
    }) => {
      await gateDelivery({
        ...(authorize ? { authorize } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
      });
      const consume = trackConsume(consumeResult);
      const result = await invoke({
        input: objectInput(spec),
        kind: operation,
        requestId: objectId,
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
        ...(signal ? { signal } : {}),
      });
      await consume.settle(result);
      return result;
    },
    runTransferObject: async ({
      authorize,
      beforeDelivery,
      consumeResult,
      objectId,
      operation,
      signal,
      spec,
    }: {
      authorize?: () => unknown;
      beforeDelivery?: () => unknown;
      consumeResult?: (value: Readonly<Record<string, unknown>>) => Promise<void>;
      objectId: string;
      operation: string;
      signal?: AbortSignal;
      spec: Record<string, unknown>;
    }) => {
      await gateDelivery({
        ...(authorize ? { authorize } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
      });
      const consume = trackConsume(consumeResult);
      const result = await invoke({
        input: objectInput(spec),
        kind: operation,
        requestId: objectId,
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
        ...(signal ? { signal } : {}),
      });
      await consume.settle(result);
      return result;
    },
    startSandboxObject: async ({
      authorize,
      beforeDelivery,
      consumeResult,
      signal,
      spec,
    }: {
      authorize?: () => unknown;
      beforeDelivery?: () => unknown;
      consumeResult?: (result: Readonly<Record<string, unknown>>) => Promise<void>;
      signal?: AbortSignal;
      spec: Record<string, unknown>;
    }) => {
      await gateDelivery({
        ...(authorize ? { authorize } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
      });
      const consume = trackConsume(consumeResult);
      const createInput = (spec.createInput ?? {}) as Record<string, unknown>;
      const input: Record<string, unknown> = {
        ...createInput,
        sandboxId: spec.sandboxId,
      };
      const generation = (spec.storage as { attachmentGeneration?: number } | undefined)
        ?.attachmentGeneration;
      if (generation !== undefined) input.attachmentGeneration = generation;
      const request: {
        consumeResult?: (result: Readonly<Record<string, unknown>>) => Promise<void>;
        input: Record<string, unknown>;
        kind: string;
        requestId?: string;
        signal?: AbortSignal;
      } = { input, kind: 'sandbox.create' };
      if (consume.pass) request.consumeResult = consume.pass;
      if (typeof spec.createRequestId === 'string') request.requestId = spec.createRequestId;
      if (signal) request.signal = signal;
      const result = await invoke(request);
      await consume.settle(result);
      return result;
    },
    stopSandboxObject: async ({
      authorize,
      deleteRequestId,
      incarnationId,
      operationLabel,
      originPhysicalEpoch,
      signal,
    }: {
      authorize: () => unknown;
      deleteRequestId?: string;
      incarnationId: string;
      operationLabel?: string;
      originPhysicalEpoch?: string;
      signal?: AbortSignal;
    }) => {
      await authorize();
      // Production composes authorize to admit the real cleanup carriage before this
      // object call; the reconstructed carriage surface only mirrors what carriage-era
      // mocks read (the target physical Epoch) and its admit is already satisfied.
      const satisfiedAdmit = () => {};
      const request: {
        cleanupCarriage?: {
          admit: typeof satisfiedAdmit;
          target: { physicalEpoch?: string };
        };
        input: Record<string, unknown>;
        kind: string;
        requestId?: string;
        signal?: AbortSignal;
      } = {
        cleanupCarriage: {
          admit: satisfiedAdmit,
          target: { ...(originPhysicalEpoch ? { physicalEpoch: originPhysicalEpoch } : {}) },
        },
        input: {
          incarnationId,
          ...(originPhysicalEpoch ? { physicalEpoch: originPhysicalEpoch } : {}),
          sandboxId: incarnationId,
        },
        kind: operationLabel ?? 'sandbox.delete',
      };
      if (deleteRequestId) request.requestId = deleteRequestId;
      if (signal) request.signal = signal;
      const result = await invoke(request as unknown as NanoHostSessionEffectRequest);
      if (deleteRequestId) resultsByRequestId.set(`sandbox.delete:${incarnationId}`, result);
      return result;
    },
    upsertDesiredObject: unimplemented('upsertDesiredObject'),
    waitForImageObject: unimplemented('waitForImageObject'),
    waitForObjectStatus: unimplemented('waitForObjectStatus'),
    withdrawImageObject: async () => 0,
    withdrawSandboxObject: unimplemented('withdrawSandboxObject'),
    withdrawStorageObject: async () => 0,
    withdrawTransferObject: async () => 0,
  };
  return exchange as unknown as NanoHostObjectExchange;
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
