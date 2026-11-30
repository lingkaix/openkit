import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  bindWorkerStoragePlacementNativeId,
  getWorkerStorageBinding,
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
import type { CoreDb } from './db.js';
import type { ControlWorkerStorageInput } from './worker-storage-binding-codecs.js';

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

/** Applies the binding tuple on the admitted owner. The purge census requires Core. */
export function applyControlWorkerStorageBinding(
  db: CoreDb | { readonly scope?: never; readonly sqlite: Database.Database },
  input: ControlWorkerStorageInput,
  admitted?: { readonly coreDb: CoreDb }
): WorkerStorageReservationAcknowledgement {
  if (input.kind === 'create-and-reserve' || input.kind === 'reserve-existing') {
    assertControlProductWriter(db.sqlite);
    return reserveWorkerStoragePlacement(db, input);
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
