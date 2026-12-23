---
status: Accepted
id: turn_observation_cutoff
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222, with an independent review
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; review2-primary-620ee8a8c A1 to A3"
discussion: "CLEAN-BASE-1222, record of what is observed during a Turn"
supersedes: none
---

# The Turn says which observation it had no room for

## Question

Where is it stored that a Turn's record of observations is incomplete, and what does a reader learn from it?

## Options

- A last row in the record. It takes one place of the ordinary limit, it cannot tell a repeat of the omitted input from another input, and a second reader needs it on the Turn anyway. Rejected.
- The last observation of the Turn that ended, as in earlier releases. A Turn that runs says nothing, and the current runtime writes no such observation. Rejected.
- One fact of the Turn, written with the first omission. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15. The deciding properties are one home for the fact and a truthful, bounded account of what is missing.

## Choice

The Turn row keeps the private identity and digest of the first omitted input, the last kept sequence and the public summary. The shape is the one that releases since 0.2.0-rc.1 store there. An export shows the summary on the header of the Turn. The Turn continues; collection stops.

## Premises

- A-1. An observation never decides work, so a full record is no reason to stop a Turn.
- A-2. A sender can repeat the omitted input after a lost answer.

## Effects

- [Contract Evolution](../core/contract-evolution.md) changes the description of the feature `openkit.work-observations.truncation.v1`: the Turn states the omission, not an observation at its end.
- The [retained format register](../core/retained-format-register.json) names the reader, the Turn members and the bound of one record in the family Work observations.
- The limits stay those of legacy:docs/specs/20260921-work_data_retention_format.md, Turn Collection Cutoff. Its rules for stopping the Turn and for the summary in the last observation do not apply to Turns that this runtime writes. A portable export of an earlier release keeps its meaning.

## Reasoning

A reader of one Turn needs the omission while the Turn runs and after it ends. The Turn is the only record that both states share.
