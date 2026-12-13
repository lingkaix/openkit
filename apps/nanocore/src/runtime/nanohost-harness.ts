import type { z } from 'zod';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import type {
  ControlHarnessLifecycleInput,
  ControlHarnessLifecycleInputSchema,
} from '../storage/harness-lifecycle-codecs.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import type * as Records from './nanohost-harness-records.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';

export {
  type CreateNanoHostHarnessRuntimeInput,
  type DispatchNanoHostHarnessOperationInput,
  deriveNanoHostBindingCompatibilityKey,
  type ExpireNanoHostHarnessQueuedOperationInput,
  type FenceNanoHostSandboxRuntimeInput,
  hasRc2SandboxParticipantClaim,
  type InspectNanoHostHarnessContinuityInput,
  inspectNanoHostHarnessContinuity,
  listNanoHostMeasuredHarnessIdentities,
  type MarkNanoHostHarnessOperationUnknownInput,
  NANO_HOST_HARNESS_OPERATIONS,
  NANO_HOST_HARNESS_RESULT_BUDGET_MS,
  type NanoHostHarnessCommand,
  type NanoHostHarnessContinuityInspection,
  type NanoHostHarnessOperation,
  type NanoHostHarnessResult,
  type NanoHostHarnessResultSettlement,
  type OpenNanoHostHarnessHandleInput,
  type PreparedNanoHostHarnessOperation,
  type PrepareNanoHostHarnessOperationInput,
  prepareNanoHostHarnessOperation,
  type QueueNanoHostHarnessOperationInput,
  readConsumedNanoHostHarnessResult,
  readIdleSandboxHarnesses,
  readNanoHostHarnessCloseReceiver,
  readNanoHostIdleCloseAuthority,
  readNanoHostMeasuredHarnessIdentity,
  readNanoHostPreBindCensus,
  readNanoHostThreadHandleLaunch,
  readUnboundNanoHostRetiredResident,
  readWarmClosingParticipant,
  type SettleNanoHostHarnessOperationInput,
} from './nanohost-harness-records.js';

/** Opens the existing Core FIFO before posting an exact Harness lifecycle tuple. */
async function harnessWriter(coreDb: CoreDb) {
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  return { client, database };
}

/** Publishes a caller-owned snapshot through the one physical Core writer and covering FULL ACK. */
async function publishHarness(coreDb: CoreDb, input: ControlHarnessLifecycleInput) {
  const snapshot = structuredClone(input);
  const { client, database } = await harnessWriter(coreDb);
  return client.harnessLifecycle(database, snapshot);
}

type LocalHarnessWriter = Pick<AdmittedNanoHostTransportStorage['owner'], 'harnessLifecycle'>;
type SandboxReleaseProof = Extract<
  ControlHarnessLifecycleInput,
  { kind: 'sandbox.remove-by-binding' }
>['proof'];

function publishLocalHarness(
  owner: CoreDb | LocalHarnessWriter,
  input: z.output<typeof ControlHarnessLifecycleInputSchema.nanoHostLocal>
): Promise<unknown> {
  return 'harnessLifecycle' in owner
    ? owner.harnessLifecycle(structuredClone(input))
    : publishHarness(owner, input);
}

/** Commits the runtime and its Sandbox through the selected writer before returning. */
export async function createNanoHostHarnessRuntime(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.createNanoHostHarnessRuntime>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'runtime.create' });
}

/** Commits the sandbox.remove-for-harness tuple through the selected writer before returning. */
export async function removeNanoHostSandboxRuntimeForHarness(
  writer: CoreDb | LocalHarnessWriter,
  harnessInstanceId: Parameters<typeof Records.removeNanoHostSandboxRuntimeForHarness>[1],
  proof?: SandboxReleaseProof
): Promise<'released' | 'incomplete'> {
  const decision = await publishLocalHarness(writer, {
    harnessInstanceId,
    kind: 'sandbox.remove-for-harness',
    ...(proof ? { proof } : {}),
  });
  return decision === 'released' ? 'released' : 'incomplete';
}

/** Commits the sandbox.remove-by-binding tuple through the selected writer before returning. */
export async function removeNanoHostSandboxRuntimeByBinding(
  writer: CoreDb | LocalHarnessWriter,
  sandboxBindingRef: Parameters<typeof Records.removeNanoHostSandboxRuntimeByBinding>[1],
  proof?: SandboxReleaseProof
): Promise<'released' | 'incomplete'> {
  const decision = await publishLocalHarness(writer, {
    sandboxBindingRef,
    kind: 'sandbox.remove-by-binding',
    ...(proof ? { proof } : {}),
  });
  return decision === 'released' ? 'released' : 'incomplete';
}

/** Commits the harness.drain tuple through the selected writer before returning. */
export async function drainNanoHostHarnessAdmission(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.drainNanoHostHarnessAdmission>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'harness.drain' });
}

/** Commits the sandbox.drain tuple through the selected writer before returning. */
export async function drainNanoHostSandboxAdmission(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.drainNanoHostSandboxAdmission>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'sandbox.drain' });
}

/** Retires an unused pre-T1 Sandbox turn reservation through the selected writer before returning. */
export async function retireUnusedNanoHostSandboxTurn(
  writer: CoreDb | LocalHarnessWriter,
  input: { readonly attemptId: string; readonly timestamp: string }
): Promise<void> {
  const payload: ControlHarnessLifecycleInput = { ...input, kind: 'sandbox.retire-unused-turn' };
  await ('harnessLifecycle' in writer
    ? writer.harnessLifecycle(structuredClone(payload))
    : publishHarness(writer, payload));
}

/** Commits the sandbox.fence tuple through the selected writer before returning. */
export async function fenceNanoHostSandboxRuntime(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.fenceNanoHostSandboxRuntime>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'sandbox.fence' });
}

/** Commits the session-binding.open tuple through the selected writer before returning. */
export async function openNanoHostHarnessHandle(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.openNanoHostHarnessHandle>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'session-binding.open' });
}

/** Commits the measured-identity.copy tuple through the selected writer before returning. */
export async function copyNanoHostMeasuredHarnessIdentity(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.copyNanoHostMeasuredHarnessIdentity>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'measured-identity.copy' });
}

/** Split live Harness decisions bound to one acknowledged Core and NanoHost pair. */
export interface AdmittedNanoHostHarnessTurnLifecycle {
  queue(input: Parameters<typeof Records.queueNanoHostHarnessOperation>[1]): Promise<number>;
  dispatch(
    input: Parameters<typeof Records.dispatchNanoHostHarnessOperation>[1]
  ): Promise<Records.NanoHostHarnessCommand | null>;
  settle(
    input: Parameters<typeof Records.settleNanoHostHarnessOperation>[1]
  ): Promise<'settled' | 'replayed'>;
  acknowledge(input: Parameters<typeof Records.acknowledgeNanoHostHarnessResult>[1]): Promise<void>;
  claimIdleCaptureDrain(input: NanoHostIdleCaptureDrainInput): Promise<void>;
  /** Checks a consumed idle Stop or exact fenced successor proof before disposing the original roster. */
  disposeIdleMembers(
    input: Omit<
      Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.dispose-idle-members' }>,
      'kind'
    >
  ): Promise<void>;
}

export type NanoHostIdleCaptureDrainInput = Omit<
  Extract<ControlHarnessLifecycleInput, { kind: 'harness.claim-idle-capture-drain' }>,
  'kind'
>;

/** Queues only the exact prepared tuple; existing enqueue diagnostics include the owning FULL acknowledgement. */
export async function queueNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<typeof Records.queueNanoHostHarnessOperation>[1],
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<number> {
  const startedAt = performance.now();
  try {
    if (admitted) return await admitted.queue(input);
    return (await publishHarness(coreDb, {
      kind: 'operation.queue',
      ...(input.runAdmission ? { runAdmission: input.runAdmission } : {}),
      ...(input.participantClaim ? { participantClaim: input.participantClaim } : {}),
      prepared: input.prepared,
      body: input.body,
      harnessInstanceId: input.harnessInstanceId,
      operation: input.operation,
      timestamp: input.timestamp,
    })) as number;
  } finally {
    try {
      const durationMs = performance.now() - startedAt;
      if (durationMs >= 100)
        console.error(
          JSON.stringify({
            stage: 'harness-enqueue',
            durationMs: Math.round(durationMs),
            timestamp: new Date().toISOString(),
            harnessInstanceId: input.harnessInstanceId,
          })
        );
    } catch {
      // Diagnostics must not change the owning operation.
    }
  }
}

/** Commits the existing operation.dispatch tuple through the Core owner before returning. */
export async function dispatchNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<typeof Records.dispatchNanoHostHarnessOperation>[1]
): Promise<Records.NanoHostHarnessCommand | null> {
  const { sandboxIntegrationBindingRef, sandboxBindingRef, now } = input;
  const { client, database } = await harnessWriter(coreDb);
  return (await client.harnessLifecycle(database, {
    kind: 'operation.dispatch',
    sandboxIntegrationBindingRef,
    ...(sandboxBindingRef === undefined ? {} : { sandboxBindingRef }),
    ...(now ? { observedAt: now() } : {}),
  })) as Records.NanoHostHarnessCommand | null;
}

/** Commits the operation.expire tuple through the selected writer before returning. */
export async function expireNanoHostHarnessQueuedOperation(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.expireNanoHostHarnessQueuedOperation>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'operation.expire' });
}

/** Commits the existing operation.settle tuple through the Core owner before returning. */
export async function settleNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: Parameters<typeof Records.settleNanoHostHarnessOperation>[1],
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<'settled' | 'replayed'> {
  if (admitted) return admitted.settle(input);
  return (await publishHarness(coreDb, { ...input, kind: 'operation.settle' })) as
    | 'settled'
    | 'replayed';
}

/** Commits the operation.unknown tuple through the selected writer before returning. */
export async function markNanoHostHarnessOperationUnknown(
  writer: CoreDb | LocalHarnessWriter,
  input: Parameters<typeof Records.markNanoHostHarnessOperationUnknown>[1]
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'operation.unknown' });
}

/** Commits the existing result.acknowledge tuple through the Core owner before returning. */
export async function acknowledgeNanoHostHarnessResult(
  coreDb: CoreDb,
  input: Parameters<typeof Records.acknowledgeNanoHostHarnessResult>[1],
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<void> {
  if (admitted) return admitted.acknowledge(input);
  await publishHarness(coreDb, { ...input, kind: 'result.acknowledge' });
}

export type NanoHostIdleSandboxLifecycleInput = Extract<
  ControlHarnessLifecycleInput,
  { kind: 'sandbox.claim-idle-drain' | 'sandbox.restore-admission' }
>;

/** Ephemeral authority carried with the existing tuple under the admitted owner holds. */
export interface NanoHostIdleSandboxAuthority {
  readonly target: Pick<
    NanoHostRuntimeTargetRecord,
    'targetId' | 'identityId' | 'deploymentId' | 'connectionGeneration' | 'physicalEpoch'
  > & { readonly slotCount?: number };
  readonly rollback?: { readonly sandboxBindingRef: string; readonly claimedAt: string };
}

/** Publishes an existing idle Sandbox tuple on the held Native/Core pair. */
export type WriteNanoHostIdleSandboxLifecycle = (
  input: NanoHostIdleSandboxLifecycleInput,
  authority: NanoHostIdleSandboxAuthority
) => Promise<void>;

/** Restores only the current healthy resident after native current capture dispositions and the covering FULL commit. */
export async function restoreNanoHostSandboxAdmissionIfSafe(
  coreDb: CoreDb,
  input: { readonly sandboxRuntimeId: string },
  admitted?: {
    readonly write: WriteNanoHostIdleSandboxLifecycle;
    readonly authority: NanoHostIdleSandboxAuthority;
  }
): Promise<void> {
  const original = { ...input, kind: 'sandbox.restore-admission' } as const;
  if (admitted) await admitted.write(original, admitted.authority);
  else await publishHarness(coreDb, original);
}

/** Claims the existing reversible whole-Sandbox drain after the caller's durable proof handoff. */
export async function claimNanoHostIdleSandboxDrain(
  coreDb: CoreDb,
  input: Omit<Extract<ControlHarnessLifecycleInput, { kind: 'sandbox.claim-idle-drain' }>, 'kind'>,
  admitted?: {
    readonly write: WriteNanoHostIdleSandboxLifecycle;
    readonly authority: NanoHostIdleSandboxAuthority;
  }
): Promise<void> {
  const original = { ...input, kind: 'sandbox.claim-idle-drain' } as const;
  if (admitted) await admitted.write(original, admitted.authority);
  else await publishHarness(coreDb, original);
}

/** Claims only the exact healthy Harness drain after its Workspace capture recovery acknowledgement. */
export async function claimNanoHostIdleCaptureDrain(
  coreDb: CoreDb,
  input: NanoHostIdleCaptureDrainInput,
  admitted?: AdmittedNanoHostHarnessTurnLifecycle
): Promise<void> {
  if (admitted) return admitted.claimIdleCaptureDrain(input);
  await publishHarness(coreDb, { ...input, kind: 'harness.claim-idle-capture-drain' });
}

/** Publishes the new binding's exact original environment comparison lineage after the covering FULL commit. */
export async function initializeNanoHostRuntimeCheckVersions(
  writer: CoreDb | LocalHarnessWriter,
  input: Omit<
    Extract<ControlHarnessLifecycleInput, { kind: 'session-binding.initialize-check-versions' }>,
    'kind'
  >
): Promise<void> {
  await publishLocalHarness(writer, {
    ...input,
    kind: 'session-binding.initialize-check-versions',
  });
}
/** Appends only one original credential replacement lineage after exact current-value comparison and FULL commit. */
export async function appendNanoHostRuntimeCheckVersion(
  writer: CoreDb | LocalHarnessWriter,
  input: Omit<
    Extract<ControlHarnessLifecycleInput, { kind: 'session-binding.append-check-version' }>,
    'kind'
  >
): Promise<void> {
  await publishLocalHarness(writer, { ...input, kind: 'session-binding.append-check-version' });
}
