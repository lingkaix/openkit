---
status: Accepted
id: channel_program_protocol
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "Channel design, tenth version, section 10, answers 2, 3 and 12, and ENG-SIGNOFF-VAULT-CHANNEL-1225, C2"
discussion: "Channel design, sections 9, 13.3 to 13.7 and 13.9; final review of the tenth version"
supersedes: none
---
# Give connection programs a version separate from Core records

## Question

How can a program outside OpenKit exchange messages without depending on Core commands or on the server's process interface?

## Options

- Extend the Core record version and expose the operations of the inside end. Rejected. This couples an independently released program to every Core record change and exposes more than message exchange.
- Publish separate schemas for each platform. Rejected. A new platform needs no new action on the Core side.
- Use one versioned request and response family with four methods. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8 and D-P11; A-COM-43, A-EVO-13 and A-EVO-48.

## Choice

The program initiates each exchange. The request selects the method, the response returns the same correlation ID, and the program knows which result shape to expect. The protocol version is independent of the version of Core records. The first public release remains conditional on the independent reference-page test.

## Premises

1. Session identity, message identity and send number decide repeat behavior. A JSON-RPC ID serves only to match a response to a request.
2. A program can describe a capability unknown to an older server. An unknown member that could change an effect cannot be accepted silently.
3. An orderly stop can report the last send without asking for another. A direct reply to an incoming message would bypass the send claim.

## Effects

- `packages/protocol/src/channel.ts`, `CHANNEL_PROTOCOL_VERSION`, `ChannelRequestIdSchema`, `ChannelRequestSchema`, `ChannelResultSchemas`, `ChannelSendSchema`, `ChannelOutcomeSchema`, `ChannelErrorSchema` and `ChannelResponseSchema`: `initialize`, `status`, `message` and `next` for connection programs, with version 1 limits and errors. The HTTP initialization result has empty settings and secrets. A caller with an obsolete replacement target gets the current target in `session_exists`, including null when the connection has no last session.
- `packages/protocol/package.json`, the `./channel` entry, and `packages/protocol/scripts/generate-json-schema.ts`, the request and response schema projections for version 1.
- `packages/protocol/conformance/channel-v1.json` and `packages/protocol/src/channel.test.ts`, the positive and negative examples and their comparison with both readers.

## Reasoning

The existing Protocol conformance examples and JSON Schema parity tests provide a language-independent reference without a second hand-written schema. Input schema generation preserves the open descriptive objects. Both readers count Unicode code points rather than JavaScript string units. Session order, transport limits in bytes and permission to act are not facts about one JSON object.
