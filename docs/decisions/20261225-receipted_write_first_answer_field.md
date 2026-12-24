---
status: Accepted
id: receipted_write_first_answer_field
date: "2026-12-25"
level: L1
decider: rc7-S2 sprint primary
ruling: "N7-A1 review finding on 13c765bed (rc7-s2-visible-1224)"
discussion: "review-rc7-s2-node5-fixes-1225.md: cascading Goal cancellations need to return the in-transaction affected summary on a fresh commit without opening handler return values to every receipted write"
supersedes: none
---

# Narrow First-Answer Field Exception for Receipted Writes

## Question

How does a receipted storage write return an ephemeral pre-mutation summary computed inside its write transaction (specifically `affected` for `history.goal.cancel` and `history.goal.card.cancel`) without weakening the rule in [write_answer_and_storage_path_check](20261222-write_answer_and_storage_path_check.md) that receipted writes project their first and repeated answers from stored rows alone?

## Options

- Pass `handler`'s return value into `answer.project` for every receipted write. Rejected: any future receipted write could quietly bypass stored-row projection and return an unverified handler value once.
- Store `affected` in the idempotency receipt or in a new SQLite column. Rejected: `affected` is filtered for one caller and is true only at the moment of the write, so it is not a durable fact to store in a receipt.
- Read a separate preview before the write transaction and attach it outside storage. Rejected: introduces a TOCTOU race for callers without a confirmation digest (such as the Goal Coordinator on `goal.card.cancel`).
- Keep `source.written === undefined` for every receipted write's `answer.project`, and allow a receipted write to declare one explicit `answer.freshWriteField` that the operation table merges on a fresh write only, refusing overlap with any field already returned by `answer.project`, guarded by a closed real-registry test. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11, D-P13, and D-P15.

## Choice

Amends the receipted-write answer rule in [write_answer_and_storage_path_check](20261222-write_answer_and_storage_path_check.md) (which remains intact as the default for all receipted writes) with one closed exception:

1. By default, every receipted write still passes `source.written === undefined` to `answer.project` on both its first execution and every replay, and ignores any handler return value.
2. A receipted write that must include one ephemeral write-time fact in its first answer only declares `answer.freshWriteField` (a non-empty top-level property name). The operation table attaches that single field itself on a fresh commit only, omits it on every replay, validates the merged answer through `validateOutput` and `answer.key`, and fails closed with an uncommitted integrity fault (`code: 'integrity', commit: 'not-committed'`) if `answer.project` already supplies that field or returns a non-object.
3. Only `history.goal.cancel` and `history.goal.card.cancel` (for `affected`) declare `answer.freshWriteField`. A test over the real production `storageOperationRegistry` fails if any additional operation declares one.

## Premises

A-1. `affected` is caller-filtered and describes only what the write stopped at the moment it ran, so it is omitted on idempotent replay rather than stored in a receipt.

A-2. The real registry contains 132 receipted writes, of which only `history.goal.cancel` and `history.goal.card.cancel` require this exception.

## Effects

- `apps/nanocore/src/storage/core-write-operation-table.ts` keeps `source.written === undefined` on all receipted `answer.project` calls, adds `answer.freshWriteField`, enforces non-overlap in `buildAnswer`, and exposes `storageOperationRegistry.receiptedFreshWriteFields`.
- `apps/nanocore/src/runtime/goal-commands.ts` declares `freshWriteField: 'affected'` on `history.goal.cancel` and `history.goal.card.cancel` and restores pure stored-row projection in `answer.project`.
- `apps/nanocore/src/storage/write-answer.test.ts` guards default isolation, overlap refusal, replay omission, and the exact two-operation allowlist over the real `storageOperationRegistry`.

## Reasoning

Keeping `answer.project` blind to handler return values preserves the invariant of [write_answer_and_storage_path_check](20261222-write_answer_and_storage_path_check.md) across all 132 receipted writes while giving cascading Goal cancellations an atomic, transaction-consistent `affected` summary on fresh commits and a mechanical gate against accidental expansion.
