---
status: Accepted
id: core_seed_doctrine
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Core Doctrine Model to Its Seed Promises

## Question

Which statements of the Core doctrine model pass the keep test, and how are they written so that they explain themselves?

## Options

1. Keep Purpose, Relationships To Other Core Aspects and Abstract Realization Notes. Rejected: they restate the opening, the README term index and the invariants.
2. Keep principles, terms, boundaries and invariants, rewritten, with the checkable promises as anchors. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P7; the retired-term list in `docs/glossary.md` (T-5).

## Choice

The Core doctrine keeps its principles, six canonical terms, boundaries and 19 anchors `A-DOC-1` to `A-DOC-19`. The retired term "durable product truth" becomes `Core source of truth`, with the same definition.

## Premises

A-1. The glossary retires "product truth" and names "source of truth" as its replacement.

## Effects

- `docs/core/doctrine.md` opening and Purpose: merged into one owns statement; Purpose deleted as motivation.
- Principles: the agent-native operation rule and the agent principal rule moved to Invariants as anchors `A-DOC-7` to `A-DOC-9`; the routine-setup sentence about agents inside current authority merged into `A-DOC-19`; "NanoCore internal agent" becomes "Core internal agent"; the Policy link points to the Policy document.
- Canonical Terms: `Durable product truth` renamed `Core source of truth`.
- Boundaries And Non-Goals: rewritten as bullets, no criterion changed.
- Invariants: rewritten as anchors.
- Relationships To Other Core Aspects and Abstract Realization Notes: deleted (the README term index routes owners; the realization notes restate `A-DOC-1` to `A-DOC-5`).
- `docs/core/README.md` required aspect set and term index: the renamed term.
- `docs/core/architecture.md` two statements: the renamed term.

## Reasoning

The doctrine statements are the cross-aspect promises that a replacement must keep; only restatement and navigation leave. The renamed term keeps its definition, so no criterion changes.
