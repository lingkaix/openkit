---
status: Accepted
id: app_exports_and_mutating_entry_classes
date: "2026-12-25"
level: L1
decider: Track T6 primary and S-7 owner
ruling: "Export protection preserves existing exported Actions on schema evolution, rollback, and retirement while keeping export-preserving changes open, and every mutating operation requires explicit entry-class classification"
discussion: "Review of hub-app-export-bypass-1222 and mutating operation entry-class classification"
supersedes: none
---
# Protect exported App Actions across schema and retirement writes and classify every mutating entry

## Question

1. Which Light App writes must be refused when a caller's Actions are restricted by Workspace or Server Policy, and which changes remain allowed?
2. How should mutating catalog operations be guarded against accidentally losing or omitting an entry class, and which five previously unclassified mutating operations require stricter entry classes?

## Options

- Block every schema update, catalog activation, rollback, or retirement on any App that exports an Action whenever the caller is restricted. Rejected. Blocking harmless changes (such as adding a column, another collection, a new export, or rolling back to a snapshot with identical exports) would stop ordinary work that leaves every existing exported Action intact.
- Compare old and new exports at the write boundary for `kernel.schema.update`, `kernel.schema.activate`, and `kernel.snapshots.rollback`, refuse `kernel.apps.retire` when the App exports any Action, and keep direct record updates and export-preserving rollbacks open. Chosen.
- Leave entry-class classification open by default for mutating operations that are not listed in `apps/nanocore/src/policy/default-policy.ts`. Rejected. A missing or dropped operation ID silently falls open to every caller class.
- Require every mutating operation in `OPERATION_METADATA` to belong either to an explicit entry-class rule or to one explicit unrestricted list enforced at compile time and in unit tests, and assign stricter classes to five sensitive mutating operations. Chosen.

## Criteria

Engineering Doctrine `D-P11`, `D-P15`, and `RT-1`; `AGENTS.md` `S-1`, `S-2`, and `Q-7`.

## Choice

1. **Export protection at the write boundary.** When a caller is restricted on `action.execute` (by Workspace Policy `prohibit` or `require_approval`, or by Server Policy), `kernel.schema.update`, `kernel.schema.activate`, and `kernel.snapshots.rollback` compare the existing exported Actions against the target schema at the write boundary and refuse with `403` `action_export_protected` if any existing export is removed or changed. A Worker caller is judged with the same initiating credential and issuer lineage as its Turn at admission.
2. **App retirement.** A caller whose Actions are restricted may not retire an App that exports an Action (`kernel.apps.retire` refuses at the write boundary with `403` `action_export_protected` and leaves lifecycle and revision unchanged). Retiring an App with no exports remains allowed.
3. **Intentionally open paths.** `kernel.snapshots.rollback` stays open on purpose when the snapshot exports match the current exports. A restricted person may still update records of such an App directly; the restriction stops the Action and changes to it, not every change of a record.
4. **Explicit mutating entry classes.** Every mutating operation in `OPERATION_METADATA` must appear either in an entry-class rule or in `UNRESTRICTED_MUTATING_ENTRY_OPERATIONS` in `apps/nanocore/src/policy/default-policy.ts`, checked by TypeScript and unit tests. Five mutating operations receive explicit entry classes:
   - `provider-subscription.account-use-reset` and `provider-subscription.codex-settings`: human-only (`IDENTITY_ENTRY_OPERATION_IDS`), matching their seven `provider-subscription.*` siblings.
   - `memory.forget` and `memory.forget.prepare`: human-only (`decision`), because their contract requires human confirmation.
   - `workspace.backup-remove`: non-model (`workspace-lifecycle-model`), matching `workspace.delete`, because removing a backup is irreversible.

## Premises

1. Restrictions on `action.execute` prevent executing or removing exported Action boundaries without stopping unrelated Light App evolution or record edits.
2. An omitted entry class on a mutating operation must fail compilation and tests immediately rather than falling open.

## Effects

- `apps/nanocore/src/generative-kernel/app-operations.ts`, `apps/nanocore/src/generative-kernel/commands.ts`, `apps/nanocore/src/generative-kernel/migration.ts`, `apps/nanocore/src/storage/app-database.ts`, `apps/nanocore/src/storage/storage-refusals.ts`, and `apps/nanocore/src/composition/light-apps.ts`: enforce `action_export_protected` at the write boundary for `kernel.schema.update`, `kernel.schema.activate`, `kernel.snapshots.rollback`, and `kernel.apps.retire`, judging Workers by their Turn credential and issuer lineage.
- `apps/nanocore/src/policy/default-policy.ts`: enforces exhaustive compile-time classification of every mutating catalog operation and assigns the five entry classes above.

## Reasoning

Evaluating export differences at the single write boundary avoids drifting guards across update, activation, rollback, and retirement while keeping harmless evolution and equal-export rollbacks usable. Requiring compile-time classification of every mutating operation turns silent entry-class regressions into immediate build errors.
