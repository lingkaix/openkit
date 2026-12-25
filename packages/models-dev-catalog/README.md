# `@openkit/models-dev-catalog`

This package holds copies of the public model catalog of `https://models.dev`, so Core never contacts that site. NanoCore reads one snapshot, which `apps/nanocore/src/llm/logical-models.ts` names. The older ones stay as they are.

- `snapshots/<date>/api.json` is the catalog.
- `snapshots/<date>/metadata.json` says where and when it was read, its checksums, which provider templates use it, and how its prices compare with those of pi-ai.
- `snapshots/<date>/retired.json` keeps the models that an earlier snapshot has and this one does not. NanoCore uses their last known facts, because a team can still have such a model in its configuration.
- `scripts/validate.mjs` checks the current snapshot against the provider templates and the installed pi-ai version. A price may differ only within the tolerance in the metadata, or when the metadata accepts the difference.

## Refresh

Refresh only as its own reviewed change, never at a start or in a test.

1. Read `https://models.dev/api.json` into a new `snapshots/<date>/`, format it, and write its `metadata.json`.
2. Read the difference, and correct the provider templates when an ID changed.
3. Change the version in `scripts/validate.mjs` and the two paths in NanoCore, and run `node scripts/validate.mjs --write-retired`.
4. Run `pnpm --filter @openkit/models-dev-catalog test`, the NanoCore tests and `pnpm check:repo`.

A new pi-ai version needs a new price comparison in the metadata, also without a new snapshot.
