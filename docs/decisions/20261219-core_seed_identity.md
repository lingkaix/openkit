---
status: Accepted
id: core_seed_identity
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Identity Model to Its Seed Promises

## Question

Which Identity statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep the record field lists and status value lists in Core. Rejected: exact fields and values are contracts that the protocol and API schemas own; a prose copy drifts.
2. Move the implicit local human rules to the NanoCore module. Rejected: no boundary contract test names these rules yet, so the module would be their only home.
3. Keep every promise, delete restatement and wire detail, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P7.

## Choice

Identity keeps its principles, concepts and every promise, rewritten without code names, wire values or lower-layer references, with 31 anchors `A-IDN-1` to `A-IDN-31`. The account creation default is an anchor of its own.

## Premises

A-1. The protocol schema owns the exact ActorRef fields, and the API and record schemas own the status values of AuthSession, Token, Invitation and recurring schedules.

## Effects

- `docs/core/identity.md` opening, Purpose, Boundary: merged into the opening owns and does-not-own statements; Purpose deleted as motivation.
- Core Concepts: `kind = local`, the ActorRef field layout and the reason for its shape deleted (protocol schema); account creation moved to the new Account Creation section.
- Inbound Credentials: rewritten as anchors; the Control Kernel link now points to Architecture, its defining owner.
- Typical Record Areas: field lists and status value lists deleted (schemas); the User, membership and invitation lifecycle promises moved to the new User and Membership Lifecycle section; the Token secret rule kept once in Invariants.
- Invariants: the audit `credentialKind` wire values deleted (Evidence and the protocol schema own them).
- Related Docs: deleted (the README term index routes readers).

## Reasoning

Every deleted line is either a field or value list that a schema owns, motivation, navigation, or a repeat of a promise that stays. Each kept promise now reads without code, and its anchor lets a contract test name it.
