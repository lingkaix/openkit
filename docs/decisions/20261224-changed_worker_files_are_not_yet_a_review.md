---
status: Accepted
id: changed_worker_files_are_not_yet_a_review
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "SUPERVISOR 2026-12-23 07:56Z, SUP-ROW21-RETIRE-1223: the row is retired from the merge, with worker-changes-visible-1223 as its successor"
discussion: "capability list of the merge, row 21"
supersedes: none
---

# The files that a Worker changed do not become a review in this merge

## Question

Core collects the files that a Worker changed and stores them. No operation makes a review of them that a person can open, accept or refuse. Must the merge wait for it, when the standard of the merge is everything that release 0.2.0-rc.4 could do?

## Options

- Build the review before the merge. Rejected. Release 0.2.0-rc.4 never made one: its list of changed files for a review was always empty (`runtime/turn-executor-factory.ts:9190` of that release). The accepted text gives a Git source a pull request through the Gateway, not a review with an accept.
- Remove the collection too. Rejected. The next message in the same Thread works on the collected files.
- Merge without the review, and build what a person needs to see as the next step. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P13.

## Choice

The merge does not contain a review of changed Worker files. It contains the collection: a Worker changes a file, Core has exactly this change, and the next Worker of the Thread continues with it. The successor first shows the changed files and their difference in the Turn, read only. After that it adds the review for files that are not in Git.

## Premises

1. Release 0.2.0-rc.4 created no review from the files of a Worker.

## Effects

- `files.stage-review.publish` in `apps/nanocore/src/storage-operations/files.ts` has no caller until the successor lands.
- `apps/nanocore/src/runtime/worker-work-place.contract.test.ts` shows that the files of one Worker reach the next.

## Reasoning

No ability of the release is lost, so waiting would only delay the merge. The collection is the part that protects the work of a person, and it is proven.
