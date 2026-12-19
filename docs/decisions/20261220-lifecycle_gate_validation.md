---
status: Accepted
id: lifecycle_gate_validation
date: "2026-12-20"
level: L1
decider: Issue triage program owner
ruling: ISSUE-BURN-1220-P2 under ENG-UNIFY-1211
discussion: "https://github.com/lingkaix/openkit/issues/1086"
supersedes: none
---

# Check lifecycle writers and version evidence

## Question

Which invalid calls can the lifecycle checker reject using the facts available at a writer?

## Options

Checking only complete transition tuples missed the wrong writer for Volume attachment and an unknown edge with a computed state. Rejecting every unresolved input would also reject legitimate state and generation reads from the current transaction. Converting arbitrary generation values to text admitted matching booleans.

## Criteria

Engineering doctrine D-P6, D-P11 and D-P13 favor the existing writer assignments, checks with observable inputs and evidence from the deciding path.

## Choice

The source check compares known writers and edge identifiers against the [registered objects and transitions](../../packages/protocol/src/lifecycle-contract.ts). A later spread can replace an earlier field. The runtime gates check supplied values against the existing version evidence types. The regression follows the isolated source checks in [the state write tests](../../tests/state-write-check.test.mjs) with the Volume reservation writer and its native caller.

## Premises

PM2 in the [lifecycle contract](../core/lifecycle-contract.json) places the deciding write in one database. The writer can obtain its current revision or generation there.

## Effects

- `scripts/check-lifecycle-contract.mjs` checks the writer and registered edge in `measureLifecycleSource` even when the transition tuple is incomplete.
- `packages/protocol/src/lifecycle-commit.ts` rejects unknown version kinds and invalid generation values in `assertVersionEvidence` for both public gates.
- `tests/state-write-check.test.mjs` and `packages/protocol/src/contracts-port.test.ts` cover these refusals and valid controls.

## Reasoning

A known transition has one registered writer. The runtime check remains necessary when a caller supplies the transition or the transaction supplies its version.
