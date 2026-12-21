---
status: Accepted
id: test_file_typecheck
date: "2026-12-21"
level: L1
decider: primary (SUPERVISOR) through brief TEST-TYPECHECK-RATCHET-1221; options inside the worker boundary decided by the worker and stated here
ruling: TEST-TYPECHECK-RATCHET-1221
discussion: "TEST-TYPECHECK-SURVEY-1221 (counts, classes, cost), DEAD-CHAINS-1221 (the historical miss), review precedent tsconfig.e2e.json"
supersedes: none
---
# Type-check test files with a shrink-only error budget per package

## Question

Test files have never been type-checked. The exclusion came with the initial commit's scaffold and every later package copied it; no decision record or documented reason exists. Vitest transpiles without type checking, so dead code, unbound names, wrong argument counts and impossible comparisons in test files pass silently — DEAD-CHAINS-1221 removed references to a production-deleted function that survived for weeks exactly this way. How should the repository type-check its test files without letting the existing error backlog grow?

## Options

- Type-check tests in the production `tsconfig.json` at full strictness. Rejected because exactOptionalPropertyTypes, noUncheckedIndexedAccess and implicit-any errors in fixtures are noise for test code: the object shapes tests build are inputs, not implementations, and `tsconfig.e2e.json` already relaxes the first two for the e2e harnesses. Full strictness would price the adoption at the full backlog instead of the real defect share.
- Count errors per file. Rejected because the budget must survive cases moving between files — the test split moves dozens of files in flight — and per-file keys would fail on every move.
- Add the check to `pnpm check:repo`. Rejected because the nanocore run peaks near 11.5 GB memory and the full run costs about two minutes; the brief's proportionality bound (60 s or 4 GB for check:repo) rules it out. It is its own script and CI step.
- Count every diagnostic line the compiler emits, including files outside the package. Rejected because cross-package imports pull foreign sources into the program; an error in another package's tree belongs to that package's count, not the importer's.
- Run the packages in parallel. Rejected because the two large runs peak at 11.5 GB and 10.3 GB; concurrent peaks would exceed the 16 GB CI runner memory this check relies on (ubuntu-24.04 GitHub-hosted runners).
- One tsconfig.test.json per package extending its production config with the three relaxations and a widened rootDir, one count per package in a baseline JSON, exact-equality comparison, CI on push and pull request. Chosen.

## Criteria

Engineering Doctrine D-P11, D-P13 and D-P14, and repository rules Q-2 (dead code), Q-7 (tightening a check needs normal review), V-5, P-12 (a deciding check lands with a decision record), P-30, K-3 and TC-2.

## Choice

Each of the ten packages whose production tsconfig excludes `*.test.ts` gains a `tsconfig.test.json`: it extends the production config, keeps full strictness except `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `noImplicitAny`, and widens `rootDir` to the repository root so cross-package source imports do not produce TS6059 layout noise — the layout class is fixed by configuration rather than counted. For pi-runtime-host the config also ends the `src/test-support/**` exclusion, which has the same scaffold origin; its test support is part of the surface being checked.

`scripts/check-test-types.mjs` runs `tsc -p tsconfig.test.json --noEmit` per package, sequentially, and counts the errors whose files live under the package directory. Every package compiles in one run. A single nanocore compilation measures 11.4-12.1 GB per process (os.wait4 rusage, the /usr/bin/time -v figure), inside the 12.8 GB budget (80 percent of the 16 GB CI runner). Sharding the compile was built and then reverted in review for two correctness defects: shards lose global type augmentations declared in sibling test files, so a file move across a shard boundary introduces a spurious error, and deduplicating the union by position key undercounts because TypeScript emits distinct errors sharing one position (two TS2320 interface conflicts at one location). The count is the raw number of in-package positioned diagnostics with no dedupe. Memory figures earlier in the unit came from a process-group sampler that counts foreign processes and overstated the peak by 3 to 6 GB; only per-process measurement is valid. The compiler is the TypeScript 7 native binary; neither GOGC nor GOMEMLIMIT nor GOMAXPROCS tuning reduced the peak, the production-only floor is 11.1 GB, and cross-package source inclusion is too small to matter. The count must equal `scripts/test-typecheck-baseline.json` exactly: a rise fails and prints the errors with file, line, code and message; a drop fails with "lower the baseline in the same change". A baseline entry without a config, or a config without a baseline entry, fails. The root `pnpm check:test-types` script builds the workspace package `dist` outputs first because cross-package imports resolve through them.

CI runs it in the L0-L2 static shard on push and in the `pr-check` job on pull requests, so neither path can grow the backlog. The measured cost on the post-split base: the single nanocore compilation about 31-46 s at 11.4-12.1 GB peak, worker-shim 20 s, the other eight packages a few seconds each; the sequential total is about two minutes plus the dependency build.

## Premises

- The counts are a budget, not a goal: fixing the errors is follow-up work, and the ratchet's only job is that the backlog never grows.
- Relaxing implicit-any inference raises some downstream member-access errors (inferred real types replace error-swallowing `any`); the baseline records the actual counts on the landing base rather than a projected number.
- TypeScript reports test files and production files with the same diagnostics here; nothing in this change relaxes production typechecking, which stays at full strictness in the production configs.
- The measured memory peaks assume the TypeScript 7 native compiler the repository already uses; a compiler change re-measures.

## Effects

- New: ten `tsconfig.test.json` files, `scripts/check-test-types.mjs`, `scripts/test-typecheck-baseline.json`, root `check:test-types` script, CI wiring in `pr-check` and the L0-L2 static shard, the toolchain section.
- The next unit fixes the counted errors, lowering the baseline in the same change per the ratchet rule; the D1 unbound-name, D2 arity and D3 impossible-comparison classes named in the survey go first.

## Reasoning

The count-per-package ratchet is the smallest mechanism that stops the backlog growing while surviving the in-flight test split, and it follows the precedent the repository already set for structural fitness and raw-SQL writes. Relaxing exactly the three noise families keeps the defect-significant classes (unbound names, wrong argument counts, impossible comparisons, shape mismatches) visible while keeping the adoption price at the real share rather than the fixture-noise share. Widening rootDir converts the layout class from counted noise into correct compilation, which is what the survey measured: 803 of worker-shim's strict errors were TS6059 artifacts of the narrow layout, not defects. Excluding files outside the package directory keeps each budget owned by the package that can fix it. The exact-equality comparison in both directions is what makes the budget shrink-only: a drop that does not lower the baseline is a stale budget, and a stale budget is a future silent rise.
