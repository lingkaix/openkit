---
status: Accepted
---
# Core Protocol

This document defines stable OpenKit core protocol semantics.

This document owns the product-independent protocol model shared by app clients, embedded Core, Core servers, bridge services, agent adapters, local agents, remote agents, and future agent-to-agent transports.

This document owns the shared entity-identifier grammar and generation principles, stable protocol records, command semantics, event families, event envelopes, lifecycle states, stream replay semantics, command idempotency semantics, error shape, protocol versioning, and schema evolution rules.

This document does not own communication topology, transport selection, runtime mediation behavior, app-specific read models, UI convenience endpoints, storage tables, agent-runtime wire formats, provider-native payloads, or complete schema field lists.

## Purpose

The core protocol exists to represent and manage agent work regardless of which parties communicate over it.

It must support:

- explicit protocol version negotiation
- workspace lifecycle
- thread lifecycle
- turn lifecycle
- item streaming
- pending approval and user-input requests, their decisions, and their delivery
- artifact events and artifact references
- Agent definitions and immutable Worker launch evidence
- cancellation and interruption
- resume where supported
- readable errors
- ordered event streams
- additive schema evolution

The protocol is not a raw agent-runtime protocol. ACP, A2A, MCP, Codex app-server JSON-RPC, provider SDK payloads, shell internals, and adapter-native launch payloads are outside this protocol unless intentionally projected into stable OpenKit concepts.

## Principles

- Protocol records should represent product-independent Core semantics, not transport choices or runtime-native payloads.
- Protocol messages that cross process, transport, storage replay, or package boundaries must carry enough version and ID information to be validated and replayed.
- Commands are semantic operations; endpoints, SDK names, and transport mechanics are projections.
- Live events should use one explicit envelope so clients can reason about ordering, replay, request correlation, and terminal proof.
- Strict current schemas are preferred; removed old wire shapes should fail clearly instead of being silently accepted. Strictness toward live wire shapes does not permit abandoning retained records, which follow Retained Data Continuity in `docs/core/contract-evolution.md`.

## Primary Model

`docs/core/core-concepts.md` owns the `Workspace -> Thread -> Turn -> Item[]` hierarchy and the canonical definitions of those records. Protocol projects that model into commands, events, lifecycle states, replay, and error semantics without redefining it.

## Agent Control Model

Worker evidence and requests use `launchId` as the immutable launch ID. Public Turn records omit this field. Worker inventory reports participant state and Turn occupancy. A Thread report supplies no live execution authority.

[Runtime](runtime-model.md#worker-continuity) owns the relationship between an Agent, a Worker run, a participant and Thread continuity.

## Protocol Boundary

The protocol should own:

- stable object names and IDs
- lifecycle states
- command semantics
- event families
- event envelopes
- error shape
- cancellation and interruption semantics
- resume semantics where supported
- ordering guarantees
- stream replay semantics
- command idempotency semantics
- compatibility rules

The protocol should not own:

- communication topology
- transport selection
- runtime mediation behavior
- app-only dashboards and sidebar read models
- database table layouts
- filesystem layouts
- runtime adapter private APIs
- provider-native model payloads
- secret values
- raw tool payloads unless intentionally surfaced as product-visible items
- local process handles or container handles

## Core Records

The first stable protocol family should define records for:

- `Workspace`
- `Thread`
- `Turn`
- `Item`
- `Artifact`
- `ApprovalRequest`
- `Agent`
- `KnowledgePage`
- `CapabilityCall`
- `UsageRecord`
- `AuditEvent`
- `ApiError`
- `EventEnvelope`
- `ServerEvent`

`docs/core/core-concepts.md` defines `TriggerSource` as a Turn sub-field and keeps `Channel` outside the current record family. Protocol owns the concrete trigger-source values, which Turn Semantics and Pending Request Semantics name, and the field shape; its schemas project them without introducing peer records.

Record schemas should be authored in the active machine-readable protocol schema package.

Skill and model references are protocol projections carried with workspace resources. Provider routing references stay deferred until the abstract product-visible model is settled. Runtime config details belong in agent setup and server config specs, not protocol records.

## Protocol Version

Protocol messages that cross a process, transport, storage replay, or package boundary MUST carry `protocolVersion`.

`protocolVersion` is a semver string for the OpenKit core protocol, not an application release version.

Accepted protocol specs may define breaking schema changes. A breaking change to a record family that OpenKit persists also keeps its retained records usable under Retained Data Continuity in `docs/core/contract-evolution.md`. Core protocol docs define the versioning rules, while concrete version deltas belong in specs and schema package change records.

Required version surfaces:

- capability discovery responses
- command request envelopes
- command response envelopes
- event envelopes
- API error records
- conformance fixtures

Readers MUST reject unsupported versions and missing required version fields.

Readers SHOULD preserve unknown optional fields for the same major version only when the target schema explicitly supports forward-compatible parsing.

Patch versions MUST NOT change schema semantics.

Minor versions MAY make breaking schema changes when an accepted spec records the decision. This openness is permanent, not limited to development before the first release.

## IDs

[Core Concepts](core-concepts.md#identifier-semantics) owns identifier opacity. Protocol owns the shared identifier grammar and generation principles; record owners retain allocation authority and lifecycle.

Independently allocated entity identifiers MUST use one shared UUIDv7 mechanism. Each covered kind MUST use its registered nonempty prefix, one underscore, and canonical lowercase UUID text in the 8-4-4-4-12 hexadecimal layout. Owner-declared derivations MUST use UUIDv5 in that same form and preserve their complete immutable distinguishing inputs, allocation triggers, retry, and recovery semantics. A fresh independent identifier MUST NOT replace a derived identity.

A boundary that names an entity kind MUST validate its registered prefix, UUID form, variant, and permitted versions before effects. Other consumers MUST preserve the whole identifier as opaque. UUID shape, version, timestamp, and lexical order MUST NOT supply authority, total event order, or proof of record existence. Event sequences, recorded timestamps, and explicit lineage keep those responsibilities.

Record owners MUST allocate an independent identity once and preserve it through updates, termination, replay, and restart. Exact retry follows the existing request and result owners. Allocation failure MUST stop creation before effects; missing, stale, conflicting, or unavailable authority follows the record owner's failure contract. Identifier handling adds no repair or deletion lifecycle.

External and runtime-native identifiers, content digests, credentials, temporary nonces, request IDs, composite keys, operation names, revisions, and authored selectors retain their owners. They MUST NOT become Core entity identity by inference. A derived value without a kind-named prefixed field remains opaque and owner-defined. Concrete registries, namespace constants, canonical derivation bytes, and cutover contracts belong to the accepted identifier and record contracts.

Core MUST assign IDs to its durable records under their owning contracts. Mutating-command callers MUST supply request identity. Core-created record and event timestamps MUST use RFC3339; event ordering MUST use sequence rather than timestamps.

### Scope-Qualified Object References

A reference to a scope-owned object MUST contain `(scope id, object id)`. The scope id denotes its logical owning collection, including the existing owner kind/key and object family needed to resolve it without guessing. Page references address the User Memory or Workspace/Server Knowledge notebook; a query-trace reference addresses the querying Thread/Turn's evidence. This is not a Retrieval Kernel eligibility partition, filesystem root, new scope registry or permission grant. The current Server comes from trusted query context. A future cross-server reference MUST add an explicit server identity before remote resolution; a local pair MUST NOT be resolved against a different ambient Server. An object revision and content digest are separate evidence, not replacements for its identity. A file reference retains its immutable source revision and original-byte digest separately from any delivered representation digest and range. A digest, preview, or continuation locator grants no access and proves no omitted-byte delivery.

`scopeId` is one exact path with no empty, `.` or `..` segment. Page collections use `page/user/<userId>/<knowledgeBaseId>`, `page/workspace/<workspaceId>/<knowledgeBaseId>`, or `page/server/<knowledgeBaseId>`. Raw-content collections use the same owner suffix after `raw/`. `skill/server` and `skill/workspace/<workspaceId>` address Skill catalogs. The remaining forms are `retrieval-trace/turn/<workspaceId>/<threadId>/<turnId>`, `retrieval-trace/thread/<workspaceId>/<threadId>`, `artifact/workspace/<workspaceId>`, `material/workspace/<workspaceId>`, and `input/turn/<workspaceId>/<threadId>/<turnId>`. Each inserted id MUST pass its kind's identifier-owner validator and contain no `/`. Retrieval MUST NOT define another UUID or prefix rule. Other scope forms, including a leading server pair and page scopes without a Knowledge Base ID, are invalid. Resolution uses the trusted current Server; a local reference fails against a different ambient Server. A Knowledge Base ID does not replace its owner scope or grant access.

`objectId` remains a separate field: a stable bundle-relative page path without `.md`, a raw-content path relative to that Knowledge Base's `raw/`, the existing `krt_` trace id, an existing Artifact/Material id, a Skill catalog entry id, or a canonical zero-based decimal input ordinal within its Turn. The default raw mount has no synthetic mount-name segment: `image.png` denotes `raw/image.png`. Additional mounts occupy declared `raw/<mount>/` subdirectories; mount admission belongs to Storage, not the reference parser. Object paths MUST be relative and contain no empty, `.` or `..` segment, backslash or control character. Page paths and Source identity remain with Knowledge; these references add no page UUID or scope registry. Revisions and original versus representation digests retain their owners.

Where a string is required, the sole textual form is `openkit:<scopeId>/<objectId>`, with each object-path segment encoded as UTF-8 RFC 3986 unreserved characters or uppercase percent escapes. `/` separates segments; it MUST NOT be hidden inside an encoded segment. Decode once, preserve Unicode without normalization, and reject malformed or noncanonical encoding. Reserved object characters, including `@`, are escaped. An optional final `@sha256:<64 lowercase hexadecimal characters>` pins the observed content digest. The pin is evidence separate from object identity and MUST match any separately supplied digest. A missing, changed or inaccessible object cannot resolve by substituting another object or ignoring its pin. Notebook Git revisions remain separate from this SHA-256 pin.

Models and retained content-reference fields MUST contain URIs, never temporary fetch URLs or credentials. Knowledge Markdown MAY use its owner-defined relative raw path as a local short form. NanoCore MUST recheck current authorization when resolving a URI; it grants no access. URL issuance and byte delivery remain with their owners. URI-only retention does not rewrite authored prose or remove external provenance URIs. The pre-stable reset boundary applies to this format cutover; add no converter, dual write or legacy reader.

Skill references use the existing catalog selector grammar `[a-z][a-z0-9]*(?:-[a-z0-9]+)*` for `objectId`. A Skill URI MUST include its exact `@sha256:<hex>` version pin; an unpinned current default, tag, publisher label or Workspace pin is not an exact version. The scope distinguishes the Server catalog from each Workspace catalog. Selection, availability and authorization remain with [Agent Supply](agent-supply.md); a URI grants none of them.

Knowledge Page selectors remain owner-defined stable bundle-relative paths, not independently allocated entity identifiers. Their qualified reference is a composite key excluded from UUID generation; no KnowledgePage prefix is added to the registered entity kinds. Page path validation, publication and forgotten-identity reservation remain with the Knowledge owner. A consumer MUST NOT infer authority from a reference or redirect it by title when its exact target is missing. Reading referenced content requires the reader's current access in addition to access to the containing record.

## Status Values

Lifecycle state fields should use closed enums.

Closed enums make UI behavior, storage indexes, and generated schemas stable.

Adding an enum value is a compatibility event and must be documented.

Closed families include lifecycle states and typed protocol choices:

- Workspace status: the owning Workspace lifecycle
- Thread archive status: an operational admission projection, not a lifecycle-contract state
- Turn status: the public projection of execution admission, progress, and terminal outcome
- Item status: the public type-specific projection of creation, streaming, and authoritative completion
- approval status: the pending decision and its resolution or termination
- reasoning effort, an ordered inference preference rather than authority
- item delta kind, the typed streaming-update family


## Thread Semantics

[Core Concepts](core-concepts.md#thread) owns Thread meaning, ownership, and cardinality. This section projects that model into protocol records and commands.

Thread, Turn, Item and CapabilityCall records use one schema family with required `owner: { kind: 'workspace', workspaceId } | { kind: 'server' }`. A top-level `workspaceId` is not a record ownership field. Missing owners, unknown owner kinds and incomplete or contradictory authority fail validation. A Turn and its Items MUST have the same owner. Server visibility applies exactly to Server Threads; private User audiences apply only within Workspace Threads.

Workspace-scoped operation parameters and transport addressing retain their Workspace selectors. Addressing supplies no owner authority. Workspace-only consumers MUST refuse Server-owned records before disclosure or effects. Cross-owner references preserve lineage only; they grant no Workspace membership.

This single retained owner shape admits no dual reader, converter or migration for the retired Workspace record shape. Storage locations and existing creation, update, termination, retry and recovery rules remain with their accepted owners.

Threads support create, list, get, update, resume, and archive semantics. Workspace deletion removes its Threads under the Workspace lifecycle; there is no standalone Thread-delete command.

Thread resume means re-entering an existing durable thread context so a client or channel can read history and submit new turns.

Thread resume reads the original reporting run and its T1 admission. A native conversation can resume only after validation of the exact report, package and attachment.

A client continues the Thread. Native placement may change between Turns.

## Turn Semantics

`docs/core/core-concepts.md` owns the `Turn` definition. `lifecycle-contract.json` owns the durable Turn lifecycle, and Core Workspace Runtime owns its transitions. This section projects that lifecycle into protocol commands, gates, streams, and public statuses.

A Worker Turn can wait in the queue without a participant. T1 admits the exact run and records its exact launch and participant. Core-local service Turns do not use Worker membership.

The security notification trigger is an admitted Core-local workflow: deterministic Core code raises report Items and requests, then a later Core-local Turn publishes their outcomes. It runs no agent, scheduler dispatch, Sandbox, Sandbox participant or Provider call. Its trigger source and Pending Request requester are `automation`; requests remain on their raising Turn. The security trigger owns its durable state, and Pending Requests owns request outcomes.

The deterministic Core containment consumer is separately admitted outside notification Turns under [Security](security.md#principles). It receives verified sensor-event references and uses a separately approved suspect-only grant for exact Policy restriction, run-credential revocation, Turn interruption and exclusively owned Sandbox control. It creates no Worker, synthetic Turn or Sandbox participant. Its durable outcome owner is the existing Server control journal, linked to the sensor event and each owning operation's receipt; Policy remains authoritative for the quarantine. The Execution Backend Port consumer contract records current authority, bounded admission and recovery. A crash or incomplete acknowledgement requires inspection of original Policy/receipts, never blind replay. Notification Turns keep their publication-only limits.

For sessionless agent work, the executing Turn MUST retain the conservative external-influence bit. Every Turn that continues that context MUST inherit it through rolling context, summaries, compaction, retention and reuse. Missing recorded influence counts as influenced. This fact supplies no authority ([Security](security.md)).

This Core-local exception is scoped to its currently admitted workflows. A future sessionless Core-command workflow requires explicit owner admission and its own consumer contract at the Execution Backend Port. A missing participant binding grants no dispatch authority and MUST NOT be replaced by a fabricated Worker binding.

A turn can be triggered by user input, system input, automation, retry, handoff, approval resolution, or running-work steering. A blocking Gate outcome re-enters the same waiting Turn when the lifecycle contract requeues it; an outcome outside that transition may start the delivery Turn defined in Pending Request Semantics. Neither case grants authority carried forward from an earlier Turn.

The durable Turn state set is `Queued`, `Running`, `Waiting`, `Cancelling`, `Completed`, `Failed`, and `Cancelled`. The durable terminal states are `Completed`, `Failed`, and `Cancelled`.

The public protocol projection uses lowercase status values. `Queued` projects as `pending`; `Running`, `Waiting`, and `Cancelling` project as `running`; `Completed` and `Failed` project as `completed` and `failed`; `Cancelled` projects as `interrupted` when its recorded `cancel_reason` is `interrupted` and otherwise as `cancelled`. These public values are projections, not additional durable states.

When a step requests a human Gate, the Turn moves from `Running` to `Waiting`. Approval or a continuable denial returns it to `Queued`, expiry fails it, and cancellation cancels it. The Gate is a separate pending request record; it never becomes a Turn state.

The three named derived sets, not one undifferentiated finished predicate, classify the public projection:

- Sealed terminals: `completed`, `interrupted`, `cancelled`, and `failed`. A waiter that needs to know that nothing further will be written to a Turn's public status uses this set.
- Checkpoint collectable: the sealed terminals minus `interrupted`, because the recovery path may still own those Turns.
- Recovery rewritable: `pending` and `running` only.

Those sets classify the public statuses above; they are not a second durable Turn state machine. Authority for the public sets lives in this section. Derived predicates MUST be written so that adding a public Turn status value fails compilation. A product projection that is allowed to differ from the sealed set MUST either import that set or declare the difference and list the difference explicitly. The inventory of projections that still need reconciling belongs to the change record. Where a constant physically lives is an implementation choice and is not owned here.

The durable contract contains `Cancelling`. It is an internal cancellation hold and has no separate public status because it projects as `running`.

Interrupt and cancellation commands asynchronously request interruption. A producer owner MAY map caller cancellation, or cancellation before backend effects, to public `cancelled`. A Turn whose authorization is withdrawn before completion MAY also terminate as public `cancelled`; the withdrawing actor is the holder of that Turn's authorization, which includes the owning workflow when it determines the work is superseded, and the specific reason is recorded in an Item rather than encoded as another durable terminal state. Worker interruption after execution records `Cancelled` with `cancel_reason` `interrupted`, which the public projection emits as `interrupted`. A canonical terminal envelope for `cancelled` or `interrupted` carries `stopReason=aborted`. That event reason is not a field of the durable Turn status. Clients MAY show a local in-flight UI state while waiting for the next authoritative Turn event, but Core emits only the stable public Turn statuses listed above.

New input should use the same core input semantics across web UI, desktop UI, chat channels, and future transports.

If a Thread has an active non-terminal Turn, follow-up user input is accepted only through an owning active-work delivery contract. A delivery contract may queue, apply, convert, or reject input only as its accepted specification defines; without one, Core returns the typed busy or unavailable error before Item, queue, command, Turn, or scheduler writes. A response to a pending request is not follow-up input to the active Turn: it addresses the request, its owner accepts it under the Gate lifecycle, and a blocking Gate outcome re-enters the same Turn when that transition requeues it.

If a thread has no active turn, new user input starts a new turn.

A Turn is created after its command, Thread, trigger, and required dependencies are accepted. Item appends and lifecycle transitions update it until exactly one terminal state is recorded. A terminal Turn is never reopened; retry or recovery creates a new Turn under fresh admission and preserves the earlier terminal record. Two categories of write are admitted against a terminal Turn, both judged by identity and content and never by elapsed time: completion of an already-decided publication, and a named field-limited refresh of a display projection that changes no decided content. Missing dependencies fail before creation, and stale, replayed, conflicting, or wrong-owner commands MUST NOT create, retarget, duplicate, or terminalize a Turn. After restart, Core reconstructs current status and single-flight admission from durable Turn and Item records; runtime memory or a transport close is not authority.

Those two categories are not a general license to write after terminal, and same identity alone does not make content overwritable. A publication whose rebinding belongs to another owner remains unresolved here; neither category admits it.

The two categories have deliberately different equality rules and MUST NOT be merged into one predicate. Exact repair of an already-decided publication requires deep equality of the already-recorded bytes. A named field-limited refresh of a display projection returns the Item unchanged when its display fields already match and updates only those display fields when they differ. Each admitting path declares its own equality rule; a single shared predicate would be wrong. Completion of an already-decided publication covers Turn events as well as Items; completing a missing terminal event of an already-decided outcome is that category, not a second one.

[Evidence](evidence.md#capture-coverage) owns Capture Coverage and its admission-time fixing before governed Turn work starts.

### Turn Interruption

Interruption is append-only. Every finalized Item remains unchanged, the Turn is terminalized per its owning specification as `interrupted` or, when that owner maps caller cancellation, cancellation before backend effects, or withdrawn authorization to `cancelled`, as `cancelled`, and no Item or effect is rolled back, rewritten, or deleted. The Item in flight is finalized from content already accumulated by Core and marked truncated rather than discarded.

For a media channel, truncation records what Core generated, not what the user heard, saw, or otherwise perceived. The durable record MUST NOT assert delivery beyond the channel's own authoritative evidence.

An interrupt request conflicts with an already terminal Turn and MUST NOT alter it. Missing, stale, duplicated, or dependency-failed interrupt requests follow ordinary command idempotency and error semantics and MUST NOT manufacture a terminal outcome. After restart, Core may finish interruption only from the durable request and exact Turn lineage; otherwise it preserves the existing state or reports recovery required instead of inferring success. Observable completion requires the exact terminal Turn and finalized Item history, including the truncated marker when an Item was in flight.

### Terminal Stream Failures

Once a turn stream has started, the matching terminal Turn event defined by Stream Cursor And Replay MUST carry a `stopReason` in its `turn-completed` payload. `stopReason` is carried on that envelope, not as a field on the durable `Turn` record.

Failures after stream start MUST be represented by that matching terminal Turn event or an equivalent terminal record with `stopReason: "error"` or `stopReason: "aborted"` as appropriate.

Provider, parser, timeout, and adapter failures after stream start MUST NOT leave the caller with only a half-open stream, opaque transport close, or client-side stream error.

When failure details are exposed through protocol records, they MUST be redacted and use existing stable error shapes such as `code` and `message`, or be carried on the terminal turn's existing error payload.

Pre-stream validation failures, authentication failures, authorization failures, and malformed request failures MAY remain normal request errors because the turn stream has not started.

Low-level provider clients MAY still throw provider-native or SDK-native errors.

Core adapters MUST normalize provider, parser, timeout, and adapter throws into terminal state when the stream has already started.

## Item Semantics

[Core Concepts](core-concepts.md#item) owns Item meaning. Protocol projects Items into lifecycle events, replay, and structural or causal references.

Item event names use this stream sequence:

```text
item.created -> item.delta* -> item.completed
```

These are stream event names, not durable Item states. The durable Item states are `Open`, `Complete`, and `Incomplete`; public item payloads keep their owning type-specific status vocabulary. Instant items may be created and completed without deltas.

Item types may include:

- `user-message`
- `assistant-message`
- `plan`
- `reasoning`
- `command-execution`
- `file-change`
- `tool-call`
- `knowledge-injection`
- `approval-request`
- `approval-decision`
- `user-input-request`
- `user-input-response`
- `agent-handoff`
- `artifact-reference`
- `status`

Items MAY carry the closed `ingress` fact: `api`, `remote-mcp`, `channel`, `provider`, `tool`, `import` or `core`. Only Core at the receiving boundary writes it. It identifies where bytes entered, never authorship or trust. Authorization MUST NOT read it except to establish external influence. Remote MCP, Tool, import, absent or mixed ingress, non-owner channel input, and output from an influenced context MUST set that context's sticky influence bit. Reading influenced Knowledge or Memory also sets it. Owner API or own-channel input is intent; pasted content remains a stated limit ([Security](security.md)).

Items MAY carry `parentItemId` when an item is structurally nested under or derived from another item.

Items MAY carry `causationId` when an item was caused by a prior item, command, approval decision, handoff, retry, refinement, or capability call.

`parentItemId` describes containment or lineage. `causationId` describes cause. They are intentionally separate.

The item log is the stable replay source for user-visible and protocol-visible work.

Approval and artifact records may be materialized for query and UI convenience, but their communication source should be item-backed.

## Item Delta Kinds

A delta is an item-type-specific streaming update within an Item's lifecycle, separate from creation and completion. Each Item type MUST declare its supported delta kinds. The OpenKit delta taxonomy should be easy for runtime adapters to project from native event streams while remaining OpenKit-owned.

Delta kinds form a closed enum. Typed payloads MUST select their meaning by delta kind; low-level append, replace, and patch operations are subordinate payload details. Agents and adapters MUST NOT hide vendor-specific streaming modes inside existing kinds. A new kind requires a protocol compatibility note and conformance fixtures.

Deltas cover text and content parts, execution output, bounded snapshots, progress, pending requests, interactive content, Artifact projections, and context injection. Part and request correlation MUST remain exact and item-local unless an owning schema promotes those identities. Independent approvals and inline requests retain distinct scopes and SHOULD NOT duplicate the same human decision.

Large content SHOULD use incremental updates or workspace/artifact-plane references rather than repeated full snapshots. Control-plane streams SHOULD NOT carry large binary blobs inline. Core-mediated context selections SHOULD fold into one knowledge-injection Item unless an explicit product need requires more.

Core MUST validate each delta against the active protocol version's declared Item type and delta kind. An undeclared combination is a protocol violation. Core SHOULD drop it from the product Item log, record an audit event, and return a stable protocol error where feedback is available.

Item completion is authoritative. Clients MAY render deltas optimistically but MUST reconcile with the completed payload. Artifact-reference Items anchor durable Artifact records in work history; a delta does not become a second durable authority.

## Pending Request Semantics

A pending request is an approval request or a user-input request that waits for a person. An agent raises it through a governed tool call, or Core raises it for an actor's own governed command. It names its Thread, the Turn that raised it, its requester, and its responsible user. The responsible user or an actor with a currently usable administrator credential may resolve it under [Policy](policy.md). Core records the actual deciding actor separately from the requester. The request is not itself a Turn status. When a running Turn step requests a blocking human Gate, Core Workspace Runtime commits the pending Gate, its Gate reference Item, and the Turn's transition to `Waiting` in one transaction; closing or replacing the harness process does not end the request.

A Gate raised by a Turn step is blocking for that Turn. Its resolution, expiry, or cancellation decides through the lifecycle contract whether the same Turn returns to `Queued`, fails, or is cancelled. A product display projection never changes that lifecycle ownership.

Lifecycle:
- **Raised.** The request is durable before the raising call returns its pending result. The request Item is written on the Turn that raised it.
- **Resolved.** An eligible deciding actor grants or denies an approval, or answers a user-input request. One response wins. For a blocking Turn Gate, the Gate decision and the bound Turn transition commit in one transaction: an approved or continuable denied outcome appends the decision or input Item and returns the Turn to `Queued`; expiry fails the Turn; cancellation cancels it. An exact replay returns the recorded outcome, and a conflicting response fails without writes.
- **Executed.** For a granted approval that governs a call, the governed effect is claimed and executed at most once, and its disposition is recorded: executed, denied and not executed, execution error, or outcome unknown. For an agent's captured call other than a command-intent approval, the grant is recorded in one write with either its claim or its non-execution, so such a grant never waits unclaimed. A command-intent grant, whether requested by a person or the Coordinator, waits for its effect owner to consume it through the same re-evaluation-and-claim boundary; an applicable invalidating event before consumption keeps the grant and records that it was not executed. The claim excludes withdrawal and invalidation: a claimed request can no longer end, and an ended request can no longer be claimed. A claim whose execution did not finish before a restart becomes outcome unknown and is never executed again.
- **Ended.** A request ends without resolution when the responsible user or an eligible administrator withdraws it, or on an invalidating event: archive of its Thread, deletion of its Workspace, or loss of the requester's or responsible user's membership or authority. An agent may later be allowed to withdraw its own request; that path is defined but not enabled. Ending records its reason, actor, and time durably, after which the request cannot be resolved.
- **Bounded deadline.** A Gate carries an expiry bounded by the deadline of its owning Turn or workflow. Release or replacement of the harness process that raised it does not end it.
- **Bounded accumulation.** The number of outstanding requests on one Thread is bounded; a request over the bound is refused before it is recorded.

Delivery:
- For a blocking Turn Gate, resolution is input to the same Turn when the lifecycle contract requeues it; no separate delivery Turn is needed. For an outcome not settled in that transaction, an outcome is ready when its result is final: an answer, a denial, an ending, a granted approval whose disposition is recorded, or a command-intent grant awaiting its effect owner's consumption. A granted approval whose execution has not finished is not ready.
- A ready outcome is delivered to its requester by a later Turn on the same Thread. A Turn admitted for any cause freezes into its input the ready, undelivered outcomes whose requester is that Turn's executor, within the bound the owning specification defines, and keeps its own trigger. When ready outcomes wait and no Turn is being admitted, Core admits a Turn for them whose trigger is `approval-resolution` when it carries an approval outcome, and `user-input` otherwise.
- Core attempts that admission when an outcome becomes ready while the Thread has no non-terminal Turn, when a Turn on the Thread terminates, and after restart. The one exception is the terminal barrier of an outcome-initiated worker Turn refused before native submission, whose released outcomes wait for another trigger so that a Thread whose agent cannot start does not loop. No background process polls for this. An outcome that becomes ready after a Turn's admission waits for the next Turn.
- Delivery is proved by the executor's own boundary: native submission for a worker, the internal service's durable acceptance of the input for the Assistant or Coordinator, and the Turn's completion with its Items for a Core-local Turn. Only a worker delivery waits for worker scheduler capacity. A refusal proved before that boundary releases the frozen outcomes. When the boundary is unknown, those outcomes are marked delivery-unknown and are never resubmitted automatically; the Turn follows ordinary recovery.
- The decision, answer, disposition, or ending is written as an Item on the delivering Turn, as its input, and records who decided and when. An outcome's Items are written once; a later delivery attempt after a refusal references them and writes none. The disposition of every granted approval that governs an agent's captured call other than a command-intent approval is delivered, whether or not the call was executed. A command-intent grant is delivered as a decision, and its consumption and result belong to its effect owner. It is never back-filled onto the Turn that raised the request.
- When the requester is a person or `automation` rather than an agent, the delivering Turn is Core-local: it records the Items and runs no agent.
- When no requester can receive an outcome, because its Thread is archived or its requesting Agent is removed or loses its authority, the outcome is closed out: its Items, if not yet written, are written on a completed Core-local Turn that runs no agent, never on the Turn that raised the request or on another run's Turn, and it is never delivered afterwards. Archive writes this before the Thread's archived status, so no Turn is admitted after archive; it is refused while a granted call on the Thread is still executing, and while the Thread has a non-terminal Turn and something to close out. Deleting a Workspace deletes its Threads' requests with their history and writes no Item.

Core's durable pending-request record holds the request, its resolution or ending, any captured call it governs with its claim and disposition, and its delivery association, and it is the source of the Approval status; the owning specification defines that record and the predicates that command admission and canonical load check against its Items and receipts. A record that fails them is inspect-only, and neither load nor a command picks a winner or reconstructs authority from Items. Items remain the communication record of the request and its outcome. Reload never denies or ends a request because the Turn that raised it has ended, and never reopens a terminal Turn. Missing, stale, or contradictory commands fail before they create or terminalize a Turn, and an incomplete receipt returns `recovery_required`.

## Approval Semantics

An approval request is represented by an item-backed `ApprovalRequest` record and follows Pending Request Semantics.

Approval flow:

```text
governed call -> approval Gate, gate-reference item, and Turn Waiting
Gate decision -> the bound Turn transition commits with the decision
continuation -> for a grant, the governed effect is re-evaluated and executed at most once
```

An approval request that governs a tool call binds the exact captured call: the tool, its full arguments, and the originating authorization context. The requester never re-issues the call to use a grant. After a grant, the owning gateway re-evaluates current authority, credentials, policy, and schema against the captured call, executes it at most once, and records one disposition: executed, denied and not executed, execution error, or outcome unknown. A grant is not by itself authority to execute, and a denial or ended request never executes.

Approval decisions should be explicit and auditable. For a blocking Turn Gate, the lifecycle contract commits the decision and its bound Turn transition atomically; protocol does not infer a separate resume, cancellation, or failure from the public approval status alone.

Approval status values should include:

- `pending`: awaiting a decision
- `granted`: approved by the responsible user or an eligible administrator, or granted by an accepted automatic policy, which is recorded as a policy grant and never as a human decision
- `denied`: refused by the responsible user or an eligible administrator
- `expired`: ended without an approving decision; bounded Gate expiry is one cause, and this value does not encode a human refusal
- `withdrawn`: withdrawn by the responsible user or an eligible administrator, or by the requesting agent once that path is enabled
- `superseded`: reserved, with no current producer

Implementations MAY support only a subset of approval statuses, but clients should tolerate the full status family once advertised by protocol version or capability flag.


## User Input Semantics

Agent questions and elicitations are represented by `user-input-request` items followed by `user-input-response` items, and follow Pending Request Semantics.

Question flow:

```text
agent question -> user-input Gate, gate-reference item, and Turn Waiting
answer -> the bound Turn transition commits with the input
continuation -> user-input-response item in the resumed work history
```

A `user-input-response` Item references its request by id. For a blocking Turn Gate it is committed with the transition that requeues the same Turn; other owning workflows may place it on a later Turn of the same Thread. A retained response that sits on the Turn of its own request remains valid.

Clients MUST choose approval UI or user-input UI from the request kind and the referenced item type, never from a Turn status.

## Artifact Semantics

Artifacts are durable user-visible outputs associated with a Workspace and, when produced or communicated through work, an exact Thread, Turn, and Item lineage.

An Artifact produced in a private Thread retains that Thread's audience on independent lookup, communication and byte delivery. Workspace placement does not make it shared. Policy governs explicit broader publication and current audience admission; source lineage and an opaque reference never grant access. Shared-resource mutations keep their own effect visibility independently of private discussion.

Work-produced Artifact creation, every work-produced mutation, and every Thread communication MUST be represented by the exact Item-backed lineage defined by the owning specification. A governed Workspace-only import or registration MAY initially keep Thread and Turn null only when the Artifact carries the explicit immutable provenance defined by that specification; it MUST NOT masquerade as user or agent work output.

Artifact records may be fetched independently through app or protocol APIs. Workspace identity and immutable origin remain authoritative before communication, while the first Thread introduction and every later work-produced mutation create exact Item-backed lineage without rewriting the Workspace-only origin.

## Event Envelope

All live protocol events should use an explicit envelope for their ownership scope.

Conceptual Workspace-scoped envelope:

```ts
{
  protocolVersion: string;
  event: string;
  sequence: number;
  timestamp: string;
  workspaceId: string;
  threadId?: string;
  turnId?: string;
  requestId: string | null;
  data: unknown;
}
```

Server-owned Turn events carry `owner: { kind: 'server' }`, `threadId`, and `turnId`, and omit `workspaceId`. A Workspace stream MUST NOT admit Server-owned events.

`protocolVersion` is the core protocol version used by the envelope.

`event` is the event family name.

`sequence` is monotonic within the stream scope and is assigned by Core.

`timestamp` is an RFC3339/ISO timestamp string.

`requestId` links the event to the command that caused it when such a command exists. Command-caused events MUST carry the initiating UUID request ID, while system, replay, migration, or no-clear-cause events MUST carry `null`.

`data` validates against the event-specific schema.

Raw heterogeneous events without an envelope are not part of the core protocol.

## Event Families

Core event families include:

- `workspace.updated`
- `thread.created`
- `thread.updated`
- `turn.started`
- `turn.updated`
- `turn.completed`
- `item.created`
- `item.delta`
- `item.completed`
- `approval.requested`
- `approval.resolved`
- `artifact.created`
- `artifact.updated`
- `error`

Approval and artifact changes should also remain visible through item history when they affect the user-facing turn narrative.

## Ordering Guarantees

Event streams must define ordering scope.

Minimum turn-stream guarantees:

- every envelope has a monotonic `sequence` value for that stream
- events are emitted in causal order
- clients may ignore duplicate or stale events by sequence
- only the matching terminal Turn event defined by Stream Cursor And Replay is terminal proof for the turn stream

## Stream Cursor And Replay

Reconnect, replay, missed-event recovery, and backpressure rules are core protocol semantics.

For a turn stream, a non-initial `since=N` cursor means the client has processed every event through sequence `N`. Core MUST replay retained events with `sequence > N`. An initial `since=0` requests the current retained window and makes no claim that earlier events remain available.

If the first retained sequence is `F`, a non-initial cursor expires when `N < F - 1`. Core MUST return `core.stream.cursor_expired` for that cursor. `since=F-1` remains valid; the initial `since=0` is exempt from this comparison.

A turn-stream envelope is a completion event when either its event marker is `turn.completed` or its payload discriminator is `turn-completed`.

That classification and its disposition MUST NOT create a protocol schema, protocol record, durable state, or independent creation, update, recovery, or termination lifecycle; the existing Turn lifecycle remains authoritative, and this rule classifies only validation, cursor, delivery, and stream-processing behavior.

A completion event is the matching terminal Turn event only when both markers are present, its embedded `Turn` passes the applicable protocol schema with public status `completed`, `interrupted`, `cancelled`, or `failed`, and both the envelope and embedded `Turn` match the subscribed Workspace, Thread, and Turn exactly. A matching terminal Turn event is authoritative proof that the turn stream is complete.

A completion event is a candidate completion event when it passes the forward-compatible outer-envelope schema and every applicable embedded-record schema but does not satisfy every condition of the matching terminal Turn event. A client MUST validate the outer envelope and every applicable embedded record before advancing the cursor or deciding delivery.

After validation, the existing sequence rule remains unchanged: a client MAY ignore a stale or duplicate envelope whose sequence is at or below the current cursor. A valid candidate completion event above the cursor MUST advance the cursor, MUST be withheld from consumer delivery, MUST NOT count as terminal proof, and MUST allow processing to continue or reconnect from the latest cursor so a later matching terminal Turn event can be delivered.

An invalid outer envelope or applicable embedded record MUST NOT advance the cursor, be delivered, or be treated as a semantically withheld event. The validation failure MUST terminate the current subscription's active stream attempt and all automatic reconnect or further transport processing for that subscription, and it MUST NOT terminalize the Turn.

After such a validation failure, the failed subscription exposes no private cursor as recovery authority, performs no automatic recovery, and adds no public recovery shape. A later caller-created subscription supplies only a caller-owned `since` value or no `since`, and it may fail again until an authoritative read establishes usable state or a compatible client-server upgrade is installed.

Observable conformance branches are:

- A matching terminal Turn event above the cursor advances the cursor, is delivered once as terminal proof, and ends subscription processing.
- A valid candidate completion event above the cursor advances the cursor, produces no consumer event or terminal proof, and permits a later matching terminal Turn event through continued processing or replay from that advanced cursor.
- An invalid outer envelope or applicable embedded record leaves the cursor unchanged, produces a validation failure rather than a delivered or silently withheld event, stops automatic reconnect and further processing, and leaves Turn terminality to an authoritative record.
- A validated stale or duplicate envelope remains ignorable under the existing sequence rule and does not alter terminal proof.

When the client cursor is already at or beyond a retained matching terminal Turn event, a transport MAY project terminal replay without sending another event, but only as an explicit status-aware confirmation. An opaque connection close, transport error, or callback is never terminal proof by itself. Core Protocol owns the classification, cursor, delivery, termination, and recovery semantics above; `docs/core/communication.md` and client contracts own only their concrete projections and MUST preserve them.

## Commands

Core commands are semantic operations, not transport-specific endpoints.

Required command families include:

- discover server capabilities
- create or update workspace
- list or read workspace resources
- create, list, read, update, or archive threads
- start a turn
- submit input through an active-work delivery command defined by an accepted owning specification
- interrupt or cancel a turn
- respond to an approval request
- answer a pending user-input request
- withdraw a pending request
- list or read artifacts
- invoke an Artifact mutation command only where an accepted owning specification defines it
- list or read item history

Concrete HTTP endpoints, app-specific commands, and SDK method names belong to their accepted owning specifications and executable projections in shared schemas, route registrations, and generated clients. `docs/core/communication.md` retains transport semantics.

## Command Idempotency

Mutating commands and asynchronous commands MUST carry a caller-provided `requestId`.

Required `requestId` command families include:

- create or update workspace
- create, update, or archive thread
- start turn
- submit input through an accepted active-work delivery command
- interrupt or cancel turn
- respond to approval request
- answer a pending user-input request
- withdraw a pending request
- create, update, or delete knowledge
- invoke an Artifact mutation command only where an accepted owning specification defines it

Core MUST deduplicate commands by request ID within a documented deduplication scope and retention window.

The deduplication key MUST include the command name, `requestId`, and the smallest stable non-secret resource scope that identifies where the command applies.

The scope SHOULD include `workspaceId` when the command is workspace-bound.

For turn-scoped commands, Core SHOULD also include `threadId` and `turnId` in the deduplication key when they are present.

For workspace creation, where no workspace ID exists before the command is accepted, Core MAY use a server-local global scope.

A completed command receipt is the default replay authority. Replay projects current state from the authoritative result owners rather than reconstructing an earlier response byte for byte, and callers may re-query those owners.

If a duplicate command is received while an explicit accepted in-progress owner exists, Core MAY return that owner's current status rather than creating duplicate turns, approvals, artifacts, or items. An in-progress owner does not authorize Core to infer a completed receipt.

If request-owned effects exist without a completed receipt, Core MUST return `recovery_required` without repeating an effect, inferring a winner, synthesizing a receipt, or adding a settlement, repair, or recovery workflow. An accepted owning contract MAY permit the identical request to resume only an explicit in-progress operation whose complete immutable request-owned proof that contract defines is present. Missing, partial, or contradictory proof returns `recovery_required`. A bounded resume does not extend receipt metadata or establish precedent for another command.

Core `turn.start` returns HTTP 202 once its exact request-bound pending Turn, idempotent scheduler admission, accepted immutable input, and entry-owned context facts are durable. The request scope and canonical semantic-input hash bind that original Turn. Core publishes its ordinary Turn-pointer receipt before responding and before dispatch eligibility. An execution attempt or assigned Sandbox participant is not required to acknowledge queued work. A pending worker Turn projects queued, with no completion; a running or settled Turn projects its truthful current state. A second independent Thread may queue, but a Thread still has at most one nonterminal Turn. Admission proves neither backend startup nor terminal success. Later preparation failure belongs to that same Turn. Execution and closeout proceed independently of response delivery or connection loss, retaining database and process-local ownership until they finish. Existing Turn, Thread, dashboard, attention, and exact replay reads expose progress; no polling operation, response snapshot, or new product lifecycle is added. The queue and private attempt replace lease-based execution coordination.

Exact `turn.start` receipt replay of a live Turn validates the same request, Turn, and scheduler lineage and promptly projects that owner without waiting for completion or launching another worker. An initiating input Item, when present, must agree with the admitted input; admission may precede that Item and requires no terminal StopReason. Missing or contradictory authority returns `recovery_required` without replacement effects. Terminal closeout, attempt closure, cleanup, recovery, and their existing fail-closed predicates remain required; an early receipt cannot prove an unfinished closeout complete.

Public `worker-environment.prepare` returns HTTP 202 with `{workspaceId,turnId}` after authorized admission of one private administration Turn, the immutable authored candidate and its scoped Artifact receipt. Receipt publication precedes both image admission and acknowledgement. The same normalized input under the original actor, Workspace, Thread and request ID returns the same handle. The client supplies the original administration Thread ID to `turn.read`. After current private access and administrator checks, its App-only `preparation` projection reports `pending`, `resolved` with the exact candidate result, `failed`, or `recovery-required` with the authored candidate reference. Acceptance is not activation. The caller's own administration Turn remains caller-owned.

For this command only, the original receipt, authorized Turn, exact authored candidate and normalized input hash identify the accepted work. Workspace receipt publication commits first. The desired image object ID is the hexadecimal command input hash of `{command:'worker_environment.prepare',workspaceId,requestId}`. On boot and on authorized observation, Core rechecks the receipt and current authority. It admits a missing want under that ID. The same spec is a no-op; a different spec conflicts. A present object supplies its own status and settlement. No Workspace Item proves delivery or authorizes a repeat effect. A lost acknowledgement is not a refusal. A committed resolved candidate needs only closeout. Separate recovery from another Turn requires a terminal source Turn, the exact authored reference and a different request ID; confirmation and activation remain separate.

The idempotency ledger MUST store only non-secret metadata needed to bind the immutable command identity and semantic input to authoritative result owners. It MUST NOT store business content or a response-body snapshot, drive a business transition, replace an owning record, or become a command lifecycle.

Baseline completed-receipt metadata is a closed set: command name, caller `requestId`, the smallest stable non-secret scope identifiers, canonical semantic-input hash, response resource kind and id, `createdAt`, and `expiresAt`. It MUST NOT contain an arbitrary result, request body, or HTTP response snapshot. An accepted command-specific owner MAY define only a closed non-authoritative replay-metadata exception that creates no precedent for another command.

`worker_environment.prepare` is an accepted closed metadata exception only for direct preparation. Its Workspace receipt points to the original authored Artifact. Its sole extension, `credentialRef`, holds the non-secret original scheduler Token or Session reference, or explicit null for local mode. It is a lookup key, not authority. Recheck the original credential and current administrator authority before effects and publication. This exception creates no precedent for any other command and does not apply to the in-process tool or result-only recovery.

Completed receipts provide replay authority within a bounded client retry window. Under the current default, `expiresAt` MUST be exactly seven days after `createdAt`. An accepted bounded exception MAY instead tie retention to an exact explicit in-progress owner. While that exact owner exists, the retained receipt remains valid replay authority. When no such exception is active, a receipt is replay authority only before expiry; at `referenceTime >= expiresAt`, it MUST be treated as absent and MAY be pruned. Ordinary expiry absence and pruning resume after the in-progress owner terminates. Expiry, or the end of the bounded exception, MUST NOT authorize inferred success or response reconstruction: existing request-owned effects without a valid completed receipt follow `recovery_required`.

`worker_environment.prepare` is an accepted bounded retention exception only while the exact original direct publication Turn named by the authored Artifact commit remains nonterminal. It retains the original seven-day expiry timestamp, not a renewable lease. Another Turn cannot extend it. This exception creates no precedent for another command.

If the same command, scope, and `requestId` are reused with different semantic input, Core MUST reject the request with `idempotency_key_conflict`.

## Capability Discovery

Clients should discover server capabilities before enabling interactive features.

Capability metadata may include:

- `protocolVersion`
- capability flags
- supported event families
- approval support
- interrupt support
- artifact support
- workspace resource support
- knowledge editing support
- question or elicitation support
- product-safe runtime availability support

Capability discovery is a protocol concern; the exact endpoint is a transport binding.

Capability flags SHOULD be stable strings grouped by namespace.

Examples:

- `core.approvals`
- `core.artifacts`
- `core.interrupt`
- `core.knowledge.edit`
- `core.questions`
- `core.runtime.availability`
- `core.stream.replay`
- `core.item_delta.snapshot_updated`
- `core.item_delta.request_started`
- `core.item_delta.interaction_delta`
- `capability.gateway`
- `vault.references`

The `core.item_delta.*`, `capability.gateway`, and `vault.references` entries are forward-looking namespace examples. Concrete implementations should advertise only the stable capability flags they actually support.

Unknown capability flags MUST be ignored by clients that do not understand them.

Conceptual discovery response:

```ts
{
  protocolVersion: string;
  capabilities: string[];
  eventFamilies: string[];
  itemTypes?: string[];
  itemDeltaKinds?: string[];
}
```

## Error Shape

Errors must be first-class protocol records.

Conceptual shape:

```ts
{
  protocolVersion: string;
  code: string;
  message: string;
  path?: string[];
  details?: unknown;
  requestId?: string;
}
```

Error codes MUST be stable machine-readable strings. Core command codes MAY be flat strings, including `recovery_required` and `idempotency_key_conflict`.

Reserved namespaces for namespaced codes include:

- `core.workspace.*`
- `core.thread.*`
- `core.turn.*`
- `core.item.*`
- `core.stream.*`
- `core.permission.*`
- `core.protocol.*`
- `agent.session.*`
- `capability.gateway.*`
- `vault.*`
- `storage.*`

Examples:

- `core.turn.not_found`
- `core.permission.denied`
- `core.protocol.version_unsupported`
- `agent.session.unavailable`
- `capability.gateway.upstream_error`

Error messages should be readable.

Clients MUST branch on `code`, not on `message`.

Secret values and provider-native sensitive payloads must not appear in protocol errors.

## Invariants

- Protocol messages that cross process, transport, storage replay, or package boundaries MUST carry `protocolVersion`.
- Core-issued durable protocol IDs MUST conform to their owning schema and remain opaque to consumers.
- Clients MUST NOT infer routing, storage paths, timestamps, ownership, or provider identity from ID shape.
- Raw heterogeneous live events without the core event envelope MUST NOT be part of the core protocol.
- Mutating and asynchronous commands MUST carry a caller-provided `requestId`.
- Command replay MUST use the central receipt-and-current-owner policy; without a completed receipt, Core MUST NOT repeat completed effects or infer or synthesize success, and only an explicit accepted in-progress owner may resume its exact request. Every other incomplete or contradictory state MUST fail as `recovery_required`.
- A Thread MUST NOT have more than one non-terminal Turn.
- A pending request MUST NOT end because the Turn that raised it or its harness process ended. When a step requests a blocking Gate, Core Workspace Runtime moves that Turn to `Waiting` under the lifecycle contract, and an outcome not settled by that transition is delivered by a later Turn on the same Thread or closed out on a Core-local Turn when no requester can receive it.
- A call that requires approval MUST NOT execute before that approval is granted, and a granted call MUST execute at most once, after current re-evaluation. A call that policy allows without approval is not a pending request.
- A Turn MUST terminate only as durable `Completed`, `Failed`, or `Cancelled`, projected publicly as `completed`, `failed`, `cancelled`, or `interrupted` according to its `cancel_reason`, and a terminal Turn MUST NOT be reopened; the admitted writes against it are completion of an already-decided publication and a named field-limited refresh of a display projection that changes no decided content, both judged by identity and content and never by elapsed time.
- Interruption MUST preserve finalized Items and finalize server-accumulated in-flight content as truncated without claiming unsupported media delivery.
- Protocol errors MUST use stable machine-readable codes and MUST NOT leak secret values or provider-native sensitive payloads.

## Schema Source Of Truth

The active protocol schema package MUST hold the machine-readable protocol source of truth.

Schema authoring rules:

- use discriminated unions for major union types
- use stable discriminator fields such as `type`, `kind`, `status`, or `event`
- keep durable records, mutation requests, mutation responses, and event payloads as separate named schemas
- use string timestamps on the wire

## Compatibility

First-party protocol producers and consumers ship together in each OpenKit release, so protocol evolution optimizes for a strict current contract instead of retaining old wire shapes. Retained protocol records are data: a breaking change carries them forward under Retained Data Continuity in `docs/core/contract-evolution.md` rather than through a legacy reader.

Current protocol validators MUST reject removed wire shapes rather than silently accepting them. Concrete retired shapes belong in their owning specifications, change records, and conformance fixtures.

Protocol changes that alter public records, events, commands, generated schemas, conformance fixtures, or client-facing semantics require an accepted spec and a protocol version bump.

Provider-native and adapter-native fields must live under explicit extension namespaces.

Unknown additive extension sections outside the closed core MUST be ignored by readers that do not understand them, without requiring a prior optional-namespace declaration. Required-extension rejection, unknown-core-value rejection, and preservation of ignored content follow `docs/core/contract-evolution.md`.

Agent setup extension namespaces are runtime-config evolution concerns. They should be documented in agent setup specs unless a future core protocol revision promotes a stable protocol concept.

## Evolution Rules

| Change | Compatibility rule |
| --- | --- |
| Add optional field | Requires schema, fixture, and docs updates. |
| Add required field | Breaking; requires an accepted spec and version bump. |
| Add event family | Compatible only when advertised by capability discovery. |
| Add command family | Compatible only when advertised by capability discovery. |
| Add closed enum value | Breaking unless an accepted spec defines a current-client handling path. |
| Rename field | Breaking change. |
| Change field meaning | Breaking change. |
| Change ID shape | Breaking change. |
| Change timestamp semantics | Breaking change. |
| Change event ordering | Breaking change. |
| Add extension namespace | Allowed when optional and ignorable, or when an accepted spec makes it required. |

## Turn Reasoning Effort

`turn.start` and `conversation.submit` MAY carry optional `reasoningEffort` from the ordered canonical reasoning-effort enum. It is an inference preference, not a permission, capability grant, model selector, or Provider identity. Admission MUST validate a supplied core value before effects and record the admitted effort on the existing canonical Turn; an omitted submission uses the composed Agent default when one exists. When neither supplies an explicit value, the Turn field remains absent rather than inventing a Provider level. Absence records no choice and does not promise that inference resets a native conversation or uses a Provider default.

The canonical Turn is the unique durable authority for its admitted effort. The value is fixed at admission; later model metadata, Agent defaults, runtime per-request choices, or Provider fitting MUST NOT rewrite it. Termination preserves it with the Turn, and deletion follows the Turn's existing history lifecycle. Projection into an execution package is immutable evidence, not a second authority or effort record. Retained Turns without effort remain valid with no recorded value, without migration or a compatibility reader. Retained authored Agent files without effort remain valid, and omission during a new Turn admission follows the admission precedence above; replay and recovery do not recompute defaults for an existing Turn.

Effort participates in canonical command input identity: identical replay preserves the admitted Turn and its effort without another Provider effect, while changed effort under the same command identity MUST fail as `idempotency_key_conflict`. Missing, stale, conflicting, or unavailable model/authority dependencies follow existing admission and recovery semantics; no effort value repairs them. Restart uses the recorded Turn for replay and recovery rather than recomputing its choice from changed defaults. A newly admitted retry may resolve current defaults but never mutates the earlier Turn. Dependency failure adds no effort-specific retry, repair, or recovery lifecycle.

Acceptance requires submission precedence and composed Agent-default fallthrough at new Turn admission, an absent recorded value when neither submission nor composed Agent default supplies effort, without inferring the effort of later native requests, refusal of unknown core values before effects, immutable admitted effort across metadata/default changes and restart, changed-effort replay conflict, and continued usability of retained Turns without the field.

## Related Docs

- `docs/core/core-concepts.md`
- `docs/core/communication.md`
- `docs/core/storage.md`
- `docs/core/identity.md`
- `docs/core/mediation.md`
- `docs/core/evidence.md`
- `docs/core/contract-evolution.md`
- `docs/app-api.md`
