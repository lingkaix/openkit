---
status: Accepted
id: s2_runtime_config_spine
date: "2026-12-28"
level: L2
decider: Engineer
ruling: "ENG-POLICY-ONE-TRUTH-1228, ENG-SWITCH-GRANULARITY-1228, ENG-NO-CEILING-FILE-1228, ENG-FORMAT-OCP-1228, S2-ed238d760643.md (§§4.6-4.8, 5.3-5.5), S2-format-verdict-r1.md"
discussion: "S2-ed238d760643.md, S2-format-verdict-r1.md, S2-build.md"
supersedes: "legacy:docs/specs/20260628-nanocore_config_identity_contract.md"
---

# Unified SQLite runtime configuration spine, activation horizons, and read-only boot contract (S2)

## Question

How should every runtime-written configuration kind across Server, Workspace, and User scopes be stored, validated, published, cached, switched at execution boundaries, exported as portable setup bundles, and converted from admitted v0.2.0 a1 Data Roots without file-versus-reload split state, persisted-but-inactive outcomes, or Core writing bootstrap files?

## Options

- Keep file-backed JSONC configuration (`config/server.jsonc`, `config/providers/*.provider.jsonc`, `config/agents/*.agent.jsonc`, `workspaces/<id>/config/*.jsonc`, `users/<id>/config/user.jsonc`, `catalog/catalog.json`, `local-ai/state.json`, and subscription account files) with post-write `runtime.reload`. This preserves file-versus-reload drift, leaves persisted-but-inactive outcomes possible, blocks independent per-key concurrent edits, mixes bootstrap listener settings with runtime settings, and forces Core to mutate operator-owned files.
- Create separate bespoke SQLite revision tables per configuration kind with untyped JSON blobs for authority-bearing fields. This duplicates common CAS/revision/audit/idempotency logic across 13 kinds and violates normalized relational storage for required semantics.
- Separate read-only process bootstrap (`config/boot.jsonc`, `BootV1`) from runtime-written configuration, unify all 13 non-Policy runtime-written kinds on a single normalized SQLite spine (`config_revisions`, `config_heads`, and per-kind relational body tables) keyed by `K = (scope_kind, owner_id, kind, instance_id)` across Server (`C`), Workspace (`W`), and User (`U`) databases, enforce four explicit activation horizons plus consecutive-Turn continuity (`ENG-SWITCH-GRANULARITY-1228`), and convert admitted v0.2.0 a1 roots in isolated stopped staging with Light App snapshot resealing.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8, D-P11, D-P13, D-P15; Storage `A-STO-43`, `A-STO-124`; Policy `A-POL-33`, `A-POL-34`; Contract Evolution `A-EVO-15` through `A-EVO-17`; Rulings `ENG-POLICY-ONE-TRUTH-1228`, `ENG-SWITCH-GRANULARITY-1228`, `ENG-NO-CEILING-FILE-1228`, `ENG-FORMAT-OCP-1228`; Format verdict `S2-format-verdict-r1.md` (R1 #1 through #6 plus shutdown fencing).

## Choice

Adopt the unified S2 runtime configuration spine, read-only `BootV1` contract, four-horizon switching semantics, Setup Bundle v1, and stopped a1 root conversion with all six R1 format corrections, and narrow `A-STO-43` in `docs/core/storage.md` so only read-only `config/boot.jsonc` remains a file-head exception.

1. **Read-only process bootstrap (`BootV1`) and listener-only TLS renewal:** `packages/config-schema/src/boot.ts` and `apps/nanocore/src/config/boot-config.ts` admit `config/boot.jsonc` read-only with closed `extensions: { schemaVersion: 1 }`, duplicate-key rejection, distinct listener ports, non-overlapping NanoHost slots, loopback enforcement in local mode, TLS half-pair refusal, `layout.json` `deploymentId` verification, refusal of unconverted mixed `server.jsonc`, and refusal of established server roots missing explicit mode. Core never writes `config/boot.jsonc`. `CoreListeners.renewTls()` (`apps/nanocore/src/bootstrap/listeners.ts`) and `runtime.tls-renew` (`packages/app-api-schemas/src/config-operations.ts`) renew same-path TLS certificates without touching SQLite configuration revisions.
2. **Unified normalized SQLite spine and kind descriptors:** `apps/nanocore/src/storage/schema/{config-spine,supply-catalog,provider-subscriptions,turn-config-refs}.ts`, `apps/nanocore/src/config/{config-spine-contract,config-spine-sql,config-kind-descriptors,config-service}.ts`, `apps/nanocore/src/catalog/supply-catalog-sql.ts`, `apps/nanocore/src/llm/provider-subscription-sql.ts`, and `apps/nanocore/src/local-ai/local-ai-config-sql.ts` store all 13 non-Policy standing kinds under `config_revisions` + `config_heads` with SQLite immutability and head-advance triggers, per-key CAS (`removed = 1` tombstones, recreate requiring exact removal revision, non-removable singletons), `request_key` replay surviving receipt pruning, length-prefixed subscription `instance_id` framing, lifted Provider `credentialSource`, required Workspace Data Source `displayName` and core `repository`, rejected Agent `runtime.command`, and located warnings for unknown descriptive extensions while failing closed on unknown authority extensions.
3. **Supply Catalog, Subscriptions, and Provider removal (R1 #2, #3, #5):** `supply_revision_versions` preserves V1 old exports when V2 is added inactive; MCP version digests include HTTP routing headers; `binding_revision` increments monotonically on every binding write, resets `personActions` on endpoint change or disabled restore, and verifies binding occurrence on admitted actions; operational `skill_candidates` (with submitter-enforced withdraw and atomic promote) and `supply_payload_state` (`retained | purged`, protecting both `baseDigest` and `candidateDigest` of proposed candidates) stay outside standing revisions; `provider_subscription_accounts` stores operational auth/quota state with zero `vault_reference_id` column and zero standing revisions on refresh; and `removeProviderProfileAtomic` revokes the exact `secretRef` inside the winning C transaction only, reports external backend erasure separately, keeps Gateway routes authored, and spares subscription and credentialless profiles.
4. **Activation horizons, caches, continuity, and Setup Bundle v1:** `apps/nanocore/src/config/config-view-cache.ts` provides commit-order Server snapshot swapping with fail-closed invalidation on unknown outcomes and generation-keyed Workspace/User LRU caching; `apps/nanocore/src/config/config-turn-continuity.ts` and `apps/nanocore/src/internal-agents/rolling-context.ts` enforce `ENG-SWITCH-GRANULARITY-1228` (`reuse-prefix`, `append-tail` without elevating untrusted material, `fresh-context`, or `refuse` on unprovable separation) plus metadata-only OTel correlation; and `apps/nanocore/src/config/config-bundle.ts` exports secret-free Setup Bundles with `{ unboundCredential }` placeholders and validates/applies them all-or-none in one scope after checking every member against Policy Kernel.
5. **Channel refusal shutdown fencing and stopped a1 conversion (R1 #1, #4, #6):** `apps/nanocore/src/workspace/{channel-refusal,workspace-operations}.ts` and `apps/nanocore/src/index.ts` fence new Workspace updates during shutdown, drain admitted updates, keep unrecorded live-only Channel refusal holds observable to block cutover, and enforce SQL-backed single-Workspace restore refusal preservation (`A-STO-124`) while preserving joined `029cc72f15` paths. `apps/nanocore/src/config/a1-root-converter.ts` converts stopped admitted v0.2.0 roots in isolated staging, strips retired `channels.discord` without logging values, rejects Agent `runtime.command`, and reseals retained Light App snapshots (`snapshots/<id>.{sqlite,json}`) with verified historical `definitions/<sha256>.json` under the same snapshot ID and new digest, resumable without duplicates.

## Premises

A-1. Closest repository examples (W-12): Sprint C scoped Policy revisions (`apps/nanocore/src/config/configuration-revisions.ts` in `48c748d0c980`) for single head pointer + immutable revisions + Policy Kernel authorization; Knowledge publication (`apps/nanocore/src/knowledge/`) for immutable history and transactional head advance; and Light App snapshot sealing (`apps/nanocore/src/generative-kernel/snapshots.ts`) for `snapshotFile` naming and SHA-256 verification. We adopted normalized relational tables and exact-owner helpers (`coreDbPath`, `userDbPath`, `workspaceDbPath`, `snapshotFile`) and rejected untyped JSON config blobs, file-reload dual writes, and Main-thread database handles.

A-2. Shared Drizzle migration journal numbering (`apps/nanocore/drizzle/{core,workspace}/`), `docs/core/retained-format-register.json`, `docs/INDEX.md`, `docs/core/truth-index.json`, `scripts/operation-stability.json`, OpenAPI, CLI bundle, and final deletion of `runtime-config-files.ts` / `runtime.reload` callers across the 74 existing test/app references are coordinated through `LINE-M`, `M6-CONVERGE`, and `LINE-Q` once `C-POLICY-BUILD` (`48c748d0c980`) and `S3-SPRINT` land on joined `dev`.

## Effects

- **Normative Core clauses:** `docs/core/storage.md` (`A-STO-43`) updated to narrow the file-head exception to read-only `config/boot.jsonc`.
- **Schemas and API contracts:** `packages/config-schema/src/{boot,config-kinds,config-bundle,index}.ts`, `packages/app-api-schemas/src/{config-operations,index}.ts`.
- **Relational storage schemas:** `apps/nanocore/src/storage/schema/{config-spine,supply-catalog,provider-subscriptions,turn-config-refs}.ts`.
- **Configuration, Supply, Subscription, Local AI, Listener, and Shutdown owners:** `apps/nanocore/src/config/{boot-config,config-spine-contract,config-spine-sql,config-kind-descriptors,config-view-cache,config-bundle,config-turn-continuity,config-service,a1-root-converter}.ts`, `apps/nanocore/src/catalog/supply-catalog-sql.ts`, `apps/nanocore/src/llm/provider-subscription-sql.ts`, `apps/nanocore/src/local-ai/local-ai-config-sql.ts`, `apps/nanocore/src/workspace/{channel-refusal,workspace-operations}.ts`, `apps/nanocore/src/bootstrap/listeners.ts`, `apps/nanocore/src/internal-agents/rolling-context.ts`, `apps/nanocore/src/index.ts`.
- **Enforcers:** `packages/config-schema/src/{boot,config-kinds,config-bundle}.test.ts`, `apps/nanocore/src/config/{boot-config,config-turn-continuity}.test.ts`, and `apps/nanocore/src/storage/{config-spine-sql,config-kind-descriptors,config-view-cache,config-bundle,config-service,a1-root-converter,supply-catalog-sql,provider-subscription-sql,local-ai-config-sql}.contract.test.ts`.

## Reasoning

Unifying all runtime-written configuration kinds onto a single validated SQLite spine eliminates file-versus-reload split state, guarantees atomic per-key publication and rollback with independent concurrency across keys, keeps operator-owned bootstrap files strictly read-only, enforces explicit activation horizons and consecutive-Turn continuity without elevating untrusted content, and preserves Channel refusal safety and Light App snapshot rollback across conversion and restore.
