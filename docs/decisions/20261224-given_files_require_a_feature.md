---
status: Accepted
id: given_files_require_a_feature
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222, 12-24 01:16Z: add the one entry openkit.turn-files.given.v1; the Turn has it exactly when it has fileInputsTurn; an export without such a Turn does not name it"
discussion: "Review of 36ac89426 by c5d9253c, finding A2"
supersedes: none
---

# A reader must know that a Turn can name the files of another Turn

## Question

The record of a Turn can name another Turn that keeps the bytes of its `fileInputs` ([the first decision](20261224-question_names_the_files_of_its_message.md)). A reader that ignores the unknown field looks for the bytes beside the wrong Turn. How does it learn that it must not?

## Options

- Nothing more: the field is additive. Rejected. It changes how a core field is read, and `A-EVO-17` then asks for a gate.
- Another version of the record. Rejected. Every other Turn would need it too, although nothing changes for them.
- A required feature on the Turns that have the field, and on an export that has such a Turn. Chosen.

## Criteria

Engineering Doctrine D-P4 and D-P15; `A-EVO-17` and `A-EVO-48` in Contract Evolution.

## Choice

- `openkit.turn-files.given.v1` is a registered required feature. A Turn requires it exactly when it has `fileInputsTurn`. A record with only one of both is damaged.
- A Workspace export requires it exactly when one of its Turns has `fileInputsTurn`.
- A reader that does not know the feature refuses the Turn or the export.

## Premises

1. The required features of a Turn and of an export were made for this, and releases before this one refuse a value that they do not know.

## Effects

- `packages/config-schema/src/schema-evolution.ts`: the entry `openkit.turn-files.given.v1`.
- `docs/core/contract-evolution.md`: the same entry in the table of required features.
- `apps/nanocore/src/storage/retained-work-metadata-v1.ts`: the allowed values of `requiredFeatures`, and the rule for both members.
- `docs/core/retained-format-register.json`: the family "Files of a message".

## Reasoning

Reading the wrong place for an original is worse than not reading it. The gate costs nothing for the Turns and exports that do not need it.
