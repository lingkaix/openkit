---
status: Accepted
id: action_admission
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-REGISTRY-DESIGN-V2-1219, sections 2–4, ENG-ACTION-REGISTRY-1219"
supersedes: none
---

# Check Action and Workspace rights together

## Question

Which rights must the operation engine check before resolving a read or a mutation?

## Options

Workspace authority alone cannot distinguish an Action read from ordinary Workspace access. Checking only the Action right could bypass a restriction on the underlying Workspace. A separate role check would duplicate membership and credential rules.

## Criteria

[Policy](../core/policy.md), [Mediation](../core/mediation.md#operation) and engineering doctrine D-P6 and D-P15 require the current principal, a single authorization owner and enforcement before disclosure or effects.

## Choice

The operation engine applies the existing discovery admission pattern to reads and mutations. Each admission and recheck uses the same current Workspace authorizer for the Action and the underlying Workspace right. The operation definition supplies the mutation flag to both checks. Target admission and dispatch remain separate requirements.

## Premises

1. The existing authorizer projects the current User, credential, issuers and Workspace membership through the Policy Kernel.
2. The native Light App write measures text in UTF-8 bytes. A JavaScript string length can understate the size of a selected value.

## Effects

- `OperationPolicy`, `PRODUCT_OPERATION_ACCESS_RIGHTS` and `WORKSPACE_MEMBER_OPERATIONS` add `action.read` and `action.execute` with rights `ar:action-read` and `ar:action-execute`.
- `action.read` requires `action.read` and `workspace.read`. `action.call` requires `action.execute` and `workspace.write`. The existing search and description requirements remain unchanged.
- Light App string descriptions express `maxLength` in UTF-8 bytes for text and select values. No retained field changes.
- Action invocation and Workspace Policy tests check denial of individual rights and the read-only ceiling. Export tests check the native text boundary.

## Reasoning

The discovery resolver already checks two independent rights within one Workspace admission. Reusing that path keeps rechecks consistent. The Kernel's existing field validation supplies the byte limit reported to callers.
