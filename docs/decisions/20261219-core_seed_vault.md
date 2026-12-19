---
status: Accepted
id: core_seed_vault
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Vault Model to Its Seed Promises

## Question

Which Vault statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep the Prohibited Surfaces list beside the invariant. Rejected: two lists of the same surfaces drift; the invariant did not name agent catalog entries, manifests, images or release artifacts.
2. Keep every promise, merge the two surface lists into one anchor, replace wire values with plain meaning, and mark checkable promises as anchors. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6, D-P7 and D-P15.

## Choice

The Vault model keeps its principles, boundary, scope, concepts and every promise as 28 anchors `A-VLT-1` to `A-VLT-28`.

## Premises

A-1. The Vault record schemas own the exact non-secret fields and the exposure class values.

## Effects

- `docs/core/vault.md` opening and Purpose: merged into the owns statement and one purpose paragraph.
- Scope: the cross-scope rule becomes `A-VLT-1`.
- Core Concepts: "the Vault specification owns" becomes the record schemas; the reserved `VaultAudit` name kept.
- Authority And Projection Boundaries, Lifecycle And Failure Semantics, Injection Contract: rewritten as anchors `A-VLT-2` to `A-VLT-23`; "NanoCore" becomes Core; the exposure class wire values become their meaning; the historical exposure-end field becomes "a historical exposure end time".
- Prohibited Surfaces: merged into `A-VLT-24` with the invariant's surface list; the deployment-shape paragraph merged into `A-VLT-28`.
- Invariants: the injection-outside-prompt invariant merged with `A-VLT-17`; plan, receipt and use invariants merged into `A-VLT-27`; cross-scope invariant merged with `A-VLT-1`.
- Related Docs: deleted (the README term index and the boundary links route readers).

## Reasoning

Every promise stays; only motivation, navigation and duplicate lists leave, and wire names give way to their meaning so that the text survives a new schema.
