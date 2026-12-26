---
status: Accepted
id: drop_retired_discord_and_notification_tables
date: "2026-12-26"
level: L2
decider: Format committee (QUALITY-LEAD format seat and GPT review of REVIEW-ACCESS-CONNECT-KNOWLEDGE) under ENG-FORMAT-GRANT-020-1224
ruling: "ENG-FORMAT-GRANT-020-1224; 20261226-channels_are_clients_of_core; QUALITY-LEAD format seat YES and REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review for sprint-connect landing 4"
discussion: "Channel design, tenth version, sections 5 and 8; sprint-connect.md section 6 landing 4"
supersedes: none
---
# Drop retired Discord and notification tables from Core SQLite

## Question

After deleting Core's Discord adapter and notification delivery modules, how should existing Core SQLite installations drop the five retired tables and `channel.inbound` receipt rows without losing surviving receipts, requests, decisions, Tokens, or Audit?

## Options

- Leave the five retired tables and `channel.inbound` index in `core.sqlite`. Rejected: the pre-freeze cut must leave no Discord-specific tables or constraints in Core.
- Add a numbered Core migration (`0001_drop_discord_and_notifications.sql`) that drops the five tables, deletes `channel.inbound` rows, rebuilds `idempotency_requests` without `channel.inbound` in its `CHECK` constraint or partial index while copying all surviving rows and `command_receipts_pending_target_idx`, and retires the two register entries in `docs/core/retained-format-register.json`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5 and D-P6; `AGENTS.md` DA-1, DA-2 and P-12.

## Choice

Add `apps/nanocore/drizzle/core/0001_drop_discord_and_notifications.sql` to the Core Drizzle journal (provisional migration number reconciled at landing), remove the retired "Notification attention and delivery attempts" and "Discord bindings, pairing, disclosures and inbound receipts" entries from `docs/core/retained-format-register.json`, remove `channel.inbound` from the "Core command receipts" reader boundary, and update the Core journal range in `Native migration journals`.

## Premises

1. Pending requests, decisions, Tokens, and historical Audit live in surviving tables and are copied or untouched by this migration.
2. No surviving Core code writes or reads `channel.inbound` receipts; the Channel extension keeps inbound receipts in its own private file.

## Effects

- `apps/nanocore/drizzle/core/0001_drop_discord_and_notifications.sql`, `apps/nanocore/drizzle/core/meta/_journal.json`: drop `notification_delivery_attempts`, `notification_attention`, `channel_disclosures`, `channel_pairing_challenges`, and `channel_account_bindings`, delete `channel.inbound` rows, and rebuild `idempotency_requests` without `channel.inbound`.
- `docs/core/retained-format-register.json`: delete the retired notification and Discord families, update "Core command receipts" readerBoundary, and record the new Core journal tag in "Native migration journals".

## Reasoning

A single forward SQLite migration removes all Discord-specific DDL before the v0.2.0 format freeze while carrying forward all surviving Core receipts, requests, decisions, and Audit rows intact.
