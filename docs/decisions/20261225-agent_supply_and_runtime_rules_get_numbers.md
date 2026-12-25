---
status: Accepted
id: agent_supply_and_runtime_rules_get_numbers
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, item 2: numbers and tiers for the rules in the ten Core documents that have none, one commit for each document group, reviewed"
discussion: "The documents about agent supply and about the runtime state many rules twice, in their text and in their closing lists, and some of them a third time in the sandbox document"
supersedes: none
---
# The rules of agent supply and of the runtime model get numbers and one place each

## Question

The two documents state their rules without a number, a tier or an enforcer, and many of them in two or three places. Which statement keeps the rule?

## Options

- Number every statement. Rejected. Two numbers for one promise can later disagree.
- Move every rule into the closing list. Rejected. A reader of one section would not see its rules.
- Keep each rule once, beside the concept that it is about; replace it by a link where another document already has it with a number; keep in the closing list only what belongs to no single section. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P12; the Keep Test and the Anchors section of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

Agent supply has the promises A-SUP-1 to A-SUP-23, and the runtime model has the promises A-RUN-1 to A-RUN-32. The tiers follow the rule of the evidence, security and mediation documents: tier 1 for authority, secrets, protected content, durability and a report of something that did not happen, and tier 2 for form, identity of records, links and contracts at a real boundary.

These rules of the runtime model are replaced by a link, because another document states them with a number:

- Separate facts of the participants that share a Sandbox: A-SBX-15 and A-SBX-23. The same rule for a shared epoch has no number elsewhere and is A-RUN-25.
- An unproved create or delete holds only its own Sandbox, and Core requests no new delete meanwhile: A-SBX-43.
- The close of one participant cleans only that participant, and a cleanup widens to the epoch only after a proved fault of the whole Host: A-SBX-21.
- The environment provider and the Worker Shim report and do not decide, and a report from inside a Sandbox releases nothing: A-SBX-11 and A-SBX-13. The former text also named exclusion and replacement; A-SBX-13 now names them.
- A new process parent adopts no child of its predecessor: A-FLT-42.
- Release, reuse and replacement wait for their proofs: A-FLT-16 and A-FLT-28; the adoption of an execution: A-SBX-33.
- The decision that permits an effect is durable before dispatch: A-FLT-1.

One sentence of the runtime model keeps its text and has no number: a routine delivery of NanoCore and Web must not require a delivery of NanoHost. A-EVO-83, A-FLT-52, A-SBX-48 and A-SBX-49 refuse a Host of another release, and two earlier decisions keep the exact match of Core and NanoHost releases (`20261221-worker_environment_contract_v2.md` and `20261222-worker_contract_mismatch_retirement.md`). Which of the two holds is an open question for the engineer. This record does not answer it.

A test is named only where it fails when a part of the promise is broken, and "review" stays.

## Premises

1. No meaning changes. Where the statements of one rule differed in detail, the numbered promise has every detail.
2. A promise about governed repair states what is owed when that part exists. The number does not say that it is built.
3. Checkable sentences without a requirement word have no number yet.

## Effects

- `docs/core/agent-supply.md`: A-SUP-1 to A-SUP-23 are new numbers for existing rules; repeated statements are removed.
- `docs/core/sandbox.md`: A-SBX-13 also names exclusion and replacement, which the runtime model stated.
- `docs/core/runtime-model.md`: A-RUN-1 to A-RUN-32 are new numbers for existing rules; repeated statements are removed or replaced by a link.

## Reasoning

A rule in one place with one number can be named by a test, a Story, a brief or a review, and it cannot disagree with its own copy.
