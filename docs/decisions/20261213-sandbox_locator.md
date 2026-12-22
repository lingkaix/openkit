---
status: Accepted
id: sandbox_locator
date: "2026-12-13"
level: L2
decider: engineer
ruling: ENG-FORMAT-ALL-1212, SUP-SUBSTRATE-REVIEW-1212, substrate-locator-v1b
---

# Keep The Physical Sandbox Address In NanoHost

## Question

Which component can prove the address of a Core-issued incarnation against its original gateway reservation?

## Options

Derive it in both processes, issue the incarnation in the Host, or keep Core issuance and let NanoHost alone resolve physical names.

## Criteria

One issuer, one physical mapping, exact replay of retained evidence and refusal before an ambiguous mutation.

## Choice

Core sends the full incarnation in the Sandbox identity slots. For example, a Create for `sbxi_019af584-1234-7abc-8123-456789abcdef` with a pinned package and lease admits the original request once. NanoHost records the locator `nh-keplbp5c6sa3ohuf` and the package binding in the Create receipt. A label mismatch, conflicting reservation or unknown mapping version blocks the provider call. A lost reply uses the original receipt. Neither returned string selects a Core object.

The [v0.2.0 fresh installation rule](../core/contract-evolution.md#retained-data-continuity) starts retention at the frozen baseline. Core and NanoHost reject prerelease identity forms. In a command or stored Core row, `sandboxId` and `backendSessionId` each identify the full Core incarnation. Only the Host receipt and its live reply carry `hostBinding.locator` and `hostBinding.backendSessionId` as physical evidence. A package suffix or locator in an identity field stops the read. No migration or reset runs at startup.

## Premises

A gateway belongs to one physical Epoch. Several packages can share a Sandbox. A seed helper can use the private daemon before the gateway sees a Create.

## Effects

- [Sandbox](../core/sandbox.md) assigns the locator to the Environment provider and states the single-Worker configuration and live-change boundary.
- [Runtime Model](../core/runtime-model.md#environment-provider-and-worker-shim) specifies the provider declaration and the scope of absence proof.
- [Fault Tolerance](../core/fault-tolerance.md#fencing-release-and-replacement) covers the independent seed obligation, restart cost and the hold table's write boundaries.
- [The truth index](../core/truth-index.json) links the physical formats to their owner.
- [Retained format register](../core/retained-format-register.json) records Sandbox name v1, both reverse labels, the Host receipt binding and original Native identity columns.
- The Sandbox participant and Stop record readers accept incarnation keys. The NanoHost extension keys package membership by incarnation and package. The OpenShell transport assumptions and [upgrade checks](../cookbooks/openshell-upgrade.md) cover request admission and replay.

## Reasoning

The existing BoundAddress checks the original reservation, scope, native ID and both labels. Reusing it keeps provider-specific truncation and collision detection together. Core already has the full identity before submission. Assigning another one at the Host would leave an ambiguous interval after a lost Create. An inventory listing alone cannot settle work admitted outside gateway ingress.
