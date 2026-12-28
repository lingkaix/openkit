---
status: Accepted
id: goal_entry_provenance
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227 and ENG-FORMAT-GRANT-020-1224
ruling: "Goal MVP design confirmation, points 6, 25 and 28; author and protected input revision ruling, 2026-12-27 16:48 UTC"
discussion: "Goal board history and independent format review, 2026-12-27"
supersedes: none
---

# Keep the author of a Goal entry and the inputs of a card revision

## Question

How can a later recipient identify the sender, and how can a reader reconstruct the inputs of an earlier revision without granting access to the rest of the Goal audience?

## Options

- Infer the author from the hosting Turn. Rejected: a person can write during a Worker Turn.
- Put one placeholder per inaccessible input into a shared Item. Rejected: it reveals the number of inputs and loses the evidence.
- Keep the authenticated author on the entry and resolve a revision's inputs from its card. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. [Work Model](../core/work-model.md) A-WRK-9, A-WRK-15 and A-WRK-18.

## Choice

Core supplies the author of each known entry. A waiting mention identifies that author even after a handoff. A mention of a person is visible in the entry and makes no delivery claim. The shared board audit keeps the operation and card revision references without any input list. The card retains the exact inputs at each change of inputs. Core resolves the revision before checking the present reader and destination, as it does for the original message and its file keeper.

## Premises

1. An entry and its host Turn need not have the same author.
2. A change in the audience does not alter the history of the card.
3. The Goal format is under the pre-release review authorized by ENG-FORMAT-GRANT-020-1224.

## Effects

- `packages/protocol/src/models/item.ts`: `GoalEntryPayloadSchema.author` identifies the author, `GoalEntryCommandSchema` omits it, and `GoalBoardChangeAuditSchema.operations` uses closed variants without input references.
- `apps/nanocore/src/goals/goal-retained-v1.ts`: `StoredGoalCardV1Schema.inputRevisions` retains the input changes by card revision.

## Reasoning

The Task is not the sender. The shared change history is not the owner of private inputs. Each reference can be resolved without copying content or storing a second unrestricted history.
