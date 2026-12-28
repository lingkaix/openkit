# `@openkit/codex-app-server-schema`

This package holds a copy of the JSON Schema of the `codex app-server` messages, as one pinned Codex version generates it. The Codex adapter in [`worker-shim`](../worker-shim/README.md) checks its messages with it. OpenKit's own records are in [`protocol`](../protocol/README.md).

- `generated-schema/` has the generated files. Never edit them.
- `metadata.json` says which package made them, with a checksum for each file, the values that OpenKit relies on, and a decision for each difference in the parts that OpenKit uses.
- `scripts/validate.mjs` checks both.

## Refresh

Refresh only as its own reviewed change, never at a start or in a test.

1. Choose the exact Codex version from the npm registry, not from an installed program.
2. Run the program of that package with `codex app-server generate-json-schema` into an empty temporary directory. Copy the result here and keep `generated-schema/README.md`.
3. Update `metadata.json`. When the registry names no source commit, say so there instead of inventing one.
4. Compare the item discriminants and Turn statuses that the adapter reads from this snapshot. Decide for each changed part that OpenKit uses whether it is compatible, adapted or blocking, and change the adapter when needed.
5. Run `pnpm --filter @openkit/codex-app-server-schema test` and the adapter tests in `worker-shim`.
