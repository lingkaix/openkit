---
status: Accepted
id: core_seed_fault_tolerance
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219, ENG-ADVISOR-AUTH-1220, SUP-FT-TIMEOUT-1220, SUP-FT-BUDGET-1220, SUP-FT-RESUME-1220
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Fault Tolerance Model to Its Seed Promises

## Question

Which Fault Tolerance statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep the Host connection, Epoch closure and storage reuse detail as prose in Core. Rejected: the lifecycle contract already holds the exact transitions, guards and proofs (Sandbox S12 and S13, participant J2, Volume V2, Host observation P1); a prose copy of generations, watermarks, wire values and command names drifts and depends on one Host implementation.
2. Move the Host-specific rules (reconnect without replay, the export barrier, the foreign-Epoch delete refusal) to the Host module guide. Rejected: no boundary contract test names these rules, so the module guide would be their only home.
3. Keep every promise, delete restatement, motivation, navigation and mechanism, preserve the scope of each Host and NanoHost rule, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6, D-P7 and ranked trade-off 1.

## Choice

Fault Tolerance keeps its principles, terms, fault model, limits and every promise, rewritten without code names, wire values, module names, issue numbers or release labels, with 97 anchors `A-FLT-1` to `A-FLT-97`. The retired term Danger Window becomes In-Doubt Window. The planes table keeps the plane, the facts and the truth owner; its doubt and repair columns become anchors. The exit table becomes one anchor per doubt.

## Premises

A-1. The lifecycle contract holds the exact qualification of an Epoch replacement (closure, covered and observing connection generations, start barrier), the stop and release guards, the member cover and the storage inspection on reuse.

A-2. Engineering Doctrine ranked trade-off 1 and the Doctrine principles already state that correctness of user data comes before availability and that Core records are the source of truth over evidence.

## Effects

- `A-FLT-4`, `A-FLT-61` and `A-FLT-88` through `A-FLT-89` separate an unavailable native session, a refusal, a failed attempt and a fork. Requiring a new Thread for every failure would discard a valid fresh session on the original Thread.
- `A-FLT-16`, `A-FLT-18`, `A-FLT-21` through `A-FLT-27`, `A-FLT-53` and `A-FLT-79` distinguish evidence of absence, original claims, logical cleanup and safe reuse. The closure includes a carried delete. Loss of one instance does not establish a Host failure. The lifecycle contract owns the exact repeat bounds and release transitions.
- `A-FLT-56` distinguishes provider eligibility from the human decision to spend. Physical exclusion survives either limit.
- `A-FLT-41` keeps irreversible stop decisions. `A-FLT-77` preserves keyed settlement and drops the exchange mechanism. Partial checks have review tags for the remaining obligations.

- Opening and Purpose: merged into the opening owns, purpose and does-not-own statements; the does-not-own list absorbs the Relationships To Other Core Aspects links. The goal list of Purpose deleted as a restatement of Engineering Doctrine ranked trade-off 1, Doctrine Principles and this file's principles and correctness properties.
- Principles: rewritten as plain bullets. "OpenKit records are the product truth" deleted as a restatement of Doctrine Principles. Every MUST in a principle moved to an anchor: recovery and current authorization `A-FLT-94`, deadline `A-FLT-95` and `A-FLT-96`, diagnostics `A-FLT-97`, scope containment and Boot attribution `A-FLT-64` to `A-FLT-68`, effect uncertainty `A-FLT-59`, proportional controls `A-FLT-8`.
- Canonical Terms: renamed Terms; Danger Window renamed In-Doubt Window (glossary replacement); one routing sentence names Epoch and its owner.
- Durable Execution: rewritten as `A-FLT-1` to `A-FLT-8`; Boundaries And Non-Goals merged into `A-FLT-8`.
- Planes: the doubt and repair columns rewritten as `A-FLT-9` to `A-FLT-13`; "Two facts keep the choice simple" deleted as motivation.
- Fence First `A-FLT-14` to `A-FLT-15`; Release By Proof `A-FLT-16` to `A-FLT-19` (the Docker socket and helper names deleted as mechanism).
- Original Cleanup Readback preserves the proof obligations in `A-FLT-20` through `A-FLT-27`. A physical proof permits cleanup to continue. Release still requires Workspace cleanup read-back. S13 requires closure over every connection that carried an admitted original effect, including a later delete. The database seeds the readiness row (`apps/nanocore/src/storage/nanohost-epoch-invalidation-native.ts:369–380`). Its reader requires a positive original generation covered by the closure watermark (`apps/nanocore/src/storage/command-request-records.ts:334–343`). These checks implement parts of the rule. They cannot establish full coverage from the create generation alone. [P2](../core/lifecycle-contract.json) distinguishes settlement of delivery from proof of termination.
- Replace On Core-Owned State `A-FLT-28` to `A-FLT-30`.
- Unknown Has An Owner: `A-FLT-31` to `A-FLT-38`; the phase owner table kept; the Host restart consequences moved to Disposable Processes; the recovery promises in A-FLT-34 through A-FLT-38 keep their original NanoHost scope. The term index and Runtime Model use In-Doubt Window.
- Suspicion And Return `A-FLT-39` to `A-FLT-41`; Disposable Processes `A-FLT-42` to `A-FLT-43`; Occupancy And Limits `A-FLT-44` to `A-FLT-46`; Acceptance Boundary `A-FLT-47`; Exit Of Every Hold `A-FLT-48` to `A-FLT-56` (the receiver row deleted as a restatement of Unknown Has An Owner).
- Fault Model: unchanged.
- Correctness Properties: rewritten as `A-FLT-57` to `A-FLT-62`, merged with the matching invariants.
- Rules By Fault Source: OpenKit and storage `A-FLT-63` to `A-FLT-70`; Restore Evidence `A-FLT-71` to `A-FLT-74`; Input Read-Back And Scoped Release `A-FLT-75` to `A-FLT-81`; Result Classes `A-FLT-82` to `A-FLT-84`; Network reduced to one routing sentence and `A-FLT-85` (lost response and redelivery deleted as restatements of Communication and Protocol); Worker Harnesses `A-FLT-86` to `A-FLT-90`; External services `A-FLT-91` to `A-FLT-92`.
- Invariants: each old invariant merged into the anchor of its section; the cross-cutting ones kept as `A-FLT-93` to `A-FLT-97`.
- Limits: kept; the pre-stable reset line deleted as a release label and a restatement of Contract Evolution Retained Data Continuity.
- Relationships To Other Core Aspects and Abstract Realization Notes: deleted; the opening routes readers and states that each owner realizes the rules with its own mechanism.

## Reasoning

Every deleted line is motivation, navigation, a release label, an issue reference, mechanism that the lifecycle contract or code owns, or a repeat of a promise that stays. Each kept promise now reads without code, and its anchor lets a contract test name it. Where the lifecycle contract states the exact rule, the anchor names that contract member as its enforcer.
