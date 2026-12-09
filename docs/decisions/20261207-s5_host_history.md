---
status: Accepted
id: s5_host_history
date: "2026-12-07"
level: L2
decider: SUPERVISOR
ruling: S5-ATOMIC-CUT-OK and S5-ADMISSION-STOP
---

# Keep Host Closure Independent Of Vault

## Question

Which evidence decides the close of an original NanoHost connection generation after reconnect and restart?

## Options

- Keep the covered-close acknowledgement tied to the Vault holder receipt.
- Treat successor readiness as proof of Stop.
- Record Host closure and successor qualification at the Native RuntimeTarget owner.

## Criteria

Preserve the exact original generation through later Epochs. Close the Host connection when Vault is unavailable. Do not give Host history authority over Sandbox Stop or delegated Vault writers.

## Choice

Use Native Host history. Keep the existing Vault intent and receipt protocol only for delegated writers. The first build cut changes Host history without changing placement, teardown, or handoff admission.

## Premises

An authenticated connection close is a Host fact, not a physical Sandbox or Volume fact. Delegated Vault writers still need original holder proof across crash or lost acknowledgement. The S5 remainder card owns the original-owner and custody criteria.

## Effects

[Original Cleanup Readback](../core/fault-tolerance.md#original-cleanup-readback), [S5-EPOCH-G1](../core/lifecycle-contract.json), and the M7 physical-history entry in the module map, convergence inventory, and retained-format register replace the covered-close proof in [the original closeout decision](20261206-s5_original_turn_closeout.md). Its other closeout decisions stay in force.

## Reasoning

A holder receipt does not prove a transport close. A readiness witness does not prove a Sandbox Stop. Keeping the two owner decisions separate lets a Host close commit without losing the evidence needed to fence the original delegated writers.
