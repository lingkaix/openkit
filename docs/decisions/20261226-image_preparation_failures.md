---
status: Accepted
id: image_preparation_failures
date: "2026-12-26"
level: L1
decider: HOST-LEAD
ruling: "sprint-host, image preparation failure message. HOST-LEAD accepted QUALITY-LEAD’s revised 17:43Z ruling on 2026-12-26."
discussion: "sprint-host, REAL-SYSTEM-R1 image load interrupted by Host loss and REVIEW-HOST-DATA-QUALITY’s reading of A-PRT-115"
supersedes: none
---

# A person can tell why image preparation stopped

## Question

What can Core tell an administrator whose Host went away during an image load?

## Options

- Mark the preparation as failed whenever the Host goes away. Rejected because that hides the original candidate and prevents recovery of a late result.
- Report the Host diagnostic. Rejected because it may include private operational details.
- Explain what happened to the preparation and keep its outcome and recovery handle distinct. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Protocol A-PRT-113 through A-PRT-115. Fault Tolerance A-FLT-57 and A-FLT-58.

## Choice

Core uses fixed text for both the error message and its summary. A lost Host leaves the original candidate available. A confirmed refusal explains that the administrator can check the image settings. An uncertain storage commit keeps the general warning.

## Premises

1. Only activation changes the Worker environment. Preparation can leave image work on the Host.
2. Recovery reads the result for the original candidate. A new preparation has its own request ID and Turn.
3. The Web client can show the summary in place of the underlying message.

## Effects

- `apps/nanocore/src/worker-environments/worker-environment-preparation.ts` keeps `recovery_required` on Host loss and uses the existing `worker_preparation_failed` code for a settled image refusal. The internal `FailPrepareInputSchema` in `worker-environment-storage-ops.ts` accepts that code.
- `apps/nanocore/src/turns/turn-error-presentation.ts` provides specific summaries for these two errors. The public fields and error classes are unchanged.
- `apps/nanocore/src/worker-environments/worker-environment-preparation.test.ts` checks these cases through `worker-environment.prepare` and `turn.read`.
- `apps/nanocore/src/storage/worker-environment-e2e.test.ts` checks the general warning for a resolved Artifact with a missing Turn closeout.

## Reasoning

The disconnect case follows the public Host exchange in `workers-start-only-from-an-accepted-image.test.ts`. The image preparation result already distinguishes an interruption from a refusal. The same distinction in the summary lets a person check the Host connection without losing the option to recover the original result.
