import { realpath } from 'node:fs/promises';
import type { MessagePort, Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { OperationError } from '../operation-error.js';
import type { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import type { VerifiedWorkspaceCapture } from '../runtime/workspace-reconciliation-read.js';
import {
  ControlStoreWorkerError,
  classifyControlStoreWorkerFailure,
} from './control-store-worker-error.js';
import type {
  CONTROL_WORKER_VERSION,
  ControlWorkerCommand,
  ControlWorkerReply,
  CoreWriteTestSeamControlMessage,
  ServerOwnerDescriptor,
} from './control-store-worker-protocol.js';
import {
  type CoreWriteC1ConnectionRegistry,
  type CoreWriteC1ReadWorkerClient,
  CoreWriteC1Reconciler,
  CoreWriteC1TestSeamController,
} from './core-write-c1-reconciler.js';
import {
  CoreWriteEntryError,
  type CoreWriteFamily,
  type CoreWriteLiveControl,
  type CoreWriteOwnerRef,
  type FrozenCoreWriteCommand,
  freezeBarrierInput,
  freezeCoreWriteCommand,
  freezeEntry,
  freezePlainEntryValue,
  isFrozenCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
import {
  attachNonSuppressibleAbortRevoke,
  type CommandFinalAck,
  createCommandDecisionCell,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
  readDecisionWord,
  tryMainRevoke,
  tryMainRevokeStagePlan,
} from './core-write-decision-word.js';
import { settleAttemptFromFinalAck } from './core-write-final-ack.js';
import type {
  CaptureGeneration,
  OpeningGeneration,
  ReaderGeneration,
  WorkerBarrierEntry,
  WorkerBarrierKind,
  WorkerBarrierReply,
} from './core-write-lifecycle.js';
import type {
  CoreWriteStagePermit,
  CoreWriteStagePermitKind,
} from './core-write-operation-table.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type AdmittedNanoHostOwnerV2,
  type BindAdmittedNanoHostOwnerV2Input,
  buildCoreWriteFailureResult,
  type CoreWriteClientPort,
  type CoreWriteOperationCommand,
  type CoreWriteOperationOkReply,
  type CoreWritePortKind,
  type CoreWriteSubmitResult,
} from './core-write-ports.js';
import { registerDefaultRevokeConnectionCommands } from './core-write-publication.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import {
  type HostTenureBinding,
  requiresCurrentReadyTenure,
  resolveHostAuthorityWriteFamily,
} from './core-write-tenure.js';
import { bindCoreWriteTestSeams } from './core-write-test-seams.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  nowMonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';
import { serverStoragePath } from './db.js';
import { RuntimePolicyPublicationResultSchema } from './runtime-policy-publication.js';
import type { ControlRuntimeTargetInput } from './runtime-target-codecs.js';
import type { StorageResult } from './storage-owner.js';
import type { nativeProductScope as nativeProductScopeFn } from './workspace-file-records.js';

const DEFAULT_CORE_WRITE_TIMEOUT_MS = 30_000;

export interface C1WriterHostLike {
  readonly index: 0 | 1 | 2 | 3 | 4;
  incarnation: string;
  incarnationSeq: number;
  worker: Worker | undefined;
  failed: boolean;
  terminated: boolean;
  pending: number;
  exited: ReturnType<typeof Promise.withResolvers<void>>;
  readonly exitedByIncarnation: Map<
    string,
    { exited: ReturnType<typeof Promise.withResolvers<void>>; terminated: boolean }
  >;
  reattachPromise?: Promise<boolean> | undefined;
  readonly capacity: Set<object>;
}

export interface C1OpeningLike {
  readonly host: C1WriterHostLike;
  readonly command: Omit<Extract<ControlWorkerCommand, { operation: 'open' }>, 'operation'>;
  readonly path: string;
  identity: string | undefined;
  acknowledged: boolean;
  closing?: boolean | undefined;
  retirement?: unknown;
  openingGeneration: OpeningGeneration;
  openingRequestId?: number | undefined;
  readerGeneration?: ReaderGeneration | undefined;
  activeReaders: number;
  readonly inFlightReads: Set<Promise<unknown>>;
}

export interface C1BackupPauseTicketLike {
  readonly database: string | undefined;
  rawCapture?: unknown;
  state: 'waiting' | 'draining' | 'held' | 'released' | 'cancelled';
}

export interface C1PendingLike {
  readonly host: C1WriterHostLike;
  readonly command: ControlWorkerCommand;
  readonly originalKey: CoreWriteOriginalKey;
  readonly posted: boolean;
  readonly inputBytes: number;
  readonly materialBytes: number;
  readonly capacity: readonly { release(): void }[];
  readonly workspaceLeases: readonly { release(): void }[];
  readonly progressCopy?:
    | {
        readonly credit: {
          borrowing: boolean;
          active: boolean;
          remainingBytes: number;
          readonly database: string;
        };
        readonly bytes: number;
      }
    | undefined;
  readonly counted: boolean;
  readonly closeout?:
    | { borrowing: boolean; readonly active: boolean; readonly database: string }
    | undefined;
  readonly productPublication?: { detach(): void } | undefined;
  readonly detachAbort?: (() => void) | undefined;
  readonly detachConnection?: (() => void) | undefined;
  deadlineTimer?: ReturnType<typeof setTimeout> | undefined;
  callerSettledEarly?: boolean | undefined;
  resolve(value: Extract<ControlWorkerReply, { status: 'ok' }>): void;
  reject(error: Error): void;
}

export interface CoreWriteC1ClientHost<
  TTicket extends C1BackupPauseTicketLike = C1BackupPauseTicketLike,
> {
  readonly hosts: readonly C1WriterHostLike[];
  readonly openings: Map<string, C1OpeningLike>;
  readonly pending: Map<number, C1PendingLike>;
  readonly backupTickets: Map<string, TTicket>;
  readonly connectionRegistry: CoreWriteC1ConnectionRegistry;
  readonly armedWorkerSeamMessages: Map<string, CoreWriteTestSeamControlMessage>;
  readonly readWorkerClient: CoreWriteC1ReadWorkerClient;
  readonly nanoHostResultPorts: WeakMap<C1WriterHostLike, MessagePort>;
  readonly activeCaptureCuts: Map<
    string,
    {
      readonly cutId: string;
      readonly captureGeneration: CaptureGeneration;
      readonly openingGeneration: OpeningGeneration;
      readonly workspaceId: string;
      readonly enrolledChildAppIds: readonly string[];
      readonly releaseHold: () => void;
    }
  >;
  readonly activePauseTokens: Map<
    string,
    {
      readonly resume: () => void;
      readonly rootScope: string;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  >;
  nextId: number;
  nextReaderGeneration: number;
  stopping: boolean;
  closed: boolean;
  reconciler: CoreWriteC1Reconciler;
  testSeamsController: CoreWriteC1TestSeamController;
  unbindTestSeams: () => void;
  reader: BoundedSnapshotReader;
  submitWrite: CoreWriteClientPort['submitWrite'];
  submitBarrier: CoreWriteClientPort['submitBarrier'];
  bindAdmittedNanoHostOwnerV2: CoreWriteClientPort['bindAdmittedNanoHostOwnerV2'];
  getOpeningRef: (databaseKey: string) => CoreWriteOwnerRef | null;
  registerConnectionCommand: (
    connectionId: string,
    cell: DecisionCellRef | MultiStageDecisionPlan
  ) => () => void;
  revokeConnectionCommands: CoreWriteClientPort['revokeConnectionCommands'];
  reattachIsolatedHost: (hostIndex: 0 | 1 | 2 | 3 | 4, databaseKey?: string) => Promise<boolean>;
  open(
    input: Omit<Extract<ControlWorkerCommand, { operation: 'open' }>, 'operation'>,
    recovery?: unknown,
    callOptions?: unknown
  ): Promise<unknown>;
  close(
    database: string,
    recovery?: unknown,
    retiredWorkspacePath?: string,
    callOptions?: unknown
  ): Promise<void>;
  checkpoint(
    database: string,
    callOptions?: unknown
  ): Promise<import('./control-store-config.js').ControlCheckpoint>;
  reclaim(database: string, callOptions?: unknown): Promise<boolean>;
  sealRecovery(database: string): Promise<string>;
  pauseForDataRootBackup(database?: string, options?: unknown): Promise<() => void>;
  tryPauseForWorkspaceCapture(
    database: string,
    claim?: (hold: object) => void,
    options?: unknown
  ): Promise<() => void> | null;
  openServerOwner(
    root: string,
    descriptor: ServerOwnerDescriptor
  ): Promise<StorageResult<'nanohost', unknown>>;
  readAdmittedNanoHost<Value>(
    root: string,
    read: (sqlite: Database.Database) => Value
  ): StorageResult<'nanohost', Value>;
  startWorker(host: C1WriterHostLike): void;
  fail(host: C1WriterHostLike): void;
  adjustBacking(
    database: string | undefined,
    inputBytes: number,
    materialBytes: number,
    host: C1WriterHostLike
  ): void;
  adjustProgressCopyBytes(database: string, bytes: number): void;
  releaseOutstanding(database: string): void;
  completeBackupDrain(): void;
}

export interface CoreWriteC1ClientHelperDeps {
  readonly controlWorkerVersion: typeof CONTROL_WORKER_VERSION;
  readonly nativeProductScope: typeof nativeProductScopeFn;
  readonly readPhysicalDatabaseIdentity: (path: string) => { readonly identity: string };
  readonly nanoHostStoreDescriptor: ServerOwnerDescriptor;
  readonly serverOwnerUnavailable: (
    owner: 'nanohost',
    error: unknown
  ) => StorageResult<'nanohost', never>;
  readonly dispatchFrozen: (
    command: {
      readonly kind: 'frozen';
      readonly frozenCommand: FrozenCoreWriteCommand;
      readonly nanoHostPeers?: unknown;
    },
    callOptions?: unknown
  ) => Promise<Extract<ControlWorkerReply, { status: 'ok' }>>;
  readonly executeSealed: (
    command: ControlWorkerCommand,
    materialParts?: readonly string[],
    target?: C1WriterHostLike,
    recovery?: unknown,
    preparedCapacity?: readonly unknown[],
    schemaApplicationFacts?: unknown,
    publicationGuard?: unknown,
    schedulerWorkspaceId?: string,
    callOptions?: unknown
  ) => Promise<Extract<ControlWorkerReply, { status: 'ok' }>>;
  readonly postRaw: (
    target: Worker | MessagePort,
    message: unknown,
    transferList?: readonly ArrayBuffer[]
  ) => void;
}

export function registerDefaultRevokeConnectionCommandsForClient(client: {
  revokeConnectionCommands(connectionId: string): number;
}): void {
  registerDefaultRevokeConnectionCommands((connectionId) =>
    client.revokeConnectionCommands(connectionId)
  );
}

export function bindCoreWriteC1ClientRuntime<
  TTicket extends C1BackupPauseTicketLike = C1BackupPauseTicketLike,
>(client: CoreWriteC1ClientHost<TTicket>, deps: CoreWriteC1ClientHelperDeps) {
  function submitRead<QueryName extends CoreWriteReadQueryName>(
    input: {
      readonly kind: 'snapshot';
      readonly opening: {
        readonly databaseKey: string;
        readonly path: string;
        readonly identity?: string | undefined;
        readonly openingGeneration: OpeningGeneration;
        readonly dataRoot?: string | undefined;
      };
      readonly request: BoundedSnapshotReadRequest<QueryName>;
    },
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;
  function submitRead(
    input: {
      readonly kind: 'capture-gate';
      readonly opening: {
        readonly databaseKey: string;
        readonly path: string;
        readonly identity?: string | undefined;
        readonly openingGeneration: OpeningGeneration;
        readonly dataRoot?: string | undefined;
      };
      readonly request: CaptureGateReadRequest;
    },
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>>;
  function submitRead(input: {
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
    readonly deadline: AbsoluteMonotonicDeadline;
  }): ReturnType<CoreWriteC1ReadWorkerClient['readProductReadback']>;
  function submitRead(
    input:
      | {
          readonly kind: 'snapshot';
          readonly opening: {
            readonly databaseKey: string;
            readonly path: string;
            readonly identity?: string | undefined;
            readonly openingGeneration: OpeningGeneration;
            readonly dataRoot?: string | undefined;
          };
          readonly request: BoundedSnapshotReadRequest;
        }
      | {
          readonly kind: 'capture-gate';
          readonly opening: {
            readonly databaseKey: string;
            readonly path: string;
            readonly identity?: string | undefined;
            readonly openingGeneration: OpeningGeneration;
            readonly dataRoot?: string | undefined;
          };
          readonly request: CaptureGateReadRequest;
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
          readonly deadline: AbsoluteMonotonicDeadline;
        },
    signal?: AbortSignal
  ): Promise<unknown> {
    if (input.kind === 'snapshot') {
      return client.readWorkerClient.readSnapshot(input.opening, input.request, signal);
    }
    if (input.kind === 'capture-gate') {
      return client.readWorkerClient.readCaptureGate(input.opening, input.request, signal);
    }
    return client.readWorkerClient.readProductReadback({
      opening: input.opening,
      databaseKey: input.databaseKey,
      originalKey: input.originalKey,
      inputDigest: input.inputDigest,
      frozenCommand: input.frozenCommand,
      expectedProductDigest: input.expectedProductDigest,
      writerRealEndObserved: input.writerRealEndObserved,
      deadline: input.deadline,
    });
  }

  const postToWorkerHost = (
    host: C1WriterHostLike,
    portKind: CoreWritePortKind,
    message: unknown,
    transferList: readonly ArrayBuffer[] = []
  ): void => {
    const targetPort =
      portKind === 'nanohost-result' ? client.nanoHostResultPorts.get(host) : host.worker;
    if (!targetPort) {
      throw new ControlStoreWorkerError('unavailable', 'not-committed');
    }
    deps.postRaw(targetPort, message, transferList);
  };

  const broadcastTestSeamControl = (message: CoreWriteTestSeamControlMessage): void => {
    for (const host of client.hosts) {
      if (!host.worker || host.failed || host.terminated) continue;
      try {
        postToWorkerHost(host, 'ordinary', message);
      } catch {
        // Worker exited concurrently; ignore test-seam broadcast failure.
      }
    }
  };

  const executeBoundedCaptureGateRead = async (
    request: CaptureGateReadRequest,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<readonly VerifiedWorkspaceCapture[]>> => {
    if (signal?.aborted) {
      return { state: 'unavailable', kind: 'closing', reason: 'Capture-gate read signal aborted.' };
    }
    if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
      return {
        state: 'unavailable',
        kind: 'busy-timeout',
        reason: 'Capture-gate read deadline expired.',
      };
    }
    const opening = client.openings.get(request.databaseKey);
    if (!opening?.acknowledged || opening.openingRequestId === undefined) {
      return { state: 'unavailable', kind: 'not-open', reason: 'NanoHost opening is not ready.' };
    }
    if (opening.retirement || opening.closing) {
      return { state: 'unavailable', kind: 'closing', reason: 'NanoHost opening is retiring.' };
    }
    if (opening.openingGeneration !== request.expectedOpeningGeneration) {
      return {
        state: 'unavailable',
        kind: 'opening-mismatch',
        reason: 'Capture-gate opening generation mismatch.',
      };
    }
    if (opening.host.failed || client.reconciler.isHostIsolated(opening.host.index)) {
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: 'Owning host requires recovery.',
      };
    }
    const readerGeneration = ++client.nextReaderGeneration as ReaderGeneration;
    opening.readerGeneration = readerGeneration;
    opening.activeReaders += 1;
    const readPromise = submitRead(
      {
        kind: 'capture-gate',
        opening: {
          databaseKey: opening.command.database,
          path: opening.path,
          identity: opening.identity,
          openingGeneration: opening.openingGeneration,
          dataRoot: opening.command.dataRoot,
        },
        request,
      },
      signal
    );
    opening.inFlightReads.add(readPromise);
    try {
      return await readPromise;
    } finally {
      opening.inFlightReads.delete(readPromise);
      opening.activeReaders = Math.max(0, opening.activeReaders - 1);
    }
  };

  const executeBoundedSnapshotRead = async <QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>> => {
    if (signal?.aborted) {
      return { state: 'unavailable', kind: 'closing', reason: 'Read signal aborted.' };
    }
    if (!hasRemainingTime(request.deadline, nowMonotonicMs())) {
      return { state: 'unavailable', kind: 'busy-timeout', reason: 'Read deadline expired.' };
    }
    const opening = client.openings.get(request.databaseKey);
    if (!opening?.acknowledged) {
      return { state: 'unavailable', kind: 'not-open', reason: 'Database is not open.' };
    }
    if (opening.retirement || opening.closing) {
      return { state: 'unavailable', kind: 'closing', reason: 'Database opening is retiring.' };
    }
    if (opening.openingGeneration !== request.expectedOpeningGeneration) {
      return {
        state: 'unavailable',
        kind: 'opening-mismatch',
        reason: 'Opening generation does not match expected generation.',
      };
    }
    if (opening.host.failed || client.reconciler.isHostIsolated(opening.host.index)) {
      return {
        state: 'unavailable',
        kind: 'recovery-required',
        reason: 'Owning host requires recovery.',
      };
    }
    const readerGeneration = ++client.nextReaderGeneration as ReaderGeneration;
    opening.readerGeneration = readerGeneration;
    opening.activeReaders += 1;
    const readPromise = (async (): Promise<
      AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>
    > => {
      if (request.queryName === 'nanohost.capture-gate') {
        const result = await executeBoundedCaptureGateRead(
          {
            commandClass: 'read',
            databaseKey: request.databaseKey,
            expectedOpeningGeneration: request.expectedOpeningGeneration,
            input: request.params as CoreWriteReadQueryMap['nanohost.capture-gate']['params'],
            deadline: request.deadline,
          },
          signal
        );
        return result as AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>;
      }
      return await submitRead(
        {
          kind: 'snapshot',
          opening: {
            databaseKey: opening.command.database,
            path: opening.path,
            identity: opening.identity,
            openingGeneration: opening.openingGeneration,
            dataRoot: opening.command.dataRoot,
          },
          request,
        },
        signal
      );
    })();
    opening.inFlightReads.add(readPromise);
    try {
      return await readPromise;
    } finally {
      opening.inFlightReads.delete(readPromise);
      opening.activeReaders = Math.max(0, opening.activeReaders - 1);
    }
  };

  client.reconciler = new CoreWriteC1Reconciler({
    listPossiblyDeliveredCommandIds: (hostIndex) => {
      const ids: string[] = [];
      for (const [id, entry] of client.pending) {
        if (entry.host.index === hostIndex && entry.posted) ids.push(String(id));
      }
      return ids;
    },
    getHostIncarnation: (hostIndex) => client.hosts[hostIndex]!.incarnation,
    isHostExited: (hostIncarnation) => {
      for (const host of client.hosts) {
        const tracker = host.exitedByIncarnation.get(hostIncarnation);
        if (tracker) return tracker.terminated;
      }
      return false;
    },
    awaitHostExit: async (hostIncarnation) => {
      for (const host of client.hosts) {
        const tracker = host.exitedByIncarnation.get(hostIncarnation);
        if (tracker) {
          await tracker.exited.promise;
          return;
        }
      }
    },
    hostIndexForDatabase: (databaseKey) => client.openings.get(databaseKey)?.host.index,
    hasLiveInFlight: (hostIndex, databaseKey, originalKey) => {
      for (const entry of client.pending.values()) {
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
      originalCommand,
      expectedProductDigest,
      workerRealExitObserved,
    }) => {
      const opening = client.openings.get(databaseKey);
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
      const projectedCommand = originalCommand
        ? {
            operation: originalCommand.operation,
            family: originalCommand.family,
            originalKey: {
              kind: originalCommand.originalKey.kind,
              scope: originalCommand.originalKey.scope,
              key: originalCommand.originalKey.key,
            },
            inputDigest: originalCommand.inputDigest,
            payload: projectFrozenCommandPayloadCopy(originalCommand),
          }
        : undefined;
      return submitRead({
        kind: 'product-readback',
        opening: verifiedOpening,
        databaseKey,
        originalKey,
        inputDigest,
        frozenCommand: projectedCommand,
        expectedProductDigest,
        writerRealEndObserved: workerRealExitObserved,
        deadline: deadlineFromTimeoutMs(5_000),
      });
    },
  });

  client.testSeamsController = new CoreWriteC1TestSeamController(client.reconciler, {
    postLockRelease: (worker) => {
      deps.postRaw(worker, 'release');
    },
    sendPauseArm: (handleId, cutpoint, gateBuffer, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'arm-pause',
        handleId,
        cutpoint,
        ...(target ? { target } : {}),
        gateBuffer,
      };
      client.armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendPauseRelease: (handleId) => {
      client.armedWorkerSeamMessages.delete(handleId);
    },
    sendPauseDisarm: (handleId) => {
      client.armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'disarm-pause',
        handleId,
      });
    },
    sendKillArm: (handleId, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'arm-kill-after-commit',
        handleId,
        target,
      };
      client.armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendKillDisarm: (handleId) => {
      client.armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'disarm-kill-after-commit',
        handleId,
      });
    },
    sendDropReplyArm: (handleId, target) => {
      const message: CoreWriteTestSeamControlMessage = {
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'arm-drop-reply',
        handleId,
        target,
      };
      client.armedWorkerSeamMessages.set(handleId, message);
      broadcastTestSeamControl(message);
    },
    sendDropReplyDeliver: (handleId) => {
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'deliver-late-reply',
        handleId,
      });
    },
    sendDropReplyDisarm: (handleId) => {
      client.armedWorkerSeamMessages.delete(handleId);
      broadcastTestSeamControl({
        kind: 'core-write-test-seam',
        protocolVersion: deps.controlWorkerVersion,
        action: 'disarm-drop-reply',
        handleId,
      });
    },
  });
  client.unbindTestSeams = bindCoreWriteTestSeams(client.testSeamsController);
  client.reader = {
    readSnapshot: async <QueryName extends CoreWriteReadQueryName>(
      request: BoundedSnapshotReadRequest<QueryName>,
      signal?: AbortSignal
    ) => {
      const frozenRequest = freezePlainEntryValue(request);
      return await executeBoundedSnapshotRead(frozenRequest, signal);
    },
    readCaptureGate: async (request: CaptureGateReadRequest, signal?: AbortSignal) => {
      const frozenRequest = freezePlainEntryValue(request);
      return await executeBoundedCaptureGateRead(frozenRequest, signal);
    },
  };

  const allocateCommandId = (): number => {
    const seeded = client.testSeamsController.consumeSeededCommandId();
    if (seeded !== null) {
      if (seeded >= client.nextId) client.nextId = seeded + 1;
      return seeded;
    }
    return client.nextId++;
  };

  const copyPublicInput = <T>(databaseKey: string, value: T): T => {
    try {
      const frozen = freezeCoreWriteCommand({
        family: 'workspace-write',
        operation: 'write',
        commandId: 0,
        owner: {
          kind: 'server',
          ownerId: databaseKey,
          databaseKey,
          openingGeneration: client.openings.get(databaseKey)?.openingGeneration ?? 0,
        },
        originalKey: { kind: 'receipt', scope: databaseKey, key: 'entry-copy' },
        expectedTenure: null,
        deadline: deadlineFromTimeoutMs(DEFAULT_CORE_WRITE_TIMEOUT_MS),
        payload: { value },
      });
      return projectFrozenCommandPayloadCopy<{ value: T }>(frozen).value;
    } catch (error) {
      if (error instanceof CoreWriteEntryError) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      throw error;
    }
  };

  const openingRefBindings = new WeakMap<
    CoreWriteOwnerRef,
    { readonly hostIncarnation: string; readonly identity: string | undefined }
  >();

  const getOpeningRef = (databaseKey: string): CoreWriteOwnerRef | null => {
    const opening = client.openings.get(databaseKey);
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
    openingRefBindings.set(ref, {
      hostIncarnation: opening.host.incarnation,
      identity: opening.identity,
    });
    return ref;
  };

  const registerConnectionCommand = (
    connectionId: string,
    cell: DecisionCellRef | MultiStageDecisionPlan
  ): (() => void) => client.connectionRegistry.register(connectionId, cell);

  const revokeConnectionCommands = (connectionId: string): number =>
    client.connectionRegistry.revoke(connectionId);

  const mintLifecycleStagePermit = (
    permitKind: CoreWriteStagePermitKind,
    databaseKey: string,
    openingGeneration: OpeningGeneration = 0 as OpeningGeneration
  ): CoreWriteStagePermit => ({
    permitKind,
    databaseKey,
    openingGeneration,
    originalKey: {
      kind: 'receipt',
      scope: databaseKey,
      key: `${permitKind}:${databaseKey}:${++client.nextId}`,
    },
    deadline: deadlineFromTimeoutMs(30_000),
    decisionCell: createCommandDecisionCell(),
  });

  const reattachHostAndReopen = (
    host: C1WriterHostLike,
    failedIncarnation: string,
    openingsOnHost: readonly [string, C1OpeningLike][]
  ): Promise<boolean> => {
    if (host.reattachPromise) return host.reattachPromise;
    const primaryDatabaseKey =
      openingsOnHost.find(([key]) => key.startsWith('core:'))?.[0] ?? openingsOnHost[0]?.[0] ?? '';
    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        await client.reconciler.awaitWorkerExit(failedIncarnation);
        if (client.stopping || client.closed) return false;
        const injectedFailure = client.testSeamsController.consumeReattachFailure({
          hostIndex: host.index,
          failedHostIncarnation: failedIncarnation,
          databaseKey: primaryDatabaseKey,
        });
        if (injectedFailure !== null) {
          client.reconciler.markHostReattachFailed(host.index);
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
        client.startWorker(host);
        for (const [, opening] of openingsOnHost) {
          if (client.stopping || client.closed || host.failed) {
            client.reconciler.markHostReattachFailed(host.index);
            return false;
          }
          const stagePermit = mintLifecycleStagePermit(
            'open-probe',
            opening.command.database,
            opening.openingGeneration
          );
          const reply = await deps.executeSealed(
            {
              ...opening.command,
              create: false,
              operation: 'open',
            },
            undefined,
            host,
            undefined,
            [],
            undefined,
            undefined,
            undefined,
            { internalReattachOpen: true, stagePermit }
          );
          opening.identity = deps.readPhysicalDatabaseIdentity(opening.path).identity;
          opening.openingGeneration = (opening.openingGeneration + 1) as OpeningGeneration;
          opening.openingRequestId = reply.id;
        }
        client.reconciler.markHostReattached(host.index, failedIncarnation);
        return true;
      } catch {
        client.fail(host);
        client.reconciler.markHostReattachFailed(host.index);
        return false;
      } finally {
        if (host.reattachPromise === task) host.reattachPromise = undefined;
      }
    })();
    host.reattachPromise = task;
    return task;
  };

  const reattachIsolatedHost = async (
    hostIndex: 0 | 1 | 2 | 3 | 4,
    databaseKey = ''
  ): Promise<boolean> => {
    const host = client.hosts[hostIndex];
    if (!host) return false;
    const previousIncarnation = host.incarnation;
    await client.reconciler.awaitWorkerExit(previousIncarnation);
    const injectedFailure = client.testSeamsController.consumeReattachFailure({
      hostIndex,
      failedHostIncarnation: previousIncarnation,
      databaseKey,
    });
    if (injectedFailure !== null) {
      client.reconciler.markHostReattachFailed(hostIndex);
      return false;
    }
    host.incarnationSeq += 1;
    const nextIncarnation = `host-${hostIndex}#${host.incarnationSeq}`;
    const nextExited = Promise.withResolvers<void>();
    host.incarnation = nextIncarnation;
    host.failed = false;
    host.worker = undefined;
    host.terminated = false;
    host.exited = nextExited;
    host.exitedByIncarnation.set(nextIncarnation, { exited: nextExited, terminated: false });
    client.reconciler.markHostReattached(hostIndex, previousIncarnation);
    return true;
  };

  const validateFrozenCommandBinding = (
    command: ControlWorkerCommand,
    frozen: FrozenCoreWriteCommand | undefined,
    expectedTenure: HostTenureBinding | null | undefined,
    opening: C1OpeningLike | undefined,
    cell: DecisionCellRef | MultiStageDecisionPlan
  ): ControlStoreWorkerError | null => {
    const tenure = expectedTenure ?? frozen?.expectedTenure ?? null;
    const family = resolveHostAuthorityWriteFamily(command);
    const requiresLiveConn = family === null || requiresCurrentReadyTenure(family);
    if (
      requiresLiveConn &&
      tenure?.connectionId &&
      client.connectionRegistry.isRevoked(tenure.connectionId)
    ) {
      if ('stages' in cell) tryMainRevokeStagePlan(cell);
      else tryMainRevoke(cell);
      return new ControlStoreWorkerError('precondition', 'not-committed');
    }
    if (!frozen) return null;
    if (
      !opening ||
      opening.retirement ||
      opening.command.database !== frozen.databaseKey ||
      opening.openingGeneration !== frozen.owner.openingGeneration
    ) {
      if ('stages' in cell) tryMainRevokeStagePlan(cell);
      else tryMainRevoke(cell);
      return new ControlStoreWorkerError('precondition', 'not-committed');
    }
    const currentOwnerRef = getOpeningRef(frozen.databaseKey);
    const originalBinding = openingRefBindings.get(frozen.owner);
    if (
      !currentOwnerRef ||
      currentOwnerRef.kind !== frozen.owner.kind ||
      currentOwnerRef.ownerId !== frozen.owner.ownerId ||
      currentOwnerRef.openingGeneration !== frozen.owner.openingGeneration ||
      (originalBinding !== undefined &&
        (originalBinding.hostIncarnation !== opening.host.incarnation ||
          (originalBinding.identity !== undefined &&
            originalBinding.identity !== opening.identity)))
    ) {
      if ('stages' in cell) tryMainRevokeStagePlan(cell);
      else tryMainRevoke(cell);
      return new ControlStoreWorkerError('precondition', 'not-committed');
    }
    return null;
  };

  const submitWrite: CoreWriteClientPort['submitWrite'] = async <
    Op extends ControlWorkerCommand['operation'],
    Family extends CoreWriteFamily,
  >(
    command: FrozenCoreWriteCommand<Family, CoreWriteOperationCommand<Op>, Op>,
    liveControl?: CoreWriteLiveControl
  ): Promise<CoreWriteSubmitResult<CoreWriteOperationOkReply<Op>>> => {
    if (!isFrozenCoreWriteCommand(command)) {
      return buildCoreWriteFailureResult({
        originalKey: { kind: 'receipt', scope: 'invalid', key: 'unbranded' },
        ack: null,
        candidate: {
          outcomeClass: 'refused',
          provedNotCommitted: true,
          productWritten: false,
          auditWritten: false,
          domainCode: 'invalid_request',
          message: 'Commands must be minted exclusively by freezeCoreWriteCommand.',
        },
      });
    }
    try {
      let workerAck: CommandFinalAck | undefined;
      const reply = await deps.dispatchFrozen(
        { kind: 'frozen', frozenCommand: command },
        {
          signal: liveControl?.signal,
          onFinalAck: (ack: CommandFinalAck) => {
            workerAck = ack;
          },
        }
      );
      const typedReply = reply as unknown as CoreWriteOperationOkReply<Op>;
      if (!workerAck) {
        return buildCoreWriteFailureResult({
          originalKey: command.originalKey,
          ack: null,
          candidate: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: command.originalKey,
            stages: [],
            productWritten: 'unknown',
            auditWritten: 'unknown',
          },
        });
      }
      const successResult = settleAttemptFromFinalAck(
        { kind: 'command-final-ack', ack: workerAck },
        typedReply
      );
      if (!successResult) {
        return buildCoreWriteFailureResult({
          originalKey: command.originalKey,
          ack: workerAck,
          candidate: {
            outcomeClass: 'unknown',
            reason: 'partial-stage-unknown',
            originalKey: command.originalKey,
            stages: [...workerAck.stages],
            productWritten: 'unknown',
            auditWritten: workerAck.auditWritten,
          },
        });
      }
      return successResult;
    } catch (error) {
      const workerErr =
        error instanceof ControlStoreWorkerError
          ? error
          : new ControlStoreWorkerError('unavailable', 'unknown');
      const workerAck = workerErr.ack ?? null;
      const baseClassified = classifyControlStoreWorkerFailure({
        originalKey: command.originalKey,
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
      return buildCoreWriteFailureResult({
        originalKey: command.originalKey,
        ack: workerAck,
        candidate: classified,
      });
    }
  };

  const submitBarrier: CoreWriteClientPort['submitBarrier'] = async <
    Kind extends WorkerBarrierKind,
  >(
    rawBarrier: Extract<WorkerBarrierEntry, { readonly barrierKind: Kind }>,
    liveControl?: CoreWriteLiveControl
  ): Promise<WorkerBarrierReply<Kind>> => {
    let barrier: Extract<WorkerBarrierEntry, { readonly barrierKind: Kind }>;
    try {
      barrier = freezeBarrierInput(rawBarrier);
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Invalid barrier entry payload at boundary.';
      return {
        ok: false,
        barrierId: 'invalid',
        barrierKind: 'open' as Kind,
        databaseKey: 'invalid',
        code: 'precondition',
        reason,
      } as WorkerBarrierReply<Kind>;
    }
    const signal = liveControl?.signal;
    const opening = client.openings.get(barrier.databaseKey);
    const makeError = (
      code: 'generation-mismatch' | 'busy' | 'unavailable' | 'precondition' | 'expired',
      reason: string
    ): WorkerBarrierReply<Kind> =>
      ({
        ok: false,
        barrierId: barrier.barrierId,
        barrierKind: barrier.barrierKind,
        databaseKey: barrier.databaseKey,
        code,
        reason,
      }) as WorkerBarrierReply<Kind>;

    if (signal?.aborted) {
      tryMainRevoke(barrier.decisionCell);
      return makeError('precondition', 'Barrier signal aborted before submission.');
    }
    if (!hasRemainingTime(barrier.deadline, nowMonotonicMs())) {
      tryMainRevoke(barrier.decisionCell);
      return makeError('expired', 'Barrier deadline expired before submission.');
    }
    if (readDecisionWord(barrier.decisionCell).state !== 'OPEN') {
      return makeError('precondition', 'Barrier decision cell is not OPEN.');
    }
    const detachAbort = attachNonSuppressibleAbortRevoke(signal, barrier.decisionCell);
    const entry: WorkerBarrierEntry = barrier;
    try {
      switch (entry.barrierKind) {
        case 'open': {
          await client.open(entry.openInput, undefined, {
            signal,
            deadline: entry.deadline,
            decisionCell: entry.decisionCell,
          });
          const opened = client.openings.get(entry.databaseKey);
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'open',
            databaseKey: entry.databaseKey,
            openingGeneration: opened?.openingGeneration ?? entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
          } as WorkerBarrierReply<Kind>;
        }
        case 'close': {
          if (!opening || opening.openingGeneration !== entry.openingGeneration) {
            return makeError('generation-mismatch', 'Opening generation mismatch on close.');
          }
          await client.close(entry.databaseKey, undefined, undefined, {
            signal,
            deadline: entry.deadline,
            decisionCell: entry.decisionCell,
          });
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'close',
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
          } as WorkerBarrierReply<Kind>;
        }
        case 'backup-pause': {
          if (
            entry.databaseKey !== '*' &&
            (!opening || opening.openingGeneration !== entry.openingGeneration)
          ) {
            return makeError('generation-mismatch', 'Opening generation mismatch on backup-pause.');
          }
          const resume = await client.pauseForDataRootBackup(
            entry.databaseKey === '*' ? undefined : entry.databaseKey,
            { signal: liveControl?.signal, deadline: entry.deadline }
          );
          client.activePauseTokens.set(entry.pauseTokenId, {
            resume,
            rootScope: entry.rootScope,
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
          });
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'backup-pause',
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
          } as WorkerBarrierReply<Kind>;
        }
        case 'backup-resume': {
          const activePause = client.activePauseTokens.get(entry.pauseTokenId);
          if (
            !activePause ||
            activePause.rootScope !== entry.rootScope ||
            activePause.databaseKey !== entry.databaseKey ||
            activePause.openingGeneration !== entry.openingGeneration
          ) {
            return makeError(
              'generation-mismatch',
              `Unknown or stale pauseTokenId "${entry.pauseTokenId}" for opening/root.`
            );
          }
          client.activePauseTokens.delete(entry.pauseTokenId);
          activePause.resume();
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'backup-resume',
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
          } as WorkerBarrierReply<Kind>;
        }
        case 'capture-cut': {
          if (!opening || opening.openingGeneration !== entry.openingGeneration) {
            return makeError('generation-mismatch', 'Opening generation mismatch on capture-cut.');
          }
          const paused = client.tryPauseForWorkspaceCapture(entry.databaseKey, undefined, {
            signal,
            deadline: entry.deadline,
          });
          if (!paused) {
            return makeError('busy', 'Workspace capture cut is busy.');
          }
          const releaseHold = await paused;
          if (
            signal?.aborted ||
            !hasRemainingTime(entry.deadline, nowMonotonicMs()) ||
            readDecisionWord(entry.decisionCell).state !== 'OPEN'
          ) {
            releaseHold();
            return makeError(
              signal?.aborted ? 'precondition' : 'expired',
              'Capture cut deadline or decision cell expired before hold acquisition.'
            );
          }
          client.activeCaptureCuts.set(entry.databaseKey, {
            cutId: entry.cutId,
            captureGeneration: entry.captureGeneration,
            openingGeneration: entry.openingGeneration,
            workspaceId: entry.workspaceId,
            enrolledChildAppIds: [...entry.enrolledChildAppIds],
            releaseHold,
          });
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'capture-cut',
            databaseKey: entry.databaseKey,
            openingGeneration: opening.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            cutId: entry.cutId,
            captureGeneration: entry.captureGeneration,
          } as WorkerBarrierReply<Kind>;
        }
        case 'capture-cut-action': {
          const active = client.activeCaptureCuts.get(entry.databaseKey);
          if (
            !active ||
            !opening ||
            opening.openingGeneration !== entry.openingGeneration ||
            active.openingGeneration !== entry.openingGeneration ||
            active.workspaceId !== entry.workspaceId ||
            active.cutId !== entry.cutId ||
            active.captureGeneration !== entry.captureGeneration
          ) {
            return makeError(
              'generation-mismatch',
              'Capture cut action does not match the active original generation.'
            );
          }
          if (entry.action === 'authorized-open') {
            if (!entry.openInput) {
              return makeError(
                'precondition',
                'Authorized open capture action requires openInput.'
              );
            }
            const physical = entry.openInput.physicalScope;
            if (
              entry.openInput.create !== false ||
              physical?.kind !== 'app' ||
              physical.workspaceId !== active.workspaceId ||
              typeof physical.appId !== 'string' ||
              !active.enrolledChildAppIds.includes(physical.appId)
            ) {
              return makeError(
                'precondition',
                'Authorized open inside capture cut must target an enrolled existing child app.'
              );
            }
            await client.open(entry.openInput, undefined, {
              signal,
              deadline: entry.deadline,
              decisionCell: entry.decisionCell,
            });
          }
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'capture-cut-action',
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            cutId: entry.cutId,
            captureGeneration: entry.captureGeneration,
          } as WorkerBarrierReply<Kind>;
        }
        case 'capture-cut-release': {
          const active = client.activeCaptureCuts.get(entry.databaseKey);
          if (
            !active ||
            active.openingGeneration !== entry.openingGeneration ||
            active.workspaceId !== entry.workspaceId ||
            active.cutId !== entry.cutId ||
            active.captureGeneration !== entry.captureGeneration
          ) {
            return makeError(
              'generation-mismatch',
              'Stale capture generation cannot release an active capture cut.'
            );
          }
          client.activeCaptureCuts.delete(entry.databaseKey);
          active.releaseHold();
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'capture-cut-release',
            databaseKey: entry.databaseKey,
            openingGeneration: entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            cutId: entry.cutId,
            captureGeneration: entry.captureGeneration,
          } as WorkerBarrierReply<Kind>;
        }
        case 'policy-publication': {
          if (
            entry.openingGeneration > 0 &&
            (!opening || opening.openingGeneration !== entry.openingGeneration)
          ) {
            return makeError(
              'generation-mismatch',
              'Opening generation mismatch on policy-publication.'
            );
          }
          const reply = (await deps.executeSealed(
            {
              operation: 'runtime-policy-publication',
              database: entry.databaseKey,
              input: entry.input,
            },
            undefined,
            undefined,
            undefined,
            [],
            undefined,
            undefined,
            undefined,
            {
              signal: liveControl?.signal,
              deadline: entry.deadline,
              decisionCell: entry.decisionCell,
              originalKey: {
                kind: 'receipt',
                scope: entry.databaseKey,
                key: `policy-publication:${entry.barrierId}`,
              },
            }
          )) as Extract<
            Extract<ControlWorkerReply, { status: 'ok' }>,
            { operation: 'runtime-policy-publication' }
          >;
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'policy-publication',
            databaseKey: entry.databaseKey,
            openingGeneration: opening?.openingGeneration ?? entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            result: RuntimePolicyPublicationResultSchema.parse(reply.result),
          } as WorkerBarrierReply<Kind>;
        }
        case 'checkpoint': {
          if (!opening || opening.openingGeneration !== entry.openingGeneration) {
            return makeError('generation-mismatch', 'Opening generation mismatch on checkpoint.');
          }
          const checkpoint = await client.checkpoint(entry.databaseKey, {
            signal,
            deadline: entry.deadline,
            decisionCell: entry.decisionCell,
          });
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'checkpoint',
            databaseKey: entry.databaseKey,
            openingGeneration: opening.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            checkpoint,
          } as WorkerBarrierReply<Kind>;
        }
        case 'reclaim': {
          if (!opening || opening.openingGeneration !== entry.openingGeneration) {
            return makeError('generation-mismatch', 'Opening generation mismatch on reclaim.');
          }
          const complete = await client.reclaim(entry.databaseKey, {
            signal,
            deadline: entry.deadline,
            decisionCell: entry.decisionCell,
          });
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'reclaim',
            databaseKey: entry.databaseKey,
            openingGeneration: opening?.openingGeneration ?? entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            complete,
          } as WorkerBarrierReply<Kind>;
        }
        case 'seal': {
          const digest = await client.sealRecovery(entry.databaseKey);
          return {
            ok: true,
            barrierId: entry.barrierId,
            barrierKind: 'seal',
            databaseKey: entry.databaseKey,
            openingGeneration: opening?.openingGeneration ?? entry.openingGeneration,
            barrierEpoch: entry.crossPortOrder.barrierEpoch,
            digest,
          } as WorkerBarrierReply<Kind>;
        }
      }
    } catch (error) {
      const code =
        error instanceof ControlStoreWorkerError
          ? error.code === 'busy'
            ? 'busy'
            : error.code === 'precondition'
              ? 'precondition'
              : 'unavailable'
          : 'unavailable';
      return makeError(code, error instanceof Error ? error.message : 'Barrier failed.');
    } finally {
      detachAbort();
    }
  };

  const bindAdmittedNanoHostOwnerV2: CoreWriteClientPort['bindAdmittedNanoHostOwnerV2'] = async (
    rawInput: BindAdmittedNanoHostOwnerV2Input
  ): Promise<StorageResult<'nanohost', AdmittedNanoHostOwnerV2>> => {
    const input = freezeEntry(rawInput);
    const owner = 'nanohost' as const;
    try {
      const root = await realpath(input.dataRoot);
      const status = await client.openServerOwner(root, deps.nanoHostStoreDescriptor);
      if (status.state !== 'ready') return status;
      const coreScope = deps.nativeProductScope(root, { kind: 'server' });
      const coreDatabase = `core:${coreScope.path}`;
      await client.open({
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
      const boundNanoHostIdentity = client.openings.get(nanoHostDatabase)?.identity;
      if (!coreOpening || !nanoHostOpening) {
        return { state: 'unavailable', owner, reason: 'recovery-required' };
      }
      const resolveLiveNanoHostOpening = () => {
        const opening = client.openings.get(nanoHostOpening.databaseKey);
        if (
          !opening?.acknowledged ||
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
        if (
          frozenExpectedTenure &&
          frozenExpectedTenure.connectionGeneration !== frozenCloseIdentity.closedGeneration
        ) {
          return buildCoreWriteFailureResult({
            originalKey: frozenOriginalKey,
            ack: null,
            candidate: {
              outcomeClass: 'refused',
              provedNotCommitted: true,
              productWritten: false,
              auditWritten: false,
              domainCode: 'tenure_mismatch',
              message: `Close session generation (${frozenExpectedTenure.connectionGeneration}) does not match closedGeneration (${frozenCloseIdentity.closedGeneration}).`,
            },
          });
        }
        if (frozenExpectedTenure) {
          publicationBarrier.revokeSessionSynchronously(
            {
              targetId: frozenTargetId,
              connectionId: frozenExpectedTenure.connectionId,
              connectionGeneration: frozenExpectedTenure.connectionGeneration,
            },
            frozenCloseIdentity
          );
          revokeConnectionCommands(frozenExpectedTenure.connectionId);
        }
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
        const pendingOpening = client.openings.get(nanoHostOpening.databaseKey);
        if (pendingOpening?.host.failed && !pendingOpening.host.terminated) {
          const leftMs = Math.max(0, Math.ceil(remainingTimeMs(frozenDeadline, nowMonotonicMs())));
          let exitTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            pendingOpening.host.exited.promise,
            new Promise<void>((resolve) => {
              exitTimer = setTimeout(resolve, leftMs);
              exitTimer.unref?.();
            }),
          ]).finally(() => {
            if (exitTimer) clearTimeout(exitTimer);
          });
        }
        const reattachOpening = client.openings.get(nanoHostOpening.databaseKey);
        if (reattachOpening?.host.reattachPromise) {
          const leftMs = Math.max(0, Math.ceil(remainingTimeMs(frozenDeadline, nowMonotonicMs())));
          let reattachTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            reattachOpening.host.reattachPromise.catch(() => false),
            new Promise<void>((resolve) => {
              reattachTimer = setTimeout(resolve, leftMs);
              reattachTimer.unref?.();
            }),
          ]).finally(() => {
            if (reattachTimer) clearTimeout(reattachTimer);
          });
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
          const closeInput: ControlRuntimeTargetInput = {
            kind: 'close',
            targetId: frozenTargetId,
            closedGeneration: frozenCloseIdentity.closedGeneration,
            authoritativeGeneration: frozenCloseIdentity.observedAuthorityGeneration,
            observedAt: new Date().toISOString(),
          };
          const preparedRead = await client.reader.readSnapshot(
            {
              commandClass: 'read',
              databaseKey: nanoHostOpening.databaseKey,
              expectedOpeningGeneration: opening.openingGeneration as OpeningGeneration,
              queryName: 'nanohost.prepare-runtime-target-transition',
              params: {
                input: closeInput,
                occurrenceKey: frozenCloseIdentity.originalOccurrenceKey,
              },
              deadline: frozenDeadline,
            },
            liveControl?.signal
          );
          if (preparedRead.state !== 'value') {
            publicationBarrier.markPublicationLost(
              closeToken,
              `close_prepare_unavailable:${preparedRead.state}`
            );
            return buildCoreWriteFailureResult({
              originalKey: frozenOriginalKey,
              ack: null,
              candidate: {
                outcomeClass: 'refused',
                provedNotCommitted: true,
                productWritten: false,
                auditWritten: false,
                domainCode: 'owner_recovery_required',
                message: `NanoHost target close preparation unavailable (${preparedRead.state}).`,
              },
            });
          }
          const prepared = { state: 'ready' as const, value: preparedRead.value };
          const liveOpening = client.openings.get(nanoHostOpening.databaseKey);
          if (liveOpening?.host.reattachPromise) {
            const leftMs = Math.max(
              0,
              Math.ceil(remainingTimeMs(frozenDeadline, nowMonotonicMs()))
            );
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              liveOpening.host.reattachPromise.catch(() => false),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, leftMs);
                timer.unref?.();
              }),
            ]).finally(() => {
              if (timer) clearTimeout(timer);
            });
          }
          const liveAfterPrep = resolveLiveNanoHostOpening();
          const activeOwnerRef = liveAfterPrep?.ownerRef ?? liveInitial.ownerRef;
          const activeOpeningRequestId =
            liveAfterPrep?.opening.openingRequestId ?? openingRequestId;
          const closePayload: CoreWriteOperationCommand<'nanohost-owner'> = {
            operation: 'nanohost-owner',
            database: nanoHostOpening.databaseKey,
            openingRequestId: activeOpeningRequestId,
            mutation: {
              kind: 'runtime-target',
              input: prepared.value,
            },
          };
          const frozenClose = freezeCoreWriteCommand({
            family: 'runtime-target',
            operation: 'nanohost-owner',
            commandId: 0,
            owner: activeOwnerRef,
            originalKey: frozenOriginalKey,
            expectedTenure: frozenExpectedTenure,
            deadline: frozenDeadline,
            payload: closePayload,
            liveControl,
          });
          const submitted = await submitWrite<'nanohost-owner', 'runtime-target'>(
            frozenClose,
            liveControl
          );
          if (submitted.ok) {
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
        client: client as unknown as CoreWriteClientPort,
        publicationBarrier,
        readNanoHostSnapshot: <QueryName extends CoreWriteReadQueryName>(
          queryName: QueryName,
          params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
          deadline: AbsoluteMonotonicDeadline,
          signal?: AbortSignal
        ) => {
          params = freezeEntry(params);
          const liveSnapshotOpening = resolveLiveNanoHostOpening();
          return client.reader.readSnapshot(
            {
              commandClass: 'read',
              databaseKey: nanoHostOpening.databaseKey,
              expectedOpeningGeneration: (liveSnapshotOpening?.opening.openingGeneration ??
                nanoHostOpening.openingGeneration) as OpeningGeneration,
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

  const hasRootBackupHold = (): boolean => {
    for (const ticket of client.backupTickets.values()) {
      if (
        ticket.database === undefined &&
        (ticket.state === 'draining' || ticket.state === 'held')
      ) {
        return true;
      }
    }
    return false;
  };

  const activeDatabaseHold = (database: string): TTicket | undefined => {
    for (const ticket of client.backupTickets.values()) {
      if (
        ticket.database === database &&
        (ticket.state === 'draining' || ticket.state === 'held')
      ) {
        return ticket;
      }
    }
    return undefined;
  };

  const hasDatabaseHold = (database: string): boolean => activeDatabaseHold(database) !== undefined;

  const hasConflictingBackupTicket = (databases: readonly string[]): boolean => {
    const dbSet = new Set(databases);
    for (const ticket of client.backupTickets.values()) {
      if (ticket.state === 'released' || ticket.state === 'cancelled') continue;
      if (ticket.database === undefined || dbSet.has(ticket.database)) return true;
    }
    return false;
  };

  const settlePostedAttempt = (
    id: number,
    reply?: Extract<ControlWorkerReply, { status: 'ok' }>,
    error?: ControlStoreWorkerError | PendingRequestCommandError | OperationError | Error,
    releaseMaterialBytes = true
  ): void => {
    const entry = client.pending.get(id);
    if (entry === undefined) return;
    client.pending.delete(id);
    entry.productPublication?.detach();
    entry.detachAbort?.();
    entry.detachConnection?.();
    if (entry.deadlineTimer !== undefined) {
      clearTimeout(entry.deadlineTimer);
      entry.deadlineTimer = undefined;
    }
    if (releaseMaterialBytes) {
      client.adjustBacking(
        'database' in entry.command ? entry.command.database : undefined,
        -entry.inputBytes,
        -entry.materialBytes,
        entry.host
      );
      for (const reservation of entry.capacity) {
        reservation.release();
        entry.host.capacity.delete(reservation);
      }
      for (const lease of entry.workspaceLeases) {
        lease.release();
        entry.host.capacity.delete(lease);
      }
    }
    if (entry.progressCopy) {
      const { credit, bytes } = entry.progressCopy;
      credit.borrowing = false;
      if (releaseMaterialBytes && credit.active) {
        credit.remainingBytes += bytes;
        client.adjustProgressCopyBytes(credit.database, bytes);
      }
    }
    entry.host.pending -= 1;
    if (entry.counted && 'database' in entry.command)
      client.releaseOutstanding(entry.command.database);
    if (entry.closeout) {
      entry.closeout.borrowing = false;
      if (!entry.closeout.active) client.releaseOutstanding(entry.closeout.database);
    }
    if (!entry.callerSettledEarly) {
      if (error !== undefined) entry.reject(error);
      else if (reply !== undefined) entry.resolve(reply);
    }
    if (entry.host.pending === 0) entry.host.worker?.unref();
    client.completeBackupDrain();
  };

  client.submitWrite = submitWrite;
  client.submitBarrier = submitBarrier;
  client.bindAdmittedNanoHostOwnerV2 = bindAdmittedNanoHostOwnerV2;
  client.getOpeningRef = getOpeningRef;
  client.registerConnectionCommand = registerConnectionCommand;
  client.revokeConnectionCommands = revokeConnectionCommands;
  client.reattachIsolatedHost = reattachIsolatedHost;

  return {
    allocateCommandId,
    copyPublicInput,
    postToWorkerHost,
    postRaw: deps.postRaw,
    broadcastTestSeamControl,
    reattachHostAndReopen,
    validateFrozenCommandBinding,
    executeBoundedSnapshotRead,
    submitRead,
    mintLifecycleStagePermit,
    executeBoundedCaptureGateRead,
    hasRootBackupHold,
    activeDatabaseHold,
    hasDatabaseHold,
    hasConflictingBackupTicket,
    settlePostedAttempt,
  };
}
