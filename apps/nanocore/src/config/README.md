# Configuration

This directory reads the authored configuration, checks it, keeps the current snapshot, and changes it on request. The schemas are in `@openkit/config-schema`, and [the configuration manual](../../../../skills/openkit-ops/references/nanocore-data-root-config.en.md) explains the files to an operator.

## Files

- `runtime-config.ts` keeps the snapshot that the server uses, and reloads it. A reload that fails changes nothing.
- Startup, reload and draft validation check `gateway.jsonc` and `model-presets.jsonc` against their schemas. `model-presets.ts` rejects duplicate decoded JSONC control keys at the root, tier, and entry levels before object decoding. An invalid file stays unchanged; removing a loaded `model-presets.jsonc` fails reload and retains the live snapshot.
- `runtime-config-files.ts` and `runtime-config-file-ops.ts` list, read, check and write the files. `parseConfigFileId` explicitly refuses retired Workspace configuration files (`workspace.jsonc` and `data-sources.jsonc`), which live exclusively in the SQLite standing configuration owner (`workspace.settings/default` and `workspace.data-sources/default`). The operations are in `runtime-config-operation-implementations.ts`.
- `openkit-config.ts`, `providers-loader.ts`, `agents-loader.ts`, `model-catalog.ts`, and `model-presets.ts` load one kind of file each.
- `boot-config.ts` loads `BootV1` (`DATA_ROOT/config/boot.jsonc`) once at startup, including optional `nanohost.additionalIdentityIds` beside `nanohost.identityId`, and captures a non-secret `BootLaunchView` with the canonicalized additional-identity set; `compareBootLaunchView` compares sets (keeping default `identityId` distinct and treating omission, empty lists, and reordering as equivalent) so adding or removing a Host reports `nanohost.transport` restart required without altering live admission or fencing until restart.
- `mode.ts`, `bind-host.ts` and `data-root.ts` read what must be known before the server starts.
- Startup refuses a Data Root or whole-Server backup that still carries `config/server.jsonc`, and a Core journal that stops before migration `0015_s2_runtime_config_spine`. This release admits a fresh install or a backup made by this release.
- `index.ts` and `configuration-revisions.ts` own the common scoped revision operations (head read, history, comparison, JSONC export, strict duplicate-key-rejecting JSONC parsing, dry-run preview, atomic CAS publication, request inspection, initialization, and stopped offline apply) behind an internal typed kind registration with zero `../policy/` imports. Policy supplies the sole registered kind; unknown kinds fail closed.
- `configuration-candidate.ts` and `configuration-apply.ts` prepare a change that an administrator discusses in a conversation, and apply it after the confirmation. Policy candidates read active Server Policy from Core SQLite and publish atomically through `ConfigurationRevisionService`; on S2 SQLite roots, non-Policy candidates (Provider, Gateway, model-presets, and Agent) read, validate, and publish directly through the Core SQLite standing configuration owner (`configStorageOperations`), binding one reviewed `readSet` (`expectedRevision`, `targetGeneration`, and exact resolved dependency heads from `storage-operations/config.ts`) across read, proposal, retained candidate, and ordered publication without editing files or calling `runtimeConfig.reload()`. Earlier revision-only candidates remain readable but refuse apply with `409 config_read_set_required`. `worker-git-read-repair.ts` and `worker-git-read-delegation.ts` do this for the repair of a Git read of an Agent.
- `agent-native-environment.ts` gives an administrator the environment of an Agent from the Core SQLite standing configuration owner on S2 roots (returning and requiring the same reviewed `readSet`, never substituting current generation at submit time, and falling back to the legacy file service only on legacy roots).
- `config-operation-implementations.ts` wires `config.*` and `runtime.tls-renew` onto the off-Main SQLite standing configuration owner (`configStorageOperations`) and live `RuntimeConfigManager` projection; scope authorization comes solely from the shared `../policy/config-scope-authority.ts` owner enforced at public admission and inside ordered publication (`../policy/config-publication-authority.ts`), with non-administrator `config.list` responses filtered strictly to the permitted `(kind, instanceId)` slice. `publishActiveWorkspaceConfigFromS2Storage` is the single Workspace activation publication path for create, unarchive, restore, and recovery (including active replay), reusing preloaded SQLite evidence under a freeze without double publication and never short-circuiting on a matching Workspace name alone.
- `knowledge-base.ts` owns the single standing Knowledge mount-binding validator (`validateStandingKnowledgeMountsOffMain`) and reserved mount namespace checks (`assertKnowledgeMountNamespaces`); Server Knowledge and User Memory read their Knowledge Base identities from SQLite notebook heads and honor SQLite `server.runtime/default` and `user.preferences/default` mounts.

`preparePolicyCandidate` returns the preview for History acceptance, not a published artifact. A plain configuration artifact cannot authorize publication. On retry, `configuration-apply.ts` inspects the original Policy request before comparing the reviewed predecessor to the current head.

## Rules

- Values are chosen in this order: an explicit choice, the person, the Workspace, the server.
- An unknown descriptive key gives a warning with its place. An unknown key in a section about permission, and an unknown required feature, are refused.
- A write names the revision that it read, and it keeps every key that it does not change. A saved file and a loaded one are two facts: a failed reload keeps the old snapshot, and the answer says so.
- The listener and the mode of the server change only at a restart.
- A change of an Agent applies to later work. A changed credential of a provider applies when the new one is ready.
- `defaultKnowledgeBaseId` is written once, when the notebook is made. An edit cannot change it, and a read never makes one up.
- An internal role with a deadline below 120,000 ms cannot be saved. An older file with a shorter one still loads.
- A new Agent file without content gets the Codex runtime of the release's pinned Worker image captured once at process start from `release-identity.json` (or `openkit/worker-runtimes:dev` in a source build; refused on a tagged release whose Worker image record is missing or malformed; changing `release-identity.json` requires restarting NanoCore), prefers the server's configured Gateway default model (falling back to `core` when none is configured), and allows all models. Programs in it are named by the paths of the image, for example `/opt/openkit/venv`.
- No secret goes into a snapshot or a diagnostic, and an error does not show the path of the Data Root.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/config`, and then the package gates in the [NanoCore source guide](../README.md).
