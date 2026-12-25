---
status: Accepted
id: sandbox_network_endpoint_contract
date: "2026-12-26"
level: L1
decider: Track T6 primary (416e6323) and Track T1 primary (6fea68ab)
ruling: "Sandbox network endpoint contract: enforce public-only destinations at connection time while keeping retained configuration readable"
discussion: "Sandbox network endpoint contract review across Core configuration, NanoHost OpenShell policy rendering, and OpenShell 0.1.10 destination validation"
supersedes: none
---

# Enforce public-only Sandbox network destinations without breaking retained configuration

## Question

Sandbox network grants name exact external destinations under `docs/core/sandbox.md` (`A-SBX-5`, `A-SBX-7`). How should NanoCore and NanoHost enforce that Sandbox network endpoints reach public addresses only, including CGNAT, local host aliases, IPv4-mapped and NAT64 forms, and connection-time DNS resolution, while keeping previously readable stored Agent and Workspace configuration files parseable under `DA-1`?

## Options

- Narrow `WorkerSandboxNetworkGrantSchema` directly so stored Agent and Workspace configuration files with non-public host literals or aliases fail schema parsing. Rejected: stored Agent files fail to load (`agent.invalid_manifest`) and stored `workspace.jsonc` files are quarantined at startup, breaking retained configuration compatibility (`DA-1`).
- Enforce public-only validation only through OpenShell's `allowed_ips` list on each endpoint. Rejected: `allowed_ips` rejects `0.0.0.0/0` and consults Sandbox `/etc/hosts` before supervisor resolution, so resolution then does not use the supervisor's resolver.
- Keep `WorkerSandboxNetworkGrantSchema` compatible with previously readable stored files, enforce the stricter non-public host check (`isNonPublicWorkerSandboxNetworkHost`) on newly authored or changed grants at configuration write time and on every Turn's effective grants before any Host effect, render every OpenShell `NetworkEndpoint` in NanoHost with `advisor_proposed = true` (selecting `AddressAuthorization::DefaultPublicOnly`) and reject non-public literals and aliases in NanoHost as the final guard, and pin the relied-on OpenShell policy clauses in `apps/nanohost/openshell/network-endpoint-assumptions.json`. Chosen.

## Criteria

Product Vision and `docs/core/sandbox.md` (`A-SBX-5`, `A-SBX-7`); Engineering Doctrine `D-P4`, `D-P6`, `D-P11`, and `D-P15`; repository rules `DA-1`, `DA-4`, `Q-2`, `Q-5`, `S-1`, and `P-12`.

## Choice

- **Stored configuration (`DA-1`):** `WorkerSandboxNetworkGrantSchema` keeps its existing read-time check (`isPrivateWorkerSandboxNetworkHost`) so stored Agent manifests and `workspace.jsonc` files containing non-public hosts remain readable and their Agents and Workspaces stay listed.
- **Configuration writes:** `RuntimeConfigFileService` refuses newly created or edited Agent and Workspace network grants whose host fails `isNonPublicWorkerSandboxNetworkHost` (`invalid_sandbox_network_host`), while allowing edits to unrelated fields of a retained file whose pre-existing grant is unchanged.
- **Turn admission:** `workerSandboxPolicy` refuses any Turn that would activate a network grant failing `isNonPublicWorkerSandboxNetworkHost` (`409 worker-policy-unsupported`) before any Sandbox creation or Host effect, naming the grant ID and host.
- **NanoHost rendering and OpenShell enforcement:** `apps/nanohost/src/contract/openshell_policy.rs` rejects non-public IPv4/IPv6 literals (including CGNAT `100.64.0.0/10`, `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`, multicast/reserved, ULA, IPv4-mapped, IPv4-compatible, and NAT64) and local/gateway host aliases (`localhost`, `*.localhost`, `host.openshell.internal`, `host.containers.internal`, `host.docker.internal`, `metadata.google.internal`), and sets `advisor_proposed = true` on every rendered `NetworkEndpoint` (covering both Agent grants and provider profiles). `openshell_provider_policy.rs` fails closed if any effective endpoint omits `advisor_proposed = true` or names a non-public host.
- **Upgrade verification:** `apps/nanohost/openshell/network-endpoint-assumptions.json` and `tests/nanohost-transport-assumptions.test.mjs` bind the pinned OpenShell `sandbox-policy.rego` and `proxy/destination.rs` clauses to `apps/nanohost/openshell/release.json`, and `docs/cookbooks/openshell-upgrade.md` requires real-stock qualification to confirm public-only resolved-address enforcement on every OpenShell upgrade.
- **Operator reference:** `skills/openkit-ops/references/nanocore-data-root-config.en.md` documents beside Sandbox network grants that grants reach public addresses only, describes the proxy refusal (HTTP 403 with `ssrf_denied`), and states how to resolve a stored grant that names a non-public host.

## Premises

1. Worker <-> Core and model traffic uses NanoHost's authenticated `OpenSandboxBridge` (`ForwardTcp`), not OpenShell `network_policies`; no rendered Sandbox endpoint intentionally targets an internal address.
2. NanoHost never invokes OpenShell policy-merge RPCs; the sole post-create policy composition is `attach_sandbox_provider`, whose endpoints also render through `render_sandbox_policy` with `advisor_proposed = true` and are verified fail-closed via `get_sandbox_config` and `verify_effective_policy`.
3. `proxy_connect_by_hostname` is unset across OpenKit, so OpenShell dials validated `SocketAddr` values directly after supervisor DNS resolution.

## Effects

- `packages/config-schema/src/agent-environment.ts` and `packages/config-schema/src/agent-environment.test.ts`: retain read-time `isPrivateWorkerSandboxNetworkHost` in `WorkerSandboxNetworkGrantSchema` and export `isNonPublicWorkerSandboxNetworkHost`.
- `apps/nanocore/src/runtime/worker-sandbox-policy.ts`, `apps/nanocore/src/config/runtime-config-files.ts`, and `apps/nanocore/src/contract/sandbox-network-endpoint-contract.test.ts`: enforce public-only hosts at Turn admission and new/edited config writes while keeping stored files readable and editable on unrelated fields.
- `apps/nanohost/src/contract/openshell_policy.rs`, `apps/nanohost/src/contract/openshell_provider_policy.rs`, and `apps/nanohost/src/openshell_provider_tests.rs`: enforce `advisor_proposed = true` and refuse non-public host literals and aliases on every rendered endpoint.
- `apps/nanohost/openshell/network-endpoint-assumptions.json`, `apps/nanohost/openshell/git-objects/`, `apps/nanohost/openshell/README.md`, `tests/nanohost-transport-assumptions.test.mjs`, and `docs/cookbooks/openshell-upgrade.md`: pin and test OpenShell's `advisor_proposed -> DefaultPublicOnly` clauses across upgrades.
- `skills/openkit-ops/references/nanocore-data-root-config.en.md` and `skills/openkit-ops/scripts/openkit`: document the public-only Sandbox network grant contract and refresh the operator CLI bundle.

## Reasoning

Separating read-time parsing from write-time and Turn-time enforcement satisfies `DA-1` and keeps one public-only rule for every endpoint. Unconditionally marking every rendered OpenShell endpoint `advisor_proposed = true` routes all connections through OpenShell's supervisor-resolved `DefaultPublicOnly` destination validator with zero control-route exceptions, while the pinned source assumption test ensures an OpenShell upgrade cannot silently drop that semantics.
