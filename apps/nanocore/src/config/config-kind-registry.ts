import type { ConfigKindId } from '@openkit/config-schema';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import {
  type AnyConfigKindDescriptor,
  STANDARD_CONFIG_KIND_DESCRIPTORS,
} from './config-kind-descriptors.js';

/**
 * Single cycle-free descriptor registry for all 13 non-Policy S2 configuration kinds (including
 * Supply), shared by both `config-service.ts` and `storage-operations/config.ts`.
 */
export const ALL_S2_CONFIG_KIND_DESCRIPTORS: ReadonlyMap<ConfigKindId, AnyConfigKindDescriptor> =
  new Map<ConfigKindId, AnyConfigKindDescriptor>([
    ...STANDARD_CONFIG_KIND_DESCRIPTORS,
    ['supply.catalog', supplyCatalogKindDescriptor as unknown as AnyConfigKindDescriptor],
  ]);
