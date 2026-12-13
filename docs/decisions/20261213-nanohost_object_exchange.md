---
status: Accepted
id: nanohost_object_exchange
date: "2026-12-13"
level: L2
decider: engineer
ruling: ENG-HOST-OBJECTS-1212
discussion: "HOST-OBJECT-SPRINT-1212; cleanroom-host-control derivation and comparison; SUP-SPRINT-R4-IMAGE-1213"
supersedes: none
---
# NanoHost Object Exchange

## Question

How should NanoCore and NanoHost synchronize execution work, liveness, Sandbox lifecycle, storage inspection and erasure, and file or workspace transfers without blocking either control loop or maintaining a second command-carriage state machine?

## Options

- Retain the twelve per-operation command-poll and result HTTP endpoints (`POST /api/nanohost/transport/effects/*`), receipts polling, poll-credit windows, first-carriage latches, and result-only receiver slots, and patch off-loop execution and liveness onto them. Rejected: command carriage couples liveness to individual RPC queues, forces dual-sided state tracking across reconnects, and invites recurring liveness patches and head-of-line blocking under slow effects.
- Adopt a general Kubernetes or container-orchestration control plane between NanoCore and NanoHost. Rejected: introduces unnecessary external cluster machinery, breaks single-writer Core authority over admission and exclusion, and conflicts with the single-binary NanoHost deployment boundary.
- Replace command carriage with a single full-snapshot desired-set and inventory object exchange on transport revision 5 backed by a machine-readable contract, durable Core desired-object tables, a pure reducer Host kernel with off-loop native executors, and object-bound byte streams for bulk and secret payloads. Chosen.

## Criteria

- Engineer rulings `ENG-HOST-OBJECTS-1212`, `ENG-HOST-OFF-LOOP-1212`, `ENG-HOST-SCHED-1212`, and `ENG-MAIN-ONLY-1211`, plus direction correction `SUP-SPRINT-R4-IMAGE-1213`.
- [Product Vision](../product-vision.md) and [Engineering Doctrine](../engineering-doctrine.md) principles `D-P1`, `D-P4`, `D-P5`, `D-P6`, `D-P8`, `D-P11`, and `D-P15`, and ranked trade-offs `RT-1` (safety and correctness over convenience) and `RT-5` (no first-party wire compatibility shims; retained data continuity only).
- [Runtime Model](../core/runtime-model.md) substrate doctrine ("push work down, not authority") and [Fault Tolerance](../core/fault-tolerance.md) release-by-proof, unknown-outcome retention, and fence-first guarantees.
- Root `AGENTS.md` `DA-1`, `DA-2`, `Q-2`, `W-12`, and `DM-1`.

## Choice

NanoCore and NanoHost communicate on transport revision 5 through one full-snapshot object exchange (`POST /api/nanohost/transport/objects/exchange`) defined as data in [`docs/core/nanohost-object-contract.json`](../core/nanohost-object-contract.json) and validated by shared schemas in `packages/worker-protocol/src/nanohost-objects.ts`. Four object kinds cover all Host work: `image` (acquire, build, inspect), `sandbox` (standing Sandbox incarnation folding create, Worker Shim bridge open and close, and exact deletion into one object), `storage` (inspect and purge), and `transfer` (reference import, file export, and workspace collection). Core owns durable `want` (`run`, `absent`, `forget`, strictly monotonic per object ID) and builds the desired set solely from backend-neutral durable SQLite records in `core.sqlite` (`host_desired_revisions`, `host_desired_objects` with monotonic `ever_contacted` and immutable `origin_epoch_id`, and `host_object_blobs` for non-secret `image.build` Dockerfile bytes), committing desired-object admissions and withdrawals atomically in the same `core.sqlite` transaction as their owning Core transitions with no separate boot/readiness/sync rebuild path. The Host runs one pure deterministic reducer (`HostKernel::decide(state, event) -> (state, actions)` in `apps/nanohost/src/host_kernel.rs`) executing Stop-first then FIFO scheduling with all-or-nothing resource pool acquisition (`exec:image`, `exec:storage`, `exec:transfer`, `slot:sandbox`, `vol:*`, `sandbox-io:*`, `obj:*`), while `ObjectExecutorRuntime` (`apps/nanohost/src/object_executors.rs`) executes every blocking I/O operation off the owner loop. Healthy accepted sync snapshots on `/api/nanohost/transport/objects/exchange` are the sole renewal signal for the 60-second H1 Host lease. Bulk and secret bytes never enter durable desired-object specs, status, blobs, or logs; they transfer over five object-bound HTTP/2 endpoints (`/api/nanohost/transport/objects/bytes/{build-input,import,export,collect-checks,collect}`) active only while the owning object is live, and live secret buffers are zeroed on settlement or withdrawal. The contract exposes `HostObjectNodeDriver` so non-NanoHost Core-side node drivers (such as the self-check simulator or external compute providers) can implement the same desired-set and inventory interface. All legacy command-poll, result-only receiver, and receipts-poll endpoints and loops are deleted on both sides with no dual protocol or compatibility shim.

## Premises

- The active object set per Host remains small (at most 64 objects and 512 KiB per snapshot), so exchanging complete desired-set and inventory snapshots on every change and at least every 5 seconds stays well within control-plane latency and bandwidth bounds.
- NanoCore and NanoHost ship together at transport revision 5; mixed transport revisions fail closed at admission.
- Per engineer ruling `ENG-REFRAME-AS-RECOMMENDED-1213`, the three backend-neutral Host-object tables live in `core.sqlite` (`FORMAT-01` `host_desired_revisions`, `FORMAT-02` `host_desired_objects` with `ever_contacted` and `origin_epoch_id`, and `FORMAT-03` `host_object_blobs`) so Core journal transitions commit atomically with desired objects; NanoHost-specific transport tokens and integration identities remain in `server/extensions/nanohost/state.sqlite`. These are fresh-install v0.2.0 formats subject to engineer format sign-off before v0.2.0 final; the Host retains its existing Create and Stop receipt store unchanged with no new Host persisted format.

## Effects

- [`docs/core/nanohost-object-contract.json`](../core/nanohost-object-contract.json) owns the machine-readable transition table, bounds, deadlines, resource pools, and endpoint paths; `packages/worker-protocol/src/nanohost-objects.ts` owns the Zod wire schemas and `HostObjectNodeDriver` interface; `packages/worker-protocol/src/nanohost-transport.ts` bumps `NANO_HOST_TRANSPORT_REVISION` to `5`; `packages/app-api-schemas/src/operation-definitions.ts` registers exposure for the six live `/api/nanohost/transport/objects/*` routes and removes the deleted `/effects/*` and `/receipts/*` entries.
- `apps/nanocore/src/storage/nanohost-desired-objects-native.ts` and `apps/nanocore/src/storage/control-store-worker-client.ts` own the three backend-neutral durable Core tables (`FORMAT-01` `host_desired_revisions`, `FORMAT-02` `host_desired_objects`, `FORMAT-03` `host_object_blobs`) and single-writer `core.sqlite` transactions.
- `apps/nanocore/src/runtime/nanohost-object-exchange.ts` (`docs/core/module-map.json` port `P73`) owns the Core object-exchange engine, sole H1 lease renewal on healthy sync, idempotent status consumption, and per-kind `admit`, `readStatus`, and `withdraw` operations.
- `apps/nanocore/src/runtime/nanohost-image-journal.ts`, `apps/nanocore/src/runtime/nanohost-sandbox-objects.ts`, `apps/nanocore/src/runtime/nanohost-storage-objects.ts`, and `apps/nanocore/src/runtime/nanohost-transfer-objects.ts` own the four domain adapters over `NanoHostObjectExchange`.
- `apps/nanocore/src/runtime/nanohost-session-dispatch.ts` deletes the legacy twelve-operation `/effects/*` routes, `/receipts/poll`, pending-effect queues, and result-only receiver machinery, hosting only readiness, semantic/harness routes, `/api/nanohost/transport/objects/exchange`, and the five `/api/nanohost/transport/objects/bytes/*` routes.
- `apps/nanohost/src/object_contract.rs`, `apps/nanohost/src/host_kernel.rs`, `apps/nanohost/src/object_executors.rs`, `apps/nanohost/src/nanocore_session.rs`, and `apps/nanohost/src/main.rs` implement the pure Host reducer, off-loop executors, object-bound byte stream client helpers, and event-driven exchange loop, deleting the legacy round-robin polling loop and unused carriage code.
- [`docs/core/runtime-model.md`](../core/runtime-model.md), [`docs/core/fault-tolerance.md`](../core/fault-tolerance.md), [`apps/nanocore/README.md`](../../apps/nanocore/README.md), [`apps/nanocore/src/runtime/README.md`](../../apps/nanocore/src/runtime/README.md), and [`apps/nanohost/README.md`](../../apps/nanohost/README.md) describe the transport revision 5 object exchange.

## Reasoning

Under command carriage, every new failure mode (slow image pull starving liveness, reconnect losing an in-flight command reply, concurrent delete waiting behind unrelated pulls) required special-case transport state on both Core and Host. Following the repository's existing Worker Shim desired-set exchange (`packages/worker-shim/src/worker-shim-port.ts` and `packages/worker-protocol/src/harness-control.ts`) and NanoCore's Control Kernel (`apps/nanocore/src/storage/control-store-admission.ts` and `docs/core/lifecycle-contract.json`), and drawing selectively on established node-controller designs (Borg/Borglet full-state status reconciliation, Kubernetes kubelet pod-level desired-vs-observed convergence with finalizer-style absence proofs, and virtual-kubelet provider-neutral node drivers while rejecting cluster-level distributed etcd or kube-apiserver dependencies), replacing command carriage with level-triggered object exchange collapses twelve ad-hoc RPC queues into one deterministic reducer and one durable desired-state store. Every safety invariant becomes structural: monotonic `want` (`run -> absent -> forget`) makes Stop dominate stale Run, finalizer-style `absent` proofs prevent premature capacity release, durable Core tables plus boot re-derivation ensure restarts never lose wants or build inputs, ephemeral live-only streams with explicit buffer zeroing keep secrets out of SQLite and logs, and off-loop executors keep the Host owner loop responsive so healthy syncs truthfully measure control-loop health for the H1 lease.
