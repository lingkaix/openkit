import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { expect, it } from 'vitest';
import { comparePermissionDecisionRules } from './decision-rules.js';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';

const recorded = { id: 'recorded', digest: policyDigest({ id: 'recorded' }) };
const decision = {
  result: 'allow',
  contextSummary: {
    kernelTrace: { matchedAssociations: ['named:0'], matchedProhibitions: [] },
  },
  mediation: { invocations: [], consumedStatements: [recorded] },
} as unknown as StoredPermissionDecisionRecord;

it('does not claim that no statement took part when a gate also ran', () => {
  const final = (invocations: object[]) =>
    comparePermissionDecisionRules(
      {
        result: 'error',
        contextSummary: {
          kernelTrace: {
            matchedAssociations: ['assoc:workspace-active-member'],
            matchedProhibitions: [],
          },
        },
        mediation: { invocations, consumedStatements: [] },
      } as unknown as StoredPermissionDecisionRecord,
      null
    );
  expect(final([{ kind: 'decision', id: 'pd_gate' }])).toBeNull();
  // An observation has its Audit event and takes no part in the decision.
  expect(final([{ kind: 'audit', id: 'aud_observation' }])).toEqual([]);
});

it('says unknown only where a Policy that can be read later would give an answer', () => {
  expect(comparePermissionDecisionRules(decision, null)).toEqual([
    { statementId: 'named', role: 'decided', state: 'not_comparable' },
    { statementId: 'recorded', role: 'consumed', state: 'unknown' },
  ]);
  const present = { statements: [{ id: 'recorded' }] } as unknown as PolicyDocumentV1;
  expect(comparePermissionDecisionRules(decision, present)).toContainEqual({
    statementId: 'recorded',
    role: 'consumed',
    state: 'same',
  });
});
