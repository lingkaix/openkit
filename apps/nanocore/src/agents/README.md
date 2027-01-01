# Agents

This directory answers which Agents a Workspace can use, and turns an authored Agent into a setup that a Worker can start with. `../config/` validates the standing Agent documents, and `../config/runtime-config.ts` installs them into the runtime snapshot. A new Data Root initializes those documents from the shipped templates (`../config/fresh-core-defaults.ts`). Files under `config/agents/` are not the active settings. `../providers/` owns the configured providers, and `../runtime/` runs the setup. The Assistant and the Coordinator belong to `../internal-agents/`.

- `catalog-projection.ts` shows the Agents of the current configuration. An Agent without an authored readiness has the health `unknown`; it stays visible.
- `readiness.ts` says whether a launch may use an Agent. An Agent that its author disabled never starts.
- `selector.ts` chooses the Agent for an ordinary Turn when the request names none. With no request and no default it returns `agent_not_configured`. A Task uses `task.start`. When `agentId` is set, `../turns/turn-admission.ts` uses that Agent and fails when it is not ready (`packages/app-api-schemas/src/task-mode.ts`). Only an omitted `agentId` tries the default Agent first and the other ready Agents in ID order.
- `setup-resolver.ts` makes the setup. It asks the model Gateway whether each logical model has selectable supply now across its authored route layers and per-layer `routing.strategy` (`order`, `manual`, `rotate`, `smart`), enforcing `allowedLogicalModelIds` across nested hops as well as direct names. Declared logical models with empty or currently unavailable routes stay valid references in an explicit allowlist and are hidden until supply returns; without supply for the selected model the setup is not ready. Models whose contributing members lack text input or share no common input kind refuse Worker start when selected and are excluded from the Worker's admitted route set when another compatible model is selected.
- `worker-list.ts` lists the Workers that exist now, for the Threads that the caller may see.

Three refusals come before any Worker starts. `agent_setup.missing_control_binary`: the Agent must declare `/usr/local/bin/node` and `/usr/local/bin/openkit-worker-shim`. `agent_setup.unsupported_resources`: `resources` must be empty, because no Worker enforces such limits. `agent_setup.release_worker_image_missing`: any tagged release refuses Agents still pointing at `openkit/worker-runtimes:dev` (whether the release omits or corrupts `workerImage.reference`, or a leftover `:dev` placeholder survived into a repaired tagged release, naming the release's pinned image reference without rewriting saved Agent files), while leaving source builds and operator-pinned images usable. A ready setup does not prove what the image holds, or that a Host is there.

[The operator manual](../../../../skills/openkit-ops/references/nanocore-operations.en.md#pin-a-reusable-worker-in-a-workspace) tells how a Workspace pins an Agent. A pin gives no right and no readiness.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/agents` and the configuration tests that you touched, and then the package gates in the [NanoCore source guide](../README.md).
