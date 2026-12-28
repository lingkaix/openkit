---
status: Accepted
id: channel_receipts_identify_the_original_sender
date: "2026-12-27"
level: L2
decider: Delegated format reviewer for sprint-connect
ruling: "ENG-FORMAT-GRANT-020-1224, original desktop sender and fixture review b909c479 on 2026-12-27"
discussion: "sprint-connect, original actor after replacement and closure"
supersedes: none
---
# Keep the original desktop sender on the receipt

## Question

Which person and agent sent a message after the pair changed or closed?

## Options

- Keep only the position of the sender. Rejected because the next binding can have another person in that position.
- Retain obsolete configurations as a lookup table. Rejected because that is a second owner for the same attribution.
- Record the responsible local User and grant on the existing acceptance. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-COM-6, A-COM-8 and A-COM-18.

## Choice

The desktop `waiting` receipt includes `senderUser` and `senderGrant`. Both identify the confirmed sending end. Neither grants access. They are local identifiers, not credentials, external account names or message text. Neither changes occurrence identity or the binding digest. No previous desktop representation was released.

## Premises

1. One person can have two agents.
2. An opaque occurrence digest cannot recover the responsible person or grant.
3. A page can contain multiple messages and survive an interrupted acknowledgment.

## Effects

- `packages/channels/src/records.ts`, `packages/channels/src/desktop.ts` and `docs/core/retained-format-register.json`: desktop acceptance in `HistoryEntrySchema`, `message-accept`, `message-check` and the Channel history reader boundary.
- `packages/channels/src/files.ts` and `packages/channels/src/history.ts`: established file sets are not new on disappearance. `History.retained()` preserves claims before settlement and preserves the two sender references.
- `packages/channels/src/desktop.test.ts`: original attribution, interrupted acknowledgment, exact repair and refusal after live file loss.

## Reasoning

The existing receipt survives closure and compaction. Removing the User loses accountability after a grant disappears. Removing the grant makes two agents of the same person indistinguishable. A compacted page must replay under the same ordering constraints as the original page.
