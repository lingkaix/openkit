# Storage Test Support

This directory belongs to the storage owner. Its files arrange and read rows directly, for tests of what the storage owner promises.

- `storage-fixture.ts` creates a data root on the current baselines with one Workspace and its members, and gives direct connections to its two databases.
- `local-user.ts` explicitly seeds a canonical fixture User, consumes fixture initialization permission, and completes its User layout before using the production recorded-User reader. Synchronous non-lifecycle callers use this fixture rather than the asynchronous boot initializer. Local identity lifecycle tests use the production initializer directly. The fixture supplies no production default or alternate identifier mechanism.

A test outside `src/storage/` arranges its state through a public operation or an operation of an owner. Twenty-one test files there still use this directory; [the decision](../../../../../docs/decisions/20261224-one_storage_rule_for_tests_and_their_support.md) names them as a known gap, and `scripts/validate-test-governance.mjs` refuses another one.
