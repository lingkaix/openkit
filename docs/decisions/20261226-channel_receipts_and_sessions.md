---
status: Accepted
id: channel_receipts_and_sessions
date: "2026-12-26"
level: L2
decider: Engineer for retained Channel records; supervisor for session compaction and connection configuration
ruling: "Channel design, tenth version, sections 5 and 10; SUP-CHANNEL-COMPACT-KEEP-1225 and SUP-CHANNEL-CONN-SIGNED-IN-1225"
discussion: "Channel design, sections 5, 12, 13 and 14; Channel build review of the retention cases, 2026-12-25"
supersedes: none
---
# Keep the facts needed to recognize late Channel results

## Question

Which facts must the extension keep when a connection outlives a restart, a change of destination or the ordinary delivery history?

## Options

- Rely only on command receipts in Core. Rejected. They are scoped to an actor and destination and can roll back with a Workspace restore.
- Keep a transcript or all delivery steps forever. Rejected. Identifying an attempt does not require its text, and an unconfirmed sender could grow the history indefinitely.
- Keep the configuration and a separate append-only history, replacing the history with its retained facts during compaction. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6 and D-P15; A-COM-6, A-COM-8, A-COM-43, A-STO-123 and A-EVO-49.

## Choice

The extension pairs its two files by a common set identity. Configuration identifies where work may go. A receipt identifies the original occurrence separately from its content and decision. Compaction keeps the current session's highest allocated number and each closed release above its last reported number that can still receive a report, until a later report passes it or the session ends. Existing claims and results carry those facts.

Adding or changing a connection decides who may read later messages. It requires a signed-in person in all scopes: an administrator for the Server, a member with configuration permission for a Workspace, or the owner for a personal connection. This replaces the proposed setup script exception in section 14, line 919. Removing a connection narrows access, and retrying does not change it.

## Premises

1. A response can reach the program even if a later release check refuses to repeat it. Its result can arrive after a long silence.
2. The last status report, last reported send and highest allocated number can all differ. Reusing a number can apply an old report to another message.
3. A local process is gone from the new server's control after restart. An external program can continue the same session.

## Effects

- `packages/channels/src/records.ts`, `ConfigurationSchema`, `ConnectionSchema`, `ChannelSchema`, `HistoryHeaderSchema` and `HistoryEntrySchema`: the configuration and receipt families of the Channel extension.
- `packages/channels/src/history.ts`, `History.retained`, and `packages/channels/src/sessions.ts`, `Sessions.initialize`, `Sessions.status`, `Sessions.poll` and `Sessions.claim`: session identity, repeat rules and retained send evidence.
- `packages/channels/src/files.ts`, `ChannelFiles`: a failed write acknowledgement blocks later use of that copy. An unsupported version grants no authority to rewrite it.

## Reasoning

The Storage package already owns durable replacement. A synchronized append records a claim before its effect, without rewriting every previous message. Keeping a claim and the result comparison evidence permits a late truthful report without granting permission for a second send. A compact receipt for completed work still detects a changed message even when no answer is waiting.
