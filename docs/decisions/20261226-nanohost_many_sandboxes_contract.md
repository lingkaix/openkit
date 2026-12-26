---
status: Accepted
id: nanohost_many_sandboxes_contract
date: "2026-12-26"
level: L1
decider: Sprint host primary
ruling: "Sprint host Standard 3 and Standard 5 (2026-12-26), following independent format and contract review"
discussion: "Raises Host object-exchange snapshot limits for many concurrent Sandboxes, adds one operator setting nanohost.maxSandboxes, derives the maximum Sandbox ceiling from maxObjects, bumps transportRevision to 6, and adds full-machine pressure waiting"
supersedes: none
---
# NanoHost many-Sandboxes contract bounds, single setting, and transport revision 6

## Question

NanoHost previously hard-coded a maximum of two concurrent Sandboxes, omitted `slotCount` for single-slot Hosts, capped the single-snapshot object exchange at 64 desired objects and 512 KiB, and had no operator setting or machine-capacity limit for running many Sandboxes. How should Core and NanoHost agree on concurrent Sandbox capacity from 1 up, scale the exchange bounds and entry caps without breaking mixed releases or Core main-loop latency, and hold back new Sandboxes when the Host machine runs low on memory or disk?

## Options

- Keep `transportRevision` at 5 and accept higher object counts only opportunistically. Rejected. An older Host refuses more than 64 objects (`kernel.rs`), so a mixed pair would fail only when the 65th object appeared instead of failing closed at admission.
- Choose an arbitrary 4x snapshot byte ceiling (2 MiB) and an independent hard-coded maximum `maxSandboxes`. Rejected. Measured snapshots average ~478 bytes per desired object (~122 KiB for 256 mixed objects; ~384 KiB for 256 heavy Sandbox specs) and ~286 bytes per status entry (~147 KiB for 512 entries); an independent slot ceiling would also allow configurations that exceed `maxObjects` at runtime.
- Bump `transportRevision` to 6 across Core and NanoHost, raise `maxObjects` to 256 and `maxSnapshotBytes` to 1,048,576 bytes (1 MiB, measured worst-case 256-Sandbox snapshot with >2.5x headroom), derive `maxSandboxSlots = floor(maxObjects / 4) = 64` from `objectsPerSandboxBudget: 4`, raise `DEFAULT_CORE_WRITE_ENTRY_CAPS.maxKeys` to 16,384 so 512-entry status lists (~4,619+ keys) pass pre-copy entry checks, add optional `nanohost.maxSandboxes` and additive `runtimeConfig.nanoHostSandboxCapacity`, and require explicit `slotCount` on readiness. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P8, and D-P15; `AGENTS.md` DA-1, DA-2, DA-3, and Q-2; `sprint-host` Standards 3, 5, and 6.

## Choice

1. **Object-exchange bounds, unified desired-object budget, and transport revision 6.** `docs/core/nanohost-object-contract.json`, `packages/worker-protocol/src/nanohost-objects.ts`, and `apps/nanohost/src/contract/object_contract.rs` align on `maxObjects: 256`, `maxSnapshotBytes: 1_048_576`, `objectsPerSandboxBudget: 4`, derived `maxSandboxSlots: 64`, `exec:transfer` capacity `clamp(configured_slots, 2, 8)`, and `transportRevision: 6` (shared via `apps/nanocore/src/auth/nanohost-transport-revision.json`). Mixed revision 5 and 6 deployments refuse at `/api/nanohost/transport/session/admit` with `nanohost_protocol_mismatch`. Both V1 Sandbox/Volume reservation (`worker-storage-binding-storage-ops.ts`) and desired-object admission (`desired-object-decide.ts`) enforce one pure budget `U(D, R) = |D| + sum_{r in R}[(1 - s_r) + max(0, 3 - t_r)] <= 256`, so reserving a Sandbox atomically locks all 4 objects (its Sandbox object plus 3 transfers) against unrelated writers, a saturated desired-object set or transient aggregate snapshot-byte bound waits in place with `host_places_in_use` on the single durable attempt without re-claiming or bumping storage revisions, and an oversized single object fails immediately with `413 nanohost_object_payload_too_large` and zero Host stop RPCs.
2. **Pre-copy entry key cap.** `DEFAULT_CORE_WRITE_ENTRY_CAPS.maxKeys` in `apps/nanocore/src/storage/nanohost-transport-utils.ts` rises from `4_096` to `16_384` so a full 512-entry Host inventory snapshot does not fail pre-copy key counting. Raising the shared default stays safe because every other `freezePlainEntryValue` surface enforces its own tight wire or storage schema, avoiding duplicate entry-cap configurations while leaving narrower per-surface caps easy to introduce later if needed.
3. **Single Sandbox capacity setting and readiness handshake.** `OpenKitNanoHostConfigSchema.maxSandboxes` is an optional positive integer in `server.jsonc`; omission uses the Host's machine-size default (including after clearing an explicit startup value via safe reload). Core emits `maxSandboxes` in the `/session/admit` response when configured, requires explicit `slotCount` in `1..=64` (and optional `machineMaxSandboxes` in `slotCount..=64`) on `/session/readiness` and internal Host readiness/create records without falling back to `1`, clamps `effectiveSlotCount` to `min(configured, advertised, 64)`, stores `slot_count` in the existing integer column (no schema migration), and exposes additive `runtimeConfig.nanoHostSandboxCapacity: { desired, effective, machineMax }` on `diagnostics.setup` (`effective` and `machineMax` are `null` until a Host reports).
4. **Full-machine admission protection.** NanoHost probes machine RAM and disk off-loop at Epoch start for default and maximum Sandbox capacity and monitors available RAM and free disk off-loop with hysteresis, queuing only new Sandbox starts (`waitsFor: ["host:memory"]` / `["host:disk"]`) while running Sandboxes, stops, and transfers continue. Core maps the closed `host:memory` and `host:disk` pressure tokens on pre-start expiry to a `host_resource_pressure` Turn refusal authored by Core without echoing arbitrary Host text, leaving unrelated pre-start expiries generic.

## Premises

1. No SQLite schema migration or retained-format change is introduced: `nanohost_runtime_targets.slot_count` is already an integer column, and `nanohost.maxSandboxes` is an additive optional field in `server.jsonc`.
2. Measured per-Sandbox machine-size budgets live in one block in `apps/nanohost/src/epoch_runtime/machine_capacity.rs` (`512 MiB` RAM per Sandbox, `1.65x` headroom over measured `~310 MiB` separate working Sandbox RSS; `2,048 MiB` host reserve, `2,048 MiB` disk per Sandbox, `4,096 MiB` disk reserve, default slot ceiling `8`).

## Effects

- `docs/core/nanohost-object-contract.json`, `apps/nanocore/src/auth/nanohost-transport-revision.json`, `packages/worker-protocol/src/nanohost-objects.ts`, and `apps/nanohost/src/contract/object_contract.rs`: aligned bounds (`256` objects, `1_048_576` bytes, `objectsPerSandboxBudget: 4`, derived `64` max slots), `exec:transfer` scaling, and `transportRevision: 6`.
- `packages/config-schema/src/server.ts` and `packages/app-api-schemas/src/diagnostics.ts`: optional `nanohost.maxSandboxes` and additive `runtimeConfig.nanoHostSandboxCapacity`.
- `apps/nanocore/src/auth/nanohost-transport-admission.ts`, `apps/nanocore/src/runtime/nanohost-transport-readiness.ts`, `apps/nanocore/src/runtime/nanohost-lifecycle.ts`, `apps/nanocore/src/config/runtime-config.ts`, `apps/nanocore/src/storage/nanohost-transport-utils.ts`, and `apps/nanocore/src/composition/{core-module.ts,hosts.ts}`: remove `1 | 2` and omitted-slot-count paths, wire `maxSandboxes` and `nanoHostSandboxCapacity`, and raise `maxKeys` to `16_384`.
- `apps/nanohost/src/epoch_runtime/machine_capacity.rs`, `epoch_coordinator.rs`, `fault.rs`, `apps/nanohost/src/exec_core/{kernel.rs,host_control.rs}`, `apps/nanohost/src/session/nanocore_session.rs`, `apps/nanohost/src/main.rs`, `apps/nanohost/README.md`, and `skills/openkit-ops/references/nanocore-data-root-config.en.md`: dynamic machine-sized slots, off-loop pressure gating, explicit readiness `slotCount` and `machineMaxSandboxes`, and updated documentation.

## Reasoning

Deriving the Sandbox ceiling directly from `maxObjects`, sizing the snapshot byte cap from measured object payloads, raising `maxKeys` for full 512-entry status reports, and bumping `transportRevision` together eliminate hidden limits and mixed-release runtime faults while preserving Core main-loop headroom and zero stored-format churn.
