---
status: Accepted
id: channel_binding_digest_is_retained
date: "2026-12-26"
level: L1
decider: sprint-connect owner and stored-format reviewer
ruling: "Stored-format reading of 7d4a050405, items 1 and 2, 2026-12-26"
discussion: "sprint-connect, review of the Channel Token and its confirmed ends"
supersedes: none
---
# Verify the existing Channel binding across releases

## Question

How can an upgrade check the same confirmed ends as the issuer without granting authority to new ends?

## Options

- Compute both sides with the current issuer. Rejected: changing the issuer and reader together would hide a change to stored identity.
- Register the current selection of fields and compare both kinds of inside end to independent literal digests. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P13 and D-P15; A-IDN-13 and A-IDN-32.

## Choice

The register describes the existing version 1 digest, its limits on additive changes and the refusal by an unaware reader. Existing storage and session fixtures replace the missing-reader notes.

## Premises

1. A Token issued before an upgrade still identifies its confirmed ends after the upgrade.
2. Both kinds of Channel use the same binding but include different inside values.

## Effects

- `docs/core/retained-format-register.json`: `Core identity, authentication and membership` readerBoundary, fixtureSources and gapOrLimit; `Channel connections and bindings` readerBoundary, fixtureSources and gapOrLimit; `Channel sessions, inbound receipts and send outcomes` fixtureSources and gapOrLimit.
- `apps/nanocore/src/composition/channel-principal.test.ts`: literal version 1 `principal_ref_json.channel.ends` examples.

## Reasoning

The version 1 writer and the bytes already stored do not change. Independent examples detect a future mismatch without depending on a live connection.
