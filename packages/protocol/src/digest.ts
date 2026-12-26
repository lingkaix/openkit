import { createHash } from 'node:crypto';
import { canonicalIdentifierName, canonicalJsonText } from './common/canonical-json.js';

/** Preserves the exact tagged Policy digest of the complete canonical identity value. */
export function policyDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalIdentifierName(value)).digest('hex')}`;
}

/** Hashes exact bytes, or exact UTF-8 string bytes, without parsing or normalizing them. */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Hashes the shared canonical UTF-8 encoding; domain prefixes and result tags stay with callers. */
export function sha256CanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJsonText(value));
}

interface PolicyGroupLike {
  readonly id: string;
  readonly members: readonly string[];
}

interface PolicyStatementLike {
  readonly scope?: { readonly subjects?: readonly unknown[] } | undefined;
  readonly inputDisclosure?: { readonly subjects?: readonly unknown[] } | undefined;
}

/**
 * Computes the effective digest of one Policy statement against its authored document.
 *
 * When the statement names no `{ kind: 'group', id }` subjects, this equals `policyDigest(statement)`.
 * When it names groups, the sorted referenced groups and their sorted unique members are included so
 * a member-only change alters the effective digest everywhere.
 */
export function effectivePolicyStatementDigest(
  statement: unknown,
  document?: {
    readonly schemaVersion?: number;
    readonly statements?: readonly unknown[];
    readonly groups?: readonly PolicyGroupLike[] | undefined;
  } | null
): string {
  const candidate = statement as PolicyStatementLike | null | undefined;
  const subjects = [
    ...(Array.isArray(candidate?.scope?.subjects) ? candidate.scope.subjects : []),
    ...(Array.isArray(candidate?.inputDisclosure?.subjects)
      ? candidate.inputDisclosure.subjects
      : []),
  ];
  const groupIds = new Set<string>();
  for (const subject of subjects) {
    if (
      subject &&
      typeof subject === 'object' &&
      (subject as { readonly kind?: unknown }).kind === 'group' &&
      typeof (subject as { readonly id?: unknown }).id === 'string'
    ) {
      groupIds.add((subject as { readonly id: string }).id);
    }
  }
  if (groupIds.size === 0) return policyDigest(statement);
  const byId = new Map((document?.groups ?? []).map((group) => [group.id, group]));
  const groups = [...groupIds]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((id) => {
      const group = byId.get(id);
      if (!group) throw new Error(`Policy statement references unknown group "${id}".`);
      return {
        id,
        members: [...new Set(group.members)].sort((left, right) =>
          left < right ? -1 : left > right ? 1 : 0
        ),
      };
    });
  return policyDigest({ statement, groups });
}
