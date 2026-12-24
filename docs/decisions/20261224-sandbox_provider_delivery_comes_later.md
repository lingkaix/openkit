---
status: Accepted
id: sandbox_provider_delivery_comes_later
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "SUP-SANDBOX-PROVIDER-LATER-1224: the delivery is not built for this merge and becomes the plan row sandbox-provider-delivery-1224"
discussion: "CLEAN-BASE-1222 capability table, row 47; plan row sandbox-provider-delivery-1224"
supersedes: none
---

# Version 0.2.0 does not offer the delivery of a secret through a provider of the Sandbox

## Question

An Agent can declare that a stored secret comes through a provider of the Sandbox (`sandbox-provider`): the Sandbox puts the value into the outgoing requests, and the Worker sees only a placeholder. `legacy:docs/specs/20260703-vault_secret_injection.md` accepts this delivery. Does 0.2.0 offer it?

## Options

- Build it before 0.2.0. Rejected. No person could use it in 0.2.0-rc.4: the delivery needs a grant for `backend-provider`, and no public operation made one. So no ability is lost, and here it could be proved only against a stand-in of the Host.
- Retire the accepted text. Rejected. Nobody decided that OpenKit does not want this delivery.
- Do not offer it in 0.2.0, refuse an Agent that declares it with the reason, and keep the delivery for a later unit. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15.

## Choice

The accepted text still binds the later unit, and this record retires nothing.

- **What is there.** The Host attaches the provider, checks the effective policy and answers with a proof (`apps/nanohost/src/contract/openshell_provider_delivery.rs`). Core and the Host have the format of the transfer (`apps/nanocore/src/runtime/provider-credential-binding.ts`). An administrator can write the access shapes in the configuration of the Gateway (`providerAccessShapes`).
- **What is missing.** The start of a Worker in Core does not use them, no person can give a grant for `backend-provider`, and nothing proves the delivery against a real OpenShell.
- **Until then.** A Worker whose Agent declares `sandbox-provider` does not start. The person reads that this version does not offer the delivery. Core never hands the secret over in another way instead.

## Premises

- In 0.2.0-rc.4 `vault.grant-create`, `vault.grant-request` and `vault.grant-narrow` refused `backend-provider`, and an import brought grants only as ended history. This comes from the source of that version.

## Effects

- `apps/nanocore/src/runtime/worker-secrets.ts`: the reason of the refusal.
- `apps/nanocore/src/contract/a-worker-that-does-not-start-says-why.test.ts`: the case that proves the refusal.

## Reasoning

The delivery keeps a secret out of the Sandbox, so it is worth having. A half of it is not: without a grant that a person can give nobody reaches it, and without a run against a real OpenShell nobody knows whether the placeholder holds. A clear refusal costs one sentence and promises nothing.
