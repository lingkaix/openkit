---
status: Accepted
id: turn_observation_timestamp
date: "2026-12-30"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "Sprint 9 D16, D35 and D122. LINE-M 77d5c108 approved a 64-byte limit on arrival."
discussion: "Sprint 9 format review, December 29, incoming observation timestamps and the open-call allowance"
supersedes: "turn_observation_exact_room (terminal envelope allowance only)"
---

# Limit a new observation’s timestamp before reserving content

## Question

How much room may a timestamp take when every part of announced content repeats it?

## Options

- Size a hypothetical final observation. Its identifiers change the answer even though Core records omissions on the Turn.
- Limit the stored timestamp schema. That would also reject history that Core already accepted.
- Limit the incoming timestamp before accounting for any parts. This preserves the stored prefix.

## Criteria

Engineering Doctrine D-P6 and D-P15. Admission must bound repeated metadata and preserve the recorded evidence.

## Choice

Core accepts up to 64 UTF-8 bytes for the timestamp of a new observation. A longer timestamp closes collection before Core reserves parts or writes a row. The Turn reports the first omission with the existing `unresolved-call-bytes` reason.

## Premises

- A-1. A timestamp with millisecond precision fits in 64 bytes. A valid fractional second can have many more digits.
- A-2. [The Turn records the cutoff](20261223-turn_observation_cutoff.md) and work continues.

## Effects

Only the 4,096-byte terminal envelope allowance in [Turn accounting](20261223-turn_observation_exact_room.md) and the corresponding projection in Turn Collection Cutoff are superseded. The 61,440-byte allowance for unanswered calls remains independent. `TURN_OBSERVATION_LIMITS` in `history/turn-observation-account.ts` owns both bounds. `history/turn-observation-writes.ts` applies the timestamp bound only on intake. Replays, stored rows and previously promised parts retain their existing rules.

## Reasoning

The writer can bound the actual value repeated in each part before computing the size of those parts. Its decision then depends only on the timestamp and preserves a timestamp that fits exactly.
