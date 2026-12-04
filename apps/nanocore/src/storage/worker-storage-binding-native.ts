import { isDeepStrictEqual } from 'node:util';
import { compareCodeUnits } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { readCorePlacementRetirement } from '../runtime/core-journal-records.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { readOriginalNanoHostPlacementForAttempt } from '../runtime/nanohost-original-placement.js';
import { encodeNanoHostPlacementRetirementRef } from '../runtime/nanohost-placement-retirement.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  bindWorkerStoragePlacementNativeId,
  getWorkerStorageBinding,
  getWorkerStorageParticipant,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  releaseWorkerStorageAttachment,
  reserveWorkerStoragePlacement,
  settleWorkerStoragePurge,
  WorkerStorageBindingError,
  type WorkerStorageReservationAcknowledgement,
  workerStorageSchedulerRows,
} from '../runtime/worker-storage-binding-records.js';
import { presentControlFacts } from './control-store-input.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import type { ControlWorkerStorageRelease } from './control-store-worker-protocol.js';
import {
  hasAppliedOriginalEpochFence,
  requireCorePlacementWriterAbsence,
} from './core-journal-native.js';
import type { CoreDb } from './db.js';
import type { ControlWorkerStorageInput } from './worker-storage-binding-codecs.js';

/** Returns the exact held capacity and preserves the separately proved storage disposition. */
function applyCoveringWorkerStorageRelease(
  owner: { readonly sqlite: Database.Database },
  core: CoreDb,
  input: ControlWorkerStorageRelease
): WorkerStorageReservationAcknowledgement {
  assertControlProductWriter(owner.sqlite);
  const refuse = (message: string): never => {
    throw new WorkerStorageBindingError('storage_fenced', message);
  };
  return owner.sqlite
    .transaction(() => {
      const binding = getWorkerStorageBinding(owner, { storageRef: input.storageRef });
      if (!binding || binding.attachmentGeneration !== input.attachmentGeneration)
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Original release generation changed.'
        );
      const { inspection } = input;
      const releasedState = inspection ? 'idle' : 'unknown';
      if (inspection) {
        const targets = binding.targets.map(({ initialized, target, volumeRef }) => ({
          initialized,
          target,
          volumeRef,
        }));
        const byTarget = (a: { target: string }, b: { target: string }) =>
          compareCodeUnits(a.target, b.target);
        if (
          inspection.storageRef !== binding.storageRef ||
          inspection.scopeDigest !== binding.scopeDigest ||
          inspection.layoutDigest !== binding.layoutDigest ||
          !isDeepStrictEqual([...inspection.targets].sort(byTarget), targets.sort(byTarget))
        )
          return refuse(
            'Detached Host inspection does not match the original initialized storage.'
          );
      }
      if (
        binding.state === releasedState &&
        binding.currentSandboxBindingRef === null &&
        binding.revision === input.expectedRevision + 1
      ) {
        const session = getWorkerBackendSession(owner, input.attemptId);
        const original =
          session && readOriginalNanoHostPlacementForAttempt(owner, session, 'retained');
        const placement = original?.placement;
        const closure =
          placement &&
          readCorePlacementRetirement(core, input.sandboxBindingRef, placement.sandboxRuntimeId);
        if (!inspection && session && placement) {
          const participant = getWorkerStorageParticipant(owner, {
            admissionAttemptId: session.attemptId,
          });
          const target = getNanoHostRuntimeTarget(owner, session.runtimeTargetId);
          if (
            participant?.releaseProofRef !== input.proofRef ||
            !target ||
            target.identityId !== input.target.identityId ||
            target.physicalEpoch !== input.target.physicalEpoch ||
            target.connectionGeneration !== input.target.connectionGeneration ||
            !hasAppliedOriginalEpochFence(core, owner.sqlite, target, placement.originHostEpochId)
          )
            return refuse('Original capacity release replay has no exact Host or participant pin.');
        }
        if (
          original?.sandboxBindingRef === input.sandboxBindingRef &&
          placement?.storageRef === binding.storageRef &&
          placement.writerGeneration === binding.attachmentGeneration &&
          placement.releaseProofRef === input.proofRef &&
          (inspection || placement.providerNativeId === null) &&
          closure &&
          encodeNanoHostPlacementRetirementRef(closure.ref) === input.proofRef
        ) {
          return { binding, firstCommit: false };
        }
        return refuse('Original release replay conflicts with the committed placement.');
      }
      const expectedSandboxBindingRef = inspection ? input.sandboxBindingRef : null;
      if (
        binding.revision !== input.expectedRevision ||
        binding.currentSandboxBindingRef !== expectedSandboxBindingRef ||
        (inspection
          ? binding.state !== 'attached' && binding.state !== 'unknown'
          : binding.state !== 'reserved' && binding.state !== 'unknown')
      )
        throw new WorkerStorageBindingError(
          'revision_conflict',
          'Original release attachment changed.'
        );
      const { original, target, proofRef, absence } = requireCorePlacementWriterAbsence(
        core,
        owner,
        input.attemptId,
        input.sandboxBindingRef
      );
      const { placement } = original;
      if (
        (absence === 'unactivated-epoch') !== (inspection === null) ||
        proofRef !== input.proofRef ||
        placement.storageRef !== binding.storageRef ||
        placement.writerGeneration !== binding.attachmentGeneration ||
        target.identityId !== input.target.identityId ||
        target.physicalEpoch !== input.target.physicalEpoch ||
        target.connectionGeneration !== input.target.connectionGeneration
      )
        return refuse('Original release proof or authenticated Host pin changed.');

      const now = new Date().toISOString();
      const claim = owner.sqlite
        .prepare(`UPDATE sandbox_runtime_records SET release_proof_ref=?, updated_at=?
      WHERE sandbox_runtime_id=? AND sandbox_binding_ref=? AND storage_ref=? AND writer_generation=?
        AND release_proof_ref IS NULL AND drain_state='draining'`)
        .run(
          proofRef,
          now,
          placement.sandboxRuntimeId,
          input.sandboxBindingRef,
          binding.storageRef,
          binding.attachmentGeneration
        );
      if (claim.changes !== 1) return refuse('Original draining release claim changed.');
      owner.sqlite
        .prepare(`UPDATE worker_storage_participants SET release_proof_ref=?
      WHERE storage_ref=? AND attachment_generation=? AND release_proof_ref IS NULL`)
        .run(proofRef, binding.storageRef, binding.attachmentGeneration);
      const changed = owner.sqlite
        .prepare(`UPDATE worker_storage_bindings
      SET revision=revision+1, state=?, current_sandbox_binding_ref=NULL, updated_at=?
      WHERE storage_ref=? AND revision=? AND attachment_generation=? AND current_sandbox_binding_ref IS ?`)
        .run(
          releasedState,
          now,
          binding.storageRef,
          binding.revision,
          binding.attachmentGeneration,
          expectedSandboxBindingRef
        );
      if (changed.changes !== 1)
        return refuse('Original attachment release compare and set failed.');
      // A closing predecessor still owns its Harness binding. Only its logical close can
      // clear that projection. Ordinary post-close eviction still clears its idle projections.
      if (
        absence !== 'epoch' ||
        requireSchedulerExecutionAttempt(core, input.attemptId).phase !== 'closing'
      )
        owner.sqlite
          .prepare(`DELETE FROM agent_session_runtime_bindings WHERE harness_instance_id IN (
            SELECT harness_instance_id FROM harness_instance_records WHERE sandbox_runtime_id=?
          )`)
          .run(placement.sandboxRuntimeId);
      return {
        binding: getWorkerStorageBinding(owner, { storageRef: binding.storageRef })!,
        firstCommit: false,
      };
    })
    .immediate();
}

/** Applies the binding CAS against an admitted NanoHost handle after its external authority decision. */
function applyLocalWorkerStorageBinding(
  owner: { readonly sqlite: Database.Database },
  input: Exclude<
    ControlWorkerStorageInput,
    { kind: 'purge-pending' | 'create-and-reserve' | 'reserve-existing' }
  >
) {
  assertControlProductWriter(owner.sqlite);
  switch (input.kind) {
    case 'bind-placement-native-id': {
      const placement = bindWorkerStoragePlacementNativeId(owner, input);
      return getWorkerStorageBinding(owner, { storageRef: placement.storageRef })!;
    }
    case 'admit-contributor': {
      const authorizeContributor = (contributor: { contributorRef: string }) =>
        input.authorizedContributorRefs.includes(contributor.contributorRef);
      return admitWorkerStorageContributor(
        owner,
        presentControlFacts({ ...input, authorizeContributor })
      );
    }
    case 'activate':
      return activateWorkerStorageAttachment(owner, presentControlFacts(input));
    case 'release':
      return releaseWorkerStorageAttachment(owner, presentControlFacts(input));
    case 'mark-unknown':
      return markWorkerStorageAttachmentUnknown(owner, presentControlFacts(input));
    case 'purge-settle':
      return settleWorkerStoragePurge(owner, presentControlFacts(input));
  }
}

/** Applies the binding tuple on the admitted owner. Both covering release and purge require Core. */
export function applyControlWorkerStorageBinding(
  db: CoreDb | { readonly scope?: never; readonly sqlite: Database.Database },
  input:
    | ControlWorkerStorageInput
    | { kind: 'covering-release'; original: ControlWorkerStorageRelease },
  admitted?: { readonly coreDb: CoreDb }
): WorkerStorageReservationAcknowledgement {
  if (input.kind === 'covering-release') {
    if (!admitted || db.scope === 'core') throw new ControlProductPreconditionError();
    return applyCoveringWorkerStorageRelease(db, admitted.coreDb, input.original);
  }
  if (input.kind === 'create-and-reserve' || input.kind === 'reserve-existing') {
    assertControlProductWriter(db.sqlite);
    return reserveWorkerStoragePlacement(db, input, admitted?.coreDb);
  }
  if (input.kind !== 'purge-pending')
    return { binding: applyLocalWorkerStorageBinding(db, input), firstCommit: false };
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
  return {
    binding: markWorkerStoragePurgePending(
      db,
      presentControlFacts({
        ...input,
        authorizePurge: () => true,
        hasSurvivingReferences: () => false,
      })
    ),
    firstCommit: false,
  };
}
