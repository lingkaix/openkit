---
status: Accepted
id: convergence_d3_b1_workspace_restore
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) with pro advisor consensus, under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, CONV-CONSENSUS-1210 (B-1 amended)
discussion: "Convergence Phase D inventory and advisor consensus (B-1 row)"
supersedes: none
---
# Disable Workspace Restore and Move Until a Clean Rebuild (Convergence Phase D, B-1)

## Question

Workspace restore, move, recovery finish, abandon, reactivate and deleted-Workspace recovery run a multi-stage proof ceremony before they rename or publish Workspace bytes. A digest match authenticates a copy, but not its freshness or the absence of live writers, so a valid older copy can replace newer user data. Should Phase D keep, fix, or remove this path?

## Options

- Keep the ceremony and add freshness and writer-exclusion proofs. Rejected: it extends the mechanism that Phase D removes, and ENG-DELETE-FIRST-1210 orders deletion before redesign.
- Replace the ceremony with a manifest digest compare only. Rejected by the advisor review: a digest proves copy integrity, not freshness or writer absence.
- Disable every operation that renames, retires or overwrites Workspace bytes from a backup or move candidate, before its first rename or unlink, and delete the ceremony code that becomes unreachable. Keep capture, verify, inspect, download and all retained data. Chosen.

## Criteria

- Engineer ruling ENG-DELETE-FIRST-1210 (delete first; a needed mechanism is redesigned and reimplemented clean).
- Engineering Doctrine D-P15 and AGENTS.md S-1 and S-2: data loss and destructive action fail closed.
- DA-1: retained data stays usable; no compatibility layer.

## Choice

`workspace.backup-restore`, `workspace.recovery-finish`, `workspace.recovery-abandon`, `workspace.deleted-recover` and the `openkit-restore workspace` verbs `restore`, `move-out`, `move-in`, `finish`, `abandon` and `reactivate` throw `ConvergenceRemovedError('B-1')` (code `convergence_removed`, HTTP 501) before any effect. A new MOVE capture (`workspace.backup-capture` with `purpose: 'move'`, CLI `capture --purpose move`) refuses the same way before admission, because it leaves its source excluded until finish or abandon. `workspace.backup-capture` (`purpose: 'backup'`), `workspace.backup-verify`, `workspace.backup-download`, `workspace.recovery-inspect` and the `capture`, `verify` and `inspect` verbs stay. Data-root restore (`openkit-restore --backup-root`) stays because it runs offline under the data-root lock and preserves the previous root. Startup keeps quarantining unresolved recoveries. Retained recovery rows, backups, candidates and predecessors are not swept. The worker-side recovery operations remain until the storage worker change (D2) lands and are removed after it.

## Premises

- No present user depends on Workspace restore or move between rc builds; main is not deployed during Phase D.

## Effects

- Operation behavior: `workspace.backup-restore`, `workspace.recovery-finish`, `workspace.recovery-abandon`, `workspace.deleted-recover` now refuse with `convergence_removed`.
- CLI behavior: `openkit-restore workspace restore|move-out|move-in|finish|abandon|reactivate` now refuse.
- `docs/core/convergence-inventory.json`: the `control_workspaces` concept no longer cites the deleted reactivation test.
- Operation and CLI behavior: `workspace.backup-capture` with `purpose: 'move'` and `openkit-restore workspace capture --purpose move` now refuse; `openkit-restore --help` lists only `capture|verify|inspect`.
- `apps/nanocore/src/storage/README.md` deleted-Workspace recovery paragraph and the `workspace-backup.ts` MOVE preparation sentence; `skills/openkit-ops/references/using-openkit.en.md` deleted-recover sentence.

## Reasoning

The only concrete data-loss path found in the convergence inventory is replacement of a live Workspace by an older valid copy. Disabling the operations removes that path and the ceremony at once; the rebuild in Phase R starts from a reviewed design instead of the retained proof chain.
