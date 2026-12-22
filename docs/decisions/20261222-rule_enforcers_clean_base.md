---
status: Accepted
id: rule_enforcers_clean_base
date: "2026-12-22"
level: L1
decider: SUPERVISOR
ruling: CLEAN-BASE-1222
discussion: "CLEAN-BASE-1222 rule enforcement alignment after deleting legacy count-ratchet scripts (b7f390524)"
supersedes: none
---

# Align Rule Enforcer References After Clean-Base Check Retirement

## Question

How should `AGENTS.md` (`Q-3`, `V-9`) and `docs/core/module-map.md` record rule enforcement after `CLEAN-BASE-1222` deleted the legacy count-ratchet scripts (`scripts/check-module-deps.mjs`, `scripts/check-convergence-ratchet.mjs`) and replaced package boundary checks with `scripts/check-package-boundaries.mjs`?

## Options

- Keep `scripts/check-module-deps.mjs`, `scripts/module-boundary-baseline.json`, and `scripts/check-convergence-ratchet.mjs` listed as active enforcers in `AGENTS.md` and `docs/core/module-map.md`. Rejected: leaves broken enforcer claims pointing to deleted scripts, violating `DM-1` and `P-30`.
- Restore the deleted count-ratchet scripts and their baseline JSON files. Rejected: violates the `CLEAN-BASE-1222` decision to remove count-ratchet gate machinery and retain only non-count structural checks.
- Point `Q-3` to the active non-count `scripts/check-package-boundaries.mjs` check and mark unbuilt cross-module port enforcement (`to-build:module-port-lint`) and public-seam import verification (`to-build:public-seam-lint`) explicitly as `to-build`, updating `docs/core/module-map.md` in the same change. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8, D-P11, and rule `P-30` require every `Enforced-by` claim to point only to an existing executable check or an explicit `to-build:<name>` marker.

## Choice

Update `AGENTS.md` `Q-3` to cite `check:scripts/check-package-boundaries.mjs` plus `to-build:module-port-lint`, update `AGENTS.md` `V-9` to cite `to-build:test-tag-lint + to-build:public-seam-lint`, and update `docs/core/module-map.md` to reference `scripts/check-package-boundaries.mjs`, `scripts/check-structure.mjs`, and `to-build:module-port-lint` instead of the deleted `scripts/check-module-deps.mjs` and `scripts/module-boundary-baseline.json`.

## Premises

A-1. Phase 1 of `CLEAN-BASE-1222` deleted `scripts/check-module-deps.mjs`, `scripts/module-boundary-baseline.json`, and `scripts/check-convergence-ratchet.mjs`, and `b7f390524` replaced the package-to-app and schema-package checks in `package.json` `check:repo` with `scripts/check-package-boundaries.mjs`.

## Effects

- [AGENTS.md](../../AGENTS.md) updates `Enforced-by` on `Q-3` and `V-9`.
- [docs/core/module-map.md](../core/module-map.md) replaces references to `scripts/check-module-deps.mjs` and `scripts/module-boundary-baseline.json` with `scripts/check-package-boundaries.mjs`, `scripts/check-structure.mjs`, and `to-build:module-port-lint`.
- [docs/INDEX.md](../INDEX.md) is regenerated to register this decision record.

## Reasoning

Rule tables and Core documents must accurately state what is mechanically enforced today versus what remains `to-build` under `P-30`, avoiding dead script citations while keeping `Q-3` package boundary enforcement active in `check:repo`.
