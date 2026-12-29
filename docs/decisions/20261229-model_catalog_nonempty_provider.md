---
status: Accepted
id: model_catalog_nonempty_provider
date: "2026-12-29"
level: L2
decider: "SUPERVISOR (SUP-EMPTY-CATALOG-PROVIDER-1229 / 7f910a6d) with independent non-author format review by LINE-M under ENG-FORMAT-GRANT-020-1224"
ruling: "SUP-EMPTY-CATALOG-PROVIDER-1229, LINE-M 7f910a6d (brief-rc9-config-roundtrip-1229.md 1571424bd560), ENG-FORMAT-GRANT-020-1224"
discussion: "brief-rc9-config-roundtrip-1229.md, SUP-EMPTY-CATALOG-PROVIDER-1229"
supersedes: "none"
---

# Refuse empty provider entries in standing ModelCatalogConfigV1Schema

## Question

How should standing `model-catalog/default` (`ModelCatalogConfigV1Schema`) handle a named provider entry whose `models` map is empty (`providers.<key>.models = {}`), given that `config_model_catalog_entries` stores per-model rows only and a provider entry with zero models cannot round-trip its digest?

## Options

- Canonicalizing an empty named provider away silently would discard authored provider key presence, which turns and execution paths observe.
- Adding a separate `provider_only` SQLite row shape and journal migration would introduce a second storage representation and new schema migration for an entry that yields no usable model for any Turn.
- Rejecting provider entries whose `models` map is empty directly in the single standing `ModelCatalogConfigV1Schema`, naming `providers.<key>.models` while keeping an empty `providers: {}` catalog valid, closes the invalid-write roundtrip failure cleanly with no table or journal change.

## Criteria

Engineering Doctrine D-P4, D-P6, and D-P8; Core anchors A-STO-43 and A-EVO-13/14/17/87; rules DA-2, DA-4, and P-12; accepted decision [S2 runtime configuration spine](20261228-s2_runtime_config_spine.md) and `SUP-EMPTY-CATALOG-PROVIDER-1229`.

## Choice

`ModelCatalogConfigV1Schema` (`packages/config-schema/src/config-kinds.ts`) refuses any provider entry whose `models` object has zero keys with a custom issue at `['providers', providerKey, 'models']` naming `providers.<key>.models`. An empty catalog (`providers: {}`) and all providers declaring one or more valid models remain valid. No SQLite table or migration journal changes are made.

## Premises

- No working RC9 `model-catalog/default` head could persist an empty provider entry because publication already failed post-write digest verification; no retained head requires conversion.
- A Turn gains no usable model from a catalog provider entry with zero models.
- Standing `config.validate` returns its normal invalid response (`valid: false`, `errors` naming `providers.<key>.models`), and single `config.apply` or `config.bundle-apply` refuses with HTTP 400 leaving the prior head intact with zero partial writes or success evidence.

## Effects

- `packages/config-schema/src/config-kinds.ts` enforces non-empty `models` on every provider entry in `ModelCatalogConfigV1Schema` (leaving `providers: {}` valid) and canonicalizes equivalent empty `requiredFeatures: []` to omitted before digesting.
- `apps/nanocore/src/config/config-kind-descriptors.ts` formats standing `model-catalog` and `gateway` Zod validation errors with their JSONPath and kind so callers always see `providers.<key>.models` and `$.logicalModels[0].routes`.
- `packages/config-schema/README.md` and `apps/nanocore/src/config/README.md` document the narrowed standing catalog rule and descriptor path formatting, and `skills/openkit-ops/scripts/openkit` is regenerated for the updated `@openkit/config-schema` bundle.

## Reasoning

Refusing empty named provider entries at the single standing `ModelCatalogConfigV1Schema` eliminates an unrepresentable roundtrip state without adding dead storage machinery, preserves empty catalogs and every valid provider entry, and gives operators and API callers an explicit, field-specific refusal before any write effect occurs.
