# Catalog

This directory keeps what can be installed for the Agents of a server or of a Workspace: Skills, MCP servers, Agent plugins, HTTP connectors and the definitions of Light Apps. An entry in the catalog gives no permission, and nothing here runs a tool or opens a secret.

## Records

One file, `catalog.json`, holds the catalog of one scope; the server and each Workspace have their own. Each entry has versions that never change, named by the digest of their content. The files of a Skill or a plugin lie beside the catalog as an exact copy. `resource-catalog.ts` is the only code that reads and publishes it. A publication names the revision that it read.

- The same bytes imported again give the first version with its first origin.
- A default and a pin choose a version. A pin wins over the default. Removing an entry ends its choices and keeps its history, and its ID cannot be used again.
- The payload of a Skill version can be purged; its record stays. A purge is refused while a default, a pin, a candidate, a plugin, a kept launch package or evidence still needs it.
- A Workspace sees the MCP servers of the server without a copy of them. An entry of its own with the same ID hides the shared one, also when it is switched off or removed. `mcp.disabledServerIds` switches a shared one off for one Workspace.

## Changes

`catalog-operations.ts` holds the public operations, and `supply-storage.ts` runs them in the storage worker. A file and a database do not change together, so each change has three steps: the Audit event of the admission, the file, and then the Audit event of the completion with the receipt. When the third step is missing, Core cannot know what the change did: the request and each read of this entry answer `recovery_required`, and Core neither repeats nor repairs it. `supply-publication-proof.ts` checks the chain of these events. A repeat of a completed request gets its first result and contacts no source.

The admission summary includes the command input digest. At completion, the publication evidence holds that digest and the Audit summary describes the result.

For connector selection, MCP version and binding changes, and shared MCP access, Main reads admitted Policy after admission. Supply checks the Policy write count and the catalog revision before publication. A local MCP entry keeps hiding the shared server after removal.

After a change of an MCP entry Core loads it for the running server. The answer says separately whether the entry is saved and whether it is active.

## Skills

- `skill-source.ts` reads what a person typed as a source. `skill-ecosystem-source.ts` gets a public Git repository at an exact commit, or a download within its limits, without a checkout, a hook or the Git credentials of the machine. `skill-local-source.ts` reads local files and belongs to the command line of the person; a remote caller can never name a path of the server.
- `catalog-tree.ts` checks a tree of files. A Skill needs a `SKILL.md` in UTF-8 with valid metadata.
- `skill-inspection.ts` reads and compares stored versions.
- A candidate is a proposed version. A person accepts or rejects it, and an accepted one becomes a version.
- `catalog.skill-update-check` asks the recorded source for news and installs nothing.
- A Worker gets, in this order: the version that its Turn asked for, the version in its Agent, the pin, the default. A later change of the catalog does not change files that a Worker has.

## MCP servers, plugins and connectors

- Only MCP over Streamable HTTP is accepted. The binding of a server says which Tools are offered; Policy says which ones are forbidden or need approval.
- A plugin brings Skills and MCP servers as one installation. A part that Core does not support is kept and reported, and the other parts are installed. A name that cannot be an ID needs one in `pluginId` or `memberIds`, and one plugin cannot take an ID of another.
- `action-registry.ts` turns the declaration of an HTTP connector into Tools and checks before each call that its version and binding are still the chosen ones. A connector of the server lists the Workspaces that may use it.
- `connector-grant.ts` derives the Vault check from the selected version, Connection and audience. For HTTP OpenAPI connectors, Supply verifies all enabled audiences together before publishing. A completed revocation leaves the previous binding and revision intact. The review uses `none` when a field is unproved or unnecessary. Read `usable` and `reason` to distinguish those cases.
- `connector-compiler.ts` requires an HTTP precondition for a conditional write. A body field alone does not prove that the destination checks the version. Historical declarations remain readable. Only a precondition failure from the destination establishes that the condition failed; a generic conflict does not.

## Light Apps

Light App definitions live with their owner in `../generative-kernel/` (`light-app-catalog.ts`, `light-app-commands.ts` and `light-app-operations.ts`) and read and publish Workspace catalog entries through `resource-catalog.ts`. A default or a pin counts for the next app that somebody creates or updates; it never changes the data of an existing app. When a write fails after the file, Core looks at the revision once: when it changed or cannot be read, the result is unknown.

## Copies

`catalog-portability.ts` writes the catalog into an export, and `supply-copy.ts` puts it into a backup. A restore switches every tool and connector off.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/catalog src/storage/supply-storage.contract.test.ts src/storage/supply-publication-replay.contract.test.ts src/storage/light-app-commands.test.ts --maxWorkers=1
```
