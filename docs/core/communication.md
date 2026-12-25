---
status: Accepted
---
# Communication Model

This document defines OpenKit core communication semantics.

This document owns how clients, channels, Core, agent adapters, agent runtimes, and capability services exchange commands, events, files, artifacts, and capability traffic.

This document owns communication layers, transport bindings, communication planes, mediation boundaries, deployment-specific communication mapping, and transport independence.

This document does not own stable protocol records, event envelope shape, event families, the semantics of individual typed commands, lifecycle states, abstract stream replay or terminal-proof semantics, command idempotency semantics, error shape, complete HTTP endpoint lists, app read models, database tables, provider-native payloads, or agent runtime private schemas. It does own the interaction classification that distinguishes conversation, observation, and command before transport projects an owning operation, plus the concrete HTTP and SSE projection of replay semantics.

Normative protocol semantics live in `docs/core/protocol.md`. This document may reference those semantics, but it must only define how they move across participants, planes, transports, and deployment shapes.

## Communication Layers

OpenKit communication is split into two main layers:

```text
Client / Channel <-> Core
Core / Adapter   <-> Agent Runtime
```

`Client / Channel <-> Core` is product protocol communication. It carries Workspace, Thread, Turn, Item, Approval, Artifact, and product-safe runtime-availability events. It does not expose native handle identity or lifecycle to an ordinary client.

`Core / Adapter <-> Agent Runtime` is agent control communication. It initializes Workers, starts turns, interrupts work, receives agent events, coordinates workspace and artifact movement, and brokers capabilities.

These layers may use different transports. They share the same core concepts, but they are not the same wire protocol.

## Transport Principles

Transport choices are projections of the protocol, not the protocol itself.

- The core protocol MUST NOT depend on whether communication is in-process or crosses a governed local, remote, isolation, or authenticated service boundary. (`A-COM-1`; tier 2; enforced by: review)
- A transport MUST preserve stable command semantics, event ordering, IDs, lifecycle states, error shape, and the requirements for redaction. (`A-COM-2`; tier 1; enforced by: review)

## Principles

- Within OpenKit, the term `plane` is reserved for logical communication concerns. The Decision Plane and the Observation Plane are the only non-communication planes. The term does not name an OpenKit-owned product, service, host, deployment target, authority, or failure domain. Core's named OpenKit communication planes are Control, Workspace, Artifact, and Capability; qualified external terminology and generic logical data-plane or communication-plane descriptions remain permitted.
- Transport choices are projections of protocol semantics, not protocol semantics themselves.
- Communication should preserve ordering, terminal proof, request correlation, idempotency, and redaction across transports.
- Client/Core communication and Core/agent communication may use different transports, but they share the same core concepts.
- Runtime mediation components are communication substrate, not business-logic owners.

## Client To Core Projection

The default UI-to-Core projection is:

- HTTP for reads, writes, and commands.
- SSE for ordered live event streaming.

HTTP and SSE are preferred for browser, desktop, embedded local server, and simple remote server scenarios because they are easy to debug, proxy, log, and validate.

- The endpoint for clients and the endpoint for an execution Host are separate, and each MUST refuse the traffic of the other. A frontend of the deployment MAY proxy the client endpoint. It MUST NOT proxy or imitate the connection of a Host. (`A-COM-3`; tier 1; enforced by: `apps/nanocore/src/nanohost-listener.test.ts` cases "admits only the NanoHost listener for declared private routes: %s" and "refuses public routes on the NanoHost listener: %s", review)
- Another client transport MAY be supported as a governed projection only if it preserves the same command and event semantics. (`A-COM-4`; tier 2; enforced by: review)

## Capability Discovery Projection

A client begins by discovering Core capabilities before enabling transport or UI affordances that depend on optional protocol support.

Conceptual flow:

```text
Client -> Core: discover capabilities
Core -> Client: protocolVersion, capabilities, event families, interactive features
```

The capability discovery command, capability flags, response shape, and protocol-version semantics are defined in `docs/core/protocol.md`.

Communication owns when and where discovery is performed, not the fields returned by discovery.

- In the HTTP and SSE projection, a client SHOULD perform discovery before it opens long-lived streams or shows controls for approvals, interrupts, artifacts, knowledge editing, or question and elicitation flows. (`A-COM-5`; tier 2; enforced by: review)

## Workspace And Thread Flow

A client selects or creates a workspace before starting work.

Conceptual flow:

```text
Client -> Core: list or create workspaces
Client -> Core: read workspace
Client -> Core: read workspace resources
Client -> Core: list, create, read, or re-enter threads
```

In this flow, Threads, Turns, Items, Artifacts, and Knowledge records belong to the selected Workspace.

Thread selection brings the user or channel into a durable work container. It does not imply that a Worker is resident.

## Common Channel Contract

Discord is the first external team channel. Channel accounts bind to current Core actors; channel membership alone grants no Workspace access or authority. Inbound deduplication and exact command/request identity preserve the existing Core replay boundary. Outbound delivery is a projection of Core outcomes, never a second workflow or proof that a recipient read or accepted a result.

The [communication owner](storage.md#server-storage-owners) is authoritative for bindings, challenges, disclosures, attention, and delivery attempts. A pairing uses its challenge once, allows one active account for each User and one User for each account in a channel, and leaves an Audit record that also says whether the person administered the deployment at that time. The end of a pairing also ends its open challenges and leaves an Audit record. A pairing or its end that happens at the same time as a channel effect is ordered with that effect, never mixed with it.

At the effect boundary, recheck current User authority and the binding revision. For an effect requiring disclosure, also recheck its digest and expiry. For a Pending decision, match the exact current request. Deduplicate authenticated inbound events across principals under the original occurrence. Restart inspects the original reservation, origin evidence, and settlement. If the owner is unavailable or restore leaves its currentness unproved, refuse channel effects. Keep kernel sign-in and token revocation independent. Retain Discord data through disable and repair until administrator deletion or opted-in expiry. Expired challenges and disclosures confer no authority.

- An inbound message of a channel MUST start work at most once. Core keeps the original receipt of the message, with the identity of the message and a digest of its sender, content and route, but not the raw identifier of the sender. Work starts only from a newly stored receipt and only with the exact content that the receipt names. A repeat with changed content conflicts. A dispatch that was not finished stays unknown, also after a restart. An unseen message that is too old is refused. (`A-COM-6`; tier 1; enforced by: `apps/nanocore/src/channels/discord-guild-gateway.test.ts` case "ignores attachments and display metadata; binds exact text, author and route to the independent key", review)

Direct decisions are limited to Pending Request kinds explicitly admitted by the common channel contract, with current responsible-user, source/audience, exact-request, and stale/duplicate checks. An unlisted kind links back to its authorized App decision surface. The channel owner must retain definite failure versus delivery-unknown and current-authority behavior across retry, restart, and account revocation.

The closed Pending Request requester set includes `automation`. A later Core-local Turn publishes its outcomes without executing an agent, as [Protocol](protocol.md#pending-request-semantics) requires.

## Notification Boundary

An attention event identifies a current Core request and its responsible recipient, or a durable security notice and its recipient. A security notice remains eligible while outstanding, independently of its request state. It carries no new approval, answer, grant or execution authority. Request answer authority remains unchanged, and the request owner remains authoritative for request outcomes ([Security](security.md)).

- Only the recorded answer of its recipient acknowledges a security notice. The answer or the withdrawal of another actor MUST NOT end it. (`A-COM-7`; tier 1; enforced by: review)

A delivery attempt records an external transport observation. A definite rejection before sending differs from an unknown send result. Restart preserves uncertainty when an attempt lacks a definite result. An explicit retry after a proved no-send failure requires current account binding, actor authority, source access, and destination audience checks.

- An unknown result of a send MUST NOT imply a Core outcome or permit an automatic duplicate send. (`A-COM-8`; tier 1; enforced by: `apps/nanocore/src/storage/discord-storage.test.ts` case "A-IDN-13: only a proved no-send may be retried, an interrupted claim stays unknown", review)

Attention follows publication at the work owner. Deduplicate attention by original occurrence and recipient. Commit a delivery claim before contacting the transport. An interrupted send remains unknown until exact evidence establishes its outcome. The assessment of a security notice, the position up to which events were assessed, its recipients at that time and the obligation to tell them are stored together. A notice counts as raised only when the owner of the attention confirmed it, and raised does not mean delivered. Before an automatic containment acts, Core checks again that its delegation is current. For a security notice, stop completion requires the recipient's acknowledgement or authorized closure.

Channel binding proves control of the external account and associates it with one current Core actor. Binding does not retain the actor's credential privileges. Revocation prevents later responses and sends.

- A channel MUST authenticate its external input before it uses an account identity or an event identity. (`A-COM-9`; tier 1; enforced by: `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` case "has no effect unless Discord signed exactly this text for this application just now", review)

The existing inbound receipt owns trusted capture origin. External actor identity comes only from authenticated channel input. A native response records the current admitted Core actor and exact source references before dispatch. That responder remains distinct from the requester, responsible user and trigger actor. Origin retention failure prevents dispatch. Duplicate input, restart and rebinding preserve recorded origin; missing historical facts stay unknown. Origin facts confer no authority and prove no decision or execution outcome.

The common channel response boundary admits only exact typed Pending Request responses. A direct approval requires complete effect disclosure and exact disclosure identity. A non-secret answer requires the exact current question identity. Channel receipt, delivery, or acknowledgement never proves a request decision.

- An unknown, stale, unauthorized, or unsupported response MUST leave the request's existing outcome truthful. (`A-COM-10`; tier 1; enforced by: `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` cases "never grants a waiting request" and "shows and changes nothing for an account that is not paired, or no longer paired", review)

## Turn Communication Flow

A turn is the active execution unit inside a thread. Stable turn semantics and lifecycle states are defined in `docs/core/protocol.md`.

Conceptual start flow:

```text
Client -> Core: start turn with input and requestId
Core -> Client: turn accepted
Client -> Core: subscribe to turn event stream
Core -> Client: ordered events until terminal turn event
```

- A communication projection MUST preserve the distinction of the protocol between the acceptance of a command and the terminal proof of a Turn. (`A-COM-11`; tier 1; enforced by: review)

Interrupt and cancellation commands may be accepted before the turn is terminal. Clients should treat the turn as terminal only after a terminal turn event or equivalent read-model state appears.

## Interaction Semantics

A user interaction has one of three semantic classes:

- `conversation` produces advice, explanation, drafting, or clarification and has no work-state or external effect by itself.
- `observation` reads actor-authorized durable state or source observations and has no mutation authority.
- `command` invokes an exact typed operation with an authenticated actor, exact target, expected effect, current authorization, current-state preconditions, request and causation identity, required decision strength, delivery rule, and authoritative outcome.

- Every accepted user interaction MUST be projected as exactly one of the classes `conversation`, `observation` and `command` before it can affect product or external state. (`A-COM-12`; tier 1; enforced by: review)

These classes describe the interaction boundary, not three durable entities or three new lifecycle machines. The typed command's owner remains the unique authority for its operation, resource lifecycle, idempotency, conflict handling, delivery, and result. A channel, client, Assistant, model, or parser may propose the class and exact command, but it cannot create command authority from natural language.

### Classification Lifecycle

Classification is created for one accepted input and terminates when that input produces conversation output, an observation result, a typed command preview or outcome, or a bounded clarification. It is not updated in place after an effect begins. A materially changed request, clarified answer, replacement target, or retry is classified again against current state and retains causation to the earlier interaction where applicable.

Conversation and observation terminate without mutation. A command proposal terminates without effect when the user rejects it, the required decision is absent, or its owner refuses it. An accepted command follows its owning lifecycle.

- An accepted command MUST NOT be reported as applied, completed, or recovered until its owner returns the corresponding authoritative outcome. (`A-COM-13`; tier 1; enforced by: review)
- A question about progress MUST use observation and MUST NOT inject a message into active work. Asking for an explanation or a status MUST NOT change a Plan, priority, Worker context, scheduler state, resource lifecycle, or external system. (`A-COM-14`; tier 1; enforced by: review)
- Conversation MAY recommend a command, but it MUST NOT imply that the recommendation changed state. (`A-COM-15`; tier 1; enforced by: review)
- Ambiguous consequential language MUST produce a preview or a clarification, not a guessed mutation. A consequential request in natural language MUST show its exact target and effect through the decision form that [Policy](policy.md) requires before it is admitted. (`A-COM-16`; tier 1; enforced by: review)

### Conflict, Failure, And Recovery

Missing actor, target, effect, authorization, current-state precondition, request identity, confirmation, delivery contract, or owning command prevents command acceptance.

- A stale, incompatible, terminal, busy, conflicted, rejected, failed, interrupted, or unknown result MUST be preserved exactly. A client or a model MUST NOT retarget the command, infer that it was applied, or translate the result into success. (`A-COM-17`; tier 1; enforced by: review)

Transport loss after command submission is not evidence that no effect occurred. Retry uses the same request identity when seeking exact replay and a new request identity only when the user requests a genuinely new attempt under the owning command contract. Restart reconstructs classification context from durable Items, current resource state, and accepted command lineage rather than channel memory or provider memory.

Contradictory human intent is not a communication arbitration problem. NanoCore serializes accepted transitions and applies authorization, stale-state, safe-point, revision, and effect rules, but it does not decide which human is socially correct, distinguish disagreement from a change of mind, or introduce consensus, priority, or veto semantics.

- The authenticated human who supplied an accepted input is the actor of its Item or command. Every projection MUST preserve that actor and the lineage of the request, and an accepted command MUST show the accepted, queued, delivered, applied, rejected, stale, conflicted, failed, interrupted, unknown, or otherwise typed outcome of its owner without inference by a client. (`A-COM-18`; tier 1; enforced by: review)
- Reconnect, retry, and the replacement of a channel MUST reconstruct from durable owners. They MUST NOT duplicate an effect or rely on hidden state of a channel or a provider. (`A-COM-19`; tier 1; enforced by: review)

## Active-Turn Input Projection

Communication does not define a generic active-turn input route or safe-point policy. A transport may carry input to an active Turn only through an active-work delivery contract defined by the owner of that work. A response to a pending approval or user-input request is not active-Turn input: it addresses the request, and a blocking Gate outcome re-enters its bound Turn through the lifecycle transition defined in `docs/core/protocol.md`.

- The transport MUST preserve the target identifiers, the request correlation, the result, and the typed failure of that contract. A client, a channel adapter, or a transport bridge MUST NOT infer queueing, application, the creation of a follow-up, or safe points, or any other outcome of the delivery beyond the result that Core returns. (`A-COM-20`; tier 2; enforced by: review)

## Item Streaming Projection

The item lifecycle, item types, delta kinds, and validation rules are defined in `docs/core/protocol.md`.

Communication owns how item events are delivered over live streams and how stream clients reconcile live state with durable reads.

- A transport binding MUST preserve the order of Item events within the scope of their stream. (`A-COM-21`; tier 2; enforced by: review)
- A transport binding SHOULD carry high-frequency Item deltas without forcing large Workspace files, media, or Artifacts through the control stream. Workspace bytes and Artifact bytes SHOULD NOT travel through that stream, except for intentionally small inline previews. (`A-COM-22`; tier 2; enforced by: review)

Clients should reconcile optimistic streaming state with the authoritative completed item payload defined by the protocol.

## Event Envelope Projection

All live events use the core event envelope defined in `docs/core/protocol.md`.

That every binding uses the envelope and that raw payloads do not replace it is A-PRT-84, and what a tolerant parser of a client can accept is A-PRT-85, both in [Protocol](protocol.md#event-envelope).

## Command Reliability Projection

Communication owns retry placement and transport failure handling. The rules of [Command Idempotency](protocol.md#command-idempotency) apply to every transport binding.

## Acknowledged Command Delivery

- A delivery protocol that advances dispatch state when a receiver polls MUST require evidence of the receiver before it treats the command as delivered. (`A-COM-23`; tier 1; enforced by: review)

A successful local write to a connection is not that evidence. A correlated acknowledgement or result can establish receipt; receipt alone does not establish completion of the commanded effect.

`Proven Non-Receipt` is validated evidence, under the owning delivery contract, that the exact receiver execution has not accepted the command for execution and that an earlier delivery cannot still start it. A timeout, lost acknowledgement, stale observation or restarted receiver is not such proof.

- With `Proven Non-Receipt`, the delivery owner MAY deliver the identical command again with the same identity while its execution authority and deadline remain valid. This MUST NOT permit duplicate execution. (`A-COM-24`; tier 1; enforced by: review)
- Without that proof and without an established result, the delivery owner MUST report unknown within its delivery bound and MUST keep the cleanup fence of the owner. (`A-COM-25`; tier 1; enforced by: review)

This rule of redelivery does not change [Protocol](protocol.md) command deduplication or replay of an existing receipt or result.

## Ordering Projection

A live event stream must define an ordering scope. The protocol owns the ordering guarantees for protocol streams.

For a turn-scoped stream:

- `sequence` is monotonic within the stream
- events are emitted in causal order
- duplicate or stale events can be ignored by sequence
- only the matching terminal Turn event defined by Core Protocol Stream Cursor And Replay is terminal proof for that turn stream

Clients should close a turn stream only after receiving that matching terminal Turn event or after a reconnect/replay path confirms the same terminal state.

- Status-aware HTTP replay MAY return `204 No Content` only when the reconnect cursor is already at or beyond a retained matching terminal Turn event. (`A-COM-26`; tier 2; enforced by: review)

In the HTTP/SSE projection, that status is the only silent terminal replay signal. Opaque SSE close events, transport errors, or EventSource error callbacks are not terminal proof unless the client has already observed that canonical envelope.

- A client that cannot observe the HTTP status MUST rely on the matching terminal Turn event or on a surfaced failure of the stream. (`A-COM-27`; tier 2; enforced by: review)
- A reconnection of the transport MUST NOT invent or advance the `since` value that the caller owns. (`A-COM-28`; tier 2; enforced by: review)

A status-aware replay client may also rely on the explicit HTTP response above. A protocol-validation failure closes the active transport and makes that subscription hard-incompatible: it exposes no private recovery cursor, performs no automatic recovery, and adds no public recovery shape. Later subscriptions follow [Protocol](protocol.md#stream-cursor-and-replay).

## Stream Cursor Projection

Streams have separate cursor scopes by stream kind. This table defines the scope of a cursor for each kind. It does not say that every kind is offered.

| Stream kind | Stable cursor |
| --- | --- |
| Workspace stream | `(workspaceId, sequence)` |
| Thread stream | `(workspaceId, threadId, sequence)` |
| Turn stream | `(workspaceId, threadId, turnId, sequence)` |

The protocol owns sequence semantics, abstract replay semantics, cursor-expired errors, and terminal-proof rules. Communication owns only their transport binding, including the HTTP `204 No Content` confirmation and the rule that an opaque SSE close is not proof.

- A transport binding SHOULD offer replay as a `since` cursor or an equivalent field when retained events are available. (`A-COM-29`; tier 2; enforced by: review)
- Compaction MUST NOT change the meaning of Item IDs, Turn IDs, or completed Item payloads that were already emitted. It MAY replace fine-grained deltas with a completed Item snapshot when the resulting state of the Item is equivalent for replay. (`A-COM-30`; tier 1; enforced by: review)

## Approval Communication Flow

Approvals and user-input requests are item-backed pending requests defined in `docs/core/protocol.md`.

Conceptual flow for a worker's governed tool call:

```text
Worker -> Core: MCP tools/call for a governed tool
Core -> Worker: pending result with a request handle; the Turn continues
Core -> Client: item.created approval-request on the raising Turn
(the raising Turn may end while the request is outstanding)
Client -> Core: respond to approval
Core: records the decision; for a grant, re-evaluates and executes the captured call at most once
Core -> Client: when the Thread is idle, a new Turn with trigger approval-resolution and item.created approval-decision
Core -> Worker: that Turn delivers the decision and the execution outcome
```

A user-input request follows the same flow with `user-input-request`, an answer command, and a delivering Turn whose trigger is `user-input`.

Approval decisions must be auditable.

- A communication projection MUST deliver each request Item through the Item stream of the Turn that raised it, and each decision or answer Item through the Item stream of its publication Turn: the first Turn that freezes it for delivery, or the Core-local Turn that closes it out. (`A-COM-31`; tier 2; enforced by: review)

A waiting Turn projects publicly as `running`. That a client infers no public pause status from a request is A-PRT-79 in [Protocol](protocol.md#pending-request-semantics).

## Artifact Communication Flow

Artifacts are item-backed durable outputs defined in `docs/core/protocol.md`.

Conceptual flow:

```text
Agent/Core produces artifact
Core records artifact event item
Core materializes artifact record
Client reads artifact list or artifact detail when needed
```

Artifacts may be transferred or stored through a separate artifact plane, but the product-visible event remains item-backed.

## Error Handling

HTTP-style commands, streaming transports, agent control streams, and bridge calls should normalize user-visible failures into the protocol error shape.

Stream errors do not necessarily terminate a turn. The turn is terminal only when a terminal turn event or read-model state says so.

Error payloads must not leak secrets, provider-native sensitive payloads, raw credentials, or sandbox internals.

## Core To Agent Planes

Core-to-agent communication is split into four planes:

```text
Control    - small streaming control messages, turn events, approvals, interrupts
Workspace  - user files, source trees, data inputs, attachments
Artifact   - generated outputs, reports, diffs, bundles, assets
Capability - LLM, MCP, vault, knowledge base, external APIs, network proxy
```

These planes have different owners, authorization scopes, payload bounds, ordering needs, retry rules, and failure semantics.

- The control, workspace, artifact, and capability planes MUST remain logically distinct in every deployment shape, also when they share one connection, process, transport session, network path, host, container network, or tunnel. Two or more planes MAY share these when the projection keeps their differences and prevents traffic from being interpreted under another plane's authority. (`A-COM-32`; tier 1; enforced by: review)
- Sharing MUST NOT create a shared token, permission scope, payload limit, ordering, retry rule, failure meaning, or protocol owner. (`A-COM-33`; tier 1; enforced by: review)

The adapter chooses a transport binding for each plane based on the owning `AgentManifest` defined by `docs/core/agent-supply.md`, deployment mode, runtime capability, and workspace policy.

## Agent Communication Directions

Communication with agents has three directions, each with one standard interface:
- **Downward, NanoCore to worker.** NanoCore controls a worker through the worker-control contract: it opens, inspects, and closes a Harness handle, starts and interrupts a Turn, and drains the Harness. The Harness inside the Sandbox maps those operations onto the runtime's own native interface. ACP is used only where a runtime's native interface is ACP. NanoCore controls agents; it is not an agent harness.
- **Upward, worker to NanoCore.** A worker reaches Core operations and NanoCore-managed integrated external systems as MCP tools that NanoCore serves through its gateway and that the runtime loads as MCP servers. A runtime that cannot speak MCP is not supported. A worker's approval and user-input requests use the same path, and the tool returns a pending result at once. Model inference keeps its own governed inference route, and worker-control traffic keeps the worker-control contract; neither becomes an MCP tool.
- **Between workers.** Workers never communicate directly, and no worker holds a control edge to another. Delegated work is a tree whose control edges, such as dispatch, answer, and cancel, run only between a parent and its child through Core. A worker may read, and only read, a bounded, product-safe projection of Core's records about the other participants in its own Sandbox, through NanoCore-served tools. The projection never exposes native handle identity or native runtime state, co-residency neither widens it nor changes shared-Sandbox admission, and the read creates no control edge.

- Workers MUST NOT communicate with each other directly. A control edge between Workers MUST exist only as an edge between a parent and its child through Core. (`A-COM-34`; tier 1; enforced by: review)
- A Worker's upward access to Core operations and to integrated external systems that NanoCore manages MUST use MCP that NanoCore serves through the gateway. Inference and worker-control traffic keep their own interfaces and owners. (`A-COM-35`; tier 1; enforced by: review)
- The Tools that a Worker sees MUST change only at a Turn boundary, never inside a Turn. (`A-COM-36`; tier 1; enforced by: review)

Inside the Sandbox, the worker's own configuration and tools, including MCP servers configured there, are the worker's. These directions govern only traffic that crosses the Sandbox boundary; storage and network containment still apply there. External routing follows [Sandbox](sandbox.md). [Mediation](mediation.md#routing) owns the managed-supply route and the REST exception. This exception creates no upward route or NanoCore-managed MCP supply route.

- The selection of a transport MUST preserve the contracts of the managed-supply route and of the REST exception. (`A-COM-37`; tier 1; enforced by: review)

## Control Plane

The control plane starts Workers, starts turns, interrupts turns, receives agent events, and tracks lifecycle state.

Governed workers use one authenticated end-to-end worker-control contract.

- A transport intermediary MAY carry the worker-control contract over a shared connection. It MUST preserve the identity, ordering, correlation, replay, and failure semantics of worker control, and it MUST NOT create an alternative contract or authority for it. (`A-COM-38`; tier 1; enforced by: review)
- An adapter MAY project worker control into a governed runtime-native structured interface. Mechanisms for deployment, lifecycle, capability, and diagnostics MUST NOT replace or reinterpret the worker-control contract. (`A-COM-39`; tier 1; enforced by: review)

Screen scraping and keystroke-only adapters are not the default communication model because they cannot reliably preserve approvals, interrupts, item boundaries, and lifecycle events.

## Workspace Plane

The workspace plane moves or exposes source files, data files, attachments, and other agent inputs.

Workspace data should not travel through the control stream.

Workspace ingress should be coordinated at turn boundaries or session setup boundaries.

## Artifact Plane

The artifact plane moves generated outputs back to Core and the app.

Artifact bytes should not travel through the control stream unless they are intentionally small inline previews.

Artifact egress should produce item-backed artifact events in the product protocol.

## Capability Plane

The capability plane lets agents access LLM providers, MCP servers, external APIs, vault-mediated credentials, knowledge bases, and network proxy services.

Agents should use standard local interfaces where possible, such as OpenAI-compatible endpoints, MCP endpoints, HTTP proxy endpoints, or KB endpoints.

Vault credentials should be injected outside the agent's prompt context and should not become visible to agent memory, files, manifests, or item payloads.

Capability calls should carry audit metadata such as Worker launch ID, workspace ID, thread ID, turn ID, and request ID where practical.

Detailed gateway semantics belong to `docs/core/mediation.md`.

## Capability Mediation Boundary

[Mediation](mediation.md#capability-mediation-boundary) owns the Capability Mediation Boundary, its responsibilities, its non-responsibilities, and its shared-carriage authority boundary. Communication carries its transport binding.

## Deployment Projections

The same communication planes can map to different deployment modes.

Deployment chooses transports; `docs/core/architecture.md` owns the invariant that deployment does not change Core semantics. The communication consequence is that the four planes stay distinct in every mode. Sharing infrastructure is a transport decision; merging planes is a semantic change and is not one.

A capability route exists only where the launch package of the Worker names it. Transport infrastructure of a remote deployment may carry worker control. It does not become a second control protocol or an owner of product state.

## Transport Independence

The agent process should be as deployment-mode agnostic as practical.

Whether Core is server-side, desktop-embedded, local, or remote should be absorbed by adapter and bridge layers.

## Audit

Communication should be auditable across planes.

An Audit record can answer which work caused a crossing, which Worker ran it, which resource or stored secret it used, which rule applied and what resulted.

Audit is a cross-cutting communication requirement, not a separate transport.

## Invariants

Every rule of this document stands in the section about its subject. [Architecture](architecture.md) owns the invariant that a transport or a deployment mode does not change Core semantics, and [Mediation](mediation.md#invariants) owns the responsibility for capability mediation.
