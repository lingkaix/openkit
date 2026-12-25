---
status: Accepted
id: host_refusal_follows_the_transport_revision
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: SUP-HOST-RELEASE-SKEW-1225
discussion: "The runtime model and four numbered promises said opposite things about a Host of another release"
supersedes: "the clauses about exact Core and NanoHost release matching in docs/decisions/20261221-worker_environment_contract_v2.md and docs/decisions/20261222-worker_contract_mismatch_retirement.md"
---
# Core refuses a Host for its transport revision, not for its release

## Question

The runtime model says that a routine delivery of NanoCore or Web must not require a delivery of NanoHost. A-EVO-83, A-FLT-52, A-SBX-48 and A-SBX-49 refuse a Host of another release, so each delivery of Core would need one. Which of the two holds?

## Options

- Refuse a Host of another release. Rejected. Each delivery of Core or Web would need a new Host program, and its replacement ends healthy Sandboxes, also when nothing between the two changed.
- Refuse a Host with another transport revision. Chosen. It protects the same boundary, and the code already does it.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15; the sentence of the runtime model about routine delivery.

## Choice

One number, the transport revision, identifies the wire shapes between Core and NanoHost. Each side compares it when a Host connects, and a difference ends the connection before readiness and before any work. A Host of another release with the same revision is accepted.

A change of these shapes that the other side cannot read must change the revision. Without this rule the comparison would accept two sides that do not understand each other.

What follows a refusal stays as it was: an authorized replacement of the Host, a maintenance hold while that is not possible, and no release of a place before its proof. The contract between Core and the Worker software (`openkit-worker-v2`) does not change.

## Premises

1. Both sides are built with the same file, `apps/nanocore/src/auth/nanohost-transport-revision.json`.
2. A search by name in Core and NanoHost found no comparison of release identity between them.
3. The test in NanoHost covers both directions of the answer that it gets: a refusal by Core, and an answer of a Core with another revision or with none. No test sends another revision to Core itself, so that part stays with review.

## Effects

- `docs/core/contract-evolution.md`: A-EVO-83 names the transport revision instead of the release, and says when it must change.
- `docs/core/fault-tolerance.md`: A-FLT-52 names the transport revision.
- `docs/core/sandbox.md`: A-SBX-48 and A-SBX-49 name the transport revision.
- `docs/core/runtime-model.md`: A-RUN-33 is the number of the existing sentence about routine delivery.

## Reasoning

What must match is what the two sides say to each other. A release changes for many reasons that do not touch it.
