---
status: Accepted
date: "2026-12-06"
decider: SUPERVISOR, under the S5-5, S5-6, S5-7 and S5-EPOCH-G1 rulings
---

# S5 Original Turn Closeout

## Decision

- **S5-5-ROW-D:** At capacity one, active-original teardown uses whole Stop. The two historical local-close-before-Delete cuts remain declared #1053 skips; the whole-Stop failure witness preserves the original accepted final and exclusions. An already closed idle resident is a different cut.
- **S5-6-COVER-JOIN:** Only the original Native recovery writer publishes O18 `physical-cleaned`. Covered cleanup joins `worker-retirement-covered` to the exact original O35 release, M4 fence and immutable M6 original/member receipt. A retained Delete on the existing occurrence arm has proof kind `cleanup-occurrence`; Workspace cleanup ACK is separate. Neither proof is a release or wake.
- **S5-7-NO-FINAL-EXIT:** After exact O18 `cleaned`, cover, original fence and input consumption, the existing Workspace Worker closeout writer can account for missing collection from the no-final interrupted Turn. The typed result is loss, not successful output. Keep genuine proofs. The existing ordinary scope-release ACK, not the earlier close transition, requests a FIFO pass.

- **S5-FIX-R1:** Resume a saved exact Stop after Boot readiness; a later connection on the same Epoch can return that exact result but cannot carry its command. Use the immutable original Volume cover for scope release, including quarantine and later live generations. A retained failed, cancelled or unknown collection is not missing and must not be replaced by a loss step.
- **S5-EPOCH-G1:** An already-applied physical-Epoch Vault fence can close a later staged readiness generation. Require a single unambiguous history and that all surviving holders are covered and fenced. Keep the old receipt and permanent writer block; the Native close creates neither a new Vault receipt nor any later authorization. FIXR1-1 lets cleanup use that older receipt only with its matching, settled Native close at or beyond the required generation. The proof keeps the closed generation separate from the receipt identity. S5-CLOSE-ACK retains that exact Native close when a further restart replaces the current record. Only the existing covered-close writer records it, with its compare-and-swap. It is write-once. The last dependent Native settlement removes it in the same savepoint, including when undelivered refusal successor teardown settles the last backend anchor and reservation. Retain the close for a resident, unsettled backend, attached writer, or sealed `closing` participant. A historical `claimed` participant alone does not retain the close after those dependencies end. A target deletion cascades it. Workspace deletion requires prior settlement of that Workspace's dependencies; evidence still needed by another Workspace stays with the target.

- **S5-A-OWN:** The grant-removal owner joins an exact Delete already carried by its original live Turn. It requires linked consumption and no surviving resident; an unresolved Delete holds. This does not publish a Turn outcome or release. The historical predecessor Stop read uses the immutable Create and placement. A current named package remains necessary for pre-grant recovery, not for an already submitted Turn's historical read.

## Reason

Missing collection must protect a surviving source, not indefinitely charge cleaned capacity. The original release and scope predicates still protect against duplicate effects, lost input and successor mutation.

## Rejected Alternatives

Do not infer cover from ready or idle state, emit a synthetic final or empty collection, or bypass ordinary release. Do not reintroduce local close on the active one-slot whole-Stop path.

## Revisit When

Requalify against landed U2. Older Epochs without exact original proof remain held under #1054; this decision does not replace that limit or #1053.

## Affected Owners

Core attempt and scope-release owners, Native retirement and Worker recovery owners, and the existing Workspace Worker closeout owner. The checked [U3 write map](../core/lifecycle-contract.json) binds their deciding sites. The [retained format register](../specs/20261017-retained_format_register.md#v020-version-tag-inventory) identifies the format owners.

### Clause Census

Read either direction: each retired clause below points to its successor, and each successor in this table names the displaced clause. All other clauses in these Specs retain their scope.

| Retired clause | Landed successor |
|---|---|
| [Durable Scheduler, Scheduling Rules](../specs/20260703-durable_scheduler_design.md#scheduling-rules): blanket successful collection before release | `S5-7-NO-FINAL-EXIT`, `S5-ORDINARY-RELEASE`, and [One-Slot Closeout And Admission](../core/runtime-model.md#one-slot-closeout-and-admission) |
| [Persistent Worker Volumes, Association And Lifecycle](../specs/20260910-persistent_worker_volumes.md#association-and-lifecycle): predecessor absence as successor-writer release condition | `S12/S13`, `V2/V3`, `S5-M6-REP`, and [Original Cleanup Readback](../core/fault-tolerance.md#original-cleanup-readback) |
| [NanoHost Transport, Effect Result Failures](../specs/20261116-nanohost_transport.md#effect-result-failures-filebuild-refusals-and-closed-diagnostics): blanket next-Turn collection condition, not the export wire guard | `S5-7-NO-FINAL-EXIT` and `S5-ORDINARY-RELEASE`; the transport still owns export and no-replay on the wire |
