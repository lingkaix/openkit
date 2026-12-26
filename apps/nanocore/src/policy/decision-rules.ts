import type { PermissionDecisionRule } from '@openkit/app-api-schemas';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';
import { policyStatementOfKernelMatch } from './workspace-access.js';

interface NamedStatement {
  readonly id: string;
  readonly role: PermissionDecisionRule['role'];
  /** Absent when the decision recorded only the name. */
  readonly digest?: string | undefined;
}

const ROLES = ['decided', 'consumed', 'matched'] as const;

const KernelTraceContext = z.object({
  kernelTrace: z.object({
    matchedAssociations: z.array(z.string()),
    matchedProhibitions: z.array(z.string()),
  }),
});

/** The statements that a decision names, or null when its record cannot tell which ones took part. */
function namedStatements(
  decision: StoredPermissionDecisionRecord
): readonly NamedStatement[] | null {
  const { mediation, contextSummary, result } = decision;
  if (mediation?.binding) return [{ ...mediation.binding, role: 'decided' }];
  const trace = KernelTraceContext.safeParse(contextSummary).data?.kernelTrace;
  // The trace covers the kernel only. A gate that also ran has its rule in its own decision.
  let complete =
    trace !== undefined && !mediation?.invocations.some(({ kind }) => kind === 'decision');
  const matched = (
    kind: 'association' | 'prohibition',
    matches: readonly string[] = [],
    role: NamedStatement['role']
  ): NamedStatement[] =>
    matches.flatMap((match) => {
      const named = policyStatementOfKernelMatch(match, kind);
      if (named === null) return [];
      if (named.statementId !== null) return [{ id: named.statementId, role }];
      complete = false;
      return [];
    });
  const named: NamedStatement[] = [
    ...(mediation?.consumedStatements ?? []).map((statement) => ({
      ...statement,
      role: 'consumed' as const,
    })),
    ...matched('prohibition', trace?.matchedProhibitions, 'decided'),
    ...matched(
      'association',
      trace?.matchedAssociations,
      result === 'allow' ? 'decided' : 'matched'
    ),
  ];
  return named.length > 0 || complete ? named : null;
}

/**
 * Compares each Policy statement that a decision names with the present admitted Policy. It compares
 * the text only; whether a statement would decide the same today also depends on other facts.
 *
 * @param present The admitted Policy, or null when it cannot be read now.
 * @returns The statements with the deciding ones first, or null when the record cannot name them.
 */
export function comparePermissionDecisionRules(
  decision: StoredPermissionDecisionRecord,
  present: PolicyDocumentV1 | null
): PermissionDecisionRule[] | null {
  const named = namedStatements(decision);
  if (!named) return null;
  const statements = new Map<string, NamedStatement>();
  for (const { id, role, digest } of named) {
    const known = statements.get(id);
    const strongest = known && ROLES.indexOf(known.role) < ROLES.indexOf(role) ? known.role : role;
    statements.set(id, { id, role: strongest, digest: known?.digest ?? digest });
  }
  const stateOf = ({ id, digest }: NamedStatement): PermissionDecisionRule['state'] => {
    if (digest === undefined) return 'not_comparable';
    if (present === null) return 'unknown';
    const current = present.statements.find((statement) => statement.id === id);
    if (!current) return 'gone';
    return policyDigest(current) === digest ? 'same' : 'changed';
  };
  return [...statements.values()]
    .sort((left, right) => ROLES.indexOf(left.role) - ROLES.indexOf(right.role))
    .map((statement) => ({
      statementId: statement.id,
      role: statement.role,
      state: stateOf(statement),
    }));
}
