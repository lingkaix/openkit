---
status: Accepted
id: each_person_can_pause_a_desktop_pair
date: "2026-12-27"
level: L2
decider: sprint-connect lead and the delegated format reviewer
ruling: "Desktop pair pause and closure, c1361a6d and ENG-FORMAT-GRANT-020-1224 approval 4539cea7 on 2026-12-27"
discussion: "sprint-connect, either member can stop exchange in an archived Workspace"
supersedes: none
---
# Each person can pause a desktop pair

## Question

How can either member stop both agents without the other person's help or a write to an archived Workspace?

## Options

- Store one paused flag. Rejected because one person can clear another person's pause.
- Store both a flag and the members who paused. Rejected because the two can disagree.
- Record which ends paused the pair. Chosen. Closing with text still in an archive would require a separate cleanup state and could give a false impression of removal.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-COM-6, A-COM-8, A-IDN-13 and A-STO-23.

## Choice

The ordered ends identify the two members. The desktop record carries `pausedBy` instead of `state`. A member changes only their own pause. Clearing one does not remove the other, change the binding, replenish sends or authorize an agent. A new end or limit cannot bypass a pause. Program Channels keep their state. No predecessor of this desktop form has been released.

Closing with text requires a writable Workspace. An archive with text requires reopening before closure. A failed reply to deletion leaves removal unknown. Either current member can close even when the other has left.

## Premises

1. The same pair may have two independent pauses at restart.
2. A member can return under a different membership or lose an agent grant.
3. Closure means both that the exchange has stopped and that the remaining text is gone.

## Effects

- `packages/channels/src/records.ts`: `ChannelSchema` requires exactly one desktop `pausedBy` value, `neither`, `first`, `second` or `both`. `packages/channels/src/desktop.ts`: replacement and message checks. `docs/core/retained-format-register.json`: Core identity reader boundary and Channel configuration.
- `packages/app-api-schemas/src/channel-management.ts`: `desktopPairView.pausedBy` relative to the signed-in member. `apps/nanocore/src/composition/channel-desktop-pairs.ts`: `channel.pair-update`, `channel.pair-close`, list, confirmation, send and collection. `apps/nanocore/src/composition/channel-message-sources.ts`: retained text check through the storage owner.
- `packages/channels/src/desktop.test.ts`, `apps/nanocore/src/composition/channel-principal.test.ts`, `apps/nanocore/src/contract/two-desktop-agents-exchange-text.test.ts` and `apps/nanocore/src/storage/channel-desktop-delivery.test.ts`: exact stale record, unchanged digest, hold independence, restart, membership and closure outcomes.

## Reasoning

The existing ordered ends and exact record comparison identify each pause without another identity or a new lifecycle. If either pause is lost, one person can restart an exchange against the other's wishes. A denied Workspace write cannot be evidence that text has been removed.
