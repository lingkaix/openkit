---
status: Accepted
id: action_skill
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ENG-AGENT-HUB-1219, ACTION-REGISTRY-DESIGN-V2-1219 sections 6 and 7"
supersedes: none
---

# Deliver the Worker Action client through selected Skill supply

## Question

How can a Worker script invoke the same four Action Tools as the native runtime while keeping route credentials inside the shim?

## Options

A separate client installer would give the executable a lifecycle outside managed Skill selection. Passing the capability credential to the script would expose a broader route and allow reuse. A session listener would outlive the Turn whose selection admitted the client.

## Criteria

[Agent supply](../core/agent-supply.md), [operation mediation](../core/mediation.md#operation) and engineering doctrine D-P5, D-P6 and D-P15 require current supply, one enforcement point and bounded access.

## Choice

The ordinary catalog carries the client and its instructions together. The shim creates a private socket for one Turn after verifying the selected tree and enabled capability routes. It constructs one Tool call per client request and sends it through the existing Sandbox Integration channel. The Worker relay checks current Tool and Action authority.

## Premises

1. The Harness admits a single active Turn in the Sandbox. Concurrent participants would require separate peer isolation.
2. The admitted Skill target is launch-specific. Its resolved path is a rendezvous location only. Possession of the client confers no upstream authority.

## Effects

- The Worker Shim path list in `docs/core/module-map.json` includes `packages/worker-shim/src/action-client.ts` in the existing owner.
- The Worker catalog Skill `openkit-actions` offers `list`, `describe`, `read` and `call` over the admitted Worker Action Tools.
- The Worker Shim binds a fresh local socket to the Turn and cuts outstanding exchanges at the barrier. The existing Worker protocol, package, configuration and stored data are unchanged.
- The client contract test exercises the installed script against the Sandbox Integration bridge, including deselection, interrupted delivery, refused inputs and re-selection.

## Reasoning

The existing credential agent demonstrates private local IPC with bounded clients. The Action client uses a shorter lifetime and accepts only Action inputs. A lost reply leaves the outcome unknown because the upstream request may already have reached Core.
