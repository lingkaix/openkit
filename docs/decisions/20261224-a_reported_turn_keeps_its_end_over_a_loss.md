---
status: Accepted
id: a_reported_turn_keeps_its_end_over_a_loss
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "ENG-SPRINT-PRIMARY-1224: the primary decides inside sprint rc7-S1. The list of invariants (version 2) was checked by a7ef53db before the build."
supersedes: none
discussion: "Sprint rc7-S1, recovery after a loss"
---

# A Turn keeps the end that its Worker reported, also over a loss of Core

## Question

A Worker can report its end, and Core can be lost before it has the answer, the files or the end of the Turn. Until now the next Core ended such a Turn as interrupted with an unknown outcome, although the report was stored. How does the Turn end, and what can still change that end?

## Options

- Keep the unknown outcome and tell the person to look at the files. Rejected. The outcome is known, so the statement is untrue, and the work is often done again.
- Run the Worker again. Rejected. An effect outside OpenKit could happen twice (`A-FLT-57`).
- Fail a completed Turn whose native conversation was not stored, as before this change. Rejected. The session of the Harness ends with the old Core, so no Turn of such an Agent could complete after a loss, although its answer and its files are here.
- Use the stored report, get what is missing from where it still is, and say what is gone. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. `docs/core/fault-tolerance.md`: `A-FLT-41`, `A-FLT-47`, `A-FLT-57`, `A-FLT-60`, `A-FLT-77`, `A-FLT-87`. `docs/core/vault.md`: `A-VLT-6`.

## Choice

- One function gives the end of a Turn from the facts, for the Core that started the Worker and for a later one.
- A stored decision to stop comes first. A person who stopped a Turn sees it as stopped, also when its answer is missing.
- A completed Turn needs its answer and its files. When one of them is gone, the Turn fails and says which.
- A native conversation that could not be stored does not change the end. The next Task of the Thread then starts a new conversation from the records of Core.
- An answer that comes after the loss passes the same search for the credentials of its Worker. When Core cannot make that search any more, it withholds the answer, and the Turn says so.
- The Turn waits for its answer no longer than for its files, and not after its Host was given up. A stop ends the wait at once.

## Premises

1. Core stores the final report, the event digests and the digests of the credentials that it made before it is lost. Stored formats do not change.
2. A report that reaches Core for the first time after Core ended the attempt is evidence only. That Turn keeps its unknown outcome.

## Effects

- `apps/nanocore/src/runtime/worker-turn-end.ts` owns the end of a reported Turn, and `apps/nanocore/src/runtime/reported-turns.ts` the wait after a start of Core.
- `apps/nanocore/src/turn-error-presentation.ts` has the new code `worker_answer_unavailable`.
- No stored format, anchor or contract table changes.

## Reasoning

The same facts must give the same end, whoever reads them. The report is a fact that Core accepted; what a loss can take is only the material around it, and the person needs to know which part of it is gone.
