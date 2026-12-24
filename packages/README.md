# Shared packages (`packages/`)

This directory holds reusable libraries, shared configuration packages, internal CLIs published to npm, and other workspace packages.

## Rules

- Each package must live in its own subdirectory (for example `packages/ui`, `packages/utils`).
- Each important package directory must include a local `README.md` once it is scaffolded.
- Add a local `AGENTS.md` only when the package has local agent execution rules that are not already covered by the root `AGENTS.md` or its local `README.md`.
- Scaffolding source preference and the handcrafted-starter-file prohibition are owned by [`docs/toolchain.md`](../docs/toolchain.md#setup-and-dependency-procedure).

## After scaffolding

1. Add or generate `README.md` next to the package code.
2. Wire the package into the workspace (`pnpm-workspace.yaml` is already set up for `packages/*`).
3. Ensure `package.json` scripts align with root Turborepo tasks (`build`, `test`, `lint`, `format`, and others as needed).
4. Add `AGENTS.md` only when local agent execution rules are needed.

## Current packages

- `@openkit/protocol`: stable Core protocol schemas and generated JSON Schema outputs.
- `@openkit/storage`: process-agnostic bounded byte access, Policy-admitted local mounts, exact content references and temporary staged output; no publication or media processing.
- `@openkit/app-api-schemas`: shared NanoCore App API payload schemas for dashboards, diagnostics, runtime config, OAuth, auth, automations, quick chat, search, feedback, Agent Catalog wrappers, and Action Center read models.
- `@openkit/core-client`: composed typed HTTP and SSE client for the SPA and protocol integration tests.
- `@openkit/config-schema`: shared OpenKit config schemas, policy metadata, and workspace root materialization helpers.
- `@openkit/policy-kernel`: shared standard-aligned NGAC subset policy kernel for relation-backed authorization decisions and decision traces.
- `@openkit/pi-runtime-host`: the dedicated Pi SDK host process the Pi Worker Adapter runs under the shared Harness, with its private control channel, exact session identity, and host-managed OpenKit MCP.
- `@openkit/worker-protocol`: canonical `Core <-> Worker` schemas for governed container worker records, control envelopes, transcript records, capability summaries, workspace-change manifests, and worker errors.
- `@openkit/codex-app-server-schema`: vendored Codex app-server JSON Schema snapshot for the NanoCore host adapter boundary.
- `@openkit/knowledge-ui`: the browser for Knowledge that the Web workbench shows, for browsing, search, preview, editing and import. It only renders; the host supplies the data.
- `@openkit/worker-shim`: the OpenKit supervisor inside a Sandbox, which runs the native agent runtimes for Core.
- `@openkit/models-dev-catalog`: vendored `models.dev` catalog snapshots for provider-template traceability.
- `@openkit/retrieval-kernel`: subordinate Retrieval Kernel executable supervised by NanoCore and shipped inside the App image.

## Related documentation

- Repository overview: [README.md](../README.md)
- Cookbook index: [docs/cookbooks/README.md](../docs/cookbooks/README.md)

The shared API schema package owns the Workspace, Thread and Turn operation family declarations. Core Client derives their correlated methods from the composed product table; NanoCore retains executable domain joins and current authority facts.

Package Vitest configurations share the [per-run temporary-directory setup](../tests/support/vitest-global-setup.mjs). Fixture owners close resources and remove their own directories; normal run teardown reclaims residual worker files. See [test support](../tests/README.md#temporary-fixtures).
