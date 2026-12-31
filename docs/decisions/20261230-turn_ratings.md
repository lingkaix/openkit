---
status: Accepted
id: turn_ratings
date: "2026-12-30"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "ENG-FORMAT-GRANT-020-1224, Sprint 9 D20, D21, D36, D65, D66, D67, D68, D71, D72, D78, D79, D141 and D142, LINE-M 77d5c108"
discussion: "RC10 Sprint 9 format and Turn rating retirement review on 2026-12-29 and 2026-12-30"
supersedes: "s3_storage_formats_and_lifetime (only Choice item 5 and the turn_feedback bullet in Effects)"
---
# Retire Workspace Turn ratings in one forward migration and keep the operation retired

## Question

How should OpenKit retire Workspace Turn ratings (`turn_feedback`, `records/turn-feedback.jsonl` and `turn.feedback`) after the engineer removed the Turn rating feature, without rewriting prior migration history, leaving an unowned table or export reader, or disturbing independent Artifact Review, receipts, Audit and Thread privacy?

## Options

- Drop `turn_feedback` only from Web controls or keep a passive SQLite and export reader without a forward Workspace migration. Rejected because existing Workspaces would still retain unowned rating rows, export `records/turn-feedback.jsonl` or re-merge ratings during restore after the product feature was removed.
- Edit `apps/nanocore/drizzle/workspace/0013_s3_storage_formats_and_lifetime.sql` in place or erase `turn.feedback` from `scripts/operation-stability.json`. Rejected because existing Workspace databases already record step `0013` and would not drop the table, while deleting the operation identity violates permanent operation-history tracking ([Contract Evolution](../core/contract-evolution.md)).
- Append one forward Workspace migration (`0019_drop_turn_feedback`) that drops both `turn_feedback` indexes and the `turn_feedback` table, remove the History copy/export/merge entries and schemas, retire `turn.feedback` in `scripts/operation-stability.json`, and refuse the retired table and export path in production checks. Chosen.

## Criteria

An incompatible prerelease data removal requires explicit format approval and operator visibility, must keep earlier migration steps immutable, and must preserve current authority, independent Artifact Review, idempotency receipts, Audit and private Thread isolation ([Storage](../core/storage.md), [Contract Evolution](../core/contract-evolution.md)). A retired App API operation must keep its permanent identity tombstone and answer authenticated stale requests with `unsupported_operation` just like an unknown operation (`A-EVO-44`). This Workspace feature-data removal stays recorded separately from [20261230-token_run_subject.md](20261230-token_run_subject.md) because Core `0019` refuses unexpected non-null data rather than discarding populated history.

## Choice

Append `0019_drop_turn_feedback` to the Workspace migration journal while keeping `0013_s3_storage_formats_and_lifetime.sql` immutable. Inside that single forward step, drop `idx_turn_feedback_turn_request`, `idx_turn_feedback_turn_ordinal` and `turn_feedback`. Remove the Turn feedback reader, writer, schema, storage bundle, `apps/nanocore/src/history/history-copy.ts` table/verify/restore/export entries (`records/turn-feedback.jsonl`), App API schemas, protocol metadata (including the now-unreachable opaque `childOwner: 'turn'` scope variant and `findTurn` helper while preserving `readTurnLineage` and `addressed-turn`), default Policy entry and Web operation disposition. Mark `turn.feedback` as `"state": "retired"` in `scripts/operation-stability.json` and refuse `turn_feedback`, `records/turn-feedback.jsonl` and the retired feedback modules in production structure checks.

## Premises

The engineer removed the Turn rating feature, leaving `turn_feedback` and `records/turn-feedback.jsonl` with no product consumer, and approved retiring Turn rating history within the prerelease compatibility boundary (`LINE-M` `77d5c108` under `ENG-FORMAT-GRANT-020-1224`). Artifact Review (`artifact_reviews`), unrelated `idempotency_requests` receipts and `audit_events` live in separate tables and remain authoritative for review feedback, replay and evidence.

## Effects

- Only Choice item 5 and the `turn_feedback` bullet in Effects of [20261228-s3_storage_formats_and_lifetime.md](20261228-s3_storage_formats_and_lifetime.md) are superseded; that decision remains intact in all other respects.
- `apps/nanocore/drizzle/workspace/0019_drop_turn_feedback.sql` and `apps/nanocore/drizzle/workspace/meta/_journal.json` append step `19` (`0019_drop_turn_feedback`), and the **Turn feedback submissions and clears** entry of the [retained format register](../core/retained-format-register.json) records the historical `0013` table and its one-way `0019` retirement boundary.
- `apps/nanocore/src/history/history-copy.ts`, `apps/nanocore/src/history/turn-operations.ts`, `apps/nanocore/src/storage-operations/history.ts`, `apps/nanocore/src/operation-admission.ts`, `apps/nanocore/src/policy/default-policy.ts`, `apps/web/src/app/operation-dispositions.ts`, `packages/app-api-schemas/src/turn-operations.ts`, `packages/app-api-schemas/src/index.ts` and `packages/protocol/src/operations.ts` remove `turn.feedback` dispatch, discovery, copy/export/merge entries and the unreachable opaque-Turn scope variant, while `scripts/operation-stability.json` marks `turn.feedback` `"retired"`.
- `scripts/structure-refusals/turn-feedback.json` and `tests/check-structure.test.mjs` refuse `turn_feedback`, `records/turn-feedback.jsonl` and the retired feedback modules in production code while leaving historical migration SQL, the permanent operation tombstone and migration witnesses outside the production scan.

## Reasoning

Dropping `turn_feedback` in a dedicated forward Workspace journal step converges upgraded Workspaces, restored backups and fresh installations on one schema without rewriting step `0013` or carrying dead restore-merge logic. Keeping `turn.feedback` tombstoned in `scripts/operation-stability.json` while deleting its handler ensures stale authenticated clients fail closed with `unsupported_operation` and cannot mutate Workspace state, while Artifact Review, receipts, Audit and Thread privacy continue unaffected.
