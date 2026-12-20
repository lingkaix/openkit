---
status: Accepted
id: core_seed_contract_evolution
date: "2026-12-19"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219, SUP-DURABLE-OWNER-1220
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Contract Evolution Model to Its Seed Promises

## Question

Which Contract Evolution statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Delete the feature table in favor of the configuration schema alone. The existing conformance test reads the table as its independent input, so this would remove its comparison.
2. Keep the breaking-list file placement ("the release-notes section, not a separate file"). Rejected: the placement is a mechanism; the engineer's ruling asks for one breaking list that feeds the v0.2.0 release notes, and the operation stability check owns the exact section, path and line form.
3. Keep every promise, delete restatement, mechanism, status and history, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P4, D-P6 and D-P7.

## Choice

Contract Evolution keeps its principles, terms, stability classes, defaults, closed core and open extension, retained-data continuity with its start condition and its single cutover exception, the operation semantic promise, stabilization mechanisms, promotion, demotion, change rules, required-feature rules, discovery, strictness, configuration, conformance and invariants, rewritten without code names, file paths or ruling IDs, with 97 anchors `A-EVO-1` to `A-EVO-97`.

## Premises

A-1. The required-feature registry in the configuration schema package holds the identifier, status and description of every required feature; the documentation table matched it exactly on 2026-12-19.
A-2. The operation stability check holds the breaking-list section heading, file locations and exact line form, and accepts the draft list as a source before the v0.2.0 tag.
A-3. The retained format register holds the version marker of each retained family.

## Effects

- The stability check covers operation declarations and snapshot changes. A-EVO-29 and A-EVO-37 also need review for publication and discovery. The selected schema cases illustrate A-EVO-71, A-EVO-72 and A-EVO-84 without establishing every reader or writer obligation.

- The convergence inventory retargets A-EVO-41 and closes stale-breaking-list-location. The pre-tag draft feeds the one published breaking list, as the release guide and operation validator require. The count of stale entries falls from four to three in the baseline and its projection.

- Opening and Purpose: merged into the opening owns, purpose and does-not-own statements with links to the neighboring owners; the purpose motivation deleted as restatement of the Principles.
- Principles: rewritten; the root rules file clause list removed from the compatibility principle.
- Closed Core, Open Extension: rewritten as `A-EVO-13` to `A-EVO-17`; the reader and trust-boundary rules from Invariants merged here.
- Canonical Terms: kept as definitions, moved before the Two-Axis Stability Model.
- SUP-DURABLE-OWNER-1220 identifies the owning Core aspect or the family’s accepted structured contract in [A-EVO-1](../core/contract-evolution.md#two-axis-stability-model) and [A-EVO-7](../core/contract-evolution.md#default-classification). This includes clauses that DM-8 keeps binding. An unnamed baseline would leave the reader unable to identify who decides the classification.
- Stability Classes: table rewritten as class definitions and breaking-change anchors `A-EVO-2` to `A-EVO-5`.
- Default Classification: rewritten as `A-EVO-6` to `A-EVO-12`; the private-surface invariant and the third-party client non-goal merged here; the operation default replaced by a route to Operation Semantic Promise.
- Retained Data Continuity: the ruling interpretation sentence and the pre-release design instruction deleted as history; the reader rule deleted as restatement of Closed Core, Open Extension; the remaining rules rewritten as `A-EVO-18` to `A-EVO-25`; the storage cutover and the in-place window moved to the new subsection "Storage Cutover" as `A-EVO-26` to `A-EVO-29`. The breaking-list file placement, section heading and line form deleted as mechanism held by the operation stability check; the requirement for one entry with operation ID, old digest, new digest and reason kept. The retained format register records the exact v0.1.0 and v0.2.0 contract boundaries, the three authorized deployments, the frozen journals and the version numbering. The rules keep the same scope.
- Retained Records And Views: rewritten as `A-EVO-30` to `A-EVO-35`; "execution-substrate epoch" replaced by "epoch of the execution environment".
- Operation Semantic Promise: rewritten as `A-EVO-36` to `A-EVO-46`; the classification repeats from Default Classification, Boundaries And Non-Goals and Invariants merged; the deferred Policy Kernel plan and the policy-resource mechanism deleted (plan, and mechanisms that Mediation and Policy own).
- Stabilization Mechanisms: table rewritten as `A-EVO-47` to `A-EVO-55`; the typed-incompatibility invariant merged into the release-coupled row.
- Promotion Rules: `A-EVO-56` to `A-EVO-57`. Demotion And Removal: `A-EVO-58` to `A-EVO-62`; the operation sentence kept as a route.
- Boundaries And Non-Goals: deleted; the does-not-own items moved to the opening, the third-party client rule to Default Classification, and the shim and operation paragraphs deleted as restatement of Retained Data Continuity and Operation Semantic Promise.
- Invariants: the stability, refactor, projection, external dependency and promoted-aspect rules kept as `A-EVO-93` to `A-EVO-97`; the other items merged into their sections.
- Conformance Dimensions and Partial Conformance: definitions kept; `A-EVO-89` to `A-EVO-90`.
- Schema And Fixture Conformance: rewritten as `A-EVO-91` to `A-EVO-92` with the coverage list kept as guidance.
- Change Rules: rows that add an obligation kept as `A-EVO-63` to `A-EVO-69`; the optional extension, extension namespace, release-coupled shape and private detail rows and the closing paragraph deleted as restatement of Closed Core, Open Extension, Stabilization Mechanisms, Demotion And Removal and Principles.
- Required Feature Registry: the feature table remains verbatim as a checked input to packages/config-schema/src/schema-evolution.test.ts; the identifier, registration, diagnostic, withdrawal and minimum-version rules and the per-feature refusal rules kept as `A-EVO-70` to `A-EVO-79`; the common-envelope minimum-version refusal deleted (the envelope schema holds it); the scheduler status and the Memory lifecycle status sentences deleted (status; Partial Conformance covers the claim limit).
- Extension Namespaces: `A-EVO-80` to `A-EVO-81`; the reader, writer and trust-boundary sentences deleted as restatement of Closed Core, Open Extension and Storage Strictness.
- Version And Capability Discovery: `A-EVO-82` to `A-EVO-83`; the recycle and hold details routed to Sandbox and Fault Tolerance, which state them.
- Storage Strictness Versus Live Projection Strictness: `A-EVO-84` to `A-EVO-86`; the reader rule deleted as restatement.
- Hand-Written Configuration: `A-EVO-87` to `A-EVO-88`.
- Relationships To Other Core Aspects and Related Docs: deleted; the opening links the neighboring owners.

## Reasoning

Every deleted line is a copy of a structured contract, a mechanism, status, history, navigation, or a repeat of a promise that stays. The pre-tag breaking-list conflict is settled by the keep test: the user-visible promise is that each in-place change is listed with its digests and reason and that the v0.2.0 release notes carry the list; where the list waits before the tag is a mechanism. Each kept promise now reads without code, and its anchor lets a contract test name it.
