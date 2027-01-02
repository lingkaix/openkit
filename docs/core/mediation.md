---
status: Accepted
---
# Mediation

This document defines OpenKit mediation semantics for operation definition and invocation, worker capability supply, and internal-role Tool projection.

Mediation is the single interception base across OpenKit: operations and governed runtime capability paths are invoked across `<operation>@<stage>` mediation points, supplied to worker agents during execution, or projected as exact Tools to NanoCore-internal roles.

This document owns the semantic definition and invocation procedure of an `Operation`, mediation points (`<operation>@<stage>`), the Capability Mediation Boundary, runtime capability access, `CapabilityCall`, gateway projection, internal-role Tool identity and admission, transformer selection, credential injection contracts, context access paths, gateway-mediated usage production for a `CapabilityCall`, routing, logical-model routing (`Logical Model`, `Model Route`, `Provider Profile`), gateway audit metadata, rate limits, `Budget`, quotas, and provider/tool error normalization.

This document does not own agent supply declarations, reusable knowledge semantics, task-time context package semantics, global audit projection, permission policy, sandbox containment, or `UsageRecord`, usage units, usage attribution, and system-wide metering (`docs/core/evidence.md`).

## Purpose

Agents may need LLM providers, MCP servers, tools, network access, external APIs, knowledge-base retrieval, context injection, vault-mediated credentials, or other privileged services.

Mediation gives Core a stable model for defining, invoking, supplying, routing, transforming, authorizing, metering, rate-limiting, and auditing those calls.

For worker execution, it is part of the broader agent supply domain: `agent-supply.md` declares what a worker agent may need, `mediation.md` governs the runtime capability paths supplied during execution, and `runtime-model.md` records the live or resumable execution handle that consumes those paths. Internal Core roles have no Worker launch; this document governs their exact Tool projection, admission boundary, and operation invocation seam.

## Principles

- Mediation is the single interception base for operation invocation and for supplying capabilities to worker agents, not the declaration that an agent can do something.
- Gateway projection is the target realization for capabilities that need routing, policy, metering, audit, credential injection, or upstream error normalization.
- Capability calls that are product-visible should remain item-backed; infrastructure calls may stay in capability, usage, and audit records.
- Credential injection must use vault-mediated paths and must stay outside prompt context.
- Mediation usage and audit should be related but separate: usage measures consumption, audit explains action and governance.

## Boundary

Capability describes what can technically be supplied or used.

Mediation describes how operations and capabilities are defined, invoked, intercepted, supplied, and routed.

Policy decides whether a capability or operation may be used in the current context.

Vault supplies credential references and approved injection paths.

Sandbox constrains which endpoints, processes, files, networks, and injected resources an agent can reach.

Communication defines the capability plane used to carry calls.

Agent supply declares requested capability categories and setup requirements.

The gateway is the target implementation projection for agent capabilities that require mediation.

- A worker environment MUST advertise its capability routes explicitly. A disabled capability plane MUST expose no routes and MUST fail closed; access is never inferred from worker supply, network reachability, or control connectivity. (`A-MED-1`; tier 1; enforced by: review)

The gateway owns routing, transformer pipeline selection, credential injection contract, gateway audit metadata, usage metering, rate-limit hooks, budget checks, and upstream error normalization for gateway-mediated calls.

- Gateway interception MUST use the common mediation contract of this document. A provider of interception MUST NOT gain credentials or runtime authority from its installation. Versions of input and output and the evidence of an invocation stay with their existing owners. (`A-MED-2`; tier 1; enforced by: review)

## Operation

Built-in worker MCP Tools and internal-role Tools are derived from the one semantic definition of the public operation and execute through its invocation seam. Trusted entry assembly and worker supply assembly keep capability admission and their immutable selections. Actor, execution lineage, entry scope, the private Turn, and command identities an owner derives come from the invocation context. The model-facing schema omits those bound fields. A conflicting argument is rejected before any effect. This document owns that semantic definition and invocation procedure.

## Enforcement Points

A mediation point is an operation at a stage on a Core-controlled effect or content crossing. The stages are `propose`, `decide`, `commit`, and `completed`.

- Core MUST hold a proposed effect or crossing content until the required decision permits its release. (`A-MED-3`; tier 1; enforced by: `apps/nanocore/src/contract/approved-tool-calls-run-once.test.ts` case "waits for the responsible person, and then runs once with exactly what the Worker asked for", review)
- The identity of a mediation point MUST be `<operation>@<stage>`. Core MUST extend the existing operation registry to non-API operations and MUST NOT create a separate registry of points. (`A-MED-4`; tier 2; enforced by: review)

The access dimensions are subject, operation, and object. The subject follows [Policy Subject](policy.md#subject). Stage, insertion mode, and participant with its acting authority complete the dimensions. Crossing type, effect class, sensitivity, and static risk are attributes, not substitutes for those dimensions. Advice may attach dynamic risk to one exact proposal. The truthful attribution of the principal, the actual actor and the on-behalf-of identity is A-POL-6 and A-POL-11 in [Policy](policy.md).

The built-in crossing attributes are `admission`, `disclosure`, `dispatch`, `ingress`, `mutation`, `administration`, and `decision`. An interaction can cross several points. A tool dispatch, its returning result, and disclosure of that result require separate checks at their actual boundaries. Calls inside a wrapper retain their own dispatch checks.

Transform retains original and replacement through their existing content owners. Advice supplies proposal attributes. Gate results combine with the mapped Kernel result under [Decision's closed precedence](policy.md#decision). A point with no bindings uses its existing permission check. A gate participant can reach its model through a Gateway decision request category. That a model-based participant produces no authorization, and that an unresolved required gate releases nothing, is A-SEC-3 in [Security](security.md#invariants). Such a gate blocks the effect or escalates to a person.

Only a final combined `allow` permits the commit stage. Commit obligations include the owner's write or send and Core-only credential injection. Completed-stage observation cannot grant or undo the effect; returned content enters its own ingress point.

Boot admission and centralized Workspace access resolution accept no participant bindings. Participant invocation and a participant's investigative calls use Kernel-only checks without bindings. These exclusions bound mediation depth to one level. The owning human's root decision is not itself mediated by participants.

- Participation as a gate or as a transform MUST have explicit Policy authority. Core MUST order the work before a decision as transform, advise, gate, and then the mandatory final evaluation by the Policy Kernel against current Policy. (`A-MED-5`; tier 1; enforced by: review)
- The Policy Kernel MUST remain pure and synchronous, and its low-level results MUST be only allow or deny. (`A-MED-6`; tier 1; enforced by: review)
- The result of a gate participant MUST only restrict the final Policy result. It MUST NOT create authority or satisfy a human decision. (`A-MED-7`; tier 1; enforced by: review)
- Credential injection MUST bind to the approved target, account, and action after the final allow. Participants MUST NOT receive secrets. (`A-MED-8`; tier 1; enforced by: `apps/nanocore/src/contract/tool-servers-serve-only-their-workers.test.ts` case "gets its secret with the call, and the Worker never gets it", review)
- Each operation MUST declare the participation modes and the provider kinds that it permits. (`A-MED-9`; tier 1; enforced by: review)

Participant bindings are Policy statements administered under [Policy Statements And Administration](policy.md#policy-statements-and-administration), with lifetimes governed by [Delegated Goal Domain And Statement Lifetime](policy.md#delegated-goal-domain-and-statement-lifetime).

The binding selects human escalation by default, continuation only for non-decisive work, or error. Continuation contributes neutral `not_applicable`.

- A timeout, a malformed result, unavailability, and an open participant circuit MUST remain explicit failures. Continuation MUST NOT manufacture allow or deny. Retries MUST stay within one bounded deadline. (`A-MED-10`; tier 1; enforced by: review)

### Mediation Acceptance

Immutable historical decisions remain evidence, not current grants. Deferred post-success Policy reactions do not authorize a present effect.

- An unauthorized transform, participant disclosure, Policy widening, or credential injection MUST be refused before release. (`A-MED-11`; tier 1; enforced by: review)
- A changed proposal, revision, or participant binding MUST invalidate earlier assessments and approvals. (`A-MED-12`; tier 1; enforced by: `apps/nanocore/src/runtime/team-tools.contract.test.ts` case "holds a Tool whose definition changed until an administrator accepts exactly that definition", review)
- The results of observing and advising MUST NOT become authorization. (`A-MED-13`; tier 1; enforced by: review)

The same policy decision may be enforced at multiple layers. Sandbox enforcement is still valuable even when permission policy already denies an action. Inside its Sandbox a worker has full permission; approval and audit apply to Gateway-mediated interaction with external systems at the Sandbox boundary and the Gateway, not to in-Sandbox tools or configuration, and native runtime permission prompts are not part of the permission model. Storage and network containment still apply at the Sandbox boundary. External routing follows [Sandbox](sandbox.md). [Routing](#routing) below owns the managed-supply route and REST exception; each crossing still requires its current Policy decision. Admission of that class does not exempt an action from policy-required approval or audit.

## Capability Mediation Boundary

A capability mediation component projects selected Core capability services into a worker environment when the runtime cannot call those services directly.

The component is communication substrate, not the agent runtime, worker-control path, or business-logic owner.

Mediation responsibilities may include:

- expose local capability endpoints to the agent
- establish or accept a secure connection according to the deployment strategy
- forward capability requests
- apply Core-owned transformer pipeline decisions
- support vault credential injection outside agent context
- forward audit metadata
- surface upstream failures as standard errors

A capability mediation responsibility is not a worker-control owner and not a worker agent. The two are separate also when one transport or process carries both. [Communication](communication.md#capability-mediation-boundary) owns the transport binding of this boundary.

- A capability mediation component MUST NOT choose models; decide provider fallback; own rate limits; decide which tools are visible or which capabilities exist or remain available; persist sensitive responses; own product, workflow, or approval state; decide permission policy; own credentials, metering, or usage attribution; or implement business logic. (`A-MED-14`; tier 1; enforced by: review)
- A capability mediation component MUST NOT own, inspect, authorize, synthesize, retry, or reinterpret worker-control traffic, or act as a relay for it. The same outer transport or process MAY carry a separately authenticated control plane, and this MUST NOT change which participant owns a decision. (`A-MED-15`; tier 1; enforced by: review)

## Capability Call

`CapabilityCall` is a conceptual record for one call through an agent capability route or gateway projection.

The record names the work that caused the call, the capability, the upstream service, the measured usage, the outcome and the time. Where a stored secret was used, it names only the reference of that secret.

The closed terminal `CapabilityCall` status vocabulary is:

```text
succeeded
failed
denied
aborted
timed-out
interrupted
unknown
```

- Every completed call MUST project exactly one of these terminal statuses. An implementation MAY use private non-terminal state while a call is active. (`A-MED-16`; tier 1; enforced by: `apps/nanocore/src/storage/usage-ledger.contract.test.ts` case "refuses conflicting attribution replays and enforces terminal finish CAS and restart recovery", review)

`interrupted` means execution is known to have stopped without a complete capability result. It does not prove whether an external effect happened. `unknown` means that, after a crash or loss of proof, the external effect result itself cannot be established. Only external inspection or reconciliation may establish what happened, and any later attempt is a fresh authorized request.

- An `unknown` call MUST NOT be replayed automatically. Neither `interrupted` nor `unknown` MAY be turned into successful completion or used to settle an uncertain external effect. (`A-MED-17`; tier 1; enforced by: `apps/nanocore/src/contract/approved-tool-calls-run-once.test.ts` case "is never sent again when the process ends while the tool server works on it", `apps/nanocore/src/runtime/team-tools.contract.test.ts` case "A-FLT-60: a repeat of a call whose end is unknown does not reach the server again", review)

## Relationship To Items

Capability call records are not a substitute for the item log.

- A product-visible capability call MUST produce item-backed events or be referenced by them, usually through a `tool-call`, `command-execution`, `artifact-event`, `knowledge-injection`, or status item. An infrastructure call MAY be recorded only as capability call, usage, and audit records. (`A-MED-18`; tier 2; enforced by: `apps/nanocore/src/runtime/team-tools.contract.test.ts` case "shows each call of the server once in the Thread, with how it ended and what Policy decided", review)

This rule keeps user-visible history in the item log while allowing high-volume infrastructure calls to remain out of the conversation transcript.

## Gateway Projection

The gateway provides stable local or protocol-level endpoints for LLM, MCP, tool, network, context, and credential-mediated calls while Core retains routing, policy, metering, audit, and rate-limit control.

The MCP Gateway contacts catalog servers over Streamable HTTP only. It never starts a stdio child, including for administrator discovery or a previously prepared call. Retained grants and history confer no authority to redirect a binding to a replacement endpoint.

Capability projection is independent from worker control.

## Routing

Agents see stable local or protocol-level endpoints instead of provider-specific routing logic.

NanoCore-managed supply and the upward interface remain Gateway-mediated; separately authorized non-LLM REST grants retain their existing network and credential contracts.

## Model Routing

`Logical Model` is the stable model name that a product surface, an Agent setup, or an internal role selects. It hides the Provider, the provider-native model, and the account that serve it.

`Provider Profile` is one authored supply entry for one model Provider. It holds the explicit model list. An endpoint, a credential reference, or an account binding depends on the Provider kind. Keyless profiles and subscription-bound profiles exist. [Core Concepts](core-concepts.md#coreserver) owns the scope that supplies it.

`Model Route` is the ordered set of route members that can serve one Logical Model, or a preset tier selection expanded on read from authored preset configuration and connected official Providers without rewriting authored configuration. Each explicit member names either one Provider Profile and one provider-native model, or another Logical Model. A Logical Model carries its stable ID, display name, ordered members, and routing strategy. Each invocation fixes one configuration snapshot, and each owning internal-role run or worker Turn fixes its root Logical Model ID and capability contract.

- A preset tier selection MUST use only connected Provider Profiles at their official endpoint and MUST read its candidate list from authored preset configuration, with no fallback list in code. A custom or local address MUST be reached only through an authored route member. (`A-MED-41`; tier 1; enforced by: `apps/nanocore/src/llm/gateway-shipped-routes.test.ts` case "never expands a custom, local, or non-official baseUrl profile into a preset tier", review)

A Worker's primary inference request uses the Turn's fixed root Logical Model. The Gateway refuses a primary request that names another model. A Worker request is auxiliary only when validated runtime information identifies prewarming, compaction or a runtime-native child request. It uses its own choice of Logical Model from those admitted for the Worker. Both kinds of request remain attributable to the Turn. Public Gateway calls, internal roles and infrastructure tasks such as Thread naming use their own admitted model selections. For primary inference, the [reasoning effort recorded on the Turn](protocol.md#turn-reasoning-effort) takes precedence over the requested effort. For auxiliary inference, the requested effort takes precedence. If only one value is present, the Gateway uses it. Fitting the effort to the serving model's capabilities leaves the Turn unchanged.

The Gateway owns member selection, retry, and failover for a Logical Model. The capability mediation component in a worker environment does not own them. The Logical Model and its contract stay fixed for the owning internal-role run or worker Turn.

- The Gateway MUST be the only owner of member selection, retry, and failover for a Logical Model. A Provider, an adapter, a runtime, or a worker MUST NOT add a second fallback path for inference that Core manages. (`A-MED-19`; tier 2; enforced by: `apps/nanocore/src/contract/a-turn-says-when-its-model-cannot.test.ts` case "a Worker and the Assistant explain HTTP %i to the administrator and a member", `apps/nanocore/src/contract/m6-provider-refusal-restart.test.ts` case "A-MED-19, A-MED-20 (#900): preserves closed provider refusal codes and safe presentation across real Core process restart", review)
- Where a route enables failover, the Gateway MAY move to another eligible member only before it releases output of the attempt to the caller ([Fault Tolerance](fault-tolerance.md#rules-by-fault-source)). The other member MUST satisfy the same fixed contract. (`A-MED-20`; tier 1; enforced by: `apps/nanocore/src/llm/gateway-execution.test.ts` case "does not repeat an already committed attempt", review)

Member availability is a current projection. Core computes it again for discovery, for each call, and after restart. A member whose supply is absent is unavailable. That state is not a configuration error, and it does not rewrite the route. A Logical Model with no available member stays a valid reference, and a request for it fails with a typed unavailable result.

- Core MUST NOT replace an unavailable Logical Model with a different one. (`A-MED-21`; tier 1; enforced by: `apps/nanocore/src/contract/fresh-server-defaults.test.ts` cases "never guesses a model for a custom or local provider (A-MED-21, A-MED-41)", "keeps the same reason when a member reads a Worker failure after admission (A-MED-21)" and "checks a requested name before the Agent allowance and keeps the Gateway default when disabled (A-MED-21)", `apps/nanocore/src/internal-agents/profile-resolver.test.ts` case "keeps an exact choice beside a compatible model when supply changes (A-MED-21)", review)

The `CapabilityCall` of the logical invocation retains the route lineage: each member that was unavailable at selection and each attempt. Product discovery shows the Logical Model only. Provider Profile, provider-native model, account, and member identity stay out of product discovery.

## Internal Role Tool Identity And Admission

Every internal-role Tool has one governed canonical semantic ID and the same mechanically derived model name wherever it is supplied. The operation-identity owner defines grammar, projection, length and collision checks. A Tool that projects an operation uses that operation's actual ID. Internal roles expose capabilities for their accepted product responsibilities; they do not acquire a general Worker harness by importing an installed MCP server's Tool catalog.

The following canonical verbs have these meanings; this is not an exhaustive list of accepted operation IDs: `search` returns bounded candidates; `read` resolves one exact target or source; `create` creates a schema-defined resource; `update` changes an exact resource under its owner's preconditions; `delete` requests the owner's explicitly defined removal or retirement; `start` requests an explicit mode handoff; `propose` submits a candidate for authoritative acceptance; `dispatch` requests execution admission; `respond` answers one exact owned request; `cancel` requests termination through the owning control contract; `request` creates an owned attention request; and `report` submits a state claim to its owner. A transaction operation may use `dispatch` only for a closed owner-defined typed transaction, never arbitrary commands or executable code.

- Broad verbs such as `manage`, `execute`, `act`, `mutate`, and `send_message` MUST NOT conceal target, effect, delivery, or authority. (`A-MED-22`; tier 1; enforced by: review)
- An internal capability implementation MUST preserve the admitted Core contract for schema, effect, scope, and required confirmation. The selection of an implementation MUST NOT widen the eligibility of an internal role. (`A-MED-23`; tier 1; enforced by: review)

A namespace is an organizational and semantic boundary, not a capability hierarchy. Admission of one exact ID grants neither sibling IDs, a wildcard prefix, other resources in the domain, nor authority over any concrete target.

- One canonical Tool ID MUST keep one semantic contract wherever it is reused. An incompatible target, output, authority, or effect requires a different resource or verb path. Revisions of the schema and of the implementation are separate evidence and MUST NOT be encoded as version suffixes in the ID. (`A-MED-24`; tier 2; enforced by: review)
- Tool projection MUST preserve the canonical semantic identity and the exact implementation evidence. A provider-facing name MUST NOT grant identity or authority. (`A-MED-25`; tier 1; enforced by: review)

Trusted server code binds every internal-role Tool to the authenticated actor and exact role, scope, audience, budget, confirmation, credential, and delegation context required by existing owners.

- The model MAY provide only operation arguments that the schema admits. It MUST NOT supply or widen the bound authority facts. (`A-MED-26`; tier 1; enforced by: `apps/nanocore/src/internal-agents/assistant-tools.test.ts` case "refuses a Workspace that the model names itself", review)
- Every concrete call MUST be authorized again against current Core state by its command or resource owner. (`A-MED-27`; tier 1; enforced by: `apps/nanocore/src/contract/approved-tool-calls-run-once.test.ts` cases "does not run when an administrator prohibited the Tool before the decision" and "does not run when the person of the Worker left the Workspace before the decision", `apps/nanocore/src/contract/tool-servers-serve-only-their-workers.test.ts` case "serves no Worker of a person whom Policy takes it away from, and still serves the others", review)

Tool presence means permission for the model to request an operation, not proof that the request is authorized, within budget, current, audience-safe, successfully applied, or settled.

- A read Tool MUST return only observations that are safe for the audience, with the required provenance and freshness. (`A-MED-28`; tier 1; enforced by: review)
- A consequential Tool MUST invoke the exact command or reviewed MCP adapter that its Core capability owner admitted, and it MUST return that owner's authoritative outcome, also when an external effect is unknown. (`A-MED-29`; tier 1; enforced by: review)

The check of the destination immediately before publication is A-POL-117 in [Policy](policy.md).

The complete visible Tool set is selected in deterministic order from the server-resolved entry path and its authored resource selection, never by inspecting the current message. Every operation follows the owning entry's fixed Core order, regardless of whether its implementation is local or MCP-backed. Membership and order remain fixed while the run is active, and a different entry path carries its own fixed exact set. Workspace-selected resources do not become user-specific Tool membership; current actor checks remain at each call.

Absence is reserved for unreachability, not rarity. When current state refuses a present Tool, the owning Core contract returns a typed bounded reason as the Tool result so the model can explain the boundary and an admitted remedy.

- A Tool MAY remain present when its worst case is contained by read-only, proposal-only, or approval-gated execution. (`A-MED-30`; tier 1; enforced by: review)
- A request for a Tool of another entry path MUST produce a proposal for a new Thread on that path. It MUST NOT produce a false refusal or a silent admission. (`A-MED-31`; tier 1; enforced by: review)

Approval and Thread creation remain with their existing owners; this rule only fixes capability routing.

Tool admission is created when trusted entry-path resolution selects the exact ordered set, remains immutable during the active run, and terminates with that run. Only a new bounded run resolves current admission again; a later provider round trip in the same run cannot change membership. Restart reconstructs the set from the current entry path and authority owners; there is no durable Tool-set snapshot or authorization cache.

Missing factories and alias collisions fail closed before provider projection. Stale, denied, conflicted, unavailable, unknown, or recovery-required calls return the owning typed result when safe.

- The failure of a dependency MUST NOT widen admission, expose the existence of a restricted resource, or infer success. (`A-MED-32`; tier 1; enforced by: review)

The capability boundary explicitly rejects wildcard grants, namespace-derived authority, model or user Tool registration, a broad permanent model-visible catalog, opaque universal environment Tools, per-message Tool selection, decode-time masking or provider Tool-choice controls as permission boundaries, provider aliases as authority, Tool presence as authorization, raw internal failures in model context, and durable Tool-set authority.

## Transformer Pipeline

The agent capability path may change a request before an upstream call and a response after it, for example to choose the model route, to redact, to resolve a secret reference or to normalize usage and errors.

Transformer decisions should be auditable without leaking secret values or sensitive provider-native payloads.

## Rate Limits And Budgets

The gateway is the enforcement point for capability rate limits, usage budgets, provider quotas and cost controls. Where such a control does not exist, the contract of its owner says so.

`Budget` is an authored limit on measured consumption inside one attributable scope, such as one capability route or one Turn. A Budget names its scope, its unit, and its limit. It uses the units and the attribution that [Evidence](evidence.md#usage-and-metering) owns.

- A Budget MUST have one scope, one unit, and one limit that Core owns. Core MUST NOT evaluate a Budget in one unit against a measurement in another unit. (`A-MED-33`; tier 1; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-MED-16/33/34/36, A-EVD-8/20: enforces Workspace llm.decision 2,000/UTC-day last-unit admission, replay at capacity, restart durability, UTC rollover, and Server fail-closed refusal", review)
- Core MUST be the only authority for a Budget. An executor, an external platform, an adapter, or a worker MUST NOT set, raise, or reset one ([Architecture](architecture.md#compute-and-harness-neutrality)). (`A-MED-34`; tier 1; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-MED-16/33/34/36, A-EVD-8/20: enforces Workspace llm.decision 2,000/UTC-day last-unit admission, replay at capacity, restart durability, UTC rollover, and Server fail-closed refusal", review)

Enforcement is a Policy projection at the mediation boundary. [Policy](policy.md) owns that authority.

Each Budget's owning contract states the unit, the scope, the measuring producer, the enforcement point, the missing-measurement behavior, and the restart durability. The owning contract states whether new consumption is refused while its measurement is missing. The raw model output bound of a Turn refuses further inference. The owning contract states whether the measurement survives restart. A process-local counter is allowed.

- A missing or unknown measurement MUST NOT produce a claim of exhaustion or a reading of zero. (`A-MED-35`; tier 1; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-MED-16/17/35/36, A-EVD-14/20: verifies Worker raw-output exact last byte, +1 overflow, crash/restart unknown authority refusal, unmetered completion, and idempotent replay across restart", review)
- Core MUST NOT present a measurement that does not survive a restart as a durable limit. (`A-MED-36`; tier 1; enforced by: `apps/nanocore/src/storage/m8-accounting-and-evidence.contract.test.ts` case "A-MED-16/33/34/36, A-EVD-8/20: enforces Workspace llm.decision 2,000/UTC-day last-unit admission, replay at capacity, restart durability, UTC rollover, and Server fail-closed refusal", review)

An exhausted Budget does not change accepted results. More work needs a new decision through [Human Attention](work-model.md#human-attention). A choice of scope, priority, or a permitted model is an Elicitation Gate. A decision that authorizes more spending is an Approval Gate. A retry after exhaustion is a new authorized request.

- Core MUST NOT offer a generic override of an exhausted Budget. (`A-MED-37`; tier 1; enforced by: review)

### Governed Repair Calls

Bind the authenticated repair role, original actor, model call and attempt to a [kernel execution step](storage.md#server-storage-owners) at entry. Use the Gateway planner, final Policy and Vault checks, and a kernel-accessible credential. Reserve the applicable call allowance atomically across callers before provider contact. Complete or inspect this invocation using kernel Audit and steps even when Thread, Turn, capture and Server work storage are unavailable. Ordinary calls keep their work-owned evidence.

The `repair.model-call` Policy grant of the kernel is the repair allocation. Its scope is Server, its unit is one model Call and its window is the UTC day. The limit defaults to 10. An administrator can change it through a governed Policy edit. Use the grant's existing Policy approval and its Audit record.

In one kernel write transaction, recheck the current grant, count committed Server repair reservations in the current UTC day, and, if capacity remains, commit the existing `reserve` step under the original repair entry for that invocation and attempt. The first committed reservation authorizes exactly one Provider contact. After a lost ACK, inspect the original step. Replay uses the original result and authorizes no additional contact. Refuse contact when authority or available allowance cannot be proved.

Once an ordinary shared Budget owner exists, it must count repair reservations against ordinary capacity. For an allocation across owners, hold ordinary capacity under the original request ID and enable the allocation only on the matching receipt. Inspect that ID after a lost reply.

Only the repair role may use this kernel evidence path. A denial makes zero provider calls. A lost response consumes the reservation. Return the result to its original invocation and require governed steps for mutations. Record the outcome in [kernel Audit and steps](evidence.md#audit-source-of-truth). If terminal Audit cannot commit, withhold success.

## Usage Metering

[Evidence](evidence.md#usage-and-metering) owns `UsageRecord`, capability-call usage units, usage attribution, system-wide measurement, and `AuditEvent` governance projections across Core. Mediation carries the capability gateway's obligation to produce usage and audit metadata for a `CapabilityCall`.

## Invariants

Mediation is not the same as the capability flags of a server or the declarations of agent supply.

- Gateway-mediated calls SHOULD keep the Workspace, Thread, Turn, Item, Agent, Worker launch, capability call, request, usage, Vault reference, transformer, and error context where practical. (`A-MED-38`; tier 2; enforced by: review)
- Secret values MUST NOT appear in prompts, Item payloads, context packages, audit records, usage records, or normal Workspace files through the capability path. (`A-MED-39`; tier 1; enforced by: `apps/nanocore/src/contract/tool-servers-serve-only-their-workers.test.ts` case "gets its secret with the call, and the Worker never gets it", `apps/nanocore/src/contract/stored-secrets.test.ts` case "never appears in a reply, in the process output or in a file of the Data Root", review)
- Runtime, sandbox, storage, and workspace-sync measurement that does not come from the Gateway MUST follow the [Evidence](evidence.md#usage-and-metering) boundary. It MUST NOT be represented as an agent-capability-mediated call unless it is one. (`A-MED-40`; tier 1; enforced by: review)

## Agent Capability vs Feature Discovery

Feature discovery may report which server or client features are available. Despite sharing the word "capability", feature discovery is distinct from agent capabilities and does not route, supply, meter, rate-limit, or mediate privileged worker calls.
