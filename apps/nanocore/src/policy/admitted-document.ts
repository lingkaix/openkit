import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import { SECURITY_CONTAINMENT_LIMITS } from '../storage/core-journal-codecs.js';
import type { CoreDb } from '../storage/db.js';
import { listServerPermissionDecisions } from './permission-decisions.js';
import { EMPTY_POLICY_DOCUMENT, validatePolicyDocument } from './statements.js';

/** Loaded bytes need their original human decision or an exact settled native restriction on that base. */
export function readAdmittedPolicyDocument(coreDb: CoreDb, input: unknown): PolicyDocumentV1 {
  const document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  if (!document.statements.some((statement) => statement.state !== 'inactive')) return document;
  let current = document;
  for (let depth = 0; depth <= SECURITY_CONTAINMENT_LIMITS.currentServer; depth++) {
    if (!current.statements.some((statement) => statement.state !== 'inactive')) return document;
    const revision = policyDigest(current);
    if (
      listServerPermissionDecisions(coreDb, { kind: 'policy-write', policyRevision: revision })
        .length > 0
    )
      return document;
    // Peel only a native-verified exact single restriction, never an unproved changed grant.
    const quarantines = current.statements.filter(
      (statement) =>
        statement.kind === 'permission' &&
        statement.state === 'active' &&
        statement.effect === 'prohibit' &&
        statement.lifetime.anchor.kind === 'quarantine'
    );
    if (quarantines.length > SECURITY_CONTAINMENT_LIMITS.currentServer) break;
    let previous: PolicyDocumentV1 | null = null;
    for (const quarantine of quarantines) {
      let original: ReturnType<typeof readExecutionJournalInvocation>;
      try {
        original = readExecutionJournalInvocation(coreDb, {
          execution: { owner: { kind: 'server' }, executionId: quarantine.id },
          stepId: 'quarantine',
        });
      } catch {
        continue;
      }
      const before = {
        schemaVersion: 1 as const,
        statements: current.statements.filter((statement) => statement.id !== quarantine.id),
      };
      if (
        original.state !== 'completed' ||
        original.control.definitionVersion !== 'containment' ||
        original.control.kind !== 'fence' ||
        original.carriage.operation !== 'policy.write' ||
        original.control.workId !== quarantine.lifetime.anchor.id ||
        !original.control.outputRefs.includes(`policy:${revision}`) ||
        !original.control.outputRefs.includes(`quarantine:${quarantine.id}`) ||
        !original.control.authorityRefs.includes(policyDigest(before)) ||
        !original.control.permittingDecisionRef ||
        listServerPermissionDecisions(coreDb, {
          kind: 'containment',
          decisionId: original.control.permittingDecisionRef,
        }).length === 0
      )
        continue;
      previous = before;
      break;
    }
    if (!previous) break;
    current = previous;
  }
  throw new Error('Loaded Policy revision has no admitted native Policy change.');
}
