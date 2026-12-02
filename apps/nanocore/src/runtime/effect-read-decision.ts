/** Distinguishes proved authority from a refusal or a read with no deciding facts. */
export type ReadDecision<T> =
  | { readonly kind: 'valid'; readonly value: T }
  | { readonly kind: 'invalid'; readonly error: Error }
  | { readonly kind: 'unknown'; readonly cause: unknown };

/** Captures failure of one factual read without granting it authority to retire work. */
export function readEffectFact<T>(read: () => T): ReadDecision<T> {
  try {
    return { kind: 'valid', value: read() };
  } catch (cause) {
    return { kind: 'unknown', cause };
  }
}

/** Evaluates an assertion whose specific refusal is distinct from a dependency failure. */
export function readEffectAuthority(
  check: () => void,
  isRefusal: (cause: unknown) => cause is Error
): ReadDecision<void> {
  const fact = readEffectFact(check);
  if (fact.kind === 'unknown' && isRefusal(fact.cause))
    return { kind: 'invalid', error: fact.cause };
  return fact;
}

/** The original effect owner has read facts that prove its allowance ended or changed. */
export class OriginalEffectAuthorityChangedError extends Error {}
