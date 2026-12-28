---
status: Accepted
id: copied_secret_content
date: "2026-12-27"
level: L1
decider: LINE-M under the existing Vault restore contract
ruling: "F1 96f0d018 and 6e78a380; LINE-M 7cd7c9cb and 50fc8337, 2026-12-27"
discussion: "Studio evidence for encrypted content returning from a Workspace copy, 2026-12-27"
supersedes: none
---

# Distinguish copied content from a description of a secret

## Question

When the copy is the selected source, what evidence lets Studio say that encrypted content returns?

## Options

An empty copy and a copy with bound content can both have no missing values. Counting references also counts unbound and withdrawn items. Reading encrypted values or a key is unnecessary for this question.

## Criteria

Vault A-VLT-30 and Engineering Doctrine D-P6 and D-P15 apply.

## Choice

Use the same verified winner and material version as the existing saved-secret projection. Report presence only for the copy selection. The result says nothing about access, key availability or whether a consumer can use a secret.

## Premises

The Vault family verifier owns integrity. The projection can check for a matching material row on a selected active item without reading its encrypted value. Unreadable evidence cannot establish absence.

## Effects

- `apps/nanocore/src/vault/vault-restore-merge.ts`: `WorkspaceSavedSecrets.hasCopiedSecretContent` is true for a selected copy with at least one non-ended active winner and matching material, false for a selected copy with none and null for current or unknown.
- `apps/nanocore/src/storage/vault-port.contract.test.ts`: the saved-secret cases distinguish mixed and empty copies, missing material, unbound and withdrawn items, unreadable evidence and mismatched versions.

## Reasoning

The existing owner already selects each winner and verifies the version pair. One nullable answer preserves the distinction between proved absence and no proof without another query, retained record or change to the merge.
