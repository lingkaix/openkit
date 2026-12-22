/**
 * Type-only transitional query declarations for remaining unmigrated callers.
 *
 * Zero runtime code lives in this file; each remaining query type is removed as its caller
 * moves onto the shared off-Main CoreStorageClient operations, and this file is deleted once
 * all lanes drop its type imports.
 */

import type { NanoHostTransportTokenRecord } from '../auth/nanohost-transport-token-store.js';
import type { WorkerImageSettlement } from '../runtime/execution-step-journal.js';
import type {
  NanoHostExecutionAttemptRecord,
  readResidentWorker,
} from '../runtime/nanohost-attempt-records.js';
import type {
  NanoHostHarnessContinuityInspection,
  NanoHostParticipantOwner,
  NanoHostSealedInspectionSlot,
} from '../runtime/nanohost-harness-records.js';
import type {
  ControlRuntimeTargetInput,
  ControlRuntimeTargetResult,
  NanoHostRuntimeTargetRecord,
} from '../runtime/nanohost-runtime-target-records.js';
import type { WorkerBackendSessionRecord } from '../runtime/worker-backend-session-records.js';
import type { AcceptedWorkerFinalStatus } from '../runtime/worker-control-final-receipt.js';
import type { WorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import type { VerifiedWorkspaceCapture } from '../runtime/workspace-reconciliation-read.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type { readDurableOriginalCommitByRequestId } from './lifecycle-commit-p03.js';
import type { StoredNanoHostDesiredObject } from './nanohost-desired-objects-codecs.js';
import type { readNanoHostDesiredSet } from './nanohost-desired-objects-native.js';
import type { NanoHostRuntimeTargetTransition } from './nanohost-transport-owner.js';
import type { StorageResult } from './storage-owner.js';

export type OpeningGeneration = number & { readonly __brand: 'OpeningGeneration' };
export type ReaderGeneration = number & { readonly __brand: 'ReaderGeneration' };

type ResidentWorkerRow = ReturnType<typeof readResidentWorker>;

export type AsyncReadUnavailableKind =
  | 'not-open'
  | 'opening-unavailable'
  | 'opening-fenced'
  | 'reader-closing'
  | 'deadline-exceeded'
  | 'cancelled'
  | 'reader-error'
  | 'pool-saturated'
  | 'recovery-required';

export type AsyncReadResult<Value> =
  | {
      readonly state: 'value';
      readonly value: Value;
      readonly openingGeneration: OpeningGeneration;
      readonly readerGeneration: ReaderGeneration;
    }
  | {
      readonly state: 'proved-absent';
      readonly openingGeneration: OpeningGeneration;
      readonly readerGeneration: ReaderGeneration;
    }
  | {
      readonly state: 'unavailable';
      readonly kind: AsyncReadUnavailableKind;
      readonly reason: string;
    }
  | {
      readonly state: 'failed-verification';
      readonly reason: string;
      readonly originalKey?: CoreWriteOriginalKey | undefined;
    };

export interface SandboxRuntimeSnapshotRow {
  readonly targetId: string;
  readonly sandboxBindingRef: string;
  readonly incarnationId: string;
  readonly physicalEpoch: string;
  readonly ingressSealed: boolean;
}

export type CaptureAnchorIds = readonly Pick<
  WorkerBackendSessionRecord,
  | 'attemptId'
  | 'workspaceId'
  | 'launchId'
  | 'packageSnapshotId'
  | 'backendSessionId'
  | 'sandboxBindingRef'
  | 'runtimeTargetId'
  | 'originPhysicalEpoch'
>[];

export interface RetainedReadCut {
  readonly anchors?: CaptureAnchorIds | undefined;
  readonly workspace?:
    | {
        readonly workspaceId: string;
        readonly generation: number;
        readonly revision: number;
        readonly status: string | undefined;
      }
    | undefined;
}

export type NanoHostCaptureGateInput =
  | {
      readonly attemptId: string;
      readonly requiredBoundary: 'turn-end' | 'release' | 'successor';
      readonly successorAttemptId?: string | undefined;
    }
  | { readonly sandboxBindingRef: string };

export interface CoreWriteReadQueryMap {
  readonly 'nanohost.runtime-target': {
    readonly params: { readonly targetId?: string | undefined };
    readonly result: NanoHostRuntimeTargetRecord | null;
  };
  readonly 'nanohost.prepare-runtime-target-transition': {
    readonly params: {
      readonly input: ControlRuntimeTargetInput;
      readonly occurrenceKey?: string | undefined;
    };
    readonly result: NanoHostRuntimeTargetTransition;
  };
  readonly 'nanohost.inspect-runtime-target-transition': {
    readonly params: { readonly original: NanoHostRuntimeTargetTransition };
    readonly result:
      | { readonly state: 'ready'; readonly value: { readonly state: 'pending' } }
      | {
          readonly state: 'ready';
          readonly value: {
            readonly state: 'committed';
            readonly result: ControlRuntimeTargetResult;
          };
        }
      | {
          readonly state: 'unavailable';
          readonly owner: 'nanohost';
          readonly reason: 'recovery-required';
        };
  };
  readonly 'nanohost.transport-token': {
    readonly params:
      | { readonly mode: 'by-id'; readonly tokenId: string }
      | { readonly mode: 'verify-prepare'; readonly tokenHash: string }
      | { readonly mode: 'identity-active'; readonly identityId: string };
    readonly result: NanoHostTransportTokenRecord | null;
  };
  readonly 'nanohost.transport-tokens': {
    readonly params: Record<string, never>;
    readonly result: readonly NanoHostTransportTokenRecord[];
  };
  readonly 'nanohost.desired-object': {
    readonly params: { readonly targetId: string; readonly objectKey: string };
    readonly result: StoredNanoHostDesiredObject | null;
  };
  readonly 'nanohost.desired-set': {
    readonly params: { readonly targetId: string; readonly physicalEpoch?: string | undefined };
    readonly result: ReturnType<typeof readNanoHostDesiredSet>;
  };
  readonly 'nanohost.object-blob': {
    readonly params: { readonly digest: string };
    readonly result: {
      readonly digest: string;
      readonly byteLength: number;
      readonly body: Buffer;
    } | null;
  };
  readonly 'nanohost.image-settlement': {
    readonly params: { readonly requestId: string };
    readonly result: WorkerImageSettlement | null;
  };
  readonly 'nanohost.storage-binding-by-ref': {
    readonly params: { readonly storageRef: string };
    readonly result: WorkerStorageBinding | null;
  };
  readonly 'nanohost.pending-harness-delivery': {
    readonly params: { readonly harnessInstanceId: string; readonly operationId: string };
    readonly result: { readonly harnessBindingRef: string } | null;
  };
  readonly 'nanohost.durable-original-commit': {
    readonly params: { readonly requestId: string };
    readonly result: ReturnType<typeof readDurableOriginalCommitByRequestId>;
  };
  readonly 'nanohost.capture-anchor-ids': {
    readonly params: { readonly attemptId: string } | { readonly sandboxBindingRef: string };
    readonly result: CaptureAnchorIds;
  };
  readonly 'core.capture-anchor-ids': CoreWriteReadQueryMap['nanohost.capture-anchor-ids'];
  readonly 'core.capture-gate': CoreWriteReadQueryMap['nanohost.capture-gate'];
  readonly 'nanohost.capture-gate': {
    readonly params: NanoHostCaptureGateInput;
    readonly result: readonly VerifiedWorkspaceCapture[];
  };
  readonly 'nanohost.backend-session': {
    readonly params: { readonly attemptId: string } | { readonly packageSnapshotId: string };
    readonly result: WorkerBackendSessionRecord | null;
  };
  readonly 'nanohost.workspace-turn-backend-sessions': {
    readonly params: { readonly workspaceId: string; readonly turnIds: readonly string[] };
    readonly result: readonly WorkerBackendSessionRecord[];
  };
  readonly 'nanohost.sandbox-runtime-records': {
    readonly params: { readonly targetId: string };
    readonly result: readonly SandboxRuntimeSnapshotRow[];
  };
  readonly 'nanohost.ingress-sealed': {
    readonly params: { readonly incarnationId: string };
    readonly result: boolean;
  };
  readonly 'nanohost.worker-storage-binding': {
    readonly params: { readonly workspaceId: string; readonly bindingRef?: string | undefined };
    readonly result: readonly WorkerStorageBinding[];
  };
  readonly 'nanohost.harness-records': {
    readonly params:
      | { readonly mode: 'continuity'; readonly attemptId: string }
      | { readonly mode: 'participant-owner'; readonly sandboxBindingRef: string }
      | { readonly mode: 'sealed-inspection-slot'; readonly sandboxBindingRef: string };
    readonly result:
      | NanoHostHarnessContinuityInspection
      | NanoHostParticipantOwner
      | NanoHostSealedInspectionSlot
      | null;
  };
  readonly 'nanohost.worker-control': {
    readonly params: { readonly attemptId: string };
    readonly result: {
      readonly acceptedFinalStatus: AcceptedWorkerFinalStatus | null;
      readonly cleanupOnly: boolean;
    };
  };
  readonly 'nanohost.resident-worker': {
    readonly params: readonly [{ readonly workspaceId: string; readonly threadId: string }];
    readonly result: ResidentWorkerRow;
  };
  readonly 'nanohost.core-residents': {
    readonly params: readonly [string];
    readonly result: readonly (NonNullable<ResidentWorkerRow> & {
      readonly updatedAt: string;
    })[];
  };
  readonly 'nanohost.core-submitted-attempt': {
    readonly params: readonly [string];
    readonly result: NanoHostExecutionAttemptRecord;
  };
  readonly [query: string]: {
    readonly params: unknown;
    readonly result: unknown;
  };
}

export type CoreWriteReadQueryName = string;

export type NanoHostSnapshotQuery = `nanohost.${string}`;

export type NanoHostSnapshotRead = <Name extends NanoHostSnapshotQuery>(
  queryName: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>,
  signal?: AbortSignal
) => Promise<StorageResult<'nanohost', CoreWriteReadQueryMap[Name]['result']>>;

export interface BoundedSnapshotReadRequest<
  QueryName extends CoreWriteReadQueryName = CoreWriteReadQueryName,
> {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly queryName: QueryName;
  readonly userScope?: { readonly dataRoot: string; readonly userId: string };
  readonly params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>;
  readonly deadline: AbsoluteMonotonicDeadline;
}

export interface CaptureGateReadRequest {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly input: NanoHostCaptureGateInput;
  readonly deadline: AbsoluteMonotonicDeadline;
}

export interface BoundedSnapshotReader {
  readSnapshot<QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;

  readCaptureGate(
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>>;
}
