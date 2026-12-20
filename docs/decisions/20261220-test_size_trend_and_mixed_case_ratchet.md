---
status: Accepted
id: test_size_trend_and_mixed_case_ratchet
date: "2026-12-20"
level: L1
decider: engineer
ruling: ENG-COHESION-SPLIT-1220, T-TEST-VALUE "文件按内聚拆分"
discussion: "debt-inventory-1220 Group 4 d20-size-limit-trend and the d20 independent review, 2026-12-20"
supersedes: s1_test_support_and_size_ratchet (only the test-file size blocking rule; the test support storage rule remains in force)
---

# Test File Size Becomes a Trend; New Cases in Mixed-Contract Files Block

## Question

Which mechanical check keeps NanoCore test files from growing past cohesion once the engineer ruled that files split by cohesion rather than by a line ceiling, and that file size alone is not a violation?

## Options

1. Keep the 3,000-line blocking rule of `s1_test_support_and_size_ratchet` unchanged. Rejected: the engineer superseded blocking on size; a larger cohesive file is preferred over an arbitrary split (T-TEST-VALUE "文件按内聚拆分"), so a line ceiling blocks exactly the wrong growth.
2. Drop the size measurement entirely and rely on review attention. Rejected: the debt shape then disappears from view while it shrinks, and nothing stops new cases from accumulating in files that already mix several contracts — the growth the cohesion ruling actually prohibits.
3. Report the over-size population and excess as a non-blocking trend line, and block only new case declarations in the mixed-contract test files enumerated by the cohesion survey, against a per-path shrink-only declaration baseline. Chosen.

## Criteria

Engineering Doctrine D-P11 (an observable fact gets a mechanical check) and D-P13 (a check must decide on the failure it guards). AGENTS.md P-30 (a check blocks only after it fails on a real historical miss), Q-7 (the baseline only shrinks, loosening needs independent review), and the owner rule that cohesion, not size, decides splitting.

## Choice

`scripts/validate-test-governance.mjs` no longer reports an error for a NanoCore test file over 3,000 physical lines; it prints the count of such files and their total excess lines to stderr as a non-blocking trend, keeping the stdout JSON contract of `check-convergence-ratchet.mjs` clean. It reports an error when a test file enumerated in `mixedContractTestCases` of `scripts/test-governance-baseline.json` declares more test cases than its baseline. `countTestCases` counts a declaration by shape — a leading case-name literal or a two-or-more-argument call rooted at `it`/`test` — so inline and named callbacks count alike, a parameterized matrix application is not a second declaration, and grouping or hook members never count.

## Premises

A-1. The 20 enumerated files are the mixed-contract test files of the 2026-12-20 cohesion survey (temp/backlog-20261015/evidence/v021/cohesion-survey-1220.md); the other mixed files it names are production modules outside this rule.

A-2. The historical growth example exists: with the parent's 30-case allowance the real `quick-chat.test.ts` passes at ad923ce4a^ and fails at ad923ce4a on its 31st declaration (P-30 replay, recorded in the unit evidence).

## Effects

- `scripts/validate-test-governance.mjs`: size blocking removed; `testFileLineTrend` added; `countTestCases` added; mixed-contract case ratchet added.
- `scripts/test-governance-baseline.json`: `mixedContractTestCases` per-path declaration baselines; the over-3,000-line file baselines removed with the rule they served.
- `tests/test-governance-rules.test.mjs`: table rows for both callback forms, parameterized treatment, computed-name declarations, and the trend measurement.
- `docs/decisions/20261219-s1_test_support_and_size_ratchet.md`: its size rule is superseded by this record; its support storage rule is unchanged.

## Reasoning

The cohesion ruling makes size the wrong blocking instrument and mixed-contract growth the right one: a file that already decides several contracts is where a new undeclared-ownership case hides, while a cohesive large file is acceptable. Blocking declarations rather than lines keeps the rule proportional — deleting and consolidating cases shrinks the allowance in the same change, and a file that splits cleanly leaves the enumeration. Counting by declaration shape rather than callback syntax keeps the ratchet honest against the ordinary `it(name, verify)` style, which the first implementation missed and the independent review caught.
