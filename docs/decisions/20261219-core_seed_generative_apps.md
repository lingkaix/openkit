---
status: Accepted
id: core_seed_generative_apps
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Generative Apps Model to Its Seed Promises

## Question

Which Generative Apps statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep the database engine, the schema-model origin and the operator-skill recommendation in Core. Rejected: they are implementation choices or history; the retained-format register owns the exact file and markers, and the Kernel has no scenario limit anyway.
2. Move the Observable Conformance scenarios to NanoCore tests. Rejected: no contract test names these scenarios yet, so they stay in Core as anchors and are listed as a test gap.
3. Keep every promise, rewrite without technology names, and mark checkable promises as anchors. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P4, D-P6 and D-P7; writer rule WR-6 (a technology choice in normative text needs a decision and its reason).

## Choice

The Generative Apps model keeps its purpose, terms, principles and every promise as 35 anchors `A-GEN-1` to `A-GEN-35`, including the shared feedback form case.

## Premises

A-1. The retained-format register owns the exact Light App data file family, its markers and its readers.

## Effects

- `docs/core/generative-apps.md` opening, Purpose and Relationships And Realization: merged into the opening (owners and purpose) and a Scope section with `A-GEN-1`; the list of implementation decisions deleted (the README two-truths rule covers it).
- Canonical Terms: the database engine and the schema-model origin deleted; "one database per Light App with format and definition markers" kept; the operator-skill recommendation deleted (the Kernel has no scenario limit).
- Agent Understanding And Data Access, Reusable Agent Behavior, Presentation And Interaction, Durable Authority And Lifecycle, Permissions And Accountability: rewritten as anchors `A-GEN-2` to `A-GEN-25`; "trusted NanoCore code" becomes trusted Core code; the migration paragraph split into `A-GEN-20` and `A-GEN-21`.
- Observable Conformance: the preface deleted (the README two-truths rule covers it); scenarios kept as `A-GEN-26` to `A-GEN-35`.

## Reasoning

The promises describe what users and agents can rely on with any storage engine. The shared feedback form promise stays although current code refuses non-members, because the engineer set it as intent; the contradiction is reported as a finding for its owner.
