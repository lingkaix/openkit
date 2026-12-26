---
status: Accepted
id: channel_destinations_fit_the_program_protocol
date: "2026-12-26"
level: L1
decider: CONNECT-LEAD
ruling: "sprint-connect, 2026-12-26 12:35 UTC, correction to the management join: use the program place rule for both App inputs"
discussion: "Channel design, sections 13.3 and 13.4; review of the management join, point 2"
supersedes: none
---
# Check the destination before starting a confirmation

## Question

How does the App avoid creating a confirmation that the program cannot deliver?

## Options

- Reject the text when the program polls. Rejected. A move could already have ended a usable binding and spent a code.
- Set a second size limit on the App string. Rejected. JavaScript string length can count one Unicode code point twice.
- Use the program's place schema and retain the nonempty App input rule. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P13; A-COM-43.

## Choice

Both App operations validate the destination with the place rule of the outgoing send. A refusal names the field and its limit, not the supplied value.

## Premises

1. A send-only program receives the destination exactly as the person supplied it.
2. The protocol counts Unicode code points. A standard size issue can report the limit without exposing the destination.

## Effects

- `packages/app-api-schemas/src/channel-management.ts`, `CHANNEL_MANAGEMENT_OPERATIONS`: `channel.open` input `place` and `channel.update` input `change.place` for `outside` use `ChannelSendSchema.shape.place` in addition to the nonempty rule.
- `packages/app-api-schemas/src/channel-management.test.ts` and `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`: bounds on both operations and preservation of the original confirmation on refusal.

## Reasoning

The existing Channel protocol schema supplies both the Unicode check and the generated schema limit. The App admission check runs before either operation reaches the extension. The wire format and retained records are unchanged.
