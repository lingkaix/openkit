---
status: Accepted
id: goal_attempt_basis
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227 and ENG-FORMAT-GRANT-020-1224
ruling: "Goal MVP design confirmation, point 28, 2026-12-27 16:20 UTC"
discussion: "Goal board result basis and independent format review, 2026-12-27"
supersedes: none
---

# Bind a Goal result to its producing Turn

## Question

Which start and inputs does a result represent when a Worker continues in the same Task or a dependency changes?

## Options

- Read the newest message on the Task and the current board. Rejected: continuation replaces the basis and progress may precede failure.
- Copy the results into handoffs. Rejected: an input is not a delivery, and the copy would need its own access and retention checks.
- Keep each start on the Task link, and resolve its result from the completed Turn. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. [Work Model](../core/work-model.md) A-WRK-9, A-WRK-15, A-WRK-16, A-WRK-18 and A-WRK-20.

## Choice

The Task link identifies each start by Turn, its predecessor on continuation, its work revision and the exact accepted delivery of each dependency. The result uses the same final answer and Artifact references as the Task projection. A review cites the Item and digest. Core derives the requirement and author, resolves one verdict per delivery and derives the completion list again at approval.

## Premises

1. A Task can have multiple Turns and share one card with other Tasks.
2. History already owns the Turn, its final answer and its Artifact versions.
3. The board format is still under the pre-release review authorized by ENG-FORMAT-GRANT-020-1224.

## Effects

- `packages/protocol/src/models/goal-records.ts` and `packages/protocol/src/retained.ts`: `GoalAttemptSchema` and the attempt and delivery projections of `GoalViewSchema.tasks[].turns[]`.
- `packages/protocol/src/models/item.ts`: `GoalHandoffPayloadSchema.turnId` replaces `resultRefs` and `openItems`; `GoalEntryCommandSchema` separates review input from `GoalEntryPayloadSchema` and formal verdicts require `deliveryDigest`.
- `packages/app-api-schemas/src/goal.ts`: `goal.entry.add` takes a command, and `goal.completion.accept` takes no caller-supplied list of accepted cards.
- `apps/nanocore/src/goals/goal-retained-v1.ts`: `StoredGoalCardTaskV1Schema` retains the attempts on each Task link.

## Reasoning

A dependency can change without changing any Artifact, including when the delivery is text alone. The delivery identity distinguishes those changes. Ordering the starts, not the arrivals, keeps a late observation from replacing the current result.
