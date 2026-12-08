import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import type {
  ControlNanoHostTransportInput,
  ControlNanoHostTransportResult,
} from '../auth/nanohost-transport-codecs.js';
import type { NanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import type { WorkspaceCollectionAttachment } from '../runtime/worker-storage-binding-records.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type {
  ControlCoreIdleDeleteResult,
  ControlCoreJournalInput,
  ControlCoreRetirementInspectionResult,
  RetirementInspectionIntent,
  SandboxReleaseRefusalAttachmentSchema,
} from './core-journal-codecs.js';
import type { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';
import type { NanoHostRuntimeTargetEpochKernel } from './nanohost-epoch-invalidation.js';
import {
  type NanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
} from './nanohost-epoch-invalidation-native.js';
import type {
  ControlRuntimeTargetInput,
  ControlRuntimeTargetResult,
} from './runtime-target-codecs.js';
import type { StorageResult } from './storage-owner.js';

/** Exact physical readiness selected for the Harness first write. */
export type NanoHostHarnessCarriageTarget = NonNullable<
  Extract<
    import('./control-store-worker-protocol.js').NanoHostOwnerMutation,
    { kind: 'read-harness-carriage' }
  >['target']
>;

/** Original journal and participant coordinates for a launch. */
export type NanoHostHarnessCarriageLaunch = NonNullable<
  Extract<
    import('./control-store-worker-protocol.js').NanoHostOwnerMutation,
    { kind: 'read-harness-carriage' }
  >['launch']
>;

export interface NanoHostReleaseRefusal {
  record(
    input: Extract<ControlCoreJournalInput, { kind: 'sandbox-release-refusal' }>
  ): Promise<void>;
  reconcile(): Promise<readonly string[]>;
  handoff(
    input: Extract<ControlCoreJournalInput, { kind: 'sandbox-release-refusal-handoff' }>,
    attachment: z.output<typeof SandboxReleaseRefusalAttachmentSchema> | null
  ): Promise<void>;
  withCarriage<Value>(
    integrationBindingRef: string,
    sandboxBindingRef: string,
    handoff: (fenced: boolean) => Value,
    attachment?: WorkspaceCollectionAttachment,
    target?: NanoHostHarnessCarriageTarget,
    launch?: NanoHostHarnessCarriageLaunch
  ): Promise<Value>;
}

/** The private receiver carries only actual session authority and normalized Host bytes. */
export type ReceiveNanoHostResult<Payload> = (
  connection: object,
  authority: NanoHostTransportSessionAuthority,
  input: Payload,
  assertCurrent: () => void,
  signal?: AbortSignal
) => Promise<boolean>;

export type NanoHostIdleDeletePayload = Pick<
  ControlCoreIdleDeleteResult,
  'receipt' | 'receiptStoreId' | 'resultOnly'
>;
export type NanoHostRetirementInspectionPayload = Pick<
  ControlCoreRetirementInspectionResult,
  'receipt' | 'resultOnly'
>;
export type ReceiveNanoHostIdleDelete = ReceiveNanoHostResult<NanoHostIdleDeletePayload>;
export type ReceiveNanoHostRetirementInspection =
  ReceiveNanoHostResult<NanoHostRetirementInspectionPayload>;

/** The private A2 binding keeps all transport reads on its acknowledged NanoHost generation. */
export interface AdmittedNanoHostTransportStorage {
  readonly owner: {
    /** Checks disposal of the exact original without creating a receipt or new authority. */
    canDiscardCleanedDelete?(
      input: Extract<
        import('./control-store-worker-protocol.js').NanoHostOwnerMutation,
        { kind: 'read-cleaned-delete' }
      >['input']
    ): Promise<boolean>;
    /** Reads the applied original fence and verifies the actual selected observer in the worker. */
    readStopObservation?(
      input: Extract<
        import('./control-store-worker-protocol.js').NanoHostOwnerMutation,
        { kind: 'read-stop-observation' }
      >['input']
    ): Promise<
      StorageResult<
        'nanohost',
        Extract<
          import('./control-store-worker-protocol.js').NanoHostOwnerMutationResult,
          { kind: 'read-stop-observation' }
        >['value']
      >
    >;
    /** Opening-bound Core receipt entry for the authenticated transport. */
    readonly receiveIdleDelete?: ReceiveNanoHostIdleDelete | undefined;
    readonly receiveRetirementInspection?: ReceiveNanoHostRetirementInspection | undefined;
    isRetirementInspectionAdmitted?(input: RetirementInspectionIntent): boolean;
    /** Allocates a transport generation and returns its single original disconnected close. */
    allocateTransportConnection?(
      kernel: NanoHostRuntimeTargetEpochKernel,
      input: Extract<ControlRuntimeTargetInput, { kind: 'allocate' }>,
      connection: import('node:http2').Http2Session
    ): Promise<{
      readonly target: NanoHostRuntimeTargetRecord;
      closeDisconnected(authoritativeGeneration: number | null): Promise<void>;
    }>;
    read<Value>(query: (sqlite: Database.Database) => Value): StorageResult<'nanohost', Value>;
    /** Reads the original incarnation's durable ingress decision through the admitted owner. */
    readIngressSealed(incarnationId: string): StorageResult<'nanohost', boolean>;
    afterWorkerControlAcknowledgement?<Value>(
      read: () => Value | Promise<Value>,
      signal?: AbortSignal
    ): Promise<Value>;
    /** Reads only the admitted RuntimeTarget when a separate Native write is awaiting its ACK. */
    readRuntimeTarget?(
      targetId: string
    ): StorageResult<'nanohost', NanoHostRuntimeTargetRecord | null>;
    readRuntimeTargetOffMain?(
      targetId: string,
      unsealedIncarnationId?: string
    ): Promise<StorageResult<'nanohost', NanoHostRuntimeTargetRecord | null>>;
    /** Captures the original RuntimeTarget transition on the admitted worker. */
    prepareRuntimeTarget?(
      input: ControlRuntimeTargetInput,
      occurrenceId: string
    ): Promise<StorageResult<'nanohost', NanoHostRuntimeTargetTransition>>;
    /** Holds Native authority until the first effect write returns. */
    withOriginalEffectTarget?<Value>(
      targetId: string,
      unsealedIncarnationId: string | undefined,
      commit: (target: NanoHostRuntimeTargetRecord | null) => Value
    ): Promise<Value>;
    readonly releaseRefusal?: NanoHostReleaseRefusal;
    transport(input: ControlNanoHostTransportInput): Promise<ControlNanoHostTransportResult>;
    harnessLifecycle(
      input: z.output<typeof ControlHarnessLifecycleInputSchema.nanoHostLocal>
    ): Promise<void>;
    transitionRuntimeTarget(
      kernel: NanoHostRuntimeTargetEpochKernel,
      original: NanoHostRuntimeTargetTransition
    ): Promise<StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>>;
  };
  readonly kernel: NanoHostRuntimeTargetEpochKernel;
}

/** A Native owner read could not cross the existing serving ACK boundary. */
export class NanoHostAcknowledgementUnavailable extends Error {
  constructor(cause: ControlStoreWorkerError) {
    super('NanoHost acknowledged storage is unavailable.', { cause });
  }
}

/** Reuses the serving owner's bounded wait without changing synchronous fixture reads. */
export function afterAdmittedNanoHostAcknowledgement<Value>(
  storage: AdmittedNanoHostTransportStorage | undefined,
  read: () => Value,
  signal?: AbortSignal
): Value | Promise<Value> {
  const owner = storage?.owner;
  if (!owner?.afterWorkerControlAcknowledgement) return read();
  return owner.afterWorkerControlAcknowledgement(read, signal).catch((error: unknown) => {
    if (error instanceof ControlStoreWorkerError)
      throw new NanoHostAcknowledgementUnavailable(error);
    throw error;
  });
}

/** Captures a distinct authenticated transport occurrence before submitting its original tuple. */
export async function transitionAdmittedNanoHostRuntimeTarget(
  { owner, kernel }: AdmittedNanoHostTransportStorage,
  input: ControlRuntimeTargetInput
): Promise<StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>> {
  const occurrenceId = randomUUID();
  const submit = async () => {
    const original = owner.prepareRuntimeTarget
      ? await owner.prepareRuntimeTarget(input, occurrenceId)
      : owner.read((sqlite) => prepareNanoHostRuntimeTargetTransition(sqlite, input, occurrenceId));
    if (original.state === 'ready') return owner.transitionRuntimeTarget(kernel, original.value);
    // This close could not prepare a post. Its refusal says nothing about an earlier write.
    if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
    return original;
  };
  try {
    return await (owner.afterWorkerControlAcknowledgement?.(submit) ?? submit());
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && input.kind !== 'close')
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    throw error;
  }
}
