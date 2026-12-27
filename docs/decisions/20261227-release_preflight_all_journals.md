---
status: Accepted
id: release_preflight_all_journals
date: "2026-12-27"
level: L1
decider: LINE-M (a35d4a76 under 0ae45bfd), unit release-preflight-all-journals-rc9 (owner LINE-Q)
ruling: "LINE-M a35d4a76 under 0ae45bfd: release preflight admits forward-migration declarations for every advancing NanoCore Drizzle journal present at both tagged revisions"
discussion: "RC9 Q1 preflight brief and intake ruling on existing NanoCore Drizzle journals; LINE-Q clarification 505161a6 on exact path membership and LINE-M 55168306 on literal folder names; LINE-M e6bc61a9 on nested-dot, root-like and suffix folders plus invalid Git encoding"
supersedes: "four-name ledger restriction in legacy:docs/specs/20260829-release_management.md line 300 and the four-ledger limitation in docs/decisions/20261226-migration_journal_order_blocks_at_landing.md line 41"
---

# Release preflight admits forward-migration declarations for all shipped Drizzle journals

## Question

`scripts/release-preflight.mjs` already discovers every Drizzle migration journal folder at both tagged revisions through `scripts/lib/drizzle-journal.mjs`, including nested folders (`extensions/nanohost` and `services/server-knowledge`). However, `validForwardMigration` still restricts declared ledgers to a hardcoded four-name list (`app`, `core`, `user`, `workspace`), which blocks any release that advances a nested journal. How should release declaration validation admit nested and future journal folders without weakening downstream readers or introducing a second discovery mechanism?

## Options

- Expand the hardcoded list from four names to six. Rejected. A second static list drifts whenever another journal folder is added, violates the single-discovery rule, and cannot distinguish an arbitrary checkout from the actual predecessor and candidate tags.
- Validate membership inside `validForwardMigration` by scanning `process.cwd()` or a local checkout filesystem. Rejected. Manifest, record, promotion, and predecessor readers operate without full Git tag history, and reading an unrelated checkout's filesystem would couple admission to ambient working-tree state rather than the actual predecessor and candidate tags.
- Require lowercase names or reserve `meta` as a directory name. Rejected. Neither rule comes from journal discovery. Both would exclude valid folders present on both revisions. The suffix `meta/_journal.json` identifies a journal file, not a scope. Likewise, only the first `drizzle.` identifies the ledger type. Rejecting or stripping another prefix would exclude the folder `drizzle.core` or confuse it with `core`. Nested segments such as `.internal`, names beginning with the repository root text, and names ending in `meta/_journal.json` are literal folders when they exist at both refs.
- Separate strict canonical scope syntax from Git-tree membership proof: keep pure `drizzle.<scope>` syntax validation in `scripts/lib/drizzle-journal.mjs` and `validForwardMigration` for all shared consumers, and prove exact membership, ordered histories, preserved prefixes, appended SQL, and exact advancing ledger sets against both tagged Git trees in `scripts/release-preflight.mjs`. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8, D-P11, D-P13 and D-P14; `AGENTS.md` H-1, DM-8, P-12, P-13, Q-7, V-3, V-5 and V-9; `docs/core/storage.md` `A-STO-20`, `A-STO-35` and `A-STO-36`.

## Choice

Remove the hardcoded four-name `drizzleScopes` list from `scripts/release-preflight.mjs`. Export `isValidJournalScope` from `scripts/lib/drizzle-journal.mjs` to define the canonical syntax of a normalized repository-relative POSIX Drizzle scope path without reading any filesystem. `validForwardMigration` (shared by `compatibleTransitionFacts`, `admittedTransitionFacts`, `readReleaseAssessment`, `scripts/release-record.mjs`, `scripts/release-promotion.mjs`, and `observePublishedPredecessor`) requires the exact closed forward-migration assertion shape, `drizzle.<scope>` matching `isValidJournalScope`, unique ledger entries, positive safe-integer `from`, strictly greater `to`, `preUpdateBackupRequired: true`, and exact `recoveryLimits`. In `checkMigrationLedgers`, preflight proves membership against the actual predecessor and candidate commits discovered via `journalScopesFromPaths` and `unionJournalScopes`, refuses any one-sided addition or removal by its actual folder name, refuses any declared ledger absent from both tags, validates both ordered histories via `validateJournalEntries`, requires preserved prefixes and exact appended SQL, and compares declared and observed advancing ledgers using consistent UTF-16 code-unit ordering.

## Premises

1. Six Drizzle journal folders exist on the verified candidate tree (`app`, `core`, `extensions/nanohost`, `services/server-knowledge`, `user`, `workspace`), and future shipped folders may appear at any relative depth under `apps/nanocore/drizzle`.
2. Downstream readers (`scripts/release-record.mjs`, `scripts/release-promotion.mjs`, `observePublishedPredecessor`, and standalone `readReleaseAssessment`) inspect declarations without full Git tag history and therefore need strict syntax and structure validation without filesystem peeking.
3. Initial ledger counts (`from = 0`) and recovery semantics for introducing a brand-new one-sided journal folder remain undecided with LINE-M and stay refused by name.

## Effects

- Replaces only the four-name ledger restriction in `legacy:docs/specs/20260829-release_management.md` line 300 and the explicit four-ledger limitation in `docs/decisions/20261226-migration_journal_order_blocks_at_landing.md` line 41. All published predecessor bindings, mandatory pre-update cold Data Root backup, recovery limits, migration-free, fresh-install, and one-sided folder refusal rules remain unchanged.
- `scripts/lib/drizzle-journal.mjs`: exports pure `isValidJournalScope` alongside the existing discovery and journal validation functions.
- `scripts/release-preflight.mjs`: removes the closed `drizzleScopes` list, validates `drizzle.<scope>` syntax through `isValidJournalScope`, refuses declared ledgers missing from both tagged trees, refuses Git pathnames that are not valid UTF-8 before discovery and SQL comparison, and uses UTF-16 code-unit ordering for exact scope-set and SQL-diff comparisons.
- `tests/release-preflight.test.mjs`: extends the tagged Git fixture pattern for nested, mixed, future, current-candidate and code-unit-ordered advances, refusals and shared caller syntax boundaries. The six shipped paths are required witnesses, not a ceiling.

## Reasoning

Separating pure declaration syntax from Git-tree membership proof gives every consumer one consistent assertion shape without hardcoding scope names or trusting an unrelated checkout's filesystem. Preflight remains the single release admission boundary where both tagged trees exist, so typos, unknown scopes, unchanged or missing ledgers, wrong counts, out-of-order journals, modified historic SQL, unmatched SQL, and one-sided additions or removals all fail closed with exact diagnostics. Git can quote paths in its display output. Reading literal names keeps discovery and SQL comparison tied to the same paths, without case folding or aliases. Path bytes that are not valid UTF-8 are refused before those comparisons, so a replacement character cannot stand in for a different Git name. Valid U+FFFD remains a literal folder name. Declaration syntax follows discovery for nested literals, including a nested `.internal` segment, a folder whose name begins with the repository root text, and a folder whose name ends in `meta/_journal.json`. Traversal, absolute, empty and noncanonical spellings stay refused. Code-unit ordering matches `unionJournalScopes` even when the locale sorts `-` and `_` differently.
