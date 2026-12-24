---
status: Accepted
id: one_writer_and_test_types_block_again
date: "2026-12-25"
level: L1
decider: "SUPERVISOR 2a9b2532 (which rules return, and that a baseline holds the known violations); the author of the change (their form)"
ruling: quality-rules-restore-1224
discussion: "CLEAN-BASE-1222; commit d2bde898f, which deleted the earlier checks"
supersedes: "the row `check-test-types.mjs` in the Choice of 20261223-quality_checks_after_the_clean_base.md"
---

# A second writer of a table and a new type error in a test block again

## Question

The clean base deleted the checks that saw a second module write the same table, and a type error in a test file. Tables got new writing modules on the next two days, and 1,144 type errors stand in test files. In what form do the two rules return on the new structure?

## Options

- Restore the deleted scripts. Rejected. They read an object model and inventories that no longer exist, and the type budget was one number for a package, so a repaired error made room for a new one.
- Wait until no violation is left, then block without a baseline, as the earlier record chose for test types. Rejected. 1,144 type errors and seven tables are left, and new ones enter meanwhile.
- A new script for writers, or a detector in `check-structure.mjs`. Rejected. `check-storage-path.mjs` already finds each write statement, and `docs/core/module-map.json` already says which module owns a file.
- Count what is there now, block what is new, and reuse those two owners. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13; `AGENTS.md` DM-1, Q-2, Q-7, P-30 and V-10.

## Choice

- `check-storage-path.mjs` gets the rule `several-writers`. The baseline holds, for each table that more than one module writes, the number of those modules. The entry belongs to the table, not to a file, so code can move inside a module. A file that writes a table and has no owner, or two, in the module map fails without a baseline.
- `check-test-types.mjs` returns. The baseline holds the number of errors for each package and TypeScript error code. A compile that did not complete fails.
- Both run in `check:repo`. Neither one has a threshold for size, complexity or coverage.

## Premises

1. The rules fail on real misses. Commit `b63f21ca9` (2026-12-23) added a second writing module to `capability_calls` and `usage_records`, and `a10198b08` (2026-12-24) added a fourth to `server_settings`; no check saw them. For test types the miss is the one in `20261221-test_file_typecheck.md`: tests called a deleted function for weeks.
2. The compile of the NanoCore tests needs 7 GB and about 20 s now. It needed about 12 GB when it was kept out of `check:repo`.
3. The check does not see a table name that is computed at run time. Five statements have one.
4. `server_settings` holds one fact for each key, so its count is of modules, not of writers of one fact.

## Effects

- `docs/core/module-map.json`: 19 files that write tables get the owner of their nearest mapped neighbours. The `pathGlobs` of Database, History, Execution, Hosts, Identity, Knowledge and Light Apps change.
- `docs/core/module-map.md`, section Check Semantics: the map also decides who writes a table.
- `scripts/check-storage-path.mjs`, `scripts/storage-path-baseline.json`, `scripts/check-test-types.mjs`, `scripts/test-types-baseline.json`, and `check:repo` and `check:test-types` in `package.json`.

## Reasoning

A baseline keeps known faults in place, which is its price. Without one, the rule waits for the last repair and sees nothing until then. Counting by table and by error code keeps that price small: a repair in one place gives no room in another.
