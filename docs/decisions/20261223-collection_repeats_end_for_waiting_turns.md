---
status: Accepted
id: collection_repeats_end_for_waiting_turns
date: "2026-12-23"
level: L2
decider: Engineer
ruling: "ENG-SANDBOX-TURN-LEVEL-1223, 12-23 07:28Z; text and details by CLEAN-BASE-1222 primary 6fea68ab, 12-23 10:50Z"
discussion: "review2-bk-opus-68d70840b, findings A1, A2 and B1"
supersedes: turn_and_sandbox_end_separately (only the bound of a repeated collection, which counted from the first try of each Core process and did not look at waiting Turns, and the statement that the directory is all that a reader needs to hold)
---

# The repeats of a collection end when another Turn waits

## Question

The Host reads the files of a Worker only while the Sandbox of that Worker is there. While Core repeats a failed collection, the Sandbox therefore keeps its capacity, although its Turn has ended. How long may the repeats keep it, and what do they keep it from?

## Options

- Repeat for the whole bound. Rejected. A Turn of another Thread waits for up to five minutes for a collection that saves somebody one more Task.
- Do not repeat at all. Rejected. When nobody waits, a repeat costs nothing and brings the files without another Task.
- Let the Host read the storage of a Thread without a Sandbox. Not chosen now. It changes the states of the storage on the Host and the order of release. This is an open question, to be settled together with more than one Sandbox for each Host.
- Repeat inside one bound, and end the repeats when another Turn waits for the capacity that this Sandbox holds. Chosen.

## Criteria

Engineering Doctrine D-P8, D-P13 and D-P15. Core anchors A-FLT-50 and A-STO-44.

## Choice

The section [Turn Closeout And Sandbox Release](../core/runtime-model.md#turn-closeout-and-sandbox-release) has the rules. This is how Core applies them.

- **One bound.** It is five minutes from the time when it was proved that the Worker is done: Core accepted its final status, or first asked for its files. Both times are stored already, so a restart of Core does not start the bound again. A Core that starts when the bound is over, or almost over, takes 30 seconds for a last try, because the files may never have been asked for.
- **Another Turn waits.** The next failure, or a try that is not due yet, ends the repeats. Core records the files as not collected and gives the Sandbox back.
- **The Host is away.** The bound does not start and does not end for a waiting Turn, because nobody can use the capacity of that Host then.
- **No answer to a request.** The Sandbox stays, because its reader needs it. The Host ends a read after five minutes. A stop of the Sandbox that waits behind a read that does not end expires on the Host after two minutes. The Host then ends its Epoch, and the Sandboxes end with it. Core takes the proof of the stop or of the new Epoch, records the files as not collected, and the waiting Turn starts. No person is needed.
- **The end of the Turn.** Files that were not collected, and a conversation that Core could not keep, fail only a Turn that would have completed. An interrupted Turn and a Turn whose Worker failed keep their own end, and its message also names what was not kept.
- **What the person reads.** The end of the Turn says that the changes are not in the Workspace yet and that the next Task of the Thread brings them.

## Premises

1. The files of a Worker are in the storage of its Thread, which stays when the Sandbox ends and when Core starts again.
2. The Host stops a Sandbox only after a running read of its files ended.
3. A Turn whose files were not collected has ended as failed before Core repeats the collection, so the end of the repeats changes no outcome.

## Effects

- `docs/core/runtime-model.md`, section "Turn Closeout And Sandbox Release": the second and the third paragraph.
- `apps/nanocore/src/runtime/worker-files-release.contract.test.ts`: owns the capacity for a waiting Turn, the bound across a restart, and the end of an interrupted or failed Turn whose files are refused.
- No stored value is new, and none changes its meaning.

## Reasoning

A hold must block only what lives on the held unit, and must have an owner, a bound and an end. The unit here is a Sandbox and not only a directory, because the Host proves the live Sandbox and its attached storage before it reads. The rule names the capacity that the Sandbox holds, not a number of Sandboxes, so it stays true when a Host has more than one.
