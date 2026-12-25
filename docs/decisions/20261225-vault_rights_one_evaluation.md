---
status: Accepted
id: vault_rights_one_evaluation
date: "2026-12-25"
level: L2
decider: Engineer and Clean base sprint supervisor
ruling: "ENG-CRED-WITHDRAW-ANSWERS-1225 (Q2) and SUP-OWNER-WITHDRAW-WORDS-1225: Workspace Vault management and withdrawal are decided solely by the unified Policy evaluation, with a dedicated vault.withdraw right granted to Workspace owners and deployment administrators"
discussion: "Design review of Workspace Vault administration and owner withdrawal rights (vault-rights-one-evaluation-1225)"
supersedes: none
---
# Decide Workspace Vault administration and withdrawal in the one Policy evaluation

## Question

How should Workspace Vault secret administration, withdrawal, and metadata inspection be authorized so that one Policy evaluation decides every Vault operation without handler-local role checks, while letting the Workspace owner withdraw Workspace secrets and grants without widening ordinary membership?

## Options

- Keep `vault.admin` in the ordinary Workspace member baseline and rely on handler-local `isDeploymentAdminActor` checks inside Vault implementations. Rejected. Duplicating authorization outside the Policy Kernel creates divergence between admission and handlers, and cannot express Workspace owner withdrawal cleanly (`A-POL-29`).
- Remove `vault.admin` from the ordinary Workspace member baseline, introduce `vault.withdraw` for Workspace owners and deployment administrators and `vault.read` for active Workspace members (excluding pending deletion), keep `vault.grant-issue` registered under `vault.admin` for stored Policy bindings and interception while admitting active Workspace members on `vault.read` for personal Login consent, propagate `vault.admin` restrictions one-way to both `vault.withdraw` and `vault.read` (including stored binding validation and matching), and remove handler-local administrator checks. Chosen.

## Criteria

Engineering Doctrine `D-P8`, `D-P15`, and `RT-1`; `AGENTS.md` `S-1`, `DA-1`, and `Q-2`; `docs/core/policy.md` (`A-POL-29`) and `docs/core/identity.md` (`A-IDN-21`).

## Choice

1. **Workspace Vault administration (`vault.admin`).** Remove `vault.admin` from `WORKSPACE_MEMBER_OPERATIONS` so `vault.secret-create`, `vault.secret-rotate`, `vault.grant-create`, `vault.grant-narrow`, and `vault.reference-rebind` are authorized for deployment administrators solely in the unified Policy evaluation, with no handler-local `isDeploymentAdminActor` checks in `apps/nanocore/src/vault/vault-operation-implementations.ts`.
2. **Workspace Vault withdrawal (`vault.withdraw`).** Add `vault.withdraw` (`ar:vault-withdraw`) to `PRODUCT_OPERATION_ACCESS_RIGHTS` and `OperationPolicy`, bind it to Workspace owners (`assoc:workspace-owner-withdraw`) and deployment administrators, and assign `vault.secret-revoke` and `vault.grant-revoke` to `vault.withdraw`.
3. **One-way restriction implication.** Declare `RESTRICTED_OPERATION_IMPLICATIONS` beside `PRODUCT_OPERATION_ACCESS_RIGHTS` with `'vault.admin': ['vault.withdraw', 'vault.read']` so any authored Policy prohibition on `vault.admin` (including policies authored before `vault.withdraw` and `vault.read` existed) also prohibits `vault.withdraw` and `vault.read`, and stored Policy bindings written with `actions: ['vault.admin']` remain valid and active for operations narrowed to `vault.read`. The reverse does not hold, and permissions do not expand.
4. **Workspace Vault reading, grant requests, grant issuance, and personal Login management (`vault.read`).** Add `vault.read` (`ar:vault-read`) to `PRODUCT_OPERATION_ACCESS_RIGHTS`, `OperationPolicy`, and `WORKSPACE_MEMBER_OPERATIONS` (active Workspace members and administrators only, never pending deletion `assoc:workspace-deletion-*`). Assign the four read-only Workspace Vault listings (`vault.reference-list`, `vault.grant-list`, `vault.injection-plan-list`, `vault.injection-receipt-list`) and Workspace grant-request selection (`vault-grant-requests.ts`) to `vault.read`. Keep `vault.grant-issue` registered with `policyOperation: 'vault.admin'` so stored Policy bindings, selection, and `PermissionDecision` records stay unchanged with zero rewrite, while `operation-admission.ts` admits active Workspace members on `vault.read` (`mutating: true`) so a personal Login owner can still consent to their own Login and `vault-grant-requests.ts` enforces `vault.admin` for Workspace/Server secrets and `vault.read` plus User `vault.admin` for personal Login consent. Personal Login operations (`vault.login-list`, `vault.login-quarantine`, `vault.login-release`, `vault.grant-withdraw`, `vault.bootstrap-codex-auth`) remain User-scoped under `IDENTITY_OPERATIONS`.
5. **Core anchor wording.** Update `docs/core/policy.md` (`Workspace Membership Baseline`) and `docs/core/identity.md` (`A-IDN-21`) to state the exact withdrawal exception for Workspace owners.

## Premises

1. Withdrawing a Workspace secret or grant only removes access and never creates, rotates, or widens credentials.
2. Existing authored Policy rules and restrictions naming `vault.admin` must continue to validate unchanged and cover everything `vault.admin` covered before — secret and grant withdrawal, the four Workspace Vault lists, grant requests, grant issuance (including personal Login consent on that Workspace), and stored active bindings — without opening access during pending Workspace deletion.

## Effects

- `docs/core/policy.md`, `Workspace Membership Baseline`: records that the Workspace owner can withdraw its secrets and grants through the one Policy evaluation and that ownership adds no other ordinary operation permission.
- `docs/core/identity.md`, `A-IDN-21`: records the single withdrawal exception on Workspace ownership and cites the deciding contract test case beside `review`.
- `skills/openkit-ops/references/nanocore-data-root-config.en.md`: documents that deployment administrators create, rotate, grant, narrow, and rebind Workspace secrets, and that the Workspace owner can also withdraw Workspace secrets and grants (`vault.secret-revoke`, `vault.grant-revoke`), but not with an ordinary Token.
- `packages/config-schema/src/product-policy.ts`, `packages/protocol/src/operations.ts`, `packages/app-api-schemas/src/vault-operations.ts`, `apps/nanocore/src/operation-admission.ts`, `apps/nanocore/src/policy/default-policy.ts`, `apps/nanocore/src/policy/statements.ts`, `apps/nanocore/src/policy/workspace-access.ts`, `apps/nanocore/src/vault/vault-operation-implementations.ts`, and `apps/nanocore/src/vault/vault-grant-requests.ts`: implement the unified Policy evaluation for Vault rights, separate `vault.grant-issue` admission from stored Policy action, preserve stored `vault.admin` rules via `vault.read` and `RESTRICTED_OPERATION_IMPLICATIONS`, and remove handler-local administrator checks.

## Reasoning

Moving every Workspace Vault right decision into the single Policy Kernel removes the split between Policy admission and Vault handlers, grants Workspace owners exact revocation capability without widening any other Workspace permission, and preserves backward compatibility and safety for every stored `vault.admin` restriction and binding via one central data table without rewriting stored configuration.
