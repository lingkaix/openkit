---
status: Accepted
id: vault_create_retries
date: "2026-12-27"
level: L2
decider: QUALITY-LEAD under ENG-FORMAT-GRANT-020-1224 and SUP-FORMAT-GRANT-REASK-1227
ruling: "QUALITY-LEAD 7e97335d, c2a24dc8, 6b426805 and aad4514b; LINE-M 3621cc0d, e062d524, 8fbbd257, 26a16446 and 0764d61b"
discussion: "Vault creation retries and storage read and format decisions, 2026-12-27"
supersedes: none
---

# Keep proof of creation with the Vault record

## Question

How can Vault recognize a lost reply when the reference, grant or share survives longer than its receipt, without keeping a way to test guesses against stored evidence?

## Options

A fresh resource ID cannot identify a repeated request. A receipt alone loses the link when a Workspace restore retains a later item but restores earlier request history. Kernel Audit is not the deciding transaction and can fail after the owner commits. A request key alone cannot prove which public inputs the caller originally chose. The current fields can change. A digest of a submitted value would let somebody test guesses outside Vault. A separate ledger would have to duplicate the owner's restore and retention decisions.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, Protocol A-PRT-101 through A-PRT-109, Vault A-VLT-4, A-VLT-6, A-VLT-23 and A-VLT-30, Storage A-STO-42 and Evidence A-EVD-4 apply.

## Choice

Use the Server grant command's receipt, allocation and current-result pattern. Write the identity of the request and the digest of its non-secret input with the new row. Check the caller before disclosing a result or a conflict. Only the unlocked Vault can compare the submitted fields with the original active version. Use current consent and membership for a share. The consumer of a grant still checks its current limits and ending.

## Premises

The owner commits the row and receipt together. A separate administration event can be absent. The initial value can be replaced or withdrawn. Restore carries the complete winning record, including an ending. A portable history confers no authority. No earlier record identifies the request reliably enough for a backfill.

## Effects

- `docs/core/retained-format-register.json`: Vault reference metadata, use and administrative Audit; Vault grants; Vault shares. The Core and Workspace `0009_vault_creation_request` and User `0008_vault_creation_request` journals add nullable `creation_request_json` to all three `vault_references` tables, Workspace `vault_grants` and User `vault_shares`. `apps/nanocore/src/storage/schema/vault-{references,grants,material}.ts` reflect those additions. There is no new table, index, uniqueness rule or backfill.
- `apps/nanocore/src/vault/vault-storage.ts`: `vault.reference.create-command`, `vault.grant.create-command` for Workspace grants and `vault.share.create` retain exactly `requestKey` and `inputHash` from their non-secret receipt descriptors. Older and non-command rows keep NULL. `vault-portable.ts` removes these facts from portable history. The existing same-deployment merge copies full rows.
- `apps/nanocore/src/storage/core-write-operation-table.ts`: `defineOwnerStorageOperations` admits Core and named owner reads for the required-receipt Vault grant write. `checkSharedGrant` uses both to check an active Workspace, User and share. Reference creation needs neither exception. The ordinary receipt format, lifetime and callbacks are unchanged.
- `apps/nanocore/src/vault/server-mcp-vault-operations.ts` and `vault-operation-implementations.ts`: `vault.server-mcp-secret-create`, `vault.secret-create`, `vault.user-secret-create`, `vault.grant-create` and `vault.share-create` resolve repeated caller keys before creating another resource. `vault-creation.ts`, `vault-backend.ts` and `vault-unlock-state.ts` keep value comparison inside Vault.
- `apps/nanocore/src/storage/vault-create-replay.contract.test.ts` and `vault-registration.test.ts` check replay and registration. `apps/nanocore/src/contract/worker-connector-delivery.test.ts` checks repeated Server credentials and both grant audiences. The direct Vault fixtures supply caller identities. `apps/nanocore/src/vault/vault-commit-decides.contract.test.ts` injects loss at the deciding write rather than the read-only preflight.

## Reasoning

A missing live receipt is not ordinary expiry. A contradiction or an unproved outcome requires inspection. After ordinary expiry the current owner can still establish the result and compare the public input. When a completed request can no longer be compared because its original value is gone, the key is spent. The comparison neither reconstructs missing content nor renews authority.
