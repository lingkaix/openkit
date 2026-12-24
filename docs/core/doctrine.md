---
status: Accepted
---
# Doctrine Model

This document owns the cross-aspect doctrine that every OpenKit design, implementation, deployment and product projection must keep: who has authority, where the Core source of truth lives, how execution stays accountable, the guarantee tiers that govern what requires enforcement versus a human exit, and which boundaries no local implementation choice may weaken.

This document does not own product positioning or audiences ([product vision](../product-vision.md)), the objects and lifecycles of a single aspect (each aspect document owns its own), package or service architecture, exact contracts, storage schemas, API shapes, user interface design, or rollout plans.

## Principles

- Humans keep final authority over goals, policy, consequential review decisions and changes to the governing doctrine.
- Agents execute bounded assignments end to end and stay accountable through explicit lineage, outcomes, evidence and stop reasons.
- Core owns the source of truth. Runtime-native output, provider responses, Sandbox state, logs and adapter payloads stay evidence or implementation state until Core verifies them and imports an accepted projection.
- Consequential work stays observable, explainable and reviewable at the level that a human or a supervising agent needs to understand state, ownership, risk and required intervention.
- Apps, Channels, skills, command-line tools, adapters, indexes and caches are projections over Core contracts. A projection never becomes an independent workflow or authority.
- Scattered mechanisms and interfaces are unified, and every later design and implementation follows that rule: each mechanism has one semantic owner, and its surfaces are derived from that owner. Distinct authentication, storage, effect, lifecycle and offline host authorities stay separate.
- Agent-native components, protocols and clients change fast, so designs look forward. Where clients do not yet support a newer standard mechanism, a projection uses a supported fallback, even at some performance cost, and adopts the standard mechanism when the protocol, the SDKs and the clients support it well.
- Learning and self-improvement stay source-traceable, reviewable and reversible. Derived knowledge never silently replaces human intent or the accepted source of truth.
- Trust, authorization, credential, execution, data-loss and external-effect boundaries are explicit. Missing authority or lineage that cannot be verified fails closed.
- Boundaries fail fast. A component validates what it admits and reports a violated known invariant or an unsupported required meaning at once, with an explainable error that names its owner, instead of continuing with damaged state. Tolerance applies only to extensions that a reader can safely ignore under [Contract Evolution](contract-evolution.md), and failing fast does not mean retrying fast.
- Reliability and assurance are proportional to the documented deployment scale, consequence and trust boundary. A safe interruption, an inspection or a new authorized attempt can be the correct outcome when transparent recovery would need another authority or workflow.
- Future scale, availability and deployment hypotheses authorize nothing until an accepted current design promotes them.
- Core coordinates and governs work; specialized agents and runtimes do the heavy execution.
- Routine setup and management are work for Core and its agents, not for the user. The default path asks a human only for goals, constraints, authorization, preferences and the decisions that an owner reserves to a human.
- External dependencies stay outside the OpenKit authority boundary. [Contract Evolution](contract-evolution.md) owns their contract and the rules for a missing capability.

## Canonical Terms

`Human final authority` means a human can set or revise governing intent, inspect consequential work, decide required review gates, and stop or redirect delegated execution.

`Execution accountability` means every governed execution can be attributed to its initiating intent, actor, assignment, runtime lineage, policy context, outputs, evidence and terminal outcome.

`Core source of truth` means the Core-owned records that determine the current product state after validation, policy enforcement and accepted lifecycle transitions.

`Governed projection` means a read, interaction or adapter surface that presents or operates on the Core source of truth without redefining its authority or lifecycle.

`Source-traceable learning` means a derived preference, evaluation, knowledge claim or improvement proposal keeps the evidence, provenance, confidence, review state and supersession path that are needed to inspect or reverse it.

`Explicit trust boundary` means a named boundary where identity, authority, data sensitivity, execution freedom or external effects change, and which therefore requires validation and enforcement.

`Guarantee tier` means the classification (`tier 1`, `tier 2`, or `tier 3`) assigned to every Core anchor and future promise of the same kind, fixing whether the promise is always enforced, enforced only at a real process or network boundary, or kept as documented edge-case knowledge with a visible unknown outcome and a human exit.

## Guarantee Tiers

OpenKit targets one Core server serving an individual or a small team of three to five people. Every Core anchor carries an explicit guarantee tier so that assurance stays proportional to reachable loss without deleting known edge cases from the design.

- **Tier 1 (always):** authorization and authority, secrets, durability of accepted user content, and no invented outcome (the system never reports a result that did not happen). Tier 1 promises are enforced unconditionally across all code paths and deployment modes.
- **Tier 2 (only at a real process or network boundary):** contracts that cross a real process or network boundary: Core to NanoHost, Core to a Worker (Sandbox, Harness, or Worker Shim), Core to an external platform, provider, client, or Channel, or a storage file on disk across a restart. An in-process boundary, such as a worker thread inside the Core process, two databases inside one Core process, or a call between packages loaded in the same Core process, is not a Tier 2 boundary.
- **Tier 3 (rare cases):** known edge cases and failure modes that are rare in the supported deployment. The case stays written down in Core (what it is, when it can happen, and what the user sees) so the team does not rediscover and re-argue it. The system reports the condition visibly ("unknown, a person decides") and offers the human exit that already exists (inspection, governed abandonment, a new authorized request, or administrator recovery). There is no automatic proof, settlement, read-back, retry, or recovery machinery for a Tier 3 case. Where an anchor tagged `tier 3` describes automatic proof, settlement, read-back, retry, or recovery steps, the `tier 3` designation governs and no automatic machinery is required or permitted.

Rules for applying and reviewing tiers:

- Every existing Core anchor carries its tier in its trace tag, and every future promise or guarantee of the same kind MUST receive a tier by these same rules when it is written.
- **Mixed anchors:** when an anchor tagged `tier 1` or `tier 2` also mentions an exceptional failure or multi-fault recovery path, the ordinary obligation stays enforced at its tier while genuinely uncertain failure cases report unknown visibly with the existing human exit. Conversely, when an anchor tagged `tier 2` mentions both a real process, network, or disk-restart boundary and an intra-process boundary (such as a second database, an in-process store handoff, or a same-process package call), the `tier 2` boundary obligation applies only to the real boundary and never authorizes intra-process distributed handoff, receipt, or version-negotiation machinery; any authorization or authority-recheck clause inside a `tier 2` anchor stays enforced unconditionally at Tier 1.
- Tier 1 and Tier 2 guarantees are realized through shared foundation mechanisms (one durable write path and one table-driven lifecycle transition path) rather than per-record-kind hand-written writers or recovery ceremonies.
- **Review rule:** a review finding about a case that is already `tier 3` is not a finding, unless it shows with evidence that the case is not rare in the supported deployment (one Core server for an individual or a team of three to five). In that case, the finding asks to move the case to another tier rather than requesting automatic machinery under Tier 3.

## Boundaries And Non-Goals

- Doctrine states what every aspect shares. Specialized concepts stay with their aspect documents even when they realize a doctrine principle.
- Doctrine does not define which actions need review, how a permission decision is represented, how evidence is stored, which runtime executes a task, how a projection is transported, or how a user interface presents state.
- Doctrine does not make every action wait for a human. Automation can proceed within explicit delegated authority, policy, scope and stop conditions.
- Doctrine does not make runtime-native state authoritative only because it is durable inside a provider, a Sandbox, a repository or an external service.
- Doctrine does not require every accepted operation to recover transparently after a process, transport or runtime failure. A bounded fallback can keep the authoritative history, show an interrupted or otherwise explicitly uncertain outcome, and require an inspection or a new authorized attempt.
- Doctrine does not promise compatibility with obsolete internal contracts. Contracts evolve toward the clean current model.

## Invariants

- Humans MUST keep final authority over governing intent, policy and required consequential review decisions. (`A-DOC-1`; tier 1; enforced by: review)
- Delegated execution MUST stay bounded by explicit scope, authority and stop conditions. (`A-DOC-2`; tier 1; enforced by: `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` case "ends with its Turn, and never reaches the Turn of another Worker", review)
- Governed work MUST keep enough lineage and evidence to attribute its inputs, actor, execution, outputs and outcome. (`A-DOC-3`; tier 1; enforced by: review)
- Runtime-native and external-system state MUST NOT become part of the Core source of truth until an owning Core boundary validates and imports it. (`A-DOC-4`; tier 1; enforced by: review)
- A product projection MUST NOT create a second source of workflow, policy, identity, review or storage truth. (`A-DOC-5`; tier 1; enforced by: review)
- Each mechanism MUST have one semantic owner, and every surface of that mechanism MUST be derived from it. Distinct authentication, storage, effect, lifecycle and offline host authorities MUST stay separate. (`A-DOC-6`; tier 1; enforced by: review)
- Each Core capability MUST be one semantic operation that an authorized agent can discover and invoke as easily as a tool call. Its human surfaces and its agent tool surfaces MUST be projections of that one operation, not separate semantic paths; they differ only in the acting identity and its permissions. (`A-DOC-7`; tier 2; enforced by: review)
- Where an owner reserves a decision to a human, an agent that acts under its own identity MAY request, observe and explain that decision within its authorization, but the agent projection MUST NOT let it make the decision. An agent that presents a human's own credential acts as that human for authorization, because OpenKit cannot tell the two apart mechanically; the agent-facing instructions direct such an agent to get the human's decision before it answers for the human. (`A-DOC-8`; tier 1; enforced by: review)
- Every agent, whether a user's external agent, a Core internal agent or a Worker, MUST have its own principal and grants under [Policy](policy.md). Its authority MUST stay traceable to a human-approved domain through a finite, acyclic responsibility chain that ends at one current responsible human. That chain gives the agent no inherited human rights and no human-only decision authority. An agent that acts for a User keeps the distinct principal, actor and restricted on-behalf-of authority that Policy defines. (`A-DOC-9`; tier 1; enforced by: `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` case "publishes nothing and asks no model after that person %s", review)
- Consequential state transitions and external effects MUST be observable and explainable through product-safe records. (`A-DOC-10`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` case "names both the person who acted and the person affected, once for each request", review)
- Learning and self-improvement outputs MUST keep their source provenance and a reviewable supersession or reversal path. (`A-DOC-11`; tier 2; enforced by: review)
- Every system responsibility, bounded fallback and accepted compromise MUST have one accepted owner, an explicit scope and a defined failure behavior. A component MUST NOT expand into parallel product, workflow, orchestration or authority ownership. (`A-DOC-12`; tier 2; enforced by: review)
- Assurance depth MUST follow the documented risk and deployment profile. Security, authorization, credential, containment, data-loss and irreversible-effect boundaries MUST stay strict; ordinary availability and recovery MAY end in a safe, explicit, inspectable interruption. (`A-DOC-13`; tier 1; enforced by: review)
- Future scale or availability goals MUST NOT create current entities, states, abstractions, compatibility paths, runners, harnesses or verification obligations before an accepted current design authorizes them. (`A-DOC-14`; tier 2; enforced by: review)
- Secret values MUST NOT enter stable product records. (`A-DOC-15`; tier 1; enforced by: `apps/nanocore/src/contract/stored-secrets.test.ts` case "never appears in a reply, in the process output or in a file of the Data Root", review)
- Private runtime handles and unrestricted native payloads MUST stay private unless an owning Core boundary validates a bounded, product-safe projection. (`A-DOC-16`; tier 1; enforced by: review)
- Missing authority, lineage that cannot be verified, ambiguous ownership and unsupported required meaning MUST fail closed. (`A-DOC-17`; tier 1; enforced by: `apps/nanocore/src/contract/workspaces-are-separate.test.ts` case "does not lend its authority to a person who owns both Workspaces", `apps/nanocore/src/contract/workers-start-only-from-an-accepted-image.test.ts` case "is not offered when the Host finds another image than the one that it fetched", review)
- Heavy execution SHOULD stay in specialized agents and runtimes while Core coordinates, governs and records the work. (`A-DOC-18`; tier 2; enforced by: review)
- A default work path SHOULD NOT require a user to write or maintain Workspace, Agent, Policy or execution-environment configuration. Core agents do routine configuration inside current authority; an agent that does this work MUST act inside current authority and MUST NOT widen its own authority, and a need for wider authority or a new external effect goes to a human. (`A-DOC-19`; tier 1; enforced by: review)
