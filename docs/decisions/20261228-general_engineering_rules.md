---
status: Accepted
id: general_engineering_rules
date: "2026-12-28"
level: L1
decider: Engineer
ruling: "ENG-CONVERGE-LEAN-1228, ENG-FORMAT-OCP-1228, ENG-POLICY-ONE-TRUTH-1228, ENG-CLEANUP-DELETE-FIRST-1228"
discussion: "SUP-CHARTER-TO-REPO-1228, applying ENG-REPO-RULES-GENERAL-1217 and ENG-FORMAT-GRANT-020-1224"
supersedes: none
---

# Keep repair, format and cleanup rules with the work they govern

## Question

How can a contributor find the rules for limiting a repair, extending a stored format and removing obsolete code when starting from the repository alone?

## Options

- Rely on task briefs. Rejected because a contributor can enter through the repository without that brief.
- Copy every instruction into the root rules. Rejected because it duplicates test retirement and review criteria and couples the rules to a particular work schedule.
- Place common constraints in the root rules and details in the roles that apply them. Chosen.

## Criteria

Engineering Doctrine D-P3, D-P4, D-P5, D-P6, D-P8, D-P12, D-P13, D-P14, D-P15 and D-P16.

## Choice

The change follows the division of responsibilities in [the earlier rule adjustments](20261225-methods_adjust_checks_and_rules.md). The root limits the work and points to the builder for format design and cleanup. The reviewer checks the resulting contract and the evidence for each deletion. The existing test author retains the decision on retiring tests.

## Premises

1. A code abstraction for a hypothetical variant and an extension point in a stored format solve different problems. An older reader needs a safe boundary for future data from the first version.
2. A deletion exposes dependencies on the previous implementation. A failed test alone cannot distinguish such a dependency from a broken product guarantee.
3. The existing escalation, independent review and sole-witness rules still apply.

## Effects

- `AGENTS.md` W-4 limits repairs to acceptance blockers, Q-2 requires a concrete failure for each added safeguard or field, and V-7 bounds additional evidence. DA-2 distinguishes unknown descriptive and authority content. W-10 links the cleanup exception to ordinary commit grouping.
- `docs/roles/builder.md` BU-3 distinguishes code variants from formats. BU-9 covers versioning, validation and extension, BU-10 sets deletion order and accounting, and BU-11 separates runtime configuration from bootstrap files.
- `docs/roles/reviewer.md` RV-1 scopes repeat reviews and premise checks, RV-4 applies Q-2, RV-5 checks both parts of the format, RV-8 checks coverage after deletion, and RV-11 keeps citation review with the change.

## Reasoning

A bounded repair can rely on the usual checks unless a specific failure needs more evidence. Keeping the deletion ledger beside the change lets a reviewer verify why a failure can close and which live contract still needs a repair.
