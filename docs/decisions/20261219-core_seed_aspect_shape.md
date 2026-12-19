---
status: Accepted
id: core_seed_aspect_shape
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; follows the Core seed scope decision"
supersedes: none
---

# Align the Core Aspect Shape with the Seed Keep Test

## Question

Which sections must a Core aspect file have after the keep test and the placement table apply?

## Options

1. Keep the template with Purpose, Canonical Terms, Boundaries And Non-Goals, Invariants, Relationships To Other Core Aspects and Abstract Realization Notes as required sections. Rejected: an implementation notes section invites mechanism, which the placement table sends to code and tests, and separate purpose and relationship sections mostly restate the opening.
2. Require the content, not the headings: an opening with purpose, owns and does-not-own and links to neighboring owners, then principles, concept and promise sections, and invariants, with every checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P12.

## Choice

The README aspect file standard lists the opening, Principles, concept and promise sections, and Invariants. The opening carries the purpose, the boundary and the links to neighboring owners. No implementation notes section. Every anchor uses the requirement keywords.

## Premises

A-1. A mechanism is current behavior; code and tests state it, and a Core copy drifts.

## Effects

- `docs/core/README.md` Aspect File Standard: new template and its explanation; Requirement Keywords: anchors use the keywords.
- `docs/core/AGENTS.md`: the required-sections rule now names the content of the new template instead of the old section list.

## Reasoning

The old template made each aspect keep sections that the keep test empties. Requiring content instead of headings keeps purpose, boundary and relationships in the opening, where a reader finds them first, and removes the place where mechanism accumulated.
