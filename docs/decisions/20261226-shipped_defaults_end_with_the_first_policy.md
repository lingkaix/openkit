---
status: Accepted
id: shipped_defaults_end_with_the_first_policy
date: "2026-12-26"
level: L1
decider: Policy owner 416e6323; format seat 28e5fe96 for the stored candidate
ruling: "first-run-defaults-1218: the defaults decide until a Policy write takes effect, and a person reads which of them end before the first Policy is confirmed"
discussion: "Row first-run-defaults-1218. A new server answered nobody until an administrator had applied a Policy that proposed the presets."
supersedes: none
---

# The shipped conversation defaults end with the first Policy

## Question

A-POL-15 says which context presets are active. Core wrote them into the first proposal, so a new server refused every conversation until somebody applied one. When are the presets active, and what ends them?

## Options

- Write the presets into `server.jsonc` at the first start. Rejected. A statement needs a person as its author, and no person decided it.
- Count the recorded Policy decisions. Rejected. The decision is recorded before the write, so a refused attempt would end the defaults.
- Store a new fact for the end of the defaults. Rejected. The records of the application already show whether a Policy write took effect.
- Let the defaults decide while the Policy is empty and no write took effect. Chosen.

## Criteria

Product Vision, first useful work without help; Engineering Doctrine D-P5, D-P6, D-P13 and D-P15.

## Choice

Core reads the end of each recorded Policy write. One write with a persisted revision ends the defaults for good, also when the Policy is empty later. A write that Core refused before it wrote the file ends nothing. A write that began, no longer runs and has no recorded end is unknown: conversations answer 503, and an administrator can still read and propose. The next Policy that is applied settles it.

The defaults are no part of the Policy document. The read answer shows them beside it, with one ready statement for each. The first candidate names which defaults it keeps and which it ends, and the person reads that in words before the confirmation. Application computes it again and refuses a candidate that differs or does not say it.

## Premises

1. A kept default becomes a statement with an author. It ends when that person is no longer an administrator (A-POL-93).
2. The names of the presets are stored in candidates from now on. A name is not used again with another meaning.
3. An earlier Core refuses a candidate with the new member. After a return to it, the person proposes again.

## Effects

- The Policy member of `ConfigurationCandidateArtifactSchema` in `packages/app-api-schemas/src/administration.ts`: optional `shippedDefaults` with `kept` and `ended`. A preset is in one of them at most, in one order. Core writes every preset of its day, and the application checks it. The schema does not demand all of them, because it also reads stored candidates of an earlier release. No proposal input accepts the member.
- `SHIPPED_CONTEXT_PRESETS` in the same file is the one home of the preset names.
- `administration.configuration.apply`: an attempt that Core refused before the write now has a recorded end and gives its own reason instead of `configuration_recovery_required`.
- An installation that never applied a Policy gets the defaults with this change.
- An installation in which an earlier Core refused a Policy application without a recorded end reads as unknown, and conversations answer 503 until a Policy is applied.

## Reasoning

A person who has decided nothing gets a server that works. A person who has decided gets exactly that decision, also when it is an empty one.
