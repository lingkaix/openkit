---
status: Accepted
id: host_epoch_exclusion
date: "2026-12-28"
level: L2
decider: Engineer
ruling: "SUP-AVLT10-EPOCH-EXCLUSION-1228 (aa4b937e), applying SUP-VAULT-RESTORE-M3-1225"
discussion: "Whole deployment restore and the Host readiness ruling of 28 December 2026, decision log 8414"
supersedes: none
---

# Distinguish an excluded Host Epoch from proof that a Worker ended

## Question

What can Core conclude when a Host reconnects after a whole deployment restore?

## Options

- Accept the old Epoch. Rejected because the restored deployment has excluded that Epoch.
- Treat a refusal as proof of a stop. Rejected because rejecting a connection says nothing about a running Worker.
- Refuse the excluded Epoch and verify the replacement before using it as evidence.

## Criteria

Engineering Doctrine D-P8 and D-P15, and the Vault holder guarantee in A-VLT-10.

## Choice

The engineer chose the third option. A verified new empty Epoch on the same receipt store can account for earlier Workers. Other evidence of a stop remains valid.

## Premises

1. Whole deployment restore records excluded Host Epochs in Core. Readiness checks that history.
2. A Host process can restart with a fresh Epoch and retain its receipt store.
3. A different store cannot account for Workers on the original store.

## Effects

- `docs/core/vault.md` clarifies A-VLT-10 and names the restore case that exercises the exclusion.
- `docs/core/retained-format-register.json` identifies the active readiness check for Vault epochs excluded after restore.
- `apps/nanocore/src/storage/shared-sandbox-runtime.contract.test.ts` checks refusal of the excluded Epoch before automatic settlement of a restored Draining Sandbox and completion of new work.

## Reasoning

Core can refuse a connection without observing any physical change. Keeping the receipt store fixed ties the verified empty Epoch to the Workers whose end Core reports.
