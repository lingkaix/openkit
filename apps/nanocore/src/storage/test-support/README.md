# Storage Test Support

This directory belongs to the storage owner. Its files arrange and read rows directly, for tests of what the storage owner promises.

- `storage-fixture.ts` creates a data root on the current baselines with one Workspace and its members, and gives direct connections to its two databases.
- `local-user.ts` creates the local person directly, for a synchronous test that is not about that creation. A test of the creation uses the production code.

A test outside `src/storage/` arranges its state through a public operation or an operation of an owner. Some older tests outside still use this directory; `STORAGE_TEST_SUPPORT_IMPORTERS` in `scripts/validate-test-governance.mjs` lists them, and the check refuses another one. The list only gets shorter.
