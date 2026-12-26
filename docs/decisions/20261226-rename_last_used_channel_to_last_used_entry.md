---
status: Accepted
id: rename_last_used_channel_to_last_used_entry
date: "2026-12-26"
level: L2
decider: Engineer (Channel design question 9) and Format committee (QUALITY-LEAD format seat and GPT review of REVIEW-ACCESS-CONNECT-KNOWLEDGE) under ENG-FORMAT-GRANT-020-1224
ruling: "ENG-FORMAT-GRANT-020-1224; 20261226-channels_are_clients_of_core; Channel design section 10 answer 9 of 2026-12-25; QUALITY-LEAD format seat YES and REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review"
discussion: "Channel design, tenth version, sections 4, 8 and 10 answer 9"
supersedes: none
---
# Rename last_used_channel to last_used_entry

## Question

Now that "Channel" exclusively names an outside conversation pipe, should the stored Token last-used column and its public API field rename from `last_used_channel` / `lastUsedChannel` to `last_used_entry` / `lastUsedEntry` before the v0.2.0 format freeze?

## Options

- Keep `last_used_channel` and `lastUsedChannel` on Access Tokens and NanoHost Transport Tokens. Rejected: Engineer answer 9 reserves "Channel" for Channels and requires renaming the stored column to `last_used_entry` before the format freeze.
- Rename the column via numbered forward migrations in both the Core and NanoHost Drizzle journals, update the public App API field to `lastUsedEntry`, and record the settled operation digest transitions in `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P12; `AGENTS.md` T-5, DA-1 and P-12.

## Choice

Add `apps/nanocore/drizzle/core/0002_rename_last_used_entry.sql` (`openkit_access_tokens.last_used_channel` to `last_used_entry`) and `apps/nanocore/drizzle/extensions/nanohost/0004_rename_last_used_entry.sql` (`nanohost_transport_tokens.last_used_channel` to `last_used_entry`), rename the TypeScript/Zod/Python/OpenAPI/CLI field from `lastUsedChannel` to `lastUsedEntry`, update `docs/core/retained-format-register.json`, and update the four settled operation digests (`bootstrap.consume`, `nanohost.enroll`, `token.create`, `token.rotate`) in `scripts/operation-stability.json` with matching draft breaking-list entries.

## Premises

1. SQLite `ALTER TABLE ... RENAME COLUMN` preserves existing non-null values in place without rebuilding the Token tables.
2. Pre-v0.2.0 settled operation schema transitions are governed by `release-notes/v0.2.0-breaking-list.txt` and `scripts/validate-operation-stability.mjs`.

## Effects

- `apps/nanocore/drizzle/core/0002_rename_last_used_entry.sql`, `apps/nanocore/drizzle/core/meta/_journal.json`: rename `openkit_access_tokens.last_used_channel` to `last_used_entry`.
- `apps/nanocore/drizzle/extensions/nanohost/0004_rename_last_used_entry.sql`, `apps/nanocore/drizzle/extensions/nanohost/meta/_journal.json`: rename `nanohost_transport_tokens.last_used_channel` to `last_used_entry`.
- `docs/core/retained-format-register.json`: record `0002_rename_last_used_entry` on Core and `0004_rename_last_used_entry` on NanoHost in `Native migration journals`.
- `scripts/operation-stability.json`, `release-notes/v0.2.0-breaking-list.txt`: update settled digests for `bootstrap.consume`, `nanohost.enroll`, `token.create`, and `token.rotate` for `lastUsedChannel` -> `lastUsedEntry`.

## Reasoning

Renaming both journals and the public API field before the v0.2.0 freeze gives "Channel" and "entry" one consistent meaning across stored columns and first-party contracts.
