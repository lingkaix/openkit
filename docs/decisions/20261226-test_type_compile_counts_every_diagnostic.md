---
status: Accepted
id: test_type_compile_counts_every_diagnostic
date: "2026-12-26"
level: L1
decider: sprint-quality primary (QUALITY-LEAD)
ruling: "queue-quality-canary unit 1 (test-type-errors-rest-1226): the check has no error budget any more, the baseline file is gone, every error counts"
discussion: "sprint-quality review round on 9d40ea6de2; REVIEW-HOST-DATA-QUALITY reproduced the false green with the actual checker and compiler in private tmpfs"
supersedes: "20261225-one_writer_and_test_types_block_again.md lines 33 and 45 (the error budget and its baseline file)"
---
# The test-type compile counts every diagnostic of every compile

## Question

`apps/nanocore/tsconfig.test.json` widens `rootDir` so that cross-package source imports compile with the importing package. A diagnostic in a file of another package can then appear in one compile and not in the compile of the package that owns the file, because the two compiles use different strictness options. `scripts/check-test-types.mjs` discarded every diagnostic outside the compiling package's own directory on the assumption that the owning package reports it. Who counts such a diagnostic?

## Options

- Keep the directory filter. Rejected. The owning package can compile with looser options and see nothing: REVIEW-HOST-DATA-QUALITY proved a false green with two projects where only the stricter compile reports TS2375, and the real tree hid three diagnostics in `apps/nanocore/src/storage-operations/workspace.ts` that only the looser compile of `packages/worker-shim` reported. "Zero errors" was not proven.
- Count every diagnostic of every compile, deduplicated by file, line and code. Rejected. Two different errors of one code on one line of one file then collapse into one, and the count is no longer the count of diagnostics.
- Print the diagnostics of each compile under its package, with the column, and count them all. Chosen. The same error reported by two compiles is printed under both, because each compile's evidence stands on its own.

## Criteria

Engineering Doctrine D-P11, D-P13 and D-P14; `AGENTS.md` V-3, V-10, P-12 and P-13.

## Choice

`scripts/check-test-types.mjs` has no error budget: any type error or incomplete compile fails immediately, and `scripts/test-types-baseline.json` is deleted. Every diagnostic of every test compile fails the check and is printed, with its column, under the compile that reported it. `tests/check-test-types.test.mjs` holds the failing control: two packages whose options differ in `exactOptionalPropertyTypes`, where only the stricter compile sees TS2375 in the other package's file, and the check fails. The control is red against the directory filter and green without it.

## Premises

1. Cross-package source imports in test compiles are real and current, for example `apps/nanocore/src/telemetry.test.ts` and `apps/nanocore/src/runtime/shipped-worker-software.contract.test.ts`.
2. `apps/nanocore/tsconfig.test.json` keeps full production strictness; the workspace package test configs relax `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `noImplicitAny` (docs/toolchain.md). Strictness asymmetry between compiles is therefore permanent, not transitional.
3. The three diagnostics the filter hid had one cause — an unannotated evolving array whose inference depends on compiler options — repaired by the cause with an explicit type; no cast and no weaker assertion.
4. The error budget this decision removes was itself introduced with a documented price: a baseline keeps known faults in place (20261225-one_writer_and_test_types_block_again.md, Reasoning).

## Effects

- `scripts/check-test-types.mjs`: no error budget and no directory filter; every diagnostic of every compile is printed under that compile and counted.
- `scripts/test-types-baseline.json`: deleted.
- `tests/check-test-types.test.mjs`: the two-project strictness-asymmetry control.
- `apps/nanocore/tsconfig.test.json` and the workspace `tsconfig.test.json` files: strictness as documented in docs/toolchain.md.
- Supersedes `20261225-one_writer_and_test_types_block_again.md` line 33 (the error-budget choice) and line 45 (the baseline file in effects). The `several-writers` rule and its baseline in the same record are untouched.

## Reasoning

A deciding check may not discard evidence on the assumption that another configuration of the same compiler reproduces it; configurations differ precisely where strictness differs. No deduplication happens across compiles: two diagnostics of one code on one line are two, and a diagnostic two compiles report is the evidence of each. Removing the budget ends the documented price that known faults stay in place, and the failing control proves the hole stays closed: the test fails against the directory filter and passes without it.
