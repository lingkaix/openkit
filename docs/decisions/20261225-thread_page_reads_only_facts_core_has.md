---
status: Accepted
id: thread_page_reads_only_facts_core_has
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 primary 922239df
ruling: "queuePosition and runtimeActivity leave thread.dashboard, and reportedActivity leaves thread.timeline. The present Core gives no value for them."
discussion: "Gap row parity-later-55. The Execution owner 6fea68ab agreed for the place in the queue."
supersedes: none
---

# The Thread page reads only facts that Core has

## Question

The answers of `thread.dashboard` and `thread.timeline` had members for which the present Core gives no value: the place of a waiting Turn in a queue, and the activity that a Worker reports about its own child agents. Release 0.2.0-rc.4 gave both; the rebuilt Core does not. In the full view the Web said for every run that this activity is unavailable. Should Core fill them, or should they go?

## Options

- Take the place from the list of `scheduler.list`. Rejected. That list holds only the occurrences of Automations, so the place would be missing for each Task that a person starts.
- Take the place from the queue of Execution. Rejected. The number would count Turns of other Workspaces, and it promises an order that a cancelled Turn changes.
- Record Worker activity and fill the members. Rejected. No present need asks for it, and `docs/core/runtime-model.md` keeps the activity of child agents private to the runtime.
- Remove the members, the text in the Web and the tests of both. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P6; `docs/core/contract-evolution.md` `A-EVO-29`.

## Choice

`now.queuePosition`, `runtimeActivity` and `coverage.runtimeActivity` leave the answer of `thread.dashboard`. `reportedActivity` leaves a run of `thread.timeline`. A waiting Turn still says that it waits. When the state of a Thread cannot be read, the page says so and offers a retry.

## Premises

1. No code of `apps/nanocore` gives one of these members a value now, other than null, a missing member or `unavailable`. In release 0.2.0-rc.4 the place came from the stored scheduler entries and the activity from the first 128 observations of a Worker.
2. No stored record holds one of them, so no migration is needed.
3. The storage cutover release is not tagged, so a settled operation may change in place.

## Effects

- `thread.dashboard`: a new semantic digest in `scripts/operation-stability.json`, and one entry in the list of breaking operation changes.
- `thread.timeline`: the optional member `reportedActivity` is gone. This operation is release-coupled and has no recorded digest.
- `queuePosition` of `scheduler.list` stays. It orders the occurrences of Automations.

## Reasoning

A member that is always empty makes a person read a line that says nothing and makes an agent build on a fact that does not exist.
