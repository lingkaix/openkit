---
status: Accepted
---
# Fault Tolerance Model

This document owns the OpenKit fault model, durable execution, the correctness properties that every aspect keeps under failure, the two planes of the execution environment, the rules for fencing, release, replacement, unknown outcomes, suspicion and occupancy, the exit of every hold, collection before loss, proportional recovery, and the limits of what OpenKit can guarantee.

OpenKit depends on parts that it cannot make reliable: its own processes and storage, networks, Worker Harnesses, and external services such as LLM providers, remote MCP servers, code hosts and channels. The rules in this document keep product data correct when those parts fail. Enforcement follows [Guarantee Tiers](doctrine.md#guarantee-tiers): Tier 1 and Tier 2 guarantees are realized through shared foundation mechanisms, and Tier 3 cases stay written down without automatic machinery. The [lifecycle contract](lifecycle-contract.json) holds the exact states, transitions and proofs of the execution environment; an enforcer written `C-<ID>` names a member of that contract.

This document does not own the authority of Core records over evidence and the trust boundaries ([Doctrine](doctrine.md)); the acknowledgement point of each store, integrity handling, retention, retained volumes, storage formats and backup procedure ([Storage](storage.md)); request identity, replay, Turn outcomes, streams, approval delivery and closeout ([Protocol](protocol.md), [Communication](communication.md)); scheduling, placement, collection, interruption, Worker replacement, Worker continuity and the execution lifecycle ([Runtime Model](runtime-model.md)); the Sandbox incarnation, draining, sleep, wake and fence effectiveness ([Sandbox](sandbox.md)); external call outcomes and enforcement points ([Mediation](mediation.md)); current authorization ([Policy](policy.md)); evidence and telemetry ([Evidence](evidence.md)); secret injection and its receipts ([Vault](vault.md)); notebook publication ([Knowledge](knowledge.md)); format compatibility, backup integrity and resets before the stable release ([Contract Evolution](contract-evolution.md)); or provider retry algorithms.

## Principles

- Acknowledge only what is durable. A success that a user, client or agent sees follows the durable commit of the content that it describes.
- Report only what the evidence establishes. A timeout, a disconnect or a crash shows that a result is unavailable, not that an effect did not happen. Unknown is a valid, visible outcome.
- Recover from durable records. The effect owner records the effect intent and the decision that permits it before dispatch, and recovery starts from those records.
- One owner and one deadline per operation. An operation that crosses a process or network boundary has one end-to-end owner and one deadline.
- Name the failure. A diagnostic names the owner that saw the failure, the check that failed and the lifecycle stage that the work reached.
- Collect valuable information while it exists. Harness, Sandbox and native state are temporary and can become unreadable or be deleted. OpenKit collects the information that it needs to understand admitted work and its result while the work runs, and does not depend on recovery at teardown or on native history.
- Continue committed work without replaying unknown effects. Normal progress and restart use the same execution owner and the same committed steps.
- Contain failure to its owning scope. A failure blocks what depends on the failed part. Shared authority, a shared writer or a loss of containment can require a wider fence.
- Attribute Boot recovery to its Workspace. Boot attributes a failure to the Workspace that caused it and continues with the other Workspaces.
- Choose for each plane what a doubt costs. From a distance a dead process, a slow process and a cut link look the same, and no mechanism removes that. OpenKit does not try to build a perfect scheduler. For decisions, exclusion, effects and receipts it chooses consistency: a doubt holds. For work in progress, observations and the capacity view it chooses availability: work continues and a stale view is replaced.
- Every hold has an exit. A hold names its owner, its bound and its exit, and blocks only what lives on the held unit.
- Keep controls proportional to reachable loss. Controls protect user content, authorization, secrets and scope isolation against failures that can actually happen. Operators are trusted, and model or Worker claims can be wrong without malice. Durable execution replaces scattered state and bespoke recovery; it does not add a parallel ledger.
- State the limits. What OpenKit cannot guarantee is written down, not hidden.

## Terms

- `Fault Source` is one of the four groups of failing parts in the [fault model](#fault-model).
- `Durable Execution` is continuation of an existing work execution from committed state and step outcomes. It is not replay of native agent code and not a new public Run.
- `Acknowledgement Point` is the durable commit after which an owner may report that content or a decision is accepted.
- `Collection Before Loss` is the rule that valuable work information is collected while its source is still readable.
- `Safe Point` is an owner-defined committed state whose facts can be recovered from durable records alone. It does not establish the current state of a dependent external execution.
- `In-Doubt Window` is an interval in which durable records do not establish whether an external effect occurred or what its result was. It includes the uncertainty after dispatch and before receipt or execution is proved.
- `End-To-End Owner` is the one owner whose deadline bounds an operation across every layer that it crosses.
- `Decision Plane` is the set of facts for which OpenKit chooses consistency: decisions with desired state, exclusion claims, effects and receipts.
- `Observation Plane` is the set of facts for which OpenKit chooses availability: work in progress, observed state, and views derived from them.
- `Fence` is the durable revocation, in Core's own store, of the authority of one incarnation. It needs no other party.
- `Stop Unit` is a unit whose owner can stop it from outside and can observe that it is absent. The outside stop unit of a Worker is its Sandbox incarnation.
- `Receipt` is durable evidence, bound to an original key, that an input was accepted, a status was final, a capture or a debit happened, or an effect was done.
- `Governed Abandonment` is the administrator decision that closes an attempt without its missing handoffs, for fenced scopes only, and records the residual effects.

An Epoch is one incarnation of the execution platform that hosts Sandboxes, for example one run of a Host process; [Runtime Model](runtime-model.md) owns its lifecycle.

## Durable Execution

The same owner advances normal work and work that is reopened after a restart.

- A completed step MUST NOT be executed again. The effect intent and the decision that permits it MUST be durable before dispatch, and a result and the local state that depends on it MUST commit together. (`A-FLT-1`; tier 2; enforced by: `apps/nanocore/src/storage/a-reservation-that-cannot-be-stored-does-not-start-the-worker.contract.test.ts` case "fails the Turn when its reservation cannot be stored, then the next one starts", `apps/nanocore/src/contract/a-worker-does-not-start-when-its-package-cannot-be-stored.test.ts` case "does not start when the directory of packages is a file", review)
- An effect with an unknown outcome MUST keep its uncertainty and its required fences. An unsafe or unproved external continuation MUST stop with a truthful state and MUST require a deliberate new admission. Recovery MUST NOT guess, replay a lost native Worker or add a parallel workflow. (`A-FLT-2`; tier 1; enforced by: `apps/nanocore/src/contract/worker-outcomes-are-never-invented.test.ts` "is reported as unfinished and never runs a second time, also when a person asks for a retry", `apps/nanocore/src/contract/interrupted-replies-stay-truthful.test.ts` "is reported as unfinished after a crash, and does not run again by itself", `apps/nanocore/src/contract/steering-tells-what-happened.test.ts` case "keeps its result through a crash; one that was on its way needs an inspection and is not sent again", review)
- Durable signals and timers MUST keep waiting and wake conditions through a restart, and MUST reuse the existing request and schedule semantics. Under the lifecycle contract, a blocking human Gate moves its bound Turn to waiting, a continuable outcome requeues that Turn, a bounded expiry fails it, and a cancellation cancels it. (`A-FLT-3`; tier 2; enforced by: review)
- When a Worker is lost, Core MUST mark the result of its executing step unknown and report the Turn as interrupted. A replacement MUST NOT resume the executing code. Continuing the work requires a newly admitted Turn. Only proof of the same native session permits a claim of native continuity. (`A-FLT-4`; tier 1; enforced by: review)
- Global dispatch MAY index Workspace-owned work, but that index MUST stay rebuildable and MUST NOT become a second durable queue. (`A-FLT-5`; tier 2; enforced by: review)
- Server-owned capacity and physical bindings are a separate effect authority. Their reservation and release MUST be idempotent under exact work identity, and a missing acknowledgement MUST NOT permit a duplicate allocation or an unproved release of capacity. Necessary Host, Worker and attachment fences MUST stay until an owner-proved replacement protects their failure boundary. (`A-FLT-6`; tier 3; enforced by: review)
- Execution history MUST keep lifecycle timing, outcomes and failed checks through the existing work-data owners; operational spans are projections of those facts ([Evidence](evidence.md#telemetry)). A journal correlation identifier MUST NOT grant execution, access or cleanup authority, and a loss of telemetry MUST NOT erase work history or decide a retry. (`A-FLT-7`; tier 1; enforced by: review)
- Durable execution MUST NOT add a public entity, a protocol status value, a separate recovery service, a duplicate universal Run or event ledger, or a second proof, reconciliation or reliability ledger beside the existing owners; one replacement execution authority is permitted. It MUST NOT change a domain owner's retry rules. It MUST NOT make native histories or opaque Worker volumes a recovery prerequisite, and it MUST NOT authorize purging them. (`A-FLT-8`; tier 2; enforced by: review)

## Planes

Core owns the decisions and records them through its durable storage owners. Around Core are providers outside the Sandbox, one Worker Shim in each Sandbox incarnation, and Worker processes that can crash, hang, ignore a stop and leave children. Every exclusive physical resource lives on one Host.

| Plane | Facts | Truth |
| --- | --- | --- |
| Decision | Turn, attempt, desired state, grants, draining and other latches | Core |
| Decision | Exclusion: one live attempt for a Thread, one resident Harness per Thread, one holder of a work slot, one Volume writer, Host capacity | Core claims |
| Decision | Effects and receipts | The gate that does the effect |
| Observation | Work in progress: processes, working bytes, transcripts | The environment |
| Observation | Liveness, inventory, usage, progress | The producer |
| Observation | Capacity view, placement hints | Derived |

A fact of the Decision Plane is a retained record. A fact of the Observation Plane is a view, except an observation that a decision cites as its proof. [Contract Evolution](contract-evolution.md#retained-data-continuity) owns that rule.

- Only Core allocates, so an environment that is cut off from Core MUST NOT gain a claim. Core MUST NOT move an exclusive physical resource across a partition: Core waits for it, or leaves it and continues on state that Core owns. (`A-FLT-9`; tier 2; enforced by: review)
- During a doubt, the environment MUST NOT get new authority, and an exclusion claim MUST stay, charged to its own incarnation, until proof of release or the proved replacement of a wider unit. (`A-FLT-10`; tier 2; enforced by: review)
- During a doubt, an effect at a Core gate MUST be refused and an unknown effect MUST hold. Its repair MUST be a read-back by the original key, never a new key. (`A-FLT-11`; tier 3; enforced by: review)
- During a doubt, work in progress MAY continue to the end of what was authorized and MUST NOT start anything new; on return it is offered under the [Acceptance Boundary](#acceptance-boundary). (`A-FLT-12`; tier 2; enforced by: review)
- During a doubt, liveness, inventory, usage and progress views are stale, and the next full report replaces them. A stale capacity view or placement hint MUST cause a refusal and MUST NOT cause a second claim. (`A-FLT-13`; tier 2; enforced by: review)

## Fencing, Release And Replacement

These rules apply to every unit of the execution environment: a Worker, a Sandbox incarnation and an Epoch. Their enforcement level follows each anchor's tier in [Guarantee Tiers](doctrine.md#guarantee-tiers).

### Fence First

- Core MUST revoke the authority of an incarnation in its own store before any other step. From then on Core MUST refuse each action of that incarnation that passes a Core gate. (`A-FLT-14`; tier 1; enforced by: `apps/nanocore/src/contract/workers-act-only-with-current-authority.test.ts` case "ends with its Turn, and never reaches the Turn of another Worker", review)
- A fence covers Core gates only: it MUST NOT count as a stop of a local process or as a release. A call that was already admitted, a grant that was already delivered, and a grant held at Sandbox level end only at the outside stop unit. A fence is effective for a Worker only when every model route of that Worker passes Core; [Sandbox](sandbox.md#fence-effectiveness) owns the consequence for sharing. (`A-FLT-15`; tier 1; enforced by: review)

### Release By Proof

- An exclusive resource MUST return to use only by a proof with three parts, in this order. First, ingress is closed: the desired state of the unit is stop, that decision is durable, and the executor refuses a start for that identity. Second, accepted work is joined: each operation that the executor accepted for that identity has a definite result, or the lifetime of the executor ended and its parent proved that end. Third, the unit is observed absent: after the first two parts, the owner of the stop unit observes that the exact incarnation is absent; a missing list entry counts only then, and only where the provider expressly defines it as proof. A Host inventory alone cannot establish absence. (`A-FLT-16`; tier 2; enforced by: `C-S12`, `C-S13`, `apps/nanocore/src/contract/places-wait-for-the-proof-of-the-host.test.ts` cases "goes to other work only after the Host proved that the first Worker is gone" and "is not given to other work after a crash of Core before the same proof", review)
- For a Worker, desired state MUST be monotonic: run, then stop, never back. A restart is a new Worker identity. (`A-FLT-17`; tier 2; enforced by: review)
- If the owner cannot establish that accepted work has ended, the resource MUST remain held until the parent proves the original execution can no longer run or expose data. A qualified replacement or verified permanent physical fence can establish this. A timeout, missed heartbeat, kill or delete acknowledgement, reconnect or clock jump alone proves neither termination nor release. (`A-FLT-18`; tier 3; enforced by: `C-H3`, `C-H4`, `apps/nanocore/src/contract/a-host-that-is-gone-for-good.test.ts` "names what the decision ends, and frees every place with it", "refuses the decision for a Host that still runs, whatever Core answers to it", review)
- The initialization of new storage before its Sandbox exists is outside Sandbox ingress, so a Sandbox stop cannot join it. The owner of the initialization MUST join all of its work, remove its helper processes, and publish or remove its staging. An uncertain helper mutation or cleanup MUST fence the Epoch, and the initializing generation MUST be retained until its owner settles it. A Sandbox stop MUST NOT make incomplete initialization usable. (`A-FLT-19`; tier 3; enforced by: review)

### Original Cleanup Readback

- A restart MUST continue cleanup from the original owner's proof. The original fence, the writer and participants that the original release covered immutably, and the acknowledgement of logical cleanup answer different questions, and a proof of one MUST NOT stand in for another. (`A-FLT-20`; tier 3; enforced by: `C-S12`, `C-S13`, `C-J2`)
- Boot MUST wait until the target is ready before applying saved stop evidence. Core MAY reuse the original physical proof without sending another stop, even when that proof already fenced the attempt. It MUST still verify the original membership, writer identities and participant outcomes and read back Workspace cleanup for every covered member and every original run package. A failed cleanup read blocks release. A saved stop cannot prove a change of Epoch. Core MAY accept an unsaved result for the original request on a later authenticated connection only for the same target, identity, deployment and physical Epoch. (`A-FLT-21`; tier 3; enforced by: review)
- The Host owner tracks the closure of each Host connection for the exact deployment, target and Epoch. An exact admitted close advances that closure; staging, allocation and an unrelated stale disconnect MUST NOT advance it. Only a distinct authenticated successor MAY qualify a closed origin, and the successor and its qualification reference MUST stay immutable and readable across later Epochs until the target is lawfully deleted. A retained proof from an earlier release MUST stay readable. Native Host history MUST NOT authorize a writer or reopen a closed connection. (`A-FLT-22`; tier 3; enforced by: `C-S13`, `C-P1`, review)
- A qualified replacement proves the old Sandbox absent. Core MUST NOT send a stop to that Sandbox. The authenticated successor MUST be ready on a different physical Epoch of the same deployment, target, Host and receipt store. Its start barrier MUST cover the old failure group, Sandboxes and mounts. The original Epoch closure MUST cover every connection that carried any admitted effect for that incarnation, including a later delete. The observing connection MUST be newer than that closure. Missing evidence blocks qualification. (`A-FLT-23`; tier 3; enforced by: review)
- A Host MUST NOT become ready on a new Epoch before its start barrier observes that the previous process group, its Sandboxes and its mounts are gone. A Host MUST answer a delete for a Sandbox of another Epoch with a failure and no effect. (`A-FLT-24`; tier 2; enforced by: `C-S13`, review)
- If an unproved stop invokes the Epoch failure owner, the Host MUST NOT send a stop result, except that an already established physical proof MAY use its bounded submission attempt before the Host handles the fault. (`A-FLT-25`; tier 3; enforced by: review)
- Physical absence cannot prove that the original storage writer detached. Every admission for reuse MUST inspect the storage again on the current Host. It MUST verify availability and detachment for the same scope, layout and Volume targets, including targets that a later layout made inactive. A failed admission read MUST refuse reuse without changing state. Inspection cannot create a fence, release a writer or delete data. (`A-FLT-26`; tier 2; enforced by: review)
- Warm reuse MUST preserve the original create and creator. If a later Turn owns the stop, it MUST identify the original writer and its generation. Before releasing claims after an Epoch change, Core MUST verify the qualified replacement and settle each original claim against the proof that covers it. Once the Sandbox stop and logical cleanup are proved, the Host slot can be released even if a successor cannot inspect a Volume. In that case Core MUST retain the hold on the original Volume writer. A later generation or quarantined Volume does not keep unrelated claims charged. Quarantined bytes MUST NOT be reused. (`A-FLT-27`; tier 3; enforced by: review)

Host closure needs no Vault receipt: Vault admits and fences its delegated writers in its own records and keeps the exact replay of a holder receipt. Retained storage that stays held leaves through a governed archive and delete after its independent stop and writer-close proofs pass, or through a Host fence when the permanent decommission of the Host is proved and complete original covers exist.

### Replace On Core-Owned State

- A fence MUST be durable in Core before a replacement starts. A replacement MUST NOT reuse an exclusive resource whose release is not proved; it takes a fresh resource and starts from state that Core owns. New capacity MUST NOT authorize a duplicate Turn. (`A-FLT-28`; tier 2; enforced by: `apps/nanocore/src/contract/places-wait-for-the-proof-of-the-host.test.ts` cases "goes to other work only after the Host proved that the first Worker is gone" and "is not given to other work after a crash of Core before the same proof", review)
- Bytes that a predecessor left MUST stay in place, and nothing is deleted because of a doubt. The successor is told that the bytes exist; OpenKit does not merge them. (`A-FLT-29`; tier 1; enforced by: review)
- A governed abandonment closes an attempt without its handoffs and MUST NOT release a physical claim. (`A-FLT-30`; tier 2; enforced by: `apps/nanocore/src/storage/stopped-work.contract.test.ts` case "frees a Thread from lost work by one decision of an administrator, and keeps the Sandbox held", review)

### Unknown Has An Owner

- Before a call crosses a boundary, the caller MUST make four things durable: the operation key, the receiver, the payload digest and the exclusion. (`A-FLT-31`; tier 2; enforced by: review)
- A read-back by the original key MUST give one of three values. Committed. Proved not committed: the receiver is quiescent, and complete authoritative history shows that the original key is absent or that the original sequence is unchanged. Unknown, which includes a receipt that was lost or overwritten. (`A-FLT-32`; tier 3; enforced by: review)
- The deadline of the operation starts the escalation in [Exit Of Every Hold](#exit-of-every-hold) and MUST NOT change the value. When a receiver can never answer, the value MUST stay unknown and replay MUST stay disabled; the logical exit is a governed abandonment. (`A-FLT-33`; tier 1; enforced by: review)

Settlement (did it commit) and absence (is it gone) have separate owners and separate tests. The owner of an operation changes by phase:

| Phase | Owner |
| --- | --- |
| The key is not yet durable | The caller. Nothing happened. |
| The key is durable and delivery is unknown. | The Core owner of the effect checks the original key. |
| Accepted | The receiver executes. Core settles by key. |
| Result produced | The producer keeps the receipt until Core acknowledges that key. |
| Reconnect | The same owner and the same key |
| The receiver restarted | Its parent proves its end. Then Core reads durable state or settles the operation as unknown. |

### NanoHost Recovery

The following recovery rules apply to NanoHost, the OpenKit execution host.

- Reconnecting NanoHost MUST NOT replay an accepted effect. A live Host finishes an accepted local effect and reports its exact status in its full inventory under the same object identity and attempt on an authoritative connection. An open standing Sandbox keeps its existing Harness monitor and bridge without another create, launch or open. (`A-FLT-34`; tier 2; enforced by: review)
- An unproved bridge start or an uncertain transfer MUST NOT authorize a rerun or an inferred launch. Sandbox withdrawal MUST use exact withdrawal and absence proof, and when a deletion is uncertain the unknown outcome MUST hold until the Host fence or a qualified successor proof covers it. (`A-FLT-35`; tier 3; enforced by: review)
- Export MUST wait for acceptance of the final status of the Turn. Process exit alone does not permit export. The ordinary release rules in [Turn Closeout And Sandbox Release](runtime-model.md#turn-closeout-and-sandbox-release) decide collection. (`A-FLT-36`; tier 2; enforced by: review)
- An image or slot failure alone MUST NOT invalidate a healthy Epoch. Gateway, backend or containment uncertainty MUST invalidate the Epoch. (`A-FLT-37`; tier 2; enforced by: review)
- Core MUST refuse a changed or ambiguous duplicate and MUST require a new owner-authorized request for any later logical retry. (`A-FLT-38`; tier 2; enforced by: review)

### Suspicion And Return

- A missed liveness signal is a suspicion. It MUST stop only routes and new placement, and the next valid signal undoes it. (`A-FLT-39`; tier 2; enforced by: review)
- A suspected party MUST return only by authenticated current lineage, exact sequence and authority that has not expired. A duplicate message MUST NOT renew liveness. Repeated suspicion MUST NOT extend the original deadline. (`A-FLT-40`; tier 2; enforced by: `C-P1`, review)
- Core MUST NOT reverse a decision to stop, recycle or abandon work. A Worker that returns after the stop decision stays stopped. Its report is evidence. The original deadline limits how long Core can wait for an uncertain Worker. (`A-FLT-41`; tier 2; enforced by: review)

### Disposable Processes

- A restart at any level is a new incarnation that continues from disk and from Core records. A new process parent MUST NOT adopt a child of its predecessor: a new Worker Shim adopts no Worker, and a new Host agent adopts no Sandbox. (`A-FLT-42`; tier 2; enforced by: review)
- A live child MAY stay across a reconnect of its parent, because the parent is the same incarnation; the full inventory confirms it. A transport reconnect alone leaves the process and its admitted originals in place. (`A-FLT-43`; tier 2; enforced by: review)

Core is not a process parent. After a Core restart the environment attaches again by lineage. A Host restart ends every warm Sandbox incarnation on that Host, including unrelated ones, and each later wake pays the cold start cost.

### Occupancy And Limits

- Before contact with the environment, the deciding writer MUST reserve in one transaction all affected claims that it owns. Obligations in other stores use receipt handoffs. (`A-FLT-44`; tier 2; enforced by: `C-P2`, review)
- A unit that is starting, stopping or unknown MUST count as occupied. Occupancy is the count of Core's own claims that are not proved released, and there MUST NOT be a second counter. The cost is stranded capacity: at most one unit for each unproved incarnation, visible, with an exit. (`A-FLT-45`; tier 2; enforced by: review)
- A hard limit exists only where each use passes a Core gate; there the reservation is the cap, and the gate enforces it at use. A route that does not pass Core has no meter and no cap, and the act that shares such material MUST say so. (`A-FLT-46`; tier 1; enforced by: review)

Core does not account CPU, memory or disk inside a Sandbox; the bounds are the maximum number of Workers of the Sandbox and the limits of its provider.

### Acceptance Boundary

An observation is replaceable: the next full report replaces it. A receipt is not replaceable.

- A receipt of a fenced attempt MUST stay acceptable as evidence by its original key. A product result MUST advance a Thread only from an attempt that is not fenced. (`A-FLT-47`; tier 1; enforced by: `apps/nanocore/src/runtime/worker-reports.contract.test.ts` case "stands after Core restarted: the same report gets its answer, and no other report changes it", review)

### Exit Of Every Hold

- For every call that can admit a Worker, mutate a Sandbox or attach a writer, a loss MUST be classified at each durable write. Before submission, the caller owns cancellation. From possible delivery through the result write, an unproved effect holds its exact stop unit. From the result write through Core settlement, the original receipt is read. After settlement, a lost acknowledgement repeats only the acknowledgement. A missing proof at any cut uses the exit of the narrowest outside owner that can join all accepted work. (`A-FLT-48`; tier 3; enforced by: review)
- A wider stop MUST be used only after the bound of the narrower one. Each affected Turn MUST keep its own result from its own evidence. (`A-FLT-49`; tier 3; enforced by: review)
- Every hold MUST name its owner, its bound and its exit, and MUST block only what lives on the held unit. The exit is automatic when the owner of the proof can be reached, and a visible human decision when that owner cannot be reached or cannot answer. A hold with an automatic exit needs no operator. A hold with a human exit MUST keep its claim charged and MUST be visible to the people who can end it. (`A-FLT-50`; tier 3; enforced by: `C-G5`, `apps/nanocore/src/storage/stopped-work.contract.test.ts` case "shows an administrator every Sandbox that lost work still holds, and says when its state is not known", review)
- If the stop of a Worker is not proved, its Sandbox incarnation drains and Core recycles it, at once when no other attempt is admitted, under [Sandbox](sandbox.md#draining). If the Worker Shim is silent or gone while the Host can be reached, the same Worker Shim MAY return by lineage inside the outage budget, and otherwise Core recycles the incarnation. In both cases physical release MUST wait until the incarnation is proved absent, and the exit is automatic. (`A-FLT-51`; tier 3; enforced by: review)
- A Host peer with a different release, or a Worker Shim peer whose published contract (`openkit-worker-v2`), selected adapter pair, required features or live report is incompatible, is refused before any effect ([Contract Evolution](contract-evolution.md#version-and-capability-discovery), [Sandbox](sandbox.md#version-mismatch)), and a message from a refused peer MUST NOT authorize anything. A definitive Worker contract refusal MUST end the affected admission with a visible reason and corrective action. When refusal wins before work submission, Core MUST fail the affected Turn. Core MUST preserve each already submitted Turn's own outcome or interruption evidence. Core MUST NOT retry or resume a Turn because of a refusal. Refusal alone MUST NOT create a maintenance hold. Unproved effects and physical claims MUST keep their existing holds until the owning release proofs are complete. For a refused Host peer, a compatible payload through an authorized replacement MUST be in place before the Host renews its Epoch; if that path is unavailable or the mismatch stays, Core MUST show a maintenance hold and stop retries. Physical release MUST wait until the fresh Epoch is proved ready and empty. (`A-FLT-52`; tier 3; enforced by: `apps/nanocore/src/contract/workers-start-only-from-an-accepted-image.test.ts` case "fails its Turn visibly when it %s, and later work gets a new Worker", review)
- Uncertainty about a Sandbox create or delete MUST hold the affected incarnation and its claims. Core MUST NOT repeat the create. When the original delete may have reached a Host that proves support for bounded repetition, Core MUST repeat only that delete while the original Epoch is online, proof is missing and the repeat allowance remains. It MUST keep the original request, identity and deadline. An unsupported Host receives no repeat. Expiration without proof leaves the instance and its claims held. A timeout alone cannot establish a Host fault. Unproved claims MUST remain held until exact stop proof, a qualified replacement or a verified permanent physical fence establishes absence. The [cleanup requirements](#original-cleanup-readback) still apply. Only an independently established Host fault permits recovery of the whole Host. (`A-FLT-53`; tier 3; enforced by: review)
- If the Host cannot be reached, routes stop, the attempt stays open with its exclusion, and the Turn shows as interrupted with an unknown outcome. A new Thread MAY be placed on other resources, but continuing this Thread on other resources MUST require a governed abandonment. Physical release MUST NOT happen by time. A Host that was declared lost MUST NOT take work again before Core has its full census. A footprint that Core cannot account for MUST be fenced and stay charged, each place of the lost work MUST be freed only by exact proof, and a late report of an ended attempt MUST NOT be accepted. The exit is human and safe. (`A-FLT-54`; tier 2; enforced by: `C-H2`, `C-S13`, `apps/nanocore/src/contract/a-host-that-does-not-come-back.test.ts` "gives its place to nobody before the same process of the Host proved the end of its Worker", "is unfinished also when the same process connects at the moment in which Core gives it up", `apps/nanocore/src/storage/stopped-work.contract.test.ts` "frees a Thread from lost work by one decision of an administrator, and keeps the Sandbox held", review)
- If a reply is lost inside Core, Core MUST read back after it observes the end of the writer. It restarts the writer if the writer can attach again, and otherwise stops the process and recovers at Boot. Claims that were charged MUST stay charged until the read-back settles, and the exit is automatic. (`A-FLT-55`; tier 3; enforced by: review)
- Provider quota exhaustion MUST prevent further use of the exhausted route. A reset can restore eligibility. It grants no spending authority. Another route requires its own authorization. Once a Core Budget is exhausted, further work MUST wait for a fresh human decision under [Mediation](mediation.md). Added spending requires approval. The owner MUST be able to see the block and cancel the work. Core MUST keep physical exclusions until release is proved safe. (`A-FLT-56`; tier 1; enforced by: review)

## Fault Model

| Fault source | Failures that can affect data |
| --- | --- |
| OpenKit and its storage | Process death between writes; restart; bug; upgrade; concurrent conflicting updates; full disk; interrupted write or append; damaged, missing or unavailable canonical storage; stale derived indexes; incomplete backup coverage. |
| Network | Lost request or response; duplicate submission; disconnect during streaming; delayed output from a released binding; partition while a remote process continues; interrupted output transfer. |
| Worker Harnesses | Crash or hang; protocol, event or format drift; malformed, missing or wrong self-reported output; lost or unreadable native history; failed native resume; Sandbox lost or deleted; files changing during collection. |
| External services | LLM provider outage, throttling, partial generation or model change; malformed model output; MCP schema or capability change; an external mutation that completes while its response is lost; credential revocation; unavailable external source bytes. |

Shared storage, hosts and execution domains can cause correlated failures across these sources.

## Correctness Properties

These are observable properties of the whole system. They add no status values.

- Accepted content MUST survive an ordinary restart: acknowledged input, decisions and published results stay readable from their owners with the same identity, content and lineage, while the storage medium remains usable. (`A-FLT-57`; tier 1; enforced by: `apps/nanocore/src/contract/accepted-content-survives-a-crash.test.ts` cases "keeps the same identity and text when the process dies right after acceptance" and "keeps everything that it acknowledged when the process dies under concurrent work", `apps/nanocore/src/contract/one-request-has-one-effect.test.ts` case "answers a repeated request for $name with the original result after a crash", review)
- A failed mutation MUST NOT have partial authority. It leaves the previous state or an explicit recovery-required state, and it never exposes partial success or an empty replacement for damaged or missing authority. (`A-FLT-58`; tier 1; enforced by: `apps/nanocore/src/contract/a-notebook-edit-loses-no-other-edit.test.ts` case "is applied once and refused once when two edits of one page start from the same revision", `apps/nanocore/src/contract/file-versions-never-change.test.ts` case "is added once when two writers follow the same version, and never from an older one", `apps/nanocore/src/contract/deleted-workspaces-stay-closed.test.ts` case "is closed or complete, never something between, wherever a crash interrupts its deletion", review)
- A failure MUST NOT invent an outcome. A timeout, a disconnect, a crash, an interruption, a lost connection, a killed Worker or a lost provider response MUST NOT be reported as proof of completion, non-execution, delivery or native continuity, or as proof that an effect did or did not happen. The effect owner expresses effect uncertainty, the recovery owner expresses any recovery requirement, and a later attempt keeps the earlier attempt's result and uncertainty. (`A-FLT-59`; tier 1; enforced by: `apps/nanocore/src/contract/worker-outcomes-are-never-invented.test.ts` cases "stays open while the connection to the Host is broken, and is the real one afterwards" and "is an interruption only after the Worker confirmed that it stopped", `apps/nanocore/src/contract/interrupted-replies-stay-truthful.test.ts` case "is reported as unfinished after a crash, and does not run again by itself", `apps/nanocore/src/contract/steering-tells-what-happened.test.ts` case "is reported as the Worker took it, keeps that result, and is delivered once", review)
- A retry MUST keep identity and effect boundaries. Repeating an accepted request within its owner's replay contract creates no duplicate work, and an effect with an unknown outcome MUST NOT be repeated automatically. (`A-FLT-60`; tier 1; enforced by: `apps/nanocore/src/contract/one-request-has-one-effect.test.ts` cases "creates $name once when the same request arrives twice at the same time" and "refuses a different content for $name under a used request identity", `apps/nanocore/src/contract/approved-tool-calls-run-once.test.ts` case "is never sent again when the process ends while the tool server works on it", review)
- Useful work MUST NOT depend on native history. If native history is unavailable, Core MUST still show the collected work and preserve the authorized records needed to start a fresh session. It MUST NOT claim to restore hidden context. (`A-FLT-61`; tier 1; enforced by: review)
- Degradation MUST keep access boundaries. A failure in one scope, Worker or external dependency MUST NOT cause OpenKit to serve another scope's data, expose a secret or skip an authorization check. (`A-FLT-62`; tier 1; enforced by: `apps/nanocore/src/contract/storage-damage-stays-in-its-scope.test.ts` case "closes only its own Workspace when the Workspace database is %s, and keeps what remains", `apps/nanocore/src/contract/authored-configuration-fails-closed.test.ts` case "of a Workspace never opens a restricted Thread when it %s", review)

## Rules By Fault Source

Each fault source adds its specific rules to the shared rules above.

### OpenKit and storage

[Storage](storage.md) realizes the acknowledgement point: one mutable control transition commits in one owning-store transaction over already durable immutable content. OpenKit uses no distributed transaction.

- A cross-scope or external effect MUST have a separately committed intent and outcome, and MUST NOT be made atomic with the owning-store transaction. File-backed publication MUST acknowledge only synchronized content and MUST report incomplete authority explicitly. (`A-FLT-63`; tier 2; enforced by: review)
- Damaged, unreadable or unsupported authority-bearing storage, and missing authority-bearing storage that a durable record expects, MUST fail closed within its owning scope. Workspace quarantine MUST preserve the original bytes and a typed diagnosis of owner and check, MUST block dependent effects, and MUST NOT substitute derived state. Recovery MUST preserve what remains in place and MUST NOT replace lost authority with a fresh empty store. (`A-FLT-64`; tier 1; enforced by: `apps/nanocore/src/contract/storage-damage-stays-in-its-scope.test.ts` cases "closes only its own Workspace when the Workspace database is %s, and keeps what remains" and "closes only the Memory of its own User when the User database is %s, and keeps what remains", `apps/nanocore/src/storage/workspace-recovery.test.ts` case "is set aside for good by an administrator, with every byte kept", review)
- Unreadable or unsupported Workspace authority MUST quarantine that Workspace as recovery-required and inspectable, and the server and healthy Workspaces MUST still boot unless shared authority or containment is affected. (`A-FLT-65`; tier 2; enforced by: `apps/nanocore/src/storage/workspace-recovery.test.ts` "keeps the Workspace closed after %s undid the restore when %s, now and after the next start")
- If Control Kernel authority or the Server configuration that startup requires is untrustworthy, the whole server MUST refuse to boot. [Storage](storage.md#server-storage-owners) identifies the Server failure domains. (`A-FLT-66`; tier 1; enforced by: `apps/nanocore/src/contract/storage-damage-stays-in-its-scope.test.ts` case "stops the start of the whole deployment when the Control Kernel database is %s", `apps/nanocore/src/contract/authored-configuration-fails-closed.test.ts` case "of a deployment stops its start when it %s, until it is corrected", review)
- A failed Core Service, Core Extension, provider, MCP server, Worker or channel MUST block the effects that depend on it. Shared authority, a shared writer or a loss of containment MAY require a wider fence. (`A-FLT-67`; tier 2; enforced by: review)
- A Boot step that walks Workspaces MUST attribute a failure to the Workspace that caused it. That Workspace stays held for the affected operation, and its stored bytes MUST NOT change. Boot MUST continue with the other Workspaces and open the listeners, and readiness MUST show the held Workspace and the cause. Boot stops only when the common owner or the list of Workspaces is not trustworthy. (`A-FLT-68`; tier 2; enforced by: `apps/nanocore/src/bootstrap/workspace-recovery-walk.test.ts` case "holds the Workspace that cannot be recovered, names it, and recovers the others", `apps/nanocore/src/storage/damaged-turn-holds-its-thread.test.ts` case "holds its own Thread, and the other waiting Tasks run", review)
- Derived indexes and caches MUST be rebuilt only from intact authority, and a derived index or cache MUST NOT replace missing canonical content. (`A-FLT-69`; tier 1; enforced by: `apps/nanocore/src/knowledge/knowledge-retrieval.contract.test.ts` cases "A-STO-48: the index is derived: without it, the same question has the same answer" and "A-STO-48: a damaged index pointer is rebuilt, and the same question has the same answer", review)
- A storage failure MUST stop the affected writes and MUST keep readable history readable. A backup MUST report the Worker volumes and external references that it does not cover. (`A-FLT-70`; tier 1; enforced by: review)

### Restore Evidence

- Restore MUST use verified copies for retained work, contributor history and manifests, and MUST rebuild projections only from complete, identifiable sources. Bindings, challenges, credentials, enable generations and notices MUST require proved continuity, reauthorization or reconciliation. If proof of the audience is missing, attach, purge and disclosure MUST be refused. A loss of trigger storage MUST keep the Policy restrictions that were imposed. Each route MUST apply the strictest recovery rule that the facts it uses require. (`A-FLT-71`; tier 3; enforced by: `apps/nanocore/src/contract/restored-tools-need-a-new-authorization.test.ts` case "is off until an administrator allows it again, whatever was allowed before", review)
- When the Control Kernel history is ahead, a matching owner intent MUST be settled from the original kernel receipt, and missing published bytes or recipient claims MUST be restored only from exact evidence. A notice that was enqueued or possibly sent MUST stay unknown beside older communication state. (`A-FLT-72`; tier 3; enforced by: review)
- When a service or extension history is ahead, its settlement MUST be inspected if its kernel receipt or grant is missing, and absence in a skewed history MUST NOT confer dispatch authority. Trigger cursors MUST be validated by event identity at the saved append position; the route then rescans with deduplication or exposes the gap. (`A-FLT-73`; tier 3; enforced by: review)
- When both histories are behind, the predecessor deployment and remote writers MUST be fenced. Ingress MUST be restricted to recovery until possibly superseded AuthSessions, Tokens and bindings are fenced or reauthorized. Effects that could duplicate delivery MUST be held, and an independently provable route to re-enrol the administrator MUST be preserved. Matching schemas and timestamps do not resolve later external history. (`A-FLT-74`; tier 3; enforced by: review)

### Input Read-Back And Scoped Release

Receiver acceptance acknowledges intake; it does not prove consumption.

- Core MUST record consumption only when receiver read-back identifies the processing of the exact input on its target Turn. Repeated text, a reused slot, an answer or an intake acknowledgement alone MUST NOT count as that evidence. Lost evidence after possible contact is unknown, and weaker evidence MUST NOT erase a stronger finding. A proved refusal before effect returns to the original admission rules. (`A-FLT-75`; tier 2; enforced by: `apps/nanocore/src/runtime/turn-steer-obligations.contract.test.ts` case "an accepted instruction stays open until its Worker processed it, also when an equal one was processed", review)
- Core MUST inspect the original input and hold its obligation until consumption or governed resolution. Uncertainty MUST NOT permit a resend or a promotion to another Turn. A steer that Core selected keeps its original obligation until exact consumption or governed resolution; when its delivery is unknown, Core releases the waiter and keeps the obligation. (`A-FLT-76`; tier 2; enforced by: `apps/nanocore/src/runtime/turn-steer-obligations.contract.test.ts` case "an accepted instruction stays open until its Worker processed it, also when an equal one was processed", `apps/nanocore/src/contract/steering-tells-what-happened.test.ts` case "keeps its result through a crash; one that was on its way needs an inspection and is not sent again", review)
- An interrupt is desired state of the Turn, not a one-shot operation. Core MUST keep the original request and attempt, the decision between a terminal result and an interrupt, the refusal of a conflicting request, and the observed settlement or unknown. If the terminal transition wins first, its recorded decision proves that Core admitted no interrupt. If interrupt admission wins first, a later terminal transition can follow a delivered interrupt whose reply was lost; Core keeps the original settlement or unknown, and cleanup MUST wait for settlement. Core MUST settle the original attempt by its key and preserve the first decision. (`A-FLT-77`; tier 3; enforced by: review)
- Definite nonacceptance with no outstanding effects permits attempt closure and eligible requeue. Otherwise Core MUST enter closing, revoke scoped credentials, preserve the first stop cause and inspect the original operation. A successful release MUST require terminal handoff, output, evidence, collection outside the Workspace, integration drain, route revocation and a sufficient fence. The identification of writers and unresolved effects MUST include Core publishers, shared volumes, native execution, tools, delayed creates and paid resources. (`A-FLT-78`; tier 3; enforced by: review)
- A lifetime bound covers only its documented writer domain after the last possible start, including renewal or resumption. It MUST use monotonic elapsed time while live and the original absolute deadline across a restart. If the elapsed bound cannot be proved, dispatch that depends on that bound MUST hold. A kill acknowledgement, a missing list entry, a clock jump or a reconnect alone MUST NOT count as proof of termination. (`A-FLT-79`; tier 3; enforced by: review)
- An authorized administrator MAY abandon enumerated missing handoffs only for fenced scopes. The abandonment MUST compare-and-set the original execution revision and commit the proof, the abandonment decision and the surviving exclusions together. Later inspection MAY release only the references that proof newly covers. Unfenced references MUST be kept after logical closure and enforced at claim and placement. (`A-FLT-80`; tier 3; enforced by: `apps/nanocore/src/storage/stopped-work.contract.test.ts` case "frees a Thread from lost work by one decision of an administrator, and keeps the Sandbox held", review)
- A Turn, Thread or participant exclusion MUST be released only when every writer that it covers is fenced. A volume that an unfenced predecessor can still write MUST block reuse of that volume. A proved-disjoint destination MAY proceed once old publishers are fenced. When the affected writers cannot be bounded, the encompassing scope MUST be held. Remote cleanup is tracked independently. (`A-FLT-81`; tier 3; enforced by: review)

### Result Classes

- An operation that did not complete MUST have one of three outcomes, set where the cause is known. Temporary: the owner proved that it did not start the operation and that the cause ends with no action. Refused: the owner decided no. Unknown: the owner accepted the operation and the reply was lost, or the owner cannot prove either case. (`A-FLT-82`; tier 2; enforced by: `apps/nanocore/src/storage/busy-storage.contract.test.ts` case "says that the storage is busy when a read or a write took too long, and answers the next one", review)
- The owner that receives the call MUST absorb a temporary cause inside that call, within its existing bounded wait, and MUST check authority again before it accepts. When the wait ends, the route keeps its current failure contract. An error with no outcome keeps the current refusal of its route. These classes add no retry and no status value to a wire contract. (`A-FLT-83`; tier 3; enforced by: review)
- If a commit was possible before the error, the caller MUST treat the outcome as unknown and inspect by the original identity. (`A-FLT-84`; tier 3; enforced by: `apps/nanocore/src/storage/gate-contract.test.ts` case "reports typed unknown when worker stops between commit and reply or reply serialization fails after commit, keeping the original commit intact with no repeat", `apps/nanocore/src/vault/vault-commit-decides.contract.test.ts` cases "is made when Core reads it after a lost answer" and "has an unknown end when Core cannot read whether it is stored", review)

### Network

[Protocol](protocol.md) and [Communication](communication.md) own request identity, replay, stream ordering, cursor expiry, terminal evidence, acknowledged delivery and proven non-receipt.

- A client that stops observing MUST NOT stop server work. Output that cannot be collected within the owner's bounds MUST fail the affected work explicitly, and MUST NOT be dropped silently under a complete result. (`A-FLT-85`; tier 1; enforced by: `apps/nanocore/src/contract/live-events-follow-the-turn.test.ts` cases "finds the complete answer of the Assistant later" and "finds the complete answer of a Worker later", review)

### Worker Harnesses

[Runtime Model](runtime-model.md) owns collection. Complete collection means the information needed to understand the admitted work and its result; it does not mean every native event, private reasoning trace or temporary file. A scan of changing files is not a consistent snapshot.

- Messages, accepted instructions and decisions, meaningful tool and effect outcomes, output files and Artifacts, and errors MUST be collected through admitted interfaces while the work runs, and stored through the existing Item, Artifact, evidence and Workspace owners. A lossy summary MUST NOT replace content that its owner requires. (`A-FLT-86`; tier 2; enforced by: review)
- When required collection fails, OpenKit MUST keep what arrived and report the missing part, and MUST NOT report complete capture or complete success. Planned disposal MUST collect first; urgent revocation does not wait for collection. (`A-FLT-87`; tier 1; enforced by: `apps/nanocore/src/contract/worker-outcomes-are-never-invented.test.ts` cases "is not completed when the record of its work did not arrive" and "names the part that could not be collected, and keeps the answer that arrived", review)
- Without a prior native report, Core MUST start a fresh session on the existing Thread from authorized Core records. With a prior report, Core MUST first verify the required package evidence. If it cannot, it MUST refuse explicitly. After verification, an Agent or adapter switch requires a fresh session on that Thread. An unchanged compatible selection permits a resume attempt. A failed attempt MUST produce an explicit, truthful Turn outcome and preserve the Thread and its history. Core MUST NOT fall back automatically or present a fresh session as native continuity. Continuing after a failed attempt requires a new action by an authorized actor. (`A-FLT-88`; tier 1; enforced by: review)
- A fork is a separate operation that creates a linked Thread. Pending requests and approvals MUST stay with their original Thread and owners. Neither a fork nor a fresh session grants authority to execute an earlier approval. (`A-FLT-89`; tier 1; enforced by: review)
- Harness protocol or format drift MUST fail at its compatibility check, and unknown required semantics fail closed under [Contract Evolution](contract-evolution.md). (`A-FLT-90`; tier 2; enforced by: review)

### External services

[Mediation](mediation.md) owns call outcomes, including unknown, and forbids automatic replay of an uncertain effect.

- Provider, MCP and external storage failures MUST stay inside their dependent call or Turn. Returned structures MUST be validated before acceptance; a model's statement that an action succeeded is not the result of that action's owner. (`A-FLT-91`; tier 1; enforced by: `apps/nanocore/src/contract/tool-servers-serve-only-their-workers.test.ts` case "ends only the call when it fails", review)
- Bounded retry or provider fallback MAY happen only where its owner establishes that it is safe and authorized, and MUST NOT happen after output is accepted. OpenKit MUST NOT perform cross-system rollback, automatic compensation or general reconciliation. (`A-FLT-92`; tier 2; enforced by: review)

## Invariants

- A success MUST NOT be reported before the content that it describes reaches its owner's acknowledgement point. Content MUST be durable before a durable reference to it is published; the reference is the commit point. (`A-FLT-93`; tier 1; enforced by: `apps/nanocore/src/contract/accepted-content-survives-a-crash.test.ts` case "keeps everything that it acknowledged when the process dies under concurrent work", review)
- Recovery MUST start from the effect owner's durable records. If the result is not established, recovery MUST preserve the uncertainty and use the owning recovery contract to obtain proof or report unknown. A recorded decision remains evidence: it MUST NOT substitute for current authorization, and any further governed effect MUST satisfy current authorization under [Policy](policy.md). (`A-FLT-94`; tier 1; enforced by: `C-G4`, review)
- An operation that crosses a process or network boundary MUST have one end-to-end owner and one deadline that covers its waiting, delivery, execution allowance and result collection. Inner waits and retries MUST use the remaining allowance, and an inner retry, wait or liveness signal MUST NOT extend the deadline. (`A-FLT-95`; tier 2; enforced by: `apps/nanocore/src/storage/gate-contract.test.ts` "enforces one end-to-end deadline from Main submission (queue expiry refuses before SQL; post-dispatch timeout returns unknown)", review)
- Expiry of the deadline MUST stop ordinary retries and invoke the owner's failure or unknown-outcome handling, and MUST NOT be treated as proof that external execution has stopped. Cleanup stays subject to the fencing rules of the execution environment. (`A-FLT-96`; tier 1; enforced by: review)
- Failure diagnostics MUST identify the reporting owner, the observed failed check and the lifecycle stage reached, and MUST distinguish an observed failure from an unproved cause. (`A-FLT-97`; tier 2; enforced by: review)

## Limits

OpenKit does not guarantee:

- bytes that were never collected, native runtime formats, hidden reasoning, or resumption of a destroyed process
- provider or external service availability, the semantic truth of generated text, or the correctness of external systems
- exactly-once external execution, a total order across independent streams, zero downtime, or bounded recovery time
- persistence after power loss when the disk or file system does not honor synchronization requests
- survival of accepted content after the loss of the storage medium without a usable backup; a local retained volume is not an off-host backup
- that restore reverses external effects; restore returns only the consistency point that its backup covers
- reproducible LLM output from a new inference request; retained output remains available through its owner's history and replay rules
- that admitted work in a draining Sandbox completes, or that the files of one Worker are protected from another Worker in the same Sandbox
- continuity of processes or memory across a Sandbox wake or any restart
- a cap or a meter on a route that does not pass a Core gate
- automatic continuation of a Thread while its Host cannot be reached
