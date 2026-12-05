---
status: Accepted
id: story_truth_envelope_migration
date: "2026-12-07"
level: L1
decider: engineer
ruling: TRUTH-FRAMEWORK rc2 stream A
discussion: "v021 rc2-plan.md section 8 item A2; GO-WITH-CHANGES review truth-design-astra-r2"
supersedes: none
---
# Story Truth Envelope Migration

## Question

How do committed L6 Stories enter the common truth envelope without retaining the scalar `contracts` metadata format?

## Options

- Keep `contracts` beside `anchors` during migration. Rejected: two authored trace formats let readers disagree.
- Drop archived citations. Rejected: accepted transition debt would become invisible.
- Move Stories to the common envelope in one change, keep exact IDs as traces, and carry unresolved or archived citations as explicit gap markers. Chosen.

## Criteria

- TRUTH-FRAMEWORK scope item 4.
- DOC-MODEL v2 draft sections C through F.
- No Story is added, removed, or replaced in this migration.

## Choice

Story metadata uses the common envelope fields and the closed `anchors` array. `anchors` is the sole authored upward trace. Exact contract IDs are checked against their owning structured contract. `legacy:` and `unresolved:` entries are explicit citation gaps rather than resolved traces. The Story writer is `test-author` and the migration level is `L1`.

## Premises

- Archived accepted clauses remain binding only as transition debt until their successors land.

## Effects

- `tests/stories/*.story.md` metadata changes from `contracts` to `anchors` and gains the common envelope fields.
- `scripts/lib/doc-fields.mjs` owns the closed Story schema and the common envelope schema.
- `scripts/lib/story-metadata.mjs`, `scripts/validate-story-schema.mjs`, and Story tests switch to that schema with no dual format.
- `docs/core/truth-index.json` becomes the generated truth registry; the old inventory moves to `docs/core/convergence-inventory.json`.

## Reasoning

A single authored edge form prevents dual readers while preserving the evidence that current Stories still cite archived or whole-document truth. Gap markers keep that debt visible for qualification instead of treating it as resolved contract coverage.
