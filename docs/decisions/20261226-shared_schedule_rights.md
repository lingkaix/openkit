---
status: Accepted
id: shared_schedule_rights
date: "2026-12-26"
level: L2
decider: Engineer (ENG-ADMIN-TOKEN-MANAGE-1226)
ruling: "Engineer ruling ENG-ADMIN-TOKEN-MANAGE-1226 (2026-12-26): deployment administrator, signed-in or presenting an administrator Token, may operate and manage every schedule in a shared Thread, also when its author has left; Workspace owners do not gain edit, delete, or start authority."
discussion: "sprint-access section 4.3; review-sprint-access-schedules-1226.md"
supersedes: none
---

# Rights on a schedule in a shared Thread

## Question

Who may pause, edit, start, and delete a recurring schedule in a shared Thread, especially when its author has left the Workspace or its Thread is restricted by a resource Policy, and how are authorship and active execution authority represented in retained schedule records?

## Options

- Overwrite `schedule.responsibleUserId` and `schedule.actor` when an administrator starts another person's schedule. Rejected: losing administrator authority later would leave the starter with lasting author rights while stripping the creator's authorship, and `readRecurringPortableHistory` fails backup and export verification when earlier occurrences belong to the creator.
- Grant Workspace owners edit, delete, and start rights on another member's schedules. Rejected by engineer ruling (`ENG-ADMIN-TOKEN-MANAGE-1226`): only the author and a deployment administrator hold management authority.
- Add a new stored field on `recurring_schedules` for the active starter. Rejected: `schedule.authorization` (`{ userId, revision } | null`) already records the person who explicitly enabled the active revision, so no DDL or new stored column is required.
- Keep `schedule.responsibleUserId`, `schedule.actor`, and SQL column `responsible_user_id` permanently bound to the creator/author, use `schedule.authorization.userId` for the active starter (driving occurrence and expired-range `snapshot.actor.responsibleUserId` and `initiatedBy`), validate per-revision starter consistency in `readRecurringPortableHistory`, separate another person's edits from a revision-checked start, restrict ordinary members (including Workspace owners) to pause-only on other members' schedules, and expose `runsForUserId` plus a redacted `detailsHidden: true` public projection for deployment administrators on unreadable limited shared Threads. Chosen.

## Criteria

D-P4, D-P6, D-P13, and D-P15. A-POL-26, A-POL-30, A-POL-54, A-POL-74, A-POL-75, A-POL-79, A-POL-80, A-POL-104, A-STO-22, A-WRK-19, and A-WRK-20.

## Choice

- **Retained meaning (no new stored field):** On `recurring_schedules`, `responsibleUserId` and `actor` stay permanently bound to the schedule's author; `authorization` (`{ userId, revision } | null`) names the active starter for the active revision (`null` when paused or deleted). Older rows have author equal to starter. Every start increments `revision`. Live binding checks (`scheduleHasAuthoritativeBindingInTx`), snapshot generation (`buildSnapshotFromSchedule`), event admission (`recordEventOccurrenceInTx`, `verifyLivePollCaller`), and portable history verification (`readRecurringPortableHistory`) use the starter for each revision, refusing conflicting starters within the same revision.
- **Shared Thread rights:** The author and a deployment administrator (signed-in or presenting a valid administrator Token, re-verified inside the write transaction) may pause, edit, delete, and start schedules in an open shared Thread. Other members who can read the schedule, including Workspace owners, may pause it with a credential that permits writes. Starting requires active Workspace membership and ordinary Turn authority on the target Thread, as checked by `evaluateTurnStartAuthority` for each run (`A-POL-80`). A start with just the expected revision and next time can change the starter without a pause. An edit by a different person pauses the schedule. Only the current starter or the author of a paused schedule may combine an edit and a start; other managers receive `409 automation_conflict`. Private Threads remain unchanged.
- **Limited shared Threads unreadable to an administrator:** `automation.list` and `automation.update` return a minimal `detailsHidden: true` projection carrying `id`, `workspaceId`, `responsibleUserId`, `runsForUserId`, `status`, `revision`, cadence, and timestamps, omitting `name`, `threadId`, `prompt`, and selectors. Pause, timing edits, and deletion succeed; history, start, and content or target edits are refused (`403 forbidden`).
- **Public contract:** `AutomationRecordSchema` exposes `runsForUserId: UserId | null` on both full and `detailsHidden: true` projections (`null` when paused or deleted). `AutomationOccurrenceSchema.source` and Web history identify a scheduled time (`slot`) or an event (`event`) without exposing event details. The Web Automations screen displays `runsForUserId` beside the author, warns before starting a schedule that runs will use the starter's ordinary Workspace rights, and supports pause, timing edits, and deletion on `detailsHidden: true` schedules.

## Premises

- Every schedule activation increments `revision`, so each `(scheduleId, definitionRevision)` has at most one active starter.
- Retained `recurring_schedules` rows created before this change have `authorization.userId` equal to `responsibleUserId` when active and `null` when paused or deleted.
- Existing tests that previously assumed any Workspace member could delete another member's schedule (`schedules-follow-their-thread.test.ts` and `automation-storage-contract.test.ts`) are updated to match `ENG-ADMIN-TOKEN-MANAGE-1226`.

## Effects

- `docs/core/retained-format-register.json`: recurring schedules, occurrences, and expired ranges.
- `packages/app-api-schemas/src/automation.ts`: `AutomationRecordSchema`, `AutomationOccurrenceSchema.source`.
- `apps/nanocore/src/contract/shared-schedules.test.ts` and `apps/nanocore/src/contract/schedules-follow-their-thread.test.ts`: shared Thread management, activation, and restored history.
- `apps/nanocore/src/storage/automation-storage-ops.ts`
- `apps/nanocore/src/storage/recurring-portable-history.ts`
- `apps/nanocore/src/automation-operations.ts`
- `apps/web/src/screens/automations/AutomationsScreen.tsx`

## Reasoning

Separating authorship (`responsibleUserId`, `actor`) from active execution authority (`authorization.userId`) using existing stored fields avoids any schema migration, keeps author permissions intact if an administrator later loses administrator status, prevents non-author words from running under another person's rights without an explicit start, and preserves backup, restore, and export integrity across author and administrator starter handovers while failing closed on conflicting starters within a single revision.
