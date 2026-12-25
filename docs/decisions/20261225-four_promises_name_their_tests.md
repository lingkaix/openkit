---
status: Accepted
id: four_promises_name_their_tests
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 primary of the Knowledge track, a7ef53db
ruling: "Finding f-test-witness-gaps-1221: name the test of each promise that has one, and add a case only where a fault stays unseen; no rule changes"
discussion: "Hygiene review of the rewritten Core: these promises had no test that names them, two of them about authority"
supersedes: none
---
# Four promises name their tests

## Question

A review found that A-FLT-84, A-POL-18, A-POL-75 and A-STO-56 were enforced by review only. Is a test owed for each of them?

## Options

- Write a new test for each promise. Rejected. Faults were put into the code, one at a time. The existing tests caught every fault against A-FLT-84 and A-POL-18, so new tests would repeat them.
- Test the order in which Core closes a private database and gives it its final name. Rejected. Nobody can see that order on the supported platforms, so such a test would only fix how the code is written.
- Add cases only where a fault stayed unseen, and name the tests that exist. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P11 and D-P13; the Keep Test of `docs/core/README.md`.

## Choice

A-POL-75 gets two cases with a running Core: a restricted Thread is closed for an administrator, and the Assistant does not answer an administrator in the private Thread of another person. A-STO-56 gets one case for its second sentence; its first sentence stays with review. A-FLT-84 and A-POL-18 name the cases that existed.

## Premises

1. An administrator may read every private Thread, and the context presets of the server decide where the Assistant answers.

## Effects

- `docs/core/policy.md`: A-POL-18 and A-POL-75 name their tests.
- `docs/core/storage.md`: A-STO-56 names its test.
- `docs/core/fault-tolerance.md`: A-FLT-84 names its tests.

## Reasoning

A promise that only a review protects is lost quietly. A fault put into the code shows whether a test protects it, and this costs less than a second test for the same fact.
