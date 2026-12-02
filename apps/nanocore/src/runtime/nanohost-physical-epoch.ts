import { isEntityId } from '@openkit/protocol';
import { z } from 'zod';

/** Checks current Epoch evidence against the canonical Host epoch ID rule. */
export function isNanoHostPhysicalEpoch(value: unknown): value is string {
  return isEntityId('hepoch', value);
}

/** Equal raw observations prove a current Epoch only when their shared value is canonical. */
export function matchesNanoHostPhysicalEpoch(target: unknown, origin: unknown): boolean {
  return target === origin && isNanoHostPhysicalEpoch(target);
}

/** Live Epochs cannot use a retained cold provenance marker. */
export const NanoHostPhysicalEpochSchema = z.string().refine(isNanoHostPhysicalEpoch);

/** Admits the cold-cutover marker only for retained provenance. */
export function isStoredNanoHostPhysicalEpoch(value: unknown): value is string {
  return value === 'pre-witness' || isNanoHostPhysicalEpoch(value);
}

/** Stored provenance admits only canonical live Epochs or the sole cold-cutover marker. */
export const StoredNanoHostPhysicalEpochSchema = z.string().refine(isStoredNanoHostPhysicalEpoch);
