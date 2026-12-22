---
status: Accepted
id: goal_grant_boundary_owner
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-cb8a8fb36 A1 and review2-primary-954a2a352 B1"
discussion: "CLEAN-BASE-1222 brief, Goal lane"
supersedes: goal_grant_consumed_with_decision
---

# A contract test owns the boundary of a consumed Goal grant

## Question

Which owner states that a Plan or completion grant is consumed in the write that stores the decision, and which archived clauses does that owner replace?

## Options

- Let the earlier decision record retire the archived clauses by itself. Rejected: a decision record holds no rule of its own (P-13), and it named only one of the two archived specifications.
- Change the text of `A-PRT-59`. Rejected: the anchor is general and still true. A change of an anchor is also a decision of the engineer.
- State the boundary in a contract test that names the anchor. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P9 and D-P11.

## Choice

The design of the earlier record stands: the Goal consumes the grant in the write that stores the decision. Its section on effects is replaced by the one below.

## Premises

1. A Goal, its Plan versions and its Pending Requests share one Workspace database and one transaction.
2. The result of a Goal request has no effect outside that database.

## Effects

- Successor owner: the contract test `apps/nanocore/src/runtime/goal-grant-boundary.contract.test.ts`, which names `A-PRT-59`. For the approval of a Plan and for the acceptance of a result it fixes that the grant, its claim, its `approved-executed` disposition and the change of the Goal appear together and survive a crash, that a cancellation before the decision leaves no grant, and that a decision that fails its evaluation leaves the request open and unclaimed.
- `docs/core/protocol.md` `A-PRT-59` is unchanged. The grant is consumed through the same boundary of evaluation and claim; the time between grant and consumption is zero.
- Archived Goal specification of 2026-10-02: the contract test replaces the clauses that name the Coordinator Turn as the delivery opportunity of a Plan or completion grant, and those about a granted but unconsumed grant of a cancelled Goal. The clauses about who may decide, exact candidates, current evidence and one native transaction still bind.
- Archived Pending Requests specification of 2026-09-30: for these two intents only, the contract test replaces the rule that a command-intent grant is recorded with its claim `unclaimed` for a later consumption, the preparation between that record and the claim, and the Coordinator Turn that receives the grant as its input. For every other command intent, and for each effect that another owner or a system outside Core has, those clauses still bind.

## Reasoning

A rule needs one owner that fails when the rule is broken. The contract test is that owner for these two intents.
