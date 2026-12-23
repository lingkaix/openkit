# Configuration

This directory owns NanoCore-specific configuration discovery, loading, precedence, runtime snapshots, reload behavior, and configuration routes.

## Boundaries

- Recovery can reload only the frozen target's Workspace configuration, data-source catalog and effective MCP catalog through the existing manager. It validates all target inputs before replacing that target's entries; unrelated loaded objects, diagnostics, restart decisions and capture coverage stay intact. Missing required or invalid target input keeps the exact prior snapshot. This internal seam neither opens quarantine nor activates a restore operation.

- Keep environment, mode, bind-host, data-root, server, workspace, agent, and provider configuration loading here.
- Load Server resources and fallbacks, shared Workspace composition, and User preferences as distinct owners; resolve explicit selection, User, Workspace, then Server without treating Server supply as a Workspace ceiling.
- Keep `gateway.jsonc`, `internal-role-profiles.jsonc`, `providers/*.provider.jsonc`, `agents/*.agent.jsonc`, `workspaces/*/config/workspace.jsonc`, `workspaces/*/config/data-sources.jsonc`, `workspaces/*/catalog/catalog.json`, and `users/*/config/user.jsonc` distinct in snapshots and diagnostics.
- Workspace Agent pinning uses the registered Workspace file through `runtime.file-list`, `runtime.file-read`, `runtime.validate`, `runtime.file-update` and `runtime.reload`. Preserve unrelated bindings and update against the exact read revision. Persistence and loaded target availability are separate facts; a failed reload retains the prior target catalog. See the [pin prerequisite](legacy:docs/specs/20260831-unified_conversation_composer.md#workspace-pin-prerequisite); no separate pin store or dedicated Web control is implied.
- Accept only configuration that has a current runtime consumer; the App listener and mode stay fixed until restart. Ignored optional Server, User, Workspace preference, data-source, Gateway, Provider, model-catalog, internal-role and Agent descriptive envelope keys produce located warnings through the existing loader, snapshot and file-validation diagnostics; environment variable names remain consumed settings; unknown authority-section keys and unsupported required features still fail closed.
- Cross-package contract schemas remain in their owning packages; this directory performs NanoCore-specific file I/O and runtime projection.
- Internal-role file validation and revision-checked writes use the package write schema: a newly admitted explicit deadline below 120,000 ms is refused because the current settled-answer objective is 30 seconds and the deadline fuse must be at least four times that objective. Startup and retained snapshot reads still preserve an already authored shorter limit; validation never rewrites it.
- Workspace snapshots preserve optional `assistant.resources.skillIds` without changing authored bytes. Selection changes use the existing Workspace reload classification for later runs; omission selects no installed Skills. The shared schema checks shape and duplicate IDs, while the configuration command and Assistant owners retain catalog-reference validation and exact per-run admission. Producer preparation must merge with those consumers before the selection is offered for use.
- `../agents/` and `../providers/` own resolved runtime concepts after loading, so configuration code must not introduce parallel registries.
- Secret values must remain behind explicit references or backend-private state and must not enter snapshots, diagnostics, or generated configuration.
- New Agent config templates must name the immutable image-owned Python environment under `/opt/openkit/venv`; writable user-created environments remain runtime data and are not default template authority.
- New Agent files created without supplied content select `openkit/worker-runtimes:dev` with the Codex adapter and its image pin `0.169.0`, prefer the `smart` logical tier, and allow `all` configured logical models; creation does not rewrite existing authored files.
- MCP catalog changes are session-scoped. Runtime snapshots exclude retained stdio versions from Gateway supply. Catalog App API mutations reload the runtime snapshot. Installed changes retire idle Gateway sessions for superseded Workspace MCP entries. The catalog operation reports a saved revision and its activation outcome separately when reload fails.
- A failed reload must not publish a partially updated runtime snapshot.
- `knowledge-base.ts` reads the immutable `defaultKnowledgeBaseId` from the existing Server, User or Workspace configuration. Explicit fresh Knowledge-scope initialization records it once; reads never allocate or repair a missing binding. Ordinary configuration edits cannot add, replace or remove it. Existing Notebook or Source storage with no binding requires recovery, not another ID.
- Reload failure diagnostics must redact the concrete data root. Accepted Workspace-name changes refresh the joined store projection immediately; session-scoped Agent changes apply to later composition, while a changed Provider binding waits for its exact replacement supply.

## Verification

Run the focused loader, precedence, runtime snapshot, reload, file, and route tests affected by the change, followed by the package gates in the [NanoCore source guide](../README.md).
