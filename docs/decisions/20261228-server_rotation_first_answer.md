---
status: Accepted
id: server_rotation_first_answer
date: "2026-12-28"
level: L1
decider: LINE-M
ruling: "m2-authority-1227 N7-A1 R0, LINE-M 06f5c46f after independent Q-7 approval by LINE-Q 676d7db1"
discussion: "M2-first-answer-repair-1228.md, 2026-12-28, real registry failure at c94c01bee6"
supersedes: "receipted_write_first_answer_field, Choice 3 and the count of exceptions in premise A-2 only"
---

# Grants ended by a Server MCP rotation

## Question

Which answer can identify the grants that a Server MCP rotation ended?

## Options

- Read the grants before the write. A concurrent grant change can make that list stale.
- Reconstruct the list on replay. Later changes can hide an ending or attribute it to the wrong rotation.
- Store the list in the receipt. This would retain additional grant history for a fact used only in the first answer.
- Return the list from the transaction that ended the grants. The existing mechanism for Goal cancellations isolates this field from the stored answer.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P15, Vault A-VLT-3 and A-VLT-32, Storage A-STO-14 and Protocol A-PRT-104 and A-PRT-106.

## Choice

LINE-M approved exactly three declarations of `answer.freshWriteField`. The two Goal operations `history.goal.cancel` and `history.goal.card.cancel` keep `affected`. Only `vault.reference.rotate-server-command` declares `endedConnectorGrantIds`.

## Premises

A-1. The winning transaction observes exactly which grants it ends. The [rotation request proof](20261227-server_rotation_request_proof.md) identifies the resulting version without retaining that list.

A-2. These three operations exhaust the exceptions in the real registry. The count of other writes does not determine eligibility.

## Effects

- Case N7-A1 in `apps/nanocore/src/storage/write-answer.test.ts` compares `storageOperationRegistry.receiptedFreshWriteFields` with the three exact pairs. A missing, changed or additional entry fails the check.
- Choices 1 and 2 of [the first-answer decision](20261225-receipted_write_first_answer_field.md) remain intact. The projection receives no handler value, the table validates the output and record key, and an overlapping field aborts the transaction.

## Reasoning

An empty list means the winning write ended no grants. A proved replay omits the field in storage and returns `null` publicly because the original list is unknown. An uncertain effect still requires `recovery_required`. This distinction preserves the existing public answer and receipt format.
