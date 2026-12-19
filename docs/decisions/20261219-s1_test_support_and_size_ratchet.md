---
status: Accepted
id: s1_test_support_and_size_ratchet
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-S1-APPROVED-1217, ENG-S1-OPUS-MAIN-1218, ENG-TEST-DELETE-FIRST-1216
discussion: "SPRINT-S1-PUSH-1219 brief and the S1 design review, 2026-12-17 to 2026-12-19"
supersedes: none
---

# Stop New NanoCore Test Support From Reading Storage Around Its Owner

## Question

Which mechanical check keeps the S1 end state (NanoCore tests build state only through public or owner interfaces, and no test file grows past 3,000 lines) from eroding while the existing debt is ported?

## Options

1. Count storage access only in files named like tests, as the existing NanoCore raw SQL write ratchet does. Rejected: the historical miss is a nested worker module of test support (`apps/nanocore/src/test-support/sandbox-fixture-worker.ts`, 10 accesses) that no filename filter selects.
2. Forbid any storage access in test support at once. Rejected: the original inventory found 783 accesses in 113 support files. A blocking rule without a baseline would prevent incremental migration.
3. Add rules for SQLite callback signatures, setup dependency counts, and worker thread counts, as the design listed. Rejected: they guard mechanisms that the S1 removal targets delete, and the support storage count already catches a new raw read in any of them.
4. Count storage access in every NanoCore test support module by path (`test-support/` directories, `*.fixture.*`, `*.test-support.*`), and the physical lines of every NanoCore test file, each against a shrink-only per-path baseline. Chosen.

## Criteria

Engineering Doctrine D-P6 (one owner per fact: test state comes from the owner that writes it), D-P11 (an observable fact gets a mechanical check), D-P13 (a check must decide on the failure it guards). AGENTS.md P-30 (a check blocks only after it fails on a real historical miss) and Q-7 (the baseline only shrinks).

## Choice

`scripts/validate-test-governance.mjs` reports an error when a NanoCore test support module has more storage accesses than `scripts/test-governance-baseline.json` allows for its path (zero for a path that is absent), and when a NanoCore test file has more than 3,000 physical lines, or more than its baseline when the baseline holds it. Removing debt shrinks the baseline in the same change; growing it needs an independent review.

## Premises

A-1. The storage access detector of the existing test storage ratchet (`testStorageAccess`) recognizes the raw reads and writes that the S1 census counted.

A-2. A test file under 3,000 lines stays reviewable and keeps vitest partitions balanced; the four suites over 11,000 lines are the S1 split targets.

## Effects

- `scripts/validate-test-governance.mjs`: new NanoCore support storage rule and NanoCore test size rule.
- `scripts/test-governance-baseline.json`: shrink-only limits for existing test support storage access and files over 3,000 lines.
- `tests/test-governance-rules.test.mjs`: table tests for both rules.

## Reasoning

Both rules failed on their historical misses before the baseline was written: `turn-executor-factory.test.ts` at 26,067 lines, and `sandbox-fixture-worker.ts` with 10 storage accesses that the filename-based ratchet never saw. A per-path count stays honest during the port because every deleted access lowers the number that the next change must respect.
