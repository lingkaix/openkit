---
status: Accepted
id: goal_verdict_and_returns
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227 and ENG-FORMAT-GRANT-020-1224
ruling: "Goal MVP point 28, basis review disposition, 2026-12-27 17:06 UTC and allowance clarification at 17:13 UTC"
discussion: "Goal attempt basis review and stop after formal returns, 2026-12-27"
supersedes: none
---

# Derive acceptance and the return stop from their original decisions

## Question

What survives a wording change, a continuation, a missing result or a large completion offer?

## Options

- Copy acceptance to the card and work details to the handoff. Rejected: the graph and the board can disagree after an upstream change.
- Restart the count on a new requirement. Rejected: an agent can then lift the stop by editing the card.
- Keep verdicts and the person's ordered allowance changes, and compute selection from the current attempts. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. [Work Model](../core/work-model.md) A-WRK-9, A-WRK-16 and A-WRK-20.

## Choice

The verdict names the actual author and its Goal change revision. The latest human allowance change for the Goal or the card sets the count boundary. A card continuation by a person names the card; an ordinary board change does not release a stop. A handoff identifies its receiving Turn. A reviewer receives an exact delivery; an ordinary Worker cannot name one. Completion discloses every selected card. A result that cannot be read blocks its own use, not unrelated cards.

## Premises

1. The order of Goal changes is durable across restarts and independent of clock precision.
2. The existing History owner can verify a file-backed Item without copying its content.
3. The Goal format is under the pre-release review authorized by ENG-FORMAT-GRANT-020-1224.

## Effects

- `packages/protocol/src/models/item.ts`: `GoalHandoffPayloadSchema.turnId` alone links the handoff to the attempt. Core supplies `GoalEntryPayloadSchema` review `changeRevision`.
- `packages/protocol/src/models/goal-records.ts`: `GoalAcceptedDeliverySchema.acceptedBy` projects the verdict actor; `GoalCompletionCandidateSchema.acceptedCards` and `unresolvedWork` have no cardinality cut; `GoalBoardIssueSchema` and `GoalViewSchema.tasks[].turns[].deliveryUnreadable` distinguish unreadable evidence.
- `packages/app-api-schemas/src/goal.ts`: `goal.settings.update.continueCardId` identifies an explicit human continuation of a stopped card.
- `apps/nanocore/src/goals/goal-retained-v1.ts`: `StoredGoalV1Schema.returnAllowanceChanges` replaces the stored settings limit. `StoredGoalCardV1Schema` has no separate acceptance. `StoredGoalCompletionCandidateV1Schema` keeps the full lists.

## Reasoning

A change can restore permission to try again only when the person explicitly makes that choice. A verdict can prove acceptance only while its exact delivery and dependencies remain current. The same distinction between a historical decision and its present effect handles both cases.
