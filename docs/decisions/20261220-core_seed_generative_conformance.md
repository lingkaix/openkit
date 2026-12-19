---
status: Accepted
id: core_seed_generative_conformance
date: "2026-12-20"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-OPUS-TO-CODEX-1220
discussion: "Core scope sprint of 19 December 2026, reviewed placement plan and integration follow-up"
supersedes: none
---

# State the Generative Apps Conformance Requirements Explicitly

## Question

How can a reader distinguish required outcomes from an implementation report?

## Options

- Leave the conformance cases in the indicative mood. That would imply that the running product already meets every case.
- Use requirement keywords for each existing promise, including the conditions for a shared feedback form.

## Criteria

Engineering Doctrine D-P6, D-P7 and D-P12. Each promise has one owner and an independent reader can identify its exact scope.

## Choice

Use requirement keywords for each existing promise, including the conditions for a shared feedback form.

## Premises

A-1. The original conformance section defines required outcomes. A requirement alone does not establish implementation coverage.

## Effects

- Generative Apps A-GEN-4, A-GEN-12 and A-GEN-22 through A-GEN-23 clarify the obligations for references, widget bindings, schema changes and external effects.
- A-GEN-26 through A-GEN-35 state the same ten observable outcomes as requirements. A-GEN-31 limits the approval rule to rendering the exact admitted revision and preserves current authorization for that render and later calls.

## Reasoning

The same admission and refusal conditions survive the edit. In particular, the feedback promise remains visible even where the implementation lacks an access path.
