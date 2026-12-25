---
status: Accepted
id: security_document_names_no_decoys
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "Instruction of 2026-12-25 05:10Z to the primary of the access track: remove both lines about decoys from docs/core/security.md"
discussion: "A comparison of the product with an earlier release found that the security document describes decoys that no code provides"
supersedes: none
---
# The security document no longer describes decoys

## Question

The security document said that OpenKit places decoys and contains an actor that touches one. Commit d2bde898f deleted that mechanism, which was switched off before. Should the document still describe it?

## Options

- Keep the sentences as a plan. Rejected. A reader would count on a protection that does not exist, and a plan belongs in an issue.
- Remove them. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P13.

## Choice

The sentences about decoys leave the document. No numbered promise names decoys, so no promise changes.

## Premises

1. No product code places, recognizes or reports a decoy.

## Effects

- `docs/core/security.md`, Defense Loop, step 3: the item about inert deception assets ends.
- `docs/core/security.md`, Limits And Trade-offs: two rows end, the one about periodic scans, whose mitigation relied on decoys, and the one about decoys touched by legitimate work.

## Reasoning

A security document is read to learn what is protected. A protection that is only described makes that answer wrong.
