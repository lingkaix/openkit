---
status: Accepted
id: unavailable_worker_files
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, order of 12-23 on the files of a lost Worker"
discussion: "review2-n2-0e592f31f, findings A1 to A3 and B1; design-place-release-1222, section 2 step 5"
supersedes: none
---

# A Sandbox that ended before Core could collect its files is given back with a record that says so

## Question

Core is lost while a Worker runs, or the Worker stops answering. The Host ends the Sandbox and proves it, but nobody proved while the files were mounted that the Worker was done, so Core never collected them. The Sandbox then stayed held for good, together with its place on the Host and the storage of its Thread. What ends that hold?

## Options

- Keep the hold until an administrator decides. Rejected. Nothing remains that the administrator could collect from that Sandbox, and one lost Worker takes a place of the Host away for ever.
- Release the Sandbox on the proof of the stop alone. Rejected. Nobody could tell later that files are missing.
- Collect from the storage after the Sandbox ended. Rejected for now. The Host reads the files of a Worker only from a live Sandbox.
- Write one terminal record in the place of the receipt, then release. Chosen.

## Criteria

Engineering Doctrine D-P8, D-P13 and D-P15. Core anchor A-STO-44 and the paragraph on unavailable outputs in the runtime model.

## Choice

The Workspace gets a record with the outcome `unavailable` under the key of the collection, and an Audit event with the outcome `failed` in the same transaction. One storage operation decides all of it: the Turn is `interrupted`, the attempt has this lineage, Core never began to collect, and the Host proved the exact end of this Sandbox. Core then releases the Sandbox on the same path as after a collection. That release refuses the record when Core accepted a final status of this Worker, because such a Worker was done and its files must be collected.

A collection that began holds the Sandbox until Core has the files, whatever its outcome was. The directory stays in the storage of the Thread. The next Worker there works in it, and its collection compares with the last known files, so it also brings what the lost Worker left.

## Premises

1. Core asks the Host for the files of a Worker only after it proved that the Worker was done, so a stored request for them is itself that proof.
2. The end of a Sandbox does not change the storage that was mounted in it.

## Effects

- `docs/core/retained-format-register.json`: the family "Workspace synchronization and snapshot chain" gets the outcome `unavailable` and the rule that a record counts only with its Audit event; the family "Sandbox release handoffs" is new.
- `apps/nanocore/src/runtime/worker-files-release.contract.test.ts`: owns when a Sandbox is given back, and what is recorded.
- `apps/nanocore/src/runtime/stopped-work.contract.test.ts`: the held Sandbox of lost work ends by the proof of the Host.

## Reasoning

The hold protects files that can still be collected. After the proved end of the Sandbox there are none, so the hold protects nothing, and the honest state is a record that says what is missing. A Turn that failed before its Worker started has no such record: the runtime model allows it only for an interrupted Turn, so a Sandbox of that kind still waits for a person when its Host was away.
