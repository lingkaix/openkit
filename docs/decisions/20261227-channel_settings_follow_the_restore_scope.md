---
status: Accepted
id: channel_settings_follow_the_restore_scope
date: "2026-12-27"
level: L2
decider: engineer
ruling: "ENG-RESTORE-ACCESS-CHANNELS-1227, replacing ENG-RESTORE-REFUSAL-SCOPE-1227 for deployment restores"
discussion: "sprint-connect, Channel access after restoring a deployment or one Workspace"
supersedes: "backup_access_keeps_channel_refusals and the deployment refusal part of channels_are_clients_of_core"
---
# Channel settings follow the scope of the restore

## Question

Does a refusal made after the backup still apply when the operator restores the whole deployment?

## Options

- Keep every readable later refusal, including on a deployment restore. Rejected because the reset removes the connections that the refusal protected against.
- Use the backup setting for both kinds of restore. Rejected because restoring one Workspace leaves existing connections in place.
- Use the backup setting after a deployment reset and keep later refusals when restoring one Workspace. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15; A-STO-123 and A-COM-40.

## Choice

The earlier ruling, ENG-RESTORE-REFUSAL-SCOPE-1227: "If the operator explicitly authorizes use of backup access for state that cannot be read, the backup setting applies ONLY to the Workspaces whose present refusal cannot be read for that reason; a readable refusal always stays."

The replacement ruling, ENG-RESTORE-ACCESS-CHANNELS-1227: "after a restore of the WHOLE deployment the backup's setting for Channels counts; a later refusal need not survive, because every connection is reset and opens again only when a person confirms it. After a restore of ONE Workspace the later refusal stays, as built."

## Premises

1. A deployment backup excludes the Channel extension's state. A restored Token alone cannot reactivate a Channel.
2. A Workspace backup does not own the connections. A refusal can be present in the settings or in a request that has not completed.

## Effects

- `docs/core/storage.md`, A-STO-124: the rule for one Workspace and the setting used after the deployment reset.
- `apps/nanocore/src/contract/a-person-manages-their-channels.test.ts`, the deployment restore cases: an allowing backup, a later refusal, rejection of old sessions in both directions and delivery only after a new confirmation.
- `apps/nanocore/src/contract/a-whole-restore-uses-the-copied-channel-settings.test.ts`, all four cases: copied settings after later changes, acceptance for unreadable owners and the no-replacement control. These replace the cases in `a-whole-restore-keeps-refused-channels.test.ts`.
- `apps/nanocore/src/storage/restore-keeps-endings.test.ts`, the settings entry: the deployment uses the backup setting rather than carrying over later refusals.

## Reasoning

Only a restore that leaves the existing Channels connected could let an old connection act again by replacing the refusal with an earlier permission.
