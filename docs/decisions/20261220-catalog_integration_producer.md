---
status: Accepted
id: catalog_integration_producer
date: "2026-12-20"
level: L2
decider: SUPERVISOR
ruling: SUP-LIGHTAPP-PRODUCER-1220 FINAL under ENG-ADVISOR-AUTH-1220
supersedes: none
discussion: "Coordinator decision log, 2026-12-20, Light App definition provenance"
---

# Keep the integration that published a catalog version

## Question

Which producer should survive when a delegated operator imports a Light App definition and another operator later transfers its history?

## Options

Recording the responsible User would collapse distinct publishers. Calling an integration an agent or system would misidentify it. A separate Light App producer type would split the same provenance fact across the two catalogs.

## Criteria

Engineering doctrine D-P4, D-P6 and D-P15, [Identity](../core/identity.md), [Audit data safety](../core/evidence.md#audit-data-safety) and [Contract evolution](../core/contract-evolution.md).

## Choice

The shared producer kind admits an integration. A new definition version records the admitted publisher's kind and stable ID. Exact reimport and history transfer keep the first publication. The command receipt uses the acting principal and Audit records the actor, responsible User and presented credential separately.

## Premises

Two delegated operators of one User can publish different versions. A definition digest identifies its bytes. A producer identifies the publisher and conveys no authority.

## Effects

- `packages/config-schema/src/resource-catalog.ts` adds `integration` to `CatalogProducerSchema.kind` for retained and portable version 1 records. Existing producers and digests remain unchanged.
- `packages/app-api-schemas/src/resource-catalog.ts` adds the same kind to `SkillCatalogProducerSchema.kind`. The settled projections of `catalog.light-app-import`, `catalog.read`, `catalog.skill-import`, `catalog.skill-version-list` and `catalog.skill-candidate-submit` change in place for v0.2.0.
- NanoCore admits an authenticated integration on Light App definition import and records authentication on definition commands. The existing supply grant and human decision and withdrawal requirements remain in force.

## Reasoning

The publisher is known at admission. Its identity remains meaningful after transfer even when the target has no local account for that publisher.
