---
status: Accepted
id: action_worker_supply
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ENG-AGENT-HUB-1219, ENG-ACTION-REGISTRY-1219, ACTION-REGISTRY-DESIGN-V2-1219 sections 2 and 6"
supersedes: none
---

# Bind Worker Action discovery to the admitted Turn

## Question

How can a Worker discover current Actions without acquiring a connector that changed after its Turn started?

## Options

One Tool per Action would tie the Tool catalog to every live definition change. Trusting only current selection would allow a later replacement to expand an existing Turn. Trusting the package alone would keep withdrawn bindings visible.

## Criteria

[Operation mediation](../core/mediation.md#operation), [Agent supply](../core/agent-supply.md) and engineering doctrine D-P6 and D-P15 require mediated access under the current authority and the admitted package.

## Choice

The built-in Worker server derives the four fixed Tools from the Action operation definitions. The relay supplies the package's connector selections through trusted invocation context. Search and exact description compare each current descriptor with the selected scope, entry, version and binding revision before applying the current discovery decision.

## Premises

1. The relay already verifies the immutable package, Tool catalog digest, allowed Tools and current Tool Policy.
2. The operation engine verifies the Worker lineage, Thread audience and cumulative Workspace rights. The connector catalog supplies live descriptors.

## Effects

- In `packages/app-api-schemas/src/action-operations.ts`, the credentials of `action.search`, `action.describe`, `action.read` and `action.call` include `worker-package`.
- `OPENKIT_GENERATIVE_OPERATION_DEFINITIONS` adds the Action family. The Tool names, schemas and catalog digest follow from the shared definitions. Worker context carries the existing connector selections. No retained package member changes.
- The operation projection and connector catalog cases exercise the four Tool schemas, bound identity, live export discovery, closed dispatch, exact connector selection and withdrawal.

## Reasoning

The existing Kernel Tools use native invocation and the Vault request Tools bound the complete result. Applying both patterns lets the Worker use existing admission and result limits while the catalog handles version changes.
