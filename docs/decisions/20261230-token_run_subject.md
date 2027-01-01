---
status: Accepted
id: token_run_subject
date: "2026-12-30"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "ENG-FORMAT-GRANT-020-1224, Sprint 9 D18, D19, D20, D36, D80, D139, D140 and D142, LINE-M 77d5c108"
discussion: "RC10 Sprint 9 format and token authority review on 2026-12-29 and 2026-12-30"
supersedes: none
---
# Refuse non-null access-token run subjects before removing the Core column

## Question

How can Core complete the retirement of `openkit_access_tokens.run_subject_json` and its three partial expression indexes without rewriting baseline migration history or turning an unexpected restricted token row into an ordinary access token?

## Options

- Drop the three partial indexes and `openkit_access_tokens.run_subject_json` unconditionally because token issuance already writes SQL `NULL`. Rejected because token rotation and restore copy stored values, so dropping a non-null subject without checking stored rows could widen a restricted credential into an ordinary human or integration token.
- Edit `apps/nanocore/drizzle/core/0000_baseline.sql` in place to remove the column and indexes. Rejected because an existing Core database already records step `0000` and would neither execute the check nor drop the column.
- Append one forward Core migration step (`0019_drop_unused_token_run_subject`) that verifies every `openkit_access_tokens.run_subject_json` value is SQL `NULL` before dropping the three dependent partial indexes and the column, then retire the TypeScript decoders, checks and empty Vault run-token revocation paths. Chosen.

## Criteria

An upgrade must never broaden authority by discarding non-null restriction data on a stored credential, including JSON `null` text or a revoked row ([Identity](../core/identity.md), [Storage](../core/storage.md)). A failed check must leave the database schema, journal and rows unchanged so an operator can inspect the rejected root. Installed databases and fresh data roots must converge through forward journal steps without modifying earlier committed SQL migrations. This Core precondition refusal stays separate from any approved Workspace history retirement so operators can distinguish a blocked Core upgrade from an accepted feature-data removal.

## Choice

Append `0019_drop_unused_token_run_subject` to the Core migration journal while keeping `0000_baseline.sql` immutable. Inside that single forward step, check with a temporary `CHECK (violations = 0)` table that `EXISTS (SELECT 1 FROM openkit_access_tokens WHERE run_subject_json IS NOT NULL)` is zero (following the constraint-check pattern in `apps/nanocore/drizzle/core/0016_policy_restore_narrowing.sql`), drop `openkit_access_tokens_live_run_idx`, `openkit_access_tokens_run_idx` and `openkit_access_tokens_plan_idx`, and drop `openkit_access_tokens.run_subject_json`. Remove the retired `runSubject` schemas, row fields, SQL filters, copy assignments, run-token revocation helpers and empty Workspace deletion Vault seal, while keeping live Workspace closure Vault ending notifications and User-to-Workspace grant revocation intact. Refuse the retired identifiers in NanoCore TypeScript and storage token test fixtures through a structure-refusal fragment.

## Premises

Run-bound OpenKit access-token issuance was removed in [20261227-m2_authority_action_exception_and_restore_p0.md](20261227-m2_authority_action_exception_and_restore_p0.md), which kept fail-closed read checks only until a forward Core migration retired `run_subject_json`; [20261226-configuration_posture_report.md](20261226-configuration_posture_report.md) recorded the historical SQL filter on `listActiveNonRunOpenKitAccessTokenRecordsInTx`, and both earlier decision records remain intact. The prerelease compatibility boundary permits a fail-closed Core upgrade check when unexpected non-null data is refused before any schema or journal mutation.

## Effects

- `apps/nanocore/drizzle/core/0019_drop_unused_token_run_subject.sql` and `apps/nanocore/drizzle/core/meta/_journal.json` append step `19` (`0019_drop_unused_token_run_subject`), proving every `openkit_access_tokens.run_subject_json` value is SQL `NULL` before dropping the three partial indexes and the column.
- The **Core identity, authentication and membership** entry of the [retained format register](../core/retained-format-register.json) records Core `0019` and its upgrade witness.
- Identity (`apps/nanocore/src/auth/access-token.ts`, `apps/nanocore/src/auth/access-token-store.ts`, `apps/nanocore/src/auth/identity-tx.ts`), Channel, Policy, Execution, Storage and Vault remove `ControlAccessTokenRunSubjectSchema`, `runSubject`, `run_subject_json` projections, run-token revocation cascades and the retired Workspace Vault seal guard, while `listActiveNonRunOpenKitAccessTokenRecordsInTx` retains its exported signature without the retired column predicate.
- `scripts/structure-refusals/token-run-subject.json` and `tests/check-structure.test.mjs` refuse `run_subject_json`, `runSubject`, `runSubjectJson`, `ControlAccessTokenRunSubjectSchema` and the retired Vault seal forwarding module in NanoCore TypeScript and `apps/nanocore/src/storage/test-support/worker-environment-fixture.ts`, leaving historical migration SQL and migration contract witnesses outside the production check.

## Reasoning

Verifying `run_subject_json IS NULL` inside the migration step before dropping indexes or altering the table guarantees that SQLite aborts the step on any non-null value—including JSON `"null"` text or a revoked historical run token—without changing existing rows, indexes or journal state. Once the forward migration guarantees the column is absent on every admitted Core database, retaining runtime `runSubject` branches or empty Core token-revocation writes would only preserve dead code and misleading authority checks.
