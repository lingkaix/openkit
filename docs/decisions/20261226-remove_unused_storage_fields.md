---
status: Accepted
id: remove_unused_storage_fields
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-DROP-OLD-NOW-1226, 2026-12-26"
discussion: "Review of the six database journals and their current writers before the storage cutover, 2026-12-26"
supersedes: "20261223-retained_format_register_names_what_exists for the unused watermark and 20261222-lifecycle_exclusive_runner for its protected table entry"
---

# Remove unused receipt and NanoHost fields

## Question

Which parts of the stored receipt and NanoHost formats have no current writer or reader that needs them?

## Options

- Leave unused fields in place until a future change. Rejected because the schema would suggest that Core records progress it cannot prove.
- Edit the baseline. Rejected because a database at the current development revision already records the applied journal.
- Append a migration to each affected journal and keep all surviving fields and constraints. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5 and D-P13. Contract Evolution A-EVO-18 and A-EVO-26. Protocol A-PRT-103, A-PRT-106 and A-PRT-109.

## Choice

The six journals lose the unused watermark table and the sequence columns of request receipts and lifecycle commits. NanoHost also loses unused fields of Harness handles, Harness operations and backend sessions. The two tables with checks on removed columns are rebuilt with the surviving constraints, indexes and view. The other drops use SQLite column removal.

## Premises

1. The transaction that writes a request receipt can replace an expired entry for the same key after proof of no earlier effect. No product code prunes receipts by age or writes a watermark.
2. No current index or trigger requires the sequence fields. The removed NanoHost columns carry no current state.

## Effects

- The `drop_unused_fields` migrations of Core, Workspace, User, App, Server Knowledge and NanoHost specify the exact table and column removals. Each journal keeps its previous entries.
- The retained format register removes the unused NanoHost watermark family and updates Core write deciding receipts, Worker participants, NanoHost participant claims, App storage, Server Knowledge and the journal inventory.
- The protected lifecycle table list and the Workspace request history copy list follow the surviving tables. Knowledge checks the receipt and its expiry. Artifact recovery checks the Item, receipt, Review and directory evidence.
- The populated NanoHost upgrade test compares every surviving field. The Memory tests retain both kept and missing receipts before and after expiry.

## Reasoning

The numbered NanoHost migration that drops unused tables provides the precedent. An explicit column projection preserves the data through a rebuild. Comparing the projected rows with every column after upgrade also detects an accidental additional drop.
