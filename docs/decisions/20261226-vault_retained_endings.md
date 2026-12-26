---
status: Accepted
id: vault_retained_endings
date: "2026-12-26"
level: L1
decider: Data primary
ruling: "ENG-VAULT-TEXTS-YES-1226, A-VLT-7 and the stored format reading of 2026-12-26"
discussion: "Vault upgrade, Workspace copy and withdrawal evidence, 2026-12-26"
supersedes: "None"
---

# Preserve item and grant endings through Vault upgrades and Workspace copies

## Question

Which references keep their grants through a move or may receive a new value after a Workspace restore?

## Options

- End grants on a discrepancy between an old location or publication record and its owner. Rejected because the discrepancy can leave the committed value intact. A replacement under the same identity can restore access.
- Require a readable old subscription credential before removing the account. Rejected because the account can still identify its own reference when a value cannot move.
- Treat every reference without a copied value as unbound. Rejected because an earlier withdrawal may be recorded only by its status.
- Preserve the withdrawal in the portable copy and check for an ending when binding a value. Chosen because a reference can also carry explicit evidence of its ending.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15. A-VLT-2 and A-VLT-7.

## Choice

The move distinguishes a missing, unauthentic or misplaced entry from a disagreement about publication. The former leaves an unbound reference. The latter keeps the reference and grants in place, with access closed. Cleanup checks each entry against its owner. Known entries can be removed independently when other entries are unreadable. A repeated write and a check after a lost answer both compare the encrypted value because a version alone does not identify the submitted bytes.

An account that names a subscription credential without a stored slot can identify it for withdrawal after the ordinary check for a competing binding. The withdrawal stores the provider and slot before removing the entry. The account remains unavailable until a new sign-in or removal.

The existing portable history step preserves a withdrawal whether it has a recorded ending or only a revoked status. The owner transaction binds a new value only to an unbound reference without an ending.

## Premises

1. Old withdrawals have no recorded actor, time or reason.
2. Removing a value from a Workspace copy preserves the facts that govern use of that reference.
3. A change to the publication record could stop independently of the change to the reference.
4. An account knows the identity of its credential even if the previous files cannot be opened.

## Effects

- `runtime.file-delete` passes the admitted actor to the provider credential withdrawal. The ending names the integration and responsible person when an administrator Token acted.
- `vault.reference.advance` compares the encrypted values for a repeated version. The case in `storage/vault-one-transaction-per-secret.contract.test.ts` varies the nonce and ciphertext independently.
- The Vault encrypted values row of `docs/core/retained-format-register.json` distinguishes the two results of the one-way reader in `vault/legacy-vault.ts`. The cases in `storage/vault-values-move-on-unlock.contract.test.ts` cover those results and independent cleanup.
- `provider-subscription.account-list`, `account-status`, `account-logout`, `account-delete` and sign-in use the account record to isolate an unavailable credential. `storage/vault-interrupted-secret-changes.contract.test.ts` covers the public operations.
- `storage/vault-portable.ts` keeps the withdrawn status in the private copy. `vault.reference.rebind` in `vault/vault-storage.ts` checks the ending in the conditional update.
- `storage/vault-interrupted-secret-changes.contract.test.ts` exercises both kinds of withdrawal and a live item through backup, restore and rebind. `storage/vault-history.contract.test.ts` checks a reference with an ending and an unbound status.

## Reasoning

The existing subscription account check for a competing binding allows recovery without treating another slot as evidence. The portable grant history already keeps earlier grants closed. A conditional update in the owner transaction, as used for rotation, makes the same decision for an item with an ending without introducing another stored state.
