---
status: Accepted
id: worker_shim_poll_cadence_on_command_completion
date: "2026-12-26"
level: L1
decider: Host and Execution primary
ruling: "After an empty Harness poll the Worker Shim waits the full harnessPollMinimumMs minimum, with at most one early poll per completed command (simultaneous completions coalesce into one wake)"
discussion: "packages/worker-shim/src/lifecycle-deadline.ts (harnessPollMinimumMs), legacy:docs/specs/20260703-worker_control_protocol.md"
---
# Worker Shim empty-poll minimum allows at most one coalesced early wake per completed command

## Question

The archived worker-control specification (`legacy:docs/specs/20260703-worker_control_protocol.md`, Worker Shim Poll) stated an exception-free minimum wait of `harnessPollMinimumMs` (250 ms) after every completed empty (`204`) poll. With multiple concurrent Harnesses sharing one Sandbox integration poll loop, a Harness whose command finishes while the loop is sleeping in `waitPollGap()` must advertise itself ready promptly so its next command (such as a time-bounded `session.close`) does not lose up to 250 ms waiting on an unrelated empty poll. Should the Shim keep the exception-free wait or formalize a bounded completion-triggered early wake?

## Options

- Keep an exception-free 250 ms wait after every empty poll even when a running Harness command finishes during the sleep. Rejected because a busy Harness that finishes right after an empty poll loses up to 250 ms before advertising itself ready to Core, delaying sibling closes and follow-up commands.
- Wake the poll loop on command completion without bounding follow-up empty polls. Rejected because repeated wakes without resetting the latch could create a tight poll loop.
- Keep `harnessPollMinimumMs` (250 ms) as the monotonic minimum wait after an empty poll, while permitting at most one early poll per completed command and coalescing multiple commands that finish before the next poll into a single early wake; every subsequent empty poll with no newly completed command waits the full 250 ms minimum. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, and D-P13; `docs/core/sandbox.md` (`A-SBX-21`, `A-SBX-23`); `AGENTS.md` DM-8 and Q-5.

## Choice

`LIFECYCLE_DEFAULTS.harnessPollMinimumMs` in `packages/worker-shim/src/lifecycle-deadline.ts` owns the empty-poll cadence rule: after an empty (`204`) Harness poll, the Worker Shim waits at least `harnessPollMinimumMs` (250 ms) on the monotonic clock, except that a command settling on any Harness in the Sandbox may wake the sleep early at most once. Because the wake latch resets before each poll request is issued, simultaneous completions coalesce into a single early poll, and every subsequent empty poll with no new command completion waits the full 250 ms minimum. This replaces the archived exception-free empty-poll clause in `legacy:docs/specs/20260703-worker_control_protocol.md`.

## Premises

1. Multiple Harness instances share one private Integration poll loop inside a shared Sandbox.
2. Each completed command produces at most one wake, bounding poll rate strictly by command completion rate rather than allowing an unbounded tight loop.

## Effects

- `packages/worker-shim/src/lifecycle-deadline.ts`: documents the bounded coalesced-wake rule directly beside `LIFECYCLE_DEFAULTS.harnessPollMinimumMs`.
- `packages/worker-shim/src/harness.ts`: maintains the reset-before-poll wake latch (`pollWoken`) in `runWorkerHarness`.
- `packages/worker-shim/src/harness.test.ts`: verifies that simultaneous command completions during an empty poll coalesce into one early poll and that subsequent empty polls enforce the full 250 ms minimum.

## Reasoning

Allowing at most one coalesced early poll per completed command eliminates avoidable latency when a Harness transitions from busy to ready inside a shared Sandbox while preserving bounded monotonic cadence on idle polls and eliminating the conflict with the archived clause.
