---
status: Accepted
id: channel_actions_target_one_binding
date: "2026-12-27"
level: L1
decider: sprint-connect lead and independent reviewer
ruling: "Action targeting f73da682 and independent disposition b909c479, 2026-12-27"
discussion: "sprint-connect, preserving the intended action across delay, replay and archival"
supersedes: none
---
# Target the observed binding and action

## Question

Can an action prepared before a pause, renewal or archive still do what its caller requested?

## Options

- Address only a pair ID. Rejected because a later recipient can inherit the ID.
- Use the binding alone for both cancellation and closure. Rejected because confirmation promotes the offer binding.
- Distinguish the intended action and require the observed binding. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15; A-COM-6, A-COM-8, A-IDN-13 and A-STO-23.

## Choice

A person cancels an offer or closes a live pair, never whichever exists at execution. Resuming a pause does not restore a Token. Only the owner's explicit request can restore authority. The original member's stay and the observed binding constrain replacement. An agent can discover its own current bindings through the existing collection tool. A known archive cannot settle a delivery that requires removing text. A lost deletion reply after settlement leaves removal unknown.

## Premises

1. A delayed action may arrive after the offer became a live pair or after the other end changed.
2. A repeated clearance can follow a lost response.
3. An archived Workspace permits reads but refuses deletion of retained text.

## Effects

- `apps/nanocore/src/composition/channel-desktop-pairs.ts`: `channel.receive` acknowledgment and definitive refusal check writability before settlement. `apps/nanocore/src/contract/two-desktop-agents-exchange-text.test.ts`: archive, refusal without settlement, and cleanup on reopening.

## Reasoning

The existing offer, confirmed binding and Workspace storage owner already identify the relevant facts. A new queue or special archive writer would not establish the original intent.
