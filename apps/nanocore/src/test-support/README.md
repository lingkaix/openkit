# Test Support

This directory owns explicit reusable NanoCore test fixtures and no production behavior.

## Boundaries

- `retained-tree.ts` owns exact retained-tree and ordinary-file byte comparison for source-preservation tests. `snapshotRetainedTree` keeps the full-entry oracle (type, mode, inode, link count, link target and bytes); `snapshotRetainedFileBytes` keeps the narrower ordinary-file byte oracle. Both compare exact bytes internally, while mismatch text is bounded to the path, size, SHA-256 digest, metadata and first differing offset. Callers assert the `compare` result instead of using `toEqual` on byte-bearing objects.

- `git-repository.ts` seeds a writable Git repository with one resolvable HEAD commit.

- `mcp-http-stub.ts` records HTTP session and Tool activity for Gateway admission, revocation and cleanup tests.

- `worker-files.ts` runs one Task whose Worker leaves a changed file, and reads through public operations which Sandboxes still hold a place and what became of the files, on top of `outside-host.ts`.

- `worker-secret.ts` stores one secret in the Vault of a seeded deployment and starts Core with an Agent whose Workers get it, on top of `outside-host.ts`.

What arranges or reads rows directly belongs to the storage owner, in [`../storage/test-support/`](../storage/test-support/README.md). Support here uses public operations or an operation of an owner; `scripts/validate-test-governance.mjs` checks that.

`entity-ids.ts` allocates shared-codec IDs once for process-local fixture keys. Setup and assertions share those exact allocations. It declares no owner derivation and supplies no cross-process replay authority; process-boundary tests pass the recorded IDs explicitly.

`mcp-tool-policy.ts` constructs explicit synthetic human Tool conditions for tests of the common Policy/Goal/agent pipeline. It neither admits production authority nor reads retired catalog permission lists.

- Generic fixture and state-setup rules are owned by [the test-author role](../../../../docs/roles/test-author.md) (TA-6) and routed through [Testing And Verification](../../../../docs/cookbooks/testing-and-verification.md#fixture-and-test-support-ownership); add shared helpers here only when multiple NanoCore tests repeat the same fixture setup.

## Verification

Before direct NanoCore runs, build its workspace dependencies, NanoCore itself, and `@openkit/retrieval-kernel`. CLI fixtures load compiled NanoCore modules, and retrieval fixtures spawn the local kernel binary.

Run the tests that consume the changed fixture and the NanoCore package test suite.

See [NanoCore README](../../README.md) for the package test model.

## Task Entry Index: Write A Peer Fixture

Use this repository-controlled reading order; it adds no rule.

1. Start with [AGENTS.md](../../../../AGENTS.md), [Testing And Verification](../../../../docs/cookbooks/testing-and-verification.md), and the [test-author role](../../../../docs/roles/test-author.md).
2. Read [NanoHost Runtime And Transport](legacy:docs/specs/20260802-nanohost_runtime_and_transport.md), [NanoHost Transport](legacy:docs/specs/20261116-nanohost_transport.md), [NanoHost OpenShell Gateway](legacy:docs/specs/20261116-nanohost_openshell_gateway.md), and [Worker Control Protocol](legacy:docs/specs/20260703-worker_control_protocol.md) for the external boundary being modeled.
3. Use this guide, the [NanoHost guide](../../../nanohost/README.md), and the [test guide](../../../../tests/README.md) for fixture ownership, admission, and execution.
