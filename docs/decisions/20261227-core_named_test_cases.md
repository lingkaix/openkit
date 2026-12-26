---
status: Accepted
id: core_named_test_cases
date: "2026-12-27"
level: L1
decider: QUALITY-LEAD, unit 6 of units-for-new-lanes-1226
ruling: sprint-quality standard 7
discussion: "sprint-quality unit 6: old test names in the Core documents"
supersedes: none
---

# Named Core test cases must exist

## Question

Core anchors name the test file and the case that decide them. Several of those case names no longer exist, and no check saw that. How does the repository keep a named case true?

## Options

- Leave the names to review. Rejected. The gone names stayed in Core after the cases were renamed.
- Check only that the named file exists. Rejected. The files still exist; the case names do not.
- Check that every named test file and every named case exists, and block a miss. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13; `AGENTS.md` P-12, P-30 and V-9; `docs/core/README.md` Anchors.

## Choice

`scripts/check-named-core-tests.mjs` reads every Core anchor. When the enforcer names a test file, the file must exist and every quoted case name after that path must be the title of a direct `it` or `test` call, including `it.each` and `test.each`. The checker parses the file with `typescript6`, as `scripts/validate-test-governance.mjs` does. A comment, a string, a `describe` group, or another call is not a title. A template title keeps its source spelling, including `${...}`. A miss fails `pnpm check:repo`. The Core lines that named gone cases now name the cases that prove those promises today.

## Premises

1. The miss is real: on `9ba828fb17`, thirteen named cases in Core documents are gone, including the six lines named in the unit.
2. A case title is the first argument of a direct `it` or `test` call, including `it.each` and `test.each`. A literal title is its string value. A template title is its source spelling. Comments, `describe` groups and other source text are not titles.
3. An enforcer of `review` or of a contract member ID names no test case and is not this check.

## Effects

- `docs/core/contract-evolution.md` `A-EVO-71`, `docs/core/fault-tolerance.md` `A-FLT-87` and `A-FLT-95`, `docs/core/knowledge.md` `A-KNW-6` and `A-KNW-14`, `docs/core/mediation.md` `A-MED-18`, `docs/core/policy.md` `A-POL-59`, and `docs/core/storage.md` `A-STO-44` and `A-STO-122` name the current test cases.
- `scripts/check-named-core-tests.mjs` and `check:repo` block a named test file or case that does not exist.

## Reasoning

The enforcer is a trace tag. A tag that names a case that is gone cannot decide the promise. Checking the file alone would have stayed green on this miss. The check failed on the thirteen gone names before the Core lines were repaired, which is the historical miss that P-30 asks for. A text scan of the file would also stay green when the named case is only in a comment or a string, so the checker reads the parsed call titles. A `describe` group title is not a case, so only a direct `it` or `test` call counts.
