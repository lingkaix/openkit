---
status: Accepted
id: goal_grant_consumed_with_decision
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-7de2cf024 A3 and review2-primary-cb8a8fb36 A1"
discussion: "CLEAN-BASE-1222 brief, Goal lane"
supersedes: none
---

# The Goal owner consumes a Plan or completion grant in the write that stores the decision

## Question

When a person approves a Plan or accepts a result, does the Goal change at once, or only when a later Turn of the Coordinator calls the operation again with the grant?

## Options

- Record the grant, deliver it to the Coordinator, and change the Goal when the Coordinator repeats its call. This is the archived design of the Goal specification of 2026-10-02. Rejected: the effect of a human decision would then depend on a model that has to run, be available and make the right call. A person who accepted a result would see a Goal that is still open. It also needs a state for a grant that nobody has used yet, with its own invalidation, restart and conflict rules.
- Consume the grant in the transaction that stores the decision. Chosen. The Goal, its Plan versions and its requests are in one database, so the owner evaluates the request again, claims it and applies it in one write.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15.

## Choice

The Goal owner consumes the grant inside the decision. It evaluates the current authority of the person, the state of the Goal, the exact Plan bytes or the exact candidate, and the evidence. If one of them no longer holds, the decision is refused, the request stays open and nothing is granted. If all hold, the grant, its claim, its `approved-executed` disposition and the change of the Goal are one write.

An unconsumed grant of a Goal request therefore does not exist, and a cancellation comes either before the decision, where it ends the request, or after it, where the Goal is already changed or ended. The Coordinator still learns about an approved Plan, because the change wakes it. An accepted result stops the Coordinator, also when a person decides through `approval.respond`.

This applies only to requests whose whole effect is in the database of the Goal. An approval whose effect belongs to another owner or leaves Core still waits for that owner.

## Premises

1. A Goal, its Plan versions and its Pending Requests share one Workspace database and one transaction.
2. The result of a Goal request has no effect outside that database. Policy publication of a Goal domain is a separate later step that reads the stored decision.

## Effects

- Successor owner: the contract test `apps/nanocore/src/runtime/goal-grant-boundary.contract.test.ts`, which names `A-PRT-59`. For the approval of a Plan and for the acceptance of a result it fixes that the grant, its claim, its `approved-executed` disposition and the change of the Goal appear together and survive a crash, that a cancellation before the decision leaves no grant, and that a decision that fails its evaluation leaves the request open and unclaimed.
- `docs/core/protocol.md` `A-PRT-59` is unchanged. The grant is consumed through the same boundary of evaluation and claim; the time between grant and consumption is zero.
- Archived Goal specification of 2026-10-02: the contract test replaces the clauses that name the Coordinator Turn as the delivery opportunity of a Plan or completion grant, and those about a granted but unconsumed grant of a cancelled Goal. The clauses about who may decide, exact candidates, current evidence and one native transaction still bind.
- Archived Pending Requests specification of 2026-09-30: for these two intents only, the contract test replaces the rule that a command-intent grant is recorded with its claim `unclaimed` for a later consumption, the preparation between that record and the claim, and the Coordinator Turn that receives the grant as its input. For every other command intent, and for each effect that another owner or a system outside Core has, those clauses still bind.

## Reasoning

A human decision is final when it is stored. The shortest design that keeps this promise has no second actor between the decision and its effect.
