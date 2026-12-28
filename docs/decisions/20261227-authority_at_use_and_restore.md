---
status: Accepted
id: authority_at_use_and_restore
date: "2026-12-27"
level: L1
decider: LINE-M under the accepted Policy and restore decisions
ruling: ENG-RESTORE-POINT-IN-TIME-1227, ENG-RESTORE-ACCESS-CHANNELS-1227, ENG-SPC-RULES-1227
supersedes: none
discussion: "Current access at the Action and restore boundaries"
---

# Use current authority for both effects and disclosure

## Question

Which facts can a Worker admission, Token, approval or Workspace backup supply about present access?

## Options

Trusting the supplied actor name would separate the decision from the issuing credential. Inferring access from captured rows would ignore Server restrictions. Removing a captured membership when its Server account is disabled would turn an account decision into a departure. Counting distinct Policy revisions would miss a change back to an earlier revision.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, Identity A-IDN-22, Policy A-POL-23, A-POL-35, A-POL-93 and A-POL-104, Vault A-VLT-30 and A-VLT-34, and Fault Tolerance A-FLT-98 apply.

## Choice

Use the current Token attribution and fixed Worker starter, check retained issuers through the Workspace authorizer, and include the independent Worker grant at disclosure. An unreadable exception author produces an unknown result. Use the Policy Kernel for the member's baseline read at inspection and activation. Keep the captured rows even for a disabled account. Count Server Policy writes through the same decision reader as Policy admission.

## Premises

The Server reader admits the Policy document before projection. A confirmed empty document differs from a failed read. Membership identity and the active User share live in separate databases. A new grant after Workspace restore can use a still-active share only for its exact membership. Restoring a deployment ends the share itself.

## Effects

- `apps/nanocore/src/policy/action-conditions.ts`: `evaluateActionAuthority` and `evaluateDisclosureAuthority` check the caller and issuer chain. `policy-storage.ts` exposes `policyWritesInTx` through `permission-decisions.ts`.
- `apps/nanocore/src/auth/membership-copy.ts`: `WorkspaceRestoreAuthorityProjectionInput.currentServerPolicy` is required. `projectWorkspaceRestoreAuthority` and `enforceWorkspaceRestoreAuthorityInTx` use the same read decision and optional evaluation time. `policy/policy-port.ts` indexes the admitted document on the worker. `reconcileWorkspaceMembershipOnRestoreInTx` preserves the membership of a disabled User.
- `apps/nanocore/src/policy/action-authority.contract.test.ts` and `apps/nanocore/src/storage/{policy-edits-and-audit,restore-authority-projection}.contract.test.ts` cover attribution, unavailable authority, the write count and access at activation. `storage/membership-copy.test.ts` and `storage/vault-share-lifecycle.test.ts` distinguish unreadable later state from removal at capture.

## Reasoning

The existing admission and credential readers already identify the subject. A Policy decision, not the presence of a database row, determines access. This keeps the restore projection read-only and leaves the existing Vault restore writer responsible for ending earlier grants.
