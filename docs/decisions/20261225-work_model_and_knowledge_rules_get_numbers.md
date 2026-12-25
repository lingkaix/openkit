---
status: Accepted
id: work_model_and_knowledge_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "The documents about the work model and about Knowledge state most rules in a section and again in a closing list, and some of them also in other documents"
supersedes: none
---
# The rules of the work model and of Knowledge get numbers and one place each

## Question

The two documents state their rules without a number, a tier or an enforcer, and many of them twice. Which statement keeps the rule?

## Options

- Number every statement. Rejected. Two numbers for one promise can later disagree.
- Move every rule into the closing list. Rejected. A reader of one section would not see its rules.
- Keep each rule once, beside the concept that it is about, and replace it by a link where another document already has it with a number. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

The work model has the promises A-WRK-1 to A-WRK-36, and Knowledge has the promises A-KNW-1 to A-KNW-25. The tiers follow the rule of the earlier groups: tier 1 for authority, secrets, protected content, durability, concurrent write ownership and a report of something that did not happen, and tier 2 for form, identity of records, links and contracts at a real boundary. The closing list of each document is gone; each of its rules is now in the section about its subject.

These rules are replaced by a link, because another document states them with a number:

- Knowledge grants no authority: A-SEC-2.
- A Knowledge Page stores no secret value: A-VLT-24.
- Forgetting stops retrieval and stale candidates before the cleanup of derived data: A-POL-59. That forgotten content does not come back from the same sources is not in A-POL-59 and is a promise of Knowledge.
- A change of an Artifact has Item-backed lineage, when an import may have none, and that an import does not pose as work output: A-PRT-81 and A-PRT-82.
- A failed mutation leaves no partial truth: A-FLT-58.
- Workers have no control edge between them: A-COM-33.
- The backbone of Workspace, Thread, Turn and Item: Core Concepts owns this rule. It has no number there yet.
- A Worker does not read the Knowledge Store directly: the work model links to Knowledge, which has the promise.

Two statements of the work model are plain sentences now, because they say what a thing is and not what must happen: a Context Package is a projection and not a role, and the default setup is not the only valid shape.

A test is named only where it fails when a part of the promise is broken, and "review" stays. No test was found for the rule that redo and refinement keep the earlier attempts.

## Premises

1. No meaning changes. Where the statements of one rule differed in detail, the numbered promise has every detail.
2. A promise about AI assessment or about an improvement proposal states what is owed when that part exists. The number does not say that it is built.
3. Checkable sentences without a requirement word have no number yet.

## Effects

- `docs/core/work-model.md`: A-WRK-1 to A-WRK-36 are new numbers for existing rules; repeated statements are removed or replaced by a link.
- `docs/core/knowledge.md`: A-KNW-1 to A-KNW-25 are new numbers for existing rules; repeated statements are removed or replaced by a link.

## Reasoning

A rule in one place with one number can be named by a test, a Story, a brief or a review, and it cannot disagree with its own copy.
