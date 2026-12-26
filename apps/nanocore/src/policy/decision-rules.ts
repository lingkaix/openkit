import type { PermissionDecisionRule } from '@openkit/app-api-schemas';
import type { PolicyDocumentScopeV1, PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';
import { policyStatementOfKernelMatch } from './workspace-access.js';

/** Comparison result between one recorded statement digest and its present Policy document. */
export type PermissionDecisionRuleState = PermissionDecisionRule['state'];

/** Role of one Policy statement in producing a decision. */
export type PermissionDecisionRuleRole = PermissionDecisionRule['role'];

/** One compared rule entry returned for an administrator reading a PermissionDecision. */
export type ComparedPermissionDecisionRule = PermissionDecisionRule;

/** Result of comparing a PermissionDecision's recorded rules against the present Policy documents. */
export interface ComparedPermissionDecisionRulesResult {
  /**
   * Compared rules sorted with deciding rules first, then consumed, then matched; empty when the
   * decision recorded that no authored rule contributed; null on legacy records that cannot name rules.
   */
  readonly rules: ComparedPermissionDecisionRule[] | null;
  /**
   * Present (`true` or `false`) whenever `evaluatedRules` was recorded on the decision; omitted on
   * legacy rows where completeness cannot be proved.
   */
  readonly rulesTruncated?: boolean | undefined;
}

/** Present admitted Policy documents keyed by scope; `null` means that document cannot be read now. */
export interface PresentPolicyDocuments {
  readonly server: PolicyDocumentV1 | null;
  readonly workspace: PolicyDocumentV1 | null;
}

interface LegacyNamedStatement {
  readonly id: string;
  readonly role: PermissionDecisionRuleRole;
  readonly digest?: string | undefined;
}

const ROLES: readonly PermissionDecisionRuleRole[] = ['decided', 'consumed', 'matched'];

const KernelTraceContext = z.object({
  kernelTrace: z.object({
    matchedAssociations: z.array(z.string()),
    matchedProhibitions: z.array(z.string()),
  }),
});

function compareAgainstDocument(
  statementId: string,
  digest: string | undefined,
  document: PolicyDocumentV1 | null
): PermissionDecisionRuleState {
  if (digest === undefined) return 'not_comparable';
  if (document === null) return 'unknown';
  const current = document.statements.find((statement) => statement.id === statementId);
  if (!current) return 'gone';
  return effectivePolicyStatementDigest(current, document) === digest ? 'same' : 'changed';
}

function legacyNamedStatements(
  decision: StoredPermissionDecisionRecord
): readonly LegacyNamedStatement[] | null {
  const { mediation, contextSummary, result } = decision;
  if (mediation?.binding) return [{ ...mediation.binding, role: 'decided' }];
  const trace = KernelTraceContext.safeParse(contextSummary).data?.kernelTrace;
  // The trace covers the kernel only. An errored/incomplete evaluation or a gate that also ran
  // cannot prove that no authored rule contributed.
  let complete =
    result !== 'error' &&
    trace !== undefined &&
    !mediation?.invocations.some(({ kind }) => kind === 'decision');
  const matched = (
    kind: 'association' | 'prohibition',
    matches: readonly string[] = [],
    role: PermissionDecisionRuleRole
  ): LegacyNamedStatement[] =>
    matches.flatMap((match) => {
      const named = policyStatementOfKernelMatch(match, kind);
      if (named === null) return [];
      if (named.statementId !== null) return [{ id: named.statementId, role }];
      complete = false;
      return [];
    });
  const named: LegacyNamedStatement[] = [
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

function strongestRole(
  left: PermissionDecisionRuleRole,
  right: PermissionDecisionRuleRole
): PermissionDecisionRuleRole {
  return ROLES.indexOf(left) <= ROLES.indexOf(right) ? left : right;
}

/**
 * Compares each authored Policy statement recorded on a PermissionDecision against the present
 * admitted Policy documents.
 *
 * Each document scope (`server` and `workspace`) is compared independently so equal statement IDs
 * across Server Policy and Workspace Policy never collide and one unreadable document leaves the
 * other comparable. The stored decision record is never mutated (A-POL-21, A-POL-22).
 */
export function comparePermissionDecisionRules(
  decision: StoredPermissionDecisionRecord,
  present: PresentPolicyDocuments
): ComparedPermissionDecisionRulesResult {
  if (decision.evaluatedRules !== undefined) {
    const { entries, truncated } = decision.evaluatedRules;
    const byKey = new Map<
      string,
      {
        readonly document?: PolicyDocumentScopeV1 | undefined;
        readonly statementId: string;
        readonly digest: string;
        role: PermissionDecisionRuleRole;
      }
    >();
    for (const entry of entries) {
      byKey.set(JSON.stringify([entry.document, entry.statementId]), { ...entry });
    }
    for (const consumed of decision.mediation?.consumedStatements ?? []) {
      const matchingEntries = [...byKey.values()].filter(
        (entry) => entry.statementId === consumed.id && entry.digest === consumed.digest
      );
      if (matchingEntries.length > 0) {
        for (const entry of matchingEntries) {
          entry.role = strongestRole(entry.role, 'consumed');
        }
        continue;
      }
      // Without a matching evaluatedRules entry we do not know which Policy document supplied this
      // statement, so never guess Server Policy; report it as not_comparable instead.
      byKey.set(JSON.stringify([null, consumed.id]), {
        statementId: consumed.id,
        digest: consumed.digest,
        role: 'consumed',
      });
    }
    const rules: ComparedPermissionDecisionRule[] = [...byKey.values()]
      .sort((left, right) => {
        const roleDiff = ROLES.indexOf(left.role) - ROLES.indexOf(right.role);
        if (roleDiff !== 0) return roleDiff;
        const leftDoc = left.document ?? '';
        const rightDoc = right.document ?? '';
        if (leftDoc !== rightDoc) return leftDoc < rightDoc ? -1 : 1;
        return left.statementId < right.statementId
          ? -1
          : left.statementId > right.statementId
            ? 1
            : 0;
      })
      .map((entry) => ({
        ...(entry.document !== undefined ? { document: entry.document } : {}),
        statementId: entry.statementId,
        role: entry.role,
        state:
          entry.document !== undefined
            ? compareAgainstDocument(entry.statementId, entry.digest, present[entry.document])
            : 'not_comparable',
      }));
    return { rules, rulesTruncated: truncated };
  }

  const named = legacyNamedStatements(decision);
  if (!named) return { rules: null };
  const statements = new Map<string, LegacyNamedStatement>();
  for (const { id, role, digest } of named) {
    const known = statements.get(id);
    statements.set(id, {
      id,
      role: known ? strongestRole(known.role, role) : role,
      digest: known?.digest ?? digest,
    });
  }
  const rules: ComparedPermissionDecisionRule[] = [...statements.values()]
    .sort((left, right) => ROLES.indexOf(left.role) - ROLES.indexOf(right.role))
    .map((statement) => ({
      statementId: statement.id,
      role: statement.role,
      state: compareAgainstDocument(statement.id, statement.digest, present.server),
    }));
  return { rules };
}
