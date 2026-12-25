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

1. `docs/core/mediation.md` redefines `Model Route` so each explicit member names either one Provider Profile and one provider-native model or another Logical Model, with a per-layer routing strategy, fixed configuration snapshot per invocation, and fixed root Logical Model ID and capability contract per internal-role run or worker Turn. This replaces the prior flat concrete-only `Model Route` clause.
2. `docs/core/contract-evolution.md` and `packages/config-schema/src/schema-evolution.ts` register `gateway.routing.v1` as an active required feature supported only by the Gateway configuration reader.
3. `packages/config-schema/src/gateway.ts` requires `gateway.routing.v1` on `GatewayConfigSchema`, allows empty chat `routes: []`, validates directed acyclic nested `logicalModelId` references, bounds the complete expanded plan of any Logical Model that references another Logical Model at `GATEWAY_MAX_NESTED_PLAN_ENTRIES` (`256`, counted by memoized addition without expanding the tree; may be raised later, never lowered; direct-only Logical Models stay unbounded so migrated flat files remain valid), replaces chat `routing.autoFailover` with `routing.strategy` (`order` default, `manual`, `rotate`, `smart`) and `manual`-only direct member `routing.pick`, explicitly refuses residual chat `autoFailover`, and leaves `transcription` unchanged.
4. NanoCore runs one serialized startup migration (`prepareGatewayConfigForStartup`) under the instance `DataRootLock` before the first runtime configuration read, converting `autoFailover: false` to `strategy: "manual"` and `autoFailover: true` or omitted routing to `strategy: "order"` while preserving comments, member order, names, bindings, and extensions. Reload and validation stay read-only.
5. Prompt-cache stickiness is process-local in-memory LRU (max 1024 entries, cleared on restart) shared across all strategies and evicted immediately when a sticky target fails (`B-R2-1`). Concrete route cooldowns are capped by Core (`GATEWAY_ROUTE_COOLDOWN_MAX_MS`, 15 minutes) and invalidated immediately when the account, API key, or endpoint behind the Provider Profile changes. Agent `allowedLogicalModelIds` and Server or Workspace Policy restrictions apply across nested logical model hops just as for direct names.

## Premises

1. Consumers should select stable logical model names while the Gateway alone chooses concrete routes, retry, failover, and cache-window stickiness.
2. Retained `gateway.jsonc` files must carry forward authored members, order, comments, and bindings without data loss (`DA-1`, `DA-2`), while older readers must fail closed on the new format.
3. Future routing strategies can extend the closed `routing.strategy` enum without a new `requiredFeatures` marker because older `gateway.routing.v1` readers fail closed on unknown enum values; any optional sibling field that alters strategy or failover semantics requires a new registered required feature.

## Effects

- `docs/core/mediation.md` (`Model Routing`, `Model Route` paragraph): updated to allow concrete or nested Logical Model route members, per-layer strategy, and per-invocation snapshot pinning.
- `docs/core/contract-evolution.md` (`Required Feature Registry`): added active row `gateway.routing.v1`.
- `packages/config-schema/src/schema-evolution.ts`: registered `gateway.routing.v1` in `REQUIRED_FEATURE_REGISTRY` and exported `GATEWAY_ROUTING_FEATURE`.
- `packages/config-schema/src/gateway.ts`: updated `GatewayConfigSchema`, `GatewayLogicalModelSchema`, `GatewayChatRoutingSchema`, and `GatewayChatRouteMemberSchema` for `gateway.routing.v1`; retired chat `routing.autoFailover`; kept `GatewayConfigLegacySchema` solely for the accepted one-way startup migration; left `GatewayTranscriptionSchema` unchanged.
- `packages/config-schema/README.md`: documented closed strategy enum evolution versus new `requiredFeatures` gating.
- `packages/app-api-schemas/src/diagnostics.ts`, `apps/nanocore/openapi/app-api.openapi.json`, `scripts/operation-stability.json`, and `release-notes/v0.2.0-breaking-list.txt`: projected `routing` (`strategy`, optional `pick`) and concrete or nested logical route members on `diagnostics.app` in place of chat `autoFailover`.

## Reasoning

Composing logical routes in layers separates stable user-facing names from provider and account pools without inventing synthetic mapping tables or rewriting user files on login. Gating the new chat routing semantics behind `gateway.routing.v1` preserves `schemaVersion: 1`, ensures older readers fail closed, and allows a single serialized AST-preserving startup migration for existing installations. Keeping prompt-cache stickiness built in across all strategies and purely in memory preserves warm upstream caches without adding unwarranted durable state.
