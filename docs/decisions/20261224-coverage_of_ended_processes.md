---
status: Accepted
id: coverage_of_ended_processes
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "Coverage counts a started Core when that Core ends by itself, changes nothing that the product or a case can see, and names every report that it does not have."
discussion: "CLEAN-BASE-1222 coverage-gate; direction agreed 12-24"
supersedes: coverage_counts_the_core (the Choice, except that the test build has source maps with absolute paths and that a shard blob holds the mapped sources)
---

# Coverage counts the processes that end by themselves

## Question

The first way to count a started Core flushed its report on a signal and then killed it. In CI the reports of all twelve shards had files that the kill had cut, Vitest failed on them without naming a case, and twelve cases that read a PDF failed because the PDF child received the coverage variable. How can coverage count a started Core without a change to what is tested?

## Options

- Wait longer for the flushed file, or read it again. Rejected. The name of a file appears before its content is complete, so no wait proves that it is complete.
- Collect through the inspector in the process. Rejected. A probe lost every worker that had ended or still ran.
- Leave the started Core out. Rejected. The contract cases run the product there.
- Set the variable in the test process as well, so that its own worker threads report. Rejected for now. The gate is for the Core that a case starts. The variable would have to be hidden from every tool that a case starts, and a file of storage cases needed 13 % and 31 % more processor time with it in two comparisons.
- Let Node write the reports of a started process at its own end, and count only a process that ended by itself. Chosen.

## Criteria

D-P11 and D-P13. The number says which product code the cases run. A lost report must be noticed, and it must never make the number better.

## Choice

- A process that a case starts through `core-process.ts` gets its own report directory. Node writes the report of the main thread and of each worker before the process ends. The end without a signal is the proof that the report is complete. It is counted when every file parses and one of them names the script that the process was started with.
- In a coverage run only, the process loads one test file that hides the variable `NODE_V8_COVERAGE` from the product. Node copies that variable into every child even when the product passes an exact environment. So a child of Core starts as it does without coverage. The test process never has the variable. Nothing of this is reachable from an entry point of the product.
- `kill()` is an immediate SIGKILL. `stopCores()` and `disposeCores()` ask each Core to stop as an operator does and wait ten seconds, or thirty in a coverage run, because the reports are written after the shutdown. A Core that has not ended then is killed, and the case fails with that reason.
- The list of sources is fixed: every file under `apps/nanocore/src` except test support, now with `src/index.ts`. A source that nothing loaded counts as not covered. Shards leave this to the merge.
- Each run prints how many processes it counted, how many a case killed on purpose, and each report that is lost, with its test file. A shard passes these counts on, and the merge prints their sum beside the numbers. A lost report does not fail the run; a shard that gives no counts does, when the other shards give them.
- Node loads the files of the coverage provider, and Vitest does not. A merge restores the modules of the shards without their code. In the same checkout the provider itself was one of them, so every merge in CI would have failed, and a loaded source without a report would have counted zero lines. The merge therefore drops the restored modules before it adds the sources that nothing covered.

What the number leaves out, so that it is a lower bound for this code:

- A Core that a case kills on purpose, with its workers.
- A process that ended by another signal, or was still running when its test file ended.
- The tools that Core or a case starts as a child, such as the PDF reader, and commands that a case starts without `core-process.ts`.
- The worker threads that a case starts in the test process itself, for example when it opens the storage without a Core. Code of a storage operation that only such a case runs counts as not covered, although a case runs it.

## Premises

1. On Node 26.13.1 and 26.15.1 a process that ends by itself, also through `process.exit`, writes the reports of its main thread and of its workers, both ended and running.
2. Node gives a worker thread the native environment when the product passes no environment for it, so a worker still reports while the product sees no variable.
3. The shutdown of Core has its own limit of nine seconds.

## Effects

- `apps/nanocore/vitest.config.ts` (list of sources, no capture of subprocesses by Vitest) and `apps/nanocore/src/test-support/` (`core-process.ts`, `coverage-v8-core.mjs`, `coverage-v8-core-provider.mjs`, `coverage-reports.ts`, `coverage-hides-its-variable.mjs`). No production code changes, and the shipped build is unchanged.

## Reasoning

The end of a process is a fact that Node and the operating system give. A file that looks finished is not. With that fact the count needs no wait and no signal of its own, and what it cannot count it can name.
