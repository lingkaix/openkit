---
status: Accepted
id: worker_input_consumption
date: "2026-12-20"
level: L2
decider: SUPERVISOR
ruling: SUP-WORKER-RECEIVER-1220 under ENG-ADVISOR-AUTH-1220
discussion: WORKER-DELIVERY-FIX-1220
supersedes: none
---

# Worker input processing evidence

## Question

Which observation identifies processing of a frozen Pending Request batch on the original Worker Turn?

## Options

- Native submission, Worker readiness and prompt acknowledgement can precede a crash before processing.
- Matching text, prior history or a terminal answer cannot identify which equal input the receiver used.
- A separate acknowledgement channel would duplicate the existing authenticated sequence and replay owner.
- One typed event on the current Worker append channel reuses that owner and carries the exact submission identity and observed digest.

## Criteria

[Engineering Doctrine](../engineering-doctrine.md) D-P4, D-P6, D-P8 and D-P15, [Protocol](../core/protocol.md#pending-request-semantics) and [Fault Tolerance](../core/fault-tolerance.md#input-read-back-and-scoped-release) govern the decision.

## Choice

The ruling selected receiver read-back in the active native processing context. The event follows the existing observation event pattern in the Worker Protocol. An exact emitter and a descriptive reader share the same mandatory evidence. Authentication and the original kernel input obligation supply the associated Turn, attempt, generation and batch.

## Premises

- P1. A native runtime can acknowledge intake without processing the input.
- P2. Equal input bytes can appear in multiple submissions.
- P3. The existing sequenced Worker append already binds the Worker to its package and Turn.

## Effects

- `packages/worker-protocol/src/index.ts` adds `input.consumed` to `WorkerCanonicalEventTypeSchema` and `WorkerCanonicalNonTerminalEventTypeSchema`. `WorkerCanonicalEventRecordEmissionSchema` and `WorkerCanonicalEventRecordReaderSchema` carry `submissionId` and `inputDigest` as lowercase hexadecimal SHA-256 values.
- `packages/worker-protocol/src/input-consumed.test.ts` checks the live and transcript representations and their extension rules.

## Reasoning

The receiver observes the submitted input in the context used for processing. An opaque identity distinguishes repeated input while the digest covers the rendered bytes. The evidence contains no prompt text.
