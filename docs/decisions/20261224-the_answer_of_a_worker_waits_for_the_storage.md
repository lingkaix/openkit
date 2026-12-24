---
status: Accepted
id: the_answer_of_a_worker_waits_for_the_storage
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "SUPERVISOR 2026-12-24 04:38Z and its follow-up: the loss of a Worker result when a storage write is refused is a data-safety item and lands before the merge candidate. The wait is visible in the Turn and in health, and an ordinary stop stores what waits within a bound."
discussion: "CI run 51503679771 showed one refused write (`ControlStoreBusyError`). Reading the path showed that the end of a Worker Turn was stored in one attempt."
supersedes: none
---

# The answer of a Worker waits for the storage

## Question

Core reads what a Worker said after the Worker ended, and stores it with the end of the Turn. It made one attempt. When the storage refused that write, the Turn stayed running until a restart and then ended with an unknown outcome and without the answer. What does Core do when the storage refuses?

## Options

- Tell the caller. Rejected. Nobody calls: the Worker is gone.
- Keep the Sandbox until the end of the Turn is stored. Rejected. It holds a place of the Host for a fault of the Core storage, and the Turn still needs a repeated write.
- Write the answer into a second place first. Rejected here. The same storage refuses it, and the record of an ended Worker belongs to the unit that recovers a lost Core.
- Repeat the exact write until the storage takes it, and say so meanwhile. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. `docs/core/fault-tolerance.md` A-FLT-1 and A-FLT-84.

## Choice

- Core repeats the end of a Turn while the storage is busy, full, frozen or without an answer, with growing pauses of at most 5 s. A refusal of the content is not repeated. The write is the exact original one, so a lost answer stores nothing twice.
- Core repeats the write of the transcript in the same way for at most 60 s. After that the record of the Turn says that the files were not kept.
- Meanwhile `turn.read` has `resultStorage` with the state `waiting` and the time when the Worker ended, the message target of the Thread gives the same reason, and the storage readiness is degraded with `storage.turn_results_waiting`.
- An ordinary stop of Core first stores what a Worker already said, and waits at most 6 s for the storage. The deadline of the complete stop is 9 s, below the 10 s of a container runtime.

## Premises

1. The end of a Turn has one original key, and its exact repeat writes nothing.
2. A Turn whose result waits still runs for its Thread, so the Thread takes no other work, and one result is kept for each such Turn.

## Effects

- `turn.read` has the optional field `resultStorage`. No stored format changes.
- When Core is killed before the write, the outcome of the Turn is still unknown. The answer is then only in the restricted transcript or in the Sandbox.

## Reasoning

The refusal says something about the storage at one moment and nothing about the answer. The process that has the only copy is the one that can wait.
