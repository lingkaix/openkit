---
status: Accepted
id: waiting_task_keeps_its_basis
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23 20:54Z: before each start one question, whether the basis of the Task is still the approved Plan and the current intent of the Goal; not equal means no start, with a reason for the Coordinator"
discussion: "Review of 3d2f33227 by c5d9253c, finding A1"
supersedes: none
---

# A Task that waits starts only while its Plan and its intent are current

## Question

[The work of a Goal starts only under its Plan](20261224-goal_work_starts_under_its_plan.md) asks before each start whether the approved Plan of today gives the work. It does not ask whether that is the Plan under which the Coordinator gave the work, and it does not look at the intent. A person can approve another Plan or change the intent while a Task waits for a Host. The new Plan can give the same card and the same Tools, and then a Worker started with a message that was written for the old Plan or the old intent. What does Core compare?

## Options

- Judge the message of the Task against the new Plan and the new intent. Rejected. Core cannot decide whether words still serve an intent. The Coordinator can.
- End the approved Plan when the intent changes. Rejected. It would change what an edit of the intent means for the person, and it is not needed to stop old work.
- Stop a Worker that already works. Rejected. No accepted text says so, and the person can stop it.
- Refuse also after a later edit of the card. Rejected. The Plan names the revision of each card that it gives, and it does not end when the card is edited. The Plan comparison already covers a new Plan for the edited card.
- Compare what the Task was given under with what is current, and refuse the start when it differs. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. Core anchors A-POL-85 and A-POL-91.

## Choice

- The stored link of a Task names the Plan version and the intent revision under which its newest message was given. Before each start of work that the Coordinator gave, Core compares both with the Goal. When one differs, the Turn ends as failed with `goal_task_not_allowed`, and the message says which one changed and that the Coordinator must read the Goal and give the work again.
- The Coordinator then wakes as after any other end. New work for the same card gets the current Plan and the current intent.
- A Worker that already works goes on. A Turn that a person starts in the Task Thread does not depend on this.

## Premises

1. A link without an intent revision comes from an older release. Core does not know the intent of that work, so it compares only the Plan.

## Effects

- `apps/nanocore/src/runtime/goal-task-operations.ts` tells what changed; `apps/nanocore/src/runtime/launch-permission.ts` refuses the start.
- No change of a retained format.
- `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` owns the behavior, with one case for each change.

## Reasoning

A refusal before the start costs nothing, and the Coordinator is the one who can say whether the work still makes sense. The comparison needs only two values that are already stored, so nothing about the Goal has to be derived again.
