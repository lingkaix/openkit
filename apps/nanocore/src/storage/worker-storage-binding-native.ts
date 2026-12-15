import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  settleWorkerStoragePurge,
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  workerStorageSchedulerRows,
} from '../runtime/worker-storage-binding-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { presentControlFacts } from './control-store-input.js';
import type { CoreDb } from './db.js';
import { runSingleFileTransaction } from './lifecycle-commit-p03.js';
import {
  allocateSandboxInTransaction,
  completeSandboxStopAtomicInTransaction,
  settleAllocatedSandboxInTransaction,
} from './sandbox-allocation-native.js';
import { readCommittedAllocationByCreateKey } from './sandbox-allocation-read.js';
import type { ControlWorkerStorageInput } from './worker-storage-binding-codecs.js';

/** Applies the binding CAS and coupled Sandbox(Allocating)/S1/S2/S3 transitions on the admitted NanoHost handle. */
function applyLocalWorkerStorageBinding(
  owner: { readonly sqlite: Database.Database },
  input: Exclude<ControlWorkerStorageInput, { kind: 'purge-pending' }>,
  admitted?: { readonly attemptId?: string; readonly liveCreateAuthority?: boolean }
) {
  assertControlProductWriter(owner.sqlite);
  switch (input.kind) {
    case 'create-and-reserve':
    case 'reserve-existing': {
      const allocation = input.sandboxAllocation;
      if (input.sandboxBindingRef !== allocation.sandboxBindingRef) {
        throw new WorkerStorageBindingError(
          'layout_conflict',
          'Sandbox allocation binding ref conflicts with Volume reservation.'
        );
      }
      const authorizeContributor = (contributor: { contributorRef: string }) =>
        input.authorizedContributorRefs.includes(contributor.contributorRef);
      const now = input.now ?? new Date().toISOString();
      return runSingleFileTransaction(
        owner.sqlite,
        (sqlite) => {
          const priorCommit = readCommittedAllocationByCreateKey(sqlite, {
            storageRef: input.storageRef,
            createRequestId: allocation.createRequestId,
            sandboxRuntimeId: allocation.sandboxRuntimeId,
            sandboxBindingRef: allocation.sandboxBindingRef,
            runtimeTargetId: input.runtimeTargetId,
            originPhysicalEpoch: allocation.originPhysicalEpoch,
          });
          if (priorCommit.kind === 'committed') {
            return { kind: 'idempotent', value: priorCommit.value };
          }
          return { kind: 'proceed', evidence: allocation };
        },
        () => {},
        (sqlite, alloc) => {
          if (input.kind === 'create-and-reserve') {
            createWorkerStorageBinding(owner, presentControlFacts({ ...input, now }));
          }
          const binding = reserveWorkerStorageAttachment(
            owner,
            presentControlFacts({
              ...input,
              now,
              sandboxBindingRef: alloc.sandboxBindingRef,
              authorizeContributor,
            })
          );
          allocateSandboxInTransaction(sqlite, {
            sandboxRuntimeId: alloc.sandboxRuntimeId,
            runtimeTargetId: input.runtimeTargetId,
            originPhysicalEpoch: alloc.originPhysicalEpoch,
            sandboxBindingRef: alloc.sandboxBindingRef,
            sandboxIntegrationBindingRef: alloc.sandboxIntegrationBindingRef,
            sandboxCompatibilityKey: alloc.sandboxCompatibilityKey,
            imageDigest: alloc.imageDigest,
            createRequestId: alloc.createRequestId,
            storageRef: binding.storageRef,
            attachmentGeneration: binding.attachmentGeneration,
            binding,
            ...(admitted?.attemptId ? { attemptId: admitted.attemptId } : {}),
            allocDeadlineAt: alloc.allocDeadlineAt,
            maxActiveTurns: alloc.maxActiveTurns,
            timestamp: now,
          });
          return binding;
        }
      );
    }
    case 'admit-contributor': {
      const authorizeContributor = (contributor: { contributorRef: string }) =>
        input.authorizedContributorRefs.includes(contributor.contributorRef);
      const now = input.now ?? new Date().toISOString();
      return admitWorkerStorageContributor(
        owner,
        presentControlFacts({ ...input, now, authorizeContributor })
      );
    }
    case 'activate': {
      const now = input.now ?? new Date().toISOString();
      return runSingleFileTransaction(
        owner.sqlite,
        () => ({ kind: 'proceed', evidence: input }),
        () => {},
        (sqlite) => {
          const binding = activateWorkerStorageAttachment(
            owner,
            presentControlFacts({ ...input, now })
          );
          settleAllocatedSandboxInTransaction(sqlite, {
            sandboxBindingRef: input.sandboxBindingRef,
            runtimeTargetId: binding.runtimeTargetId,
            ...(input.createOriginPhysicalEpoch
              ? { originPhysicalEpoch: input.createOriginPhysicalEpoch }
              : {}),
            outcome: input.divertToStopping ? 'stopping' : 'ready',
            liveAuthority: !input.divertToStopping && (admitted?.liveCreateAuthority ?? true),
            ...(admitted?.attemptId ? { attemptId: admitted.attemptId } : {}),
            ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
            ...(input.idleExpiresAt ? { idleExpiresAt: input.idleExpiresAt } : {}),
            timestamp: now,
          });
          return binding;
        }
      );
    }
    case 'release': {
      const now = input.now ?? new Date().toISOString();
      return runSingleFileTransaction(
        owner.sqlite,
        () => ({ kind: 'proceed', evidence: input }),
        () => {},
        (sqlite) => {
          if (input.sandboxBindingRef && input.sandboxStopPending) {
            const retained = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
            if (!retained) {
              throw new WorkerStorageBindingError(
                'not_found',
                'Worker storage association was not found.'
              );
            }
            if (
              input.receiptDigest &&
              (retained.revision !== input.expectedRevision ||
                retained.attachmentGeneration !== input.attachmentGeneration ||
                retained.currentSandboxBindingRef !== input.sandboxBindingRef)
            )
              throw new ControlProductPreconditionError();
            settleAllocatedSandboxInTransaction(sqlite, {
              sandboxBindingRef: input.sandboxBindingRef,
              ...(input.createOriginPhysicalEpoch
                ? { originPhysicalEpoch: input.createOriginPhysicalEpoch }
                : {}),
              ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
              outcome: 'stopping',
              timestamp: now,
            });
            return retained;
          }
          if (input.sandboxBindingRef) {
            if (
              input.workspaceCleanupReadbackVerified === undefined ||
              input.proofKind === undefined
            ) {
              const retained = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
              if (!retained) {
                throw new WorkerStorageBindingError(
                  'not_found',
                  'Worker storage association was not found.'
                );
              }
              return retained;
            }
            completeSandboxStopAtomicInTransaction(sqlite, {
              sandboxBindingRef: input.sandboxBindingRef,
              ...(input.createOriginPhysicalEpoch
                ? { originPhysicalEpoch: input.createOriginPhysicalEpoch }
                : {}),
              workspaceCleanupReadbackVerified: input.workspaceCleanupReadbackVerified,
              proofKind: input.proofKind,
              storageSettlement: {
                storageRef: input.storageRef,
                expectedRevision: input.expectedRevision,
                attachmentGeneration: input.attachmentGeneration,
                outcome: 'available',
                ...(input.createOriginPhysicalEpoch
                  ? { createOriginPhysicalEpoch: input.createOriginPhysicalEpoch }
                  : {}),
                ...(input.initializedTargets
                  ? { initializedTargets: input.initializedTargets }
                  : {}),
              },
              timestamp: now,
            });
            const released = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
            if (!released) {
              throw new WorkerStorageBindingError(
                'not_found',
                'Worker storage association was not found.'
              );
            }
            return released;
          }
          return releaseWorkerStorageAttachment(owner, presentControlFacts({ ...input, now }));
        }
      );
    }
    case 'mark-unknown': {
      const now = input.now ?? new Date().toISOString();
      return runSingleFileTransaction(
        owner.sqlite,
        () => ({
          kind: 'proceed',
          evidence: getWorkerStorageBinding(owner, { storageRef: input.storageRef }),
        }),
        () => {},
        (sqlite, prior) => {
          const binding = markWorkerStorageAttachmentUnknown(
            owner,
            presentControlFacts({ ...input, now })
          );
          const sandboxRef = input.sandboxBindingRef ?? prior?.currentSandboxBindingRef;
          if (sandboxRef) {
            settleAllocatedSandboxInTransaction(sqlite, {
              sandboxBindingRef: sandboxRef,
              outcome: input.hostLost === true ? 'lost' : 'stopping',
              ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
              timestamp: now,
            });
          }
          return binding;
        }
      );
    }
    case 'purge-settle':
      return settleWorkerStoragePurge(owner, presentControlFacts(input));
  }
}

/** Applies the binding tuple on the admitted owner. The purge census requires Core. */
export function applyControlWorkerStorageBinding(
  db: CoreDb | { readonly scope?: never; readonly sqlite: Database.Database },
  input: ControlWorkerStorageInput,
  admitted?: {
    readonly coreDb: CoreDb;
    readonly attemptId?: string;
    readonly liveCreateAuthority?: boolean;
    readonly pinOriginalReservation?: (binding: WorkerStorageBinding) => void;
    readonly storagePrecondition?: {
      readonly expectedPriorRevision?: number | null | undefined;
      readonly expectedAttachmentGeneration?: number | undefined;
      readonly expectedSandboxBindingRef?: string | undefined;
    };
    readonly purgeWorkspaceCheck?: {
      readonly workspaceId: string;
      readonly requirePurgePending?: boolean | undefined;
      readonly expectedBinding?: {
        readonly revision: number;
        readonly attachmentGeneration: number;
        readonly runtimeTargetId: string;
        readonly deploymentId: string;
        readonly scopeDigest: string;
        readonly layoutDigest: string;
      };
    };
  },
  volumeProgram?: (
    sqlite: Database.Database,
    steps: readonly (
      | { mode: 'get'; sql: string; parameters: readonly (string | number | null)[] }
      | {
          mode: 'run';
          sql: string;
          parameters: readonly (string | number | null)[];
          expectChanges: number;
        }
    )[]
  ) => readonly ({ mode: 'get'; row: Readonly<Record<string, unknown>> | null } | { mode: 'run' })[]
) {
  if (admitted?.storagePrecondition) {
    const pre = admitted.storagePrecondition;
    const retained = getWorkerStorageBinding(db, input);
    if (pre.expectedPriorRevision === null) {
      if (retained !== null) throw new ControlProductPreconditionError();
    } else if (pre.expectedPriorRevision !== undefined) {
      if (!retained || retained.revision !== pre.expectedPriorRevision) {
        throw new ControlProductPreconditionError();
      }
    }
    if (
      pre.expectedAttachmentGeneration !== undefined &&
      retained?.attachmentGeneration !== pre.expectedAttachmentGeneration
    ) {
      throw new ControlProductPreconditionError();
    }
    if (
      pre.expectedSandboxBindingRef !== undefined &&
      (retained?.state !== 'attached' ||
        retained.currentSandboxBindingRef !== pre.expectedSandboxBindingRef)
    ) {
      throw new ControlProductPreconditionError();
    }
  }
  if (admitted?.purgeWorkspaceCheck) {
    const check = admitted.purgeWorkspaceCheck;
    const current = getWorkerStorageBinding(db, input);
    if (!current || current.workspaceId !== check.workspaceId) {
      throw check.requirePurgePending
        ? new ControlProductPreconditionError()
        : new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
    }
    if (check.requirePurgePending && current.state !== 'purge-pending') {
      throw new ControlProductPreconditionError();
    }
    if (check.expectedBinding) {
      const exp = check.expectedBinding;
      if (
        current.revision !== exp.revision ||
        current.attachmentGeneration !== exp.attachmentGeneration ||
        current.runtimeTargetId !== exp.runtimeTargetId ||
        current.deploymentId !== exp.deploymentId ||
        current.scopeDigest !== exp.scopeDigest ||
        current.layoutDigest !== exp.layoutDigest
      ) {
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Worker storage revision changed.'
        );
      }
    }
    if (
      check.requirePurgePending &&
      (current.currentSandboxBindingRef !== null ||
        current.reservationLaunchId !== null ||
        current.currentThreadId !== null ||
        current.currentWorkSlotRef !== null)
    ) {
      throw new WorkerStorageBindingError(
        'purge_blocked',
        'Worker storage still has an attachment or surviving reference.'
      );
    }
  }
  if (admitted?.pinOriginalReservation) {
    if (
      !db.sqlite.inTransaction ||
      db.scope === 'core' ||
      (input.kind !== 'create-and-reserve' && input.kind !== 'reserve-existing')
    )
      throw new ControlProductPreconditionError();
    // Both writes are inside the same Native transaction. Never pin after replying to Reserve.
    const binding = applyLocalWorkerStorageBinding(db, input, admitted);
    if (
      binding.state !== 'attached' ||
      binding.storageRef !== input.storageRef ||
      binding.reservationLaunchId !== input.launchId ||
      binding.currentThreadId !== input.threadId
    )
      throw new ControlProductPreconditionError();
    admitted.pinOriginalReservation(binding);
    return binding;
  }
  if (
    input.kind === 'purge-settle' &&
    (input.hostProof ||
      input.lossReason ||
      (input.outcome !== 'purged' && volumeProgram && db.scope !== 'core'))
  ) {
    assertControlProductWriter(db.sqlite);
    if (db.scope === 'core' || !volumeProgram) throw new ControlProductPreconditionError();
    const binding = getWorkerStorageBinding(db, { storageRef: input.storageRef });
    if (!binding) throw new ControlProductPreconditionError();
    if (input.outcome === 'purged') {
      const proof = input.hostProof;
      if (
        !proof ||
        proof.hostStoreId !== binding.hostStoreId ||
        proof.attachmentGeneration !== binding.attachmentGeneration
      )
        throw new ControlProductPreconditionError();
      const [current] = volumeProgram(db.sqlite, [
        {
          mode: 'get',
          sql: `SELECT receipt_store_id FROM nanohost_runtime_targets
        WHERE target_id = ? AND deployment_id = ? AND lifecycle_state = 'Online' AND ready = 1
          AND predecessor_fenced = 1 AND physical_epoch = ? AND connection_generation = ?`,
          parameters: [
            binding.runtimeTargetId,
            binding.deploymentId,
            proof.physicalEpoch,
            proof.connectionGeneration,
          ],
        },
      ]);
      if (current?.mode !== 'get' || current.row?.receipt_store_id !== proof.hostStoreId)
        throw new ControlProductPreconditionError();
    }
    const result = applyLocalWorkerStorageBinding(db, input, admitted);
    const deleteLossReason =
      input.lossReason ?? (input.outcome !== 'purged' ? 'unresolved_cleanup' : undefined);
    if (!deleteLossReason) return result;
    volumeProgram(db.sqlite, [
      {
        mode: 'run',
        sql: `UPDATE worker_storage_bindings SET delete_loss_reason = ?
      WHERE storage_ref = ? AND revision = ? AND state = 'unknown'`,
        parameters: [deleteLossReason, binding.storageRef, result.revision],
        expectChanges: 1,
      },
    ]);
    return getWorkerStorageBinding(db, { storageRef: binding.storageRef })!;
  }
  if (
    (input.kind === 'activate' || input.kind === 'release') &&
    input.createOriginPhysicalEpoch &&
    volumeProgram &&
    db.scope !== 'core'
  ) {
    assertControlProductWriter(db.sqlite);
    const binding = getWorkerStorageBinding(db, { storageRef: input.storageRef });
    if (!binding) throw new ControlProductPreconditionError();
    const [current] = volumeProgram(db.sqlite, [
      {
        mode: 'get',
        sql: `SELECT receipt_store_id FROM nanohost_runtime_targets
      WHERE target_id = ? AND deployment_id = ? AND ready = 1 AND predecessor_fenced = 1 AND physical_epoch = ?`,
        parameters: [
          binding.runtimeTargetId,
          binding.deploymentId,
          input.createOriginPhysicalEpoch,
        ],
      },
    ]);
    const hostStoreId = current?.mode === 'get' ? current.row?.receipt_store_id : null;
    if (binding.hostStoreId && binding.hostStoreId !== hostStoreId)
      throw new ControlProductPreconditionError();
    const result = applyLocalWorkerStorageBinding(db, input, admitted);
    if (
      typeof hostStoreId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(hostStoreId) ||
      binding.targets.some(({ initialized }) => initialized) ||
      !result.targets.some(({ initialized }) => initialized)
    )
      return result;
    volumeProgram(db.sqlite, [
      {
        mode: 'run',
        sql: `UPDATE worker_storage_bindings SET host_store_id = ?
      WHERE storage_ref = ? AND revision = ? AND host_store_id IS NULL`,
        parameters: [hostStoreId, result.storageRef, result.revision],
        expectChanges: 1,
      },
    ]);
    return getWorkerStorageBinding(db, { storageRef: binding.storageRef })!;
  }
  if (input.kind !== 'purge-pending') return applyLocalWorkerStorageBinding(db, input, admitted);
  assertControlProductWriter(db.sqlite);
  const coreDb = admitted?.coreDb;
  if (!coreDb || db.scope === 'core') throw new ControlProductPreconditionError();
  const binding = getWorkerStorageBinding(db, { storageRef: input.storageRef });
  if (!binding)
    throw new WorkerStorageBindingError('not_found', 'Worker storage association was not found.');
  if (
    !isDeepStrictEqual(
      workerStorageSchedulerRows(coreDb, input.storageRef, binding.workspaceId),
      input.schedulerRows
    )
  )
    throw new WorkerStorageBindingError(
      'purge_blocked',
      'Worker storage still has an attachment or surviving reference.'
    );
  return markWorkerStoragePurgePending(
    db,
    presentControlFacts({
      ...input,
      authorizePurge: () => true,
      hasSurvivingReferences: () => false,
    })
  );
}
