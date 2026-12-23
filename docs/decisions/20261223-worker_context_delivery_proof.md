---
status: Accepted
id: worker_context_delivery_proof
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-354856087"
discussion: "review2-primary-354856087, findings A3, A4 and A5"
supersedes: none
---

# Core proves a delivered Context Package from the package itself, not from a checkpoint

## Question

A reader of a Turn sees the digest of the Context Package that its Worker got. The value came from the checkpoint of the Turn, so it stayed the same when a file of the package was gone. The record beside the package also named two records of Files that nobody wrote. What proves a delivery, and which records does it need?

## Options

- Keep the checkpoint as the proof. Rejected. It says what Core meant to deliver and nothing about what is still there.
- Take the two names out of the record. Rejected. The accepted contract joins the package with the place where the Worker had it, and a Material selection needs that place.
- Write the two records of Files, and read all parts again for each answer. Chosen.
- Write a backend handle and an evidence bundle with them, as an earlier version did. Rejected. The handle says that a release is pending, no code of Core changes it any more, and the Sandbox records of Execution own that fact. It would stay wrong for ever.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P13. `docs/core/knowledge.md` on what proves a delivery.

## Choice

After the Host has the files and the Turn is started, Files keeps the input snapshot and the materialization of the package in one transaction. Core then writes the record beside the package, and only then gives the Worker its message. A reader gets the digest while the record, the index, every kept file and both records of Files agree, and null otherwise.

Core records for each Material that waited and did not go to the Worker the first reason that applies, also when the rules of the Thread close it to the Agent. The Worker learns nothing of it.

A message that is more than a Worker can take ends the Turn with a reason that says so.

## Premises

1. The Host confirms each file by its length and digest before Core starts the Turn.
2. The Sandbox records of Execution own the release of the place of a Worker.

## Effects

- `legacy:docs/specs/20260703-worker_context_package.md`: its clauses on the input snapshot, the materialization, the exclusions of a Material and the verified digest of `turn.read` are built. The Worker Backend Session keeps its own handoff state; the reader does not ask it, because the record exists only after that state is complete.
- `docs/core/retained-format-register.json`: the family "Worker Context Packages and their delivery records" names which file holds which fact.
- `sync.backend-handle-list` gets no new entries. Its stored rows stay readable.
- `apps/nanocore/src/contract/kept-records-answer-the-same-after-a-crash.test.ts`: the work of a Worker compares its inputs and their places, and no longer a backend handle for each place.
- `apps/nanocore/src/runtime/worker-context.contract.test.ts`: owns the proof.

## Reasoning

A citation and a Knowledge proposal name this digest to say what a Worker knew. A digest that Core repeats without looking is worth nothing to a person who asks where an answer came from.
