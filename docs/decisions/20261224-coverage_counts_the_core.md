---
status: Accepted
id: coverage_counts_the_core
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "The NanoCore coverage gate counts a started Core and the workers that exit with it, mapped from the test build onto the TypeScript sources. The thresholds stay 70/70/70/60."
discussion: "CLEAN-BASE-1222 coverage-sees-core-1224"
supersedes: none
---

# The coverage gate counts a started Core

## Question

The NanoCore coverage gate was failing at 44.32% lines, 40.92% functions, 43.21% statements, and 36.97% branches. The contract cases start the real Core as a child process, and that Core does its storage and file work in workers. The count saw none of that. What should the gate count?

## Options

- Count only the Vitest process. Rejected. The number then describes the cases that import Core as a library and leaves out the Core the contract cases actually start.
- Lower the thresholds to the failing number. Rejected. Q-7 requires an independent review before a mechanical check is loosened, and the lower number would still omit the started Core.
- Turn on Vitest's subprocess coverage and leave the compiled files unmapped. Rejected. The test build is written under a temporary directory, and files outside this project are excluded, so the hits would be dropped before they reached the TypeScript.
- Pass the coverage directory into the child and map the test build's source maps onto the TypeScript sources. Chosen.

## Criteria

D-P11 and D-P13. The gate's number has to say how much of the Core source the kept cases run. The thresholds stay 70/70/70/60. A hard stop may lose the part that never flushes, and this record says which part. The shipped build does not gain source maps for this measurement.

## Choice

- The temporary test build writes a source map beside each compiled file, and those maps name the absolute TypeScript paths. The shipped build is unchanged. The test setup rewrites the maps of the temporary worker bundles the same way; the script that builds the shipped worker bundles is unchanged.
- A coverage run copies its coverage directory into the Core process and appends a test-only import. That import flushes the main isolate when the process receives SIGUSR2.
- `stop()` is Core's ordinary SIGTERM shutdown, which exits the process. That exit includes the main isolate and the workers.
- `kill()`, and therefore `stopCores()` and `disposeCores()`, flushes the main isolate and then sends SIGKILL. Node names every isolate's file `coverage-<pid>-<time>-<n>.json`, and a worker shares the process id. The wait ends when a new file from this process lists the script the process was started with. A worker's file does not end it, and another Core's file does not end it, because `stopCores` kills every Core at once. A worker still running at the hard kill is lost. A worker that has already exited has written its file, and that file stays. If the main report does not appear within two seconds, this process contributes nothing. The helper that ends a Core with its case calls `stop()`. The case stays green when that stop ends the process. It fails only when the process is still up after the stop.
- `src/index.ts` and `dist/**` stay excluded. The thresholds stay 70/70/70/60.
- Each coverage shard writes the remapped map into its blob. The shard merge applies the thresholds once, as it already does.

## Premises

1. On Node 26.13.1, a process that exits writes coverage for its main isolate and for a worker that is still running. SIGKILL writes nothing. SIGUSR2 handled by `v8.takeCoverage()`, followed by SIGKILL, writes the main isolate only.
2. In `apps/nanocore/src/contract`, `stop()` appears 79 times and `kill()` appears 46 times. `disposeCores()` appears 38 times and kills whatever is still running. A Core that already returned from `stop()` has already kept its workers.
3. `startCore` builds a fresh environment, so a coverage directory set on the Vitest process is not visible to Core unless it is copied. Vitest drops a file outside this project before reading a source map.
4. A worker thread shares the process id. When it exits, Node writes a `coverage-<pid>` file for that isolate. The file lists the worker script. The main report is the file that lists the script the process was started with. On Node 26.15.1 that worker file appeared while the main isolate was inside a synchronous loop, and a wait that accepted any new `coverage-<pid>` file returned before the main isolate had written.

## Effects

- The coverage thresholds in `apps/nanocore/vitest.config.ts` stay 70 lines, 70 functions, 60 branches, and 70 statements. The files they cover now include the TypeScript a started Core runs, and, when that Core stops through its ordinary shutdown, the TypeScript its workers run.
- A hard kill keeps the main isolate and loses the workers that are still running. A worker that has already exited stays in the coverage directory. No production code changes. No case is added only to raise the number.

## Reasoning

The contract cases already run the Core that the gate is for. Counting that process, through the test build's source maps, makes the number describe the code those cases run. A hard kill cannot wait for workers without running their shutdown, so their part stays out and is named here. The thresholds are the same bar. Lowering them would be a different decision, and it needs an independent review.
