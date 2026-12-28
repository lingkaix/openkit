---
status: Accepted
id: executor_copy_and_scan
date: "2026-12-28"
level: L1
decider: LINE-M
ruling: "M7-CUSTODY d6520b79761a, bounded read release a390043d, independent comparison ff3c435e and LINE-Q disposition 6131786c"
discussion: "#1131, M7 independent review of 2188dcb152, findings 1 and 5"
supersedes: "workspace_collection_read_limits (only the ByteStore.delete effect at 20261228-workspace_collection_read_limits.md:39)"
---
# Separate replica verification from executor disposal and enforce the collection limits

## Question

Does a verified reference authorize removal of an executor file, and which limits apply when a transfer has more time than collection?

## Options

- Compare backend names and paths before deleting. Rejected because two names can reach one entry and a replacement can arrive between verification and removal.
- Add a second disposal protocol to the byte store. Rejected because no accepted caller delegates executor disposal to it.
- Use the transfer deadline alone or probe one byte past the remaining allowance. Rejected because either permits work beyond the collection limits.
- Keep verification separate from disposal, and apply the existing collection limits inside the transfer. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8, D-P13 and D-P15; A-STO-42, A-STO-43, A-STO-44 and A-STO-107.

## Choice

The byte store verifies scoped bytes without removing files. The return test disposes of its own separate executor copy only after verification in the canonical store. Collection caps the execution deadline once before resolving the attachment and reads ignore files only up to their admitted length.

## Premises

1. A digest proves content, not independent custody. A linked parent can redirect a read even when the final file is ordinary.
2. The transfer also covers delivery. Its remaining time can exceed the 120-second collection limit.
3. An ignore file can grow after the size check. Rejecting an excess byte after reading it does not undo the read.

## Effects

- `packages/storage/src/byte-store.ts` removes `ByteStore.delete`, `ExecutorCleanupReport` and `cleanupExecutorStoreAfterCanonicalProof`. The lease and scan accounting effects of the earlier decision stand. `packages/storage/src/local.ts` supplies the bounded internal read without changing the public file helpers.
- `packages/storage/src/byte-store.test.ts` retires only the removed API's return expectations. Public `read` and `verify` cover scope, missing and replaced bytes, linked parents and the survival of the canonical and unreturned copies.
- `apps/nanohost/src/workers/workspace_collect.rs` applies `CollectCancelCtx::for_scan` at `execute_collect_direct_with_ctx`, checks the opened file after `read_regular_contents` and reuses a known blob in `hash_or_reuse_fd` without a second type query. The `m7_` cases cover expiry during a live transfer and growth at the read limit. No limit or retained format changes.

## Reasoning

The existing `confined` and `verifyBinding` operations pin path components and check the selected entry before disclosure. `ExecDeadline::with_capped_duration` preserves cancellation and the transfer clock for staging and child waits without changing the parent deadline. The cursor listing already identifies blobs, and the attempt records only blobs it wrote.
