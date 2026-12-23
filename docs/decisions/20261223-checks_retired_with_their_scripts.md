---
status: Accepted
id: checks_retired_with_their_scripts
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, unit of the three red checks"
discussion: "CLEAN-BASE-1222, state-3c-1223.md"
supersedes: test_file_typecheck
---

# Four checks whose scripts are gone or whose work is done do not return

## Question

Commit d2bde898f deleted several check scripts, but the pull request job, the static CI shard, the Host lint configuration and the guides still name them. The release refuses a source that names a missing script, and the static shard stops at the first missing command. Does each check return, or does the rest of it go?

## Options

- Restore the scripts. Rejected for the reasons below, one for each check.
- Keep the names and make a missing script count as a pass. Rejected. A check that did not run would look green.
- Retire each check that has no present value, and remove every mention of it. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P11 and D-P13, and repository rules Q-2, Q-7 and P-30.

## Choice

- `check-host-exec.mjs` (with `check-host-session-rules.mjs` and the samples of `check-host-compile-fail.mjs`) stays retired. Clippy already refuses each forbidden call and lock type that has no explicit `allow`, and the compiler refuses the calls that the samples tried for as long as those items stay private. The script kept a second list of the same allowed places in 2,065 lines and parsed Rust with regular expressions.
- `check:convergence` stays retired. It compared counts with a baseline of a finished migration, and both files are gone.
- `check:test-types` stays retired. It held the number of type errors in test files, not their absence. The error list is still available from each `tsconfig.test.json`.
- `check-type-errors.mjs` ends as its own text says. NanoCore has no type error, so the pre-push hook runs the ordinary typecheck.

## Premises

1. The strict Host lint runs in the static CI shard through `pnpm lint`.
2. On this date the test files have type errors in NanoCore and in seven packages. A new check of test types needs that number at zero first, or it is a count again.

## Effects

- `.github/workflows/ci.yml` job `pr-check` and `scripts/ci-l0-l2.mjs` static shard: no longer call `check:test-types` and `check:convergence`.
- `lefthook.yml` pre-push: runs the typecheck of NanoCore.
- `docs/toolchain.md`: states how to see type errors of test files, and that no check runs it.
- `docs/core/module-map.json`: no longer lists `apps/nanohost/compile-fail/**`.
- `apps/nanohost/clippy.toml`: names Clippy and the reviewer as the only guards of an `allow`.

## Reasoning

A name of a check that cannot run costs more than no check: it breaks the release and hides what is really checked. What the Host check protected is still refused by the compiler and Clippy. What nobody checks now is whether a new `allow` is justified, and that is a question for a reviewer.
