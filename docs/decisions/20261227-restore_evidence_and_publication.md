---
status: Accepted
id: restore_evidence_and_publication
date: "2026-12-27"
level: L1
decider: LINE-M
ruling: "Workspace restore evidence, 2026-12-27, applying ENG-RESTORE-POINT-IN-TIME-1227 and ENG-RESTORE-WORDS-FP-1227"
discussion: "Restore direction v5, Workspace choice and attempt review, 2026-12-27"
supersedes: "notebook_storage_reset_and_server_knowledge_store, rationale for carrying later masks into an earlier Workspace only"
---

# Verify the reviewed Workspace replacement against its original evidence

## Question

Which facts can an administrator rely on before replacement and after a restart without adding a stored summary?

## Options

- Compare counts or the newest matching request. Equal counts hide edits, and two administrators can choose the same request ID.
- Rebuild an earlier result from the current Workspace. A later restore, account change or withdrawal can change that answer.
- Bind the reviewed comparison to the original command and verify each surviving side against its recorded identity and digest. This preserves the distinction between a proved effect and missing detail.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15. Storage A-STO-20, A-STO-31 through A-STO-33, Knowledge A-KNW-27 and A-KNW-28, identity A-IDN-22, fault tolerance A-FLT-64 and Policy A-POL-75.

## Choice

The existing command input hash binds what was reviewed. The Workspace admission (W7) identifies the original request. Publication (W1) supplies the kept copy's digest. The digest of a seal read today cannot replace an absent publication fact. The comparison uses the captured notebook and masks together, not a merge with later masks.

## Premises

1. A Workspace can change between inspection and admission. Its current state can differ again by the time someone asks about a completed replacement.
2. Current authority governs disclosure, not historical entitlement. A retained request identifies an attempt, not a right to read it.
3. An unreadable database proves neither file absence nor damage to an independently measurable file.

## Effects

- `docs/core/retained-format-register.json`, `readerBoundary` of “Workspace Knowledge published heads, Proposals, decisions and masks”, removes live-mask carry-over and the corresponding generated mask Audit event. The record representation is unchanged.
- `apps/nanocore/src/storage/workspace-restore-evidence.contract.test.ts` checks equal-length edits, both sides' coverage and access, separate damage acceptance, exact W7 continuation and abandonment, W1 replay, and the recorded digest required for each historical inventory.
- `apps/nanocore/src/storage/six-journals-populated-upgrade.contract.test.ts` checks populated journal admission, second reopen, rollback and refusal before writing on invalid history.
- `apps/nanocore/src/storage/nc6-refusal-diagnostics.contract.test.ts` distinguishes a slow read from a write denied while a reader holds checkpoint progress, and checks that refusal diagnostics exclude payloads.

## Reasoning

The existing Workspace snapshot service and its preservation step already distinguish a verified backup from damaged bytes held as found. Reusing those checks and the original lifecycle records avoids a second recovery history. The file worker can inspect closed copies without extending a control database read or changing its deadline.
