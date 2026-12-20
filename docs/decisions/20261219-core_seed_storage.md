---
status: Accepted
id: core_seed_storage
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Storage Model to Its Seed Promises

## Question

Which Storage statements pass the Core keep test, and how are they written so that they explain themselves while backup, migration, deletion and authority separation stay checkable?

## Options

1. Move the database, Server store, staging and retention rules to the retained-format register and to NanoCore module documents. Rejected: the register holds families, markers and readers only; it has no rows for the Server work, Communication, Security trigger and generic Core Extension stores, no closed retention-class set, no Item inline threshold and no export rule, and no boundary contract test names these promises, so a move would leave them without an authority.
2. Keep the text as it is. Rejected: it mixes promises with code names, data-root paths, function names, release labels, migration plans and restatements of Sandbox, Policy, Vault, Knowledge and Contract Evolution.
3. Keep every promise, delete mechanism, plans and restatement, replace paths with owner names, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P4, D-P6 and D-P7; root AGENTS.md S-1 (data loss, destructive action and concurrent write ownership stay strict).

## Choice

Storage keeps its principles, scope model, commit and acknowledgement rule, database lifecycle, Server owner map, backup, restore, migration and MOVE rules, source of truth, staging, Item log, retained working storage, image retention, retention classes, agent-data deletion, format markers, Storage Service and external storage boundary, with 120 anchors `A-STO-1` to `A-STO-120`. The headings that other Core documents link (Server Storage Owners, Source Of Truth, Agent Data Retention And Deletion) keep their text.

## Premises

A-1. The retained-format register owns the location, marker and reader boundary of each retained family that it lists, including the separate reader boundaries of scalar SQL columns and marked JSON rows.

A-2. The lifecycle contract transitions W1, W7 and W8 decide restore activation and the Archived precondition of overwrite-restore and deletion.

A-3. `scripts/check-core-write-recut.mjs` checks the placement of SQL writes for mapped authority tables. It does not decide which records must commit together.

## Effects

- `A-STO-1`, `A-STO-15`, `A-STO-90` and `A-STO-117` require review. The independent Workspace tree case in `apps/nanocore/src/lib/store-persistence-scope.test.ts` covers placement only. Rule d of `scripts/check-core-write-recut.mjs` checks SQL placement. The reference and legal hold cases in `apps/nanocore/src/storage/catalog-skill-retention-contract.test.ts` cover specific examples of retention. None decides the complete promise.

- Identity A-IDN-21 links to Storage A-STO-1 for storage independence and the prohibition on moving Workspace data during an ownership transfer. Identity A-IDN-26 keeps the identity and history guarantee.

- Opening: rewritten as owns and does-not-own statements with links to the neighboring owners; the cross-release continuity sentence deleted as a restatement of Contract Evolution Retained Data Continuity, except the reset limit on Worker cleanup, purge and effect replay, kept as `A-STO-105`; the release label deleted.
- Principles: the commit rule, durable-before-reference, projection files and publish-after-commit moved to the new Commit And Acknowledgement section (`A-STO-10` to `A-STO-13`); Workspace independence and backup coverage moved to Storage Hierarchy and the new Backup, Restore, Migration And Move section; the snapshot model rewritten there (`A-STO-29` to `A-STO-33`); retrieval and derived-index text merged into Source Of Truth (`A-STO-47`, `A-STO-48`); the external storage boundary and installed snapshots moved to the new External Git And Object Storage section (`A-STO-111` to `A-STO-117`); the secret sentence merged into `A-STO-119`; the format-evolution sentence deleted as a restatement of Contract Evolution Closed Core, Open Extension.
- Layer 1 summary sentence: deleted as a restatement of the opening.
- Storage Hierarchy: rewritten; the area lists kept as boundary bullets; scope promises are `A-STO-1` to `A-STO-9`; the notebook content-tree and projection sentences deleted as restatements of Knowledge; the physical path-tree sentence merged into the opening.
- SQLite Layers: renamed Databases. Shared helper primitives, the main-thread writer placement, family cutover order and the multi-commit staging rules deleted as mechanism (code and `scripts/check-core-write-recut.mjs`); "production access shrinks to zero" and the supersede note deleted as plan and history; scoped blob namespaces kept as `A-STO-6`; one writer owner as `A-STO-15`; capacity and no-space rules as `A-STO-16` and `A-STO-17`; database scopes kept as prose with optional User metadata, preferences, Workspace lists and indexes separate from required private records; User database isolation, the at-rest rule, the refused open and capture reads of App databases kept as `A-STO-18` to `A-STO-21`; the Storage Service boundary moved to Layer 2 (`A-STO-106`).
- Server Storage Owners: database paths, extension IDs and the release label deleted (data-root layout is code; the register describes listed families only); the owner-to-authority map kept as bullets; Discord and schedule ownership kept; per-owner open, create and failure rules and the cross-owner command rules kept as `A-STO-22` to `A-STO-28`; migration, hot backup, MOVE and deletion rules moved to Backup, Restore, Migration And Move (`A-STO-34` to `A-STO-39`).
- Source Of Truth: kept and rewritten (`A-STO-42` to `A-STO-53`); `A-STO-42` keeps the transaction responsibility for each record class because the register is incomplete. `A-STO-43` keeps database selection at admission. Issue #767 tracks whether a catalog or configuration file head checked on save must also select the admitted revision. The future vector index proposal is outside current intent. the Vault paragraph merged into `A-STO-119`.
- Workspace Creation Staging and Unpublished Workspace Staging: merged; function names, paths, directory mode, rename steps, the memory-store case and the test list deleted as mechanism; the empty-candidate refusal kept in `A-STO-54`; promises are `A-STO-54` to `A-STO-60`.
- Item Log Invariants: rewritten (`A-STO-61` to `A-STO-69`); the wire key replaced by its meaning.
- Persistent Worker Working Storage: rewritten (`A-STO-70` to `A-STO-81`); `A-STO-73` retains the initial shared audience even with no contributors. The work-slot confidentiality statement and "matching image grants no access" deleted as restatements of Policy Shared Sandbox Resource Eligibility and Sandbox Retained Working Volumes; the Sleep And Wake paragraph deleted as a restatement of Sandbox Sleep And Wake; the local-volume backup limit deleted as a restatement of Fault Tolerance Limits; the conformance sentence kept as the contract test target.
- Local Execution Image Supply: rewritten (`A-STO-82` to `A-STO-86`).
- Retention Classes: the closed vocabulary kept; rules are `A-STO-87` to `A-STO-90`; the legal-hold mapping row merged into `A-STO-90`.
- Agent Data Retention And Deletion: the mapping table rewritten as anchors (`A-STO-91` to `A-STO-101`); the default retention sentence from Retention Classes merged into `A-STO-92`; the lifecycle and acceptance paragraph reduced to the not-applicable note and the contract test target.
- Independent Retained Format Markers: rewritten (`A-STO-102` to `A-STO-105`); the shared helper deleted as mechanism; the scalar and JSON reader split deleted (register reading notes); the no-converter sentence deleted as a restatement of Contract Evolution Invariants.
- Storage Scope Direction: the additional-database rule merged into `A-STO-9`; the retrieval sentence merged into `A-STO-48`; the encrypted-file Vault sentence deleted as a restatement of Vault.
- Layer 2 and Shared File Storage: rewritten (`A-STO-106` to `A-STO-110`); the package rollout sentence deleted as mechanism and plan.
- Invariants: separability, owner independence, collections, projection files, derived indexes, snapshot coverage and acknowledgement merged into the sections above; the unknown authority-bearing field rule deleted as a restatement of Contract Evolution Closed Core, Open Extension; the remaining promises are `A-STO-118` to `A-STO-120`; the Git and object storage rules moved to External Git And Object Storage.
- Portable Worker history: merged into Backup, Restore, Migration And Move (`A-STO-40`, `A-STO-41`); the retired export member name deleted as history.

## Reasoning

Every deleted line is mechanism, a path or code name, a plan or history, a field list that the register holds, or a repeat of a promise that its owner already states. The exact database, Server store, retention and Item representation rules stay in Core because no structured owner holds them yet; each such gap is reported to the coordinating deployment. Each kept promise now reads without code, and its anchor lets a contract test name it.
