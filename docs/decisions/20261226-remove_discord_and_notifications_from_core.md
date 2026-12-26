---
status: Accepted
id: remove_discord_and_notifications_from_core
date: "2026-12-26"
level: L1
decider: sprint-connect primary under accepted Channel cutover decision
ruling: "20261226-channels_are_clients_of_core; sprint-connect brief channel-removal-and-page-1226"
discussion: "Channel design, tenth version, sections 5, 8 and 9; sprint-connect.md section 6 landing 4"
supersedes: none
---
# Remove Discord and notification delivery from Core

## Question

Now that the Channel extension and bound Channel principal replace Core's Discord adapter and notification delivery tables, how should Core retire the Discord modules, notification delivery operations, `discord-pairing` credential kind, `channelProof` gate path, `channels.discord` server config, and legacy Web Channels page before the v0.2.0 format freeze?

## Options

- Leave the old Discord operations, routes, and credential kind behind compatibility guards while the Channel extension lands. Rejected under DA-1 and Q-2: it keeps Discord-specific shapes and duplicate notification state in Core past the format freeze.
- Delete the Discord and notification delivery modules, retire their four release-coupled operations in `scripts/operation-stability.json`, remove `discord-pairing` and `channels.discord`, and point the surviving Core anchor enforcers in `docs/core/communication.md` and `docs/core/identity.md` to the new Channel extension and principal tests. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P8; `AGENTS.md` DA-1, Q-2 and P-12.

## Choice

Remove `apps/nanocore/src/channels/`, `apps/nanocore/src/notifications/`, `apps/nanocore/src/composition/channels.ts`, `apps/nanocore/src/storage-operations/channels.ts`, `apps/nanocore/src/test-support/discord-sender.ts`, `packages/app-api-schemas/src/channels.ts`, `apps/web/src/screens/settings/ChannelsScreen.tsx`, `channelProof` in `runtime/gate.ts`, `discord-pairing` in inbound credentials, and `channels.discord` in `OpenKitConfigSchema`. Mark `channel.discord.pair`, `channel.discord.status`, `notification.list`, and `notification.send` as `retired` in `scripts/operation-stability.json` and remove `POST /api/channels/discord/interactions` from `NON_API_EXPOSURE_METADATA`. Retarget the `A-COM-6`, `A-COM-8`, `A-COM-9`, `A-COM-10`, `A-IDN-10`, and `A-IDN-13` enforcer citations to the live Channel extension, Channel principal, and remote-MCP decision tests, and remove the retired `channels` row from `docs/core/module-map.md`.

## Premises

1. `attention.list` and pending-request storage live outside `apps/nanocore/src/notifications/`, so removing notification delivery leaves waiting requests, approvals, questions, and Audit intact.
2. `OpenKitConfigSchema` strips unknown top-level keys and `openkit-config.ts` emits a warning diagnostic for them, so existing `server.jsonc` files containing `channels.discord` remain startable.
3. The `decision` entry-class rule in `apps/nanocore/src/policy/default-policy.ts` still restricts `approval.respond` and `question.answer` to signed-in humans or local use without `channelProof`.

## Effects

- `apps/nanocore/src/policy/workspace-access.ts`, `apps/nanocore/src/policy/statements.ts`, `apps/nanocore/src/policy/configuration.ts`: keep any stored Policy route-group switch with route-group ID `"discord"` or `"notification"` readable and shown, allowing unrelated Policy edits and closing the entire `"channel"` group until removed (and keeping `"channel"` closed when any combination of `"discord"`, `"notification"`, and `"channel"` switches is stored until all are removed), while refusing new or edited `"discord"` or `"notification"` switches.
- `packages/protocol/src/operations.ts`: remove `channel.discord.status`, `channel.discord.pair`, `notification.list`, `notification.send`, and `POST /api/channels/discord/interactions`.
- `scripts/operation-stability.json`, `release-notes/v0.2.0-breaking-list.txt`: mark `channel.discord.pair`, `channel.discord.status`, `notification.list`, and `notification.send` retired.
- `docs/core/module-map.md`: remove the retired `channels` (`channels/`, `notifications/`) module row.
- `docs/core/communication.md` (`A-COM-6`, `A-COM-8`, `A-COM-9`, `A-COM-10`) and `docs/core/identity.md` (`A-IDN-10`, `A-IDN-13`): update `enforced by:` citations from deleted Discord test files to the live Channel extension, Channel principal, and remote-MCP tests.

## Reasoning

Retiring Discord and notification delivery from Core in one clean deletion keeps the Core boundary platform-neutral before the v0.2.0 format freeze while preserving waiting requests, human-only decisions, and startability of older server configurations.
