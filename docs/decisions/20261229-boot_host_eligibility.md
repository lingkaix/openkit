---
status: Accepted
id: boot_host_eligibility
date: "2026-12-29"
level: L2
decider: "Delegated independent non-author format reviewer (LINE-Q) for the L2 retained BootV1 member under ENG-FORMAT-GRANT-020-1224; LINE-M for L1 implementation only"
ruling: "ENG-MULTI-HOST-1212, SUP-M4-TWO-TARGET-1227, ENG-FORMAT-GRANT-020-1224, LINE-Q 1e65c97b (independent non-author FORMAT YES on 4c7a43a35845), LINE-M 690346ac (brief-rc9-host-eligibility-1229.md 319ec8806649) and 7680034c (L1 production code YES)"
discussion: "brief-rc9-host-eligibility-1229.md, LINE-Q 1e65c97b, LINE-M 7680034c"
supersedes: "none"
---

# Startup NanoHost additional identity eligibility in BootV1

## Question

Where should optional `nanohost.additionalIdentityIds` live on current S2 SQLite Data Roots now that `config/server.jsonc` is refused at boot and mutable `server.runtime` carries NanoHost capacities only?

## Options

- Keeping `additionalIdentityIds` only on `OpenKitNanoHostConfigSchema` (`server.ts`) leaves `BootNanoHostConfigSchema` (`boot.ts`) rejecting the field as `unrecognized_keys`, preventing any current RC9 deployment from authorizing a second enrolled NanoHost at startup.
- Placing `additionalIdentityIds` in mutable `ServerRuntimeNanoHostCapsSchema` (`config-kinds.ts`) would violate the restart-only startup membership boundary established in [Explicit Host eligibility in server configuration](20261228-configured_host_eligibility.md) and mix transport identity eligibility with mutable sandbox capacity caps.
- Adding optional `additionalIdentityIds` directly to `BootNanoHostConfigSchema` (`BootV1.nanohost`) using the shared validation rule from `server.ts` preserves startup-only membership, keeps `server.runtime` caps-only, and aligns Boot drift observation with existing `nanohost.transport` restart-required diagnostics.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, and D-P15; Core anchors A-STO-43, A-RUN-7/16/24/25, A-FLT-18/22/41/47/54/57/74/95/96, A-PRT-110/111, and A-EVO-17/18/52/65/88; rules S-1/2/3, DA-2, and P-12; accepted decisions [Explicit Host eligibility in server configuration](20261228-configured_host_eligibility.md) and [S2 runtime configuration spine](20261228-s2_runtime_config_spine.md).

## Choice

`BootV1.nanohost` (`DATA_ROOT/config/boot.jsonc`) owns optional `additionalIdentityIds` beside `identityId`, sharing `OpenKitNanoHostAdditionalIdentityIdsSchema` and `addNanoHostIdentityIssues` with `OpenKitNanoHostConfigSchema`. `BootLaunchView` captures the canonical code-unit-sorted set of effective additional identity IDs at startup, and `compareBootLaunchView` compares exact sets while keeping default `identityId` distinct so adding or removing a member reports `nanohost.transport` restart required without rebinding, admitting, disconnecting, or fencing live connections until restart.

## Premises

- Each additional identity must be distinct from default `identityId` and its peers, unpadded, secret-free, and 1 through 256 characters long; omission and `[]` both leave default-only eligibility.
- Mutable `ServerRuntimeNanoHostCapsSchema` remains strictly caps-only (`maxSandboxes`, `maxActiveTurnsPerSandbox`), and `runtime-config.ts` preserves startup Boot NanoHost identity membership across initial projection, standing `server.runtime` hydration, and caps-only updates.
- Older strict `BootV1` readers reject `additionalIdentityIds` even when empty, so downgrade follows [Explicit Host eligibility in server configuration](20261228-configured_host_eligibility.md): preserve authored configuration and evidence, stop and fence affected writers, and restore a default-only `boot.jsonc` omitting `additionalIdentityIds`.

## Effects

- `packages/config-schema/src/server.ts` exports `OpenKitNanoHostAdditionalIdentityIdsSchema` and `addNanoHostIdentityIssues`, reused by `packages/config-schema/src/boot.ts` in `BootNanoHostConfigSchema`.
- `apps/nanocore/src/config/boot-config.ts` records canonical sorted `additionalIdentityIds` on `BootLaunchView['nanohost']` and compares canonical sets in `compareBootLaunchView` (omission, `[]`, reordering, and reverting to the launch set report no drift; adding or removing a member reports `nanohost.transport`; malformed on-disk `boot.jsonc` reports `unreadableOnDisk: true`).
- `packages/config-schema/README.md`, `apps/nanocore/src/config/README.md`, and `apps/nanocore/README.md` document `BootV1.nanohost.additionalIdentityIds` and restart-only observation, and `skills/openkit-ops/scripts/openkit` is regenerated for the updated `BootV1` schema.

## Reasoning

Binding additional NanoHost identity membership strictly to `BootV1.nanohost` with one shared validation rule keeps startup membership immutable for the running process, surfaces operator edits truthfully through existing `nanohost.transport` restart-required diagnostics, and preserves all enrollment, transport, placement, and physical writer fence invariants without reviving live Boot reload.
