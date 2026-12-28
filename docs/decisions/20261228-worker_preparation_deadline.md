---
status: Accepted
id: worker_preparation_deadline
date: "2026-12-28"
level: L1
decider: "Supervisor and LINE-M"
ruling: "SUP-M4-CLEANROOM-COMPARE-1228 (a4c5b014), LINE-M f37ac711"
discussion: "M4 preparation after session loss, 2026-12-28"
supersedes: "Only the placement queue deadline references in the unified state model"
---

# Keep one preparation deadline through Worker reservation

## Question

When does a queued Turn start spending its preparation allowance, and what happens if its Host disconnects?

## Options

- Start at admission. A full Host could exhaust the allowance before the Turn can prepare.
- Restart after each connection. Repeated loss could keep preparation open indefinitely.
- Start once the Turn can prepare on an eligible Host and keep the original deadline through reservation.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P15, A-PRT-110/111 and A-FLT-95/96.

## Choice

The third option separates waiting for a place from preparing to use it. A shorter operation limit still applies. A lost connection invalidates inspections for that session. The Turn retains its storage pin while other Turns can use another Host.

## Premises

1. Admission records pending work before a Host is assigned.
2. The [object exchange](20261213-nanohost_object_exchange.md) distinguishes local withdrawal from evidence of remote completion.
3. A preparation can lose its connection after image inspection and before storage reservation.

## Effects

- In `docs/core/lifecycle-contract.json`, P1.rule, H2.exit.deadline and J2.handoff refer to T1 for preparation time.
- T1.guard and T1.exit.deadline cover preparation through reservation. T2.trigger and T2.exit.deadline use that expiry. T3.exit.deadline preserves cancellation while waiting. T5.effects returns a Turn to the queue without assigning a queue deadline.

## Reasoning

The [unified state model](20261212-unify_state_model.md) mentioned a queue deadline that admission does not assign. The preparation owner can bound a wait across reconnects while preserving separate limits on the Turn and on each Host operation. Expiry ends the local wait. An interrupted operation still needs reconciliation when delivery was possible.
