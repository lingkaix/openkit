---
status: Accepted
id: worker_connector_selection
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-DESIGN-FORMAT-1219
supersedes: none
---

# Retain Worker connector selections in the launch package

## Question

Which connector facts identify the supply admitted for a Worker Turn after the catalog changes?

## Options

- Resolving the current catalog alone would silently change the version available to an existing Turn.
- Copying a full connector definition and binding into the package would expose private connection details and duplicate the Gateway's execution contract.
- Recording the scoped entry, immutable version and binding revision preserves the approved selection without giving the Worker a new execution surface.

## Criteria

[Agent Supply](../core/agent-supply.md#resolution) binds resolved supply to one launch. Engineering doctrine D-P4 and D-P15 require continuity of retained packages and strict authority boundaries.

## Choice

The existing Agent Environment Package records an optional list of connector references. Its Workspace identifies the consuming Workspace and the owner of Workspace-local entries. The resolver checks the selection against the admitted Workspace, Thread and Turn before materializing credentials. The Gateway remains responsible for current authorization.

## Premises

An operator can replace a binding independently of a connector version. Earlier launch packages have no connector selection. A Server entry and a Workspace entry may use the same identifier.

## Effects

- `packages/config-schema/src/agent-environment.ts` adds optional `AgentEnvironmentSupplySchema.connectors` to the execution and retained readers. An absent field stays absent. Duplicate scoped entries and extra authority fields fail validation.
- `apps/nanocore/src/runtime/agent-environment.ts` accepts a resolved selection through `ResolveAgentEnvironmentPackageInput.connectorSelection` for planning and launch. The same supply checks apply to both.
- The adjacent schema and admission tests cover historical omission, empty selection, exact versions, snapshot readback and invalid authority.

## Reasoning

An immutable reference can limit later discovery without carrying credentials or a local executor. A version digest alone cannot distinguish a change to the binding.
