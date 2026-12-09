---
status: Accepted
id: engineering_term_cleanup_b1
date: "2026-12-09"
level: L1
decider: engineer
ruling: ENG-TERMS-1209
discussion: "terms-audit r3; reviews/terms-audit-r3.md APPROVE 0"
supersedes: none
---
# Engineering term cleanup, batch B1

## Question

Which approved industry-term replacements land in the non-S5, non-engineer-handle documents, and how does the retired-term guard record them?

## Options

- Rename every surveyed term in one change. Rejected: a row that touches an S5 path or an engineer handle waits for its own batch.
- Land the approved B1 rows, the T-5 and WR-3 edits, and the retired-term guard, and leave S5 paths and engineer handles unchanged. Chosen.

## Criteria

- ENG-TERMS-1209.
- Root `AGENTS.md` T-5, P-12, and DM-8.
- terms-audit r3, section 4, batch B1.

## Choice

B1 renames the approved non-S5, non-handle terms, deletes the dead glossary entries, keeps the time-expiring storage lease, and extends `scripts/validate-agent-session-terminology.mjs` with the Retired Terms table. A row blocks only when this batch removes its last use. Report rows wait for a later batch. R18 and N11 are dropped by engineer ruling ENG-TERMS-KEEP-1209: "primary" stays, and "BWM" stays as written. Neither term is retired.

## Premises

- none registered

## Effects

- Root `AGENTS.md` T-5, S-1, S-2, the safety baseline term, P-5, P-6, P-7c, P-9, P-13, P-20, and the Line 2 sweeps and Line 3 inquiry pointer.
- `docs/roles/writer.md` WR-3.
- `docs/glossary.md` Project-Specific Terms, Overloaded Words, Collisions, and Retired Terms.
- The retired-term check in `scripts/validate-agent-session-terminology.mjs`.
- The B1 wording in the role files, Core documents, cookbooks, and tests named by terms-audit r3 rows R1–R8, R10–R12b, R14–R16, and N1–N10, N12–N14. N11 is not applied.
- F1: `docs/core/protocol.md` lines 512 and 517 say matching terminal Turn event, and the terminal-affiliated guard also blocks `canonical exact-owner terminal`. No other hits, including S5.
- F2: consultant inputs say work state, CONTRIBUTING uses section-P terms, and the live-acceptance cookbook maps observations to issues.
- F3: consultation outcomes say the primary decides.
- Notes: the workflows README sentence starts with a capital, and the change-plan residue is closed with F2.

## Reasoning

The approved audit gives one industry or plain term to each replaced name and retires the coined names. The guard blocks only the rows this batch brings to zero, so a later batch can still report the terms it has not removed. A storage access stays a lease because it ends at `expiresAt` or on revocation. Engineer handles and S5 paths stay out of this change.
