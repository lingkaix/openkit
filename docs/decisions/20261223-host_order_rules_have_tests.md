---
status: Accepted
id: host_order_rules_have_tests
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, unit of the three red checks; review2-t2-9f15a296f B1"
discussion: "CLEAN-BASE-1222, state-3c-1223.md"
supersedes: none
---

# The order rules of the retired Host check have behavior tests

## Question

The record `checks_retired_with_their_scripts` says that Clippy and the compiler still refuse what the Host check protected. That is true for forbidden calls and private items. It is not true for the rules of `check-host-session-rules.mjs` about order and about guarded tasks. What protects those rules now?

## Options

- Restore the script. Rejected. It read Rust source with regular expressions and fixed one spelling of the code, not its effect.
- Accept the gap. Rejected for the rules that protect a session from an Epoch or a task that has already failed.
- Test the effect of these rules, and name what stays without a check. Chosen.

## Criteria

Engineering Doctrine D-P11 and D-P13, and repository rules V-3, W-13 and P-30.

## Choice

- `member_failure_order.rs` ends an Epoch in each of the four ways: a member exits, `fence`, `stop` and `drop`. At the moment of the failure signal the inspection must be open and the remaining member must run.
- `attempt_task_end.rs` proves that a guarded task ends its session on an error, a panic and a cancellation, and that a reader of a failed result already sees the end. It also makes the real handshake, readiness write, exchange and readiness commit fail, and requires the end of the session each time. The HTTP/2 driver keeps its tests in `live_inspection_tests.rs`.
- No check covers these rules, and a reviewer must look for them:
  1. A new kind of attempt task must start through `spawn_guarded_attempt_task`. The tests know only the five that exist.
  2. Cleanup and task joins of an attempt belong after the attempt is dropped.
  3. `InspectionState::close` must not take the snapshot lock.
  4. `main.rs` must not end a session by hand. The method that the script looked for no longer exists.

## Premises

1. Before these tests, temporary mutations broke each of the four orders and skipped the guard of each of the five tasks, one at a time. The Host tests that ran (377, without the storage, worker, credential, receipt and OpenShell provider modules) noticed only the driver.
2. With these tests, each mutation of an order and of the other four tasks fails the case for it. So do closing the inspection before the signal in each of the four ways, releasing a result before the session ends, and a guard that does nothing when its task is dropped.

## Effects

- `docs/decisions/20261223-checks_retired_with_their_scripts.md`: corrects its Choice and Reasoning about what the compiler and Clippy still refuse. The retirement itself stands.

## Reasoning

A rule about order is a rule about what another part can observe, so a test can observe it too. The four rules without a check are about code that does not exist yet or about where code stands, and the review of 9f15a296f found no violation of them.
