---
status: Accepted
id: convergence_b5_login_residue
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-DELETE-FIRST-1210
ruling: SUP-D3R-VAULT-MERGE-1210 (F-4)
discussion: "D3R-VAULT independent review and merge dispositions"
supersedes: none
---
# Remove Unreachable Worker Login Supply and Activation

## Question

Does the Worker Login access exchange or native Thread activation have a live producer after B-5 refuses Login delivery?

## Options

- Keep the unused exchange and activation for Phase R. Rejected: no producer can create an authorized supply or request native activation.
- Remove the dead supply and activation code while keeping the current refusals and existing native owners. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P6 and D-P15; AGENTS.md Q-2 and S-2; ENG-DELETE-FIRST-1210.
- Existing authenticated refusals, physical cleanup, and retained Login facts do not change.

## Choice

Remove acquisition, backend access delivery, the discarded exchange state and the native Thread-activation command. Completion and observation without an admitted supply continue to refuse. Keep the native Login observation and removal operations, User quarantine, and Vault writer fence. Remove the unused Core-confirmed failure property from operation context.

## Premises

- The private handler refuses acquisition before calling the backend. No production call to the removed backend delivery or native activation remains. No session can create the exchange state; its cancellation and cleanup branches cannot run.
- The deleted command is transient. The retained Thread affinity and Vault receipt formats stay readable and unchanged.

## Effects

- `turn-executor-factory.ts` and `worker-governance-backend.ts`: remove `acquireHarnessLogin`, `deliverCredentialAccess` and their unreachable exchange state. Keep the existing dispatcher availability check and completion refusal.
- `vault-native-codecs.ts`, `vault-native.ts` and `control-store-worker-client.ts`: remove the `thread-login-activate` private kind, codec, and dispatch. The surviving native effect function retains only observation. Keep `thread-login-remove`.
- `operation-contract.ts`: remove `coreConfirmedLoginFailure`. Update the runtime and storage guides to match.
- `scripts/structure-baseline.json`: remove eight vanished bridge-unit entries for the exchange and removed native activation branch. No baseline or detector increase.
- `docs/core/convergence-inventory.json`: `control_threads` drops its retired `policy-bridge-entry.test.ts` S4P W4 witness, because Login activation is refused until its Phase R restore; `store-native-products.test.ts` remains its witness.

## Reasoning

Delete the unreachable parts instead of keeping a dormant producer or inferring permission from retained observations. This follows exactly the same caller-first deletion as the B-5 proof and borrow transport cuts.
