---
status: Accepted
id: isolate_nanocore_latency
date: "2026-12-20"
level: L1
decider: CI primary
ruling: Supervisor handoff for CANARY-FLAKY-1220 FL1 and FL2 to CI-WALL-1220 and SUP-CI-INVENTORY-1220, 2026-12-20
discussion: CANARY-FLAKY-1220 independent test author disposition and the supervisor acceptance at 20:50 UTC
supersedes: none
---

# Measure NanoCore latency in a dedicated job

## Question

Where can the main-loop and Host exchange latency checks exercise their original workloads without sharing a worker pool with coverage tests?

## Options

- A worker cap inside a coverage partition leaves instrumentation active during measurement.
- Moving both original files together removes nine unrelated checks from coverage.
- Two single-case files let a dedicated job measure both workloads in sequence and leave the other cases in their coverage partitions.

## Criteria

Engineering doctrine D-P5, D-P11 and D-P13 favor existing execution and failure checks, complete selection and direct timing evidence.

## Choice

The dedicated job follows the existing L0–L2 shard job for its image, preparation and unprivileged execution. It uses the existing skip guard and JSON inventory verification from `scripts/release-tests.mjs`. Its result participates directly in the aggregate. The job builds NanoCore and its dependencies directly, so it needs no Actions read permission. The test files share their original fixtures with the remaining cases.

## Premises

- P1. The main-loop measurement includes scheduling delay. At `096653700` the coverage partition measured 39.26 ms at the 99th percentile and 133.06 ms at the 99.9th percentile.
- P2. The Host exchange check times 30 complete exchanges. A single scheduling delay can determine the maximum.

## Effects

- `.github/workflows/ci.yml` adds `l0-l2-latency` and requires success in `l0-l2`.
- `scripts/ci-l0-l2.mjs` adds `--latency`. In `scripts/release-tests.mjs`, `coveredSuite` and `mergeCoveredSuite` reserve the two measurement files for `runLatencyTests` in partitioned CI through `apps/nanocore/vitest.config.ts` and `scripts/ci-vitest-sequencer.mjs` (`nanoCoreLatencyFiles`).
- In `tests/release-workflow.test.mjs`, the complete job inventory and both exact aggregate dependency lists include `l0-l2-latency`.
- The root shard test in `scripts/docker/app-update-helper.test.py` includes the same required dependency in its exact inventory.
- The A4 measurement from `join-r1-acceptance.test.ts` and the exchange measurement from `host-desired-objects-u2.test.ts` move to `join-r1-latency.test.ts` and `host-exchange-latency.test.ts`. Their workloads and thresholds stay intact.

## Reasoning

A separate hosted job removes interference from other shards and coverage instrumentation on its runner. A miss still blocks the gate and requires investigation. The placement alone cannot establish the cause of an earlier delay.
