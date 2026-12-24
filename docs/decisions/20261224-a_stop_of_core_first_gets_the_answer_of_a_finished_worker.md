---
status: Accepted
id: a_stop_of_core_first_gets_the_answer_of_a_finished_worker
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "SUPERVISOR 2026-12-24 04:38Z and its follow-up: an ordinary stop of Core first finishes or hands over the pending ends of Turns, within a bound. The independent review of f1c004b8d asked that this covers an answer that a Host still sends, and that a broken database is not reported as a short wait."
discussion: "Review of f1c004b8d by c5d9253c, findings A1, B1 and B2."
supersedes: none
---

# A stop of Core first gets the answer of a finished Worker

## Question

`20261224-the_answer_of_a_worker_waits_for_the_storage.md` stores the answers that Core already has when it stops. Two cases stayed open. A Worker reported its end and Core asked its Host for the answer, but the stop cancelled that transfer. And the storage refused an ending because the file of its database was gone or replaced, and Core told the operator that it only had to wait. What does Core do in them?

## Options

- Leave the answer in the Sandbox for the next Core. Rejected. A later Core does not collect it.
- Let every running Worker finish before a stop. Rejected. A Worker can work for hours, and a container runtime ends Core after 10 s.
- Drop an answer whose database is broken. Rejected. The operator can put the file back while Core runs, and only this process has the answer.
- Give a Worker that reported its end a bounded time to deliver, and report a broken database for itself. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. `docs/core/fault-tolerance.md` A-FLT-1 and A-FLT-84.

## Choice

- After the final report of a Worker, a stop of Core cancels the collection of its results only 4 s after the stop of Execution began. The end of its Turn is stored within the 6 s that this stop has. A Worker that did not report is not waited for.
- Core takes no new connection of a person or a tool from the start of the stop. The listener for Hosts closes after Execution stopped.
- When the file of a database is gone or is not the one that the storage opened, the ending of the Turn stays in memory and Core continues to try it. The storage readiness then names the Workspace with `storage.turn_results_refused` and says that the original file has to come back. `storage.turn_results_waiting` stays for a storage that is only busy, full, frozen or without an answer.
- The 60 s for the transcript also bound each storage call in them, and no attempt begins after the time or the wait is over.

## Premises

1. After its final report a Worker changes its answer no more, and its Host can send it at once.
2. A stop of Core as a whole has 9 s, below the 10 s of a container runtime.

## Effects

- The readiness reason `storage.turn_results_refused` is new. No stored format and no operation changes.
- A Host that does not deliver within the bound leaves the outcome of the Turn unknown, as before.

## Reasoning

The time between the report of a Worker and the stored answer is short, and it is the only time in which an ordinary stop can lose finished work. A small bounded wait there costs less than a repeated Task.
