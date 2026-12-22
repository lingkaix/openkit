---
status: Accepted
id: core_database_service_tables
date: "2026-12-22"
level: L1
decider: Primary of CLEAN-BASE-1222
ruling: CLEAN-BASE-1222
discussion: "CLEAN-BASE-1222 wide migration: one Core database for Server work and Channels, one operation list per owner"
supersedes: none
---

# Keep Server Work and Channel Records in the Core Database

## Question

Where do Server Threads, Turns, Calls, Usage and evidence, and Channel bindings and notifications live after the split service databases and their intent tables were deleted, and how do owner modules register their storage operations?

## Options

- Restore the `server-work` and `communication` databases. Rejected: one Core process writes them together with Core records, so the split needs an intent and receipt ceremony between files and serves no independent owner.
- Keep the tables in Core with their intent tables. Rejected: one transaction already records the product change and its receipt.
- Put the product tables in the Core baseline without intent tables. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P8, and the storage anchors A-STO-9, A-STO-10 and A-STO-14: a separate database needs an independent owner, and one decision commits with its local consequences.

## Choice

The Core baseline carries the 13 product tables with their indexes and triggers unchanged. The `server_work_intents` and `communication_intents` tables are not carried over. Each owner module lists its storage operation bundles in one file under `apps/nanocore/src/storage-operations/`, and the storage worker entry registers these lists.

## Premises

A-1. v0.2.0 is a fresh installation, so no conversion of the former service databases is needed.

## Effects

- `apps/nanocore/drizzle/core/0000_baseline.sql` gains the Server work and Channel tables.
- [docs/core/module-map.json](../core/module-map.json) and [docs/core/module-map.md](../core/module-map.md) add ports P191 to P204.
- `packages/protocol/src/lifecycle-contract.ts` adds Gateway, Channels, Supply, Light Apps and Entry to `CoreOwnerModuleId`, because these modules own storage operations.

## Reasoning

The former split protected nothing that one process and one transaction do not already protect, and it added a state between two files that every reader had to interpret.
