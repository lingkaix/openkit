---
status: Accepted
id: connector_read_outcome
date: "2026-12-20"
level: L1
decider: Action registry and agent hub program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "ACTION-HTTP-REVIEW-1220 A1 and A2, ACTION-REGISTRY-DESIGN-V2-1219 sections 4 and 9"
supersedes: none
---

# Distinguish lost replies and check listed shops at disclosure

## Question

What evidence can the Gateway use to report a connector read outcome and disclose a group listing?

## Options

Plan consumption alone cannot distinguish an admission refusal from a lost reply. A group request has no individual shop targets, and the selected result fields can omit the identifiers needed to check membership.

## Criteria

[Capability Call](../core/mediation.md#capability-call) and engineering doctrine D-P13 and D-P15 require accurate outcome evidence and current authorization.

## Choice

The adapter marks handoff at the exchange invocation and reports an unknown outcome until a correlated reply establishes the result. It checks the raw shop identifiers against the current account before selecting fields for disclosure.

## Premises

1. The transport can lose a reply after possible contact.
2. A shop can leave the authorized set while the account remains active.

## Effects

- The synthetic cases in `apps/nanocore/src/runtime/action-http.test.ts` distinguish admission refusal, loss of acknowledgement, confirmed business rejection and disclosure denial. They check the shared trace, redacted diagnostics and single attempt.
- The shop listing cases exercise changed membership and projections without shop identifiers. The request remains group scoped.

## Reasoning

The MCP Gateway distinguishes possible upstream contact from local refusal. The connector adapter uses that distinction with the existing Capability Call outcomes and the merchant account's current access decision.
