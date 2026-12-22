/**
 * Sealed Core write entry chassis (Oracle Ruling 2, R1, R2, S1b).
 *
 * Sole Main-thread owner of:
 * - Worker host threads (`hosts`, `startWorker`), private worker posting (sole `.postMessage(` on Main),
 * - Command freeze, canonical semantic digest, monotonic `attemptId`,
 * - Single `decisionCell` / internal multi-stage plan creation (never caller-supplied),
 * - Pending attempt map, deadline & abort revocation, worker supervision, and final ACK decode,
 * - Connection revocation registry, backup/capture holds, bounded off-Main read bridge, and W8 reconciler.
 *
 * Public callers pass ONLY typed business inputs + `CoreWriteCallOptions` (`signal`, `deadline`,
 * `expectedTenure`, `originalKey`). No `decisionCell`, `stagePlan`, `stagePermit`, `onFinalAck`,
 * `internalReattachOpen`, `continuation`, or raw `ControlWorkerCommand` crosses the public surface.
 */

import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { lstat, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, types } from 'node:util';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { WorkspaceIdSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import type { OperationError } from '../operation-error.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import { commandInputHash } from './control-store-input.js';
import {
  ControlStoreWorkerError,
  classifyControlStoreWorkerFailure,
} from './control-store-worker-error.js';
import {
  CONTROL_WORKER_LIMITS,
  CONTROL_WORKER_VERSION,
  ControlPhysicalForecastDecisionSchema,
  ControlPhysicalForecastSchema,
  type ControlSchemaApplicationFacts,
  ControlSchemaApplicationFactsSchema,
  type ControlSchemaApplicationInput,
  ControlSchemaApplicationInputSchema,
  ControlSchemaApplicationRefusalSchema,
  type ControlWorkerCommand,
  type ControlWorkerReply,
  type ControlWorkerRequest,
  ControlWorkspaceQueueInputWireSchema,
  type CoreWriteOperationCommand,
  type CoreWriteOperationOkReply,
  type CoreWriteOriginalSlotWireMessage,
  type CoreWriteTestSeamControlMessage,
  type CoreWriteTestSeamEventMessage,
  type CoreWriteWireActiveConnectionMessage,
  type CoreWriteWireHostCensusQueryMessage,
  type CoreWriteWireHostCensusReplyMessage,
  controlMaterialTransferSize,
  controlWorkerInputBytes,
  controlWorkObservationTransferSize,
  isControlWorkerReply,
  isControlWorkerRequest,
  isCoreWriteOriginalSlotWireMessage,
  isCoreWriteWireHostCensusReplyMessage,
  isCoreWriteWireReplyEnvelope,
  type ServerOwnerDescriptor,
} from './control-store-worker-protocol.js';
import { isNanoHostResultCoreJournalKind } from './core-journal-codecs.js';
import {
  CoreWriteC1ConnectionRegistry,
  CoreWriteC1ReadWorkerClient,
  CoreWriteC1Reconciler,
  CoreWriteC1TestSeamController,
} from './core-write-c1-reconciler.js';
import {
  CoreWriteEntryError,
  type CoreWriteLiveControl,
  type CoreWriteOwnerRef,
  computeCanonicalOperationDigest,
  freezeCallOptions,
  freezeEntry,
  freezePlainEntryValue,
  freezeTurnPublicationInput,
} from './core-write-command.js';
import {
  attachDecisionCellObserverMetadata,
  attachNonSuppressibleAbortRevoke,
  type CommandFinalAck,
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
  observeDecisionCellWorkerSettlement,
  readDecisionWord,
  sealDecisionFinal,
  tryMainRevoke,
  tryMainRevokeStagePlan,
} from './core-write-decision-word.js';
import { settleAttemptFromFinalAck } from './core-write-final-ack.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import { deriveTableOriginalKey } from './core-write-operation-table.js';
import {
  type CoreWriteOriginalKey,
  formatCoreWriteReceiptKey,
  sameCoreWriteOriginalKey,
} from './core-write-original-key.js';
import type { CoreWriteClassifiedOutcome, UnknownOutcomeReadback } from './core-write-outcomes.js';
import {
  type AdmittedNanoHostOwnerV2,
  attachClassifiedWriteInputDigest,
  type BindAdmittedNanoHostOwnerV2Input,
  buildCoreWriteFailureResult,
  type CoreWriteClientPort,
  type CoreWritePortKind,
  type CoreWriteSubmitResult,
  type CoreWriteWireCommandEnvelope,
  type CoreWriteWorkerCountersDelta,
} from './core-write-ports.js';
import { registerDefaultRevokeConnectionCommands } from './core-write-publication.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  NanoHostSnapshotQuery,
  NanoHostSnapshotRead,
  RetainedReadCut,
} from './core-write-reads.js';
import {
  CORE_HOST_PLACEMENT_RULE,
  type CoreHostPlacementRule,
  type HostTenureBinding,
  requiresCurrentReadyTenure,
  resolveHostAuthorityWriteFamily,
} from './core-write-tenure.js';
import {
  bindCoreWriteEntryRuntimeSnapshot,
  bindCoreWriteTestSeams,
  type CoreWriteEntryQueueSnapshot,
  emitCoreWriteEntryObservation,
  emitCoreWriteEntryRuntimeObservation,
  hasCoreWriteEntryRuntimeObservers,
  recordCoreWriteWorkerCountersDelta,
  trackFrozenPayloadRetention,
} from './core-write-test-seams.js';
import {
  type AbsoluteMonotonicDeadline,
  cancelMonotonicTimer,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  nowMonotonicMs,
  remainingTimeMs,
  scheduleMonotonicTimer,
} from './core-write-time.js';
import type {
  CoreWriteOperationDisposition,
  CoreWriteOperationOutcome,
  CoreWriteSqlOutcome,
} from './core-write-types.js';
import {
  coreDbPath,
  resolveDataRootPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import type { StorageResult } from './storage-owner.js';
import { takeVaultUserHomes } from './vault-home-readers.js';
import type {
  AgentEnvironmentSnapshotPreparationError,
  nativeProductScope as nativeProductScopeFn,
} from './workspace-file-records.js';

type NativeCapacityReservation = { readonly release: () => void };

interface CoreWriteFileAdmission {
  forPath(targetPath: string): {
    reserve(
      request: {
        readonly stagingBytes: bigint;
        readonly extractionBytes: bigint;
        readonly derivativeBytes: bigint;
        readonly publicationBytes: bigint;
      },
      tier: 'ordinary'
    ): NativeCapacityReservation;
  };
}

const DEFAULT_CORE_WRITE_TIMEOUT_MS = 30_000;
type NanoHostProofPeers = NonNullable<
  Extract<ControlWorkerCommand, { operation: 'workspace-capture' }>['nanoHostPeers']
>;

type SuccessReply = Extract<ControlWorkerReply, { status: 'ok' }>;
type OpenCommand = Extract<ControlWorkerCommand, { operation: 'open' }>;

/**
 * Public per-call options on typed client operations (R1, R2, S1b).
 * Contains ONLY cancellation, deadline, business tenure, and business originalKey —
 * zero internal control state (`decisionCell`, `stagePlan`, `stagePermit`, `onFinalAck`, etc.).
 */
export interface CoreWriteCallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly expectedTenure?: HostTenureBinding | null | undefined;
  readonly originalKey?: CoreWriteOriginalKey | undefined;
}

/** A caller may stop an unposted publication and observe actual settlement after posting. */
export interface ControlStorePublicationGuard {
  readonly signal: AbortSignal;
  readonly deadline: number;
  postedSettlement?: Promise<void>;
}

/** Opaque host index identifying one of the 5 fixed writer worker slots. */
export type CoreWriteHostIndex = 0 | 1 | 2 | 3 | 4;

/** Opening record shape shared with the typed-operations client without exposing Worker handles. */
export interface CoreWriteEntryOpening {
  readonly nanoHostOwnerBinding?: { readonly readSnapshot: NanoHostSnapshotRead };
  readonly hostIndex: CoreWriteHostIndex;
  readonly command: Omit<OpenCommand, 'operation'>;
  readonly path: string;
  identity: string | undefined;
  readonly promise: Promise<void>;
  acknowledged: boolean;
  closing?: boolean | undefined;
  retirement?:
    | {
        readonly operation: 'close' | 'seal';
        readonly promise: Promise<unknown>;
        settled?: boolean;
      }
    | undefined;
  openingGeneration: OpeningGeneration;
  openingRequestId?: number | undefined;
  readonly inFlightReads: Set<Promise<unknown>>;
}

interface DatabaseBacking {
  inputBytes: number;
  materialBytes: number;
}

interface WriterHost {
  readonly index: CoreWriteHostIndex;
  incarnationSeq: number;
  incarnation: string;
  barrierEpoch: number;
  worker: Worker | undefined;
  failed: boolean;
  readonly backing: Map<string | undefined, DatabaseBacking>;
  pending: number;
  readonly capacity: Set<{ release(): void }>;
  exited: ReturnType<typeof Promise.withResolvers<void>>;
  readonly exitedByIncarnation: Map<
    string,
    { exited: ReturnType<typeof Promise.withResolvers<void>>; terminated: boolean }
  >;
  terminated: boolean;
  reattachPromise?: Promise<boolean> | undefined;
  supervisionTimer?: ReturnType<typeof setTimeout> | undefined;
}

export interface CoreWriteDatabaseHold<TRecovery = unknown> {
  readonly ticketId: string;
  readonly databases: ReadonlySet<string> | undefined;
  state: 'waiting' | 'draining' | 'held' | 'released' | 'cancelled';
  readonly released: Promise<void>;
  readonly resolveReleased: () => void;
  drain?: (() => void) | undefined;
  rawCapture?: TRecovery | undefined;
}

interface CoreWriteProgressCopyCredit {
  readonly database: string;
  readonly openingHash: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly category: unknown;
  remainingBytes: number;
  openUsed: boolean;
  itemUsed: boolean;
  active: boolean;
  borrowing: boolean;
}

interface CoreWriteCloseoutCredit {
  readonly database: string;
  readonly callId: string;
  borrowing: boolean;
  active: boolean;
}

interface CoreWriteWorkspaceLease {
  readonly owner: unknown;
  readonly workspaceId: string;
  release(): void;
}

interface CoreWriteSchemaApplicationFactsHook {
  readonly captured: ControlSchemaApplicationFacts;
  readonly capture: () => ControlSchemaApplicationFacts;
}

/** Internal execution options passed from typed client operations into the sealed entry. */
interface CoreWriteEntryExecuteArgs<TRecovery = unknown> {
  readonly materialParts?: readonly (string | Uint8Array)[] | undefined;
  readonly targetHostIndex?: CoreWriteHostIndex | undefined;
  readonly recovery?: TRecovery | undefined;
  readonly preparedCapacity?: readonly NativeCapacityReservation[] | undefined;
  readonly schemaApplicationFacts?: CoreWriteSchemaApplicationFactsHook | undefined;
  readonly publicationGuard?: ControlStorePublicationGuard | undefined;
  readonly schedulerWorkspaceId?: string | undefined;
  readonly callOptions?: CoreWriteCallOptions | undefined;
}

interface CommandFootprint {
  /** Primary write and every peer read; acquired as one ticket only when posted. */
  readonly databases: ReadonlySet<string>;
  readonly lifecycleOnly?: string;
  /** Opaque Turn search includes negative Workspace lookups and new directory entries. */
  readonly workspacePrefix?: string;
}

interface PendingEntry<TRecovery = unknown> extends CommandFootprint {
  settlement?: PromiseWithResolvers<void>;
  waitingForPeer?: boolean;
  readonly counted: boolean;
  readonly host: WriterHost;
  readonly hostIncarnation: string;
  readonly command: ControlWorkerCommand;
  readonly request: ControlWorkerRequest;
  readonly recovery?: TRecovery | undefined;
  posted: boolean;
  ready: boolean;
  checkingPost?: { obsolete: boolean } | undefined;
  readonly materialBytes: number;
  readonly inputBytes: number;
  readonly capacity: NativeCapacityReservation[];
  readonly workspaceLeases: readonly CoreWriteWorkspaceLease[];
  physicalForecasted?: boolean | undefined;
  readonly schemaApplicationFacts?: CoreWriteSchemaApplicationFactsHook | undefined;
  readonly schedulerWorkspaceId?: string | undefined;
  readonly closeout?: CoreWriteCloseoutCredit | undefined;
  readonly progressCopy?:
    | { readonly credit: CoreWriteProgressCopyCredit; readonly bytes: number }
    | undefined;
  readonly productPublication?:
    | {
        readonly deadline: number;
        readonly output: Pick<ControlStorePublicationGuard, 'postedSettlement'>;
        readonly receipt: ReturnType<typeof Promise.withResolvers<void>>;
        readonly detach: () => void;
      }
    | undefined;
  readonly decisionCell: DecisionCellRef;
  readonly stagePlan: MultiStageDecisionPlan | null;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly originalKey: CoreWriteOriginalKey;
  readonly keyless: boolean;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly expectedOpeningGeneration?: OpeningGeneration | undefined;
  readonly internalReattachOpen: boolean;
  detachAbort?: (() => void) | undefined;
  detachConnection?: (() => void) | undefined;
  deadlineTimer?: ReturnType<typeof setTimeout> | undefined;
  callerSettledEarly?: boolean | undefined;
  expiredAfterDeciding?: boolean | undefined;
  onInternalFinalAck?: ((ack: CommandFinalAck) => void) | undefined;
  piggybackedReceiptAcks?:
    | readonly {
        readonly requestKey: string;
        readonly acknowledgedAt: string;
        readonly expiresAt: string;
      }[]
    | undefined;
  resolve(reply: SuccessReply): void;
  reject(
    error:
      | ControlStoreWorkerError
      | PendingRequestCommandError
      | OperationError
      | AgentEnvironmentSnapshotPreparationError
      | Error
  ): void;
}

/** Scope & lifecycle callbacks supplied once by `ControlStoreWorkerClient` at entry construction. */
interface CoreWriteEntryDeps<
  TOpening extends CoreWriteEntryOpening = CoreWriteEntryOpening,
  TRecovery = unknown,
> {
  readonly openings: Map<string, TOpening>;
  readonly fileAdmissions: Map<string, CoreWriteFileAdmission>;
  readonly nativeProductScope: typeof nativeProductScopeFn;
  readonly lightAppDbPath: (dataRoot: string, workspaceId: string, appId: string) => string;
  readonly controlCapabilityText: (
    input: Extract<ControlWorkerCommand, { operation: 'capability' }>['input']
  ) => { readonly byteLength: number } | undefined;
  readonly createAgentEnvironmentSnapshotPreparationError: (
    cause: ControlStoreWorkerError
  ) => AgentEnvironmentSnapshotPreparationError;
  readonly createItemDeltaProtocolError: (isNotServerWork: boolean) => Error;
  readonly isFileAdmissionError: (error: unknown) => boolean;
  readonly readPhysicalDatabaseIdentity: (path: string) => {
    readonly identity: string;
    readonly path: string;
    readonly file: { isFile(): boolean; readonly nlink: number | bigint };
  };
  readonly nanoHostStoreDescriptor: ServerOwnerDescriptor;
  readonly reserveScopeReadAcquisition: (path: string) => () => void;
  readonly runProducer: <T>(
    resource: Omit<OpenCommand, 'operation'> | undefined,
    operation: () => Promise<T>,
    publication?: PublicationIdentity,
    closeout?: CloseoutIdentity
  ) => Promise<T>;
  readonly serverOwnerUnavailable: <
    Owner extends 'server-work' | 'communication' | 'nanohost' | 'user',
  >(
    owner: Owner,
    error: unknown
  ) => StorageResult<Owner, never>;
  readonly openServerOwner: (
    dataRoot: string,
    descriptor: ServerOwnerDescriptor
  ) => Promise<StorageResult<'nanohost', unknown>>;
  readonly openDatabase: (
    input: Omit<OpenCommand, 'operation'>,
    recovery?: TRecovery,
    callOptions?: CoreWriteCallOptions
  ) => Promise<unknown>;
  readonly getClientPort: () => CoreWriteClientPort;
  readonly getOperationContext: () =>
    | {
        readonly active: boolean;
        readonly reservation: string | undefined;
        readonly progressCopy: CoreWriteProgressCopyCredit | undefined;
        readonly closeout: CoreWriteCloseoutCredit | undefined;
        readonly workspaceLeases: readonly CoreWriteWorkspaceLease[];
      }
    | undefined;
  readonly trackOperation: (
    operation: Promise<unknown>,
    workspaceLeases: readonly CoreWriteWorkspaceLease[]
  ) => void;
  readonly assertAccepting: () => void;
  readonly assertFrozenCall: (
    command: ControlWorkerCommand,
    recovery: TRecovery | undefined,
    opening: TOpening | undefined,
    isContinuingPending?: boolean
  ) => void;
  readonly assertFrozenWorkspaceWriter: (recovery: TRecovery) => void;
  readonly retainWorkspaceLease: (
    dataRoot: string,
    workspaceId: string,
    leases: CoreWriteWorkspaceLease[]
  ) => void;
  readonly isWorkspaceGateClosed: (dataRoot: string, workspaceId: string) => boolean;
  readonly retainParentWorkspaceLeases: (
    parents: readonly CoreWriteWorkspaceLease[],
    leases: CoreWriteWorkspaceLease[]
  ) => void;
  readonly closeoutCredit: (
    database: string,
    input: Extract<ControlWorkerCommand, { operation: 'capability' }>['input']
  ) => CoreWriteCloseoutCredit | undefined;
  readonly directNativeTurn: (
    command: ControlWorkerCommand
  ) => { readonly turnId: string | null } | undefined;
  readonly reservedInputBytes: (database: string | undefined) => number;
  readonly adjustProgressCopyBytes: (database: string, delta: number) => void;
  readonly reserveCapacity: (
    command: ControlWorkerCommand,
    opening: TOpening | undefined,
    inputBytes: number,
    materialBytes: number,
    allowCloseout: boolean
  ) => readonly NativeCapacityReservation[];
  readonly fileAdmissionForPath: (path: string) => CoreWriteFileAdmission | undefined;
  readonly admitUnscopedWriter: (path: string) => Promise<unknown>;
  readonly checkUnregisteredFrozenWriter: (recovery: TRecovery) => Promise<void>;
  readonly invalidateSchemaHandoff: (opening: TOpening | undefined) => void;
  readonly isCaptureReadRecovery: (recovery: TRecovery) => {
    readonly path: string;
    readonly identity: string;
    readonly captureDataRoot: string;
  } | null;
  readonly isUnregisteredBindingRecovery: (recovery: TRecovery) => boolean;
  readonly isWorkspaceCapturePinPost: (
    command: ControlWorkerCommand,
    recovery: TRecovery,
    activeHold: object | undefined
  ) => boolean;
  readonly isStoppingOrClosed: () => boolean;
  readonly holdCommunicationProducers: () => (() => void) | null;
  readonly awaitCommunicationProducers: () => Promise<void>;
  readonly hasActiveCommunicationProducers: () => boolean;
  readonly hasActiveServerWorkProducers: () => boolean;
  readonly suspendNanoHostJournalReceivers: () => void;
  readonly resumeNanoHostJournalReceivers: () => void;
}

interface PublicationIdentity {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly turnId: string;
}

interface CloseoutIdentity {
  readonly database: string;
  readonly callId: string;
}

/** Address and allowance of the one original-key readback for a keyed write (W8). */
interface PossibleCommitReadback {
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly deadline: AbsoluteMonotonicDeadline;
}

/** Readback already taken for a rejected keyed write, so no later receiver reads it again. */
const unknownRejectionReadbacks = new WeakMap<ControlStoreWorkerError, UnknownOutcomeReadback>();

/** Sealed Core write entry instance owned exclusively by `ControlStoreWorkerClient`. */
export interface CoreWriteEntry<
  TOpening extends CoreWriteEntryOpening = CoreWriteEntryOpening,
  TRecovery = unknown,
> {
  readonly hostPlacement: CoreHostPlacementRule;
  readonly reconciler: CoreWriteC1Reconciler;
  readonly reader: BoundedSnapshotReader;
  runOperation<T>(
    operation: () => Promise<T>,
    publication?: PublicationIdentity,
    closeout?: CloseoutIdentity
  ): Promise<T>;
  readUserSnapshot<Name extends Extract<CoreWriteReadQueryName, `user.${string}`>>(
    dataRoot: string,
    userId: string,
    queryName: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ): Promise<StorageResult<'user', CoreWriteReadQueryMap[Name]['result']>>;
  readServerWorkSnapshot<
    Name extends Extract<keyof CoreWriteReadQueryMap, `server-work.${string}`>,
  >(
    dataRoot: string,
    name: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ): Promise<StorageResult<'server-work', CoreWriteReadQueryMap[Name]['result']>>;
  userNotebookStage(
    dataRoot: string,
    input: import('./scoped-notebook-sql-codecs.js').UserNotebookStage
  ): Promise<null>;
  assertAdmitted(options?: CoreWriteCallOptions): void;
  isAdmitted(options?: CoreWriteCallOptions): boolean;
  awaitSupervised<T>(work: Promise<T>, options?: CoreWriteCallOptions): Promise<T>;
  execute(
    command: ControlWorkerCommand,
    args?: CoreWriteEntryExecuteArgs<TRecovery>
  ): Promise<SuccessReply>;
  executeSqlWrite(
    command: Extract<ControlWorkerCommand, { operation: 'write' }>,
    args?: CoreWriteEntryExecuteArgs<TRecovery>
  ): Promise<CoreWriteSqlOutcome>;
  executeWithOutcome<Op extends ControlWorkerCommand['operation'], TResult>(
    command: Extract<ControlWorkerCommand, { operation: Op }>,
    extractResult: (reply: Extract<SuccessReply, { operation: Op }>) => TResult,
    args?: CoreWriteEntryExecuteArgs<TRecovery>
  ): Promise<CoreWriteOperationOutcome<TResult>>;
  executeClassified<Op extends ControlWorkerCommand['operation']>(
    command: CoreWriteOperationCommand<Op>,
    callOptions?: CoreWriteCallOptions
  ): Promise<{
    readonly result: CoreWriteSubmitResult<CoreWriteOperationOkReply<Op>>;
    readonly inputDigest: string;
  }>;
  selectHostIndex(command: Omit<OpenCommand, 'operation'>): CoreWriteHostIndex;
  isHostIndexFailed(hostIndex: CoreWriteHostIndex): boolean;
  awaitHostIndexExited(hostIndex: CoreWriteHostIndex): Promise<void>;
  failHostIndex(hostIndex: CoreWriteHostIndex): void;
  isOpeningHostFailed(opening: TOpening | undefined): boolean;
  isAnyHostFailed(): boolean;
  awaitOpeningHostExited(opening: TOpening): Promise<void>;
  awaitOpeningHostReattach(opening: TOpening): Promise<void>;
  hasOpeningHostCapacity(opening: TOpening | undefined, reservation: object): boolean;
  failOpeningHost(opening: TOpening): void;
  failAndTerminateOpeningHost(opening: TOpening): Promise<void>;
  materialBytesFor(database: string | undefined): number;
  inputBytesFor(database: string | undefined): number;
  adjustBacking(database: string | undefined, inputDelta: number, materialDelta: number): void;
  outstandingCount(database: string): number;
  incrementOutstanding(database: string): void;
  releaseOutstanding(database: string): void;
  pendingTurnPublications(key: string): number;
  hasPendingForPath(physicalPath: string): boolean;
  coreJournalClassified: CoreWriteClientPort['coreJournalClassified'];
  copyPublicInput<T>(databaseKey: string, value: T): T;
  copyTurnPublicationInput<T>(value: T): T;
  estimateProgressCopyBytes(
    database: string,
    progressPublication: Extract<ControlWorkerCommand, { operation: 'item' }>['input'],
    target: Omit<OpenCommand, 'operation'>
  ): number;
  isValidOpenCommand(command: Omit<OpenCommand, 'operation'>): boolean;
  parseSchemaApplicationFacts(raw: unknown): ControlSchemaApplicationFacts;
  parseSchemaApplicationInput(raw: unknown): ControlSchemaApplicationInput;
  parseSchemaApplicationRefusal(raw: unknown): {
    readonly code: string;
    readonly message: string;
    readonly status: 400 | 403 | 409 | 503;
    readonly details?: unknown;
  };
  parseWorkspaceQueueInputWire(raw: unknown):
    | {
        readonly success: true;
        readonly data: Extract<
          ControlWorkerCommand,
          { operation: 'workspace-queue-input' }
        >['input'];
      }
    | { readonly success: false };
  pinInspectionConnection(dataRoot: string, targetId: string): HostTenureBinding | null;
  revokeConnectionCommands(connectionId: string): number;
  bindAdmittedNanoHostOwnerV2: CoreWriteClientPort['bindAdmittedNanoHostOwnerV2'];
  pumpNativeHandoffOutbox: CoreWriteClientPort['pumpNativeHandoffOutbox'];
  readHostCensus: CoreWriteClientPort['readHostCensus'];
  hasRootBackupHold(): boolean;
  activeDatabaseHold(database: string): CoreWriteDatabaseHold<TRecovery> | undefined;
  hasDatabaseHold(database: string): boolean;
  waitForDatabaseHoldReleased(database: string, options?: CoreWriteCallOptions): Promise<void>;
  hasConflictingBackupTicket(databases: readonly string[]): boolean;
  pauseForDataRootBackup(
    database?: string | readonly string[],
    rawOptions?: CoreWriteCallOptions
  ): Promise<() => void>;
  drainAndUnregisterOpeningReads(
    databaseKey: string,
    openingGeneration: OpeningGeneration
  ): Promise<void>;
  ownerSnapshot<Owner extends 'server-work' | 'communication'>(
    owner: Owner,
    opening: TOpening,
    available: () => boolean
  ): <Name extends Extract<keyof CoreWriteReadQueryMap, `${Owner}.${string}`>>(
    queryName: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ) => Promise<StorageResult<Owner, CoreWriteReadQueryMap[Name]['result']>>;
  readWorkspaceSnapshotAtRoot<
    Name extends Extract<keyof CoreWriteReadQueryMap, `workspace.${string}`>,
  >(
    dataRoot: string,
    workspaceId: string,
    queryName: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[Name]['result']>>;
  readNanoHostSnapshot<Name extends NanoHostSnapshotQuery>(
    dataRoot: string,
    queryName: Name,
    params: Readonly<CoreWriteReadQueryMap[Name]['params']>,
    signal?: AbortSignal
  ): Promise<StorageResult<'nanohost', CoreWriteReadQueryMap[Name]['result']>>;
  nanoHostProofPeers(database: string, root?: string): NanoHostProofPeers;
  readCoreSnapshotAtRoot<QueryName extends CoreWriteReadQueryName>(
    dataRoot: string,
    queryName: QueryName,
    params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
    timeoutMs?: number
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;
  shutdownHosts(input: {
    readonly drainMainReaders: (paths: readonly string[]) => Promise<void>;
    readonly closeWorkspaceReaders: () => void;
    readonly onFailures: (error: unknown) => void;
  }): Promise<readonly unknown[]>;
}

/**
 * Creates the single sealed Core write entry chassis for one `ControlStoreWorkerClient` lifetime.
 * Owns worker threads, the sole Main `.postMessage(` call, pending map, monotonic attempt IDs,
 * canonical semantic digest, internal decision cells/stage plans, supervision, and final ACK decode.
 */
export function createCoreWriteEntry<
  TOpening extends CoreWriteEntryOpening = CoreWriteEntryOpening,
  TRecovery = unknown,
>(deps: CoreWriteEntryDeps<TOpening, TRecovery>): CoreWriteEntry<TOpening, TRecovery> {
  const clientIncarnationId = randomUUID().slice(0, 12);
  let nextId = 0;
  let nextColdReadId = 0;
  let nextBackupTicketId = 0;

  const hosts: WriterHost[] = Array.from({ length: 5 }, (_, rawIndex): WriterHost => {
    const index = rawIndex as CoreWriteHostIndex;
    const incarnation = `host-${index}#1`;
    const exited = Promise.withResolvers<void>();
    const exitedByIncarnation = new Map<
      string,
      { exited: ReturnType<typeof Promise.withResolvers<void>>; terminated: boolean }
    >([[incarnation, { exited, terminated: false }]]);
    return {
      index,
      incarnationSeq: 1,
      incarnation,
      barrierEpoch: 0,
      worker: undefined,
      failed: false,
      backing: new Map(),
      pending: 0,
      capacity: new Set(),
      exited,
      exitedByIncarnation,
      terminated: false,
    };
  });

  const pending = new Map<number, PendingEntry<TRecovery>>();
  const pendingReceiptAcks = new Map<
    string,
    Map<
      string,
      { readonly requestKey: string; readonly acknowledgedAt: string; readonly expiresAt: string }
    >
  >();
  const DEFAULT_ACK_RETENTION_MS = 24 * 60 * 60 * 1000;
  const enqueueReceiptAck = (databaseKey: string, originalKey: CoreWriteOriginalKey): void => {
    let byKey = pendingReceiptAcks.get(databaseKey);
    if (!byKey) {
      byKey = new Map();
      pendingReceiptAcks.set(databaseKey, byKey);
    }
    const requestKey = formatCoreWriteReceiptKey(originalKey);
    if (byKey.has(requestKey)) return;
    const nowMs = Date.now();
    byKey.set(requestKey, {
      requestKey,
      acknowledgedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + DEFAULT_ACK_RETENTION_MS).toISOString(),
    });
  };
  const drainReceiptAcks = (
    databaseKey: string
  ):
    | readonly {
        readonly requestKey: string;
        readonly acknowledgedAt: string;
        readonly expiresAt: string;
      }[]
    | undefined => {
    const byKey = pendingReceiptAcks.get(databaseKey);
    if (!byKey || byKey.size === 0) return undefined;
    const batch: {
      readonly requestKey: string;
      readonly acknowledgedAt: string;
      readonly expiresAt: string;
    }[] = [];
    for (const [k, stamp] of byKey.entries()) {
      batch.push(stamp);
      byKey.delete(k);
      if (batch.length >= 64) break;
    }
    if (byKey.size === 0) pendingReceiptAcks.delete(databaseKey);
    return batch;
  };
  const requeueReceiptAcks = (
    databaseKey: string,
    batch:
      | readonly {
          readonly requestKey: string;
          readonly acknowledgedAt: string;
          readonly expiresAt: string;
        }[]
      | undefined
  ): void => {
    if (!batch || batch.length === 0) return;
    let byKey = pendingReceiptAcks.get(databaseKey);
    if (!byKey) {
      byKey = new Map();
      pendingReceiptAcks.set(databaseKey, byKey);
    }
    for (const stamp of batch) {
      if (!byKey.has(stamp.requestKey)) {
        byKey.set(stamp.requestKey, stamp);
      }
    }
  };
  // C1 (A1 / R6): Single owner for releasing a drained piggybacked ACK batch.
  // Returns the batch to the queue on EVERY path that does not observe a confirmed final ACK
  // (fail, complete without final reply, worker exit, post catch, protocol error, error reply).
  const releasePiggybackedReceiptAcks = (
    entry: PendingEntry<TRecovery>,
    committed: boolean
  ): void => {
    const batch = entry.piggybackedReceiptAcks;
    if (!batch) return;
    entry.piggybackedReceiptAcks = undefined;
    if (!committed && 'database' in entry.command && typeof entry.command.database === 'string') {
      requeueReceiptAcks(entry.command.database, batch);
    }
  };
  const outstanding = new Map<string, number>();
  const backing = new Map<string | undefined, DatabaseBacking>();
  const backupTickets = new Map<string, CoreWriteDatabaseHold<TRecovery>>();
  const transientInFlightReads = new Map<string, Set<Promise<unknown>>>();
  const nanoHostResultPorts = new WeakMap<WriterHost, MessagePort>();
  const armedWorkerSeamMessages = new Map<string, CoreWriteTestSeamControlMessage>();
  const connectionRegistry = new CoreWriteC1ConnectionRegistry();
  const commitWaiters = new Map<string, Set<() => void>>();
  const emitSharedCommitNotice = (database: string) => {
    for (const notify of commitWaiters.get(database) ?? []) queueMicrotask(notify);
  };
  const publicationBarrierByDataRoot = new Map<
    string,
    BindAdmittedNanoHostOwnerV2Input['publicationBarrier']
  >();

  // SOLE Main-thread `.postMessage(` site across the entire codebase (R1, Rule c).
  const postRaw = (
    target: Worker | MessagePort,
    message: unknown,
    transferList?: readonly ArrayBuffer[]
  ): void => {
    target.postMessage(message, [...(transferList ?? [])]);
  };

  const postToWorkerHost = (
    host: WriterHost,
    portKind: CoreWritePortKind,
    message: unknown,
    transferList: readonly ArrayBuffer[] = []
  ): void => {
    const targetPort = portKind === 'nanohost-result' ? nanoHostResultPorts.get(host) : host.worker;
    if (!targetPort) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    postRaw(targetPort, message, transferList);
  };

  const broadcastTestSeamControl = (message: CoreWriteTestSeamControlMessage): void => {
    for (const host of hosts) {
      if (!host.worker || host.failed || host.terminated) continue;
      try {
        postToWorkerHost(host, 'ordinary', message);
      } catch {
        // Worker exited concurrently; ignore test-seam broadcast failure.
      }
    }
  };

  const readWorkerClient = new CoreWriteC1ReadWorkerClient((worker, message) => {
    postRaw(worker, message);
    if (message.kind === 'read-snapshot' && snapshotOwner(message.request.queryName) === 'core')
      testSeamsController.notifyCoreSnapshot(message.request.queryName);
  });

  const collectRuntimeQueueScalars = () => {
    let maxInputBytes = 0;
    let totalInputBytes = 0;
    let maxMaterialBytes = 0;
    let totalMaterialBytes = 0;
    for (const entry of backing.values()) {
      if (entry.inputBytes > maxInputBytes) maxInputBytes = entry.inputBytes;
      totalInputBytes += entry.inputBytes;
      if (entry.materialBytes > maxMaterialBytes) maxMaterialBytes = entry.materialBytes;
      totalMaterialBytes += entry.materialBytes;
    }
    let maxOutstandingPerDatabase = 0;
    let outstandingTotal = 0;
    for (const count of outstanding.values()) {
      if (count > maxOutstandingPerDatabase) maxOutstandingPerDatabase = count;
      outstandingTotal += count;
    }
    return {
      maxInputBytes,
      totalInputBytes,
      maxMaterialBytes,
      totalMaterialBytes,
      maxOutstandingPerDatabase,
      outstandingTotal,
      pendingNativeRequests: pending.size,
    };
  };

  const emitRuntimeQueueSample = (source: 'outstanding' | 'pending' | 'backing'): void => {
    if (!hasCoreWriteEntryRuntimeObservers()) return;
    emitCoreWriteEntryRuntimeObservation({
      kind: 'queue-sample',
      source,
      ...collectRuntimeQueueScalars(),
    });
  };

  const readRuntimeQueueSnapshot = (): CoreWriteEntryQueueSnapshot => ({
    ...collectRuntimeQueueScalars(),
    liveHosts: hosts.flatMap((host) =>
      host.worker && !host.terminated && host.worker.threadId > 0
        ? [
            {
              hostIndex: host.index,
              hostIncarnation: host.incarnation,
              threadId: host.worker.threadId,
            },
          ]
        : []
    ),
  });

  const adjustBacking = (
    database: string | undefined,
    inputDelta: number,
    materialDelta: number,
    host?: WriterHost
  ): void => {
    for (const entries of host ? [backing, host.backing] : [backing]) {
      const current = entries.get(database) ?? { inputBytes: 0, materialBytes: 0 };
      const inputBytes = Math.max(0, current.inputBytes + inputDelta);
      const materialBytes = Math.max(0, current.materialBytes + materialDelta);
      if (inputBytes === 0 && materialBytes === 0) entries.delete(database);
      else entries.set(database, { inputBytes, materialBytes });
    }
    emitRuntimeQueueSample('backing');
  };

  const releaseOutstanding = (database: string): void => {
    const remaining = (outstanding.get(database) ?? 1) - 1;
    if (remaining <= 0) outstanding.delete(database);
    else outstanding.set(database, remaining);
    emitRuntimeQueueSample('outstanding');
  };

  const ticketCoversDatabase = (
    ticket: CoreWriteDatabaseHold<TRecovery>,
    database: string
  ): boolean => ticket.databases === undefined || ticket.databases.has(database);

  const ticketConflictsWithTargets = (
    ticket: CoreWriteDatabaseHold<TRecovery>,
    targetDatabases: ReadonlySet<string> | undefined,
    workspacePrefix?: string
  ): boolean => {
    if (targetDatabases === undefined || ticket.databases === undefined) return true;
    if (workspacePrefix && [...ticket.databases].some((key) => key.startsWith(workspacePrefix)))
      return true;
    for (const db of targetDatabases) {
      if (ticket.databases.has(db)) return true;
    }
    return false;
  };

  const hasRootBackupHold = (): boolean => {
    for (const ticket of backupTickets.values()) {
      if (
        ticket.databases === undefined &&
        (ticket.state === 'draining' || ticket.state === 'held')
      ) {
        return true;
      }
    }
    return false;
  };

  const activeDatabaseHold = (database: string): CoreWriteDatabaseHold<TRecovery> | undefined => {
    for (const ticket of backupTickets.values()) {
      if (
        ticket.databases !== undefined &&
        ticket.databases.has(database) &&
        (ticket.state === 'draining' || ticket.state === 'held')
      ) {
        return ticket;
      }
    }
    return undefined;
  };

  const hasDatabaseHold = (database: string): boolean => activeDatabaseHold(database) !== undefined;

  const waitForDatabaseHoldReleased = async (
    database: string,
    options?: CoreWriteCallOptions
  ): Promise<void> => {
    while (hasConflictingBackupTicket([database])) {
      const hold = [...backupTickets.values()].find(
        (ticket) => ticket.state !== 'waiting' && ticketCoversDatabase(ticket, database)
      );
      if (hold) await awaitSupervised(hold.released, options);
    }
  };

  const hasConflictingBackupTicket = (databases: readonly string[]): boolean => {
    const dbSet = new Set(databases);
    for (const ticket of backupTickets.values()) {
      if (ticket.state !== 'draining' && ticket.state !== 'held') continue;
      if (ticketConflictsWithTargets(ticket, dbSet)) return true;
    }
    return false;
  };

  const hasInFlightReadsForTicket = (ticket: CoreWriteDatabaseHold<TRecovery>): boolean => {
    for (const opening of deps.openings.values()) {
      if (opening.inFlightReads.size === 0) continue;
      if (ticketCoversDatabase(ticket, opening.command.database)) return true;
    }
    for (const [databaseKey, reads] of transientInFlightReads) {
      if (reads.size === 0) continue;
      if (ticketCoversDatabase(ticket, databaseKey)) return true;
    }
    return false;
  };

  const completeBackupDrain = (): void => {
    for (const ticket of backupTickets.values()) {
      if (
        ticket.state !== 'draining' ||
        !ticket.drain ||
        [...pending.values()].some(
          (entry) =>
            entry.posted &&
            ticketConflictsWithTargets(ticket, entry.databases, entry.workspacePrefix)
        ) ||
        hasInFlightReadsForTicket(ticket)
      )
        continue;
      const done = ticket.drain;
      ticket.drain = undefined;
      done();
    }
  };

  const retainedPeerQueries = {
    'nanohost.core-workspace-historical-package': true,
    'nanohost.core-workspace-retiring-proof': true,
  } as const;
  const workspacePeerQueries = {
    ...retainedPeerQueries,
    'nanohost.core-workspace-refusal-anchor': true,
    'nanohost.core-workspace-unknown-image': true,
    'nanohost.core-workspace-provenance': true,
    'nanohost.core-workspace-carriage': true,
    'nanohost.core-workspace-steer': true,
    'nanohost.core-workspace-revocation': true,
    'nanohost.core-workspace-comparison': true,
    'nanohost.core-workspace-file-authority': true,
    'nanohost.core-workspace-file-effect': true,
    'nanohost.core-workspace-fixed-effect': true,
    'nanohost.core-workspace-retirement-admission': true,
    'nanohost.core-workspace-provider-authority': true,
    'nanohost.core-workspace-provider-effect': true,
    'nanohost.core-workspace-member-close': true,
    'nanohost.core-workspace-release-proof': true,
    'nanohost.core-workspace-create-proof': true,
    'nanohost.core-workspace-cleanup-create': true,
    'nanohost.core-workspace-cleanup-observation': true,
    'nanohost.core-workspace-unused-preparation': true,
    'nanohost.core-workspace-create-pending': true,
    'nanohost.core-workspace-preparation-occurrence': true,
    'nanohost.core-workspace-never-submitted': true,
    'nanohost.core-workspace-image-release': true,
    'nanohost.core-workspace-slot': true,
    'nanohost.core-workspace-run': true,
    'nanohost.core-workspace-baseline': true,
    'nanohost.core-workspace-prebind': true,
    'nanohost.core-workspace-storage-audience': true,
    'nanohost.core-workspace-close-replay': true,
    'nanohost.core-workspace-login-departure': true,
    'nanohost.core-workspace-login-thread': true,
    'nanohost.core-workspace-transcript': true,
    'nanohost.core-workspace-login-open': true,
    'nanohost.core-workspace-collection': true,
    'nanohost.core-workspace-collection-effect': true,
    'nanohost.core-workspace-epoch': true,
  } satisfies Record<Extract<CoreWriteReadQueryName, `nanohost.core-workspace-${string}`>, true>;

  const workspaceReadOpening = async (
    dataRoot: string,
    workspaceId: string,
    options: CoreWriteCallOptions
  ) => {
    const scope = deps.nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
    const database = `workspace:${scope.path}`;
    if (!deps.openings.get(database)?.acknowledged) {
      await deps.openDatabase(
        {
          database,
          path: scope.path,
          create: false,
          initialize: 'workspace',
          dataRoot,
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        },
        undefined,
        options
      );
    }
    const opening = deps.openings.get(database);
    if (!opening?.acknowledged) throw new ControlStoreWorkerError('not-open', 'not-committed');
    return { database, opening };
  };

  const footprintCovers = (footprint: CommandFootprint, database: string): boolean =>
    footprint.databases.has(database) ||
    (footprint.workspacePrefix !== undefined && database.startsWith(footprint.workspacePrefix));

  const settlementOf = (entry: PendingEntry<TRecovery>): Promise<void> => {
    entry.settlement ??= Promise.withResolvers<void>();
    return entry.settlement.promise;
  };

  // The Read Worker does not share the writer FIFO. Only posted commands can hold a peer.
  // A posted command must never depend on a Main read of its own held peer to finish.
  const activePeerHold = (keys: readonly string[]): Promise<void> | undefined => {
    for (const entry of pending.values()) {
      const { command } = entry;
      if (
        !entry.posted ||
        !('database' in command) ||
        (command.operation === 'schema-application' && !entry.physicalForecasted)
      )
        continue;
      for (const key of keys) {
        if (key !== command.database && key !== entry.lifecycleOnly && footprintCovers(entry, key))
          return settlementOf(entry);
      }
    }
    return undefined;
  };

  // After writer exit the original Epoch intent is evidence only. Isolation still fences successors.
  const canInspectEpochIntent = (host: WriterHost, name: CoreWriteReadQueryName) => {
    if (name !== 'nanohost.epoch-invalidation') return false;
    const isolated = reconciler.getIsolationRecord(host.index);
    return (
      !!isolated && host.exitedByIncarnation.get(isolated.hostIncarnation)?.terminated === true
    );
  };

  const submitRead = (async (
    input:
      | {
          readonly kind: 'snapshot';
          readonly trackDatabaseKey?: string | undefined;
          readonly opening: {
            readonly databaseKey: string;
            readonly path: string;
            readonly identity?: string | undefined;
            readonly openingGeneration: OpeningGeneration;
            readonly dataRoot?: string | undefined;
          };
          readonly request: BoundedSnapshotReadRequest<CoreWriteReadQueryName>;
        }
      | {
          readonly kind: 'product-readback';
          readonly opening?:
            | {
                readonly databaseKey: string;
                readonly path: string;
                readonly identity?: string | undefined;
                readonly openingGeneration: OpeningGeneration;
                readonly dataRoot?: string | undefined;
              }
            | undefined;
          readonly databaseKey: string;
          readonly originalKey: CoreWriteOriginalKey;
          readonly inputDigest: string;
          readonly frozenCommand?: unknown;
          readonly expectedProductDigest?: string | undefined;
          readonly writerRealEndObserved: boolean;
          readonly attemptStartedAtMs?: number | undefined;
          readonly deadline: AbsoluteMonotonicDeadline;
        },
    signal?: AbortSignal,
    admittedUser?: TOpening
  ) => {
    const trackKey =
      input.kind === 'product-readback'
        ? input.databaseKey
        : (input.trackDatabaseKey ?? input.opening.databaseKey);
    const deadline = input.kind === 'product-readback' ? input.deadline : input.request.deadline;
    const options = { signal, deadline };
    // Pin the owner before resolving any peer or waiting behind a backup ticket.
    const opening = deps.openings.get(trackKey);
    const inspectEpochIntent =
      input.kind === 'snapshot' &&
      opening !== undefined &&
      canInspectEpochIntent(hosts[opening.hostIndex]!, input.request.queryName);
    const transient = input.kind === 'snapshot' && input.trackDatabaseKey !== undefined;
    try {
      // Every peer shares this physical read flight. Resolve names only from the admitted root.
      const peers: CoreWriteEntryOpening[] = [];
      let cut: RetainedReadCut | undefined;
      let cold:
        | { key: string; binding: import('./nanohost-core-reads.js').VerifiedReadOpening }
        | undefined;
      if (input.kind === 'snapshot') {
        const { queryName, params } = input.request;
        const root = input.opening.dataRoot;
        const retainedCapture = queryName.startsWith('core.retained-capture-');
        const corePrimary = queryName === 'core.capture-gate' || retainedCapture;
        const capture =
          queryName === 'core.capture-gate' || queryName === 'nanohost.capture-gate'
            ? (params as CoreWriteReadQueryMap['nanohost.capture-gate']['params'])
            : queryName === 'nanohost.workspace-reconciliation' &&
                'attemptId' in params &&
                params.attemptId
              ? { attemptId: params.attemptId }
              : undefined;
        let retainedId: string | undefined;
        if (retainedCapture) {
          if (!Array.isArray(params) || typeof params[0] !== 'string')
            throw new ControlStoreWorkerError('invalid-request', 'not-committed');
          retainedId = params[0];
        }
        if (capture) {
          const discovery = await submitRead(
            {
              ...input,
              request: {
                ...input.request,
                queryName: corePrimary ? 'core.capture-anchor-ids' : 'nanohost.capture-anchor-ids',
                params: capture,
              },
            },
            signal
          );
          if (discovery.state !== 'value') return discovery;
          cut = { anchors: discovery.value };
          retainedId = discovery.value[0]?.workspaceId;
          if (discovery.value.some((anchor) => anchor.workspaceId !== retainedId))
            return {
              state: 'failed-verification',
              reason: 'Capture anchors disagree on the Workspace.',
            };
        }
        if (queryName.startsWith('nanohost.core-') || retainedId !== undefined) {
          if (!root) throw new ControlStoreWorkerError('unavailable', 'not-committed');
          const core = corePrimary ? undefined : deps.openings.get('core:' + coreDbPath(root));
          if (!corePrimary && !core?.acknowledged)
            throw new ControlStoreWorkerError('unavailable', 'not-committed');
          if (core) peers.push(core);
          const identity = core?.identity;
          const openingGeneration = core?.openingGeneration;
          if (Object.hasOwn(workspacePeerQueries, queryName)) {
            if (!Array.isArray(params) || typeof params[0] !== 'string')
              throw new ControlStoreWorkerError('invalid-request', 'not-committed');
            if (Object.hasOwn(retainedPeerQueries, queryName)) retainedId = params[0];
            else peers.push((await workspaceReadOpening(root, params[0], options)).opening);
          }
          if (retainedId !== undefined) {
            if (!WorkspaceIdSchema.safeParse(retainedId).success)
              return {
                state: 'failed-verification',
                reason: 'Invalid retained Workspace identity.',
              };
            // Select the generation on the Worker. Never open or migrate a retiring
            // Workspace to obtain a read peer. A transient registration is private to this flight.
            const registry = await submitRead(
              {
                kind: 'snapshot',
                ...(corePrimary && input.trackDatabaseKey
                  ? { trackDatabaseKey: input.trackDatabaseKey }
                  : {}),
                opening: core
                  ? {
                      databaseKey: core.command.database,
                      path: core.path,
                      identity: core.identity,
                      openingGeneration: core.openingGeneration,
                      dataRoot: root,
                    }
                  : input.opening,
                request: {
                  commandClass: 'read',
                  databaseKey: core?.command.database ?? input.opening.databaseKey,
                  expectedOpeningGeneration:
                    core?.openingGeneration ?? input.opening.openingGeneration,
                  queryName: 'core.workspace-writer-registry',
                  params: { workspaceId: retainedId },
                  deadline,
                },
              },
              signal
            );
            if (registry.state !== 'value') return registry;
            const selected = registry.value;
            const generation = selected ? selected.generation : 1;
            if (generation === null || (selected && selected.workspaceId !== retainedId))
              return {
                state: 'unavailable',
                kind: 'opening-mismatch',
                reason: 'Workspace generation is unavailable.',
              };
            const workspace = {
              workspaceId: retainedId,
              generation,
              revision: selected?.registryRevision ?? 0,
              status: selected?.status,
            };
            cut = { ...cut, workspace };
            const path = workspaceGenerationPath(
              resolveDataRootPath(root, 'workspaces', retainedId),
              retainedId,
              generation
            );
            const key = 'workspace:' + path;
            const existing = deps.openings.get(key);
            if (existing) peers.push(existing);
            else {
              const file = await lstat(path, { bigint: true }).catch(() => undefined);
              if (
                !file?.isFile() ||
                file.nlink !== 1n ||
                (await realpath(path).catch(() => null)) !== path
              )
                return {
                  state: 'unavailable',
                  kind: 'not-open',
                  reason: 'Retained Workspace database is unavailable.',
                };
              cold = {
                key,
                binding: {
                  databaseKey: `cold-read:${key}:${++nextColdReadId}`,
                  path,
                  dataRoot: root,
                  identity: `${file.dev}:${file.ino}`,
                  openingGeneration: 1 as OpeningGeneration,
                },
              };
            }
          }
          if (core && (core.identity !== identity || core.openingGeneration !== openingGeneration))
            throw new ControlStoreWorkerError('unavailable', 'not-committed');
        }
      }
      const bindings = peers.map((peer) => {
        if (!peer.identity) throw new ControlStoreWorkerError('unavailable', 'not-committed');
        return {
          databaseKey: peer.command.database,
          path: peer.path,
          identity: peer.identity,
          openingGeneration: peer.openingGeneration,
          dataRoot: peer.command.dataRoot,
        };
      });
      const keys = [trackKey, ...bindings.map((b) => b.databaseKey)];
      if (cold) keys.push(cold.key);
      // Product readback may be the recovery operation for a failed writer.
      const current = (
        owner: CoreWriteEntryOpening,
        binding: { identity?: string | undefined; openingGeneration: OpeningGeneration }
      ) =>
        owner.acknowledged &&
        deps.openings.get(owner.command.database) === owner &&
        owner.identity === binding.identity &&
        owner.openingGeneration === binding.openingGeneration &&
        (input.kind === 'product-readback' ||
          (owner === opening && inspectEpochIntent) ||
          (!hosts[owner.hostIndex]!.failed && !reconciler.isHostIsolated(owner.hostIndex)));
      const registeredSetCurrent = () =>
        (transient
          ? !deps.openings.has(trackKey)
          : !!opening && !!input.opening && current(opening, input.opening)) &&
        (!cold || !deps.openings.has(cold.key)) &&
        (!cut?.workspace ||
          !deps.isWorkspaceGateClosed(input.opening!.dataRoot!, cut.workspace.workspaceId)) &&
        peers.every((peer, index) => current(peer, bindings[index]!));
      for (;;) {
        assertAdmitted(options);
        if (
          !registeredSetCurrent() ||
          ((opening?.retirement || opening?.closing) && opening !== admittedUser) ||
          peers.some((peer) => peer.retirement || peer.closing)
        )
          throw new ControlStoreWorkerError('unavailable', 'not-committed');
        const blocked = keys.find((key) => hasConflictingBackupTicket([key]));
        if (blocked) {
          await waitForDatabaseHoldReleased(blocked, options);
          continue;
        }
        const hold = activePeerHold(keys);
        if (!hold) break;
        await awaitSupervised(hold, options);
      }

      // Admission and registration are synchronous. A caller stop cannot release a physical flight.
      const reads =
        opening?.inFlightReads ??
        transientInFlightReads.get(trackKey) ??
        new Set<Promise<unknown>>();
      if (!opening) transientInFlightReads.set(trackKey, reads);
      const flight = Promise.withResolvers<unknown>();
      reads.add(flight.promise);
      if (cold) {
        const flights = transientInFlightReads.get(cold.key) ?? new Set<Promise<unknown>>();
        transientInFlightReads.set(cold.key, flights);
        flights.add(flight.promise);
      }
      for (const peer of peers) peer.inFlightReads.add(flight.promise);
      const release = () => {
        for (const peer of peers) peer.inFlightReads.delete(flight.promise);
        if (cold) {
          const flights = transientInFlightReads.get(cold.key);
          flights?.delete(flight.promise);
          if (!flights?.size) transientInFlightReads.delete(cold.key);
        }
        reads.delete(flight.promise);
        if (!opening && !reads.size) transientInFlightReads.delete(trackKey);
        completeBackupDrain();
      };
      flight.promise.then(release, release);
      const dispatch = async () => {
        try {
          const result = await (input.kind === 'snapshot'
            ? readWorkerClient.readSnapshot(
                input.opening,
                input.request,
                signal,
                cold ? [...bindings, cold.binding] : bindings,
                cut
              )
            : readWorkerClient.readProductReadback({
                opening: input.opening,
                databaseKey: input.databaseKey,
                originalKey: input.originalKey,
                inputDigest: input.inputDigest,
                frozenCommand: input.frozenCommand,
                expectedProductDigest: input.expectedProductDigest,
                writerRealEndObserved: input.writerRealEndObserved,
                attemptStartedAtMs: input.attemptStartedAtMs,
                deadline: input.deadline,
              }));
          // A result belongs to the exact registered opening set, not a successor on the same path.
          if (input.kind !== 'product-readback' && !registeredSetCurrent())
            return {
              state: 'unavailable',
              kind: 'opening-mismatch',
              reason: 'Snapshot opening changed before delivery.',
            };
          return result;
        } finally {
          if (cold)
            await readWorkerClient.drainAndUnregisterOpening(
              cold.binding.databaseKey,
              cold.binding.openingGeneration
            );
          if (transient)
            await readWorkerClient.drainAndUnregisterOpening(
              input.opening.databaseKey,
              input.opening.openingGeneration
            );
        }
      };
      flight.resolve(dispatch());
      return await awaitSupervised(flight.promise, options);
    } catch (error) {
      if (!(error instanceof ControlStoreWorkerError)) throw error;
      try {
        logRedactedErrorCause('replaced_error', error);
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return input.kind === 'product-readback'
        ? { kind: 'still-unknown', originalKey: input.originalKey, reason: 'incomplete-history' }
        : {
            state: 'unavailable',
            kind: signal?.aborted ? 'closing' : 'busy-timeout',
            reason: 'Snapshot admission ended.',
          };
    }
  }) as {
    <QueryName extends CoreWriteReadQueryName>(
      input: {
        readonly kind: 'snapshot';
        readonly trackDatabaseKey?: string | undefined;
        readonly opening: {
          readonly databaseKey: string;
          readonly path: string;
          readonly identity?: string | undefined;
          readonly openingGeneration: OpeningGeneration;
          readonly dataRoot?: string | undefined;
        };
        readonly request: BoundedSnapshotReadRequest<QueryName>;
      },
      signal?: AbortSignal,
      admittedUser?: TOpening
    ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;
    (input: {
      readonly kind: 'product-readback';
      readonly opening?:
        | {
            readonly databaseKey: string;
            readonly path: string;
            readonly identity?: string | undefined;
            readonly openingGeneration: OpeningGeneration;
            readonly dataRoot?: string | undefined;
          }
        | undefined;
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly frozenCommand?: unknown;
      readonly expectedProductDigest?: string | undefined;
      readonly writerRealEndObserved: boolean;
      readonly attemptStartedAtMs?: number | undefined;
      readonly deadline: AbsoluteMonotonicDeadline;
    }): ReturnType<CoreWriteC1ReadWorkerClient['readProductReadback']>;
  };

  const reconciler = new CoreWriteC1Reconciler({
    listPossiblyDeliveredCommandIds: (hostIndex) => {
      const ids: string[] = [];
      for (const [id, entry] of pending) {
        if (entry.host.index === hostIndex && entry.posted) ids.push(String(id));
      }
      return ids;
    },
    getHostIncarnation: (hostIndex) => hosts[hostIndex]!.incarnation,
    isHostExited: (hostIncarnation) => {
      for (const host of hosts) {
        const tracker = host.exitedByIncarnation.get(hostIncarnation);
        if (tracker) return tracker.terminated;
      }
      return false;
    },
    awaitHostExit: async (hostIncarnation) => {
      for (const host of hosts) {
        const tracker = host.exitedByIncarnation.get(hostIncarnation);
        if (tracker) {
          await tracker.exited.promise;
          return;
        }
      }
    },
    hostIndexForDatabase: (databaseKey) => deps.openings.get(databaseKey)?.hostIndex,
    hasLiveInFlight: (hostIndex, databaseKey, originalKey) => {
      for (const entry of pending.values()) {
        if (entry.host.index !== hostIndex) continue;
        if ('database' in entry.command && entry.command.database !== databaseKey) continue;
        if (
          entry.originalKey.kind === originalKey.kind &&
          entry.originalKey.scope === originalKey.scope &&
          entry.originalKey.key === originalKey.key
        ) {
          return true;
        }
      }
      return false;
    },
    executeProductReadback: ({
      databaseKey,
      originalKey,
      inputDigest,
      expectedProductDigest,
      workerRealExitObserved,
      attemptStartedAtMs,
      deadline,
    }) => {
      const opening = deps.openings.get(databaseKey);
      const verifiedOpening =
        opening?.acknowledged && !opening.closing && opening.path
          ? {
              databaseKey: opening.command.database,
              path: opening.path,
              identity: opening.identity,
              openingGeneration: opening.openingGeneration,
              dataRoot: opening.command.dataRoot,
            }
          : undefined;
      return submitRead({
        kind: 'product-readback',
        opening: verifiedOpening,
        databaseKey,
        originalKey,
        inputDigest,
        frozenCommand: undefined,
        expectedProductDigest,
        writerRealEndObserved: workerRealExitObserved,
        attemptStartedAtMs,
        deadline,
      });
    },
  });

  const pumpNativeHandoffOutbox: CoreWriteClientPort['pumpNativeHandoffOutbox'] = async (
    rawInput
  ) => {
    const frozen = copyPublicInput('control-store', rawInput);
    const { databaseKey, targetId, objectId, handoffKind } = frozen;
    const opening = deps.openings.get(databaseKey);
    let nanoHostOwnerIdentity: string | undefined;
    if (opening?.command.dataRoot) {
      for (const candidate of deps.openings.values()) {
        if (
          candidate.acknowledged &&
          candidate.identity &&
          candidate.command.dataRoot === opening.command.dataRoot &&
          candidate.command.serverOwner?.owner === 'nanohost' &&
          !candidate.retirement &&
          hosts[candidate.hostIndex]?.failed !== true &&
          !hasRootBackupHold()
        ) {
          nanoHostOwnerIdentity = candidate.identity;
          break;
        }
      }
    }
    const outcome = await executeWithOutcome<'core-journal', string | null>(
      {
        operation: 'core-journal',
        database: databaseKey,
        input: {
          kind: '__internal-pump-native-handoff-outbox',
          targetId,
          objectId,
          handoffKind,
        },
        ...(nanoHostOwnerIdentity ? { context: { nanoHostOwnerIdentity } } : {}),
      },
      (reply) => reply.result,
      {
        callOptions: {
          deadline: deadlineFromTimeoutMs(10_000),
        },
      }
    );
    return outcome.result;
  };

  const pendingHostCensusQueries = new Map<
    number,
    {
      readonly host: WriterHost;
      readonly resolve: (census: CoreWriteWireHostCensusReplyMessage['census']) => void;
      readonly reject: (error: unknown) => void;
      readonly cleanup?: (() => void) | undefined;
    }
  >();
  let nextHostCensusQueryId = 1;

  const readHostCensus: CoreWriteClientPort['readHostCensus'] = async (rawInput) => {
    if (
      rawInput === null ||
      typeof rawInput !== 'object' ||
      types.isProxy(rawInput) ||
      (Object.getPrototypeOf(rawInput) !== Object.prototype &&
        Object.getPrototypeOf(rawInput) !== null)
    ) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const ownKeys = Reflect.ownKeys(rawInput);
    const allowedCensusKeys = new Set<PropertyKey>(['databaseKey', 'targetId', 'signal']);
    const extracted: { databaseKey?: unknown; targetId?: unknown; signal?: unknown } = {};
    for (const key of ownKeys) {
      const desc = Object.getOwnPropertyDescriptor(rawInput, key);
      if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      if (!allowedCensusKeys.has(key)) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      extracted[key as 'databaseKey' | 'targetId' | 'signal'] = desc.value;
    }
    if (
      typeof extracted.databaseKey !== 'string' ||
      extracted.databaseKey.length === 0 ||
      typeof extracted.targetId !== 'string' ||
      extracted.targetId.length === 0 ||
      (extracted.signal !== undefined && !(extracted.signal instanceof AbortSignal))
    ) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const { databaseKey, targetId, signal } = extracted as {
      databaseKey: string;
      targetId: string;
      signal?: AbortSignal | undefined;
    };
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Host census read aborted.');
    }
    const opening = deps.openings.get(databaseKey);
    const host = opening ? hosts[opening.hostIndex] : undefined;
    if (!opening || !host?.worker || host.failed) return null;
    const queryId = nextHostCensusQueryId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        pendingHostCensusQueries.delete(queryId);
        reject(signal?.reason ?? new Error('Host census read aborted.'));
      };
      const abort = signal ? addAbortListener(signal, onAbort) : undefined;
      const cleanup = () => abort?.[Symbol.dispose]();
      if (signal?.aborted) return onAbort();
      pendingHostCensusQueries.set(queryId, {
        host,
        resolve: (census) => {
          cleanup?.();
          resolve(census);
        },
        reject: (error) => {
          cleanup?.();
          reject(error);
        },
        cleanup,
      });
      const message: CoreWriteWireHostCensusQueryMessage = {
        kind: 'core-write-host-census-query',
        protocolVersion: CONTROL_WORKER_VERSION,
        queryId,
        database: databaseKey,
        targetId,
      };
      try {
        host.worker!.ref();
        postRaw(host.worker!, message);
      } catch (error) {
        pendingHostCensusQueries.delete(queryId);
        cleanup?.();
        reject(error);
      }
    });
  };

  const testSeamsController = new CoreWriteC1TestSeamController(reconciler, {
    postLockRelease: (worker) => {
      postRaw(worker, 'release');
    },
    sendPauseArm: (handleId, cutpoint, gateBuffer, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'arm-pause',
        handleId,
        cutpoint,
        ...(target ? { target } : {}),
        gateBuffer,
      };
      armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendPauseRelease: (handleId) => {
      armedWorkerSeamMessages.delete(handleId);
    },
    sendPauseDisarm: (handleId) => {
      armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'disarm-pause',
        handleId,
      });
    },
    sendKillArm: (handleId, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'arm-kill-after-commit',
        handleId,
        target,
      };
      armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendKillDisarm: (handleId) => {
      armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'disarm-kill-after-commit',
        handleId,
      });
    },
    sendDropReplyArm: (handleId, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'arm-drop-reply',
        handleId,
        target,
      };
      armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendDropReplyDeliver: (handleId) => {
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'deliver-late-reply',
        handleId,
      });
    },
    sendDropReplyDisarm: (handleId) => {
      armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: CONTROL_WORKER_VERSION,
        action: 'disarm-drop-reply',
        handleId,
      });
    },
  });
  const unbindTestSeams = bindCoreWriteTestSeams(testSeamsController);
  const unbindRuntimeSnapshot = bindCoreWriteEntryRuntimeSnapshot(readRuntimeQueueSnapshot);

  const allocateCommandId = (): number => {
    const seeded = testSeamsController.consumeSeededCommandId();
    if (seeded !== null) {
      if (seeded >= nextId) {
        nextId = seeded + 1;
      }
      return seeded;
    }
    return nextId++;
  };

  // Check the runtime call too: JavaScript callers do not carry the port's query union.
  const snapshotOwner = (name: CoreWriteReadQueryName) => {
    if (typeof name !== 'string') return null;
    if (
      name === 'nanohost.desired-object' ||
      name === 'nanohost.desired-set' ||
      name === 'nanohost.object-blob'
    )
      return 'core';
    if (name.startsWith('core.')) return 'core';
    if (name.startsWith('workspace.')) return 'workspace';
    if (name.startsWith('user.')) return 'user';
    if (name.startsWith('nanohost.')) return 'nanohost';
    if (name.startsWith('communication.')) return 'communication';
    if (name.startsWith('server-work.')) return 'server-work';
    return null;
  };

  const executeBoundedSnapshotRead = async <QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal,
    admittedUser?: TOpening
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> => {
    if (signal?.aborted) {
      return { state: 'unavailable', kind: 'closing', reason: 'Read signal aborted.' };
    }
    if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
      return { state: 'unavailable', kind: 'busy-timeout', reason: 'Read deadline expired.' };
    }
    const opening = deps.openings.get(request.databaseKey);
    if (!opening?.acknowledged) {
      return { state: 'unavailable', kind: 'not-open', reason: 'Database is not open.' };
    }
    if ((opening.retirement || opening.closing) && opening !== admittedUser) {
      return { state: 'unavailable', kind: 'closing', reason: 'Database opening is retiring.' };
    }
    if (opening.openingGeneration !== request.expectedOpeningGeneration) {
      return {
        state: 'unavailable',
        kind: 'opening-mismatch',
        reason: 'Opening generation does not match expected generation.',
      };
    }
    const host = hosts[opening.hostIndex]!;
    const recovering = host.failed || reconciler.isHostIsolated(host.index);
    if (recovering && !canInspectEpochIntent(host, request.queryName)) {
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: 'Owning host requires recovery.',
      };
    }
    if (
      snapshotOwner(request.queryName) !==
      (opening.command.serverOwner?.owner ?? opening.command.initialize)
    )
      return {
        state: 'failed-verification',
        reason: 'Snapshot query does not belong to this opening.',
      };

    const binding = {
      databaseKey: opening.command.database,
      path: opening.path,
      identity: opening.identity,
      openingGeneration: opening.openingGeneration,
      dataRoot: opening.command.dataRoot,
    };
    const result = await submitRead(
      { kind: 'snapshot', opening: binding, request },
      signal,
      admittedUser
    );
    // Missing intent during recovery cannot prove non-commit or authorize a new reservation.
    if (
      recovering &&
      (result.state === 'proved-absent' || (result.state === 'value' && result.value == null))
    )
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: 'Epoch intent is unproved.',
      };
    return result;
  };
  const reader: BoundedSnapshotReader = {
    readSnapshot: <QueryName extends CoreWriteReadQueryName>(
      rawRequest: BoundedSnapshotReadRequest<QueryName>,
      signal?: AbortSignal
    ) => {
      try {
        const request = freezePlainEntryValue(rawRequest);
        return executeBoundedSnapshotRead(request, freezeCallOptions({ signal }).signal);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    readCaptureGate: (rawRequest: CaptureGateReadRequest, signal?: AbortSignal) => {
      try {
        const { input, ...request } = freezePlainEntryValue(rawRequest);
        return executeBoundedSnapshotRead(
          { ...request, queryName: 'nanohost.capture-gate', params: input },
          freezeCallOptions({ signal }).signal
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };

  const copyPublicInput = <T>(_databaseKey: string, value: T): T => {
    try {
      return freezePlainEntryValue(value);
    } catch (error) {
      if (error instanceof CoreWriteEntryError) {
        throw new ControlStoreWorkerError(
          'invalid-request',
          'not-committed',
          undefined,
          undefined,
          undefined,
          { cause: error }
        );
      }
      throw error;
    }
  };

  const copyTurnPublicationInput = <T>(value: T): T => {
    try {
      return freezeTurnPublicationInput(value);
    } catch (error) {
      if (error instanceof CoreWriteEntryError) {
        throw new ControlStoreWorkerError(
          'invalid-request',
          'not-committed',
          undefined,
          undefined,
          undefined,
          { cause: error }
        );
      }
      throw error;
    }
  };

  const getOpeningRef = (databaseKey: string): CoreWriteOwnerRef | null => {
    const opening = deps.openings.get(databaseKey);
    if (!opening?.acknowledged) return null;
    const ownerKind: CoreWriteOwnerRef['kind'] =
      opening.command.serverOwner?.owner === 'nanohost'
        ? 'nanohost'
        : opening.command.serverOwner?.owner === 'communication'
          ? 'communication'
          : opening.command.physicalScope
            ? 'app'
            : opening.command.productOwner?.kind === 'workspace'
              ? 'workspace'
              : 'server';
    const ownerId =
      opening.command.serverOwner?.owner ??
      opening.command.physicalScope?.appId ??
      (opening.command.productOwner?.kind === 'workspace'
        ? opening.command.productOwner.workspaceId
        : 'core');
    const ref = Object.freeze({
      kind: ownerKind,
      ownerId,
      databaseKey,
      openingGeneration: opening.openingGeneration,
    });
    return ref;
  };

  const syncActiveConnectionToHost0 = (message: CoreWriteWireActiveConnectionMessage): void => {
    const host0 = hosts[0]!;
    if (!host0.worker || host0.failed || host0.terminated) return;
    try {
      postToWorkerHost(host0, 'ordinary', message);
    } catch {
      // A replacement writer starts without any Ready connections.
      fail(host0);
    }
  };

  const revokeConnectionCommands = (connectionId: string): number => {
    syncActiveConnectionToHost0({
      kind: 'core-write-active-connection',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'revoke',
      connectionId,
    });
    return connectionRegistry.revoke(connectionId);
  };

  registerDefaultRevokeConnectionCommands((connectionId) => revokeConnectionCommands(connectionId));

  /** Sole Main admission check for Core write operations (signal + monotonic deadline). */
  const assertAdmitted = (options?: CoreWriteCallOptions): void => {
    if (options?.signal?.aborted) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    if (options?.deadline && !hasRemainingTime(options.deadline, nowMonotonicMs())) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
  };

  /** Non-throwing admission predicate for optional Main pre-commit guards (e.g., tryPause). */
  const isAdmitted = (options?: CoreWriteCallOptions): boolean => {
    if (options?.signal?.aborted) return false;
    if (options?.deadline && !hasRemainingTime(options.deadline, nowMonotonicMs())) return false;
    return true;
  };

  /** Sole Main supervised pre-commit wait racing any Main-side drain against caller signal + deadline. */
  const awaitSupervised = async <T>(
    work: Promise<T>,
    options?: CoreWriteCallOptions
  ): Promise<T> => {
    assertAdmitted(options);
    if (!options?.signal && !options?.deadline) return work;
    return await new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: Disposable | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          cancelMonotonicTimer(timer);
          timer = undefined;
        }
        abort?.[Symbol.dispose]();
      };
      const finishResolve = (value: T) => {
        if (settled) return;
        try {
          assertAdmitted(options);
        } catch (error) {
          finishReject(error);
          return;
        }
        settled = true;
        cleanup();
        resolvePromise(value);
      };
      const finishReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      };
      if (options?.signal) {
        const onAbort = () =>
          finishReject(new ControlStoreWorkerError('precondition', 'not-committed'));
        abort = addAbortListener(options.signal, onAbort);
        if (options.signal.aborted) onAbort();
      }
      if (options?.deadline) {
        const waitMs = Math.max(0, Math.ceil(remainingTimeMs(options.deadline, nowMonotonicMs())));
        timer = scheduleMonotonicTimer(
          () => finishReject(new ControlStoreWorkerError('busy', 'not-committed')),
          waitMs
        );
        timer.unref?.();
      }
      work.then(finishResolve, finishReject);
    });
  };

  const complete = (
    id: number,
    reply?: SuccessReply,
    error?:
      | ControlStoreWorkerError
      | PendingRequestCommandError
      | OperationError
      | AgentEnvironmentSnapshotPreparationError
      | Error,
    releaseMaterialBytes = true
  ): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    emitRuntimeQueueSample('pending');
    entry.settlement?.resolve();
    releasePiggybackedReceiptAcks(entry, false);
    entry.productPublication?.detach();
    entry.detachAbort?.();
    entry.detachConnection?.();
    if (entry.deadlineTimer !== undefined) {
      cancelMonotonicTimer(entry.deadlineTimer);
      entry.deadlineTimer = undefined;
    }
    if (releaseMaterialBytes) {
      adjustBacking(
        'database' in entry.command ? entry.command.database : undefined,
        -entry.inputBytes,
        -entry.materialBytes,
        entry.host
      );
      for (const reservation of entry.capacity) {
        entry.host.capacity.delete(reservation);
        reservation.release();
      }
      for (const lease of entry.workspaceLeases) {
        entry.host.capacity.delete(lease);
        lease.release();
      }
    }
    if (entry.progressCopy) {
      entry.progressCopy.credit.borrowing = false;
      if (entry.progressCopy.credit.active) {
        entry.progressCopy.credit.remainingBytes += entry.progressCopy.bytes;
        deps.adjustProgressCopyBytes(entry.progressCopy.credit.database, entry.progressCopy.bytes);
      }
    }
    if (entry.counted && 'database' in entry.command) {
      releaseOutstanding(entry.command.database);
    }
    if (entry.closeout) entry.closeout.borrowing = false;
    entry.host.pending -= 1;
    if (!entry.callerSettledEarly) {
      if (error !== undefined) {
        attachClassifiedWriteInputDigest(error, entry.inputDigest);
        entry.reject(error);
      } else if (reply !== undefined) {
        entry.resolve(reply);
      } else {
        const err = new ControlStoreWorkerError('unavailable', 'unknown');
        attachClassifiedWriteInputDigest(err, entry.inputDigest);
        entry.reject(err);
      }
    }
    if (entry.host.pending === 0) entry.host.worker?.unref();
    completeBackupDrain();
    if (entry.posted && [...pending.values()].some((other) => other.waitingForPeer)) {
      queueMicrotask(() => {
        for (const other of pending.values()) if (other.waitingForPeer) post(other);
      });
    }
  };

  const fail = (host: WriterHost): void => {
    if (host.supervisionTimer) {
      cancelMonotonicTimer(host.supervisionTimer);
      host.supervisionTimer = undefined;
    }
    if (host.failed) return;
    host.failed = true;
    if (host.index === 0) {
      for (const barrier of publicationBarrierByDataRoot.values()) barrier.invalidateReady();
    }
    reconciler.isolateHost(host.index, 'worker-host-failed');
    for (const opening of deps.openings.values()) {
      if (opening.hostIndex === host.index) deps.invalidateSchemaHandoff(opening);
    }
    for (const [id, entry] of pending) {
      if (entry.host !== host) continue;
      if (!entry.posted) {
        complete(id, undefined, new ControlStoreWorkerError('unavailable', 'not-committed'));
      } else if (!entry.callerSettledEarly) {
        // Keep the posted ticket and its physical capacity until the real exit.
        entry.callerSettledEarly = true;
        entry.reject(new ControlStoreWorkerError('unavailable', 'unknown'));
      }
    }
    for (const [queryId, query] of pendingHostCensusQueries) {
      if (query.host !== host) continue;
      pendingHostCensusQueries.delete(queryId);
      query.resolve(null);
    }
    void host.worker?.terminate();
  };

  const schemaApplicationFactsCurrent = (entry: PendingEntry<TRecovery>): boolean => {
    if (entry.command.operation !== 'schema-application') return true;
    const facts = entry.schemaApplicationFacts;
    if (!facts) return false;
    try {
      return isDeepStrictEqual(
        facts.captured,
        ControlSchemaApplicationFactsSchema.parse(facts.capture())
      );
    } catch {
      return false;
    }
  };

  const receivePhysicalForecast = async (
    value: unknown,
    host: WriterHost,
    v101OriginalSlot = false
  ): Promise<void> => {
    const parsed = ControlPhysicalForecastSchema.safeParse(value);
    if (!parsed.success) {
      fail(host);
      return;
    }
    const forecast = parsed.data;
    const entry = pending.get(forecast.id);
    const opening = deps.openings.get(forecast.database);
    if (
      !entry ||
      entry.host !== host ||
      !entry.posted ||
      entry.physicalForecasted ||
      !('database' in entry.command) ||
      entry.command.database !== forecast.database ||
      !opening ||
      opening.hostIndex !== host.index
    ) {
      fail(host);
      return;
    }
    entry.physicalForecasted = true;
    let decision: 'admitted' | 'no-space' | 'unavailable' | 'precondition' = 'admitted';
    const reserved: NativeCapacityReservation[] = [];
    try {
      if (entry.command.operation === 'schema-application') {
        // Promotion and the predecessor snapshot are one Main turn. Later conflicting
        // posts wait for this slot. Another optimistic preparer owns no exclusion yet.
        const earlier = [...pending.values()].filter((other) => conflicts(entry, other));
        if (earlier.length) {
          await awaitSupervised(Promise.all(earlier.map(settlementOf)), {
            deadline: entry.deadline,
          });
          if (
            pending.get(forecast.id) !== entry ||
            deps.openings.get(forecast.database) !== opening ||
            host.failed
          )
            throw new ControlStoreWorkerError('unavailable', 'not-committed');
        }
      }
      if (!schemaApplicationFactsCurrent(entry))
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      if (entry.command.operation === 'open' && opening.command.physicalScope) {
        const scope = opening.command.physicalScope;
        const dataRoot = opening.command.dataRoot;
        if (!dataRoot) throw new ControlStoreWorkerError('precondition', 'not-committed');
        const [current, currentPath, currentRoot] = await Promise.all([
          stat(opening.path),
          realpath(opening.command.path),
          realpath(dataRoot),
        ]);
        if (
          pending.get(forecast.id) !== entry ||
          deps.openings.get(forecast.database) !== opening ||
          host.failed
        )
          throw new ControlStoreWorkerError('unavailable', 'not-committed');
        if (
          currentPath !== opening.path ||
          `${current.dev}:${current.ino}` !== opening.identity ||
          deps.lightAppDbPath(currentRoot, scope.workspaceId, scope.appId) !== opening.path
        )
          throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const root = opening.command.dataRoot ?? dirname(opening.path);
      const admission =
        opening.command.dataRoot === undefined
          ? deps.fileAdmissionForPath(opening.path)
          : deps.fileAdmissions.get(resolve(root));
      if (!admission) throw new Error('Missing native capacity owner.');
      const physicalRoot = dirname(opening.path);
      const schemaHistoryRoot =
        opening.command.initialize === 'workspace' &&
        opening.command.productOwner?.kind === 'workspace' &&
        opening.command.dataRoot
          ? resolveDataRootPath(
              opening.command.dataRoot,
              'workspaces',
              opening.command.productOwner.workspaceId,
              'knowledge',
              'schema',
              'history'
            )
          : undefined;
      for (const file of forecast.files) {
        const target = resolve(file.path);
        if (
          target !== physicalRoot &&
          !target.startsWith(`${physicalRoot}/`) &&
          (schemaHistoryRoot === undefined ||
            (target !== schemaHistoryRoot && !target.startsWith(`${schemaHistoryRoot}/`)))
        )
          throw new Error('Physical forecast is outside its admitted scope.');
        reserved.push(
          admission.forPath(target).reserve(
            {
              stagingBytes: 0n,
              extractionBytes: 0n,
              derivativeBytes: 0n,
              publicationBytes: BigInt(file.publicationBytes),
            },
            'ordinary'
          )
        );
      }
      for (const reservation of reserved) {
        entry.capacity.push(reservation);
        host.capacity.add(reservation);
      }
    } catch (error) {
      for (const reservation of reserved) reservation.release();
      decision =
        error instanceof ControlStoreWorkerError && error.code === 'precondition'
          ? 'precondition'
          : deps.isFileAdmissionError(error)
            ? 'no-space'
            : 'unavailable';
    }
    try {
      if (v101OriginalSlot) {
        const slotReply: CoreWriteOriginalSlotWireMessage = {
          kind: 'core-write-original-slot',
          protocolVersion: CONTROL_WORKER_VERSION,
          hostIncarnation: host.incarnation,
          message: {
            slotKind: 'forecast-decision',
            id: forecast.id,
            database: forecast.database,
            decision,
          },
        };
        postToWorkerHost(host, 'ordinary', slotReply);
      } else {
        postToWorkerHost(
          host,
          'ordinary',
          ControlPhysicalForecastDecisionSchema.parse({
            version: CONTROL_WORKER_VERSION,
            id: forecast.id,
            database: forecast.database,
            operation: 'physical-forecast',
            decision,
          })
        );
      }
    } catch {
      fail(host);
    }
  };

  const receive = (rawValue: unknown, host: WriterHost): void => {
    if (
      rawValue !== null &&
      typeof rawValue === 'object' &&
      'kind' in rawValue &&
      (rawValue as { kind?: unknown }).kind === 'core-write-test-seam-event'
    ) {
      const seamEvent = rawValue as CoreWriteTestSeamEventMessage;
      if (seamEvent.event === 'pause-reached') {
        testSeamsController.notifyWorkerPaused(seamEvent.handleId, seamEvent.observation);
      } else if (seamEvent.event === 'kill-fired') {
        testSeamsController.notifyWorkerKilled(seamEvent.handleId, seamEvent.observation);
      } else if (seamEvent.event === 'reply-dropped') {
        testSeamsController.notifyReplyDropped(seamEvent.handleId, seamEvent.observation);
      }
      return;
    }
    if (isCoreWriteWireHostCensusReplyMessage(rawValue)) {
      const pendingQuery = pendingHostCensusQueries.get(rawValue.queryId);
      if (pendingQuery) {
        pendingHostCensusQueries.delete(rawValue.queryId);
        if (host.pending === 0 && pendingHostCensusQueries.size === 0) host.worker?.unref();
        pendingQuery.resolve(rawValue.census);
      }
      return;
    }
    if (isCoreWriteOriginalSlotWireMessage(rawValue)) {
      const slotMsg = rawValue as CoreWriteOriginalSlotWireMessage;
      if (slotMsg.message.slotKind === 'forecast') {
        void receivePhysicalForecast(
          {
            version: CONTROL_WORKER_VERSION,
            id: slotMsg.message.id,
            database: slotMsg.message.database,
            status: 'physical-forecast',
            files: slotMsg.message.files,
          },
          host,
          true
        );
      }
      return;
    }
    if (
      rawValue !== null &&
      typeof rawValue === 'object' &&
      'status' in rawValue &&
      rawValue.status === 'physical-forecast'
    ) {
      void receivePhysicalForecast(rawValue, host, false);
      return;
    }
    let value: ControlWorkerReply;
    let wireAck: CommandFinalAck | undefined;
    let wireOutcome: CoreWriteClassifiedOutcome | undefined;
    let wireHostIncarnation: string | undefined;
    let wireCountersDelta: CoreWriteWorkerCountersDelta | undefined;
    if (isCoreWriteWireReplyEnvelope(rawValue)) {
      const replyEnv = rawValue as {
        readonly reply: ControlWorkerReply;
        readonly ack?: CommandFinalAck | undefined;
        readonly outcome?: CoreWriteClassifiedOutcome | undefined;
        readonly hostIncarnation?: string | undefined;
        readonly workerCountersDelta?: CoreWriteWorkerCountersDelta | undefined;
      };
      value = replyEnv.reply;
      wireAck = replyEnv.ack;
      wireOutcome = replyEnv.outcome;
      wireHostIncarnation = replyEnv.hostIncarnation;
      wireCountersDelta = replyEnv.workerCountersDelta;
    } else if (isControlWorkerReply(rawValue)) {
      value = rawValue;
    } else {
      fail(host);
      return;
    }
    const entry = pending.get(value.id);
    if (
      entry === undefined ||
      entry.host !== host ||
      !entry.posted ||
      (wireHostIncarnation !== undefined && wireHostIncarnation !== entry.hostIncarnation) ||
      (wireAck !== undefined &&
        (wireAck.hostIncarnation !== entry.hostIncarnation ||
          wireAck.commandId !== value.id ||
          wireAck.operation !== entry.command.operation ||
          wireAck.originalKey.kind !== entry.originalKey.kind ||
          wireAck.originalKey.scope !== entry.originalKey.scope ||
          wireAck.originalKey.key !== entry.originalKey.key)) ||
      (value.status === 'ok' && value.operation !== entry.command.operation) ||
      (value.status === 'ok' &&
        value.operation === 'server-work-owner' &&
        entry.command.operation === 'server-work-owner' &&
        value.result?.kind !== entry.command.mutation.kind) ||
      (value.status === 'ok' &&
        value.operation === 'nanohost-owner' &&
        entry.command.operation === 'nanohost-owner' &&
        value.result?.kind !== entry.command.mutation.kind) ||
      (value.status === 'ok' &&
        value.operation === 'communication-owner' &&
        entry.command.operation === 'communication-owner' &&
        value.result?.stage !== entry.command.stage) ||
      (value.status === 'error' &&
        value.domain !== undefined &&
        value.domain.operation !== entry.command.operation)
    ) {
      fail(host);
      return;
    }
    entry.productPublication?.receipt.resolve();
    if (wireAck === undefined) {
      complete(value.id, undefined, new ControlStoreWorkerError('unavailable', 'unknown'));
      fail(host);
      return;
    }
    const ack: CommandFinalAck = wireAck;
    const entryDbKey = 'database' in entry.command ? entry.command.database : 'control-store';
    releasePiggybackedReceiptAcks(
      entry,
      value.status === 'ok' && ack.acknowledgedReceiptsCommitted === true
    );
    if (wireCountersDelta) {
      recordCoreWriteWorkerCountersDelta(entryDbKey, wireCountersDelta);
    }
    const emitAckTransitions = () => {
      observeDecisionCellWorkerSettlement(entry.stagePlan ?? entry.decisionCell, ack);
    };
    // A-5: notify even if the caller stopped waiting. A replay is not a new commit.
    if (entry.command.operation === 'core-journal' && ack.productWritten && !ack.exactReplay) {
      emitSharedCommitNotice(entry.command.database);
    }
    if (entry.callerSettledEarly) {
      if (reconciler.settleLateAckOnce(ack, entry.decisionCell)) {
        emitAckTransitions();
        testSeamsController.emitAck(ack);
      }
      complete(value.id);
      const stillHasEarlySettledOnHost = [...pending.values()].some(
        (other) => other.host === host && other.callerSettledEarly
      );
      if (!stillHasEarlySettledOnHost && !host.failed) {
        if (host.supervisionTimer) {
          cancelMonotonicTimer(host.supervisionTimer);
          host.supervisionTimer = undefined;
        }
        reconciler.clearLiveHostIsolationOnLateAck(host.index);
      }
      return;
    }
    emitAckTransitions();
    testSeamsController.emitAck(ack);
    if (
      value.status === 'error' &&
      entry.command.operation === 'schema-application' &&
      value.commit === 'not-committed' &&
      !entry.physicalForecasted &&
      value.domain?.operation === 'schema-application' &&
      'details' in value.domain &&
      value.domain.details !== undefined &&
      'actualReport' in value.domain.details &&
      !schemaApplicationFactsCurrent(entry)
    ) {
      complete(value.id, undefined, new ControlStoreWorkerError('precondition', 'not-committed'));
      return;
    }
    if (value.status === 'error') {
      complete(
        value.id,
        undefined,
        entry.command.operation === 'journal' &&
          entry.command.input.kind === 'aep-snapshot-record' &&
          value.commit === 'not-committed' &&
          value.code === 'snapshot-preparation-failed'
          ? deps.createAgentEnvironmentSnapshotPreparationError(
              new ControlStoreWorkerError(value.code, value.commit, value.domain, wireOutcome, ack)
            )
          : value.commit === 'not-committed' && value.domain?.code === 'core.protocol.invalid_delta'
            ? deps.createItemDeltaProtocolError(entry.command.operation !== 'server-work-owner')
            : (entry.command.operation === 'products' ||
                  entry.command.operation === 'transition') &&
                value.commit === 'not-committed' &&
                value.domain &&
                value.domain.operation !== 'resolved-agent-setup' &&
                ['request_executing', 'thread_busy', 'conflict'].includes(value.domain.code)
              ? new PendingRequestCommandError(
                  value.domain.code,
                  value.domain.message,
                  value.domain.status,
                  {
                    cause: new ControlStoreWorkerError(
                      value.code,
                      value.commit,
                      value.domain,
                      wireOutcome,
                      ack
                    ),
                  }
                )
              : new ControlStoreWorkerError(
                  value.code,
                  value.commit,
                  value.domain,
                  wireOutcome,
                  ack
                )
      );
    } else {
      if (value.operation === 'open' && 'database' in entry.command) {
        reconciler.recordDatabaseOpen(entry.command.database, {
          priorReceiptHistory: value.priorReceiptHistory === true,
        });
      }
      // R6 / RA08 / RA09: Record explicit caller ACK ONLY when final ACK is actually delivered
      // to a live caller (never on lost ACK or killed worker).
      if (
        !entry.keyless &&
        ack.decisionState === 'COMMITTED' &&
        'database' in entry.command &&
        entry.command.operation !== 'close' &&
        entry.command.operation !== 'open'
      ) {
        enqueueReceiptAck(entry.command.database, entry.originalKey);
      }
      entry.onInternalFinalAck?.(ack);
      complete(value.id, value);
    }
  };

  let executeInternalRef!: (
    command: ControlWorkerCommand,
    args?: CoreWriteEntryExecuteArgs<TRecovery>,
    internalFlags?: {
      readonly internalReattachOpen?: boolean | undefined;
      readonly onInternalFinalAck?: ((ack: CommandFinalAck) => void) | undefined;
    }
  ) => Promise<SuccessReply>;

  const reattachHostAndReopen = (
    host: WriterHost,
    failedIncarnation: string,
    openingsOnHost: readonly [string, TOpening][]
  ): Promise<boolean> => {
    if (host.reattachPromise) return host.reattachPromise;
    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        await reconciler.awaitWorkerExit(failedIncarnation);
        if (deps.isStoppingOrClosed()) return false;
        const injectedFailure = testSeamsController.consumeReattachFailure({
          hostIndex: host.index,
          failedHostIncarnation: failedIncarnation,
          databaseKey: openingsOnHost[0]?.[0] ?? '',
        });
        if (injectedFailure !== null) {
          reconciler.markHostReattachFailed(host.index);
          return false;
        }
        host.incarnationSeq += 1;
        const nextIncarnation = `host-${host.index}#${host.incarnationSeq}`;
        const nextExited = Promise.withResolvers<void>();
        host.incarnation = nextIncarnation;
        host.failed = false;
        host.worker = undefined;
        host.terminated = false;
        host.exited = nextExited;
        host.exitedByIncarnation.set(nextIncarnation, { exited: nextExited, terminated: false });
        startWorker(host);
        for (const [, opening] of openingsOnHost) {
          if (deps.isStoppingOrClosed() || host.failed) {
            reconciler.markHostReattachFailed(host.index);
            return false;
          }
          const physical = opening.command.physicalScope ?? opening.command.productOwner;
          if (
            opening.command.dataRoot &&
            (physical?.kind === 'workspace' || physical?.kind === 'app') &&
            deps.isWorkspaceGateClosed(opening.command.dataRoot, physical.workspaceId)
          ) {
            // Do not take a workspace lease or reopen a closed/frozen Workspace DB on worker exit;
            // the next admitted call after the gate reopens will re-open cleanly.
            opening.acknowledged = false;
            continue;
          }
          const nextOpeningGeneration = (opening.openingGeneration + 1) as OpeningGeneration;
          const reply = await executeInternalRef(
            {
              ...opening.command,
              create: false,
              operation: 'open',
              openingGeneration: nextOpeningGeneration,
            },
            {
              targetHostIndex: host.index,
            },
            {
              internalReattachOpen: true,
            }
          );
          opening.identity = deps.readPhysicalDatabaseIdentity(opening.path).identity;
          opening.openingGeneration = nextOpeningGeneration;
          opening.openingRequestId = reply.id;
        }
        reconciler.markHostReattached(host.index, failedIncarnation);
        if (host.index === 0) {
          for (const [database, opening] of openingsOnHost) {
            if (opening.acknowledged && opening.command.initialize === 'core')
              emitSharedCommitNotice(database);
          }
        }
        return true;
      } catch {
        fail(host);
        reconciler.markHostReattachFailed(host.index);
        return false;
      } finally {
        if (host.reattachPromise === task) host.reattachPromise = undefined;
      }
    })();
    host.reattachPromise = task;
    return task;
  };

  const startWorker = (host: WriterHost): Worker => {
    if (host.worker) return host.worker;
    const resultChannel = host === hosts[0] ? new MessageChannel() : undefined;
    if (resultChannel) {
      resultChannel.port1.unref();
      nanoHostResultPorts.set(host, resultChannel.port1);
    }
    const resultOptions = {
      workerData: {
        hostIndex: host.index,
        hostIncarnation: host.incarnation,
        ...(resultChannel ? { nanoHostResultPort: resultChannel.port2 } : {}),
      },
      ...(resultChannel ? { transferList: [resultChannel.port2] } : {}),
    };
    if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
      host.worker = new Worker(
        pathToFileURL(
          join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'control-store-worker.mjs')
        ),
        resultOptions
      );
    } else if (import.meta.url.endsWith('.ts')) {
      const require = createRequire(import.meta.url);
      const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
      const entryUrl = new URL('./control-store-worker.ts', import.meta.url).href;
      host.worker = new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
        { ...resultOptions, eval: true }
      );
    } else {
      host.worker = new Worker(
        new URL('./control-store-worker.bundle.mjs', import.meta.url),
        resultOptions
      );
    }
    const hostIncarnation = host.incarnation;
    const workerThreadId = host.worker.threadId;
    emitCoreWriteEntryRuntimeObservation({
      kind: 'host-started',
      hostIndex: host.index,
      hostIncarnation,
      threadId: workerThreadId,
    });
    host.worker.on('message', (value: unknown) => receive(value, host));
    host.worker.on('messageerror', () => fail(host));
    host.worker.on('error', () => fail(host));
    host.worker.on('exit', () => {
      emitCoreWriteEntryRuntimeObservation({
        kind: 'host-exited',
        hostIndex: host.index,
        hostIncarnation,
        threadId: workerThreadId,
      });
      nanoHostResultPorts.get(host)?.close();
      fail(host);
      for (const [id, entry] of pending) {
        if (entry.host === host) complete(id, undefined, undefined, false);
      }
      for (const [database, bytes] of host.backing) {
        adjustBacking(database, -bytes.inputBytes, -bytes.materialBytes);
      }
      host.backing.clear();
      for (const reservation of host.capacity) reservation.release();
      host.capacity.clear();
      host.terminated = true;
      host.exited.resolve();
      const tracker = host.exitedByIncarnation.get(hostIncarnation);
      if (tracker) {
        tracker.terminated = true;
        tracker.exited.resolve();
      }
      if (!deps.isStoppingOrClosed()) {
        const openingsOnHost = [...deps.openings.entries()].filter(
          ([, opening]) =>
            opening.hostIndex === host.index && opening.acknowledged && !opening.retirement
        );
        if (openingsOnHost.length > 0) {
          void reattachHostAndReopen(host, hostIncarnation, openingsOnHost);
        }
      }
    });
    host.worker.unref();
    for (const seamMessage of armedWorkerSeamMessages.values()) {
      try {
        postToWorkerHost(host, 'ordinary', seamMessage);
      } catch {
        // Ignore if worker exited immediately.
      }
    }
    return host.worker;
  };

  const commandDatabases = (
    command: ControlWorkerCommand,
    opening: TOpening | undefined
  ): CommandFootprint => {
    const keys = new Set<string>();
    if (!('database' in command)) return { databases: keys };
    keys.add(command.database);
    const root = opening?.command.dataRoot;
    if (!root || command.operation === 'open' || command.operation === 'close')
      return { databases: keys };
    const core = `core:${coreDbPath(root)}`;
    const native = `server-owner:${serverStoragePath(root, 'nanohost')}`;
    if (
      ('nanoHostPeers' in command && command.nanoHostPeers) ||
      ('nanoHostFinalGuard' in command && command.nanoHostFinalGuard)
    ) {
      keys.add(core);
      keys.add(native);
    }
    if (
      ('nanoHostPeer' in command && command.nanoHostPeer) ||
      ('nanoHostAckPeer' in command && command.nanoHostAckPeer) ||
      ('context' in command && command.context?.nanoHostOwnerIdentity)
    )
      keys.add(native);
    let workspaceIdentity: string | undefined;
    switch (command.operation) {
      case 'nanohost-terminal-release':
      case 'nanohost-first-submission':
        keys.add(native);
        workspaceIdentity = command.peers.workspaceIdentity;
        break;
      case 'core-journal':
        if (
          command.input.kind === 'host-desired-objects' ||
          command.input.kind === 'read-original-allocation' ||
          command.input.kind === '__internal-pump-native-handoff-outbox'
        )
          keys.add(native);
        workspaceIdentity = command.workspaceOwnerIdentity;
        break;
      case 'nanohost-owner': {
        const mutation = command.mutation;
        if (
          'coreIdentity' in mutation ||
          mutation.kind === 'prepared-image-result' ||
          mutation.kind === 'worker-storage-binding' ||
          mutation.kind === 'recovery-classification' ||
          mutation.kind === 'cleanup-only-classification'
        )
          keys.add(core);
        if ('workspaceIdentity' in mutation) workspaceIdentity = mutation.workspaceIdentity;
        if (
          mutation.kind === 'recovery-classification' ||
          mutation.kind === 'cleanup-only-classification'
        )
          workspaceIdentity = mutation.input.workspaceIdentity;
        break;
      }
      case 'schema-application':
        keys.add(core);
        if (command.nativeHandoffOpening) keys.add(native);
        return { databases: keys, workspacePrefix: `workspace:${join(root, 'workspaces')}/` };
      case 'backend-session':
      case 'execution-attempt':
        if (
          command.operation === 'execution-attempt' &&
          command.input.kind === 'close-without-effects' &&
          (command.input.cause === 'backend-busy' ||
            command.input.cause === 'restart-before-effects' ||
            command.input.cause === 'observation_limit_reached')
        )
          keys.add(native);
        if (command.simulatorCoreIdentity) keys.add(core);
        break;
    }
    if (workspaceIdentity) {
      const peer = [...deps.openings.values()].find(
        (candidate) =>
          candidate.command.dataRoot === root &&
          candidate.command.initialize === 'workspace' &&
          candidate.identity === workspaceIdentity
      );
      if (!peer?.acknowledged || peer.retirement || peer.closing)
        throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
      keys.add(peer.command.database);
    }
    // Keep Core on the ticket even when only its lifecycle predicate is observed.
    if (opening.command.initialize === 'workspace' && !keys.has(core)) {
      keys.add(core);
      return { databases: keys, lifecycleOnly: core };
    }
    return { databases: keys };
  };

  const readsWrite = (reader: CommandFootprint, writer: ControlWorkerCommand): boolean => {
    if (!('database' in writer)) return false;
    if (reader.lifecycleOnly === writer.database) {
      // Registry initialization, recovery and lifecycle SQL are the writers of the
      // predicate in enforceWorkspaceLifecycleInTxHelper. General SQL stays opaque.
      return (
        writer.operation === 'open' ||
        writer.operation === 'close' ||
        writer.operation === 'write' ||
        writer.operation === 'private-workspace' ||
        writer.operation === 'recovery-target-registration'
      );
    }
    return footprintCovers(reader, writer.database);
  };

  const conflicts = (entry: PendingEntry<TRecovery>, other: PendingEntry<TRecovery>): boolean => {
    if (
      !other.posted ||
      other === entry ||
      !('database' in other.command) ||
      !('database' in entry.command)
    )
      return false;
    if (
      (entry.command.operation === 'schema-application' && !entry.physicalForecasted) ||
      (other.command.operation === 'schema-application' && !other.physicalForecasted)
    )
      return false;
    // One Worker orders synchronous cuts even when a completed ACK is delayed.
    // Schema also guards the interval between forecast and publication on other openings.
    if (
      entry.command.database === other.command.database ||
      (entry.host === other.host && !entry.workspacePrefix && !other.workspacePrefix)
    )
      return false;
    return readsWrite(entry, other.command) || readsWrite(other, entry.command);
  };

  const postingAllowed = (entry: PendingEntry<TRecovery>): boolean => {
    const { posted, ready, command, recovery } = entry;
    if (posted || !ready || hasRootBackupHold() || entry.host.failed) return false;
    entry.waitingForPeer = false;
    if (!('database' in command)) return true;
    if (
      entry.workspacePrefix &&
      [...backupTickets.values()].some(
        (ticket) =>
          (ticket.state === 'draining' || ticket.state === 'held') &&
          ticketConflictsWithTargets(ticket, entry.databases, entry.workspacePrefix)
      )
    )
      return false;
    for (const key of entry.databases) {
      const hold = activeDatabaseHold(key);
      if (!hold) continue;
      if (
        key !== command.database ||
        !recovery ||
        (deps.isCaptureReadRecovery(recovery) === null &&
          !deps.isWorkspaceCapturePinPost(command, recovery, hold))
      )
        return false;
    }
    // Map order is admission order. Stop looking for Core predecessors at this
    // entry, but still protect peer reads already posted on other writers.
    let checkCorePredecessors =
      command.operation === 'nanohost-owner' &&
      command.mutation.kind === 'transport' &&
      command.mutation.coreIdentity !== undefined;
    for (const other of pending.values()) {
      if (other === entry) checkCorePredecessors = false;
      // The ordinary port orders posted Core writes, but not these two cases.
      if (
        checkCorePredecessors &&
        'database' in other.command &&
        other.command.database !== command.database &&
        entry.databases.has(other.command.database) &&
        (!other.posted ||
          (other.command.operation === 'core-journal' &&
            isNanoHostResultCoreJournalKind(other.command.input.kind)))
      ) {
        entry.ready = false;
        void settlementOf(other).then(() => {
          entry.ready = true;
          post(entry);
        });
        return false;
      }
      if (conflicts(entry, other)) {
        entry.waitingForPeer = true;
        return false;
      }
    }
    return true;
  };

  const postChecked = (entry: PendingEntry<TRecovery>): void => {
    if (entry.posted || pending.get(entry.request.id) !== entry) return;
    const publication = entry.productPublication;
    const opening =
      'database' in entry.command ? deps.openings.get(entry.command.database) : undefined;
    try {
      deps.assertFrozenCall(entry.command, entry.recovery, opening, true);
      if (entry.command.operation === 'open' && entry.recovery !== undefined) {
        deps.assertFrozenWorkspaceWriter(entry.recovery);
      }
    } catch (error) {
      complete(entry.request.id, undefined, error as ControlStoreWorkerError | OperationError);
      return;
    }
    if (!postingAllowed(entry)) return;
    try {
      if (entry.schedulerWorkspaceId !== undefined) {
        const dataRoot = opening?.command.dataRoot;
        if (dataRoot === undefined)
          throw new ControlStoreWorkerError('invalid-request', 'not-committed');
        assertScopeAdmitted(dataRoot, 'workspace', entry.schedulerWorkspaceId);
      }
    } catch (error) {
      complete(entry.request.id, undefined, error as ControlStoreWorkerError | OperationError);
      return;
    }
    if (!schemaApplicationFactsCurrent(entry)) {
      complete(
        entry.request.id,
        undefined,
        new ControlStoreWorkerError('precondition', 'not-committed')
      );
      return;
    }
    if (
      readDecisionWord(entry.decisionCell).state === 'REVOKED' ||
      !hasRemainingTime(entry.deadline, nowMonotonicMs())
    ) {
      tryMainRevoke(entry.decisionCell);
      complete(
        entry.request.id,
        undefined,
        new ControlStoreWorkerError('precondition', 'not-committed')
      );
      return;
    }
    if (
      !entry.internalReattachOpen &&
      entry.command.operation !== 'shutdown' &&
      entry.command.operation !== 'shutdown-readers' &&
      reconciler.isHostIsolated(entry.host.index)
    ) {
      complete(
        entry.request.id,
        undefined,
        new ControlStoreWorkerError('unavailable', 'not-committed')
      );
      return;
    }
    const isNanoHostResult =
      entry.command.operation === 'core-journal' &&
      isNanoHostResultCoreJournalKind(entry.command.input.kind);
    if (publication && performance.now() >= publication.deadline) {
      complete(
        entry.request.id,
        undefined,
        new ControlStoreWorkerError('precondition', 'not-committed')
      );
      return;
    }
    entry.posted = true;
    try {
      const request = entry.request;
      const portKind: CoreWritePortKind = isNanoHostResult ? 'nanohost-result' : 'ordinary';
      const {
        version: _v,
        id: _id,
        ...innerCommandWithoutHeader
      } = request as ControlWorkerRequest & { version: number; id: number };
      const innerCommand = innerCommandWithoutHeader as ControlWorkerCommand;
      const transferList =
        'content' in innerCommand && innerCommand.content !== undefined
          ? [innerCommand.content]
          : [];
      let predecessorCommandId: number | undefined;
      if (portKind === 'nanohost-result' && 'database' in request) {
        for (const [otherId, otherEntry] of pending) {
          if (
            otherId === request.id ||
            otherEntry.host !== entry.host ||
            !otherEntry.posted ||
            !('database' in otherEntry.command) ||
            otherEntry.command.database !== request.database
          )
            continue;
          const otherIsNanoHostResult =
            otherEntry.command.operation === 'core-journal' &&
            isNanoHostResultCoreJournalKind(otherEntry.command.input.kind);
          if (!otherIsNanoHostResult) {
            if (predecessorCommandId === undefined || otherId > predecessorCommandId) {
              predecessorCommandId = otherId;
            }
          }
        }
      }
      const isWriteFreeCandidate =
        request.operation === 'core-journal' &&
        (request.input.kind === '__internal-pump-native-handoff-outbox' ||
          (request.input.kind === 'host-desired-objects' &&
            (request.input.mutation.kind === 'apply-sync' ||
              request.input.mutation.kind === 'advance-want')));
      const acknowledgedReceipts =
        'database' in request &&
        request.operation !== 'open' &&
        request.operation !== 'close' &&
        !isWriteFreeCandidate
          ? drainReceiptAcks(request.database)
          : undefined;
      entry.piggybackedReceiptAcks = acknowledgedReceipts;
      const envelope: CoreWriteWireCommandEnvelope = {
        kind: 'core-write-command',
        protocolVersion: CONTROL_WORKER_VERSION,
        hostIncarnation: entry.hostIncarnation,
        id: request.id,
        operation: request.operation,
        portKind,
        crossPortOrder: {
          causalLaneKey:
            'database' in entry.command ? entry.command.database : `host:${entry.host.index}`,
          barrierEpoch: entry.host.barrierEpoch,
          ...(predecessorCommandId !== undefined ? { predecessorCommandId } : {}),
        },
        originalKey: entry.originalKey,
        ...(entry.keyless ? { keyless: true } : {}),
        inputDigest: entry.inputDigest,
        expectedTenure: entry.expectedTenure,
        ...(entry.expectedOpeningGeneration !== undefined
          ? { expectedOpeningGeneration: entry.expectedOpeningGeneration }
          : {}),
        deadline: entry.deadline,
        decisionCell: entry.decisionCell,
        stagePlan: entry.stagePlan,
        ...(acknowledgedReceipts ? { acknowledgedReceipts } : {}),
        command: innerCommand,
      };
      const wireMessage: CoreWriteWireCommandEnvelope = {
        ...('database' in request ? { database: request.database } : {}),
        ...envelope,
      } as CoreWriteWireCommandEnvelope;
      emitCoreWriteEntryObservation({
        kind: 'post',
        operation: request.operation,
        databaseKey: 'database' in entry.command ? entry.command.database : 'control-store',
        originalKey: entry.originalKey,
        inputDigest: entry.inputDigest,
        attemptId: request.id,
        connectionGeneration: entry.expectedTenure?.connectionGeneration,
      });
      postToWorkerHost(entry.host, portKind, wireMessage, transferList);
      if ('database' in entry.command && typeof entry.command.database === 'string') {
        reconciler.recordPostedIncarnation(
          entry.command.database,
          entry.originalKey,
          entry.hostIncarnation,
          {
            decisionCell: entry.decisionCell,
            stagePlan: entry.stagePlan,
            inputDigest: entry.inputDigest,
          }
        );
      }
    } catch {
      entry.posted = false;
      complete(
        entry.request.id,
        undefined,
        new ControlStoreWorkerError('invalid-request', 'not-committed')
      );
      return;
    }
    if (publication) {
      publication.output.postedSettlement = Promise.race([
        publication.receipt.promise,
        entry.host.exited.promise,
      ]);
    }
  };

  const post = (entry: PendingEntry<TRecovery>): void => {
    const { command, recovery } = entry;
    const captureRead = recovery !== undefined ? deps.isCaptureReadRecovery(recovery) : null;
    const unscoped = command.operation === 'open' && command.unscopedFile;
    const unregistered =
      recovery !== undefined &&
      deps.isUnregisteredBindingRecovery(recovery) &&
      (command.operation === 'open' || command.operation === 'recovery-capture-pin');
    if (!captureRead && !unscoped && !unregistered) {
      postChecked(entry);
      return;
    }
    if (entry.checkingPost || pending.get(entry.request.id) !== entry || !postingAllowed(entry)) {
      return;
    }
    const check = { obsolete: false };
    entry.checkingPost = check;
    const finish = (error?: ControlStoreWorkerError) => {
      delete entry.checkingPost;
      if (pending.get(entry.request.id) !== entry) return;
      if (check.obsolete) post(entry);
      else if (error) complete(entry.request.id, undefined, error);
      else postChecked(entry);
    };
    void (async () => {
      if (unscoped && !isDeepStrictEqual(await deps.admitUnscopedWriter(command.path), unscoped))
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      if (unregistered && recovery !== undefined)
        await deps.checkUnregisteredFrozenWriter(recovery);
      if (captureRead) {
        if (command.operation !== 'open' || !command.dataRoot)
          throw new ControlStoreWorkerError('busy', 'not-committed');
        const [current, path, root] = await Promise.all([
          stat(captureRead.path),
          realpath(command.path),
          realpath(command.dataRoot),
        ]);
        if (
          path !== captureRead.path ||
          root !== captureRead.captureDataRoot ||
          `${current.dev}:${current.ino}` !== captureRead.identity
        )
          throw new ControlStoreWorkerError('busy', 'not-committed');
      }
    })().then(
      () => finish(),
      (error: unknown) =>
        finish(
          error instanceof ControlStoreWorkerError
            ? error
            : new ControlStoreWorkerError('precondition', 'not-committed')
        )
    );
  };

  const deriveInternalDecisionControl = (
    command: ControlWorkerCommand
  ): {
    readonly decisionCell: DecisionCellRef;
    readonly stagePlan: MultiStageDecisionPlan | null;
  } => {
    if (command.operation === 'vault' && command.database.startsWith('core:')) {
      const plan = createMultiStageDecisionPlan([
        'vault-tenant-sql',
        'vault-tenant-sql',
        'outer-core-sql',
      ]);
      return { decisionCell: plan.stages[0]!.cell, stagePlan: plan };
    }
    if (command.operation === 'app-kernel' && command.input.kind === 'rollback') {
      const plan = createMultiStageDecisionPlan([
        'app-candidate-commit',
        'app-final-file-replace',
        'outer-core-sql',
      ]);
      return { decisionCell: plan.stages[0]!.cell, stagePlan: plan };
    }
    if (command.operation === 'schema-application') {
      const plan = createMultiStageDecisionPlan(['history-publication', 'workspace-sql']);
      return { decisionCell: plan.stages[0]!.cell, stagePlan: plan };
    }
    const cell = createCommandDecisionCell();
    if (command.operation === 'open') {
      return {
        decisionCell: cell,
        stagePlan: Object.freeze({
          buffer: cell.buffer,
          stages: Object.freeze([{ stage: 'migration' as const, cell }]),
        }),
      };
    }
    if (command.operation === 'core-journal' && command.input.kind === 'idle-intent') {
      return {
        decisionCell: cell,
        stagePlan: Object.freeze({
          buffer: cell.buffer,
          stages: Object.freeze([{ stage: 'outer-core-sql' as const, cell }]),
        }),
      };
    }
    return { decisionCell: cell, stagePlan: null };
  };

  const pendingTurnPublications = (key: string): number => {
    const [physical, turn] = JSON.parse(key) as [string, string];
    let count = 0;
    for (const entry of pending.values()) {
      const nativeTurn = deps.directNativeTurn(entry.command);
      if (
        entry.counted &&
        nativeTurn &&
        'database' in entry.command &&
        deps.openings.get(entry.command.database)?.path === physical &&
        nativeTurn.turnId === turn
      ) {
        count += 1;
      }
    }
    return count;
  };

  const executeInternal = (
    command: ControlWorkerCommand,
    args?: CoreWriteEntryExecuteArgs<TRecovery>,
    internalFlags?: {
      readonly internalReattachOpen?: boolean | undefined;
      readonly expectedOpeningGeneration?: OpeningGeneration | undefined;
      readonly onInternalFinalAck?: ((ack: CommandFinalAck) => void) | undefined;
      readonly captureInputDigest?: ((digest: string) => void) | undefined;
      readonly captureOriginalKey?: ((originalKey: CoreWriteOriginalKey) => void) | undefined;
      readonly captureReadback?:
        | ((request: PossibleCommitReadback | undefined) => void)
        | undefined;
    }
  ): Promise<SuccessReply> => {
    let callOptions: CoreWriteCallOptions | undefined;
    try {
      callOptions = freezeCallOptions(args?.callOptions);
    } catch (error) {
      return Promise.reject(
        error instanceof CoreWriteEntryError
          ? new ControlStoreWorkerError(
              'invalid-request',
              'not-committed',
              undefined,
              undefined,
              undefined,
              { cause: error }
            )
          : error
      );
    }
    const materialParts = args?.materialParts;
    const recovery = args?.recovery;
    const preparedCapacity = args?.preparedCapacity ?? [];
    const schemaApplicationFacts = args?.schemaApplicationFacts;
    // Only the settlement destination is live. A queued guard cannot extend its own deadline.
    const publicationOutput = args?.publicationGuard;
    const publicationGuard = freezeEntry(publicationOutput);
    const schedulerWorkspaceId = args?.schedulerWorkspaceId;
    const internalReattachOpen = internalFlags?.internalReattachOpen === true;

    if (publicationGuard?.signal.aborted || callOptions?.signal?.aborted) {
      return Promise.reject(new ControlStoreWorkerError('precondition', 'not-committed'));
    }
    if (command.operation !== 'shutdown' && command.operation !== 'shutdown-readers') {
      try {
        deps.assertAccepting();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const deadline: AbsoluteMonotonicDeadline = callOptions?.deadline
      ? {
          deadlineMs: callOptions.deadline.deadlineMs,
          originBudgetMs: callOptions.deadline.originBudgetMs,
        }
      : deadlineFromTimeoutMs(DEFAULT_CORE_WRITE_TIMEOUT_MS);
    if (!hasRemainingTime(deadline, nowMonotonicMs())) {
      return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
    }
    const database = 'database' in command ? command.database : undefined;
    const context = deps.getOperationContext();
    const opening = database === undefined ? undefined : deps.openings.get(database);
    const { decisionCell, stagePlan } = deriveInternalDecisionControl(command);
    const expectedTenure = callOptions?.expectedTenure ?? null;
    try {
      deps.assertFrozenCall(command, recovery, opening, false);
    } catch (error) {
      return Promise.reject(error);
    }
    const parentLeases = context?.active ? context.workspaceLeases : [];
    const scoped = command.operation === 'open' ? command : opening?.command;
    const physical = scoped?.physicalScope ?? scoped?.productOwner;
    const workspaceLeases: CoreWriteWorkspaceLease[] = [];
    let handedToPending = false;
    try {
      if (parentLeases.length > 0) {
        deps.retainParentWorkspaceLeases(parentLeases, workspaceLeases);
      }
      if (
        !recovery &&
        scoped?.dataRoot &&
        (physical?.kind === 'workspace' || physical?.kind === 'app')
      ) {
        deps.retainWorkspaceLease(scoped.dataRoot, physical.workspaceId, workspaceLeases);
      }
      const progressCopy =
        context?.active && context.reservation === database ? context.progressCopy : undefined;
      const fundsProgress =
        progressCopy?.active &&
        !progressCopy.borrowing &&
        ((command.operation === 'open' &&
          !progressCopy.openUsed &&
          commandInputHash({ ...command, operation: undefined, openingGeneration: undefined }) ===
            progressCopy.openingHash) ||
          (command.operation === 'item' &&
            !progressCopy.itemUsed &&
            (('item' in command.input &&
              command.input.item.type === 'status' &&
              command.input.item.id === progressCopy.itemId &&
              command.input.item.turnId === progressCopy.turnId) ||
              ('stagedItem' in command.input &&
                command.input.stagedItem.id === progressCopy.itemId &&
                command.input.stagedItem.turnId === progressCopy.turnId)) &&
            command.input.category === progressCopy.category))
          ? progressCopy
          : undefined;
      if (progressCopy && !fundsProgress) {
        return Promise.reject(new ControlStoreWorkerError('precondition', 'not-committed'));
      }
      const closeout =
        command.operation === 'capability'
          ? deps.closeoutCredit(command.database, command.input)
          : undefined;
      const borrowed =
        closeout !== undefined ||
        (database !== undefined && context?.active && context.reservation === database);
      const creditedPublication =
        !progressCopy &&
        context?.active &&
        context.reservation === database &&
        context.closeout?.borrowing &&
        context.closeout.database === database &&
        (command.operation === 'products' ||
          command.operation === 'publication' ||
          command.operation === 'item');
      const targetHost =
        args?.targetHostIndex !== undefined
          ? hosts[args.targetHostIndex]
          : opening !== undefined
            ? hosts[opening.hostIndex]
            : undefined;
      // Receipt readback can finish before the replacement writer reopens this database.
      // Keep new SQL writes in the bounded opening wait. The post still requires isolation to end.
      const reattaching =
        command.operation === 'write' && !recovery && opening?.acknowledged && !opening.retirement
          ? targetHost?.reattachPromise
          : undefined;
      const ready =
        reattaching ??
        (command.operation !== 'open' &&
        opening &&
        (!opening.acknowledged ||
          [...pending.values()].some(
            (item) =>
              !item.ready && 'database' in item.command && item.command.database === database
          ))
          ? opening.promise
          : undefined);
      if (
        !targetHost ||
        targetHost.failed ||
        (!internalReattachOpen &&
          command.operation !== 'shutdown' &&
          command.operation !== 'shutdown-readers' &&
          !reattaching &&
          reconciler.isHostIsolated(targetHost.index))
      ) {
        return Promise.reject(
          new ControlStoreWorkerError(targetHost ? 'unavailable' : 'not-open', 'not-committed')
        );
      }
      const nativeTurn = deps.directNativeTurn(command);
      if (
        (database !== undefined &&
          (outstanding.get(database) ?? 0) - (borrowed ? 1 : 0) >=
            CONTROL_WORKER_LIMITS.pendingTransitions) ||
        (nativeTurn &&
          opening &&
          !borrowed &&
          pendingTurnPublications(JSON.stringify([opening.path, nativeTurn.turnId])) >=
            CONTROL_WORKER_LIMITS.pendingTurnTransitions)
      ) {
        return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
      }
      if (!Number.isSafeInteger(nextId)) {
        return Promise.reject(new ControlStoreWorkerError('unavailable', 'not-committed'));
      }
      let inputBytes: number;
      try {
        inputBytes =
          controlWorkerInputBytes({
            ...command,
            version: CONTROL_WORKER_VERSION,
            id: nextId,
          }) + 64;
      } catch {
        return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
      }
      if (
        command.operation !== 'shutdown' &&
        command.operation !== 'shutdown-readers' &&
        !closeout &&
        !creditedPublication &&
        (fundsProgress
          ? inputBytes > fundsProgress.remainingBytes
          : deps.reservedInputBytes(database) + inputBytes > CONTROL_WORKER_LIMITS.pendingBytes)
      ) {
        return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
      }
      let materialBytes = 0;
      let posted = command;
      if (
        command.operation === 'material' ||
        command.operation === 'capability' ||
        command.operation === 'observation' ||
        command.operation === 'generative-presentation' ||
        command.operation === 'app-kernel' ||
        command.operation === 'schema-application' ||
        command.operation === 'communication-owner' ||
        (command.operation === 'server-work-owner' &&
          command.mutation.kind === 'append-observation') ||
        (command.operation === 'transition' &&
          'kind' in command.transition &&
          (command.transition.kind === 'command-receipt' ||
            command.transition.kind === 'scheduler-work')) ||
        command.operation === 'standalone-audit' ||
        command.operation === 'workspace-queue-input' ||
        command.operation === 'thread-read-membership' ||
        command.operation === 'worker-control-final-status' ||
        command.operation === 'worker-control-heartbeat' ||
        command.operation === 'worker-control-record' ||
        (command.operation === 'execution-attempt' && command.input.kind === 'create')
      ) {
        const size =
          command.operation === 'transition' &&
          'kind' in command.transition &&
          (command.transition.kind === 'command-receipt' ||
            command.transition.kind === 'scheduler-work')
            ? { byteLength: command.transition.input.byteLength, replyByteLength: 0 }
            : command.operation === 'execution-attempt'
              ? {
                  byteLength: command.input.kind === 'create' ? command.input.byteLength : 0,
                  replyByteLength: 0,
                }
              : command.operation === 'material'
                ? controlMaterialTransferSize(command.input)
                : command.operation === 'generative-presentation' ||
                    command.operation === 'app-kernel' ||
                    command.operation === 'schema-application' ||
                    command.operation === 'communication-owner' ||
                    command.operation === 'standalone-audit' ||
                    command.operation === 'workspace-queue-input' ||
                    command.operation === 'thread-read-membership' ||
                    command.operation === 'worker-control-final-status' ||
                    command.operation === 'worker-control-heartbeat' ||
                    command.operation === 'worker-control-record'
                  ? { byteLength: command.input.byteLength, replyByteLength: 0 }
                  : command.operation === 'observation'
                    ? {
                        byteLength: controlWorkObservationTransferSize(command.input),
                        replyByteLength: 0,
                      }
                    : command.operation === 'server-work-owner' &&
                        command.mutation.kind === 'append-observation'
                      ? {
                          byteLength: command.mutation.input.bodies.reduce(
                            (total, body) => total + body.byteLength,
                            0
                          ),
                          replyByteLength: 0,
                        }
                      : command.operation === 'capability'
                        ? {
                            byteLength: deps.controlCapabilityText(command.input)?.byteLength ?? 0,
                            replyByteLength: 0,
                          }
                        : undefined;
        if (!size || size.byteLength === undefined) {
          return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
        }
        materialBytes = size.byteLength + size.replyByteLength;
        if (
          !Number.isSafeInteger(materialBytes) ||
          materialBytes > CONTROL_WORKER_LIMITS.materialPendingBytes ||
          (!closeout &&
            materialBytes >
              CONTROL_WORKER_LIMITS.materialPendingBytes -
                (backing.get(database)?.materialBytes ?? 0))
        ) {
          return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
        }
        if (materialParts?.length) {
          const content = new ArrayBuffer(size.byteLength);
          let offset = 0;
          for (const text of materialParts) {
            if (text instanceof Uint8Array) {
              if (text.byteLength > size.byteLength - offset) {
                return Promise.reject(
                  new ControlStoreWorkerError('invalid-request', 'not-committed')
                );
              }
              new Uint8Array(content, offset, text.byteLength).set(text);
              offset += text.byteLength;
              continue;
            }
            const encoded = new TextEncoder().encodeInto(text, new Uint8Array(content, offset));
            if (encoded.read !== text.length) {
              return Promise.reject(
                new ControlStoreWorkerError('invalid-request', 'not-committed')
              );
            }
            offset += encoded.written;
          }
          if (offset !== size.byteLength) {
            return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
          }
          posted = { ...command, content };
        }
      } else if (materialParts !== undefined) {
        return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
      }
      const isNanoHostResultOp =
        posted.operation === 'core-journal' && isNanoHostResultCoreJournalKind(posted.input.kind);
      let id = allocateCommandId();
      while (pending.has(id)) {
        id = allocateCommandId();
      }
      const request: ControlWorkerRequest = {
        ...posted,
        version: CONTROL_WORKER_VERSION,
        id,
      };
      if (!isControlWorkerRequest(request, isNanoHostResultOp)) {
        return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
      }
      // A-7: the operation table owns the receipt address of keyed table operations; a different caller key is refused before lookup.
      const tableKey = deriveTableOriginalKey(posted);
      if (
        callOptions?.originalKey !== undefined &&
        (tableKey !== undefined
          ? !sameCoreWriteOriginalKey(tableKey, callOptions.originalKey)
          : callOptions.originalKey.kind === 'transport-occurrence' ||
            callOptions.originalKey.kind === 'host-desired-object' ||
            callOptions.originalKey.kind === 'host-desired-object-advance' ||
            (callOptions.originalKey.kind === 'revision' &&
              callOptions.originalKey.key.startsWith('sync:')))
      ) {
        return Promise.reject(
          new ControlStoreWorkerError('invalid-request', 'not-committed', {
            operation: posted.operation,
            code: 'original_key_mismatch',
            reasonCode: 'original_key_mismatch',
            status: 409,
            message: 'The supplied original key differs from the operation-table receipt address.',
          })
        );
      }
      const callerKey = tableKey ?? callOptions?.originalKey;
      const keyless = callerKey === undefined;
      const originalKey: CoreWriteOriginalKey = callerKey
        ? { kind: callerKey.kind, scope: callerKey.scope, key: callerKey.key }
        : {
            kind: 'receipt',
            scope: database ?? 'control-store',
            key: `${posted.operation}:${clientIncarnationId}:${id}`,
          };
      // Compute canonical digest over ONLY the caller request (excluding the separate per-call
      // `context` part: owner identity token, observedAt, processWitness, generated spans/ids)
      // BEFORE structuredClone transfer and BEFORE reserving capacity/leases so any throw leaks nothing.
      const {
        context: _perCallContext,
        openingRequestId: _perOpeningRequestId,
        ...requestPayload
      } = posted as ControlWorkerCommand & {
        readonly context?: unknown;
        readonly openingRequestId?: unknown;
      };
      const inputDigest = computeCanonicalOperationDigest({
        operation: posted.operation,
        databaseKey: database ?? 'control-store',
        originalKey,
        payload: requestPayload,
      });
      // Only a caller or table key has a deciding receipt; a generated correlation key never proves absence.
      const readbackRequest: PossibleCommitReadback | undefined =
        keyless ||
        database === undefined ||
        posted.operation === 'open' ||
        posted.operation === 'close'
          ? undefined
          : { databaseKey: database, originalKey, inputDigest, deadline };
      const footprint = commandDatabases(command, opening);
      let admittedRequest = request;
      if (hasConflictingBackupTicket([...footprint.databases]) || ready !== undefined) {
        try {
          admittedRequest = structuredClone(request, {
            transfer: 'content' in request && request.content ? [request.content] : [],
          });
        } catch {
          return Promise.reject(new ControlStoreWorkerError('invalid-request', 'not-committed'));
        }
      }
      if (!recovery && scoped?.dataRoot && command.operation === 'private-workspace') {
        if ('workspaceId' in command.input) {
          deps.retainWorkspaceLease(scoped.dataRoot, command.input.workspaceId, workspaceLeases);
        }
        if ('expectedWorkspaceId' in command.input) {
          deps.retainWorkspaceLease(
            scoped.dataRoot,
            command.input.expectedWorkspaceId,
            workspaceLeases
          );
        }
      }
      let capacity: readonly NativeCapacityReservation[];
      try {
        capacity = [
          ...preparedCapacity,
          ...deps.reserveCapacity(
            command,
            opening,
            inputBytes,
            materialBytes,
            closeout !== undefined || !!creditedPublication
          ),
        ];
      } catch (error) {
        for (const lease of workspaceLeases) lease.release();
        if (command.operation === 'private-workspace' && command.input.action === 'register-move') {
          return Promise.reject(error);
        }
        return Promise.reject(
          deps.isFileAdmissionError(error)
            ? new ControlStoreWorkerError('no-space', 'not-committed')
            : error
        );
      }
      let worker: Worker;
      try {
        worker = startWorker(targetHost);
      } catch {
        for (const reservation of capacity) reservation.release();
        for (const lease of workspaceLeases) lease.release();
        fail(targetHost);
        return Promise.reject(new ControlStoreWorkerError('unavailable', 'not-committed'));
      }
      try {
        internalFlags?.captureInputDigest?.(inputDigest);
        internalFlags?.captureOriginalKey?.(originalKey);
        internalFlags?.captureReadback?.(readbackRequest);
        trackFrozenPayloadRetention(originalKey, admittedRequest);
      } catch (error) {
        for (const reservation of capacity) reservation.release();
        for (const lease of workspaceLeases) lease.release();
        return Promise.reject(error);
      }

      const result = new Promise<SuccessReply>((resolvePromise, rejectPromise) => {
        if (fundsProgress) {
          fundsProgress.borrowing = true;
          fundsProgress.remainingBytes -= inputBytes;
          deps.adjustProgressCopyBytes(fundsProgress.database, -inputBytes);
          if (command.operation === 'open') fundsProgress.openUsed = true;
          else fundsProgress.itemUsed = true;
        }
        adjustBacking(database, inputBytes, materialBytes, targetHost);
        targetHost.pending += 1;
        for (const reservation of capacity) targetHost.capacity.add(reservation);
        for (const lease of workspaceLeases) targetHost.capacity.add(lease);
        if (closeout) closeout.borrowing = true;
        let publicationAbort: Disposable | undefined;
        const cancelUnposted = publicationGuard
          ? () => {
              if (!pending.get(id)?.posted) {
                complete(
                  id,
                  undefined,
                  new ControlStoreWorkerError('precondition', 'not-committed')
                );
              }
            }
          : undefined;
        const entry: PendingEntry<TRecovery> = {
          counted: !borrowed,
          host: targetHost,
          hostIncarnation: targetHost.incarnation,
          command: admittedRequest,
          ...footprint,
          request: admittedRequest,
          ...(recovery !== undefined ? { recovery } : {}),
          posted: false,
          ready: ready === undefined,
          materialBytes,
          inputBytes,
          capacity: [...capacity],
          workspaceLeases,
          ...(closeout ? { closeout } : {}),
          ...(fundsProgress ? { progressCopy: { credit: fundsProgress, bytes: inputBytes } } : {}),
          ...(schemaApplicationFacts ? { schemaApplicationFacts } : {}),
          ...(schedulerWorkspaceId === undefined ? {} : { schedulerWorkspaceId }),
          ...(publicationOutput && publicationGuard && cancelUnposted
            ? {
                productPublication: {
                  deadline: publicationGuard.deadline,
                  output: publicationOutput,
                  receipt: Promise.withResolvers<void>(),
                  detach: () => publicationAbort?.[Symbol.dispose](),
                },
              }
            : {}),
          decisionCell,
          stagePlan,
          deadline,
          originalKey,
          keyless,
          inputDigest,
          expectedTenure,
          ...(internalFlags?.expectedOpeningGeneration !== undefined
            ? { expectedOpeningGeneration: internalFlags.expectedOpeningGeneration }
            : {}),
          internalReattachOpen,
          ...(internalFlags?.onInternalFinalAck
            ? { onInternalFinalAck: internalFlags.onInternalFinalAck }
            : {}),
          resolve: resolvePromise,
          reject: rejectPromise,
        };
        const armHostSupervision = () => {
          if (!targetHost.supervisionTimer && !targetHost.failed && !targetHost.terminated) {
            const targetIncarnation = entry.hostIncarnation;
            targetHost.supervisionTimer = scheduleMonotonicTimer(() => {
              targetHost.supervisionTimer = undefined;
              if (
                targetHost.incarnation !== targetIncarnation ||
                targetHost.failed ||
                targetHost.terminated
              ) {
                return;
              }
              let headEntry: PendingEntry<TRecovery> | undefined;
              let anyEarlySettled = false;
              let anyUnknownAfterDeciding = false;
              for (const other of pending.values()) {
                if (other.host !== targetHost || !other.posted) continue;
                if (!headEntry || other.request.id < headEntry.request.id) {
                  headEntry = other;
                }
                if (other.callerSettledEarly) {
                  anyEarlySettled = true;
                  if (other.expiredAfterDeciding) anyUnknownAfterDeciding = true;
                }
              }
              if (anyUnknownAfterDeciding || headEntry?.callerSettledEarly) {
                fail(targetHost);
              } else if (anyEarlySettled) {
                // Head-of-line entry is still live; keep supervising until queued expired entries drain.
                armHostSupervision();
              }
            }, 1000);
            targetHost.supervisionTimer.unref?.();
          }
        };
        const settleCallerOnRevokeOrExpiry = (reason: 'aborted' | 'expired') => {
          if (pending.get(id) !== entry) return;
          if (entry.callerSettledEarly) {
            if (entry.posted && reason === 'expired') {
              const reachedDeciding = entry.stagePlan
                ? entry.stagePlan.stages.some((stage) => {
                    const state = readDecisionWord(stage.cell).state;
                    return state === 'DECIDING' || state === 'COMMITTED';
                  })
                : (() => {
                    const state = readDecisionWord(entry.decisionCell).state;
                    return state === 'DECIDING' || state === 'COMMITTED';
                  })();
              if (reachedDeciding) {
                entry.expiredAfterDeciding = true;
                reconciler.isolateHost(entry.host.index, 'deadline-expired-after-deciding');
              }
              armHostSupervision();
            }
            return;
          }
          if (!entry.posted) {
            if (entry.stagePlan) {
              tryMainRevokeStagePlan(entry.stagePlan, reason);
              for (const stage of entry.stagePlan.stages) {
                if (!sealDecisionFinal(stage.cell, 'REVOKED', 'NOT_COMMITTED', reason)) {
                  sealDecisionFinal(stage.cell, 'OPEN', 'NOT_COMMITTED', reason);
                }
              }
            } else {
              tryMainRevoke(entry.decisionCell, reason);
              if (!sealDecisionFinal(entry.decisionCell, 'REVOKED', 'NOT_COMMITTED', reason)) {
                sealDecisionFinal(entry.decisionCell, 'OPEN', 'NOT_COMMITTED', reason);
              }
            }
            complete(
              id,
              undefined,
              new ControlStoreWorkerError(
                reason === 'aborted' ? 'precondition' : 'busy',
                'not-committed'
              )
            );
            return;
          }
          let provedNotCommitted = false;
          if (entry.stagePlan) {
            tryMainRevokeStagePlan(entry.stagePlan, reason);
            provedNotCommitted = entry.stagePlan.stages.every((stage) => {
              const state = readDecisionWord(stage.cell).state;
              return state === 'REVOKED' || state === 'NOT_COMMITTED';
            });
          } else {
            tryMainRevoke(entry.decisionCell, reason);
            const state = readDecisionWord(entry.decisionCell).state;
            provedNotCommitted = state === 'REVOKED' || state === 'NOT_COMMITTED';
          }
          entry.callerSettledEarly = true;
          // R5 / RA16 / A09: Physical worker supervision MUST continue for any posted entry
          // whose caller settled early (whether via deadline expiry or abort before DECIDING).
          armHostSupervision();
          if (provedNotCommitted) {
            const err = new ControlStoreWorkerError(
              reason === 'aborted' ? 'precondition' : 'busy',
              'not-committed',
              undefined,
              {
                outcomeClass: 'refused',
                provedNotCommitted: true,
                productWritten: false,
                auditWritten: false,
                domainCode: reason,
                message: `Command settled as ${reason} via decision word before DECIDING.`,
              }
            );
            attachClassifiedWriteInputDigest(err, entry.inputDigest);
            entry.reject(err);
            return;
          }
          if (reason === 'expired') {
            entry.expiredAfterDeciding = true;
            reconciler.isolateHost(entry.host.index, 'deadline-expired-after-deciding');
          }
          const unknownErr = new ControlStoreWorkerError('unavailable', 'unknown');
          attachClassifiedWriteInputDigest(unknownErr, entry.inputDigest);
          entry.reject(unknownErr);
        };
        attachDecisionCellObserverMetadata(stagePlan ?? decisionCell, {
          attemptId: id,
          operation: entry.request.operation,
          databaseKey: database ?? 'control-store',
          originalKey: entry.originalKey,
        });
        if (callOptions?.signal) {
          entry.detachAbort = attachNonSuppressibleAbortRevoke(
            callOptions.signal,
            stagePlan ?? decisionCell,
            () => settleCallerOnRevokeOrExpiry('aborted')
          );
        }
        const commandFamily = resolveHostAuthorityWriteFamily(command);
        if (
          expectedTenure?.connectionId &&
          !connectionRegistry.isRevoked(expectedTenure.connectionId) &&
          (commandFamily === null || requiresCurrentReadyTenure(commandFamily))
        ) {
          entry.detachConnection = connectionRegistry.register(
            expectedTenure.connectionId,
            stagePlan ?? decisionCell,
            () => {
              if (pending.get(id) !== entry) return;
              if (entry.posted) armHostSupervision();
              else complete(id, undefined, new ControlStoreWorkerError('unavailable', 'unknown'));
            }
          );
        }
        if (command.operation === 'close' && database !== undefined) {
          // R5 / A4: Entering database close revokes all undecided pending writes on that database.
          for (const other of pending.values()) {
            if (
              other === entry ||
              !('database' in other.command) ||
              other.command.database !== database ||
              other.command.operation === 'close'
            )
              continue;
            if (other.stagePlan) {
              tryMainRevokeStagePlan(other.stagePlan, 'database-close');
            } else {
              tryMainRevoke(other.decisionCell, 'database-close');
            }
          }
        }
        if (command.operation !== 'shutdown' && command.operation !== 'shutdown-readers') {
          const waitMs = Math.max(0, Math.ceil(remainingTimeMs(deadline, nowMonotonicMs())));
          const timer = scheduleMonotonicTimer(
            () => settleCallerOnRevokeOrExpiry('expired'),
            waitMs
          );
          timer.unref?.();
          entry.deadlineTimer = timer;
        }
        pending.set(id, entry);
        handedToPending = true;
        emitRuntimeQueueSample('pending');
        emitCoreWriteEntryObservation({
          kind: 'enqueue',
          operation: entry.request.operation,
          databaseKey: database ?? 'control-store',
          originalKey: entry.originalKey,
          inputDigest: entry.inputDigest,
          attemptId: id,
          connectionGeneration: expectedTenure?.connectionGeneration,
        });
        if (database !== undefined && !borrowed) {
          outstanding.set(database, (outstanding.get(database) ?? 0) + 1);
          emitRuntimeQueueSample('outstanding');
        }
        if (publicationGuard && cancelUnposted) {
          publicationAbort = addAbortListener(publicationGuard.signal, cancelUnposted);
          if (publicationGuard.signal.aborted) return cancelUnposted();
        }
        worker.ref();
        if (ready !== undefined) {
          void ready.then(
            (reopened) => {
              if (pending.get(id) !== entry) return;
              if (
                reattaching &&
                (!reopened ||
                  !opening?.acknowledged ||
                  opening.retirement ||
                  deps.openings.get(opening.command.database) !== opening)
              ) {
                complete(
                  id,
                  undefined,
                  new ControlStoreWorkerError('unavailable', 'not-committed')
                );
                return;
              }
              entry.ready = true;
              post(entry);
            },
            (error: unknown) => {
              complete(
                id,
                undefined,
                new ControlStoreWorkerError(
                  error instanceof ControlStoreWorkerError ? error.code : 'unavailable',
                  'not-committed',
                  undefined,
                  undefined,
                  undefined,
                  { cause: error }
                )
              );
            }
          );
        } else {
          post(entry);
        }
      });

      const operation =
        ready === undefined
          ? result.then(
              () => undefined,
              () => undefined
            )
          : result;
      deps.trackOperation(operation, workspaceLeases);
      return readbackRequest === undefined
        ? result
        : result.catch((error: unknown) => settleUnknownRejection(readbackRequest, error));
    } catch (error) {
      return Promise.reject(error);
    } finally {
      if (!handedToPending) {
        for (const lease of workspaceLeases) lease.release();
      }
    }
  };
  executeInternalRef = executeInternal;

  /**
   * The one original-key readback (W8) after a keyed write whose commit is possible but unproved.
   * Every entry reads back here before it answers unknown: one bounded read inside the operation's
   * remaining allowance. The result is final for that answer, including a read that failed.
   */
  const readbackPossibleCommit = async (
    request: PossibleCommitReadback | undefined
  ): Promise<UnknownOutcomeReadback> => {
    if (request === undefined || request.inputDigest.length === 0 || deps.isStoppingOrClosed()) {
      return 'not-read';
    }
    try {
      return (await reconciler.readbackByOriginalKey(request)).kind;
    } catch {
      return 'read-failed';
    }
  };

  /**
   * Settles a keyed write rejected with an unknown commit or classified outcome before any entry
   * answers it, preserving proven rollback evidence and attaching the single readback result.
   */
  const settleUnknownRejection = async (
    request: PossibleCommitReadback,
    error: unknown
  ): Promise<never> => {
    if (
      !(error instanceof ControlStoreWorkerError) ||
      (error.commit !== 'unknown' && error.classified?.outcomeClass !== 'unknown')
    ) {
      throw error;
    }
    const readback = await readbackPossibleCommit(request);
    const commit = readback === 'proved-not-committed' ? 'not-committed' : error.commit;
    const classified =
      error.classified?.outcomeClass === 'unknown'
        ? { ...error.classified, readback }
        : error.classified;
    const settled =
      commit !== error.commit || classified !== error.classified
        ? new ControlStoreWorkerError(
            error.code,
            commit,
            error.domain,
            classified,
            error.ack,
            error.cause !== undefined ? { cause: error.cause } : undefined
          )
        : error;
    if (settled !== error) {
      attachClassifiedWriteInputDigest(settled, request.inputDigest);
    }
    unknownRejectionReadbacks.set(settled, readback);
    throw settled;
  };

  const executeSqlWrite = async (
    command: Extract<ControlWorkerCommand, { operation: 'write' }>,
    args?: CoreWriteEntryExecuteArgs<TRecovery>
  ): Promise<CoreWriteSqlOutcome> => {
    let workerAck: CommandFinalAck | undefined;
    const reply = await executeInternal(command, args, {
      onInternalFinalAck: (ack) => {
        workerAck = ack;
      },
    });
    const writeReply = reply as Extract<SuccessReply, { operation: 'write' }>;
    if (workerAck?.exactReplay) {
      if (workerAck.replyNotRetained) {
        return Object.freeze({
          disposition: 'exact-replay' as const,
          results: null,
          replyNotRetained: true as const,
        });
      }
      return Object.freeze({
        disposition: 'exact-replay' as const,
        results: writeReply.results,
        replyNotRetained: false as const,
      });
    }
    return Object.freeze({
      disposition: 'committed' as const,
      results: writeReply.results,
      replyNotRetained: false as const,
    });
  };

  const executeWithOutcome = async <Op extends ControlWorkerCommand['operation'], TResult>(
    command: Extract<ControlWorkerCommand, { operation: Op }>,
    extractResult: (reply: Extract<SuccessReply, { operation: Op }>) => TResult,
    args?: CoreWriteEntryExecuteArgs<TRecovery>
  ): Promise<CoreWriteOperationOutcome<TResult>> => {
    let workerAck: CommandFinalAck | undefined;
    let readbackRequest: PossibleCommitReadback | undefined;
    const reply = await executeInternal(command, args, {
      onInternalFinalAck: (ack) => {
        workerAck = ack;
      },
      captureReadback: (request) => {
        readbackRequest = request;
      },
    });
    if (!workerAck) {
      const unknown = new ControlStoreWorkerError('unavailable', 'unknown');
      if (readbackRequest === undefined) throw unknown;
      return await settleUnknownRejection(readbackRequest, unknown);
    }
    const productWritten = workerAck.productWritten === true;
    const auditWritten = workerAck.auditWritten === true;
    const replyNotRetained = workerAck.replyNotRetained === true;
    const disposition: CoreWriteOperationDisposition = workerAck.exactReplay
      ? 'exact-replay'
      : !productWritten && auditWritten
        ? 'audit-only-committed'
        : !productWritten && !auditWritten
          ? 'no-change'
          : 'product-committed';
    return Object.freeze({
      disposition,
      productWritten,
      auditWritten,
      replyNotRetained,
      result: extractResult(reply as Extract<SuccessReply, { operation: Op }>),
    });
  };

  /**
   * Answers an unknown classified result only after the one original-key readback (W8). A result
   * whose rejection was already settled carries that readback and is never read again.
   */
  const answerAfterReadback = async <Result>(
    request: PossibleCommitReadback | undefined,
    inputDigest: string,
    result: CoreWriteSubmitResult<Result>,
    settled?: UnknownOutcomeReadback
  ): Promise<{ readonly result: CoreWriteSubmitResult<Result>; readonly inputDigest: string }> => {
    if (result.ok || result.outcome.outcomeClass !== 'unknown') return { inputDigest, result };
    const readback = settled ?? (await readbackPossibleCommit(request));
    return { inputDigest, result: { ...result, outcome: { ...result.outcome, readback } } };
  };

  const executeClassified = async <Op extends ControlWorkerCommand['operation']>(
    rawCommand: CoreWriteOperationCommand<Op>,
    rawCallOptions?: CoreWriteCallOptions,
    expectedOpeningGeneration?: OpeningGeneration
  ): Promise<{
    readonly result: CoreWriteSubmitResult<CoreWriteOperationOkReply<Op>>;
    readonly inputDigest: string;
  }> => {
    const fallbackKey: CoreWriteOriginalKey = {
      kind: 'receipt',
      scope: 'control-store',
      key: `classified:${clientIncarnationId}:invalid`,
    };
    let callOptions: CoreWriteCallOptions | undefined;
    let command: CoreWriteOperationCommand<Op>;
    try {
      callOptions = freezeCallOptions(rawCallOptions);
      command = copyPublicInput('control-store', rawCommand);
    } catch (error) {
      const workerErr =
        error instanceof ControlStoreWorkerError
          ? error
          : new ControlStoreWorkerError(
              'invalid-request',
              'not-committed',
              undefined,
              undefined,
              undefined,
              { cause: error }
            );
      return {
        inputDigest: '',
        result: buildCoreWriteFailureResult({
          originalKey: fallbackKey,
          ack: null,
          candidate: classifyControlStoreWorkerFailure({
            originalKey: fallbackKey,
            ack: null,
            error: workerErr,
          }),
        }),
      };
    }
    let originalKey: CoreWriteOriginalKey = fallbackKey;
    let readbackRequest: PossibleCommitReadback | undefined;
    let capturedDigest = '';
    try {
      let workerAck: CommandFinalAck | undefined;
      const reply = await executeInternal(
        command as ControlWorkerCommand,
        { callOptions },
        {
          onInternalFinalAck: (ack) => {
            workerAck = ack;
          },
          captureInputDigest: (digest) => {
            capturedDigest = digest;
          },
          captureOriginalKey: (key) => {
            originalKey = key;
          },
          captureReadback: (request) => {
            readbackRequest = request;
          },
          ...(expectedOpeningGeneration !== undefined ? { expectedOpeningGeneration } : {}),
        }
      );
      const typedReply = reply as unknown as CoreWriteOperationOkReply<Op>;
      if (!workerAck) {
        return await answerAfterReadback(
          readbackRequest,
          capturedDigest,
          buildCoreWriteFailureResult({
            originalKey,
            ack: null,
            candidate: {
              outcomeClass: 'unknown',
              reason: 'post-deciding-error',
              originalKey,
              stages: [],
              productWritten: 'unknown',
              auditWritten: 'unknown',
            },
          })
        );
      }
      const successResult = settleAttemptFromFinalAck(
        { kind: 'command-final-ack', ack: workerAck },
        typedReply
      );
      if (!successResult) {
        return await answerAfterReadback(
          readbackRequest,
          capturedDigest,
          buildCoreWriteFailureResult({
            originalKey,
            ack: workerAck,
            candidate: {
              outcomeClass: 'unknown',
              reason: 'partial-stage-unknown',
              originalKey,
              stages: [...workerAck.stages],
              productWritten: 'unknown',
              auditWritten: workerAck.auditWritten,
            },
          })
        );
      }
      return {
        inputDigest: capturedDigest,
        result: successResult,
      };
    } catch (error) {
      const workerErr =
        error instanceof ControlStoreWorkerError
          ? error
          : new ControlStoreWorkerError('unavailable', 'unknown', undefined, undefined, undefined, {
              cause: error,
            });
      const workerAck = workerErr.ack ?? null;
      const attempted = command as ControlWorkerCommand;
      if (
        workerErr.commit === 'unknown' &&
        attempted.operation === 'core-journal' &&
        attempted.input.kind === 'host-desired-objects' &&
        attempted.input.mutation.kind === 'apply-sync' &&
        callOptions?.expectedTenure?.connectionId
      ) {
        const root = deps.openings.get(attempted.database)?.command.dataRoot;
        if (root)
          publicationBarrierByDataRoot
            .get(resolve(root))
            ?.invalidateReady(callOptions.expectedTenure.connectionId);
      }
      const baseClassified = classifyControlStoreWorkerFailure({
        originalKey,
        ack: workerAck,
        error: workerErr,
      });
      const classified =
        baseClassified.outcomeClass === 'refused' &&
        workerErr.domain &&
        'reasonCode' in workerErr.domain &&
        typeof workerErr.domain.reasonCode === 'string'
          ? {
              ...baseClassified,
              domainCode: workerErr.domain.reasonCode,
            }
          : baseClassified;
      return await answerAfterReadback(
        readbackRequest,
        capturedDigest,
        buildCoreWriteFailureResult({
          originalKey,
          ack: workerAck,
          candidate: classified,
        }),
        unknownRejectionReadbacks.get(workerErr)
      );
    }
  };

  const bindAdmittedNanoHostOwnerV2: CoreWriteClientPort['bindAdmittedNanoHostOwnerV2'] = async (
    rawInput: BindAdmittedNanoHostOwnerV2Input
  ): Promise<StorageResult<'nanohost', AdmittedNanoHostOwnerV2>> => {
    const input = freezeEntry(rawInput);
    const owner = 'nanohost' as const;
    try {
      const root = await realpath(input.dataRoot);
      const status = await deps.openServerOwner(root, deps.nanoHostStoreDescriptor);
      if (status.state !== 'ready') return status;
      const coreScope = deps.nativeProductScope(root, { kind: 'server' });
      const coreDatabase = `core:${coreScope.path}`;
      await deps.openDatabase({
        database: coreDatabase,
        path: coreScope.path,
        dataRoot: root,
        create: false,
        initialize: 'core',
        productOwner: coreScope.owner,
        contentMount: coreScope.contentMount,
      });
      const nanoHostDatabase = `server-owner:${serverStoragePath(root, owner)}`;
      const coreOpening = getOpeningRef(coreDatabase);
      const nanoHostOpening = getOpeningRef(nanoHostDatabase);
      const boundCore = deps.openings.get(coreDatabase);
      const coreIdentity = boundCore?.identity;
      const boundNanoHostOpening = deps.openings.get(nanoHostDatabase);
      const boundNanoHostIdentity = boundNanoHostOpening?.identity;
      if (
        !coreOpening ||
        !boundCore ||
        !coreIdentity ||
        !nanoHostOpening ||
        !boundNanoHostOpening
      ) {
        return { state: 'unavailable', owner, reason: 'recovery-required' };
      }
      const resolveLiveNanoHostOpening = () => {
        const opening = deps.openings.get(nanoHostOpening.databaseKey);
        if (
          !opening?.acknowledged ||
          opening !== boundNanoHostOpening ||
          opening.retirement ||
          opening.openingRequestId === undefined ||
          (boundNanoHostIdentity !== undefined && opening.identity !== boundNanoHostIdentity)
        ) {
          return null;
        }
        const ownerRef = getOpeningRef(nanoHostOpening.databaseKey);
        if (!ownerRef) return null;
        return { opening, ownerRef };
      };
      const publicationBarrier = input.publicationBarrier;
      const rootKey = resolve(root);
      publicationBarrierByDataRoot.set(rootKey, publicationBarrier);
      publicationBarrier.bindActiveConnectionObserver?.((binding) => {
        syncActiveConnectionToHost0({
          kind: 'core-write-active-connection',
          protocolVersion: CONTROL_WORKER_VERSION,
          action: 'register',
          dataRoot: rootKey,
          binding,
        });
      });
      const submitTargetClose: AdmittedNanoHostOwnerV2['submitTargetClose'] = async (
        closeRawInput
      ) => {
        let frozenTargetId: string;
        let frozenCloseIdentity: {
          readonly entry: 'session-close' | 'close-disconnected';
          readonly originalOccurrenceKey: string;
          readonly closedGeneration: number;
          readonly observedAuthorityGeneration: number | null;
        };
        let frozenExpectedTenure: HostTenureBinding | null;
        let frozenDeadline: AbsoluteMonotonicDeadline;
        let liveControl: CoreWriteLiveControl | undefined;
        try {
          if (closeRawInput === null || typeof closeRawInput !== 'object') {
            throw new CoreWriteEntryError(
              'forbidden_value',
              'submitTargetClose input must be a plain object.'
            );
          }
          const frozenCloseInput = freezeEntry(closeRawInput) as {
            readonly targetId?: unknown;
            readonly closeIdentity?: unknown;
            readonly expectedTenure?: unknown;
            readonly deadline?: unknown;
            readonly liveControl?: CoreWriteLiveControl | undefined;
          };
          const rawTargetId = frozenCloseInput.targetId;
          const rawCloseIdentity = frozenCloseInput.closeIdentity;
          const rawExpectedTenure = frozenCloseInput.expectedTenure;
          const rawDeadline = frozenCloseInput.deadline;
          liveControl = frozenCloseInput.liveControl;
          if (typeof rawTargetId !== 'string' || rawTargetId.length === 0) {
            throw new CoreWriteEntryError(
              'forbidden_value',
              'targetId must be a non-empty string.'
            );
          }
          frozenTargetId = rawTargetId;
          const copiedClose = freezePlainEntryValue(rawCloseIdentity) as Record<string, unknown>;
          if (
            copiedClose === null ||
            typeof copiedClose !== 'object' ||
            (copiedClose.entry !== 'session-close' && copiedClose.entry !== 'close-disconnected') ||
            typeof copiedClose.originalOccurrenceKey !== 'string' ||
            copiedClose.originalOccurrenceKey.length === 0 ||
            typeof copiedClose.closedGeneration !== 'number' ||
            (copiedClose.observedAuthorityGeneration !== null &&
              typeof copiedClose.observedAuthorityGeneration !== 'number')
          ) {
            throw new CoreWriteEntryError('forbidden_value', 'Invalid closeIdentity payload.');
          }
          frozenCloseIdentity = Object.freeze({
            entry: copiedClose.entry,
            originalOccurrenceKey: copiedClose.originalOccurrenceKey,
            closedGeneration: copiedClose.closedGeneration,
            observedAuthorityGeneration: copiedClose.observedAuthorityGeneration,
          });
          frozenExpectedTenure =
            rawExpectedTenure === null || rawExpectedTenure === undefined
              ? null
              : (freezePlainEntryValue(rawExpectedTenure) as HostTenureBinding);
          const copiedDeadline = freezePlainEntryValue(rawDeadline) as Record<string, unknown>;
          if (
            copiedDeadline === null ||
            typeof copiedDeadline !== 'object' ||
            typeof copiedDeadline.deadlineMs !== 'number' ||
            !Number.isFinite(copiedDeadline.deadlineMs) ||
            typeof copiedDeadline.originBudgetMs !== 'number' ||
            !Number.isFinite(copiedDeadline.originBudgetMs) ||
            copiedDeadline.originBudgetMs < 0
          ) {
            throw new CoreWriteEntryError('forbidden_value', 'Invalid deadline payload.');
          }
          frozenDeadline = copiedDeadline as unknown as AbsoluteMonotonicDeadline;
        } catch (error) {
          const fallbackKey: CoreWriteOriginalKey = Object.freeze({
            kind: 'transport-occurrence',
            scope: 'invalid',
            key: 'invalid-close-identity',
          });
          return buildCoreWriteFailureResult({
            originalKey: fallbackKey,
            ack: null,
            candidate: {
              outcomeClass: 'refused',
              provedNotCommitted: true,
              productWritten: false,
              auditWritten: false,
              domainCode: 'invalid_request',
              message:
                error instanceof Error
                  ? error.message
                  : 'Invalid closeIdentity payload refused at entry.',
            },
          });
        }
        const frozenOriginalKey: CoreWriteOriginalKey = Object.freeze({
          kind: 'transport-occurrence',
          scope: frozenTargetId,
          key: frozenCloseIdentity.originalOccurrenceKey,
        });

        const wait = await publicationBarrier.awaitPublished(
          frozenTargetId,
          frozenDeadline,
          liveControl?.signal
        );
        if (wait.state !== 'published') {
          return buildCoreWriteFailureResult({
            originalKey: frozenOriginalKey,
            ack: null,
            candidate:
              wait.state === 'recovery-required'
                ? {
                    outcomeClass: 'unknown',
                    reason: 'partial-stage-unknown',
                    originalKey: frozenOriginalKey,
                    stages: [],
                    productWritten: 'unknown',
                    auditWritten: 'unknown',
                  }
                : {
                    outcomeClass: 'refused',
                    provedNotCommitted: true,
                    productWritten: false,
                    auditWritten: false,
                    domainCode: wait.state,
                    message: wait.waitReason,
                  },
          });
        }
        const closeWaitOptions: CoreWriteCallOptions = {
          deadline: frozenDeadline,
          ...(liveControl?.signal ? { signal: liveControl.signal } : {}),
        };
        const pendingOpening = deps.openings.get(nanoHostOpening.databaseKey);
        const pendingHost = pendingOpening ? hosts[pendingOpening.hostIndex] : undefined;
        try {
          if (pendingHost?.failed && !pendingHost.terminated) {
            await awaitSupervised(pendingHost.exited.promise, closeWaitOptions);
          }
          const reattachOpening = deps.openings.get(nanoHostOpening.databaseKey);
          const reattachHost = reattachOpening ? hosts[reattachOpening.hostIndex] : undefined;
          if (reattachHost?.reattachPromise) {
            await awaitSupervised(
              reattachHost.reattachPromise.catch(() => false),
              closeWaitOptions
            );
          }
        } catch (error) {
          if (error instanceof ControlStoreWorkerError && error.commit === 'not-committed') {
            return buildCoreWriteFailureResult({
              originalKey: frozenOriginalKey,
              ack: null,
              candidate: {
                outcomeClass: 'refused',
                provedNotCommitted: true,
                productWritten: false,
                auditWritten: false,
                domainCode: error.code === 'busy' ? 'deadline_exceeded' : 'aborted',
                message: error.message,
              },
            });
          }
          throw error;
        }
        const liveInitial = resolveLiveNanoHostOpening();
        if (!liveInitial) {
          return buildCoreWriteFailureResult({
            originalKey: frozenOriginalKey,
            ack: null,
            candidate: {
              outcomeClass: 'refused',
              provedNotCommitted: true,
              productWritten: false,
              auditWritten: false,
              domainCode: 'owner_recovery_required',
              message: 'NanoHost opening is not acknowledged for close.',
            },
          });
        }
        const opening = liveInitial.opening;
        const openingRequestId = opening.openingRequestId!;
        const closeToken = publicationBarrier.beginPublication(
          frozenTargetId,
          frozenCloseIdentity.originalOccurrenceKey,
          'closing'
        );
        try {
          const closePayload: CoreWriteOperationCommand<'nanohost-owner'> = {
            operation: 'nanohost-owner',
            database: nanoHostOpening.databaseKey,
            openingRequestId,
            mutation: {
              kind: 'runtime-target-close',
              occurrenceId: frozenCloseIdentity.originalOccurrenceKey,
              targetId: frozenTargetId,
              closedGeneration: frozenCloseIdentity.closedGeneration,
              authoritativeGeneration: frozenCloseIdentity.observedAuthorityGeneration,
            },
          };
          const { result: submitted } = await executeClassified(
            closePayload,
            {
              originalKey: frozenOriginalKey,
              expectedTenure: frozenExpectedTenure,
              deadline: frozenDeadline,
              ...(liveControl?.signal ? { signal: liveControl.signal } : {}),
            },
            opening.openingGeneration
          );
          if (submitted.ok) {
            if (
              !submitted.ack?.exactReplay &&
              frozenExpectedTenure &&
              publicationBarrier.isOriginalConnectionCurrent(frozenExpectedTenure)
            ) {
              publicationBarrier.revokeSessionSynchronously(
                frozenExpectedTenure,
                frozenCloseIdentity
              );
            }
            publicationBarrier.completePublication(
              closeToken,
              frozenCloseIdentity.closedGeneration
            );
          } else {
            publicationBarrier.markPublicationLost(
              closeToken,
              `close_submit_${submitted.outcome.outcomeClass}`
            );
          }
          return submitted;
        } catch (error) {
          publicationBarrier.markPublicationLost(
            closeToken,
            error instanceof Error ? error.message : 'close_submit_failed'
          );
          throw error;
        }
      };
      const ownerV2: AdmittedNanoHostOwnerV2 = Object.freeze({
        coreOpening,
        nanoHostOpening,
        client: deps.getClientPort(),
        publicationBarrier,
        subscribeCoreCommits: (notify: () => void) => {
          let waiters = commitWaiters.get(coreDatabase);
          if (!waiters) {
            waiters = new Set();
            commitWaiters.set(coreDatabase, waiters);
          }
          waiters.add(notify);
          return () => {
            if (waiters.delete(notify) && waiters.size === 0) commitWaiters.delete(coreDatabase);
          };
        },
        readCoreSnapshot: async <QueryName extends CoreWriteReadQueryName>(
          queryName: QueryName,
          params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
          deadline: AbsoluteMonotonicDeadline,
          signal?: AbortSignal
        ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> => {
          params = freezePlainEntryValue(params);
          const current = deps.openings.get(coreDatabase);
          if (current !== boundCore || current.identity !== coreIdentity) {
            return { state: 'unavailable', kind: 'opening-mismatch', reason: 'Core file changed.' };
          }
          return reader.readSnapshot(
            {
              commandClass: 'read',
              databaseKey: coreDatabase,
              expectedOpeningGeneration: current.openingGeneration,
              queryName,
              params,
              deadline,
            },
            signal
          );
        },
        readNanoHostSnapshot: <QueryName extends CoreWriteReadQueryName>(
          queryName: QueryName,
          params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
          deadline: AbsoluteMonotonicDeadline,
          signal?: AbortSignal
        ) => {
          params = freezePlainEntryValue(params);
          const liveSnapshotOpening = resolveLiveNanoHostOpening();
          if (!liveSnapshotOpening)
            return Promise.resolve({
              state: 'unavailable' as const,
              kind: 'opening-mismatch' as const,
              reason: 'Native file changed.',
            });
          return reader.readSnapshot(
            {
              commandClass: 'read',
              databaseKey: nanoHostOpening.databaseKey,
              expectedOpeningGeneration: liveSnapshotOpening.opening.openingGeneration,
              queryName,
              params,
              deadline,
            },
            signal
          );
        },
        submitTargetClose,
      });
      return { state: 'ready', value: ownerV2 };
    } catch (error) {
      return deps.serverOwnerUnavailable(owner, error);
    }
  };

  const pauseForDataRootBackup = async (
    rawDatabase?: string | readonly string[],
    rawOptions?: CoreWriteCallOptions
  ): Promise<() => void> => {
    let options: CoreWriteCallOptions | undefined;
    let targetDatabases: ReadonlySet<string> | undefined;
    try {
      options = freezeCallOptions(rawOptions);
      if (rawDatabase !== undefined) {
        const frozenDatabase = freezePlainEntryValue(rawDatabase);
        if (typeof frozenDatabase === 'string') {
          if (frozenDatabase.length === 0) {
            throw new CoreWriteEntryError(
              'forbidden_value',
              'Backup target database must be non-empty.'
            );
          }
          targetDatabases = new Set([frozenDatabase]);
        } else if (Array.isArray(frozenDatabase)) {
          if (
            frozenDatabase.length === 0 ||
            !frozenDatabase.every(
              (item): item is string => typeof item === 'string' && item.length > 0
            )
          ) {
            throw new CoreWriteEntryError(
              'forbidden_value',
              'Backup target databases must be non-empty strings.'
            );
          }
          targetDatabases = new Set(frozenDatabase);
        } else {
          throw new CoreWriteEntryError(
            'forbidden_value',
            'Backup target database must be a string or string array.'
          );
        }
      }
    } catch (error) {
      if (error instanceof CoreWriteEntryError) {
        throw new ControlStoreWorkerError(
          'invalid-request',
          'not-committed',
          undefined,
          undefined,
          undefined,
          { cause: error }
        );
      }
      throw error;
    }
    assertAdmitted(options);
    deps.assertAccepting();
    const failed = () => {
      if (targetDatabases === undefined) return hosts.some((host) => host.failed);
      for (const db of targetDatabases) {
        const opening = deps.openings.get(db);
        if (opening !== undefined && hosts[opening.hostIndex]!.failed) return true;
      }
      return false;
    };
    if (failed()) throw new ControlStoreWorkerError('unavailable', 'not-committed');
    if (targetDatabases === undefined && hasRootBackupHold()) {
      throw new ControlStoreWorkerError('busy', 'not-committed');
    }
    let resumeCommunication: (() => void) | null = null;
    const awaitWithinBudget = <T>(work: Promise<T>): Promise<T> => awaitSupervised(work, options);
    const collectActiveDependencies = (): Promise<void>[] => {
      const depsList: Promise<void>[] = [];
      for (const existing of backupTickets.values()) {
        // RA21 / A03: A waiting ticket holds nothing and must not block non-conflicting captures or holds.
        if (existing.state !== 'draining' && existing.state !== 'held') continue;
        if (ticketConflictsWithTargets(existing, targetDatabases)) {
          depsList.push(existing.released);
        }
      }
      return depsList;
    };
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolveWait) => {
      resolveReleased = resolveWait;
    });
    const ticket: CoreWriteDatabaseHold<TRecovery> = {
      ticketId: `pause-${++nextBackupTicketId}`,
      databases: targetDatabases,
      state: 'waiting',
      released,
      resolveReleased,
      drain: undefined,
    };
    backupTickets.set(ticket.ticketId, ticket);

    const finishTicket = (finalState: 'released' | 'cancelled'): void => {
      if (ticket.state === 'released' || ticket.state === 'cancelled') return;
      const wasActive = ticket.state === 'draining' || ticket.state === 'held';
      ticket.state = finalState;
      ticket.drain = undefined;
      backupTickets.delete(ticket.ticketId);
      if (wasActive && targetDatabases === undefined) {
        deps.resumeNanoHostJournalReceivers();
      }
      resolveReleased();
      if (wasActive) {
        for (const entry of pending.values()) if (!entry.posted) post(entry);
      }
      const releaseComm = resumeCommunication;
      resumeCommunication = null;
      releaseComm?.();
    };

    try {
      // A03 + A04: Wait while holding NOTHING; recheck all conflicting active holds after any await
      // (including Communication producer drain) so grant is atomic and all-or-nothing.
      for (;;) {
        const activeDeps = collectActiveDependencies();
        if (activeDeps.length > 0) {
          if (resumeCommunication) {
            const releaseComm = resumeCommunication;
            resumeCommunication = null;
            releaseComm();
          }
          await awaitWithinBudget(Promise.all(activeDeps));
          continue;
        }
        assertAdmitted(options);
        deps.assertAccepting();
        if (failed()) throw new ControlStoreWorkerError('unavailable', 'not-committed');
        if (targetDatabases === undefined && hasRootBackupHold()) {
          throw new ControlStoreWorkerError('busy', 'not-committed');
        }
        if (targetDatabases === undefined) {
          if (!resumeCommunication) {
            resumeCommunication = deps.holdCommunicationProducers();
            if (!resumeCommunication) {
              throw new ControlStoreWorkerError('busy', 'not-committed');
            }
          }
          if (deps.hasActiveCommunicationProducers()) {
            await awaitWithinBudget(deps.awaitCommunicationProducers());
            if (failed()) {
              throw new ControlStoreWorkerError('unavailable', 'not-committed');
            }
            continue;
          }
          if (deps.hasActiveServerWorkProducers()) {
            throw new ControlStoreWorkerError('busy', 'not-committed');
          }
        }
        if (collectActiveDependencies().length > 0) {
          continue;
        }
        break;
      }
      ticket.state = 'draining';
      if (targetDatabases === undefined) {
        deps.suspendNanoHostJournalReceivers();
      }
      for (const entry of pending.values()) {
        if (
          entry.checkingPost &&
          ticketConflictsWithTargets(ticket, entry.databases, entry.workspacePrefix)
        ) {
          entry.checkingPost.obsolete = true;
        }
      }
      await awaitWithinBudget(
        new Promise<void>((resolveDrain) => {
          ticket.drain = resolveDrain;
          completeBackupDrain();
        })
      );
      assertAdmitted(options);
      deps.assertAccepting();
      if (failed()) throw new ControlStoreWorkerError('unavailable', 'not-committed');
      ticket.state = 'held';
    } catch (error) {
      finishTicket('cancelled');
      throw error;
    }
    return () => finishTicket('released');
  };

  const selectHostIndex = (command: Omit<OpenCommand, 'operation'>): CoreWriteHostIndex => {
    const candidates =
      command.productOwner?.kind === 'server' ||
      command.initialize === 'core' ||
      command.serverOwner?.owner === 'nanohost'
        ? hosts.slice(0, 1)
        : hosts.slice(1);
    const counts = new Map(candidates.map((host) => [host.index, 0]));
    for (const opening of deps.openings.values()) {
      if (counts.has(opening.hostIndex)) {
        counts.set(opening.hostIndex, counts.get(opening.hostIndex)! + 1);
      }
    }
    const chosen = candidates
      .filter((candidate) => !candidate.failed && !reconciler.isHostIsolated(candidate.index))
      .reduce<WriterHost | undefined>(
        (least, candidate) =>
          least === undefined || counts.get(candidate.index)! < counts.get(least.index)!
            ? candidate
            : least,
        undefined
      );
    if (!chosen) throw new ControlStoreWorkerError('unavailable', 'not-committed');
    return chosen.index;
  };

  const shutdownHosts = async (input: {
    readonly drainMainReaders: (paths: readonly string[]) => Promise<void>;
    readonly closeWorkspaceReaders: () => void;
    readonly onFailures: (error: unknown) => void;
  }): Promise<readonly unknown[]> => {
    const readerFailures: unknown[] = [];
    const shutdownFailures: unknown[] = [];
    try {
      await readWorkerClient.shutdown();
      await input.drainMainReaders([...deps.openings.values()].map((opening) => opening.path));
      input.closeWorkspaceReaders();
      await Promise.allSettled(
        hosts
          .map((host) => host.reattachPromise)
          .filter((item): item is Promise<boolean> => item !== undefined)
      );
      const liveHosts = hosts.filter((host) => host.worker && !host.failed);
      const releases = await Promise.allSettled(
        liveHosts.map((host) =>
          executeInternal({ operation: 'shutdown-readers' }, { targetHostIndex: host.index })
        )
      );
      const drained: Array<readonly [string, string][]> = [];
      for (const release of releases) {
        if (release.status === 'rejected') readerFailures.push(release.reason);
        else if (release.value.operation !== 'shutdown-readers')
          readerFailures.push(new Error('Reader drain failed.'));
        else drained.push([...release.value.vaultUsers]);
      }
      if (readerFailures.length > 0) {
        return readerFailures;
      }
      const coldUsers = new Map<string, string>(takeVaultUserHomes());
      for (const homes of drained) {
        for (const [identity, path] of homes) coldUsers.set(identity, path);
      }
      const openingPaths = new Set<string>();
      for (const opening of deps.openings.values()) {
        openingPaths.add(opening.path);
        if (opening.identity) coldUsers.delete(opening.identity);
      }
      for (const [identity, path] of coldUsers) {
        if (openingPaths.has(path)) coldUsers.delete(identity);
      }
      if (coldUsers.size > 0) await input.drainMainReaders([...coldUsers.values()]);
      const coldUserPairs: readonly [string, string][] = [...coldUsers.entries()];
      const shutdowns = await Promise.allSettled(
        liveHosts.map((host) =>
          executeInternal(
            {
              operation: 'shutdown',
              ...(host === hosts[0] && coldUserPairs.length > 0
                ? { coldUsers: coldUserPairs }
                : {}),
            },
            { targetHostIndex: host.index }
          )
        )
      );
      for (const outcome of shutdowns) {
        if (outcome.status === 'rejected') {
          shutdownFailures.push(outcome.reason);
          input.onFailures(outcome.reason);
        }
      }
      return shutdownFailures;
    } finally {
      try {
        await readWorkerClient.shutdown();
        await Promise.all(hosts.map((host) => host.worker?.terminate()));
      } finally {
        input.closeWorkspaceReaders();
      }
      for (const host of hosts) {
        fail(host);
        for (const reservation of host.capacity) reservation.release();
        host.capacity.clear();
      }
      armedWorkerSeamMessages.clear();
      testSeamsController.dispose();
      unbindRuntimeSnapshot();
      unbindTestSeams();
      connectionRegistry.clear();
      publicationBarrierByDataRoot.clear();
      commitWaiters.clear();
      reconciler.clear();
      for (const ticket of backupTickets.values()) {
        ticket.state = 'cancelled';
        ticket.drain = undefined;
        ticket.resolveReleased();
      }
      backupTickets.clear();
      backing.clear();
      emitRuntimeQueueSample('backing');
    }
  };

  function ownerSnapshot<Owner extends 'server-work' | 'communication'>(
    owner: Owner,
    opening: TOpening,
    available: () => boolean
  ) {
    const databaseKey = opening.command.database;
    const identity = opening.identity;
    return async <Name extends Extract<keyof CoreWriteReadQueryMap, `${Owner}.${string}`>>(
      queryName: Name,
      params: Readonly<CoreWriteReadQueryMap[Name]['params']>
    ): Promise<StorageResult<Owner, CoreWriteReadQueryMap[Name]['result']>> => {
      try {
        params = freezePlainEntryValue(params);
        if (
          !identity ||
          identity !== opening.identity ||
          deps.openings.get(databaseKey) !== opening ||
          !available() ||
          opening.retirement ||
          !opening.acknowledged
        )
          throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
        const snapshot = await reader.readSnapshot({
          commandClass: 'read',
          databaseKey,
          expectedOpeningGeneration: opening.openingGeneration,
          queryName,
          params,
          deadline: deadlineFromTimeoutMs(DEFAULT_CORE_WRITE_TIMEOUT_MS),
        });
        if (snapshot.state === 'value') return { state: 'ready', value: snapshot.value };
        return {
          state: 'unavailable',
          owner,
          reason: snapshot.state === 'failed-verification' ? 'corrupt' : 'recovery-required',
        };
      } catch (error) {
        return deps.serverOwnerUnavailable(owner, error);
      }
    };
  }
  async function readAdmittedUser<Name extends Extract<CoreWriteReadQueryName, `user.${string}`>>(
    opening: TOpening,
    raw: Omit<BoundedSnapshotReadRequest<Name>, 'expectedOpeningGeneration'> & {
      userScope: { dataRoot: string; userId: string };
    }
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[Name]['result']>> {
    const request = freezePlainEntryValue(raw);
    const {
      databaseKey,
      deadline,
      userScope: { dataRoot, userId },
    } = request;
    if (opening.retirement || opening.closing)
      throw new ControlStoreWorkerError('busy', 'not-committed');
    if (deps.openings.get(databaseKey) !== opening || opening.command.initialize !== 'user')
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    // Register before waiting for OPEN. Close joins acquisition and then the physical
    // Worker flight, even when the caller times out before the Worker reply.
    const acquisition = Promise.withResolvers<void>();
    opening.inFlightReads.add(acquisition.promise);
    try {
      if (!opening.acknowledged) await awaitSupervised(opening.promise, { deadline });
      const identity = opening.identity;
      const reattach = hosts[opening.hostIndex]!.reattachPromise;
      if (reattach) await awaitSupervised(reattach, { deadline });
      const expectedOpeningGeneration = opening.openingGeneration;
      const assertCurrent = () => {
        assertScopeAdmitted(dataRoot, 'user', userId);
        if (
          deps.isStoppingOrClosed() ||
          !identity ||
          !opening.acknowledged ||
          deps.openings.get(databaseKey) !== opening ||
          opening.identity !== identity ||
          opening.openingGeneration !== expectedOpeningGeneration
        )
          throw new ControlStoreWorkerError('precondition', 'not-committed');
      };
      assertCurrent();
      const result = await executeBoundedSnapshotRead(
        { ...request, expectedOpeningGeneration },
        undefined,
        opening
      );
      assertCurrent();
      return result;
    } finally {
      opening.inFlightReads.delete(acquisition.promise);
      acquisition.resolve();
      completeBackupDrain();
    }
  }

  return {
    hostPlacement: CORE_HOST_PLACEMENT_RULE,
    reconciler,
    reader,
    /** Join the original User OPEN. Absence is distinct from an uncertain or retired opening. */
    async readUserSnapshot<Name extends Extract<CoreWriteReadQueryName, `user.${string}`>>(
      dataRoot: string,
      userId: string,
      queryName: Name,
      params: Readonly<CoreWriteReadQueryMap[Name]['params']>
    ): Promise<StorageResult<'user', CoreWriteReadQueryMap[Name]['result']>> {
      const owner = 'user';
      try {
        params = freezePlainEntryValue(params);
        if (
          typeof dataRoot !== 'string' ||
          typeof userId !== 'string' ||
          typeof queryName !== 'string' ||
          !queryName.startsWith('user.')
        )
          throw new ControlStoreWorkerError('invalid-request', 'not-committed');
        assertScopeAdmitted(dataRoot, 'user', userId);
        const path = userDbPath(dataRoot, userId);
        const database = `user:${path}`;
        const pending = deps.openings.get(database);
        const release = deps.reserveScopeReadAcquisition(path);
        try {
          if (!pending) {
            if (
              !(await stat(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return undefined;
                throw error;
              }))
            ) {
              if (!deps.openings.has(database))
                return { state: 'unavailable', owner, reason: 'missing' };
            }
          }
          const initial = pending ?? deps.openings.get(database);
          if (initial) {
            if (initial.retirement || initial.closing)
              return { state: 'unavailable', owner, reason: 'busy' };
            if (
              !isDeepStrictEqual(initial.command, {
                database,
                path,
                create: initial.command.create,
                initialize: 'user',
              })
            )
              throw new ControlStoreWorkerError('precondition', 'not-committed');
          } else await deps.openDatabase({ database, path, create: false, initialize: 'user' });
          const opening = initial ?? deps.openings.get(database);
          if (!opening || opening.path !== path)
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          const result = await readAdmittedUser(opening, {
            commandClass: 'read',
            databaseKey: database,
            userScope: { dataRoot, userId },
            queryName,
            params,
            deadline: deadlineFromTimeoutMs(DEFAULT_CORE_WRITE_TIMEOUT_MS),
          });
          if (result.state !== 'value')
            return {
              state: 'unavailable',
              owner,
              reason: result.state === 'failed-verification' ? 'corrupt' : 'recovery-required',
            };
          return { state: 'ready', value: result.value };
        } finally {
          release();
        }
      } catch (error) {
        if (error instanceof ControlStoreWorkerError && error.code === 'busy')
          return { state: 'unavailable', owner, reason: 'busy' };
        return deps.serverOwnerUnavailable(owner, error);
      }
    },
    /** Only the existing acknowledged Server-work owner may serve a product snapshot. */
    async readServerWorkSnapshot<
      Name extends Extract<keyof CoreWriteReadQueryMap, `server-work.${string}`>,
    >(
      dataRoot: string,
      name: Name,
      params: Readonly<CoreWriteReadQueryMap[Name]['params']>
    ): Promise<StorageResult<'server-work', CoreWriteReadQueryMap[Name]['result']>> {
      const owner = 'server-work';
      try {
        params = freezePlainEntryValue(params);
        if (
          typeof dataRoot !== 'string' ||
          typeof name !== 'string' ||
          !name.startsWith('server-work.')
        )
          throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
        const path = serverStoragePath(dataRoot, owner);
        const opening = deps.openings.get(`server-owner:${path}`);
        if (
          !opening?.acknowledged ||
          opening.path !== path ||
          opening.command.serverOwner?.owner !== owner ||
          opening.command.dataRoot !== dataRoot
        )
          throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
        const generation = opening.openingGeneration;
        const available = () =>
          !deps.isStoppingOrClosed() &&
          !hosts[opening.hostIndex]!.failed &&
          opening.openingGeneration === generation;
        return await ownerSnapshot(owner, opening, available)(name, params);
      } catch (error) {
        return deps.serverOwnerUnavailable(owner, error);
      }
    },
    /** Public producers carry identities only. Credits and leases never come from callers. */
    async runOperation(operation, publication, closeout) {
      return deps.runProducer(
        undefined,
        operation,
        freezeEntry(publication),
        freezeEntry(closeout)
      );
    },
    /** One User journal stage, with the receipt and its Audit in the same deciding transaction. */
    async userNotebookStage(
      dataRoot: string,
      input: import('./scoped-notebook-sql-codecs.js').UserNotebookStage
    ): Promise<null> {
      input = freezeEntry(input);
      assertScopeAdmitted(dataRoot, 'user', input.userId);
      const path = userDbPath(dataRoot, input.userId);
      const database = `user:${path}`;
      const command = { database, path, create: false, initialize: 'user' as const };
      return deps.runProducer(command, async () => {
        await deps.openDatabase(command);
        assertScopeAdmitted(dataRoot, 'user', input.userId);
        const reply = await executeInternal({
          operation: 'user-notebook-stage',
          database,
          input,
        });
        if (reply.operation !== 'user-notebook-stage' || reply.result !== null)
          throw new ControlStoreWorkerError('invalid-request', 'unknown');
        return null;
      });
    },
    assertAdmitted,
    isAdmitted,
    awaitSupervised,
    execute: (command, args) => executeInternal(command, args),
    executeSqlWrite,
    executeWithOutcome,
    executeClassified,
    coreJournalClassified: async (database, rawInput, options, rawContext) => {
      const input = copyPublicInput(database, rawInput);
      if (input.kind !== 'host-desired-objects') {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      const context = rawContext ? copyPublicInput(database, rawContext) : undefined;
      return executeClassified<'core-journal'>(
        { operation: 'core-journal', database, input, ...(context ? { context } : {}) },
        options
      );
    },
    selectHostIndex,
    isHostIndexFailed: (hostIndex) => hosts[hostIndex]!.failed === true,
    awaitHostIndexExited: async (hostIndex) => {
      await hosts[hostIndex]!.exited.promise;
    },
    failHostIndex: (hostIndex) => {
      fail(hosts[hostIndex]!);
    },
    isOpeningHostFailed: (opening) =>
      opening !== undefined && hosts[opening.hostIndex]!.failed === true,
    isAnyHostFailed: () => hosts.some((host) => host.failed),
    awaitOpeningHostExited: async (opening) => {
      await hosts[opening.hostIndex]!.exited.promise;
    },
    awaitOpeningHostReattach: async (opening) => {
      const promise = hosts[opening.hostIndex]!.reattachPromise;
      if (promise) await promise;
    },
    hasOpeningHostCapacity: (opening, reservation) =>
      opening !== undefined && hosts[opening.hostIndex]!.capacity.has(reservation as never),
    failOpeningHost: (opening) => {
      fail(hosts[opening.hostIndex]!);
    },
    failAndTerminateOpeningHost: async (opening) => {
      const host = hosts[opening.hostIndex]!;
      fail(host);
      await host.worker?.terminate();
    },
    materialBytesFor: (database) => backing.get(database)?.materialBytes ?? 0,
    inputBytesFor: (database) => backing.get(database)?.inputBytes ?? 0,
    adjustBacking: (database, inputDelta, materialDelta) => {
      adjustBacking(database, inputDelta, materialDelta);
    },
    outstandingCount: (database) => outstanding.get(database) ?? 0,
    incrementOutstanding: (database) => {
      outstanding.set(database, (outstanding.get(database) ?? 0) + 1);
      emitRuntimeQueueSample('outstanding');
    },
    releaseOutstanding,
    pendingTurnPublications,
    hasPendingForPath: (physicalPath) => {
      for (const entry of pending.values()) {
        if (
          'database' in entry.command &&
          deps.openings.get(entry.command.database)?.path === physicalPath
        ) {
          return true;
        }
      }
      return false;
    },
    copyPublicInput,
    copyTurnPublicationInput,
    estimateProgressCopyBytes: (database, progressPublication, target) => {
      const itemBytes = controlWorkerInputBytes({
        operation: 'item',
        database,
        input: progressPublication,
        version: CONTROL_WORKER_VERSION,
        id: Number.MAX_SAFE_INTEGER,
      });
      // SUP-W1-STAGED-BOUND-1215: When an oversized progress Item (> 64 KiB) is externalized as stagedItem,
      // the staged descriptor adds bounded locator/staging metadata alongside the real payload bytes.
      const stagedEnvelopeOverhead = itemBytes > 64 * 1024 ? 2048 : 0;
      return (
        Math.max(
          itemBytes + stagedEnvelopeOverhead,
          controlWorkerInputBytes({
            ...target,
            operation: 'open',
            version: CONTROL_WORKER_VERSION,
            id: Number.MAX_SAFE_INTEGER,
          })
        ) + 64
      );
    },
    isValidOpenCommand: (command) =>
      isControlWorkerRequest({
        ...command,
        operation: 'open',
        version: CONTROL_WORKER_VERSION,
        id: 0,
      }),
    parseSchemaApplicationFacts: (raw) => ControlSchemaApplicationFactsSchema.parse(raw),
    parseSchemaApplicationInput: (raw) => ControlSchemaApplicationInputSchema.parse(raw),
    parseSchemaApplicationRefusal: (raw) => ControlSchemaApplicationRefusalSchema.parse(raw),
    parseWorkspaceQueueInputWire: (raw) => {
      const parsed = ControlWorkspaceQueueInputWireSchema.safeParse(raw);
      return parsed.success
        ? { success: true as const, data: parsed.data }
        : { success: false as const };
    },
    pinInspectionConnection(dataRoot, targetId) {
      // Freeze only the issued identity. The writer still decides against its own live slot.
      const barrier = publicationBarrierByDataRoot.get(resolve(dataRoot));
      return freezeEntry(
        barrier?.listActiveConnections?.().find((binding) => binding.targetId === targetId) ?? null
      );
    },
    revokeConnectionCommands,
    bindAdmittedNanoHostOwnerV2,
    pumpNativeHandoffOutbox,
    readHostCensus,
    hasRootBackupHold,
    activeDatabaseHold,
    hasDatabaseHold,
    waitForDatabaseHoldReleased,
    hasConflictingBackupTicket,
    pauseForDataRootBackup,
    drainAndUnregisterOpeningReads: async (databaseKey, openingGeneration) => {
      // A cold read can precede the first writer reservation on this file.
      const cold = transientInFlightReads.get(databaseKey);
      if (cold?.size) await Promise.allSettled([...cold]);
      await readWorkerClient.drainAndUnregisterOpening(databaseKey, openingGeneration);
    },
    ownerSnapshot,
    async readWorkspaceSnapshotAtRoot<
      Name extends Extract<keyof CoreWriteReadQueryMap, `workspace.${string}`>,
    >(
      dataRoot: string,
      workspaceId: string,
      queryName: Name,
      params: Readonly<CoreWriteReadQueryMap[Name]['params']>
    ) {
      params = freezePlainEntryValue(params);
      const deadline = deadlineFromTimeoutMs(5_000);
      if (snapshotOwner(queryName) !== 'workspace')
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      const scope = deps.nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
      const wsPath = scope.path;
      const wsKey = `workspace:${wsPath}`;
      // Never open or initialize a Workspace writer on a read (e.g. capture-fenced or cold reads).
      while (!deps.openings.has(wsKey) && hasConflictingBackupTicket([wsKey]))
        await waitForDatabaseHoldReleased(wsKey, { deadline });
      const existing = deps.openings.get(wsKey);
      if (existing) {
        if (!existing.acknowledged)
          await awaitSupervised(
            existing.promise.catch(() => undefined),
            { deadline }
          );
        const reattach = hosts[existing.hostIndex]!.reattachPromise;
        if (existing.acknowledged && reattach)
          await awaitSupervised(
            reattach.catch(() => false),
            { deadline }
          );
        if (!existing.acknowledged || deps.openings.get(wsKey) !== existing)
          return {
            state: 'unavailable',
            kind: 'not-open',
            reason: 'Workspace opening is not available.',
          };
        return reader.readSnapshot({
          commandClass: 'read',
          databaseKey: wsKey,
          expectedOpeningGeneration: existing.openingGeneration,
          queryName,
          params,
          deadline,
        });
      }
      const statResult = await lstat(wsPath, { bigint: true }).catch(
        (error: NodeJS.ErrnoException) => error
      );
      if (statResult instanceof Error) {
        if (statResult.code === 'ENOENT') {
          return {
            state: 'unavailable',
            kind: 'not-open',
            reason: 'missing',
          };
        }
        return {
          state: 'unavailable',
          kind: 'recovery-required',
          reason: 'Workspace database file is unreadable.',
        };
      }
      const resolvedWsPath = await realpath(wsPath).catch(() => undefined);
      if (
        !statResult.isFile() ||
        statResult.isSymbolicLink() ||
        statResult.nlink !== 1n ||
        resolvedWsPath !== wsPath
      ) {
        return {
          state: 'unavailable',
          kind: 'recovery-required',
          reason: 'Workspace database file is missing or replaced.',
        };
      }
      const identity = `${statResult.dev}:${statResult.ino}`;
      const openingGeneration = 1 as OpeningGeneration;
      const transientKey = `cold-read:${wsKey}:${identity}:${++nextColdReadId}`;
      return submitRead({
        kind: 'snapshot',
        trackDatabaseKey: wsKey,
        opening: {
          databaseKey: transientKey,
          path: resolvedWsPath,
          identity,
          openingGeneration,
          dataRoot,
        },
        request: {
          commandClass: 'read',
          databaseKey: transientKey,
          expectedOpeningGeneration: openingGeneration,
          queryName,
          params,
          deadline,
        },
      });
    },
    async readNanoHostSnapshot<Name extends NanoHostSnapshotQuery>(
      dataRoot: string,
      queryName: Name,
      params: Readonly<CoreWriteReadQueryMap[Name]['params']>,
      signal?: AbortSignal
    ): Promise<StorageResult<'nanohost', CoreWriteReadQueryMap[Name]['result']>> {
      params = freezePlainEntryValue(params);
      const key = `server-owner:${serverStoragePath(resolve(dataRoot), 'nanohost')}`;
      const owner = deps.openings.get(key)?.nanoHostOwnerBinding;
      if (!owner) return { state: 'unavailable', owner: 'nanohost', reason: 'missing' };
      return owner.readSnapshot(queryName, params, signal);
    },
    /** Bind the peer identities without acquiring a partial ticket. The entry grants the entire set at post. */
    nanoHostProofPeers(
      database: string,
      root = deps.openings.get(database)?.command.dataRoot
    ): NanoHostProofPeers {
      if (!root || deps.openings.get(database)?.command.dataRoot !== root)
        throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
      const identity = (key: string) => {
        const opening = deps.openings.get(key);
        if (
          !opening?.acknowledged ||
          !opening.identity ||
          opening.retirement ||
          hosts[opening.hostIndex]!.failed
        ) {
          throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
        }
        return opening.identity;
      };
      return {
        coreIdentity: identity(`core:${coreDbPath(root)}`),
        nanoHostIdentity: identity(`server-owner:${serverStoragePath(root, 'nanohost')}`),
      };
    },
    readCoreSnapshotAtRoot: async (dataRoot, queryName, params, timeoutMs = 10_000) => {
      params = freezePlainEntryValue(params);
      if (snapshotOwner(queryName) !== 'core')
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      const corePath = coreDbPath(dataRoot);
      const coreKey = `core:${corePath}`;
      const deadline = deadlineFromTimeoutMs(timeoutMs);
      // Bind an existing reservation before any hold wait. Never substitute a cold
      // reader for a pending, failed or superseded OPEN.
      while (!deps.openings.has(coreKey) && hasConflictingBackupTicket([coreKey]))
        await waitForDatabaseHoldReleased(coreKey, { deadline });
      const existing = deps.openings.get(coreKey);
      if (existing) {
        if (!existing.acknowledged)
          await awaitSupervised(
            existing.promise.catch(() => undefined),
            { deadline }
          );
        const reattach = hosts[existing.hostIndex]!.reattachPromise;
        if (existing.acknowledged && reattach)
          await awaitSupervised(
            reattach.catch(() => false),
            { deadline }
          );
        if (!existing.acknowledged || deps.openings.get(coreKey) !== existing)
          return {
            state: 'unavailable',
            kind: 'not-open',
            reason: 'Core opening is not available.',
          };
        return reader.readSnapshot({
          commandClass: 'read',
          databaseKey: coreKey,
          expectedOpeningGeneration: existing.openingGeneration,
          queryName,
          params,
          deadline,
        });
      }
      const file = await lstat(corePath, { bigint: true }).catch(() => undefined);
      const resolvedCorePath = file ? await realpath(corePath).catch(() => undefined) : undefined;
      if (
        !file?.isFile() ||
        file.isSymbolicLink() ||
        file.nlink !== 1n ||
        resolvedCorePath !== corePath
      ) {
        return {
          state: 'unavailable',
          kind: 'recovery-required',
          reason: 'Core database file is missing or replaced.',
        };
      }
      const identity = `${file.dev}:${file.ino}`;
      const openingGeneration = 1 as OpeningGeneration;
      const transientKey = `cold-read:${coreKey}:${identity}:${++nextColdReadId}`;
      return submitRead({
        kind: 'snapshot',
        trackDatabaseKey: coreKey,
        opening: {
          databaseKey: transientKey,
          path: resolvedCorePath,
          identity,
          openingGeneration,
          dataRoot,
        },
        request: {
          commandClass: 'read',
          databaseKey: transientKey,
          expectedOpeningGeneration: openingGeneration,
          queryName,
          params,
          deadline,
        },
      });
    },
    shutdownHosts,
  };
}
