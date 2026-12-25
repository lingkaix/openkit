---
status: Accepted
id: security_document_names_no_decoys
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DECOY-WORDS-1225"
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

The sentences that say or assume that decoys work leave the document. No promise with an A-SEC number names decoys, so no numbered promise changes. Two of the numbered principles did: principle 13 loses its sentence about them. Principle 15 keeps its words "Deception and testing stay inside systems the operator owns", because they set a limit and claim no protection. The row about periodic scans stays without its half about decoys, because it is the limit of the promise about advisory feeds that still stands.

## Premises

1. No product code places, recognizes or reports a decoy.

## Effects

- `docs/core/security.md`, principle 13: the sentence about inert deception assets ends.
- `docs/core/security.md`, Defense Loop, step 3: the item about inert deception assets ends.
- `docs/core/security.md`, Limits And Trade-offs: the row about decoys touched by legitimate work ends, and the row about periodic scans no longer names decoys.

## Reasoning

A security document is read to learn what is protected. A protection that is only described makes that answer wrong.
