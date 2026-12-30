import { CONFIG_KIND_METADATA, type ConfigKindId } from '@openkit/config-schema';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import {
  type AnyConfigKindDescriptor,
  STANDARD_CONFIG_KIND_DESCRIPTORS,
} from './config-kind-descriptors.js';

/**
 * Single cycle-free descriptor registry for all 13 non-Policy S2 configuration kinds (including
 * Supply), used by configuration copy and ordered storage operations.
 */
export const ALL_S2_CONFIG_KIND_DESCRIPTORS: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> =
  new Map<ConfigKindId, AnyConfigKindDescriptor>([
    ...STANDARD_CONFIG_KIND_DESCRIPTORS,
    ['supply.catalog', supplyCatalogKindDescriptor as unknown as AnyConfigKindDescriptor],
  ]);

/** A subscription tombstone must commit with the account observation and Vault withdrawal. */
export function genericRemovalError(kind: ConfigKindId): string | null {
  if (kind === 'subscription')
    return 'Remove the subscription through provider-subscription.account-delete.';
  return CONFIG_KIND_METADATA[kind].removable
    ? null
    : `Mandatory singleton kind "${kind}" cannot be removed.`;
}
