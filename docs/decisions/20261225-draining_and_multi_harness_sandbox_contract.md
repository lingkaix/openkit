---
status: Accepted
id: draining_and_multi_harness_sandbox_contract
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 track T1 primary (6fea68ab) and format committee (28e5fe96, 9967722a)
ruling: "SUP-S8-DIRECTION-1225: lifecycle-contract.json follows docs/core/sandbox.md A-SBX-34..40 on Draining after an unproved Worker stop, and migration 0003 drops the one-Harness-per-compatibility-kind uniqueness index"
discussion: "Sprint S8 (sprint-s8-shared-sandbox-1225): s8-node-plan-answer-6fea-1225.md, format-review-s8-28e5fe96-1225.md, format-review-s8-bkopus-1225.md"
supersedes: none
---
# Draining after an unproved Worker stop and multi-Harness Sandbox storage

## Question

`docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`) states that an unproved per-Worker stop puts a shared Sandbox into durable Draining so healthy admitted siblings can finish within their own deadlines before whole-Sandbox recycle (`S7`), whereas `docs/core/lifecycle-contract.json` (`S7`, `J2`, and `participant_contract.disposal.unresolved`) still described immediate `S7` at a member-close deadline, and `PM4` asked for a trusted Host-attributed process group and complete census for individual session physical evidence. Separately, `harness_instance_records_compatibility_idx` in `apps/nanocore/drizzle/extensions/nanohost/0000_baseline.sql` enforced one Harness instance per compatibility key per Sandbox. How should the contract and Host database change for shared Sandboxes?

## Options

- Escalate directly to whole-Sandbox `S7` on any unproved member close, killing healthy siblings immediately. Rejected because it contradicts `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`) and kills healthy sibling work unnecessarily.
- Add new columns (`sharing_envelope_json`, `drain_cutoff_at`) to `sandbox_runtime_records` for sharing and Draining, or add Host-side per-Worker process census, process markers, or per-Worker cgroups to prove individual stops from outside the Sandbox. Rejected because every static, subject, credential, secret, and Draining cutoff fact already has a single durable home (DM-1), and real OpenShell 0.1.10 probes on amd64 and arm64 (CI run `51785414003`, `evidence-s8-probe/README.md`) showed that cgroups are read-only inside the Sandbox, single-PID subreaper signals stop one Worker including double-forked `setsid` descendants while its neighbour continues, and a hostile Worker that kills its own subreaper leaves a missing proof that the Shim detects so the whole Sandbox stops cleanly under existing Host stop proof.
- Align `PM4`, `S7`, `J2`, and `participant_contract.disposal.unresolved` in `docs/core/lifecycle-contract.json` with `A-SBX-34` through `A-SBX-40` and the real-Sandbox probe result (per-Worker physical proof is the Shim's subreaper single-PID exit report plus credential revocation; missing proof falls back to whole-Sandbox stop proved by the Host), store the Draining admitted set monotonically in `lifecycle_original_commits.intent_json` (`sbx-drain:<sandboxRuntimeId>`, `schemaVersion: 1`, computing the cutoff on read from those deadlines with an explicit bounded `missingDeadlineDecision` if any deadline is unrecorded, plus `sbx-fence:<sandboxRuntimeId>` for durable token fencing after parity loss or credential withdrawal), and ship migration `0003_multi_harness_sandbox` dropping `harness_instance_records_compatibility_idx` and adding non-unique `harness_instance_records_sandbox_idx` on `sandbox_runtime_id`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, and D-P13; `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`, `A-SBX-50`, `A-SBX-52`); `AGENTS.md` H-1, DA-1, DA-2, and DM-1.

## Choice

`docs/core/lifecycle-contract.json` follows `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`) and the real OpenShell 0.1.10 probe evidence (CI run `51785414003` on amd64 and arm64): `PM4` defines individual participant physical proof as the exit report of the Shim's per-Worker subreaper proving single-PID termination of the Worker and every adopted descendant, combined with ingress credential revocation; when that report is absent, incomplete, or unverifiable (for example if a Worker kills its own subreaper), only a qualified whole-incarnation Sandbox stop proved by the Host discharges the claim, and the Host maintains no separate per-Worker process census, markers, or cgroup. When an individual member close cannot be proved by its deadline, Core records `cleanup_unresolved` for that member, holds its claim in `Closing`, and durably records Draining (`drain_state = 'draining'`, `whole_retirement_pinned = 1`, and one immutable `sbx-drain:<sandboxRuntimeId>` record in `lifecycle_original_commits` with `schemaVersion: 1` carrying `drainedAt`, closed `reason`, the frozen admitted sibling set with original deadlines, and an explicit bounded `missingDeadlineDecision` if any deadline was unrecorded). The cutoff is derived on read as the greatest deadline in that set (never stored as a duplicate field). When sharing parity breaks or a placed secret is withdrawn, Core also commits `sbx-fence:<sandboxRuntimeId>` (`schemaVersion: 1`) so every Worker token of the Sandbox stays refused until whole-Sandbox stop proof, including after siblings close or Core restarts. New joins are refused and no sibling deadline is extended; `S7` fires when the last admitted sibling ends or at the derived cutoff, or immediately when no sibling is eligible to finish, the fence for the unproved Worker is ineffective, placement is restricted to one Worker per Sandbox, exposure is revoked, or an administrator orders recycle.

Migration `0003_multi_harness_sandbox` drops `harness_instance_records_compatibility_idx` and adds `harness_instance_records_sandbox_idx` on `harness_instance_records(sandbox_runtime_id)`. No new columns are added to `sandbox_runtime_records`. `worker_storage_bindings.current_work_slot_ref` remains as the creator's slot while each participant and contributor uses its own `work_slot_ref`. Pre-existing `sp-j1:` rows without `schemaVersion` or `closeDeadlineAt` decode as deadline not recorded (neither unlimited nor expired).

## Premises

1. The frozen v3.1 lifecycle graph topology (`objects`, `states`, `terminal`, `transitions`) does not change; Draining uses the existing `drain_state` and `whole_retirement_pinned` fields on `sandbox_runtime_records` plus `lifecycle_original_commits`.
2. Every sharing-eligibility fact is read live from existing single-writer records at join time rather than duplicated onto the Sandbox row.
3. Real OpenShell 0.1.10 Sandboxes on amd64 and arm64 deny negative-PID `killpg` via seccomp (`EPERM`) and expose read-only cgroups, while single-PID signals from the Shim's per-Worker subreaper terminate double-forked `setsid` descendants with an exact report observed identically inside and outside the Sandbox.

## Effects

- `docs/core/lifecycle-contract.json`: `PM4` aligns individual-session physical proof with the Shim per-Worker subreaper report and whole-Sandbox Host stop fallback; `S7` (`trigger`, `guard`, `exit`), `J2` (`exit`), and `participant_contract.disposal.unresolved` align with `docs/core/sandbox.md` `A-SBX-34` through `A-SBX-40`.
- `apps/nanocore/drizzle/extensions/nanohost/0003_multi_harness_sandbox.sql`, `apps/nanocore/drizzle/extensions/nanohost/meta/_journal.json`, and `apps/nanocore/drizzle/extensions/nanohost/README.md`: replace unique `harness_instance_records_compatibility_idx` with non-unique `harness_instance_records_sandbox_idx` on `sandbox_runtime_id` and document per-participant slots and versioned `intent_json` records.
- `docs/core/retained-format-register.json`: records migration `0003_multi_harness_sandbox` and closed `schemaVersion: 1` `intent_json` readers for `sbx-drain:`, `sbx-fence:`, `sp-j1:`, and `sp-j2:`.

## Reasoning

Keeping Draining inside the existing `InUse` state with a monotonic `drain_state = 'draining'` and `sbx-drain:<sandboxRuntimeId>` commit preserves the frozen v3.1 lifecycle graph while implementing the exact Core anchor `A-SBX-34..40`. Dropping only the compatibility uniqueness index and reading sharing facts from their single durable homes satisfies DM-1 and DA-2 with minimal schema surface.
