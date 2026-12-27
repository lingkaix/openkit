---
status: Accepted
id: two_confirmed_channel_ends
date: "2026-12-27"
level: L2
decider: Engineer through the sprint-connect lead and the delegated format reviewer
ruling: "ENG-CHANNEL-ANY-END-1227, SUP-CHANNEL-CORE-SENTENCES-1227 and ENG-FORMAT-GRANT-020-1224; approval of the joint design on 2026-12-27"
discussion: "sprint-connect, first pair of desktop agents, joint Channel design and format review"
supersedes: channel_binding_digest_is_retained
---
# Bind the two confirmed ends of a Channel together

## Question

How can two Workspace members exchange text through their own agents without a fictitious transport or a grant of one person's authority to the other?

## Options

- Keep separate records for agent and program routes. Rejected because a program reaching an agent could match both and start work twice.
- Grant access from the owner's Token alone. Rejected because the other agent could lose its grant while a message waits.
- Bind both independently authorized ends and the human choice of send limit in one identity. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13 and D-P15; A-IDN-13, A-COM-6, A-COM-8, A-COM-18, A-COM-39 and A-COM-41.

## Choice

The first pair uses two distinct grants in the same Workspace. Collection by a member's agent is a Policy-checked read. Each person accepts the exact pair and shared limit. The program protocol keeps its four methods. The integration Token identifies the binding but does not lend authority to either end.

## Premises

1. An agent can lose a right after acceptance and before release.
2. The last Channel can close while its connection, receipts or unknown outcomes remain.
3. The pre-release cutover permits one stored form without a product converter under ENG-DROP-OLD-NOW-1226.

## Effects

- `docs/core/core-concepts.md`: Channel; `docs/core/identity.md`: A-IDN-13; `docs/core/communication.md`: A-COM-6, A-COM-8, A-COM-18, A-COM-39 and A-COM-41.
- `docs/core/retained-format-register.json`: Core identity, authentication and membership readerBoundary and both channelExtension entries.
- `packages/channels/src/records.ts`: ChannelSchema, ConfigurationSchema and HistoryHeaderSchema; `packages/channels/src/channel-files.test.ts` and `packages/channels/src/incoming.test.ts`: recovery across missing, mixed or damaged history.
- `apps/nanocore/src/composition/channel-principal.test.ts`: three independent literal binding vectors. `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`: future configuration version.

## Reasoning

The existing Channel confirmation and Token checks already separate authority from transport. Ordered ends keep one identity in either direction. Replacing unreadable history with an empty file would erase unknown outcomes and could restore spent sends. The independent test disposition replaces that recovery expectation with repeat refusal and exact repair. An offline cutover needs evidence about both files and associated authority even if there are no current Channels.
