---
status: Accepted
id: convergence_d3r_dead_preparation_release
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR), under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, D3R-EXEC line A
supersedes: none
discussion: "Convergence Phase D remaining execution deletion brief"
---
# Remove the Uncalled Closed Preparation Release Reader

## Question

Does the closed preparation release reader still serve a production caller after D3 removes restart continuation?

## Options

- Keep the unused reader until the recovery redesign. Rejected: no production input reaches it.
- Delete the reader and keep the called release owners, retained records and other readers. Chosen.

## Criteria

- Engineering Doctrine D-P6 and D-P8: leave the called owner and remove unused branches.
- ENG-DELETE-FIRST-1210: remove dead mechanisms before the rebuild.
- AGENTS.md DA-1 and DA-2: retained records stay readable.

## Choice

Remove `hasClosedNanoHostPreparationRelease` from the Core journal owner. Keep `inspectCoreNanoHostRecoveryRelease` and the independent retained release readers. No persisted shape, codec or row changes.

## Premises

- D3R-EXEC-P1: the whole-tree reference search finds only the declaration and two derived baseline entries for the removed symbol.

## Effects

- `scripts/structure-baseline.json`: drop the two vanished D1 entries for the unused reader and its callback. No baseline increase.

## Reasoning

The reader serves no effect or audit decision. Its removal cannot substitute for proving an existing release.
