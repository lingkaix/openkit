---
status: Accepted
id: retained_format_register_names_what_exists
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "T2-HOST-PURGE-1222, second unit; test author disposition of 2026-12-23"
discussion: "CLEAN-BASE-1222, unit T2-HOST-PURGE-1222"
supersedes: none
---

# The register of retained formats names only files and tables that exist

## Question

After the reset of the databases, rows of the register still named source files that were deleted and tables that no database holds. Its test compared the register with pinned text and with a baseline that was deleted too, so it could not see this. What does the register state, and what checks it?

## Options

- Restore the old baseline for the test. Rejected. It describes databases that no longer exist.
- Pin the current text of each row in the test. Rejected. The test then repeats the register and proves nothing about the product.
- Correct the rows, and check them against the applied migrations and the files of the repository. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13.

## Choice

A row names its present reader and owner. The test applies the migrations and reads the tables from the databases. It fails when a NanoHost table has no family or more than one, when a row places a table in a database that does not hold it, and when a file or heading that a row names does not exist. This changes descriptions only. No stored format changes.

## Premises

1. The migrations in the repository make every database of a new installation.
2. No code prunes command receipts or writes `receipt_prune_horizon`, and no production caller writes a guild mention receipt. The rows say so.

## Effects

- `docs/core/retained-format-register.json`, field `readerBoundary` of the families "Workspace metadata", "Thread and Turn records", "Item revisions and stream events", "Workspace recovery decisions and proofs", "Workspace Knowledge published heads, Proposals and ordered Reviews", "Core identity, authentication and membership", "Core permission decisions", "Core Audit, boot Audit and Vault Audit", "Vault Login quota observations", "Vault refresh-family writer", "Worker participants, Harness handles, backend sessions, storage contributors, image settlements and control records", "NanoHost runtime targets", "Core command receipts", "Pending Requests, Workspace receipts and Worker checkpoints", "Discord group publication intent", "Human judgement records", "Candidate sets and selections" and "EvidenceBundle and normalized runtime evidence metadata".
- `docs/core/retained-format-register.json`, family "NanoHost receipt prune horizon": `predecessorOwner` and `readerBoundary`.
- `docs/core/retained-format-register.json`, family "Discord bindings, pairing, disclosures and inbound receipts": `predecessorLocation` and `readerBoundary`.
- `docs/core/retained-format-register.json`, family "Discord Reports guild mention receipts": `predecessorOwner`, `versionMarkerOrIdentity` and `gapOrLimit`.
- `docs/core/retained-format-register.json`, family "Core write deciding receipts and prune horizon": `predecessorLocation`, `predecessorOwner` and `readerBoundary`.
- `docs/core/retained-format-register.json`, family "NanoHost proof of a removed Worker Volume": `gapOrLimit` states the order in which the Host drops proofs, which is the change time of the file.

## Reasoning

A row that names a deleted file misleads the next reader of a stored format. A check against the applied migrations and the repository finds this when it happens, and it needs no copy of the text.
