---
status: Accepted
---
# Core

This folder holds the stable OpenKit core model and the governance rules for promoting durable system concepts.

Core documents define the product-independent semantics that should remain stable when implementation modules, package layout, storage details, UI projections, deployment shapes, or runtime adapters change.

The goal is to keep promoted concepts, aspect principles, contracts, lifecycle vocabulary, ownership boundaries, and conformance expectations coherent without mixing core doctrine with implementation plans, lower-level specs, or unresolved questions.

[The lifecycle contract](lifecycle-contract.json) is the single structured authority for target Core lifecycle states, transitions, owners and exits. [The object model](object-model.json) measures current implementation behavior. [The lifecycle census](lifecycle-census.json) records the starting measurements and their revisions.

## Core Document Definition

Core is part of the seed of OpenKit. The seed is the product vision, the engineering doctrine and the Core documents together. It holds the intent from which agents derive, build, repair, maintain, use and improve the product at any project size. Models, harnesses, languages, technology, use cases and markets change, so the form and the details of the grown product can change too, for example a routing strategy, a registration method or an implementation technique. The seed holds what stays true across those changes. The engineer supplies the first intent and the later corrections, ideas and direction; agents do the rest of the work and propose changes to the seed.

There are two truths. The seed and the applicable structured contracts state intent and obligation. Code and tests state current behavior. An implementation choice is free only where both the seed and the contracts leave it open. When code contradicts a seed statement, either the code is wrong or the seed changes on purpose, and only the engineer changes the vision or the doctrine. Code detail that the seed does not mention is growth, not drift.

A Core document owns one durable aspect of OpenKit. It states the purpose of the aspect, its principles, the terms it owns, what it owns and what it does not own, its promises, and its relationships to the other aspects.

### Keep Test

Keep a statement in Core only when all three conditions are true. Judge each condition without code, because a derive task does not see code.

1. A replacement implementation (another language, model, harness or deployment) must keep the statement, so that users, operators and agents keep the same rights, promises and recovery guarantees, or so that the system stays recognizably OpenKit.
2. The product vision, the engineering doctrine and the rest of Core do not already entail the statement.
3. Without the statement, a design or a review that does not see code has no independent target to correct against.

State the promise, not the mechanism. State what the system must allow and what it must refuse. Example: "By default, account creation requires an administrator action or an invitation to register. Open self-registration requires an operator opt-in. An invitation to register neither requires nor grants Workspace membership." The workflow and the setting names can change; the promise stays.

### Placement

Choose the authority for each statement first. Then put the shortest route to that authority where the agent starts: a brief names the controlling clause and the deciding test, and a module README can point to the same owner.

| # | Content | Authority | Rule |
| --- | --- | --- | --- |
| 1 | Seed content: concepts and terms, the object model that users see, cross-module rules for safety, permission, data, deletion and recovery, fact ownership, aspect principles, and other promises that pass the keep test | `docs/core/*.md` | Short statements; each checkable promise is an anchor |
| 2 | Exact contract: wire format, schema, state machine, retained format | Its existing structured owner: the `docs/core/*.json` contracts, the schema packages (each routed by its consumers), and the retained reader obligations | Change an owner only together with its consumers and its inbound links |
| 3 | A promise local to one module | One boundary contract or one contract test that names the ID of the promise it proves, linked from the module README or local `AGENTS.md` | A README, a local `AGENTS.md` or a decision record is never the only home of a promise; while no such test exists, the promise stays in Core |
| 4 | Mechanism | Code and tests | Do not describe it in documents |
| 5 | The reason for a choice, its alternatives and its history | `docs/decisions/`, found through the decision effects | Link it from the authority; it is never the authority |
| 6 | Procedure | `docs/cookbooks/` for a general procedure; the private operations knowledge base for one deployment | |
| 7 | Inputs that CI or scripts read (the owner map, ratchet baselines), pending Stories, append-only audits | Git, in their current homes, with one path-to-owner map | Core links to them |
| 8 | Transient measurement, dispatch and work state, plans, status | The OpenKit deployment that coordinates the work, as Tasks, Threads and Artifacts | Not in the repository; Git history keeps earlier text |
| 9 | A restatement of what another owner already states | None | Delete it; link the owner when a reader needs the route |

### Self-Explanatory Statements

A Core statement carries its meaning by itself. It relies only on the seed: the product vision, the engineering doctrine and the other Core documents. It never relies for its meaning on a lower layer: code, a file path or a line, a test, a module document, a decision record, an issue, a plan, history, or an internal rule or ruling ID. An ID or a link is a trace tag after a plain statement; it never carries the meaning. Each term has one definition, in its Core home, in plain words or as an established industry term. A rule whose reason is not obvious carries a one-line reason beside it. Write in the ASD-STE100 Simplified Technical English style: plain, direct, short, complete, exact and without ambiguity.

### Anchors

An anchor is a checkable promise in a Core document: a reviewer or a test can decide whether an implementation keeps it. Definitions, principles, boundaries and relationships are not anchors. Write each anchor as one list item that starts with the plain statement and ends with its trace tag, in the form `` (`A-IDN-3`; tier 1; enforced by: review) ``. The anchor ID is `A-`, the aspect code from the required aspect set below, and a number; the number of a removed anchor is never used again. The tier is `tier 1`, `tier 2`, or `tier 3` as defined by [Guarantee Tiers](doctrine.md#guarantee-tiers). The enforcer names what decides the promise: a contract test or a check script by path and case name, a structured contract member ID, or `review` when only a reviewer decides it. A Tier 1 or Tier 2 anchor whose enforcer is `review` is an open test gap; a Tier 3 anchor stays documented without automatic machinery and needs no automated proof test beyond visible unknown reporting and the existing human exit.

## Document Layers

Use these layers when deciding where content belongs:

- `docs/core/` contains the stable core concepts, models, lifecycle vocabulary, protocol semantics, contract-evolution rules, and architecture boundaries. Once promoted, these docs become canonical for their aspect.
- `docs/deployment.md` is a platform reference containing calibrated deployment judgments and a direct link index to owning documents and executable or operator projections; it owns no deployment doctrine.
- `docs/product-vision.md` contains product-level mission, positioning, audience, and high-level product direction. Module-level principles belong in the relevant core aspect document.
- Structured contracts under `docs/core/*.json` contain exact machine-readable data that a Core aspect owns.
- `docs/app-api.md` is a platform reference containing calibrated App API judgments and direct owner and generated-projection link indexes; concrete endpoints, read models, and gateway APIs remain with their accepted specifications and executable owners.
- `temp/research/` contains temporary external research evidence packages that are not committed. Durable findings must be promoted into specs, core docs, change records, or other canonical project documents with stable source citations.
- `docs/decisions/` contains post-reset decision records. A Core document links the record beside the rule it supports. An author writing one reads the checked heading list `DECISION_HEADINGS` in `scripts/validate-doc-model.mjs` — the validator enforces those exact level-two headings in order, and guidance does not copy the list — and follows one accepted record, `docs/decisions/20261220-vault_review_projection.md`.

## Canonical Definition Rules

Every core concept must have exactly one canonical definition.

By default, `core-concepts.md` owns shared top-level definitions and naming rules. Aspect documents may own specialized terms inside their aspect, but they must not redefine a term already owned by another core document.

Other documents may project a canonical term into their own aspect. For example, `protocol.md` may describe how `Turn` appears in the protocol, `storage.md` may describe how turn records are persisted, and `work-model.md` may describe how users understand turns. None of those projections should redefine what `Turn` is.

When content repeats a definition already owned elsewhere, replace the repeated definition with a cross-reference and explain only the aspect-specific projection.

Specs that introduce durable concepts must include a core-alignment explanation: which core documents they follow, which canonical terms they use, whether they add a candidate concept, and whether a core document must be updated when the spec is accepted.

Core documents must not depend downward on specs. Specs may cite core documents as stable doctrine, but core documents must not cite specs as authority, implementation detail, related reading, or deferred ownership.

Core documents must not contain unresolved questions. If a candidate decision is not stable enough for core, keep it in the owning spec, change record, GitHub issues, or uncommitted working space until it is ready to promote.

## Aspect File Standard

Each core aspect file has this shape:

```md
---
status: Accepted
---
# <Aspect> Model

This document owns ...

This document does not own ...

## Principles

## <Concept and promise sections>

## Invariants
```

The opening states the purpose of the aspect, what it owns and what it does not own, and links the owners of the neighboring concerns; these links are its relationships to the other aspects. Concept sections define the owned terms. Promise sections and the Invariants section hold the anchors. A Core document has no section for implementation notes, because a mechanism belongs to code and tests.

## Requirement Keywords

Core documents use RFC 2119 style keywords when a sentence expresses a stable requirement.

`MUST`, `MUST NOT`, `REQUIRED`, `SHOULD`, `SHOULD NOT`, and `MAY` have their ordinary normative meanings.

Descriptive text can explain intent, but stable protocol, model, ownership, and boundary constraints should use these keywords when they are required for conformance. Every anchor uses them.

## Required Core Aspect Set

The current required core aspect set contains 20 documents. The code in parentheses is the aspect code of anchor IDs. Future merge or retirement work should first migrate canonical definitions, update cross-references, and update this inventory.

### Doctrine

- `doctrine.md` (`DOC`) — cross-aspect doctrine, human final authority, execution accountability, the Core source of truth, governed projections, source-traceable learning, and explicit trust boundaries.
- `core-concepts.md` (`CON`) — shared vocabulary and object boundaries.
- `architecture.md` (`ARC`) — stable system architecture and layer boundaries.
- `fault-tolerance.md` (`FLT`) — fault model, durable execution, correctness properties under failure, collection before loss, proportional recovery, and guarantee limits.
- `contract-evolution.md` (`EVO`) — stability classes, stabilization mechanisms, retained data continuity, the closed core and open extension of owned data shapes, breaking-change discipline, the post-launch operation semantic promise, conformance dimensions, and fixture expectations.

### Work

- `work-model.md` (`WRK`) — user-facing work model, Core workflow mechanisms, workflow modes and recipes, default setup, bounded steps, gates, human attention, deliverables, workflow evidence, Judgement Grounding, Judgement and Candidate Set, and improvement inputs.
- `knowledge.md` (`KNW`) — workspace knowledge, source references, proposals, review, and context injection.
- `generative-apps.md` (`GEN`) — Light Apps, Generative Kernel, Generative UI, agent-first understanding and operation, optional generative presentation over admitted commands, and the non-goal distinguishing agent-generated apps from low-code/no-code builders.

### Execution

- `runtime-model.md` (`RUN`) — agent execution model.
- `sandbox.md` (`SBX`) — execution isolation, runtime environments, containment, and resource boundaries.
- `agent-supply.md` (`SUP`) — agent catalogs, Agent Manifests, profiles, readiness, capability summaries, and supply model.

### Authority

- `identity.md` (`IDN`) — users, workspace membership, auth sessions, tokens, invitations, automations, integrations, and stable actor references.
- `policy.md` (`POL`) — Policy authority model: principals, statements, decisions, approval, administration, workspace and administrator eligibility, and disclosure authorization.
- `security.md` (`SEC`) — security charter, trust boundaries, threat model, findings, response classes and levels, advisory feeds, inventory, and accepted limits.
- `mediation.md` (`MED`) — operation definition and invocation, `<operation>@<stage>` mediation points, Capability Mediation Boundary, `CapabilityCall`, gateway projection and routing, transformer/advice/gate ordering, invocation evidence, vault injection, capability-call usage production, logical-model routing, and the rate-limit and Budget boundary.
- `vault.md` (`VLT`) — secret vault references, grants, injection boundaries, and secret handling constraints.

### State And Evidence

- `storage.md` (`STO`) — two explicit persistence layers: Layer 1 (System State And Work Data: scope-owned stores, control-record authority, immutable content, item log, retention and deletion classes, format markers, and portability) and Layer 2 (User Data And The Storage Service: locations and byte operations, backends, `contentRef` digest and locator references, leases under Policy grants, Knowledge package bytes, and external Git/object-storage boundaries).
- `evidence.md` (`EVD`) — what is recorded and with which authority across four record classes: Audit (`AuditEvent`), Usage and metering (`UsageRecord`, capability usage units, attribution, system-wide measurement, aggregation, and cost projection), Capture Coverage, and Telemetry.

### Interfaces

- `protocol.md` (`PRT`) — core protocol semantics.
- `communication.md` (`COM`) — commands, events, streaming, and transport bindings.

## Canonical Term Index

This index routes readers to the owner of each canonical term family. The owner document defines the term; other documents should cross-reference or project it.

| Term family | Canonical owner |
| --- | --- |
| Human final authority, execution accountability, Core source of truth, governed projection, source-traceable learning, explicit trust boundary, Guarantee tier | `doctrine.md` |
| CoreServer, Workspace, Thread, Turn, Item, Artifact, ApprovalRequest, Channel, TriggerSource | `core-concepts.md` |
| App, Core, Agent layer boundary, Agent Adapter, workspace service, Internal Core Role, Core Assistant, Workflow Coordinator, Coordinator, Task Evaluator | `architecture.md` |
| Fault Source, Durable Execution, Acknowledgement Point, Collection Before Loss, Safe Point, In-Doubt Window, End-To-End Owner, owning-scope failure and Workspace quarantine, correctness properties under failure, guarantee limits | `fault-tolerance.md` |
| Stability classes, stabilization mechanisms, contract evolution, retained data continuity, closed core and open extension, operation semantic promise, strict parsing, conformance dimensions, fixture expectations | `contract-evolution.md` |
| Product-facing task, chat mode, quick reply, task mode, goal mode projection, plan mode projection, Action Center projection, human attention projection, steering, review, redo, refinement, handoff projection, context compact projection, deliverable projection, Agent Workflow, Workflow Mechanism, Workflow Mode, Workflow Recipe, Default Workflow Setup, Goal Mode, Intent, Objective, Phase, Plan, Planning Phase, Plan Approval, Bounded Step, Workflow Loop, Gate, Human Attention Gate, Review Gate, Decision, Checkpoint, Context Compaction, Stop Condition, Workflow Evidence, Judgement Grounding, Judgement, Candidate Set, Improvement Input | `work-model.md` |
| Personal Memory, Knowledge Store, Knowledge Page, Knowledge Source, Derived Representation, Knowledge Proposal, Knowledge Review, Knowledge Manager, Observation, Notebook, Context Package | `knowledge.md` |
| Light App, Light App Catalog, Generative Kernel, Generative UI, agent-first data and presentation composition | `generative-apps.md` |
| Agent, Runtime, Worker continuity, Turn assignment, execution-substrate lifecycle | `runtime-model.md` |
| Sandbox, sandbox scope, shared Sandbox, isolation level, isolation area, sandbox summary, backend containment | `sandbox.md` |
| AgentManifest, AgentProfile, AgentCatalog, AgentCatalogEntry, catalog readiness, setup materialization, Agent Environment Package | `agent-supply.md` |
| User, WorkspaceMember, AuthSession, Token, Invitation, AutomationIdentity, IntegrationIdentity, ActorRef | `identity.md` |
| Policy, Policy Kernel, context envelope, Subject, Action, Resource, Context, PermissionDecision, policy statements and administration, delegated goal domain, approval gates, disclosure authorization, AssistantReadScope, OutputAudience, User baseline, restricted User, External Share, Share Link | `policy.md` |
| SecurityFinding, ResponseClass, ResponseLevel, AdvisoryFeed, ComponentInventory | `security.md` |
| Operation, mediation point, enforcement point, Capability Mediation Boundary, CapabilityCall, gateway projection, gateway routing, Logical Model, Model Route, Provider Profile, transformer pipeline, capability traffic, rate limits, Budget | `mediation.md` |
| SecretVault, VaultReference, VaultGrant, VaultInjection, VaultInjectionPlan, VaultInjectionReceipt, VaultUse, future VaultAudit | `vault.md` |
| Storage, Layer 1 (System State And Work Data: scope-owned transactional control authority, immutable content, item log persistence, retention and deletion classes, format markers, Workspace portability), Layer 2 (User Data And The Storage Service: shared file storage, `contentRef`, Policy access leases, Knowledge package byte layout) | `storage.md` |
| AuditEvent, audit projection, audit producer boundary, UsageRecord, capability-call usage units and attribution, System-wide measurement, Non-gateway measurement, Aggregation, Cost projection, Capture Coverage, Telemetry | `evidence.md` |
| Protocol records, entity-identifier grammar, scope-qualified object references, pending request, commands, event envelope, item delta kinds, error shape, public lifecycle projections, Core-local Turn, matching terminal Turn event, candidate completion event | `protocol.md` |
| Client/Core communication, Core/agent communication, transport bindings, communication planes, Proven Non-Receipt | `communication.md` |

## Reading Order

Discuss and promote the core docs in this order:

1. `doctrine.md`
2. `core-concepts.md`
3. `architecture.md`
4. `fault-tolerance.md`
5. `contract-evolution.md`
6. `work-model.md`
7. `knowledge.md`
8. `generative-apps.md`
9. `runtime-model.md`
10. `sandbox.md`
11. `agent-supply.md`
12. `identity.md`
13. `policy.md`
14. `security.md`
15. `mediation.md`
16. `vault.md`
17. `storage.md`
18. `evidence.md`
19. `protocol.md`
20. `communication.md`

## Promotion And Retirement Rules

Document families, authority layers, single-home rules, and keeping history in Git are owned by [Repository Agent Rules](../../AGENTS.md) (section DM and T-6). Local updates to the required aspect set, canonical term index, and reading order when adding, removing, splitting, or merging a Core aspect are owned by [Core Docs rules](AGENTS.md).

All core aspect files are accepted as current doctrine for their aspect. Promote a concept into `docs/core/` only when it passes the keep test above and has an identified aspect owner; keep implementation-specific details in structured contracts, package guides, or code.

An engineer-approved decision or accepted surviving authority must authorize a Core aspect retirement before execution. Retirement deletes the ended Core document in the change that lands its replacement or removal, after every canonical term, principle, invariant, related specification, and inbound link has an explicit disposition, and updates inbound references in the same change. Rely on Git for history rather than adding a `docs/core/retired/` directory, terminal status, archive metadata, or byte freeze.
