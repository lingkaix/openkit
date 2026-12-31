---
status: Accepted
id: boot_check_waits_and_locks
date: "2026-12-31"
level: L2
decider: SUPERVISOR with C-LEAD-GPT under ENG-FORMAT-GRANT-020-1224
ruling: "SUP-BOOT-CHECK-A-1231 and SUP-BOOT-BUSY-503-1231"
discussion: "Boot check finding, December 31, from the red Golden run on amd64"
---

# The boot check of a database has no time limit, and a locked database is unavailable

## Question

What may the start of Core conclude when the check of one database takes long, or when another process holds that database?

## Options

- Keep one limit of 250 ms for the check, the inspection and the open of each database. A healthy database that needs longer is withheld until a later start is faster.
- Keep a limit on the work and make it larger. Any fixed value withholds a healthy database that is large enough or lies on a disk that is slow enough.
- Limit only the wait for a lock, and keep reporting a lock at the first check as damage (409). An administrator can then permanently retire a healthy Workspace that another process only held.
- Limit only the wait for a lock, and report a proved lock as temporarily unavailable (503).

## Criteria

Engineering Doctrine D-P4, D-P8 and D-P15, with A-FLT-64 and A-FLT-68. Only evidence about the stored bytes may lead to a lasting refusal or to a permanent action. One Workspace must not stop the others.

## Choice

The last option, for the integrity check of a Workspace database, a User database and a split Server owner database (the Host store and the Server Knowledge store). The time that this check needs is never a reason to withhold the database. SQLite waits at most 250 ms for a lock before it reports one; this bounds one lock wait, not the check or the start. A lock that SQLite reports for this check makes that scope unavailable (503) and never damaged, quarantined or open to retirement as quarantined. The shared Core database is outside this choice: Core cannot start without it, so a lock on it still stops the start. This record promises nothing about a lock that a migration meets.

## Premises

A check reads the whole database, so its duration grows with the data and with the load of the machine. The start runs under the lock of the data root, so only a process outside Core can hold a database at that moment, and that condition can pass. SQLite reports a lock with its own error code. A real check failure, and an error that Core does not know, are different from it.

## Effects

`apps/nanocore/src/storage/boot-preparation.ts` bounds the lock wait for these scoped databases and no longer measures elapsed work. `apps/nanocore/src/storage/db.ts` passes the lock error on instead of reporting a failed check. `apps/nanocore/src/bootstrap/readiness.ts` classifies it with the same test that public operations use. Proved damage still answers 409, and an unknown failure still withholds the scope as before. This replaces only the clause of the boot scope direction of December 30 that kept 409 for a lock at the first integrity check. A held scope still needs a new start of Core. The release notes name the changed public status.

## Reasoning

The old limit treated a passing condition as a lasting state. It refused healthy data on slower machines, and it hid that a real lock was read as damage. A lock is contention that a later start can clear, so it must not become evidence for a permanent action.
