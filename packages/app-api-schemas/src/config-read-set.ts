
/** Exact equality check for two server-returned configuration read sets (no raw values or secrets). */
export function sameConfigReadSet(
  left: ConfigReadSetLike | undefined,
  right: ConfigReadSetLike | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.expectedRevision !== right.expectedRevision ||
    left.targetGeneration !== right.targetGeneration ||
    left.dependencies.length !== right.dependencies.length
  ) {
    return false;
  }
  for (let i = 0; i < left.dependencies.length; i += 1) {
    const a = left.dependencies[i]!;
    const b = right.dependencies[i]!;
    if (
      a.kind !== b.kind ||
      a.target !== b.target ||
      a.status !== b.status ||
      (a.revisionId ?? undefined) !== (b.revisionId ?? undefined) ||
      (a.digest ?? undefined) !== (b.digest ?? undefined) ||
      (a.detail ?? undefined) !== (b.detail ?? undefined)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Selects the reviewed read set to freeze on a single-entity write without ever substituting a
 * newer read for what the caller reviewed. If `config.validate` confirms the current target and
 * dependencies still match `baseReadSet`, its resolved candidate dependencies bind intentional
 * route edits; otherwise the original `baseReadSet` is preserved verbatim so Core refuses drift.
 */
export function selectReviewedWriteReadSet<TReadSet extends ConfigReadSetLike>(
  baseReadSet: TReadSet | undefined,
  checked: {
    readonly currentReadSet?: ConfigReadSetLike | undefined;
    readonly readSet?: TReadSet | undefined;
  }
): TReadSet | undefined {
  if (
    checked.currentReadSet &&
    checked.readSet &&
    sameConfigReadSet(baseReadSet, checked.currentReadSet)
  ) {
    return {
      ...baseReadSet,
      expectedRevision: baseReadSet.expectedRevision,
      targetGeneration: baseReadSet.targetGeneration,
      dependencies: checked.readSet.dependencies,
    };
  }
  return baseReadSet;
}
