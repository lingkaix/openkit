---
status: Accepted
id: goal_restore_system_actor
date: "2026-12-28"
level: L2
decider: Engineer grant ENG-FORMAT-GRANT-020-1224 with non-author format review
ruling: "ENG-FORMAT-GRANT-020-1224 and Core anchors A-STO-32, A-POL-77, A-EVO-17"
discussion: "Offline whole-deployment restore attribution for open Goals, 2026-12-28"
supersedes: none
---

# Record the closed system restore actor when offline restore ends an open Goal

## Question

How should offline whole-deployment restore (`openkit-restore`) end captured open Goals without impersonating a human User or leaving unfinished work behind?

## Options

- Impersonate the Goal's responsible User, the Workspace owner, or a synthetic `usr_*` identifier. Rejected because `A-POL-77` forbids attributing an automated interruption to a human User.
- Skip open Goals or delete them during restore. Rejected because `A-STO-32` requires captured unfinished work to end without replay while preserving canonical history.
- Permit a closed system `ActorRef` (`{ kind: 'system', id: 'openkit-restore', responsibleUserId: null }`) solely on forced restore `stopping` (`target_terminal: 'Failed'`) and `disposition` (`kind: 'failed'`) records paired with `reason: 'restored_from_snapshot'`, while keeping `actorId: UserIdSchema` strictly human everywhere else.

## Criteria

Engineering Doctrine D-P4, D-P6, and D-P15; Core anchors `A-STO-32`, `A-POL-77`, and `A-EVO-17`.

## Choice

Extend stored `StoredGoalV1Schema` and public `GoalRecordSchema` / `GoalDispositionSchema` additively with a closed two-member union on `stopping` and `disposition` (`kind: 'failed'` only): the existing human branch carries `actorId: UserIdSchema` and forbids `actor`; the restore system branch carries `actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null }` with `reason: 'restored_from_snapshot'` (and `target_terminal: 'Failed'` on `stopping`) and forbids `actorId` and `completion`. Ordinary human decisions (`accepted`, `cancelled`, `paused`, `intentHistory`, `returnAllowanceChanges`, and card stopping/archiving) remain strictly `UserIdSchema`. Stored `disposition` (`kind: 'failed'`) carries optional internal `unresolvedIds` for `G6_` finalization, while public projections omit both `unresolvedIds` and `stopping.completion`. Drain passes the resolved `ActorRef` through `stopGoal`, `settleGoal`, `stopTask`, `settleTask`, and `closeOutRequests` so single-Workspace restore by an administrator records human `actorId`, offline restore records `openkit-restore`, prior human decisions survive clean stops and forced failures on both early and late `G6_` paths, and pending Gates record one invalidation and one audit event.

## Premises

1. Offline whole-deployment restore runs without an authenticated human session.
2. `moveGoal` validates `stopping` even when `stopGoal` reaches terminal `Failed` in the same transaction, and `disposition` outlives `stopping`.
3. Omitting `actorId` on the system branch ensures older readers fail closed under `A-EVO-17` instead of misreading the actor.
4. Migration precedes Workspace drain during restore, so pre-board backups and living-board captures exercise distinct paths.

## Effects

- `packages/protocol/src/models/goal-records.ts` defines `GoalRestoreSystemActorSchema`, `GoalStoppingSchema`, and the closed human/system union on `GoalDispositionSchema` while omitting `unresolvedIds` and `stopping.completion`.
- `apps/nanocore/src/goals/goal-retained-v1.ts` mirrors the closed union on `StoredGoalV1Schema`, permits stored-only `unresolvedIds` on failed dispositions, preserves `.passthrough()` for unrelated inert extensions, and rejects mixed, missing, or unknown actor combinations.
- `apps/nanocore/src/goals/goal-stop.ts`, `apps/nanocore/src/goals/goal-tasks.ts`, `apps/nanocore/src/goals/goal-commands.ts`, `apps/nanocore/src/goals/goal-decisions.ts`, `apps/nanocore/src/goals/goal-reader.ts`, `apps/nanocore/src/workspace/workspace-drain.ts`, and `apps/nanocore/src/history/gate-closeout.ts` propagate truthful `ActorRef` attribution and explicit drain reason through both early and late finalization paths (so archive never records `restored_from_snapshot`), preserve prior human stops and Gate/command audit records on early and late `G6_` paths, omit internal fields from public reads, and guard against double-ending already-ended pending Gates.
- `apps/nanocore/drizzle/workspace/0009_goal_board_drop_plan_versions.sql` (unreleased pre-board cleanup migration; the restore actor format itself requires no SQL migration) completes non-executed closure (`claim = 'finished'`, `disposition = 'denied-not-executed'`, `disposition_reason = 'goal-cancelled'`) solely for genuine pending unclaimed pre-board `goal.plan.approve` and `goal.completion.accept` requests with no execution evidence, leaves unrelated or non-pending requests untouched, and fails closed atomically if any contradictory pending pre-board Goal request carries claim or execution evidence.
- `docs/core/retained-format-register.json` documents the Goal stopping and disposition reader boundary.
- `apps/nanocore/src/contract/a-restored-goal-records-system-actor.test.ts` and `apps/nanocore/src/storage/goal-restore-finalization.test.ts` verify schema strictness, public projection omission, early and late `G6_` paths (under both archive and restore drain contexts), `0009` pre-board Gate closure and contradictory-row refusal, restore-boundary `cleanup_unresolved` refusal without installation, single Gate ending, offline and single-Workspace restores, and restart stability.

## Reasoning

Keeping `actorId` exclusively human (`UserIdSchema`) and restricting `actor` to the exact closed `openkit-restore` system identity on forced restore failures preserves truthful attribution (`A-POL-77`), backward readability of all existing human rows, and fail-closed rollback safety (`A-EVO-17`) with no SQL migration.
