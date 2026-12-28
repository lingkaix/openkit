---
status: Accepted
id: check_channel_error_fields_against_the_protocol
date: "2026-12-27"
level: L1
decider: sprint-connect Channels owner with independent review under Q-7
ruling: "sprint-connect, manual identifier check on the dev join 75e429b49d"
discussion: "sprint-connect, operator manual identifier failure on the Channel program guide"
supersedes: none
---
# Check Channel error fields against the protocol

## Question

How can the manual check tell a field in a program error from an operation with a dotted name?

## Options

- List the five field names as exceptions. Rejected because the list would remain valid after the protocol removed a field.
- Ignore every name that starts with `data.`. Rejected because a spelling error or an unknown operation would pass.
- Check the fields in the program guide against the protocol and keep the operation check elsewhere. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13.

## Choice

The guide describes the members of the error object's `data` property. The check reads those names from `ChannelErrorSchema`, including names with capital letters. The program endpoint joined the existing list of non-operation routes.

## Premises

1. The protocol schema names each field without its containing object. Searching the product for the complete dotted name missed valid fields on both the branch and the dev join.
2. Core registers `POST /api/channels/program` independently of the App operation catalog.

## Effects

- `tests/operator-manual-identifiers.test.mjs`, `identifiers` and `missingIdentifiers`: only the Channel program guide uses the protocol for `data` members.
- `tests/operator-manual-identifiers.test.mjs`, `validateManualApiRoutes`: the exact program path is recognized. Negative controls cover misspelled fields, the same notation in another manual and a neighbouring path.

## Reasoning

Checking each name against its owner catches a misspelling even if an unrelated program uses the same spelling.
