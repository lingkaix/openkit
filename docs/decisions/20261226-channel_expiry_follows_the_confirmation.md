---
status: Accepted
id: channel_expiry_follows_the_confirmation
date: "2026-12-26"
level: L1
decider: sprint-connect owner
ruling: "CONNECT-LEAD, 2026-12-26: report the expiry of the live proof for a waiting Channel in list, open and update."
discussion: "sprint-connect, My channels, Two facts the page cannot know today"
supersedes: none
---
# Report when a waiting Channel's confirmation ends

## Question

How can the App tell whether a waiting Channel still has a live confirmation code?

## Options

- Count ten minutes from the stored change time. Rejected: the time can differ from issue time and survives a restart that forgets the code.
- Add a stored deadline. Rejected: it would outlive the proof and duplicate the confirmation owner's decision.
- Project the proof's expiry through the existing result field. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and A-COM-39.

## Choice

The same confirmation lookup supplies the candidate and expiry for a waiting Channel. Open and paused Channels retain the Token expiry supplied by Core.

## Premises

1. A confirmation may be live before an incoming sender presents its code.
2. The confirmation owner forgets all pending proofs on restart.

## Effects

- `packages/app-api-schemas/src/channel-management.ts`, `CHANNEL_MANAGEMENT_OPERATIONS`: `channel.list.channels[].expiresAt`, `channel.open.channel.expiresAt` and `channel.update.channel.expiresAt` for a waiting Channel.

## Reasoning

The shared Channel view already selects the live proof for the owner. Using that selection preserves the same answer across reads and changes without exposing a code in the list.
