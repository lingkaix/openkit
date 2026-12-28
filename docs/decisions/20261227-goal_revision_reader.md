---
status: Accepted
id: goal_revision_reader
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227 and ENG-FORMAT-GRANT-020-1224
ruling: "Goal MVP protected input revision ruling, 2026-12-27 16:48 UTC"
discussion: "Goal revision history and access review, 2026-12-27"
supersedes: none
---

# Read a card's earlier inputs without publishing its change history

## Question

How can a reader inspect an earlier revision from a shared change Item?

## Options

- List retained changes after removing closed references. Rejected: the change boundaries alone reveal activity on hidden inputs.
- Resolve the requested revision first and apply the current audience to that one set. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15. [Work Model](../core/work-model.md) A-WRK-18.

## Choice

One optional selector on the existing Goal read identifies a card and its revision. The corresponding view contains only inputs that the caller can still read. A revision with no visible inputs and one with no inputs have the same answer.

## Premises

1. The shared audit identifies the affected card revision.
2. The card owner retains each superseded input set through its last applicable revision.

## Effects

- `packages/protocol/src/models/goal-records.ts`: `GoalViewSchema.inputsAtRevision`.
- `packages/app-api-schemas/src/goal.ts`: `goal.read.inputAt`.

## Reasoning

The order of selection and authorization prevents a closed revision from falling back to a readable predecessor.
