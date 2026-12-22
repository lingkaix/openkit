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

Setup composition resolves selected-profile `reasoningEffort` before the base Agent `models.reasoningEffort`. Unknown values fail through setup diagnostics before launch. This default applies at a new Turn admission; editing it cannot rewrite an admitted Turn or its immutable package.

History owns the Agent entries in each Thread. The first start of a Workspace Turn claims its exact Agent scope; queueing alone claims nothing. A Turn that waits for a decision keeps its claim until the Turn ends. Only an admitted person may start a stopped chat Agent at its current revision. See `agent-storage.test.ts` for owner checks and `served-agents.test.ts` for the public operations.

Agent discovery, detail and health refresh use the exact `createAgentOperationImplementations` map; current Worker inventory uses `createWorkerOperationImplementations` in `workspace-workers.ts`. Their canonical inputs and outputs come from the shared family tables. Workspace candidates, Thread audience, current administrator eligibility, exact package pointers and audit-controlled usage remain with their native owners.

Resolved setup snapshots preserve explicitly authored `allowEncodedSlash` without inserting a default into historical grant shapes. The setup ledger writes SQL format version 1 and checks it before reading either JSON column, replacing a row or ignoring an import collision. Its fixed native decoder retains only whitelisted redacted evidence; captured feature identifiers, credential metadata and network facts do not grant current launch authority. Descriptive additions stay in the stored bytes and do not enter read or export projections. Run `setup-ledger.test.ts` for marker refusal, redaction and omission, false and true evidence preservation.

Composed Skill references may name an exact retained digest. Conflicting exact digests across the base, selected profile and Workspace binding refuse setup; an ID-only refinement cannot discard an earlier exact reference. AEP resolution uses the composed exact version before the Workspace pin and current default, recording selectionSource=setup without changing catalog selection.

Worker MCP projections expose only allowedTools supply; current Policy owns Tool prohibition and human approval conditions rather than copied binding lists.

The existing native client owns `recordResolvedAgentSetup`; the ledger module retains only read/export projections and its input type. Resolved setup publication first applies the existing whitelist on Main, then awaits the exact native Workspace guard, row replacement and dependent readback under the covering FULL acknowledgement. The complete tuple has one writer; read/export projections remain read-only. The scheduler no longer pauses that database for a Main setup write. Complete redacted setup bytes use request-local private files in the existing Workspace runtime staging area, not the bounded wire or binary payload. The native owner checks actual scope, canonical path, device/inode, finite length, digest and unchanged file metadata before SQL admission. Existing physical staging and row/WAL forecasts cover the handoff; cleanup releases the staging forecast only after removal, and failed native channels retain accepted row capacity until actual exit. Public producer bounds and the retained setup shape are unchanged.
