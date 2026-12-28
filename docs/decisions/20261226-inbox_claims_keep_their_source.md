---
status: Accepted
id: inbox_claims_keep_their_source
date: "2026-12-26"
level: L2
decider: Engineer for the pre-release format; sprint-connect owner and stored-format reviewer for the claim and its outcomes
ruling: "ENG-DROP-OLD-NOW-1226; sprint-connect, 2026-12-26, ruling on the original claim, the five-minute limit and the correction to point 3 of the stored-format reading"
discussion: "sprint-connect, review of the inbox worker at 5fd6eca993 and its idle reread at 6416513206"
supersedes: none
---
# Keep the original source of an inbox send

## Question

Which request can a program receive again when discovery has changed or the worker has restarted?

## Options

- Look up the latest request with the same identity. Rejected: this could release an old send against a restored Workspace or wait for unrelated Workspaces before deciding that a request is gone.
- Include the generation in the occurrence identity. Rejected: a restore could cause another send of the same request.
- Record the original source with the attempt, separately from the occurrence identity. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-COM-8, A-COM-43 and A-STO-123.

## Choice

The existing version 1 send claim records the Workspace, generation and internal request identity for an inbox notice only. Its occurrence digest covers the Workspace and request identity. There is no second reader for the unreleased draft. Compaction keeps the source with its claim.

The worker applies the existing distinction between a first refusal and a refused repeat. A first attempt that never left the worker is withheld. The next attempt waits one minute from the stored result even if discovery returns a fresh copy. A refused repeat becomes unknown immediately. An inconclusive repeat can keep the claim open for five minutes from its original time, then becomes unknown. Neither change needs a new result or timer field. The connection selects the next waiting Workspace independently of the order of refreshed items.

## Premises

1. A program can receive a send before the worker restarts or loses the response.
2. A restore can return the same request in another generation. A release needs the original generation even though a duplicate check does not.
3. An idle poll can rediscover an unchanged request as soon as the program receives an empty reply.

## Effects

- `packages/channels/src/records.ts`, `HistoryEntrySchema` and `occurrence`: two closed sending variants and the digest comparison for inbox claims.
- `packages/channels/src/sessions.ts`, `Sessions.claim`, and `packages/channels/src/outgoing.ts`, `Outgoing.attempt` and `available`: the original source, bounded wait and repeat outcome.
- `docs/core/retained-format-register.json`, `Channel sessions, inbound receipts and send outcomes`: readerBoundary and gapOrLimit.

## Reasoning

The existing claim and result are the facts that survive a restart. Using them for the release check and retry time preserves the evidence needed for a late report without a second queue or a copy of the notice text.
