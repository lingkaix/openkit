---
status: Accepted
id: package_test_types_strict
date: "2026-12-27"
level: L1
decider: QUALITY-LEAD, unit 7 of units-for-new-lanes-1226
ruling: sprint-quality standard 4
discussion: "sprint-quality unit 7: strict types for tests in the packages that still used loose settings"
supersedes: "20261226-test_type_compile_counts_every_diagnostic.md premise 2 and the toolchain sentence that the workspace package test configs relax three options"
---

# Package test compiles keep production strictness

## Question

`apps/nanocore/tsconfig.test.json` keeps full production strictness. The nine workspace package test configs still turned off `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `noImplicitAny`. Should those package test compiles keep the same strictness as NanoCore?

## Options

- Keep the three relaxations. Rejected. A test can then pass a value that production types refuse, and `check:test-types` does not see it.
- Keep the relaxations and count the errors. Rejected. The check already has no error budget; a looser compile still hides the miss.
- Give every package `tsconfig.test.json` the same strictness as `apps/nanocore`, and repair or delete a test that the stricter compile refuses. Chosen.

## Criteria

Engineering Doctrine D-P11 and D-P13; `AGENTS.md` Q-7, P-12 and V-7; sprint-quality standard 4.

## Choice

Each workspace `tsconfig.test.json` extends its production config and widens `rootDir`, with no relaxation of `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` or `noImplicitAny`. A test that the stricter compile refuses is repaired at the cause. No cast silences an error. `docs/toolchain.md` states that every test compile keeps production strictness.

## Premises

1. On `9ba828fb17`, nine package test configs still relaxed the three options. The unit named eight; the ninth is the same miss.
2. After the configs became strict, four packages reported type errors in tests: `config-schema` 2, `core-client` 1, `protocol` 2, `worker-shim` 58. The other five packages compiled with none.
3. `20261226-test_type_compile_counts_every_diagnostic.md` counted every diagnostic because compiles differed in strictness. Equal strictness does not retire that count: a widened `rootDir` can still report a diagnostic in another package's file.

## Effects

- `packages/*/tsconfig.test.json` for the nine workspace packages: production strictness.
- Test files in `config-schema`, `core-client`, `protocol` and `worker-shim` that the stricter compile refused.
- `docs/toolchain.md` Test File Types: every `tsconfig.test.json` keeps production strictness.
- Premise 2 of `20261226-test_type_compile_counts_every_diagnostic.md`, that package test configs relax the three options, no longer holds. The count of every diagnostic stays.

## Reasoning

The production configs already enable the three options. A test compile that turns them off is a second, weaker contract. Repairing the refused tests keeps the proof and removes the weaker contract. The earlier decision still holds that every diagnostic of every compile counts.
