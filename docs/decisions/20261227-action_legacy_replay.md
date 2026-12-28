---
status: Accepted
id: action_legacy_replay
date: "2026-12-27"
level: L1
decider: LINE-M under the engineer's retained-format ruling
ruling: "ENG-FORMAT-GRANT-020-1224, independent review 26aebdc4 section 5 and LINE-Q b8943449"
discussion: "External Action receipt compatibility and recovery on the public retry route"
supersedes: none
---

# Distinguish historical MCP evidence from damaged receipts

## Question

How can a retry prove that an old write was the same request when the receipt alone lacks its definition and binding revision?

## Options

A parser case alone misses the comparison with the Gate. Discarding both pins on every receipt would make a damaged current write appear historical. Filling them from today's catalog could match a different effect.

## Criteria

Engineering Doctrine D-P4 and D-P13, A-PRT-103, A-PRT-106 and A-MED-17 apply.

## Choice

Exercise the existing public MCP call and approval with isolated local transport. Use current test rows in a stopped Workspace to reproduce the missing fields of a pre-R2 receipt and Gate, then compare it with incomplete current proof. Use the same public call after restart.

## Premises

1. The historical Gate held both input pins. A new decision digest and binding distinguish a newer Gate.
2. A successful result and its allowed omission are the only complete result representations.

## Effects

- NanoCore `storage/action-legacy-replay.test.ts` checks historical equality and changed input, lost pins on a newer receipt, missing result evidence and the outside contact count after restart. The production reader and retained format are unchanged.

## Reasoning

The existing approval, stored outcome and counted MCP exchange establish the result without a second contact. The fixture checks the affected stored fields and leaves release-pair testing separate.
