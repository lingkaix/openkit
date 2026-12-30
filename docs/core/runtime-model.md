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

**An execution substrate collects execution facts; Core accepts product facts.** Between those two verbs there is a third that must never be silently merged into either: normalization. Turning runtime-native activity into OpenKit record shapes is adaptation, and it happens where the runtime-native detail lives. Normalized output is therefore a candidate claim, and Core's acceptance is a separate act of verification that may reject it.

- An execution substrate MUST NOT normalize runtime-native activity into product records, accept a candidate record, or store canonical product truth. (`A-RUN-1`; tier 1; enforced by: review)
- A normalizer MUST NOT accept its own output. Core MUST treat normalized runtime output as a candidate claim and verify it, including that the exact adapter that the launch authority named produced it. (`A-RUN-2`; tier 1; enforced by: review)

**Push work down, not authority.** A substrate may hold effects, bytes, caches, materializations, and processes that Core no longer touches, and none of that makes it a decision owner. It owns exactly one authority: the truth about its own local effects. Only the substrate can prove that an effect it accepted reached a definite result, and that authority is not transferable in either direction. An unprovable local effect is therefore a substrate-level failure, not a product-level guess.

- Core MUST accept the substrate's proof that a local effect reached a definite result, and MUST NOT infer one. The substrate MUST NOT extend this proof into product meaning, terminal status, permission, review, or completion. (`A-RUN-3`; tier 1; enforced by: review)

**Move bytes, not truth.** A substrate may move, stage and buffer bytes under their storage owner, and discard only bytes whose retention/deletion owner permits it; no byte becomes product truth by arriving. Evidence is the sharp case, because evidence is bytes that look like truth. Current owner-defined storage identity and attachment checks are operational preconditions, not forensic evidence promoted into authority.

- Evidence MAY explain a decision and MUST NOT make one. A decision about readiness, capacity, recovery, review, or a terminal state MUST NOT depend on a substrate's private forensic record. (`A-RUN-4`; tier 1; enforced by: review)

**Buffer what you produce; never cache what you were granted.** The facts that a substrate produces are not yet truth while they await acceptance, and holding them costs nothing but space. A cached authorization, policy decision, capability grant, or lease state turns every stale read into a decision made on old truth. Where a substrate legitimately needs to act without asking again, the correct instrument is an immutable grant with an explicit deadline, which is not a cache.

- A substrate MAY hold a bounded buffer of the facts that it produced while they await acceptance, but only when overflow or expiry is a truthful failure through the contract of the owning record and not a silent loss. The buffer MUST NOT become authority, durable history, or a recovery input. (`A-RUN-5`; tier 1; enforced by: review)
- A substrate MUST NOT cache a received authorization, policy decision, capability grant, or lease state. An immutable grant with an explicit deadline MUST NOT acquire invalidation, refresh, or fallback semantics. (`A-RUN-6`; tier 1; enforced by: review)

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

These two relationships meet at a Worker Turn. The Thread names the prior run report that provides continuity. The admission of a run records its participant. A resident participant serves one Thread and runs at most one Turn at a time. The Thread can resume from its report after that participant leaves. A Core-local workflow or Assistant service that owns no Worker, scheduler, Sandbox, or runtime effect can produce a Turn without a participant under `protocol.md`.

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

A Thread keeps one binding: the current run, the reference to the native conversation, and the last run that reported. A run that resumes the conversation starts from the original report and the original admission of that earlier run, which fix the package, the storage and the digest of the native conversation. A new run can use the earlier report until its own first report. Only a report of the current run, from the same kind of Harness, can advance the binding. A late report stays as history.

The identity of a launch names one immutable launch. A launch is no product record: it has no status, no event and no lifetime of its own.

A Sandbox participant has a place in its Sandbox, and an active run occupies a Turn place. Only a clean final inspection, a proved close or physical proof that covers the participant releases a place. A participant that is closing keeps its place until then. The end of the native session leaves the report of the Thread intact.

## Runtime Placement Boundaries

Worker admission resolves the exact selected retained environment before placement. Runtime residency remains backend-private and replaceable; public environment identity is not a Harness, Sandbox participant, attempt or Epoch identity. Selection preserves the existing execution-backend port and independently admitted grants.

The in-Sandbox Harness topology below describes the NanoHost realization. An external harness may run its agent loop and retain native state separately from its executor Sandbox. [Architecture](architecture.md#compute-and-harness-neutrality) owns direct NanoCore integration and placement constraints; this topology does not require an external platform to run through NanoHost.

NanoHost runtime placement decomposes into four distinct private projections:

- a Sandbox runtime projection identifies one containment and aggregate-resource boundary whose conversation-context, Workspace-write, or security and adjudication isolation level remains owned by `sandbox.md`;
- a Harness runtime projection identifies one declared native-runtime adapter, its liveness, supported Sandbox participant operations, and bounded open-session and active-Turn capacity inside that Sandbox;
- a Harness handle records the exact native conversation digest and sequence for one launch
- an execution attempt binds one active Turn to its fresh authority, inputs and participant.

The Sandbox runtime projection is a Sandbox incarnation, and the runtime host instance of a Harness handle is a Worker incarnation. Core issues the identity of each once, before the effect that creates it, and never reuses it. The Worker Shim of the Sandbox incarnation starts and stops Worker incarnations. [Sandbox](sandbox.md#long-running-sandbox) owns both terms. The shared long-running Sandbox is the base placement, and one Worker in one Sandbox is the restricted placement ([Sandbox Scope](sandbox.md#sandbox-scope)).

The Sandbox, Harness, and Harness handle projections remain inside the NanoCore-process backend adapter, alongside Core's separate attempt grant. A Sandbox can host multiple compatibility-keyed Harnesses, and one harness process runs exactly one harness session of one Thread. That participants that share a Sandbox keep separate identity, authority, lineage, sequence, interruption, output, evidence, terminal outcome and native conversation context is A-SBX-15 and A-SBX-23 in [Sandbox](sandbox.md#sandbox-scope). Bounded active Turns may execute concurrently only across distinct Sandbox participants and Threads under Harness and Sandbox capacity; a Harness is not an Agent, Thread, workflow owner, scheduling authority, or product conversation.

Core persists the separately admitted Turn attempt and immutable preparation inputs before preparation effects. Backend preparation then proves Sandbox and Harness readiness and exact Harness handle; submit requires the persisted immutable launch package, accepted Workspace baseline, and fresh launch authority. An idle Sandbox participant may retain continuity and open-session capacity without retaining an execution attempt or authority to start work. Each new Turn receives current admission independently of any warm placement.

- Runtime MUST keep Sandbox, Harness, Harness handle, and active Turn attempt as distinct private projections, and MUST NOT collapse them into one backend record. Sharing a placement MUST NOT become sharing of identity, authority, lineage, or outcome. (`A-RUN-7`; tier 1; enforced by: `apps/nanocore/src/storage/m5-shared-sandbox-continuity.contract.test.ts` case "enforces disposed-participant sharingGroup, exposureDigest, and Thread audience on warm join until Sandbox end while preserving compatible warm reuse (A-RUN-7, A-SBX-18, A-SBX-29)", `apps/nanocore/src/storage/shared-sandbox-lifecycle.contract.test.ts` case "keeps disposed-participant sharingGroup and exposureDigest binding on join-participant and readSandboxTokenFence until Sandbox end while permitting compatible slot reuse (A-RUN-7, A-SBX-18, A-SBX-29)", review)
- An idle Sandbox participant MAY consume open-session capacity. It MUST NOT retain an active-Turn attempt or the authority to begin another Turn. (`A-RUN-8`; tier 1; enforced by: review)
- Each dispatched Worker run MUST use the exact participant, package and original attempt that Core admitted. (`A-RUN-9`; tier 1; enforced by: review)

A clean terminal inspect releases the active Turn place for the exact run. Interrupt and dirty inspect keep the place occupied. An idle participant retains its open-session place until close or proof of physical removal. Closing a handle leaves compatible siblings resident on a shared host. Harness or Sandbox termination stops new admission and settles each participant independently.

A missing, stale, conflicting, or unprovable binding blocks admission or reuse. Restart may adopt only the exact surviving Sandbox, Harness, runtime host instance, Sandbox participant, native conversation, Turn, attempt, authority snapshot, and sequence under an accepted proof contract. A restarted host is not the surviving instance. Otherwise cleanup and a fresh authorized request replace continuity without rewriting the prior attempt, and the successor Sandbox participant resumes the retained native conversation or fails explicitly. An unproved stop of a Worker in a Sandbox follows the [drain and recycle rule](sandbox.md#draining) for that Sandbox incarnation. While its absence is not proved, that one incarnation stays held, and the other Sandboxes and the epoch go on.

Observable conformance requires one runtime inventory to distinguish all four projections, one Sandbox to distinguish compatibility-different Harnesses, an idle Sandbox participant to hold no active-Turn attempt, exact local close to preserve compatible siblings, and every concurrently active Turn to retain its own Thread, Sandbox participant, attempt, authority, and terminal outcome.

## Turn

`core-concepts.md` owns the `Turn` definition. The lifecycle contract owns the durable Turn lifecycle, Core Workspace Runtime owns its transitions, and `protocol.md` owns the public trigger and projection vocabulary. Runtime owns assignment: a Worker Turn can wait in the queue without a participant, admission binds the exact run, and an internal role Turn does not acquire a Worker place.

Execution metadata belongs on the turn, Sandbox participant, item payloads, artifact records, approval records, or implementation telemetry ([Evidence](evidence.md#telemetry)).

## Item

Runtime observations that require stable communication, replay, audit, approval, artifact lineage, or user-visible history are persisted as `Item` records under the Core Concepts definition.

Agents and adapters translate user-visible or protocol-visible runtime activity into items. Private runtime steps do not need to become items.

Task graphs, tool retries, chain-of-thought internals, process logs, native SDK traces, and scheduler traces remain private unless intentionally projected as item summaries or diagnostics.

## Scheduling Model

Core schedules work at the thread and turn level. [Fault Tolerance](fault-tolerance.md#durable-execution) owns `Durable Execution`, including step continuation from committed state, durable signals and timers, rebuildable dispatch indexing, idempotent capacity reservation, and effect-uncertainty recovery.

The [Control Kernel](storage.md#server-storage-owners) owns admission, attempts, and the decisions to revoke authority or release an execution conflict. Before submit, Core binds the target Sandbox participant and generation where applicable and records intent and unknown disposition. The extension owns native routing, liveness, and inspection evidence. Core validates callback lineage, sequence and fingerprint and commits the consumed proof in the same transaction as its deciding transition before acknowledging the adapter. Lost rejection evidence leaves the possible effect unknown.

- The claim and the creation of its attempt MUST commit together. (`A-RUN-10`; tier 2; enforced by: review)
- Core MUST revoke the grants and the Vault holders of a predecessor before its successor is ready. (`A-RUN-11`; tier 1; enforced by: review)
- Runtime MUST NOT admit more than one in-flight Turn in a Thread or in a Sandbox participant. Concurrent work MUST use distinct Threads and Sandbox participants. (`A-RUN-12`; tier 2; enforced by: `apps/nanocore/src/conversation/messages-to-core-roles.contract.test.ts` case "A-RUN-12: a person can ask about the board while the work Turn and its signals wait", `apps/nanocore/src/goals/goal-coordinator.test.ts` case "A-RUN-12: human edits and direction reach a running Goal without a second work Turn or a lost update", review)

Placement follows [Occupancy And Limits](fault-tolerance.md#occupancy-and-limits). Before contact with the environment, the deciding writer reserves all affected claims it owns in one transaction. Obligations in other stores use receipt handoffs. A unit that is starting, stopping or unknown counts as occupied. The capacity view that placement reads is derived and can be stale; a stale view causes a refusal and never a second claim. The number of Sandboxes for a Host and of Workers for a Sandbox is configuration. A draining Sandbox incarnation or execution-substrate epoch accepts no placement.

When Core selects an input for delivery, the obligation binds original invocation, input identity, order and digest, target Turn, attempt, and generation. Deduplicate by original owner, input ID, attempt and generation. A changed digest conflicts. Replaying an admission or losing the acknowledgement of a projection to the work owner cannot deliver the input again. A completed admission still owes processing proof for that input. Claim, cancellation, attempt progress, and terminal status cannot erase an unresolved obligation. [Work Model](work-model.md#active-work-semantics) owns accepted input bytes, and [Fault Tolerance](fault-tolerance.md#input-read-back-and-scoped-release) owns the proof required to settle the obligation.

- Core MUST commit one obligation, bound to the attempt, before it contacts the receiver of a selected input. (`A-RUN-13`; tier 2; enforced by: review)

A durable recurring instruction remains a source of new Turn requests rather than a parallel run model. Each due occurrence must enter the ordinary admission boundary with current authority and its own stable lineage; after admission, the existing Thread, Turn, Sandbox participant, scheduler, and runtime owners determine execution and outcome.

- A recurring instruction MUST enter execution through an ordinary Turn admission. It MUST NOT create a second execution lifecycle, duplicate the status or the outcome of a Turn, bypass a Gate, execute concurrent Turns in one Thread, retry an uncertain effect, or submit an accepted Turn again because its later execution failed or became uncertain. (`A-RUN-14`; tier 1; enforced by: `apps/nanocore/src/contract/workers-work-at-the-same-time.test.ts` case "counts scheduled work among the 20 that wait, and admits it when there is room", review)

A thread may contain:

- sequential turns by the same agent
- sequential review, retry, redo, or refinement turns by a different agent when responsibility, addressee, and execution classification remain unchanged
- sequential turns by replacement Sandbox participants for the same agent
- review turns that inspect artifacts or item history from earlier turns
- refinement or redo turns after user feedback

[Core Concepts](core-concepts.md#thread) owns Thread meaning and single-flight cardinality. Runtime handoff creates a linked Thread for the receiving execution rather than changing the writer inside the originating Thread. Historical Sandbox participants may have executed its sequential Turns, but only the current Sandbox participant may receive another worker Turn.

## Parallel Work

Parallel work is represented by multiple Threads, each with at most one Turn in flight. Each concurrently scheduled Goal worker execution receives its own Thread and Sandbox participant, even when the executions use the same Agent or share a compatible runtime substrate.

The Coordinator Thread remains the narrative addressed to the Coordinator. It retains one reference Item for each worker execution, naming that execution's Thread and current lineage. Results and evidence remain owned by the worker execution's records and are read through the Goal workflow's authorized mechanisms.

The reference Item is created and finalized only after Core accepts the worker execution's exact Thread and initial Turn lineage. Its identity, target Thread, and named execution lineage are immutable once written.

- The Items of a concurrent Goal worker execution MUST remain in its own Thread. The Coordinator Thread MUST retain references. It MUST NOT accumulate or copy the Items of that Thread, and progress, results and later lifecycle changes MUST NOT update it or be mirrored into it. (`A-RUN-15`; tier 2; enforced by: review)

Retry or recovery preserves the prior reference Item and its lineage. Because retry or recovery creates a new Turn under fresh admission, the Coordinator Thread appends a new reference Item for that new worker execution and links it through ordinary causation rather than retargeting the prior Item or reconstructing worker history.

A missing dependency blocks reference-Item creation. After creation, a missing, inaccessible, stale, or contradictory execution-Thread or lineage target leaves the immutable reference unresolved. Restart applies the same validation from durable Thread, Turn, and Item records. Observable conformance requires exactly one finalized reference Item for each admitted Goal worker execution and requires that Item either resolve to its exact Thread and lineage or project the unresolved failure explicitly without mirrored worker history.

- A reference that does not resolve MUST fail closed in projections as unresolved lineage. Core MUST NOT infer a current execution, copy or reconstruct worker Items, retarget the reference, or claim worker status, evidence, or results from another record. (`A-RUN-16`; tier 1; enforced by: review)

Runtime-native child or sub-agent activity remains private runtime activity or evidence lineage under the outer governed execution.

- A native parent-child relationship alone MUST NOT create an OpenKit Agent, Sandbox participant, or Turn. These exist only when Core explicitly schedules a separately governed execution. (`A-RUN-17`; tier 1; enforced by: `apps/nanocore/src/storage/turn-child-activity.test.ts` case "keeps each child once across status-only updates and never discloses private activity (A-RUN-17)", review)

## Handoff And Review

Handoff is an Item-backed routing decision between Threads.

When one agent hands work to another, Core preserves the originating Thread, appends its handoff Item, and routes the receiving execution to the new linked Thread in its owning Workspace.

Review is also a normal turn. A reviewer agent reads thread history, artifacts, diffs, or workspace files and emits review items or artifacts.

This keeps implementation-review loops visible without creating a special run model.

- Handoff, review, retry, and refinement MUST map back to Thread, Turn, Item, Artifact, ApprovalRequest, Agent, and Sandbox participant records. (`A-RUN-18`; tier 2; enforced by: review)

## Long-Lived Environments And Replacement

NanoCore remains the orchestration and governance center. A container, VM or other admitted backend is an execution resource, not the center of the product model. A bounded Core disconnect may preserve exact execution only under the existing attempt, identity, sequence and continuity proofs; it does not guarantee every in-flight inference or external call survives.

- A routine delivery of NanoCore or Web MUST NOT require a delivery of NanoHost or the destruction of healthy execution resources. Different releases of Core and NanoHost with the same transport revision pass the transport version check. This alone does not establish command compatibility or authorize work ([Contract Evolution](contract-evolution.md#version-and-capability-discovery)). (`A-RUN-33`; tier 2; enforced by: review)
- A healthy compatible Sandbox SHOULD remain reusable. (`A-RUN-19`; tier 2; enforced by: review)

[Storage](storage.md) owns retained working volumes independently of execution lifetime. Planned environment replacement prepares and validates the candidate before draining affected work, fences every old writer before reattachment, refreshes current authority, and proves the new environment before admitting execution. Replacement may occur during a long-running logical task, but it does not move an active Turn between identities or restore process memory; a successor Sandbox participant may resume the exact retained native conversation. Failed continuity retains the truthful result the Turn's lifecycle owner determined and permits only new authorized work. [Fault Tolerance](fault-tolerance.md#principles) owns effect uncertainty and recovery responsibility during environment replacement. Image rollback is not data rollback.

A sleep and a wake are a planned replacement of the Sandbox incarnation on the same retained Volume. The wake restores bytes on disk only and authorizes again before it admits work. A recycle after a failed stop or a version mismatch uses the same path. [Sandbox](sandbox.md#sleep-and-wake) owns sleep, wake and draining.

## Environment Provider And Worker Shim

Core keeps all authority over execution and expresses it as desired state. Two delegated roles converge on that state and report what they observe. Neither role decides.

| Contract | Position | What Core asks | What comes back |
| --- | --- | --- | --- |
| Execution backend | Inside Core, toward a backend adapter | Submit, inspect, cancel and release one attempt | The result of the attempt and its evidence |
| Environment provider | Outside the Sandbox, trusted | Keep one Sandbox incarnation present, with its template, access envelope and Volume writer generation; keep it absent | Readiness with the Worker Shim session; absence with its proof kind and scope; a full inventory |
| Worker Shim | Inside the Sandbox, in its trust domain | The desired set of Workers (`run`, `stop`), the desired Turn state, keyed input and keyed steer | A full Worker inventory, the outcome of each key, and exit evidence |

The Worker Shim pulls over one authenticated session, including over the Host relay on NanoHost. Core and the shim use one exchange. The shim sends its full inventory and receives the full desired set. A new session starts from a full exchange. The shim refuses replies from previous sessions and superseded desired sets within the current session. To start a Worker, to stop it and to wait until it is absent are the meanings of the desired Worker state. NanoHost and Core use the same full-snapshot desired-set and inventory exchange pattern for Host objects (`image`, `sandbox`, `storage`, and `transfer`), which the [NanoHost object contract](nanohost-object-contract.json) defines. Another provider can use another contract.

An adapter declares, beside its existing declarations for intake, read-back and safe steer, how its Worker stops: exact with a proof kind, or best effort. A provider declares its Sandbox capacity, Worker capacity per Sandbox, static inputs, supported live changes and the scope of each absence proof. Core reads a declaration only where a rule of [Fault Tolerance](fault-tolerance.md#fencing-release-and-replacement) depends on it.

A Worker Shim report is evidence; it does not grant admission or release capacity. It cannot release a place on the Host or the writer of a Volume. An unknown or failed answer to a stop starts [Draining](sandbox.md#draining), and the physical removal by the provider is the fallback from outside. A Sandbox that drains does not reopen to make capacity, and a result that is held does not authorize a second attempt.

Core-mediated MCP configuration, Gateway permissions, and resolved resource authority are not process-static Harness inputs. The native adapter and executable configuration remain part of the Harness key. Warm turnover can start a successor only after the exact predecessor member has no live child and no private state. This proof does not establish physical Sandbox retirement.

### Turn Closeout And Sandbox Release

A Turn and the Sandbox that it used end separately. A Sandbox ends for its own causes: its idle limit, a withdrawal of access, an exposure, a drain or a loss.

- The end of a Turn, with any outcome, MUST NOT end a Sandbox and MUST NOT hold one. (`A-RUN-20`; tier 2; enforced by: review)

Each Worker that could change files ends with one terminal record of its files: collected, or not collected with a cause. A collection that is refused for good gets this record at once. Any other failed collection is repeated inside one bound, which counts from the end of the Worker and also ends when another Turn waits for the capacity that this Sandbox holds, and then gets it. The files stay in the storage of the Thread, and the next collection there compares with the last files that the Workspace accepted.

While the outcome of a collection request is unknown, the Sandbox that is being read and the writer claim on its directory stay held, because the reader needs the Sandbox and another writer could change the files. The answer to the request, proof that the Sandbox ended, or a new Epoch releases both.

- A record of files that were not collected MUST NOT claim a collection or change the outcome of the Turn. An unknown outcome of a collection request MUST NOT be recorded as collected. (`A-RUN-21`; tier 1; enforced by: `apps/nanocore/src/contract/an-archive-ends-its-sandbox.test.ts` case "finishes W5 without retrying collection, shows why files were not taken, and brings them on the next Task after unarchive", review)
- The Host MUST bound a read of the files, and a stop of the Sandbox MUST end the read. (`A-RUN-22`; tier 2; enforced by: review)

A release of capacity can request another ordinary FIFO pass.

- The scheduler MUST preserve queue identities and MUST check current eligibility again. A fence, a cleanup or the end of a Turn alone MUST NOT admit the next request. (`A-RUN-23`; tier 1; enforced by: `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` case "ends without a Worker, and its entry stays denied until a person cancels it", review)

When a Worker loses its authority, Core ends its access to routes and helpers at once, without waiting for the stop of its Sandbox. The cleanup of exposed direct material after an emergency revocation can join the exact Delete that the Turn already requested. That Core requests no new delete while the result of that delete is unknown is A-SBX-43 in [Sandbox](sandbox.md#draining), and [Fault Tolerance](fault-tolerance.md#exit-of-every-hold) defines when Core repeats the original one. Neither the end of the access nor the cleanup decides the outcome of the Turn. The close of one participant releases neither the place on the Host nor the writer of the Volume.

## Execution-Substrate Lifecycle

The lifecycle contract owns the closed durable Turn lifecycle; a harness session is binding fields on its Thread and has no lifecycle of its own. Process identity belongs to the Host Epoch. The Host lease governs liveness and placement.

A Host process can host multiple Sandboxes and participants. Each keeps separate identity, lineage, authorization, Workspace facts and Turn history. An unproved stop holds the affected Sandbox.

The substrate lifecycle has these responsibilities:

1. Creation and admission resolve the current Agent supply, policy, sandbox, workspace, credential, capability, placement, and capacity requirements before effect-capable execution starts. Missing or failed mandatory dependencies block admission.
2. Liveness and assignment bind the admitted substrate to the exact Sandbox participant and worker Turn, observe health, and prevent an unproved or incompatible substrate from impersonating the assigned execution.
3. Interruption preserves the existing Turn, Sandbox participant, evidence, and effect uncertainty when liveness or control is lost. A known stop does not by itself prove whether an external effect occurred, and an unprovable outcome must not be guessed or replayed automatically.
4. Ordinary Sandbox participant termination revokes that Sandbox participant's control and removes only its local runtime binding and owned resources. It preserves a compatible shared Sandbox and epoch when exact local cleanup and continued sibling safety are proved. When exact local cleanup is not proved, the Sandbox incarnation drains under [Sandbox](sandbox.md#draining).
5. Invalidation interrupts affected Sandbox participants, fences new admissions to that epoch and requests termination of its effect-capable writers. Keep each conflict until evidence covers all writers capable of affecting it. That an unproved create or delete holds only its own Sandbox is A-SBX-43 in [Sandbox](sandbox.md#draining). Except on a loss of the epoch's own containment, when other Sandboxes of that epoch hold admitted work, the epoch drains before invalidation under the same rule as a Sandbox incarnation.
6. Recovery may adopt only the exact surviving execution under an accepted proof contract. A parent that reconnects is the same incarnation and may keep its live children when the full inventory confirms them. A new process parent adopts no child of its predecessor: a new Worker Shim adopts no Worker, and a new Host agent adopts no Sandbox. Otherwise it completes existing cleanup and preserves interruption or uncertainty. An invalid epoch may return capacity only to the extent that evidence covers the affected writers. A replacement epoch must be compatible, ready, and free of prior mutable execution state. Separately retained working volumes remain subject to fresh authorized attachment and the [scoped fence rules](fault-tolerance.md#input-read-back-and-scoped-release). Replacement and retry require a fresh authorized request and do not rewrite the prior attempt.
7. Dependency failure before admission blocks launch. Dependency failure after admission follows the same interruption, evidence, cleanup, and fresh-request boundaries; runtime must not synthesize authority or a successful terminal result.

- An independently proved fault of the epoch's own containment or effect infrastructure MUST invalidate the complete epoch, and a loss of its containment MUST invalidate it immediately. Its capacity MUST then stay fenced until the prior effect domain is terminated and a fresh epoch is proved ready. (`A-RUN-24`; tier 1; enforced by: review)
- A shared execution-substrate epoch MUST NOT merge the identity, lineage, authorization, Workspace truth, evidence, or terminal outcome of the Sandbox participants that it hosts, also when its failure interrupts several of them. (`A-RUN-25`; tier 1; enforced by: review)

When a step requests a blocking human Gate, Core Workspace Runtime moves the raising Turn to `Waiting` under the lifecycle contract and closes that run's binding while the Sandbox participant stays `Claimed` unless idle policy, revocation, exposure, or parent close ends it; approval or a continuable denial returns that Turn to `Queued`, expiry fails it, and cancellation cancels it. A pending request outside that transition never pauses the Turn that raised it and never closes its Sandbox participant, and a worker's outcome is delivered on a later Turn of the same Thread, which the current Sandbox participant executes, or a successor that resumes the native conversation when that binding has ended. Outcomes for the internal Assistant or for a person are delivered by their own owners without a Sandbox participant. The Goal owner admits ordinary Tasks through the existing worker path. A Goal-dispatched Task is an ordinary worker Turn, and this runtime adds no separate Goal execution path.

An execution substrate can fail while a Turn remains inspectable or eligible for a separately authorized retry, and after a Turn completes, is cancelled, or fails, its Sandbox participant remains reusable only when the owning runtime can prove that continuity and reuse are safe. Failure of one shared epoch may interrupt multiple Sandbox participants.

[Governed repair](mediation.md#governed-repair-calls) uses kernel execution steps.

- Governed repair MUST remain callable while the Server work store, the Workspace stores, and the extension stores are absent. (`A-RUN-26`; tier 2; enforced by: review)

### Safe Points And Danger Windows

[Fault Tolerance](fault-tolerance.md) defines safe points and in-doubt windows. A durable admission, preparation intent, dispatch intent, accepted observation or terminal result establishes only its recorded facts. It does not prove that dependent runtime effects have settled. Recovery follows the lifecycle above. The proof that it needs before it adopts an execution is A-SBX-33 in [Sandbox](sandbox.md#shared-sandbox-lifecycle-and-failure), and the proof that it needs before it releases a resource or claims a replacement is A-FLT-16 and A-FLT-28 in [Fault Tolerance](fault-tolerance.md#fencing-release-and-replacement).

[Policy](policy.md) owns authorization and [Mediation](mediation.md#enforcement-points) owns checks at each governed effect boundary. That the decision that permits an effect is durable before dispatch is A-FLT-1 in [Fault Tolerance](fault-tolerance.md#durable-execution). A separately governed effect within a larger operation retains its own checks.

- An extension MUST NOT change a committed decision or the immutable inputs of an effect that may have occurred. (`A-RUN-27`; tier 1; enforced by: review)
- The resolved Agent setup and the declared inputs of the execution environment MUST remain fixed for the prepared Turn; later Agent, Skill or image changes apply to later Turns. This does not freeze mutable working data. (`A-RUN-28`; tier 1; enforced by: review)
- Each further governed effect of a prepared Turn MUST satisfy current authorization at its enforcement point. (`A-RUN-29`; tier 1; enforced by: review)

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

`resolved setup` and `materialized runtime setup` are implementation records, not product records.

Core protocol records may expose stable Agent catalog entries, product-safe runtime availability, capability summaries, readiness, status, and Sandbox summaries. Sandbox participant identity and lineage may appear only in authorized internal protocol, audit, or operator diagnostics and not as ordinary product navigation or action.

Adapter-native launch config, runtime config snapshots, absolute local paths, worker-private paths, process commands, environment variables, provider wiring, and generated files remain implementation-layer data.

## Invariants

- A Turn MUST be the unit of execution in Core. Core MUST NOT introduce `AgentRun` or `TaskRun` as default Core objects. (`A-RUN-30`; tier 2; enforced by: review)
- A Sandbox participant MUST NOT replace Thread history, Item history, Knowledge, or Artifacts as the durable product record. (`A-RUN-31`; tier 1; enforced by: review)
- Runtime-private task graphs, process handles, provider sessions, launch commands, and backend IDs MUST NOT leak into the Core protocol as stable fields. (`A-RUN-32`; tier 2; enforced by: review)

These rules of the execution model have their number in the document that owns the resource:

- the close of one participant in a shared Sandbox, and when a cleanup can widen: A-SBX-21 in [Sandbox](sandbox.md#sandbox-scope)
- what a report of an environment provider or of a Worker Shim can decide: A-SBX-11 and A-SBX-13 in [Sandbox](sandbox.md#long-running-sandbox)
- what a new process parent can adopt: A-FLT-42 in [Fault Tolerance](fault-tolerance.md#disposable-processes)

## Non-Core Names

OpenKit does not use `AgentRun` or `TaskRun` as core runtime concepts.

Product surfaces may introduce task-like or job-like read models for user comprehension, but those projections must map back to Thread, Turn, Item, Artifact, ApprovalRequest, Agent, and Sandbox participant records without exposing Sandbox participant as a conversation or user action.

Agent-private runtime terms may exist inside adapters. They should not leak into the core protocol unless intentionally promoted.
