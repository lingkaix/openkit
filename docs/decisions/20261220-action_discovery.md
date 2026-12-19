---
status: Accepted
id: action_discovery
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-REGISTRY-DESIGN-V2-1219, sections 1–3, ENG-ACTION-REGISTRY-1219"
supersedes: none
---

# Discover exported Actions on the current Light App instance

## Question

How can a caller inspect an exported Action without acquiring execution rights or accidentally targeting another revision?

## Options

Searching the template catalog would expose inactive definitions and miss per-instance changes. Publishing separate operations for each export would make the static API depend on installation state. Returning a complete app schema would expose fields outside the export.

## Criteria

[Generative Apps](../core/generative-apps.md#durable-authority-and-lifecycle), [Mediation](../core/mediation.md#operation) and engineering doctrine D-P6 and D-P15 require a single current definition, mediated reads and bounded disclosure.

## Choice

The existing Action search and describe operations use Workspace discovery and read authority together. The Kernel resolves exports on the active app. Each result names the app, export, definition digest and schema revision. Only representable exports enter the result set. Describing a concealed, missing or stale entry has the same outcome.

## Premises

1. The active app retains the admitted schema, its digest and its revision. Publishing a template does not activate it.
2. The Action contract represents public and Workspace fields. Unknown classifications cannot safely be translated into one of those classes.

## Effects

- `OperationPolicy`, `PRODUCT_OPERATION_ACCESS_RIGHTS` and `WORKSPACE_MEMBER_OPERATIONS` admit `action.discover`. `action.search` and `action.describe` require that right and the existing Workspace read check on admission and recheck.
- `OperationView` and the Gateway operation view include app entries alongside connectors and static definitions. The existing tagged Action wire shapes and retained definitions are unchanged.
- The module map assigns the Action operation implementation to Entry. Light Apps port P15 exposes current exports and their field types. Gateway port P170 projects eligible connector descriptions from the existing catalog reader.
- The discovery and Workspace access tests exercise the closed right mapping, filtered lookup and revision changes.

## Reasoning

The existing connector reader resolves immutable descriptors separately from the public projection. Applying that separation to the Kernel's live exports keeps private fields and command bindings out of discovery. The operation engine repeats Workspace authority checks after reads.
