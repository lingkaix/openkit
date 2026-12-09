---
status: Accepted
id: agents_method_examples_pilot
date: "2026-12-09"
level: L2
decider: engineer
ruling: ENG-AGENTS-W11-1209
discussion: "decision-log rows ENG-AGENTS-W11-1209 and REV-AGENTS-W11"
supersedes: none
---
# Method First and Examples First in Root AGENTS.md (Pilot)

## Question

How does root `AGENTS.md` make workers decide inside the boundary when no rule is specific, and make them follow good existing designs instead of copying weak local patterns or inventing mechanisms from nothing?

## Options

- Add more specific rules for each recurring case. Rejected: the rule set grows without end and still leaves gaps, so workers keep stopping or guessing.
- State the method only (derive from first principles) with no reference to existing designs. Rejected: workers re-invent mechanisms that the repository or mature systems already solve, and review rounds repeat.
- State the method (W-11) and an examples-first order (W-12): a high-quality repository example when code is in scope, mature designs in related fields otherwise, with the reference named in the result. Chosen.

## Criteria

- ENG-AGENTS-W11-1209.
- Doctrine D-P1, D-P3, D-P8 and D-P17.
- Root `AGENTS.md` P-7a: `derive` units keep repository code withheld, so W-12 does not apply to repository examples in `derive`.

## Choice

Root `AGENTS.md` gets W-11 (decide from first principles inside the boundary when no rule, brief, or owner answers, and state the derivation) and W-12 (examples first: the closest high-quality repository example for `compare-plan`, `build`, or local implementation; mature designs in related fields when no good local example exists or during `derive` when the problem class has prior art; name the example or reference with what was adopted or rejected). P-9 carries known W-12 references in `inputs` for `compare-plan` and `build`, and in `withheld` for `derive`. The change runs as a D-P17 pilot.

Pilot measures, judged on the process and never on workers, over the delegated design, build, and repair units that start after this change until the v0.2.0 rc2 review (`rc2-experiment`), or 2026-12-16 if that comes first:

- M1: share of design and build results that name a repository example or external reference with an adopt or reject reason.
- M2: count of NEEDS-COORD returns whose only cause is a missing specific rule.
- M3: count of review findings of the classes "anchored on a low-quality local pattern" and "re-invents an existing mechanism".

Keep W-11 and W-12 if M1 is at least one half and M2 and M3 do not rise against the units before the change. Otherwise revise or remove them with a new record.

## Premises

- none registered

## Effects

- Root `AGENTS.md` W-11 and W-12 are added.
- Root `AGENTS.md` P-9 `inputs` and `withheld` name where W-12 references go.

## Reasoning

S5 needed more than 13 review rounds and three designs on one premise, and its later clean-room study found that mature controller and durable-execution designs already answer most of the questions that the rounds argued site by site. Workers that stop for a missing rule, or that copy the nearest local pattern, lose the same time. W-11 lets them decide inside the boundary, and W-12 points them at the best available example first. P-7a still governs `derive`, so clean-room derivation stays free of repository anchoring. The rows are a pilot because D-P17 requires measured gain before a governance rule becomes permanent.
