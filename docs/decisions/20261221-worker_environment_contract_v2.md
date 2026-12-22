---
status: Accepted
id: worker_environment_contract_v2
date: "2026-12-21"
level: L2
decider: engineer
ruling: ENG-WORKER-ENV-OPEN-1221, ENG-WORKER-ENV-HANDSHAKE-1221, ENG-HUB-FIRST-1221, SUP-WORKER-ENV-CUT-1221, SUP-WENV-R3-NEEDS-1221, SUP-WENV-SURVEY-ROW-1221
discussion: "Engineer and SUPERVISOR, 2026-12-21, Worker environment contract v2 and delegated routine maintenance"
supersedes: none
---

# Admit Worker Environments By Published Contract v2 And Scoped Maintenance Delegation

## Question

How should Core admit independent and custom Worker images across compatible Core releases without requiring exact build equality or forcing human re-activation on every routine update?

## Options

1. Keep exact Core-to-Worker build equality (`sourceCommit` and `releaseTag`) and require human re-activation on every Core release. Rejected because it blocks custom or scratch images, couples compatible Core upgrades to Worker rebuilds, and measures build history rather than executable contract conformance.
2. Reuse `openkit-worker-v1` and allow any image passing smoke tests to auto-activate without an owner grant. Rejected because reinterpreting `v1` would confer false capability semantics on old images, and automatic activation without an owner grant would let arbitrary code mount existing homes.
3. Promote a new Durable Worker contract (`openkit-worker-v2`) with live adapter and feature reporting on every full poll, unify Core admission at every image and live-poll boundary, and add one narrowly scoped delegated maintenance operation under explicit owner authorization while keeping human activation and purge human-only. Chosen.

## Criteria

Product Vision §9.1 requires independent Worker environments and reduced operational overhead while preserving human authority. Engineering Doctrine D-P4 separates durable contracts from first-party implementations, D-P6 requires one owner per admission and privilege decision, and D-P15 requires fail-closed authorization and attribution.

## Choice

Core admits Worker images and live endpoints by exact published contract ID `openkit-worker-v2`, supported adapter kind and native version (initially Codex `0.169.0`, OpenCode `2.3.0`, Pi `1.5.2`, with live steering qualified only on Codex `0.169.0` and Pi `1.5.2`), and required features reported on every full poll, regardless of Worker build history. Core sends no credentials, imports or work commands before accepting the live report, and refuses absent, malformed, incompatible, changed-on-reconnect or unknown required entries with HTTP 409 `worker_release_incompatible`. Default production dispatch wires the existing release-refusal owner (`releaseRefusal.record` and `sandbox-release-refusal` in the Core journal), superseding the release-refusal writer removal in `docs/decisions/20261210-convergence_d3r_execution_proof_writers.md` so first refusal durably fences the Sandbox and orders one automatic recycle (`sandbox.release-refusal`) while any subsequent refusal on that Turn across restarts durably writes a visible maintenance hold (`sandbox.release-refusal-hold`, surfaced through `administration.sandbox-hold-read`) and stops retries without adding a new registry, timer or ledger. Exact Core and NanoHost release matching remains unchanged.

This decision amends `docs/decisions/20261219-user_delegation.md` for one additional delegated action: `worker-environment.maintenance-apply`. The owner, acting with human administrator authority through `worker-environment.maintenance-grant-set`, grants or revokes a narrow maintenance delegation bound to deployment, target Agent configurations, approved image sources (explicit digest, verified distribution image, or owner-approved publisher and repository with an allowed update range), and unchanged already-classified defaults. Within that live grant, Core applies an eligible successor without immediate replacement only when build or preparation smoke evidence for that exact platform digest and selected adapter pair includes a synthetic batch with a correlated `input.consumed` (otherwise the working selection stays), and records actor, grant reference, revisions, digest and result in the administration receipt and Audit. `worker-environment.activate`, `worker-environment.purge` and `worker-environment.maintenance-grant-set` remain human-only.

This decision explicitly supersedes only the Worker build-equality comparisons and mandatory per-release human re-confirmation clauses in `legacy:docs/specs/20260721-worker_execution_environment_images.md` (lines 133–149, 222–241) and `legacy:docs/specs/20260910-persistent_worker_volumes.md` (lines 73, 185–199), while retaining asset verification, digest pinning, defaults classification, storage layout compatibility and recovery guarantees.

## Premises

A-1. A Worker image built independently or across Core releases can satisfy the published `openkit-worker-v2` contract without sharing Core's Git commit or release tag.

A-2. An owner-approved narrow maintenance delegation on an existing administrator credential preserves fail-closed source, target, defaults and revocation boundaries without granting human decision authority.

## Effects

- `docs/core/contract-evolution.md` narrowly amends `A-EVO-83`, promotes the published Worker Shim contract subset (`openkit-worker-v2`) to `Durable` with its transition rule, and keeps Core-to-provider release coupling.
- `docs/core/sandbox.md` narrowly amends `A-SBX-48` so Sandbox refusal checks the published Worker contract and live report while keeping one durable recycle attempt and visible maintenance hold across restart.
- `docs/core/fault-tolerance.md` narrowly amends `A-FLT-52` to resolve Worker Shim mismatch as contract and capability mismatch while keeping exact Host release matching.
- `docs/core/architecture.md` records the four neutral placement capability meanings (subject and revision, provider guarantees and limits, qualified execution operations, evidence basis) as architecture guidance without adding a retained universal snapshot.
- `packages/worker-protocol/src/worker-contract.ts`, `packages/worker-shim/src/live-report.ts`, `packages/worker-shim/src/harness.ts`, `containers/workers/Dockerfile`, `containers/images.json` and `apps/nanohost/src/durable_store/persistent_volume.rs` own and emit `openkit-worker-v2` and the bounded live poll report.
- `apps/nanocore/src/runtime/worker-release-identity.ts`, `worker-environment-runtime-effects.ts`, `turn-executor-factory.ts` and `nanohost-session-dispatch.ts` enforce the single Core contract admission decision and pre-work live-report gate.
- `packages/app-api-schemas/src/worker-environment.ts`, `packages/app-api-schemas/src/worker-environment-operations.ts`, `packages/protocol/src/operations.ts`, `apps/nanocore/src/storage/access-token-verification-codecs.ts`, `apps/nanocore/src/auth/administrator-delegation.ts`, `apps/nanocore/src/auth/operation-access.ts` and `apps/nanocore/src/worker-environments/worker-environment-activation.ts` implement `worker-environment.maintenance-grant-set` and `worker-environment.maintenance-apply` with receipt and Audit recording.
- `scripts/host-worker-update/update-components.mjs` removes the mandatory repeat Worker activation step after compatible Core and NanoHost updates.
- `scripts/operation-stability.json` and `apps/nanocore/openapi/app-api.openapi.json` record the two new operations.

## Reasoning

Replacing build-history comparison with an explicit Durable contract ID and bounded live capability report lets independent, derived and scratch Worker images run safely across compatible Core releases while preserving pre-work refusal and fencing. Separating narrow owner-granted maintenance application from human-only activation and purge removes routine operational toil without weakening source, defaults or revocation boundaries.
