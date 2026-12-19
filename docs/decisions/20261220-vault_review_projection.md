---
status: Accepted
id: vault_review_projection
date: "2026-12-20"
level: L1
decider: Web human scopes program owner
ruling: ENG-PRO-SCOPE-1219
discussion: "WEB-HS-CREDENTIALS-REVIEW-1220 A1 and identity-auth handoff at 15:08 UTC"
supersedes: none
---
# Use the Vault reviewer decision in pending request reads

## Question

How can attention and the Thread dashboard offer an eligible human administrator another person's Workspace grant request without copying Vault policy into Entry?

## Options

Checking requester identity alone excluded the authorized reviewer. Treating every administrator as eligible could override personal consent. Checking the Vault decision only in Web would leave other readers with conflicting answers.

## Criteria

Engineering doctrine D-P6, D-P8 and D-P15, [Administrator eligibility](../core/policy.md#administrator-eligibility) and [Vault authority](../core/vault.md#authority-and-projection-boundaries) require a current decision by the effect owner.

## Choice

Entry uses the same Vault reviewer check as the grant request view. It checks human entry and current requester status before offering approval. The command rechecks authority and exact terms. Issuance remains a separate operation.

## Premises

A Workspace grant can have different requesting and deciding users. A reviewer can lose authority between inspection and submission.

## Effects

- The Vault entry in `docs/core/module-map.json` and the Vault row under Owners and Ports in `docs/core/module-map.md` add P171 for `isVaultGrantRequest` and `canReviewVaultGrant` in `apps/nanocore/src/vault/vault-grant-requests.ts`. Entry already depends on Vault. Identity P04 supplies `isCanonicalUserActive`.
- In `attention.list` and `thread.dashboard`, the approval actions and pending request response flag account for the current human reviewer. No operation, wire field or retained record changes.

## Reasoning

The named exports follow the Vault P67 pattern. Entry can identify a Vault request and ask about current review authority without reading credential material or gaining an issuance capability.
