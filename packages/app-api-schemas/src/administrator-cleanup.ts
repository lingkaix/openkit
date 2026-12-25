import { TimestampSchema } from '@openkit/protocol';
import {
  ADMINISTRATOR_CLEANUP_MAX_BYTES,
  ADMINISTRATOR_CLEANUP_MAX_ENTRIES,
  ADMINISTRATOR_CLEANUP_SOURCES,
  AdministratorCleanupItemSchema,
  AdministratorCleanupSourceSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

const timestamp = TimestampSchema.datetime({ offset: true });

/** Coverage of source enumeration, distinct from the cleanup proof carried by individual items. */
export const AdministratorCleanupSourceObservationSchema = z
  .object({
    source: AdministratorCleanupSourceSchema,
    availability: z.enum(['available', 'unavailable']),
    incomplete: z.boolean(),
    reasons: z
      .array(z.enum(['count_limit', 'byte_limit', 'source_unavailable', 'source_changed']))
      .max(4),
  })
  .superRefine((source, context) => {
    if (new Set(source.reasons).size !== source.reasons.length) {
      context.addIssue({
        code: 'custom',
        path: ['reasons'],
        message: 'Coverage reasons must be unique.',
      });
    }
    if (source.incomplete !== source.reasons.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['incomplete'],
        message: 'Incomplete source coverage requires its reasons.',
      });
    }
    if ((source.availability === 'unavailable') !== source.reasons.includes('source_unavailable')) {
      context.addIssue({
        code: 'custom',
        path: ['availability'],
        message: 'Unavailable source coverage requires source_unavailable.',
      });
    }
  });

/**
 * Current Sandbox slot occupancy of one readable execution Host target.
 *
 * `closingSlots` and `heldUnprovedSlots` are disjoint subsets of `occupiedSlots`; the remainder of
 * `occupiedSlots` is active work. Every readable Host target is listed, including one with zero
 * occupied slots. When the Host store cannot be read, `hostCapacity` is omitted from the response.
 */
export const AdministratorCleanupHostCapacitySchema = z
  .object({
    runtimeTargetId: z.string().min(1),
    connected: z.boolean(),
    slotCount: z.number().int().positive(),
    /** Total non-stopped Sandbox slots on this Host target (active work + closingSlots + heldUnprovedSlots). */
    occupiedSlots: z.number().int().nonnegative(),
    /** Subset of occupiedSlots whose Sandboxes are currently stopping cleanly or collecting files. */
    closingSlots: z.number().int().nonnegative(),
    /** Subset of occupiedSlots held without stop proof; when `>= slotCount`, every place is held without proof. */
    heldUnprovedSlots: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (entry.closingSlots + entry.heldUnprovedSlots > entry.occupiedSlots) {
      context.addIssue({
        code: 'custom',
        path: ['occupiedSlots'],
        message: 'closingSlots and heldUnprovedSlots are subsets of occupiedSlots.',
      });
    }
  });

/**
 * Complete bounded read projection; validation does not enumerate, authorize or truncate sources.
 *
 * Evidence validity and current authority remain with the source reader. Byte accounting includes the complete normalized response, including all coverage and inspection metadata.
 */
export const AdministratorCleanupReadResponseSchema = z
  .object({
    observedAt: timestamp,
    items: z.array(AdministratorCleanupItemSchema).max(ADMINISTRATOR_CLEANUP_MAX_ENTRIES),
    sources: z
      .array(AdministratorCleanupSourceObservationSchema)
      .length(ADMINISTRATOR_CLEANUP_SOURCES.length),
    incomplete: z.boolean(),
    /** Current Sandbox slot occupancy per readable execution Host target; omitted when the Host store cannot be read. */
    hostCapacity: z.array(AdministratorCleanupHostCapacitySchema).optional(),
  })
  .superRefine((response, context) => {
    for (const [index, source] of response.sources.entries()) {
      if (source.source !== ADMINISTRATOR_CLEANUP_SOURCES[index]) {
        context.addIssue({
          code: 'custom',
          path: ['sources', index, 'source'],
          message: 'Every declared source must occur once in the fixed source order.',
        });
      }
    }
    for (const [index, item] of response.items.entries()) {
      if (item.observedAt !== response.observedAt) {
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'observedAt'],
          message: 'Item observation time must match this read.',
        });
      }
    }
    if (
      response.incomplete !==
      response.sources.some((source) => source.incomplete || source.availability === 'unavailable')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['incomplete'],
        message: 'Aggregate completeness must retain every source coverage limitation.',
      });
    }
    if (
      new TextEncoder().encode(JSON.stringify(response)).byteLength >
      ADMINISTRATOR_CLEANUP_MAX_BYTES
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Cleanup response exceeds its UTF-8 byte ceiling.',
      });
    }
  });

/** Explicit source enumeration coverage, including unavailable sources. */
export type AdministratorCleanupSourceObservation = z.infer<
  typeof AdministratorCleanupSourceObservationSchema
>;
/** Current Sandbox slot occupancy of one readable execution Host target. */
export type AdministratorCleanupHostCapacity = z.infer<
  typeof AdministratorCleanupHostCapacitySchema
>;
/** Complete administrator-only cleanup read projection; the schema itself grants no access. */
export type AdministratorCleanupReadResponse = z.infer<
  typeof AdministratorCleanupReadResponseSchema
>;
