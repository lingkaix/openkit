---
status: Accepted
---
# Sandbox Model

This document defines OpenKit sandbox semantics.

This document owns execution isolation, sandbox scope, the long-running Sandbox and its incarnation, draining, sleep and wake, environment constraints, workspace input rules, snapshot and persistence boundaries, resource limits, sandbox summaries, and backend containment projections.

This document does not own permission policy, technical capability declarations, runtime scheduling, agent supply declarations, vault secret storage, storage layout, deployment topology, or backend-native sandbox payloads.

The user-selectable Sandbox is the retained Worker environment identified by its Core storage association. It is long-running: several Workers work in it over a long time, it sleeps when it is idle, and it wakes on demand. Its physical Sandbox runtime instance is a Sandbox incarnation: a replaceable containment realization with its own Core-issued identity. Sandbox runtime semantics decide where work runs and what execution can reach. Selection constrains placement and grants no authority; equal static compatibility never substitutes a different selected association. [User-Selected Workspace-Shared Sandboxes](legacy:docs/decisions/20261008-user_selected_workspace_shared_sandboxes.md) records this distinction, and [Long-Running Sandbox And Worker Layer](legacy:docs/decisions/20261126-long_running_sandbox_and_worker_layer.md) records the long-running model.

Containment, co-residency, cleanup and isolation clauses below concern the physical Sandbox runtime instance unless they explicitly concern the selectable retained resource.

Sandbox is separate from permission and capability.

Unless a rule explicitly names conversation-context or Workspace-write isolation, a containment rule in this document concerns security and adjudication isolation between the execution environment and the host or another Sandbox. It never implies that co-resident Sandbox participants have security and adjudication isolation from each other.

## Principles

- Sandbox constrains what execution can actually reach; permission decides whether an action is allowed.
- Product semantics must be owned by OpenKit records, not backend-native sandbox IDs, YAML, provider payloads, or supervisor logs.
- Workspace inputs should be portable and workspace-relative where applicable.
- Reusable Sandboxes SHOULD use launch-private static and Turn-dynamic slots; this supplies Workspace-write isolation only and is not a security boundary.
- Secret values, temporary credentials, and ephemeral mounts must stay out of any future durable snapshot state.
- Stronger backends may provide security and adjudication isolation beyond a shared Sandbox, but only when their OS-user, namespace, mount, process, credential, and traversal proofs support that named level; backend feature differences must be summarized as capabilities or clear launch failures rather than leaking raw backend state.
- Runtime capacity must not be released until the owning backend teardown boundary has fenced every previously accepted effect; a resource-level delete or point-in-time empty probe is insufficient when the backend cannot prove that an older create has terminated.
- An accepted Sandbox create or delete whose completion is not proved inside its original deadline MUST make the owning execution-substrate epoch draining and MUST then invalidate that epoch. The runtime MUST fence that epoch's capacity until the complete prior effect domain is terminated and a fresh epoch is proved ready and free of prior mutable execution state. With no other live Sandbox in the epoch, the invalidation is immediate.
- A work slot is not a containment. An unproved stop inside a Sandbox is contained only by the Sandbox incarnation, which is the smallest unit whose absence an outside owner can prove.
- A wake restores bytes on disk only. Processes, memory and live authority are never restored.
- A worker has full permission inside its Sandbox, with storage and network restrictions at its boundary ([public-route decision](legacy:docs/decisions/20260930-public_endpoints_by_admitted_grant.md)). Catalog and built-in MCP integrations, integrations using Gateway-held credentials, and external operations whose policy requires Gateway-mediated approval or audit use the MCP Gateway. An administrator-declared credential-free, non-LLM public endpoint, including a public MCP endpoint, may instead use an exact Sandbox network grant. The admitted public route does not grant managed capability authority. This is admission-time classification, not request-content inspection. Separately accepted credentialed non-LLM REST grants remain governed by their existing network and credential owners. Worker runtimes launch with full access and full permission inside the Sandbox so native permission prompts do not arise; a residual native permission prompt is answered allow once by default; neither disabling prompts nor answering one grants anything beyond what the Sandbox and the Gateway enforce ([decision](legacy:docs/decisions/20261001-sandbox_full_capability_rulings.md)). Configuration, tools, and MCP servers inside the Sandbox, such as a code index configured for software development, are the worker's to use and are not restricted by OpenKit ([decision](legacy:docs/decisions/20260930-full_permission_inside_the_sandbox.md)).
- A Sandbox MAY permit broad ordinary process execution inside its boundary. That freedom MUST NOT relax host-to-Sandbox security and adjudication isolation for filesystem, network, credential, secret, or resource containment; network egress MUST be denied by default and opened only by explicit governed authority.
- Confirmed loss or inability to prove the host-to-Sandbox security and adjudication isolation boundary has the same immediate fail-closed response. Core MUST deny the owning execution-substrate epoch's new admissions, external effects, and egress; interrupt every affected Turn and Sandbox participant; withhold unaccepted output; revoke runtime control handles; invalidate the complete epoch; route potentially exposed Vault material to its existing revocation or rotation owner; and retain only redacted audit evidence. Cleanup MUST terminate the complete effect-capable failure domain rather than delete one process or Sandbox or reuse the old environment. After cleanup, only inspection or a fresh authorized request is permitted, and reuse requires a fresh epoch with fresh containment proof at that level. This rule does not claim automatic escape detection or authorize an incident-response state machine.

## Backend Ownership Principle

The stable ownership rule is:

- NanoCore owns product state, user-visible workflow, review gates, artifacts, audit lineage, workspace change records, and public API semantics.
- Backend adapters own runtime effects such as Sandbox lifecycle, process launch, filesystem enforcement, network enforcement, credential injection and projection, file transfer, and teardown.
- Backend-native records are evidence and diagnostics, not canonical product records unless NanoCore explicitly normalizes them into OpenKit records.

This lets OpenKit depend on concrete runtime backends without turning backend-native policy files, gateway state, sandbox ids, provider payloads, supervisor logs, or file-transfer primitives into product contracts.

Backend portability does not mean every backend has identical features.

It means NanoCore can reason over stable OpenKit records and declared backend capabilities, then choose an implementation strategy or fail before launch when a required capability is missing.

## Purpose

Agents may execute code, inspect files, call tools, open browsers, use networks, and produce artifacts.

The sandbox model gives Core a stable way to describe and reason about isolation without committing to one backend.

Possible sandbox backend categories include containers, microVMs, remote agent services, managed sandbox providers, and custom controlled runtimes.

## Boundary

Sandbox owns runtime containment and environment constraints.

Permission owns authorization decisions.

Capability owns declared or discovered abilities.

The Sandbox participant owns membership. The Thread report owns continuity.

Storage owns durable files and indexes.

Sandbox does not decide whether an action should be allowed. It limits what execution can actually access.

## Long-Running Sandbox

A Sandbox is a physical isolation boundary that holds a complete working environment for a long time. Several Workers of different Harnesses can work in it together.

- **Sandbox incarnation.** One physical realization of a Sandbox. Core issues its ID once and never reuses it. A wake makes a new incarnation. Every lifecycle operation is keyed by the incarnation ID. Only NanoHost maps the full `sbxi_` ID to the private OpenShell locator and the per-package backend binding. Its Create receipt reports both as evidence. Core never selects by either value. The [retained format register](retained-format-register.json) owns the v1 mapping and labels.
- **Worker incarnation.** One process tree that the Worker Shim started for one authorized start order. It is the runtime host instance of a Harness handle in [Runtime Model](runtime-model.md#runtime-placement-boundaries). Where this document says "a Worker" in a Sandbox, it means a Worker incarnation. Core issues the Worker ID once, before it sends the order. The shim realizes that ID at most once. A stopped Worker never starts again under its ID; a restart is a new Worker. An Sandbox participant has at most one live Worker. The adapter declares how many Sandbox participants one Worker carries.
- **Worker Shim.** The one control process of OpenKit inside a Sandbox incarnation. It starts once for an incarnation ID, and a second start is refused. It connects outbound to Core, converges on the desired set of Workers that Core sends, and reports a full inventory. It is inside the trust domain of the Sandbox, so its reports are evidence.
- **Environment provider.** The owner outside the Sandbox that keeps an incarnation present or absent, reports its inventory, and owns its edge and its Volume. It declares its absence proof: exact inside an execution-substrate epoch, or by renewal of the epoch only.
- **Stop value.** Each adapter declares how its Worker stops: exact, with a proof kind, or best effort. With an exact stop, the stop of one Worker is proved in place. With a best-effort stop, a stop that is not proved follows [Draining](#draining).

Core keeps all authority as desired state. The provider and the Worker Shim converge on it and report what they observe. [Runtime Model](runtime-model.md) owns these roles, and [Fault Tolerance](fault-tolerance.md#fencing-release-and-replacement) owns the rules for fencing, release and replacement.

A Sandbox incarnation is `accepting` or `draining`. Placement requires `accepting`.

## Sandbox Scope

A sandbox may be scoped to:

- one Sandbox participant
- one workspace
- one thread
- one turn
- one remote provider session
- one reusable runtime pool

The base placement is the shared long-running Sandbox: Workers and Sandbox participants from distinct Threads occupy one Sandbox while each keeps its own Core identity, authority, Turn lineage, mutable Workspace slot, output staging, sequence, interruption, evidence, and terminal outcome. The restricted placement is one Worker in one Sandbox. It is required when security and adjudication isolation is required. It is also the choice of an owner who does not accept the shared failure domain of [Draining](#draining). The restricted placement is visible and enforced; no separate consent step exists. Historical Sandbox participants for one Thread MUST NOT retain a resident binding after a successor becomes current.

Shared-Sandbox admission MUST use one static compatibility envelope that covers Workspace, admitted trust class, runtime image and declared Harness set, OS identity and process visibility, filesystem and mount posture, create-time native network policy and static Provider attachments, aggregate resource class, sensitivity class, and containment policy. A change to a create-time Provider attachment requires a new incarnation. Core-mediated permissions, MCP configuration, Vault grant choices, and runtime credential material are not part of this physical envelope. Co-resident Harnesses and Sandbox participants belong to distinct Threads in one Workspace and one admitted trust class. For a Workspace-shared retained environment, current eligible Workspace members form its admitted shared trust class. Different responsible users alone do not prohibit co-residency. No security or adjudication isolation is claimed between these members' executions; incompatible credential exposure, narrower source audiences, independent adjudication and other required stronger isolation still prevent sharing. Other trust-class expansion requires an accepted contract proving identical visibility and the required isolation level; spare capacity supplies no such proof. The accepted shared-data and mutual-write consequence is recorded in [User-Selected Workspace-Shared Sandboxes](legacy:docs/decisions/20261008-user_selected_workspace_shared_sandboxes.md).

Turn payloads, Thread history, native conversation handles, raw secrets, temporary upload handles, output contents, worker-private caches, and short-lived effect authority MUST NOT enter the static compatibility envelope. They remain independently admitted and bound to the exact Sandbox participant and Turn.

Multiple launch-scoped Sandboxes MAY also occupy one compatible execution-substrate epoch. Whether Sandbox participants share one Sandbox or use separate Sandboxes, the epoch remains one wider failure and cleanup domain and grants no shared Sandbox participant identity, permission scope, Workspace truth, or continuity record.

Ordinary Sandbox participant termination in a shared Sandbox MUST close and clean only that Sandbox participant when exact local cleanup and continued sibling safety are proved. It MUST NOT delete the shared Sandbox or stop a healthy Harness merely because one Sandbox participant ends. If local cleanup cannot be proved, the Sandbox incarnation enters [Draining](#draining), and cleanup widens to the incarnation, or to the execution-substrate epoch when the incarnation cannot be proved absent.

## Isolation Levels

Every Sandbox isolation claim MUST name exactly one of these levels:

| Isolation level | Contract | Shared Sandbox posture |
| --- | --- | --- |
| Conversation-context isolation | Worker-native model history, prompts, tool state, sequence, interruption target, and transcript remain separately bound and routed. | Permitted only when the Harness proves correct multiplexing. |
| Workspace-write isolation | Mutable worktrees, Turn inputs, outputs, transcripts, control slots, and candidate changes use separately addressable namespaces and conflict-checked apply. | Permitted with launch-private mutable slots and no shared writable canonical Workspace tree. |
| Security and adjudication isolation | One execution cannot inspect or influence another execution's memory, credentials, filesystem, model context, or decision evidence. | Not provided by shared-Sandbox co-residency by default; use proved stronger OS isolation or separate Sandboxes. |

Filesystem namespacing under one OS identity provides Workspace-write isolation only. It is logical separation, not a security boundary, and MUST NOT be described as security and adjudication isolation. Shared-Sandbox Sandbox participants occupy one compromise domain unless stronger intra-Sandbox isolation is separately proved.

Independent adjudication, adversarial work, incompatible credential visibility, incompatible admitted trust class, authorization-sensitive work, and strict-risk work MUST use separate ordinary Sandboxes whenever shared process memory, writable state, credentials, context, retained warm state, or model state could undermine security and adjudication isolation.

## Shared-Sandbox Lifecycle And Failure

Shared-Sandbox creation admits the static compatibility envelope and bounded declared Harness set before any Sandbox participant opens. Sandbox participant admission rechecks the current Sandbox envelope, exact Harness compatibility key and capacity, one-current-per-Thread rule, required isolation level, and active NanoCore-private scheduling reservation; a missing or conflicting input blocks admission rather than selecting an approximately compatible Sandbox or Harness. A worker Turn excluded by an active private scheduling reservation uses another compatible ordinary Sandbox; if no remaining compatible ordinary Sandbox exists, its existing scheduler admission stays queued for normal dispatch retry and the work remains non-terminal. A worker Turn admitted for a Goal belongs to an ordinary Task and has no Goal pin. This creates no new denial, queue, or attention state.

An update that changes a static compatibility input makes the resident Sandbox stale for new Sandbox participants and requires an ordinary drain and replacement. Existing non-security-sensitive Turns MAY finish under their pinned authority; credential compromise, permission revocation, containment uncertainty, or another security-sensitive change follows immediate interruption and the owning cleanup boundary.

A normal Sandbox participant close releases only that Sandbox participant's open-session capacity after its native context, routes, mutable slots, outputs, and evidence staging satisfy their owners. In rc2, a warm successor uses the same authorized attachment after the Native owner disposes the exact predecessor member. Core must seal ingress, join admitted commands, and collect the predecessor's work before that turnover. Before the successor's first command, Core checks its new authority and the runtime clears or replaces any predecessor secret on the existing mount. A normal Turn close closes the Core execution attempt and releases exclusion after exact Turn-local quiescence, proved fencing, and closeout barriers; neither close requires Sandbox deletion. A normal Sandbox close drains new admission, settles or truthfully interrupts admitted work, revokes all resident route authority, collects required outputs and evidence, and deletes the complete Sandbox effect domain.

Harness or Sandbox failure preserves, for every affected Turn, the truthful result its lifecycle owner determined from that Turn's own evidence. [Fault Tolerance](fault-tolerance.md#principles) owns effect uncertainty and recovery responsibility for affected Turns. Failure or cleanup uncertainty MUST NOT infer a common result, substitute one Sandbox participant for another, or return affected capacity before the wider proved boundary is fenced. Restart may adopt only exact surviving bindings under the runtime owner's proof contract; otherwise later work uses fresh admission and no automatic replay.

### Draining

Draining is a degraded mode of a Sandbox incarnation. It is accepted explicitly, and it is visible to the members of the Sandbox. Core enters it when the stop of a Worker is not proved. The decision is durable and monotonic: a draining incarnation never becomes accepting again.

1. Core closes admission against a start that races with the decision. It fixes the set of admitted attempts and the cutoff, and both survive a Core restart. The cutoff is the latest deadline in that set.
2. The incarnation admits no new attempt and no new Worker. No attempt and no prepared claim gets a new deadline during the drain.
3. Sibling attempts in the admitted set may finish inside their own deadline.
4. Core orders the recycle when the last admitted attempt ends, or at the cutoff even if a sibling hangs.
5. The recycle stops the incarnation from outside and proves the absence of every process in it. Core settles each sibling by its own key from its own evidence.
6. Queued Turns of the Threads in that Sandbox run after the wake.

If no sibling attempt in the admitted set is eligible to finish, Core recycles at once. Core also recycles at once if the fence is ineffective for the unproved Worker or if the Sandbox owner or an administrator orders it. In a configuration with one Worker per Sandbox, Core orders recycle immediately on an unproved stop (`legacy:docs/specs/20260703-durable_scheduler_design.md`, `legacy:docs/specs/20260703-durable_scheduler_design.md`). When co-residency is enabled, eligible sibling attempts may finish before the drain cutoff. Acceptance distinguishes those profiles (`legacy:docs/specs/20260703-durable_scheduler_design.md`).

The drain bounds the time until Core orders the recycle. It does not prove that sibling work completes. During the drain the unproved Worker still shares one OS user and one filesystem with its siblings, so it can change their work trees, caches and local services. An owner who does not accept this uses the restricted placement.

Physical release needs its own proof. Claims stay charged until producers are closed and absence is proved, and a claim with an unknown outcome is retained. If the provider cannot be reached, the hold is visible and follows [Fault Tolerance](fault-tolerance.md#exit-of-every-hold).

The same rule applies one level up. A Sandbox create or delete that stays unknown past its original deadline makes the execution-substrate epoch draining, with accepted creates and delegated work in its admitted set; then the epoch is renewed.

### Fence Effectiveness

A Core fence gates mediated routes and future helper calls; it cannot recall material already delivered to a guest. A Worker that uses a native Login reaches its vendor directly. For an ordinary Login switch, the original member's acknowledged child stop and private-state wipe releases that Login locally without stopping the Sandbox. For-cause revocation and narrower-audience direct exposure require physical containment. A failed or unknown wipe or stop orders Draining at once. Such a Worker enters a shared Sandbox only by an explicit share from the owner of that Login. The share states that the route has no cap and no meter. On any doubt about the stop of such a Worker, Core recycles the Sandbox at once. [Vault](vault.md) and [Policy](policy.md) own the share and its metering consequence; this document owns the placement consequence. Credentials that were already issued and remote effects stay with their own revocation and expiry owners.

### Version Mismatch

Core refuses a Worker Shim or a provider whose release differs from Core before any effect. For a mismatched Sandbox, Core recycles the incarnation once onto the current image. If the new incarnation is refused too, Core stops retries and shows a maintenance hold. An upgrade therefore costs one cold wake for each live Sandbox. A refused Host needs a compatible payload through authorized replacement before it renews its epoch. If that path is unavailable or the mismatch stays, Core stops retries and shows a maintenance hold. [Contract Evolution](contract-evolution.md#version-and-capability-discovery) owns the refusal rule.

### Observable Conformance

Observable conformance requires at least two Workers of different Harnesses, with Sandbox participants for two distinct Threads, to coexist in one Sandbox with separate conversation-context and Workspace-write isolation. It requires bounded concurrent Turns to keep independent authority and outcomes. It requires an exact local close to leave compatible siblings usable. It requires an unproved Worker stop to drain the incarnation: the sibling finishes, the queued Turn waits, Core recycles the incarnation, and both Threads continue after the wake. It requires the cutoff to hold with a hung sibling, with a start that races the decision, and across a Core restart. A claim of security and adjudication isolation requires separate proof of the stronger OS or Sandbox boundary; path names alone fail this predicate.

## Off-Peak Freshness Rebuild

Off-peak rebuild is a freshness and latency control for a long-resident warm Sandbox, not a security control, correctness mechanism, availability promise, or substitute for per-Turn freshness admission. It is enabled only after measured residency traces establish fixed idleness and age thresholds; until then no schedule or guessed threshold is authorized.

When both thresholds are met and no resident Sandbox participant holds an active Turn, NanoCore MAY mark the Sandbox draining, close it through the ordinary cleanup path, discard disposable Sandbox-local state, initialize a replacement through ordinary current setup and materialization, prove it ready, and then make it warm. An arriving request during the rebuild starts or selects another freshly admitted compatible Sandbox; it does not wait for the retiring Sandbox or reuse its stale state.

The rebuild MUST NOT start while work is in flight and MUST NOT interrupt a Turn. If drain, close, initialization, materialization, or readiness fails, the old or partial Sandbox remains non-admitting, required cleanup follows the ordinary wider failure boundary, and the Workspace loses only warm latency; later work uses another fresh Sandbox or returns the existing typed unavailable or cleanup-required outcome.

Off-peak rebuild MAY reduce the delta at the next freshness barrier, but it MUST NOT authorize stale reads, replace that barrier, prove credential revocation or security and adjudication isolation, discard retained working volumes, justify process snapshots or restore, widen warm-pool scope, or become a recovery dependency. Observable conformance requires the trigger to be the configured idleness-plus-age pair, zero active Turns at drain, ordinary re-initialization from current owners, and a failed rebuild to yield no admitted capacity or correctness claim.

## Isolation Areas

The areas below are enforcement surfaces, not isolation claims by themselves. A concrete profile must name conversation-context, Workspace-write, or security and adjudication isolation before claiming an outcome from them.

Sandbox design may constrain:

- filesystem access
- process execution
- network access
- browser access
- display access
- environment variables
- secret injection
- CPU, memory, disk, and time usage
- device access
- mounted storage
- outbound capability endpoints

These constraints should be summarized for Core and product surfaces without exposing backend-private details as stable protocol fields.

## Workspace Contract

Sandbox workspace inputs should be portable and workspace-relative where applicable.

Workspace inputs may include:

- files
- directories
- repository checkout
- mounted local directory
- object-store mount
- generated task files
- attachments
- environment entries

Manifest workspace targets should not rely on absolute local paths or path traversal.

Workspace inputs and environment values may be durable or ephemeral. Secret values, short-lived credentials, and ephemeral mounts must stay out of any future durable snapshot state.

Agents must not receive writable access to Core-managed config or server-control areas unless the runtime is explicitly a trusted Core maintenance agent.

For reusable container and managed-sandbox sessions, the sandbox should expose a stable workspace root and a fixed set of declared slots before worker execution begins.

The slot paths and access envelope are sandbox constraints.

Files in declared source/output slots follow their synchronization owners. Generic retained working volumes also contain arbitrary working data outside Git, Artifact or synchronization inventories; slot refresh MUST NOT erase that data.

Core replaces the incarnation on a change to mount paths, working directories, provider-visible process environment or static filesystem policy unless the provider declares that exact change live and proves application to the original incarnation. A gateway configuration update or provider attach API alone proves no change to a running Worker. The stock profile keeps these inputs static.

Live native egress update is post-rc2; a native policy change recycles the Sandbox.

The sandbox summary may describe stable slot refs and access classes, but it must not expose raw host paths, backend mount handles, upload handles, temporary object-store keys, or provider credential material.

## Retained Working Volumes

[Storage](storage.md) owns generic whole-volume retention. Sandbox owns only the admission and containment of their attachment. A replacement may attach the same retained storage after all previous writers are fenced and the image's inherited storage layout, access audience, mount policy and ownership remain compatible. A volume is not an execution identity or an authority cache. Contents need no per-file-format support to survive.

One retained association has at most one current writable physical attachment; concurrent members share that attachment only through an admitted group with separately owned mutable work slots. No second attachment, competing assigned writer for the same slot, or transfer from an unfenced predecessor is authorized. Full shared-volume access is not protection against deliberate sibling modification. [User-Selected Workspace-Shared Sandboxes](legacy:docs/decisions/20261008-user_selected_workspace_shared_sandboxes.md) records the accepted trust boundary.

A storage association MUST NOT grant access to another Sandbox's retained files merely because Workspace, user, image or backend matches. Sharing remains exactly the existing explicitly admitted Sandbox trust boundary; independent adjudication receives separate storage and only its authorized candidate inputs. Static mount changes require replacement when the backend cannot apply them safely in place. Containers derived from the same compatible base SHOULD reuse storage without copying only Git files or registered Artifacts. Root filesystem and process snapshots are separate features.

## Sleep And Wake

An idle Sandbox sleeps. Core orders its incarnation absent after no attempt is admitted and required collection is complete. The retained Volume stays.

A wake is a new incarnation on the same retained Volume, attached only after the previous writer is proved absent. Bytes on disk are complete, including dirty and untracked working files, and Workers continue on them. Processes, memory and live authority are not restored. A wake authorizes again before work is admitted: it uses current Policy, current grants, current credentials and the current image. A Worker may resume its retained native conversation from the Volume under the rules of [Sandbox participant](runtime-model.md).

A provider snapshot may shorten a wake. It is an optimization and never continuity truth.

Observable conformance requires that dirty and untracked bytes are present after a wake, that authority from before the sleep is refused, and that the first Turn after the wake runs under fresh authority.

## Deferred Backend Snapshot Boundary

Backend snapshot of processes or memory, suspend and resume of live processes, rollback, and clone have no current OpenKit record, lifecycle, or behavior contract. [Sleep And Wake](#sleep-and-wake) owns the one current behavior, which keeps the Volume only. They are future and non-authorizing. Any later owning specification must distinguish:

- materialized files that should be preserved
- mounted external data that should not be copied into snapshots
- runtime cache that can be discarded
- secrets that must not be persisted
- artifacts that should be registered separately

No current workflow may use a backend snapshot as Sandbox participant continuity or Workspace truth. Knowledge is never Sandbox state.

## Resource Limits

Sandbox may enforce resource limits.

Examples:

- CPU
- memory
- disk
- wall-clock time
- concurrent processes
- network egress
- token or model usage through agent capability gateways

Resource limits may also appear in agent setup config and runtime policy. Permission policy may require approval before using more expensive or risky limits.

## Deployment Modes

Sandbox semantics should work across:

- container mode
- microVM mode
- remote agent mode
- managed sandbox provider mode

Container, microVM, and managed-provider modes can provide stronger security and adjudication isolation when separately proved, but each has different startup, filesystem, network, snapshot, and tool-compatibility trade-offs.

## Sandbox Summary

Core may expose a sandbox summary for product surfaces and audit.

A product-safe sandbox summary may carry:

- access (`none`, `read-only`, `read-write`)
- workspaceRootRefs (Core-relative workspace input references, not absolute local paths)
- summary (a short nullable label)

Backend type, health, and version should remain separate from the sandbox summary unless a future core model intentionally promotes them into sandbox semantics.

The summary should not expose sensitive paths, raw provider handles, secret values, or backend-private payloads.

## Must Not Expose

Sandbox summaries, protocol records, audit records, and product surfaces must not expose:

- absolute local paths
- raw provider handles
- container IDs
- VM IDs
- process IDs
- raw environment variables
- secret values
- temporary credential material
- private network topology
- backend-private sandbox payloads
- unrestricted mount details

Implementations may expose stable summaries, redacted labels, or Core-issued IDs when users need to understand where work ran.

## Invariants

- Sandbox MUST remain separate from permission and capability.
- Work inside the Sandbox MUST NOT require OpenKit approval. External traffic follows its owning route: Gateway-required integrations remain mediated; admitted public non-LLM grants and separately authorized non-LLM REST grants use their exact network and credential contracts. A public-class grant supplies no platform credential and no LLM or Gateway-route authority. The boundary enforces its existing host, port, binary, method and path rules, not headers, query values, MCP tool names or bodies; network reachability never substitutes for a required Gateway decision. ([decision](legacy:docs/decisions/20260930-public_endpoints_by_admitted_grant.md)).
- Sandbox summaries MUST NOT expose absolute local paths, raw provider handles, container IDs, process IDs, environment variables, secret values, temporary credentials, private network topology, or backend-private payloads. A restricted administrator configuration projection of admitted non-secret native defaults and overrides is not a Sandbox summary or a live process dump. It retains current administrative authorization and excludes secrets and unclassified image values. The rationale is recorded in [a decision record](legacy:docs/decisions/20260930-native_environment_managed_outside_the_sandbox.md).
- Workspace inputs SHOULD be workspace-relative or Core-issued references rather than absolute local paths.
- Secret values MUST NOT be persisted in sandbox snapshots.
- Runtime backends MUST NOT become the source of truth for product workflow, artifact lineage, audit lineage, or public API semantics.
- Reusable sandboxes MUST NOT treat dynamic slot contents as canonical workspace truth until NanoCore imports and records them through the owning storage and workspace synchronization contracts.
- Static sandbox layout changes that the backend cannot apply safely MUST require a replacement sandbox or a blocked launch diagnostic.
- Runtime capacity MUST remain cleanup-owned when the backend cannot prove that every accepted create path has been terminated.
- An accepted Sandbox create or delete that is not proved inside its original deadline, or failure of the epoch's own containment or effect infrastructure, MUST invalidate the complete owning epoch. Loss of the epoch's own containment requires immediate invalidation. Capacity MUST stay fenced until the prior effect domain is terminated and a fresh epoch passes readiness and absence-of-prior-state proof.
- launch-scoped Sandbox deletion MUST NOT force replacement of a compatible shared execution-substrate epoch when exact deletion and continued host-to-Sandbox security and adjudication isolation are proved.
- Shared-Sandbox co-residency MUST name its conversation-context, Workspace-write, or security and adjudication isolation level and MUST NOT derive security and adjudication isolation from logical namespacing.
- Ordinary Sandbox participant close in a shared Sandbox MUST preserve compatible siblings after exact local cleanup; uncertainty MUST stop admission and widen cleanup before capacity returns.
- Off-peak rebuild MUST remain a zero-active-Turn freshness optimization with measured idleness and age triggers, ordinary replacement, and no security, correctness, recovery, or stale-read authority.
- Confirmed or unexcluded loss of host-to-Sandbox security and adjudication isolation MUST trigger the fail-closed epoch invalidation, interruption, non-publication, credential-protection, audit, and fresh-request boundary above; partial process or Sandbox cleanup and prior environment reuse are prohibited.
- Core MUST issue a Sandbox incarnation ID and a Worker ID once and MUST NOT reuse either. A stopped Worker MUST NOT start again under its ID.
- One Sandbox incarnation MUST have at most one Worker Shim start.
- A work slot MUST NOT be described or used as a containment for an unproved stop.
- A draining incarnation MUST NOT admit a new attempt or a new Worker and MUST NOT become accepting again.
- A drain MUST NOT extend an attempt deadline. Core MUST order the recycle at the cutoff even if a sibling hangs.
- A wake MUST NOT restore processes, memory or live authority, and MUST authorize again before it admits work.
- A Worker whose fence is not effective MUST NOT enter a shared Sandbox without the explicit share of the Login owner.
