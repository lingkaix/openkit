---
status: Accepted
id: restore_compares_upgraded_private_copies
date: "2026-12-27"
level: L1
decider: LINE-M
ruling: "QUALITY-LEAD d8a55955, restore-upgrade-before-compare-1227 assigned by LINE-M 01dbe011; contract case and decision record confirmed by LINE-M 1b2e47fb"
discussion: "sprint-connect, restore before comparison, 2026-12-27, CONNECT-LEAD 32e05760 and LINE-M c43ae29f"
supersedes: none
---

# Compare the private copies after migration

## Question

When can restore use the current access and inventory readers on an earlier backup and the installation it replaces?

## Options

- Wait for the next startup to migrate. Rejected because the comparison already reads and writes records before publication.
- Teach each access reader about earlier column names. Rejected because the same problem affects the meaning of values and the report, not just the availability of columns.
- Admit the captured history and use the existing migration owner on private copies before comparison. Chosen. The original backup still proves what was captured, and the installed database still proves the present authority.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15. Existing anchors A-EVO-2, A-STO-19, A-STO-32, A-STO-35, A-STO-36, A-STO-57 and A-FLT-98.

## Choice

Deployment restore uses the verified private staging tree for publication and separate disposable copies for comparing replaced owners and listing entities. Backup verification uses disposable copies only. Each comparison sees the form that the current owner understands. A failed migration stops the comparison; it does not establish permission to use backup access. The membership decision and the publication boundary stay with their existing owners.

## Premises

1. The inventory and native migration history identify the captured bytes and the steps that still apply to them.
2. A single Workspace restore already applies its journal before the record changes in `finishRestoredWorkspaceGeneration` and reads an earlier backup privately in `readWorkspaceCopyDatabase`.
3. The membership revision distinguishes a replacement of a membership from continued use of the same membership.

## Effects

- `apps/nanocore/src/contract/restore-across-database-steps.test.ts`, case `compares current memberships before publishing an earlier deployment or Workspace (DA-1, A-STO-35, A-STO-57)`, compares active ownership and membership revision on reopen, captured Thread and User Memory, and the later User page kept only by Workspace restore. It checks independent verification, refusal of newer backups, unchanged files and continued use after refusal.
- `apps/nanocore/src/test-support/older-data-roots/restore-rc8.tar.gz` supplies the fixed Local capture for that case. Only the reader receives an additional private Workspace step.
- `apps/nanocore/src/storage/migrate.ts` checks the applied prefix and uses the native migration path. `apps/nanocore/src/storage/db.ts` names the Core journal for the restore report. `apps/nanocore/src/workspace/data-root-backup.ts`, `data-root-restore.ts` and `data-root-restore-endings.ts` prepare the views before reading current records. No shipped journal, format, anchor or access rule changes.

## Reasoning

A Workspace captured before step 0004 has no `membership_id` column. Trying to carry a present identity into it fails before publication. The second failure is different: the restore can succeed and still raise the revision. The test applies the same deterministic identity conversion to both copies of one active membership. No member left or returned. Comparing a converted identity with its old representation incorrectly records a replacement. Comparing the two converted identities leaves the revision alone.

When the present identity really differs, `reconcileWorkspaceMembershipOnRestoreInTx` still carries the present identity and advances the revision. The former identity no longer authorizes the member. `storage/membership-copy.test.ts` checks this case and the new identity required on an owner's return. The reader-side step follows `contract/upgrade-across-migrations.test.ts`; the fixed input follows `contract/older-data-is-refused-unchanged.test.ts` so that changing the reader cannot silently change the writer.
