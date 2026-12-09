---
status: Accepted
id: engineering_term_cleanup_b2
date: "2026-12-09"
level: L2
decider: engineer
ruling: ENG-TERMS-1209
discussion: "terms-audit r3 sections 4-6; reviews/terms-audit-r3.md APPROVE 0"
supersedes: none
---
# Engineering term cleanup, batch B2

## Question

Which approved intent-document terms land in the engineer handles and the rest of the B2 footprint?

## Options

- Apply every section 5 line, including N10 and the dropped R18 and N11 lines. Rejected: section 6 skips line 31 and drops lines 66 and 93.
- Apply the 11 approved handle edits, then R9, R17, and R19 on the rest of their B2 footprint, and block those retired terms. Chosen.

## Criteria

- ENG-TERMS-1209.
- Engineer ruling ENG-TERMS-KEEP-1209.
- terms-audit r3, sections 4, 5, and 6, batch B2.

## Choice

B2 applies the 11 approved section 5 edits with that exact text. R9, R17, and R19 then land on the other 20 B2 lines. The guard blocks rebuild probe and rebuild question, two handles, intent handles, and engineering handle. R18 and N11 are dropped by engineer ruling ENG-TERMS-KEEP-1209: "primary" stays, and "BWM" stays as written. N10 is skipped. R20 changes only the five handle lines in those 11 edits. Core and AGENTS.md "product truth" and "structured truth" stay for B4, and those guard rows stay `report`. No S5 path is edited by hand.

## Premises

- none registered

## Effects

- `docs/engineering-doctrine.md` Purpose, the scarce-attention premise, D-P1, D-P7, D-P9, WCW L2, and FLOW items 1 and the trace sentence.
- `docs/product-vision.md` sections 3.1, 4.1, and 8.1.
- Root `AGENTS.md` introduction, the owner term, section H, H-1, H-2, the Intent family, DM-7, P-5, P-7a, P-7e, P-13, and P-25.
- `docs/roles/coordinator.md` CO-12 and P-22, `docs/roles/auditor.md` AU-6 trace, and `docs/roles/writer.md` leading words.
- `docs/glossary.md` Clean-room rebuild and the four Retired Terms rows now at `block`.
- The comment and test name in `tests/agents-rules-structure.test.mjs`, and the comment in `scripts/validate-doc-model.mjs`.

## Reasoning

The engineer approved eleven handle sentences and kept "primary" and "BWM". The other twenty lines are the section 1 footprint of R9, R17, and R19 outside those sentences: ten in `AGENTS.md`, CO-12 and P-22, the structure-test comment and name, the doc-model comment, the glossary criterion, the auditor trace, the writer leading words, and P-7a and P-7e. The engineering-handle guard row is added at `block`; B1 had not listed it. No listed line is an S5 path, so none is deferred to B4.
