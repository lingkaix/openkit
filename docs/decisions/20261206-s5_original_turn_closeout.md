---
status: Accepted
id: s5_original_turn_closeout
date: "2026-12-06"
level: L2
decider: SUPERVISOR
ruling: S5-5, S5-6, S5-7 and S5-EPOCH-G1
---

# S5 Original Turn Closeout

## Question

How does Core close the original interrupted Turn and release its scopes at capacity one when the Sandbox is gone before collection finishes?

## Options

- Use the original cleanup, cover, fence and input proofs, then account for missing collection before ordinary release.
- Infer cover from readiness or idle state, publish a synthetic final or empty collection, or bypass ordinary release.
- Restore local close on the active one-slot whole-Stop path.

## Criteria

Preserve genuine proofs, the original outcome, accepted input and all exclusions. Do not authorize duplicate effects or let the successor mutate the original evidence. Let ordinary release wake queued work once collection is accounted for.

## Choice

Use the original proof path. See the [lifecycle contract](../core/lifecycle-contract.json), [One-Slot Closeout And Admission](../core/runtime-model.md#turn-closeout-and-sandbox-release), and [Original Cleanup Readback](../core/fault-tolerance.md#original-cleanup-readback).

## Premises

- **S5-5-ROW-D:** At capacity one, active-original teardown uses whole Stop. #1053 excludes the two historical local-close-before-Delete cuts. The whole-Stop failure witness preserves the original accepted final and exclusions. An already closed idle resident is a different cut.
- **S5-6-COVER-JOIN:** Only the original Native recovery writer publishes O18 `physical-cleaned`. Covered cleanup joins `worker-retirement-covered` to the exact original O35 release, M4 fence and immutable M6 original/member receipt. A retained Delete on the existing occurrence arm has proof kind `cleanup-occurrence`. The Workspace cleanup acknowledgement is separate. Neither proof releases a scope or wakes the queue.
- **S5-7-NO-FINAL-EXIT:** After exact O18 `cleaned`, cover, original fence and input consumption, the existing Workspace Worker closeout writer can account for missing collection from the no-final interrupted Turn. The typed result is loss, not successful output. Keep genuine proofs. A retained failed, cancelled or unknown collection is not missing and must not be replaced by a loss step. The ordinary scope-release acknowledgement, not the earlier close transition, requests a FIFO pass.

## Effects

- **S5-FIX-R1:** Resume a saved exact Stop after Boot readiness. A later connection on the same Epoch can return that exact result but cannot carry its command. Use the immutable original Volume cover for scope release, including quarantine and later live generations.
- **S5-EPOCH-G1:** An already applied physical-Epoch Vault fence can close a later staged readiness generation. Require one unambiguous history and verify that all surviving holders are covered and fenced. Retain the old receipt and permanent writer block. The Native close creates neither a new Vault receipt nor any later authorization. **FIXR1-1** lets cleanup use the older receipt only with the matching settled Native close at or beyond the required generation. The proof keeps that generation separate from the receipt identity. **S5-CLOSE-ACK** preserves the exact Native close after a further restart replaces the current record. Only the existing covered-close writer records it, with its compare-and-swap. It is write-once. The last dependent Native settlement removes it. Target deletion cascades it. Workspace deletion requires prior settlement of that Workspace's dependencies; evidence that another Workspace still needs stays with the target.
- **S5-A-OWN:** The grant-removal owner joins an exact Delete already carried by its original live Turn. It requires linked consumption and no surviving resident. An unresolved Delete holds. This does not publish a Turn outcome or release. The historical predecessor Stop read uses the immutable Create and placement. A current named package is necessary for pre-grant recovery but not for the historical read of an already submitted Turn.
- The [retained format register](../core/retained-format-register.json) identifies the original evidence formats and their owners.

| Archived clause | Current owner |
|---|---|
| [Durable Scheduler, Scheduling Rules](legacy:docs/specs/20260703-durable_scheduler_design.md#scheduling-rules): blanket successful collection before release | `S5-7-NO-FINAL-EXIT`, `S5-ORDINARY-RELEASE`, and [One-Slot Closeout And Admission](../core/runtime-model.md#turn-closeout-and-sandbox-release) |
| [Persistent Worker Volumes, Association And Lifecycle](legacy:docs/specs/20260910-persistent_worker_volumes.md#association-and-lifecycle): predecessor absence as successor-writer release condition | `S12/S13`, `V2/V3`, `S5-M6-REP`, and [Original Cleanup Readback](../core/fault-tolerance.md#original-cleanup-readback) |
| [NanoHost Transport, Effect Result Failures](legacy:docs/specs/20261116-nanohost_transport.md#effect-result-failures-filebuild-refusals-and-closed-diagnostics): blanket next-Turn collection condition, not the export wire guard | `S5-7-NO-FINAL-EXIT` and `S5-ORDINARY-RELEASE`; the transport still owns export and no-replay on the wire |

## Reasoning

Missing collection must protect a surviving source, not indefinitely charge cleaned capacity. The original release and scope predicates still protect against duplicate effects, lost input and successor mutation. Requalify against landed U2. Older Epochs without exact original proof remain held under #1054; this decision does not replace that limit or #1053.
