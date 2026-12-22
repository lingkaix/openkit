import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  PresentReleaseIdentity,
  ReleaseBuildIdentity,
  WorkerEnvironmentCandidateRef,
} from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
} from '@openkit/config-schema';
import { type ActorRef, SandboxIncarnationIdSchema } from '@openkit/protocol';
import type { HostImageObjectSpec } from '@openkit/worker-protocol';
import {
  canonicalNativeEnvironment,
  NativeEnvironmentValuesSchema,
} from '@openkit/worker-protocol';
import { commandInputHash } from '../storage/control-store-input.js';
import { WorkerEnvironmentOperationError } from '../worker-environments/worker-environment-operations.js';
import {
  workerEnvironmentEffectRequestId as effectRequestId,
  NanoHostEffectNotEnqueuedError,
} from './nanohost-effect-identity.js';
import type { NanoHostObjectExchange } from './nanohost-object-exchange.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-sandbox-policy-schema.js';
import type { WorkerStorageBinding, WorkerStorageLayout } from './worker-storage-bindings.js';
import { workerStorageLayoutDigest } from './worker-storage-bindings.js';

/** Projects descriptive image release metadata without enforcing exact git-commit coupling (RG-B7). */
function projectWorkerReleaseIdentity(value: unknown): PresentReleaseIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sourceCommit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(record.sourceCommit) ||
    (record.releaseTag !== null &&
      (typeof record.releaseTag !== 'string' || record.releaseTag.length > 4000))
  ) {
    return null;
  }
  return { sourceCommit: record.sourceCommit, releaseTag: record.releaseTag };
}

type HostStorageRunRequest = Parameters<NanoHostObjectExchange['runStorageObject']>[0];

/** Exact prepared image fact returned by the existing NanoHost image owner. */
export interface PreparedWorkerEnvironmentImage {
  /** Immutable inspection only; unknown remains unadmitted until the Core release check. */
  readonly releaseIdentity?: PresentReleaseIdentity | null;
  /** Unadmitted values remain transient until exact activation confirmation. */
  readonly environmentDefaults?: {
    readonly defaultsDigest: string;
    readonly values: Record<string, string>;
  };
  readonly imageDigest: string;
  readonly layout: WorkerStorageLayout;
  readonly layoutDigest: string;
}

/** Authenticated erasure acknowledgement or verified tombstone bound to the exact Volume and intent. */
export interface VolumeErasureProof {
  readonly kind: 'storage_purge_ack' | 'erasure_tombstone';
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  readonly deleteRequestId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly observedAt: string;
  readonly objectId?: string | undefined;
  readonly attempt?: number | undefined;
}

/** Internal host-observed retained-storage status used for Core verification and projection. */
export interface WorkerEnvironmentStorageInspection {
  readonly attachment: {
    readonly generation: number;
    readonly sandboxId: string;
  } | null;
  readonly layoutDigest: string | null;
  readonly capacity: {
    readonly availableBytes: number;
    readonly totalBytes: number;
  };
  readonly scopeDigest: string | null;
  readonly state:
    | 'missing'
    | 'initializing'
    | 'available'
    | 'attached'
    | 'incomplete'
    | 'unknown'
    | 'conflicted';
  readonly storageRef: string;
  readonly targets: readonly {
    readonly initialized: boolean;
    readonly target: string;
    readonly volumeRef: string;
  }[];
  /** Optional authenticated erasure acknowledgement or verified tombstone; mere absence carries none. */
  readonly erasureProof?: VolumeErasureProof | null | undefined;
}

/** Admitted read-only inspection of one exact Core storage association. */
export type WorkerStorageInspector = (input: {
  readonly authorize: () => boolean | Promise<boolean>;
  readonly binding: Pick<
    WorkerStorageBinding,
    'storageRef' | 'attachmentGeneration' | 'scopeDigest' | 'layoutDigest'
  >;
  readonly commandRequestId: string;
  readonly retirementInspection?: HostStorageRunRequest['retirementInspection'];
  readonly volumeTarget?: NonNullable<HostStorageRunRequest['volumeTarget']>;
  readonly signal?: AbortSignal;
}) => Promise<WorkerEnvironmentStorageInspection>;

/** Existing fixed NanoHost effects exposed to the bounded environment operation owner. */
export interface WorkerEnvironmentRuntimeEffects {
  /** Acquires/builds and inspects one exact authored image without mounting or draining work. */
  prepareImage(input: {
    /** Actual initiating actor, supplied by the authenticated caller. */
    readonly actor: Readonly<ActorRef>;
    /** Canonical publication Turn id, never inferred from an input hash or trace. */
    readonly workId: string;
    readonly authorize: () => boolean | Promise<boolean>;
    readonly candidate: WorkerEnvironmentCandidateRef;
    readonly image: AgentEnvironmentPackage['runtime']['image'];
  }): Promise<PreparedWorkerEnvironmentImage>;
  /** Re-inspects a confirmed image without acquisition, building or mutable-reference resolution. */
  inspectImage(input: {
    readonly authorize: () => boolean | Promise<boolean>;
    readonly imageDigest: string;
    readonly requestId: string;
  }): Promise<PreparedWorkerEnvironmentImage>;
  /** Awaits one already-dispatched image result after restart without replay authority. */
  recoverImageEffect(input: {
    readonly candidate: WorkerEnvironmentCandidateRef;
    readonly image: AgentEnvironmentPackage['runtime']['image'];
    readonly operation: 'image.acquire' | 'image.build';
  }): Promise<unknown>;
  readonly inspectStorage: WorkerStorageInspector;
  /** Reads an already-committed original `storage.purge` acknowledgement without dispatching a second purge. */
  lookupPurgeReceipt?(input: {
    readonly binding: WorkerStorageBinding;
    readonly deleteRequestId: string;
    readonly volumeTarget: NonNullable<HostStorageRunRequest['volumeTarget']>;
  }): Promise<{
    readonly state: 'purged';
    readonly storageRef: string;
    readonly erasureProof: VolumeErasureProof;
  } | null>;
  /** Purges one already-marked exact Core association. */
  purgeStorage(input: {
    readonly authorize: () => boolean | Promise<boolean>;
    readonly binding: WorkerStorageBinding;
    readonly commandRequestId: string;
    readonly volumeTarget?: NonNullable<HostStorageRunRequest['volumeTarget']>;
    readonly deadline?: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly state: 'purged' | 'retained' | 'unknown';
    readonly storageRef: string;
    readonly erasureProof?: VolumeErasureProof | null | undefined;
  }>;
}

/** Creates the narrow environment-operation adapter over the existing NanoHost object exchange. */
export function createWorkerEnvironmentRuntimeEffects(
  dispatch: { readonly objectExchange?: NanoHostObjectExchange | undefined },
  _releaseIdentity?: ReleaseBuildIdentity
): BoundWorkerEnvironmentEffects {
  const effects: BoundWorkerEnvironmentEffects = {
    async prepareImage(input) {
      const assertImage = deliveryAuthority(input.authorize);
      await assertImage();
      const image = input.image;
      const preparationId = workerEnvironmentPreparationIdentity(input.candidate, image);
      const objectExchange = dispatch.objectExchange;
      try {
        if (!objectExchange) {
          throw new NanoHostEffectNotEnqueuedError(
            image.kind === 'reference' ? 'image.acquire' : 'image.build',
            effectRequestId(
              preparationId,
              image.kind === 'reference' ? 'image.acquire' : 'image.build'
            ),
            'NanoHost object exchange is unavailable.'
          );
        }
        const localImageDigest =
          image.kind === 'reference' &&
          image.pullPolicy === 'never' &&
          /^sha256:[0-9a-f]{64}$/.test(image.ref)
            ? image.ref
            : null;
        let imageDigest: string;
        if (image.kind === 'reference') {
          await assertImage();
          imageDigest = requireDigest(
            await objectExchange.runImageObject({
              objectId: effectRequestId(preparationId, 'image.acquire'),
              operation: 'image.acquire',
              spec: { operation: 'acquire', imageReference: image.ref },
              settlementMeta: {
                operation: 'image.acquire',
                ...imageSettlementIdentity(input.candidate, image),
              },
            })
          );
          if (localImageDigest !== null && imageDigest !== localImageDigest) {
            throw new Error('NanoHost local image acquisition returned a different digest.');
          }
        } else {
          if (
            image.contextRef !== EMPTY_BUILD_CONTEXT_REF ||
            image.contextDigest !== EMPTY_BUILD_CONTEXT_DIGEST
          ) {
            throw new Error('NanoHost image build requires the exact V1 empty build-context pair.');
          }
          const dockerfileBody = Buffer.from(image.input.content, 'utf8');
          const buildSpec: HostImageObjectSpec = {
            operation: 'build',
            arguments: image.arguments,
            argumentsDigest: image.argumentsDigest,
            contextDigest: image.contextDigest,
            contextRef: image.contextRef,
            dockerfileDigest: image.input.digest,
            dockerfileByteLength: dockerfileBody.byteLength,
            egress: image.egress,
            layerLimit: image.layerLimit,
            outputLimitBytes: image.outputLimitBytes,
            timeLimitSeconds: image.timeLimitSeconds,
          };
          await assertImage();
          imageDigest = requireDigest(
            await objectExchange.runImageObject({
              objectId: effectRequestId(preparationId, 'image.build'),
              operation: 'image.build',
              spec: buildSpec,
              dockerfileBody,
              settlementMeta: {
                operation: 'image.build',
                ...imageSettlementIdentity(input.candidate, image),
              },
            })
          );
        }
        await assertImage();
        const inspection = parseNanoHostImageInspection(
          await objectExchange.runImageObject({
            objectId: effectRequestId(preparationId, 'image.inspect'),
            operation: 'image.inspect',
            spec: { operation: 'inspect', imageDigest },
          })
        );
        if (inspection.imageDigest !== imageDigest) {
          throw new Error('NanoHost image inspection returned a different digest.');
        }
        return inspection;
      } catch (error) {
        if (
          error instanceof NanoHostEffectNotEnqueuedError &&
          ['image.acquire', 'image.build', 'image.inspect'].includes(error.operation) &&
          error.requestId ===
            effectRequestId(
              preparationId,
              error.operation as 'image.acquire' | 'image.build' | 'image.inspect'
            )
        ) {
          // Only exact non-enqueue proof permits a prompt refusal, never uncertain delivery.
          throw new WorkerEnvironmentOperationError(
            'unavailable',
            'Worker image preparation is unavailable before transport admission.',
            { cause: error }
          );
        }
        throw error;
      }
    },

    async inspectImage(input) {
      await deliveryAuthority(input.authorize)();
      const imageDigest = requiredDigest(input.imageDigest, 'image');
      if (!dispatch.objectExchange) {
        throw new NanoHostEffectNotEnqueuedError(
          'image.inspect',
          effectRequestId(input.requestId, 'image.inspect'),
          'NanoHost object exchange is unavailable.'
        );
      }
      const inspection = parseNanoHostImageInspection(
        await dispatch.objectExchange.runImageObject({
          objectId: effectRequestId(input.requestId, 'image.inspect'),
          operation: 'image.inspect',
          spec: { operation: 'inspect', imageDigest },
        })
      );
      if (inspection.imageDigest !== imageDigest)
        throw new Error('NanoHost image inspection returned a different digest.');
      return inspection;
    },

    async recoverImageEffect(input) {
      if (!dispatch.objectExchange) {
        throw new Error('NanoHost image object recovery is unavailable.');
      }
      const preparationId = workerEnvironmentPreparationIdentity(input.candidate, input.image);
      return dispatch.objectExchange.recoverImageObject({
        objectId: effectRequestId(preparationId, input.operation),
        operation: input.operation,
        settlementMeta: {
          operation: input.operation,
          ...imageSettlementIdentity(input.candidate, input.image),
        },
      });
    },

    async inspectStorage(input) {
      const assertInspection = deliveryAuthority(input.authorize);
      const check = assertInspection();
      if (check) await check;
      const requestId = effectRequestId(input.commandRequestId, 'storage.inspect');
      if (!dispatch.objectExchange) {
        throw new NanoHostEffectNotEnqueuedError(
          'storage.inspect',
          requestId,
          'NanoHost object exchange is unavailable.'
        );
      }
      const result = requireStorageInspection(
        await dispatch.objectExchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: requestId,
          beforeDelivery: () => assertInspection,
          spec: {
            operation: 'inspect',
            attachmentGeneration: input.binding.attachmentGeneration,
            storageRef: input.binding.storageRef,
          },
          ...(input.retirementInspection
            ? { retirementInspection: input.retirementInspection }
            : {}),
          ...(input.volumeTarget ? { volumeTarget: input.volumeTarget } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
      );
      if (result.storageRef !== input.binding.storageRef) {
        throw new Error('NanoHost storage inspection returned a different association.');
      }
      if (
        result.state !== 'missing' &&
        (result.scopeDigest !== input.binding.scopeDigest ||
          result.layoutDigest !== input.binding.layoutDigest)
      ) {
        return { ...result, state: 'conflicted' };
      }
      return result;
    },

    async lookupPurgeReceipt(input) {
      if (!dispatch.objectExchange) return null;
      const objectId = effectRequestId(input.deleteRequestId, 'storage.purge');
      const proof = await dispatch.objectExchange.readStoragePurgeProof(
        objectId,
        input.volumeTarget.targetId
      );
      if (
        !proof ||
        proof.objectId !== objectId ||
        proof.storageRef !== input.binding.storageRef ||
        proof.attachmentGeneration !== input.binding.attachmentGeneration ||
        proof.physicalEpoch !== input.volumeTarget.physicalEpoch ||
        proof.receiptStoreId !== input.volumeTarget.hostStoreId
      ) {
        return null;
      }
      return {
        state: 'purged',
        storageRef: proof.storageRef,
        erasureProof: {
          kind: proof.kind,
          storageRef: proof.storageRef,
          attachmentGeneration: proof.attachmentGeneration,
          deleteRequestId: input.deleteRequestId,
          physicalEpoch: proof.physicalEpoch,
          receiptStoreId: proof.receiptStoreId,
          observedAt: proof.observedAt,
          objectId: proof.objectId,
          attempt: proof.attempt,
        },
      };
    },

    async purgeStorage(input) {
      const assertPurge = deliveryAuthority(input.authorize);
      const check = assertPurge();
      if (check) await check;
      if (input.binding.state !== 'purge-pending') {
        throw new Error('Worker storage is not reserved for purge.');
      }
      const kind = 'storage.purge';
      const requestId = effectRequestId(input.commandRequestId, kind);
      let reply: unknown;
      try {
        if (!dispatch.objectExchange) {
          throw new NanoHostEffectNotEnqueuedError(
            kind,
            requestId,
            'NanoHost object exchange is unavailable.'
          );
        }
        reply = await dispatch.objectExchange.runStorageObject({
          operation: kind,
          objectId: requestId,
          beforeDelivery: () => assertPurge,
          spec: {
            operation: 'purge',
            attachmentGeneration: input.binding.attachmentGeneration,
            storageRef: input.binding.storageRef,
          },
          ...(input.volumeTarget ? { volumeTarget: input.volumeTarget } : {}),
          ...(input.deadline === undefined ? {} : { deliveryDeadlineUnixMs: input.deadline }),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        if (
          !input.volumeTarget &&
          error instanceof NanoHostEffectNotEnqueuedError &&
          error.operation === kind &&
          error.requestId === requestId
        ) {
          // The exact command never entered the queue. Retain the original storage.
          return { state: 'retained', storageRef: input.binding.storageRef };
        }
        throw error;
      }
      const result = requirePurgeResult(reply, {
        commandRequestId: input.commandRequestId,
        objectId: requestId,
      });
      if (result.storageRef !== input.binding.storageRef) {
        throw new Error('NanoHost storage purge returned a different association.');
      }
      return result;
    },
    settleDeletedWorkspaceVolume: (input) => settleDeletedWorkspaceVolume({ ...input, effects }),
  };
  return effects;
}

type BoundWorkerEnvironmentEffects = WorkerEnvironmentRuntimeEffects & {
  settleDeletedWorkspaceVolume(
    input: Omit<Parameters<typeof settleDeletedWorkspaceVolume>[0], 'effects'>
  ): Promise<boolean>;
};

type VolumeEraseTarget = Omit<
  NonNullable<HostStorageRunRequest['volumeTarget']>,
  'physicalEpoch' | 'hostStoreId'
> & {
  readonly physicalEpoch: string | null;
  readonly receiptStoreId: string | null;
  readonly ready: boolean;
  readonly predecessorFenced: boolean;
  readonly fenced?: true | undefined;
};

type VolumeErasure =
  | {
      readonly outcome: 'purged';
      readonly erasureProof: VolumeErasureProof;
      readonly hostProof: {
        readonly hostStoreId: string;
        readonly attachmentGeneration: number;
        readonly physicalEpoch: string;
        readonly connectionGeneration: number;
      };
    }
  | {
      readonly outcome: 'unknown';
      readonly lossReason: 'store-unpinned' | 'store-mismatch' | 'unresolved-cleanup';
    };

/** Continues only a V5 effect whose Workspace and Volume are named by the original W8 receipt. */
async function settleDeletedWorkspaceVolume(input: {
  readonly workspaceId: string;
  readonly storageRef: string;
  readonly effects: Pick<WorkerEnvironmentRuntimeEffects, 'purgeStorage' | 'lookupPurgeReceipt'>;
  readonly readEvidence: () => Promise<{
    readonly binding: WorkerStorageBinding | null;
    readonly target: VolumeEraseTarget | null;
  }>;
  readonly settle: (binding: WorkerStorageBinding, result: VolumeErasure) => Promise<unknown>;
}): Promise<boolean> {
  const { binding, target } = await input.readEvidence();
  if (
    !binding ||
    binding.workspaceId !== input.workspaceId ||
    binding.storageRef !== input.storageRef
  )
    throw new Error('W8 Volume identity is unavailable.');
  if (binding.state === 'purged' || binding.state === 'unknown') return true;
  if (binding.state !== 'purge-pending') return false;
  const lose = async (lossReason: Extract<VolumeErasure, { outcome: 'unknown' }>['lossReason']) => {
    await input.settle(binding, { outcome: 'unknown', lossReason });
    return true;
  };
  if (!binding.hostStoreId) return lose('store-unpinned');
  const deadline = Date.parse(binding.deleteDeadlineAt ?? '');
  if (!binding.deleteRequestId || !Number.isFinite(deadline)) return lose('unresolved-cleanup');
  if (target?.fenced) return lose('unresolved-cleanup');
  if (target?.receiptStoreId && target.receiptStoreId !== binding.hostStoreId)
    return lose('store-mismatch');
  if (deadline <= Date.now()) {
    if (
      target?.ready &&
      target.predecessorFenced &&
      target.physicalEpoch &&
      target.receiptStoreId === binding.hostStoreId &&
      target.deploymentId === binding.deploymentId &&
      target.targetId === binding.runtimeTargetId &&
      input.effects.lookupPurgeReceipt
    ) {
      const prior = await input.effects
        .lookupPurgeReceipt({
          binding,
          deleteRequestId: binding.deleteRequestId,
          volumeTarget: {
            ...target,
            physicalEpoch: target.physicalEpoch,
            hostStoreId: binding.hostStoreId,
          },
        })
        .catch(() => null);
      if (
        prior &&
        prior.state === 'purged' &&
        prior.storageRef === binding.storageRef &&
        prior.erasureProof.storageRef === binding.storageRef &&
        prior.erasureProof.attachmentGeneration === binding.attachmentGeneration &&
        prior.erasureProof.deleteRequestId === binding.deleteRequestId &&
        prior.erasureProof.physicalEpoch === target.physicalEpoch &&
        prior.erasureProof.receiptStoreId === binding.hostStoreId &&
        Number.isFinite(Date.parse(prior.erasureProof.observedAt)) &&
        Date.parse(prior.erasureProof.observedAt) <= deadline
      ) {
        await input.settle(binding, {
          outcome: 'purged',
          erasureProof: prior.erasureProof,
          hostProof: {
            hostStoreId: binding.hostStoreId,
            attachmentGeneration: binding.attachmentGeneration,
            physicalEpoch: target.physicalEpoch,
            connectionGeneration: target.connectionGeneration,
          },
        });
        return true;
      }
    }
    return lose('unresolved-cleanup');
  }
  if (
    !target?.ready ||
    !target.predecessorFenced ||
    !target.physicalEpoch ||
    !target.receiptStoreId
  )
    return false;
  if (target.deploymentId !== binding.deploymentId || target.targetId !== binding.runtimeTargetId)
    return lose('store-mismatch');
  const volumeTarget = {
    ...target,
    physicalEpoch: target.physicalEpoch,
    hostStoreId: binding.hostStoreId,
  };
  const authorize = async () => {
    const { binding: current, target: host } = await input.readEvidence();
    return (
      !!current &&
      current.workspaceId === input.workspaceId &&
      current.runtimeTargetId === target.targetId &&
      current.deploymentId === target.deploymentId &&
      current.state === 'purge-pending' &&
      current.revision === binding.revision &&
      current.deleteRequestId === binding.deleteRequestId &&
      current.hostStoreId === binding.hostStoreId &&
      current.attachmentGeneration === binding.attachmentGeneration &&
      !!host?.ready &&
      host.targetId === target.targetId &&
      host.deploymentId === target.deploymentId &&
      host.predecessorFenced &&
      host.connectionGeneration === target.connectionGeneration &&
      host.physicalEpoch === target.physicalEpoch &&
      host.receiptStoreId === binding.hostStoreId &&
      Date.now() < deadline
    );
  };
  let result: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['purgeStorage']>>;
  try {
    result = await input.effects.purgeStorage({
      authorize,
      binding,
      volumeTarget,
      deadline: Math.min(deadline, Date.now() + 10_000),
      commandRequestId: binding.deleteRequestId,
    });
  } catch (error) {
    // No successor delivery is adopted. A later attempt uses the same request on the pinned store;
    // its exact detached-association tomb is idempotent. Wait or settle the original deadline.
    if (Date.now() >= deadline) return lose('unresolved-cleanup');
    if (
      error instanceof NanoHostEffectNotEnqueuedError ||
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
      !(await authorize())
    )
      return false;
    throw error;
  }
  if (!(await authorize())) return false;
  if (
    result.storageRef !== binding.storageRef ||
    result.state !== 'purged' ||
    !result.erasureProof ||
    (result.erasureProof.kind !== 'storage_purge_ack' &&
      result.erasureProof.kind !== 'erasure_tombstone') ||
    result.erasureProof.storageRef !== binding.storageRef ||
    result.erasureProof.attachmentGeneration !== binding.attachmentGeneration ||
    result.erasureProof.deleteRequestId !== binding.deleteRequestId ||
    result.erasureProof.physicalEpoch !== volumeTarget.physicalEpoch ||
    result.erasureProof.receiptStoreId !== binding.hostStoreId ||
    !Number.isFinite(Date.parse(result.erasureProof.observedAt)) ||
    Date.parse(result.erasureProof.observedAt) > deadline
  )
    return lose('unresolved-cleanup');
  await input.settle(binding, {
    outcome: 'purged',
    erasureProof: result.erasureProof,
    hostProof: {
      hostStoreId: binding.hostStoreId,
      attachmentGeneration: binding.attachmentGeneration,
      physicalEpoch: volumeTarget.physicalEpoch,
      connectionGeneration: volumeTarget.connectionGeneration,
    },
  });
  return true;
}

/** Derives the exact preparation identity from immutable authored Artifact and image input. */
export function workerEnvironmentPreparationIdentity(
  candidate: WorkerEnvironmentCandidateRef,
  image: AgentEnvironmentPackage['runtime']['image']
): string {
  if (
    !candidate.artifactId ||
    !Number.isSafeInteger(candidate.artifactVersion) ||
    candidate.artifactVersion !== 1 ||
    !/^sha256:[0-9a-f]{64}$/.test(candidate.contentDigest)
  ) {
    throw new Error('Worker environment candidate lineage is invalid.');
  }
  return commandInputHash({ candidate, image }).slice('sha256:'.length);
}

/** Reads the image inspection core without retaining inert producer metadata. */
export function parseNanoHostImageInspection(value: unknown): PreparedWorkerEnvironmentImage {
  const record = requireRecord(value, 'image inspection');
  const storageLayout = requireRecord(record.storageLayout, 'image storage layout');
  const platform = requireRecord(record.platform, 'image platform');
  if (!Array.isArray(storageLayout.targets)) {
    throw new Error('NanoHost image storage targets are invalid.');
  }
  const layout: WorkerStorageLayout = {
    family: nullableString(storageLayout.family, 'storage family'),
    version: nullableString(storageLayout.version, 'storage version'),
    uid: nonNegativeInteger(storageLayout.uid, 'storage uid'),
    gid: nonNegativeInteger(storageLayout.gid, 'storage gid'),
    workingDirectory: requiredString(storageLayout.workingDirectory, 'working directory'),
    platform: {
      architecture: requiredString(platform.architecture, 'platform architecture'),
      os: requiredString(platform.os, 'platform operating system'),
    },
    targets: storageLayout.targets.map((target) => {
      const entry = requireRecord(target, 'image storage target');
      return { target: requiredString(entry.target, 'storage target') };
    }),
  };
  return {
    ...(record.environmentDefaults === undefined
      ? {}
      : { environmentDefaults: parseImageEnvironmentDefaults(record.environmentDefaults) }),
    releaseIdentity: projectWorkerReleaseIdentity(record.releaseIdentity),
    imageDigest: requiredDigest(record.digest, 'image'),
    layout,
    layoutDigest: workerStorageLayoutDigest(layout),
  };
}

/** Reads the known retained-storage inspection result. */
export function requireStorageInspection(value: unknown): WorkerEnvironmentStorageInspection {
  const record = requireRecord(value, 'storage inspection');
  const states = new Set<WorkerEnvironmentStorageInspection['state']>([
    'missing',
    'initializing',
    'available',
    'attached',
    'incomplete',
    'unknown',
    'conflicted',
  ]);
  if (!states.has(record.state as WorkerEnvironmentStorageInspection['state'])) {
    throw new Error('NanoHost storage inspection state is invalid.');
  }
  if (!Array.isArray(record.targets)) {
    throw new Error('NanoHost storage inspection targets are invalid.');
  }
  const capacity = requireRecord(record.capacity, 'storage capacity');

  let attachment: WorkerEnvironmentStorageInspection['attachment'] = null;
  if (record.attachment !== null) {
    const entry = requireRecord(record.attachment, 'storage attachment');

    attachment = {
      generation: positiveInteger(entry.generation, 'attachment generation'),
      sandboxId: SandboxIncarnationIdSchema.parse(entry.sandboxId),
    };
  }
  const availableBytes = nonNegativeInteger(capacity.availableBytes, 'available bytes');
  const totalBytes = nonNegativeInteger(capacity.totalBytes, 'total bytes');
  if (availableBytes > totalBytes) {
    throw new Error('NanoHost storage capacity is invalid.');
  }
  return {
    attachment,
    capacity: { availableBytes, totalBytes },
    layoutDigest: nullableDigest(record.layoutDigest, 'storage layout'),
    scopeDigest: nullableDigest(record.scopeDigest, 'storage scope'),
    state: record.state as WorkerEnvironmentStorageInspection['state'],
    storageRef: requiredString(record.storageRef, 'storage'),
    targets: record.targets.map((target) => {
      const entry = requireRecord(target, 'storage target');

      if (typeof entry.initialized !== 'boolean') {
        throw new Error('NanoHost storage target initialization is invalid.');
      }
      return {
        initialized: entry.initialized,
        target: requiredString(entry.target, 'storage target'),
        volumeRef: requiredString(entry.volumeRef, 'volume'),
      };
    }),
  };
}

/** Reads the known whole-association purge result and any attached authenticated erasure proof. */
function requirePurgeResult(
  value: unknown,
  expected?: { readonly commandRequestId: string; readonly objectId: string }
): {
  readonly state: 'purged' | 'retained' | 'unknown';
  readonly storageRef: string;
  readonly erasureProof?: VolumeErasureProof | null | undefined;
} {
  const record = requireRecord(value, 'storage purge');

  if (record.state !== 'purged' && record.state !== 'retained' && record.state !== 'unknown') {
    throw new Error('NanoHost storage purge state is invalid.');
  }
  const storageRef = requiredString(record.storageRef, 'storage');
  const rawProof = record.erasureProof;
  let erasureProof: VolumeErasureProof | null = null;
  if (rawProof && typeof rawProof === 'object' && !Array.isArray(rawProof)) {
    const p = rawProof as Record<string, unknown>;
    if (
      (p.kind === 'storage_purge_ack' || p.kind === 'erasure_tombstone') &&
      typeof p.storageRef === 'string' &&
      p.storageRef === storageRef &&
      typeof p.physicalEpoch === 'string' &&
      p.physicalEpoch.length > 0 &&
      typeof p.receiptStoreId === 'string' &&
      p.receiptStoreId.length > 0 &&
      typeof p.observedAt === 'string' &&
      Number.isFinite(Date.parse(p.observedAt)) &&
      typeof p.attachmentGeneration === 'number' &&
      Number.isSafeInteger(p.attachmentGeneration) &&
      p.attachmentGeneration >= 0 &&
      (expected === undefined || p.objectId === expected.objectId)
    ) {
      const deleteRequestId =
        typeof p.deleteRequestId === 'string' && p.deleteRequestId.length > 0
          ? p.deleteRequestId
          : (expected?.commandRequestId ?? '');
      if (deleteRequestId.length > 0) {
        erasureProof = {
          kind: p.kind,
          storageRef: p.storageRef,
          attachmentGeneration: p.attachmentGeneration,
          deleteRequestId,
          physicalEpoch: p.physicalEpoch,
          receiptStoreId: p.receiptStoreId,
          observedAt: p.observedAt,
          ...(typeof p.objectId === 'string' ? { objectId: p.objectId } : {}),
          ...(typeof p.attempt === 'number' && Number.isSafeInteger(p.attempt)
            ? { attempt: p.attempt }
            : {}),
        };
      }
    }
  }
  return {
    state: record.state,
    storageRef,
    ...(erasureProof ? { erasureProof } : {}),
  };
}

/** Reads one exact digest from an acquire/build result. */
function requireDigest(value: unknown): string {
  const record = requireRecord(value, 'image effect');
  return requiredDigest(record.digest, 'image');
}

/** Check each storage admission and actual delivery against fresh owner authority. */
function deliveryAuthority(
  authorize: () => boolean | Promise<boolean>
): () => void | Promise<void> {
  return () => {
    const allowed = authorize();
    if (typeof allowed === 'boolean') return requireAuthorized(() => allowed);
    return allowed.then((current) => requireAuthorized(() => current));
  };
}

function requireAuthorized(authorize: () => boolean): void {
  if (!authorize()) throw new Error('Worker environment operation is not authorized.');
}

/** Requires one JSON object. */
function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value as Record<string, unknown>;
}

/** Requires one bounded identity-like string. */
function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4096) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value;
}

/** Requires one exact lowercase SHA-256 digest. */
function requiredDigest(value: unknown, label: string): string {
  const digest = requiredString(value, `${label} digest`);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`NanoHost ${label} digest is invalid.`);
  }
  return digest;
}

/** Requires a nullable lowercase SHA-256 digest. */
function nullableDigest(value: unknown, label: string): string | null {
  return value === null ? null : requiredDigest(value, label);
}

/** Requires one nullable bounded string. */
function nullableString(value: unknown, label: string): string | null {
  return value === null ? null : requiredString(value, label);
}

/** Requires one nonnegative integer. */
function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value as number;
}

/** Requires one positive integer. */
function positiveInteger(value: unknown, label: string): number {
  const integer = nonNegativeInteger(value, label);
  if (integer < 1) throw new Error(`NanoHost ${label} is invalid.`);
  return integer;
}

/** Binds only preparation results to their immutable candidate and canonical input. */
function imageSettlementIdentity(
  candidate: WorkerEnvironmentCandidateRef,
  image: AgentEnvironmentPackage['runtime']['image']
) {
  return {
    authoredArtifactId: candidate.artifactId,
    authoredArtifactVersion: 1 as const,
    authoredContentDigest: candidate.contentDigest,
    inputDigest: commandInputHash(image),
  };
}

/** Checks the primary-settled image-default core without exposing unadmitted bytes. */
function parseImageEnvironmentDefaults(value: unknown): {
  defaultsDigest: string;
  values: Record<string, string>;
} {
  const record = requireRecord(value, 'environment defaults');
  const defaultsDigest = requiredDigest(record.defaultsDigest, 'environment defaults');
  const input = requireRecord(record.values, 'environment defaults values');
  const parsed = NativeEnvironmentValuesSchema.safeParse(input);
  if (!parsed.success) throw new Error('NanoHost environment defaults are invalid.');
  const canonical = canonicalNativeEnvironment(parsed.data);
  const values = JSON.parse(canonical) as Record<string, string>;
  if (`sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}` !== defaultsDigest) {
    throw new Error('NanoHost environment defaults digest mismatch.');
  }
  return { defaultsDigest, values };
}

/** The current-Host read this check needs; structural, so Execution uses no Hosts internals. */
interface StorageInspectDispatch {
  readonly objectExchange?: Pick<NanoHostObjectExchange, 'runStorageObject'> | undefined;
}

/**
 * Re-reads the original writer on the current Host before its attachment is released.
 * Only an available Volume with no attachment and the same layout proves the writer gone.
 */
export async function requireReleasedPriorEpochWriter(
  dispatch: StorageInspectDispatch,
  binding: WorkerStorageBinding,
  admission: { readonly sandboxRuntimeId: string; readonly admissionAttemptId: string },
  assertCurrent: () => void | Promise<void>
): Promise<void> {
  const unproved = () =>
    new WorkerGovernanceCapacityUnavailableError(
      'Retained Worker storage has no released writer on the current NanoHost.'
    );
  // One read per incoming admission; a later admission reads again.
  const requestId = effectRequestId(
    `prior-epoch-writer\0${admission.sandboxRuntimeId}\0${admission.admissionAttemptId}`,
    'storage.inspect'
  );
  let observed: ReturnType<typeof requireStorageInspection>;
  try {
    if (!dispatch.objectExchange) throw unproved();
    await assertCurrent();
    observed = requireStorageInspection(
      await dispatch.objectExchange.runStorageObject({
        operation: 'storage.inspect',
        objectId: requestId,
        spec: {
          operation: 'inspect',
          storageRef: binding.storageRef,
          attachmentGeneration: binding.attachmentGeneration,
        },
        // The object exchange admits only with an owner check; this admission must still be current.
        beforeDelivery: () => assertCurrent,
        signal: AbortSignal.timeout(15_000),
      })
    );
  } catch {
    throw unproved();
  }
  await assertCurrent();
  if (
    observed.storageRef !== binding.storageRef ||
    observed.state !== 'available' ||
    observed.attachment !== null ||
    observed.scopeDigest !== binding.scopeDigest ||
    observed.layoutDigest !== binding.layoutDigest ||
    // The Host keeps every stored target, including targets that a later layout made inactive.
    !isDeepStrictEqual(volumeTargets(observed.targets), volumeTargets(binding.targets))
  )
    throw unproved();
}

/** Order-free target and volume identities of one storage association, active or not. */
function volumeTargets(
  targets: readonly { readonly target: string; readonly volumeRef: string }[]
): string[] {
  return targets.map(({ target, volumeRef }) => `${target}\0${volumeRef}`).sort();
}
