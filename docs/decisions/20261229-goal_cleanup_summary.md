---
status: Accepted
id: goal_cleanup_summary
date: "2026-12-29"
level: L1
decider: CONNECT-LEAD and LINE-M
ruling: "goal-state-true-rc10 R4 (LINE-M b8aade52, CONNECT-LEAD Conditions 1-8) and LINE-M Phase c review (25bb3d14)"
discussion: "review-goal-state-product-1229.md, review-goal-state-line-m-r3-1229.md, review-goal-state-line-m-3e44-1229.md"
supersedes: none
---

# Expose Goal cleanup summary without internal Host or Sandbox identifiers

## Question

How should `GoalView` communicate that a Goal ended as `failed` because one or more Workers did not confirm stop before the deadline, together with what end was requested and whether cleanup claims are still held, without exposing internal Host, Sandbox, or participant identifiers on ordinary Workspace reads?

## Options

1. Expose stored `disposition.unresolvedIds` directly on `GoalView` so clients count entries and inspect internal occurrence references. Rejected because `unresolvedIds` carries internal participant, Sandbox, and Volume identifiers that belong in Cleanup and Recovery views rather than ordinary Workspace Goal reads, and historical `unresolvedIds` alone cannot distinguish whether cleanup is still held after late settlement.
2. Add a separate retained column or endpoint duplicating failure reason, requesting actor, and live cleanup status. Rejected because it creates a second stored copy of facts already owned by the Goal record, Workspace Audit, Pending Requests, and Execution's single `heldClaimsOfAttempt` barrier query.
3. Add an optional read-only `cleanupSummary` projection (`unconfirmedWorkerCount`, `requestedEnd`, `requestedByActorId`, `requestedAt`, `cleanupStillHeld`) to `GoalViewSchema` derived on demand from stored Goal, Task, Audit, Pending Request, and live Execution barrier facts, keeping internal `disposition.unresolvedIds` storage-only and omitting `cleanupSummary` from leaf Worker reads.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, and D-P15; Core anchors `A-EVO-29`, `A-WRK-37`, `A-STO-124`, and `A-POL-53`; rules DA-1, P-12, and P-13.

## Choice

Add the optional read-only `cleanupSummary` object to `GoalViewSchema` in `packages/protocol/src/models/goal-records.ts` and derive it in `apps/nanocore/src/goals/goal-reader.ts` whenever a non-Worker caller reads a Goal whose `disposition.kind` is `failed` with unresolved cleanup evidence. Keep `disposition.unresolvedIds` internal to stored Goal records (`StoredGoalV1Schema`) and keep `goal.read` non-failing when Host or linked Task proof is unavailable by reporting `cleanupStillHeld: true` and `work_state_unknown`. Record the resulting settled response-schema digest changes for `goal.create`, `goal.read`, and `goal.completion.accept` in `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`.

## Premises

1. A Goal whose stop was requested through `goal.cancel` or `goal.completion.accept` may end as `failed` past the stop bound (`K6`/`G6_`) when Worker cleanup is unconfirmed.
2. Workspace members need to see what end was requested, how many Workers did not confirm stop, and whether cleanup is still held without seeing internal Host or Sandbox identifiers and without retaining a link to Cleanup once cleanup is proven settled.
3. Execution owns live cleanup claims through `heldClaimsOfAttempt`, and Workspace owns Goal, Task, Audit, and Pending Request records; no new retained state, timer, or SQL migration is needed.

## Effects

- `packages/protocol/src/models/goal-records.ts` adds the optional read-only `cleanupSummary` field to `GoalViewSchema` while keeping `disposition.unresolvedIds` on `StoredGoalV1Schema` only.
- `apps/nanocore/src/goals/goal-reader.ts` computes `cleanupSummary` on demand for `failed` Goals with unresolved cleanup evidence and sets `cleanupStillHeld` from live Execution barrier checks or `true` when proof is unavailable or damaged.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt` record the settled output schema changes for `goal.create`, `goal.read`, and `goal.completion.accept` under `A-EVO-29`.
- `skills/openkit-ops/references/using-openkit.en.md` documents `cleanupSummary` on `goal.read`.
- `apps/nanocore/src/storage/goal-lifecycle.test.ts` and `apps/nanocore/src/contract/a-goal-gives-work-to-a-worker.test.ts` verify `cleanupSummary`, hiding of internal occurrence identifiers, and live `cleanupStillHeld` updates after late cleanup.

## Reasoning

Deriving `cleanupSummary` inside the single Goal reader preserves one owner for stored facts and one owner for live Execution claims while keeping public Goal responses free of internal infrastructure identifiers and accurately updating `cleanupStillHeld` as soon as late Host cleanup finishes.
