---
status: Accepted
id: vault_owner_records
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-HOST-DATA-QUALITY independent GPT review YES at 2decb0e847), ENG-SIGNOFF-VAULT-CHANNEL-1225 and ENG-VAULT-TEXTS-YES-1226, 2026-12-26"
discussion: "Stored format review of 2026-12-26 (review-vault-design-final-1225.md, evidence-vault-values-1226.md), including the membership and restore formats"
supersedes: none
---

# Keep the identity and history of a Vault item in its owner's database

## Question

Which facts must be kept from the time a person joins, an item is added or a grant ends, so that later changes and restores can interpret them?

## Options

- Identify a membership by a revision or time. Rejected because a restore can repeat a revision and two admissions can have the same time.
- Recover creators and endings later from Audit. Rejected because earlier events can lack a target and a separate write can be interrupted.
- Keep the facts with the rows, and give a membership a fresh random identity each time someone joins. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8 and D-P15. A-STO-35, A-STO-42, A-VLT-2, A-VLT-7 and A-VLT-30.

## Choice

The three native journals add the Vault records in the database of the owner. The storage operation that creates an item records its actor. A withdrawal or narrowing records the first ending, its actor and reason with the change it describes. Unknown past actors stay unknown. A restore takes the current memberships when readable and otherwise starts a new membership even for the owner. A removed member who returns gets a new membership too.

## Premises

1. A membership can end and start again while a consent in another database still names it.
2. Older records have a status even when there is no evidence of who made the change.
3. Each owner has an existing transaction boundary and native migration journal.

## Effects

- Core, Workspace and User migration `vault_owner_records` and the corresponding tables under `apps/nanocore/src/storage/schema/`. Each adds `vault_material`, the field, limit, creator and ending columns of `vault_references`, the field, destination, connection and ending columns of `vault_grants`, and the consumer, share, field, path, target, connection, holder, delivery and ending columns of `vault_use_records`. The User journal creates the use table without plan, receipt or backend identifiers.
- Core adds `vault_key_check`, the subscription provider and account slot of a reference, `vault_restores` and `vault_unreturnable_epochs`. User adds `vault_shares`. Workspace adds `workspace_members.membership_id` and `vault_grants.share_id`. The membership index, constraints and deletion trigger survive the backfill.
- `docs/core/retained-format-register.json` records these Vault families, membership and journal boundaries. `apps/nanocore/src/storage/vault-owner-upgrade.contract.test.ts` and `apps/nanocore/src/storage/vault-history.contract.test.ts` exercise the migration and retained facts.

## Reasoning

The owner can preserve facts at the only point when they are known. The same transaction pattern as the evaluation judgement storage operation keeps a first change from being rewritten by a repeat. The existing membership copy operation already knows whether it can carry the live membership. A new identifier there makes that decision independent of clocks and revision history.
