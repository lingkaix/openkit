---
status: Accepted
id: file_reserve_reload
date: "2026-12-20"
level: L1
decider: primary (configuration program owner)
ruling: ENG-PRO-SCOPE-1219 and the engineer's 2026-11-18 running configuration ruling
discussion: "Issue #894 and CONFIG-HOT-RELOAD-1219"
supersedes: none
---

# Apply the file reserve independently of the App listener

## Question

Can the operator change the free space required for file admission without replacing a listener or losing a reservation?

## Options

1. Hold all of `server` until restart. Rejected: this prevents the existing admission callback from seeing the published reserve.
2. Replace the file admission owner. Rejected: the existing pool already tracks occupied and reserved bytes and samples the policy at each decision.
3. Plan and restore the four server fields separately through the existing configuration manager.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8, D-P13 and D-P15.

## Choice

Option 3. Safe publication can install a new reserve while retaining the listener and pending origin settings. Strict rejection leaves the published generation unchanged. The bind report identifies applicable launch overrides without disclosing their values.

## Premises

FR-1: Both App composition and the process file admission callback read the installed generation. FR-2: Admission and publication are distinct capacity checks. The file reservation remains counted until write, release or cleanup; the later check uses current free space and the current reserve (the archived Work Resource Interaction Model, line 186).

## Effects

The runtime.validate and runtime.reload plans distinguish server.bind, server.cors, server.publicBaseUrl and server.fileReserveBytes. Only the last changes the live storage policy. The restart path expectations in apps/nanocore/src/config/runtime-config.test.ts and apps/nanocore/src/storage/control-store-fifo.test.ts name the listener. The App test in apps/nanocore/src/runtime-config-files.test.ts observes the original admission owner after publication. No changes to storage format, listener topology or authentication.

## Reasoning

The existing per-path restore logic for NanoHost fields also handles optional server children. The existing App file tests supply the revision-checked edit seam and the storage admission transition fixture demonstrates deterministic capacity sampling. No second pool or configuration reader is necessary.
