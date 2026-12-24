---
status: Accepted
id: latency_readme_names_the_removed_limits
date: "2026-12-24"
level: L2
decider: engineer
ruling: ENG-RC6-METRICS-REFERENCE-1224
discussion: "CLEAN-BASE-1222 review-main-loop-measurement-da1cf0242 B1"
supersedes: none
---

# The latency README names the 20 ms and 50 ms limits that no longer fail the job

## Question

`docs/decisions/20261224-main_loop_numbers_are_a_reference_for_rc6.md` recorded that the latency job does not fail on the percentiles for rc6. The README and the case comment still spoke of a 3 ms / 10 ms limit that was never the check. Which limit does the README name as no longer failing the job?

## Options

- Leave the README saying only that 3 ms / 10 ms is not enforced. Rejected. That limit was never the check that failed the job.
- Name the removed limits, p99 at most 20 ms and p99.9 at most 50 ms, and say that this holds for rc6. Chosen.

## Criteria

P-12. The effects name the files this clarification changes. The README carries no decision ID. The earlier record stays intact.

## Choice

- `apps/nanocore/README.md` says that for rc6 the required latency job no longer fails when p99 is over 20 ms or p99.9 is over 50 ms.
- The comment of `apps/nanocore/src/contract/main-loop-stays-free.test.ts` says the same.
- The job still prints the numbers and fails only when it selects no case or the Core probe took no sample.

## Premises

1. Before `da1cf0242`, the required case failed over 20 ms at 99 % and 50 ms at 99.9 %.
2. ENG-RC6-METRICS-REFERENCE-1224 makes those percentiles reference values for rc6, not a release condition.
3. The target of 3 ms and 10 ms was never the check that failed this job.

## Effects

- `apps/nanocore/README.md`: the latency-job paragraph names the removed limits p99 20 ms and p99.9 50 ms, and says that for rc6 they no longer fail the job.
- `apps/nanocore/src/contract/main-loop-stays-free.test.ts`: the case comment names those same removed limits.
- The required job remains `node scripts/ci-l0-l2.mjs --latency`, running `src/contract/main-loop-stays-free.test.ts`.
- `docs/decisions/20261224-main_loop_numbers_are_a_reference_for_rc6.md` is unchanged.

## Reasoning

A reader of the README has to see which check was loosened. Naming 3 ms / 10 ms as the unenforced limit hid the limits that used to fail the job. The earlier record stays as landed. This record names the README and the case comment that now say the removed limits.
