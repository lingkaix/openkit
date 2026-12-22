---
status: Accepted
id: vault_owner_ports
date: "2026-12-12"
level: L1
decider: SUPERVISOR
ruling: SUP-VAULT-PORTS-1212
discussion: "Vault placement and Q-7 owner boundary review"
supersedes: none
---
# Separate Vault authority from physical owner selection

## Question

How do Core, User and Workspace Vault calls reach the admitted file without giving the storage layer authority to issue a grant?

## Options

- Let each caller open files, check admission and reconstruct a grant's origin.
- Give Database one file-selection and transaction boundary. Keep grant decisions, version checks and revocation in Vault. Chosen.

## Criteria

One owner must decide each authority transition. A read must use the admitted generation. The change must not add a private import allowance or permit general access between Identity and Vault.

## Choice

Database selects a current owner file. It reads the live row or executes a bounded local write on a Worker. A location hint cannot prove authority. Vault decides whether a reference, grant and delivery still agree. Identity owns token withdrawal. Workspace deletion asks Vault to seal the selected owner's evidence; a sealed receipt does not prove the end of guest exposure.

## Premises

A grant can refer to a different owner's reference. Core retains delivery evidence, not a tenant authority copy. A tenant revocation can commit before the Core cascade; on restart a live check must still refuse use.

## Effects

`docs/core/module-map.json` assigns `storage/control-product-writer.ts`, `storage/vault-homes.ts` and `storage/vault-home-transaction.ts` to Database. The mutation SQL in `storage/vault-home-writer.ts` and the state writer in `storage/vault-portable.ts` stay in Vault. The following entries change `modules[].ports` and the Database, Vault and Identity rows in `docs/core/module-map.md` **Owners and Ports**. Paths below are relative to `apps/nanocore/src/`.

| Port | Owner and file | Named exports |
| --- | --- | --- |
| P62 | Database `storage/vault-homes.ts` | `CoreDb`, `VaultOwner`, `VaultOrigin`, `vaultOrigin`, `vaultRow`, `vaultRows`, `orderVaultRows` |
| P63 | Database `storage/vault-home-transaction.ts` | `writeVaultHome` |
| P64 | Database `storage/control-product-writer.ts` | `assertControlProductWriter`, `ControlProductPreconditionError` |
| P65 | Database `storage/db.ts` | `openWorkspaceGenerationSqliteForWorker` |
| P66 | Vault `storage/vault-portable.ts` | `makeVaultHistoryInert` |
| P67 | Vault `storage/vault-supply.ts` | `livePlanOrigin` |
| P68 | Identity `auth/access-token-store.ts` | `revokeOpenKitAccessTokenRecord` |
| P69 | Vault `storage/vault-derived-native.ts` | `sealWorkspaceVault` |

`allowedDependencies` adds five exact importer/target exceptions. Each target has one public export. The private-import check still rejects other names.

- Execution `storage/control-store-recovery.ts` → Vault `storage/vault-portable.ts` → `makeVaultHistoryInert` (P66): deactivate retained authority in a private W1 candidate.
- Workspace `storage/workspace-backup-worker.ts` → Vault `storage/vault-portable.ts` → `makeVaultHistoryInert` (P66): remove authority and locators from the private capture before compaction.
- Identity `auth/run-bound-access-token-native.ts` → Vault `storage/vault-supply.ts` → `livePlanOrigin` (P67): verify the original supply before run-bound use.
- Vault `storage/vault-derived-native.ts` → Identity `auth/access-token-store.ts` → `revokeOpenKitAccessTokenRecord` (P68): withdraw only tokens linked to the revoked origin.
- Workspace `storage/workspace-deletion-native.ts` → Vault `storage/vault-derived-native.ts` → `sealWorkspaceVault` (P69): close derived supply on deletion.

`docs/core/convergence-inventory.json` and `docs/core/truth-index.json` follow the current `vault_references` and `vault_injection_plans` schema declarations and their existing witnesses. These citations change no test expectation.

No new `scripts/module-boundary-baseline.json` allowance. The storage-access and Main inventories re-key the owner read. The User open and local transaction move inside Database; neither is a new permission to open a tenant on Main.

## Reasoning

An exact port prevents general-purpose access to another owner's internals. P64 preserves one error identity across the original History callers and the new Database boundary. P66 changes only a private portable copy or a private restore candidate, never the live authority file.

**W-4 finding.** P67 and P68 create a two-way Identity/Vault module dependency. A later Identity/Vault unit should remove one direction, for example by having the composing transaction call the revocation port. This change does not redesign transaction composition or grant either owner general access to the other.
