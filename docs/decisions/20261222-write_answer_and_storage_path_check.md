---
status: Accepted
id: write_answer_and_storage_path_check
date: "2026-12-22"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: SUP-MECH-OWNER-1222
discussion: "CLEAN-BASE-1222 reviews: a first reply could name another record than the committed one, and moved owners kept a second writer beside their registered operation"
supersedes: none
---

# Build Each Write's Answer From the Request and Check for a Second Storage Path

## Question

How does Core know that a successful write answers for the record that its request named, and that no code writes past the registered operations?

## Options

- Check the answer in each owner's output validation. Rejected: each new operation can leave the check out.
- Store the first answer with the receipt and return it again. Rejected: it copies product data into a receipt and does not test the first answer.
- Let the operation table read the requested record before the handler, build the answer from stored rows, and compare the two. Chosen.
- Find second writers in review only. Rejected: two owners repeated the fault on the day the shape was accepted.
- Forbid database access outside the storage mechanism at once. Rejected for now: owners that have not moved still contain it, so the check starts from their counts, which may only fall.

## Criteria

Engineering Doctrine D-P6, D-P11, D-P13 and D-P15.

## Choice

Every registered write supplies `answer`. A write with a receipt, or one that answers for a stateful lifecycle object, builds its answer from stored rows; a receipted write uses that one projection for its first and every repeated answer. An answer that names another record, or a record that the write did not declare, is an integrity fault and nothing is committed.

`scripts/check-storage-path.mjs` counts database handles, transactions, receipt and audit statements, and imports of the retired client outside their owners. A count that grows blocks the push and `check:repo`.

## Premises

A-1. The operation table runs every registered write in one transaction ([storage_registry_one_shape](20261222-storage_registry_one_shape.md)).

A-2. On the two pushes whose reviews found a second path, the check fails against the counts of the push before each.

## Effects

- `apps/nanocore/src/storage/core-write-operation-table.ts` holds the answer contract.
- `scripts/check-storage-path.mjs`, `scripts/storage-path-baseline.json`, the `check:repo` script and the `pre-push` hook hold the check.

## Reasoning

The requested record comes from the admitted request and the rows before the change, and the answer from the rows after it. The handler supplies neither, so its mistake becomes a refused write.
