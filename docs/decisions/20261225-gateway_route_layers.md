---
status: Accepted
id: gateway_route_layers
date: "2026-12-25"
level: L2
decider: Engineer
ruling: "ENG-ROUTE-L2-SIGN-1218 of 2026-12-18 (signed R2 specification for layered Model Routes, gateway.routing.v1 format, and one-way startup migration); SUP-FIRST-RUN-ROUTES-1225 and SUPERVISOR approval of Core texts on 2026-12-25; format seat 28e5fe96 approval on 2026-12-25"
discussion: "Gateway route layers R2 specification, review REV-GATEWAY-ROUTE-LAYERS-R2 (B-R2-1, B-R2-2, B-R2-3), and pre-build format plan plan-gateway-route-layers-1225.md"
supersedes: none
---
# Layered Model Routes and gateway.routing.v1 Configuration Format

## Question

How should OpenKit represent multi-layer Logical Model routes, per-layer routing strategies, empty logical routes, and shared cache-window stickiness in Core truth and retained `gateway.jsonc` files without breaking existing authored configurations or permitting silent reinterpretation by older readers?

## Options

- Keep flat concrete-only `Model Route` arrays with a boolean `routing.autoFailover` switch and add per-route `stays` switches plus persisted 30-day route affinity storage. Rejected. Flat arrays cannot compose stable consumer names over multi-account or multi-provider pools, per-route `stays` options break cache-window stickiness across strategies, and 30-day persisted affinity violates `DA-3` for 5-minute to 1-hour upstream prompt caches.
- Introduce layered `Model Route` members (either concrete `(providerProfileId, providerModel)` or nested `logicalModelId`), allow empty `routes: []`, replace chat `routing.autoFailover` with closed per-layer `routing.strategy` (`order`, `manual`, `rotate`, `smart`) plus `manual`-only `routing.pick`, gate the format with `requiredFeatures: ["gateway.routing.v1"]` under `schemaVersion: 1` with a one-way startup migration, and keep cache-window stickiness as an in-memory Gateway-wide mechanism across all strategies. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, `D-P8`, `D-P13`, `D-P15`; `AGENTS.md` `DA-1`, `DA-2`, `DA-3`, `Q-2`, `Q-5`, `P-12`.

## Choice

1. `docs/core/mediation.md` redefines `Model Route` so each explicit member names either one Provider Profile and one provider-native model or another Logical Model, or declares a shipped tier selection (`routes: "shipped"`) computed on read from connected official Providers without rewriting authored configuration, with a per-layer routing strategy, fixed configuration snapshot per invocation, and fixed root Logical Model ID and capability contract per internal-role run or worker Turn. `A-MED-41` enforces that a shipped tier selection uses only connected Provider Profiles at their official endpoint and never reaches a custom or local address without an authored route member.
2. `docs/core/contract-evolution.md` and `packages/config-schema/src/schema-evolution.ts` register `gateway.routing.v1` as an active required feature supported only by the Gateway configuration reader.
3. `packages/config-schema/src/gateway.ts` requires `gateway.routing.v1` on `GatewayConfigSchema`, allows empty chat `routes: []` and `routes: "shipped"` strictly on the closed shipped tier set `GATEWAY_SHIPPED_TIER_IDS` (`pro`, `core`, `flash`, `lite`; forbidding `routing.pick` on `"shipped"`), validates directed acyclic nested `logicalModelId` references, bounds the complete expanded plan of any Logical Model that references another Logical Model at `GATEWAY_MAX_NESTED_PLAN_ENTRIES` (`256`, counted by memoized addition without expanding the tree; may be raised later, never lowered; direct-only Logical Models stay unbounded so migrated flat files remain valid), replaces chat `routing.autoFailover` with `routing.strategy` (`order` default, `manual`, `rotate`, `smart`) and `manual`-only direct member `routing.pick`, explicitly refuses residual chat `autoFailover`, and leaves `transcription` unchanged.
4. Read-time shipped tier expansion (`apps/nanocore/src/llm/shipped-tier-expansion.ts`) matches connected official profiles via the transport's own `readProviderAdapterId` (`apps/nanocore/src/providers/profile-capabilities.ts`) and stock provider official URLs (`apps/nanocore/src/llm/stock-providers.ts`, shared directly with `PiAiGatewayClient` so there is no second URL list). As a cost choice (not a Core invariant), included subscription accounts come strictly before pay-per-token API key profiles: across distinct provider names (`openai-codex` before `openai`) the shipped tier table holds that order, and within a shared provider name (such as `xai`) expansion orders subscription profiles strictly before API key profiles, then by deterministic `compareCodeUnits(profile.id)`, emitting synthetic `shipped:<profileId>:<providerModel>` member IDs without rewriting `gateway.jsonc`. Only connected official members contribute to a shipped tier's contract (a disconnected Provider is not a member of a computed tier), while a running Worker Turn keeps its starting capability contract via pinned limits and pinned context-window admission so a smaller-context Provider connecting mid-Turn is neither selected for that Turn nor able to fail it. For Agents using their own Codex runtime-token login (`resolveHarnessLogicalModelCatalog`), shipped tier expansion considers only official `openai-codex` OAuth profiles so other configured Providers do not poison harness resolution. Empty shipped expansions explain which providers were looked for in readiness, setup diagnostics, and 503 unavailability responses (including when the empty tier sits behind another Logical Model), while `diagnostics.app` shows present expanded members and every expanded member passes Policy and Agent allowlist checks at call time.
5. NanoCore runs one serialized startup migration (`prepareGatewayConfigForStartup`) under the instance `DataRootLock` before the first runtime configuration read, converting `autoFailover: false` to `strategy: "manual"` and `autoFailover: true` or omitted routing to `strategy: "order"` while preserving comments, member order, names, bindings, and extensions. Reload and validation stay read-only.
6. Prompt-cache stickiness is process-local in-memory LRU (max 1024 entries, cleared on restart) shared across all strategies and evicted immediately when a sticky target fails (`B-R2-1`). Concrete route cooldowns are capped by Core (`GATEWAY_ROUTE_COOLDOWN_MAX_MS`, 15 minutes) and invalidated immediately when a new sign-in (tracked by a process-local monotonic `loginGeneration` that stays stable across OAuth token refreshes), API key, or endpoint behind the Provider Profile changes. Agent `allowedLogicalModelIds` and Server or Workspace Policy restrictions apply across nested logical model hops just as for direct names.

## Premises

1. Consumers should select stable logical model names while the Gateway alone chooses concrete routes, retry, failover, and cache-window stickiness.
2. Retained `gateway.jsonc` files must carry forward authored members, order, comments, and bindings without data loss (`DA-1`, `DA-2`), while older readers must fail closed on the new format.
3. Future routing strategies can extend the closed `routing.strategy` enum without a new `requiredFeatures` marker because older `gateway.routing.v1` readers fail closed on unknown enum values; any optional sibling field that alters strategy or failover semantics requires a new registered required feature.

## Effects

- `docs/core/mediation.md` (`Model Routing`, `Model Route` paragraph and `A-MED-41`): updated to allow concrete, nested Logical Model, or shipped tier route selections, per-layer strategy, per-invocation snapshot pinning, and the official-endpoint-only shipped tier invariant (`A-MED-41`).
- `docs/core/contract-evolution.md` (`Required Feature Registry`): updated active row `gateway.routing.v1` to include shipped tier routes.
- `packages/config-schema/src/schema-evolution.ts`: registered `gateway.routing.v1` in `REQUIRED_FEATURE_REGISTRY` and exported `GATEWAY_ROUTING_FEATURE`.
- `packages/config-schema/src/gateway.ts`: updated `GatewayConfigSchema`, `GatewayLogicalModelSchema` (including `routes: "shipped"` on `GATEWAY_SHIPPED_TIER_IDS`), `GatewayChatRoutingSchema`, and `GatewayChatRouteMemberSchema` for `gateway.routing.v1`; retired chat `routing.autoFailover`; kept `GatewayConfigLegacySchema` solely for the accepted one-way startup migration; left `GatewayTranscriptionSchema` unchanged.
- `apps/nanocore/src/llm/stock-providers.ts`, `apps/nanocore/src/llm/shipped-tier-expansion.ts`, `apps/nanocore/src/llm/logical-models.ts`, `apps/nanocore/src/providers/profile-capabilities.ts`, `apps/nanocore/src/bootstrap/readiness.ts`, and `apps/nanocore/src/llm/gateway-execution.ts`: shared official-endpoint lookup with `PiAiGatewayClient`, read-time shipped tier expansion with subscription-before-API-key cost order, and empty-shipped explanations on readiness, setup diagnostics, and 503 errors.
- `packages/config-schema/README.md`: documented closed strategy enum evolution versus new `requiredFeatures` gating.
- `packages/app-api-schemas/src/diagnostics.ts`, `apps/nanocore/openapi/app-api.openapi.json`, `scripts/operation-stability.json`, and `release-notes/v0.2.0-breaking-list.txt`: projected `routing` (`strategy`, optional `pick`) and concrete or nested logical route members on `diagnostics.app` in place of chat `autoFailover`.

## Reasoning

Composing logical routes in layers separates stable user-facing names from provider and account pools without inventing synthetic mapping tables or rewriting user files on login. Gating the new chat routing semantics behind `gateway.routing.v1` preserves `schemaVersion: 1`, ensures older readers fail closed, and allows a single serialized AST-preserving startup migration for existing installations. Keeping prompt-cache stickiness built in across all strategies and purely in memory preserves warm upstream caches without adding unwarranted durable state.
