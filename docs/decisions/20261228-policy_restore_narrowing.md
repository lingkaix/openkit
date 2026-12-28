---
status: Accepted
id: policy_restore_narrowing
date: "2026-12-28"
level: L2
decider: SUPERVISOR
ruling: "ENG-FORMAT-GRANT-020-1224, SUP-DAMAGE-RESTORE-NARROW-1228 (fcb09801), SUP-POLICY-RESTORE-REVISION-1228 (ea240ce4), SUP-SCOPED-RESTORE-CORE-NARROW-1228 (dcd83e52), SUP-RESTORE-DECISION-VIA-AUDIT-1228 (ffc15eac)"
discussion: "LINE-M, 2026-12-28, restore authority and revision provenance, decision log 8999–9003"
supersedes: "scoped_policy_revisions: Choice 2, set of allowed Core revision origins only"
---

# Server Policy revisions after loss of restore evidence

## Question

How can a restore prevent reuse of an allowance or repetition of an external write when the evidence needed to enforce the limit is lost?

## Options

- Reusing the captured Policy unchanged could restore a spent allowance or permit a repeated write.
- Treating the change as an ordinary publication would attribute a separate decision to someone who authorized the restore. Reusing that decision across revisions would also break decision identity.
- A single Server successor records the exact removals together and keeps the predecessor available for comparison.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15, with A-STO-35, A-POL-34, A-POL-102, A-EVD-7–9 and A-FLT-64.

## Choice

The ordered restore owner supplies verified loss facts and the reviewed plan. Policy recomputes the affected set against the expected Server head and checks the target generation. It removes only affected finite allowances and external write exceptions whose repeat evidence was lost. It leaves every restriction and unrelated statement intact. An empty set creates no successor. A Workspace restore stops if it cannot isolate the change to that Workspace.

The successor records the system actor, request, input and generation digests, predecessor and Audit event. Its revision decision ID is null. The Audit event links any genuine decision on the initiating restore request. Ordinary publication still requires its own decision.

## Premises

A-1. Both reductions concern Server Policy. The Workspace grammar cannot express either rule.

A-2. The immutable rows, head checks and partial unique indexes in Core 0013 already preserve revision identity. Rebuilding only the parent under the original name with deferred foreign key checks retains those identities and child references in one migration transaction.

## Effects

- `apps/nanocore/drizzle/core/meta/_journal.json` entry 16 and `0016_policy_restore_narrowing.sql` extend the Core `policy_revisions.origin` constraint and provenance checks. The Workspace journal is unchanged.
- `apps/nanocore/src/storage/schema/policy-revisions.ts`, `apps/nanocore/src/config/configuration-revisions.ts` and `packages/app-api-schemas/src/policy-revisions.ts` represent the Server-only `restore-authority-narrowing` branch in the stored revision, `PolicyRevisionOriginSchema` and `PolicyRevisionRecordSchema`.
- `apps/nanocore/src/policy/policy-revision-sql.ts` owns planning, successor creation and Audit verification. The Policy and identity readers use the shared revision origin type.
- `docs/core/retained-format-register.json` updates Native migration journals and `scopedPolicyRevisions`. `apps/nanocore/src/storage/layout-report.test.ts` checks the journal order. `apps/nanocore/src/storage/policy-restore-narrowing.contract.test.ts` checks populated migration, rollback, removal scope, readback, replay and invalid provenance.

## Reasoning

Binding an exact reduction to the restore Audit keeps the operation traceable without granting publication authority. The retained predecessor explains which rules changed and lets a reader reject contradictory history.
