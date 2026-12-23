---
status: Accepted
id: storage_is_inspected_before_reuse
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "review2-primary-86579a4e1 A1 and A2, under A-FLT-26 and A-STO-77"
discussion: "CLEAN-BASE-1222 review of the first real container Turn"
supersedes: none
---

# Core asks the Host for a storage before it gives it to another Sandbox

## Question

A Thread keeps its Worker storage on the Host across Sandboxes. Core gave this storage to the next Sandbox from its own records alone. The Host can have lost the storage, or can have it at an earlier attachment because a Sandbox was never made. What does Core have to know before it uses the storage again, and where does it keep it?

## Options

- Trust the records of Core. Rejected. A lost storage came back as an empty one under the same identity (A-STO-77), and the next Worker lost the files and the conversation without a word.
- Let the Host refuse. Rejected as the only guard. The Host cannot tell a storage that it lost from one that nobody made yet; only Core knows whether it was made.
- Let the Host report its attachment without a question that names one. Rejected. It needs a new wire field, and Core can ask for the two attachments that are possible.
- Core asks the current Host at every admission, and keeps the attachment that the Host had. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-FLT-26, A-STO-77 and A-STO-78.

## Choice

- Before each reuse, Core asks the Host for the storage with the attachment that Core expects. When the Host has another one, Core asks again with the last attachment that the Host proved.
- The storage must be free, without a writer, and must have each directory that was ever initialized, with the volume that Core knows. A directory that the current image does not name stays.
- `missing` is accepted only for a storage that no Sandbox ever had. In every other case, and when the Host gives no answer in 60 seconds, the Turn ends with `worker_storage_unavailable`, and Core changes nothing.
- What the Host said becomes part of the same transaction that admits the storage.

## Premises

1. Only a Sandbox changes the attachment of a storage on the Host, and Core admits each Sandbox. So between two admissions the Host can have only the attachment of the last Sandbox that it made.

## Effects

- NanoHost database, table `worker_storage_bindings`: new optional columns `inspected_generation` and `inspected_layout_digest`. They are empty for a storage that was not used again.
- Turn error code `worker_storage_unavailable`: also for a storage that the Host does not have any more or cannot describe.
- `apps/nanocore/src/runtime/worker-work-place.contract.test.ts` owns the behavior.

## Reasoning

The attachment number in Core moves when Core admits a Sandbox, and the one on the Host moves when the Host makes it. A Create that fails between them leaves both correct and different. Keeping the proved one is the smallest fact that lets Core tell this case from a storage that somebody else changed.
