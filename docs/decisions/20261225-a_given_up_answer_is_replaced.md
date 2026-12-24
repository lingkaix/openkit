---
status: Accepted
id: a_given_up_answer_is_replaced
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 supervisor
ruling: "Plan row collect-lost-answer-1225, 12-24: build the repair for v0.2.0-rc.8"
discussion: "Two Host cases of 12-24 in which the files of a directory were never collected again after Core did not record one answer"
supersedes: none
---
# The Host replaces an answer about files that Core gave up

## Question

The Host answers a request for the files of a Worker and keeps the pair of that answer until Core names it. When Core never records the answer, the next Worker changes the files, and the Host then refused each later collection in that directory for good. May the Host let go of an answer that Core did not record?

## Options

- Refuse until Core names the kept answer. This was the behavior. Rejected. It comes from the archived clause `SOURCE-RETENTION` (`legacy:docs/specs/20261019-durable_execution_and_control_store.md`), which keeps an answer until Core acknowledges it. The clause already names explicit capture gaps, but the Host never learns of the one that Core recorded: Core only stops naming the answer, so the refusal had no end.
- Keep each answer that Core did not name. Rejected. Their number has no bound, and nobody reads them.
- Tell the Host in the next request which answer Core gave up. Rejected. The base and the head in the request say the same.
- Replace the kept answer when a capture request does not name it. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P8 and D-P15; `AGENTS.md` S-1 and S-5.

## Choice

A capture request names the base and the head that Core has. A kept pair that is neither of them is an answer that Core gave up, and the pair of the new answer takes its place in one ref update. A capture that fails before that changes nothing. A kept baseline still gives way only to an identical one: a Worker starts only after Core recorded the first files of its directory, so no later Worker can change them.

## Premises

1. Core makes a new request for the same Worker only after the earlier one ended without an answer, and an ended request takes no later answer.
2. Another Worker gets the directory only after the Sandbox of the earlier one was given back, and that needs a record of the files of each of its Workers. Files with such a record are not recorded a second time.
3. The Host runs one transfer for a Sandbox at a time, and it reads only for a Sandbox that is live in its present Epoch. No capture of an earlier Sandbox can end after the next one has the directory: the Host starts to stop a Sandbox only when its running transfer has ended, and Core ends that stop (`complete-stop` in `apps/nanocore/src/storage/execution-turn-storage-ops.ts`) only with a record for the files of each Worker that may have worked.
4. The archive holds all changes since the accepted base. Only the state between two Workers is lost, and Core has recorded that it was not collected.

If the first or the second premise ends, the Host could drop the only copy of an answer that Core still records. The cases below fail then.

## Effects

- `legacy:docs/specs/20261019-durable_execution_and_control_store.md`, the clause `SOURCE-RETENTION`: for the files of a Worker, the duty to keep an answer ends when Core can no longer take it, because its request has ended or because the files have a record. This holds also for a later request for the files of the same Worker. The clause stays for the other producers.
- `apps/nanohost/src/workers/workspace_collect.rs`: the rule itself, and the cases for an answer that Core gave up and for an identical redelivery.
- `apps/nanocore/src/storage/desired-object-decide.test.ts` and `apps/nanocore/src/runtime/worker-files-release.contract.test.ts`: the cases for the first two premises.
- No stored value and no message changes.

## Reasoning

The section [Turn Closeout And Sandbox Release](../core/runtime-model.md#turn-closeout-and-sandbox-release) already promises that the next collection compares with the last files that the Workspace accepted. The Host now keeps that promise also after an answer that Core did not record.
