---
status: Accepted
id: sandbox_stop_delivery
date: "2026-12-31"
level: L2
decider: SUPERVISOR with independent contract and safety review
ruling: "SUP-LOST-SANDBOX-DIRECTION-1231, with approval of the contract text on 2026-12-31"
discussion: "Review of the Sandbox stop state table on 2026-12-31 at 14:58 and 15:00 UTC"
---

# Each accepted Host report gets the outstanding Sandbox stops

## Question

When can Core leave a Sandbox stop out of the answer to a Host report?

## Options

- Count the orders and wait between them. A count tells Core how many answers it prepared. It cannot tell Core if the Sandbox ended.
- Send the original stop in each full answer to the original Epoch until proof of absence, a change of Epoch or a fence. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8 and D-P15. Keep existing records usable, give delivery one owner and release each claim only with proof.

## Choice

Hosts includes the original stop in the desired set. Execution keeps the lifecycle state and the saved deadline. A lost Sandbox stays lost until the proof for S13 is complete. The decision covers only a Sandbox that Core knows.

## Premises

Each answer gives the Host the full desired set. The Host joins copies of the same stop under the original request identity. A Host can miss an answer and send the same report again.

## Effects

- [Fault Tolerance](../core/fault-tolerance.md#exit-of-every-hold) A-FLT-53 and [Sandbox](../core/sandbox.md#draining) A-SBX-43 replace the conditions on repeated delivery.
- [The lifecycle contract](../core/lifecycle-contract.json) changes P1, P2, H2 and S10, removes S11 and replaces `delete_repeat` with `sandbox_stop`. This replaces only the stop delivery and return to Stopping provisions of [the unified state model](20261212-unify_state_model.md) and the reference to S11 in [Host recovery](20261224-a_lost_host_comes_back_by_proof.md). S12, S13 and the Volume proofs stay in force.

## Reasoning

The desired set already tells the Host which objects to keep. Using that same answer for every outstanding stop lets the Host act after a lost reply without starting a second operation. If a stored revision omitted the Sandbox, adding it back changes the answer and requires a new revision. The next identical answer can use that revision again.
