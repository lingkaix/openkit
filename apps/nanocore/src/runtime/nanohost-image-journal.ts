import { sha256Hex } from '@openkit/protocol/digest';
import type { HostImageBuildEgressSchema, HostImageObjectSpec } from '@openkit/worker-protocol';
import type { z } from 'zod';
import type { NanoHostObjectExchange } from './nanohost-object-exchange.js';

/** Builds a HostImageObjectSpec + optional Dockerfile bytes from raw Turn image inputs. */
export function buildTurnImageObjectInput(
  operation: 'image.acquire' | 'image.build' | 'image.inspect',
  rawInput: Readonly<Record<string, unknown>>
): {
  readonly spec: HostImageObjectSpec;
  readonly dockerfileBody?: Buffer;
} {
  if (operation === 'image.acquire') {
    const imageReference = rawInput.imageReference;
    if (typeof imageReference !== 'string' || imageReference.length === 0) {
      throw new Error('NanoHost image.acquire requires imageReference.');
    }
    return { spec: { operation: 'acquire', imageReference } };
  }
  if (operation === 'image.inspect') {
    const imageDigest = rawInput.imageDigest;
    if (typeof imageDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
      throw new Error('NanoHost image.inspect requires a valid sha256 imageDigest.');
    }
    return { spec: { operation: 'inspect', imageDigest } };
  }
  const dockerfile = rawInput.dockerfile;
  const dockerfileDigest = rawInput.dockerfileDigest;
  if (typeof dockerfile !== 'string' || typeof dockerfileDigest !== 'string') {
    throw new Error('NanoHost image.build requires dockerfile content and digest.');
  }
  const dockerfileBody = Buffer.from(dockerfile, 'utf8');
  if (`sha256:${sha256Hex(dockerfileBody)}` !== dockerfileDigest) {
    throw new Error('NanoHost image.build Dockerfile digest disagrees.');
  }
  return {
    dockerfileBody,
    spec: {
      operation: 'build',
      contextRef: String(rawInput.contextRef ?? ''),
      contextDigest: String(rawInput.contextDigest ?? ''),
      dockerfileDigest,
      dockerfileByteLength: dockerfileBody.byteLength,
      arguments: (rawInput.arguments ?? {}) as Record<string, string>,
      argumentsDigest: String(rawInput.argumentsDigest ?? ''),
      egress: (rawInput.egress ?? []) as z.infer<typeof HostImageBuildEgressSchema>[],
      layerLimit: Number(rawInput.layerLimit),
      outputLimitBytes: Number(rawInput.outputLimitBytes),
      timeLimitSeconds: Number(rawInput.timeLimitSeconds),
    },
  };
}

/** Executes one Turn-scoped image operation over the object exchange without old poll routes. */
export async function executeTurnImageObject(
  objectExchange: NanoHostObjectExchange | undefined,
  operation: 'image.acquire' | 'image.build' | 'image.inspect',
  objectId: string,
  rawInput: Readonly<Record<string, unknown>>,
  options: {
    readonly targetId?: string | undefined;
    readonly authorize?: (() => void | Promise<void>) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<Record<string, unknown>> {
  if (!objectExchange) {
    throw new Error(`NanoHost object exchange is unavailable for ${operation}.`);
  }
  const { spec, dockerfileBody } = buildTurnImageObjectInput(operation, rawInput);
  return objectExchange.runImageObject({
    objectId,
    operation,
    spec,
    ...(options.targetId ? { targetId: options.targetId } : {}),
    ...(dockerfileBody ? { dockerfileBody } : {}),
    ...(options.authorize ? { authorize: options.authorize } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
