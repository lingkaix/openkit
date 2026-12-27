---
status: Accepted
id: vault_member_rights_and_shares
date: "2026-12-26"
level: L2
decider: Engineer
ruling: "ENG-VAULT-TEXTS-YES-1226 (items 4, 5, 8, 12 and 13) and ENG-VAULT-READ-INCLUDES-REVEAL-1226"
discussion: "Workspace membership, personal Vault authority and consent to use a secret"
supersedes: "legacy:docs/specs/20260704-vault_backend_implementation.md (lines 54–56, Workspace item administration), legacy:docs/specs/20260703-vault_secret_injection.md (lines 95–99, personal consent), vault_rights_one_evaluation (Workspace item writes and creator withdrawal)"
---

# Decide Vault access from the item, the person and the current membership

## Question

How can members maintain Workspace secrets and people share their own secrets without giving the Workspace control over personal items?

## Options

- Keep every write with deployment administrators. Rejected because members need to maintain the credentials for their work.
- Treat a Workspace grant as personal consent. Rejected because the person needs to end consent even when the Workspace cannot open.
- Separate consent from grant approval and check both at use. Chosen because a new consent can never authorize an earlier grant.
- Keep display independent of a read restriction. Rejected because the item ID can be known before a restriction takes effect. A separate display restriction still allows inventory access.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P8 and D-P15. Policy A-POL-29, A-POL-74, A-POL-102 and A-POL-104. Vault A-VLT-2, A-VLT-3, A-VLT-6, A-VLT-9, A-VLT-13 and A-VLT-32.

## Choice

The existing Policy evaluation uses the item creator for withdrawal and the owning User for personal access. Showing a value uses the current decision and the existing Vault claim. A share identifies one membership and one consent. A Workspace grant and its approval identify that same consent.

## Premises

1. Workspace membership has an identity that survives role changes and changes on joining again.
2. The storage worker orders claims and changes across owners. A User can end consent without a Workspace write.
3. A person can keep a copy of a value once it has been shown.

## Effects

- `docs/core/policy.md` adds the Workspace Vault rights and the exception to `A-POL-74` for another User's Vault. The Policy operation registry adds `vault.write` and `vault.reveal` and includes them in restrictions on `vault.admin`. Under `A-POL-128`, `RESTRICTED_OPERATION_IMPLICATIONS` in `packages/config-schema/src/product-policy.ts` also includes `vault.reveal` in restrictions on `vault.read`.
- `docs/core/vault.md` extends `A-VLT-3`, `A-VLT-6` and `A-VLT-28` and adds `A-VLT-34`.
- The operation catalog and App API schemas change the right on `vault.secret-create`, `vault.secret-rotate`, `vault.secret-edit` and `vault.reference-rebind`. They add `vault.secret-reveal`, personal reference and use lists, personal item changes, preview and showing, and share creation, listing and withdrawal.
- Vault grant requests, creation, narrowing and listing carry the share identity. Owner withdrawal through `vault.grant-withdraw` ends consent. The retained format register describes the grant and share readers.
- The Workspace and personal item withdrawal previews and the ordinary and emergency withdrawal results report `shownToPerson` alongside the remaining Workers and programs. A successful use for a person remains relevant after all stoppable holders end.
- The administrator CLI excludes `vault.secret-reveal` and `vault.user-secret-reveal` from its catalog. A CLI credential cannot authorize showing an item.
- The Vault HTTP and Policy cases cover member, creator, administrator, session and share boundaries.

## Reasoning

The membership associations in the Policy Kernel already decide Workspace owner withdrawal. A creator association can use the same restriction checks. The single storage claim already records a use before decryption, so showing a value needs no disposable grant or saved response. The existing grant request captures exact approval terms, including the identity of the consent when an item belongs to a User.
