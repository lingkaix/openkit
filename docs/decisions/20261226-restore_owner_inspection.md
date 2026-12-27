---
status: Accepted
id: restore_owner_inspection
date: "2026-12-26"
level: L2
decider: Data storage owner and independent restore reviewer, subject to engineer review
ruling: "Whole-deployment restore, joint wording of A-FLT-98 on 2026-12-26 at 06:53 UTC, pending the final engineer decision with the RC8 report"
discussion: "Restore inspection and the distinction between a missing record and an incomplete check, 2026-12-26"
supersedes: none
---

# Prove missing access records before asking about backup access

## Question

When does a stopped deployment give enough evidence for the operator to decide whether to use the access records in a backup?

## Options

- Infer damage from the kind of error that ends inspection. Rejected because an unsuccessful query does not identify which input failed.
- Refuse every incomplete comparison. Rejected because a missing record can be the reason the operator is restoring a backup.
- Use the result of the check that owns each fact. Chosen because a missing entry, database integrity result or rejected document identifies the affected owner.

## Criteria

Engineering Doctrine D-P4, D-P13 and D-P15. Core anchors A-FLT-71 and A-FLT-74.

## Choice

The restore compares each owner on the stopped deployment and gathers the owners with missing or invalid input. An unsuccessful inspection stops before publication even if the operator already named those owners. The Server and Workspace Policy validators return their own rejections. Unavailable features stop inspection because the capabilities of this release cannot establish that a document is damaged. Their other callers keep the throwing interface.

## Premises

1. A private copy allows SQLite to recover a journal without writing to the deployment being replaced.
2. The command has a single publication step after it has checked all owners.
3. The operator can correct a local failure and run the command again on the same deployment.

## Effects

- `docs/core/fault-tolerance.md` A-FLT-98 states how comparison, identity and operator acceptance govern access on restore.
- `apps/nanocore/src/storage/restore-keeps-endings.test.ts` checks the restore command's refusal, acceptance and unchanged target. Its completeness check counts calls inside Workspace transactions.
- `apps/nanocore/src/storage/data-root-restore-endings.ts` and `apps/nanocore/src/storage/migrate.ts` separate file and record checks from command failures. The stored formats and command options stay the same.

## Reasoning

Sessions and open verification codes carry no proof of continued access. Comparing both Core databases can establish that a Token is still usable even when a Workspace cannot be compared.

The existing Workspace restore in `workspace-damage.ts` distinguishes damage from an incomplete inspection. Whole-deployment restore uses the same distinction at the directory, SQLite and record checks. A particular SQL error or a nested cause alone cannot establish which database or record is damaged.
