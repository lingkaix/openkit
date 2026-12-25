---
status: Accepted
id: communication_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "The communication document states that the planes stay separate six times, and repeats rules of the protocol document"
supersedes: none
---
# The rules of the communication document get numbers and one place each

## Question

The communication document states its rules without a number, a tier or an enforcer, and many of them in two or more places. Which statement keeps the rule?

## Options

- Number every statement. Rejected. Two numbers for one promise can later disagree.
- Move every rule into the closing list. Rejected. A reader of one section would not see its rules.
- Keep each rule once, beside the concept that it is about, and replace it by a link where another document already has it with a number. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

The document has the promises A-COM-1 to A-COM-38. The tiers follow the rule of the evidence, security, mediation and runtime documents: tier 1 for authority, secrets, protected content, durability and a report of something that did not happen, and tier 2 for form, identity of records, links and contracts at a real boundary.

The separation of the four planes was stated six times. A-COM-31 and A-COM-32 now hold it with every detail.

The section about observable acceptance and the closing list repeated the rules of the sections above them. Their details are now in the promises of those sections.

Three rules are replaced by a link, because the protocol document states them with a number: every binding uses the event envelope (A-PRT-84), a tolerant parser of a client (A-PRT-85), and no public pause status from a pending request (A-PRT-79).

The sentence that bindings must follow the command idempotency of the protocol named no rule of its own. It is now a plain sentence with the link.

A test is named only where it fails when a part of the promise is broken, and "review" stays.

## Premises

1. No meaning changes. Where the statements of one rule differed in detail, the numbered promise has every detail.
2. A promise about security notices states what is owed when they exist. The number does not say that it is built.
3. Checkable sentences without a requirement word have no number yet.

## Effects

- `docs/core/storage.md`: A-STO-67 gets two details from the communication document, the Turn IDs and the condition that the resulting state is equivalent for replay. Communication links to it.
- `docs/core/communication.md`: A-COM-1 to A-COM-38 are new numbers for existing rules; repeated statements are removed or replaced by a link.

## Reasoning

A rule in one place with one number can be named by a test, a Story, a brief or a review, and it cannot disagree with its own copy.
