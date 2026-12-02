import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import type { NanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import type { ControlRuntimeTargetInput } from '../storage/runtime-target-codecs.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import * as records from './nanohost-runtime-target-records.js';

export {
  type AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  getNanoHostRuntimeTarget,
  NanoHostCleanupFencePendingError,
  NanoHostHarnessOutageError,
  NanoHostPhysicalAuthorityUnavailableError,
  type NanoHostRuntimeTargetRecord,
  type NanoHostRuntimeTargetStatusObservation,
  type RecordNanoHostRuntimeTargetConnectionCloseInput,
  readConfiguredNanoHostRuntimeTargetStatus,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
  type UpsertNanoHostRuntimeTargetInput,
} from './nanohost-runtime-target-records.js';

/** Reports a comparable resident limit only for the selected target's current admitted Host. */
export function readConfiguredNanoHostResidentTurnLimit(input: {
  readonly nanoHostConfig: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'> | undefined;
  readonly readNanoHostTarget: NanoHostCoreReads['readTarget'];
  readonly authority: Pick<NanoHostTransportSessionAuthority, 'authoritativeGeneration'>;
  readonly readResidentTurnLimit: () => number | null;
}): number | null {
  if (!input.nanoHostConfig) return null;
  const target = records.readConfiguredNanoHostRuntimeTargetStatus({
    coreDb: undefined,
    mode: 'server',
    nanoHostConfig: input.nanoHostConfig,
    readNanoHostTarget: input.readNanoHostTarget,
  });
  if (
    !target.ok ||
    !target.status.ready ||
    input.authority.authoritativeGeneration(target.status.identityId) !==
      target.status.connectionGeneration
  )
    return null;
  return input.readResidentTurnLimit();
}

/** Captures exact coordinates before posting to the existing physical Core owner. */
async function publishRuntimeTarget(db: CoreDb, input: ControlRuntimeTargetInput) {
  const snapshot = structuredClone(input);
  const scope = nativeProductScope(db.dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  return client.runOperation(async () => {
    await client.open({
      database,
      path: scope.path,
      dataRoot: db.dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    return client.runtimeTarget(database, snapshot);
  });
}

/** Allocates durable high-water before publishing physical connection authority. */
export async function allocateNanoHostRuntimeTargetConnectionGeneration(
  db: CoreDb,
  input: Parameters<typeof records.allocateNanoHostRuntimeTargetConnectionGeneration>[1]
) {
  return (await publishRuntimeTarget(db, {
    kind: 'allocate',
    targetId: input.targetId,
    identityId: input.identityId,
    deploymentId: input.deploymentId,
    observedAt: input.observedAt,
  }))!;
}

/** Commits the original exact readiness tuple before local readiness is published. */
export async function upsertNanoHostRuntimeTarget(
  db: CoreDb,
  input: Parameters<typeof records.upsertNanoHostRuntimeTarget>[1]
) {
  return (await publishRuntimeTarget(db, {
    kind: 'ready',
    targetId: input.targetId,
    identityId: input.identityId,
    deploymentId: input.deploymentId,
    observedAt: input.observedAt,
    connectionGeneration: input.connectionGeneration,
    predecessorFenced: input.predecessorFenced,
    ready: input.ready,
    freshEmpty: input.freshEmpty,
    physicalEpoch: input.physicalEpoch,
  }))!;
}

/** Persists the original monotone close only after Main has fenced process authority. */
export async function recordNanoHostRuntimeTargetConnectionClose(
  db: CoreDb,
  input: Parameters<typeof records.recordNanoHostRuntimeTargetConnectionClose>[1]
) {
  return (await publishRuntimeTarget(db, {
    kind: 'close',
    targetId: input.targetId,
    closedGeneration: input.closedGeneration,
    authoritativeGeneration: input.authoritativeGeneration,
    observedAt: input.observedAt,
  }))!;
}

/** Selects and fences the sole current target inside one native deciding section. */
export async function fenceNanoHostRuntimeTargetAfterRestart(db: CoreDb, observedAt: string) {
  return await publishRuntimeTarget(db, { kind: 'restart', observedAt });
}
