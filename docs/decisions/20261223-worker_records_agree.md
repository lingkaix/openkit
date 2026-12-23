---
status: Accepted
id: worker_records_agree
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-365814da5 and review2-primary-68820fe2f"
discussion: "review2-primary-365814da5 findings A1 and A2, review2-primary-68820fe2f findings A1, A2 and B1"
supersedes: none
---

# A copy of a Workspace needs the records of what each Worker got, and they must agree

## Question

Several records tell what a Worker got to read: the environment package of its launch, the record beside the Context Package, the checkpoint of its Turn, and two records of Files for each input. A backup looked at the record beside the package only when the checkpoint had the present form, and it did not compare them. When may a copy or a reader rely on them?

## Options

- Require the record when the checkpoint has the present form. Rejected. A completed Task of an older release could lose its only record of delivery, and the backup was still sealed.
- Require the record for each launch whose package names a context, as 0.2.0-rc.4 did for an export. Rejected. A launch that ended before a Worker took it has no record, and one such launch would stop every later backup.
- Require the record when something came back from the Worker, and compare it with the launch and the checkpoint. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. `docs/core/storage.md` A-STO-30.

## Choice

A copy needs the record beside the package when its Turn completed, when Core collected its transcript, or when its Worker made a recorded call. Wherever the record exists, the files that it names must be the files that the launch names. A checkpoint that is bound to a launch must name the same package.

A checkpoint of 0.2.0-rc.4 or earlier names the digest of the Task request in that place. It shows this itself, because its summary names the same digest again, or because a person released the Task for another try. Such a checkpoint is not compared with the package.

Files keeps a pair of records for each input of a Worker, also for its repository with the commit. The package of the launch and the place decide every value, so `turn.read` works them out again and answers without a digest when one value is different.

## Premises

1. The environment package of a launch holds the digest of the files that Core placed, in every release that has Context Packages.
2. A checkpoint of an older release can be gone, so the launch and the Turn decide what a copy needs.

## Effects

- `docs/core/retained-format-register.json`: the family "Worker Context Packages and their delivery records" says when a copy is made.
- `sync.input-snapshot-list` and `sync.materialization-list` show the repository of a Worker again.
- `apps/nanocore/src/storage/worker-records-agree.contract.test.ts`: owns these rules, and keeps the case that backend handles of an earlier release stay readable.

## Reasoning

A backup is a promise that nothing was lost. It must not be sealed over a record that is gone, and it must not become impossible because of a launch that never reached a Worker.
