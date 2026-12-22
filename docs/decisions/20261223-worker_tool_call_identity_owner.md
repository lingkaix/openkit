---
status: Accepted
id: worker_tool_call_identity_owner
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-041817f49 A1"
discussion: "CLEAN-BASE-1222 brief, conversations lane"
supersedes: worker_tool_call_identity
---

# A contract test owns the identity of a Worker Tool call

## Question

Which owner fixes the exact name of a Tool call that a Worker makes, and which archived clause does it replace?

## Options

- Let the earlier decision record replace the archived clause by itself. Rejected. A decision record holds no rule of its own (P-13), and the test that it named compared outcomes, not ids.
- Return to the archived name. Rejected for the reason in the earlier record: a client that starts again reuses its numbers.
- State the exact name in a contract test that names the anchors. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P9 and D-P11. Core anchors A-PRT-104 and A-FLT-60.

## Choice

The design of the earlier record stands. Its section on effects is replaced by the one below.

## Premises

1. The call record, the pending requests and the permission decisions of a Workspace are in one database.
2. The Item and the request id of a call record are existing fields. No stored shape changes.

## Effects

- Successor owner: the contract test `apps/nanocore/src/runtime/worker-tool-call-identity.contract.test.ts`, which names `A-PRT-104` and `A-FLT-60`. It fixes the name from which the id is derived, with the type of the protocol number and the canonical digest of the Tool name and its arguments. It also fixes that a repeat of a call that has not ended has no effect and reports an unknown outcome.
- Archived Worker Agent Capability specification of 2026-07-03: for calls of the server `openkit-work` only, the contract test replaces the exact five-member name from which the call id is derived. The clauses on admission, attribution, uncertain work and accounting still bind, and so does the name for every other server.
- The id of a call that a person approved is unchanged. The same contract test fixes it.

## Reasoning

A rule needs one owner that fails when the rule is broken. The contract test compares the ids that a reader of the Workspace gets with the exact name.
