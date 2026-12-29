---
status: Accepted
id: rule_enforcement_and_decisions
date: "2026-12-29"
level: L1
decider: SUPERVISOR
ruling: ENG-RC10-ORDER-1229, audit-decision-volume-rc10 D18–D22
discussion: "Repository checks and test speed, sprint 10"
supersedes: "The planned enforcers for Q-3 and V-9 in 20261222-rule_enforcers_clean_base.md"
---

# Record governing choices and name the checks that run

## Question

Which changes need a decision record, and what can a repository gate actually check?

## Options

A record for every repair makes governing changes hard to find. A future validator cannot enforce a rule today. A registry of premise identifiers adds an extra step without identifying why a decision no longer holds.

## Criteria

Engineering Doctrine D-P6, D-P9, D-P10, D-P11 and D-P16.

## Choice

Keep the reasons for changes of governing meaning, including changes to repository rules. Give product and environment assumptions in the record. Preserve the second-failure escalation. Check the facts available to the repository and leave authority, interpretation and private coordination with the responsible reviewer.

## Premises

The repository contains the rules, tests, commands and guidance. It has no authoritative copy of private dispatches, work queues or the reasoning behind an authorization.

## Effects

- `AGENTS.md` describes existing checks and review. R-1, H-1, H-6 and DM-1 name the responsible review or executable check. T-3 and TC-2 use `scripts/validate-doc-model.mjs` on changed input.
- `docs/roles/writer.md` P-12 and P-13 narrow the decision requirement and state the assumptions in words. P-25 uses the rule structure tests. WR-4, DM-4, DM-7, R-3, R-4 and T-6 keep placement and reading guidance.
- `docs/roles/coordinator.md` CO-2, P-7, P-9, P-10 and P-31 keep dispatch with the primary. P-11 retires. P-15, P-21, P-22, P-24, P-26 and P-30 use actual failures and review. `docs/roles/auditor.md` AU-7 and AU-11 follow the same assumptions.
- `docs/roles/builder.md` BU-2, W-4, W-9, Q-2, Q-3 and Q-5 distinguish check coverage from review. `docs/roles/test-author.md` TA-6 and V-9 use the changed setup and named Core checks.
- `docs/roles/README.md` RL-1 and RL-4, `docs/roles/consultant.md` CN-1 and `docs/roles/researcher.md` RS-2 remove references to unavailable validators.

## Reasoning

The changed-line checks rejected a command at `6236296a80` and a wrapped paragraph before `ee8a59bd56`. The existing rule tests found both remaining references to the retired brief schema. Review of intent and the limits of delegated authority stays necessary even with those checks in place.
