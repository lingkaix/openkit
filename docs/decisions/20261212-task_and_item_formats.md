---
status: Accepted
id: task_and_item_formats
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "rr-fmt-task-principal + rr-fmt-item-attach (97988712-334f-487d-aef3-72f410f2a401), SUP-ITEM-I1-1212"
discussion: "Add-back format architecture §§3, 4.1, 4.2, R.6 and R.7"
supersedes: none
---
# Retain Direct Task Authority and Message Content

## Question

Which facts let a retry identify the same Task, approval and user message?

## Options

- Signing the caller as principal hides the Worker whose Task policy limits execution.
- Comparing both model keys gives one command two meanings.
- Adding text to a file-only message changes what the user said.
- Keeping the direct delegation, one logical model key and exact submitted text preserves the facts used at admission. Chosen.

## Criteria

Frozen G_1, P2 and T1 require the current admitted subject at use. L0 ties recovery to the original command. I1 seals a complete result.

## Choice

The approval and its recheck use the Worker Agent and the original delegating human. Task admission hashes the selected logical model under the same key for both durable records. The message reader accepts empty text. The submission owner verifies the attachment. An explicit denial seals the appended revision as Complete and preserves the declined outcome.

## Premises

- #908 exposed different subjects for Tool conditions and approval.
- #745 applies to the retained checkpoint because recovery can rebuild a missing receipt from it.
- #865 exposed a valid submission that the retained reader could reject.
- I-1 identified an unused update that could change the status projection independently of its Item.

## Effects

- `packages/protocol/src/models/policy-v1.ts` clarifies `PolicySubjectV1Schema.principal` and `onBehalfOf`. `apps/nanocore/src/worker-mcp-routes.ts` binds both in the existing proposal digest.
- `apps/nanocore/src/mode-entry-routes.ts` maps an explicit `task.start.modelId` to `logicalModelId` for the command input hash.
- `packages/protocol/src/models/item.ts` and `apps/nanocore/src/storage/retained-work-items-v1.ts` accept an empty `UserMessageItemSchema.text`. The settled response digests for `conversation.submit`, `task.start`, `thread.dashboard`, `thread.server.read` and `turn.interrupt` change in `scripts/operation-stability.json`.
- `apps/nanocore/src/storage/control-store-products.ts` and `work-lifecycle-native.ts` seal the declined revision through I1 and remove the separate metadata update.

## Reasoning

Exact comparisons keep prior records readable without granting an approval under a different subject or accepting a different command hash. Only the submission owner can check the evidence for a message whose text is empty.
