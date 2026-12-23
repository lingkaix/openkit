---
status: Accepted
id: one_storage_rule_for_tests_and_their_support
date: "2026-12-24"
level: L1
decider: SUPERVISOR 2a9b2532, on a proposal of CLEAN-BASE-1222 primary 6fea68ab
ruling: SUP-TEST-GOV-ONE-RULE-1223, under ENG-CLEAN-BASE-1222
discussion: "CLEAN-BASE-1222, the last red step of pnpm check:repo"
supersedes: "the support-file part of 20261219-s1_test_support_and_size_ratchet.md, and the case count part of 20261220-test_size_trend_and_mixed_case_ratchet.md"
---

# One storage rule for tests and their support

## Question

A test under `apps/nanocore/src/storage/` may read and arrange rows directly, because that directory is the storage owner. A support file could do so only as often as a list allowed, one number for each file. The clean base deleted that list with the other count lists, and the check then allowed nothing, also inside the storage owner. Which rule holds for support files now?

## Options

- Bring the list back. Rejected. The clean base removed count lists on purpose, and a number for each file is an exception for each file.
- Let the two remaining files arrange rows only through functions of the storage owner. Rejected for now. 58 test files use them, and 38 of these test the storage owner itself, which needs direct rows for damaged and older states.
- One rule for tests and support files: direct storage only under the storage owner. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P11. AGENTS.md Q-7.

## Choice

- `scripts/validate-test-governance.mjs` refuses direct storage access in every NanoCore test and support file outside `apps/nanocore/src/storage/`. No file has a number of its own. To add an exception needs an independent review, as before.
- The same check refuses a use of `apps/nanocore/src/storage/test-support/` from outside `apps/nanocore/src/storage/`, because such a use arranges rows without naming a database. The 22 test files that do so today are a fixed set in the check, and names only leave it.
- `storage-fixture.ts` and `local-user.ts` move to `apps/nanocore/src/storage/test-support/`. Six support files that no test imported are deleted.
- `scripts/check-storage-path.mjs` guards the code that runs on the main thread. It leaves out that directory, as it leaves out `src/test-support/`, and refuses an import of either one from the code that it guards.
- The count of cases in listed test files goes too. Its list was deleted with the others, so it checked nothing.

## Premises

A-1. The 22 test files outside `src/storage/` that import `storage-fixture.ts` or `local-user.ts` still get direct rows through them. This is a known gap in test hygiene and no product failure. They move to public operations or operations of an owner, and the set in the check becomes empty: `test-fixture-outside-storage-1223`, due 2026-12-26. The files: `artifact-reviews`, `attention`, `thread-timeline`, `work-evidence-reads`, `auth/access-token-attribution`, `bootstrap/audit`, `conversation/navigation`, `docker/app-persistence-smoke`, `evaluation/evaluation-storage`, `internal-agents/history-tool`, `knowledge/knowledge-retrieval`, `llm/provider-subscription-accounts.contract`, `runtime/closed-threads`, `runtime/cr-place-release-1222`, `runtime/work-history-writes`, `runtime/worker-harness-real-shim`, `runtime/worker-outcomes`, `runtime/worker-turn-runner-faults`, `vault/vault-commit-decides.contract`, `vault/vault-storage.contract`, `vault/vault-unlock-state` and `vault/withdrawn-server-mcp-credentials.contract`.

## Effects

- `scripts/validate-test-governance.mjs`: one rule for support files; the fixed set of the known gap; the reader of `scripts/test-governance-baseline.json` and the count of cases are removed; paths of deleted files leave the fixed path set.
- `scripts/check-storage-path.mjs`: `storage/test-support/` is not production code, and production code uses no test support. `scripts/storage-path-baseline.json`: the entries of the deleted files are removed.
- `tests/test-governance-rules.test.mjs`: the table of the new rule replaces the two tables of the lists.

## Reasoning

A rule that names the owner needs no list, and it is the same for a test and for the file that arranges its rows. The detector and the historical miss that it was built for, a nested module of test support outside the owner, stay covered.
