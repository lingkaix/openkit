---
status: Accepted
id: core_seed_sandbox
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219, SUP-FT-TIMEOUT-1220, SUP-FT-RESUME-1220, SUP-SANDBOX-RECYCLE-1220
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Sandbox Model to Its Seed Promises

## Question

Which Sandbox statements pass the Core keep test, and how are they written so that they explain themselves?

## Options

1. Keep backend examples, exact summary fields and current release staging in Core. Rejected: those details belong to mechanisms, schemas and deployment work state.
2. Move shared-Sandbox conformance and off-peak rebuild promises to runtime modules. Rejected: no boundary contract test names those promises, so the modules would become their only authority.
3. Keep every durable containment, admission, failure and recovery promise; delete restatement and mechanism; and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P7.

## Choice

Sandbox keeps its definitions, principles, isolation levels and durable promises, rewritten without backend-private identities, release staging or lower-layer meaning, with 81 anchors `A-SBX-1` to `A-SBX-81`. Promises without an identified contract test remain normative intent enforced by review.

## Premises

A-1. The retained format register owns the exact mapping between a Core-issued Sandbox incarnation and backend-private locators.

A-2. The protocol schema owns the exact product-safe Sandbox summary fields and values.

A-3. No boundary contract test currently names the shared-Sandbox observable-conformance or off-peak rebuild promises.

A-4. Lifecycle members P2, S10, S11, S12 and S13 own Sandbox stop timeout, supported repeat and physical release, including Workspace cleanup read-back and an independent Volume writer hold.

A-5. The Thread binding contract distinguishes exact native resume from a fresh session on the existing Thread after session loss.

A-6. Storage owns the admitted Workspace audience of a retained Worker environment and makes creator and contributor identities attribution rather than ownership.

A-7. Sandbox lifecycle authority belongs to Core, and the lifecycle contract assigns its draining and stop transitions to a Core writer. An authorized administrator order is a trigger for Core to evaluate even when siblings are active. An environment belongs to the Workspace. Creating it confers no separate privilege.

A-8. Fault Tolerance orders one recycle attempt for a refused Sandbox peer and then a maintenance hold when replacement is unavailable or remains refused.

## Effects

- The convergence inventory follows the shared Sandbox lifecycle heading. Boundary retains the Gateway and Worker distinction so the original decision link still reaches the rule.

- `docs/core/sandbox.md` opening and Purpose: merged into the opening owns, definition, relationship and does-not-own statements; backend categories and execution examples deleted as motivation and mechanism. Boundary: retained as the owner of Worker freedom, mediated routes and fail-closed containment promises.
- Principles and Backend Ownership Principle: rewritten as principles and anchors `A-SBX-1` to `A-SBX-8`; the post-census prohibition on Gateway-hosted local MCP processes remains in `A-SBX-6`.
- Long-Running Sandbox: exact backend locator and package-binding detail deleted because the retained format register owns it; durable identity, role, stop-proof and authority promises rewritten as `A-SBX-9` to `A-SBX-14`. `A-SBX-12` now distinguishes exact instance proof, qualified Runtime Epoch replacement and a verified permanent physical fence.
- Sandbox Scope and Isolation Levels: examples of scope retained as concept text; placement, compatibility, dynamic-input, isolation and cleanup promises rewritten as `A-SBX-15` to `A-SBX-26`.
- [Shared-Sandbox Lifecycle And Failure](../core/sandbox.md#shared-sandbox-lifecycle-and-failure), [Draining](../core/sandbox.md#draining), Fence Effectiveness, Version Mismatch and Observable Conformance: release labels and unrelated mechanism wording deleted; durable admission, close, failure, drain, fence, mismatch and conformance promises rewritten as `A-SBX-27` to `A-SBX-53`. `A-SBX-32`, `A-SBX-38` and `A-SBX-42` require full carried-effect coverage, Workspace cleanup read-back and the independent Volume writer hold. `A-SBX-34`, `A-SBX-40` and `A-SBX-41` name Core as the lifecycle decision maker and name the affected Tasks and admitted Workspace audience and preserve an authorized administrator order as an input to Core during active work. The idle stop retains its own Workspace write and audience checks. `A-SBX-43` scopes create and delete uncertainty to the instance, bounds supported repeat to the original delete and Runtime Epoch, and reserves whole-host recovery for an independently established host fault. `A-SBX-48` promises one recycle attempt and a maintenance hold rather than a successful cold wake. `A-SBX-52` requires complete release proof before fresh admission.
- Off-Peak Freshness Rebuild: retained as unverified normative intent and rewritten as `A-SBX-54` to `A-SBX-57`.
- Isolation Areas: deleted as mechanism examples already covered by the named isolation levels and the containment promises.
- Workspace Contract, Retained Working Volumes, Sleep And Wake and Deferred Backend Snapshot Boundary: examples reduced to concept text; durable input, attachment, persistence, wake and snapshot promises rewritten as `A-SBX-58` to `A-SBX-72`. `A-SBX-58` distinguishes portable host-side references from schema-owned guest mount targets. `A-SBX-60` admits no maintenance exception to protected configuration, data, Vault or backend controls. `A-SBX-62` keeps native network policy replacement-only. `A-SBX-68` distinguishes proved native resume from a fresh session on the existing Thread. Rollout statements about unavailable snapshot features are deleted while `A-SBX-71` and `A-SBX-72` keep the non-authorizing boundary.
- Resource Limits: deleted as examples and a restatement of the isolation and Policy boundaries.
- Deployment Modes: deleted as a restatement of runtime neutrality and proved-isolation requirements.
- Sandbox Summary: exact fields and values deleted because the protocol schema owns them; the projection boundary and disclosure prohibitions retained in Must Not Expose as `A-SBX-73` and `A-SBX-74`.
- Invariants: duplicate rules merged into their owning sections; selection, work-slot, Workspace-authority, cleanup, shared-epoch, trust-class and aspect-separation promises retained as `A-SBX-75` to `A-SBX-81`. `A-SBX-78` limits Runtime Epoch invalidation to an independently established whole-Host fault in shared infrastructure and refuses release from a saved stop result alone.

## Reasoning

The protected-path prohibition applies to every Worker. The archived design reserved the maintenance mode for a future decision. Under SUP-SANDBOX-RECYCLE-1220, an authorized administrator can order immediate recycle during active work. Core evaluates that order and alone decides the lifecycle change. Creator status and Workspace membership supply no such privilege. A timeout keeps the affected instance and its writer held. Only an independently established Host fault justifies whole-Host recovery.
