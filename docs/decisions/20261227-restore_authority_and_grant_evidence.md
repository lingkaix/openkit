---
status: Accepted
id: restore_authority_and_grant_evidence
date: "2026-12-27"
level: L1
decider: LINE-M under the existing Workspace restore contract
ruling: "LINE-M 1874c722, 33a0ea8d and 3c34c62d, 2026-12-27"
discussion: "M1-READ findings 3 and 4 on Workspace restore, 2026-12-27"
supersedes: none
---

# Check the acting credential and count only grants the restore ends

## Question

What can the restore worker establish about present administrator authority and the grants that the selected restore ends?

## Options

An active User and an earlier administrator decision do not prove that the original credential remains usable. A final response check cannot prevent a durable attempt. Summing active grants counts a shared ID twice. Taking the union still counts a grant already ended on the other side.

## Criteria

A-POL-74, A-POL-80, A-VLT-30 and Engineering Doctrine D-P6 and D-P15 apply.

## Choice

Use the transaction identity checks on the original admitted actor and caller in current Core. Keep per-call visibility restrictions with the caller. Use the same earlier-ending comparison as the Vault merge and bind both verified histories in the private choice. Return no estimate when the evidence is insufficient.

## Premises

The original authentication facts are available separately from the retained actor reference. The restore owner supplies verified transactions for both sides. The Vault merge retains the earlier ending and ends only still-active grants.

## Effects

- `apps/nanocore/src/auth/membership-copy.ts`: `isCurrentWorkspaceRestoreAdministratorInTx` checks the original administrator credential for the current User at the effect.
- `apps/nanocore/src/vault/vault-restore-merge.ts` and `apps/nanocore/src/vault/vault-port.ts`: `projectWorkspaceGrantEndCount` returns a count and a private digest of grant IDs, statuses and ending times by side, or null. `projectWorkspaceVaultRestoreReset` uses the same grant selection.
- `apps/nanocore/src/storage/restore-authority-projection.contract.test.ts` and `apps/nanocore/src/storage/vault-port.contract.test.ts`: the controls distinguish credential loss from User status and compare predicted grant endings with the actual merge.

## Reasoning

The identity transaction reader already checks session expiry and Token lineage. The merge already decides which prior ending survives. Neither check needs a new retained fact or access to secret content.
