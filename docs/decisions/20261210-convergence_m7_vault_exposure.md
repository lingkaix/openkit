---
status: Accepted
id: convergence_m7_vault_exposure
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, CONV-CONSENSUS-1210 (M7), SUP-D3R-VAULT-PATHS-1210, SUP-D3R-M7-GUARD-1210
discussion: "Convergence Phase D inventory consensus and D3R-VAULT scope and reuse review"
supersedes: none
---
# Stop Recording Credential Exposure End (Convergence Phase D, M7)

## Question

What can NanoHost safely reuse after Phase D removes the Vault receipt exposure-end write and its proofs?

## Options

- Keep the timestamp and its proof chain. Rejected: a local completion time does not establish erasure, and Phase D removes this chain before rebuilding.
- Refuse every credential-dependent launch. Rejected: the existing fresh-Sandbox and physical cleanup paths can keep a Sandbox exclusive to one run.
- Leave old receipt values readable, admit credential-dependent runs only with one-shot isolation, and route them to existing physical cleanup. Chosen.

## Criteria

- Engineering Doctrine D-P4, D-P5, D-P15; AGENTS.md DA-2, S-1 and S-5; ENG-DELETE-FIRST-1210.
- Vault grant revocation and the Vault credential writer fence must continue to block new access. An old receipt must not authorize a new launch or waive containment.

## Choice

Remove the receipt exposure-end operation and all writes to the exposure-end timestamp. Retain the column, its read projection and the original receipt facts. Run token revocation and the existing Vault writer fence remain. A credential-dependent run can create a fresh Sandbox; it cannot enter a resident Sandbox. A credential-dependent Sandbox cannot admit a successor by member handoff or by matching a resident compatibility key. The ordinary terminal cleanup considers it not reusable and drains it through the existing physical Stop path. After restart, D3 already refuses to adopt retained residents. Existing runtime-file delivery restrictions remain.

## Premises

- Sandbox materialization funnels through the current-process Sandbox/Harness admission. Native cleanup and D3 still own physical exclusion. An unknown Stop or unobserved old Sandbox is not a reusable Sandbox.
- The former write and its proof are transient. The existing `exposure_ended_at` column is retained data.

## Effects

- Under SUP-D3R-VAULT-MERGE-1210, `docs/core/runtime-model.md` removes the mounted-wipe condition from the idle-drain statement. `docs/core/vault.md` retains the separate limit on what revocation can do: it does not recall copied bytes, stop the Sandbox, or revoke the grant.
- `docs/core/vault.md`: credential lifecycle rule 7 no longer treats consumed Login close as credential exposure end; the credential injection receipt paragraph treats the old timestamp as historical, requires one-shot isolation and prohibits warm reuse of an exposed Sandbox.
- `apps/nanocore/src/storage/vault-native-codecs.ts`: remove transient `receipt-exposure-end` and its proof shapes. The persisted receipt read codec is unchanged.
- `apps/nanocore/src/runtime/harness-login-selection.ts`: remove the unused direct credential audience loop from warm handoff. Both Native sealing and first carriage use the same finalized credential-free selection; keep current credential authority for other selections and the fresh-storage refusal.
- `apps/nanocore/README.md`, `apps/nanocore/src/vault/README.md`, and `apps/nanohost/README.md`: document one-shot admission and retention of the current revocation and containment rules.
- `docs/core/convergence-inventory.json`: `worker_retirement_coverage` cites the S5-V4-D12 retirement cover request test instead of the retired W-F7 exposure-end witness.
- `docs/core/convergence-inventory.json`: `worker_backend_sessions` cites `cross-thread-pre-naming-recorded` at its current line after the V-5 disposition edited earlier cases in that file. The test itself is unchanged.

## Reasoning

Follow the D3 restart deletion: keep the real physical exclusion and refuse reuse when the live owner cannot establish it. Recording another timestamp cannot remedy missing exclusion, so do not replace the proof chain.
