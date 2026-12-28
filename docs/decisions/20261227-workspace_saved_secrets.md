---
status: Accepted
id: workspace_saved_secrets
date: "2026-12-27"
level: L1
decider: LINE-M under CONNECT-LEAD's Workspace restore rulings
ruling: "CONNECT-LEAD bf11a5d3, 2c5c7fcd and 9127f349 on 2026-12-27"
discussion: "Workspace restore review of saved secrets, 2026-12-27"
supersedes: none
---

# Report the Vault source separately from changes since the copy

## Question

Which saved content will a Workspace restore keep or bring back?

## Options

Reference lists alone cannot prove content. Generic Workspace damage cannot establish which Vault the merge reads. Reading encrypted values for a preview would exceed the evidence needed. Comparing a cloned winner by identity with the original row selects the wrong side.

## Criteria

Engineering Doctrine D-P6 and D-P15, Vault A-VLT-30 and A-VLT-34 apply.

## Choice

Share the existing merge precedence between projection and activation. Use only verified reference and material version metadata for the projection. Distinguish the present Vault, a confirmed unreadable Vault under damage review, and no proof. Count copy-only content separately from content missing in the copy, without counting withdrawals as missing values.

## Premises

The Workspace owner verifies both sides before selection and binds the reviewed choice to activation. A revoked reference is evidence of withdrawal. A missing row is not. A matching encrypted value does not supply the separate key or authorize use.

## Effects

- `apps/nanocore/src/vault/vault-restore-merge.ts`: `projectWorkspaceVaultRestoreReset` and `keepCurrentVault` share `selectedItem`. `projectWorkspaceSavedSecrets` returns `savedSecrets`, `usableCopyOnlySecretCount` and `missingCopySecretContentCount` through `vault-port.ts`.
- `apps/nanocore/src/storage/vault-port.contract.test.ts` compares the projection to the native merge for current, copy-only, withdrawn and missing content and checks unknown evidence.

## Reasoning

The Vault merge already decides which item survives. The existing family verifier checks stored material. Neither purpose requires a second grant decision or another retained field.
