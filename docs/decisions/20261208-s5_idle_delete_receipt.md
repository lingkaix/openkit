---
status: Accepted
id: s5_idle_delete_receipt
date: "2026-12-08"
level: L2
decider: SUPERVISOR
ruling: S5 design v4.1 D06i and landing L1
---

# Retain The Idle Delete Result Before Core Closes The Journal

## Question

Where does Core retain the original idle Delete result so recovery can read it after an acknowledgement is lost?

## Options

- Append a separate proof after outcome settlement. A closed execution cannot accept another step.
- Keep only the outcome digest. Recovery cannot inspect the original Host result or authenticated observer.
- Retain the result and observer on the existing linked consumption before closing the same root.

## Criteria

Preserve original-request identity, authenticated physical evidence and the local transaction boundary. Preserve the original unknown outcome and its exclusion on late result. These criteria follow D-P4, D-P8 and D-P15.

## Choice

Record the normalized result and delivering connection in the existing idle consumption. Resolve the admitted invocation inside the Core writer and commit settlement, consumption and successful root closure together.

## Premises

The v4.1 D06i ruling governs the server idle occurrence. The existing Workspace Delete proof has its own owner. Successful idle settlement already closes the Core root in the same transaction.

## Effects

- [Retained format register](../core/retained-format-register.json) records the `idleDeleteReceipt` member of the Core execution step carriage.

## Reasoning

Before acknowledging the result, the existing receiver gives the writer the evidence it can reconstruct only from authenticated carriage. On restart, the reader can reconstruct exactly which operation ended and which connection delivered the result.
