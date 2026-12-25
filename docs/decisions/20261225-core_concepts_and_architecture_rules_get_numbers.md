---
status: Accepted
id: core_concepts_and_architecture_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "The documents about the core concepts and about the architecture state most rules in a section and again in a closing list, and some of them also in other documents"
supersedes: none
---
# The rules of the core concepts and of the architecture get numbers and one place each

## Question

The two documents state their rules without a number, a tier or an enforcer, and many of them twice. Which statement keeps the rule?

## Options

- Number every statement. Rejected. Two numbers for one promise can later disagree.
- Move every rule into the closing list. Rejected. A reader of one section would not see its rules.
- Keep each rule once, beside the concept that it is about, and replace it by a link where another document already has it with a number. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

The core concepts have the promises A-CON-1 to A-CON-14, and the architecture has the promises A-ARC-1 to A-ARC-22. The tiers follow the rule of the earlier groups: tier 1 for authority, secrets, protected content, durability, concurrent write ownership and a report of something that did not happen, and tier 2 for form, identity of records, links and contracts at a real boundary. The closing list of each document is gone; each of its rules is now in the section about its subject. The rule about deployment had no section and has a short one now.

These rules are replaced by a link, because another document states them with a number:

- One Turn in flight for each Thread, and distinct Threads for parallel work: A-RUN-12.
- A Worker run uses exactly the assignment that Core admitted: A-RUN-9.
- No projection redefines the root model: A-EVO-95.
- A User preference does not change shared configuration: A-IDN-31.
- Core claims no atomic completion across its store and an external effect: A-FLT-63. An outcome without proof stays explicit: A-FLT-59.
- The environment provider converges on the desired state, and a report of the provider or of the Worker Shim decides no admission or lifecycle: A-SBX-13. That Core decides placement: A-ARC-5.
- Sign-in and Token revocation work without the communication owner and the backend owners: A-IDN-12. A-ARC-9 keeps the order of readiness, Audit and the governed repair call.
- A product surface selects no Provider route and no part of the runtime: A-WRK-26.

The rule against stale and conflicting changes stood under Thread and under Turn. One promise under Thread (A-CON-11) now names both. The old sentence under Thread also said that a replayed command is rejected. That was wrong for an exact replay, which returns the original result (A-PRT-57, A-STO-26); the promise now says so.

A test is named only where it fails when a part of the promise is broken, and "review" stays.

## Premises

1. No meaning changes, with one exception: the correction for an exact replay in A-CON-11. Where the statements of one rule differed in detail, the numbered promise has every detail.
2. A promise about external platforms states what is owed when one is integrated. The number does not say that it is built.
3. Checkable sentences without a requirement word have no number yet.

## Effects

- `docs/core/core-concepts.md`: A-CON-1 to A-CON-14 are new numbers for existing rules; repeated statements are removed or replaced by a link.
- `docs/core/architecture.md`: A-ARC-1 to A-ARC-22 are new numbers for existing rules; repeated statements are removed or replaced by a link.
- `docs/core/sandbox.md`: A-SBX-13 also has the duty of the environment provider to converge on the desired state, which stood in the architecture document.
- `docs/core/work-model.md`: its sentence about the backbone names A-CON-5.

## Reasoning

A rule in one place with one number can be named by a test, a Story, a brief or a review, and it cannot disagree with its own copy.
