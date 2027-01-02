# Config Schema

`@openkit/config-schema` defines the schemas for Boot, standing configuration and records derived from them. See [the configuration manual](../../skills/openkit-ops/references/nanocore-data-root-config.en.md) for reading and applying configuration.

A restriction on Vault administration also covers item reads, writes, showing and withdrawal. A restriction of `vault.read` MUST also restrict `vault.reveal`. Both implications are one way.

In `boot.jsonc` (`BootV1.nanohost`, sharing the same validation rule as `server.ts`), `nanohost.identityId` is the default for enrollment and credential slots. Optional `nanohost.additionalIdentityIds` lists other enrolled Hosts eligible for dispatch after restart; mutable `server.runtime` caps exclude identity membership. Each entry must be distinct from the default and the other entries, unpadded, secret-free and 1 through 256 characters long. Omission and an empty list both leave only the default eligible. Before downgrade, preserve the authored configuration and evidence, stop and fence affected writers, then restore a default-only configuration without the member. Older readers reject even an empty list.

## Contents

- [Configuration identity](src/config-identity.ts) defines the reviewed revision, target generation and dependency set shared by the App API, Storage Worker and Worker candidates. Only proven absence uses a null revision. A removed key retains its removal revision.
- **Configuration documents** include `server.ts`, `gateway.ts`, `model-catalog.ts`, `model-presets.ts`, `provider.ts`, `agent.ts`, `internal-role.ts`, `workspace.ts` and `user.ts`. Some have parts in files of their own: `security.ts`, `knowledge-maintenance.ts`, `knowledge-mounts.ts`, `provider-access-shapes.ts`, `provider-subscription.ts`, `source-catalog.ts`.
- **Policy:** `workspace-resource-policy.ts` has the permissions and restrictions that a Workspace or the server can state. Its Workspace validator identifies permissions that name an operation outside the current catalog so deployment restore can report that separately from invalid input. `product-policy.ts` states the access right of each operation.
- **Catalog:** `resource-catalog.ts`, `mcp-catalog.ts`, `mcp-credentials.ts`, `action-declaration.ts`, and `tree-digest.ts`, the digest of a tree of files. The catalog entries re-export the Action and MCP identity schemas from `@openkit/protocol` so authored names and Policy selectors have one grammar.
- **The package of a Worker:** `agent-environment.ts` has the exact description of one start (the Agent Environment Package), and a reader for old ones. `session-workspace.ts` plans the directories, and `worker-credentials.ts` the files with secrets.
- **Copies:** `workspace-export.ts`.
- **For all of them:** `catalog.ts` makes the JSON Schemas for editors, `policy.ts` defines the closed configuration catalog kind and metadata types, and `schema-evolution.ts` registers the features that a record can require of its reader.

A browser cannot load the whole package. It uses the narrow entries in `package.json`, for example `@openkit/config-schema/product-policy`.

## Rules

- A file states its `schemaVersion`. A reader never adds a missing one, and refuses one that it does not know.
- A reader drops an unknown descriptive field; NanoCore then warns with its place and without its value. Fields that decide about access, secrets, network, Sandbox or Policy are exact: an unknown one is an error. [Contract Evolution](../../docs/core/contract-evolution.md) has the promise.
- An unknown required feature refuses the file or the record.
- To select Server connectors on a base Agent, include `openkit.agent-connectors.v1` in `requiredFeatures` and list distinct entry IDs in `connectors`. A marked empty list selects none. The older authored reader ignores an unmarked connectors list (`packages/config-schema/src/agent.ts`). The standing Agent v2 schema requires `openkit.agent-connectors.v1` whenever the list is present (`packages/config-schema/src/config-kinds.ts`). `docs/core/retained-format-register.json` records the same split. Profiles and Workspace overrides do not select connectors. A connector selection gives no direct network access.
- `gateway.jsonc` must include `gateway.routing.v1` in `requiredFeatures`. Chat Logical Models accept either an ordered member array (`[]` allowed) or, on the closed preset tier IDs (`pro`, `core`, `flash`, `lite`), the literal `"preset"` (forbidding `routing.pick`). Standing `GatewayConfigV1Schema` rejects retired `routes: "shipped"` with a diagnostic naming `"preset"` or an explicit route array, and canonicalizes empty chat `routing: {}` and empty `providerAccessShapes: []` to omitted before digesting. Adding a future chat routing strategy extends the closed `routing.strategy` enum without registering a new `requiredFeatures` marker, because older `gateway.routing.v1` readers fail closed on unknown enum values. If a new optional field alters existing strategy or failover semantics, register a new `requiredFeatures` marker so older readers refuse it instead of ignoring the key.
- `model-presets.jsonc` carries `schemaVersion: 1`, optional `requiredFeatures`, the closed four-tier `tiers` map (`pro`, `core`, `flash`, `lite`) of strict `{ provider, model }` entries, and versioned `extensions` (`schemaVersion: 1`). Standing `ModelPresetsConfigV1Schema`, `ModelCatalogConfigV1Schema`, `WorkspaceDataSourcesConfigV2Schema`, and `SupplyCatalogConfigV2Schema` canonicalize empty `requiredFeatures: []` to omitted before digesting while still refusing unsupported or unregistered features. Standing `ModelCatalogConfigV1Schema` keeps an empty `providers: {}` catalog valid and refuses any named provider entry whose `models` map is empty, naming `providers.<key>.models`. Model metadata (`StrictModelMetadataEntrySchema` and `ProviderModelMetadataEntrySchema`) accepts optional complete `cost.tiers` rows (`inputTokensAbove`, `input`, `output`, `cacheRead`, `cacheWrite`, explicit zero allowed, strict keys) alongside base `cost.{input,output,cache_read,cache_write}` rates. A new tier, a new entry field, or anything that changes which model or address is used needs a `requiredFeatures` marker or a new `schemaVersion`. `extensions` never change which model or address is chosen. Within any tier, a subscription entry must appear before its paired paid vendor entry for the same canonical model (or either entry may be omitted).
- Voice transcription is optional. When configured, `transcription.routes` lists one or more concrete Provider routes in order.
- An omitted setting stays omitted where a default could hide a choice, for example the reasoning effort. The schema that has a default states it.
- A schema checks only the shape. Whether a model has a known context size, an ID exists, a person may do this or a secret is there is decided by NanoCore before the configuration counts.
- A secret is never in one of these shapes, only its reference.
- A digest sorts names by code units or, for a tree of files, by UTF-8 bytes, so it does not depend on the language of the machine.

## Verification

Run `pnpm --filter @openkit/config-schema test`, `typecheck` and `build`, and then the configuration tests of NanoCore (`src/config`).
