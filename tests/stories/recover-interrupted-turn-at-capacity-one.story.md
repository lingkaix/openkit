---
id: recover-interrupted-turn-at-capacity-one
kind: story
owner: test-author
level: L1
enforced_by: []
premises: []
status: pending
title: Continue queued work after an interrupted Turn
persona: Workspace member waiting on two independent Tasks in a deployment with one execution slot
entrypoint: web
default_tool: playwright
timeout_seconds: 900
requires_real_provider: false
requires_real_codex: false
anchors:
  - unresolved:docs/core/runtime-model.md
  - unresolved:docs/core/fault-tolerance.md
---

## Intent

Persona: A Workspace member who wants the next Task to run even if an interruption made some outputs of the first Task unavailable.

Ask: Keep my requests and any collected work. Tell me what was not collected, then continue with the oldest eligible queued Task without another submission.

## Starting World

One persistent deployment has capacity one. The actor has one running Task and two independent Tasks queued in FIFO order. No final for the running Turn has been accepted. Story status note: pending repeated-run admission; the lower-layer witnesses do not qualify this Story by themselves.

## Setup

The stage manager provisions the Workspace, an execution peer and the one-slot policy. The actor starts independent Tasks through ordinary public paths.

## Outcome Predicates

- Channel outside-in, tier required. The original Turn is interrupted, not completed. Its observation identifies the outputs that were not collected. Previously collected material remains readable; no successful or empty substitute output appears.
- Channel outside-in, tier required. The two waiting requests keep their identities. When the original release is acknowledged, the oldest eligible queued Turn starts without being resubmitted. The later Turn does not take its place.
- Channel inside-out, tier required. The original cleanup, original coverage, original fence and ordinary scope release precede the successor's admission; no command is sent on the retired original.

## Perturbations

The stage manager stops Core while the first Turn is running and no final has been accepted, then restores service with a peer that can prove cleanup of that exact original. The Sandbox is gone before missing outputs can be collected.

## Integrity Invariants

- `[S5-6-COVER-JOIN]` The original cover and cleanup are not themselves a scheduler release.
- `[S5-7-NO-FINAL-EXIT]` A typed loss accounts only for missing collection after proved original cleanup; the original outcome stays interrupted.
- `[S5-FIFO-WAKE]` The ordinary release acknowledgement precedes admission under current scopes and FIFO eligibility.

## Evidence To Collect

Keep the original Turn's terminal status and observation, the preserved outputs and waiting request identities, the exact original release receipt, and the time and identity of the first admitted successor.

## Cleanup

Remove attempt-owned resources through the owning public paths. Preserve evidence before cleanup.

## Failure Triage Notes

- A product failure means invented output, loss of a collected output or queued request, early admission, or no progress after a qualified ordinary release.
- An environment failure means capacity one or authenticated original cleanup proof was not established. A tool failure means the browser-control tool failed independently.
- An inconclusive result means the original evidence or the relative order of release and successor admission cannot be established.
