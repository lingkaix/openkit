---
status: Accepted
---
# Sandbox Model

This document owns execution isolation, Sandbox scope, the long-running Sandbox and its incarnation, draining, sleep and wake, runtime-environment constraints, Workspace input rules, snapshot and persistence boundaries, resource boundaries, Sandbox summaries, and backend containment.

A Sandbox is a selectable retained Worker environment associated with its retained storage. It can host several Workers over time, sleep while idle, and wake on demand. A Sandbox incarnation is one replaceable physical realization of that environment, with its own Core-issued identity. Unless a rule says otherwise, containment, co-residency, cleanup and isolation concern the incarnation rather than the retained environment.

Sandbox constrains where work runs and what execution can reach. [Policy](policy.md) decides authority, [Runtime](runtime-model.md) owns scheduling and Sandbox participants, [Agent Supply](agent-supply.md) owns declared environment requirements, [Vault](vault.md) owns secret material, [Storage](storage.md) owns retained bytes, [Mediation](mediation.md) owns governed external operations, and [Fault Tolerance](fault-tolerance.md) owns effect uncertainty and recovery responsibility.

This document does not own those neighboring concerns, deployment topology, exact record fields, backend-native payloads, or backend-specific lifecycle mechanisms.

## Principles

- Permission and reachability are different: Policy can allow an action that containment prevents, and reachability cannot grant authority.
- Product state belongs to Core records. Backend-native identifiers, policy files, provider payloads, logs and file-transfer primitives remain private evidence and diagnostics.
- A shared Sandbox provides a shared trust and failure domain. It does not imply security and adjudication isolation between its participants.
- A retained environment and its physical incarnation have different lifetimes. A wake preserves retained bytes and replaces the incarnation.
- An isolation claim is no stronger than the proof of the boundary that enforces it.

- Core product state, user-visible workflow, review gates, Artifacts, audit lineage, Workspace change records and public operation meaning MUST remain authoritative when a backend changes. Backend-native records MUST remain evidence unless Core accepts and records them through the owning product boundary. (`A-SBX-1`; tier 1; enforced by: review)
- A backend MUST own its runtime effects, including incarnation lifecycle, process launch, filesystem and network enforcement, credential delivery, file transfer and teardown. When a required backend capability is absent, admission MUST fail before launch with an explainable result. (`A-SBX-2`; tier 2; enforced by: review)

## Backend Ownership Principle

Core decides desired state, admission, authority, product outcome and release. The backend realizes effects and reports what it observes. This split permits backend replacement without turning a backend's private model into the product model.

- A backend substitution MUST preserve the Core/backend ownership split and every declared Sandbox promise. It MAY provide additional isolation, but it MUST NOT weaken or overstate the selected isolation level. (`A-SBX-3`; tier 1; enforced by: review)

## Boundary

- A Worker MUST have full permission inside its Sandbox, and work inside the Sandbox MUST NOT require OpenKit approval. Its runtime MUST avoid native permission prompts; a residual prompt MUST receive allow once by default. Neither behavior grants authority beyond the Sandbox boundary or the applicable mediated route. (`A-SBX-4`; tier 1; enforced by: review)
- Catalog and built-in Model Context Protocol (MCP) integrations, integrations that use Gateway-held credentials, and external operations whose Policy requires mediated approval or audit MUST use the MCP Gateway. An administrator-declared credential-free, non-large-language-model (non-LLM) public endpoint MAY instead use an exact Sandbox network grant. The public route MUST NOT grant a platform credential, LLM authority, Gateway-route authority or managed capability authority. Its admission MUST classify the route before execution, and its network boundary MUST enforce the declared host, port, executable, method and path rather than inspect headers, query values, MCP Tool names or request bodies. Separately authorized credentialed non-LLM Representational State Transfer (REST) grants keep their own network and credential contracts. (`A-SBX-5`; tier 1; enforced by: review)
- The MCP Gateway MUST NOT host a local MCP process for a Sandbox. Configuration, tools and MCP servers inside the Sandbox MUST remain available to its Workers under the Sandbox boundary. (`A-SBX-6`; tier 2; enforced by: review)
- A Sandbox MAY permit broad ordinary process execution inside its boundary. Network egress MUST be denied by default and opened only by explicit governed authority, and that freedom MUST NOT weaken host-to-Sandbox filesystem, network, credential, secret or resource containment. (`A-SBX-7`; tier 1; enforced by: `apps/nanocore/src/contract/workers-get-the-setup-of-their-agent.test.ts` cases "reaches the destinations and directories that its Agent and its Workspace grant, and no other" and "reaches no destination in a Thread whose rules do not give the network to its Agent", review)
- Confirmed loss, or inability to prove, host-to-Sandbox security and adjudication isolation MUST stop new admission, external effects and egress for the owning Runtime Epoch; interrupt every affected Turn and Sandbox participant; withhold unaccepted output; revoke runtime control handles; hold the complete epoch under its execution-host fence; protect potentially exposed Vault material through its revocation or rotation owner; and retain only redacted audit evidence. Cleanup MUST terminate the complete effect-capable failure domain rather than reuse the prior environment or remove only one process or Sandbox. Reuse MUST require a fresh Runtime Epoch with fresh containment proof, after which only inspection or a fresh authorized request MAY proceed. This promise MUST NOT be read as automatic escape detection or authority for a new incident-response lifecycle. (`A-SBX-8`; tier 1; enforced by: review)

## Long-Running Sandbox

A long-running Sandbox is the retained environment. A Sandbox incarnation is its physical containment and aggregate-resource boundary. A Worker incarnation is one process tree for one authorized Worker start. The Worker Shim is the control process inside an incarnation. The environment provider is the owner outside the Sandbox that keeps an incarnation present or absent, owns its edge and retained-volume attachment, and reports its inventory.

- Core MUST issue each Sandbox incarnation identity once and MUST NOT reuse it. Every lifecycle operation MUST address that incarnation, and backend-private locators MUST NOT select or replace the Core identity. The [retained format register](retained-format-register.json) owns the exact retained mapping. (`A-SBX-9`; tier 2; enforced by: review)
- Core MUST issue each Worker incarnation identity before its start order and MUST NOT reuse it. The Worker Shim MUST realize that identity at most once. A stopped Worker MUST NOT start again under the same identity, and one Worker process MUST run one Harness session for one Thread. (`A-SBX-10`; tier 2; enforced by: review)
- One Sandbox incarnation MUST have at most one Worker Shim start. The Shim MUST converge on Core's desired Worker set, connect outward to Core, and report a complete inventory as evidence rather than authority. (`A-SBX-11`; tier 2; enforced by: review)
- Each environment provider MUST declare the scope of its absence proof, and each Worker adapter MUST declare either an exact stop with its proof kind or a best-effort stop. An unproved best-effort stop MUST follow [Draining](#draining). An instance hold MAY end only through exact stop proof, qualified replacement of its Runtime Epoch on the same target, or a verified permanent physical fence. (`A-SBX-12`; tier 3; enforced by: review)
- Core MUST keep admission and lifecycle authority as desired state. A provider or Worker Shim report MUST NOT grant admission, release capacity or decide a product outcome. (`A-SBX-13`; tier 1; enforced by: review)
- A Sandbox incarnation MUST be either accepting or draining. Placement MUST require the accepting state. (`A-SBX-14`; tier 3; enforced by: review)

## Sandbox Scope

A Sandbox can be scoped to one Sandbox participant, Workspace, Thread, Turn, remote provider session or reusable runtime pool.

The base placement is a shared long-running Sandbox for compatible participants from distinct Threads. The restricted placement is one Worker in one Sandbox. A selected retained environment constrains placement but grants no authority, and static compatibility does not permit substitution for that selection.

- Shared placement MUST keep each participant's Core identity, authority, Thread and Turn lineage, mutable Workspace slot, output staging, sequence, interruption, evidence and terminal outcome separate. (`A-SBX-15`; tier 1; enforced by: review)
- Restricted placement MUST be used when security and adjudication isolation is required, or when the owner does not accept the shared failure domain of Draining. The placement MUST be visible and enforced without a separate consent step. (`A-SBX-16`; tier 1; enforced by: review)
- A historical Sandbox participant for a Thread MUST NOT retain a resident binding after its successor becomes current. (`A-SBX-17`; tier 2; enforced by: review)
- Shared-Sandbox admission MUST use one static compatibility envelope covering the Workspace, admitted trust class, runtime image, declared Harness set, operating-system identity and process visibility, filesystem and mount posture, native network policy, static provider attachments, aggregate resource class, sensitivity class and containment policy. A change to a create-time provider attachment MUST require a new incarnation. (`A-SBX-18`; tier 2; enforced by: review)
- Core-mediated permission, MCP configuration, Vault grant choices, Turn payloads, Thread history, native conversation handles, raw secrets, runtime credentials, temporary upload handles, output content, Worker-private caches and short-lived effect authority MUST stay outside the static compatibility envelope. Each dynamic input MUST remain bound to its exact Sandbox participant and Turn. (`A-SBX-19`; tier 1; enforced by: `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` case "ends with its Turn, and never reaches the Turn of another Worker", review)
- Several launch-scoped Sandboxes MAY share one compatible Runtime Epoch. That shared epoch MUST remain a wider failure and cleanup domain and MUST NOT grant shared participant identity, permission, Workspace authority or continuity. (`A-SBX-20`; tier 1; enforced by: review)
- Ordinary participant termination in a shared Sandbox MUST clean only that participant when exact local cleanup and continued sibling safety are proved. It MUST NOT delete the shared Sandbox or stop a healthy Harness only because one participant ends. If local cleanup is not proved, the incarnation MUST enter [Draining](#draining) and remain held. Cleanup MAY widen to the Runtime Epoch only after an independently established whole-Host fault proves that the execution host or its shared containment or effect infrastructure is the failure domain. (`A-SBX-21`; tier 2; enforced by: review)

## Isolation Levels

Every Sandbox isolation claim uses one of these levels:

| Isolation level | Meaning |
| --- | --- |
| Conversation-context isolation | Model history, prompts, Tool state, sequence, interruption target and transcript remain bound and routed separately. |
| Workspace-write isolation | Mutable work, Turn inputs, outputs, transcripts, control slots and candidate changes use separately addressable namespaces with conflict-checked application. |
| Security and adjudication isolation | One execution cannot inspect or influence another execution's memory, credentials, filesystem, model context or decision evidence. |

- Every Sandbox isolation claim MUST name exactly one isolation level. (`A-SBX-22`; tier 2; enforced by: review)
- Conversation-context isolation in a shared Sandbox MUST use one Harness process for each Harness session. Harness multiplexing MUST NOT be admitted. (`A-SBX-23`; tier 2; enforced by: review)
- Reusable Sandboxes SHOULD use launch-private static slots and Turn-dynamic slots for Workspace-write isolation. Those slots MUST NOT expose a shared writable canonical Workspace tree and MUST NOT be described as a security boundary. (`A-SBX-24`; tier 1; enforced by: review)
- Shared-Sandbox co-residency MUST NOT claim security and adjudication isolation unless stronger operating-system isolation is proved. Filesystem namespacing under one operating-system identity MUST be described only as Workspace-write isolation. (`A-SBX-25`; tier 1; enforced by: review)
- Independent adjudication, adversarial work, incompatible credential visibility, incompatible trust classes, authorization-sensitive work and strict-risk work MUST use separate Sandboxes whenever shared process memory, writable state, credentials, context, warm state or model state could undermine security and adjudication isolation. (`A-SBX-26`; tier 1; enforced by: review)

## Shared-Sandbox Lifecycle And Failure

- Shared-Sandbox creation MUST admit its static compatibility envelope and bounded Harness set before any participant opens. Participant admission MUST recheck the current envelope, exact Harness compatibility, capacity, the one-current-participant-per-Thread rule, required isolation level and active Core scheduling reservation. (`A-SBX-27`; tier 2; enforced by: review)
- A missing or conflicting admission input MUST block admission rather than select an approximate Sandbox or Harness. Work excluded by a private scheduling reservation MUST use another compatible ordinary Sandbox or remain queued for normal dispatch when none is available; it MUST remain non-terminal. Goal-dispatched work MUST remain an ordinary Task without a separate Goal placement pin. (`A-SBX-28`; tier 2; enforced by: review)
- A change to a static compatibility input MUST make the resident Sandbox stale for new participants and MUST require drain and replacement. Existing non-security-sensitive Turns MAY finish under their pinned authority; credential compromise, permission revocation, containment uncertainty and other security-sensitive changes MUST interrupt affected work and use the owning cleanup boundary immediately. (`A-SBX-29`; tier 1; enforced by: review)
- A normal participant close MUST release only that participant's capacity after its native context, routes, mutable slots, outputs and evidence staging satisfy their owners. Before a warm successor reuses the authorized attachment, Core MUST seal predecessor ingress, join admitted commands, collect required work, prove the predecessor member and its private state absent, and give the successor current authority without predecessor secret material. (`A-SBX-30`; tier 1; enforced by: review)
- A normal Turn close MUST close its Core execution attempt and release exclusion only after exact Turn-local quiescence, proved fencing and closeout barriers. It MUST NOT require Sandbox deletion. (`A-SBX-31`; tier 2; enforced by: review)
- A normal Sandbox close MUST stop new admission, settle or truthfully interrupt admitted work, revoke resident route authority, collect required output and evidence, and stop the complete Sandbox effect domain. Before it releases a claim, its proof MUST cover every original member and every admitted original effect carried for that incarnation, and Core MUST read back the durable Workspace cleanup for every covered member and original run package. A saved stop result alone MUST NOT finish release. (`A-SBX-32`; tier 2; enforced by: `apps/nanocore/src/contract/places-wait-for-the-proof-of-the-host.test.ts` cases "goes to other work only after the Host proved that the first Worker is gone" and "is not given to other work after a crash of Core before the same proof", review)
- Harness or Sandbox failure MUST preserve the truthful result that each affected Turn's lifecycle owner decides from that Turn's own evidence. Failure or cleanup uncertainty MUST NOT infer a common result, substitute one participant for another, return affected capacity before the wider boundary is fenced, or replay work automatically. Restart MAY adopt only exact surviving bindings under the runtime owner's proof contract; otherwise later work requires fresh admission. (`A-SBX-33`; tier 1; enforced by: review)

### Draining

Draining is the visible, explicitly accepted degraded mode of a Sandbox incarnation after a Worker stop is not proved. The decision is durable and monotonic.

- Core MUST decide and durably record Draining. The decision MUST be visible to every affected Task and to Users in the current admitted Workspace audience. It MUST close admission against a racing start, fix the admitted-attempt set and its cutoff, and preserve both across a Core restart. The cutoff MUST be the latest original deadline in that set. (`A-SBX-34`; tier 3; enforced by: review)
- A draining incarnation MUST admit no new attempt or Worker and MUST NOT give an admitted attempt or prepared claim a new deadline. It MUST NOT become accepting again. (`A-SBX-35`; tier 3; enforced by: review)
- A sibling attempt in the admitted set MAY finish only within its own deadline. (`A-SBX-36`; tier 3; enforced by: review)
- Core MUST order incarnation recycle when the last admitted attempt ends or at the cutoff, including when a sibling hangs. (`A-SBX-37`; tier 3; enforced by: review)
- Recycle MUST stop the incarnation from outside and prove the absence of every process, mount and accepted mutation in it. Core MUST settle each sibling by its own identity and evidence. Physical absence MUST NOT release a claim until full original membership and effect coverage and the durable Workspace cleanup of every covered member and run package are also proved. (`A-SBX-38`; tier 3; enforced by: review)
- Queued Turns from Threads in the recycled Sandbox MUST remain queued until the wake and resume dispatch only after it. (`A-SBX-39`; tier 3; enforced by: review)
- Only Core decides when to recycle the Sandbox. Core MUST order immediate recycle if no sibling is eligible to finish, the fence for the unproved Worker is ineffective or the placement has one Worker per Sandbox. Core MUST also evaluate an administrator’s order even while siblings are active and recycle immediately if the order is authorized. Creating the environment or belonging to the Workspace grants no such privilege. An idle stop still requires current Workspace write authority and access to the affected work. (`A-SBX-40`; tier 3; enforced by: review)
- Draining MUST bound when Core orders recycle but MUST NOT claim that sibling work completes. During the drain, participants sharing one operating-system identity and filesystem MAY change sibling work, caches and services. An admission that does not accept that shared failure risk MUST select restricted placement. (`A-SBX-41`; tier 3; enforced by: review)
- Physical capacity MUST remain charged until producers are closed, every carried effect is covered and absence is proved. A claim with an unknown outcome MUST remain held, and an unreachable provider MUST leave a visible hold under [Fault Tolerance](fault-tolerance.md#exit-of-every-hold). If the Sandbox can be released while its Volume cannot be inspected, the Volume MUST keep its original writer and generation as an independent hold until exact inspection settles it. (`A-SBX-42`; tier 3; enforced by: `apps/nanocore/src/contract/places-wait-for-the-proof-of-the-host.test.ts` case "goes to other work only after the Host proved that the first Worker is gone", `apps/nanocore/src/storage/stopped-work.contract.test.ts` case "shows an administrator every Sandbox that lost work still holds, and says when its state is not known", review)
- Uncertainty about a Sandbox create or delete MUST hold that Sandbox instance, its unresolved claims, its physical place and its Volume writer without affecting other Sandbox instances or invalidating the Runtime Epoch. Core MUST NOT repeat a create. [Fault Tolerance](fault-tolerance.md#exit-of-every-hold) defines when Core must repeat the original whole-Sandbox delete. Each repeat MUST use the same request identity and immutable target on the original Runtime Epoch. A repeat MUST NOT create a new delete or extend the original deadline. An unsupported or unqualified Host MUST receive no repeat. The hold MUST remain until exact stop proof, qualified Runtime Epoch replacement on the same target, or a verified permanent physical fence. (`A-SBX-43`; tier 3; enforced by: review)

### Fence Effectiveness

- A Core fence MUST gate mediated routes and future helper calls, but it MUST NOT claim to recall material already delivered to a guest. Credentials and remote effects already issued MUST remain with their revocation, expiry and outcome owners. (`A-SBX-44`; tier 1; enforced by: review)
- An ordinary native Login switch MAY release that Login inside a shared Sandbox without stopping the Sandbox only after the original member's child stop and private-state wipe are acknowledged. A failed or unknown stop or wipe MUST order Draining immediately. (`A-SBX-45`; tier 2; enforced by: review)
- For-cause revocation and narrower-audience direct exposure MUST require physical containment rather than a mediated fence alone. (`A-SBX-46`; tier 1; enforced by: `apps/nanocore/src/runtime/withdrawn-credentials.contract.test.ts` case "stops the Worker that has the credential before %s succeeds, and keeps its files", `apps/nanocore/src/contract/a-worker-gets-a-secret-as-a-file.test.ts` case "is taken away by %s, which succeeds only after the Worker is stopped", review)
- A Worker that reaches a vendor directly through a native Login MUST enter a shared Sandbox only through an explicit share from that Login's owner. The share MUST disclose that the route has no Core cap or meter, and any doubt about the Worker's stop MUST recycle the Sandbox immediately. (`A-SBX-47`; tier 1; enforced by: review)

### Version Mismatch

- Core MUST refuse an environment provider whose transport revision differs from the revision of Core, or a Worker image or Worker Shim whose published contract ID (`openkit-worker-v2`), selected adapter pair, required features or live report is absent, malformed, changed across polls or incompatible with Core, before any credentials, imports or work commands are delivered. Core MUST close admission to an incompatible Sandbox incarnation and retire it under the Sandbox stop and release rules. Core MUST NOT create a replacement solely because of a refusal. Subsequent authorized work MAY use a newly admitted incarnation on the current authorized image after the applicable release proofs. (`A-SBX-48`; tier 3; enforced by: `apps/nanohost/src/session/nanocore_session.rs` case "transport_revision_mismatch_is_typed_before_readiness_or_effects", `apps/nanocore/src/contract/workers-start-only-from-an-accepted-image.test.ts` case "fails its Turn visibly when it %s, and later work gets a new Worker", review)
- A refused execution host MUST receive a compatible payload through authorized replacement before it renews its Runtime Epoch. If replacement is unavailable or the mismatch remains, Core MUST stop retries and show a maintenance hold. [Contract Evolution](contract-evolution.md#version-and-capability-discovery) owns the transport revision and the refusal. (`A-SBX-49`; tier 3; enforced by: review)

### Observable Conformance

- Shared-Sandbox conformance MUST demonstrate at least two Workers of different Harnesses, serving participants from distinct Threads in one Sandbox, with separate conversation-context and Workspace-write isolation. (`A-SBX-50`; tier 2; enforced by: review)
- Shared-Sandbox conformance MUST demonstrate bounded concurrent Turns with independent authority and outcomes, and an exact local close that leaves compatible siblings usable. (`A-SBX-51`; tier 2; enforced by: review)
- Draining conformance MUST demonstrate an unproved Worker stop, a sibling finishing, a queued Turn waiting, incarnation recycle, complete release proof and later fresh admission. It MUST also demonstrate the cutoff with a hung sibling, a racing start and a Core restart. (`A-SBX-52`; tier 3; enforced by: review)
- A security and adjudication isolation claim MUST have independent proof of its operating-system user, namespace, mount, process, credential and traversal boundaries, or of a separate-Sandbox boundary. Path names alone MUST fail conformance. (`A-SBX-53`; tier 1; enforced by: review)

## Off-Peak Freshness Rebuild

Off-peak rebuild is a freshness and latency control for a long-resident warm Sandbox. It is not a security control, correctness mechanism, availability promise, recovery dependency or substitute for fresh Turn admission.

- Off-peak rebuild MUST remain disabled until measured residency traces establish its fixed idleness and age thresholds. A schedule or guessed threshold MUST NOT authorize it. (`A-SBX-54`; tier 3; enforced by: review)
- When both thresholds are met and no resident participant has an active Turn, Core MAY drain the Sandbox, discard disposable local state, initialize a replacement from current owners, prove it ready and make it warm. An arriving request MUST use another freshly admitted compatible Sandbox and MUST NOT wait for or reuse the retiring Sandbox. (`A-SBX-55`; tier 3; enforced by: review)
- Off-peak rebuild MUST NOT begin while work is in flight or interrupt a Turn. A failed drain, close, initialization, materialization or readiness check MUST leave the old or partial Sandbox non-admitting and follow the ordinary wider cleanup boundary. The failure MUST NOT lose retained work; it MAY lose only warm-start latency. Later work MUST use another fresh Sandbox or receive the existing unavailable or cleanup-required result. (`A-SBX-56`; tier 3; enforced by: review)
- Off-peak rebuild MUST NOT authorize stale reads, replace fresh admission, prove credential revocation or isolation, discard retained working volumes, justify process snapshots, widen warm-pool scope or become a recovery dependency. Conformance MUST prove the measured threshold pair, zero active Turns, ordinary re-initialization from current owners and no admitted capacity or correctness claim after a failed rebuild. (`A-SBX-57`; tier 3; enforced by: review)

## Workspace Contract

Workspace inputs can include files, directories, repository checkouts, mounted directories, object-store mounts, generated task files, attachments and environment entries. The exact materialization mechanism is private to the runtime owner.

- Workspace input references SHOULD be portable and Workspace-relative when applicable. A portable input MUST NOT depend on a host-local path or traverse outside its declared source root. The configuration schema owns the syntax of a mount target inside the Sandbox. (`A-SBX-58`; tier 1; enforced by: review)
- Secret values, short-lived credentials and ephemeral mounts MUST stay outside every durable Sandbox snapshot. (`A-SBX-59`; tier 1; enforced by: review)
- A Worker MUST NOT receive writable access to Core-managed configuration, server data roots, Vault storage, server-control areas or backend controls. (`A-SBX-60`; tier 1; enforced by: review)
- A reusable container or managed Sandbox SHOULD expose a stable Workspace root and its declared slots before Worker execution. Slot refresh MUST follow each slot's synchronization owner and MUST NOT erase arbitrary working data outside Git, Artifact or synchronization inventories. (`A-SBX-61`; tier 1; enforced by: review)
- A change to mount paths, working directories, provider-visible process environment or static filesystem policy MUST replace the incarnation unless the provider declares that exact change live and proves its application to the original incarnation. A native network policy change MUST replace the incarnation. An admitted grant, configuration update or provider attachment call alone MUST NOT prove a running Worker changed. (`A-SBX-62`; tier 2; enforced by: review)

## Retained Working Volumes

[Storage](storage.md) owns generic whole-volume retention. Sandbox owns admission and containment for attaching that storage.

- A replacement MAY attach the same retained storage only after every previous writer is fenced and the image's inherited storage layout, access audience, mount policy and ownership remain compatible. A retained volume MUST NOT become an execution identity or an authority cache, and its arbitrary working bytes MUST be able to survive without per-file-format support. (`A-SBX-63`; tier 2; enforced by: review)
- One retained association MUST have at most one current writable physical attachment. Concurrent members MAY share that attachment only through an admitted group with separately owned mutable work slots. A competing writer, second attachment or transfer from an unfenced predecessor MUST be refused. Full shared-volume access MUST NOT be described as protection from deliberate sibling modification. (`A-SBX-64`; tier 2; enforced by: review)
- A matching Workspace, User, image or backend MUST NOT grant access to another Sandbox's retained files. Sharing MUST remain inside the explicitly admitted Sandbox trust boundary, and independent adjudication MUST use separate storage with only its authorized candidate inputs. (`A-SBX-65`; tier 1; enforced by: review)
- A static mount change MUST replace the Sandbox when the backend cannot apply it safely in place. Containers derived from the same compatible base SHOULD reuse retained storage without copying only Git files or registered Artifacts. Root-filesystem and process snapshots MUST remain separate features. (`A-SBX-66`; tier 2; enforced by: review)

## Sleep And Wake

- Core MUST put an idle Sandbox to sleep after no attempt remains admitted and required collection is complete. Sleep MUST make the incarnation absent and retain the Volume. (`A-SBX-67`; tier 2; enforced by: review)
- A wake MUST create a new incarnation on the same retained Volume and attach it only after the previous writer is proved absent. It MUST preserve dirty and untracked bytes, MUST NOT restore processes, memory or live authority, and MUST authorize current Policy, grants, credentials and image before admitting work. A Worker MAY claim native continuity only when Runtime proves and resumes the exact retained native conversation. When no native resume is available, the next Turn MAY start a fresh session on the existing Thread from authorized Core records and MUST NOT present that session as native continuity. (`A-SBX-68`; tier 1; enforced by: review)
- A provider snapshot MAY shorten a wake, but it MUST remain an optimization and MUST NOT become continuity authority. (`A-SBX-69`; tier 2; enforced by: review)
- Sleep-and-wake conformance MUST prove that dirty and untracked bytes remain, pre-sleep authority is refused, and the first Turn after wake uses fresh authority. (`A-SBX-70`; tier 2; enforced by: review)

## Deferred Backend Snapshot Boundary

- A future process-snapshot design MUST distinguish retained files, mounted external data, disposable runtime cache, secret material and separately registered Artifacts. Until that design is accepted, a backend snapshot MUST remain non-authorizing. (`A-SBX-71`; tier 3; enforced by: review)
- A workflow MUST NOT use a backend process or memory snapshot as Sandbox participant continuity or Workspace authority. Knowledge MUST NOT be treated as Sandbox state. (`A-SBX-72`; tier 3; enforced by: review)

## Must Not Expose

The protocol schema owns the exact fields of a product-safe Sandbox summary. A summary is a projection, not runtime authority.

- A Sandbox summary, protocol record, audit record or product surface MUST NOT expose an absolute local path, raw provider or mount handle, container or virtual-machine identity, process identity, raw environment value, secret value, temporary credential or upload handle, temporary object-store key, private network topology, unrestricted mount detail or backend-private payload. (`A-SBX-73`; tier 1; enforced by: review)
- A product surface MAY expose stable summaries, redacted labels, Core-relative slot references, access classes and Core-issued identities when users need to understand where work ran. A restricted administrator projection of admitted non-secret defaults and overrides MAY remain separate from the Sandbox summary, but it MUST require current administrative authority and MUST exclude secrets, unclassified image values and live process dumps. (`A-SBX-74`; tier 1; enforced by: review)

## Invariants

- A selected Sandbox association MUST constrain placement and MUST NOT grant authority. Equal compatibility MUST NOT substitute another retained association. (`A-SBX-75`; tier 1; enforced by: review)
- A work slot MUST NOT be described or used as containment for an unproved stop. The Sandbox incarnation MUST remain the smallest containment unit whose absence an outside owner can prove. (`A-SBX-76`; tier 2; enforced by: review)
- Reusable Sandbox slot content MUST NOT become canonical Workspace authority until Core accepts it through the owning storage and synchronization contracts. (`A-SBX-77`; tier 1; enforced by: review)
- Runtime capacity MUST remain owned by cleanup until the backend teardown boundary proves that every previously accepted effect and create path terminated. A resource deletion, saved stop result or point-in-time empty probe MUST NOT supply complete release proof. Only an independently established whole-Host fault in the execution host's shared containment, runtime member, receipt store or effect infrastructure MUST invalidate the complete Runtime Epoch; an instance-scoped stop timeout or unknown result MUST NOT. After that whole-Host fault, capacity MUST stay fenced until every carried effect is covered, the prior effect domain is terminated and a fresh Runtime Epoch is ready and free of prior mutable execution state. (`A-SBX-78`; tier 3; enforced by: `apps/nanocore/src/contract/places-wait-for-the-proof-of-the-host.test.ts` cases "goes to other work only after the Host proved that the first Worker is gone" and "is not given to other work after a crash of Core before the same proof", review)
- Deleting a launch-scoped Sandbox MUST NOT force replacement of a compatible shared Runtime Epoch when exact deletion and continued host-to-Sandbox security and adjudication isolation are proved. (`A-SBX-79`; tier 3; enforced by: review)
- Co-resident participants and Harnesses in a shared Sandbox MUST belong to distinct Threads in one Workspace and one admitted trust class. Current eligible Workspace members MAY form the trust class of a Workspace-shared retained environment, and different responsible Users alone MUST NOT prohibit co-residency. Narrower source audiences, incompatible credential exposure and independent adjudication MUST still prevent sharing. Any other trust-class expansion MUST require an accepted contract that proves identical visibility and the required isolation level; spare capacity MUST NOT supply that proof. (`A-SBX-80`; tier 1; enforced by: review)
- Sandbox MUST remain separate from permission and technical capability. It MUST constrain reachability without making an authorization decision or claiming that reachability grants authority. (`A-SBX-81`; tier 1; enforced by: review)
