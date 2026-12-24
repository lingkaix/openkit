---
status: Accepted
id: main_loop_numbers_are_a_reference_for_rc6
date: "2026-12-24"
level: L2
decider: engineer
ruling: ENG-RC6-METRICS-REFERENCE-1224
discussion: "CLEAN-BASE-1222 ci-clock-asserts-1224, after SUP-MAIN-LOOP-LATENESS-1224"
supersedes: none
---

# For rc6 the main-loop numbers are a reference, and the latency job does not fail on them

## Question

The required latency job used to fail when Core's main-loop delay was over 20 ms at 99 % or 50 ms at 99.9 %. The later target is 3 ms and 10 ms, measured as lateness. The engineer ruled that for rc6 those percentiles are reference values, not a release condition. What does the required job fail on?

## Options

- Keep failing the job over 20 ms and 50 ms. Rejected. That keeps a release condition the engineer removed for rc6.
- Fail the job over the target of 3 ms and 10 ms. Rejected. That target is not a condition of the merge, and three valid runs are still due after 12:00Z.
- Print the numbers, name a miss, and fail only when the job selects no case or the probe took no sample. Chosen.

## Criteria

A red required job has to mean that the measurement did not run. A percentile that is only a reference may be printed and named. It may not fail the run. The choice is limited to rc6.

## Choice

- The probe runs on the main thread of the started Core.
- The job prints raw p99, p99.9 and max, and the lateness. Lateness is the measured timer gap minus the scheduled timer interval of 1 ms.
- An empty Node process on the same machine, for the same duration, is printed beside that result and is not subtracted.
- The print compares the numbers with 20 ms and 50 ms, and with the target of 3 ms and 10 ms, and names a miss.
- The job fails when it selects no case, or when the Core probe took no sample. It does not fail on the percentiles.
- This loosening is limited to rc6.

## Premises

1. `docs/decisions/20261220-isolate_nanocore_latency.md` put the measurement in a dedicated job. That choice stays.
2. On this machine an idle Node process reports a raw p99 near 1.08 ms, because `monitorEventLoopDelay` counts its own 1 ms interval. The promise of 3 ms and 10 ms is the lateness, not that raw gap.
3. One earlier run measured the test process, not the started Core. That number is not a Core measurement.
4. ENG-RC6-METRICS-REFERENCE-1224 says the main-loop p99 and p99.9 are reference values for rc6, not a release condition.

## Effects

- `apps/nanocore/src/contract/main-loop-stays-free.test.ts` reports the numbers and fails only when the Core probe took no sample.
- `scripts/release-tests.mjs` still fails the job when it selects no case.
- The 20 ms / 50 ms limits and the 3 ms / 10 ms target stay written down. Neither fails this job for rc6.
- No Core repair is part of this choice.

## Reasoning

Failing the job on a reference number would make a busy runner look like a product fault, and would treat a target that is not yet a merge condition as a release gate. Failing only when the measurement did not run keeps the empty-list defect closed. The printed miss keeps the numbers visible until the three quiet-machine runs and the later ruling.
