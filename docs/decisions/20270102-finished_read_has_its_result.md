---
status: Accepted
id: finished_read_has_its_result
date: "2027-01-02"
level: L1
decider: C-BUILD-OPUS with Q-TEST-OPUS
ruling: "SUPERVISOR, 2027-01-02, unit recovery-read-time-not-refusal-0102"
discussion: "Finding from the repeated NanoCore test runs of 2027-01-02, on a start that stopped after a slow database read"
supersedes: "restore_evidence_and_publication, the slow read as a storage refusal of its own in the sentence on nc6-refusal-diagnostics.contract.test.ts only"
---

# A database read that finished keeps its result, however long it took

## Question

What may Core conclude when a read of one of its databases finished with a result, but took longer than expected?

## Options

- Keep the limit of 250 ms that Core measured after each read, and answer a slower read as a busy database.
- Keep the limit and make it larger, or leave it out only while Core starts. Any fixed value refuses a correct result on a disk that is slow enough, and a caller after the start gains nothing from the refusal.
- Remove the limit for every read.

## Criteria

Engineering Doctrine D-P4, D-P8 and D-P15, with A-FLT-64. Only evidence about the stored data, or a condition that still holds, may lead to a refusal.

## Choice

The last option. A read that finished returns its result. The limits that prevent something stay: the wait for a lock, the deadline of the caller before the read starts, and the limits on the size and age of the write-ahead log, which refuse a write before it starts.

## Premises

A read runs to its end in one synchronous call on the thread that owns the database. A limit that Core measures after that call cannot shorten it, free the thread or protect a later request. The duration grows with the data and with the load of the machine.

## Effects

`apps/nanocore/src/storage/control-store.ts` no longer measures a read, and `ControlStoreBudget` and the closed set of refusal conditions lose their members for it. A refusal diagnostic can therefore no longer name a slow read. `apps/nanocore/src/storage/database-admission-at-start.contract.test.ts` shows that Core starts and answers when its reads are slow. No stored format changes.

## Reasoning

The limit discarded work that was already done and told the caller to do it again. During the start it ended the whole start, although every database was healthy. The decision boot_check_waits_and_locks removed the same kind of limit from the checks at the start; this decision applies its reason to every read.
