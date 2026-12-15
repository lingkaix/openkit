import type { NanoHostTransportTokenRecord } from '../auth/nanohost-transport-token-store.js';
import type { isCurrentDeploymentAdministrator } from '../auth/operation-authorizer.js';
import type { SchedulerExecutionAttemptRecord } from '../runtime/execution-attempt-records.js';
import type {
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import type {
  NanoHostHarnessContinuityInspection,
  NanoHostParticipantOwner,
  NanoHostSealedInspectionSlot,
} from '../runtime/nanohost-harness-records.js';
import type { PriorEpochQualification } from '../runtime/nanohost-prior-epoch.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import type {
  NanoHostSubmissionPlacement,
  WorkerBackendSessionRecord,
} from '../runtime/worker-backend-session-records.js';
import type { AcceptedWorkerFinalStatus } from '../runtime/worker-control-final-receipt.js';
import type { WorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import type { WorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import type { VerifiedWorkspaceCapture } from '../runtime/workspace-reconciliation-read.js';
import type { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import type {
  admitNanoHostWorkerFinalInDb,
  inspectCoreNanoHostRecoveryRelease,
  inspectCoreNanoHostTerminalRelease,
  readContainmentEvidenceHandoff,
} from './core-journal-native.js';
import type { OwnerReadQueries } from './core-write-c2a-read-worker.js';
import type {
  AbsoluteMonotonicDeadline,
  CoreWriteOriginalKey,
  OpeningGeneration,
  ReaderGeneration,
} from './core-write-ports.js';
import type { readDurableOriginalCommitByRequestId } from './lifecycle-commit-p03.js';
import type { StoredNanoHostDesiredObject } from './nanohost-desired-objects-codecs.js';
import type { readNanoHostDesiredSet } from './nanohost-desired-objects-native.js';
import type { NanoHostEpochPlacement } from './nanohost-epoch-invalidation.js';
import type { NanoHostRuntimeTargetTransition } from './nanohost-epoch-invalidation-native.js';
import type { NanoHostEpochInvalidation } from './nanohost-port.js';
import type {
  ControlRuntimeTargetInput,
  ControlRuntimeTargetResult,
} from './runtime-target-codecs.js';

/** Closed reasons why an off-Main bounded snapshot read could not produce a verified value or proved absence (W6). */
export type AsyncReadUnavailableKind =
  | 'not-open'
  | 'closing'
  | 'busy-timeout'
  | 'reader-pool-exhausted'
  | 'opening-mismatch'
  | 'recovery-required';

/**
 * Exhaustive typed result union for off-Main bounded WAL snapshot reads (W6, c0-brief item 1).
 * An in-flight write or held ACK never causes a read to wait behind a blocked writer or fabricate emptiness.
 */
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

/** Typed summary of one active sandbox runtime row returned by off-Main bounded snapshot queries (A1). */
export interface SandboxRuntimeSnapshotRow {
  readonly targetId: string;
  readonly sandboxBindingRef: string;
  readonly incarnationId: string;
  readonly physicalEpoch: string;
  readonly ingressSealed: boolean;
}

/** Original identity projection used only to select and recheck capture peers. */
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

/**
 * Closed typed catalog of all off-Main NanoHost/Core bounded snapshot queries shared by C1, C2a, and C3 (A1, W6, `c3-plan.md:165`).
 * Zero `unknown` result types: every query name fixes both its params and concrete return shape.
 */
export interface CoreWriteReadQueryMap extends OwnerReadQueries {
  readonly 'core.cleanup-view': {
    readonly params: import('../runtime/administrator-cleanup-view.js').CleanupProjectionInput;
    readonly result: import('../runtime/administrator-cleanup-view.js').CleanupProjection;
  };
  readonly 'workspace.containment-delete': {
    readonly params: {
      readonly member: import('../runtime/worker-backend-session-records.js').WorkerBackendSessionRecord;
      readonly placement: import('../runtime/nanohost-effect-identity.js').NanoHostCreatorSession;
    };
    readonly result: 'missing' | 'unproved' | 'consumed';
  };
  readonly 'workspace.control-package': {
    readonly params: { readonly workspaceId: string; readonly snapshotId: string };
    readonly result: Pick<
      import('../runtime/aep-snapshot-ledger.js').AgentEnvironmentPackageSnapshotReadRecord,
      'snapshot' | 'contentDigest'
    > | null;
  };
  readonly 'workspace.release-steps': {
    readonly params: {
      readonly attemptId: string;
      readonly turnId: string;
      readonly workspaceId: string;
      readonly workspaceIdentity: string;
    };
    readonly result: Pick<
      import('./core-journal-codecs.js').ControlNanoHostTerminalReleaseInput,
      'workspaceExecutionId' | 'workspaceSteps'
    >;
  };
  // 1. Runtime targets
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
    readonly params: {
      readonly original: NanoHostRuntimeTargetTransition;
    };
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
  // 2. Transport tokens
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
  // 3. Desired object & desired set on core.sqlite (missing Core -> proved-absent)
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
  // 4. Capture gate (A4)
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
  // 5. Backend session
  readonly 'nanohost.backend-session': {
    readonly params: { readonly attemptId: string } | { readonly packageSnapshotId: string };
    readonly result: WorkerBackendSessionRecord | null;
  };
  readonly 'nanohost.backend-session-placement': {
    readonly params: { readonly attemptId: string };
    readonly result: {
      readonly originalPlacement: NanoHostSubmissionPlacement | null;
      readonly creatorUserId: string | null;
    };
  };
  // 6. Sandbox runtime records & ingress-sealed
  readonly 'nanohost.sandbox-runtime-records': {
    readonly params: { readonly targetId: string };
    readonly result: readonly SandboxRuntimeSnapshotRow[];
  };
  readonly 'nanohost.ingress-sealed': {
    readonly params: { readonly incarnationId: string };
    readonly result: boolean;
  };
  // 7. Worker storage binding
  readonly 'nanohost.worker-storage-binding': {
    readonly params: { readonly workspaceId: string; readonly bindingRef?: string | undefined };
    readonly result: readonly WorkerStorageBinding[];
  };
  // 8. Harness records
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
  // 9. Worker control
  readonly 'nanohost.worker-control': {
    readonly params: { readonly attemptId: string };
    readonly result: {
      readonly acceptedFinalStatus: AcceptedWorkerFinalStatus | null;
      readonly cleanupOnly: boolean;
    };
  };
  // 10. Epoch history & retirement
  readonly 'nanohost.epoch-history': {
    readonly params: { readonly targetId: string; readonly physicalEpoch?: string | undefined };
    readonly result: {
      readonly pendingRetirement: NanoHostEpochPlacement | null;
      readonly invalidation: NanoHostEpochInvalidation | null;
      readonly priorEpoch: PriorEpochQualification | null;
    };
  };
  readonly 'nanohost.pending-epoch-retirement': {
    readonly params: Record<string, never>;
    readonly result: NanoHostEpochPlacement | null;
  };
  // 11. Workspace reconciliation & context authorities
  readonly 'nanohost.workspace-reconciliation': {
    readonly params: { readonly workspaceId: string; readonly attemptId?: string | undefined };
    readonly result: {
      readonly hasActiveResident: boolean;
      readonly verifiedCaptures: readonly VerifiedWorkspaceCapture[];
    };
  };
  // 12. Off-Main Core journal workspace scope resolution (RA11)
  readonly 'core.journal-workspace-scope': {
    readonly params:
      | { readonly mode: 'idle-settle'; readonly executionId: string; readonly stepId: string }
      | { readonly mode: 'containment'; readonly executionId: string; readonly stepId: string };
    readonly result: { readonly workspaceId: string | null };
  };
  // 13. Off-Main execution step reads (SUP-W1-RULEB-SCOPE-1214 b3)
  readonly 'core.idle-invocation': {
    readonly params: Parameters<typeof readExecutionJournalInvocation>[1];
    readonly result: ReturnType<typeof readExecutionJournalInvocation>;
  };
  readonly 'workspace.harness-invocation': {
    readonly params: Parameters<typeof readExecutionJournalInvocation>[1];
    readonly result: ReturnType<typeof readExecutionJournalInvocation>;
  };
  readonly 'core.execution-step-raw': {
    readonly params: { readonly executionId: string; readonly stepId: string };
    readonly result: {
      readonly schemaVersion: number;
      readonly parentStepId: string | null;
      readonly controlJson: string;
      readonly invocationJson: string;
      readonly spanJson: string;
    } | null;
  };
  readonly 'workspace.worker-turn-coverage': {
    readonly params: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
    };
    readonly result: ReturnType<
      typeof import('./work-observations.js').readControlWorkObservationTurnBinding
    >['coverage'];
  };
  readonly 'workspace.terminal-publication': {
    readonly params: { workspaceId: string; turnId: string } & (
      | {
          kind: 'publication';
          outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted';
          attemptId: string | null;
        }
      | { kind: 'fence'; attemptId: string; refusalRef: string }
    );
    readonly result:
      | {
          kind: 'publication';
          publication:
            | NonNullable<
                ReturnType<typeof import('../runtime/runtime-evidence.js').readWorkerTerminalFacts>
              >['publication']
            | null;
        }
      | ({ kind: 'fence' } & ReturnType<
          typeof import('../runtime/runtime-evidence.js').readWorkerTerminalFence
        >);
  };
  readonly 'workspace.worker-turn-root': {
    readonly params: {
      readonly workspaceId: string;
      readonly path: string;
      readonly turnId: string;
      readonly predecessor: { readonly attemptId: string; readonly fenceRef: string } | null;
    };
    readonly result: ReturnType<typeof readExecutionJournalRoot> | null;
  };
  readonly 'workspace.worker-turn-journal': {
    readonly params: {
      readonly workspaceId: string;
      readonly path: string;
      readonly turnId: string;
      readonly selection:
        | { kind: 'root' }
        | { kind: 'ended'; executionId: string }
        | {
            kind: 'invocation' | 'linked';
            ref: Parameters<typeof readExecutionJournalInvocation>[1];
          };
    };
    readonly result:
      | { kind: 'root'; root: ReturnType<typeof readExecutionJournalRoot> }
      | { kind: 'invocation'; invocation: ReturnType<typeof readExecutionJournalInvocation> }
      | { kind: 'ended'; steps: ReturnType<typeof readExecutionJournalEndedStep>[] }
      | { kind: 'linked'; links: ReturnType<typeof readExecutionJournalLinkedInspections> };
  };
  readonly 'workspace.worker-turn-collection-steps': {
    readonly params: { readonly executionId: string };
    readonly result: readonly { readonly stepId: string }[];
  };
  readonly 'workspace.worker-turn-obligation-steps': {
    readonly params: {
      readonly executionId: string;
      readonly kind: 'materialize' | 'terminal-publication' | 'release';
      readonly operation: string;
    };
    readonly result: readonly {
      readonly step_id: string;
      readonly span_json: string;
      readonly control_json: string;
      readonly invocation_json: string;
    }[];
  };
  // 14. Off-Main Core reads moved out of control-store-worker-client.ts (SUP-W1-RULEB-SCOPE-1214 b1)
  readonly 'core.workspace-invitation-scope': {
    readonly params: { readonly invitationId: string };
    readonly result: { readonly workspaceId: string | null };
  };
  readonly 'core.registered-workspace-ids': {
    readonly params: Record<string, never>;
    readonly result: readonly string[];
  };
  readonly 'core.workspace-writer-registry': {
    readonly params: { readonly workspaceId: string };
    readonly result: {
      readonly workspaceId: string;
      readonly ownerUserId: string;
      readonly registryRevision: number;
      readonly status: 'active' | 'quarantined' | 'deleted';
      readonly lifecycle: string | undefined;
      readonly generation: number | null;
    } | null;
  };
  readonly 'core.scheduler-attempt': {
    readonly params: { readonly attemptId: string; readonly path: string };
    readonly result: SchedulerExecutionAttemptRecord;
  };
  readonly 'core.worker-attempt-status': {
    readonly params: { readonly attemptId: string; readonly path: string };
    readonly result: {
      readonly attempt: SchedulerExecutionAttemptRecord;
      readonly finalIntake: boolean;
    };
  };
  readonly 'core.worker-refused-submission': {
    readonly params: { readonly attemptId: string; readonly path: string };
    readonly result: SchedulerExecutionAttemptRecord | null;
  };
  readonly 'core.worker-failure-close': {
    readonly params: { readonly attemptId: string; readonly path: string };
    readonly result: SchedulerExecutionAttemptRecord | null;
  };
  readonly 'core.attempt-workspace-id': {
    readonly params: { readonly attemptId: string };
    readonly result: { readonly workspaceId: string };
  };
  readonly 'core.attempt-abandonment-exclusions': {
    readonly params: { readonly attemptId: string };
    readonly result: {
      readonly attemptId: string;
      readonly exclusionRefs: readonly string[];
    };
  };
  readonly 'core.release-refusal-order-attempt': {
    readonly params: { readonly executionId: string };
    readonly result: { readonly attemptId: string | null };
  };
  readonly 'core.release-refusal-orders': {
    readonly params: Record<string, never>;
    readonly result: readonly string[];
  };
  readonly 'core.release-refusal-fenced': {
    readonly params: { readonly executionId: string };
    readonly result: boolean;
  };
  readonly 'core.is-deployment-administrator': {
    readonly params: {
      readonly actor: Parameters<typeof isCurrentDeploymentAdministrator>[1];
      readonly nowIso?: string | undefined;
    };
    readonly result: boolean;
  };
  readonly 'core.nanohost-terminal-release-context': {
    readonly params: {
      readonly attemptId: string;
      readonly mode?: 'recovery' | 'unused-preparation' | 'ready-binding' | undefined;
      readonly nativePath: string;
    };
    readonly result: {
      readonly attempt: SchedulerExecutionAttemptRecord;
      readonly recoveryRoot?: ReturnType<typeof readExecutionJournalRoot> | undefined;
      readonly target: NanoHostRuntimeTargetRecord | null;
      readonly selection?:
        | ReturnType<typeof requireSchedulerExecutionAttemptAdmissionContext>['workerStorageChoice']
        | undefined;
    };
  };
  readonly 'core.nanohost-terminal-release-inspect': {
    readonly params:
      | {
          readonly mode: 'terminal';
          readonly input: Parameters<typeof inspectCoreNanoHostTerminalRelease>[1];
        }
      | {
          readonly mode: 'recovery';
          readonly input: Parameters<typeof inspectCoreNanoHostRecoveryRelease>[1];
          readonly nativePath: string;
          readonly workspaceId: string;
          readonly workspaceIdentity: string;
        }
      | {
          readonly mode: 'attempt';
          readonly attemptId: string;
        };
    readonly result:
      | { readonly settled: boolean }
      | { readonly phase: string; readonly fenceRef: string | null };
  };
  readonly 'core.worker-control-final-inspect': {
    readonly params: {
      readonly input: Parameters<typeof admitNanoHostWorkerFinalInDb>[1];
      readonly nativePath: string;
    };
    readonly result:
      | {
          readonly kind: 'inspected';
          readonly value: ReturnType<typeof admitNanoHostWorkerFinalInDb>;
        }
      | {
          readonly kind: 'refusal';
          readonly code: string;
          readonly message: string;
          readonly status: number;
        };
  };
  readonly 'core.containment-evidence-handoff': {
    readonly params: { readonly evidenceId: string };
    readonly result: ReturnType<typeof readContainmentEvidenceHandoff>;
  };
}

export type CoreWriteReadQueryName = keyof CoreWriteReadQueryMap;

export type CommunicationSnapshotRead = <
  Name extends Extract<keyof OwnerReadQueries, `communication.${string}`>,
>(
  name: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>
) => Promise<
  import('./storage-owner.js').StorageResult<'communication', CoreWriteReadQueryMap[Name]['result']>
>;

export type NanoHostSnapshotQuery = Exclude<
  Extract<CoreWriteReadQueryName, `nanohost.${string}`>,
  'nanohost.desired-object' | 'nanohost.desired-set' | 'nanohost.object-blob'
>;

/** An admitted Native reader accepts a name and plain parameters, never a database callback. */
export type NanoHostSnapshotRead = <Name extends NanoHostSnapshotQuery>(
  queryName: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>,
  signal?: AbortSignal
) => Promise<
  import('./storage-owner.js').StorageResult<'nanohost', CoreWriteReadQueryMap[Name]['result']>
>;

/** Bounded off-Main read descriptor targeting an admitted opening's query-only WAL snapshot pool (W6, A1). */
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

/** Scope of one storage-worker capture gate read. */
export type NanoHostCaptureGateInput =
  | {
      readonly attemptId: string;
      readonly requiredBoundary: 'turn-end' | 'release' | 'successor';
      readonly successorAttemptId?: string | undefined;
    }
  | { readonly sandboxBindingRef: string };

/**
 * Capture-gate read request directly reusing `NanoHostCaptureGateInput` (`attemptId + requiredBoundary + optional successorAttemptId`
 * OR `sandboxBindingRef`) (A4, W6).
 * Preserves `runtime/nanohost-capture-anchors.ts:76-84`: no resident and no hint returns `{ state: 'value', value: [] }`;
 * missing required attempt returns `proved-absent`; verification mismatch returns `failed-verification`.
 */
export interface CaptureGateReadRequest {
  readonly commandClass: 'read';
  readonly databaseKey: string;
  readonly expectedOpeningGeneration: OpeningGeneration;
  readonly input: NanoHostCaptureGateInput;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/**
 * Off-Main bounded WAL snapshot reader contract implemented across C1 (posting) and C2a (execution).
 * Reads execute on dedicated bounded query-only connections bound to verified openings and drained on close.
 */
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
