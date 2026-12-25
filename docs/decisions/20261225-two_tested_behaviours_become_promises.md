---
status: Accepted
id: two_tested_behaviours_become_promises
date: "2026-12-25"
level: L2
decider: SUPERVISOR, as the design channel of the engineer
ruling: "SUP-DOCS-CORE-ITEMS-1225, items 6 and 7: shorten A-PRT-115 and A-PRT-116 to the promise; add both behaviours as promises with the tests that observe them"
discussion: "Comparison of the contract tests with the Core promises in the documentation truth sprint"
supersedes: none
---
# Requests for a secret and daily backups are Core promises

## Question

Contract tests prove two behaviours that no Core document states: a person or a Worker asks for the use of a secret and an authorized person decides, and every active Workspace gets a daily backup. Two other promises describe mechanism instead of an obligation. What does Core state?

## Options

- Leave the behaviours to the tests. Rejected. A design that does not see the code would lose them, and a deleted test would delete the rule.
- State them in a module guide. Rejected. A guide is never the only home of a promise.
- Add two numbered promises and shorten the two that describe mechanism. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P7 and D-P15; the Keep Test of `docs/core/README.md`; the Guarantee Tiers of `docs/core/doctrine.md`.

## Choice

A-VLT-29 states who may ask for a stored secret, who decides, and what an approval gives. A Worker asks only for what its package names or for the Login of the person it works for. It has tier 1, because it is a rule about authority and secrets.

A-STO-121 states the daily backup. It has tier 2, because it protects against a damaged file on the disk. The durability of accepted content in the running deployment is a separate promise of tier 1 (A-STO-61). The number seven is part of the promise, because it says how far a person can go back.

A-PRT-115 and A-PRT-116 keep what identifies a preparation of a Worker environment, what is checked again, that Core must ask again for a missing image while the preparation is unfinished, and what the reference to the credential is for. The formula of the object ID, the shape of the receipt field and its expiry step belong to the code. Their tiers stay.

## Premises

1. The named cases observe the promises through the public operations of a running Core.
2. A daily backup is made only of an active Workspace, and not while work runs in it.

## Effects

- `docs/core/vault.md`: A-VLT-29 is new.
- `docs/core/storage.md`: A-STO-121 is new.
- `docs/core/protocol.md`: A-PRT-115 and A-PRT-116 are shorter.

## Reasoning

People rely on both behaviours, and their loss would cost a secret or a day of work. A test alone does not say that the behaviour is owed.
