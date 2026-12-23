---
status: Accepted
id: retained_format_locations_one_form
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "T2-HOST-PURGE-1222; review2-t2-3b402fdf5 B1 and B2"
discussion: "CLEAN-BASE-1222, unit T2-HOST-PURGE-1222"
supersedes: none
---

# A location in the register of retained formats has one of two forms

## Question

The test of the register read only some of the ways in which rows named their tables and files. A table in another form, or a file inside a group in braces, could be wrong and pass. How does a row name its tables and files?

## Options

- Teach the test every form in use. Rejected. The next new form passes unchecked again.
- Use few forms and refuse every other one. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13.

## Choice

A location names a database and its tables, or a table and its databases. A column is written as `table.column`. A reader is one path for each file. The test refuses a name in another form. It also requires exactly one family for each copy of a NanoHost table in another database, and the NanoHost migration journal in each family with a NanoHost table. This changes descriptions only. No stored format changes.

## Premises

1. The migrations in the repository make every database of a new installation.

## Effects

- `docs/core/retained-format-register.json`, field `predecessorLocation` of the families "Workspace metadata", "Workspace recovery decisions and proofs", "Workspace Knowledge published heads, Proposals and ordered Reviews", "Workspace capture protection", "Core identity, authentication and membership", "Vault grants", "Vault Login quota observations", "Vault refresh-family writer", "Discord bindings, pairing, disclosures and inbound receipts", "Direct Worker environment preparation acceptance", "Worker environment deletion receipts", "User permission decisions", "Candidate sets and selections", "Host desired objects (FORMAT-02)", "Supply catalog per-target publication markers and completion lineage".
- `docs/core/retained-format-register.json`, field `readerBoundary` of the families "Core identity, authentication and membership", "Core bootstrap and default-access settings", "Vault reference metadata, injection plans/receipts, use and administrative Audit", "Worker participants, Harness handles, backend sessions, storage contributors, image settlements and control records", "User command and Thread read receipts", "Light App metadata, business data, Audit and receipts".

## Reasoning

A form that the test cannot read is a gap that nobody sees. Refusing it makes the gap a failure that names the row.
