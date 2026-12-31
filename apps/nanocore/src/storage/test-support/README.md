# Storage Test Support

This directory belongs to the storage owner. Its files arrange and read rows directly, for tests of what the storage owner promises.

- `storage-fixture.ts` creates a data root on the current baselines with one Workspace and its members, and gives direct connections to its two databases.
- `databases-beside-core.ts` opens the Core database or a Workspace database for a test that writes while a Core runs; a write then waits for its turn.
- `fenced-host.ts` fences a Host as Core does after the request of a person, for a test that starts after a part of that decision.
- `local-user.ts` creates the local person directly, for a synchronous test that is not about that creation. A test of the creation uses the production code.
- `held-database.ts` keeps a database locked from outside Core, for a test of what a start does with it.
- `later-release.ts` adds a migration to the shipped ones, for a test of a start that upgrades.
- `delegation-chain-fixtures.ts` arranges pre-update `audit_events` rows (`delegated_by_json = NULL`), damaged `delegated_by_json` values, and pre-update queued Turns without `delegatedBy` for storage-level upgrade/fail-closed tests.
- `direct-task-subject-fixtures.ts` arranges pre-gh-908 Workspace `permission_decisions` rows (human principal / legacy `subject_summary_json`) and inspects stored open Worker Tool `pending_requests` rows for storage-level compatibility tests.
- `main-sqlite-prepare-guard.ts` asserts that an off-Main storage or composition operation executes zero synchronous `better-sqlite3` `prepare` calls on the Main thread.

A test outside `src/storage/` arranges its state through a public operation or an operation of an owner, and no test there uses this directory. `scripts/validate-test-governance.mjs` refuses a new use. A case that needs a state no operation can make belongs under `src/storage/` and must name that state; [the decision](../../../../../docs/decisions/20261224-one_storage_rule_for_tests_and_their_support.md) owns the boundary.
