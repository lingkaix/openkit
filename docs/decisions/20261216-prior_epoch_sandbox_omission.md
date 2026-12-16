---
status: Accepted
id: prior_epoch_sandbox_omission
date: "2026-12-16"
level: L1
decider: primary (SUPERVISOR)
ruling: SUP-RC3-GOLDEN2-B2-1216
discussion: "Core write coordination 2026-12-16, 06:42Z, RC3-GOLDEN2, witness 3b671a218"
supersedes: none
---

# Release a successor Host's claim on an older Sandbox

## Question

How can Core stop advertising an old Sandbox after a qualified restart when the successor cannot acknowledge a Stop in the original Epoch?

## Options

Waiting for a Forget acknowledgement leaves the successor holding the Volume needed for the next Turn. Using an Epoch change alone could release a writer without proof. Sending a synthetic Stop would misrepresent the Host's evidence.

## Criteria

Engineering Doctrine D-P6 and D-P15, [Release by proof](../core/fault-tolerance.md) and [Host transition T26](../core/nanohost-object-contract.json).

## Choice

Core omits the old Sandbox from the Sync reply after verifying its Native S12 or S13 Stopped commit and the qualified origin closure. The inventory must be quiescent for that incarnation and the existing discharge check must allow closure.

## Premises

S12 and S13 retain the original incarnation, binding, Epoch and proof kind. T26 releases the successor's claims on omission and keeps the original receipts. The original Stop readback in `execution-reconciler.ts` provides the pattern for checking the retained intent.

## Effects

`scripts/check-core-write-recut.mjs` B-2 also recognizes this guarded T26 omission. The ordinary sent and applied Forget check remains unchanged. No sent stamp, receipt or Host observation is synthesized. The independent restart witness in `3b671a218` covers replacement on the original Volume and continued advertisement for same-Epoch and unproved cases.

## Reasoning

The retained Native commit proves the old incarnation stopped. A Host report alone cannot authorize this path. Live work, an open obligation or allocation, and a pending handoff still prevent closure.
