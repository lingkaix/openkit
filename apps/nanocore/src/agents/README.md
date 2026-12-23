# Agents

This directory owns authored agent definitions and the resolution path from configuration to an executable, inspectable agent setup.

## Boundaries

- The shipped Pi manifest has no static readiness blocker. Task selection still requires current Gateway supply, and Worker preparation retains its activation checks; an operator-authored disabled status still blocks launch.
- Keep manifest shape, selection, readiness, setup resolution, transport selection, resolved setup evidence, catalog projection, and catalog routes here.
- Workspace-visible Agent catalog entries are a live read of current `runtimeConfig().agentManifests`. Missing authored role is `kind: null`. Missing authored readiness stays `health.unknown` with `checkedAt: null` and does not hide supply. Launch `computeReadiness` defaults stay launch-only.
- Reusable conversation targets separately use Workspace Agent bindings or the Workspace default. An eligible unpinned Agent remains selectable by an exact Task request. A pin grants no readiness or authority; the supported configuration path is in the [operator guide](../../../../skills/openkit-ops/references/nanocore-operations.en.md#pin-a-reusable-worker-in-a-workspace) and the [conversation target owner](legacy:docs/specs/20260831-unified_conversation_composer.md#workspace-pin-prerequisite).
- Setup composition uses the existing Gateway planner to check current supply. With `routing.autoFailover: false`, only the primary can establish readiness; enabled failover permits an available backup. Retained configured logical IDs without eligible supply cannot enter a new executable setup or an `all` expansion.
- Live callers supply `subscriptionAccounts` and `providerCredentialConfigured` through `AgentSetupResolverDependencies`. Setup delegates those checks to the existing Gateway resolver on each resolution; missing supply blocks dependent models, and later restoration or revocation changes only later setups. Omitting the hooks retains configuration-only resolution for boot and tests.
- Setup resolution requires declarations for `/usr/local/bin/node` and `/usr/local/bin/openkit-worker-shim` before it can return a ready setup. Missing paths return `agent_setup.missing_control_binary` without exposing other authored paths. Image contents and host availability still require their existing proof.
- Non-empty authored `resources` blocks setup with `agent_setup.unsupported_resources` because no Worker backend enforces those limits. Authored values remain loadable; empty or absent values pass this check. AEP preparation retains its own refusal before Sandbox effects.
- `../config/` loads authored files, `../providers/` owns configured provider instances, and `../runtime/` executes the resolved setup.
- Application-internal coordinators and the Assistant agent belong to `../internal-agents/`, not this directory.
- Storage schemas and migrations remain under `../storage/` even when agent setup evidence is recorded here.

## Verification

Run the focused catalog, readiness, selector, setup resolver, setup ledger, and configuration loader tests affected by the change, followed by the package gates in the [NanoCore source guide](../README.md).
