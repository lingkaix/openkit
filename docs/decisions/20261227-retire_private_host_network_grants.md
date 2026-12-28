---
status: Accepted
id: retire_private_host_network_grants
date: "2026-12-27"
level: L1
decider: Line M owner under engineer ruling ENG-DROP-OLD-NOW-1226
ruling: "ENG-DROP-OLD-NOW-1226 (drop-retired-settings-1226)"
discussion: "RC9 Wave 1 M3 retirement of read-time private/non-public host network grant allowance"
supersedes: 20261226-sandbox_network_endpoint_contract
---

# Refuse private and non-public Sandbox network grant hosts on read and write

## Question

Before v0.2.0 ships, should `WorkerSandboxNetworkGrantSchema` keep the narrower `isPrivateWorkerSandboxNetworkHost` check on read so stored non-public network grants (CGNAT, NAT64, internal host aliases) remain readable without effect?

## Options

- Keep `isPrivateWorkerSandboxNetworkHost` in `WorkerSandboxNetworkGrantSchema` and only enforce `isNonPublicWorkerSandboxNetworkHost` on writes and Turn admission. Rejected under `ENG-DROP-OLD-NOW-1226` (`drop-retired-settings-1226`): no production v0.2.0 deployment holds retained private-host grants, and keeping a second narrower host classifier duplicates destination validation.
- Enforce `isNonPublicWorkerSandboxNetworkHost` directly inside `WorkerSandboxNetworkGrantSchema` and delete `isPrivateWorkerSandboxNetworkHost`, refusing all private and non-public hosts on both read and write. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, and `D-P15`; repository rules `DA-1`, `DA-4`, `Q-2`, `S-1`, and `P-12`; [Sandbox](../core/sandbox.md) (`A-SBX-5`, `A-SBX-7`).

## Choice

- Replace `isPrivateWorkerSandboxNetworkHost` with `isNonPublicWorkerSandboxNetworkHost` in `WorkerSandboxNetworkGrantSchema` (`packages/config-schema/src/agent-environment.ts`) and delete `isPrivateWorkerSandboxNetworkHost`.
- Preserve write-time, Turn-admission, and NanoHost OpenShell `DefaultPublicOnly` guards from `20261226-sandbox_network_endpoint_contract.md` as defense in depth.

## Premises

1. Pre-v0.2.0 installations carry no supported private or non-public Sandbox network grants (`ENG-DROP-OLD-NOW-1226`).
2. `packages/config-schema/src/agent-environment.test.ts` remains held by Line Q during RC8c; its retired read-allowance assertion (`retained WorkerSandboxNetworkGrantSchema keeps previously readable host %s parseable (DA-1)`) will be retired after Line Q releases that file.

## Effects

- `packages/config-schema/src/agent-environment.ts`: delete `isPrivateWorkerSandboxNetworkHost` and enforce `isNonPublicWorkerSandboxNetworkHost` in `WorkerSandboxNetworkGrantSchema`.
- `packages/config-schema/src/sandbox-network-public-only.test.ts`: prove `WorkerSandboxNetworkGrantSchema` refuses all private and non-public hosts on read and write while admitting public hosts.

## Reasoning

Using one public-only classifier (`isNonPublicWorkerSandboxNetworkHost`) at schema parse time eliminates the second host validator and prevents non-public network grants from entering configuration on read or write.
