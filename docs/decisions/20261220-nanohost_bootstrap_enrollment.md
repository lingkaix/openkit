---
status: Accepted
id: nanohost_bootstrap_enrollment
date: "2026-12-20"
level: L1
decider: primary
ruling: SUP-GOLDEN-RED-1220, SUP-GOLDEN-RED-R2-1220
discussion: "Fresh installation failure in golden run 50608400886 on both architectures"
supersedes: none
---

# Enroll a NanoHost with the Original Bootstrap Administrator

## Question

How can a fresh server enroll its configured NanoHost before the first interactive login?

## Options

1. Treat all administrator bearers as human callers. This would grant unrelated identity changes and human decisions.
2. Admit every Token of the bootstrap owner for enrollment. A second Token can belong to another operator.
3. Use the existing Identity check for the exact bootstrap Token on enrollment alone. Chosen.

## Criteria

[Policy A-POL-60](../core/policy.md) requires current administrator authority. Engineering Doctrine D-P6 and D-P15 require a single owner for identity and strict authorization.

## Choice

Entry asks Identity for the original bootstrap binding when a bearer requests NanoHost enrollment. Policy retains the human route and admits that exact administrator credential for enrollment only while it remains undelegated. The Native writer receives the responsible User ID while the request retains its integration identity.

## Premises

A-1. The successful bootstrap event identifies the original administrator Token. Delegation can change in place without changing the Token ID. The current administrator checks still apply at admission and commit.

## Effects

- `docs/core/module-map.json` and `docs/core/module-map.md` expose `readBootstrapAuthority` on Identity P182. Entry uses the existing reader directly to avoid a circular import through the general Identity port.
- `apps/nanocore/src/auth/operation-access.ts` limits the bootstrap admission to `nanohost.enroll`. The public operation shape and retained data stay unchanged.

## Reasoning

The fresh installation already holds the credential that identifies its administrator. This restores the first enrollment without extending delegation or treating an integration as a human.
