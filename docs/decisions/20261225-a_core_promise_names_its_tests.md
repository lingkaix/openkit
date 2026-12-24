---
status: Accepted
id: a_core_promise_names_its_tests
date: "2026-12-25"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR brief docs-truth-sprint-1224: documents agree with the code; RESUME of 2026-12-25 names the test names of the 93 Core promises as a unit to finish"
discussion: "Reading of the promises in four Core documents against the tests in the tree"
supersedes: none
---
# A Core promise names the tests that enforce it

## Question

93 promises in four Core documents named only "review" as their enforcer, or did not name every test, while the tree has tests that fail when a part of the promise is broken. How does a reader find them?

## Options

- Keep "review" alone. Rejected. A worker who changes the code does not learn which test guards the promise, and may write a second one or delete the only one.
- Remove "review" from each promise that has a test. Rejected. Most of these tests cover a part of the promise, and the list would claim more than they prove.
- Name the test file and the case, and keep "review" where the tests leave a part open. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13; `AGENTS.md` DM, layer 2, which asks each promise for an enforcer reference.

## Choice

Each of the 93 promises names the cases that observe it. "review" stays in the list when the named cases do not cover the whole promise, and it is absent only where they do. No promise text and no tier changes.

The rules of the Web app named a design ledger that has no home. They now name the section of `DESIGN.md` that holds the composition table.

## Premises

1. Each named file and case exists. A comparison of the four documents with the tree found no missing name.
2. The assertions of each named case were read against the promise.

## Effects

- `docs/core/contract-evolution.md`, the enforcer list of 12 promises: A-EVO-13, A-EVO-14, A-EVO-15, A-EVO-17, A-EVO-26, A-EVO-27, A-EVO-44, A-EVO-74, A-EVO-83, A-EVO-86, A-EVO-87, A-EVO-88.
- `docs/core/doctrine.md`, the enforcer list of 5 promises: A-DOC-2, A-DOC-9, A-DOC-10, A-DOC-15, A-DOC-17.
- `docs/core/generative-apps.md`, the enforcer list of 14 promises: A-GEN-4, A-GEN-13, A-GEN-14, A-GEN-16, A-GEN-17, A-GEN-18, A-GEN-19, A-GEN-20, A-GEN-21, A-GEN-22, A-GEN-25, A-GEN-28, A-GEN-29, A-GEN-35.
- `docs/core/protocol.md`, the enforcer list of 62 promises: A-PRT-3, A-PRT-4, A-PRT-7, A-PRT-8, A-PRT-10, A-PRT-11, A-PRT-12, A-PRT-15, A-PRT-19, A-PRT-22, A-PRT-23, A-PRT-25, A-PRT-27, A-PRT-30, A-PRT-41, A-PRT-42, A-PRT-43, A-PRT-49, A-PRT-50, A-PRT-51, A-PRT-54, A-PRT-56, A-PRT-57, A-PRT-58, A-PRT-59, A-PRT-60, A-PRT-61, A-PRT-63, A-PRT-64, A-PRT-65, A-PRT-66, A-PRT-67, A-PRT-68, A-PRT-69, A-PRT-70, A-PRT-72, A-PRT-73, A-PRT-74, A-PRT-80, A-PRT-81, A-PRT-85, A-PRT-87, A-PRT-88, A-PRT-90, A-PRT-94, A-PRT-95, A-PRT-96, A-PRT-98, A-PRT-101, A-PRT-102, A-PRT-103, A-PRT-104, A-PRT-105, A-PRT-106, A-PRT-109, A-PRT-110, A-PRT-111, A-PRT-114, A-PRT-123, A-PRT-124, A-PRT-129, A-PRT-130.
- `apps/web/AGENTS.md`, the design authority rule and WEB-D2: the reference to the design ledger becomes `DESIGN.md` section 9.14. The rules do not change.

## Reasoning

A name is useful only when it is exact. A case name that later changes is a stale reference, and the next reader sees it at once, while "review" alone hides that a test exists.
