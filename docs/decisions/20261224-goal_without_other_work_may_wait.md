---
status: Accepted
id: goal_without_other_work_may_wait
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23 22:06Z: a Goal without a Worker Turn that runs or waits may always wait with one; decide it where the Task is stored, so that two calls of one Coordinator do not both get the exception"
discussion: "A finding of a7ef53db on 146799221, and the review of 24f048638 by c5d9253c"
supersedes: none
---

# A Goal without other work may wait with one Task also when the queue is full

## Question

At most 20 Turns wait for a Worker on the whole server, and Core refuses the next one with `scheduler_queue_full`. A person who reads the refusal asks again later. The Coordinator of a Goal does not: only the end of a Turn of its own Workers, or a change of the Goal, asks it again. So a Goal whose only Task was refused stands still until a person writes, also when the queue is empty long since. Who asks for the refused Task again?

## Options

- Ask the Coordinator again when a place in the queue becomes free. Rejected. It needs a record of who was refused and a new reason to wake a Goal, and each wake costs a model request that can be refused again.
- Ask every open Goal again after a fixed time. Rejected for the same cost, and because nothing says which time is right.
- Let every Task of a Goal wait without a bound. Rejected. One Coordinator could then fill the queue, which the bound prevents.
- Let a Goal wait with one Task when it has no other Worker Turn that runs or waits. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P15. The bound protects the server from work without a limit; a hold needs an exit (Fault Tolerance, "Every hold has an exit").

## Choice

- The write that stores the Task decides. When 20 Turns wait and another Task of the same Goal has a Worker Turn that runs or waits, Core stores nothing and answers `scheduler_queue_full`. When there is no such Turn, Core stores the Task and it waits.
- Two Tasks of one Turn of the Coordinator are two writes, so the second one sees the first and is refused. The end of the first one asks the Coordinator again.
- Everything else about the bound stays: a Task of a person, scheduled work, and the order in which the Turns get their places.

## Premises

1. The number of Turns beyond the bound is at most one for each open Goal, and a person approved the Plan of each of them.

## Effects

- `legacy:docs/specs/20260703-durable_scheduler_design.md`, line 53, "Product acceptance, fixed queue bound `20`, and FIFO order", and the bound that line 177 verifies: the refusal of a full queue does not apply to the Task of a Goal without other work. The number 20, the refusal without a later hidden execution, and the order stay.
- `apps/nanocore/src/runtime/goal-task-operations.ts` decides; `apps/nanocore/src/runtime/turn-admission.ts` hands the decision over; `apps/nanocore/src/runtime/README.md` says the exception beside the bound.
- No change of a retained format.
- `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` owns the behavior: "gives one Task although the queue of the server is full, and the next one when that Task has ended".

## Reasoning

The exception goes to exactly the work that nobody would ask for again. It needs no new record and no new reason to wake a Goal, because the end of the one Task is a reason that Core already has.
