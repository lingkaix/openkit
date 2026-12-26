---
status: Accepted
id: vault_owner_values
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-HOST-DATA-QUALITY independent GPT review YES at 2decb0e847), ENG-SIGNOFF-VAULT-CHANNEL-1225 and ENG-VAULT-TEXTS-YES-1226, 2026-12-26"
discussion: "Owner storage, withdrawal and stored format review of 2026-12-26 (review-vault-design-final-1225.md, evidence-vault-values-1226.md)"
supersedes: "vault_commit_decides for separate material storage, publication and settlement"
---

# Store each encrypted Vault value with its reference

## Question

How can the owner decide the record and value of a secret together and keep an existing deployment usable through the upgrade?

## Options

- Keep a file per value and publish after the metadata commit. Rejected because a stop between these steps requires settlement before use.
- Keep all values in Core. Rejected because a Workspace or User change would still involve two commits.
- Store one encrypted value with its owner and take the old value over once. Chosen. The row identifies a completed move even when the answer was lost.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8 and D-P15. A-STO-35, A-STO-42, A-VLT-1, A-VLT-2, A-VLT-7, A-VLT-13, A-VLT-16 and A-VLT-23.

## Choice

The existing storage worker commits a reference and its encrypted value together. The Vault authenticates the format, owner, identity and version with each value. A subscription credential includes its provider and slot. Its reference preserves both through withdrawal. Core stores one check for the deployment key, including for an empty Vault.

The first unlock verifies the old header where present. Core selects recorded User databases, including those of disabled people, so the first read cannot create stores for people who never had one. The move opens and compares the bytes before submitting a transaction for each available owner. The transaction checks the reference again. A proved bad value becomes unbound and its local grants end in that transaction. After a User Login closes, the existing withdrawal step ends reachable Workspace grants, but a held or archived Workspace or an interruption can leave a grant listed as active even though the Login permits no use. A storage error leaves the file for another unlock. A copy of the whole deployment waits for the move and cleanup at the existing file writer boundary. The single move operation can reach the selected archived generation under the existing freeze and generation checks. A checkpoint and close leave the archived database complete in its main file.

Withdrawal removes the value while locked too. The owner uses the storage worker's ordinary checkpoint result after commit and checks for other live copies. A pinned reader can delay an erasure answer. The short wait between attempts happens outside the worker. The private portable copy of a Workspace omits encrypted values from backups, exports and the last copy.

## Premises

1. One deployment has one master key. A replacement of a credential needs only the current value. An earlier version in a grace period can wait for another unlock.
2. The native journal of each owner precedes its first use. An unavailable owner can keep its old files independently.
3. An earlier subscription account record can be absent even though the Vault holds its credential. The old entry can be the only evidence of the provider and slot.
4. A reader can still have the old snapshot after a successful withdrawal. Only the storage worker observes completion of the truncating checkpoint.

## Effects

- `docs/core/vault.md` changes A-VLT-2, A-VLT-7 and the first two sentences of A-VLT-23, and the enforcer of A-VLT-16. These replace the separate file store in `legacy:docs/specs/20260704-vault_backend_implementation.md` and the placement of provider and slot in lines 94 and 110 of `legacy:docs/specs/20260721-provider_subscription_accounts.md`. The file publication result `vault_unlock_required` and the corresponding new use failure disappear. Old records remain readable.
- The Core, Workspace and User journals and their schema definitions complete `vault_owner_records` with JSON validity and complete endings of items, grants and shares. Old unknown endings keep all three fields empty. Each new creation and ending carries its actor. The Workspace membership revision advances on replacement. The three `vault_owner_values` migrations remove the reference backend index and the sole historical backend kind from references and from the two earlier use tables. The retained format register covers the one-way reader, encrypted rows, use history and Audit.
- In `packages/protocol/src/models/audit.ts` the strict `vault.admin` evidence accepts the historical optional `backendKind`. New events keep the marker alone and use `vault` as their default resource. Existing events retain their resource.
- `packages/app-api-schemas/src/vault-admin.ts` and `vault-use.ts` remove the backend field from Vault status, references and use evidence. The settled answers of `vault.status`, `vault.server-mcp-reference-list`, `vault.server-mcp-secret-create` and `vault.server-mcp-secret-rotate` change in the operation stability register and the breaking list. Release-coupled lock, unlock, Workspace creation, rotation, rebind, reference list and both use lists follow the same schemas.
- `vault.material.move` alone admits the archived generation for this upgrade. The owner storage operation table and storage worker also expose the result of a checkpoint of one database. The portable Workspace history decision remains in `storage/vault-portable.ts` and `vault/vault-copy.ts`.
- The deciding cases are in `vault-one-transaction-per-secret.contract.test.ts`, `vault-values-move-on-unlock.contract.test.ts`, `vault-interrupted-secret-changes.contract.test.ts`, `two-kinds-of-credential-withdrawal.test.ts`, `deleted-workspaces-stay-closed.test.ts`, `vault-owner-upgrade.contract.test.ts` and `vault-history.contract.test.ts`. The journal reader in `tests/retained-format-register.test.mjs` checks column removal against the known table. The replaced-error check drops only allowances for removed catches.

## Reasoning

The same owner transaction used for Vault grant narrowing can decide both records. Existing file writer holds already let deployment backup finish consistently. The storage worker already measures checkpoint progress for a clean close, so the caller can use the observed result and repeat a withdrawal without another durable task. The old locator has a single role during the move. Once a value is stored, only the owner database supplies it.
