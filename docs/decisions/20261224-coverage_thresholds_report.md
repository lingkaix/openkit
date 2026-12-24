---
status: Accepted
id: coverage_thresholds_report
date: "2026-12-24"
level: L2
decider: Engineer
ruling: "ENG-RC6-METRICS-REFERENCE-1224, 12-24 07:15Z: coverage is a quality value for 0.2.0-rc.6 and not a release gate; ENG-QUALITY-METRICS-CI-1224, 12-24 07:27Z: coverage is a signal and never blocks, also after 0.2.0-rc.6; text and details by CLEAN-BASE-1222 primary 6fea68ab"
discussion: "CLEAN-BASE-1222 coverage-gate; plan row coverage-quality-record-1224"
supersedes: coverage_counts_the_core (only that a coverage below its threshold fails the run); rc6_ci_collects_no_coverage (only that the switch of the CI workflow is off)
---

# A missed coverage threshold is reported and does not fail CI

## Question

CI failed a package when its coverage was below the thresholds of that package. The NanoCore number was not yet reliable, and part of it says how a process was measured and not what the cases test. Should a missed threshold stop a change or a release?

## Options

- Keep the thresholds as a gate. Rejected by the engineer: the number is a reference for quality, and work that only raises it gives a user nothing.
- Lower the thresholds or leave sources out until the number passes. Rejected. The number would then say less, and nobody would see the gap.
- Take the thresholds out. Rejected. The distance to them is what the report is for.
- Print the number beside its threshold, name each miss, and let the run pass. Chosen.

## Criteria

D-P5, D-P11 and D-P13. A check may block only for what it can decide. A loss of evidence must still fail.

## Choice

- `OPENKIT_CI_COVERAGE` of the shards and of their merge in the CI workflow is `on` again, because the measurement is repaired (`coverage_of_ended_processes`). `off` keeps its meaning.
- CI prints lines, functions, branches and statements of every package with coverage, each with its threshold, and writes `MISSED` beside each miss. A miss is also a warning of the workflow run. The merge job of a package with shards puts the same table into its summary.
- A miss fails nothing. These still fail: a case that fails or is missing, a skip that is not declared, an error of the run outside every case, a missing shard, report or blob, a set of process counts that some shards gave and others did not, and a run or a merge that gives no number.
- A started process whose coverage report is lost fails nothing either. It is an observation that the number lacks, and a loss can only lower the number. The run names it, and the merge adds the lost reports of all shards and puts them beside the numbers in the log and in the summary. When no shard gave process counts, the merge succeeds and says that the number of lost reports is unknown.
- The values stay where they are: 70 lines, 70 functions, 60 branches and 70 statements in `apps/nanocore`, `packages/core-client`, `packages/config-schema`, `packages/policy-kernel`, `packages/protocol` and `packages/storage`. `vitest run --coverage` in a package still fails below them.
- This has no end date. The number is a signal in every later release too.

## Premises

1. Vitest checks the thresholds only at the end of a run or a merge, so the numbers can be read after a run with the thresholds at zero.
2. The aggregate job requires a successful result of each shard and of each merge. That does not change.

## Effects

- `tests/nanocore-coverage-merge.test.mjs`, `scripts/release-tests.mjs` (`coveredSuite`, `mergeCoveredSuite`), `scripts/coverage-numbers.mjs`, `scripts/vitest-run-errors.mjs`, and the coverage merge job of `.github/workflows/ci.yml`.

## Reasoning

The number is worth reading and is not worth a stop. A silent change would hide that, so the miss stays visible in the log and in the summary, and everything that would mean lost evidence still fails.
