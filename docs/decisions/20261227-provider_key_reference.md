---
status: Accepted
id: provider_key_reference
date: "2026-12-27"
level: L1
decider: CONNECT-LEAD with QUALITY-LEAD
ruling: "key-save-names-reference-1227, required nullable reference and conditional save, 2026-12-27"
discussion: "Provider key saves and recovery, 2026-12-27"
supersedes: none
---
# Save a provider key against the observed reference

## Question

Which Vault item does an administrator intend to change when saving a provider key?

## Options

- Read the provider again immediately before submission. A later edit can still change the target before Core receives the command.
- Lock the provider file for the duration of the Vault write. This blocks unrelated configuration changes and still needs a way to identify the intended item.
- Send the observed reference and compare it in Core. Chosen because the command identifies its target on every attempt.

## Criteria

Engineering Doctrine D-P6 and D-P15. Vault A-VLT-2, A-VLT-6 and A-VLT-12.

## Choice

The caller sends the exact reference it observed, or null for absence. Core compares that value with the authored profile before reserving the write. A mismatch gives a conflict that identifies the provider and asks the administrator to reload it. A matching absence gives no authority to assign a new reference.

## Premises

A Vault reference identifies an item across rotations. Provider key writes already exclude concurrent updates to the same item, and Vault storage checks the writer generation on replacement.

## Effects

- `packages/app-api-schemas/src/vault-admin.ts` adds required `expectedSecretRef` to `SetProviderApiKeyRequestSchema` for the release-coupled operation `vault.provider-api-key-set`.
- `apps/nanocore/src/vault/vault-operation-implementations.ts` returns `provider_api_key_reference_changed` with HTTP 409 on mismatch.
- `apps/web/src/screens/settings/GatewayConfiguration.tsx` keeps the reference with the edit and uses the newly assigned reference for the first recovery save and its retry.

## Reasoning

Like the revision on `runtime.file-update`, the reference ties the command to the observation that prompted it. The file revision protects the edit that assigns a fresh reference. A key save targets only the named item, so a change to another profile field need not prevent it.
