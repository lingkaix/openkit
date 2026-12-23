---
status: Accepted
id: worker_took_its_context
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, after a consultation with a clean context that agreed with the sealed judgment of the primary; ENG-CLEANROOM-ON-REJECT-1222"
discussion: "consultation consult-delivery-proof-1223, review2-primary-6cf593eaf finding A1"
supersedes: worker_context_delivery_proof, worker_records_agree
---

# A Turn names the Context Package of its Worker once that Worker started with it

## Question

Core named the package of a Turn when several records of it agreed. Core writes all of them before it asks the Worker to start. So a start that was refused, or that never left Core, still counted as a delivery, and each comparison of two records left another pair that nobody compared. Which one fact says what a Worker got to read, and which losses must a copy of a Workspace notice?

## Options

- Compare more records with each other. Rejected. Records that agree show that Core prepared a package, not that a Worker took it. A changed value in one row of an intact database is not a fault that happens.
- Record the delivery before the start and take it back when the start fails. Rejected. A crash in between leaves the wrong claim.
- Record the package after the Worker answered its start, and let nothing else make the claim. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15. `docs/core/storage.md` A-STO-30 and A-STO-95.

## Choice

`worker_turn_checkpoints.context_digest` names the Context Package, and Core writes it after the Worker answered its start with success. The record beside the package and the two records of Files say what was placed.

A Turn without that value counts when something came back from its Worker: the Turn completed, its transcript was collected, or a capability call names its environment package. This covers the Turns of earlier releases, whose checkpoint names the request of the Task in that place, and a crash right after the start. The record beside the package then names it.

`turn.read` and the check of a copy use the same rule. A copy needs the record, the index, each kept file and the search trace of a package that a Worker took, with their bytes. What was only placed is copied as it is and holds nothing back. A file that is lost later does not change what the Worker got, so `turn.read` still names the package and the backup is refused.

A refused start is a known outcome: the Turn ends as failed with `harness_turn_start_failed`.

## Premises

1. A Harness answers a start with success only after the native software of the Worker accepted the Turn.
2. No tagged release wrote a package digest into the checkpoint.

## Effects

- `docs/core/retained-format-register.json`: the family "Worker Context Packages and their delivery records".
- `turn.read`: `contextPackageDigest` is null for a Turn whose Worker never started.
- `apps/nanocore/src/storage/worker-records-agree.contract.test.ts`: owns these rules.

## Reasoning

Only the receiver can say that it received something. One value that is written at the right moment replaces the comparison of five records. The losses that a copy looks for are those of files, because they lie outside the database that commits all other records together.
