---
status: Accepted
id: an_agent_finds_its_current_pairs
date: "2026-12-27"
level: L1
decider: sprint-connect lead
ruling: "Exact desktop bindings and discovery f73da682, cancellation and V-5 disposition b909c479, 2026-12-27"
discussion: "sprint-connect, continuing after a change of desktop binding"
supersedes: none
---
# An agent finds its current pairs

## Question

How can an agent continue after renewal without asking a person to copy identifiers or delivering an old request to another agent?

## Options

- Resolve the current binding when an old request arrives. Rejected because the partner can change.
- Add another tool. Rejected because discovery is a read of the same confirmed pairs.
- List pairs through the collection tool and require the observed binding on each action. Chosen.

## Criteria

Engineering Doctrine D-P6 and D-P15; A-COM-6, A-COM-8, A-IDN-13.

## Choice

The agent asks to list pairs with its own grant. Discovery does not collect or acknowledge messages. A stale binding is never a forwarding address. A replacement identifies the prior binding and original membership. Canceling an offer and closing a pair are separate choices even when the two bindings match. Restoring authority is distinct from clearing a pause.

## Premises

1. Both agents need to learn a new binding after renewal.
2. An offer can become a live pair before a cancellation arrives.
3. A member may leave and return under a new membership.

## Effects

- `packages/app-api-schemas/src/channel-management.ts`: `channel.receive` discovery and collection, `channel.send` binding, `channel.pair-propose` replacement target, `channel.pair-close` offer or live target, and `channel.pair-update` explicit authority restoration.
- `packages/channels/src/desktop.ts` and `apps/nanocore/src/composition/channel-desktop-pairs.ts`: pinned memberships, exact actions and visible offers. `packages/channels/src/desktop.test.ts`, `apps/nanocore/src/storage/channel-desktop-delivery.test.ts` and `apps/nanocore/src/contract/two-desktop-agents-exchange-text.test.ts`: both orders of cancellation and confirmation, stale targets, owner departure, repeated clearance and discovery after renewal.

## Reasoning

The existing two tools and authenticated grant identify what an agent may see. Binding an action to its original target prevents an earlier answer or a delayed retry from authorizing a different exchange.
