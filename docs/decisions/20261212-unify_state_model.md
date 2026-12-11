---
status: Accepted
id: unify_state_model
date: "2026-12-12"
level: L2
decider: engineer
ruling: ENG-UNIFY-1211, ENG-MAIN-ONLY-1211, ENG-EPOCH-THREAD-1212, ENG-Q23-1212, ENG-R-PLAN-1212
discussion: "Phase R target-model freeze v3.1 (TARGET-FREEZE-1211 round 4) and mainline framework unification (UNIFY-SPRINT-1212)"
---
# Unify Core State Transitions On The Frozen v3.1 Graph And Single Commit Path

## Question

OpenKit Core accumulated parallel state writers, an intermediate pre-Sandbox `AgentSession` Volume reservation state, boot Turn requeue (`T8`), per-instance Stop failure escalation to whole-Epoch invalidation, and ad-hoc closeout markers alongside the target lifecycle contract. How should Phase R land the frozen v3.1 target model so that every durable state mutation uses one machine-readable graph and one owner commit path without compatibility shims or dual writes?

## Options

- Wrap existing parallel writers behind compatibility facades and migrate callers incrementally while maintaining both v3 and v3.1 state representations. Rejected: violates [DA-1](../../AGENTS.md) and [Q-2](../../AGENTS.md) by preserving dual authorities and allowing local fixes to drift back into legacy paths.
- Keep `AgentSession` as the between-Turn resident owner and retain whole-Epoch invalidation on single-instance Stop expiry. Rejected by ENG-EPOCH-THREAD-1212: `Thread` owns its harness session (`harness_kind`, `session_ref`, `current_run`), each `Sandbox` is fenced by its `sandbox_incarnation`, and an unproved Stop holds only its own instance (`S10`).
- Replace `docs/core/lifecycle-contract.json` with the frozen v3.1 19-object, 50-state, 70-edge table (`T8` removed), expose the graph and single-owner module registry as executable data in `@openkit/protocol`, enforce one gate-checked FULL transaction commit path per object owner with post-commit external effects and original-key readback, and delete parallel state writers directly on `main`. Chosen.

## Criteria

D-P4 ([DA-1](../../AGENTS.md), no compatibility shims or dual writes), D-P5 and D-P6 ([Q-2](../../AGENTS.md), one owner per fact and no mechanism without present need), D-P8 ([Q-3](../../AGENTS.md), module boundary discipline), D-P15 ([S-1](../../AGENTS.md) and [S-2](../../AGENTS.md), fail closed with an explicit exit for every non-terminal hold).

## Choice

Land the frozen v3.1 lifecycle contract (19 objects, 50 states, 70 directed transitions; `T8` removed; `thread_binding` and `delete_repeat` contract sections added) as structured truth in [the lifecycle contract](../core/lifecycle-contract.json) and as runtime-neutral data and gate checks in `@openkit/protocol` ([the module map](../core/module-map.json)). Assign each of the 19 objects to exactly one module-map writer (`Workspace` to `Workspace`, `Host` to `Hosts`, `Sandbox`/`SandboxParticipant`/`Volume` to `Execution`, `Agent`/`Turn`/`Item`/`Gate`/`Task`/`Goal`/`Thread`/`Delta`/`Artifact` to `History` with live `Policy` authorization on `Gate`, `Blob` to `Files`, `KnowledgePage` to `Knowledge`, `Membership` to `Identity`, `Policy` to `Policy`, and `VaultSecret` to `Vault`). Every durable write checks original key, owner module, directed edge, revision or generation, and live authority, commits state plus original intent plus receipt or audit in one single-file FULL transaction, dispatches external effects strictly after commit, and resolves unknown posts by reading back the original key. In unit `r01`, `Sandbox(Allocating)`, `Volume` `V1` (`Ready` to `Attached`), and the original Create intent commit atomically in one Deployment transaction, deleting standalone pre-Sandbox `reserved` Volume state, `nanohost-preparation-reuse.ts`, and parallel raw `Volume` SQL writers. Prior art: durable state-machine replication and Kubernetes controller-runtime single-owner reconciliation (optimistic `resourceVersion` compare-and-set before external actuation, never holding storage locks across remote calls).

## Premises

- Persistence is split across one Deployment SQLite store and one isolated SQLite file per Workspace (`db_generation`), with ACID atomicity inside a single SQLite file only (`PM2` in [the lifecycle contract](../core/lifecycle-contract.json)).
- Before `v0.2.0` final, installations start from a fresh Data Root so pre-final schema refinements require no backward compatibility shim ([DA-1](../../AGENTS.md)).
- The Host daemon, containers, mounts, and pending mutations can outlive a connection or worker; physical release requires exact instance Stop proof (`E`), qualified Epoch replacement (`Q`), or verified operator fence (`F`) (`PM4`, `S12`, and `S13` in [the lifecycle contract](../core/lifecycle-contract.json)).

## Effects

- `docs/core/lifecycle-contract.json`: upgraded from v3 (71 edges with `T8` and `boundaries.U3.write_map`) to v3.1 (70 edges without `T8`, updated `PM3`/`PM7`, `P1`/`P2`/`P3`/`L0`, `Thread.fields`, `participant_contract.admission.bind`, `thread_binding`, `delete_repeat`, and `delta`).
- `packages/protocol/src/lifecycle-contract.ts`, `packages/protocol/src/lifecycle-commit.ts`, `packages/protocol/src/contracts-port.ts`, `packages/protocol/src/index.ts`, `packages/protocol/README.md`: expose the frozen 70-edge table, 19-object single-owner map, gate validator, and single commit path on `Contracts` (`P01`).
- `docs/core/fault-tolerance.md` and `docs/core/runtime-model.md`: cite v3.1 transitions `S12`, `S13`, `T11`, `T12`, and `T13` in place of retired `S5-*` write-map entries.
- `apps/nanocore/drizzle/extensions/nanohost/0000_baseline.sql`, `apps/nanocore/src/storage/sandbox-allocation-native.ts`, `apps/nanocore/src/storage/worker-storage-binding-native.ts`, `apps/nanocore/src/storage/worker-storage-binding-codecs.ts`, `apps/nanocore/src/runtime/worker-storage-binding-records.ts`, `apps/nanocore/src/runtime/worker-storage-bindings.ts`, `apps/nanocore/src/runtime/nanohost-create-settlement.ts`, `apps/nanocore/src/runtime/turn-executor-factory.ts`, `apps/nanocore/src/storage/core-journal-native.ts`, `docs/core/module-map.json`: atomic `Volume` `V1` (`Ready` to `Attached`) plus `Sandbox(Allocating)` commit under `Execution` (`P08`); delete `apps/nanocore/src/storage/nanohost-preparation-reuse.ts` and raw parallel `Volume` SQL updates.

## Reasoning

Encoding the frozen 70-edge graph as executable data and routing object mutations through one gate-checked owner transaction makes invalid transitions, dual writers, and pre-commit external side effects unrepresentable, establishing the structural invariant required for the rest of Phase R.
