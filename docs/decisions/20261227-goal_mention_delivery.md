---
status: Accepted
id: goal_mention_delivery
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD under ENG-GOAL-MVP-1227
ruling: "Goal MVP design confirmation points 6, 12 and 30, sender and visible entry ruling 2026-12-27 18:46 UTC"
discussion: "Goal board source review finding 5 and LINE-M operation review, 2026-12-27"
supersedes: none
---

# Show the sender the outcome of a role mention

## Question

How can a sender tell who received a mention after a handoff without disclosing protected work?

## Options

- Looking up the current holder would misattribute deliveries after a handoff.
- A second receipt on the entry could diverge from the receiving Turn.
- A fixed history limit could hide an old mention that still waits.

## Criteria

Engineering Doctrine D-P5, D-P8 and D-P15. The sender needs the actual outcome and the receiving Thread keeps its current access boundary.

## Choice

The board joins readable entries by their existing occurrence IDs to the receipts that record consumption. The sender of an Agent entry is represented by its responsible person. Missing proof of delivery or vacancy yields an unknown state. The sender can still see a proved delivery after losing access to the recipient's Thread, with the recipient identity withheld.

## Premises

1. A role can change hands between a mention and delivery.
2. The board already reads the entries visible to this reader.
3. A person addressed on the feed has no agent delivery occurrence.

## Effects

- `packages/protocol/src/models/goal-records.ts` adds the optional `GoalViewSchema.mentionDeliveries` projection to Goal responses.
- `packages/protocol/src/models/item.ts` shares the existing role variants of `GoalMentionTargetSchema` with the projection.
- `scripts/operation-stability.json` records the settled output changes to `goal.create`, `goal.completion.accept` and `goal.read`.
- `apps/nanocore/src/contract/a-goal-shows-mention-delivery.test.ts` checks waiting, restart, duplicate targets, consumption, and sender and recipient access.

## Reasoning

A single lookup covers the distinct occurrences already selected for the sender. It leaves the delivery evidence and the original entry intact.
