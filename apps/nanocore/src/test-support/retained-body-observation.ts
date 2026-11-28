import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import * as immutableContent from '../storage/immutable-content.js';

/** Counts actual decoded retained Item bodies, independently of their byte storage. */
export interface RetainedBodyObservation {
  itemIds: ReadonlySet<string>;
  bodies: number;
}

type RetainedBodyRepresentation = 'inline' | 'file';

/** Closed representation test projection; unknown required representation semantics fail closed. */
function representationOf(
  content: Parameters<typeof immutableContent.readImmutableProductJson>[2]
): RetainedBodyRepresentation {
  if (!('representation' in content.reference)) return 'file';
  if (content.reference.representation === 'inline') return 'inline';
  throw new TypeError('Unsupported retained-body representation.');
}

/**
 * Observes the owning retained-product decoder without replacing storage reads or their results.
 * That decoder boundary proves that the bytes are a retained body. The closed content descriptor
 * selects the representation counter, and the public Core Item id only attributes the decode. No
 * retained envelope marker, raw JSON text, or byte-length inference is used. This observes only
 * decodes in the current JavaScript realm, not native worker reads.
 */
export function observeRetainedItemBodies(observed: RetainedBodyObservation) {
  const bodyReads = new Map<
    string,
    {
      count: number;
      byteLength: number;
      inlineBodies: number;
      fileBodies: number;
    }
  >();
  const decode = immutableContent.readImmutableProductJson;
  const spy = vi
    .spyOn(immutableContent, 'readImmutableProductJson')
    .mockImplementation((...args: Parameters<typeof immutableContent.readImmutableProductJson>) => {
      const value = Reflect.apply(decode, immutableContent, args);
      if (value && typeof value === 'object') {
        const id = (value as { id?: unknown }).id;
        if (typeof id === 'string' && observed.itemIds.has(id)) {
          const content = args[2];
          const representation = representationOf(content);
          const prior = bodyReads.get(id);
          const inlineBodies = (prior?.inlineBodies ?? 0) + (representation === 'inline' ? 1 : 0);
          const fileBodies = (prior?.fileBodies ?? 0) + (representation === 'file' ? 1 : 0);
          observed.bodies++;
          bodyReads.set(id, {
            count: (prior?.count ?? 0) + 1,
            byteLength: content.byteLength,
            inlineBodies,
            fileBodies,
          });
        }
      }
      return value;
    });
  return {
    bodyReads,
    counts: () => {
      let inlineBodies = 0;
      let fileBodies = 0;
      for (const read of bodyReads.values()) {
        inlineBodies += read.inlineBodies;
        fileBodies += read.fileBodies;
      }
      return { inlineBodies, fileBodies };
    },
    restore: () => spy.mockRestore(),
  };
}

/** Reads original retained bytes for independent test assertions without decoding them. */
export function readRetainedBodyBytes(
  contentRoot: string,
  content: {
    reference: { representation?: string; body?: string; locator?: { path: string } };
  }
): Buffer {
  return content.reference.representation === 'inline'
    ? Buffer.from(content.reference.body!, 'utf8')
    : readFileSync(join(contentRoot, content.reference.locator!.path));
}
