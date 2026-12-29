---
status: Accepted
id: test_setup_on_changed_lines
date: "2026-12-29"
level: L1
decider: SUPERVISOR
ruling: ENG-RC10-ORDER-1229, test-write-time-guard-rc10 D1–D7
discussion: "Sprint 10 design confirm, LINE-Q review of 8c01e4437306"
supersedes: "The allowance for new direct row setup in storage tests in 20261224-one_storage_rule_for_tests_and_their_support.md"
---

# Test setup on changed lines

## Question

How can the gate refuse new direct setup while older tests move to owner operations?

## Options

A whole-tree ban blocks unrelated changes while old fixtures remain. A search of added text alone misses a changed value in a call whose path is on another line. A retired-name list would also reject a client proving that a retired operation is refused.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13. Repository rules Q-7 and P-30.

## Choice

The gate checks changed test calls in their surrounding syntax and new test names. Owner helpers still serve repeated setup. A reason on one damage write leaves the other checks in force.

## Premises

The gate has complete history. A storage owner can create valid actors and applications can apply configuration through their public operations.

## Effects

- `scripts/validate-test-governance.mjs` checks direct row setup, configuration writes and review identifiers in test names when `check:repo` runs.
- `scripts/changed-lines.mjs` selects the submitted text and the corresponding changed lines.
- `tests/test-governance-rules.test.mjs` exercises committed, staged and untracked input and the damage boundary.

## Reasoning

A storage test inserted its actor directly at `37538e8eb380`. The persistence smoke test wrote configuration at `0918443df4`. The database upgrade admission suite carried a dated review reference at `0877e85ae9`. The syntax check can identify these edits without treating an adjacent contract citation as a title.
