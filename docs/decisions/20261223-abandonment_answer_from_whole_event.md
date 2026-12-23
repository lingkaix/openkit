---
status: Accepted
id: abandonment_answer_from_whole_event
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; review2-bk-opus-d3db3aae3 A1"
discussion: "CLEAN-BASE-1222, the end of work that a lost Worker left behind"
supersedes: none
---

# Only a whole abandonment event answers a repeat

## Question

The Audit event of an abandonment answers every repeat of the request, because the live rows go on. What does Core do when that event is incomplete or contradicts itself?

## Options

- Read only the three members that the answer needs, and ignore the rest. Rejected. Core would confirm a decision whose proof is gone, or an answer that differs from what the event says was held.
- Compare the event with the live rows. Rejected. They change after the decision, and then a correct event would look wrong.
- Check the event against itself and refuse when it does not agree. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-PRT-105, A-PRT-106 and A-FLT-80.

## Choice

- Core parses the full record of the event. The digest of the request has to agree with the actor, the revision and the scopes of the event. Each scope names the end of its writer that belongs to it. The remaining scopes have to equal the claims that the event says were held.
- When one of these fails, every repeat gets `recovery_required`, with a live receipt and after the receipt expired.

## Premises

- The event is written once, in the transaction of the decision, and nothing changes it later.

## Effects

- [Retained format register](../core/retained-format-register.json), family Attempt abandonment decisions: the reader needs the full record. A prerelease event without proof does not answer a repeat. The stored form does not change. This adds to [the record about the proof](20261223-attempt_abandonment_proof.md).

## Reasoning

A repeat promises the first decision. An event that lost a part of its own evidence cannot show what that decision was, so the honest answer is that somebody has to look at it.
