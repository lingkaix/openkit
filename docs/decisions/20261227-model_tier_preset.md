---
status: Accepted
id: model_tier_preset
date: "2026-12-27"
level: L2
decider: Engineer
ruling: 'ENG-MODEL-PRESET-NOT-CODE-1226 ("默认的模型名单不要代码hard code，只是参考配置文件或者preset而已，允许用户其后修改"); ENG-DROP-OLD-NOW-1226; SUPERVISOR 2026-12-27 02:07Z approval of A-MED-41 wording; format seat QUALITY-LEAD and LINE-M contract readings of 2026-12-27'
discussion: "Model tier preset brief (brief-model-preset-1226.md), preset form v3 (p-setup-preset-form-1227.md), and pre-build review (p-setup-preset-form-v3-1227.md)"
supersedes: none
---
# Editable Default Model Tier Presets (`config/model-presets.jsonc`)

## Question

How should OpenKit store, validate, expand, and let administrators edit the default model lists for the four preset tiers (`pro`, `core`, `flash`, `lite`) without hardcoding model names in runtime code or breaking `A-MED-41` official-endpoint isolation?

## Options

- Keep `SHIPPED_MODEL_TIERS` in TypeScript code and add override knobs or a `"routes": "shipped"` compatibility alias alongside `"preset"`. Rejected. Embedding model names in code violates the engineer's ruling (`ENG-MODEL-PRESET-NOT-CODE-1226`), and keeping a `"shipped"` alias violates `DA-1` and `ENG-DROP-OLD-NOW-1226` while risking silent code-table fallback on older readers.
- Store the ordered tier candidate lists in a separate server-scoped configuration file `DATA_ROOT/config/model-presets.jsonc` supplied once on fresh Data Root initialization, replace `"routes": "shipped"` with `"routes": "preset"` in `gateway.jsonc` with no alias and no fallback list in code, expose single-pass per-entry status (`presetEntries`) on `diagnostics.app`, and provide a minimal structured preset editor on the existing Models and providers page. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, `D-P8`, `D-P13`, `D-P15`; `AGENTS.md` `DA-1`, `DA-2`, `DA-3`, `Q-2`, `Q-5`, `P-12`.

## Choice

1. `docs/core/mediation.md` updates `A-MED-41` and the `Model Route` definition so a preset tier selection MUST use only connected Provider Profiles at their official endpoint and MUST read its candidate list from authored preset configuration, with no fallback list in code, while custom or local addresses remain reachable only through authored route members.
2. `packages/config-schema/src/model-presets.ts` owns `ModelPresetsConfigSchema` (`schemaVersion: 1`, required closed `tiers` object containing `pro`, `core`, `flash`, and `lite`, each an ordered array of `{ provider, model }` entries with canonical duplicate rejection and subscription-before-paid-key admission across shared models such as `openai-codex` before `openai` including `<provider>/`-prefixed spellings). Unknown descriptive keys at the root follow `A-EVO-87`/`A-EVO-88` (warning with key and JSON path, ignored for selection, preserved on edit); unknown keys inside `tiers` or entries, missing tiers or fields, unsupported `requiredFeatures`, and invalid values fail closed.
3. `packages/config-schema/src/gateway.ts` replaces `"routes": "shipped"` with `"routes": "preset"` on `GATEWAY_PRESET_TIER_IDS` with no alias, refusing `"shipped"` with an error naming the file, JSON path, rejected value, and accepted `"preset"` value. `docs/core/contract-evolution.md` and `packages/config-schema/src/schema-evolution.ts` align the active `gateway.routing.v1` description.
4. `apps/nanocore/src/config/model-presets.ts` parses `DATA_ROOT/config/model-presets.jsonc` through the JSONC AST (`parseTree`) and rejects duplicate decoded control keys (`schemaVersion`, `requiredFeatures`, `tiers`, `extensions`, tier keys, and entry keys) with file, JSON path, and 1-based line and column before object decoding across boot, validate, save, and reload. `apps/nanocore/src/storage/fs-layout.ts` copies `data-templates/config/model-presets.jsonc` only once during fresh Data Root initialization before writing `server/layout.json` (resuming safely without overwrite if interrupted between the two writes). Restarts, updates, and restores of backups without the file never recreate it.
5. `apps/nanocore/src/llm/preset-tier-expansion.ts` deletes the hardcoded `shipped-model-tiers.ts` table and computes concrete `preset:<profileId>:<providerModel>` route members and per-entry `presetEntries` diagnostics in a single pass. When multiple profiles could serve an entry, it is active if any official connected profile can serve now and otherwise reports the closest-to-working unused reason (`provider_temporarily_unavailable`, `model_context_too_small`, `model_context_unknown`, `model_not_listed`, `provider_non_official_endpoint`, `provider_not_connected`). Expansion enforces subscription-before-paid-key order as defense in depth while keeping unrelated order intact. When `model-presets.jsonc` is absent at startup, preset tiers expand to zero routes with a named missing-preset diagnostic and no `core` fallback; damaged files stop startup, and removing a loaded preset file while running fails reload and retains the live snapshot. Historical capability call records retaining `shipped:...` `routeMemberId` strings remain readable as plain opaque strings without conversion.
6. `packages/app-api-schemas` adds `'model-preset'` to `RuntimeConfigFileKindSchema` (public API change; older clients may refuse the new value), adds `presetEntries` to `diagnostics.app` (with forward-compatible client tolerance rendering unknown future reasons as `"not used"`), and adds `fileId` on administration configuration candidates so proposals targeting `gateway`/`model-presets` explicitly name `model-presets.jsonc` and cannot collide with a logical model named `"model-presets"`.
7. `apps/web/src/screens/settings/GatewayConfiguration.tsx` shows each preset tier's authored entries and statuses and provides a minimal structured reorder/add/remove editor (with online creation on 404) without adding a second raw JSON editor beside the existing Configuration files screen.
8. Upgrading an RC8 deployment that still contains `"routes": "shipped"` is a documented stopped-server operator edit (back up both files, copy the supplied `model-presets.jsonc` if absent, replace only `"routes": "shipped"` with `"routes": "preset"`, validate, and start); no automatic conversion code is added.

## Premises

1. Model recommendations change faster than OpenKit releases and belong to the deployment administrator from day one rather than to compiled runtime code.
2. Removing the `"shipped"` literal ensures older RC8 readers fail closed instead of silently ignoring an operator's edited `model-presets.jsonc` and falling back to their hardcoded table.

## Effects

- `docs/core/mediation.md` (`Model Routing`, `Model Route` paragraph and `A-MED-41`): updated to require authored preset configuration with no fallback list in code.
- `docs/core/contract-evolution.md` and `packages/config-schema/src/schema-evolution.ts`: aligned `gateway.routing.v1` description to `"routes": "preset"`.
- `packages/config-schema/src/model-presets.ts`, `packages/config-schema/src/gateway.ts`, `packages/config-schema/src/catalog.ts`, `packages/config-schema/src/policy.ts`, `packages/config-schema/README.md`: added `ModelPresetsConfigSchema`, replaced `"shipped"` with `"preset"`, and documented closed-core vs root-descriptive evolution rules.
- `packages/app-api-schemas/src/runtime-config.ts`, `packages/app-api-schemas/src/diagnostics.ts`, `packages/app-api-schemas/src/administration.ts`: added `'model-preset'` file kind, `presetEntries` diagnostics, and `fileId` on configuration candidates.
- `apps/nanocore/data-templates/config/model-presets.jsonc` and `apps/nanocore/data-templates/config/gateway.jsonc`: supplied initial preset file and switched starter tiers to `"routes": "preset"`.
- `apps/nanocore/src/config/model-presets.ts`, `apps/nanocore/src/llm/preset-tier-expansion.ts`, `apps/nanocore/src/storage/fs-layout.ts`, `apps/nanocore/src/config/runtime-config.ts`, `apps/nanocore/src/config/runtime-config-files.ts`, `apps/nanocore/src/config/configuration-candidate.ts`, `apps/nanocore/src/llm/logical-models.ts`, `apps/nanocore/src/internal-agents/profile-resolver.ts`, `apps/nanocore/src/diagnostics/diagnostics-operations.ts`: deleted `shipped-model-tiers.ts` and `shipped-tier-expansion.ts` and implemented preset loading, validation, single-pass expansion, and reload guards.
- `apps/web/src/screens/settings/GatewayConfiguration.tsx`: displayed `presetEntries` and added the minimal structured preset tier editor.
- `skills/openkit-ops/references/nanocore-data-root-config.en.md`, `skills/openkit-ops/references/nanocore-operations.en.md`, `apps/nanocore/openapi/app-api.openapi.json`, `skills/openkit-ops/scripts/openkit`, `scripts/operation-stability.json`, and `release-notes/v0.2.0-breaking-list.txt`: documented `model-presets.jsonc`, stopped-server RC8 upgrade steps, and regenerated public projections.

## Reasoning

Moving default tier lists into a first-class configuration file honors the engineer's ruling while preserving the single-pass official-endpoint boundary (`A-MED-41`) and keeping Gateway routing files clean. Rejecting duplicate JSONC control keys at the AST layer prevents silent shadowing of `schemaVersion`, `requiredFeatures`, or tier lists during edits, and keeping the file absent on upgrades/restores ensures OpenKit never overwrites or resurrects operator choices behind their back.
