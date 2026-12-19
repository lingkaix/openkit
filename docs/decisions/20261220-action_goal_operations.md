---
status: Accepted
id: action_goal_operations
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-CI-1220, MAIN-CI-RED-CENSUS-1220 A1, ACTION-REGISTRY-DESIGN-V2-1219 section 3"
supersedes: none
---

# Derive Goal proposal actions from registered product operations

## Question

How can the Coordinator and browser accept the same Goal proposal operations as native Policy when the registry grows?

## Options

Adding three names to a copied enum would leave future additions dependent on a second edit. Importing the full configuration entry would bring server dependencies into browser clients. Accepting arbitrary strings would admit unsupported actions.

## Criteria

[Policy](../core/policy.md), [operation mediation](../core/mediation.md#operation) and engineering doctrine D-P6 and D-P13 require one operation vocabulary with exact validation at entry.

## Choice

The browser-safe product Policy entry exposes the existing registry and its validator. Goal proposals use that validator for every action in the nonempty list. The same schema supplies the Coordinator Tool, OpenAPI and the administrator CLI.

## Premises

1. Product Policy defines `action.discover`, `action.execute` and `action.read` independently of a particular Action instance.
2. Validating a registered name does not approve a Goal domain or authorize execution.

## Effects

- `packages/config-schema/package.json` exports the existing `./product-policy` module.
- `GoalDomainProposalSchema.scope.actions` in `packages/app-api-schemas/src/goal.ts` uses `ProductOperationSchema` and retains its minimum length. No aliases, access rights or stored Policy shapes change.

## Reasoning

The `workspace-resource-policy` package entry already exposes a browser-safe schema to the App API. The same approach here keeps Node dependencies out of the browser graph and removes the extra copy of the operation list.
