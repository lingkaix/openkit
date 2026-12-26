---
status: Accepted
id: sandbox_drain_visibility
date: "2026-12-26"
level: L1
decider: Host and Execution primary
ruling: "Host Landing 2, 2026-12-26: expose Draining on turn.read and thread.dashboard for the affected live Turn under A-SBX-34."
discussion: "docs/core/sandbox.md (A-SBX-34); docs/decisions/20261225-draining_and_multi_harness_sandbox_contract.md (Choice)"
supersedes: none
---
# Show Sandbox Draining on the live Turn

## Question

How can a Task and a User reading its Thread see that the Sandbox is Draining?

## Options

- Show Draining only on the Host. Rejected because neither reader would see it with the affected Turn.
- Copy the cutoff into each Turn. Rejected because the admitted set already determines the cutoff and the copy could outlive the placement.
- Derive both answers from the same live placement and Draining decision. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15; `docs/core/sandbox.md` (`A-SBX-34`).

## Choice

Both reads expose the same optional `sandboxDrain` object for a live Turn in a Sandbox known to be Draining. It reports `state: 'draining'` and `cutoffAt`, with `null` for an unavailable cutoff. If Core cannot establish Draining, it omits the object and still returns the main answer.

## Premises

1. Each read already checks access to the affected Turn or Thread.
2. Core records the admitted attempts and their deadlines when Draining starts.

## Effects

- `packages/app-api-schemas/src/turn-operations.ts`: `turn.read.sandboxDrain`.
- `packages/app-api-schemas/src/dashboard.ts`: `thread.dashboard.now.sandboxDrain`.

## Reasoning

The same read of the recorded decision gives both audiences the cutoff without disclosing other participants or adding a second stored value.
