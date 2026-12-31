---
status: Accepted
id: boot_check_waits_and_locks
date: "2026-12-31"
level: L2
decider: SUPERVISOR with C-LEAD-GPT under ENG-FORMAT-GRANT-020-1224
ruling: "SUP-BOOT-CHECK-A-1231 and SUP-BOOT-BUSY-503-1231, extended to every scoped storage step before ready"
discussion: "Boot check finding, December 31, from the red Golden run on amd64"
---

# The boot check of a database has no time limit, and a locked database is unavailable

## Question

What may the start of Core conclude when the check of one database takes long, or when another process holds that database while Core checks, opens, migrates or recovers it?

## Options

- Keep one limit of 250 ms for the check, the inspection and the open of each database. A healthy database that needs longer is withheld until a later start is faster.
- Keep a limit on the work and make it larger. Any fixed value withholds a healthy database that is large enough or lies on a disk that is slow enough.
- Limit only the wait for a lock, and keep reporting a lock at the first check as damage (409). An administrator can then permanently retire a healthy Workspace that another process only held.
- Limit only the wait for a lock, and report a proved lock as temporarily unavailable (503).

## Criteria

Engineering Doctrine D-P4, D-P8 and D-P15, with A-FLT-64 and A-FLT-68. Only evidence about the stored bytes may lead to a lasting refusal or to a permanent action. One Workspace must not stop the others.

## Choice

The last option, for every storage step before Core is ready that belongs to one Workspace, one User or one split Server owner (the Host store and the Server Knowledge store): the integrity check, the inspection, the open, the migration and the recovery. The time that the integrity check needs is never a reason to withhold the database. A lock wait has a limit, at most 250 ms where the start opens a database itself; this bounds one lock wait, not the check or the start. A lock that SQLite reports, with nothing left half done, makes that scope unavailable (503) and never damaged, quarantined or open to retirement as quarantined. A migration that meets a lock and rolls back is such a case. A migration whose rollback also fails is a failed migration (409). No later step takes that outcome back because the rollback itself met a lock. A lock never hides an earlier failure of the same step. When Core cannot tell whether its own change was committed, the result stays unknown: the scope is withheld (503) and is not open to retirement as quarantined, but Core does not call it a lock. The shared Core database is outside this choice: Core cannot start without it, so a lock on it still stops the start.

## Premises

A check reads the whole database, so its duration grows with the data and with the load of the machine. The start runs under the lock of the data root, so only a process outside Core can hold a database at that moment, and that condition can pass. SQLite reports a lock with its own error code. A real check failure, and an error that Core does not know, are different from it. SQLite runs a migration in one transaction, so a rollback that succeeds leaves the database as it was.

## Effects

`apps/nanocore/src/storage/boot-preparation.ts` bounds the lock wait for these scoped databases and no longer measures elapsed work. `apps/nanocore/src/storage/db.ts` passes the lock error on instead of reporting a failed check. `apps/nanocore/src/storage/control-store-errors.ts` holds the one test for a refusal that passes, and it reads error codes only. A step that translates failures passes such a refusal on: the migration and the inspection of a staged Workspace in `apps/nanocore/src/storage/migrate.ts`, the two storage operations that migrate a staged or returned Workspace, and the check of the kept copy of a replaced Workspace, also across the file worker. `refuseScope` in `apps/nanocore/src/bootstrap/readiness.ts` alone turns it into the answer, and it takes precedence over the category that the failed step would record. It does the same for an unknown result of the storage thread. `controlStoreDriverFailure` in `apps/nanocore/src/storage/control-store-config.ts` does not look for a driver code under a failed migration. Proved damage still answers 409, and an unknown failure still withholds the scope as before. This replaces only the clause of the boot scope direction of December 30 that kept 409 for a lock at the first integrity check. A held scope still needs a new start of Core. The release notes name the changed public status.

## Reasoning

The old limit treated a passing condition as a lasting state. It refused healthy data on slower machines, and it hid that a real lock was read as damage. A lock is contention that a later start can clear, so it must not become evidence for a permanent action.
