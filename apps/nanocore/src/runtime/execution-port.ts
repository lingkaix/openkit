import type { WorkerCredentialFileBinding } from '@openkit/config-schema';
import type { PortOutcome, PortReadBackKey, PortRefusal, PortScope } from '@openkit/protocol';
import type {
  CancelSchedulerAdmissionEntryInput,
  CoreSchedulerQueueEntry,
  CreateSchedulerAdmissionEntryInput,
} from '../scheduler-records.js';
import type {
  ExecutionBackendCorrelation,
  ExecutionBackendObservation,
  ExecutionReleaseProof,
} from './execution-backend.js';
import type {
  WorkerStorageBinding,
  WorkerStorageLayout,
  WorkerStorageSelectionInput,
  WorkerStorageTarget,
} from './worker-storage-binding-records.js';

/** Closed refusal codes returned by P08 `ExecutionPort` (including folded `Volumes`). */
export type ExecutionRefusalCode =
  | 'not_found'
  | 'access_denied'
  | 'invalid_request'
  | 'queue_conflict'
  | 'second_active_turn_forbidden'
  | 'credential_protection_unproved'
  | 'release_proof_incomplete'
  | 'backend_not_accepted'
  | 'volume_occupied'
  | 'volume_layout_conflict'
  | 'volume_revision_conflict'
  | 'volume_fenced'
  | 'independent_review_conflict';

/** Volume reservation or activation request keeping `attachmentGeneration` distinct from Turn attempt keys. */
export type ExecutionVolumeReserveInput =
  | {
      readonly stage: 'create';
      readonly workspaceId: string;
      readonly deploymentId: string;
      readonly runtimeTargetId: string;
      readonly layout: WorkerStorageLayout;
      readonly storageRef?: string;
      readonly now?: string;
    }
  | {
      readonly stage: 'reserve';
      readonly selection: WorkerStorageSelectionInput & {
        readonly agentSessionId: string;
        readonly now?: string;
        readonly reuseWorkSlotRef?: string;
        readonly runtimeTargetId: string;
      };
    }
  | {
      readonly stage: 'activate';
      readonly workspaceId: string;
      readonly storageRef: string;
      readonly expectedRevision: number;
      readonly attachmentGeneration: number;
      readonly sandboxBindingRef: string;
      readonly targets: readonly WorkerStorageTarget[];
      readonly createOriginPhysicalEpoch?: string;
      readonly now?: string;
    };

/** Volume release request requiring prior-writer cleanup proof and matching `attachmentGeneration`. */
export interface ExecutionVolumeReleaseInput {
  readonly workspaceId: string;
  readonly storageRef: string;
  readonly expectedRevision: number;
  readonly attachmentGeneration: number;
  readonly cleanupProved: boolean;
  readonly sandboxBindingRef?: string | null;
  readonly createOriginPhysicalEpoch?: string;
  readonly initializedTargets?: readonly WorkerStorageTarget[];
  readonly now?: string;
}

/**
 * P08 Execution public port (`apps/nanocore/src/runtime/execution-backend.ts`).
 * Owns FIFO Turn queue admission, attempt dispatch/stop/release fences, and folded `Volumes`
 * attachment generations and prior-writer exclusion predicates.
 */
export interface ExecutionPort {
  admitTurnQueueEntry(
    input: CreateSchedulerAdmissionEntryInput
  ): Promise<PortOutcome<CoreSchedulerQueueEntry, ExecutionRefusalCode>>;

  cancelTurnQueueEntry(
    input: CancelSchedulerAdmissionEntryInput
  ): Promise<PortOutcome<CoreSchedulerQueueEntry, ExecutionRefusalCode>>;

  nextDispatchableTurn(input?: {
    readonly unpublishedQueueEntryIds?: ReadonlySet<string>;
  }): Promise<PortOutcome<CoreSchedulerQueueEntry | null, ExecutionRefusalCode>>;

  submitAttempt(
    input: ExecutionBackendCorrelation & {
      readonly scope: PortScope;
      readonly deadline: string;
      readonly credentialBindings?: readonly WorkerCredentialFileBinding[];
    }
  ): Promise<PortOutcome<ExecutionBackendObservation, ExecutionRefusalCode>>;

  inspectAttempt(
    input: ExecutionBackendCorrelation & { readonly scope: PortScope }
  ): Promise<PortOutcome<ExecutionBackendObservation | null, ExecutionRefusalCode>>;

  cancelAttempt(
    input: ExecutionBackendCorrelation & { readonly scope: PortScope }
  ): Promise<PortOutcome<ExecutionBackendObservation, ExecutionRefusalCode>>;

  releaseAttempt(
    input: ExecutionBackendCorrelation & {
      readonly scope: PortScope;
      readonly proof: ExecutionReleaseProof;
    }
  ): Promise<
    PortOutcome<
      ExecutionBackendCorrelation & {
        readonly state: 'pending' | 'released' | 'unknown';
        readonly fenceRef: string | null;
      },
      ExecutionRefusalCode
    >
  >;

  reserveVolumeAttachment(
    input: ExecutionVolumeReserveInput
  ): Promise<PortOutcome<WorkerStorageBinding, ExecutionRefusalCode>>;

  releaseVolumeAttachment(
    input: ExecutionVolumeReleaseInput
  ): Promise<PortOutcome<WorkerStorageBinding, ExecutionRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P08 `ExecutionPort`. */
export interface ExecutionPortDependencies {
  admitTurnQueueEntry(input: CreateSchedulerAdmissionEntryInput): Promise<CoreSchedulerQueueEntry>;
  cancelTurnQueueEntry(input: CancelSchedulerAdmissionEntryInput): Promise<CoreSchedulerQueueEntry>;
  nextDispatchableTurn(
    unpublishedQueueEntryIds?: ReadonlySet<string>
  ): Promise<CoreSchedulerQueueEntry | null>;
  submitAttempt(
    input: ExecutionBackendCorrelation & {
      readonly deadline: string;
      readonly credentialBindings?: readonly WorkerCredentialFileBinding[];
    }
  ): Promise<ExecutionBackendObservation>;
  inspectAttempt(input: ExecutionBackendCorrelation): Promise<ExecutionBackendObservation | null>;
  cancelAttempt(input: ExecutionBackendCorrelation): Promise<ExecutionBackendObservation>;
  releaseAttempt(
    input: ExecutionBackendCorrelation & { readonly proof: ExecutionReleaseProof }
  ): Promise<
    ExecutionBackendCorrelation & {
      readonly state: 'pending' | 'released' | 'unknown';
      readonly fenceRef: string | null;
    }
  >;
  verifyCredentialReceipts(
    bindings: readonly WorkerCredentialFileBinding[],
    observation: ExecutionBackendObservation
  ): void;
  reserveVolumeAttachment(input: ExecutionVolumeReserveInput): Promise<WorkerStorageBinding>;
  releaseVolumeAttachment(input: ExecutionVolumeReleaseInput): Promise<WorkerStorageBinding>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: ExecutionRefusalCode;
    readonly message: string;
  };
}

function makeExecutionRefusal(
  code: ExecutionRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<ExecutionRefusalCode> {
  return {
    code,
    message,
    owner: 'execution',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeExecutionReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string,
  correlationId?: string
): PortReadBackKey {
  return {
    owner: 'execution',
    scope,
    operation,
    requestId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

function isReleaseProofComplete(proof: ExecutionReleaseProof): boolean {
  return (
    proof.terminalHandoff &&
    proof.output &&
    proof.evidence &&
    proof.outsideWorkspaceCollection &&
    proof.integrationDrain &&
    proof.routesRevoked
  );
}

/** Binds P08 `ExecutionPort` to `ExecutionBackendPort`, scheduler records, and folded `Volumes` bindings. */
export function bindExecutionPort(dependencies: ExecutionPortDependencies): ExecutionPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>,
    correlationId?: string
  ): Promise<PortOutcome<T, ExecutionRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeExecutionReadBackKey(scope, operation, requestId, correlationId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeExecutionRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    admitTurnQueueEntry(input) {
      return settle(
        { kind: 'workspace', workspaceId: input.workspaceId },
        'execution.admitTurnQueueEntry',
        input.requestId ?? input.queueEntryId,
        () => dependencies.admitTurnQueueEntry(input),
        input.queueEntryId
      );
    },

    cancelTurnQueueEntry(input) {
      return settle(
        { kind: 'workspace', workspaceId: input.workspaceId ?? 'server' },
        'execution.cancelTurnQueueEntry',
        input.queueEntryId,
        () => dependencies.cancelTurnQueueEntry(input),
        input.queueEntryId
      );
    },

    nextDispatchableTurn(input) {
      return settle({ kind: 'server' }, 'execution.nextDispatchableTurn', 'fifo-head', () =>
        dependencies.nextDispatchableTurn(input?.unpublishedQueueEntryIds)
      );
    },

    async submitAttempt(input) {
      const { scope, ...backendInput } = input;
      const outcome = await settle(
        scope,
        'execution.submitAttempt',
        input.operationId,
        () => dependencies.submitAttempt(backendInput),
        input.attemptId
      );
      if (outcome.status !== 'committed') {
        return outcome;
      }
      const observation = outcome.value;
      if (observation.disposition === 'not_accepted') {
        return {
          status: 'refused-before-post',
          refusal: makeExecutionRefusal(
            'backend_not_accepted',
            'Execution backend did not accept the attempt.',
            input.operationId
          ),
        };
      }
      if (observation.disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeExecutionReadBackKey(
            scope,
            'execution.submitAttempt',
            input.operationId,
            input.attemptId
          ),
          reason: 'Execution backend disposition is unknown; read back before re-dispatching.',
        };
      }
      if (input.credentialBindings && input.credentialBindings.length > 0) {
        try {
          dependencies.verifyCredentialReceipts(input.credentialBindings, observation);
        } catch (error) {
          return {
            status: 'refused-before-post',
            refusal: makeExecutionRefusal(
              'credential_protection_unproved',
              error instanceof Error
                ? error.message
                : 'Placement credential protection is unproved.',
              input.operationId
            ),
          };
        }
      }
      return { status: 'committed', value: observation };
    },

    inspectAttempt({ scope, ...correlation }) {
      return settle(
        scope,
        'execution.inspectAttempt',
        correlation.operationId,
        () => dependencies.inspectAttempt(correlation),
        correlation.attemptId
      );
    },

    async cancelAttempt({ scope, ...correlation }) {
      const outcome = await settle(
        scope,
        'execution.cancelAttempt',
        correlation.operationId,
        () => dependencies.cancelAttempt(correlation),
        correlation.attemptId
      );
      if (outcome.status === 'committed' && outcome.value.disposition === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeExecutionReadBackKey(
            scope,
            'execution.cancelAttempt',
            correlation.operationId,
            correlation.attemptId
          ),
          reason: 'Cancel acknowledgement was lost; physical stop remains unproved.',
        };
      }
      return outcome;
    },

    async releaseAttempt({ scope, ...releaseInput }) {
      if (!isReleaseProofComplete(releaseInput.proof)) {
        return {
          status: 'refused-before-post',
          refusal: makeExecutionRefusal(
            'release_proof_incomplete',
            'All Core terminal, output, evidence, collection, drain, and route barriers must settle before release.',
            releaseInput.operationId
          ),
        };
      }
      const outcome = await settle(
        scope,
        'execution.releaseAttempt',
        releaseInput.operationId,
        () => dependencies.releaseAttempt(releaseInput),
        releaseInput.attemptId
      );
      if (outcome.status === 'committed' && outcome.value.state === 'unknown') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeExecutionReadBackKey(
            scope,
            'execution.releaseAttempt',
            releaseInput.operationId,
            releaseInput.attemptId
          ),
          reason: 'Backend release acknowledgement is unknown; preserve exclusivity fence.',
        };
      }
      return outcome;
    },

    reserveVolumeAttachment(input) {
      const workspaceId =
        input.stage === 'reserve' ? input.selection.workspaceId : input.workspaceId;
      const requestId =
        input.stage === 'reserve'
          ? `${input.selection.storageRef}:${input.selection.expectedRevision}`
          : input.stage === 'activate'
            ? `${input.storageRef}:gen:${input.attachmentGeneration}`
            : (input.storageRef ?? 'create-volume');
      return settle(
        { kind: 'workspace', workspaceId },
        `execution.volume.${input.stage}`,
        requestId,
        () => dependencies.reserveVolumeAttachment(input)
      );
    },

    async releaseVolumeAttachment(input) {
      if (!input.cleanupProved) {
        return {
          status: 'refused-before-post',
          refusal: makeExecutionRefusal(
            'volume_fenced',
            'Volume cleanup and prior-writer absence must be proved before release.',
            `${input.storageRef}:gen:${input.attachmentGeneration}`
          ),
        };
      }
      return settle(
        { kind: 'workspace', workspaceId: input.workspaceId },
        'execution.volume.release',
        `${input.storageRef}:gen:${input.attachmentGeneration}`,
        () => dependencies.releaseVolumeAttachment(input),
        input.storageRef
      );
    },
  };
}
