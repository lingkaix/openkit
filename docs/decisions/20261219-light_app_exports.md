---
status: Accepted
id: light_app_exports
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-DESIGN-FORMAT-1219
supersedes: none
---

# Retain Action exports in Light App definitions

## Question

Which version determines the Actions available on a running Light App?

## Options

A catalog default would change running apps on publication. A separate registry would duplicate the app database's selection and need separate rollback.

## Criteria

[Durable authority and lifecycle](../core/generative-apps.md#durable-authority-and-lifecycle) and engineering doctrine D-P4 and D-P15.

## Choice

The engineer approved additive optional retained fields without automatic activation or historical rewrite. Each definition can declare `exports`. Admission resolves the collection and field references to stable IDs. Only the active instance's admitted revision selects exports. A declaration grants no authority.

## Premises

Older definitions have no exports. Instances of one template can have different active revisions.

## Effects

- `packages/app-api-schemas/src/light-apps.ts` adds optional `exports` to `LightAppSchemaInputSchema`, `LightAppAdmittedDefinitionSchema` and `LightAppAdmittedSchemaSchema`. Omission stays absent.
- The original `kernel.records.create` receipt binds the export ID and definition digest for exported calls only.
- The operation stability snapshot and v0.2.0 breaking list record the changes to `catalog.light-app-import`, `kernel.apps.get`, `kernel.apps.instantiate` and `kernel.schema.activate`.

## Reasoning

Keeping bindings with their schema lets activation, rollback and retirement change the next lookup without changing another instance.
