---
status: Accepted
id: evidence_and_security_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "Ten Core documents state rules with MUST, but a test or a brief cannot name one of them"
supersedes: none
---
# The rules of the evidence and security documents get numbers and tiers

## Question

`docs/core/README.md` asks that each checkable promise is one list item with a number, a tier and an enforcer. The evidence and security documents state their rules without them. Which statements get a number, and with which tier?

## Options

- Number every sentence with a requirement word, also a repeated one. Rejected. One promise would then have two numbers and could change in one place only.
- Rewrite both documents. Rejected. The rules are accepted, and only their form is incomplete.
- Number each rule once in its present meaning, and remove a rule that another numbered promise already states. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

The evidence document has the promises A-EVD-1 to A-EVD-23, and the security document has A-SEC-1 to A-SEC-13.

Tier 1 goes to a rule about authority, which includes what data from outside may decide, about secrets and protected content, or about a report of something that did not happen. That last group has the rules about complete audit coverage, about sums and precision of measured usage, about cost, and about gaps in captured content. Tier 2 goes to the form, the links and the separation of stored records.

A test is named only where it fails when a part of the promise is broken. "review" stays, because no test covers a whole promise. No test is named in the security document.

The numbers go to the rules that have a requirement word. Some checkable sentences without one still have no number and are left for a later change: the outcome of a repair call is recorded as unknown when the evidence is not sufficient, the record of a scoped abandonment, and the rule that a new default or collector does not reconstruct an absent fact.

Two statements are not numbered and are removed. The rule that material outside the audience of the destination is excluded before generation is already A-POL-116. The rule that says which document owns the usage record repeats the opening of the evidence document.

## Premises

1. No meaning changes. A sentence that held several rules in running text, or a list below a sentence, is now one list item for each promise.
2. A security rule about findings, advisory feeds or monitoring states what is owed when that part exists. The number does not say that it is built.

## Effects

- `docs/core/evidence.md`: A-EVD-1 to A-EVD-23 are new numbers for existing rules; one statement about document ownership is removed.
- `docs/core/security.md`: A-SEC-1 to A-SEC-13 are new numbers for existing rules; one rule is removed because A-POL-116 states it.

## Reasoning

A rule without a number cannot be named by a test, a Story, a brief or a review. The number makes a missing test visible, and the tier says how much proof the rule deserves.
