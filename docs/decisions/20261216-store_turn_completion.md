---
status: Accepted
id: store_turn_completion
date: "2026-12-16"
level: L1
decider: primary (SUPERVISOR)
ruling: SUP-W1-A-STORE-TURN-ORDER-1216, SUP-MAIN-FIFO-REVIEW-RESULT-1216
discussion: "Core write coordination 2026-12-16, 03:13Z, MAIN-FIFO-REVIEW A1"
supersedes: none
---

# Turn completion when Server storage is unavailable

## Question

Can `FsStore.completeTurn` report a missing Turn before the Server writer is ready?

## Options

Checking the boot snapshot would miss later Server Turns. Waiting for the Server selector before admission would let a later Item publish first.

## Criteria

Engineering Doctrine D-P6 and D-P15, and the [Core write entry](20261215-w1_core_write_entry.md) requirements for admitted reads.

## Choice

Reserve the publication slot at invocation and verify ownership during preparation.

## Premises

A-6. The current Server selector is asynchronous. The records in `ServerWorkProducts` reflect the opening snapshot.

## Effects

When a Server reader is configured but the writer binding is unavailable, `FsStore.completeTurn` now returns 503 for an unknown Turn where it previously returned 404.

## Reasoning

The Workspace lookup alone cannot prove that a Turn is absent from Server history.
