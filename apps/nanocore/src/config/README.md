# Configuration

NanoCore reads Boot before opening storage. The standing configuration for each scope lives in SQLite. Use the [configuration operations](../../../../packages/app-api-schemas/src/config-operations.ts) to read, validate and apply changes.

## Files

- `boot-config.ts` reads `BootV1` from `DATA_ROOT/config/boot.jsonc` at startup. Its non-secret `BootLaunchView` keeps the default `nanohost.identityId` separate from the optional set of `nanohost.additionalIdentityIds`. `compareBootLaunchView` treats omission, an empty list and reordering as equivalent. Adding or removing a Host reports that `nanohost.transport` needs a restart. Live admission and fencing stay unchanged until restart.
- `openkit-config.ts` resolves the listener host and port.
- `loadStartupBootAndConfig` in `runtime-config.ts` returns the Boot snapshot and its unhydrated manager. Recovery installs committed revisions later. `workspace-config-lookup.ts` pairs each Workspace projection with the exact settings reference installed by that publication. An admitted Turn resolves its own references in an isolated overlay. Current Policy and credential restrictions still apply.
- `runtime-config-operation-implementations.ts` exposes the schema catalog and Agent environment operations. `config-operation-implementations.ts` handles TLS renewal.
- `model-catalog.ts` combines metadata for configured models. `model-presets.ts` checks the supplied preset template.

- Startup refuses a Data Root or whole-Server backup that still carries `config/server.jsonc`, and a Core journal that stops before migration `0015_s2_runtime_config_spine`. This release admits a fresh install or a backup made by this release.
- `index.ts` and `configuration-revisions.ts` own the common scoped revision operations (head read, history, comparison, JSONC export, strict duplicate-key-rejecting JSONC parsing, dry-run preview, atomic CAS publication, request inspection, initialization, and stopped offline apply) behind an internal typed kind registration with zero `../policy/` imports. Policy supplies the sole registered kind; unknown kinds fail closed.
- `checkConfigReadSet` in `config-spine-sql.ts` compares the full reviewed set with the transaction’s head, target generation and resolved dependencies. An authorized replay returns the original outcome before this comparison. A fresh bundle checks all members against the staged view before recording the first grant.
- `config-spine-sql.ts` owns Config head and revision queries, including presence checks and scoped receipt evidence. It derives `extensions_json` from the validated document so the stored envelope matches `document_digest`. `config-kind-descriptors.ts` formats standing `gateway` and `model-catalog` schema validation failures with their JSONPath and kind.
- `configuration-candidate.ts` and `configuration-apply.ts` prepare and apply an administrator's confirmed change. Policy uses the registered revision service. Provider, Gateway, model presets and Agent edits carry the reviewed `readSet` through ordered publication. The same rule applies to Git read repairs in `worker-git-read-repair.ts` and `worker-git-read-delegation.ts`.
- `agent-native-environment.ts` selects the standing Agent by `agentId`. The administrator reviews the image, defaults, revision and read set before changing the environment.
- `config-operation-implementations.ts` wires `config.*` and `runtime.tls-renew` onto the off-Main SQLite standing configuration owner (`configStorageOperations`) and live `RuntimeConfigManager` projection; scope authorization comes solely from the shared `../policy/config-scope-authority.ts` owner enforced at public admission and inside ordered publication (`../policy/config-publication-authority.ts`), with non-administrator `config.list` responses filtered strictly to the permitted `(kind, instanceId)` slice. `config.apply` with `initialProviderApiKey` provisions a first Vault key atomically for an absent provider, an observed removal tombstone, or an active keyless API-key provider (`direct`, `llm-gateway`, or `custom` with `credentialSource.kind: "none"`), requiring an unused `vault://` reference (absent in Vault and not assigned to any current non-removed Server provider) and an API-key candidate kind on the widened keyless and tombstone paths, checks revision and generation staleness before refusing profiles that already hold a `vault-key` reference (directing them to `vault.provider-api-key-set`), and emits a warning when an API-key provider is validated or saved without a key. `publishActiveWorkspaceConfigFromS2Storage` is the single Workspace activation publication path for create, unarchive, restore, and recovery (including active replay), reusing preloaded SQLite evidence under a freeze without double publication and never short-circuiting on a matching Workspace name alone.
- `knowledge-base.ts` owns the single standing Knowledge mount-binding validator (`validateStandingKnowledgeMountsOffMain`) and reserved mount namespace checks (`assertKnowledgeMountNamespaces`); Server Knowledge and User Memory read their Knowledge Base identities from SQLite notebook heads and honor SQLite `server.runtime/default` and `user.preferences/default` mounts.

`preparePolicyCandidate` returns the preview for History acceptance, not a published artifact. A plain configuration artifact cannot authorize publication. On retry, `configuration-apply.ts` inspects the original Policy request before comparing the reviewed predecessor to the current head.

## Rules

- Values are chosen in this order: an explicit choice, the person, the Workspace, the server.
- An unknown descriptive key gives a warning with its place. An unknown key in a section about permission, and an unknown required feature, are refused.
- A write names the revision the caller read. Check the reported activation separately from the committed revision.
- The listener and the mode of the server change only at a restart.
- A change of an Agent applies to later work. A changed credential of a provider applies when the new one is ready.
- The notebook head owns the Knowledge Base identity assigned at first use. The Workspace view derives `defaultKnowledgeBaseId` from the default mount in the selected settings revision. It does not reuse the previous view's ID when mounts change or disappear. All mounts must refer to the same Knowledge Base.
- An internal role with a deadline below 120,000 ms cannot be saved.
- No secret goes into a snapshot or a diagnostic, and an error does not show the path of the Data Root.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/config`, and then the package gates in the [NanoCore source guide](../README.md).
