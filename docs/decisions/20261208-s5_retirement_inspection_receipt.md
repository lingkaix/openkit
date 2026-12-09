---
status: Accepted
id: s5_retirement_inspection_receipt
date: "2026-12-08"
level: L2
decider: SUPERVISOR
ruling: S5 design v4.1 D06a and D09–D12, R4 and R5
---

# Bind The Retirement Inspection To The Original Detached Volume

## Question

Which owner retains a detached Volume inspection, and what makes its result eligible for use after restart?

## Options

- Pass the caller's inspection outcome to the cover writer. This cannot recover the original result when Core loses the acknowledgement.
- Key the retained intent on the Workspace cover envelope. The envelope cannot address the already closed idle Delete.
- Retain the inspection under the original physical incarnation and join its authenticated result in the existing Core journal.

## Criteria

Preserve the original physical Stop, actual delivering connection, installed revision, and exact original byte disposition. Keep the Workspace Stop and Core receipt decisions in their own transactions. These criteria follow D-P4, D-P8 and D-P15.

## Choice

Key the inspection on the original incarnation, detached Stop and Volume coordinates. Record the intent before carriage. The existing authenticated effect receiver commits the linked result before it acknowledges the Host. The cover writer rechecks the same Stop and installed Volume revision in its transaction.

## Premises

The NanoHost writer must already have detached the original Volume. The original Workspace Stop or server idle Delete supplies this proof. The inspection is read-only and uses the existing Host operation. A later Host connection can return the genuine result for the same retained request.

## Effects

- In the [lifecycle contract](../core/lifecycle-contract.json), `boundaries.U3.write_map` entries `S5-4-RELEASE-PROOF` and `S5-INSPECTION-NO-SEND` name the storage worker entry points. Both retain their original Workspace Runtime authority.
- In the [retained format register](../core/retained-format-register.json), the `Original NanoHost retirement inspection` family records the independent Core inspection intent and linked result.

## Reasoning

This decision does not supersede a prior decision. The ruling refers to S5 design v4.1 D06a and D09–D12, R4 and R5. No public discussion link is available.

The cover envelope contains obligations unrelated to the physical source. The inspection must retain the same original across closeout modes and later restart. A successful inspection alone gives no authority to reuse a Volume whose installed revision has changed.
