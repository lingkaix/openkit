---
status: Accepted
id: a_denied_admission_has_no_retry
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-23: retire the public operation scheduler.retry, because a refused start ends its Turn and an ended Turn never runs again, so a retry can only move a row and never start work"
discussion: "merge row 35; verified in runtime/worker-turn-runner.ts closeIfRefused, runtime/scheduler-admission-operations.ts, storage/scheduler-storage-ops.ts and runtime/automation-admission.ts"
supersedes: none
---

# A denied admission has no retry

## Question

The archived scheduler design gave the public operation `scheduler.retry` a meaning: an explicit retry of a `denied` entry updates its status in place without moving its FIFO position, and both new queue insertion and explicit retry of a `denied` entry count rows with `status = 'queued'` against the fixed bound of `20` (`legacy:docs/specs/20260703-durable_scheduler_design.md` line 53), published as admission, retry, cancellation, and denial tuples (line 45) through the public operations `scheduler.list`, `scheduler.retry`, and `scheduler.cancel` (line 48), with the L1 conformance subject of the fixed `20`-row queued bound on insert and denied-entry retry (line 177). Does a retry of a denied entry ever start work?

## Options

- Keep the operation for the row that it moves. Rejected. It promised work and could only move a row; no producer leaves a denied entry whose Turn a retry could still start.
- Keep the operation as an alias for sending the work again. Rejected. Sending the work again makes a new Turn with a new identity; an alias would pretend the old entry runs.
- Retire the operation end to end, with no alias and no shim. Chosen.

## Criteria

Engineering Doctrine D-P4 and D-P6. Line 136 of the same archived design: authority loss before any possible effect closes the attempt and fails the Turn with definite nonacceptance, and the A-FLT rule that an ended Turn never runs again.

## Choice

- The retry part of the archived lines 45, 48, 53 and 177 is replaced by this record: a denied entry keeps its row, its reason, and its FIFO place for inspection and cancellation, and nothing retries it.
- What a person does instead: cancel the denied entry, then send the work again, which makes a new Turn. The Recovery screen says so on the denied row.
- The one bound of 20 waiting Turns stays for `task.start`, schedules, and events, counted on insertion only.
- `scheduler.list` and `scheduler.cancel` keep working; a denied entry still shows its reason and can be cancelled.
- Stored rows keep their format.

## Premises

1. A refused start closes its attempt in the same write as the denial, so the entry the retry would requeue owns a closed attempt. The end of the Turn is a separate write in History and can be lost (review of 12-24, c5d9253c); the retirement does not rely on it, because the closed attempt alone decides what a re-claim does (premise 3).
2. An automation entry is cancelled rather than denied, so no automation row waits for a retry either.
3. A re-claimed entry whose attempt is closed hits the already-owned branch and never launches, even if the end of the Turn could not be written.

## Effects

- The operation, its storage write, its schema, its client and command line entry, the Retry button and text on the Recovery screen, its cases, and its words in guides are gone.
- `scripts/operation-stability.json` keeps the permanent identity as retired; `release-notes/v0.2.0-breaking-list.txt` names the retirement.
- `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` keeps the facts of a waiting Task of a person who loses access without the retry.

## Reasoning

A retry can only move a row because the entry it would requeue owns a closed attempt, and a closed attempt never runs again: a re-claimed entry hits the already-owned branch even when the end of its Turn is lost. An operation that promises work and cannot deliver it teaches every reader a wrong model of what a denial means; removing it makes the honest acts — cancel the entry, then send the work again — the only acts.
