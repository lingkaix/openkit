---
status: Accepted
id: quality_checks_after_the_clean_base
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, assigned by the SUPERVISOR as a condition of the merge to main (row clean-base-quality-gates-1222)"
discussion: "commit d2bde898f, which deleted the five checks; capability-gaps-1223"
supersedes: none
---

# Which of the five deleted repository checks return

## Question

The clean base deleted five checks together with the mechanisms that they counted: the module dependency ratchet, the type budget of the test files, the census of synchronous calls on Main, the convergence ratchet, and the check of the truth index inventory. Each one held a baseline of an older structure. Which of them guards something that no other check guards today, and in what form does it return?

## Options

- Restore all five with new baselines. Rejected. A baseline of known violations keeps them in place, and three of the five would compare the repository with an inventory that no longer exists.
- Restore none and record nothing. Rejected. Two real gaps would stay unseen.
- Decide for each check, by the fact that it protects. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P11 and D-P13; `AGENTS.md` Q-2, Q-3, Q-7 and P-30.

## Choice

| Deleted check | Decision | What guards the fact now |
|---|---|---|
| `check-convergence-ratchet.mjs` | Stays deleted | It only added up other checks. `check-structure.mjs` and `check-storage-path.mjs` hold their own limits. |
| `check-truth-index.mjs` | Stays deleted | Its inventory is gone. `generate-truth-index.mjs --check` keeps the published index equal to its source. |
| `validate-main-sync-apis.mjs` | Stays deleted | The rule is about time, not about names: the same module runs on Main and in a worker. `check-storage-path.mjs` keeps databases and transactions off Main. The measured delay of the Main loop, with its limits of 20 ms at p99 and 50 ms at p99.9, is the proof for file work. |
| `check-module-deps.mjs` | Stays deleted; the need stays open | `check-package-boundaries.mjs` guards packages and apps, and `check-structure.mjs` guards import cycles. Nothing guards an import past the public entry point of a module inside NanoCore. `AGENTS.md` Q-3 already names the check to build for it, and it starts without a baseline once `docs/core/module-map.json` describes the new modules. |
| `check-test-types.mjs` | Returns without a budget | Nothing checks the types of test files today, and they have known errors. They are repaired first, by 2026-12-29; then the ordinary type check includes the test files and fails on the first error. |

## Premises

1. The five checks were deleted in one commit, and no later check reads their baselines.
2. A count that may only shrink does not tell a new violation from an old one that was replaced.

## Effects

- No rule changes. The two open needs have an owner and a date in the work state of the coordinator.

## Reasoning

A check earns its place by a violation that it alone would find. For three of the five there is none. For the other two the old form measured distance from a past state, while the useful form has no baseline at all.
