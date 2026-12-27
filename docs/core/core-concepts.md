---
status: Accepted
---
# Core Concepts

This document owns the shared root concepts that every OpenKit aspect projects: `CoreServer`, `Workspace`, `Thread`, `Turn`, `Item`, `Artifact`, `ApprovalRequest`, `Channel`, and `TriggerSource`.

It owns their stable relationships, common scope semantics, identifier semantics, and naming boundaries.

It does not own specialized aspect terms, product modes, complete record fields, lifecycle enums, API routes, storage layouts, runtime placement, adapter payloads, provider configuration, or schema-evolution mechanics. Those decisions belong to their aspect owners or implementation-facing design records.

Naming boundary: the product agent that pursues one Goal is the Coordinator, and the Thread addressed to that agent is the Coordinator Thread. Orchestrator is not that name. Work Model owns the Goal Mode composition. This document does not own that mode.

## Principles

- Each concept has one canonical owner. Other documents may project it but must not redefine it.
- The default work backbone is `Workspace -> Thread -> Turn -> Item[]`.
- Workspace scope is the default boundary for work. Any global, server, user, built-in, or shared scope must be declared by its owning aspect.
- Product, protocol, storage, runtime, and adapter projections must preserve the root model without creating parallel authority or a competing root model (A-EVO-95 in [Contract Evolution](contract-evolution.md)).

## Concept Map

```text
CoreServer
  Workspace
    Thread
      Turn
        Item[]
    Artifact
    ApprovalRequest

Channel -- carries messages for a User to or from --> CoreServer
TriggerSource -- causes --> Turn
Artifact and ApprovalRequest -- anchored by --> Item history
```

Identity links actors and members to this model. Runtime assigns Agents and Sandbox participants to Turns. Those relationships do not make Identity or Runtime children of Workspace in a competing ownership tree.

## Layer Boundary

Core concepts are product-independent semantics that remain stable across app clients, Core implementations, agent runtimes, local and remote workers, storage backends, and protocol transports.

Concrete endpoints, screens, records, tables, files, caches, adapter methods, launch configuration, provider payloads, and diagnostics are projections. They must not redefine the concepts in this document.

## CoreServer

`CoreServer` is one running OpenKit installation or service instance and one deployment trust domain.

It owns server-level operational state such as configuration, registries, built-ins, background jobs, migrations, and diagnostics. Server indexes and registries may point to workspace records, but they must not silently replace workspace-owned durable truth.

CoreServer is the shared resource and baseline-configuration provider for the deployment. It supplies Provider profiles, logical model routes, built-in and installed Agent supply, internal-role execution profiles, runtime and Sandbox supply, shared catalogs, deployment capabilities, and final fallback defaults.

- CoreServer MUST supply shared resources and fallback defaults, and MUST NOT treat those defaults as a generic ceiling on the composition that a Workspace authors or on the preference of a User. (`A-CON-1`; tier 2; enforced by: review)

## Workspace

`Workspace` is the top-level durable work scope inside a Core server.

A Workspace is not a folder, repository, thread, runtime session, tenant, or organization. One deployment is one trust domain; Workspace membership and roles provide authorization inputs evaluated by the permission model rather than claiming separate organizational tenancy.

Workspace is the default scope for threads, artifacts, knowledge, agent supply, vault references, permissions, sandbox policy, runtime resources, audit, and usage. The specialized owner defines the exact records and any justified non-workspace scope.

- Every durable work record MUST belong to one Workspace. Any other scope MUST be explicit in the aspect that owns it. (`A-CON-2`; tier 1; enforced by: review)

Workspace ownership and membership are logical identity and authority relationships. Workspace storage must not depend on a user's physical namespace. Identity, Policy, and Storage own the concrete membership, role, transfer, and storage-independence contracts.

Cross-workspace execution, knowledge sharing, vault sharing, and artifact movement require explicit design and authority. An adapter, runtime session, manifest, or fallback must not cause them implicitly.

Workspace is the durable shared configuration and authored-composition scope for its members. It may consume Server resources, add Workspace-owned resources, bind Workspace Secrets, select shared defaults, and compose Server-supplied Agent or internal-role configuration into the behavior shared by that Workspace. Composition remains subject to the owning resource's runtime support, ordinary authorization, compatibility, and capacity semantics; those constraints do not turn Server defaults into a general product-level ceiling.

User-specific persistent preference is the lightest configuration scope and belongs to the User identity owner. That it does not change Workspace-shared or Server configuration is A-IDN-31 in [Identity](identity.md).

- For an applicable setting, ordinary persistent preference MUST resolve User before Workspace before Server. An explicit request or a current orchestration choice MAY be more specific when its owning command permits it, and it MUST stay owned by the contract of that command. (`A-CON-3`; tier 2; enforced by: review)

The operation attached to each field follows its natural owner: a scalar preference replaces a less-specific default, an identified collection may add, replace, disable, or remove entries through stable IDs, and a resource quantity remains governed by its resource owner.

- Workspace composition and User preference MUST preserve the unique owner, ordinary authorization, compatibility, runtime support, and capacity semantics of every referenced resource. A generic merge rule MUST NOT invent authority, materialize an unsupported resource, or replace the unique owner of authorization, containment, credentials, scheduling, or external effects. (`A-CON-4`; tier 1; enforced by: review)

## Work Backbone

- The default durable work backbone MUST remain `Workspace -> Thread -> Turn -> Item[]` unless an accepted Core revision replaces it. (`A-CON-5`; tier 2; enforced by: review)

### Thread

`Thread` is one durable narrative for related work with exactly one immutable owner: a Workspace or the CoreServer. Workspace ownership remains the default. The general Server owner kind is `server`; it is not specific to an internal role. A Server-owned Thread does not inherit Workspace membership or audience. Its Turns and Items inherit the Server owner. Both owners use one record family; an explicit discriminator identifies the immutable owner.

- A conversational Thread MUST have exactly one addressee for its whole life. A worker-execution Thread has none: it MUST stay classified by its execution purpose and MUST NOT be presented as an addressed conversation. (`A-CON-6`; tier 2; enforced by: review)

In Chat Mode the addressee is the Core Assistant. Its private Timeline and later Workspace-shared conversations retain distinct audiences. A worker-execution Thread remains reachable through lineage and reference Items.

A Thread has a durable visibility classification independent of its Workspace placement; Policy resolves the actual audience from current identity and membership. Personal conversation is private to its initiating user by default; Task and Goal work is Workspace-shared. Policy owns source and recipient eligibility, including private conversation inside a shared Workspace. Sharing publishes explicitly selected material through that owner and never implicitly changes prior history or grants execution authority.

Server-owned Threads are visible only under current Server administration authority. Workspace membership grants no access to them. A reference between owners supplies lineage, not authority or an implicit copy of history.

A Thread groups sequential Turns, Items, Artifacts, Approvals and Agent activity over time. At most one Turn can occupy the Thread at a time, and parallel work uses distinct Threads (A-RUN-12 in [Runtime Model](runtime-model.md)).

- A Thread MUST have at most one resident Harness. Its reuse MUST have the original report, a fresh admission and current authority. (`A-CON-7`; tier 1; enforced by: review)

A Thread carries `threadSource` and optional `parentThreadId`. `threadSource` identifies whether the Thread originated as a user conversation, worker execution, or another accepted execution class. `parentThreadId` preserves causal Thread lineage without moving or copying history. New Threads use the closed `conversation` or `worker` source classification. A retained record with no exact recorded inception classification keeps an absent source rather than a guessed role; it grants no execution authority. These fields are fixed when the Thread is created.

- A missing or inaccessible parent leaves the lineage unresolved and MUST NOT authorize access, execution, or mutation. (`A-CON-8`; tier 1; enforced by: review)

- A handoff MUST create a new Thread in the Workspace that will own the receiving execution, and MUST preserve the history of the originating Thread. The originating Thread keeps an append-only handoff Item that references the new Thread. It MUST NOT change its addressee or move history, and neither Thread spans two Workspaces. (`A-CON-9`; tier 1; enforced by: `apps/nanocore/src/storage/goal-commands.test.ts` case "A-POL-53: goal.create publishes one handoff on the origin without copying its history, including after restart", review)

Review, redo, refinement, retry, and recovery remain in the existing Thread only while its Workspace and addressee remain unchanged; otherwise they create a new linked Thread.

Thread creation fixes its owner, addressee or execution classification, and lineage before its first Turn is admitted. Later updates append ordered history. Archive is an operational admission flag outside the lifecycle contract; it prevents new Turns under its owning contract without rewriting existing history. Restart reconstructs the Thread from Core-owned records, never from a Sandbox participant or runtime-private conversation.

- Thread classification, lineage, archive, retry, and recovery MUST NOT move history between owners or infer continuity from state that is private to the runtime. (`A-CON-10`; tier 1; enforced by: review)
- A conflicting, stale, or mis-scoped mutation or command MUST be rejected before it appends history, starts a Turn, or updates a Turn. An exact replay MUST NOT do any of these again; it returns the original result. (`A-CON-11`; tier 1; enforced by: review)

Thread is not a runtime session, workflow engine, scheduling implementation, or container for concurrent writers. Runtime and workflow owners decide how sequential work inside a Thread is admitted and coordinated.

### Turn

`Turn` is one execution unit inside a thread.

A Worker Turn names its run. The original admission of that run identifies the Agent, launch and participant of that run, and the run uses exactly these (A-RUN-9 in [Runtime Model](runtime-model.md)).

Turn replaces the need for default `AgentRun` or `TaskRun` objects. Runtime-private task graphs, retries, and telemetry remain private unless an owning document promotes a stable projection ([Evidence](evidence.md#telemetry)).

A Turn is created inside an accepted Thread while that Thread has no Turn in flight, and its updates are its ordered Items and lifecycle changes. A command that is stale, conflicting, or for another Thread is rejected, and an exact replay returns the original result, under the rule of the [Thread](#thread). Redo and refinement create a new Turn rather than modifying prior history. The lifecycle contract owns the durable lifecycle states, Core Workspace Runtime owns their transitions, and [Protocol](protocol.md#turn-semantics) owns Turn admission and dependency refusal, refusal of stale, conflicting, or wrong-owner commands that would create, retarget, duplicate, or terminalize a Turn, the answer to an exact replay, the no-reopen rule for terminal Turns (including retry and recovery), interruption behavior, and externally observable terminal proof.

### Cardinalities

| Relationship | Cardinality | Stable constraint |
| --- | --- | --- |
| Thread to active Turn | `1 -> 0..1` | A Thread has at most one Turn in flight. |
| Thread to historical Turn | `1 -> 0..N` | Turns remain ordered and sequential. |
| Thread to resident Harness | `1 -> 0..1` | A claimed or closing participant excludes a competing resident for the same Thread and Workspace generation. |
| Thread to historical reports | `1 -> 0..N` | The Thread binding selects the prior report by run ID. |
| Worker run to participant | `1 -> 1` | The admission of the run identifies its exact participant. |

### Item

`Item` is the ordered communication and storage atom inside a turn.

Items preserve visible inputs, outputs, summaries, decisions, state changes, handoffs, artifact references, and other stable work history.

- The identity and the lineage of an Item MUST remain immutable. Materialized records MUST NOT create a communication log that competes with the ordered Item history or replaces it. (`A-CON-12`; tier 1; enforced by: review)

Runtime-private traces and chain-of-thought are not Items unless an owning design intentionally promotes a safe, product-visible summary.

A source-bound internal continuation summary is an ordinary canonical Item. Its containing Thread retains the exact source history; the summary names and verifies that history without replacing it or granting authority. Summary production, source verification and invalidation must preserve this Item boundary.

## Related Root Concepts

### Artifact

`Artifact` is a durable user-visible output associated with a workspace and, when applicable, a thread and turn.

Artifact identity and lineage are anchored by item-backed artifact references. Bytes may use a specialized storage backend.

- Projections of Artifacts and of approvals MUST stay traceable to item-backed history. An Artifact index or read model MUST NOT become an untraceable source of work history. (`A-CON-13`; tier 2; enforced by: review)

### ApprovalRequest

`ApprovalRequest` is a human authorization decision that a governed effect needs before it executes. It covers permission, safety, budget, credential use, an irreversible operation, or an external side effect. It holds back that effect; when it is a blocking human Gate, the raising Turn moves to `Waiting` under the lifecycle contract.

- An ApprovalRequest MUST NOT represent an ordinary question or a choice of a user. (`A-CON-14`; tier 1; enforced by: review)

Human-attention mechanics and concrete item-backed materialization belong to the Work Model and Protocol.

### Channel

An open `Channel` binds two confirmed ends for the User who opened it. Either end can address an agent, a place on a program connection or a notice-only inbox. The User can pause the Channel, change either end or close it. Its owner cannot change. A Channel is not an actor or a transport.

A program end identifies a place and sender on one connection. A connection is the account through which a program exchanges messages. The Server, a Workspace or a User owns the connection. Several Channels can use it.

An inbox covers selected or all accessible Workspaces. An agent end identifies one agent in a Thread or a member's independently authenticated agent. An agent can receive messages and return answers. [Communication](communication.md#common-channel-contract) owns what can pass between the ends.

An entry is a way to reach Core. Remote MCP and the administrator CLI are entries, not Channels.

### TriggerSource

`TriggerSource` is the auditable cause that starts a turn or submits input to an active turn.

It is an event cause, not an actor. Identity records who or what acted; Protocol owns the concrete trigger-source values and field shape.

## Identifier Semantics

Durable Core identifiers are stable opaque strings. Consumers must not parse an identifier for time, routing, storage path, ownership, provider identity, or database location.

An external, provider-native, or adapter-native runtime identifier must not become Core identity. An owning schema may retain it as an explicit external reference or private implementation projection.

`requestId` is caller-provided command correlation and idempotency input, not a durable object identifier.

[Core Protocol](protocol.md#ids) owns the shared text form, independent generation rule, and covered derived-output encoding. Owning schemas and accepted design define concrete ID fields, allocation, validation, and request-derived identities. Record writers implement those contracts. This document does not define their encodings or maintain a registry of future IDs.

## Naming Rules

- Use `Turn`, not `AgentRun` or `TaskRun`, for the default agent-bound execution unit.
- Never use bare `Session` for an OpenKit-authored concept. Use an explicit name such as `Sandbox participant`, `AuthSession`, or `SandboxSession`.
- Keep provider-native and adapter-native names under explicit extension namespaces or private implementation projections.
- Product terms such as task, job, goal, and deliverable remain projections unless an owning Core document promotes them.
