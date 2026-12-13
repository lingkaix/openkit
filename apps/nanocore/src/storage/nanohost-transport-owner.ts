import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import type {
  ControlNanoHostTransportInput,
  ControlNanoHostTransportResult,
} from '../auth/nanohost-transport-codecs.js';
import type { NanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type {
  ControlCoreIdleDeleteResult,
  ControlCoreJournalInput,
  ControlCoreRetirementInspectionResult,
  RetirementInspectionIntent,
  SandboxReleaseRefusalAttachmentSchema,
} from './core-journal-codecs.js';
import type { ControlHarnessLifecycleInputSchema } from './harness-lifecycle-codecs.js';
import type { NanoHostDesiredObjectsOwner } from './nanohost-desired-objects-owner.js';
import type { NanoHostRuntimeTargetEpochKernel } from './nanohost-epoch-invalidation.js';
import {
  type NanoHostRuntimeTargetTransition,
  prepareNanoHostRuntimeTargetTransition,
} from './nanohost-epoch-invalidation-native.js';
import {
  type ControlRuntimeTargetInput,
  type ControlRuntimeTargetResult,
  RuntimeTargetRefusal,
} from './runtime-target-codecs.js';
import type { StorageResult } from './storage-owner.js';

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
    handoff: (fenced: boolean) => Value
  ): Promise<Value>;
}

/** Authenticated effect results that commit before transport acknowledges them. */
export type NanoHostJournalResult =
  | Pick<ControlCoreIdleDeleteResult, 'kind' | 'receipt' | 'receiptStoreId' | 'resultOnly'>
  | Pick<ControlCoreRetirementInspectionResult, 'kind' | 'receipt'>;

/** The receiver carries actual session authority and normalized Host bytes. */
export type ReceiveNanoHostEffectResult = (
  connection: object,
  authority: NanoHostTransportSessionAuthority,
  input: NanoHostJournalResult,
  assertCurrent: () => void,
  signal?: AbortSignal
) => Promise<boolean>;

export { RetirementInspectionReceiptSchema } from './core-journal-codecs.js';
export type { RetirementInspectionIntent };

/** The private A2 binding keeps all transport reads on its acknowledged NanoHost generation. */
export interface AdmittedNanoHostTransportStorage {
  readonly owner: {
    /** Opening-bound Core receipt entry for the authenticated transport. */
    readonly receiveEffectResult?: ReceiveNanoHostEffectResult | undefined;
    /** Takes the original D09 grant once at the read-only carriage on this opening. */
    takeRetirementInspectionCarriage?(intent: RetirementInspectionIntent): boolean;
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
    readonly releaseRefusal?: NanoHostReleaseRefusal;
    readonly desiredObjects?: NanoHostDesiredObjectsOwner;
    transport(input: ControlNanoHostTransportInput): Promise<ControlNanoHostTransportResult>;
    harnessLifecycle(
      input:
        | z.output<typeof ControlHarnessLifecycleInputSchema.nanoHostLocal>
        | Extract<
            z.output<typeof ControlHarnessLifecycleInputSchema>,
            { kind: 'sandbox.retire-unused-turn' }
          >
    ): Promise<void | string>;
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
    const original = owner.read((sqlite) =>
      prepareNanoHostRuntimeTargetTransition(sqlite, input, occurrenceId)
    );
    if (original.state === 'ready') return owner.transitionRuntimeTarget(kernel, original.value);
    // This close could not prepare a post. Its refusal says nothing about an earlier write.
    if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
    return original;
  };
  try {
    return await (owner.afterWorkerControlAcknowledgement?.(submit) ?? submit());
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && input.kind !== 'close') {
      if (
        error.commit === 'not-committed' &&
        error.domain?.code === 'runtime_target_refused' &&
        error.domain.message === RuntimeTargetRefusal.staleHostSequence
      )
        throw new RuntimeTargetRefusal(RuntimeTargetRefusal.staleHostSequence);
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    }
    throw error;
  }
}
