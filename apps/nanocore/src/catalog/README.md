# Catalog

This directory keeps what can be installed for the Agents of a server or of a Workspace: Skills, MCP servers, Agent plugins, HTTP connectors and the definitions of Light Apps. An entry in the catalog gives no permission, and nothing here runs a tool or opens a secret.

## Records

Standing Supply configuration lives in SQLite under the unified `supply.catalog/default` configuration kind (`core.sqlite` for the server scope and `workspace.sqlite` for each Workspace), owned by `supply-catalog-sql.ts`. Immutable Skill and Plugin payload trees live under `catalog/skill-snapshots/` and `catalog/plugin-snapshots/`. Operational Skill candidate review rows (`skill_candidates` + `skill_candidate_evidence`) and Skill payload retention state (`supply_payload_state`) live in SQLite outside `config_revisions`. `resource-catalog.ts` holds catalog validation, snapshot verification, and stopped-conversion predecessor reading (`readResourceCatalogAt`). A publication names the revision that it read.

- The same bytes imported again give the first version with its first origin.
- A default and a pin choose a version. A pin wins over the default. Removing an entry ends its choices and keeps its history, and its ID cannot be used again.
- The payload of a Skill version can be purged without creating a new `config_revisions` row; its immutable version record stays and `supply_payload_state` records `'purged'`. A purge is refused while a default, a pin, a proposed candidate's `base_digest` or `candidate_digest`, a plugin, a kept launch package, or evidence still needs it. Missing bytes on a `'retained'` Skill fail integrity checks rather than being inferred as purged.
- A Workspace sees the MCP servers of the server without a copy of them. An entry of its own with the same ID hides the shared one, also when it is switched off or removed. `mcp.disabledServerIds` switches a shared one off for one Workspace.

## Changes

`catalog-operations.ts` holds the public operations, and `supply-storage.ts` runs them in the storage worker. Every live Supply mutation commits its `supply.catalog/default` head advance (or operational `skill_candidates` / `supply_payload_state` update), Audit event, and command receipt in one C or W SQLite transaction with no live `catalog.json` read or write. `supply-publication-proof.ts` retains only the stopped-conversion historical Audit verifier (`assertCatalogTargetsConfirmed` / `verifyLegacyCatalogPublicationMarkersInTx`) used to prove pre-S2 predecessor roots before conversion. A repeat of a completed request gets its first result and contacts no source.

The admission summary and completion summary carry the command input digest.

For connector selection, MCP version and binding changes, and shared MCP access, Main reads admitted Policy after admission. Supply checks the Policy write count and the catalog revision before publication. A local MCP entry keeps hiding the shared server after removal.

After a change of an MCP entry Core loads it for the running server. The answer says separately whether the entry is saved and whether it is active.

## Skills

- `skill-source.ts` reads what a person typed as a source. `skill-ecosystem-source.ts` gets a public Git repository at an exact commit, or a download within its limits, without a checkout, a hook or the Git credentials of the machine. `skill-local-source.ts` reads local files and belongs to the command line of the person; a remote caller can never name a path of the server.
- `catalog-tree.ts` checks a tree of files. A Skill needs a `SKILL.md` in UTF-8 with valid metadata.
- `skill-inspection.ts` reads and compares stored versions from the SQLite-loaded catalog.
- A candidate is a proposed version in `skill_candidates`. A person promotes it atomically with `supply.catalog/default`, or rejects or withdraws it without creating a new standing configuration revision.
- `catalog.skill-update-check` asks the recorded source for news and installs nothing.
- A Worker gets, in this order: the version that its Turn asked for, the version in its Agent, the pin, the default. A later change of the catalog does not change files that a Worker has.

## MCP servers, plugins and connectors

- Only MCP over Streamable HTTP is accepted. The binding of a server says which Tools are offered; Policy says which ones are forbidden or need approval.
- A plugin brings Skills and MCP servers as one installation. A part that Core does not support is kept and reported, and the other parts are installed. A name that cannot be an ID needs one in `pluginId` or `memberIds`, and one plugin cannot take an ID of another.
- `action-registry.ts` turns the declaration of an HTTP connector into Tools and checks before each call that its version and binding are still the chosen ones. A connector of the server lists the Workspaces that may use it.
- `connector-grant.ts` derives the Vault check from the selected version, Connection and audience. For HTTP OpenAPI connectors, Supply verifies all enabled audiences together before publishing. A completed revocation leaves the previous binding and revision intact. The review uses `none` when a field is unproved or unnecessary. Read `usable` and `reason` to distinguish those cases.
- `connector-compiler.ts` requires an HTTP precondition for a conditional write. A body field alone does not prove that the destination checks the version. Historical declarations remain readable. Only a precondition failure from the destination establishes that the condition failed; a generic conflict does not.

## Light Apps

Light App definitions live with their owner in `../generative-kernel/` (`light-app-catalog.ts`, `light-app-commands.ts` and `light-app-operations.ts`) and read and publish Workspace catalog entries directly on SQLite `supply.catalog/default` via `supply-catalog-sql.ts`. A default or a pin counts for the next app that somebody creates or updates; it never changes the data of an existing app.

## Copies

`catalog-portability.ts` (`projectCatalogExportInTx`) writes the SQLite Supply catalog into an export, and `supply-copy.ts` (`projectSupplyToolResetInTx`, `disableSupplyToolsOnRestoreInTx`) reconciles restored SQLite Supply catalogs without reading `catalog.json`, disabling enabled tools and connectors and clearing MCP `personActions` even on already-disabled bindings. SQLite table registration remains with the single owner in `../config/config-copy.ts`.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/storage/supply-live-cutover.contract.test.ts src/storage/supply-catalog-sql.contract.test.ts src/storage/light-app-commands.test.ts --maxWorkers=1
```
