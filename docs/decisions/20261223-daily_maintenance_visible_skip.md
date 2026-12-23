---
status: Accepted
id: daily_maintenance_visible_skip
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary, the stored maintenance Turn decides the UTC day and a skip is an Audit event only; docs/core/knowledge.md"
discussion: "CLEAN-BASE-1222 review of 838136857"
supersedes: none
---

# A skipped daily maintenance stays visible and consumes no day

## Question

When the daily Knowledge pass cannot read history, finds work paused, or finds that authority is gone, what is recorded, and which scan wakes the pass?

## Options

- Knowledge keeps a second scan of its own, and a history read that fails counts as an empty day. Rejected. The accepted Knowledge text gives scheduling to the existing trigger owner, and a failed or skipped run must stay visible. An empty reading would consume the day.
- The pass writes a failed Turn, so that day cannot run again. Rejected. A skip is an Audit event only. The stored maintenance Turn is what decides that the day is done. The notebook stays eligible once the condition clears.
- The existing execution scan wakes one Knowledge pass. The pass retains the Turn and returns, and the model continues on its own. A failed history read, a pause, or lost authority is an Audit event and opens no Turn. Chosen.

## Criteria

`docs/core/knowledge.md` lines 73, 145 and 147. The accepted section "Knowledge Manager daily maintenance" of the recurring-trigger specification. The primary of CLEAN-BASE-1222 agreed that the stored maintenance Turn decides the UTC day and that a skip is an Audit event only.

## Choice

- `composition/execution.ts` calls the Knowledge pass from the scan it already runs. The pass looks again after a minute and does not wait for the model.
- After the Turn is stored, the handler tells the pass that the Turn is retained. The pass starts the model after it returns. A person who asks for maintenance still waits for the stored outcome.
- A history read that throws is audited as "the history could not be read" and is not treated as an empty day. A pause is audited as "work is paused". Lost authority is audited as "there is no authority". None of these writes the maintenance Turn.

## Premises

- P-1. One mechanism schedules recurring work.
- P-2. A visible skip is an Audit event. It is not a success outcome of `knowledge.maintain`.

## Effects

- `docs/core/knowledge.md` line 73. The Knowledge Manager owns no separate scheduler. The daily pass is woken by the existing execution scan.
- `docs/core/knowledge.md` line 145. Existing trigger and work owners retain scheduling and outcomes. No second scheduler is introduced.
- `docs/core/knowledge.md` line 147. A failed or skipped scheduled run has a visible outcome. The Audit summary names the reason, and the notebook stays eligible.
- The accepted section "Knowledge Manager daily maintenance" requires the shared scan to return without waiting for detached model work, and requires a visible failure when a dependency fails.
- `apps/nanocore/src/knowledge/daily-maintenance.contract.test.ts` names those clauses. A scheduled run is identified by the provider call count and by the stored owner scope and trigger. After `user.disable` of an owner who was eligible, the next UTC day audits "there is no authority" and calls no model. A pause audits "work is paused" and calls no model.

## Reasoning

Review of 838136857 found that a failed history read and a pause left no Audit event, that Knowledge waited on its own scan for the model to finish, and that the deciding cases did not show authority that had been valid and was then lost. This change closes those findings. The one call from the existing execution scan is the shared wake-up, and the primary can give that call to the Execution owner if that owner should hold it. `apps/nanocore/src/knowledge/README.md` states the same authority rule: local mode uses the local User, server mode uses a current usable administration Token, and a stored credential is not borrowed.
