import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect } from 'vitest';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { WorkerStoragePlacementRecordSchema } from '../runtime/worker-storage-binding-records.js';

/** The external Login fixture peer attests its provider scope on the admitted physical connection. */
export function factoryLoginProviderReadiness(physicalEpoch: string | null): Buffer {
  return Buffer.from(
    JSON.stringify({
      physicalEpoch,
      providerGatewayRef: `sha256:${'a'.repeat(64)}`,
      providerWorkspace: 'factory-login',
      providerMappingVersion: 1,
      createPrincipalRef: `sha256:${'b'.repeat(64)}`,
    })
  );
}

/** Outside Host state for one retained Volume. */
export type ModeledRetainedVolume = {
  readonly generation: number;
  readonly scopeDigest: string;
  readonly layoutDigest: string;
  readonly targets: readonly Readonly<Record<string, unknown>>[];
  readonly bytes: Buffer;
  attachment: { readonly generation: number; readonly sandboxId: string } | null;
};

/** Lets the peer reply to a Create or release inspection only after authenticated transport admission. */
export function installFactoryLoginCreatePeer(
  dispatch: NanoHostSessionDispatch,
  readPhysical: () => object,
  enqueue: (request: NanoHostSessionEffectRequest) => Promise<unknown>,
  volumes?: Map<string, ModeledRetainedVolume>,
  observations?: {
    beforeInspection?: () => Promise<void>;
    beforePurgePoll?: ((storageRef: string) => void) | undefined;
    dropPurgeResult?: (storageRef: string) => boolean;
    afterCreatePoll?: (
      request: NanoHostSessionEffectRequest,
      placement: ReturnType<typeof WorkerStoragePlacementRecordSchema.parse>
    ) => Promise<void>;
  }
): void {
  const modeledEffect = dispatch.effect.bind(dispatch);
  dispatch.effect = async (requestOrConnection: object, carried?: NanoHostSessionEffectRequest) => {
    const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
    const kind = request.kind;
    const physical = readPhysical();
    if (
      kind !== 'sandbox.create' &&
      !(volumes && (kind === 'storage.inspect' || kind === 'storage.purge'))
    ) {
      const result = await (carried
        ? modeledEffect(requestOrConnection, carried)
        : modeledEffect(request));
      if (kind === 'sandbox.delete' && volumes)
        for (const volume of volumes.values())
          if (volume.attachment?.sandboxId === request.input.sandboxId) volume.attachment = null;
      return result;
    }

    const pending = enqueue(request);
    if (kind === 'storage.purge') observations?.beforePurgePoll?.(String(request.input.storageRef));
    let polling = true;
    const command = await Promise.race([
      pending.then(() => {
        throw new Error(`${kind} settled without an authenticated poll.`);
      }),
      (async () => {
        while (polling) {
          request.signal?.throwIfAborted();
          const command = await dispatch.poll(physical, kind);
          if (command) return command;
          await nextTurn();
        }
        throw new Error(`${kind} poll stopped without a command.`);
      })(),
    ]).finally(() => {
      polling = false;
    });
    if (kind !== 'sandbox.create') {
      const storageRef = String(command.storageRef);
      const volume = volumes!.get(storageRef);
      if (kind === 'storage.purge') {
        expect(volume?.generation, 'Host purge uses the original writer generation').toBe(
          command.attachmentGeneration
        );
        expect(volume?.attachment).toBeNull();
        volumes!.delete(storageRef);
        if (observations?.dropPurgeResult?.(storageRef)) {
          dispatch.close?.();
          return pending;
        }
        await dispatch.result(physical, kind, {
          requestId: command.requestId,
          storageRef,
          state: 'purged',
        });
      } else {
        const {
          attachment = null,
          scopeDigest = null,
          layoutDigest = null,
          targets = [],
        } = volume ?? {};
        const state = !volume
          ? 'missing'
          : volume.generation !== command.attachmentGeneration
            ? 'conflicted'
            : targets.some(({ initialized }) => !initialized)
              ? 'incomplete'
              : attachment
                ? 'attached'
                : 'available';
        await observations?.beforeInspection?.();
        await dispatch.result(physical, kind, {
          requestId: command.requestId,
          storageRef,
          state,
          attachment,
          scopeDigest,
          layoutDigest,
          targets,
          capacity: { availableBytes: 65_536, totalBytes: 131_072 },
        });
      }
      return pending;
    }
    const original = WorkerStoragePlacementRecordSchema.parse(command.placement);
    await observations?.afterCreatePoll?.(request, original);
    const storage = command.storage as {
      readonly storageRef: string;
      readonly attachmentGeneration: number;
      readonly scopeDigest: string;
      readonly layoutDigest: string;
      readonly targets: readonly Readonly<Record<string, unknown>>[];
    };
    const targets = storage.targets.map((target) => ({ ...target, initialized: true }));
    if (volumes) {
      const prior = volumes.get(storage.storageRef);
      if (prior) {
        expect(prior.attachment).toBeNull();
        expect(storage.attachmentGeneration).toBe(prior.generation + 1);
      }
      volumes.set(storage.storageRef, {
        generation: storage.attachmentGeneration,
        scopeDigest: storage.scopeDigest,
        layoutDigest: storage.layoutDigest,
        targets,
        bytes: prior?.bytes ?? Buffer.from(`retained:${storage.storageRef}`),
        attachment: {
          generation: storage.attachmentGeneration,
          sandboxId: original.providerAddress,
        },
      });
    }
    expect(original.createOperationId).toBe(command.requestId);
    expect(original.providerNativeId).toBeNull();
    await dispatch.result(physical, 'sandbox.create', {
      requestId: command.requestId,
      sandboxId: original.providerAddress,
      providerNativeId: `factory-login-${original.providerAddress}`,
      state: original.providerAddress,
      storage: { ...storage, targets },
    });
    return pending;
  };
}
