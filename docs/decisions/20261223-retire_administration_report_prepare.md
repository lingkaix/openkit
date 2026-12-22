---
status: Accepted
id: retire_administration_report_prepare
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, retire administration.report-prepare from v0.2.0 catalog"
discussion: "CLEAN-BASE-1222 administration operations review and v0.2.0 cutover"
supersedes: none
---

# Retire `administration.report-prepare` from the v0.2.0 operation catalog

## Question

`administration.report-prepare` prepares private draft artifacts, Task proposals, or advisory guidance only from an initial security alarm publication. Because the security alarm trigger producer is off at the v0.2.0 cutover, should v0.2.0 keep `administration.report-prepare` as an unimplemented or refusing operation, or retire it from the catalog until its producer lands?

## Options

- Keep `administration.report-prepare` registered in the operation catalog and return a fixed refusing or 503 stub. Rejected. A shipped public operation with no live producer leaves dead schemas, OpenAPI entries, client methods, and operator exclusions with no present user value.
- Wire a partial or synthetic alarm producer solely to exercise `administration.report-prepare`. Rejected. The archived Runtime Security specification explicitly keeps the security trigger service disabled at v0.2.0 cutover.
- Retire `administration.report-prepare` from the v0.2.0 operation catalog, schemas, OpenAPI, Web dispositions, operator Skill, and documentation while marking its permanent identity `retired` in `scripts/operation-stability.json`, returning the capability together with its alarm producer under roadmap issue 954. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, and Non-goals. Repository rule Q-2 (no dead surface without a present need) and operation stability evolution rules (`scripts/validate-operation-stability.mjs`).

## Choice

`administration.report-prepare` is retired from the v0.2.0 operation catalog and removed from `@openkit/protocol`, `@openkit/app-api-schemas`, NanoCore OpenAPI, Web operation dispositions, the operator Skill exclusion list and bundle, README text, and contract tests. Its release-coupled identity remains recorded with `state: "retired"` in `scripts/operation-stability.json` so the retired identifier is never silently reused. When the security alarm producer lands under roadmap issue 954, report preparation returns under a fresh operation identity together with its producer.

## Premises

1. No clause in `docs/core/`, `docs/product-vision.md`, `tests/stories/`, or the archived specifications requires `administration.report-prepare` in v0.2.0; the archived Runtime Security specification (`legacy:docs/specs/20261109-runtime_security.md`) explicitly disables the security trigger service at the v0.2.0 cutover.
2. `administration.report-prepare` is classified `release-coupled` in `scripts/operation-stability.json`, so retiring it before v0.2.0 requires no settled breaking-change allowance.

## Effects

- `packages/protocol/src/operations.ts`: removes `administration.report-prepare`.
- `packages/app-api-schemas/src/administration.ts` and `packages/app-api-schemas/src/administration-operations.ts`: removes `PrepareAdministrationReport*` schemas, types, and operation definition.
- `scripts/operation-stability.json`: transitions `administration.report-prepare` from `active` to `retired`.
- `apps/nanocore/openapi/app-api.openapi.json`: regenerates OpenAPI without `administration.report-prepare`.
- `apps/web/src/app/operation-dispositions.ts`: removes the `administration.report-prepare` roadmap entry.
- `skills/openkit-operations.mjs` and `skills/openkit-ops/scripts/openkit`: removes the `administration.report-prepare` exclusion and rebuilds the CLI bundle.
- `apps/nanocore/README.md`, `packages/app-api-schemas/src/b10-operation-families.test.ts`, and `tests/openkit-skill-interface.test.mjs`: removes documentation and assertions for the retired operation.
- Archived Runtime Security specification (`legacy:docs/specs/20261109-runtime_security.md`): upstream reporting remains deferred with the disabled security alarm producer under roadmap issue 954.

## Reasoning

Shipping an operation whose sole input producer does not exist in v0.2.0 adds maintenance surface without serving any person. Retiring it cleanly now keeps every cataloged v0.2.0 operation owned and executable while preserving a clear return path alongside its producer in roadmap issue 954.
