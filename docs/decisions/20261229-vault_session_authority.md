---
status: Accepted
id: vault_session_authority
date: "2026-12-29"
level: L2
decider: Engineer
ruling: "ENG-FORMAT-GRANT-020-1224, LINE-M f39a935e, 0d29975b and 99fed68a under the Sprint 2 delegation, SUPERVISOR D51 kept as proposed on 2026-12-30"
discussion: "RC10 Vault review of 2026-12-29, decisions-s2.md D19, D21, D29–47, D50 and D51, Sprint 4 D88"
supersedes: none
---
# Bind a session to the Vault material that was delivered

## Question

How can a person learn that a connection needs a new login while a late service rejection, an old grant or a hidden write result cannot authorize another attempt?

## Options

- End the whole item on rejection. A delayed response would then disable a newer login.
- Remember the rejection in the transport. A different caller or a restart would lose it.
- Record the end in the same Vault transaction that verifies the material and the evidence of delivery. Use the existing Action and Tool outcomes to report what happened.

## Criteria

[Vault](../core/vault.md) owns release and withdrawal. A delivery permission alone cannot replace a value. An external write may have succeeded even if its result cannot be released. Under S-2 and S-5 the caller needs to know when to inspect the target.

## Choice

Vault checks the owner, item, grant, call, use and delivered version before recording the first confirmed rejection. The Gateway checks the entire claimed set before each authenticated send, including initialization and cleanup. A caller can learn about a lapse only after current access to the exact Action has been checked.

## Premises

This change assumes a fresh installation and same-deployment recovery. The caller can observe an earlier version after a concurrent renewal. An admitted request alone cannot establish that the current installation still selects a particular program, release, connection and account.

## Effects

- The Core and Workspace journals append `0017_vault_session`. The User journal appends `0011_vault_session`. The [retained format register](../core/retained-format-register.json) entries **Vault encrypted values** and **Vault grants** identify the validity and replacement terms. The sealed encoding stays the same. Both restores preserve the earliest proved rejection on equal versions and reject inconsistent identity or expiry. Portable history carries no usable material or replacement terms.
- `vault/vault-storage.ts` checks the private replacement purpose, human author and current authority on creation and replay. An unproved current selection prevents replacement. `vault/grant-use.ts` excludes these grants from delivery. Existing holder rotation remains available.
- `capability/worker-mcp-gateway.ts` distinguishes actual credential delivery from a Tool request. A successful initialization belongs to the opener. D51 preserves a pre-effect refusal during listing even when the SDK wraps that refusal after successful initialization. If access to a recorded write is withdrawn, the result stays private and the caller must inspect the outcome. The winning receipt remains in place.
- The external variants of `action.describe` in `packages/app-api-schemas/src/action-operations.ts` can include `loginRequired` with a nullable `renewer`. The approval requirement remains independent. The Worker checks current Tool limits and any captured approval before showing the lapse. A lapsed session creates no new approval and triggers no dispatch.
- Under D44 and D88 the Action and Worker pass only `status` set to `login-required`, `outcome` and `renewer` in the existing Tool error. The Shim verifies the matching response and safe text. Reads and pre-effect refusals use `failed`. Only a possibly effective `action_call` can use `unknown`. The renewer is null without an authorized current label and on deferred delivery. Loss of authority withholds the whole private detail.

## Reasoning

A delivered initialization can precede a refusal to list tools. It proves delivery without proving that an external write began. Conversely, permission to view a recorded result can disappear after the write. Keeping delivery, outcome and disclosure separate preserves the evidence the caller needs to avoid a duplicate write.
