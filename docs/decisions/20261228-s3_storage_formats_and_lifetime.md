---
status: Accepted
id: s3_storage_formats_and_lifetime
date: "2026-12-28"
level: L2
decider: LINE-M
ruling: "S3-format-verdict-r1.md 2087f3a53330 authorizing S3-455d3800ca83.md §§4.1-4.5 and §§5.1-5.2 under ENG-FORMAT-GRANT-020-1224 and ENG-NO-CEILING-FILE-1228, amended for §4.3 by SUP-S3-GOAL-COMMAND-ANCHOR-1228 (e11a50cd, S3-4.3-goal-command-1228.md 1b1955e12c71)"
discussion: "sprints-rc9, S3 storage formats and record lifetime, 2026-12-28, S3-455d3800ca83.md, S3-format-verdict-r1.md, and S3-4.3-goal-command-1228.md"
supersedes: none
---

# Unify retained storage formats, work authority consumption, call admission proofs, and bounded record lifetime (S3)

## Question

How should NanoCore retain typed authority, finite-use consumption, call admission proofs, Turn feedback, and operational receipts across its six native SQLite stores so that lost replies, finite use, restart, retention pruning, and backup restore or MOVE cannot reinstate spent authority or erase obligations when short-lived evidence expires?

## Options

- Keep independent counters beside `permission_decisions` and rely on `idempotency_requests` presence (`onlyReceiptTells`) and file-based queues (`T/feedback.json`, `artifact.json`) for replay and projections. Rejected because counters drift from proof on dropped edges or restore, receipt pruning can re-run reversed commands, and file queues lose ties or disagree with SQLite history.
- Introduce a separate retention daemon, shadow consumption ledger, or cross-database transaction coordinator. Rejected because adding a second writer or cross-store commit violates single-owner storage boundaries (A-STO-10, A-STO-23, A-STO-28) and fails closed recovery guarantees.
- Unify typed admission/extension codecs, indexed single-source consumption edges (`policy_statement_uses`), XOR call admission proofs (`policy_snapshot_id` vs `admission_decision_id`), relational `turn_feedback`, and bounded 256-key runner-only receipt and expired-grant pruning directly on the existing six owners and serialized Storage Worker. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8, D-P13, and D-P15. Core anchors A-STO-10, A-STO-23, A-STO-28, A-STO-42, A-STO-43, A-STO-44, A-EVO-13, A-EVO-15, A-EVO-16, A-EVO-17, A-PRT-101 through A-PRT-116, A-EVD-3, A-EVD-4, A-EVD-7, A-EVD-8, and A-POL-8, A-POL-83 through A-POL-96. Rules DA-1, DA-2, S-1, S-2, and ENG-NO-CEILING-FILE-1228.

## Choice

1. Every retained aggregate carries a root `schema_version` and at most one bounded `extensions_json` envelope (16 KiB cap, no duplicate JSON keys, no nested `requiredFeatures` or bags). Authority-bearing shapes fail closed on unknown keys; descriptive shapes preserve unknown additive members on rewrite.
2. Light App `app_metadata` removes `schema_json` and redundant title/purpose fields, reading verified immutable `definitions/<sha256>.json` through the content owner and storing typed principal columns on `app_metadata` and `c_*` tables (`drizzle/app/0004_s3_light_app_metadata.sql`).
3. Work-scoped Policy authority separates immutable `work_policy_statements` (with typed selector children and no Plan-era `plan_version_id` or `approval_id` columns), key-only live `scoped_policy_grants`, indexed `work_policy_grant_closures`, and single-source indexed `policy_statement_uses` (`standing_use` and `work_use` unique indexes). For Goals (SUP-S3-GOAL-COMMAND-ANCHOR-1228), the responsible human's committed `goal.create` and `goal.intent.revise` commands invoke one S3 transaction function (`syncGoalDelegationWorkGrantInTx`) on Goal's existing Workspace transaction, reusing the command's single Audit event ID as `grant_id` (and closing Audit link on withdrawal or replacement) while matching Workspace, Goal anchor, `delegationRevision`, `commandRequestId`, `rootCardId`, and founding Audit without adding columns, prohibiting finite counts and external Actions on standing Goal delegations, and keeping `permission_decisions.consumption_count`, dense `1..N` sequences, continuous membership/authority occurrence checks, and surviving restrictions for all applicable work grants.
4. Routine baseline capability calls carry direct `policy_snapshot_id` proof on `capability_calls` paired with `capability.admit` Audit without writing a redundant `permission_decisions` row; all other governed evaluations (authored rules, finite use, approvals, delegations, denials, repairs, and non-call operations) keep linked immutable `permission_decisions` with strict XOR enforcement. Workspace-scoped Tokens target W directly without falling back to C or manufacturing Threads/Turns.
5. Turn feedback moves to relational `turn_feedback(turn_id, ordinal, request_id, ...)` bound to the original request ID so retries after a clear and receipt pruning cannot undo the clear, changed inputs conflict, timestamp ties retain exact ordinal order, and legacy null-requestId history stays read-only.
6. Every receipted command checks durable owner or Audit records rather than `onlyReceiptTells`. Only the private fixed runner statement `executeRunnerIdempotencyReceiptDelete` in `control-store.ts` may delete expired `idempotency_requests` rows, running in bounded 256-key yielding batches on writable open and ordinary writes while respecting `legal-hold` and non-terminal `worker_environment.prepare` pins. User read marks prune only for Workspaces proved gone by Core's exact `storage.workspace-gone:<id>` key, and NanoHost control state prunes only after superseding fenced epochs while rejecting late closed-epoch events.
7. Frozen restore verifies exact consumption prefixes, carries forward later decisions, consumption edges, closures, delivered/uncertain capability calls, and feedback, and refuses contradictory overlaps or unreadable history before swap. MOVE excludes live permits while preserving restrictions and spent/unknown identities.

## Premises

1. The serialized Storage Worker and `ControlStore` blanket lifecycle barrier remain the sole write authority for every native SQLite database.
2. Independent format review (`S3-format-verdict-r1.md`, `2087f3a53330`) verified all five R1 findings against `S3-455d3800ca83.md` §§4.1–4.5 and §§5.1–5.2.
3. Shared Core/Workspace Drizzle journal numbering, `docs/core/retained-format-register.json`, and generated index files serialize through the integration turn.

## Effects

- `TimelinePolicyBadgeSchema` in `packages/app-api-schemas/src/thread-timeline.ts` requires the call ID and accepts a null decision ID only for an allow. History checks the completed call and its admission Audit before reporting a routine allow to a current Audit reader. Web displays that result without a link. The shared Item changes the settled `thread.dashboard` digest in `scripts/operation-stability.json` and the breaking operation list. `thread.timeline` remains release-coupled.
- `docs/core/retained-format-register.json` — The `workPolicyGrants` and `turnFeedback` entries record the Workspace 0013 and User 0009 changes. “Core permission decisions” and “Capability calls and Usage” identify finite uses, admission evidence and ordered routes, including Core 0014. “Core identity, authentication and membership” records the one-way move from `openkit_access_tokens.workspace_ids_json` to `token_workspaces` in Core 0014, including scope checks on restore and administration recovery.
- `docs/core/retained-format-register.json` records the Light App metadata and immutable definition readers at App 0004. The journal changes the stored columns and keeps the baseline kernel format version 1.
- `apps/nanocore/src/storage/retained-format-codec.ts` and `retained-format-codec.test.ts` own the S3 §4.1 aggregate version, duplicate-key, bounded extension, lossless nanosecond, and typed principal codecs.
- `apps/nanocore/src/storage/schema/work-policy.ts`, `apps/nanocore/src/policy/work-policy-grants.ts` (grant writer `syncGoalDelegationWorkGrantInTx` and verifier `verifyGoalDelegationWorkGrantInTx`), `apps/nanocore/src/storage/work-policy-grants.test.ts`, `apps/nanocore/src/policy/policy-copy.ts`, and `apps/nanocore/src/policy/interception.ts` own work statements, live key-only grants, indexed `policy_statement_uses`, routine baseline call classification, and Policy restore/MOVE continuity.
- `apps/nanocore/src/goals/goal-commands.ts` (Goal command writer invoking `syncGoalDelegationWorkGrantInTx` at `goal.create` and `goal.intent.revise` boundaries), `apps/nanocore/src/goals/goal-decisions.ts`, `apps/nanocore/src/goals/goal-stop.ts`, `apps/nanocore/src/goals/goal-task-operations.ts`, and `apps/nanocore/src/goals/goal-tasks.ts` own Goal delegation command anchoring, consumer verification, and Goal/Task closure of work grants.
- `apps/nanocore/src/storage/control-store.ts`, `apps/nanocore/src/storage/receipt-pruning.ts`, `receipt-pruning.test.ts`, and `apps/nanocore/src/storage/storage-worker.ts` own the runner-only `idempotency_requests` DELETE barrier and bounded 256-key yielding pruning.
- `apps/nanocore/drizzle/app/0004_s3_light_app_metadata.sql` and `apps/nanocore/src/generative-kernel/{app-db,app-model,native,records,app-database,migration,app-operations,light-apps-copy}.ts` cut Light Apps over to verified definitions and typed principal columns.
- `apps/nanocore/src/storage/schema/turn-feedback.ts`, `apps/nanocore/src/history/feedback.ts`, and `apps/nanocore/src/storage/turn-feedback.contract.test.ts` own relational `turn_feedback` and its restore preservation.
- `apps/nanocore/src/capability/gateway-storage.ts`, `apps/nanocore/src/capability/gateway-copy.ts`, `apps/nanocore/src/llm/gateway-routes.ts`, and `apps/nanocore/src/runtime/worker-tools.ts` enforce XOR call admission proofs, Workspace-scoped Token routing, routine baseline call exemption, and restore call preservation.
- `apps/nanocore/src/storage-operations/{workspace,files}.ts`, `apps/nanocore/src/hosts/host-fence-storage.ts`, `apps/nanocore/src/runtime/stopped-work-storage.ts`, `apps/nanocore/src/knowledge/knowledge-work-operations.ts`, `apps/nanocore/src/administration/operations-work-operations.ts`, `apps/nanocore/src/history/thread-read-receipts.ts`, `apps/nanocore/src/runtime/worker-control-storage-ops.ts`, and `apps/nanocore/src/storage/s3-lifetime-and-restore.contract.test.ts` eliminate `onlyReceiptTells` and `scanWorkspaceArtifactOrigins` and enforce U/H pruning and closed-epoch late-event rejection.

## Reasoning

Keeping one indexed proof source (`policy_statement_uses`), one verified definition source (`definitions/<sha256>.json`), one relational feedback history (`turn_feedback`), and one runner-only delete path eliminates split-brain state between short-lived receipts and long-lived obligations. Prior art follows PostgreSQL/SQLite write-ahead single-source event logs and controller-runtime generation fencing: expiry is enforced immediately on read, physical cleanup runs asynchronously in bounded batches behind legal-hold and active-pin filters, and restore compares exact prefixes before activation so pre-effect backups cannot erase delivered effects or re-arm spent grants.
