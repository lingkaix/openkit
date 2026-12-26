---
status: Accepted
id: migration_journal_order_blocks_at_landing
date: "2026-12-26"
level: L1
decider: sprint-quality primary (QUALITY-LEAD)
ruling: "brief of 2026-12-26: a landing that adds a database migration with a wrong order fails in pnpm check:repo, not first at the release tag"
discussion: "sprint-quality review of the release preflight; the fixed scope list never saw the nested journal folders"
supersedes: none
---

# A wrongly ordered migration journal blocks at landing

## Question

Two branches that each extend one migration journal meet in the landing queue, and the merge resolution can append an earlier entry behind a later one. `scripts/release-preflight.mjs` was the only place that validated a journal's order, so the wrong order failed first at the release tag. The preflight also iterated a fixed list of four scopes while `services/server-knowledge` and `extensions/nanohost` hold journals that no check read. Where does the rule live, and when does it fire?

## Options

- Keep the rule in the release preflight only. Rejected. The failure then costs a release attempt, and the fix lands under release pressure.
- Copy the rule into a second check. Rejected. Two copies of one ordering rule diverge; the preflight's inline copy is deleted instead.
- One shared function in `scripts/lib/drizzle-journal.mjs`, used by the preflight at both release refs and by a new `check:repo` check on the current tree, with every journal folder found by listing. Chosen.

## Criteria

Engineering Doctrine D-P11, D-P13 and D-P14; `AGENTS.md` Q-7 and V-3.

## Choice

`scripts/lib/drizzle-journal.mjs` holds the one rule: entries non-empty, `idx` in sequence, the tag number equal to `idx`, `when` a safe integer and strictly increasing. `scripts/check-migration-journals.mjs` applies it in `check:repo` to every journal folder under `apps/nanocore/drizzle`, found by recursive listing; finding no folder fails and names the path that was looked in. The release preflight validates both refs through the same function, and its SQL-diff glob covers the nested depth so the diff machinery stays consistent. An ordering violation names the journal folder and the two entries with their timestamps.

## Premises

1. Six journal folders exist, two of them nested (`services/server-knowledge`, `extensions/nanohost`), and nested migrations are real history.
2. Git `:(glob)` keeps directory separators, so the preflight's former `*/*.sql` pattern never matched a nested migration file.
3. The rule's accepted set is unchanged: a non-integer `when` always failed the journal through the `Number.isSafeInteger` condition on its own, so the ordering comparison only ever decided which violations print in an already invalid journal.

## Effects

- `scripts/lib/drizzle-journal.mjs`, `scripts/check-migration-journals.mjs`: new; the rule and the landing-time check.
- `scripts/release-preflight.mjs`: inline validation deleted, shared function used at both refs; journal folders are discovered by listing both tagged trees in Git, their union is checked, a folder that only one tag has is refused with its name, and an empty union is refused; SQL-diff glob widened to all depths. Its limit stands unchanged and is named here: `validForwardMigration` accepts forward-migration declarations only for the four flat ledgers `app`, `core`, `user` and `workspace`, so a release that carries a nested-scope migration cannot yet declare it and fails loudly at release time. The follow-up is planned for RC9, together with a journal folder that the previous tag does not have.
- `scripts/check-repo.mjs`: the check is the 26th registered check.

## Reasoning

A rule that fires late and a rule that sees only part of the tree both fail open in practice. Firing at landing is cheap because the check reads only the journal files, and discovery by listing means a scope cannot escape the rule, whether it arrives after the list was written or leaves the tree while its SQL stays. The nested-declaration limit is accepted for now because v0.2.0 is a fresh install and no nested-migration release flow exists; it fails loud, never silent.
