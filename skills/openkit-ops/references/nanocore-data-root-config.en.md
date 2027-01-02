---
status: Accepted
---

# NanoCore DATA_ROOT Configuration

NanoCore reads Boot at startup. Edit the other documents through **Settings → Configuration** or the [configuration operations](#validation-and-editing). Unknown descriptive extensions produce a warning with the key and its location. Unknown authority keys, invalid choices and unsupported required features block the change.

## `config/boot.jsonc`

A fresh Data Root uses read-only `config/boot.jsonc` for process bootstrap. Core reads this file once at startup and never writes it. Boot holds `schemaVersion`, optional `mode`, `server.bind`, `vault`, and `nanohost`. It cannot hold `server.publicBaseUrl`, CORS origins, sign-up, Policy, Provider profiles, Gateway routes, or Agent manifests. Those standing values live in SQLite configuration after start. Publish the exact public origin after the first start and before Web first login. Do not place `config/server.jsonc` beside `config/boot.jsonc`. A Data Root that still has `config/server.jsonc` is an earlier-release root: refuse it unchanged, and do not restore that file.

```jsonc
{
  "schemaVersion": 1,
  "mode": "server",
  "server": {
    "bind": { "host": "0.0.0.0", "port": 4317 }
  },
  "vault": {
    "encryptedFile": { "keyFilePath": "/run/secrets/openkit-vault.key" }
  }
}
```

## Scope Model

A fresh Data Root does not receive `config/server.jsonc`. Core seeds shipped Provider profiles, Gateway routes, role profiles and Agent manifests into SQLite standing configuration. Restarts, updates, and restores preserve deletions and never overwrite Boot. An earlier-release root that still has `config/server.jsonc` is refused unchanged before use or replacement. Do not restore `config/server.jsonc`.

OpenKit configuration has three composition scopes.

| Scope | Role | Standing documents |
| --- | --- | --- |
| Server | Supplies resources, catalogs and defaults | Server settings, Providers, Gateway, model presets, model catalog, internal roles and Agents |
| Workspace | Composes shared resources and defaults | `workspace.settings/default` and `workspace.data-sources/default` |
| User | Stores personal preferences | `user.preferences/default` |

Server supply is not a blanket restriction on Workspace composition. A Workspace may select, extend, or override Server-supplied Agent resources through its binding, and a User may select their own preference from the composed Workspace surface. Resolution priority is an explicit request or current Coordinator choice when admitted by the owning command, then User preference, then Workspace configuration, then Server fallback.

## Directory Layout

The operator owns `config/boot.jsonc`. NanoCore stores standing revisions in the database of the owning scope. Use Workspace operations to change the Workspace name or membership.

### Database Owners

The Control Kernel uses `server/db/core.sqlite` for identity and revocation, kernel Audit, Policy and Vault control facts, scheduling, executions and deciding receipts. Server Knowledge uses `server/knowledge/knowledge.sqlite`. The NanoHost extension uses `server/extensions/nanohost/state.sqlite`. The Channel extension stores its state under `server/extensions/channels/`. User, Workspace and App databases remain in their own directories.

Each owner validates its file and journal. An unavailable service or extension blocks its dependent routes. Kernel sign-in and Token revocation can still work when kernel authority is usable. Distinguish disabled, missing, unsupported, corrupt, full and migration-failed status. Preserve the expected file and report the exact owner and check. Serving opens existing authority. Creation requires fresh provisioning, explicit first enable or authorized rebuild. See [Backup And Restore](nanocore-operations.en.md#backup-and-restore) for currentness checks and paired cutover recovery.

## Server settings (`server.runtime/default`)

Use `config.read` with the key `{ "scopeKind": "server", "ownerId": "server", "kind": "server.runtime", "instanceId": "default" }`. Keep the listener address, mode, Vault key path and NanoHost identity in Boot.

```jsonc
{
  "schemaVersion": 1,
  "defaults": {
    "defaultAgentId": "agent_pi"
  },
  "server": {
    "publicBaseUrl": "https://openkit.example.com",
    "cors": { "origins": ["https://openkit.example.com"] }
  },
  "auth": {
    "signup": { "enabled": false }
  }
}
```

| Field | Purpose |
| --- | --- |
| `schemaVersion` | Schema marker; the current value is `1`. |
| `defaults.defaultAgentId` | Server fallback used only when no explicit, User, or Workspace Agent choice exists. |
| `server.fileReserveBytes` | Free bytes to keep on the Data Root filesystem. Applying the change updates the new reserve without releasing outstanding writes. Publication checks the current reserve again. |
| `server.publicBaseUrl` | Applying the change updates the public App origin for new requests and links. `BETTER_AUTH_URL` overrides only the authentication URL. |
| `server.cors.origins` | Applying the change updates the additional exact browser origins accepted by both the App and authentication service. |
| `auth.signup.enabled` | Open registration defaults to off. Apply `true` to open it. Remove the setting and apply again to close registration. |
| `auth.trustedProxyHops` | Applying the change updates how many proxy hops to trust from the right for authentication rate limits (sign-in, password change, sign-up, registration completion, and session checks). Zero uses the socket peer, so behind a reverse proxy without this setting every user shares one source bucket. Existing rate limits remain in effect. |
| `nanohost.maxSandboxes` | Optional positive integer limit on concurrent Sandboxes on the configured NanoHost. Omit it to use the Host's machine-size default. Values above the Host machine ceiling are capped at the machine limit. The change takes effect on the next NanoHost connection without restarting NanoCore. |
| `nanohost.maxActiveTurnsPerSandbox` | Positive integer limit on concurrent Worker Turns that may share one accepting Sandbox (`NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS` = `20` in `packages/config-schema/src/server.ts` when omitted; setting `1` uses the same path to place one Worker in each Sandbox). On a 4-core, 24 GiB Linux host (18.4 GiB usable after host reserve), each active Worker in a shared Sandbox uses about 260 MiB RSS (~179 MiB PSS), measured up to 50 concurrent Workers in one Sandbox with a memory ceiling near 64. Applying the change updates changes without restart. Only Workers of the same Workspace, the same person, the same credential, and identical live rights share a Sandbox; a Worker whose Agent declares a secret handed out as a file, environment variable, or credential program runs in its own Sandbox, while a Worker that uses a key only through the SSH agent can share with compatible Workers. `work.peer.list` and `work.peer.read` expose only co-resident Threads that the calling Worker may read. |

Server mode requires a `BETTER_AUTH_SECRET` of at least 32 characters. The Vault keeps each encrypted value in the database of the Server, User or Workspace that owns it. Keep the key file outside `DATA_ROOT` and never regenerate it for an existing Vault.

## Provider (`provider/<id>`)

Each Provider document declares one Server profile. Use its exact `id` as the instance ID.

This example shows a catalog model and a placeholder for a text-only model outside the catalog. Replace both occurrences of `example/model` with the exact ID your Provider serves and use its actual limits. If you use only the catalog model, remove the placeholder from `models` and omit `modelMetadata`.

```jsonc
{
  "schemaVersion": 2,
  "id": "openai-primary",
  "displayName": "OpenAI Primary",
  "kind": "direct",
  "vendor": "openai",
  "baseUrl": "https://api.openai.com/v1",
  "models": ["gpt-5.1", "example/model"],
  "modelMetadata": {
    "example/model": {
      "limit": { "context": 131072, "output": 8192 },
      "modalities": { "input": ["text"], "output": ["text"] }
    }
  },
  "defaultModel": "gpt-5.1",
  "credentialSource": { "kind": "vault-key", "secretRef": "vault://provider_openai_primary" }
}
```

| Field | Purpose |
| --- | --- |
| `schemaVersion` | Required format version (`2`). |
| `id` | Stable private Provider profile ID. |
| `displayName` | Operator-facing label. |
| `kind` | `direct`, `llm-gateway`, `local`, `oauth` or `custom`. |
| `vendor` | Optional Provider family used by adapters and subscription routing. |
| `baseUrl` | Optional API endpoint without URL credentials. |
| `models` | Non-empty list of private upstream model IDs. |
| `modelMetadata` | Map of models.dev fields keyed by the exact IDs in `models`. Supply any required values missing from the catalog. |
| `defaultModel` | Optional private default for this Provider. |
| `credentialSource` | Choose `none`, `vault-key`, `subscription` or `local-backend`. Replace the sample reference with a Vault reference issued by your Server. |
| `extensions` | Use only supported extensions in the versioned envelope. |

Saving an API-key provider (`direct`, `llm-gateway`, or `custom`) with `credentialSource: { "kind": "none" }` emits a warning explaining how to add a key later. To give a first API key to an absent, previously removed, or keyless API-key provider without altering its models or routes, read its current revision with `config.read`, set `credentialSource` to `{ "kind": "vault-key", "secretRef": "vault://<new-id>" }`, validate with `config.validate`, and apply through `config.apply` with the observed `expectedReadSet` and `initialProviderApiKey` (or enter the key on the provider card in **Settings → Models and providers**). A provider that already has a `vault-key` reference is refused by `config.apply` with `initialProviderApiKey` and updates its key through `vault.provider-api-key-set` instead.

For a chat model, both the Assistant and a Worker require `limit.context` (the context window in tokens, as a positive integer). When `limit.output` is omitted (or 0 in the catalog), OpenKit caps replies at `32000` tokens bounded by the room that `limit.context` leaves, and reports the value used as an informational setup diagnostic pointing to `model-catalog/default` or the provider's `modelMetadata` so you can declare the model's real limit; both limits must be positive integers and `limit.output` must not exceed `limit.context`. When `modalities.input` is omitted, OpenKit defaults it to text-only (`["text"]`) and reports that default as an informational diagnostic. If a model explicitly declares `modalities.input` without `"text"`, or if the reachable members of a logical model share no input kind in common, the Assistant can still use the model, while Worker start refuses with a member-facing message naming only the logical model and telling the caller to choose another model or ask an administrator; the list of contributing concrete members and their input kinds appears only in administrator setup diagnostics (`diagnostics.setup`). Pi does not require `modalities.output`.

Other metadata for a single route is optional, including `reasoning`, `tool_call`, `attachment`, `temperature`, `family` and `cost.input/output/cache_read/cache_write`. Prices use USD per million tokens. Declared leaves override catalog values, including false and zero; omitted leaves inherit. An authored price applies at every request length, overriding that rate in any stock long-context tier while other tier rates remain inherited; custom tier thresholds or surcharges are not supported. Missing optional pricing does not block inference and must not create a false USD estimate.

Provider IDs, upstream model IDs, routes, and credential references are private control-plane data. Workers and product model selectors receive logical model IDs from `gateway/default` instead.

For a supported OpenAI Codex or xAI subscription, use `kind: "oauth"` and omit `baseUrl`. Set `credentialSource.kind` to `subscription`, then supply the matching `subscriptionProviderId` and `accountSlotId`. A signed-in administrator or an administrator Token with the supply delegation can set up subscription account slots (`provider-subscription.account-create`, `account-update`, `account-delete`, `login-start`, `login-cancel`, `account-logout`) and publish `subscription` configuration documents when the effective Codex spending choices (`codexUseCredits`, `codexAutoUseWeeklyReset`, `codexAutoUseExpiringReset`) stay unchanged. Changing those three spending choices, using a Codex reset (`provider-subscription.account-use-reset`), or editing Codex settings (`provider-subscription.codex-settings`) stays with a signed-in person; importing an existing login file (`provider-subscription.login-import`) works only with local access on the server's own machine.

Both subscription providers expose on-demand quota through the public account-quota operation and the Settings Gateway destination. The result separates observation time from optional reset times; missing values remain absent, and a temporary quota-read failure does not block inference. Use the existing account slot and pi-ai authentication rather than copying credentials or reading a vendor billing page. See the [subscription quota workflow](nanocore-operations.en.md#inspect-subscription-quota-and-costs).

## Gateway (`gateway/default`)

The Gateway maps stable logical model IDs to layered private Provider routes. A worker requests a logical model; the Gateway selects its current concrete route without exposing Provider, nested route group, or upstream model identity.

```jsonc
{
  "schemaVersion": 1,
  "enabled": true,
  "defaultLogicalModelId": "core",
  "logicalModels": [
    {
      "id": "core",
      "displayName": "Core",
      "contextManagement": [
        {
          "type": "compaction",
          "compactThreshold": 200000
        }
      ],
      "routes": [
        {
          "id": "core-primary",
          "providerProfileId": "openai-primary",
          "providerModel": "gpt-5.1"
        }
      ]
    }
  ],
  "requiredFeatures": ["gateway.routing.v1"]
}
```

`defaultLogicalModelId` is the final model fallback after an explicit request, User preference, Workspace preference, Agent preference, or internal-role preference fails to choose one. Each logical model declares `routes` containing concrete `(providerProfileId, providerModel)` members, nested `logicalModelId` references, an empty array `[]` when a declared name has no supply yet, or `"preset"` on the four preset tiers (`pro`, `core`, `flash`, `lite`) to expand on read from `model-presets/default` and connected official Provider Profiles, and selects among members with per-layer `routing.strategy` (`order` default, `manual` with optional direct-member `routing.pick`, `rotate`, or `smart`). Include `"gateway.routing.v1"` in `requiredFeatures`. Validation refuses a missing marker or the retired `"routes": "shipped"` value.

## Model presets (`model-presets/default`)

This Server document holds the ordered candidate model lists used whenever `gateway/default` declares `"routes": "preset"` on `pro`, `core`, `flash`, or `lite`. OpenKit supplies it once when initializing a new Data Root and never embeds a fallback model list in code.

```jsonc
{
  "schemaVersion": 1,
  "tiers": {
    "pro": [
      { "provider": "openai-codex", "model": "gpt-6.3-astra" },
      { "provider": "openai", "model": "gpt-6.3-astra" }
    ],
    "core": [
      { "provider": "openai-codex", "model": "gpt-6.2-sol" },
      { "provider": "openai", "model": "gpt-6.2-sol" }
    ],
    "flash": [
      { "provider": "openai-codex", "model": "gpt-6.1-terra" },
      { "provider": "openai", "model": "gpt-6.1-terra" }
    ],
    "lite": [
      { "provider": "openai-codex", "model": "gpt-6-luna" },
      { "provider": "openai", "model": "gpt-6-luna" }
    ]
  }
}
```

All four tiers (`pro`, `core`, `flash`, `lite`) are required. Each may be empty. Only connected official Providers match preset entries. Use explicit Gateway routes for custom and local endpoints. Keep subscriptions ahead of paid keys for the same model and validate the ordered lists before applying.

## Internal roles (`internal-roles/default`)

Use this Server document to configure the models for the Assistant, Coordinator and Knowledge Manager.

```jsonc
{
  "schemaVersion": 1,
  "defaultLogicalModelId": "core",
  "profiles": [
    {
      "id": "assistant-default",
      "roleId": "assistant",
      "preferredLogicalModelId": "core",
      "compatibleLogicalModelIds": ["pro", "flash", "lite"],
      "requiredLogicalModelCapabilities": []
    }
  ]
}
```

A profile selects a model and sets run limits. The Assistant uses the selected profile's `limits` for `maxModelTurns`, `maxToolCalls` and `deadlineMs` (`packages/config-schema/src/config-kinds.ts`, `apps/nanocore/src/internal-agents/assistant-answer.ts`, `apps/nanocore/src/internal-agents/internal-agent-loop.ts`). Workspace and User documents may choose a profile or logical model for a role; they do not redefine the Server profile catalog. Prompt, Tool, context-limit, fuse, and fallback-profile fields are not part of the profile.

## Agent (`agent/<id>`)

Each Agent Manifest declares one reusable Worker Agent and its Harness configuration. Multiple Agent Manifests may be materialized as multiple compatible Harness Instances in one Sandbox; each active AgentSession still belongs to exactly one Thread.

```jsonc
{
  "schemaVersion": 2,
  "id": "codex",
  "displayName": "Codex",
  "defaultProfileId": "default",
  "runtime": {
    "kind": "codex",
    "adapter": "codex",
    "version": "1",
    "image": {
      "kind": "reference",
      "ref": "ghcr.io/example/openkit-codex:latest",
      "pullPolicy": "if-not-present"
    },
    "binaries": [
      { "id": "openkit-worker-shim", "path": "/usr/local/bin/openkit-worker-shim" },
      { "id": "node", "path": "/usr/local/bin/node" },
      { "id": "codex", "path": "/usr/local/bin/codex" }
    ]
  },
  "models": {
    "preferredLogicalModelId": "core",
    "allowedLogicalModelIds": "all"
  },
  "profiles": [
    {
      "id": "default",
      "preferredLogicalModelId": "core",
      "skills": [],
      "mcp": []
    }
  ],
  "skills": [],
  "mcp": [],
  "sandbox": {
    "credentialDeclarations": [],
    "filesystem": [],
    "network": []
  },
  "requiredFeatures": []
}
```

`runtime.image` is either a published image reference or a bounded build declaration. `runtime.binaries` declares available executable paths. `models.preferredLogicalModelId` is the Agent default, while `allowedLogicalModelIds` is either a non-empty list or `all`. Profiles may refine instructions, model preference and admission, Skills, and MCP entries. Sandbox configuration declares backend requirements, credential declarations, filesystem grants, and network grants.

Sandbox network grants reach public addresses only. The Sandbox supervisor resolves a granted hostname on each connection and refuses the connection if any resolved address is private, loopback, link-local, shared (CGNAT) or otherwise not public. The Sandbox proxy then refuses the connection (HTTP 403), and a name that resolves only to non-public addresses behaves as unresolvable. A stored grant that names a non-public host is refused on read as well as on write; remove the grant or name a public host before loading or applying the configuration.

### Verify An npm Grant Update

An authorized administrator first reads the selected Agent file and inspects the existing `npm-registry-read` grant. The shipped Codex template already sets `"allowEncodedSlash": true` on that grant. Omission stays strict, and a template upgrade never edits an existing manifest.

Use this verification for that single-grant check or edit. It does not create a parallel grant, rewrite unrelated configuration, or prove that an existing Sandbox changed. Configuration verification and proof of effective access stay separate.

1. Read the selected Agent manifest through `config.read`. For the shipped Codex template, use key `{"scopeKind":"server","ownerId":"server","kind":"agent","instanceId":"agent_codex_host"}`. Keep the complete `document`, `currentRevisionId` and `readSet`.
2. Inspect only the existing `npm-registry-read` object. Continue only when it is a REST grant with `access: "read-only"`, no `rules`, host `registry.npmjs.org` and port `443`.
3. If `"allowEncodedSlash": true` is already present, make no edit. Read the manifest again and confirm that `document` and `currentRevisionId` are unchanged. Do not apply a change. Stop after this confirmation unless you need evidence of effective access. When you need that evidence, skip steps 4 through 8 and continue at step 9.
4. If the flag is absent or `false` on that eligible grant, change only that flag to `true` under current administrator authority. Preserve every other field, and keep the object free of `rules`.
5. Compare the complete edited document with the first readback. Stop when anything outside that one flag changed.
6. Validate the complete edited document through `config.validate` with `expectedRevisionId` equal to the original `currentRevisionId`. Stop when validation reports an error. Require `valid: true`.
7. Check that `currentReadSet` from validation matches the set saved in step 1. Review the candidate dependencies. Send the same text to `config.apply` with the validated `readSet` as `expectedReadSet`, a fresh `requestId` and an explicit `reason`. Require `outcome: "active"` and review `horizons`. The change applies to later setups and Turns.
8. Read the manifest again through `config.read`. Confirm that the apply response `revisionId` is the exact new revision, that it differs from the original `currentRevisionId`, and that it equals the second read's `currentRevisionId`. Confirm that `npm-registry-read` has `"allowEncodedSlash": true`, names only `registry.npmjs.org` port `443`, keeps `access: "read-only"` and the unchanged binary list, has no `rules`, and is the only changed network grant.
9. Start a bounded Task in a fresh Thread and select the Agent from step 1. Use a fresh Sandbox. When steps 4 through 8 changed the grant, start that Task only after `config.apply` reports `outcome: "active"`; a network-envelope change requires Sandbox replacement, so an earlier Sandbox is not evidence of the edited grant. When step 3 confirmed the flag already true, make no write.

The verification calls have these input shapes. Read the Agent manifest on both paths. List runtime evidence after the bounded Task.

```bash
printf '%s' '{"key":{"scopeKind":"server","ownerId":"server","kind":"agent","instanceId":"agent_codex_host"}}' | openkit ops call config.read --input -
printf '%s' '{"workspaceId":"<workspace-id>"}' | openkit ops call evidence.runtime-list --input -
```

For the bounded Task, ask the worker to create no repository change. First check the effective registry for the scope and create fresh directories:

```bash
/usr/local/bin/npm config get @biomejs:registry --registry=https://registry.npmjs.org
/usr/local/bin/npm config get registry --registry=https://registry.npmjs.org
check_root=$(mktemp -d /tmp/openkit-bootstrap/npm-grant-check.XXXXXX)
cache_dir="$check_root/cache"
download_dir="$check_root/download"
mkdir -p "$cache_dir" "$download_dir"
```

The effective scope registry is the first value when it is a URL, otherwise the second value. It must use `https` and host `registry.npmjs.org`; stop when it does not. Then run the metadata check:

```bash
/usr/local/bin/npm view @biomejs/biome@2.6.6 dist.tarball dist.integrity --registry=https://registry.npmjs.org --cache="$cache_dir" --loglevel=http
```

Count the metadata step only when its current-run HTTP log shows a successful `GET` for the scoped package metadata on host `registry.npmjs.org`. Before `npm pack`, check the `dist.tarball` value returned by the metadata step. Its origin must be `https://registry.npmjs.org:443`: HTTPS, host `registry.npmjs.org`, and effective port `443`. If the origin differs, stop and do not count the archive step. When both checks pass, run the archive check:

```bash
/usr/local/bin/npm pack @biomejs/biome@2.6.6 --registry=https://registry.npmjs.org --ignore-scripts --cache="$cache_dir" --pack-destination="$download_dir" --loglevel=http
```

Count the archive step only when its current-run HTTP log shows a successful `GET` for the package archive on host `registry.npmjs.org` and the command writes one tarball under the fresh download directory. For a same-origin start URL, this success log proves only the final response host, not the redirect path. To prove single-grant sufficiency, require either an effective policy that allows only the target endpoint or evidence for every hop. Every hop must use `https://registry.npmjs.org:443`. Count the whole npm proof as passed only when both the scoped metadata and the archive were read through that named endpoint in this run. A tarball URL, an exit code, or a `policyDigest` alone does not prove the endpoint. `allowEncodedSlash` widens the path syntax the endpoint accepts by admitting encoded slash bytes. It grants no additional host, port, executable scope, HTTP method, credential, or path-rule authority; host, port, binary, method, and path rules keep their old scope. Unchanged file readback is therefore the narrowness proof, and scoped success in the new Sandbox is the effective-policy proof only when the endpoint evidence above exists. After the terminal Task, match its `turnId` in `evidence.runtime-list`; when a transcript-collection record exists, its non-null `policyDigest` identifies the admitted package policy. The digest is identity evidence, not a human-readable grant or endpoint proof. Treat a sandbox policy denial as a policy result, not as an npm registry or Provider failure. Do not probe write denial against the public registry.

A direct credential declaration with `vaultGrantId` is Server-specific and therefore must reference a Server-scoped grant. A reusable manifest should instead declare `requirementId`; each Workspace binds that requirement to its own Workspace-scoped VaultGrant.

## Workspace settings (`workspace.settings/default`)

Workspace settings hold the shared defaults and bindings for one Workspace.

```jsonc
{
  "schemaVersion": 2,
  "defaultAgentId": "agent_pi",
  "agents": [
    {
      "agentId": "agent_pi",
      "profileId": "default",
      "preferredLogicalModelId": "core",
      "allowedLogicalModelIds": [
        "core"
      ],
      "credentialBindings": [],
      "skills": [],
      "mcp": []
    }
  ],
  "internalRoles": [
    {
      "roleId": "assistant",
      "profileId": "assistant-default",
      "preferredLogicalModelId": "core"
    }
  ]
}
```

`defaultAgentId` is the shared default for warm Sandbox supply and task launch when no explicit or User choice exists; `null` explicitly declines a Workspace default so Server fallback may apply. An Agent binding may select a profile, override model preference and admission, add Skills and MCP entries, extend sandbox declarations, and bind reusable credential requirements. Workspace sandbox extensions may declare only reusable requirements, never a direct concrete grant.

Authored Workspace roots are relative `host-dir` declarations with `read-only` or `read-write` access and remain loadable. Configuration operations refuse their work-slot materialization in this release; only credential-free remote Git sources can be materialized, and work without a source input still runs. `createIfMissing` is valid only for a read-write root. `workspace.assistant.repositoryInspection` remains loadable as inert authored configuration after removal of the host reader. The Assistant's repository inspection target is a selected Gateway vendor MCP read or a Task handoff.

`channels` is optional and accepts only `"off"`. The Workspace then refuses every Channel of every member at once. Any active member can set it with the operation `workspace.update` and `channels` set to `"off"`. Allowing Channels again, with `"on"`, needs the right to configure the Workspace. If OpenKit recorded a request to refuse but could not store the setting, the Workspace still refuses Channels, also after a restart, until `workspace.update` succeeds with `"off"` or `"on"`. If OpenKit could not confirm that it saved the request itself, the error says so. The Workspace refuses Channels then too, but possibly only until OpenKit stops, so send the refusal again. Restoring one Workspace keeps a present refusal, also when the backup allowed Channels or when the current settings or the records of the Workspace cannot be read. Restoring the whole deployment uses the setting in the backup. A person must reconnect the program and confirm the Channel again before it can send or receive messages.

### Named Thread Access

The Workspace `policy` revision stores the common version-one Policy document for shared-Thread privacy boundaries and exact human or Agent-process permissions. `workspace.settings/default` does not hold it: schema version 2 forbids a `policy` field (`packages/config-schema/src/config-kinds.ts`). `workspace.resource-access-apply` publishes the revision (`apps/nanocore/src/policy/resource-policy-requests.ts`). Use the reviewed request and confirmation commands to change it. Generic configuration writes cannot put `policy` on the settings document. Membership, credentials and private-Thread audiences remain separate requirements. A managed Thread with no permission statements remains closed; explicit boundary removal is a separate reviewed change.

Use `openkit ops describe workspace.resource-access-request`, then submit a new request on a Thread you can use. Replace `WORKSPACE`, `REQUEST-THREAD`, `RESOURCE-THREAD` and `USER` with current identifiers and `UNIQUE-UUID` with a new command request identity. The target must be a shared Thread in the same Workspace; creation captures only the terms and grants no access. Replace the example authored time with the current time; confirmed apply stamps the actual deciding human author and authority. The replacement document contains only this Thread, including its explicit boundary; null explicitly removes that boundary.

```bash
printf '%s' '{"workspaceId":"WORKSPACE","threadId":"REQUEST-THREAD","requestId":"UNIQUE-UUID","change":{"resource":{"family":"thread","id":"RESOURCE-THREAD"},"replacement":{"schemaVersion":1,"statements":[{"author":{"kind":"human","id":"USER"},"authority":{"kind":"human","userId":"USER"},"authoredAt":"2026-10-19T00:00:00.000Z","state":"active","lifetime":{"anchor":{"owner":{"kind":"workspace","workspaceId":"WORKSPACE"},"kind":"workspace","id":"WORKSPACE"}},"id":"thread-boundary","kind":"managed-boundary","scope":{"subjects":[],"actions":[],"resources":[{"kind":"container","container":{"owner":{"kind":"workspace","workspaceId":"WORKSPACE"},"kind":"thread","id":"RESOURCE-THREAD"}}]}},{"author":{"kind":"human","id":"USER"},"authority":{"kind":"human","userId":"USER"},"authoredAt":"2026-10-19T00:00:00.000Z","state":"active","lifetime":{"anchor":{"owner":{"kind":"workspace","workspaceId":"WORKSPACE"},"kind":"workspace","id":"WORKSPACE"}},"id":"thread-read","kind":"permission","scope":{"subjects":[{"kind":"human","id":"USER"}],"actions":["thread.read"],"resources":[{"kind":"container","container":{"owner":{"kind":"workspace","workspaceId":"WORKSPACE"},"kind":"thread","id":"RESOURCE-THREAD"}}]},"effect":"allow","grant":{"kind":"ordinary"}}]}}}' | openkit ops call workspace.resource-access-request --input -
```

Inspect the returned request `id` and captured `change.expectedRevision`. A current Workspace Policy administrator or deployment administrator reviews it through the existing `approval.respond` command. Read that command's current schema with `openkit ops describe approval.respond`; approve only the exact captured terms. Approval alone changes no assignment. Then use the same approval request identity with distinct confirmation:

```bash
printf '%s' '{"workspaceId":"WORKSPACE","threadId":"REQUEST-THREAD","approvalRequestId":"APPROVAL-REQUEST","confirmation":"APPLY WORKSPACE RESOURCE POLICY"}' | openkit ops call workspace.resource-access-apply --input -
```

Check `savedRevision` and `reloadStatus` separately. Only an applied reload changes future checks. A stale revision, lost requester rights or revoked deciding credential refuses the change. After an uncertain result, inspect saved and effective configuration and the existing request outcome; do not replay a consumed approval. Narrowing reduces `scope.actions` in the permission statement; last-grant revocation retains only the `managed-boundary` statement in `replacement.statements`; explicit boundary removal uses `replacement: null`. Each change needs a new reviewed request.

For an Agent assignment, keep `scope.subjects: [{"kind":"human","id":"RESPONSIBLE-USER"}]` and use `grant: {"kind":"agent-process","agentId":"REGISTERED-AGENT"}`. A human grant does not become an Agent grant. The actual AgentSession is a mapped process, not the stored Policy subject.

Export retains current effective boundaries and refuses saved/effective disagreement and a managed entry without its included canonical shared Thread. Source principals in that document do not grant target membership. Ordinary import does not publish those bindings.

## User preferences (`user.preferences/default`)

User configuration stores personal preferences and never modifies shared Workspace state.

```jsonc
{
  "schemaVersion": 1,
  "workspaces": [
    {
      "workspaceId": "ws_123e4567-e89b-57d3-a456-426614174000",
      "agentId": "agent_pi",
      "profileId": "default",
      "logicalModelId": "core",
      "internalRoles": [
        {
          "roleId": "assistant",
          "profileId": "assistant-default",
          "logicalModelId": "core"
        }
      ]
    }
  ]
}
```

These values win over Workspace and Server defaults for the current User but lose to an explicit request or current Coordinator choice when admitted by the owning command. User configuration cannot publish Provider routes, shared Agent extensions, Vault grants, or Workspace policy.

## Optional GitHub Credential Example

For an Agent explicitly selected for Git or code-host work that needs a read-only GitHub token in its runtime environment, add this declaration to its `sandbox.credentialDeclarations` and bind the requirement in that Workspace's Agent binding:

```jsonc
{
  "id": "github_token",
  "requirementId": "github-token",
  "purpose": "GitHub repository access",
  "required": true,
  "visibility": "runtime-env",
  "targetEnvVarName": "GITHUB_TOKEN"
}
```

```jsonc
{
  "requirementId": "github-token",
  "vaultGrantId": "grant_product_github"
}
```

## Credential Requirements and Vault Scope

The same Agent Manifest can be used by many Workspaces with different accounts and permissions. A manifest declares a stable `requirementId`, and each Workspace Agent binding maps it to that Workspace's `vaultGrantId`. A required missing binding fails Agent setup; an optional missing binding is omitted. The worker sees only the configured target such as an environment variable, file, or Provider attachment and does not see the Workspace's routing decision.

Secret material never belongs in JSONC. Each owner database holds its Vault references and encrypted values. A Vault use records one attempt. Check the delivery proof before concluding that the value arrived, and the holder end proof before concluding that a Worker or connection program has stopped.

### Review And Narrow A Workspace Grant

A deployment administrator creates, rotates, grants, and narrows Workspace secrets (`vault.secret-create`, `vault.secret-rotate`, `vault.grant-create`, `vault.grant-narrow`, `vault.reference-rebind`). The Workspace owner and deployment administrators can inspect withdrawal impact (`vault.withdrawal-preview`) and withdraw Workspace secrets and grants in the ordinary way (`vault.secret-revoke`, `vault.grant-revoke`), or perform an emergency withdrawal of a Workspace secret (`vault.secret-emergency-revoke`) from a signed-in human session. A deployment administrator can also do each of these withdrawals and the preview with an administrator Token that has the operations delegation. The server owner turns the delegation on with `token.set-delegation` (the ID of the administrator Token as `tokenId`, and `enabled: true`), in the Web or with the original bootstrap credential, so an emergency withdrawal needs no browser. A User or Workspace Token whose person has the right receives `403 human_session_required` for the emergency withdrawal. Read the exact operation schema before a change, then review the current non-secret inventory:

```bash
scripts/openkit ops describe vault.grant-create
scripts/openkit ops describe vault.grant-narrow
printf '%s' '{"workspaceId":"<workspace-id>"}' | scripts/openkit ops call vault.grant-list --input -
```

Replace placeholders with retained identities from the supported inventory. Review the reference, target Agent, target AgentSession, capability, visibility, lifetime, expiry and status. An omitted target adds no restriction. Creation can restrict Agent and AgentSession exactly. A gateway-only capability target is either `mcp.list-tools` or `mcp.call-tool`; it does not replace MCP tool Policy. Runtime-env accepts only the supported GitHub token path and rejects capability targets. This surface issues Workspace-lifetime grants; expiry can bound that lifetime further.

To reduce an existing supported grant to one Agent, submit its exact identity and the new restriction:

```bash
printf '%s' '{"workspaceId":"<workspace-id>","grantId":"<grant-id>","constraints":{"targetAgentId":"<agent-id>"}}' | scripts/openkit ops call vault.grant-narrow --input -
```

Every supplied constraint must retain or reduce authority, and at least one must reduce it strictly. A target already set cannot be cleared or changed. Expiry must be a canonical future UTC timestamp no later than the old expiry. Paths must stay within the old path set. Missing, inactive, expired, imported or unsupported authority cannot be revived through narrowing. Narrowing returns the revoked original and its fresh replacement. Bind the replacement explicitly through the existing Workspace credential binding or selected MCP catalog binding, then validate and reload that configuration. Existing bindings stay on the revoked grant until this change; no running environment is repaired automatically. Narrowing and grant revocation need no material access and work while the Vault is locked.

If a response is lost, inspect `vault.grant-list` and `audit.server-list` before a new request. The narrowing Audit event identifies the original grant resource and the replacement grant. Do not retry a mutation to discover whether it happened. A retry against the revoked original returns conflict. To end future use without stopping running Workers, call `vault.grant-revoke` or `vault.secret-revoke` with the exact Workspace and target identities; ordinary revocation and narrowing stop no Worker and return `keptByTurns` (`{ turns, hiddenCount, complete }`) naming visible Turns whose Worker already has a handed-out value, counting unreadable Threads, and indicating whether inspection was complete. `vault.secret-revoke` also accepts `unbound` references and reports `storedValueErased` and any known `providerRevocationUrl`. When a secret may have leaked and running holders must be stopped, call `vault.secret-emergency-revoke` from a signed-in human session or with an administrator Token that has the operations delegation (or `vault.login-quarantine` for a personal Login, or `vault.binding-revoke` for one Worker binding): OpenKit stores the withdrawal and a durable stop wish, waits up to 60 seconds for stop proofs, and returns HTTP 200 with `stoppedTurns` and `stillMayHave` (`{ turns, hiddenCount, complete }`). If any holder remains in `stillMayHave`, Core keeps stopping them across Host reconnects and restarts; read `vault.withdrawal-preview` to see who still holds the value, and rotate or revoke the secret at its external provider. User/Agent grant requests, approval workflow and cross-scope review remain governed through `vault.grant-request` and `vault.grant-issue`.

## Activation

After applying a revision, check the activation result and read back the current document. New work uses the active configuration. A running Turn keeps the settings captured at admission. Changes to Boot require a process restart.

## Validation and Editing

Use **Settings → Configuration** or `config.list` to identify the owning scope and key. Keep the document and `readSet` from `config.read`. Preserve unrelated fields and validate the edited text with `config.validate` using the original `currentRevisionId` as `expectedRevisionId`. Require a valid result and a `currentReadSet` equal to the one you kept. Review the warnings and candidate dependencies. Submit the same text to `config.apply` with the candidate `readSet` as `expectedReadSet`. On a conflict, read the current document and review the change again. Use `openkit ops describe config.apply` for the exact request.

For `config.bundle-apply`, preview with `dryRun: true` and the current `expectedReadSets` indexed by exact member key. Inspect each change and its dependencies. To commit, keep the reviewed manifest, files and bindings, use the returned candidate sets under the same keys and include the preview’s `reviewDigest`. If the outcome is unknown, retry the identical commit with its original request ID.

## Model Not In models.dev

Select `model-catalog/default` in the Server scope. Use the [configuration workflow](#validation-and-editing) to add metadata for the exact Provider and model.

For example, with a Provider whose `vendor` is `openai`, add the exact native model ID under that vendor:

```jsonc
{
  "schemaVersion": 1,
  "providers": {
    "openai": {
      "models": {
        "operator-confirmed-model": {
          // Illustrative values: replace with limits verified for your actual model.
          // Reasoning effort notes belong in comments; there is no effort-enum field.
          "limit": { "context": 256000, "output": 8192 },
          "reasoning": true,
          "tool_call": true,
          "modalities": { "input": ["text"], "output": ["text"] },
          "cost": { "input": 1, "output": 2, "cache_read": 0.1, "cache_write": 1 }
        }
      }
    }
  }
}
```

The outer key is exactly the profile's `vendor`, or its `id` when `vendor` is absent. Model keys must exactly match the profile's native IDs; no alias or namespace stripping occurs during extension lookup. For the shipped Codex subscription template using `vendor: "openai_codex"` and `models: ["openai-codex/operator-confirmed-model"]`, use `openai_codex` as the outer key and the prefixed model ID as the inner key. A profile authored with vendor `openai-codex` instead needs that exact outer key; extension lookup does not normalize the two spellings. Preserve the profile's existing account-slot binding. Author deployment operating limits here even for upstream-listed models; no hidden subscription-family cap overrides composition. Remove superseded profile context and output leaves so the extension is inherited; retained profile output limits still reserve space in the compaction fit check. Author the deployment's own context and output limits in that extension. Do not copy an upstream snapshot value as if it were a contract.

1. Save the catalog metadata, then add the same native ID to the intended Provider's `models` array. No profile `modelMetadata` patch is needed unless that profile needs a more specific override. Existing entries may remain alongside the new model.
2. In `gateway/default`, add or select a logical model whose route names that Provider's `id` and exact `providerModel`. Set its required compaction threshold so threshold plus output reserve fits the effective context; the threshold plus the output reserve must fit the effective context owned by that catalog entry.
3. Validate and apply each reviewed change. Check the active route and credential supply before selecting the logical model.

Precedence is vendored snapshot → extension catalog → profile `modelMetadata`, leaf by leaf. Explicit `false`, zero costs and empty modality arrays override inherited values; omitted leaves inherit, and arrays replace. Costs are optional USD-per-million-token hints, not invoices. `family` is optional; a logical model without a known family can have only one route. The schema refuses invalid limits and negative costs, and ignores an unknown field with a warning. An unused catalog entry does not expose a model, grant credentials, or add a route.

On a validation error, correct the named field and validate again. If removal leaves a model without a known context, supply its context or remove its Provider and Gateway references.

## Governed Policy Changes

Use the Server Policy operations for the shared Policy. The document carries `schemaVersion: 1` and a `statements` array. Core derives the revision from the content.

A new installation has no statements. While nobody has written a Policy, the shipped defaults let the Assistant answer in private Threads and in Threads that the whole Workspace sees. The first Policy that takes effect ends them, and keeps only those whose statement it contains. [Where The Assistant Answers](getting-started.en.md#where-the-assistant-answers) explains how to keep them.

A restriction of `vault.read` also covers `vault.reveal`. To forbid only the showing, restrict `vault.reveal`.

Use the existing configuration proposal operation with `targetFamily: "policy"` and `targetId: "server"`. Supply the exact current file revision, the proposed collection and a rationale. While the shipped defaults apply, the candidate names in `shippedDefaults` which of them it keeps and which it ends. Preparation adds the `security-investigation` agent-principal to the first Policy when it is missing. Inspect the immutable candidate in its private administration Thread. Nothing in it is active until apply. Apply that exact candidate with explicit human confirmation through the existing configuration apply operation. Current deployment-admin authority is required at both steps. Generic configuration-file updates refuse Policy collection changes. Added or changed noninactive bindings also require current access to their input Workspace at both steps. If that Workspace closes after proposal, application refuses the candidate without writing it. Inspect current authority and create a new proposal after resolving the cause.

The candidate labels only the same author's supported passive observation reduction or withdrawal as narrowing. A changed participant, withdrawn gate, longer lifetime or unproved change is widening. The classification does not bypass explicit human application.

Check the active Policy revision. If the result is uncertain, inspect the existing candidate and its outcome before considering a new request.

This slice supports human-authored I16 gates and completed observations with exact Workspace Tool scopes. Shadow gates retain evidence and cannot change the result. Advice and transform cannot activate until safe output has a retained reference. Finite-use observations cannot activate. The additive agent subset supports only an explicitly human-approved deciding gate for I16; it grants no general Agent authority. Goal and ordinary Tool permission activation remain with their native owners. New Goal-domain and agent-principal declarations arrive additively with their consumers. A software update does not replace explicit human activation. The v1 contract fixes inputs and outputs by mode; do not supply point, inputContract or outputContract selectors. Candidate diff and classification are computed from the pinned candidate and base, not saved as independent fields.

For an agent gate, first propose the active `agent-principal` declaration and a `shadow` binding through the same human-confirmed configuration path. The declaration names its Agent id, creator, responsible human and single responsibility reference; Core stamps the real creator and preserves it on later edits. Its scope names that Agent and the exact Tool action/resources; its current human chain must remain authorized. The binding uses `participant: {kind: "agent", id: "AGENT-ID", version: "EXACT-DECLARATION-DIGEST"}`. Native preparation aligns a reference to that same submitted declaration with its stamped candidate bytes. Inspect the returned candidate before confirmation.

Run the exact shadow case and inspect its gate decision through `permission.workspace-list` and linked Audit. `permission.decision-read` gives one decision; with a current administrator credential it also says for each Policy statement that the decision names whether its text is still the same, has changed or is gone. A shadow assessment does not block or grant the Tool call; ordinary authority and human approvals still apply. Then submit a separate human-confirmed candidate changing only that binding to `active`. Activation requires completed evidence for the same shadow content; changed scope, participant, timeout or other terms need new shadow evidence. The gate returns allow, deny or escalation with a bounded assessment; Kernel admission and human-only approvals remain mandatory. Removing or deactivating the declaration, breaking its responsibility chain or losing current human authority suspends its use. Advice and transform remain inactive.

A participant timeout or unavailable result uses its declared behavior and defaults to a human Pending Request. A response rechecks the original proposal and current authority. Changed Policy, input or authority requires a fresh decision. Observation failure after a settled Tool call cannot change that call's known result or authorize a retry.

### Goal-Domain Delegation

The responsible person grants, replaces or withdraws a Goal's `delegation` (`rootCardId`, typed `scope` and optional `notAfter`) directly on `goal.create` or `goal.intent.revise`; do not create a generic Policy configuration candidate to issue or edit a Goal delegation. Native Goal capture records the delegation in the Goal transaction with its five-field `source` (`workspaceId`, `goalId`, `intentRevision`, `commandRequestId` and `rootCardId`), and generic Server Policy candidates refuse `kind: "delegation"` writes while preserving existing Goal-owned delegations. Task dispatch, launch and Worker effect checks intersect the responsible person's current authority, the active Goal delegation (including live card ancestry and `notAfter`) and the Task's declared resources; prohibitions and human-only effect approvals remain mandatory. Withdrawing or replacing the delegation, expiry, Goal pause or closure, or lost human authority ends dependent access immediately. Inspect `goal.read`, `permission.workspace-list` and linked Audit before retrying after a denied or failed call.

## MCP Tool Supply And Permissions

Keep exact selected Tool names in the MCP binding's `allowedTools`. Binding requests and retained bindings no longer accept `approvalRequiredTools` or `deniedTools`. Do not copy these lists into a grant or edit the common Policy collection through a generic file update.

A human administrator uses the existing full Policy configuration candidate and confirmation to add an ordinary `prohibit` or `require_approval` statement for an exact Workspace, server and Tool. Use the private administration conversation's `administration.configuration.propose` Tool to prepare the full candidate. Inspect the public `administration.configuration-apply` command with `openkit ops describe` before human confirmation. Preserve all existing statements in the proposed document. Use the current base revision and confirm the exact returned candidate. Proposal and apply validate the current observed Tool name; they retain no schema pin. The first subset uses a Workspace anchor without finite uses. Supply, current credential authority, Goal/Task bounds and final Kernel checks remain required; a human approval cannot override a prohibition or absent supply.
