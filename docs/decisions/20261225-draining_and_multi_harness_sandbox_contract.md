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

`docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`) states that an unproved per-Worker stop puts a shared Sandbox into durable Draining so healthy admitted siblings can finish within their own deadlines before whole-Sandbox recycle (`S7`), whereas `docs/core/lifecycle-contract.json` (`S7`, `J2`, and `participant_contract.disposal.unresolved`) still described immediate `S7` at a member-close deadline. Separately, `harness_instance_records_compatibility_idx` in `apps/nanocore/drizzle/extensions/nanohost/0000_baseline.sql` enforced one Harness instance per compatibility key per Sandbox. How should the contract and Host database change for shared Sandboxes?

## Options

- Escalate directly to whole-Sandbox `S7` on any unproved member close, killing healthy siblings immediately. Rejected because it contradicts `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`) and kills healthy sibling work unnecessarily.
- Add new columns (`sharing_envelope_json`, `drain_cutoff_at`) to `sandbox_runtime_records` for sharing and Draining. Rejected because every static, subject, credential, secret, and Draining cutoff fact already has a single durable home (DM-1), and a JSON copy on the Sandbox row would create a second home.
- Align `S7`, `J2`, and `participant_contract.disposal.unresolved` in `docs/core/lifecycle-contract.json` with `A-SBX-34` through `A-SBX-40`, store the Draining admitted set and `cutoffAt` monotonically in `lifecycle_original_commits.intent_json` (`sbx-drain:<sandboxRuntimeId>`, `schemaVersion: 1`), and ship migration `0003_multi_harness_sandbox` dropping `harness_instance_records_compatibility_idx` and adding non-unique `harness_instance_records_sandbox_idx` on `sandbox_runtime_id`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, and D-P13; `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`, `A-SBX-50`, `A-SBX-52`); `AGENTS.md` H-1, DA-1, DA-2, and DM-1.

## Choice

`docs/core/lifecycle-contract.json` follows `docs/core/sandbox.md` (`A-SBX-34` through `A-SBX-40`): when an individual member close cannot be proved by its deadline, Core records `cleanup_unresolved` for that member, holds its claim in `Closing`, and durably records Draining (`drain_state = 'draining'`, `whole_retirement_pinned = 1`, and one immutable `sbx-drain:<sandboxRuntimeId>` record in `lifecycle_original_commits` with `schemaVersion: 1` carrying the frozen admitted sibling set and `cutoffAt = max(deadlineAt)`). New joins are refused and no sibling deadline is extended; `S7` fires when the last admitted sibling ends or at `cutoffAt`, or immediately when no sibling is eligible to finish, the fence for the unproved Worker is ineffective, placement is restricted to one Worker per Sandbox, exposure is revoked, or an administrator orders recycle.

Migration `0003_multi_harness_sandbox` drops `harness_instance_records_compatibility_idx` and adds `harness_instance_records_sandbox_idx` on `harness_instance_records(sandbox_runtime_id)`. No new columns are added to `sandbox_runtime_records`. `worker_storage_bindings.current_work_slot_ref` remains as the creator's slot while each participant and contributor uses its own `work_slot_ref`. Pre-existing `sp-j1:` rows without `schemaVersion` or `closeDeadlineAt` decode as deadline not recorded (neither unlimited nor expired).

## Premises

1. The frozen v3.1 lifecycle graph topology (`objects`, `states`, `terminal`, `transitions`) does not change; Draining uses the existing `drain_state` and `whole_retirement_pinned` fields on `sandbox_runtime_records` plus `lifecycle_original_commits`.
2. Every sharing-eligibility fact is read live from existing single-writer records at join time rather than duplicated onto the Sandbox row.

## Effects

- `docs/core/lifecycle-contract.json`: `S7` (`trigger`, `guard`, `exit`), `J2` (`exit`), and `participant_contract.disposal.unresolved` align with `docs/core/sandbox.md` `A-SBX-34` through `A-SBX-40`.
- `apps/nanocore/drizzle/extensions/nanohost/0003_multi_harness_sandbox.sql`, `apps/nanocore/drizzle/extensions/nanohost/meta/_journal.json`, and `apps/nanocore/drizzle/extensions/nanohost/README.md`: replace unique `harness_instance_records_compatibility_idx` with non-unique `harness_instance_records_sandbox_idx` on `sandbox_runtime_id` and document per-participant slots and versioned `intent_json` records.
- `docs/core/retained-format-register.json`: records migration `0003_multi_harness_sandbox` and closed `schemaVersion: 1` `intent_json` readers for `sbx-drain:`, `sp-j1:`, and `sp-j2:`.

## Reasoning

Keeping Draining inside the existing `InUse` state with a monotonic `drain_state = 'draining'` and `sbx-drain:<sandboxRuntimeId>` commit preserves the frozen v3.1 lifecycle graph while implementing the exact Core anchor `A-SBX-34..40`. Dropping only the compatibility uniqueness index and reading sharing facts from their single durable homes satisfies DM-1 and DA-2 with minimal schema surface.
