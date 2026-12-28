---
status: Accepted
id: channel_confirmation_keeps_pending_messages
date: "2026-12-27"
level: L1
decider: sprint-connect lead under the approved Channel retention rule
ruling: "Confirmation with uncollected or uncertain deliveries, 2026-12-27, cc5493b9; independent test disposition 0963a566"
discussion: "sprint-connect, renewing an agent pair while the original binding still has messages"
supersedes: none
---
# Keep pending messages when a person confirms a replacement

## Question

May confirmation of another limit or end remove the only copy of a message still owed on the previous binding?

## Options

- Replace the binding and delete its pending text. Rejected because accepting a limit does not authorize discarding a message.
- Transfer messages to the new binding. Rejected because a changed recipient has no authority to see them.
- Check at confirmation and keep the old binding until collection and acknowledgement or deliberate closure. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P13 and D-P15; A-COM-6, A-COM-8, A-COM-39 and A-IDN-13.

## Choice

The Channel worker counts uncollected messages separately from claims with unknown outcomes in both directions. Core serializes acceptance, collection and changes on the same pair. It checks the counts before replacing the Token. A refusal reports both counts without text. Pausing or resuming does not replace a binding. Exhaustion stops new sends, not collection.

## Premises

1. A message can arrive after the proposal and before confirmation.
2. A lost response proves neither receipt nor non-delivery.
3. Only explicit closure lets a person discard unsettled text without acknowledgement.

## Effects

- `packages/channels/src/desktop.ts`: `pair-offer-prepare-confirm` and `pair-change` refuse outstanding messages before replacement. `packages/channels/src/desktop.test.ts` checks waiting and claimed messages before the existing renewal and binding-reuse checks.
- `apps/nanocore/src/composition/channel-desktop-pairs.ts`: `channel.pair-confirm` returns `channel_messages_pending` with `uncollected` and `unknown` counts before the old Token or text changes. Send and receive share the pair's change order.
- `apps/nanocore/src/contract/two-desktop-agents-exchange-text.test.ts` and `apps/nanocore/src/storage/channel-desktop-delivery.test.ts`: confirmation after a concurrent send, source and Token preservation, exact acknowledgement, successful renewal, and refusal of mixed file sets before reconciliation.

## Reasoning

The existing Channel prepare and commit path separates the owner's grant from the extension's state. A check at commit alone comes too late because granting a replacement already ends the old Token. A check at proposal alone misses sends accepted later. The independent review retained the successful renewal case after actual collection and acknowledgement.
