---
status: Accepted
id: convergence_d3_m5_epoch_diagnostics
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, CONV-CONSENSUS-1210 (M5 row, D-5 objection)
discussion: "Convergence Phase D inventory, M5 row and the D3-M5 caller map"
supersedes: none
---
# NanoHost Epoch Invalidation Keeps the Kill and the Marker, Not the Diagnostic Exporter (Convergence Phase D, D3-M5)

## Question

Before every initiated fence, NanoHost pinned each member process, measured its executable and cgroup identity, tracked the last successful readiness stage, built a redacted report on a bounded worker thread, and waited up to two seconds for it before it killed the member group. Recovery, readiness and capacity never read the report. NanoCore also kept two epoch audit wrappers with no production caller.

## Options

- Keep the exporter. Rejected: it is forensic diagnostics on the fence path, and ENG-DELETE-FIRST-1210 orders deletion before redesign.
- Delete the whole `epoch_evidence.rs` file. Rejected by the M5 advisor objection: the fence marker, the rebuild hard bound and prior-epoch custody in the same file are live recovery inputs.
- Keep the kill, the marker, the rebuild bound and custody; replace the exporter with one plain log line per invalidation. Chosen.

## Criteria

D-P5 and D-P6 (no mechanism without present need), D-P15 (containment is not delayed by diagnostics), ENG-RECORD-FAITHFUL-1210 (a faithful log record for debugging stays).

## Choice

An initiated fence kills and reaps the member group first, then writes the first-fence marker, then logs one `nanohost epoch invalidated` line with the closed trigger and the uncertain-create lineage fields on a detached thread, so a blocked stderr delays neither the kill nor the fault return. The member inventory, the readiness-stage tracker, the report redaction allowlist, the trigger vocabularies, the bounded export worker and its timeout are deleted. Startup logs one `nanohost prior epoch absent` line with counts and fixed tokens only (directory names come from the filesystem and are not logged) instead of an absent-disposition record. `apps/nanocore/src/runtime/nanohost-epoch-audit.ts` is deleted (no production caller; historical Audit rows are untouched). Prior art: the Kubernetes kubelet kills a pod's containers before it records events about them; events are best-effort diagnostics and never gate the kill.

## Premises

- The report was never read by recovery, readiness or capacity (caller map, `/home/simonx/AI/temp/conv-d3/m5-map.md` §0).
- A marker lost to a crash between kill and write only moves the start of the next rebuild measurement to the next process start; the previous code had the same loss when its export worker timed out.

## Effects

- `apps/nanohost/src/epoch_coordinator.rs`: `ReadinessProof`, `ObservedFault`, `MemberInventory`, `resolve_member_cgroup`, `MemberFailure::report_value`, `EpochCoordinator::record_readiness_acknowledgement`, `fence_startup_failure` and the export worker are removed; `fence_initiated` and `invalidation_trigger` are simplified.
- `apps/nanohost/src/epoch_evidence.rs`: `EXPORT_TIMEOUT`, `EpochInvalidationTrigger`, `AbsentEpochTrigger`, `EpochEvidenceLog`, `accepted_field` and `redact` are removed.
- `apps/nanohost/src/main.rs`: the evidence handle and its log calls are removed.
- `apps/nanocore/src/runtime/nanohost-epoch-audit.ts` is removed; `docs/core/convergence-baseline.json` `module-deps.filesWithoutModule` 146 -> 145.
- `apps/nanohost/README.md` and `apps/nanocore/src/runtime/README.md` describe the new behavior.
- Tests of the removed exporter are disposed of by an independent test author (V-5).
- Second change: the successor no longer produces an `epoch-fenced` Stop proof. Every older-Epoch Stop answers `stop-pending` with `older-epoch-stop-unproved`, which Core already treats as a held exclusion. `refuse_prior_epoch_stop` replaces `observe_prior_epoch_stop`; `can_observe_predecessor_absence`, `observes_detached_predecessor_writer`, the qualification flag, `ReceiptStore::is_immediate_predecessor` with its `previous_epoch` field, and `PersistentVolumeStore::require_exact_detached_writer` are removed. `docs/core/fault-tolerance.md` (successor Stop observation paragraphs) and `apps/nanohost/README.md` match. Core readers of retained `epoch-fenced` proofs stay (DA-1).
- Out of this change: every persisted column (`fresh_empty`, `predecessor_fenced`, `fenced_by_epoch`, `fence_proof_ref`), which stays; NanoCore consumers of the qualification and fence (after the D3 cluster and D2 land).

## Reasoning

The fence exists for containment; a diagnostic that can delay it for two seconds and that no reader uses has no present need. One log line keeps the faithful debug record at no containment cost.
