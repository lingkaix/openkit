import { isDeepStrictEqual } from 'node:util';
import type { Thread } from '@openkit/protocol';

/** Operational thresholds are recorded on each newly admitted continuous conversation. */
export const DEFAULT_THREAD_SEGMENTATION: NonNullable<Thread['segmentation']> = {
  maxObservationLines: 10_000,
  maxBytes: 100_000_000,
  boundaryDelayed: true,
};

/** Follows only explicitly recorded segment edges, never a handoff or an inferred historical ordinal. */
export function threadSegmentHead(threads: readonly Thread[], initial: Thread): Thread {
  let current = initial;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current.id)) throw new Error('recovery_required: cyclic Thread segments');
    seen.add(current.id);
    const successors = threads.filter(
      (value) =>
        value.parentThreadId === current.id && value.segment !== undefined && value.segment > 0
    );
    if (!successors.length) return current;
    const next = successors[0]!;
    if (
      successors.length !== 1 ||
      current.segment === undefined ||
      !current.segmentation ||
      next.segment !== current.segment + 1 ||
      next.visibility !== current.visibility ||
      next.privateOwnerUserId !== current.privateOwnerUserId ||
      next.entryPath !== current.entryPath ||
      next.threadSource !== current.threadSource ||
      !isDeepStrictEqual(next.segmentation, current.segmentation)
    )
      throw new Error('recovery_required: contradictory Thread segment');
    current = next;
  }
}

/** Resolves execution ancestry only across recorded segment edges with the same immutable audience. */
export function threadSegmentHistory(read: (id: string) => Thread, initial: Thread): Thread[] {
  const chain = [initial];
  const seen = new Set([initial.id]);
  let current = initial;
  while (current.segment !== undefined && current.segment > 0) {
    if (!current.parentThreadId || seen.has(current.parentThreadId))
      throw new Error('recovery_required: unresolved Thread segment');
    const parent = read(current.parentThreadId);
    if (
      parent.segment === undefined ||
      !parent.segmentation ||
      current.segment !== parent.segment + 1 ||
      !isDeepStrictEqual(parent.owner, current.owner) ||
      parent.visibility !== current.visibility ||
      parent.privateOwnerUserId !== current.privateOwnerUserId ||
      parent.entryPath !== current.entryPath ||
      parent.threadSource !== current.threadSource ||
      !isDeepStrictEqual(parent.segmentation, current.segmentation)
    )
      throw new Error('recovery_required: contradictory Thread segment ancestry');
    chain.unshift(parent);
    seen.add(parent.id);
    current = parent;
  }
  return chain;
}
