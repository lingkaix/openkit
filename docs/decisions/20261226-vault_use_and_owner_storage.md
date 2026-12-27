---
status: Accepted
id: vault_use_and_owner_storage
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-DROP-OLD-NOW-1226"
discussion: "Vault storage and use records before v0.2.0"
supersedes: "vault_owner_values for old file conversion and vault_claim_and_destinations for temporary holder backfill and parallel storage"
---

# Keep one record per Vault use and store values with the owner

## Question

Which Vault forms should a fresh v0.2.0 deployment accept?

## Options

- Retain the earlier delivery tables, the encrypted file reader and the first-use holder backfill.
- Use the owner database for values and uses, with a holder only for delivery to a Worker or connection program.

## Criteria

A-STO-35, A-VLT-2, A-VLT-7, A-VLT-9, A-VLT-16 and A-VLT-20 require one owner for the value, evidence for each claim and a clear distinction between delivery and holder end.

## Choice

Keep the owner database. Remove injection plans and receipts, their links from use records and the plan resolution path. Remove encrypted file conversion and the backfill of unknown holders. A successful delivery identifies its Worker or connection program. A value used inside Core or shown to a person has no such holder.

## Premises

The first supported deployment starts with a fresh Data Root. No earlier deployment requires conversion.

## Effects

- `docs/core/vault.md` and `docs/core/retained-format-register.json` describe the value, use and holder rules.
- `apps/nanocore/drizzle/` extends the Core, Workspace and User journals. The migrations retain current uses, owner guards, delivery proofs, stop requests and their partial index. They omit obsolete plan uses and clear the unknown holder kind.
- `apps/nanocore/src/vault/` checks the deployment key at unlock and reads values from the owner database. Revocation matches run credentials by grant, and Workspace deletion matches their Workspace lineage.
- `packages/protocol/src/models/audit.ts` and `packages/app-api-schemas/src/vault-use.ts` remove the retired references. `release-notes/v0.2.0-breaking-list.txt` records the change.

## Reasoning

The claim transaction already records the attempted use. A separate delivery proof records arrival. Neither fact needs a second identifier. Recording the holder at claim time also lets Core distinguish a delivery from a use that stays inside Core.
