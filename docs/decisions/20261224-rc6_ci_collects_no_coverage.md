---
status: Accepted
id: rc6_ci_collects_no_coverage
date: "2026-12-24"
level: L2
decider: engineer
ruling: "ENG-RC6-METRICS-REFERENCE-1224: for rc6 coverage is a reference value and not a release condition; the way by SUP-RC6-COVERAGE-OFF-FALLBACK-1224 and SUP-RC6-COVERAGE-FALLBACK-USE-1224"
discussion: "CLEAN-BASE-1222; plan row coverage-quality-record-1224"
supersedes: none
---

# For 0.2.0-rc.6 the CI runs every test case and collects no coverage

## Question

Since the coverage counts the started Core processes, the full CI fails without a failed case: a report of a process that ends is cut off, and a shard cannot write its coverage. The repair is approved, and no run has proved it for all shards together. For rc6 coverage is a reference value. What does the CI do until the repair is in?

## Options

- Wait for the repair. Rejected. A reference value would then hold the release.
- Let a shard pass when its coverage fails. Rejected. An error of the run outside a case would look the same, and would be hidden.
- Go back to the coverage that did not count the started Core. Rejected. That number says less than the measured one, and the change would have to be made twice.
- Run the same cases under the same guards and collect no coverage. Chosen.

## Criteria

D-P5, D-P11 and D-P13. A check blocks only for what it can decide, and a reader sees which number was measured and which was not.

## Choice

- `OPENKIT_CI_COVERAGE` of the shards and of their merge in the CI workflow is `off`. `on` collects coverage again with the thresholds as they are. Another value stops the job.
- Every shard still collects its inventory and runs every case of it. A failed or missing case, an undeclared skip, an error outside a case, and a missing shard or report still fail. The merge still proves that every case ran exactly once and passed.
- The result of a shard and of a merge says that coverage was not collected.
- The number for rc6 is the one measured in CI run 51528378025 on 208dd579b: 70.16 % of the lines, 71.4 % of the functions, 58.94 % of the branches and 68.45 % of the statements of `apps/nanocore`. It is not exact: 63 reports, 2 to 7 in each of the 12 shards, were cut off, and what they held is not counted. It was measured before the commit of the release.
- Collecting coverage again, with its repair, is the first item of the quality work for rc7.

## Premises

1. The code that collects and merges coverage stays in the repository and keeps its cases.
2. `vitest run --coverage` in a package works as before and still fails below its thresholds.

## Effects

- `.github/workflows/README.md` and `.github/workflows/ci.yml` (jobs `l0-l2-shards` and `l0-l2-coverage`), `scripts/ci-l0-l2.mjs`, `scripts/release-tests.mjs` (`coveredSuite`, `mergeCoveredSuite`) and `tests/release-tests.test.mjs`.

## Reasoning

A number that is only a reference cannot stop a release, and a broken way of measuring it cannot either. Taking the measurement out in one visible place keeps every decision about the test cases exactly as strict as it was.
