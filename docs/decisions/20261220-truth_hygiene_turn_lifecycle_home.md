---
status: Accepted
id: truth_hygiene_turn_lifecycle_home
date: "2026-12-20"
level: L1
decider: SUPERVISOR
ruling: SUP-TRUTH-R1-FIX-1220
discussion: "TRUTH-HYGIENE-1220 R1 fix for duplicate-turn-lifecycle (A2)"
supersedes: none
---

# Keep One Normative Home for Turn Admission Refusal and Terminal No-Reopen Rules

## Question

Where should the normative Turn rules for missing-dependency refusal, stale/replayed/conflicting command refusal, and the no-reopen rule for terminal Turns live so they are not duplicated across Core documents?

## Options

- Keep the normative rules in `docs/core/core-concepts.md#turn` and remove them from `docs/core/protocol.md#turn-semantics`. Rejected: `docs/core/protocol.md:86-87` holds the formal Core anchors `A-PRT-32` and `A-PRT-33`, which are L2 anchors and must remain intact.
- Keep both copies and leave `duplicate-turn-lifecycle` open. Rejected: `docs/core/core-concepts.md:101` is descriptive concept prose with no anchor ID, so delegating those duties to `docs/core/protocol.md#turn-semantics` resolves the overlap cleanly without touching any anchor.
- Keep the normative rules in `docs/core/protocol.md#turn-semantics` (`A-PRT-32` and `A-PRT-33`) unchanged and have `docs/core/core-concepts.md#turn` link to `protocol.md#turn-semantics` for those duties. Chosen.

## Criteria

Engineering Doctrine D-P6 (one home per truth) and H-1/P-5 (no anchor modification in an L1 hygiene unit).

## Choice

Leave `docs/core/protocol.md:86-87` (`A-PRT-32` and `A-PRT-33`) unchanged as the sole normative home for missing-dependency refusal, stale/replayed/conflicting command refusal, and the terminal no-reopen rule (including retry and recovery), and update `docs/core/core-concepts.md:101` to point to `protocol.md#turn-semantics` for those rules while preserving Turn meaning, single-flight cardinality, and redo/refinement semantics.

## Premises

A-1. `docs/core/protocol.md:86-87` defines `A-PRT-32` and `A-PRT-33`; `docs/core/core-concepts.md:101` defines no anchor ID.

A-2. Protocol's distinct restart, publication, and field-limited display-refresh rules remain untouched in `docs/core/protocol.md#turn-semantics`.

## Effects

- [Core Concepts — Turn](../core/core-concepts.md#turn) delegates Turn admission and dependency refusal, stale/replayed/conflicting command refusal, and the terminal Turn no-reopen rule (including retry and recovery) to [Protocol — Turn Semantics](../core/protocol.md#turn-semantics).

## Reasoning

Keeping `A-PRT-32` and `A-PRT-33` intact in `docs/core/protocol.md` and replacing the duplicated sentences in `docs/core/core-concepts.md` with a link establishes one editable home for those Turn rules without changing any Core anchor or protocol meaning.
