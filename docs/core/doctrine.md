---
status: Accepted
---
# Doctrine Model

This document owns the cross-aspect doctrine that every OpenKit design, implementation, deployment, and product projection must preserve.

This document does not own product positioning, target audiences, aspect-specific object definitions, package or service architecture, implementation contracts, storage schemas, API shapes, UI design, or rollout plans.

## Purpose

OpenKit coordinates human and agent work across many runtimes, adapters, stores, and product surfaces. Those parts need one compact foundation that states who has authority, where durable product truth lives, how execution becomes accountable, and which boundaries cannot be weakened by a local implementation choice.

This model supplies those cross-aspect invariants without replacing the specialized Core aspect documents that define their own concepts and lifecycles.

## Principles

- Humans retain final authority over goals, policy, consequential review decisions, and changes to the system's governing doctrine.
- Agents should execute bounded assignments end to end and remain accountable through explicit lineage, outcomes, evidence, and stop reasons.
- Core owns durable product truth. Runtime-native output, provider responses, sandbox state, logs, and adapter payloads remain evidence or implementation state until Core verifies and imports an accepted projection.
- Consequential work must remain observable, explainable, and reviewable at the level needed for a human or supervising agent to understand state, ownership, risk, and required intervention.
- Apps, channels, skills, CLIs, adapters, indexes, and caches are projections over Core contracts. A projection must not become an independent workflow or authority source.
- Scattered mechanisms and interfaces MUST be unified, and every later design and implementation MUST follow that rule. Each mechanism has one semantic owner, and its surfaces are derived from that owner. The rule does not merge distinct authentication, storage, effect, lifecycle, or offline host authorities. The ruling is recorded in [Operation Definition Rulings](legacy:docs/decisions/20261002-operation_definition_rulings.md).
- Core capabilities are agent-native. Each capability MUST be defined as one semantic operation that an authorized agent can discover and invoke as naturally and easily as a tool call. Its human surfaces and its agent tool surfaces MUST be projections of that one operation, not separate semantic paths, and they differ only in the acting identity and the permissions it holds. Where an owner reserves a decision to a human, an agent acting under its own identity can request, observe, and explain that decision within existing authorization boundaries, but the agent projection MUST NOT let it make the decision. An agent that presents a human's own credential acts as that human for authorization; OpenKit does not distinguish the two mechanically, and the agent-facing instructions direct such an agent to obtain the human's decision before answering for the human. The decisions and their reasons are recorded in [a decision record](legacy:docs/decisions/20260929-agent_native_capabilities.md) and in [the interface unification rulings](legacy:docs/decisions/20261002-interface_unification_rulings.md).
- Every agent, whether a user's external agent, a NanoCore internal agent, or a worker, MUST have its own principal and grants under the accepted [Policy](policy.md#subject) design. Authority MUST remain traceable to a human-approved domain through a finite, acyclic responsibility chain ending at one current responsible human. That accountability supplies no inherited human rights or human-only decision authority. An agent acting for a User retains the distinct principal, actor, and restricted on-behalf-of authority defined by Policy.
- Agent-native components, protocols, and clients evolve quickly, so designs are forward-looking. Where clients do not yet support a newer standard mechanism, a projection uses a supported fallback, even if it costs some performance, and adopts the standard mechanism once the protocol, SDKs, and clients support it well.
- Learning and self-improvement must remain source-traceable, reviewable, and reversible. Derived knowledge must not silently replace human intent or accepted product truth.
- Trust, authorization, credential, execution, data-loss, and external-effect boundaries must be explicit. Missing authority or unverifiable lineage fails closed.
- Boundaries fail fast. A component validates what it admits and reports a violated known invariant or an unsupported required semantic immediately, with an explainable error that names its owner, instead of continuing with damaged state. Tolerance applies only to safely ignorable extensions under `docs/core/contract-evolution.md`, and failing fast does not mean retrying fast.
- Reliability and assurance should be proportional to the documented deployment scale, consequence, and trust boundary. Safe interruption, inspection, or a new authorized attempt may be the correct outcome when transparent recovery would require another authority or workflow.
- Future scale, availability, and deployment hypotheses are non-authorizing until an accepted current design promotes them.
- Core should coordinate and govern work while specialized agents and runtimes perform heavy execution.
- Routine setup and management are work for Core and its agents, not for the user. The default path asks a human only for goals, constraints, authorization, preferences, and decisions that an owner reserves to a human. Core agents do routine configuration inside current authority. A need for wider authority or a new external effect goes to a human. The reason is recorded in [a decision record](legacy:docs/decisions/20261116-core_owners_for_vision_mechanisms.md).
- External dependencies remain outside OpenKit's authority boundary. `docs/core/contract-evolution.md` owns their contract and missing-capability rules.

## Canonical Terms

`Human final authority` means a human can set or revise governing intent, inspect consequential work, decide required review gates, and stop or redirect delegated execution.

`Execution accountability` means every governed execution can be attributed to its initiating intent, actor, assignment, runtime lineage, policy context, outputs, evidence, and terminal outcome.

`Durable product truth` means the Core-owned records that determine current product state after validation, policy enforcement, and accepted lifecycle transitions.

`Governed projection` means a read, interaction, or adapter surface that presents or operates on Core truth without redefining its authority or lifecycle.

`Source-traceable learning` means a derived preference, evaluation, knowledge claim, or improvement proposal retains the evidence, provenance, confidence, review state, and supersession path needed to inspect or reverse it.

`Explicit trust boundary` means a named boundary where identity, authority, data sensitivity, execution freedom, or external effects change and therefore require validation and enforcement.

## Boundaries And Non-Goals

Doctrine owns doctrine shared by every Core aspect. Specialized concepts remain owned by their aspect documents even when they realize a Doctrine principle.

Doctrine does not define which actions require review, how a permission decision is represented, how evidence is stored, which runtime executes a task, how a projection is transported, or how a user interface presents state.

Doctrine does not require every action to wait for a human. Automation may proceed within explicit delegated authority, policy, scope, and stop conditions.

Doctrine does not make runtime-native state authoritative merely because it is durable inside a provider, sandbox, repository, or external service.

Doctrine does not require every accepted operation to recover transparently after process, transport, or runtime failure. A bounded fallback may preserve the authoritative history, expose an `interrupted` or otherwise explicitly uncertain outcome, and require inspection or a new authorized attempt.

Doctrine does not promise compatibility with obsolete internal contracts. Contract evolution follows the clean current model.

## Invariants

- Humans MUST retain final authority over governing intent, policy, and required consequential review decisions.
- Delegated execution MUST remain bounded by explicit scope, authority, and stop conditions.
- Governed work MUST preserve sufficient lineage and evidence to attribute its inputs, actor, execution, outputs, and outcome.
- Runtime-native and external-system state MUST NOT become durable product truth until an owning Core boundary validates and imports it.
- Product projections MUST NOT create a second source of workflow, policy, identity, review, or storage truth.
- Each mechanism MUST have one semantic owner, and every surface of that mechanism MUST be derived from it. Distinct authentication, storage, effect, lifecycle, and offline host authorities MUST remain separate.
- Consequential state transitions and external effects MUST be observable and explainable through product-safe records.
- Learning and self-improvement outputs MUST retain source provenance and a reviewable supersession or reversal path.
- Every system responsibility, bounded fallback, and accepted compromise MUST have one accepted owner, an explicit scope, and defined failure behavior; a component MUST NOT expand into parallel product, workflow, orchestration, or authority ownership.
- Assurance depth MUST follow the documented risk and deployment profile. Security, authorization, credential, containment, data-loss, and irreversible-effect boundaries MUST remain strict, while ordinary availability and recovery MAY end in a safe, explicit, inspectable interruption.
- Future scale or availability goals MUST NOT create current entities, states, abstractions, compatibility paths, runners, harnesses, or verification obligations before an accepted current design authorizes them.
- Secret values MUST NOT enter stable product records.
- Private runtime handles and unrestricted native payloads MUST remain private unless an owning Core boundary validates a bounded product-safe projection.
- Missing authority, unverifiable lineage, ambiguous ownership, and unsupported required semantics MUST fail closed.
- Heavy execution SHOULD remain in specialized agents and runtimes while Core coordinates, governs, and records the work.
- A default work path SHOULD NOT require a user to author or maintain Workspace, Agent, Policy, or execution-environment configuration. An agent that does this work MUST act inside current authority and MUST NOT widen its own authority.

## Relationships To Other Core Aspects

`core-concepts.md` owns the shared objects and naming boundaries used to express durable product truth.

`work-model.md` owns the user-facing projection of human authority, work state, review, and intervention, together with workflow, gates, checkpoints, and stop semantics.

`architecture.md` owns the stable App, Core, Agent, service, and projection boundaries that realize this doctrine.

`fault-tolerance.md` owns the fault model, durable execution, the correctness properties that hold under failure, and the limits of what OpenKit guarantees.

`runtime-model.md` and `agent-session.md` own bounded execution and continuity.

`protocol.md`, `communication.md`, and `storage.md` own the contracts that carry and persist Core truth.

`identity.md`, `policy.md`, `vault.md`, and `sandbox.md` own the concrete trust, authority, credential, and execution boundaries.

`mediation.md` and `evidence.md` own governed external effects, accountability projections, measured consumption, Capture Coverage, and telemetry boundaries.

`knowledge.md` owns reusable understanding and reviewed learning records.

`generative-apps.md` owns Light Apps, the Generative Kernel, and Generative UI.

`contract-evolution.md` owns how the clean current contract replaces obsolete internal shapes while preserving this doctrine.

## Abstract Realization Notes

An implementation may realize durable product truth through different stores and may expose it through different apps, skills, channels, or APIs. Conformance depends on preserving authority, ownership, lineage, validation, and lifecycle semantics rather than copying one package layout or deployment topology.

Runtime and provider integrations may retain native evidence for diagnosis, but an owning Core boundary should convert accepted facts into bounded product records and keep private payloads outside stable projections.

Automation may be highly autonomous inside an approved scope. Review depth should follow consequence and policy, while the ability to attribute, inspect, stop, and supersede the work remains invariant.
