---
status: Accepted
id: mediation_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "The mediation document states many rules twice, in its text and in its closing list"
supersedes: none
---
# The rules of the mediation document get numbers and one place each

## Question

The mediation document states its rules without a number, a tier or an enforcer, and many of them in two places. Which statement keeps the rule?

## Options

- Number both statements. Rejected. Two numbers for one promise can later disagree.
- Move every rule into the closing list. Rejected. A reader of one section would not see its rules.
- Keep each rule once, beside the concept that it is about, and keep in the closing list only what belongs to no single section. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

The document has the promises A-MED-1 to A-MED-40. The tiers follow the rule of the evidence and security documents: tier 1 for authority (also what a decision can be, who may take part in it, and which Tool a model may reach), secrets, protected content and a report of something that did not happen, and tier 2 for form, identity of records, links and contracts at a real boundary.

Three rules are replaced by a link, because another document states them with a number: the truthful attribution of principal, actor and on-behalf-of identity (A-POL-6 and A-POL-11), the unresolved required gate that releases nothing (A-SEC-3; that it blocks or escalates stays as a sentence beside the link), and the check of the destination immediately before publication (A-POL-117).

The list of what a capability mediation component does not do was in the text and in the closing list. A-MED-14 and A-MED-15 now hold it once.

The rule that mediation is not to be confused with capability flags or supply declarations separates two terms, and no test can decide it. It is now a plain sentence without a number.

A test is named only where it fails when a part of the promise is broken, and "review" stays.

## Premises

1. No meaning changes. Where the two statements of one rule differed in detail, the numbered promise has both details.
2. A promise about gates, transforms, participants or budgets states what is owed when that part exists. The number does not say that it is built.
3. Checkable sentences without a requirement word have no number yet. This includes the text about governed repair calls, which describes a design that is not built.

## Effects

- `docs/core/mediation.md`: A-MED-1 to A-MED-40 are new numbers for existing rules; repeated statements are removed.

## Reasoning

A rule in one place with one number can be named by a test, a Story, a brief or a review, and it cannot disagree with its own copy.
