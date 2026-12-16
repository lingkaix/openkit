---
status: Accepted
id: quality_ci_static_ratchets
date: "2026-12-15"
level: L1
decider: primary (SUPERVISOR) under the quality-ci-1214 brief
ruling: SUP-DEBT-DISPOSITION-1212, quality-ci-1214 brief
discussion: "Quality gate Q4: shrink-only ratchets block in the CI static job"
supersedes: none
---
# Wire Shrink-Only Quality Ratchets into the Static Repository Gate

## Question

How does the static repository gate reject growth in module dependencies, object-model sharing, truth-index findings, and NanoCore raw-SQL writes without keeping two copies of the same count or turning diagnostic structural signals into a gate?

## Options

- Keep the convergence ratchet's aggregate equality comparison for module dependencies and the object model. Rejected: it duplicates their identity-keyed baselines and fails on improvements until a second aggregate count is edited.
- Make the D4-D7 structural signals blocking. Rejected: they are report signals without an accepted blocking oracle or baseline.
- Run the module-dependency and object-model identity ratchets directly in `check:repo`, keep the convergence comparison only for counts that have no finer ratchet, and print D4-D7 as one non-blocking trend line. Chosen.

## Criteria

- Engineering Doctrine D-P6, D-P11 and D-P13; AGENTS.md Q-7, V-3 and DM-1.
- The quality-ci-1214 acceptance check: each added gate blocks growth, every baseline is shrink-only, and red and green fixtures prove each gate.

## Choice

`check:repo` runs `scripts/check-module-deps.mjs`, `scripts/check-object-model.mjs`, and `scripts/check-convergence-ratchet.mjs` before its two final Vitest contract checks. The module-dependency checker remains identity-keyed, so a replacement edge fails even when the total count is unchanged. The object-model checker remains identity-keyed for multiple-writer facts and holds, with typed-refusal floors. The convergence checker compares only truth-index and NanoCore raw-SQL-write counts with `docs/core/convergence-baseline.json`; after a passing comparison it prints one non-blocking trend line with the D4-D7 item counts.

## Premises

- At the branch base the module-dependency identity baseline passes at 6,557 private imports, 2,175 wrong-direction edges, 214 cycle edges, and 10 Rust-direction edges.
- At the branch base the object-model identity baseline passes at 22 multiple-writer facts and 4 holds without an exit.
- The truth-index counts are 10 duplicates, 4 stale entries, 0 orphans, and 1 concept without a test. The measured NanoCore raw-SQL-write count is 892.
- D4-D7 are diagnostic structural signals; `scripts/check-structure.mjs` already owns their detectors and never gates them.

## Effects

- `package.json`: the static `check:repo` chain gains the module-dependency, object-model, and convergence gates.
- `scripts/check-convergence-ratchet.mjs`: the duplicate module-dependency and object-model aggregate equality comparisons are removed; truth-index and test-governance comparisons remain, and the structural signal trend line is printed after success.
- `docs/core/convergence-baseline.json`: the duplicated module-dependency and object-model count entries are removed; `test-governance.nanoCoreRawSqlWrites` shrinks from 1004 to 892.
- `scripts/README.md` and `docs/core/module-map.md`: the check ownership and diagnostic-count wording is aligned.
- `tests/check-module-deps.test.mjs` and `tests/check-convergence-ratchet.test.mjs`: fixtures prove count-preserving edge rejection, shrink-only convergence behavior, and the non-blocking trend line.

## Reasoning

One mechanical owner per count prevents improvement from becoming a failure in a second aggregate store while preserving a blocking gate against growth. Identity keys are stronger than aggregate totals because they show which dependency, writer, hold, or refusal changed and prevent one removal from paying for an unrelated addition. Truth-index findings and NanoCore raw-SQL writes have no finer baseline owner, so the convergence ratchet remains their single comparison. D4-D7 stay visible as a trend because their current values are useful for audits, but they are not precise enough to block a change by themselves.
