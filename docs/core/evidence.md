---
status: Accepted
---
# Evidence

This document defines OpenKit evidence semantics for what is recorded and with which authority across four record classes: Audit, Usage and metering, Capture Coverage, and Telemetry.

This document owns audit projection semantics, auditable activity categories, audit producer boundaries, `AuditEvent` record areas, audit data safety, audit source-of-truth guidance, `UsageRecord`, capability-call usage units and attribution, system-wide measurement principles (`System-wide measurement`, `Non-gateway measurement`, `Aggregation`, `Cost projection`), `Capture Coverage`, and the non-authoritative diagnostic boundary for `Telemetry`.

This document does not own item history, permission policy, capability-call routing, vault secret storage, sandbox containment, storage layout, protocol schemas, UI audit dashboards, provider usage semantics, billing policy, provider pricing, budget enforcement, runtime implementation details, or persistence, retention windows, deletion, and storage classes of these records (`docs/core/storage.md` Layer 1). `Workflow Evidence`, `EvidenceBundle`, and the `decision-evidence` metadata field keep their owners and are not redefined here.

## Audit

This section defines OpenKit audit semantics.

Audit records are stable projections used to explain what happened, who or what caused it, which policy or gateway path applied, and which workspace objects were affected.

### Audit Purpose

OpenKit coordinates human users, automations, agents, Worker launches, vault references, capability calls, permissions, sandbox modes, files, artifacts, and knowledge.

Audit gives Core a durable way to answer safety, debugging, review, and governance questions without requiring every product surface to replay raw item logs.

### Audit Principles

- Audit explains actions, actors, policy or gateway paths, affected resources, and outcomes; it does not measure consumption or replace item history.
- Core owns the durable audit projection even when adapters, bridges, gateways, or agents attach audit metadata.
- Audit should store references, summaries, hashes, stable IDs, or redacted excerpts rather than secret values or unrestricted raw payloads.
- Audit should be queryable without becoming a second user conversation log.
- A class of auditable activity that has no audit record is stated as a limit. Audit is never silently presented as complete.

### Audit Boundary

Audit is a projection over core activity.

Audit events may be derived from:

- items
- capability calls
- permission decisions
- vault reference use
- Worker admission and release events
- sandbox lifecycle events
- execution-substrate epoch lifecycle events
- knowledge lifecycle events
- storage migrations or imports

The item log remains the communication history. Audit records are queryable governance records and must not become a second user conversation log.

### Audit Producers

Core is responsible for producing audit events at stable enforcement and coordination boundaries.

- Core MUST write or enqueue an audit event for permission decisions; capability calls; vault reference use; approval decisions; Workspace invitation, membership, role, ownership-transfer, recovery, and deletion decisions; user disable, deletion, and credential-revocation decisions; Sandbox participant state changes; sandbox lifecycle changes; execution-substrate epoch invalidation, and the readiness that returns that substrate's capacity; knowledge entry creation, archival, supersession, or injection; artifact publication; destructive storage operations; and security events. (`A-EVD-1`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` cases "names the person who changed a credential or a stored secret, without its value, also after a crash" and "names both the person who acted and the person affected, once for each request", review)

Security events are audit events. This document does not list their names or fields.

Adapters, bridges, gateways, and agents may attach audit metadata, but Core owns the durable audit projection.

### AuditEvent

`AuditEvent` is the conceptual record for auditable activity.

It names the Workspace, the actor, the affected subject when that is somebody else, the kind and identity of the credential, the action, the affected resource, the outcome and the time. It links the request, the work and the decision that caused the action when they exist. The [Protocol](protocol.md) contract owns the exact fields.

### Audit Data Safety

Audit records must avoid storing secret values, raw provider payloads, sensitive sandbox internals, or unrestricted file contents.

An execution substrate's private epoch identity, process identifiers, roots, sockets, and backend handles are sensitive runtime internals under `docs/core/runtime-model.md`. An audit record for an epoch boundary carries the classification, the outcome, the elapsed time, and redacted lineage; it must not promote private substrate identity into a product-visible field or make an epoch a user-facing lifecycle.

Audit should store references, summaries, hashes, stable IDs, or redacted excerpts where needed.

An audit actor uses the `ActorRef` semantics from `docs/core/identity.md`. Display names and email addresses may appear only as redacted point-in-time summaries; they are not durable actor identifiers. The record also names the kind of the presented credential and, when the credential has a record, its identity. Actor identity does not replace credential identity: incident review must still find the actions that were made through a revoked credential. This record of the credential contains no entry name, secret material, header, cookie, Token hash or invitation secret. A credential identity in the history grants no authority, also after a Workspace export and import.

### Audit Source Of Truth

`docs/core/storage.md` owns persistence and source-of-truth placement. Audit owns the semantic projection, query, filtering, and retention requirements independently of the storage mechanism.

The start of the Server, its readiness and the administration of the Vault are recorded in the Audit of the kernel, which survives the loss of the other stores. The issue or revocation of a [Channel Token](identity.md#inbound-credentials) commits together with its Audit record. The record identifies the integration, the responsible User and whether that User administered the deployment at the time of the binding change, even when another actor revokes the Token. The history survives closure of the Channel.

For a [governed repair call](mediation.md#governed-repair-calls), record admission through the existing `permission.decision` event and link its PermissionDecision. The kernel `reserve` step records the committed repair-call reservation under the original repair entry. Keep a Policy allow, a refusal for insufficient allowance, and a Provider call distinct.

Audit the outcome of the repair call with its original actor, trusted role, attempt, authorization, redacted route and observed usage. A repeat of the same record has no second effect. If provider contact may have occurred and deciding evidence is insufficient, record `unknown`.

When a close permits scoped abandonment, record the actor, original attempt, proven fences, surviving exclusions, waived handoffs, and residual costs or effects.

Where possible, audit events should retain links back to item IDs, capability call IDs, permission decision IDs, vault reference IDs, and other related core records.

- Every admitted interception participant invocation MUST leave durable evidence through existing Audit, Policy and linked effect owners, including observation, advice, failure and timeout. Evidence identifies the binding/provider versions, actor/delegation, safe input/output references and actual outcome; a transformation retains safe references to both versions without storing secrets. No second transcript or interception ledger is required. (`A-EVD-2`; tier 2; enforced by: review)

`Decision Trace` is a derived read-only view over retained identifier edges.

- A Decision Trace MUST check the current permission for each node and MUST show a missing link as missing. It MUST NOT invent provenance from text, time or model rationale, or become another record authority. (`A-EVD-3`; tier 1; enforced by: `apps/nanocore/src/contract/decision-names-its-rules.test.ts` case "keeps baseline Team Tool proof and evaluated rules on denials, policy writes, boot self-checks and gateway decisions while stripping public lists", review)

### Audit Invariants

- Audit records MUST NOT store secret values, raw provider payloads, sensitive sandbox internals, or unrestricted file contents. (`A-EVD-4`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` case "names the person who changed a credential or a stored secret, without its value, also after a crash", `packages/protocol/src/json-schema.test.ts` case "keeps AuditEvent actor attribution closed and secret-free", review)
- Audit MUST remain a governance projection over core activity, not a second user conversation log. (`A-EVD-5`; tier 2; enforced by: review)
- Product surfaces MUST NOT claim complete audit coverage when an implementation intentionally omits an audit producer class. (`A-EVD-6`; tier 1; enforced by: `apps/nanocore/src/storage/artifact-publish-audit.contract.test.ts` case "writes exactly one content-free artifact.publish event for every accepted version across all 9 paths, and none for excluded paths", review)
- Audit events SHOULD retain stable links back to item IDs, capability call IDs, permission decision IDs, vault reference IDs, Worker launch IDs, or related core records when those records exist. (`A-EVD-7`; tier 2; enforced by: `apps/nanocore/src/storage/policy-storage.contract.test.ts` case "commits permission decisions atomically with linked audits across core, workspace, and user scopes", review)
- Auditable shared mutations and terminal human decisions MUST preserve the winning actor reference, responsible user when applicable, target resource, request ID, outcome, and timestamp. (`A-EVD-8`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` case "names both the person who acted and the person affected, once for each request", `apps/nanocore/src/contract/one-person-asks-for-a-grant-and-another-approves.test.ts` case "gives one grant when another person approves it, and the Audit names both", review)
- Membership, ownership, credential, and permission changes MUST be auditable even when the affected user later becomes disabled, removed, or deleted. (`A-EVD-9`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` case "names both the person who acted and the person affected, once for each request", review)
- Core MUST own durable audit projection; adapters, bridges, gateways, and agents may only provide metadata or source events. (`A-EVD-10`; tier 1; enforced by: review)
- An execution substrate's own private failure or diagnostic record is a source input, never the durable audit projection, and MUST NOT be treated as an audit record or as authority for a recovery, readiness, or capacity decision. (`A-EVD-11`; tier 1; enforced by: review)
- An audit record for an execution-substrate epoch boundary MUST NOT make private substrate identity a product-visible field or substitute for Worker launch identity. (`A-EVD-12`; tier 2; enforced by: `apps/nanocore/src/contract/vault-fields-limits-destinations.test.ts` case "writes vault_use_records without values, holder places or stop wishes", review)

## Usage And Metering

This section owns `UsageRecord`, capability-call usage units and attribution, and the system-wide principles for measuring resource consumption, including runtime, storage, and network usage that is not naturally defined by one agent-capability-mediated call.

### Metering Purpose

OpenKit needs to explain resource consumption across agent work without confusing measurement with billing, audit, or policy.

`mediation.md` owns the capability gateway boundary and the gateway's obligation to produce usage for a `CapabilityCall`. This section owns the canonical `UsageRecord`, capability-call usage units and attribution, the measurement policy applied across capability and non-gateway producers, how runtime, storage, and network measurements join that record family, cross-producer aggregation, and cost projection.

### Metering Principles

- Measurements represent observed consumption in explicit units. They are not inferred prices or independent billing truth.
- Every measurement should retain the narrowest available work and actor attribution without inventing identity that the producer cannot prove.
- Capability-mediated usage is produced at the Mediation boundary; Metering extends the same attribution and record principles to non-gateway resources.
- Coarse units must not be presented as finer measurements they did not observe.
- Audit remains separate from metering. Metering measures consumption; Audit explains actions, actors, policy paths, affected resources, and outcomes.
- Cost and budget decisions must be derived from measured units and explicit policy or pricing inputs.

### Metering Canonical Terms

`UsageRecord` is the conceptual record for measured consumption.

It carries the narrowest work, Agent and call that the producer can prove.

`System-wide measurement` means an observed quantity of runtime, storage, network, or capability consumption recorded in an explicit unit with available work attribution.

`Non-gateway measurement` means measured consumption whose natural producer is a runtime, storage workflow, repository workflow, scheduler, or other governed subsystem rather than an external capability gateway call.

`Aggregation` means combining compatible measured units across attributable scopes without changing their meaning or losing their source lineage.

`Cost projection` means a derived estimate that applies explicit pricing or allocation rules to measured usage. It is not an independent source-of-truth record, and a provider-reported monetary value such as USD does not by itself constitute a full cost projection. A report keeps the measured units visible and labels every derived cost.

### Usage Metering

Agent-capability-mediated calls are the current owner boundary for OpenKit usage records.

The gateway projection should be able to explain what resources were consumed by a capability call and which workspace, thread, turn, item, agent, and Worker launch caused that consumption.

Provider-native units may be preserved under extension namespaces, but normalized units should be available for product surfaces.

Budget enforcement reads accepted measurements.

- Budget enforcement MUST NOT change a recorded quantity and MUST NOT turn an estimated cost into observed usage. (`A-EVD-13`; tier 1; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-EVD-4/13/17/19, DA-2, SUP-M8-BUDGET-PARKED-1228: preserves additive future budget extensions across writes, reads, and gatewayCopy export while stripping Action results and keeping measurements intact", review)

### Usage Attribution

Usage should be attributable to the smallest stable scope available.

Preferred attribution order:

1. capability call
2. item
3. turn
4. Worker launch
5. thread
6. workspace

Records may carry multiple IDs so usage can be aggregated at different levels.

Capability usage is not the same thing as audit.

Usage measures resource consumption. Audit explains who caused an action, which policy or gateway path applied, which resource was affected, and what outcome resulted. The agent capability path may emit both usage and audit metadata, but the Audit section above owns the durable governance projection across Core.

### Metering Boundaries And Non-Goals

Metering does not decide whether an action is authorized, whether a budget permits work, how a provider prices tokens, or whether a measured event is billable.

Metering does not replace Audit, Runtime, Storage, Sandbox, Scheduler, or Mediation ownership. Each subsystem remains responsible for the lifecycle and meaning of the event it measures.

Metering does not require all resources to share one unit. Aggregation must preserve unit meaning and must not combine incompatible quantities into a misleading total.

Metering does not store secret values, raw provider payloads, unrestricted file contents, or backend-private runtime handles.

### Metering Invariants

- Every measurement MUST use an explicit unit and MUST preserve its producer and available work attribution. (`A-EVD-14`; tier 2; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-MED-16/17/35/36, A-EVD-14/20: verifies Worker raw-output exact last byte, +1 overflow, crash/restart unknown authority refusal, unmetered completion, and idempotent replay across restart", review)
- Measurements with incompatible units MUST NOT be summed as one quantity. (`A-EVD-15`; tier 1; enforced by: review)
- Coarse measurements MUST NOT be presented as duration, compute, traffic, or retained-storage measurements they did not observe. (`A-EVD-16`; tier 1; enforced by: review)
- Metering MUST remain separate from Audit, authorization, budget enforcement, and billing. (`A-EVD-17`; tier 2; enforced by: `apps/nanocore/src/contract/m8-governed-operations-and-telemetry.test.ts` case "A-EVD-4/17/19: keeps durable Turn, Usage, and Audit outcomes identical with Telemetry disabled, exporting, and failing OTLP export without leaking secrets or content", review)
- Cost projections MUST derive from measured usage plus explicit pricing or allocation inputs; provider-reported monetary values MUST NOT be presented as a full pricing or allocation projection on their own. (`A-EVD-18`; tier 1; enforced by: review)
- Metering records MUST NOT store secret values, raw provider payloads, unrestricted file contents, or backend-private runtime handles. (`A-EVD-19`; tier 1; enforced by: `apps/nanocore/src/contract/m8-governed-operations-and-telemetry.test.ts` case "A-EVD-4/17/19: keeps durable Turn, Usage, and Audit outcomes identical with Telemetry disabled, exporting, and failing OTLP export without leaking secrets or content", `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-EVD-4/13/17/19, DA-2, SUP-M8-BUDGET-PARKED-1228: preserves additive future budget extensions across writes, reads, and gatewayCopy export while stripping Action results and keeping measurements intact", review)
- Retries and replay MUST NOT double count the same measured consumption when the producer declares an idempotent identity. (`A-EVD-20`; tier 1; enforced by: `apps/nanocore/src/storage/usage-ledger.contract.test.ts` case "persists usage measurements once without silent loss or double counting on replay", review)
- New measurement families SHOULD preserve attribution to workspace, thread, turn, item, Worker launch, capability call, user, automation, or external effect when those scopes are provable. (`A-EVD-21`; tier 2; enforced by: review)

## Capture Coverage

Capture Coverage defaults to on under [Storage](storage.md#agent-data-retention-and-deletion).

- The effective capture setting MUST be fixed when the Turn is admitted, before any work that it governs starts, and it MUST be stored with the Turn, both the value and the scope that decided it. A later change takes effect at the next Turn and MUST NOT interrupt a Turn that has started. (`A-EVD-22`; tier 2; enforced by: `apps/nanocore/src/contract/workers-get-the-setup-of-their-agent.test.ts` case "follows the capture setting that its Workspace had when the Turn began", review)

The resolved setting is a system-level effective setting resolved across `server -> workspace -> task` to `off` or `on`, with an explicit lower setting remaining possible. Default-on intent never proves complete delivery, and neither a new default nor a new collector backfills or reconstructs an absent historical fact. Even under an explicit `off` override, required configuration identity and metadata remain mandatory.

- A failed capture, and a collector that is missing or not supported, MUST be recorded as an explicit gap. It MUST NOT be omitted silently or treated as proof that nothing happened. (`A-EVD-23`; tier 1; enforced by: `apps/nanocore/src/storage/turn-observations.test.ts` cases "says why announced content is missing, and keeps nothing of it" and "says that the capture setting is not known when the Turn does not have one", review)

## Telemetry

`Telemetry` is diagnostic, non-authoritative, and lossy operational information—traces, metrics, and correlated logs—built on OpenTelemetry.

Operational telemetry is optional, potentially incomplete diagnostic information; it never becomes product state, permission, audit or acceptance authority ([Architecture](architecture.md#observation-and-agent-assisted-improvement)). Telemetry is never an authority for work state. Execution history retains lifecycle timing, outcomes and failed checks through the existing work-data owners; operational spans are projections of those facts, journal correlation identifiers grant no execution, access or cleanup authority, and telemetry loss cannot erase work history or determine retry ([Fault Tolerance](fault-tolerance.md#durable-execution)).

Runtime-private task graphs, retries, and telemetry remain private unless an owning document promotes a stable projection ([Core Concepts](core-concepts.md#turn), [Runtime Model](runtime-model.md#turn)). Execution metadata belongs on the turn, original admission, item payloads, artifact records, approval records, or implementation telemetry ([Runtime Model](runtime-model.md#turn)). Dropping or disabling the diagnostic sink changes no retained work record, and product work remains functional when telemetry capture is disabled, local diagnostic files are deleted, a Collector is absent, or export fails.
