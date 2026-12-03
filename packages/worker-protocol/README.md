# Worker Protocol

The staged `WorkerShimPollDesiredEnvelopeSchema` and `WorkerShimPollInventoryEnvelopeSchema` carry private A/B/C material beside the unchanged public desired set and inventory on one poll. Downlink `starts` associates each desired Worker with its original `session.open` command and package snapshot. Private input and steer materials retain the original command and keyed work; input `routeBinding` carries the original grant and three route-token hashes, which must match that command. These hashes cover the decoded 32-byte tokens. The grant is the SHA-256 canonical-JSON array digest in worker-control, inference, capability order, not an arbitrary matching label. The input command's package snapshot must equal the original attempt's `inputRef`. The codec regression calls Core's `hashWorkerRouteToken` producer directly; this is a test-only cross-owner dependency. Uplink `results` preserves the original Harness result, operation, Worker and canonical result fingerprint. Downlink `acknowledgedResults` is the original consumer's fingerprint ACK, not an intake ACK.

These codecs are not a live route switch. The paired receiver must verify the snapshot against the actual manifest, verify input text against its payload digest, fence incarnation/generation/revision at effect entry, reserve original keys, and compare a result ACK to the held original result only after the original Core consumer commits. A well-formed wrong ACK is not rejected by a stateless decoder. The Shim binary, Core peer and production effect counts remain a separate qualification unit. Run `pnpm --filter @openkit/worker-protocol exec vitest run src/harness-control.test.ts src/identifier-boundary.test.ts --maxWorkers=1` for the staged codecs.

`@openkit/worker-protocol` defines the canonical `Core <-> Worker` schemas used by governed Worker Agent containers, NanoCore import/verification paths, worker sidecars, and runtime adapters.

This package is intentionally protocol-only. Public worker-control request, response, and heartbeat envelopes use the dedicated version-2 literal; canonical transcript, event, provenance, and inner capability-summary records retain their independent version-1 literal. Restart reconnection uses a sequence-zero process-key hash commitment and an optional request-only reconnect key; NanoCore owns lease validation and never persists the raw key. This package does not own NanoCore state, runtime-native parsing, OpenShell transport, worker process supervision, or product review decisions.

The runtime provenance contract keeps `WorkerLineageSchema` unchanged and adds only the restricted raw-stream manifest, synthetic stream references, exact frame coordinates and digests, capture/parse states, and native-origin index entries required by `worker.runtime-provenance.v1`. Cross-stream completeness, graph closure, origin normalization, and evidence promotion remain NanoCore responsibilities.

`WORKER_ADAPTER_SUPPLY_FORMS` is the immutable release-owned adapter supply table shared with NanoCore and shipped with the Worker shim. The `skill-filesystem-copy` form declares native projection of a materialized catalog Skill target for Codex, Pi, OpenCode and DeepSeek. Qualification composes the adapter-independent catalog import test with `codex.test.ts` (native local Skills and managed roots), `pi.test.ts` (project Skills with managed supply), `opencode-native.test.ts` (Workspace resources beside managed supply) and `deepseek-native.test.ts` (native Skill roots with managed supply) in `worker-shim/src/adapters/`. The declaration is release-bound through the shared commit rather than literally keyed by image digest; the AEP separately carries the exact admitted image digest. Core refuses undeclared supply combinations, and no Worker report can add a table entry or form. This table adds no runtime-native parsing, activation lifecycle or durable record.

`workerSessionInputPaths` derives canonical AgentSession-private AEP, worker-supply, and Context input paths for NanoCore, config-schema, and the Harness without adding a transport field or runtime dependency.

`WorkerStartupFailureSchema` defines the closed, value-free pre-native stage/reason pair and optional product-safe Git failure explanation shared by Harness refusals and NanoCore validation. The shared explanation comes from `@openkit/protocol`; strict cross-field validation binds its stage/code to the refusal. HTTP refusal requires observed 401/403 on a completed nonzero fetch and cannot claim enforcement attribution. It admits no arbitrary diagnostic text.

`CaptureCoverageBindingSchema` owns the strict admission-time `{scope, value}` pair carried in canonical Turn history, the AEP, and Worker runtime capture.

Incremental work observations use strict `observation.recorded` metadata and `observation.content.chunk` events on the existing control route. Shared schemas own fact combinations, exact content descriptors, canonical base64 and transport bounds; Core owns chunk continuity, historical capture admission and durable publication. A chunk is restricted transport, never an ordinary transcript or UI payload.

Native `runtime.observed` facts use `native-transcript` or `runtime-log`, with required source evidence under `fact.native` and existing coverage/reason fields. Expected bodies use the single `native-content-v1` boundary and may carry `application/octet-stream`; raw transcript/log bytes are not normalized. Native byte ranges, pre-launch watermark, measured counts and nullable unknowns remain distinct from transport offsets and Core publication. Runtime logs require actual `stderr` or `stdout-log` sources, never protocol/RPC stdout. The authenticated named AEP supplies the selected combined log bound; neither a Worker budget claim nor metadata alone grants retention or proves completion. See [Worker Control Protocol](../../docs/specs/20260703-worker_control_protocol.md#incremental-work-observations). This contract activates no collector, capability or default and adds no coverage-family enum.

Unavailable content may identify one earlier expected observation for exact failure anchoring; other content states have no such field.

Harness `session.open.maxActiveTurns` carries the positive authored operating bound. Omission uses the Harness's current bound, initially 20; subsequent opens cannot change a resident Harness's declaration. Known admission refusals carry the closed `exhaustedBound` diagnostic; physical spawn failures do not guess CPU or memory exhaustion. A `session.open` dependency refusal may also identify proved suspended or queued work in the retained session through `retainedSessionWork`. The one active Turn per AgentSession and Thread rule remains independent of aggregate capacity.

`workerThreadRuntimeRoot` and `workerTurnCapturePaths` preserve the exact canonical Thread, stable adapter and Turn identities in `/openkit/threads/<threadId>/<harness>/`. Native state stays beneath `native/`; each Turn's transcript and collector-relative `runtime/` files use `capture/<turnId>/`. Invalid path segments fail rather than being encoded or hashed. These paths separate writers, not readers or Sandbox security domains.

## Commands

- `pnpm --filter @openkit/worker-protocol test`
- `pnpm --filter @openkit/worker-protocol typecheck`
- `pnpm --filter @openkit/worker-protocol build`
- `pnpm --filter @openkit/worker-protocol lint`

## Public Native Environment

`@openkit/worker-protocol/native-environment` is the browser-safe entry for the existing literal validators and canonicalization helpers. The config-schema native-environment entry uses this subpath so its App API consumers do not traverse Worker control schemas with Node-dependent refinements. Node consumers may still use the complete Worker protocol root.

`native-environment.ts` owns the shared literal namespace, canonical ASCII-key JSON, authored string/null map and measured AEP record. `session.open.nativeEnvironment` is public, session-static and distinct from private `runtimeEnvironment`; its bytes participate in durable queued identity. The accepted command-body partition requires exact refusal of unknown fields and unsupported execution, credential and required semantics before forwarding; Harness control enforces that rule for queued and live command bodies. Public maps use the authored/AEP 128-entry, 128-character-name and 16 KiB aggregate limits; private credentials retain their separate bounds.

Shared protected names include the pinned OpenShell supervisor's managed proxy endpoints, bypass/Node flag and client TLS trust bindings. Authored public settings and private runtime-env credentials cannot replace these bootstrap bindings; the shared predicate drives their existing admission refusal paths.

Protected public names follow the actual adapter bindings: DeepSeek owns `DSH_HOME`, `DSH_PERMISSION_MODE`, `DSH_TELEMETRY_MODE` and `DSH_TELEMETRY_OTLP_URL`; Codex's exact retained-state selectors are protected only for Codex. The shared predicate is also the Codex launch check's source; it does not protect an unused name or an entire vendor prefix. Unknown adapter IDs receive the shared bootstrap protections without inheriting another adapter's names.

## Outside Workspace Collection

Workspace snapshots are collected outside the Sandbox through NanoHost; this package defines no worker-written workspace manifest or publisher schema.

The optional `session.open.workspaceGitBaseline` success field carries the Sandbox Git client’s exact commit and tree for a new checkout. It is absent for source-less or retained slots; NanoCore alone compares its commit to the source pin before accepting the outside scan baseline.

Artifact declaration records are removed from the transcript schema. Workers use synchronous `work_artifact_submit` on the existing MCP supply; Core and NanoHost retain their existing private handwritten file-effect validator rather than adding a shared export schema here.

Descriptive readers strip additions recursively. Canonical event, terminal, observation and transcript schema entry points are readers; their `EmissionSchema` counterparts remain exact producer assertions. Other directional boundaries expose a `ReaderSchema` alongside the exact construction schema. Lineage bindings and capture-coverage admission remain exact. See [Worker Control Protocol](../../docs/specs/20260703-worker_control_protocol.md#descriptive-readers-and-exact-emitters) for the partition and raw-byte identity rules.

A Codex preparation-collision `turn.start` dependency refusal may carry one fixed rename warning through the optional `diagnostics` member. `HarnessRefusedBodySchema` and its reader preserve this bounded, value-free hint; old receipts omit it without changing their reason. The schema rejects other operations, reasons and warning text. See [Codex Preparation Warning](../../docs/specs/20260703-worker_control_protocol.md#codex-preparation-warning).

Harness envelope and result readers strip descriptive additions before identity or use; command bodies remain exact effect instructions. The existing schemas remain strict producer assertions, and the separate reader schemas preserve closed values, required fields, diagnostic applicability and native-handle proofs.

The staged Worker Shim poll codecs parse the existing full desired set and inventory. They check the shared Sandbox incarnation, Worker incarnation, and execution attempt identifier kinds. The downward set and inventory emitter are exact. The inventory reader strips additive descriptions, preserves the authenticated session selector, and rejects unsupported requirements and Worker-supplied identity. The retained Harness readers still own queued bodies and results.

Worker lineage, capability summaries and private Harness fields that name Core entities use the shared Protocol kind validators. The Harness resume locator is the predecessor Core AgentSession ID; its native handle remains separate. Native Harness, process, request, lease and adapter identifiers retain opaque schemas. Core path helpers validate the named kind before constructing a path.

`workerObservationSourceRelativePath` selects restricted redelivery material within the existing Turn capture. Source lines use the unchanged canonical event envelopes and original worker sequences. The observation request, content, and chunk bounds in `src/index.ts` give a finite per-source bound; no additional transport operation, control receipt or public record family is added.

`turn.steer`, one member of `HarnessOperationSchema`, carries the exact binding, lease, Turn sequence, original user Item and SHA-256 digest. Its retained queued body has references only; the authenticated downward body adds the exact UTF-8 text bound owned by `packages/app-api-schemas/src/task-mode.ts`. Success repeats the Turn, Item and digest. No new worker-to-Core family, execution grant, queue or continuation is added. [Worker Control Protocol](../../docs/specs/20260703-worker_control_protocol.md#live-steer-operation-boundary) owns the lifecycle.
