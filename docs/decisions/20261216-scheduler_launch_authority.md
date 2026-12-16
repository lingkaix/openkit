---
status: Accepted
id: scheduler_launch_authority
date: "2026-12-16"
level: L1
decider: SUPERVISOR
ruling: SUP-RC3-SCHED-PORT-1216
discussion: "P-WEB-1, detached Task dispatch and restart maintenance, SUP-RC3-SCHED-P0-1216"
supersedes: none
---
# Read current Workspace membership for scheduler launch

## Question

How can dispatch and recovery check the original admission when its HTTP request has ended?

## Options

- Keep the request snapshot alive. A timer or restart has no request, and a later queue entry may have a different actor.
- Read Identity directly from Execution. That would add a forbidden dependency direction.
- Use a Policy entry that reads the responsible user's membership through Identity and evaluates the retained credential. Chosen.

## Criteria

Current eligibility and fail-closed authority follow the Identity and Policy models and Engineering Doctrine D-P15. Reusing their existing owners follows D-P6 and D-P8.

## Choice

Policy uses the same keyed Storage Worker read as Pending Request closeout. It evaluates the original scheduler admission inside the resulting generation-bound context. Dispatch keeps that context through preparation and submission. Maintenance obtains a separate read for each open attempt.

## Premises

Main has no synchronous Workspace membership reader. A detached dispatch may outlive request cleanup. The Worker includes the current owner in a keyed membership read. A failed read cannot establish revocation.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` add `withSchedulerLaunchAuthority` to Policy port P57 in `apps/nanocore/src/auth/operation-authorizer.ts`. It uses Identity port P47 and the existing scheduler authority check.
- `scheduler-dispatch-loop.ts` and `scheduler-restart-recovery.ts` consume P57. Dependency directions, baselines, stored records and the Native writer checks remain unchanged.

## Reasoning

The scheduler knows the admitted actor even when the caller has gone away. A fresh read makes that actor's current membership available to the existing decision. Checking for competing preparation again after the read preserves single-flight dispatch without claiming an unpublished Turn.
