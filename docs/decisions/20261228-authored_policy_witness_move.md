---
status: Accepted
id: authored_policy_witness_move
date: "2026-12-28"
level: L1
decider: SUPERVISOR
ruling: "SUP-ENFORCER-POINTER-MOVE-1228"
discussion: "line-m-integration-1228/test-lead-ledger-1228.md"
supersedes: none
---

# Move the Workspace Policy fail-closed witness to the stored Policy

## Question

Which test enforces that unknown content in a Workspace Policy never opens a restricted Thread, now that the Workspace Policy lives only in SQLite and no longer in an authored `workspace.jsonc`?

## Options

- Keep the contract case that edits `workspace.jsonc`. Rejected because the product no longer reads a Policy from that file, so the case can no longer reach the rule.
- Rewrite the case inside `apps/nanocore/src/contract/`. Rejected because a contract test may not touch storage, and the fault now lives in the stored Policy.
- Damage the selected stored Workspace Policy in a storage-owner contract suite and point both enforcer references at that case. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P11 and D-P13.

## Choice

`apps/nanocore/src/storage/damaged-policy-readers.contract.test.ts` case "never opens a restricted Thread when it %s" puts an unknown authority key and an unknown restriction kind into the selected Workspace Policy of a stopped copy. It proves that the restricted Thread cannot be read and is not listed, that the owner's other Workspace stays writable, and that the Thread stays closed after the original bytes return. The contract case "of a Workspace never opens a restricted Thread when it %s" is removed in the same change. The rule text, tier and checks of both anchors stay unchanged.

## Premises

1. The Workspace Policy is stored only as SQLite revisions with a selected head.
2. Contract tests reach storage only through public interfaces.

## Effects

- `docs/core/contract-evolution.md` A-EVO-88 names the new storage case in place of the removed Workspace case.
- `docs/core/fault-tolerance.md` A-FLT-62 names the new storage case in place of the removed Workspace case.

## Reasoning

An enforcer reference must point at a test that can still fail when the rule breaks. The fault that the old case simulated now lives in the stored Policy, so the witness moves to the storage owner and keeps every fact that the old case asserted.
