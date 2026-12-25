---
status: Accepted
id: main_loop_budget_5_10
date: "2026-12-25"
level: L2
decider: engineer
ruling: ENG-MAIN-LOOP-5-10-1225
discussion: "CLEAN-BASE-1222 main-loop-budget-5-10-1225"
supersedes: "main_loop_numbers_are_a_reference_for_rc6 (only the 20 ms / 50 ms limits and 3 ms / 10 ms target; printing raw and lateness and failing only with no sample stay in force), latency_readme_names_the_removed_limits (only the 20 ms / 50 ms limits in the README and case comment), quality_checks_after_the_clean_base (only the 20 ms p99 and 50 ms p99.9 limits on the validate-main-sync-apis row), lifecycle_exclusive_runner (only the 20 ms p99 and 50 ms p99.9 Main-loop budget figures), and vault_reader_admission (only the 20 ms p99 and 50 ms p99.9 Main-loop budget figures)"
---

# The NanoCore main-loop budget is 5 ms at p99 and 10 ms at p99.9, measured as lateness

## Question

Earlier documents and the latency test compared Core's main-loop delay against two sets of numbers: the former 20 ms / 50 ms limits and a 3 ms / 10 ms lateness target. After measuring current runs and accounting for the ~1 ms probe interval, what is the NanoCore main-loop budget, and what happens when a run misses it?

## Options

- Keep comparing against both the former 20 ms / 50 ms limits and the 3 ms / 10 ms target. Rejected. Two sets of numbers invite ambiguity and treat ~4 ms lateness as a miss even though the engineer judged it essentially on target.
- Set the NanoCore main-loop budget to lateness p99 <= 5 ms and p99.9 <= 10 ms, report raw and lateness against that budget, record any miss as a finding for a repair row, and keep failing the latency job only when it selects no case or takes no sample. Chosen.
- Fail the latency job whenever a run exceeds 5 ms or 10 ms. Rejected. The engineer ruling updates the budget figures without changing the fail rule of the CI latency job.

## Criteria

Engineering Doctrine D-P11, D-P13, and Who Controls What; AGENTS.md DM-1, T-6, and P-12.

## Choice

- The NanoCore main-loop budget is lateness `p99 <= 5 ms` and `p99.9 <= 10 ms`, where lateness is the measured timer gap minus the 1 ms scheduled timer interval. It replaces both the 3 ms / 10 ms target and the 20 ms / 50 ms limits.
- The required latency job (`node scripts/ci-l0-l2.mjs --latency`, running `apps/nanocore/src/contract/main-loop-stays-free.test.ts`) prints both raw numbers and lateness, states the 5/10 ms lateness budget, and names any miss in plain words.
- The fail rule of the latency job does not change: it fails only when it selects no case or the probe took no sample. A miss against the 5/10 ms lateness budget is a finding that gets a repair row.
- `scripts/quality-trend.mjs` continues to read the `core` raw and lateness percentiles from `main-loop-stays-free` without a new trend field.
- NanoHost's own loop limits in `apps/nanohost/` are out of scope and unchanged.

## Premises

1. `ENG-MAIN-LOOP-5-10-1225` (engineer ruling, 2026-12-25) changes the NanoCore main-loop budget to 5 ms at p99 and 10 ms at p99.9, noting that accounting for the ~1 ms measurement interval current runs essentially meet the budget.
2. `monitorEventLoopDelay` counts its own 1 ms timer interval in the raw timer gap, so the budget applies to lateness (`raw - 1 ms`) while raw and empty-process numbers remain printed for transparency.
3. Keeping the job's fail rule unchanged preserves the CI signal against missing measurements while routing percentile regressions through tracked findings and repair rows.

## Effects

- `apps/nanocore/README.md`: the Main Thread Latency section states the 5/10 ms lateness budget, that the job fails only when it selects no case or takes no sample, and that a miss is recorded as a finding that gets a repair row.
- `apps/nanocore/src/contract/main-loop-stays-free.test.ts`: updates the file header comment, case title, miss checks, and output line to state the 5/10 ms lateness budget and name misses in plain words while preserving the fail rule and the `core samples=...` fields read by `scripts/quality-trend.mjs`.
- `apps/nanocore/src/storage/core-write-entry.ts`: updates the `CoreStorageClient` doc comment from `p99 <= 20 ms, p99.9 <= 50 ms` to `lateness p99 <= 5 ms, p99.9 <= 10 ms`.
- `tests/quality-trend.test.mjs`: updates the `readLatencyLog` sample line to include `budget_lateness=5/10ms` so trend parsing stays verified against the exact output format.
- Older decision records (`docs/decisions/20261212-vault_reader_admission.md`, `docs/decisions/20261222-lifecycle_exclusive_runner.md`, `docs/decisions/20261223-quality_checks_after_the_clean_base.md`, `docs/decisions/20261224-main_loop_numbers_are_a_reference_for_rc6.md`, and `docs/decisions/20261224-latency_readme_names_the_removed_limits.md`) remain intact and are superseded only where they set the 20/50 limits or 3/10 target.

## Reasoning

Replacing two outdated pairs of numbers (20/50 and 3/10) with the single engineer-approved 5/10 ms lateness budget gives operators, reviewers, and CI logs one clear threshold while keeping the latency job deterministic and keeping trend parsing intact.
