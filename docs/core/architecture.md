---
status: Accepted
---
# Core Architecture

This document owns the stable App/Core/Agent layer boundary, the split between Core coordination and agent execution, the adapter translation boundary, internal Core role boundaries, and the workspace-service boundary.

This document does not own package layout, App API endpoints, protocol or database record shapes, storage backends, communication transports, internal Agent runtime mechanics, runtime session continuity, deployment topology, agent-native protocols, provider mappings, launch commands, or sandbox backend details. Internal Agent runtime mechanics means the role-agnostic bounded execution substrate used by model-using internal roles.

## Purpose

OpenKit coordinates work across changing product surfaces, agent runtimes, adapters, stores, and deployment shapes. This model fixes which layer may decide, execute, translate, and commit product truth so those implementation choices can evolve without creating competing authorities.

## Principles

- Core coordinates and governs work; agents execute work; adapters translate between Core semantics and runtime-native operations.
- Only Core validates and commits durable product truth. Apps, channels, internal roles, adapters, and runtimes may submit inputs, decisions, candidate records, results, or evidence through an owning Core contract.
- Apps, channels, Skills, CLIs, and API clients are governed projections over Core contracts rather than independent workflow or state owners.
- Runtime-native commands, events, sessions, provider payloads, and diagnostics remain behind the adapter boundary unless another Core aspect deliberately promotes a stable product projection.
- Core storage and an Agent Runtime are separate effect domains. A local transaction can commit Core truth, but it cannot make an external process, provider, sandbox, repository, or network effect atomically commit with that truth.
- Deployment, storage, and release-artifact choices preserve the Core semantic invariant stated below; they select placement and packaging, not product meaning.
- Workspace services expose governed Core contracts rather than raw storage, provider, sandbox, or adapter internals.

## Compute And Harness Neutrality

NanoCore MUST remain neutral to compute substrate and agent-harness location. NanoCore integrates platforms directly; NanoHost is one first-party resource platform and a peer of external platforms, never a mandatory intermediary. Governance stays at each integration boundary. Each integration MUST declare its actual capabilities and limitations, and Policy MUST refuse placement that cannot satisfy the Workspace's required constraints. OpenKit retains the authority, Knowledge, BWM, MCP, and Skills plane across placements. The [neutrality decision](legacy:docs/decisions/20261020-compute_and_harness_neutrality.md) records the reason and delivery timing.

OpenKit borrows external standards' resource structure and naming, but its specifications MUST define record meanings, what receipts prove, and sufficient cleanup evidence. Adapters MUST remain thin and replaceable; compatibility is a pinned, tested subset, not a promise to follow external API evolution.

Core MUST retain scheduling and management authority over admission, placement, start, stop, cancellation, budgets, and deadlines; external platforms are its executors. OpenKit MUST retain user-data ownership with Core as the system of record; adapters MUST return user data to OpenKit storage, and Core MUST refuse platforms that cannot return the data required by the work.

A platform that gives OpenKit an environment, such as a container, a microVM, or a machine with its own operating system, integrates through the environment provider contract and the Worker Shim contract behind the execution backend port. The shim pulls over one authenticated session. On NanoHost it can pull over the Host relay. A platform that runs its own agent loop implements the execution backend port directly. For environments using the provider and shim contracts, the adapter declares how its Worker stops and the provider declares how absence is proved. A weaker declaration changes the failure domain and does not block the integration.

## Architecture Shape

OpenKit uses an `App + Core + Agent` architecture.

```text
App / Channel
  <-> Core
      <-> Agent Adapter
          <-> Agent Runtime
```

### App And Channel

An App or Channel is a user, operator, integration, or automation interaction surface. This layer includes user interfaces, API clients, remote MCP as the user-facing agent channel over the same operations, the operator CLI as the administrator channel, end-user Skills and CLIs, messaging channels, and automation entry points. These are governed projections under [Doctrine](doctrine.md), not independent operation owners.

Apps and channels submit intent and commands through public Core contracts and render Core-owned records and projections. They must not reach into storage, adapters, or runtimes; redefine Core concepts; or maintain private workflow truth.

### Core

Core is the coordination and governance plane. It owns admission and routing, scheduling, Core-owned product-record lifecycle transitions, policy and approval gates, durable record validation and commit, storage coordination, and product-safe projections.

Core may coordinate context, capabilities, workspace changes, evidence, audit, and usage through their owning aspects. It must not absorb coding, research, browser operation, shell execution, long-running tool loops, or other heavy domain execution merely because it supervises that work.

When Core cannot prove whether an external runtime effect occurred, it may preserve the accepted lineage and expose an interrupted or uncertain outcome that requires inspection or a new authorized attempt. It must not guess, duplicate the effect, or create a settlement workflow solely to hide that boundary.

Core expresses its authority over execution as desired state: which Sandbox incarnation is present, which Workers run, and which Turn is interrupted. The delegated parts converge on that state and report what they observe. A report is evidence; Core alone decides admission, exclusion, release and replacement. [Fault Tolerance](fault-tolerance.md#planes) owns the split between facts that hold during a doubt and views that are replaced.

Core has three Server storage responsibility levels under the [Control Kernel and Service Storage decision](legacy:docs/decisions/20261120-control_kernel_and_service_storage.md).

- The **Control Kernel** owns the common transactional facts that Core needs to govern and repair accepted work. It owns identity, current grants and revocation, admission, attempts, input obligations, and their deciding evidence.
- **Core Services** own required product contracts with independent state. When a service loses its state, Core reports affected routes as degraded and holds their effects. Unaffected kernel operations stay available.
- A **Core Extension** owns its integration-specific state and lifecycle. It submits bounded evidence to typed Core operations. Core checks that evidence and decides effects. Each owner keeps its native state and database handles private.

A backend fact belongs in the kernel only when it has one meaning across NanoHost, OpenAI Agents and the E2B mock and changes a kernel decision. Declare adapter capabilities in code or configuration. Revoke the grants actually issued, including the case where a hosted Turn has no Worker token.

Kernel readiness MUST precede service and extension recovery. Kernel sign-in, Audit, token revocation, and the [governed repair call](mediation.md#governed-repair-calls) MUST work without those owners. [Storage](storage.md#server-storage-owners) maps these responsibilities to the Server stores.

### Agent Adapter

An Agent Adapter consumes an already authorized and resolved assignment and translates between Core operations and one runtime's native invocation, control, results, and evidence.

An adapter must not choose product policy, schedule work, own review or workspace-apply decisions, allocate canonical product identity, commit or terminalize Core-owned state, or define public product behavior. Runtime-native details must end at this boundary.

Adding an agent runtime must not require runtime-specific branches in Core product behavior, workflow, policy, governance, or canonical record schemas. The concrete profile, adapter, image, process harness, and conformance mechanics remain implementation contracts outside Core.

The Worker Shim keeps the developer onboarding record for adopting a resident adapter. That record states how a further runtime is registered and selected. It stays independent of Gateway refusal hints.

### Agent Runtime

An Agent Runtime performs bounded heavy execution under the supplied assignment and authority. It may produce candidate output, evidence, native session state, and effect requests through its adapter.

Runtime durability preserves useful working bytes independently of a replaceable execution resource. Container or VM technology remains behind the execution boundary; retained storage and image selection MUST NOT turn NanoCore into a backend-specific VM manager. Runtime durability does not make runtime-native state authoritative for Core product records. A runtime must not write Core-owned product state directly or bypass the adapter and Core validation boundary.

### Environment Provider And Worker Shim

Execution has two delegated control roles beside the Agent Adapter.

| Part | Trust position | Owns |
| --- | --- | --- |
| Environment provider | Outside the Sandbox, trusted by Core | The presence and absence of a Sandbox incarnation, its edge, its Volume attachment, and the proof of absence |
| Worker Shim | Inside the Sandbox, in the trust domain of the work | The start and stop of Worker processes, the Agent Adapters, and the reports from inside |
| Worker | Inside the Sandbox, not trusted to stop | Heavy execution through its Harness |

In environments that use the Worker Shim contract, the shim is the one OpenKit control process inside the environment. It pulls over the authenticated session. Its reports are evidence. Release requires proof beyond the shim report. When the provider owns an outside stop unit, it can remove the Sandbox incarnation if the Worker or shim cannot be proved stopped. A bare-metal environment without out-of-band control may declare no outside stop unit. In that case exclusion stays held pending proof. [Runtime Model](runtime-model.md#environment-provider-and-worker-shim) owns the contracts as a model, and [Sandbox](sandbox.md#long-running-sandbox) owns the Sandbox incarnation and the Worker.

## Workspace Services

Core may expose governed workspace services for knowledge, artifacts, capabilities, vault mediation, audit, usage, and other workspace-scoped facilities. Each service retains the authority of its owning Core aspect and must not become a raw internal-storage or provider escape hatch.

### Generative Apps

[Generative Apps](generative-apps.md) owns Light App, Generative Kernel, Generative UI, and their agent-first composition. Core services admit schema and data changes, expose semantic discovery and general data operations, and bind presentation actions to their existing owners. Agents understand, compose, and propose; Apps render. A Light App's Kernel is its durable data authority, while UI may also use ordinary product records or external results independently.

These services reuse existing storage, capability, Agent supply, Policy, Vault, and Audit boundaries. Neither Plugin installation nor a generated widget grants authority or creates an execution runtime. Concrete producer allocation, persistence, resource interfaces, and publication are implementation contracts.

## Observation And Agent-Assisted Improvement

Agents may use governed work records and diagnostic projections to investigate failures, evaluate outcomes and propose improvements. Operational telemetry is optional, potentially incomplete diagnostic information; it never becomes product state, permission, audit or acceptance authority ([Evidence](evidence.md#telemetry)). Existing work and evidence owners retain creation, retention and termination semantics. Missing or contradictory observations remain explicit and cannot authorize reconstruction of a successful effect.

Product operation through an App, Skill or API remains separate from an external engineer-authorized host or repository action. Co-locating an observer, testing Agent or maintenance tool with Core transfers no privilege. A repair follows the existing command, work and release owners; observation does not create an automatic repair runtime. Whether execution is driven internally or externally, completion requires the actual owned result, not an Agent claim or the absence of error logs.

## Internal Core Roles

Core may use lightweight internal roles for coordination. These roles remain inside Core, are not Agent Runtime entries, are not worker-agent supply, and are not user-selectable worker execution tools. A role whose owning contract admits direct conversation MAY appear as a product conversation target, but the selection addresses the Core role and never exposes or creates a worker Agent, Sandbox participant, Harness, Sandbox, or native process.

| Role | Stable responsibility | Prohibited ownership |
| --- | --- | --- |
| Core Assistant | Personal Assistant for private replies, clarification, state-query, triage and a bounded management entry using current user authority. The [shared conversation decision](legacy:docs/decisions/20261015-shared_conversation_and_single_agent_threads.md) names a shared-Chat agent as a Workspace role without personal context or administration Tools. | Independent privileged identity, non-trivial worker execution or long-running workflow progression. |
| Workflow Coordinator | Bounded structured decisions for workflow routing, worker selection, and semantic worker-context composition. | Durable mode state, workflow side effects, Goal planning or stopping, context materialization or delivery, heavy execution, or direct Knowledge Store ownership. |
| Coordinator | Proposes Plans for one Goal. Admits ordinary Tasks within the exact approved Plan. [Work Model](work-model.md) owns Goal Mode composition ([decision](legacy:docs/decisions/20261002-goal_redesign_rulings.md)). | Unapproved material commitments, independent execution authority, or final acceptance of Goal completion. |
| Knowledge Manager | Agent role for source-cited answers and authorized writing, integration and organization of Memory and Knowledge. Maintains the bounded notebook overview for working agents. | Overall workflow progression or final worker-context authority. |
| Task Evaluator | Reserved direction for governed evaluation of outcomes, verification, and improvement proposals. | Current worker execution or an unpromoted concrete evaluation architecture. |

Each model-using internal role has its own work records and usage accounting through the existing owners. A requesting call supplies lineage, not the role charged for that work. Administration is the Core Assistant's bounded management entry, not another role.

Internal roles may produce decisions or proposals only through normal Core services and records. They must not create private workflow, knowledge, evaluation, or product-state authorities.

NanoCore MUST own one interception mechanism at its mediation boundaries, with Policy-bound observe, advise, gate and transform participants. A participant may be an agent, deterministic engine, model, external service or human; its output cannot create authority. Existing effect owners and the final Policy Kernel check remain decisive. The [BWM support decision](legacy:docs/decisions/20261018-bwm_support_and_information_consolidation.md) records the design.

Product target selection and runtime placement are independent. A product surface may select an internal role, Agent supply and profile, logical model preference, and Thread or explicit new-work action. Core alone resolves that intent to Core-local execution or worker placement; product surfaces do not select Provider routes, Sandbox participants, Harnesses, Sandboxes, RuntimeTargets, or native processes.

## Boundaries And Non-Goals

- Architecture does not prescribe packages, processes, services, endpoints, tables, files, protocols, or deployment units.
- Architecture does not make every runtime capability a stable Core feature; unsupported operations remain unsupported until an owning contract is accepted and implemented.
- Architecture does not make internal roles worker runtimes or require an agent where deterministic Core code is sufficient.
- Architecture does not define workspace object lifecycles, workflow algorithms, storage layout, transport recovery, sandbox containment, or provider behavior; their owning aspects retain those decisions.
- Architecture does not promise cross-domain atomicity, high availability, transparent failover, or automatic recovery for every external effect.
- Future workspace services do not authorize speculative entities, generalized workbenches, or parallel governance systems.

## Invariants

- Only Core MAY validate and commit durable product truth; every other layer MUST submit through an owning Core contract.
- Apps and channels MUST NOT become a second source of workflow, policy, identity, review, storage, or lifecycle truth.
- Agent adapters and runtimes MUST NOT write, terminalize, or reinterpret Core-owned product state directly.
- Runtime-native commands, events, sessions, provider details, and evidence formats MUST remain behind the adapter boundary unless another Core aspect promotes a stable projection.
- Core MUST NOT claim atomic completion across its durable store and an external runtime effect without an owning contract that supplies real proof. An unprovable outcome MUST remain explicit rather than being repaired by inference.
- Adding an agent runtime MUST NOT add runtime-specific product, workflow, policy, governance, or canonical-schema branches to Core.
- Internal Core roles MUST remain inside the coordination plane and MUST NOT maintain private product or workflow state.
- Directly addressing an admitted internal role MUST remain a Core-local conversation projection and MUST NOT convert that role into worker Agent supply or runtime placement.
- Role, Agent, Sandbox participant, Harness, and Sandbox MUST remain independent axes; co-location or a shared physical binding transfers no identity or authority among them.
- The NanoCore-user, NanoCore-NanoHost, and NanoCore-Worker-Agent interaction boundaries MUST remain stable while the internal Agent loop, internal-role assembly, Goal scheduling, Goal worker pinning, and placement remain private changeable NanoCore strategies; those strategies MUST NOT leak role or Goal semantics or runtime identities across those edges.
- Workspace services MUST expose governed Core contracts and MUST NOT expose raw storage, credentials, provider clients, sandbox control, or adapter internals.
- Deployment placement, storage backend, and release artifacts MUST NOT change the Core semantics of workspace, thread, turn, item, artifact, approval, agent, Worker launch, knowledge, vault, audit, or usage. This includes their ownership, policy authority, review semantics, trust boundaries, audit meaning, and usage attribution.
- A part inside a Sandbox MUST NOT be the only proof of a stop or of an absence.
- The environment provider and the Worker Shim MUST converge on desired state from Core and MUST NOT become a second source of admission, placement or lifecycle truth.

## Relationships To Other Core Aspects

Core Concepts owns the shared product objects and identifier semantics; Identity owns actors, authentication, and membership; Work Model owns user-facing work meaning and, through Agent Workflow, workflow progression; Runtime Model owns execution lifecycle and continuity; Communication owns command, event, streaming, and transport bindings; Storage owns persistence and data-source boundaries.

Agent Supply owns selectable agent profiles and readiness; Mediation owns governed runtime capability supply; Policy, Sandbox, and Vault own authorization, containment, and credential boundaries; Knowledge and Evidence own their respective workspace services and records.

Architecture constrains how those aspects compose. It does not redefine their objects, records, algorithms, or implementation projections.
