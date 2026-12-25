---
status: Accepted
id: methods_adjust_checks_and_rules
date: "2026-12-25"
level: L1
decider: Track T4 primary (28e5fe96)
ruling: "methods-adjust-units-1217: build five of the eighteen 2026-12-16 method adjustments, close eight without text changes"
discussion: "clean-base-1222/survey-methods-adjust-1225.md comparing method-eval-1216/verdict-methods.md against origin/dev a803536f87"
supersedes: none
---

# Report every repository check result and name only checks that really run

## Question

The 2026-12-16 method review proposed eighteen adjustments to repository checks and rules. After the clean-base refactor and later rulings, five still pointed to real gaps: `pnpm check:repo` stopped at the first failure and hid later independent faults, three rule rows cited the unwired `scripts/gate-summary.mjs`, `P-20` claimed an unbuilt unified write-map check instead of the partial live checks, `R-2` omitted judgment on reading, and `TA-7` did not explicitly protect a sole live witness or keep real product failures red. How should those five items be settled?

## Options

- Keep `package.json` `check:repo` chained with `&&` and wire `scripts/gate-summary.mjs` into CI beside `scripts/ci-l0-l2.mjs`. Rejected: the `&&` chain hides independent static faults until earlier ones are repaired, and `scripts/ci-l0-l2.mjs` with `scripts/release-tests.mjs` already enforces CI shard, file, and case execution completeness.
- Rewrite all thirteen still-missing items from the 2026-12-16 review into `AGENTS.md` and `docs/roles/`. Rejected: eight are already covered by existing rules or replaced by current sprint practice, and adding prose without a new check or distinct duty conflicts with `D-P12`.
- Run all independent `check:repo` steps in one runner that marks blocked dependents not run, retire unwired `scripts/gate-summary.mjs` in favor of `scripts/ci-l0-l2.mjs` plus judgment, align `P-20` and `R-2` enforcement with what actually runs, and add the two witness and product-fault sentences to `TA-7`. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P5, D-P6, D-P11, D-P12, D-P13, and D-P14; repository rules `Q-2`, `V-3`, `V-7`, `P-12`, `P-20`, `P-29`, and `P-30`.

## Choice

- `scripts/check-repo.mjs` runs the same 25 checks sequentially in declared order, continues across independent failures, marks checks whose declared build prerequisite failed as `NOT RUN`, prints a short failed list, and ends with `check:repo exit=N` matching its exit code.
- `scripts/gate-summary.mjs`, `tests/gate-summary.test.mjs`, and its entry in `scripts/README.md` are deleted. `V-3`, `P-29`, and `BU-7` name `judgment + check:scripts/ci-l0-l2.mjs` for CI shard, file, and case completeness.
- `P-20` drops the claim that an unbuilt write-map check enforces all durable writes and names `check:scripts/check-lifecycle-contract.mjs + check:scripts/check-storage-path.mjs (partial) + judgment`.
- `R-2` adds `+ judgment (reading)` beside the index currency check.
- `TA-7` requires keeping the sole witness of a live safety, permission, recovery, or stays-deleted rule until its replacement passes, and leaving a case that exposes a real product fault red.

## Premises

1. `scripts/ci-l0-l2.mjs` (`requireShardResults`) and `scripts/release-tests.mjs` (`verifyExecutionInventory`, `verifyCoveragePartitions`, `guardedExecution`, `runLatencyTests`) already fail CI on missing shards, missing or duplicate files and cases, failed setup or teardown, and undeclared skips, while `scripts/gate-summary.mjs` had zero production callers.
2. External pre-push and landing scripts read the exit status and trailing `check:repo exit=N` line of `pnpm check:repo`.
3. Sequential execution preserves shared-machine memory bounds and clean-tree wall-clock time.

## Effects

- `package.json` (`check:repo` script only) and `scripts/check-repo.mjs` (plus `tests/check-repo.test.mjs`, `tests/generated-freshness.test.mjs`, `tests/biome-check.test.mjs`, and `scripts/README.md`): run all independent repository checks in one pass and report blocked dependents as not run.
- Deleted `scripts/gate-summary.mjs`, `tests/gate-summary.test.mjs`, and the `gate-summary.mjs` line in `scripts/README.md`.
- `AGENTS.md`: updated `R-2`, `V-3`, `P-20`, and `P-29`.
- `docs/roles/builder.md`: updated `BU-7` enforcement from `scripts/gate-summary.mjs` to `judgment + check:scripts/ci-l0-l2.mjs`.
- `docs/roles/test-author.md`: added two sentences to `TA-7` for sole live witnesses and real product faults.
- Regenerated `docs/core/truth-index.json` and `skills/openkit-ops/scripts/openkit` (which bundles root `package.json`).

## Reasoning

Rule tables mislead readers and auditors when `Enforced-by` points to unwired or unbuilt checks, and a short-circuiting `check:repo` hides later static faults behind the first failure. Replacing the inline shell chain with one small dependency-aware runner and aligning the four affected rule rows closes the real gaps without adding new checks, new rule IDs, or unused prose.
