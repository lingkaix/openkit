---
status: Accepted
id: chat_agent_claim
date: "2026-12-31"
level: L1
decider: Core lead with independent contract and safety review
ruling: "A retained chat Agent can start when the next admitted Turn claims it."
discussion: "Review of chat Agent activation after restore and unarchive on 2026-12-31"
---

# A retained chat Agent can serve the next Turn

## Question

When can Core activate a stopped chat Agent in a Workspace that has returned to service?

## Options

- Start each chat Agent on unarchive. This requires a second write and does not cover restore.
- Start chat Agents during restore. Restore would then have to decide which conversations need an Agent before anyone requests work.
- Use the existing Turn claim for automatic activation. Chosen.

## Criteria

Keep conversations available, interrupt captured work and allow only one Turn to hold a Thread. See [Storage](../core/storage.md) A-STO-32 and [Runtime Model](../core/runtime-model.md) A-RUN-12.

## Choice

History activates a stopped chat Agent when an admitted Turn claims its slot. Activation, the slot claim and the start of the Turn commit together. An explicit authorized start remains available without a Turn.

## Premises

A person can interrupt a Turn. The product has no separate permanent stop for a chat Agent. Whole-deployment restore can retain the generation of a Thread. A single Workspace restore publishes a new generation.

## Effects

[The lifecycle contract](../core/lifecycle-contract.json) changes the A1 trigger, the A4 trigger, guard, effects and exit disposition, the W6 effects and the list in `delta.changed_v2_edges`. This replaces only the chat Agent stop and activation provisions of [the unified state model](20261212-unify_state_model.md). W1, the stored records and the backup format stay the same. Stopped Task and Goal Agents remain stopped.

## Reasoning

The existing claim checks the scope and serializes access to the Agent slot. It can use the revision from A4 immediately. The Queued Turn already exists at that point. Excluding only this unbound claimant lets the transaction proceed while every competing claim still blocks activation. A failed start rolls back the activation and slot claim together.
