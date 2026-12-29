---
status: Accepted
id: a_sto_124_sqlite_owner_witness
date: "2026-12-29"
level: L1
decider: TEST-LEAD
ruling: "SUP-H8-A-STO-124-POINTER-1229B"
discussion: "brief-a-sto-124-witness-1229.md"
supersedes: none
---

# Move the A-STO-124 Channel refusal witness onto the SQLite Workspace owner

## Question

How should the `A-STO-124` enforcer reference in `docs/core/storage.md` stay truthful now that Workspace standing settings live exclusively in SQLite `workspace.settings/default` and the previous `chmod` helper (`apps/nanocore/src/test-support/unstored-settings.ts`) no longer blocks `workspace.update`?

## Options

1. Keep the `A-STO-124` enforcer pointer on `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts` case "keeps a refusal that could not be stored through a new start and a restore (followed by $later)". Rejected because `whileSettingsCannotBeWritten` changes permissions on `workspaces/<id>/config`, which no longer participates in Workspace settings writes after `docs/decisions/20261229-workspace_config_single_owner.md`, so the old case no longer tests the contract.
2. Drop the unresolved-refusal clause from `A-STO-124` on the assumption that an unresolved refusal is unreachable after Workspace settings moved to SQLite. Rejected because an unresolved request to refuse Channels is a stored, reachable state in SQLite Audit that survives a Core restart and a single-Workspace restore and is settled by a later authorized allow; only the retired file-backed "accepted but not stored" failure injection is unreachable.
3. Keep `A-STO-124` prose, tier, and other enforcers unchanged, prove all four `A-STO-124` SQLite owner facts in `apps/nanocore/src/storage/supply-restore-join.contract.test.ts`, retire the `chmod`-based test variants and `unstored-settings.ts`, and move only the `enforced-by` pointer on `A-STO-124` to those storage contract cases.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13, and D-P15; Core anchors `A-STO-124` and `A-COM-40`; rules DA-1, P-12, P-13, V-5, and V-9.

## Choice

Move only the `enforced-by` pointer of `A-STO-124` in `docs/core/storage.md` to the four owner-driven SQLite restore cases in `apps/nanocore/src/storage/supply-restore-join.contract.test.ts`, keeping `A-STO-124` text, tier, and all other enforcers untouched, and remove the obsolete `chmod`-based test variants and `apps/nanocore/src/test-support/unstored-settings.ts` while preserving the `A-COM-40` pending-inbox restart and reconnect check on the current owner.

## Premises

Workspace standing settings (`workspace.settings/default`) and Channel refusal Audit records live in the Workspace SQLite database behind one atomic owner (`docs/decisions/20261229-workspace_config_single_owner.md`). An unresolved refusal in SQLite Audit remains a reachable state that single-Workspace restore must preserve and a later authorized allow must settle. The retired `chmod` of `workspaces/<id>/config` no longer injects a settings write failure.

## Effects

- `docs/core/storage.md` (`A-STO-124`): moves only the superseded `enforced-by` case pointer from `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts` to the four SQLite owner witness cases in `apps/nanocore/src/storage/supply-restore-join.contract.test.ts`; text, tier, and every other enforcer remain unchanged.
- `apps/nanocore/src/storage/supply-restore-join.contract.test.ts`: proves through the owner interface that an unresolved Channel refusal survives Core restart and single-Workspace restore, that a later authorized allow settles it, that unreadable replaced standing configuration, refusal records, or damaged Workspace databases across Core restart preserve the refusal through restore, and that the Workspace-named Audit record appears only when restore adds a refusal.
- `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`, `apps/nanocore/src/contract/an-inbox-receives-only-current-attention.test.ts`, and `apps/nanocore/src/test-support/unstored-settings.ts`: remove the obsolete `chmod`-based variants and helper once covered by the SQLite owner witnesses, and retain the `A-COM-40` pending-inbox quiet check both immediately and after Core restart and reconnect in `an-inbox-receives-only-current-attention.test.ts`.
- `docs/INDEX.md` and `docs/core/truth-index.json`: regenerated from the updated anchor pointer and decision record.

## Reasoning

The `A-STO-124` requirement did not narrow when Workspace settings moved from files to SQLite; only the file-permission injection mechanism in the old contract test became dead. Moving the pointer onto owner-level SQLite contract proofs preserves every clause of `A-STO-124` while removing tests that depended on a retired directory permission seam.
