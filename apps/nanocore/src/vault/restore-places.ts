import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { StorageReadTx } from '../storage/control-store.js';
import { VaultHolderPlaceSchema } from './program-place.js';

function earlierPlace(core: StorageReadTx, restoreId: string, json: string) {
  const place = VaultHolderPlaceSchema.parse(JSON.parse(json));
  if (place.kind === 'program') {
    if (place.restoreId !== restoreId) return null;
    const { bootId, pidNamespace, initStartTime } = place;
    return { kind: 'program' as const, bootId, pidNamespace, initStartTime };
  }
  const { hostId, receiptStoreId, physicalEpoch } = place;
  return core.get(
    'SELECT 1 FROM vault_unreturnable_epochs WHERE host_id=? AND physical_epoch=?',
    hostId,
    physicalEpoch
  )
    ? { kind: 'worker' as const, hostId, receiptStoreId, physicalEpoch }
    : null;
}

type Place = {
  placeId: string;
  place: NonNullable<ReturnType<typeof earlierPlace>>;
  useIds: string[];
};

/** A declaration covers one earlier computer or container and no subsequent starts. */
export function restoredPlaces(tx: StorageReadTx, core: StorageReadTx, restoreId: string) {
  const places = new Map<string, Place>();
  for (const row of tx.all<{
    use_id: string;
    holder_place_json: string;
  }>(`SELECT use_id,holder_place_json
    FROM vault_use_records WHERE holder_ended_at IS NULL AND holder_place_json IS NOT NULL
    AND holder_kind IN ('program','worker')`)) {
    const place = earlierPlace(core, restoreId, row.holder_place_json);
    if (!place) continue;
    const placeId = sha256CanonicalJson({ restoreId, place });
    const entry = places.get(placeId) ?? { placeId, place, useIds: [] as string[] };
    entry.useIds.push(row.use_id);
    places.set(placeId, entry);
  }
  return [...places.values()];
}
