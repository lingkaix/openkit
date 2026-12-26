---
status: Accepted
id: channel_connection_writes_protect_every_user
date: "2026-12-26"
level: L1
decider: sprint-connect owner
ruling: "Channel management access reading of 3cc6389c45, points 1 and 2, 2026-12-26"
discussion: "sprint-connect, review of Channel management before the Core port"
supersedes: none
---
# Keep credentials out of settings and restrict connection removal

## Question

What can a connection write expose or take away from other people?

## Options

- Accept arbitrary settings and discard sensitive names later. Rejected: the command line and intermediate records can already contain the input.
- Rely only on the caller's right to configure a shared connection. Rejected: a model acting for that caller could close every Channel on the connection.
- Accept only declared public settings and use the existing non-model class for removal. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P15; A-IDN-32 and A-COM-43.

## Choice

Connection setup uses the same sensitive input handling as confirmation. The settings object accepts no fields until a program has a public field. Removal follows the non-model check used by Workspace lifecycle operations as well as the connection owner's checks.

## Premises

1. A connection can serve several people.
2. A program credential is not part of its public configuration.

## Effects

- `packages/app-api-schemas/src/channel-management.ts`, `CHANNEL_MANAGEMENT_OPERATIONS`: `channel.connection-add` and `channel.connection-update` take sensitive input and closed settings.
- `apps/nanocore/src/policy/default-policy.ts`, `ENTRY_CLASS_RULES` and `UNRESTRICTED_MUTATING_OPERATION_IDS`: `channel.connection-remove` excludes model callers.

## Reasoning

Rejecting unrecognized fields at input avoids a list of sensitive names. A shared connection has a wider effect than closing a single Channel.
