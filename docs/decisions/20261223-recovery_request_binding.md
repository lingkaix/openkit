---
status: Accepted
id: recovery_request_binding
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, 2026-12-23: the findings of review2-t1-258a14407 A1 and A2 come first in unit T1-RECOVERY-1222"
discussion: "Unit T1-RECOVERY-1222 of CLEAN-BASE-1222"
supersedes: none
---

# A recovery request means one restore, and the replaced Workspace stays until its copy is proved

## Question

A person can name a stopped restore by its backup. When the same request arrives again after a later restore of that backup stopped, which restore does it mean? And what must be true before Core removes the Workspace that a restore replaced?

## Options

- Take the last restore of the backup for every call. Rejected. A resend of an old request then finishes or abandons a restore that nobody decided about.
- Accept only the request of the restore as the selection. Rejected. The backup is a published selection, and a request that changes nothing would still have no stable meaning.
- Bind the recovery request to one restore in an ordinary command receipt, before a file moves. Chosen.
- For the removal: trust the seal of the kept copy. Rejected. A seal proves what was kept, not that it is still there.
- For the removal: read the whole kept copy again on the file worker, directly before the removal. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-PRT-103 to A-PRT-106, A-FLT-64 and A-STO-37.

## Choice

`workspace.recovery-finish` and `workspace.recovery-abandon` each keep a receipt under the request of their caller. The receipt names the restore that the selection meant the first time, also when the request changed nothing. A repeat answers about that restore, and changed input under the same request is `idempotency_key_conflict`. Audit records the request of the person who finished the restore.

Core removes the replaced Workspace only after it has read every byte of its kept copy again, also when that copy is a damaged state kept as found. This holds for a restore, for a finish and for the start of Core. When the check fails, the replaced Workspace stays, and inspection does not offer to finish the restore.

## Premises

1. The record of the start of a restore (W7) names the kept copy, and the record of its commit (W1) names the digest of that copy.
2. The kept copy can be damaged after a restore stopped, because nothing holds the storage in between.

## Effects

- The command receipts `workspace.recovery-finish` and `workspace.recovery-abandon`, in the existing receipt table and with its ordinary seven days. Their response kind is `workspace_restore`, and their response is the key of the restore.
- The recorded intent of W1: the additive optional member `finishedBy.requestId`.
- `apps/nanocore/src/workspace-recovery.test.ts` and `apps/nanocore/src/storage/workspace-damage.test.ts`: own the cases.

## Reasoning

The kept copy can be the only other place that holds the last work of the Workspace. One more read of it costs little, and the removal cannot be taken back.
