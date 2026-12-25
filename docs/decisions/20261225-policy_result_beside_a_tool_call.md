---
status: Accepted
id: policy_result_beside_a_tool_call
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 primary 922239df
ruling: "The Thread page shows the Policy result of a Tool call, read by the identity of the call. When the record and the end of the call disagree, it shows nothing."
discussion: "Gap row parity-later-55. The rebuilt timeline had the member and never gave it a value."
supersedes: none
---

# The Thread page shows what Policy decided about a Tool call

## Question

A run of `thread.timeline` has a place for the Policy result of a Tool call. The rebuilt Core gave it no value. When may the page say that Policy allowed or refused a call?

## Options

- Search the stored decisions of the Workspace for those that name the call. Rejected. The search grows with the Workspace.
- Store the result on the Item. Rejected. It would be a second home of the fact and a change of a stored format.
- Read the one decision whose identity follows from the call. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P13.

## Choice

The Item of a call names the call, and the ID of its first decision is derived from the call. The timeline asks the Policy owner for that decision. It says `allowed` beside a call that completed, and `denied` beside a declined one. In every other case it says nothing. Only a reader of the audit records gets the result.

A call that waits for a person has no Item of its own; its request shows it. A call that a person approved is shown as the outcome of that request, which names who decided, and has no Policy result beside it.

A call that a required gate checked shows nothing either. The gate stores its own decision, and Core then writes no first decision for the call.

## Premises

1. Policy can stop a call that it let start. That later decision has an ID that nobody can derive, and the call ends as failed. So a failed call says nothing about Policy.
2. The Tools of OpenKit itself show what they made instead of a call.

## Effects

- `TimelinePolicyBadgeSchema`: `outcome` is `allowed` or `denied`. The outcome `waiting-approval`, which release 0.2.0-rc.4 gave, is gone, because a call that waits has no Item. `connectionRef` is gone; rc.4 always gave null, and the Item already names its server.
- `thread.timeline` is release-coupled and has no recorded digest.
- `thread.dashboard` holds the same Item shape for its plan: a new semantic digest in `scripts/operation-stability.json`, and one entry in the list of breaking operation changes.

## Reasoning

A page that says "allowed" beside a call that was stopped is worse than a page that says nothing.
