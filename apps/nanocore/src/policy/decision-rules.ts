import type { PermissionDecisionRule } from '@openkit/app-api-schemas';
import type { PolicyDocumentScopeV1, PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';

/** Comparison result between one recorded statement digest and its present Policy document. */
export type PermissionDecisionRuleState = PermissionDecisionRule['state'];

/** Role of one Policy statement in producing a decision. */
export type PermissionDecisionRuleRole = PermissionDecisionRule['role'];

/** One compared rule entry returned for an administrator reading a PermissionDecision. */
export type ComparedPermissionDecisionRule = PermissionDecisionRule;

/** Result of comparing a PermissionDecision's recorded rules against the present Policy documents. */
export interface ComparedPermissionDecisionRulesResult {
  /** Null when evaluation evidence is missing. An empty list proves no authored rule contributed. */
  readonly rules: ComparedPermissionDecisionRule[] | null;
  /** Present only when the evaluation recorded its rules. */
  readonly rulesTruncated?: boolean | undefined;
}

/** Present admitted Policy documents keyed by scope; `null` means that document cannot be read now. */
export interface PresentPolicyDocuments {
  readonly server: PolicyDocumentV1 | null;
  readonly workspace: PolicyDocumentV1 | null;
}

const ROLES: readonly PermissionDecisionRuleRole[] = ['decided', 'consumed', 'matched'];

function compareAgainstDocument(
  statementId: string,
  digest: string,
  document: PolicyDocumentV1 | null
): PermissionDecisionRuleState {
  if (document === null) return 'unknown';
  const current = document.statements.find((statement) => statement.id === statementId);
  if (!current) return 'gone';
  return effectivePolicyStatementDigest(current, document) === digest ? 'same' : 'changed';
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
  if (!decision.evaluatedRules) return { rules: null };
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
