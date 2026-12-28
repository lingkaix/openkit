---
status: Accepted
id: channel_management_uses_operation_admission
date: "2026-12-26"
level: L1
decider: sprint-connect owner under the approved Channel design
ruling: "Channel design, tenth version, sections 5, 12.1, 13.7 and 14; SUP-CHANNEL-CONN-SIGNED-IN-1225"
discussion: "sprint-connect, section 4.5 and the Channel management entry review of 2026-12-26"
supersedes: none
---
# Admit Channel management as ordinary App operations

## Question

Which authority applies to Channel settings and to the program that carries a message?

## Options

- Put setup in the four-method program protocol. Rejected: a program would decide which people and destinations it can reach.
- Keep separate management routes for each platform. Rejected: a platform would need its own admission, switch and Audit coverage.
- Put management in the operation catalog under one switch and keep program calls separate. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15; A-IDN-13, A-IDN-32 and A-COM-43.

## Choice

The App manages both ends and the connections through the existing admission path. A signed-in person opens, confirms or changes a Channel, or adds or changes a connection. Closing a Channel, removing a connection and retrying an unchanged connection keep the normal owner checks. A program key grants none of these rights.

## Premises

1. The caller who changes an end or the connection can change who receives future messages.
2. A connection does not own a person's decision and cannot give a program a Core Token.

## Effects

- `packages/protocol/src/operations.ts`, `OPERATION_METADATA`, and `scripts/operation-stability.json`: `channel.list`, `channel.open`, `channel.confirm`, `channel.update`, `channel.close`, `channel.connection-add`, `channel.connection-update`, `channel.connection-retry` and `channel.connection-remove`.
- `packages/app-api-schemas/src/channel-management.ts`, `CHANNEL_MANAGEMENT_OPERATIONS`, and `packages/app-api-schemas/src/operation-definitions.ts`, `PRODUCT_OPERATION_DEFINITIONS`: management requests, redacted responses and one-time confirmation and connection results.
- `apps/nanocore/src/policy/default-policy.ts`, `IDENTITY_ENTRY_OPERATION_IDS` and `UNRESTRICTED_MUTATING_OPERATION_IDS`: entry classes for the eight mutations.

## Reasoning

The catalog already supplies exposure and the Policy owner already decides which entry classes may act. The management surface follows the App release, independently of the version a connection program speaks.
