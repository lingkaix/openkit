---
status: Accepted
---
# Communication Model

This document defines OpenKit core communication semantics.

This document owns how clients, channels, Core, agent adapters, agent runtimes, and capability services exchange commands, events, files, artifacts, and capability traffic.

This document owns communication layers, transport projections, communication planes, mediation boundaries, deployment-specific communication mapping, and transport independence.

This document does not own stable protocol records, event envelope shape, event families, the semantics of individual typed commands, lifecycle states, abstract stream replay or terminal-proof semantics, command idempotency semantics, error shape, complete HTTP endpoint lists, app read models, database tables, provider-native payloads, or agent runtime private schemas. It does own the interaction classification that distinguishes conversation, observation, and command before transport projects an owning operation, plus the concrete HTTP and SSE projection of replay semantics.

Normative protocol semantics live in `docs/core/protocol.md`. This document may reference those semantics, but it must only define how they move across participants, planes, transports, and deployment shapes.

## Communication Layers

OpenKit communication is split into two main layers:

```text
Client / Channel <-> Core
Core / Adapter   <-> Agent Runtime
```

`Client / Channel <-> Core` is product protocol communication. It carries Workspace, Thread, Turn, Item, Approval, Artifact, and product-safe runtime-availability events. It does not expose AgentSession identity or lifecycle to an ordinary client.

`Core / Adapter <-> Agent Runtime` is agent control communication. It initializes AgentSessions, starts turns, interrupts work, receives agent events, coordinates workspace and artifact movement, and brokers capabilities.

These layers may use different transports. They share the same core concepts, but they are not the same wire protocol.

## Transport Principles

Transport choices are projections of the protocol, not the protocol itself.

The core protocol MUST NOT depend on whether communication is in-process or crosses a governed local, remote, isolation, or authenticated service boundary.

The transport must preserve stable command semantics, event ordering, IDs, lifecycle states, and error shape.

## Principles

- Within OpenKit, the term `plane` is reserved for logical communication concerns and does not name an OpenKit-owned product, service, host, deployment target, authority, or failure domain. Core's named OpenKit communication planes are Control, Workspace, Artifact, and Capability; qualified external terminology and generic logical data-plane or communication-plane descriptions remain permitted.
- Transport choices are projections of protocol semantics, not protocol semantics themselves.
- Communication should preserve ordering, terminal proof, request correlation, idempotency, and redaction across transports.
- Client/Core communication and Core/agent communication may use different transports, but they share the same core concepts.
- Core-to-agent work MUST preserve separate control, workspace, artifact, and capability semantics even when multiple planes share one physical connection, process, or transport session.
- Runtime mediation components are communication substrate, not business-logic owners.

## Client To Core Projection

The default UI-to-Core projection is:

- HTTP for reads, writes, and commands.
- SSE for ordered live event streaming.

HTTP and SSE are preferred for browser, desktop, embedded local server, and simple remote server scenarios because they are easy to debug, proxy, log, and validate.

NanoCore projects this Client/Core surface through its App HTTP/1.1 listener. The separate NanoHost rendezvous listener accepts only its private native HTTP/2 carriage; it is not a Client/Core endpoint. The App listener rejects that private carriage, and the NanoHost listener rejects App API, Gateway, diagnostics, authentication, and SSE requests. A deployment frontend may proxy the App listener but MUST NOT proxy or synthesize the NanoHost physical connection.

Other client transports MAY be supported as governed projections if they preserve the same command and event semantics.

## Capability Discovery Projection

A client begins by discovering Core capabilities before enabling transport or UI affordances that depend on optional protocol support.

Conceptual flow:

```text
Client -> Core: discover capabilities
Core -> Client: protocolVersion, capabilities, event families, interactive features
```

The capability discovery command, capability flags, response shape, and protocol-version semantics are defined in `docs/core/protocol.md`.

Communication owns when and where discovery is performed, not the fields returned by discovery.

For HTTP/SSE projections, clients SHOULD perform discovery before opening long-lived streams or showing controls for approvals, interrupts, artifacts, knowledge editing, or question/elicitation flows.

The exact endpoint shape belongs to app or transport documentation.

## Workspace And Thread Flow

A client selects or creates a workspace before starting work.

Conceptual flow:

```text
Client -> Core: list or create workspaces
Client -> Core: read workspace
Client -> Core: read workspace resources
Client -> Core: list, create, read, or re-enter threads
```

In this flow, Threads, Turns, Items, Artifacts, Knowledge records, and AgentSessions belong to the selected Workspace.

Thread selection brings the user or channel into a durable work container. It does not imply that an AgentSession already exists.

## Common Channel Contract

Discord is the first external team channel under the [2026-10-15 ruling](legacy:docs/decisions/20261015-discord_first_and_desktop_deferred.md). Channel accounts bind to current Core actors; channel membership alone grants no Workspace access or authority. Inbound deduplication and exact command/request identity preserve the existing Core replay boundary. Outbound delivery is a projection of Core outcomes, never a second workflow or proof that a recipient read or accepted a result.

The [communication owner](storage.md#server-storage-owners) is authoritative for bindings, challenges, disclosures, attention, and delivery attempts. A pairing transaction consumes the challenge, enforces active account and user uniqueness per channel, advances the binding revision, and appends an immutable local Audit fact. Unbind revokes the binding and outstanding challenges with its local fact. Serialize pairing with event-time role observation. Serialize unbind with the final claim that permits a channel effect.

At the effect boundary, recheck current User authority and the binding revision. For an effect requiring disclosure, also recheck its digest and expiry. For a Pending decision, match the exact current request. Deduplicate authenticated inbound events across principals under the original occurrence. Restart inspects the original reservation, origin evidence, and settlement. If the owner is unavailable or restore leaves its currentness unproved, refuse channel effects. Keep kernel sign-in and token revocation independent. Retain Discord data through disable and repair until administrator deletion or opted-in expiry. Expired challenges and disclosures confer no authority.

A Reports guild mention and a direct interaction have separate replay identities. A guild mention receipt binds guild, channel, message and the digest of exact sender, content and route. It keeps the first admitted principal and revision evidence, not the raw sender identifier. New reservations also keep `questionDigest` (SHA-256 of exact UTF-8 question bytes) and `postedAt` (lossless Discord instant). Published Turn preparation must match both against the committed origin receipt; legacy receipts without either field do not authorize preparation. Look up the original receipt before applying the five-minute cutoff to an unseen event. A changed replay conflicts; an incomplete dispatch remains unknown across restart. Only a durably acknowledged new reservation can start work.

Direct decisions are limited to Pending Request kinds explicitly admitted by the common channel contract, with current responsible-user, source/audience, exact-request, and stale/duplicate checks. An unlisted kind links back to its authorized App decision surface. Email initially sends attention/digest links. Slack, Signal, and broader Email interaction remain separately admitted later work; success on Discord cannot close those outcomes. The channel owner must retain definite failure versus delivery-unknown and current-authority behavior across retry, restart, and account revocation. No message is sent by accepting this scope.

The closed Pending Request requester set includes `automation`. A later Core-local Turn publishes its outcomes without executing an agent, as [Protocol](protocol.md#pending-request-semantics) requires.

## Notification Boundary

An attention event identifies a current Core request and its responsible recipient, or a durable security notice and its recipient. A security notice remains eligible while outstanding, independently of its request state. Only that recipient's recorded answer acknowledges it; another actor's answer or withdrawal MUST NOT end it. It carries no new approval, answer, grant or execution authority. Request answer authority remains unchanged, and the request owner remains authoritative for request outcomes ([Security](security.md), [Security Program Rulings](legacy:docs/decisions/20261109-security_program_rulings.md)).

A delivery attempt records an external transport observation. A definite rejection before sending differs from an unknown send result. An unknown result MUST NOT imply a Core outcome or permit an automatic duplicate send. Restart preserves uncertainty when an attempt lacks a definite result. An explicit retry after a proved no-send failure requires current account binding, actor authority, source access, and destination audience checks.

Attention follows publication at the work owner. Deduplicate attention by original occurrence and recipient. Commit a delivery claim before contacting the transport. An interrupted send remains unknown until exact evidence establishes its outcome. For security notices, commit the assessment, event-time recipient identities, outbox and cursor compare-and-set together. After acknowledgement of the original Workspace Turn or Pending Request, enqueue by occurrence and recipient. Compare-and-set the outbox to raised with that receipt. Raised proves enqueue only. Serialize disable with containment admission and recheck live delegation and generation before automatic action. For a security notice, stop completion requires the recipient's acknowledgement or authorized closure.

Channel binding proves control of the external account and associates it with one current Core actor. Binding does not retain the actor's credential privileges. Revocation prevents later responses and sends. A channel MUST authenticate its external input before using account identity or event identity.

The existing inbound receipt owns trusted capture origin. External actor identity comes only from authenticated channel input. A native response records the current admitted Core actor and exact source references before dispatch. That responder remains distinct from the requester, responsible user and trigger actor. Origin retention failure prevents dispatch. Duplicate input, restart and rebinding preserve recorded origin; missing historical facts stay unknown. Origin facts confer no authority and prove no decision or execution outcome.

The common channel response boundary admits only exact typed Pending Request responses. A direct approval requires complete effect disclosure and exact disclosure identity. A non-secret answer requires the exact current question identity. Unknown, stale, unauthorized, or unsupported responses MUST leave the request's existing outcome truthful. Channel receipt, delivery, or acknowledgement never proves a request decision.

## Turn Communication Flow

A turn is the active execution unit inside a thread. Stable turn semantics and lifecycle states are defined in `docs/core/protocol.md`.

Conceptual start flow:

```text
Client -> Core: start turn with input and requestId
Core -> Client: turn accepted
Client -> Core: subscribe to turn event stream
Core -> Client: ordered events until terminal turn event
```

Communication projections MUST preserve the protocol distinction between command acceptance and terminal turn proof.

Interrupt and cancellation commands may be accepted before the turn is terminal. Clients should treat the turn as terminal only after a terminal turn event or equivalent read-model state appears.

## Interaction Semantics

Every accepted user interaction MUST be projected as exactly one of three semantic classes before it can affect product or external state:

- `conversation` produces advice, explanation, drafting, or clarification and has no work-state or external effect by itself.
- `observation` reads actor-authorized durable state or source observations and has no mutation authority.
- `command` invokes an exact typed operation with an authenticated actor, exact target, expected effect, current authorization, current-state preconditions, request and causation identity, required decision strength, delivery rule, and authoritative outcome.

These classes describe the interaction boundary, not three durable entities or three new lifecycle machines. The typed command's owner remains the unique authority for its operation, resource lifecycle, idempotency, conflict handling, delivery, and result. A channel, client, Assistant, model, or parser may propose the class and exact command, but it cannot create command authority from natural language.

### Classification Lifecycle

Classification is created for one accepted input and terminates when that input produces conversation output, an observation result, a typed command preview or outcome, or a bounded clarification. It is not updated in place after an effect begins. A materially changed request, clarified answer, replacement target, or retry is classified again against current state and retains causation to the earlier interaction where applicable.

Conversation and observation terminate without mutation. A command proposal terminates without effect when the user rejects it, the required decision is absent, or its owner refuses it. An accepted command follows its owning lifecycle and MUST NOT be reported as applied, completed, or recovered until that owner returns the corresponding authoritative outcome.

Progress questions MUST use observation rather than injecting a message into active work. Conversation may recommend a command but MUST NOT imply that the recommendation changed state. Ambiguous consequential language MUST produce a preview or clarification rather than a guessed mutation.

### Conflict, Failure, And Recovery

Missing actor, target, effect, authorization, current-state precondition, request identity, confirmation, delivery contract, or owning command prevents command acceptance. A stale, incompatible, terminal, busy, conflicted, rejected, failed, interrupted, or unknown result is preserved exactly; a client or model MUST NOT retarget the command, infer application, or translate it into success.

Transport loss after command submission is not evidence that no effect occurred. Retry uses the same request identity when seeking exact replay and a new request identity only when the user requests a genuinely new attempt under the owning command contract. Restart reconstructs classification context from durable Items, current resource state, and accepted command lineage rather than channel memory or provider memory.

Contradictory human intent is not a communication arbitration problem. The authenticated human who supplied the accepted input is the actor of its Item or command, and that actor plus request lineage MUST be preserved through every projection. NanoCore serializes accepted transitions and applies authorization, stale-state, safe-point, revision, and effect rules, but it does not decide which human is socially correct, distinguish disagreement from a change of mind, or introduce consensus, priority, or veto semantics.

### Observable Acceptance

- Asking for an explanation or status MUST NOT change a Plan, priority, Worker context, scheduler state, resource lifecycle, or external system.
- A consequential natural-language request MUST expose its exact target and effect through the decision form required by `docs/core/policy.md` before admission.
- Every accepted command MUST preserve actor and request lineage and expose the owning accepted, queued, delivered, applied, rejected, stale, conflicted, failed, interrupted, unknown, or otherwise typed outcome without client inference.
- Reconnect, retry, and channel replacement MUST reconstruct from durable owners and MUST NOT duplicate an effect or rely on hidden channel or provider state.

## Active-Turn Input Projection

Communication does not define a generic active-turn input route or safe-point policy. A transport may carry input to an active Turn only through an active-work delivery contract defined by an accepted owning specification. A response to a pending approval or user-input request is not active-Turn input: it addresses the request, and its outcome reaches the requesting agent on a later Turn, as defined in `docs/core/protocol.md`.

The transport MUST preserve the contract's target identifiers, request correlation, result, and typed failure. Clients, channel adapters, and transport bridges MUST NOT infer queueing, application, follow-up creation, or safe points.

## Item Streaming Projection

The item lifecycle, item types, delta kinds, and validation rules are defined in `docs/core/protocol.md`.

Communication owns how item events are delivered over live streams and how stream clients reconcile live state with durable reads.

Transport projections MUST preserve item event order within the relevant stream scope.

Transport projections SHOULD carry high-frequency item deltas without forcing large workspace files, media, or artifacts through the control stream.

Clients should reconcile optimistic streaming state with the authoritative completed item payload defined by the protocol.

## Event Envelope Projection

All live events use the core event envelope defined in `docs/core/protocol.md`.

The envelope is required across transport projections.

Raw heterogeneous streaming payloads are not part of the core communication model.

Strict protocol schemas remain the conformance source of truth. Browser and SDK live-stream parsers MAY use a forward-compatible envelope parser that accepts unknown event names or unknown event payloads as bounded inspectable data so additive stream extensions do not crash the client.

## Command Reliability Projection

Transport projections MUST preserve command idempotency semantics from `docs/core/protocol.md`.

Communication owns retry placement and transport failure handling, not the idempotency ledger definition.

If an HTTP request, SSE reconnect, bridge retry, agent retry, or client retry repeats the same command with the same `requestId`, Core must not create duplicate turns, items, approvals, artifacts, knowledge records, or AgentSessions.

Transport-specific retry behavior is allowed only when the semantic command result remains idempotent.

## Acknowledged Command Delivery

A delivery protocol that advances dispatch state when a receiver polls MUST require receiver evidence before treating the command as delivered. A successful local write to a connection is not that evidence. A correlated acknowledgement or result can establish receipt; receipt alone does not establish completion of the commanded effect.

`Proven Non-Receipt` is validated evidence, under the owning delivery contract, that the exact receiver execution has not accepted the command for execution and that an earlier delivery cannot still start it. A timeout, lost acknowledgement, stale observation or restarted receiver is not such proof.

Under that proof, the delivery owner MAY redeliver the identical command with the same identity while its execution authority and deadline remain valid. Redelivery MUST NOT permit duplicate execution. Without the required proof or an established result, the owner MUST report unknown within its delivery bound and preserve the owning cleanup fence. This rule does not change [Protocol](protocol.md) command deduplication or replay of an existing receipt or result.

## Ordering Projection

A live event stream must define an ordering scope. The protocol owns the ordering guarantees for protocol streams.

For a turn-scoped stream:

- `sequence` is monotonic within the stream
- events are emitted in causal order
- duplicate or stale events can be ignored by sequence
- only the canonical exact-owner terminal-affiliated envelope defined by Core Protocol Stream Cursor And Replay is terminal proof for that turn stream

Clients should close a turn stream only after receiving that canonical exact-owner terminal-affiliated envelope or after a reconnect/replay path confirms the same terminal state.

Status-aware HTTP replay MAY return `204 No Content` only when the reconnect cursor is already at or beyond a retained canonical exact-owner terminal-affiliated envelope. In the HTTP/SSE projection, that status is the only silent terminal replay signal. Opaque SSE close events, transport errors, or EventSource error callbacks are not terminal proof unless the client has already observed that canonical envelope.

Clients that cannot observe HTTP status MUST rely on the canonical exact-owner terminal-affiliated envelope or a surfaced stream failure. A status-aware replay client may also rely on the explicit HTTP response above. A protocol-validation failure closes the active transport and makes that subscription hard-incompatible: it exposes no private recovery cursor, performs no automatic recovery, and adds no public recovery shape. Later subscriptions follow [Protocol](protocol.md#stream-cursor-and-replay); transport reconnection MUST NOT invent or advance the caller-owned `since` value.

## Stream Cursor Projection

Streams have separate cursor scopes by stream kind.

| Stream kind | Stable cursor | Status |
| --- | --- | --- |
| Workspace stream | `(workspaceId, sequence)` | Conceptual cursor scope |
| Thread stream | `(workspaceId, threadId, sequence)` | Conceptual cursor scope |
| Turn stream | `(workspaceId, threadId, turnId, sequence)` | Conceptual cursor scope |
| Internal or operator AgentSession stream | `(workspaceId, agentSessionId, sequence)` | Conceptual cursor scope; never ordinary App API discovery or navigation |

Concrete live stream availability belongs in protocol and communication specs.

The protocol owns sequence semantics, abstract replay semantics, cursor-expired errors, and terminal-proof rules. Communication owns only their transport projection, including the HTTP `204 No Content` confirmation and the rule that an opaque SSE close is not proof.

Transport projections SHOULD expose replay as a `since` cursor or equivalent field when retained events are available.

Compaction MUST NOT change the meaning of already emitted item IDs, turn IDs, or completed item payloads.

Compaction MAY replace fine-grained deltas with a completed item snapshot when the resulting item state is equivalent for replay.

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

Communication projections MUST deliver each request Item through the item stream of the Turn that raised it, and each decision or answer Item through the item stream of its publication Turn: the first Turn that freezes it for delivery, or the Core-local Turn that closes it out. A client MUST NOT infer from a request that its raising Turn is paused.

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

These planes have different owners, authorization scopes, payload bounds, ordering needs, retry rules, and failure semantics. They MUST remain logically distinct, but two or more planes MAY share one physical connection, process, or transport session when the projection preserves those differences and prevents traffic from being interpreted under another plane's authority.

The adapter chooses a transport projection for each plane based on the owning `AgentManifest` defined by `docs/core/agent-supply.md`, deployment mode, runtime capability, and workspace policy. One projection MAY carry multiple planes, but shared carriage MUST NOT create a shared token, permission scope, payload limit, retry rule, failure meaning, or protocol owner.

## Agent Communication Directions

Communication with agents has three directions, each with one standard interface:
- **Downward, NanoCore to worker.** NanoCore controls a worker through the worker-control contract: it opens, inspects, and closes an AgentSession, starts and interrupts a Turn, and drains the Harness. The Harness inside the Sandbox maps those operations onto the runtime's own native interface. ACP is used only where a runtime's native interface is ACP. NanoCore controls agents; it is not an agent harness.
- **Upward, worker to NanoCore.** A worker reaches Core operations and NanoCore-managed integrated external systems as MCP tools that NanoCore serves through its gateway and that the runtime loads as MCP servers. A runtime that cannot speak MCP is not supported. A worker's approval and user-input requests use the same path, and the tool returns a pending result at once. Model inference keeps its own governed inference route, and worker-control traffic keeps the worker-control contract; neither becomes an MCP tool.
- **Between workers.** Workers never communicate directly, and no worker holds a control edge to another. Delegated work is a tree whose control edges, such as dispatch, answer, and cancel, run only between a parent and its child through Core. A worker may read, and only read, a bounded, product-safe projection of Core's records about the other AgentSessions in its own Sandbox, through NanoCore-served tools. The projection never exposes AgentSession identity or native runtime state, co-residency neither widens it nor changes shared-Sandbox admission, and the read creates no control edge. Same-Sandbox relatedness is an interim boundary, replaced when relatedness must cross Sandboxes or depend on permissions.

The tool surface a worker sees changes only at a Turn boundary, never inside a Turn.

Inside the Sandbox, the worker's own configuration and tools, including MCP servers configured there, are the worker's. These directions govern only traffic that crosses the Sandbox boundary; storage and network containment still apply there. External routing follows [Sandbox](sandbox.md). [Mediation](mediation.md#routing) owns the managed-supply route and REST exception; transport selection MUST preserve those route contracts. This exception creates no upward route or NanoCore-managed MCP supply route.

## Control Plane

The control plane starts AgentSessions, starts turns, interrupts turns, receives agent events, and tracks lifecycle state.

Governed workers use one authenticated end-to-end worker-control contract. A transport intermediary MAY carry that contract over a shared connection, but it MUST preserve the worker-control identity, ordering, correlation, replay, and failure semantics and MUST NOT create an alternative worker-control contract or authority.

An adapter MAY project worker control into a governed runtime-native structured interface. Deployment, lifecycle, capability, and diagnostic mechanisms MUST NOT replace or reinterpret the worker-control contract.

Screen scraping and keystroke-only adapters are not the default communication model because they cannot reliably preserve approvals, interrupts, item boundaries, and lifecycle events.

## Workspace Plane

The workspace plane moves or exposes source files, data files, attachments, and other agent inputs.

Workspace data should not travel through the control stream.

Deployment-specific strategies may include:

- direct filesystem access
- bind mount
- rsync
- object store
- remote workspace service

Workspace ingress should be coordinated at turn boundaries or session setup boundaries.

## Artifact Plane

The artifact plane moves generated outputs back to Core and the app.

Artifact bytes should not travel through the control stream unless they are intentionally small inline previews.

Deployment-specific strategies may include:

- direct filesystem access
- bind mount
- rsync back
- object store
- artifact pointer stream

Artifact egress should produce item-backed artifact events in the product protocol.

## Capability Plane

The capability plane lets agents access LLM providers, MCP servers, external APIs, vault-mediated credentials, knowledge bases, and network proxy services.

Agents should use standard local interfaces where possible, such as OpenAI-compatible endpoints, MCP endpoints, HTTP proxy endpoints, or KB endpoints.

Vault credentials should be injected outside the agent's prompt context and should not become visible to agent memory, files, manifests, or item payloads.

Capability calls should carry audit metadata such as AgentSession ID, workspace ID, thread ID, turn ID, and request ID where practical.

Detailed gateway semantics belong to `docs/core/mediation.md`.

## Capability Mediation Boundary

[Mediation](mediation.md#capability-mediation-boundary) owns the Capability Mediation Boundary, its responsibilities, its non-responsibilities, and its shared-carriage authority boundary. Communication carries its transport projection.

## Deployment Projections

The same communication planes can map to different deployment modes.

Deployment chooses transports; `docs/core/architecture.md` owns the invariant that deployment does not change Core semantics. The communication consequence is that the control, workspace, artifact, and capability planes MUST stay distinct in every mode even when they share one physical network path, one host, one container network, or one tunnel. Sharing infrastructure is a transport decision; merging planes is a semantic change and is not one.

### Local Container

In local-container mode, the agent runs in a container on the same machine as Core.

Typical mapping:

- Control: authenticated end-to-end worker control over the deployment-selected projection.
- Workspace: bind mount.
- Artifact: bind mount.
- Capability: disabled unless the Agent Environment Package explicitly projects a governed gateway route.

### Remote Agent

In remote-agent mode, the agent runs in a different controlled environment.

Typical mapping:

- Control: authenticated end-to-end worker control over the deployment-selected projection.
- Workspace: remote bind mount, rsync, object store, or workspace service.
- Artifact: remote bind mount, rsync back, object store, or artifact pointers.
- Capability: disabled unless the Agent Environment Package explicitly projects a governed gateway route.

Remote placement may use deployment-managed transport infrastructure to carry worker control. That infrastructure does not become a second control protocol or product-state owner.

## Transport Independence

The agent process should be as deployment-mode agnostic as practical.

A well-adapted agent should see stable local conventions such as:

- a workspace directory
- model or LLM endpoint environment variables
- MCP endpoint configuration
- proxy endpoint configuration
- structured control input and output

Whether Core is server-side, desktop-embedded, local, or remote should be absorbed by adapter and bridge layers.

## Audit

Communication should be auditable across planes.

Audit records should be able to answer:

- which workspace initiated the action
- which thread and turn caused it
- which AgentSession executed it
- which capability or external resource was used
- whether a vault reference was used
- which transformer or policy path applied
- which artifact or item resulted

Audit is a cross-cutting communication requirement, not a separate transport.

## Invariants

- Communication transports MUST preserve stable command semantics, event ordering, IDs, lifecycle states, error shape, and redaction requirements.
- Raw heterogeneous streaming payloads MUST NOT replace the core event envelope for live product events.
- Client and channel adapters MUST NOT infer active-turn delivery outcomes beyond the accepted active-work delivery result returned by Core, and MUST NOT infer a paused Turn from a pending request.
- Workers MUST NOT communicate with each other directly; a control edge between workers exists only as a parent-child edge through Core.
- A worker's upward access to Core operations and NanoCore-managed integrated external systems MUST use NanoCore-served MCP through the gateway, and its visible tool surface MUST change only at a Turn boundary. Inference and worker-control traffic keep their own interfaces and owners.
- Workspace bytes and artifact bytes SHOULD NOT travel through the control stream except for intentionally small inline previews.
- [Mediation](mediation.md#invariants) owns the capability mediation responsibility invariant; Communication carries its transport projection.
- Transport and deployment-mode choices MUST preserve the deployment-semantic invariant owned by `docs/core/architecture.md`.
- Control, workspace, artifact, and capability planes MUST remain distinct in every deployment shape, including shapes where they share physical network infrastructure.
- Sharing one connection, process, or transport session MUST NOT merge plane tokens, permission scopes, payload limits, ordering, retry rules, failure semantics, or protocol ownership.

## Related Docs

- `docs/core/core-concepts.md`
- `docs/core/protocol.md`
- `docs/core/runtime-model.md`
- `docs/core/storage.md`
- `docs/core/agent-supply.md`
- `docs/core/mediation.md`
- `docs/core/vault.md`
- `docs/core/evidence.md`
- `docs/app-api.md`
