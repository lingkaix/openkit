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
import { presentControlFacts } from './control-store-input.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import type { CoreDb } from './db.js';
import {
  allocateSandboxInTransaction,
  settleAllocatedSandboxInTransaction,
} from './sandbox-allocation-native.js';
import type { ControlWorkerStorageInput } from './worker-storage-binding-codecs.js';

/** Applies the binding CAS and coupled Sandbox(Allocating)/S1/S2/S3 transitions on the admitted NanoHost handle. */
function applyLocalWorkerStorageBinding(
  owner: { readonly sqlite: Database.Database },
  input: Exclude<ControlWorkerStorageInput, { kind: 'purge-pending' }>
) {
  assertControlProductWriter(owner.sqlite);
  switch (input.kind) {
    case 'create-and-reserve':
    case 'reserve-existing':
    case 'admit-contributor': {
      const authorizeContributor = (contributor: { contributorRef: string }) =>
        input.authorizedContributorRefs.includes(contributor.contributorRef);
      const now = input.now ?? new Date().toISOString();
      if (input.kind === 'create-and-reserve')
        createWorkerStorageBinding(owner, presentControlFacts({ ...input, now }));
      if (input.kind === 'admit-contributor') {
        return admitWorkerStorageContributor(
          owner,
          presentControlFacts({ ...input, now, authorizeContributor })
        );
      }
      const allocation = input.sandboxAllocation;
      const binding = reserveWorkerStorageAttachment(
        owner,
        presentControlFacts({
          ...input,
          now,
          ...(allocation ? { sandboxBindingRef: allocation.sandboxBindingRef } : {}),
          authorizeContributor,
        })
      );
      if (allocation) {
        allocateSandboxInTransaction(owner.sqlite, {
          sandboxRuntimeId: allocation.sandboxRuntimeId,
          runtimeTargetId: input.runtimeTargetId,
          originPhysicalEpoch: allocation.originPhysicalEpoch,
          sandboxBindingRef: allocation.sandboxBindingRef,
          sandboxIntegrationBindingRef: allocation.sandboxIntegrationBindingRef,
          sandboxCompatibilityKey: allocation.sandboxCompatibilityKey,
          imageDigest: allocation.imageDigest,
          createRequestId: allocation.createRequestId,
          allocDeadlineAt: allocation.allocDeadlineAt,
          maxActiveTurns: allocation.maxActiveTurns,
          timestamp: now,
        });
      }
      return binding;
    }
    case 'activate': {
      const now = input.now ?? new Date().toISOString();
      const binding = activateWorkerStorageAttachment(
        owner,
        presentControlFacts({ ...input, now })
      );
      settleAllocatedSandboxInTransaction(owner.sqlite, {
        sandboxBindingRef: input.sandboxBindingRef,
        ...(input.createOriginPhysicalEpoch
          ? { originPhysicalEpoch: input.createOriginPhysicalEpoch }
          : {}),
        outcome: 'ready',
        timestamp: now,
      });
      return binding;
    }
    case 'release': {
      const now = input.now ?? new Date().toISOString();
      const binding = releaseWorkerStorageAttachment(owner, presentControlFacts({ ...input, now }));
      if (input.sandboxBindingRef) {
        settleAllocatedSandboxInTransaction(owner.sqlite, {
          sandboxBindingRef: input.sandboxBindingRef,
          ...(input.createOriginPhysicalEpoch
            ? { originPhysicalEpoch: input.createOriginPhysicalEpoch }
            : {}),
          outcome: 'stopped',
          timestamp: now,
        });
      }
      return binding;
    }
    case 'mark-unknown': {
      const now = input.now ?? new Date().toISOString();
      const prior = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
      const binding = markWorkerStorageAttachmentUnknown(
        owner,
        presentControlFacts({ ...input, now })
      );
      const sandboxRef = input.sandboxBindingRef ?? prior?.currentSandboxBindingRef;
      if (sandboxRef) {
        settleAllocatedSandboxInTransaction(owner.sqlite, {
          sandboxBindingRef: sandboxRef,
          outcome: 'lost',
          timestamp: now,
        });
      }
      return binding;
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
    readonly pinOriginalReservation?: (binding: WorkerStorageBinding) => void;
  }
) {
  if (admitted?.pinOriginalReservation) {
    if (
      !db.sqlite.inTransaction ||
      db.scope === 'core' ||
      (input.kind !== 'create-and-reserve' && input.kind !== 'reserve-existing')
    )
      throw new ControlProductPreconditionError();
    // Both writes are inside the same Native transaction. Never pin after replying to Reserve.
    const binding = applyLocalWorkerStorageBinding(db, input);
    if (
      binding.state !== 'attached' ||
      binding.storageRef !== input.storageRef ||
      binding.currentAgentSessionId !== input.agentSessionId ||
      binding.currentThreadId !== input.threadId
    )
      throw new ControlProductPreconditionError();
    admitted.pinOriginalReservation(binding);
    return binding;
  }
  if (input.kind !== 'purge-pending') return applyLocalWorkerStorageBinding(db, input);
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
