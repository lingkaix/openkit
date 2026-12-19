---
status: Accepted
id: worker_connector_admission
date: "2026-12-19"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-REGISTRY-DESIGN-V2-1219, section 1 and Worker connector selection"
supersedes: none
---

# Check connector selection at Worker admission

## Question

How does launch handle a change to the connector catalog after package preview?

## Options

Trusting preview alone would allow a withdrawn selection at launch. Substituting a new digest or binding revision would change the Turn's request. Repeating the scoped lookup lets launch reject either change while preserving the original selection.

## Criteria

[Agent Supply](../core/agent-supply.md#resolution) binds resolved supply to the launch. Engineering Doctrine D-P4, D-P6 and D-P15 require retained data continuity, a single owner for catalog selection and current authority at use.

## Choice

Preview and launch check every requested connector against the scoped catalog for the consuming Workspace before credential materialization. The package keeps only the requested references. The Gateway decides access at use.

## Premises

1. The catalog can withdraw a binding or change an allowed Workspace separately from the selected source.
2. The catalog's existing connector Action reader resolves the current mapping and binding for the consuming Workspace. Every admitted connector version has at least one Action.

## Effects

- `AgentEnvironmentSupplySchema.connectors` reuses `ConnectorIdSchema` and `ConnectorDigestSchema` with the same retained grammar.
- `resolveAgentEnvironmentPackageMetadataAsync` and `resolveAgentEnvironmentPackage` reject unavailable or stale scoped references. An absent or empty selection requests no connectors.
- `worker-connector-selection.test.ts` exercises replacement, withdrawal and snapshot readback through catalog publication and package admission.

## Reasoning

The existing Skill resolver checks supply against its owning catalog. Connector eligibility also depends on the requested binding revision and the consuming Workspace. The connector reader already applies the Workspace restriction. Historical snapshot reads need only the recorded supply.
