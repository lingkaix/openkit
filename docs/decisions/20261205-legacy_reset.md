---
status: Accepted
id: legacy_reset
date: "2026-12-05"
level: L2
decider: engineer
ruling: ENG-LEGACY-OUT-1205
discussion: "rc2-plan.md section 8 tail; decision-log row ENG-LEGACY-OUT-1205"
supersedes: none
---
# Legacy Documentation Reset

## Question

How does the repository stop workers from reading `docs/specs/`, `docs/changes/`, and pre-reset `docs/decisions/` as current truth while preserving their bytes and the clauses that still bind during the v0.2.0 transition?

## Options

- Keep the directories in the repository until every successor lands. Rejected: workers continue to read superseded forms as current truth.
- Delete the bytes without an archive. Rejected: reviewers lose the clauses that still bind transition areas.
- Remove the directories from the tree, preserve their bytes in an annotated archive, and move still-valid content successor first. Chosen.

## Criteria

- ENG-LEGACY-OUT-1205.
- Root `AGENTS.md` DM-8, H-1, and P-12.
- Ranked trade-off RT-1: safety, correctness, authority, and scope override convenience.

## Choice

`docs/specs/`, `docs/changes/`, and pre-reset `docs/decisions/` leave the repository tree. Their bytes stay in the annotated tag `legacy-docs-20261205` and in the knowledge-base raw area. Old records are not current authority. Their still-valid content moves into the new truth forms later, successor first. Until v0.2.0 final, the reviewer of a change checks the archived accepted clauses for the area that the change touches.

## Premises

- none registered

## Effects

- `docs/specs/`, `docs/changes/`, and pre-reset `docs/decisions/` are archived under tag `legacy-docs-20261205` and in the knowledge-base raw area.
- `docs/decisions/` restarts with this record.
- Old records are not authority; valid content moves successor first.
- Reviewers check archived clauses for the area they touch until v0.2.0 final.
- Root `AGENTS.md`: the term "decision record", H-1, the Contract layer row, DM-8, the family table Legacy archive row, the family table Decision records row, R-3, and TC-5.
- `apps/web/AGENTS.md`: design authority is `DESIGN.md`; rules WEB-D1, WEB-D2, and WEB-D3 govern the exposed design-surface check, human frame sign-off, and human fidelity approval.
- `skills/AGENTS.md`, `docs/core/AGENTS.md`, and `tests/support/host/AGENTS.md`: references to removed records are `legacy:` markers.
- `scripts/validate-doc-model.mjs`, `scripts/lib/doc-fields.mjs`, `scripts/generate-doc-index.mjs`, story validation, retained-format and release-promotion readers, documentation indexes, and inbound textual references.

## Reasoning

The engineer ruled that the three directories leave now so workers stop reading them as current truth. The archive preserves evidence and transition obligations without giving the old forms a writable home in the repository.
