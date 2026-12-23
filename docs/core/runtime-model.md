---
status: Accepted
---
# Runtime Model

This document defines OpenKit runtime semantics.

This document owns how agents, profiles, runtimes, Sandbox participants, turns, and items relate during execution, including the execution-substrate lifecycle that binds runtime effects to those product owners.

This document does not own agent-native protocols, process launch arguments, database tables, app endpoints, complete agent setup fields, agent capability routing, permission policy, sandbox containment, or reusable knowledge semantics.

It explains the execution model without making runtime-native details part of the core product model.

## Purpose

OpenKit must support many concurrent agents for one user, from short interactive tasks to long-running work that may last for days.

A single user request, instruction, automation, or cron trigger may involve one agent, many agents in parallel, agent handoff, implementation and review loops, or later refinement after a deliverable is produced.

The runtime model keeps those workflows inside the stable `Workspace -> Thread -> Turn -> Item[]` backbone instead of introducing a parallel suite of run objects.

## Principles

- A Worker Turn names an Agent. It can wait for dispatch without a Sandbox participant. Sequential Turns in the same Thread may reuse a resident participant. Core-local service Turns need no participant.
- Runtime details may be observed through items, artifacts, audit, and summaries, but private runtime state is not the user-facing work model.
- Core schedules work at thread and turn boundaries before it reasons over runtime-native task graphs.
- Runtime placement and backend selection are projections; they must not change the stable `Workspace -> Thread -> Turn -> Item[]` backbone.
- Sandbox participants may preserve warm state, but warm state is not knowledge unless Core extracts, reviews, and records it through the knowledge boundary.

## Substrate Doctrine

These four rules govern every execution substrate Core will ever admit, not one implementation of one. They exist here because each was previously re-derived in more than one place, and a doctrine that is re-derived is a doctrine that drifts.

**An execution substrate collects execution facts; Core accepts product facts.** Between those two verbs there is a third that must never be silently merged into either: normalization. Turning runtime-native activity into OpenKit record shapes is adaptation, and it happens where the runtime-native detail lives. Normalized output is therefore a candidate claim, and Core's acceptance is a separate act of verification that may reject it. A substrate MUST NOT normalize, and a normalizer MUST NOT accept.

**Push work down, not authority.** A substrate may hold effects, bytes, caches, materializations, and processes that Core no longer touches, and none of that makes it a decision owner. It owns exactly one authority: the truth about its own local effects. Only the substrate can prove that an effect it accepted reached a definite result, so Core MUST accept that proof and MUST NOT infer it — and that authority is non-transferable in the other direction too, because the substrate MUST NOT extend it into product meaning, terminal status, permission, review, or completion. An unprovable local effect is therefore a substrate-level failure, not a product-level guess.

**Move bytes, not truth.** A substrate may move, stage and buffer bytes under their storage owner, and discard only bytes whose retention/deletion owner permits it; no byte becomes product truth by arriving. Evidence is the sharp case, because evidence is bytes that look like truth: evidence MAY explain a decision and MUST NOT make one. No readiness, capacity, recovery, review, or terminal decision may depend on a substrate's private forensic record. Current owner-defined storage identity and attachment checks are operational preconditions, not forensic evidence promoted into authority.

**Buffer what you produce; never cache what you were granted.** A substrate MAY hold bounded quantities of the facts it produces while they await acceptance, because those bytes are not yet truth and holding them costs nothing but space. It MUST NOT cache the authority it received. A cached authorization, policy decision, capability grant, or lease state turns every stale read into a decision made on old truth. Where a substrate legitimately needs to act without asking again, the correct instrument is an immutable grant with an explicit deadline, which is not a cache and MUST NOT acquire invalidation, refresh, or fallback semantics.

## Boundary

The runtime model owns:

- the distinction between agent, profile, runtime, and Sandbox participant
- how turns are assigned to Sandbox participants
- how execution substrates are created, admitted, observed, interrupted, terminated, cleaned, recovered, or replaced
- how one private execution-substrate epoch may host multiple distinct Sandbox participants from distinct Threads while retaining one failure and cleanup boundary
- how substrate liveness and assignment relate to Sandbox participant continuity and Turn execution
- how runtime observations become items, and the separation between collecting, normalizing, and accepting them
- how multi-agent work is represented without `AgentRun` or `TaskRun`
- which runtime details remain private implementation data

The runtime model does not own:

- app read models
- agent-native task graphs
- native provider payloads
- process handles, container IDs, SSH sessions, or mediation wire formats
- complete sandbox, permission, knowledge, or storage schemas

## Core Relationship

The execution relationship is:

```text
Agent
  contains AgentProfile[]
  supplied through AgentManifest
  selected through AgentCatalog
  executed by Runtime
  connected through Sandbox participant
  assigned to Turn
  observed through Item[]
```

The communication and storage relationship remains:

```text
Workspace -> Thread -> Turn -> Item[]
```

These two relationships meet at a Worker Turn. The Thread names the prior run report that provides continuity. T1 records the participant for this run. A resident participant serves one Thread and runs at most one Turn at a time. The Thread can resume from its report after that participant leaves. A Core-local workflow or Assistant service that owns no Worker, scheduler, Sandbox, or runtime effect can produce a Turn without a participant under `protocol.md`.

## Agent

`Agent` is the schedulable supply unit available to Core.

An agent answers what Core can choose for a turn. It provides identity, runtime binding, deployment mode, transport contract, profile set, capability summary, readiness summary, sandbox summary, permission summary, and policy summary.

Agent is not the raw adapter, process, model provider, tool server, sandbox backend, thread, or user-visible conversation.

## AgentProfile

`agent-supply.md` owns the `AgentManifest` and `AgentProfile` definitions. Runtime consumes their resolved projection before creating or reusing a Sandbox participant.

The selected profile may influence runtime inputs but cannot expand the parent agent policy.

## Runtime

`Runtime` is the execution substrate that materializes and manages Sandbox participants.

A runtime may execute agents:

- in a local container
- in WASM
- in a microVM
- through a remote agent service
- through a managed sandbox provider
- through a future runtime service

Runtime owns execution lifecycle and infrastructure concerns such as startup, liveness, interruption, recovery, sandbox attachment, workspace materialization, artifact and workspace-change collection, and capability-plane connectivity. Workspace changes are collected by a read-only scan from outside the Sandbox, at Turn end, at Sandbox participant release, and before a successor uses the same work volume, without stopping the running worker. Collection happens while the work runs, so loss of the Sandbox, the Harness or native history does not lose the collected work record; [Fault Tolerance](fault-tolerance.md) defines complete collection and how incomplete collection is reported.

Runtime is separate from permission. Runtime may enforce sandbox constraints, but authorization decisions belong to the Policy model.

## Worker continuity

A Thread carries one binding with the current run, the reference to the native conversation and the prior reporting run. To resume, read the original report and the T1 admission for that run. They pin the launch ID, package, storage reference, work slot, attachment generation and native digest. A new run can use the prior report until its own first report. Only a report for the current run and Harness kind can advance the binding. Keep a late report as history.

The `launch_` identifier names an immutable launch. The wire field `launchId` retains that meaning in evidence, Worker control, packages and Vault scope. It has no product record, status, event or separate lifetime. Each Worker Turn stores only the run reference for the original admission. Its admission identifies the exact participant and physical generation.

A Sandbox participant owns membership and current run occupancy. JOIN and BIND reserve a place. A successful start occupies a Turn slot. Only clean terminal inspection, close or physical proof covering that member releases it. Keep a closing member exclusive until release. A Harness handle supplies the native proof and sequence. Removing it leaves the Thread report intact.

## Runtime Placement Boundaries

Worker admission resolves the exact selected retained environment before placement. Runtime residency remains backend-private and replaceable; public environment identity is not a Harness, Sandbox participant, attempt or Epoch identity. Selection preserves the existing execution-backend port and independently admitted grants.

The in-Sandbox Harness topology below describes the NanoHost realization. An external harness may run its agent loop and retain native state separately from its executor Sandbox. [Architecture](architecture.md#compute-and-harness-neutrality) owns direct NanoCore integration and placement constraints; this topology does not require an external platform to run through NanoHost.

NanoHost runtime placement decomposes into four distinct private projections:

- a Sandbox runtime projection identifies one containment and aggregate-resource boundary whose conversation-context, Workspace-write, or security and adjudication isolation level remains owned by `sandbox.md`;
- a Harness runtime projection identifies one declared native-runtime adapter, its liveness, supported Sandbox participant operations, and bounded open-session and active-Turn capacity inside that Sandbox;
- a Harness handle records the exact native conversation digest and sequence for one launch
- an execution attempt binds one active Turn to its fresh authority, inputs and participant.

The Sandbox runtime projection is a Sandbox incarnation, and the runtime host instance of a Harness handle is a Worker incarnation. Core issues the identity of each once, before the effect that creates it, and never reuses it. The Worker Shim of the Sandbox incarnation starts and stops Worker incarnations. [Sandbox](sandbox.md#long-running-sandbox) owns both terms. The shared long-running Sandbox is the base placement, and one Worker in one Sandbox is the restricted placement ([Sandbox Scope](sandbox.md#sandbox-scope)).

The Sandbox, Harness, and Harness handle projections remain inside the NanoCore-process backend adapter, alongside Core's separate attempt grant. These projections MUST NOT be collapsed into one backend record. A Sandbox MAY host multiple compatibility-keyed Harnesses, and one harness process runs exactly one harness session of one Thread. Sharing placement MUST NOT merge Core identity, Thread affinity, native conversation context, authorization, sequence, interruption, output, evidence, or terminal outcome. Bounded active Turns may execute concurrently only across distinct Sandbox participants and Threads under Harness and Sandbox capacity; a Harness is not an Agent, Thread, workflow owner, scheduling authority, or product conversation.

Core persists the separately admitted Turn attempt and immutable preparation inputs before preparation effects. Backend preparation then proves Sandbox and Harness readiness and exact Harness handle; submit requires the persisted immutable launch package, accepted Workspace baseline, and fresh launch authority. An idle Sandbox participant may retain continuity and open-session capacity without retaining an execution attempt or authority to start work. Each new Turn receives current admission independently of any warm placement.

A clean terminal inspect releases the active Turn place for the exact run. Interrupt and dirty inspect keep the place occupied. An idle participant retains its open-session place until close or proof of physical removal. Closing a handle leaves compatible siblings resident on a shared host. Harness or Sandbox termination stops new admission and settles each participant independently.

A missing, stale, conflicting, or unprovable binding blocks admission or reuse. Restart may adopt only the exact surviving Sandbox, Harness, runtime host instance, Sandbox participant, native conversation, Turn, attempt, authority snapshot, and sequence under an accepted proof contract. A restarted host is not the surviving instance. Otherwise cleanup and a fresh authorized request replace continuity without rewriting the prior attempt, and the successor Sandbox participant resumes the retained native conversation or fails explicitly. An unproved stop of a Worker in a Sandbox follows the [drain and recycle rule](sandbox.md#draining) for that Sandbox incarnation. If the incarnation is not proved absent by the original delete deadline, cleanup widens to the owning execution-substrate epoch.

Observable conformance requires one runtime inventory to distinguish all four projections, one Sandbox to distinguish compatibility-different Harnesses, an idle Sandbox participant to hold no active-Turn attempt, exact local close to preserve compatible siblings, and every concurrently active Turn to retain its own Thread, Sandbox participant, attempt, authority, and terminal outcome.

## Turn

`core-concepts.md` owns the `Turn` definition. The lifecycle contract owns the durable Turn lifecycle, Core Workspace Runtime owns its transitions, and `protocol.md` owns the public trigger and projection vocabulary. Runtime owns assignment: a Worker Turn can wait in the queue without a participant, T1 admits the exact run, and an internal role Turn does not acquire a Worker place.

Execution metadata belongs on the turn, Sandbox participant, item payloads, artifact records, approval records, or implementation telemetry ([Evidence](evidence.md#telemetry)).

## Item

Runtime observations that require stable communication, replay, audit, approval, artifact lineage, or user-visible history are persisted as `Item` records under the Core Concepts definition.

Agents and adapters translate user-visible or protocol-visible runtime activity into items. Private runtime steps do not need to become items.

Task graphs, tool retries, chain-of-thought internals, process logs, native SDK traces, and scheduler traces remain private unless intentionally projected as item summaries or diagnostics.

## Scheduling Model

Core schedules work at the thread and turn level. [Fault Tolerance](fault-tolerance.md#durable-execution) owns `Durable Execution`, including step continuation from committed state, durable signals and timers, rebuildable dispatch indexing, idempotent capacity reservation, and effect-uncertainty recovery.

The [Control Kernel](storage.md#server-storage-owners) owns admission, attempts, and the decisions to revoke authority or release an execution conflict. Claim and attempt creation MUST commit together. Before submit, Core binds the target Sandbox participant and generation where applicable and records intent and unknown disposition. The extension owns native routing, liveness, and inspection evidence. Core validates callback lineage, sequence and fingerprint and commits the consumed proof in the same transaction as its deciding transition before acknowledging the adapter. Lost rejection evidence leaves the possible effect unknown. Core MUST revoke predecessor grants and Vault holders before successor readiness.

Placement follows [Occupancy And Limits](fault-tolerance.md#occupancy-and-limits). Before contact with the environment, the deciding writer reserves all affected claims it owns in one transaction. Obligations in other stores use receipt handoffs. A unit that is starting, stopping or unknown counts as occupied. The capacity view that placement reads is derived and can be stale; a stale view causes a refusal and never a second claim. The number of Sandboxes for a Host and of Workers for a Sandbox is configuration. A draining Sandbox incarnation or execution-substrate epoch accepts no placement.

When Core selects an input for delivery, it MUST commit one attempt-bound obligation before contact. The obligation binds original invocation, input identity, order and digest, target Turn, attempt, and generation. Deduplicate by original owner, input ID, attempt and generation. A changed digest conflicts. Replaying an admission or losing the acknowledgement of a projection to the work owner cannot deliver the input again. A completed admission still owes processing proof for that input. Claim, cancellation, attempt progress, and terminal status cannot erase an unresolved obligation. [Work Model](work-model.md#active-work-semantics) owns accepted input bytes, and [Fault Tolerance](fault-tolerance.md#input-read-back-and-scoped-release) owns the proof required to settle the obligation.

A durable recurring instruction remains a source of new Turn requests rather than a parallel run model. Each due occurrence must enter the ordinary admission boundary with current authority and its own stable lineage; after admission, the existing Thread, Turn, Sandbox participant, scheduler, and runtime owners determine execution and outcome. Recurrence must not duplicate Turn status, bypass a Gate, retry an uncertain effect, or execute concurrent Turns in one Thread.

A thread may contain:

- sequential turns by the same agent
- sequential review, retry, redo, or refinement turns by a different agent when responsibility, addressee, and execution classification remain unchanged
- sequential turns by replacement Sandbox participants for the same agent
- review turns that inspect artifacts or item history from earlier turns
- refinement or redo turns after user feedback

[Core Concepts](core-concepts.md#thread) owns Thread meaning and single-flight cardinality. Runtime handoff creates a linked Thread for the receiving execution rather than changing the writer inside the originating Thread. Historical Sandbox participants may have executed its sequential Turns, but only the current Sandbox participant may receive another worker Turn.

## Parallel Work

Parallel work is represented by multiple Threads, each with at most one Turn in flight. Each concurrently scheduled Goal worker execution receives its own Thread and Sandbox participant, even when the executions use the same Agent or share a compatible runtime substrate.

The Coordinator Thread remains the narrative addressed to the Coordinator. It retains one reference Item for each worker execution, naming that execution's Thread and current lineage, and MUST NOT accumulate the worker Thread's Items. Results and evidence remain owned by the worker execution's records and are read through the Goal workflow's authorized mechanisms.

The reference Item is created and finalized only after Core accepts the worker execution's exact Thread and initial Turn lineage. Its identity, target Thread, and named execution lineage are immutable once written; progress, Items, results, and later lifecycle changes remain in the referenced execution records and MUST NOT update or mirror into the Coordinator Thread.

Retry or recovery preserves the prior reference Item and its lineage. Because retry or recovery creates a new Turn under fresh admission, the Coordinator Thread appends a new reference Item for that new worker execution and links it through ordinary causation rather than retargeting the prior Item or reconstructing worker history.

A missing dependency blocks reference-Item creation. After creation, a missing, inaccessible, stale, or contradictory execution-Thread or lineage target leaves the immutable reference unresolved and MUST fail closed in projections as unresolved lineage; Core MUST NOT infer a current execution, copy or reconstruct worker Items, retarget the reference, or claim worker status, evidence, or results from another record. Restart applies the same validation from durable Thread, Turn, and Item records. Observable conformance requires exactly one finalized reference Item for each admitted Goal worker execution and requires that Item either resolve to its exact Thread and lineage or project the unresolved failure explicitly without mirrored worker history.

Runtime-native child or sub-agent activity remains private runtime activity or evidence lineage under the outer governed execution. A native parent-child relationship alone MUST NOT create an OpenKit Agent, Sandbox participant, or Turn; those owners exist only when Core explicitly schedules a separately governed execution.

## Handoff And Review

Handoff is an Item-backed routing decision between Threads.

When one agent hands work to another, Core preserves the originating Thread, appends its handoff Item, and routes the receiving execution to the new linked Thread in its owning Workspace.

Review is also a normal turn. A reviewer agent reads thread history, artifacts, diffs, or workspace files and emits review items or artifacts.

This keeps implementation-review loops visible without creating a special run model.

## Long-Lived Environments And Replacement

NanoCore remains the orchestration and governance center. A container, VM or other admitted backend is an execution resource, not the center of the product model. Healthy compatible Sandboxes SHOULD remain reusable; routine NanoCore/Web delivery MUST NOT require NanoHost delivery or destruction of healthy execution resources. A bounded Core disconnect may preserve exact execution only under the existing attempt, identity, sequence and continuity proofs; it does not guarantee every in-flight inference or external call survives.

[Storage](storage.md) owns retained working volumes independently of execution lifetime. Planned environment replacement prepares and validates the candidate before draining affected work, fences every old writer before reattachment, refreshes current authority, and proves the new environment before admitting execution. Replacement may occur during a long-running logical task, but it does not move an active Turn between identities or restore process memory; a successor Sandbox participant may resume the exact retained native conversation. Failed continuity retains the truthful result the Turn's lifecycle owner determined and permits only new authorized work. [Fault Tolerance](fault-tolerance.md#principles) owns effect uncertainty and recovery responsibility during environment replacement. Image rollback is not data rollback.

A sleep and a wake are a planned replacement of the Sandbox incarnation on the same retained Volume. The wake restores bytes on disk only and authorizes again before it admits work. A recycle after a failed stop or a version mismatch uses the same path. [Sandbox](sandbox.md#sleep-and-wake) owns sleep, wake and draining.

## Environment Provider And Worker Shim

Core keeps all authority over execution and expresses it as desired state. Two delegated roles converge on that state and report what they observe. Neither role decides.

| Contract | Position | What Core asks | What comes back |
| --- | --- | --- | --- |
| Execution backend | Inside Core, toward a backend adapter | Submit, inspect, cancel and release one attempt | The result of the attempt and its evidence |
| Environment provider | Outside the Sandbox, trusted | Keep one Sandbox incarnation present, with its template, access envelope and Volume writer generation; keep it absent | Readiness with the Worker Shim session; absence with its proof kind and scope; a full inventory |
| Worker Shim | Inside the Sandbox, in its trust domain | The desired set of Workers (`run`, `stop`), the desired Turn state, keyed input and keyed steer | A full Worker inventory, the outcome of each key, and exit evidence |

The Worker Shim pulls over one authenticated session, including over the Host relay on NanoHost. Core and the shim use one exchange. The shim sends its full inventory and receives the full desired set. A new session starts from a full exchange. The shim refuses replies from previous sessions and superseded desired sets within the current session. To start a Worker, to stop it and to wait until it is absent are the meanings of the desired Worker state. NanoHost and Core use the same full-snapshot desired-set and inventory exchange pattern for Host objects (`image`, `sandbox`, `storage`, and `transfer`) as defined in [nanohost-object-contract.json](nanohost-object-contract.json) and recorded in [NanoHost Object Exchange](../decisions/20261213-nanohost_object_exchange.md), keeping the node-driver contract open for non-NanoHost drivers.

An adapter declares, beside its existing declarations for intake, read-back and safe steer, how its Worker stops: exact with a proof kind, or best effort. A provider declares its Sandbox capacity, Worker capacity per Sandbox, static inputs, supported live changes and the scope of each absence proof. The OpenShell gateway inventory alone requires Epoch renewal to prove absence. The NanoHost Docker Stop can prove exact absence within the Epoch only for the original bound incarnation after ingress closure, join, physical census and writer detachment. A private gateway uses one provider workspace for all its incarnations. Core reads a declaration only where a rule of [Fault Tolerance](fault-tolerance.md#fencing-release-and-replacement) depends on it.

A Worker Shim report is evidence; it does not grant admission or release capacity. The exact consumed close can end ordinary subscription Login custody when it proves the original child stopped and private state is absent. It cannot itself dispose a Native member or release a Host slot or Volume writer. An unknown or failed acknowledgement starts Draining; physical removal by the provider is the outside fallback. An idle drain can advance the original exact Stop on the next eligible admission. A drain does not reopen to make capacity, and a held original result does not authorize replay.

Core-mediated MCP configuration, Gateway permissions, and resolved resource authority are not process-static Harness inputs. The native adapter and executable configuration remain part of the Harness key. Warm turnover can start a successor only after the exact predecessor member has no live child and no private state. This proof does not establish physical Sandbox retirement.

### Turn Closeout And Sandbox Release

A Turn and the Sandbox that it used end separately. The end of a Turn, with any outcome, MUST NOT end a Sandbox and MUST NOT hold one. A Sandbox ends for its own causes: its idle limit, a withdrawal of access, an exposure, a drain or a loss.

Each Worker that could change files ends with one terminal record of its files: collected, or not collected with a cause. A record of files that were not collected MUST NOT claim a collection or change the outcome of the Turn. A collection that is refused for good gets this record at once. Any other failed collection is repeated inside one bound, which counts from the end of the Worker and also ends when another Turn waits for the capacity that this Sandbox holds, and then gets it. The files stay in the storage of the Thread, and the next collection there compares with the last files that the Workspace accepted.

While the outcome of a collection request is unknown, the Sandbox that is being read and the writer claim on its directory stay held, because the reader needs the Sandbox and another writer could change the files. The Host MUST bound a read, and MUST end its Epoch when the stop of a Sandbox cannot start inside its own bound. The answer to the request, proof that the Sandbox ended, or a new Epoch releases both, and an unknown outcome MUST NOT be recorded as collected.

A release of capacity can request another ordinary FIFO pass. The scheduler MUST preserve queue identities and recheck current eligibility. A fence, a cleanup or the end of a Turn alone MUST NOT admit the next request.

NanoCore fences mediated route and helper authority without waiting for a Sandbox Stop. A for-cause cleanup of exposed direct material can join the exact Delete already carried by its original Turn. It requires the linked consumption; an unresolved Delete does not authorize a second first send. Neither the authority fence nor physical cleanup decides the held Turn's outcome or ordinary release obligation. A warm member close does not return the physical writer or Host slot. When the incarnation does retire, the Native owner uses the exact creator pin and retains a disposition for each member of the frozen set.

## Execution-Substrate Lifecycle

The lifecycle contract owns the closed durable Turn lifecycle; a harness session is binding fields on its Thread and has no lifecycle of its own. Process identity belongs to the Host Epoch. The Host lease governs liveness and placement.

A Host process can host multiple Sandboxes and participants. Each keeps separate identity, lineage, authorization, Workspace facts and Turn history. An unproved stop holds the affected Sandbox.

The substrate lifecycle has these responsibilities:

1. Creation and admission resolve the current Agent supply, policy, sandbox, workspace, credential, capability, placement, and capacity requirements before effect-capable execution starts. Missing or failed mandatory dependencies block admission.
2. Liveness and assignment bind the admitted substrate to the exact Sandbox participant and worker Turn, observe health, and prevent an unproved or incompatible substrate from impersonating the assigned execution.
3. Interruption preserves the existing Turn, Sandbox participant, evidence, and effect uncertainty when liveness or control is lost. A known stop does not by itself prove whether an external effect occurred, and an unprovable outcome must not be guessed or replayed automatically.
4. Ordinary Sandbox participant termination revokes that Sandbox participant's control and removes only its local runtime binding and owned resources. It preserves a compatible shared Sandbox and epoch when exact local cleanup and continued sibling safety are proved. When exact local cleanup is not proved, the Sandbox incarnation drains under [Sandbox](sandbox.md#draining).
5. Invalidation interrupts affected Sandbox participants, fences new admissions to that epoch and requests termination of its effect-capable writers. Keep each conflict until evidence covers all writers capable of affecting it. An accepted Sandbox create or delete whose completion is not proved inside its original deadline, or failure of the epoch's own effect infrastructure, MUST invalidate the owning epoch. Loss of the epoch's own containment MUST invalidate it immediately. Otherwise, when other Sandboxes of that epoch hold admitted work, the epoch drains before invalidation under the same rule as a Sandbox incarnation.
6. Recovery may adopt only the exact surviving execution under an accepted proof contract. A parent that reconnects is the same incarnation and may keep its live children when the full inventory confirms them. A new process parent adopts no child of its predecessor: a new Worker Shim adopts no Worker, and a new Host agent adopts no Sandbox. Otherwise it completes existing cleanup and preserves interruption or uncertainty. An invalid epoch may return capacity only to the extent that evidence covers the affected writers. A replacement epoch must be compatible, ready, and free of prior mutable execution state. Separately retained working volumes remain subject to fresh authorized attachment and the [scoped fence rules](fault-tolerance.md#input-read-back-and-scoped-release). Replacement and retry require a fresh authorized request and do not rewrite the prior attempt.
7. Dependency failure before admission blocks launch. Dependency failure after admission follows the same interruption, evidence, cleanup, and fresh-request boundaries; runtime must not synthesize authority or a successful terminal result.

When a step requests a blocking human Gate, Core Workspace Runtime moves the raising Turn to `Waiting` under the lifecycle contract and closes that run's binding while the Sandbox participant stays `Claimed` unless idle policy, revocation, exposure, or parent close ends it; approval or a continuable denial returns that Turn to `Queued`, expiry fails it, and cancellation cancels it. A pending request outside that transition never pauses the Turn that raised it and never closes its Sandbox participant, and a worker's outcome is delivered on a later Turn of the same Thread, which the current Sandbox participant executes, or a successor that resumes the native conversation when that binding has ended. Outcomes for the internal Assistant or for a person are delivered by their own owners without a Sandbox participant. The Goal owner admits ordinary Tasks through the existing worker path. A Goal-dispatched Task is an ordinary worker Turn, and this runtime adds no separate Goal execution path.

An execution substrate can fail while a Turn remains inspectable or eligible for a separately authorized retry, and after a Turn completes, is cancelled, or fails, its Sandbox participant remains reusable only when the owning runtime can prove that continuity and reuse are safe. Failure of one shared epoch may interrupt multiple Sandbox participants, but it MUST NOT merge their identities, lineages, evidence, or terminal outcomes.

[Governed repair](mediation.md#governed-repair-calls) uses kernel execution steps. It MUST remain callable with Server work, Workspace, and extension stores absent.

### Safe Points And Danger Windows

[Fault Tolerance](fault-tolerance.md) defines safe points and in-doubt windows. A durable admission, preparation intent, dispatch intent, accepted observation or terminal result establishes only its recorded facts. It does not prove that dependent runtime effects have settled. Recovery MUST follow the owning lifecycle above and obtain its required proof before adopting execution or releasing resources.

[Policy](policy.md) owns authorization and [Mediation](mediation.md#enforcement-points) owns checks at each governed effect boundary. Decisions permitting an effect MUST be recorded before that effect's in-doubt window opens; a separately governed effect within a larger operation retains its own checks. An extension MUST NOT change an already committed decision or the immutable inputs of an effect that may have occurred.

The resolved Agent setup and declared execution-environment inputs MUST remain fixed for the prepared Turn; later Agent, Skill or image changes apply to later Turns. This does not freeze mutable working data. Each further governed effect MUST satisfy current authorization at its enforcement point.

## Runtime Setup

`agent-supply.md` owns the authored `AgentManifest`. Runtime setup begins only after Core selects that manifest through an agent catalog entry.

The conceptual flow is:

```text
AgentCatalogEntry
  -> selected AgentManifest
  -> resolved setup
  -> materialized runtime setup
  -> Sandbox participant
  -> Turn
  -> Item[]
```

`resolved setup` and `materialized runtime setup` are implementation-layer records unless promoted by a future core document. Core docs should define the abstraction and compatibility rules before locking field names.

Core protocol records may expose stable Agent catalog entries, product-safe runtime availability, capability summaries, readiness, status, and Sandbox summaries. Sandbox participant identity and lineage may appear only in authorized internal protocol, audit, or operator diagnostics and not as ordinary product navigation or action.

Adapter-native launch config, runtime config snapshots, absolute local paths, worker-private paths, process commands, environment variables, provider wiring, and generated files remain implementation-layer data.

## Invariants

- A turn MUST be represented as the core execution unit instead of introducing `AgentRun` or `TaskRun` as default core objects.
- Each dispatched Worker run MUST use the exact admitted participant, package and original attempt.
- Runtime MUST NOT admit more than one in-flight Turn in a Thread or Sandbox participant; concurrent work MUST use distinct Threads and Sandbox participants.
- A recurring instruction MUST enter execution through an ordinary Turn admission and MUST NOT create a second execution lifecycle, duplicate Turn outcome, or resubmit an accepted Turn because its later execution failed or became uncertain.
- Runtime MUST keep Sandbox, Harness, Harness handle, and active Turn attempt as distinct private projections; placement sharing MUST NOT become identity, authority, lineage, or outcome sharing.
- An idle Sandbox participant MAY consume open-session capacity but MUST NOT retain an active-Turn attempt or authority to begin another Turn.
- Concurrent Goal worker Items MUST remain in their execution Threads; the Coordinator Thread MUST retain references rather than copied worker history.
- Sandbox participants MUST NOT replace Thread history, Item history, Knowledge, or Artifacts as the durable product record.
- Runtime-private task graphs, process handles, provider sessions, launch commands, and backend IDs MUST NOT leak into the core protocol as stable fields.
- An execution substrate MUST NOT normalize runtime-native activity into product records, accept a candidate record, or store canonical product truth.
- Normalized runtime output MUST be treated as a candidate claim subject to Core verification, including verification that it was produced by the exact adapter the launch authority named.
- An execution substrate MUST NOT cache a received authorization, policy decision, capability grant, or lease state, and MUST NOT let a bounded buffer of facts it produced become authority, durable history, or a recovery input.
- A substrate MAY hold bounded produced-fact buffers only when overflow or expiry is a truthful failure through the owning record's contract rather than silent loss.
- Handoff, review, retry, and refinement MUST map back to Thread, Turn, Item, Artifact, ApprovalRequest, Agent, and Sandbox participant records.
- Runtime MUST NOT release capacity, reuse a substrate, or claim replacement until its owning cleanup and continuity proofs succeed.
- Ordinary Sandbox participant termination MAY clean only that Sandbox participant's native binding and local resources, MUST preserve a compatible shared Sandbox and sibling Sandbox participants when exact cleanup and continued safety are proved, and MUST NOT force replacement of a compatible shared execution-substrate epoch.
- An accepted Sandbox create or delete that is not proved inside its original deadline, or failure of the epoch's own containment or effect infrastructure, MUST invalidate the complete owning epoch. Loss of the epoch's own containment requires immediate invalidation. Capacity MUST stay fenced until the prior effect domain is terminated and a fresh epoch is proved ready.
- A shared execution-substrate epoch MUST NOT merge the identity, lineage, authorization, workspace truth, evidence, or terminal outcome of the Sandbox participants it hosts.
- The environment provider and the Worker Shim MUST NOT decide admission, exclusion, release or replacement. They converge on desired state from Core and report observations.
- A report from inside a Sandbox MUST be treated as evidence and MUST NOT release an exclusion by itself.
- A new process parent MUST NOT adopt a Worker or a Sandbox of its predecessor.

## Non-Core Names

OpenKit does not use `AgentRun` or `TaskRun` as core runtime concepts.

Product surfaces may introduce task-like or job-like read models for user comprehension, but those projections must map back to Thread, Turn, Item, Artifact, ApprovalRequest, Agent, and Sandbox participant records without exposing Sandbox participant as a conversation or user action.

Agent-private runtime terms may exist inside adapters. They should not leak into the core protocol unless intentionally promoted.
