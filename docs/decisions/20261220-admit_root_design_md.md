---
status: Accepted
id: admit_root_design_md
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-TRUTH-NEEDS-COORD-1220
discussion: "TRUTH-HYGIENE-1220 ruling on docsmap-stale-19-design-unclassified"
supersedes: none
---

# Admit Root DESIGN.md to the Documentation Model

## Question

How should root `DESIGN.md` be classified and indexed so it is no longer an unclassified canonical document outside the documentation model?

## Options

- Move `DESIGN.md` under `docs/` and rewrite every consumer link. Rejected: `apps/web/AGENTS.md`, `apps/web/README.md`, end-to-end comments, and `apps/web/scripts/gen-tokens.mjs` cite the root path, and root `DESIGN.md` follows the `design.md` convention.
- Add a general root-document classification mechanism for arbitrary root Markdown files. Rejected: violates Q-2 by introducing a mechanism beyond the single present need.
- Admit root `DESIGN.md` in place as one new `design-standard` document type via a single DM-9 change across `AGENTS.md` section DM, `scripts/validate-doc-model.mjs`, `scripts/lib/doc-fields.mjs`, `scripts/generate-doc-index.mjs`, and their tests. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, and D-P11 require one owning classification, machine-checked metadata and index generation, and no speculative mechanism.

## Choice

Keep `DESIGN.md` at the repository root, admit it as the single `design-standard` document type with its current frontmatter fields (`name`, `kind`, `status`, `updated`, `canonical`, `sources`, and type-owned nested string-mapping `tokens`), regenerate `docs/INDEX.md`, retarget the broken archived cookbook link at `DESIGN.md:625` to `legacy:docs/cookbooks/claude-design-web-ui-loop.md`, and remove `docsmap-stale-19-design-unclassified` from the convergence inventory and baseline.

## Premises

A-1. Root `DESIGN.md` is the accepted presentation design standard for the OpenKit Web UI and is referenced in place across `apps/web/`.

A-2. The archived cookbook `legacy:docs/cookbooks/claude-design-web-ui-loop.md` was removed from the live tree in the legacy reset (`legacy-docs-20261205`), so admitting `DESIGN.md` to documentation link validation requires retargeting its reference at `DESIGN.md:625` to `legacy:docs/cookbooks/claude-design-web-ui-loop.md`.

## Effects

- [AGENTS.md](../../AGENTS.md) section DM adds the `Design standard` family row for root `DESIGN.md`.
- `scripts/lib/doc-fields.mjs` adds the `design-standard` field schema and restricts nested string-mapping parsing to type-owned `tokens` on `design-standard`.
- `scripts/validate-doc-model.mjs` classifies regular root file `DESIGN.md` as `design-standard` without admitting other root files.
- `scripts/generate-doc-index.mjs` adds the `Design Standard` section and regenerates `docs/INDEX.md`.
- `tests/doc-fields.test.mjs` and `tests/doc-model.test.mjs` cover the new `design-standard` type and enforce that no general root-file mechanism is admitted.
- `docs/core/convergence-inventory.json`, `docs/core/convergence-baseline.json`, and `docs/core/truth-index.json` retire `docsmap-stale-19-design-unclassified` (`stale: 1 -> 0`).

## Reasoning

Admitting `DESIGN.md` in place preserves every consumer reference and the root `design.md` convention while bringing the file under the same metadata, link, and index checks as the rest of the classified corpus.
