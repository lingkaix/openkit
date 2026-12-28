---
status: Accepted
id: m2_authority_action_exception_and_restore_p0
date: "2026-12-27"
level: L1
decider: Engineer rulings ENG-POLICY-DEFAULTS-1226, ENG-SPC-RULES-1227, ENG-VAULT-READ-INCLUDES-REVEAL-1226, ENG-RESTORE-POINT-IN-TIME-1227, ENG-RESTORE-ACCESS-CHANNELS-1227, and ENG-EXTERNAL-NOT-MEMBER-1218; M2 design confirmed by LINE-M
ruling: "ENG-POLICY-DEFAULTS-1226, ENG-SPC-RULES-1227, ENG-VAULT-READ-INCLUDES-REVEAL-1226, ENG-RESTORE-POINT-IN-TIME-1227, ENG-RESTORE-ACCESS-CHANNELS-1227, ENG-EXTERNAL-NOT-MEMBER-1218"
discussion: "M2 one authority decision at use: Identity, Policy and Vault (RC9 Wave 1)"
supersedes: none
---

# Unify Action authority, outside-write Policy exceptions, P0 restore authority projections, and the Vault port

## Question

How does Core give every caller (direct, Worker, delegated, scheduled, and nonmember) the same Policy Kernel decision for Actions, let an exact approved Policy statement skip the default outside-write question or require approval on reads without adding a flag beside Policy, restore captured memberships and Policies to the capture point against current Server Users and registry ownership without manufacturing memberships or reviving bearer/invitation proofs, and expose a single worker-safe Vault port for M1, M4/M5, and P9?

## Options

- Add a boolean "skip confirmation" flag on MCP bindings or Connector connections beside Policy. Rejected under `ENG-POLICY-DEFAULTS-1226` and `ENG-SPC-RULES-1227`: whether an effect asks for confirmation belongs solely to Policy; a second flag beside Policy creates a competing authorization owner.
- Allow broad Workspace or group-level `allow` statements to skip outside-write confirmation. Rejected under `ENG-SPC-RULES-1227` and `A-POL-102`: only an individually named human, one Workspace, one exact Connection, and one exact Action version may skip the default outside-write question, and stronger restrictions (`prohibit`, `require_approval`), ordinary rights, loss of access, and the Worker grant stay independent.
- Keep pre-P0 later-state membership intersection and absent-owner fabrication in `apps/nanocore/src/auth/membership-copy.ts`. Rejected under `ENG-RESTORE-POINT-IN-TIME-1227` and `ENG-RESTORE-ACCESS-CHANNELS-1227`: Workspace restore returns captured memberships, invitations (with pending proofs revoked), Workspace Policy, and managed audiences to the capture point against current Server Users, registry ownership, and Server Policy, and blocks without fabricating membership when the current registry owner was not active at capture.
- Add an additive `PolicyExternalActionResourceV1Schema` (`kind: 'external-action'`) to `@openkit/protocol`, index Policy conditions and outside-write exceptions once per frozen revision in `compiled-policy.ts`, evaluate Actions through one NGAC Policy Class (`pc:action-authority`) in `workspace-access.ts` via worker-safe `policy-port.ts` (`evaluateActionAuthorityWithFacts`) and Main-side `action-conditions.ts` (`evaluateActionAuthority`, `evaluateDisclosureAuthority`), replace `membership-copy.ts` intersection with point-in-time capture projections (`projectWorkspaceRestoreAuthority`, `enforceWorkspaceRestoreAuthorityInTx`, `projectWholeDeploymentRestoreAuthority`), and expose a cycle-free worker-safe `vault/vault-port.ts` (`evaluateVaultAccess`, `projectWorkspaceVaultRestoreReset`, `projectWholeDeploymentVaultRestoreReset`) alongside Main-side `inspectVaultHolderReleaseInput` in `vault/credential-holders.ts`. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, D-P8, D-P13, and D-P15. Repository rules DA-1, DA-2, DA-3, Q-2, Q-3, Q-5, and W-12. [Policy](../core/policy.md) (`A-POL-23`, `A-POL-26`, `A-POL-35`, `A-POL-74`, `A-POL-102`–`104`, `A-POL-118`, `A-POL-128`), [Identity](../core/identity.md) (`A-IDN-22`), [Vault](../core/vault.md) (`A-VLT-3`, `A-VLT-7`, `A-VLT-13`, `A-VLT-15`, `A-VLT-22`, `A-VLT-30`, `A-VLT-32`–`34`), [Fault Tolerance](../core/fault-tolerance.md) (`A-FLT-98`).

## Choice

- **Closest repository examples adopted and adapted (W-12)**:
  - `apps/nanocore/src/policy/workspace-access.ts` (`evaluatePolicyKernel`) and `compiled-policy.ts`: extended the existing NGAC kernel with one `actionExecution` branch (`pc:action-authority`, ordered rights `ar:ordinary`, `ar:worker-grant`, `ar:no-approval-condition`, `ar:external-write-exception`) and pre-indexed Workspace Action conditions and outside-write exceptions once per frozen validated `PolicyDocumentV1` revision.
  - `apps/nanocore/src/policy/policy-port.ts`: kept strictly native-worker-safe (zero `@openkit/app-api-schemas` imports, enforced by `build-control-store-worker.mjs`) with Main-side admission/snapshot wrappers in `apps/nanocore/src/policy/action-conditions.ts`.
  - `apps/nanocore/src/vault/vault-restore-merge.ts` and `vault-storage.ts`: kept `vault-storage.ts` as the single SQLite writer for `vault_shares` (moving `endRestoredShares` beside `endRestoredGrants` and adding `'vault_shares'` to `writeRestoredVaultRow`), while keeping `vault-port.ts` cycle-free and native-worker-safe.
- **Unified Action authority & Policy defaults (`ENG-POLICY-DEFAULTS-1226`, `ENG-SPC-RULES-1227`, `ENG-EXTERNAL-NOT-MEMBER-1218`)**:
  - `PolicyExternalActionResourceV1Schema` (`packages/protocol/src/models/policy-v1.ts`) adds `{ kind: 'external-action', workspaceId, actionOrigin: 'mcp' | 'connector', connectionId, actionId, actionVersion }` to `PolicyResourceV1Schema` (additive under DA-2; JSON Schemas regenerated).
  - `statements.ts` permits `require_approval` on `action.read` and admits exact `external-action` outside-write `allow` statements only for individually named humans, one Workspace, `action.execute`, one exact Connection and Action version, and no finite use count.
  - `evaluateActionAuthority` and `evaluateDisclosureAuthority` (`action-conditions.ts`) and `evaluateActionAuthorityWithFacts` (`policy-port.ts`) deliver the same decision across direct, Worker, delegated, scheduled, and nonmember callers, return structured `subjectEvidence` and `invalidatingFacts`, fail closed as `unknown` when snapshots are unavailable, and never cache a pending answer or effective grant.
  - `configuration.ts` reuses `compiledPolicyDigest` instead of re-digesting per request, and `worker-environments/worker-environment-storage-ops.ts` routes through `../policy/permission-decisions.js` (A8).
- **Restore authority projection (`ENG-RESTORE-POINT-IN-TIME-1227`, `ENG-RESTORE-ACCESS-CHANNELS-1227`, `A-IDN-22`, `A-POL-35`, `A-FLT-98`)**:
  - `auth/membership-copy.ts` replaces pre-P0 later-state membership intersection and absent-owner fabrication with `projectWorkspaceRestoreAuthority`, `enforceWorkspaceRestoreAuthorityInTx`, `projectWholeDeploymentRestoreAuthority`, and updated `membershipCopy`.
  - Workspace restore returns captured memberships, revokes pending invitation proofs (`code_digest = NULL`), restores Workspace Policy and managed audiences, and blocks with `RestoreAuthorityBlockedError` (`owner_not_active_at_capture`) without manufacturing membership when the current registry owner was not active at capture. Whole-deployment restore returns Users, registry, and both Policies to capture while resetting sessions, verification codes, pending invitation proofs, unproved tokens, and Vault grants/shares.
  - Unused `runSubject` token issuance was removed from `auth/access-token-store.ts` and `auth/identity-tx.ts` (writing `NULL`); existing fail-closed read checks stay until M1 retires the `run_subject_json` column.
- **Vault port & access projection (`A-POL-74`, `A-POL-128`, `A-VLT-3`, `A-VLT-30`, `A-VLT-34`, `ENG-VAULT-READ-INCLUDES-REVEAL-1226`)**:
  - `vault/vault-port.ts` exports worker-safe `evaluateVaultAccess` (for P9, enforcing `vault.read` prohibition also forbidding `vault.reveal`, `vault.admin` cascading, personal custody, and human-session reveal rules through `evaluatePolicyKernel`) and `projectWorkspaceVaultRestoreReset` / `projectWholeDeploymentVaultRestoreReset` (for M1 and P).
  - `vault/credential-holders.ts` exports Main-side `inspectVaultHolderReleaseInput` (for M4/M5 redacted holder/release inputs without secret values or private places).

## Premises

1. Zero new SQLite tables and zero Drizzle migrations are introduced; `PolicyExternalActionResourceV1Schema` is an additive union member under DA-2.
2. Pre-P0 contract test `apps/nanocore/src/contract/workspace-backup-and-restore.test.ts` case `"gives no access back to a member who was removed after the backup"` asserts the retired later-state intersection behavior and requires an independent V-5 disposition before retirement or replacement.
3. `RETIRED_SWITCH_ALIASES` is absent from base `c4514df7b5db2f1890c254e4d3f51408c3e3f354` (present only on the Channels branch) and stays deferred until Channels integrates and P switches callers.

## Effects

- `packages/protocol/src/models/policy-v1.ts` and `packages/protocol/generated/json-schema/{policy-document-v1,policy-write-proposal-v1}.schema.json`: add `PolicyExternalActionResourceV1Schema`.
- `apps/nanocore/src/policy/{statements,compiled-policy,workspace-access,policy-port,action-conditions,configuration}.ts` and `apps/nanocore/src/goals/goal-plan.ts`: unify Action authority evaluation, per-revision compiled indexing, outside-write exceptions, and `action.read` approval conditions.
- `apps/nanocore/src/worker-environments/worker-environment-storage-ops.ts`: route A8 import through `../policy/permission-decisions.js`.
- `apps/nanocore/src/auth/{membership-copy,access-token-store,identity-tx}.ts`: replace pre-P0 membership intersection with P0 capture restoration and restore authority projections; remove unused `runSubject` issuance.
- `apps/nanocore/src/vault/{vault-port,vault-restore-merge,vault-storage,credential-holders}.ts`: expose worker-safe Vault access and restore-reset projections, move `endRestoredShares` into single `vault_shares` writer `vault-storage.ts`, and expose Main-side `inspectVaultHolderReleaseInput`.
- `docs/core/policy.md` (`A-POL-26`, `A-POL-35`, `A-POL-102`), `docs/core/fault-tolerance.md` (`A-FLT-98`), `apps/nanocore/src/{policy,auth,vault}/README.md`, `docs/INDEX.md`, and `docs/core/truth-index.json`: align normative wording, enforcers, local guides, and generated indexes.

## Reasoning

Keeping one NGAC Policy Kernel evaluation for Actions and Vault access, one point-in-time restore authority projector shared between inspection and activation, one `vault_shares` table writer, and a worker-bundle-safe port boundary prevents duplicated permission logic, preserves fail-closed restore guarantees, and unblocks M1, M3, M4/M5, and P9 on a single authoritative contract.
