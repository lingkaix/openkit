---
status: Accepted
id: goal_result_evidence_digest
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, Goal completion slice"
discussion: "CLEAN-BASE-1222 brief, Goal lane"
supersedes: none
---

# Core captures the digest of Goal evidence

## Question

Who computes the digest of a record that a Goal Coordinator names as evidence in its result?

## Options

- Require the caller to send every digest. Rejected because a model cannot compute one, so it could only copy or invent it.
- Show a digest beside each record that the Coordinator reads. Rejected as the only source: every present and later read would have to carry it.
- Let the caller leave it out, and capture it in the write that raises the request. Chosen. A digest that the caller sends is still compared.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P13.

## Choice

The digest is optional in the input of the Coordinator. The stored request and the accepted disposition always hold it, and acceptance compares it again.

## Premises

1. The owner records of Items, Artifacts, capability calls and evidence bundles are in the database of the Goal, so one transaction reads them and raises the request.

## Effects

- `packages/app-api-schemas/src/goal.ts`: `goal.completion.accept.inputSchema.candidate.evidence[].digest` becomes optional.

## Reasoning

The digest exists to prove that the record a person accepted is the record that was named. Only the owner of the record can state it.
